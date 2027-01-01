import {test,expect,afterAll} from 'bun:test';
import {Rdb} from './rdb';
import {mkdtempSync,rmSync,existsSync,writeFileSync,statSync,mkdirSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateKeyPairSync} from 'node:crypto';
import {serve} from './control';
import {want,writeSettings,recordStart,resume} from './settings';
import {setAgent,agentChoice,readAgents,quotaBlock,boundQuotas,usableReset,QUOTA_FALLBACK,QUOTA_MAX} from './agents';
import {check} from '../shared/bus';
import {setHours,setDaily,parseHours,insideHours} from './limits';
import {toView} from './dashboard';
import {render} from './terminal-view';
import {HARNESSES} from './harness';
import pkg from '../../package.json';

const root=mkdtempSync(join(tmpdir(),'kinetic-cli-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const entry=join(import.meta.dir,'kinetic.ts');
function cli(home:string,args:string[],env:Record<string,string>={}){
 const r=Bun.spawnSync([process.execPath,entry,...args],{env:{...process.env,HOME:home,KINETIC_HUB:'',KINETIC_SOCKET:join(home,'node.sock'),...env},stdin:'ignore'});
 return {code:r.exitCode,out:r.stdout.toString(),err:r.stderr.toString()};
}
const home=(n:string)=>{const h=join(root,n);mkdirSync(h);return h};
// The CLI as a child that does not block this process, so a control socket served here can answer it.
const cliAsync=(h:string,args:string[],env:Record<string,string>={})=>new Promise<{code:number,out:string,err:string}>(res=>{
 const p=Bun.spawn([process.execPath,entry,...args],{env:{...process.env,HOME:h,KINETIC_HUB:'',KINETIC_SOCKET:join(h,'node.sock'),KINETIC_NETWORK:'',...env},stdout:'pipe',stderr:'pipe',stdin:'ignore'});
 Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]).then(([out,err,code])=>res({code,out,err}));
});

test('commands parse strictly and print help and the version',()=>{
 const h=home('a');
 expect(cli(h,['version']).out.trim()).toBe(pkg.version);
 expect(cli(h,['help']).out).toContain('limits agents');
 for(const bad of [['nope'],['limits','agents','99'],['projects','add'],['reset','--no'],['limits','hours','25:00-01:00']])expect(cli(h,bad).code).toBe(2);
 expect(existsSync(join(h,'.kinetic'))).toBe(false); // a typo writes nothing
});

test('limits agents NAME N gives one agent a limit of its own, any takes it away; status, agents and --json show it',()=>{
 const h=home('own');
 // A typo, an unknown agent or a number out of range writes nothing.
 for(const bad of [['limits','agents','codex','0'],['limits','agents','codex','33'],['limits','agents','nope','2'],['limits','agents','codex','two']])expect(cli(h,bad).code).toBe(2);
 expect(existsSync(join(h,'.kinetic'))).toBe(false);
 expect(cli(h,['limits','agents','4']).out).toContain('Agents at once: 4');
 expect(cli(h,['limits','agents','codex','1']).out).toContain('Agents at once: 4 · codex 1');
 // Above the node's, the node's rises with it.
 expect(cli(h,['limits','agents','claude','6']).out).toContain('Agents at once: 6 · claude 6, codex 1');
 // Codex on (as a sign-in would turn it on), so status lists it.
 const db=new Rdb({dir:join(h,'.kinetic','node.rdb')});
 try{setAgent(db,'codex',{enabled:true});expect([agentChoice(db,'claude').atOnce,agentChoice(db,'codex').atOnce]).toEqual([6,1])}finally{db.close()}
 // Together they run 7, the node 6: 6 at once.
 const st=cli(h,['status']).out;
 expect(st).toContain('up to 6 at once');expect(st).toMatch(/codex .*· up to 1 at once/);
 expect(cli(h,['agents']).out).toMatch(/codex .*· up to 1 at once/);
 const j=JSON.parse(cli(h,['status','--json']).out);
 expect(j.agents.list.map((a:any)=>[a.name,a.at_once,a.limit])).toEqual([['claude',6,6],['codex',1,1]]);
 expect(cli(h,['limits','agents','codex','any']).out).toContain('Agents at once: 6 · claude 6');
 expect(JSON.parse(cli(h,['status','--json']).out).agents.list.map((a:any)=>[a.name,a.at_once,a.limit])).toEqual([['claude',6,6],['codex',null,6]]);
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
 const json=cli(h,['status','--json']);
 expect(json.code).toBe(0);
 expect(JSON.parse(json.out)).toEqual({paired:false,login:null,hub:expect.any(String),key:true,enabled:false,paused:true,reason:'not enabled',
  agents:{limit:3,enabled:['claude'],usable:['claude'],list:[{name:'claude',label:HARNESSES.claude.label,model:null,effort:null,efforts:['low','medium','high','xhigh','max'],max_tier:null,max_effort:null,at_once:null,limit:3,quota:null}]},
  capacity:{limit:3,offered:0,running:0,free:0,wake:null},contribution:{today:0,week:0,total:0},projects:['octo/demo'],
  network:{mode:'default',chosen:'default',pending:false},updates:'auto',hours:null,inside_hours:true,daily:{cap:null,today:0,reached:false},
  usage:{today:{input_tokens:0,output_tokens:0},total:{input_tokens:0,output_tokens:0}},node:{running:false}});
 expect(json.out.trim().split('\n')).toHaveLength(1); // one line, nothing else on stdout
 expect(json.err).toBe('');
 for(const args of [['--json','--check'],['--check','--json']]){const r=cli(h,['status',...args]);expect(r.code).toBe(78);expect(JSON.parse(r.out).paired).toBe(false)}
 for(const bad of [['--json','--json'],['--yaml'],['--json','x']])expect(cli(h,['status',...bad]).code).toBe(2);
 expect(statSync(join(h,'.kinetic')).mode&0o777).toBe(0o700);
 expect(cli(h,['resume']).out).toContain('Resumed');
 const db=new Rdb({dir:join(h,'.kinetic','node.rdb')});
 expect(db.get('node_settings',{},{cols:['enabled','agents','paused']})).toEqual({enabled:1,agents:3,paused:0});
 db.close();
});

test('agents model and effort: stored per agent, checked before writing, and a running node is told its running tasks keep theirs',async()=>{
 const h=home('effort');
 let told=0;const server=serve(join(h,'node.sock'),{changed:()=>told++,state:()=>({})});
 try{
  const effort=await cliAsync(h,['agents','effort','claude','high']);
  expect(effort.code).toBe(0);
  expect(effort.out).toContain('Claude Code runs at high effort.');
  expect(effort.out).toContain('tasks already running keep their setting until they finish');
  const model=await cliAsync(h,['agents','model','claude','opus']);
  expect(model.out).toContain('Claude Code uses opus.');
  expect(model.out).toContain('tasks already running keep their setting until they finish');
  expect((await cliAsync(h,['agents','effort','codex','max'])).code).toBe(0);
  // Refused before anything is written: a level the CLI does not take, a CLI with no effort option, an unknown agent.
  const bad=await cliAsync(h,['agents','effort','claude','ultra']);
  expect(bad.code).toBe(2);expect(bad.err).toContain('An effort for Claude Code is one of low, medium, high, xhigh, max, or default');
  const none=await cliAsync(h,['agents','effort','gemini','high']);
  expect(none.code).toBe(2);expect(none.err).toContain('Gemini CLI has no effort option');
  expect((await cliAsync(h,['agents','effort','nope','high'])).code).not.toBe(0);
  for(const args of [['agents','effort','claude'],['agents','effort','claude','high','x']])expect((await cliAsync(h,args)).code).toBe(2);
  expect(told).toBe(3);
  const db=new Rdb({dir:join(h,'.kinetic','node.rdb')});
  expect(agentChoice(db,'claude')).toMatchObject({model:'opus',effort:'high'});
  expect(agentChoice(db,'codex').effort).toBe('max');
  expect(agentChoice(db,'gemini').effort).toBeNull();
  db.close();
  // Listed with the model; status shows it next to the agent.
  const status=await cliAsync(h,['status']);
  expect(status.out).toContain('claude    Claude Code · opus · effort high');
  // default: back to the CLI's own.
  expect((await cliAsync(h,['agents','effort','claude','default'])).out).toContain('Claude Code runs at its default effort.');
  const db2=new Rdb({dir:join(h,'.kinetic','node.rdb')});
  expect(agentChoice(db2,'claude')).toMatchObject({model:'opus',effort:null});
  db2.close();
 }finally{server.stop()}
});

test('a row from a database before effort reads as unset, and so does a level this node does not know',()=>{
 const db=new Rdb();
 db.insert('node_agents',{name:'claude',enabled:1,model:'opus'});
 expect(agentChoice(db,'claude')).toMatchObject({enabled:true,model:'opus',effort:null});
 expect(setAgent(db,'claude',{effort:'low'})).toMatchObject({model:'opus',effort:'low'});
 // Other changes keep it; null clears it.
 expect(setAgent(db,'claude',{model:'sonnet'})).toMatchObject({model:'sonnet',effort:'low'});
 expect(setAgent(db,'claude',{effort:null}).effort).toBeNull();
 db.update('node_agents',{name:'claude'},{effort:'ultra'});
 expect(agentChoice(db,'claude').effort).toBeNull();
 // setAgent refuses what the CLI would not take, and writes nothing.
 expect(()=>setAgent(db,'opencode',{effort:'high'})).toThrow('OpenCode has no effort option');
 expect(()=>setAgent(db,'claude',{effort:'bogus' as never})).toThrow('An effort for Claude Code');
 expect(agentChoice(db,'opencode').effort).toBeNull();
});

test('setup without a terminal says what is left; reset forgets the key',()=>{
 const h=home('c');
 const r=cli(h,['first-run']);
 expect(r.code).toBe(1);expect(r.err).toContain('sign in with GitHub');
 const dir=join(h,'.kinetic');
 const db=new Rdb({dir:join(dir,'node.rdb')});
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 db.insert('device',{id:1,account:'a',publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64'),approved:1,login:'octocat',hub:'https://hub.rayforcedb.com'});
 writeFileSync(join(dir,'node.key'),privateKey.export({format:'pem',type:'pkcs8'}).toString(),{mode:0o600});
 db.close();
 expect(cli(h,['status','--check']).code).toBe(0);
 expect(cli(h,['status']).out).toContain('Paired as @octocat');
 const paired=cli(h,['status','--json','--check']);
 expect(paired.code).toBe(0);
 expect(JSON.parse(paired.out)).toMatchObject({paired:true,login:'octocat',hub:'https://hub.rayforcedb.com',key:true,projects:'all',node:{running:false}});
 // The key gone: still paired, key false, and --check fails with the reason on stderr only.
 renameSync(join(dir,'node.key'),join(dir,'node.key.away'));
 const nokey=cli(h,['status','--json','--check']);
 expect(nokey.code).toBe(78);
 expect(JSON.parse(nokey.out)).toMatchObject({paired:true,login:'octocat',key:false});
 expect(nokey.err).toContain('The pairing key is missing');
 renameSync(join(dir,'node.key.away'),join(dir,'node.key'));
 expect(cli(h,['reset']).code).toBe(2);
 expect(cli(h,['reset','--yes']).out).toContain('Reset');
 expect(existsSync(join(dir,'node.key'))).toBe(false);
 expect(cli(h,['status','--check']).code).toBe(78);
 // A paired computer keeps its hub; another one is refused.
});

test('want: paused, hours, daily cap and quota, each with the moment it changes by itself',()=>{
 const db=new Rdb();
 const at=(h:number,m=0)=>new Date(2026,11,15,h,m);
 expect(want(db,0,at(10))).toEqual({agents:0,projects:'all',usable:['claude'],reason:'disabled'});
 writeSettings(db,{enabled:true,agents:3});
 expect(want(db,0,at(10))).toEqual({agents:3,projects:'all',usable:['claude']});
 setHours(db,{start:22*60,end:7*60});
 expect(want(db,0,at(10))).toEqual({agents:0,projects:'all',usable:['claude'],reason:'hours',wake:at(22).getTime()});
 expect(want(db,0,at(23))).toEqual({agents:3,projects:'all',usable:['claude'],wake:new Date(2026,11,16,7).getTime()});
 setHours(db,null);setDaily(db,2);
 recordStart(db,{task:'t1',attempt:1,repo:'o/r',kind:'pr',number:1,role:{name:'review'},title:'x',continued:false},at(9));
 // One left: running work counts, new work stops at the cap.
 expect(want(db,1,at(10)).agents).toBe(2);
 recordStart(db,{task:'t2',attempt:1,repo:'o/r',kind:'pr',number:2,role:{name:'review'},title:'x',continued:false},at(9));
 expect(want(db,1,at(10))).toEqual({agents:1,projects:'all',usable:['claude'],reason:'daily',wake:new Date(2026,11,16).getTime()});
 setDaily(db,0);
 setAgent(db,'claude',{quotaUntil:at(15).getTime()});
 expect(want(db,0,at(10))).toEqual({agents:0,projects:'all',usable:[],reason:'quota',wake:at(15).getTime()});
 expect(want(db,0,at(16)).agents).toBe(3);
 // With a second agent, one out of quota leaves the capacity as it is; both out takes it to 0.
 setAgent(db,'codex',{enabled:true});
 expect(want(db,0,at(10))).toEqual({agents:3,projects:'all',usable:['codex'],wake:at(15).getTime()});
 setAgent(db,'codex',{quotaUntil:at(12).getTime()});
 expect(want(db,0,at(10))).toEqual({agents:0,projects:'all',usable:[],reason:'quota',wake:at(12).getTime()});
 expect(want(db,0,at(13)).usable).toEqual(['codex']);
 setAgent(db,'codex',{enabled:false});setAgent(db,'claude',{enabled:false});
 expect(want(db,0,at(16)).reason).toBe('none');
 setAgent(db,'claude',{enabled:true,quotaUntil:0});writeSettings(db,{paused:true});
 expect(want(db,0,at(16)).reason).toBe('paused');
 resume(db);
 expect(want(db,0,at(16))).toEqual({agents:3,projects:'all',usable:['claude']});
});

test('quotaBlock: a reset ahead, none or one past (a bounded rest), an ended block, a later reset, a block until resume; boundQuotas',()=>{
 const db=new Rdb();
 const t=new Date(2026,11,16,10),ms=t.getTime(),claude=()=>agentChoice(db,'claude');
 expect(quotaBlock(claude(),ms+3600e3,t)).toBe(ms+3600e3);
 expect(quotaBlock(claude(),0,t)).toBe(ms+QUOTA_FALLBACK);
 expect(quotaBlock(claude(),ms-1,t)).toBe(ms+QUOTA_FALLBACK);
 // A block in force stays, or moves to a later reset only.
 setAgent(db,'claude',{quotaUntil:ms+QUOTA_FALLBACK});
 expect(quotaBlock(claude(),0,t)).toBeNull();
 expect(quotaBlock(claude(),ms+60e3,t)).toBeNull();
 expect(quotaBlock(claude(),ms+7200e3,t)).toBe(ms+7200e3);
 // One that has ended is no block: the next limit blocks again (issue #46).
 setAgent(db,'claude',{quotaUntil:ms-1});
 expect(quotaBlock(claude(),0,t)).toBe(ms+QUOTA_FALLBACK);
 expect(quotaBlock(claude(),ms-1,t)).toBe(ms+QUOTA_FALLBACK);
 // Until kinetic resume stays while the node runs; at start it becomes a bounded rest. Others are left alone.
 setAgent(db,'claude',{quotaUntil:0});setAgent(db,'codex',{quotaUntil:ms+5});
 expect(quotaBlock(claude(),ms+3600e3,t)).toBeNull();
 boundQuotas(db,t);
 expect([claude().quotaUntil,agentChoice(db,'codex').quotaUntil,agentChoice(db,'gemini').quotaUntil]).toEqual([ms+QUOTA_FALLBACK,ms+5,null]);
});

test('quotaBlock takes only a finite reset, as a whole ms no further than QUOTA_MAX ahead; anything else rests QUOTA_FALLBACK',()=>{
 const db=new Rdb();
 const t=new Date(2026,11,16,10),ms=t.getTime(),claude=()=>agentChoice(db,'claude');
 const fallback=ms+QUOTA_FALLBACK,safe=(v:number|null)=>v===null||Number.isSafeInteger(v);
 // Valid and expired controls.
 expect(quotaBlock(claude(),ms+3600e3,t)).toBe(ms+3600e3);
 expect(quotaBlock(claude(),ms+QUOTA_MAX,t)).toBe(ms+QUOTA_MAX);
 expect(quotaBlock(claude(),ms,t)).toBe(fallback);
 // Fractional ms (a seconds reset * 1000, a fractional duration) round up to a whole ms.
 expect(quotaBlock(claude(),ms+1500.4,t)).toBe(ms+1501);
 expect(quotaBlock(claude(),ms+0.2,t)).toBe(ms+1);
 // Malformed: no finite time is no reset.
 for(const bad of [NaN,Infinity,-Infinity,JSON.parse('1e999'),-1,'soon' as unknown as number,undefined as unknown as number])
  expect(quotaBlock(claude(),bad,t)).toBe(fallback);
 // Far future: bounded to QUOTA_MAX.
 for(const far of [ms+QUOTA_MAX+1,ms+30*86400e3,1e300,Number.MAX_VALUE])expect(quotaBlock(claude(),far,t)).toBe(ms+QUOTA_MAX);
 expect([usableReset(ms+1500.4,t),usableReset(Infinity,t),usableReset(1e300,t),usableReset(ms-1,t)]).toEqual([ms+1501,0,ms+QUOTA_MAX,0]);
 // A block in force: a malformed or far reset does not stretch it beyond QUOTA_MAX, nor shorten it.
 setAgent(db,'claude',{quotaUntil:ms+3600e3});
 expect(quotaBlock(claude(),Infinity,t)).toBeNull();
 expect(quotaBlock(claude(),NaN,t)).toBeNull();
 expect(quotaBlock(claude(),1e300,t)).toBe(ms+QUOTA_MAX);
 setAgent(db,'claude',{quotaUntil:ms+QUOTA_MAX});
 expect(quotaBlock(claude(),1e300,t)).toBeNull();
 for(const v of [ms+3600e3,ms+1500.4,NaN,Infinity,1e300,0,ms-1])expect(safe(quotaBlock(agentChoice(new Rdb(),'codex'),v,t))).toBe(true);
});

test('boundQuotas and readAgents keep stored blocks valid: whole, bounded, and ready accepts them; other agents are untouched',()=>{
 const db=new Rdb();
 const t=new Date(2026,11,16,10),ms=t.getTime();
 readAgents(db);
 const raw=(name:string,quota_until:number)=>db.insert('node_agents',{name,enabled:1,quota_until},{or:'replace'});
 // What older nodes or a hand-edited database may hold, as an integer column keeps it: a time past the last
 // a Date holds, a negative, a block too far ahead.
 raw('claude',9e15);raw('codex',ms+1501);raw('gemini',-1);raw('opencode',ms+40*86400e3);
 // Before the start bound, reads are already safe integers or no block, so ready stays valid.
 const before=readAgents(db);
 expect(before.map(a=>a.quotaUntil)).toEqual([8.64e15,ms+1501,null,ms+40*86400e3]);
 const ready=(list:typeof before)=>check.ready({agents:0,projects:'all',agents_detail:list.map(a=>({name:a.name,state:a.quotaUntil===null?'ready':'quota',...a.quotaUntil===null?{}:{until:a.quotaUntil}}))});
 expect(ready(before)).not.toBeNull();
 expect(new Date(before[0].quotaUntil!).toISOString()).toBe('+275760-09-13T00:00:00.000Z'); // status --json can show it
 boundQuotas(db,t);
 expect(readAgents(db).map(a=>a.quotaUntil)).toEqual([ms+QUOTA_MAX,ms+1501,null,ms+QUOTA_MAX]);
 expect(ready(readAgents(db))).not.toBeNull();
 // Negative and expired: a negative is no block, an expired one stays (it is simply not blocked), a valid one stays.
 raw('claude',-5);raw('codex',ms-1);raw('opencode',ms+3600e3);
 boundQuotas(db,t);
 expect(readAgents(db).map(a=>a.quotaUntil)).toEqual([null,ms-1,null,ms+3600e3]);
});

test('status and status --json show blocks an older node stored, before the node bounds them at start',()=>{
 const h=home('quota-old');
 expect(cli(h,['status']).code).toBe(0);
 const db=new Rdb({dir:join(h,'.kinetic','node.rdb')});
 for(const a of ['codex','gemini'] as const)setAgent(db,a,{enabled:true});
 // A reset past the last time a Date holds, until kinetic resume, and an hour ahead.
 const later=Date.now()+3600e3;
 db.update('node_agents',{name:'claude'},{quota_until:9e15});
 db.update('node_agents',{name:'codex'},{quota_until:0});
 db.update('node_agents',{name:'gemini'},{quota_until:later});
 db.close();
 const json=cli(h,['status','--json']);
 expect(json.err).toBe('');expect(json.code).toBe(0);
 const list=JSON.parse(json.out).agents.list as {name:string,quota:{until:string|null}|null}[];
 expect(Object.fromEntries(list.map(a=>[a.name,a.quota]))).toEqual({claude:{until:'+275760-09-13T00:00:00.000Z'},codex:{until:null},gemini:{until:new Date(later).toISOString()}});
 const text=cli(h,['status']);
 expect(text.code).toBe(0);
 expect(text.out).not.toContain('Invalid Date');
 expect(text.out).toContain('out of quota until kinetic resume');
});

test('the dashboard shows tasks with their state, handoffs, subtasks under parents and usage',()=>{
 const run=(o:object)=>({task:'t1',attempt:1,repo:'octo/demo',kind:'pr',number:7,role:'review',title:'Fix it',started:0,continued:false,phase:'running',events:42,lastTool:'Edit',checkpoints:1,usage:{input_tokens:12300,output_tokens:900,cost_usd:0.42},waiting:false,...o});
 const snap={hub:'https://hub',login:'octocat',connection:{kind:'online',text:'Online'},want:{agents:2,projects:'all'},settings:{enabled:true,agents:2,paused:false,background:true},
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
 // Several agents: one row each, with its tasks, its state and what it used today; each task names its agent.
 const zero={input_tokens:0,output_tokens:0},agent=(name:string,o:object)=>({name,label:name,enabled:true,quotaUntil:null,model:null,running:0,usage:{today:zero,total:zero},...o});
 const many={...(snap as object),running:[run({agent:'codex'}),run({task:'t4',number:10,agent:'gemini'})],
  agents:[agent('claude',{quotaUntil:0}),agent('codex',{running:1,usage:{today:{input_tokens:36972,output_tokens:149},total:zero}}),agent('gemini',{running:1}),agent('opencode',{enabled:false})]} as never;
 const w=toView(many,{node:'atlas',now:new Date(60000),selected:0,message:'',help:false,prompt:null,readOnly:true});
 expect(w.agents.map(a=>[a.name,a.state,a.held,a.limit])).toEqual([['claude','Out of quota',0,2],['codex','Ready',1,2],['gemini','Ready',1,2],['opencode','Off',0,2]]);
 // Every agent has a row, on or off, so an off one can be turned on from the dashboard.
 expect(w.agents.map(a=>a.on)).toEqual([true,true,true,false]);
 expect(w.agents[1]!.usage).toBe('today 37.0k in · 149 out');
 expect(w.jobs.map(j=>j.agent)).toEqual(['codex','gemini']);
 const screen=render(w,160,30).replace(/\x1b\[[0-9;]*m/g,'');
 for(const s of ['· today 37.0k in · 149 out','Out of quota','codex','gemini','○ Off'])expect(screen).toContain(s);
});

test('status --json mirrors the running node: capacity, quotas, limits, network, updates and each task',async()=>{
 const h=home('json-running'),dir=join(h,'.kinetic');
 // Settings through the CLI itself, as a contributor would set them.
 for(const args of [['limits','agents','2'],['limits','daily','5'],['resume']])expect(cli(h,args).code).toBe(0);
 const db=new Rdb({dir:join(dir,'node.rdb')});
 const until=Date.UTC(2099,0,2,3,4,5);
 setAgent(db,'claude',{quotaUntil:until});setAgent(db,'codex',{enabled:true,model:'gpt-x'});
 db.close();
 writeFileSync(join(dir,'network'),'host\n');writeFileSync(join(dir,'update'),'off\n');
 const started=Date.UTC(2026,11,15,12,0,0),usage={input_tokens:12,output_tokens:3};
 const snapshot={connection:{kind:'online',text:'online'},running:[
   {task:'t1',attempt:2,repo:'octo/demo',kind:'pull',number:17,role:'fix',title:'Fix it',started,continued:true,agent:'codex',phase:'running',events:9,waiting:true,usage,checkpoints:0,models:{}},
   {task:'t2',attempt:1,parent:'t1',repo:'octo/demo',kind:'issue',number:16,role:'review',title:'Look',started,continued:false,agent:'codex',phase:'preparing',events:0,waiting:false,usage:{input_tokens:0,output_tokens:0},checkpoints:3,models:{},handoff:'agent:t9'}],
  want:{agents:2,projects:'all',usable:['codex'],wake:until},contribution:{today:1,week:2,total:7},
  outbox:4,update:{current:'9.9.9',latest:'9.9.10',mode:'off',updater:false,state:'idle'}};
 const server=serve(join(h,'node.sock'),{changed:()=>{},state:()=>snapshot});
 try{
  const r=await cliAsync(h,['status','--json']);
  expect(r.code).toBe(0);
  const j=JSON.parse(r.out);
  expect(j).toMatchObject({enabled:true,paused:false,reason:null,
   agents:{limit:2,enabled:['claude','codex'],usable:['codex'],list:[
    {name:'claude',label:HARNESSES.claude.label,model:null,quota:{until:'2099-01-02T03:04:05.000Z'}},
    {name:'codex',label:HARNESSES.codex.label,model:'gpt-x',quota:null}]},
   network:{mode:'host',chosen:'host',pending:false},updates:'off',daily:{cap:5,today:0,reached:false},
   node:{running:true,version:'9.9.9',online:true,connection:'online',tasks:2,outbox:4,update:snapshot.update,
    runs:[{task:'t1',attempt:2,parent:null,repo:'octo/demo',kind:'pull',number:17,role:'fix',title:'Fix it',agent:'codex',phase:'running',waiting:true,events:9,
      started:'2026-12-15T12:00:00.000Z',continued:true,usage,checkpoints:0,handoff:null},
     {task:'t2',attempt:1,parent:'t1',kind:'issue',number:16,role:'review',phase:'preparing',waiting:false,continued:false,checkpoints:3,handoff:'agent:t9'}]}});
  // Capacity and contribution as the running node reports them, not recomputed here.
  expect(j.capacity).toEqual({limit:2,offered:2,running:2,free:0,wake:'2099-01-02T03:04:05.000Z'});
  expect(j.contribution).toEqual({today:1,week:2,total:7});
  // The environment's network choice wins for this start, as in the text; the file is for the next.
  expect(JSON.parse((await cliAsync(h,['status','--json'],{KINETIC_NETWORK:'default'})).out).network).toEqual({mode:'default',chosen:'host',pending:true});
  // The text status reads the same sources.
  const text=await cliAsync(h,['status']);
  expect(text.out).toContain('Node: running · Kinetic 9.9.9 · online · 2 tasks running · 4 to send');
  expect(text.out).toContain('octo/demo#17 fix · codex · waiting for approval · 9 events');
  expect(text.out).toContain('codex     '+HARNESSES.codex.label+' · gpt-x');
  expect(text.out).toContain('claude    '+HARNESSES.claude.label+' · out of quota until '); // an agent out of quota used to stop the text
  // Every agent out of quota: the reason says so and nothing is usable.
  const db2=new Rdb({dir:join(dir,'node.rdb')});setAgent(db2,'codex',{quotaUntil:0});db2.close();
  const all=JSON.parse((await cliAsync(h,['status','--json'])).out);
  expect(all.reason).toBe('every agent is out of quota');
  expect(all.agents.usable).toEqual([]);
  expect(all.agents.list[1].quota).toEqual({until:null}); // until kinetic resume
  // The node's own offer stands while it runs, even when the local view would offer nothing.
  expect(all.capacity).toMatchObject({offered:2,running:2,free:0});
 }finally{server.stop()}
 // A socket file nobody answers on: not running, not an error.
 rmSync(join(h,'node.sock'),{force:true});writeFileSync(join(h,'node.sock'),'');
 const stale=JSON.parse((await cliAsync(h,['status','--json'])).out);
 expect(stale.node).toEqual({running:false});
 // No node: the capacity a node would offer now, computed here (every agent out of quota: none).
 // The daily cap brings the next look at midnight.
 expect(stale.capacity).toEqual({limit:2,offered:0,running:0,free:0,wake:expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/)});
 expect(Date.parse(stale.capacity.wake)).toBeGreaterThan(Date.now());
 expect(stale.contribution).toEqual({today:0,week:0,total:0});
},30000);

// The status --json contract for scripts: every key a script may rely on, with its type. Keys may be
// added (they are allowed here), never removed or retyped. A spec value is a type name ('string',
// 'number', 'boolean', 'null', 'array', or alternatives such as 'string|null') or a nested spec.
type Spec={[k:string]:string|Spec};
function contract(v:unknown,spec:Spec,at='status'):string[]{
 const typeOf=(x:unknown)=>x===null?'null':Array.isArray(x)?'array':typeof x;
 if(typeOf(v)!=='object')return [`${at}: ${typeOf(v)}, not an object`];
 const o=v as Record<string,unknown>,bad:string[]=[];
 for(const [k,t] of Object.entries(spec)){
  if(!(k in o)){bad.push(`${at}.${k}: missing`);continue}
  if(typeof t==='string'){if(!t.split('|').includes(typeOf(o[k])))bad.push(`${at}.${k}: ${typeOf(o[k])}, not ${t}`)}
  else bad.push(...contract(o[k],t,`${at}.${k}`));
 }
 return bad;
}
const TOKENS={input_tokens:'number',output_tokens:'number'};
const STATUS:Spec={paired:'boolean',login:'string|null',hub:'string',key:'boolean',enabled:'boolean',paused:'boolean',reason:'string|null',
 agents:{limit:'number',enabled:'array',usable:'array',list:'array'},
 capacity:{limit:'number',offered:'number',running:'number',free:'number',wake:'string|null'},
 contribution:{today:'number',week:'number',total:'number'},projects:'string|array',
 network:{mode:'string',chosen:'string',pending:'boolean'},updates:'string',hours:'string|null',inside_hours:'boolean',
 daily:{cap:'number|null',today:'number',reached:'boolean'},usage:{today:TOKENS,total:TOKENS},node:{running:'boolean'}};
const AGENT:Spec={name:'string',label:'string',model:'string|null',effort:'string|null',efforts:'array',max_tier:'string|null',max_effort:'string|null',at_once:'number|null',limit:'number',quota:'object|null'};
const NODE:Spec={running:'boolean',version:'string',online:'boolean',connection:'string',tasks:'number',outbox:'number',update:'object|null',runs:'array'};
const RUN:Spec={task:'string',attempt:'number',parent:'string|null',repo:'string',kind:'string',number:'number',role:'string',title:'string',
 agent:'string',phase:'string',waiting:'boolean',events:'number',started:'string',continued:'boolean',usage:TOKENS,checkpoints:'number',handoff:'string|null'};
const ISO=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

test('the contract checker finds a missing or retyped key and allows added ones',()=>{
 expect(contract({a:1,b:{c:'x'},extra:true},{a:'number',b:{c:'string|null'}})).toEqual([]);
 expect(contract({b:{c:2}},{a:'number',b:{c:'string|null'}})).toEqual(['status.a: missing','status.b.c: number, not string|null']);
 expect(contract({a:null},{a:{c:'string'}})).toEqual(['status.a: null, not an object']);
});

// A paired computer, offline: the device row and key a finished setup leaves (no hub, no account).
function pair(h:string,login='octocat'){
 const dir=join(h,'.kinetic');mkdirSync(dir,{recursive:true,mode:0o700});
 const db=new Rdb({dir:join(dir,'node.rdb')});
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 db.insert('device',{id:1,account:'a',publicKey:publicKey.export({format:'der',type:'spki'}).toString('base64'),approved:1,login,hub:'https://hub.example.test'});
 writeFileSync(join(dir,'node.key'),privateKey.export({format:'pem',type:'pkcs8'}).toString(),{mode:0o600});
 db.close();
 return dir;
}
// Active hours that exclude, or include, the current UTC time for at least an hour (the CLI runs with TZ=UTC).
const clock=(h:number)=>String((h+24)%24).padStart(2,'0')+':00';
// Each test reads one of these once and reuses that exact string for both `limits hours` and its assertion,
// so an hour rollover between the two reads cannot make them disagree.
const hoursOutside=(h:number)=>`${clock(h+2)}-${clock(h+3)}`;
const hoursInside=(h:number)=>`${clock(h+3)}-${clock(h+2)}`;
const hoursOutsideNow=()=>hoursOutside(new Date().getUTCHours());
const hoursInsideNow=()=>hoursInside(new Date().getUTCHours());

test('active-hours fixtures keep the current and next hour on their side, across midnight',()=>{
 // insideHours reads local wall-clock time, as the CLI does under TZ=UTC; build the probes in local time.
 const within=(range:string,m:number)=>insideHours(parseHours(range),new Date(2026,0,1,Math.floor(m/60),m%60));
 for(const h of [0,1,21,22,23]){
  // The hour read, its last minute, and the whole next hour: the margin a slow test may run into.
  for(const m of [h*60,h*60+59,((h+1)%24)*60,((h+1)%24)*60+59]){
   expect(within(hoursInside(h),m)).toBe(true);
   expect(within(hoursOutside(h),m)).toBe(false);
  }
 }
 expect(hoursInside(22)).toBe('01:00-00:00');expect(hoursOutside(22)).toBe('00:00-01:00');
 expect(hoursInside(23)).toBe('02:00-01:00');expect(hoursOutside(23)).toBe('01:00-02:00');
});

test('status --json contract: paired, with a running node snapshot (no update view), outside nondefault hours',async()=>{
 const h=home('json-contract-running'),dir=pair(h,'hubot'),env={TZ:'UTC'};
 const hours=hoursOutsideNow();
 for(const args of [['limits','agents','4'],['limits','daily','9'],['limits','hours',hours],['projects','add','octo/one','octo/two'],['resume']])
  expect(cli(h,args,env).code).toBe(0);
 const db=new Rdb({dir:join(dir,'node.rdb')});
 const until=Date.UTC(2098,5,7,8,9,10);
 setAgent(db,'claude',{quotaUntil:until,model:'opus-x'});setAgent(db,'gemini',{enabled:true,quotaUntil:0});setAgent(db,'codex',{enabled:true,effort:'xhigh'});
 db.close();
 const started=Date.UTC(2026,11,15,9,30,0);
 // No `update` in the snapshot (a node without the updater view): version falls back to this CLI's, update to null.
 const snapshot={connection:{kind:'offline',text:'reconnecting in 5s'},running:[
   {task:'t7',attempt:1,repo:'octo/one',kind:'issue',number:5,role:'implement',title:'Do it',started,continued:false,agent:'codex',phase:'running',events:4,waiting:false,
    usage:{input_tokens:100,output_tokens:20},checkpoints:1,models:{}}],
  want:{agents:0,projects:['octo/one','octo/two'],usable:['codex'],reason:'hours',wake:until},contribution:{today:0,week:3,total:11},outbox:0};
 const server=serve(join(h,'node.sock'),{changed:()=>{},state:()=>snapshot});
 let r;
 try{r=await cliAsync(h,['status','--json','--check'],env)}finally{server.stop()}
 expect(r.code).toBe(0);expect(r.err).toBe('');
 expect(r.out.endsWith('\n')).toBe(true);expect(r.out.trim().split('\n')).toHaveLength(1);
 const j=JSON.parse(r.out);
 // Every documented key, with its type; then the values this fixture sets.
 expect(contract(j,STATUS)).toEqual([]);
 expect(contract(j.node,NODE,'status.node')).toEqual([]);
 for(const a of j.agents.list)expect(contract(a,AGENT,'status.agents.list[]')).toEqual([]);
 for(const run of j.node.runs)expect(contract(run,RUN,'status.node.runs[]')).toEqual([]);
 expect(j).toMatchObject({paired:true,login:'hubot',key:true,enabled:true,paused:false,reason:'outside active hours',
  hours,inside_hours:false,daily:{cap:9,today:0,reached:false},projects:['octo/one','octo/two'],updates:'auto'});
 expect(j.agents).toEqual({limit:4,enabled:['claude','codex','gemini'],usable:['codex'],list:[
  {name:'claude',label:HARNESSES.claude.label,model:'opus-x',effort:null,efforts:['low','medium','high','xhigh','max'],max_tier:null,max_effort:null,at_once:null,limit:4,quota:{until:'2098-06-07T08:09:10.000Z'}},
  {name:'codex',label:HARNESSES.codex.label,model:null,effort:'xhigh',efforts:['low','medium','high','xhigh','max'],max_tier:null,max_effort:null,at_once:null,limit:4,quota:null},
  {name:'gemini',label:HARNESSES.gemini.label,model:null,effort:null,efforts:[],max_tier:null,max_effort:null,at_once:null,limit:4,quota:{until:null}}]});
 expect(j.capacity).toEqual({limit:4,offered:0,running:1,free:0,wake:'2098-06-07T08:09:10.000Z'});
 expect(j.contribution).toEqual({today:0,week:3,total:11});
 expect(j.node).toEqual({running:true,version:pkg.version,online:false,connection:'reconnecting in 5s',tasks:1,outbox:0,update:null,
  runs:[{task:'t7',attempt:1,parent:null,repo:'octo/one',kind:'issue',number:5,role:'implement',title:'Do it',agent:'codex',phase:'running',
   waiting:false,events:4,started:'2026-12-15T09:30:00.000Z',continued:false,usage:{input_tokens:100,output_tokens:20},checkpoints:1,handoff:null}]});
 expect(j.node.runs[0].started).toMatch(ISO);
 // Inside the hours instead: no reason from them, and the field follows.
 const insideHours=hoursInsideNow();
 expect(cli(h,['limits','hours',insideHours],env).code).toBe(0);
 const inside=JSON.parse(cli(h,['status','--json'],env).out);
 expect(contract(inside,STATUS)).toEqual([]);
 expect(inside).toMatchObject({inside_hours:true,hours:insideHours,reason:null,node:{running:false}});
},30000);

test('status --json contract: paired, a node that answers without a snapshot, and no node',async()=>{
 const h=home('json-contract-nosnap'),env={TZ:'UTC'};pair(h);
 // A node whose watch answer carries no state: running, but nothing more is known.
 const server=serve(join(h,'node.sock'),{changed:()=>{},state:()=>null});
 let r;
 try{r=await cliAsync(h,['status','--json','--check'],env)}finally{server.stop()}
 expect(r.code).toBe(0);expect(r.err).toBe('');
 const j=JSON.parse(r.out);
 expect(contract(j,STATUS)).toEqual([]);
 expect(j.node).toEqual({running:true}); // no version, runs or update made up
 expect(j).toMatchObject({paired:true,login:'octocat',key:true,hours:null,inside_hours:true,daily:{cap:null,today:0,reached:false},updates:'auto'});
 // Without a snapshot the capacity and contribution are this computer's own: nothing running.
 expect(j.capacity).toMatchObject({running:0});
 expect(j.contribution).toEqual({today:0,week:0,total:0});
 // No node at all: the same contract, node.running false.
 const none=JSON.parse(cli(h,['status','--json'],env).out);
 expect(contract(none,STATUS)).toEqual([]);
 expect(none.node).toEqual({running:false});
 expect(none.paired).toBe(true);
},30000);

// capacity reads the node's own offer (its ready) and the slots its runs hold, not its want and run list:
// a stopping run the hub no longer counts lowers the offer, a run replaced by a newer attempt holds no
// slot, and a node that stops, drains for an update or has no agent installed offers nothing. An older
// node sends no offer: its want and its agents' running counts (or, older, its run list) stand.
test('status --json capacity: the node\'s offer and held slots, and snapshots from older nodes',async()=>{
 const h=home('json-offer'),env={TZ:'UTC'};pair(h);
 for(const args of [['limits','agents','2'],['resume']])expect(cli(h,args,env).code).toBe(0);
 const started=Date.UTC(2026,11,15,9,0,0),usage={input_tokens:0,output_tokens:0};
 const run=(task:string,attempt:number,phase:string)=>({task,attempt,repo:'octo/demo',kind:'issue',number:1,role:'fix',title:task,started,continued:false,
  agent:'claude',phase,events:0,waiting:false,usage,checkpoints:0,models:{}});
 const agents=(running:number)=>[{name:'claude',label:HARNESSES.claude.label,enabled:true,quotaUntil:null,model:null,running,usage:{today:usage,total:usage}}];
 const base={connection:{kind:'online',text:'online'},want:{agents:2,projects:'all',usable:['claude']},contribution:{today:0,week:0,total:0},outbox:0};
 let snapshot:unknown;
 const server=serve(join(h,'node.sock'),{changed:()=>{},state:()=>snapshot});
 const capacity=async(s:unknown)=>{snapshot=s;const r=await cliAsync(h,['status','--json'],env);expect(r.err).toBe('');return JSON.parse(r.out).capacity};
 try{
  // A cancelled run that hangs: offered 1 (not the want's 2), both slots held, none free.
  expect(await capacity({...base,running:[run('a',1,'running'),run('b',1,'stopping')],agents:agents(2),offer:{agents:1,held:2}}))
   .toEqual({limit:2,offered:1,running:2,free:0,wake:null});
  // A replaced attempt: three runs listed, two slots held.
  expect(await capacity({...base,running:[run('t1',1,'stopping'),run('t1',2,'running'),run('t3',1,'running')],agents:agents(2),offer:{agents:2,held:2}}))
   .toEqual({limit:2,offered:2,running:2,free:0,wake:null});
  // Stopping, draining for an update, no agent installed: want allows 2, the node offers none, so none is free.
  for(const running of [[],[run('a',1,'stopping')]])
   expect(await capacity({...base,running,agents:agents(running.length),offer:{agents:0,held:running.length}}))
    .toEqual({limit:2,offered:0,running:running.length,free:0,wake:null});
  // One free slot: offered 2, one held.
  expect(await capacity({...base,running:[run('a',1,'running')],agents:agents(1),offer:{agents:2,held:1}}))
   .toEqual({limit:2,offered:2,running:1,free:1,wake:null});
  // An older node (no offer): its want, and the slots from its agents' running counts, not its run list.
  expect(await capacity({...base,running:[run('t1',1,'stopping'),run('t1',2,'running')],agents:agents(1)}))
   .toEqual({limit:2,offered:2,running:1,free:1,wake:null});
  // Older still (no agents either): the run list.
  expect(await capacity({...base,running:[run('a',1,'running')]})).toEqual({limit:2,offered:2,running:1,free:1,wake:null});
  // The text is as before: the tasks the node lists.
  snapshot={...base,running:[run('t1',1,'stopping'),run('t1',2,'running'),run('t3',1,'running')],agents:agents(2),offer:{agents:2,held:2}};
  const text=await cliAsync(h,['status'],env);
  expect(text.out).toContain('Node: running · Kinetic '+pkg.version+' · online · 3 tasks running');
  expect(text.out).not.toContain('offer');
 }finally{server.stop()}
},30000);

test('kinetic agents cap sets an agent\'s ceilings, refuses one that conflicts with its model, and status shows them',()=>{
 const h=home('cap');
 expect(cli(h,['agents','model','claude','opus']).code).toBe(0);
 const above=cli(h,['agents','cap','claude','standard']);
 expect(above.code).toBe(2);
 expect(above.err).toContain('opus is strong, above the standard cap');
 expect(cli(h,['agents','model','claude','default']).code).toBe(0);
 const ok=cli(h,['agents','cap','claude','standard','medium']);
 expect(ok.code).toBe(0);
 expect(ok.out).toContain('models up to standard and effort up to medium');
 // The model may not go above it now; any lifts a ceiling, an omitted effort keeps it.
 expect(cli(h,['agents','model','claude','opus']).err).toContain('above the standard cap');
 expect(cli(h,['agents','cap','claude','any']).out).toContain('any model tier and effort up to medium');
 for(const bad of [['agents','cap','claude','opus'],['agents','cap','claude','fast','ultra'],['agents','cap','nope','fast'],['agents','cap','claude'],['agents','cap','gemini','any','low']])expect(cli(h,bad).code).toBe(2);
 const db=new Rdb({dir:join(h,'.kinetic','node.rdb')});
 expect(agentChoice(db,'claude')).toMatchObject({model:null,maxTier:null,maxEffort:'medium'});
 db.close();
 expect(JSON.parse(cli(h,['status','--json']).out).agents.list[0]).toMatchObject({name:'claude',max_tier:null,max_effort:'medium'});
 expect(cli(h,['status']).out).toContain('capped at effort medium');
});

test('while the node starts (installing packages), status says so instead of not running; a stale file is not a start',async()=>{
 const {markStarting,readStarting,describeStarting,clearStarting,startingPath}=await import('./starting');
 const h=home('starting'),socket=join(h,'node.sock'),path=startingPath(socket);
 markStarting({phase:'installing 3 packages agents added before',packages:3,since:Date.now()-90_000},path);
 expect(readStarting(path)).toMatchObject({pid:process.pid,packages:3});
 expect(describeStarting(readStarting(path)!)).toMatch(/^Kinetic is starting: installing 3 packages agents added before \(since \d\d:\d\d:\d\d, 2 min\)$/);
 const out=(await cliAsync(h,['status'])).out;
 expect(out).toContain('Node: starting · installing 3 packages agents added before');
 expect(out).not.toContain('not running');
 const json=JSON.parse((await cliAsync(h,['status','--json'])).out);
 expect(json.node).toMatchObject({running:false,starting:{phase:'installing 3 packages agents added before',packages:3}});
 // Written by a process that is gone: stale.
 const gone=Bun.spawnSync(['true']).pid;
 writeFileSync(path,JSON.stringify({pid:gone,since:Date.now(),phase:'starting the node'}));
 expect(readStarting(path)).toBeNull();
 expect((await cliAsync(h,['status'])).out).toContain('Node: not running');
 clearStarting(path);
});

for(const [held,editable] of [[true,true],[false,true],[true,false]])test(`dashboard (editable=${editable}) waits for the socket ${held?'while run holds node.rdb':'without taking the writer lock before run'}`,async()=>{
 const {markStarting,clearStarting,startingPath}=await import('./starting');
 const h=home(!editable?'watch-only':held?'held':'early'),socket=join(h,'node.sock'),path=startingPath(socket),dir=join(h,'.kinetic','node.rdb');
 markStarting({phase:'installing 3 packages'},path);
 let db=held?new Rdb({dir}):null;
 const p=Bun.spawn([process.execPath,entry,'dashboard'],{env:{HOME:h,PATH:h,KINETIC_SOCKET:socket,KINETIC_RAYFORCE_LIB:process.env.KINETIC_RAYFORCE_LIB,TMPDIR:tmpdir()},stdin:'pipe',stdout:'pipe',stderr:'pipe'});
 const timeout=setTimeout(()=>p.kill('SIGKILL'),8000);
 let server:ReturnType<typeof serve>|undefined;
 try{
  const progress=new TextDecoder().decode((await p.stderr.getReader().read()).value);
  expect(progress).toContain('Kinetic is starting: installing 3 packages');
  if(!held)expect(existsSync(dir)).toBe(false);
  const owner=db??=new Rdb({dir});
  if(held)for(const args of [['start'],['run'],['reset','--yes']])expect(cli(h,args).err).toContain('already running');
  writeSettings(owner,{paused:true});
  const zero={input_tokens:0,output_tokens:0};
  let copied=false,resumed=false;
  server=serve(socket,{
   state:()=>({hub:'https://hub',connection:{kind:'online',text:'Online'},settings:{agents:1,paused:true},running:[],activity:[],agents:[],
    scope:{mode:'all'},limits:{hours:null,inside:true,today:0,cap:null},contribution:{today:0,week:0,total:0},usage:{today:zero,total:zero}}),
   snapshot:!editable?undefined:()=>{copied=true;return owner.snapshot()},apply:ops=>owner.applyOps(ops),
   changed:()=>{resumed=owner.get('node_settings',{},{cols:['paused']})?.paused===0},
  });
  clearStarting(path);
  // P must resume from the node's paused snapshot and apply the change before notifying it.
  const reader=p.stdout.getReader();let output='';
  async function until(text:string){
   while(!output.includes(text)){const r=await reader.read();if(r.done)break;output+=new TextDecoder().decode(r.value)}
   expect(output.includes(text),`dashboard did not display ${text}`).toBe(true);
  }
  await until('Online');expect(copied).toBe(editable);
  p.stdin.write('p');await p.stdin.flush();
  await until(editable?'Resumed':'Read-only');expect(resumed).toBe(editable);
  p.stdin.write('q');await p.stdin.flush();
  expect(await p.exited).toBe(0);
 }finally{
  clearTimeout(timeout);if(p.exitCode===null)p.kill('SIGKILL');await p.exited;
  server?.stop();db?.close();clearStarting(path);
 }
},10000);

test('kinetic run says why it stops and keeps it in ~/.kinetic/exits.log; status shows the last stop',async()=>{
 const h=home('exits');
 const p=Bun.spawn([process.execPath,entry,'run'],{env:{...process.env,HOME:h,KINETIC_HUB:'',KINETIC_SOCKET:join(h,'node.sock')},stdout:'pipe',stderr:'pipe',stdin:'ignore'});
 const reader=p.stdout.getReader();let out='';
 while(!out.includes('Not set up yet')){const r=await reader.read();if(r.done)break;out+=new TextDecoder().decode(r.value)}
 p.kill('SIGTERM');
 expect(await p.exited).toBe(0);
 for(;;){const r=await reader.read();if(r.done)break;out+=new TextDecoder().decode(r.value)}
 expect(out).toContain('Exited with code 0: SIGTERM received');
 const log=require('node:fs').readFileSync(join(h,'.kinetic','exits.log'),'utf8');
 expect(log).toMatch(/Kinetic .* · Exited with code 0: SIGTERM received\n$/);
 expect(cli(h,['status']).out).toContain('Last stop: ');
 const {recordExit,lastExit}=await import('./starting');
 for(let i=0;i<300;i++)recordExit(join(h,'.kinetic'),`stop ${i} `+'x'.repeat(100));
 expect(require('node:fs').readFileSync(join(h,'.kinetic','exits.log'),'utf8').trimEnd().split('\n').length).toBeLessThan(300);
 expect(lastExit(join(h,'.kinetic'))).toContain('stop 299');
});

test('a node.db of a node before 1.10 that no node.rdb was made from: the node does not start on it, and says how to import it',()=>{
 const h=home('legacy');
 mkdirSync(join(h,'.kinetic'),{mode:0o700});
 writeFileSync(join(h,'.kinetic','node.db'),'SQLite format 3\0');
 for(const args of [['status'],['start']]){
  const r=cli(h,args);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain('is the database of a node before 1.10, not imported: run kinetic update 1.10.2');
 }
 expect(existsSync(join(h,'.kinetic','node.rdb','CURRENT'))).toBe(false);
});

test('status sees the real settings while run owns the database restoring packages',async()=>{
 const h=home('restore-status'),dir=pair(h),socket=join(h,'node.sock');
 expect(cli(h,['limits','agents','3']).code).toBe(0);
 writeFileSync(join(dir,'packages.txt'),'example\n');
 // Keep restore in progress until the test stops the isolated node. Never connect to a hub.
 writeFileSync(join(h,'kinetic-install'),'#!/bin/sh\nparent=$PPID\n: > "$HOME/restoring"\nwhile kill -0 "$parent" 2>/dev/null; do /bin/sleep 0.1; done\n',{mode:0o700});
 const p=Bun.spawn([process.execPath,entry,'run'],{env:{HOME:h,PATH:h,KINETIC_SOCKET:socket,KINETIC_RAYFORCE_LIB:process.env.KINETIC_RAYFORCE_LIB,TMPDIR:tmpdir()},stdin:'ignore',stdout:'pipe',stderr:'pipe'});
 try{
  const end=Date.now()+5000;
  while(!existsSync(join(h,'restoring'))&&Date.now()<end&&p.exitCode===null)await Bun.sleep(10);
  expect(existsSync(join(h,'restoring'))).toBe(true);
  const r=await cliAsync(h,['status','--json','--check']);
  expect(r.err).toBe('');expect(r.code).toBe(0);
  const j=JSON.parse(r.out);
  expect(contract(j,STATUS)).toEqual([]);
  expect(j).toMatchObject({paired:true,login:'octocat',agents:{limit:3},node:{running:false,starting:{packages:1}}});
  expect((await cliAsync(h,['status'])).out).toContain('Node: starting · installing 1 package');
  expect((await cliAsync(h,['status','--check'])).code).toBe(0);
 }finally{p.kill('SIGKILL');await p.exited}
},15000);

test('status retries the live socket when the restore socket closes during the copy',async()=>{
 const h=home('restore-switch'),dir=pair(h),socket=join(h,'node.sock');
 using db=new Rdb({dir:join(dir,'node.rdb')});
 let live:ReturnType<typeof serve>|undefined;
 const progress=Bun.listen({unix:socket+'.status',socket:{
  data(s){
   live??=serve(socket,{snapshot:()=>db.snapshot(),state:()=>({connection:{kind:'online',text:'online'},running:[]}),changed:()=>{}});
   s.end('{"ok":true,"tables":');
  }
 }});
 try{
  const r=await cliAsync(h,['status','--json','--check']);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toMatchObject({login:'octocat',node:{running:true,online:true}});
 }finally{progress.stop(true);live?.stop()}
});
