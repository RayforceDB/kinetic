import {expect,test} from 'bun:test';
import type {Who} from './access';
import {reportDigest} from './context';
import {graph} from './graph';
import {goalLedger} from './goals';
import {goalService,GoalServiceError,type GoalActor,type GoalViewerAuthority} from './goal-service';
import {Rdb} from './rdb';
import {store} from './store';

// The goal service's flow read (goal-service.ts, goalFlow): one goal a person selects on its repository, authorized as the
// board's private read is, built by goal-flow.ts over the private reader (private-graph.ts) scoped to that repository and
// the shared ledger. Synthetic and headless: a fake viewer authority, changed in place.

const repo='octo/lab',elsewhere='octo/else',by={token:'lead',scope:'lead'};
const lead:GoalActor={kind:'brain',name:'lead-token',scope:'lead'};
const person=(login:string):GoalActor=>({kind:'person',login,account:1});

function fakeViewers(){
 const state={operators:new Set(['boss']),maintainers:{[repo]:['ann'],[elsewhere]:['eve']} as Record<string,string[]>,failing:new Set<string>()};
 const asked:string[]=[];
 const login=(w:Who)=>w.kind==='person'?w.login:'';
 const authority:GoalViewerAuthority={
  operator:w=>state.operators.has(login(w)),
  prepare:async(w,repos=[])=>{for(const r of repos)asked.push(`${login(w)} ${r}`)},
  maintains:(w,r)=>authority.operator(w)||(!state.failing.has(r.toLowerCase())&&(state.maintainers[r.toLowerCase()]??[]).includes(login(w))),
  unsure:(w,r)=>!authority.operator(w)&&state.failing.has(r.toLowerCase()),
 };
 return {authority,state,asked};
}

function world(){
 const db=new Rdb(),clock={t:5000},s=store(db,()=>clock.t),ledger=goalLedger(s),viewers=fakeViewers(),g=graph(s);
 const svc=goalService({store:s,ledger,viewers:viewers.authority,now:()=>clock.t});
 const item=(number:number,r=repo)=>db.insert('item',{repo:r,number,kind:'issue',title:`#${number}`,state:'open',url:'u',updated_at:1});
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:5,ref:'main',role:'fix',title:'t',state:'open',created_at:1,...o}).id as number;
 const finish=(id:number,output:string)=>{
  const n=db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts+1;
  db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:10,ended_at:20,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:n,output});
  return {attempt:n,sha256:reportDigest(output)};
 };
 const rev=(key:string)=>ledger.told(key).revision;
 const goal=(key:string,r=repo,a:Record<string,unknown>={})=>ledger.create({key,repo:r,title:key,criteria:['p50 under 10ms','no result changes'],budget:20,next:'Go',...a},by);
 const update=(key:string,a:Record<string,unknown>)=>ledger.update({key,revision:rev(key),...a},by);
 const flow=(actor:GoalActor,key:unknown,r:unknown=repo)=>svc.goalFlow(actor,{key,repo:r});
 return {db,s,g,ledger,svc,viewers,clock,item,task,finish,goal,update,flow};
}
type World=ReturnType<typeof world>;

async function refusal(p:Promise<unknown>){
 try{await p}catch(e){
  expect(e).toBeInstanceOf(GoalServiceError);
  return {code:(e as GoalServiceError).code,message:(e as Error).message};
 }
 throw new Error('not refused');
}

/** The goal speed on octo/lab: a fix task with a run on item #5, evidenced on criterion 0. */
function speed(w:World){
 w.item(5);
 w.goal('speed');
 const t1=w.task(),r1=w.finish(t1,'report one');
 w.update('speed',{link:[t1],evidence:[{criterion:0,task:t1,reason:'private reason',attempt:r1.attempt,sha256:r1.sha256}]});
 return {t1};
}

test('who reads a flow: people signed in, operators anywhere, maintainers on their repository; arguments checked first',async()=>{
 const w=world();speed(w);
 expect(await refusal(w.flow({kind:'anonymous'},'speed'))).toEqual({code:'unauthenticated',message:'sign in on the board'});
 for(const a of [lead,{kind:'agent'} as GoalActor])expect((await refusal(w.flow(a,'speed'))).code).toBe('forbidden');
 expect((await refusal(w.flow(person('ann'),'speed','not a repo'))).code).toBe('invalid');
 expect((await refusal(w.flow(person('ann'),'speed',null))).code).toBe('invalid');
 for(const key of ['Bad Key','',5,undefined])expect((await refusal(w.flow(person('ann'),key))).code).toBe('invalid');
 // Nothing was asked of the authority for a refused argument.
 expect(w.viewers.asked).toEqual([]);
 for(const who of ['ann','boss']){
  const f=await w.flow(person(who),'speed');
  expect(f.goal).toEqual({key:'speed',repo,ref:'goal:speed',criteria_revision:1});
 }
 // The repository as asked in any case is the goal's.
 expect((await w.flow(person('ann'),'speed','Octo/Lab')).goal.key).toBe('speed');
 expect((await refusal(w.flow(person('eve'),'speed'))).code).toBe('forbidden');
});

test('missing and hidden are one answer: the repository is authorized before the goal is looked at',async()=>{
 const withOther=world(),without=world();
 for(const w of [withOther,without])speed(w);
 withOther.goal('other',elsewhere);
 for(const w of [withOther,without])w.viewers.asked.length=0;
 const answers=async(w:World)=>({
  // A maintainer of octo/lab: a goal on another repository, asked on theirs, is not there, exactly as one that is not.
  wrongRepo:await refusal(w.flow(person('ann'),'other')),
  // Asked on the repository they do not maintain: that repository's refusal, whether the goal is there or not.
  notTheirs:await refusal(w.flow(person('ann'),'other',elsewhere)),
  failing:await (async()=>{w.viewers.state.failing.add(elsewhere);try{return await refusal(w.flow(person('ann'),'other',elsewhere))}finally{w.viewers.state.failing.delete(elsewhere)}})(),
  asked:[...w.viewers.asked],
 });
 const a=await answers(withOther),b=await answers(without);
 expect(a).toEqual(b);
 expect(a.wrongRepo).toEqual({code:'not_found',message:'No goal other on octo/lab'});
 expect(a.notTheirs).toEqual({code:'forbidden',message:'not a maintainer of this repository'});
 expect(a.failing).toEqual({code:'unavailable',message:'GitHub did not answer; try again'});
 // An operator, who may see every repository, is told the goal is on another only by asking there.
 expect(await refusal(withOther.flow(person('boss'),'other'))).toEqual({code:'not_found',message:'No goal other on octo/lab'});
 expect((await withOther.flow(person('boss'),'other',elsewhere)).goal.repo).toBe(elsewhere);
 expect((await withOther.flow(person('eve'),'other',elsewhere)).goal.repo).toBe(elsewhere);
});

test('changed permissions take effect on the next read',async()=>{
 const w=world();speed(w);
 const ann=person('ann');
 expect((await w.flow(ann,'speed')).tasks).toHaveLength(1);
 w.viewers.state.maintainers[repo]=[];
 expect((await refusal(w.flow(ann,'speed'))).code).toBe('forbidden');
 w.viewers.state.operators.add('ann');
 expect((await w.flow(ann,'speed')).tasks).toHaveLength(1);
 w.viewers.state.operators.delete('ann');w.viewers.state.maintainers[repo]=['ann'];w.viewers.state.failing.add(repo);
 expect((await refusal(w.flow(ann,'speed'))).code).toBe('unavailable');
 w.viewers.state.failing.delete(repo);
 expect((await w.flow(ann,'speed')).tasks).toHaveLength(1);
 // The operator, demoted, reads as anyone else: not a maintainer here.
 w.viewers.state.operators.delete('boss');
 expect((await refusal(w.flow(person('boss'),'speed'))).code).toBe('forbidden');
});

test('nothing foreign is named or counted: other repositories, other goals, their tasks and links leave the flow as it was',async()=>{
 const w=world(),{t1}=speed(w);
 const before=await w.flow(person('ann'),'speed');
 // Another repository: its goal, items and tasks, linked to this goal's task and item in the graph.
 w.item(9,elsewhere);
 w.goal('other',elsewhere);
 const foreign=w.task({repo:elsewhere,number:9}),fr=w.finish(foreign,'foreign report');
 w.update('other',{link:[foreign],evidence:[{criterion:0,task:foreign,reason:'r',attempt:fr.attempt,sha256:fr.sha256}]});
 w.g.link({from:`task:${foreign}`,to:`task:${t1}`,kind:'blocks',why:'w',by:'lead'});
 w.g.link({from:`${elsewhere}#9`,to:`${repo}#5`,kind:'blocks',why:'w',by:'lead'});
 // Another goal on the same repository, sharing the task and evidenced by the same report.
 w.goal('side');
 const r1=w.db.get<{attempts:number,output:string}>('task',{id:t1},{cols:['attempts','output']})!;
 w.update('side',{link:[t1],evidence:[{criterion:1,task:t1,reason:'r',attempt:r1.attempts,sha256:reportDigest(r1.output)}]});
 const after=await w.flow(person('ann'),'speed');
 expect(after).toEqual(before);
 const text=JSON.stringify(after);
 for(const x of [elsewhere,'goal:side','criterion:side','goal:other',`task:${foreign}`])expect(text).not.toContain(x);
 expect(after).toMatchObject({tasks_more:0,drafts_more:0,links_more:0,truncated:false});
});

test('consistent across reads: the same answer twice, the ledger\'s goal as the board list has it, changes on the next read',async()=>{
 const w=world(),{t1}=speed(w),ann=person('ann');
 const a=await w.flow(ann,'speed'),b=await w.flow(ann,'speed');
 expect(b).toEqual(a);
 const listed=(await w.svc.viewerGoals(ann,{repo})).goals.find(g=>g.key==='speed')!;
 expect(a.goal.criteria_revision).toBe(listed.criteria_revision);
 expect(a.tasks.map(t=>t.id)).toEqual(listed.tasks);
 expect(a.links).toContainEqual({from:`task:${t1}`,to:'goal:speed',kind:'part-of',drawn:false});
 expect(a.links).toContainEqual({from:`attempt:${t1}/1`,to:'criterion:speed/1/0',kind:'evidence',drawn:false});
 // Reworded criteria: a new criteria revision, its criteria the ones named; the evidence cleared with them is not this revision's.
 const t2=w.task();
 w.update('speed',{criteria:['p50 under 5ms','no result changes'],link:[t2]});
 const c=await w.flow(ann,'speed');
 const relisted=(await w.svc.viewerGoals(ann,{repo})).goals.find(g=>g.key==='speed')!;
 expect(c.goal.criteria_revision).toBe(relisted.criteria_revision);
 expect(c.goal.criteria_revision).toBe(w.ledger.told('speed').criteria_revision);
 expect(c.goal.criteria_revision).toBeGreaterThan(1);
 expect(c.tasks.map(t=>t.id)).toEqual(relisted.tasks);
 expect(c.links).toContainEqual({from:`criterion:speed/${c.goal.criteria_revision}/1`,to:'goal:speed',kind:'part-of',drawn:false});
 expect(c.links.some(l=>l.from.startsWith('criterion:speed/1/')||l.to.startsWith('criterion:speed/1/'))).toBe(false);
});

test('attempt zero: a review completed without a run is named by its ref, evidences its criterion, and is never counted a run',async()=>{
 const w=world();speed(w);
 const reviewed=w.task({role:'review'});
 w.db.update('task',{id:reviewed},{state:'done',output:'review report'});
 w.update('speed',{link:[reviewed],evidence:[{criterion:1,task:reviewed,reason:'reviewed',attempt:0,sha256:reportDigest('review report')}]});
 const f=await w.flow(person('ann'),'speed');
 const t=f.tasks.find(x=>x.id===reviewed)!;
 expect(t.attempts).toMatchObject({total:0,retries:0,list:[]});
 expect(f.links).toContainEqual({from:`attempt:${reviewed}/0`,to:`task:${reviewed}`,kind:'part-of',drawn:false});
 expect(f.links).toContainEqual({from:`attempt:${reviewed}/0`,to:'criterion:speed/1/1',kind:'evidence',drawn:false});
 expect(f.totals.attempts).toBe(1);
 // Another task's attempt 0, or one the graph does not name, is not in scope.
 expect(f.links.some(l=>/^attempt:\d+\/0$/.test(l.from)&&l.from!==`attempt:${reviewed}/0`)).toBe(false);
});

test('a selected goal reads only its own lineage once, even for a shared task',async()=>{
 const w=world(),t=w.task();
 for(const k of ['first','second']){w.goal(k);w.update(k,{link:[t]})}
 const reads:unknown[]=[];
 const svc=goalService({store:w.s,ledger:{...w.ledger,lineage:q=>{reads.push(q);return w.ledger.lineage(q)}},viewers:w.viewers.authority});
 await svc.goalFlow(person('ann'),{repo,key:'first'});
 expect(reads).toEqual([{keys:['first']}]);
});
