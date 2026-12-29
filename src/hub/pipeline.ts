import {onlyAnswered} from './participants';
import {createHash} from 'node:crypto';
import {reportFor} from './carried';
import {graph,itemOf,replacementText,type Replacement} from './graph';
import {workHeld} from './plans';
import {draftBrief,HeldRefused,roundContext,roundEvidence,Refused,writerInstructions,type Coordinator,type Task} from './coordinator';
import {LEAD_WIRE,limits} from '../shared/bus';
import {type ContextEntry} from '../shared/context';
import {reportCut,resolveContext} from './context';
import {nonBlocking} from './nudges';
import {countsForReview,pinned,baseAbout,baseRefusal,baseRefused,deniedAt,deniedPrefix,dispositionOf,draftById,draftOfPull,forbiddenAbout,forbiddenNotice,handsOff,latestRevision,liveDraft,maxTries,oursLabel,stuckAbout,stuckNotice,tellOnce,triedOut,whereOf,writerStopped,writersOn,type Draft,type Revision,type Drafts,type Refresh} from './drafts';
import {actsNext,decisionSaid} from './disposition';
import {ItemsError,type ProjectItems} from './project-items';
import type {PrStatusApi} from './prs';
import {isPaused} from './registry';
import {createRoom,itemRoom,type Noted} from './rooms';
import {approvedBefore,comparedFor,comparisonOf,noteComparison,type Comparison} from './revision-compare';
import {isWriter,type RuleItem,type Rules} from './rules';
import {changelog,type Conflict,type Merged} from './merge3';
import {settingsOf} from './settings';
import type {Emit,Store} from './store';
import {ci,ne,notNull,oneOf,type Rdb} from './rdb';
import {integrationReported,integrationRequest,lastObservation,maxOverlap,observed,sameUpstream} from './integration-evidence';

// The built-in pipeline (HUB.md, The pipeline): the mechanical steps between a result and the next one do
// not wait for the lead. The lead keeps judgement (priorities, scope, people, exceptions, roles); the hub
// does the rest by itself, on events, never on a timer:
//
// - Rounds on a draft. A draft whose current revision a required review asked changes on (and no required
//   review still runs there) fires draft.changes; a draft that no longer applies to its base branch's head
//   (its pull request conflicting, or, unpublished, its revision not merging into a base that moved, merge3.ts) fires
//   draft.conflict, once per base head. What GitHub says of a pull request is about the head it read: it counts for
//   the current revision only at the head Kinetic wrote for it (seesRevision), else the hub's own merge tells.
//   The built-in rules draft-changes and draft-conflict give a fix round
//   on each, with the reviews, then the evidence last selected for the draft's writer, as context;
//   on a conflict the round starts on the newer base with the revision
//   merged into it, conflicts marked, and its revision moves the draft there. That alone is no writer round.
//   Never while anything runs on the item, on a held draft, in a paused project, past the writer rounds (the
//   lead is asked, then people), or while a question to people waits there.
// - Auto-publish. draft.ready (every required review approved the current revision): the hub publishes it
//   itself, as draft_publish does, unless the draft is held (draft_hold), the project sets autopublish off
//   or the hub runs with KINETIC_HUB_AUTOPUBLISH=off. A draft whose rules require no review is the lead's, and so
//   is the first publication of a draft marked as a consolidation (draft_consolidate): on draft.ready, on release
//   from a hold and at start alike, the lead publishes it with its sources (draft_publish supersedes).
// - Reviews of people's pull requests delivered. A read role's result on a person's pull request is posted
//   there as one review from the App (COMMENT, or REQUEST_CHANGES where the project says so), marked as
//   Kinetic's automated review, once per head (review_post, and a marker in its body GitHub keeps).
// - Auto-merge, where a project sets automerge kinetic: a Kinetic pull request whose pr_status says
//   ready_to_merge is merged by the hub (squash where allowed, at the head it checked). Jobs GitHub never ran there that the
//   project's required checks pass without (pr_status checks.not_run) block nothing; the merge note names them.
//
// draft.conflict      subject OWNER/REPO#N, data {repo, number, draft, revision, base, base_sha, source: pull|draft, head?, detail?}
//                     head: with source pull, the pull request's head GitHub said it of (none as an older hub recorded it)
// action.autopublish  subject OWNER/REPO#N, data {repo, number, draft, revision, why, published, pull_url?, kind?, sha?, error?, failure?, head?, unsettled?, by}
//                     failure: denied|transient|forbidden (publish.ts, Failure); head: the branch head a refusal was said of (#198);
//                     unsettled: what another revision had sent is not settled (#272)
// action.automerge    subject OWNER/REPO#N, data {repo, number, kind: pr, head, method?, sha?, error?, not_run?, by}
// review.delivered    subject OWNER/REPO#N, data {repo, number, head, task, role, verdict, event, url?, review?, error?}

const hub={token:'hub',scope:'hub'};
const clip=(s:string,n:number)=>s.length>n?s.slice(0,n)+'\n\n[…cut: the whole report is on the hub, task_get]':s;
export const reviewMarker=(head:string,task:number)=>`<!-- kinetic:review:${head} task:${task} -->`;
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;
const isBot=(u:any)=>u?.type==='Bot'||typeof u?.login!=='string'||u.login.endsWith('[bot]');

type Publisher={publishDraft:(repo:string,number:number,why:string,by:Record<string,unknown>,supersedes?:number[],o?:{own?:boolean})=>Promise<Record<string,unknown>>,
 refreshed:(d:Draft)=>Promise<({base_sha:string,overlap?:string[],upstream?:string}&Merged)|null>,
 // publish.ts: a revision compared with the one approved before it (revision-compare.ts), or null when none was.
 compared?:(d:Draft,n:number)=>Promise<Comparison|null>,
 // publish.ts: a publication whose answer was lost recorded, nothing written, or the lead told of tries spent with no one told;
 // refused for the App's permissions and other ones granted since (both known).
 recover?:(draft:number)=>Promise<{recorded:boolean,head?:string}>,regranted?:(d:Draft,n:number)=>Promise<boolean>};

// Whether the hub publishes a ready draft itself (the hub's own switch aside): the project's autopublish on, the
// project active, every role its rules require approved the current revision, and it is not the first publication of
// a consolidation (drafts.ts, pinned), nor a draft refused more rounds that is not to be published as it is (drafts.ts,
// handsOff). draft.ready says it (autopublish), so the lead knows the event needs nothing
// from it; otherwise the lead decides.
export function willAutopublish(db:Rdb,repo:string,s:{ready:boolean,state?:string,consolidation?:unknown,disposition?:{choice?:string},required_roles:string[],verdicts:{role:string,verdict:string|null,current:boolean}[]}){
 if(!s.ready||!s.required_roles.length||isPaused(db,repo)||!settingsOf(db,repo).autopublish)return false;
 if(s.consolidation&&s.state==='open'||s.disposition&&s.disposition.choice!=='publish')return false;
 return s.required_roles.every(r=>s.verdicts.some(v=>v.current&&v.verdict==='approve'&&v.role===r));
}

// What a round that brings a draft up to its base is told: where it starts, and each place both sides changed.
export function refreshText(revision:number,base:string,m:{base_sha:string,conflicts:Conflict[],marked?:string[]},more:boolean){
 const what:Record<Conflict['what'],string>={content:'both changed the same lines: marked in the file',
  sections:`the draft's lines, marked in the file, would land under another heading than the draft put them under, or both added the same section`,
  'deleted-in-base':`${base} no longer has it: the draft's version is in your checkout; move its change to where the code went, or delete it`,
  'changed-in-base':`the draft deletes it and ${base} changed it since: it is there as ${base} has it; delete it if that is still right`,
  'not-text':`it is not text to merge (a binary file or a link): it is there as ${base} has it; redo the draft's change to it if it is still needed`,
  'both-added':`both added it: ${base}'s and the draft's content differ`};
 const at=m.conflicts.map(c=>`- ${c.path}: ${what[c.what]}`);
 return [`## Bring the draft up to its base`,'',
  `The draft conflicted with ${base}. Your checkout is ${base} at ${m.base_sha} with draft revision ${revision} already merged into it: do not merge or rebase anything yourself.`+
  (at.length?` Resolve these, keeping what ${base} changed and what the draft changes:`:' It merged without a conflict here, though GitHub reported one: check that the result holds.'),
  ...at,
  // Taking out the markers alone would leave the draft's lines in text the base has released since (#332).
  ...m.conflicts.some(c=>c.path===changelog&&(c.what==='content'||c.what==='sections'))?['',`In ${changelog}, keep ${base}'s text as it is at ${m.base_sha}, byte for byte: every section, heading and line of it. `+
   `Put only the draft's own lines back, under the heading the draft had them under; where ${base} has renamed that heading or no longer has it, add the heading again where new entries go, above the section it became. `+
   `Drop the draft's edits to lines that are in another section of ${base} now. Then \`git diff ${m.base_sha} -- ${changelog}\` shows the draft's own lines added, and nothing else.`]:[],
  ...(m.marked?m.marked.length:at.length)?['',`Where present, conflict markers are \`<<<<<<< ${oursLabel(revision)}\`, \`=======\`, \`>>>>>>> ${base}\`; leave no marker behind.`]:[],
  '',`Then run the tests.${more?'':' Change nothing else: this round only brings the draft up to the current base.'}`].join('\n');
}

// What the design task of a draft whose rounds are spent is told, and what the writers after it are.
export const reapproachText=(revision:number,why:string)=>[`## Settle another approach`,'',
 `The change drafted for this issue used its writer rounds at revision ${revision}. ${why} The reviews that refused it are in your context, and your checkout has the draft.`,'',
 'Find why each fix brought the next finding: the common cause, not the latest symptom. Then settle one approach that removes it, which may be smaller than the draft, replace it, or solve several related issues at one place.',
 'Say which parts of the draft to keep and which to throw away, the smallest change that is right, what stays out of scope, and the acceptance tests. A finding that predates the change or goes past the issue is out of scope: name it.','',
 'A writer starts from your report by itself and nobody is waited for: choose, and do not ask people to.'].join('\n');
export const approachText=(task:number)=>`## Another approach\n\nThe earlier approach used its rounds. Follow the one settled in task ${task} (in your context), and throw away what it says to of the draft instead of patching it further.`;

export function pipeline(store:Store,coord:Coordinator,o:{rules:Rules,drafts:Drafts,publish:Publisher,prs:PrStatusApi|null,items:ProjectItems|null,
 autopublish?:boolean,delivery?:boolean,checksSettled?:(repo:string,number:number)=>Promise<void>,log?:(line:Record<string,unknown>)=>void,
 // Pushes the hub's notes to the running attempts they are for, once committed (rooms.ts, push): the integration requests
 // and the comparisons of refreshed revisions.
 push?:(notes:Noted[])=>boolean}){
 const kg=graph(store);
 const {db}=store,{rules,drafts}=o,log=o.log??(()=>{});
 const autopublishOn=o.autopublish!==false,deliveryOn=o.delivery!==false;
 const work=new Set<Promise<unknown>>(),chains=new Map<string,Promise<unknown>>();
 // One thing at a time per item: its reads of GitHub and the hub's writes never interleave.
 function serial(key:string,f:()=>Promise<unknown>){
  const p=(chains.get(key)??Promise.resolve()).then(f).catch(e=>log({level:'error',job:'pipeline',key,error:String((e as Error)?.message??e).slice(0,300)}));
  chains.set(key,p);work.add(p);
  void p.finally(()=>{work.delete(p);if(chains.get(key)===p)chains.delete(key)});
  return p;
 }
 const k=(repo:string,number:number)=>`${repo.toLowerCase()}#${number}`;
 const held=(repo:string,number:number)=>db.exists('pr_hold',{repo:repo.toLowerCase(),number});
 // The events of a type (on a subject), their data read, newest first.
 const eventsOf=(type:string,subject?:string)=>db.find<{seq:number,data:string}>('event',subject===undefined?{type}:{type,subject},{order:[['seq','desc']],cols:['seq','data']}).map(e=>({seq:e.seq,data:JSON.parse(e.data) as Record<string,any>}));
 // A question to people in the item's room nobody answered (as backlog.ts reads it).
 // except: the question about the draft's rounds; with it, none of the hub's about the draft count: a round that
 // only brings it up to its base takes no writer round, and waits for its own question by itself (advance).
 const asked=(repo:string,number:number,except?:number)=>{
  const ms=eventsOf('room.message',itemRoom(repo,number));
  // Messages with a reply (settle.ts, repliedTo): the lead's own word under a question, not given as its answer, is none,
  // nor that of somebody who does not decide it.
  const replied=new Set<number>();
  for(const r of ms)if(typeof r.data.reply_to==='number'&&r.seq>r.data.reply_to&&r.data.undecided!==true&&!((r.data.from?.scope??'')==='lead'&&!['answer','approval.reply'].includes(r.data.kind??'message')))replied.add(r.data.reply_to);
  return ms.some(q=>(except===undefined||(q.seq!==except&&q.data.about==null))&&q.data.kind==='question'&&!nonBlocking.has(q.data.about)
   &&Array.isArray(q.data.mentions)&&q.data.mentions.some((m:unknown)=>m!=null&&m!=='lead'&&m!=='brain'&&m!=='advisor')&&!replied.has(q.seq));
 };
 const say=(emit:Emit,repo:string,number:number,text:string)=>{
  const room=itemRoom(repo,number);
  createRoom(emit,store,room,false);
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text,mentions:[]},false);
 };
 // Something the lead has to know about the draft's round: said once per draft, revision and about.
 const tell=(d:Draft,revision:number,text:string,about='round-brief')=>{
  const room=itemRoom(d.repo,d.number);
  if(eventsOf('room.message',room).some(m=>m.data.about===about&&m.data.draft===d.id&&m.data.revision===revision))return;
  store.write(emit=>{
   createRoom(emit,store,room,false);
   emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text,mentions:['lead'],about,draft:d.id,revision},false);
  });
 };
 const pullOf=(d:Draft)=>Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1]);
 // What a drawn supersedes edge says replaces the draft's pull request (#351): while one does, whatever became of the
 // replacement, the hub brings the draft up to its base by no round of its own. Unlinking the edge ends it; a round
 // someone gives (item_give) is theirs and opens as ever. Never read from a hold's reason or any other text.
 const supersededBy=(d:Draft):Replacement[]=>{const pull=pullOf(d);return pull?kg.supersededBy(d.repo,pull):[]};

 // ---- Rounds on a draft: draft.changes and draft.conflict ----

 // Scope changes to the hub or the affected project. The status read itself resolves overrides,
 // switches and filters; retry it if the rules changed while it was awaiting those requirements.
 const ruleUpdates=new Map<string,number>();
 const ruleVersion=(d:Draft)=>Math.max(ruleUpdates.get('')??0,ruleUpdates.get(d.repo.toLowerCase())??0);
 // The required reviews at the current revision that asked for changes, once none of them runs there.
 async function changesAt(d:Draft){
  let at=ruleVersion(d),s=await drafts.status(d.repo,d.number);
  while(at!==ruleVersion(d)){
   at=ruleVersion(d);
   s=await drafts.status(d.repo,d.number);
  }
  if(!s||s.draft!==d.id||!s.required_roles.length)return null;
  if(s.running.some(r=>!isWriter(r.role)&&r.revision===s.revision&&s.required_roles.includes(r.role)))return null;
  const against=s.verdicts.filter(v=>v.current&&v.verdict==='changes'&&s.required_roles.includes(v.role));
  return against.length?{at,revision:s.revision,tasks:against.map(v=>({role:v.role,task:Number(v.task),attempt:db.get<{attempts:number}>('task',{id:Number(v.task)},{cols:['attempts']})?.attempts}))}:null;
 }
 // Whether what GitHub said of the draft's pull request at head is about revision n: n is what Kinetic last wrote
 // there, and head is that commit (a credit or breaking-change commit on top is a head of its own). An older head, or
 // one Kinetic did not write, says nothing of n (#194). A head not known counts only while the pull request has had no
 // other from Kinetic than its first.
 function seesRevision(d:Draft,n:number,head:string|null|undefined){
  // Its push landed and is not recorded yet: GitHub names the commit.
  if(head&&d.pending_rev===n&&head===d.pending_sha)return true;
  if(d.state!=='published'||d.published_rev!==n)return false;
  if(head&&d.pushed_sha)return head===d.pushed_sha;
  const put=eventsOf('draft.published',`${d.repo}#${d.number}`).filter(e=>e.data.draft===d.id);
  return put.length<=1&&(put[0]?.data.sha??null)===d.pushed_sha;
 }
 type Found={base:string,base_sha:string,source:string,head?:string,detail?:string,revision:number};
 // The conflicts found that stand for the current revision, newest first: the hub's own, and GitHub's at its head.
 const conflictsAt=(d:Draft,n:number)=>eventsOf('draft.conflict').map(e=>e.data as Found&{draft:number})
  .filter(c=>c.draft===d.id&&c.revision===n&&(c.source!=='pull'||seesRevision(d,n,c.head)));
 // The conflict found at the current revision and not given to a round yet.
 function conflictAt(d:Draft):Found|null{
  const rev=latestRevision(db,d.id);
  return rev?conflictsAt(d,rev.n)[0]??null:null;
 }
 // The other approach of a draft whose writer rounds are spent (drafts.ts, rethink): a design task on it, with the reviews that
 // refused it, and once that is done a new start (drafts.restart). No approach to be had sets the draft aside. Nobody is waited for.
 async function reapproach(d:Draft,rev:Revision,why:string,blocked?:()=>boolean){
  const had=db.get<{id:number,state:string}>('task',{draft:d.id,draft_rev:rev.n,role:'design',parent:null},{order:[['id','desc']],cols:['id','state']});
  if(had){
   if(had.state==='done')drafts.restart(d,had.id);
   else if(!['open','assigned','waiting'].includes(had.state))drafts.setAside(d,`Its design (task ${had.id}) ended without another approach. ${why}`);
   return;
  }
  const opening=rules.draftItem(d,rev).opening;
  if(!opening)return;
  if(!coord.role('design',d.repo)){drafts.setAside(d,`The project has no design role to settle another approach. ${why}`);return}
  const reviews=db.find<{id:number,role:string,draft_rev:number}>('task',{draft:d.id,credit_selection:null,parent:null,state:'done',verdict:'changes'},{order:[['id','desc']],cols:['id','role','draft_rev']}).slice(0,4);
  let context:ContextEntry[]=[];
  try{context=await resolveContext(db,null,reviews.map(t=>({kind:'task' as const,task:t.id,note:`the ${t.role} of revision ${t.draft_rev} that asked for changes`})) as any)}
  catch(e){log({level:'warn',job:'pipeline',draft:d.id,context:String((e as Error)?.message??e).slice(0,200)})}
  store.write(()=>{
   const now=draftById(db,d.id)!,pull=pullOf(now);
   if(now.state==='closed'||!drafts.rethinking(now)||coord.liveTasks(d.repo,d.number).length||blocked?.()||isPaused(db,d.repo)||held(d.repo,d.number)||workHeld(db,kg,d.repo,d.number,...pull?[pull]:[]))return;
   const t=coord.open({...opening,role:'design',...context.length?{context}:{}}),by={token:'pipeline',scope:'lead' as const};
   coord.instruct(t.id,reapproachText(rev.n,why),{by});
   coord.explain(t.id,`the writer rounds of draft revision ${rev.n} are spent: another approach, once`,by);
  });
 }
 // Gives the draft its next round where one is due and nothing stands in the way.
 async function advance(id:number,blocked?:()=>boolean){
  const d=draftById(db,id);
  if(!d||d.state==='closed')return;
  const rev=latestRevision(db,d.id);
  if(!rev)return;
  const rethink=drafts.rethinking(d);
  if(rethink)return reapproach(d,rev,rethink.why,blocked);
  // A writer from this revision already, whatever became of it (a person may have withdrawn it): the round for its
  // reviews was given. One that started on a newer base was to bring it up to date (tried: the latest).
  const writers=db.find<{id:number,role:string,ref:string,state:string}>('task',{draft:d.id,draft_rev:rev.n,parent:null},{order:'id',cols:['id','role','ref','state']}).filter(t=>isWriter(t.role));
  const tried=writers.filter(t=>t.ref!==d.base_ref).at(-1);
  // Refused more rounds: what the reviews ask for is no round's until a newer revision (disposition.ts); one that only
  // brings the draft up to its base goes on once it is published as it is.
  // A superseded draft's conflict gives no round; a round for its reviews' changes still opens, on its own base.
  // Nor does its author's answer, refused again: the lead decides between the two (backlog.ts).
  const requested=writers.length||writerStopped(db,d,false)||onlyAnswered(db,d.id)?null:await changesAt(d),conflict=supersededBy(d).length?null:conflictAt(d);
  // A consolidation can disqualify individual reviews without changing their task rows.
  const eligible=(selection:typeof requested,now:Draft)=>{
   if(!selection||selection.revision!==rev.n||selection.at!==ruleVersion(d))return null;
   const mark=pinned(db,now);
   const tasks=selection.tasks.filter(({task,attempt})=>countsForReview(mark,task)&&db.exists('task',{id:task,draft:d.id,draft_rev:rev.n,state:'done',verdict:'changes',attempts:attempt??-1,stale_at:null}));
   return tasks.length?{...selection,tasks}:null;
  };
  let changes=eligible(requested,draftById(db,d.id)!);
  // Another approach settled at this revision starts a writer whatever spent the rounds, a review or the checks.
  const approach=drafts.approach(d),starts=!!approach&&approach.revision===rev.n&&!writers.length&&!writerStopped(db,d,false);
  if(!changes&&!conflict&&!starts)return;
  let refresh:({base_sha:string}&Merged)|null=null;
  const still=()=>{
   const now=draftById(db,d.id)!;
   // Only GitHub says so, of a head that is not the revision's any more.
   if(!changes&&refresh&&!refresh.conflicts.length&&!seesRevision(now,rev.n,conflict!.head))return false;
   if(now.state==='closed'||latestRevision(db,d.id)!.n!==rev.n||coord.liveTasks(d.repo,d.number).length)return false;
   if(changes&&eligible(changes,now)?.tasks.length!==changes.tasks.length)return false;
   // Superseded while GitHub was read.
   if((refresh||!changes&&!starts)&&supersededBy(now).length)return false;
   if(blocked?.()||isPaused(db,d.repo)||held(d.repo,d.number))return false;
   // Review completions and conflict retries can both advance outside auto-fill.
   const pull=pullOf(now);
   if(workHeld(db,kg,d.repo,d.number,...pull?[pull]:[]))return false;
   if(writerStopped(db,now,!changes&&!starts))return false;
   // Only bringing it up to its base is no writer round: an open question about rounds does not hold it.
   // One answered with "No more rounds" for an earlier revision holds nothing either: the round asks what becomes of this one.
   return changes||starts?!asked(d.repo,d.number):!asked(d.repo,d.number,now.question??0);
  };
  if(!still())return;
  // The revision merged into its base branch as that is now: where the round starts, so its revision is
  // against that commit and the draft moves there. No conflict there any more (or none but the older,
  // stricter check's): nothing to do, unless GitHub says the pull request has one.
  const merged=conflict?await o.publish.refreshed(d):null;
  // Required roles may change while reading GitHub. Drop stale reviews, not the independent conflict.
  if(conflict&&!writers.length){
   const current=writerStopped(db,draftById(db,d.id)!,false)?null:await changesAt(d);
   changes=eligible(current,draftById(db,d.id)!);
  }
  refresh=merged&&merged.base_sha!==d.base_ref&&(merged.conflicts.length||merged.patch.trim()&&conflict!.source==='pull')?merged:null;
  if(!changes&&!refresh&&!starts||!still())return;
  if(refresh&&tried){
   // Withdrawn by someone: not again at that base. Ended without a revision: again only on someone's word.
   if(tried.state==='cancelled'||tried.state==='superseded'){if(tried.ref===refresh.base_sha)return}
   else{
    const again=drafts.refreshAgain(tried.id);
    if(again===undefined)drafts.askRefresh(d,tried,conflict!.base);
    if(!again)return;
   }
  }
  const triggers=[...changes||starts?['draft.changes']:[],...refresh?['draft.conflict']:[]];
  if(!rules.wants(d.repo,triggers))return;
  const item=rules.draftItem(d,rev);
  if(!item.opening)return;
  // What the round's writer is given, all of it with the opening, so that its first assignment (and every retry) has it
  // and nothing reaches it later as a message: the round's own section, then the rule and the draft's brief as its
  // latest writer had it (with any replacement or addition, never an earlier round's section). The reviews that
  // asked for changes as its context, those of this revision only, then the evidence last selected for the draft's writer
  // (draftEvidence), as it was saved then: never read again, so a source changed or gone since is no matter.
  const parts:string[]=[];
  let reviews:ContextEntry[]=[];
  if(changes){
   try{reviews=await resolveContext(db,null,changes.tasks.map(x=>({kind:'task' as const,task:x.task,note:`the ${x.role} of revision ${changes.revision} that asked for changes`})) as any)}
   catch(e){
    // Never a round without the reviews it is about.
    log({level:'warn',job:'pipeline',draft:d.id,context:String((e as Error)?.message??e).slice(0,200)});
    tell(d,rev.n,`The hub could not attach the reports of the reviews of revision ${rev.n} that asked for changes (${String((e as Error)?.message??e).slice(0,200)}), so it opened no round for them. @lead: give the round yourself (item_give fix with those reviews as context).`);
    return;
   }
   const names=changes.tasks.map(x=>x.role+' (task '+x.task+')').join(', ');
   const title='## Changes the reviews asked for\n\nReviews of draft revision '+changes.revision+' asked for changes: '+names+'. ';
   // Never use more room than the previous guidance (162 bytes), even on legacy nodes.
   let advice='Read full findings; fix or explain each. Keep fixes. If cut, ask @lead.';
   for(const [i,entry] of reviews.entries()){
    if(!reportCut(entry))continue;
    const task=changes.tasks[i]!.task,at=reportFor(db,task,task);
    if(!at)continue;
    const next=advice+'\nroom_read '+JSON.stringify({room:at.room,since:at.seq-1,limit:1});
    if(Buffer.byteLength(next)<=162)advice=next;
   }
   parts.push(title+advice);
  }
  if(approach&&(changes||starts)){
   try{reviews=[...reviews,...await resolveContext(db,null,[{kind:'task',task:approach.rethink,note:'the approach settled after the earlier one used its rounds'}] as any)]}
   catch(e){log({level:'warn',job:'pipeline',draft:d.id,context:String((e as Error)?.message??e).slice(0,200)})}
   parts.push(approachText(approach.rethink));
  }
  if(refresh){
   parts.unshift(refreshText(rev.n,conflict!.base,refresh,changes!==null||starts));
   if(changes)parts.push(`The reviews were on ${d.base_ref}. Address their findings on the current checkout at ${refresh.base_sha}.`);
  }
  const eligibleInstructions=await rules.writerInstructions(item,triggers);
  const evidence=roundEvidence(db,d,rev.n,reviews),{related}=evidence;
  const recovered=draftBrief(db,d.id);
  const brief={text:recovered.text,from:recovered.from};
  // The rules' own instructions for the writer go with them (rules.ts); what would not fit is refused whole, never cut.
  const sizeWith=(...more:string[])=>Math.max(0,...[undefined,...eligibleInstructions].map(r=>Buffer.byteLength(writerInstructions(brief.text,brief.from,[...parts,...more].join('\n\n'),r).instructions)));
  const size=sizeWith();
  if(size>limits.instructions){
   if(refresh&&Buffer.byteLength(refreshText(rev.n,conflict!.base,refresh,true))>limits.instructions){
    tell(d,rev.n,`The hub opened no round for revision ${rev.n} of this draft: the refresh alone exceeds ${limits.instructions} bytes even with an empty brief. The hub cuts none of the conflicting paths. @lead: item_give fix cannot fit either. Ask a maintainer to resolve the conflicts.`);
    return;
   }
   tell(d,rev.n,`The hub opened no round for revision ${rev.n} of this draft: its writer's instructions (those of task ${brief.from}, the rule's and the round's) would be ${size} bytes, over the ${limits.instructions} a task takes, and the hub cuts none of them. @lead: give the round yourself (item_give fix) with shorter instructions; the draft's later rounds carry those.`);
   return;
  }
  // The entries past a task's ten are named in the room that is left, down to a count, and never keep a round from opening:
  // without room for that either, only the lead is told of them (below).
  const {context,notice,lead}=roundContext(related,rev.n,text=>sizeWith(text)<=limits.instructions);
  if(notice)parts.push(notice);
  if(recovered.unattributed.length)tell(d,rev.n,`The round for revision ${rev.n} of this draft carries the draft's brief without the instructions of task${recovered.unattributed.length===1?'':'s'} ${recovered.unattributed.join(', ')}: ${recovered.unattributed.length===1?'it was':'they were'} opened before the hub kept a draft's brief, and the hub cannot tell which of ${recovered.unattributed.length===1?'its':'their'} instructions are the lead's and which an earlier round's, so it carries none of them (they stay on ${recovered.unattributed.length===1?'that task':'those tasks'}). @lead: if the round's writer needs any of them, give them to it (task_instruct); its later rounds carry them.`,'round-brief-unattributed');
  const round:RuleItem={...item,opening:{...item.opening,brief,round:parts.join('\n\n'),...context.length?{context}:{},...refresh?{refresh:{revision:rev.n,ref:refresh.base_sha,patch:refresh.patch,marked:refresh.marked??[],only:!changes&&!starts}}:{}}};
  const fired=await rules.fire(triggers,round,()=>still()?round:null);
  const opened=fired.flatMap(x=>x.opened.map(Number)).map(t=>coord.task(t)).filter((t):t is Task=>!!t&&isWriter(t.role));
  if(opened.length){
   const writer=opened.map(t=>`task ${t.id}`).join(', ');
   if(lead)tell(d,rev.n,lead(writer),'round-evidence');
   if(evidence.unclear.length)tell(d,rev.n,`The round for revision ${rev.n} of this draft (${writer}) carries no related work selected for earlier writers: an older hub did not record whether task${evidence.unclear.length===1?'':'s'} ${evidence.unclear.join(', ')} cleared it. @lead: if it needs any, give it the list (task_instruct context, or [] for none); its later rounds carry that.`,'round-evidence-unclear');
  }
  if((changes||starts)&&!opened.length&&fired.some(x=>x.skipped.some(s=>s.reason==='rounds')))
   drafts.ask(draftById(db,d.id)!,`The required reviews of revision ${rev.n} asked for changes, and the built-in pipeline wants a fix round for them.`);
 }
 // A conflict found: recorded once per (draft, revision, base head), then a round where one may open.
 function conflicted(d:Draft,base:string,base_sha:string,source:'pull'|'draft',o:{detail?:string,head?:string|null}={}){
  const rev=latestRevision(db,d.id),{detail,head}=o;
  if(!rev||conflictsAt(d,rev.n).some(c=>c.base_sha===base_sha))return;
  // Refused more rounds and not to be published as it is, it gets no round for it: said so, with who acts next.
  // Set aside: worth one more round, which starts once this is over (serial) and finds the conflict recorded.
  if(dispositionOf(db,d)?.choice==='set-aside'&&drafts.revive(d,`${base} at ${base_sha.slice(0,12)} changed the same code.`)){
   store.write(emit=>emit('draft.conflict',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:rev.n,base,base_sha,source,...head?{head}:{},...detail?{detail}:{}},false));
   return;
  }
  const x=writerStopped(db,d,true)?dispositionOf(db,d):null;
  const by=supersededBy(d);
  store.write(emit=>{
   emit('draft.conflict',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:rev.n,base,base_sha,source,...head?{head}:{},...detail?{detail}:{}},false);
   say(emit,d.repo,d.number,`The draft's revision ${rev.n} conflicts with ${base} at ${base_sha.slice(0,12)}${source==='pull'?` (${d.pull_url})`:''}${detail?`: ${detail}`:''}. `+
    (by.length?`The hub gives it no round by itself while ${by.map(r=>replacementText(r,d.repo)).join(', ')} supersede${by.length===1?'s':''} its pull request #${pullOf(d)} (graph supersedes); a fix given by hand (item_give) starts on the newer base.`
     :x?`The hub gives no round to bring it up to date${x.choice?'':' unless it is to be published as it is'}: ${x.choice?decisionSaid(x):'what becomes of the draft is undecided'}. Next: ${actsNext(x,whereOf(db,d))}.`
     :'The hub gives a round to bring it up to date as soon as nothing else runs on it; it is not one of the draft\'s writer rounds.'));
  });
 }
 // A draft's base moved, or the draft has a new revision: does it merge into its base as that is now?
 async function checkBase(id:number){
  const d=draftById(db,id);
  if(!d||d.state==='closed'||!d.base||!rules.wants(d.repo,['draft.conflict']))return;
  const n=latestRevision(db,d.id)?.n,r=await o.publish.refreshed(d);
  // A revision made meanwhile is not the one merged here: it has its own check (draft.revised).
  if(n===undefined||latestRevision(db,d.id)?.n!==n)return;
  observe(draftById(db,d.id)!,n,r);
  if(!r?.conflicts.length)return;
  conflicted(draftById(db,d.id)!,d.base,r.base_sha,'draft',{detail:r.conflicts.map(c=>c.path).join(', ').slice(0,300)});
 }
 // What the base check saw (#372, integration-evidence.ts): the base's head commit and the revision's paths it changed
 // too, or that it could not be read, recorded once per revision, commit and overlap. A clean merge is no test result:
 // where the overlap is not empty and no review reported checks on that integration, the reviewers at work on the
 // revision are asked for the affected checks there (requestIntegration). Nothing here blocks or opens work.
 function observe(d:Draft,n:number,r:({base_sha:string,overlap?:string[],upstream?:string}&Merged)|null){
  const commit=r?.base_sha??null,all=commit===null?[]:[...r!.overlap??[]].sort();
  // The digest covers every overlapping path; only the list kept is bounded.
  const upstream=commit===null||!all.length?'':createHash('sha256').update(r!.upstream??all.join('\n')).digest('hex').slice(0,16);
  const overlap=all.slice(0,maxOverlap),more=all.length-overlap.length;
  const before=lastObservation(db,d);
  if(!observed(db,d,{revision:n,commit,overlap,upstream}))return;
  const parent=latestRevision(db,d.id)?.base_ref??d.base_ref;
  store.write(emit=>emit('draft.base_observed',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:n,parent,base:d.base,commit,overlap,...more?{more}:{},upstream,conflicts:r?r.conflicts.length:null},false));
  for(const t of coord.liveTasks(d.repo,d.number))requestIntegration(t.id);
  // The code a draft set aside changes is not what it was: worth one more round. A conflict is told with its own words (conflicted).
  if(upstream&&!r?.conflicts.length&&upstream!==(before?.revision===n?before.upstream:'')&&dispositionOf(db,d)?.choice==='set-aside')
   drafts.revive(d,`${d.base} at ${commit!.slice(0,12)} changed the same files (${overlap.slice(0,3).join(', ')}).`);
 }
 // A review at work on a draft's latest revision, asked once per attempt and upstream content at the overlap for checks on
 // the clean integration into the base commit last observed: the note is pushed to its running attempt (rooms.push), as
 // the lead's instructions are. A conflicting merge is no clean one: its own round comes first, and nobody is asked.
 function requestIntegration(id:number){
  const t=coord.task(id);
  if(!t||t.parent!==null||t.kind!=='issue'||t.draft==null||isWriter(t.role)||!['assigned','waiting'].includes(t.state))return;
  const d=draftById(db,t.draft),rev=d&&latestRevision(db,d.id),x=d&&lastObservation(db,d);
  if(!d||!rev||!d.base||t.draft_rev!==rev.n||!x||x.revision!==rev.n||!x.commit||!x.overlap.length||x.conflicts!==0)return;
  const parent=rev.base_ref??t.ref;
  if(x.commit===parent||integrationReported(db,d,x))return;
  const running=db.get<{n:number,node:string}>('attempt',{task:t.id,outcome:null},{cols:['n','node']});
  if(!running)return;
  // Asked already, this attempt, about this commit or another with the same content at the overlap (only other paths moved).
  const same=sameUpstream(db,d,x),room=itemRoom(d.repo,d.number);
  if(eventsOf('room.message',room).some(m=>m.data.about==='integration-check'&&m.data.task===t.id&&(m.data.attempt??running.n)===running.n&&m.data.revision===rev.n&&same.has(m.data.commit)))return;
  const message=store.write(emit=>{
   createRoom(emit,store,room,false);
   return emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[`agent:${t.id}`],task:t.id,about:'integration-check',draft:d.id,revision:rev.n,attempt:running.n,commit:x.commit,
    text:integrationRequest({task:t.id,revision:rev.n,parent,base:d.base!,commit:x.commit!,overlap:x.overlap,more:x.more})},false);
  });
  o.push?.([{to:{task:t.id,attempt:running.n,node:running.node},message}]);
 }
 // GitHub says the draft's pull request, at head, conflicts with its base: the base's head, as GitHub has it. Said of
 // another head than the current revision's, it is no conflict of the revision: the hub merges that itself.
 async function pullConflict(id:number,head:string|null=null){
  const at=()=>{const d=draftById(db,id),rev=d&&latestRevision(db,d.id);return d&&rev&&seesRevision(d,rev.n,head)?d:null};
  const d=draftById(db,id);
  if(!d||d.state!=='published'||!d.base||!o.items||!rules.wants(d.repo,['draft.conflict']))return;
  if(!at())return checkBase(id);
  const r=await o.items.call(d.repo,'GET',`/git/ref/heads/${d.base}`);
  const sha=record(record(r.body)?.object)?.sha;
  if(r.status!==200||typeof sha!=='string')return;
  // The draft may have moved on while GitHub was read.
  const now=at();
  if(now)conflicted(now,d.base,sha,'pull',{head});else await checkBase(id);
 }
 // The conflict pr.status last told of, where it is at the current revision's head: told before the hub had recorded
 // its own push of that head, or while the hub was down, or kept by an older hub without the head.
 async function lastTold(id:number){
  const d=draftById(db,id),rev=d&&latestRevision(db,d.id),pull=d&&pullOf(d),told=pull?o.prs?.told(d.repo,pull):null;
  if(rev&&told?.head&&told.blockers.includes('conflicts')&&seesRevision(d!,rev.n,told.head))await pullConflict(id,told.head);
 }
 // A pull request that supersedes a draft's pull request (graph supersedes) closed: the lead is told once, in the draft's
 // issue room, naming both. The supersession stands, merged or not, until the edge is unlinked: the hub closes and
 // releases nothing. Once per closing: a closing told again (a webhook delivered twice) says nothing new.
 function replacementClosed(repo:string,number:number,merged:boolean){
  for(const o of kg.supersedes(repo,number)){
   const d=draftOfPull(db,o.repo,o.number);
   if(!d)continue;
   const room=itemRoom(d.repo,d.number),about='superseded-closed',outcome=merged?'merged':'closed';
   const reopened=db.find<{seq:number,data:string}>('event',{type:'item.opened',subject:ci(`${repo}#${number}`)},{order:[['seq','desc']],cols:['seq','data']}).find(e=>JSON.parse(e.data).action==='reopened')?.seq??0;
   // Older notices identify the source in the qualified unlink instruction, even for a local replacement.
   const source=repo.toLowerCase();
   if(eventsOf('room.message',room).some(({seq,data:m})=>seq>reopened&&m.about===about&&m.pull===o.number&&m.replacement===number&&m.outcome===outcome&&
    (m.replacement_repo?m.replacement_repo.toLowerCase()===source:String(m.text).toLowerCase().includes(`unlink {from: "${source}#${number}"`))))continue;
   const them=`${repo.toLowerCase()===d.repo.toLowerCase()?'':repo}#${number}`,ours=`#${o.number}`;
   const unlink=`unlink {from: "${repo}#${number}", to: "${o.repo}#${o.number}", kind: "supersedes"}`;
   const text=merged
    ?`@lead ${them}, which supersedes this draft's pull request ${ours} (graph supersedes), was merged. ${ours} stays as it is: the hub gives it no conflict round by itself and closes or releases neither. Close ${ours} if ${them} carried its work; to have its ordinary rounds again, ${unlink}.`
    :`@lead ${them}, which supersedes this draft's pull request ${ours} (graph supersedes), was closed without merging. The supersession stands: the hub gives ${ours} no conflict round by itself and closes or releases neither. To have its ordinary rounds again, ${unlink}: the hub then looks at ${ours} afresh. A fix you give yourself (item_give) opens meanwhile.`;
   store.write(emit=>{
    createRoom(emit,store,room,false);
    emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text,mentions:['lead'],about,draft:d.id,pull:o.number,replacement:number,replacement_repo:source,outcome},false);
   });
  }
 }
 // Auto-fill's conflict step on a draft (backlog.ts): the same round, never one on the draft's old base. The task opened, or null.
 async function refresh(repo:string,number:number,blocked?:()=>boolean):Promise<Task|null>{
  const d=liveDraft(db,repo,number);
  if(!d)return null;
  let t:Task|null=null;
  await serial(`draft:${d.id}`,async()=>{
   // The conflict as pr_status has it now (what it kept may be from before a push), with the head it is about; not
   // readable, or none any more: the hub's own merge.
   const pull=pullOf(d),s=pull?await o.prs?.get(d.repo,pull,true).catch(()=>null):null;
   await (s?.blockers.some(b=>b.kind==='conflicts')?pullConflict(d.id,s.head.sha):checkBase(d.id));
   await advance(d.id,blocked);
   t=coord.liveTasks(d.repo,d.number).find(x=>isWriter(x.role))??null;
  });
  return t;
 }
 // A manual writer starts on the newer base for a known conflict, or by explicit request.
 async function startOf(repo:string,number:number,revision?:number):Promise<Refresh|null>{
  const d=liveDraft(db,repo,number)??draftOfPull(db,repo,number),rev=d&&latestRevision(db,d.id);
  if(!d?.base||!rev)return null;
  if(revision===undefined?!conflictAt(d):rev.n!==revision)return null;
  const m=await o.publish.refreshed(d);
  if(!m||revision===undefined&&!m.conflicts.length)return null;
  if(revision!==undefined&&(m.base_sha===d.base_ref||!/^[0-9a-f]{40}$/.test(m.base_sha)||Buffer.byteLength(m.patch)>limits.patch))return null;
  const text=m.conflicts.length?refreshText(rev.n,d.base,m,true):
   `Your checkout is ${d.base} at ${m.base_sha} with draft revision ${rev.n} merged cleanly into it. Check the result and run the tests.`;
  return {revision:rev.n,ref:m.base_sha,patch:m.patch,marked:m.marked??[],only:false,round:text};
 }

 // ---- Auto-publish ----

 // start: the sweep at start, the only one that tries again a publication GitHub refused for the App's permissions, once it
 // sees other permissions granted (#198), with every check of draft_publish. read: the head of the pull request's branch the
 // start read already (publish.ts, recover).
 async function autopublish(repo:string,number:number,start=false,read?:string){
  if(!autopublishOn)return;
  const d=liveDraft(db,repo,number);
  if(!d||isPaused(db,d.repo)||!settingsOf(db,d.repo).autopublish)return;
  // A first publication that started and failed is its task's own to try again (publish.ts: its timer, and the start, which
  // resume it while its tries last or GitHub's failure is transient), never a second try beside it here, on a release or at
  // start (#198). Its tries spent otherwise, or refused, it has a publish-refused blocker (drafts.ts). Not so a skip (a held
  // draft's too old, an older hub's): nothing resumes it, so it is published here, with every check of draft_publish; nor a
  // denial, tried here once at a start that sees other permissions granted.
  const last=latestRevision(db,d.id);
  if(d.state==='open'&&last&&d.pull_task===last.task){
   const error=db.get<{publish_error:string|null,pull_url:string|null}>('task',{id:last.task},{cols:['publish_error','pull_url']})?.publish_error;
   if(error!=null&&!error.startsWith('Skipped (')&&!error.startsWith(deniedPrefix))return;
  }
  const s=await drafts.status(d.repo,d.number);
  // A draft the rules want no review of is published by the lead, never unreviewed by the hub.
  if(!s)return;
  if(!willAutopublish(db,d.repo,s)){
   // Refused for the App's permissions, and nothing else in the way: tried once at a start that sees other permissions granted.
   const refused=s.blockers.length>0&&s.blockers.every(b=>b.kind==='publish-refused');
   if(!start||!refused||!willAutopublish(db,d.repo,{...s,ready:true})||!await o.publish.regranted?.(d,s.revision))return;
  }
  const subject=`${d.repo}#${d.number}`;
  const tries=eventsOf('action.autopublish',subject).filter(e=>e.data.draft===d.id&&e.data.revision===s.revision);
  // The latest try that published or was refused for someone's commit on the branch (#198): that commit is said once, whatever
  // failed between (a read answered 502); one the start read already is not read again.
  const prev=tries.find(e=>e.data.published||e.data.head)?.data;
  if(read&&prev&&!prev.published&&prev.head===read)return;
  const approved=s.verdicts.filter(v=>v.current&&v.verdict==='approve'&&s.required_roles.includes(v.role));
  const why=`every required review approved revision ${s.revision}: ${approved.map(v=>`${v.role} (task ${v.task})`).join(', ')}`;
  try{
   const from=db.get<{seq:number}>('event',{},{order:[['seq','desc']],cols:['seq']})?.seq??0;
   const r=await o.publish.publishDraft(d.repo,d.number,why,hub,[],{own:true});
   if(r.already)return;
   store.write(emit=>{
    emit('action.autopublish',subject,{repo:d.repo,number:d.number,draft:d.id,revision:s.revision,why,published:r.published===true,
    ...r.pull_url?{pull_url:r.pull_url}:{},...r.kind?{kind:r.kind}:{},...r.sha?{sha:r.sha}:{},...r.error?{error:r.error}:{},by:hub},false);
    // Refused for its base (#176): a person has to settle it. Once: a timer's try that was still running when this one
    // started has said it already (publish.ts, skip).
    const room=itemRoom(d.repo,d.number);
    if(!baseRefused.test(String(r.error??''))||eventsOf('room.message',room).some(m=>m.seq>from&&m.data.about===baseAbout))return;
    createRoom(emit,store,room,false);
    emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:baseRefusal(`revision ${s.revision} of this draft`,String(r.error)),mentions:['lead'],for:LEAD_WIRE,about:baseAbout,draft:d.id,revision:s.revision},false);
   });
  }catch(e){
   const error=String((e as Error)?.message??e).slice(0,300);
   // Refused because something changed since draft.ready (a hold, a new task, a consolidation mark): nothing to report.
   if(e instanceof Refused&&/is not ready at revision|is marked as a consolidation/.test(error))return;
   // Held or closed, or a writer started or finished a newer revision, while its try read GitHub (publish.ts): it stopped
   // before its next write. The release (#218), or that writer's end (#259), publishes what is ready then.
   if(e instanceof HeldRefused)return;
   // What failed (drafts.ts, Failure): refused by GitHub's own word, GitHub not answering, or of no known kind.
   const x=e as {failure?:string|null,head?:string,unsettled?:boolean},failure=x.failure??null,head=typeof x.head==='string'?x.head:null;
   // Refused for a commit on its branch the hub was refused for before: read, and nothing more to record or say.
   if(head&&prev&&!prev.published&&prev.head===head)return;
   // Refused while what a revision had sent before is not settled (publish.ts, reconcile; #272), at every start until it is: recorded
   // and said once for this revision. The publisher tells the lead what a person has to do.
   if(x.unsettled&&tries.some(e=>e.data.unsettled))return;
   store.write(emit=>{
    emit('action.autopublish',subject,{repo:d.repo,number:d.number,draft:d.id,revision:s.revision,why,published:false,error,...failure?{failure}:{},...head?{head}:{},...x.unsettled?{unsettled:true}:{},by:hub},false);
    // The App's permissions: said to the lead once with the refusal (publish.ts).
    if(failure==='denied')return;
    // Someone's commit on the branch: once per head.
    if(head)return say(emit,d.repo,d.number,`The hub could not publish revision ${s.revision} of this draft by itself: ${error}. @lead: this needs a decision (publish it with draft_publish once settled, or hold it with draft_hold).`);
    // Its tries spent on failures that are not transient (drafts.ts, triedOut, a publish-refused blocker): the lead told once.
    const now=draftById(db,d.id);
    if(failure!=='transient'&&now&&triedOut(db,now,s.revision))
     return tellOnce(db,store,emit,now,s.revision,failure==='forbidden'?forbiddenAbout:stuckAbout,(failure==='forbidden'?forbiddenNotice:stuckNotice)(s.revision,error));
    // Its one try after a denial, for other grants (drafts.ts, deniedAt), refused before any write: nothing tries it again.
    if(failure!=='transient'&&now&&deniedAt(db,now,s.revision))
     return say(emit,d.repo,d.number,`The hub could not publish revision ${s.revision} of this draft by itself: ${error}. It does not try again by itself. @lead: publish it with draft_publish once settled, or hold it with draft_hold.`);
    say(emit,d.repo,d.number,`The hub could not publish revision ${s.revision} of this draft by itself: ${error}. It tries again at its next start${failure==='transient'?'':`, ${maxTries} times in all`}; draft_publish does it now.`);
   });
   log({level:'warn',job:'pipeline',autopublish:subject,error});
  }
 }

 // ---- Reviews of people's pull requests, delivered on GitHub ----

 async function deliver(id:number){
  const t=coord.task(id);
  if(!deliveryOn||!o.items||!t||t.kind!=='pr'||t.parent!==null||t.state!=='done'||isWriter(t.role)||t.role==='retro')return;
  const mode=settingsOf(db,t.repo).review_delivery;
  if(mode==='off')return;
  if(draftOfPull(db,t.repo,t.number)||coord.tasksForPull(t.repo,t.number).length)return;
  // A review the lead attached from GitHub (review-claim.ts) is on the pull request already: none is posted for it.
  if(db.exists('review_claim',{task:t.id,completed_at:notNull}))return;
  const got=await o.items.call(t.repo,'GET',`/pulls/${t.number}`);
  const pr=got.status===200?record(got.body):null;
  if(!pr||pr.state!=='open'||pr.merged===true)return;
  // A person's pull request only: not the App's, not a bot's, not one of Kinetic's branches.
  if(isBot(pr.user)||/^kinetic\/task-\d+$/.test(String(pr.head?.ref??'')))return;
  const head=String(pr.head?.sha??''),subject=`${t.repo}#${t.number}`;
  if(head!==t.ref||t.stale_at!==null){
   store.write(emit=>say(emit,t.repo,t.number,`The ${t.role} of task ${t.id} was done for ${t.ref.slice(0,12)}, and the pull request is at ${head.slice(0,12)||'a newer head'} now: the hub does not post a review for an older head.`));
   return;
  }
  // Once per head: claimed on the hub first, then GitHub's own reviews searched for the marker.
  const claim=store.write(()=>{
   const was=db.get<{state:string,task:number}>('review_post',{repo:t.repo.toLowerCase(),number:t.number,head},{cols:['state','task']});
   if(was?.state==='posted')return false;
   if(was&&was.task!==t.id&&was.state==='posting')return false;
   db.upsert('review_post',{repo:t.repo.toLowerCase(),number:t.number,head,task:t.id,state:'posting',created_at:store.now(),updated_at:store.now()},
    (_,row)=>({task:row.task,state:'posting',error:null,updated_at:row.updated_at}));
   return true;
  });
  if(!claim)return;
  const mark=`<!-- kinetic:review:${head} `;
  const list=await o.items.call(t.repo,'GET',`/pulls/${t.number}/reviews?per_page=100`);
  const found=(Array.isArray(list.body)?list.body as any[]:[]).find(r=>typeof r?.body==='string'&&r.body.includes(mark));
  const verdict=t.verdict;
  const event=verdict==='changes'&&mode==='request_changes'?'REQUEST_CHANGES':'COMMENT';
  const done=(state:'posted'|'failed',x:{url?:string|null,review?:number|null,error?:string,already?:boolean})=>store.write(emit=>{
   db.update('review_post',{repo:t.repo.toLowerCase(),number:t.number,head},{state,event,review_id:x.review??null,url:x.url??null,error:x.error??null,updated_at:store.now()});
   emit('review.delivered',subject,{repo:t.repo,number:t.number,head,task:String(t.id),role:t.role,verdict,event,...x.url?{url:x.url}:{},...x.review?{review:x.review}:{},...x.error?{error:x.error}:{},...x.already?{already:true}:{}},false);
   if(state==='posted'&&!x.already)say(emit,t.repo,t.number,`The ${t.role} of task ${t.id} is posted on ${subject} as Kinetic's automated review (${event==='REQUEST_CHANGES'?'requesting changes':'a comment'}) at ${head.slice(0,12)}: ${x.url??''}`);
   if(state==='failed')say(emit,t.repo,t.number,`The hub could not post the ${t.role} of task ${t.id} on ${subject}: ${x.error}.`);
  });
  if(found){done('posted',{url:found.html_url??null,review:found.id??null,already:true});return}
  const by=db.get<{login:string|null}>('attempt',{task:t.id},{order:[['n','desc']],cols:['login','n']})?.login??null;
  const v=verdict==='approve'?'approve':verdict==='changes'?'changes requested':verdict==='comment'?'comment (it could not tell)':'none given';
  const body=[`**Kinetic's automated review** of ${head.slice(0,12)}: role \`${t.role}\`, Kinetic task ${t.id}${by?`, run by ${by}'s volunteer agent`:''}.`,
   'This is not a maintainer\'s review: it is what a coding agent found on this head, with the evidence it reported (RAN and CHECKED lines). A maintainer decides.',
   '',`**Verdict:** ${v}`,'','---','',clip((t.output??'').trim()||'(The agent finished without a report.)',50_000),'',reviewMarker(head,t.id)].join('\n');
  try{
   const r=await o.items.call(t.repo,'POST',`/pulls/${t.number}/reviews`,{commit_id:head,event,body});
   const b=record(r.body);
   if(r.status===200||r.status===201)done('posted',{url:typeof b?.html_url==='string'?b.html_url:null,review:Number.isSafeInteger(b?.id)?b!.id:null});
   else done('failed',{error:`GitHub answered ${r.status}${typeof b?.message==='string'?`: ${b.message.slice(0,200)}`:''}`});
  }catch(e){done('failed',{error:String((e as Error)?.message??e).slice(0,200)})}
 }

 // ---- Auto-merge ----

 async function automerge(repo:string,number:number){
  const on=()=>!isPaused(db,repo)&&settingsOf(db,repo).automerge==='kinetic';
  if(!o.prs||!o.items||!on())return;
  // What the hub is still working out about the draft's checks (pull-rounds.ts: jobs GitHub never ran) is recorded first, so
  // the merge note names them (#183).
  await o.checksSettled?.(repo,number);
  // Read afresh as a status check, so a refusal is recorded: green again is then a change, and pr.status starts this again.
  const s=await o.prs.observed(repo,number);
  // What people may change while GitHub is read (#174): the setting, the project's pause, a hold, what becomes of its draft (#321).
  const allowed=()=>{const d=draftOfPull(db,s.repo,number);return on()&&!held(s.repo,number)&&!(d&&handsOff(db,d))};
  // Only Kinetic's own pull requests (opened by its App from a kinetic/task-N branch), ready, not held (nor since that read).
  if(!s.kinetic||!s.ready_to_merge||s.state!=='open'||s.held||!allowed()||!s.author?.endsWith('[bot]')||!s.head.sha||!s.base.ref)return;
  const subject=`${s.repo}#${number}`,head=s.head.sha;
  if([...eventsOf('action.automerge',subject),...eventsOf('action.item_queue',subject)].some(e=>e.data.head===head))return;
  // Whether the merge was still allowed as its request was about to be sent; unset while that is not reached.
  let asked:boolean|undefined;
  try{
   const done=await o.items.merge(s.repo,number,{sha:head,observedBase:s.base.ref,beforeMerge(){if(!(asked=allowed()))throw Error('Auto-merge was stopped')}});
   const notRun=s.checks.not_run;
   if('queued' in done){
    store.write(emit=>{
     emit('action.item_queue',subject,{repo:s.repo,number,kind:'pr',head,...done.queued,by:hub},false);
     say(emit,s.repo,number,`Put in GitHub's merge queue by the hub (automerge kinetic): pr_status said ready to merge at ${head.slice(0,12)}. GitHub merges it once the queue's checks pass.`);
    });
    return;
   }
   store.write(emit=>{
    emit('action.automerge',subject,{repo:s.repo,number,kind:'pr',head,method:done.method,sha:done.sha,...notRun.length?{not_run:notRun}:{},by:hub},false);
    say(emit,s.repo,number,`Merged by the hub (${done.method}, automerge kinetic): pr_status said ready to merge at ${head.slice(0,12)}.`+
     (notRun.length?` Not run at ${head.slice(0,12)}: ${notRun.join(', ')} (GitHub never ran ${notRun.length===1?'it':'them'}; the required checks pass without ${notRun.length===1?'it':'them'}), so ${notRun.length===1?'it was':'they were'} not tested there.`:''));
   });
  }catch(e){
   // Stopped before GitHub was asked: no attempt at this head, and the next change to ready starts again.
   if(!(asked??allowed()))return;
   const error=String((e as Error)?.message??e).slice(0,300);
   // GitHub did not say whether the base is still on the target or what the target is now, or the target changed since the
   // status was read (#176, #236): no attempt at this head either, and the lead is told.
   if(e instanceof ItemsError&&e.unchecked){
    const room=itemRoom(s.repo,number);
    store.write(emit=>{
     createRoom(emit,store,room,false);
     emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:`The hub did not merge this pull request at ${head.slice(0,12)} yet: ${error}. `+
      'The hub tries again when it next becomes ready. @lead: item_merge checks it again and merges it.',mentions:['lead'],for:LEAD_WIRE},false);
    });
    return;
   }
   store.write(emit=>{
    emit('action.automerge',subject,{repo:s.repo,number,kind:'pr',head,error,by:hub},false);
    say(emit,s.repo,number,`The hub could not merge this pull request by itself at ${head.slice(0,12)}: ${error}. @lead: decide what follows.`);
   });
  }
 }

 // What becomes of draft d keeps the hub from publishing and merging it no more (drafts.ts, handsOff): what waited goes on.
 const goOn=(d:Draft)=>void serial(`publish:${k(d.repo,d.number)}`,async()=>{
  await autopublish(d.repo,d.number);
  const pull=pullOf(draftById(db,d.id)!);
  if(pull)void serial(`merge:${k(d.repo,pull)}`,()=>automerge(d.repo,pull));
 });

 // What changed since the approved revision (#364, revision-compare.ts), recorded privately for revision n of a draft:
 // draft_status shows it, a review of n assigned later gets it after its sections, and one already at work gets it as a note
 // in its thread now. Bounded (maxListed paths, maxTextBytes of text); no line of an earlier patch is in it.
 async function compare(d:Draft,n:number){
  // Recorded once: a second draft.revised or the sweep at start finds it there.
  if(comparisonOf(db,d.id,n))return;
  const c=await o.publish.compared!(d,n);
  if(!c)return;
  const notes=store.write(emit=>{
   const out:Noted[]=[];
   if(comparisonOf(db,d.id,n))return out;
   emit('draft.compared',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:n,comparison:c},false);
   for(const t of db.find<{id:number,role:string,credit_selection:number|null}>('task',{draft:d.id,draft_rev:n,kind:'issue',parent:null,state:oneOf(['assigned','waiting'])},{order:'id',cols:['id','role','credit_selection']})){
    const running=isWriter(t.role)||!comparedFor(t)?null:db.get<{n:number,node:string}>('attempt',{task:t.id,outcome:null},{cols:['n','node']});
    if(!running)continue;
    const message=noteComparison(emit,db,t.id,c);
    if(message)out.push({to:{task:t.id,attempt:running.n,node:running.node},message});
   }
   return out;
  });
  // Live, to the agent at work: the note alone would wait for its next attempt's journal.
  o.push?.(notes);
 }

 // The revisions of a draft whose comparison is owed and not recorded: those an earlier revision's approval is the baseline of
 // (approvedBefore), the latest one and any a review is at work on. The sweep at start takes the latest; an approval that came
 // after a later revision was made (a review that finished late) takes those past the revision it approved, now.
 function owed(draft:number,after:number):number[]{
  const last=latestRevision(db,draft);
  if(!last||last.n<=after)return [];
  const live=new Set(db.find<{draft_rev:number,role:string,credit_selection:number|null}>('task',{draft,kind:'issue',parent:null,state:oneOf(['open','assigned','waiting'])},{cols:['draft_rev','role','credit_selection']})
   .filter(t=>!isWriter(t.role)&&comparedFor(t)).map(t=>t.draft_rev));
  return [...new Set([...[...live].filter(n=>n>after&&n<last.n),last.n])].sort((a,b)=>a-b)
   .filter(n=>!comparisonOf(db,draft,n)&&approvedBefore(db,draft,n)?.revision===after);
 }

 store.listen(e=>{
  const data=e.data??{};
  if(e.type==='rule.defined'||e.type==='rule.removed')ruleUpdates.set((data.project??'').toLowerCase(),e.seq);
  else if(e.type==='project.setting'&&data.key?.startsWith('rule:'))ruleUpdates.set(e.subject==='hub'?'':e.subject.toLowerCase(),e.seq);
  else if(e.type==='draft.ready'&&typeof data.repo==='string')void serial(`publish:${k(data.repo,data.number)}`,()=>autopublish(data.repo,data.number));
  // What an earlier revision's first publication had sent is known now (publish.ts, #264): the latest one, if ready, waited for it.
  else if(e.type==='draft.settled'&&typeof data.repo==='string')void serial(`publish:${k(data.repo,data.number)}`,()=>autopublish(data.repo,data.number));
  else if(e.type==='draft.released'&&typeof data.repo==='string'){
   void serial(`publish:${k(data.repo,data.number)}`,()=>autopublish(data.repo,data.number));
   const d=liveDraft(db,data.repo,data.number);
   if(d)void serial(`draft:${d.id}`,()=>advance(d.id));
  }
  else if(e.type==='draft.revised'){
   // The base may have moved while it was written; what was asked about the revision before is over.
   const d=draftById(db,Number(data.draft));
   if(d){drafts.withdraw(d,`No answer is needed any more: the draft is at revision ${data.revision}.`,'refresh');void serial(`draft:${d.id}`,()=>checkBase(d.id))}
   // Beside it, never before it: its reviews are given and dispatched whether or not this is done, or fails.
   if(d&&o.publish.compared)void serial(`compare:${d.id}`,()=>compare(d,Number(data.revision)));
  }
  else if(e.type==='room.message'&&['answer','message'].includes(data.kind??'message')&&!data.undecided&&typeof data.reply_to==='number'){
   const e=db.get<{data:string}>('event',{seq:data.reply_to,type:'room.message'},{cols:['data']}),m=e&&JSON.parse(e.data);
   const q=m&&m.about==='refresh'&&m.passes==null?{draft:m.draft as number|null}:null;
   if(q?.draft)void serial(`draft:${q.draft}`,()=>advance(q.draft!));
  }
  // A review that starts after the base was observed is asked too, and so is a task's next attempt (requestIntegration).
  else if(e.type==='task.assigned'){
   const t=coord.task(Number(e.subject));
   if(t&&t.draft!=null)void serial(`draft:${t.draft}`,async()=>requestIntegration(t.id));
  }
  else if(e.type==='draft.granted'||e.type==='draft.rethink'||e.type==='draft.conflict'||e.type==='draft.decided'){
   const id=Number(data.draft);
   if(Number.isSafeInteger(id))void serial(`draft:${id}`,async()=>{
    await advance(id);
    const d=e.type==='draft.decided'&&data.choice==='publish'||data.answer===true?draftById(db,id):null;
    if(d&&d.state!=='closed'&&!writersOn(db,id).length)goOn(d);
   });
  }
  else if(e.type==='task.done'||e.type==='task.cancelled'||e.type==='task.abandoned'){
   const t=coord.task(Number(e.subject));
   // Coverage contributes no verdict to changesAt but may be the last
   // live task holding an independent conflict or ordinary review round.
   if(!t||t.parent!==null)return;
   if(t.draft!=null&&t.kind==='issue')void serial(`draft:${t.draft}`,()=>advance(t.draft!));
   // The draft's writer is done with it: a revision that was ready, or whose publication the writer stopped, goes out now
   // if it still is the latest (#259), its own writer's reopened included: what goes out is the revision, not that task's patch
   // now (publish.ts, proposal). Not one this result just made: that waits for its reviews (draft.ready). Nor in a project
   // removed from the hub, which ends its writers too.
   const last=t.draft!=null&&t.kind==='issue'&&isWriter(t.role)?latestRevision(db,t.draft):null;
   if(last&&!(e.type==='task.done'&&last.task===t.id&&last.attempt===t.attempts)&&db.exists('projects',{full_name:ci(t.repo),active:1}))
    void serial(`publish:${k(t.repo,t.number)}`,()=>autopublish(t.repo,t.number));
   if(e.type==='task.done'&&t.kind==='pr')void serial(`review:${k(t.repo,t.number)}`,()=>deliver(t.id));
   // A review that approved an earlier revision and finished after a later one was made: that later one's comparison, owed now
   // (draft_comparison says pending from here on), is made now, not at the next start.
   if(e.type==='task.done'&&data.verdict==='approve'&&t.draft!=null&&t.kind==='issue'&&t.draft_rev&&o.publish.compared){
    const d=draftById(db,t.draft);
    if(d)for(const n of owed(d.id,t.draft_rev))void serial(`compare:${d.id}`,()=>compare(d,n));
   }
  }
  else if(e.type==='pr.status'&&typeof data.repo==='string'){
   const d=draftOfPull(db,data.repo,data.number);
   const has=(v:unknown,kind:string)=>Array.isArray(v)&&v.some(b=>b===kind||b?.kind===kind),head=typeof data.head==='string'?data.head:null;
   // Added, or still there at a new head: what was said of the head before was not about this one.
   const told=(kind:string)=>has(data.added,kind)||has(data.blockers,kind)&&data.was&&data.was.head!==head;
   // The hub's own word (base-conflict) is of the revision the pull request has: the draft's latest is merged to see.
   if(d&&told('base-conflict'))void serial(`draft:${d.id}`,()=>checkBase(d.id));
   if(d&&told('conflicts'))void serial(`draft:${d.id}`,()=>pullConflict(d.id,head));
   if(data.ready_to_merge===true&&data.kinetic===true)void serial(`merge:${k(data.repo,data.number)}`,()=>automerge(data.repo,data.number));
  }
  else if(e.type==='draft.published'||e.type==='draft.credited'||e.type==='draft.breaking'||e.type==='draft.footer'||e.type==='draft.breaking_corrected'&&data.sha){
   // Kinetic's push is recorded: pr.status may have told of a conflict at that head already.
   const id=Number(data.draft);
   if(Number.isSafeInteger(id))void serial(`draft:${id}`,()=>lastTold(id));
  }
  else if(e.type==='item.closed'&&data.kind==='pr'&&typeof data.repo==='string'&&Number.isSafeInteger(data.number)){
   replacementClosed(data.repo,data.number,data.merged===true);
   // The base branch moved: the project's drafts are checked against it.
   if(data.merged===true)for(const d of db.find<{id:number}>('draft',{repo:ci(data.repo),state:ne('closed')},{order:'id',cols:['id']}))
    void serial(`draft:${d.id}`,()=>checkBase(d.id));
  }
  else if(e.type==='graph.unlinked'&&data.kind==='supersedes'&&typeof data.to==='string'){
   // A supersession undone: the draft is looked at as it is now, as at start (another edge may still supersede it).
   const i=itemOf(data.to),d=i&&draftOfPull(db,i.repo,i.number);
   if(d&&d.state!=='closed')void serial(`draft:${d.id}`,async()=>{await checkBase(d.id);await lastTold(d.id);await advance(d.id)});
  }
 });

 return {
  advance,autopublish,deliver,checkBase,pullConflict,refresh,startOf,
  // In line with those pr.status starts: its own read may tell one.
  automerge:(repo:string,number:number)=>serial(`merge:${k(repo,number)}`,()=>automerge(repo,number)),
  // At start: drafts that became ready while the hub was down (or before it published by itself), and those
  // whose base moved meanwhile.
  sweep(){
   for(const d of db.find<Draft>('draft',{state:ne('closed')},{order:'id'})){
    // Before 1.9 such a round took one of the draft's and people were asked for it: no question any more.
    const q=d.question===null?null:db.get<{data:string}>('event',{seq:d.question},{cols:['data']}),text=q&&JSON.parse(q.data).text;
    if(typeof text==='string'&&text.includes('the built-in pipeline wants a round to bring it up to date.'))drafts.withdraw(d,'No answer is needed any more: bringing a draft up to its base takes none of its writer rounds now, and the hub does it by itself.');
    void serial(`draft:${d.id}`,async()=>{await checkBase(d.id);await lastTold(d.id);await advance(d.id)});
   }
   // What reached GitHub with its answer lost is recorded first, with nothing written, and tries spent with no one told are
   // said to the lead, whatever the hub may publish by itself.
   for(const d of db.find<{id:number,repo:string,number:number}>('draft',{state:ne('closed')},{order:'id',cols:['id','repo','number']}))
    void serial(`publish:${k(d.repo,d.number)}`,async()=>{const r=await o.publish.recover?.(d.id);await autopublish(d.repo,d.number,true,r?.head)});
   // A comparison the hub was making when it stopped (#364): made now, and sent to the reviews at work on that revision.
   if(o.publish.compared)for(const d of db.find<Draft>('draft',{state:ne('closed')},{order:'id'})){
    const last=latestRevision(db,d.id);
    if(last&&!comparisonOf(db,d.id,last.n)&&approvedBefore(db,d.id,last.n))void serial(`compare:${d.id}`,()=>compare(d,last.n));
   }
   // So is a commit pushed for a draft closed since (#261).
   for(const d of db.find<{id:number,repo:string,number:number}>('draft',{state:'closed',pending_sha:notNull},{order:'id',cols:['id','repo','number']}))
    void serial(`publish:${k(d.repo,d.number)}`,async()=>{await o.publish.recover?.(d.id)});
  },
  idle:async()=>{while(work.size)await Promise.all([...work])},
 };
}
export type Pipeline=ReturnType<typeof pipeline>;
