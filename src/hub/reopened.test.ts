import {test,expect} from 'bun:test';
import {oneOf} from './rdb';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// Reopened after a fix (issue #108, HUB.md, Fixed elsewhere): a Kinetic pull request that fixed an issue was
// merged, the issue was reopened with a new goal, and the new reviewed draft was blocked for good as
// fixed-elsewhere (RayforceDB/rayforce#3029, reopened after #3030 documented the old answer). An operator waives
// that one merged pull request for that one draft after that reopen; everything else keeps blocking.

const repo='octo/project',user={id:42,login:'maintainer'},bot={id:99,login:'kinetic[bot]'};
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string,public:number}>('event',{type},{order:'seq',cols:['subject','data','public']})
 .map(e=>({subject:e.subject,public:Number(e.public),...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const docs=diff('README.md','# Project','# Project: a null casts to true');
const runtime=diff('src/a.ts','export const a=1;','export const a=2;');
const runtime2=runtime+diff('README.md','# Project','# Project!');
const pull=(n:number)=>`https://github.com/${repo}/pull/${n}`;
type Row={id:number,scope:string|null,pull_url:string|null,merged_at:number|null,closed_at:number|null,state:string};
const row=(h:StartedHub,id:number)=>h.db.get<Row>('task',{id},{cols:['id','scope','pull_url','merged_at','closed_at','state']})!;
const issue=(gh:ReturnType<typeof fakeGitHub>)=>gh.items.get(repo)!.find(i=>i.number===6)!;

async function next(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await h.hub.publish.idle();
 await Bun.sleep(20);
 return {task:Number(a.task),role:String(a.role?.name??a.role)};
}
// A writer's revision and the review the rules give on it.
async function reviewed(h:StartedHub,c:BusClient,patch:string,verdict='approve'){
 const w=await next(h,c,'Changed it.\nSCOPE: fix',patch);
 const r=await next(h,c,`Checked.\nRAN: bun test, 3 pass\nVERDICT: ${verdict}`);
 expect([w.role,r.role]).toEqual(['fix','review']);
 return {writer:w.task,review:r.task};
}
const closeIssue=async(h:StartedHub,gh:ReturnType<typeof fakeGitHub>)=>{issue(gh).state='closed';await h.webhook('issues',gh.payload('closed',repo,6))};
const reopenIssue=async(h:StartedHub,gh:ReturnType<typeof fakeGitHub>)=>{issue(gh).state='open';await h.webhook('issues',gh.payload('reopened',repo,6,{sender:{id:42,login:'maintainer'}}))};

// #3030: a docs writer's fix of issue #6, reviewed and published by Kinetic as pull request #1000, then merged on
// GitHub (closing the issue unless closes is false). reopenFirst: the issue was closed and reopened before that merge.
async function world(o:{closes?:boolean,reopenFirst?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'(as \'bool 0Ni) returns true',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],publish:{delays:[30,30,30,30]}});
 h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
 await h.hub.start();
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 const lead=createToken(h.db,'morsel',Date.now(),'brain'),operator=createToken(h.db,'boss-token',Date.now(),'operator');
 await give(h,repo,6,'fix');
 const first=await reviewed(h,c,docs);
 expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Review approved the documentation.'})).toMatchObject({published:true,task:String(first.writer)});
 await h.hub.publish.idle();
 const fixed=first.writer,branch=`kinetic/task-${fixed}`;
 expect(row(h,fixed)).toMatchObject({pull_url:pull(1000),scope:'fix'});
 if(o.reopenFirst){await closeIssue(h,gh);await reopenIssue(h,gh)}
 gh.items.get(repo)!.push({number:1000,title:'Fix #6',labels:[],user:bot,state:'closed',body:`Fixes #6.\n\n<!-- kinetic:task:${fixed} -->`,pr:{head:gh.refs.get(`${repo} ${branch}`)!,headRef:branch,merged:true}});
 await h.webhook('pull_request',gh.payload('closed',repo,1000));
 expect(row(h,fixed).merged_at).not.toBeNull();
 // GitHub's timeline of the issue names the merged pull request that says it fixes it.
 gh.timelines.set(`${repo}#6`,[{event:'cross-referenced',source:{issue:{number:1000,state:'closed',body:`Fixes #6.\n\n<!-- kinetic:task:${fixed} -->`,html_url:pull(1000),
  pull_request:{merged_at:'2026-12-01T00:00:00Z'},repository:{full_name:repo}}}}]);
 if(o.closes!==false)await closeIssue(h,gh);
 return {gh,h,c,lead,operator,fixed};
}
const waive=(h:StartedHub,token:string,task:number,a:Record<string,unknown>={})=>
 h.tool(token,'draft_waive',{task:String(task),pull_url:pull(1000),why:'Reopened: the maintainers want the cast changed, which #1000 only documented.',...a});
const written=(h:StartedHub)=>h.db.count('event',{type:oneOf(['draft.waived','action.draft_waive'])});

test('#3029/#3030: a merged scope-fix pull request, a reopen, a new reviewed draft: blocked until an operator waives it, then published once',async()=>{
 const {gh,h,c,lead,operator,fixed}=await world();
 try{
  await reopenIssue(h,gh);
  await give(h,repo,6,'fix');
  const second=await reviewed(h,c,runtime);
  // As on the hub: approved, and blocked for good by the merged documentation fix.
  const before=await h.tool(lead,'draft_status',{repo,number:6});
  expect(before.ready).toBe(false);
  expect(before.blockers).toEqual([{kind:'fixed-elsewhere',task:String(fixed),pull_url:pull(1000),pull_state:'merged',scope:'fix',detail:expect.stringContaining(`task ${fixed}'s pull request ${pull(1000)} (merged, scope fix)`)}]);
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'})).rejects.toThrow(`${pull(1000)} (merged, scope fix) already fixes ${repo}#6`);
  expect(gh.pulls).toHaveLength(1);

  // The operator waives it: one write, private, audited, said in the issue's room; nothing else changes.
  const prior=row(h,fixed),writes=()=>gh.calls.filter(c=>!c.startsWith('GET ')).length,calls=writes();
  const w=await waive(h,operator,fixed);
  expect(w).toMatchObject({repo,number:6,task:String(fixed),pull_url:pull(1000),remaining:[],by:{token:'boss-token',scope:'operator'},
   merged:{seq:expect.any(Number),at:prior.merged_at},reopened:{seq:expect.any(Number),by:'maintainer'}});
  const ev=events(h,'draft.waived')[0];
  expect(ev.reopened.seq).toBeGreaterThan(ev.merged.seq);
  const audit=events(h,'action.draft_waive');
  expect(audit).toEqual([expect.objectContaining({subject:`${repo}#6`,public:0,task:String(fixed),pull_url:pull(1000),why:expect.stringContaining('Reopened'),
   by:{token:'boss-token',scope:'operator'},merged:ev.merged,reopened:ev.reopened})]);
  expect(events(h,'draft.waived')).toEqual(audit);
  expect(events(h,'room.message').filter(m=>m.subject==='#octo/project/6'&&m.text.includes('no longer blocks publishing the draft'))).toHaveLength(1);
  expect(row(h,fixed)).toEqual(prior);
  expect(writes()).toBe(calls);

  const after=await h.tool(lead,'draft_status',{repo,number:6});
  expect(after).toMatchObject({ready:true,blockers:[],waiver:{task:String(fixed),pull_url:pull(1000)}});
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved after the reopen.'});
  await h.hub.publish.idle();
  expect(out).toMatchObject({published:true,kind:'pull_request',task:String(second.writer)});
  expect(gh.pulls).toHaveLength(2);
  expect(gh.pulls[1]!.body).toContain('Fixes #6');
  expect(row(h,second.writer)).toMatchObject({pull_url:gh.pulls[1]!.html_url,scope:'fix'});
  expect(row(h,fixed)).toEqual(prior);
  // Published: the waiver is over, and a draft that is published is never waived.
  await expect(waive(h,operator,fixed)).rejects.toThrow('only a draft not published yet');
  expect(written(h)).toBe(2);
 }finally{await h.stop()}
});

test('the waiver is refused with nothing written: no reopen after the merge, a reopen before it, an open fix, another pull request, no merge on record, a closed draft, twice',async()=>{
 // Merged without closing the issue, and never reopened: blocked, refused.
 {
  const {gh,h,c,lead,operator,fixed}=await world({closes:false});
  try{
   await give(h,repo,6,'fix');
   await reviewed(h,c,runtime);
   const s=await h.tool(lead,'draft_status',{repo,number:6});
   expect(s.blockers).toEqual([expect.objectContaining({kind:'fixed-elsewhere',pull_url:pull(1000),pull_state:'merged'})]);
   await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'})).rejects.toThrow('already fixes');
   await expect(waive(h,operator,fixed)).rejects.toThrow('recorded no reopen');
   expect(written(h)).toBe(0);
   expect(gh.pulls).toHaveLength(1);
  }finally{await h.stop()}
 }
 // Closed and reopened before the merge, not after: refused.
 {
  const {h,c,operator,fixed}=await world({closes:false,reopenFirst:true});
  try{
   await give(h,repo,6,'fix');
   await reviewed(h,c,runtime);
   await expect(waive(h,operator,fixed)).rejects.toThrow('its latest reopen came before the merge');
   expect(written(h)).toBe(0);
  }finally{await h.stop()}
 }
 const {gh,h,c,lead,operator,fixed}=await world();
 try{
  await reopenIssue(h,gh);
  await give(h,repo,6,'fix');
  await reviewed(h,c,runtime);
  // Another Kinetic pull request on the issue, open: never waived; and one merged with no merge on record.
  const other=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Other'});
  h.db.update('task',{id:other.id},{state:'done',patch:runtime,output:'Done.',pull_url:pull(1001),scope:'fix',published_at:1,ended_at:1});
  await expect(waive(h,operator,other.id,{pull_url:pull(1001)})).rejects.toThrow('is open');
  h.db.update('task',{id:other.id},{merged_at:5});
  await expect(waive(h,operator,other.id,{pull_url:pull(1001)})).rejects.toThrow('no record of');
  h.db.update('task',{id:other.id},{closed_at:6});
  // Not the task's pull request; invalid input.
  await expect(waive(h,operator,fixed,{pull_url:pull(1001)})).rejects.toThrow(`is ${pull(1000)}, not ${pull(1001)}`);
  await expect(waive(h,operator,fixed,{why:' '})).rejects.toThrow('why is');
  await expect(waive(h,operator,fixed,{pull_url:'https://example.com/x'})).rejects.toThrow('pull_url is');
  expect(written(h)).toBe(0);

  // Two at once: exactly one is written.
  const both=await Promise.allSettled([waive(h,operator,fixed),waive(h,operator,fixed,{why:'Second.'})]);
  expect(both.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  expect(String((both.find(r=>r.status==='rejected') as PromiseRejectedResult).reason)).toContain('already has a waiver');
  expect(events(h,'draft.waived')).toHaveLength(1);
  expect(events(h,'action.draft_waive')).toHaveLength(1);
  await expect(waive(h,operator,fixed)).rejects.toThrow('already has a waiver');

  // The issue closed: its draft closes with it, and there is nothing to waive.
  await closeIssue(h,gh);
  await expect(waive(h,operator,fixed)).rejects.toThrow('no live draft');
  expect(written(h)).toBe(2);
 }finally{await h.stop()}
});

test('once waived, every other blocker still holds: a hold, a changes verdict, a running writer, approvals before the reopen, another fixing pull request (Kinetic\'s or on GitHub\'s timeline)',async()=>{
 // Merged without closing the issue; the draft is written and approved; then the reopen is recorded (its
 // close was never delivered): the approval ended before the reopen, so it does not count.
 const {gh,h,c,lead,operator,fixed}=await world({closes:false});
 try{
  await give(h,repo,6,'fix');
  await reviewed(h,c,runtime);
  await reopenIssue(h,gh);
  await waive(h,operator,fixed);
  const kinds=async()=>(await h.tool(lead,'draft_status',{repo,number:6})).blockers.map((b:any)=>b.kind);
  const refused=async(text:string)=>{await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Go.'})).rejects.toThrow(text);expect(gh.pulls).toHaveLength(1)};
  expect(await kinds()).toEqual(['approval-before-reopen']);
  await refused('approved revision 1 before octo/project#6 was reopened');

  // A writer runs: blocked while it writes. Its revision is reviewed with changes, then approved: the waiver holds across revisions.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Again after the reopen.'});
  expect(await kinds()).toEqual(['running','approval-before-reopen']);
  await refused('is writing the next revision');
  await next(h,c,'Changed it.\nSCOPE: fix',runtime2);
  await next(h,c,'No.\nRAN: bun test\nVERDICT: changes');
  expect(await kinds()).toEqual(['verdict-changes']);
  await refused('asked for changes at revision 2');
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Address the review.'});
  await reviewed(h,c,diff('src/a.ts','export const a=1;','export const a=3;'));
  expect(await kinds()).toEqual([]);

  // A hold.
  await h.tool(lead,'draft_hold',{repo,number:6,why:'Wait for the maintainers.'});
  expect(await kinds()).toEqual(['held']);
  await refused('held by');
  await h.tool(lead,'draft_release',{repo,number:6});

  // Another Kinetic pull request fixing the issue, open, then merged.
  const other=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Other'});
  h.db.update('task',{id:other.id},{state:'done',patch:runtime,output:'Done.',pull_url:pull(1001),scope:'fix',published_at:1,ended_at:1});
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'fixed-elsewhere',pull_url:pull(1001),pull_state:'open'})]});
  await refused(pull(1001));
  h.db.update('task',{id:other.id},{merged_at:7});
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'fixed-elsewhere',pull_url:pull(1001),pull_state:'merged'})]});
  await refused(pull(1001));
  h.db.update('task',{id:other.id},{closed_at:8,merged_at:null});

  // Someone else's pull request that says it fixes the issue, on GitHub's timeline (open, then merged); the timeline unread.
  const timeline=gh.timelines.get(`${repo}#6`)!;
  const theirs=(merged:boolean)=>({event:'cross-referenced',source:{issue:{number:77,state:merged?'closed':'open',body:'Fixes #6',html_url:pull(77),pull_request:{merged_at:merged?'2026-12-02T00:00:00Z':null},repository:{full_name:repo}}}});
  for(const merged of [false,true]){
   gh.timelines.set(`${repo}#6`,[...timeline,theirs(merged)]);
   expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:false,blockers:[{kind:'fixed-elsewhere-github',pull_url:pull(77),pull_state:merged?'merged':'open',detail:expect.any(String)}]});
   await refused(pull(77));
  }
  gh.timelines.set(`${repo}#6`,timeline);
  gh.limits.fail={call:`GET /repos/${repo}/issues/6/timeline`,status:502,times:1};
  expect(await kinds()).toEqual(['timeline-unread']);
  gh.limits.fail=undefined;

  // Nothing else: ready, and the guarded publication opens exactly one pull request.
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:true,blockers:[]});
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved after the reopen.'})).toMatchObject({published:true,kind:'pull_request'});
  await h.hub.publish.idle();
  expect(gh.pulls).toHaveLength(2);
 }finally{await h.stop()}
});

test('a second close and reopen ends the waiver and the approvals of the first reopen; the publication checks the waiver again',async()=>{
 const {gh,h,c,lead,operator,fixed}=await world();
 try{
  await reopenIssue(h,gh);
  await give(h,repo,6,'fix');
  const first=await reviewed(h,c,runtime);
  await waive(h,operator,fixed);
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:true});

  // A reopen recorded again (its close never delivered): the waiver no longer holds, at once, for status and publication.
  await reopenIssue(h,gh);
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.waiver).toBeUndefined();
  expect(s.blockers).toEqual([expect.objectContaining({kind:'fixed-elsewhere',pull_url:pull(1000)})]);
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Go.'})).rejects.toThrow('already fixes');
  // As if draft_status had been read before the reopen: the publication's own check refuses too.
  h.db.update('draft',{state:'open'},{pull_task:first.writer});
  await h.hub.publish.publish(first.writer,'explicit');
  expect(h.hub.coord.task(first.writer)!.publish_error).toStartWith('Skipped (fixed-elsewhere)');
  expect(gh.pulls).toHaveLength(1);
  h.db.update('draft',{state:'open'},{pull_task:null});
  h.db.update('task',{id:first.writer},{publish_error:null,publish_tries:0});
  // Waived again for this reopen: the approval from the first reopen does not count.
  await waive(h,operator,fixed);
  expect((await h.tool(lead,'draft_status',{repo,number:6})).blockers.map((b:any)=>b.kind)).toEqual(['approval-before-reopen']);

  // Closed and reopened: the draft closed with the issue; a new draft starts with nothing from the old one.
  await closeIssue(h,gh);
  await reopenIssue(h,gh);
  await give(h,repo,6,'fix');
  const third=await reviewed(h,c,runtime);
  const now=await h.tool(lead,'draft_status',{repo,number:6});
  expect(now.draft).not.toBe(s.draft);
  expect(now.waiver).toBeUndefined();
  expect(now.blockers.map((b:any)=>b.kind)).toEqual(['fixed-elsewhere']);
  await waive(h,operator,fixed);
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:true,blockers:[]});
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'})).toMatchObject({published:true,task:String(third.writer)});
  expect(gh.pulls).toHaveLength(2);
 }finally{await h.stop()}
});

test('a retry after a transient GitHub failure publishes the waived draft though the timeline names the waived pull request',async()=>{
 const {gh,h,c,lead,operator,fixed}=await world();
 try{
  await reopenIssue(h,gh);
  await give(h,repo,6,'fix');
  const second=await reviewed(h,c,runtime);
  await waive(h,operator,fixed);
  gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  const r=await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved after the reopen.'});
  expect(r).toMatchObject({published:false,retrying:true});
  for(let i=0;i<100&&gh.pulls.length<2;i++)await Bun.sleep(20);
  await h.hub.publish.idle();
  expect(events(h,'task.publish_skipped').filter(e=>e.subject===String(second.writer))).toEqual([]);
  expect(gh.pulls).toHaveLength(2);
  expect(row(h,second.writer)).toMatchObject({pull_url:gh.pulls[1]!.html_url});
  expect(h.hub.coord.task(second.writer)!.publish_error).toBeNull();
 }finally{await h.stop()}
});

test('the lead proposes a waiver: nothing is written until an operator approves it, checked again then, recorded as theirs',async()=>{
 const {gh,h,c,operator,fixed}=await world();
 try{
  const lead=createToken(h.db,'morsel-lead',Date.now(),'lead');
  await reopenIssue(h,gh);
  await give(h,repo,6,'fix');
  await reviewed(h,c,runtime);
  await expect(waive(h,lead,fixed,{pull_url:pull(1001)})).rejects.toThrow('not');
  const p=await waive(h,lead,fixed);
  expect(p).toMatchObject({proposed:true,room:'#operators'});
  expect(await waive(h,lead,fixed)).toMatchObject({proposed:true,request:p.request,already:true});
  expect(written(h)).toBe(0);
  const boss=await h.board(h.signIn('boss',9));
  await h.tool(lead,'room_post',{room:'#operators',text:'approve',kind:'answer',reply_to:p.request});
  expect(written(h)).toBe(0);
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:p.request,text:'approve'});
  expect(events(h,'draft.waived')).toEqual([expect.objectContaining({task:String(fixed),by:{login:'boss',proposed:'morsel-lead'}})]);
  expect(events(h,'waiver.proposal.decided')).toEqual([expect.objectContaining({subject:String(p.request),outcome:'waived'})]);
  expect(events(h,'room.message').some(m=>m.subject==='#octo/project/6'&&m.text.includes('waived by boss, as the lead (morsel-lead) proposed'))).toBe(true);
  // A proposal approved after the issue was reopened again is refused: that reopen needs its own.
  await reopenIssue(h,gh);
  const q=await waive(h,lead,fixed);
  await reopenIssue(h,gh);
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:q.request,text:'approve'});
  expect(events(h,'waiver.proposal.decided').at(-1)).toMatchObject({subject:String(q.request),outcome:expect.stringContaining('refused')});
  expect(events(h,'draft.waived')).toHaveLength(1);
 }finally{await h.stop()}
});

test('a waiver in force names any record of the merge (#283): one an older hub wrote names the task\'s last result.merged; another record, or a merge told again, neither ends nor makes one',async()=>{
 const {gh,h,c,lead,operator,fixed}=await world();
 try{
  await reopenIssue(h,gh);
  await give(h,repo,6,'fix');
  await reviewed(h,c,runtime);
  const seqs=(type:string,subject:string)=>h.db.find<{seq:number}>('event',{type,subject},{order:'seq',cols:['seq']}).map(e=>e.seq);
  const told=seqs('item.closed',`${repo}#1000`),result=seqs('result.merged',String(fixed));
  expect([told.length,result.length]).toEqual([1,1]);
  const w=await waive(h,operator,fixed);
  expect(w.merged.seq).toBe(Math.min(told[0]!,result[0]!));
  const e=h.db.get<{seq:number,data:string}>('event',{type:'draft.waived'},{cols:['seq','data']})!;
  const named=async(seq:number)=>{
   h.db.update('event',{seq:e.seq},{data:JSON.stringify({...w,remaining:undefined,merged:{...w.merged,seq}})});
   return (await h.tool(lead,'draft_status',{repo,number:6})).ready;
  };
  for(const seq of [told[0]!,result[0]!])expect(await named(seq)).toBe(true);
  expect(await named(e.seq)).toBe(false);
  expect(await named(result[0]!)).toBe(true);
  const was=row(h,fixed);
  await h.webhook('pull_request',gh.payload('closed',repo,1000));
  expect(row(h,fixed)).toEqual(was);
  expect(seqs('result.merged',String(fixed))).toEqual(result);
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:true,blockers:[],waiver:{task:String(fixed)}});
  await expect(waive(h,operator,fixed)).rejects.toThrow('already has a waiver');
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved after the reopen.'})).toMatchObject({published:true,kind:'pull_request'});
  expect(gh.pulls).toHaveLength(2);
 }finally{await h.stop()}
});
