import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// The head a give works at (project-items.ts, give; github-events.ts, seen): GitHub's answer reconciled with the
// head the hub knows, before a result is reused and before anything opens. D is the head the hub knows, E the one
// pushed since, whose webhook has not come. Each case runs as the lead's item_give and as a planned step.
const repo='octo/project',n=5,D='d'.repeat(40),E='e'.repeat(40),F='f'.repeat(40);
const at0='2026-12-01T10:00:00Z',at1='2026-12-01T10:05:00Z',at2='2026-12-01T10:09:00Z';
const ways=['direct','planned'] as const;
type Way=typeof ways[number];
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}}
// Lets what a give left for later turns (the rules, a kicked plan) run.
const settle=()=>Bun.sleep(50);

// known: the hub heard of the pull request at D (its opened webhook).
async function world(o:{known?:boolean,at?:string|null}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const pr:NonNullable<(typeof item)['pr']>={head:D,...o.at===null?{}:{updatedAt:o.at??at0}};
 const item:NonNullable<ReturnType<typeof gh.items.get>>[number]={number:n,title:'A change',labels:[],user:{id:5,login:'erin'},pr};
 gh.items.get(repo)!.push(item);
 const h=await startHub({fake:gh,autofill:false});
 for(const r of ['review','verify','fix','bench'])h.hub.coord.defineRole(r,`The ${r} role.`);
 if(o.known!==false)await h.webhook('pull_request',gh.payload('opened',repo,n));
 else await h.hub.github.reconcile();   // the project, not its pull request
 const lead=createToken(h.db,'morsel',Date.now(),'lead'),operator=h.token();
 const push=(head:string,at?:string)=>{pr.head=head;if(at)pr.updatedAt=at;else delete pr.updatedAt};
 const tasks=(role='review')=>h.db.find<{id:number,ref:string,state:string,stale_at:number|null,why:string|null}>('task',{number:n,role},{order:'id',cols:['id','ref','state','stale_at','why']});
 const done=(id:number)=>h.db.update('task',{id},{state:'done',verdict:'approve',ended_at:Date.now()});
 // A review opened at the head the hub is at, finished unless running.
 const reviewed=async(running=false)=>{
  const {id}=h.hub.coord.open({repo,kind:'pr',number:n,ref:pr.head,base:'main',target:'feature',title:'A change',role:'review'});
  if(!running)done(id);
  return id;
 };
 const head=()=>h.db.get<{head:string|null}>('item',{number:n},{cols:['head']})?.head??null;
 return {gh,h,pr,lead,operator,push,tasks,done,reviewed,head,webhook:(action='synchronize')=>h.webhook('pull_request',gh.payload(action,repo,n))};
}
// What a give answered: the task it names (opened, live or already), or why it was refused.
type Answer={task:number|null,refused:string|null,already:boolean};
async function ask(h:StartedHub,token:string,way:Way,role='review'):Promise<Answer>{
 const args={repo,number:n,role,why:'A person asked for it.'};
 if(way==='direct')try{
  const r=await h.tool(token,'item_give',args);
  return {task:Number(r.task??r.already.task),refused:null,already:!!r.already};
 }catch(e){return {task:null,refused:String((e as Error).message),already:false}}
 const id=Number(String((await h.tool(token,'item_plan',args)).plan).slice(5));
 const plan=()=>h.db.get<{state:string,task:number|null,detail:string|null}>('plan',{id})!;
 await until(()=>plan().state!=='planned');
 return {task:plan().task,refused:plan().state==='refused'?plan().detail:null,already:false};
}

for(const way of ways)for(const running of [false,true])
 test(`${way}: a review ${running?'running':'finished'} at the old head is never the answer; one opens at the head GitHub has, and the late webhook opens no second`,async()=>{
  const w=await world();
  try{
   await w.h.tool(w.operator,'rule_define',{name:'on-push',on:'pull_request.synchronize',roles:[{role:'review'}]});
   const old=await w.reviewed(running);
   w.push(E,at1);
   const a=await ask(w.h,w.lead,way);
   expect(a).toEqual({task:expect.any(Number),refused:null,already:false});
   expect(a.task).not.toBe(old);
   const both=[expect.objectContaining({id:old,ref:D,state:running?'superseded':'done'}),expect.objectContaining({id:a.task,ref:E,state:'open'})];
   expect(w.tasks()).toEqual(both);
   expect(w.head()).toBe(E);
   await settle();
   await w.webhook();
   await settle();
   expect(w.tasks()).toEqual(both);
  }finally{await w.h.stop()}
 });

test('what the lead gives with a review running at the old head goes to the task at the new one, and the answer names only that',async()=>{
 const w=await world();
 try{
  const old=await w.reviewed(true);
  w.push(E,at1);
  const r=await w.h.tool(w.lead,'item_give',{repo,number:n,role:'review',why:'The push needs a look.',priority:3,requires:['node'],instructions:'Goal: read the push.'});
  expect(Number(r.task)).not.toBe(old);
  expect(r).toMatchObject({opened:true,why:{task:r.task},priority:{task:r.task},requires:{task:r.task},instructions:{task:r.task}});
  expect(w.h.hub.coord.task(Number(r.task))).toMatchObject({ref:E,why:'The push needs a look.',priority:3,instructions:'Goal: read the push.'});
  expect(w.h.hub.coord.task(old)).toMatchObject({why:null,instructions:null});
 }finally{await w.h.stop()}
});

for(const way of ways)test(`${way}: an operator's give, and a give with no earlier review, open at the head GitHub has`,async()=>{
 const w=await world();
 try{
  await w.reviewed();
  w.push(E,at1);
  const a=await ask(w.h,w.operator,way);
  expect(w.h.hub.coord.task(a.task!)).toMatchObject({role:'review',ref:E,state:'open'});
  w.push(F,at2);
  const b=await ask(w.h,w.lead,way,'verify');
  expect(w.h.hub.coord.task(b.task!)).toMatchObject({role:'verify',ref:F,state:'open'});
 }finally{await w.h.stop()}
});

test('the board\'s give opens at the head GitHub has',async()=>{
 const w=await world();
 try{
  w.push(E,at1);
  expect(w.h.hub.coord.task((await give(w.h,repo,n,'review')).task)).toMatchObject({ref:E});
 }finally{await w.h.stop()}
});

for(const way of ways)for(const running of [false,true])
 test(`${way}: a webhook for a newer head during a slow read keeps it, and the work is there (a review ${running?'running':'finished'} at the old one)`,async()=>{
  const w=await world();
  try{
   const old=await w.reviewed(running);
   // GitHub answers the read with D; the answer arrives after the webhook for E.
   const slow=w.gh.hold(`GET /repos/${repo}/pulls/${n}`);
   const asked=ask(w.h,w.lead,way);
   await slow.reached;
   w.push(E,at1);
   await w.webhook();
   w.push(D,at0);
   slow.release();
   const a=await asked;
   expect(a.task).not.toBe(old);
   expect(w.h.hub.coord.task(a.task!)).toMatchObject({ref:E,state:'open'});
   expect(w.head()).toBe(E);
   expect(w.h.hub.coord.liveTasks(repo,n)).toHaveLength(1);
  }finally{await w.h.stop()}
 });

for(const way of ways)test(`${way}: two reads that cross do not move the head back`,async()=>{
 const w=await world();
 try{
  await w.reviewed();
  w.push(E,at1);
  const slow=w.gh.hold(`GET /repos/${repo}/pulls/${n}`);
  const first=ask(w.h,w.lead,way);
  await slow.reached;
  w.push(F,at2);
  const second=await ask(w.h,w.operator,'direct','verify');
  w.push(E,at1);
  slow.release();
  expect(w.h.hub.coord.task((await first).task!)).toMatchObject({role:'review',ref:F});
  expect(w.h.hub.coord.task(second.task!)).toMatchObject({role:'verify',ref:F});
  expect(w.head()).toBe(F);
 }finally{await w.h.stop()}
});

test('with no head known to the hub, a finished review at the head GitHub answers is reused, and one at another head is not',async()=>{
 const w=await world({known:false});
 try{
  await w.h.tool(w.operator,'rule_define',{name:'on-push',on:'pull_request.synchronize',roles:[{role:'verify'}]});
  const old=await w.reviewed();
  expect(w.head()).toBeNull();
  expect(await ask(w.h,w.lead,'direct')).toEqual({task:old,refused:null,already:true});
  await settle();
  expect(w.tasks()).toHaveLength(1);
  expect(w.tasks('verify')).toEqual([]);   // the first sight of a pull request is no push
  // Forgotten again, and pushed to since the review: that is a push nobody told.
  w.h.db.update('item',{number:n},{head:null,head_at:null});
  w.push(E,at1);
  const a=await ask(w.h,w.lead,'direct');
  expect(w.h.hub.coord.task(a.task!)).toMatchObject({ref:E});
  await until(()=>w.tasks('verify').length===1);
  expect(w.tasks()[0]!.stale_at).not.toBeNull();
 }finally{await w.h.stop()}
});

for(const way of ways)test(`${way}: an answer from GitHub without a head is refused, and nothing opens or changes`,async()=>{
 const w=await world();
 try{
  await w.reviewed();
  w.push(undefined as unknown as string,at1);
  expect((await ask(w.h,w.lead,way)).refused).toContain('lacks its head');
  expect(w.tasks()).toHaveLength(1);
  expect(w.head()).toBe(D);
 }finally{await w.h.stop()}
});

test('direct and planned gives at once share one live task at the new head',async()=>{
 const w=await world();
 try{
  const old=await w.reviewed();
  w.push(E,at1);
  const all=await Promise.all([ask(w.h,w.lead,'direct'),ask(w.h,w.lead,'planned'),ask(w.h,w.lead,'direct')]);
  expect(new Set(all.map(a=>a.task)).size).toBe(1);
  expect(w.tasks()).toEqual([expect.objectContaining({id:old,ref:D}),expect.objectContaining({id:all[0]!.task,ref:E,state:'open'})]);
 }finally{await w.h.stop()}
});

for(const way of ways)for(const [what,at] of [['in the same second',at0],['without a time',undefined]] as const)
 test(`${way}: another head ${what} is not ordered: the finished review is not cited, nothing opens and the head stays`,async()=>{
  const w=await world();
  try{
   await w.h.tool(w.operator,'rule_define',{name:'on-push',on:'pull_request.synchronize',roles:[{role:'verify'}]});
   const old=await w.reviewed();
   w.push(E,at);
   const a=await ask(w.h,w.lead,way);
   expect(a).toMatchObject({task:null,already:false});
   expect(a.refused).toContain(D);
   expect(a.refused).toContain(E);
   await settle();
   expect(w.tasks()).toEqual([expect.objectContaining({id:old,state:'done',stale_at:null})]);
   expect(w.tasks('verify')).toEqual([]);
   expect(w.head()).toBe(D);
   // Where no result stands there is nothing to cite: the work opens at the head the hub knows, as before.
   expect(w.h.hub.coord.task((await ask(w.h,w.lead,way,'bench')).task!)).toMatchObject({ref:D});
   // The webhook settles it.
   await w.webhook();
   const b=await ask(w.h,w.lead,'direct');
   expect(w.h.hub.coord.task(b.task!)).toMatchObject({ref:E,state:'open'});
  }finally{await w.h.stop()}
 });

test('what waits for a planned review waits for the one at the new head, and is held by one refused over unordered heads',async()=>{
 const w=await world();
 try{
  const old=await w.reviewed();
  const plan=async(role:string,after:string[]=[])=>String((await w.h.tool(w.lead,'item_plan',{repo,number:n,role,why:'The next step.',after})).plan);
  const row=(p:string)=>w.h.db.get<{state:string,task:number|null,detail:string|null}>('plan',{id:Number(p.slice(5))})!;
  // Pushed in the same second: the review at D is no answer, and lets nothing go.
  w.push(E,at0);
  const unordered=await plan('review'),next=await plan('verify',[unordered]);
  await until(()=>row(unordered).state==='refused');
  await settle();
  expect(row(unordered)).toMatchObject({task:null,detail:expect.stringContaining(E)});
  expect(row(next).state).toBe('planned');
  expect(w.tasks('verify')).toEqual([]);
  // Pushed later: the review opens at F, and the step after it waits for that one.
  w.push(F,at1);
  const fresh=await plan('review'),after=await plan('bench',[fresh]);
  await until(()=>row(fresh).state==='opened');
  await settle();
  const task=row(fresh).task!;
  expect(task).not.toBe(old);
  expect(w.h.hub.coord.task(task)).toMatchObject({ref:F,state:'open'});
  expect(row(after).state).toBe('planned');
  w.h.hub.store.write(emit=>{w.done(task);emit('task.done',String(task),{})});
  await until(()=>row(after).state==='opened');
  expect(w.tasks('bench')).toEqual([expect.objectContaining({ref:F})]);
  expect(row(next).state).toBe('planned');
 }finally{await w.h.stop()}
});

test('a known head without a time gives way to the one GitHub answers',async()=>{
 const w=await world({at:null});
 try{
  await w.reviewed();
  w.push(E);
  expect(w.h.hub.coord.task((await ask(w.h,w.lead,'direct')).task!)).toMatchObject({ref:E});
 }finally{await w.h.stop()}
});

for(const way of ways)test(`${way}: a push whose webhook never comes makes older results stale and opens the synchronize rules' roles, once each`,async()=>{
 const w=await world();
 try{
  await w.h.tool(w.operator,'rule_define',{name:'on-push',on:'pull_request.synchronize',roles:[{role:'review'},{role:'verify'}]});
  await w.h.tool(w.operator,'rule_define',{name:'src-push',on:'pull_request.synchronize',when:{paths:['src/**']},roles:[{role:'bench'}]});
  w.gh.files.set(`${repo}#${n}`,[{filename:'src/a.ts'} as any]);
  const old=await w.reviewed();
  w.push(E,at1);
  const a=await ask(w.h,w.lead,way);
  await until(()=>w.tasks('bench').length===1);
  expect(w.tasks()[0]).toMatchObject({id:old,stale_at:expect.any(Number)});
  const stale=()=>w.h.hub.store.since(0).filter(e=>e.type==='task.stale').map(e=>e.subject);
  expect(stale()).toEqual([String(old)]);
  // Another give, a start-up's scan and, after all, the webhook open nothing more.
  await ask(w.h,w.lead,way);
  await w.h.hub.github.reconcile();
  await w.webhook();
  await settle();
  expect(w.tasks().map(t=>[t.id,t.ref])).toEqual([[old,D],[a.task!,E]]);
  for(const role of ['verify','bench'])expect(w.tasks(role)).toEqual([expect.objectContaining({ref:E,state:'open'})]);
  expect(stale()).toEqual([String(old)]);
 }finally{await w.h.stop()}
});

test('a give refused after it found a push still fires the rules; a newer webhook meanwhile overtakes them',async()=>{
 const w=await world();
 try{
  await w.h.tool(w.operator,'rule_define',{name:'on-push',on:'pull_request.synchronize',when:{paths:['src/**']},roles:[{role:'verify'}]});
  w.gh.files.set(`${repo}#${n}`,[{filename:'src/a.ts'} as any]);
  w.push(E,at1);
  await expect(w.h.hub.items.give(repo,n,'review',()=>{throw Error('not now')})).rejects.toThrow('not now');
  await until(()=>w.tasks('verify').length===1);
  expect(w.tasks('verify')).toEqual([expect.objectContaining({ref:E})]);
  // The rules wait for the changed files at F while the webhook for a newer head comes: only the newer head's work opens.
  w.push(F,at2);
  const files=w.gh.hold(`GET /repos/${repo}/pulls/${n}/files`);
  await ask(w.h,w.lead,'direct');
  await files.reached;
  w.push('a'.repeat(40),'2026-12-01T10:12:00Z');
  await w.webhook();
  files.release();
  await settle();
  expect(w.tasks('verify').map(t=>[t.ref[0],t.state])).toEqual([['e','superseded'],['a','open']]);
 }finally{await w.h.stop()}
});

test('a project paused, or a pull request closed, while the give reads it: refused, and the push is not taken in',async()=>{
 const w=await world();
 try{
  await w.h.tool(w.operator,'rule_define',{name:'on-push',on:'pull_request.synchronize',roles:[{role:'verify'}]});
  const old=await w.reviewed();
  w.push(E,at1);
  const slow=w.gh.hold(`GET /repos/${repo}/pulls/${n}`);
  const asked=ask(w.h,w.lead,'direct');
  await slow.reached;
  await w.h.tool(w.operator,'project_set',{repo,active:false});
  slow.release();
  expect((await asked).refused).toContain('paused');
  expect(w.head()).toBe(D);
  // Turned on again, the missed push is replayed as ever.
  await w.h.tool(w.operator,'project_set',{repo,active:true});
  await until(()=>w.tasks('verify').length===1);
  expect(w.tasks()).toEqual([expect.objectContaining({id:old,stale_at:expect.any(Number)})]);

  const item=w.gh.items.get(repo)![0]! as {state?:string};
  const closing=w.gh.hold(`GET /repos/${repo}/pulls/${n}`);
  const late=ask(w.h,w.lead,'direct');
  await closing.reached;
  item.state='closed';w.push(F,at2);
  closing.release();
  expect((await late).refused).toContain('is closed');
  expect(w.head()).toBe(E);
 }finally{await w.h.stop()}
});

test('at an unchanged head the lead gets the finished review again and an operator a new run',async()=>{
 const w=await world();
 try{
  const old=await w.reviewed();
  expect(await ask(w.h,w.lead,'direct')).toEqual({task:old,refused:null,already:true});
  // Something else about the pull request changed since: still the same head.
  w.push(D,at1);
  expect(await ask(w.h,w.lead,'direct')).toEqual({task:old,refused:null,already:true});
  expect(w.tasks()).toHaveLength(1);
  const again=await ask(w.h,w.operator,'direct');
  expect(again.task).not.toBe(old);
  expect(w.tasks()).toEqual([expect.objectContaining({id:old,stale_at:null}),expect.objectContaining({id:again.task,ref:D,state:'open'})]);
 }finally{await w.h.stop()}
});

// #365: the metadata changed at D, but its webhook arrived after the push to E.
for(const [action,extra] of [
 ['edited',{changes:{body:{from:'Old description'}}}],
 ['edited',{changes:{title:{from:'Old title'}}}],
 ['edited',{changes:{title:{from:'Old title'},body:{from:'Old description'}}}],
 ['edited',{changes:{base:{ref:{from:'main'}}}}],
 ['labeled',{label:{name:'urgent'}}],
] as const)
for(const way of ways)test(`#365 ${way}: a same-second ${action==='edited'?Object.keys(extra.changes).join('+')+' edit':'label'} cannot rewind a push or the review`,async()=>{
 const w=await world();
 try{
  w.gh.items.get(repo)![0]!.body='New description';
  w.push(D,at1);
  if(action==='edited'&&'base' in extra.changes)w.pr.base='release';
  if(action==='labeled')w.gh.items.get(repo)![0]!.labels.push('urgent');
  const edit=w.gh.payload(action,repo,n,extra);
  w.push(E,at1);
  await w.webhook();
  expect(w.head()).toBe(E);
  w.h.db.update('item',{number:n},{checks:'[]'});
  expect((await w.h.webhook('pull_request',edit)).status).toBeLessThan(300);
  const afterEdit=w.head(),start=w.gh.calls.length;
  const checks=w.h.db.get('item',{number:n},{cols:['checks']});
  const event=w.h.hub.store.since(0).filter(e=>e.type==='item.updated').at(-1)?.data;
  const first=await ask(w.h,w.lead,way);
  expect(w.gh.calls.slice(start)).toContain(`GET /repos/${repo}/pulls/${n}`);
  expect(first.refused).toBeNull();
  const again=await ask(w.h,w.lead,'direct');
  expect(again.task).toBe(first.task);
  expect({afterEdit,live:w.pr.head,stored:w.head(),refs:w.tasks().map(t=>t.ref)})
   .toEqual({afterEdit:E,live:E,stored:E,refs:[E]});
  expect(checks).toEqual({checks:'[]'});
  expect(event).toMatchObject({action,head:E,base:w.pr.base??'main'});
  if(action==='labeled')expect(event).toMatchObject({label:'urgent',labels:['urgent']});
  else{
   expect(event?.changes).toEqual(Object.keys(extra.changes));
   if('body' in extra.changes)expect(event?.body).toMatchObject({excerpt:'New description'});
  }
 }finally{await w.h.stop()}
});

test('#365: a real same-second synchronize back to the original SHA still wins',async()=>{
 const w=await world();
 try{
  w.push(E,at1);await w.webhook();
  expect(w.head()).toBe(E);
  w.push(D,at1);await w.webhook();
  expect(w.head()).toBe(D);
  const a=await ask(w.h,w.lead,'direct');
  expect(w.tasks()).toEqual([expect.objectContaining({id:a.task,ref:D,state:'open'})]);
 }finally{await w.h.stop()}
});

for(const at of [at0,at1,undefined])test(`#365: body snapshot at ${at} preserves checks and head time`,async()=>{
 const w=await world();
 try{
  w.push(D,at);
  const edit=w.gh.payload('edited',repo,n,{changes:{body:{from:'Previous'}}});
  w.push(E,at1);await w.webhook();
  w.h.db.update('item',{number:n},{checks:'[]'});
  const read=()=>w.h.db.get('item',{number:n},{cols:['head','head_at','checks']});
  const before=read();
  expect((await w.h.webhook('pull_request',edit)).status).toBeLessThan(300);
  expect(read()).toEqual(before);
 }finally{await w.h.stop()}
});

test('#365: a strictly newer body edit reveals a missed push and checks follow the new head',async()=>{
 const w=await world();
 try{
  w.h.db.update('item',{number:n},{checks:'[]'});
  w.push(E,at2);
  const edit=w.gh.payload('edited',repo,n,{changes:{body:{from:'Previous'}}});
  await w.h.webhook('pull_request',edit);
  const read=()=>w.h.db.get('item',{number:n},{cols:['head','head_at','checks']});
  expect(read()).toEqual({head:E,head_at:Date.parse(at2),checks:null});
  await w.h.webhook('check_suite',{...edit,action:'completed',check_suite:{head_sha:E,conclusion:'success',app:{slug:'ci'},pull_requests:[{number:n}]}});
  expect(read()).toMatchObject({checks:JSON.stringify({sha:E,runs:{ci:'success'}})});
 }finally{await w.h.stop()}
});

for(const way of ways)test(`#365 ${way}: a same-second push after a label leaves the old review stale`,async()=>{
 const w=await world();
 try{
  const old=await w.reviewed();
  w.push(D,at1);
  await w.webhook('labeled');
  w.push(E,at1);
  await w.webhook();
  const a=await ask(w.h,w.lead,way);
  expect(a).toEqual({task:expect.any(Number),refused:null,already:false});
  expect(w.tasks()).toEqual([expect.objectContaining({id:old,ref:D,stale_at:expect.any(Number)}),expect.objectContaining({id:a.task,ref:E,state:'open'})]);
 }finally{await w.h.stop()}
});

for(const action of ['opened','reopened'])for(const way of ways)test(`#365 ${way}: late ${action} in the same second cannot move a review back`,async()=>{
 const w=await world();
 try{
  w.push(D,at1);
  const late=w.gh.payload(action,repo,n);
  w.push(E,at1);
  await w.webhook();
  expect((await w.h.webhook('pull_request',late)).status).toBeLessThan(300);
  expect(w.head()).toBe(E);
  expect((await ask(w.h,w.lead,way)).refused).toBeNull();
  expect(w.tasks().map(t=>t.ref)).toEqual([E]);
 }finally{await w.h.stop()}
});
