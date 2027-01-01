import {expect,test} from 'bun:test';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// Internal tasks (HUB.md, Internal tasks): the lead opens work that has no issue, on an exact commit, each with a room of its
// own; nothing of it goes to GitHub, and its report is there after a restart.

const repo='octo/project';
async function world(){
 const gh=fakeGitHub(),head=gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 const old='b'.repeat(40);
 gh.commits.set(old,{...gh.commits.get(head)!,message:'before'});
 let h=await start();
 async function start(db?:any){const h=await startHub({fake:gh,catalog:true,rules:true,idle:{delayMs:10,quietMs:0,leadWaitMs:0},...db?{db}:{}});await h.hub.start();return h}
 const lead=createToken(h.db,'lead',Date.now(),'lead'),op=createToken(h.db,'ops',Date.now(),'operator');
 const w={gh,head,old,lead,op,get h(){return h},
  async restart(){await h.stop();h=await start(h.db)},
  open:(a:object={})=>h.tool(lead,'task_open',{repo,role:'design',title:'Design the engine anew',instructions:'Design it from nothing.',why:'boss asked for it',...a}),
  async node(login:string,id:number){const c=await h.connect(h.pairNode({login,id}));await c.request('ready',{agents:1,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});return c},
  // A paired node (pair) that says ready with o.agents slots and o.projects; again after a restart with the same key.
  pair:(login:string,id:number)=>h.pairNode({login,id}),
  async ready(p:any,o:{agents?:number,projects?:unknown}={}){const c=await h.connect(p);await c.request('ready',{agents:o.agents??1,projects:o.projects??'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});return c},
  done:(c:any,a:any,output:string)=>c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''}),
  // An idle scan can post a no-eligible-node action here before the nodes connect.
  completions:()=>h.db.find<{data:string}>('event',{type:'room.message',subject:`#lead/follow-ups/${repo}`},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data))
   .filter(n=>/^@lead Task \d+ \(design\) you opened .* is done:/.test(n.text))};
 return w;
}

test('two internal tasks on one commit do not see each other; the reports are there after a restart, and nothing goes to GitHub',async()=>{
 const w=await world();
 try{
  await w.h.tool(w.op,'project_set',{repo,audit:'on'});
  await w.h.tool(w.op,'project_set',{repo,work:'given'});
  const one=await w.open({ref:w.old}),two=await w.open({ref:w.old,title:'Take the present code apart',instructions:'Read what is there.',priority:-1});
  expect(one).toMatchObject({ref:w.old,room:`#task/${one.task}`});
  expect(two.room).toBe(`#task/${two.task}`);
  const a=await w.node('alice',7),b=await w.node('bob',8),x=await a.next('task.assign'),y=await b.next('task.assign');
  expect([x.task,y.task].sort()).toEqual([one.task,two.task].sort());
  const [ca,ta,tb]=[a,x,y];
  expect(ta).toMatchObject({number:0,ref:w.old,role:{kind:'reads'}});
  const mine=ta.task===one.task?'Design it from nothing.':'Read what is there.';
  expect(ta.instructions).toContain(mine);
  expect(JSON.stringify(ta)).not.toContain(ta.task===one.task?'Read what is there.':'Design it from nothing.');
  // What one group says stays in its room.
  await w.h.tool(ta.mcp.token,'task_note',{text:'A secret of the first group'});
  expect(JSON.stringify(await w.h.tool(ta.mcp.token,'room_read',{room:`#task/${ta.task}`}))).toContain('A secret of the first group');
  await expect(w.h.tool(tb.mcp.token,'room_read',{room:`#task/${ta.task}`})).rejects.toThrow('Not allowed in this room');
  expect(JSON.stringify(await w.h.tool(tb.mcp.token,'rooms_list'))).not.toContain(`#task/${ta.task}`);
  expect(w.h.db.exists('room',{name:`#${repo}/0`})).toBe(false);
  // A finding in the report stays in it: on the list it would be checked and filed as an issue.
  const report='The engine in three parts.\n\nFINDING: high src/a.c:1 — A 17th column is dropped\n`./a 17` prints 16 columns';
  await w.done(ca,ta,report);
  await w.done(b,tb,'What is there now.');
  for(let i=0;i<300&&w.completions().length<2;i++)await Bun.sleep(10);
  const notes=w.completions();
  expect(notes).toHaveLength(2);
  for(const id of [ta.task,tb.task]){
   const note=notes.find(n=>n.text.startsWith(`@lead Task ${id} (design)`));
   expect(note?.for).toBe('brain');
   expect(note.text).not.toContain('three parts');
   expect(note.text).not.toContain('What is there now.');
  }
  expect(await w.h.tool(w.lead,'findings_list',{repo,state:'all'})).toEqual({findings:[]});
  await w.restart();
  expect(await w.h.tool(w.lead,'task_get',{id:ta.task})).toMatchObject({state:'done',output:report,ref:w.old,origin:'lead',why:'boss asked for it'});
  expect(w.gh.writes).toEqual([]);
  expect(w.gh.items.get(repo)).toEqual([]);
 }finally{await w.h.stop()}
},30000);

test('an internal task reads, on a commit that is there, and says why; a part refused leaves no task',async()=>{
 const w=await world();
 try{
  await expect(w.open({role:'fix'})).rejects.toThrow('for a role that reads');
  await expect(w.open({role:'triage'})).rejects.toThrow('about one item');
  await expect(w.open({role:'nobody'})).rejects.toThrow('No role nobody');
  await expect(w.open({ref:'c'.repeat(40)})).rejects.toThrow('has no commit');
  await expect(w.open({ref:'../../user'})).rejects.toThrow('ref is a commit');
  await expect(w.open({why:undefined})).rejects.toThrow('why is required');
  await expect(w.open({instructions:' '})).rejects.toThrow('instructions are');
  await expect(w.open({title:''})).rejects.toThrow('title is');
  expect(w.h.db.count('task',{})).toBe(0);
  // Without ref: the head of the default branch; a branch is resolved to its commit.
  expect((await w.open()).ref).toBe(w.head);
  expect((await w.open({ref:'main'})).ref).toBe(w.head);
 }finally{await w.h.stop()}
},30000);

test('a rule that follows a role on an issue follows no internal task',async()=>{
 const w=await world();
 try{
  await w.h.tool(w.op,'rule_define',{name:'after-design',project:repo,on:['task.done:design'],roles:[{role:'review'}]});
  await w.open();
  const c=await w.node('alice',7);
  const assignment=await c.next('task.assign');
  await w.done(c,assignment,'Done.');
  for(let i=0;i<300&&!w.completions().length;i++)await Bun.sleep(10);
  expect(w.completions()[0]?.text).toContain(`Task ${assignment.task} (design)`);
  await Bun.sleep(100);
  expect(w.h.db.count('task',{})).toBe(1);
 }finally{await w.h.stop()}
},30000);

test('startup reconciliation keeps open internal work without asking GitHub for issue zero',async()=>{
 const w=await world();
 try{
  const a=await w.open({ref:w.old});
  await w.restart();
  await w.h.hub.github.reconcile();
  expect(w.h.hub.coord.task(Number(a.task))).toMatchObject({state:'open',number:0,ref:w.old});
  expect(w.gh.calls.filter(c=>c.includes('/issues/0'))).toEqual([]);
 }finally{await w.h.stop()}
});

import {retire} from './retire';
import {resolveContext,taskEntry} from './context';
test('retire a real internal task after completion; no replay or context reuse',async()=>{
 const w=await world();
 try{
  await w.h.tool(w.op,'project_set',{repo,work:'given'});
  const c=await w.node('alice',7),one=await w.open({ref:w.old}),a=await c.next('task.assign');
  await w.done(c,a,'example output');
  const db=w.h.db,s={projects:[{repo,tasks:[Number(one.task)]}],versions:[],rooms:[]};
  const id=Number(one.task);
  const messages=()=>db.find('event',{type:'room.message'},{order:'seq'});
  for(let i=0;i<300&&!messages().some(e=>JSON.parse(e.data).report===id);i++)await Bun.sleep(10);
  const report=messages().find(e=>JSON.parse(e.data).report===id)!;
  const {seq}=report,data=JSON.parse(report.data);
  const context=(seq:number)=>resolveContext(db,null,[{kind:'message',seq}]);
  expect((await context(seq))[0]?.text).toBe('example output');
  const p=retire(db,s);
  expect(p.events).toContain(seq);
  expect(p.messages).toContain(seq);
  expect(p.messages).toHaveLength(3); // report, why and completion title
  const edit=(change:object)=>db.update('event',{seq},change);
  edit({data:JSON.stringify({...data,text:'changed output'})});
  expect(()=>retire(db,s,p.digest)).toThrow('Stale');
  for(const change of [{attempt:a.attempt+1},{report:id+1},{from:{...data.from,task:id+1}}]){
   edit({data:JSON.stringify({...data,...change})});
   expect(()=>retire(db,s)).toThrow('task report');
  }
  edit({data:report.data,subject:'#task/999'});
  expect(()=>retire(db,s)).toThrow('task report');
  edit({subject:report.subject,public:1});
  expect(()=>retire(db,s)).toThrow('message room');
  edit({public:0});
  db.update('message',{seq},{from_task:id+1});
  expect(()=>retire(db,s)).toThrow('projection');
  db.update('message',{seq},{from_task:id});
  expect(()=>retire(db,s,'0'.repeat(64))).toThrow('Stale');
  expect(taskEntry(db,Number(one.task)).text).toContain('example output');
  expect(retire(db,s,p.digest)).toEqual(p);
  expect(JSON.parse(db.get('event',{seq})!.data)).toEqual({...data,text:'[retired]',content_retired:true});
  expect(db.get('message',{seq})).toMatchObject({room:one.room,kind:'note',from_task:id});
  for(const n of p.messages)await expect(context(n)).rejects.toThrow('retired');
  expect(JSON.stringify(messages())).not.toMatch(/example output|boss asked for it|Design the engine anew/);
  expect(()=>taskEntry(db,Number(one.task))).toThrow('retired');
  expect(db.get('task',{id:Number(one.task)})!.output).toBeNull();
  await expect(w.h.tool(w.lead,'task_reopen',{id:String(Number(one.task)),why:'repeat'})).rejects.toThrow();
 }finally{await w.h.stop()}
});

// Placement (HUB.md, Internal tasks): pin and exclusive only narrow who takes an internal task; they never widen it.
const quiet=async(c:any,ms=200)=>{await Bun.sleep(ms);return c.seen('task.assign')};
const assignedTo=(w:any,task:string)=>w.h.db.find('attempt',{task:Number(task)},{order:'n'}).map((a:any)=>a.node);

test('a pinned task goes to that node alone, as any node would take it: not held, its project chosen; never a package requirement',async()=>{
 const w=await world();
 try{
  const alice=w.pair('alice',7),bob=w.pair('bob',8),never=w.pair('carol',9);
  const a=await w.ready(alice),b=await w.ready(bob,{projects:['other/thing']});
  // What is refused leaves no task: an unknown pin, a node paired but never ready, a pin or exclusive of the wrong kind.
  await expect(w.open({pin:'nope'})).rejects.toThrow('No node nope is registered');
  await expect(w.open({pin:never.pin})).rejects.toThrow('is registered');
  await expect(w.open({pin:''})).rejects.toThrow('pin is');
  await expect(w.open({pin:7})).rejects.toThrow();
  await expect(w.open({exclusive:'yes'})).rejects.toThrow();
  expect(w.h.db.count('task',{})).toBe(0);
  expect(w.h.db.count('task_placement',{})).toBe(0);
  const one=await w.open({pin:bob.pin});
  // alice is free and would take it; bob, pinned, did not choose the project: nobody takes it.
  expect(await quiet(a)).toEqual([]);
  expect(await quiet(b,0)).toEqual([]);
  const got=await w.h.tool(w.lead,'task_get',{id:one.task,journal:false});
  expect(got).toMatchObject({state:'open',requires:null,needs:[],placement:{pin:bob.pin,exclusive:false}});
  // The lead hears why it waits.
  const why=(await w.h.hub.actions.list()).find((x:any)=>x.task===Number(one.task));
  expect(why).toMatchObject({reason:'no-eligible-node'});
  expect(why?.detail).toContain(`on node ${bob.pin} (its pin)`);
  // The pin is private: not on the public task.opened, only on a private task.placed.
  const placed=w.h.db.find<any>('event',{type:'task.placed',subject:one.task});
  expect(placed).toHaveLength(1);
  expect(placed[0].public).toBeFalsy();
  expect(w.h.db.find<any>('event',{type:'task.opened',subject:one.task}).map((e:any)=>e.data).join()).not.toContain(bob.pin);
  // bob chooses it, but is held: still nobody. Released: bob, and only bob.
  await b.close();
  await w.h.tool(w.lead,'node_hold',{pin:bob.pin,hold:true,why:'test'});
  const b2=await w.ready(bob);
  expect(await quiet(b2)).toEqual([]);
  await w.h.tool(w.lead,'node_hold',{pin:bob.pin,hold:false,why:'test'});
  const x=await b2.next('task.assign');
  expect(x.task).toBe(one.task);
  expect(a.seen('task.assign')).toEqual([]);
  // Not after it started either.
  expect(()=>w.h.hub.coord.place(Number(one.task),{exclusive:true})).toThrow('has started');
 }finally{await w.h.stop()}
},30000);

test('a pinned task is not handed to another node after a failure or a restart',async()=>{
 const w=await world();
 try{
  const alice=w.pair('alice',7),bob=w.pair('bob',8);
  const a=await w.ready(alice,{agents:2}),b=await w.ready(bob);
  const one=await w.open({pin:bob.pin,exclusive:true});
  const x=await b.next('task.assign');
  await b.request('task.fail',{task:x.task,attempt:x.attempt,reason:'crashed'});
  // bob's account failed it, and alice is free and otherwise eligible: it still waits for bob, who takes it again.
  const y=await b.next('task.assign');
  expect(y).toMatchObject({task:one.task,attempt:x.attempt+1});
  expect(a.seen('task.assign')).toEqual([]);
  await w.restart();
  const a2=await w.ready(alice,{agents:2});
  expect(await quiet(a2)).toEqual([]);
  expect(w.h.hub.coord.task(Number(one.task))?.state).toBe('open');
  const b2=await w.ready(bob);
  expect((await b2.next('task.assign')).task).toBe(one.task);
  expect(new Set(assignedTo(w,one.task))).toEqual(new Set([bob.pin]));
 }finally{await w.h.stop()}
},30000);

test('an exclusive task waits for a node running nothing of Kinetic, and that node then takes nothing else',async()=>{
 const w=await world();
 try{
  const alice=w.pair('alice',7);
  const other=await w.open({title:'Other reading',priority:5});
  const a=await w.ready(alice,{agents:3});
  const x=await a.next('task.assign');
  expect(x.task).toBe(other.task);
  // Direction one: it does not join a node already running something, with two slots free.
  const alone=await w.open({title:'Measure',exclusive:true,priority:9});
  expect(await quiet(a)).toEqual([]);
  await w.done(a,x,'Read.');
  const y=await a.next('task.assign');
  expect(y.task).toBe(alone.task);
  // Direction two: while it runs, nothing else goes to that node, two slots free or not.
  const later=await w.open({title:'Later reading'}),also=await w.open({title:'Another measurement',exclusive:true});
  expect(await quiet(a)).toEqual([]);
  // Another node is not held up by it.
  const bob=await w.ready(w.pair('bob',8));
  expect((await bob.next('task.assign')).task).toBe(later.task);
  expect(await quiet(bob)).toEqual([]);
  await w.done(a,y,'Measured.');
  expect((await a.next('task.assign')).task).toBe(also.task);
  expect(await quiet(a)).toEqual([]);
 }finally{await w.h.stop()}
},30000);

test('in one scheduling pass an exclusive task and others never share a node, in either order, nor do two exclusive tasks; a restart keeps it',async()=>{
 for(const first of ['exclusive','other'] as const){
  const w=await world();
  try{
   // All open before any node: its ready is one pass over all four, with four slots.
   const hi=first==='exclusive';
   const ex=[await w.open({title:'Measure one',exclusive:true,priority:hi?9:1}),await w.open({title:'Measure two',exclusive:true,priority:hi?8:0})].map(t=>t.task);
   const other=[await w.open({title:'Reading one',priority:hi?0:9}),await w.open({title:'Reading two',priority:hi?0:8})].map(t=>t.task);
   const alice=w.pair('alice',7);
   const pass=async()=>{const c=await w.ready(alice,{agents:4});await Bun.sleep(250);return {c,got:c.seen('task.assign').map((m:any)=>m.task).sort()}};
   const want=hi?[ex[0]]:[...other].sort();
   expect((await pass()).got).toEqual(want);
   // The attempts are lost in a restart and the tasks open again: the same pass, the same answer.
   await w.restart();
   for(const id of [...ex,...other])expect(w.h.hub.coord.task(Number(id))?.state).toBe('open');
   const {c,got}=await pass();
   expect(got).toEqual(want);
   if(hi){
    // The second exclusive task follows only when the first ended, and alone too.
    const m=await c.next('task.assign');
    await w.done(c,m,'Measured.');
    expect((await c.next('task.assign')).task).toBe(ex[1]);
    expect(await quiet(c)).toEqual([]);
   }
  }finally{await w.h.stop()}
 }
},60000);

test('an agent passing its task on does not reach a node that runs an exclusive task, nor put a pinned task elsewhere',async()=>{
 const w=await world();
 try{
  const alice=w.pair('alice',7),bob=w.pair('bob',8);
  const a=await w.ready(alice,{agents:2});
  const alone=await w.open({title:'Measure',exclusive:true}),m=await a.next('task.assign');
  expect(m.task).toBe(alone.task);
  // Handed to agent:<the exclusive task>: alice has a slot free but is alone, so it goes to the queue. There bob, who
  // handed it back, waits for alice (HUB.md, Assignment), and alice takes it only once her measurement ended.
  const b=await w.ready(bob);
  const mine=await w.open({title:'Reading'}),x=await b.next('task.assign');
  expect(await w.h.tool(x.mcp.token,'task_handoff',{to:`agent:${alone.task}`,note:'Yours.'})).toEqual({to:'queue'});
  expect(await quiet(a)).toEqual([]);
  expect(await quiet(b,0)).toEqual([]);
  await w.done(a,m,'Measured.');
  const mx=await a.next('task.assign');
  expect(mx.task).toBe(mine.task);
  // A task pinned to bob, handed to alice's agent (a slot free there): back to the queue, and to bob again.
  const pinned=await w.open({title:'On bob',pin:bob.pin}),y=await b.next('task.assign');
  expect(y.task).toBe(pinned.task);
  expect(await w.h.tool(y.mcp.token,'task_handoff',{to:`agent:${mine.task}`,note:'Yours.'})).toEqual({to:'queue'});
  expect((await b.next('task.assign')).task).toBe(pinned.task);
  expect(await quiet(a)).toEqual([]);
  expect(new Set(assignedTo(w,pinned.task))).toEqual(new Set([bob.pin]));
 }finally{await w.h.stop()}
},30000);

test('a waiting exclusive task keeps one busy node that may take it, which drains to idle while the others work on; holds and requires still count',async()=>{
 const w=await world();
 try{
  const at=async(p:any,tools:object|null)=>{const c=await w.h.connect(p);await c.request('ready',{agents:2,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}],...tools?{tools}:{}});return c};
  const alice=w.pair('alice',7),bob=w.pair('bob',8),carol=w.pair('carol',9);
  const a=await at(alice,null),b=await at(bob,{zig:'0.17'}),c=await at(carol,{zig:'0.17'});
  for(let i=0;i<6;i++)await w.open({title:`Reading ${i}`});
  const two=async(x:any)=>[await x.next('task.assign'),await x.next('task.assign')];
  const [ra,rb]=[await two(a),await two(b)];
  await two(c);
  // carol is held, alice lacks zig: of the three busy nodes only bob may take it, and only bob is kept.
  await w.h.tool(w.lead,'node_hold',{pin:carol.pin,hold:true,why:'test'});
  const alone=await w.open({title:'Measure',exclusive:true,priority:9,requires:['zig']});
  const later=[await w.open({title:'Later one'}),await w.open({title:'Later two'})].map(t=>t.task);
  // The first pass with a slot free keeps bob, before lower priority work; alice is not kept: her freed slot goes to it.
  await w.done(a,ra[0],'Read.');
  expect((await a.next('task.assign')).task).toBe(later[0]);
  expect([...w.h.hub.coord.drained()]).toEqual([[bob.pin,Number(alone.task)]]);
  // bob, one slot free, takes nothing but the measurement, and capacity says so: no free slot, and why.
  await w.done(b,rb[0],'Read.');
  expect(await quiet(b)).toEqual([]);
  const cap=await w.h.tool(w.lead,'capacity',{});
  expect(cap.nodes.find((n:any)=>n.pin===bob.pin)).toMatchObject({running:1,free:0});
  expect(cap.queue.notes.join('\n')).toContain(`(task ${alone.task}) is exclusive and waits for a node running no other Kinetic task: node`);
  // Idle at last: it is bob's.
  await w.done(b,rb[1],'Read.');
  expect((await b.next('task.assign')).task).toBe(alone.task);
  expect(w.h.hub.coord.drained().size).toBe(0);
  expect(a.seen('task.assign')).toEqual([]);
  expect(c.seen('task.assign')).toEqual([]);
  // The other later task went to alice, once she had a free slot.
  await w.done(a,ra[1],'Read.');
  expect((await a.next('task.assign')).task).toBe(later[1]);
 }finally{await w.h.stop()}
},30000);

test('capacity counts neither a node running an exclusive task nor one kept for it as free, nor an exclusive task takeable on a busy node',async()=>{
 const w=await world();
 try{
  const alice=w.pair('alice',7);
  const a=await w.ready(alice,{agents:3});
  const one=await w.open({title:'Reading one',priority:5}),x=await a.next('task.assign');
  expect(x.task).toBe(one.task);
  const node=async()=>{const cap=await w.h.tool(w.lead,'capacity',{});return {cap,n:cap.nodes.find((n:any)=>n.pin===alice.pin)}};
  // Direction one: an exclusive task does not count as takeable on a busy node with slots free; the node is kept for it.
  const alone=await w.open({title:'Measure',exclusive:true,priority:9});
  expect(await quiet(a)).toEqual([]);
  let {cap,n}=await node();
  expect(n).toMatchObject({agents:3,running:1,free:0});
  expect(cap.queue).toMatchObject({open:1,takeable:0});
  expect(cap.free).toBe(0);
  // Direction two: while it runs, the node's other slots are not free, and other work there is not takeable.
  await w.done(a,x,'Read.');
  const m=await a.next('task.assign');
  expect(m.task).toBe(alone.task);
  const two=await w.open({title:'Reading two'});
  expect(await quiet(a)).toEqual([]);
  ({cap,n}=await node());
  expect(n).toMatchObject({agents:3,running:1,free:0});
  expect(cap.queue).toMatchObject({open:1,takeable:0});
  expect(cap.idle).toBe(false);
  // Ended: free again, and the other work goes.
  await w.done(a,m,'Measured.');
  expect((await a.next('task.assign')).task).toBe(two.task);
  ({n}=await node());
  expect(n).toMatchObject({running:1,free:2});
 }finally{await w.h.stop()}
},30000);
