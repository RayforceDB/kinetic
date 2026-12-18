import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// What keeps a pull request from merging (prs.ts; HUB.md, Pull request status and Holding a merge):
// findings that stand past a new head, people's change requests, and holds on the hub.

const repo='octo/project',user={id:42,login:'maintainer'};
const A='a'.repeat(40),B='b'.repeat(40);
const kinds=(s:any)=>s.blockers.map((b:any)=>b.kind).sort();
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string,public:number}>('event',{type},{order:'seq',cols:['subject','data','public']})
 .map(e=>({subject:e.subject,public:e.public,...JSON.parse(e.data)}));
// Calls that would write to GitHub.
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c));

async function world(o:{operators?:string[]}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 // A person's pull request, as RayforceDB/rayforce#2827: clean on GitHub, checks green.
 gh.items.get(repo)!.push({number:27,title:'Parallel joins',labels:[],user:{id:5,login:'erin'},pr:{head:A,headRef:'joins',mergeableState:'clean'}});
 gh.checkRuns.set(A,[{name:'ci',status:'completed',conclusion:'success'}]);
 gh.checkRuns.set(B,[{name:'ci',status:'completed',conclusion:'success'}]);
 const h=await startHub({fake:gh,prStatus:{delayMs:0},...o.operators?{operators:o.operators}:{}});
 h.hub.coord.defineRole('verify','Check one claim.');
 await h.hub.start();
 const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
 await c.request('ready',{agents:1,projects:'all'});
 return {gh,h,c};
}
async function run(h:StartedHub,c:BusClient,role:string,ref:string,output:string){
 const o=h.hub.coord.open({repo,kind:'pr',number:27,ref,role,title:'Parallel joins'});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
 return String(o.id);
}
async function moveHead(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,sha:string){
 gh.items.get(repo)!.find(i=>i.number===27)!.pr!.head=sha;
 await h.webhook('pull_request',gh.payload('synchronize',repo,27));
}

test('#2827: a review that asked for changes at an older head blocks until a review of that role approves; a verdict at this head blocks as before',async()=>{
 const {gh,h,c}=await world();
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  // The review finds a reproducible deadlock at A.
  const first=await run(h,c,'review',A,'Two workers wait on each other: reproduced with the attached probe.\nVERDICT: changes');
  let s=await h.tool(lead,'pr_status',{repo,number:27});
  expect(kinds(s)).toEqual(['verdict-changes']);
  expect(s.blockers[0].tasks).toEqual([first]);
  // The head moves (a push that does not say it fixes it); nothing reviews B. Before, this was ready_to_merge.
  await moveHead(h,gh,B);
  s=await h.hub.prs.get(repo,27,true);
  expect(s.head.sha).toBe(B);
  expect(s.ready_to_merge).toBe(false);
  expect(kinds(s)).toEqual(['findings-unresolved']);
  expect(s.blockers[0]).toMatchObject({kind:'findings-unresolved',tasks:[first]});
  expect(s.blockers[0].detail).toContain(`review (task ${first}, at ${A.slice(0,10)})`);
  // Another role approving at B does not answer the review's findings, nor does a review that cannot tell.
  await run(h,c,'verify',B,'The probe no longer hangs.\nVERDICT: approve');
  const unsure=await run(h,c,'review',B,'Could not run the probe.\nVERDICT: comment');
  s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual(['findings-unresolved']);
  expect(s.blockers[0].tasks).toEqual([first]);
  // A review at B that asks for changes again blocks as verdict-changes (this head), not twice.
  h.hub.coord.reopen(Number(unsure));
  let a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Still hangs.\nVERDICT: changes',patch:''});
  s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual(['verdict-changes']);
  // A review at B approves: ready.
  h.hub.coord.reopen(Number(unsure));
  a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed: the lock order is consistent now.\nVERDICT: approve',patch:''});
  s=await h.hub.prs.get(repo,27,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
  // An approval at an older head followed by a newer head is no finding: what is missing is the rules' business.
  await moveHead(h,gh,'c'.repeat(40));
  gh.checkRuns.set('c'.repeat(40),[{name:'ci',status:'completed',conclusion:'success'}]);
  s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual([]);
 }finally{await h.stop()}
});

test('people: a change request by someone with write access blocks until they approve or it is dismissed; others\' words are attention, not blockers',async()=>{
 const {gh,h}=await world();
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  gh.permissions.set(`${repo} carol`,'maintain');
  gh.commits.set(A,{tree:'t',parents:[],message:'joins',date:'2026-12-05T00:00:00Z'});
  const k=`${repo}#27`;
  gh.reviews.set(k,[
   {id:1,user:{login:'dave'},state:'CHANGES_REQUESTED',body:'This deadlocks under load.',submitted_at:'2026-12-06T00:00:00Z',commit_id:A,html_url:'https://github.com/octo/project/pull/27#pullrequestreview-1'},
   {id:2,user:{login:'carol'},state:'CHANGES_REQUESTED',body:'Please split it.',submitted_at:'2026-12-06T01:00:00Z',commit_id:A},
   // A comment after a change request does not withdraw it.
   {id:3,user:{login:'carol'},state:'COMMENTED',body:'Any news?',submitted_at:'2026-12-06T02:00:00Z',commit_id:A},
   {id:4,user:{login:'ci-bot[bot]',type:'Bot'},state:'COMMENTED',body:'Coverage 80%',submitted_at:'2026-12-06T03:00:00Z',commit_id:A},
  ]);
  gh.comments.set(k,[
   {id:1,body:'Old remark, before this head.',html_url:'https://github.com/octo/project/pull/27#issuecomment-1',created_at:'2026-12-04T00:00:00Z',user:{login:'frank'}} as any,
   {id:2,body:'I reproduced a deadlock with 8 threads, see the gist.',html_url:'https://github.com/octo/project/pull/27#issuecomment-2',created_at:'2026-12-06T04:00:00Z',user:{login:'frank'}} as any,
   {id:3,body:'Signed by Kinetic',html_url:'https://github.com/octo/project/pull/27#issuecomment-3',created_at:'2026-12-06T05:00:00Z',user:{login:'kinetic[bot]'},performed_via_github_app:{id:1}} as any,
  ]);
  let s=await h.tool(lead,'pr_status',{repo,number:27});
  expect(kinds(s)).toEqual(['changes-requested']);
  expect(s.blockers[0].detail).toContain('carol');
  expect(s.blockers[0].detail).not.toContain('dave');
  expect(s.head_at).toBe(Date.parse('2026-12-05T00:00:00Z'));
  // Attention: dave's change request first (it has a note), then the newest words since the head; no bots, nothing before the head.
  expect(s.attention.map((x:any)=>[x.kind,x.author,x.state??null])).toEqual([
   ['review','dave','changes_requested'],['comment','frank',null],['review','carol','commented'],['review','carol','changes_requested']]);
  expect(s.attention[0].note).toContain('without write access');
  expect(s.attention[1]).toMatchObject({text:'I reproduced a deadlock with 8 threads, see the gist.',url:'https://github.com/octo/project/pull/27#issuecomment-2'});
  // carol approves later: the blocker goes.
  gh.reviews.set(k,[...gh.reviews.get(k)!,{id:5,user:{login:'carol'},state:'APPROVED',body:'',submitted_at:'2026-12-07T00:00:00Z',commit_id:A}]);
  s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual([]);
  expect(s.ready_to_merge).toBe(true);
  // A change request that was dismissed does not block either.
  gh.reviews.set(k,[{id:6,user:{login:'carol'},state:'DISMISSED',body:'Please split it.',submitted_at:'2026-12-06T01:00:00Z',commit_id:A}]);
  s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual([]);
  // An app's change request (Kinetic's own item_review) counts without asking who may write.
  gh.reviews.set(k,[{id:7,user:{login:'kinetic[bot]',type:'Bot'},state:'CHANGES_REQUESTED',body:'Hold on.',submitted_at:'2026-12-06T01:00:00Z',commit_id:A}]);
  s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual(['changes-requested']);
  expect(s.attention.map((x:any)=>x.author)).toEqual(['frank']);
  // Nothing was written to GitHub to find this out.
  expect(writes(gh)).toEqual([]);
 }finally{await h.stop()}
});

test('a draft review at the revision published as the head asks for changes: it blocks; at an earlier head, it stands until approved',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 try{
  h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
  await h.hub.start();
  await give(h,repo,6,'fix');
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const c=await h.connect(h.pairNode({login:'bob',id:8}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  let a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch:'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n'});
  await h.hub.publish.idle();
  a=await c.next('task.assign');
  const review=Number(a.task);
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Sound.\nRAN: bun test\nVERDICT: approve',patch:''});
  await h.hub.publish.idle();
  await h.tool(lead,'draft_publish',{repo,number:6,why:'Review approved revision 1.'});
  const pull=gh.pulls[0]!,head=gh.refs.get(`${repo} ${pull.head}`)!;
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:pull.head,mergeableState:'clean'}});
  let s=await h.tool(lead,'pr_status',{repo,number:pull.number});
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
  // Had the review of the published revision asked for changes, the pull request would not be ready.
  h.db.update('task',{id:review},{verdict:'changes'});
  s=await h.hub.prs.get(repo,pull.number,true);
  expect(kinds(s)).toEqual(['verdict-changes']);
  expect(s.blockers[0].tasks).toEqual([String(review)]);
  // Someone pushed on top: the revision is no longer the head, and its findings stand.
  gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!.head=B;
  s=await h.hub.prs.get(repo,pull.number,true);
  expect(kinds(s)).toEqual(['findings-unresolved']);
  expect(s.blockers[0].detail).toContain(`review (task ${review}, at draft revision 1)`);
 }finally{await h.stop()}
});

test('a hold on the hub: pr_status shows it, item_merge refuses it, an operator forces past it (recorded), the board holds and releases; nothing goes to GitHub',async()=>{
 const {gh,h,c}=await world({operators:['boss']});
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead'),op=createToken(h.db,'ops',Date.now(),'operator');
  h.hub.settings.set(repo,'lead_merges_people_prs','on');
  // Kinetic takes part in it (a review approved at its head), so its readiness is told.
  await run(h,c,'review',A,'Sound.\nVERDICT: approve');
  expect((await h.tool(lead,'pr_status',{repo,number:27})).ready_to_merge).toBe(true);
  await expect(h.tool(lead,'pr_hold',{repo,number:27,why:''})).rejects.toThrow('why is 1 to 500');
  const held=await h.tool(lead,'pr_hold',{repo,number:27,why:'A reviewer reproduced a deadlock; waiting for the fix.'});
  expect(held).toMatchObject({repo,number:27,held:{by:'morsel',by_kind:'lead',why:'A reviewer reproduced a deadlock; waiting for the fix.'}});
  let s=await h.hub.prs.get(repo,27);
  expect(s.ready_to_merge).toBe(false);
  expect(kinds(s)).toEqual(['held']);
  expect(s.held).toMatchObject({by:'morsel',by_kind:'lead'});
  expect(s.blockers[0].detail).toContain('A reviewer reproduced a deadlock');
  expect(events(h,'pr.held')).toEqual([expect.objectContaining({subject:`${repo}#27`,public:0,repo,number:27,by:'morsel',by_kind:'lead'})]);
  expect(events(h,'room.message').filter(e=>e.subject==='#octo/project/27').at(-1)!.text).toContain('Merge held by morsel (lead): A reviewer reproduced a deadlock');
  // The lead hears it as a change of the pull request's blockers (a bounded wait for the check the hold asked for).
  for(let i=0;i<300&&!events(h,'pr.status').some(e=>e.added.includes('held'));i++){await Bun.sleep(10);await h.hub.prs.idle()}
  expect(events(h,'pr.status').at(-1)).toMatchObject({ready_to_merge:false,added:['held']});
  // The lead cannot merge it, not even with force; an operator without force neither.
  await expect(h.tool(lead,'item_merge',{repo,number:27})).rejects.toThrow('is held on the hub by morsel (lead): A reviewer reproduced a deadlock');
  await expect(h.tool(lead,'item_merge',{repo,number:27,force:true})).rejects.toThrow('force does not go past a hold');
  await expect(h.tool(op,'item_merge',{repo,number:27})).rejects.toThrow('pass force: true to merge past the hold');
  expect(writes(gh)).toEqual([]);
  // An operator holds it again (the reason changes); the lead may not release an operator's hold.
  await h.tool(op,'pr_hold',{repo,number:27,why:'Wait for the release branch.'});
  expect(events(h,'pr.held').at(-1)).toMatchObject({by:'ops',by_kind:'operator',was:{by:'morsel',by_kind:'lead'}});
  await expect(h.tool(lead,'pr_release',{repo,number:27})).rejects.toThrow('only an operator or a maintainer');
  // The board: a maintainer sees who and why, someone else only that it is held, and may not hold.
  gh.permissions.set(`${repo} mia`,'write');
  const maint=await h.board(h.signIn('mia',31)),other=await h.board(h.signIn('olaf',32)),anon=await h.connect(null);
  expect(await maint.request('pr.held',{repo,number:27})).toMatchObject({repo,held:{by:'ops',why:'Wait for the release branch.'}});
  expect((await other.request('pr.status',{repo,number:27})).held).toEqual({by:null,by_kind:null,why:null,at:expect.any(Number)});
  expect((await anon.request('pr.status',{repo,number:27})).blockers).toEqual([{kind:'held',detail:'held on the hub until its maintainers release it'}]);
  expect((await maint.request('pr.status',{repo,number:27})).held.why).toBe('Wait for the release branch.');
  await expect(other.request('pr.hold',{repo,number:27,why:'mine'})).rejects.toThrow('Only maintainers');
  await expect(anon.request('pr.release',{repo,number:27})).rejects.toThrow('Sign in');
  await expect(maint.request('pr.hold',{repo,number:27,why:''})).rejects.toThrow('why of 1 to 500');
  // The maintainer releases it on the board; then holds it again.
  expect(await maint.request('pr.release',{repo,number:27})).toMatchObject({repo,number:27,released:{by:'ops',why:'Wait for the release branch.'}});
  expect(events(h,'pr.released').at(-1)).toMatchObject({public:0,by:'mia',by_kind:'maintainer',held:{by:'ops'}});
  expect(events(h,'room.message').filter(e=>e.subject==='#octo/project/27').at(-1)!.text).toContain('Hold released by mia (maintainer)');
  expect(kinds(await h.hub.prs.get(repo,27))).toEqual([]);
  await expect(maint.request('pr.release',{repo,number:27})).rejects.toThrow('is not held');
  await maint.request('pr.hold',{repo,number:27,why:'One more look.'});
  expect(kinds(await h.hub.prs.get(repo,27))).toEqual(['held']);
  // An operator token merges past it with force: recorded on the merge, and the hold goes.
  const done=await h.tool(op,'item_merge',{repo,number:27,force:true});
  expect(done).toMatchObject({merged:true,past_hold:{by:'mia',by_kind:'maintainer',why:'One more look.'}});
  expect(events(h,'action.item_merge').at(-1)).toMatchObject({repo,number:27,forced:true,past_hold:{by:'mia',why:'One more look.'},by:{token:'ops',scope:'operator'}});
  expect(events(h,'pr.released').at(-1)).toMatchObject({by:'ops',by_kind:'operator',merged:true});
  expect(h.db.count('pr_hold')).toBe(0);
  // Only the merge itself went to GitHub: no comment, label or review about the hold.
  expect(writes(gh)).toEqual([`PUT /repos/${repo}/pulls/27/merge`]);
 }finally{await h.stop()}
});

test('#2995: findings of a role that no longer exists are taken over by an approval at this head of a role that exists, given after them',async()=>{
 const {gh,h,c}=await world();
 try{
  h.hub.coord.defineRole('design-review','Review the design.');
  const first=await run(h,c,'design-review',A,'The retry loops forever on a closed socket.\nVERDICT: changes');
  await moveHead(h,gh,B);
  // While the role exists only it answers its findings: another role approving at B does not.
  await run(h,c,'verify',B,'The retry stops on a closed socket.\nVERDICT: approve');
  let s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual(['findings-unresolved']);
  expect(s.blockers[0].detail).not.toContain('no longer exists');
  // The role is removed: it can never be given again, so verify's approval at B, ended after the findings, takes them over.
  h.hub.coord.removeRole('design-review');
  s=await h.hub.prs.get(repo,27,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
  // At a newer head nothing approves yet: the findings stand again, and the blocker says how they are taken over.
  const C='c'.repeat(40);
  gh.checkRuns.set(C,[{name:'ci',status:'completed',conclusion:'success'}]);
  await moveHead(h,gh,C);
  s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual(['findings-unresolved']);
  expect(s.blockers[0]).toMatchObject({tasks:[first]});
  expect(s.blockers[0].detail).toContain(`design-review no longer exists for ${repo}`);
  // A comment is no approval; a review's approval at C is.
  await run(h,c,'verify',C,'Could not run it.\nVERDICT: comment');
  s=await h.hub.prs.get(repo,27,true);
  expect(kinds(s)).toEqual(['findings-unresolved']);
  await run(h,c,'review',C,'The retry stops on a closed socket; checked with the probe.\nVERDICT: approve');
  s=await h.hub.prs.get(repo,27,true);
  expect(s).toMatchObject({ready_to_merge:true,blockers:[]});
 }finally{await h.stop()}
});

test('#3014: the lead holds a pull request until its checks pass; when they do and only the hold stands, a message for the lead wakes it',async()=>{
 const {gh,h,c}=await world();
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  await run(h,c,'review',A,'Sound.\nVERDICT: approve');
  gh.checkRuns.set(A,[{name:'ci',status:'in_progress',conclusion:null} as any]);
  await h.tool(lead,'pr_hold',{repo,number:27,why:'Waiting for the macOS checks.'});
  const told=()=>events(h,'pr.status').filter(e=>e.number===27);
  for(let i=0;i<300&&!told().some(e=>e.blockers.map((b:any)=>b.kind).includes('held')&&e.blockers.length>1);i++){await Bun.sleep(10);await h.hub.prs.get(repo,27,true);await h.hub.prs.idle()}
  const notes=()=>events(h,'room.message').filter(e=>e.subject==='#octo/project/27'&&e.for==='brain'&&String(e.text).startsWith('@lead Only your hold'));
  expect(notes()).toEqual([]);
  // The checks go green: only the hold stands.
  gh.checkRuns.set(A,[{name:'ci',status:'completed',conclusion:'success'}]);
  await h.webhook('check_suite',{action:'completed',repository:{full_name:repo,id:100},installation:{id:9},check_suite:{head_sha:A,pull_requests:[{number:27}],conclusion:'success'}});
  for(let i=0;i<300&&!notes().length;i++){await Bun.sleep(10);await h.hub.prs.get(repo,27,true);await h.hub.prs.idle()}
  expect(notes()).toHaveLength(1);
  expect(notes()[0].text).toContain('Waiting for the macOS checks.');
  // Told once: the same picture again says nothing more.
  await h.hub.prs.get(repo,27,true);await h.hub.prs.idle();
  expect(notes()).toHaveLength(1);
 }finally{await h.stop()}
});
