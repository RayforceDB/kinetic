import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// Recovering an interrupted review of a draft revision (HUB.md, Recovering an interrupted draft review, #413): when
// every node is lost mid-review, the task waits, the draft's gate stays pending, and the normal node path resumes it:
// the next node's task.assign carries the earlier attempts' journal, the latest checkpoint and the same revision,
// exactly one attempt is open, and a lost attempt's late result is refused. Nothing here is a new API: the operator
// holds the writer's node (node_hold) so that an independent paired node takes the review.

const repo='octo/project',user={id:42,login:'maintainer'};
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');
const checkpoint=diff('test/a.test.ts','// none','test(\'empty\',()=>{});');
const step={type:'assistant',text:'Read src/a.ts: the bound is fixed.'};
// Long enough for the bus to have handed out whatever it would; only for asserting that nothing more arrives.
const settle=()=>Bun.sleep(80);
// Waits for a condition instead of a fixed delay, so a slow machine does not change the outcome.
async function until<T>(f:()=>T|undefined|false,what:string,ms=5000){
 for(const end=Date.now()+ms;;await Bun.sleep(10)){const v=f();if(v)return v;if(Date.now()>end)throw new Error(`Timed out waiting for ${what}`)}
}
type Paired=ReturnType<StartedHub['pairNode']>;

async function world(gh=fakeGitHub(),db?:StartedHub['db']){
 if(!db){
  gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
  gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
  for(const number of [8,9,10])gh.items.get(repo)!.push({number,title:`Other bug ${number}`,labels:[],user});
 }
 const h=await startHub({fake:gh,operators:['boss'],...db?{db}:{}});
 h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
 await h.hub.start();
 return {gh,h};
}
const up=async(h:StartedHub,n:Paired)=>{const c=await h.connect(n);await c.request('ready',{agents:1,projects:'all',drafts:true});return c};
const openAttempts=(h:StartedHub,task:string)=>h.db.find<{n:number,node:string}>('attempt',{task:Number(task),outcome:null},{cols:['n','node']});

// alice's node writes revision 1; the rule opens its review, which goes to bob's node (not the writer's); bob's
// agent journals and checkpoints. The caller then loses both nodes, or the hub.
async function interrupted(h:StartedHub){
 await give(h,repo,6,'fix');
 const A=h.pairNode({login:'alice',id:7}),B=h.pairNode({login:'bob',id:8}),C=h.pairNode({login:'carol',id:9});
 const a=await up(h,A);
 const fix=await a.next('task.assign');
 const b=await up(h,B);
 await a.request('task.done',{task:fix.task,attempt:fix.attempt,output:'Fixed the bound.',patch:rev1});
 await h.hub.publish.idle();await settle();
 const review=await b.next('task.assign');
 expect(review).toMatchObject({role:{name:'review'},attempt:1,draft:{revision:1,patch:rev1}});
 expect(a.seen('task.assign')).toEqual([]);
 await b.request('task.journal',{task:review.task,attempt:review.attempt,n:0,entries:[step]});
 await b.request('task.checkpoint',{task:review.task,attempt:review.attempt,n:0,patch:checkpoint});
 return {A,B,C,a,b,review};
}

test('after every node is lost mid-review the gate stays pending; with the writer\'s node held, one independent node resumes it with journal, checkpoint and revision, and the lost attempt cannot complete',async()=>{
 const {h}=await world();
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 try{
  const {A,B,C,a,b,review}=await interrupted(h);
  await a.close();await b.close();
  await until(()=>openAttempts(h,review.task).length===0,'the lost attempt to end');
  // No node online: the review waits and the draft is not ready. Nothing approves it in the meantime.
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('open');
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({revision:1,ready:false,verdicts:[],
   blockers:[{kind:'running',detail:`review (task ${review.task}) queued at revision 1`}]});
  expect(h.hub.capacity.report().queue).toMatchObject({open:1,takeable:0});
  // The writer's node is held while it is offline, so that its return cannot take the review.
  await h.tool(lead,'node_hold',{pin:A.pin,hold:true});
  // The writer's node, the lost reviewer and a third node come back at once.
  const [a2,b2,c2]=await Promise.all([up(h,A),up(h,B),up(h,C)]);
  // Wait for the reassignment itself, then give the bus time for any second, wrong one.
  await until(()=>openAttempts(h,review.task).length>0,'the review to be reassigned');
  await until(()=>b2.seen('task.assign').length+c2.seen('task.assign').length>0,'the task.assign to arrive');
  await settle();
  // Exactly one attempt is open, on a node other than the writer's.
  const open=openAttempts(h,review.task);
  expect(open).toHaveLength(1);
  expect(open[0]!.n).toBe(2);
  expect([B.pin,C.pin]).toContain(open[0]!.node);
  expect(a2.seen('task.assign')).toEqual([]);
  const resumed=[...b2.seen('task.assign'),...c2.seen('task.assign')];
  expect(resumed).toHaveLength(1);
  // It carries the earlier attempt's journal, its latest checkpoint, and the same revision and revision patch.
  expect(resumed[0]).toMatchObject({task:review.task,attempt:2,role:{name:'review'},patch:checkpoint,draft:{revision:1,patch:rev1}});
  expect(resumed[0].journal).toContainEqual(step);
  // The lost attempt's late result is refused, whoever holds the task now. It is sent only after attempt 2 has
  // started: before any reassignment a late result is still taken (HUB.md), so the order is fixed here, not raced.
  await expect(b2.request('task.done',{task:review.task,attempt:review.attempt,output:'Sound.\nRAN: bun test, 3 pass\nVERDICT: approve',patch:''})).rejects.toThrow('The attempt has ended');
  expect((await h.tool(lead,'draft_status',{repo,number:6})).verdicts).toEqual([]);
  // The resumed attempt completes through the usual gate.
  const holder=open[0]!.node===B.pin?b2:c2,by=holder===b2?'bob':'carol';
  await holder.request('task.done',{task:review.task,attempt:2,output:'Sound.\nRAN: bun test, 3 pass\nVERDICT: approve',patch:''});
  await h.hub.publish.idle();await settle();
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({revision:1,ready:true,revisions:[{n:1,by:['alice']}],
   verdicts:[{role:'review',task:review.task,verdict:'approve',current:true,by}]});
  await h.tool(lead,'node_hold',{pin:A.pin,hold:false});
 }finally{await h.stop()}
});

test('without a hold, the writer\'s node that returns alone takes the review: machine preference is a fallback, and draft_status names the writer for a maintainer to compare',async()=>{
 const {h}=await world();
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 try{
  const {A,a,b,review}=await interrupted(h);
  await a.close();await b.close();
  await until(()=>openAttempts(h,review.task).length===0,'the lost attempt to end');
  const a2=await up(h,A);
  // No other node online may take it, so the writer's own node does (HUB.md, Independence and evidence).
  expect(await a2.next('task.assign')).toMatchObject({task:review.task,attempt:2,draft:{revision:1}});
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:false,revisions:[{n:1,by:['alice']}],
   running:[{role:'review',task:review.task,state:'running',revision:1}]});
 }finally{await h.stop()}
});

test('a hub restart during an interrupted review reopens it for the next eligible node with its journal, checkpoint and revision',async()=>{
 const first=await world();
 let A:Paired,B:Paired,C:Paired,review:any;
 try{({A,B,C,review}=await interrupted(first.h))}finally{await first.h.hub.stop()}
 // A new hub process on the same database: no node is connected, and the attempt the hub held has ended.
 const {h}=await world(first.gh,first.h.db);
 const lead=createToken(h.db,'morsel2',Date.now(),'brain');
 try{
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('open');
  expect(openAttempts(h,review.task)).toEqual([]);
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({revision:1,ready:false,verdicts:[]});
  await h.tool(lead,'node_hold',{pin:A!.pin,hold:true});
  const c=await up(h,C!);
  const next=await c.next('task.assign');
  expect(next).toMatchObject({task:review.task,attempt:2,patch:checkpoint,draft:{revision:1,patch:rev1}});
  expect(next.journal).toContainEqual(step);
  const b=await up(h,B!);
  await expect(b.request('task.done',{task:review.task,attempt:1,output:'Sound.\nRAN: bun test\nVERDICT: approve',patch:''})).rejects.toThrow('The attempt has ended');
  expect(openAttempts(h,review.task)).toEqual([{n:2,node:C!.pin}]);
 }finally{await h.stop()}
});

test('a newer revision supersedes an interrupted review: its resumed attempt is cancelled and cannot complete, and a fresh review of the new revision, without the stale journal, goes to an independent node',async()=>{
 const {h}=await world();
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 try{
  const {A,C,a,b,review}=await interrupted(h);
  await a.close();await b.close();
  await until(()=>openAttempts(h,review.task).length===0,'the lost attempt to end');
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Cover the empty case too.'});
  // carol's node resumes the review at revision 1; alice's node continues the draft.
  const c=await up(h,C);
  expect(await c.next('task.assign')).toMatchObject({task:review.task,attempt:2,draft:{revision:1}});
  const a2=await up(h,A);
  const writer=await a2.next('task.assign');
  expect(writer).toMatchObject({role:{name:'fix'},draft:{revision:1}});
  await a2.request('task.done',{task:writer.task,attempt:writer.attempt,output:'Covered the empty case.',patch:rev2});
  await h.hub.publish.idle();
  // The revision-1 review is cancelled as superseded, and its result is refused.
  await until(()=>c.seen('task.cancel').length>0,'the superseded review to be cancelled');
  expect(c.seen('task.cancel')).toContainEqual({task:review.task,attempt:2,reason:'superseded'});
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('superseded');
  await expect(c.request('task.done',{task:review.task,attempt:2,output:'Sound.\nRAN: bun test\nVERDICT: approve',patch:''})).rejects.toThrow('The attempt has ended');
  // The review of revision 2 goes to carol's node, not the writer's, with revision 2's patch.
  await until(()=>c.seen('task.assign').some(x=>x.task!==review.task),'the review of revision 2');
  const fresh=c.seen('task.assign').find(x=>x.task!==review.task);
  expect(fresh).toMatchObject({role:{name:'review'},attempt:1,draft:{revision:2,patch:rev2}});
  // A fresh review, not a transfer: it inherits neither the stale review's journal nor its checkpoint. That journal
  // stays with the superseded task, where the lead and operators read it (task_get).
  expect(fresh.journal??[]).not.toContainEqual(step);
  expect(fresh.patch??'').not.toContain('test/a.test.ts');
  expect(JSON.stringify((await h.tool(lead,'task_get',{id:review.task})).journal)).toContain(step.text);
  expect(a2.seen('task.assign').filter(x=>x.role?.name==='review')).toEqual([]);
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({revision:2,ready:false,verdicts:[]});
  // carol's node is lost too, and alice's held: capacity notes the interrupted review of revision 2 once, and the
  // stale one not at all.
  await h.tool(lead,'node_hold',{pin:A.pin,hold:true});
  await c.close();
  await until(()=>openAttempts(h,fresh.task).length===0,'the fresh review\'s attempt to end');
  const notes=h.hub.capacity.report().queue.notes as string[];
  expect(notes.filter(x=>x.includes(`(task ${review.task})`))).toEqual([]);
  expect(notes.filter(x=>x.includes(`(task ${fresh.task})`))).toEqual([`review of ${repo}#6 (task ${fresh.task}) at revision 2, interrupted, waits: no node online and not held may take it`]);
 }finally{await h.stop()}
});

// capacity's note for an interrupted review of the current revision (HUB.md, Recovering an interrupted draft review): it
// tells apart no node online, nodes only of the writers' account or of none, and a busy node of another account. Reporting
// only: who is given the review is unchanged.
test('capacity says why an interrupted review waits: no node online, only the writer\'s account or none, a busy node of another account; one note each time, through disconnect and reconnect',async()=>{
 const {h}=await world();
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 try{
  const {A,B,a,b,review}=await interrupted(h);
  const what=`review of ${repo}#6 (task ${review.task}) at revision 1, interrupted,`;
  const mine=()=>h.hub.capacity.report().queue.notes.filter((x:string)=>x.includes(`(task ${review.task})`));
  // While its attempt runs there is nothing to say.
  expect(mine()).toEqual([]);
  await a.close();await b.close();
  await until(()=>openAttempts(h,review.task).length===0,'the lost attempt to end');
  expect(mine()).toEqual([`${what} waits: no node online and not held may take it`]);
  // Asked again, and through the lead's tool, the same single note.
  expect((await h.tool(lead,'capacity',{})).queue.notes.filter((x:string)=>x.includes(`(task ${review.task})`))).toEqual(mine());
  // Three other tasks go first, so the nodes that come back are busy.
  const others=[];
  for(const n of [8,9,10]){await give(h,repo,n,'fix');const t=h.hub.coord.liveTasks(repo,n).find(t=>t.role==='fix')!;await h.tool(lead,'task_prioritize',{id:t.id,priority:10});others.push(t.id)}
  // The writer's own node is held; held nodes count as none.
  await h.tool(lead,'node_hold',{pin:A.pin,hold:true});
  await up(h,A);
  expect(mine()).toEqual([`${what} waits: no node online and not held may take it`]);
  // The writer's account on a second machine, and a node paired without an account: both busy with other work.
  const A2=h.pairNode({login:'alice',id:7}),N=h.pairNode({login:null,id:null});
  const a2=await up(h,A2);
  expect(others).toContain(Number((await a2.next('task.assign')).task));
  const n=await up(h,N);
  expect(others).toContain(Number((await n.next('task.assign')).task));
  expect(mine()).toEqual([`${what} has no node of an account other than its writers' online, only of theirs or without an account; the hub does not compare accounts and gives it to one of those once it is free`]);
  // The lost reviewer's account comes back, busy too.
  const b2=await up(h,B);
  const busy=await b2.next('task.assign');
  expect(others).toContain(Number(busy.task));
  expect(mine()).toEqual([`${what} waits for a busy node of an account other than its writers'`]);
  expect(openAttempts(h,review.task)).toEqual([]);
  // bob's node frees up and resumes the review, same task and revision, with the journal: the note goes.
  await b2.request('task.done',{task:busy.task,attempt:busy.attempt,output:'Nothing to change.',patch:''});
  await until(()=>openAttempts(h,review.task).length>0,'the review to be reassigned');
  await settle();
  expect(openAttempts(h,review.task)).toEqual([{n:2,node:B.pin}]);
  const resumed=b2.seen('task.assign').filter(x=>x.task===review.task);
  expect(resumed).toHaveLength(1);
  expect(resumed[0]).toMatchObject({task:review.task,attempt:2,role:{name:'review'},patch:checkpoint,draft:{revision:1,patch:rev1}});
  expect(resumed[0].journal).toContainEqual(step);
  expect(mine()).toEqual([]);
  // Lost again: the same single note is back, and no other.
  await b2.close();
  await until(()=>openAttempts(h,review.task).length===0,'the second attempt to end');
  expect(mine()).toEqual([`${what} has no node of an account other than its writers' online, only of theirs or without an account; the hub does not compare accounts and gives it to one of those once it is free`]);
  expect(h.hub.coord.task(Number(review.task))).toMatchObject({state:'open',draft_rev:1});
 }finally{await h.stop()}
});

// The same note for a review that never started (criterion 6 of #413): the writer's node is held before it is handed out,
// then goes offline. The line has no "interrupted,"; the first other node takes the review as its attempt 1.
test('capacity notes a draft review that never started while no node online may take it, and drops the note once one does',async()=>{
 const {h}=await world();
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 try{
  await give(h,repo,6,'fix');
  const A=h.pairNode({login:'alice',id:7}),B=h.pairNode({login:'bob',id:8});
  const a=await up(h,A);
  const fix=await a.next('task.assign');
  await h.tool(lead,'node_hold',{pin:A.pin,hold:true});
  await a.request('task.done',{task:fix.task,attempt:fix.attempt,output:'Fixed the bound.',patch:rev1});
  await h.hub.publish.idle();await settle();
  const review=await until(()=>h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review'),'the review to open');
  const mine=()=>h.hub.capacity.report().queue.notes.filter((x:string)=>x.includes(`(task ${review.id})`));
  const note=`review of ${repo}#6 (task ${review.id}) at revision 1, waits: no node online and not held may take it`;
  expect(h.db.exists('attempt',{task:review.id})).toBe(false);
  expect(mine()).toEqual([note]);
  await a.close();
  await until(()=>h.db.find('node',{pin:A.pin,online:0}).length>0,'the writer\'s node to go offline');
  expect(h.hub.capacity.report().queue).toMatchObject({open:1,takeable:0});
  expect(mine()).toEqual([note]);
  // The writer's node reconnects, still held: the same single note, and the review is still not handed out.
  await up(h,A);
  await settle();
  expect(h.db.exists('attempt',{task:review.id})).toBe(false);
  expect(mine()).toEqual([note]);
  const b=await up(h,B);
  const assign=await b.next('task.assign');
  expect(assign).toMatchObject({task:String(review.id),attempt:1,role:{name:'review'},draft:{revision:1,patch:rev1}});
  expect(mine()).toEqual([]);
  await h.tool(lead,'node_hold',{pin:A.pin,hold:false});
 }finally{await h.stop()}
});

// A free node held back because its account's attempt was lost is explained by the count note ("wait for a busy node of
// another account"); the review's own note is not added beside it, so the task is not reported twice.
test('a review waiting only on a held-back free node gets the count note, not a second line of its own',async()=>{
 const {h}=await world();
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 try{
  const {A,C,a,b,review}=await interrupted(h);
  await a.close();await b.close();
  await until(()=>openAttempts(h,review.task).length===0,'the lost attempt to end');
  await h.tool(lead,'node_hold',{pin:A.pin,hold:true});
  // The writer's account on a second machine takes the review (no other node online).
  const A2=h.pairNode({login:'alice',id:7});
  const a2=await up(h,A2);
  const second=await a2.next('task.assign');
  expect(second).toMatchObject({task:review.task,attempt:2});
  // carol's node comes up and takes other work; then alice's attempt fails, so her free node is held back from it.
  await give(h,repo,8,'fix');
  const other=h.hub.coord.liveTasks(repo,8).find(t=>t.role==='fix')!;
  const c=await up(h,C);
  expect(Number((await c.next('task.assign')).task)).toBe(other.id);
  await a2.request('task.fail',{task:second.task,attempt:second.attempt,reason:'crashed'});
  await settle();
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('open');
  expect(openAttempts(h,review.task)).toEqual([]);
  const notes=h.hub.capacity.report().queue.notes as string[];
  expect(notes).toContain('1 open task waits for a busy node of another account: the accounts with free agents failed it or handed it back');
  expect(notes.filter(x=>x.includes(`(task ${review.task})`))).toEqual([]);
 }finally{await h.stop()}
});
