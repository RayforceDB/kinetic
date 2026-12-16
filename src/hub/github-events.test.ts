import {test,expect} from 'bun:test';
import {fakeGitHub,startHub,type StartedHub} from './testing';
import {roleFor,sign} from './github-events';

const user={id:42,login:'maintainer'};
const tasks=(h:StartedHub)=>h.db.query('SELECT id,repo,kind,number,ref,role,state FROM task ORDER BY id').all() as any[];
const events=(h:StartedHub,type:string)=>h.db.query<{subject:string,data:string},[string]>('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>({subject:e.subject,...JSON.parse(e.data)}));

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

test('labels map to roles',()=>{
 expect(roleFor('kinetic','pr')).toBe('review');
 expect(roleFor('kinetic','issue')).toBe('fix');
 expect(roleFor('kinetic:triage','issue')).toBe('triage');
 expect(roleFor('kinetic:Bad Name','pr')).toBeNull();
 expect(roleFor('bug','pr')).toBeNull();
});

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

test('a label opens a task, a new head supersedes it, unlabelling and closing cancel',async()=>{
 const {gh,head}=world();
 const h=await startHub({fake:gh});
 try{
  // Installing the app registers the project and its room.
  expect((await h.webhook('installation',{action:'created',installation:{id:9},repositories:[{id:100,full_name:'octo/project',private:false}]})).status).toBe(200);
  expect(events(h,'project.added').map(e=>e.subject)).toContain('octo/project');
  expect(h.db.query("SELECT public FROM room WHERE name='#octo/project'").get()).toEqual({public:1});
  await Bun.sleep(30);   // the new project's labelled items are reconciled
  const before=tasks(h);
  expect(before).toEqual([
   {id:1,repo:'octo/project',kind:'pr',number:5,ref:'b'.repeat(40),role:'review',state:'open'},
   {id:2,repo:'octo/project',kind:'issue',number:6,ref:head,role:'fix',state:'open'},
  ]);
  // The same label again changes nothing.
  await h.webhook('pull_request',gh.payload('labeled','octo/project',5,{label:{name:'kinetic'}}));
  expect(tasks(h)).toHaveLength(2);
  // A node is working on the review when a new head is pushed.
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const first=await c.next('task.assign');
  gh.items.get('octo/project')![0]!.pr!.head='c'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize','octo/project',5));
  expect(await c.next('task.cancel')).toEqual({task:first.task,attempt:1,reason:'superseded'});
  expect(h.hub.coord.task(Number(first.task))!.state).toBe('superseded');
  expect(events(h,'task.superseded')).toEqual([{subject:first.task,by:'3'}]);
  expect(h.hub.coord.task(3)).toMatchObject({ref:'c'.repeat(40),role:'review',target:'speed'});
  // Unlabel the issue, close the PR.
  await h.webhook('issues',gh.payload('unlabeled','octo/project',6,{label:{name:'kinetic:fix'}}));
  expect(h.hub.coord.task(2)!.state).toBe('cancelled');
  await h.webhook('pull_request',gh.payload('closed','octo/project',5));
  expect(tasks(h).filter(t=>t.state==='open'||t.state==='assigned')).toEqual([]);
  // A label for a role the hub does not have opens nothing.
  gh.items.get('octo/project')![2]!.labels.push('kinetic:unknown');
  await h.webhook('issues',gh.payload('labeled','octo/project',7,{label:{name:'kinetic:unknown'}}));
  expect(tasks(h).filter(t=>t.number===7)).toEqual([]);
  // Uninstalling removes the project and cancels nothing more (all ended).
  await h.webhook('installation',{action:'deleted',installation:{id:9}});
  expect(events(h,'project.removed').map(e=>e.subject)).toEqual(['octo/project']);
 }finally{await h.stop()}
});

test('start-up reconciles once: registry, labelled items, and tasks whose label is gone',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  expect(tasks(h).map(t=>[t.number,t.role,t.state])).toEqual([[5,'review','open'],[6,'fix','open']]);
  // While the hub was down the issue lost its label.
  gh.items.get('octo/project')![1]!.labels=[];
  const r=await h.hub.github.reconcile();
  expect(r).toMatchObject({opened:1,cancelled:1,failed:0});
  expect(tasks(h).map(t=>[t.number,t.state])).toEqual([[5,'open'],[6,'cancelled']]);
  // No timers: nothing calls GitHub until something happens.
  const calls=gh.calls.length;
  await Bun.sleep(50);
  expect(gh.calls.length).toBe(calls);
 }finally{await h.stop()}
});

test('a finished task is published: a pull request with co-author trailers, then a private note, once',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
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
  expect(events(h,"room.message").find(e=>e.report===issue.id)).toMatchObject({mentions:[],text:`Fixed: @someone see #12.\n\nProposed change: ${pr.html_url}`});
  expect(events(h,"task.published").map(e=>e.kind)).toEqual(["pull_request"]);
  // The issue's request is met: its kinetic label comes off (issue 6 had kinetic:fix); the pull request keeps its own.
  expect(gh.items.get('octo/project')!.find(i=>i.number===6)!.labels).toEqual([]);
  expect(gh.items.get('octo/project')!.find(i=>i.number===5)!.labels).toEqual(['kinetic']);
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
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:2,projects:'all'});
  const x=await c.next('task.assign'),y=await c.next('task.assign');
  const review=x.kind==='pr'?x:y,fix=x.kind==='pr'?y:x;
  const before=gh.calls.length;
  await c.request('task.done',{task:review.task,attempt:1,output:'Looks right.',patch:''});
  await c.request('task.done',{task:fix.task,attempt:1,output:'Tried.',patch:'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-not what is there\n+x\n'});
  await h.hub.publish.idle();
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
   [fix.task,`Tried.\n\n**No pull request:** ${reason}`,reason],
  ] as const){
   const room=`#task/${id}`;
   expect(reports.find(e=>e.report===Number(id))).toMatchObject({subject:room,kind:'note',attempt:1,text,mentions:[]});
   expect(h.db.query('SELECT public,task FROM room WHERE name=?').get(room)).toEqual({public:0,task:Number(id)});
   expect(h.hub.coord.task(Number(id))).toMatchObject({state:'done',pull_url:null,comment_url:null,published_at:null,publish_error});
  }
  expect(h.db.query("SELECT seq FROM event WHERE public=1 AND type IN ('room.message','task.patch_rejected')").all()).toEqual([]);
  // No pull request opened, so the issue keeps its label.
  expect(gh.items.get('octo/project')!.find(i=>i.number===6)!.labels).toEqual(['kinetic:fix']);
 }finally{await h.stop()}
});

test('the hub creates the kinetic labels in every project, and a new role\'s label everywhere',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.github.reconcile();
  // kinetic and kinetic:fix were already in use on items; kinetic:review is created.
  expect(gh.labels.get('octo/project')).toEqual(['kinetic:review']);
  const posts=()=>gh.calls.filter(c=>c==='POST /repos/octo/project/labels').length;
  const before=posts();
  await h.hub.github.reconcile();
  expect(gh.labels.get('octo/project')).toEqual(['kinetic:review']);   // nothing twice
  expect(posts()).toBe(before);
  await h.tool(h.token(),'role_define',{name:'triage',prompt:'Sort it.'});
  await Bun.sleep(30);
  expect(gh.labels.get('octo/project')).toEqual(['kinetic:review','kinetic:triage']);
 }finally{await h.stop()}
});

test('finished work is not redone by a restart, a new push to the default branch or an unrelated label',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.github.reconcile();
  const issue=()=>tasks(h).filter(t=>t.number===6);
  expect(issue().length).toBe(1);
  h.db.run("UPDATE task SET state='done' WHERE number=6");   // as if an agent finished it
  // A restart after the default branch moved on: the issue stays done.
  gh.refs.set('octo/project main','c'.repeat(40));
  await h.hub.github.reconcile();
  expect(issue().length).toBe(1);
  // Adding an unrelated label does not reopen it.
  expect(((await (await h.webhook('issues',gh.payload('labeled','octo/project',6,{label:{name:'bug'}}))).json()) as any).result).toBe('ignored');
  expect(issue().length).toBe(1);
  // Labelling it again asks for the work anew.
  const r=await (await h.webhook('issues',gh.payload('labeled','octo/project',6,{label:{name:'kinetic:fix'}}))).json() as any;
  expect(r.result).toMatch(/^opened /);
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
  await h.hub.start();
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
  // A label added on an old snapshot asks for the work at the head the hub knows.
  const labelled=gh.payload('labeled','octo/project',5,{label:{name:'kinetic:fix'}}) as any;
  labelled.pull_request.head.sha=B;labelled.pull_request.updated_at='2026-12-01T10:01:00Z';labelled.pull_request.labels.push({name:'kinetic:fix'});
  await h.webhook('pull_request',labelled);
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
