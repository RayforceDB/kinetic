import {expect,test} from 'bun:test';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// Placement (task_placement: pin, exclusive) on a round of the experiment ledger (loops.ts) opened in one task_open
// (mcp.ts; HUB.md, Internal tasks and Experiment loops): the node pin and the loop's commit pin both hold, what is refused
// leaves neither a task nor a round, and a retry replays the one round with the placement it was opened with.

const repo='octo/project';
const quiet=async(c:any,ms=200)=>{await Bun.sleep(ms);return c.seen('task.assign')};
async function world(){
 const gh=fakeGitHub(),head=gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 const commit='c'.repeat(40);
 gh.commits.set(commit,{...gh.commits.get(head)!,message:'before'});
 const h=await startHub({fake:gh,catalog:true,rules:true,operators:['boss'],idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'lead',Date.now(),'lead');
 const ready=async(p:any,agents=2)=>{const c=await h.connect(p);await c.request('ready',{agents,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});return c};
 const open=(a:object={})=>h.tool(lead,'task_open',{repo,role:'design',title:'Time the join',instructions:'Measure it.',why:'the loop',...a});
 const round=(a:object={})=>({key:'join-time',round:0,kind:'hypothesis',pin:commit,max_trials:1,...a});
 const counts=()=>({tasks:h.db.count('task',{}),placements:h.db.count('task_placement',{}),placed:h.db.count('event',{type:'task.placed'}),rounds:h.db.count('event',{type:'loop.registered'})});
 return {h,gh,head,commit,lead,ready,open,round,counts};
}

test('task_open with pin, exclusive and loop: refused placement leaves nothing; both pins and exclusivity hold; a retry replays one round',async()=>{
 const w=await world(),{h}=w;
 try{
  const alicePair=h.pairNode({login:'alice',id:7}),bobPair=h.pairNode({login:'bob',id:8}),neverPair=h.pairNode({login:'carol',id:9});
  const bob=await w.ready(bobPair);
  const none={tasks:0,placements:0,placed:0,rounds:0};

  // Refused placement, each with a valid round: no task, no placement, no round registered.
  await expect(w.open({pin:'nope',exclusive:true,loop:w.round()})).rejects.toThrow('No node nope is registered');
  expect(w.counts()).toEqual(none);
  await expect(w.open({pin:neverPair.pin,exclusive:true,loop:w.round()})).rejects.toThrow('is registered');
  expect(w.counts()).toEqual(none);
  await expect(w.open({pin:'',loop:w.round()})).rejects.toThrow('pin is');
  await expect(w.open({pin:bobPair.pin,exclusive:'yes',loop:w.round()})).rejects.toThrow('exclusive is');
  expect(w.counts()).toEqual(none);
  await expect(h.tool(w.lead,'loop_get',{key:'join-time'})).rejects.toThrow();

  // bob runs another task first, so the exclusive round must wait for him to be idle.
  const other=await w.open({title:'Other reading'});
  const x=await bob.next('task.assign');
  expect(x.task).toBe(other.task);

  // The same round, now with a valid placement: round 0 still (nothing was left by the refusals).
  const made=await w.open({pin:bobPair.pin,exclusive:true,loop:w.round()});
  expect(made).toMatchObject({ref:w.commit,loop:{key:'join-time',round:0,replayed:false}});
  expect(w.counts()).toEqual({tasks:2,placements:1,placed:1,rounds:1});
  expect(h.db.get<any>('task',{id:Number(made.task)})).toMatchObject({ref:w.commit,state:'open'});
  expect(h.db.get<any>('task_placement',{task:Number(made.task)})).toMatchObject({pin:bobPair.pin,exclusive:1});
  expect(await h.tool(w.lead,'task_get',{id:made.task,journal:false})).toMatchObject({placement:{pin:bobPair.pin,exclusive:true}});

  // Node pin: alice, free and otherwise eligible, never takes it. Exclusive: bob, with a slot free, does not while busy.
  const alice=await w.ready(alicePair);
  expect(await quiet(alice)).toEqual([]);
  expect(await quiet(bob,0)).toEqual([]);

  // Idempotent retry, only with matching placement: the same task, the same placement, one round.
  expect(await w.open({pin:bobPair.pin,exclusive:true,loop:w.round()})).toEqual({task:made.task,replayed:true,loop:expect.objectContaining({replayed:true})});
  await expect(w.open({pin:alicePair.pin,exclusive:true,loop:w.round()})).rejects.toThrow('different placement');
  await expect(w.open({pin:bobPair.pin,loop:w.round()})).rejects.toThrow('different placement');
  expect(w.counts()).toEqual({tasks:2,placements:1,placed:1,rounds:1});
  expect(h.db.get<any>('task_placement',{task:Number(made.task)})).toMatchObject({pin:bobPair.pin,exclusive:1});

  // bob idle: he takes it, at the loop's commit; then, alone on it, he is given nothing else while alice is.
  await bob.request('task.done',{task:x.task,attempt:x.attempt,output:'Read.',patch:''});
  const y=await bob.next('task.assign');
  expect(y.task).toBe(made.task);
  expect(h.db.find<any>('attempt',{task:Number(made.task)}).map((a:any)=>a.node)).toEqual([bobPair.pin]);
  const later=await w.open({title:'Later reading'});
  expect((await alice.next('task.assign')).task).toBe(later.task);
  expect(await quiet(bob)).toEqual([]);
  // Still one round for it after it ran.
  expect(w.counts().rounds).toBe(1);
  expect(h.db.find<{data:string}>('event',{type:'loop.registered'},{cols:['data']}).map(e=>JSON.parse(e.data).task)).toEqual([Number(made.task)]);
 }finally{await w.h.stop()}
},30000);
