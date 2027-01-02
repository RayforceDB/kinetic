import {expect,spyOn,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as context from './context';
import {openDatabase} from './database';
import {goalFlow,type GoalFlow} from './goal-flow';
import {goalLedger} from './goals';
import {privateGraph,type PrivateSlice} from './private-graph';
import {Rdb} from './rdb';
import {store} from './store';

// The goal flow (goal-flow.ts) over the real private reader (private-graph.ts) and the real goal lineage
// (goalLedger(store).lineage): no mock graph, no mock ledger. What it costs, counted at the database (every engine query,
// db.all included) and in report digests, for 1, 50 and 200 linked tasks; and what the flow says of a report completed
// without a run (attempt 0) beside a queued task, of accepted evidence beside a bare attachment, and across a reconnect to
// the same database on disk, with a reader scoped to one repository beside another repository's goal and tasks.

const repo='o/r',other='x/y',by={token:'lead',scope:'lead'};
const sha=(output:string)=>context.reportDigest(output);

function world(db:Rdb=new Rdb()){
 const s=store(db,()=>5000);
 let l=goalLedger(s);
 const item=(number:number,r=repo)=>db.insert('item',{repo:r,number,kind:'issue',title:`#${number}`,state:'open',url:'u',updated_at:1});
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'fix',title:'t',state:'open',created_at:1,...o}).id as number;
 /** Run once and done with a report: attempt 1, with its row. */
 const ran=(o:Record<string,unknown>={})=>{
  const id=task({state:'done',attempts:1,ended_at:20,...o});
  db.insert('attempt',{task:id,n:1,node:'p1',account:1,login:'ann',assigned_at:10,ended_at:20,outcome:'done',input_tokens:1,output_tokens:1,cost_usd:0.5});
  db.update('task',{id},{output:`report ${id}`});
  return id;
 };
 /** Done with a report and no run, as review_complete leaves it: attempts 0, no attempt row. */
 const unrun=(o:Record<string,unknown>={})=>{const id=task({role:'review',state:'done',attempts:0,verdict:'approve',ended_at:20,...o});db.update('task',{id},{output:`review ${id}\nVERDICT: approve`});return id};
 const output=(id:number)=>db.get<{output:string}>('task',{id},{cols:['output']})!.output;
 const attempts=(id:number)=>db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts;
 /** Evidence pinned to the report as it is now, with a verdict. */
 const pinned=(criterion:number,t:number,verdict:string)=>({criterion,task:t,reason:'read',attempt:attempts(t),sha256:sha(output(t)),verdict});
 const create=(key:string,criteria:string[],r=repo)=>l.create({key,repo:r,title:key,criteria,budget:200,next:'go'},by);
 const rev=(key:string)=>l.get(key)!.revision;
 const update=(key:string,a:Record<string,unknown>)=>l.update({key,revision:rev(key),...a},by);
 /** Links in the ledger's steps of 50. */
 const link=(key:string,tasks:number[])=>{for(let i=0;i<tasks.length;i+=50)update(key,{link:tasks.slice(i,i+50)})};
 const reader=(scope:'all'|string[]=[repo])=>privateGraph(s,{scope:scope==='all'?'all':new Set(scope),goals:l.lineage});
 /** The goal as a caller authorizes it, read from the ledger (goal_get's view): outside what the flow itself reads. */
 const goalRef=(key:string)=>{const g=l.get(key)!;return {key,repo:g.repo,tasks:g.tasks,criteria_revision:g.criteria_revision,criteria:g.criteria.length}};
 const flow=(key:string,scope:'all'|string[]=[repo],ref=goalRef(key)):GoalFlow=>goalFlow(s,ref,{graph:reader(scope)});
 return {db,s,l,item,task,ran,unrun,pinned,create,update,link,reader,goalRef,flow};
}
type World=ReturnType<typeof world>;

/** Every call into the database, the outermost only (find calls all calls q), and every engine query underneath. */
function meter(db:Rdb){
 const calls:{how:string,what:string}[]=[];let depth=0,engine=0;
 const hows=['find','get','count','exists','all','one','num','lastKey','q','historyAfter'] as const;
 for(const how of hows){
  const was=(db as any)[how].bind(db);
  (db as any)[how]=(...a:unknown[])=>{
   if(how==='q')engine++;
   if(depth++===0)calls.push({how,what:typeof a[0]==='string'?how==='all'||how==='q'||how==='one'||how==='num'?a[0].replace(/\s+/g,' ').slice(0,48):a[0]:'?'});
   try{return was(...a)}finally{depth--}
  };
 }
 return {calls,engine:()=>engine,restore(){for(const how of hows)delete (db as any)[how]}};
}
const lines=(s:{edges:readonly {from:string,to:string,kind:string}[]})=>s.edges.map(e=>`${e.from} ${e.kind} ${e.to}`).sort();
const links=(f:GoalFlow)=>f.links.map(l=>`${l.from} ${l.kind} ${l.to}`).sort();
const taskOf=(f:GoalFlow,id:number)=>f.tasks.find(t=>t.id===id)!;

/** n linked tasks of three kinds in turn: run and done (attempt 1), done with no run (attempt 0), queued; on items 1..5. */
function fixture(n:number,w:World=world()){
 for(let i=1;i<=5;i++)w.item(i);
 const ids:number[]=[];
 // Queued ones on no item (number 0): a hub has one live task per item and role.
 for(let i=0;i<n;i++){const o={number:1+i%5};ids.push(i%3===0?w.ran(o):i%3===1?w.unrun(o):w.task())}
 w.create('speed',['fast','correct']);
 w.link('speed',ids);
 const zero=ids[1]??ids[0]!;
 w.update('speed',{evidence:[w.pinned(0,ids[0]!,'accepted'),{criterion:1,task:zero,reason:'attached'}]});
 return {w,ids};
}

const measured:Record<number,{calls:number,engine:number,digests:number,by:Record<string,number>}>={};
for(const n of [1,50,200])test(`${n} linked tasks: the flow over the private reader and the lineage, in a bounded number of queries and digests`,()=>{
 const {w,ids}=fixture(n);
 const warm=w.flow('speed'); // The ledger's fold caught up, the release notes parsed: what follows is the flow's own reads.
 const ref=w.goalRef('speed'),m=meter(w.db),hash=spyOn(context,'reportDigest');
 let f:GoalFlow,digests=0;
 try{f=w.flow('speed',[repo],ref)}finally{digests=hash.mock.calls.length;m.restore();hash.mockRestore()}
 expect(f).toEqual(warm);
 expect(f.tasks.map(t=>t.id)).toEqual(ids);
 expect(f.tasks_more).toBe(0);
 // No read of one row at a time for a task: no get at all, whatever n is.
 const by:Record<string,number>={};
 for(const c of m.calls)by[`${c.how} ${c.what}`]=(by[`${c.how} ${c.what}`]??0)+1;
 expect(m.calls.filter(c=>c.how==='get'||c.how==='exists'||c.how==='count')).toEqual([]);
 // The private reader's one db.all: the reports done without a run, among the tasks asked for (selecting ids only).
 expect(m.calls.filter(c=>c.how==='all')).toHaveLength(1);
 // Staleness is checked for the current evidence only: each report hashed once, however many tasks are linked.
 expect(digests).toBe(new Set([ids[0],ids[1]??ids[0]]).size);
 measured[n]={calls:m.calls.length,engine:m.engine(),digests,by};
 // Bounded: the same queries, of the same tables, for 1, 50 and 200 tasks.
 if(n===200){
  console.log('goal flow over the private reader, warm:',JSON.stringify(measured));
  expect(measured[200]!.engine).toBe(measured[50]!.engine);
  expect(measured[200]!.calls).toBe(measured[50]!.calls);
  expect(measured[1]!.engine).toBe(measured[50]!.engine);
  expect(measured[200]!.by).toEqual(measured[1]!.by);
 }
 // What the flow says of each kind, at every n.
 const ran=taskOf(f,ids[0]!);
 expect(ran.attempts).toMatchObject({total:1,list:[{ref:`attempt:${ids[0]}/1`,n:1,outcome:'done'}]});
 expect(links(f)).toContain(`attempt:${ids[0]}/1 evidence criterion:speed/1/0`);
 expect(links(f)).toContain(`task:${ids[0]} part-of goal:speed`);
 expect(ran.source).toMatchObject({ref:`item:o/r#1`,kind:'issue',number:1});
});

test('the private reader asks the lineage once for all linked tasks, and hashes no report of a task that is not evidence',()=>{
 const {w,ids}=fixture(200);
 const asked:unknown[]=[];
 const lineage=w.l.lineage;lineage();
 const counting=privateGraph(w.s,{scope:new Set([repo]),goals:q=>{asked.push(q);return lineage(q)}});
 const hash=spyOn(context,'reportDigest');
 try{
  const s=counting.slice([...ids.map(t=>`task:${t}`),'goal:speed','criterion:speed/1/0','criterion:speed/1/1']);
  // One lineage call by tasks; the goal's key is not asked again, as the tasks' goals hold it.
  expect(asked).toEqual([{tasks:ids}]);
  expect(hash).toHaveBeenCalledTimes(2);
  expect(lines(s).filter(l=>l.endsWith('part-of goal:speed'))).toHaveLength(202);
 }finally{hash.mockRestore()}
});

test('attempt 0 beside queued: the reader draws the report done without a run; the flow keeps its links without inventing a run',()=>{
 const w=world();
 const done=w.unrun(),queued=w.task(),ran=w.ran();
 w.create('speed',['reviewed','fixed']);
 w.link('speed',[done,queued,ran]);
 w.update('speed',{evidence:[w.pinned(0,done,'accepted'),w.pinned(1,ran,'accepted')]});
 expect(w.l.told('speed')).toMatchObject({criteria_met:2,evidence:[{task:done,attempt:0,stale:null},{task:ran,attempt:1,stale:null}]});

 // The private reader: attempt 0 is a closed attempt of its task, with its evidence; the queued task has no attempt.
 const s=w.reader().slice([`task:${done}`,`task:${queued}`,`task:${ran}`,'goal:speed','criterion:speed/1/0','criterion:speed/1/1']);
 expect(lines(s)).toEqual([
  `attempt:${done}/0 evidence criterion:speed/1/0`,`attempt:${done}/0 part-of task:${done}`,
  `attempt:${ran}/1 evidence criterion:speed/1/1`,`attempt:${ran}/1 part-of task:${ran}`,
  'criterion:speed/1/0 part-of goal:speed','criterion:speed/1/1 part-of goal:speed',
  ...[done,queued,ran].map(t=>`task:${t} part-of goal:speed`),
 ].sort());
 expect([s.open.get(`attempt:${done}/0`),s.open.get(`task:${done}`),s.open.get(`task:${queued}`),s.open.has(`attempt:${queued}/0`)]).toEqual([false,false,true,false]);

 const f=w.flow('speed');
 // Queued: pending, no attempt, no wait measured; and nothing of an attempt 0 made up for it.
 expect(taskOf(f,queued)).toMatchObject({state:'open',attempts:{total:0,list:[]},queue:{first_started_at:null,wait_ms:null}});
 expect(links(f).filter(l=>l.startsWith(`attempt:${queued}/`))).toEqual([]);
 // Run: its attempt and its evidence, as the reader gave them.
 expect(links(f)).toEqual(expect.arrayContaining([`attempt:${ran}/1 part-of task:${ran}`,`attempt:${ran}/1 evidence criterion:speed/1/1`]));
 // Done without a run: a review approved, done at attempt 0 ...
 expect(taskOf(f,done)).toMatchObject({state:'done',stage:'review',review:{verdict:'approve',outcome:'approved'}});
 expect(links(f).filter(l=>l.startsWith(`attempt:${done}/`))).toEqual([`attempt:${done}/0 evidence criterion:speed/1/0`,`attempt:${done}/0 part-of task:${done}`]);
 expect(taskOf(f,done).attempts).toMatchObject({total:0,list:[]});
});

test('accepted beside a bare attachment: evidence edges are one kind whatever the verdict; the ledger meets one criterion',()=>{
 const w=world();
 const a=w.ran(),b=w.ran(),c=w.ran();
 w.create('speed',['fast','correct','small']);
 w.link('speed',[a,b,c]);
 w.update('speed',{evidence:[w.pinned(0,a,'accepted'),{criterion:1,task:b,reason:'attached'},w.pinned(2,c,'rejected')]});
 const told=w.l.told('speed');
 expect(told).toMatchObject({criteria_met:1,finishable:false,evidence:[{verdict:'accepted'},{verdict:null},{verdict:'rejected'}]});

 const crit=[0,1,2].map(i=>`criterion:speed/1/${i}`),s=w.reader().slice(crit);
 // The evidence edges say which report a criterion rests on and whether it holds, not the lead's assessment: accepted,
 // unassessed and rejected are each one evidence edge of the same kind (the criterion's open status is separate, below).
 expect(lines(s)).toEqual([`attempt:${a}/1 evidence ${crit[0]}`,`attempt:${b}/1 evidence ${crit[1]}`,`attempt:${c}/1 evidence ${crit[2]}`,...crit.map(c=>`${c} part-of goal:speed`)].sort());
 const f=w.flow('speed');
 expect(links(f).filter(l=>l.includes(' evidence'))).toEqual([`attempt:${a}/1 evidence ${crit[0]}`,`attempt:${b}/1 evidence ${crit[1]}`,`attempt:${c}/1 evidence ${crit[2]}`]);

 // A bare reattachment of the accepted report keeps its verdict in the ledger ...
 const before=links(w.flow('speed'));
 w.update('speed',{evidence:[{criterion:0,task:a,reason:'again'}]});
 expect(w.l.told('speed')).toMatchObject({criteria_met:1,evidence:[{verdict:'accepted',reason:'again'},{},{}]});
 // GAP: ... but the lineage records it as a new attachment, so the one report is drawn both past and current on the same
 // criterion: attempt:A/1 evidence-past and evidence criterion:speed/1/0, in the reader and in the flow's links alike.
 const after=links(w.flow('speed'));
 expect(after).toEqual([...before,`attempt:${a}/1 evidence-past ${crit[0]}`].sort());
 expect(lines(w.reader().slice([crit[0]!])).filter(l=>l.startsWith(`attempt:${a}/1`))).toEqual([`attempt:${a}/1 evidence ${crit[0]}`,`attempt:${a}/1 evidence-past ${crit[0]}`]);
 expect(w.l.lineage({keys:['speed']})[0]!.evidence.filter(e=>e.task===a).map(e=>[e.attempt,e.index,e.current])).toEqual([[1,0,false],[1,0,true]]);
 // Evidence that went stale: the flow's link turns evidence-stale.
 w.db.update('task',{id:b},{output:'rewritten'});
 expect(links(w.flow('speed'))).toContain(`attempt:${b}/1 evidence-stale ${crit[1]}`);
});

// Criterion open semantics (met563): a criterion is closed only while its current evidence holds (not stale) AND the lead
// accepted it, as goal_get counts criteria_met; open otherwise. Its evidence edges are unaffected by that status.
// Fails until met563 lands: private-graph.ts closes a criterion on any current evidence that holds, whatever its verdict.
test('a criterion is open unless its current evidence holds and was accepted; its evidence edges stay as they are',()=>{
 const w=world();
 const acc=w.ran(),bare=w.ran(),rej=w.ran(),part=w.ran(),stale=w.ran(),zero=w.unrun(),cleared=w.ran(),replaced=w.ran(),other=w.ran();
 const keys=['accepted','bare','rejected','partial','stale','zero','cleared','replaced','none'];
 w.create('speed',keys);
 w.link('speed',[acc,bare,rej,part,stale,zero,cleared,replaced,other]);
 w.update('speed',{evidence:[w.pinned(0,acc,'accepted'),{criterion:1,task:bare,reason:'attached'},w.pinned(2,rej,'rejected'),w.pinned(3,part,'partial'),
  w.pinned(4,stale,'accepted'),w.pinned(5,zero,'accepted'),w.pinned(6,cleared,'accepted'),w.pinned(7,replaced,'accepted')]});
 w.db.update('task',{id:stale},{output:'rewritten'});
 w.update('speed',{clear_evidence:[6],evidence:[{criterion:7,task:other,reason:'another report, unassessed'}]});
 const crit=keys.map((_,i)=>`criterion:speed/1/${i}`);
 const edges=()=>lines(w.reader().slice(crit)).filter(l=>/ evidence/.test(l));
 const evidence=[
  `attempt:${acc}/1 evidence ${crit[0]}`,`attempt:${bare}/1 evidence ${crit[1]}`,`attempt:${rej}/1 evidence ${crit[2]}`,`attempt:${part}/1 evidence ${crit[3]}`,
  `attempt:${stale}/1 evidence-stale ${crit[4]}`,`attempt:${zero}/0 evidence ${crit[5]}`,`attempt:${cleared}/1 evidence-past ${crit[6]}`,
  `attempt:${replaced}/1 evidence-past ${crit[7]}`,`attempt:${other}/1 evidence ${crit[7]}`].sort();
 // The ledger: met only where accepted and holding.
 const told=w.l.told('speed');
 expect(told.criteria_met).toBe(2);
 expect(told.evidence.map(e=>!!e&&!e.stale&&e.verdict==='accepted')).toEqual([true,false,false,false,false,true,false,false,false]);
 // The reader: the same, criterion by criterion; asked together or each alone.
 const open=[false,true,true,true,true,false,true,true,true];
 const s=w.reader().slice(crit);
 expect(crit.map(c=>[c,s.open.get(c)])).toEqual(crit.map((c,i)=>[c,open[i]]));
 for(const [i,c] of crit.entries())expect([c,w.reader().slice([c]).open.get(c)]).toEqual([c,open[i]]);
 // Asked by the goal or by a task, the criterion vertices it names carry the same status.
 const byGoal=w.reader().slice(['goal:speed']);
 for(const [i,c] of crit.entries())expect([c,byGoal.open.get(c)]).toEqual([c,open[i]]);
 // Evidence edges are distinct from that status: every kind as before, accepted or not.
 expect(edges()).toEqual(evidence);
 // A bare reattachment of the accepted report keeps it accepted: still closed. Rejected, then reattached bare: still open.
 w.update('speed',{evidence:[{criterion:0,task:acc,reason:'again'},{criterion:2,task:rej,reason:'again'}]});
 {const g=w.l.told('speed');expect([g.criteria_met,g.evidence[0]!.verdict,g.evidence[2]!.verdict]).toEqual([2,'accepted','rejected'])}
 const again=w.reader().slice(crit);
 expect([again.open.get(crit[0]!),again.open.get(crit[2]!)]).toEqual([false,true]);
 // Accepting the bare one closes it; its edge is the same evidence edge (with the earlier, past copy beside it).
 w.update('speed',{evidence:[w.pinned(1,bare,'accepted')]});
 const now=w.reader().slice([crit[1]!]);
 expect(now.open.get(crit[1]!)).toBe(false);
 expect(lines(now).filter(l=>/ evidence/.test(l))).toContain(`attempt:${bare}/1 evidence ${crit[1]}`);
 // An accepted report that goes stale reopens its criterion.
 w.db.update('task',{id:acc},{state:'running'});
 expect(w.reader().slice([crit[0]!]).open.get(crit[0]!)).toBe(true);
});

test('reconnect on disk with a scoped reader: the same flow after reopening, nothing of another repository, and the cost of a cold ledger',()=>{
 const dir=mkdtempSync(join(tmpdir(),'goal-flow-batch-')),at=join(dir,'hub.rdb');
 let db=openDatabase(at);
 try{
  const w=world(db);
  w.item(5);w.item(5,other);
  const mine=[w.ran({number:5}),w.unrun({number:5}),w.task({number:5})],moved=w.ran({number:5}),retired=w.ran({number:5});
  const theirs=w.ran({repo:other,number:5});
  w.create('speed',['fast','reviewed']);
  w.link('speed',[...mine,moved,retired]);
  w.update('speed',{evidence:[w.pinned(0,mine[0]!,'accepted'),w.pinned(1,mine[1]!,'accepted')]});
  // Another repository's goal, whose own task is evidence: what a reader of o/r is not to see.
  w.create('theirs',['x'],other);w.link('theirs',[theirs]);w.update('theirs',{evidence:[w.pinned(0,theirs,'accepted')]});
  // Linked, then out of scope: moved to the other repository, and retired.
  db.update('task',{id:moved},{repo:other});
  w.s.write(emit=>emit('task.opened',String(retired),{content_retired:true}));
  db.checkpoint();

  const scoped=w.flow('speed'),all=w.flow('speed','all');
  // The model keeps to the goal's repository whatever the reader may see: scope all and scope o/r give one flow.
  expect(all).toEqual(scoped);
  expect(scoped.tasks.map(t=>t.id)).toEqual(mine);
  const named=JSON.stringify(scoped);
  for(const ref of [`task:${moved}`,`task:${retired}`,`task:${theirs}`,'goal:theirs','x/y'])expect([ref,named.includes(ref)]).toEqual([ref,false]);
  // The reader scoped to o/r shows nothing of the other goal, even asked for its task; scoped to x/y, nothing of o/r's.
  expect(w.reader().slice([`task:${theirs}`,'goal:theirs','criterion:theirs/1/0']).edges).toEqual([]);
  expect(lines(w.reader([other]).slice([`task:${theirs}`]))).toEqual([`attempt:${theirs}/1 part-of task:${theirs}`,`task:${theirs} part-of goal:theirs`,`task:${theirs} part-of item:x/y#5`].sort());
  expect(w.reader([other]).slice(mine.map(t=>`task:${t}`)).edges).toEqual([]);
  expect(w.reader([]).slice(['goal:speed',...mine.map(t=>`task:${t}`)])).toEqual({edges:[],open:new Map(),held_by:new Map()} as PrivateSlice);

  // Reconnect: close the database and open it again; a new store, ledger and reader over it.
  db.close();db=openDatabase(at);
  const v=world(db);
  // The caller's goal ref from before the reconnect: what is measured is the flow's reads alone, the ledger's fold included.
  const ref={key:'speed',repo,tasks:[...mine,moved,retired],criteria_revision:1,criteria:2};
  const cold=meter(db),hash=spyOn(context,'reportDigest');
  let again:GoalFlow,digests=0;
  try{again=v.flow('speed',[repo],ref)}finally{digests=hash.mock.calls.length;cold.restore();hash.mockRestore()}
  expect(again).toEqual(scoped);
  const warm=meter(db);
  try{expect(v.flow('speed',[repo],ref)).toEqual(scoped)}finally{warm.restore()}
  const extra=cold.calls.filter(c=>!warm.calls.some(x=>x.how===c.how&&x.what===c.what));
  console.log('reconnect: cold engine queries',cold.engine(),'| warm',warm.engine(),'| cold only',JSON.stringify(extra),'| cold digests',digests);
  // Cold, the new ledger reads the goal history once (its fold), and which projects have the setting readiness on is read
  // once (settings.ts keeps it); otherwise the same reads as warm, and the two reports hashed once.
  expect(extra).toEqual([{how:'historyAfter',what:'?'},{how:'find',what:'project_setting'}]);
  expect(cold.engine()).toBe(warm.engine()+2);
  expect(digests).toBe(2);
  // After the reconnect, a bare reattachment keeps the verdict in the ledger; the flow gains only the past copy of the same
  // attempt's evidence (the gap in the bare-attachment test above).
  v.update('speed',{evidence:[{criterion:0,task:mine[0]!,reason:'after the reconnect'}]});
  expect(v.l.told('speed')).toMatchObject({criteria_met:2,evidence:[{verdict:'accepted',reason:'after the reconnect'},{verdict:'accepted'}]});
  const now=v.flow('speed');
  expect({...now,links:[],links_more:0}).toEqual({...scoped,links:[],links_more:0});
  expect(links(now)).toEqual([...links(scoped),`attempt:${mine[0]}/1 evidence-past criterion:speed/1/0`].sort());
 }finally{try{db.close()}catch{/* closed */}rmSync(dir,{recursive:true,force:true})}
});
