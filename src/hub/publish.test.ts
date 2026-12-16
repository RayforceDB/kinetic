import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,fixtureBytes,gitBlobId,newBinaryDiff,startHub,type StartedHub} from './testing';
import {commentBody} from './publish';
import type {Task} from './coordinator';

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

// New binary golden fixtures beside text: two 3248-byte literals and a C file (as in a test-only patch).
const one=fixtureBytes(3248,1),two=fixtureBytes(3248,2);
const cFile='diff --git a/test/t.c b/test/t.c\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/test/t.c\n@@ -0,0 +1 @@\n+int main(void){return 0;}\n';
const mixed=newBinaryDiff('test/golden/one.bin',one)+newBinaryDiff('test/golden/two.bin',two)+cFile;
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^POST \/repos\/octo\/project\/git\/(blobs|trees|commits|refs)/.test(c));

test('new binary files beside text reach GitHub with their exact bytes and blob ids; a crash before the pull request resumes without writing twice',async()=>{
 const {gh}=world();
 gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
 const db=new (await import('bun:sqlite')).Database(':memory:');
 let h=await startHub({fake:gh,db});
 try{
  await h.hub.start();
  const id=await finish(h,mixed);
  await h.hub.publish.idle();
  const branch=`kinetic/task-${id}`;
  // The branch is there, the pull request not yet: blobs, tree, commit and ref were written once.
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:1,published_at:null,pull_url:null});
  expect(writes(gh)).toHaveLength(6);
  for(const [path,bytes] of [['test/golden/one.bin',one],['test/golden/two.bin',two]] as const){
   const at=gh.bytesAt('octo/project',branch,path)!;
   expect(at.bytes.equals(bytes)).toBe(true);
   expect(at).toMatchObject({sha:gitBlobId(bytes),mode:'100644'});
  }
  expect(gh.fileAt('octo/project',branch,'test/t.c')).toBe('int main(void){return 0;}\n');
  expect(gh.fileAt('octo/project',branch,'README.md')).toBe('# Project\n');
  // The hub restarts on the same database: it resumes, finds the branch and only opens the pull request.
  await h.stop();
  h=await startHub({fake:gh,db});
  await h.hub.start();
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/'),published_at:expect.any(Number)});
  expect(writes(gh)).toHaveLength(6);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.get('octo/project#6')).toHaveLength(1);
  // Started again: nothing more.
  await h.stop();
  h=await startHub({fake:gh,db});
  await h.hub.start();
  await h.hub.publish.idle();
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.get('octo/project#6')).toHaveLength(1);
 }finally{await h.stop()}
});

test('a binary patch GitHub would store under another blob id is not published',async()=>{
 const {gh}=world();
 const real=gh.fetch;
 // GitHub answers a base64 blob with a different sha (as if it changed the bytes).
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  const r=await real(input,init);
  if(init.method==='POST'&&String(input).endsWith('/git/blobs')&&JSON.parse(String(init.body)).encoding==='base64')return Response.json({sha:'f'.repeat(40)},201);
  return r;
 }) as typeof fetch;
 const h=await startHub({fake:{...gh,fetch:gh.fetch}});
 try{
  await h.hub.start();
  const id=await finish(h,mixed);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:1,published_at:null,publish_error:expect.stringContaining('another blob id')});
  expect(gh.calls.filter(c=>/git\/(trees|commits|refs)$/.test(c)&&c.startsWith('POST'))).toEqual([]);
  expect(gh.pulls).toHaveLength(0);
 }finally{await h.stop()}
});

test('a patch with a corrupt binary is refused whole; task_republish later opens its pull request from the comment alone, once',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 try{
  await h.hub.start();
  const corrupt=newBinaryDiff('test/golden/one.bin',one)+newBinaryDiff('test/golden/two.bin',two,{id:gitBlobId(one)})+cFile;
  const id=await finish(h,corrupt);
  await h.hub.publish.idle();
  // Nothing of the patch was written: no blob of the good binary, no C file, no branch, no pull request; the comment is out.
  expect(writes(gh)).toEqual([]);
  expect(gh.pulls).toHaveLength(0);
  expect(gh.comments.get('octo/project#6')).toHaveLength(1);
  expect(h.hub.coord.task(id)).toMatchObject({pull_url:null,published_at:expect.any(Number)});
  // A retry or a restart does not take it up again by itself.
  await h.hub.publish.pending();
  await h.hub.publish.publish(id,'auto');
  expect(writes(gh)).toEqual([]);
  const token=createToken(h.db,'brain');
  // Still refused when asked: no pull request, no second comment.
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:true,pull_url:null});
  expect(writes(gh)).toEqual([]);
  expect(gh.comments.get('octo/project#6')).toHaveLength(1);
  // The patch can be applied now (as when a hub that refused it is upgraded); the first try at the pull
  // request fails, the retry it schedules opens it.
  h.db.run('UPDATE task SET patch=? WHERE id=?',[mixed,id]);
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:null,error:expect.stringContaining('502'),retrying:true});
  for(let i=0;i<50&&!h.hub.coord.task(id)!.pull_url;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:gh.pulls[0]!.html_url});
  expect(gh.bytesAt('octo/project',`kinetic/task-${id}`,'test/golden/two.bin')!.bytes.equals(two)).toBe(true);
  expect(writes(gh)).toHaveLength(6);
  // Again: the same pull request, nothing written, no second comment or pull request.
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:gh.pulls[0]!.html_url});
  expect(writes(gh)).toHaveLength(6);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.get('octo/project#6')).toHaveLength(1);
  expect(events(h,'task.published').map(e=>e.kind)).toEqual(['comment','pull_request']);
 }finally{await h.stop()}
});

test('a result credits its one contributor by a profile link, not an @mention', () => {
 const t={id:5,role:'review',ref:'a'.repeat(40),output:'Looks fine.',stale_at:null} as unknown as Task;
 const body=commentBody(t,[{login:'alice'}],null);
 expect(body).toStartWith('### Kinetic review · contributed by [alice](https://github.com/alice)');
 expect(body).toContain("Written by [alice](https://github.com/alice)'s coding agent");
 expect(body).not.toMatch(/@alice\b/);
});
