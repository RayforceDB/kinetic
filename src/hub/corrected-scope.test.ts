import {test,expect} from 'bun:test';
import {oneOf} from './rdb';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// Issue #118: a legacy pull request (task.scope null, so taken as a fix) with corrections pushed to it since it was
// opened, which does part of what the issue asks, is recorded as part by an operator who reviewed the whole corrected
// pull request, pinned to its current or merged head and an approving review there. Unchanged records and the
// reopened-issue waiver keep their rules (fixed-elsewhere.test.ts, reopened.test.ts).

const repo='octo/project',user={id:42,login:'maintainer'};
const H1='a'.repeat(40),H2='b'.repeat(40),H0='c'.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const written=(h:StartedHub)=>h.db.count('event',{type:oneOf(['task.scope_corrected','action.task_scope_correct'])});
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const fix=diff('src/a.ts','export const a=1;','export const a=2;');
const pull=(n:number)=>`https://github.com/${repo}/pull/${n}`;
const why='Read all of #2930 at its head after the corrections: it fixes one of the two crashes the issue reports.';
const scopeOf=(h:StartedHub,id:number)=>h.db.get<{scope:string|null}>('task',{id},{cols:['scope']})!.scope;

// The hub's record of an item, as GitHub's events leave it.
function item(h:StartedHub,number:number,v:Record<string,unknown>){
 if(h.db.get('item',{repo,number}))h.db.update('item',{repo,number},v);
 else h.db.insert('item',{repo,number,kind:'pr',title:'Fix',labels:'[]',url:pull(number),state:'open',merged:0,updated_at:1,...v});
}
// A finished task of role on pull request #n: a writer's pushed correction, or a review.
function onPull(h:StartedHub,n:number,role:string,v:Record<string,unknown>){
 const now=h.db.get<{head:string|null}>('item',{repo,number:n},{cols:['head']})?.head??H1;
 const t=h.hub.coord.open({repo,kind:'pr',number:n,ref:now,role,title:'On the pull request'});
 h.db.update('task',{id:t.id},{state:'done',ended_at:h.hub.store.now(),ref:now,...v});
 return t.id;
}

// Issue #6, open, with a ready draft blocked by two legacy pull requests: #2930 (task `corrected`, a code change,
// with a correction pushed at H1 and a review approving H1 with evidence) and #2931 (a real fix, never corrected).
async function world(o:{merged?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 // The hub's own lead_actions scan and pr.status check read GitHub by themselves (1.5 s and 3 s after a change): held
 // back past any test here, so the exact call counts below see only what task_scope_correct does.
 const h=await startHub({fake:gh,operators:['boss'],leadActions:{settleMs:60_000},prStatus:{delayMs:60_000}});
 await h.hub.start();
 const legacy=(n:number,merged=false)=>{
  const t=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Crash on empty input'});
  h.db.update('task',{id:t.id},{state:'done',patch:fix,output:'Done.',pull_url:pull(n),scope:null,merged_at:merged?5:null,published_at:1,ended_at:1});
  return t.id;
 };
 const corrected=legacy(2930,o.merged),real=legacy(2931);
 item(h,6,{kind:'issue',state:'open',url:'https://github.com/octo/project/issues/6'});
 item(h,2930,o.merged?{state:'closed',merged:1,head:H1}:{head:H1});
 const writer=onPull(h,2930,'fix',{ref:H0,correction:'pushed',correction_sha:H1,corrected_at:100,created_at:50});
 const review=onPull(h,2930,'review',{ref:H1,verdict:'approve',output:'Whole pull request read.\nCHECKED: src/a.ts against both crashes of #6: one fixed\nVERDICT: approve',created_at:200});
 await give(h,repo,6,'fix');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all'});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed the bound.\nSCOPE: fix',patch:fix});
 await h.hub.publish.idle();
 return {gh,h,corrected,real,writer,review,draft:Number(a.task),
  lead:createToken(h.db,'morsel-lead',Date.now(),'lead'),operator:createToken(h.db,'boss-token',Date.now(),'operator')};
}
const blockedBy=async(h:StartedHub,token:string)=>(await h.tool(token,'draft_status',{repo,number:6})).blockers.filter((b:any)=>b.kind==='fixed-elsewhere').map((b:any)=>b.task);
// The draft's own publication check, as autopublish or draft_publish runs it.
async function publication(h:StartedHub,draft:number){
 h.db.update('draft',{state:'open'},{pull_task:draft});
 h.db.update('task',{id:draft},{publish_error:null,publish_tries:0});
 await h.hub.publish.publish(draft,'explicit');
 return h.hub.coord.task(draft)!.publish_error;
}
// Everything an operator's correction must leave as it is, apart from the scope.
const snapshot=(h:StartedHub)=>JSON.stringify({
 tasks:h.db.find('task',{},{order:'id',cols:['id','state','pull_url','merged_at','closed_at','draft','ref','base','published_at','correction','correction_sha','corrected_at','stale_at','verdict']}),
 drafts:h.db.find('draft',{},{order:'id'}),items:h.db.find('item',{},{order:'number'}),
 attempts:h.db.find('attempt',{},{order:'task',cols:['task','n','login','account']})});

test('an open corrected legacy pull request is recorded as part at its reviewed head; refusals write nothing; a later push makes it block again',async()=>{
 const {gh,h,corrected,real,writer,review,draft,operator}=await world();
 try{
  expect(await blockedBy(h,operator)).toEqual([String(real),String(corrected)]);
  const ask=(a:Record<string,unknown>={})=>h.tool(operator,'task_scope_correct',{task:String(corrected),pull_url:pull(2930),scope:'part',head:H1,review:String(review),why,...a});
  const calls=gh.calls.length;
  const refused=async(a:Record<string,unknown>,message:string)=>{
   await expect(ask(a)).rejects.toThrow(message);
   expect(written(h)).toBe(0);
   expect(scopeOf(h,corrected)).toBeNull();
  };
  // Without head and review, as before: corrections pushed.
  await expect(h.tool(operator,'task_scope_correct',{task:String(corrected),pull_url:pull(2930),scope:'part',why})).rejects.toThrow('has corrections pushed to it');
  await refused({head:undefined},'head and review go together');
  await refused({head:'abc'},'full head SHA');
  await refused({head:H2},`head is ${H1}, not ${H2}`);
  await refused({scope:'tests'},'recorded as part');
  await refused({review:'99999'},'No task 99999');
  await refused({review:String(writer)},'is a writer');
  await refused({review:String(real)},'is not on');
  // The review: stale, at another ref, asking for changes, without evidence, before the last correction, not done.
  const at=(v:Record<string,unknown>,message:string)=>async()=>{
   const was=h.db.get<Record<string,unknown>>('task',{id:review},{cols:Object.keys(v)})!;
   h.db.update('task',{id:review},v);
   await refused({},message);
   h.db.update('task',{id:review},was);
  };
  await at({stale_at:300},'is stale')();
  await at({ref:H0},`ran at ${H0}`)();
  await at({verdict:'changes'},'asks for changes')();
  await at({verdict:'comment'},'verdict comment')();
  await at({output:'Looks fine.\nVERDICT: approve'},'RAN: or CHECKED:')();
  await at({created_at:90},'before the last correction')();
  await at({state:'assigned'},'not done')();
  // A correction pending, on the writer's task or as a draft's commit.
  const pending=onPull(h,2930,'revise',{ref:H1,correction:'pending',correction_sha:H2,corrected_at:null});
  await refused({},'is pending');
  h.db.update('task',{id:pending},{correction:'skipped'});
  const d=h.db.get<{id:number}>('draft',{state:'open'},{cols:['id']})!.id;
  h.db.update('draft',{id:d},{pull_url:pull(2930),pending_sha:H2});
  await refused({},'is pending');
  h.db.update('draft',{id:d},{pull_url:null,pending_sha:null});
  // A writer working on it.
  const w=h.hub.coord.open({repo,kind:'pr',number:2930,ref:H1,role:'fix',title:'More'});
  await refused({},`Task ${w.id}, a writer on ${pull(2930)}, is still working`);
  h.db.update('task',{id:w.id},{state:'cancelled'});
  // A scope already set; the pull request or the issue closed.
  h.db.update('task',{id:corrected},{scope:'fix'});
  await expect(ask()).rejects.toThrow('only a legacy pull request');
  h.db.update('task',{id:corrected},{scope:null,closed_at:7});
  await refused({},'is closed');
  h.db.update('task',{id:corrected},{closed_at:null});
  item(h,2930,{state:'closed'});
  await refused({},'is closed on GitHub');
  item(h,2930,{state:'open'});
  item(h,6,{state:'closed'});
  await refused({},`${repo}#6 is closed`);
  item(h,6,{state:'open'});
  // head and review on a record without corrections: not this path.
  await expect(h.tool(operator,'task_scope_correct',{task:String(real),pull_url:pull(2931),scope:'part',head:H1,review:String(review),why})).rejects.toThrow('has no corrections pushed to it');
  expect(gh.calls.length).toBe(calls);

  // Recorded: two at once write one.
  const before=snapshot(h);
  const both=await Promise.allSettled([ask(),ask()]);
  expect(both.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  expect(String((both.find(r=>r.status==='rejected') as PromiseRejectedResult).reason)).toContain('changed meanwhile');
  const r=(both.find(r=>r.status==='fulfilled') as PromiseFulfilledResult<any>).value;
  expect(r).toEqual({task:String(corrected),pull_url:pull(2930),from:null,to:'part',head:H1,review:String(review),mode:'open',
   remaining:[{task:String(real),pull_url:pull(2931),state:'open',scope:'legacy'}]});
  const audit={task:String(corrected),repo,number:6,pull_url:pull(2930),from:null,to:'part',head:H1,review:String(review),mode:'open',why,by:{token:'boss-token',scope:'operator'}};
  expect(events(h,'task.scope_corrected')).toEqual([{subject:String(corrected),...audit}]);
  expect(events(h,'action.task_scope_correct')).toEqual([{subject:String(corrected),...audit}]);
  expect(events(h,'room.message').filter(m=>m.subject==='#octo/project/6'&&m.text.includes(`its open head ${H1}, as review task ${review} approved it`))).toHaveLength(1);
  // Only the scope changed: nothing to GitHub; credit, pull_url, merged_at, drafts and branches as they were.
  expect(gh.calls.length).toBe(calls);
  h.db.update('task',{id:corrected},{scope:null});
  expect(snapshot(h)).toBe(before);
  h.db.update('task',{id:corrected},{scope:'part'});
  expect(await blockedBy(h,operator)).toEqual([String(real)]);

  // A later push moves the head: it blocks again, in draft_status and in the publication.
  item(h,2930,{head:H2});
  const s=await h.tool(operator,'draft_status',{repo,number:6});
  expect(s.blockers.filter((b:any)=>b.kind==='fixed-elsewhere')).toEqual([
   expect.objectContaining({task:String(real)}),
   {kind:'fixed-elsewhere',task:String(corrected),pull_url:pull(2930),pull_state:'open',scope:'legacy',moved:H1,
    detail:`task ${corrected}'s pull request ${pull(2930)} (open, legacy, no scope; recorded as part at ${H1.slice(0,12)}, its head moved since) already fixes ${repo}#6`}]);
  h.db.update('task',{id:real},{closed_at:8});
  expect(await publication(h,draft)).toStartWith(`Skipped (fixed-elsewhere): task ${corrected}'s pull request ${pull(2930)} (open, legacy, no scope; recorded as part at ${H1.slice(0,12)}, its head moved since) already fixes ${repo}#6`);
  expect(gh.pulls).toEqual([]);
  // Recorded again at its new head: not with the old review (stale now, at another ref), nor without head and review.
  h.db.update('task',{id:review},{stale_at:500});
  await expect(ask({head:H2})).rejects.toThrow('is stale');
  await expect(h.tool(operator,'task_scope_correct',{task:String(corrected),pull_url:pull(2930),scope:'part',why})).rejects.toThrow('changed meanwhile');
  const again=onPull(h,2930,'review',{verdict:'approve',output:'RAN: bun test at the new head\nVERDICT: approve',created_at:600});
  expect(await ask({head:H2,review:String(again)})).toMatchObject({from:'part',to:'part',head:H2,review:String(again),mode:'open'});
  await expect(ask({head:H2,review:String(again)})).rejects.toThrow('changed meanwhile');
  expect(events(h,'action.task_scope_correct').map(e=>[e.from,e.head])).toEqual([[null,H1],['part',H2]]);
  // Nothing else blocks: the guarded publication goes ahead.
  expect(await blockedBy(h,operator)).toEqual([]);
  expect(await publication(h,draft)).toBeNull();
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

test('a merged corrected legacy pull request is recorded as part at its merged head, and draft_waive still refuses it without a reopen',async()=>{
 const {gh,h,corrected,real,review,operator}=await world({merged:true});
 try{
  const ask=(a:Record<string,unknown>={})=>h.tool(operator,'task_scope_correct',{task:String(corrected),pull_url:pull(2930),scope:'part',head:H1,review:String(review),why,...a});
  // The waiver path is unchanged: an open pull request and a merged one whose issue was not reopened are refused.
  await expect(h.tool(operator,'draft_waive',{task:String(real),pull_url:pull(2931),why})).rejects.toThrow('is open');
  h.hub.store.write(emit=>{emit('result.merged',String(corrected),{task:String(corrected),pull_url:pull(2930)},false)});
  await expect(h.tool(operator,'draft_waive',{task:String(corrected),pull_url:pull(2930),why})).rejects.toThrow('recorded no reopen');
  await expect(ask({head:H2})).rejects.toThrow(`merged head is ${H1}, not ${H2}`);
  expect(written(h)).toBe(0);
  const calls=gh.calls.length;
  const r=await ask();
  expect(r).toMatchObject({to:'part',head:H1,review:String(review),mode:'merged'});
  expect(events(h,'action.task_scope_correct')).toEqual([expect.objectContaining({head:H1,review:String(review),mode:'merged',why})]);
  expect(h.db.get('task',{id:corrected},{cols:['scope','merged_at','pull_url']})).toEqual({scope:'part',merged_at:5,pull_url:pull(2930)});
  expect(gh.calls.length).toBe(calls);
  expect(await blockedBy(h,operator)).toEqual([String(real)]);
 }finally{await h.stop()}
});

test('a lead\'s proposal is refused at approval as stale when the head, the corrections or the review changed since, for an unchanged legacy record too',async()=>{
 const {h,corrected,real,review,writer,lead}=await world();
 try{
  const boss=await h.board(h.signIn('boss',9));
  const approve=async(request:number)=>{
   await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:request,text:'approve'});
   return events(h,'scope.proposal.decided').find(e=>e.subject===String(request))!.outcome as string;
  };
  const propose=(a:Record<string,unknown>={})=>h.tool(lead,'task_scope_correct',{task:String(corrected),pull_url:pull(2930),scope:'part',head:H1,review:String(review),why,...a});
  // Checked when proposed.
  await expect(propose({head:H2})).rejects.toThrow(`not ${H2}`);
  // The head moved.
  const p1=await propose();
  item(h,2930,{head:H2});
  expect(await approve(p1.request)).toContain('changed since it was proposed');
  item(h,2930,{head:H1});
  // Another correction pushed (at the same head, as the hub recorded it).
  const p2=await propose();
  h.db.update('task',{id:writer},{corrected_at:150});
  expect(await approve(p2.request)).toContain('changed since it was proposed');
  // The review's record changed.
  const p3=await propose();
  h.db.update('task',{id:review},{ended_at:999});
  expect(await approve(p3.request)).toContain('changed since it was proposed');
  expect(written(h)).toBe(0);
  expect(scopeOf(h,corrected)).toBeNull();
  // Unchanged legacy record (#2931): its pull request's head changed, or a correction was pushed, after the proposal.
  const legacy=(a:Record<string,unknown>={})=>h.tool(lead,'task_scope_correct',{task:String(real),pull_url:pull(2931),scope:'part',why,...a});
  const p4=await legacy();
  item(h,2931,{head:H2});
  expect(await approve(p4.request)).toContain('changed since it was proposed');
  const p5=await legacy();
  const w=onPull(h,2931,'fix',{ref:H2,correction:'pushed',correction_sha:H0,corrected_at:400});
  expect(await approve(p5.request)).toContain('changed since it was proposed');
  expect(written(h)).toBe(0);
  h.db.update('task',{id:w},{correction:null,correction_sha:null,corrected_at:null});
  // A proposal from before it carried what it was checked against is stale.
  const p6=await legacy();
  const q=h.db.get<{seq:number,data:string}>('event',{seq:p6.request},{cols:['seq','data']})!;
  const data=JSON.parse(q.data);delete data.proposal.state;
  h.db.update('event',{seq:q.seq},{data:JSON.stringify(data)});
  expect(await approve(p6.request)).toContain('propose it again');
  expect(written(h)).toBe(0);
  // Unchanged since: approved, recorded as the operator's, pinned for the corrected one.
  expect(await approve((await propose()).request)).toBe('corrected');
  expect(events(h,'task.scope_corrected')).toEqual([expect.objectContaining({subject:String(corrected),to:'part',head:H1,review:String(review),mode:'open',by:{login:'boss',proposed:'morsel-lead'}})]);
  expect(await approve((await legacy()).request)).toBe('corrected');
  expect(events(h,'task.scope_corrected').at(-1)).toEqual({subject:String(real),task:String(real),repo,number:6,pull_url:pull(2931),from:null,to:'part',why,by:{login:'boss',proposed:'morsel-lead'}});
 }finally{await h.stop()}
});
