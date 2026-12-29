import {expect,test} from 'bun:test';
import {graph} from './graph';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// #188: the lead defers what only it takes further (accounted lead-decides, no merged part) until an item or a time,
// with an empty backlog. The deferral gives nothing, survives a restart, and ends when its time or what it waits for
// is over, or when what it rested on changes. Offline: a fake GitHub, synthetic items.
const repo='octo/project';
const erin={id:5,login:'erin'},frank={id:9,login:'frank'},app={id:77,login:'kinetic-hub[bot]'};
const sha=(c:string)=>c.repeat(40);
const hour=3_600_000,day=24*hour;
type Gh=ReturnType<typeof fakeGitHub>;
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']})
 .map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
// The @lead wakes of lead_actions for one item.
const wakes=(h:StartedHub,n:number)=>events(h,'room.message').filter(m=>m.action&&m.subject===`#lead/follow-ups/${repo}`&&m.text.startsWith(`@lead ${repo}#${n}: `));
// What a deferral must never do: open, plan, assign or publish anything.
const work=(h:StartedHub)=>({tasks:h.db.count('task',{}),plans:h.db.count('plan',{}),holds:h.db.count('pr_hold',{}),
 acts:h.db.find<{type:string}>('event',{},{cols:['type']}).filter(e=>/^(task\.|plan\.|action\.|draft\.|item\.given)/.test(e.type)).length});

async function world(o:{gh?:Gh,db?:StartedHub['db'],autofill?:boolean,reads?:number}={}){
 const gh=o.gh??fakeGitHub();
 if(!o.gh)gh.addRepo(9,{id:100,full_name:repo});
 let ahead=0;
 const backlog={refreshMs:0,minMs:0,reads:o.reads??50};
 const h=await startHub({fake:gh,...o.db?{db:o.db}:{},autofill:o.autofill??false,now:()=>Date.now()+ahead,backlog,idle:{delayMs:10,quietMs:0,lowMs:0,graceMs:0}});
 if(!o.db)for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 const lead=createToken(h.db,`lead-${h.db.count('token',{})}`,Date.now(),'lead');
 const decide=async(number:number,d:Record<string,unknown>)=>(await h.tool(lead,'backlog_decide',{decisions:[{repo,number,why:'Waits for evidence.',...d}]}) as any).decisions[0];
 return {gh,h,lead,decide,pass:(ms:number)=>{ahead+=ms},
  defer:async(number:number,...until:string[])=>{
   expect(await decide(number,{decision:'defer',until})).toMatchObject({repo,number,next_role:'lead',decision:'defer'});
   expect(await action(h,number)).toBeUndefined();
   // What comes later comes at a later time than the decision.
   await Bun.sleep(3);
  }};
}
const action=async(h:StartedHub,n:number)=>(await h.hub.actions.list()).find(a=>a.number===n&&a.reason==='lead-decides');
const accounted=async(h:StartedHub,n:number)=>{const r=await h.hub.backlog.report({accounted:true});return r.accounted!.find(a=>a.number===n)};
const at=(ms:number)=>new Date(ms).toISOString();
const find=(gh:Gh,n:number)=>gh.items.get(repo)!.find(i=>i.number===n)!;
const issue=(gh:Gh,number:number)=>gh.items.get(repo)!.push({number,title:`Issue ${number}`,labels:[],user:erin});
const pull=(gh:Gh,number:number,task:number,head:string,base?:string)=>
 gh.items.get(repo)!.push({number,title:`Follow-up ${number}`,labels:[],user:app,pr:{head,headRef:`kinetic/task-${task}`,...base?{base}:{}}});
const task=(h:StartedHub,number:number,role:string,state:string,o:Record<string,unknown>={})=>{
 const t=Date.now()-10_000;
 return h.db.insert('task',{repo,kind:'issue',number,ref:'main',role,title:'t',state,created_at:t,ended_at:t+1,...o}).id;
};
// A triage without PATHS or ACCEPT.
const unplanned=(gh:Gh,h:StartedHub,n:number)=>{issue(gh,n);task(h,n,'triage','done',{output:'Needs a trace from the field.'})};
// A writer that ended without a pull request, after a triage with a plan.
const lost=(gh:Gh,h:StartedHub,n:number)=>{issue(gh,n);task(h,n,'triage','done',{output:`PATHS: src/${n}.ts\nACCEPT: works`});task(h,n,'fix','failed')};
const residual=(gh:Gh,h:StartedHub,n:number)=>{
 issue(gh,n);task(h,n,'triage','done',{output:'ACCEPT: one\nACCEPT: two'});
 task(h,n,'fix','done',{output:'one',pull_url:`https://github.com/${repo}/pull/${n+900}`,merged_at:Date.now()-5000,scope:'part'});
};
async function finish(c:BusClient,output:string){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
}
async function node(h:StartedHub,id=7){const c=await h.connect(h.pairNode({login:'alice',id}));await c.request('ready',{agents:1,projects:'all'});return c}
const review=async(h:StartedHub,c:BusClient,n:number)=>{await give(h,repo,n,'review');await finish(c,'Read.\nRAN: bun test\nVERDICT: approve')};
// #25 ← #26 ← #27: the bottom conflicts, the tip is reviewed at its head.
async function chain(gh:Gh,h:StartedHub,c:BusClient){
 pull(gh,25,6,sha('e'));pull(gh,26,7,sha('f'),'kinetic/task-6');pull(gh,27,8,sha('6'),'kinetic/task-7');
 find(gh,25).pr!.mergeableState='dirty';find(gh,27).pr!.mergeableState='clean';
 for(const n of [25,26,27])await h.webhook('pull_request',gh.payload('opened',repo,n));
 await review(h,c,27);
}
const push=async(gh:Gh,h:StartedHub,n:number,head:string)=>{find(gh,n).pr!.head=head;await h.webhook('pull_request',gh.payload('synchronize',repo,n))};
const comment=(h:StartedHub,n:number)=>h.hub.store.write(emit=>emit('room.message',`#${repo}/${n}`,{from:{kind:'person',login:'erin'},kind:'message',text:'Here is a trace.',mentions:[]},true));
// It is the lead's again, as a new episode with one wake; a second look says nothing more.
async function back(h:StartedHub,n:number,id:number){
 const a=await action(h,n);
 expect(a).toMatchObject({reason:'lead-decides',acknowledged:false});
 expect(a!.id).toBeGreaterThan(id);
 await h.hub.actions.list();
 // Every episode since is this one, told once.
 expect(wakes(h,n).filter(m=>m.action>id)).toMatchObject([{action:a!.id,mentions:['lead']}]);
 return a!.id;
}

test('every lead-decides takes a defer: decided, its episode ends, nothing is given, a restart keeps it, and its time brings each back once',async()=>{
 let w=await world();
 let {gh,h}=w;
 try{
  unplanned(gh,h,1);lost(gh,h,2);issue(gh,3);task(h,3,'triage','abandoned');
  gh.items.get(repo)!.push({number:10,title:'Change',labels:[],user:frank,pr:{head:sha('1'),headRef:'feature'}});
  task(h,10,'review','cancelled',{kind:'pr',ref:sha('1')});
  pull(gh,24,5,sha('4'));
  h.hub.coord.defineRole('design-review','Review the design.');
  await h.hub.start();
  const c=await node(h);
  await h.webhook('pull_request',gh.payload('opened',repo,24));
  // Carried findings the review at the head said nothing of.
  await give(h,repo,24,'design-review');await finish(c,'No back-off.\nVERDICT: changes');
  h.hub.coord.removeRole('design-review');
  await h.hub.prs.get(repo,24,true);
  await h.tool(w.lead,'item_give',{repo,number:24,role:'review',why:'Dispose of it.'});await finish(c,'Fine.\nRAN: bun test\nVERDICT: approve');
  await chain(gh,h,c);

  const all=[1,2,3,10,24,27];
  expect((await h.tool(w.lead,'backlog',{}) as any).entries).toEqual([]);
  const ids=new Map<number,number>();
  for(const n of all)ids.set(n,(await action(h,n))!.id);
  const before=work(h),until=at(Date.now()+2*hour);
  for(const n of all)await w.defer(n,...n===27?['#25',until]:[until]);
  const r=await h.tool(w.lead,'backlog',{accounted:true}) as any;
  expect(r.entries).toEqual([]);
  expect(r.decided.map((d:any)=>[d.number,d.next_role,d.decision]).sort((a:any,b:any)=>a[0]-b[0])).toEqual(all.map(n=>[n,'lead','defer']));
  for(const n of all){
   expect(r.accounted.find((a:any)=>a.number===n)).toMatchObject({reason:'decided'});
   expect(events(h,'hub.action_end').map(e=>e.id)).toContain(ids.get(n));
  }
  await h.hub.idleWatch.check();
  expect(work(h)).toEqual(before);
  const wakesNow=()=>all.map(n=>wakes(h,n).length);
  const told=wakesNow();
  await c.close();

  // A restart starts with nothing read from GitHub. An agent is free and auto-fill is on: nothing is given.
  await h.stop();
  w=await world({gh,db:h.db,autofill:true});h=w.h;
  await h.hub.start();
  await node(h);
  expect(await h.hub.actions.list()).toEqual([]);
  for(const n of all)expect(await accounted(h,n)).toMatchObject({reason:'decided'});
  expect(wakesNow()).toEqual(told);
  expect(work(h)).toEqual(before);

  w.pass(2*hour+1000);
  for(const n of all)await back(h,n,ids.get(n)!);
  await h.hub.idleWatch.check();
  expect(work(h)).toEqual(before);
  expect(wakesNow()).toEqual(told.map(x=>x+1));
 }finally{await h.stop()}
},30_000);

test('a deferral ends when what it names closes or its work ends, after a week, on a person\'s word, and when a task ran on the item',async()=>{
 const {gh,h,defer,pass}=await world();
 try{
  for(const n of [1,2,3,4,5])unplanned(gh,h,n);
  lost(gh,h,6);issue(gh,8);issue(gh,9);
  await h.hub.start();
  const c=await node(h);
  await give(h,repo,9,'triage');
  const a9=await c.next('task.assign');
  const id=async(n:number)=>(await action(h,n))!.id;
  const [i1,i2,i3,i6]=[await id(1),await id(2),await id(3),await id(6)];
  await defer(1,'#8');await defer(2,'#9');await defer(3,'#4');await defer(6,'#4');
  // #8 closes; the work on #9 ends.
  find(gh,8).state='closed';
  await h.webhook('issues',gh.payload('closed',repo,8,{sender:erin}));
  await back(h,1,i1);
  expect(await action(h,2)).toBeUndefined();
  await c.request('task.done',{task:a9.task,attempt:a9.attempt,output:'Cannot tell.',patch:''});
  const b2=await back(h,2,i2);
  // It stays the lead's though work starts on #9 anew.
  await give(h,repo,9,'triage');
  expect((await action(h,2))!.id).toBe(b2);
  // Another try on #3 starts (in flight) and ends without a result.
  const t=task(h,3,'fix','open',{ended_at:null});
  expect(await accounted(h,3)).toMatchObject({reason:'in-flight'});
  h.db.update('task',{id:t},{state:'failed',ended_at:Date.now()});
  await back(h,3,i3);
  // #4 never closes: a week.
  pass(6*day);expect(await action(h,6)).toBeUndefined();
  pass(day+1000);
  await back(h,6,i6);
 }finally{await h.stop()}
});

test('a person\'s word brings a deferred lead-decides back',async()=>{
 const {gh,h,defer}=await world();
 try{
  issue(gh,1);task(h,1,'triage','failed');issue(gh,2);unplanned(gh,h,3);
  await h.hub.start();
  const c=await node(h);
  await chain(gh,h,c);
  for(const n of [1,27]){
   const id=(await action(h,n))!.id;
   await defer(n,'#2');
   comment(h,n);
   await back(h,n,id);
  }
  // After a finished triage a person's word is a step of its own (relook), which the deferral does not hide.
  await defer(3,'#2');
  comment(h,3);
  expect((await h.hub.backlog.report({})).entries.find(e=>e.number===3)).toMatchObject({step:'relook',next_role:'triage'});
 }finally{await h.stop()}
});

test('a published draft whose round left its pull request in conflict: deferred on the issue; a word or a new head on the pull request brings it back',async()=>{
 const {gh,h,defer}=await world();
 try{
  issue(gh,2);issue(gh,6);pull(gh,30,1,sha('1'));find(gh,30).pr!.mergeableState='dirty';
  const now=Date.now()-5000,d=h.db.insert('draft',{repo,number:6,base_ref:'main',state:'published',pull_url:`https://github.com/${repo}/pull/30`,published_rev:1,created_at:now,updated_at:now});
  const t=task(h,6,'fix','done',{draft:d.id,draft_rev:1});
  h.db.insert('draft_revision',{draft:d.id,n:1,task:t,attempt:1,patch:'x',files:'[]',created_at:now});
  await h.hub.start();
  await h.webhook('pull_request',gh.payload('opened',repo,30));
  let id=(await action(h,6))!.id;
  await defer(6,'#2');
  h.hub.store.write(emit=>emit('item.commented',`${repo}#30`,{repo,number:30,kind:'pr',comment:{author:'erin',body:'Rebase it.'}},true));
  id=await back(h,6,id);
  await defer(6,'#2');
  await push(gh,h,30,sha('2'));
  await back(h,6,id);
 }finally{await h.stop()}
});

test('after a restart a link of the chain not read yet is no change; read at another head, it is one',async()=>{
 let w=await world();
 const {gh}=w;
 let {h}=w;
 try{
  // #20 stacks on #30, and a round ran at its head: it still conflicts.
  issue(gh,2);pull(gh,20,1,sha('1'),'kinetic/task-3');pull(gh,30,3,sha('3'));find(gh,20).pr!.mergeableState='dirty';
  task(h,20,'fix','done',{kind:'pr',ref:sha('1')});
  await h.hub.start();
  for(const n of [20,30])await h.webhook('pull_request',gh.payload('opened',repo,n));
  const id=(await action(h,20))!.id;
  await w.defer(20,'#2');
  await h.stop();
  // One read a pass: the tip first.
  w=await world({gh,db:h.db,reads:1});h=w.h;
  h.hub.actions.stop();
  expect((await h.hub.backlog.report({accounted:true})).accounted).toContainEqual(expect.objectContaining({number:30,reason:'status-pending'}));
  expect(await accounted(h,20)).toMatchObject({reason:'decided'});
  for(let i=0;i<4;i++)expect(await accounted(h,20)).toMatchObject({reason:'decided'});
  await h.stop();
  // The link was pushed while the hub was down.
  find(gh,30).pr!.head=sha('4');
  w=await world({gh,db:h.db,reads:1});h=w.h;
  await h.hub.start();
  for(let i=0;i<4;i++)await accounted(h,20);
  await back(h,20,id);
 }finally{await h.stop()}
});

test('a stack tip: a new head on any link or another reason ends the deferral, and the old head pushed back does not hide it again',async()=>{
 const {gh,h,defer}=await world();
 try{
  issue(gh,2);
  await h.hub.start();
  const c=await node(h);
  await chain(gh,h,c);
  let id=(await action(h,27))!.id;
  // The middle link, then the bottom.
  await defer(27,'#2');
  await push(gh,h,26,sha('a'));
  id=await back(h,27,id);
  await push(gh,h,26,sha('f'));
  expect((await action(h,27))!.id).toBe(id);
  await defer(27,'#25');
  await push(gh,h,25,sha('b'));
  id=await back(h,27,id);
  // The bottom no longer conflicts, its checks fail: the same heads, another reason.
  await defer(27,'#2');
  find(gh,25).pr!.mergeableState='clean';
  gh.checkRuns.set(sha('b'),[{name:'ci',status:'completed',conclusion:'failure'}]);
  id=await back(h,27,id);
  expect((await action(h,27))!.detail).toContain('fails its checks');
  // Another check fails.
  await defer(27,'#2');
  gh.checkRuns.set(sha('b'),[{name:'lint',status:'completed',conclusion:'failure'}]);
  id=await back(h,27,id);
  // The tip's own head moves: its next step at that head is a review, an ordinary entry the deferral does not hide.
  await defer(27,'#2');
  await push(gh,h,27,sha('9'));
  expect((await h.hub.backlog.report({})).entries.find(e=>e.number===27)).toMatchObject({step:'review',next_role:'review'});
  await review(h,c,27);
  await back(h,27,id);
 }finally{await h.stop()}
});

test('Kinetic\'s pull request whose round ran at its head: a new head it did not settle brings the deferral back',async()=>{
 const {gh,h,defer}=await world();
 try{
  issue(gh,2);pull(gh,20,1,sha('1'));find(gh,20).pr!.mergeableState='dirty';
  for(const c of ['1','2'])task(h,20,'fix','done',{kind:'pr',ref:sha(c)});
  await h.hub.start();
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  const a=(await action(h,20))!;
  await defer(20,'#2');
  await push(gh,h,20,sha('2'));
  await back(h,20,a.id);
  expect((await action(h,20))!.head).toBe(sha('2'));
 }finally{await h.stop()}
});

test('refused: a skip, a stale head, and what is in flight, held, asked, planned, blocked or closed; what is left after a part still takes a skip',async()=>{
 const {gh,h,lead,decide,pass}=await world();
 try{
  for(const n of [1,2,3,4,5,6,7,8])unplanned(gh,h,n);
  residual(gh,h,11);
  pull(gh,20,1,sha('1'));find(gh,20).pr!.mergeableState='dirty';
  task(h,20,'fix','done',{kind:'pr',ref:sha('1')});
  await h.hub.start();
  await h.webhook('pull_request',gh.payload('opened',repo,20));
  const later={decision:'defer',until:[at(Date.now()+hour)]};
  const skipped=await decide(1,{decision:'skip'});
  expect(skipped.error).toContain('close the issue');
  expect(skipped.error).toContain('ask a person (ask)');
  expect((await decide(1,{decision:'defer'})).error).toContain('defer needs until');
  expect((await decide(1,{decision:'defer',until:[at(Date.now()+8*day)]})).error).toContain('at most seven days');
  await give(h,repo,2,'triage');
  h.db.insert('pr_hold',{repo,number:3,by:'lead',by_kind:'lead',why:'later',at:Date.now()});
  h.db.insert('draft',{repo,number:3,base_ref:'main',state:'open',created_at:1,updated_at:1});
  h.hub.store.write(emit=>emit('room.message',`#${repo}/4`,{from:{kind:'brain',name:'lead'},kind:'question',text:'Which trace?',mentions:['maintainers']},true));
  graph(h.hub.store).link({from:`${repo}#1`,to:`${repo}#5`,kind:'blocks',why:'first',by:'lead'});
  await h.tool(lead,'item_plan',{repo,number:6,role:'fix',why:'After #1.',after:[`${repo}#1`]});
  find(gh,7).state='closed';
  await h.webhook('issues',gh.payload('closed',repo,7,{sender:erin}));
  for(const [n,why] of [[2,'in flight'],[3,'held'],[4,'asked'],[5,'blocked'],[6,'planned'],[7,'closed']] as const)
   expect([n,(await decide(n,later)).error]).toEqual([n,expect.stringContaining(why)]);
  // GitHub is down: the status is of the head before, the webhook gave the next.
  h.db.update('item',{repo,number:20},{head:sha('2')});
  expect((await decide(20,later)).error).toContain('stale: #20');
  expect(h.db.count('backlog_turn',{decision:'defer'})).toBe(0);
  h.db.update('item',{repo,number:20},{head:sha('1')});
  expect(await decide(20,later)).toMatchObject({next_role:'lead',decision:'defer'});
  // Deferred already: again, but not skipped.
  expect(await decide(20,{...later,why:'Still.'})).toMatchObject({decision:'defer'});
  expect((await decide(20,{decision:'skip'})).error).toContain('close the issue');

  // What is left after a merged part: skipped, and it stands past a week, until a person speaks.
  const id=(await action(h,11))!.id;
  expect(await decide(11,{decision:'skip'})).toEqual({repo,number:11,next_role:'lead',decision:'skip'});
  pass(8*day);
  expect(await action(h,11)).toBeUndefined();
  expect(await accounted(h,11)).toMatchObject({reason:'decided'});
  // Triaged anew without a plan: another decision, which the skip does not hide.
  task(h,11,'triage','done',{output:'Needs a trace.'});
  await back(h,11,id);
 }finally{await h.stop()}
});
