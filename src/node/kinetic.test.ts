import {test,expect,afterAll} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,existsSync,writeFileSync,statSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateKeyPairSync} from 'node:crypto';
import {serve} from './control';
import {want,writeSettings,recordStart} from './settings';
import {setHours,setDaily} from './limits';
import {toView} from './dashboard';
import {render} from './terminal-view';
import pkg from '../../package.json';

const root=mkdtempSync(join(tmpdir(),'kinetic-cli-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const entry=join(import.meta.dir,'kinetic.ts');
function cli(home:string,args:string[],env:Record<string,string>={}){
 const r=Bun.spawnSync([process.execPath,entry,...args],{env:{...process.env,HOME:home,KINETIC_HUB:'',KINETIC_SOCKET:join(home,'node.sock'),...env},stdin:'ignore'});
 return {code:r.exitCode,out:r.stdout.toString(),err:r.stderr.toString()};
}
const home=(n:string)=>{const h=join(root,n);mkdirSync(h);return h};

test('commands parse strictly and print help and the version',()=>{
 const h=home('a');
 expect(cli(h,['version']).out.trim()).toBe(pkg.version);
 expect(cli(h,['help']).out).toContain('limits agents');
 for(const bad of [['nope'],['limits','agents','99'],['projects','add'],['reset','--no'],['limits','hours','25:00-01:00']])expect(cli(h,bad).code).toBe(2);
 expect(existsSync(join(h,'.kinetic'))).toBe(false); // a typo writes nothing
});

test('settings commands write the database, and a running node is told',async()=>{
 const h=home('b');
 let told=0;const socket=join(h,'node.sock');
 const server=serve(socket,{changed:()=>told++,state:()=>({})});
 const run=(args:string[])=>new Promise<{code:number,out:string}>(res=>{
  const p=Bun.spawn([process.execPath,entry,...args],{env:{...process.env,HOME:h,KINETIC_HUB:'',KINETIC_SOCKET:socket},stdout:'pipe',stderr:'pipe',stdin:'ignore'});
  Promise.all([new Response(p.stdout).text(),p.exited]).then(([out,code])=>res({code,out}));
 });
 expect((await run(['limits','agents','3'])).out).toContain('Agents at once: 3');
 expect((await run(['projects','add','octo/demo'])).out).toContain('Projects: octo/demo');
 const paused=await run(['pause']);
 expect(paused.out).toContain('The running node took the change.');
 expect(told).toBe(3);
 server.stop();
 const status=cli(h,['status']);
 expect(status.out).toContain('Not paired');
 expect(status.out).toContain('up to 3 at once');
 expect(status.out).toContain('not taking work: not enabled');
 expect(status.out).toContain('Node: not running');
 expect(cli(h,['status','--check']).code).toBe(78);
 expect(statSync(join(h,'.kinetic')).mode&0o777).toBe(0o700);
 expect(cli(h,['resume']).out).toContain('Resumed');
 const db=new Database(join(h,'.kinetic','node.db'));
 expect(db.query('SELECT enabled,agents,paused FROM node_settings').get()).toEqual({enabled:1,agents:3,paused:0});
 db.close();
});

test('setup without a terminal says what is left; reset forgets the key',()=>{
 const h=home('c');
 const r=cli(h,['first-run']);
 expect(r.code).toBe(1);expect(r.err).toContain('sign in with GitHub');
 const dir=join(h,'.kinetic');
 const db=new Database(join(dir,'node.db'));
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 db.run('CREATE TABLE IF NOT EXISTS device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL,login TEXT,hub TEXT)');
 db.run("INSERT INTO device VALUES(1,'a',?,1,'octocat','https://hub.rayforcedb.com')",[publicKey.export({format:'der',type:'spki'}).toString('base64')]);
 writeFileSync(join(dir,'node.key'),privateKey.export({format:'pem',type:'pkcs8'}).toString(),{mode:0o600});
 db.close();
 expect(cli(h,['status','--check']).code).toBe(0);
 expect(cli(h,['status']).out).toContain('Paired as @octocat');
 expect(cli(h,['reset']).code).toBe(2);
 expect(cli(h,['reset','--yes']).out).toContain('Reset');
 expect(existsSync(join(dir,'node.key'))).toBe(false);
 expect(cli(h,['status','--check']).code).toBe(78);
 // A paired computer keeps its hub; another one is refused.
});

test('want: paused, hours, daily cap and quota, each with the moment it changes by itself',()=>{
 const db=new Database(':memory:');
 const at=(h:number,m=0)=>new Date(2026,11,15,h,m);
 expect(want(db,0,at(10))).toEqual({agents:0,projects:'all',reason:'disabled'});
 writeSettings(db,{enabled:true,agents:3});
 expect(want(db,0,at(10))).toEqual({agents:3,projects:'all'});
 setHours(db,{start:22*60,end:7*60});
 expect(want(db,0,at(10))).toEqual({agents:0,projects:'all',reason:'hours',wake:at(22).getTime()});
 expect(want(db,0,at(23))).toEqual({agents:3,projects:'all',wake:new Date(2026,11,16,7).getTime()});
 setHours(db,null);setDaily(db,2);
 recordStart(db,{task:'t1',attempt:1,repo:'o/r',kind:'pr',number:1,role:{name:'review'},title:'x',continued:false},at(9));
 // One left: running work counts, new work stops at the cap.
 expect(want(db,1,at(10)).agents).toBe(2);
 recordStart(db,{task:'t2',attempt:1,repo:'o/r',kind:'pr',number:2,role:{name:'review'},title:'x',continued:false},at(9));
 expect(want(db,1,at(10))).toEqual({agents:1,projects:'all',reason:'daily',wake:new Date(2026,11,16).getTime()});
 setDaily(db,0);
 writeSettings(db,{quotaUntil:at(15).getTime()});
 expect(want(db,0,at(10))).toEqual({agents:0,projects:'all',reason:'quota',wake:at(15).getTime()});
 expect(want(db,0,at(16)).agents).toBe(3);
 writeSettings(db,{quotaUntil:0,paused:true});
 expect(want(db,0,at(16)).reason).toBe('paused');
});

test('the dashboard shows tasks with their state, handoffs, subtasks under parents and usage',()=>{
 const run=(o:object)=>({task:'t1',attempt:1,repo:'octo/demo',kind:'pr',number:7,role:'review',title:'Fix it',started:0,continued:false,phase:'running',events:42,lastTool:'Edit',checkpoints:1,usage:{input_tokens:12300,output_tokens:900,cost_usd:0.42},waiting:false,...o});
 const snap={hub:'https://hub',login:'octocat',connection:{kind:'online',text:'Online'},want:{agents:2,projects:'all'},settings:{enabled:true,agents:2,paused:false,quotaUntil:null,background:true},
  running:[run({continued:true}),run({task:'c1',number:8,parent:'t1',waiting:true,lastTool:'mcp__kinetic__approval.request'}),run({task:'t3',number:9,phase:'stopping',handoff:'agent:t9'})],
  outbox:0,activity:[{at:0,kind:'room',text:'octo/demo#7 review · room.post #lobby'}],scope:{mode:'all'},limits:{hours:null,inside:true,today:3,cap:null},contribution:{today:1,week:2,total:3},
  usage:{today:{input_tokens:1000,output_tokens:100,cost_usd:1.5},total:{input_tokens:2000000,output_tokens:3000}}} as never;
 const v=toView(snap,{node:'atlas',now:new Date(60000),selected:0,message:'',help:false,prompt:null,readOnly:true});
 expect(v.jobs.map(j=>[j.number,j.child,j.state])).toEqual([[7,false,'running'],[8,true,'waiting for approval'],[9,false,'handing off']]);
 expect(v.jobs[0]!.detail).toBe('continued from another agent · 42 events · Edit · 12.3k in · 900 out · $0.42');
 expect(v.jobs[1]!.detail).toContain('#approval.request');
 expect(v.enabled).toEqual([]);
 const text=render(v,160,30).replace(/\x1b\[[0-9;]*m/g,'');
 for(const s of ['@octocat','Online','octo/demo#7','↳ octo/demo#8','waiting for approval','handing off','1.0k in · 100 out · $1.50','2.0M in · 3.0k out','room.post #lobby'])expect(text).toContain(s);
 expect(toView(null,{node:'atlas',now:new Date(),selected:0,message:'',help:false,prompt:null,readOnly:true}).connection).toBe('Not running');
});
