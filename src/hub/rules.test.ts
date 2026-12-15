import {test,expect} from 'bun:test';
import {fakeGitHub,startHub,type FakeGitHub,type StartedHub} from './testing';
import {glob,ruleSpec} from './rules';

// Pipeline rules (HUB.md, Rules): triggers, filters, opening each (item, role, head) once, stale
// results on a new head, chains on task.done, and the events the brain hears.

const repo='octo/project';
const head1='d'.repeat(40),head2='e'.repeat(40);
const tasks=(h:StartedHub)=>h.db.query<any,[]>('SELECT id,kind,number,ref,role,state,priority,requires,instructions,stale_at FROM task ORDER BY id').all();
const events=(h:StartedHub,type:string)=>h.db.query<{subject:string,data:string},[string]>('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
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
 h.db.run('INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (100,?,9,1,0)',[repo]);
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

test('a task finishing after its pull request moved is stale, and its result says so on GitHub',async()=>{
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
  await until(()=>(gh.comments.get(`${repo}#20`)??[]).length===1);
  expect(gh.comments.get(`${repo}#20`)![0]!.body).toContain(`**Stale:** this was written for \`${head1.slice(0,12)}\``);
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
  // Taking off a label explicitly still ends the work for its role.
  await h.webhook('pull_request',gh.payload('unlabeled',repo,20,{label:{name:'kinetic:audit-a'}}));
  expect(cancelled()).toEqual([['4','unlabeled']]);
  // Closed while the hub was down: start-up cancels what is left, as closed.
  item(gh,20).state='closed';
  expect(await h.hub.github.reconcile()).toMatchObject({cancelled:1});
  expect(tasks(h).map(t=>t.state)).toEqual(['superseded','superseded','cancelled','cancelled']);
  expect(cancelled()).toEqual([['4','unlabeled'],['3','closed']]);
 }finally{await h.stop()}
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
  // A review of #21 (opened by a label) finishes: the chain opens audit-a at the same head, and not review again.
  item(gh,21).labels.push('kinetic');
  await h.webhook('pull_request',gh.payload('labeled',repo,21,{label:{name:'kinetic'}}));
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
