import {GOAL_FLOW_LIMITS,GOAL_FLOW_VERSION,type FlowAttempt,type FlowAttemptOutcome,type FlowAttempts,type FlowBlockers,type FlowCost,
 type FlowCostTotal,type FlowDecision,type FlowDelivery,type FlowDraft,type FlowLink,type FlowMerge,type FlowPlan,type FlowReview,
 type FlowReadiness,type FlowReadinessState,type FlowSourceHold,type FlowWait,type FlowReviewOutcome,type FlowSource,type FlowStage,type FlowTask,type FlowTaskState,type FlowTimeTotal,type GoalFlow} from './goal-flow-contract';
import {itemOf,itemRef,planOf,planRef,revisionRef,taskRef,type Ref} from './graph';

// The goal flow's read model (goal-flow-contract.ts): pure. It takes an authorized slice of the work graph (graph.ts) and
// the attributes of the vertices in it, as plain values, and projects the contract: no database, no clock, no I/O.
//
// Topology comes from the slice alone: which item a task works on, its parent, the plan that produced it, the revisions it
// produced, starts from or reviews, a draft's pull request, what blocks what. Nothing here reads a relationship out of an
// attribute (no task.parent, task.draft, plan.task or draft_revision.task): attributes say what a vertex is, keyed by the
// id its ref names. The one exception, said where it is: a task's own pull request, which the graph has no edge for yet.
// The model keeps to the goal itself, whatever the slice holds: a ref out of scope is neither named nor counted
// (see allowed).

type Limits={readonly [K in keyof typeof GOAL_FLOW_LIMITS]:number};

// ---- The refs: graph.ts's own, and those being added for goals, criteria and attempts ----

const taskRe=/^task:(\d{1,12})$/,revisionRe=/^revision:(\d{1,12})\/(\d{1,6})$/;
/** graph.ts keeps its task and revision parsers to itself; these read the refs it builds (taskRef, revisionRef). */
const taskIdOf=(ref:Ref)=>{const m=taskRe.exec(ref);return m?Number(m[1]):null};
const revisionAt=(ref:Ref)=>{const m=revisionRe.exec(ref);return m?{draft:Number(m[1]),n:Number(m[2])}:null};
/** Refs for what graph.ts is being given (goal, criterion, attempt vertices): the shapes assumed here, in one place. */
export const flowRefs={
 task:taskRef,item:itemRef,plan:planRef,revision:revisionRef,
 goal:(key:string):Ref=>`goal:${key}`,
 /** A criterion at the revision of the goal's criteria it belongs to: a reworded criterion is another vertex. */
 criterion:(key:string,criteriaRevision:number,index:number):Ref=>`criterion:${key}/${criteriaRevision}/${index}`,
 attempt:(task:number,n:number):Ref=>`attempt:${task}/${n}`,
};
const goalOf=(ref:Ref)=>/^goal:([a-z0-9][a-z0-9._-]{0,63})$/.exec(ref)?.[1]??null;
const criterionOf=(ref:Ref)=>{const m=/^criterion:([a-z0-9][a-z0-9._-]{0,63})\/(\d{1,15})\/(\d{1,2})$/.exec(ref);return m?{key:m[1]!,revision:Number(m[2]),index:Number(m[3])}:null};
const attemptOf=(ref:Ref)=>{const m=/^attempt:(\d{1,12})\/(\d{1,6})$/.exec(ref);return m?{task:Number(m[1]),n:Number(m[2])}:null};

// ---- The input ----

/** An edge of the graph slice: kind as graph.ts names it; derived: from the hub's tables (graph.ts, derived), else drawn.
 * Never its why or by: those are text and people, and are not read. */
export type FlowGraphEdge={from:Ref,to:Ref,kind:string,derived:boolean};
/** The slice of the work graph around the goal (FlowGraphBatch, goal-flow.ts): its edges, whether each vertex named is
 * open, and what holds each ref asked about back now. It may hold more than the goal's scope: the model keeps to it. */
export type GoalGraphSlice={edges:readonly FlowGraphEdge[],open:ReadonlyMap<Ref,boolean>,held_by:ReadonlyMap<Ref,readonly Ref[]>};

/** A task vertex's attributes: only the columns read here. writes: its role changes code (catalog.ts, kindOf). findings:
 * whether its project's findings record what its report finds (findings.ts: not for an internal task of the lead's). */
export type FlowTaskRow={id:number,repo:string,number:number,kind:string,role:string,writes:boolean,state:string,origin:string|null,priority:number,failures:number,
 created_at:number,ended_at:number|null,pull_url:string|null,published_at:number|null,merged_at:number|null,closed_at:number|null,
 verdict:string|null,stale_at:number|null,findings:boolean};
export type FlowAttemptRow={n:number,assigned_at:number,ended_at:number|null,outcome:string|null,input_tokens:number,output_tokens:number,
 cost_usd:number,checkout_failed_at:number|null,
 /** The readiness record (its n) the attempt started under; null or absent: none. */
 readiness?:number|null};
export type FlowPlanRow={repo:string,state:string,created_at:number,ended_at:number|null};
export type FlowItemRow={kind:string,state:string,merged:number};
/** What result.merged said of a task's pull request (item-events.ts): the branch it went into, and the default branch. */
export type FlowMergedRow={base:string|null,default_branch:string|null};
/** What became of a pull request Kinetic opened: the publishing task's columns, and its result.merged. */
export type FlowPullRow={pull_url:string|null,published_at:number|null,merged_at:number|null,closed_at:number|null,merged:FlowMergedRow|null};
export type FlowDecisionRow={kind:'draft'|'room',ts:number,choice?:unknown,revision?:unknown,by?:unknown};
/** A draft's attributes. Its revisions' writers are not here: they are the slice's produces edges. */
export type FlowDraftRow={id:number,repo:string,number:number,state:string,pull_url:string|null,published_rev:number|null,
 /** Its publishing task's pull request; null when it has none (or none on this hub). */
 pull:FlowPullRow|null,
 revisions_total:number,
 /** Newest first, as many as the adapter read. */
 revisions:{n:number,attempt:number,refresh:number,created_at:number}[],
 decisions_total:number,
 decisions:FlowDecisionRow[]};

export type FlowInput={
 /** criteria_revision: the revision of the goal's criteria its criterion refs are of; criteria: how many it has then.
  * past: the goal's own earlier criteria revisions, from its history, and how many criteria each had: of their criterion
  * refs, newest revision first, the first past_asked are in scope (historical). None given: only the current revision's are. */
 goal:{key:string,repo:string,criteria_revision:number,criteria?:number,past?:readonly {criteria_revision:number,criteria:number}[]},
 /** Of the past revisions' criterion refs, how many the adapter asked of the graph (newest revision first, each revision
  * in index order): those alone are in scope; the rest are neither named nor counted but in criteria_past.more. Not
  * given: all of them. */
 past_asked?:number,
 at:number,
 /** The gates (question:N, time:ISO) the caller put in scope: no other question or time ref is ever named. */
 gates?:ReadonlySet<Ref>,
 /** The waits (goal-flow-waits.ts) on the traced tasks, of gates in gates only, as built; none given: none. */
 waits?:{list:readonly FlowWait[],more:number},
 /** The live holds on the traced tasks' source items (goal-flow-waits.ts), as built; none given: none. */
 holds?:{list:readonly FlowSourceHold[],more:number},
 /** The linked task ids, in link order, as the caller authorized them. */
 linked:readonly number[],
 /** The linked tasks' attributes (any repository: the model keeps to the goal's). With scoped, only the traced ones'. */
 tasks:ReadonlyMap<number,FlowTaskRow>,
 retired:ReadonlySet<number>,
 /** The linked ids the adapter established in scope (on the goal's repository, not retired) from their id, repository and
  * retirement marker alone. Given, it is the scope: a task in it past limits.tasks needs no row (it is counted in
  * tasks_more and may be named by ref), and one not in it is out of scope whatever rows say. */
 scoped?:ReadonlySet<number>,
 graph:GoalGraphSlice,
 /** Every attempt of each task, any order. */
 attempts:ReadonlyMap<number,readonly FlowAttemptRow[]>,
 /** By plan id, for the plan refs in the slice. */
 plans:ReadonlyMap<number,FlowPlanRow>,
 /** The goal repository's items, by number. */
 items:ReadonlyMap<number,FlowItemRow>,
 findings:ReadonlyMap<number,{reported:number,new:number}>,
 merged:ReadonlyMap<number,FlowMergedRow>,
 /** By draft id, for the revision refs in the slice. */
 drafts:ReadonlyMap<number,FlowDraftRow>,
 /** Whether a record says the change for item number is in effect: true, false, or null when the hub keeps no such record for the repository. */
 shipped:(number:number)=>boolean|null,
 /** Readiness as the adapter read it (readiness.ts): on, whether the goal's project has the setting on now; tasks, of the
  * traced writers, by id. Not given: every task's readiness requirement is unknown. */
 readiness?:{on:boolean,tasks:ReadonlyMap<number,FlowReadinessRow>},
 limits?:Partial<Limits>,
};

/** A traced writer's readiness, as read. top: no subtask (readiness.ts, recorded). waits: for a queued one whose record is
 * not current, the hub's own evaluation (readiness.ts, unready), its labels only; null: it is not among those. record: its
 * own latest record (legacy: one without the agreed text, from before #561); null: none. */
export type FlowReadinessRow={top:boolean,
 waits:{state:string,changed:readonly string[],next:{act:string}|null,unsettled?:boolean}|null,
 record:{n:number,at:number,legacy:boolean}|null};

// ---- Values ----

const TASK_STATES=['open','assigned','waiting','done','superseded','abandoned','cancelled'] as const;
const OUTCOMES=['done','yield','lost','failed','cancelled','handoff'] as const;
const ORIGINS=['lead','operator','maintainer','rule','label-legacy','hub'] as const;
const PLAN_STATES=['planned','opened','cancelled','refused'] as const;
const CHOICES=['take-over','publish','close','set-aside'] as const;
const STAGES:readonly FlowStage[]=['plan','execution','review','verification','audit','retro','other'];
const REVIEW_OUTCOMES:readonly FlowReviewOutcome[]=['pending','not_completed','stale','approved','changes_requested','findings_reported','no_new_findings','commented','no_verdict'];
const LIVE=new Set(['open','assigned','waiting']);

const oneOf=<T extends string>(all:readonly T[],v:unknown):T|null=>typeof v==='string'&&(all as readonly string[]).includes(v)?v as T:null;
const whole=(v:unknown,min=0):number|null=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min?v:null;
const time=(v:unknown)=>whole(v,0);
const count=(v:unknown)=>whole(v,0)??0;
const usd=(v:number)=>Math.round(v*1e6)/1e6;
const same=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase();

/** The stage a role is, by name: a writer executes; the catalog's reading roles are what they say; a reading role of
 * one's own is a review where its name says so (review, code-review, requirements-review), else other. */
export function stageOf(role:string,writes:boolean):FlowStage{
 if(writes)return 'execution';
 if(role==='triage'||role==='design')return 'plan';
 if(role==='verify')return 'verification';
 if(role==='audit'||/^audit-/.test(role))return 'audit';
 if(role==='retro')return 'retro';
 if(role==='review'||/(^|-)review(-|$)/.test(role))return 'review';
 return 'other';
}

/** The pull request number in a GitHub address on repo; null for any other address (or none). */
export function pullNumber(url:string|null|undefined,repo:string):number|null{
 const m=typeof url==='string'?/^https:\/\/github\.com\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/pull\/(\d{1,9})$/.exec(url):null;
 return m&&same(m[1]!,repo)?Number(m[2]):null;
}

/** An attempt's cost: reported only when positive, finite and within the bound (0 is what the hub stores for none reported). */
export function costOf(v:unknown,limits:Pick<Limits,'attempt_usd'>=GOAL_FLOW_LIMITS):FlowCost{
 return typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=limits.attempt_usd?{usd:usd(v),state:'reported'}:{usd:null,state:'unreported'};
}

function attemptOfRow(task:number,r:FlowAttemptRow,L:Limits):FlowAttempt{
 const n=whole(r.n,1)??0,started=time(r.assigned_at)??0,ended=time(r.ended_at);
 const span=ended===null?null:ended-started;
 const outcome:FlowAttemptOutcome=ended===null&&r.outcome==null?'running':oneOf(OUTCOMES,r.outcome)??'unknown';
 return {ref:flowRefs.attempt(task,n),n,retry:Math.max(0,n-1),started_at:started,ended_at:ended,outcome,
  duration_ms:span!==null&&span>=0&&span<=L.attempt_ms?span:null,
  cost:costOf(r.cost_usd,L),tokens:{input:count(r.input_tokens),output:count(r.output_tokens)},checkout_failed:time(r.checkout_failed_at)!==null,
  readiness:whole(r.readiness,1)};
}
const emptyCost=():FlowCostTotal=>({usd:0,reported:0,unreported:0});
const emptyTime=():FlowTimeTotal=>({ms:0,known:0,running:0,unknown:0});
function addCost(t:FlowCostTotal,c:FlowCost){if(c.usd===null)t.unreported++;else{t.usd=usd(t.usd+c.usd);t.reported++}}
function addTime(t:FlowTimeTotal,a:FlowAttempt){if(a.ended_at===null)t.running++;else if(a.duration_ms===null)t.unknown++;else{t.ms+=a.duration_ms;t.known++}}

function attemptsOf(task:number,rows:readonly FlowAttemptRow[],failures:number,L:Limits):FlowAttempts{
 const all=rows.map(r=>attemptOfRow(task,r,L)).sort((a,b)=>a.n-b.n);
 const cost=emptyCost(),t=emptyTime();
 for(const a of all){addCost(cost,a.cost);addTime(t,a)}
 const list=all.slice(Math.max(0,all.length-L.attempts));
 return {total:all.length,retries:Math.max(0,all.length-1),failures,list,more:all.length-list.length,cost,time:t};
}

/** A pull request's merge as the hub recorded it. pull: its number, where known. */
export function mergeOf(p:FlowPullRow|null,pull:number|null):FlowMerge{
 const none={pull:null,published_at:null,merged_at:null,closed_at:null,base:null,to_default:null};
 if(!p||!p.pull_url)return {state:'unpublished',...none};
 const merged_at=time(p.merged_at),closed_at=time(p.closed_at);
 const base=merged_at!==null&&typeof p.merged?.base==='string'&&p.merged.base?p.merged.base:null;
 const def=merged_at!==null&&typeof p.merged?.default_branch==='string'&&p.merged.default_branch?p.merged.default_branch:null;
 return {state:merged_at!==null?'merged':closed_at!==null?'closed_unmerged':'open',pull,
  published_at:time(p.published_at),merged_at,closed_at:merged_at!==null?null:closed_at,base,to_default:base!==null&&def!==null?base===def:null};
}
const fixed=(state:FlowMerge['state']):FlowMerge=>({state,pull:null,published_at:null,merged_at:null,closed_at:null,base:null,to_default:null});

/** Delivery is never claimed: at most, a merged item's number is named in this hub's release notes, which does not prove
 * that this merge is what shipped. */
function deliveryOf(m:FlowMerge,number:number|null,shipped:(n:number)=>boolean|null):FlowDelivery{
 if(m.state==='not_applicable'||m.state==='via_draft')return {state:m.state};
 return {state:m.state==='merged'&&number!==null&&number>0&&shipped(number)===true?'named_in_release_notes':'not_recorded'};
}

/** The revisions a task's edges name, by kind: produces, continues, reviews, the derived edges alone where there are any
 * (graph.ts's own records win over an edge someone drew). The one source of which draft a task is on, for the adapter
 * (what drafts to read) and the model alike. */
export function revisionEdges(edges:readonly FlowGraphEdge[],task:number):Record<'produces'|'continues'|'reviews',{ref:Ref,draft:number,n:number}[]>{
 const ref=taskRef(task);
 const of=(kind:string)=>{
  const all=edges.filter(e=>e.from===ref&&e.kind===kind&&revisionAt(e.to)),derived=all.filter(e=>e.derived);
  return [...new Set((derived.length?derived:all).map(e=>e.to))].map(r=>({ref:r,...revisionAt(r)!}));
 };
 return {produces:of('produces'),continues:of('continues'),reviews:of('reviews')};
}

function decisionOf(d:FlowDecisionRow):FlowDecision{
 const by=d.by&&typeof d.by==='object'?d.by as Record<string,unknown>:{};
 const who=by.kind==='person'||by.kind==='operator'||by.kind==='lead'||by.kind==='hub'?by.kind
  :by.kind==='brain'?'lead':typeof by.login==='string'?'person':'unknown';
 return {kind:d.kind,at:time(d.ts)??0,choice:d.kind==='draft'?oneOf(CHOICES,d.choice):null,revision:d.kind==='draft'?whole(d.revision,1):null,by:who};
}

const READINESS_STATES:readonly FlowReadinessState[]=['current','missing','outdated','question','answered'];
const NOT_EVALUATED={state:null,needed:null,changed:[],next:null,unsettled:false} as const;
/** A task's readiness from what the adapter read: nothing is worked out here. A queued required writer absent from the
 * hub's waiting writers is current, as readiness.ts's unready lists every one that is not; any other task's state is not
 * evaluated (null). next never names who was asked, only that someone was. */
export function readinessFor(t:Pick<FlowTaskRow,'id'|'writes'|'state'>,r:FlowInput['readiness']):FlowReadiness{
 if(!r)return {requirement:'unknown',...NOT_EVALUATED,changed:[],record:null};
 if(!t.writes)return {requirement:'not_applicable',...NOT_EVALUATED,changed:[],record:null};
 const row=r.tasks.get(t.id);
 if(!row)return {requirement:'unknown',...NOT_EVALUATED,changed:[],record:null};
 if(!row.top)return {requirement:'not_applicable',...NOT_EVALUATED,changed:[],record:null};
 const n=whole(row.record?.n,1);
 const record=n===null?null:{n,at:time(row.record!.at)??0,legacy:row.record!.legacy===true};
 if(!r.on||t.state!=='open')return {requirement:r.on?'required':'off',...NOT_EVALUATED,changed:[],record};
 const w=row.waits;
 if(!w)return {requirement:'required',state:'current',needed:false,changed:[],next:null,unsettled:false,record};
 const state=oneOf(READINESS_STATES,w.state);
 // Said to wait, in a state this contract does not name: not evaluated, rather than guessed.
 if(state===null||state==='current')return {requirement:'required',...NOT_EVALUATED,changed:[],record};
 const act=w.next?.act;
 return {requirement:'required',state,needed:true,changed:w.changed.filter((x):x is string=>typeof x==='string'),
  next:act==='confirm'?{act:'confirm',by:'lead_or_operator'}:act==='answer'?{act:'answer',by:'asked'}:null,unsettled:w.unsettled===true,record};
}

/** The goal's earlier criteria revisions as given: whole, below the current one, each once (the first given wins), newest
 * first, each with at most `most` criteria. The adapter asks their refs in this order; the model scopes by it. */
export function pastRevisions(past:readonly {criteria_revision:number,criteria:number}[]|undefined,current:number,most=20):{criteria_revision:number,criteria:number}[]{
 const out=new Map<number,number>();
 for(const p of past??[]){
  const r=whole(p?.criteria_revision,1),n=whole(p?.criteria,0);
  if(r!==null&&n!==null&&r<current&&!out.has(r))out.set(r,Math.min(most,n));
 }
 return [...out].sort((a,b)=>b[0]-a[0]).map(([criteria_revision,criteria])=>({criteria_revision,criteria}));
}

/** The goal flow of input: see goal-flow-contract.ts. */
export function buildGoalFlow(input:FlowInput):GoalFlow{
 const L:Limits={...GOAL_FLOW_LIMITS,...input.limits};
 const {repo,key}=input.goal,lower=repo.toLowerCase();
 const seen=new Set<number>(),authorized=new Set<number>(),shown:FlowTaskRow[]=[];
 let beyond=0;
 for(const id of input.linked){
  if(seen.has(id))continue;
  seen.add(id);
  const t=input.tasks.get(id);
  // Out of scope (not on this hub, another repository, retired): absent, and not counted.
  if(input.scoped?!input.scoped.has(id):!t||!same(t.repo,repo)||input.retired.has(id))continue;
  // In scope past limits.tasks: counted, and may be named by ref (links, parent, a revision's writer); no row is needed.
  if(shown.length>=L.tasks){authorized.add(id);beyond++;continue}
  // Traced: its row, and on the goal's repository (a row that disagrees with the scope is left out, not trusted).
  if(!t||!same(t.repo,repo)||input.retired.has(id))continue;
  authorized.add(id);
  shown.push(t);
 }

 const gates=input.gates??new Set<Ref>(),revision=input.goal.criteria_revision,criteria=input.goal.criteria;
 // The goal's own earlier criteria revisions, from the history the caller selected: their criteria are historical
 // vertices of this goal, named by evidence cleared or replaced (evidence-past), was-part-of and continues edges.
 const past=pastRevisions(input.goal.past,revision),pastTotal=past.reduce((n,p)=>n+p.criteria,0);
 const pastAsked=Math.min(pastTotal,whole(input.past_asked,0)??pastTotal);
 /** Per earlier revision, how many of its criteria (from index 0) are in scope: the asked ones, newest revision first. */
 const pastCount=new Map<number,number>();
 {let left=pastAsked;for(const p of past){const n=Math.min(left,p.criteria);if(n>0)pastCount.set(p.criteria_revision,n);left-=n}}
 /** Whether a ref is in scope: the goal's tasks (linked, on its repository, not retired) and the attempts the hub has of
  * them, the goal's repository's items, plans, drafts, holds and checks, the goal and its criteria at its criteria
  * revision and at its earlier criteria revisions (past, as its history has them), and the gates the caller named.
  * Nothing else: another repository's vertex, a task not linked or retired, the lead's notes, another goal's criterion, a
  * criterion of a revision this goal's history does not have, past its count or not asked (criteria_past.more), a
  * question or time nobody put in scope. */
 function allowed(ref:Ref):boolean{
  const t=taskIdOf(ref);if(t!==null)return authorized.has(t);
  const i=itemOf(ref);if(i&&ref.startsWith('item:'))return i.repo===lower;
  const p=planOf(ref);if(p!==null){const r=input.plans.get(p);return !!r&&same(r.repo,repo)}
  const v=revisionAt(ref);if(v){const d=input.drafts.get(v.draft);return !!d&&same(d.repo,repo)}
  // An attempt the hub has a row of; or attempt:TASK/0, a report completed without a run (review_complete), which has no
  // row and is there only as the graph says it is (the private reader names it while its task is done with that report,
  // or once a goal recorded it).
  const a=attemptOf(ref);if(a)return authorized.has(a.task)&&(a.n===0?input.graph.open.has(ref):(input.attempts.get(a.task)??[]).some(r=>r.n===a.n));
  const g=goalOf(ref);if(g!==null)return g===key;
  const c=criterionOf(ref);if(c)return c.key===key&&(c.revision===revision?c.index<(criteria??0):c.index<(pastCount.get(c.revision)??0));
  const gate=/^(hold|checks):(.+)#\d{1,9}$/.exec(ref);if(gate)return gate[2]===lower;
  return gates.has(ref)&&(/^question:\d{1,15}$/.test(ref)||/^time:\S{1,40}$/.test(ref));
 }

 // The slice, indexed once. One edge found twice (around two vertices, or both drawn and derived) is one edge: derived if
 // any copy was, drawn if any copy was (links say drawn then).
 type Seen=FlowGraphEdge&{drawn:boolean};
 const byKey=new Map<string,Seen>();
 for(const e of input.graph.edges){
  const k=`${e.from}\n${e.to}\n${e.kind}`,had=byKey.get(k);
  if(had){had.derived||=!!e.derived;had.drawn||=!e.derived}else byKey.set(k,{from:e.from,to:e.to,kind:e.kind,derived:!!e.derived,drawn:!e.derived});
 }
 const edges:Seen[]=[...byKey.values()],fromIx=new Map<Ref,Seen[]>(),toIx=new Map<Ref,Seen[]>();
 for(const e of edges){(fromIx.get(e.from)??fromIx.set(e.from,[]).get(e.from)!).push(e);(toIx.get(e.to)??toIx.set(e.to,[]).get(e.to)!).push(e)}
 /** The other ends of a vertex's edges of a kind that pass keep: the derived ones alone where there are any, so what the
  * hub's own records say (a task's item, parent and plan, a draft's pull request) wins over an unrelated edge someone drew. */
 const pick=(es:Seen[],end:'from'|'to',keep:(r:Ref)=>boolean)=>{const all=es.filter(e=>keep(e[end])),d=all.filter(e=>e.derived);return (d.length?d:all).map(e=>e[end])};
 const out=(ref:Ref,kind:string,keep:(r:Ref)=>boolean=()=>true)=>pick((fromIx.get(ref)??[]).filter(e=>e.kind===kind),'to',keep);
 const into=(ref:Ref,kind:string,keep:(r:Ref)=>boolean=()=>true)=>pick((toIx.get(ref)??[]).filter(e=>e.kind===kind),'from',keep);
 /** What holds a vertex back now: what the graph says does (held_by), and the open sources of the blocks edges it derived. */
 function blockers(ref:Ref):FlowBlockers{
  const all=[...new Set([...input.graph.held_by.get(ref)??[],...edges.filter(e=>e.to===ref&&e.kind==='blocks'&&e.derived&&input.graph.open.get(e.from)===true).map(e=>e.from)])];
  const mine=all.filter(allowed),refs=mine.slice(0,L.blockers);
  return {refs,more:mine.length-refs.length};
 }

 // Each task's place in the graph, from its edges.
 type Placed={source:Ref|null,draft:number|null,produced:number|null,continues:number|null,reviews:{ref:Ref,draft:number,revision:number}|null};
 const placed=new Map<number,Placed>();
 for(const t of shown){
  const ref=taskRef(t.id);
  const source=out(ref,'part-of',r=>t.number>0&&r===itemRef(t.repo,t.number))[0]??null;
  const named=revisionEdges(edges,t.id),ok=(x:{ref:Ref})=>allowed(x.ref);
  const made=named.produces.filter(ok).sort((a,b)=>b.n-a.n)[0],from=named.continues.find(ok),read=named.reviews.find(ok);
  const draft=(made??from??read)?.draft??null;
  placed.set(t.id,{source,draft,produced:made&&made.draft===draft?made.n:null,continues:from&&from.draft===draft?from.n:null,
   reviews:read?{ref:read.ref,draft:read.draft,revision:read.n}:null});
 }

 // Drafts: those the shown tasks' revisions are of, in task order. A draft's item: the item its writers and reviewers work
 // on (their part-of edges); its pull request: the fixes edge into that item.
 const draftIds:number[]=[];
 for(const t of shown){const d=placed.get(t.id)!.draft;if(d!==null&&input.drafts.has(d)&&!draftIds.includes(d))draftIds.push(d)}
 const draftItem=new Map<number,Ref|null>();
 for(const id of draftIds){
  const d=input.drafts.get(id)!,want=itemRef(d.repo,d.number);
  // The graph's item for it, and the draft's own number agreeing with it.
  draftItem.set(id,shown.some(t=>placed.get(t.id)!.draft===id&&placed.get(t.id)!.source===want)?want:null);
 }
 function draftPull(id:number):number|null{
  const item=draftItem.get(id);
  if(!item)return null;
  const pulls=into(item,"fixes",r=>r.startsWith("item:")&&allowed(r)).map(r=>itemOf(r)!.number);
  if(pulls.length===1)return pulls[0]!;
  const said=pullNumber(input.drafts.get(id)!.pull_url,repo);
  return said!==null&&pulls.includes(said)?said:null;
 }
 // What became of each draft's pull request: of every draft the tasks are on, listed or past limits.drafts.
 const draftMerge=new Map(draftIds.map(id=>{
  const d=input.drafts.get(id)!,pull=draftPull(id);
  const merge:FlowMerge=d.pull?mergeOf({...d.pull,pull_url:d.pull.pull_url??d.pull_url},pull)
   :d.pull_url||d.state==='published'?{...fixed('unknown'),pull}:mergeOf(null,null);
  return [id,merge];
 }));
 const drafts=draftIds.slice(0,L.drafts).map((id):FlowDraft=>{
  const d=input.drafts.get(id)!;
  const revs=[...d.revisions].sort((a,b)=>b.n-a.n).slice(0,L.revisions).reverse().map(r=>{
   const ref=revisionRef(id,r.n);
   const writer=into(ref,'produces',r=>{const x=taskIdOf(r);return x!==null&&authorized.has(x)}).map(taskIdOf)[0]??null;
   return {ref,n:r.n,task:writer,attempt:count(r.attempt),refresh:r.refresh===1,created_at:time(r.created_at)??0};
  });
  const decs=[...d.decisions].sort((a,b)=>b.ts-a.ts).slice(0,L.decisions).map(decisionOf);
  const total=Math.max(count(d.revisions_total),revs.length),dtotal=Math.max(count(d.decisions_total),decs.length);
  const merge=draftMerge.get(id)!;
  return {id,item:draftItem.get(id)??null,number:d.number,state:oneOf(['open','published','closed'] as const,d.state)??'unknown',
   revisions_total:total,revisions:revs,revisions_more:total-revs.length,published_revision:whole(d.published_rev,1),
   decisions:decs,decisions_more:dtotal-decs.length,merge,delivery:deliveryOf(merge,d.number,input.shipped)};
 });

 const tasks=shown.map((t):FlowTask=>{
  const ref=taskRef(t.id),p=placed.get(t.id)!;
  const at=p.source?itemOf(p.source):null,mine=!!at&&allowed(p.source!);
  const number=mine?at!.number:null;
  const item=number?input.items.get(number):undefined;
  // The project as a whole (task.number 0): the graph gives no edge to item #0 (graph.ts), so the task's own number says it.
  // A task on an item whose edge is missing stays unknown.
  const wide=!p.source&&t.number===0;
  const kind:FlowSource['kind']=wide||mine&&number===0?'internal':!mine?'unknown':(item?.kind??t.kind)==='pr'?'pr':'issue';
  const source:FlowSource={ref:mine?p.source:null,kind,number:kind==='internal'?null:number,
   item_state:item&&(item.state==='open'||item.state==='closed')?item.state:'unknown',
   item_merged:kind==='pr'&&item&&item.kind==='pr'?item.merged===1:null,
   blocked_by:mine&&number?blockers(p.source!):{refs:[],more:0}};
  const rows=input.attempts.get(t.id)??[];
  const attempts=attemptsOf(t.id,rows,count(t.failures),L);
  const created=time(t.created_at)??0;
  const starts=rows.map(a=>time(a.assigned_at)).filter((x):x is number=>x!==null);
  const firstAt=starts.length?Math.min(...starts):null;
  const planId=into(ref,'produces',r=>planOf(r)!==null&&allowed(r)).map(planOf)[0]??null;
  const pr=planId===null?null:input.plans.get(planId)!;
  const plan:FlowPlan|null=pr?{ref:planRef(planId!),id:planId!,state:oneOf(PLAN_STATES,pr.state)??'unknown',created_at:time(pr.created_at),ended_at:time(pr.ended_at)}:null;
  const parent=out(ref,'part-of',r=>{const x=taskIdOf(r);return x!==null&&authorized.has(x)}).map(taskIdOf)[0]??null;
  const d=p.draft!==null?input.drafts.get(p.draft):undefined;
  const revision=d?t.writes?p.produced:p.reviews?.revision??null:null;
  const published=d?whole(d.published_rev,1):null;
  const verdict=oneOf(['approve','changes','comment'] as const,t.verdict);
  const found=t.findings?{reported:count(input.findings.get(t.id)?.reported),new:count(input.findings.get(t.id)?.new)}:null;
  const review:FlowReview|null=t.writes?null:{verdict,findings:found,target:p.reviews,
   outcome:LIVE.has(t.state)?'pending'
    :t.state!=='done'?'not_completed'
    :time(t.stale_at)!==null?'stale'
    :verdict==='approve'?'approved'
    :verdict==='changes'?'changes_requested'
    :found&&found.new>0?'findings_reported'
    :verdict==='comment'?found?'no_new_findings':'commented'
    :'no_verdict'};
  // A task's own pull request: the graph has no edge from a task to the pull request it opened, so task.pull_url (an
  // attribute) says it, and only its number on the goal's repository leaves. A draft writer's pull request that is the
  // draft's (the task that published it, publish.ts) is the draft's merge: via_draft, not counted twice. A writer with
  // neither (a correction pushed to an existing pull request, a draft writer not linked yet) is unknown, not unpublished.
  const own=t.pull_url?pullNumber(t.pull_url,repo):null,draftPr=d?draftMerge.get(d.id)?.pull??pullNumber(d.pull_url,repo):null;
  const merge:FlowMerge=d&&t.writes&&(!t.pull_url||own!==null&&own===draftPr)?fixed('via_draft')
   :t.pull_url?mergeOf({pull_url:t.pull_url,published_at:t.published_at,merged_at:t.merged_at,closed_at:t.closed_at,merged:input.merged.get(t.id)??null},own)
   :kind==='internal'||!t.writes?fixed('not_applicable')
   :fixed('unknown');
  return {ref,id:t.id,role:t.role,stage:stageOf(t.role,t.writes),writes:t.writes,parent,origin:oneOf(ORIGINS,t.origin),
   state:oneOf(TASK_STATES,t.state)??'unknown' as FlowTaskState,ended_at:time(t.ended_at),source,
   queue:{created_at:created,priority:Number.isSafeInteger(t.priority)?t.priority:0,plan,first_started_at:firstAt,wait_ms:firstAt!==null&&firstAt>=created?firstAt-created:null},
   attempts,blocked_by:blockers(ref),review,
   draft:d?{id:d.id,revision,starts_from:t.writes?p.continues:null,in_published:revision===null?null:published===null?false:revision<=published}:null,
   merge,delivery:deliveryOf(merge,kind==='internal'?null:number,input.shipped),readiness:readinessFor(t,input.readiness)};
 });

 // The slice's edges with both ends in scope, as they are; the others are not sent, nor counted. The current ones first,
 // in slice order; then the historical ones (a past kind, was-part-of or evidence-past, or an end a criterion of an earlier
 // revision), newest revision first: past limits.links, history is what is left out, never the goal as it is now.
 const pastOf=(e:Seen)=>{
  let r=/^was-|-past$/.test(e.kind)?0:-1;
  for(const end of [e.from,e.to]){const c=criterionOf(end);if(c&&c.revision!==revision)r=Math.max(r,c.revision)}
  return r;
 };
 const mineEdges=edges.filter(e=>allowed(e.from)&&allowed(e.to)).map((e,i)=>({e,i,r:pastOf(e)}))
  .sort((a,b)=>(a.r<0?0:1)-(b.r<0?0:1)||b.r-a.r||a.i-b.i).map(x=>x.e);
 const links:FlowLink[]=mineEdges.slice(0,L.links).map(e=>({from:e.from,to:e.to,kind:e.kind,drawn:e.drawn}));

 const cost=emptyCost(),t=emptyTime();
 const by_stage=Object.fromEntries(STAGES.map(s=>[s,0])) as Record<FlowStage,number>;
 const reviews=Object.fromEntries(REVIEW_OUTCOMES.map(s=>[s,0])) as Record<FlowReviewOutcome,number>;
 let attemptsN=0,retries=0;
 // Merged pull requests, each once by number (a task's and its draft's may be one), else by who names it.
 const prs=new Map<string,boolean>();
 const tally=(m:FlowMerge,named:boolean,who:string)=>{if(m.state!=='merged')return;const k=m.pull!==null?`pull:${m.pull}`:who;prs.set(k,(prs.get(k)??false)||named)};
 for(const x of tasks){
  cost.usd=usd(cost.usd+x.attempts.cost.usd);cost.reported+=x.attempts.cost.reported;cost.unreported+=x.attempts.cost.unreported;
  for(const k of ['ms','known','running','unknown'] as const)t[k]+=x.attempts.time[k];
  attemptsN+=x.attempts.total;retries+=x.attempts.retries;by_stage[x.stage]++;if(x.review)reviews[x.review.outcome]++;
  tally(x.merge,x.delivery.state==='named_in_release_notes',x.ref);
 }
 for(const id of draftIds){const m=draftMerge.get(id)!,n=input.drafts.get(id)!.number;tally(m,deliveryOf(m,n,input.shipped).state==='named_in_release_notes',`draft:${id}`)}
 const merged=prs.size,named_in_release_notes=[...prs.values()].filter(Boolean).length;
 const drafts_more=draftIds.length-drafts.length,links_more=mineEdges.length-links.length;
 const criteria_past={revisions:past.length,asked:pastAsked,more:pastTotal-pastAsked};
 const waits=[...input.waits?.list??[]].filter(w=>gates.has(w.ref)),waits_more=input.waits?.more??0;
 const holds=[...input.holds?.list??[]].filter(h=>allowed(h.ref)),holds_more=input.holds?.more??0;
  // Nested cuts count too: a wait that lists only some of the tasks it holds, a hold only some of its tasks or conditions,
 // a task or its source only some of what holds it. A flow that lists every top-level entry can still be cut inside one.
 const truncated=beyond>0||drafts_more>0||links_more>0||criteria_past.more>0||waits_more>0||holds_more>0
  ||tasks.some(x=>x.attempts.more>0||x.blocked_by.more>0||x.source.blocked_by.more>0)
  ||drafts.some(d=>d.revisions_more>0||d.decisions_more>0)
  ||waits.some(w=>w.holds_more>0)||holds.some(h=>h.tasks_more>0||h.conditions_more>0);
 return {v:GOAL_FLOW_VERSION,goal:{key,repo,ref:flowRefs.goal(key),criteria_revision:revision},at:input.at,tasks,tasks_more:beyond,drafts,drafts_more,
  links,links_more,criteria_past,waits,waits_more,holds,holds_more,
  totals:{tasks:tasks.length,attempts:attemptsN,retries,cost,time:t,by_stage,reviews,merged,named_in_release_notes,delivered:null,
   readiness_needed:tasks.filter(x=>x.readiness.needed===true).length},truncated};
}
