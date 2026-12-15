import {test,expect,afterAll} from 'bun:test';
import {Database} from 'bun:sqlite';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,readdirSync,readFileSync,rmSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fakeBus,type Got} from './fake-bus';
import {fixtureRepo,fakeAgents,assignment} from './fixtures';
import {startNode} from './node';
import {busClient} from './bus-client';
import {outbox} from './outbox';
import {device} from './pair';
import {writeSettings,pause} from './settings';
import {agentChoice,setAgent} from './agents';
import {changeScope} from './project-scope';
import {notify,watch} from './control';
import {recent} from './activity';

const root=mkdtempSync(join(tmpdir(),'kinetic-node-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const {gitBase}=fixtureRepo(root);
const bins=fakeAgents(root);
let count=0;
function paired(){
 const dir=join(root,`state-${++count}`);mkdirSync(dir);
 const db=new Database(join(dir,'node.db'),{create:true});
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const pub=publicKey.export({format:'der',type:'spki'}).toString('base64');
 device(db);db.run('INSERT INTO device(id,account,publicKey,approved,login,hub) VALUES(1,?,?,1,?,?)',['a',pub,'octocat','http://localhost']);
 writeSettings(db,{enabled:true,agents:2});
 return {dir,db,key:privateKey,publicKey:pub};
}
function node(mode='edit',over:{ack?:(g:Got)=>boolean|{code:number,message:string},agents?:('claude'|'codex'|'gemini'|'opencode')[],env?:Record<string,string>}={}){
 const s=paired(),bus=fakeBus({devices:[s.publicKey],ack:over.ack});
 if(over.agents)for(const a of ['claude','codex','gemini','opencode'] as const)setAgent(s.db,a,{enabled:over.agents.includes(a)});
 const log=mkdtempSync(join(root,'calls-')),socket=join(s.dir,'node.sock');
 const n=startNode({db:s.db,origin:bus.origin,publicKey:s.publicKey,key:s.key,bins,state:s.dir,work:join(s.dir,'work'),gitBase,socket,env:{FAKE_MODE:mode,FAKE_LOG:log,...over.env}});
 const calls=()=>readdirSync(log).sort().map(f=>JSON.parse(readFileSync(join(log,f),'utf8')));
 return {...s,bus,n,socket,calls,async close(){await n.stop(3000);bus.stop()}};
}
// The hub must hear that the node has no room before it gets the work back.
const readyBeforeYield=(t:ReturnType<typeof node>)=>{const g=t.bus.got,y=g.findIndex(x=>x.method==='task.yield');expect(y).toBeGreaterThan(-1);expect(g.findIndex(x=>x.method==='ready'&&x.params.agents===0)).toBeLessThan(y)};
const idle=(n:ReturnType<typeof node>['n'])=>new Promise<void>(r=>{const f=()=>{if(!n.snapshot().running.length){off();r()}};const off=n.subscribe(f);f()});

test('the node proves its key, says what it is ready for, runs an assignment and drains its outbox',async()=>{
 const t=node();
 const ready=await t.bus.waitFor(g=>g.method==='ready');
 expect(t.bus.got.find(g=>g.method==='auth')!.params.valid).toBe(true);
 expect(ready.params).toEqual({agents:2,projects:'all'});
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
 expect(t.bus.got.filter(g=>g.method==='ready').at(-1)!.params).toEqual({agents:5,projects:['octo/demo']});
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

test('a quota message yields the attempt and stops taking work until the reset',async()=>{
 const t=node('quota');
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

test('one agent out of quota hands back its task; the others keep the capacity and take the next',async()=>{
 const t=node('edit',{agents:['claude','codex'],env:{FAKE_MODE_CLAUDE:'quota'}});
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
