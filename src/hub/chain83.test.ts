import {expect,test} from 'bun:test';
import {fakeGitHub,startHub} from './testing';

const repo='octo/project',branch='kinetic/task-1';
const patch='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n';

async function setup(syncBeforeReceipt=false){
 const gh=fakeGitHub(),head=gh.addRepo(9,{id:100,full_name:repo,files:{a:'old\n'}});
 gh.refs.set(`${repo} ${branch}`,head);
 const labels:string[]=[];
 gh.items.get(repo)!.push({number:10,title:'Original',labels,user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:branch}});
 const fetch=(async(input:string,init:RequestInit={})=>{
  const res=await gh.fetch(input,init);
  if(syncBeforeReceipt&&init.method==='PATCH')await sync();
  return res;
 }) as typeof globalThis.fetch;
 const h=await startHub({fake:{...gh,fetch}});
 h.db.run(`INSERT INTO task(id,repo,kind,number,ref,role,title,state,patch,pull_url,published_at,created_at,ended_at) VALUES
  (1,?,'issue',6,?,'fix','Original','done','',?,1,1,1)`,[repo,head,`https://github.com/${repo}/pull/10`]);
 await h.hub.start();
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all'});
 const finish=async(output:string,diff:string)=>{
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:diff});
  await h.hub.publish.idle();
  return h.hub.coord.task(Number(a.task))!;
 };
 const fix=async(output:string,diff=patch)=>{
  labels.push('kinetic:fix');
  await h.webhook('pull_request',gh.payload('labeled',repo,10,{label:{name:'kinetic:fix'}}));
  return finish(output,diff);
 };
 const sync=()=>h.webhook('pull_request',gh.payload('synchronize',repo,10));
 const tasks=()=>h.db.query('SELECT role,ref FROM task WHERE number=10 ORDER BY id').all();
 return {h,head,fix,finish,sync,tasks};
}

test('task.done:fix waits for the correction and reviews only the pushed head',async()=>{
 const {h,head,fix,finish,sync,tasks}=await setup();
 try{
  h.hub.rules.define('writer',{on:'pull_request.synchronize',roles:[{role:'fix'}]});
  h.hub.rules.define('chain',{on:'task.done:fix',roles:[{role:'review'}]});
  const t=await fix('Done.');
  expect(t.correction).toBe('pushed');
  await sync();await sync();
  expect(tasks()).toEqual([{role:'fix',ref:head},{role:'review',ref:t.correction_sha}]);
  expect((await finish('VERDICT: approve','')).ref).toBe(t.correction_sha!);
  expect((await h.hub.prs.get(repo,10,true)).missing_roles).toEqual([]);
 }finally{await h.stop()}
});

test('a verdict line does not make the persistent fix label replay its own correction',async()=>{
 const {h,head,fix,sync,tasks}=await setup();
 try{
  const t=await fix('Done.\nVERDICT: comment');
  expect(t.correction).toBe('pushed');
  await sync();
  expect(tasks()).toEqual([{role:'fix',ref:head}]);
  expect(h.hub.coord.task(t.id)!.stale_at).toBeNull();
 }finally{await h.stop()}
});

test('a skipped correction still chains at the unchanged head',async()=>{
 const {h,head,fix,tasks}=await setup();
 try{
  h.hub.rules.define('chain',{on:'task.done:fix',roles:[{role:'review'}]});
  const t=await fix('Done.','not a diff');
  expect(t.correction).toBe('skipped');
  expect(tasks()).toEqual([{role:'fix',ref:head},{role:'review',ref:head}]);
 }finally{await h.stop()}
});

test('synchronize before the correction receipt also releases the chain',async()=>{
 const {h,head,fix,tasks}=await setup(true);
 try{
  h.hub.rules.define('chain',{on:'task.done:fix',roles:[{role:'review'}]});
  const t=await fix('Done.\nVERDICT: comment');
  expect(t.correction).toBe('pushed');
  expect(tasks()).toEqual([{role:'fix',ref:head},{role:'review',ref:t.correction_sha}]);
 }finally{await h.stop()}
});
