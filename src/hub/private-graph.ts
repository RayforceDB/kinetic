import {graph,GraphError,holdRef,noteOf,noteRef,parseRef,taskRef,type Ref} from './graph';
import {goalKey,type GoalHistory,type GoalLineage} from './goals';
import {oneOf} from './rdb';
import type {Store} from './store';

// The work graph with the goals in it, for the goal view: many vertices at once, each link one step away, in both directions
// (design/work-graph.md, The private reader). Internal: no tool or route gives it, and the graph's own refs, edges and answers
// know nothing of goals. The caller says which repositories its reader may see; nothing else appears in what it is given,
// and what the reader may not see looks the same as what is not there. Nothing is kept between calls.
//
// Beside the graph's refs: goal:KEY, criterion:KEY/CRITERIA_REVISION/INDEX (index from 0) and attempt:TASK/N. Edges:
//  task part-of goal, attempt part-of task
//  criterion part-of goal (the current revision's), was-part-of (an earlier one's)
//  criterion continues criterion: the same words in the criteria revision before
//  attempt evidence criterion: its report is recorded for it and holds, whatever its verdict. evidence-stale: recorded, but it
//  no longer holds (as the ledger says); evidence-past: cleared, replaced, or for an earlier criteria revision
// An edge records an attachment, not an assessment: a current criterion is closed only by evidence that is current, not
// stale and accepted by the lead. Unassessed, partial or rejected evidence leaves it open, as does any that went stale.
// A criterion of an earlier revision is closed.
// attempt:TASK/0 is a report completed without a run (review_complete): it has no row of its own, and is there while its
// task is done with that report, or once a goal recorded it. It is closed. A task that waits to be run has none.

export type PrivateSlice={
 edges:readonly {from:Ref,to:Ref,kind:string,derived:boolean}[],
 /** The vertices asked for that there are, every end of an edge, and every holder. */
 open:ReadonlyMap<Ref,boolean>,
 /** For the graph's own vertices asked for: what holds each back that the reader may see. Empty is no word that work may start. */
 held_by:ReadonlyMap<Ref,readonly Ref[]>,
};
/** The most distinct refs one slice takes. */
const REFS_MOST=500;

const goalRef=(key:string):Ref=>`goal:${key}`;
const criterionRef=(key:string,revision:number,index:number):Ref=>`criterion:${key}/${revision}/${index}`;
const attemptRef=(task:number,n:number):Ref=>`attempt:${task}/${n}`;

/** A ref as asked for: its canonical form, and the goal, or the task whose goals, it is to be looked up by. */
type Asked={ref:Ref,goal?:string,task?:number,own?:true};
function parse(text:string):Asked{
 const s=String(text??'').trim();
 const g=/^goal:(.+)$/.exec(s);if(g&&isKey(g[1]!))return {ref:s,goal:g[1]!,own:true};
 const c=/^criterion:([^/]+)\/(\d{1,9})\/(\d{1,4})$/.exec(s);if(c&&isKey(c[1]!))return {ref:criterionRef(c[1]!,Number(c[2]),Number(c[3])),goal:c[1]!,own:true};
 const a=/^attempt:(\d{1,12})\/(\d{1,6})$/.exec(s);if(a)return {ref:attemptRef(Number(a[1]),Number(a[2])),task:Number(a[1]),own:true};
 // An item's hold (gates.ts): seen as its repository is, like the item; what it waits for is its drawn blocks edges.
 const h=/^hold:([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#(\d{1,9})$/.exec(s);if(h&&Number(h[2])>0)return {ref:holdRef(h[1]!,Number(h[2]))};
 const ref=parseRef(s);
 if(!ref)throw new GraphError(`${s.slice(0,80)||'Nothing'} is no ref: an item (owner/repo#12), task:345, plan:7, revision:9/2, note:5, topic:joins, hold:owner/repo#12, goal:KEY, criterion:KEY/REVISION/INDEX or attempt:TASK/N`);
 const t=/^task:(\d+)$/.exec(ref),n=noteOf(ref);
 return t?{ref,task:Number(t[1])}:{ref:n===null?ref:noteRef(n)};
}
function isKey(key:string){try{goalKey(key);return true}catch{return false}}

export function privateGraph(store:Store,{scope,goals}:{
 /** The repositories the reader may see, owner/name in lower case. */
 scope:'all'|ReadonlySet<string>,
 goals:GoalLineage,
}){
 const {db}=store;
 const visible=(repo:string|null)=>scope==='all'||repo!==null&&scope.has(repo);

 /** The goals the refs name or whose tasks they are, that the reader may see: two reads at most. */
 function histories(asked:readonly Asked[]):GoalHistory[]{
  const distinct=<T>(list:(T|undefined)[])=>[...new Set(list.filter(x=>x!==undefined))];
  const tasks=distinct(asked.map(a=>a.task)),linking=tasks.length?goals({tasks}):[];
  const had=new Set(linking.map(h=>h.key)),keys=distinct(asked.map(a=>a.goal)).filter(k=>!had.has(k));
  return [...linking,...keys.length?goals({keys}):[]].filter(h=>visible(h.repo.toLowerCase()));
 }

 /** Of these tasks, those done with a report and no run. Only the ids are selected, never the reports. */
 const unrun=(tasks:readonly number[])=>tasks.length?db.all<{id:number}>('(select {from: $task where: (and (in id @ids) (== state @done) (== attempts 0) (not (nil? output))) id: id})',{ids:tasks,done:'done'}).map(t=>t.id):[];

 return {
  /** The links one step from these refs, whether what they join is open, and what holds back what was asked for. Throws GraphError for a malformed ref or more than 500, before anything is read. */
  slice(refs:readonly string[]):PrivateSlice{
   const asked=new Map<Ref,Asked>();
   for(const r of refs){const a=parse(r);asked.set(a.ref,a)}
   if(asked.size>REFS_MOST)throw new GraphError(`At most ${REFS_MOST} different refs at once, not ${asked.size}`);

   const g=graph(store),all=[...asked.values()],work=g.hop(all.filter(a=>!a.own).map(a=>a.ref),visible);
   const edges=new Map<string,PrivateSlice['edges'][number]>();
   const join=(from:Ref,to:Ref,kind:string,derived=true)=>{const key=`${from}|${to}|${kind}`;if(!edges.has(key))edges.set(key,{from,to,kind,derived})};
   for(const e of work.edges)join(e.from,e.to,e.kind,!!e.derived);

   // What the goals say, and the attempts their evidence names.
   const open=new Map(work.open),known=new Map<Ref,boolean>(),evidence:{from:Ref,to:Ref,kind:string,task:number,attempt:number}[]=[],links:{task:number,goal:Ref}[]=[];
   const about=(a:Ref,b:Ref)=>asked.has(a)||asked.has(b);
   for(const h of histories(all)){
    const goal=goalRef(h.key),met=new Set(h.evidence.filter(e=>e.current&&e.stale===null&&e.verdict==='accepted').map(e=>e.index));
    known.set(goal,h.status!=='done');
    for(const task of h.tasks)if(about(taskRef(task),goal))links.push({task,goal});
    h.revisions.forEach((r,k)=>r.criteria.forEach((c,index)=>{
     const ref=criterionRef(h.key,r.criteria_revision,index),current=r.criteria_revision===h.criteria_revision;
     known.set(ref,current&&!met.has(index));
     if(about(ref,goal))join(ref,goal,current?'part-of':'was-part-of');
     const before=c.previous===null?null:criterionRef(h.key,h.revisions[k-1]!.criteria_revision,c.previous);
     if(before&&about(ref,before))join(ref,before,'continues');
    }));
    for(const e of h.evidence){
     const from=attemptRef(e.task,e.attempt),to=criterionRef(h.key,e.criteria_revision,e.index);
     if(about(from,to)||asked.has(taskRef(e.task)))evidence.push({from,to,kind:!e.current?'evidence-past':e.stale===null?'evidence':'evidence-stale',task:e.task,attempt:e.attempt});
    }
   }

   // Tasks and attempts are seen as their task's repository is.
   const near=[...new Set([...all.flatMap(a=>a.task??[]),...links.map(l=>l.task),...evidence.map(e=>e.task)])];
   const tasks=g.seen(near.map(taskRef),visible);
   for(const l of links)if(tasks.has(taskRef(l.task)))join(taskRef(l.task),l.goal,'part-of');
   const attempt=(task:number,n:number,is:boolean)=>{
    const ref=attemptRef(task,n),of=taskRef(task);
    if(!tasks.has(of))return;
    known.set(ref,is);
    if(about(ref,of))join(ref,of,'part-of');
   };
   // First those with no row: what a goal recorded, and a report completed without a run. Then the rows, which say more.
   for(const e of evidence){attempt(e.task,e.attempt,false);if(tasks.has(taskRef(e.task))&&about(e.from,e.to))join(e.from,e.to,e.kind)}
   for(const t of unrun([...new Set(all.flatMap(a=>a.task??[]))]))attempt(t,0,false);
   const attempts=near.length?db.find<{task:number,n:number,ended_at:number|null}>('attempt',{task:oneOf(near)},{cols:['task','n','ended_at'],order:[['task','asc'],['n','asc']]}):[];
   for(const a of attempts)attempt(a.task,a.n,a.ended_at===null);
   const named=new Set([...asked.keys(),...[...edges.values()].flatMap(e=>[e.from,e.to])]);
   for(const ref of named){const is=known.get(ref)??tasks.get(ref);if(is!==undefined&&!open.has(ref))open.set(ref,is)}
   return {edges:[...edges.values()],open,held_by:work.held_by};
  },
 };
}
