import {test,expect} from 'bun:test';
import {verdictOf} from './coordinator';
import {createToken} from './tokens';
import {fakeGitHub,give,shipDraft,startHub,type StartedHub} from './testing';
import {changedFiles,dependsOn,linkedIssues} from './prs';
import {prune,DAY,JOURNAL_DAYS} from './retention';
import {spread} from './metrics';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrations} from './schema';
import {importSqlite} from './import-sqlite';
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
  // Without GraphQL, blocked alone still blocks, and says why it likely is.
  gh.graphql.delete(`${repo}#87`);
  s=await h.hub.prs.get(repo,87,true);
  expect(kinds(s)).toEqual(['blocked-by-protection']);
  expect(s.blockers[0].detail).toContain('required review');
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
  expect(e.blockers[0].detail).toContain('required review');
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
  // Its base merged: nothing in the way any more.
  gh.items.get(repo)![0]!.pr!.merged=true;gh.items.get(repo)![0]!.state='closed';
  s=await h.hub.prs.get(repo,2892,true);
  expect(s.depends_on).toEqual([{number:2891,why:'stacked',state:'merged',merged:true,url:`https://github.com/${repo}/pull/2891`}]);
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


for(const from of [14,15,17,18])test(`pr_status on a hub upgraded from a populated user_version ${from} database: legacy, compacted, stale and reopened results`,async()=>{
 // The SQLite database such a hub left, imported into Rayforce (import-sqlite.ts) as the hub starts.
 const dir=mkdtempSync(join(tmpdir(),'kinetic-prs-')),path=join(dir,'hub.db');
 const db=new Database(path);
 for(let v=0;v<from;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO node (pin,login,agents,seen_at,detail) VALUES ('gone','alice',2,5,'{\"name\":\"old box\"}')");
 if(from>=15)db.run("UPDATE node SET replaced_by='newer',replaced_at=6 WHERE pin='gone'");
 const pull='https://github.com/octo/project/pull/99',old='a'.repeat(40);
 const add=(role:string,o:{ref?:string,verdict?:string,output?:string,pull?:string,ended:number,published?:number,attempts:number[]})=>{
  const id=Number(db.run(`INSERT INTO task (repo,kind,number,ref,role,title,state,attempts,created_at,patch,output,verdict,pull_url,compacted,ended_at,published_at)
   VALUES (?,'pr',12,?,?,'Faster joins','done',?,1,'',?,?,?,1,?,?)`,[repo,o.ref??B,role,o.attempts.length,o.output??null,o.verdict??null,o.pull??null,o.ended,o.published??null]).lastInsertRowid);
  o.attempts.forEach((at,i)=>db.run("INSERT INTO attempt (task,n,node,assigned_at,ended_at,outcome) VALUES (?,?,'gone',?,?,'done')",[id,i+1,at-1,at]));
  return id;
 };
 // All compacted, as retention leaves results older than thirty days.
 const review=add('review',{verdict:'approve',output:'Sound.\nVERDICT: approve',ended:10,attempts:[10]});            // approved
 const auditA=add('audit-a',{output:'**Verdict:** FAIL\n\nThe bound check is missing.',ended:10,attempts:[10]});   // prose only
 const legacy=add('audit-c',{output:'Fine.\nVERDICT: approve',ended:10,attempts:[10]});                              // before task.verdict: read from output
 const fix=add('fix',{pull,ended:10,published:20,attempts:[10]});                                          // published change
 const polish=add('polish',{pull,ended:30,published:20,attempts:[10,30]});                                           // reopened after publishing, redone with nothing
 add('audit-b',{ref:old,verdict:'approve',output:'VERDICT: approve',ended:10,attempts:[10]});                        // approved an older head
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:12,title:'Faster joins',labels:[],user,pr:{head:B,headRef:'joins'}});
 db.close();
 const rdb=new Rdb();
 expect(importSqlite(path,rdb)).toMatchObject({version:from});
 const h=await startHub({db:rdb,fake:gh,prStatus:{delayMs:0}});
 try{
  expect(rdb.get('node',{pin:'gone'},{cols:['login','agents','seen_at','detail','replaced_by','replaced_at','forgotten_at']})).toEqual(
   {login:'alice',agents:2,seen_at:5,detail:'{"name":"old box"}',replaced_by:from>=15?'newer':null,replaced_at:from>=15?6:null,forgotten_at:null});
  expect([review,auditA,legacy,fix,polish].map(id=>h.hub.coord.task(id)!.changed)).toEqual([0,0,0,1,0]);
  for(const r of ['audit-a','audit-b','audit-c','fix','polish'])h.hub.coord.defineRole(r,`Do ${r}.`);
  h.hub.rules.define('gate',{on:['pull_request.opened'],roles:['review','audit-a','audit-b','audit-c','fix','polish'].map(role=>({role}))});
  await h.hub.start();
  const detail=(s:any,kind:string)=>s.blockers.find((b:any)=>b.kind===kind)?.detail??'';
  let s=await h.hub.prs.get(repo,12,true);
  expect(s.ready_to_merge).toBe(false);
  expect(kinds(s)).toEqual(['missing-role','verdict-missing']);
  expect(s.missing_roles).toEqual(['audit-b']);
  expect(detail(s,'verdict-missing')).toContain(`audit-a (task ${auditA})`);
  expect(detail(s,'verdict-missing')).toContain(`polish (task ${polish})`);
  for(const x of ['review','audit-c','fix'])expect(detail(s,'verdict-missing')).not.toContain(x);
  expect(s.roles.find((r:any)=>r.role==='audit-c')?.verdict).toBe('approve');
  // Agents redo them through task.done.
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const finish=async(output:string,patch='')=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});return Number(a.task)};
  h.hub.coord.open({repo,kind:'pr',number:12,ref:B,role:'audit-b',title:'Faster joins'});
  await finish('VERDICT: approve');
  h.hub.coord.reopen(auditA);
  await finish('Bound check added.\nVERDICT: approve');
  h.hub.coord.reopen(polish);
  await finish('Tidied.\nVERDICT: approve','diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n');
  s=await h.hub.prs.get(repo,12,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[],missing_roles:[]});
  // A reopened review loses its approval at once; redone without a verdict line it is unknown, not passing.
  h.hub.coord.reopen(review);
  expect(h.hub.coord.task(review)).toMatchObject({verdict:null,changed:0});
  s=await h.hub.prs.get(repo,12,true);
  expect(s.ready_to_merge).toBe(false);
  expect(s.roles.find((r:any)=>r.role==='review')?.verdict).toBeNull();
  await finish('LGTM, approved.');
  s=await h.hub.prs.get(repo,12,true);
  expect(kinds(s)).toEqual(['verdict-missing']);
  expect(detail(s,'verdict-missing')).toContain(`review (task ${review})`);
 }finally{await h.stop();rmSync(dir,{recursive:true,force:true})}
// A whole legacy database is made, migrated and imported: seconds, more on a busy machine.
},30_000);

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
