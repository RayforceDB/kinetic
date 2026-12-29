import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// A node for one interrupted review (HUB.md, A node for one interrupted review; #413). A node whose ready says recover
// {task, role, base, revision, digest} is bound to that review for good: the pump gives it that task by the normal path
// (journal, checkpoint and revision of the earlier attempts) and nothing else, before, during or after, and only while the
// task is that interrupted review of the draft's current revision and the node's GitHub account is verified and none of
// the writers'. Otherwise it waits, capacity says why, and the task stays the queue's.

const repo='octo/project',user={id:42,login:'maintainer'};
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');
const checkpoint=diff('test/a.test.ts','// none','test(\'empty\',()=>{});');
const step={type:'assistant',text:'Read src/a.ts: the bound is fixed.'};
const approve='Sound.\nRAN: bun test, 3 pass\nVERDICT: approve';
const settle=()=>Bun.sleep(80);
async function until<T>(f:()=>T|undefined|false,what:string,ms=5000){
 for(const end=Date.now()+ms;;await Bun.sleep(10)){const v=f();if(v)return v;if(Date.now()>end)throw new Error(`Timed out waiting for ${what}`)}
}
type Paired=ReturnType<StartedHub['pairNode']>;
type Recover={task:string,role:string,base:string,revision:number,digest:string};

async function world(gh=fakeGitHub(),db?:StartedHub['db']){
 if(!db){
  gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
  gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
  for(const number of [8,9,10])gh.items.get(repo)!.push({number,title:`Other bug ${number}`,labels:[],user});
 }
 const h=await startHub({fake:gh,operators:['boss'],...db?{db}:{}});
 h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
 await h.hub.start();
 return {gh,h,lead:createToken(h.db,`morsel${Math.random()}`,Date.now(),'brain')};
}
const up=async(h:StartedHub,n:Paired,recover?:Recover,name?:string)=>{const c=await h.connect(n);await c.request('ready',{agents:1,projects:'all',drafts:true,...name?{name}:{},...recover?{recover}:{}});return c};
const openAttempts=(h:StartedHub,task:string|number)=>h.db.find<{n:number,node:string}>('attempt',{task:Number(task),outcome:null},{cols:['n','node']});
const notesOf=(h:StartedHub)=>h.hub.capacity.report().queue.notes as string[];

// alice's node writes revision 1; bob's node reviews it, journals and checkpoints; then both are lost: no node online.
async function interrupted(h:StartedHub){
 await give(h,repo,6,'fix');
 const A=h.pairNode({login:'alice',id:7}),B=h.pairNode({login:'bob',id:8}),C=h.pairNode({login:'carol',id:9,name:'temp'});
 const a=await up(h,A);
 const fix=await a.next('task.assign');
 const b=await up(h,B);
 await a.request('task.done',{task:fix.task,attempt:fix.attempt,output:'Fixed the bound.',patch:rev1});
 await h.hub.publish.idle();await settle();
 const review=await b.next('task.assign');
 expect(review).toMatchObject({role:{name:'review'},attempt:1,draft:{revision:1,patch:rev1}});
 await b.request('task.journal',{task:review.task,attempt:review.attempt,n:0,entries:[step]});
 await b.request('task.checkpoint',{task:review.task,attempt:review.attempt,n:0,patch:checkpoint});
 await a.close();await b.close();
 await until(()=>openAttempts(h,review.task).length===0,'the lost attempt to end');
 return {A,B,C,review};
}
// What an operator reads to bind a node: the task and its ref (task_get), the current revision and its digest (draft_status).
async function bindingFor(h:StartedHub,lead:string,task:string):Promise<Recover>{
 const t=await h.tool(lead,'task_get',{id:task,journal:false}),s=await h.tool(lead,'draft_status',{repo,number:6});
 const rev=s.revisions.at(-1);
 expect(rev.digest).toMatch(/^[0-9a-f]{64}$/);
 return {task,role:t.role??'review',base:t.ref,revision:rev.n,digest:rev.digest};
}
// Three higher-priority fix tasks, open.
async function competing(h:StartedHub,lead:string){
 const ids:number[]=[];
 for(const n of [8,9,10]){await give(h,repo,n,'fix');const t=h.hub.coord.liveTasks(repo,n).find(t=>t.role==='fix')!;await h.tool(lead,'task_prioritize',{id:t.id,priority:10});ids.push(t.id)}
 return ids;
}

test('a bound node takes the interrupted review before higher-priority work, with journal, checkpoint and revision; its approve counts; it takes nothing else, also after it is done',async()=>{
 const {h,lead}=await world();
 try{
  const {C,review}=await interrupted(h);
  const others=await competing(h,lead);
  const bind=await bindingFor(h,lead,review.task);
  expect(bind.base).toBe(h.hub.coord.task(Number(review.task))!.ref);
  const c=await up(h,C,bind,'temp');
  const got=await c.next('task.assign');
  // The same task, role, attempt after the lost one, revision and revision patch, the earlier journal and checkpoint.
  expect(got).toMatchObject({task:review.task,attempt:2,role:{name:'review'},patch:checkpoint,draft:{revision:1,patch:rev1}});
  expect(got.journal).toContainEqual(step);
  await settle();
  expect(c.seen('task.assign')).toEqual([]);
  for(const id of others)expect(h.hub.coord.task(id)!.state).toBe('open');
  expect(openAttempts(h,review.task)).toEqual([{n:2,node:C.pin}]);
  // Its result goes through the usual gate: approve with evidence counts, by carol.
  await c.request('task.done',{task:review.task,attempt:2,output:approve,patch:''});
  await h.hub.publish.idle();await settle();
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({revision:1,ready:true,revisions:[{n:1,by:['alice']}],
   verdicts:[{role:'review',task:review.task,verdict:'approve',current:true,by:'carol'}]});
  // Free again, and three tasks open: it takes none of them, now or after it comes back, and is not counted free.
  await settle();
  expect(c.seen('task.assign')).toEqual([]);
  await c.close();
  const c2=await up(h,C,undefined,'temp');
  await settle();
  expect(c2.seen('task.assign')).toEqual([]);
  for(const id of others)expect(h.hub.coord.task(id)!.state).toBe('open');
  const report=h.hub.capacity.report();
  expect(report.queue.takeable).toBe(0);
  expect(report.queue.notes).toContain(`node temp is bound to review task ${review.task} at revision 1 and takes no other work; it does not take it: task ${review.task} is done`);
  // An ordinary node takes the other work as before.
  const D=h.pairNode({login:'dave',id:10});
  const d=await up(h,D);
  expect(others).toContain(Number((await d.next('task.assign')).task));
 }finally{await h.stop()}
});

test('the lost reviewer and the bound node reconnect at once: exactly one attempt is open, and the lost attempt cannot complete',async()=>{
 const {h,lead}=await world();
 try{
  const {B,C,review}=await interrupted(h);
  const bind=await bindingFor(h,lead,review.task);
  const [b2,c2]=await Promise.all([up(h,B),up(h,C,bind)]);
  await until(()=>openAttempts(h,review.task).length>0,'the review to be reassigned');
  await settle();
  const open=openAttempts(h,review.task);
  expect(open).toHaveLength(1);
  expect(open[0]!.n).toBe(2);
  expect(b2.seen('task.assign').length+c2.seen('task.assign').length).toBe(1);
  await expect(b2.request('task.done',{task:review.task,attempt:1,output:approve,patch:''})).rejects.toThrow('The attempt has ended');
  // The bound node never gets anything but its review: had bob's node won, carol's has nothing.
  for(const x of c2.seen('task.assign'))expect(x.task).toBe(review.task);
  expect((await h.tool(lead,'draft_status',{repo,number:6})).verdicts).toEqual([]);
 }finally{await h.stop()}
});

test('a binding survives a hub restart; the bound node resumes the review after it, and a ready without recover does not free the node',async()=>{
 const first=await world();
 let C:Paired,review:any,bind:Recover;
 try{
  ({C,review}=await interrupted(first.h));
  bind=await bindingFor(first.h,first.lead,review.task);
  // Bound before the restart, while the review has nowhere to go: it takes it at once.
  const c=await up(first.h,C,bind);
  expect(await c.next('task.assign')).toMatchObject({task:review.task,attempt:2});
  await c.request('task.journal',{task:review.task,attempt:2,n:0,entries:[{type:'assistant',text:'Second look.'}]});
 }finally{await first.h.hub.stop()}
 const {h,lead}=await world(first.gh,first.h.db);
 try{
  // The restart ended attempt 2 as lost; the review is open with both attempts' journal.
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('open');
  const others=await competing(h,lead);
  // The node comes back without recover in its ready: still bound, so it takes its review and nothing else.
  const c=await up(h,C!);
  const got=await c.next('task.assign');
  expect(got).toMatchObject({task:review.task,attempt:3,patch:checkpoint,draft:{revision:1,patch:rev1}});
  expect(got.journal).toContainEqual(step);
  expect(got.journal).toContainEqual({type:'assistant',text:'Second look.'});
  await settle();
  expect(c.seen('task.assign')).toEqual([]);
  for(const id of others)expect(h.hub.coord.task(id)!.state).toBe('open');
 }finally{await h.stop()}
});

test('abandonment: a bound node lost or handing back its review returns the task to normal recovery with its journal',async()=>{
 const {h,lead}=await world();
 try{
  const {A,B,C,review}=await interrupted(h);
  const bind=await bindingFor(h,lead,review.task);
  const c=await up(h,C,bind);
  expect(await c.next('task.assign')).toMatchObject({task:review.task,attempt:2});
  await c.request('task.journal',{task:review.task,attempt:2,n:0,entries:[{type:'assistant',text:'Bound look.'}]});
  // It hands the review back: open again, its slot free, and still it takes nothing else.
  await c.request('task.yield',{task:review.task,attempt:2,reason:'stopped'});
  await settle();
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('open');
  expect(c.seen('task.assign')).toEqual([]);
  // Gone for good: the normal path resumes the review on another node (the writer's held), with every journal entry.
  await c.close();
  await h.tool(lead,'node_hold',{pin:A.pin,hold:true});
  const b=await up(h,B);
  const got=await until(()=>b.seen('task.assign').find(x=>x.task===review.task),'the normal node to resume the review');
  expect(got).toMatchObject({role:{name:'review'},draft:{revision:1,patch:rev1}});
  expect(got.journal).toContainEqual(step);
  expect(got.journal).toContainEqual({type:'assistant',text:'Bound look.'});
  expect(openAttempts(h,review.task)).toEqual([{n:got.attempt,node:B.pin}]);
  await b.request('task.done',{task:review.task,attempt:got.attempt,output:approve,patch:''});
  await h.hub.publish.idle();await settle();
  expect((await h.tool(lead,'draft_status',{repo,number:6})).verdicts).toMatchObject([{verdict:'approve',current:true,by:'bob'}]);
 }finally{await h.stop()}
});

test('a stale revision, or another digest, role or base, refuses the binding: the node takes nothing, and the review is the queue\'s',async()=>{
 const {h,lead}=await world();
 try{
  const {C,review}=await interrupted(h);
  const bind=await bindingFor(h,lead,review.task);
  const others=await competing(h,lead);
  const cases:[Partial<Recover>,string][]=[
   [{revision:2},`task ${review.task} reviews revision 1, not 2`],
   [{digest:'0'.repeat(64)},`the patch of revision 1 does not have digest ${'0'.repeat(64)}`],
   [{role:'security'},`task ${review.task} is review, not security`],
   [{base:'0'.repeat(40)},`task ${review.task} starts from ${bind.base}, not ${'0'.repeat(40)}`],
  ];
  for(const [wrong,why] of cases){
   const N=h.pairNode({login:'erin',id:11,name:'wrong'});
   const n=await up(h,N,{...bind,...wrong},'wrong');
   await settle();
   expect(n.seen('task.assign')).toEqual([]);
   expect(notesOf(h)).toContain(`node wrong is bound to ${wrong.role??'review'} task ${review.task} at revision ${wrong.revision??1} and takes no other work; it does not take it: ${why}`);
   await n.close();
  }
  for(const id of others)expect(h.hub.coord.task(id)!.state).toBe('open');
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('open');
  // A newer revision supersedes the review: the right binding for revision 1 is stale now too.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Cover the empty case too.'});
  await h.tool(lead,'task_prioritize',{id:h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!.id,priority:20});
  const A2=h.pairNode({login:'alice',id:7});
  const a2=await up(h,A2);
  const writer=await until(()=>a2.seen('task.assign').find(x=>x.role?.name==='fix'&&Number(x.number)===6),'the writer');
  await a2.request('task.done',{task:writer.task,attempt:writer.attempt,output:'Covered the empty case.',patch:rev2});
  await h.hub.publish.idle();await settle();
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('superseded');
  const c=await up(h,C,bind,'temp');
  await settle();
  expect(c.seen('task.assign')).toEqual([]);
  expect(notesOf(h)).toContain(`node temp is bound to review task ${review.task} at revision 1 and takes no other work; it does not take it: task ${review.task} is superseded`);
 }finally{await h.stop()}
});

test('identity: a node without a GitHub account, or of a writer\'s account, is refused; so is any node when a writer has no account',async()=>{
 const {h,lead}=await world();
 try{
  const {review}=await interrupted(h);
  const bind=await bindingFor(h,lead,review.task);
  // Paired by an operator, without GitHub: who runs it cannot be verified.
  const N=h.pairNode({login:null,id:null,name:'anon'});
  const n=await up(h,N,bind,'anon');
  // The writer's account on a second machine.
  const A2=h.pairNode({login:'alice',id:7,name:'alice2'});
  const a2=await up(h,A2,bind,'alice2');
  await settle();
  expect(n.seen('task.assign')).toEqual([]);
  expect(a2.seen('task.assign')).toEqual([]);
  const notes=notesOf(h);
  expect(notes).toContain(`node anon is bound to review task ${review.task} at revision 1 and takes no other work; it does not take it: the node was not paired with a GitHub account, so who runs it cannot be verified`);
  expect(notes).toContain(`node alice2 is bound to review task ${review.task} at revision 1 and takes no other work; it does not take it: the node's account wrote the draft`);
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('open');
  expect((await h.tool(lead,'draft_status',{repo,number:6})).ready).toBe(false);
 }finally{await h.stop()}
 // A draft written on a node without an account: no bound node can be shown to be another.
 const w=await world();
 try{
  await give(w.h,repo,6,'fix');
  const W=w.h.pairNode({login:null,id:null}),B=w.h.pairNode({login:'bob',id:8}),C=w.h.pairNode({login:'carol',id:9,name:'temp'});
  const wn=await up(w.h,W);
  const fix=await wn.next('task.assign');
  const b=await up(w.h,B);
  await wn.request('task.done',{task:fix.task,attempt:fix.attempt,output:'Fixed.',patch:rev1});
  await w.h.hub.publish.idle();await settle();
  const review=await b.next('task.assign');
  await b.request('task.journal',{task:review.task,attempt:review.attempt,n:0,entries:[step]});
  await wn.close();await b.close();
  await until(()=>openAttempts(w.h,review.task).length===0,'the lost attempt to end');
  const c=await up(w.h,C,await bindingFor(w.h,w.lead,review.task),'temp');
  await settle();
  expect(c.seen('task.assign')).toEqual([]);
  expect(notesOf(w.h)).toContain(`node temp is bound to review task ${review.task} at revision 1 and takes no other work; it does not take it: a writer of the draft has no GitHub account, so the node cannot be shown to be another`);
 }finally{await w.h.stop()}
});

test('a review that was never interrupted is refused, and the first binding of a key is kept',async()=>{
 const {h,lead}=await world();
 try{
  await give(h,repo,6,'fix');
  const A=h.pairNode({login:'alice',id:7}),C=h.pairNode({login:'carol',id:9,name:'temp'});
  const a=await up(h,A);
  const fix=await a.next('task.assign');
  await h.tool(lead,'node_hold',{pin:A.pin,hold:true});
  await a.request('task.done',{task:fix.task,attempt:fix.attempt,output:'Fixed.',patch:rev1});
  await h.hub.publish.idle();await settle();
  const review=await until(()=>h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review'),'the review to open');
  const bind=await bindingFor(h,lead,String(review.id));
  const c=await up(h,C,bind,'temp');
  await settle();
  expect(c.seen('task.assign')).toEqual([]);
  expect(notesOf(h)).toContain(`node temp is bound to review task ${review.id} at revision 1 and takes no other work; it does not take it: task ${review.id} was not interrupted: none of its attempts was lost`);
  // A later ready naming another task changes nothing: the first binding stands.
  await c.request('ready',{agents:1,projects:'all',drafts:true,recover:{...bind,task:String(fix.task)}});
  expect(h.db.get<{task:number}>('recovery_node',{pin:C.pin})!.task).toBe(review.id);
  // A malformed binding is refused at ready.
  await expect(c.request('ready',{agents:1,projects:'all',recover:{...bind,digest:'xyz'}})).rejects.toThrow();
 }finally{await h.stop()}
});

const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));

test('a writer\'s account never approves through a binding: should a bound node\'s attempt be of a writer\'s account at task.done, its approve counts as comment, with a hub note, and the gate stays pending',async()=>{
 const {h,lead}=await world();
 try{
  const {C,review}=await interrupted(h);
  const c=await up(h,C,await bindingFor(h,lead,review.task),'temp');
  expect(await c.next('task.assign')).toMatchObject({task:review.task,attempt:2});
  // What the assignment checked no longer holds: the attempt is alice's account's (as if carol's identity were hers).
  h.db.update('attempt',{task:Number(review.task),n:2},{account:7,login:'alice'});
  await c.request('task.done',{task:review.task,attempt:2,output:approve,patch:''});
  await h.hub.publish.idle();await settle();
  expect(h.hub.coord.task(Number(review.task))!.verdict).toBe('comment');
  expect(events(h,'task.done').at(-1)).toMatchObject({subject:review.task,verdict:'comment',writer:true});
  expect(events(h,'room.message').some(e=>e.subject===`#${repo}/6`&&e.task===Number(review.task)&&/bound to this interrupted review counts as comment/.test(e.text))).toBe(true);
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.ready).toBe(false);
  expect(s.verdicts).toMatchObject([{verdict:'comment',current:true}]);
 }finally{await h.stop()}
});

test('another node of an account that gave the review up is refused too; forgetting a bound node removes its binding',async()=>{
 const {h,lead}=await world();
 try{
  const {review}=await interrupted(h);
  const bind=await bindingFor(h,lead,review.task);
  const others=await competing(h,lead);
  const D1=h.pairNode({login:'dave',id:10,name:'dave1'}),D2=h.pairNode({login:'dave',id:10,name:'dave2'});
  const d1=await up(h,D1,bind,'dave1');
  expect(await d1.next('task.assign')).toMatchObject({task:review.task,attempt:2});
  await d1.request('task.fail',{task:review.task,attempt:2,reason:'cannot run the checks'});
  await settle();
  const d2=await up(h,D2,bind,'dave2');
  await settle();
  expect(d2.seen('task.assign')).toEqual([]);
  expect(notesOf(h)).toContain(`node dave2 is bound to review task ${review.task} at revision 1 and takes no other work; it does not take it: another node of its account gave task ${review.task} up, which is final: the queue resumes it`);
  // The owner forgets dave2 while it is offline: the binding goes, and back without recover it takes ordinary work.
  await d2.close();
  await until(()=>!h.db.get<{online:number}>('node',{pin:D2.pin})!.online,'dave2 to go offline');
  h.hub.coord.forget(D2.pin,{login:'dave'});
  expect(h.db.exists('recovery_node',{pin:D2.pin})).toBe(false);
  expect(events(h,'node.forgotten').at(-1)).toMatchObject({subject:D2.pin,unbound:{task:Number(review.task),role:'review',revision:1}});
  expect(h.db.exists('recovery_node',{pin:D1.pin})).toBe(true);
  const d3=await up(h,D2,undefined,'dave2');
  const got=await d3.next('task.assign');
  expect([...others,Number(review.task)]).toContain(Number(got.task));
 }finally{await h.stop()}
});

// C5 on the handoff: a review its bound node runs, superseded by a newer revision, ends; the next eligible node takes the
// fresh review of the new revision, and the stale journal stays with the old task. A hub restart then reopens the fresh
// review, interrupted, for the next eligible node with its own journal intact.
test('superseded while a bound node runs it, then a hub restart: each leaves the review resumable by the next eligible node with its journal intact',async()=>{
 const first=await world();
 let A:Paired,C:Paired,fresh:any,review:any;
 const D=first.h.pairNode({login:'dave',id:10,name:'dave'});
 try{
  const w=await interrupted(first.h);({A,C,review}=w);
  const lead=first.lead,h=first.h;
  const c=await up(h,C,await bindingFor(h,lead,review.task),'temp');
  expect(await c.next('task.assign')).toMatchObject({task:review.task,attempt:2});
  await c.request('task.journal',{task:review.task,attempt:2,n:0,entries:[{type:'assistant',text:'Bound look.'}]});
  // alice continues the draft: revision 2 supersedes the bound review.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Cover the empty case too.'});
  const a2=await up(h,A);
  const writer=await until(()=>a2.seen('task.assign').find(x=>x.role?.name==='fix'&&Number(x.number)===6),'the writer');
  // The writer's node is held: it finishes its work, and takes no review.
  await h.tool(lead,'node_hold',{pin:A.pin,hold:true});
  await a2.request('task.done',{task:writer.task,attempt:writer.attempt,output:'Covered the empty case.',patch:rev2});
  await h.hub.publish.idle();
  await until(()=>c.seen('task.cancel').length>0,'the superseded review to be cancelled');
  expect(c.seen('task.cancel')).toContainEqual({task:review.task,attempt:2,reason:'superseded'});
  await expect(c.request('task.done',{task:review.task,attempt:2,output:approve,patch:''})).rejects.toThrow('The attempt has ended');
  // Its journal, both attempts', stays with the superseded task.
  const old=JSON.stringify((await h.tool(lead,'task_get',{id:review.task})).journal);
  expect(old).toContain(step.text);expect(old).toContain('Bound look.');
  // The bound node takes nothing else, the writer's is held: dave's node, the next eligible one, takes the fresh review.
  const d=await up(h,D);
  fresh=await until(()=>d.seen('task.assign').find(x=>x.role?.name==='review'),'the fresh review');
  expect(fresh).toMatchObject({attempt:1,draft:{revision:2,patch:rev2}});
  expect(fresh.journal??[]).not.toContainEqual(step);
  expect(c.seen('task.assign').filter(x=>x.task!==review.task)).toEqual([]);
  await d.request('task.journal',{task:fresh.task,attempt:1,n:0,entries:[{type:'assistant',text:'Revision 2 look.'}]});
 }finally{await first.h.hub.stop()}
 // A new hub process on the same database: the fresh review's attempt ended with it, the task open with its journal.
 const {h,lead}=await world(first.gh,first.h.db);
 try{
  expect(h.hub.coord.task(Number(review.task))!.state).toBe('superseded');
  expect(h.hub.coord.task(Number(fresh.task))!.state).toBe('open');
  expect(JSON.stringify((await h.tool(lead,'task_get',{id:review.task})).journal)).toContain('Bound look.');
  // The bound node, back, still takes nothing: its review is superseded.
  const c=await up(h,C!,undefined,'temp');
  const E=h.pairNode({login:'erin',id:11});
  const e=await up(h,E);
  const got=await e.next('task.assign');
  expect(got).toMatchObject({task:fresh.task,attempt:2,draft:{revision:2,patch:rev2}});
  expect(got.journal).toContainEqual({type:'assistant',text:'Revision 2 look.'});
  await settle();
  expect(c.seen('task.assign')).toEqual([]);
  expect(openAttempts(h,fresh.task)).toEqual([{n:2,node:E.pin}]);
 }finally{await h.stop()}
});

test('a bound review also waits through checkout cooldown',async()=>{
 const {h,lead}=await world();
 try{
  const {C,review}=await interrupted(h);
  const bind=await bindingFor(h,lead,review.task);
  h.db.insert('checkout_recovery',{pin:C.pin,generation:1,deadline:h.hub.store.now()+120000});
  const c=await up(h,C,bind);
  await settle();
  expect(openAttempts(h,review.task)).toEqual([]);
  expect(c.seen('task.assign')).toEqual([]);
  h.db.update('checkout_recovery',{pin:C.pin},{deadline:h.hub.store.now()});
  await c.request('ready',{agents:2,projects:'all',drafts:true});
  expect(await c.next('task.assign')).toMatchObject({task:review.task,confirm_checkout:true});
 }finally{await h.stop()}
});

test('at checkout recovery expiry a writer cannot take its own review by handoff',async()=>{
 const {h}=await world();
 try{
  const A=h.pairNode({login:'alice',id:7}),a=await up(h,A);
  await a.request('ready',{agents:2,projects:'all',drafts:true});
  await give(h,repo,8,'fix');
  const target=await a.next('task.assign');
  await give(h,repo,6,'fix');
  const fix=await a.next('task.assign');
  const b=await up(h,h.pairNode({login:'bob',id:8}));
  await a.request('task.done',{task:fix.task,attempt:fix.attempt,output:'Fixed the bound.',patch:rev1});
  const review=await b.next('task.assign');
  expect(review.role.name).toBe('review');
  h.db.insert('checkout_recovery',{pin:A.pin,generation:1,deadline:h.hub.store.now()});
  expect(await h.tool(review.mcp.token,'task_handoff',{to:'agent:'+target.task,note:'Yours.'})).toEqual({to:'queue'});
  expect((await b.next('task.assign')).task).toBe(review.task);
  expect(h.hub.coord.checkoutStatus(A.pin).limit).toBe(1);
 }finally{await h.stop()}
});
