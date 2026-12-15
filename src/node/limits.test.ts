import {test,expect,afterEach} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {describeLimits,insideHours,limitState,parseDaily,parseHours,readLimits,setDaily,setHours} from './limits';
import {contribution,daysBefore,localDay,recordFinish,recordStart,startedOn} from './task-ledger';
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

