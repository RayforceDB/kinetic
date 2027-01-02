import {keptEvents} from './kept-events';
import {contentRetired} from './retire-content';
import {parseContext} from './coordinator';
import {reportDigest,reportPointer} from './context';
import type {ContextEntry} from '../shared/context';
import type {Emit,HubEvent,Store} from './store';

// The experiment ledger (HUB.md, Experiment loops): the lead keeps a named loop of internal tasks, a hypothesis, a bounded
// number of trials and an independent validation of a candidate, as private events. It assigns, publishes and adopts
// nothing, and changes no policy. Each record names the task, the attempt and the sha256 of the report it settled on (the
// same pointer context_report reads), never the report itself, so what the ledger holds says nothing of what a report says.
//
// What it limits: only rounds opened through task_open's loop (mcp.ts), which asks precheck before opening and seat in the
// write that opens the task, so a round the loop does not take opens nothing. loop_register records a task opened already,
// after the fact, and limits nothing; neither does anything opened without loop. admit is the pure check for other openers.
//
// loop.registered  subject loop:KEY, data {key, round, kind, task, repo, pin, max_trials, prior, why, by}
// loop.settled     subject loop:KEY, data {key, round, kind, task, outcome, reason, task_state, attempt, attempt_outcome,
//                                          sha256, stale_prior?, independent?, by}
// loop.round_ended subject loop:KEY, data {key, round, kind, task, task_state, attempt, outcome, outcomes, because, next}:
//                  the lead's wake (loopWakes): the round's task ended (done, failed, cancelled) and the round waits for
//                  loop_settle. Once per round, task, attempt and state; never for a settled round. Not a record: the
//                  ledger's state is the fold of the two above alone.
//
// All three are private (public 0): lead tokens alone are given them (bus-server.ts, mcp.ts), never a board or a node, and no
// REST or board view reads them. The state is the fold of these events, read here, so there is no table to migrate.

export class LoopError extends Error{}
export const LOOP_TYPES=['loop.registered','loop.settled'];
/** The lead's wake for a round whose task ended unsettled: no part of the ledger's state (LOOP_TYPES). */
export const ROUND_ENDED='loop.round_ended';
/** A task's end, as the coordinator records it: what may leave a loop's round waiting to be settled. */
const TASK_ENDS=new Set(['task.done','task.abandoned','task.cancelled','task.superseded']);
export const KINDS=['hypothesis','trial','validation'] as const;
export type Kind=typeof KINDS[number];
/** What the lead may say a round came to, by kind, when its task is done. An ended task's outcome is its state's. */
export const OUTCOMES:Record<Kind,readonly string[]>={
 hypothesis:['stated','rejected'],
 trial:['rejected','inconclusive','correctness_stop','candidate'],
 validation:['confirmed','refuted','inconclusive'],
};
/** The outcome a task that ended without a report has, from its state: the lead does not choose it. */
const ENDED:Record<string,'failed'|'cancelled'>={abandoned:'failed',cancelled:'cancelled',superseded:'cancelled'};
const LIVE=new Set(['open','assigned','waiting']);
export const loopLimits=Object.freeze({key:64,why:500,reason:1000,maxTrials:10,maxValidations:3,feedbackReason:300});
const KEY=/^[a-z0-9][a-z0-9._-]{0,63}$/,PIN=/^[0-9a-f]{40}$/,SHA=/^[0-9a-f]{64}$/;

export type Pointer={task:number,attempt:number,sha256:string};
export type Settled={outcome:string,reason:string,task_state:string,attempt:number,attempt_outcome:string|null,sha256:string|null,
 stale_prior?:true,independent?:boolean,by:unknown,seq:number,at:number};
export type Round={round:number,kind:Kind,task:number,repo:string,pin:string,max_trials:number,prior:(Pointer&{round?:number})|null,why:string,by:unknown,
 seq:number,at:number,settled:Settled|null};
export type Status='hypothesis_pending'|'open'|'trial_pending'|'pending_validation'|'validation_pending'|
 'validated'|'refuted'|'unvalidated'|'stopped'|'exhausted'|'rejected'|'failed'|'evidence_stale';
// evidence_stale: a report the loop rests on changed after it was recorded (loopLedger, breaks). Attempts only grow and a
// retired report stays retired, so it never holds again: terminal, whatever the rounds came to (recorded_status).
const TERMINAL=new Set<Status>(['validated','refuted','unvalidated','stopped','exhausted','rejected','failed','evidence_stale']);
/** A done task whose report is not on the hub (none, or retired): its round settles so, as no evidence, whatever the lead says. */
const NO_REPORT='report_missing';
type By={token:string,scope:string};
type TaskRow={id:number,repo:string,kind:string,number:number,parent:number|null,ref:string,state:string,attempts:number,output:string|null,context:string|null};
const taskCols=['id','repo','kind','number','parent','ref','state','attempts','output','context'];

const text=(v:unknown,name:string,max:number)=>{
 if(typeof v!=='string'||!v.trim()||v.length>max)throw new LoopError(`${name} is 1 to ${max} characters`);
 return v.trim();
};
const whole=(v:unknown,name:string,min=0)=>{
 const n=typeof v==='string'&&/^\d{1,15}$/.test(v)?Number(v):v;
 if(!Number.isSafeInteger(n)||(n as number)<min)throw new LoopError(`${name} is a whole number from ${min}`);
 return n as number;
};
export function keyArg(v:unknown):string{
 if(typeof v!=='string'||!KEY.test(v))throw new LoopError('key is 1 to 64 of a-z, 0-9, ".", "_" and "-", starting with a letter or a digit');
 return v;
}
function pointerArg(v:unknown,name:string):Pointer{
 if(!v||typeof v!=='object'||Array.isArray(v))throw new LoopError(`${name} is {task, attempt, sha256}: the report it rests on`);
 const p=v as Record<string,unknown>,extra=Object.keys(p).filter(k=>!['task','attempt','sha256'].includes(k));
 if(extra.length)throw new LoopError(`${name} has only task, attempt and sha256`);
 const sha=typeof p.sha256==='string'?p.sha256.toLowerCase():'';
 if(!SHA.test(sha))throw new LoopError(`${name}.sha256 is the report's sha256, 64 hex digits`);
 return {task:whole(p.task,`${name}.task`,1),attempt:whole(p.attempt,`${name}.attempt`,1),sha256:sha};
}
const samePointer=(a:Pointer|null,b:Pointer|null)=>a===b||!!a&&!!b&&a.task===b.task&&a.attempt===b.attempt&&a.sha256===b.sha256;

/** The rounds of every loop, folded from its events, oldest first. */
function fold(rows:readonly {seq:number,ts:number,type:string,data:string}[]):Round[]{
 const rounds:Round[]=[];
 for(const r of rows){
  const d=JSON.parse(r.data);
  if(r.type==='loop.registered')rounds.push({round:d.round,kind:d.kind,task:d.task,repo:d.repo,pin:d.pin,max_trials:d.max_trials,prior:d.prior??null,why:d.why,by:d.by,seq:r.seq,at:r.ts,settled:null});
  else{
   const x=rounds.find(y=>y.round===d.round);
   if(x&&!x.settled)x.settled={outcome:d.outcome,reason:d.reason,task_state:d.task_state,attempt:d.attempt,attempt_outcome:d.attempt_outcome??null,sha256:d.sha256??null,
    ...d.stale_prior?{stale_prior:true as const}:{},...d.independent!==undefined?{independent:d.independent}:{},by:d.by,seq:r.seq,at:r.ts};
  }
 }
 return rounds;
}

/** Where a loop stands after its rounds, in order. */
export function statusOf(rounds:readonly Round[]):Status{
 let s:Status='hypothesis_pending';
 const max=rounds[0]?.max_trials??0;
 let trials=0,validations=0;
 for(const r of rounds){
  if(r.kind==='trial')trials++;
  if(r.kind==='validation')validations++;
  const o=r.settled?.outcome;
  if(r.kind==='hypothesis')s=!o?'hypothesis_pending':o==='stated'?'open':o==='rejected'?'rejected':'failed';
  else if(r.kind==='trial')s=!o?'trial_pending':o==='correctness_stop'?'stopped':o==='candidate'?'pending_validation':trials>=max?'exhausted':'open';
  else s=!o?'validation_pending':o==='confirmed'?'validated':o==='refuted'?'refuted':validations>=loopLimits.maxValidations?'unvalidated':'pending_validation';
 }
 return s;
}

/** The report a next round rests on: for a validation the candidate's, for a trial the newest hypothesis or trial that settled on a report. */
// A round settled on a prior that no longer held (stale_prior) did not rest on what the loop says it did: its report is
// never evidence, and the next round rests on the last one that had a valid predecessor.
function evidenceFor(rounds:readonly Round[],kind:Kind):Round|null{
 if(kind==='validation')return rounds.findLast(r=>r.kind==='trial'&&r.settled?.outcome==='candidate'&&!r.settled.stale_prior)??null;
 return rounds.findLast(r=>r.kind!=='validation'&&r.settled?.sha256&&!r.settled.stale_prior)??null;
}

/** A settled round as loop_get and loop_settle tell it back to the lead: its outcome and its reason, clipped. */
export type SettlementNote={round:number,kind:Kind,task:number,attempt:number,outcome:string,reason:string,reason_clipped?:true,stale_prior?:true};
export type SettlementFeedback={latest:SettlementNote,latest_is_evidence:boolean,evidence:SettlementNote|null,passed_over:Record<string,number>};
function noteOf(r:Round):SettlementNote{
 const s=r.settled!,max=loopLimits.feedbackReason,clipped=s.reason.length>max;
 return {round:r.round,kind:r.kind,task:r.task,attempt:s.attempt,outcome:s.outcome,
  reason:clipped?s.reason.slice(0,max).replace(/[\uD800-\uDBFF]$/,''):s.reason,...clipped?{reason_clipped:true}:{},...s.stale_prior?{stale_prior:true}:{}};
}
/**
 * Pure: what the lead settled before the next round of that kind, for its next brief. latest: the newest settled round.
 * evidence: the round whose report the next prior names (null when none). passed_over: the settled rounds after it that
 * did not supply the next prior, by cause (including inconclusive validations). null when the newest round is unsettled.
 * It is told to the lead alone (loop_get, loop_settle), never in a register request, a task's context, an event or a list.
 */
export function settlementFeedback(rounds:readonly Round[],kind:Kind):SettlementFeedback|null{
 const last=rounds.at(-1);
 if(!last?.settled)return null;
 const ev=evidenceFor(rounds,kind),passed_over:Record<string,number>={};
 for(const r of rounds.slice(ev?rounds.indexOf(ev)+1:1)){
  const s=r.settled;
  const why=s?.stale_prior?'stale_prior':s&&['failed','cancelled',NO_REPORT].includes(s.outcome)?s.outcome:r.kind==='validation'&&s?.outcome==='inconclusive'?'inconclusive':null;
  if(why)passed_over[why]=(passed_over[why]??0)+1;
 }
 return {latest:noteOf(last),latest_is_evidence:ev===last,evidence:ev?noteOf(ev):null,passed_over};
}

/** Who ran an attempt, as the hub recorded it from the node's pairing: a GitHub account's id and login, both or neither. */
export type Identity={account:number|null,login:string|null};
/**
 * Pure: whether the attempts behind two reports ran on different people's accounts, as far as the hub can tell. Every
 * attempt of each counts (a task's attempts hand their work on), and each must be on a known GitHub account: the id is
 * what compares, since a login can be renamed and then taken by someone else. No account may be in both, nor a login
 * (a renamed or reused one). Anything less is not comparable evidence, so it is not independent.
 */
export function independence(a:readonly Identity[],b:readonly Identity[]):{independent:true}|{independent:false,why:string}{
 if(!a.length||!b.length)return {independent:false,why:'an attempt is not on record'};
 if([...a,...b].some(x=>!Number.isSafeInteger(x.account)))
  return {independent:false,why:'an attempt ran on a node with no GitHub account on record (a login alone does not compare), so the accounts cannot be compared'};
 const accounts=new Set(a.map(x=>x.account));
 if(b.some(x=>accounts.has(x.account)))return {independent:false,why:'the same GitHub account ran both'};
 const logins=new Set(a.flatMap(x=>x.login?[x.login.toLowerCase()]:[]));
 if(b.some(x=>!!x.login&&logins.has(x.login.toLowerCase())))return {independent:false,why:'the same login ran both, on different accounts (renamed or reused)'};
 return {independent:true};
}
const pointerOf=(r:Round):Pointer=>({task:r.task,attempt:r.settled!.attempt,sha256:r.settled!.sha256!});

/** Whether a stored context entry carries that very report: its task, done, at that attempt, and the same digest where it names one. */
export function carriesReport(e:ContextEntry,p:Pointer):boolean{
 if(e.kind!=='task'||e.ref!==`task ${p.task}`||/\nNo final report\.$/.test(e.text))return false;
 const [first='',source='']=e.text.split('\n');
 if(!/, done(?:[,.]|$)/.test(first))return false;
 const at=/(?:^|\s)attempt (\d+)(?:\s|$)/.exec(source);
 if(!at||Number(at[1])!==p.attempt)return false;
 const cut=reportPointer(e);
 return !cut||(cut.attempt===p.attempt&&cut.sha256===p.sha256&&cut.task===String(p.task));
}

/** A round asked for: by loop_register (with its task) or by task_open's loop (before its task exists). */
export type RoundAsk={key:string,kind:Kind,round:number,repo:string,pin:string,max:number|undefined,prior:Pointer|null,why:string};
export function roundAsk(a:Record<string,unknown>):RoundAsk{
 const key=keyArg(a.key),kind=a.kind as Kind;
 if(!KINDS.includes(kind))throw new LoopError('kind is hypothesis, trial or validation');
 const round=whole(a.round,'round'),why=text(a.why,'why',loopLimits.why);
 if(typeof a.repo!=='string'||!a.repo.includes('/'))throw new LoopError('repo is owner/name, the loop\'s project');
 const pin=typeof a.pin==='string'?a.pin.toLowerCase():'';
 if(!PIN.test(pin))throw new LoopError('pin is the full 40-digit commit every round of the loop reads');
 const max=a.max_trials===undefined?undefined:whole(a.max_trials,'max_trials',1);
 if(max!==undefined&&max>loopLimits.maxTrials)throw new LoopError(`max_trials is at most ${loopLimits.maxTrials}`);
 const prior=a.prior===undefined||a.prior===null?null:pointerArg(a.prior,'prior');
 return {key,kind,round,repo:a.repo,pin,max,prior,why};
}
export type Admission={replay:Round}|{replay:null,priorRound:number|undefined};
/**
 * Pure: whether a loop's rounds take this round, before any task is read or opened. The round that stands already, asked
 * for again (same repo, commit, kind, prior and placement, and the same task where one is named), is a replay; anything else for it is refused,
 * and so is a round out of order, one while another is unsettled, one past a stop, a candidate or the budget, and a prior
 * other than the report the ledger settled last. What it cannot see (the live report, the task) is checked by the ledger.
 */
export function admit(rounds:readonly Round[],q:RoundAsk,task?:number):Admission{
 const {key,kind,round,pin,max,prior}=q,head=rounds[0];
 if(head){
  if(head.repo.toLowerCase()!==q.repo.toLowerCase()||head.pin!==pin)throw new LoopError(`Loop ${key} is on ${head.repo} at ${head.pin}: give that repo and pin`);
  if(max!==undefined&&max!==head.max_trials)throw new LoopError(`Loop ${key} allows ${head.max_trials} trials, set with its hypothesis: max_trials does not change`);
 }
 const same=rounds.find(r=>r.round===round);
 if(same){
  if(same.kind===kind&&(task===undefined||same.task===task)&&samePointer(same.prior&&{task:same.prior.task,attempt:same.prior.attempt,sha256:same.prior.sha256},prior))return {replay:same};
  throw new LoopError(`Round ${round} of loop ${key} is registered already, as the ${same.kind} of task ${same.task}: nothing was written`);
 }
 if(kind==='hypothesis'){
  if(head)throw new LoopError(`Loop ${key} has its hypothesis (task ${head.task}): a loop has one; use another key for another hypothesis`);
  if(round!==0)throw new LoopError('The hypothesis is round 0');
  if(max===undefined)throw new LoopError(`max_trials is required with the hypothesis: how many trials the loop allows at most (1 to ${loopLimits.maxTrials})`);
 }else if(!head)throw new LoopError(`No loop ${key}: register its hypothesis first (kind hypothesis, round 0)`);
 if(round!==rounds.length)throw new LoopError(`The next round of loop ${key} is ${rounds.length}, not ${round}`);
 const pending=rounds.find(r=>!r.settled);
 if(pending)throw new LoopError(`Round ${pending.round} (task ${pending.task}) of loop ${key} is not settled: settle it (loop_settle) before the next`);
 if(!head)return {replay:null,priorRound:undefined};
 const status=statusOf(rounds),trials=rounds.filter(r=>r.kind==='trial').length;
 if(TERMINAL.has(status))throw new LoopError(`Loop ${key} is ${status}: it takes no more rounds`+
  (status==='exhausted'?` (all ${head.max_trials} trials were used)`:status==='stopped'?' (a trial stopped it for correctness)':''));
 if(kind==='trial'&&status==='pending_validation')throw new LoopError(`Loop ${key} has a candidate waiting for independent validation: register a validation, not another trial`);
 if(kind==='validation'&&status!=='pending_validation')throw new LoopError(`Loop ${key} has no candidate to validate`);
 if(kind==='trial'&&trials>=head.max_trials)throw new LoopError(`Loop ${key} used all ${head.max_trials} trials`);
 const ev=evidenceFor(rounds,kind);
 if(!ev)throw new LoopError(`Loop ${key} has no settled report for a ${kind} to rest on`);
 const want=pointerOf(ev);
 if(!prior)throw new LoopError(`prior is required: the report of round ${ev.round}, ${JSON.stringify(want)}`);
 if(!samePointer(prior,want))throw new LoopError(`prior must be the report of round ${ev.round}, ${JSON.stringify(want)}, as the ledger settled it`);
 return {replay:null,priorRound:ev.round};
}

export function loopLedger(store:Store){
 const {db}=store;
 const all=()=>keptEvents(db,'loop.ledger',LOOP_TYPES,r=>r);
 const roundsOf=(key:string)=>fold(all().by.get(`loop:${key}`)??[]);
 // The rounds with an event this write just emitted: on a hub's database on disk the history takes an event only when its
 // transaction commits (rdb.ts, putRows), so what is kept of it does not hold that event yet; where it does, once only.
 const roundsWith=(key:string,e:HubEvent)=>{
  const rows=all().by.get(`loop:${key}`)??[];
  return fold(rows.some(r=>r.seq===e.seq)?rows:[...rows,{seq:e.seq,ts:e.ts,type:e.type,data:JSON.stringify(e.data)}]);
 };
 const task=(id:number)=>db.get<TaskRow>('task',{id},{cols:taskCols});
 // Which loop a task is a round of, and the wakes told so far: kept in memory, read on from the last event (kept-events.ts).
 const tasks=()=>keptEvents(db,'loop.tasks',['loop.registered'],r=>{const d=JSON.parse(r.data);return {task:d.task as number,key:d.key as string}});
 // Kept lists grow by append; a rewrite or rollback replaces the list.
 let seen:ReturnType<typeof tasks>['all']|undefined,indexed=0;
 const keys=new Map<number,string>();
 function keyFor(id:number){
  const rows=tasks().all;
  if(rows!==seen){seen=rows;indexed=0;keys.clear()}
  while(indexed<rows.length){const r=rows[indexed++]!;keys.set(r.task,r.key)}
  return keys.get(id);
 }
 const notices=()=>keptEvents(db,'loop.notices',[ROUND_ENDED],r=>({seq:r.seq,...JSON.parse(r.data)}) as Due&{seq:number});
 /** Why a report pointer does not hold now, or null: the task done at that attempt with that report, not retired. */
 // full: also the retirement marker, a scan of the log; retiring clears the report, so the digest alone shows it too.
 function staleness(p:Pointer,full=true):string|null{
  const t=task(p.task);
  if(!t)return `task ${p.task} is not on this hub`;
  if(full&&contentRetired(db,p.task))return `task ${p.task}'s report was retired`;
  if(t.state!=='done')return `task ${p.task} is ${t.state}, not done`;
  if(t.attempts!==p.attempt)return `task ${p.task}'s report is of attempt ${t.attempts} now, not ${p.attempt}`;
  if(t.output==null||reportDigest(t.output)!==p.sha256)return `task ${p.task}'s report is not the one with sha256 ${p.sha256}`;
  return null;
 }
 const carries=(t:TaskRow,p:Pointer)=>parseContext(t.context).some(e=>carriesReport(e,p));
 /**
  * What the loop's evidence no longer is: each settled report and each prior a round rested on (a hypothesis's
  * predecessor too) that changed since it was recorded. Fails closed: one is enough to stop the whole loop, since every
  * later round rests on the ones before it. round: the round that recorded it.
  */
 function breaks(rounds:readonly Round[],full=true):{round:number,task:number,why:string}[]{
  const seen=new Set<string>(),out:{round:number,task:number,why:string}[]=[];
  const check=(round:number,x:Pointer)=>{
   const k=`${x.task}/${x.attempt}/${x.sha256}`;
   if(seen.has(k))return;
   seen.add(k);
   const why=staleness(x,full);
   if(why)out.push({round,task:x.task,why});
  };
  for(const r of rounds){
   if(r.prior)check(r.round,{task:r.prior.task,attempt:r.prior.attempt,sha256:r.prior.sha256});
   if(r.settled?.sha256)check(r.round,pointerOf(r));
  }
  return out;
 }
 const loopHolds=(key:string,rounds:readonly Round[])=>{
  const b=breaks(rounds)[0];
  if(b)throw new LoopError(`Loop ${key} is evidence_stale (round ${b.round}: ${b.why}): it takes no more rounds; start another loop`);
 };

 // live: each round with its task as it is now (a read of the task and of its report's digest each); the list goes without.
 function view(key:string,rounds=roundsOf(key),live=true){
  if(!rounds.length)throw new LoopError(`No loop ${key}: register its hypothesis first (loop_register kind hypothesis, round 0)`);
  const head=rounds[0]!,recorded=statusOf(rounds),broken=breaks(rounds,live),status:Status=broken.length?'evidence_stale':recorded;
  const count=(kind:Kind,outcomes:readonly string[])=>{
   const of=rounds.filter(r=>r.kind===kind),by=Object.fromEntries([...outcomes,'failed','cancelled',NO_REPORT].map(o=>[o,of.filter(r=>r.settled?.outcome===o).length]));
   const settled=of.filter(r=>r.settled).length,pending=of.length-settled;
   return {registered:of.length,settled,pending,...by,reconciled:of.length===pending+Object.values(by).reduce((a,b)=>a+b,0)};
  };
  const trials=count('trial',OUTCOMES.trial),validations=count('validation',OUTCOMES.validation);
  const shown=!live?[]:rounds.map(r=>{
   const t=task(r.task),live=t?.state??'gone',ended=!r.settled&&!!t&&!LIVE.has(t.state);
   const stale=r.settled?.sha256?staleness(pointerOf(r)):null;
   return {round:r.round,kind:r.kind,task:r.task,prior:r.prior,why:r.why,registered_at:r.at,task_state:live,
    ...ended?{ended_unsettled:true}:{},settled:r.settled,...stale?{evidence_stale:stale}:{}};
  });
  const evidence=status==='open'?evidenceFor(rounds,'trial'):status==='pending_validation'?evidenceFor(rounds,'validation'):null;
  const pending=rounds.find(r=>!r.settled);
  // recorded_status: what the settled rounds came to, kept as they were recorded, also when the evidence went stale since.
  return {key,repo:head.repo,pin:head.pin,max_trials:head.max_trials,status,recorded_status:recorded,terminal:TERMINAL.has(status),
   ...broken.length?{evidence_stale:broken}:{},
   // The ledger records what the rounds came to; adopting a result is never its decision.
   adopted:false,
   // On stale evidence nothing goes on: an unsettled round may still be settled, as inconclusive (or rejected, or as its
   // task ended), to keep the record whole, but no step is offered.
   next:broken.length?null
    :pending?{settle:{round:pending.round,task:pending.task}}
    :TERMINAL.has(status)?null
    :{register:{round:rounds.length,kind:status==='open'?'trial':'validation',prior:evidence?pointerOf(evidence):null}},
   // Only beside an offered register step, and apart from it: what to weigh in the next brief, not what to send.
   ...live&&!broken.length&&!pending&&!TERMINAL.has(status)?{feedback:settlementFeedback(rounds,status==='open'?'trial':'validation')}:{},
   totals:{rounds:rounds.length,trials:{max:head.max_trials,left:Math.max(0,head.max_trials-trials.registered),...trials},
    validations:{max:loopLimits.maxValidations,...validations},
    reconciled:trials.reconciled&&validations.reconciled&&trials.registered<=head.max_trials&&validations.registered<=loopLimits.maxValidations&&
     rounds.filter(r=>r.kind==='hypothesis').length===1&&1+trials.registered+validations.registered===rounds.length},
   rounds:shown};
 }

 // What the rounds cannot tell: the prior report as it is now, and the task as it is.
 function priorHolds(q:RoundAsk){
  if(!q.prior)return;
  const stale=staleness(q.prior);
  if(stale)throw new LoopError(`prior is stale: ${stale}`);
  if(task(q.prior.task)!.repo.toLowerCase()!==q.repo.toLowerCase())throw new LoopError(`prior is of another project than ${q.repo}`);
 }
 function taskFits(id:number,q:RoundAsk){
  const t=task(id);
  if(!t)throw new LoopError(`No task ${id} on this hub`);
  if(t.kind!=='issue'||t.number!==0||t.parent!==null)throw new LoopError(`Task ${id} is not an internal task (task_open): a loop is of internal tasks only`);
  if(t.repo.toLowerCase()!==q.repo.toLowerCase())throw new LoopError(`Task ${id} is on ${t.repo}, not ${q.repo}`);
  if(t.ref!==q.pin)throw new LoopError(`Task ${id} reads ${t.ref}, not the pin ${q.pin}: every round reads the same commit`);
  if(t.state in ENDED)throw new LoopError(`Task ${id} is ${t.state}: register a task that runs or is done`);
  if(contentRetired(db,id))throw new LoopError(`Task ${id} was retired`);
  const used=all().all.find(e=>e.type==='loop.registered'&&JSON.parse(e.data).task===id);
  if(used){const d=JSON.parse(used.data);throw new LoopError(`Task ${id} is round ${d.round} of loop ${d.key} already: a task is one round of one loop`)}
  if(q.prior?.task===id)throw new LoopError('A round does not rest on its own report');
  if(q.prior&&q.kind!=='hypothesis'&&!carries(t,q.prior))
   throw new LoopError(`Task ${id}'s stored context does not carry the report of task ${q.prior.task}, attempt ${q.prior.attempt}: give it that task as context (task_instruct context [{task: ${q.prior.task}}]) first, so it reads what came before`);
  return t;
 }
 function record(emit:Emit,q:RoundAsk,t:TaskRow,priorRound:number|undefined,head:Round|undefined,by:By):HubEvent{
  return emit('loop.registered',`loop:${q.key}`,{key:q.key,round:q.round,kind:q.kind,task:t.id,repo:head?.repo??t.repo,pin:q.pin,max_trials:head?.max_trials??q.max,
   prior:q.prior?{...priorRound!==undefined?{round:priorRound}:{},...q.prior}:null,why:q.why,by},false);
 }
 /**
  * The round of a loop that waits for loop_settle because its task ended (done, failed or cancelled), or null. Only the
  * newest round is ever unsettled. outcome: the one it must settle as (its task failed, was cancelled or left no report);
  * otherwise null, and outcomes are the lead's to choose from.
  */
 function due(key:string,rounds:readonly Round[]):Due|null{
  const r=rounds.at(-1);
  if(!r||r.settled)return null;
  const t=task(r.task);
  if(!t||LIVE.has(t.state))return null;
  const outcome=ENDED[t.state]??(t.output==null||contentRetired(db,t.id)?NO_REPORT:null);
  return {key,round:r.round,kind:r.kind,task:r.task,task_state:t.state,attempt:t.attempts,outcome,outcomes:outcome?[outcome]:[...OUTCOMES[r.kind]]};
 }
 const toldOf=(d:Due)=>notices().by.get(`loop:${d.key}`)?.find(n=>n.round===d.round&&n.task===d.task&&n.attempt===d.attempt&&n.task_state===d.task_state)??null;
 /** The lead's wake for a round whose task ended, once per round, task, attempt and state: nothing when it is settled or told. */
 function tell(emit:Emit,key:string,because:'ended'|'registered'|'sweep',rounds=roundsOf(key)):HubEvent|null{
  const d=due(key,rounds);
  if(!d||toldOf(d))return null;
  const how=d.outcome?`outcome "${d.outcome}" (its task is ${d.task_state}: not yours to choose)`:`outcome ${d.outcomes.map(o=>`"${o}"`).join('|')}`;
  return emit(ROUND_ENDED,`loop:${key}`,{...d,because,
   next:`Round ${d.round} (${d.kind}) of loop ${key} waits to be settled: read task ${d.task} (task_get), then loop_settle {key: "${key}", round: ${d.round}, task: ${d.task}, ${how}, reason}. `+
    'Where its evidence went stale (loop_get), a done round settles only as inconclusive (a hypothesis: rejected). Nothing was opened for a next round: that stays yours.'},false);
 }
 // What task_open answers of the loop: where it stands, not every round.
 const brief=(key:string,round:number,replayed:boolean,rounds=roundsOf(key))=>{
  const v=view(key,rounds,false);
  return {key,round,replayed,status:v.status,next:v.next,trials:{used:v.totals.trials.registered,max:v.max_trials,left:v.totals.trials.left}};
 };

 return {
  /** Records an existing internal task as the next round of a loop, after the fact: it limits nothing that was opened. The same call again writes nothing and says replayed. */
  register(a:Record<string,unknown>,by:By){
   const q=roundAsk(a),id=whole(a.task,'task',1);
   return store.write(emit=>{
    const rounds=roundsOf(q.key),ok=admit(rounds,q,id);
    if(ok.replay)return {replayed:true,round:q.round,...view(q.key,rounds)};
    loopHolds(q.key,rounds);
    const t=taskFits(id,q);
    priorHolds(q);
    const now=roundsWith(q.key,record(emit,q,t,ok.priorRound,rounds[0],by));
    // Registered after its task was done: it ended before the ledger knew of it, so no end will wake the lead for it.
    const told=tell(emit,q.key,'registered',now);
    return {replayed:false,round:q.round,...view(q.key,now),...told?{told:told.seq}:{}};
   });
  },
  /**
   * Read only, before a task is opened for a round: null when the loop takes it, or the task of that round when it stands
   * already (a replay, which opens nothing); refused otherwise. For whoever opens work to ask first (task_open's loop).
   */
  precheck(a:Record<string,unknown>):{task:number,loop:ReturnType<typeof brief>}|null{
   const q=roundAsk(a),rounds=roundsOf(q.key),ok=admit(rounds,q);
   if(ok.replay)return {task:ok.replay.task,loop:brief(q.key,q.round,true)};
   loopHolds(q.key,rounds);
   priorHolds(q);
   return null;
  },
  /**
   * A round's place, taken inside the write that opens its task (task_open's loop), before the task is opened: the loop is
   * asked again there, so a round another call took meanwhile opens nothing. replay: the task that round has (open
   * nothing); else record(id) records the task just opened, in that same write. A refusal, here or in record, undoes the
   * write whole, the task with it.
   */
  seat(a:Record<string,unknown>):{replay:{task:number,loop:ReturnType<typeof brief>}}|{replay:null,record:(id:number,by:By)=>ReturnType<typeof brief>}{
   const q=roundAsk(a),rounds=roundsOf(q.key),ok=admit(rounds,q);
   if(ok.replay)return {replay:{task:ok.replay.task,loop:brief(q.key,q.round,true)}};
   loopHolds(q.key,rounds);
   priorHolds(q);
   return {replay:null,record:(id,by)=>store.write(emit=>brief(q.key,q.round,false,roundsWith(q.key,record(emit,q,taskFits(id,q),ok.priorRound,rounds[0],by))))};
  },
  /** Settles a round on its task as it stands: the outcome the lead gives a done task, or the one an ended task has. */
  settle(a:Record<string,unknown>,by:By){
   const key=keyArg(a.key),round=whole(a.round,'round'),id=whole(a.task,'task',1),reason=text(a.reason,'reason',loopLimits.reason);
   if(a.outcome!==undefined&&typeof a.outcome!=='string')throw new LoopError('outcome is a word');
   return store.write(emit=>{
    const rounds=roundsOf(key);
    if(!rounds.length)throw new LoopError(`No loop ${key}`);
    const r=rounds.find(x=>x.round===round);
    if(!r)throw new LoopError(`Loop ${key} has no round ${round}`);
    if(r.task!==id)throw new LoopError(`Round ${round} of loop ${key} is task ${r.task}, not ${id}`);
    const t=task(id);
    if(!t)throw new LoopError(`Task ${id} is not on this hub`);
    if(LIVE.has(t.state))throw new LoopError(r.settled?`Round ${round} of loop ${key} is settled already (${r.settled.outcome}, task ${id} attempt ${r.settled.attempt}), and its task is ${t.state} again: nothing was written`
     :`Task ${id} is ${t.state}: a round settles once its task is done or ended`);
    const ended=ENDED[t.state];
    let outcome:string,sha:string|null=null;
    if(ended){
     outcome=ended;
     if(a.outcome!==undefined&&a.outcome!==ended)throw new LoopError(`Task ${id} is ${t.state}: its round's outcome is ${ended}, not ${a.outcome}`);
    }else if(t.output==null||contentRetired(db,id)){
     // Done, with no report to point at: the round settles, as no evidence, so the loop is not stranded on it.
     outcome=NO_REPORT;
     if(a.outcome!==undefined&&a.outcome!==NO_REPORT)throw new LoopError(`Task ${id} is done without a report on this hub (none, or retired): its round's outcome is ${NO_REPORT}, not ${a.outcome}`);
    }else{
     sha=reportDigest(t.output);
     if(typeof a.outcome!=='string'||!OUTCOMES[r.kind].includes(a.outcome))throw new LoopError(`outcome of a ${r.kind} is ${OUTCOMES[r.kind].join(', ')}`);
     outcome=a.outcome;
    }
    const attempt=t.attempts,row=attempt>0?db.get<{outcome:string|null,account:number|null,login:string|null}>('attempt',{task:id,n:attempt},{cols:['outcome','account','login']}):null;
    if(r.settled){
     const s=r.settled;
     if(s.outcome===outcome&&s.reason===reason&&s.attempt===attempt&&s.sha256===sha)return {replayed:true,round,...view(key,rounds)};
     throw new LoopError(`Round ${round} of loop ${key} is settled already (${s.outcome}, task ${id} attempt ${s.attempt})`+
      (s.attempt!==attempt||s.sha256!==sha?`, and the task changed since (attempt ${attempt} now)`:'')+': nothing was written');
    }
    // Only the newest round is ever unsettled; what it rested on must still be what it read.
    // A hypothesis's predecessor evidence is held to the same: a stated hypothesis is what trials rest on.
    let stale:string|null=null;
    if(r.prior){
     const p={task:r.prior.task,attempt:r.prior.attempt,sha256:r.prior.sha256};
     stale=staleness(p)??(r.kind==='hypothesis'||carries(t,p)?null:`task ${id}'s stored context no longer carries the report of task ${p.task}`);
    }
    if(t.ref!==r.pin)stale=`task ${id} reads ${t.ref}, not the pin ${r.pin}`;
    // What came before it, further back, changed: it rests on that too (fail closed).
    if(!stale){const b=breaks(rounds)[0];if(b)stale=`round ${b.round}: ${b.why}`}
    // On a stale prior a round settles only as what ends its claim (and its report is never evidence: evidenceFor).
    const onStale=r.kind==='hypothesis'?'rejected':'inconclusive';
    if(stale&&!ended&&outcome!==NO_REPORT&&outcome!==onStale)throw new LoopError(`The evidence of round ${round} is stale (${stale}): it settles only as ${onStale}`);
    let independent:boolean|undefined;
    if(r.kind==='validation'&&sha!==null){
     const cand=evidenceFor(rounds,'validation')!;
     const ran=(task:number,upTo:number)=>db.find<Identity&{n:number}>('attempt',{task},{cols:['n','account','login']}).filter(x=>x.n<=upTo);
     const judged=independence(ran(id,attempt),ran(cand.task,cand.settled!.attempt));
     independent=judged.independent;
     // Either verdict is a claim about the candidate: it takes comparable evidence that someone else checked it.
     if(!judged.independent&&(outcome==='confirmed'||outcome==='refuted'))
      throw new LoopError(`Task ${id} is not an independent validation of the candidate (task ${cand.task}): ${judged.why}. It neither confirms nor refutes; settle it as inconclusive`);
    }
    const e=emit('loop.settled',`loop:${key}`,{key,round,kind:r.kind,task:id,outcome,reason,task_state:t.state,attempt,attempt_outcome:row?.outcome??null,sha256:sha,
     ...stale?{stale_prior:true}:{},...independent!==undefined?{independent}:{},by},false);
    return {replayed:false,round,...view(key,roundsWith(key,e))};
   });
  },
  get:(key:unknown)=>view(keyArg(key)),
  /** The rounds that wait for loop_settle because their task ended, each with the wake that told it (told, or null). */
  pending(){
   const out:(Due&{told:number|null})[]=[];
   for(const [subject,rows] of all().by){
    const d=due(subject.slice('loop:'.length),fold(rows));
    if(d)out.push({...d,told:toldOf(d)?.seq??null});
   }
   return out;
  },
  /** From the post-commit listener: unrelated tasks need no write. */
  ended(id:number){
   const key=keyFor(id);
   return key===undefined?null:store.write(emit=>tell(emit,key,'ended'));
  },
  /** In a write: wakes the lead for every round that ended unsettled untold (at start: an end the hub stopped before telling). */
  sweep(emit:Emit){
   const told:HubEvent[]=[];
   for(const [subject,rows] of all().by){const e=tell(emit,subject.slice('loop:'.length),'sweep',fold(rows));if(e)told.push(e)}
   return told;
  },
  list(){
   const keys=new Map<string,number>();
   for(const e of all().all)keys.set(e.subject.slice('loop:'.length),e.seq);
   return [...keys].sort((x,y)=>y[1]-x[1]).slice(0,200).map(([key])=>{
    const v=view(key,roundsOf(key),false);
    return {key,repo:v.repo,pin:v.pin,status:v.status,terminal:v.terminal,rounds:v.totals.rounds,trials:{used:v.totals.trials.registered,max:v.max_trials},reconciled:v.totals.reconciled};
   });
  },
 };
}
export type LoopLedger=ReturnType<typeof loopLedger>;
export type Due={key:string,round:number,kind:Kind,task:number,task_state:string,attempt:number,outcome:string|null,outcomes:string[]};

/**
 * The lead's continuation of its loops (HUB.md, Experiment loops: when a round ends): when a round's task ends, one private
 * loop.round_ended tells the lead the loop, round and task, how it ended and how to settle it. At start, an end the hub
 * stopped before telling is told. Each ended attempt is told once, a settled round never. It opens, gives and settles
 * nothing. Per task end it reads the loops' own events, kept in memory (kept-events.ts), never the whole log.
 */
export function loopWakes(store:Store,log:(line:Record<string,unknown>)=>void=()=>{}){
 const ledger=loopLedger(store);
 // After the task's end commits, in a write of its own: a wake that fails never undoes the end, and the next start tells it.
 const safely=(f:()=>unknown)=>{try{f()}catch(error){log({level:'warn',job:'loop-wakes',error:String((error as Error)?.message??error).slice(0,300)})}};
 safely(()=>store.write(emit=>ledger.sweep(emit)));
 const off=store.listen(e=>{if(TASK_ENDS.has(e.type)&&/^\d+$/.test(e.subject))safely(()=>ledger.ended(Number(e.subject)))});
 return {stop:off};
}

/** Events only a lead token is given: an operator's token reads the rest of the log, not these (bus-server.ts, mcp.ts). The goal ledger's too (goals.ts). */
export const leadsAlone=(type:string)=>type.startsWith('loop.')||type.startsWith('goal.');

/** task_open's loop argument (mcp.ts): the round its task is opened as, checked before it is opened. */
export const loopOpenSchema={type:'object',additionalProperties:false,required:['key','round','kind','pin'],
 description:`The lead's only: open this task as a round of an experiment loop (HUB.md, Experiment loops), in one write with the task. The loop is asked first: a round out of order, past a stop, past a candidate waiting for validation or past max_trials, or while another round is unsettled, is refused and nothing is opened. The same key and round asked for again (same repo, commit, kind, prior and placement) answers the task that round has, with replayed: true, and opens nothing: title, instructions, context, priority and role are not compared nor applied (task_instruct changes that task). ref is the pin, or left out. A trial or a validation needs context with its prior's task, so the task reads it. Work opened without loop is not counted against any loop.`,
 properties:{key:{type:'string'},round:{type:'integer',minimum:0},kind:{type:'string',enum:[...KINDS]},pin:{type:'string',description:'The loop\'s full 40-digit commit'},
  max_trials:{type:'integer',minimum:1,maximum:loopLimits.maxTrials},
  prior:{type:'object',properties:{task:{type:['integer','string']},attempt:{type:'integer'},sha256:{type:'string'}},required:['task','attempt','sha256'],additionalProperties:false},
  why:{type:'string',maxLength:loopLimits.why,description:'Default: the task\'s why'}}};
