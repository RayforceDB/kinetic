import {test,expect} from 'bun:test';
import {roomOfTask} from './room-names';
import {fakeGitHub,shipDraft,startHub,type StartedHub} from './testing';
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

// Issue #21: a task the label listings miss is checked against its item as it is now before it ends.
test('start-up keeps work labelled while it scans or missed by a lagging listing, and ends what is really gone',async()=>{
 const {gh}=world();
 const fetch=gh.fetch;
 // Switches on GitHub's side: a label added while the scan runs, a listing that lags, an item that cannot be read.
 let midScan:null|(()=>Promise<void>)=null,lagging:string|null=null,broken:number|null=null;
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  const url=new URL(String(input));
  if(lagging&&url.pathname==='/repos/octo/project/issues'&&url.searchParams.get('labels')===lagging)return Response.json([]);
  if(broken!==null&&url.pathname===`/repos/octo/project/issues/${broken}`)return Response.json({message:'Server Error'},{status:502});
  // The first pull request read is after every listing: the label is added and its webhook delivered then.
  if(midScan&&/^\/repos\/octo\/project\/pulls\/\d+$/.test(url.pathname)){const f=midScan;midScan=null;await f()}
  return fetch(input,init);
 }) as typeof gh.fetch;
 const h=await startHub({fake:gh});
 const reasons=()=>Object.fromEntries(events(h,'task.cancelled').map(e=>[e.subject,e.reason]));
 const state=(n:number,role:string)=>tasks(h).filter(t=>t.number===n&&t.role===role).map(t=>t.state);
 try{
  await h.hub.start();
  expect(tasks(h).map(t=>[t.number,t.role,t.state])).toEqual([[5,'review','open'],[6,'fix','open']]);
  // A label added to #7 after its listing was read, its webhook opening the task while the scan runs.
  midScan=async()=>{
   gh.items.get('octo/project')![2]!.labels.push('kinetic:fix');
   await h.webhook('issues',gh.payload('labeled','octo/project',7,{label:{name:'kinetic:fix'}}));
  };
  let r=await h.hub.github.reconcile();
  expect(midScan).toBeNull();
  expect(r).toMatchObject({cancelled:0,failed:0});
  expect(state(7,'fix')).toEqual(['open']);
  // The listing for kinetic:fix lags behind GitHub: #6 and #7 still carry the label when asked one by one.
  lagging='kinetic:fix';
  r=await h.hub.github.reconcile();
  expect(r).toMatchObject({cancelled:0,failed:0});
  expect([state(6,'fix'),state(7,'fix')]).toEqual([['open'],['open']]);
  expect(reasons()).toEqual({});
  // An item that cannot be read now is left for later, even with its label gone.
  lagging=null;
  gh.items.get('octo/project')![2]!.labels=['bug'];
  broken=7;
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0,failed:0});
  expect(state(7,'fix')).toEqual(['open']);
  broken=null;
  // Controls: a label really taken off, an item closed, a labelled pull request turned draft while the hub was down.
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:1});
  expect(state(7,'fix')).toEqual(['cancelled']);
  gh.items.get('octo/project')![1]!.state='closed';
  gh.items.get('octo/project')![0]!.pr!.draft=true;
  expect(await h.hub.github.reconcile()).toMatchObject({opened:0,cancelled:2});
  expect([state(5,'review'),state(6,'fix')]).toEqual([['cancelled'],['cancelled']]);
  const id=(n:number)=>String(tasks(h).find(t=>t.number===n)!.id);
  expect(reasons()).toEqual({[id(7)]:'no longer labelled',[id(6)]:'closed',[id(5)]:'draft'});
 }finally{await h.stop()}
});

for(const when of ['during','before','unlabeled'] as const)test(`absent label GET with webhook ${when}: preserve the current assignment or cancel exactly once`,async()=>{
 const {gh}=world(),repo='octo/project',pr=gh.items.get(repo)![0]!;
 gh.items.get(repo)!.splice(1);
 const fetch=gh.fetch;
 let during:(()=>Promise<void>)|null=null;
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  const res=await fetch(input,init);
  if(during&&new URL(input).pathname===`/repos/${repo}/pulls/5`){
   const deliver=during;during=null;
   expect((await res.clone().json() as any).labels).toEqual([]);
   await deliver();
  }
  return res;
 }) as typeof gh.fetch;
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  expect(a.task).toBe('1');
  const deliver=async()=>{
   const action=when==='unlabeled'?'unlabeled':'labeled';
   pr.labels=action==='labeled'?['kinetic']:[];
   await h.webhook('pull_request',gh.payload(action,repo,5,{label:{name:'kinetic'}}));
  };
  if(when==='before')await deliver();else during=deliver;
  pr.labels=[];
  const scan=()=>h.hub.github.reconcileProject(repo);
  expect(await scan()).toEqual({opened:0,cancelled:when==='before'?1:0});
  expect(during).toBeNull();
  if(when==='during'){
   expect(tasks(h).filter(t=>t.number===5)).toEqual([expect.objectContaining({id:1,state:'assigned',ref:pr.pr!.head})]);
   expect(events(h,'task.cancelled')).toEqual([]);
   // The next fresh GET really does see a removal without a webhook.
   pr.labels=[];
   expect(await scan()).toEqual({opened:0,cancelled:1});
  }
  const reason=when==='unlabeled'?'unlabeled':'no longer labelled';
  expect(await c.next('task.cancel')).toEqual({task:a.task,attempt:a.attempt,reason});
  expect(await scan()).toEqual({opened:0,cancelled:0});
  expect(events(h,'task.cancelled').map(e=>[e.subject,e.reason])).toEqual([['1',reason]]);
 }finally{await h.stop()}
});

// A webhook that opens and ends nothing (an edit) during the scan does not hide the item's labelled
// work, nor postpone a genuine removal, until the next start-up.
test('an unrelated webhook during the scan neither hides labelled work nor keeps unlabelled work',async()=>{
 const {gh}=world(),repo='octo/project';
 const fetch=gh.fetch;
 let during:(()=>Promise<void>)|null=null;
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  // The pull request is read after every listing: the edit arrives then.
  if(during&&new URL(String(input)).pathname===`/repos/${repo}/pulls/5`){const f=during;during=null;await f()}
  return fetch(input,init);
 }) as typeof gh.fetch;
 const h=await startHub({fake:gh});
 const state=(n:number,role:string)=>tasks(h).filter(t=>t.number===n&&t.role===role).map(t=>t.state);
 try{
  await h.hub.start();
  expect(state(7,'fix')).toEqual([]);
  // While the hub was down #7 was labelled; during the scan someone edits its title.
  gh.items.get(repo)![2]!.labels.push('kinetic:fix');
  const edit=()=>h.webhook('issues',gh.payload('edited',repo,7,{changes:{title:{from:'Old'}}})).then(()=>{});
  during=edit;
  expect(await h.hub.github.reconcileProject(repo)).toMatchObject({cancelled:0});
  expect(during).toBeNull();
  expect(state(7,'fix')).toEqual(['open']);
  // The label is really taken off while the hub is down, and an edit arrives during the scan: cancelled now.
  gh.items.get(repo)![2]!.labels=['bug'];
  during=edit;
  expect(await h.hub.github.reconcileProject(repo)).toMatchObject({cancelled:1});
  expect(state(7,'fix')).toEqual(['cancelled']);
  expect(events(h,'task.cancelled').map(e=>e.reason)).toEqual(['no longer labelled']);
 }finally{await h.stop()}
});

test('start-up supersedes a labelled pull request\'s task at an old head and cancels one for a deleted item',async()=>{
 const {gh}=world();
 const h=await startHub({fake:gh});
 try{
  await h.hub.start();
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
  expect(tasks(h).map(t=>[t.number,t.role,t.state])).toEqual([[5,'review','open'],[6,'fix','open']]);
  // Neither is in the label listings any more, so each is read on its own.
  gh.items.get('octo/project')![0]!.labels=[];
  gh.items.get('octo/project')![1]!.labels=[];
  // Unreadable for now: a network error, then a server error. Kept, and asked again next time.
  issue=()=>{throw new TypeError('fetch failed')};
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:1,failed:0});   // #5 really lost its label
  expect([state(5),state(6)]).toEqual([['cancelled'],['open']]);
  issue=()=>Response.json({message:'Server Error'},{status:502});
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0});
  // Recovered: readable again and labelled (the listing lagged). Kept.
  issue=()=>Response.json({number:6,state:'open',labels:[{name:'kinetic:fix'}],html_url:'https://github.com/octo/project/issues/6'});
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
  expect(reasons()).toEqual([[1,'no longer labelled'],[2,'transferred']]);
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
