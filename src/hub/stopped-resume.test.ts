import {test,expect} from 'bun:test';
import {eligibility,type Prior} from './coordinator';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// Who continues work that was handed back (HUB.md, Assignment; #346): a free account that did not try it first;
// with none free, one that only stopped cleanly at once, while every other way an attempt ended waits for a
// busy account. capacity tells the same as the pump hands out.

const repo='octo/project',erin={id:5,login:'erin'};
const patch='diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+half\n';
// Each task its own file: writers whose patches touch the same path are introduced to each other (peers.ts), a note in their journal.
const own=(task:string|number,text:string)=>patch.replaceAll('/x',`/x${task}`).replace('half',text);
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const open=(h:StartedHub,number:number)=>h.hub.coord.open({repo,kind:'issue',number,ref:'a'.repeat(40),base:'main',role:'fix',title:`Fix ${number}`,authorId:42}).id;

// The hub without sockets: nodes are ready by their pins, and the pump is run by hand. Everything between two
// awaits is one step, so the bus never hands anything out in between.
async function offline(f:(w:ReturnType<typeof hand>)=>void){
 const h=await startHub();
 try{f(hand(h))}finally{await h.stop()}
}
function hand(h:StartedHub){
 const {coord,capacity}=h.hub;
 const ready=(pin:string,account:number,agents:number)=>{coord.ready(pin,{account,login:'u'+account},agents,'all',{name:pin,drafts:true})};
 // [task, pin] of each assignment made now.
 const pump=()=>coord.pump().map(x=>[Number(x.assign.task),x.pin] as [number,string]);
 // What capacity says may be taken, then what is: the same number, as long as each task has a slot.
 const agree=()=>{const r=capacity.report(),given=pump();expect([r.queue.takeable,r.deficit.filled]).toEqual([given.length,given.length]);return given};
 const at=(id:number)=>({task:String(id),attempt:coord.task(id)!.attempts});
 const stop=(pin:string,id:number)=>{coord.yield(pin,{...at(id),reason:'stopped'})};
 const done=(pin:string,id:number)=>{coord.done(pin,{...at(id),output:'ok',patch:''})};
 return {h,coord,report:()=>capacity.report(),ready,pump,agree,at,stop,done,open:(n:number)=>open(h,n)};
}
// Each way an attempt of A's goes back that is not a clean stop.
type W=ReturnType<typeof hand>;
const others:Record<string,(w:W,pin:string,id:number)=>void>={
 quota:(w,pin,id)=>{w.coord.yield(pin,{...w.at(id),reason:'quota'})},
 paused:(w,pin,id)=>{w.coord.yield(pin,{...w.at(id),reason:'paused'})},
 limit:(w,pin,id)=>{w.coord.yield(pin,{...w.at(id),reason:'limit'})},
 'operator release':(w,pin)=>{w.coord.release(pin,{login:'boss'})},
 // The text of a failure or a handoff is the agent's: it says nothing of a clean stop.
 failed:(w,pin,id)=>{w.coord.fail(pin,{...w.at(id),reason:'stopped'})},
 handoff:(w,_pin,id)=>{w.coord.handOff(w.coord.attempt(id,w.at(id).attempt)!,{to:'queue',note:'stopped'})},
 'no reason on record':(w,pin,id)=>{w.stop(pin,id);w.h.db.update('attempt',{task:id},{reason:null})},
};

test('three tasks a stopped node handed back start on it again with four free slots while the other account is full, with their patch and journal',async()=>{
 const h=await startHub();
 try{
  const A=h.pairNode({login:'alice',id:501}),B=h.pairNode({login:'bob',id:502});
  const a=await h.connect(A);
  await a.request('ready',{agents:4,projects:'all'});
  const ids=[1,2,3].map(n=>open(h,n));
  for(const id of ids){
   const {task,attempt}=await a.next('task.assign');
   expect(task).toBe(String(id));
   await a.request('task.journal',{task,attempt,n:0,entries:[{type:'assistant',text:`step of ${task}`}]});
   await a.request('task.checkpoint',{task,attempt,n:0,patch:own(task,'old')});
   await a.request('task.checkpoint',{task,attempt,n:1,patch:own(task,'work '+task)});
  }
  const b=await h.connect(B);
  await b.request('ready',{agents:1,projects:'all'});
  const other=open(h,4);
  await a.request('ready',{agents:3,projects:'all'});
  const busy=await b.next('task.assign');
  expect(busy.task).toBe(String(other));
  // A stops cleanly, as a node does: ready for nothing, its work handed back, then gone.
  await a.request('ready',{agents:0,projects:'all'});
  for(const id of ids)await a.request('task.yield',{task:String(id),attempt:1,reason:'stopped'});
  await a.close();
  await until(()=>!h.hub.bus.connected().includes(A.pin));
  expect(ids.map(id=>h.hub.coord.task(id)!.state)).toEqual(['open','open','open']);
  expect(b.seen('task.assign')).toEqual([]);
  // Back with four slots, B still full: all three at once, each from where it stopped.
  const again=await h.connect(A);
  await again.request('ready',{agents:4,projects:'all'});
  for(const id of ids)expect(await again.next('task.assign')).toMatchObject({task:String(id),attempt:2,patch:own(id,'work '+id),journal:[{type:'assistant',text:`step of ${id}`}]});
  expect(h.hub.capacity.report()).toMatchObject({free:1,running:4,idle:true,queue:{open:0,takeable:0,notes:[]}});
  expect(b.seen('task.assign')).toEqual([]);
 }finally{await h.stop()}
});

test('stopped work goes to a free account that did not try it first, then to the returned one; what capacity reports is what is handed out',()=>offline(w=>{
 w.ready('a',1,4);
 const ids=[1,2,3].map(w.open);
 expect(w.pump()).toHaveLength(3);
 w.ready('a',1,0);
 for(const id of ids)w.stop('a',id);
 expect(w.report()).toMatchObject({free:0,queue:{open:3,takeable:0}});
 // Both free: one slot of B's takes the first, A the others; three takeable, three slots filled.
 w.ready('b',2,1);w.ready('a',1,4);
 expect(w.agree()).toEqual([[ids[0]!,'b'],[ids[1]!,'a'],[ids[2]!,'a']]);
 // B full: it goes back to A.
 w.stop('a',ids[1]!);
 expect(w.agree()).toEqual([[ids[1]!,'a']]);
 // B frees its slot: it goes to B, though A has free ones.
 w.stop('a',ids[2]!);w.done('b',ids[0]!);
 expect(w.agree()).toEqual([[ids[2]!,'b']]);
}));

test('a second node of the account that stopped may continue too, after a free account that did not try it',()=>offline(w=>{
 w.ready('a',1,1);
 const id=w.open(1);
 expect(w.pump()).toEqual([[id,'a']]);
 w.ready('b',2,1);
 const other=w.open(2);
 expect(w.pump()).toEqual([[other,'b']]);
 w.ready('a',1,0);w.stop('a',id);
 w.ready('a2',1,1);
 expect(w.agree()).toEqual([[id,'a2']]);
 w.stop('a2',id);w.done('b',other);
 expect(w.agree()).toEqual([[id,'b']]);
}));

for(const [name,end] of Object.entries(others))for(const before of [false,true])
test(`${name}${before?' after a clean stop':''}: waits for a busy account that did not try it, and capacity says so; it takes it once free`,()=>offline(w=>{
 w.ready('a',1,2);
 const id=w.open(1);
 expect(w.pump()).toEqual([[id,'a']]);
 if(before){w.stop('a',id);expect(w.pump()).toEqual([[id,'a']])}
 w.ready('b',2,1);w.ready('a',1,1);
 const other=w.open(2);
 expect(w.pump()).toEqual([[other,'b']]);
 end(w,'a',id);
 // Its other node has free slots too: the account is held back, not the node.
 w.ready('a',1,2);w.ready('a2',1,3);
 const r=w.report();
 expect(r).toMatchObject({free:5,idle:true,queue:{open:1,takeable:0,notes:['1 open task waits for a busy node of another account: the accounts with free agents failed it or handed it back']},deficit:{total:5,filled:0}});
 expect(r.projects).toMatchObject([{repo,open:1,takeable:0}]);
 expect(r.deficit.by_project).toMatchObject([{repo,open:1,takeable_tasks:0}]);
 expect(r.deficit.by_node.map(n=>[n.pin,n.takeable,n.reasons.waits_for_other_account])).toEqual([['a',0,1],['a2',0,1]]);
 expect(w.pump()).toEqual([]);
 w.done('b',other);
 expect(w.agree()).toEqual([[id,'b']]);
}));

test('a clean stop after a quota does not lift it, and with every account held back the task goes to a free one, as before',()=>offline(w=>{
 w.ready('a',1,1);
 const id=w.open(1);
 w.pump();others.quota!(w,'a',id);
 expect(w.agree()).toEqual([[id,'a']]);
 w.ready('b',2,1);
 const other=w.open(2);
 expect(w.pump()).toEqual([[other,'b']]);
 w.stop('a',id);
 expect(w.agree()).toEqual([]);
 // B gives it back too: nobody is left to wait for.
 w.done('b',other);
 expect(w.agree()).toEqual([[id,'b']]);
 others.failed!(w,'b',id);w.ready('b',2,0);
 expect(w.agree()).toEqual([[id,'a']]);
}));

test('requirement counts follow the same decision',()=>offline(w=>{
 const tools={tools:{python3:'3.13'}};
 const ready=(pin:string,account:number,agents:number)=>w.coord.ready(pin,{account,login:'u'+account},agents,'all',tools);
 ready('a',1,1);
 const id=w.open(1);
 w.h.db.update('task',{id},{requires:'["python"]'});
 w.pump();ready('b',2,1);
 const other=w.open(2);w.pump();
 others.quota!(w,'a',id);
 expect(w.report().queue.requirements).toMatchObject([{requires:'python',open:1,takeable:0,free_nodes:1}]);
 w.done('b',other);
 expect(w.report().queue.requirements).toMatchObject([{requires:'python',open:1,takeable:1}]);
}));

test('the deficit counts no slot for a task whose model no agent there runs, as the pump gives it none',()=>offline(w=>{
 w.ready('a',1,2);
 w.h.db.update('task',{id:w.open(1)},{model:'strong'});
 expect(w.report()).toMatchObject({queue:{open:1,takeable:0},deficit:{total:2,filled:0,by_node:[{pin:'a',takeable:0}]}});
 expect(w.pump()).toEqual([]);
}));

test('eligibility: review independence comes first, then who only stopped, then everyone',()=>{
 const n=(pin:string,account:number|null)=>({pin,account,chosen:'all' as const,drafts:true});
 const writer=n('w',1),r=n('r',2),s=n('s',3),job={repo,author_id:null,reviews:true};
 const ended=(x:{pin:string,account:number|null},outcome:Prior['outcome'],reason:string|null):Prior=>({task:1,node:x.pin,account:x.account,outcome,reason});
 const pins=(e:ReturnType<typeof eligibility<typeof writer>>)=>[e.candidates,e.may,e.may.filter(e.untried)].map(l=>l.map(x=>x.pin));
 expect(pins(eligibility([writer,r,s],job,'w',[]))).toEqual([['r','s'],['r','s'],['r','s']]);
 // A reviewer that stopped, or gave it up, never opens the way to the writer's node.
 expect(pins(eligibility([writer,r],job,'w',[ended(r,'yield','stopped')]))).toEqual([['r'],['r'],[]]);
 expect(pins(eligibility([writer,r],job,'w',[ended(r,'yield','quota')]))).toEqual([['r'],['r'],[]]);
 expect(pins(eligibility([writer,r,s],job,'w',[ended(r,'yield','quota'),ended(s,'yield','stopped')]))).toEqual([['r','s'],['s'],[]]);
 expect(pins(eligibility([writer],job,'w',[]))).toEqual([['w'],['w'],['w']]);
 // Without an account, the node stands for itself.
 expect(pins(eligibility([n('x',null),n('y',null)],{repo,author_id:null},null,[ended(n('x',null),'failed','stopped')]))).toEqual([['x','y'],['y'],['y']]);
});

test('a task that waits for a busy account does not silence hub.idle, the backlog or auto-fill',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Taken',labels:[],user:erin},{number:8,title:'Taken too',labels:[],user:erin});
 const h=await startHub({fake:gh,autofill:true,backlog:{refreshMs:0,minMs:0},idle:{delayMs:10,quietMs:0,lowMs:50,graceMs:0}});
 try{
  for(const r of ['triage','fix'])h.hub.coord.defineRole(r,`The ${r} role.`);
  await h.hub.start();
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  const give=(number:number)=>h.tool(lead,'item_give',{repo,number,role:'fix',why:'A person asked.',trivial:true});
  const a=await h.connect(h.pairNode({login:'alice',id:501})),b=await h.connect(h.pairNode({login:'bob',id:502}));
  await give(6);
  await a.request('ready',{agents:1,projects:'all'});
  const held=await a.next('task.assign');
  await give(8);
  await b.request('ready',{agents:1,projects:'all'});
  await b.next('task.assign');
  await a.request('task.yield',{task:held.task,attempt:held.attempt,reason:'quota'});
  await until(()=>events(h,'hub.idle').length===1);
  expect(events(h,'hub.idle')[0]).toMatchObject({free:1,queue_open:1,takeable:0,notes:['1 open task waits for a busy node of another account: the accounts with free agents failed it or handed it back']});
  // Real work comes in: auto-fill gives it to the free agent.
  gh.items.get(repo)!.push({number:7,title:'New',labels:[],user:erin});
  await h.webhook('issues',gh.payload('opened',repo,7,{sender:erin}));
  await until(()=>events(h,'action.autofill').length===1);
  expect(await a.next('task.assign')).toMatchObject({number:7,role:{name:'triage'}});
  expect(h.hub.coord.task(Number(held.task))!.state).toBe('open');
 }finally{await h.stop()}
});
