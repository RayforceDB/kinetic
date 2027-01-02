import {expect,test} from 'bun:test';
import type {Who} from './access';
import {reportDigest} from './context';
import {graph} from './graph';
import {goalLedger} from './goals';
import {goalFlow} from './goal-flow';
import {goalService,GoalServiceError,type GoalActor,type GoalViewerAuthority} from './goal-service';
import {privateGraph} from './private-graph';
import {criteriaBinding,linkSummary} from '../../board/src/goal-flow';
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
 // Reworded criteria: a new criteria revision, its criteria the ones named. The evidence cleared with the reworded one is
 // not this revision's: it stays on the earlier criterion it was for, as evidence-past, with how each criterion was.
 const t2=w.task();
 w.update('speed',{criteria:['p50 under 5ms','no result changes'],link:[t2]});
 const c=await w.flow(ann,'speed');
 const relisted=(await w.svc.viewerGoals(ann,{repo})).goals.find(g=>g.key==='speed')!;
 expect(c.goal.criteria_revision).toBe(relisted.criteria_revision);
 expect(c.goal.criteria_revision).toBe(w.ledger.told('speed').criteria_revision);
 expect(c.goal.criteria_revision).toBeGreaterThan(1);
 expect(c.tasks.map(t=>t.id)).toEqual(relisted.tasks);
 expect(c.links).toContainEqual({from:`criterion:speed/${c.goal.criteria_revision}/1`,to:'goal:speed',kind:'part-of',drawn:false});
 const r=c.goal.criteria_revision,past=c.links.filter(l=>l.from.startsWith('criterion:speed/1/')||l.to.startsWith('criterion:speed/1/'));
 expect(past).toEqual(expect.arrayContaining([
  {from:'criterion:speed/1/0',to:'goal:speed',kind:'was-part-of',drawn:false},
  {from:'criterion:speed/1/1',to:'goal:speed',kind:'was-part-of',drawn:false},
  {from:`criterion:speed/${r}/1`,to:'criterion:speed/1/1',kind:'continues',drawn:false},
  {from:`attempt:${t1}/1`,to:'criterion:speed/1/0',kind:'evidence-past',drawn:false}]));
 // Nothing of the earlier revision is current, and the reworded criterion has no evidence of this revision.
 expect(past.filter(l=>l.kind==='evidence'||l.kind==='evidence-stale')).toEqual([]);
 expect(c.links.some(l=>l.to===`criterion:speed/${r}/0`&&l.kind.startsWith('evidence'))).toBe(false);
 expect(c.criteria_past).toEqual({revisions:1,asked:2,more:0});
 expect(c.truncated).toBe(false);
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

/** The goal speed's flow, read as the service builds it but through a batch that records every slice asked. */
function spied(w:World,key='speed'){
 const h=w.ledger.lineage({keys:[key]})[0]!;
 const pg=privateGraph(w.s,{scope:new Set([repo]),goals:g=>!g||g.keys?.includes(key)||g.tasks?.some(t=>h.tasks.includes(t))?[h]:[]});
 const slices:string[][]=[];
 const criteria=h.revisions.find(r=>r.criteria_revision===h.criteria_revision)!.criteria.length;
 const past=h.revisions.filter(r=>r.criteria_revision<h.criteria_revision).map(r=>({criteria_revision:r.criteria_revision,criteria:r.criteria.length}));
 const f=goalFlow(w.s,{key,repo,tasks:h.tasks,criteria_revision:h.criteria_revision,criteria,past},{graph:{slice:refs=>{slices.push([...refs]);return pg.slice(refs)}}});
 return {f,slices};
}

test('reordered criteria: each keeps its history by continues, and evidence follows its words to the new position',async()=>{
 const w=world(),{t1}=speed(w);
 w.update('speed',{criteria:['no result changes','p50 under 10ms']});
 const f=await w.flow(person('ann'),'speed'),r=f.goal.criteria_revision;
 expect(r).toBeGreaterThan(1);
 expect(f.links).toEqual(expect.arrayContaining([
  {from:`criterion:speed/${r}/0`,to:'criterion:speed/1/1',kind:'continues',drawn:false},
  {from:`criterion:speed/${r}/1`,to:'criterion:speed/1/0',kind:'continues',drawn:false},
  {from:'criterion:speed/1/0',to:'goal:speed',kind:'was-part-of',drawn:false},
  // The report on 'p50 under 10ms' (index 0, then 1): past on the earlier revision, current on the new position.
  {from:`attempt:${t1}/1`,to:'criterion:speed/1/0',kind:'evidence-past',drawn:false},
  {from:`attempt:${t1}/1`,to:`criterion:speed/${r}/1`,kind:'evidence',drawn:false}]));
 expect(f.links.some(l=>l.to===`criterion:speed/${r}/0`&&l.kind.startsWith('evidence'))).toBe(false);
 expect(f.criteria_past).toEqual({revisions:1,asked:2,more:0});
});

test('an old attempt zero: a review without a run evidenced an earlier criterion, and is still drawn there',async()=>{
 const w=world();speed(w);
 const reviewed=w.task({role:'review'});
 w.db.update('task',{id:reviewed},{state:'done',output:'review report'});
 w.update('speed',{link:[reviewed],evidence:[{criterion:1,task:reviewed,reason:'reviewed',attempt:0,sha256:reportDigest('review report')}]});
 w.update('speed',{criteria:['p50 under 10ms','no result changes, ever']});
 const f=await w.flow(person('ann'),'speed'),r=f.goal.criteria_revision;
 expect(f.links).toContainEqual({from:`attempt:${reviewed}/0`,to:'criterion:speed/1/1',kind:'evidence-past',drawn:false});
 expect(f.links).toContainEqual({from:`attempt:${reviewed}/0`,to:`task:${reviewed}`,kind:'part-of',drawn:false});
 expect(f.links.some(l=>l.from===`attempt:${reviewed}/0`&&l.to===`criterion:speed/${r}/1`)).toBe(false);
 // Never counted a run.
 expect(f.tasks.find(t=>t.id===reviewed)!.attempts).toMatchObject({total:0,list:[]});
});

test('many criteria revisions: at most 500 refs a slice, newest first, the rest counted and said truncated; batched and scoped',()=>{
 const w=world(),{t1}=speed(w);
 const words=(k:number)=>Array.from({length:20},(_,i)=>`criterion ${i} as of round ${k}`);
 // Evidence on the oldest revision's criterion 0, then 30 rewordings of all 20: 31 revisions, 30 of them earlier.
 for(let k=1;k<=30;k++)w.update('speed',{criteria:words(k)});
 const {f,slices}=spied(w);
 const h=w.ledger.lineage({keys:['speed']})[0]!,r=h.criteria_revision;
 const earlier=h.revisions.filter(x=>x.criteria_revision<r);
 const total=earlier.reduce((n,x)=>n+x.criteria.length,0);
 expect(earlier.length).toBe(30);
 expect(total).toBeGreaterThan(500);
 // Three batch reads at most, each ref once overall, none over 500 refs.
 expect(slices.length).toBeLessThanOrEqual(3);
 for(const x of slices)expect(new Set(x).size).toBeLessThanOrEqual(500);
 const all=slices.flat();
 expect(new Set(all).size).toBe(all.length);
 // The newest earlier revisions are asked first, in index order; the oldest (and the evidence on it) past the bound.
 const newest=[...earlier].sort((a,b)=>b.criteria_revision-a.criteria_revision)[0]!;
 expect(all).toContain(`criterion:speed/${newest.criteria_revision}/0`);
 expect(all).not.toContain('criterion:speed/1/0');
 expect(f.criteria_past).toEqual({revisions:30,asked:500,more:total-500});
 expect(f.truncated).toBe(true);
 expect(f.links.some(l=>l.from===`attempt:${t1}/1`&&l.to==='criterion:speed/1/0')).toBe(false);
 // What was asked is drawn: the newest earlier revision's criteria, continued by none (every criterion was reworded).
 expect(f.links).toContainEqual({from:`criterion:speed/${newest.criteria_revision}/19`,to:'goal:speed',kind:'was-part-of',drawn:false});
 // An earlier criterion not asked is neither named nor counted; past limits.links, history is cut, never the goal now.
 expect(JSON.stringify(f.links)).not.toContain('"criterion:speed/1/');
 const firstPast=f.links.findIndex(l=>l.kind==='was-part-of');
 expect(f.links.slice(firstPast).every(l=>l.kind==='was-part-of')).toBe(true);
 expect(f.links.slice(0,firstPast)).toEqual(expect.arrayContaining([
  {from:`criterion:speed/${r}/19`,to:'goal:speed',kind:'part-of',drawn:false},
  {from:`task:${t1}`,to:'goal:speed',kind:'part-of',drawn:false}]));
 // Newest revision first among them.
 const revs=f.links.slice(firstPast).map(l=>Number(/^criterion:speed\/(\d+)\//.exec(l.from)![1]));
 expect(revs).toEqual([...revs].sort((x,y)=>y-x));
 expect(f.links).toContainEqual({from:`attempt:${t1}/1`,to:`task:${t1}`,kind:'part-of',drawn:false});
 expect(f.links).toHaveLength(500);
 // The 500 earlier criteria asked are each was-part-of the goal (no wording continued): with the current edges before
 // them, the cap leaves out as many historical edges as there are current ones.
 const current=f.links.filter(l=>l.kind!=='was-part-of');
 expect(current.length).toBeGreaterThan(0);
 expect(f.links_more).toBe(current.length);
 // And the service builds the same flow, reading the one lineage once.
 const reads:unknown[]=[];
 const svc=goalService({store:w.s,ledger:{...w.ledger,lineage:q=>{reads.push(q);return w.ledger.lineage(q)}},viewers:w.viewers.authority});
 return svc.goalFlow(person('ann'),{repo,key:'speed'}).then(g=>{
  expect(reads).toEqual([{keys:['speed']}]);
  expect({...g,at:0}).toEqual({...f,at:0});
 });
});

test('historical evidence names nothing retired, foreign or of another goal, and counts only this goal\'s own history',async()=>{
 const build=async(leak:boolean)=>{
  const w=world(),{t1}=speed(w);
  const t2=w.task(),r2=w.finish(t2,'second report');
  w.update('speed',{link:[t2],evidence:[{criterion:1,task:t2,reason:'r',attempt:r2.attempt,sha256:r2.sha256}]});
  if(leak){
   // t2 is retired after its report was recorded.
   w.s.write(emit=>{emit('task.opened',String(t2),{content_retired:true},false)});
   // Another goal on the same repository, with the same task as evidence and a reworded history of its own.
   w.goal('side');
   const o=w.db.get<{attempts:number,output:string}>('task',{id:t1},{cols:['attempts','output']})!;
   w.update('side',{link:[t1],evidence:[{criterion:0,task:t1,reason:'r',attempt:o.attempts,sha256:reportDigest(o.output)}]});
   w.update('side',{criteria:['side a','side b','side c']});
   // A goal on another repository, reworded, its task evidenced on it.
   w.item(9,elsewhere);w.goal('other',elsewhere);
   const foreign=w.task({repo:elsewhere,number:9}),fr=w.finish(foreign,'foreign report');
   w.update('other',{link:[foreign],evidence:[{criterion:0,task:foreign,reason:'r',attempt:fr.attempt,sha256:fr.sha256}]});
   w.update('other',{criteria:['x','y']});
  }
  w.update('speed',{criteria:['p50 under 1ms','no result changes at all']});
  return {w,t1,t2,f:await w.flow(person('ann'),'speed')};
 };
 const clean=await build(false),leaky=await build(true);
 expect(clean.f.links).toContainEqual({from:`attempt:${clean.t2}/1`,to:'criterion:speed/1/1',kind:'evidence-past',drawn:false});
 const text=JSON.stringify(leaky.f);
 for(const x of [`task:${leaky.t2}`,`attempt:${leaky.t2}/`,'criterion:side','goal:side','criterion:other','goal:other',elsewhere])expect(text).not.toContain(x);
 expect(leaky.f.links).toContainEqual({from:`attempt:${leaky.t1}/1`,to:'criterion:speed/1/0',kind:'evidence-past',drawn:false});
 // The counts are the goal's own history's, the same with or without what is out of scope.
 expect(leaky.f.criteria_past).toEqual(clean.f.criteria_past);
 expect(leaky.f.criteria_past).toEqual({revisions:1,asked:2,more:0});
 expect(leaky.f.links_more).toBe(0);
});

test('the board binds the flow a real ledger gives: earlier evidence listed as historical, never under the current words',async()=>{
 const w=world(),{t1}=speed(w),ann=person('ann');
 w.update('speed',{criteria:['p50 under 5ms','no result changes']});
 const f=await w.flow(ann,'speed');
 const card=(await w.svc.viewerGoals(ann,{repo})).goals.find(g=>g.key==='speed')!;
 const b=criteriaBinding(f,card);
 expect(b.bound).toBe(true);
 expect(b.rows.map(x=>({index:x.index,label:x.label,edges:x.edges.length}))).toEqual([
  {index:0,label:'p50 under 5ms',edges:0},{index:1,label:'no result changes',edges:0}]);
 expect(b.earlier).toEqual([{index:0,revision:1,current:false,edges:[{attempt:`attempt:${t1}/1`,task:t1,n:1,state:'past'}]}]);
 // Counted as historical links, apart from the current ones.
 const sum=linkSummary(f);
 expect(sum.find(x=>x.kind==='evidence-past')).toMatchObject({past:true,n:1});
 expect(sum.find(x=>x.kind==='continues')).toMatchObject({past:true});
 expect(sum.find(x=>x.kind==='part-of'&&!x.past)!.n).toBeGreaterThan(0);
});
