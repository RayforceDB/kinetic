import {check,codes} from '../shared/bus';
import {test,expect,afterAll} from 'bun:test';
import {Rdb} from './rdb';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fakeBus,type Got} from './fake-bus';
import {fixtureRepo,fakeAgents,assignment,hangingGit} from './fixtures';
import {startNode} from './node';
import {busClient} from './bus-client';
import {outbox} from './outbox';
import {writeSettings,pause,recordStart,recordEnd,readSettings} from './settings';
import {agentChoice,setAgent,QUOTA_FALLBACK,QUOTA_MAX} from './agents';
import {changeScope} from './project-scope';
import {notify,watch} from './control';
import {recent} from './activity';
import {Dash,dbControl,type AgentOps} from './dashboard';
import {decode} from './keys';
import {render} from './terminal-view';
import {writeRecover} from './recover';

const root=mkdtempSync(join(tmpdir(),'kinetic-node-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const {gitBase}=fixtureRepo(root);
const bins=fakeAgents(root);
let count=0;
// home: the node's state in HOME/.kinetic, where the kinetic CLI (status --json) reads it.
function paired(home=false){
 const dir=home?join(root,`home-${++count}`,'.kinetic'):join(root,`state-${++count}`);mkdirSync(dir,{recursive:true});
 // home: on disk where kinetic keeps it, for the CLI beside the running node; else in memory.
 const db=home?new Rdb({dir:join(dir,'node.rdb')}):new Rdb();
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const pub=publicKey.export({format:'der',type:'spki'}).toString('base64');
 db.insert('device',{id:1,account:'a',publicKey:pub,approved:1,login:'octocat',hub:'http://localhost'});
 writeSettings(db,{enabled:true,agents:2});
 return {dir,db,key:privateKey,publicKey:pub};
}
function node(mode='edit',over:{ack?:(g:Got)=>boolean|{code:number,message:string},agents?:('claude'|'codex'|'gemini'|'opencode')[],env?:Record<string,string>,tools?:()=>Promise<Record<string,string>>,home?:boolean,now?:()=>Date,bins?:Partial<typeof bins>}={}){
 const s=paired(over.home),bus=fakeBus({devices:[s.publicKey],ack:over.ack});
 if(over.agents)for(const a of ['claude','codex','gemini','opencode'] as const)setAgent(s.db,a,{enabled:over.agents.includes(a)});
 const log=mkdtempSync(join(root,'calls-')),socket=join(s.dir,'node.sock');
 const n=startNode({db:s.db,origin:bus.origin,publicKey:s.publicKey,key:s.key,bins:{...bins,...over.bins},state:s.dir,work:join(s.dir,'work'),gitBase,socket,env:{FAKE_MODE:mode,FAKE_LOG:log,...over.env},
  tools:over.tools??(async()=>({python3:'3.13.5',make:'4.4.1'})),...over.now?{now:over.now}:{}});
 const calls=()=>readdirSync(log).sort().map(f=>JSON.parse(readFileSync(join(log,f),'utf8')));
 return {...s,bus,n,socket,calls,async close(){await n.stop(3000);bus.stop()}};
}
// The hub must hear that the node has no room before it gets the work back.
const readyBeforeYield=(t:ReturnType<typeof node>)=>{const g=t.bus.got,y=g.findIndex(x=>x.method==='task.yield');expect(y).toBeGreaterThan(-1);expect(g.findIndex(x=>x.method==='ready'&&x.params.agents===0)).toBeLessThan(y)};
const idle=(n:ReturnType<typeof node>['n'])=>new Promise<void>(r=>{const f=()=>{if(!n.snapshot().running.length){off();r()}};const off=n.subscribe(f);f()});

// A node for one interrupted review (recover.ts; HUB.md): what kinetic recover wrote goes in every ready after it.
test('a binding written by kinetic recover goes in the node\'s ready once the node is told',async()=>{
 const t=node();
 try{
  const first=await t.bus.waitFor(g=>g.method==='ready');
  expect(first.params.recover).toBeUndefined();
  const r={task:'4321',role:'review',base:'c'.repeat(40),revision:3,digest:'ab'.repeat(32)};
  writeRecover(t.dir,r);
  expect(await notify(t.socket)).toBe(true);
  const next=await t.bus.waitFor(g=>g.method==='ready'&&g.params.recover!==undefined);
  expect(next.params.recover).toEqual(r);
  expect(check.ready(next.params)).not.toBeNull();
 }finally{await t.close()}
});

test('the node proves its key, says what it is ready for, runs an assignment and drains its outbox',async()=>{
 const t=node();
 const ready=await t.bus.waitFor(g=>g.method==='ready');
 expect(t.bus.got.find(g=>g.method==='auth')!.params.valid).toBe(true);
 expect(check.ready(ready.params)).not.toBeNull();
 expect(typeof ready.params.name).toBe('string');expect(typeof ready.params.version).toBe('string');
 expect(ready.params).toMatchObject({agents:2,projects:'all',limit:2,paused:false});
 // What the hub's Nodes view shows: each agent CLI and its state.
 expect(ready.params.agents_detail.find((a:any)=>a.name==='claude')).toEqual({name:'claude',state:'ready',running:0,model:'default',tiers:['fast','standard','strong'],effort:'max'});
 const answer=await t.bus.call('task.assign',assignment({mcp:{url:'https://hub.example/mcp',token:'tok'}}));
 expect(answer.result).toEqual({accepted:true});
 const done=await t.bus.waitFor(g=>g.method==='task.done');
 expect(done.params.output).toBe('Done: README updated and a note added.');
 expect(done.params.patch).toContain('notes/new-file.txt');
 expect(done.params.usage.cost_usd).toBe(0.0123);
 expect(t.bus.got.some(g=>g.method==='task.checkpoint')).toBe(true);
 expect(t.bus.got.some(g=>g.method==='task.usage')).toBe(true);
 // The MCP endpoint reached the agent.
 const [call]=t.calls();
 expect(call.argv).toContain('--mcp-config');
 expect(call.mcp.mcpServers.kinetic.headers.Authorization).toBe('Bearer tok');
 await idle(t.n);
 expect(await t.n.bus.drained(3000)).toBe(true);
 expect(outbox(t.db).size()).toBe(0);
 expect(recent(t.db).map(a=>a.kind)).toContain('finished');
 await t.close();
});

test('a change of settings, said on the control socket, sends ready again at once',async()=>{
 const t=node();
 await t.bus.waitFor(g=>g.method==='ready');
 const seen:any[]=[];const stop=await watch(t.socket,s=>seen.push(s));
 expect(stop).not.toBeNull();
 writeSettings(t.db,{agents:5});expect(await notify(t.socket)).toBe(true);
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===5);
 changeScope(t.db,'add',['octo/demo']);await notify(t.socket);
 await t.bus.waitFor(g=>g.method==='ready'&&Array.isArray(g.params.projects));
 expect(t.bus.got.filter(g=>g.method==='ready').at(-1)!.params).toMatchObject({agents:5,projects:['octo/demo'],limit:5});
 // The same choices again: nothing to resend.
 const before=t.bus.got.length;await notify(t.socket);await Bun.sleep(50);
 expect(t.bus.got.length).toBe(before);
 expect(seen.at(-1).settings.agents).toBe(5);
 stop!();
 await t.close();
});

test('a pause hands running work back with its checkpoint and says agents 0',async()=>{
 const t=node('slow');
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment());
 await t.bus.waitFor(g=>g.method==='task.checkpoint');
 pause(t.db);await notify(t.socket);
 const y=await t.bus.waitFor(g=>g.method==='task.yield');
 expect(y.params).toEqual({task:'t1',attempt:1,reason:'paused'});
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===0);
 readyBeforeYield(t);
 // Paused: a new assignment is refused as busy.
 const r=await t.bus.call('task.assign',assignment({task:'t2'}));
 expect(r.error.code).toBe(4029);
 await t.close();
});

test('a cancel stops the agent and sends nothing more for the attempt',async()=>{
 const t=node('slow');
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment());
 await t.bus.waitFor(g=>g.method==='task.checkpoint');
 expect((await t.bus.call('task.cancel',{task:'t1',attempt:1,reason:'new head'})).result).toEqual({ok:true});
 await idle(t.n);
 expect(t.bus.got.some(g=>['task.yield','task.done','task.fail'].includes(g.method))).toBe(false);
 expect(recent(t.db).map(a=>a.kind)).toContain('cancelled');
 await t.close();
});

test('what the hub did not acknowledge is sent again after a reconnect',async()=>{
 let hold=true;
 const t=node('edit',{ack:g=>!(hold&&g.method==='task.done')});
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment());
 const first=await t.bus.waitFor(g=>g.method==='task.done');
 await idle(t.n);
 expect(outbox(t.db).pending().map(i=>i.method)).toEqual(['task.done']);
 hold=false;t.bus.drop();
 await t.bus.waitFor(g=>g.method==='task.done'&&g!==first);
 expect(t.bus.got.filter(g=>g.method==='task.done').map(g=>g.params)).toEqual([first.params,first.params]);
 expect(await t.n.bus.drained(3000)).toBe(true);
 expect(t.bus.got.filter(g=>g.method==='auth').length).toBe(2);
 await t.close();
});

test('a lower limit hands back the newest work; a lost connection stops the rest and resends it',async()=>{
 const t=node('slow');
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment({task:'a'}));
 await t.bus.waitFor(g=>g.method==='task.checkpoint'&&g.params.task==='a');
 await t.bus.call('task.assign',assignment({task:'b'}));
 await t.bus.waitFor(g=>g.method==='task.checkpoint'&&g.params.task==='b');
 writeSettings(t.db,{agents:1});await notify(t.socket);
 expect((await t.bus.waitFor(g=>g.method==='task.yield')).params).toEqual({task:'b',attempt:1,reason:'limit'});
 expect(t.n.snapshot().running.map(r=>r.task)).toEqual(['a']);
 const before=t.bus.got.length;
 t.bus.drop();
 await idle(t.n);
 // Back online, the hub gets what the stopped agent sent last.
 await t.bus.waitFor((g)=>t.bus.got.indexOf(g)>=before&&g.method==='task.yield'&&g.params.task==='a');
 expect(await t.n.bus.drained(3000)).toBe(true);
 await t.close();
});

// Tasks 11/10 (production): the hub restarted, gave the node its tasks back as new attempts, then
// cancelled one whose clone hung. The stopped run never ended, the node no longer counted it, and took
// one task more than its limit. A run counts until it ended; one the hub no longer counts lowers what
// the node offers; a new attempt of a task replaces its old run; and work the node cannot take goes
// straight back to the hub.
function limited(t:ReturnType<typeof node>){
 let most=0;
 const f=()=>{most=Math.max(most,t.n.snapshot().agents.reduce((n,a)=>n+a.running,0))};
 const off=t.n.subscribe(f);f();
 return {most:()=>most,off};
}
// kinetic status (--json) as a contributor runs it beside this node: its database and control socket.
async function status(t:ReturnType<typeof node>,json=true){
 const p=Bun.spawn([process.execPath,join(import.meta.dir,'kinetic.ts'),'status',...json?['--json']:[]],{env:{...process.env,HOME:join(t.dir,'..'),KINETIC_HUB:'',KINETIC_SOCKET:t.socket,KINETIC_NETWORK:''},stdout:'pipe',stderr:'pipe',stdin:'ignore'});
 const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
 expect({code,err}).toEqual({code:0,err:''});
 return json?JSON.parse(out):out;
}
const hanging=()=>({PATH:`${hangingGit(root)}:${process.env.PATH}`,FAKE_GIT_IGNORE_TERM:'1'});
const offered=(t:ReturnType<typeof node>,n:number)=>t.bus.waitFor(g=>g===t.bus.got.filter(x=>x.method==='ready').at(-1)&&g.params.agents===n);

test('a cancelled run that hangs keeps its slot until it ended: the node offers less, refuses more and hands the refused work back',async()=>{
 const t=node('slow',{env:hanging(),home:true});
 try{
  const watch=limited(t);
  await t.bus.waitFor(g=>g.method==='ready');
  await t.bus.call('task.assign',assignment({task:'a'}));
  await t.bus.waitFor(g=>g.method==='task.checkpoint'&&g.params.task==='a');
  expect((await t.bus.call('task.assign',assignment({task:'b',repo:'hang/demo'}))).result).toEqual({accepted:true});
  await Bun.sleep(200);
  // The hub cancels b while its clone hangs (and ignores SIGTERM): b stops, but still holds a slot.
  await t.bus.call('task.cancel',{task:'b',attempt:1,reason:'superseded'});
  await offered(t,1);
  const refused=await t.bus.call('task.assign',assignment({task:'c'}));
  expect(refused.error.code).toBe(codes.busy);
  expect(refused.error.message).toBe('no free agent');
  expect((await t.bus.waitFor(g=>g.method==='task.yield'&&g.params.task==='c')).params).toEqual({task:'c',attempt:1,reason:'limit'});
  expect(t.n.snapshot().running.map(r=>[r.task,r.phase])).toEqual([['a','running'],['b','stopping']]);
  // The snapshot (kinetic status --json) says what ready said: 1 offered, not the 2 want allows; both slots held.
  expect(t.n.snapshot().offer).toEqual({agents:1,held:2});
  expect(t.n.snapshot().want.agents).toBe(2);
  expect(t.bus.got.filter(g=>g.method==='ready').at(-1)!.params.agents).toBe(t.n.snapshot().offer!.agents);
  // kinetic status --json reports that offer (it said 2, the want, before), and the text is unchanged.
  const j=await status(t);
  expect(j.capacity).toEqual({limit:2,offered:1,running:2,free:0,wake:null});
  expect(j.node.runs.map((r:any)=>[r.task,r.phase])).toEqual([['a','running'],['b','stopping']]);
  expect(await status(t,false)).toContain('· 2 tasks running');
  // b ends once SIGKILL follows (5 s): the slot is free again.
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===2&&t.n.snapshot().running.length===1,10_000);
  expect(t.n.snapshot().offer).toEqual({agents:2,held:1});
  expect((await status(t)).capacity).toEqual({limit:2,offered:2,running:1,free:1,wake:null});
  expect((await t.bus.call('task.assign',assignment({task:'c',attempt:2}))).result).toEqual({accepted:true});
  expect(watch.most()).toBeLessThanOrEqual(2);
  expect(recent(t.db).some(a=>a.kind==='cancelled'&&a.text.includes('cancelled by the hub'))).toBe(true);
  watch.off();
 }finally{await t.close()}
},20_000);

test('after a hub restart the same task comes back as a new attempt: it replaces the old run, never runs beside it, and the node stays within its limit',async()=>{
 const t=node('slow',{env:hanging(),home:true});
 try{
  const watch=limited(t);
  await t.bus.waitFor(g=>g.method==='ready');
  // t1's clone hangs; t2's agent runs.
  await t.bus.call('task.assign',assignment({task:'t1',repo:'hang/demo'}));
  await t.bus.call('task.assign',assignment({task:'t2'}));
  await t.bus.waitFor(g=>g.method==='task.checkpoint'&&g.params.task==='t2');
  // The hub restarts: the node stops both. t1 is slow to end.
  const auths=t.bus.got.filter(g=>g.method==='auth').length;
  t.bus.drop();
  await t.bus.waitFor(g=>g.method==='auth'&&t.bus.got.filter(x=>x.method==='auth').length>auths);
  await t.bus.waitFor(g=>g.method==='ready'&&t.bus.got.indexOf(g)>t.bus.got.findLastIndex(x=>x.method==='auth'));
  // The hub gives t1 back as attempt 2 while attempt 1 still stops: it replaces it.
  expect((await t.bus.call('task.assign',assignment({task:'t1',attempt:2}))).result).toEqual({accepted:true});
  await t.bus.waitFor(g=>g.method==='task.checkpoint'&&g.params.task==='t1'&&g.params.attempt===2);
  // A second assignment of the same attempt is not a second run.
  expect((await t.bus.call('task.assign',assignment({task:'t1',attempt:2}))).result).toEqual({accepted:true});
  const live=()=>t.n.snapshot().running.filter(r=>r.phase!=='stopping');
  expect(live().map(r=>`${r.task}#${r.attempt}`)).toEqual(['t1#2']);
  // One slot left (t2 went back with the restart): t3 takes it, t4 is refused and handed back.
  expect((await t.bus.call('task.assign',assignment({task:'t3'}))).result).toEqual({accepted:true});
  const t4=await t.bus.call('task.assign',assignment({task:'t4'}));
  expect(t4.error.message).toBe('no free agent');
  await t.bus.waitFor(g=>g.method==='task.yield'&&g.params.task==='t4');
  expect(t.n.snapshot().agents.find(a=>a.name==='claude')!.running).toBe(2);
  // Three runs in the list (t1#1 still stops, replaced), two slots held: the snapshot counts the slots.
  expect(t.n.snapshot().running.map(r=>`${r.task}#${r.attempt}`).sort()).toEqual(['t1#1','t1#2','t3#1']);
  expect(t.n.snapshot().offer).toEqual({agents:2,held:2});
  // kinetic status --json: 2 running (the slots), not 3 (the run list, which node.runs still shows in full).
  const j=await status(t);
  expect(j.capacity).toEqual({limit:2,offered:2,running:2,free:0,wake:null});
  expect(j.node.tasks).toBe(3);expect(j.node.runs).toHaveLength(3);
  expect(watch.most()).toBeLessThanOrEqual(2);
  // The same task again while attempt 2 runs (its cancel was lost): attempt 2's agent stops.
  expect((await t.bus.call('task.assign',assignment({task:'t1',attempt:3}))).result).toEqual({accepted:true});
  await t.bus.waitFor(g=>g.method==='task.checkpoint'&&g.params.task==='t1'&&g.params.attempt===3);
  expect(live().filter(r=>r.task==='t1').map(r=>r.attempt)).toEqual([3]);
  expect(watch.most()).toBeLessThanOrEqual(2);
  watch.off();
 }finally{await t.close()}
},20_000);

test('every end closes the attempt in the node\'s ledger, and a new process closes what the last one left open',async()=>{
 const s=paired();
 const a=(task:string,attempt=1)=>({...assignment({task,attempt}),continued:false});
 recordStart(s.db,a('535',2));recordEnd(s.db,'535',2,'cancelled');
 recordStart(s.db,a('525',2));
 const open=()=>s.db.find('task_ledger',{finished:null},{order:'id',cols:['id']}).map(r=>r.id);
 expect(open()).toEqual(['525#2']);
 const bus=fakeBus({devices:[s.publicKey]});
 const n=startNode({db:s.db,origin:bus.origin,publicKey:s.publicKey,key:s.key,bins,state:s.dir,work:join(s.dir,'work'),gitBase,tools:async()=>({})});
 try{
  expect(open()).toEqual([]);
  expect(s.db.get('attempt_log',{task:'525'},{cols:['outcome']})).toEqual({outcome:'yielded'});
 }finally{await n.stop(1000);bus.stop()}
});

// The fake's reset (1900000000000) is an hour ahead of this clock: a valid reset is kept as it is.
const beforeReset=()=>new Date(1900000000000-3600e3);
test('a quota message yields the attempt and stops taking work until the reset',async()=>{
 const t=node('quota',{now:beforeReset});
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment());
 expect((await t.bus.waitFor(g=>g.method==='task.yield')).params.reason).toBe('quota');
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===0);
 expect(agentChoice(t.db,'claude').quotaUntil).toBe(1900000000000);
 readyBeforeYield(t);
 expect(t.n.snapshot().reason).toBe('every agent is out of quota');
 await t.close();
});

test('a handoff released by the hub ends the run as handed off',async()=>{
 const t=node('slow');
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment({parent:'p1'}));
 await t.bus.waitFor(g=>g.method==='task.checkpoint');
 expect(t.n.snapshot().running[0]!.parent).toBe('p1');
 await t.bus.call('task.cancel',{task:'t1',attempt:1,reason:'handoff'});
 await idle(t.n);
 expect(recent(t.db).find(a=>a.kind==='handed-off')!.text).toContain('handed off to the queue');
 await t.close();
});

test('a writer that continues a draft runs on the agent the hub asks for (prefer_agent) when it is ready here, else as usual',async()=>{
 const t=node('slow',{agents:['codex','gemini']});
 await t.bus.waitFor(g=>g.method==='ready');
 // Without the hint the least busy agent that started longest ago goes first; both are idle, so the
 // hint decides each time.
 await t.bus.call('task.assign',{...assignment(),prefer_agent:'gemini'});
 await t.bus.waitFor(()=>t.calls().length===1);
 expect(t.calls()[0]!.agent).toBe('gemini');
 // An agent not enabled here is no reason to refuse: the node chooses.
 await t.bus.call('task.assign',{...assignment({task:'t2',number:4}),prefer_agent:'opencode'});
 await t.bus.waitFor(()=>t.calls().length===2);
 expect(t.calls()[1]!.agent).toBe('codex');
 await t.close();
});

test('an unknown key is told apart from being offline',async()=>{
 const s=paired(),bus=fakeBus({devices:[]});
 const states:string[]=[];
 const c=busClient({url:bus.url,publicKey:s.publicKey,key:s.key,outbox:outbox(s.db),ready:()=>({agents:1,projects:'all'}),assign:()=>({ok:true}),cancel:()=>{},onState:x=>states.push(x.kind)});
 c.start();
 await bus.waitFor(g=>g.method==='auth');
 await new Promise(r=>setTimeout(r,100));
 expect(states).toContain('unpaired');
 c.stop();bus.stop();
});

test('with several agents, tasks go to the least busy one, and the dashboard shows which runs what',async()=>{
 const t=node('slow',{agents:['codex','gemini']});
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment());
 await t.bus.call('task.assign',assignment({task:'t2',number:4}));
 await t.bus.waitFor(()=>t.calls().length===2);
 expect(t.calls().map(c=>c.agent).sort()).toEqual(['codex','gemini']);
 const snap=t.n.snapshot();
 expect(snap.running.map(r=>r.agent).sort()).toEqual(['codex','gemini']);
 expect(snap.agents.filter(a=>a.enabled).map(a=>[a.name,a.running])).toEqual([['codex',1],['gemini',1]]);
 // Turning one off hands its task back; the other keeps working.
 setAgent(t.db,'gemini',{enabled:false});t.n.refresh();
 await t.bus.waitFor(g=>g.method==='task.yield');
 expect(t.n.snapshot().running.filter(r=>r.phase!=='stopping').map(r=>r.agent)).toEqual(['codex']);
 await t.close();
});

test('an agent with a limit of its own runs no more than that: the others take the rest, the hub hears both, and a lower one hands back its newest',async()=>{
 const t=node('slow',{agents:['codex','gemini']});
 try{
  writeSettings(t.db,{agents:3});setAgent(t.db,'gemini',{atOnce:1});t.n.refresh();
  // The node may run 3; gemini 1 of them. The hub hears gemini's own limit, and none for codex.
  const g=await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===3&&detail(g,'gemini')?.max===1);
  expect(detail(g,'codex').max).toBeUndefined();expect(g.params.limit).toBe(3);
  for(const [i,task] of ['a','b','c'].entries()){
   expect((await t.bus.call('task.assign',assignment({task,number:10+i}))).result).toEqual({accepted:true});
   await t.bus.waitFor(()=>t.calls().length===i+1);
  }
  // Least busy first, but gemini never above its own: codex takes the third.
  expect(t.calls().map(c=>c.agent).sort()).toEqual(['codex','codex','gemini']);
  expect(t.n.snapshot().agents.filter(a=>a.enabled).map(a=>[a.name,a.running,a.limit,a.atOnce])).toEqual([['codex',2,3,null],['gemini',1,1,1]]);
  // codex down to 1: it hands back its newest task, and the node offers what both may run together, 1 + 1.
  const newest=t.n.snapshot().running.filter(r=>r.agent==='codex').sort((x,y)=>y.started-x.started)[0]!.task;
  setAgent(t.db,'codex',{atOnce:1});t.n.refresh();
  expect((await t.bus.waitFor(g=>g.method==='task.yield')).params).toEqual({task:newest,attempt:1,reason:'limit'});
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===2&&g.params.limit===2&&detail(g,'codex')?.max===1,10_000);
  expect(t.n.snapshot().want.agents).toBe(2);
  // Each agent at its own limit: one more goes straight back.
  await t.bus.waitFor(()=>t.n.snapshot().running.length===2,10_000);
  const refused=await t.bus.call('task.assign',assignment({task:'d',number:20}));
  expect(refused.error.code).toBe(codes.busy);
  expect((await t.bus.waitFor(g=>g.method==='task.yield'&&g.params.task==='d')).params).toEqual({task:'d',attempt:1,reason:'limit'});
  // any: codex shares the node's limit again, and the node offers all 3.
  setAgent(t.db,'codex',{atOnce:null});t.n.refresh();
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===3&&detail(g,'codex')?.max===undefined);
 }finally{await t.close()}
},20_000);

test('an enabled agent that is not installed adds nothing to what the node offers beside one at a limit of its own',async()=>{
 // 2 at once; codex 1 of them; gemini on but not installed, so only codex's 1 is offered.
 const t=node('slow',{agents:['codex','gemini'],bins:{gemini:''}});
 try{
  writeSettings(t.db,{agents:2});setAgent(t.db,'codex',{atOnce:1});t.n.refresh();
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===1&&detail(g,'codex')?.max===1&&detail(g,'gemini')?.state==='missing');
  expect(t.n.snapshot().offer).toEqual({agents:1,held:0});
  expect((await t.bus.call('task.assign',assignment())).result).toEqual({accepted:true});
  await t.bus.waitFor(()=>t.calls().length===1);
  expect(t.calls()[0].agent).toBe('codex');
  // Codex busy: the node offers no more, and a second task is refused as beyond codex's limit, not for gemini.
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===1&&detail(g,'codex')?.running===1);
  const refused=await t.bus.call('task.assign',assignment({task:'t2',number:4}));
  expect(refused.error.code).toBe(codes.busy);
  expect(refused.error.message).not.toContain('installed');
 }finally{await t.close()}
},20_000);

test('one agent out of quota hands back its task; the others keep the capacity and take the next',async()=>{
 const t=node('edit',{agents:['claude','codex'],env:{FAKE_MODE_CLAUDE:'quota'},now:beforeReset});
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment());
 expect((await t.bus.waitFor(g=>g.method==='task.yield')).params.reason).toBe('quota');
 expect(agentChoice(t.db,'claude').quotaUntil).toBe(1900000000000);
 // Capacity stays: the hub never heard agents 0.
 expect(t.bus.got.filter(g=>g.method==='ready').every(g=>g.params.agents===2)).toBe(true);
 expect(t.n.snapshot().want.usable).toEqual(['codex']);
 await idle(t.n);
 await t.bus.call('task.assign',assignment({task:'t2',number:4}));
 const done=await t.bus.waitFor(g=>g.method==='task.done');
 expect(done.params).toMatchObject({task:'t2',agent:'codex',output:'Done: README updated and a note added.'});
 expect(t.calls().map(c=>c.agent??'claude')).toEqual(['claude','codex']);
 await t.close();
});

// Issue #46: after a block had ended, a second usage limit left the agent ready, so the node kept
// offering it and the hub handed the task straight back, again and again.
const PATCH='diff --git a/notes/kept.txt b/notes/kept.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes/kept.txt\n@@ -0,0 +1 @@\n+kept\n';
type Bus=ReturnType<typeof fakeBus>;
// The first message from now on that matches.
const next=(bus:Bus,pred:(g:Got)=>boolean)=>{const from=bus.got.length;return bus.waitFor(g=>bus.got.indexOf(g)>=from&&pred(g))};
const detail=(g:Got,name:string)=>g.params.agents_detail.find((a:any)=>a.name===name);
const lastReady=(bus:Bus)=>bus.got.findLast(g=>g.method==='ready')!;
const quotaRound=async(t:ReturnType<typeof node>,a:Parameters<typeof assignment>[0])=>{
 const from=t.bus.got.length;
 await t.bus.call('task.assign',assignment(a));
 await t.bus.waitFor(g=>g.method==='task.yield'&&g.params.task===(a!.task??'t1')&&g.params.attempt===(a!.attempt??1));
 await idle(t.n);
 const got=t.bus.got.slice(from),y=got.findIndex(g=>g.method==='task.yield');
 return {got,y,noRoom:got.findIndex(g=>g.method==='ready'&&g.params.agents===0)};
};
test('a usage limit after an ended block blocks that agent again: the hub hears no capacity before the yield, the work goes back with it',async()=>{
 let clock=new Date(2026,11,16,10,0);
 const t=node('quota',{agents:['claude'],now:()=>clock});
 await t.bus.waitFor(g=>g.method==='ready');
 await quotaRound(t,{attempt:1,patch:PATCH});
 // The reported reset (1900000000000) is years ahead of this clock: it rests QUOTA_MAX, then tries again.
 expect(agentChoice(t.db,'claude').quotaUntil).toBe(clock.getTime()+QUOTA_MAX);
 expect(detail(lastReady(t.bus),'claude')).toMatchObject({state:'quota',until:clock.getTime()+QUOTA_MAX});
 expect(recent(t.db).filter(a=>a.kind==='settings').map(a=>a.text).join('\n')).toContain('more than 7 days ahead');
 // The reset passes: the agent takes work again.
 clock=new Date(1900000000000+60_000);
 const back=next(t.bus,g=>g.method==='ready'&&g.params.agents===2);t.n.refresh();
 expect(detail(await back,'claude')).toMatchObject({state:'ready'});
 // It hits the limit again; the reset it reports (the same, now past) is no reset: it rests QUOTA_FALLBACK.
 const r=await quotaRound(t,{attempt:2,patch:PATCH});
 expect(r.got[r.y]!.params.reason).toBe('quota');
 expect(r.noRoom).toBeGreaterThan(-1);
 expect(r.noRoom).toBeLessThan(r.y);
 // The work of the attempt goes back before the yield.
 expect(r.got.slice(0,r.y).some(g=>g.method==='task.checkpoint'&&g.params.attempt===2&&g.params.patch.includes('+kept'))).toBe(true);
 const until=clock.getTime()+QUOTA_FALLBACK;
 expect(agentChoice(t.db,'claude').quotaUntil).toBe(until);
 expect(lastReady(t.bus).params.agents).toBe(0);
 expect(detail(lastReady(t.bus),'claude')).toMatchObject({state:'quota',until});
 expect(recent(t.db).filter(a=>a.kind==='settings').map(a=>a.text).join('\n')).toContain('no reset time reported');
 // An assignment meanwhile is refused and goes straight back.
 expect((await t.bus.call('task.assign',assignment({attempt:3}))).error?.code).toBe(codes.busy);
 // After the fallback it takes work again.
 clock=new Date(until+1);
 const again=next(t.bus,g=>g.method==='ready'&&g.params.agents===2);t.n.refresh();
 expect(detail(await again,'claude')).toMatchObject({state:'ready'});
 await t.close();
});
test('a usage limit without a reset time rests that agent a bounded while, across a restart; the other agent keeps the capacity',async()=>{
 let clock=new Date(2026,11,16,10,0);
 const t=node('edit',{agents:['opencode'],env:{FAKE_MODE_OPENCODE:'quota-bare'},now:()=>clock});
 await t.bus.waitFor(g=>g.method==='ready');
 const r=await quotaRound(t,{attempt:1});
 expect(r.got[r.y]!.params.reason).toBe('quota');
 const until=clock.getTime()+QUOTA_FALLBACK;
 expect(agentChoice(t.db,'opencode').quotaUntil).toBe(until);
 // Only that provider rests: with another one on, the node offers capacity again, and the next task goes to codex.
 setAgent(t.db,'codex',{enabled:true});
 const ready=next(t.bus,g=>g.method==='ready'&&g.params.agents===2);t.n.refresh();
 const g=await ready;
 expect([detail(g,'codex').state,detail(g,'opencode')]).toEqual(['ready',expect.objectContaining({state:'quota',until})]);
 await t.bus.call('task.assign',assignment({task:'t2',number:4}));
 expect((await t.bus.waitFor(g=>g.method==='task.done')).params).toMatchObject({task:'t2',agent:'codex'});
 await idle(t.n);
 await t.close();
 // A restart keeps the block until it ends.
 clock=new Date(clock.getTime()+60_000);
 const bus=fakeBus({devices:[t.publicKey]});
 const n=startNode({db:t.db,origin:bus.origin,publicKey:t.publicKey,key:t.key,bins,state:t.dir,work:join(t.dir,'work'),gitBase,tools:async()=>({}),now:()=>clock});
 try{
  expect(detail(await bus.waitFor(g=>g.method==='ready'),'opencode')).toMatchObject({state:'quota',until});
  clock=new Date(until+1);
  const lifted=next(bus,g=>g.method==='ready'&&detail(g,'opencode').state==='ready');n.refresh();
  await lifted;
 }finally{await n.stop(1000);bus.stop()}
});
test('a provider\'s fractional, overflowing or far retry-after blocks only that agent, for whole ms, and every ready stays valid',async()=>{
 const cases:[string,(ms:number)=>number][]=[['1.0005',ms=>ms+1001],['9'.repeat(400),ms=>ms+QUOTA_FALLBACK],['99999999',ms=>ms+QUOTA_MAX],['120',ms=>ms+120e3]];
 for(const [header,want] of cases){
  const clock=new Date(2026,11,16,10,0);
  const t=node('edit',{agents:['opencode'],env:{FAKE_MODE_OPENCODE:'quota',FAKE_RETRY_AFTER:header},now:()=>clock});
  try{
   await t.bus.waitFor(g=>g.method==='ready');
   const r=await quotaRound(t,{attempt:1});
   expect(r.got[r.y]!.params.reason).toBe('quota');
   const until=want(clock.getTime());
   expect(agentChoice(t.db,'opencode').quotaUntil).toBe(until);
   expect(Number.isInteger(t.db.get('node_agents',{name:'opencode'})!.quota_until)).toBe(true);
   // Provider separation: codex, turned on now, is not blocked and gives the node capacity again.
   setAgent(t.db,'codex',{enabled:true});
   expect(agentChoice(t.db,'codex').quotaUntil).toBeNull();
   const ready=next(t.bus,g=>g.method==='ready'&&detail(g,'codex').state==='ready');t.n.refresh();
   const g=await ready;
   expect([detail(g,'codex').state,detail(g,'opencode')]).toEqual(['ready',expect.objectContaining({state:'quota',until})]);
   expect(g.params.agents).toBeGreaterThan(0);
   // The hub's own check accepts every ready the node sent.
   expect(t.bus.got.filter(x=>x.method==='ready').every(x=>check.ready(x.params)!==null)).toBe(true);
  }finally{await t.close()}
 }
},20000);
test('a block until kinetic resume, left by an older node, rests QUOTA_FALLBACK from the start instead',async()=>{
 const clock=new Date(2026,11,16,10,0),s=paired(),bus=fakeBus({devices:[s.publicKey]});
 setAgent(s.db,'claude',{enabled:true,quotaUntil:0});
 const n=startNode({db:s.db,origin:bus.origin,publicKey:s.publicKey,key:s.key,bins,state:s.dir,work:join(s.dir,'work'),gitBase,tools:async()=>({}),now:()=>clock});
 try{
  expect(agentChoice(s.db,'claude').quotaUntil).toBe(clock.getTime()+QUOTA_FALLBACK);
  const g=await bus.waitFor(g=>g.method==='ready');
  expect(g.params.agents).toBe(0);
  expect(detail(g,'claude')).toMatchObject({state:'quota',until:clock.getTime()+QUOTA_FALLBACK});
 }finally{await n.stop(1000);bus.stop()}
});

test('the dashboard of a background node: its keys reach the node through the control socket, and the node applies each at once',async()=>{
 const t=node();
 await t.bus.waitFor(g=>g.method==='ready');
 // The dashboard: the node's database (one process holds it), the node's socket, and the state it streams.
 const db=t.db;
 let last:any=null;const subs=new Set<()=>void>();
 const stop=await watch(t.socket,s=>{last=s;for(const f of subs)f()});
 const source={snapshot:()=>last,subscribe:(f:()=>void)=>{subs.add(f);return ()=>{subs.delete(f)}}};
 const signed=new Set<string>(['claude','codex']);const logins:string[]=[];
 const ops:AgentOps={status:async n=>signed.has(n)?'ready':'signed-out',install:async()=>true,login:async n=>{logins.push(n);signed.add(n);return true},
  apiKey:async()=>{},projects:async()=>[{repo:'octo/demo',open:1},{repo:'octo/other',open:3}]};
 const d=new Dash(source,{node:'atlas',control:dbControl(db,note=>notify(t.socket,note)),ops});
 const press=async(s:string)=>{for(const k of decode(s))d.key(k);await d.settle()};
 const until=async(f:()=>boolean)=>{for(let i=0;i<100&&!f();i++)await Bun.sleep(20);expect(f()).toBe(true)};
 await until(()=>last!==null);await d.settle();
 // > : one more at once on the node, wherever the cursor is; the hub hears it, the screen says it.
 await press('>');
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===3);
 expect(d.message).toBe('Up to 3 at once');expect(d.tone).toBe('ok');
 // - on the selected agent (Claude Code, the first row): a limit of its own, one below the node's. Claude Code is
 // the only agent on, so the node offers what it may run; the hub hears that and the agent's own limit.
 await press('-');
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===2&&detail(g,'claude')?.max===2);
 expect(d.message).toBe('Claude Code: up to 2 at once');expect(agentChoice(db,'claude').atOnce).toBe(2);
 await until(()=>last.agents.find((a:any)=>a.name==='claude').limit===2);
 // + above the node's raises the node's with it.
 await press('++');
 await until(()=>agentChoice(db,'claude').atOnce===4);
 expect(readSettings(db).agents).toBe(4);expect(d.message).toBe('Claude Code: up to 4 at once · the node up to 4');
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===4&&detail(g,'claude')?.max===undefined);
 // The node's down to 2 below Claude Code's own 4: - counts from the 2 it may run, and the node's stays.
 await press('<<');
 await until(()=>readSettings(db).agents===2);
 await press('-');
 await until(()=>agentChoice(db,'claude').atOnce===1);
 expect(readSettings(db).agents).toBe(2);expect(d.message).toBe('Claude Code: up to 1 at once');
 setAgent(db,'claude',{atOnce:null});writeSettings(db,{agents:3});await notify(t.socket,'reset');
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===3);
 // J: the picker lists the hub's projects; typing filters, Space ticks, Enter saves.
 await press('j');
 expect(d.picker?.items.map(i=>i.repo)).toEqual(['octo/demo','octo/other']);
 await press('other');await press(' ');await press('\r');
 await t.bus.waitFor(g=>g.method==='ready'&&JSON.stringify(g.params.projects)==='["octo/other"]');
 // Every agent has a row. ↓ Space turns Codex on; ↓↓ S signs OpenCode in, which turns it on.
 await until(()=>last.agents.length===4);
 await press('\x1b[B ');
 await until(()=>last.agents.find((a:any)=>a.name==='codex').enabled);
 expect(d.message).toBe('On: Codex');
 await press('\x1b[B\x1b[Bs');
 expect(logins).toEqual(['opencode']);
 await until(()=>last.agents.find((a:any)=>a.name==='opencode').enabled);
 expect(d.message).toBe('OpenCode is signed in and on');
 // Space again turns it off, on purpose: a later sign-in leaves it off.
 await press(' ');
 await until(()=>!last.agents.find((a:any)=>a.name==='opencode').enabled);
 await press('s');
 expect(d.message).toContain('stays off');
 // H and D: hours and a daily cap, typed in place; a bad value says why and changes nothing.
 await press('h');await press('\x1522:00-07:00\r');
 await until(()=>last.limits.hours==='22:00-07:00');
 await press('d');await press('\x1599999\r');
 expect(d.message).toContain('Daily cap must be a whole number');expect(d.tone).toBe('bad');
 expect(last.limits.cap).toBe(null);
 await press('d');await press('\x1512\r');
 await until(()=>last.limits.cap===12);
 // P pauses: capacity 0 at once.
 await press('p');
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents===0);
 expect(d.message).toContain('Paused');
 await until(()=>last.settings.paused);
 // The node's activity says what changed, as the dashboard put it.
 for(const s of ['Up to 3 at once','On: Codex','Active hours 22:00-07:00 local time','Daily cap: 12 tasks'])expect(recent(t.db,40).some(a=>a.text===s)).toBe(true);
 // The screen draws it: all four agents, on and off.
 const screen=render(d.view(),120,40).replace(/\x1b\[[0-9;]*m/g,'');
 for(const s of ['Claude Code','Codex','Gemini CLI','OpenCode','○ Off','Paused · P resumes'])expect(screen).toContain(s);
 stop!();
 await t.close();
});

test('the dashboard chooses each agent\'s model: the node says it to the hub, the next task runs on it, and the task shows the model it ran on',async()=>{
 const t=node('slow');
 await t.bus.waitFor(g=>g.method==='ready');
 const db=t.db;
 let last:any=null;const subs=new Set<()=>void>();
 const stop=await watch(t.socket,s=>{last=s;for(const f of subs)f()});
 const source={snapshot:()=>last,subscribe:(f:()=>void)=>{subs.add(f);return ()=>{subs.delete(f)}}};
 const ops:AgentOps={status:async()=>'ready',install:async()=>true,login:async()=>true,apiKey:async()=>{},projects:async()=>[],models:async n=>n==='claude'?['opus','sonnet']:[]};
 const d=new Dash(source,{node:'atlas',control:dbControl(db,note=>notify(t.socket,note)),ops});
 const press=async(s:string)=>{for(const k of decode(s))d.key(k);await d.settle()};
 const until=async(f:()=>boolean)=>{for(let i=0;i<100&&!f();i++)await Bun.sleep(20);expect(f()).toBe(true)};
 await until(()=>last!==null&&last.agents.length===4);await d.settle();
 // Claude is selected: M lists Default, then what its CLI lists, then Other. ↓↓ Enter: sonnet.
 await press('m');
 expect(d.models?.options).toEqual(['opus','sonnet']);
 expect(render(d.view(),120,40).replace(/\x1b\[[0-9;]*m/g,'')).toContain('Other…');
 expect(render(d.view(),120,40).replace(/\x1b\[[0-9;]*m/g,'')).toContain('Effort ‹ Default ›');
 // →→: medium effort beside it.
 await press('\x1b[C\x1b[C\x1b[B\x1b[B\r');
 expect(d.models).toBeNull();
 expect(d.message).toBe('Claude Code runs on sonnet at medium effort from its next task · running tasks keep theirs');
 expect(agentChoice(db,'claude')).toMatchObject({model:'sonnet',effort:'medium'});
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents_detail.find((a:any)=>a.name==='claude').model==='sonnet');
 await until(()=>last.agents.find((a:any)=>a.name==='claude').model==='sonnet');
 expect(render(d.view(),160,40).replace(/\x1b\[[0-9;]*m/g,'')).toMatch(/Claude Code\s+sonnet · medium/);
 // The next task runs on it, and its line shows the model the CLI said it ran on.
 await t.bus.call('task.assign',assignment());
 await until(()=>last.running.length===1&&Object.keys(last.running[0].models).length>0);
 expect(t.calls()[0].argv).toEqual(expect.arrayContaining(['--model','sonnet','--effort','medium']));
 const screen=render(d.view(),160,40).replace(/\x1b\[[0-9;]*m/g,'');
 expect(screen).toContain('claude-fable-5 · ');
 const usage=await t.bus.waitFor(g=>g.method==='task.usage'&&!!g.params.models);
 expect(usage.params.models).toEqual({'claude-fable-5':expect.any(Number)});
 // Other: any name; then back to Default.
 await press('m\x1b[F\rclaude-opus-5-5[1m]\r');
 expect(agentChoice(db,'claude').model).toBe('claude-opus-5-5[1m]');
 await press('m\x1b[H\r');
 expect(agentChoice(db,'claude').model).toBeNull();
 expect(agentChoice(db,'claude').effort).toBe('medium'); // the effort stays as it was
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents_detail.find((a:any)=>a.name==='claude').model==='default');
 // ←: back to the CLI's own effort, once the dashboard has the node's new state.
 await until(()=>last.agents.find((a:any)=>a.name==='claude').model===null);
 await press('m\x1b[D\x1b[D\x1b[D\r');
 expect(agentChoice(db,'claude')).toMatchObject({model:null,effort:null});
 stop!();
 await t.close();
});

test('without a node to reach, the dashboard is read-only and says why',async()=>{
 const d=new Dash({snapshot:()=>null,subscribe:()=>()=>{}},{node:'n',readOnly:'Read-only: cannot write ~/.kinetic/node.db'});
 d.key({name:'char',ch:'p'});
 expect(d.message).toBe('Read-only: cannot write ~/.kinetic/node.db');
 expect(d.view().enabled).toEqual([]);
});

test('the node tells the hub its toolchains, and again when a task changed them',async()=>{
 let found:Record<string,string>={python3:'3.13.5'};
 const t=node('edit',{tools:async()=>found});
 try{
  const first=await t.bus.waitFor(g=>g.method==='ready'&&!!g.params.tools);
  expect(first.params.tools).toEqual({python3:'3.13.5'});
  expect(check.ready(first.params)).not.toBeNull();
  // The task installs Rust with rustup: the node looks again when it ends.
  found={python3:'3.13.5',cargo:'1.100.1'};
  await t.bus.call('task.assign',assignment());
  await t.bus.waitFor(g=>g.method==='task.done');
  const later=await t.bus.waitFor(g=>g.method==='ready'&&!!g.params.tools?.cargo);
  expect(later.params.tools).toEqual({python3:'3.13.5',cargo:'1.100.1'});
  // Nothing changed: no new ready for it.
  const n=t.bus.got.filter(g=>g.method==='ready').length;
  expect(await t.n.tools()).toEqual(found);
  await Bun.sleep(20);
  expect(t.bus.got.filter(g=>g.method==='ready').length).toBe(n);
 }finally{await t.close()}
});

// What the snapshot offers is what ready offers, also where want alone says more: while the node stops,
// while it drains for an update, and when no enabled agent is installed.
test('the snapshot offers what ready offers: none while stopping, draining for an update, or with no agent installed',async()=>{
 const lastReady=(t:ReturnType<typeof node>)=>t.bus.got.filter(g=>g.method==='ready').at(-1)!.params;
 // Draining for an update: want still allows 2, the node offers none.
 const u=node('slow');
 try{
  await u.bus.waitFor(g=>g.method==='ready');
  expect(u.n.snapshot().offer).toEqual({agents:2,held:0});
  u.n.updates.attach(()=>{});
  expect(u.n.updates.request('asked by the owner').ok).toBe(true);
  await u.bus.waitFor(g=>g.method==='ready'&&g.params.agents===0);
  expect(u.n.snapshot().want.agents).toBe(2);
  expect(u.n.snapshot().offer).toEqual({agents:0,held:0});
  expect(lastReady(u).agents).toBe(0);
 }finally{await u.close()}
 // Stopping: the run it hands back still holds its slot, and nothing is offered.
 const t=node('slow');
 try{
  await t.bus.waitFor(g=>g.method==='ready');
  await t.bus.call('task.assign',assignment());
  await t.bus.waitFor(g=>g.method==='task.checkpoint');
  expect(t.n.snapshot().offer).toEqual({agents:2,held:1});
  const stopping=t.n.stop(3000);
  expect(t.n.snapshot().want.agents).toBe(2);
  expect(t.n.snapshot().offer).toEqual({agents:0,held:1});
  await stopping;
 }finally{t.bus.stop()}
 // Enabled agents, none installed: want allows 2, ready and the snapshot offer 0.
 const s=paired(),bus=fakeBus({devices:[s.publicKey]});
 const n=startNode({db:s.db,origin:bus.origin,publicKey:s.publicKey,key:s.key,bins:{claude:'',codex:'',gemini:'',opencode:''},state:s.dir,work:join(s.dir,'work'),gitBase,tools:async()=>({})});
 try{
  const r=await bus.waitFor(g=>g.method==='ready');
  expect(r.params.agents).toBe(0);
  expect(n.snapshot().want.agents).toBe(2);
  expect(n.snapshot().offer).toEqual({agents:0,held:0});
 }finally{await n.stop(1000);bus.stop()}
},30_000);

// #84: a role's model tier and effort, the contributor's caps, and what the run reports.
const started=(t:ReturnType<typeof node>)=>t.bus.got.filter(g=>g.method==='task.journal').flatMap(g=>g.params.entries).find((e:any)=>e.type==='kinetic.start');
test('a role\'s tier and effort run on the CLI\'s own model and option, and the journal and usage say so',async()=>{
 const t=node();
 await t.bus.waitFor(g=>g.method==='ready');
 const answer=await t.bus.call('task.assign',assignment({role:{name:'review',prompt:'Review it.',model:'strong',effort:'high'}}));
 expect(answer.result).toEqual({accepted:true});
 const done=await t.bus.waitFor(g=>g.method==='task.done');
 const argv=t.calls()[0].argv as string[];
 expect(argv.slice(argv.indexOf('--model'),argv.indexOf('--model')+2)).toEqual(['--model','opus']);
 expect(argv.slice(argv.indexOf('--effort'),argv.indexOf('--effort')+2)).toEqual(['--effort','high']);
 expect(started(t)).toMatchObject({agent:'claude',model:'opus',effort:'high',tier:'strong'});
 expect(done.params.usage).toMatchObject({tier:'strong',effort:'high'});
 expect(done.params.usage.effort_unsupported).toBeUndefined();
 expect(t.bus.got.filter(g=>g.method==='task.usage').every(g=>check['task.usage'](g.params)&&g.params.tier==='strong'&&g.params.effort==='high')).toBe(true);
 await idle(t.n);await t.close();
});

test('without a role setting or a cap the command line is as before; a cap holds for every task',async()=>{
 const t=node();
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment());
 await t.bus.waitFor(g=>g.method==='task.done');await idle(t.n);
 const plain=t.calls()[0].argv as string[];
 expect(plain).not.toContain('--model');expect(plain).not.toContain('--effort');
 expect(started(t)).toEqual({type:'kinetic.start',agent:'claude'});
 // A cap with no default: an unconstrained task runs at the cap, never at a CLI default that may be above it.
 setAgent(t.db,'claude',{maxTier:'standard',maxEffort:'medium'});t.n.refresh();
 await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents_detail.find((a:any)=>a.name==='claude').effort==='medium');
 expect(t.bus.got.filter(g=>g.method==='ready').at(-1)!.params.agents_detail.find((a:any)=>a.name==='claude')).toMatchObject({tiers:['fast','standard'],effort:'medium'});
 await t.bus.call('task.assign',assignment({task:'t2'}));
 await t.bus.waitFor(g=>g.method==='task.done'&&g.params.task==='t2');await idle(t.n);
 expect(t.calls()[1].argv).toEqual(expect.arrayContaining(['--model','sonnet','--effort','medium']));
 await t.close();
});

test('a task above the contributor\'s cap is handed back, never run below the role\'s setting',async()=>{
 const t=node();
 setAgent(t.db,'claude',{maxTier:'standard'});
 await t.bus.waitFor(g=>g.method==='ready');
 const answer=await t.bus.call('task.assign',assignment({role:{name:'review',prompt:'Review it.',model:'strong'}}));
 expect(answer.error?.code).toBe(codes.busy);
 expect(answer.error?.message).toContain('capped at standard');
 const y=await t.bus.waitFor(g=>g.method==='task.yield');
 expect(y.params).toMatchObject({task:'t1',reason:'limit'});
 expect(t.calls()).toHaveLength(0);
 expect(recent(t.db).find(a=>a.kind==='handed-off')?.text).toContain('not taken');
 // An effort above the effort cap is refused the same way; one within it runs.
 setAgent(t.db,'claude',{maxTier:null,maxEffort:'medium'});t.n.refresh();
 expect((await t.bus.call('task.assign',assignment({task:'t2',role:{name:'fix',prompt:'Fix.',effort:'high'}}))).error?.code).toBe(codes.busy);
 expect((await t.bus.call('task.assign',assignment({task:'t3',role:{name:'fix',prompt:'Fix.',effort:'low'}}))).result).toEqual({accepted:true});
 await t.bus.waitFor(g=>g.method==='task.done'&&g.params.task==='t3');await idle(t.n);
 expect(t.calls()[0].argv).toEqual(expect.arrayContaining(['--effort','low']));
 await t.close();
});

test('the contributor\'s default model runs when it meets the role\'s tier, else the role\'s',async()=>{
 const t=node();
 setAgent(t.db,'claude',{model:'claude-opus-5-5'});
 await t.bus.waitFor(g=>g.method==='ready');
 await t.bus.call('task.assign',assignment({role:{name:'triage',prompt:'Triage.',model:'standard'}}));
 await t.bus.waitFor(g=>g.method==='task.done');await idle(t.n);
 expect(t.calls()[0].argv).toEqual(expect.arrayContaining(['--model','claude-opus-5-5']));
 expect(started(t)).toMatchObject({model:'claude-opus-5-5',tier:'strong'});
 setAgent(t.db,'claude',{model:'haiku'});
 await t.bus.call('task.assign',assignment({task:'t2',role:{name:'review',prompt:'Review.',model:'strong'}}));
 await t.bus.waitFor(g=>g.method==='task.done'&&g.params.task==='t2');await idle(t.n);
 expect(t.calls()[1].argv).toEqual(expect.arrayContaining(['--model','opus']));
 await t.close();
});

test('a CLI without an effort option runs a role\'s effort as it would and says it was not applied; one without tiers takes no tiered task',async()=>{
 const t=node('edit',{agents:['gemini']});
 const ready=await t.bus.waitFor(g=>g.method==='ready'&&g.params.agents>0);
 expect(ready.params.agents_detail.find((a:any)=>a.name==='gemini')).toMatchObject({tiers:[]});
 expect(ready.params.agents_detail.find((a:any)=>a.name==='gemini').effort).toBeUndefined();
 expect((await t.bus.call('task.assign',assignment({role:{name:'fix',prompt:'Fix.',model:'fast'}}))).error?.code).toBe(codes.busy);
 expect((await t.bus.call('task.assign',assignment({task:'t2',role:{name:'fix',prompt:'Fix.',effort:'high'}}))).result).toEqual({accepted:true});
 const done=await t.bus.waitFor(g=>g.method==='task.done'&&g.params.task==='t2');await idle(t.n);
 expect(t.calls()[0].argv.join(' ')).not.toContain('high');
 expect(started(t)).toMatchObject({agent:'gemini',effort_unsupported:'high'});
 expect(started(t).effort).toBeUndefined();
 expect(done.params.usage).toMatchObject({effort_unsupported:'high'});
 expect(done.params.usage.effort).toBeUndefined();
 await t.close();
});

// The node alone writes its database: kinetic commands beside it work on a copy it hands over and hand
// their changes back, which it applies and acts on (kinetic.ts, control.ts snapshot and apply).
test('kinetic commands beside a running node change the node\'s own database, and the node acts on them',async()=>{
 const t=node('edit',{home:true});
 try{
  await t.bus.waitFor(g=>g.method==='ready');
  const kinetic=async(...args:string[])=>{
   const p=Bun.spawn([process.execPath,join(import.meta.dir,'kinetic.ts'),...args],{env:{...process.env,HOME:join(t.dir,'..'),KINETIC_HUB:'',KINETIC_SOCKET:t.socket,KINETIC_NETWORK:''},stdout:'pipe',stderr:'pipe',stdin:'ignore'});
   const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
   return {out,err,code};
  };
  expect(await kinetic('limits','agents','3')).toMatchObject({code:0,out:expect.stringContaining('The running node took the change.')});
  expect(readSettings(t.db).agents).toBe(3);
  await offered(t,3);
  expect(await kinetic('pause')).toMatchObject({code:0});
  expect(readSettings(t.db).paused).toBe(true);
  expect(await kinetic('resume')).toMatchObject({code:0});
  expect(readSettings(t.db).paused).toBe(false);
  expect((await status(t)).agents).toMatchObject({limit:3});
 }finally{await t.close()}
});

