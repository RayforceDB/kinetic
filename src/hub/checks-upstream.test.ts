import {expect,test} from 'bun:test';
import {checksUpstream,checkoutCommit,logScanner,type ActionJob} from './checks-upstream';
import {ipcLog,ipcPatch,merge} from './fixtures/ipc';
import {logTail,type CheckFinding} from './pull-rounds';

const head='a'.repeat(40),tested='b'.repeat(40),target='c'.repeat(40),later='d'.repeat(40);
const compare=`/compare/${tested}...${target}`;
function incident(){
 const check:CheckFinding={kind:'check',source:'check_run',name:'macOS',label:'C1',conclusion:'failure',url:null,
  summary:'',log:'FAIL expired_unsent_queued test/test_ipc.c:12563 frames 0 vs 2'};
 const pr={changedFiles:0,headRefOid:head,baseRefName:'dev',baseRef:{target:{oid:target}}};
 const action:ActionJob={id:7,checkout:merge};
 const object={oid:merge,parents:{nodes:[{oid:tested},{oid:head}]}};
 const job={id:7,run_id:42,run_attempt:2,head_sha:head,conclusion:'failure',steps:[{name:'Run actions/checkout@v4',conclusion:'success'}]};
 const run={id:42,run_attempt:2,event:'pull_request',head_sha:head,pull_requests:[{head:{sha:head},number:8,base:{ref:'dev',sha:target,repo:{id:1}}}]};
 const file={filename:'test/test_ipc.c',status:'modified',patch:'@@ -12562,2 +12562,2 @@ static test_result_t test_ipc_send_cb_expired_unsent_queued(void) {\n-    queue();\n+    partial_write();\n     TEST_ASSERT_EQ_I(frames, 2);'};
 const diff={status:'ahead',merge_base_commit:{sha:tested},base_commit:{sha:tested},total_commits:1,commits:[{sha:target}],files:[file]};
 const data:Record<string,unknown>={'/actions/jobs/7':job,'/actions/runs/42/attempts/2':run,[compare]:diff};
 const calls:string[]=[];
 const ask=(before?:(path:string)=>void)=>checksUpstream('a/b',8,head,[check],new WeakMap([[check,action]]),async path=>{
  calls.push(path);
  before?.(path);
  return {status:data[path]?200:404,body:data[path]};
 },async(_query,v)=>{
  calls.push('snapshot');
  before?.('snapshot');
  return {repository:{pullRequest:structuredClone(pr),object:v.merge===merge?object:null,databaseId:1}};
 });
 return {pr,object,action,job,run,check,diff,file,calls,data,ask};
}

test('the job checkout supplies the tested target, never the current base or a draft parent',async()=>{
 const w=incident();
 expect(await w.ask()).toContain('integration first');
 expect(w.calls).toEqual(['snapshot','/actions/jobs/7','/actions/runs/42/attempts/2',compare,'snapshot']);
 for(const change of [
  (x:typeof w)=>x.action.checkout=later,
  (x:typeof w)=>x.object.parents.nodes.reverse(),
  (x:typeof w)=>x.object.parents.nodes.pop(),
  (x:typeof w)=>x.object.parents.nodes.push({oid:later}),
  (x:typeof w)=>x.object.parents.nodes[0]!.oid='',
  (x:typeof w)=>x.pr.baseRef.target.oid='',
  (x:typeof w)=>x.run.pull_requests[0]!.base.sha='',
  (x:typeof w)=>x.run.pull_requests.splice(0),
  (x:typeof w)=>x.run.run_attempt++,
  (x:typeof w)=>x.job.head_sha=later,
  (x:typeof w)=>x.job.steps.splice(0),
  (x:typeof w)=>x.job.steps[0]!.conclusion='failure',
  (x:typeof w)=>x.run.pull_requests[0]!.base.ref='other',
  (x:typeof w)=>x.run.pull_requests[0]!.base.repo={id:2},
  (x:typeof w)=>x.run.pull_requests[0]!.head={sha:later},
 ]){
  const x=incident();
  change(x);
  expect(await x.ask()).toContain('unknown');
  expect(x.calls).not.toContain(compare);
 }
});

test('same file, nearby context or ambiguous failures alone do not identify a correction',async()=>{
 const {patch}=incident().file;
 for(const other of [
  '',
  patch.replace('test_ipc_send_cb_expired_unsent_queued','another_test'),
  patch.replace('12562','12558'),
  patch.replace('    queue();','}'),
  patch.replace('-    queue();\n+    partial_write();','     queue();'),
  patch.replace('-    queue();\n+    partial_write();','-    // old comment\n+    // new comment'),
  patch.replace('12562,2','12562,3'), // truncated hunk
 ]){
  const w=incident();
  w.file.patch=other;
  expect(await w.ask()).not.toContain('correction');
 }
 const w=incident();
 w.check.log+='\nFAIL other test/test_ipc.c:1234';
 expect(await w.ask()).toContain('unknown');
 expect(w.calls).toHaveLength(0);
});

test('missing or disconnected history is unknown, distinct from a complete comparison without overlap',async()=>{
 for(const change of [
  (w:ReturnType<typeof incident>)=>delete w.data[compare],
  (w:ReturnType<typeof incident>)=>w.diff.merge_base_commit.sha=later,
  (w:ReturnType<typeof incident>)=>w.diff.status='diverged',
  (w:ReturnType<typeof incident>)=>w.diff.total_commits++,
  (w:ReturnType<typeof incident>)=>w.diff.files=Array(300).fill(w.file),
 ]){
  const w=incident();
  change(w);
  expect(await w.ask()).toContain('unknown');
 }
 const w=incident();
 w.diff.files=[];
 expect(await w.ask()).toContain('No overlap');
});

test('a later revert, stale target or changed PR head invalidates the suggestion',async()=>{
 const w=incident();
 w.diff.commits.unshift({sha:later});
 w.diff.total_commits++;
 w.diff.files=[];
 w.data[`/commits/${later}`]={sha:later,files:[w.file]};
 expect(await w.ask()).not.toContain('correction');
 expect(w.calls).not.toContain(`/commits/${later}`);
 const moved=incident();
 expect(await moved.ask(path=>{if(path===compare)moved.pr.baseRef.target.oid=later})).toContain('unknown');
 const pushed=incident();
 expect(await pushed.ask(path=>{if(path===compare)pushed.pr.headRefOid=later})).toBeNull();
 const stale=incident();
 stale.pr.headRefOid=later;
 expect(await stale.ask()).toBeNull();
});

test('commit attribution has a hard request budget, no retries and a deadline',async()=>{
 for(const count of [4,5]){
  const w=incident();
  for(let i=1;i<count;i++){
   const sha=String(i).repeat(40);
   w.diff.commits.unshift({sha});
   w.data[`/commits/${sha}`]={sha,files:i===1?[w.file]:[]};
  }
  w.diff.total_commits=count;
  w.data[`/commits/${target}`]={sha:target,files:[]};
  const text=await w.ask();
  if(count===4)expect(text).toContain('/commit/'+'1'.repeat(40));
  else expect(text).toContain('unknown');
  expect(w.calls.length).toBeLessThanOrEqual(9);
 }
 const w=incident();
 expect(await w.ask(()=>{throw Error('offline')})).toContain('unknown');
 expect(w.calls).toHaveLength(1);
 const pending=checksUpstream('a/b',8,head,[w.check],new WeakMap([[w.check,w.action]]),async()=>({status:404,body:null}),()=>new Promise(()=>{}),5);
 expect(await pending).toContain('unknown');
});

test('Rayforce reports the test name immediately before its assertion',async()=>{
 const w=incident();
 w.check.log=ipcLog;
 w.file.patch=ipcPatch;
 expect(await w.ask()).toContain('correction to test_ipc_send_cb_expired_unsent_queued');
});

const [helper,fixture]=ipcPatch.split(/\n(?=@@ )/) as [string,string];
const after='@@ -12600 +12627 @@ static void other(void) {\n-    old();\n+    new();';
for(const [position,patch] of [
 ['first',fixture+'\n'+after],
 ['middle',ipcPatch+'\n'+after],
 ['last',ipcPatch],
 ['after a malformed hunk',fixture.replace('12526','12426')+'\n?\n'+fixture],
] as const)test('the IPC hunk can be '+position,async()=>{
 const w=incident();
 w.check.log=ipcLog;
 w.file.patch=patch;
 expect(await w.ask()).toContain('integration first');
});

test('duplicate locations in the summary are one failure',async()=>{
 const w=incident();
 w.file.patch=ipcPatch;
 w.check.log=ipcLog+'\n'+ipcLog;
 w.check.summary='./test/test_ipc.c:12563';
 expect(await w.ask()).toContain('integration first');
});

test('wrong names, unrelated edits and malformed hunks cannot supply evidence',async()=>{
 for(const patch of [helper,fixture.replace('ipc_send_cb','other'),fixture.replace('test_ipc','test_other_ipc'),
  fixture.replace('+12536','+0'),fixture.replace(',62',',61'),
  fixture+'\n?',fixture.replace('     TEST_ASSERT(acc, "request accepted behind a queued publication");',' }'),
  helper+'\n@@ -12563 +12573 @@ static void test_ipc_send_cb_expired_unsent_queued(void) {\n     TEST_ASSERT_EQ_I(frames, 2);']){
  const w=incident();
  w.check.log=ipcLog;
  w.file.patch=patch;
  expect(await w.ask()).not.toContain('correction');
 }
});

test('the PR must leave the failing file alone, including renames and incomplete lists',async()=>{
 for(const files of [[{filename:'test/test_ipc.c',status:'modified',patch:'@@ -1 +1,2 @@\n a\n+b'}],
  [{filename:'other.c',status:'renamed',previous_filename:'test/test_ipc.c'}],[],null]){
  const w=incident();
  w.pr.changedFiles=1;
  w.data['/pulls/8/files?per_page=100']=files;
  expect(await w.ask()).not.toContain('correction');
 }
});

test('checks without an assertion do not add a fixture disclaimer or spend reads',async()=>{
 const w=incident();
 w.check.log='lint failed';
 expect(await w.ask()).not.toContain('fixture');
 expect(w.calls).toEqual([]);
});

test('a different location or conflicting runner name stays ambiguous',async()=>{
 for(const summary of [ipcLog.replace('12563','12564'),ipcLog.replace('ipc/send_cb','ipc/recv_cb')]){
  const w=incident();
  w.check.log=ipcLog;
  w.check.summary=summary;
  w.file.patch=ipcPatch;
  expect(await w.ask()).toContain('unknown');
  expect(w.calls).toEqual([]);
 }
});

test('the PR file list shares the nine reads with attribution and the final head check',async()=>{
 for(const count of [3,4]){
  const w=incident();
  w.pr.changedFiles=1;
  w.data['/pulls/8/files?per_page=100']=[{filename:'src/query.c',status:'modified'}];
  w.diff.total_commits=count;
  for(let i=1;i<count;i++){
   const sha=String(i).repeat(40);
   w.diff.commits.unshift({sha});
   w.data[`/commits/${sha}`]={sha,files:[]};
  }
  w.data[`/commits/${target}`]={sha:target,files:[w.file]};
  const text=await w.ask();
  if(count===3)expect(text).toContain('integration first');
  else expect(text).toContain('unknown');
  expect(w.calls.length).toBeLessThanOrEqual(9);
  expect(w.calls.at(-1)).toBe('snapshot');
 }
});

test('mutable PR associations alone cannot identify a tested parent',async()=>{
 const w=incident();
 w.run.pull_requests[0]!.base.sha=tested;
 w.action.checkout=undefined;
 expect(await w.ask()).toContain('unknown');
 expect(w.calls).toEqual(['/pulls/8']);
});

test('a verified unchanged target needs no comparison',async()=>{
 const w=incident();
 w.pr.baseRef.target.oid=tested;
 expect(await w.ask()).toContain('No change on the target since the tested commit.');
 expect(w.calls).toEqual(['snapshot','/actions/jobs/7','/actions/runs/42/attempts/2','snapshot']);
});

test('checkout evidence needs a single actions/checkout step and its resolved SHA',()=>{
 const log='##[group]Run actions/checkout@v6\n[command]/usr/bin/git log -1 --format=%H\n'+merge+'\n';
 expect(checkoutCommit(log)).toBe(merge);
 for(const other of [log+log,log.replace(merge,'abc'),log.replace('actions/checkout','other/action'),
  log.replace('[command]','##[group]Run tests\n[command]'),merge+'\n'])expect(checkoutCommit(other)).toBeUndefined();
});

test('a later checkout outside the log prefix makes the tested merge uncertain',async()=>{
 const w=incident();
 w.job.steps.push(w.job.steps[0]!);
 expect(await w.ask()).not.toContain('correction');
});

test('missing checkout evidence still suppresses a superseded head',async()=>{
 const w=incident();
 w.action.checkout=undefined;
 w.pr.headRefOid=later;
 w.data['/pulls/8']={head:{sha:later}};
 expect(await w.ask()).toBeNull();
});

const crash='  ipc/other/crashes      FAIL\n          timed out after 30s';
for(const [where,log,summary] of [
 ['before',crash+'\n'+ipcLog,''],
 ['after',ipcLog+'\n'+crash,''],
 ['in the summary',ipcLog,crash],
 ['as a generic marker',ipcLog,'FAIL crashes'],
 ['beside an inline diagnostic','fail expired_unsent_queued test/test_ipc.c:12563',crash],
] as const)test('a location-less failure '+where+' makes the IPC job ambiguous',async()=>{
 const w=incident();
 w.check.log=log;
 w.check.summary=summary;
 w.file.patch=ipcPatch;
 const note=await w.ask();
 expect(note).not.toContain('correction');
 for(const s of ['crashes','expired_unsent_queued','unknown','CI remains red. Integration is unverified.'])expect(note).toContain(s);
 expect(w.calls).toEqual([]);
});

// The log as pull-rounds reads it: streamed in small chunks through the scanner, with only the tail kept.
function streamed(w:ReturnType<typeof incident>,log:string,partial=false){
 const scanner=logScanner(),bytes=new TextEncoder().encode(log);
 for(let i=0;i<bytes.length;i+=7)scanner.scan(bytes.subarray(i,i+7));
 w.check.log=logTail(log);
 w.action.facts=scanner.facts(!partial,w.check.log!==logTail(log,Infinity,Infinity));
 w.file.patch=ipcPatch;
}
const passes=(n:number)=>Array.from({length:n},(_,i)=>`  ipc/basic/case_${i}                    PASS`).join('\n');
const summary=(failed:number)=>`\n\x1b[1m=== ${100-failed} of 100 passed (0 skipped, ${failed} failed) in 9.1 s ===\x1b[0m`;
const earlier='  ipc/connect/refused                    FAIL\n          test/test_ipc.c:100: refused != 1  (got 0, expected 1)';

test('an earlier failure outside the tail rules out the IPC correction',async()=>{
 const w=incident();
 streamed(w,earlier+'\n'+passes(100)+'\n'+ipcLog+summary(2));
 expect(w.check.log).not.toContain('test_ipc.c:100');
 const note=await w.ask();
 expect(note).not.toContain('correction');
 for(const s of ['ipc/connect/refused','expired_unsent_queued','unknown','CI remains red. Integration is unverified.'])expect(note).toContain(s);
 expect(w.calls).toEqual([]);
 // The runner's count alone, or the earlier failure alone, is enough.
 for(const log of [passes(100)+'\n'+ipcLog+summary(2),earlier+'\n'+passes(100)+'\n'+ipcLog+summary(1)]){
  const x=incident();
  streamed(x,log);
  expect(await x.ask()).toContain('unknown');
  expect(x.calls).toEqual([]);
 }
});

test('a truncated log without a reliable count of one failure stays unknown',async()=>{
 for(const [log,partial] of [
  [passes(100)+'\n'+ipcLog,false], // no summary: a crash or a cut run may hide failures
  [passes(100)+'\n'+ipcLog+summary(1)+summary(1),false], // two runs, two failures
  [passes(100)+'\n'+ipcLog+summary(1),true], // the read stopped before the log's end
 ] as const){
  const w=incident();
  streamed(w,log,partial);
  expect(await w.ask()).toContain('unknown');
  expect(w.calls).toEqual([]);
 }
 const short=incident();
 streamed(short,ipcLog+summary(2));
 expect(short.action.facts!.truncated).toBe(false);
 expect(await short.ask()).toContain('unknown');
});

test('a single verified IPC failure in a long log keeps the targeted suggestion',async()=>{
 for(const log of [
  'x'.repeat(10000)+'\n'+passes(100)+'\n'+ipcLog+summary(1),
  '2026-12-26T19:18:31.0000000Z '+passes(100).replaceAll('\n','\r\n')+'\r\n'+ipcLog+summary(1)+'\n',
  ipcLog,
 ]){
  const w=incident();
  streamed(w,log);
  const note=await w.ask();
  expect(note).toContain('correction to test_ipc_send_cb_expired_unsent_queued');
  expect(note).toContain('integration first');
 }
});

test('the scanner keeps bounded facts however long the log',()=>{
 const scanner=logScanner();
 for(let i=0;i<50;i++)scanner.scan(new TextEncoder().encode(`  ipc/t/case_${i}   FAIL\n   test/test_ipc.c:${i+1}: no\n`+summary(i+1).slice(1)+'\n'));
 scanner.scan(new TextEncoder().encode('y'.repeat(100000)+'  ipc/long/line   FAIL'));
 const facts=scanner.facts(true,true);
 expect(facts.failures).toHaveLength(3);
 expect(facts.locations).toHaveLength(3);
 expect(facts.summaries).toEqual([1,2,3]);
 expect(facts.failures).not.toContain('ipc/long/line');
});
