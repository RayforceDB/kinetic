import {test,expect} from 'bun:test';
import {Rdb} from './rdb';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fakeGitHub,give,startHub,type FakeGitHub,type StartedHub} from './testing';
import {glob,ruleSpec} from './rules';

// Pipeline rules (HUB.md, Rules): triggers, filters, opening each (item, role, head) once, stale
// results on a new head, chains on task.done, and the events the brain hears.

const repo='octo/project';
const head1='d'.repeat(40),head2='e'.repeat(40);
const tasks=(h:StartedHub)=>h.db.find<any>('task',{},{order:'id',cols:['id','kind','number','ref','role','state','priority','requires','instructions','stale_at']});
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
async function until(f:()=>boolean,ms=2000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}

function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(repo)!.push(
  // A pull request Kinetic opened for task 3, by its App.
  {number:20,title:'Fix #6: crash',labels:[],user:{id:900,login:'kinetic[bot]'},pr:{head:head1,headRef:'kinetic/task-3'}},
  // Someone's pull request.
  {number:21,title:'Add docs',labels:['docs'],user:{id:42,login:'maintainer'},pr:{head:'f'.repeat(40),headRef:'docs'}},
  {number:22,title:'WIP',labels:[],user:{id:42,login:'maintainer'},pr:{head:'1'.repeat(40),headRef:'wip',draft:true}},
  {number:6,title:'Crash on empty input',labels:[],user:{id:42,login:'maintainer'}},
 );
 return gh;
}
async function setup(gh:FakeGitHub){
 const h=await startHub({fake:gh});
 h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:9,active:1,synced_at:0});
 const op=h.token('brain');
 for(const name of ['audit-a','audit-b'])await h.tool(op,'role_define',{name,prompt:`Audit ${name}.`});
 return {h,op};
}
const item=(gh:FakeGitHub,n:number)=>gh.items.get(repo)!.find(i=>i.number===n)!;

test('rules are checked when defined, listed with what they opened, and removed',async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 try{
  expect(()=>ruleSpec({on:'pull_request.closed',roles:[{role:'review'}]})).toThrow('on is a trigger');
  expect(()=>ruleSpec({on:'task.done:Bad',roles:[{role:'review'}]})).toThrow('on is a trigger');
  expect(()=>ruleSpec({on:'pull_request.kinetic',roles:[]})).toThrow('roles is a list');
  expect(()=>ruleSpec({on:'pull_request.kinetic',roles:[{role:'review'},{role:'review'}]})).toThrow('listed twice');
  expect(()=>ruleSpec({on:'pull_request.kinetic',roles:[{role:'review',requires:['cobol']}]})).toThrow('requires');
  expect(()=>ruleSpec({on:'pull_request.kinetic',roles:[{role:'review'}],when:{authors:[]}})).toThrow('Unknown filter authors');
  expect(ruleSpec({on:['issue.labeled:needs triage','issue.labeled:needs triage'],roles:[{role:'fix',instructions:'  '}],when:{labels:[]}}))
   .toEqual({on:['issue.labeled:needs triage'],roles:[{role:'fix'}],when:{}});
  await expect(h.tool(op,'rule_define',{name:'audit',project:'octo/nope',on:'pull_request.kinetic',roles:[{role:'review'}]})).rejects.toThrow('not a project');
  const made=await h.tool(op,'rule_define',{name:'audit',on:'pull_request.kinetic',roles:[{role:'review',requires:['cc','make'],priority:5},{role:'audit-a'}],when:{bots:true}});
  expect(made).toMatchObject({name:'audit',version:1,rule:{on:['pull_request.kinetic'],roles:[{role:'review',requires:['cc','make'],priority:5},{role:'audit-a'}],when:{bots:true}}});
  expect((await h.tool(op,'rule_define',{name:'audit',on:['pull_request.kinetic'],roles:[{role:'review'}]})).version).toBe(2);
  expect(events(h,'rule.defined').map(e=>[e.subject,e.version,e.by?.scope])).toEqual([['audit',1,'operator'],['audit',2,'operator']]);
  expect((await h.tool(op,'rule_list')).rules).toEqual([expect.objectContaining({name:'audit',project:null,version:2,fired:0,last_fired_at:null})]);
  expect(await h.tool(op,'rule_remove',{name:'audit'})).toEqual({removed:'audit'});
  await expect(h.tool(op,'rule_remove',{name:'audit'})).rejects.toThrow('No rule audit');
  expect(events(h,'rule.removed').map(e=>e.subject)).toEqual(['audit']);
 }finally{await h.stop()}
});

test('a Kinetic pull request opens review and audits at its head once; a new head makes earlier results stale and opens them again',async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 try{
  const brain=await h.connect(op);
  await brain.request('subscribe',{topics:['rules']});
  await h.tool(op,'rule_define',{name:'pr-checks',on:'pull_request.kinetic',
   roles:[{role:'review',requires:['cc','make'],instructions:'Review at this head only.',priority:5},{role:'audit-a'},{role:'audit-b'},{role:'missing'}]});
  // Someone else's pull request is not Kinetic's: nothing.
  await h.webhook('pull_request',gh.payload('opened',repo,21));
  expect(tasks(h)).toEqual([]);
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  expect(tasks(h).map(t=>[t.number,t.ref,t.role,t.state])).toEqual([[20,head1,'review','open'],[20,head1,'audit-a','open'],[20,head1,'audit-b','open']]);
  expect(tasks(h)[0]).toMatchObject({priority:5,requires:'["cc","make"]',instructions:'Review at this head only.'});
  let fired=await brain.next('event');
  while(fired.type!=='rule.fired')fired=await brain.next('event');
  expect(fired).toMatchObject({type:'rule.fired',subject:'pr-checks',data:{rule:'pr-checks',on:'pull_request.kinetic',repo,number:20,kind:'pr',head:head1,
   url:`https://github.com/${repo}/pull/20`,opened:['1','2','3'],skipped:[{role:'missing',reason:'no-role'}]}});
  // The same again (GitHub redelivers, or the pull request is reopened): nothing twice.
  await h.webhook('pull_request',gh.payload('reopened',repo,20));
  expect(tasks(h)).toHaveLength(3);
  // The node takes the review (it has cc and make) and finishes it; the audits it also takes.
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:3,projects:'all',tools:{clang:'19',make:'4.4'}});
  const got=[await c.next('task.assign'),await c.next('task.assign'),await c.next('task.assign')];
  const review=got.find(a=>a.role.name==='review')!;
  await c.request('task.done',{task:review.task,attempt:1,output:'Looks right.',patch:''});
  // A new head: the finished review is stale, the live audits superseded, and all three open at the new head.
  item(gh,20).pr!.head=head2;
  await h.webhook('pull_request',gh.payload('synchronize',repo,20));
  expect(events(h,'task.stale')).toEqual([{subject:review.task,repo,number:20,ref:head1,head:head2}]);
  expect(h.hub.coord.task(Number(review.task))!.stale_at).toBeNumber();
  const now=tasks(h);
  expect(now.filter(t=>t.ref===head1).map(t=>[t.role,t.state])).toEqual([['review','done'],['audit-a','superseded'],['audit-b','superseded']]);
  expect(now.filter(t=>t.ref===head2).map(t=>[t.role,t.state,t.priority])).toEqual([['review',expect.any(String),5],['audit-a',expect.any(String),0],['audit-b',expect.any(String),0]]);
  expect((await h.tool(op,'rule_list')).rules[0]).toMatchObject({fired:6,last_fired_at:expect.any(Number)});
  // The board shows it on the card.
  const card=(await h.tool(op,'task_get',{id:review.task,journal:false}));
  expect(card.stale_at).toBeNumber();
 }finally{await h.stop()}
});

test('a task finishing after its pull request moved is stale, and its private report says so',async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 try{
  await h.tool(op,'rule_define',{name:'review-kinetic',on:'pull_request.kinetic',roles:[{role:'review'}]});
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  // The head moves with no rule left to open work at it.
  await h.tool(op,'rule_remove',{name:'review-kinetic'});
  item(gh,20).pr!.head=head2;
  await h.webhook('pull_request',gh.payload('synchronize',repo,20));
  // The live review was not superseded (nothing opened at the new head); it finishes on the old one.
  await c.request('task.done',{task:a.task,attempt:1,output:'Fine at the old head.',patch:''});
  expect(events(h,'task.stale')).toEqual([{subject:a.task,repo,number:20,ref:head1,head:head2}]);
  await h.hub.publish.idle();
  expect(gh.comments.size).toBe(0);
  expect(events(h,"room.message").find(e=>e.report===Number(a.task)).text).toContain(`**Stale:** this was written for \`${head1.slice(0,12)}\``);
 }finally{await h.stop()}
});

// Issue #21: a rule's task has no label to lose; start-up ends it only when its item is gone or closed.
test('start-up keeps a rule\'s task on an open unlabelled pull request and cancels it once the pull request closes',async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 const cancelled=()=>events(h,'task.cancelled').map(e=>[e.subject,e.reason]);
 try{
  await h.tool(op,'rule_define',{name:'review-kinetic',on:'pull_request.kinetic',roles:[{role:'review'},{role:'audit-a'}]});
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  expect(tasks(h).map(t=>[t.number,t.role,t.ref,t.state])).toEqual([[20,'review',head1,'open'],[20,'audit-a',head1,'open']]);
  // The head has not moved and the pull request has no kinetic label, by design.
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0,failed:0});
  expect(tasks(h).map(t=>t.state)).toEqual(['open','open']);
  // A new head: the rule opens there and supersedes the old tasks; start-up leaves the new ones alone.
  item(gh,20).pr!.head=head2;
  await h.webhook('pull_request',gh.payload('synchronize',repo,20));
  expect(tasks(h).map(t=>[t.ref,t.state])).toEqual([[head1,'superseded'],[head1,'superseded'],[head2,'open'],[head2,'open']]);
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0});
  // The rule firing again opens nothing twice.
  await h.webhook('pull_request',gh.payload('reopened',repo,20));
  expect(tasks(h)).toHaveLength(4);
  expect(cancelled()).toEqual([]);
  // Taking off a label ends nothing: labels ask for nothing since 1.5.0.
  await h.webhook('pull_request',gh.payload('unlabeled',repo,20,{label:{name:'kinetic:audit-a'}}));
  expect(cancelled()).toEqual([]);
  // Closed while the hub was down: start-up cancels what is left, as closed.
  item(gh,20).state='closed';
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:2});
  expect(tasks(h).map(t=>t.state)).toEqual(['superseded','superseded','cancelled','cancelled']);
  expect(cancelled()).toEqual([['3','closed'],['4','closed']]);
 }finally{await h.stop()}
});

// Issue #21 with head monotonicity: the replay of a missed push for an unlabelled rule task records
// GitHub's answer like any read (items.observe), so an answer older than the head the hub knows
// neither moves the head back nor supersedes or cancels the newer head's work; a newer one replays.
test('start-up never replays a rule task\'s pull request back to an older head GitHub answers with',async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 const pr=()=>item(gh,20).pr!;
 try{
  await h.tool(op,'rule_define',{name:'review-kinetic',on:'pull_request.kinetic',roles:[{role:'review'}]});
  pr().updatedAt='2026-12-01T10:00:00Z';
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  pr().head=head2;pr().updatedAt='2026-12-01T10:05:00Z';
  await h.webhook('pull_request',gh.payload('synchronize',repo,20));
  expect(tasks(h).map(t=>[t.ref,t.state])).toEqual([[head1,'superseded'],[head2,'open']]);
  // A read of GitHub that lags behind the push (a replica behind): B stands, nothing opens at A.
  pr().head=head1;pr().updatedAt='2026-12-01T10:00:00Z';
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:0});
  expect(headOf(h,20)).toBe(head2);
  expect(tasks(h).map(t=>[t.ref,t.state])).toEqual([[head1,'superseded'],[head2,'open']]);
  expect(events(h,'task.cancelled')).toEqual([]);
  // Control: a newer head than the hub knows is a missed push, replayed over B.
  const head3='3'.repeat(40);
  pr().head=head3;pr().updatedAt='2026-12-01T10:09:00Z';
  await h.hub.github.reconcile();
  expect(headOf(h,20)).toBe(head3);
  expect(tasks(h).map(t=>[t.ref,t.state])).toEqual([[head1,'superseded'],[head2,'superseded'],[head3,'open']]);
  expect(events(h,'task.cancelled')).toEqual([]);
 }finally{await h.stop()}
});

// A hub on a database file, stopped and started again as a process would be: each boot opens the
// file anew, releases what nodes held (coord.restart) and reconciles with GitHub (hub.start).
// fetch: what GitHub answers during a boot, for that boot only.
async function restarts(gh:FakeGitHub){
 const dir=mkdtempSync(join(tmpdir(),'kinetic-restart-')),path=join(dir,'hub.db');
 let h:StartedHub|null=null;
 return {
  async boot(fetch?:(next:FakeGitHub['fetch'],input:string,init?:RequestInit)=>Promise<Response>){
   const db=new Rdb({dir:path});
   h=await startHub({fake:fetch?{...gh,fetch:((input:string,init?:RequestInit)=>fetch(gh.fetch,input,init)) as FakeGitHub['fetch']}:gh,db});
   db.insert('projects',{repo_id:100,full_name:repo,installation_id:9,active:1,synced_at:0},{or:'ignore'});
   await h.hub.start();
   return h;
  },
  hub:()=>h!,
  async down(){if(h){await h.stop();h.db.close();h=null}},
  async done(){await this.down();rmSync(dir,{recursive:true,force:true})},
 };
}
const headOf=(h:StartedHub,n:number)=>h.db.get<{head:string|null}>('item',{repo,number:n},{cols:['head']})?.head;

// Task 382: a rule-only pull request at head A, the hub down while GitHub moves it to B.
test('a restart after a missed push opens the rule at the new head over the old one, once; an unchanged or unreadable head changes nothing',async()=>{
 const gh=world(),r=await restarts(gh);
 try{
  let h=await r.boot();
  const op=h.token('brain');
  await h.tool(op,'role_define',{name:'audit-a',prompt:'Audit a.'});
  await h.tool(op,'rule_define',{name:'review-kinetic',on:'pull_request.kinetic',roles:[{role:'review'},{role:'audit-a'}]});
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const held=await c.next('task.assign');
  expect(tasks(h).map(t=>[t.id,t.ref,t.role,t.state])).toEqual([[1,head1,'review','assigned'],[2,head1,'audit-a','open']]);
  await c.close();await r.down();
  // Negative: restarted with the head where it was. The held task goes back; nothing is superseded or opened.
  h=await r.boot();
  expect(tasks(h).map(t=>[t.ref,t.state])).toEqual([[head1,'open'],[head1,'open']]);
  expect(events(h,'rule.fired')).toHaveLength(1);
  await r.down();
  // GitHub moves to B while the hub is down; at the next boot the pull request cannot be read: kept as it is.
  item(gh,20).pr!.head=head2;
  h=await r.boot(async(next,input,init)=>new URL(input).pathname===`/repos/${repo}/pulls/20`?Response.json({message:'Server Error'},{status:502}):next(input,init));
  expect(tasks(h).map(t=>[t.ref,t.state])).toEqual([[head1,'open'],[head1,'open']]);
  expect(headOf(h,20)).toBe(head1);
  await r.down();
  // Readable now: what the missed synchronize would have done. Both roles open at B and supersede A.
  h=await r.boot();
  expect(tasks(h).map(t=>[t.id,t.ref,t.role,t.state])).toEqual([[1,head1,'review','superseded'],[2,head1,'audit-a','superseded'],[3,head2,'review','open'],[4,head2,'audit-a','open']]);
  expect(events(h,'task.superseded').map(e=>[e.subject,e.by])).toEqual([['1','3'],['2','4']]);
  expect(events(h,'task.cancelled')).toEqual([]);
  expect(events(h,'rule.fired').map(e=>[e.on,e.head,e.opened])).toEqual([['pull_request.kinetic',head1,['1','2']],['pull_request.kinetic',head2,['3','4']]]);
  expect(headOf(h,20)).toBe(head2);
  // The node that held A gets no work at A.
  const c2=await h.connect(h.pairNode({login:'bob',id:8}));
  await c2.request('ready',{agents:2,projects:'all'});
  expect([(await c2.next('task.assign')).task,(await c2.next('task.assign')).task].sort()).toEqual(['3','4']);
  expect(held.task).toBe('1');
  await c2.close();await r.down();
  // Replayed: another boot opens nothing twice.
  h=await r.boot();
  expect(tasks(h)).toHaveLength(4);
  expect(events(h,'rule.fired')).toHaveLength(2);
  expect(events(h,'task.superseded')).toHaveLength(2);
 }finally{await r.done()}
});

// Task 382: with no rule for a new head, the old task runs on, and its result says it is stale.
test('a task left at its old head by a restart is stale when it finishes, and its result says so in its private report',async()=>{
 const gh=world(),r=await restarts(gh);
 try{
  let h=await r.boot();
  const op=h.token('brain');
  await h.tool(op,'rule_define',{name:'review-opened',on:'pull_request.opened',roles:[{role:'review'}]});
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  expect(tasks(h).map(t=>[t.ref,t.state])).toEqual([[head1,'open']]);
  await r.down();
  item(gh,20).pr!.head=head2;
  h=await r.boot();
  // pull_request.opened does not fire on a push: nothing opens at B, and A runs on as after a live push.
  expect(tasks(h).map(t=>[t.id,t.ref,t.state])).toEqual([[1,head1,'open']]);
  expect(headOf(h,20)).toBe(head2);
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:1,output:'Fine at the old head.',patch:''});
  expect(events(h,'task.stale')).toEqual([{subject:'1',repo,number:20,ref:head1,head:head2}]);
  const report=()=>events(h,'room.message').find(e=>e.report===Number(a.task));
  await until(()=>!!report());
  expect(report().subject).toBe(`#${repo}/20`);
  expect(report().text).toContain('Fine at the old head.');
  expect(gh.comments.get(`${repo}#20`)??[]).toEqual([]);
  expect(report().text).toContain(`**Stale:** this was written for \`${head1.slice(0,12)}\``);
  await c.close();
 }finally{await r.done()}
});

test('a restart whose read of a moved pull request races a webhook for a newer head leaves it to the webhook',async()=>{
 const gh=world(),r=await restarts(gh);
 const head3='3'.repeat(40);
 try{
  let h=await r.boot();
  const op=h.token('brain');
  await h.tool(op,'rule_define',{name:'review-kinetic',on:'pull_request.kinetic',roles:[{role:'review'}]});
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  await r.down();
  item(gh,20).pr!.head=head2;
  // The boot reads #20 at B; before its answer is handled, C is pushed and its webhook delivered.
  let raced=false;
  h=await r.boot(async(next,input,init)=>{
   const res=await next(input,init);
   if(!raced&&new URL(input).pathname===`/repos/${repo}/pulls/20`){
    raced=true;
    item(gh,20).pr!.head=head3;
    await r.hub().webhook('pull_request',gh.payload('synchronize',repo,20));
   }
   return res;
  });
  expect(raced).toBe(true);
  expect(tasks(h).map(t=>[t.ref,t.state])).toEqual([[head1,'superseded'],[head3,'open']]);
  expect(headOf(h,20)).toBe(head3);
 }finally{await r.done()}
});

test('a restart after a missed push to a pull request given to agents marks its finished work stale and fires the push rules; the give is not repeated',async()=>{
 const gh=world(),r=await restarts(gh);
 const f1='f'.repeat(40),f2='a'.repeat(40);
 try{
  let h=await r.boot();
  const op=h.token('brain');
  await h.tool(op,'role_define',{name:'audit-a',prompt:'Audit a.'});
  await h.tool(op,'role_define',{name:'audit-b',prompt:'Audit b.'});
  await h.tool(op,'rule_define',{name:'audit-push',on:'pull_request.synchronize',roles:[{role:'audit-a'}]});
  // Two roles given: the review runs; audit-b is still queued when the hub goes down, so the start-up checks
  // the pull request (it reads only items with live work: labels list nothing since 1.5.0).
  await give(h,repo,21,'review');
  await give(h,repo,21,'audit-b');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  // Finished while publishing is unavailable: left for the next boot to publish.
  h.db.update('projects',{},{active:0});
  await c.request('task.done',{task:a.task,attempt:1,output:'Fine at F1.\n\n**VERDICT: approve**',patch:'diff --git a/new b/new\nnew file mode 100644\n--- /dev/null\n+++ b/new\n@@ -0,0 +1 @@\n+one\n'});
  await c.close();await r.down();
  item(gh,21).pr!.head=f2;
  h=await r.boot();
  // The push rule opens at F2, as the synchronize webhook would have; a give is one task, not repeated at F2.
  expect(tasks(h).map(t=>[t.ref,t.role,t.state,t.stale_at!==null])).toEqual([[f1,'review','done',true],[f1,'audit-b','open',false],[f2,'audit-a','open',false]]);
  expect(events(h,'task.stale').map(e=>[e.subject,e.ref,e.head])).toEqual([['1',f1,f2]]);
  expect(headOf(h,21)).toBe(f2);
  // Private delivery survives. A pending correction, unlike a text-only report,
  // exercises the stale publication guard when the new boot resumes it.
  const status=await h.hub.prs.get(repo,21,true);
  expect(status.stale).toContainEqual({role:'review',task:'1',ref:f1});
  expect(h.hub.coord.task(1)!.verdict).toBe('approve');
  expect(events(h,'room.message').filter(e=>e.report===1)).toEqual([expect.objectContaining({subject:`#${repo}/21`,task:1,text:expect.stringContaining('Fine at F1.')})]);
  await until(()=>events(h,'task.publish_skipped').length===1);
  expect(events(h,'task.publish_skipped').map(e=>[e.subject,e.reason])).toEqual([['1','stale']]);
  expect(events(h,'task.published')).toEqual([]);
  expect(item(gh,21).pr!.head).toBe(f2);
  expect(gh.comments.get(`${repo}#21`)??[]).toEqual([]);
  await r.down();
  h=await r.boot();
  expect(tasks(h)).toHaveLength(3);
  expect(events(h,'task.stale')).toHaveLength(1);
 }finally{await r.done()}
});

// Task 419: a pull request with work given, which the start-up reads at a head (B) a webhook has already moved past (C).
// A: the hub had work there (nothing moved while it was down); null: it had none (a label put on while it
// was down asks for nothing since 1.5.0, so the start-up does not even read the pull request).
for(const known of ['A','null'] as const)test(`a restart whose read of a pull request with work given (hub knew ${known}) races a webhook for a newer head opens nothing at the stale head`,async()=>{
 const gh=world(),r=await restarts(gh);
 const f1='f'.repeat(40),c3='3'.repeat(40);
 try{
  let h=await r.boot();
  if(known==='A'){
   await give(h,repo,21,'review');
   expect(tasks(h).map(t=>[t.ref,t.role,t.state])).toEqual([[f1,'review','open']]);
  }
  await r.down();
  if(known==='null')item(gh,21).labels.push('kinetic');   // labelled while the hub was down
  // The boot reads #21 at B (F1); before its answer is handled, C is pushed and its webhook delivered.
  let raced=false;
  h=await r.boot(async(next,input,init)=>{
   const res=await next(input,init);
   if(!raced&&new URL(input).pathname===`/repos/${repo}/pulls/21`){
    raced=true;
    item(gh,21).pr!.head=c3;
    await r.hub().webhook('pull_request',gh.payload('synchronize',repo,21));
   }
   return res;
  });
  expect(raced).toBe(known==='A');
  // Nothing was opened at B or C (no rule wants them; the give is not repeated), nothing superseded:
  // the given review goes on at F1, and its result will be stale.
  const live=tasks(h).filter(t=>['open','assigned','waiting'].includes(t.state));
  expect(live.map(t=>[t.ref,t.role])).toEqual(known==='A'?[[f1,'review']]:[]);
  expect(events(h,'task.superseded')).toEqual([]);
  if(known==='A')expect(headOf(h,21)).toBe(c3);
  // Control: another boot with GitHub where the webhook left it opens nothing more and cancels nothing.
  const n=tasks(h).length;
  await r.down();
  h=await r.boot();
  expect(tasks(h)).toHaveLength(n);
  expect(tasks(h).filter(t=>t.state==='open').map(t=>[t.ref,t.role])).toEqual(known==='A'?[[f1,'review']]:[]);
  expect(events(h,'task.cancelled')).toEqual([]);
 }finally{await r.done()}
});

// Task 419: the replay of a missed push (to B) awaits the changed files for a rule's when.paths; a
// webhook for C arrives meanwhile. The replay must not open at B after that, in the rule or by label.
test('control: a missed-push replay that awaits changed files with no webhook meanwhile opens the rule at the new head',async()=>{
 const gh=world(),r=await restarts(gh);
 const f1='f'.repeat(40),b2='b'.repeat(40);
 gh.files.set(`${repo}#21`,[{filename:'src/a.ts',status:'modified',additions:1,deletions:0}]);
 try{
  let h=await r.boot();
  const op=h.token('brain');
  await h.tool(op,'role_define',{name:'audit-a',prompt:'Audit a.'});
  await h.tool(op,'rule_define',{name:'audit-push',on:'pull_request.synchronize',roles:[{role:'audit-a'}],when:{paths:['src/**']}});
  await give(h,repo,21,'review');
  await r.down();
  item(gh,21).pr!.head=b2;
  h=await r.boot();
  // The rule opens at B; the given review is one task at F1, not repeated at B.
  expect(tasks(h).map(t=>[t.ref,t.role,t.state])).toEqual([[f1,'review','open'],[b2,'audit-a','open']]);
  expect(events(h,'rule.fired').map(e=>[e.head,e.opened])).toEqual([[b2,['2']]]);
  await r.down();
  h=await r.boot();
  expect(tasks(h)).toHaveLength(2);
 }finally{await r.done()}
});

test('a missed-push replay that a webhook for a newer head overtakes while it awaits changed files opens nothing at the stale head',async()=>{
 const gh=world(),r=await restarts(gh);
 const f1='f'.repeat(40),b2='b'.repeat(40),c3='3'.repeat(40);
 gh.files.set(`${repo}#21`,[{filename:'src/a.ts',status:'modified',additions:1,deletions:0}]);
 try{
  let h=await r.boot();
  const op=h.token('brain');
  await h.tool(op,'role_define',{name:'audit-a',prompt:'Audit a.'});
  await h.tool(op,'rule_define',{name:'audit-push',on:'pull_request.synchronize',roles:[{role:'audit-a'}],when:{paths:['src/**']}});
  await give(h,repo,21,'review');
  expect(tasks(h).map(t=>[t.ref,t.role,t.state])).toEqual([[f1,'review','open']]);
  await r.down();
  item(gh,21).pr!.head=b2;
  // The replay at B asks for #21's files; before the answer arrives, C is pushed and its webhook delivered.
  let raced=false;
  h=await r.boot(async(next,input,init)=>{
   if(!raced&&new URL(input).pathname===`/repos/${repo}/pulls/21/files`){
    raced=true;
    const res=await next(input,init);
    item(gh,21).pr!.head=c3;
    await r.hub().webhook('pull_request',gh.payload('synchronize',repo,21));
    return res;
   }
   return next(input,init);
  });
  expect(raced).toBe(true);
  const live=tasks(h).filter(t=>['open','assigned','waiting'].includes(t.state));
  // The webhook's rule opens at C; the given review stays at F1 (a give is one task).
  expect(live.map(t=>[t.ref,t.role]).sort()).toEqual([[c3,'audit-a'],[f1,'review']]);
  expect(tasks(h).filter(t=>t.ref===b2)).toEqual([]);
  expect(events(h,'rule.fired').map(e=>[e.head,e.opened.length])).toEqual([[c3,1]]);
  expect(headOf(h,21)).toBe(c3);
  // Nothing at B is published: no result was posted on the pull request.
  expect(gh.comments.get(`${repo}#21`)??[]).toEqual([]);
  // Control: a further boot with GitHub at C opens and supersedes nothing more.
  const n=tasks(h).length,s=events(h,'task.superseded').length;
  await r.down();
  h=await r.boot();
  expect(tasks(h)).toHaveLength(n);
  expect(events(h,'task.superseded')).toHaveLength(s);
  expect(events(h,'rule.fired')).toHaveLength(1);
 }finally{await r.done()}
});

test('filters: drafts, bots, labels, base branches and changed paths',async()=>{
 const gh=world();
 gh.files.set(`${repo}#21`,[{filename:'docs/guide.md',status:'modified',additions:1,deletions:0}]);
 const {h,op}=await setup(gh);
 try{
  await h.tool(op,'rule_define',{name:'humans',on:'pull_request.opened',roles:[{role:'review'}],when:{bots:false,not_labels:['skip']}});
  await h.tool(op,'rule_define',{name:'docs',on:'pull_request.opened',roles:[{role:'audit-a'}],when:{labels:['DOCS'],paths:['*.md'],base:['ma*']}});
  await h.tool(op,'rule_define',{name:'code',on:'pull_request.opened',roles:[{role:'audit-b'}],when:{paths:['src/**']}});
  await h.tool(op,'rule_define',{name:'drafts',on:'pull_request.opened',roles:[{role:'fix'}],when:{draft:true,labels:['never-there']}});
  await h.webhook('pull_request',gh.payload('opened',repo,20));   // by the App: humans skips it; no labels, no files
  await h.webhook('pull_request',gh.payload('opened',repo,22));   // a draft: skipped by every rule without draft:true
  await h.webhook('pull_request',gh.payload('opened',repo,21));
  expect(tasks(h).map(t=>[t.number,t.role])).toEqual([[21,'audit-a'],[21,'review']]);
  // Marked ready, the draft is opened for the rules.
  item(gh,22).pr!.draft=false;
  await h.webhook('pull_request',gh.payload('ready_for_review',repo,22));
  expect(tasks(h).map(t=>[t.number,t.role])).toEqual([[21,'audit-a'],[21,'review'],[22,'review']]);
  // A label that excludes it, on a new pull request of a person.
  gh.items.get(repo)!.push({number:23,title:'Skip me',labels:['skip'],user:{id:42,login:'maintainer'},pr:{head:'2'.repeat(40),headRef:'skip'}});
  await h.webhook('pull_request',gh.payload('opened',repo,23));
  expect(tasks(h).filter(t=>t.number===23)).toEqual([]);
  expect(glob('src/**').test('src/a/b.ts')).toBe(true);
  expect(glob('src/*.ts').test('src/a/b.ts')).toBe(false);
  expect(glob('*.md').test('docs/guide.md')).toBe(true);
  expect(glob('**/test/*.c').test('test/x.c')).toBe(true);
 }finally{await h.stop()}
});

test('issue.labeled opens once per issue and role; a chain on task.done opens the next role at the same head',async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 try{
  await h.tool(op,'rule_define',{name:'triage',project:repo,on:'issue.labeled:bug',roles:[{role:'fix',requires:['python']}]});
  // A hub-wide rule of the same name is overridden by the project's there.
  await h.tool(op,'rule_define',{name:'triage',on:'issue.labeled:bug',roles:[{role:'audit-b'}]});
  await h.tool(op,'rule_define',{name:'after-review',on:'task.done:review',roles:[{role:'audit-a'},{role:'review'}]});
  item(gh,6).labels.push('bug');
  await h.webhook('issues',gh.payload('labeled',repo,6,{label:{name:'bug'}}));
  await h.webhook('issues',gh.payload('labeled',repo,6,{label:{name:'bug'}}));
  expect(tasks(h).map(t=>[t.number,t.kind,t.role,t.requires])).toEqual([[6,'issue','fix','["python"]']]);
  expect(events(h,'rule.fired').map(e=>[e.subject,e.project,e.kind,e.head])).toEqual([['triage',repo,'issue',null]]);
  // A review of #21 (given on the hub) finishes: the chain opens audit-a at the same head, and not review again.
  await give(h,repo,21,'review');
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all',tools:{python3:'3.13'}});
  const first=await c.next('task.assign');
  expect(first.role.name).toBe('fix');
  await c.request('task.done',{task:first.task,attempt:1,output:'fixed',patch:''});
  const review=await c.next('task.assign');
  expect(review.role.name).toBe('review');
  await c.request('task.done',{task:review.task,attempt:1,output:'ok',patch:''});
  await until(()=>tasks(h).some(t=>t.role==='audit-a'));
  expect(tasks(h).filter(t=>t.number===21).map(t=>[t.role,t.ref,t.state])).toEqual([['review','f'.repeat(40),'done'],['audit-a','f'.repeat(40),expect.any(String)]]);
  const chained=events(h,'rule.fired').find(e=>e.subject==='after-review')!;
  expect(chained).toMatchObject({on:'task.done:review',number:21,head:'f'.repeat(40),skipped:[{role:'review',reason:'exists'}]});
  // The board lists the rules for everyone, and the reserve only for operators.
  const anon=await h.board();
  const view=await anon.request('roles.list');
  expect(view.rules.map((r:any)=>r.name)).toEqual(['after-review','triage','triage']);
  expect(view.reserve).toBeUndefined();
 }finally{await h.stop()}
});

test('#106: a review a rule opens at a new head is handed a retired role\'s carried findings and asked to dispose of each',async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 try{
  await h.tool(op,'rule_define',{name:'pr-checks',on:'pull_request.kinetic',roles:[{role:'review',instructions:'Review at this head only.'},{role:'audit-a'}]});
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:2,projects:'all'});
  const got=[await c.next('task.assign'),await c.next('task.assign')];
  const audit=got.find(a=>a.role.name==='audit-a')!,review=got.find(a=>a.role.name==='review')!;
  await c.request('task.done',{task:audit.task,attempt:1,output:'The temp file is world-writable.\nVERDICT: changes',patch:''});
  await c.request('task.done',{task:review.task,attempt:1,output:'Looks right.\nRAN: bun test\nVERDICT: approve',patch:''});
  // audit-a is retired; the next head opens review only, with audit-a's finding handed to it.
  h.hub.coord.removeRole('audit-a');
  item(gh,20).pr!.head=head2;
  await h.webhook('pull_request',gh.payload('synchronize',repo,20));
  const t=tasks(h).filter(t=>t.ref===head2);
  expect(t.map(t=>t.role)).toEqual(['review']);
  const opened=h.hub.coord.task(t[0].id)!;
  expect(opened.instructions).toStartWith('Review at this head only.');
  expect(opened.instructions).toContain(`DISPOSITION: ${audit.task} addressed|obsolete|outstanding — why`);
  expect(JSON.parse(opened.context!).map((x:any)=>x.ref)).toEqual([`task ${audit.task}`]);
 }finally{await h.stop()}
});

// #394: one writer per issue across roles. A rule that names another writer while one is live skips only that
// writer; its other roles, and a later rule on the same webhook, still open, and it says so once.
for(const order of [['fix','audit-a'],['audit-a','fix']])test(`a rule [${order}] with another writer live skips only the competing writer`,async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 try{
  await h.tool(op,'role_define',{name:'docs',prompt:'Write the docs.'});
  await h.tool(op,'rule_define',{name:'triage',on:'issue.labeled:bug',roles:order.map(role=>({role}))});
  await h.tool(op,'rule_define',{name:'zz-later',on:'issue.labeled:bug',roles:[{role:'audit-b'}]});
  const docs=(await give(h,repo,6,'docs')).task;
  item(gh,6).labels.push('bug');
  // The same delivery twice: the second opens nothing and tells nothing.
  for(let n=0;n<2;n++)expect((await h.webhook('issues',gh.payload('labeled',repo,6,{label:{name:'bug'}}))).status).toBe(200);
  const live=tasks(h).filter(t=>t.number===6);
  expect(live.map(t=>[t.role,t.state])).toEqual([['docs','open'],['audit-a','open'],['audit-b','open']]);
  const audit=String(live.find(t=>t.role==='audit-a')!.id);
  expect(events(h,'rule.fired').map(e=>[e.subject,e.opened,e.skipped])).toEqual([
   ['triage',[audit],[{role:'fix',reason:'writer',task:String(docs)}]],
   ['zz-later',[String(live.find(t=>t.role==='audit-b')!.id)],[]],
  ]);
 }finally{await h.stop()}
});

test('a failure unrelated to the writer still rolls back the rule and reaches the caller',async()=>{
 const gh=world();
 const {h,op}=await setup(gh);
 try{
  await h.tool(op,'role_define',{name:'docs',prompt:'Write the docs.'});
  await h.tool(op,'rule_define',{name:'triage',on:'issue.labeled:bug',roles:[{role:'fix'},{role:'audit-a'}]});
  await give(h,repo,6,'docs');
  // Instructions over the limit for audit-a (written past the tool's check): coord.open refuses that role.
  h.db.insert('pending_instructions',{repo,number:6,role:'audit-a',instructions:'x'.repeat(1_000_000),created_at:Date.now()});
  item(gh,6).labels.push('bug');
  // The delivery fails (GitHub retries it) and nothing of the rule's write is kept, not even fix's skip.
  expect((await h.webhook('issues',gh.payload('labeled',repo,6,{label:{name:'bug'}}))).status).toBe(503);
  expect(tasks(h).filter(t=>t.number===6).map(t=>t.role)).toEqual(['docs']);
  expect(events(h,'rule.fired')).toEqual([]);
 }finally{await h.stop()}
});
