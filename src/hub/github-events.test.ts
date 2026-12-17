import {test,expect} from 'bun:test';
import {roomOfTask} from './room-names';
import {fakeGitHub,give,shipDraft,startHub,type StartedHub} from './testing';
import {sign} from './github-events';

const user={id:42,login:'maintainer'};
const tasks=(h:StartedHub)=>h.db.query('SELECT id,repo,kind,number,ref,role,state FROM task ORDER BY id').all() as any[];
const events=(h:StartedHub,type:string)=>h.db.query<{subject:string,data:string},[string]>('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
// Work is given on the hub (1.5.0): #5 to review and #6 to fix, as an operator does on the board.
const giveBoth=async(h:StartedHub)=>{await give(h,'octo/project',5);await give(h,'octo/project',6)};
const writes=(calls:string[])=>calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));

function world(){
 const gh=fakeGitHub();
 const head=gh.addRepo(9,{id:100,full_name:'octo/project',files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get('octo/project')!.push(
  {number:5,title:'Speed up parsing',labels:['kinetic'],user,pr:{head:'b'.repeat(40),headRef:'speed'}},
  {number:6,title:'Crash on empty input',labels:['kinetic:fix'],user},
  {number:7,title:'Not for us',labels:['bug'],user},
 );
 return {gh,head};
}

test('webhooks need a valid signature',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  const payload=gh.payload('labeled','octo/project',5);
  expect((await h.webhook('pull_request',payload,'wrong-secret')).status).toBe(401);
  const unsigned=await fetch(h.url+'/github/webhook',{method:'POST',body:JSON.stringify(payload),headers:{'x-github-event':'pull_request'}});
  expect(unsigned.status).toBe(401);
  expect(tasks(h)).toEqual([]);
  expect((await h.webhook('ping',{zen:'hi'})).status).toBe(200);
  const none=await startHub({webhookSecret:undefined});
  try{expect((await none.webhook('ping',{})).status).toBe(503)}finally{await none.stop()}
  expect(sign('s','body')).toMatch(/^sha256=[0-9a-f]{64}$/);
 }finally{await h.stop()}
});

test('labels open and cancel nothing; given work runs until its item closes',async()=>{
 const {gh,head}=world();
 const h=await startHub({fake:gh});
 try{
  // Installing the app registers the project and its room; its labelled items open nothing.
  expect((await h.webhook('installation',{action:'created',installation:{id:9},repositories:[{id:100,full_name:'octo/project',private:false}]})).status).toBe(200);
  expect(events(h,'project.added').map(e=>e.subject)).toContain('octo/project');
  expect(h.db.query("SELECT public FROM room WHERE name='#octo/project'").get()).toEqual({public:1});
  await Bun.sleep(30);
  expect(tasks(h)).toEqual([]);
  // A label added on GitHub is recorded like any other, and asks for nothing.
  const r=await (await h.webhook('pull_request',gh.payload('labeled','octo/project',5,{label:{name:'kinetic'}}))).json() as any;
  expect(r.result).not.toMatch(/opened/);
  expect(events(h,'item.updated').at(-1)).toMatchObject({action:'labeled',label:'kinetic'});
  gh.items.get('octo/project')![2]!.labels.push('kinetic:fix');
  await h.webhook('issues',gh.payload('labeled','octo/project',7,{label:{name:'kinetic:fix'}}));
  expect(tasks(h)).toEqual([]);
  // Given on the hub instead: no write to GitHub.
  const before=gh.calls.length;
  await giveBoth(h);
  expect(writes(gh.calls.slice(before))).toEqual([]);
  expect(tasks(h)).toEqual([
   {id:1,repo:'octo/project',kind:'pr',number:5,ref:'b'.repeat(40),role:'review',state:'open'},
   {id:2,repo:'octo/project',kind:'issue',number:6,ref:head,role:'fix',state:'open'},
  ]);
  expect(h.db.query('SELECT origin FROM task ORDER BY id').all()).toEqual([{origin:'operator'},{origin:'operator'}]);
  // Given again while live: the same task.
  expect(await give(h,'octo/project',5)).toMatchObject({task:1,created:false});
  // A node is working on the review when a new head is pushed: without a rule nothing replaces it.
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const first=await c.next('task.assign');
  gh.items.get('octo/project')![0]!.pr!.head='c'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize','octo/project',5));
  expect(h.hub.coord.task(Number(first.task))!.state).toBe('assigned');
  expect(events(h,'task.superseded')).toEqual([]);
  // Taking a kinetic label off cancels nothing; closing the item does.
  gh.items.get('octo/project')![1]!.labels=[];
  await h.webhook('issues',gh.payload('unlabeled','octo/project',6,{label:{name:'kinetic:fix'}}));
  expect(h.hub.coord.task(2)!.state).toBe('open');
  await h.webhook('pull_request',gh.payload('closed','octo/project',5));
  expect(await c.next('task.cancel')).toEqual({task:first.task,attempt:1,reason:'closed'});
  await h.webhook('issues',gh.payload('closed','octo/project',6));
  expect(tasks(h).filter(t=>t.state==='open'||t.state==='assigned')).toEqual([]);
  expect(events(h,'task.cancelled').map(e=>e.reason)).toEqual(['closed','closed']);
  // A role the hub does not have is refused.
  await expect(give(h,'octo/project',7,'unknown')).rejects.toThrow('No role unknown');
  // Uninstalling removes the project.
  await h.webhook('installation',{action:'deleted',installation:{id:9}});
  expect(events(h,'project.removed').map(e=>e.subject)).toEqual(['octo/project']);
 }finally{await h.stop()}
});

test('start-up opens nothing for labels, creates none, and never cancels for a missing label',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  expect(tasks(h)).toEqual([]);
  expect(gh.calls.filter(c=>/labels/.test(c)&&!c.startsWith('GET'))).toEqual([]);
  await giveBoth(h);
  // A task from before 1.5.0 a label opened (label-legacy), and #7's label gone too while the hub was down.
  gh.items.get('octo/project')![2]!.labels.push('kinetic:fix');
  await give(h,'octo/project',7);
  h.db.run("UPDATE task SET origin='label-legacy' WHERE number=7");
  for(const i of gh.items.get('octo/project')!)i.labels=[];
  // A draft pull request is no reason either.
  gh.items.get('octo/project')![0]!.pr!.draft=true;
  expect(await h.hub.github.reconcile()).toMatchObject({opened:0,cancelled:0,failed:0});
  expect(tasks(h).map(t=>[t.number,t.state])).toEqual([[5,'open'],[6,'open'],[7,'open']]);
  // Closed while the hub was down: cancelled.
  gh.items.get('octo/project')![1]!.state='closed';
  expect(await h.hub.github.reconcile()).toMatchObject({opened:0,cancelled:1});
  expect(events(h,'task.cancelled').map(e=>e.reason)).toEqual(['closed']);
  // No timers: nothing calls GitHub until something happens.
  const calls=gh.calls.length;
  await Bun.sleep(50);
  expect(gh.calls.length).toBe(calls);
 }finally{await h.stop()}
});

test('start-up keeps a task whose item cannot be read, and asks again next time',async()=>{
 const {gh}=world();
 const fetch=gh.fetch;
 let broken:number|null=null;
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  if(broken!==null&&new URL(String(input)).pathname===`/repos/octo/project/issues/${broken}`)return Response.json({message:'Server Error'},{status:502});
  return fetch(input,init);
 }) as typeof gh.fetch;
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  await give(h,'octo/project',6);
  gh.items.get('octo/project')![1]!.state='closed';
  broken=6;
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0,failed:0});
  expect(tasks(h).map(t=>t.state)).toEqual(['open']);
  broken=null;
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:1});
  expect(tasks(h).map(t=>t.state)).toEqual(['cancelled']);
 }finally{await h.stop()}
});

test('start-up replays a missed push for the rules, superseding the old head\'s task, and cancels one for a deleted item',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.tool(h.token(),'rule_define',{name:'review-push',on:'pull_request.synchronize',roles:[{role:'review'}]});
  await h.hub.start();
  await giveBoth(h);
  // While the hub was down #5 got a new head and #6 was deleted.
  gh.items.get('octo/project')![0]!.pr!.head='c'.repeat(40);
  gh.items.get('octo/project')!.splice(1,1);
  expect(await h.hub.github.reconcile()).toMatchObject({opened:1,cancelled:1,failed:0});
  expect(tasks(h).map(t=>[t.number,t.ref.slice(0,1),t.state])).toEqual([[5,'b','superseded'],[6,expect.any(String),'cancelled'],[5,'c','open']]);
  expect(events(h,'task.cancelled').map(e=>e.reason)).toEqual(['gone']);
 }finally{await h.stop()}
});

// A transferred issue answers 301 to /repositories/ID/issues/N of another repository. Before, the
// client refused every redirect (redirect: 'error'), the read threw and the task was kept at every start-up.
test('start-up cancels the task of an issue transferred to another repository, and keeps it on any redirect or error that proves less',async()=>{
 const {gh}=world();
 const fetch=gh.fetch;
 const moved=(status:number,location:string|null,url?:string)=>new Response(JSON.stringify({message:'Moved Permanently',...url===undefined?{}:{url},documentation_url:'https://docs.github.com/rest'}),
  {status,headers:location===null?{'content-type':'application/json'}:{'content-type':'application/json',location}});
 // What GitHub answers for a direct read of #6; null is the fake's own answer.
 let issue:null|(()=>Response)=null;
 const redirects:(string|undefined)[]=[],elsewhere:string[]=[];
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  const url=new URL(String(input));
  if(url.origin!=='https://api.github.com'||url.pathname.startsWith('/repositories/'))elsewhere.push(String(input));
  if(url.pathname==='/repos/octo/project/issues/6'&&issue){redirects.push(init.redirect);return issue()}
  return fetch(input,init);
 }) as typeof gh.fetch;
 const h=await startHub({fake:gh});
 const state=(n:number)=>tasks(h).filter(t=>t.number===n).map(t=>t.state);
 const reasons=()=>events(h,'task.cancelled').map(e=>[Number(e.subject),e.reason]);
 const other='https://api.github.com/repositories/200/issues/1';
 try{
  await h.hub.start();
  await giveBoth(h);
  expect(tasks(h).map(t=>[t.number,t.role,t.state])).toEqual([[5,'review','open'],[6,'fix','open']]);
  // Labels gone: no reason to end anything.
  gh.items.get('octo/project')![0]!.labels=[];
  gh.items.get('octo/project')![1]!.labels=[];
  // Unreadable for now: a network error, then a server error. Kept, and asked again next time.
  issue=()=>{throw new TypeError('fetch failed')};
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0,failed:0});
  expect([state(5),state(6)]).toEqual([['open'],['open']]);
  issue=()=>Response.json({message:'Server Error'},{status:502});
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0});
  // Recovered: readable again, open, unlabelled. Kept.
  issue=()=>Response.json({number:6,state:'open',labels:[],html_url:'https://github.com/octo/project/issues/6'});
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0});
  // Redirects that do not prove a transfer keep it: the repository renamed (its own ID), a temporary
  // redirect, another host, a pull requests path, Location and url disagreeing, no target, a target with a query.
  for(const answer of [
   ()=>moved(301,'https://api.github.com/repositories/100/issues/6','https://api.github.com/repositories/100/issues/6'),
   ()=>moved(302,other,other),()=>moved(307,other,other),()=>moved(308,other,other),
   ()=>moved(301,'https://evil.example/repositories/200/issues/1','https://evil.example/repositories/200/issues/1'),
   ()=>moved(301,'http://api.github.com/repositories/200/issues/1'),
   ()=>moved(301,'https://api.github.com/repositories/200/pulls/1'),
   ()=>moved(301,other,'https://api.github.com/repositories/300/issues/1'),
   ()=>moved(301,null),()=>moved(301,other+'?x=1'),()=>moved(301,'/repositories/200/issues/1'),
  ]){
   issue=answer;
   expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0,failed:0});
   expect(state(6)).toEqual(['open']);
  }
  // A body's url alone (no Location) to another repository confirms it: transferred.
  issue=()=>moved(301,null,other);
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:1,failed:0});
  expect(state(6)).toEqual(['cancelled']);
  expect(reasons()).toEqual([[2,'transferred']]);
  expect(state(5)).toEqual(['open']);
  // No redirect was followed, and the reads were made with redirect: 'manual'.
  expect(elsewhere).toEqual([]);
  expect(new Set(redirects)).toEqual(new Set(['manual']));
 }finally{await h.stop()}
});

test('a pull request is never taken as transferred, and a transfer read the webhook overtook cancels nothing more',async()=>{
 const {gh}=world();
 const fetch=gh.fetch;
 const other='https://api.github.com/repositories/200/issues/1';
 const moved=()=>new Response(JSON.stringify({message:'Moved Permanently',url:other}),{status:301,headers:{location:other}});
 let during:null|(()=>Promise<void>)=null,transfer=false;
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  const url=new URL(String(input));
  if(transfer&&init.redirect==='manual'&&/^\/repos\/octo\/project\/(issues\/6|pulls\/5)$/.test(url.pathname)){
   if(during&&url.pathname.endsWith('/issues/6')){const f=during;during=null;await f()}
   return moved();
  }
  return fetch(input,init);
 }) as typeof gh.fetch;
 const h=await startHub({fake:gh});
 const state=(n:number)=>tasks(h).filter(t=>t.number===n).map(t=>t.state);
 try{
  await h.hub.start();
  await giveBoth(h);
  gh.items.get('octo/project')![0]!.labels=[];
  gh.items.get('octo/project')![1]!.labels=[];
  transfer=true;
  // The issue is closed and its webhook delivered while its read is awaited: the webhook's reason stands.
  during=async()=>{
   gh.items.get('octo/project')![1]!.state='closed';
   await h.webhook('issues',gh.payload('closed','octo/project',6));
  };
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0,failed:0});
  expect(during).toBeNull();
  // A pull request answering 301 cross-repository is unreadable, not transferred: kept.
  expect([state(5),state(6)]).toEqual([['open'],['cancelled']]);
  expect(events(h,'task.cancelled').map(e=>[Number(e.subject),e.reason])).toEqual([[2,'closed']]);
 }finally{await h.stop()}
});

test('a finished task is published: a pull request with co-author trailers, then a private note, once',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  await giveBoth(h);
  const issue=tasks(h).find(t=>t.kind==='issue')!;
  // alice starts, is lost after a checkpoint; bob finishes.
  const alice=h.pairNode({login:'alice',id:7}),bob=h.pairNode({login:'bob',id:8});
  const a=await h.connect(alice);
  await a.request('ready',{agents:2,projects:'all'});
  const mine=[await a.next('task.assign'),await a.next('task.assign')].find(x=>x.task===String(issue.id))!;
  const patch='diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-export const a=1;\n+export const a=2;\n+export const b=3;\ndiff --git a/NEW.md b/NEW.md\nnew file mode 100644\n--- /dev/null\n+++ b/NEW.md\n@@ -0,0 +1 @@\n+hello\n';
  await a.request('task.journal',{task:mine.task,attempt:1,n:0,entries:[{type:'assistant'}]});
  await a.request('task.checkpoint',{task:mine.task,attempt:1,n:0,patch});
  await a.close();
  const b=await h.connect(bob);
  await b.request('ready',{agents:2,projects:'all'});
  const theirs=[await b.next('task.assign'),await b.next('task.assign')].find(x=>x.task===String(issue.id))!;
  expect(theirs.patch).toBe(patch);
  await b.request('task.done',{task:theirs.task,attempt:theirs.attempt,output:'Fixed: @someone see #12.',patch});
  await h.hub.publish.idle();
  // The result is a draft revision, inside Kinetic; the lead publishes it.
  expect(gh.pulls).toHaveLength(0);
  await shipDraft(h,issue.id);
  expect(gh.pulls).toHaveLength(1);
  const pr=gh.pulls[0]!;
  expect(pr).toMatchObject({repo:'octo/project',head:`kinetic/task-${issue.id}`,base:'main',title:'Fix #6: Crash on empty input'});
  expect(pr.body).toContain('Fixes #6.');
  const sha=gh.refs.get(`octo/project kinetic/task-${issue.id}`)!;
  const commit=gh.commits.get(sha)!;
  expect(commit.message).toContain('Co-authored-by: alice <7+alice@users.noreply.github.com>\nCo-authored-by: bob <8+bob@users.noreply.github.com>');
  expect(gh.fileAt('octo/project',`kinetic/task-${issue.id}`,'src/a.ts')).toBe('export const a=2;\nexport const b=3;\n');
  expect(gh.fileAt('octo/project',`kinetic/task-${issue.id}`,'NEW.md')).toBe('hello\n');
  expect(pr.body).toContain('[alice](https://github.com/alice), [bob](https://github.com/bob)');
  expect(pr.body).not.toMatch(/@(alice|bob)\b/);
  expect(events(h,"room.message").find(e=>e.report===issue.id)).toMatchObject({mentions:[],text:expect.stringMatching(/^Fixed: @someone see #12.\n\n\*\*Draft revision 1\*\* of octo\/project#6./)});
  expect(events(h,"room.message").filter(e=>(e.subject===roomOfTask(h.db,issue.id)&&(e.task===undefined||e.task===issue.id))).at(-1)).toMatchObject({mentions:[],text:`Draft revision 1 published as ${pr.html_url}. Why: ready`});
  expect(events(h,"task.published").map(e=>e.kind)).toEqual(["pull_request"]);
  // Labels are left as they were: the hub neither adds nor removes them.
  expect(gh.items.get('octo/project')!.find(i=>i.number===6)!.labels).toEqual(['kinetic:fix']);
  expect(gh.items.get('octo/project')!.find(i=>i.number===5)!.labels).toEqual(['kinetic']);
  expect(gh.calls.filter(c=>/\/labels/.test(c)&&!c.startsWith('GET'))).toEqual([]);
  expect(h.hub.coord.task(issue.id)).toMatchObject({pull_url:pr.html_url,comment_url:null,published_at:null});
  // Publishing again changes nothing; a lost database row is recovered from the marker and branch.
  h.db.run('UPDATE task SET published_at=NULL,comment_url=NULL,pull_url=NULL WHERE id=?',[issue.id]);
  await h.hub.publish.republish(issue.id);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.size).toBe(0);
  // The public API shows it with both contributors.
  const work=await (await fetch(h.url+'/api/v1/work')).json() as any;
  expect(work.items.find((w:any)=>w.id===issue.id)).toMatchObject({state:'done',contributors:['alice','bob'],pull_url:pr.html_url});
 }finally{await h.stop()}
});

test('reviews and inapplicable patches leave private notes',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  await giveBoth(h);
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:2,projects:'all'});
  const x=await c.next('task.assign'),y=await c.next('task.assign');
  const review=x.kind==='pr'?x:y,fix=x.kind==='pr'?y:x;
  const before=gh.calls.length;
  await c.request('task.done',{task:review.task,attempt:1,output:'Looks right.',patch:''});
  await c.request('task.done',{task:fix.task,attempt:1,output:'Tried.',patch:'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-not what is there\n+x\n'});
  await h.hub.publish.idle();
  expect(gh.calls.slice(before).filter(call=>/^(POST|PATCH|PUT|DELETE) /.test(call))).toEqual([]);
  // The lead publishes the fix's draft: the patch does not apply.
  expect(await shipDraft(h,Number(fix.task))).toMatchObject({published:false,error:expect.stringMatching(/^Patch rejected: /)});
  expect(gh.pulls).toEqual([]);
  expect(gh.comments.size).toBe(0);
  expect(gh.calls.slice(before).filter(call=>/^(POST|PATCH|PUT|DELETE) /.test(call))).toEqual([]);
  expect(events(h,'task.published')).toEqual([]);
  const error='Hunk does not apply at line 1',reason=`Patch rejected: ${error}`;
  expect(events(h,'task.patch_rejected')).toEqual([{subject:fix.task,attempt:1,step:'pull_request',error}]);
  // Delivery is private for both tasks; only the fix failed publication.
  const reports=events(h,'room.message').filter(e=>e.report!=null);
  expect(reports).toHaveLength(2);
  for(const [id,text,publish_error] of [
   [review.task,'Looks right.',null],
   [fix.task,'Tried.\n\n**Draft revision 1** of octo/project#6. It stays inside Kinetic: reviews run on it here, and the lead publishes it as a pull request (draft_publish) once the roles the project requires approved it.',reason],
  ] as const){
   const room=roomOfTask(h.db,Number(id));
   expect(reports.find(e=>e.report===Number(id))).toMatchObject({subject:room,task:Number(id),kind:'note',attempt:1,text,mentions:[]});
   // The issue's room: no task of its own.
   expect(h.db.query('SELECT public,task FROM room WHERE name=?').get(room)).toEqual({public:0,task:null});
   expect(h.hub.coord.task(Number(id))).toMatchObject({state:'done',pull_url:null,comment_url:null,published_at:null,publish_error});
  }
  expect(events(h,'room.message').filter(e=>(e.subject===roomOfTask(h.db,Number(fix.task))&&(e.task===undefined||e.task===Number(fix.task)))).at(-1)).toMatchObject({text:`**No pull request:** ${reason}`});
  expect(h.db.query("SELECT seq FROM event WHERE public=1 AND type IN ('room.message','task.patch_rejected')").all()).toEqual([]);
  // Labels are never touched.
  expect(gh.items.get('octo/project')!.find(i=>i.number===6)!.labels).toEqual(['kinetic:fix']);
 }finally{await h.stop()}
});

test('the hub creates no labels: not at start-up, not for a new role',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.github.reconcile();
  await h.tool(h.token(),'role_define',{name:'triage',prompt:'Sort it.'});
  await Bun.sleep(30);
  expect(gh.labels.get('octo/project')??[]).toEqual([]);
  expect(gh.calls.filter(c=>c==='POST /repos/octo/project/labels')).toEqual([]);
 }finally{await h.stop()}
});

test('finished work is not redone by a restart, a new push to the default branch or a label; giving it again asks anew',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.github.reconcile();
  await give(h,'octo/project',6);
  const issue=()=>tasks(h).filter(t=>t.number===6);
  expect(issue().length).toBe(1);
  h.db.run("UPDATE task SET state='done' WHERE number=6");   // as if an agent finished it
  // A restart after the default branch moved on: the issue stays done.
  gh.refs.set('octo/project main','c'.repeat(40));
  await h.hub.github.reconcile();
  expect(issue().length).toBe(1);
  // Labels, Kinetic's included, do not reopen it.
  for(const name of ['bug','kinetic:fix']){
   expect(((await (await h.webhook('issues',gh.payload('labeled','octo/project',6,{label:{name}}))).json()) as any).result).toBe('ignored');
   expect(issue().length).toBe(1);
  }
  // Giving it again asks for the work anew.
  expect(await give(h,'octo/project',6)).toMatchObject({created:true});
  expect(issue().length).toBe(2);
 }finally{await h.stop()}
});

test('heads only move forward: a late webhook or a slow read of GitHub never supersedes newer work',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 const B='b'.repeat(40),C='c'.repeat(40),D='d'.repeat(40);
 const pr=()=>gh.items.get('octo/project')![0]!.pr!;
 try{
  pr().updatedAt='2026-12-01T10:00:00Z';
  // A rule reviews every push; the first review is given.
  await h.tool(h.token(),'rule_define',{name:'review-push',on:'pull_request.synchronize',roles:[{role:'review'}]});
  await h.hub.start();
  await give(h,'octo/project',5);
  expect(tasks(h).filter(t=>t.number===5)).toEqual([expect.objectContaining({ref:B,state:'open'})]);
  // c is pushed after b.
  const late=gh.payload('synchronize','octo/project',5);   // what GitHub sent when b was pushed, delivered late below
  pr().head=C;pr().updatedAt='2026-12-01T10:05:00Z';
  await h.webhook('pull_request',gh.payload('synchronize','octo/project',5));
  const atC=tasks(h).find(t=>t.number===5&&t.ref===C)!;
  expect(atC.state).toBe('open');
  // The push of b, delivered after the push of c: nothing changes.
  const r=await (await h.webhook('pull_request',late)).json() as any;
  expect(r.result).toContain('older head');
  expect(h.hub.coord.task(atC.id)!.state).toBe('open');
  expect(tasks(h).filter(t=>t.number===5&&t.state==='open')).toEqual([expect.objectContaining({ref:C})]);
  expect(h.db.query("SELECT head FROM item WHERE number=5").get()).toEqual({head:C});
  // A give whose read of GitHub is older than what the hub knows works at the head the hub knows.
  pr().head=B;
  await give(h,'octo/project',5,'fix');
  pr().head=C;
  expect(tasks(h).filter(t=>t.number===5&&t.role==='fix')).toEqual([expect.objectContaining({ref:C,state:'open'})]);
  // A reconciliation whose read of GitHub predates the push of c (a replica behind): the work at c stands.
  pr().head=B;pr().updatedAt='2026-12-01T10:00:00Z';
  await h.hub.github.reconcileProject('octo/project');
  expect(h.hub.coord.task(atC.id)!.state).toBe('open');
  expect(tasks(h).filter(t=>t.number===5&&t.ref===B&&t.state==='open')).toEqual([]);
  expect(h.db.query("SELECT head FROM item WHERE number=5").get()).toEqual({head:C});
  // A newer head read from GitHub (a webhook that never came) does move it forward.
  pr().head=D;pr().updatedAt='2026-12-01T10:09:00Z';
  await h.hub.github.reconcileProject('octo/project');
  expect(h.hub.coord.task(atC.id)!.state).toBe('superseded');
  expect(tasks(h).filter(t=>t.number===5&&t.role==='review'&&t.state==='open')).toEqual([expect.objectContaining({ref:D})]);
  // The opening itself refuses a head the pull request moved past.
  expect(()=>h.hub.coord.open({repo:'octo/project',kind:'pr',number:5,ref:B,role:'audit',title:'x'})).toThrow('is at dddddddddddd now');
 }finally{await h.stop()}
});
