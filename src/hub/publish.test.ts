import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,fixtureBytes,gitBlobId,newBinaryDiff,startHub,type StartedHub} from './testing';
import {commentPages,marker,maxTries} from './publish';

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

test('a patch with a corrupt binary is refused whole and reported; task_republish later opens its pull request from the comment alone, once, and corrects the comment',async()=>{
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
  const reason='Binary file test/golden/two.bin does not match its blob id';
  expect(h.hub.coord.task(id)).toMatchObject({pull_url:null,published_at:expect.any(Number),publish_error:'Patch rejected: '+reason});
  expect(gh.comments.get('octo/project#6')![0]!.body).toContain(`**No pull request:** the patch with this result could not be published (${reason}). None of its files reached GitHub.`);
  expect(events(h,'task.patch_rejected')).toEqual([{subject:String(id),error:reason,step:'pull_request',comment:expect.any(String)}]);
  // A retry or a restart does not take it up again by itself.
  await h.hub.publish.pending();
  await h.hub.publish.publish(id,'auto');
  expect(writes(gh)).toEqual([]);
  expect(events(h,'task.patch_rejected')).toHaveLength(1);
  const token=createToken(h.db,'brain');
  // Still refused when asked: no pull request, no second comment, the same comment left as it is.
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:false,pull_url:null,rejected:reason});
  expect(writes(gh)).toEqual([]);
  expect(gh.comments.get('octo/project#6')).toHaveLength(1);
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toEqual([]);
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
  // The comment no longer says that nothing reached GitHub: it links the pull request, edited once.
  const body=gh.comments.get('octo/project#6')![0]!.body;
  expect(body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
  expect(body).not.toContain('No pull request');
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toEqual([`PATCH /repos/octo/project/issues/comments/${gh.comments.get('octo/project#6')![0]!.id}`]);
  // Again: the same pull request, nothing written, no second comment or pull request.
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:gh.pulls[0]!.html_url});
  expect(writes(gh)).toHaveLength(6);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.get('octo/project#6')).toHaveLength(1);
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toHaveLength(1);
  expect(events(h,'task.published').map(e=>e.kind)).toEqual(['comment','pull_request']);
 }finally{await h.stop()}
});

// A README change that applies, and a change to src/deep/a.ts whose hunk does not match it.
const unmatched=readme+'diff --git a/src/deep/a.ts b/src/deep/a.ts\n--- a/src/deep/a.ts\n+++ b/src/deep/a.ts\n@@ -1 +1 @@\n-export const a=0;\n+export const a=2;\n';
const rejection='Hunk does not apply at line 1';
// A README change beside a new golden fixture given as a binary delta (as git writes for a file it can
// diff against another): a format the hub never applies, so retrying it by itself would only fail again.
const delta=readme+newBinaryDiff('test/golden/one.bin',one).replace(/^literal (\d+)$/m,'delta $1');
const unsupported='Binary deltas are not supported';

test('a rejected patch is reported apart from its comment, survives a restart, and is retried only when asked, without a second comment',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  // A text change and a binary one the hub cannot apply: none of it can become a commit.
  const id=await finish(h,delta);
  await h.hub.publish.idle();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  expect(gh.pulls).toHaveLength(0);
  expect(comments()).toHaveLength(1);
  expect(comments()[0]!.body).toContain(`**No pull request:** the patch with this result could not be published (${unsupported})`);
  expect(h.hub.coord.task(id)).toMatchObject({published_at:expect.any(Number),pull_url:null,comment_url:expect.any(String),publish_tries:0,
   publish_error:'Patch rejected: '+unsupported});
  expect(events(h,'task.patch_rejected')).toEqual([{subject:String(id),error:unsupported,step:'pull_request',comment:expect.any(String)}]);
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
  expect(h2.hub.coord.task(id)!.publish_error).toBe('Patch rejected: '+unsupported);

  // task_republish tries the pull request again: rejected again, still one comment.
  const token=createToken(h2.db,'brain');
  expect(await h2.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:false,pull_url:null,
   rejected:unsupported,error:'Patch rejected: '+unsupported});
  expect(events(h2,'task.patch_rejected')).toHaveLength(2);
  expect(comments()).toHaveLength(1);
  // A transient failure on a later explicit try is retried by itself; the pull request is opened, the comment kept.
  // (The same change with its fixture as a literal, as a node would send it after the rejection.)
  h2.db.run('UPDATE task SET patch=? WHERE id=?',[readme+newBinaryDiff('test/golden/one.bin',one),id]);
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  expect(await h2.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:false,pull_url:null,retrying:true,error:expect.stringContaining('502')});
  for(let i=0;i<50&&!h2.hub.coord.task(id)!.pull_url;i++)await Bun.sleep(10);
  await h2.hub.publish.idle();
  expect(h2.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);
  expect(gh.bytesAt('octo/project',`kinetic/task-${id}`,'test/golden/one.bin')!.bytes.equals(one)).toBe(true);
  expect(comments()).toHaveLength(1);
  expect(events(h2,'task.published').map(e=>e.kind)).toEqual(['comment','pull_request']);
  // The comment now links the pull request instead of saying none was opened.
  expect(comments()[0]!.body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
  expect(comments()[0]!.body).not.toContain('No pull request');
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
  // Nothing is owed: no retry, no restart and no comment edit touch it.
  await h.hub.publish.publish(id,'auto');
  await h.hub.publish.pending();
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toEqual([]);
  expect(gh.comments.get('octo/project#6')).toHaveLength(1);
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
  const id=await finish(h,unmatched);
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
  expect(comments()[0]!.body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toHaveLength(1);
  expect(await h2.tool(token2,'task_republish',{task:String(id)})).toMatchObject({published:true,already:true});
  expect(gh.pulls).toHaveLength(1);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

test('a result published before rejections were recorded (no error) is recovered only when asked: its comment gains the reason, then links the pull request',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  const id=await finish(h,delta);
  await h.hub.publish.idle();
  // As an older hub left it: the comment out without a word about the patch, no pull request, no error.
  const comments=()=>gh.comments.get('octo/project#6')??[];
  const c=comments()[0]!;
  c.body=c.body.replace(/> \*\*No pull request:\*\*[^\n]*\n\n/,'');
  expect(c.body).not.toContain('No pull request');
  h.db.run('UPDATE task SET publish_error=NULL WHERE id=?',[id]);
  const patches=()=>gh.calls.filter(c=>c.startsWith('PATCH '));
  const tries=()=>gh.calls.filter(c=>c.startsWith('GET /repos/octo/project/pulls?head=')).length;
  // Never replayed by itself: not a retry, not the resumption at start.
  await h.hub.publish.publish(id,'auto');
  await h.stop();
  h2=await startHub({fake:gh,db:h.db,publish:{delays:[30,30,30,30]}});
  await h2.hub.start();
  await h2.hub.publish.pending();
  await Bun.sleep(100);
  await h2.hub.publish.idle();
  expect(tries()).toBe(1);
  expect(patches()).toEqual([]);
  expect(h2.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:null});
  // Asked: rejected again, now recorded, and the comment says so (edited, not posted again).
  const token=createToken(h2.db,'brain');
  expect(await h2.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:false,pull_url:null,rejected:unsupported});
  expect(events(h2,'task.republish')).toEqual([{subject:String(id),tries:0}]);
  expect(h2.hub.coord.task(id)!.publish_error).toBe('Patch rejected: '+unsupported);
  expect(comments()).toHaveLength(1);
  expect(comments()[0]!.body).toContain(`**No pull request:** the patch with this result could not be published (${unsupported})`);
  expect(patches()).toHaveLength(1);
  // Once it applies, asked again: the pull request is opened and the comment links it.
  h2.db.run('UPDATE task SET patch=? WHERE id=?',[readme,id]);
  expect(await h2.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:false,pull_url:expect.stringContaining('/pull/')});
  expect(h2.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:gh.pulls[0]!.html_url});
  expect(comments()).toHaveLength(1);
  expect(comments()[0]!.body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
  expect(comments()[0]!.body).not.toContain('No pull request');
  expect(patches()).toHaveLength(2);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

for(const how of ['retry','restart'] as const)test(`a comment that could not be corrected after its pull request was opened is corrected by a ${how}`,async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,...how==='retry'?{publish:{delays:[30,30,30,30]}}:{}});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  const id=await finish(h,unmatched);
  await h.hub.publish.idle();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  h.db.run('UPDATE task SET patch=? WHERE id=?',[readme,id]);
  gh.limits.fail={call:'PATCH /repos/octo/project/issues/comments/',status:502,times:1};
  const token=createToken(h.db,'brain');
  // The pull request is opened and kept; the comment still says there is none, which is the error left.
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:expect.stringContaining('/pull/'),
   error:expect.stringContaining('502'),...how==='retry'?{retrying:true}:{}});
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:1,pull_url:gh.pulls[0]!.html_url});
  expect(comments()[0]!.body).toContain('No pull request');
  let hub=h;
  if(how==='restart'){
   // The retry (1 min away) is not reached: the next start takes it up.
   await h.stop();
   h2=await startHub({fake:gh,db:h.db});
   await h2.hub.start();
   await h2.hub.publish.pending();
   hub=h2;
  }
  for(let i=0;i<50&&hub.hub.coord.task(id)!.publish_error;i++)await Bun.sleep(10);
  await hub.hub.publish.idle();
  expect(hub.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:gh.pulls[0]!.html_url});
  expect(comments()).toHaveLength(1);
  expect(comments()[0]!.body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
  expect(comments()[0]!.body).not.toContain('No pull request');
  expect(gh.pulls).toHaveLength(1);
  expect(events(hub,'task.published').map(e=>e.kind)).toEqual(['comment','pull_request']);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

test('a rejected patch whose retry is skipped (the target has it) is not retried by itself; forced, it is published and its comment corrected',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  const id=await finish(h,unmatched);
  await h.hub.publish.idle();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  h.db.run('UPDATE task SET patch=? WHERE id=?',[readme,id]);
  gh.push('octo/project','main',{'README.md':'# Project!\n'});
  const token=createToken(h.db,'brain');
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,already:false,pull_url:null,skipped:'already-applied'});
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:5,publish_error:expect.stringMatching(/^Skipped \(already-applied\)/)});
  // Neither a retry nor a restart takes it up.
  await h.hub.publish.publish(id,'auto');
  await h.stop();
  h2=await startHub({fake:gh,db:h.db,publish:{delays:[30,30,30,30]}});
  await h2.hub.start();
  await h2.hub.publish.pending();
  await Bun.sleep(100);
  await h2.hub.publish.idle();
  expect(gh.pulls).toHaveLength(0);
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toEqual([]);
  // Forced: the pull request is opened, the comment kept and corrected.
  expect(await h2.tool(token,'task_republish',{task:String(id),force:true})).toMatchObject({published:true,pull_url:expect.stringContaining('/pull/')});
  expect(h2.hub.coord.task(id)!.publish_error).toBeNull();
  expect(gh.pulls).toHaveLength(1);
  expect(comments()).toHaveLength(1);
  expect(comments()[0]!.body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

// The hub dies (SIGKILL) during task_republish of a rejected patch: after GitHub opened the pull request and
// the hub recorded it, before the comment that still says "No pull request" is corrected. The dead hub is
// left held at that point (never stopped); a new one starts on the same database.
for(const how of ['corrected','cap'] as const)test(`a hub killed after recording the pull request of a rejected patch, before correcting its comment: the restart ${how==='corrected'?'corrects the comment once':'retries a failing correction only up to its tries'}`,async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 let h2:StartedHub|null=null,release=()=>{},republished:Promise<unknown>=Promise.resolve();
 try{
  await h.hub.start();
  const id=await finish(h,unmatched);
  await h.hub.publish.idle();
  const comments=()=>gh.comments.get('octo/project#6')??[],patches=()=>gh.calls.filter(c=>c.startsWith('PATCH '));
  expect(h.hub.coord.task(id)!.publish_error).toBe('Patch rejected: '+rejection);
  h.db.run('UPDATE task SET patch=? WHERE id=?',[readme,id]);
  const held=gh.hold('GET /repos/octo/project/issues/6/comments');
  republished=h.tool(createToken(h.db,'brain'),'task_republish',{task:String(id)}).catch(e=>e);
  release=held.release;
  await held.reached;
  // What the killed hub leaves: the pull request recorded; the comment still says there is none.
  expect(gh.pulls).toHaveLength(1);
  expect(h.hub.coord.task(id)).toMatchObject({pull_url:gh.pulls[0]!.html_url,comment_url:expect.any(String),publish_tries:0});
  expect(h.hub.coord.task(id)!.publish_error).not.toStartWith('Patch rejected: ');
  expect(comments()[0]!.body).toContain('No pull request');
  if(how==='cap')gh.limits.fail={call:'PATCH /repos/octo/project/issues/comments/',status:502,times:99};
  h2=await startHub({fake:gh,db:h.db,publish:{delays:[20,20,20,20]}});
  await h2.hub.start();
  await h2.hub.publish.pending();
  if(how==='corrected'){
   await h2.hub.publish.idle();
   expect(h2.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:gh.pulls[0]!.html_url,published_at:expect.any(Number)});
   expect(comments()).toHaveLength(1);
   expect(comments()[0]!.body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
   expect(comments()[0]!.body).not.toContain('No pull request');
   expect(patches()).toHaveLength(1);
   // Nothing more by itself: no second pull request, comment or edit.
   await h2.hub.publish.pending();
   await h2.hub.publish.publish(id,'auto');
   expect(patches()).toHaveLength(1);
  }else{
   // Each failure retried once, then it waits for task_republish: no retry storm.
   for(let i=0;i<100&&h2.hub.coord.task(id)!.publish_tries<5;i++)await Bun.sleep(10);
   await Bun.sleep(100);
   await h2.hub.publish.idle();
   expect(h2.hub.coord.task(id)).toMatchObject({publish_tries:5,publish_error:expect.stringContaining('502')});
   expect(patches()).toHaveLength(5);
   await h2.hub.publish.pending();
   expect(patches()).toHaveLength(5);
   gh.limits.fail=undefined;
   expect(await h2.tool(createToken(h2.db,'brain2'),'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:gh.pulls[0]!.html_url});
   expect(h2.hub.coord.task(id)!.publish_error).toBeNull();
   expect(comments()[0]!.body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
  }
  expect(gh.pulls).toHaveLength(1);
  expect(comments()).toHaveLength(1);
  const edits=patches().length;
  // The killed hub's try, let go, finds the comment already corrected: no further edit.
  release();await republished;
  expect(patches()).toHaveLength(edits);
  expect(gh.pulls).toHaveLength(1);
  expect(comments()).toHaveLength(1);
 }finally{release();await republished;if(h2)await h2.stop();await h.stop()}
});

// A published task owes only its pull request (its comment is out); the try at it failed (502). By itself
// (a retry, the resumption at start) it opens no pull request for work nobody wants any more, but takes up a
// pull request GitHub had opened already, and opens one for work still at its head.
for(const [how,when] of [['stale','restart'],['stale','retry'],['superseded','restart'],['unchanged','restart'],['unchanged','retry'],['opened-anyway','restart']] as const)
test(`a comment-only task whose pull request failed (502), ${how}, on a ${when}`,async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,...when==='retry'?{publish:{delays:[40,40,40,40]}}:{}});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  const id=await finish(h,unmatched);
  await h.hub.publish.idle();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  h.db.run('UPDATE task SET patch=? WHERE id=?',[readme,id]);
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  expect(await h.tool(createToken(h.db,'brain'),'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:null,error:expect.stringContaining('502')});
  expect(h.hub.coord.task(id)).toMatchObject({comment_url:expect.any(String),pull_url:null,publish_tries:1});
  if(how==='stale')h.db.run('UPDATE task SET stale_at=1 WHERE id=?',[id]);
  if(how==='superseded'){
   const other=h.hub.coord.open({repo:'octo/project',kind:'issue',number:6,ref:'main',role:'fix',title:'again'});
   h.db.run("UPDATE task SET role=(SELECT role FROM task WHERE id=?) WHERE id=?",[id,other.id]);
  }
  // GitHub opened it, but its answer was lost.
  if(how==='opened-anyway'){h.db.run('UPDATE task SET stale_at=1 WHERE id=?',[id]);gh.pulls.push({repo:'octo/project',number:1000,title:'t',head:`kinetic/task-${id}`,base:'main',body:'',html_url:'https://github.com/octo/project/pull/1000'})}
  let hub=h;
  if(when==='restart'){
   await h.stop();
   h2=await startHub({fake:gh,db:h.db});
   await h2.hub.start();
   await h2.hub.publish.pending();
   hub=h2;
  }else for(let i=0;i<50&&hub.hub.coord.task(id)!.publish_tries===1&&hub.hub.coord.task(id)!.publish_error?.includes('502');i++)await Bun.sleep(10);
  await hub.hub.publish.idle();
  if(how==='stale'||how==='superseded'){
   expect(gh.pulls).toHaveLength(0);
   expect(hub.hub.coord.task(id)).toMatchObject({pull_url:null,publish_tries:5,publish_error:expect.stringMatching(new RegExp(`^Skipped \\(${how}\\)`))});
   expect(events(hub,'task.publish_skipped').at(-1)).toMatchObject({subject:String(id),reason:how});
   // And it stays so.
   await hub.hub.publish.pending();
   await hub.hub.publish.publish(id,'auto');
   expect(gh.pulls).toHaveLength(0);
   expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toEqual([]);
  }else{
   expect(gh.pulls).toHaveLength(1);
   expect(hub.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:gh.pulls[0]!.html_url});
   expect(comments()[0]!.body).toContain(`Proposed change: ${gh.pulls[0]!.html_url}`);
   expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toHaveLength(1);
  }
  expect(comments()).toHaveLength(1);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

// No comment is out yet, but GitHub already has the task's pull request: its answer to the hub was lost (found
// by its branch), or the hub recorded it and was killed before posting the comment (held there, never stopped).
// Meanwhile the work went stale or its issue closed. The resumption at start posts no first comment for it:
// it looks for the task's comment by its marker (one read: there is none), and is skipped; a second resumption
// asks nothing. Work still wanted takes the pull request up and gets its one comment linking it.
for(const [how,lost] of [['stale','found'],['item-closed','found'],['unchanged','found'],['stale','recorded'],['item-closed','recorded'],['unchanged','recorded']] as const)
test(`a pull request ${lost==='found'?'opened by GitHub with its answer lost':'recorded by a hub killed before its comment'}, ${how}: the restart ${how==='unchanged'?'comments once':'posts no first comment'}`,async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 let h2:StartedHub|null=null,release=()=>{};
 try{
  await h.hub.start();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  let id:number;
  if(lost==='found'){
   gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
   id=await finish(h,readme);
   await h.hub.publish.idle();
   gh.pulls.push({repo:'octo/project',number:1000,title:'t',head:`kinetic/task-${id}`,base:'main',body:marker(id),html_url:'https://github.com/octo/project/pull/1000'});
   expect(h.hub.coord.task(id)).toMatchObject({pull_url:null,comment_url:null,published_at:null,publish_tries:1,publish_error:expect.stringContaining('502')});
  }else{
   const held=gh.hold('GET /repos/octo/project/issues/6/comments');
   release=held.release;
   id=await finish(h,readme);
   await held.reached;
   expect(gh.pulls).toHaveLength(1);
   expect(h.hub.coord.task(id)).toMatchObject({pull_url:gh.pulls[0]!.html_url,comment_url:null,published_at:null,publish_error:null});
  }
  if(how==='stale')h.db.run('UPDATE task SET stale_at=1 WHERE id=?',[id]);
  if(how==='item-closed'){
   gh.items.get('octo/project')![0]!.state='closed';
   h.db.run("INSERT INTO item (repo,number,kind,title,labels,state,url,updated_at) VALUES ('octo/project',6,'issue','x','[]','closed','u',1) ON CONFLICT DO UPDATE SET state='closed'");
  }
  if(lost==='found')await h.stop();
  // What publication asks of GitHub (not the reconciliation at start): the task's pull request, branch, commit, comment and labels.
  const publishing=(from:number)=>gh.calls.slice(from).filter(c=>/^\S+ \/repos\/octo\/project\/(pulls|git\/|issues\/6\/(comments|labels|timeline))/.test(c));
  h2=await startHub({fake:gh,db:h.db});
  const before=gh.calls.length,since=()=>publishing(before);
  // The first resumption, at start.
  await h2.hub.start();
  await h2.hub.publish.idle();
  const url=gh.pulls[0]!.html_url;
  expect(gh.pulls).toHaveLength(1);
  if(how==='unchanged'){
   expect(h2.hub.coord.task(id)).toMatchObject({pull_url:url,comment_url:expect.any(String),published_at:expect.any(Number),publish_error:null});
   expect(comments()).toHaveLength(1);
   expect(comments()[0]!.body).toContain(`Proposed change: ${url}`);
   const asked=since();
   expect(asked.filter(c=>c.startsWith('GET /repos/octo/project/pulls?'))).toHaveLength(lost==='found'?1:0);
   expect(asked.filter(c=>c.startsWith('POST /repos/octo/project/pulls'))).toHaveLength(0);
   expect(asked.filter(c=>c.startsWith('POST /repos/octo/project/git/'))).toHaveLength(0);
   expect(asked.filter(c=>c.startsWith('POST /repos/octo/project/issues/6/comments'))).toHaveLength(1);
   expect(asked.filter(c=>c.startsWith('PATCH '))).toHaveLength(0);
  }else{
   expect(since()).toEqual(['GET /repos/octo/project/issues/6/comments?per_page=100&page=1']);
   expect(comments()).toHaveLength(0);
   expect(h2.hub.coord.task(id)).toMatchObject({comment_url:null,published_at:null,publish_tries:5,pull_url:lost==='found'?null:url,publish_error:expect.stringMatching(new RegExp(`^Skipped \\(${how}\\)`))});
   expect(events(h2,'task.publish_skipped').at(-1)).toMatchObject({subject:String(id),reason:how});
  }
  // A second resumption, and a retry asked by itself, ask GitHub nothing more.
  const settled=gh.calls.length;
  await h2.hub.publish.pending();
  await h2.hub.publish.publish(id,'auto');
  await h2.hub.publish.idle();
  expect(publishing(settled)).toEqual([]);
  expect(comments()).toHaveLength(how==='unchanged'?1:0);
  expect(gh.pulls).toHaveLength(1);
  // task_republish still publishes work no longer wanted when asked: the comment links the pull request.
  if(how==='item-closed'){
   expect(await h2.tool(createToken(h2.db,'brain'),'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:url});
   expect(comments()).toHaveLength(1);
   expect(comments()[0]!.body).toContain(`Proposed change: ${url}`);
   expect(gh.pulls).toHaveLength(1);
  }
 }finally{if(h2)await h2.stop();if(lost==='recorded'){release();await h.hub.publish.idle().catch(()=>{});await h.stop()}else if(!h2)await h.stop()}
});

// The hub posted the task's comment and was killed before recording it (held at the label's DELETE that
// follows, never released): GitHub has the comment with its marker, the hub only the pull request. Meanwhile
// the work went stale, its issue closed, or a newer task took the label up again; or nothing changed. The
// resumption at start recovers the comment by its marker and records the delivery: never a second comment.
// The issue's labels (kinetic:fix, and kinetic: fix is the issues' default role) come off once, unless the newer task's assignment still needs them; a second
// resumption asks GitHub nothing.
for(const how of ['stale','item-closed','superseded','unchanged'] as const)
test(`a comment posted by a hub killed before recording it, ${how}: the restart records it, no second comment`,async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 let h2:StartedHub|null=null,release=()=>{};
 try{
  await h.hub.start();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  const held=gh.hold('DELETE /repos/octo/project/issues/6/labels/');
  release=held.release;
  const id=await finish(h,readme);
  await held.reached;
  expect(comments()).toHaveLength(1);
  const posted=comments()[0]!,url=gh.pulls[0]!.html_url;
  expect(posted.body).toContain(marker(id));
  expect(h.hub.coord.task(id)).toMatchObject({pull_url:url,comment_url:null,published_at:null,publish_error:null});
  let newer:number|null=null;
  if(how==='stale')h.db.run('UPDATE task SET stale_at=1 WHERE id=?',[id]);
  if(how==='item-closed'){
   gh.items.get('octo/project')![0]!.state='closed';
   h.db.run("INSERT INTO item (repo,number,kind,title,labels,state,url,updated_at) VALUES ('octo/project',6,'issue','x','[]','closed','u',1) ON CONFLICT DO UPDATE SET state='closed'");
  }
  if(how==='superseded'){
   // The label added again: a newer fix task, taken by the node still connected.
   await h.webhook('issues',gh.payload('labeled','octo/project',6,{label:{name:'kinetic:fix'}}));
   newer=h.db.query<{id:number},[number]>("SELECT id FROM task WHERE id>? AND role='fix' AND state IN ('open','assigned','waiting')").get(id)?.id??null;
   expect(newer).not.toBeNull();
  }
  const publishing=(from:number)=>gh.calls.slice(from).filter(c=>/^\S+ \/repos\/octo\/project\/(pulls|git\/|issues\/(6\/(comments|labels)|comments\/))/.test(c));
  h2=await startHub({fake:gh,db:h.db});
  const before=gh.calls.length;
  await h2.hub.start();
  await h2.hub.publish.idle();
  const asked=publishing(before);
  expect(h2.hub.coord.task(id)).toMatchObject({pull_url:url,comment_url:posted.html_url,published_at:expect.any(Number),publish_error:null});
  expect(comments()).toHaveLength(1);
  expect(asked.filter(c=>c.startsWith('POST '))).toEqual([]);
  expect(asked.filter(c=>c.startsWith('PATCH '))).toHaveLength(how==='stale'?1:0);   // the comment now says it is stale
  expect(comments()[0]!.body).toContain(`Proposed change: ${url}`);
  expect(events(h2,'task.published').filter(e=>e.subject===String(id)&&e.kind==='comment')).toEqual([{subject:String(id),url:posted.html_url,kind:'comment'}]);
  const deletes=asked.filter(c=>c.startsWith('DELETE '));
  const labels=()=>gh.items.get('octo/project')![0]!.labels;
  if(how==='superseded'){
   // The newer task's label stays, and its assignment with it.
   expect(deletes).toEqual([]);
   expect(labels()).toContain('kinetic:fix');
   expect(['open','assigned','waiting']).toContain(h2.hub.coord.task(newer!)!.state);
  }else{
   expect(deletes).toEqual(['DELETE /repos/octo/project/issues/6/labels/kinetic:fix','DELETE /repos/octo/project/issues/6/labels/kinetic']);
   expect(labels()).not.toContain('kinetic:fix');
  }
  // A second resumption, and a retry asked by itself, ask GitHub nothing more.
  const settled=gh.calls.length;
  await h2.hub.publish.pending();
  await h2.hub.publish.publish(id,'auto');
  await h2.hub.publish.idle();
  expect(publishing(settled)).toEqual([]);
  expect(comments()).toHaveLength(1);
  expect(gh.pulls).toHaveLength(1);
 }finally{if(h2)await h2.stop();release();await h.hub.publish.idle().catch(()=>{});await h.stop()}
});

// The same restart, stale, when reading the comments fails once (502): the resumption neither skips the task nor
// posts a comment; it fails and is retried. The next resumption recovers the comment and cleans the label up
// once; a third asks GitHub nothing.
test('a comment posted by a hub killed before recording it, stale, with its lookup failing once: retried, then recorded',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 let h2:StartedHub|null=null,release=()=>{};
 try{
  await h.hub.start();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  const held=gh.hold('DELETE /repos/octo/project/issues/6/labels/');
  release=held.release;
  const id=await finish(h,readme);
  await held.reached;
  const posted=comments()[0]!;
  h.db.run('UPDATE task SET stale_at=1 WHERE id=?',[id]);
  const publishing=(from:number)=>gh.calls.slice(from).filter(c=>/^\S+ \/repos\/octo\/project\/(pulls|git\/|issues\/(6\/(comments|labels)|comments\/))/.test(c));
  h2=await startHub({fake:gh,db:h.db});
  gh.limits.fail={call:'GET /repos/octo/project/issues/6/comments',status:502,times:1};
  let before=gh.calls.length;
  await h2.hub.start();
  await h2.hub.publish.idle();
  expect(publishing(before)).toEqual(['GET /repos/octo/project/issues/6/comments?per_page=100&page=1']);
  expect(h2.hub.coord.task(id)).toMatchObject({comment_url:null,published_at:null,publish_tries:1,publish_error:expect.stringContaining('502')});
  expect(events(h2,'task.publish_skipped')).toEqual([]);
  expect(comments()).toHaveLength(1);
  // The second resumption.
  before=gh.calls.length;
  await h2.hub.publish.pending();
  await h2.hub.publish.idle();
  const asked=publishing(before);
  expect(h2.hub.coord.task(id)).toMatchObject({comment_url:posted.html_url,published_at:expect.any(Number),publish_error:null});
  expect(asked.filter(c=>c.startsWith('POST '))).toEqual([]);
  expect(asked.filter(c=>c.startsWith('DELETE '))).toEqual(['DELETE /repos/octo/project/issues/6/labels/kinetic:fix','DELETE /repos/octo/project/issues/6/labels/kinetic']);
  expect(comments()).toHaveLength(1);
  before=gh.calls.length;
  await h2.hub.publish.pending();
  await h2.hub.publish.idle();
  expect(publishing(before)).toEqual([]);
 }finally{if(h2)await h2.stop();release();await h.hub.publish.idle().catch(()=>{});await h.stop()}
});

// A comment posted before the hub could record it, with no pull request: a comment-only task, or one whose patch
// was rejected (the comment says so). Stale at the restart, it is recorded as delivered as it was posted (not
// edited), and a rejected patch's pull request is skipped, not opened.
for(const kind of ['comment-only','rejected'] as const)
test(`a ${kind} comment posted by a hub stopped before recording it, stale: the restart records it as posted`,async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  const bad='diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Elsewhere\n+# Project!\n';
  const id=await finish(h,kind==='rejected'?bad:'');
  await h.hub.publish.idle();
  expect(comments()).toHaveLength(1);
  const posted={...comments()[0]!};
  if(kind==='rejected')expect(posted.body).toContain('No pull request');
  // As a hub stopped after the comment's POST would have left it.
  h.db.run('UPDATE task SET comment_url=NULL,published_at=NULL,publish_error=NULL,stale_at=1 WHERE id=?',[id]);
  await h.stop();
  h2=await startHub({fake:gh,db:h.db});
  const before=gh.calls.length;
  await h2.hub.start();
  await h2.hub.publish.idle();
  const asked=gh.calls.slice(before).filter(c=>/^\S+ \/repos\/octo\/project\/(pulls|git\/|issues\/(6\/(comments|labels)|comments\/))/.test(c));
  expect(asked.filter(c=>!c.startsWith('GET '))).toEqual([]);
  expect(comments()).toEqual([posted]);
  expect(gh.pulls).toHaveLength(0);
  expect(h2.hub.coord.task(id)).toMatchObject({comment_url:posted.html_url,published_at:expect.any(Number),pull_url:null,
   publish_error:kind==='rejected'?expect.stringMatching(/^Skipped \(stale\)/):null});
  const settled=gh.calls.length;
  await h2.hub.publish.pending();
  await h2.hub.publish.idle();
  expect(gh.calls.length).toBe(settled);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

// A comment a hub posted and was stopped before recording, on an issue with many comments: GitHub lists them
// 100 a page, oldest first. The restart reads every page up to the first that is not full and finds the
// comment wherever it is (page 11 and beyond); it posts a first comment, or skips stale work, only once every
// page was read and none has the marker. A lookup it cannot finish (a page that fails or is not a list, the
// scan limit) is a failure, retried: never a second comment, never a skip that loses the comment.
// before: other comments ahead of the task's; posted: whether the stopped hub's comment reached GitHub.
const filler=(n:number)=>Array.from({length:n},(_,i)=>({id:1_000_000+i,body:`comment ${i}`,html_url:`https://github.com/octo/project/issues/6#issuecomment-${1_000_000+i}`}));
for(const how of ['current','stale'] as const)
for(const [name,before,posted] of [['on page 11',1000,true],['last on page 10',999,true],['first on page 2',100,true],
 ['the 10,000th, last on the last page read',9999,true],['absent after 9,999 comments',9999,false],
 ['absent after exactly 10 full pages',1000,false],['absent after 3 comments',3,false]] as const)
test(`a restart after a hub stopped ${posted?'after':'before'} posting the comment, ${how}, the marker ${name}: ${posted?'recorded, never posted again':how==='stale'?'skipped':'posted once'}`,async()=>{
 const {gh}=world();
 gh.comments.set('octo/project#6',filler(before));
 const h=await startHub({fake:gh});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  const id=await finish(h,'');
  await h.hub.publish.idle();
  expect(comments()).toHaveLength(before+1);
  const mine={...comments().at(-1)!};
  expect(mine.body).toContain(marker(id));
  // As a hub stopped after the comment's POST (posted), or before it, would have left it.
  if(!posted)gh.comments.set('octo/project#6',filler(before));
  h.db.run(`UPDATE task SET comment_url=NULL,published_at=NULL,publish_error=NULL${how==='stale'?',stale_at=1':''} WHERE id=?`,[id]);
  await h.stop();
  h2=await startHub({fake:gh,db:h.db});
  const asked=(from:number)=>gh.calls.slice(from).filter(c=>/^\S+ \/repos\/octo\/project\/(pulls|git\/|issues\/(6\/comments|comments\/))/.test(c));
  let from=gh.calls.length;
  await h2.hub.start();
  await h2.hub.publish.idle();
  // Pages up to the one with the marker, or up to the first that is not full.
  const pages=Math.floor(before/100)+1;
  const reads=Array.from({length:pages},(_,i)=>`GET /repos/octo/project/issues/6/comments?per_page=100&page=${i+1}`);
  const t=h2.hub.coord.task(id)!;
  if(posted){
   expect(asked(from)).toEqual(reads);
   expect(comments()).toHaveLength(before+1);
   expect(comments().at(-1)).toEqual(mine);
   expect(t).toMatchObject({comment_url:mine.html_url,published_at:expect.any(Number),publish_error:null});
   expect(events(h2,'task.publish_skipped')).toEqual([]);
  }else if(how==='stale'){
   expect(asked(from)).toEqual(reads);
   expect(comments()).toHaveLength(before);
   expect(t).toMatchObject({comment_url:null,published_at:null,publish_tries:5,publish_error:expect.stringMatching(/^Skipped \(stale\)/)});
  }else{
   expect(asked(from)).toEqual([...reads,'POST /repos/octo/project/issues/6/comments']);
   expect(comments()).toHaveLength(before+1);
   expect(t).toMatchObject({comment_url:comments().at(-1)!.html_url,published_at:expect.any(Number),publish_error:null});
  }
  // A second resumption, and a retry asked by itself, ask GitHub nothing more.
  from=gh.calls.length;
  await h2.hub.publish.pending();
  await h2.hub.publish.publish(id,'auto');
  await h2.hub.publish.idle();
  expect(asked(from)).toEqual([]);
  expect(comments()).toHaveLength(posted||how==='current'?before+1:before);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

// The lookup cannot finish: page 11 fails (502) or is not a list, or it reaches the scan limit (every one of the
// commentPages pages it reads is full). The restart neither posts nor skips: the try fails, publish_error says why, and
// the task keeps no delivery it does not know of. Once page 11 reads, the next resumption records the comment.
for(const how of ['current','stale'] as const)
for(const broken of ['502','not a list','too many pages'] as const)
test(`a restart whose comment lookup cannot finish (${broken}), ${how}: failed and retried, never posted twice nor skipped`,async()=>{
 const {gh}=world();
 const many=broken==='too many pages'?commentPages*100:1000;
 gh.comments.set('octo/project#6',filler(many));
 const h=await startHub({fake:gh});
 let h2:StartedHub|null=null;
 try{
  await h.hub.start();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  const id=await finish(h,'');
  await h.hub.publish.idle();
  if(broken==='too many pages'){
   // The first try cannot finish its lookup either: it posts nothing. The comment is put after every other one,
   // as a hub that posted it before those would have left it on a page the lookup never reaches.
   expect(comments()).toHaveLength(many);
   expect(h.hub.coord.task(id)).toMatchObject({comment_url:null,published_at:null,publish_error:expect.stringContaining('scan limit reached')});
   gh.comments.get('octo/project#6')!.push({id:999,body:`Fixed.\n${marker(id)}`,html_url:'https://github.com/octo/project/issues/6#issuecomment-999'});
  }
  const mine={...comments().at(-1)!};
  expect(mine.body).toContain(marker(id));
  expect(comments()).toHaveLength(many+1);
  const tried=h.hub.coord.task(id)!.publish_tries;
  h.db.run(`UPDATE task SET comment_url=NULL,published_at=NULL,publish_error=NULL${how==='stale'?',stale_at=1':''} WHERE id=?`,[id]);
  await h.stop();
  h2=await startHub({fake:gh,db:h.db});
  const asked=(from:number)=>gh.calls.slice(from).filter(c=>/^\S+ \/repos\/octo\/project\/(pulls|git\/|issues\/(6\/comments|comments\/))/.test(c));
  const page=`GET /repos/octo/project/issues/6/comments?per_page=100&page=${many/100+1}`;
  if(broken==='502')gh.limits.fail={call:page,status:502,times:1};
  if(broken==='not a list')gh.limits.fail={call:page,status:200,times:1};
  for(let round=0;round<(broken==='too many pages'?2:1);round++){
   const from=gh.calls.length;
   if(round===0)await h2.hub.start();else await h2.hub.publish.pending();
   await h2.hub.publish.idle();
   const reads=asked(from);
   expect(reads.filter(c=>!c.startsWith('GET '))).toEqual([]);
   expect(reads).toHaveLength(broken==='too many pages'?commentPages:many/100+1);
   expect(comments()).toHaveLength(many+1);
   expect(comments().at(-1)).toEqual(mine);
   expect(h2.hub.coord.task(id)).toMatchObject({comment_url:null,published_at:null,publish_tries:tried+round+1,
    publish_error:broken==='502'?expect.stringContaining('502'):broken==='not a list'?expect.stringContaining('Invalid comments response for octo/project#6, page 11')
     :`Comment lookup scan limit reached for task ${id} on octo/project#6: 100 full pages (10000 comments) read without its marker`});
   expect(events(h2,'task.publish_skipped')).toEqual([]);
  }
  if(broken==='too many pages')return;
  // The next resumption reads every page and records the comment the stopped hub posted.
  let from=gh.calls.length;
  await h2.hub.publish.pending();
  await h2.hub.publish.idle();
  expect(asked(from).filter(c=>!c.startsWith('GET '))).toEqual([]);
  expect(comments()).toHaveLength(many+1);
  expect(h2.hub.coord.task(id)).toMatchObject({comment_url:mine.html_url,published_at:expect.any(Number),publish_error:null});
  expect(events(h2,'task.publish_skipped')).toEqual([]);
  from=gh.calls.length;
  await h2.hub.publish.pending();
  await h2.hub.publish.idle();
  expect(asked(from)).toEqual([]);
 }finally{if(h2)await h2.stop();else await h.stop()}
});

// The scan limit: commentPages full pages (10,000 comments) read without the task's marker. Whether the item
// has exactly 10,000 comments or more is not known, and a marker at the 10,001st is not reached: either way
// the lookup fails with the scan limit, never "absent". Its retries come by themselves until the tries run out,
// each reading the same pages and posting nothing; task_republish tries again, from the state the task was
// left in, and fails the same way while the limit holds. Once the item has fewer comments, the next asked try
// records the comment that is out (marker at 10,000) or posts the first one, once.
for(const how of ['current','stale'] as const)
for(const [name,many,mine] of [['10,000 comments, none with the marker',10000,false],['the marker at 10,001, beyond the limit',10000,true]] as const)
test(`a comment lookup that reaches the scan limit (${name}), ${how}: fails with the scan limit, retried until the tries run out, never posted twice nor skipped`,async()=>{
 const {gh}=world();
 expect(commentPages).toBe(100);
 gh.comments.set('octo/project#6',filler(many));
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 try{
  await h.hub.start();
  const comments=()=>gh.comments.get('octo/project#6')??[];
  const asked=(from:number)=>gh.calls.slice(from).filter(c=>/^\S+ \/repos\/octo\/project\/(pulls|git\/|issues\/(6\/comments|comments\/))/.test(c));
  const reads=Array.from({length:100},(_,i)=>`GET /repos/octo/project/issues/6/comments?per_page=100&page=${i+1}`);
  // The first try reaches the limit and posts nothing. With mine, the task's comment is then put beyond the
  // limit, as a hub that posted it before the 10,000 others and was stopped before recording it would leave it.
  let from=gh.calls.length;
  const id=await finish(h,'');
  await h.hub.publish.idle();
  const limit=`Comment lookup scan limit reached for task ${id} on octo/project#6: 100 full pages (10000 comments) read without its marker`;
  expect(asked(from)).toEqual(reads);
  expect(comments()).toHaveLength(many);
  if(mine)comments().push({id:999,body:`Fixed.\n${marker(id)}`,html_url:'https://github.com/octo/project/issues/6#issuecomment-999'});
  const total=comments().length;
  if(how==='stale')h.db.run('UPDATE task SET stale_at=1 WHERE id=?',[id]);
  // Retries by themselves until the tries run out: each reads the 100 pages and fails with the scan limit.
  for(let i=0;i<200&&h.hub.coord.task(id)!.publish_tries<maxTries;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(asked(from)).toEqual(Array.from({length:maxTries},()=>reads).flat());
  expect(comments()).toHaveLength(total);
  expect(h.hub.coord.task(id)).toMatchObject({comment_url:null,published_at:null,publish_tries:maxTries,publish_error:limit});
  const failed=events(h,'task.publish_failed');
  expect(failed.map(e=>e.error)).toEqual(Array.from({length:maxTries},()=>limit));
  expect(failed.at(-1)).not.toHaveProperty('retry_at');
  expect(events(h,'task.publish_skipped')).toEqual([]);
  // Out of tries: nothing more by itself, at a resumption either.
  from=gh.calls.length;
  await Bun.sleep(100);
  await h.hub.publish.pending();
  await h.hub.publish.idle();
  expect(asked(from)).toEqual([]);
  // task_republish (forced for stale work) tries again; the limit still holds: the same failure, nothing posted.
  const token=createToken(h.db,'brain');
  const again=how==='stale'?{task:String(id),force:true}:{task:String(id)};
  from=gh.calls.length;
  expect(await h.tool(token,'task_republish',again)).toMatchObject({published:false,comment_url:null,pull_url:null,error:limit,retrying:true});
  expect(asked(from)).toEqual(reads);
  expect(comments()).toHaveLength(total);
  expect(h.hub.coord.task(id)).toMatchObject({comment_url:null,published_at:null,publish_tries:1,publish_error:limit});
  expect(events(h,'task.republish')).toEqual([{subject:String(id),tries:maxTries,error:limit}]);
  // With one comment fewer, the next asked try reads every page: the comment that is out (now the 10,000th) is
  // recorded, never posted again; with none, the first is posted, once.
  comments().splice(0,1);
  from=gh.calls.length;
  const done=await h.tool(token,'task_republish',again);
  expect(done).toMatchObject({published:true,already:false,pull_url:null});
  expect(done).not.toHaveProperty('error');
  expect(asked(from)).toEqual(mine?reads:[...reads,'POST /repos/octo/project/issues/6/comments']);
  expect(comments()).toHaveLength(mine?total-1:total);
  const last=comments().at(-1)!;
  expect(last.body).toContain(marker(id));
  expect(h.hub.coord.task(id)).toMatchObject({comment_url:last.html_url,published_at:expect.any(Number),publish_error:null});
  expect(events(h,'task.publish_skipped')).toEqual([]);
  from=gh.calls.length;
  await h.hub.publish.pending();
  await h.hub.publish.idle();
  expect(asked(from)).toEqual([]);
 }finally{await h.stop()}
});
