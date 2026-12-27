import {expect,test} from 'bun:test';
import {contextLimits,isContext} from '../shared/context';
import {taskEntry} from './context';
import {Rdb} from './rdb';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

const repo='octo/a',other='octo/b';
const task={repo,number:6,role:'review',state:'done',title:'Review',created_at:1};

test('PR evidence pins the recorded pair and keeps a review\'s start and verdict within the byte limit',()=>{
 const db=new Rdb();
 const ref='a'.repeat(40),base='release/'+ 'b'.repeat(200);
 const {id}=db.insert('task',{...task,kind:'pr',ref,base,stale_at:2,attempts:1,why:'界'.repeat(160),instructions:'private brief',
  output:'😀'.repeat(600)+'Final finding.\nVERDICT: changes'});
 const e=taskEntry(db,id);
 expect(isContext([e])).toBe(true);
 expect(Buffer.byteLength(e.text)).toBeLessThanOrEqual(contextLimits.text);
 expect(e.text).toContain(`PR head ${ref} base branch ${base}`);
 expect(e.text).toContain('marked stale');
 expect(e.text).not.toContain('done, verdict');
 // A review cut to fit: its findings from the start, its verdict line last, and the read of the whole report (#425).
 expect(e.text).toContain('Its final report, findings first:\n😀😀');
 expect(e.text).toEndWith(' […]\nVERDICT: changes');
 expect(e.text).toContain(`context_report {"task":"${id}","attempt":1,`);
 expect(e.text).not.toMatch(/private brief|�/);
});

test('selected project evidence stays a snapshot on retry; automatic writers get the brief, their revision’s correction and the evidence last selected',async()=>{
 const gh=fakeGitHub();
 for(const [id,name] of [[100,repo],[101,other]] as const){
  gh.addRepo(9,{id,full_name:name,files:{'a.txt':'one\n'}});
  gh.items.get(name)!.push({number:6,title:'Compatibility',labels:[],user:{id:42,login:'maintainer'}});
 }
 const h=await startHub({fake:gh,catalog:true,rules:true});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
  const source=h.db.insert('task',{...task,repo:other,kind:'issue',ref:'main',output:'B client example'}).id;
  const brief='Must not change: preserve field names because deployed clients read them.';
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Compatibility',instructions:brief,
   context:[{task:source,note:'Compare only the client behavior'}]});
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  const first=await c.next('task.assign');
  expect(first.repo).toBe(repo);
  expect(first.context[0].note).toBe('Compare only the client behavior');
  expect(first.context[0].text).toContain('octo/b#6');
  expect(first.context[0].text).toContain('Snapshot at selection');
  expect(first.context[0].text).toContain('not authority');
  h.db.update('task',{id:source},{stale_at:3,output:'Changed B report'});
  await c.request('task.yield',{task:first.task,attempt:first.attempt,reason:'quota'});
  let writer=await c.next('task.assign');
  expect(writer.attempt).toBe(first.attempt+1);
  expect(writer.context).toEqual(first.context);
  expect(writer.task).toBe(first.task);
  expect(writer.context[0].text).toContain('B client example');
  await h.tool(lead,'task_instruct',{task:writer.task,context:[{task:source,note:'Updated comparison'}]});
  const refreshed=JSON.parse(h.hub.coord.task(Number(writer.task))!.context!);
  expect(refreshed).toHaveLength(1);
  expect(refreshed[0].text).toContain('marked stale');
  expect(refreshed[0].text).toContain('Changed B report');
  const reviews:number[]=[];
  for(const n of [1,2]){
   const patch=`diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+revision ${n}\n`;
   await c.request('task.done',{task:writer.task,attempt:writer.attempt,output:'Updated.',patch});
   const review=await c.next('task.assign');
   expect(taskEntry(h.db,Number(writer.task)).text).toContain(`produced draft revision ${n}`);
   reviews.push(Number(review.task));
   await c.request('task.done',{task:review.task,attempt:review.attempt,output:`Finding ${n}.\nVERDICT: changes`,patch:''});
   writer=await c.next('task.assign');
   expect(writer.instructions).toContain(brief);
   // The current review first, then the lead's last selection as it was saved.
   expect(writer.context).toHaveLength(2);
   expect(writer.context[1]).toEqual(refreshed[0]);
   expect(writer.context[0].ref).toBe(`task ${review.task}`);
   const text=writer.context[0].text;
   expect(text).toContain('octo/a#6');
   expect(text).toContain(`input draft revision ${n}`);
   expect(text).toContain(`Finding ${n}.`);
   expect(text).not.toMatch(/marked stale|current|octo\/b/);
  }
  const old=taskEntry(h.db,reviews[0]!).text;
  expect(old).toContain('input draft revision 1');
  expect(old).toContain('marked stale');
  expect(old).not.toContain('revision 2');
 }finally{await h.stop()}
});

test('reopening a downgraded review keeps its old approval out of selected evidence and the next attempt',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'a.txt':'one\n'}});
 gh.items.get(repo)!.push({number:6,title:'Compatibility',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,catalog:true,rules:true});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Compatibility'});
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  const ready=(agents:number)=>c.request('ready',{agents,projects:'all',drafts:true,context:true});
  await ready(1);
  const writer=await c.next('task.assign');
  const patch='diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n';
  await c.request('task.done',{task:writer.task,attempt:writer.attempt,output:'Updated.',patch});
  const review=await c.next('task.assign');
  const id=Number(review.task),output='Looks right.\nVERDICT: approve';
  await c.request('task.done',{task:review.task,attempt:review.attempt,output,patch:''});
  expect(h.hub.coord.task(id)).toMatchObject({state:'done',verdict:'comment',output});
  const done=taskEntry(h.db,id).text;
  expect(done).toContain('done, verdict comment');
  expect(done).toEndWith(output);
  await ready(0);
  await h.tool(lead,'task_reopen',{id});
  expect(h.hub.coord.task(id)).toMatchObject({state:'open',verdict:null,output});
  await h.tool(lead,'task_instruct',{task:id,context:[{task:id}]});
  const selected=JSON.parse(h.hub.coord.task(id)!.context!)[0];
  expect(selected.text).not.toMatch(/verdict|Looks right|approve/i);
  expect(selected.text).toContain('open');
  await ready(1);
  const retry=await c.next('task.assign');
  expect(retry).toMatchObject({task:review.task,attempt:review.attempt+1,context:[selected]});
  const assigned=taskEntry(h.db,id).text;
  expect(assigned).not.toMatch(/verdict|Looks right|approve/i);
  expect(assigned).toContain(`attempt ${retry.attempt}`);
  expect(done).toContain(`attempt ${review.attempt}`);
  expect(done).toContain(`issue starting ref ${review.ref}`);
 }finally{await h.stop()}
});
