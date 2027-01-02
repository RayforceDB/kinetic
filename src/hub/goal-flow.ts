import changelog from '../../CHANGELOG.md' with {type:'text'};
import {kindOf} from './catalog';
import {GOAL_FLOW_LIMITS,type GoalFlow} from './goal-flow-contract';
import {buildGoalFlow,flowRefs,pastRevisions,revisionEdges,type FlowAttemptRow,type FlowDecisionRow,type FlowDraftRow,type FlowGraphEdge,type FlowItemRow,type FlowMergedRow,
 type FlowPlanRow,type FlowPullRow,type FlowReadinessRow,type FlowTaskRow,type GoalGraphSlice} from './goal-flow-model';
import {buildSourceHolds,buildWaits,holdOfItem,namedGates,waitCandidates,type WaitAuthority} from './goal-flow-waits';
import {itemOf,planOf,type Ref} from './graph';
import {itemRoom} from './room-names';
import {ci,oneOf,type Rdb} from './rdb';
import {changedNames,readinessMany} from './readiness';
import {leadMergeRepo,readinessRepos} from './settings';
import {shippedIssues} from './shipped';
import type {Store} from './store';

export type * from './goal-flow-contract';
export {GOAL_FLOW_LIMITS,GOAL_FLOW_VERSION} from './goal-flow-contract';
export {flowRefs,type FlowGraphEdge,type GoalGraphSlice} from './goal-flow-model';

// The goal flow's store adapter: a projection of the work graph (graph.ts, design/work-graph.md), not a second topology.
// The graph is injected as one batch read (FlowGraphBatch): this module builds no graph, calls no around() and evaluates
// no outcome; it asks the batch for the slice around the goal's own vertices at most three times, each ref once and never
// more than limits.past_criteria (500, what the private reader takes) refs at once, and reads from
// tables only what each in-scope vertex is, by the id its ref names: task, attempt, plan, item and draft attributes,
// findings counts, result.merged, decisions. It stores no edge and derives none: no task.parent, task.draft, plan.task or
// draft_revision.task is read to relate one vertex to another. Read only: it writes nothing, emits nothing and schedules
// nothing (the pipeline, pipeline.ts, is not touched).
//
// Scope comes first, and is checked throughout. Of a linked task, nothing is read before its scope is settled, in two batch
// reads: its id on the goal's repository, then its retirement marker (scopeOf). Then the task's own columns, for the traced
// ones only (the first limits.tasks in scope); an in-scope task past them has nothing more read. Gates (question:, time:)
// are named only if the caller put them in scope or its wait authority (goal-flow-waits.ts) proves them visible; the
// authority reads at most the message rows of the questions the slice says hold traced tasks, never their text. Two
// limited reads go past the linked tasks, each batched, each only of a
// task on the goal's repository and not retired, and neither ever sends that task's id or anything else of it:
// - a draft's publishing task that is not linked: its pull request's metadata only (pull_url, for the number on the goal's
//   repository; published_at, merged_at, closed_at; its result.merged's base and default branch), to say what became of the
//   draft's pull request. Out of scope, nothing of it is read and the draft's merge is unknown.
// - the ancestry findings.ts walks to tell whether a task's findings are recorded (findings.ts, internal): each ancestor's
//   number, parent and origin. An ancestor out of scope stops the walk: the findings are then not known (sent as null).
// Readiness is decided by readiness.ts (readinessMany: the decision readinessOf makes, read in batches) for the traced
// queued writers only, never for the project's other writers. It reads what their basis is made of on their own items
// (the item's text, triage, draft, answers and decisions in the item's room), their own records and, for an item of a
// task with no record of its own, the item's latest record of any task (task, n, time, digest and basis), which is what
// a confirmation starts from: only compared with, never sent. Only the traced tasks' state, the names of what changed
// and the kind of the next act leave.

/** The goal as the caller authorized it. criteria_revision: the revision of its criteria that criterion refs are of (a
 * reworded criterion is a new vertex); criteria: how many it has at that revision. past: its own earlier criteria
 * revisions and how many criteria each had, from the one history the caller selected (GoalHistory.revisions), nothing of
 * another goal's: their criteria are asked of the graph (at most limits.past_criteria, newest revision first) so evidence
 * left behind by a rewording or reordering is drawn. gates: the question: and time: refs it may show; none by default. */
export type GoalRef={key:string,repo:string,tasks:readonly number[],criteria_revision:number,criteria?:number,
 past?:readonly {criteria_revision:number,criteria:number}[],gates?:readonly Ref[]};

/** The one read of the work graph the flow needs: the batch graph.ts is to offer (see the report of this change). For refs,
 * in one pass: every edge with an end among them, drawn or derived, depth 1, reduced to ends, kind and derived (never its
 * why or by); whether each vertex those edges name is open; and, for each ref asked about, what holds it back now
 * (held_by), each blocks edge's outcome evaluated once. A ref it does not know it leaves out, and does not throw. */
export type FlowGraphBatch={slice(refs:readonly Ref[]):GoalGraphSlice};

const TASK_COLS=['id','repo','number','kind','role','state','origin','priority','failures','created_at','ended_at','pull_url','published_at',
 'merged_at','closed_at','verdict','stale_at'];
type TaskCols=Omit<FlowTaskRow,'writes'|'findings'>;
// The columns of a task's assignment its readiness is decided from (readiness.ts, basisOf): not its title or text.
const BASIS_COLS=['id','repo','kind','number','ref','base','target','role','parent','instructions','context','scope_given','draft','draft_rev'];
const ids=(v:readonly number[])=>[...new Set(v.filter(n=>Number.isSafeInteger(n)&&n>0))];
const parse=(s:string):Record<string,unknown>=>{try{const d=JSON.parse(s);return d&&typeof d==='object'&&!Array.isArray(d)?d:{}}catch{return {}}};
const taskIdOf=(ref:Ref)=>{const m=/^task:(\d{1,12})$/.exec(ref);return m?Number(m[1]):null};

let shipped:Set<number>|undefined;
/** What this hub's release notes say is in effect: only for Kinetic's own repository (shipped.ts); elsewhere there is no record. */
const shippedFor=(repo:string)=>(n:number):boolean|null=>leadMergeRepo(repo)?(shipped??=shippedIssues(changelog as unknown as string)).has(n):null;

/** Which of these tasks are in scope, in two batch reads and nothing else: those on repo (the id alone, selected by repo,
 * so no other repository's value is read), then, of those, the retired ones: a task.opened receipt marked content_retired,
 * the marker retire-content.ts's contentRetired reads, here for all at once. A receipt that does not parse counts as
 * retired: out of scope, failing closed. */
function scopeOf(db:Rdb,ids:readonly number[],repo:string):{scoped:Set<number>,retired:Set<number>}{
 const on=ids.length?db.find<{id:number}>('task',{id:oneOf(ids),repo:ci(repo)},{cols:['id']}).map(r=>r.id):[];
 const retired=new Set<number>();
 if(on.length)for(const e of db.find<{subject:string,data:string}>('event',{type:'task.opened',subject:oneOf(on.map(String))},{cols:['subject','data']})){
  let d:unknown;try{d=JSON.parse(e.data)}catch{d=null}
  if(!d||typeof d!=='object'||Array.isArray(d)||(d as Record<string,unknown>).content_retired===true)retired.add(Number(e.subject));
 }
 return {scoped:new Set(on.filter(id=>!retired.has(id))),retired};
}

/** Per task, whether the project's findings record its findings (findings.ts, internal: not for a task on the project as
 * a whole the lead or an operator opened, nor its subtasks): true, false, or null when its ancestry leaves the scope
 * (another repository, retired, missing) before that is settled. Walked a generation at a time for all tasks together:
 * per generation one scope read and one read of number, parent and origin. */
function findingsRecorded(db:Rdb,tasks:readonly number[],repo:string):Map<number,boolean|null>{
 const out=new Map<number,boolean|null>();
 let at=new Map<number,number>(tasks.map(id=>[id,id]));
 for(let hop=0;hop<16&&at.size;hop++){
  const gen=[...new Set(at.values())];
  // The tasks themselves are in scope already; their ancestors are checked before anything of them is read.
  const ok=hop===0?new Set(gen):scopeOf(db,gen,repo).scoped;
  const rows=new Map((ok.size?db.find<{id:number,number:number,parent:number|null,origin:string|null}>('task',{id:oneOf([...ok])},{cols:['id','number','parent','origin']}):[]).map(r=>[r.id,r]));
  const next=new Map<number,number>();
  for(const [task,anc] of at){
   const r=ok.has(anc)?rows.get(anc):undefined;
   if(!r)out.set(task,null);
   else if(r.number!==0)out.set(task,true);
   else if(r.parent===null)out.set(task,!(r.origin==='lead'||r.origin==='operator'));
   else next.set(task,r.parent);
  }
  at=next;
 }
 for(const task of at.keys())out.set(task,null);
 return out;
}

const merge=(a:GoalGraphSlice,b:GoalGraphSlice):GoalGraphSlice=>({edges:[...a.edges,...b.edges],open:new Map([...a.open,...b.open]),held_by:new Map([...a.held_by,...b.held_by])});
const EMPTY:GoalGraphSlice={edges:[],open:new Map(),held_by:new Map()};
/** The most criteria one criteria revision has (goals.ts, goalLimits.criteria). */
const CRITERIA_MOST=20;

/** One goal from the authorized work graph only. waits: which question and time gates holding the traced tasks the
 * reader may see (goal-flow-waits.ts); none given, only the gates the caller named. */
export function goalFlow(store:Store,goal:GoalRef,o:{graph:FlowGraphBatch,waits?:WaitAuthority}):GoalFlow{
 const {db}=store,repo=goal.repo,lower=repo.toLowerCase();
 const linked=ids(goal.tasks);
 // Scope first (id on the goal's repository, then retirement), in link order; then the columns of the traced tasks only.
 const {scoped:inScope,retired}=scopeOf(db,linked,repo);
 const scoped=linked.filter(id=>inScope.has(id));
 const traced=scoped.slice(0,GOAL_FLOW_LIMITS.tasks);
 const rows=traced.length?db.find<TaskCols>('task',{id:oneOf(traced),repo:ci(repo)},{cols:TASK_COLS}):[];
 const recorded=findingsRecorded(db,traced,repo);
 const tasks=new Map<number,FlowTaskRow>();
 // findings false (not recorded, or not known because the ancestry left the scope): the model sends findings null.
 for(const r of rows)tasks.set(r.id,{...r,writes:kindOf(r.role)==='writes',findings:recorded.get(r.id)===true});

 // The graph, in at most three batch reads, each ref asked once, none of more than 500 refs: the goal's traced tasks (at
 // most limits.tasks), the goal and its criteria at their revision; then the goal repository's items those tasks work on
 // (part-of), never item #0, the project as a whole, each with its hold (at most limits.tasks of each: 400 refs); then
 // the goal's criteria of its earlier criteria revisions, newest revision first, at most limits.past_criteria (the rest
 // counted in criteria_past.more): what names evidence cleared,
 // replaced or left behind by a rewording or reordering (evidence-past), and how each criterion was (was-part-of, continues).
 const roots=[...traced.map(flowRefs.task),flowRefs.goal(goal.key),
  ...Array.from({length:Math.max(0,Math.min(CRITERIA_MOST,goal.criteria??0))},(_,i)=>flowRefs.criterion(goal.key,goal.criteria_revision,i))];
 const first=roots.length?o.graph.slice(roots):EMPTY;
 const asked=new Set(roots);
 // Only the recorded item can be the source. Drawn links remain visible without expanding the source batch.
 const sourceOf=new Map<number,Ref>();
 for(const e of first.edges)if(e.kind==="part-of"&&e.to.startsWith("item:")){
  const id=taskIdOf(e.from)??0,i=itemOf(e.to);
  if(i&&tasks.get(id)?.number===i.number&&i.repo===lower&&i.number>0&&!asked.has(e.to)&&!sourceOf.has(id))sourceOf.set(id,e.to);
 }
 const sources=new Map(traced.filter(id=>sourceOf.has(id)).map(id=>[id,sourceOf.get(id)!] as [number,Ref]));
 const itemRefs=[...new Set(sources.values())];
 // In the same batch, the hold each of those items may have (hold:owner/repo#N, gates.ts): at most limits.tasks items and
 // as many holds, under the private reader's 500. What a hold waits for (its until edges) is one step from it.
 const holdRefs=itemRefs.map(holdOfItem).filter((h):h is Ref=>h!==null);
 const second=itemRefs.length?o.graph.slice([...itemRefs,...holdRefs]):EMPTY;
 const past=pastRevisions(goal.past,goal.criteria_revision,CRITERIA_MOST);
 const pastAsked:Ref[]=[];
 for(const p of past){
  if(pastAsked.length===GOAL_FLOW_LIMITS.past_criteria)break;
  for(let i=0;i<p.criteria&&pastAsked.length<GOAL_FLOW_LIMITS.past_criteria;i++)pastAsked.push(flowRefs.criterion(goal.key,p.criteria_revision,i));
 }
 const third=pastAsked.length?o.graph.slice(pastAsked):EMPTY;
 const slice=merge(merge(first,second),third);
 const refs=new Set(slice.edges.flatMap(e=>[e.from,e.to]));
 // What holds the traced tasks that the reader may see: from the slice alone, one authority call (at most one read).
 const named=new Set(goal.gates??[]),facts=(o.waits??namedGates(named))(waitCandidates(slice,traced),inScope);
 const waits=buildWaits(slice,traced,facts);

 const attempts=new Map<number,FlowAttemptRow[]>();
 if(traced.length)for(const a of db.find<FlowAttemptRow&{task:number}>('attempt',{task:oneOf(traced)},
  {cols:['task','n','assigned_at','ended_at','outcome','input_tokens','output_tokens','cost_usd','checkout_failed_at','readiness']})){
  const {task,...rest}=a;(attempts.get(task)??attempts.set(task,[]).get(task)!).push(rest);
 }
 // Readiness (readiness.ts), of the traced writers only, in batch reads: which of them are no subtask (the ids alone,
 // selected by parent null: whether a record is asked of it, not how it relates to another vertex); their own records'
 // number and time, and which have no agreed text (legacy, from before #561, selected by title null so no text is read);
 // and, only for the queued ones in a project with the setting on, readiness.ts's own evaluation (readinessMany, the
 // decision readinessOf makes for the queue) over the columns of their assignment it is made from, in a fixed number of
 // batch reads whatever their number. Of that evaluation only state, the names of what changed and whether the next act
 // is a confirmation or an answer are taken: never the record, the digest, the basis or who was asked.
 const writers=traced.filter(id=>tasks.get(id)!.writes);
 const top=new Set(writers.length?db.find<{id:number}>('task',{id:oneOf(writers),repo:ci(repo),parent:null},{cols:['id']}).map(r=>r.id):[]);
 const tops=writers.filter(id=>top.has(id)),records=new Map<number,{n:number,at:number,legacy:boolean}>();
 if(tops.length){
  for(const r of db.find<{task:number,n:number,at:number}>('readiness',{task:oneOf(tops),repo:ci(repo)},{cols:['task','n','at']}))
   if((records.get(r.task)?.n??0)<r.n)records.set(r.task,{n:r.n,at:r.at,legacy:false});
  for(const r of db.find<{task:number,n:number}>('readiness',{task:oneOf(tops),repo:ci(repo),title:null},{cols:['task','n']})){
   const x=records.get(r.task);if(x&&x.n===r.n)x.legacy=true;
  }
 }
 const on=readinessRepos(db).has(lower);
 const queued=on?tops.filter(id=>tasks.get(id)!.state==='open'):[];
 const evaluated=queued.length?readinessMany(db,repo,db.find<Parameters<typeof readinessMany>[2][number]>('task',{id:oneOf(queued),repo:ci(repo),parent:null,state:'open'},{cols:BASIS_COLS})):new Map();
 const readiness=new Map<number,FlowReadinessRow>(writers.map(id=>{
  const e=evaluated.get(id),w=e&&e.state!=='current'?e:undefined;
  return [id,{top:top.has(id),record:records.get(id)??null,
   waits:w?{state:w.state,changed:w.changed.filter((x:string)=>changedNames.has(x)),next:w.next?{act:w.next.act}:null,...w.unsettled?{unsettled:true}:{}}:null}];
 }));
 // Vertex attributes, by the ids the slice's refs name, on the goal's repository only.
 const planIds=ids([...refs].map(planOf).filter((p):p is number=>p!==null));
 const plans=new Map<number,FlowPlanRow>((planIds.length?db.find<FlowPlanRow&{id:number}>('plan',{id:oneOf(planIds),repo:ci(repo)},{cols:['id','repo','state','created_at','ended_at']}):[])
  .map(({id,...p})=>[id,p]));
 const numbers=ids([...refs].map(r=>r.startsWith('item:')?itemOf(r):null).filter(i=>i&&i.repo===lower).map(i=>i!.number));
 const items=new Map<number,FlowItemRow>();
 if(numbers.length)for(const i of db.find<FlowItemRow&{number:number}>('item',{repo:ci(repo),number:oneOf(numbers)},{cols:['number','kind','state','merged']}))
  items.set(i.number,{kind:i.kind,state:i.state,merged:i.merged});
 // The live holds on the sources, with their visible conditions: from the slice and the items just read, nothing more.
 const sourceHolds=buildSourceHolds(slice,sources,{repo,scoped:inScope,kind:n=>items.get(n)?.kind??null});
 // A time a visible hold waits for is as visible as the hold: named in links too.
 const gates=new Set([...named,...facts.keys(),...sourceHolds.holds.flatMap(h=>h.conditions.filter(c=>c.kind==='time').map(c=>c.ref))]);
 const findings=new Map<number,{reported:number,new:number}>();
 const counted=traced.filter(id=>tasks.get(id)!.findings);
 if(counted.length){
  for(const f of db.find<{task:number}>('finding_report',{task:oneOf(counted)},{cols:['task']})){const c=findings.get(f.task)??{reported:0,new:0};c.reported++;findings.set(f.task,c)}
  for(const f of db.find<{first_task:number}>('finding',{first_task:oneOf(counted),repo:ci(repo)},{cols:['first_task']})){
   const c=findings.get(f.first_task)??{reported:0,new:0};c.new++;findings.set(f.first_task,c);
  }
 }

 // Drafts: every one the traced tasks' revision edges name (produces, continues, reviews, in that priority, revisionEdges),
 // on the goal's repository. All of them are read, whatever their number: the model alone caps the list (drafts_more), and
 // a task whose draft is past the cap still shows its draft, never a false unpublished. One query per table, no per-draft loop.
 type D={id:number,repo:string,number:number,state:string,pull_task:number|null,pull_url:string|null,published_rev:number|null};
 const draftIds=ids(traced.flatMap(id=>{const r=revisionEdges(slice.edges,id);return [...r.produces,...r.continues,...r.reviews].map(x=>x.draft)}));
 const ds=draftIds.length?db.find<D>('draft',{id:oneOf(draftIds),repo:ci(repo)},{cols:['id','repo','number','state','pull_task','pull_url','published_rev']}):[];
 // A draft's publishing task, linked or not, is read only in scope (on the goal's repository, not retired), and then only
 // its pull request's metadata: its id is never sent (see the header).
 const pullTasks=[...scopeOf(db,ids(ds.flatMap(d=>d.pull_task===null?[]:[d.pull_task])),repo).scoped];
 type P={id:number,pull_url:string|null,published_at:number|null,merged_at:number|null,closed_at:number|null};
 const pulls=new Map((pullTasks.length?db.find<P>('task',{id:oneOf(pullTasks),repo:ci(repo)},{cols:['id','pull_url','published_at','merged_at','closed_at']}):[]).map(p=>[p.id,p]));
 // What result.merged said, by task: of the traced tasks and of the in-scope publishing tasks; the newest of each.
 const merged=new Map<number,FlowMergedRow>();
 const mergedOf=ids([...traced.filter(id=>tasks.get(id)!.merged_at!==null),...[...pulls.values()].filter(p=>p.merged_at!==null).map(p=>p.id)]);
 if(mergedOf.length)for(const e of db.find<{subject:string,data:string}>('event',{type:'result.merged',subject:oneOf(mergedOf.map(String))},{order:'seq',cols:['subject','data']})){
  const d=parse(e.data);
  merged.set(Number(e.subject),{base:typeof d.base==='string'?d.base:null,default_branch:typeof d.default_branch==='string'?d.default_branch:null});
 }
 const R=GOAL_FLOW_LIMITS.revisions,K=GOAL_FLOW_LIMITS.decisions;
 const group=<T,>(rows:T[],key:(r:T)=>string|number)=>{const m=new Map<string|number,T[]>();for(const r of rows)(m.get(key(r))??m.set(key(r),[]).get(key(r))!).push(r);return m};
 const dsIds=ds.map(d=>d.id),subjects=[...new Set(ds.map(d=>`${d.repo}#${d.number}`))],rooms=[...new Set(ds.map(d=>itemRoom(d.repo,d.number)))];
 // The revisions' own attributes, newest first; who wrote each is the graph's produces edge, not read here.
 const revs=group(dsIds.length?db.find<{draft:number,n:number,attempt:number,refresh:number,created_at:number}>('draft_revision',{draft:oneOf(dsIds)},
  {order:[['n','desc']],cols:['draft','n','attempt','refresh','created_at']}):[],r=>r.draft);
 // Decisions on these drafts (draft.decided names each) and in their items' rooms, by their own subjects, newest first.
 const decided=group(subjects.length?db.find<{subject:string,ts:number,data:string}>('event',{type:'draft.decided',subject:oneOf(subjects)},{order:[['seq','desc']],cols:['subject','ts','data']}):[],e=>e.subject);
 const said=group(rooms.length?db.find<{subject:string,ts:number,data:string}>('event',{type:'decision.recorded',subject:oneOf(rooms)},{order:[['seq','desc']],cols:['subject','ts','data']}):[],e=>e.subject);
 const drafts=new Map<number,FlowDraftRow>();
 for(const d of ds){
  const p=d.pull_task===null?null:pulls.get(d.pull_task)??null;
  const pull:FlowPullRow|null=p?{pull_url:p.pull_url??d.pull_url,published_at:p.published_at,merged_at:p.merged_at,closed_at:p.closed_at,merged:merged.get(p.id)??null}:null;
  const mine=revs.get(d.id)??[];
  const ours=(decided.get(`${d.repo}#${d.number}`)??[]).map(e=>({ts:e.ts,d:parse(e.data)})).filter(e=>e.d.draft===d.id);
  const room=said.get(itemRoom(d.repo,d.number))??[];
  const decisions:FlowDecisionRow[]=[
   ...ours.slice(0,K).map(e=>({kind:'draft' as const,ts:e.ts,choice:e.d.choice,revision:e.d.revision,by:e.d.by})),
   ...room.slice(0,K).map(e=>({kind:'room' as const,ts:e.ts,by:parse(e.data).by}))];
  drafts.set(d.id,{id:d.id,repo:d.repo,number:d.number,state:d.state,pull_url:d.pull_url,published_rev:d.published_rev,pull,
   revisions_total:mine.length,revisions:mine.slice(0,R).map(({draft:_d,...r})=>r),decisions_total:ours.length+room.length,decisions});
 }

 return buildGoalFlow({goal:{key:goal.key,repo,criteria_revision:goal.criteria_revision,...goal.criteria===undefined?{}:{criteria:goal.criteria},past},past_asked:pastAsked.length,
  at:store.now(),linked,tasks,retired,scoped:inScope,graph:slice,gates,waits:{list:waits.waits,more:waits.waits_more},holds:{list:sourceHolds.holds,more:sourceHolds.holds_more},attempts,plans,items,findings,merged,drafts,shipped:shippedFor(repo),
  readiness:{on,tasks:readiness}});
}
