import {goalKey,goalLimits,GOAL_STATUSES,GoalError,goalLedger,type GoalStatus} from './goals';
import {goalFlow,type GoalFlow} from './goal-flow';
import {goalWaitAuthority} from './goal-flow-waits';
import {privateGraph} from './private-graph';
import type {Store} from './store';
import type {Who} from './access';

// The goal application service: one client-neutral boundary for everything a goal is asked for.
//
//  - The lead keeps goals (create, update) and reads them (get, list): what goal_create, goal_update, goal_get and
//    goal_list answer over MCP, passed straight through to the goal ledger (goals.ts), which owns every rule: the
//    required revision and its replay, verdicts, findings, next_actor, criteria_revision and completion on accepted,
//    fresh evidence. The service adds no state, no events and no revision check of its own.
//  - The advisor reads them (get, list) and changes none.
//  - A person signed in on the board, operator or maintainer of a goal's repository, reads the private projection
//    (viewerGoals): what GET /private/v1/goals answers (goal-board.ts), scope, partial and truncation as there, with
//    verdict, finding, next_actor and criteria_revision as the ledger keeps them; and, for one goal selected on its
//    repository, the goal's flow (goalFlow: goal-flow.ts over the private reader, private-graph.ts, scoped to that repository).
//
// It knows no transport: no Request, no MCP caller, no GitHub. The caller resolves who is asking (a token's scope, a
// board session whose CSRF token it checked) into a GoalActor; whether a person maintains a repository comes from the
// injected viewer authority (access.ts in the hub, a fake in tests). Refusals are GoalServiceError with a code the
// transport turns into its own (an MCP ToolError, an HTTP status), its message as the transport tells it today.
//
// Writes are synchronous: the role is checked and the ledger's write (one store.write, where the ledger compares the
// revision and emits) runs with no await between them.
//
// Old goals: a ledger or history without criteria_revision, next_actor, verdict or finding reads as criteria_revision
// 1, no next actor, and unassessed evidence (verdict and finding null).

export type GoalActor=
 |{kind:'brain',name:string,scope:string}   // a token (TokenScope: lead, advisor, operator)
 |{kind:'person',login:string,account:number|null}   // a board session, already authenticated by the transport
 |{kind:'agent'}
 |{kind:'anonymous'};

/** The operator at this machine's terminal, trusted because it reaches the hub's database itself: kinetic-hub's admin
 * commands (admin.ts), in the process that holds the database's lock or through the running hub's admin socket, which
 * the hub's user alone can open. Not a GoalActor: no transport maps a caller to it, so no request, token, session or
 * header can claim it, and every method that takes a GoalActor refuses anything shaped like it. Only localDbOperator()
 * makes one, and only one it made is honoured: an object of the same shape (parsed JSON, a copy) is refused. */
declare const localBrand:unique symbol;
export type LocalDbOperator={readonly kind:'local-db-operator',readonly [localBrand]:true};
const issued=new WeakSet<object>();
/** For admin.ts alone, which the kinetic-hub command and the hub's admin socket run. */
export function localDbOperator():LocalDbOperator{
 const o=Object.freeze({kind:'local-db-operator'}) as LocalDbOperator;
 issued.add(o);
 return o;
}

export type GoalServiceCode='unauthenticated'|'forbidden'|'invalid'|'not_found'|'conflict'|'unavailable';
export class GoalServiceError extends Error{
 constructor(readonly code:GoalServiceCode,message:string){super(message);this.name='GoalServiceError'}
}
const fail=(code:GoalServiceCode,message:string)=>new GoalServiceError(code,message);
/** The ledger's refusals, by what they say: an unknown goal, a revision that moved, or anything else asked wrongly. */
function fromLedger(e:unknown):never{
 if(e instanceof GoalError){
  const m=e.message;
  throw fail(/^No goal /.test(m)?'not_found':/ is at revision \d+, not \d+/.test(m)?'conflict':'invalid',m);
 }
 throw e;
}
const guarded=<T>(f:()=>T):T=>{try{return f()}catch(e){return fromLedger(e)}};

// As goals.ts (GOAL_VERDICTS, GOAL_ACTORS, goalLimits.finding) names them; stated here so the projection also reads a
// ledger from before them.
export const VERDICTS=['accepted','partial','rejected'] as const;
export type Verdict=typeof VERDICTS[number];
export const NEXT_ACTORS=['lead','advisor','person','worker'] as const;
export type NextActor=typeof NEXT_ACTORS[number];
/** The longest finding, in Unicode characters (code points). */
export const FINDING_MAX=goalLimits.finding;

// Control characters a finding never has: C0 (newlines and tabs included), DEL, C1, bidirectional controls and the
// line and paragraph separators. A finding is one line shown to maintainers.
const FINDING_CONTROLS_ALL=/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;
// ---- What leaves for the board: the private projection (moved from goal-board.ts) -------------------------------

export const evidenceStates=['missing','valid','stale'] as const;
export type EvidenceState=typeof evidenceStates[number];
/** One criterion's evidence as the board sees it: whether it holds, on which task and attempt, and, only while it holds,
 * the lead's verdict and finding (null: unassessed). Never the reason, the report, its digest or why it went stale. */
export type CriterionEvidence={state:EvidenceState,task:number|null,attempt:number|null,verdict:Verdict|null,finding:string|null};
export type GoalView={
 key:string,repo:string,title:string,criteria:string[],priority:number,
 criteria_revision:number,   // the revision the criteria last changed at (1 as created): a criterion is (key, criteria_revision, index)
 evidence:CriterionEvidence[],   // one per criterion sent, in the same order
 evidence_count:Record<EvidenceState,number>,   // over every criterion, sent or not
 done_stale:boolean,   // done, yet some criterion's evidence no longer holds (stale, or none)
 status:GoalStatus,next:string,blocker:string,
 next_actor:NextActor|null,   // who the next step waits on, as the ledger keeps it; null on a done goal
 criteria_more:number,
 tasks:number[],tasks_more:number,
 budget:number,used:number,full:boolean,
 updated_at:number,progress_at:number|null,revision:number,
};
export type GoalsAnswer={scope:'operator'|'maintainer',repo:string|null,goals:GoalView[],more:number,partial:{repos:number}|null,at:number};
export const viewLimits={goals:200,title:200,text:500,criteria:goalLimits.criteria,criterion:goalLimits.criterion,tasks:50,finding:FINDING_MAX} as const;
/** The most repositories one read asks about for a maintainer. */
export const ACL_REPOS=100;
const repoPattern=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const clipText=(v:unknown,max:number)=>{
 if(typeof v!=='string')return '';
 const c=[...v.replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/g,' ').replace(/\n{3,}/g,'\n\n').trim()];
 return c.length>max?c.slice(0,max-1).join('').trimEnd()+'…':c.join('');
};
/** A finding as shown: one line, none of the controls above, at most FINDING_MAX characters (a cut one ends in an ellipsis). */
export function findingLine(v:unknown):string{
 if(typeof v!=='string')return '';
 const c=[...v.replace(FINDING_CONTROLS_ALL,' ').replace(/\s+/g,' ').trim()];
 return c.length>FINDING_MAX?c.slice(0,FINDING_MAX-1).join('').trimEnd()+'…':c.join('');
}
const wholeOut=(v:unknown,min=0)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min?v:null;
function evidenceView(e:unknown):CriterionEvidence{
 const none={state:'missing' as const,task:null,attempt:null,verdict:null,finding:null};
 if(!e||typeof e!=='object')return none;
 const x=e as Record<string,unknown>,task=wholeOut(x.task,1),attempt=wholeOut(x.attempt,0);
 if(task===null||attempt===null)return none;
 // Only a record that says plainly it holds is valid; a verdict or finding on stale evidence never leaves.
 if(x.stale!==null)return {state:'stale',task,attempt,verdict:null,finding:null};
 const verdict=VERDICTS.find(v=>v===x.verdict)??null;
 return {state:'valid',task,attempt,verdict,finding:verdict?findingLine(x.finding)||null:null};
}
/** The one place a goal becomes what leaves for the board; null for one not whole enough to show. */
export function goalView(g:unknown):GoalView|null{
 if(!g||typeof g!=='object')return null;
 const x=g as Record<string,unknown>;
 const key=typeof x.key==='string'&&!/[\u0000-\u001f\u007f\u2028\u2029]/.test(x.key)?clipText(x.key,120):'';
 if(!key||key!==x.key||typeof x.repo!=='string'||!repoPattern.test(x.repo))return null;
 const status=GOAL_STATUSES.find(s=>s===x.status);
 const updated=wholeOut(x.updated_at,0),revision=wholeOut(x.revision,0);
 if(!status||updated===null||revision===null)return null;
 const tasks=Array.isArray(x.tasks)?[...new Set(x.tasks.filter(t=>wholeOut(t,1)!==null) as number[])]:[];
 const budget=wholeOut(x.budget,0)??0,progress=wholeOut(x.progress_at,1);
 // Each criterion kept with its own evidence (by index), so dropping or clipping one never shifts another's onto it.
 const ev=Array.isArray(x.evidence)?x.evidence:[];
 const pairs=(Array.isArray(x.criteria)?x.criteria:[]).map((c,i)=>({c:clipText(c,viewLimits.criterion),e:evidenceView(ev[i])})).filter(p=>p.c);
 const count:Record<EvidenceState,number>={missing:0,valid:0,stale:0};
 for(const p of pairs)count[p.e.state]++;
 const sent=pairs.slice(0,viewLimits.criteria);
 return {
  key,repo:x.repo,title:clipText(x.title,viewLimits.title)||key,
  criteria:sent.map(p=>p.c),criteria_more:Math.max(0,pairs.length-viewLimits.criteria),
  criteria_revision:wholeOut(x.criteria_revision,1)??1,
  evidence:sent.map(p=>p.e),evidence_count:count,done_stale:status==='done'&&count.valid<pairs.length,
  priority:typeof x.priority==='number'&&Number.isFinite(x.priority)?x.priority:0,
  status,next:clipText(x.next,viewLimits.text),blocker:status==='blocked'||status==='paused'?clipText(x.blocker,viewLimits.text):'',
  next_actor:status==='done'?null:NEXT_ACTORS.find(n=>n===x.next_actor)??null,
  tasks:tasks.slice(0,viewLimits.tasks),tasks_more:Math.max(0,tasks.length-viewLimits.tasks),budget,used:tasks.length,full:tasks.length>=budget,
  updated_at:updated,progress_at:progress,revision,
 };
}
const statusOrder:Record<GoalStatus,number>={blocked:0,active:1,paused:2,done:3};
/** By repository, then blocked, active, paused, done, then priority (higher first), then key. */
export const viewOrder=(a:GoalView,b:GoalView)=>
 a.repo.toLowerCase().localeCompare(b.repo.toLowerCase())||statusOrder[a.status]-statusOrder[b.status]||b.priority-a.priority||a.key.localeCompare(b.key);

// ---- The service ----------------------------------------------------------------------------------------------------

/** Whether a person may read a repository's goals: access.ts in the hub (Pick<Access, ...>); a fake in tests. */
export type GoalViewerAuthority={
 operator(who:Who):boolean,
 prepare(who:Who,repos?:string[]):Promise<void>,
 maintains(who:Who,repo:string):boolean,
 unsure(who:Who,repo:string):boolean,
};
/** What the service asks of the goal ledger: the hub's goalLedger(store), or a stand-in in tests. */
type Ledger=Pick<ReturnType<typeof goalLedger>,'create'|'update'|'told'|'list'|'lineage'>;
type By={token:string,scope:string};

const LEAD_ONLY='Only the lead keeps goals',READERS='Only the lead and the advisor read goals';
/** The lead alone changes goals: a token of scope lead. */
function keeper(a:GoalActor):By{
 if(a.kind!=='brain'||a.scope!=='lead')throw fail('forbidden',LEAD_ONLY);
 return {token:a.name,scope:a.scope};
}
/** The lead and the advisor read goals: tokens of scope lead or advisor. */
function reader(a:GoalActor){
 if(a.kind!=='brain'||(a.scope!=='lead'&&a.scope!=='advisor'))throw fail('forbidden',READERS);
}
const LIST_MAX=500;   // goalLimits.list

export function goalService({store,ledger,viewers,now=Date.now}:{
 /** The hub's store; the ledger is made on it when not given. goalFlow reads it, with the ledger made on it. */
 store?:Store,
 /** The hub's one ledger (goalLedger(store)). */
 ledger?:Ledger,
 /** Whether a person maintains a repository; only viewerGoals and goalFlow ask it. */
 viewers?:GoalViewerAuthority,
 now?:()=>number,
}){
 if(!ledger){
  if(!store)throw new Error('goal service: give store or ledger');
  ledger=goalLedger(store);
 }
 const l=ledger;
 // goalFlow's arguments, checked before the repository is authorized.
 const flowArgs=(q:{key?:unknown,repo?:unknown})=>{
  if(!store)throw new Error('goal service: goalFlow reads the store; give it');
  const repo=q.repo,key=q.key;
  if(typeof repo!=='string'||!repoPattern.test(repo))throw fail('invalid','repo: owner/name');
  try{goalKey(key)}catch{throw fail('invalid','key: 1 to 64 of a-z, 0-9, ".", "_" and "-", starting with a letter or a digit')}
  return {repo,key:key as string};
 };
 // One goal's flow once its reader may read repo: the goal's repository alone, over the shared ledger's lineage of this
 // goal only; a goal missing and one on another repository are the same not_found.
 const flowOf=(repo:string,k:string):GoalFlow=>{
  const h=l.lineage({keys:[k]})[0];
  if(!h||h.repo.toLowerCase()!==repo.toLowerCase())throw fail('not_found',`No goal ${k} on ${repo}`);
  const criteria=h.revisions.find(r=>r.criteria_revision===h.criteria_revision)?.criteria.length??0;
  const linked=new Set(h.tasks); // Reuse the authorized snapshot, never reload other goals linked to these tasks.
  const graph=privateGraph(store!,{scope:new Set([h.repo.toLowerCase()]),goals:g=>!g||g.keys?.includes(k)||g.tasks?.some(t=>linked.has(t))?[h]:[]});
  // Its earlier criteria revisions, from this history alone: their criteria are asked of the graph too (goal-flow.ts).
  const past=h.revisions.filter(r=>r.criteria_revision<h.criteria_revision).map(r=>({criteria_revision:r.criteria_revision,criteria:r.criteria.length}));
  // Waits: the question and time gates the slice says hold its traced tasks, each proven visible on this repository alone.
  return goalFlow(store!,{key:h.key,repo:h.repo,tasks:h.tasks,criteria_revision:h.criteria_revision,criteria,past},{graph,waits:goalWaitAuthority(store!.db,h.repo)});
 };
 return {
  /** goal_create: the lead's, as the ledger answers it (a replay included). */
  create(actor:GoalActor,a:Record<string,unknown>){
   const by=keeper(actor);
   return guarded(()=>l.create(a,by));
  },

  /** goal_update: the lead's, at the revision read; the ledger compares it, replays the same call and writes. */
  update(actor:GoalActor,a:Record<string,unknown>){
   const by=keeper(actor);
   return guarded(()=>l.update(a,by));
  },

  /** goal_get: the lead's and the advisor's. */
  get(actor:GoalActor,key:unknown){
   reader(actor);
   return guarded(()=>l.told(key));
  },

  /** goal_list: the lead's and the advisor's; at most 500, more: how many past it. */
  list(actor:GoalActor,a:{status?:unknown,repo?:unknown}={}){
   reader(actor);
   if(a.status!==undefined&&!GOAL_STATUSES.includes(a.status as GoalStatus))throw fail('invalid',`status is ${GOAL_STATUSES.join(', ')}`);
   if(a.repo!==undefined&&typeof a.repo!=='string')throw fail('invalid','repo is owner/name');
   const all=l.list({...a.status!==undefined?{status:a.status as GoalStatus}:{},...a.repo!==undefined?{repo:a.repo as string}:{}});
   return {goals:all.slice(0,LIST_MAX),...all.length>LIST_MAX?{more:all.length-LIST_MAX}:{}};
  },

  /** The board's private read: a person signed in (the transport checked the session and its CSRF token), operator
   * or maintainer of each goal's repository. Refusals: unauthenticated (no person), forbidden (a token, an agent, or a
   * repository asked for that they do not maintain), invalid (repo not owner/name), unavailable (whether they maintain
   * the repository asked for was not settled: GitHub did not answer). A contributor reads an empty list. */
  async viewerGoals(actor:GoalActor,q:{repo?:string|null}={}):Promise<GoalsAnswer>{
   if(actor.kind==='anonymous')throw fail('unauthenticated','sign in on the board');
   if(actor.kind!=='person')throw fail('forbidden','the board\'s goals are for people signed in on it');
   if(!viewers)throw new Error('goal service: no viewer authority given');
   const who:Who={kind:'person',login:actor.login,account:actor.account};
   const asked=q.repo??null;
   if(asked!==null&&!repoPattern.test(asked))throw fail('invalid','repo: owner/name');
   const operator=viewers.operator(who);
   // Read whole before anything is awaited: what is shown is one reading of the ledger.
   const all=l.list().map(goalView).filter((g):g is GoalView=>!!g&&(asked===null||g.repo.toLowerCase()===asked.toLowerCase()));
   let shown=all,unsettled=0;
   if(!operator){
    // Asked about the repositories it would show, at most ACL_REPOS; the rest are counted in partial, not shown.
    const every=asked!==null?[asked]:[...new Map(all.map(g=>[g.repo.toLowerCase(),g.repo])).values()].sort((a,b)=>a.toLowerCase().localeCompare(b.toLowerCase()));
    const repos=every.slice(0,ACL_REPOS);
    await viewers.prepare(who,repos);
    if(asked!==null&&!viewers.maintains(who,asked))throw viewers.unsure(who,asked)?fail('unavailable','GitHub did not answer; try again'):fail('forbidden','not a maintainer of this repository');
    const allowed=new Set(repos.filter(r=>viewers.maintains(who,r)).map(r=>r.toLowerCase()));
    unsettled=every.length-repos.length+repos.filter(r=>!allowed.has(r.toLowerCase())&&viewers.unsure(who,r)).length;
    shown=all.filter(g=>allowed.has(g.repo.toLowerCase()));
   }
   return {scope:operator?'operator':'maintainer',repo:asked,goals:shown.sort(viewOrder).slice(0,viewLimits.goals),
    more:Math.max(0,shown.length-viewLimits.goals),partial:unsettled?{repos:unsettled}:null,at:now()};
  },

  /** One goal's flow (goal-flow.ts), for the board: the same people as viewerGoals, for one goal they select by key on
   * the repository it is on. The repository is authorized before the goal is looked at, so whether a goal exists is told
   * only to whom may see it: forbidden and unavailable are the repository's answers, whatever goals it has, and a goal
   * missing and a goal on another repository are the same not_found. What is read is the goal's repository alone: the
   * private reader (private-graph.ts) scoped to it, over the shared ledger's lineage of this goal only, so nothing of
   * another repository or goal is named or counted. Read whole once authorized, with nothing awaited: one reading. */
  async goalFlow(actor:GoalActor,q:{key?:unknown,repo?:unknown}):Promise<GoalFlow>{
   if(actor.kind==='anonymous')throw fail('unauthenticated','sign in on the board');
   if(actor.kind!=='person')throw fail('forbidden','the board\'s goals are for people signed in on it');
   if(!viewers)throw new Error('goal service: no viewer authority given');
   const {repo,key}=flowArgs(q);
   const who:Who={kind:'person',login:actor.login,account:actor.account};
   if(!viewers.operator(who)){
    await viewers.prepare(who,[repo]);
    if(!viewers.maintains(who,repo))throw viewers.unsure(who,repo)?fail('unavailable','GitHub did not answer; try again'):fail('forbidden','not a maintainer of this repository');
   }
   return flowOf(repo,key);
  },

  /** goalFlow for the operator at this machine's terminal (LocalDbOperator, above): what a board operator reads, the
   * same projection built the same way, so the same JSON, of a goal on any repository. Synchronous: one reading of the
   * store, nothing awaited, nothing written. Anything but a LocalDbOperator that localDbOperator() made is refused. */
  localGoalFlow(local:LocalDbOperator,q:{key?:unknown,repo?:unknown}):GoalFlow{
   if(!local||typeof local!=='object'||!issued.has(local))throw fail('forbidden','only the local database operator reads here');
   const {repo,key}=flowArgs(q);
   return flowOf(repo,key);
  },
 };
}
export type GoalService=ReturnType<typeof goalService>;
