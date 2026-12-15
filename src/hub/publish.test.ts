import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';
import {references,scopeOf,scopeSaid} from './publish';
import {linkedIssues} from './prs';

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

// Partial work on an issue (only docs, only tests, or SCOPE: partial) names the issue without closing it.
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const added=(path:string,line:string)=>`diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;
const source=diff('src/deep/a.ts','export const a=1;','export const a=2;');

test('the scope of an issue task: docs or tests only, or what its final message says',()=>{
 const issue=(patch:string,output:string|null=null)=>scopeOf({kind:'issue',patch,output});
 expect(issue(source)).toEqual({partial:false});
 expect(issue(readme)).toEqual({partial:true,what:'Docs'});
 expect(issue(added('docs/reader.c','int x;'))).toEqual({partial:true,what:'Docs'});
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
 await h.hub.publish.idle();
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
  await h.hub.start();
  const {id,pull,commit}=await publishWith(h,gh,patch,output);
  expect(pull!.title).toBe(`${head}: Crash on empty input`);
  expect(commit!.message.split('\n')[0]).toBe(`${head}: Crash on empty input`);
  for(const text of [pull!.title,pull!.body,commit!.message])expect(linkedIssues(text,0)).toEqual([]);
  expect(pull!.body).toContain('Partial work on #6');
  // Credit and identity stay: the trailer, the people credited, the marker and the branch.
  expect(commit!.message).toContain('Co-authored-by: alice <7+alice@users.noreply.github.com>');
  expect(pull!.body).toContain('@alice');
  expect(pull!.body).toContain(`<!-- kinetic:task:${id} -->`);
  expect(pull!.head).toBe(`kinetic/task-${id}`);
  const comment=gh.comments.get('octo/project#6')!;
  expect(comment).toHaveLength(1);
  expect(comment[0]!.body).not.toContain('**Note:**');
 }finally{await h.stop()}
});

test('a fix still closes the issue, also docs-only work the agent calls a fix',async()=>{
 for(const [patch,output] of [[source,'Fixed.'],[readme,'Fixed the typo.\nSCOPE: fix'],[readme,'Fixed the typo.\n\n**SCOPE:** fix'],[source,'Fixed.\nSCOPE: fixed most of it']] as const){
  const {gh}=world();
  const h=await startHub({fake:gh});
  try{
   await h.hub.start();
   const {pull,commit}=await publishWith(h,gh,patch,output);
   expect(pull!.title).toBe('Fix #6: Crash on empty input');
   expect(commit!.message.split('\n')[0]).toBe('Fix #6: Crash on empty input');
   expect(pull!.body.split('\n')[0]).toBe('Fixes #6.');
   expect(linkedIssues(pull!.body,0)).toEqual([6]);
  }finally{await h.stop()}
 }
});

test('a retry of partial work keeps its branch and neutral references; partial work does not count as fixed elsewhere',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh,publish:{delays:[30,30,30,30]}});
 try{
  await h.hub.start();
  gh.limits.fail={call:'POST /repos/octo/project/pulls',status:502,times:1};
  const {id,branch}=await publishWith(h,gh,readme);
  const sha=gh.refs.get(`octo/project ${branch}`);
  for(let i=0;i<50&&h.hub.coord.task(id)!.published_at===null;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
  expect(gh.pulls).toHaveLength(1);
  expect(gh.pulls[0]!.title).toBe('Docs for #6: Crash on empty input');
  expect(gh.refs.get(`octo/project ${branch}`)).toBe(sha);
  expect(gh.comments.get('octo/project#6')![0]!.body).not.toContain('**Note:**');
  // A newer fix of the same issue, resumed at start, is not skipped because of the partial pull request.
  const other=h.hub.coord.open({repo:'octo/project',kind:'issue',number:6,ref:'main',role:'fix2',title:'again'});
  h.db.run("UPDATE task SET state='done',patch=?,output='Fixed.',ended_at=?,publish_tries=1 WHERE id=?",[source,h.hub.store.now(),other.id]);
  await h.hub.publish.pending();
  expect(events(h,'task.publish_skipped')).toEqual([]);
  expect(h.hub.coord.task(other.id)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
  expect(gh.pulls.at(-1)!.title).toBe('Fix #6: again');
  // Now a fix is open: further work on the issue is skipped as fixed elsewhere.
  const third=h.hub.coord.open({repo:'octo/project',kind:'issue',number:6,ref:'main',role:'fix3',title:'once more'});
  h.db.run("UPDATE task SET state='done',patch=?,output='Fixed.',ended_at=?,publish_tries=1 WHERE id=?",[source,h.hub.store.now(),third.id]);
  await h.hub.publish.pending();
  expect(events(h,'task.publish_skipped')).toEqual([{subject:String(third.id),reason:'fixed-elsewhere',detail:expect.stringContaining(`Task ${other.id}`)}]);
 }finally{await h.stop()}
});

test('partial work on a branch an earlier attempt left with a closing commit is reported, not rewritten',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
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
  let comments=gh.comments.get('octo/project#6')!;
  expect(comments).toHaveLength(1);
  expect(comments[0]!.body).toContain('**Note:**');
  expect(linkedIssues(comments[0]!.body,0)).toEqual([]);

  // Existing pull request (its comment lost): found again, not opened twice, and still reported.
  gh.comments.set('octo/project#6',[]);
  h.db.run('UPDATE task SET published_at=NULL,pull_url=NULL,comment_url=NULL WHERE id=?',[id]);
  expect(await h.tool(token,'task_republish',{task:String(id)})).toMatchObject({published:true,pull_url:pull.html_url});
  expect(gh.pulls).toHaveLength(1);
  expect(gh.refs.get(`octo/project ${branch}`)).toBe(sha);
  comments=gh.comments.get('octo/project#6')!;
  expect(comments).toHaveLength(1);
  expect(comments[0]!.body).toContain('**Note:**');
  expect(comments[0]!.body).toContain(`<!-- kinetic:task:${id} -->`);
 }finally{await h.stop()}
});
