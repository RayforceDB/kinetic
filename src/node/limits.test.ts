import {test,expect,afterEach} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {describeLimits,insideHours,limitState,parseDaily,parseHours,readLimits,setDaily,setHours} from './limits';
import {contribution,daysBefore,localDay,recordFinish,recordStart,startedOn} from './task-ledger';
import {runtime} from './live-run';
import {recent} from './activity';
import {makeTask} from '../shared/role-packet';
import {projectTask} from '../shared/project-packet';
import {refusalReason,recoverRole} from '../shared/role-slots';

const TZ=process.env.TZ;
afterEach(()=>{if(TZ===undefined)delete process.env.TZ;else process.env.TZ=TZ});
// Local wall-clock time on a fixed date, in whatever zone the test set.
const at=(hh:number,mm:number,day=15,month=5)=>new Date(2026,month-1,day,hh,mm);

test('active hours parse strictly and reject an empty window',()=>{
 expect(parseHours('22:00-07:00')).toEqual({start:1320,end:420});
 expect(parseHours('00:00-23:59')).toEqual({start:0,end:1439});
 for(const bad of ['7:00-8:00','22:00-24:00','22:00–07:00','22:00 - 07:00','22:60-07:00','','off','09:00-09:00'])
  expect(()=>parseHours(bad)).toThrow();
 expect(parseDaily('0')).toBe(0);expect(parseDaily('25')).toBe(25);
 for(const bad of ['-1','1.5','01','abc','10001',''])expect(()=>parseDaily(bad)).toThrow();
});

test('window edges: start is inside, end is outside, and the window may cross midnight',()=>{
 const night=parseHours('22:00-07:00');
 expect(insideHours(night,at(21,59))).toBe(false);
 expect(insideHours(night,at(22,0))).toBe(true);
 expect(insideHours(night,at(23,59))).toBe(true);
 expect(insideHours(night,at(0,0))).toBe(true);
 expect(insideHours(night,at(6,59))).toBe(true);
 expect(insideHours(night,at(7,0))).toBe(false);
 expect(insideHours(night,at(12,0))).toBe(false);
 const day=parseHours('09:00-17:30');
 expect(insideHours(day,at(8,59))).toBe(false);
 expect(insideHours(day,at(9,0))).toBe(true);
 expect(insideHours(day,at(17,29))).toBe(true);
 expect(insideHours(day,at(17,30))).toBe(false);
 expect(insideHours(day,at(0,0))).toBe(false);
 expect(insideHours(null,at(3,0))).toBe(true);
});

test('limits persist, can be turned off, and an empty database has none',()=>{
 using db=new Database(':memory:');
 expect(readLimits(db)).toEqual({hours:null,daily:null});
 expect(db.query("SELECT name FROM sqlite_schema WHERE name='node_limits'").get()).toBeNull();
 setHours(db,parseHours('22:00-07:00'));setDaily(db,3);
 expect(readLimits(db)).toEqual({hours:{start:1320,end:420},daily:3});
 setDaily(db,0);
 expect(readLimits(db)).toEqual({hours:{start:1320,end:420},daily:null});
 setHours(db,null);
 expect(readLimits(db)).toEqual({hours:null,daily:null});
 expect(()=>setDaily(db,-1)).toThrow();
 expect(()=>db.run('UPDATE node_limits SET hours_start=60,hours_end=60')).toThrow();
});

test('the day count uses local calendar days, also across DST changes',()=>{
 process.env.TZ='America/New_York';
 using db=new Database(':memory:');
 const task=(n:number)=>({id:String(n).padStart(32,'0'),role:'review',instruction:'x'});
 // 2026-03-08 is 23 hours long in New York. Starts at 23:30 on the 7th, 00:30 and 23:30 on the 8th.
 recordStart(db,task(1),new Date('2026-03-08T04:30:00Z'));
 recordStart(db,task(2),new Date('2026-03-08T05:30:00Z'));
 recordStart(db,task(3),new Date('2026-03-09T03:30:00Z'));
 expect(localDay(new Date('2026-03-09T03:30:00Z'))).toBe('2026-03-08');
 expect(startedOn(db,new Date('2026-03-08T12:00:00Z'))).toBe(2);
 expect(startedOn(db,new Date('2026-03-08T04:59:00Z'))).toBe(1);
 // One calendar day before 00:30 on the 9th is the 8th, although 24 hours earlier is the 7th.
 const early=new Date('2026-03-09T04:30:00Z');
 expect(localDay(early)).toBe('2026-03-09');
 expect(localDay(new Date(early.getTime()-86400000))).toBe('2026-03-07');
 expect(daysBefore(early,1)).toBe('2026-03-08');
 // Autumn: 2026-11-01 is 25 hours long; 00:30 and 23:30 are the same day.
 recordStart(db,task(4),new Date('2026-11-01T04:30:00Z'));
 recordStart(db,task(5),new Date('2026-11-02T04:30:00Z'));
 expect(localDay(new Date('2026-11-02T04:30:00Z'))).toBe('2026-11-01');
 expect(startedOn(db,new Date('2026-11-01T20:00:00Z'))).toBe(2);
});

// A fake `claude` on PATH answers every generation; it records each start.
function fakeClaude(){
 const dir=mkdtempSync(join(tmpdir(),'kin-limits-')),marker=join(dir,'started');
 writeFileSync(join(dir,'claude'),`#!${process.execPath}\nimport {appendFileSync} from 'node:fs';await Bun.stdin.text();appendFileSync(${JSON.stringify(marker)},'x');console.log('{"verdict":"pass","summary":"ok"}');`,{mode:0o700});
 const old=process.env.PATH;process.env.PATH=dir;
 return {dir,[Symbol.dispose](){process.env.PATH=old;rmSync(dir,{recursive:true,force:true})}};
}
const task=(n:number)=>makeTask(String(n).padStart(32,'0'),'b'.repeat(40),'review','check',`sample ${n}`);

test('the daily cap declines through the refusal path once reached, and lifts the next local day',async()=>{
 using _claude=fakeClaude();
 using db=new Database(':memory:');
 let now=at(10,0,15);
 const node=runtime(db,()=>now),c=node.control;c.change('claude','a');c.change('claude','p');c.change('claude','+');
 setDaily(db,2);
 expect((await node.runGranted(task(1),true))?.op).toBe('result');
 now=at(23,59,15);
 expect((await node.runGranted(task(2),true))?.op).toBe('result');
 expect(limitState(db,now)).toMatchObject({ok:false,reason:'daily',today:2,daily:2});
 expect(node.allows()).toBe(false);
 expect(describeLimits(limitState(db,now))[1]).toContain('2/2 tasks started today · reached');
 // The third grant reaches admission and is declined, never silently dropped or started.
 const third=task(3);
 expect(await node.runGranted(third,true)).toEqual({op:'refused',reason:'declined'});
 expect(refusalReason(db,third.id,third.digest,'claude')).toBe('declined');
 expect(recoverRole(db,third.id,third.digest)).toBeNull();
 expect(recent(db).at(-1)).toMatchObject({kind:'declined',text:expect.stringContaining('daily cap reached')});
 // Midnight: a new local day, a fresh count.
 now=at(0,0,16);
 expect(limitState(db,now)).toMatchObject({ok:true,today:0});
 expect((await node.runGranted(task(4),true))?.op).toBe('result');
 expect(startedOn(db,now)).toBe(1);
 expect(contribution(db,now)).toEqual({today:1,week:3,total:3});
 expect(recent(db).map(e=>e.kind)).toEqual(['started','finished','started','finished','declined','started','finished']);
});

test('outside active hours a grant is declined, a lookup is still answered, and inside it runs',async()=>{
 using _claude=fakeClaude();
 using db=new Database(':memory:');
 let now=at(12,0);
 const node=runtime(db,()=>now),c=node.control;c.change('claude','a');c.change('claude','p');
 setHours(db,parseHours('22:00-07:00'));
 const done=task(1);
 now=at(22,0);
 expect((await node.runGranted(done,true))?.op).toBe('result');
 now=at(7,0);
 expect(node.allows()).toBe(false);
 const late=task(2);
 expect(await node.runGranted(late,true)).toEqual({op:'refused',reason:'declined'});
 expect(recent(db).at(-1)).toMatchObject({kind:'declined',text:expect.stringContaining('outside active hours')});
 // Lookups for earlier work are answered outside the window.
 expect(node.lookup(done)).toMatchObject({op:'result'});
 // A project task outside the window is declined the same way, with its repo in the log.
 const pr=projectTask({repo:'octo/widgets',number:42,base:'a'.repeat(40),head:'c'.repeat(40),role:'review',source:'diff',round:1});
 expect(await node.runGranted(pr,true,false)).toEqual({op:'refused',reason:'declined'});
 expect(recent(db).at(-1)!.text).toBe('octo/widgets#42 review · outside active hours');
 // The direct path refuses too.
 await expect(node.run(task(3))).rejects.toThrow('Outside contributor limits');
 now=at(6,59);
 expect((await node.runGranted(task(4),true))?.op).toBe('result');
});

test('polls advertise limit 0 while outside limits, and the full limit inside them',async()=>{
 const {generateKeyPairSync}=await import('node:crypto');
 const {poll}=await import('./device-client');
 using db=new Database(':memory:');
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 db.run('CREATE TABLE device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL)');
 db.run('INSERT INTO device VALUES(1,?,?,1)',['limits-fixture',publicKey.export({format:'der',type:'spki'}).toString('base64')]);
 const pem=privateKey.export({format:'pem',type:'pkcs8'}).toString();
 const sent:{limit:number}[]=[];
 const ui={post:async(_:string,data:{payload:string})=>{sent.push(JSON.parse(data.payload).body);return {offer:null}},
  vault:{get:async()=>pem,set:async()=>{}},status:async()=>'ready',login:async()=>false,open:()=>{},say:()=>{},wait:async()=>{}};
 let now=at(12,0);
 const node=runtime(db,()=>now),c=node.control;c.change('claude','a');c.change('claude','p');c.change('claude','+');
 const once=()=>poll(db,node,ui as never,new AbortController().signal);
 await once();
 setHours(db,parseHours('22:00-07:00'));await once();
 now=at(22,30);await once();
 setDaily(db,1);recordStart(db,{id:'1'.repeat(32),role:'review',instruction:'x'},now);await once();
 expect(sent.map(b=>b.limit)).toEqual([2,0,2,0]);
});
