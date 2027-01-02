import {GOAL_FLOW_LIMITS,type FlowHoldCondition,type FlowSourceHold,type FlowWait,type FlowWaitRole} from './goal-flow-contract';
import type {GoalGraphSlice} from './goal-flow-model';
import {taskRef,type Ref} from './graph';
import {oneOf,type Rdb} from './rdb';
import {itemOf as roomItem,taskOf as roomTask} from './room-names';

// What the goal's linked tasks wait on (goal-flow-contract.ts, FlowWait): the open questions and time gates the work graph
// says hold them now, each only where it is proven visible to whoever reads the goal's repository, and, of each, only what
// the hub recorded: who a question is addressed to (as roles) and when a time gate opens.
//
// Candidates come from the authorized slice alone (the private reader, private-graph.ts, scoped to the goal's repository):
// a question:N or time:ISO ref in held_by of a traced task. Nothing else is asked of the graph and no task is read again.
// - A time gate is a drawn blocks edge whose outcome (outcomes.ts) is not yet satisfied: one that has elapsed is not in
//   held_by and is absent. It is of no repository: it is as visible as the task it holds, which is in scope. Its time is
//   its own ref; nobody is responsible for it (responsible null).
// - A question is shown only if its row proves it visible (goalWaitAuthority): a question asked in an item's room on the
//   goal's repository (a number above 0) or in the thread (#task/N) of a task in scope, the rooms a maintainer of that
//   repository reads (access.ts, seesItem, seesTask). In any other room (a person's conversation with the lead, the control
//   room, a project room, another repository's, a retired or unlinked task's thread), or with no row, it is left out with
//   no trace: not named, not counted, not hinted at. The private reader's own room check (mayRead) already keeps another
//   repository's rooms out; this one is a second, stricter line.
// - Who is to answer is said only as the row recorded it: its mentions, when every one is a role (lead, operators,
//   maintainers, advisor), with lead added for a question for the lead. A question the lead answers first until a time
//   (lead_until) or that was passed on (passes) has a responsibility that changes hands: null. A mention of a person (a
//   login) is never sent, and then the roles beside it are not either (null): an identifier is not a role.
// Its text, its author, its time and its room are never read. One read of the message table for all the questions, by
// their numbers; none per task. Reads nothing when no question holds a traced task.

/** What the authority proves of a gate the slice names: a question's addressees, or nothing more of a time gate. */
export type WaitFacts={kind:'question',responsible:FlowWaitRole[]|null}|{kind:'time'};
/** Which of these candidate gates the reader may see, and what is recorded of each; a candidate left out is not visible.
 * scoped: the goal's linked tasks in scope (on its repository, not retired). */
export type WaitAuthority=(candidates:readonly Ref[],scoped:ReadonlySet<number>)=>ReadonlyMap<Ref,WaitFacts>;

const questionRe=/^question:(\d{1,15})$/,timeRe=/^time:(\S{1,40})$/;
const ROLES:readonly FlowWaitRole[]=['lead','operators','maintainers','advisor'];

/** The question and time gates that hold these traced tasks now, as the slice says: in held_by, a question only while open. */
export function waitCandidates(slice:GoalGraphSlice,traced:readonly number[]):Ref[]{
 const out=new Set<Ref>();
 for(const id of traced)for(const r of slice.held_by.get(taskRef(id))??[]){
  if(timeRe.test(r)||questionRe.test(r)&&slice.open.get(r)===true)out.add(r);
 }
 return [...out];
}

/** The roles a question row is addressed to, or null where that is not plainly recorded (see the header). */
function responsibleOf(m:{mentions:string,for_lead:number,lead_until:number|null,passes:number|null}):FlowWaitRole[]|null{
 if(m.lead_until!==null||m.passes!==null)return null;
 const named=String(m.mentions??'').trim().split(/\s+/).filter(Boolean);
 if(!named.every(n=>(ROLES as readonly string[]).includes(n)))return null;
 const set=new Set([...named,...m.for_lead?['lead']:[]]);
 const roles=ROLES.filter(r=>set.has(r));
 return roles.length?roles:null;
}

/** The hub's authority for the goal flow's waits on repo: one read of the message rows of the candidate questions. */
export function goalWaitAuthority(db:Rdb,repo:string):WaitAuthority{
 const lower=repo.toLowerCase();
 return (candidates,scoped)=>{
  const out=new Map<Ref,WaitFacts>();
  const seqs:number[]=[];
  for(const r of candidates){
   if(timeRe.test(r))out.set(r,{kind:'time'});
   const q=questionRe.exec(r);if(q)seqs.push(Number(q[1]));
  }
  if(!seqs.length)return out;
  type Row={seq:number,room:string,kind:string,mentions:string,for_lead:number,lead_until:number|null,passes:number|null};
  for(const m of db.find<Row>('message',{seq:oneOf([...new Set(seqs)])},{cols:['seq','room','kind','mentions','for_lead','lead_until','passes']})){
   if(m.kind!=='question')continue;
   const item=roomItem(m.room),task=roomTask(m.room);
   const visible=item?item.repo===lower&&item.number>0:task!==null&&scoped.has(task);
   if(visible)out.set(`question:${m.seq}`,{kind:'question',responsible:responsibleOf(m)});
  }
  return out;
 };
}

/** Without an authority, only the gates the caller named are shown, and nothing more is read of them. */
export function namedGates(named:ReadonlySet<Ref>):WaitAuthority{
 return candidates=>new Map(candidates.filter(r=>named.has(r)).map(r=>[r,timeRe.test(r)?{kind:'time'}:{kind:'question',responsible:null}] as [Ref,WaitFacts]));
}

/** The waits on the traced tasks, of the gates the authority let through: each with the traced tasks it holds (in link
 * order, at most limits.blockers, the rest in holds_more), in the order of the first task each holds, then by ref. At most
 * limits.waits; waits_more counts the visible ones past it, and nothing else. */
export function buildWaits(slice:GoalGraphSlice,traced:readonly number[],facts:ReadonlyMap<Ref,WaitFacts>,
 limits:{waits:number,blockers:number}={waits:GOAL_FLOW_LIMITS.waits,blockers:GOAL_FLOW_LIMITS.blockers}):{waits:FlowWait[],waits_more:number}{
 const holds=new Map<Ref,Ref[]>(),first=new Map<Ref,number>();
 traced.forEach((id,i)=>{
  const t=taskRef(id);
  for(const r of slice.held_by.get(t)??[]){
   if(!facts.has(r))continue;
   const list=holds.get(r)??holds.set(r,[]).get(r)!;
   if(!list.includes(t))list.push(t);
   if(!first.has(r))first.set(r,i);
  }
 });
 const all=[...holds.keys()].sort((a,b)=>first.get(a)!-first.get(b)!||(a<b?-1:a>b?1:0));
 const waits=all.slice(0,limits.waits).map((ref):FlowWait=>{
  const f=facts.get(ref)!,on=holds.get(ref)!,shown=on.slice(0,limits.blockers),holds_more=on.length-shown.length;
  if(f.kind==='question')return {ref,kind:'question',holds:shown,holds_more,next_action:'answer',responsible:f.responsible,until:null};
  const at=Date.parse(timeRe.exec(ref)![1]!);
  return Number.isFinite(at)?{ref,kind:'time',holds:shown,holds_more,next_action:'wait_until',responsible:null,until:at}
   :{ref,kind:'time',holds:shown,holds_more,next_action:null,responsible:null,until:null};
 });
 return {waits,waits_more:all.length-waits.length};
}

// ---- Holds on the traced tasks' source items (gates.ts, prs.ts: pr_hold and its until edges) ----------------------------
//
// A hold is kept under an item's number (pr_hold): on a pull request it stops the merge through Kinetic; on an issue (a
// draft hold) it stops the draft's publication, the hub's automatic rounds on it and the new writer or triage work the hub
// would open on it by itself (planner.ts, stops). It is never a condition for a task that is already open to start: the
// coordinator does not read it. Its conditions are the blocks edges its writer (setUntil, given with the hold's until: a
// task that succeeds, an item that closes or merges, checks that pass, a time) drew into hold:owner/repo#N. The hub
// releases it by itself once every one of them is met (gates.ts, gates), and a person or the lead may release it any time;
// with none, only they do. A condition met while the hold still stands (a time gone by, others not yet met, or the hub
// not yet come round to it) is shown met, the hold still live.
//
// Only what the reader may see: a live hold (its row stands) on the source item of a traced task, asked of the graph with
// that item in the one item batch. Of its conditions, those the private reader let through and that are in the goal's
// scope: a time, the goal repository's items and checks, the goal's linked tasks in scope. Any other is left out with no
// trace, so the conditions shown may not be all of them, and nothing here says how many there are: release says only
// that the hub releases it once every condition is met when at least one is shown, else nothing (null).

const holdRe=/^hold:([^#]+)#(\d{1,9})$/;
/** The hold ref graph.ts names an item's hold by (holdRef). */
export const holdOfItem=(item:Ref):Ref|null=>{const m=/^item:([^#]+)#(\d{1,9})$/.exec(item);return m&&Number(m[2])>0?`hold:${m[1]!.toLowerCase()}#${Number(m[2])}`:null};

/** The live holds on these traced tasks' source items, with their visible conditions. sources: traced task id to its
 * source item ref (in link order); kind: the item's kind as recorded, by number. */
export function buildSourceHolds(slice:GoalGraphSlice,sources:ReadonlyMap<number,Ref>,o:{repo:string,scoped:ReadonlySet<number>,
 kind:(number:number)=>string|null,limits?:{holds:number,blockers:number}}):{holds:FlowSourceHold[],holds_more:number}{
 const L=o.limits??{holds:GOAL_FLOW_LIMITS.holds,blockers:GOAL_FLOW_LIMITS.blockers},lower=o.repo.toLowerCase();
 const visible=(ref:Ref):FlowHoldCondition['kind']|null=>{
  if(timeRe.test(ref))return 'time';
  const t=/^task:(\d{1,12})$/.exec(ref);if(t)return o.scoped.has(Number(t[1]))?'task':null;
  const i=/^(item|checks):([^#]+)#(\d{1,9})$/.exec(ref);
  return i&&i[2]===lower&&Number(i[3])>0?i[1] as 'item'|'checks':null;
 };
 const tasksOf=new Map<Ref,Ref[]>();
 for(const [id,item] of sources){const h=holdOfItem(item);if(h)(tasksOf.get(h)??tasksOf.set(h,[]).get(h)!).push(taskRef(id))}
 const all:FlowSourceHold[]=[];
 for(const [ref,tasks] of tasksOf){
  const m=holdRe.exec(ref)!;
  if(m[1]!==lower||slice.open.get(ref)!==true)continue;
  const pending=new Set(slice.held_by.get(ref)??[]),seen=new Set<Ref>(),conditions:FlowHoldCondition[]=[];
  for(const e of slice.edges){
   if(e.to!==ref||e.kind!=='blocks'||e.derived||seen.has(e.from))continue;
   const kind=visible(e.from);if(!kind)continue;
   seen.add(e.from);
   const at=kind==='time'?Date.parse(timeRe.exec(e.from)![1]!):NaN;
   conditions.push({ref:e.from,kind,met:!pending.has(e.from),until:Number.isFinite(at)?at:null});
  }
  conditions.sort((a,b)=>a.ref<b.ref?-1:a.ref>b.ref?1:0);
  const k=o.kind(Number(m[2])),shown=conditions.slice(0,L.blockers),on=tasks.slice(0,L.blockers);
  all.push({ref,source:`item:${lower}#${Number(m[2])}`,tasks:on,tasks_more:tasks.length-on.length,
   stops:k==='pr'?'merge':k==='issue'?'draft_and_new_work':null,gates_task_start:false,
   conditions:shown,conditions_more:conditions.length-shown.length,release:conditions.length?'hub_when_all_met':null});
 }
 const holds=all.slice(0,L.holds);
 return {holds,holds_more:all.length-holds.length};
}
