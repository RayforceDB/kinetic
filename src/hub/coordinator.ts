import {contentRetired} from './retire-content';
import {inTurns,loads} from './share';
import {createHash,randomBytes} from 'node:crypto';
import {ci,gt,ne,notNull,oneOf,type Rdb} from './rdb';
import {checkedOf,checkedText,type Checked} from '../shared/checks';
import {refusedBefore,repeatText} from './repeat-review';
import {openIssuesText,symptomsText} from './same-cause';
import {effortRank,isAgent,isEffort,isRepo,isRequires,isRoleName,isTier,limits,mainModel,PROTOCOL,runsNeeds,runsNeedsNow,claim,tierRank,unmet,type AgentDetail,type Effort,type Offer,type RunNeeds,type Tier,type Tools,type JournalEntry,type Kind,type TaskAssign,type TaskCheckpoint,type TaskDone,type TaskFail,type TaskJournal,type TaskYield,type TaskUsage,type TaskSpawn,type TaskHandoff,type Recover,check,spawnLimits} from '../shared/bus';
import {createRoom,ensureRoom,itemOf,itemRoom,leadNotesRoom,projectRoom,roomOfTask,taskRoom,textLimit,type Noted} from './rooms';
import {consolidationText,coverageFor,eventsOf,type CreditSources,creditSourcesText,type Draft,draftById,latestRevision,partialReported,pinned,publishedWriter,revise,reviewsDraft,revisionAt,startFrom,type Refresh} from './drafts';
import {acceptanceLeftOut,acceptanceSaid,acceptanceSnapshot,type AcceptancePin,evidenceSaid,maxAccept,triageOf} from './quality';
import {failedIntegration,runsSaid} from './integration-evidence';
import {AUDIT,kindOf} from './catalog';
import {wholeMessages} from './context';
import {givenOnly,isAuditIssue,waitsToBeGiven} from './settings';
import {scopeSaid} from './scope';
import {carriedTo,dispositionsOf,roleExists} from './carried';
import {isPaused,pausedRepos} from './registry';
import {aboutMacos,LEAD_WIRE,onMacos,REQUIREMENTS as REQ} from '../shared/bus';
import {tokenSender} from './tokens';
import type {Emit,HubEvent,Store} from './store';
import {contextLimits,contextNames,fitContextDetails,focusedRead,isContext,messagePointer,renderContext,type ContextEntry} from '../shared/context';
import {omittedPaths,omittedText,withoutGitlinks} from '../shared/omitted';
import {verdictOf,type Verdict} from '../shared/verdict';
import {additions,isCopy,withAddition} from '../shared/role-adds';
import {joined,oversizeOf,pack,type Oversize,type Packed,type Section,type Subtask} from './assignment-sections';
import {approvedBefore,comparedFor,comparisonOf,comparisonPointer,comparisonText,noteComparison,type Comparison} from './revision-compare';
import {migrationTexts} from './supersession';
import {earlierRounds} from './earlier';
import {settledText} from './decisions';
import {partner,toAnswer} from './participants';
import {graph} from './graph';
import {fitText,knownText,sameText,type ItemText} from './item-text';
import {agreedText,clarified,confirm,gated,readinessOf,readText,recorded,recordOf,startable,tellUnready,unready,type Agreement,type Confirmation} from './readiness';
import {currentName,pullWhere} from './project-identity';

// The coordinator: tasks, attempts, roles and nodes as one state machine over
// the event log. Every change is a store.write, so its events commit with it.
// Nothing here waits or polls: pump() hands open tasks to free agents and is
// called whenever an event could have made an assignment possible.

// GitHub receipts belong to the task, not to a later result after task_reopen.
const reopenedFromDone=(data:string)=>{try{return JSON.parse(data)?.from==='done'}catch{return false}};
export const redone=(db:Rdb,id:number)=>db.find<{data:string}>('event',{subject:String(id),type:'task.reopened'},{cols:['data']}).some(e=>reopenedFromDone(e.data));
// Every task reopened after it was done, by id.
export const redoneTasks=(db:Rdb)=>new Set(db.find<{subject:string,data:string}>('event',{type:'task.reopened'},{cols:['subject','data']}).filter(e=>reopenedFromDone(e.data)).map(e=>Number(e.subject)));
export const maxFailures=3;
// How long a node that could not check a task out (TaskFail.stage, #380) waits before it may be given that task again.
export const checkoutRetryMs=30_000;
export type TaskState='open'|'assigned'|'waiting'|'done'|'superseded'|'abandoned'|'cancelled';
export type Task={id:number,repo:string,kind:Kind,number:number,ref:string,base:string|null,target:string|null,role:string,title:string,body:string|null,
 author_id:number|null,state:TaskState,priority:number,failures:number,attempts:number,patch:string,output:string|null,
 comment_url:string|null,pull_url:string|null,published_at:number|null,publish_tries:number,publish_error:string|null,created_at:number,ended_at:number|null,compacted:number,
 parent:number|null,depth:number,prompt:string|null,budget_tokens:number|null,instructions:string|null,
 merged_at:number|null,closed_at:number|null,review_state:string|null,checks:string|null,requires:string|null,stale_at:number|null,verdict?:Verdict|null,changed?:number,
 // A subtask's own model tier and effort (task_spawn), raising its role's; null on others.
 model?:string|null,effort?:string|null,
 correction_sha?:string|null,correction?:'pending'|'pushed'|'skipped'|null,corrected_at?:number|null,scope?:string|null,
 // An issue task's draft (drafts.ts) and the revision it starts from (a writer) or reviews; why it was given.
 draft?:number|null,credit_selection?:number|null,draft_rev?:number|null,why?:string|null,
 // Who opened it (HUB.md, Giving work to agents): lead, operator or maintainer, rule, or label-legacy (a
 // kinetic label before 1.5.0); null for tasks that ended before origins were kept. context: the
 // referenced work its coordinator attached (JSON, ContextEntry[]); scope_given: partial or fix, said with item_give.
 origin?:Origin|null,context?:string|null,scope_given?:'partial'|'fix'|null,
 // A draft round's writer (pipeline.ts): the part of its instructions that the draft's next writer carries, without
 // the rule's and the round's own sections, as JSON (it may be empty); null when that is all of its instructions (briefOf).
 brief?:string|null,
 // Its round's own blocks as the hub wrote them (JSON, string[]): what a replacement that keeps them verbatim leaves out of the brief.
 rounds?:string|null,
 // What the saved patch leaves out (#225, Omitted below), JSON; null: nothing.
 omitted?:string|null};
// Untracked nested Git repositories that captures of the task's workspaces left out. own: what the latest capture of
// attempt left out; its next capture, of the same workspace, replaces it. before: what the work that attempt started from
// already lacked: its workspace never had them, so no capture of it can tell, and nothing clears them.
type Omitted={attempt:number,own:string[],before:string[]};
const omittedOf=(t:{omitted?:string|null}):Omitted=>t.omitted?JSON.parse(t.omitted):{attempt:0,own:[],before:[]};
const omittedJson=(o:Omitted)=>o.own.length||o.before.length?JSON.stringify(o):null;
/** Every path the task's saved patch leaves out. */
export const leftOut=(t:{omitted?:string|null})=>{const o=omittedOf(t);return omittedPaths([...o.before,...o.own])};
/** Those attempt n started without. */
const inherited=(t:{omitted?:string|null},n:number)=>{const o=omittedOf(t);return o.attempt===n?o.before:leftOut(t)};
// What an attempt that starts from partial work is told, before anything else it is asked: also by nodes that do not know the field.
const omittedNote=(paths:string[])=>`## The saved work is incomplete\n\nAn earlier workspace of this task had nested Git repositories that Kinetic cannot save: ${omittedText(paths)}. `+
 'The changes applied to this checkout lack them, and nobody can tell from here what depended on them. The result of this attempt will be refused, whatever it changes: making, removing or ignoring such a directory here does not clear it. '+
 'So do not redo the task: check what the saved changes are worth and what is missing, say so in task_note and in your final message, and finish. '+
 'The way on is a new task for this item that a person or the lead gives, with what is worth keeping of this patch.';
// What of a task's instructions the next writer of its draft carries (pipeline.ts).
export const briefOf=(t:{instructions:string|null,brief?:string|null}):string|null=>{
 if(t.brief==null)return t.instructions||null;
 try{const b=JSON.parse(t.brief);return typeof b==='string'&&b?b:null}catch{return null}
};
const briefJson=(text:string|null)=>JSON.stringify(text??'');
const roundsOf=(t:{rounds?:string|null}):string[]=>{try{const r=JSON.parse(t.rounds??'[]');return Array.isArray(r)?r.filter((x):x is string=>typeof x==='string'&&!!x):[]}catch{return []}};
// A replacement of a round writer's instructions (instruct): each of its round's blocks the new text keeps verbatim stays
// its round, and the rest is the brief; never told from headings, only from the text the hub wrote. found: the blocks kept.
// Where the hub wrote them (writerInstructions): the blocks listed before the inherited heading above it, the heading and
// its guidance next, a section added later (instruct, round) at the end. So a block is looked for only there: the brief
// below the heading may have a line of the same text, which is the brief's own.
const inheritedHeading='## Inherited brief from task ';
const withoutRounds=(text:string,blocks:string[]):{brief:string,found:string[]}=>{
 const strip=(text:string,blocks:string[],last:(i:number)=>boolean)=>{
  let brief=text;const found:string[]=[];
  for(const [i,b] of blocks.entries()){
   // A complete multiline section stays identifiable beside new prose. A single
   // rule word may also occur in that prose, so require a line of its own.
   const lined='\n'+brief+'\n',multi=b.includes('\n');
   const at=last(i)?multi?brief.lastIndexOf(b):lined.lastIndexOf('\n'+b+'\n'):multi?brief.indexOf(b):lined.indexOf('\n'+b+'\n');
   if(at<0)continue;
   found.push(b);
   brief=[brief.slice(0,at).trimEnd(),brief.slice(at+b.length).trimStart()].filter(Boolean).join('\n\n');
  }
  return {brief,found};
 };
 const h=blocks.findIndex(b=>b.startsWith(inheritedHeading));
 const at=h<0?-1:('\n'+text+'\n').indexOf('\n'+blocks[h]+'\n');
 if(at<0)return strip(text,blocks,()=>false);
 const above=strip(text.slice(0,at),blocks.slice(0,h),()=>false),below=strip(text.slice(at),blocks.slice(h),i=>i>1);
 return {brief:[above.brief.trimEnd(),below.brief.trimStart()].filter(Boolean).join('\n\n'),found:[...above.found,...below.found]};
};
// The draft's brief (HUB.md, Instructions for a task): what its next writer carries, from its latest writer (from, 0 for
// none). A writer that kept no brief (brief null: opened before the hub kept them) has it read back from who gave
// its instructions (task.instructed), never from headings: one given nothing carried the brief of the writer before
// it on; a round's writer (a rule's, or a pull request's round, draft_round, whose first instructions are its
// findings) carries the brief of the writer before it, then what the lead or a person gave it, a replacement as all
// of it, an addition added, the rule's and the hub's own being its round; any other writer's instructions are what
// the lead gave it. Instructions the events do not account for (carried from a superseded task, or changed outside
// them) are left out, and their task is named in unattributed, for the lead to be told.
type BriefRow={id:number,role:string,origin:string|null,instructions:string|null,brief:string|null};
export const automatic=(by:any)=>by?.scope==='hub'&&by?.token==='hub'||by?.scope==='lead'&&typeof by?.token==='string'&&by.token.startsWith('rule ');
export function draftBrief(db:Rdb,draft:number):{text:string|null,from:number,unattributed:number[]}{
 const writers=db.find<BriefRow>('task',{draft,parent:null},{order:[['id','desc']],cols:['id','role','origin','instructions','brief']}).filter(t=>kindOf(t.role)==='writes');
 const at=(i:number):{text:string|null,unattributed:number[]}=>{
  const t=writers[i];
  if(!t)return {text:null,unattributed:[]};
  if(t.brief!=null)return {text:briefOf(t),unattributed:[]};
  const given=db.find<{data:string}>('event',{type:'task.instructed',subject:String(t.id)},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data) as Record<string,any>);
  if(!given.length&&!t.instructions)return at(i+1);
  const pulled=db.exists('draft_round',{task:t.id});
  if(!pulled&&(t.origin!=='rule'||!given.some(e=>automatic(e.by))))return {text:briefOf(t),unattributed:[]};
  const carried=at(i+1);
  let text=carried.text,own=false;
  for(const [n,e] of given.entries()){
   if(automatic(e.by)||pulled&&n===0)continue;
   const all=typeof e.instructions==='string'&&e.instructions?e.instructions:null;
   if(e.pending)text=all;
   else if(e.from!==undefined)own=true;
   else if(e.append&&typeof e.added==='string')text=text?`${text}\n\n${e.added}`:e.added;
   else{text=all;own=false}
  }
  if(given.at(-1)?.instructions!==(t.instructions??''))own=true;
  return own?{text:carried.text,unattributed:[...carried.unattributed,t.id]}:{text,unattributed:carried.unattributed};
 };
 return {...at(0),from:writers[0]?.id??0};
}
// The saved excerpts the lead or a person last selected for one writer, [] included; what a rule or the hub attached, and
// a scope given alone, are none (task.context, selected). context undefined: none was selected. Events from before the
// hub said which are selections are read by who gave them; unclear: they cannot tell a selection of nothing from none made.
type Given={context?:unknown,scope?:string,selected?:boolean,by?:unknown,scope_from?:string,reopened?:true};
const people=(origin:string|null|undefined)=>origin==='lead'||origin==='operator'||origin==='maintainer';
function selectionOf(db:Rdb,t:{id:number,origin?:string|null}):{context?:ContextEntry[],unclear:boolean}{
 const entries=(e?:Given)=>isContext(e?.context)?e.context:[];
 const given=db.find<{data:string}>('event',{type:'task.context',subject:String(t.id)},{order:[['seq','desc']],cols:['data']}).map(e=>JSON.parse(e.data) as Given);
 // Whether an event is a selection; undefined: it cannot be told (nothing before it and nothing after, with a scope).
 const selects=(e:Given,before?:Given):boolean|undefined=>{
  if(e.selected!==undefined)return e.selected;
  const had=entries(e);
  // As it opened.
  if(!e.by)return people(t.origin)&&(had.length?true:undefined);
  if(automatic(e.by))return false;
  // A scope given alone recorded the context the task had.
  if(e.scope===undefined||JSON.stringify(had)!==JSON.stringify(entries(before)))return true;
  return had.length?false:undefined;
 };
 let unclear=false;
 for(const [n,e] of given.entries()){
  const s=selects(e,given[n+1]);
  if(s)return {context:entries(e),unclear:false};
  if(s===undefined)unclear=true;
 }
 // Given by an older hub's item_give, which recorded no context at all, also when it was [] (draft_round takes none).
 if(people(t.origin)&&!given.some(e=>!e.by&&!e.reopened)&&!db.exists('draft_round',{task:t.id}))unclear=true;
 return {unclear};
}
// The draft's evidence (HUB.md, Instructions and context): the selection an automatic round's writer carries with the
// brief. From the latest writer back to the first explicit one (selectionOf). A writer given another brief and no evidence
// ends the search: what was selected before belonged to the brief replaced. Where an older hub's events cannot tell,
// nothing older is carried, and that task is named in unclear, for the lead to be told.
// replaced: the running writer another replaces (keptOf), to look back from; a withdrawn writer's selection is not carried
// then, nor what it had replaced.
export function draftEvidence(db:Rdb,draft:number,replaced?:number):{context:ContextEntry[],unclear:number[]}{
 const writers=db.find<{id:number,role:string,origin:string|null,state:TaskState}>('task',{draft,parent:null},{order:[['id','desc']],cols:['id','role','origin','state']}).filter(t=>kindOf(t.role)==='writes'&&(replaced===undefined||t.id<=replaced));
 const at=(i:number):{context:ContextEntry[],unclear:number[]}=>{
  const t=writers[i];
  if(!t)return {context:[],unclear:[]};
  const {context,unclear}=selectionOf(db,t);
  if(context)return {context:replaced!==undefined&&t.state==='cancelled'?[]:context,unclear:[]};
  if(db.find<{data:string}>('event',{type:'task.instructed',subject:String(t.id)},{cols:['data']}).some(e=>JSON.parse(e.data).pending))return {context:[],unclear:[]};
  const before=at(i+1);
  return unclear?{context:[],unclear:before.context.length||before.unclear.length?[t.id,...before.unclear]:[]}:before;
 };
 return at(0);
}
// Whether evidence selected for the draft's writer is a report on something the draft had moved past at revision n: a read
// of an older revision, or of its pull request before that revision or at an older head. A triage or a design is of the issue.
export function outdatedAt(db:Rdb,d:Draft,n:number,e:ContextEntry):boolean{
 const id=e.kind==='task'?Number(/^task (\d+)$/.exec(e.ref)?.[1]):NaN;
 const t=Number.isSafeInteger(id)?db.get<Task>('task',{id}):null;
 if(!t||kindOf(t.role)==='writes'||t.role==='triage'||t.role==='design')return false;
 if(t.kind==='issue')return t.draft===d.id&&t.draft_rev!=null&&t.draft_rev<n;
 return t.repo.toLowerCase()===d.repo.toLowerCase()&&t.number===Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1])&&(t.stale_at!==null||d.published_rev!==n);
}
// Current reviews first, then the saved selection without duplicates or reviews of an older revision.
export function roundEvidence(db:Rdb,d:Draft,n:number,reviews:ContextEntry[]=[]){
 const evidence=draftEvidence(db,d.id),related=[...reviews];
 for(const e of evidence.context)if(!outdatedAt(db,d,n,e)&&!related.some(x=>x.ref===e.ref))related.push(e);
 return {related,unclear:evidence.unclear};
}
// Keep the leading entries. Tell the lead every omitted reference and name as many as fit for the writer.
export function roundContext(related:ContextEntry[],revision:number|null,fits:(text:string)=>boolean){
 const context=related.slice(0,contextLimits.entries),names=contextNames(related.slice(contextLimits.entries)),left=names.join(', ');
 const where=revision===null?'on this pull request':`for revision ${revision} of this draft`;
 const lead=left?(writer:string)=>`The round ${where} (${writer}) is without part of its related work, as a task takes ${contextLimits.entries} entries: ${left}. @lead: if it needs any of them, give it the list it should have (task_instruct context)${revision===null?'':'; its later rounds carry that list'}.`:null;
 for(let k=names.length;left&&k>=0;k--){
  const some=[...names.slice(0,k),...k<names.length?[`${names.length-k} ${k?'more':names.length===1?'entry':'entries'}`]:[]].join(', ');
  const notice=`## Related work left out\n\nA task takes ${contextLimits.entries} entries of related work, so this one is without: ${some}. Your instructions may refer to them: ask @lead for what you need.`;
  if(fits(notice))return {context,lead,notice}
 }
 return {context,lead,notice:null};
}
// The scope a next writer has unless it is given one (HUB.md, Instructions and context): the one the lead or a person last
// gave to any of these writers, by when it was given (seq), whichever writer opened last; source is the writer they gave it
// to. A writer that only carries a scope gives none: the one it names (carriedFrom) is asked for what it was given last. A
// writer withdrawn since is passed over, whatever revisions it made. Where all are and one was of an earlier draft (keptOf),
// that draft's writers are asked.
type Scoped=Pick<Task,'id'|'role'|'state'|'scope_given'|'draft'>;
type Grant={scope:'partial'|'fix',source:number,seq:number}|null;
const latest=(a:Grant,b:Grant):Grant=>!a||b&&b.seq>a.seq?b:a;
function grantOf(db:Rdb,writers:Scoped[]):Grant{
 let last:Grant=null;
 const earlier=new Set<number>();
 for(const w of writers){
  const from=grantTo(db,w)?null:carriedFrom(db,w.id),source=from===null?w:db.get<Scoped>('task',{id:from});
  if(!source)continue;
  if(source.state!=='cancelled')last=latest(last,grantTo(db,source));
  else if(source.draft!==w.draft&&source.draft!=null)earlier.add(source.draft);
 }
 return last??[...earlier].map(d=>draftScope(db,d)).reduce(latest,null);
}
const draftScope=(db:Rdb,draft:number):Grant=>grantOf(db,db.find<Scoped>('task',{draft,parent:null},{order:[['id','desc']],cols:['id','role','state','scope_given','draft']}).filter(w=>kindOf(w.role)==='writes'));
const contextsOf=(db:Rdb,id:number)=>db.find<{seq:number,data:string}>('event',{type:'task.context',subject:String(id)},{order:'seq',cols:['seq','data']}).map(e=>({...JSON.parse(e.data) as Given,seq:e.seq}));
// The scope last given to a writer itself: as it opened, or at work, also the one it had (task.scope_given). An older hub kept
// of the latter only a change (task.context), and did not say of a scope that it was carried: that one counts as given.
function grantTo(db:Rdb,t:Scoped):Grant{
 const last=grantsTo(db,t.id).reduce<Grant>(latest,null);
 return last??(contextsOf(db,t.id).length?null:t.scope_given==='partial'||t.scope_given==='fix'?{scope:t.scope_given,source:t.id,seq:0}:null);
}
// Every scope given to a writer itself that the hub recorded (grantTo), in order: a context-only change repeats the scope it
// has and gives none, nor does one an automatic round or a carry (scope_from) wrote. Also for drafts.ts (unsafeFix, #309).
export function grantsTo(db:Rdb,task:number):NonNullable<Grant>[]{
 const given=contextsOf(db,task),out:NonNullable<Grant>[]=[];
 const of=(scope:unknown,seq:number)=>{if(scope==='partial'||scope==='fix')out.push({scope,source:task,seq})};
 for(const [n,e] of given.entries())if(e.by?!automatic(e.by)&&e.scope!==given[n-1]?.scope:!e.scope_from)of(e.scope,e.seq);
 for(const e of db.find<{seq:number,data:string}>('event',{type:'task.scope_given',subject:String(task)},{order:'seq',cols:['seq','data']}))of(JSON.parse(e.data).scope,e.seq);
 return out.sort((a,b)=>a.seq-b.seq);
}
// The writer whose scope a task was last said to carry (scope_from), as it opened or was reopened; null: none.
function carriedFrom(db:Rdb,id:number):number|null{
 const from=contextsOf(db,id).findLast(e=>!e.by)?.scope_from;
 return from?Number(from):null;
}
// What an issue's running writer leaves to the one that replaces it on a new first revision, past its brief: the evidence
// and the scope the lead or a person last gave it. One whose draft closed (merged or not) may have been given neither
// itself, an automatic round's above all: then the evidence of the writers before it, a withdrawn one's not counted. The scope
// is the one last given on the draft.
function keptOf(db:Rdb,t:Task):{context?:ContextEntry[],scope?:Grant}{
 const own=selectionOf(db,t).context,d=t.draft==null?null:draftById(db,t.draft);
 if(!d)return {context:own,scope:grantOf(db,[t])};
 const before=own?[]:draftEvidence(db,d.id,t.id).context.filter(e=>!outdatedAt(db,d,t.draft_rev??0,e));
 return {context:own??(before.length?before:undefined),scope:draftScope(db,d.id)};
}
// hub: auto-fill opened it from the backlog (autofill.ts).
export type Origin='lead'|'operator'|'maintainer'|'rule'|'label-legacy'|'hub';
const scopeOf=(t:{scope_given?:string|null})=>t.scope_given==='partial'||t.scope_given==='fix'?t.scope_given:null;
export const parseContext=(v:string|null|undefined):ContextEntry[]=>{if(!v)return [];try{const c=JSON.parse(v);return isContext(c)?c:[]}catch{return []}};
// A result's verdict (shared/verdict.ts): the node merges late results by it (harness/claude.ts finalPicker).
export {verdictOf,type Verdict};
export type Attempt={task:number,n:number,node:string,account:number|null,login:string|null,assigned_at:number,ended_at:number|null,
 outcome:'done'|'yield'|'lost'|'failed'|'cancelled'|'handoff'|null,reason:string|null,entries:number,checkpoint:number,input_tokens:number,output_tokens:number,cost_usd:number,agent?:string|null,models?:string|null,
 // What its node ran it with (task.usage): the model's tier, the effort applied, or one asked for its CLI has no option for.
 tier?:string|null,effort?:string|null,effort_unsupported?:string|null,
 // After a checkout failure below the cap: when its node may be given the task again (#380).
 retry_at?:number|null,checkout_generation?:number|null,
 // The readiness record its writer runs under (readiness.ts), or null.
 readiness?:number|null};
export type Opening={repo:string,kind:Kind,number:number,ref:string,base?:string|null,target?:string|null,role:string,title:string,body?:string|null,authorId?:number|null,
 // Who asks (default rule), and what the task is given with when it opens: context and scope (item_give).
 origin?:Origin,context?:ContextEntry[],scope?:'partial'|'fix',
 // A round that brings an issue's draft up to its base branch (pipeline.ts): where its writer starts.
 refresh?:Refresh,
 // A draft round's writer (pipeline.ts), given in full when it opens, before any node can take it: brief, the
 // instructions the draft's earlier writer had as the lead left them (from: that task), which this one carries in turn;
 // round and ruleInstructions belong to this opening alone.
 brief?:{text:string|null,from:number},round?:string,ruleInstructions?:string};

// Use the same text for the pipeline's fit check, the rule and the assignment. Track each generated block
// separately so a replacement can keep any of them without passing it to the next writer.
export function writerInstructions(carried:string|null,from:number|null|undefined,round?:string,rule?:string){
 const heading=round!==undefined&&carried&&from?[`${inheritedHeading}${from}`,
  'Current work overrides conflicting earlier task instructions. Keep compatible constraints and earlier fixes. Check what remains.']:[];
 const rounds=[round?.trim(),rule?.trim(),...heading].filter(Boolean);
 const instructions=(round!==undefined?[...rounds,carried]:[carried,...rounds]).filter(Boolean).join('\n\n');
 return {rounds,instructions};
}

// Leave room for the separator only when something follows the round.
export function roundBudget(brief:{text:string|null,from:number},rule?:string){
 const rest=writerInstructions(brief.text,brief.from,'',rule).instructions;
 return limits.instructions-Buffer.byteLength(rest)-(rest?2:0);
}

// Why a paused project refuses new work.
export const pausedText=(repo:string)=>`${repo} is paused on this hub: Kinetic takes in no new work there until an operator turns it on`;
export class Refused extends Error{constructor(readonly code:'denied'|'stale'|'invalid'|'not-found',message:string){super(message)}}
// Refused for a hold (draft_hold) of the draft being published, the draft closed, a writer at work on it or a newer revision:
// nothing was written after it (publish.ts, heldRefusal, closedRefusal, overtakenRefusal). The hub's own publication
// (pipeline.ts, autopublish) takes it for that, not a failure (#218, #259, #261).
export class HeldRefused extends Refused{}

export const hashToken=(token:string)=>createHash('sha256').update(token).digest('hex');
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
// At most `max` UTF-8 bytes, never splitting a character.
export const clip=(text:string,max:number)=>{
 if(Buffer.byteLength(text)<=max)return text;
 let out=Buffer.from(text).subarray(0,max).toString('utf8');
 while(Buffer.byteLength(out)>max||out.endsWith('\uFFFD'))out=out.slice(0,-1);
 return out;
};
const live=oneOf(['open','assigned','waiting']);
export type By={login:string}|{token:string,scope:string};
// A node ignores a room message longer than textLimit (checkFromHub['room.message']), the heading of a note included: a
// change that is pushed to a working agent as such a note is refused whole instead.
function sendable(id:number,note:string,way:string){
 const size=Buffer.byteLength(note);
 if(size>textLimit)throw new Refused('invalid',`Nothing was changed: an agent is working on task ${id}, and the note to it would be ${size} bytes with its heading, ${size-textLimit} over the ${textLimit} a node takes. ${way}`);
}
// What a note to a working agent says of its instructions, given or replaced, and of its related work or scope.
export const instructionsNote=(had:string|null,next:string)=>`${had?'The instructions for this task were replaced. They are now':'Instructions for this task'}:\n\n${next}`;
const withdrawn='The instructions for this task were withdrawn: follow your role\'s prompt and the task.';
export const contextNote=(context:ContextEntry[],scope:string|null|undefined,work:boolean)=>{
 const rendered=renderContext(context,scope==='partial'||scope==='fix'?scope:null);
 return rendered?`${work?'Related work':'A scope'} for this task:\n\n${rendered}`:'The related work given to this task was withdrawn.';
};
// Who a note to a working agent is from, as rooms.ts records a post: a person, the hub, or a token with its
// scope and (a lead's) GitHub login as they are now. The hub's own changes (rules, retros) name no real token
// and keep the scope they were given.
function noteFrom(db:Rdb,by?:By):Record<string,unknown>{
 if(!by)return {kind:LEAD_WIRE,name:'hub'};
 if('login' in by)return {kind:'person',login:by.login};
 // The hub's own (autofill, the pipeline) and a rule's: the hub's, naming the rule; never the lead's or an operator's.
 if(by.scope==='hub')return {kind:LEAD_WIRE,name:'hub'};
 if(by.token.startsWith('rule '))return {kind:LEAD_WIRE,name:'hub',rule:by.token.slice(5)};
 const t=tokenSender(db,by.token);
 const scope=t?.scope??(by.scope==='brain'||by.scope==='lead'?'lead':by.scope==='advisor'?'advisor':'operator');
 if(scope==='advisor')return {kind:'advisor',name:by.token};
 return {kind:LEAD_WIRE,name:by.token,scope,...t?.github?{github:t.github}:{}};
}
// Instructions as the hub keeps them: trimmed, at most limits.instructions bytes; blank is none.
function instructionsText(v:unknown):string{
 if(typeof v!=='string')throw new Refused('invalid','instructions are text');
 const text=v.trim();
 if(Buffer.byteLength(text)>limits.instructions)throw new Refused('invalid',`Instructions are at most ${limits.instructions} bytes`);
 return text;
}
// Whether a node may take a task: it chose the task's project (or all), its owner did not ask for the
// work, it has the toolchains the task requires (its own, or its role's: coordinator.needs), one of
// its ready agents runs the model tier and effort the task needs (its own, or its role's: coordinator.runNeeds),
// for a task that reviews a draft revision, it applies drafts (ready drafts: older nodes would take
// the revision's changes for the reviewer's own), and what the task must be told fits in an assignment to
// it (coordinator.fits: by whether the node renders the scope itself, ready context). Work on a project as a whole
// (number 0) goes to nodes that know it (ready project_work): an older one refuses the assignment. A task placed on one
// node (task_placement pin, as job.only) goes to that node alone, and only when it meets all of the rest too.
export const takes=(n:{pin?:string,chosen:'all'|string[],account:number|null,tools?:Tools|null,ready_agents?:readonly Offer[]|null,drafts?:boolean,context?:boolean,project_work?:boolean},t:{repo:string,number?:number,author_id:number|null,needs?:readonly string[]|null,run?:RunNeeds|null,reviews?:boolean,fits?:(context:boolean)=>boolean,only?:string|null})=>
 (t.only==null||n.pin===t.only)&&(n.chosen==='all'||n.chosen.includes(t.repo.toLowerCase()))&&(n.account===null||n.account!==t.author_id)&&unmet(n.tools,t.needs).length===0&&runsNeeds(n.ready_agents,t.run)&&(!t.reviews||n.drafts===true)&&(t.number!==0||n.project_work===true)&&(!t.fits||t.fits(n.context===true));
// Review independence (HUB.md, Independence and evidence): of the nodes online that may take a review
// of a draft revision, the writer's node only when no other is among them. writer: the pin of the node
// whose attempt wrote the revision, or null.
export const reviewers=<N extends {pin:string}>(eligible:N[],writer:string|null):N[]=>
 writer!==null&&eligible.some(n=>n.pin!==writer)?eligible.filter(n=>n.pin!==writer):eligible;
// How an account's earlier attempt at an open task ended, as far as it decides who continues it (coordinator.prior).
// retry_at: set only while the node waits after a checkout failure (#380), as coordinator.prior reads it at the hub's now.
export type Prior=Pick<Attempt,'task'|'account'|'node'|'outcome'|'reason'>&{retry_at?:number|null};
// A clean stop, and nothing else: the node handed the work back because it stopped (task.yield). The reason of any
// other outcome is free text, and one without a reason tells nothing.
const stoppedCleanly=(a:Prior)=>a.outcome==='yield'&&a.reason==='stopped';
// Who may continue a task (HUB.md, Assignment), of the nodes online that offer agents, busy ones too. The pump and
// capacity both decide by it, so what capacity calls takeable is what is handed out.
// candidates: may take the task, review independence applied (reviewers).
// may: those of them whose account did not fail it or hand it back, a clean stop aside; all when none is left. A task
// waits while each of them is busy, whoever else is free.
// untried: among the free ones of may these go first; an account that only stopped continues when none of them is free.
// waiting: the nodes that may not take it until a time, after a checkout failure there (#380), by pin; they are left out
// of candidates, so of may whatever else is, and another node, of that account too, takes the task meanwhile.
export function eligibility<N extends Parameters<typeof takes>[0]&{pin:string}>(online:N[],job:Parameters<typeof takes>[1],writer:string|null,prior:readonly Prior[]){
 const waiting=new Map<string,number>();
 for(const a of prior)if(a.retry_at!=null)waiting.set(a.node,Math.max(waiting.get(a.node)??0,a.retry_at));
 const candidates=reviewers(online.filter(n=>takes(n,job)),writer).filter(n=>!waiting.has(n.pin));
 const who=(account:number|null,pin:string)=>account!==null?'a'+account:'n'+pin,of=(l:readonly Prior[])=>new Set(l.map(a=>who(a.account,a.node)));
 const tried=of(prior),heldBack=of(prior.filter(a=>!stoppedCleanly(a)));
 const may=candidates.filter(n=>!heldBack.has(who(n.account,n.pin)));
 return {candidates,may:may.length?may:candidates,untried:(n:N)=>!tried.has(who(n.account,n.pin)),waiting};
}
// Whether a node said in ready that it applies drafts (detail.drafts).
export const draftsOf=(detail:string|null|undefined):boolean=>{try{return JSON.parse(detail||'{}')?.drafts===true}catch{return false}};
// Whether a node said in ready that it renders context and scope itself (detail.context, 1.5.0).
export const contextOf=(detail:string|null|undefined):boolean=>{try{return JSON.parse(detail||'{}')?.context===true}catch{return false}};
export const contextWholeOf=(detail:string|null|undefined):boolean=>{try{return JSON.parse(detail||'{}')?.context_whole===true}catch{return false}};
// Whether a node said in ready that it takes work on a project as a whole (detail.project_work, 1.13.12).
export const projectWorkOf=(detail:string|null|undefined):boolean=>{try{return JSON.parse(detail||'{}')?.project_work===true}catch{return false}};
// The toolchains a node reported in ready (detail.tools), or null when it did not say.
export const toolsOf=(detail:string|null|undefined):Tools|null=>{try{const d=JSON.parse(detail||'{}');return d&&typeof d.tools==='object'&&d.tools&&!Array.isArray(d.tools)?d.tools as Tools:null}catch{return null}};
// The agents a node reported in ready (detail.agents_detail), or null when it did not say.
export const agentsOf=(detail:string|null|undefined):AgentDetail[]|null=>{try{const d=JSON.parse(detail||'{}');return d&&Array.isArray(d.agents_detail)?d.agents_detail as AgentDetail[]:null}catch{return null}};
// A model tier and effort as the hub keeps them (role, task columns): only known values count.
const runOf=(r:{model?:string|null,effort?:string|null}|null|undefined):RunNeeds=>({...isTier(r?.model)?{model:r!.model as Tier}:{},...isEffort(r?.effort)?{effort:r!.effort as Effort}:{}});
// requires as the hub keeps it: a JSON list, null for none.
const requiresJson=(v:readonly string[]|null|undefined)=>v&&v.length?JSON.stringify([...v]):null;
export const parseRequires=(v:string|null|undefined):string[]|null=>{if(!v)return null;try{const r=JSON.parse(v);return isRequires(r)?r:null}catch{return null}};
// The bytes of a task.assign frame.
export const frameBytes=(assign:TaskAssign)=>Buffer.byteLength(JSON.stringify({jsonrpc:'2.0',method:'task.assign',params:assign}));
const assignmentLimit=limits.frame-1024;
// A task and every subtask under it.
function subtree(db:Rdb,id:number):number[]{
 const out=[id];
 for(let level=[id];level.length;out.push(...level))level=db.find<{id:number}>('task',{parent:oneOf(level)},{order:'id',cols:['id']}).map(t=>t.id);
 return out;
}
// Whether an attempt did any work: a result, a journal entry or a checkpoint.
const worked=(a:{outcome:string|null,entries:number,checkpoint:number})=>a.outcome==='done'||a.entries>0||a.checkpoint>=0;
// The pending_* rows of an item (and role, when given): their repo is kept lowercase.
const pendingOf=(repo:string,number:number,role?:string)=>({repo:repo.toLowerCase(),number,...role==null?{}:{role}});
// The machine a node said it runs on (detail.machine), or null.
const machineOf=(detail:string)=>{try{return JSON.parse(detail)?.machine??null}catch{return null}};

const nothingNew=(name:string,project:string)=>`The role ${name} exists hub-wide and already says all of this. A project's role of that name holds only what ${project} adds to it: send just that.`;
export function coordinator(store:Store,origin?:string){
 const {db}=store;
 // Only admission changes during an upgrade. Existing attempts keep their ownership.
 let drainUntil:number|null=null;
 const admits=(t:Task)=>drainUntil===null||(t.parent!==null&&store.now()<drainUntil&&db.exists('attempt',{task:t.parent,outcome:null}));
 const task=(id:number)=>db.get<Task>('task',{id});
 // The head GitHub last said a pull request is at (item-events.ts), or null.
 const currentHead=(repo:string,number:number)=>db.get<{head:string|null}>('item',{repo:ci(repo),number,kind:'pr'},{cols:['head']})?.head??null;
 const attempt=(id:number,n:number)=>db.get<Attempt>('attempt',{task:id,n});
 // A pause starts a new generation, as does a confirmed recovery. Even attempts
 // assigned in the same millisecond before the pause can never affect the next one.
 const recoveryState=(pin:string)=>db.get<{generation:number,deadline:number|null}>('checkout_recovery',{pin})??{generation:0,deadline:null};
 function checkoutStatus(pin:string,{generation,deadline}=recoveryState(pin)){
  if(deadline===null)return {limit:Infinity};
  // The live attempt itself reserves the slot. Every way it can end (including
  // restart, cancellation and send failure) releases it without another write.
  const state=deadline>store.now()?'cooldown':db.exists('attempt',{node:pin,checkout_generation:generation,outcome:null})?'checking':'ready';
  return {limit:state==='ready'?1:0,checkout:{state,deadline}};
 }
 function checkoutFailed(a:Attempt,now:number){
  const pin=a.node,{generation,deadline}=recoveryState(pin);
  if(a.checkout_generation!==generation)return;
  if(deadline===null){
   const recent=db.find<{task:number}>('attempt',{node:pin,checkout_generation:generation,checkout_failed_at:gt(now-15*60_000)},{cols:['task']});
   const ids=new Set(recent.map(r=>r.task));
   if(ids.size<3||new Set([...ids].map(id=>task(id)!.repo.toLowerCase())).size<2)return;
  }
  db.upsert('checkout_recovery',{pin,generation:generation+1,deadline:now+120_000});
 }
 function checkedOut(emit:Emit,a:Attempt){
  const pin=a.node,{generation,deadline}=recoveryState(pin);
  if(a.outcome!==null||deadline===null||a.checkout_generation!==generation)return {duplicate:true};
  db.update('checkout_recovery',{pin},{generation:generation+1,deadline:null});
  emit('node.checked_out',pin,{task:a.task,attempt:a.n});
  return {duplicate:false};
 }
 // A role as a task in repo gets it: the hub-wide one with what the project's role of that name adds (role-adds.ts), whose
 // requires, model and effort win where set; or the project's alone. Without repo, only the hub-wide role.
 type RoleRow={name:string,project:string|null,prompt:string,version:number,updated_at:number,requires:string|null,model:string|null,effort:string|null};
 // A hub-wide role's project reads as null.
 const roleRow=(r:RoleRow|null):RoleRow|null=>r&&{...r,project:r.project||null};
 const roles=()=>db.memo('roles',['role'],()=>new Map(db.find<RoleRow>('role').map(r=>[`${r.name}\n${(r.project??'').toLowerCase()}`,r])));
 const role=(name:string,repo?:string|null):RoleRow|null=>{
  const own=roleRow((repo?roles().get(`${name}\n${repo.toLowerCase()}`):null)??null),base=roleRow(roles().get(`${name}\n`)??null);
  if(!own||!base)return own??base;
  return {...own,prompt:withAddition(base.prompt,own.prompt,own.project!),requires:own.requires??base.requires,model:own.model??base.model,effort:own.effort??base.effort};
 };
 // Every prompt the hub-wide role has had, the current one included.
 const versionsOf=(name:string):string[]=>{
  const now=roles().get(`${name}\n`);
  return [...new Set([...now?[now.prompt]:[],...db.find<{data:string}>('event',{subject:name,type:'role.defined'},{cols:['data']})
   .map(e=>JSON.parse(e.data) as {prompt?:string,project?:string}).filter(d=>!d.project&&typeof d.prompt==='string').map(d=>d.prompt!)])];
 };
 // What a project's role holds of prompt: all of it, or with a hub-wide role of that name only what it adds to that.
 const addsOf=(name:string,prompt:string)=>roles().has(`${name}\n`)?additions(prompt,versionsOf(name)):prompt;
 // Exactly the role of that scope ('' or null: hub-wide), without falling back.
 const roleIn=(name:string,project?:string|null)=>roleRow(db.get<RoleRow>('role',{name,project:project?ci(project):''}));
 // A project's name as the hub registered it, or null.
 const projectName=(repo:string)=>db.get<{full_name:string}>('projects',{full_name:ci(repo),active:1},{cols:['full_name']})?.full_name??null;

 // Who to credit: every account whose agent worked on the task, in the order they started.
 // Subtasks feed their parent, so whoever worked on one is credited on it as well.
 // Credit is per account: a handoff between agents of one owner adds none.
 const contributors=(id:number)=>{
  const out=new Map<number,{login:string,account:number}>();
  for(const a of db.find<Attempt&{login:string,account:number}>('attempt',{task:oneOf(subtree(db,id)),login:notNull,account:notNull},{order:[['assigned_at','asc'],['task','asc'],['n','asc']]}))
   if(worked(a)&&!out.has(a.account))out.set(a.account,{login:a.login,account:a.account});
  return [...out.values()];
 };
 // Who to credit for a draft's revisions from < n <= to (publish.ts): a draft's patch is cumulative, so its
 // first publication credits every writer of revisions 1..n, and a later commit only those of the revisions
 // it adds since the last publication. A revision credits the attempts of its task up to the one that wrote
 // it (later attempts did not write it), as contributors does, and the subtasks' attempts that started
 // before it was recorded. Only writers' results become revisions (drafts.revise): a reviewer is never
 // credited here. One per account, in the order of the revisions, then of their start, then by login.
 const draftContributors=(draft:number,from:number,to:number)=>{
  const out=new Map<number,{login:string,account:number}>();
  const rows:{rev:number,a:Attempt&{login:string,account:number}}[]=[];
  for(const r of db.find<{n:number,task:number,attempt:number,created_at:number}>('draft_revision',{draft,n:gt(from)},{cols:['n','task','attempt','created_at']})){
   if(r.n>to)continue;
   for(const a of db.find<Attempt&{login:string,account:number}>('attempt',{task:oneOf(subtree(db,r.task)),login:notNull,account:notNull}))
    if(worked(a)&&(a.task===r.task?a.n<=r.attempt:a.assigned_at<=r.created_at))rows.push({rev:r.n,a});
  }
  const cmp=(x:string|number,y:string|number)=>x<y?-1:x>y?1:0;
  rows.sort((x,y)=>cmp(x.rev,y.rev)||cmp(x.a.assigned_at,y.a.assigned_at)||cmp(x.a.login,y.a.login)||cmp(x.a.task,y.a.task)||cmp(x.a.n,y.a.n));
  for(const {a} of rows)if(!out.has(a.account))out.set(a.account,{login:a.login,account:a.account});
  return [...out.values()];
 };

 // What an abandoned task was, for the lead, whom its end wakes (lead/src/digest.ts): nothing goes on by itself.
 const of=(t:Task)=>({repo:t.repo,kind:t.kind,number:t.number,role:t.role});

 // incomplete: no attempt can finish the task from its saved work (#225), so it is not given out again by itself.
 // checkout: the node could not check the task out (TaskFail.stage, #380): below the cap, that node waits checkoutRetryMs
 // before it may be given the task again (retry_at, in the released event too), and nobody else does.
 function end(emit:Emit,t:Task,a:Attempt,outcome:Exclude<Attempt['outcome'],null>,reason:string|null,incomplete=false,checkout=false){
  const failures=t.failures+(outcome==='failed'?1:0);
  const now=store.now();
  const retry_at=outcome==='failed'&&checkout&&!incomplete&&failures<maxFailures?now+checkoutRetryMs:null;
  db.update('attempt',{task:a.task,n:a.n},{outcome,reason,ended_at:now,...checkout?{checkout_failed_at:now}:{},...retry_at!==null?{retry_at}:{}});
  if(checkout)checkoutFailed(a,now);
  if(outcome==='done')return;
  emit('task.released',String(t.id),{attempt:a.n,reason:outcome,...reason?{detail:reason.slice(0,500)}:{},...retry_at!==null?{stage:'checkout',retry_at}:{}},true);
  if(outcome==='cancelled')return;
  if(failures>=maxFailures||incomplete){
   db.update('task',{id:t.id},{state:'abandoned',failures,ended_at:store.now()});
   emit('task.abandoned',String(t.id),{failures,...incomplete?{reason:'incomplete'}:{},...of(t),...reason?{detail:reason.slice(0,500)}:{}},true);
   if(incomplete)hubNote(emit,roomOfTask(db,t.id),`Task ${t.id} ends without a result: its saved work lacks ${omittedText(inherited(t,a.n))}, which an earlier workspace had. `+
    `Nothing of it was published. Its patch and journal are kept (task_patch_read, task_get); reopening it keeps the omission. To go on, give the item again: a new task starts from its base, or its draft's latest revision. Put what is worth keeping of the patch in its instructions.`,t.id);
  }else db.update('task',{id:t.id},{state:'open',failures});
 }

 // The checks of the result that made this revision (task.checked), [] when its node ran none.
 function checksOf(draft:number,n:number):Checked[]{
  const rev=revisionAt(db,draft,n);if(!rev)return [];
  const e=eventsOf(db,{type:'task.checked',subject:String(rev.task)}).filter(e=>e.data?.attempt===rev.attempt).at(-1);
  return checkedOf(e?.data?.checks);
 }

 // Ends a live task: its running attempt is released as cancelled.
 function stop(emit:Emit,t:Task,state:'cancelled'|'superseded',reason:string){
  // Subtasks serve their parent: they end with it.
  for(const c of db.find<Task>('task',{parent:t.id,state:live},{order:'id'})){stop(emit,c,'cancelled',reason);emit('task.cancelled',String(c.id),{reason},true)}
  const a=db.get<Attempt>('attempt',{task:t.id,outcome:null});
  if(a)end(emit,t,a,'cancelled',reason);
  db.update('task',{id:t.id},{state,ended_at:store.now()});
  // A lead's claim of its review (review-claim.ts) ends with it.
  db.delete('review_claim',{task:t.id,completed_at:null});
 }

 // The agent CLI an attempt ran with, the first time its node names it.
 function agentOf(a:Attempt,agent?:string){
  if(agent&&!a.agent){db.update('attempt',{task:a.task,n:a.n,agent:null},{agent});a.agent=agent}
 }
 // The models an attempt ran on: cumulative like its usage, so each keeps the largest figure seen.
 function modelsOf(a:Attempt,m?:Record<string,number>):Record<string,number>|null{
  let old:Record<string,number>={};try{old=a.models?JSON.parse(a.models):{}}catch{}
  if(!m)return a.models?old:null;
  const out={...old};for(const [k,n] of Object.entries(m))out[k]=Math.max(out[k]??0,n);
  // Kept to 16 models, the most used.
  return Object.fromEntries(Object.entries(out).sort((x,y)=>y[1]-x[1]).slice(0,16));
 }
 function usageIn(emit:Emit,t:Task,a:Attempt,u:{input_tokens:number,output_tokens:number,cost_usd?:number,models?:Record<string,number>,tier?:Tier,effort?:Effort,effort_unsupported?:Effort}){
  const input=Math.max(a.input_tokens,u.input_tokens),output=Math.max(a.output_tokens,u.output_tokens),cost=Math.max(a.cost_usd,u.cost_usd??0);
  const models=modelsOf(a,u.models),json=models?JSON.stringify(models):null;
  // What it ran with: the node says it once it knows; the latest word stands (an effort applied and one
  // unsupported never both).
  // Only values this hub knows are kept (a newer node may name others; check lets them through so its usage counts).
  const ut=isTier(u.tier)?u.tier:undefined,ue=isEffort(u.effort)?u.effort:undefined,uu=isEffort(u.effort_unsupported)?u.effort_unsupported:undefined;
  const tier=ut??a.tier??null,applied=ue??(uu?null:a.effort??null),unsupported=uu??(ue?null:a.effort_unsupported??null);
  if(input===a.input_tokens&&output===a.output_tokens&&cost===a.cost_usd&&json===(a.models??null)&&tier===(a.tier??null)&&applied===(a.effort??null)&&unsupported===(a.effort_unsupported??null))return {changed:false};
  db.update('attempt',{task:t.id,n:a.n},{input_tokens:input,output_tokens:output,cost_usd:cost,models:json,tier,effort:applied,effort_unsupported:unsupported});
  a.models=json;a.tier=tier;a.effort=applied;a.effort_unsupported=unsupported;
  emit('task.usage',String(t.id),{attempt:a.n,input_tokens:input,output_tokens:output,cost_usd:cost,...a.agent?{agent:a.agent}:{},...models?{models,model:mainModel(models)}:{},
   ...tier?{tier}:{},...applied?{effort:applied}:{},...unsupported?{effort_unsupported:unsupported}:{}},true);
  // A subtree over its budget stops: its live tasks are cancelled.
  for(const b of overBudget(t.id)){
   const node=task(b)!;
   if(['open','assigned','waiting'].includes(node.state)){stop(emit,node,'cancelled','over budget');emit('task.cancelled',String(b),{reason:'over budget'},true)}
   else for(const c of db.find<Task>('task',{parent:b,state:live},{order:'id'})){stop(emit,c,'cancelled','over budget');emit('task.cancelled',String(c.id),{reason:'over budget'},true)}
  }
  return {changed:true};
 }

 const tokens=(id:number)=>db.find<{input_tokens:number,output_tokens:number}>('attempt',{task:oneOf(subtree(db,id))},{cols:['input_tokens','output_tokens']}).reduce((n,a)=>n+a.input_tokens+a.output_tokens,0);
 // Tasks with a budget, from this one up through its parents, whose subtree has used more than it.
 function overBudget(id:number):number[]{
  const out:number[]=[];
  for(let t=task(id);t;t=t.parent!==null?task(t.parent):null)
   if(t.budget_tokens!==null&&tokens(t.id)>t.budget_tokens)out.push(t.id);
  return out;
 }

 function owned(pin:string,p:{task:string,attempt:number}){
  const id=/^\d{1,15}$/.test(p.task)?Number(p.task):NaN;
  const t=Number.isSafeInteger(id)?task(id):null,a=t?attempt(t.id,p.attempt):null;
  if(!t||!a||a.node!==pin)throw new Refused('denied','Not your attempt');
  return {t,a};
 }

 // The item's title and text as attempt n of a task is sent them: those its readiness record was confirmed for. Without such
 // a record (the setting was off, or it is older than the copy in it), those the task opened with.
 function sentText(t:Task,n:number):ItemText{
  const of=attempt(t.id,n)?.readiness,r=of==null?null:db.get<Agreement>('readiness',{task:t.id,n:of});
  return r&&r.title!==null?{title:r.title,body:r.body}:{title:t.title,body:t.body};
 }
 // Prepare both packings from the same task and triage before listeners hear of the assignment.
 function prepareAssignment(id:number,n:number,token:string){
  const t=task(id)!,r=role(t.role,t.repo)!,said=sentText(t,n);
  const node=attempt(id,n)?.node,detail=node?db.get<{detail:string}>('node',{pin:node},{cols:['detail']})?.detail:null,context=contextOf(detail);
  const missing=inherited(t,n),{sections,plan}=sectionsOf(t,missing,context);
  const initial=packedFor(t,sections,context,r);
  // assignTo makes no attempt of such a task.
  if(!initial)throw Error(`What task ${id} must be told does not fit in an assignment`);

  // The model tier and effort it runs with at least, as they are now: a change reaches the next attempt.
  const assign:TaskAssign={task:String(id),attempt:n,role:{name:r.name,prompt:initial.prompt,kind:kindOf(t.role),...api.runNeeds(t,r)},...t.parent!==null?{parent:String(t.parent)}:{},room:roomOfTask(db,id),repo:currentName(db,t.repo),kind:t.kind,number:t.number,ref:t.ref,
   ...t.base?{base:t.base}:{},title:said.title,...said.body?{body:said.body}:{},journal:[],patch:t.patch,...origin?{mcp:{url:origin+'/mcp',token}}:{}};
  // A task on a draft: a writer starts from the revision in its patch; a review gets the revision to apply.
  if(t.parent===null&&t.draft!=null&&t.draft_rev!=null&&t.draft_rev>0){
   const rev=reviewsDraft(t)?revisionAt(db,t.draft,t.draft_rev):null;
   assign.draft={revision:t.draft_rev,...rev?{patch:rev.patch}:{}};
  }
  // Continuity: the agent CLI that wrote the revision a writer continues, which its node prefers.
  const last=continues(t);
  if(last?.agent&&isAgent(last.agent))assign.prefer_agent=last.agent;
  // Who did the round before of what this task does (participants.ts), when that ran on this node: it may still have the
  // session. A writer gets the reviews it is to answer. Both count in what the frame holds, unlike the rounds before.
  const did=partner(db,t),reviews=toAnswer(db,t);
  if(did&&did.node===node)assign.resume=String(did.task);
  if(reviews.length)assign.reviews=reviews;
  if(missing.length)assign.omitted=missing;
  // Referenced work and scope (item_give context and scope): fields for nodes that render them, text after the brief for
  // older ones: the scope a section like the others, the related work in the room they all leave.
  const ctx=parseContext(t.context),scope=scopeOf(t);
  let related='',included=ctx.length,notice=false;
  const text=(packed:Packed)=>{
   const rest=(...of:Section['name'][])=>packed.instructions.filter(s=>of.includes(s.name)).map(s=>s.text);
   return joined([...rest('incomplete','credit_sources','brief','agreed','scope','reported'),related,...rest('criteria','consolidation','migration')]);
  };
  if(context){if(ctx.length)assign.context=ctx;if(scope)assign.scope=scope}
  else if(ctx.length){
   // The reviews that asked for changes and still stand, first in a round's context: no notice of what is left out displaces them.
   ({text:related,included,notice}=fitContextDetails(ctx,null,Math.max(0,limits.instructions-Buffer.byteLength(text(initial))-2),standing(t,ctx)));
  }
  // Cut messages given whole where the context's budget has room, to a node that renders them (context.ts); never to the
  // focused internal reads, which are given no related work but their review target.
  const focused=focusedRead({parent:t.parent!==null,number:t.number,kind:kindOf(t.role),role:t.role}),cut=focused?0:ctx.filter(e=>messagePointer(e)).length;
  const whole=cut&&context&&contextWholeOf(detail)?wholeMessages(db,ctx).whole:[];
  if(whole.length)assign.context_whole=whole;
  // A review of a draft revision past an approved one: what changed since (revision-compare.ts), last, in what room the
  // sections and the related work left, never in place of any of them; context_fit is of the related work alone.
  // The same text goes with or without the criterion references below, which leave room for it first.
  const base=text(initial);
  const all=limits.instructions-Buffer.byteLength(base)-(base?2:0),others=t.parent===null&&t.kind==='issue'&&t.role!=='triage'?symptomsText(db,t.repo,t.number):'';
  const symptoms=Buffer.byteLength(others)<=all?others:'',room=Math.max(0,all-(symptoms?Buffer.byteLength(symptoms)+2:0));
  let left=room;
  // What people answered and what was decided in its room (decisions.ts): a task the hub opens by itself has nobody else to tell it.
  const settled=t.parent===null&&t.kind==='issue'?settledText(db,t.repo,t.number,left-2):'';
  if(settled)left-=Buffer.byteLength(settled)+2;
  // After a review that asked for changes, what it found and what was edited since instead (repeat-review.ts). A triage is
  // shown the project's other open issues, to find one with the same cause (same-cause.ts).
  const before=t.parent===null&&t.credit_selection==null&&kindOf(t.role)!=='writes'&&(t.kind==='pr'||reviewsDraft(t))?refusedBefore(db,t):null;
  const proof=t.parent===null&&reviewsDraft(t)?checkedText(checksOf(t.draft!,t.draft_rev!)):'',ran=Buffer.byteLength(proof)+2<=left?proof:'';
  if(ran)left-=Buffer.byteLength(ran)+2;
  const repeat=before?repeatText(db,t,before,left):'';
  const since:{text:string,unsaid:Comparison|null}|null=repeat?{text:repeat,unsaid:null}:t.role==='triage'&&t.parent===null&&t.kind==='issue'?{text:openIssuesText(db,t.repo,t.number,left),unsaid:null}
   :assign.draft&&reviewsDraft(t)&&comparedFor(t)?sinceApproved(t.draft!,t.draft_rev!,left):null;
  const more=joined([symptoms,settled,ran,since?.text??''].filter(Boolean)),withSince=(s:string)=>more?joined([s,more].filter(Boolean)):s;
  // The key is optional. Repack the criteria whole, keeping even the room already used by
  // reviews on older nodes and by the comparison. Never record refs for a key that didn't go out.
  // whole: of the cut messages, how many went whole and how many are unread but for their excerpt and pointer.
  const context_fit={selected:ctx.length,included,omitted:ctx.length-included,notice,...cut?{whole:{delivered:whole.length,unread:cut-whole.length}}:{}};
  let optional:{prompt:string,instructions:string,acceptance:AcceptancePin}|undefined;
  if(plan){
   const {tr,over}=plan,refs=acceptanceSnapshot(tr.id,tr.attempts,tr.output).map(c=>c.ref);
   const key=`Criterion references in bullet order (triage task ${tr.id}, attempt ${tr.attempts}):\n${refs.join('\n')}`+
    (assign.role.kind==='writes'?'\nFor partial work, put CLAIM lines first, before the report. Use consecutive plain lines of the form CLAIM: <reference> <covered|partial|remaining> "evidence". Copy a reference above, choose one disposition and give specific evidence as a JSON string. Keep the usual scope line at the end.':'');
   const migration=[...initial.instructions,...initial.moved].filter(s=>s.name==='migration');
   const keyed=sections.map(s=>s.name==='criteria'?{...s,text:joined([s.text,key])}:s);
   const fit=pack([...keyed,...migration],promptOf(t,r),(related?Buffer.byteLength(related)+2:0)+(more?Buffer.byteLength(more)+2:0));
   if(fit)optional={prompt:fit.prompt,instructions:withSince(text(fit)),acceptance:{task:tr.id,attempt:tr.attempts,refs,left_out:over}};
  }
  const instructions=withSince(base);
  if(instructions)assign.instructions=instructions;
  return {assign,optional,context_fit,unsaid:since?.unsaid??null};
 }
 // The comparison recorded for revision n of a draft, in at most room bytes; while none is recorded, that it is to come
 // (as a note), when an earlier revision was approved. text '' when there is none to tell or no room for it. A comparison
 // that does not fit whole is pointed to where there is room for that, and is unsaid: assignTo puts it in the thread.
 function sinceApproved(draft:number,n:number,room:number):{text:string,unsaid:Comparison|null}{
  const c=comparisonOf(db,draft,n),ok=c?null:approvedBefore(db,draft,n);
  const fits=(s:string)=>Buffer.byteLength(s)<=room?s:'';
  if(c){
   const whole=comparisonText(c);
   return Buffer.byteLength(whole)<=room?{text:whole,unsaid:null}:{text:fits(comparisonPointer(c)),unsaid:c};
  }
  return {text:ok?fits(`## Since the approved revision\n\nRevision ${ok.revision} of this draft was approved; the hub is still comparing revision ${n} with it, replayed onto its base. `+
   `If it finishes while you work, it is sent to you as a note in your task's thread, and draft_comparison returns it once it is recorded. Until then nothing is known of what changed since: review revision ${n} as a whole.`):'',unsaid:null};
 }
 function withJournal(id:number,{assign,optional}:ReturnType<typeof prepareAssignment>){
  // task.started listeners can add messages. Size the complete frame now, before giving up
  // any checkpoint or journal entries. Both choices carry the same other assignment fields.
  let journal=api.context(id);
  if(optional){
   const candidate={...assign,journal,role:{...assign.role,prompt:optional.prompt},instructions:optional.instructions||undefined};
   if(frameBytes(candidate)<=assignmentLimit)return {assign:withEarlier(id,candidate),acceptance:optional.acceptance};
  }
  assign.journal=journal;
  // One frame carries it: a review of a draft starts afresh without what an earlier attempt changed (a
  // review leaves no changes), then the oldest journal entries go. Still too large, assignTo ends the task.
  const frame=()=>frameBytes(assign);
  if(frame()>assignmentLimit&&assign.draft?.patch&&assign.patch)assign.patch='';
  if(frame()>assignmentLimit){
   let dropped=0;
   while(journal.length&&frame()>assignmentLimit){const cut=Math.max(1,Math.ceil(journal.length/10));journal=journal.slice(cut);dropped+=cut;assign.journal=[{type:'kinetic.truncated',dropped,protocol:PROTOCOL},...journal]}
  }
  return {assign:withEarlier(id,assign),acceptance:undefined};
 }
 const kg=graph(store);
 // A writer that continues a draft gets the rounds before it, in the room the rest leaves: they displace nothing.
 function withEarlier(id:number,assign:TaskAssign):TaskAssign{
  const t=task(id)!;
  if(t.parent!==null||t.kind!=='issue'||!t.draft_rev||reviewsDraft(t))return assign;
  const earlier=earlierRounds(db,kg.roundsBefore(id),assignmentLimit-frameBytes(assign));
  return earlier.length?{...assign,earlier}:assign;
 }
 // Where a task may run (task_placement; HUB.md, Internal tasks): only, the one node's pin or null; exclusive, alone on its node.
 function placementOf(id:number):{only:string|null,exclusive:boolean}{
  const p=db.get<{pin:string|null,exclusive:number}>('task_placement',{task:id});
  return {only:p?.pin||null,exclusive:p?.exclusive===1};
 }
 // The nodes running an attempt at an exclusive task: they take nothing else until it ends. Placement is looked up for
 // the live attempts only (live: those to look at, by default all), never for every exclusive task there ever was.
 function aloneNodes(live=db.find<{task:number,node:string}>('attempt',{outcome:null},{cols:['task','node']})):Set<string>{
  const ids=[...new Set(live.map(a=>a.task))];
  const alone=new Set(ids.length?db.find<{task:number}>('task_placement',{task:oneOf(ids),exclusive:1},{cols:['task']}).map(p=>p.task):[]);
  return new Set(live.filter(a=>alone.has(a.task)).map(a=>a.node));
 }
 // A node the pump keeps for a waiting exclusive task (task -> pin; pump): it runs other work, so it is given nothing
 // more until that work ends and the exclusive task starts there. Otherwise lower priority work would keep refilling a
 // busy node and the exclusive task would never find one idle. One node per task, kept from one pass to the next so it
 // only drains. In memory only: a restart ends every attempt anyway.
 let reserved=new Map<number,string>();
 // The nodes kept so now (pin -> task): only for a task still open, exclusive and, a writer, ready to start (readiness.ts).
 function drained():Map<string,number>{
  const out=new Map<string,number>();
  for(const [id,pin] of reserved){const t=task(id);if(t?.state==='open'&&placementOf(id).exclusive&&startable(db,t))out.set(pin,id)}
  return out;
 }
 // Whether placement lets this node take the task now, from the attempts as they stand: the last word before an attempt.
 function placedOn(id:number,pin:string):boolean{
  const {only,exclusive}=placementOf(id);
  if(only!==null&&only!==pin)return false;
  const live=db.find<{task:number,node:string}>('attempt',{node:pin,outcome:null},{cols:['task','node']});
  if(exclusive&&live.length)return false;
  if(aloneNodes(live).size)return false;
  const keeps=drained().get(pin);
  return keeps===undefined||keeps===id;
 }
 function assignTo(id:number,n:{pin:string,account:number|null,login:string|null}):TaskAssign|null{
  const made=store.write(emit=>{
   const fresh=task(id)!;
   // What it must be told does not fit (oversize): it stays open, with no attempt made of it. Nor while placement refuses it.
   if(fresh.state!=='open'||!placedOn(id,n.pin)||oversize(fresh,contextOf(nodeRow(n.pin)?.detail)))return null;
   // Nor of a writer whose readiness record is not for what it would start from now, whoever chose it and when.
   if(!startable(db,fresh))return null;
   const agreed=gated(db,fresh)?recordOf(db,id)!.n:null;
   const state=recoveryState(n.pin);
   if(!checkoutStatus(n.pin,state).limit)return null;
   const k=fresh.attempts+1,token='kta_'+randomBytes(24).toString('base64url');
   db.insert('attempt',{task:id,n:k,node:n.pin,checkout_generation:state.generation,account:n.account,login:n.login,assigned_at:store.now(),token:hashToken(token),...agreed!==null?{readiness:agreed}:{}});
   // A patch an older hub saved, or a draft's revision, may still have the gitlink of a nested repository: git would
   // apply it as an empty directory, and the next capture would miss it without a word.
   const cut=withoutGitlinks(fresh.patch);
   db.update('task',{id},{state:'assigned',attempts:k,...cut.paths.length?{patch:cut.patch,omitted:omittedJson({attempt:k,own:[],before:omittedPaths([...inherited(fresh,k),...cut.paths])})}:{}});
   const prepared=prepareAssignment(id,k,token);
   if(state.deadline!==null)prepared.assign.confirm_checkout=true;
   emit('task.assigned',String(id),{attempt:k,node:n.pin,account:n.account,context_fit:prepared.context_fit});
   // A comparison the instructions could not hold whole goes to the thread, privately, before the journal is read: once per task.
   // Both choices of withJournal carry the same comparison text, so the note stands whichever is sent.
   if(prepared.unsaid)noteComparison(emit,db,id,prepared.unsaid);
   // The public side of an assignment, for the board: whose agent took it, never which node.
   emit('task.started',String(id),{attempt:k,login:n.login},true);
   return {k,prepared};
  });
  if(!made)return null;
  const {assign,acceptance}=withJournal(id,made.prepared);
  if(acceptance)store.write(emit=>emit('task.acceptance',String(id),{attempt:made.k,acceptance}));
  // On the record, so a round that got nothing of those before it shows.
  if(assign.earlier)store.write(emit=>emit('task.earlier',String(id),{attempt:made.k,rounds:assign.earlier!.map(e=>({task:e.task,revision:e.revision,notes:e.notes.length,events:e.journal.length,left_out:e.left_out}))},false));
  if(frameBytes(assign)<=assignmentLimit)return assign;
  // Even without its journal it is more than one bus frame (a draft revision and the task's own work):
  // it can never be sent, so the task ends here with the reason rather than going round the queue.
  store.write(emit=>{
   const t=task(id)!,a=attempt(id,made.k)!;
   const reason=`The task cannot be sent to a node: with ${assign.draft?.patch?`draft revision ${assign.draft.revision} and `:''}its work it is ${frameBytes(assign)} bytes, more than one bus frame (${limits.frame})`;
   db.update('attempt',{task:id,n:a.n},{outcome:'failed',reason,ended_at:store.now()});
   emit('task.released',String(id),{attempt:a.n,reason:'failed',detail:reason},true);
   db.update('task',{id},{state:'abandoned',failures:t.failures+1,ended_at:store.now()});
   emit('task.abandoned',String(id),{failures:t.failures+1,reason:'too-large',...of(t),detail:reason},true);
   hubNote(emit,roomOfTask(db,id),reason+'.',id);
  });
  return null;
 }
 const nodeRow=(pin:string)=>db.get<{pin:string,account:number|null,login:string|null,agents:number,projects:string,online:number,detail:string}>('node',{pin,hold:0});
 // How many agents the online nodes offer, as a public event when it changes (node.* events are private).
 let capacity:{agents:number,nodes:number}|null=null;
 function capacityIn(emit:Emit){
  const online=db.find<{agents:number}>('node',{online:1},{cols:['agents']}),c={agents:online.reduce((n,x)=>n+x.agents,0),nodes:online.length};
  if(capacity&&capacity.agents===c.agents&&capacity.nodes===c.nodes)return;
  capacity=c;
  emit('hub.capacity','hub',c,true);
 }
 // A note from the hub in a task's room; in an item's room it carries the task it is about.
 const hubNote=(emit:Emit,room:string,text:string,task?:number)=>emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text,mentions:[],...task!==undefined&&itemOf(room)?{task}:{}},false);
 // The attempt that wrote a draft revision: its node and agent CLI, or null.
 const writerOf=(draft:number,n:number)=>{
  const r=revisionAt(db,draft,n);
  return r?db.get<{node:string,agent:string|null}>('attempt',{task:r.task,n:r.attempt},{cols:['node','agent']}):null;
 };
 // A writer that continues a draft from its latest revision: who wrote that revision (continuity).
 const continues=(t:Task)=>{
  if(t.parent!==null||t.kind!=='issue'||t.draft==null||!t.draft_rev||reviewsDraft(t))return null;
  const last=latestRevision(db,t.draft);
  return last&&last.n===t.draft_rev?writerOf(t.draft,last.n):null;
 };
 // The writers that wait for a readiness record (readiness.ts), each told once in its item's room. Those the queue would
 // not take for another reason are told when it would.
 function waiting(){
  const waits=unready(db);
  if(!waits.size)return waits;
  const paused=pausedRepos(db),given=givenOnly(db),tell=[...waits.values()].filter(t=>projectAdmits(t,paused,given));
  if(tell.length)store.write(emit=>{for(const t of tell)tellUnready(emit,store,t,t.readiness)});
  return waits;
 }
 // An edit of a writer at work that nobody said is agreed (api.agreed) is kept for its next attempt, which waits for a
 // readiness record of it: the agent is not told, by a push or in the room it reads (HUB.md, Readiness).
 let agreeing:{missed:Set<string>}|null=null;
 const withheld=(id:number)=>!agreeing&&gated(db,task(id)!)&&db.exists('attempt',{task:id,outcome:null});
 // Why a task exists (task.why): the lead's reason (item_give), or a rule's trigger. Shown in its room.
 function explainIn(emit:Emit,id:number,why:string,by?:By){
  db.update('task',{id},{why});
  emit('task.why',String(id),{why,...by?{by}:{}},false);
  if(!withheld(id))hubNote(emit,roomOfTask(db,id),`Why this task: ${why}`,id);
 }

 // A subtask's prompt is its role's, then what the agent that spawned it asked for: whole, or the task waits (oversize).
 const promptOf=(t:Task,r:RoleRow)=>t.prompt?`${r.prompt}\n\n${t.prompt}`:r.prompt;
 // For the lead, of a subtask that waits so: its prompt, and whether its parent's agent can still spawn it again.
 const subtaskOf=(t:Task):Subtask|undefined=>{
  if(!t.prompt||t.parent===null)return;
  const state=task(t.parent)?.state??'';
  return {prompt:t.prompt,parent:{task:t.parent,can:!['open','assigned','waiting'].includes(state)?'ended':db.count('task',{parent:t.parent})>=spawnLimits.children?'no-more-subtasks':'spawn'}};
 };
 // What an attempt at t must be told past its role's prompt and related work, in the order it reads it
 // (assignment-sections.ts). missing: what its saved work lacks. context: its node renders the scope itself.
 function sectionsOf(t:Task,missing:string[],context:boolean){
  let plan:{tr:NonNullable<ReturnType<typeof triageOf>>,over:number}|undefined;
  const out:Section[]=[];
  // Saved work that lacks something: said first, so nothing below hides it.
  if(missing.length)out.push({name:'incomplete',text:omittedNote(missing)});
  // A published draft with a credit selection not credited yet (draft_credit_sources): its reviews check coverage of
  // those sources, which draft_credit then credits.
  if(t.credit_selection!=null)out.push({name:'credit_sources',text:creditSourcesText(db,t.repo,eventsOf(db,{seq:t.credit_selection,type:'draft.credit_sources'})[0]!.data as CreditSources)});
  if(t.instructions)out.push({name:'brief',text:t.instructions});
  // What the lead or an operator agreed for the version it starts from.
  const agreed=gated(db,t)&&startable(db,t)?recordOf(db,t.id):null;
  if(agreed)out.push({name:'agreed',text:agreedText(agreed)});
  const scope=scopeOf(t);
  if(scope&&!context)out.push({name:'scope',text:renderContext([],scope)});
  // A writer whose revision, saying nothing of its scope, would be kept as the partial work reported before it (drafts.ts, #309):
  // the node's prompt tells it to leave the line out for a whole fix, so it is told here how to say one.
  const report=t.parent===null&&t.kind==='issue'&&t.draft!=null&&t.draft_rev!=null&&kindOf(t.role)==='writes'&&scope!=='partial'?partialReported(db,t.draft,t.draft_rev+1,grantOf(db,[t])):null;
  // Once the draft's pull request is open it says what it says (#310): the writer is not told it does not close the issue.
  if(report)out.push({name:'reported',text:`## The scope reported so far\n\n${report.lost?`The final message of revision ${report.revision} of this draft (task ${report.task}) is not kept any more, so it is taken as partial work`
   :report.granted?`Revision ${report.revision} of this draft (task ${report.task}) was made as partial work (its writer was given the scope \`partial\`)`
   :`Revision ${report.revision} of this draft (task ${report.task}) was reported as partial work (\`SCOPE: partial\`)`}, and that stands for your revision: one that says nothing of its scope ${draftById(db,t.draft!)?.pull_url?'is taken as part of the issue':'is published as part of the issue, and its pull request does not close it'}. If your revision resolves the whole issue, end your final message with a line \`SCOPE: fix\`; if it does not, write \`SCOPE: partial\` and say what remains.`});
  // Done is agreed before code: the issue's triage's acceptance criteria, for its writers and reviews.
  if(t.parent===null&&t.kind==='issue'&&t.role!=='triage'){
   const tr=triageOf(db,t.repo,t.number),accept=acceptanceSaid(tr?.output),over=acceptanceLeftOut(tr?.output);
   if(tr&&tr.attempts>0&&accept.length)plan={tr,over};
   if(tr&&accept.length)
    out.push({name:'criteria',text:`## Acceptance criteria (from triage, task ${tr.id})\n\n${accept.map(c=>`- ${c}`).join('\n')}\n\n${over?`${over} more ACCEPT line${over===1?'':'s'} of that triage ${over===1?'is':'are'} left out here: only the first ${maxAccept} are used.\n\n`:''}A writer works to these; a review checks the change against each and says which hold.`});
  }
  // A draft marked as a consolidation (draft_consolidate): the pull requests it replaces and their pinned heads, which
  // its writers carry and its reviews check.
  const marked=t.parent===null&&t.kind==='issue'&&t.draft!=null?draftById(db,t.draft):null,mark=marked?pinned(db,marked):null;
  if(mark)out.push({name:'consolidation',text:consolidationText(db,marked!.repo,mark)});
  return {sections:out,plan};
 }
 // How many entries of a task's related work, which come first, are reviews that asked for changes and still stand.
 const standing=(t:Task,ctx:ContextEntry[])=>{const other=ctx.findIndex(e=>!currentReview(t,e));return other<0?ctx.length:other};
 // Those sections, packed, with the migration notes of the draft's revisions (supersession.ts) at the largest size there is room
 // for, or without them: they never keep a task from its agent (oversize does not count them), nor, on a node that does not
 // render related work itself, the reviews a round is about; the rest of that work gives way only to notes that fit no other way.
 function packedFor(t:Task,sections:Section[],context:boolean,r:RoleRow):Packed|null{
  const prompt=promptOf(t,r),bare=pack(sections,prompt),writes=kindOf(t.role)==='writes';
  const d=t.parent===null&&t.kind==='issue'&&t.draft!=null&&t.draft_rev&&(writes||reviewsDraft(t))?draftById(db,t.draft):null;
  if(!bare||!d)return bare;
  const ctx=context?[]:parseContext(t.context),free=limits.instructions-Buffer.byteLength(joined(bare.instructions.map(s=>s.text)));
  const keeps=[ctx,ctx.slice(0,standing(t,ctx))].map(of=>of.length?Math.max(0,Math.min(free,Buffer.byteLength(renderContext(of,null))+2)):0);
  for(const text of migrationTexts(db,d,t.draft_rev!,writes))for(const keep of keeps){
   const p=pack([...sections,{name:'migration',text}],prompt,keep);
   if(p)return p;
  }
  return bare;
 }
 // Why the next attempt at an open task cannot be told all it must be on a node that renders the scope itself (context)
 // or one that does not; null: it can. The same sections as its assignment then has: assignTo saves what its patch lacks.
 function oversize(t:Task,context:boolean):Oversize|null{
  const r=role(t.role,t.repo);
  if(!r)return null;
  const k=t.attempts+1,cut=withoutGitlinks(t.patch).paths,had=inherited(t,k);
  const {sections}=sectionsOf(t,cut.length?omittedPaths([...had,...cut]):had,context),prompt=promptOf(t,r);
  return pack(sections,prompt)?null:oversizeOf(sections,prompt,subtaskOf(t));
 }
 // Whether a context entry is a review that asked for changes on just what this task starts from: the draft's revision, on
 // the issue or on the pull request it is published as, or the pull request's head. Any other verdict is evidence.
 function currentReview(t:Task,e:ContextEntry):boolean{
  const x=e.kind==='task'?task(Number(e.ref.slice(5))):null;
  if(!x||x.verdict!=='changes'||x.stale_at!==null||x.parent!==null||x.credit_selection!=null||x.repo.toLowerCase()!==t.repo.toLowerCase())return false;
  if(t.kind==='pr')return x.kind==='pr'&&x.number===t.number&&x.ref===t.ref;
  if(t.draft==null)return false;
  if(x.kind==='issue')return reviewsDraft(x)&&x.draft===t.draft&&x.draft_rev===t.draft_rev;
  const d=draftById(db,t.draft);
  return !!d&&d.published_rev===t.draft_rev&&x.ref===d.pushed_sha&&!!d.pull_url?.endsWith(`/pull/${x.number}`);
 }
 const requiresArg=(v:unknown)=>{if(!isRequires(v))throw new Refused('invalid',`requires is a list of at most 8 of ${Object.keys(REQ).join(', ')}, or pkg:NAME (a Debian package)`);return v};
 // Check after mapping published writers to their issue, in the write that opens or reopens the task.
 // The live writer of another role on the issue that one of this role would compete with, or null.
 function otherWriter(t:{repo:string,number:number,kind:string,role:string}):number|null{
  if(t.kind!=='issue'||kindOf(t.role)!=='writes')return null;
  return db.find<{id:number,role:string}>('task',{repo:ci(t.repo),number:t.number,state:live,parent:null,role:ne(t.role)},{order:'id',cols:['id','role']})
   .find(other=>kindOf(other.role)==='writes')?.id??null;
 }
 function checkWriter(t:{repo:string,number:number,kind:string,role:string}){
  if(otherWriter(t)!==null)throw new Refused('invalid',`${t.repo}#${t.number} already has a live writer`);
 }
 // A node bound to one interrupted review (HUB.md, A node for one interrupted review; #413): what the first ready of its key
 // that said recover named, kept in recovery_node. It is given that task and nothing else, by the normal path (assignTo:
 // the journal, checkpoint and revision of the earlier attempts, the same audience), and only while every check below
 // holds. Otherwise it waits, and the task stays the queue's.
 // The accounts of every attempt that worked on a revision of the draft up to n (as draftContributors counts them), and
 // whether one of them had none: a writer whose account is unknown.
 function draftWriters(draft:number,n:number):{accounts:Set<number>,unknown:boolean}{
  const accounts=new Set<number>();let unknown=false;
  for(const r of db.find<{n:number,task:number,attempt:number,created_at:number}>('draft_revision',{draft},{cols:['n','task','attempt','created_at']})){
   if(r.n>n)continue;
   for(const a of db.find<Attempt>('attempt',{task:oneOf(subtree(db,r.task))}))
    if(worked(a)&&(a.task===r.task?a.n<=r.attempt:a.assigned_at<=r.created_at)){if(a.account===null)unknown=true;else accounts.add(a.account)}
  }
  return {accounts,unknown};
 }
 type Bound={pin:string,task:number,role:string,base:string,revision:number,digest:string,at:number};
 type BoundNode=Parameters<typeof takes>[0]&{pin:string};
 // Why a bound node may not take its review now, or null when it may. Fail closed: an unknown identity, a task that is not
 // that review any more, or a revision, base or digest that differs, refuses it.
 function recoveryRefusal(n:BoundNode,b:Bound):string|null{
  const t=task(b.task);
  if(!t)return `task ${b.task} does not exist`;
  if(n.account===null)return 'the node was not paired with a GitHub account, so who runs it cannot be verified';
  if(t.state!=='open')return `task ${t.id} is ${t.state}`;
  if(!reviewsDraft(t))return `task ${t.id} is not a review of a draft revision`;
  if(t.role!==b.role)return `task ${t.id} is ${t.role}, not ${b.role}`;
  if(t.ref!==b.base)return `task ${t.id} starts from ${t.ref}, not ${b.base}`;
  if(t.draft_rev!==b.revision)return `task ${t.id} reviews revision ${t.draft_rev}, not ${b.revision}`;
  const last=latestRevision(db,t.draft!),rev=revisionAt(db,t.draft!,b.revision);
  if(!last||!rev||last.n!==b.revision)return `revision ${b.revision} is not the draft's current revision${last?` (${last.n})`:''}`;
  if(rev.compacted||sha(rev.patch)!==b.digest)return `the patch of revision ${b.revision} does not have digest ${b.digest}`;
  if(!db.exists('attempt',{task:t.id,outcome:'lost'}))return `task ${t.id} was not interrupted: none of its attempts was lost`;
  // It, or another node of its account, gave the review up (handed it back, failed it or passed it on): that is final, and
  // the queue's normal recovery has it. Only a lost connection, or a hub restart, lets it continue.
  if(db.exists('attempt',{task:t.id,node:n.pin,outcome:oneOf(['yield','failed','handoff'])}))return `the node gave task ${t.id} up, which is final: the queue resumes it`;
  if(db.exists('attempt',{task:t.id,account:n.account,outcome:oneOf(['yield','failed','handoff'])}))return `another node of its account gave task ${t.id} up, which is final: the queue resumes it`;
  const w=draftWriters(t.draft!,b.revision);
  if(w.unknown)return `a writer of the draft has no GitHub account, so the node cannot be shown to be another`;
  if(w.accounts.has(n.account))return `the node's account wrote the draft`;
  if(!admits(t)||isPaused(db,t.repo)&&t.parent===null||db.exists('review_claim',{task:t.id}))return `task ${t.id} is not given to nodes now`;
  const r=role(t.role,t.repo);
  if(!r)return `role ${t.role} is not defined`;
  if(!takes(n,{...t,needs:api.needs(t),run:api.runNeeds(t,r),reviews:true,fits:api.fits(t),only:placementOf(t.id).only}))return `the node does not meet task ${t.id}'s project, author, toolchains, model or size`;
  return null;
 }
 // A paused project's queued tasks wait until it is on again; subtasks serve live work, which finishes.
 // So do those the hub queued by itself in a project that works only on what is given (settings.ts).
 const projectAdmits=(t:Task,paused:Set<string>,given:Set<string>)=>t.parent!==null||!paused.has(t.repo.toLowerCase())&&!waitsToBeGiven(t,given);
 function queueRole(t:Task){
  // A review claimed by the lead is never given to a node.
  if(!admits(t)||db.exists('review_claim',{task:t.id}))return null;
  return role(t.role,t.repo);
 }
 function dispatchNodes(){
  const busy=new Map<string,number>();
  for(const a of db.find<{node:string}>('attempt',{outcome:null},{cols:['node']}))busy.set(a.node,(busy.get(a.node)??0)+1);
  // A node running an exclusive task has no free slot, whatever its agents. One kept for a waiting exclusive task
  // (reserved) keeps its free slots for that task alone (kept; available).
  const alone=aloneNodes(),held=drained();
  const all=db.find<{pin:string,account:number|null,login:string|null,agents:number,projects:string,seen_at:number,detail:string}>('node',{online:1,agents:gt(0),hold:0})
   .map(n=>({...n,limit:alone.has(n.pin)?busy.get(n.pin)??0:Math.min(n.agents,(busy.get(n.pin)??0)+checkoutStatus(n.pin).limit),running:busy.get(n.pin)??0,chosen:JSON.parse(n.projects) as 'all'|string[],tools:toolsOf(n.detail),ready_agents:agentsOf(n.detail),drafts:draftsOf(n.detail),context:contextOf(n.detail),project_work:projectWorkOf(n.detail),kept:held.get(n.pin)}));
  api.claimSent(all);
  return all;
 }
 function available(nodes:ReturnType<typeof dispatchNodes>,job:Task&Parameters<typeof takes>[1]&{exclusive?:boolean},prior:Prior[]){
  // An account whose attempt failed or was handed back waits while someone else is eligible, even a busy one; one
  // that only stopped waits for nobody busy. Review independence (HUB.md, Independence and evidence): a review of a
  // draft revision is not run on the node that wrote it while any other eligible node is online, even a busy one.
  const {may,untried}=eligibility(nodes,job,api.reviewWriter(job),prior);
  // Free: a slot open, and for a task that needs a model tier or effort, an agent that runs it with room under
  // a limit of its own (ready agents_detail max); otherwise the node would hand it straight back.
  // An exclusive task: only a node running nothing of Kinetic's (placement).
  // A node kept for an exclusive task that waits: that task only.
  const free=may.filter(n=>n.running<n.limit&&(n.kept===undefined||n.kept===job.id)&&(!job.exclusive||n.running===0)&&runsNeedsNow(n.ready_agents,job.run)),fresh=free.filter(untried);
  return fresh.length?fresh:free;
 }
 // An exclusive task no idle node takes (pump): the one node kept for it (reserved), among those that would take it but
 // for the work they run. One, so the others go on working; the one kept before while it still qualifies, so it only
 // drains; else the least busy, then the one waiting longest. Nothing is bypassed: held nodes are not among them, nor
 // those that wait to retry it, whose account waits for another, or that lack what it requires.
 function keep(nodes:ReturnType<typeof dispatchNodes>,job:Task&Parameters<typeof takes>[1],prior:Prior[]){
  const {may,untried}=eligibility(nodes,job,api.reviewWriter(job),prior);
  const busy=may.filter(n=>n.running>0&&(n.kept===undefined||n.kept===job.id)),fresh=busy.filter(untried),pool=fresh.length?fresh:busy;
  pool.sort((a,b)=>a.running/a.agents-b.running/b.agents||a.seen_at-b.seen_at);
  return pool.find(n=>n.kept===job.id)??pool[0]??null;
 }

 const api={
  checkoutStatus,task,attempt,role,roleIn,contributors,draftContributors,placementOf,
  // The nodes running an exclusive task, and those kept for one that waits (pin -> task): neither is free for other work.
  aloneNodes:()=>aloneNodes(),drained,
  // The review a node is bound to (recovery_node), or null; and every bound node's key.
  recovery:(pin:string)=>db.get<Bound>('recovery_node',{pin})??null,
  boundPins:()=>new Set(db.find<{pin:string}>('recovery_node',{},{cols:['pin']}).map(r=>r.pin)),
  recoveryRefusal,
  drain(until:number|null){drainUntil=until},
  // A rule skips a writer this would refuse (rules.ts), rather than lose the rest of its write.
  otherWriter:(o:{repo:string,number:number,kind:string,role:string})=>{const on=publishedWriter(db,o);return otherWriter(on?{...on,role:o.role}:o)},
  // The node whose attempt wrote the draft revision a review task reviews, or null (not a draft review).
  reviewWriter:(t:Task):string|null=>reviewsDraft(t)?writerOf(t.draft!,t.draft_rev!)?.node??null:null,
  // The attempts at these tasks that failed or were handed back, by task (eligibility).
  // A checkout failure's retry_at only while it is ahead of the hub's clock (#380).
  prior(tasks:readonly Task[]):Map<number,Prior[]>{
   const out=new Map<number,Prior[]>(),now=store.now();
   if(tasks.length)for(const a of db.find<Prior>('attempt',{task:oneOf(tasks.map(t=>t.id)),outcome:oneOf(['failed','yield','handoff'])},{cols:['task','account','node','outcome','reason','retry_at']}))
    out.set(a.task,[...out.get(a.task)??[],{...a,retry_at:a.retry_at!=null&&a.retry_at>now?a.retry_at:null}]);
   return out;
  },
  // The hub pumps at the earliest future task retry or node cooldown, even if the queue drained.
  nextRetry(since=store.now()):number|null{
   const open=db.find<{id:number}>('task',{state:'open'},{cols:['id']}).map(t=>t.id);
   const due=db.find<{deadline:number}>('checkout_recovery',{deadline:gt(since)}).map(r=>r.deadline);
   if(open.length)due.push(...db.find<{retry_at:number}>('attempt',{task:oneOf(open),retry_at:gt(since)},{cols:['retry_at']}).map(r=>r.retry_at));
   return due.length?Math.min(...due):null;
  },
  oversize,
  // oversize for takes, worked out once per kind of node, and only when asked.
  fits(t:Task):(context:boolean)=>boolean{
   const known=new Map<boolean,boolean>();
   return context=>{if(!known.has(context))known.set(context,!oversize(t,context));return known.get(context)!};
  },
  // What a task needs on a node: its own requires, else its role's, else nothing.
  needs(t:{requires:string|null,role:string,repo:string}):string[]{return parseRequires(t.requires)??parseRequires(role(t.role,t.repo)?.requires)??[]},
  // The model tier and effort a task runs with at least: its role's, raised by its own (a subtask's) where
  // that asks for more. A subtask never weakens its role: a cheaper run is a cheaper role.
  runNeeds(t:{model?:string|null,effort?:string|null,role:string,repo:string},r=role(t.role,t.repo)):RunNeeds{
   const own=runOf(t),its=runOf(r);
   const model=own.model&&its.model?(tierRank(own.model)>=tierRank(its.model)?own.model:its.model):own.model??its.model;
   const effort=own.effort&&its.effort?(effortRank(own.effort)>=effortRank(its.effort)?own.effort:its.effort):own.effort??its.effort;
   return {...model?{model}:{},...effort?{effort}:{}};
  },
  // Every role, hub-wide first, then each project's; or those a project's tasks may use.
  roles:(repo?:string)=>db.find<RoleRow>('role',{},{order:[['name','asc'],['project','asc']]}).filter(r=>repo==null||r.project===''||r.project!.toLowerCase()===repo.toLowerCase()).map(r=>roleRow(r)!),
  // by: who changed it (a person on the board, or a token), kept in the event for the role's history.
  // project: the repository the role belongs to; omitted, the role is the hub's.
  // requires: what its tasks need on a node by default; undefined keeps what it had, [] clears it.
  // run: the model tier and effort its tasks run with at least; a field undefined keeps it, null clears it.
  defineRole(name:string,prompt:string,by?:{login:string}|{token:string,scope:string},project?:string|null,requires?:string[],run:{model?:Tier|null,effort?:Effort|null}={}){
   if(requires!==undefined)requiresArg(requires);
   if(run.model!=null&&!isTier(run.model))throw new Refused('invalid','model is a tier: fast, standard or strong');
   if(run.effort!=null&&!isEffort(run.effort))throw new Refused('invalid','effort is low, medium, high, xhigh or max');
   if(!isRoleName(name))throw new Refused('invalid','Role names are lowercase letters, digits and dashes, starting with a letter, at most 32');
   const base=project?roles().get(`${name}\n`):undefined,sets=requires!==undefined||run.model!==undefined||run.effort!==undefined;
   if((!prompt.trim()&&!(base&&sets))||Buffer.byteLength(prompt)>limits.prompt)throw new Refused('invalid',`A prompt is 1 to ${limits.prompt} bytes`);
   let scope='';
   if(project){
    if(!isRepo(project))throw new Refused('invalid','project is a repository, OWNER/NAME');
    const known=projectName(project);
    if(!known)throw new Refused('invalid',`${project} is not a project on this hub`);
    scope=known;
   }
   return store.write(emit=>{
    const had=roleIn(name,scope),version=(had?.version??0)+1;
    if(base){
     // Only what the project adds is kept. Nothing new with a setting: the setting, and the addition stays as it was.
     prompt=addsOf(name,prompt);
     if(!prompt){if(!sets)throw new Refused('invalid',nothingNew(name,scope));prompt=had?.prompt??''}
     const whole=Buffer.byteLength(withAddition(base.prompt,prompt,scope));
     if(whole>limits.prompt)throw new Refused('invalid',`With the hub-wide role ${name} this makes a prompt of ${whole} bytes, and one is at most ${limits.prompt}`);
    }
    const req=requires!==undefined?requiresJson(requires):had?.requires??null;
    const model=run.model!==undefined?run.model:had?.model??null,effort=run.effort!==undefined?run.effort:had?.effort??null;
    db.upsert('role',{name,project:scope,prompt,version,updated_at:store.now(),requires:req,model,effort});
    emit('role.defined',name,{prompt,version,...scope?{project:scope}:{},...req?{requires:JSON.parse(req)}:{},...model?{model}:{},...effort?{effort}:{},...by?{by}:{}});
    return version;
   });
  },
  // Whether a project's role of that name adds to a hub-wide one.
  addsTo:(name:string)=>roles().has(`${name}\n`),
  // What a proposed role would hold (defineRole keeps the same); refused when that is nothing.
  roleAdds(name:string,prompt:string,project:string|null|undefined,sets:boolean):string{
   if(!project)return prompt;
   const adds=addsOf(name,prompt);
   if(!adds&&!sets)throw new Refused('invalid',nothingNew(name,project));
   return adds;
  },
  // The role a new one would be a copy of, among those its tasks could be given instead, or null.
  copiedRole(name:string,prompt:string,project:string|null|undefined):string|null{
   if(roleIn(name,project))return null;
   for(const r of roles().values())if(r.name!==name&&(!r.project||r.project.toLowerCase()===project?.toLowerCase())
    &&(r.project?[r.prompt]:versionsOf(r.name)).some(v=>isCopy(prompt,v)))return r.name;
   return null;
  },
  // Project roles from when they replaced the hub-wide one: a copy keeps only what it adds (the hub's start).
  rolesToAdditions(by:{token:string,scope:string}):{name:string,project:string,version:number|null}[]{
   const out:{name:string,project:string,version:number|null}[]=[];
   for(const r of db.find<RoleRow>('role',{project:ne('')})){
    const adds=addsOf(r.name,r.prompt);
    if(adds===r.prompt)continue;
    out.push(store.write(emit=>{
     const {name}=r,project=r.project!,version=r.version+1;
     if(!adds&&!r.requires&&!r.model&&!r.effort){
      db.delete('role',{name,project});
      emit('role.removed',name,{project,by});
      return {name,project,version:null};
     }
     db.update('role',{name,project},{prompt:adds,version,updated_at:store.now()});
     emit('role.defined',name,{prompt:adds,version,project,...r.requires?{requires:JSON.parse(r.requires)}:{},...r.model?{model:r.model}:{},...r.effort?{effort:r.effort}:{},by});
     return {name,project,version};
    }));
   }
   return out;
  },
  removeRole(name:string,by?:{login:string}|{token:string,scope:string},project?:string|null){
   return store.write(emit=>{
    const r=roleIn(name,project??'');
    if(!r)return false;
    const scope=r.project??'';
    // Live tasks that would be left without it. A project's addition leaves them the hub-wide role.
    const using=scope?!roles().has(`${name}\n`)&&db.exists('task',{role:name,repo:ci(scope),state:live}):db.exists('task',{role:name,state:live});
    if(using)throw new Refused('invalid',`Role ${name}${scope?` of ${scope}`:''} has open tasks; cancel them first`);
    db.delete('role',{name,project:scope});
    emit('role.removed',name,{...scope?{project:scope}:{},...by?{by}:{}});
    return true;
   });
  },
  // Pull requests Kinetic opened for its tasks: the tasks whose pull_url is repo's pull request number.
  currentHead,
  tasksForPull:(repo:string,number:number)=>db.find<Task>('task',{repo:ci(repo),parent:null,...pullWhere(db,repo,number)},{order:'id'}),

  // Opens a task, or returns the live one for the same item, role and ref. A
  // pull request's live task at another head is superseded by the new one.
  open(o:Opening):{id:number,created:boolean}{
   if(!isRepo(o.repo)||!Number.isSafeInteger(o.number)||o.number<0||!o.ref||o.ref.length>256||(o.base!=null&&o.base.length>256))throw new Refused('invalid','Invalid task');
   // Number 0: the project as a whole, which only a reading role works on; a change belongs to an issue.
   if(o.number===0&&(o.kind!=='issue'||kindOf(o.role)==='writes'))throw new Refused('invalid','Work on a project as a whole is for a role that reads');
   // A paused project takes in no new work (HUB.md, Projects on and off); intake checks first, this is the last word.
   if(isPaused(db,o.repo))throw new Refused('invalid',pausedText(o.repo));
   return store.write(emit=>{
    // A writer on a draft's pull request continues the draft on its issue (drafts.ts).
    const onIssue=publishedWriter(db,o);
    if(onIssue)o={...onIssue,role:o.role,...o.refresh?{refresh:o.refresh}:{}};
    // An issue with a draft (drafts.ts): a writer continues it from its latest revision, on its base
    // commit; any other role reviews that revision, so a live one for an older revision is superseded.
    const from=startFrom(db,o);
    checkWriter(o);
    const draft=from&&!from.writer?draftById(db,from.draft):null;
    const selection=draft&&from?coverageFor(db,draft,from.rev):null;
    if(from)o={...o,ref:from.ref};
    // On a project as a whole (number 0) several of a role go side by side: each is another part of it (audit.ts).
    const old=o.number===0?undefined:db.get<Task>('task',{repo:ci(o.repo),number:o.number,role:o.role,state:live,parent:null});
    // A writer at work on this revision is the one writer, also one that started on the newer base the draft moves to.
    // A scope given with it (item_give), also the one it has, is its own from then on, not one it carries (grantTo). One
    // that is superseded below was not given it: the new one is.
    const goesOn=(t:Task)=>{
     // Queued by the hub where only what is given is worked on, and now given: it no longer waits.
     if(people(o.origin)&&waitsToBeGiven(t,givenOnly(db))){db.update('task',{id:t.id},{origin:o.origin!});emit('task.given',String(t.id),{origin:o.origin},false)}
     if(o.scope)emit('task.scope_given',String(t.id),{scope:o.scope},false);return {id:t.id,created:false}};
    if(old&&from?.writer&&old.draft===from.draft&&old.draft_rev===from.rev)return goesOn(old);
    if(old&&(old.credit_selection??null)===selection&&old.ref===o.ref&&(!from||from.writer||(old.draft===from.draft&&old.draft_rev===from.rev)))return goesOn(old);
    // Heads only move forward (item-events.ts, keep): an opening for a head the pull request has moved
    // past never supersedes the live work, and opens nothing.
    const head=o.kind==='pr'?currentHead(o.repo,o.number):null;
    if(head&&head!==o.ref){
     if(old)return {id:old.id,created:false};
     throw new Refused('stale',`${o.repo}#${o.number} is at ${head.slice(0,12)} now, not ${o.ref.slice(0,12)}`);
    }
    // Instructions the lead gave with the item (item_give), or those the superseded task had; a draft round's writer
    // gets its own sections before the carried brief. Never cut: refused whole, nothing opens.
    const pend={repo:o.repo.toLowerCase(),number:o.number,role:o.role};
    // A writer on the issue's draft carries the draft's brief (draftBrief) unless the lead gave instructions with the
    // item: given, they replace it (blank clears it); left out, the brief is kept.
    const asked=o.brief?null:db.get<{instructions:string}>('pending_instructions',pend);
    const kept=o.brief??(!asked&&from?.writer?draftBrief(db,from.draft):null);
    const carried=kept?kept.text:asked?.instructions??(old?briefOf(old):null);
    const source=kept?kept.from:asked?null:old?.id;
    const {rounds:own,instructions:text}=writerInstructions(carried,source,o.round,o.ruleInstructions);
    // A refresh given by hand (startFrom) opens with its round after what the writer is given, as item_give appended it.
    const added=o.round===undefined?from?.round?.trim()||null:null;
    const rounds=added?[...own,added]:own;
    const instructions=[text,added].filter(Boolean).join('\n\n')||null;
    const briefed=!!kept||rounds.length>0||!!asked&&!!from?.writer;
    if(instructions&&Buffer.byteLength(instructions)>limits.instructions)throw new Refused('invalid',`Instructions are at most ${limits.instructions} bytes; these would be ${Buffer.byteLength(instructions)}`);
    // An issue's writer replaced where no draft is open (its base moved on before the first revision, or its draft closed):
    // with its brief, the new one keeps the evidence and the scope (keptOf), each unless given again.
    const replaced=old&&!from&&o.kind==='issue'&&kindOf(o.role)==='writes'?old:null;
    const left=replaced?keptOf(db,replaced):{};
    const keptContext=o.context===undefined?left.context:undefined,keptScope=o.scope===undefined?left.scope:undefined;
    // A writer on a draft carries the scope last given to its writers, unless given another; its evidence is the round's (pipeline.ts).
    const carriedScope=keptScope??(from?.writer&&o.scope===undefined?draftScope(db,from.draft):null);
    const context=o.context??keptContext,scope=o.scope??carriedScope?.scope;
    if(old)stop(emit,old,'superseded','superseded');
    const {title,body}=fitText(o.repo,o.number,o.title,o.body);
    const {id}=db.insert('task',{repo:o.repo,kind:o.kind,number:o.number,ref:o.ref,base:o.base??null,target:o.target??null,role:o.role,title,body,author_id:o.authorId??null,state:'open',
     created_at:store.now(),origin:o.origin??'rule',context:context?.length?JSON.stringify(context):null,scope_given:scope??null});
    if(from)db.update('task',{id},{credit_selection:selection,draft:from.draft,draft_rev:from.rev,patch:from.writer?from.patch:''});
    if(from?.marked)emit('draft.refresh_paths',String(id),{marked:from.marked},false);
    if(from?.refresh)db.update('draft',{id:from.draft},{refresh_task:id});
    emit('task.opened',String(id),{repo:o.repo,kind:o.kind,number:o.number,ref:o.ref,...o.base?{base:o.base}:{},role:o.role,title,origin:o.origin??'rule',...from?{draft:from.draft,revision:from.rev}:{}},true);
    // selected: the lead or a person chose this context, also when it is [] (draftEvidence). Said of every writer they give on a draft.
    // from: the replaced writer whose selection or scope it keeps. scope_from: the writer the scope it carries was given to.
    const selected=!!keptContext||people(o.origin)&&o.context!==undefined;
    if(context?.length||scope||selected||from?.writer&&people(o.origin))emit('task.context',String(id),{context:context??[],...scope?{scope}:{},selected,...keptContext||keptScope?{from:String(replaced!.id)}:{},...carriedScope?{scope_from:String(carriedScope.source)}:{}},false);
    if(old)emit('task.superseded',String(old.id),{by:String(id)},true);
    ensureRoom(emit,store,{id,repo:o.repo,number:o.number,parent:null});
    // Why it was given (item_give from the lead), kept until the webhook opened it.
    const why=db.get<{why:string}>('pending_why',pend)?.why;
    if(why){db.delete('pending_why',pend);explainIn(emit,id,why)}
    // A priority the lead asked for when it gave the item (item_give), or the one the superseded task had.
    const pending=db.get<{priority:number}>('pending_priority',pend);
    const priority=pending?.priority??(old&&old.priority!==0?old.priority:null);
    if(pending)db.delete('pending_priority',pend);
    if(priority!==null){
     db.update('task',{id},{priority});
     emit('task.prioritized',String(id),{priority},true);
    }
    // Requirements the lead gave with the item (item_give), or those the superseded task had.
    const req=db.get<{requires:string}>('pending_requires',pend);
    // Work about macOS goes to a node on macOS while one is online; without one it goes on elsewhere.
    const mac=!req&&!old?.requires&&aboutMacos(title)&&db.find<{detail:string}>('node',{online:1},{cols:['detail']}).some(n=>onMacos(toolsOf(n.detail)))
     ?requiresJson([...(api.needs({requires:null,role:o.role,repo:o.repo})).filter(x=>x!=='macos'),'macos'].slice(-8)):null;
    const requires=req?.requires??old?.requires??mac;
    if(req)db.delete('pending_requires',pend);
    if(requires){
     db.update('task',{id},{requires});
     emit('task.required',String(id),{requires:JSON.parse(requires)},true);
    }
    if(asked)db.delete('pending_instructions',pend);
    if(briefed)db.update('task',{id},{brief:briefJson(carried),...rounds.length?{rounds:JSON.stringify(rounds)}:{}});
    if(instructions){
     db.update('task',{id},{instructions});
     emit('task.instructed',String(id),{instructions,length:Buffer.byteLength(instructions),append:false,...asked?{pending:true}:source!=null&&carried?{from:String(source)}:{},...rounds.length?{round:true}:{}});
    }
    return {id,created:true};
   });
  },
  // Ends every live task of an item (all roles, or one), for example when it closes. A retrospective
  // (retro.ts) looks back at an item that ended, so its closing leaves it running; only naming the role ends it.
  // So does the closing of the issue audits were kept on before 1.13.12 (audit.ts).
  cancelItem(repo:string,number:number,reason:string,roleName?:string){
   return store.write(emit=>{
    const rows=db.find<Task>('task',{repo:ci(repo),number,state:live},{order:'id'}).filter(t=>roleName?t.role===roleName:t.role!=='retro'&&!(t.role===AUDIT&&isAuditIssue(db,repo,number)));
    for(const t of rows){stop(emit,t,'cancelled',reason);emit('task.cancelled',String(t.id),{reason},true)}
    return rows.length;
   });
  },
  liveTasks:(repo:string,number:number)=>db.find<Task>('task',{repo:ci(repo),number,state:live,parent:null},{order:'id'}),
  cancel(id:number,reason:string){
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is ${t.state}`);
    stop(emit,t,'cancelled',reason);emit('task.cancelled',String(id),{reason},true);
   });
  },
  reopen(id:number){
   if(contentRetired(db,id))throw new Refused("invalid","Retired work cannot be reopened");
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is already ${t.state}`);
    if(t.parent===null&&t.number!==0&&db.exists('task',{repo:ci(t.repo),number:t.number,role:t.role,state:live,parent:null}))
     throw new Refused('invalid',`${t.repo}#${t.number} already has a live ${t.role} task`);
    if(t.parent===null)checkWriter(t);
    // The earlier result's verdict and changed are not the next one's (prs.ts); task.done sets them again.
    db.update('task',{id},{state:'open',failures:0,ended_at:null,verdict:null,changed:0});
    // Reopened, it is the agents' again: a lead's claim, or the review it attached, is not carried over (review-claim.ts).
    db.delete('review_claim',{task:id});
    // Its count of failures starts again, and so does any wait after a checkout failure (#380).
    db.update('attempt',{task:id,retry_at:notNull},{retry_at:null});
    // An issue's writer that was not given a scope itself has, as a new one would, the one last given that still stands: what
    // it carried may have been withdrawn or changed since. Its revisions keep theirs.
    if(t.parent===null&&t.kind==='issue'&&kindOf(t.role)==='writes'&&!grantTo(db,t)){
     const now=t.draft==null?grantOf(db,[t]):draftScope(db,t.draft);
     if((now?.scope??null)!==scopeOf(t)||(now?.source??null)!==carriedFrom(db,id)){
      db.update('task',{id},{scope_given:now?.scope??null});
      emit('task.context',String(id),{context:parseContext(t.context),...now?{scope:now.scope,scope_from:String(now.source)}:{},selected:false,reopened:true},false);
     }
    }
    // said: the SCOPE: line of a writer's last result. The next result's message replaces it, and one that made no draft
    // revision is kept nowhere else (scope-conflict.ts).
    const said=t.draft!=null&&t.parent===null&&kindOf(t.role)==='writes'?scopeSaid(t.output):null;
    emit('task.reopened',String(id),{from:t.state,...said?{said}:{}},true);
   });
  },
  // A priority for the task the item's next webhook opens with this role; replaces an earlier one.
  pendPriority(repo:string,number:number,roleName:string,priority:number){
   if(!Number.isSafeInteger(priority)||Math.abs(priority)>1_000_000)throw new Refused('invalid','Priority is a whole number');
   db.upsert('pending_priority',{repo:repo.toLowerCase(),number,role:roleName,priority,created_at:store.now()});
  },
  // What the task the item's next webhook opens with this role needs on a node; replaces earlier ones ([] drops them).
  pendRequires(repo:string,number:number,roleName:string,requires:string[]){
   requiresArg(requires);
   if(!requires.length){api.dropPendingRequires(repo,number,roleName);return}
   db.upsert('pending_requires',{repo:repo.toLowerCase(),number,role:roleName,requires:requiresJson(requires),created_at:store.now()});
  },
  dropPendingRequires:(repo:string,number:number,roleName?:string)=>db.delete('pending_requires',pendingOf(repo,number,roleName)),
  // What one live task needs on a node, replacing what it had ([] clears it: the role's default applies).
  // Only nodes with those toolchains get it from then on; a running attempt goes on.
  require(id:number,requires:string[],by?:By){
   requiresArg(requires);
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is ${t.state}; requires is for live tasks`);
    db.update('task',{id},{requires:requiresJson(requires)});
    emit('task.required',String(id),{requires,...by?{by}:{}},true);
    return {task:String(id),requires,needs:api.needs({...t,requires:requiresJson(requires)})};
   });
  },
  // Where a task that has not started may run (HUB.md, Internal tasks): pin, one registered node (held or offline, it
  // waits for it); exclusive, alone on its node. Narrows who takes it and never widens it: every other condition of
  // takes() and eligibility still holds. Private: a node's pin is never on the public record.
  place(id:number,p:{pin?:string,exclusive?:boolean},by?:By){
   if(p.pin!==undefined&&(typeof p.pin!=='string'||!p.pin||p.pin.length>256))throw new Refused('invalid','pin is a node\'s pin');
   if(p.exclusive!==undefined&&typeof p.exclusive!=='boolean')throw new Refused('invalid','exclusive is true or false');
   const exclusive=p.exclusive===true;
   if(p.pin===undefined&&!exclusive)return null;
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(t.state!=='open'||t.attempts>0)throw new Refused('invalid',`Task ${id} has started; where it runs is set when it opens`);
    // Registered: it said ready at least once, and was neither replaced by a reinstall nor forgotten.
    if(p.pin!==undefined&&!db.exists('node',{pin:p.pin,replaced_by:null,forgotten_at:null}))throw new Refused('invalid',`No node ${p.pin} is registered on this hub`);
    db.upsert('task_placement',{task:id,pin:p.pin??null,exclusive:exclusive?1:0});
    emit('task.placed',String(id),{...p.pin!==undefined?{pin:p.pin}:{},exclusive,...by?{by}:{}},false);
    return {task:String(id),...p.pin!==undefined?{pin:p.pin}:{},exclusive};
   });
  },
  dropPendingPriority:(repo:string,number:number,roleName?:string)=>db.delete('pending_priority',pendingOf(repo,number,roleName)),
  // Instructions for the task the item's next webhook opens with this role; replace earlier ones
  // (or, with append, add to them). Blank drops them.
  pendInstructions(repo:string,number:number,roleName:string,text:string,append=false){
   let next=instructionsText(text);
   const had=db.get<{instructions:string}>('pending_instructions',pendingOf(repo,number,roleName))?.instructions;
   if(append&&had&&next)next=`${had}\n\n${next}`;
   if(Buffer.byteLength(next)>limits.instructions)throw new Refused('invalid',`Instructions are at most ${limits.instructions} bytes`);
   if(!next){api.dropPendingInstructions(repo,number,roleName);return}
   db.upsert('pending_instructions',{repo:repo.toLowerCase(),number,role:roleName,instructions:next,created_at:store.now()});
  },
  dropPendingInstructions:(repo:string,number:number,roleName?:string)=>db.delete('pending_instructions',pendingOf(repo,number,roleName)),
  // Why the task the item's next webhook opens with this role is given (item_give's why); replaces an earlier one.
  pendWhy:(repo:string,number:number,roleName:string,why:string)=>db.upsert('pending_why',{repo:repo.toLowerCase(),number,role:roleName,why,created_at:store.now()}),
  dropPendingWhy:(repo:string,number:number,roleName?:string)=>db.delete('pending_why',pendingOf(repo,number,roleName)),
  // Why a task exists, set or replaced (a lead's item_give on a live task, a rule's trigger).
  explain(id:number,why:string,by?:By):Noted{
   return store.write(emit=>{
    if(!task(id))throw new Refused('not-found','No such task');
    explainIn(emit,id,why,by);
    return withheld(id)?{withheld:true}:{};
   });
  },
  // The referenced work (and scope) one live task is given with, replacing what it had: private like its
  // instructions. An agent working now gets it at once, as a note in its thread (to, message and push, as instruct);
  // a note that is not pushed is only the room's record, and cut to fit. note: what it says instead; null: the agent has
  // all of it, and is told nothing.
  setContext(id:number,context:ContextEntry[]|undefined,scope:'partial'|'fix'|undefined,by?:By,push=false,note?:string|null){
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is ${t.state}; context is for live tasks`);
    if(context!==undefined)db.update('task',{id},{context:context.length?JSON.stringify(context):null});
    if(scope!==undefined)db.update('task',{id},{scope_given:scope});
    const now=task(id)!;
    emit('task.context',String(id),{context:parseContext(now.context),...now.scope_given?{scope:now.scope_given}:{},selected:context!==undefined&&!!by&&!automatic(by),...by?{by}:{}},false);
    if(withheld(id))return {task:String(id),withheld:true};
    const running=note===null?null:db.get<{n:number,node:string}>('attempt',{task:id,outcome:null},{cols:['n','node']});
    if(!running)return {task:String(id)};
    const text=note??contextNote(parseContext(now.context),now.scope_given,context!==undefined);
    if(push)sendable(id,text,'Give context with fewer entries or shorter notes.');
    const room=roomOfTask(db,id);
    const message=emit('room.message',room,{from:noteFrom(db,by),kind:'note',text:push?text:clip(text,16*1024-64),mentions:[],...itemOf(room)?{task:id}:{}},false);
    return {task:String(id),to:{task:id,attempt:running.n,node:running.node},message};
   });
  },
  // What the coordinator asks of one live task past its role: private, given to every attempt with
  // task.assign. append adds to what is there; otherwise it is replaced (blank clears it). When an
  // attempt is running, the change also goes into the task thread as a note from whoever gave it,
  // for the bus to push to that agent (message and to; rooms.deliver, once the write is committed).
  // push: the caller will push that note, so one longer than a node takes is refused, with nothing changed.
  // note: what the note says instead; null: the agent has all of it, and is told nothing.
  // round: what is added is a round's own section (item_give on a draft in conflict, a pull request's round's findings), which the draft's next writer
  // does not carry. The brief (pipeline.ts) follows the rest: a replacement is all of it, an addition is added to it.
  instruct(id:number,text:string,opts:{append?:boolean,by?:By,round?:boolean,push?:boolean,note?:string|null}={}){
   const add=instructionsText(text);
   if(opts.append&&!add)throw new Refused('invalid','Give the instructions to add');
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is ${t.state}; instructions are for live tasks`);
    const next=opts.append&&t.instructions?`${t.instructions}\n\n${add}`:add;
    if(Buffer.byteLength(next)>limits.instructions)throw new Refused('invalid',`Instructions are at most ${limits.instructions} bytes; these would be ${Buffer.byteLength(next)}`);
    const kept=briefOf(t),blocks=roundsOf(t);
    // A replacement by the lead that keeps the round's blocks as the hub wrote them (the lead edits what it is shown):
    // those stay this writer's round, and only the text around them is the brief the draft's next writer carries.
    const replaced=!opts.round&&!opts.append&&t.brief!=null&&blocks.length?withoutRounds(next,blocks):null;
    const brief=opts.round?briefJson(kept):opts.append&&t.brief!=null?briefJson(kept?`${kept}\n\n${add}`:add):replaced?.found.length?briefJson(replaced.brief):null;
    const rounds=opts.round?[...opts.append&&t.instructions?blocks:[],add].filter(Boolean):opts.append?blocks:replaced?.found??[];
    db.update('task',{id},{instructions:next||null,brief:next?brief:null,rounds:next&&rounds.length?JSON.stringify(rounds):null});
    // One that missed an earlier edit gets all of them, not only what is added now.
    const silent=withheld(id),whole=!!agreeing?.missed.has('instructions'),running=silent||opts.note===null&&!whole?null:db.get<{n:number,node:string}>('attempt',{task:id,outcome:null},{cols:['n','node']});
    let message:HubEvent|null=null;
    if(running){
     const body=next&&whole?instructionsNote(t.instructions,next):opts.note??(!next?withdrawn
      :opts.append&&t.instructions?`Added to the instructions for this task:\n\n${add}`
      :instructionsNote(t.instructions,next));
     if(opts.push)sendable(id,body,'Shorten the text, or give its first part and append the rest (split it at a blank line).');
     const room=roomOfTask(db,id);
     message=emit('room.message',room,{from:noteFrom(db,opts.by),kind:'note',text:body,mentions:[],...itemOf(room)?{task:id}:{}},false);
    }
    emit('task.instructed',String(id),{instructions:next,length:Buffer.byteLength(next),append:!!opts.append&&!!t.instructions,...opts.append&&t.instructions?{added:add}:{},
     ...running?{attempt:running.n,message:message!.seq}:{},...silent?{withheld:true}:{},...opts.by?{by:opts.by}:{}});
    return {task:String(id),instructions:next,length:Buffer.byteLength(next),...silent?{withheld:true}:{},...running&&message?{to:{task:id,attempt:running.n,node:running.node},message}:{}};
   });
  },
  // What is given to a writer in a project with the setting readiness on, said to be agreed (HUB.md, Readiness): run edits
  // it (or opens it) in this write, and answers its task. clarifies: the edit only makes the agreement clearer, so the
  // current record is carried to the task as edited. record: the agreement for the task as edited, when it is still at this
  // commit and draft revision, and text_digest names the item's title and text as they are in this write. A writer that
  // opens without a text_digest waits, with nothing agreed. Either way an agent at work on it is told, and goes on under that record. Without either
  // the edit is kept for the next attempt, which waits (withheld). id: the live task edited, if there is one.
  agreed<T extends {id:number}>(how:{clarifies?:boolean,record?:Confirmation&{commit?:string,revision?:number,text_digest?:string}},id:number|undefined,by:By,run:()=>T,told:Noted[]=[]):T{
   if(!how.clarifies&&!how.record)return run();
   return store.write(emit=>{
    const was=id===undefined?null:task(id),before=was&&recorded(was)?readinessOf(db,was):null;
    const a=was?db.get<Attempt>('attempt',{task:was.id,outcome:null}):null;
    // An agent at work has the item's text it was sent, and is told of no other: nothing agreed for another text is its.
    const has=was&&a&&before&&gated(db,was)?knownText(db,was.repo,was.number):null,edited=!!has&&!sameText(has,sentText(was!,a!.n));
    const unseen=()=>new Refused('invalid',`Nothing was changed: the title or text of ${was!.repo}#${was!.number} changed since the agent on task ${was!.id} started, and it was sent the one before. Let it finish, then confirm its next attempt with readiness_confirm`);
    if(how.clarifies&&was&&gated(db,was)&&before!.state!=='current')
     throw edited?unseen():new Refused('invalid',`Nothing was changed: task ${id} has no current readiness record for a clarification to keep. Give readiness with the edit, or confirm it with readiness_confirm`);
    // What the agent at work has not been told since it started: all of it, when that is not known.
    const missed=new Set<string>(),under=a&&before?a.readiness==null?null:db.get<Agreement>('readiness',{task:was!.id,n:a.readiness}):null;
    if(a&&before&&gated(db,was!)){
     const had=under?JSON.parse(under.basis):{};
     for(const k of ['instructions','context','scope'] as const)if(had[k]!==before.basis[k])missed.add(k);
    }
    agreeing={missed};
    try{
     const out=run(),t=task(out.id)!;
     if(edited&&t.id===id)throw unseen();
     let n:number|null=null;
     if(how.record){
      const {commit,revision,text_digest,...rest}=how.record;
      if(commit!==t.ref)throw new Refused('stale',`Nothing was changed: readiness is for commit ${commit}, and task ${t.id} starts from ${t.ref}`);
      if((revision??0)!==(t.draft_rev??0))throw new Refused('stale',`Nothing was changed: readiness is for ${revision?`draft revision ${revision}`:'no draft revision'}, and task ${t.id} starts from ${t.draft_rev?`revision ${t.draft_rev}`:'none'}`);
      if(text_digest===undefined&&id===undefined)return out;
      readText(db,t,text_digest);
      n=confirm(emit,store,t,readinessOf(db,t).digest,rest,by).n;
      // An agreement that waits for an answer is none to tell the agent about.
      if(rest.question!=null&&a&&t.id===id&&gated(db,t))throw new Refused('invalid',`Nothing was changed: an agent is working on task ${id}, and it cannot be told what still waits for an answer`);
     }else if(how.clarifies&&before?.state==='current'&&t.id===id)n=clarified(emit,store,t,by).n;
     if(n!==null&&a&&t.id===id&&gated(db,t)){
      const tell=(text:string)=>{
       sendable(t.id,text,'Let it finish: its next attempt gets all of it.');
       const room=roomOfTask(db,t.id);
       told.push({to:{task:t.id,attempt:a.n,node:a.node},message:emit('room.message',room,{from:noteFrom(db,by),kind:'note',text,mentions:[],...itemOf(room)?{task:t.id}:{}},false)});
      };
      // What it missed and this edit did not touch. (An edit of the instructions tells it all of them: instruct.)
      if(missed.has('instructions')&&t.instructions===was!.instructions)tell(t.instructions?instructionsNote(null,t.instructions):withdrawn);
      if(missed.has('context')||missed.has('scope'))tell(contextNote(parseContext(t.context),t.scope_given,true));
      db.update('attempt',{task:t.id,n:a.n},{readiness:n});
     }
     return out;
    }finally{agreeing=null}
   });
  },
  // The record of a live writer, and the digest a confirmation names (readiness.ts).
  readiness:(id:number)=>{const t=task(id);return t&&recorded(t)?readinessOf(db,t):null},
  // Whether a live task starts only under a current one.
  gated:(id:number)=>{const t=task(id);return !!t&&['open','assigned','waiting'].includes(t.state)&&gated(db,t)},
  confirmReadiness(id:number,digest:string,a:Confirmation,by:By){
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    return confirm(emit,store,t,digest,a,by);
   });
  },
  prioritize(id:number,priority:number){
   if(!Number.isSafeInteger(priority)||Math.abs(priority)>1_000_000)throw new Refused('invalid','Priority is a whole number');
   return store.write(emit=>{
    if(!db.update('task',{id},{priority}))throw new Refused('not-found','No such task');
    emit('task.prioritized',String(id),{priority},true);
   });
  },

  addProject(repo:string){
   return store.write(emit=>{
    emit('project.added',repo,{},true);
    createRoom(emit,store,projectRoom(repo),true);
   });
  },
  removeProject(repo:string,emitOnly=false){
   return store.write(emit=>{
    emit('project.removed',repo,{},true);
    if(emitOnly)return 0;
    const rows=db.find<Task>('task',{repo:ci(repo),state:live},{order:'id'});
    for(const t of rows){stop(emit,t,'cancelled','project removed');emit('task.cancelled',String(t.id),{reason:'project removed'},true)}
    return rows.length;
   });
  },

  // detail: what the node says about itself (Ready past agents and projects), for the Nodes view.
  ready(pin:string,who:{account:number|null,login:string|null},agents:number,projects:'all'|string[],detail:Record<string,unknown>={}){
   return store.write(emit=>{
    const was=db.get<{online:number}>('node',{pin},{cols:['online']});
    const now=store.now();
    // A node already online keeps the time it connected.
    db.upsert('node',{pin,account:who.account,login:who.login,agents,projects:JSON.stringify(projects==='all'?'all':projects.map(p=>p.toLowerCase())),online:1,seen_at:now,detail:JSON.stringify(detail),connected_at:now},
     (old,row)=>({account:row.account,login:row.login,agents:row.agents,projects:row.projects,online:1,seen_at:row.seen_at,detail:row.detail,
      connected_at:old.online===1&&old.connected_at!==null?old.connected_at:row.connected_at}));
    // Back after it was replaced or forgotten: it shows again.
    db.update('node',{pin},r=>r.replaced_by!==null||r.forgotten_at!==null?{replaced_by:null,replaced_at:null,forgotten_at:null}:null);
    emit('node.ready',pin,{agents,projects,...detail,...!was?.online?{connected:true}:{}});
    // Its first recover binds the key to that review for good (recovery_node): a later one, or none, changes nothing.
    const recover=detail.recover as Recover|undefined;
    if(recover&&!db.exists('recovery_node',{pin})){
     const b={task:Number(recover.task),role:recover.role,base:recover.base,revision:recover.revision,digest:recover.digest};
     db.insert('recovery_node',{pin,...b,at:now});
     emit('node.recovery',pin,{...b,account:who.account,login:who.login});
    }
    // The same owner's offline nodes on the same machine are this one under an older key (a
    // reinstall): replaced by it, hidden from the Nodes view; their attempts and credit stay.
    const machine=typeof detail.machine==='string'?detail.machine:null;
    if(machine&&(who.account!==null||who.login))
     for(const old of db.find<{pin:string,account:number|null,login:string|null,detail:string}>('node',{pin:ne(pin),online:0,replaced_by:null},{cols:['pin','account','login','detail']})
      .filter(n=>machineOf(n.detail)===machine&&(who.account!==null?n.account===who.account:n.account===null&&!!n.login&&!!who.login&&n.login.toLowerCase()===who.login.toLowerCase()))){
      const running=db.find<Attempt>('attempt',{node:old.pin,outcome:null});
      for(const a of running)end(emit,task(a.task)!,a,'lost','replaced by a new node on the same machine');
      db.update('node',{pin:old.pin},{replaced_by:pin,replaced_at:now});
      emit('node.replaced',old.pin,{by:pin,released:running.map(a=>({task:a.task,attempt:a.n}))});
     }
    capacityIn(emit);
   });
  },
  // The node's owner or an operator forgets an offline node: hidden from the Nodes view, its open
  // attempts back to the queue, its history and credit kept. Refused while it is online.
  forget(pin:string,by:Record<string,unknown>){
   return store.write(emit=>{
    const n=db.get<{online:number,forgotten_at:number|null}>('node',{pin},{cols:['online','forgotten_at']});
    if(!n)throw new Refused('not-found','No such node');
    if(n.online)throw new Refused('invalid','The node is online: only an offline node can be forgotten');
    const running=db.find<Attempt>('attempt',{node:pin,outcome:null});
    for(const a of running)end(emit,task(a.task)!,a,'lost','node forgotten');
    // Its binding to one interrupted review (recovery_node) goes too: the hub's way to undo it. A node that comes back
    // still saying recover binds again; kinetic reset --yes on it clears that.
    const bound=db.get<Bound>('recovery_node',{pin});
    db.delete('recovery_node',{pin});
    if(n.forgotten_at===null||bound){
     if(n.forgotten_at===null)db.update('node',{pin},{forgotten_at:store.now()});
     emit('node.forgotten',pin,{by,released:running.map(a=>({task:a.task,attempt:a.n})),...bound?{unbound:{task:bound.task,role:bound.role,revision:bound.revision}}:{}});
    }
    return running.map(a=>({task:a.task,attempt:a.n}));
   });
  },
  // Hold stops new assignments, never running work. Token names can be reused after revocation:
  // bind ownership to the credential, but only put its name and scope in the audit.
  // hold_brain is set when the lead or the advisor holds it: empty, a person does (controls.ts, nodeHold).
  hold(pin:string,on:boolean,by:Record<string,unknown>){
   return store.write(emit=>{
    const agent='scope' in by&&by.scope!=='operator';
    const n=db.get<{hold:number,hold_brain:string|null}>('node',{pin},{cols:['hold','hold_brain']});
    if(!n)throw new Refused('not-found','No such node');
    // Held already: an operator's word over an agent's hold makes it the operator's; else nothing changes.
    if(n.hold?on&&(agent||n.hold_brain===null):!on)return false;
    db.update('node',{pin},{hold:on?1:0,hold_brain:on&&agent?String(by.scope):null});
    emit('node.held',pin,{hold:on,by});
    return true;
   });
  },
  // Hands back what a node runs: its attempts go back to the queue, their work with them
  // (the node sends a last checkpoint when told). Returns the attempts released.
  release(pin:string,by:Record<string,unknown>){
   return store.write(emit=>{
    const running=db.find<Attempt>('attempt',{node:pin,outcome:null});
    for(const a of running)end(emit,task(a.task)!,a,'yield',`released by ${by.scope==='lead'||by.scope==='advisor'?`the ${by.scope}`:'an operator'}`);
    if(running.length)emit('node.released',pin,{attempts:running.map(a=>({task:a.task,attempt:a.n})),by});
    return running.map(a=>({task:a.task,attempt:a.n}));
   });
  },
  // A closed socket, or a hub restart: every attempt of the node goes back at once.
  lost(pin:string){
   return store.write(emit=>{
    const running=db.find<Attempt>('attempt',{node:pin,outcome:null});
    for(const a of running)end(emit,task(a.task)!,a,'lost','connection closed');
    const known=db.update('node',{pin,online:1},{online:0,seen_at:store.now()});
    if(known||running.length){emit('node.lost',pin,{});capacityIn(emit)}
    return running.length;
   });
  },
  // At start no node is connected: release what they held.
  restart(){
   const pins=[...new Set([...db.find<{pin:string}>('node',{online:1},{cols:['pin']}).map(n=>n.pin),...db.find<{node:string}>('attempt',{outcome:null},{cols:['node']}).map(a=>a.node)])].sort();
   for(const pin of pins)api.lost(pin);
   return pins.length;
  },

  // Work sent since a node's last ready (seen_at) is not yet in its agents' running: a task that needs a tier or
  // effort counts against the agent that will run it (on these copies of what the nodes said), so one at a limit of
  // its own is not sent a second, and capacity does not count it free.
  claimSent(nodes:readonly {pin:string,seen_at:number,ready_agents:Offer[]|null}[]){
   const byPin=new Map(nodes.map(n=>[n.pin,n]));
   for(const a of db.find<{task:number,node:string,assigned_at:number}>('attempt',{outcome:null},{cols:['task','node','assigned_at']})){
    const n=byPin.get(a.node),t=n&&a.assigned_at>=n.seen_at?task(a.task):null,r=t?role(t.role,t.repo):null;
    if(n&&t&&r)claim(n.ready_agents,api.runNeeds(t,r));
   }
  },

  // Assigns open tasks to free, eligible agents. Returns what to send.
  pump():{pin:string,assign:TaskAssign}[]{
   const out:{pin:string,assign:TaskAssign}[]=[];
   const waits=waiting();
   const all=dispatchNodes();
   if(!all.some(n=>n.running<n.limit))return out;
   // A node bound to one interrupted review (recovery_node) is given that review, with one free slot, and nothing else;
   // the others never see it. Its task is handed out the usual way (assignTo), so only one attempt is ever open.
   const bound=api.boundPins(),nodes=all.filter(n=>!bound.has(n.pin));
   for(const n of all.filter(n=>bound.has(n.pin)&&n.running<n.limit)){
    const b=api.recovery(n.pin)!;
    if(recoveryRefusal(n,b)!==null)continue;
    const t=task(b.task)!,run=api.runNeeds(t);
    if(!runsNeedsNow(n.ready_agents,run))continue;
    const assign=assignTo(t.id,n);
    if(!assign)continue;
    n.running++;n.seen_at=store.now();claim(n.ready_agents,run);
    out.push({pin:n.pin,assign});
   }
   if(!nodes.some(n=>n.running<n.limit))return out;
   const paused=pausedRepos(db),given=givenOnly(db);
   const open=db.find<Task>('task',{state:'open'},{order:[['priority','desc'],['id','asc']]}).filter(t=>projectAdmits(t,paused,given)&&!waits.has(t.id));
   const prior=api.prior(open),load=loads(db);
   // The nodes kept for exclusive tasks once this pass is over (reserved): each task it reaches chooses again.
   const keeps=new Map<number,string>(),seen=new Set<number>();
   let stopped=false;
   // Highest priority first; within one, each slot goes to the project with the least running for its importance (share.ts).
   const queue=function*(){
    for(let i=0,j=0;i<open.length;i=j){
     while(j<open.length&&open[j]!.priority===open[i]!.priority)j++;
     yield* inTurns(open.slice(i,j),load,(a,b)=>a.id-b.id);
    }
   };
   for(const t of queue()){
    seen.add(t.id);
    const r=queueRole(t);
    if(!r)continue;
    const needs=parseRequires(t.requires)??parseRequires(r.requires)??[],run=api.runNeeds(t,r);
    // None also while what it must be told does not fit (oversize): it waits, and the others are given.
    const job={...t,needs,run,reviews:reviewsDraft(t),fits:api.fits(t),...placementOf(t.id)};
    const pool=available(nodes,job,prior.get(t.id)??[]);
    if(!pool.length){
     // Alone, it would wait for ever while lower priority work refills every busy node: one is kept for it.
     const k=job.exclusive?keep(nodes,job,prior.get(t.id)??[]):null;
     for(const x of nodes)if(x.kept===t.id&&x!==k)x.kept=undefined;
     if(k){k.kept=t.id;keeps.set(t.id,k.pin)}
     continue;
    }
    // The least busy node first, then the one waiting longest; continuity first: the node whose agent did the
    // round before (participants.ts), when it is free: the writer of the latest revision, or who reviewed the draft.
    pool.sort((a,b)=>a.running/a.agents-b.running/b.agents||a.seen_at-b.seen_at);
    const last=partner(db,t)??continues(t);
    const n=(last&&pool.find(n=>n.pin===last.node))??pool[0]!;
    const assign=assignTo(t.id,n);
    if(!assign)continue;
    n.running++;n.seen_at=store.now();claim(n.ready_agents,run);load.take(t.repo);
    // Alone on it: nothing more goes to that node in this pass either, and a node kept for it is free again.
    if(job.exclusive){n.limit=n.running;for(const x of nodes)if(x.kept===t.id)x.kept=undefined}
    out.push({pin:n.pin,assign});
    if(!nodes.some(n=>n.running<n.limit)){stopped=true;break}
   }
   // A task this pass did not reach, as every node was full, keeps its node.
   if(stopped)for(const [id,pin] of reserved)if(!seen.has(id)&&open.some(t=>t.id===id)&&![...keeps.values()].includes(pin))keeps.set(id,pin);
   reserved=keeps;
   return out;
  },

  // Everything an agent needs to continue a task: the journal of every earlier
  // attempt and the task's messages, in log order, and the latest workspace patch. Its messages: its
  // own thread, and in its item's room those about it and those addressed to nobody in particular
  // since it opened.
  context(id:number):JournalEntry[]{
   const t=task(id);
   const item=t&&roomOfTask(db,id)!==taskRoom(id)?itemRoom(t.repo,t.number):'',since=t?.created_at??0;
   // The events of its subjects in Rayforce, the conditions on their data here.
   const rows=db.find<{seq:number,ts:number,type:string,subject:string,data:string}>('event',{subject:oneOf([String(id),taskRoom(id),...item?[item]:[]]),type:oneOf(['task.journal','room.message'])},
    {order:'seq',cols:['seq','ts','type','subject','data']});
   const out:JournalEntry[]=[];
   for(const r of rows){
    if(r.type==='task.journal'?r.subject!==String(id):r.subject!==taskRoom(id)&&r.subject!==item)continue;
    const d=JSON.parse(r.data);
    if(r.type==='room.message'&&r.subject!==taskRoom(id)&&!(d.task===id||(d.task==null&&r.ts>=since)))continue;
    if(r.type==='task.journal')for(const e of d.entries??[])out.push(e);
    else out.push({type:'room.message',seq:r.seq,...d});
   }
   return out;
  },
  assignment(id:number,n:number,token:string):TaskAssign{
   return withJournal(id,prepareAssignment(id,n,token)).assign;
  },

  journal(pin:string,p:TaskJournal){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    agentOf(a,p.agent);
    if(db.exists('journal',{task:t.id,attempt:a.n,n:p.n}))return {duplicate:true};
    const e=emit('task.journal',String(t.id),{attempt:a.n,n:p.n,entries:p.entries});
    db.insert('journal',{task:t.id,attempt:a.n,n:p.n,seq:e.seq});
    db.update('attempt',{task:t.id,n:a.n},r=>({entries:r.entries+p.entries.length}));
    return {duplicate:false};
   });
  },
  checkpoint(pin:string,p:TaskCheckpoint){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    if(p.n<=a.checkpoint)return {duplicate:true};
    db.update('attempt',{task:t.id,n:a.n},{checkpoint:p.n});
    // A late checkpoint of an attempt someone else has taken over is kept out of the workspace.
    const current=a.outcome===null||(a.outcome!=='done'&&t.state==='open'&&t.attempts===a.n);
    // An older node saves a nested repository as its gitlink, and says nothing of it.
    const cut=withoutGitlinks(p.patch),own=omittedPaths([...p.omitted??[],...cut.paths]);
    if(current)db.update('task',{id:t.id},{patch:cut.patch,omitted:omittedJson({attempt:a.n,own,before:inherited(t,a.n)})});
    emit('task.checkpoint',String(t.id),{attempt:a.n,n:p.n,patch_sha:sha(cut.patch),...own.length?{omitted:own}:{}});
    return {duplicate:false,applied:current};
   });
  },
  // Usage is cumulative per attempt: the hub keeps the largest figures it has seen.
  usage(pin:string,p:TaskUsage){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{agentOf(a,p.agent);return usageIn(emit,t,a,p)});
  },
  checkedOut(pin:string,p:{task:string,attempt:number}){
   const {a}=owned(pin,p);
   return store.write(emit=>checkedOut(emit,a));
  },
  done(pin:string,p:TaskDone){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    agentOf(a,p.agent);
    if(p.usage&&check['task.usage']({...p.usage,task:p.task,attempt:p.attempt}))usageIn(emit,t,a,p.usage);
    if(a.outcome==='done')return {duplicate:true};
    // A result that arrives after its connection dropped is still taken while nobody else has the task.
    const late=a.outcome==='lost'||a.outcome==='yield';
    if(a.outcome!==null&&!(late&&t.state==='open'&&t.attempts===a.n))throw new Refused('stale','The attempt has ended');
    // Older nodes do not report the checkout separately. A live result proves it too.
    checkedOut(emit,a);
    // A partial result is none (#225). A node that knows refuses it itself (task.fail); an older one does not. What this
    // attempt's own checkpoints left out does not count: the result is a later capture of the same workspace.
    const cut=withoutGitlinks(p.patch),before=inherited(t,a.n);
    if(cut.paths.length||before.length){
     db.update('task',{id:t.id},{patch:cut.patch,omitted:omittedJson({attempt:a.n,own:omittedPaths(cut.paths),before})});
     end(emit,t,a,'failed',`the result is refused: it lacks ${omittedText(omittedPaths([...before,...cut.paths]))}${before.length?', left out of the saved work it started from':', which a patch cannot carry'}`,before.length>0);
     return {duplicate:false,refused:true};
    }
    db.update('attempt',{task:t.id,n:a.n},{outcome:'done',reason:null,ended_at:store.now()});
    let verdict=verdictOf(p.output);
    // An approval of a draft revision says what it ran or checked (RAN:, CHECKED:), or it counts as comment.
    const unproven=verdict==='approve'&&reviewsDraft(t)&&!evidenceSaid(p.output);
    if(unproven)verdict='comment';
    // Run by a node bound to one interrupted review (recovery_node; HUB.md, A node for one interrupted review), the approval
    // of a writer's account, or of one not known, counts as comment: the binding never lets a writer approve its own draft.
    // The assignment refuses such a node already (recoveryRefusal); this holds at the verdict too, whatever changed since.
    const own=verdict==='approve'&&reviewsDraft(t)&&db.exists('recovery_node',{pin:a.node})&&(()=>{
     const w=draftWriters(t.draft!,t.draft_rev!);return a.account===null||w.unknown||w.accounts.has(a.account);
    })();
    if(own)verdict='comment';
    // Its structured RAN lines (integration-evidence.ts, #372): where it says its checks ran, as reported. A report that
    // says an integration check failed asks for changes, whatever its verdict (approve, comment, none): a pass elsewhere does
    // not outweigh it, and it goes the usual changes round.
    // What its node ran of the writer's own checks, before the revision's review is opened by this same write.
    const checks=checkedOf(p.checks);
    if(checks.length)emit('task.checked',String(t.id),{attempt:a.n,checks},false);
    const said=reviewsDraft(t)?runsSaid(p.output,t.ref):null,stated=verdict,contradicted=!!said?.failed&&verdict!=='changes';
    if(contradicted)verdict='changes';
    // A draft revision an earlier result of this task made keeps that result's message (drafts.ts, outputOf; #259).
    const was=db.find<{n:number}>('attempt',{task:t.id,outcome:'done'},{order:[['n','desc']],cols:['n']}).find(x=>x.n<a.n);
    if(was)db.update('draft_revision',{task:t.id,attempt:was.n,output:null},{output:JSON.stringify(t.output??'')});
    // changed outlives the patch, which retention.ts compacts away (prs.ts reads it).
    db.update('task',{id:t.id},{state:'done',output:p.output,patch:p.patch,omitted:null,ended_at:store.now(),verdict,changed:p.patch.trim()?1:0});
    emit('task.done',String(t.id),{attempt:a.n,contributors:contributors(t.id).map(c=>c.login),...verdict?{verdict}:{},...unproven?{unproven:true}:{},...own?{writer:true}:{}},true);
    // A task the lead opened itself (task_open) is on no item whose room would tell it: said where only the lead and the operators read.
    const told=t.number===0&&t.parent===null&&t.origin==='lead'?leadNotesRoom(emit,store,t.repo):null;
    if(told)emit('room.message',told,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,
     text:`@lead Task ${t.id} (${t.role}) you opened on ${t.repo} at ${t.ref.slice(0,12)} is done: ${t.title}\nIts report is output in task_get {id: "${t.id}"}.`},false);
    if(own)hubNote(emit,roomOfTask(db,t.id),'VERDICT: approve from a node bound to this interrupted review counts as comment: its account wrote the draft, or it or a writer has no GitHub account, so the review is not independent and the approval is not counted.',t.id);
    if(unproven)hubNote(emit,roomOfTask(db,t.id),'VERDICT: approve without a line saying what was run or checked (RAN: or CHECKED:) counts as comment: the approval is not counted.',t.id);
    if(said&&(said.runs.length||said.rejected)){
     // Under the draft's own repository and number, however the task spells them (the status reads it there).
     const rev=revisionAt(db,t.draft!,t.draft_rev!),d=draftById(db,t.draft!),repo=d?.repo??t.repo,number=d?.number??t.number;
     emit('draft.evidence',`${repo}#${number}`,{repo,number,draft:t.draft,revision:t.draft_rev,task:t.id,attempt:a.n,role:t.role,
      parent:rev?.base_ref??t.ref,runs:said.runs,rejected:said.rejected,...said.omitted?{omitted:said.omitted}:{},...said.failed?{failed:true}:{},...contradicted?{contradicted:true}:{}},false);
    }
    if(contradicted)hubNote(emit,roomOfTask(db,t.id),`${stated?`VERDICT: ${stated}`:'A report without a verdict'} with a failed integration check (RAN: integration ... result=fail) counts as changes${stated==='approve'?': the approval is not counted':''}.`,t.id);
    // Its dispositions of carried findings (carried.ts), on the record: the head they were given at and each source task's outcome.
    // counts: the source task is a retired role's on this repository, carried to this task's role, so the gate
    // reads it (at the head it was given); another role's line is kept on the record and counts for nothing.
    const items=dispositionsOf(p.output).map(x=>{
     const src=db.get<{credit_selection:number|null,role:string,repo:string}>('task',{id:Number(x.source)},{cols:['role','repo','credit_selection']});
     return {...x,counts:t.credit_selection==null&&!!src&&src.credit_selection==null&&src.repo.toLowerCase()===t.repo.toLowerCase()&&!roleExists(db,src.role,t.repo)&&carriedTo(src.role)===t.role};
    });
    if(items.length){
     const d=t.draft!=null?db.get<{published_rev:number|null,pushed_sha:string|null}>('draft',{id:t.draft},{cols:['published_rev','pushed_sha']}):null;
     const head=t.kind==='pr'?t.ref:d&&d.published_rev===t.draft_rev?d.pushed_sha:null;
     emit('task.dispositions',String(t.id),{task:String(t.id),role:t.role,repo:t.repo,number:t.number,head,...t.draft!=null?{draft:t.draft,revision:t.draft_rev}:{},items},false);
    }
    // An issue's result becomes its draft's next revision (drafts.ts), in this same write, so whatever
    // hears task.done sees the revision.
    revise(emit,db,store.now(),{...t,patch:p.patch,output:p.output,grant:t.parent===null&&t.kind==='issue'?grantOf(db,[t]):null});
    // A review of a revision the draft has moved past is stale, as work for an older head is.
    if(reviewsDraft(t)&&t.stale_at===null){
     const n=db.get<{n:number}>('draft_revision',{draft:t.draft!},{order:[['n','desc']],cols:['n']})?.n??null;
     if(n!==null&&n>t.draft_rev!){
      db.update('task',{id:t.id},{stale_at:store.now()});
      emit('task.stale',String(t.id),{repo:t.repo,number:t.number,ref:t.ref,draft:t.draft,revision:t.draft_rev,now:n},true);
     }
    }
    // Work on a pull request that moved to a new head meanwhile is stale (rules.ts, headMoved).
    const head=t.kind==='pr'&&t.parent===null?currentHead(t.repo,t.number):null;
    if(head&&head!==t.ref){
     db.update('task',{id:t.id},{stale_at:store.now()});
     emit('task.stale',String(t.id),{repo:t.repo,number:t.number,ref:t.ref,head},true);
    }
    // The parent's thread hears the result, so it survives the parent's agent too.
    if(t.parent!==null)hubNote(emit,roomOfTask(db,t.parent),`Subtask ${taskRoom(t.id)} is done:\n\n${p.output.slice(0,8000)}`,t.parent);
    return {duplicate:false};
   });
  },
  yield(pin:string,p:TaskYield){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    if(a.outcome!==null)return {duplicate:true};
    end(emit,t,a,'yield',p.reason);
    return {duplicate:false};
   });
  },
  fail(pin:string,p:TaskFail){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    if(a.outcome!==null)return {duplicate:true};
    end(emit,t,a,'failed',p.reason||'failed',p.incomplete===true&&inherited(t,a.n).length>0,p.stage==='checkout');
    return {duplicate:false};
   });
  },
  // An agent waits for a person's approval: the task holds its place meanwhile.
  waiting(id:number,n:number,request:number){
   return store.write(emit=>{
    if(!db.update('task',{id,attempts:n,state:oneOf(['assigned','waiting'])},{state:'waiting'}))return false;
    emit('task.waiting',String(id),{attempt:n,request},true);
    return true;
   });
  },
  resumed(id:number,request:number,decision:string){
   return store.write(emit=>{
    const t=task(id);
    if(!t)return false;
    if(t.state==='waiting')db.update('task',{id},{state:'assigned'});
    emit('task.resumed',String(id),{attempt:t.attempts,request,decision},true);
    return true;
   });
  },
  // An agent divides its work: a subtask with its own thread, queued like any task.
  spawn(a:Attempt,p:TaskSpawn):{id:number}{
   return store.write(emit=>{
    const t=task(a.task)!;
    if(t.depth+1>spawnLimits.depth)throw new Refused('invalid',`Subtasks nest at most ${spawnLimits.depth} deep`);
    if(db.count('task',{parent:t.id})>=spawnLimits.children)throw new Refused('invalid',`A task spawns at most ${spawnLimits.children} subtasks`);
    const r=role(p.role,t.repo);
    if(!r)throw new Refused('invalid',`No role ${p.role} for ${t.repo}`);
    const own=Buffer.byteLength(p.prompt),its=Buffer.byteLength(r.prompt),over=its+2+own-limits.prompt;
    if(over>0)throw new Refused('invalid',`The subtask does not fit in an assignment: role ${p.role}'s prompt is ${its} bytes and the subtask's prompt ${own}, with a blank line (2) between them, and together they may be ${limits.prompt} bytes (UTF-8). `+
     (over<own?`Shorten the subtask's prompt by at least ${over} bytes`:`${over} bytes are too many, which no shorter prompt saves: use a role with a shorter prompt`)+'. No subtask was made.');
    if(overBudget(t.id).length||[...function*(){for(let x:Task|null=t;x;x=x.parent!==null?task(x.parent):null)if(x.budget_tokens!==null&&tokens(x.id)>=x.budget_tokens)yield x}()].length)
     throw new Refused('invalid','The token budget is spent');
    if(p.requires!==undefined)requiresArg(p.requires);
    if(p.model!==undefined&&!isTier(p.model))throw new Refused('invalid','model is a tier: fast, standard or strong');
    if(p.effort!==undefined&&!isEffort(p.effort))throw new Refused('invalid','effort is low, medium, high, xhigh or max');
    // More than the role asks for, not less: a cheap search under an expensive review uses a cheaper role.
    const floor=runOf(r);
    if(p.model&&floor.model&&tierRank(p.model)<tierRank(floor.model))throw new Refused('invalid',`Role ${p.role} runs on model ${floor.model} at least: a subtask may ask for more, not less (spawn it with a cheaper role)`);
    if(p.effort&&floor.effort&&effortRank(p.effort)<effortRank(floor.effort))throw new Refused('invalid',`Role ${p.role} runs at effort ${floor.effort} at least: a subtask may ask for more, not less (spawn it with a cheaper role)`);
    const {id}=db.insert('task',{repo:t.repo,kind:t.kind,number:t.number,ref:t.ref,base:t.base,target:t.target,role:p.role,title:p.title,body:sentText(t,a.n).body,author_id:t.author_id,state:'open',
     created_at:store.now(),parent:t.id,depth:t.depth+1,prompt:p.prompt,budget_tokens:p.budget_tokens??null,requires:requiresJson(p.requires),model:p.model??null,effort:p.effort??null});
    emit('task.opened',String(id),{repo:t.repo,kind:t.kind,number:t.number,ref:t.ref,...t.base?{base:t.base}:{},role:p.role,title:p.title,parent:String(t.id),...p.requires?.length?{requires:p.requires}:{},...p.model?{model:p.model}:{},...p.effort?{effort:p.effort}:{}},true);
    emit('task.spawned',String(id),{parent:String(t.id),role:p.role,title:p.title,by:{login:a.login,task:String(t.id)}},true);
    createRoom(emit,store,taskRoom(id),false,id);
    hubNote(emit,roomOfTask(db,t.id),`Spawned subtask ${taskRoom(id)} (${p.role}): ${p.title}`,t.id);
    return {id};
   });
  },
  // A subtask's result as its parent sees it.
  result(id:number){
   const t=task(id);
   if(!t)return null;
   return {task:String(id),state:t.state,...t.state==='done'?{output:t.output??'',patch:t.patch}:{},contributors:contributors(id).map(c=>c.login)};
  },
  // An agent passes its own task on: to the queue, or to the node running agent:TASK when it has a free slot.
  handOff(a:Attempt,p:TaskHandoff):{pin:string,assign:TaskAssign}|null{
   let target:{pin:string,account:number|null,login:string|null}|null=null;
   const t0=task(a.task)!;
   if(p.to!=='queue'&&admits(t0)&&startable(db,t0)){
    const other=Number(p.to.slice('agent:'.length));
    const run=Number.isSafeInteger(other)?db.get<{node:string}>('attempt',{task:other,outcome:null},{cols:['node']}):null;
    const n=run&&!db.exists('recovery_node',{pin:run.node})?nodeRow(run.node):null;
    if(n&&n.online&&n.pin!==a.node){
     const {limit}=checkoutStatus(n.pin),prior=api.prior([t0]).get(t0.id)??[];
     const job={...t0,needs:api.needs(t0),run:api.runNeeds(t0),reviews:reviewsDraft(t0),fits:api.fits(t0),...placementOf(t0.id)};
     if(limit===1&&projectAdmits(t0,pausedRepos(db),givenOnly(db))&&queueRole(t0)){
      // A recovery handoff must qualify for the same slot as queued work. Count the
      // sender's handoff too, just as the pump will once this attempt ends.
      const bound=api.boundPins(),nodes=dispatchNodes().filter(x=>!bound.has(x.pin));
      if(available(nodes,job,[...prior,{...a,outcome:'handoff'}]).some(x=>x.pin===n.pin))target=n;
     }else if(limit===Infinity&&db.count('attempt',{node:n.pin,outcome:null})<n.agents){
      const waits=prior.some(x=>x.node===n.pin&&x.retry_at!=null);
      if(!waits&&placedOn(t0.id,n.pin)&&takes({pin:n.pin,chosen:JSON.parse(n.projects),account:n.account,tools:toolsOf(n.detail),ready_agents:agentsOf(n.detail),drafts:draftsOf(n.detail),context:contextOf(n.detail),project_work:projectWorkOf(n.detail)},job))target=n;
     }
    }
   }
   store.write(emit=>{
    const t=task(a.task)!;
    const room=roomOfTask(db,t.id);
    emit('room.message',room,{from:{kind:'agent',...a.login?{login:a.login}:{},task:t.id},kind:'note',text:p.note||'(handed on without a note)',mentions:[],...itemOf(room)?{task:t.id}:{}},false);
    end(emit,t,a,'handoff',p.note||null);
    emit('task.handoff',String(t.id),{attempt:a.n,from:a.login,to:target?p.to:'queue',...p.to!=='queue'&&!target?{asked:p.to}:{},note:p.note},true);
   });
   if(!target)return null;
   const assign=assignTo(a.task,target);
   return assign&&{pin:target.pin,assign};
  },
  // The live attempt an MCP token belongs to.
  attemptByToken(token:string){
   return db.get<Attempt>('attempt',{token:hashToken(token),outcome:null});
  },
 };
 return api;
}
export type Coordinator=ReturnType<typeof coordinator>;
