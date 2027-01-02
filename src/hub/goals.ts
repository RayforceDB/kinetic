import {keptEvents} from './kept-events';
import {contentRetired,contentRetiredAmong} from './retire-content';
import {oneOf} from './rdb';
import {reportDigest} from './context';
import {followUpsRoom} from './room-names';
import type {Store} from './store';

// The goal ledger: the lead keeps several named, durable goals at once, each on one project, with the
// criteria that say it is done, a priority, a budget of tasks, the tasks it links, and per criterion the report that shows
// it met. Like the experiment ledger (loops.ts) it is private events, folded here: no table to migrate, nothing public.
// It opens, gives, dispatches and publishes nothing; what a goal's status and next say is for the lead to act on.
//
// goal.created subject goal:KEY, data {key, repo, title, criteria, priority, budget, next, next_actor?, status, revision: 1, by}
//              repo: as the board names a project (/p/OWNER/NAME), and short enough that the project's follow-up room
//              (#lead/follow-ups/owner/name, room-names.ts) is at most 140 characters, as the board opens rooms.
// goal.updated subject goal:KEY, data {key, base, revision, set?, link?, clear?, evidence?, progress, by}
//              base: the revision the change was made on (optimistic: refused unless it is the goal's current one).
//              set: the fields given a new value (title, criteria, priority, budget, next, next_actor, blocker, status), as
//              stored. next_actor: null when it was cleared, as it is whenever next changes and next_actor is not given with it.
//              link: task ids newly linked. clear: criteria (indexes, after set.criteria) whose evidence the lead cleared.
//              evidence: [{criterion, text, task, attempt, sha256, reason, verdict?, finding?}], the report's digest as it
//              was when recorded, never the report. verdict (accepted, partial, rejected) and finding are the lead's
//              assessment of the report against the criterion, there only when given or kept by a bare reattachment of the same report (below) (and given only with the attempt and
//              sha256 the lead read, both the report's now; bare evidence may leave them out): evidence without one (all of it
//              before verdicts were recorded) is unassessed. progress: whether the change was progress (below), for the record: the fold works
//              it out again from the history, and that is what moves progress_at.
//
// Both are private (public 0). On the bus only a lead token may be given them (leadsAlone, loops.ts; bus-server.ts), and
// only when it subscribes to all or to goal: they are not on the lead topic (their family is goal), so the lead's own
// program, subscribed to lead and not to all, is not sent them as they happen. The lead reads goals with goal_get and
// goal_list (mcp.ts), as does the advisor, which changes none and has no event log; the lead's events_since has the
// events. No board, node or operator's token is given them, and no REST or board view reads them.
//
// Progress is not planning. updated_at moves with every change; progress_at only when the goal is given a report it
// never had: a (task, attempt, sha256) recorded as evidence for the first time in the goal's whole history, whatever
// criterion it is for, with any verdict but rejected (a rejected report is attached, not progress; the same report
// accepted or partial later is, once). A report ever rejected in the goal's history is not counted by attaching it again
// unassessed, for any criterion, cleared between or not: only a verdict other than rejected counts it. The same report recorded again, after it was cleared, after its criterion was reworded, or for
// another criterion, is not progress, and neither is anything else the lead changes, but finishing the goal the first
// time: finishing it again after it was reopened is not. Editing the title, criteria, priority, budget, next or blocker,
// linking tasks, clearing evidence, pausing, blocking, resuming and reopening are planning: they leave progress_at.
//
// Evidence goes stale: a report recorded for a criterion holds while its task is done at that attempt with that report,
// not retired. Each read tells, per criterion, whether it holds now (stale: why not, or null); nothing is dropped for
// it, and a goal is finished only on evidence that holds, for every criterion, at the moment it is finished.
//
// Attached is not accepted: evidence records that a report was attached to a criterion; its verdict says whether the lead
// accepted it as meeting the criterion (accepted), as meeting part of it (partial), or not at all (rejected), and finding
// says why in one short line fit for the project's maintainers to read (never the private reason). A criterion is met
// only by evidence accepted and holding now; stale evidence never counts, whatever its verdict. Finishing a goal takes
// that for every criterion; a goal finished before verdicts were recorded stays done, as its history has it. The lead may
// assess a report again, on the same digest (the same task, a new verdict or finding): that is planning, not progress,
// unless the report is counted for the first time (rejected before).
//
// A bare reattachment (no verdict) of the report a criterion already has (the same task, attempt and digest, on that
// criterion's current evidence, carried there by its exact words or not) keeps its verdict and finding: the event records
// them as they stood, so the fold takes them as it takes any other. Only a verdict given replaces them; a cleared
// criterion has nothing to keep, and the report attached to it bare again is unassessed.
//
// criteria_revision: the revision of the goal's last effective criteria change (1 until one), worked out by the fold from
// the history, legacy events included; nothing else moves it (a reorder does, as the indexes change). A criterion is named
// stably by (key, criteria_revision, index).
//
// next_actor says who the next step waits on (lead, advisor, person or worker), for whoever reads the goal: nothing acts
// on it. It goes when next is replaced, unless given again with it.

export class GoalError extends Error{}
export const GOAL_TYPES=['goal.created','goal.updated'];
export const GOAL_STATUSES=['active','blocked','paused','done'] as const;
export type GoalStatus=typeof GOAL_STATUSES[number];
/** The lead's assessment of a report against its criterion. Evidence without one is unassessed (null). */
export const GOAL_VERDICTS=['accepted','partial','rejected'] as const;
export type GoalVerdict=typeof GOAL_VERDICTS[number];
/** Who a goal's next step waits on: informational, nothing dispatches on it. */
export const GOAL_ACTORS=['lead','advisor','person','worker'] as const;
export type GoalActor=typeof GOAL_ACTORS[number];
export const goalLimits=Object.freeze({key:64,title:200,criteria:20,criterion:500,next:1000,blocker:1000,reason:1000,finding:280,budget:200,priority:1000,link:50,list:500});
const KEY=/^[a-z0-9][a-z0-9._-]{0,63}$/,SHA=/^[0-9a-f]{64}$/;
// A project as the board names one (board/src/route.ts, /p/; access.ts): a GitHub owner and repository name.
const REPO=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
/** The longest room name the board opens (board/src/route.ts, /r/). */
const ROOM_MAX=140;

/** The report a criterion rests on: its task, attempt and the sha256 of its report, with the lead's reason (private). stale: why it no longer holds, or null.
 * verdict: the lead's assessment, null when unassessed. finding: one short line on it, written to be shown to the project's maintainers, or null. */
export type GoalEvidence={criterion:string,task:number,attempt:number,sha256:string,reason:string,verdict:GoalVerdict|null,finding:string|null,
 recorded_at:number,revision:number,stale:string|null};
export type Goal={
 key:string,repo:string,title:string,criteria:string[],
 /** The revision at which criteria last changed in effect (1: as created). Criteria are versioned by it: (key, criteria_revision, index). */
 criteria_revision:number,
 priority:number,
 /** The most distinct tasks the goal may link, ever: linking is spending, so a task linked stays counted. */
 budget:number,
 /** The tasks linked, oldest first: every one on the goal's repo. */
 tasks:number[],
 /** Per criterion, in order (the same length as criteria): the report recorded for it, or null. */
 evidence:(GoalEvidence|null)[],
 status:GoalStatus,next:string,
 /** Who next waits on, or null: informational only. */
 next_actor:GoalActor|null,
 blocker:string,
 updated_at:number,progress_at:number,revision:number,
};
/** A goal's private history, as the lineage projection answers it (internal: no tool or view reads it). */
export type GoalHistory={key:string,repo:string,status:GoalStatus,tasks:number[],criteria_revision:number,
 /** Every effective criteria revision, oldest first; previous: the index of the same exact wording in the revision before, or null. */
 revisions:{criteria_revision:number,criteria:{text:string,previous:number|null}[]}[],
 /** One record per attachment per criteria revision it applied to, oldest first. current: the live attachment only; stale: as goal_get has it, for the current only.
  * verdict: the lead's assessment as recorded with that attachment (null: unassessed), the same in every revision it was carried to;
  * a new assessment of the same report is a new attachment. Only accepted, current evidence that is not stale meets its criterion. */
 evidence:{criteria_revision:number,index:number,task:number,attempt:number,sha256:string,verdict:GoalVerdict|null,current:boolean,stale:string|null}[]};
/** Goals' histories: keys (any of them) and tasks (linked to any of them), both when both are given; an empty list matches none. */
export type GoalLineage=(q?:{keys?:readonly string[],tasks?:readonly number[]})=>GoalHistory[];
type By={token:string,scope:string};
type Recorded=Omit<GoalEvidence,'stale'>;
type State={key:string,repo:string,title:string,criteria:string[],criteria_revision:number,priority:number,budget:number,tasks:number[],evidence:(Recorded|null)[],
 status:GoalStatus,next:string,next_actor:GoalActor|null,blocker:string,created_at:number,updated_at:number,progress_at:number,revision:number,last:Row|null,
 /** Every report the goal was ever given as evidence (pointerKey), and whether it was ever finished: what progress counts once.
  * rejected: every report ever recorded rejected on it, which attaching again unassessed does not count. */
 counted:Set<string>,rejected:Set<string>,finished:boolean};
type Row={seq:number,ts:number,type:string,subject:string,data:any};
type TaskRow={id:number,repo:string,state:string,attempts:number,output:string|null};

const text=(v:unknown,name:string,max:number,empty=false)=>{
 if(typeof v!=='string'||v.length>max||(!empty&&!v.trim()))throw new GoalError(`${name} is ${empty?0:1} to ${max} characters`);
 return v.trim();
};
const whole=(v:unknown,name:string,min:number,max:number)=>{
 const n=typeof v==='string'&&/^-?\d{1,15}$/.test(v)?Number(v):v;
 if(!Number.isSafeInteger(n)||(n as number)<min||(n as number)>max)throw new GoalError(`${name} is a whole number from ${min} to ${max}`);
 return n as number;
};
export function goalKey(v:unknown):string{
 if(typeof v!=='string'||!KEY.test(v))throw new GoalError('key is 1 to 64 of a-z, 0-9, ".", "_" and "-", starting with a letter or a digit');
 return v;
}
function criteriaArg(v:unknown):string[]{
 if(!Array.isArray(v)||!v.length||v.length>goalLimits.criteria)throw new GoalError(`criteria are 1 to ${goalLimits.criteria} sentences, each what shows the goal met`);
 const out=v.map((c,i)=>text(c,`criteria[${i}]`,goalLimits.criterion));
 if(new Set(out).size!==out.length)throw new GoalError('criteria are each different');
 return out;
}
const taskArg=(v:unknown,name:string)=>whole(v,name,1,Number.MAX_SAFE_INTEGER);
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
/** A report, as progress counts it: the same task, attempt and digest are one report, whatever criterion it is for. */
const pointerKey=(e:{task:number,attempt:number,sha256:string})=>`${e.task}/${e.attempt}/${e.sha256}`;
type Pointer={task:number,attempt:number,sha256:string,verdict?:string|null};
/** Whether a recorded report counts towards progress: any verdict but rejected (unassessed included, as all evidence was once). */
const counts=(e:Pointer)=>e.verdict!=='rejected';
type Counting={counted:ReadonlySet<string>,rejected:ReadonlySet<string>,finished:boolean};
/** Whether a recorded report is counted on a goal in state s: it counts, and is not unassessed after being rejected there. */
const countsOn=(s:Counting,e:Pointer)=>counts(e)&&!(e.verdict==null&&s.rejected.has(pointerKey(e)));
/** Pure: whether a change is progress on a goal in state s: a report it never had (not rejected), or its first finish. */
function isProgress(s:Counting,evidence:readonly Pointer[],status:unknown){
 return evidence.some(e=>countsOn(s,e)&&!s.counted.has(pointerKey(e)))||(status==='done'&&!s.finished);
}
function actorArg(v:unknown):GoalActor|null{
 if(v===null||v==='')return null;
 if(!GOAL_ACTORS.includes(v as GoalActor))throw new GoalError(`next_actor is ${GOAL_ACTORS.join(', ')}, or null (or "") for none`);
 return v as GoalActor;
}
/** A finding: one line, no control characters, at most goalLimits.finding: it is meant to be shown to the project's maintainers. */
function findingArg(v:unknown,name:string):string{
 if(typeof v!=="string"||!v.trim()||v.length>2*goalLimits.finding||[...v].length>goalLimits.finding)throw new GoalError(`${name} is 1 to ${goalLimits.finding} characters`);
 const t=v;
 if(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(t))throw new GoalError(`${name} is one line, no control characters`);
 return t.trim();
}
function repoArg(v:unknown):string{
 if(typeof v!=='string'||!REPO.test(v))throw new GoalError('repo is owner/name, the goal\'s project as GitHub and the board name it: an owner of 1 to 39 letters, digits and "-", a name of 1 to 100 letters, digits, ".", "_" and "-"');
 const room=followUpsRoom(v);
 if(room.length>ROOM_MAX)throw new GoalError(`repo ${v} is too long for a goal: its follow-up room, ${room}, would be ${room.length} characters, and the board opens rooms of at most ${ROOM_MAX}`);
 return v;
}

function fresh(row:Row):State{
 const d=row.data;
 return {key:d.key,repo:d.repo,title:d.title,criteria:[...d.criteria],criteria_revision:1,priority:d.priority,budget:d.budget,tasks:[],evidence:d.criteria.map(()=>null),
  status:d.status??'active',next:d.next??'',next_actor:d.next_actor??null,blocker:d.blocker??'',created_at:row.ts,updated_at:row.ts,progress_at:row.ts,revision:d.revision??1,last:row,
  counted:new Set(),rejected:new Set(),finished:false};
}
/** The fields set takes as they are (criteria aside, which carry their evidence). */
const FIELDS=['title','priority','budget','next','next_actor','blocker','status'] as const;
/** One goal.updated on a goal's state: what it set, then its links, cleared criteria and evidence, in that order. Mutates s. */
function apply(s:State,row:Row){
 const d=row.data,set=d.set??{};
 // Worked out from the goal's history, not taken from the event: a report counts once, ever.
 const progress=isProgress(s,d.evidence??[],set.status);
 // Worked out from the words, not the event's shape: a set.criteria equal to what stood (in order) is no change.
 if(set.criteria&&!same(set.criteria,s.criteria))s.criteria_revision=d.revision;
 if(set.criteria){
  // Evidence follows its criterion's words: one reworded or new has none.
  const was=new Map(s.criteria.map((c,i)=>[c,s.evidence[i]??null]));
  s.criteria=[...set.criteria];
  s.evidence=s.criteria.map(c=>was.get(c)??null);
 }
 for(const f of FIELDS)if(set[f]!==undefined)(s as any)[f]=set[f];
 for(const t of d.link??[])if(!s.tasks.includes(t))s.tasks.push(t);
 for(const i of d.clear??[])if(i<s.evidence.length)s.evidence[i]=null;
 for(const e of d.evidence??[])if(e.criterion<s.evidence.length)
  s.evidence[e.criterion]={criterion:e.text,task:e.task,attempt:e.attempt,sha256:e.sha256,reason:e.reason,verdict:e.verdict??null,finding:e.finding??null,
   recorded_at:row.ts,revision:d.revision};
 // Counted as isProgress counted them, before this event's own rejections are taken.
 for(const e of d.evidence??[])if(countsOn(s,e))s.counted.add(pointerKey(e));
 for(const e of d.evidence??[])if(e.verdict==='rejected')s.rejected.add(pointerKey(e));
 if(set.status==='done')s.finished=true;
 s.revision=d.revision;s.updated_at=row.ts;s.last=row;
 if(progress)s.progress_at=row.ts;
}
const copy=(s:State):State=>({...s,criteria:[...s.criteria],tasks:[...s.tasks],evidence:s.evidence.map(e=>e&&{...e}),counted:new Set(s.counted),rejected:new Set(s.rejected)});

// Goal events emitted in a transaction still open. On a hub's database on disk the history takes an event only when its
// transaction commits (rdb.ts, putRows), so what is kept does not hold them yet, and a second change in the same
// transaction (one outer write) must still read the first. Each is kept with the token of the outer transaction it was
// written in (Rdb.transaction) and read only while that one runs: once it ended, it was committed (and the history has
// it) or undone (and it never happened), whatever keys later events are given. One listener per store, however many
// ledgers are made on it.
type OpenRow=Row&{tx:object};
const openByStore=new WeakMap<Store,{current():readonly OpenRow[]}>();
function openGoalEvents(store:Store){
 const had=openByStore.get(store);
 if(had)return had;
 let rows:OpenRow[]=[];
 // Only the rows of the transaction running now; the others are let go.
 const current=()=>{
  const tx=store.db.transaction;
  if(rows.length&&rows.some(r=>r.tx!==tx))rows=tx?rows.filter(r=>r.tx===tx):[];
  return rows;
 };
 store.within(e=>{
  const tx=store.db.transaction;
  current();
  if(tx&&GOAL_TYPES.includes(e.type))rows.push({seq:e.seq,ts:e.ts,type:e.type,subject:e.subject,data:e.data,tx});
 });
 const open={current};
 openByStore.set(store,open);
 return open;
}

/** Ordered for the lead: what needs it first (active, blocked, paused, then done), then the highest priority, then the key. */
const ORDER:Record<GoalStatus,number>={active:0,blocked:1,paused:2,done:3};

const goalOrder=(x:State,y:State)=>ORDER[x.status]-ORDER[y.status]||y.priority-x.priority||(x.key<y.key?-1:x.key>y.key?1:0);
export function goalLedger(store:Store){
 const {db}=store;
 // The goal events, parsed once and kept in memory, read on from the last one (kept-events.ts). Shared: never changed.
 const all=()=>keptEvents<Row>(db,'goal.ledger',GOAL_TYPES,r=>({seq:r.seq,ts:r.ts,type:r.type,subject:r.subject,data:JSON.parse(r.data)}));
 // Folded incrementally: the kept list only grows (by append) until a rewrite or an undone transaction replaces it, and
 // then the fold starts over. Folded states are the ledger's own; what it hands out is built from them anew.
 let seen:readonly Row[]|undefined,folded=0;
 const goals=new Map<string,State>();
 // The committed rows by goal key, kept with the fold: what lineage replays, without reading other goals' histories.
 const byKey=new Map<string,Row[]>();
 function committed():ReadonlyMap<string,State>{
  const rows=all().all;
  if(rows!==seen){seen=rows;folded=0;goals.clear();byKey.clear()}
  while(folded<rows.length){
   const r=rows[folded++]!,key=r.subject.slice('goal:'.length);
   let list=byKey.get(key);
   if(!list)byKey.set(key,list=[]);
   list.push(r);
   foldRow(goals,r,false);
  }
  return goals;
 }
 // Folds a row into a map of states; cow: copy a state before changing it (the committed fold is not changed for a row
 // of a transaction still open).
 function foldRow(into:Map<string,State>,r:Row,cow:boolean){
  const key=r.subject.slice('goal:'.length);
  if(r.type==='goal.created'){if(!into.has(key))into.set(key,fresh(r));return}
  const s=into.get(key);
  if(!s||r.data.revision!==s.revision+1)return;
  const to=cow?copy(s):s;
  apply(to,r);
  into.set(key,to);
 }
 const open=openGoalEvents(store);
 /** What is committed, and the goal events of the transaction open now that it does not hold yet: each read once. */
 function snapshot():{base:ReadonlyMap<string,State>,extra:readonly Row[],states:ReadonlyMap<string,State>}{
  const base=committed(),rows=open.current();
  if(!rows.length)return {base,extra:[],states:base};
  // Where the history takes an event as it is written (a database in memory), what is kept holds it already.
  const newest=db.newestEvent,extra=rows.filter(r=>r.seq>newest);
  if(!extra.length)return {base,extra,states:base};
  const out=new Map(base);
  for(const r of extra)foldRow(out,r,true);
  return {base,extra,states:out};
 }
 const states=()=>snapshot().states;

 const task=(id:number)=>db.get<TaskRow>('task',{id},{cols:['id','repo','state','attempts','output']});
 /** Why a recorded report does not hold now, or null. full: also the retirement marker (a read of the log); retiring clears the report, so the digest shows it too. */
 function staleness(e:{task:number,attempt:number,sha256:string},full:boolean):string|null{
  return why(e,task(e.task),()=>full&&contentRetired(db,e.task),reportDigest);
 }
 // The checks themselves, in order, however the task, its marker and its digest are read.
 function why(e:{task:number,attempt:number,sha256:string},t:TaskRow|null,retired:()=>boolean,digest:(output:string)=>string):string|null{
  if(!t)return `task ${e.task} is not on this hub`;
  if(retired())return `task ${e.task}'s report was retired`;
  if(t.state!=='done')return `task ${e.task} is ${t.state}, not done`;
  if(t.attempts!==e.attempt)return `task ${e.task}'s report is of attempt ${t.attempts} now, not ${e.attempt}`;
  if(t.output==null||digest(t.output)!==e.sha256)return `task ${e.task}'s report is not the one with sha256 ${e.sha256}`;
  return null;
 }
 /** staleness(e,true) for many records at once: their tasks in one read, the markers of those on this hub in one more,
  * each task's report hashed at most once. */
 function stalenessAll(es:readonly Recorded[]):Map<Recorded,string|null>{
  const out=new Map<Recorded,string|null>();
  if(!es.length)return out;
  const ids=[...new Set(es.map(e=>e.task))];
  const rows=new Map(db.find<TaskRow>('task',{id:oneOf(ids)},{cols:['id','repo','state','attempts','output']}).map(t=>[t.id,t]));
  const retired=contentRetiredAmong(db,[...rows.keys()]),digests=new Map<number,string>();
  for(const e of es){
   const id=e.task;
   out.set(e,why(e,rows.get(id)??null,()=>retired.has(id),output=>{let d=digests.get(id);if(d===undefined)digests.set(id,d=reportDigest(output));return d}));
  }
  return out;
 }
 function view(s:State,full:boolean):Goal{
  return {key:s.key,repo:s.repo,title:s.title,criteria:[...s.criteria],criteria_revision:s.criteria_revision,priority:s.priority,budget:s.budget,tasks:[...s.tasks],
   evidence:s.evidence.map(e=>e&&{...e,stale:staleness(e,full)}),
   status:s.status,next:s.next,next_actor:s.next_actor,blocker:s.blocker,updated_at:s.updated_at,progress_at:s.progress_at,revision:s.revision};
 }
 /** The goal and where it stands, as goal_get and goal_update answer: how many criteria hold, the budget left, whether it may be finished. */
 function told(s:State){
  const g=view(s,true),met=g.evidence.filter(e=>e&&!e.stale&&e.verdict==='accepted').length;
  const missing=g.criteria.flatMap((_,i)=>g.evidence[i]?[]:[i]),stale=g.criteria.flatMap((_,i)=>g.evidence[i]?.stale?[i]:[]);
  // Evidence that holds but was not accepted (unassessed, partial or rejected): attached, not met.
  const unaccepted=g.criteria.flatMap((_,i)=>{const e=g.evidence[i];return e&&!e.stale&&e.verdict!=='accepted'?[i]:[]});
  return {...g,criteria_met:met,budget_left:Math.max(0,g.budget-g.tasks.length),
   // Whether goal_update status done would be taken now: accepted, fresh evidence for every criterion. Nothing finishes on its own.
   finishable:g.status!=='done'&&met===g.criteria.length,
   ...missing.length?{missing}:{},...stale.length?{stale}:{},...unaccepted.length?{unaccepted}:{}};
 }
 /** A goal's consistency, as stored: the status with its blocker and next. */
 function coherent(s:{status:GoalStatus,next:string,blocker:string}){
  if(s.status==='blocked'&&!s.blocker)throw new GoalError('A blocked goal says what blocks it: give blocker');
  if(s.status!=='blocked'&&s.blocker)throw new GoalError(`A goal that is ${s.status} has no blocker: give blocker "" to clear it`);
  if((s.status==='active'||s.status==='paused')&&!s.next)throw new GoalError(`A goal that is ${s.status} says what comes next: give next`);
 }
 /** A task the goal may link: on this hub, on the goal's repo, not retired. Another goal may link it too, on the same repo only. */
 function linkable(s:{repo:string,key:string},id:number){
  const t=task(id);
  if(!t)throw new GoalError(`No task ${id} on this hub`);
  if(t.repo.toLowerCase()!==s.repo.toLowerCase())throw new GoalError(`Task ${id} is on ${t.repo}, not ${s.repo}: a goal links tasks of its own project only`);
  if(contentRetired(db,id))throw new GoalError(`Task ${id} was retired`);
 }

 function create(a:Record<string,unknown>,by:By){
  const key=goalKey(a.key);
  const repo=repoArg(a.repo),title=text(a.title,'title',goalLimits.title),criteria=criteriaArg(a.criteria);
  const priority=a.priority===undefined?0:whole(a.priority,'priority',-goalLimits.priority,goalLimits.priority);
  const budget=whole(a.budget,'budget',1,goalLimits.budget),next=text(a.next,'next',goalLimits.next);
  const next_actor=a.next_actor===undefined?null:actorArg(a.next_actor);
  const def={key,repo,title,criteria,priority,budget,next,...next_actor?{next_actor}:{},status:'active' as const,blocker:''};
  return store.write(emit=>{
   const had=states().get(key);
   if(had){
    // The same call again (the goal as it was created, unchanged since): writes nothing.
    const d=(had.revision===1?had.last!.data:null) as Record<string,unknown>|null;
    if(d&&same([d.repo,d.title,d.criteria,d.priority,d.budget,d.next,d.next_actor??null],[repo,title,criteria,priority,budget,next,next_actor]))return {replayed:true,goal:told(had)};
    throw new GoalError(`Goal ${key} exists already (on ${had.repo}, revision ${had.revision}): goal keys are unique on this hub; change it with goal_update, or use another key`);
   }
   emit('goal.created',`goal:${key}`,{...def,revision:1,by},false);
   return {replayed:false,goal:told(states().get(key)!)};
  });
 }

 function update(a:Record<string,unknown>,by:By){
  const key=goalKey(a.key),base=whole(a.revision,'revision',1,Number.MAX_SAFE_INTEGER);
  const set:Record<string,unknown>={};
  if(a.title!==undefined)set.title=text(a.title,'title',goalLimits.title);
  if(a.criteria!==undefined)set.criteria=criteriaArg(a.criteria);
  if(a.priority!==undefined)set.priority=whole(a.priority,'priority',-goalLimits.priority,goalLimits.priority);
  if(a.budget!==undefined)set.budget=whole(a.budget,'budget',1,goalLimits.budget);
  if(a.next!==undefined)set.next=text(a.next,'next',goalLimits.next,true);
  if(a.next_actor!==undefined)set.next_actor=actorArg(a.next_actor);
  if(a.blocker!==undefined)set.blocker=text(a.blocker,'blocker',goalLimits.blocker,true);
  if(a.status!==undefined){
   if(!GOAL_STATUSES.includes(a.status as GoalStatus))throw new GoalError(`status is ${GOAL_STATUSES.join(', ')}`);
   set.status=a.status;
  }
  const list=(v:unknown,name:string)=>{
   if(v===undefined)return [];
   if(!Array.isArray(v)||v.length>goalLimits.link)throw new GoalError(`${name} is a list of at most ${goalLimits.link}`);
   return v;
  };
  const links=[...new Set(list(a.link,'link').map((t,i)=>taskArg(t,`link[${i}]`)))];
  const clears=[...new Set(list(a.clear_evidence,'clear_evidence').map((c,i)=>whole(c,`clear_evidence[${i}]`,0,goalLimits.criteria-1)))];
  // Preserve the serialized request shape for idempotent retries from before assessments.
  const asked=list(a.evidence,'evidence').map((v,i)=>{
   if(!v||typeof v!=='object'||Array.isArray(v))throw new GoalError(`evidence[${i}] is {criterion, task, reason, attempt?, sha256?, verdict?, finding?}`);
   const x=v as Record<string,unknown>,extra=Object.keys(x).filter(k=>!['criterion','task','reason','attempt','sha256','verdict','finding'].includes(k));
   if(extra.length)throw new GoalError(`evidence[${i}] has only criterion, task, reason, attempt, sha256, verdict and finding`);
   if(x.verdict!==undefined&&!GOAL_VERDICTS.includes(x.verdict as GoalVerdict))throw new GoalError(`evidence[${i}].verdict is ${GOAL_VERDICTS.join(', ')}, or left out for unassessed`);
   const verdict=(x.verdict as GoalVerdict|undefined)??null;
   const finding=x.finding===undefined?null:findingArg(x.finding,`evidence[${i}].finding`);
   if(finding!==null&&!verdict)throw new GoalError(`evidence[${i}].finding goes with a verdict: give verdict too`);
   const sha=x.sha256===undefined?undefined:typeof x.sha256==='string'?x.sha256.toLowerCase():'';
   if(sha!==undefined&&!SHA.test(sha))throw new GoalError(`evidence[${i}].sha256 is the report's sha256, 64 hex digits`);
   const attempt=x.attempt===undefined?undefined:whole(x.attempt,`evidence[${i}].attempt`,0,Number.MAX_SAFE_INTEGER);
   // attempt only when given, so a retry from before it serializes as it was recorded.
   return {criterion:whole(x.criterion,`evidence[${i}].criterion`,0,goalLimits.criteria-1),task:taskArg(x.task,`evidence[${i}].task`),
    reason:text(x.reason,`evidence[${i}].reason`,goalLimits.reason),...attempt!==undefined?{attempt}:{},sha256:sha,...verdict?{verdict,finding}:{}};
  });
  if(new Set(asked.map(e=>e.criterion)).size!==asked.length)throw new GoalError('evidence names each criterion once');
  if(asked.some(e=>clears.includes(e.criterion)))throw new GoalError('A criterion is either cleared or given evidence, not both');
  if(!Object.keys(set).length&&!links.length&&!clears.length&&!asked.length)throw new GoalError('Nothing to change: give a field, link, evidence or clear_evidence');

  return store.write(emit=>{
   const s=states().get(key);
   if(!s)throw new GoalError(`No goal ${key}: create it with goal_create`);
   if(base!==s.revision){
    // The same call again, answered by the change it made (the newest): writes nothing.
    const d=s.last?.type==='goal.updated'?s.last.data:null;
    if(d&&d.base===base&&d.revision===s.revision&&same(d.asked,{set,links,clears,asked}))return {replayed:true,goal:told(s)};
    throw new GoalError(`Goal ${key} is at revision ${s.revision}, not ${base}: it changed since you read it; read it again (goal_get) and decide on what it is now`);
   }
   const to=copy(s);
   if(s.status==='done'&&(set.status===undefined||set.status==='done'))throw new GoalError(`Goal ${key} is done: reopen it (status active, paused or blocked) to change it`);
   // Only the fields that change are recorded.
   const changed:Record<string,unknown>={};
   for(const [f,v] of Object.entries(set))if(!same((s as any)[f],v))changed[f]=v;
   // A new next step waits on no one in particular unless next_actor is given with it: the old one goes, recorded.
   if(set.status==='done'&&set.next_actor)throw new GoalError('A done goal has no next_actor');
   if((changed.next!==undefined||changed.status!==undefined||changed.blocker!==undefined)&&set.next_actor===undefined&&s.next_actor!==null)changed.next_actor=null;
   if(changed.criteria){const was=new Map(s.criteria.map((c,i)=>[c,s.evidence[i]??null]));to.criteria=[...changed.criteria as string[]];to.evidence=to.criteria.map(c=>was.get(c)??null)}
   for(const f of FIELDS)if(changed[f]!==undefined)(to as any)[f]=changed[f];
   for(const i of clears)if(i>=to.criteria.length)throw new GoalError(`clear_evidence: goal ${key} has ${to.criteria.length} criteria (0 to ${to.criteria.length-1})`);
   const cleared=clears.filter(i=>to.evidence[i]);
   for(const i of cleared)to.evidence[i]=null;
   // Linking spends the budget: distinct tasks, ever. Lowering the budget below what was spent is refused.
   const linked=links.filter(t=>!to.tasks.includes(t));
   for(const t of linked)linkable(to,t);
   to.tasks.push(...linked);
   if(to.tasks.length>to.budget)throw new GoalError(`Goal ${key} may link ${to.budget} tasks`+(changed.budget!==undefined&&s.tasks.length>to.budget?`, and it has linked ${s.tasks.length} already`:`: ${s.tasks.length} linked, ${linked.length} more asked`)+': raise budget to link more');
   // Evidence: a linked task, done, with its report on the hub, as it is now (and the report the lead read, where named).
   const recorded:{criterion:number,text:string,task:number,attempt:number,sha256:string,reason:string,verdict?:GoalVerdict,finding?:string}[]=[];
   for(const e of asked){
    if(e.criterion>=to.criteria.length)throw new GoalError(`evidence: goal ${key} has ${to.criteria.length} criteria (0 to ${to.criteria.length-1})`);
    if(!to.tasks.includes(e.task))throw new GoalError(`Task ${e.task} is not linked to goal ${key}: link it first (link [${e.task}])`);
    const t=task(e.task)!;
    if(t.state!=='done')throw new GoalError(`Task ${e.task} is ${t.state}: evidence is the report of a done task`);
    if(t.output==null||contentRetired(db,e.task))throw new GoalError(`Task ${e.task} has no report on this hub (none, or retired): it is no evidence`);
    const sha=reportDigest(t.output);
    // A verdict is on the report the lead read: pinned by attempt and sha256 both, each compared here with the task as it
    // is in this transaction (never with the evidence stored), so a redo, even of identical bytes, or a report changed at
    // the same attempt is never assessed by pins taken before. Checked after the replay above, so a call recorded before
    // pins were required is still answered by the change it made. Neither refusal gives the digest: the lead reads it.
    const reread=`reread it with task_get {id: ${e.task}, report_from: 0} (plain task_get gives no digest), reassess it, and reattach the evidence with the attempt and sha256 that read gives`;
    if(e.verdict&&(e.attempt===undefined||e.sha256===undefined))throw new GoalError(`Evidence for criterion ${e.criterion}: a verdict needs both attempt and sha256 of the report you assessed, missing ${[e.attempt===undefined?'attempt':'',e.sha256===undefined?'sha256':''].filter(Boolean).join(' and ')}: ${reread}`);
    const off=[...e.attempt!==undefined&&e.attempt!==t.attempts?[`is of attempt ${t.attempts} now, not ${e.attempt}`]:[],...e.sha256!==undefined&&e.sha256!==sha?[`is not the one with sha256 ${e.sha256} now`]:[]];
    if(off.length)throw new GoalError(`Task ${e.task}'s report ${off.join(' and ')}: ${reread}`);
    const had=to.evidence[e.criterion];
    // The report this criterion has now (carried to it by its exact words or not): the same task, attempt and digest.
    const again=!!had&&had.criterion===to.criteria[e.criterion]&&had.task===e.task&&had.attempt===t.attempts&&had.sha256===sha;
    // Bare on that report: its verdict and finding kept, and recorded as they stood. A verdict given replaces both.
    const verdict:GoalVerdict|null=e.verdict??(again?had!.verdict:null);
    const finding:string|null=e.verdict?e.finding??null:again&&verdict?had!.finding:null;
    // The same report, reason and assessment, holding: nothing to record. A new verdict or finding on the same digest is recorded again.
    if(again&&had!.reason===e.reason&&had!.verdict===verdict&&had!.finding===finding&&!staleness(had!,true))continue;
    recorded.push({criterion:e.criterion,text:to.criteria[e.criterion]!,task:e.task,attempt:t.attempts,sha256:sha,reason:e.reason,
     ...verdict?{verdict}:{},...finding!=null?{finding}:{}});
    to.evidence[e.criterion]={criterion:to.criteria[e.criterion]!,task:e.task,attempt:t.attempts,sha256:sha,reason:e.reason,verdict,finding,recorded_at:0,revision:0};
   }
   coherent(to);
   // Reopened: what came next before it was finished is not what comes next now.
   if(s.status==='done'&&to.status!=='done'&&to.status!=='blocked'&&set.next===undefined)throw new GoalError(`Goal ${key} is reopened ${to.status}: say what comes next now (next)`);
   if(to.status==='done'&&s.status!=='done'){
    // Finished only on evidence accepted and holding now, for every criterion.
    const gaps=to.criteria.flatMap((c,i)=>{
     const e=to.evidence[i];
     const why=!e?'no evidence':staleness(e,true)??(e.verdict==='accepted'?null:`its evidence is ${e.verdict??'unassessed'}, not accepted`);
     return why?[`criterion ${i} (${c.slice(0,80)}): ${why}`]:[];
    });
    if(gaps.length)throw new GoalError(`Goal ${key} is not done: every criterion needs accepted evidence that holds now. ${gaps.join('; ')}`);
   }
   // As the fold will take it (apply): a report never given to this goal, or its first finish.
   const progress=isProgress(s,recorded,changed.status);
   // Asked for what it is already: nothing is written, and the revision stays.
   if(!Object.keys(changed).length&&!linked.length&&!cleared.length&&!recorded.length)return {replayed:false,unchanged:true,goal:told(s)};
   emit('goal.updated',`goal:${key}`,{key,base,revision:s.revision+1,
    ...Object.keys(changed).length?{set:changed}:{},...linked.length?{link:linked}:{},...cleared.length?{clear:cleared}:{},...recorded.length?{evidence:recorded}:{},
    progress,asked:{set,links,clears,asked},by},false);
   return {replayed:false,progress,goal:told(states().get(key)!)};
  });
 }

 /** A goal's history, replayed with the fold from its own rows into a state of its own: nothing kept is changed. */
 function history(key:string,rows:readonly Row[],current:{e:Recorded,out:{stale:string|null}}[]):GoalHistory|null{
  const into=new Map<string,State>();
  const revisions:GoalHistory['revisions']=[];
  // One record per attachment (the recorded object, which the fold carries as it is, verdict and all) per criteria revision, in order.
  const records:{e:Recorded,rev:number,index:number}[]=[],had=new Map<Recorded,Set<number>>();
  for(const r of rows){
   foldRow(into,r,false);
   const s=into.get(key);
   if(!s)continue;
   const last=revisions[revisions.length-1];
   if(!last||last.criteria_revision!==s.criteria_revision){
    const before=last?last.criteria.map(c=>c.text):[];
    revisions.push({criteria_revision:s.criteria_revision,criteria:s.criteria.map(text=>{const i=before.indexOf(text);return {text,previous:i<0?null:i}})});
   }
   // Looked at once the whole event is taken: a carry replaced or cleared in the same event leaves no record.
   s.evidence.forEach((e,index)=>{
    if(!e)return;
    let revs=had.get(e);
    if(!revs)had.set(e,revs=new Set());
    if(revs.has(s.criteria_revision))return;
    revs.add(s.criteria_revision);
    records.push({e,rev:s.criteria_revision,index});
   });
  }
  const s=into.get(key);
  if(!s)return null;
  const live=new Set(s.evidence.filter((e):e is Recorded=>!!e));
  return {key:s.key,repo:s.repo,status:s.status,tasks:[...s.tasks],criteria_revision:s.criteria_revision,revisions,
   evidence:records.map(({e,rev,index})=>{
    const now=rev===s.criteria_revision&&live.has(e);
    // stale: for the current only, filled in by lineage for all chosen goals together.
    const out={criteria_revision:rev,index,task:e.task,attempt:e.attempt,sha256:e.sha256,verdict:e.verdict,current:now,stale:null as string|null};
    if(now)current.push({e,out});
    return out;
   })};
 }
 const lineage:GoalLineage=(q={})=>{
  const {base,extra,states:now}=snapshot();
  const keys=q.keys?new Set(q.keys):null,tasks=q.tasks?new Set(q.tasks):null;
  if(keys?.size===0||tasks?.size===0)return [];
  // Chosen on where each goal stands now (a task linked stays linked), before any history is read.
  const chosen=(keys?[...keys].flatMap(k=>{const s=now.get(k);return s?[s]:[]}):[...now.values()])
   .filter(s=>!tasks||s.tasks.some(t=>tasks.has(t)))
   .sort(goalOrder);
  const current:{e:Recorded,out:{stale:string|null}}[]=[];
  const out=chosen.flatMap(s=>{
   const subject=`goal:${s.key}`,own=extra.filter(r=>r.subject===subject);
   const rows=base.has(s.key)?byKey.get(s.key)??[]:[];
   const h=history(s.key,own.length?[...rows,...own]:rows,current);
   return h?[h]:[];
  });
  // Staleness as goal_get has it (retirement included), checked for every current record at once.
  const stale=stalenessAll(current.map(c=>c.e));
  for(const c of current)c.out.stale=stale.get(c.e)!;
  return out;
 };

 return {
  create,update,
  /** Internal: goals' private histories (criteria revisions, every attachment), read with the open transaction. */
  lineage,
  /** A goal as it stands, evidence checked now (retirement included); null when there is none. */
  get(key:unknown):Goal|null{const s=states().get(goalKey(key));return s?view(s,true):null},
  /** goal_get's answer: the goal with criteria_met, budget_left, finishable, and the missing and stale criteria. */
  told(key:unknown){
   const k=goalKey(key),s=states().get(k);
   if(!s)throw new GoalError(`No goal ${k}: create it with goal_create`);
   return told(s);
  },
  /** The timer does not need to fetch and hash reports. */
  activity(){return [...states().values()].sort(goalOrder).map(s=>({key:s.key,repo:s.repo,title:s.title,priority:s.priority,budget:s.budget,
   tasks:[...s.tasks],status:s.status,next:s.next,blocker:s.blocker,updated_at:s.updated_at,progress_at:s.progress_at,revision:s.revision}))},
  /** Every goal, evidence checked by its report's digest (a retired report is cleared, so it shows): active, blocked, paused, done; then by priority, highest first; then key. */
  list(filter:{status?:GoalStatus,repo?:string}={}):Goal[]{
   return [...states().values()]
    .filter(s=>(!filter.status||s.status===filter.status)&&(!filter.repo||s.repo.toLowerCase()===filter.repo.toLowerCase()))
    .sort(goalOrder)
    .map(s=>view(s,false));
  },
 };
}
export type GoalLedger=ReturnType<typeof goalLedger>;
