import {onlyAnswered} from './participants';
import {stepIdentity,type BacklogStep,type StepIdentity,type StepTrigger} from '../shared/underused';
import {createHash} from 'node:crypto';
import type {Outcome} from './outcomes';
import {redone,takes,type Coordinator} from './coordinator';
import {plannedSteps} from './plans';
import {graph,itemRef,planRef,replacementText} from './graph';
import {agentLogins,by as causeEdge,byPerson,weightOf} from './same-cause';
import {defaultRole} from './github-events';
import {againstLead,defaultRounds,dispositionOf,draftOfPull,eventsOf,latestRevision,liveDraft,parseCi,repliedTo,roundsMax,roundsSpent,whereOf,type Draft,type Drafts} from './drafts';
import {actsNext,decisionSaid,minute,type Disposition} from './disposition';
import {keptEvents} from './kept-events';
import type {Item,ProjectItems} from './project-items';
import {liveText,replacementIssues} from './scope-conflict';
import {closingIssues,failedRuns,squashCurrent,type PrStatus,type PrStatusApi} from './prs';
import {acceptanceLeftOut,acceptanceSaid,acceptanceSnapshot,assignedCriteria,claimsSaid,maxAccept,noImplementation,overlap,overlapsWith,pathsSaid,sameCauseSaid,shownCriterion,triageOf} from './quality';
import {itemRoom} from './room-names';
import {isWriter} from './rules';
import {leadMergeRepo,ruleOff,settingsOf} from './settings';
import {RETRO} from './catalog';
import {inTurns,loads} from './share';
import type {Store} from './store';
import {turns as makeTurns,type Keyed,type Seen,type Was} from './turns';
import {nonBlocking} from './nudges';
import type {Offer} from '../shared/bus';
import {ci,ge,gt,ne,noneOf,notNull,oneOf} from './rdb';

// The real backlog (HUB.md, Backlog; design/room-first.md C and G): per active project, the items that
// have a next step for agents and nothing in flight, with that step and why, from the hub's records
// and the project's open items (project-items.ts, read from GitHub and cached; webhooks keep the
// item table current in between). Free agents are filled from it, never with more work on items in
// flight; with nothing here, idle agents are fine.
//
// Steps, one per item:
//   triage  an open issue (or a person's pull request: review) no Kinetic task ever touched; an issue worked
//           on only without a triage (before the catalog: review, audit, benchmark...; untriaged)
//   fix     an issue whose triage finished with PATHS or ACCEPT and that no writer took up since; a
//           draft whose current revision a review asked changes on, with no writer
//   review  a draft revision that lacks a role the project's rules require (rules normally open it)
//   round   a draft's pull request with a red pipeline at Kinetic's head or a person's change request
//           since the last round, with no writer (draft_round {from: checks | review}); a Kinetic pull
//           request (a draft's, or one from before drafts) that conflicts with its base (from: conflict),
//           whose checks fail (checks) or whose Kinetic reviews asked for changes (findings), from pr_status
//   review  also: a Kinetic pull request the project's rules want a role on at its head (missing-role),
//           or, from before drafts, with no Kinetic review at its head; a person's pull request Kinetic
//           worked on with no Kinetic review at its current head (courtesy, as people-pr-review gives)
//   relook  an item a person updated (a comment, an edit, a review, a reopen) after its last result
// Every other open item of an active project is accounted for, with a reason (AccountReason) and a line
// of detail: in flight, held, asked, out of rounds, decided by the lead, a GitHub draft, a draft's pull
// request (its steps are on the issue), an inner link of a chain (only its tip is listed), an issue an open
// Kinetic pull request fixes, ready to merge or to publish (a person's or the lead's call), waiting on
// what is not agents' work (pending checks, a required approval, a dependency), reviewed at its head, the
// lead's account's own, a bot's, its pr_status not read yet (at most `reads` per pass), the rule or the role
// off, or the lead's to decide. Nothing is silently left out; paused projects are not listed.

export {stepIdentity,type BacklogStep,type StepIdentity,type StepTrigger} from '../shared/underused';
export type BacklogEntry={repo:string,number:number,kind:'issue'|'pr',title:string,url:string,author:string|null,
 next_role:string,step:BacklogStep,why:string,
 // since: when the item began waiting for this step (epoch ms); age_ms: how long ago that was.
 since:number,age_ms:number,
 // people: a person waits on it (their issue or pull request, their change request, their new word); else the hub's own pipeline.
 people:boolean,
 // What its task will need on a node: the role's requires in the project, else what the project's tasks of the role required last.
 requires:string[],
 // Live drafts and writers in the project whose paths touch the paths it is expected to touch (its triage's PATHS);
 // live: a writer works on that item now (only those hold auto-fill back; open drafts alone are information).
 overlaps:{number:number,paths:string[],live:boolean}[],
 paths?:string[],
 // A fix after triage: how many ACCEPT lines the triage gave (auto-fill opens only those with some).
 accept?:number,
 draft?:{id:number,revision:number,issue:number},
 // A round: from checks (a red pipeline), review (a person's change request), conflict (its base moved
 // under it) or findings (Kinetic's reviews asked for changes: tasks names them, head is where they stood).
 round?:{from:'checks'|'review'|'conflict'|'findings',pull:number,tasks?:string[],base?:string|null,head?:string|null},
 // A Kinetic pull request (a draft's, or one from before drafts): the blocker its step answers, and for
 // the tip of a chain stacked on other Kinetic pull requests, those below it (nearest first).
 // tasks: findings of roles that no longer exist that its review (blocker findings-unresolved) is to dispose of.
 kinetic?:{pull:number,blocker:string,legacy:boolean,chain?:number[],tasks?:string[]},
 // A review of a person's pull request (the courtesy review of people-pr-review): none yet, or none at its current head.
 courtesy?:boolean,
 // A triage of an issue worked only without one (before the catalog's triage, or never with PATHS or ACCEPT).
 untriaged?:boolean,
 // What the lead decided on it before, now over (a defer's end came, or a person spoke).
 was?:Was,
 // The exact step (HUB.md, Exact steps): absent where the hub cannot tell one episode from the next (a conflict round).
 identity?:StepIdentity};
export type Excluded={in_flight:number,held:number,asked:number,out_of_rounds:number,decided:number};
// Why an open item of an active project has no entry (HUB.md, Backlog, Accounted for): every open item is
// either an entry or accounted for with one of these, never silently missing.
export type AccountReason='in-flight'|'held'|'asked'|'out-of-rounds'|'decided'|'github-draft'|'draft-pull'|'chain-link'|'fixed-by'
 |'ready-to-merge'|'ready-to-publish'|'waits'|'complete'|'reviewed'|'own'|'bot'|'status-pending'|'closed'|'rule-off'|'no-role'|'lead-decides'|'draft'|'fixed-elsewhere'|'blocked'|'planned'|'superseded'|'unclassified';
// A writer's statement about a merged part, never a gate or proof of completion.
type PartReport={task:number,attempt:number,pull:number,report:string};
type PartClaim=PartReport&Omit<ReturnType<typeof claimsSaid>['claims'][number],'ref'>;
type ReportedCriterion={ref:string,text:string,status:PartClaim['disposition']|'unknown'|'conflict',claims:PartClaim[]};
export type PartEvidence={part_pulls:number[],unclaimed_accept:string[],accept_total:number,accept_left_out?:number,
 reports:PartReport[],reports_left_out?:number,criteria:ReportedCriterion[],claims_omitted?:true};
type Part={id:number,attempts:number,role:string,state:string,pull_url:string,output:string|null,merged_at:number};

function partEvidence(db:Store['db'],tr:NonNullable<ReturnType<typeof triageOf>>,parts:Part[]):PartEvidence{
 const snapshot=acceptanceSnapshot(tr.id,tr.attempts,tr.output),reports:PartReport[]=[];
 const criteria:ReportedCriterion[]=snapshot.map(c=>({...c,text:shownCriterion(c.text),status:'unknown',claims:[]}));
 const over=acceptanceLeftOut(tr.output),pulls=new Set<number>(),legacy:string[]=[];
 const flat=(t:string)=>t.toLowerCase().replace(/[\s*_`]+/g,' ').trim();
 let omitted=false,left=0;
 for(const p of parts){
  const pull=Number(/\/pull\/(\d+)$/.exec(p.pull_url)?.[1]);
  if(!(pull>0))continue;
  pulls.add(pull);
  if(!p.output||p.state!=='done'||!isWriter(p.role))continue;
  // Reopening retains the pull URL. Only a fresh publication can tie it to the new result.
  if(redone(db,p.id)&&!db.find<{data:string}>('event',{type:'task.published',subject:String(p.id)},{cols:['data']}).some(e=>{
   const pub=JSON.parse(e.data);
   return pub.kind==='pull_request'&&pub.url===p.pull_url&&pub.attempt===p.attempts;
  }))continue;
  const source={task:p.id,attempt:p.attempts,pull,report:`kinetic://tasks/${p.id}`};
  if(reports.length<maxAccept)reports.push(source);else left++;
  // Keep the historical quotation count only for prose reports. A stale receipt or a
  // malformed claim must never fall back to matching its evidence against the plan.
  if(!db.exists('event',{type:'task.acceptance',subject:String(p.id)})&&!/^CLAIM:/m.test(p.output)){
   legacy.push(flat(p.output));
   continue;
  }
  const parsed=claimsSaid(p.output,assignedCriteria(db,p.id,p.attempts));
  omitted||=parsed.omitted;
  for(const {ref,disposition,evidence} of parsed.claims){
   const c=criteria.find(c=>c.ref===ref)!;
   // One source per disposition bounds the list without hiding a late contradiction.
   if(c.claims.some(a=>a.disposition===disposition)){omitted=true;continue}
   c.claims.push({...source,disposition,evidence});
   c.status=c.claims.length===1?disposition:'conflict';
  }
 }
 const unclaimed=snapshot.filter(({text},i)=>{
  const {status}=criteria[i]!;
  return status!=='covered'&&(status!=='unknown'||!legacy.some(o=>o.includes(flat(text))));
 });
 return {part_pulls:[...pulls],unclaimed_accept:unclaimed.map(c=>shownCriterion(c.text)),accept_total:criteria.length,...over?{accept_left_out:over}:{},
  reports,...left?{reports_left_out:left}:{},criteria,...omitted?{claims_omitted:true}:{}};
}

// ref: the item it is accounted to (the pull request that fixes an issue, the tip of a chain, a draft's issue).
// blockers: for draft, the kinds of what keeps its latest revision from publication (draft_status blockers).
export type Accounted={repo:string,number:number,kind:'issue'|'pr',title:string,url:string,author:string|null,reason:AccountReason,detail:string,ref?:number,outcomes?:Outcome[],head?:string|null,evidence?:PartEvidence,blockers?:string[],undecided?:Undecided};
// What becomes of a draft after "No more rounds" is open (disposition.ts): since when, for which revision, and the hub's
// question about it, null while it is not asked yet.
export type Undecided={since:number,age_ms:number,revision:number,question:number|null};
// The counts kept as excluded (before 1.8) for the reasons they named.
const excludedKey:Partial<Record<AccountReason,keyof Excluded>>={'in-flight':'in_flight',held:'held',asked:'asked','out-of-rounds':'out_of_rounds',decided:'decided'};
// Entries the lead decided on, left out while the decision stands.
export type Decided={repo:string,number:number,title:string,next_role:string}&Was;
export type Taker={pin:string,name:string|null};
export type MatchedEntry=BacklogEntry&{takers:Taker[],assign?:Taker,waits_for?:number};
// A free node as capacity sees it.
export type FreeNode={pin:string,name:string|null,login:string|null,account:number|null,free:number,chosen:'all'|string[],tools:Record<string,unknown>|null,agents_detail:unknown[],drafts?:boolean};
export type BacklogReport={entries:MatchedEntry[],total:number,takeable:number,fillable:number,free:number,
 projects:{repo:string,entries:number,open:number,accounted:number,source:'github'|'hub',fetched_at:number|null,truncated:boolean}[],excluded:Excluded,
 // Every open item without an entry, with why (only when asked for: at most maxAccounted), and their counts by reason.
 accounted?:Accounted[],accounted_total:number,accounted_counts:Partial<Record<AccountReason,number>>,
 // The drafts whose decision after "No more rounds" is open (those of accounted with undecided), the oldest first: at most
 // maxAccounted, whatever else the accounted list holds, and how many there are.
 undecided?:Accounted[],undecided_total:number,
 decided:Decided[],computed_at:number};

const maxEntries=50,maxAccounted=200;
const isBot=(login:string|null|undefined)=>!login||/\[bot\]$/i.test(login);
const day=(ms:number)=>new Date(ms).toISOString().slice(0,10);

export function backlog(store:Store,coord:Pick<Coordinator,'role'|'needs'|'runNeeds'>,o:{items?:ProjectItems|null,drafts?:Drafts|null,rounds?:number,
 publishing?:(task:number)=>boolean,roundPending?:(draft:number)=>boolean,
 // pr_status (prs.ts): where Kinetic's own pull requests stand; without it they are not listed.
 prs?:Pick<PrStatusApi,'get'>|null,
 // A draft's pull request found at another head than the one the hub asked people about its checks at (a push whose webhook
 // never came): its question is looked at again (pull-rounds.ts, moved), which reads GitHub to be sure before it retires it.
 moved?:(repo:string,pull:number,head:string)=>void,
 // At most this many pull requests' pr_status are read from GitHub per backlog pass (the rest on the next passes).
 reads?:number,
 // A project's open items are read again from GitHub at most this often, and no sooner than minMs after a webhook said they changed.
 refreshMs?:number,minMs?:number,log?:(line:Record<string,unknown>)=>void}={}){
 const {db}=store,log=o.log??(()=>{});
 const kg=graph(store);
 const refreshMs=o.refreshMs??5*60_000,minMs=o.minMs??30_000,rounds=o.rounds??defaultRounds,reads=o.reads??10;
 const snaps=new Map<string,{items:Item[],at:number,truncated:boolean}>();
 // When the hub first listed an item without GitHub's created_at (or an item.opened): its waiting starts there.
 const firstSeen=new Map<string,number>();
 const seen=(repo:string,number:number)=>{const k=`${repo.toLowerCase()}#${number}`;let t=firstSeen.get(k);if(t===undefined){t=store.now();firstSeen.set(k,t)}return t};
 const dirty=new Set<string>();
 // Webhooks about an item's list (opened, closed, edited) mark the project's snapshot old.
 store.listen(e=>{if((e.type==='item.opened'||e.type==='item.closed'||e.type==='item.updated')&&typeof e.data?.repo==='string')dirty.add(e.data.repo.toLowerCase())});

 // Kinetic's own pull requests, as pr_status has them (several GitHub reads each): normally read again every
 // six refreshMs (30 minutes), and no sooner than minMs after something said the pull request changed
 // (pr.status, a webhook, a task on it).
 const pullRefreshMs=refreshMs*6;
 // tasks: the hub's ended tasks on the pull request when its read began (tasksMark). A read begun before one of
 // them ended (a review done meanwhile) is not gone by, and is read again on the next pass whatever minMs says:
 // once per task that ends, ahead of the others within the budget. read: the order in which the read that gave s (or failed)
 // was started. began: when the read that gave s began (at: of a failed one too, dated back so that it is tried again).
 const pulls=new Map<string,{read:number,at:number,s:PrStatus|null,began?:number,error?:string,tasks:string}>();
 // Marked changed, with the mark's generation: a mark made while a read was under way outlives that read.
 const pullsDirty=new Map<string,number>();
 let generation=0;
 const pk=(repo:string,n:number)=>`${repo.toLowerCase()}#${n}`;
 // Replacement evidence outlives individual status reads. A list can move ahead
 // while status is cached, and neither source can undo a newer observation.
 const latest=new Map<string,{at:number,draft?:boolean,links?:Set<number>}>();
 function observe(k:string,at:number|null,draft=false,links?:Set<number>){
  if(at===null)return;
  const old=latest.get(k);
  if(old&&old.at>at)return;
  const next=old?.at===at?old:{at};
  if(draft)next.draft=true;
  // Edits in the same GitHub second are unordered. Only links common to all survive.
  if(links)next.links=next.links?next.links.intersection(links):links;
  latest.set(k,next);
 }
 const mark=(k:string)=>{pullsDirty.set(k,++generation)};
 // The hub moved a draft's pull request to a head of its own: what was read of the head before says nothing of it,
 // and neither does a read under way meanwhile (#375). It is read again on the next pass, ahead of the others.
 const published=new Map<string,number>();
 let cleared=0;
 // Whether the hub published to the pull request since a read that began at generation from.
 const republished=(k:string,from:number)=>(published.get(k)??cleared)>from;
 const headWritten=new Set(['draft.publishing','draft.published','draft.credited','draft.footer']);
 store.listen(e=>{
  if(!headWritten.has(e.type)||typeof e.data?.sha!=='string'||!Number.isSafeInteger(e.data?.draft))return;
  const d=db.get<{repo:string,pull_url:string|null}>('draft',{id:e.data.draft},{cols:['repo','pull_url']});
  const m=d?.pull_url?/\/pull\/(\d+)$/.exec(d.pull_url):null;
  if(!d||!m)return;
  const k=pk(d.repo,Number(m[1]));
  // Kept as small as pulls. A read under way when it is cleared went before the clearing's generation, so it is
  // still refused (below) and only read again.
  if(published.size>2000){published.clear();cleared=generation}
  pulls.delete(k);mark(k);published.set(k,generation);
 });
 store.listen(e=>{
  const d=e.data??{};
  // A comparison depends on both pulls, even when the replacement was still open.
  // Don't wait for minMs after either side changes.
  if(['item.closed','item.opened','item.updated'].includes(e.type)&&d.kind==='pr'&&typeof d.repo==='string'){
   const k=pk(d.repo,d.number);
   for(const [key,c] of pulls)if(c.s?.duplicate_review&&(key===k||pk(c.s.repo,c.s.duplicate_review.replacement)===k))pulls.delete(key);
  }
  if((e.type==='pr.status'||(e.type.startsWith('item.')&&d.kind==='pr'))&&typeof d.repo==='string'&&Number.isSafeInteger(d.number))mark(pk(d.repo,d.number));
  else if(e.type.startsWith('task.')&&/^\d+$/.test(e.subject)){
   const t=db.get<{repo:string,number:number,kind:string,pull_url:string|null}>('task',{id:Number(e.subject)},{cols:['repo','number','kind','pull_url']});
   if(t?.kind==='pr')mark(pk(t.repo,t.number));
   const m=t?.pull_url?/\/pull\/(\d+)$/.exec(t.pull_url):null;
   if(t&&m)mark(pk(t.repo,Number(m[1])));
  }
 });
 // Whether a pull request is a draft on GitHub, as last dated by GitHub: its list entry (updated_at), what the webhooks
 // said (pr_observation) or the read right before a review opens (draftReads). On a tie the webhooks go before the list,
 // and a read before both until another webhook comes. The hub's own clock dates none of them: checks and comments move
 // the item's updated_at. Webhooks with no date say nothing against the list.
 const draftReads=new Map<string,number>();   // the pull requests such a read found to be drafts, by its updated_at
 type DraftRow={draft:number,pr_observation:string|null};
 const dated=(s:unknown)=>{const t=typeof s==='string'?Date.parse(s):NaN;return Number.isFinite(t)?t:null};
 const observedAt=(r:DraftRow|null|undefined):number|null=>r?.pr_observation?JSON.parse(r.pr_observation).at??null:null;
 const draftRow=(repo:string,number:number)=>db.get<DraftRow>('item',{repo:ci(repo),number},{cols:['draft','pr_observation']});
 function draftNow(repo:string,number:number,listed:Item|undefined,row:DraftRow|null|undefined):{draft:boolean,at:number|null}{
  let draft=listed?listed.draft:row?.draft===1,at=listed?dated(listed.updated_at):null;
  const hook=observedAt(row),read=draftReads.get(pk(repo,number));
  if(hook!==null&&(at===null||hook>=at)){draft=row!.draft===1;at=hook}
  if(read!==undefined&&(at===null||read>=at)){draft=true;at=read}
  return {draft,at};
 }
 store.listen(e=>{
  const d=e.data??{};
  if(!['item.opened','item.updated','item.reviewed','item.closed'].includes(e.type)||d.kind!=='pr'||typeof d.repo!=='string')return;
  const read=draftReads.get(pk(d.repo,d.number));
  if(read!==undefined&&(observedAt(draftRow(d.repo,d.number))??-Infinity)>=read)draftReads.delete(pk(d.repo,d.number));
 });
 // The same as things are now, asked before work opens by itself (autofill.ts). pr: GitHub's answer for it, just read: it
 // decides unless something later-dated is known; with the same date or none, either one saying draft is enough.
 function drafted(repo:string,number:number,pr?:Record<string,any>):boolean{
  const known=draftNow(repo,number,snaps.get(repo.toLowerCase())?.items.find(i=>i.number===number),draftRow(repo,number));
  if(!pr)return known.draft;
  const at=dated(pr.updated_at),draft=pr.draft===true;
  if(at!==null&&known.at!==null&&at<known.at)return known.draft;
  const still=draft||(known.draft&&(at===null||at===known.at));
  if(draft&&at!==null)draftReads.set(pk(repo,number),at);
  else if(!still)draftReads.delete(pk(repo,number));   // ready since that read
  return still;
 }
 // The hub's tasks on these items that ended (id, state, attempt for reopens, stale), by number: what a pr_status read sees of them.
 // Tasks still queued or running are left out: one starting or moving between those states asks no new read.
 function tasksMark(repo:string,numbers:number[]){
  const m=new Map<number,string>();
  if(!numbers.length)return m;
  for(const t of tasksOn(repo,numbers))if(!live.has(t.state))m.set(t.number,`${m.get(t.number)??''}${t.id}:${t.state}:${t.attempts}${t.stale_at!==null?'~':''};`);
  return m;
 }
 // Whether a read still says what the tasks on the pull request are: none of them changed since it began.
 const fresh=(c:{tasks:string},now:string)=>c.tasks===now;
 const staleSquash=(k:string,s:PrStatus)=>{
  const current=squashCurrent.get(s);
  return !!current&&s.ready_to_merge&&(pullsDirty.has(k)||!current()||(latest.get(k)?.at??0)>(s.updated_at??0));
 };
 // Ordinary reads take priority across all projects, ahead of repeat green checks.
 const due=(k:string,now:number,tasks:string)=>{
  const c=pulls.get(k);
  return !c||now-c.at>=pullRefreshMs||
   !c.error&&!fresh(c,tasks)||pullsDirty.has(k)&&now-c.at>=minMs;
 };
 // Concurrent passes can finish out of order. An older response must not restore a link
 // after the newer read invalidated it, even when that newer read failed.
 let started=0;
 async function fetchPull(repo:string,number:number){
  const k=pk(repo,number),c=pulls.get(k),now=store.now(),gen=pullsDirty.get(k),tasks=tasksMark(repo,[number]).get(number)??'',pub=generation;
  const read=++started;
  try{
   const s=await o.prs!.get(repo,number,true);
   observe(k,s.updated_at);
   if(republished(k,pub))return;
   if((pulls.get(k)?.read??0)>read)return;
   if(pulls.size>2000)pulls.clear();
   pulls.set(k,{read,at:now,s,began:now,tasks});
   // Something said it changed while it was read: read again after minMs.
   if(pullsDirty.get(k)===gen)pullsDirty.delete(k);
  }catch(e){
   if((pulls.get(k)?.read??0)>read)return;
   const error=String((e as Error)?.message??e).slice(0,200);
   log({level:'warn',job:'backlog',repo,number,error});
   if(republished(k,pub))return;
   // Never fall back to a green live squash after a failed refresh.
   const s=c?.s?.ready_to_merge&&squashCurrent.has(c.s)?null:c?.s??null;
   pulls.set(k,{read,at:now-pullRefreshMs+minMs,s,began:c?.began,error,tasks:c?c.tasks:tasks});
  }
 }
 // Reads the pr_status of the pull requests asked for that are due, at most budget.left of them (those whose
 // tasks changed since their read first, then never read, then the oldest), four at a time. The rest keep the
 // status read before, or are pending.
 async function readPulls(repo:string,want:number[],budget:{left:number}){
  const take=want.slice(0,Math.max(0,budget.left));
  budget.left-=take.length;
  for(let i=0;i<take.length;i+=4)await Promise.all(take.slice(i,i+4).map(n=>fetchPull(repo,n)));
  return new Set(want.slice(take.length));
 }
 function pendingReads(repo:string,numbers:number[]){
  const ordinary:number[]=[],repeat:number[]=[];
  if(!o.prs)return {ordinary,repeat};
  const unique=[...new Set(numbers)],now=store.now(),marks=tasksMark(repo,unique);
  const tasks=(n:number)=>marks.get(n)??'';
  const changed=(n:number)=>{const c=pulls.get(pk(repo,n));return c&&!fresh(c,tasks(n))?0:1};
  for(const n of unique){
   const k=pk(repo,n),s=pulls.get(k)?.s;
   if(due(k,now,tasks(n)))ordinary.push(n);
   else if(s?.ready_to_merge&&squashCurrent.has(s))repeat.push(n);
  }
  ordinary.sort((a,b)=>changed(a)-changed(b)||(pulls.get(pk(repo,a))?.at??-Infinity)-(pulls.get(pk(repo,b))?.at??-Infinity)||a-b);
  repeat.sort((a,b)=>pulls.get(pk(repo,a))!.read-pulls.get(pk(repo,b))!.read);
  return {ordinary,repeat};
 }
 // What the backlog knows of a pull request's status: null when it was never read.
 const peek=(repo:string,number:number)=>pulls.get(pk(repo,number))??null;

 async function openItems(repo:string){
  const k=repo.toLowerCase(),s=snaps.get(k),now=store.now();
  if(o.items&&(!s||now-s.at>refreshMs||(dirty.has(k)&&now-s.at>minMs))){
   try{
    const r=await o.items.list(repo);
    for(const i of r.items)if(i.kind==='pr'){
     const key=pk(repo,i.number),at=dated(i.updated_at);
     observe(key,at,i.draft&&at!==null&&at>(pulls.get(key)?.s?.updated_at??0));
    }
    snaps.set(k,{items:r.items,at:now,truncated:r.truncated});dirty.delete(k);
   }catch(e){
    log({level:'warn',job:'backlog',repo,error:String((e as Error)?.message??e).slice(0,200)});
    // No GitHub (no App) or GitHub down: the item table, and the last snapshot if any.
    if(!s)snaps.set(k,{items:[],at:now-refreshMs+minMs,truncated:false});
   }
  }
  return snaps.get(k)??null;
 }

 // An entry with its exact step, when it has one.
 function exact<E extends Omit<BacklogEntry,'age_ms'|'requires'|'overlaps'|'identity'>&{overlaps?:BacklogEntry['overlaps']}>(e:E,x:Parameters<typeof stepIdentity>[1]|null):E&{identity?:StepIdentity}{
  if(!x)return e;
  if(x.trigger.kind==='no-task'){
   const opened=keptEvents(db,'backlog.openings',['item.opened'],r=>r.seq).by.get(`${e.repo}#${e.number}`)?.at(-1);
   if(opened)x.trigger.event=opened;
  }
  const {task,tasks}=x.trigger;
  const ids=tasks??(task===undefined?[]:[String(task)]);
  if(ids.length){
   // A reopened task can finish twice at one revision. Keep the end of each task alongside its ID.
   const ends=keptEvents(db,'backlog.ends',['task.done','task.cancelled','task.abandoned','task.superseded','task.reopened'],r=>r.type==='task.reopened'?0:r.seq).by;
   x.trigger.completions=ids.map(id=>ends.get(id)?.at(-1)??0);
  }
  const identity=stepIdentity(e,x);
  return identity?{...e,identity}:e;
 }

 // ---- what the hub's records say about an item
 // What a pass asks of each item is read for all of them at once, and again only once its table changed (rdb.ts, memo):
 // a query goes over its whole table and holds the hub meanwhile, so one for each item stops everyone who waits on it.
 type T={id:number,attempts:number,repo:string,target:string|null,base:string|null,number:number,kind:string,role:string,state:string,ended_at:number|null,created_at:number,requires:string|null,
  stale_at:number|null,parent:number|null,credit_selection:number|null,pull_url:string|null};
 const live=new Set(['open','assigned','waiting']);
 const taskIndex=()=>db.memo('backlog.tasks',['task'],()=>{
  const item=new Map<string,T[]>(),pull=new Set<string>(),needs=new Map<string,string>();
  for(const t of db.find<T>('task',{},{order:'id',cols:['id','attempts','repo','target','base','number','kind','role','state','ended_at','created_at','requires','stale_at','parent','credit_selection','pull_url']})){
   const k=pk(t.repo,t.number),of=item.get(k);
   if(of)of.push(t);else item.set(k,[t]);
   if(t.pull_url)pull.add(t.pull_url.toLowerCase());
   if(t.requires!==null)needs.set(`${t.repo.toLowerCase()} ${t.role}`,t.requires);   // the newest task's
  }
  return {item,pull,needs};
 });
 const tasksAt=(repo:string,number:number):readonly T[]=>taskIndex().item.get(pk(repo,number))??[];
 const tasksOn=(repo:string,numbers:number[]):T[]=>[...new Set(numbers)].flatMap(n=>tasksAt(repo,n).filter(t=>t.parent===null&&t.credit_selection===null)).sort((a,b)=>a.id-b.id);
 const holds=()=>db.memo('backlog.holds',['pr_hold'],()=>new Set(db.find<{repo:string,number:number}>('pr_hold',{},{cols:['repo','number']}).map(h=>pk(h.repo,h.number))));
 const held=(repo:string,number:number)=>holds().has(pk(repo,number));
 // The rooms with a question to people that nobody answered or dismissed (the lead's ask, the hub's questions about rounds and checks).
 // A reply to a question answers it, apart from the lead's own word under it not given as its answer and that of somebody who
 // does not decide it (undecided, rooms.ts), as in settle.ts.
 const askedRooms=()=>db.memo('backlog.asked',['message','need_dismissed'],()=>{
  type M={seq:number,room:string,ts:number,about:string|null,mentions:string};
  // A question about a hold (nudges.ts) waits on nobody's work: the item's work goes on meanwhile.
  const open=new Map(db.find<M>('message',{kind:'question'},{cols:['seq','room','ts','about','mentions']})
   .filter(q=>!(q.about!==null&&nonBlocking.has(q.about))&&q.mentions.trim().split(' ').some(m=>m!==''&&m!=='lead'&&m!=='brain'&&m!=='advisor')).map(q=>[q.seq,q]));
  if(open.size)for(const r of db.find<{seq:number,room:string,kind:string,from_scope:string|null,reply_to:number}>('message',{reply_to:oneOf([...open.keys()]),undecided:0},{order:'seq',cols:['seq','room','kind','from_scope','reply_to']}))
   if(r.seq>r.reply_to&&open.get(r.reply_to)?.room===r.room&&!(r.from_scope==='lead'&&!['answer','approval.reply'].includes(r.kind)))open.delete(r.reply_to);
  if(open.size)for(const d of db.find<{seq:number}>('need_dismissed',{seq:oneOf([...open.keys()])},{cols:['seq']}))open.delete(d.seq);
  // The newest in each room, for whoever reads why its item waits.
  const rooms=new Map<string,M>();
  for(const q of open.values())if(!(rooms.get(q.room)?.seq!>q.seq))rooms.set(q.room,q);
  return rooms;
 });
 const asked=(repo:string,number:number)=>askedRooms().has(itemRoom(repo,number));
 // The first answer to a question in room: a reply not marked undecided, from a person or given as an answer
 // (the lead's own word under it counts only as an answer), with who gave it and its text.
 function answerTo(room:string,q:number):{who:string,text:string}|null{
  for(const r of db.find<{seq:number,kind:string,from_kind:string,from_login:string|null,from_name:string|null,from_scope:string|null}>('message',{room,reply_to:q,undecided:0},
   {order:'seq',cols:['seq','kind','from_kind','from_login','from_name','from_scope']})){
   if(r.from_kind!=='person'&&r.kind!=='answer')continue;
   const d=db.get<{data:string}>('event',{seq:r.seq},{cols:['data']});
   const x=d?JSON.parse(d.data):{};
   return {who:r.from_login??r.from_name??'someone',text:String(x.choice??x.text??'').replace(/\s+/g,' ').trim()};
  }
  return null;
 }
 // What people did on GitHub (not Kinetic's App, not a bot), by item, oldest first.
 const wordsOn=()=>keptEvents<{seq:number,ts:number,who:string,what:string}>(db,'backlog.words',['item.opened','item.commented','item.updated','item.reviewed'],r=>{
  const d=JSON.parse(r.data);
  const who=r.type==='item.commented'?d.comment?.author??d.by:r.type==='item.reviewed'?d.review?.author??d.by:d.by;
  if(isBot(who)||d.comment?.kinetic||d.review?.bot)return null;
  if(r.type==='item.opened'&&d.action!=='reopened')return null;
  if(r.type==='item.updated'&&!['edited','reopened'].includes(d.action))return null;
  return {seq:r.seq,ts:r.ts,who,what:r.type==='item.commented'?'commented':r.type==='item.reviewed'?`reviewed (${d.review?.state??'commented'})`:r.type==='item.opened'?'reopened it':'edited it'};
 }).by;
 // A webhook may be newer than the cached pr_status. Keep withdrawals alongside requests.
 const checksOn=()=>keptEvents<{ts:number,head:string,failed:boolean}>(db,'backlog.checks',['item.checks'],r=>{
  const v=JSON.parse(r.data);
  return v.check?.sha?{ts:r.ts,head:v.check.sha,failed:v.checks==='failure'}:null;
 }).by;
 // A head the hub wrote on the draft's pull request and replaced since: its checks say nothing of the current one.
 const replaced=(d:Draft,head:string)=>!!d.pushed_sha&&head!==d.pushed_sha
  &&eventsOf(db,{subject:`${d.repo}#${d.number}`,type:oneOf([...headWritten])}).some(e=>e.data?.draft===d.id&&e.data.sha===head);
 function stillFailing(d:Draft,key:string,head:string,p:ReturnType<typeof peek>){
  if(replaced(d,head))return false;
  const check=checksOn().get(key)?.findLast(c=>c.head===head);
  if(!p?.s||check&&check.ts>p.at)return check?.failed??true;
  if(p.s.head.sha!==head)return false;
  const {checks}=p.s;
  if(checks.state==='failure')return true;
  // A green merge gate can omit failed optional jobs. Keep the pipeline result
  // when the gate is selective or GitHub didn't list any runs.
  return !!check?.failed&&(!!checks.required||checks.state==='none');
 }
 const requestsOn=()=>keptEvents<{seq:number,ts:number,author:string,requested:boolean}>(db,'backlog.requests',['item.reviewed'],r=>{
  const v=JSON.parse(r.data).review;
  return v&&!isBot(v.author)&&!v.bot&&['changes_requested','approved','dismissed'].includes(v.state)?{seq:r.seq,ts:r.ts,author:v.author,requested:v.state==='changes_requested'}:null;
 }).by;
 // The last message of a person in each room.
 const lastInRoom=()=>db.memo('backlog.spoke',['message'],()=>new Map(db.find<{seq:number,room:string,ts:number,from_login:string|null}>('message',{from_kind:'person'},
  {order:'seq',cols:['seq','room','ts','from_login']}).map(m=>[m.room,m])));
 // The latest word of a person on the item after ts: on GitHub (not Kinetic's App, not a bot) or in its room. Its first
 // `opened` is none: the item may have been known, worked on and decided on from GitHub's list before that webhook came.
 function personAfter(repo:string,number:number,ts:number):{seq:number,ts:number,who:string,what:string,since?:number}|null{
  const said=wordsOn().get(`${repo}#${number}`)?.findLast(w=>w.ts>ts);
  const m=lastInRoom().get(itemRoom(repo,number));
  if(!m||m.ts<=ts||said&&(said.ts>m.ts||said.ts===m.ts&&said.seq>m.seq))return said??null;
  // Name the later word, but keep the waiting time used for sorting and turns when GitHub spoke too.
  return {seq:m.seq,ts:m.ts,who:m.from_login??'a person',what:'wrote in its room',since:said?.ts};
 }
 const turns=makeTurns(store,{personAfter,headRead:(repo,number)=>{const s=peek(repo,number)?.s;return s?.head.sha?{sha:s.head.sha,at:s.head_at,seen:s.updated_at,changed:pullsDirty.has(pk(repo,number))}:null}});
 const hasRole=(role:string,repo:string)=>!!coord.role(role,repo);
 function requires(role:string,repo:string):string[]{
  const own=coord.needs({requires:null,role,repo});
  if(own.length)return own;
  const last=taskIndex().needs.get(`${repo.toLowerCase()} ${role}`);
  return last!==undefined?coord.needs({requires:last,role,repo}):[];
 }
 const spent=(d:Draft)=>o.drafts?o.drafts.spent(d):roundsSpent(db,d,rounds);

 type Known={number:number,kind:'issue'|'pr',title:string,url:string,author:string|null,created:number|null,draft:boolean};
 // since: for the residual of a part (evidence), when its last part merged; the lead's defer or skip of it
 // (backlog_decide, next_role lead) stands until something newer (turns.ts). Not reported.
 type Account={reason:AccountReason,detail:string,ref?:number,outcomes?:Outcome[],head?:string|null,evidence?:PartEvidence,blockers?:string[],since?:number,undecided?:Undecided};
 type Out={entry?:Omit<BacklogEntry,'age_ms'|'requires'|'overlaps'>&{overlaps?:BacklogEntry['overlaps']},account?:Account,
  // A pull request Kinetic may have opened: classified with the project's others once their pr_status is read (chains).
  kinetic?:Known};
 const acc=(reason:AccountReason,detail:string,ref?:number,status?:PrStatus):Out=>({account:{reason,detail,...status&&reason==='lead-decides'?{head:status.head.sha}:{},...ref!==undefined?{ref}:{}}});
 // The project's open pull requests, Kinetic fixes and possible lead replacements by issue,
 // and the pull requests whose status this pass needs or is still waiting for.
 type Pass={leadLogins:Set<string>,openPulls:Set<number>,fixers:Map<number,number>,replacements:Map<number,PrStatus[]>,pending:number,read:Set<number>,began:number};
 const sha12=(s:string|null|undefined)=>(s??'').slice(0,12)||'unknown';
 const liveOf=(tasks:T[])=>tasks.filter(t=>live.has(t.state));
 const inFlight=(tasks:T[])=>acc('in-flight',`${liveOf(tasks).slice(0,3).map(t=>`${t.role} (task ${t.id}, ${t.state==='open'?'queued':t.state})`).join(', ')} on it now`);
 // Whose answer an item waits for, and since when.
 const askedWhy=(repo:string,...numbers:(number|null)[])=>{
  const q=numbers.flatMap(n=>n===null?[]:askedRooms().get(itemRoom(repo,n))??[])[0];
  const to=q?.mentions.trim().split(' ').filter(m=>!['','lead','brain','advisor'].includes(m)).map(m=>`@${m}`).join(', ');
  return `a question to people in its room waits for an answer${q?`: ${to}, since ${minute(q.ts)}`:''}`;
 };
 const pendingWhy=(p:Pass)=>`its pr_status is not read yet: the backlog reads at most ${reads} pull requests from GitHub per pass and reads it on a coming pass (${p.pending} waiting)`;
 // The GitHub logins of the lead's tokens: their pull requests are people's to merge.
 const leadLogins=()=>new Set(db.find<{github:string}>('token',{scope:'brain',revoked_at:null,github:notNull},{cols:['github']}).map(r=>r.github.toLowerCase()));

 // The next step on a Kinetic pull request from its pr_status, or null: nothing for agents (ready to merge,
 // checks pending, something running at its head, a person's change request, only a dependency).
 // legacy: from before drafts, where no review inside Kinetic came first, so no Kinetic review at its
 // head is a review to give.
 type PullStep={step:'round',from:'conflict'|'checks'|'findings',detail:string,tasks?:string[]}|{step:'review',role:string,detail:string,tasks?:string[]}|{step:'lead',detail:string};
 function pullStep(s:PrStatus,legacy:boolean):PullStep|null{
  if(s.state!=='open'||s.draft)return null;
  // Read by Kinetic at its head: a role that reads (not a writer, not retro) finished there.
  const read=s.roles.some(r=>r.current&&!r.stale&&r.state==='done'&&!isWriter(r.role)&&r.role!==RETRO);
  // Ready to merge is a person's or the lead's call (or auto-merge's), unless nothing of Kinetic's ever read it.
  if(s.ready_to_merge&&(!legacy||read))return null;
  const b=(k:string)=>s.blockers.find(x=>x.kind===k);
  const conflict=b('conflicts')??b('base-conflict');
  if(conflict)return {step:'round',from:'conflict',detail:conflict.detail};
  const checks=b('checks-failing');
  if(checks)return {step:'round',from:'checks',detail:checks.detail};
  const found=[b('verdict-changes'),b('findings-unresolved')].filter(x=>!!x);
  // Only findings of roles that no longer exist (carried.ts): no writer round answers them, a result of the
  // role they are carried to at this head does, by its disposition of each.
  // Once a result of that role at this head was asked about one and did not clear it, another one would be
  // asked the same again: outstanding is a writer round's (the findings' round below), saying nothing the lead's.
  const carried=s.carried??[];
  if(carried.length&&found.every(x=>x.kind==='findings-unresolved'&&(x.tasks??[]).every(t=>carried.some(c=>c.task===t)))){
   const fresh=carried.filter(c=>!c.asked);
   if(fresh.length){
    const to=fresh[0]!.to,mine=fresh.filter(c=>c.to===to);
    return {step:'review',role:to,detail:`${mine.map(c=>`${c.role} (task ${c.task})`).join(', ')} asked for changes and no longer ${new Set(mine.map(c=>c.role)).size===1?'exists':'exist'}: its findings are carried to ${to}, which disposes of ${mine.map(c=>`task ${c.task}`).join(', ')} at this head`,tasks:mine.map(c=>c.task)};
   }
   if(!carried.some(c=>c.asked?.outcome==='outstanding'))
    return {step:'lead',detail:`${carried.map(c=>`${c.to} (task ${c.asked!.task}) was asked to dispose of ${c.role}'s task ${c.task} at this head and said nothing of it`).join('; ')}: the lead decides (a round from the findings, or ${carried[0]!.to} again)`};
  }
  if(found.length)return {step:'round',from:'findings',detail:found.map(x=>x.detail).join('; '),tasks:[...new Set(found.flatMap(x=>x.tasks??[]))]};
  if(b('running'))return null;
  const miss=s.missing_roles.find(r=>!s.running.some(x=>x.current&&x.role===r));
  if(miss)return {step:'review',role:miss,detail:b('missing-role')?.detail??`the project's rules want ${miss} at this head, not done yet`};
  if(legacy&&!read&&!s.running.some(x=>x.current))
   return {step:'review',role:defaultRole.pr,detail:`no Kinetic review at its head ${(s.head.sha??'').slice(0,12)}`};
  return null;
 }
 // Local results and their completion sequences were checked at the answer. Only GitHub
 // can confirm the head and whether a conflict or different failing checks took precedence.
 async function currentPull(id:StepIdentity){
  if(!id.pull||!id.head||!o.items)return false;
  const t=id.trigger;
  const blockers=t.kind!=='person'&&t.kind!=='no-task'&&t.kind!=='unreviewed-head';
  const runs=await o.items.answerPull(id.repo,id.pull,id.head,blockers);
  if(!runs)return false;
  return t.kind==='checks'?runs.length===t.runs?.length&&runs.every((n,i)=>n===t.runs![i]):runs.length===0;
 }
 // Why a Kinetic pull request with no step for agents waits: what stands between it and a merge.
 function waiting(s:PrStatus):Account{
  if(s.state!=='open')return {reason:'closed',detail:`${s.state} on GitHub since the project's list was read`};
  // Kinetic's own pull request turned into a draft (a hold from before pr_hold): never someone else's
  // unfinished work, so it is the lead's to decide, not left to wait for ever.
  if(s.draft)return {reason:'lead-decides',detail:'Kinetic\'s own pull request is a draft on GitHub (turned so to hold it): the lead decides: mark it ready for review so the pipeline finishes it, fold it into a consolidation, or close it as superseded'};
  if(staleSquash(pk(s.repo,s.number),s))return {reason:'status-pending',detail:'Rayforce dev squash unknown: waiting for current head evidence'};
  if(s.ready_to_merge)return {reason:'ready-to-merge',detail:'ready to merge: a person\'s or the lead\'s call (or auto-merge\'s)'};
  const b=s.blockers;
  const asked=b.find(x=>x.kind==='changes-requested');
  if(asked)return {reason:'lead-decides',detail:`${shortWhy(asked.detail)}: a round from a person's change request is the lead's to give`};
  const run=b.find(x=>x.kind==='running');
  if(run)return {reason:'in-flight',detail:shortWhy(run.detail)};
  const scope=b.find(x=>x.kind==='scope-mismatch');
  if(scope)return {reason:'lead-decides',detail:shortWhy(`settle its scope (draft_scope; draft_status scope_mismatch says how): ${scope.detail}`)};
  return {reason:'waits',detail:shortWhy(b.map(x=>x.detail).join('; ')||'nothing for agents at its head')};
 }
 const shortWhy=(detail:string)=>detail.length>240?detail.slice(0,239)+'…':detail;

 // Whether the head that checks were told of (a draft's ci) is behind the pull request: the head the hub keeps of it (webhooks)
 // or the one a pr_status read begun since they were told gave (a webhook may be missed) moved on. Neither known otherwise: what
 // was told stands, also while a read fails.
 const movedTo=(repo:string,pull:number,head:string,told:number)=>{
  const p=peek(repo,pull),read=p?.s&&(p.began??-Infinity)>=told?p.s.head.sha:null;
  return [read,db.get<{head:string|null}>('item',{repo:ci(repo),number:pull,kind:'pr'},{cols:['head']})?.head].find(h=>!!h&&h!==head)??null;
 };
 const movedFrom=(repo:string,pull:number,head:string,told:number)=>movedTo(repo,pull,head,told)!==null;
 // The hub's question about a draft's checks at a head its pull request moved from, unanswered: looked at again on every pass,
 // at most once a minute (whether a read since changed what pr_status tells or not), until it is retired or answered.
 const retrying=new Map<number,number>();
 function retireMoved(d:Draft,pull:number){
  const told=parseCi(d.ci) as {head?:string,since?:number,question?:number}|null;
  if(!o.moved||d.state!=='published'||!told?.head||typeof told.question!=='number')return;
  const head=movedTo(d.repo,pull,told.head,told.since??0),q=db.get<{seq:number,subject:string}>('event',{seq:told.question},{cols:['seq','subject']});
  if(!head||!q||repliedTo(db,q)||store.now()-(retrying.get(q.seq)??-Infinity)<60_000)return;
  if(retrying.size>1000)retrying.clear();
  retrying.set(q.seq,store.now());
  o.moved(d.repo,pull,head);
 }
 // Where an issue stands whose draft was refused more rounds and what becomes of it was decided (disposition.ts): closed, in
 // flight or a reviewer's step as any other, ready to merge unless it is to be closed, ready to publish where that was
 // decided; else decided, with who does what next. Never a writer's step. What only the lead settles before it can be merged
 // stays the lead's to decide: where it is to be published, and a scope (draft_scope) also where it was taken over.
 const asAnyOther=new Set<AccountReason>(['in-flight','held','asked','closed','fixed-elsewhere']);
 function afterDecision(d:Draft,x:Disposition,outs:Out[]):Out[]{
  const pull=Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1])||null,left=pull?peek(d.repo,pull)?.s?.blockers:null;
  const theirs=x.choice==='publish'||x.choice==='take-over'&&!!left?.length&&left.every(b=>b.kind==='scope-mismatch');
  const lead=theirs?outs.flatMap(({account:a,entry})=>a?.reason==='lead-decides'?[{account:{...a,detail:`${a.detail}; ${shortWhy(decisionSaid(x))}`}}]
   :entry?.step==='round'&&entry.round?.from==='review'?[acc('lead-decides',`${entry.why}; ${shortWhy(decisionSaid(x))}, so no round follows by itself: the lead decides`,pull??undefined)]:[]):[];
  if(lead.length)return lead;
  const on=outs.filter(({account:a,entry})=>a?asAnyOther.has(a.reason)||a.reason==='ready-to-merge'&&x.choice!=='close'||a.reason==='ready-to-publish'&&x.choice==='publish'
   :x.choice!=='close'&&!isWriter(entry!.next_role));
  // Taken over by a person, its merge is not the lead's call (drafts.ts, againstLead).
  if(on.length)return on.map(o=>o.account?.reason==='ready-to-merge'&&againstLead(db,d)?{account:{...o.account,detail:`${o.account.detail}; ${shortWhy(decisionSaid(x))}: a person's call, not the lead's`}}:o);
  const now=outs.map(o=>o.account?.detail??o.entry!.why).join('; ');
  return [acc('decided',`${shortWhy(decisionSaid(x))}; next: ${actsNext(x,whereOf(db,d))}${now?`. Now: ${shortWhy(now)}`:''}`)];
 }
 // decided: what becomes of its draft is decided, so its spent rounds say nothing more.
 // Compare GitHub times, never the local delivery time. At equal dates a different
 // head or base, or conflicting webhooks, leaves the replacement unconfirmed.
 function currentReplacement(s:PrStatus){
  const at=s.updated_at;
  if(at===null)return false;
  const row=db.get<{head:string|null,head_at:number|null,meta_at:number|null,meta_state:string|null,merged:number,pr_observation:string|null}>(
   'item',{repo:ci(s.repo),number:s.number},{cols:['head','head_at','meta_at','meta_state','merged','pr_observation']});
  if(!row)return true;
  const obs=row.pr_observation?JSON.parse(row.pr_observation):null;
  if(row.merged||at<Math.max(row.head_at??0,row.meta_at??0,obs?.at??0))return false;
  if(row.head&&row.head!==s.head.sha&&(row.head_at===null||row.head_at===at))return false;
  if(row.meta_at===at&&row.meta_state==='closed')return false;
  if(!obs||obs.at!==null&&obs.at<at)return true;
  return obs.at===at&&!obs.conflict&&obs.state==='open'&&!obs.merged&&obs.base===s.base.ref;
 }
 // A lead's replacement accounts only for the cancellation. Its own work stays on the pull request.
 function replacement(repo:string,t:T,pass:Pass):Out|null{
  const target=t.target??t.base;
  for(const s of pass.replacements.get(t.number)??[]){
   if(target!==null&&target!==s.base.ref)continue;
   const k=pk(repo,s.number),p=pulls.get(k),seen=latest.get(k);
   if(!seen||seen.at!==s.updated_at||seen.draft||seen.links&&!seen.links.has(t.number))continue;
   if(!p||p.s!==s||p.error!==undefined||pullsDirty.has(k)||!fresh(p,tasksMark(repo,[s.number]).get(s.number)??''))continue;
   return acc('fixed-by',`The lead's open pull request #${s.number} takes over from cancelled task ${t.id}: follow its review there`,s.number);
  }
  return null;
 }
 async function classifyIssue(repo:string,i:Known,pass:Pass,decided=false):Promise<Out[]>{
  const base={repo,number:i.number,kind:'issue' as const,title:i.title,url:i.url,author:i.author};
  const d=liveDraft(db,repo,i.number);
  const pull=d?.pull_url?Number(/\/pull\/(\d+)$/.exec(d.pull_url)?.[1]??0)||null:null;
  const tasks=tasksOn(repo,pull?[i.number,pull]:[i.number]);
  // Refused more rounds, and nobody said yet what becomes of it: said with every reason, whoever read or put aside the question.
  const x=d?dispositionOf(db,d):null,open=x&&!x.choice?{since:x.since,age_ms:Math.max(0,store.now()-x.since),revision:x.revision,question:x.question}:null;
  const undecided=open?`undecided since ${minute(open.since)} (no more rounds at revision ${open.revision}): ${actsNext(x!,whereOf(db,d!))}`:'';
  const also=(o:Out):Out=>open?{account:{...o.account!,detail:`${o.account!.detail}; ${undecided}`,undecided:open}}:o;
  if(liveOf(tasks).length)return [also(inFlight(tasks))];
  // A held draft (draft_hold, kept under the issue's number) gets no rounds by itself. A hold on its pull request's
  // merge (pr_hold) stops the merge only: the rounds and reviews that settle what it waits for go on.
  if(held(repo,i.number))return [also(acc('held',d?'its draft is held on the hub: released with draft_release':'held on the hub before it has a draft: released with draft_release'))];
  if(open)return [{account:{reason:'out-of-rounds',detail:undecided,undecided:open}}];
  if(d&&pull)retireMoved(d,pull);
  if(asked(repo,i.number)||(pull&&asked(repo,pull)))return [acc('asked',askedWhy(repo,i.number,pull))];
  // The question about its rounds still open is asked() above; left on the draft, it was answered with no more rounds.
  if(x?.choice&&!decided)return afterDecision(d!,x,await classifyIssue(repo,i,pass,true));
  if(d?.question!=null&&!decided)return [acc('out-of-rounds','the draft asked for more writer rounds and got none: it is published, closed or taken over as it is')];
  const people=byPerson(i.author,agentLogins(db));
  if(d){
   // Only a step that actually needs a writer spends a round. Reviews and publication can still proceed. Once what becomes of
   // the draft is decided (afterDecision), its spent rounds say nothing more.
   const writer=(entry:Parameters<typeof exact>[0],x:Parameters<typeof exact>[1]=null):Out=>{
    if(!spent(d)||decided)return {entry:exact(entry,x)};
    // A rule reading GitHub may be about to ask. Let the question open the action.
    if(pull&&o.roundPending?.(d.id))return acc('status-pending',`the hub is checking the findings on #${pull} for a round`,pull);
    if(o.drafts?.rethinking(d))return acc('out-of-rounds','the draft used its writer rounds: the hub settles another approach by a design task, then a writer starts over');
    return acc('out-of-rounds',`the draft used its writer rounds (${roundsMax(d,rounds)}): people grant more, or it is published or closed as it is`);
   };
   const last=latestRevision(db,d.id);
   if(!last)return [acc('draft','its draft has no revision yet')];
   const draft={id:d.id,revision:last.n,issue:d.number};
   const fix=(detail:string,st:{verdicts:{task:string,role:string,verdict:string|null,current:boolean}[],required_roles:string[]}|null|undefined)=>{
    const ends=db.find<{ended_at:number}>('task',{credit_selection:null,draft:d.id,draft_rev:last.n,verdict:'changes',ended_at:notNull},{cols:['ended_at']}).map(t=>t.ended_at);
    // Keep the existing waiting time, but name only the verdicts that still block this revision.
    const reviews=(st?.verdicts??[]).filter(v=>v.current&&v.verdict==='changes'&&st!.required_roles.includes(v.role)).map(v=>v.task).sort();
    const at=ends.length?Math.max(...ends):last.created_at;
    if(onlyAnswered(db,d.id))return acc('lead-decides',`its author answered the review of revision ${last.n-1} and left the change as it was, and the review of revision ${last.n} asks for changes again (${reviews.map(t=>`task ${t}`).join(', ')||'see its room'}): the lead decides who is right, reading both in ${itemRoom(repo,i.number)}: another writer, another reviewer, or its advisor`);
    return writer({...base,next_role:'fix',step:'fix',people:false,since:at,draft,why:`${detail}; no writer took it up`},
     reviews.length?{draft,trigger:{kind:'changes',tasks:reviews}}:null);
   };
   if(last.n!==d.published_rev&&o.publishing?.(last.task))return [acc('in-flight',`publishing its draft's revision ${last.n}`)];
   if(d.state==='published'&&pull){
    const told=parseCi(d.ci) as {head?:string,state?:string,since?:number,failing?:string[],question?:number,reason?:string,not_run?:string[]}|null;
    // Whoever took it over pushes there: what the checks said of Kinetic's own head says nothing of a later one.
    const ci=decided&&told?.head&&movedFrom(repo,pull,told.head,told.since??0)?null:told;
    if(ci?.state==='fix-failed'){
     // Answered (by the lead or a person who decides it): what it said stands until the head changes.
     const a=typeof ci.question==='number'?answerTo(itemRoom(repo,i.number),ci.question):null;
     if(!a)return [acc('asked',ci.reason==='no runner'?`GitHub did not run the checks of #${pull} and the hub could not re-run them: a question to people waits`
      :`a checks round on #${pull} could not fix its checks: a question to people waits`)];
     return [acc('decided',`the question about the checks of #${pull} at ${sha12(ci.head)} was answered by ${a.who}: ${shortWhy(a.text)}`)];
    }
    if(ci?.state==='rerun')return [acc('waits',`GitHub did not run some checks of #${pull} at ${sha12(ci.head)}: the hub re-ran them and waits for the result`)];
    // A pipeline failure and a review webhook outlive their findings. Check the standing
    // reviews and the checks on the current head before offering a writer.
    const p=peek(repo,pull),s=p?.s,key=`${repo}#${pull}`;
    const step=s?pullStep(s,false):null;
    const conflict=step?.step==='round'&&step.from==='conflict';
    const by=conflict?kg.supersededBy(repo,pull):[];
    // A newer revision, not published yet, goes before what GitHub says of the head it replaces (its checks, its
    // findings, its conflict: #332, #375): an approved one is published, one with changes asked wants a writer. A conflict
    // found on that revision itself, or a superseded pull request, still goes the conflict's way below.
    if(s&&!by.length&&s.state==='open'&&!s.draft&&(!step||step.step==='round')&&last.n!==d.published_rev
     &&!eventsOf(db,{type:'draft.conflict',subject:`${d.repo}#${d.number}`}).some(e=>e.data?.draft===d.id&&e.data.revision===last.n)){
     const next=await o.drafts?.status(repo,i.number);
     if(next?.ready)return [s.head.sha===d.pushed_sha?acc('ready-to-publish',`#${pull} awaits its draft's approved revision ${last.n}: auto-publish or the lead publishes it`,pull)
      :acc('lead-decides',`#${pull}: revision ${last.n} is not published over ${sha12(s.head.sha)}, which someone else pushed: the lead decides whether the branch should be moved back to ${sha12(d.pushed_sha??'')}`,pull,s)];
     const changes=next?.blockers.find(b=>b.kind==='verdict-changes');
     if(changes&&!conflict)return [fix(changes.detail,next)];
     const refused=next?.blockers.find(b=>b.kind==='publish-refused');
     if(refused&&!conflict)return [acc('draft',refused.detail,pull)];
    }
    const red=ci?.state==='failing'&&!!ci.head&&stillFailing(d,key,ci.head,p);
    if(red&&ci.head&&!db.exists('draft_round',{draft:d.id,kind:'checks',head:ci.head})){
     const failure=eventsOf(db,{type:'draft.ci',subject:`${repo}#${i.number}`}).findLast(e=>e.data.draft===d.id);
     const runs=s?.head.sha===ci.head&&!p?.error&&!pullsDirty.has(pk(repo,pull))?failedRuns.get(s):undefined;
     return [writer({...base,next_role:'fix',step:'round',people:false,since:ci.since??d.updated_at,draft,round:{from:'checks',pull},kinetic:{pull,blocker:'checks-failing',legacy:false},
      why:`the checks of #${pull} fail at ${ci.head.slice(0,12)} (${(ci.failing??[]).slice(0,3).join(', ')||'failing'}) and no fix round ran for that head`},
      runs&&failure?.data.state==='failing'&&failure.data.head===ci.head?{head:ci.head,pull,draft,trigger:{kind:'checks',event:failure.seq,runs}}:null)];
    }
    // A person's change request on the pull request since the last review round (and since the revision on it).
    const lastRound=db.find<{created_at:number}>('draft_round',{draft:d.id,kind:'review'},{cols:['created_at']}).reduce((m,r)=>Math.max(m,r.created_at),0);
    const after=Math.max(lastRound,last.created_at);
    const seen=new Set<string>();
    // What becomes of the draft decided, a request is not withdrawn by what a webhook says after it: below, only pr_status
    // read since with all of its reviews settles it, where it was taken over (else it is the lead's to decide).
    const req=x?.choice?requestsOn().get(key)?.findLast(r=>r.requested&&r.ts>after):requestsOn().get(key)?.findLast(r=>{
     const who=r.author.toLowerCase();
     if(r.ts<=after||seen.has(who))return false;
     seen.add(who);
     return r.requested&&(!s||r.ts>p.at||s.reviews.reviews.some(v=>v.author?.toLowerCase()===who&&v.state==='changes_requested'));
    });
    // Taken over, no round answers it: whoever asked settles it on GitHub, and pr_status, read since with
    // all of its reviews, says whether it stands.
    const over=x?.choice==='take-over'?p:null;
    const settled=!!req&&!!over?.s&&(over.began??-Infinity)>=req.ts&&!over.s.reviews.unread&&!over.s.blockers.some(b=>b.kind==='changes-requested');
    if(req&&!settled)return [writer({...base,next_role:'fix',step:'round',people:true,since:req.ts,draft,round:{from:'review',pull},
     why:`${req.author} asked for changes on #${pull} on ${day(req.ts)}, after the last round`},
     {head:s?.head.sha??null,pull,draft,trigger:{kind:'change-request',event:req.seq,at:req.ts,by:req.author}})];
    // What pr_status says stands between it and a merge: a conflict with its base or Kinetic's findings
    // (a fix round on the issue, unless a writer already went from this revision). Its checks are the
    // draft's ci above; no role is wanted at a draft's pull request's head (its reviews ran on the draft).
    if(!p)return [acc('status-pending',`its draft's pull request #${pull}: ${pendingWhy(pass)}`,pull)];
    if(!s)return [acc('status-pending',`GitHub could not be read for its draft's pull request #${pull} (${p.error??'unknown'}); read again on a coming pass`,pull)];
    if(step?.step==='review'&&step.tasks?.length){
     if(!hasRole(step.role,repo))return [acc('no-role',`#${pull}: ${shortWhy(step.detail)}, and the project has no ${step.role} role`,pull)];
     return [{entry:exact({...base,next_role:step.role,step:'review',people:false,since:headSince(repo,pull,s.head_at)??last.created_at,draft,kinetic:{pull,blocker:'findings-unresolved',legacy:false,tasks:step.tasks},
      why:`#${pull} (the draft's pull request): ${shortWhy(step.detail)}`},{head:s.head.sha,pull,draft,trigger:{kind:'carried-findings',tasks:step.tasks}})}];
    }
    if(step?.step==='lead')return [acc('lead-decides',`#${pull}: ${shortWhy(step.detail)}`,pull,s)];
    // Its pull request superseded by a drawn edge (#351): no conflict round by itself, whatever became of the replacement.
    if(by.length)return [acc('superseded',`#${pull} conflicts with its base, and ${by.map(r=>replacementText(r,repo)).join(', ')} supersede${by.length===1?'s':''} it (graph supersedes): `+
     `the hub gives it no conflict round by itself; the lead may give one (item_give fix) or unlink the edge`,pull)];
    if(!step||step.step!=='round'){
     const w=waiting(s);
     if(w.reason==='ready-to-merge'&&squashCurrent.has(s)){
      if(p.read<=pass.began)return [acc('status-pending',`#${pull}: Rayforce dev squash awaits a fresh read within the backlog budget`,pull)];
      return [{account:{...w,ref:pull,head:s.head.sha,detail:`its draft's pull request #${pull} at ${sha12(s.head.sha)}: ${w.detail}`}}];
     }
     return [acc(w.reason,`its draft's pull request #${pull}: ${w.detail}`,pull,s)];
    }
    // Jobs GitHub never ran at its head that the hub does nothing more about (pull-rounds.ts, not-run) while the checks still
    // stand in the way: no round follows by itself.
    if(step.from==='checks'&&ci?.state==='not-run'&&ci.head===s.head.sha)return [acc('lead-decides',`#${pull}: GitHub did not run ${(ci.not_run??[]).slice(0,3).join(', ')||'some checks'} at ${sha12(ci.head)} (${ci.reason==='cancelled'?'cancelled before they started':'no runner took them'}) and the hub neither re-runs them nor gives a round: the lead decides (re-run them on GitHub, or leave it)`,pull,s)];
    if(step.from==='checks')return [acc(red?'lead-decides':'waits',red
     ?`#${pull}: a checks round already ran for ${sha12(ci.head)} and its checks still fail: the lead decides`
     :`#${pull}: ${shortWhy(step.detail)}; a checks round follows once its pipeline reports them`,pull,s)];
    const w=db.find<{id:number,role:string}>('task',{draft:d.id,draft_rev:last.n,parent:null},{order:'id',cols:['id','role']}).find(t=>isWriter(t.role));
    if(w)return [acc('lead-decides',`a writer, ${w.role} (task ${w.id}), went from revision ${last.n} and #${pull} still: ${shortWhy(step.detail)}`,pull,s)];
    if(!hasRole('fix',repo))return [acc('no-role',`#${pull} wants a round (${step.from}), and the project has no fix role`,pull)];
    return [writer({...base,next_role:'fix',step:'round',people:false,since:headSince(repo,pull,s.head_at)??last.created_at,draft,round:{from:step.from,pull,...step.tasks?.length?{tasks:step.tasks,head:s.head.sha}:{},base:s.base.ref},
     kinetic:{pull,blocker:step.from==='conflict'?'conflicts':'findings',legacy:false},
     why:`#${pull} (the draft's pull request): ${shortWhy(step.detail)}`},
     // A conflict comes and goes with its base at the same head and revision: nothing names one episode of it.
     step.from==='findings'&&step.tasks?.length?{head:s.head.sha,pull,draft,trigger:{kind:'findings',tasks:step.tasks}}:null)];
   }
   if(!o.drafts)return [acc('draft',`its draft (revision ${last.n}) is not read on this hub`)];
   const s=await o.drafts.status(repo,i.number);
   if(!s)return [acc('draft',`its draft's status could not be read`)];
   const changes=s.blockers.find(b=>b.kind==='verdict-changes');
   if(changes)return [fix(changes.detail,s)];
   const out:Out[]=[];
   for(const role of s.required_roles)
    if(!s.verdicts.some(v=>v.role===role&&v.current)&&!s.running.some(r=>r.role===role))
     out.push({entry:exact({...base,next_role:role,step:'review',people:false,since:last.created_at,draft,why:`the project's rules want ${role} at revision ${last.n}, and none ran`},{draft,trigger:{kind:'missing-role'}})});
   if(!out.length)out.push(s.ready?acc('ready-to-publish',`its draft's revision ${last.n} is ready to publish: auto-publish or the lead publishes it`)
    :s.blockers.length&&s.blockers.every(b=>b.kind==='fixed-elsewhere'||b.kind==='fixed-elsewhere-github')
     ?acc('fixed-elsewhere',`its draft, revision ${last.n}, is approved and waits only on another pull request recorded as fixing the issue: ${shortWhy(s.blockers.map(b=>b.detail).join('; '))}`)
     :{account:{reason:'draft',detail:`its draft, revision ${last.n}: ${shortWhy(s.blockers.map(b=>b.detail).join('; ')||'nothing for agents')}`,blockers:[...new Set(s.blockers.map(b=>b.kind))]}});
   return out;
  }
  // One of Kinetic's open pull requests fixes it (a task's result on it, or one that closes it): accounted there.
  const fx=pass.fixers.get(i.number)??tasksAt(repo,i.number).filter(t=>t.kind==='issue'&&t.parent===null&&t.pull_url!==null).reverse()
   .map(t=>Number(/\/pull\/(\d+)$/.exec(t.pull_url!)?.[1]??0)).find(n=>pass.openPulls.has(n));
  if(fx)return [acc('fixed-by',`Kinetic's open pull request #${fx} fixes it: its steps are accounted there`,fx)];
  if(!tasks.length){
   const role=hasRole('triage',repo)?'triage':defaultRole.issue;
   if(!hasRole(role,repo))return [acc('no-role','no Kinetic task yet, and the project has neither a triage nor a fix role')];
   return [{entry:exact({...base,next_role:role,step:'triage',people,since:i.created??seen(repo,i.number),
    why:`open${i.created?` since ${day(i.created)}`:''}${i.author?` (by ${i.author})`:''}; no Kinetic task yet`},{trigger:{kind:'no-task'}})}];
  }
  const tr=triageOf(db,repo,i.number);
  const writer=tr?tasks.filter(t=>isWriter(t.role)&&t.id>tr.id).at(-1):undefined;
  // The latest triage or writer was cancelled without a pull request, and a lead's replacement covers it now
  // (#383): accounted there while it does. Without that coverage, the issue goes on as it would have.
  const tried=tasks.findLast(t=>t.role==='triage');
  const newest=writer&&writer.id>(tried?.id??0)?writer:tried;
  const takeover=newest?.state==='cancelled'&&newest.pull_url===null?replacement(repo,newest,pass):null;
  if(takeover)return [takeover];
  const complete=tr&&!writer&&noImplementation(tr.output);
  // Its cause was worked on in another issue, closed since: does the symptom remain?
  const cause=tr&&!writer?sameCauseSaid(tr.output):null;
  // Once: a triage that names it again, closed, has its own say.
  const named=cause===null?0:db.find<{output:string|null}>('task',{repo:ci(repo),number:i.number,kind:'issue',role:'triage',parent:null,state:'done'},{cols:['output']}).filter(t=>sameCauseSaid(t.output)===cause).length;
  if(named===1&&db.exists('edge',{dst:itemRef(repo,i.number),kind:'blocks',by:causeEdge})&&hasRole('triage',repo)){
   const ended=tasks.find(t=>t.id===tr!.id)?.ended_at??0;
   return [{entry:exact({...base,next_role:'triage',step:'triage',people,since:ended,untriaged:true,why:`its cause was worked on in #${cause}, closed since: is anything of it left?`},{trigger:{kind:'untriaged',task:tr!.id}})}];
  }
  if(tr&&!writer&&!complete){
   const output=db.get<{output:string|null,ended_at:number|null}>('task',{id:tr.id},{cols:['output','ended_at']})!;
   const paths=pathsSaid(output.output)??[],accept=acceptanceSaid(output.output),over=acceptanceLeftOut(output.output);
   if(paths.length||accept.length){
    if(!hasRole(defaultRole.issue,repo))return [acc('no-role',`triage (task ${tr.id}) planned a fix, and the project has no ${defaultRole.issue} role`)];
    return [{entry:exact({...base,next_role:defaultRole.issue,step:'fix',people,since:output.ended_at??store.now(),paths,accept:accept.length,overlaps:overlapsWith(db,repo,i.number,paths).map(w=>({number:w.number,paths:w.paths,live:w.live})),
     why:`triage (task ${tr.id}) finished${paths.length?` with PATHS ${paths.slice(0,3).join(', ')}${paths.length>3?` and ${paths.length-3} more`:''}`:''}${accept.length?`${paths.length?',':' with'} ${accept.length} ACCEPT${over?` (${over} more left out: only the first ${maxAccept} are used)`:''}`:''}; no writer since`},
     {trigger:{kind:'triage',task:tr.id}})}];
   }
  }
  const rl=relook(base,tasks,people,role=>isWriter(role)||!hasRole(role,repo)?(hasRole('triage',repo)?'triage':role):role);
  if(rl)return [rl];
  if(complete)return [acc('complete',`triage (task ${tr.id}) reported PATHS: none; no implementation needed`)];
  if(tr&&writer){
   const parts=db.find<Part>('task',{credit_selection:null,repo:ci(repo),number:i.number,kind:'issue',parent:null,
    id:gt(tr.id),scope:'part',pull_url:notNull,merged_at:notNull},{order:'id',cols:['id','attempts','role','state','pull_url','output','merged_at']});
   if(parts.length){
    const evidence=partEvidence(db,tr,parts),{part_pulls:pulls,unclaimed_accept:unclaimed,accept_total:total,accept_left_out:over}=evidence;
    return [{account:{reason:'lead-decides',evidence,since:Math.max(...parts.map(p=>p.merged_at)),
     detail:`${pulls.map(n=>`#${n}`).join(', ')} merged as part of it (scope part, ${parts.map(p=>`task ${p.id}`).join(', ')}) and the issue is open: ${unclaimed.length} of its triage's (task ${tr.id}) ${total} ACCEPT lines unclaimed (includes legacy quotation matching)${over?` (${over} more ACCEPT line${over===1?'':'s'} past the first ${maxAccept} left out of this count)`:''}; the lead decides the rest`}}];
   }
   return [acc('lead-decides',`a writer, ${writer.role} (task ${writer.id}, ${writer.state}), went after its triage${writer.ended_at?` and ended on ${day(writer.ended_at)}`:''}, and no pull request of it is open: the lead decides what comes next`)];
  }
  if(tr)return [acc('lead-decides',`its triage (task ${tr.id}) finished without PATHS or ACCEPT lines: the lead decides (a person's answer, another triage, or closing it)`)];
  // A triage that did not finish (failed, cancelled): not opened again by itself.
  if(tried)return [acc('lead-decides',`its triage (task ${tried.id}) ended ${tried.state}${tried.ended_at?` on ${day(tried.ended_at)}`:''} without a result: the lead decides whether to try again`)];
  // Worked only before the catalog's triage (review, audit, benchmark, revise...): no plan with acceptance criteria to fix by.
  if(!hasRole('triage',repo))return [acc('no-role','worked before, never triaged, and the project has no triage role')];
  const last=tasks.reduce((a,b)=>(b.ended_at??b.created_at)>=(a.ended_at??a.created_at)?b:a);
  const when=last.ended_at??last.created_at;
  return [{entry:exact({...base,next_role:'triage',step:'triage',people,since:when,untriaged:true,
   why:`worked before the catalog: last ${last.role} on ${day(when)}; no triage with acceptance criteria`},{trigger:{kind:'untriaged',task:last.id}})}];
 }
 function relook(base:{repo:string,number:number,kind:'issue'|'pr',title:string,url:string,author:string|null},tasks:T[],people:boolean,roleFor:(last:string)=>string,head?:string|null):Out|null{
  const done=tasks.filter(t=>t.state==='done'&&t.ended_at!==null).sort((a,b)=>b.ended_at!-a.ended_at!)[0];
  if(!done)return null;
  const p=personAfter(base.repo,base.number,done.ended_at!);
  if(!p)return null;
  const role=roleFor(done.role);
  if(!hasRole(role,base.repo))return null;
  return {entry:exact({...base,next_role:role,step:'relook',people:true,since:p.since??p.ts,why:`${p.who} ${p.what} on ${day(p.ts)}, after the last result: ${done.role} (task ${done.id})`},
   {head,...base.kind==='pr'?{pull:base.number}:{},trigger:{kind:'person',task:done.id,event:p.seq,at:p.ts,by:p.who}})};
 }
 // Whether a pull request is Kinetic's to look at through its pr_status: a task's result, or an app's.
 const taskPull=(repo:string,n:number)=>taskIndex().pull.has(`https://github.com/${repo}/pull/${n}`.toLowerCase());
 // When the head of one of Kinetic's pull requests came to be the head as far as the hub saw: its commit's own date
 // (head_at) may be older than the push, so also the time a push made the results at older heads stale. A lead's decision
 // made before that is over (turns.ts, stands: e.since).
 const headSince=(repo:string,n:number,headAt:number|null)=>{
  const pushed=tasksAt(repo,n).filter(t=>t.kind==='pr').reduce((m,t)=>Math.max(m,t.stale_at??0),0);
  return pushed||headAt!==null?Math.max(pushed,headAt??0):null;
 };
 // When Kinetic last finished reading a person's pull request (as pr_status counts a review), null if it never did. A
 // person's pull request without a review at its head waits for one since then, else since it opened: never since a push,
 // nor since a head's commit date. So a push does not start the lead's time to answer again and a deferral stands,
 // whatever Kinetic did on it before; a skip ends at another head by itself (turns.ts, headMoved).
 const lastRead=(tasks:T[])=>tasks.reduce<number|null>((m,t)=>t.state!=='done'||t.ended_at===null||isWriter(t.role)||t.role===RETRO?m:Math.max(m??0,t.ended_at),null);
 const draftOf=(repo:string,n:number)=>draftOfPull(db,repo,n)?.number??null;
 // The pull requests whose pr_status a pass needs: Kinetic's (a task's result, an app's), people's that Kinetic
 // worked on (is there a review at their head?), and the published drafts' of the open issues.
 function pullsToRead(repo:string,items:Known[]):number[]{
  const out:number[]=[];
  for(const i of items){
   if(i.kind==='issue'){const d=liveDraft(db,repo,i.number);const n=d?.state==='published'&&d.pull_url?Number(/\/pull\/(\d+)$/.exec(d.pull_url)?.[1]??0):0;if(n)out.push(n);continue}
   if(i.draft||draftOf(repo,i.number)!==null)continue;
   if(taskPull(repo,i.number)||isBot(i.author)||tasksOn(repo,[i.number]).length)out.push(i.number);
  }
  return out;
 }
 // asked: its pr_status was read and says it is not Kinetic's: classified as anyone's.
 function classifyPull(repo:string,i:Known,pass:Pass,asked0=false):Out[]{
  if(i.draft)return [(taskPull(repo,i.number)||isBot(i.author))&&!/dependabot|renovate/i.test(i.author??'')
   ?acc('lead-decides','Kinetic\'s own pull request is a draft on GitHub (turned so to hold it): the lead decides: mark it ready for review so the pipeline finishes it, fold it into a consolidation, or close it as superseded')
   :acc('github-draft','a draft on GitHub: nothing is done on it until its author marks it ready for review')];
  const base={repo,number:i.number,kind:'pr' as const,title:i.title,url:i.url,author:i.author};
  // Kinetic's own pull requests: a draft's continues on its issue; one a task opened (or an app's) is read
  // from its pr_status with the project's others (kineticPulls).
  const issue=draftOf(repo,i.number);
  if(issue!==null)return [acc('draft-pull',`the pull request of the draft of #${issue}: its steps are listed on the issue`,issue)];
  if(taskPull(repo,i.number))return o.prs?[{kinetic:i}]:[acc('status-pending','Kinetic\'s pull request: without the GitHub App the hub cannot read its status')];
  // An app's pull request: its pr_status says whether it is Kinetic's (its kinetic/task-N branch).
  if(o.prs&&!asked0&&isBot(i.author))return [{kinetic:i}];
  const tasks=tasksOn(repo,[i.number]);
  if(liveOf(tasks).length)return [inFlight(tasks)];
  // A hold on its merge (pr_hold) stops the merge only: its review goes on.
  if(asked(repo,i.number))return [acc('asked',askedWhy(repo,i.number))];
  const people=!isBot(i.author);
  if(!people)return [acc('bot',`a pull request by ${i.author??'an app'}: Kinetic reviews people's pull requests, not bots'`)];
  const own=!!i.author&&pass.leadLogins.has(i.author.toLowerCase());
  const exception=own&&leadMergeRepo(repo)&&settingsOf(db,repo).lead_merges_own_prs;
  const by=`a pull request by ${i.author}${own?` (the lead's account: ${exception?'see item_merge restrictions':'people merge it'})`:''}`;
  const role=defaultRole.pr;
  // The courtesy review people-pr-review gives a person's pull request: only where the rule is on.
  const noReview=()=>ruleOff(db,repo,'people-pr-review')?acc('rule-off',`${by}: the rule people-pr-review is off ${db.exists('project_setting',{repo:'',key:'rule:people-pr-review',value:'off'})?'for the hub':`for ${repo}`}, so Kinetic does not review it`)
   :!hasRole(role,repo)?acc('no-role',`${by}: the project has no ${role} role`):null;
  if(!tasks.length)return [noReview()??{entry:exact({...base,next_role:role,step:'triage',people,courtesy:true,since:i.created??seen(repo,i.number),
   why:`${by}${i.created?`, open since ${day(i.created)}`:''}; no Kinetic task yet`},{head:itemHead(repo,i.number),pull:i.number,trigger:{kind:'no-task'}})}];
  // Worked on before: is there a Kinetic review at its head now?
  const p=peek(repo,i.number);
  if(!p)return [acc('status-pending',`${by}, worked on before: ${pendingWhy(pass)}`)];
  const s=p.s;
  if(!s)return [acc('status-pending',`${by}: GitHub could not be read for it (${p.error??'unknown'}); read again on a coming pass`)];
  // Read before one of its tasks ended (a review done at its head since): what it says of Kinetic's reviews is
  // out of date, so no step is taken from it; the next pass reads it again first.
  const read0=new Set(p.tasks.split(';')),now=tasksMark(repo,[i.number]).get(i.number)??'';
  if(!fresh(p,now)){
   const since=now.split(';').filter(x=>x&&!read0.has(x)).map(x=>x.split(':')[0]);
   return [acc('status-pending',`${by}: its pr_status was read before ${since.length?`task ${since.join(', ')} ended`:'its tasks changed'}${p.error?` and the read since failed (${p.error})`:''}; read again on a coming pass`)];
  }
  if(s.state!=='open')return [acc('closed',`${s.state} on GitHub since the project's list was read`)];
  if(s.draft)return [acc('github-draft','a draft on GitHub: nothing is done on it until its author marks it ready for review')];
  const reads=s.roles.filter(r=>r.state==='done'&&!isWriter(r.role)&&r.role!==RETRO);
  const atHead=reads.filter(r=>r.current&&!r.stale);
  if(!atHead.length){
   const no=noReview();
   if(no)return [no];
   // A review at this head that ended without a result (failed, cancelled): not opened again by itself.
   const ended=db.find<{id:number,role:string,state:string}>('task',{repo:ci(repo),number:i.number,kind:'pr',parent:null,ref:s.head.sha??'',state:noneOf(['done','open','assigned','waiting'])},
    {order:[['id','desc']],cols:['id','role','state']}).find(t=>!isWriter(t.role)&&t.role!==RETRO);
   if(ended)return [acc('lead-decides',`${by}: its ${ended.role} (task ${ended.id}) at this head ended ${ended.state} without a result: the lead decides whether to try again`,undefined,s)];
   const last=reads.at(-1),refused=new Set(db.find<{ref:string}>('task',{repo:ci(repo),number:i.number,kind:'pr',role,parent:null,state:'done',verdict:'changes',credit_selection:null},{cols:['ref']}).map(t=>t.ref));
   // Read twice and refused twice: another push is not another review by itself. Its author or a maintainer asks for one (relook), or the lead gives it.
   if(refused.size>=2){
    const rl=relook(base,tasks,people,r=>r,s.head.sha);
    return [rl??acc('reviewed',`${by}: Kinetic reviewed it at ${refused.size} heads and asked for changes each time, the last in task ${last!.task}. It reviews no further push by itself: a comment on the pull request asks for one`)];
   }
   return [{entry:exact({...base,next_role:role,step:'review',people,courtesy:true,since:lastRead(tasks)??i.created??tasks[0]!.created_at,
    why:`${by}: ${last?`Kinetic's last ${last.role} (task ${last.task}) was at ${sha12(last.ref)}, its head is ${sha12(s.head.sha)} now`:`no Kinetic review at its head ${sha12(s.head.sha)}`}`},
    {head:s.head.sha,pull:i.number,trigger:{kind:'unreviewed-head',...last?{task:Number(last.task)}:{}}})}];
  }
  const rl=relook(base,tasks,people,r=>r,s.head.sha);
  if(rl)return [rl];
  const r0=atHead.at(-1)!;
  const self=exception&&s.base.ref==='main';
  return [acc(own?'own':'reviewed',`${own?`opened by the lead's account (${i.author}): ${self?'the linked lead may use item_merge only with the exact sha, fresh readiness and both CI jobs successful':'people merge it'}. `:''}Kinetic's ${r0.role} (task ${r0.task}) read it at its head ${sha12(s.head.sha)}${r0.verdict?` (${r0.verdict})`:''}; `+
   `${s.ready_to_merge?(self?'ready at last read: recheck before merging':'ready to merge: a person merges it'):'what comes next is its author\'s or a maintainer\'s'}`)];
 }

 // Kinetic's own pull requests from before drafts (or opened by a task, not a draft): each one's pr_status.
 // A chain of them stacked on each other (one's base branch is another's head) is listed by its tip alone:
 // the links below it wait for it, and no work opens on them. Returns each one's outcome, and the issues
 // they fix.
 function kineticPulls(repo:string,cands:Known[],pass:Pass):Map<number,Out[]>{
  const got:{i:Known,s:PrStatus}[]=[],out=new Map<number,Out[]>();
  for(const i of cands){
   const p=peek(repo,i.number);
   if(!p){out.set(i.number,[acc('status-pending',`Kinetic's pull request: ${pendingWhy(pass)}`)]);continue}
   const s=p.s;
   if(!s){out.set(i.number,[acc('status-pending',`GitHub could not be read for it (${p.error??'unknown'}); read again on a coming pass`)]);continue}
   const ours=s.kinetic||taskPull(repo,i.number);
   if(!ours){out.set(i.number,classifyPull(repo,i,pass,true));continue}
   if(s.state!=='open'||s.draft){out.set(i.number,[acc(waiting(s).reason,waiting(s).detail,undefined,s)]);continue}
   got.push({i,s});
   for(const n of [...s.result_of?.kind==='issue'?[s.result_of.number]:[],...s.linked_issues])if(n!==i.number&&!pass.fixers.has(n))pass.fixers.set(n,i.number);
  }
  const ours=new Map(got.map(g=>[g.i.number,g]));
  const below=(s:PrStatus)=>s.depends_on.find(d=>d.why==='stacked'&&!d.merged&&ours.has(d.number))?.number??null;
  const above=new Map<number,number>();
  for(const g of got){const n=below(g.s);if(n!==null&&n!==g.i.number)above.set(n,g.i.number)}
  for(const {i,s} of got){
   const put=(x:Out)=>{
    if(x.account?.reason==='lead-decides')x.account.head=s.head.sha;
    out.set(i.number,[x]);
   };
   if(above.has(i.number)){
    let tip=above.get(i.number)!;
    for(let k=0;above.has(tip)&&k<20&&tip!==i.number;k++)tip=above.get(tip)!;
    put(acc('chain-link',`an inner link of a chain of Kinetic's pull requests stacked on each other: it waits for its tip, #${tip}`,tip));
    continue;
   }
   const chain:number[]=[];
   for(let n=below(s);n!==null&&!chain.includes(n)&&n!==i.number&&chain.length<20;n=below(ours.get(n)!.s))chain.push(n);
   const issues=[...new Set([...s.result_of?.kind==='issue'?[s.result_of.number]:[],...s.linked_issues])].filter(n=>n!==i.number);
   const tasks=tasksOn(repo,[i.number,...issues]);
   if(liveOf(tasks).length){put(inFlight(tasks));continue}
   // A held draft of its issue (draft_hold): no rounds by itself. A hold on this pull request's merge stops the merge
   // only: its rounds (checks, conflicts, findings) and reviews are what settles it.
   const heldAt=issues.find(n=>held(repo,n));
   if(heldAt!==undefined){put(acc('held',`its issue #${heldAt}'s draft is held on the hub: released with draft_release`));continue}
   if(asked(repo,i.number)){put(acc('asked',askedWhy(repo,i.number)));continue}
   const step=pullStep(s,true);
   // A chain whose bottom, the link into the project's branch, conflicts with it or fails its checks: the tip is
   // ready against the link below it, the inner links wait for the tip, so nobody would take that up by itself.
   const bottom=chain.length?ours.get(chain.at(-1)!)?.s:undefined;
   const stuck=bottom?.blockers.find(x=>x.kind==='conflicts'||x.kind==='base-conflict'||x.kind==='checks-failing');
   if(!step&&bottom&&stuck){
    put(acc('lead-decides',`it tops a chain of Kinetic's pull requests stacked on #${bottom.number}, which ${stuck.kind==='checks-failing'?'fails its checks':`conflicts with ${bottom.base.ref}`}: the lead decides: a round on #${bottom.number} (item_give fix on it), or the chain folded into one pull request`));
    continue;
   }
   if(!step){const w=waiting(s);put(acc(w.reason,w.detail));continue}
   const stacks=chain.length?`; it stacks on ${chain.map(n=>`#${n}`).join(' ← ')} (Kinetic's, not merged), which wait for it`:'';
   const base={repo,number:i.number,kind:'pr' as const,title:s.title||i.title,url:s.url,author:s.author,people:false,since:headSince(repo,i.number,s.head_at)??i.created??seen(repo,i.number)};
   if(step.step==='round'&&step.from==='findings'&&s.duplicate_review?.merged){
    const d=s.duplicate_review;
    put(acc('lead-decides',`Verify #${i.number} at ${d.head} as a duplicate of merged #${d.replacement} on ${d.branch}@${d.base} (${step.tasks!.map(t=>`task ${t}`).join(', ')}). `+
     `Matching patch-id ${d.patch}, no-op merge tree ${d.tree}. Use item_give fix for a correction.`,undefined,s));
    continue;
   }
   if(step.step==='lead'){put(acc('lead-decides',shortWhy(step.detail)));continue}
   if(step.step==='review'){
    // A merged replacement makes a missing review redundant, but carried findings still need a disposition.
    const by=step.tasks?.length?[]:kg.supersededBy(repo,i.number).filter(r=>r.state==='merged');
    if(by.length){
     put(acc('superseded',`#${i.number} is superseded by ${by.map(r=>replacementText(r,repo)).join(', ')} (graph supersedes). The lead may give the missing review (item_give ${step.role}) or unlink ${by.length===1?'the edge':'these edges'}`));
     continue;
    }
    if(!hasRole(step.role,repo)){put(acc('no-role',`${shortWhy(step.detail)}, and the project has no ${step.role} role`));continue}
    put({entry:exact({...base,next_role:step.role,step:'review',kinetic:{pull:i.number,blocker:step.tasks?.length?'findings-unresolved':'missing-role',legacy:true,...step.tasks?.length?{tasks:step.tasks}:{},...chain.length?{chain}:{}},
     why:`Kinetic's pull request from before drafts: ${shortWhy(step.detail)}${stacks}`},
     {head:s.head.sha,pull:i.number,trigger:step.tasks?.length?{kind:'carried-findings',tasks:step.tasks}:{kind:'missing-role'}})});
    continue;
   }
   // A round is a writer on the pull request, its result pushed as a correction: one per head, and at
   // most the draft rounds' budget on one pull request.
   const writers=db.find<{id:number,role:string,ref:string}>('task',{repo:ci(repo),number:i.number,kind:'pr',parent:null},{order:'id',cols:['id','role','ref']}).filter(t=>isWriter(t.role));
   const ran=writers.find(t=>t.ref===s.head.sha);
   if(ran){put(acc('lead-decides',`a round, ${ran.role} (task ${ran.id}), ran at this head ${sha12(s.head.sha)} and it still: ${shortWhy(step.detail)}`));continue}
   if(writers.length>=rounds){put(acc('out-of-rounds',`${writers.length} writer rounds ran on it (the budget is ${rounds}): ${shortWhy(step.detail)}`));continue}
   if(!hasRole('fix',repo)){put(acc('no-role',`it wants a round (${step.from}), and the project has no fix role`));continue}
   // A check run can be replaced at the same head. A later webhook also ends the earlier proof.
   const runs=step.from==='checks'&&!pullsDirty.has(pk(repo,i.number))?failedRuns.get(s):undefined;
   const event=runs?keptEvents(db,'backlog.checks',['item.checks'],r=>r.seq).by.get(`${repo}#${i.number}`)?.at(-1):undefined;
   const trigger:StepTrigger|null=step.from==='checks'&&runs?{kind:'checks',runs,...event?{event}:{}}:
    step.from==='findings'&&step.tasks?.length?{kind:'findings',tasks:step.tasks}:null;
   put({entry:exact({...base,next_role:'fix',step:'round',round:{from:step.from,pull:i.number,...step.from==='checks'?{head:s.head.sha}:{},...step.tasks?.length?{tasks:step.tasks,head:s.head.sha}:{},base:s.base.ref},
    kinetic:{pull:i.number,blocker:step.from==='conflict'?'conflicts':step.from==='checks'?'checks-failing':'findings',legacy:true,...chain.length?{chain}:{}},
    why:`Kinetic's pull request from before drafts: ${shortWhy(step.detail)}${stacks}`},
    trigger?{head:s.head.sha,pull:i.number,trigger}:null)});
  }
  return out;
 }

 // A lead-decides without a merged part, as backlog_decide defers it (next_role lead): its evidence now (turns.ts, Seen),
 // the numbers its tasks and people's words are under, and the heads its evidence was read at.
 type Lead=Keyed&{seen:Seen,on:number[],heads:Map<number,string|null>};
 const factBlockers=new Set(['checks-failing','changes-requested','verdict-changes','findings-unresolved','scope-mismatch']);
 const digest=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0,16);
 const itemHead=(repo:string,n:number)=>db.get<{head:string|null}>('item',{repo:ci(repo),number:n},{cols:['head']})?.head??null;
 function leadOf(repo:string,i:Known,a:Account,pass:Pass):Lead{
  const pulls:Seen['pulls']={},heads:Lead['heads']=new Map(),on=new Set([i.number]);
  const first=i.kind==='pr'?i.number:a.ref;
  if(first!==undefined)on.add(first);
  if(i.kind==='pr'){const d=draftOf(repo,i.number);if(d!==null)on.add(d)}
  // The pull request and those it is stacked on, down to the first the hub does not read (or has not read yet).
  for(let n=first,k=0;n!==undefined&&!(n in pulls)&&k<20;k++){
   const s=pass.read.has(n)?peek(repo,n)?.s??null:undefined;
   if(s===null){pulls[n]=null;break}
   // A draft on GitHub is not read again: its head is the one the webhooks gave.
   if(s===undefined||s.draft){pulls[n]=itemHead(repo,n)??'';break}
   pulls[n]=`${s.head.sha??''}:${s.state}:${digest(s.blockers.filter(b=>factBlockers.has(b.kind)).map(b=>[b.kind,b.detail]))}`;
   heads.set(n,s.head.sha);
   if(n===i.number)for(const x of [...s.result_of?.kind==='issue'?[s.result_of.number]:[],...s.linked_issues])on.add(x);
   n=s.depends_on.find(d=>d.why==='stacked'&&!d.merged)?.number;
  }
  const tasks=tasksOn(repo,[...on]).map(t=>[t.id,t.state,t.ended_at]);
  return {repo,number:i.number,next_role:'lead',since:0,on:[...on],heads,seen:{pulls,rest:digest([a.detail,tasks])}};
 }
 // Why a lead-decides cannot be deferred now, from the records as they are, or null. computed: when its list began.
 function notDeferrable(l:Lead,kind:'issue'|'pr',computed:number):string|null{
  const {repo,number,on}=l;
  const live=liveOf(tasksOn(repo,on));
  if(live.length)return `in flight: ${live.slice(0,3).map(t=>`${t.role} (task ${t.id})`).join(', ')} on it now`;
  // A hold on a pull request's merge stops the merge only; a draft's hold is kept under its issue.
  const hold=on.find(n=>(kind==='issue'?n===number:n!==number)&&held(repo,n));
  if(hold!==undefined)return `held: the draft of #${hold} is held on the hub (draft_release)`;
  // A question in the room of an issue a pull request fixes does not stop the pull request.
  if(on.some(n=>(kind==='issue'||n===number)&&asked(repo,n)))return `asked: ${askedWhy}`;
  const by=kg.heldBy(repo,number);
  if(by.length)return `blocked: it waits for ${by.map(r=>r.replace(/^item:/,'')).join(', ')} (graph: blocks)`;
  const plan=plannedSteps(db).find(p=>p.state==='planned'&&p.repo.toLowerCase()===repo.toLowerCase()&&p.number===number);
  if(plan)return `planned: ${plan.role} (plan:${plan.id}) is its next step`;
  for(const [n,p] of Object.entries(l.seen.pulls))if(p===null)return `the pr_status of #${n} is not read yet: decide again on a coming pass`;
  for(const [n,sha] of l.heads){
   const now=itemHead(repo,n);
   if(now&&now!==sha)return `stale: #${n} is at ${sha12(now)} now and was read at ${sha12(sha)}: decide again once it is read`;
   const c=peek(repo,n);
   if(!c||!fresh(c,tasksMark(repo,[n]).get(n)??''))return `stale: #${n} was read before one of its tasks ended: decide again once it is read`;
  }
  if(on.some(n=>personAfter(repo,n,computed)))return 'stale: a person spoke on it just now: read that and decide again';
  return null;
 }

 // The open items of a project: its GitHub list (cached) with what webhooks said since, else the item table.
 async function known(repo:string){
  const snap=await openItems(repo);
  const out=new Map<number,Known>();
  const since=snap&&snap.items.length?snap.at:0;
  const rows=db.find<{number:number,kind:'pr'|'issue',title:string,author:string|null,url:string,state:string,draft:number,pr_observation:string|null,updated_at:number}>('item',{repo:ci(repo)},
   {order:[['number','desc']],limit:2000,cols:['number','kind','title','author','url','state','draft','pr_observation','updated_at']});
  const byNumber=new Map(rows.map(r=>[r.number,r]));
  for(const i of snap?.items??[])if(i.state==='open')out.set(i.number,{number:i.number,kind:i.kind,title:i.title,url:i.url,author:i.author,created:dated(i.created_at),
   draft:i.kind==='pr'&&draftNow(repo,i.number,i,byNumber.get(i.number)).draft});
  // When the hub first heard of the open ones the list lacks (item.opened).
  const subjects=rows.filter(r=>r.state==='open'&&!out.has(r.number)).map(r=>`${repo}#${r.number}`);
  const openedAt=new Map(subjects.length?db.all<{subject_:string,ts:number}>('(select {from: $event where: (and (== type @type) (in subject @subjects)) by: {subject_: subject} ts: (min ts)})',
   {type:'item.opened',subjects}).map(r=>[r.subject_,r.ts]):[]);
  // One the lead decided on before that was known then, from the list: its `opened` does not make it newer than the decision.
  const decidedAt=new Map<number,number>();
  if(subjects.length)for(const t of db.find<{number:number,decided_at:number}>('backlog_turn',{repo:repo.toLowerCase(),decided_at:notNull},{cols:['number','decided_at']}))
   decidedAt.set(t.number,Math.min(decidedAt.get(t.number)??Infinity,t.decided_at));
  for(const r of rows){
   if(r.state!=='open'){if(r.updated_at>=since)out.delete(r.number);continue}
   if(!out.has(r.number)){
    const heard=openedAt.get(`${repo}#${r.number}`)??null,opened=heard===null?null:Math.min(heard,decidedAt.get(r.number)??Infinity);
    out.set(r.number,{number:r.number,kind:r.kind,title:r.title,url:r.url,author:r.author,created:opened,draft:r.kind==='pr'&&draftNow(repo,r.number,undefined,r).draft});
   }
  }
  // A live draft's issue is open (closing the issue closes the draft), whatever list missed it.
  for(const d of db.find<{number:number}>('draft',{repo:ci(repo),state:ne('closed')},{cols:['number']}))
   if(!out.has(d.number)){
    const t=db.get<{title:string}>('task',{repo:ci(repo),number:d.number},{order:'id',cols:['title']});
    out.set(d.number,{number:d.number,kind:'issue',title:t?.title??`${repo}#${d.number}`,url:`https://github.com/${repo}/issues/${d.number}`,author:null,created:null,draft:false});
   }
  return {items:[...out.values()],source:snap&&snap.items.length?'github' as const:'hub' as const,fetched_at:snap&&snap.items.length?snap.at:null,truncated:snap?.truncated??false};
 }

 // The backlog: every entry of the active projects (or one), ordered people first by age, then the
 // rest by project and age; at most limit (50). Every other open item of those projects is accounted
 // for, with why it has no entry.
 async function list(opt:{repo?:string|null,limit?:number}={}){
  const now=store.now();
  const projects=db.find<{full_name:string}>('projects',{active:1,paused:0,...opt.repo!=null?{full_name:ci(opt.repo)}:{}},{cols:['full_name']})
   .sort((a,b)=>{const x=a.full_name.toLowerCase(),y=b.full_name.toLowerCase();return x<y?-1:x>y?1:0});
  const decided:Decided[]=[];
  const all:BacklogEntry[]=[],accounted:Accounted[]=[],leads:{lead:Lead,kind:'issue'|'pr'}[]=[];
  const per:BacklogReport['projects']=[];
  // What the work graph holds back (graph.ts): an item with an open blocks edge into it gets no work.
  const outcomes=kg.outcomes(),held=kg.holders(outcomes);
  // Planned steps (plans.ts) not given yet, by item, with what holds each back now.
  const planned=new Map<string,{id:number,role:string,waits:string[],state:string}[]>();
  for(const p of plannedSteps(db)){const k=`${p.repo.toLowerCase()}#${p.number}`;(planned.get(k)??planned.set(k,[]).get(k)!).push({id:p.id,role:p.role,state:p.state,waits:held.get(planRef(p.id))??[]})}
  // pr_status reads from GitHub in this pass, for every project together.
  const budget={left:reads},prepared=[];
  for(const p of projects){
   const repo=p.full_name;
   const k=await known(repo);
   const items=k.items.sort((a,b)=>a.number-b.number);
   const toRead=pullsToRead(repo,items);
   const {ordinary,repeat}=pendingReads(repo,toRead);
   const began=started,overdue=await readPulls(repo,ordinary,budget);
   prepared.push({repo,k,items,toRead,began,overdue,repeat});
  }
  for(const {repo,k,items,toRead,began,overdue,repeat} of prepared){
   if(repeat.length)for(const n of await readPulls(repo,repeat,budget))overdue.add(n);
   const pass:Pass={began,leadLogins:leadLogins(),openPulls:new Set(items.filter(i=>i.kind==='pr').map(i=>i.number)),fixers:new Map(),replacements:new Map(),pending:new Set(toRead.filter(n=>!peek(repo,n))).size,read:new Set(toRead)};
   const outs=new Map<number,Out[]>(),ours:Known[]=[];
   // Pull requests first. A review in flight counts too, independently of how classifyPull
   // accounts for the pull request. Never borrow a status due but left for another pass.
   for(const i of items)if(i.kind==='pr'){
    const s=peek(repo,i.number)?.s;
    if(!i.draft&&pass.read.has(i.number)&&!overdue.has(i.number)&&s?.[closingIssues]&&s.state==='open'&&!s.draft&&s.head.sha&&
     s.author&&pass.leadLogins.has(s.author.toLowerCase())&&s.author.toLowerCase()===i.author?.toLowerCase()&&currentReplacement(s)&&
     s.roles.some(r=>r.current&&!r.stale&&!isWriter(r.role)&&r.role!==RETRO&&(r.state==='done'||live.has(r.state)))){
     for(const n of s[closingIssues]){
      const of=pass.replacements.get(n)??[];
      of.push(s);pass.replacements.set(n,of);
     }
    }
    const x=classifyPull(repo,i,pass);
    if(x.length===1&&x[0]!.kinetic)ours.push(i);else outs.set(i.number,x);
   }
   for(const [n,x] of kineticPulls(repo,ours,pass))outs.set(n,x);
   for(const i of items)if(i.kind==='issue')outs.set(i.number,await classifyIssue(repo,i,pass));
   let n=0,a=0;
   for(const i of items){
    const x=outs.get(i.number)??[];
    const account=(c:Account)=>{accounted.push({repo,number:i.number,kind:i.kind,title:i.title,url:i.url,author:i.author,...c});a++};
    const entries=x.filter(y=>y.entry).map(y=>y.entry!);
    const acct=x.find(y=>y.account)?.account;
    if(!entries.length){
     // The residual of a part is the lead's to decide; a defer or skip of it (next_role lead) keeps it out while it stands.
     // So does a defer of any other lead-decides, while what it was decided on is unchanged.
     const lead=acct?.reason==='lead-decides'&&!acct.evidence?leadOf(repo,i,acct,pass):null;
     if(lead)leads.push({lead,kind:i.kind});
     const rest:Keyed|null=lead??(acct?.reason==='lead-decides'&&acct.since!==undefined?{repo,number:i.number,next_role:'lead',since:acct.since}:null);
     const st=rest&&turns.standing(rest);
     if(st){
      decided.push({repo,number:i.number,title:i.title,next_role:'lead',...st});
      account({reason:'decided',detail:`the lead decided on ${lead?'it':'what is left after its merged part'}: ${st.decision}${st.until.length?` until ${st.until.join(', ')}`:''} (${st.why})${lead?`; ${acct!.detail}`:''}`});
      continue;
     }
     if(rest)turns.lapse(rest,now);
     if(acct){const {since:_,...c}=acct;account(c)}
     else account({reason:'unclassified',detail:'no step and no reason found: a gap in the backlog to report'});
     continue;
    }
    const by=held.get(itemRef(repo,i.number));
    if(by?.length){account({reason:'blocked',outcomes:outcomes.filter(x=>x.path[1]===itemRef(repo,i.number)),detail:`waits for ${by.map(r=>r.replace(/^item:/,'')).join(', ')} (graph: blocks)`});continue}
    // Its next step is planned already (plans.ts): the hub gives it once what it waits for closes.
    const steps=planned.get(`${repo.toLowerCase()}#${i.number}`);
    if(steps?.length){account({reason:'planned',outcomes:steps.flatMap(p=>kg.dependencies(planRef(p.id))),detail:`planned: ${steps.map(p=>`${p.state==='refused'?'refused: ':''}${p.role} (plan:${p.id})${p.waits.length?` after ${p.waits.map(r=>r.replace(/^item:/,'')).join(', ')}`:''}`).join('; ')}; ${steps.some(p=>p.state==='refused')?'cancel refused plans or plan again':'the hub gives it once its dependencies are satisfied'}`});continue}
    let listed=0;const standing:Was[]=[];
    for(const e of entries){
     const st=turns.standing(e);
     if(st){standing.push(st);decided.push({repo:e.repo,number:e.number,title:e.title,next_role:e.next_role,...st});continue}
     const was=turns.before(e);
     all.push({...e,overlaps:e.overlaps??[],requires:requires(e.next_role,repo),age_ms:Math.max(0,now-e.since),...was?{was}:{}});n++;listed++;
    }
    if(!listed){const st=standing[0]!;account({reason:'decided',detail:`the lead decided: ${st.decision}${st.until.length?` until ${st.until.join(', ')}`:''} (${st.why})`})}
   }
   per.push({repo,entries:n,open:items.length,accounted:a,source:k.source,fetched_at:k.fetched_at,truncated:k.truncated});
  }
  // Among what no person waits on, what matters most (same-cause.ts, weightOf): a rare case waits for a free node, and gets one.
  const weight=weigher();
  all.sort((a,b)=>Number(b.people)-Number(a.people)||(a.people?a.since-b.since:weight(b)-weight(a))||a.repo.toLowerCase().localeCompare(b.repo.toLowerCase())||a.since-b.since||a.number-b.number);
  const limit=Math.max(1,Math.min(maxEntries,Math.floor(opt.limit??maxEntries)));
  const counts:Partial<Record<AccountReason,number>>={};
  const excluded:Excluded={in_flight:0,held:0,asked:0,out_of_rounds:0,decided:0};
  for(const x of accounted){
   // Later issues and projects awaited GitHub. Another pass can have overtaken
   // the one that classified this issue, even after its status read settled.
   if(x.reason==='ready-to-merge'&&x.head&&x.ref){
    const s=peek(x.repo,x.ref)?.s;
    if(!s?.ready_to_merge||s.head.sha!==x.head||staleSquash(pk(x.repo,x.ref),s)){
     x.reason='status-pending';x.detail='Rayforce dev squash unknown: status changed during backlog read';
    }
   }
   counts[x.reason]=(counts[x.reason]??0)+1;
   const e=excludedKey[x.reason];if(e)excluded[e]++;
  }
  return {entries:all,limit,projects:per,excluded,accounted,leads,counts,decided:decided.sort((a,b)=>b.at-a.at),computed_at:now};
 }

 // How much each entry matters (same-cause.ts, weightOf), read once per pass.
 function weigher(){
  const agents=agentLogins(db),known=new Map<string,number>();
  return (e:Pick<BacklogEntry,'repo'|'number'|'kind'>)=>{
   const k=`${e.repo.toLowerCase()}#${e.number}`;
   let w=known.get(k);
   if(w===undefined)known.set(k,w=e.kind==='issue'?weightOf(db,e.repo,e.number,agents):1);
   return w;
  };
 }
 // Which free nodes may take each entry, and one assignment of entries to free slots: each entry one
 // slot of a node that may take it, one per item, fixes whose paths touch one already placed wait for it
 // (independent work only). A node may not take its owner's own item.
 function match(entries:BacklogEntry[],free:FreeNode[]){
  const slots=new Map(free.map(n=>[n.pin,n.free]));
  const placed:BacklogEntry[]=[];
  let fillable=0,takeable=0;
  // Each slot goes to the project with the least on it for its importance (share.ts); between projects alike, what a
  // person waits on, then what has waited longest. The entries are listed in that order.
  const load=loads(db,{queued:true}),weight=weigher(),out:MatchedEntry[]=[];
  const one=(e:BacklogEntry):MatchedEntry=>{
   const run=coord.runNeeds({role:e.next_role,repo:e.repo});
   const may=free.filter(n=>n.free>0&&!(n.login&&e.author&&n.login.toLowerCase()===e.author.toLowerCase())
    &&takes({chosen:n.chosen,account:n.account,tools:n.tools as any,ready_agents:n.agents_detail as Offer[],drafts:n.drafts},
     {repo:e.repo,author_id:null,needs:e.requires,run,reviews:e.step==='review'&&e.kind==='issue'}));
   const m:MatchedEntry={...e,takers:may.slice(0,5).map(n=>({pin:n.pin,name:n.name}))};
   if(!may.length)return m;
   takeable++;
   const clash=e.paths?.length?placed.find(x=>x.repo.toLowerCase()===e.repo.toLowerCase()&&x.paths?.length&&overlap(e.paths!,x.paths).length):undefined;
   if(clash){m.waits_for=clash.number;return m}
   if(placed.some(x=>x.repo.toLowerCase()===e.repo.toLowerCase()&&x.number===e.number))return m;
   const n=may.filter(n=>slots.get(n.pin)!>0).sort((a,b)=>slots.get(b.pin)!-slots.get(a.pin)!)[0];
   if(!n)return m;
   slots.set(n.pin,slots.get(n.pin)!-1);
   placed.push(e);fillable++;load.take(e.repo);
   m.assign={pin:n.pin,name:n.name};
   return m;
  };
  for(const e of inTurns(entries,load,(a,b)=>Number(b.people)-Number(a.people)||(a.people?0:weight(b)-weight(a))||a.since-b.since))out.push(one(e));
  return {entries:out,takeable,fillable};
 }

 // The projects whose items are listed (list, above), by lower name.
 const listed=()=>new Set(db.find<{full_name:string}>('projects',{active:1,paused:0},{cols:['full_name']}).map(p=>p.full_name.toLowerCase()));
 // The numbers an item's work is under now: its own and its draft's pull request, which are one, and the issues a
 // pull request fixes (kinetic: Kinetic's own goes with those its pr_status names) or is the draft of.
 function under(repo:string,number:number,kind:'issue'|'pr',kinetic:boolean){
  const draft=kind==='issue'?liveDraft(db,repo,number):null;
  const pull=kind==='pr'?number:Number(/\/pull\/(\d+)$/.exec(draft?.pull_url??'')?.[1]??0)||null;
  const s=kinetic?peek(repo,number)?.s:null,of=kind==='pr'?draftOf(repo,number):null;
  return {draft,pull,own:kind==='issue'&&pull?[number,pull]:[number],
   issues:kind==='issue'?[number]:[...new Set([...of!==null?[of]:[],...s?.result_of?.kind==='issue'?[s.result_of.number]:[],...s?.linked_issues??[]])].filter(n=>n!==number)};
 }
 // Whether the hub's records have something against work on an item read since a time: a task (one opened since then
 // counts though it ended: the item was read without it), a held draft, a question to people, its closing.
 const takenUp=(repo:string,{own,issues}:{own:number[],issues:number[]},since:number)=>
  tasksOn(repo,[...new Set([...own,...issues])]).some(t=>t.created_at>=since||liveOf([t]).length)
  ||issues.some(n=>held(repo,n))||own.some(n=>asked(repo,n))
  ||db.exists('item',{repo:ci(repo),number:oneOf(own),state:ne('open'),updated_at:ge(since)});

 // Of entries read since a time (a report's computed_at), those the hub's records still have nothing against: what
 // takes an item out of the backlog (list, above) may have come while the rest was read. As read, to be matched
 // again (no takers, no slot).
 function still(entries:MatchedEntry[],since:number):BacklogEntry[]{
  const blocked=kg.holders(),active=listed(),planned=new Set(plannedSteps(db).map(p=>itemRef(p.repo,p.number)));
  return entries.filter(e=>{
   const {repo,number}=e,ref=itemRef(repo,number);
   if(!active.has(repo.toLowerCase())||blocked.get(ref)?.length||planned.has(ref)||turns.standing(e))return false;
   if(e.kind==='pr'&&drafted(repo,number))return false;
   const u=under(repo,number,e.kind,e.kind==='pr'&&!!e.kinetic);
   return u.draft?.id===e.draft?.id&&!takenUp(repo,u,since);
  }).map(({takers:_t,assign:_a,waits_for:_w,...e})=>e);
 }

 // The same of an item accounted for that people may be asked about (nudges.ts: lead-decides, ready-to-merge,
 // fixed-elsewhere), before they are: whether it still waits as it was read. Only on what the capacity watch hears
 // an event of, so that a question withheld for a change that did not last is asked on a later pass.
 function stillWaits(a:Accounted,since:number):boolean{
  const {repo,number}=a;
  if(!listed().has(repo.toLowerCase()))return false;
  const s=a.kind==='pr'?peek(repo,number)?.s:null,u=under(repo,number,a.kind,a.kind==='pr'&&(!!s?.kinetic||taskPull(repo,number)));
  // An issue whose draft began, was published or closed since: ref is its draft's pull request, when it had one.
  if(a.kind==='issue'&&(a.reason==='fixed-elsewhere'?u.draft===null||u.draft.state==='published':a.ref===undefined?u.draft!==null:u.pull!==a.ref))return false;
  if(takenUp(repo,u,since))return false;
  // A person's word on it (or on its draft's pull request): agents may have it to look at again now (relook), and a
  // question would take it from them. Where the word changes nothing, the next pass asks.
  if(u.own.some(n=>personAfter(repo,n,since-1)))return false;
  if((turns.row({repo,number,next_role:'lead'})?.decided_at??-Infinity)>=since)return false;
  if(u.pull===null)return true;
  const p=peek(repo,u.pull),ready=a.reason==='ready-to-merge';
  if(ready&&(!p?.s?.ready_to_merge||staleSquash(pk(repo,u.pull),p.s)||held(repo,u.pull)))return false;
  const now=db.get<{head:string|null,draft:number,updated_at:number}>('item',{repo:ci(repo),number:u.pull},{cols:['head','draft','updated_at']});
  // Not gone by its pr_status (head: that it was): one turned into a draft on GitHub keeps an old one. Marked ready
  // for review since, it is the pipeline's again.
  if(!p?.s||(!ready&&!a.head))return !(a.kind==='pr'&&now?.draft===0&&now.updated_at>=since);
  // Another head than the one it was read at, or a draft on GitHub or no longer one: read again since, or changed
  // since its pr_status was read.
  return !(a.head&&a.head!==p.s.head.sha)&&!(now&&now.updated_at>=p.at&&((now.head&&now.head!==p.s.head.sha)||(now.draft===1)!==p.s.draft));
 }

 async function report(opt:{repo?:string|null,limit?:number,all?:boolean,free?:FreeNode[],accounted?:boolean}={}):Promise<BacklogReport>{
  const l=await list(opt);
  const free=(opt.free??[]).filter(n=>n.free>0);
  const m=match(l.entries,free);
  const undecided=l.accounted.filter(a=>a.undecided).sort((a,b)=>a.undecided!.since-b.undecided!.since);
  return {entries:opt.all?m.entries:m.entries.slice(0,l.limit),total:l.entries.length,takeable:m.takeable,fillable:m.fillable,free:free.reduce((s,n)=>s+n.free,0),
   projects:l.projects,excluded:l.excluded,...opt.accounted?{accounted:l.accounted.slice(0,maxAccounted),undecided:undecided.slice(0,maxAccounted)}:{},accounted_total:l.accounted.length,accounted_counts:l.counts,
   undecided_total:undecided.length,
   decided:l.decided.slice(0,l.limit),computed_at:l.computed_at};
 }
 // The lead's answers to entries: each on its own, so that one refused does not lose the others.
 async function decide(asked:{repo:string,number:number,decision:unknown,until?:unknown,why:unknown}[],by:{token:string,scope:string}){
  const out:Record<string,unknown>[]=[],lists=new Map<string,Awaited<ReturnType<typeof list>>>();
  for(const a of asked){
   const k=a.repo.toLowerCase();
   try{
    let l=lists.get(k);
    if(!l)lists.set(k,l=await list({repo:a.repo}));
    const mine:Keyed[]=l.entries.filter(e=>e.number===a.number);
    // What only the lead takes further, deferred already or not: as next_role lead.
    const own=mine.length?undefined:l.leads.find(x=>x.lead.number===a.number);
    if(own){
     const no=a.decision==='defer'?notDeferrable(own.lead,own.kind,l.computed_at):null;
     if(no)throw Error(`not deferred: ${no}`);
     mine.push(own.lead);
    }
    // Decided already: decided anew, for the same step.
    if(!mine.length)for(const d of l.decided)if(d.number===a.number)mine.push({repo:d.repo,number:d.number,next_role:d.next_role,since:0});
    // What is left after a merged part (lead-decides with evidence): the lead's, as next_role lead.
    if(!mine.length)for(const x of l.accounted)if(x.number===a.number&&x.reason==='lead-decides'&&x.evidence)mine.push({repo:x.repo,number:x.number,next_role:'lead',since:0});
    if(!mine.length)throw Error('not in the backlog: it is in flight, held, asked or closed, or has no next step');
    for(const e of mine)out.push(turns.decide(e,a,by));
   }catch(err){out.push({repo:a.repo,number:a.number,error:String((err as Error)?.message??err).slice(0,300)})}
  }
  return {decisions:out};
 }
 return {list,currentPull,match,still,stillWaits,drafted,report,decide,turns,peek,
  // The next status may still show the old description at the very same GitHub second.
  bodyEdited(repo:string,pr:Record<string,any>){
   observe(pk(repo,pr.number),dated(pr.updated_at),false,new Set(replacementIssues(repo,liveText(pr))));
  },
  // Whether the lead's skip or defer of this role on a pull request stands (turns.ts), as for its entry in the list.
  decidedOn:(repo:string,number:number,role:string)=>{
   const s=peek(repo,number)?.s,ours=s?.kinetic||taskPull(repo,number);
   return !!turns.standing({repo,number,next_role:role,since:(ours?headSince(repo,number,s?.head_at??null):lastRead(tasksOn(repo,[number])))??0});
  },
  // Forget the snapshots (tests; a project's list read again at once).
  reset(){snaps.clear();dirty.clear();firstSeen.clear();draftReads.clear()}};
}
export type Backlog=ReturnType<typeof backlog>;
export const backlogKey=(e:{repo:string,number:number,next_role:string})=>`${e.repo.toLowerCase()}#${e.number}:${e.next_role}`;
