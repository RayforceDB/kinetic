import {test,expect} from 'bun:test';
import {verdictOf} from './coordinator';
import {createToken} from './tokens';
import {fakeGitHub,give,shipDraft,startHub,type StartedHub} from './testing';
import {changedFiles,dependsOn,linkedIssues} from './prs';
import {prune,DAY,JOURNAL_DAYS} from './retention';
import {spread} from './metrics';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb,oneOf} from './rdb';

// A pull request's way to a merge (prs.ts) and the metrics of merged work (metrics.ts).

const repo='octo/project',user={id:42,login:'maintainer'};
const B='b'.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string,public:number}>('event',{type},{order:'seq',cols:['subject','data','public']})
 .map(e=>({subject:e.subject,public:e.public,...JSON.parse(e.data)}));
const kinds=(s:any)=>s.blockers.map((b:any)=>b.kind).sort();
// A bounded poll for events of a type: fails with an assertion, never hangs.
async function eventsAtLeast(h:StartedHub,type:string,n:number){
 for(let i=0;i<300&&events(h,type).length<n;i++)await Bun.sleep(10);
 const got=events(h,type);
 expect(got.length).toBeGreaterThanOrEqual(n);
 return got;
}

test('dependencies and linked issues are read from the description',()=>{
 expect(dependsOn('Depends on #7 and #8. Follow-up to #3; stacked on #4, blocked by: #9. See #10.',5)).toEqual([7,8,3,4,9]);
 expect(dependsOn('Depends on #5',5)).toEqual([]);
 expect(linkedIssues('Fixes #6, closes #12 and resolves: #13. Mentions #14.',5)).toEqual([6,12,13]);
 expect(spread([5,1,3,2,4])).toEqual({count:5,median_ms:3,p90_ms:5});
 expect(spread([])).toEqual({count:0,median_ms:null,p90_ms:null});
});

test('pr_status: roles and verdicts at the head, checks, reviews, dependencies, blockers; pr.status when they change',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push(
  {number:5,title:'Speed up parsing',body:'Depends on #7. Fixes #6.',labels:['kinetic'],user,pr:{head:B,headRef:'speed'}},
  {number:6,title:'Parsing is slow',labels:[],user},
  {number:7,title:'Groundwork',labels:[],user,pr:{head:'7'.repeat(40),headRef:'ground'}},
  {number:8,title:'On top of groundwork',labels:[],user,pr:{head:'8'.repeat(40),headRef:'top',base:'ground'}},
 );
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  h.hub.coord.defineRole('audit','Audit the change.');
  h.hub.rules.define('gate',{on:['pull_request.opened'],roles:[{role:'audit'}]});
  await h.hub.start();
  await give(h,repo,5,'review');
  const token=createToken(h.db,'brain');
  // The review given is queued; the audit the rule wants has not run; #7 is not merged.
  let s=await h.tool(token,'pr_status',{repo,number:5});
  expect(s).toMatchObject({repo,number:5,state:'open',kinetic:false,head:{sha:B,ref:'speed'},labels:['kinetic'],linked_issues:[6],
   depends_on:[{number:7,why:'body',state:'open',merged:false}],required_roles:['audit'],missing_roles:['audit'],
   running:[{role:'review',task:'1',state:'queued',by:null,current:true}],checks:{state:'none'},reviews:{state:'none'},ready_to_merge:false});
  expect(kinds(s)).toEqual(['dependency','missing-role','running']);
  // The first pr.status is told before the review finishes, so the next one is the change alone.
  let told=await eventsAtLeast(h,'pr.status',1);
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({subject:`${repo}#5`,public:0,repo,number:5,head:B,was:null,added:['dependency','missing-role','running'],removed:[]});
  // The review finishes asking for changes: its verdict is kept and blocks.
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  let a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'The loop is wrong.\n\n**VERDICT: changes**',patch:''});
  expect(h.hub.coord.task(1)!.verdict).toBe('changes');
  expect(events(h,'task.done').at(-1)).toMatchObject({verdict:'changes'});
  await eventsAtLeast(h,'pr.status',2);
  s=await h.tool(token,'pr_status',{repo,number:5});
  expect(s.roles).toEqual([expect.objectContaining({role:'review',task:'1',state:'done',verdict:'changes',by:'alice',current:true,stale:false})]);
  expect(kinds(s)).toEqual(['dependency','missing-role','verdict-changes']);
  told=events(h,'pr.status');
  expect(told).toHaveLength(2);
  expect(told.at(-1)).toMatchObject({subject:`${repo}#5`,public:0,repo,number:5,head:B,kinetic:false,ready_to_merge:false,added:['verdict-changes'],removed:['running']});
  // CI fails, a maintainer requests changes, and the branch conflicts.
  gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'failure'}]);
  gh.permissions.set(`${repo} carol`,'write');
  gh.reviews.set(`${repo}#5`,[{id:1,user:{login:'carol'},state:'CHANGES_REQUESTED',body:'No.',submitted_at:'2026-12-02T00:00:00Z'}]);
  gh.items.get(repo)![0]!.pr!.mergeable=false;
  s=await h.hub.prs.get(repo,5,true);
  expect(kinds(s)).toEqual(['changes-requested','checks-failing','conflicts','dependency','missing-role','verdict-changes']);
  expect(s.reviews).toEqual({state:'changes_requested',reviews:[{author:'carol',state:'changes_requested',commit_id:null,current:false}]});
  // All of it is sorted out: #7 merged, CI green, carol approves, the audit and a second review approve.
  gh.items.get(repo)![2]!.pr!.merged=true;gh.items.get(repo)![2]!.state='closed';
  gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'success'}]);
  gh.reviews.set(`${repo}#5`,[...gh.reviews.get(`${repo}#5`)!,{id:2,user:{login:'carol'},state:'APPROVED',body:'',submitted_at:'2026-12-03T00:00:00Z'}]);
  gh.items.get(repo)![0]!.pr!.mergeable=true;
  h.hub.coord.open({repo,kind:'pr',number:5,ref:B,role:'audit',title:'Speed up parsing'});
  a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Sound.\nVERDICT: approve',patch:''});
  h.hub.coord.reopen(1);
  a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed now.\nVERDICT: approve',patch:''});
  await Bun.sleep(30);
  s=await h.tool(token,'pr_status',{repo,number:5});
  expect(s).toMatchObject({ready_to_merge:true,blockers:[],missing_roles:[],reviews:{state:'approved'},checks:{state:'success'},depends_on:[{number:7,state:'merged',merged:true}]});
  expect(s.roles.map((r:any)=>[r.role,r.verdict])).toEqual([['review','approve'],['audit','approve']]);
  expect(events(h,'pr.status').at(-1)).toMatchObject({ready_to_merge:true,blockers:[],was:{ready_to_merge:false},added:[]});
  // A new head makes the results stale.
  gh.items.get(repo)![0]!.pr!.head='c'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,5));
  s=await h.hub.prs.get(repo,5,true);
  expect(s.stale.map((x:any)=>x.role).sort()).toEqual(['audit','review']);
  expect(s.ready_to_merge).toBe(false);
  // Stacked: #8's base is #7's branch.
  s=await h.tool(token,'pr_status',{repo,number:8});
  expect(s.depends_on).toEqual([{number:7,why:'stacked',state:'merged',merged:true,url:`https://github.com/${repo}/pull/7`}]);
  // prs_status: every pull request Kinetic has a part in.
  const all=await h.tool(token,'prs_status',{repo});
  expect(all.prs.map((p:any)=>p.number)).toEqual([5]);
  // The board asks too.
  const board=await h.connect(null);
  expect(await board.request('pr.status',{repo,number:5})).toMatchObject({number:5,head:{sha:'c'.repeat(40)}});
  expect((await board.request('project.prs',{repo})).prs).toHaveLength(1);
 }finally{await h.stop()}
});

// The pr_state of a pull request as told, and the pr.status events of it.
const toldState=(h:StartedHub,n:number)=>JSON.parse(h.db.get<{status:string}>('pr_state',{number:n},{cols:['status']})?.status??'null');
const statusOf=(h:StartedHub,n:number)=>events(h,'pr.status').filter(e=>e.number===n);

test('pr.status: a check that reads an older state and finishes after a newer one neither writes nor tells it (#95)',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:5,title:'Speed up parsing',labels:[],user,pr:{head:B,headRef:'speed'}},
  {number:8,title:'Other work',labels:[],user,pr:{head:'8'.repeat(40),headRef:'other'}});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  await give(h,repo,5,'review');
  await eventsAtLeast(h,'pr.status',1);
  await h.hub.prs.idle();
  expect(toldState(h,5).blockers).toEqual(['running']);
  // The check the task's start causes is held while it reads the reviews: it has read the task running.
  const held=gh.hold(`GET /repos/${repo}/pulls/5/reviews`);
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  await held.reached;
  // Meanwhile another pull request's change is written and told: it does not wait for #5.
  await give(h,repo,8,'review');
  const other=await eventsAtLeast(h,'pr.status',2);
  expect(other.at(-1)).toMatchObject({subject:`${repo}#8`,number:8,was:null,added:['running']});
  expect(toldState(h,8).blockers).toEqual(['running']);
  // The review finishes asking for changes; a newer check tells it.
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'The loop is wrong.\nVERDICT: changes',patch:''});
  for(let i=0;i<300&&statusOf(h,5).length<2;i++)await Bun.sleep(10);
  expect(statusOf(h,5).at(-1)).toMatchObject({added:['verdict-changes'],removed:['running']});
  const told=statusOf(h,5).length;
  // The held check reads on and finishes: what it read is older than what was told, so nothing changes.
  held.release();
  await h.hub.prs.idle();
  expect(toldState(h,5).blockers).toEqual(['verdict-changes']);
  expect(statusOf(h,5)).toHaveLength(told);
  expect(statusOf(h,5).some(e=>e.removed.includes('verdict-changes'))).toBe(false);
  // A newer check that finds nothing changed also outdates an older one still reading.
  gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'failure'}]);
  const again=gh.hold(`GET /repos/${repo}/pulls/5/reviews`);
  const older=h.hub.prs.check(repo,5);
  await again.reached;
  gh.checkRuns.delete(B);
  expect(await h.hub.prs.check(repo,5)).toBeNull();
  again.release();
  expect(await older).toBeNull();
  expect(toldState(h,5).blockers).toEqual(['verdict-changes']);
  expect(statusOf(h,5)).toHaveLength(told);
  // A newer check that fails outdates nothing: the older one's result is still newer than what was told.
  gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'failure'}]);
  const before=gh.hold(`GET /repos/${repo}/pulls/5/reviews`);
  const first=h.hub.prs.check(repo,5);
  await before.reached;
  gh.limits.fail={call:`GET /repos/${repo}/pulls/5`,status:500,times:1};
  await expect(h.hub.prs.check(repo,5)).rejects.toThrow();
  before.release();
  await first;
  expect(toldState(h,5).blockers).toEqual(['checks-failing','verdict-changes']);
  expect(statusOf(h,5).at(-1)).toMatchObject({added:['checks-failing'],removed:[]});
 }finally{await h.stop()}
});

test('pr.status: overlapping checks that finish in the order they started each write and tell, in order (#95)',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:5,title:'Speed up parsing',labels:[],user,pr:{head:B,headRef:'speed'}});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  // Two checks read different states, each held at the reviews; the older is let go first.
  gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'failure'}]);
  const one=gh.hold(`GET /repos/${repo}/pulls/5/reviews`),two=gh.hold(`GET /repos/${repo}/pulls/5/reviews`);
  const first=h.hub.prs.check(repo,5);
  await one.reached;
  gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'success'}]);
  const second=h.hub.prs.check(repo,5);
  await two.reached;
  one.release();
  await first;
  expect(toldState(h,5).blockers).toContain('checks-failing');
  two.release();
  await second;
  expect(toldState(h,5).blockers).not.toContain('checks-failing');
  const told=statusOf(h,5);
  expect(told).toHaveLength(2);
  expect(told[0]).toMatchObject({was:null});
  expect(told[0].added).toContain('checks-failing');
  expect(told[1]).toMatchObject({added:[],removed:['checks-failing']});
 }finally{await h.stop()}
});

test("pr_status: GitHub's verdict, required reviews, a branch behind its base and protection, counts toward ready_to_merge",async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,required:['ci']});
 gh.items.get(repo)!.push({number:87,title:'Faster joins',labels:[],user,pr:{head:B,headRef:'joins'}},
  {number:3,title:'x',labels:[],user,pr:{head:'d'.repeat(40),headRef:'x',mergeableState:'unstable'}});
 gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'success'}]);
 gh.checkRuns.set('d'.repeat(40),[{name:'ci',status:'completed',conclusion:'success'},{name:'lint',status:'completed',conclusion:'failure'}]);
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const pr=gh.items.get(repo)![0]!.pr!;
  // Kinetic sees nothing in the way, but the base branch's protection wants an approving review.
  pr.mergeableState='blocked';
  gh.graphql.set(`${repo}#87`,{reviewDecision:'REVIEW_REQUIRED',mergeStateStatus:'BLOCKED'});
  let s=await h.hub.prs.get(repo,87,true);
  expect(s).toMatchObject({ready_to_merge:false,mergeable_state:'blocked',merge_state_status:'BLOCKED',review_decision:'REVIEW_REQUIRED'});
  expect(kinds(s)).toEqual(['review-required']);
  // Without GraphQL, blocked alone still blocks, and says the cause is not known.
  gh.graphql.delete(`${repo}#87`);
  s=await h.hub.prs.get(repo,87,true);
  expect(kinds(s)).toEqual(['blocked-by-protection']);
  expect(s.blockers[0].detail).toBe('GitHub blocks the merge and its answers do not say why (REST mergeable_state blocked; GraphQL did not answer)');
  // Approved, but behind a base that must be up to date.
  gh.graphql.set(`${repo}#87`,{reviewDecision:'APPROVED',mergeStateStatus:'BEHIND'});
  pr.mergeableState='behind';
  s=await h.hub.prs.get(repo,87,true);
  expect(kinds(s)).toEqual(['behind-base']);
  // GitHub has not worked it out yet.
  pr.mergeableState='unknown';gh.graphql.delete(`${repo}#87`);
  s=await h.hub.prs.get(repo,87,true);
  expect(kinds(s)).toEqual(['mergeability-unknown']);
  // Unstable (a check that is not required fails, required ones pass): GitHub lets it merge.
  s=await h.hub.prs.get(repo,3,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[],checks:{required:['ci'],failing:[]}});
  pr.mergeableState='clean';gh.graphql.set(`${repo}#87`,{reviewDecision:'APPROVED',mergeStateStatus:'CLEAN'});
  s=await h.hub.prs.get(repo,87,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
 }finally{await h.stop()}
});

test('pr.status: a clean merge tree GitHub blocks for a required review is not ready, until GitHub clears the block (#31)',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,required:['ci']});
 gh.items.get(repo)!.push({number:87,title:'Faster joins',labels:[],user,pr:{head:B,headRef:'joins',mergeable:true,mergeableState:'blocked'}});
 gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'success'}]);
 gh.graphql.set(`${repo}#87`,{reviewDecision:'REVIEW_REQUIRED',mergeStateStatus:'BLOCKED'});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  // mergeable=true, blocked, checks passing, no reviews: blocked, with the review named as the reason.
  await h.hub.prs.check(repo,87);
  let e=events(h,'pr.status').at(-1);
  expect(e).toMatchObject({number:87,ready_to_merge:false,was:null,added:['review-required']});
  let s=await h.hub.prs.get(repo,87);
  expect(s).toMatchObject({mergeable:true,mergeable_state:'blocked',checks:{state:'success'},reviews:{state:'none'},ready_to_merge:false});
  expect(s.blockers[0].detail).toContain('there is none');
  // Nothing changed: nothing more to tell.
  const n=events(h,'pr.status').length;
  await h.hub.prs.check(repo,87);
  expect(events(h,'pr.status').length).toBe(n);
  // Without GitHub's review signal, blocked alone still keeps it from ready, with a blocker that says why.
  gh.graphql.delete(`${repo}#87`);
  await h.hub.prs.check(repo,87);
  e=events(h,'pr.status').at(-1);
  expect(e).toMatchObject({ready_to_merge:false,added:['blocked-by-protection'],removed:['review-required']});
  expect(e.blockers[0].detail).toContain('do not say why');
  // GitHub clears the block: ready, and the change is told.
  gh.items.get(repo)![0]!.pr!.mergeableState='clean';
  gh.graphql.set(`${repo}#87`,{reviewDecision:'APPROVED',mergeStateStatus:'CLEAN'});
  await h.hub.prs.check(repo,87);
  e=events(h,'pr.status').at(-1);
  expect(e).toMatchObject({ready_to_merge:true,blockers:[],was:{ready_to_merge:false,blockers:['blocked-by-protection']},added:[],removed:['blocked-by-protection']});
  // And blocked again (say, a new push dismissed the approval): not ready again.
  gh.items.get(repo)![0]!.pr!.mergeableState='blocked';
  gh.graphql.set(`${repo}#87`,{reviewDecision:'REVIEW_REQUIRED',mergeStateStatus:'BLOCKED'});
  await h.hub.prs.check(repo,87);
  expect(events(h,'pr.status').at(-1)).toMatchObject({ready_to_merge:false,was:{ready_to_merge:true},added:['review-required']});
 }finally{await h.stop()}
});

// One open pull request whose checks pass, with GitHub's two answers as a test sets them.
async function verdicts(o:Parameters<typeof startHub>[0]={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,required:['ci']});
 gh.items.get(repo)!.push({number:87,title:'Faster joins',labels:[],user,pr:{head:B,headRef:'joins',mergeableState:'clean'}});
 for(const sha of [B,'c'.repeat(40)])gh.checkRuns.set(sha,[{name:'ci',status:'completed',conclusion:'success'}]);
 const h=await startHub({fake:gh,prStatus:{delayMs:0},...o});
 await h.hub.start();
 const pr=gh.items.get(repo)![0]!.pr!;
 type Answer={mergeStateStatus?:string|null,reviewDecision?:string|null,headRefOid?:string}|null;
 return {gh,h,pr,set(rest:string,graphql:Answer){
  pr.mergeableState=rest;
  if(graphql)gh.graphql.set(`${repo}#87`,graphql);else gh.graphql.delete(`${repo}#87`);
 }};
}

test('pr_status: GitHub blocked without REVIEW_REQUIRED names the states read, never a guessed review; an unknown cause is not a disagreement (#233)',async()=>{
 const {h,set}=await verdicts();
 try{
  for(const [rest,graphql,says,states] of [
   ['blocked',null,'do not say why','REST mergeable_state blocked; GraphQL did not answer'],
   ['blocked',{mergeStateStatus:'BLOCKED'},'do not say why','REST mergeable_state blocked; GraphQL mergeStateStatus BLOCKED, reviewDecision null'],
   ['blocked',{mergeStateStatus:'BLOCKED',reviewDecision:'APPROVED'},'do not say why','REST mergeable_state blocked; GraphQL mergeStateStatus BLOCKED, reviewDecision APPROVED'],
   ['blocked',{mergeStateStatus:'UNKNOWN'},'do not say why','REST mergeable_state blocked; GraphQL mergeStateStatus UNKNOWN, reviewDecision null'],
   ['unknown',{mergeStateStatus:'BLOCKED'},'do not say why','REST mergeable_state unknown; GraphQL mergeStateStatus BLOCKED, reviewDecision null'],
   ['blocked',{mergeStateStatus:'CLEAN'},'disagree','REST mergeable_state blocked; GraphQL mergeStateStatus CLEAN, reviewDecision null'],
   ['blocked',{mergeStateStatus:'BEHIND'},'disagree','REST mergeable_state blocked; GraphQL mergeStateStatus BEHIND, reviewDecision null'],
  ] as const){
   set(rest,graphql);
   const s=await h.hub.prs.get(repo,87,true);
   expect(s.ready_to_merge).toBe(false);
   expect(kinds(s)).toEqual(['blocked-by-protection']);
   const detail=s.blockers[0]!.detail;
   expect(detail).toContain(`(${states})`);
   expect(detail).toContain(says);
   expect(detail).not.toContain(says==='disagree'?'do not say why':'disagree');
   expect(detail).not.toMatch(/required|approving|likely|protection/);
  }
  // Said by GitHub, a required review blocks whatever REST says.
  for(const rest of ['blocked','clean','unstable','unknown'])for(const mergeStateStatus of ['BLOCKED','CLEAN','UNKNOWN',null]){
   set(rest,{mergeStateStatus,reviewDecision:'REVIEW_REQUIRED'});
   const s=await h.hub.prs.get(repo,87,true);
   expect(s.ready_to_merge).toBe(false);
   expect(kinds(s)).toContain('review-required');
  }
 }finally{await h.stop()}
});

test('pr_status: REST allows the merge and GraphQL does not: not ready, with both states; unanswered or UNKNOWN GraphQL leaves it ready (#233)',async()=>{
 const {gh,h,pr,set}=await verdicts();
 try{
  for(const rest of ['clean','has_hooks','unstable'])for(const mergeStateStatus of ['BLOCKED','BEHIND','DIRTY','DRAFT'])for(const reviewDecision of [null,'APPROVED']){
   set(rest,{mergeStateStatus,reviewDecision});
   const s=await h.hub.prs.get(repo,87,true);
   expect(s).toMatchObject({ready_to_merge:false,mergeable_state:rest,merge_state_status:mergeStateStatus});
   expect(kinds(s)).toEqual(['mergeability-unknown']);
   expect(s.blockers[0]!.detail).toContain('disagree');
   expect(s.blockers[0]!.detail).toContain(`(REST mergeable_state ${rest}; GraphQL mergeStateStatus ${mergeStateStatus}, reviewDecision ${reviewDecision})`);
  }
  for(const rest of ['clean','has_hooks','unstable'])for(const graphql of [null,{},{mergeStateStatus:'UNKNOWN'},{mergeStateStatus:'CLEAN'},{mergeStateStatus:'HAS_HOOKS'},{mergeStateStatus:'UNSTABLE'}]){
   set(rest,graphql);
   expect(await h.hub.prs.get(repo,87,true)).toMatchObject({ready_to_merge:true,blockers:[]});
  }
  // A block something else already explains is not told twice.
  set('clean',{mergeStateStatus:'BLOCKED'});
  gh.checkRuns.set(B,[{name:'ci',status:'in_progress',conclusion:null}]);
  expect(kinds(await h.hub.prs.get(repo,87,true))).toEqual(['checks-pending']);
  set('clean',{mergeStateStatus:'DRAFT'});
  gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'success'}]);
  pr.draft=true;
  expect(kinds(await h.hub.prs.get(repo,87,true))).toEqual(['draft']);
 }finally{await h.stop()}
});

test('pr_status: REST and GraphQL answers for different heads are never put together; ready again once both read the same head (#233)',async()=>{
 const {gh,h,pr,set}=await verdicts();
 const C='c'.repeat(40);
 try{
  // GraphQL answers for another head: whatever it says, it does not make this one ready.
  for(const rest of ['clean','unknown'])for(const mergeStateStatus of ['CLEAN','UNKNOWN','BLOCKED','BEHIND']){
   set(rest,{mergeStateStatus,headRefOid:C});
   const s=await h.hub.prs.get(repo,87,true);
   expect(s).toMatchObject({ready_to_merge:false,head:{sha:B}});
   expect(kinds(s)).toEqual(['mergeability-unknown']);
   expect(s.blockers[0]!.detail).toContain(`different heads (REST ${B.slice(0,12)}, GraphQL ${C.slice(0,12)})`);
  }
  // REST's own block stands beside it, its cause unknown: the other head's state is no disagreement.
  set('blocked',{mergeStateStatus:'CLEAN',headRefOid:C});
  let s=await h.hub.prs.get(repo,87,true);
  expect(kinds(s)).toEqual(['blocked-by-protection','mergeability-unknown']);
  expect(s.blockers.find(b=>b.kind==='blocked-by-protection')!.detail).toContain('do not say why');
  // An explicit required review is kept, whichever head it was said of.
  set('clean',{mergeStateStatus:'BLOCKED',reviewDecision:'REVIEW_REQUIRED',headRefOid:C});
  expect(kinds(await h.hub.prs.get(repo,87,true))).toEqual(['mergeability-unknown','review-required']);
  // A push between the two reads of one status.
  set('clean',{mergeStateStatus:'CLEAN'});
  const between=gh.hold(`GET /repos/${repo}/pulls/87/reviews`),check=h.hub.prs.check(repo,87);
  await between.reached;
  pr.head=C;
  between.release();
  await check;
  expect(events(h,'pr.status').at(-1)).toMatchObject({head:B,ready_to_merge:false,added:['mergeability-unknown']});
  // Read again, both answers are of the new head: ready, and told.
  await h.hub.prs.check(repo,87);
  expect(events(h,'pr.status').at(-1)).toMatchObject({head:C,ready_to_merge:true,blockers:[],removed:['mergeability-unknown']});
  // The same head, once GitHub's answers agree.
  set('clean',{mergeStateStatus:'BLOCKED'});
  await h.hub.prs.check(repo,87);
  expect(events(h,'pr.status').at(-1)).toMatchObject({head:C,ready_to_merge:false,added:['mergeability-unknown']});
  set('clean',{mergeStateStatus:'CLEAN'});
  await h.hub.prs.check(repo,87);
  expect(events(h,'pr.status').at(-1)).toMatchObject({head:C,ready_to_merge:true,was:{ready_to_merge:false,head:C},removed:['mergeability-unknown']});
 }finally{await h.stop()}
});

test('pr_status: a cached block is served for at most 15 seconds; forMerge and observed read GitHub afresh within them, each read with the same calls (#233)',async()=>{
 let now=Date.now();
 const {gh,h,set}=await verdicts({now:()=>now});
 // What one status read asks GitHub, in order; none when it came from the cache.
 const read=async(f:()=>Promise<any>)=>{const n=gh.calls.length,s=await f();return {ready:s.ready_to_merge,calls:gh.calls.slice(n)}};
 const get=()=>read(()=>h.hub.prs.get(repo,87));
 try{
  set('blocked',{mergeStateStatus:'BLOCKED'});
  await get();
  now+=15_000; // Past what the first read keeps longer (the installation's token, the default branch).
  const first=await get();
  expect(first.ready).toBe(false);
  expect(first.calls.map(c=>c.replace(/\?.*/,''))).toEqual([`GET /repos/${repo}/pulls/87`,`GET /repos/${repo}/commits/${B}/check-runs`,`GET /repos/${repo}/commits/${B}/status`,`GET /repos/${repo}/branches/main`,
   `GET /repos/${repo}/pulls/87/reviews`,'POST /graphql',`GET /repos/${repo}/commits/${B}`,`GET /repos/${repo}/issues/87/comments`]);
  // GitHub clears the block: the cached status still says blocked just short of 15 seconds, then no longer.
  set('clean',{mergeStateStatus:'CLEAN'});
  now+=14_999;
  expect(await get()).toEqual({ready:false,calls:[]});
  expect(await read(()=>h.hub.prs.forMerge(repo,87))).toEqual({ready:true,calls:first.calls});
  expect(await get()).toEqual({ready:false,calls:[]});
  now+=1;
  expect(await get()).toEqual({ready:true,calls:first.calls});
  // And the other way: a merge never goes by a cached ready; what observed read is what the cache then has.
  set('clean',{mergeStateStatus:'BLOCKED'});
  now+=1000;
  expect(await get()).toEqual({ready:true,calls:[]});
  expect(await read(()=>h.hub.prs.forMerge(repo,87))).toEqual({ready:false,calls:first.calls});
  expect(await read(()=>h.hub.prs.observed(repo,87))).toEqual({ready:false,calls:first.calls});
  expect(await get()).toEqual({ready:false,calls:[]});
  set('clean',{mergeStateStatus:'CLEAN'});
  expect(await read(()=>h.hub.prs.observed(repo,87))).toEqual({ready:true,calls:first.calls});
 }finally{await h.stop()}
});

test('pr_status: a required review or audit passes only on an explicit, current VERDICT: approve; none, comment and changes block, other roles do not',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:12,title:'Faster joins',labels:[],user,pr:{head:B,headRef:'joins'}});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  for(const r of ['audit-a','audit-b','fix','notes'])h.hub.coord.defineRole(r,`Do ${r}.`);
  h.hub.rules.define('gate',{on:['pull_request.opened'],roles:[{role:'review'},{role:'audit-a'},{role:'audit-b'},{role:'fix'}]});
  await h.hub.start();
  const token=createToken(h.db,'brain');
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const run=async(role:string,output:string,patch='')=>{
   const o=h.hub.coord.open({repo,kind:'pr',number:12,ref:B,role,title:'Faster joins'});
   const a=await c.next('task.assign');
   await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
   return o.id;
  };
  // As on rayforce#2896: the review asks for changes and the audits fail in prose, with no VERDICT line.
  const review=await run('review','Request changes: the loop is wrong.');
  const auditA=await run('audit-a','**Verdict:** FAIL\n\nThe bound check is missing.');
  const auditB=await run('audit-b','Looks fine overall. Approved, LGTM.');
  // A change role's result is a patch (a follow-up pull request), not a verdict; a role the rules do not want is not waited on.
  await run('fix','Added the missing test.','diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n');
  await run('notes','Some notes, no verdict.');
  for(const id of [review,auditA,auditB])expect(h.hub.coord.task(id)!.verdict).toBeNull();
  let s=await h.tool(token,'pr_status',{repo,number:12});
  expect(s).toMatchObject({ready_to_merge:false,missing_roles:[]});
  expect(kinds(s)).toEqual(['verdict-missing']);
  expect(s.blockers[0].detail).toContain(`review (task ${review}), audit-a (task ${auditA}), audit-b (task ${auditB})`);
  expect(s.blockers[0].detail).not.toContain('fix');
  expect(s.blockers[0].detail).not.toContain('notes');
  // A legacy result (finished before the hub kept verdicts) is read from its stored output; a reopened
  // one that now says VERDICT: comment cannot tell, and one that says changes asks for changes.
  h.db.update('task',{id:auditB},{output:'Sound.\nVERDICT: approve',verdict:null});
  h.hub.coord.reopen(review);
  let a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Not sure the bench is fair.\nVERDICT: comment',patch:''});
  h.hub.coord.reopen(auditA);
  a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'The bound check is missing.\nVERDICT: changes',patch:''});
  s=await h.hub.prs.get(repo,12,true);
  expect(kinds(s)).toEqual(['verdict-changes','verdict-unclear']);
  expect(s.blockers.find((b:any)=>b.kind==='verdict-unclear').detail).toContain(`review (task ${review})`);
  expect(s.roles.find((r:any)=>r.role==='audit-b').verdict).toBe('approve');
  // Both approve explicitly: ready.
  h.hub.coord.reopen(review);
  a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fair now.\n**VERDICT: approve**',patch:''});
  await run('audit-a','Fixed.\nVERDICT: approve');
  s=await h.hub.prs.get(repo,12,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[],missing_roles:[]});
  // A new head: every approval is stale, so the roles are missing again, not passing.
  gh.items.get(repo)![0]!.pr!.head='c'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,12));
  s=await h.hub.prs.get(repo,12,true);
  expect(s.ready_to_merge).toBe(false);
  expect(kinds(s)).not.toContain('verdict-missing');
  expect(s.missing_roles.sort()).toEqual(['audit-a','audit-b','fix','review']);
 }finally{await h.stop()}
});

test('pr_status: a review or audit that changed files still needs VERDICT: approve; a change role passes on its changed files, before and after compaction',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:12,title:'Faster joins',labels:[],user,pr:{head:B,headRef:'joins'}});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  h.hub.coord.defineRole('audit-perf','Audit the speed.');
  // Neither its name nor its prompt says it reviews: only a named writer may pass without a verdict (rules.ts, isWriter).
  h.hub.coord.defineRole('gatekeeper','Check the change.');
  h.hub.coord.defineRole('fix','Add the missing tests.');
  h.hub.coord.defineRole('polish','Tidy the docs.');
  // Mixed rules: two rules want roles at the head, one of them on a label only this pull request has not got.
  h.hub.rules.define('gate',{on:['pull_request.opened'],roles:[{role:'review'},{role:'audit-perf'},{role:'fix'}]});
  h.hub.rules.define('more',{on:['pull_request.opened'],roles:[{role:'gatekeeper'},{role:'polish'}]});
  h.hub.rules.define('labelled',{on:['pull_request.labeled:notes'],roles:[{role:'notes'}]});
  await h.hub.start();
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const patch='diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n';
  const finish=async(output:string,p='')=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:p});return Number(a.task)};
  const run=async(role:string,output:string,p='')=>{h.hub.coord.open({repo,kind:'pr',number:12,ref:B,role,title:'Faster joins'});return finish(output,p)};
  const redo=async(id:number,output:string,p='')=>{h.hub.coord.reopen(id);return finish(output,p)};
  const detail=(s:any,kind:string)=>s.blockers.find((b:any)=>b.kind===kind)?.detail??'';
  // Reviews and audits that changed files, with no VERDICT line: still unknown, not passing as changes.
  const review=await run('review','Fixed the loop while reviewing.',patch);
  const audit=await run('audit-perf','Sped it up.',patch);
  const gate=await run('gatekeeper','Tightened a check.',patch);
  // A change role that changed files passes without a verdict; one that changed nothing is unknown.
  const fix=await run('fix','Added the missing test.',patch);
  const polish=await run('polish','Nothing to tidy.');
  for(const id of [review,audit,gate,fix])expect(h.hub.coord.task(id)!.changed).toBe(1);
  expect(h.hub.coord.task(polish)!.changed).toBe(0);
  let s=await h.hub.prs.get(repo,12,true);
  expect(s).toMatchObject({ready_to_merge:false,missing_roles:[]});
  expect(kinds(s)).toEqual(['verdict-missing']);
  for(const x of [`review (task ${review})`,`audit-perf (task ${audit})`,`gatekeeper (task ${gate})`,`polish (task ${polish})`])expect(detail(s,'verdict-missing')).toContain(x);
  expect(detail(s,'verdict-missing')).not.toContain('fix');
  expect(detail(s,'verdict-missing')).not.toContain('notes'); // its rule did not fire: not wanted
  // An explicit verdict decides for any role, with or without a patch: changes and comment block.
  await redo(review,'Fixed it.\nVERDICT: changes',patch);
  await redo(audit,'VERDICT: comment',patch);
  await redo(fix,'Added the test, unsure it is enough.\nVERDICT: comment',patch);
  s=await h.hub.prs.get(repo,12,true);
  expect(kinds(s)).toEqual(['verdict-changes','verdict-missing','verdict-unclear']);
  expect(detail(s,'verdict-unclear')).toContain(`audit-perf (task ${audit})`);
  expect(detail(s,'verdict-unclear')).toContain(`fix (task ${fix})`);
  // All approve (the change role by its changed files): ready.
  await redo(review,'Fine now.\nVERDICT: approve',patch);
  await redo(audit,'VERDICT: approve',patch);
  await redo(gate,'**VERDICT: approve**',patch);
  await redo(fix,'Added the test.',patch);
  await redo(polish,'Tidied.\nVERDICT: approve (it can be merged as it is)',patch);
  s=await h.hub.prs.get(repo,12,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[],missing_roles:[]});
  // Thirty days after publishing, retention compacts the patches away: nothing regresses.
  // Reopened tasks need private reports and write receipts for this attempt (#83).
  for(const id of [review,audit,gate,fix,polish]){
   const attempt=h.hub.coord.task(id)!.attempts;
   h.db.update('task',{id},t=>({corrected_at:t.ended_at,correction:'pushed',publish_error:null}));
   h.hub.store.write(emit=>{
    emit("room.message",`#task/${id}`,{report:id,attempt});
    emit("task.published",String(id),{kind:"correction",attempt});
   });
  }
  const later=Math.max(...[review,audit,gate,fix,polish].map(id=>h.hub.coord.task(id)!.ended_at!))+JOURNAL_DAYS*DAY+1;
  expect(prune(h.db,later).compacted).toBeGreaterThanOrEqual(5);
  for(const id of [review,audit,gate,fix,polish])expect(h.hub.coord.task(id)).toMatchObject({patch:'',compacted:1,changed:1});
  s=await h.hub.prs.get(repo,12,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[],missing_roles:[]});
  // Compaction does not turn an unapproved review into a change either.
  h.db.update('task',{id:review},{verdict:null,output:'Fixed the loop while reviewing.'});
  s=await h.hub.prs.get(repo,12,true);
  expect(kinds(s)).toEqual(['verdict-missing']);
  expect(detail(s,'verdict-missing')).toContain(`review (task ${review})`);
  expect(detail(s,'verdict-missing')).not.toContain('fix');
  // The pull request a result was published as is no evidence by itself: the migration (schema.ts,
  // user_version 19) decides for results from before the hub kept changed; at run time only changed and the
  // patch count, so a compacted change whose changed is 0 is unknown, not passing.
  h.db.update('task',{id:review},{verdict:'approve'});
  h.db.update('task',{id:fix},{changed:0,pull_url:'https://github.com/octo/project/pull/99'});
  s=await h.hub.prs.get(repo,12,true);
  expect(kinds(s)).toEqual(['verdict-missing']);
  expect(detail(s,'verdict-missing')).toContain(`fix (task ${fix})`);
  h.db.update('task',{id:fix},{changed:1});
  s=await h.hub.prs.get(repo,12,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
 }finally{await h.stop()}
});

test('pr_status: a published change reopened counts its latest attempt, not the pull request or verdict an earlier one left',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:12,title:'Faster joins',labels:[],user,pr:{head:B,headRef:'joins'}});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  h.hub.coord.defineRole('fix','Add the missing tests.');
  h.hub.rules.define('gate',{on:['pull_request.opened'],roles:[{role:'review'},{role:'fix'}]});
  await h.hub.start();
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const patch='diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n';
  const finish=async(output:string,p='')=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:p});return Number(a.task)};
  const run=async(role:string,output:string,p='')=>{h.hub.coord.open({repo,kind:'pr',number:12,ref:B,role,title:'Faster joins'});return finish(output,p)};
  const review=await run('review','Fine.\nVERDICT: approve');
  const fix=await run('fix','Added the missing test.',patch);
  // Published as its own pull request, then compacted: still a change, ready.
  h.db.update('task',{id:oneOf([review,fix])},t=>({pull_url:'https://github.com/octo/project/pull/99',published_at:t.ended_at}));
  const later=h.hub.coord.task(fix)!.ended_at!+JOURNAL_DAYS*DAY+1;
  expect(prune(h.db,later).compacted).toBeGreaterThanOrEqual(2);
  expect(h.hub.coord.task(fix)).toMatchObject({patch:'',compacted:1,changed:1});
  let s=await h.hub.prs.get(repo,12,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
  // Reopened: while it runs its earlier verdict and change are not shown or counted.
  h.hub.coord.reopen(review);
  h.hub.coord.reopen(fix);
  expect(h.hub.coord.task(review)).toMatchObject({state:'open',verdict:null,changed:0});
  expect(h.hub.coord.task(fix)).toMatchObject({state:'open',changed:0,pull_url:'https://github.com/octo/project/pull/99'});
  s=await h.hub.prs.get(repo,12,true);
  expect(s.ready_to_merge).toBe(false);
  expect(s.roles.find((r:any)=>r.role==='review')).toMatchObject({state:'assigned',verdict:null});
  // The redo changed nothing and gives no verdict: the old pull request does not make it pass.
  await finish('Nothing more to add.');
  await finish('Looked again.');
  expect(h.hub.coord.task(fix)).toMatchObject({state:'done',changed:0,patch:'',pull_url:'https://github.com/octo/project/pull/99'});
  s=await h.hub.prs.get(repo,12,true);
  expect(kinds(s)).toEqual(['verdict-missing']);
  expect(s.blockers[0].detail).toContain(`review (task ${review})`);
  expect(s.blockers[0].detail).toContain(`fix (task ${fix})`);
  expect(s.roles.find((r:any)=>r.role==='review')!.verdict).toBeNull();
  // Another redo that changes files, and a review that approves again: ready.
  h.hub.coord.reopen(review);
  await finish('Fine.\nVERDICT: approve');
  h.hub.coord.reopen(fix);
  await finish('Added another test.',patch);
  s=await h.hub.prs.get(repo,12,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
 }finally{await h.stop()}
});

test('which results changed files',()=>{
 const t={patch:'',changed:0};
 expect(changedFiles(t)).toBe(false);
 expect(changedFiles({...t,patch:'  \n'})).toBe(false);
 expect(changedFiles({...t,changed:1})).toBe(true);
 expect(changedFiles({...t,patch:'diff'})).toBe(true);
 expect(changedFiles({...t,pull_url:'https://github.com/o/r/pull/1'} as any)).toBe(false); // an earlier attempt's pull request
 expect(changedFiles({patch:''})).toBe(false); // a row from before changed was kept
});

test('metrics: merged fixes, lead times between stages, queue wait, rework and waste, cost per merged change',async()=>{
 let now=1_000_000_000;
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'a.txt':'a\n'}});
 gh.items.get(repo)!.push({number:6,title:'Wrong letter',labels:[],user});
 const h=await startHub({fake:gh,now:()=>now});
 try{
  await h.hub.start();
  const token=createToken(h.db,'brain');
  // The issue is opened, given to agents 10 s later; an agent takes it after 20 s more and finishes in 60 s.
  await h.webhook('issues',gh.payload('opened',repo,6));
  now+=10_000;
  await give(h,repo,6,'fix');
  now+=20_000;
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  now+=60_000;
  await c.request('task.usage',{task:a.task,attempt:a.attempt,input_tokens:900,output_tokens:100,cost_usd:0.5});
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch:'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n'});
  await shipDraft(h,Number(a.task));
  const t=h.hub.coord.task(Number(a.task))!;
  expect(t.pull_url).toContain('/pull/1000');
  // Reviewed on the pull request 100 s later, merged 200 s after that.
  now+=100_000;
  const r=h.hub.coord.open({repo,kind:'pr',number:1000,ref:'f'.repeat(40),role:'review',title:'Fix #6'});
  const b=await c.next('task.assign');
  await c.request('task.done',{task:b.task,attempt:b.attempt,output:'Good.\nVERDICT: approve',patch:''});
  now+=200_000;
  h.db.update('task',{id:t.id},{merged_at:now});
  // The merge closes the issue ("Fixes #6").
  gh.items.get(repo)![0]!.state='closed';
  await h.webhook('issues',gh.payload('closed',repo,6));
  // A task thrown away.
  const x=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'review',title:'x'});
  h.hub.coord.cancel(x.id,'no');
  const m=await h.tool(token,'metrics',{repo,since:now-86400_000});
  expect(m).toMatchObject({repo,merged_to_default:{count:1,prs:[{number:1000,task:String(t.id),item:6,base:'main',lead_ms:390_000}]},
   merged_intermediate:{count:0,prs:[]},issues_closed_by_merge:1,
   lead_times:{issue_to_assigned:{count:1,median_ms:30_000},assigned_to_pr:{count:1,median_ms:60_000},pr_to_reviewed:{count:1,median_ms:100_000},
    reviewed_to_merged:{count:1,median_ms:200_000},issue_to_merged:{count:1,median_ms:390_000}},
   activity:{queue_wait:{count:2,median_ms:10_000},wasted:{cancelled:1,stale:0}},outcomes:{drafts_merged:1,merged_as_published:{count:1,share:1},drafts_closed_unmerged:0,per_merged_fix:{tasks:3,tokens:1000,rounds:0},discarded:{tasks:0,share:0}},tokens:{total:1000,per_merged:1000},cost_usd:{total:0.5,per_merged:0.5}});
  expect(r.created).toBe(true);
  const hub=await h.tool(token,'metrics',{});
  expect(hub.projects).toEqual([expect.objectContaining({repo,merged_to_default:expect.objectContaining({count:1})})]);
  // A follow-up merged into a feature branch (a step of a stack) is not a fix on the default branch;
  // one whose base was moved to the default branch before its merge is.
  const stack=(number:number,target:string)=>{
   const o=h.hub.coord.open({repo,kind:'pr',number:5,ref:'e'.repeat(40),base:'main',target,role:`follow${number}`,title:'Follow-up'});
   h.db.update('task',{id:o.id},{state:'done',pull_url:`https://github.com/${repo}/pull/${number}`});
   gh.items.get(repo)!.push({number,title:'Follow-up',labels:[],user,pr:{head:String(number).repeat(40).slice(0,40),headRef:`kinetic/task-${o.id}`,base:target,merged:true},state:'closed'});
   return o.id;
  };
  stack(1001,'feature');
  const moved=stack(1002,'feature2');
  gh.items.get(repo)!.at(-1)!.pr!.base='main';
  now+=1000;
  await h.webhook('pull_request',gh.payload('closed',repo,1001));
  await h.webhook('pull_request',gh.payload('closed',repo,1002));
  const m2=await h.tool(token,'metrics',{repo,since:now-86400_000});
  expect(m2).toMatchObject({merged_to_default:{count:2},merged_intermediate:{count:1,prs:[{number:1001,base:'feature'}]},issues_closed_by_merge:1});
  expect(m2.merged_to_default.prs[0]).toMatchObject({number:1002,task:String(moved),base:'main'});
  // A board that is not an operator does not see them.
  const board=await h.connect(null);
  await expect(board.request('metrics',{})).rejects.toThrow('operators');
 }finally{await h.stop()}
});

test('pr_status: a stacked pull request whose base branch has a slash (kinetic/task-N) is resolved, listed and told',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push(
  {number:2891,title:'Groundwork',labels:[],user,pr:{head:'1'.repeat(40),headRef:'kinetic/task-510',mergeableState:'clean'}},
  {number:2892,title:'On top',labels:[],user,pr:{head:'2'.repeat(40),headRef:'kinetic/task-511',base:'kinetic/task-510',mergeableState:'clean'}},
  {number:2893,title:'Odd base',labels:[],user,pr:{head:'3'.repeat(40),headRef:'odd',base:'feat&x=1',mergeableState:'clean'}},
 );
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const token=createToken(h.db,'brain');
  // Kinetic has a part in #2892: a review queued on it.
  h.hub.coord.open({repo,kind:'pr',number:2892,ref:'2'.repeat(40),role:'review',title:'On top'});
  let s=await h.tool(token,'pr_status',{repo,number:2892});
  expect(s).toMatchObject({number:2892,base:{ref:'kinetic/task-510'},ready_to_merge:false,
   depends_on:[{number:2891,why:'stacked',state:'open',merged:false,url:`https://github.com/${repo}/pull/2891`}]});
  expect(kinds(s)).toContain('dependency');
  // The slash is sent as is, never percent-encoded (the path check refuses '%').
  expect(gh.calls.some(c=>c.includes('head=octo:kinetic/task-510&'))).toBe(true);
  // Listed by prs_status, not dropped as failed, and a pr.status event tells its blockers.
  const all=await h.tool(token,'prs_status',{repo});
  expect(all.failed).toBeUndefined();
  expect(all.prs.map((p:any)=>p.number)).toEqual([2892]);
  await h.hub.prs.check(repo,2892);
  expect(events(h,'pr.status').filter(e=>e.number===2892).at(-1)).toMatchObject({subject:`${repo}#2892`,ready_to_merge:false,
   blockers:expect.arrayContaining([expect.objectContaining({kind:'dependency'})])});
  // Its base merged: a merge into that branch would go no further, so it stays blocked until it has another base (#236).
  gh.items.get(repo)![0]!.pr!.merged=true;gh.items.get(repo)![0]!.state='closed';
  s=await h.hub.prs.get(repo,2892,true);
  expect(s.depends_on).toEqual([{number:2891,why:'stacked',state:'merged',merged:true,url:`https://github.com/${repo}/pull/2891`}]);
  expect(s.ready_to_merge).toBe(false);
  expect(s.blockers.filter((b:any)=>b.kind==='dependency')).toEqual([{kind:'dependency',detail:expect.stringContaining('kinetic/task-510 was merged already (#2891)')}]);
  gh.items.get(repo)![1]!.pr!.base='main';
  s=await h.hub.prs.get(repo,2892,true);
  expect(s.depends_on).toEqual([]);
  expect(kinds(s)).not.toContain('dependency');
  // A base the lookup cannot ask about safely: not ready, a dependency blocker says why.
  s=await h.hub.prs.get(repo,2893,true);
  expect(s).toMatchObject({base:{ref:'feat&x=1'},depends_on:[],ready_to_merge:false});
  expect(s.blockers).toContainEqual({kind:'dependency',detail:expect.stringContaining('feat&x=1')});
 }finally{await h.stop()}
});
test("pr_status links a Kinetic fix's issue, not one its partial work leaves open",async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Document and fix the writer',labels:['kinetic:fix'],user},{number:9,title:'Crash',labels:['kinetic:fix'],user});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  for(const n of [6,9])await give(h,repo,n,'fix');
  const token=createToken(h.db,'brain');
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:2,projects:'all'});
  const patches:Record<number,string>={
   6:'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Project\n+# Project: the reader\n',
   9:'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n'};
  for(let i=0;i<2;i++){
   const a=await c.next('task.assign');
   await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:patches[h.hub.coord.task(Number(a.task))!.number]!});
   await shipDraft(h,Number(a.task));
  }
  const linked:Record<number,number[]>={};
  for(const p of gh.pulls){
   gh.items.get(repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user,pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head}});
   const issue=Number(/#(\d+)/.exec(p.title)![1]);
   linked[issue]=(await h.tool(token,'pr_status',{repo,number:p.number})).linked_issues;
  }
  expect(linked).toEqual({6:[],9:[9]});
 }finally{await h.stop()}
});


test('only a complete verdict on the last nonblank line counts, but a request for changes anywhere fails closed',()=>{
 expect(verdictOf('VERDICT: approve\nVERDICT: changes\r\n  ')).toBe('changes');
 // The prompt's own wording, a full stop, and a signature after a request for changes.
 expect(verdictOf('Fine.\nVERDICT: approve (it can be merged as it is)')).toBe('approve');
 expect(verdictOf('Fine.\nVERDICT: approve.')).toBe('approve');
 for(const output of ['Wrong.\nVERDICT: changes (it needs changes first)','Wrong.\nVERDICT: changes.','Wrong.\nVERDICT: changes\n\n-- bot','> VERDICT: changes\nI agree.'])
  expect(verdictOf(output)).toBe('changes');
 expect(verdictOf('VERDICT: changes\nFixed since.\nVERDICT: approve')).toBe('approve');
 expect(verdictOf('OK\n**VERDICT: approve**')).toBe('approve');
 expect(verdictOf('**Verdict:** comment')).toBe('comment');
 for(const output of ['VERDICT: approve\nActually no','VERDICT: approve if fixed','VERDICT: approve\nVERDICT: fail','VERDICT:\napprove','> VERDICT: approve','not VERDICT: approve',''])expect(verdictOf(output)).toBeNull();
});

// ---- Dependents of a merged pull request (#236) ----

const sha=(n:number)=>String(n).padStart(2,'0').repeat(20);
type Pull={n:number,body?:string,base?:string,ref?:string};
// A hub with these pull requests, each checked once (its pr_state recorded) unless `recorded` leaves it out.
async function dependents(pulls:Pull[],f:(w:Awaited<ReturnType<typeof make>>)=>Promise<void>,recorded=pulls.map(p=>p.n),default_branch='main'){
 const w=await make(pulls,default_branch);
 try{
  for(const n of recorded)await w.h.hub.prs.check(repo,n);
  await f(w);
 }finally{await w.h.stop()}
}
async function make(pulls:Pull[],default_branch:string){
 const gh=fakeGitHub(),logs:Record<string,any>[]=[];
 gh.addRepo(9,{id:100,full_name:repo,default_branch});
 for(const {n,body,base,ref} of pulls)gh.items.get(repo)!.push({number:n,title:`Change ${n}`,body,labels:[],user,pr:{head:sha(n),headRef:ref??`branch-${n}`,...base?{base}:{}}});
 const h=await startHub({fake:gh,prStatus:{delayMs:0},log:e=>{logs.push(e)}});
 await h.hub.start();
 const item=(n:number)=>gh.items.get(repo)!.find(i=>i.number===n)!;
 const w={gh,h,logs,item,
  // The checks soon() started, and any they led to, are over.
  async idle(){for(let i=0;i<3;i++){await Bun.sleep(5);await h.hub.prs.idle()}},
  // The time soon() needs to start a check, with one held.
  tick:()=>Bun.sleep(20),
  async sends(action:string,n:number,extra={}){expect((await h.webhook('pull_request',gh.payload(action,repo,n,extra))).ok).toBe(true)},
  async merges(n:number){item(n).state='closed';item(n).pr!.merged=true;await w.sends('closed',n)},
  // How often a check read pull request n itself while f ran: its reviews are read once by each, and by nothing else.
  async reads(n:number|number[],f:()=>Promise<unknown>){
   const from=gh.calls.length;
   await f();await w.idle();
   const of=(x:number)=>gh.calls.slice(from).filter(c=>c.startsWith(`GET /repos/${repo}/pulls/${x}/reviews`)).length;
   return Array.isArray(n)?n.map(of):of(n);
  },
  row:(n:number)=>toldState(h,n),told:(n:number)=>statusOf(h,n),
  // As an older hub wrote it.
  legacy(n:number){const {waits_on:_,...status}=toldState(h,n);h.db.update('pr_state',{repo,number:n},{status:JSON.stringify(status)})},
 };
 return w;
}

test('pr.status: a merge refreshes the pull requests recorded as waiting for it, once; no other event does (#236)',()=>
 dependents([{n:5,body:'Depends on #7'},{n:7},{n:8,base:'branch-7'},{n:9},{n:10,body:'Depends on #20'},{n:20}],async w=>{
  const all=[5,8,10],quiet=async(f:()=>Promise<unknown>)=>{
   const told=events(w.h,'pr.status').length;
   expect(await w.reads(all,f)).toEqual([0,0,0]);
   // Those without a dependency tell of themselves, never of these.
   expect(events(w.h,'pr.status').slice(told).filter(e=>all.includes(e.number))).toEqual([]);
  };
  expect(w.row(5)).toEqual({ready_to_merge:false,blockers:['dependency'],head:sha(5),checks:'none',waits_on:[7]});
  expect(w.told(5)[0]).not.toHaveProperty('waits_on');
  // Closed without a merge, reopened, given another base, and an unrelated merge.
  w.item(7).state='closed';
  await quiet(()=>w.sends('closed',7));
  expect((await w.h.hub.prs.get(repo,5,true)).blockers).toEqual([{kind:'dependency',detail:'depends on #7 (named, closed), not merged'}]);
  w.item(7).state='open';
  await quiet(()=>w.sends('reopened',7));
  w.item(7).pr!.base='release';
  await quiet(()=>w.sends('edited',7,{changes:{base:{ref:{from:'main'}}}}));
  await quiet(()=>w.merges(9));
  // The merge: each that waits for it, by name or by its base, read once and told once.
  expect(await w.reads(all,()=>w.merges(7))).toEqual([1,1,0]);
  for(const n of [5,8]){
   expect(w.row(n)).toEqual({ready_to_merge:true,blockers:[],head:sha(n),checks:'none',waits_on:[]});
   expect(w.told(n)).toHaveLength(2);
   expect(w.told(n)[1]).toMatchObject({ready_to_merge:true,blockers:[],added:[],removed:['dependency']});
  }
  expect(events(w.h,'item.closed').filter(e=>e.number===5)).toEqual([]);
  // Sent again.
  await quiet(()=>w.sends('closed',7));
  expect(w.row(10)).toMatchObject({blockers:['dependency'],waits_on:[20]});
 }));

test('pr.status: the merge webhook sent again while the refresh reads adds no read (#236)',()=>
 dependents([{n:5,body:'Depends on #7'},{n:7}],async w=>{
  const held=w.gh.hold(`GET /repos/${repo}/pulls/5/reviews`);
  expect(await w.reads(5,async()=>{
   await w.merges(7);
   await held.reached;
   await w.sends('closed',7);
   await Bun.sleep(5);
   held.release();
  })).toBe(1);
  expect(w.told(5)).toHaveLength(2);
 }));

// The check reads #7 open and is held after it, at GraphQL (the read after the dependencies).
for(const recorded of [true,false])
 test(`pr.status: a check that read the prerequisite before its merge is followed by one more (${recorded?'recorded before':'its first check'}) (#236)`,()=>
  dependents([{n:5,body:'Depends on #7'},{n:7},{n:9}],async w=>{
   const held=w.gh.hold('POST /graphql');
   // Its own read is counted too.
   expect(await w.reads(5,async()=>{
    const check=w.h.hub.prs.check(repo,5);
    await held.reached;
    await w.merges(7);
    if(recorded)await w.tick();
    held.release();
    await check;
   })).toBe(2);
   expect(w.row(5)).toMatchObject({ready_to_merge:true,blockers:[],waits_on:[]});
   expect(w.told(5).map(e=>e.ready_to_merge)).toEqual([false,true]);
   // Not after an unrelated merge, nor one closed without a merge.
   w.item(5).body='Depends on #20';
   const other=w.gh.hold('POST /graphql');
   expect(await w.reads(5,async()=>{
    const check=w.h.hub.prs.check(repo,5);
    await other.reached;
    await w.merges(9);
    other.release();
    await check;
   })).toBe(1);
  },recorded?[5,7,9]:[]));

test('pr_status: a kinetic/task-N base that is merged, unverifiable or without a pull request blocks until retargeted, and only that clears (#236)',()=>
 dependents([{n:8,body:'Depends on #20',base:'kinetic/task-7',ref:'kinetic/task-8'},{n:7,ref:'kinetic/task-7'},{n:20},{n:11,base:'kinetic/task-99'}],async w=>{
  const detail=async(n:number)=>(await w.h.hub.prs.get(repo,n,true)).blockers.map(b=>[b.kind,b.detail]);
  const named=['dependency','depends on #20 (named, open), not merged'];
  expect(w.row(8).waits_on).toEqual([20,7]);
  expect(await w.reads(8,()=>w.merges(7))).toBe(1);
  // Still blocked, so nothing is told; what it waits for is kept up to date.
  expect(w.told(8)).toHaveLength(1);
  expect(w.row(8)).toMatchObject({ready_to_merge:false,blockers:['dependency'],waits_on:[20]});
  expect(await detail(8)).toEqual([named,['dependency',expect.stringContaining('kinetic/task-7 was merged already (#7)')]]);
  expect(await detail(11)).toEqual([['dependency',expect.stringContaining('GitHub lists no pull request of it')]]);
  for(const status of [502,200,404]){
   w.gh.limits.fail={call:`GET /repos/${repo}/pulls?head=`,status,times:1};
   expect(await detail(8)).toEqual([named,['dependency',expect.stringContaining('GitHub did not say whether another pull request is under its base branch kinetic/task-7')]]);
  }
  // Retargeted: only its base's blocker goes; #20 holds it until it merges.
  w.item(8).pr!.base='main';
  expect(await w.reads(8,()=>w.sends('edited',8,{changes:{base:{ref:{from:'kinetic/task-7'}}}}))).toBe(1);
  expect(await detail(8)).toEqual([named]);
  expect(await w.reads(8,()=>w.merges(20))).toBe(1);
  expect(w.row(8)).toMatchObject({ready_to_merge:true,blockers:[]});
  expect(w.told(8).map(e=>e.ready_to_merge)).toEqual([false,true]);
 }));

test('pr_status: an ordinary base is clear only when GitHub answers with a list; no answer or a malformed one blocks until a later read (#236)',()=>
 dependents([{n:8,base:'develop'},{n:9}],async w=>{
  expect(w.row(8)).toEqual({ready_to_merge:true,blockers:[],head:sha(8),checks:'none',waits_on:[]});
  const lookup=`GET /repos/${repo}/pulls?head=`,read=()=>w.h.hub.prs.get(repo,8,true);
  const unsure={ready_to_merge:false,base:{ref:'develop',unverified:true},depends_on:[],blockers:[{kind:'dependency',detail:expect.stringContaining('under its base branch develop')}]};
  for(const status of [502,403,200]){
   w.gh.limits.fail={call:lookup,status,times:1};
   expect(await read()).toMatchObject(unsure);
   expect(await read()).toMatchObject({ready_to_merge:true,blockers:[],base:{ref:'develop'}});
  }
  // A list with something else in it.
  w.gh.pulls.push({repo,number:'x' as any,title:'',head:'develop',base:'main',body:'',html_url:''});
  expect(await read()).toMatchObject(unsure);
  // Recorded so, what it waits for is not known: any merge has it read again, until GitHub answers.
  await w.h.hub.prs.check(repo,8);
  expect(w.row(8)).toEqual({ready_to_merge:false,blockers:['dependency'],head:sha(8),checks:'none'});
  w.gh.pulls.pop();
  expect(await w.reads(8,()=>w.merges(9))).toBe(1);
  expect(w.row(8)).toEqual({ready_to_merge:true,blockers:[],head:sha(8),checks:'none',waits_on:[]});
 }));

test('pr_status: while GitHub does not name the default branch, no base is taken for it (#236)',()=>
 dependents([{n:8,base:'main'},{n:7,ref:'main',base:'develop'}],async w=>{
  const read=w.gh.hold(`GET /repos/${repo}/pulls/8/reviews`),status=w.h.hub.prs.get(repo,8,true);
  await read.reached;
  // The reviews and the read after them, the repository's.
  w.gh.limits.fail={call:`GET /repos/${repo}`,status:502,times:2};
  read.release();
  expect(await status).toMatchObject({ready_to_merge:false,depends_on:[{number:7,why:'stacked',state:'open'}]});
 },[],'develop'));

test('pr_status: a stacked base is read beside five named dependencies (#236)',()=>
 dependents([{n:8,body:'Depends on #21, #22, #23, #24, #25',base:'kinetic/task-7'},{n:7,ref:'kinetic/task-7'},...[21,22,23,24,25].map(n=>({n}))],async w=>{
  expect(w.row(8).waits_on).toEqual([21,22,23,24,25,7]);
  for(const n of [21,22,23,24,25])expect(await w.reads(8,()=>w.merges(n))).toBe(1);
  // The five are merged: its open base still blocks it, and so does the merged one.
  expect(w.row(8)).toMatchObject({ready_to_merge:false,blockers:['dependency'],waits_on:[7]});
  expect(await w.reads(8,()=>w.merges(7))).toBe(1);
  expect(w.row(8)).toMatchObject({ready_to_merge:false,blockers:['dependency'],waits_on:[]});
  expect((await w.h.hub.prs.get(repo,8,true)).blockers).toEqual([{kind:'dependency',detail:expect.stringContaining('was merged already (#7)')}]);
 }));

// ---- More named dependencies than are checked (#241) ----

const range=(from:number,to:number)=>Array.from({length:to-from+1},(_,i)=>from+i);
const names=(ns:number[])=>`Depends on ${ns.map(x=>`#${x}`).join(', ')}`;
const prereqs=(ns:number[])=>ns.map(x=>({n:x}));
const merge=(w:Awaited<ReturnType<typeof make>>,ns:number[])=>{for(const x of ns){w.item(x).state='closed';w.item(x).pr!.merged=true}};
// The dependencies one status read of #8 looked up, in order: each is read as a pull request, and as nothing else.
async function looked(w:Awaited<ReturnType<typeof make>>){
 const from=w.gh.calls.length,s=await w.h.hub.prs.get(repo,8,true);
 const nums=w.gh.calls.slice(from).map(c=>c.match(new RegExp(`^GET /repos/${repo}/pulls/(\\d+)$`))?.[1]).filter(Boolean).map(Number).filter(x=>x!==8);
 return {s,nums};
}
const overflow=(...shown:number[])=>({kind:'dependency' as const,detail:expect.stringMatching(new RegExp(`checks only the first five.*not checked include ${shown.map(x=>`#${x}`).join(', ')},.*edit its description to name at most five$`))});

for(const [what,named,shown] of [['a sixth named dependency',range(21,26),[26]],['more than ten named dependencies',range(21,33),[26,27,28]]] as const)
 test(`pr_status: ${what}, past the five checked, blocks and says to edit the description (#241)`,()=>
  dependents([{n:8,body:names([...named])},...prereqs([...named])],async w=>{
   merge(w,range(21,25));
   const {s,nums}=await looked(w);
   expect(nums).toEqual(range(21,25));
   expect(s).toMatchObject({ready_to_merge:false,depends_on:range(21,25).map(x=>({number:x,why:'body',merged:true}))});
   expect(s.blockers).toEqual([overflow(...shown)]);
   // The detail names some of those left out, never as all of them.
   expect(s.blockers[0]!.detail).not.toMatch(/#29/);
   // Recorded so, it waits for no merge: only an edit of its description clears it.
   await w.h.hub.prs.check(repo,8);
   expect(w.row(8)).toEqual({ready_to_merge:false,blockers:['dependency'],head:sha(8),checks:'none',waits_on:[]});
   w.item(8).body=names(range(21,25));
   expect(await w.reads(8,()=>w.sends('edited',8,{changes:{body:{from:names([...named])}}}))).toBe(1);
   expect(w.row(8)).toEqual({ready_to_merge:true,blockers:[],head:sha(8),checks:'none',waits_on:[]});
  },[]));

test('pr_status: repeated names and its own number do not count toward the five (#241)',()=>
 dependents([{n:8,body:'Depends on #21, #21, #8, #22 and #23. Requires #8, #24, #22. Blocked by #25, #21, #8'},...prereqs(range(21,25))],async w=>{
  merge(w,range(21,25));
  const {s,nums}=await looked(w);
  expect(nums).toEqual(range(21,25));
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
 },[]));

test('pr_status: five named and a sixth taken for no more than its base, or a separate base, are all checked (#241)',()=>
 dependents([{n:8,base:'branch-7'},{n:7},...prereqs(range(21,25))],async w=>{
  merge(w,range(21,25));
  const base=[{kind:'dependency',detail:'depends on #7 (its base branch, open), not merged'}];
  for(const body of [names(range(21,25)),names([...range(21,25),7]),names([7,...range(21,25)])]){
   w.item(8).body=body;
   const {s,nums}=await looked(w);
   expect(nums.sort((a,b)=>a-b)).toEqual([7,...range(21,25)]);
   expect(s).toMatchObject({ready_to_merge:false,blockers:base});
  }
  // Merged, an ordinary base is no blocker.
  merge(w,[7]);
  for(const body of [names(range(21,25)),names([...range(21,25),7])]){
   w.item(8).body=body;
   expect(await w.h.hub.prs.get(repo,8,true)).toMatchObject({ready_to_merge:true,blockers:[]});
  }
  // A seventh, beside its base, is not.
  w.item(8).body=names([...range(21,25),7,26]);
  w.gh.items.get(repo)!.push({number:26,title:'Change 26',labels:[],user,pr:{head:sha(26),headRef:'branch-26'}});
  const {s,nums}=await looked(w);
  expect(nums.sort((a,b)=>a-b)).toEqual([7,...range(21,25)]);
  expect(s).toMatchObject({ready_to_merge:false,blockers:[overflow(26)]});
 },[]));

test('pr_status: up to five named are each read once, with no overflow blocker (#241)',()=>
 dependents([{n:8},...prereqs(range(21,25))],async w=>{
  for(const k of [0,1,5]){
   w.item(8).body=k?names(range(21,20+k)):'';
   const {s,nums}=await looked(w);
   expect(nums).toEqual(range(21,20+k));
   expect(s.blockers.every(b=>!/checks only the first five/.test(b.detail))).toBe(true);
  }
 },[]));

test('pr.status: a row from an older hub that shows a dependency is read once at the next merge (#236)',()=>
 dependents([{n:5,body:'Depends on #7'},{n:6,body:'Depends on #20'},{n:7},{n:9},{n:12},{n:20},{n:13,body:'Depends on #20'}],async w=>{
  w.item(13).state='closed';
  await w.h.hub.prs.check(repo,13);
  for(const n of [5,6,12,13])w.legacy(n);
  // #7 merged while that hub ran: it is known only by reading.
  w.item(7).state='closed';w.item(7).pr!.merged=true;
  expect(await w.reads([5,6,12,13],()=>w.merges(9))).toEqual([1,1,0,0]);
  expect(w.row(5)).toEqual({ready_to_merge:true,blockers:[],head:sha(5),checks:'none',waits_on:[]});
  expect(w.told(5)).toHaveLength(2);
  // The same status told: what it waits for is recorded without an event.
  expect(w.row(6)).toEqual({ready_to_merge:false,blockers:['dependency'],head:sha(6),checks:'none',waits_on:[20]});
  expect(w.told(6)).toHaveLength(1);
  expect(await w.reads([5,6,13],()=>w.merges(12))).toEqual([0,0,0]);
 }));

test('pr.status: a merge refreshes at most 20 dependents, those that name it before older rows, and logs the others (#236)',()=>{
 const deps=Array.from({length:22},(_,i)=>30+i),old=60;
 return dependents([{n:7},...deps.map(n=>({n,body:'Depends on #7'})),{n:old,body:'Depends on #7'}],async w=>{
  w.legacy(old);
  // One of those left out is being checked, having read #7 open: it gets no read past the limit either.
  const held=w.gh.hold('POST /graphql'),check=w.h.hub.prs.check(repo,30);
  await held.reached;
  const reads=await w.reads([...deps,old],async()=>{await w.merges(7);await w.tick();held.release();await check}) as number[];
  expect(reads).toEqual([0,0,...Array(20).fill(1),0]);
  expect(w.logs.filter(e=>e.left_out)).toEqual([{level:'warn',job:'pr-status',repo,number:7,limit:20,left_out:[31,30,old]}]);
  expect(deps.map(n=>w.row(n).ready_to_merge)).toEqual([false,false,...Array(20).fill(true)]);
 });
});
