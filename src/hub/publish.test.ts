import {test,expect} from 'bun:test';
import {roomOfTask} from './room-names';
import {ci,oneOf,Rdb} from './rdb';
import {createToken} from './tokens';
import {fakeGitHub,fixtureBytes,give,gitBlobId,newBinaryDiff,shipDraft,startHub,type StartedHub} from './testing';
import {isDocPath,isTestPath,neutralTitle,references,scopeOf,scopeSaid} from './scope';
import {linkedIssues} from './prs';
import {DAY,prune} from './retention';

// Publishing on a large repository, retries after a failure, and task_republish.

const user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
// The latest report of a task in its private room (publish.ts, report).
const reportOf=(h:StartedHub,id:number)=>String(events(h,'room.message').filter(e=>e.report===id).at(-1)?.text??'');
// Everything said in a task's room.
const roomOf=(h:StartedHub,id:number)=>events(h,'room.message').filter(e=>(e.subject===roomOfTask(h.db,id)&&(e.task===undefined||e.task===id))).map(e=>String(e.text)).join('\n');
const big='line\n'.repeat(1_200_000);   // 6 MB of text: its blob, base64, is over the API's usual 4 MiB limit

function world(files:Record<string,string>={'src/deep/a.ts':'export const a=1;\n','README.md':'# Project\n'}){
 const gh=fakeGitHub();
 const head=gh.addRepo(9,{id:100,full_name:'octo/project',files});
 gh.items.get('octo/project')!.push({number:6,title:'Crash on empty input',labels:['kinetic:fix'],user});
 return {gh,head};
}
// Starts the hub, then gives each open item to the roles its kinetic labels name, as maintainers did
// with labels before 1.5.0: once per item and role (a restart gives nothing again).
async function begin(h:StartedHub,gh:ReturnType<typeof fakeGitHub>){
 await h.hub.start();
 for(const [repo,list] of gh.items)for(const i of list){
  if((i.state??'open')!=='open')continue;
  for(const l of i.labels){
   const role=l==='kinetic'?undefined:/^kinetic:(.+)$/.exec(l)?.[1];
   if(role===undefined&&l!=='kinetic')continue;
   const name=role??(i.pr?'review':'fix');
   if(h.db.exists('task',{repo:ci(repo),number:i.number,role:name}))continue;
   await give(h,repo,i.number,role).catch(()=>{});
  }
 }
}
// A node takes the fix task and finishes it with this patch, a revision of the issue's draft, and the
// lead publishes the draft (draft_publish).
async function finish(h:StartedHub,patch:string){
 const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
 await c.request('ready',{agents:1,projects:'all'});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch});
 await shipDraft(h,Number(a.task));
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
  await begin(h,gh);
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
  await begin(h,gh);
  const patch='diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Project\n+# Project!\n';
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  const id=await finish(h,patch);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:1,publish_error:'GitHub response 502 for /repos/octo/project/pulls',published_at:null});
  expect(events(h,'task.publish_failed')).toEqual([{subject:String(id),error:expect.stringContaining('502'),tries:1,retry_at:expect.any(Number),failure:'transient'}]);
  // The retry comes by itself.
  for(let i=0;i<50&&h.hub.coord.task(id)!.pull_url===null;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);

  // A task that ran out of tries waits for task_republish.
  const token=createToken(h.db,'brain');
  h.db.update('task',{id},{published_at:null,comment_url:null,publish_tries:5,publish_error:'Oversize GitHub response'});
  await h.hub.publish.pending();
  expect(h.hub.coord.task(id)!.published_at).toBeNull();
  const r=await h.tool(token,'task_republish',{task:String(id)});
  expect(r).toMatchObject({task:String(id),published:true,already:false,pull_url:gh.pulls[0]!.html_url});
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:0,publish_error:null});
  expect(gh.pulls).toHaveLength(1);
  expect(events(h,'task.republish')).toEqual([{subject:String(id),tries:5,error:'Oversize GitHub response'}]);
  // A stale result is refused with the reason, unless forced; a task that is not done is refused.
  h.db.update('task',{id},{published_at:null,stale_at:1});
  await expect(h.tool(token,'task_republish',{task:String(id)})).rejects.toThrow('is stale');
  expect(await h.tool(token,'task_republish',{task:String(id),force:true})).toMatchObject({published:true,stale:true});
  h.db.update('task',{id},{state:'superseded'});
  await expect(h.tool(token,'task_republish',{task:String(id)})).rejects.toThrow('superseded');
 }finally{await h.stop()}
});

const readme='diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Project\n+# Project!\n';

test('a retry does not publish a stale result, and resumption at start skips work no longer wanted',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 try{
  await begin(h,gh);
  // The first try fails; before the retry, the result goes stale.
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  const id=await finish(h,readme);
  await h.hub.publish.idle();
  h.db.update('task',{id},{stale_at:1});
  for(let i=0;i<50&&!events(h,'task.publish_skipped').length;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(events(h,'task.publish_skipped')).toEqual([{subject:String(id),reason:'stale',detail:expect.stringContaining('newer head')}]);
  expect(h.hub.coord.task(id)).toMatchObject({published_at:null,publish_tries:5,publish_error:expect.stringMatching(/^Skipped \(stale\)/)});
  expect(gh.pulls).toHaveLength(0);
  expect(gh.comments.get('octo/project#6')??[]).toHaveLength(0);
  // Resumption at start: each reason in turn.
  const reset=(set:Record<string,unknown>={})=>h.db.update('task',{id},{stale_at:null,publish_tries:1,publish_error:'GitHub response 502',ended_at:h.hub.store.now(),...set});
  const reason=async()=>{await h.hub.publish.pending();return events(h,'task.publish_skipped').at(-1)?.reason};
  // A held draft's first publication keeps the age limit; one not held is not too old by its writer's age (#198, below).
  h.db.insert('pr_hold',{repo:'octo/project',number:6,by:'lead',by_kind:'lead',why:'wait',at:Date.now()});
  reset({ended_at:1});
  expect(await reason()).toBe('too-old');
  h.db.delete('pr_hold',{repo:'octo/project',number:6});
  reset();
  h.db.upsert('item',{repo:'octo/project',number:6,kind:'issue',title:'x',labels:'[]',state:'closed',url:'u',updated_at:1},['state']);
  expect(await reason()).toBe('item-closed');
  h.db.update('item',{number:6},{state:'open'});
  // Another of Kinetic's tasks already has a pull request for the issue.
  const other=h.hub.coord.open({repo:'octo/project',kind:'issue',number:6,ref:'main',role:'fix',title:'again'});
  h.db.update('task',{id:other.id},{pull_url:'https://github.com/octo/project/pull/77',merged_at:5,role:'fix2'});
  reset();
  expect(await reason()).toBe('fixed-elsewhere');
  h.db.update('task',{id:other.id},{pull_url:null});
  // A writer at work on the draft defers it (#259): no skip, no try, the earlier error kept.
  h.db.update('task',{id:other.id},{role:h.db.get('task',{id})!.role});
  reset();
  const skips=events(h,'task.publish_skipped').length;
  await h.hub.publish.pending();
  expect(events(h,'task.publish_skipped')).toHaveLength(skips);
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:1,publish_error:'GitHub response 502'});
  h.db.update('task',{id:other.id},{state:'cancelled'});
  // A newer task for the same role has published its result.
  h.db.update('task',{id:other.id},{published_at:5});
  reset();
  expect(await reason()).toBe('superseded');
  h.db.update('task',{id:other.id},{published_at:null});
  // Someone else's pull request says it fixes the issue.
  gh.timelines.set('octo/project#6',[{event:'labeled'},{event:'cross-referenced',source:{issue:{number:80,state:'open',body:'Fixes #6.',html_url:'https://github.com/octo/project/pull/80',pull_request:{merged_at:null},repository:{full_name:'octo/project'}}}}]);
  reset();
  expect(await reason()).toBe('fixed-elsewhere');
  expect(events(h,'task.publish_skipped').at(-1).detail).toContain('/pull/80');
  // With none of those, it is published, its writer done long ago (a draft's first publication was decided when it started,
  // #198); task_republish publishes a skipped one when asked.
  gh.timelines.set('octo/project#6',[{event:'cross-referenced',source:{issue:{number:81,state:'closed',body:'Fixes #6.',pull_request:{merged_at:null}}}}]);
  reset({ended_at:1});
  await h.hub.publish.pending();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

test('a patch the target branch already has is not proposed again, unless forced',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  // While the agent works, the same change lands on main another way (with a line added above it).
  gh.push('octo/project','main',{'README.md':'Intro\n# Project!\n'});
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch:readme});
  const id=Number(a.task);
  await shipDraft(h,id);
  expect(events(h,'task.publish_skipped')).toEqual([{subject:String(id),reason:'already-applied',detail:expect.stringContaining('already has every change')}]);
  expect(gh.pulls).toHaveLength(0);
  expect(gh.comments.get('octo/project#6')??[]).toHaveLength(0);
  const token=createToken(h.db,'brain');
  const gate=gh.hold('GET /repos/octo/project/pulls?head=');
  const plain=h.hub.publish.republish(id);
  await gate.reached;
  const same=h.hub.publish.republish(id),forced=h.hub.publish.republish(id,{force:true});
  expect(events(h,'task.republish')).toHaveLength(1);
  gate.release();
  for(const r of await Promise.all([plain,same]))expect(r).toMatchObject({published:false,skipped:'already-applied'});
  expect(await forced).toMatchObject({published:true,pull_url:expect.stringContaining('/pull/')});
  expect(events(h,'task.republish')).toHaveLength(2);
  expect(await h.tool(token,'task_republish',{task:String(id),force:true})).toMatchObject({published:true,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

// A pull request task never opens a pull request of its own (a child of the one it was done for): on a
// pull request that is not Kinetic's by its recorded publication (a person's branch, or a kinetic/task-N
// branch no task published), its patch and report stay private (corrections.test.ts has
// the pull requests it does push to).
for(const target of ['kinetic/task-510','feature'])test(`a pull request task on ${target} opens no pull request and writes nothing, also when republished`,async()=>{
 const gh=fakeGitHub();
 const head=gh.addRepo(9,{id:100,full_name:'octo/project',files:{'README.md':'# Project\n'}});
 gh.refs.set(`octo/project ${target}`,head);
 gh.items.get('octo/project')!.push({number:7,title:'Groundwork',labels:['kinetic:fix'],user,pr:{head,headRef:target}});
 const h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const id=await finish(h,readme);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({target,publish_error:null,published_at:null,pull_url:null,correction:'skipped',patch:readme});
  expect(events(h,'task.publish_skipped')).toEqual([{subject:String(id),reason:'not-kinetic',step:'correction',detail:expect.stringContaining('not a pull request Kinetic opened')}]);
  expect(gh.pulls).toEqual([]);
  expect(gh.calls.filter(c=>!c.startsWith('GET ')&&/\/git\/|\/pulls$/.test(c))).toEqual([]);
  expect(gh.refs.get(`octo/project ${target}`)).toBe(head);
  expect(gh.comments.size).toBe(0);
  const token=createToken(h.db,'brain');
  expect(await h.tool(token,'task_republish',{task:String(id),force:true})).toMatchObject({published:true,already:true,pull_url:null});
  expect(gh.pulls).toEqual([]);
  expect(gh.comments.size).toBe(0);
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
 const db=new Rdb();
 let h=await startHub({fake:gh,db});
 try{
  await begin(h,gh);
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
  await begin(h,gh);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/'),published_at:null});
  expect(writes(gh)).toHaveLength(6);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.size).toBe(0);
  // Started again: nothing more.
  await h.stop();
  h=await startHub({fake:gh,db});
  await begin(h,gh);
  await h.hub.publish.idle();
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.size).toBe(0);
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
  await begin(h,gh);
  const id=await finish(h,mixed);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_tries:1,published_at:null,publish_error:expect.stringContaining('another blob id')});
  expect(gh.calls.filter(c=>/git\/(trees|commits|refs)$/.test(c)&&c.startsWith('POST'))).toEqual([]);
  expect(gh.pulls).toHaveLength(0);
 }finally{await h.stop()}
});

test('a patch with a corrupt binary is refused whole; task_republish later opens its pull request from the saved patch, once',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 try{
  await begin(h,gh);
  const corrupt=newBinaryDiff('test/golden/one.bin',one)+newBinaryDiff('test/golden/two.bin',two,{id:gitBlobId(one)})+cFile;
  const id=await finish(h,corrupt);
  await h.hub.publish.idle();
  // Nothing of the patch was written: no blob of the good binary, no C file, no branch, no pull request; the report is private.
  expect(writes(gh)).toEqual([]);
  expect(gh.pulls).toHaveLength(0);
  expect(gh.comments.size).toBe(0);
  expect(h.hub.coord.task(id)).toMatchObject({pull_url:null,published_at:null});
  const error=h.hub.coord.task(id)!.publish_error!;
  expect(error).toStartWith('Patch rejected: ');
  const notes=()=>events(h,'room.message').filter(e=>e.subject===roomOfTask(h.db,id));
  // The report (with the agent's output) came with the revision; the rejection follows it.
  expect(notes().some(e=>e.text.includes('Fixed.'))).toBe(true);
  expect(notes().some(e=>e.text.includes(error))).toBe(true);
  expect(events(h,'task.patch_rejected')).toHaveLength(1);
  // A retry or a restart does not take it up again by itself.
  await h.hub.publish.pending();
  await h.hub.publish.publish(id,'auto');
  expect(writes(gh)).toEqual([]);
  const token=createToken(h.db,'brain');
  // Still refused when asked: no pull request, no duplicate note.
  expect(events(h,'task.patch_rejected')).toHaveLength(1);
  const count=notes().length;
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:false,already:false,pull_url:null,error,rejected:error.slice('Patch rejected: '.length)});
  expect(notes()).toHaveLength(count);
  expect(writes(gh)).toEqual([]);
  expect(gh.comments.size).toBe(0);
  // The patch can be applied now (as when a hub that refused it is upgraded); the first try at the pull
  // request fails, the retry it schedules opens it.
  h.db.update('draft_revision',{task:id},{patch:mixed});
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:false,pull_url:null,error:expect.stringContaining('502'),retrying:true});
  for(let i=0;i<50&&!h.hub.coord.task(id)!.pull_url;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({publish_error:null,pull_url:gh.pulls[0]!.html_url});
  expect(gh.bytesAt('octo/project',`kinetic/task-${id}`,'test/golden/two.bin')!.bytes.equals(two)).toBe(true);
  expect(writes(gh)).toHaveLength(6);
  // Again: the same pull request, nothing written, no duplicate note or pull request.
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:gh.pulls[0]!.html_url});
  expect(writes(gh)).toHaveLength(6);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.size).toBe(0);
  expect(events(h,'task.published').map(e=>e.kind)).toEqual(['pull_request']);
 }finally{await h.stop()}
});

test('issue report stays private through startup recovery and explicit retry, without inferred mentions',async()=>{
 const {gh}=world(),h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign'),id=Number(a.task),output='Private @brain @alice #12';
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
  await h.hub.publish.idle();
  const notes=()=>h.hub.store.since(0,100,{types:['room.message'],subject:roomOfTask(h.db,id)});
  expect(notes()).toEqual([expect.objectContaining({public:false,data:expect.objectContaining({kind:'note',mentions:[],text:output})})]);
  await h.hub.publish.pending();
  await h.hub.publish.republish(id,{force:true});
  expect(notes()).toHaveLength(1);
  expect(h.hub.coord.task(id)).toMatchObject({published_at:null,comment_url:null,pull_url:null,publish_error:null,publish_tries:0});
  const board=await h.board();
  expect(JSON.stringify(await board.request('task.get',{task:a.task}))).not.toContain(output);
  expect(gh.calls.filter(c=>c.includes('/comments'))).toEqual([]);
 }finally{await h.stop()}
});

for(const legacy of [false,true])test(`reopened review reports each attempt privately (old GitHub comment: ${legacy})`,async()=>{
 const {gh,head}=world();
 gh.items.set('octo/project',[{number:5,title:'Review',labels:['kinetic'],user,pr:{head,headRef:'feature'}}]);
 const h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const finish=async(output:string)=>{
   const a=await c.next('task.assign');
   await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
   await h.hub.publish.idle();
   return Number(a.task);
  };
  const id=await finish('First review');
  if(legacy){
   h.db.delete('event',{type:'room.message',subject:roomOfTask(h.db,id)});
   h.db.update('task',{id},t=>({published_at:t.ended_at,comment_url:'saved'}));
  }
  h.hub.coord.reopen(id);
  expect(await finish('Private second review')).toBe(id);
  const notes=()=>events(h,'room.message').filter(e=>e.report===id).map(e=>[e.attempt,e.text]);
  const expected=[...legacy?[]:[[1,'First review']],[2,'Private second review']];
  expect(notes()).toEqual(expected);
  const board=await h.board();
  expect(JSON.stringify(await board.request('task.get',{task:String(id)}))).not.toContain('Private second review');
  h.db.delete('event',{seq:oneOf(h.db.find<{seq:number,data:string}>('event',{type:'room.message'}).filter(e=>JSON.parse(e.data).attempt===2).map(e=>e.seq))});
  await h.hub.publish.pending();
  await h.hub.publish.republish(id);
  expect(notes()).toEqual(expected);
 }finally{await h.stop()}
});

test('a report and pull receipt do not mask a failed explicit retry of the remaining publication step',async()=>{
 const {gh}=world(),h=await startHub({fake:gh,publish:{delays:[]}});
 try{
  await begin(h,gh);
  const id=await finish(h,readme);
  await h.hub.publish.idle();
  h.db.update('task',{id},{publish_error:'Interrupted removing label',publish_tries:5});
  h.db.update('projects',{},{active:0});
  expect(await h.hub.publish.republish(id)).toMatchObject({published:false,already:false,error:'The project is not registered'});
  expect(h.hub.coord.task(id)!.publish_tries).toBe(1);
  h.db.update('projects',{},{active:1});
  const before=gh.calls.length;
  await h.hub.publish.pending();
  expect(h.hub.coord.task(id)!.publish_error).toBeNull();
  // Since 1.5.0 the hub never touches labels after publishing.
  expect(gh.calls.slice(before).some(c=>c.includes('/labels'))).toBe(false);
  expect(gh.pulls).toHaveLength(1);
  expect(events(h,'task.published')).toHaveLength(1);
 }finally{await h.stop()}
});
// Partial work on an issue (only docs, only tests, or SCOPE: partial) names the issue without closing it.
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const added=(path:string,line:string)=>`diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;
const source=diff('src/deep/a.ts','export const a=1;','export const a=2;');

test('the scope of an issue task: docs or tests only, or what its final message says',()=>{
 const issue=(patch:string,output:string|null=null)=>scopeOf({kind:'issue',patch,output});
 expect(issue(source)).toEqual({partial:false});
 expect(issue(readme)).toEqual({partial:true,what:'Docs'});
 expect(issue(added('docs/reader.md','x'))).toEqual({partial:true,what:'Docs'});
 // Source code under docs/ (a Go package named doc, a docs site's code) is not documentation.
 expect(issue(added('docs/reader.c','int x;'))).toEqual({partial:false});
 for(const p of ['test/empty.c','tests/test_io.py','src/a.test.ts','pkg/io_test.go','src/test/java/IoTest.java','spec/io_spec.rb'])
  expect(issue(added(p,'x'))).toEqual({partial:true,what:'Tests'});
 expect(issue(readme+added('test/empty.c','x'))).toEqual({partial:true,what:'Docs and tests'});
 expect(issue(readme+source)).toEqual({partial:false});
 // Said outright, plain or in Markdown; when lines disagree, partial wins.
 expect(issue(source,'Done.\n\n**SCOPE: partial**')).toEqual({partial:true,what:'Part'});
 expect(issue(source,'Done.\n\n**SCOPE:** partial')).toEqual({partial:true,what:'Part'});
 expect(issue(readme,'Fixed the typo.\n\n**SCOPE:** fix')).toEqual({partial:false});
 expect(issue(readme,'SCOPE: partial\nSCOPE: fix')).toEqual({partial:true,what:'Docs'});
 expect(issue(source,'SCOPE: partial\nSCOPE: fix')).toEqual({partial:true,what:'Part'});
 expect(issue(source,'SCOPE: fix\nSCOPE: partial')).toEqual({partial:true,what:'Part'});
 expect(issue(source,'The scope: partial in prose is not a line.')).toEqual({partial:false});
 // A pull request's task follows up either way; a patch that cannot be read is not called partial.
 expect(scopeOf({kind:'pr',patch:readme,output:'SCOPE: partial'})).toEqual({partial:false});
 expect(issue('not a diff')).toEqual({partial:false});
 const t={kind:'issue',number:6,title:'Crash on empty input'} as any;
 expect(references(t,{partial:false})).toEqual({title:'Fix #6: Crash on empty input',subject:'Fix #6: Crash on empty input',body:'Fixes #6.'});
 for(const [what,head] of [['Docs','Docs for #6'],['Tests','Tests for #6'],['Docs and tests','Docs and tests for #6'],['Part','Part of #6']] as const){
  const r=references(t,{partial:true,what});
  expect(r.title).toBe(`${head}: Crash on empty input`);
  expect(r.subject).toBe(r.title);
  for(const text of [r.title,r.body])expect(linkedIssues(text,0)).toEqual([]);
 }
 expect(references({...t,kind:'pr'},{partial:false}).body).toBe('Follows up on #6.');
});

test('a SCOPE line, plain or in Markdown, partial leniently and fix only on a line of its own',()=>{
 for(const o of ['SCOPE: partial','scope: Partial','SCOPE:partial','  SCOPE:   partial  ','**SCOPE:** partial','**Scope**: partial','__SCOPE:__ partial',
  '`SCOPE: partial`','SCOPE: **partial**','- SCOPE: partial','> SCOPE: partial','## SCOPE: partial','SCOPE: partial (the writer is left)','SCOPE: partially',
  'Done.\r\nSCOPE: partial\r\n'])expect([o,scopeSaid(o)]).toEqual([o,'partial']);
 for(const o of ['SCOPE: fix','SCOPE: FIX.','**SCOPE:** fix','**SCOPE: fix**','`SCOPE: fix`','- SCOPE: fix','Done.\r\nSCOPE: fix\r\n'])expect([o,scopeSaid(o)]).toEqual([o,'fix']);
 // Not a SCOPE line, or a fix with more said after it: nothing is said.
 for(const o of [null,'','Done.','The scope: partial in prose is not a line.','SCOPE:\npartial','SCOPE: fixed most of it','SCOPE: fix, except the writer',
  'SCOPE: full','SCOPES: partial','Scope of this: partial'])expect([o,scopeSaid(o)]).toEqual([o,null]);
 // One partial line outweighs any fix line, in either order.
 for(const o of ['SCOPE: fix\nSCOPE: partial','**SCOPE:** partial\nSCOPE: fix','SCOPE: fix\nSCOPE: fix\n- SCOPE: partial'])expect(scopeSaid(o)).toBe('partial');
});

// Publishes a task with this patch and output; returns the task and its pull request.
async function publishWith(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,patch:string,output='Done.'){
 const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
 await c.request('ready',{agents:1,projects:'all'});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await shipDraft(h,Number(a.task));
 const id=Number(a.task),branch=`kinetic/task-${id}`;
 const commit=gh.commits.get(gh.refs.get(`octo/project ${branch}`)??'');
 return {id,branch,pull:gh.pulls.find(p=>p.head===branch),commit};
}

for(const [name,patch,output,head] of [
 ['documentation only',readme,'Documented the reader.','Docs for #6'],
 ['tests only',added('test/empty.test.ts','test("empty",()=>{});'),'Added a regression.','Tests for #6'],
 ['a source change the agent calls partial',source,'The writer still needs work.\nSCOPE: partial','Part of #6'],
 ['a source change the agent calls partial in bold',source,'The writer still needs work.\n\n**SCOPE:** partial','Part of #6'],
 ['a source change the agent calls both, partial winning',source,'SCOPE: fix\nThe writer still needs work.\nSCOPE: partial','Part of #6'],
] as const)test(`an issue's pull request with ${name} does not close the issue`,async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const {id,pull,commit}=await publishWith(h,gh,patch,output);
  expect(pull!.title).toBe(`${head}: Crash on empty input`);
  expect(commit!.message.split('\n')[0]).toBe(`${head}: Crash on empty input`);
  for(const text of [pull!.title,pull!.body,commit!.message])expect(linkedIssues(text,0)).toEqual([]);
  expect(pull!.body).toContain('Partial work on #6');
  // Credit and identity stay: the trailer, the people credited, the marker and the branch.
  expect(commit!.message).toContain('Co-authored-by: alice <7+alice@users.noreply.github.com>');
  expect(pull!.body).toContain('[alice](https://github.com/alice)');
  expect(pull!.body).toContain(`<!-- kinetic:task:${id} -->`);
  expect(pull!.head).toBe(`kinetic/task-${id}`);
  expect(gh.comments.get('octo/project#6')??[]).toEqual([]);
  // The report came with the draft revision; its publication is said in the room.
  expect(roomOf(h,id)).toContain(`Draft revision 1 published as ${pull!.html_url}`);
  expect(reportOf(h,id)).not.toContain('**Note:**');
 }finally{await h.stop()}
});

test('a fix still closes the issue, also docs-only work the agent calls a fix',async()=>{
 for(const [patch,output] of [[source,'Fixed.'],[readme,'Fixed the typo.\nSCOPE: fix'],[readme,'Fixed the typo.\n\n**SCOPE:** fix'],[source,'Fixed.\nSCOPE: fixed most of it']] as const){
  const {gh}=world();
  const h=await startHub({fake:gh});
  try{
   await begin(h,gh);
   const {pull,commit}=await publishWith(h,gh,patch,output);
   expect(pull!.title).toBe('Fix #6: Crash on empty input');
   expect(commit!.message.split('\n')[0]).toBe('Fix #6: Crash on empty input');
   expect(pull!.body.split('\n')[0]).toBe('Fixes #6.');
   expect(linkedIssues(pull!.body,0)).toEqual([6]);
  }finally{await h.stop()}
 }
});

test('a retry of partial work keeps its branch and neutral references',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 try{
  await begin(h,gh);
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  const {id,branch}=await publishWith(h,gh,readme);
  const sha=gh.refs.get(`octo/project ${branch}`);
  for(let i=0;i<50&&h.hub.coord.task(id)!.published_at===null;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(gh.pulls).toHaveLength(1);
  expect(gh.pulls[0]!.title).toBe('Docs for #6: Crash on empty input');
  expect(gh.refs.get(`octo/project ${branch}`)).toBe(sha);
  expect(reportOf(h,id)).not.toContain('**Note:**');
  // Further work on the issue continues its draft (drafts.test.ts): no second pull request.
 }finally{await h.stop()}
});

test('partial work on a branch an earlier attempt left with a closing commit is reported, not rewritten',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  // The first try makes the branch, then fails to open the pull request; its commit is an older hub's "Fix #6".
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  const {id,branch,commit}=await publishWith(h,gh,readme);
  const sha=gh.refs.get(`octo/project ${branch}`)!;
  commit!.message='Fix #6: Crash on empty input\n\nKinetic fix task 1.';
  const token=createToken(h.db,'brain');
  // Existing branch, no pull request: the branch stays as it is; the pull request is neutral and says why.
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true});
  expect(gh.refs.get(`octo/project ${branch}`)).toBe(sha);
  expect(gh.commits.get(sha)!.message).toStartWith('Fix #6:');
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!;
  expect(pull.title).toBe('Docs for #6: Crash on empty input');
  expect(linkedIssues(pull.body,0)).toEqual([]);
  expect(pull.body).toContain('still has a closing keyword');
  expect(pull.body).toContain(`<!-- kinetic:task:${id} -->`);
  // Nothing public besides the pull request. (The room report was written when the first try failed:
  // one report per attempt, so the warning is in the pull request and the hub's log.)
  expect(gh.comments.get('octo/project#6')??[]).toEqual([]);

  // Existing pull request (its link and report lost): found again, not opened twice, and still reported.
  h.db.delete('event',{type:'room.message',subject:roomOfTask(h.db,id)});
  h.db.update('task',{id},{published_at:null,pull_url:null,comment_url:null});
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:pull.html_url});
  expect(gh.pulls).toHaveLength(1);
  expect(gh.refs.get(`octo/project ${branch}`)).toBe(sha);
  expect(h.hub.coord.task(id)!.scope).toBe('docs');
  expect(reportOf(h,id)).toContain('**Note:**');
  expect(reportOf(h,id)).toContain(`Proposed change: ${pull.html_url}`);
 }finally{await h.stop()}
});


test('binary golden fixtures count by their path: tests with them are tests, whether or not this hub can apply them',()=>{
 const issue=(patch:string,output:string|null=null)=>scopeOf({kind:'issue',patch,output});
 expect(issue(mixed)).toEqual({partial:true,what:'Tests'});
 // Refused by the publisher (another blob id), yet the same scope: the answer does not depend on the bytes.
 expect(issue(newBinaryDiff('test/golden/one.bin',one,{id:gitBlobId(two)})+cFile)).toEqual({partial:true,what:'Tests'});
 // A binary beside source is a fix; a binary outside tests and docs alone is not called partial.
 expect(issue(mixed+source)).toEqual({partial:false});
 expect(issue(newBinaryDiff('assets/logo.bin',one))).toEqual({partial:false});
 expect(issue(newBinaryDiff('docs/figure.bin',one)+readme)).toEqual({partial:true,what:'Docs'});
});

test('tests with binary fixtures by two contributors: neutral references, exact bytes and exact credit',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  // alice starts and is lost after a checkpoint; bob finishes.
  const alice=h.pairNode({login:'alice',id:7}),bob=h.pairNode({login:'bob',id:8});
  const a=await h.connect(alice);
  await a.request('ready',{agents:1,projects:'all'});
  const mine=await a.next('task.assign');
  await a.request('task.journal',{task:mine.task,attempt:mine.attempt,n:0,entries:[{type:'assistant'}]});
  await a.request('task.checkpoint',{task:mine.task,attempt:mine.attempt,n:0,patch:mixed});
  await a.close();
  const b=await h.connect(bob);
  await b.request('ready',{agents:1,projects:'all'});
  const theirs=await b.next('task.assign');
  expect(theirs.task).toBe(mine.task);
  await b.request('task.done',{task:theirs.task,attempt:theirs.attempt,output:'Added a regression with golden outputs; the writer is not fixed.',patch:mixed});
  await shipDraft(h,Number(theirs.task));
  const id=Number(theirs.task),branch=`kinetic/task-${id}`;
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!;
  expect(pull).toMatchObject({head:branch,base:'main',title:'Tests for #6: Crash on empty input'});
  expect(pull.body).toBe(['Partial work on #6 (tests only): merging it leaves the issue open.','',
   `Proposed by the coding agents of [alice](https://github.com/alice), [bob](https://github.com/bob) through Kinetic (task ${id}, role fix). Review it like any contribution.`,'',`<!-- kinetic:task:${id} -->`].join('\n'));
  const commit=gh.commits.get(gh.refs.get(`octo/project ${branch}`)!)!;
  expect(commit.message).toBe(['Tests for #6: Crash on empty input','',`Kinetic fix task ${id}, written by volunteer coding agents.`,'',
   'Co-authored-by: alice <7+alice@users.noreply.github.com>','Co-authored-by: bob <8+bob@users.noreply.github.com>'].join('\n'));
  for(const text of [pull.title,pull.body,commit.message])expect(linkedIssues(text,0)).toEqual([]);
  for(const [path,bytes] of [['test/golden/one.bin',one],['test/golden/two.bin',two]] as const){
   const at=gh.bytesAt('octo/project',branch,path)!;
   expect(at.bytes.equals(bytes)).toBe(true);
   expect(at).toMatchObject({sha:gitBlobId(bytes),mode:'100644'});
  }
  expect(gh.comments.get('octo/project#6')??[]).toEqual([]);
  expect(roomOf(h,id)).toContain(`Draft revision 1 published as ${pull.html_url}`);
  expect(reportOf(h,id)).not.toContain('**Note:**');
  // The issue stays open for a fix, and its labels are left as they were (labels ask for nothing since 1.5.0).
  expect(gh.items.get('octo/project')!.find(i=>i.number===6)!.labels).toEqual(['kinetic:fix']);
  expect(h.hub.coord.task(id)).toMatchObject({pull_url:pull.html_url,scope:'tests',publish_error:null});
 }finally{await h.stop()}
});

test('which paths are docs or tests: document names only bare or as documents, Swift Tests/, spec/ tests but not API specs',()=>{
 // A source file named like a document is code; the document itself is docs.
 for(const p of ['src/news.py','app/models/authors.rb','lib/changes.ts','src/changes.go','pkg/readme.go','src/history.rs','lib/contributing.js','doc/doc.go','docs/conf.py',
  'CLAUDE.md','AGENTS.md','.claude/skills/review/SKILL.md','.claude/commands/fix.md','prompts/review.md','src/skills/triage.md','.github/copilot-instructions.md',
  '.github/prompts/release.prompt.md','review.instructions.md','Makefile','requirements.txt','CMakeLists.txt'])expect([p,isDocPath(p)]).toEqual([p,false]);
 for(const p of ['NEWS.md','NEWS','README','README.rst','readme.txt','docs/CHANGES.txt','CHANGELOG','CHANGELOG.md','AUTHORS','HISTORY.org','CONTRIBUTING.adoc',
  '.github/CONTRIBUTING.md','docs/guide.md','doc/figure.png','Documentation/usage.txt','guide.mdx','pkg/notes.markdown'])expect([p,isDocPath(p)]).toEqual([p,true]);
 // Tests: directories in any case (Swift's Tests/), file names by convention, spec/ code and its fixtures.
 for(const p of ['Tests/KitTests/ParserTests.swift','Tests/KitTests/Resources/sample.json','Tests/LinuxMain.swift','Sources/Kit/ParserTests.swift','Test/Unit/IoTest.cs',
  'test/empty.c','tests/test_io.py','src/a.test.ts','pkg/io_test.go','src/test/java/IoTest.java','src/test/groovy/IoSpec.groovy','src/__tests__/io.js',
  'spec/io_spec.rb','spec/models/user_spec.rb','spec/support/helpers.rb','spec/spec_helper.rb','specs/io.js','src/app.spec.ts','web/io-spec.js',
  'spec/fixtures/openapi.yaml','spec/fixtures/users.json','spec/models/data/user.yml','tests/openapi.yaml','src/__snapshots__/a.test.ts.snap'])expect([p,isTestPath(p)]).toEqual([p,true]);
 // An API specification is not a test, under spec/ or named -spec; nor is source that merely says test.
 for(const p of ['spec/openapi.yaml','api/spec/v1.yaml','specs/schema.json','spec/api.proto','spec/schema.graphql','api-spec.yaml','openapi.spec.yaml',
  'spec/openapi.ts','spec/swagger.js','spec/README.md','src/testing.ts','src/contest.java','lib/attestation.rb','src/latest.py'])expect([p,isTestPath(p)]).toEqual([p,false]);
});

test('red/green: a source fix in files named like documents closes its issue; the documents themselves do not',()=>{
 const issue=(patch:string,output:string|null=null)=>scopeOf({kind:'issue',patch,output});
 for(const p of ['src/news.py','app/models/authors.rb','lib/changes.ts'])expect([p,issue(diff(p,'a','b'))]).toEqual([p,{partial:false}]);
 expect(issue(diff('src/news.py','a','b')+diff('NEWS.md','a','b'))).toEqual({partial:false});
 for(const p of ['NEWS.md','README','README.md','docs/CHANGES.rst'])expect([p,issue(diff(p,'a','b'))]).toEqual([p,{partial:true,what:'Docs'}]);
 // Swift's tests; an API spec change is a fix unless the agent says partial; a spec's fixture is a test.
 expect(issue(added('Tests/KitTests/ParserTests.swift','x')+added('Tests/KitTests/Resources/empty.json','{}'))).toEqual({partial:true,what:'Tests'});
 expect(issue(diff('spec/openapi.yaml','a','b'))).toEqual({partial:false});
 expect(issue(diff('spec/openapi.yaml','a','b'),'SCOPE: partial')).toEqual({partial:true,what:'Part'});
 expect(issue(diff('spec/openapi.yaml','a','b')+added('spec/requests/users_spec.rb','x'))).toEqual({partial:false});
 expect(issue(added('spec/requests/users_spec.rb','x')+added('spec/fixtures/users.json','{}'))).toEqual({partial:true,what:'Tests'});
 // Agent instructions in Markdown work as code; with a README they are still a fix.
 expect(issue(diff('.claude/skills/review/SKILL.md','a','b')+diff('README.md','a','b'))).toEqual({partial:false});
 // Docs and tests together stay partial; genuine docs or tests with SCOPE: fix close the issue.
 expect(issue(diff('NEWS.md','a','b')+added('Tests/KitTests/NewsTests.swift','x'))).toEqual({partial:true,what:'Docs and tests'});
 expect(issue(diff('NEWS.md','a','b'),'SCOPE: fix')).toEqual({partial:false});
 // A path with spaces, which git does not quote, still counts: a binary fixture under tests/.
 expect(issue(newBinaryDiff('tests/golden files/one.bin',one))).toEqual({partial:true,what:'Tests'});
 expect(issue(newBinaryDiff('src/golden files/one.bin',one)+cFile)).toEqual({partial:false});
});

test('a closing keyword inherited from a title is broken, the reference kept; only the generated "Fix #N" closes',()=>{
 const zw='\u200b',plain=(s:string)=>s.replaceAll(zw,'');
 for(const title of ['Fixes #6 regression','fix: #7 again','Closes octo/other#8','Resolved https://github.com/octo/project/issues/9 twice','FIXES #6, #7 and #8'])
  expect([title,plain(neutralTitle(title)),linkedIssues(neutralTitle(title),0)]).toEqual([title,title,[]]);
 // Words that only look like keywords, and keywords with no reference after them, stay as they are.
 for(const title of ['Prefix #6 handling','Fix the reader','Bugfix #6','Closed-form solver'])expect(neutralTitle(title)).toBe(title);
 const t={kind:'issue',number:6,title:'Fixes #6 regression, closes #7'} as any;
 const fix=references(t,{partial:false});
 expect(plain(fix.title)).toBe('Fix #6: Fixes #6 regression, closes #7');
 for(const text of [fix.title,fix.subject,fix.body])expect(linkedIssues(text,0)).toEqual([6]);
 for(const what of ['Docs','Tests','Docs and tests','Part'] as const){
  const r=references(t,{partial:true,what});
  expect(plain(r.title)).toEndWith(': Fixes #6 regression, closes #7');
  for(const text of [r.title,r.subject,r.body])expect([what,text,linkedIssues(text,0)]).toEqual([what,text,[]]);
 }
 // A pull request followed up, even a Kinetic one whose title is "Fix #5: ...": the follow-up closes nothing.
 const pr=references({kind:'pr',number:12,title:'Fix #5: Crash on empty input'} as any,{partial:false});
 expect(plain(pr.title)).toBe('Follow-up to #12: Fix #5: Crash on empty input');
 expect(plain(pr.subject)).toBe('Follow up on #12: Fix #5: Crash on empty input');
 for(const text of [pr.title,pr.subject,pr.body])expect(linkedIssues(text,0)).toEqual([]);
});

test('an issue titled with a closing keyword: partial work closes nothing, a fix closes only its issue',async()=>{
 for(const [patch,output,closes] of [[readme,'Documented.',[]],[source,'Fixed.',[6]]] as const){
  const {gh}=world();
  gh.items.get('octo/project')![0]!.title='Fixes #6 regression, closes #7';
  const h=await startHub({fake:gh});
  try{
   await begin(h,gh);
   const {pull,commit}=await publishWith(h,gh,patch,output);
   expect(pull!.title.replaceAll('\u200b','')).toBe(`${closes.length?'Fix':'Docs for'} #6: Fixes #6 regression, closes #7`);
   expect(commit!.message.split('\n')[0]).toBe(pull!.title);
   for(const text of [pull!.title,pull!.body,commit!.message])expect(linkedIssues(text,0)).toEqual([...closes]);
  }finally{await h.stop()}
 }
});

test('partial work stays partial after its patch is compacted: pr_status does not link the issue',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  await begin(h,gh);
  const {id,pull}=await publishWith(h,gh,readme);
  expect(h.hub.coord.task(id)!.scope).toBe('docs');
  // 31 days on, retention empties the patch the scope was read from.
  expect(prune(h.db,h.hub.store.now()+31*DAY).compacted).toBeGreaterThan(0);
  expect(h.hub.coord.task(id)).toMatchObject({patch:'',compacted:1,scope:'docs'});
  gh.items.get('octo/project')!.push({number:pull!.number,title:pull!.title,body:pull!.body,labels:[],user,pr:{head:gh.refs.get(`octo/project ${pull!.head}`)!,headRef:pull!.head}});
  const token=createToken(h.db,'brain');
  expect((await h.tool(token,'pr_status',{repo:'octo/project',number:pull!.number})).linked_issues).toEqual([]);
 }finally{await h.stop()}
});

test('a GitHub error while checking an earlier attempt\'s commit does not lose the pull request',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const {id,branch,pull}=await publishWith(h,gh,readme);
  h.db.delete('event',{type:'room.message',subject:roomOfTask(h.db,id)});
  h.db.update('task',{id},{published_at:null,pull_url:null,comment_url:null});
  gh.limits.fail={call:`GET /repos/octo/project/git/ref/heads/${branch}`,status:502,times:1};
  const token=createToken(h.db,'brain');
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:pull!.html_url});
  expect(gh.pulls).toHaveLength(1);
  expect(reportOf(h,id)).toContain(`Proposed change: ${pull!.html_url}`);
  expect(reportOf(h,id)).not.toContain('**Note:**');
 }finally{await h.stop()}
});

test('a force waiter cannot publish a replacement attempt; joined callers also revalidate',async()=>{
 const {gh}=world(),h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const id=await finish(h,readme.replace('-# Project','-# Missing'));
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)!.publish_error).toStartWith('Patch rejected: Hunk does not apply');
  const gate=gh.hold('GET /repos/octo/project/pulls?head=');
  const plain=h.hub.publish.republish(id);
  await gate.reached;
  const joined=h.hub.publish.republish(id),forced=h.hub.publish.republish(id,{force:true});
  h.db.update('task',{id},t=>({attempts:t.attempts+1,patch:readme,publish_error:null}));
  gate.release();
  const results=await Promise.allSettled([plain,joined,forced]);
  for(const r of results){
   expect(r.status).toBe('rejected');
   if(r.status==='rejected')expect(r.reason.message).toContain('changed');
  }
  expect(h.hub.coord.task(id)!.publish_error).toBeNull();
  expect(events(h,'task.republish')).toHaveLength(1);
  expect(events(h,'task.patch_rejected')).toHaveLength(1);
  expect(gh.pulls).toHaveLength(0);
  expect(gh.comments.size).toBe(0);
 }finally{await h.stop()}
});

test('a writer given on an issue whose draft is published continues the draft: no second pull request, its revision is a commit on the same branch',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch:source});
  await shipDraft(h,Number(a.task));
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!;
  gh.items.get('octo/project')!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user,pr:{head:gh.refs.get(`octo/project ${pull.head}`)!,headRef:pull.head}});
  // The lead gives the issue more work while that pull request is open: the writer starts from the draft.
  const again=h.hub.coord.open({repo:'octo/project',kind:'issue',number:6,ref:'main',role:'fix',title:'Crash on empty input'});
  const b=await c.next('task.assign');
  expect(Number(b.task)).toBe(again.id);
  expect(b).toMatchObject({patch:source,draft:{revision:1}});
  await c.request('task.done',{task:b.task,attempt:b.attempt,output:'Fixed again.',patch:source+readme});
  await h.hub.publish.idle();
  expect(gh.pulls).toHaveLength(1);
  expect(events(h,'task.publish_skipped')).toEqual([]);
  expect(h.hub.coord.task(again.id)).toMatchObject({pull_url:null,publish_error:null});
  expect(reportOf(h,again.id)).toContain('Draft revision 2');
  const r=await shipDraft(h,again.id);
  expect(r).toMatchObject({published:true,kind:'commit',revision:2,pull_url:gh.pulls[0]!.html_url});
  expect(gh.pulls).toHaveLength(1);
  expect(gh.fileAt('octo/project',gh.pulls[0]!.head,'README.md')).toBe('# Project!\n');
 }finally{await h.stop()}
});

for(const branch of ['absent','before publication','before force'])test(`gitlink deletion refused on moved head; branch: ${branch}`,async()=>{
 const {gh,head}=world(),h=await startHub({fake:gh});
 try{
  await begin(h,gh);
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign'),id=Number(a.task);
  const prepare=()=>{
   const name=`kinetic/task-${id}`;
   gh.refs.set(`octo/project ${name}`,head);
   gh.push('octo/project',name,{'README.md':'unrelated proposal\n'});
  };
  if(branch==='before publication')prepare();
  // As for a non-blob tree entry, the blob reader sees no file on either commit.
  gh.push('octo/project','main',{'README.md':'unrelated\n'});
  const patch='diff --git a/vendor/lib b/vendor/lib\ndeleted file mode 160000\nindex 1111111..0000000\n--- a/vendor/lib\n+++ /dev/null\n@@ -1 +0,0 @@\n-Subproject commit '+'1'.repeat(40)+'\n';
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Removed.',patch});
  await shipDraft(h,id);
  expect(events(h,'task.publish_skipped')).toEqual([]);
  expect(h.hub.coord.task(id)).toMatchObject({patch,publish_error:expect.stringMatching(/^Patch rejected: Unsupported gitlink.*vendor\/lib/),pull_url:null});
  expect(h.db.get('draft_revision',{task:id})).toMatchObject({patch});
  if(branch==='before force')prepare();
  expect(await h.hub.publish.republish(id,{force:true})).toMatchObject({published:false,rejected:expect.stringMatching(/Unsupported gitlink.*vendor\/lib/)});
  expect(gh.calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c))).toEqual([]);
 }finally{await h.stop()}
});
