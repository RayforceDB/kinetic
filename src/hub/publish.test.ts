import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// Publishing on a large repository, retries after a failure, and task_republish.

const user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.query<{subject:string,data:string},[string]>('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const big='line\n'.repeat(1_200_000);   // 6 MB of text: its blob, base64, is over the API's usual 4 MiB limit

function world(files:Record<string,string>={'src/deep/a.ts':'export const a=1;\n','README.md':'# Project\n'}){
 const gh=fakeGitHub();
 const head=gh.addRepo(9,{id:100,full_name:'octo/project',files});
 gh.items.get('octo/project')!.push({number:6,title:'Crash on empty input',labels:['kinetic:fix'],user});
 return {gh,head};
}
// A node takes the fix task and finishes it with this patch.
async function finish(h:StartedHub,patch:string){
 const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
 await c.request('ready',{agents:1,projects:'all'});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch});
 return Number(a.task);
}

test('a patch on a large repository reads only the directories and files it touches',async()=>{
 const files:Record<string,string>={'src/deep/a.ts':'export const a=1;\n','data/big.txt':big,'README.md':'# Project\n'};
 for(let i=0;i<50;i++)files[`docs/page${i}.md`]=`page ${i}\n`;
 const {gh}=world(files);
 // The whole tree in one response is more than the hub reads: it must not be asked for.
 gh.limits.recursiveTreeBytes=6*1024*1024;
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  const patch=['diff --git a/src/deep/a.ts b/src/deep/a.ts','--- a/src/deep/a.ts','+++ b/src/deep/a.ts','@@ -1 +1 @@','-export const a=1;','+export const a=2;',
   'diff --git a/data/big.txt b/data/big.txt','--- a/data/big.txt','+++ b/data/big.txt','@@ -1199999,2 +1199999,2 @@',' line','-line','+last','',].join('\n');
  const id=await finish(h,patch);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,publish_tries:0});
  expect(gh.pulls).toHaveLength(1);
  const branch=`kinetic/task-${id}`;
  expect(gh.fileAt('octo/project',branch,'src/deep/a.ts')).toBe('export const a=2;\n');
  expect(gh.fileAt('octo/project',branch,'data/big.txt')).toBe('line\n'.repeat(1_199_999)+'last\n');
  expect(gh.fileAt('octo/project',branch,'docs/page7.md')).toBe('page 7\n');
  expect(gh.calls.filter(c=>c.includes('recursive'))).toEqual([]);
  // The root, src, src/deep and data: never docs.
  expect(gh.calls.filter(c=>c.startsWith('GET /repos/octo/project/git/trees/'))).toHaveLength(4);
 }finally{await h.stop()}
});

test('a failed publication is retried once per failure, and task_republish starts over',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 try{
  await h.hub.start();
  const patch='diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Project\n+# Project!\n';
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  const id=await finish(h,patch);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:1,publish_error:'GitHub response 502 for /repos/octo/project/pulls',published_at:null});
  expect(events(h,'task.publish_failed')).toEqual([{subject:String(id),error:expect.stringContaining('502'),tries:1,retry_at:expect.any(Number)}]);
  // The retry comes by itself.
  for(let i=0;i<50&&h.hub.coord.task(id)!.published_at===null;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);

  // A task that ran out of tries waits for task_republish.
  const token=createToken(h.db,'brain');
  h.db.run("UPDATE task SET published_at=NULL,comment_url=NULL,publish_tries=5,publish_error='Oversize GitHub response' WHERE id=?",[id]);
  await h.hub.publish.pending();
  expect(h.hub.coord.task(id)!.published_at).toBeNull();
  const r=await h.tool(token,'task_republish',{task:String(id)});
  expect(r).toMatchObject({task:String(id),published:true,already:false,pull_url:gh.pulls[0]!.html_url});
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:0,publish_error:null});
  expect(gh.pulls).toHaveLength(1);
  expect(events(h,'task.republish')).toEqual([{subject:String(id),tries:5,error:'Oversize GitHub response'}]);
  // A stale result is refused with the reason, unless forced; a task that is not done is refused.
  h.db.run('UPDATE task SET published_at=NULL,stale_at=1 WHERE id=?',[id]);
  await expect(h.tool(token,'task_republish',{task:String(id)})).rejects.toThrow('is stale');
  expect(await h.tool(token,'task_republish',{task:String(id),force:true})).toMatchObject({published:true,stale:true});
  h.db.run("UPDATE task SET state='superseded' WHERE id=?",[id]);
  await expect(h.tool(token,'task_republish',{task:String(id)})).rejects.toThrow('superseded');
 }finally{await h.stop()}
});

const readme='diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Project\n+# Project!\n';

test('a retry does not publish a stale result, and resumption at start skips work no longer wanted',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 try{
  await h.hub.start();
  // The first try fails; before the retry, the result goes stale.
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  const id=await finish(h,readme);
  await h.hub.publish.idle();
  h.db.run('UPDATE task SET stale_at=1 WHERE id=?',[id]);
  for(let i=0;i<50&&!events(h,'task.publish_skipped').length;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(events(h,'task.publish_skipped')).toEqual([{subject:String(id),reason:'stale',detail:expect.stringContaining('newer head')}]);
  expect(h.hub.coord.task(id)).toMatchObject({published_at:null,publish_tries:5,publish_error:expect.stringMatching(/^Skipped \(stale\)/)});
  expect(gh.pulls).toHaveLength(0);
  expect(gh.comments.get('octo/project#6')??[]).toHaveLength(0);
  // Resumption at start: each reason in turn.
  const reset=(sql='')=>h.db.run(`UPDATE task SET stale_at=NULL,publish_tries=1,publish_error='GitHub response 502',ended_at=?${sql} WHERE id=?`,[h.hub.store.now(),id]);
  const reason=async()=>{await h.hub.publish.pending();return events(h,'task.publish_skipped').at(-1)?.reason};
  reset(',ended_at=1');
  expect(await reason()).toBe('too-old');
  reset();
  h.db.run("INSERT INTO item (repo,number,kind,title,labels,state,url,updated_at) VALUES ('octo/project',6,'issue','x','[]','closed','u',1) ON CONFLICT DO UPDATE SET state='closed'");
  expect(await reason()).toBe('item-closed');
  h.db.run("UPDATE item SET state='open' WHERE number=6");
  // Another of Kinetic's tasks already has a pull request for the issue.
  const other=h.hub.coord.open({repo:'octo/project',kind:'issue',number:6,ref:'main',role:'fix',title:'again'});
  h.db.run("UPDATE task SET pull_url='https://github.com/octo/project/pull/77',merged_at=5,role='fix2' WHERE id=?",[other.id]);
  reset();
  expect(await reason()).toBe('fixed-elsewhere');
  h.db.run("UPDATE task SET pull_url=NULL WHERE id=?",[other.id]);
  // A newer task for the same role is live.
  h.db.run("UPDATE task SET role=(SELECT role FROM task WHERE id=?) WHERE id=?",[id,other.id]);
  reset();
  expect(await reason()).toBe('superseded');
  h.hub.coord.cancel(other.id,'no');
  // Someone else's pull request says it fixes the issue.
  gh.timelines.set('octo/project#6',[{event:'labeled'},{event:'cross-referenced',source:{issue:{number:80,state:'open',body:'Fixes #6.',html_url:'https://github.com/octo/project/pull/80',pull_request:{merged_at:null},repository:{full_name:'octo/project'}}}}]);
  reset();
  expect(await reason()).toBe('fixed-elsewhere');
  expect(events(h,'task.publish_skipped').at(-1).detail).toContain('/pull/80');
  // With none of those, it is published; task_republish publishes a skipped one when asked.
  gh.timelines.set('octo/project#6',[{event:'cross-referenced',source:{issue:{number:81,state:'closed',body:'Fixes #6.',pull_request:{merged_at:null}}}}]);
  reset();
  await h.hub.publish.pending();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

test('a patch the target branch already has is not proposed again, unless forced',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  // While the agent works, the same change lands on main another way (with a line added above it).
  gh.push('octo/project','main',{'README.md':'Intro\n# Project!\n'});
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch:readme});
  const id=Number(a.task);
  await h.hub.publish.idle();
  expect(events(h,'task.publish_skipped')).toEqual([{subject:String(id),reason:'already-applied',detail:expect.stringContaining('already has every change')}]);
  expect(gh.pulls).toHaveLength(0);
  expect(gh.comments.get('octo/project#6')??[]).toHaveLength(0);
  const token=createToken(h.db,'brain');
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:false,skipped:'already-applied'});
  expect(await h.tool(token,'task_republish',{task:String(id),force:true})).toMatchObject({published:true,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

// A follow-up on a pull request whose head branch has a slash (a stack on kinetic/task-N) targets that
// branch; the ref lookup sends the slash as is (the App's path check refuses any '%').
for(const target of ['kinetic/task-510','feature'])test(`a follow-up targeting ${target} is published against it, once`,async()=>{
 const gh=fakeGitHub();
 const head=gh.addRepo(9,{id:100,full_name:'octo/project',files:{'README.md':'# Project\n'}});
 gh.refs.set(`octo/project ${target}`,head);
 gh.items.get('octo/project')!.push({number:7,title:'Groundwork',labels:['kinetic:fix'],user,pr:{head,headRef:target}});
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  const id=await finish(h,readme);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({target,publish_error:null,published_at:expect.any(Number)});
  expect(gh.pulls).toEqual([expect.objectContaining({head:`kinetic/task-${id}`,base:target})]);
  expect(gh.calls).toContain(`GET /repos/octo/project/git/ref/heads/${target}`);
  expect(gh.fileAt('octo/project',`kinetic/task-${id}`,'README.md')).toBe('# Project!\n');
  // Republished: the pull request already there is returned, not opened again.
  const token=createToken(h.db,'brain');
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:gh.pulls[0]!.html_url});
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

test('work a slash-named target already has is not proposed again; a target that cannot be looked up still gets its pull request',async()=>{
 const gh=fakeGitHub();
 const head=gh.addRepo(9,{id:100,full_name:'octo/project',files:{'README.md':'# Project\n'}});
 gh.refs.set('octo/project kinetic/task-510',head);
 gh.refs.set('octo/project feat#x',head);
 gh.items.get('octo/project')!.push({number:7,title:'Groundwork',labels:['kinetic:fix'],user,pr:{head,headRef:'kinetic/task-510'}},
  {number:8,title:'Odd',labels:['kinetic:fix'],user,pr:{head,headRef:'feat#x'}});
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:2,projects:'all'});
  const a=await c.next('task.assign'),b=await c.next('task.assign');
  const [slash,odd]=h.hub.coord.task(Number(a.task))!.target==='kinetic/task-510'?[a,b]:[b,a];
  gh.push('octo/project','kinetic/task-510',{'README.md':'Intro\n# Project!\n'});
  for(const t of [slash,odd])await c.request('task.done',{task:t.task,attempt:t.attempt,output:'Fixed.',patch:readme});
  await h.hub.publish.idle();
  expect(events(h,'task.publish_skipped')).toMatchObject([{subject:slash.task,reason:'already-applied',detail:expect.stringContaining('kinetic/task-510 at')}]);
  expect(gh.pulls).toEqual([expect.objectContaining({head:`kinetic/task-${odd.task}`,base:'feat#x'})]);
  expect(gh.calls.filter(c=>c.includes('/git/ref/heads/feat'))).toEqual([]);
 }finally{await h.stop()}
});

// A README change that applies, and a change to src/deep/a.ts whose hunk does not match it: rejected
// whether or not binary literals are supported.
const mixed=readme+'diff --git a/src/deep/a.ts b/src/deep/a.ts\n--- a/src/deep/a.ts\n+++ b/src/deep/a.ts\n@@ -1 +1 @@\n-export const a=0;\n+export const a=2;\n';
const rejection='Hunk does not apply at line 1';

test('a rejected patch is reported apart from its comment, survives a restart, and is retried only when asked, without a second comment',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  // A change that applies and one that does not: none of it can become a commit.
  const id=await finish(h,mixed);
  await h.hub.publish.idle();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  expect(gh.pulls).toHaveLength(0);
  expect(comments()).toHaveLength(1);
  expect(comments()[0]!.body).toContain('**No pull request:** the patch with this result could not be published (Hunk does not apply at line 1)');
  expect(h.hub.coord.task(id)).toMatchObject({published_at:expect.any(Number),pull_url:null,comment_url:expect.any(String),publish_tries:0,
   publish_error:'Patch rejected: Hunk does not apply at line 1'});
  expect(events(h,'task.patch_rejected')).toEqual([{subject:String(id),error:'Hunk does not apply at line 1',step:'pull_request',comment:expect.any(String)}]);
  expect(events(h,'task.publish_failed')).toEqual([]);
  expect(events(h,'task.published').map(e=>e.kind)).toEqual(['comment']);
  // Nothing tries it again by itself: not a retry, not the resumption at start, not a retry of a published task.
  await Bun.sleep(100);
  await h.hub.publish.pending();
  await h.hub.publish.publish(id,'auto');
  expect(events(h,'task.patch_rejected')).toHaveLength(1);
  await h.stop();
  h2=await startHub({fake:gh,db:h.db,publish:{delays:[30,30,30,30]}});
  await h2.hub.start();
  await h2.hub.publish.pending();
  await h2.hub.publish.idle();
  expect(gh.pulls).toHaveLength(0);
  expect(comments()).toHaveLength(1);
  expect(h2.hub.coord.task(id)!.publish_error).toBe('Patch rejected: Hunk does not apply at line 1');

  // task_republish tries the pull request again: rejected again, still one comment.
  const token=createToken(h2.db,'brain');
  expect(await h2.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:false,pull_url:null,
   rejected:'Hunk does not apply at line 1',error:'Patch rejected: Hunk does not apply at line 1'});
  expect(events(h2,'task.patch_rejected')).toHaveLength(2);
  expect(comments()).toHaveLength(1);
  // A transient failure on a later explicit try is retried by itself; the pull request is opened, the comment kept.
  h2.db.run('UPDATE task SET patch=? WHERE id=?',[readme,id]);
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  expect(await h2.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:false,pull_url:null,retrying:true,error:expect.stringContaining('502')});
  for(let i=0;i<50&&!h2.hub.coord.task(id)!.pull_url;i++)await Bun.sleep(10);
  await h2.hub.publish.idle();
  expect(h2.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);
  expect(comments()).toHaveLength(1);
  expect(events(h2,'task.published').map(e=>e.kind)).toEqual(['comment','pull_request']);
  // Published in full: asking again changes nothing.
  expect(await h2.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:true});
  expect(gh.pulls).toHaveLength(1);
  expect(comments()).toHaveLength(1);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

test('a comment-only result and an empty patch report no rejection',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  const id=await finish(h,'');
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({published_at:expect.any(Number),publish_error:null,pull_url:null});
  expect(events(h,'task.patch_rejected')).toEqual([]);
  expect(gh.comments.get('octo/project#6')![0]!.body).not.toContain('No pull request');
 }finally{await h.stop()}
});

test('task_republish during a publication in flight starts from what it left: a rejection is kept, simultaneous requests share one try',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  const token=createToken(h.db,'brain');
  const comments=()=>gh.comments.get('octo/project#6')??[];
  const tries=()=>gh.calls.filter(c=>c.startsWith('GET /repos/octo/project/pulls?head=')).length;
  // The automatic first publication is held inside its pull request attempt while task_republish is asked.
  let gate=gh.hold('GET /repos/octo/project/pulls?head=');
  const id=await finish(h,mixed);
  await gate.reached;
  // Called directly, it is waiting by the time it returns its promise.
  const manual=h.hub.publish.republish(id);
  // It waits: nothing was reset or started under the publication in flight.
  expect(events(h,'task.republish')).toEqual([]);
  expect(tries()).toBe(1);
  gate.release();
  // It saw the rejection the first publication left, kept it and tried the pull request once more.
  expect(await manual).toMatchObject({published:true,already:false,pull_url:null,rejected:rejection,error:'Patch rejected: '+rejection});
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:'Patch rejected: '+rejection,pull_url:null,comment_url:expect.any(String),publish_tries:0});
  expect(events(h,'task.republish')).toEqual([{subject:String(id),tries:0,error:'Patch rejected: '+rejection}]);
  expect(events(h,'task.patch_rejected')).toHaveLength(2);
  expect(tries()).toBe(2);
  expect(comments()).toHaveLength(1);
  expect(events(h,'task.published').map(e=>e.kind)).toEqual(['comment']);

  // Two task_republish at once: the second joins the try the first started.
  gate=gh.hold('GET /repos/octo/project/pulls?head=');
  const first=h.tool(token,'task_republish',{task:String(id)});
  await gate.reached;
  const second=h.hub.publish.republish(id);
  gate.release();
  for(const r of await Promise.all([first,second]))expect(r).toMatchObject({published:true,already:false,pull_url:null,rejected:rejection,error:'Patch rejected: '+rejection});
  expect(tries()).toBe(3);
  expect(events(h,'task.republish')).toHaveLength(2);
  expect(events(h,'task.patch_rejected')).toHaveLength(3);
  // A forced request does not join one without force: it waits for it, then tries by itself.
  gate=gh.hold('GET /repos/octo/project/pulls?head=');
  const plain=h.tool(token,'task_republish',{task:String(id)});
  await gate.reached;
  const forced=h.hub.publish.republish(id,{force:true});
  expect(tries()).toBe(4);
  gate.release();
  for(const r of await Promise.all([plain,forced]))expect(r).toMatchObject({rejected:rejection,error:'Patch rejected: '+rejection});
  expect(tries()).toBe(5);
  expect(events(h,'task.patch_rejected')).toHaveLength(5);
  expect(comments()).toHaveLength(1);

  // A restart does not try it again by itself.
  await Bun.sleep(100);
  await h.stop();
  h2=await startHub({fake:gh,db:h.db,publish:{delays:[30,30,30,30]}});
  await h2.hub.start();
  await h2.hub.publish.pending();
  await h2.hub.publish.idle();
  expect(tries()).toBe(5);
  expect(h2.hub.coord.task(id)!.publish_error).toBe('Patch rejected: '+rejection);

  // Once the patch applies, the pull request is opened under a simultaneous request; the comment is kept.
  h2.db.run('UPDATE task SET patch=? WHERE id=?',[readme,id]);
  const token2=token;
  gate=gh.hold('GET /repos/octo/project/pulls?head=');
  const a=h2.tool(token2,'task_republish',{task:String(id)});
  await gate.reached;
  const b=h2.hub.publish.republish(id);
  gate.release();
  for(const r of await Promise.all([a,b])){
   expect(r).toMatchObject({published:true,already:false,pull_url:expect.stringContaining('/pull/')});
   expect(r).not.toHaveProperty('rejected');
   expect(r).not.toHaveProperty('error');
  }
  expect(h2.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);
  expect(comments()).toHaveLength(1);
  expect(events(h2,'task.published').map(e=>e.kind)).toEqual(['comment','pull_request']);
  expect(await h2.tool(token2,'task_republish',{task:String(id)})).toMatchObject({published:true,already:true});
  expect(gh.pulls).toHaveLength(1);
 }finally{if(h2)await h2.stop();else await h.stop()}
});
