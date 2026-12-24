import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {closesIssue} from './scope';
import {neutralSquash,textProblems} from './scope-conflict';
import {fixingPulls} from './fixed-elsewhere';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import type {Later} from './prs';

// A scope that changes after the draft's pull request was opened (#310, HUB.md, A scope that changed): the pull request goes
// on saying Fixes #N, or Partial work on #N. Both directions, by item_give, item_plan, a live writer and a SCOPE: line, on
// every way to a merge; what settles it, and what makes a decision stale. On the fake GitHub.

const octo='octo/project',ray='RayforceDB/rayforce',user={id:42,login:'maintainer'};
type Say='partial'|'fix';
const other=(s:Say):Say=>s==='fix'?'partial':'fix';
const says=(s:Say)=>`\nSCOPE: ${s}`;
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const contexts=(w:World,task:unknown)=>events(w.h,'task.context').filter(e=>e.subject===String(task));
const diff=(n:number)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=${n};\n`;
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
// What runs now ended, and with settled what its timers started too.
const idle=async(h:StartedHub)=>{await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle()};
const settled=async(h:StartedHub)=>{for(let i=0;i<4;i++){await idle(h);await Bun.sleep(5)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settled(h);
 return a;
}
const text={
 fix:{title:'Fix #6: Crash on empty input',body:'Fixes #6.\n\nBy a person.'},
 partial:{title:'Part of #6: Crash on empty input',body:'Work on #6 by a person: it stays open.'},
};

// Issue #6's draft, its first revision approved and published as scope, its pull request open and ready to merge.
// earlier: its first revision said partial, and a round of the hub's own, which said nothing, made the one published.
async function world(scope:Say,o:{repo?:string,earlier?:boolean}={}){
 const repo=o.repo??octo,main=repo===ray?'dev':'main',gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:main,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const sent:Record<string,any>[]=[];
 // before: run once, as a call that starts so reaches GitHub (the nth of them). skew: how far the App's clock is ahead.
 const net={before:null as null|{call:string,run:()=>unknown,nth?:number},down:null as string|null,skew:0};
 // The hub's own status checks (prs.ts, soon): run as timers would, or kept back while parked, until alone lets them go.
 // A timer not yet run when they are parked is parked with them.
 const due=new Set<{run:()=>void,timer?:ReturnType<typeof setTimeout>}>(),parked:(()=>void)[]=[];
 let parking=false;
 const later:Later=(run,ms)=>{
  const t:{run:()=>void,timer?:ReturnType<typeof setTimeout>}={run};
  if(parking)parked.push(()=>{if(due.delete(t))run()});
  else t.timer=setTimeout(()=>{if(due.delete(t))run()},ms);
  due.add(t);
  return {cancel(){due.delete(t);clearTimeout(t.timer)}};
 };
 const park=()=>{parking=true;for(const t of due)if(t.timer!==undefined){clearTimeout(t.timer);t.timer=undefined;parked.push(()=>{if(due.delete(t))t.run()})}};
 const unpark=()=>{parking=false;for(const run of parked.splice(0))run()};
 const fetch=(async(input:string,init:RequestInit={})=>{
  const call=`${init.method??'GET'} ${new URL(input).pathname}`;
  if(net.down&&call.startsWith(net.down))throw Error('connection reset');
  if(net.before&&call.startsWith(net.before.call)&&!(net.before.nth&&--net.before.nth)){const f=net.before.run;net.before=null;await f()}
  if(/^PUT .*\/merge$/.test(call))sent.push(JSON.parse(String(init.body)));
  return gh.fetch(input,init);
 }) as typeof globalThis.fetch;
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch,now:()=>Date.now()+net.skew}),operators:['boss'],catalog:true,rules:true,autopublish:false,prStatus:{delayMs:0,later},publish:{delays:[]},...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead'),op=createToken(h.db,'ops',Date.now(),'operator');
 let c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 let n=1;
 if(o.earlier){
  await finish(h,c,`Half.${says('partial')}`,diff(++n));
  await finish(h,c,'Missing a case.\nRAN: bun test\nVERDICT: changes');
 }
 const task=Number((await finish(h,c,`Done.${scope==='partial'?says('partial'):''}`,diff(++n))).task);
 // This hub keeps that silent round partial (#309, report-scope.test.ts); the pull request is opened as one made before it was.
 if(o.earlier&&scope==='fix'){
  h.db.update('draft_revision',{n:2},{scope:'fix'});
  const e=h.db.find<{seq:number,data:string}>('event',{type:'draft.revised'},{order:'seq',cols:['seq','data']}).at(-1)!;
  h.db.update('event',{seq:e.seq},{data:JSON.stringify({...JSON.parse(e.data),report:null})});
 }
 await finish(h,c,approve);
 expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:o.earlier?2:1});
 const p=gh.pulls[0]!,key=`${repo} kinetic/task-${task}`;
 gh.items.get(repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(key)!,headRef:`kinetic/task-${task}`,base:main,mergeableState:'clean'}});
 const item=gh.items.get(repo)!.find(i=>i.pr)!;
 const green=()=>gh.checkRuns.set(item.pr!.head,[{name:'ci',status:'completed',conclusion:'success'}]);
 const w={gh,h,net,repo,main,task,lead,op,sent,item,pull:p.number,key,green,
  async restart(){await h.stop();w.h=h=await start(h.db);await h.hub.start();await settled(h)},
  async node(){c=await h.connect(h.pairNode({login:'bob',id:8}));await c.request('ready',{agents:1,projects:'all',drafts:true})},
  draft:()=>h.db.get<Record<string,any>>('draft',{})!,
  give:(scope?:Say,x:Record<string,unknown>={})=>h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'One more round.',...scope?{scope}:{},...x}),
  // The writer at work ends with another revision, and its review approves it.
  async write(output='Done.'){
   const a=await finish(h,c,output,diff(++n));
   await finish(h,c,approve);
   return a;
  },
  next:()=>c.next('task.assign'),
  // A writer whose assignment was taken with next ends.
  async done(t:{id:number,attempts:number},output:string,patch:string){await c.request('task.done',{task:String(t.id),attempt:t.attempts,output,patch});await settled(h)},
  finish:(output:string,patch='')=>finish(h,c,output,patch),
  async publish(){
   expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'})).toMatchObject({published:true});
   item.pr!.head=gh.refs.get(key)!;
   await settled(h);
   green();
  },
  async correct(scope?:Say,output?:string){await w.give(scope);const {task}=await w.write(output);await w.publish();return String(task)},
  // A writer that ended, or is at work, withdrawn; and one given scope that is withdrawn before it writes anything.
  async withdraw(id:string){
   if(h.hub.coord.task(Number(id))!.state==='done'){await h.tool(op,'task_reopen',{id});await c.next('task.assign')}
   await h.tool(op,'task_cancel',{id,reason:'Not needed.'});
  },
  async withdrawn(scope:Say){
   await w.give(scope);
   const id=String((await c.next('task.assign')).task);
   await w.withdraw(id);
   return id;
  },
  status:()=>h.hub.prs.check(repo,p.number),
  // before armed for act alone: net.before is one-shot and takes the first call that matches, so a status check of the hub's
  // own reading the same pull request could take it instead (#327). Checks due from now on wait until act has answered, those
  // running end first (until a pass reaches GitHub no more); the hook must have been used, then the parked ones run.
  async alone<T>(before:NonNullable<typeof net.before>,act:()=>Promise<T>){
   park();
   try{
    for(let n=-1;n!==gh.calls.length;){n=gh.calls.length;await idle(h)}
    net.before=before;
    const out=await act();
    expect(net.before).toBeNull();
    return out;
   }finally{
    // Unused, it is not left for the released checks to take.
    net.before=null;
    unpark();
    await idle(h);
   }
  },
  async blocker(){return (await h.tool(lead,'pr_status',{repo,number:p.number})).blockers.find((b:any)=>b.kind==='scope-mismatch')},
  async fresh(){await w.status();return w.blocker()},
  mismatch:async()=>(await h.tool(lead,'draft_status',{repo,number:6})).scope_mismatch,
  merge:(x:Record<string,unknown>={},token=op)=>h.tool(token,'item_merge',{repo,number:p.number,...x}).then((r:any)=>r,(e:Error)=>({error:e.message})),
  settle:(scope:Say,x:Record<string,unknown>={},token=lead)=>h.tool(token,'draft_scope',{repo,number:6,scope,why:'Checked what it does.',...x}).then((r:any)=>r,(e:Error)=>({error:e.message})),
  edit:(s:Say|{title?:string,body?:string})=>Object.assign(item,typeof s==='string'?text[s]:s),
  // Auto-merge on, and every change of the checks that could start it.
  async automerge(){
   await h.tool(op,'project_set',{repo,automerge:'kinetic'});
   for(const conclusion of ['failure','success']){
    gh.checkRuns.set(item.pr!.head,[{name:'ci',status:'completed',conclusion}]);
    await w.status();
    await settled(h);
   }
  },
  // The issue's text of every place a merge can take it from, as it is on GitHub.
  human:()=>JSON.stringify([item.title,item.body,gh.refs.get(key),gh.calls.filter(x=>x.startsWith('PATCH ')&&/\/(pulls|issues)\/\d+$/.test(x))]),
 };
 green();
 await settled(h);
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,scope:Say,f:(w:World)=>Promise<void>,o:Parameters<typeof world>[1]={})=>test(`scope after publication: ${name}`,async()=>{
 const w=await world(scope,o);
 try{await f(w)}finally{await w.h.stop()}
});
// The mismatch stands: said in both statuses, and no way to a merge sends a request.
async function blocked(w:World,reason:string|RegExp=/scope/){
 const b=await w.fresh(),m=await w.mismatch(),said=m?.reason;
 expect(b?.detail).toMatch(reason);
 expect(b.detail).toContain('draft_scope');
 expect(m).toMatchObject({reason:expect.stringMatching(reason),recovery:expect.stringContaining('draft_scope')});
 // Refused for the scope, and not for something else that would stop it too.
 for(const out of [await w.merge(),await w.merge({force:true}),await w.merge({force:true,method:'squash'})])expect(out.error).toContain(`was not merged: ${said}`);
 expect(w.sent).toEqual([]);
}


for(const published of ['fix','partial'] as const){
 const given=other(published),on=(name:string,f:(w:World)=>Promise<void>,o={})=>run(`published ${published}: ${name}`,published,f,o);
 on(`item_give scope ${given} stops every merge, while the writer works, before its revision is published, and after`,async w=>{
  const text=w.human();
  await w.give(given);
  await blocked(w,`its scope is ${given} now (given to task`);
  await w.automerge();
  await w.write();
  await blocked(w);
  // The revision that corrects it goes out all the same.
  await w.publish();
  expect(w.draft()).toMatchObject({published_rev:2});
  await blocked(w);
  await w.automerge();
  await w.restart();
  await blocked(w);
  expect(w.sent).toEqual([]);
  expect(events(w.h,'action.automerge')).toEqual([]);
  expect(JSON.parse(w.human()).slice(0,2)).toEqual(JSON.parse(text).slice(0,2));
 });
 on(`a planned step's scope ${given} counts once the step is given`,async w=>{
  // Waits for the pull request itself: counted sooner, it would stop the merge it waits for.
  await w.h.tool(w.lead,'item_plan',{repo:w.repo,number:6,role:'fix',why:'The rest.',scope:given,after:[`${w.repo}#${w.pull}`]});
  await settled(w.h);
  expect(await w.fresh()).toBeUndefined();
  await w.h.tool(w.lead,'item_plan',{repo:w.repo,number:6,role:'fix',why:'One more round.',scope:given});
  await settled(w.h);
  await w.next();
  await blocked(w);
 });
 on(`a live writer given scope ${given}`,async w=>{
  await w.give();
  await w.next();
  expect(await w.fresh()).toBeUndefined();
  await w.give(given);
  await blocked(w);
 });
 on(`a report's SCOPE: ${given} line`,async w=>{
  await w.correct(undefined,`Done.${says(given)}`);
  await blocked(w,/said by revision 2/);
 });
 on(`a SCOPE: ${given} line of a result that changed nothing`,async w=>{
  await w.give();
  const last=w.h.db.get<{patch:string}>('draft_revision',{n:1})!.patch;
  await w.finish(`Nothing to change.${says(given)}`,last);
  expect(w.h.db.count('draft_revision',{})).toBe(1);
  await blocked(w,/said by task/);
 });
 on('a silent round does not clear it, an explicit scope that agrees does',async w=>{
  await w.give(given);
  // The review asks for changes: the hub gives the next round by itself, which says nothing of the scope.
  await w.finish('Done.',diff(70));
  await w.finish('Missing a case.\nRAN: bun test\nVERDICT: changes');
  await w.write();
  expect(w.h.db.count('draft_revision',{})).toBe(3);
  await w.publish();
  await blocked(w);
  await w.correct(published);
  expect(await w.fresh()).toBeUndefined();
  expect(await w.mismatch()).toBeUndefined();
  expect(await w.merge()).toMatchObject({merged:true});
 });
 // The finding on revision 1: the next writer given the scope the pull request has let the unfinished head be merged at once.
 on(`scope ${published} given to the next writer clears nothing until its revision is on GitHub`,async w=>{
  await w.correct(given);
  await w.give(published);
  const m=await w.mismatch();
  expect(m.reason).toMatch(new RegExp(`its scope is ${given} now .*${published} was given to task \\d+ since, which counts only once`));
  // While it works.
  await blocked(w);
  await w.automerge();
  await w.restart();
  await blocked(w);
  await w.node();
  // Its revision written, and changes asked for; then the round the hub gives by itself, which says nothing.
  await w.finish('Done.',diff(80));
  await blocked(w);
  await w.finish('Missing a case.\nRAN: bun test\nVERDICT: changes');
  await blocked(w);
  await w.automerge();
  await w.write();
  expect(w.draft()).toMatchObject({published_rev:2});
  expect(w.h.db.count('draft_revision',{})).toBe(4);
  // Approved, and not on GitHub.
  await blocked(w);
  await w.automerge();
  await w.restart();
  await blocked(w);
  expect(events(w.h,'action.automerge')).toEqual([]);
  // On GitHub: what the next round built on it says it too.
  await w.publish();
  expect(w.draft()).toMatchObject({published_rev:4});
  expect(await w.blocker()).toBeUndefined();
  expect(await w.mismatch()).toBeUndefined();
  await w.automerge();
  expect(w.sent).toHaveLength(1);
 });
 on(`a writer given scope ${published} and withdrawn clears nothing, draft_scope does`,async w=>{
  await w.correct(given);
  await w.give(published);
  const {task}=await w.next();
  await w.h.tool(w.op,'task_cancel',{id:String(task),reason:'Not needed.'});
  await blocked(w);
  await w.automerge();
  await w.restart();
  await blocked(w);
  await w.node();
  // Nor does a silent round after it.
  await w.correct();
  await blocked(w);
  expect(events(w.h,'action.automerge')).toEqual([]);
  expect(await w.settle(published)).toMatchObject({scope:published,revision:3});
  // Settled, so auto-merge, which is on, takes it.
  expect(await w.fresh()).toBeUndefined();
  await settled(w.h);
  expect(w.sent).toHaveLength(1);
  expect(events(w.h,'action.automerge')).toHaveLength(1);
 });
 on(`scope ${published} delivered, and ${given} said after its revision was written`,async w=>{
  await w.correct(given);
  await w.give(published);
  await w.write();
  await w.correct(given);
  expect(w.draft()).toMatchObject({published_rev:4});
  await blocked(w,`its scope is ${given} now`);
 });
 on(`a result that changed nothing and says SCOPE: ${published} clears nothing`,async w=>{
  await w.correct(given);
  await w.give(published);
  await w.finish(`Nothing to change.${says(published)}`,w.h.db.get<{patch:string}>('draft_revision',{n:2})!.patch);
  expect(w.h.db.count('draft_revision',{})).toBe(2);
  await blocked(w);
 });
 on(`a report's SCOPE: ${published} line counts once it is on GitHub`,async w=>{
  // The other scope was only reported: no later writer carries it (#306).
  await w.correct(undefined,`Done.${says(given)}`);
  await w.give();
  await w.write(`Done.${says(published)}`);
  await blocked(w,/said by revision 3 .*since, which counts only once/);
  await w.publish();
  expect(await w.fresh()).toBeUndefined();
 });
 on(`a report's SCOPE: ${published} line of a writer that carries ${given}`,async w=>{
  await w.correct(given);
  const {task}=await w.give();
  expect(contexts(w,task)).toMatchObject([{scope:given,scope_from:expect.any(String)}]);
  await w.write(`Done.${says(published)}`);
  // A partial said by either wins: carried, it outweighs the report, and reported, the fix that is carried.
  expect(w.h.db.get('draft_revision',{n:3},{cols:['scope']})).toEqual({scope:'part'});
  if(published==='partial'){
   await blocked(w,/said by revision 3 .*since, which counts only once/);
   await w.publish();
   expect(await w.fresh()).toBeUndefined();
   return;
  }
  await blocked(w,'its scope is partial now');
  await w.publish();
  await blocked(w,'its scope is partial now');
  await w.automerge();
  await w.restart();
  await blocked(w,'its scope is partial now');
  expect(events(w.h,'action.automerge')).toEqual([]);
  // The scope given does it, once delivered.
  await w.node();
  await w.give('fix');
  await blocked(w,/fix was given to task \d+ since, which counts only once/);
  await w.write();
  await w.publish();
  expect(await w.mismatch()).toBeUndefined();
  expect(w.sent).toHaveLength(1);
 });
 on(`scope ${given} given to a writer that is withdrawn still has to be settled`,async w=>{
  await w.give(given);
  const {task}=await w.next();
  await w.h.tool(w.op,'task_cancel',{id:String(task),reason:'Not needed.'});
  await blocked(w);
  expect(await w.settle(published)).toMatchObject({scope:published,revision:1});
  expect(await w.fresh()).toBeUndefined();
  expect(await w.merge()).toMatchObject({merged:true});
 });
 on('a scope that changed twice while the same writer works',async w=>{
  await w.give(given);
  await w.next();
  await w.give(published);
  await blocked(w);
  // The next assignment is its reviewer's: the writer at work ends with the scope it was given last.
  const t=w.h.db.get<{id:number,attempts:number}>('task',{role:'fix',state:'assigned'})!;
  await w.done(t,'Done.',diff(90));
  await w.finish(approve);
  await blocked(w);
  await w.publish();
  expect(await w.fresh()).toBeUndefined();
 });
 on('a decision holds for the base it was made on',async w=>{
  await w.correct(given);
  w.edit(given);
  expect(await w.settle(given)).toMatchObject({scope:given,base:'main'});
  expect(events(w.h,'action.draft_scope')).toEqual([expect.objectContaining({base:'main'})]);
  expect(await w.fresh()).toBeUndefined();
  // A branch that is there, so that nothing but the decision's base stops the merge.
  w.gh.refs.set(`${w.repo} release`,w.gh.refs.get(`${w.repo} main`)!);
  w.item.pr!.base='release';
  await blocked(w,/on main, is stale/);
  await w.automerge();
  await w.restart();
  await blocked(w,/on main, is stale/);
  expect(w.sent).toEqual([]);
  expect(events(w.h,'action.automerge')).toEqual([]);
  expect(await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6})).toMatchObject({scope_decision:{base:'main',holds:false}});
  expect(await w.settle(given)).toMatchObject({scope:given,base:'release'});
  if(given==='fix')expect(events(w.h,'room.message').map(m=>m.text).filter(t=>/is a fix at/.test(t))).toEqual([expect.stringContaining('Merging it closes #6.'),expect.stringContaining('is not the default branch main, so merging it leaves #6 open')]);
  // Settled there, so auto-merge, which is on, takes it.
  expect(await w.fresh()).toBeUndefined();
  await settled(w.h);
  expect(w.sent).toHaveLength(1);
 });
 // The finding on revision 2: a writer that goes on with the scope it was given before the decision was not seen, and
 // auto-merge took the pull request while it worked.
 for(const again of [true,false])for(const delivered of [false,true])
  on(`a writer ${delivered?'whose revision is published':'withdrawn'} goes on with scope ${given} after draft_scope${again?', given again':''}`,async w=>{
   await w.give(given);
   let id:string;
   if(delivered){id=String((await w.write()).task);await w.publish()}
   else{id=String((await w.next()).task);await w.h.tool(w.op,'task_cancel',{id,reason:'Not needed.'})}
   await blocked(w);
   expect(await w.settle(published)).toMatchObject({scope:published});
   expect(await w.fresh()).toBeUndefined();
   expect(await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6})).toMatchObject({scope_decision:{holds:true}});
   const grants=events(w.h,'task.context').length;
   await w.h.tool(w.op,'task_reopen',{id});
   if(again)expect(await w.give(given)).toMatchObject({task:id,scope:given});
   // Evidence against the merge, and no grant of its own.
   expect(events(w.h,'task.context')).toHaveLength(grants);
   const why=new RegExp(`its scope is ${given} now \\((?:task ${id} was reopened with it|given to task ${id})\\).*decision at revision ${delivered?2:1}, .* is stale`);
   await blocked(w,why);
   expect(await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6})).toMatchObject({scope_decision:{scope:published,holds:false}});
   await w.automerge();
   await w.restart();
   await blocked(w,why);
   await w.automerge();
   expect(w.sent).toEqual([]);
   expect(events(w.h,'action.automerge')).toEqual([]);
   expect((await w.settle(published)).error).toContain('is writing the next revision');
   // Its next result says nothing, and is no word for the other scope: settled again, auto-merge takes it.
   await w.node();
   // One that started before the draft's latest revision makes no other: its result is kept on its task.
   if(delivered)await w.finish('Done.',diff(60));
   else{await w.write();await w.publish()}
   await blocked(w);
   expect(await w.settle(published)).toMatchObject({scope:published,revision:2});
   await w.automerge();
   expect(w.sent).toHaveLength(1);
  });
 on(`a writer whose report said SCOPE: ${given} goes on after draft_scope`,async w=>{
  await w.give();
  const {task}=await w.write(`Done.${says(given)}`);
  await w.publish();
  expect(await w.settle(published)).toMatchObject({scope:published});
  await w.h.tool(w.op,'task_reopen',{id:String(task)});
  await blocked(w,/was reopened with it.* is stale/);
  // Withdrawn again: settled again.
  await w.h.tool(w.op,'task_cancel',{id:String(task),reason:'Not needed.'});
  await blocked(w);
  expect(await w.settle(published)).toMatchObject({scope:published});
  expect(await w.merge()).toMatchObject({merged:true});
 });
 on(`a SCOPE: ${given} line of a result that changed nothing stays said when its writer goes on`,async w=>{
  await w.give();
  const last=w.h.db.get<{patch:string}>('draft_revision',{n:1})!.patch;
  const {task}=await w.finish(`Nothing to change.${says(given)}`,last);
  await blocked(w,/said by task/);
  await w.h.tool(w.op,'task_reopen',{id:String(task)});
  await blocked(w);
  // Its next result takes the place of the one that said it.
  await w.finish('Nothing to change.',last);
  expect(w.h.db.count('draft_revision',{})).toBe(1);
  await blocked(w);
  await w.restart();
  await w.automerge();
  await blocked(w);
 });
 on(`a writer reopened with scope ${published} is no grant: it stops nothing settled and clears no mismatch`,async w=>{
  const task=await w.withdrawn(published);
  await w.withdrawn(given);
  await w.h.tool(w.op,'task_reopen',{id:task});
  await blocked(w,`its scope is ${given} now`);
  // It is not a scope that waits to be delivered either.
  expect((await w.mismatch()).reason).not.toContain('counts only once');
  // Nor once its revision, made under the scope it was given before the other was, is on GitHub.
  await w.write();
  await w.publish();
  expect(w.draft()).toMatchObject({published_rev:2});
  await blocked(w,`its scope is ${given} now`);
  expect(await w.settle(published)).toMatchObject({scope:published});
  await w.h.tool(w.op,'task_reopen',{id:task});
  expect(await w.fresh()).toBeUndefined();
  expect(await w.mismatch()).toBeUndefined();
 });
 on(`scope ${published} given again to a writer that has it counts once delivered`,async w=>{
  await w.give(published);
  const task=String((await w.next()).task);
  await w.h.tool(w.op,'task_cancel',{id:task,reason:'Not needed.'});
  await w.give(given);
  const other=String((await w.next()).task);
  await w.h.tool(w.op,'task_cancel',{id:other,reason:'Not needed.'});
  await w.h.tool(w.op,'task_reopen',{id:task});
  // Its context given alone says no scope again, though the record of it repeats the one it has.
  await w.give(undefined,{context:[]});
  expect(contexts(w,task).at(-1)).toMatchObject({scope:published,by:expect.anything()});
  expect(events(w.h,'task.scope_given')).toEqual([]);
  expect((await w.mismatch()).reason).not.toContain('counts only once');
  await w.give(published);
  expect(events(w.h,'task.scope_given')).toEqual([{subject:task,scope:published}]);
  await blocked(w,new RegExp(`its scope is ${given} now .*${published} was given to task ${task} since, which counts only once`));
  await w.write();
  await blocked(w);
  await w.publish();
  expect(await w.fresh()).toBeUndefined();
 });
 on('a scope carried from another writer stands against the pull request, and never for it',async w=>{
  const source=await w.correct(published);
  const other=await w.withdrawn(given);
  // Carries the one the pull request has, after the other was said: nobody took that back.
  const {task}=await w.give();
  expect(contexts(w,task)).toMatchObject([{scope:published,scope_from:source}]);
  await blocked(w,`its scope is ${given} now (given to task ${other})`);
  expect((await w.mismatch()).reason).not.toContain('counts only once');
  await w.write();
  await w.publish();
  expect(w.draft()).toMatchObject({published_rev:3});
  await blocked(w,`its scope is ${given} now (given to task ${other})`);
  expect(await w.settle(published)).toMatchObject({scope:published});
  expect(await w.fresh()).toBeUndefined();
  // One that carries the other scope after the decision.
  const against=await w.correct(given);
  expect(await w.settle(published)).toMatchObject({scope:published});
  expect(await w.fresh()).toBeUndefined();
  const next=(await w.give()).task;
  expect(contexts(w,next)).toMatchObject([{scope:given,scope_from:against}]);
  await blocked(w,new RegExp(`\\(carried to task ${next}\\).* is stale`));
  await w.automerge();
  await w.restart();
  await blocked(w,new RegExp(`\\(carried to task ${next}\\).* is stale`));
 });
 for(const own of [false,true])
  on(`a writer that carried ${given}, reopened once that was withdrawn${own?', with a report that said it too':''}`,async w=>{
   const source=await w.correct(given);
   await w.give();
   const carrier=String((await w.write(`Done.${own?says(given):''}`)).task);
   await w.publish();
   await w.withdraw(source);
   expect(await w.settle(published)).toMatchObject({scope:published});
   expect(await w.fresh()).toBeUndefined();
   await w.restart();
   await w.node();
   await w.h.tool(w.op,'task_reopen',{id:carrier});
   // Assigned no scope, and recorded so just before it was reopened.
   expect((await w.next()).scope).toBeUndefined();
   expect(contexts(w,carrier)).toEqual([expect.objectContaining({scope:given,scope_from:source}),{subject:carrier,context:[],selected:false,reopened:true}]);
   expect(events(w.h,'task.reopened').at(-1)).toEqual({subject:carrier,from:'done',...own?{said:given}:{}});
   if(own)await blocked(w,new RegExp(`its scope is ${given} now \\(task ${carrier} was reopened with it\\)`));
   else{
    expect(await w.fresh()).toBeUndefined();
    expect(await w.mismatch()).toBeUndefined();
   }
   // Given to it now, it is its own and counts.
   await w.give(given);
   await blocked(w,`its scope is ${given} now (given to task ${carrier})`);
  });
 on(`a writer that carried ${published}, reopened once ${given} was given to a later one`,async w=>{
  const source=await w.correct(published);
  await w.give();
  const carrier=String((await w.write()).task);
  await w.publish();
  const later=await w.correct(given);
  expect(await w.settle(published)).toMatchObject({scope:published});
  await w.h.tool(w.op,'task_reopen',{id:carrier});
  expect(await w.next()).toMatchObject({task:carrier});
  expect(contexts(w,carrier)).toMatchObject([{scope:published,scope_from:source},{scope:given,scope_from:later,reopened:true}]);
  await blocked(w,new RegExp(`its scope is ${given} now \\(task ${carrier} was reopened with it\\).* is stale`));
  expect(events(w.h,'task.scope_given')).toEqual([]);
 });
 on(`a writer whose report said SCOPE: ${given}, reopened carrying ${published}`,async w=>{
  await w.give();
  const carrier=String((await w.write(`Done.${says(given)}`)).task);
  await w.publish();
  const source=await w.correct(published);
  expect(await w.fresh()).toBeUndefined();
  await w.h.tool(w.op,'task_reopen',{id:carrier});
  expect(await w.next()).toMatchObject({task:carrier});
  expect(contexts(w,carrier).at(-1)).toMatchObject({scope:published,scope_from:source,reopened:true});
  // A partial it said itself stands against the fix it only carries. One it carries makes its work partial, whatever it said.
  if(given==='partial')await blocked(w,`its scope is partial now (task ${carrier} was reopened with it)`);
  else expect(await w.fresh()).toBeUndefined();
 });
 on('a writer reopened while the merge is on its way stops it',async w=>{
  await w.give(given);
  const id=String((await w.next()).task);
  await w.h.tool(w.op,'task_cancel',{id,reason:'Not needed.'});
  expect(await w.settle(published)).toMatchObject({scope:published});
  // A status check of its own on the way as the hook is armed (#327): it is not the merge, and takes no hook of the merge's.
  const check=w.status();
  const out=await w.alone({call:`GET /repos/${w.repo}/commits/${w.item.pr!.head}/check-runs`,run:()=>w.h.tool(w.op,'task_reopen',{id})},()=>w.merge({force:true}));
  await check;
  expect(out.error).toMatch(/was not merged: its scope .*was reopened with it/);
  expect(w.sent).toEqual([]);
 });
 on('a decision does not hold while a push is on its way, and none is made then',async w=>{
  await w.correct(given);
  const pending=(sha:string|null)=>w.h.db.update('draft',{id:w.draft().id},{pending_sha:sha,pending_rev:sha&&2});
  // As draft_scope reads the pull request.
  expect((await w.alone({call:`GET /repos/${w.repo}/pulls/${w.pull}`,run:()=>pending('1'.repeat(40))},()=>w.settle(published))).error).toMatch(/is not settled yet: .*nothing recorded/);
  expect((await w.settle(published)).error).toContain('is not settled yet');
  expect(events(w.h,'draft.scope_settled')).toEqual([]);
  pending(null);
  expect(await w.settle(published)).toMatchObject({scope:published});
  expect(await w.fresh()).toBeUndefined();
  // Everything the decision is bound to is as it was, but for the push.
  pending('2'.repeat(40));
  await blocked(w,/is stale/);
  await w.automerge();
  expect(events(w.h,'action.automerge')).toEqual([]);
  pending(null);
  // And one that begins as the merge is on its way.
  expect((await w.alone({call:`GET /repos/${w.repo}/commits/${w.item.pr!.head}/check-runs`,run:()=>{pending('3'.repeat(40))}},()=>w.merge({force:true}))).error).toMatch(/was not merged: its scope .*is stale/);
  expect(w.sent).toEqual([]);
 });
 on('silent corrections raise nothing and change nothing of a merge',async w=>{
  // As an unchanged pull request: no scope was said by anyone.
  if(published==='partial')w.h.db.update('task',{id:w.task},{output:'Done.'});
  await w.correct();
  expect(await w.fresh()).toBeUndefined();
  expect(await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6})).not.toHaveProperty('scope_mismatch');
  const n=w.gh.calls.length;
  expect(await w.merge()).toMatchObject({merged:true});
  expect(w.sent).toEqual([{merge_method:'squash',sha:w.item.pr!.head}]);
  expect(w.gh.calls.slice(n).filter(c=>c.includes(`/pulls/${w.pull}/commits`))).toEqual([]);
 });
 on('a mismatch from before an upgrade blocks after it',async w=>{
  await w.correct(given);
  // As a hub before revisions kept their scope and message left it.
  w.h.db.update('draft_revision',{},{scope:null,output:null});
  await w.restart();
  await blocked(w);
 });
 on('a report lost under an older hub is unknown, never settled by itself',async w=>{
  if(published==='partial')w.h.db.update('task',{id:w.task},{output:'Done.'});
  const {task}=w.h.db.get<{task:number}>('draft_revision',{n:1})!;
  w.h.db.update('draft_revision',{},{scope:null,output:null});
  w.h.db.insert('attempt',{task,n:9,node:'later',account:7,login:'alice',assigned_at:Date.now(),outcome:'done',entries:0});
  await blocked(w,/lost under an older hub/);
  expect(await w.settle(published)).toMatchObject({scope:published,revision:1});
  expect(await w.fresh()).toBeUndefined();
  // Nor when its writer goes on with it.
  await w.h.tool(w.op,'task_reopen',{id:String(task)});
  await blocked(w,/lost under an older hub/);
 });
 on(`draft_scope ${given}: refused until the text agrees, then recorded once, and stale with a new revision or head`,async w=>{
  expect(await w.settle(given)).toMatchObject({error:expect.stringContaining('does not say')});
  await w.give(given);
  expect(await w.settle(given)).toMatchObject({error:expect.stringContaining('is writing the next revision')});
  await w.write();
  expect(await w.settle(given)).toMatchObject({error:expect.stringContaining('publish it first')});
  await w.publish();
  const refused=await w.settle(given);
  for(const part of given==='partial'?['its title closes #6','its description closes #6']:['its description does not close #6','its title says it is partial work','its description says it is partial work'])expect(refused.error).toContain(part);
  expect(refused.error).toContain('nothing recorded');
  // One of the two edited is not enough.
  w.edit({title:text[given].title});
  expect((await w.settle(given)).error).toContain('its description');
  w.edit(given);
  // Edited, and still nobody's decision.
  await blocked(w);
  expect(await w.settle(given,{head:'0'.repeat(40)})).toMatchObject({error:expect.stringContaining('look at it again')});
  expect(events(w.h,'draft.scope_settled')).toEqual([]);
  const human=w.human();
  const head=w.item.pr!.head;
  expect(await w.settle(given,{number:w.pull,head})).toMatchObject({scope:given,from:published,head,revision:2});
  const data={repo:w.repo,number:6,published,from:published,scope:given,head,revision:2,why:'Checked what it does.',by:{token:'morsel',scope:'lead'},
   evidence:expect.objectContaining({scope:given,by:'given'})};
  for(const type of ['draft.scope_settled','action.draft_scope'])expect(events(w.h,type)).toEqual([expect.objectContaining({subject:`${w.repo}#6`,...data})]);
  expect(w.h.db.get('task',{id:w.task},{cols:['scope']})).toEqual({scope:given==='partial'?'part':'fix'});
  expect(await w.settle(given)).toMatchObject({already:true});
  expect(events(w.h,'draft.scope_settled')).toHaveLength(1);
  expect(await w.fresh()).toBeUndefined();
  expect(await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6})).toMatchObject({scope_decision:{scope:given,holds:true}});
  // Nothing of it was written by the hub.
  expect(w.human()).toBe(human);
  // Another head.
  w.item.pr!.head=w.gh.push(w.repo,`kinetic/task-${w.task}`,{'README.md':'# More\n'});
  w.green();
  await blocked(w,/is stale/);
  expect(await w.settle(given,{},w.op)).toMatchObject({scope:given});
  expect(await w.fresh()).toBeUndefined();
  w.item.pr!.head=head;w.gh.refs.set(w.key,head);
  w.green();
  expect(await w.settle(given)).toMatchObject({scope:given});
  // A silent revision, then its publication, then its own decision.
  await w.give();
  expect(await w.fresh()).toBeUndefined();
  await w.write();
  await blocked(w,/is stale/);
  await w.publish();
  await blocked(w,/is stale/);
  expect(await w.settle(given)).toMatchObject({revision:3});
  expect(await w.fresh()).toBeUndefined();
  // The other scope.
  await w.give(published);
  await blocked(w);
 });
 on('the other scope said, and the pull request kept as it was opened',async w=>{
  await w.correct(given);
  expect(await w.settle(published)).toMatchObject({scope:published,from:published});
  expect(w.h.db.get('task',{id:w.task},{cols:['scope']})).toEqual({scope:published==='fix'?'fix':'part'});
  expect(await w.fresh()).toBeUndefined();
  expect(await w.merge()).toMatchObject({merged:true});
  expect(w.sent).toHaveLength(1);
 });
 on('a scope given while the merge is on its way stops it',async w=>{
  // While the pull request is read, and as the last thing before the request.
  for(const call of [`GET /repos/${w.repo}/pulls/${w.pull}`,`GET /repos/${w.repo}/commits/${w.item.pr!.head}/check-runs`]){
   expect((await w.alone({call,run:()=>w.give(given)},()=>w.merge({force:true}))).error).toMatch(/was not merged: its scope/);
   const live=w.h.db.find<{id:number}>('task',{role:'fix',state:'assigned'});
   for(const t of live)await w.h.tool(w.op,'task_cancel',{id:String(t.id),reason:'Not needed.'});
   // Settled again, so the next one is stopped by the scope given then.
   expect(await w.settle(published)).toMatchObject({scope:published});
   expect(await w.fresh()).toBeUndefined();
  }
  expect(w.sent).toEqual([]);
 });
 on('a scope given as the request waits for its token stops it',async w=>{
  await w.give();
  const {task}=await w.next();
  await settled(w.h);
  let n=0,reads=0;
  // Past what the hub keeps an installation token for: every request fetches its own, the merge request's after the last read.
  w.net.skew=58*60_000;
  // Partial work has its commits read between the two reads of the pull request.
  const out=await w.alone({call:`GET /repos/${w.repo}/pulls/${w.pull}`,nth:published==='partial'?3:2,run:()=>{w.net.before={call:'POST /app/installations/9/access_tokens',run(){
   reads=w.gh.calls.slice(n).filter(c=>c===`GET /repos/${w.repo}/pulls/${w.pull}`).length;
   w.h.hub.coord.setContext(Number(task),undefined,given);
  }}}},()=>{n=w.gh.calls.length;return w.merge({force:true})});
  expect(out.error).toMatch(/was not merged: its scope/);
  expect(reads).toBe(2);
  expect(w.sent).toEqual([]);
 });
 on('an edit of its text while the merge is on its way is read',async w=>{
  await w.correct(given);
  w.edit(given);
  expect(await w.settle(given)).toMatchObject({scope:given});
  expect((await w.alone({call:`GET /repos/${w.repo}/commits/${w.item.pr!.head}/check-runs`,run:()=>{w.edit(published)}},()=>w.merge())).error).toContain(published==='fix'?'its description closes #6':'its description does not close #6');
  expect(w.sent).toEqual([]);
 });
 on('the lead is told once',async w=>{
  await w.correct(given);
  await w.status();
  for(let i=0;i<3;i++){
   await w.h.tool(w.lead,'backlog',{});
   const {actions}=await w.h.tool(w.lead,'lead_actions',{});
   expect(actions.filter((a:any)=>a.number===6)).toEqual([expect.objectContaining({reason:'lead-decides',detail:expect.stringMatching(new RegExp(`draft_scope.*its scope is ${given} now`))})]);
   if(i===1)await w.restart();
  }
  expect(events(w.h,'room.message').filter(m=>m.mentions?.includes('lead')&&m.text.includes('#6: lead-decides'))).toHaveLength(1);
 });
}

// ---- Partial work whose commits still close the issue ----

const trailer=(login:string,id:number)=>`Co-authored-by: ${login} <${id}+${login}@users.noreply.github.com>`;
async function settledPartial(w:World){
 await w.correct('partial');
 w.edit('partial');
 expect(await w.settle('partial')).toMatchObject({scope:'partial',closing_commits:2,merge:'squash'});
}
// A person's commit on the branch: after a decision, so it is settled again.
async function person(w:World,message:string,author:any={login:'carol',type:'User',id:12}){
 const parent=w.item.pr!.head,sha=w.gh.push(w.repo,`kinetic/task-${w.task}`,{'README.md':`# ${message.length}\n`});
 Object.assign(w.gh.commits.get(sha)!,{message,author,parents:[parent]});
 w.item.pr!.head=sha;
 w.green();
}
run('a fix settled as partial is merged as a squash that closes nothing, with every credit, and the next draft goes out','fix',async w=>{
 await w.correct('partial');
 await person(w,`Fixes ${w.repo}#6, closes GH-6\n\nResolves https://github.com/${w.repo}/issues/6\n\nBREAKING CHANGE: pass --all, it fixes #6\nCo-Authored-By: dave <13+dave@users.noreply.github.com>\nCo-authored-by: Erin <erin@example.com>`);
 w.edit('partial');
 expect(await w.settle('partial')).toMatchObject({closing_commits:3,merge:'squash'});
 for(const method of ['merge','rebase'])expect((await w.merge({method,force:true})).error).toContain('Merge it with method squash');
 expect((await w.merge({title:'Fix GH-6'})).error).toContain('leave the closing words out');
 expect((await w.merge({message:`Closes ${w.repo}#6.`})).error).toContain('leave the closing words out');
 expect(w.sent).toEqual([]);
 const message=w.gh.commits.get(w.item.pr!.head)!.message;
 expect(await w.merge()).toMatchObject({merged:true,method:'squash'});
 expect(w.sent).toHaveLength(1);
 const [put]=w.sent;
 expect(put).toMatchObject({merge_method:'squash',sha:w.item.pr!.head,commit_title:`Part of #6: Crash on empty input (#${w.pull})`});
 for(const t of [put.commit_title,put.commit_message]){
  expect(closesIssue(t,w.repo,6)).toBe(false);
  expect(t).not.toMatch(/\b(fix(es|ed)?|close[sd]?|resolve[sd]?):?\s+(\S*#|gh-|https?:)/i);
 }
 expect(put.commit_message.split('\n\n').at(-1).split('\n').sort()).toEqual(['BREAKING CHANGE: pass --all, it f\u200bixes #6',trailer('alice',7),trailer('carol',12),'Co-Authored-By: dave <13+dave@users.noreply.github.com>','Co-authored-by: Erin <erin@example.com>'].sort());
 // The commits stay as they were.
 expect(w.gh.commits.get(w.item.pr!.head)!.message).toBe(message);
 await w.h.webhook('pull_request',w.gh.payload('closed',w.repo,w.pull));
 await settled(w.h);
 expect(w.gh.items.get(w.repo)!.find(i=>i.number===6)!.state??'open').toBe('open');
 await w.give('fix',{trivial:true});
 await w.write();
 const s=await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6});
 expect(s).toMatchObject({state:'open',ready:true,blockers:[]});
 expect(await w.h.tool(w.lead,'draft_publish',{repo:w.repo,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:1});
 expect(w.gh.pulls).toHaveLength(2);
});
run('a fix settled as partial and moved since still counts as fixing the issue','fix',async w=>{
 await settledPartial(w);
 w.h.db.update('item',{number:w.pull},{head:'0'.repeat(40)});
 expect(fixingPulls(w.h.db,w.repo,6,[])).toMatchObject([{task:w.task}]);
});
run('auto-merge takes a settled one, as the same squash','fix',async w=>{
 await settledPartial(w);
 await w.automerge();
 expect(w.sent).toEqual([expect.objectContaining({merge_method:'squash',commit_message:expect.stringContaining(trailer('alice',7))})]);
 expect(closesIssue(w.sent[0]!.commit_message,w.repo,6)).toBe(false);
});
run('a message of the caller gets the credits it lacks','fix',async w=>{
 await settledPartial(w);
 expect(await w.merge({title:'Handle some empty input',message:'The first half.'})).toMatchObject({merged:true});
 expect(w.sent).toEqual([expect.objectContaining({commit_title:`Handle some empty input (#${w.pull})`,commit_message:`The first half.\n\n${trailer('alice',7)}`})]);
});
run('a repository without squash merges, and commits GitHub does not give, are refused with what to do','fix',async w=>{
 await settledPartial(w);
 const row=[...w.gh.installations.values()].flat().find(r=>r.full_name===w.repo)!;
 row.allow={squash:false};
 expect((await w.merge({force:true})).error).toMatch(/only a squash leaves them out, .*does not allow squash merges.*give #6 again/);
 delete row.allow;
 w.net.down=`GET /repos/${w.repo}/pulls/${w.pull}/commits`;
 expect((await w.merge({force:true})).error).toMatch(/whether its commits close #6 could not be read .*give #6 again/);
 w.net.down=null;
 w.item.pr!.commits=251;
 expect((await w.merge({force:true})).error).toContain('more than the 250');
 w.item.pr!.commits=3;
 expect((await w.merge({force:true})).error).toContain('did not list all');
 expect(w.sent).toEqual([]);
 delete w.item.pr!.commits;
 expect(await w.merge()).toMatchObject({merged:true});
});
run('partial work of its own accord, closed by a person\'s commit, is not merged closing the issue','partial',async w=>{
 await person(w,'Fix GH-6');
 expect((await w.merge({method:'rebase'})).error).toContain('Merge it with method squash');
 expect(await w.merge()).toMatchObject({merged:true});
 expect(w.sent).toEqual([expect.objectContaining({commit_message:expect.stringContaining('F\u200bix GH-6')})]);
});
run('Rayforce dev: partial is refused with the way on, and fix is settled','fix',async w=>{
 await w.correct('partial');
 expect((await w.fresh()).detail).toContain('close the pull request and give #6 again');
 w.edit('partial');
 expect((await w.settle('partial')).error).toMatch(/commits? of .* closes? #6, .*close the pull request and give #6 again with item_give scope partial; nothing recorded/);
 expect(events(w.h,'draft.scope_settled')).toEqual([]);
 expect(w.sent).toEqual([]);
},{repo:ray});
run('Rayforce dev: partial work settled as a fix','partial',async w=>{
 await w.correct('fix');
 w.edit({body:w.item.body!.replace(/^.*$/m,'Fixes #6.')});
 expect(await w.settle('fix')).toMatchObject({scope:'fix'});
 // Its next revision is a fix's commit.
 await w.correct();
 await blocked(w,/is stale/);
 expect(await w.settle('fix')).toMatchObject({revision:3});
 expect(await w.merge()).toMatchObject({merged:true});
},{repo:ray});
run('partial said before the pull request opened, and lost in a silent round','fix',async w=>{
 expect(w.item.body).toContain('Fixes #6.');
 await blocked(w,'said by revision 1');
 expect(await w.settle('fix')).toMatchObject({scope:'fix'});
 expect(await w.merge()).toMatchObject({merged:true});
},{earlier:true});
for(const published of ['fix','partial'] as const)run(`published ${published} as its writer said, its text edited since by a person`,published,async w=>{
 // The writer's report said the scope it was opened with; nothing was said after.
 w.h.db.update('task',{id:w.task},{output:`Done.${says(published)}`});
 expect(await w.fresh()).toBeUndefined();
 w.edit(other(published));
 if(published==='fix'){
  // As before: the person means it to leave the issue open.
  expect(await w.fresh()).toBeUndefined();
  expect(await w.merge()).toMatchObject({merged:true});
 }else await blocked(w,/its title closes #6, its description closes #6/);
});
run('Fixes #5, #6 does not prove that #6 is closed: a fix needs a closing word for it','partial',async w=>{
 await w.correct('fix');
 w.edit({title:text.fix.title,body:'Fixes #5, #6'});
 expect((await w.settle('fix')).error).toContain('its description does not close #6');
 expect(events(w.h,'draft.scope_settled')).toEqual([]);
 await blocked(w,/its description does not close #6/);
 w.edit({body:'Fixes #5, fixes #6'});
 expect(await w.settle('fix')).toMatchObject({scope:'fix'});
 // Read again at the merge.
 w.edit({body:'Fixes #5, #6'});
 await blocked(w,/its description does not close #6/);
 w.edit({body:'Fixes #5, fixes #6'});
 expect(await w.merge()).toMatchObject({merged:true});
});
run('Fixes #5, #6 may close #6: partial work is refused with it','fix',async w=>{
 await w.correct('partial');
 for(const body of ['Fixes #5, #6','Fixes #5, fixes #6']){
  w.edit({title:text.partial.title,body});
  expect((await w.settle('partial')).error).toContain('its description closes #6');
  await blocked(w,/its description closes #6/);
 }
 expect(events(w.h,'draft.scope_settled')).toEqual([]);
 w.edit({body:'Fixes #5, part of #6'});
 expect(await w.settle('partial')).toMatchObject({scope:'partial'});
 expect(await w.fresh()).toBeUndefined();
});
run('draft_scope: only the lead and operators, on an open, published draft','fix',async w=>{
 for(const [args,error] of [[{scope:'all'},'partial or fix'],[{why:' '},'why is'],[{head:'abc'},'full head SHA'],[{number:7},'has no published draft']] as const)
  expect((await w.settle('fix',args as any)).error).toContain(error);
 expect(await w.settle('fix')).toMatchObject({already:true});
 w.item.state='closed';
 expect((await w.settle('fix')).error).toContain('is closed');
 w.item.pr!.merged=true;
 expect((await w.settle('fix')).error).toContain('draft_waive');
});

// ---- The parts ----

test('closing references: every form GitHub reads, for that issue only',()=>{
 for(const t of ['Fixes #6','closed: #6.','Resolve octo/project#6','FIX GH-6','fixes https://github.com/Octo/Project/issues/6','Fixes #5, #6','Closes #1 and #6'])expect(closesIssue(t,octo,6)).toBe(true);
 for(const t of ['Part of #6','Fixes #60','Fixes #66','fixes other/project#6','fixes https://github.com/other/project/issues/6','F\u200bixes #6','prefixes #6',null])expect(closesIssue(t,octo,6)).toBe(false);
});
test('the text of a fix closes the issue where GitHub reads it',()=>{
 const p=(body:string,title='Fix #6: x')=>textProblems({repo:octo,number:6},{title,body},'fix');
 expect(p('Fixes #6.')).toEqual([]);
 expect(p('<!-- Fixes #6 -->')).toEqual(['its description does not close #6']);
 expect(p('`Fixes #6`')).toEqual(['its description does not close #6']);
 // Each issue needs a closing word of its own; partial work is held to the wider reading.
 expect(p('Fixes #5, #6')).toEqual(['its description does not close #6']);
 expect(p('Fixes #5, fixes #6')).toEqual([]);
 expect(textProblems({repo:octo,number:6},{title:'x',body:'Fixes #5, #6'},'partial')).toEqual(['its description closes #6']);
 expect(p('Partial work on #6 (tests only): merging it leaves the issue open.\nFixes #6','Tests for #6: x')).toHaveLength(2);
});
test('a migration note of several lines goes to the end of the squash message whole',()=>{
 const commit=(message:string)=>({author:{type:'Bot'},commit:{message}});
 const {message}=neutralSquash([
  commit(`Fix #6: one\n\nWhy.\n\nBREAKING CHANGE: pass --all, it fixes\n  #6: before, it was the default.\n\tScripts need it too.\n${trailer('a',1)}`),
  commit(`Two\n\nBREAKING-CHANGE: the file moved\nto the cache. Move it.\nReviewed-by: Bo <bo@example.com>\n\nMore of it.`),
  // The same note again, and a note that ends the message.
  commit(`Three\n\nBREAKING-CHANGE: the file moved\nto the cache. Move it.\n\nBREAKING CHANGE: last\n one`),
 ],9,{title:'Part of #6'})!;
 // A line that was not indented is, so that it stays part of its trailer.
 expect(message).toBe(`* F\u200bix #6: one\n\nWhy.\n\n* Two\n\nReviewed-by: Bo <bo@example.com>\n\nMore of it.\n\n* Three\n\n`+
  `BREAKING CHANGE: pass --all, it f\u200bixes\n  #6: before, it was the default.\n\tScripts need it too.\n`+
  `BREAKING-CHANGE: the file moved\n to the cache. Move it.\nBREAKING CHANGE: last\n one\n${trailer('a',1)}`);
 expect(closesIssue(message,octo,6)).toBe(false);
});
test('a long squash message keeps every credit, or is refused',()=>{
 const commit=(message:string)=>({author:{type:'Bot'},commit:{message}}),fixes=(n:number,body:string)=>Array.from({length:n},(_,i)=>commit(`Fix #6: part ${i}\n\n${body}\n\n${trailer(`p${i}`,i+1)}`));
 const long=neutralSquash(fixes(60,'x'.repeat(400)),9,{title:'Part of #6'})!;
 expect(long.message.length).toBeLessThanOrEqual(16*1024);
 expect(long.message.match(/^Co-authored-by: /gm)).toHaveLength(60);
 expect(long.message).toContain('* F\u200bix #6: part 59');
 expect(long.message).not.toContain('xxx');
 expect(neutralSquash(fixes(300,''),9,{title:'Part of #6'})).toBeNull();
 expect(neutralSquash(fixes(1,''),9,{title:'t'.repeat(300)})!.title).toMatch(/t \(#9\)$/);
});
