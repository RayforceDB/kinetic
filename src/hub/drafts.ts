import {createHash} from 'node:crypto';
import {ci,gt,like,ne,notNull,oneOf,raw,type Rdb,type Where} from './rdb';
import {isWriter} from './rules';
import {createRoom,itemRoom,leadFirst,taskOf} from './rooms';
import {itemOf} from './room-names';
import type {Emit,Store} from './store';
import {isLeadKind,LEAD_WIRE} from '../shared/bus';
import type {Access} from './access';
import {draftEvents} from './kept-events';
import {overlapsWith,triageOf} from './quality';
import {describeFixing,fixingPulls,reopenWaiver,type FixingPull,type ReopenWaiver} from './fixed-elsewhere';
import {parsePatch,PatchError} from './patch';
import {markerOurs} from './merge3';
import {carriedFor,unasked} from './carried';
import {answered,toAnswer} from './participants';
import {migrationLines,type MigrationFix} from './squash';
import {proposalsShown,supersessionRefusal,type Proposal} from './supersession';
import {scopeKey,scopeOf,scopeSaid,scopeStored,type Scope} from './scope';
import {actsNext,byPeople,decisionSaid,dispositionOptions,dispositionSaid,minute,picks,undecidedSaid,PUBLISH_AS_IS,TAKE,parseDisposition,type DecidedBy,type Disposition,type DispositionChoice} from './disposition';
import {plainQuestion} from './plain';
import {knownClosed} from './item-events';
import {decisionHolds,scopeConflict,draftScope,type LiveText,type ScopeConflict,type ScopeDecision} from './scope-conflict';
import {grantsTo} from './coordinator';
import {readinessRepos} from './settings';
import {comparisonOf,type Comparison} from './revision-compare';
import {integrationOf,type Integration} from './integration-evidence';
import {githubUrl,isPull,pullKeys,pullKeysOf,samePull} from './project-identity';

// Drafts (HUB.md, Drafts): work on an issue is iterated inside Kinetic before GitHub sees it. A
// writer's result on an issue is not published when it finishes: it becomes the next revision of the
// issue's draft, one line of work per issue. Reviews run on a revision inside Kinetic (rules on
// draft.revised); the lead publishes the draft (draft_publish, publish.ts) once every role the
// project's rules require approved its current revision, as one pull request, and later revisions as
// one commit each on its branch. Writer rounds are bounded (KINETIC_HUB_DRAFT_ROUNDS); past them the
// approach changes, or a person decides (RoundsThen). Nothing here waits or polls: revisions are recorded with task.done, the rest
// answers events.
//
// draft.revised   subject OWNER/REPO#N, data {repo, number, draft, revision, task, base_ref, report}
//                 report: the earlier revision whose report of partial work this one, saying nothing itself, was kept as (#309),
//                 or null; absent where an older hub made it
// draft.kept      subject the task id, data {repo, number, draft?, reason}: a result that is not a revision
// draft.published subject OWNER/REPO#N, data {repo, number, draft, revision, url, kind: pull_request|commit, sha?, why?, by?}
// draft.pull_seen subject OWNER/REPO#N, data {repo, number, draft, revision, task, url, head, state}: found while another revision's is not known (#272), or let go as closed unmerged beside the one taken (#284)
// draft.granted   subject OWNER/REPO#N, data {repo, number, draft, granted, by}
// draft.asked     subject OWNER/REPO#N, data {repo, number, draft, question, room}
// draft.undecided subject OWNER/REPO#N, data {repo, number, draft, revision, since, question, room, lead?}: what becomes of it after "No more rounds" was asked
// draft.decided   subject OWNER/REPO#N, data {repo, number, draft, revision, choice, why, by, question, was?}: that decision, recorded (disposition.ts); was: the one it replaces
// draft.closed    subject OWNER/REPO#N, data {repo, number, draft, why}
// draft.consolidation subject OWNER/REPO#N, data {repo, number, draft, revision, sources: [{number, head}], after_task, why, by}
// draft.credit_sources subject OWNER/REPO#N, data {repo, number, draft, pull_url, head, revision, sources: [{number, head}], after_task, why, by}
// draft.publish_denied subject OWNER/REPO#N, data {repo, number, draft, revision, task, step, status, path, grants}: deniedAt (#198)
// draft.publish_failed subject OWNER/REPO#N, data {repo, number, draft, revision, task, failure, by?, kept?, grants?}: a later revision's push, deniedAt and triedOut
// draft.publish_retry subject OWNER/REPO#N, data {repo, number, draft, revision, task, by?}: a refused publication tried again, deniedAt (#198)

export type Draft={id:number,repo:string,number:number,base_ref:string,base:string|null,state:'open'|'published'|'closed',
 pull_task:number|null,pull_url:string|null,pushed_sha:string|null,pending_sha:string|null,pending_rev:number|null,published_rev:number|null,
 granted:number,question:number|null,created_at:number,updated_at:number,
 // The task that brings it up to its base now, its revision then no writer round (refresh on the revision).
 refresh_task?:number|null,
 // Where the checks of its pull request stand (pull-rounds.ts): JSON {head, state, ...}, null before any failed.
 ci?:string|null,
 // What becomes of it after "No more rounds" (disposition.ts): JSON, open until it has a choice, over once a newer revision came.
 disposition?:string|null,
 // The writer rounds it may have since one was granted after "No more rounds" (grant), whatever the budget is now; null before.
 round_cap?:number|null};
export type Revision={draft:number,n:number,task:number,attempt:number,patch:string,files:string,compacted:number,created_at:number,
 // The commit its patch is against, and whether it only brought the draft up to that commit.
 base_ref?:string|null,refresh?:number,
 // Its writer's final message, as JSON (it may be empty), once a later result of that task replaced it there (outputOf).
 output?:string|null,
 // The scope it was made with (scope.ts, scopeKey): its patch's, its message's and the one its writer was given then (scopeAt).
 scope?:string|null};
export const defaultRounds=3;
// What follows when a draft's writer rounds are spent. ask: the hub asks for another round and waits (ask). design: nobody
// is waited for: the hub changes the approach once by itself (a design task, then a new start with as many rounds), and
// sets the draft aside when that is spent too (rethink, setAside). The lead extends nothing then.
export type RoundsThen='ask'|'design';
// How many publications of a draft each give it its rounds anew (then: design).
const freshStarts=4;
export const parseCi=(v:string|null|undefined):Record<string,unknown>|null=>{try{return v?JSON.parse(v):null}catch{return null}};
const live=oneOf(['open','assigned','waiting']);
// Events where admits, oldest first, their data parsed.
export const eventsOf=(db:Rdb,where:Where)=>(draftEvents(db,where)??db.find<{seq:number,type:string,subject:string,data:string}>('event',where,{order:'seq',cols:['seq','type','subject','data']}))
 .map(e=>({seq:e.seq,type:e.type,subject:e.subject,data:JSON.parse(e.data)}));
// Message q has a reply (settle.ts). The lead's own word under a question, not given as its answer, is none, nor is a reply
// that decides nothing (undecided, rooms.ts): the question stays open.
// The data's text names reply_to first (the hub writes it with JSON.stringify), then the reply's data says it exactly.
export const repliedTo=(db:Rdb,q:{seq:number,subject:string})=>eventsOf(db,{subject:q.subject,type:'room.message',seq:gt(q.seq),data:like(`%"reply_to":${q.seq}%`)})
 .some(({data:d})=>d?.reply_to===q.seq&&d.undecided!==true&&!((d.from?.scope??'')==='lead'&&!['answer','approval.reply'].includes(d.kind??'message')));

// A consolidation (#114, draft_consolidate): the Kinetic pull requests an unpublished draft is to replace, each at the
// head it was read at, pinned by the lead or an operator before review. The latest mark of the draft holds; after_task
// is the newest task when it was made: only reviews given after it (a higher id) count for its first publication, so
// a reviewer saw the sources (the assignment lists them), and a new selection wants a fresh review. While it holds the
// hub never publishes the draft by itself: draft_publish names exactly these sources, at these heads. A mark names
// the pull requests; it is no consent to close them until the lead publishes with them.
export type Consolidation={seq:number,draft:number,revision:number,sources:{number:number,head:string}[],after_task:number,why:string,by:Record<string,unknown>};
export function consolidationOf(db:Rdb,draft:number):Consolidation|null{
 const e=eventsOf(db,{type:'draft.consolidation',data:like(`%"draft":${draft}%`)}).filter(e=>e.data?.draft===draft).at(-1);
 if(!e||!Array.isArray(e.data.sources))return null;
 return {seq:e.seq,draft,revision:e.data.revision,sources:e.data.sources,after_task:e.data.after_task,why:e.data.why,by:e.data.by??{}};
}
// The mark that gates a draft's first publication: none once the draft is published or closed.
export const pinned=(db:Rdb,d:{id:number,state:string})=>d.state==='open'?consolidationOf(db,d.id):null;
export const countsForReview=(mark:Consolidation|null,task:number)=>!mark||task>mark.after_task;
// The other pull requests recorded as fixing the issue that block an open draft's first publication (draft_status
// fixed-elsewhere): not the waived one (draft_waive, while the waiver holds), nor a pinned consolidation source that
// is still open (what the consolidation replaces, draft_publish names it). Also lead_actions' pair-testable check.
export function blockingFixing(db:Rdb,d:Draft,last:Revision):FixingPull[]{
 if(d.state!=='open')return [];
 const w=reopenWaiver(db,d),mark=pinned(db,d);
 return fixingPulls(db,d.repo,d.number,[Number(last.task),...d.pull_task===null?[]:[d.pull_task]])
  .filter(p=>!(w&&samePull(db,d.repo,p.pull_url,w.pull_url)&&String(p.task)===w.task)
   &&!(mark&&p.state==='open'&&mark.sources.some(s=>isPull(db,d.repo,s.number,p.pull_url))));
}
export const sourceList=(c:Consolidation)=>c.sources.map(s=>`#${s.number}`).join(', ');
// What a task on a marked draft is told (coordinator.assignment): the sources and their heads.
export function consolidationText(db:Rdb,repo:string,c:Consolidation){
 return [`## Consolidation (draft_consolidate)`,'',
  `This draft is marked as a consolidation: its first publication replaces these pull requests of Kinetic's, as they were when it was marked, closes them with a link and credits their writers.`,
  ...c.sources.map(s=>`- ${repo}#${s.number} (${githubUrl(db,repo,`/pull/${s.number}`)}) at ${s.head}`),'',
  'A writer carries their work into the draft. A review checks that the draft carries the work of each of them at that head, and says so for each (RAN or CHECKED); a source the draft should not replace is a finding.'].join('\n');
}
// A credit selection (#116, draft_credit_sources): the Kinetic pull requests a consolidation published without them
// (no draft.superseded) carries, each at the head it was read at, with the replacement's own head (pushed_sha) and
// its published revision, recorded by the lead or an operator for draft_credit to add their writers' credit. It closes
// nothing and changes no publication record. The latest holds; only reviews given after it (a task id above after_task)
// that approved the published revision let draft_credit use it, and only while every head is still the recorded one.
export type CreditSources={seq:number,draft:number,pull_url:string,head:string,revision:number,sources:{number:number,head:string}[],after_task:number,why:string,by:Record<string,unknown>};
export function creditSourcesOf(db:Rdb,draft:number):CreditSources|null{
 const e=eventsOf(db,{type:'draft.credit_sources',data:like(`%"draft":${draft}%`)}).filter(e=>e.data?.draft===draft).at(-1);
 if(!e||!Array.isArray(e.data.sources))return null;
 const d=e.data;
 return {seq:e.seq,draft,pull_url:d.pull_url,head:d.head,revision:d.revision,sources:d.sources,after_task:d.after_task,why:d.why,by:d.by??{}};
}
// The credit commit draft_credit landed for a selection (draft.credited selection), or null.
export const creditedFor=(db:Rdb,c:CreditSources)=>eventsOf(db,{type:'draft.credited',data:like(`%"selection":${c.seq}%`)}).find(e=>e.data?.draft===c.draft&&e.data?.selection===c.seq)?.data as {sha:string}|undefined??null;
// Pin the purpose when opening the task. Old coverage results stay separate after credit or reselection.
export function coverageFor(db:Rdb,d:Draft,revision:number){
 const c=d.state==='published'&&d.published_rev===revision?creditSourcesOf(db,d.id):null;
 return c&&c.revision===revision&&c.head===d.pushed_sha&&!creditedFor(db,c)?c.seq:null;
}
// Do not pool evidence across reviewers or selections.
export const coverageFormat='CHECKED: #NUMBER@FULL_SHA carried: WHAT_MATCHES';
export function covers(c:CreditSources,output:string|null){
 const pins=new Set<string>();
 for(const line of (output??'').split(/\r?\n/)){
  const match=/^CHECKED: #(\d+@[0-9a-f]{40}) carried: (\S.*)$/.exec(line);
  if(match&&match[2]!.trim()!=='WHAT_MATCHES')pins.add(match[1]!);
 }
 return c.sources.every(s=>pins.has(s.number+'@'+s.head));
}
// What a review on a published draft with a selection not credited yet is told (coordinator.assignment).
export function creditSourcesText(db:Rdb,repo:string,c:CreditSources){
 return [`## Credit sources (draft_credit_sources)`,'',
  `This draft is published as ${c.pull_url} (revision ${c.revision}, head ${c.head}) without the pull requests it replaced recorded. The lead recorded that it carries the work of these pull requests of Kinetic's, as they are now:`,
  ...c.sources.map(s=>`- ${repo}#${s.number} (${githubUrl(db,repo,`/pull/${s.number}`)}) at ${s.head}`),'',
  'This is a focused review of coverage: check that the published revision carries the work of each of them at that head; a missing change is a finding. '+
  'To approve, include a separate line for each source exactly as follows: '+coverageFormat+'. Substitute the pull number, its full recorded head and concrete evidence (which hunks or behavior match where). A test summary alone is insufficient. '+
  'Its checks and the rest of the change were reviewed before: do not repeat them. An approval lets the lead add their writers\' co-author credit (draft_credit, a commit that changes no file); it closes nothing and merges nothing.'].join('\n');
}

// The prefix of a publication's deterministic rejection (publish.ts): it waits for an explicit retry.
export const rejectedPrefix='Patch rejected: ';
// A publication refused for its base (publish.ts, displaced-base and unproven-base; #176): it waits for one too.
export const baseRefused=/^Skipped \((?:displaced|unproven)-base\): /;
// What the lead is told of it when no one asked for that try: the hub's own (pipeline.ts) or a timer's (publish.ts).
export const baseAbout='refused-base';
export const baseRefusal=(what:string,error:string)=>`The hub did not publish ${what}. ${error}. The hub does not try it again by itself: once its base is settled, draft_publish does. @lead: this needs a decision.`;
// A publication GitHub refused because the App's installation is not granted the write (403, deniedMessage; #198): it
// waits for draft_publish, a new revision, or a start that sees other granted permissions than those recorded with
// the refusal (publish.ts). A first publication's task keeps its error under this prefix; every refusal is recorded as
// draft.publish_denied {repo, number, draft, revision, task, step: pull_request|commit, status, path, grants|null, by?},
// GitHub's status and the path it refused, never its body or a token. The lead is told once per revision (deniedAbout).
export const deniedPrefix='Denied by GitHub: ';
// The task's error once a guarded retry of a denied first publication started (draft_publish, or a start that saw other
// grants), until that retry has its own outcome: a hub stopped in between resumes it as any interrupted publication, so a
// pull request it opened is recorded (publish.ts). The denial stays in the history (draft.publish_denied).
export const retriedPrefix='Trying again after: ';
export const deniedAbout='publish-denied';
export const deniedNotice=(n:number,error:string)=>`The hub did not publish revision ${n} of this draft: GitHub refused the App's write (${error}). `+
 'The hub does not try it again by itself, neither on a timer, a release nor a start, until there is a new revision or the App is seen granted other permissions. '+
 '@lead: once the App is granted what the change needs (a workflow file needs workflows: write), publish it with draft_publish.';
// The automatic tries of a publication (publish.ts: a first publication's timer and starts; pipeline.ts: the hub's own of a
// later revision): at most these per revision, when GitHub's answer is neither transient nor a denial (Failure).
export const maxTries=5;
// What a failed write of a publication tells of itself (#198, HUB.md, Publication refused by GitHub). denied: GitHub refused it
// as not granted to the App (403, Resource not accessible by integration), not tried again by itself until a new revision,
// other granted permissions or draft_publish. transient: a rate limit, a 429, a 5xx or no answer at all, tried again (at most
// once per start) until done. forbidden: another 403; null: anything else. Those two get maxTries automatic tries per
// revision, then a publish-refused blocker and one note to the lead.
export type Failure='denied'|'transient'|'forbidden';
// The kind told by an error's own text (github-app.ts, GitHubError), for a failure recorded without one (by an older hub).
export function failureIn(error:string):Failure|null{
 const m=/GitHub response (\d{3}) for \S+(?: \((rate limited|Resource not accessible by integration)\))?/.exec(error);
 // A base check GitHub did not answer, or answered 429 or a 5xx (ancestry.ts, unavailable), never an answer it could not read.
 if(!m)return /^(?:Revision \d+ was not pushed: )?Could not check .+: GitHub (?:did not answer \((?!GitHub response|Oversize|Invalid)|answered (?:429|5\d\d) )/.test(error)?'transient':null;
 const status=Number(m[1]);
 return m[2]==='Resource not accessible by integration'?'denied':m[2]==='rate limited'||status===429||status>=500?'transient':status===403?'forbidden':null;
}
// The kind of the failure a task's publication error is: as recorded with it (task.publish_failed failure), else told by its text.
export function taskFailure(db:Rdb,id:number,error:string):Failure|null{
 const e=eventsOf(db,{subject:String(id),type:'task.publish_failed'}).at(-1);
 const known=e&&(e.data?.error===error||deniedPrefix+e.data?.error===error)?e.data.failure as Failure|undefined:undefined;
 return known??failureIn(error);
}
// A revision whose automatic tries are spent, GitHub refusing the last with another 403 than those: the lead is told once.
export const forbiddenAbout='publish-forbidden';
export const forbiddenNotice=(n:number,error:string)=>`The hub tried to publish revision ${n} of this draft by itself as many times as it does, and GitHub refused the last with 403 (${error}), `+
 'neither a rate limit nor a permission it names. It does not try again by itself. @lead: publish it with draft_publish once settled, or hold it with draft_hold.';
// One whose automatic tries all failed otherwise (no known kind, such as a 422): the lead is told once too.
export const stuckAbout='publish-stuck';
export const stuckNotice=(n:number,error:string)=>`The hub tried to publish revision ${n} of this draft by itself as many times as it does, and each failed (${error}). `+
 'It does not try again by itself. @lead: publish it with draft_publish once settled, or hold it with draft_hold.';
// One whose automatic tries were spent with no one told (tellSpent): an older hub's, which kept only the error's text, so what
// GitHub meant is not guessed from it, nor tried once more to see.
export const leftNotice=(n:number,error:string)=>`Revision ${n} of this draft is not published: an earlier version of the hub used up its automatic tries, the last failing with: ${error}. `+
 'It kept no more than that, so whether GitHub denied the App a permission, limited its rate or did not answer is not known, and the hub does not try it again by itself. '+
 '@lead: check what the App is granted (a workflow file needs workflows: write), then publish it with draft_publish, which makes every check and records what an earlier try left on GitHub, or hold it with draft_hold.';
// The request to open the pull request of revision n got no answer, or a gateway's error, a newer revision waits for it, and GitHub still shows none
// after a while (publish.ts, Undecided; #264): only a person can rule it out. sent: that request is on record; else an older hub's records only do
// not show that none was made (#335). gone: the branch is not there, which proves nothing: there is nothing on it to keep or delete.
export const unsettledAbout='publish-unsettled';
export const unsettledNotice=(n:number,branch:string,head:string|null,o:{sent:boolean,gone:boolean})=>{
 const at=`${branch}${head?` at ${head}`:''}`;
 return (o.sent?`GitHub gave no clear answer (none, or a server error) to the hub's request to open the pull request of revision ${n} of this draft (${at}), and shows none. It may open yet`
  :`An older hub began to publish revision ${n} of this draft (${at}), and its records do not show whether a pull request was requested. GitHub shows none, but one may open yet`)+
  ', so the hub publishes no newer revision: that could make two. '+
  `@lead: have an operator settle it on GitHub (HUB.md, Left to a person). A pull request from ${branch}, open, closed or merged: draft_publish records it. `+
  (!o.gone?`None: the operator first keeps the commit under another branch, checks again, and only then deletes ${branch}, so that none can open from it any more; draft_publish then checks that itself and publishes the latest revision.`
  :`None: ${branch} is not on GitHub, and its absence proves nothing. `+(head
   ?`Its commit is known: draft_publish asks GitHub for the pull requests of ${head} and publishes the latest revision only if there is none. If GitHub does not find that commit, push it from a clone under kept/${branch.replace(/^kinetic\//,'')}, then draft_publish again.`
   :`Its commit is not known, so the hub cannot rule one out: look in the issue's timeline too, then find the commit (the repository's activity on GitHub, or a clone), push it to ${branch} and run draft_publish once: still refused, but the hub then knows the commit, and HUB.md has the steps from there. If the commit is lost, this draft stays refused; closing and reopening the issue begins a new draft, which does not prove that no old request exists.`));
};
// The same of a draft closed since (#261, #268), which holds back the issue's new draft: also when what GitHub has is unclear.
// seen: head is what the branch had when this hub first looked, not a commit on record as the one proposed.
export const unsettledClosedAbout='publish-unsettled-closed';
export const unsettledClosedNotice=(n:number,task:number,branch:string,line:string,head:string|null,seen:boolean,error:string)=>`The new draft of this issue is not published while an earlier one, closed since, may still get a pull request: that could make two. Of its revision ${n} (task ${task}, ${branch}${!head?'':seen?`, which was at ${head} when this hub first looked: an older hub did not record the commit it proposed`:` at ${head}`}): ${error}. `+
 `@lead: have an operator settle it on GitHub (HUB.md, Left to a person). A pull request from ${branch}, open, closed or merged, that Kinetic's App opened and whose description has \`${line}\` as a line of its own: delete nothing, draft_publish records it. One that the App opened and that lost the line: put it back on that one, not on another. Any other settles nothing while ${branch} is there: do not add the line to one. `+
 `None that the App opened: the operator first keeps the commit under another branch (kept/task-${task}), checks again some minutes later, and only then deletes ${branch}, so that none can open from it any more, and leaves it deleted. draft_publish then checks that itself, and publishes the new draft if GitHub has no pull request of ${branch} or its commit. If others of ${branch} are still listed, it stays refused until the operator, with ${branch} gone, puts the line on exactly one that is not merged (a merged one counts as the fix, and refuses the new draft). The hub never deletes or recreates a branch for this.`;
// The hub cannot look for it by itself, or found one it does not take for Kinetic's proposal (publish.ts, missed).
export const unlookedAbout='publish-unlooked';
export const unlookedNotice=(n:number,branch:string,error:string)=>`The publication of this draft waits for the pull request of revision ${n} (${branch}), which the hub could not settle: ${error}. It does not look again before its next start. `+
 '@lead: once that is put right on GitHub (HUB.md, Left to a person), draft_publish looks again and goes on. No second pull request was opened.';
// Every look for it failed for as long as an unanswered request is waited for (publish.ts, missed; #272): GitHub did not answer, or its
// list contradicts itself. The hub goes on looking.
export const unreadAbout='publish-unread';
export const unreadNotice=(n:number,branch:string,error:string)=>`The publication of this draft waits for what GitHub has of revision ${n} (${branch}), which the hub still cannot read: ${error}. Nothing is written meanwhile, and the hub goes on looking. `+
 `@lead: if GitHub is not down, have an operator look at the pull requests of ${branch} (HUB.md, Left to a person), and delete nothing: draft_publish looks again.`;
// Two or more pull requests of one open draft, of different revisions (publish.ts, reconcile; #272): an older hub asked for each. Which
// one stays is a person's to say, and the hub closes none.
export const severalAbout='publish-several';
export const severalNotice=(list:string)=>`GitHub has more than one pull request of this draft: ${list}. The hub closes none, records none as published and publishes nothing before a person decides. `+
 '@lead: have a maintainer compare them and close the one that is not wanted on GitHub (HUB.md, Left to a person). With one left that is not closed, draft_publish records that one and goes on.';
// A published draft beside whose pull request an earlier revision's, let go as closed unmerged, was merged after all (publish.ts,
// mergedBeside; #284): refused is what the publication said.
export const mergedBesideAbout='publish-merged-beside';
export const mergedBesideNotice=(refused:string)=>`${refused}. @lead: the hub closes neither and pushes nothing more; have a maintainer decide.`;
// What a first publication was to replace and did not close (publish.ts, retire).
export const leftOpenAbout='supersedes-left-open';
export const leftOpenNotice=(url:string,failed:{number:number,error:string}[])=>`${url} is recorded as this draft's pull request, but not all it was to replace is closed: ${failed.map(f=>`#${f.number} (${f.error})`).join('; ')}. `+
 '@lead: the hub does not try again. Close each by hand only once its work is in a pull request that stays; until then leave it open.';
// A published draft whose pull request an older hub linked without its outcome, which the repair at start recorded (outcome-repair.ts,
// #285), and kept for what is unfinished on it (why).
export const keptOpenAbout='repaired-outcome-draft-kept';
export const keptOpenNotice=(url:string,state:'merged'|'closed',why:string)=>`${url}, this draft's pull request, was ${state==='merged'?'merged':'closed without merging'} before an earlier version of the hub linked it, and is recorded so now. `+
 `Its draft would end with it, but is kept: ${why}. Nothing more can be published to that pull request. `+
 '@lead: see what of this work is still wanted. To end the draft, close the issue, and reopen it if there is more to do: the next writer then begins a new draft.';
// The current revision's proposal to retire an earlier migration line does not hold (supersession.ts), and nothing else is in the way.
export const unsoundAbout='supersession-invalid';
export const unsoundNotice=(revision:number,why:string)=>`Revision ${revision} of this draft is not published, and nothing was written to GitHub: ${why}. draft_status has the whole pins. `+
 '@lead: settle it as said; a correction publishes nothing by itself: draft_publish does it then.';
// The lead told once per draft, revision and about (deniedAbout, forbiddenAbout, stuckAbout, unsettledAbout, unsettledClosedAbout, unlookedAbout,
// unreadAbout, severalAbout, mergedBesideAbout, leftOpenAbout, keptOpenAbout), in the issue's room.
const toldOf=(db:Rdb,d:Draft,n:number,about:string)=>eventsOf(db,{subject:itemRoom(d.repo,d.number),type:'room.message',data:like(`%"about":"${about}"%`)})
 .some(m=>m.data?.about===about&&m.data.draft===d.id&&m.data.revision===n);
export function tellOnce(db:Rdb,store:Store,emit:Emit,d:Draft,n:number,about:string,text:string){
 const room=itemRoom(d.repo,d.number);
 if(toldOf(db,d,n,about))return;
 createRoom(emit,store,room,false);
 emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text,mentions:['lead'],for:LEAD_WIRE,about,draft:d.id,revision:n},false);
}
// What came of the pushes of revision n, whoever asked for them (publish.ts), oldest first: draft.publish_denied,
// draft.publish_retry (a refused one tried again) and draft.publish_failed {repo, number, draft, revision, task, failure|null,
// by?, kept?, grants?}: what decides whether a denial or the hub's spent tries still hold. kept: that retry was stopped by
// something else than GitHub's write (the branch gone, someone's commit on it), so the refusal it retried holds on;
// grants: the ones seen then, which that retry used up.
const outcomesOf=(db:Rdb,d:Draft,n:number)=>eventsOf(db,{subject:`${d.repo}#${d.number}`,type:oneOf(['draft.publish_denied','draft.publish_retry','draft.publish_failed'])})
 .filter(e=>e.data?.draft===d.id&&e.data.revision===n);
// The latest refusal of revision n of the draft for the App's permissions, if it is the last word on it: a later revision
// published, a retry started since (its own outcome decides; none, the hub stopped in it) or failed otherwise (a lead's retry
// answered 502), or a first publication's task whose error is another since, ends it.
export function deniedAt(db:Rdb,d:Draft,n:number){
 const all=outcomesOf(db,d,n),at=all.findLastIndex(e=>e.type==='draft.publish_denied'),e=all[at];
 if(!e||(d.published_rev??0)>=n)return null;
 if(d.state==='open'&&!db.get<{publish_error:string|null}>('task',{id:e.data.task},{cols:['publish_error']})?.publish_error?.startsWith(deniedPrefix))return null;
 const since=all.slice(at+1);
 if(d.state==='published'&&since.length&&since.at(-1)!.data.kept!==true)return null;
 const grants=since.findLast(x=>x.data.kept===true&&x.data.grants)?.data.grants??e.data.grants??null;
 return {seq:e.seq,task:e.data.task as number,grants:grants as Record<string,string>|null,path:String(e.data.path??'')};
}
// A push refused over a commit on the branch the hub did not write, told by its text (publish.ts, pushRevision): what an older
// hub recorded at every start, with no head. It is no try spent.
const overHead=/^Branch \S+ (?:of \S+ (?:is at [0-9a-f]{12}, not at |was updated with its base \(merge )|is at [0-9a-f]{12}, someone's commit an operator acknowledged )/;
// The hub's own tries of later revision n that failed neither for a while nor for the App's permissions, nor over someone's
// commit on the branch (said once per head, pipeline.ts; overHead): with maxTries of them, and neither a transient failure of
// its push since (a lead's retry answered 502) nor a lead's retry the hub stopped in, the hub tries no more. Their latest
// error, or null.
export function triedOut(db:Rdb,d:Draft,n:number){
 if(d.state!=='published'||(d.published_rev??0)>=n)return null;
 const own=eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'action.autopublish'}).filter(e=>e.data?.draft===d.id&&e.data.revision===n&&!e.data.published&&!e.data.head&&!overHead.test(String(e.data.error??''))
  &&!['transient','denied'].includes(e.data.failure??failureIn(String(e.data.error??''))));
 if(own.length<maxTries)return null;
 const after=outcomesOf(db,d,n).at(-1);
 if(after&&after.seq>own.at(-1)!.seq&&(after.type==='draft.publish_retry'||after.data.failure==='transient'))return null;
 const last=own.at(-1)!.data;
 return {error:String(last.error??''),failure:(last.failure??null) as Failure|null};
}
// The draft's publication of its current revision, refused and waiting for an explicit retry: the task and its error. A first
// publication: its task's error says so, or its automatic tries are spent (maxTries) on failures that are not transient; a
// later revision: refused for the App's permissions (deniedAt), or the hub's own tries spent (triedOut).
export function refusedPublication(db:Rdb,d:Draft,last:Revision){
 if(d.state==='published'&&d.pull_task!==null){
  const x=deniedAt(db,d,last.n);
  if(x)return {task:x.task,error:`GitHub refused the App's write to ${x.path} (403, not accessible by integration)`,later:true};
  const y=triedOut(db,d,last.n);
  return y?{task:last.task,error:`the hub's ${maxTries} tries of its own failed, the last: ${y.error}`,later:true}:null;
 }
 if(d.state!=='open'||d.pull_task!==last.task)return null;
 const t=db.get<{id:number,pull_url:string|null,publish_error:string|null,publish_tries:number}>('task',{id:last.task},{cols:['id','pull_url','publish_error','publish_tries']});
 const error=t?.publish_error??'',prefix=error.startsWith(rejectedPrefix)?rejectedPrefix:error.startsWith(deniedPrefix)?deniedPrefix:baseRefused.exec(error)?.[0];
 if(t&&!t.pull_url&&prefix)return {task:t.id,error:error.slice(prefix.length),later:false};
 return t&&!t.pull_url&&spent(db,t)?{task:t.id,error:`its ${maxTries} automatic tries failed, the last: ${error}`,later:false}:null;
}
// A first publication's task whose automatic tries are spent on failures that are not transient (nor a skip, which records
// no failure): it waits for draft_publish.
export const spent=(db:Rdb,t:Tried)=>usedUp(t)&&taskFailure(db,t.id,t.publish_error!)!=='transient';
type Tried={id:number,publish_error:string|null,publish_tries:number};
// One whose automatic tries are used up on failures, whatever their kind.
export const usedUp=(t:Tried)=>!!t.publish_error&&t.publish_tries>=maxTries
 &&!t.publish_error.startsWith('Skipped (')&&!t.publish_error.startsWith(deniedPrefix)&&!t.publish_error.startsWith(rejectedPrefix);
// At start: the current revision's automatic tries spent (spent, triedOut) and the lead never told, as an older hub left it
// (this one tells with the last try): told now, once. It resets no try and publishes nothing.
export function tellSpent(db:Rdb,store:Store,id:number){
 store.write(emit=>{
  const d=draftById(db,id),last=d&&latestRevision(db,id);
  if(!d||!last||d.state==='closed')return;
  let x:{error:string,failure:Failure|null}|null=null;
  if(d.state==='published')x=deniedAt(db,d,last.n)?null:triedOut(db,d,last.n);
  else if(d.pull_task===last.task){
   const t=db.get<Tried&{pull_url:string|null}>('task',{id:last.task},{cols:['id','pull_url','publish_error','publish_tries']});
   if(t&&!t.pull_url&&spent(db,t))x={error:t.publish_error!,failure:taskFailure(db,t.id,t.publish_error!)};
  }
  if(!x||toldOf(db,d,last.n,forbiddenAbout)||toldOf(db,d,last.n,stuckAbout))return;
  tellOnce(db,store,emit,d,last.n,x.failure==='forbidden'?forbiddenAbout:stuckAbout,leftNotice(last.n,x.error));
 });
}

// The draft of an issue that is not closed, or null.
// Corrections of report migration lines made before publication or confirmed on the live branch (#138, draft_breaking replaces): each
// names report lines by revision, index and digest and either replaces them with text or retires each in favour of a
// line that stays (superseded_by). Reports stay as written; every publication of the draft reads its notes through
// these (publish.ts, migrationNotes). The latest correction of a line holds.
export type BreakingCorrection={seq:number,sha?:string,parent?:string,tree?:string,draft:number,revision:number,replaces:{revision:number,index:number,digest:string,superseded_by?:{revision:number,index:number,digest:string}}[],
 text?:string,why:string,by:Record<string,unknown>};
// A writer's own (by.kind agent: a proposal its revision's publication applied, #343; supersession.ts) holds for that revision's
// publication only: it counts where first, the revision first published, is that one. first: as given, else the revision the
// draft's pull request opened with, else the latest.
export function breakingCorrections(db:Rdb,draft:number,first?:number):BreakingCorrection[]{
 const all:BreakingCorrection[]=eventsOf(db,{type:'draft.breaking_corrected',data:like(`%"draft":${draft}%`)})
  .filter(e=>e.data?.draft===draft&&Array.isArray(e.data.replaces)).map(e=>({seq:e.seq,...e.data,by:e.data.by??{}}));
 if(!all.some(c=>c.by.kind==='agent'))return all;
 const n=first??eventsOf(db,{type:'draft.published',data:like(`%"draft":${draft}%`)}).find(e=>e.data?.draft===draft&&e.data.kind==='pull_request')?.data.revision??latestRevision(db,draft)?.n;
 return all.filter(c=>c.by.kind!=='agent'||c.revision===n);
}
export function pinnedMigrationText(db:Rdb,d:Draft,r:BreakingCorrection['replaces'][number]){
 const rev=revisionAt(db,d.id,r.revision),l=rev&&migrationLines(outputOf(db,rev))[r.index-1];
 if(!l?.text||l.digest!==r.digest)throw new PatchError('Rayforce dev: cannot verify retired migration line');
 return l.text;
}
// Only historical copies strictly before the recorded correction are retired.
// Active report lines and later occurrences count independently.
export function migrationRetirements(db:Rdb,d:Draft,shas:readonly string[],corrections=breakingCorrections(db,d.id)){
 const through=new Map<string,number>();
 for(const c of corrections)if(c.sha){
  const at=shas.indexOf(c.sha);
  if(at<0)throw new PatchError('Rayforce dev: missing migration correction commit');
  for(const r of c.replaces)through.set(pinnedMigrationText(db,d,r),at);
 }
 return through;
}
export function migrationFixes(corrections:BreakingCorrection[]):Map<string,MigrationFix>{
 const fixes=new Map<string,MigrationFix>();
 for(const c of corrections)for(const r of c.replaces)
  fixes.set(`${r.revision}:${r.index}`,{digest:r.digest,...c.text?{text:c.text}:{},...r.superseded_by?{superseded_by:r.superseded_by}:{}});
 return fixes;
}
// The drafts not closed, by their issue and by their pull request, read again only once a draft changed.
const liveDrafts=(db:Rdb)=>db.memo('drafts.live',['draft'],()=>{
 const issue=new Map<string,Draft>(),pull=new Map<string,Draft>();
 for(const d of db.find<Draft>('draft',{state:ne('closed')})){
  const k=`${d.repo.toLowerCase()}#${d.number}`;
  if(!issue.has(k))issue.set(k,d);
  if(d.pull_url)for(const u of pullKeys(d.repo,d.pull_url))if(!pull.has(u))pull.set(u,d);
 }
 return {issue,pull};
});
const own=(d:Draft|undefined):Draft|null=>d?{...d}:null;
export const liveDraft=(db:Rdb,repo:string,number:number)=>own(liveDrafts(db).issue.get(`${repo.toLowerCase()}#${number}`));
export const draftById=(db:Rdb,id:number)=>db.get<Draft>('draft',{id});
export const latestRevision=(db:Rdb,draft:number)=>db.get<Revision>('draft_revision',{draft},{order:[['n','desc']]});
export const revisionAt=(db:Rdb,draft:number,n:number)=>db.get<Revision>('draft_revision',{draft,n});
// The final message of the attempt that wrote a revision (#259): its task's, until that task was reopened and finished again
// (coordinator.done keeps it on the revision then). undefined: replaced under an older hub, which kept no copy.
export function outputOf(db:Rdb,r:{task:number,attempt:number,output?:string|null}):string|null|undefined{
 if(r.output!=null)return JSON.parse(r.output);
 if(db.exists('attempt',{task:r.task,outcome:'done',n:gt(r.attempt)}))return undefined;
 return db.get<{output:string|null}>('task',{id:r.task},{cols:['output']})?.output??null;
}
// The scope item_give had given a task (task.context) when event seq was written: null for none, undefined when the hub
// cannot tell (seq is not known, and one was given).
export function givenAt(db:Rdb,task:number,seq:number|undefined):string|null|undefined{
 const given=eventsOf(db,{subject:String(task),type:'task.context'});
 // Nothing given since: the task still has the scope it had.
 if(!given.some(e=>seq===undefined||e.seq>seq))return db.get<{scope_given:string|null}>('task',{id:task},{cols:['scope_given']})?.scope_given??null;
 return seq===undefined?undefined:given.filter(e=>e.seq<seq).at(-1)?.data?.scope??null;
}
// The scope a revision was made with (#259), which its task's later one (item_give scope, after task_reopen) does not change.
// One an older hub made has none kept: it is read from its own message and from what the hub's record says was given by then
// (task.context). undefined: the hub cannot tell any more.
export function scopeAt(db:Rdb,r:Revision):Scope|undefined{
 if(r.scope!=null)return scopeStored({kind:'issue',scope:r.scope});
 const output=outputOf(db,r);
 if(output===undefined)return undefined;
 const made=eventsOf(db,{type:'draft.revised',data:like(`%"draft":${r.draft}%`)}).find(e=>e.data?.draft===r.draft&&e.data.revision===r.n)?.seq;
 const scope_given=givenAt(db,r.task,made);
 return scope_given===undefined?undefined:scopeOf({kind:'issue',patch:r.patch,output,scope_given});
}
// What the revisions of a draft before revision n said of its scope (#309), for one that says nothing itself: the newest
// that said partial or fix. Partial: its SCOPE: line, or the scope its writer had then (kept with it, or given by then);
// one whose message an older hub replaced is partial too, unless it was kept as a fix, as nobody can tell what it said.
// Fix: its SCOPE: line. A revision that said neither is passed over (its patch's paths are no report), and so is one kept as
// the report before it (draft.revised, report). seq: when it was made
// (draft.revised), Infinity when the hub cannot tell. A report is no scope given: nothing is recorded of it on any task.
// granted: partial by the scope its writer had, not by its own word.
export type Report={revision:number,task:number,scope:'partial'|'fix',seq:number,lost?:true,granted?:true};
export function reportBefore(db:Rdb,draft:number,n:number):Report|null{
 const made=new Map(eventsOf(db,{type:'draft.revised',data:like(`%"draft":${draft}%`)}).filter(e=>e.data?.draft===draft).map(e=>[e.data.revision as number,e]));
 for(const r of db.find<Revision>('draft_revision',{draft},{order:[['n','desc']]}).filter(r=>r.n<n)){
  // One kept as the report before it says nothing itself: that report is the one.
  if(typeof made.get(r.n)?.data.report==='number')continue;
  const seq=made.get(r.n)?.seq,at={revision:r.n,task:r.task,seq:seq??Infinity},output=outputOf(db,r);
  if(output===undefined)return {...at,scope:r.scope==='fix'?'fix':'partial',lost:true};
  // The scope its writer had also where its paths alone made it docs or tests: a partial given overrode its SCOPE: fix.
  const said=scopeSaid(output),given=givenAt(db,r.task,seq);
  if(said==='partial')return {...at,scope:'partial'};
  // Partial by the scope its writer had: that word dates from when it was given, so a fix given after it still wins.
  if(r.scope==='part'||given==='partial'||r.scope==null&&given===undefined&&!said)return {...at,seq:partialSince(db,r.task,seq),scope:'partial',granted:true};
  if(said==='fix')return {...at,scope:'fix'};
 }
 return null;
}
// When the partial scope task had at seq was given it: the event that made it partial, or gave it partial again (task.scope_given);
// as it opened when the hub kept no such event.
function partialSince(db:Rdb,task:number,seq:number|undefined):number{
 let since:number|null=null;
 for(const e of eventsOf(db,{subject:String(task),type:oneOf(['task.opened','task.context','task.scope_given'])}).filter(e=>seq===undefined||e.seq<seq)){
  if(e.type==='task.opened')since??=e.seq;
  else if(e.data?.scope!=='partial')since=null;
  else if(since===null||e.type==='task.scope_given')since=e.seq;
 }
 return since??0;
}
// The report of partial work a writer's next revision n of a draft is kept as when it says nothing of its scope (#309): none
// where a fix was given since the report (grant: the one the writer has, with when it was given), or partial is given anyway.
export function partialReported(db:Rdb,draft:number,n:number,grant:{scope:'partial'|'fix',seq:number}|null|undefined):Report|null{
 if(grant?.scope==='partial')return null;
 const r=reportBefore(db,draft,n);
 return r?.scope==='partial'&&!(grant?.scope==='fix'&&grant.seq>r.seq)?r:null;
}
// A revision an older hub made that says nothing of its scope and was kept as a fix, or that the last release kept no scope of
// and is a fix by its message and grant (scopeAt), after an earlier one reported partial work (#309): its first publication
// would close the issue, so it is refused (publish.ts, reviewedAs). Not where this hub made it (draft.revised says report),
// nor where its writer was given fix in so many words after the report and before it (grantsTo: a context-only change that
// repeats the scope it had gives none).
export function unsafeFix(db:Rdb,r:Revision):Report|null{
 const scope=scopeAt(db,r);
 if(!scope||scope.partial)return null;
 const e=eventsOf(db,{type:'draft.revised',data:like(`%"draft":${r.draft}%`)}).find(e=>e.data?.draft===r.draft&&e.data.revision===r.n);
 if(e&&'report' in e.data)return null;
 const output=outputOf(db,r);
 if(output===undefined||scopeSaid(output)!==null)return null;
 const report=reportBefore(db,r.draft,r.n),made=e?.seq??Infinity;
 if(report?.scope!=='partial')return null;
 const fixed=grantsTo(db,r.task).some(g=>g.seq>report.seq&&g.seq<made&&g.scope==='fix');
 return fixed?null:report;
}
// The writer rounds a draft used: its revisions after the first, without those that only brought it up to its base.
export const roundsUsed=(db:Rdb,draft:number)=>db.count('draft_revision',{draft,n:gt(1),refresh:0});
// The writer rounds a draft may have: the budget and what was granted. Where one was granted after more were refused, or where
// the budget alone would not fund it (a smaller one since), each such grant is one round more than were used when it was given,
// whatever the budget is or becomes (round_cap): a larger one takes back no "No more rounds", a smaller one no grant.
export const roundsMax=(d:Pick<Draft,'granted'|'round_cap'>,budget:number)=>d.round_cap??budget+d.granted;
export const roundsSpent=(db:Rdb,d:Pick<Draft,'id'|'granted'|'round_cap'>,budget:number)=>roundsUsed(db,d.id)>=roundsMax(d,budget);
// Whether a round needs somebody's word: they are spent, or the question about them is on the draft, open or refused (also for an
// earlier revision). The hub opens none by itself then, and asks (drafts.ts, ask).
export const roundsClosed=(db:Rdb,d:Pick<Draft,'id'|'granted'|'round_cap'|'question'>,budget:number)=>d.question!==null||roundsSpent(db,d,budget);
// The draft a pull request publishes (its pull_url), not closed, or null.
export const draftOfPull=(db:Rdb,repo:string,number:number):Draft|null=>{
 const {pull}=liveDrafts(db);
 return own(pullKeysOf(db,repo,number).map(u=>pull.get(u)).find(d=>d!==undefined));
};
// A task that reviews a draft revision: it needs a node that applies the revision first (ready drafts).
export const reviewsDraft=(t:{kind:string,draft?:number|null,draft_rev?:number|null,role:string,parent:number|null})=>
 t.kind==='issue'&&t.draft!=null&&t.draft_rev!=null&&!isWriter(t.role);
// How the draft's side of a conflict is named in the files of a round that brings it up to its base.
export const oursLabel=(revision:number)=>`draft revision ${revision}`;
// The writers at work on a draft now, each to make its next revision.
export const writersOn=(db:Rdb,draft:number)=>db.find<{id:number,role:string}>('task',{draft,kind:'issue',parent:null,state:live},{order:'id',cols:['id','role']}).filter(t=>isWriter(t.role));
const writingText=(w:{id:number,role:string}[])=>`${w.map(t=>`${t.role} (task ${t.id})`).join(', ')} is writing the next revision`;
// Why revision n of a draft is not to be written to GitHub any more (publish.ts, right before each write; #259): a writer at
// work on the draft, or a revision after n. As the store is now, never as an event told it. null: neither.
export function overtaken(db:Rdb,draft:number,n:number):string|null{
 const w=writersOn(db,draft),last=latestRevision(db,draft);
 return w.length?writingText(w):last&&last.n>n?`revision ${last.n} (task ${last.task}) is newer`:null;
}
// The files a patch changes (both sides of a rename or a deletion), for rules' when.paths.
export function patchFiles(patch:string):string[]{
 const out=new Set<string>();
 for(const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)){out.add(m[1]!);out.add(m[2]!)}
 return [...out];
}
// Where the draft talks to people: its issue's room (rooms.ts), where its writers and reviewers talk.
export function draftRoom(_db:Rdb,d:Draft):string|null{
 return itemRoom(d.repo,d.number);
}
const note=(emit:Emit,room:string,text:string,o:{kind?:'note'|'question',mentions?:string[],reply_to?:number,[k:string]:unknown}={})=>
 emit('room.message',room,{from:{kind:'brain',name:'hub'},text,...o,kind:o.kind??'note',mentions:o.mentions??[]},false);
// What the rounds question offers; an answer that says the second grants nothing, and asks what becomes of the draft.
const noMore='No more rounds',oneMore='One more round',tryAgain='Try again',leaveIt='Leave it';
const roundsOptions=[{label:oneMore,detail:'A writer continues the draft once more, with what is asked of it, and its new revision is reviewed again.'},
 {label:noMore,detail:'No more automatic rounds: the lead decides whether to take it over, publish or close it, and people do if the lead does not in time.'}];

// What became of a refusal of more rounds (disposition.ts), while it is about the revision the draft is at; null when it
// never was refused, or a newer revision overtook the decision.
export function dispositionOf(db:Rdb,d:Pick<Draft,'id'|'state'|'disposition'>):Disposition|null{
 const x=d.state==='closed'?null:parseDisposition(d.disposition);
 return x&&latestRevision(db,d.id)?.n===x.revision?x:null;
}
// Whether the hub opens no writer on the draft by itself: while what becomes of it is open, and once it is recorded. A round
// that only brings it up to its base (refresh) is no writer round, and goes on where it is published as it is.
export function writerStopped(db:Rdb,d:Draft,refresh:boolean):boolean{
 const x=dispositionOf(db,d);
 return !!x&&!(refresh&&x.choice==='publish');
}
// Whether the hub neither publishes nor merges the draft by itself (pipeline.ts; publish.ts, a try's timer or a start): once
// more rounds were refused, until it is to be published as it is. No more rounds is no word to publish it, and a take over
// or a closing is one against it. What is published by an explicit draft_publish since goes on (publish.ts, stayed).
export function handsOff(db:Rdb,d:Pick<Draft,'id'|'state'|'disposition'>):Disposition|null{
 const x=dispositionOf(db,d);
 return x&&x.choice!=='publish'?x:null;
}
// Of those, what stops the lead's own draft_publish, task_republish and item_merge too: a person or an operator decided to take
// it over or to close it. An operator's token still does, and "Publish it as it is" from one who decides it ends the stop.
export function againstLead(db:Rdb,d:Pick<Draft,'id'|'state'|'disposition'>):Disposition|null{
 const x=handsOff(db,d);
 return x?.choice&&byPeople(x)?x:null;
}
export const leadStopped=(x:Disposition)=>`${decisionSaid(x)}, and the lead does not act against that: an operator does (their token, or on GitHub), or whoever decides it answers question ${x.question} with "${PUBLISH_AS_IS}" first`;
// Where the draft is published, for what is said of the decision.
export const whereOf=(db:Rdb,d:Draft)=>({pull:d.pull_url,out:!!d.pull_url&&(d.published_rev??0)>=(latestRevision(db,d.id)?.n??0)});
type Asks='rounds'|'refresh'|'disposition';
// The hub's questions about a draft are over without an answer (about: only those): said as a reply to each, also
// to what the lead made of it for a person (passes), so they leave every "Needs you".
function closeQuestions(emit:Emit,db:Rdb,d:Draft,why:string,about?:Asks){
 const room=draftRoom(db,d),all=room===null?[]:eventsOf(db,{subject:room,type:'room.message'});
 const asks=(q:{seq:number,data:any}):Asks=>q.seq===d.question?'rounds':q.data.about==='disposition'?'disposition':'refresh';
 const open=all.filter(q=>q.data?.kind==='question'&&(q.data.draft===d.id||q.seq===(d.question??0))&&!repliedTo(db,q)).filter(q=>!about||asks(q)===about).map(q=>q.seq);
 const copies=open.flatMap(seq=>all.filter(q=>q.data?.passes===seq&&!repliedTo(db,q)).map(q=>q.seq));
 for(const seq of [...open,...copies])note(emit,room!,why,{reply_to:seq});
}

// A writer asked for on a draft's pull request (a give, a rule): the draft continues on its
// issue, so the task opens there and its result is the draft's next revision, which draft_publish pushes
// to the pull request. null when the pull request is no draft's or the role does not write.
export function publishedWriter(db:Rdb,o:{repo:string,kind:string,number:number,role:string}){
 if(o.kind!=='pr'||!isWriter(o.role))return null;
 const d=draftOfPull(db,o.repo,o.number);
 const last=d&&latestRevision(db,d.id);
 const t=last&&db.get<{title:string,body:string|null,base:string|null,target:string|null,author_id:number|null}>('task',{id:last.task},{cols:['title','body','base','target','author_id']});
 if(!d||!t)return null;
 return {repo:d.repo,kind:'issue' as const,number:d.number,ref:d.base_ref,base:t.base,target:t.target,title:t.title,body:t.body,authorId:t.author_id};
}
// Where a new task on an issue starts (coordinator.open): a writer continues the draft from its
// latest revision (its patch, on the draft's base commit); any other role reviews that revision.
// refresh (pipeline.ts): a newer commit of the base branch with that revision merged into it, where a writer
// starts instead; only for the revision it was made from.
export type Refresh={revision:number,ref:string,patch:string,marked:string[],only:boolean,round?:string};
export function startFrom(db:Rdb,o:{repo:string,kind:string,number:number,role:string,refresh?:Refresh}){
 if(o.kind!=='issue')return null;
 const d=liveDraft(db,o.repo,o.number);
 const last=d&&latestRevision(db,d.id);
 if(!d||!last)return null;
 const writer=isWriter(o.role),r=writer&&o.refresh?.revision===last.n?o.refresh:null;
 return {draft:d.id,rev:last.n,ref:r?.ref??d.base_ref,writer,patch:r?.patch??last.patch,marked:r?.marked,round:r?.round,refresh:r?.only===true};
}

// The initial patch is replaced by checkpoints. Keep the merge's marked paths separately, including
// an empty list for a clean refresh. Older tasks have only the generated labels to go by.
function unresolved(db:Rdb,task:number,patch:string,revision:number,base:string|null){
 const marked=eventsOf(db,{type:'draft.refresh_paths',subject:String(task)})[0]?.data.marked as string[]|undefined;
 const ours=markerOurs(oursLabel(revision)),theirs=`>>>>>>> ${base}`;
 if(!marked)return patch.split('\n').some(l=>l.startsWith('+')&&[ours,theirs].includes(l.slice(1).trim()));
 if(!marked.length)return false;
 const paths=new Set(marked);
 try{
  return parsePatch(patch).some(f=>((f.to&&paths.has(f.to))||(f.from&&paths.has(f.from)))&&
   f.hunks.some(h=>h.lines.some(l=>l.startsWith('+')&&[ours,'=======',theirs].includes(l.slice(1).trim()))));
 }catch(e){
  if(e instanceof PatchError)return true;
  throw e;
 }
}

// Whether a task's result can go anywhere but to another task: become a revision of a draft (revise) or reach GitHub
// (publish.ts). A subtask's goes to its parent alone, and only for that is it exempt from a readiness record (readiness.ts).
export const delivers=(t:{parent:number|null})=>t.parent===null;

// A top-level task on an issue finished with a patch (coordinator.done, in the same write): its patch
// becomes the next revision of the issue's draft, or the first of a new draft. Only a result that
// continues the latest revision does: a writer that started from it. Anything else is kept on its task
// and said why (draft.kept): a role that reviews revisions, a writer that started from an older
// revision or before the draft, or no change to the latest revision.
// grant: the scope the lead or a person gave that its writer has (coordinator.ts, grantOf), with when it was given.
export function revise(emit:Emit,db:Rdb,now:number,t:{id:number,repo:string,kind:string,number:number,ref:string,base:string|null,target:string|null,
 role:string,parent:number|null,patch:string,output:string|null,scope_given?:string|null,attempts:number,draft?:number|null,draft_rev?:number|null,
 grant?:{scope:'partial'|'fix',seq:number}|null}):{draft:number,revision:number}|null{
 if(!delivers(t)||t.kind!=='issue'||!t.patch.trim())return null;
 const subject=`${t.repo}#${t.number}`;
 const kept=(reason:string,draft?:number)=>{emit('draft.kept',String(t.id),{repo:t.repo,number:t.number,...draft?{draft}:{},reason},false);return null};
 let d=liveDraft(db,t.repo,t.number);
 if(d){
  const last=latestRevision(db,d.id);
  if(t.draft!==d.id)return kept(`It did not start from the draft of ${subject}, which another task began meanwhile: the result is kept on this task, not made a revision.`,d.id);
  if(!isWriter(t.role))return kept(`Role ${t.role} reviews draft revisions: its changes are kept on this task, not made a revision. Give a writer (fix) to change the draft.`,d.id);
  if(last&&t.draft_rev!==last.n)return kept(`It started from revision ${t.draft_rev}, and the draft is at revision ${last.n} now: the result is kept on this task, not made a revision.`,d.id);
  // The same change, with an answer to each review that refused it: the reviewers judge the answers, at a revision of its own.
  if(last&&last.patch===t.patch&&t.ref===d.base_ref&&!answered(db,t))return kept(`It changed nothing past revision ${last.n}${toAnswer(db,t).length?', and did not answer every review that asked for changes':''}.`,d.id);
  // Conflict markers the hub put into the files for this round (merge3.ts), still there: not a result.
  if(t.ref!==d.base_ref&&unresolved(db,t.id,t.patch,last?.n??0,d.base))return kept('It left merge conflicts unresolved: the result is kept on this task, not made a revision.',d.id);
 }else{
  if(t.draft!=null)return kept(`The draft it started from is closed: the result is kept on this task.`);
  // A draft begins with work that was agreed (readiness.ts): a reading role's patch is not.
  if(!isWriter(t.role)&&readinessRepos(db).has(t.repo.toLowerCase()))return kept(`Role ${t.role} reads, and a draft in this project begins with a writer's result: its changes are kept on this task, not made a revision.`);
  const id=db.insert('draft',{repo:t.repo,number:t.number,base_ref:t.ref,base:t.target??t.base,state:'open',created_at:now,updated_at:now}).id;
  db.update('task',{id:t.id},{draft:id,draft_rev:0});
  d=draftById(db,id)!;
 }
 const n=(latestRevision(db,d.id)?.n??0)+1,stands=d.refresh_task===t.id?dispositionOf(db,d):null;
 // One that says nothing of its scope is what the draft was last reported to be (#309): partial work stays partial until a
 // writer says SCOPE: fix or a fix is given since. The report is not made a scope given (scope_given): no later writer has it.
 const own=scopeOf(t),report=!own.partial&&scopeSaid(t.output)===null?partialReported(db,d.id,n,t.grant):null;
 const scope=report?scopeOf({...t,scope_given:'partial'}):own;
 db.insert('draft_revision',{draft:d.id,n,task:t.id,attempt:t.attempts,patch:t.patch,files:JSON.stringify(patchFiles(t.patch).slice(0,1000)),created_at:now,base_ref:t.ref,refresh:d.refresh_task===t.id?1:0,scope:scopeKey(scope)});
 // The draft's base is its current revision's: a round that started on a newer commit moves it there. What becomes of the
 // draft after "No more rounds", asked or decided, holds for a revision that only does that.
 db.update('draft',{id:d.id},r=>({...stands?{disposition:JSON.stringify({...stands,revision:n})}:{},base_ref:t.ref,refresh_task:r.refresh_task===t.id?null:r.refresh_task,updated_at:now}));
 d=draftById(db,d.id)!;
 emit('draft.revised',subject,{repo:t.repo,number:t.number,draft:d.id,revision:n,task:t.id,base_ref:d.base_ref,report:report?.revision??null},false);
 // What was to become of the revision before is no question any more.
 if(d.disposition&&!stands)closeQuestions(emit,db,d,`No answer is needed any more: the draft is at revision ${n}.`,'disposition');
 // What was said about an older revision is stale now, as results for an older head of a pull request are.
 for(const r of db.find<{id:number,role:string,draft_rev:number}>('task',Object.assign(raw('(and (not (nil? draft_rev)) (< draft_rev @n))',{n}),{draft:d.id,kind:'issue',parent:null,
  state:'done',stale_at:null,id:ne(t.id)}),{cols:['id','role','draft_rev']}).filter(r=>!isWriter(r.role))){
  db.update('task',{id:r.id},{stale_at:now});
  emit('task.stale',String(r.id),{repo:t.repo,number:t.number,ref:d.base_ref,draft:d.id,revision:r.draft_rev,now:n},true);
 }
 return {draft:d.id,revision:n};
}

// Why drafts.gate refused an item_give: a duplicate (a live writer, a writer on a draft's pull request),
// no triage yet, or the writer rounds spent. Kept in the audit trail (metrics counts duplicates).
export type GateRefusal='duplicate'|'triage'|'rounds';
// fixed-elsewhere: one per other Kinetic pull request that fixes the issue (fixed-elsewhere.ts), with its task, pull
// request, open or merged, and its stored scope (fix) or none (legacy); the first publication would be refused.
// With a waiver after a reopen (fixed-elsewhere.ts, draft_waive) the waived pull request is not one, and three more
// are checked: fixed-elsewhere-github, another pull request GitHub's timeline names as fixing the issue (open or
// merged); timeline-unread, the timeline could not be read to tell; approval-before-reopen, a required role's
// approval of the current revision that ended before the reopen the waiver names.
// publish-refused (#146): the first publication of the current revision was rejected (a deterministic refusal, such as
// an invalid migration line, or a base displaced or not provable, #176) or its automatic tries spent (spent), or any
// publication of it denied the App by GitHub (#198, deniedAt) or, for a later revision, the hub's own tries of it spent
// (triedOut): it waits for an explicit retry
// (draft_publish), which the blocker does not stop; nothing
// clears it by itself, a correction recorded since included.
// supersession-invalid (#343): a proposal of the current revision to retire an earlier migration line does not hold, so its
// first publication is refused before anything is written, whoever asks: a lead's correction or a new revision settles it.
export type DraftBlocker={kind:'held'|'published'|'running'|'verdict-changes'|'verdict-unclear'|'verdict-missing'|'missing-role'|'closed'|'approval-before-reopen'|'timeline-unread'|'consolidation-unreviewed'|'refresh-unreviewed'|'publish-refused'|'supersession-invalid',detail:string}
 |{kind:'fixed-elsewhere',detail:string,task:string,pull_url:string,pull_state:FixingPull['state'],scope:FixingPull['scope'],moved?:string}
 |{kind:'fixed-elsewhere-github',detail:string,pull_url:string,pull_state:FixingPull['state']};
// Pull requests by anyone that GitHub's timeline of an issue names as fixing it, open or merged, but those of the
// tasks given (their marker); throws when the timeline cannot be read (publish.ts, timelineFixes).
export type TimelineFixes=(repo:string,number:number,own:number[])=>Promise<{url:string,state:FixingPull['state']}[]>;
export type DraftStatus={repo:string,number:number,draft:number,state:Draft['state'],base_ref:string,base:string|null,pull_url:string|null,published_rev:number|null,
 revision:number,revisions:{n:number,task:string,by:string[],digest?:string,files:string[],created_at:number,compacted?:boolean,
  // Its writer report's BREAKING CHANGE: lines, by their pins (never their text), and what a correction did to each.
  migration?:{index:number,digest:string,length:number,valid:boolean,corrected?:'replaced'|'superseded'}[]}[],
 required_roles:string[],verdicts:{role:string,task:string,state:string,verdict:string|null,by:string|null,current:boolean}[],
 running:{role:string,task:string,state:string,revision:number|null}[],blockers:DraftBlocker[],ready:boolean,
 // The consolidation mark of an unpublished draft (draft_consolidate): its sources and heads.
 consolidation?:{sources:{number:number,head:string}[],revision:number,after_task:number,why:string,by:Record<string,unknown>},
 // The credit selection of a published draft (draft_credit_sources), and the credit commit added for it, if any.
 credit_sources?:{sources:{number:number,head:string}[],head:string,revision:number,after_task:number,why:string,by:Record<string,unknown>,credited:string|null},
 // The corrections of report migration lines recorded by draft_breaking replaces, oldest first.
 migration_corrections?:{sha?:string,parent?:string,tree?:string,revision:number,replaces:BreakingCorrection['replaces'],text?:string,why:string,by:Record<string,unknown>}[],
 // What the latest revision's report proposes to retire (SUPERSEDES:, #343) before the first publication, which applies it.
 migration_proposals?:Omit<Proposal,'resolve'>[],
 // The scope given or reported since its pull request was opened does not agree with it (scope-conflict.ts): it stops the
 // merge, not a publication, so it is no blocker here. scope_decision: the newest draft_scope, and whether it still holds.
 // Only draft_status asks for them (scopeOn), as the text is read from GitHub.
 scope_mismatch?:ScopeConflict,
 scope_decision?:Pick<ScopeDecision,'scope'|'from'|'head'|'base'|'revision'|'why'|'by'>&{holds:boolean},
 // The waiver in force after a reopen (draft_waive), when there is one.
 waiver?:Pick<ReopenWaiver,'task'|'pull_url'|'reopened'|'merged'|'why'|'by'>,
 rounds:{budget:number,granted:number,used:number,left:number,question:number|null},
 // What becomes of it after "No more rounds" at this revision (disposition.ts): open until it is recorded.
 disposition?:{state:'open'|'decided',since:number,question:number|null,choice?:DispositionChoice,why?:string|null,by?:DecidedBy,at?:number},
 // Other live work in the project whose paths touch this draft's (quality.ts): the lead merges or orders them.
 overlaps:ReturnType<typeof overlapsWith>,
 // Where the reviews' checks of the current revision ran, as reviewers reported them (integration-evidence.ts, #372): on the
 // assigned parent, on an integration into the base commit the hub last observed, or neither. Blocks nothing by itself.
 integration:Integration,
 // Its pull request's checks (pull-rounds.ts), and the rounds given from GitHub: people's review threads, failed checks.
 ci:Record<string,unknown>|null,
 // The current revision compared with the last approved one replayed onto its base (revision-compare.ts, #364), once recorded:
 // evidence for the reviewer, never an approval, and no blocker.
 comparison?:Comparison,
 github_rounds:{round:number,kind:string,task:string,state:string,head:string,revision:number|null,sha:string|null,findings:number}[]};
type Required=(d:Draft,last:Revision)=>Promise<string[]>;

// willPublish: whether the hub publishes this ready draft itself (pipeline.ts, auto-publish), said in draft.ready as autopublish.
export function drafts(store:Store,o:{rounds?:number,then?:RoundsThen,leadFirst?:()=>number,access?:Access,required?:Required,contributors?:(task:number)=>{login:string}[],willPublish?:(d:Draft,s:DraftStatus)=>boolean,timeline?:TimelineFixes,
 pullText?:(repo:string,number:number)=>Promise<LiveText&{state:string}>}={}){
 const {db}=store;
 const rounds=o.rounds??defaultRounds;
 const by=(task:number)=>db.get<{login:string|null}>('attempt',{task},{order:[['n','desc']],cols:['login']})?.login??null;
 const used=(d:Draft)=>roundsUsed(db,d.id);
 const githubRounds=(draft:number)=>db.find<{id:number,kind:string,task:number,state:string,head:string,revision:number|null,sha:string|null,findings:string}>(
  'draft_round',{draft},{order:'id'})
  .map(r=>({round:r.id,kind:r.kind,task:String(r.task),state:r.state,head:r.head,revision:r.revision,sha:r.sha,findings:(JSON.parse(r.findings).items??[]).length}));
 const spent=(d:Draft)=>roundsSpent(db,d,rounds);

 // What draft_status says of the scope of a published draft's pull request. Its title and description are read only when a
 // scope was said; when GitHub does not give them, what the hub recorded is compared and that they are unread is said.
 async function scopeOn(id:number):Promise<Pick<DraftStatus,'scope_mismatch'|'scope_decision'>>{
  let s=draftScope(db,draftById(db,id));
  if(!s||!s.newest&&!s.decision)return {};
  const {pull,draft:d}=s;
  let live:LiveText&{state:string}|null=null,error='';
  if(o.pullText)try{live=await o.pullText(pull.repo,pull.number)}catch(e){error=String((e as Error)?.message??e).slice(0,200)}
  s=draftScope(db,draftById(db,d.id))??s;
  const open=live?live.state==='open':!db.exists('item',{repo:ci(pull.repo),number:pull.number,state:'closed'});
  const x=s.decision,c=!open?null:scopeConflict(s,live)??(error?{reason:`whether the title and description of ${d.pull_url} agree with its scope could not be read: ${error}`,recovery:'ask again in a moment'}:null);
  return {...c?{scope_mismatch:c}:{},...x?{scope_decision:{scope:x.scope,from:x.from,head:x.head,base:x.base,revision:x.revision,why:x.why,by:x.by,holds:decisionHolds(s,live)}}:{}};
 }

 // The draft of an issue: its revisions, the verdicts of the roles the rules require at its current
 // revision, what runs, what blocks its publication, and its rounds. null when the issue has none.
 async function status(repo:string,number:number):Promise<DraftStatus|null>{
  const d=liveDraft(db,repo,number)??db.get<Draft>('draft',{repo:ci(repo),number},{order:[['id','desc']]});
  if(!d)return null;
  const last=latestRevision(db,d.id)!;
  const corrections=breakingCorrections(db,d.id),fixes=migrationFixes(corrections);
  const revisions=db.find<Revision>('draft_revision',{draft:d.id},{order:'n'})
   .map(r=>{
    const lines=migrationLines(outputOf(db,r)).map(l=>{
     const fix=fixes.get(`${r.n}:${l.index}`),corrected=fix?.digest===l.digest?fix.text?'replaced' as const:'superseded' as const:undefined;
     return {index:l.index,digest:l.digest,length:l.length,valid:l.text!==null,...corrected?{corrected}:{}};
    });
    // digest: SHA-256 hex of the revision's patch, which a node bound to one interrupted review names (HUB.md).
    return {n:r.n,task:String(r.task),by:(o.contributors?.(r.task)??[]).map(c=>c.login),...r.compacted?{}:{digest:createHash('sha256').update(r.patch).digest('hex')},files:(JSON.parse(r.files) as string[]).slice(0,100),created_at:r.created_at,...r.compacted?{compacted:true}:{},...lines.length?{migration:lines}:{}};
   });
  const tasks=db.find<{id:number,role:string,state:string,verdict:string|null,draft_rev:number|null,stale_at:number|null}>(
   'task',{credit_selection:null,draft:d.id,kind:'issue',parent:null},{order:'id',cols:['id','role','state','verdict','draft_rev','stale_at']});
  const required=o.required?await o.required(d,last):[];
  // A consolidation: reviews given before it was marked (or marked again) do not count for its first publication.
  const mark=pinned(db,d),counts=(t:{id:number,role:string})=>isWriter(t.role)||countsForReview(mark,t.id);
  // A published consolidation's credit sources (draft_credit_sources), shown; they block nothing.
  const cs=d.state==='published'?creditSourcesOf(db,d.id):null;
  const verdicts:DraftStatus['verdicts']=[];
  const blockers:DraftBlocker[]=[];
  if(d.state==='closed')blockers.push({kind:'closed',detail:'the draft is closed'});
  // A hold on the draft (draft_hold, kept in pr_hold under the issue's number): nothing publishes it until released.
  const h=db.get<{by:string,by_kind:string,why:string}>('pr_hold',{repo:d.repo.toLowerCase(),number:d.number});
  if(h&&d.state!=='closed')blockers.push({kind:'held',detail:`held by ${h.by} (${h.by_kind}): ${h.why}`});
  const refused=refusedPublication(db,d,last);
  if(refused)blockers.push({kind:'publish-refused',detail:`the ${refused.later?'':'first '}publication of revision ${last.n} (task ${refused.task}) was refused and waits for an explicit retry (draft_publish): ${refused.error}`});
  const unsound=supersessionRefusal(db,d,last);
  if(unsound)blockers.push({kind:'supersession-invalid',detail:unsound});
  if(d.published_rev!==null&&d.published_rev>=last.n)blockers.push({kind:'published',detail:`revision ${last.n} is on ${d.pull_url} already`});
  const running=tasks.filter(t=>['open','assigned','waiting'].includes(t.state)).map(t=>({role:t.role,task:String(t.id),state:t.state==='open'?'queued':t.state==='assigned'?'running':'waiting',revision:t.draft_rev}));
  const writing=writersOn(db,d.id);
  if(writing.length)blockers.push({kind:'running',detail:writingText(writing)});
  const reading=running.filter(r=>!isWriter(r.role)&&r.revision===last.n);
  if(reading.length)blockers.push({kind:'running',detail:`${reading.map(w=>`${w.role} (task ${w.task}) ${w.state}`).join(', ')} at revision ${last.n}`});
  const against:string[]=[],unclear:string[]=[],unread:string[]=[],missing:string[]=[],approved:{role:string,id:number}[]=[];
  for(const role of [...new Set([...tasks.filter(t=>!isWriter(t.role)).map(t=>t.role),...required])]){
   const mine=tasks.filter(t=>t.role===role);
   const atRev=mine.filter(t=>t.draft_rev===last.n&&t.state==='done'&&t.stale_at===null&&counts(t)).at(-1);
   const shown=atRev??mine.filter(t=>t.state==='done').at(-1);
   if(shown)verdicts.push({role,task:String(shown.id),state:shown.state,verdict:shown.verdict,by:by(shown.id),current:!!atRev});
   if(!required.includes(role))continue;
   if(!atRev){if(!reading.some(r=>r.role===role))missing.push(role);continue}
   const name=`${role} (task ${atRev.id})`;
   if(atRev.verdict==='changes')against.push(name);
   else if(atRev.verdict==='comment')unclear.push(name);
   else if(atRev.verdict!=='approve')unread.push(name);
   else approved.push({role,id:atRev.id});
  }
  if(against.length)blockers.push({kind:'verdict-changes',detail:`${against.join(', ')} asked for changes at revision ${last.n}`});
  if(unclear.length)blockers.push({kind:'verdict-unclear',detail:`${unclear.join(', ')} could not tell at revision ${last.n} (VERDICT: comment)`});
  if(unread.length)blockers.push({kind:'verdict-missing',detail:`${unread.join(', ')} finished at revision ${last.n} without a VERDICT line`});
  if(missing.length)blockers.push({kind:'missing-role',detail:`the project's rules want ${missing.join(', ')} at revision ${last.n}, not done yet`});
  // Explicit refreshes need approval even if no review role is required. Keep automatic policy unchanged.
  // An unpublished refreshed revision is carried by every later one: only an approval of the current revision clears it.
  const refreshed=revisions.filter(r=>r.n>(d.published_rev??0)&&eventsOf(db,{type:'draft.refresh_requested',subject:r.task}).length).at(-1);
  if(!required.length&&refreshed&&!verdicts.some(v=>v.current&&v.verdict==='approve'))
   blockers.push({kind:'refresh-unreviewed',detail:`the requested refresh of revision ${refreshed.n} needs a review approval at revision ${last.n}`});
  // A consolidation goes out after a review that saw its sources approved the revision, whatever the rules require.
  if(mark&&!tasks.some(t=>!isWriter(t.role)&&counts(t)&&t.draft_rev===last.n&&t.state==='done'&&t.stale_at===null&&t.verdict==='approve'))
   blockers.push({kind:'consolidation-unreviewed',detail:`the draft is marked as a consolidation of ${sourceList(mark)} (task ${mark.after_task} was the newest then): no review given since approved revision ${last.n}`});
  // Not published yet: its first publication opens a pull request for the issue, which another fixing it refuses.
  // Neither the latest revision's task nor the one publishing the draft (pull_task) is another.
  // A waiver after a reopen (draft_waive) takes out the one pull request it names, and only while it holds.
  const w=reopenWaiver(db,d);
  const own=[Number(last.task),...d.pull_task===null?[]:[d.pull_task]];
  const fixing=d.state==='open'?fixingPulls(db,d.repo,d.number,own):[];
  const waived=(url:string)=>!!w&&samePull(db,d.repo,url,w.pull_url);
  for(const p of blockingFixing(db,d,last))
   blockers.push({kind:'fixed-elsewhere',detail:`${describeFixing(p)} already fixes ${d.repo}#${d.number}`,task:String(p.task),pull_url:p.pull_url,pull_state:p.state,scope:p.scope,...p.moved?{moved:p.moved}:{}});
  if(w){
   // Approvals count from the reopen on: one that ended before it was given for the issue as it was then.
   const early=approved.filter(a=>(eventsOf(db,{type:'task.done',subject:String(a.id)}).at(-1)?.seq??0)<w.reopened.seq);
   if(early.length)blockers.push({kind:'approval-before-reopen',detail:`${early.map(a=>`${a.role} (task ${a.id})`).join(', ')} approved revision ${last.n} before ${d.repo}#${d.number} was reopened: the waiver of ${w.pull_url} needs approvals given since`});
   // Anyone's pull request that says it fixes the issue, as the publication checks on a retry: only the waived one is not.
   if(!o.timeline)blockers.push({kind:'timeline-unread',detail:`GitHub's timeline of ${d.repo}#${d.number} cannot be read here to check for another pull request fixing it`});
   else try{
    for(const p of await o.timeline(d.repo,d.number,own))
     if(!waived(p.url)&&!fixing.some(f=>samePull(db,d.repo,f.pull_url,p.url)))
      blockers.push({kind:'fixed-elsewhere-github',detail:`${p.url} (${p.state}) already fixes ${d.repo}#${d.number}, as GitHub's timeline shows`,pull_url:p.url,pull_state:p.state});
   }catch(e){blockers.push({kind:'timeline-unread',detail:`GitHub's timeline of ${d.repo}#${d.number} could not be read to check for another pull request fixing it: ${String((e as Error)?.message??e).slice(0,200)}`})}
  }
  const u=used(d),x=dispositionOf(db,d),proposed=proposalsShown(db,d,last.n),compared=comparisonOf(db,d.id,last.n);
  return {repo:d.repo,number:d.number,draft:d.id,state:d.state,base_ref:d.base_ref,base:d.base,pull_url:d.pull_url,published_rev:d.published_rev,
   revision:last.n,revisions,required_roles:required,verdicts,running,blockers,ready:blockers.length===0,
   ...mark?{consolidation:{sources:mark.sources,revision:mark.revision,after_task:mark.after_task,why:mark.why,by:mark.by}}:{},
   ...cs?{credit_sources:{sources:cs.sources,head:cs.head,revision:cs.revision,after_task:cs.after_task,why:cs.why,by:cs.by,credited:creditedFor(db,cs)?.sha??null}}:{},
   ...corrections.length?{migration_corrections:corrections.map(c=>({...c.sha?{sha:c.sha,parent:c.parent,tree:c.tree}:{},revision:c.revision,replaces:c.replaces,...c.text?{text:c.text}:{},why:c.why,by:c.by}))}:{},
   ...proposed.length?{migration_proposals:proposed}:{},
   ...w?{waiver:{task:w.task,pull_url:w.pull_url,merged:w.merged,reopened:w.reopened,why:w.why,by:w.by}}:{},
   rounds:{budget:rounds,granted:d.granted,used:u,left:Math.max(0,roundsMax(d,rounds)-u),question:d.question},
   ...x?{disposition:{state:x.choice?'decided' as const:'open' as const,since:x.since,question:x.question,...x.choice?{choice:x.choice,why:x.why??null,by:x.by,at:x.at}:{}}}:{},
   overlaps:d.state==='closed'?[]:overlapsWith(db,d.repo,d.number,JSON.parse(last.files) as string[]),
   integration:integrationOf(db,d,last),
   ci:parseCi(d.ci),...compared?{comparison:compared}:{},github_rounds:githubRounds(d.id)};
 }

 // The rounds a lead may grant a draft by itself, as many as its budget; past them people decide.
 const leadMay=(d:Draft)=>o.then!=='design'&&eventsOf(db,{type:'draft.granted',subject:`${d.repo}#${d.number}`}).filter(e=>e.data?.draft===d.id&&['lead','advisor'].includes(e.data.by?.scope)).length<rounds;
 const replied=(seq:number)=>{const q=db.get<{seq:number,subject:string}>('event',{seq},{cols:['seq','subject']});return !!q&&repliedTo(db,q)};
 // Its questions are over (closeQuestions); the one about rounds is then no longer kept on it.
 function withdraw(d:Draft,why:string,about?:Asks){
  store.write(emit=>{
   const now=draftById(db,d.id)!;
   closeQuestions(emit,db,now,why,about);
   if(now.question!==null&&(about===undefined||about==='rounds'))db.update('draft',{id:now.id},{question:null,updated_at:store.now()});
  });
 }
 // A round that was to bring the draft up to its base ended without a revision: whether to try again is the lead's
 // to say first, then people's. Until then, and after "Leave it", the hub gives no other from this revision.
 function askRefresh(d:Draft,t:{id:number,state:string},base:string){
  store.write(emit=>{
   const now=draftById(db,d.id)!,room=draftRoom(db,now);
   if(!room)return;
   createRoom(emit,store,room,false,taskOf(room)??undefined);
   note(emit,room,[`@operators and the maintainers of ${now.repo}: the draft for ${now.repo}#${now.number} conflicts with ${base}, and the round to bring it up to date (task ${t.id}) ended without a revision (${t.state==='done'?'its result was not usable: see the task':t.state}).`,'',
    `Answer "${tryAgain}" for another such round (none of the draft's writer rounds), or "${leaveIt}".`].join('\n'),
    {kind:'question',mentions:['operators','maintainers'],options:[{label:tryAgain,detail:'The hub gives another round, from the base branch as it is then.'},{label:leaveIt,detail:'The draft stays in conflict until someone gives a writer, publishes or closes it.'}],
     about:'refresh',draft:now.id,refresh:t.id,...leadFirst(o.leadFirst?.()??0,store.now())});
  });
 }
 // Whether another round may follow one (task t) that failed to bring the draft up to its base: undefined, nobody was asked yet.
 function refreshAgain(t:number):boolean|undefined{
  const q=eventsOf(db,{type:'room.message',data:like('%"about":"refresh"%')}).find(e=>e.data?.refresh===t&&e.data.about==='refresh');
  if(!q)return undefined;
  // The latest word of one who decides (rooms.ts, undecided), so a later "Try again" takes back a "Leave it".
  const d=eventsOf(db,{subject:q.subject,type:'room.message',seq:gt(q.seq)}).filter(e=>e.data?.reply_to===q.seq&&e.data.undecided!==true
   &&(e.data.kind==='answer'||(e.data.kind==='message'&&e.data.from?.kind==='person'))).at(-1)?.data??null;
  return !!d&&!String(d.choice??d.text??'').trim().toLowerCase().startsWith(leaveIt.toLowerCase());
 }
 // When and by whom more rounds were refused under the question kept on the draft; null when it has no such answer. A
 // person's or an operator's word outranks the lead's, whichever came last.
 // Only replies that pick one of the two options count: a "Thanks" under it neither refuses nor takes a refusal back. The
 // lead says it in a message where the question was not its own (rooms.ts keeps the option it picked in the text): that
 // refuses only where it did when it was said, the lead then free to grant a round (draft.undecided records it); else it is
 // only advice, whatever the budget becomes since.
 // before: what was said before that message only.
 function refusal(d:Draft,before?:number):{at:number,by:DecidedBy|null}|null{
  const q=d.question===null?null:db.get<{seq:number,subject:string}>('event',{seq:d.question,type:'room.message'},{cols:['seq','subject']});
  if(!q)return null;
  const counts=({ts,data:m}:{ts:number,data:any})=>m.kind==='answer'||m.kind==='message'&&(m.from?.scope!=='lead'||saysNoMore(m)
   &&eventsOf(db,{type:'draft.undecided',subject:`${d.repo}#${d.number}`}).some(e=>e.data?.draft===d.id&&e.data.since===ts));
  const all=db.find<{seq:number,ts:number,data:string}>('event',{subject:q.subject,type:'room.message',seq:gt(q.seq),data:like(`%"reply_to":${q.seq}%`)},{order:'seq',cols:['seq','ts','data']})
   .filter(e=>before===undefined||e.seq<before).map(e=>({ts:e.ts,data:JSON.parse(e.data)}))
   .filter(x=>x.data.reply_to===q.seq&&x.data.undecided!==true&&decider(x.data.from)!==null&&(saysNoMore(x.data)||saysOneMore(x.data))&&counts(x));
  const a=all.findLast(x=>x.data.from?.scope!=='lead')??all.at(-1);
  return a&&saysNoMore(a.data)?{at:a.ts,by:decider(a.data.from)}:null;
 }
 // Who says something that decides about a draft, or null: agents decide nothing.
 const decider=(from:any):DecidedBy|null=>isLeadKind(from?.kind)&&from.scope?{kind:from.scope==='lead'?'lead':'operator',name:String(from.name??'')}
  :from?.kind==='person'?{kind:'person',name:String(from.login??'')}:null;
 // What a person or an operator said that stops the lead from giving the draft a writer, or null: what becomes of it, else
 // no more rounds, until one of them opens a round again. The lead's own word is the lead's to take back.
 function stopped(d:Draft):string|null{
  const x=dispositionOf(db,d);
  if(x?.choice&&byPeople(x))return decisionSaid(x);
  const r=refusal(d);
  return r?.by&&r.by.kind!=='lead'?`${r.by.name} said no more rounds on ${minute(r.at)}`:null;
 }
 // Not when it weighs the other ("No more rounds, or one more round"; disposition.ts undecidedSaid), unless picked.
 const saysNoMore=(m:{choice?:unknown,text?:unknown})=>{const s=String(m.choice??m.text??'').trim();return s.toLowerCase().startsWith(noMore.toLowerCase())&&(typeof m.choice==='string'||!undecidedSaid(noMore,s))};
 // In so many words: "One more round is not needed" and "One more round? No" do not say it.
 const saysOneMore=(m:{choice?:unknown,text?:unknown})=>picks(oneMore,m.choice,m.text)!==null;
 // What becomes of a draft whose rounds were refused is undecided from then on (since), for the revision it is at: kept
 // on the draft, once, and asked about (ask) in one question of three answers, the lead's first. Nothing changes where
 // a decision of this revision is asked about or recorded already.
 function undecided(d:Draft,since:number,ask:boolean,why=''){
  store.write(emit=>{
   const now=draftById(db,d.id)!,last=latestRevision(db,now.id),there=dispositionOf(db,now);
   if(now.state==='closed'||!last||there&&(!ask||there.choice||there.question!==null))return;
   const x:Disposition=there??{revision:last.n,since,rounds:now.question,question:null},room=ask?draftRoom(db,now):null;
   if(room){
    createRoom(emit,store,room,false,taskOf(room)??undefined);
    const first=leadFirst(o.leadFirst?.()??0,store.now()),options=dispositionOptions(whereOf(db,now));
    const head=now.pull_url?db.get<{head:string|null}>('item',{repo:ci(now.repo),number:Number(/\/pull\/(\d+)$/.exec(now.pull_url)?.[1]??0),kind:'pr'},{cols:['head']})?.head:null;
    const text=plainQuestion({to:`@operators and the maintainers of ${now.repo}:`,
     happened:`the draft for ${now.repo}#${now.number} (revision ${last.n}${now.pull_url?`, published as ${now.pull_url}`:', not published'}) used its writer rounds, and "${noMore}" was the answer to another. What becomes of it is undecided since ${minute(x.since)}.${why?` ${why}`:''}`+
      (head&&now.pushed_sha&&head!==now.pushed_sha?' Someone pushed to the pull request since Kinetic did.':''),
     need:'say what becomes of it. Until one of these is the answer it stays listed as undecided.',options,
     lead:`${'lead_until' in first?'this is yours to decide first; people are asked if you do not in time. ':''}Answer with one of the three and why ("${TAKE}: REASON"). It grants no round.`});
    x.question=note(emit,room,text,{kind:'question',mentions:['operators','maintainers'],options,about:'disposition',draft:now.id,...first}).seq;
    emit('draft.undecided',`${now.repo}#${now.number}`,{repo:now.repo,number:now.number,draft:now.id,revision:x.revision,since:x.since,question:x.question,room,...'lead_until' in first?{lead:true}:{}},false);
   }
   db.update('draft',{id:now.id},{disposition:JSON.stringify(x),updated_at:store.now()});
  });
 }
 // An answer to that question, by somebody who decides it (rooms.ts marks the others): recorded with who, why and when,
 // and nothing more is done. A person's may replace the lead's, never the other way round.
 function decide(e:{subject:string,ts:number,data:any}){
  const q=db.get<{seq:number,data:string}>('event',{seq:e.data.reply_to,type:'room.message'},{cols:['seq','data']}),asked=q&&JSON.parse(q.data);
  if(!q||asked.about!=='disposition'||asked.passes!==undefined||!Number.isSafeInteger(asked.draft))return;
  const said=dispositionSaid(e.data.choice,e.data.text),from=e.data.from??{},by=decider(from);
  if(!said||!by||by.kind==='lead'&&!said.why||by.kind==='person'&&o.access&&!o.access.maintains({kind:'person',login:by.name,account:typeof from.account==='number'?from.account:null},itemOf(e.subject)?.repo??''))return;
  store.write(emit=>{
   const d=draftById(db,asked.draft),x=d&&dispositionOf(db,d);
   if(!d||!x||x.question!==q.seq){
    note(emit,e.subject,`That decision changes nothing: ${!d||d.state==='closed'?'the draft is closed':`the draft moved on to revision ${latestRevision(db,d.id)?.n} or was given another round since the question`}.`);
    return;
   }
   // The same decision said again by the same one (a retry, a second click) is recorded once.
   if(x.choice===said.choice&&x.by?.kind===by.kind&&x.by.name===by.name&&(x.why??null)===said.why){note(emit,e.subject,`Already recorded: ${decisionSaid(x)}.`);return}
   if(x.choice&&x.by?.kind!=='lead'&&by.kind==='lead'){note(emit,e.subject,`This stays as it is: ${decisionSaid(x)}. The lead's answer does not replace a person's.`);return}
   const now:Disposition={...x,choice:said.choice,why:said.why,by,at:e.ts};
   db.update('draft',{id:d.id},{disposition:JSON.stringify(now),updated_at:store.now()});
   emit('draft.decided',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:x.revision,choice:said.choice,why:said.why,by,question:q.seq,...x.choice?{was:x.choice}:{}},false);
   if(said.choice!=='publish')closeQuestions(emit,db,d,'No answer is needed any more: no round brings the draft up to its base after this decision.','refresh');
   note(emit,e.subject,`Recorded for the draft of ${d.repo}#${d.number} at revision ${x.revision}: ${decisionSaid(now)}. Next: ${actsNext(now,whereOf(db,d))}.`);
  });
 }
 // At start: drafts refused more rounds before the hub kept what becomes of them are undecided since then. Nothing is
 // asked or said here, however many there are: askUndecided does, one per project at a time.
 function markUndecided(){
  for(const d of db.find<Draft>('draft',{state:ne('closed')},{order:'id'})){
   const r=d.question===null||parseDisposition(d.disposition)?null:refusal(d);
   if(r)undecided(d,Math.max(r.at,latestRevision(db,d.id)?.created_at??0),false);
  }
 }
 // Asks about the undecided drafts nobody was asked about yet: at most one of each project per pass, the oldest first,
 // none where work runs on it, in a paused project or on an item known closed.
 function askUndecided(){
  const asked=new Set<string>();
  for(const {d} of db.find<Draft>('draft',{state:ne('closed')},{order:'id'}).filter(d=>d.disposition).map(d=>({d,x:dispositionOf(db,d)}))
   .filter(({x})=>x&&!x.choice&&x.question===null).sort((a,b)=>a.x!.since-b.x!.since)){
   const project=d.repo.toLowerCase();
   if(asked.has(project)||!db.exists('projects',{full_name:ci(d.repo),active:1,paused:0})||knownClosed(db,d.repo,d.number)
    ||db.exists('task',{repo:ci(d.repo),number:d.number,parent:null,state:live}))continue;
   asked.add(project);
   undecided(d,0,true);
  }
 }
 // Asks for a decision on another writer round, once per spent budget: a question in the draft's room,
 // the lead's first while it may still grant one, else the project's maintainers' and the operators'.
 // Refused already, and wanted again on a later revision: what becomes of that revision is asked instead.
 function ask(d:Draft,why:string):number|null{
  if(o.then==='design'){rethink(d,why);return null}
  return store.write(emit=>{
   const now=draftById(db,d.id)!;
   const there=dispositionOf(db,now);
   if(there)return now.question??there.question;
   if(now.question!==null){
    if(refusal(now))undecided(now,store.now(),true,why);
    return now.question;
   }
   const room=draftRoom(db,now);
   if(!room)return null;
   createRoom(emit,store,room,false,taskOf(room)??undefined);
   const last=latestRevision(db,now.id)!;
   const text=[`@operators and the maintainers of ${now.repo}: the draft for ${now.repo}#${now.number} has used its ${roundsMax(now,rounds)} writer round${roundsMax(now,rounds)===1?'':'s'} `+
    `(revision ${last.n}${now.pull_url?`, published as ${now.pull_url}`:''}), so the hub gives no more writer tasks on it. ${why}`,'',
    `Answer this question (reply to it) to grant one more round, unless the answer is "${noMore}": then the lead decides whether to take it over, publish or close it, and people do if the lead does not in time. Or give the item to agents yourself. draft_status shows the draft.`].join('\n');
   const first=leadFirst(leadMay(now)?o.leadFirst?.()??0:0,store.now());
   const e=note(emit,room,text,{kind:'question',mentions:['operators','maintainers'],options:roundsOptions,about:'rounds',draft:now.id,...first});
   db.update('draft',{id:now.id},{question:e.seq,updated_at:store.now()});
   emit('draft.asked',`${now.repo}#${now.number}`,{repo:now.repo,number:now.number,draft:now.id,question:e.seq,room,...'lead_until' in first?{lead:true}:{}},false);
   return e.seq;
  });
 }
 // ---- Rounds spent, nobody waited for (then: design) ----

 // draft.rethink subject OWNER/REPO#N, data {repo, number, draft, revision, why}: the draft gets another approach, once.
 const rethought=(d:Draft)=>eventsOf(db,{type:'draft.rethink',subject:`${d.repo}#${d.number}`}).filter(e=>e.data?.draft===d.id).at(-1)?.data as {revision:number,why:string}|undefined;
 const restarted=(d:Draft)=>eventsOf(db,{type:'draft.granted',subject:`${d.repo}#${d.number}`}).find(e=>e.data?.draft===d.id&&e.data.rethink!==undefined)?.data as {rethink:number,revision:number}|undefined;
 // The other approach asked for and not started yet, at the revision that spent the rounds; null when there is none, or
 // somebody moved the draft on meanwhile.
 function rethinking(d:Draft):{revision:number,why:string}|null{
  const r=rethought(d);
  return r&&!restarted(d)&&!dispositionOf(db,d)&&spent(d)&&latestRevision(db,d.id)?.n===r.revision?r:null;
 }
 // The design task whose approach the draft's writers follow since, or null.
 const approach=(d:Draft)=>restarted(d)??null;
 function rethink(d:Draft,why:string){
  store.write(emit=>{
   const now=draftById(db,d.id)!,last=latestRevision(db,now.id);
   if(now.state==='closed'||!last||dispositionOf(db,now)||rethinking(now))return;
   if(rethought(now)){setAside(now,`A second approach used its rounds too. ${why}`);return}
   emit('draft.rethink',`${now.repo}#${now.number}`,{repo:now.repo,number:now.number,draft:now.id,revision:last.n,why},false);
   const room=draftRoom(db,now);
   if(room)note(emit,room,`The draft of ${now.repo}#${now.number} used its writer rounds at revision ${last.n}. ${why} The hub gives no more of the same: a design task settles another approach first, then a writer starts over with it.`);
  });
 }
 // The approach is settled (task: the design task that did): a first result and its rounds again.
 function restart(d:Draft,task:number){
  store.write(emit=>{
   const now=draftById(db,d.id)!,r=rethinking(now);
   if(now.state==='closed'||!r)return;
   db.update('draft',{id:now.id},{granted:used(now)+1,round_cap:null,question:null,updated_at:store.now()});
   emit('draft.granted',`${now.repo}#${now.number}`,{repo:now.repo,number:now.number,draft:now.id,granted:used(now)+1,by:{hub:true},rethink:task,revision:r.revision},false);
   const room=draftRoom(db,now);
   if(room)note(emit,room,`Another approach for the draft of ${now.repo}#${now.number} is settled (design, task ${task}): a writer starts over with it.`);
  });
 }
 // Nothing more is spent on the draft by itself. Its work stays; it holds up nothing else.
 function setAside(d:Draft,why:string){
  store.write(emit=>{
   const now=draftById(db,d.id)!,last=latestRevision(db,now.id);
   if(now.state==='closed'||!last||dispositionOf(db,now)?.choice)return;
   const x:Disposition={revision:last.n,since:store.now(),rounds:null,question:null,choice:'set-aside',why,by:{kind:'hub',name:'the hub'},at:store.now()};
   db.update('draft',{id:now.id},{disposition:JSON.stringify(x),question:null,updated_at:store.now()});
   emit('draft.decided',`${now.repo}#${now.number}`,{repo:now.repo,number:now.number,draft:now.id,revision:last.n,choice:'set-aside',why,by:x.by},false);
   const room=draftRoom(db,now);
   if(room)note(emit,room,`The draft of ${now.repo}#${now.number} is set aside at revision ${last.n}. ${why} Next: ${actsNext(x,whereOf(db,now))}.`);
  });
 }
 // The base changed the code of a draft set aside: worth one more round, once.
 function revive(d:Draft,why:string):boolean{
  return store.write(emit=>{
   const now=draftById(db,d.id)!,x=dispositionOf(db,now),subject=`${now.repo}#${now.number}`;
   if(now.state==='closed'||x?.choice!=='set-aside'||eventsOf(db,{type:'draft.revived',subject}).some(e=>e.data?.draft===now.id))return false;
   emit('draft.revived',subject,{repo:now.repo,number:now.number,draft:now.id,revision:x.revision,why},false);
   grant(now,{hub:true,login:'the hub'});
   return true;
  });
 }
 // At start with then: design, a question about rounds an older hub (or then: ask) put and nobody answered waits for nobody
 // any more: the next pass over the draft changes its approach. A refusal somebody gave stands.
 function retireQuestions(){
  if(o.then!=='design')return;
  for(const d of db.find<Draft>('draft',{state:ne('closed'),question:notNull},{order:'id'}))
   if(!replied(d.question!))withdraw(d,'No answer is needed any more: the hub changes the approach by itself now, and sets the draft aside if that fails too.','rounds');
 }
 // answer: by an answer to the question, so no writer is about to open by itself. After "No more rounds" it is one round, whatever
 // the budget is or becomes (round_cap): the next wants another word.
 function grant(d:Draft,who:Record<string,unknown>,answer=false){
  return store.write(emit=>{
   const was=draftById(db,d.id)!,capped=was.round_cap!=null||was.disposition!=null||used(was)>=rounds+was.granted+1;
   withdraw(d,`No answer is needed any more: ${String(who.login??who.token??'a person')} granted a round.`,'rounds');
   withdraw(d,`No answer is needed any more: ${String(who.login??who.token??'a person')} granted a round.`,'disposition');
   const now=draftById(db,d.id)!;
   db.update('draft',{id:now.id},r=>({granted:r.granted+1,question:null,disposition:null,...capped?{round_cap:Math.max(used(now),was.round_cap??0)+1}:{},updated_at:store.now()}));
   emit('draft.granted',`${now.repo}#${now.number}`,{repo:now.repo,number:now.number,draft:now.id,granted:now.granted+1,by:who,...answer?{answer:true}:{}},false);
   const room=draftRoom(db,now);
   if(room)note(emit,room,`One more writer round for the draft of ${now.repo}#${now.number}, granted by ${String(who.login??who.token??'a person')}${who.scope==='lead'||who.scope==='advisor'?` (the ${who.scope})`:''}.`);
  });
 }

 // What an item_give for (item, role) does about the draft, before anything opens: null goes on;
 // already, a read role whose result at the current revision (or head) stands, opens nothing, unless findings
 // of a retired role carried to it wait there that no result of it there was asked about (carried.ts);
 // refuse says why nothing may open. lead: the caller is a lead token (the round budget, already and triage
 // first apply to it); operator: an operator token, whose writer past the budget grants one more round.
 // grant: the caller commits an authorized extra round with the opening. approved: who said yes to it, and their answer.
 // trivial: the lead says the issue needs no triage before a writer (item_give trivial, with its why). planned: a step of the
 // lead's plan, which the hub gives by itself (plans.ts): like its own, none starts where writers stopped (writerStopped).
 function gate(repo:string,number:number,kind:'pr'|'issue',role:string,who:{lead:boolean,operator:boolean,name:string,scope?:'lead'|'advisor',trivial?:boolean,planned?:boolean,approved?:{login:string,answer:number}|null}):
  {already:{task:string,verdict:string|null,revision?:number,head?:string}}|{refuse:string,kind:GateRefusal}|{grant:()=>void}|null{
  const writer=isWriter(role);
  if(kind==='pr'){
   const d=draftOfPull(db,repo,number);
   if(d&&writer)return {kind:'duplicate',refuse:`${repo}#${number} publishes the draft of ${d.repo}#${d.number}: give writers on the issue (#${d.number}), where the draft continues, and publish its next revision with draft_publish`};
   if(!who.lead||writer)return null;
   const head=db.get<{head:string|null}>('item',{repo:ci(repo),number,kind:'pr'},{cols:['head']})?.head;
   if(!head)return null;
   const t=db.get<{id:number,verdict:string|null}>('task',{repo:ci(repo),number,kind:'pr',role,
    ref:head,parent:null,state:'done',stale_at:null},{order:[['id','desc']],cols:['id','verdict']});
   // Carried findings of a role that no longer exists, not disposed of at this head and no result of the role
   // they go to asked about here, want a new result of it (carried.ts); once asked, a writer round answers them.
   return t&&!unasked(carriedFor(db,repo,number,role)).length?{already:{task:String(t.id),verdict:t.verdict,head}}:null;
  }
  const d=liveDraft(db,repo,number);
  if(writer){
   const other=db.find<{id:number,role:string}>('task',{repo:ci(repo),number,parent:null,state:live,role:ne(role)},{cols:['id','role']})
    .find(t=>isWriter(t.role));
   if(other)return {kind:'duplicate',refuse:`${repo}#${number} has a live writer, ${other.role} (task ${other.id}): one line of work per item. Give it instructions (task_instruct) instead.`};
   // Triage first (design G): done is agreed before code. A lead's first writer on an issue without a
   // draft needs a finished triage, unless the lead says the issue is trivial. Only where the project
   // has a triage role (hub-wide or its own): without one there is nothing to give first.
   const again=db.exists('task',{repo:ci(repo),number,role,parent:null,state:live});
   const triages=()=>db.exists('role',{name:'triage',project:''})||db.exists('role',{name:'triage',project:ci(repo)});
   if(who.lead&&kind==='issue'&&!d&&!again&&!who.trivial&&triages()&&!triageOf(db,repo,number)){
    const running=db.get<{id:number}>('task',{repo:ci(repo),number,role:'triage',parent:null,state:live},{cols:['id']});
    return {kind:'triage',refuse:`${repo}#${number} has no triage result yet${running?`: triage (task ${running.id}) is running; give ${role} once it finished`:`: give it to triage first (item_give role triage), which agrees the scope, the paths and the acceptance criteria before code`}. `+
     `If the issue is trivial (a typo, a one-line change everyone agrees on), give ${role} with trivial: true and say why.`};
   }
   const hub=!who.lead&&!who.operator;
   if(d&&!again&&((who.planned||hub)&&writerStopped(db,d,false)||hub&&roundsClosed(db,d,rounds))){
    const x=dispositionOf(db,d);
    return {kind:'rounds',refuse:`The draft of ${repo}#${number} gets no more automatic rounds${x?`, and ${x.choice?decisionSaid(x):'what becomes of it is undecided'}: ${actsNext(x,whereOf(db,d))}`:''}. Only a person or the lead gives a writer now.`};
   }
   if(!d||again)return null;
   const stop=who.lead?stopped(d):null;
   if(!stop&&!spent(d))return null;
   // The round is granted, and what becomes of the draft given up, only with the writer it opens: the caller commits it
   // then (mcp.ts, item_give; pull-rounds.ts, draft_round), so a give refused or failing after this changes nothing.
   if(who.operator)return {grant:()=>grant(d,{token:who.name})};
   if(!who.lead)return null;
   // A person who decides here said yes to the lead's question (item_give approved): their word, given through the lead.
   if(who.approved)return {grant:()=>grant(d,who.approved!,true)};
   if(!stop&&leadMay(d))return {grant:()=>grant(d,{token:who.name,scope:who.scope??'lead'})};
   if(o.then==='design'&&!stop){
    const x=dispositionOf(db,d);
    return {kind:'rounds',refuse:`The draft of ${repo}#${number} has used its writer rounds (${used(d)} after the first revision; the budget is ${roundsMax(d,rounds)}), and the lead extends none. ${x?`${decisionSaid(x)}. Next: ${actsNext(x,whereOf(db,d))}`:'Where its reviews refused it, the hub settles another approach by itself (a design task) and then gives a writer; an operator may give one any time'}. To go on anyway, ask an operator or a maintainer (ask, in the item\'s room), and give it with approved: the number of their yes.`};
   }
   const q=ask(d,`The lead asked for another ${role}.`),x=dispositionOf(db,draftById(db,d.id)!);
   // A person's word against it: the lead's give is refused, whatever is left of the budget.
   if(stop)return {kind:'rounds',refuse:`The draft of ${repo}#${number} gets no writer from the lead: ${stop}. The answer to question ${d.question} in ${draftRoom(db,d)} was no more rounds; an operator's give, or a maintainer's on the board, still opens one.`+
    (x?` ${x.choice?`${decisionSaid(x)===stop?'':`${decisionSaid(x)}. `}Next`:'What becomes of it is undecided'}: ${actsNext(x,whereOf(db,d))}${x.choice||x.question===null?'':` (question ${x.question})`}.`:'')};
   return {kind:'rounds',refuse:`The draft of ${repo}#${number} has used its writer rounds (${used(d)} after the first revision; the budget is ${roundsMax(d,rounds)}). `+
    (q&&replied(q)?`The answer to question ${q} in ${draftRoom(db,d)} was no more rounds; an operator's give, or a maintainer's on the board, still opens one. ${x?`${x.choice?decisionSaid(x):'What becomes of it is undecided'}: ${actsNext(x,whereOf(db,d))}${x.choice||x.question===null?'':` (question ${x.question})`}`:'Publish what is approved (draft_status, draft_publish), or leave it'}.`:
    `The hub asked the project's maintainers and the operators${q?` (question ${q} in ${draftRoom(db,d)})`:''}; an answer grants one more round. Publish what is approved (draft_status, draft_publish) or wait for them.`)};
  }
  if(!who.lead||!d)return null;
  const last=latestRevision(db,d.id)!,mark=pinned(db,d);
  // Only reviews opened for this purpose count, and ordinary reviews must postdate a consolidation mark.
  const selection=coverageFor(db,d,last.n);
  const after=mark?.after_task??null;
  const t=db.get<{id:number,verdict:string|null,output:string|null}>('task',{credit_selection:selection,draft:d.id,draft_rev:last.n,role,kind:'issue',parent:null,
   state:'done',stale_at:null,...after!==null?{id:gt(after)}:{}},{order:[['id','desc']],cols:['id','verdict','output']});
  // Retry insufficient coverage approvals, including those downgraded to comment for lack of evidence.
  if(selection!==null&&t?.verdict==='comment'&&eventsOf(db,{type:'task.done',subject:String(t.id)}).at(-1)?.data?.unproven===true)return null;
  if(selection!==null&&t?.verdict==='approve'&&!covers(creditSourcesOf(db,d.id)!,t.output))return null;
  return t&&(selection!==null||!unasked(carriedFor(db,repo,number,role)).length)?{already:{task:String(t.id),verdict:t.verdict,revision:last.n}}:null;
 }

 // Closes draft d, once: for good. Its pull request merged or closed, as a webhook told or the recovery of a lost publication found
 // (publish.ts, savePull; #284), or an older hub's record said (outcome-repair.ts, #285), or its issue closed. Whether it was open until now.
 function end(d:Draft,why:'merged'|'pull request closed'|'issue closed'){
  return store.write(emit=>{
   if(draftById(db,d.id)?.state==='closed')return false;
   withdraw(d,`No answer is needed any more: ${why==='issue closed'?'the issue is closed':`the draft's pull request is ${why==='merged'?'merged':'closed'}`}.`);
   db.update('draft',{id:d.id},{state:'closed',updated_at:store.now()});
   emit('draft.closed',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,why},false);
   return true;
  });
 }

 // A person's answer to the question about rounds grants one more, when that person may decide (a
 // maintainer of the project or an operator, as for approvals); "No more rounds" asks what becomes of the draft. An issue closed, or the pull request
 // that published the draft closed or merged, closes the draft. The draft's pull request opened (its
 // task's publication, also on a retry) publishes the draft.
 // draft.ready: once per revision, the moment nothing blocks its publication any more (a review at
 // the current revision finished, or a newer revision whose required roles are none). The lead hears
 // it on the bus topic items instead of asking draft_status again and again.
 const announced=(d:number,rev:number)=>eventsOf(db,{type:'draft.ready'}).some(e=>e.data?.draft===d&&e.data.revision===rev);
 function checkReady(d:Draft){
  void status(d.repo,d.number).then(s=>{
   // Only a proposal that does not hold is in the way (#343), which no review or round settles by itself: the lead is told, once.
   if(s?.blockers.length&&s.blockers.every(b=>b.kind==='supersession-invalid'))
    return store.write(emit=>{
     const now=draftById(db,d.id),last=latestRevision(db,d.id),why=now&&last?.n===s.revision?supersessionRefusal(db,now,last,false):null;
     if(why)tellOnce(db,store,emit,now!,s.revision,unsoundAbout,unsoundNotice(s.revision,why));
    });
   if(!s||!s.ready||announced(d.id,s.revision))return;
   store.write(emit=>{
    if(announced(d.id,s.revision))return;
    emit('draft.ready',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:s.revision,verdicts:s.verdicts,...d.pull_url?{pull_url:d.pull_url}:{},autopublish:o.willPublish?.(d,s)===true},false);
   });
  }).catch(()=>{});
 }
 store.listen(e=>{
  // What is on GitHub passed its reviews: what people or the checks say of it since has rounds of its own, a few times: a
  // draft that keeps coming back from GitHub changes its approach too.
  if(e.type==='draft.published'&&o.then==='design'){
   const d=draftById(db,Number(e.data?.draft));
   if(d&&d.state!=='closed'&&d.round_cap===null&&used(d)>d.granted&&eventsOf(db,{type:'draft.published',subject:`${d.repo}#${d.number}`}).filter(x=>x.data?.draft===d.id).length<=freshStarts)store.write(()=>db.update('draft',{id:d.id},{granted:used(d)}));
   return;
  }
  if(e.type==='draft.released'){
   const d=typeof e.data?.repo==='string'?liveDraft(db,e.data.repo,Number(e.data.number)):null;
   if(d)checkReady(d);
   return;
  }
  if(e.type==='task.done'||e.type==='draft.revised'||e.type==='task.scope_corrected'||e.type==='draft.waived'){
   const id=e.type==='draft.revised'||e.type==='draft.waived'?Number(e.data?.draft):e.type==='task.scope_corrected'?liveDraft(db,String(e.data?.repo),Number(e.data?.number))?.id
    :db.get<{draft:number|null}>('task',{id:Number(e.subject),credit_selection:null},{cols:['draft']})?.draft;
   const d=typeof id==='number'&&Number.isSafeInteger(id)?draftById(db,id):null;
   if(d&&d.state!=='closed')checkReady(d);
   return;
  }
  if(e.type==='item.closed'){
   const repo=e.data?.repo,number=e.data?.number;
   if(typeof repo!=='string'||!Number.isSafeInteger(number))return;
   const d=e.data.kind==='pr'?draftOfPull(db,repo,number):liveDraft(db,repo,number);
   if(!d)return;
   end(d,e.data.kind==='pr'?(e.data.merged?'merged':'pull request closed'):'issue closed');
  }
 });
 // An answer about a draft's rounds or what becomes of it is recorded in the write that keeps the answer (store.within): what
 // it grants, refuses or decides commits with it, or neither does and whoever answered is told it failed (the question stays
 // open), never an answered question with nothing recorded.
 store.within(e=>{
  if(e.type==='room.message'&&typeof e.data?.reply_to==='number'&&!e.data.undecided&&['answer','message'].includes(e.data.kind??'message')){
   const d=db.get<Draft>('draft',{question:e.data.reply_to,state:ne('closed')});
   if(!d){decide(e);return}
   const no=saysNoMore(e.data);
   // Once more rounds were refused, only "One more round" in so many words opens one again (or a give, gate): what else is
   // said under the question changes nothing, neither the refusal nor what becomes of the draft.
   if(!no&&!saysOneMore(e.data)&&(dispositionOf(db,d)||refusal(d,e.seq)))return;
   const refused=()=>store.write(emit=>{
    // The lead's word where it may grant a round, though the question was put to people: they need not answer it.
    if(!replied(d.question!))note(emit,e.subject,'No answer is needed any more: the lead said no more rounds.',{reply_to:d.question!});
    undecided(d,e.ts,true);
   });
   if(isLeadKind(e.data.from?.kind)&&e.data.from.scope){
    const lead=e.data.from.scope==='lead',may=!lead||leadMay(d),stop=lead?stopped(d):null;
    if(no){if(may||e.data.kind==='answer')refused();return}
    // Its answer, or the round asked for in so many words; what else it says there needs none.
    if(stop){if(e.data.kind==='answer'||/^one more round/i.test(String(e.data.text??'').trim()))store.write(emit=>note(emit,e.subject,`No round is granted: ${stop}. The lead's answer does not replace a person's.`))}
    else if(may)grant(d,{token:String(e.data.from.name??''),scope:String(e.data.from.scope)},true);
    return;
   }
   if(e.data.from?.kind!=='person')return;
   const who={kind:'person' as const,login:String(e.data.from.login??''),account:typeof e.data.from.account==='number'?e.data.from.account:null};
   if(o.access&&!o.access.maintains(who,d.repo))return;
   if(no)refused();else grant(d,{login:who.login},true);
  }
 });

 return {
  rethinking,approach,restart,setAside,revive,retireQuestions,
  status,gate,stopped,ask,grant,withdraw,end,markUndecided,askUndecided,askRefresh,refreshAgain,spent,rounds,
  live:(repo:string,number:number)=>liveDraft(db,repo,number),
  scopeOn,
  ofPull:(repo:string,number:number)=>draftOfPull(db,repo,number),
  // The draft whose first publication is this task's pull request (draft_publish chose it).
  publishing:(t:{id:number})=>db.get<Draft>('draft',{pull_task:t.id,state:ne('closed')}),
  // What became of a finished issue task's patch, for its report.
  noteFor(t:{id:number,attempts:number,repo:string,number:number}):string{
   const r=db.find<Revision>('draft_revision',{task:t.id,attempt:t.attempts}).map(r=>{const d=draftById(db,r.draft);return d&&{...r,state:d.state,pull_url:d.pull_url}}).find(r=>r)??null;
   if(r)return `**Draft revision ${r.n}** of ${t.repo}#${t.number}. It stays inside Kinetic: reviews run on it here, and the lead publishes it `+
    (r.state==='published'&&r.pull_url?`to ${r.pull_url} as one commit (draft_publish) once the roles the project requires approved it.`:'as a pull request (draft_publish) once the roles the project requires approved it.');
   const k=db.get<{data:string}>('event',{subject:String(t.id),type:'draft.kept'},{order:[['seq','desc']],cols:['data']});
   return k?`**Not a draft revision:** ${JSON.parse(k.data).reason}`:'**Not published:** an issue\'s result goes to GitHub only as a draft the lead publishes (draft_publish).';
  },
 };
}
export type Drafts=ReturnType<typeof drafts>;
