import {historyCredits,historyDeclarations,publishedNotes,pullCommitsMax,squashHistory} from './live-squash';
import {breakingOf,breakingTrailer,migrationLines,trailer,rayforceDev,previewSquash,raySubject,commitMessage,rayFooter,squashMessage,type MigrationFix} from './squash';
import {decisionHolds,draftScope,liveText,scopeConflict} from './scope-conflict';
export {breakingOf,breakingTrailer,trailer} from './squash';
import {createRoom,ensureRoom,itemOf,itemRoom,textLimit} from './rooms';
import {ci,gt,like,lt,notNull,oneOf} from './rdb';
import {LEAD_WIRE} from '../shared/bus';
import {createHash} from 'node:crypto';
import {answerWhy,GitHubError,isTransient,isUnanswered,messageOf,type GitHubApp} from './github-app';
import {clip,HeldRefused,Refused,type Coordinator,type Task} from './coordinator';
import {applyPatch,blobId,NotText,parsePatch,patchContained,PatchError} from './patch';
import {omittedText,withoutGitlinks} from '../shared/omitted';
import {closingDirective,closingRef,references,scopeKey,scopeStored,scopeOf,scopeWritten,type Scope} from './scope';
import {closeResults,describeFixing,fixingPulls,listFixing,mergeResults,mergeTold,pullOf,reopenWaiver} from './fixed-elsewhere';
import {pullState,recordOutcome,type PullState} from './item-events';
import {linkedIssues} from './prs';
import {isWriter} from './rules';
import {isPaused} from './registry';
import type {Emit,Store} from './store';
import {decisionSaid,type Disposition} from './disposition';
import {againstLead,baseAbout,baseRefusal,breakingCorrections,deniedAbout,deniedAt,deniedNotice,deniedPrefix,forbiddenAbout,forbiddenNotice,handsOff,leadStopped,maxTries,rejectedPrefix,retriedPrefix,stuckAbout,stuckNotice,taskFailure,tellOnce as tellLead,leftOpenAbout,leftOpenNotice,mergedBesideAbout,mergedBesideNotice,severalAbout,severalNotice,unreadAbout,unreadNotice,unlookedAbout,unlookedNotice,unsettledAbout,unsettledNotice,unsettledClosedAbout,unsettledClosedNotice,tellSpent,usedUp,type Failure,refusedPublication,consolidationOf,covers,migrationFixes,migrationRetirements,pinnedMigrationText,coverageFormat,delivers,creditedFor,creditSourcesOf,draftById,eventsOf,latestRevision,liveDraft,oursLabel,pinned,revisionAt,sourceList,overtaken,outputOf,scopeAt,unsafeFix,writersOn,type Consolidation,type CreditSources,type Draft,type Drafts,type DraftStatus,type Revision} from './drafts';
import {changelog,changelogWrong,mergePatch,type Merged} from './merge3';
import {proposalsOf,refusalOf,supersessionRefusal,type Proposals} from './supersession';
import {approvedBefore,compareRevisions,type Comparison} from './revision-compare';
import {Ancestry,draftBases,onTarget,parentIs,startsOn,type Get} from './ancestry';

// Publishing a finished task, as soon as task.done is in the log. An issue's
// non-empty final patch becomes a branch and a pull request opened by the App,
// with a Co-authored-by trailer for every contributor so GitHub credits each of
// them. A pull request's patch never becomes another pull request: it is a
// correction, one commit appended (fast-forward only) to the branch of the
// Kinetic pull request it was done for, or, on any other pull request, kept on
// the hub and not pushed (correct). Reports stay in the private task room.
// With drafts (drafts.ts), an issue's result is not published when it finishes: it is a revision of the
// issue's draft, and goes to GitHub when the lead publishes the draft (publishDraft, draft_publish):
// the first time as the pull request of the task that wrote the revision, later revisions as one
// commit each on that pull request's branch.

export {maxTries,rejectedPrefix};
// What a failed write of a publication tells of itself (drafts.ts, Failure; #198, HUB.md, Publication refused by GitHub):
// GitHub's answer (GitHubError), no answer at all (github-app.ts, isUnanswered), or the kind an error that wraps one was
// given (failure: afterCheck, a push's Refused). Any other error is of no known kind.
export function failureOf(e:unknown):Failure|null{
 if(e instanceof GitHubError)return e.why==='denied'?'denied':isTransient(e)?'transient':e.status===403?'forbidden':null;
 if(isUnanswered(e))return 'transient';
 return e&&typeof e==='object'?(e as {failure?:Failure|null}).failure??null:null;
}
// The error a base check that failed becomes, keeping whether GitHub could not answer it for a while (ancestry.ts, transient).
const afterCheck=<E extends Error>(e:Ancestry,as:E):E=>e.transient?Object.assign(as,{failure:'transient' as const}):as;
// The same permissions, both known.
const sameGrants=(a:Record<string,string>,b:Record<string,string>)=>JSON.stringify(Object.entries(a).sort())===JSON.stringify(Object.entries(b).sort());
// A failed publication is tried again once per failure, after these waits: 1 min, 5 min, 30 min, 2 h.
export const retryDelays=[60_000,300_000,1_800_000,7_200_000];
// A retry, or the resumption at start, of a task that finished longer ago than this waits for task_republish.
export const autoMaxAgeMs=24*3600_000;
// Why a publication was skipped rather than tried (task.publish_skipped).
// A correction is skipped as not-writer (role cannot push), not-kinetic (not a pull request Kinetic opened from this repository, as
// its publication recorded), moved (its branch is not at the head the task was given) or item-closed. consolidation: the
// first publication of a draft marked as a consolidation (draft_consolidate) without exactly its sources, which only
// draft_publish with them starts. displaced-base: the issue's work is based on history its target branch no longer has
// (rewritten or rolled back, ancestry.ts); unproven-base: Kinetic cannot prove which history it is based on. Neither is
// tried again by itself: a maintainer recovers the work (HUB.md, Displaced history).
export type SkipReason='prior-correction'|'stale'|'superseded'|'item-closed'|'fixed-elsewhere'|'too-old'|'already-applied'|'not-kinetic'|'moved'|'not-writer'|'consolidation'|'displaced-base'|'unproven-base';
// whole: the detail is stored and logged in full, not cut to 300 characters (the list of pull requests
// that fix the issue, which an operator corrects one by one).
export class Skipped extends Error{constructor(readonly reason:SkipReason,detail:string,readonly whole=false){super(detail)}}
// A pull request only looked for (leftBehind) is not there: nothing was written.
class Unwritten extends Error{}
// Of a branch of Kinetic's, GitHub has only pull requests that people opened (numbers), none with Kinetic's line, each closed unmerged:
// none is what the hub asked for, and they do not say what became of that (#272).
class Others extends PatchError{constructor(readonly numbers:number[],text:string){super(text)}}
// None is there, but GitHub gave no clear answer to a request to open it (none, or a 5xx), so it may still open (#264):
// no newer revision opens another. until: when the hub looks once more by itself, and tells the lead if that is still so
// (settleMs; late). head: the commit it is of; sent: a request is on record, else an older hub's records only do not rule one out
// (#335); gone: why its branch being gone does not settle it, null while it is there.
class Undecided extends Error{constructor(readonly until:number,readonly late:boolean,readonly head:string|null,readonly sent:boolean,readonly gone:string|null=null){
 super((sent?`its request got no clear answer and GitHub shows no pull request of it yet, ${gone??'which it may still open'}; `
  :`the older hub's records do not show whether one was requested, and GitHub shows none, ${gone??'but one may still open'}; `)+
  (late?'a person settles it (HUB.md, Left to a person)':`the hub looks again after ${new Date(until).toISOString()}`))}}
// What a try tells the request that started it (run): the refusal it stopped on before its next write, when the draft a first
// publication opens was closed (#261) or held (draft_hold, #218), or a writer started on it or finished a newer revision (#259).
// Nothing more is written then, and no try is counted (#199). The release, or that writer's end, publishes what is ready
// (released, or pipeline.ts autopublish); a start meanwhile looks for what was left. Nothing publishes a closed one.
type Outcome=HeldRefused|void;
// The pull request of a task, opened now or by an earlier try (fresh, residual: openPull), and the commit it is at. from: as GitHub
// gave it, in its list or (made) in its answer to the request that opened it now; state: what became of it (pullState), null: not known.
type Listed={from:Record<string,any>,made?:boolean};
type Opened=Listed&{url:string,fresh:boolean,residual:boolean,sha:string|null,scope:Scope,state:PullState};
// A draft's first publication, as its task's (publisher, proposal): the revision it proposes.
// lost: why it cannot be written to GitHub, as an older hub did not keep what it was made with (reviewedAs); else scope is known.
type Proposal=Task&{revision?:number,made?:Scope,lost?:string};
// first: the moment the task is done; auto: a retry after a failure, or the resumption at start;
// explicit: task_republish (force: also publish a patch the target branch seems to have already).
type Mode='first'|'auto'|'explicit';
// Whose try it is, where a decision about its draft may stop it (stayed): the hub's own or the lead's; undefined: anyone else's.
type Asker='hub'|'lead';
// How long after a request to open a pull request that got no answer the hub leaves GitHub to finish it before it tells the lead
// that a person has to settle it (#264). It never takes that time, or an empty list, for a refusal.
export const settleMs=600_000;
// Whether an outcome an older hub recorded of a first publication (task.patch_rejected, task.publish_skipped) is one of a try that
// ended before it asked GitHub for the pull request: a rejected patch or report, a base not proved or displaced, work already on
// the target or fixed elsewhere, a consolidation's sources. Not one that met what an earlier try had left, nor any other: superseded,
// stale, too-old and the like are a resumption's, which says nothing of the try before it.
const unsentOutcome=(e:{type:string,data:any})=>!/existing (?:branch|PR) |an earlier try /.test(String(e.data?.error??e.data?.detail??''))&&
 (e.type==='task.patch_rejected'?e.data?.step==='pull_request'
 :e.type==='task.publish_skipped'&&['unproven-base','displaced-base','already-applied','fixed-elsewhere','consolidation'].includes(e.data?.reason));
// Where a first publication writes before it asks for the pull request (openPull), each the exact path of the write: GitHub's refusal of
// one for the App's permissions ended that try with nothing asked for (#335).
const beforeRequest=(repo:string)=>['blobs','trees','commits','refs'].map(x=>`/repos/${repo}/git/${x}`);
// Reading a commit, a directory or a file of the repository: larger than the API's usual limit.
export const bigBytes=32*1024*1024;
export const marker=(id:number)=>`<!-- kinetic:task:${id} -->`;
export const branchName=(id:number)=>`kinetic/task-${id}`;
// A profile link, not an @mention: a mention would notify and subscribe the contributor on every
// result their agent shares. GitHub's own credit is the Co-authored-by trailer.
const profile=(login:string)=>`[${login}](https://github.com/${login})`;
const credit=(people:{login:string}[])=>people.length?people.map(p=>profile(p.login)).join(', '):'Kinetic contributors';
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;
// Why inherited credit (the co-authors of the pull requests a consolidation replaces) cannot be verified: a
// commit Kinetic's App did not write or GitHub did not verify, a trailer no attempt on the hub accounts for,
// a list of commits GitHub does not give whole, a head that moved while it was read. Nothing is written then.
export class Provenance extends Error{}
// A source of a consolidation mark (draft_consolidate) not at the head the mark pinned: what to do next depends on
// whether the draft's first publication started (inProgress, the advice each caller adds).
class Moved extends Provenance{}
const remark='Mark it again (draft_consolidate) and have the draft reviewed again';
// A first publication in progress keeps the sources it started with (its branch's commit carries their credit), so its
// mark cannot change: the way on is a new revision, which a new mark and a new review then cover.
const anew=(task:number)=>`The first publication in progress (task ${task}) keeps the sources it started with, so the mark cannot change and it is not tried again: `+
 'give a fix round for a new revision (item_give fix or draft_round), then mark that one again (draft_consolidate) and have it reviewed';
// How many pages of an issue's timeline, of 100 events, are read for a pull request (notAsked): a longer one is not known.
const timelinePages=30;
// A co-author trailer as trailer() writes it: the login, and the account in GitHub's noreply address.
const coAuthor=/^Co-authored-by:\s*([A-Za-z0-9-]{1,39})\s*<(\d{1,15})\+([A-Za-z0-9-]{1,39})@users\.noreply\.github\.com>\s*$/i;
// GitHub lists at most this many commits of a pull request (GET /pulls/N/commits).
export {pullCommitsMax};
// Adds people to a credit list, once per account, after those already in it.
const plus=(list:{login:string,account:number}[],more:{login:string,account:number}[])=>{
 const out=[...list],seen=new Set(list.map(p=>p.account));
 for(const p of more)if(!seen.has(p.account)){seen.add(p.account);out.push(p)}
 return out;
};
const sameSet=(a:number[],b:number[])=>[...new Set(a)].sort((x,y)=>x-y).join()===[...new Set(b)].sort((x,y)=>x-y).join();
// The heads a consolidation mark pinned (drafts.ts, Consolidation), by pull request.
const headsOf=(c:Pick<Consolidation|CreditSources,'sources'>)=>new Map(c.sources.map(s=>[s.number,s.head]));

export function publisher(store:Store,coord:Coordinator,app:GitHubApp|null,log:(line:Record<string,unknown>)=>void=()=>{},
 options:{delays?:number[],settleMs?:number,headMs?:number,drafts?:Drafts}={}){
 const drafts=options.drafts??null;
 const {db}=store,running=new Map<number,{p:Promise<Outcome>,mode:Mode,force:boolean,attempt:number|undefined,as?:Asker}>(),retries=new Map<number,ReturnType<typeof setTimeout>>();
 const delays=options.delays??retryDelays,settling=options.settleMs??settleMs,began=store.now();
 let stopped=false;
 // One retry per failure, scheduled when it fails: nothing polls.
 const later=(id:number,tries:number)=>{
  const wait=delays[Math.min(tries,delays.length)-1];
  if(stopped||tries>=maxTries||wait===undefined)return null;
  clearTimeout(retries.get(id));
  const timer=setTimeout(()=>{retries.delete(id);void publish(id,'auto')},wait);
  (timer as {unref?:()=>void}).unref?.();
  retries.set(id,timer);
  return store.now()+wait;
 };
 // One look for the pull request of a task a newer revision overtook, at the end of the wait for its unanswered request
 // (Undecided), unless a timer of its own looks before.
 const lookAt=(id:number,at:number)=>{
  if(stopped||retries.has(id))return;
  const timer=setTimeout(()=>{retries.delete(id);void publish(id,'auto',false,{look:true})},Math.max(at-store.now(),0)+1);
  (timer as {unref?:()=>void}).unref?.();
  retries.set(id,timer);
 };
 // What the log says of tasks' results: of one task, or (none given) of every task at once (pending).
 // redone: GitHub receipts belong to the task, not to a later result after task_reopen (reopened from done).
 // retried: errors and GitHub receipts survive reopen. Only a republish requested since the last reopen
 // authorizes retries for this result, including after restart (with a publish_error).
 // reported: the room event is its own durable receipt. published_at would expose the output on the
 // public board; a report is independent of any GitHub write. Its data says report (and attempt): read
 // first by that text, then by the data itself.
 type Row={id:number,repo:string,number:number,attempts:number,publish_error?:string|null};
 const taskRooms=(t:Row)=>[`#task/${t.id}`,`#${t.repo.toLowerCase()}/${t.number}`];
 function receipts(one?:Row){
  const redone=new Set<string>(),last=new Map<string,string>();
  for(const e of eventsOf(db,{...one?{subject:String(one.id)}:{},type:oneOf(['task.reopened','task.republish'])})){
   if(e.type==='task.reopened'&&e.data?.from==='done')redone.add(e.subject);
   last.set(e.subject,e.type);
  }
  let reports:Map<string,unknown[]>|null=null;
  const reportsOf=()=>{
   if(reports)return reports;
   reports=new Map();
   for(const e of eventsOf(db,{...one?{subject:oneOf(taskRooms(one))}:{},type:'room.message',data:like(one?`%"report":${one.id}%`:'%"report":%')})){
    const k=`${e.subject}\n${e.data?.report}`;
    if(typeof e.data?.report==='number')reports.set(k,[...reports.get(k)??[],e.data.attempt??null]);
   }
   return reports;
  };
  const r={
   redone:(id:number)=>redone.has(String(id)),
   retried:(t:Row)=>t.publish_error!=null&&last.get(String(t.id))==='task.republish',
   reported:(t:Row)=>taskRooms(t).some(room=>(reportsOf().get(`${room}\n${t.id}`)??[]).some(a=>a===t.attempts||(a===null&&!r.redone(t.id)))),
  };
  return r;
 }
 const redone=(id:number)=>eventsOf(db,{subject:String(id),type:'task.reopened'}).some(e=>e.data?.from==='done');
 const reportedRow=(t:Row)=>receipts(t).reported(t);
 const reported=(t:Task)=>{
  if(t.published_at!==null&&!redone(t.id))return true;
  const row=db.get<Row>('task',{id:t.id},{cols:['id','repo','number','attempts']});
  return !!row&&reportedRow({...row,attempts:t.attempts});
 };
 function report(t:Task,detail=''){
  store.write(emit=>{
   if(reported(t))return;
   const room=ensureRoom(emit,store,t);
   const stale=t.stale_at!==null?`**Stale:** this was written for \`${t.ref.slice(0,12)}\`.\n\n`:'';
   const output=t.output||'(The agent finished without a message.)';
   const footer=detail?'\n\n'+detail:'';
   let text=stale+output+footer;
   if(Buffer.byteLength(text)>textLimit){
    const notice=`\n\n[Report truncated. Read the full output with task_get({"id":"${t.id}"}).]`;
    const budget=textLimit-Buffer.byteLength(stale+notice);
    // Keep publication details when possible, but even an oversized detail must fit.
    const tail=clip(footer,budget);
    text=stale+clip(output,budget-Buffer.byteLength(tail))+notice+tail;
   }
   // The agent's own word, said by the hub for it: a room reads as agents talking. Mentions in model output are never routed.
   const login=db.get<{login:string|null}>('attempt',{task:t.id,n:t.attempts},{cols:['login']})?.login;
   emit('room.message',room,{from:{kind:'agent',...login?{login}:{},task:t.id},kind:'note',text,mentions:[],report:t.id,attempt:t.attempts,...itemOf(room)?{task:t.id}:{}},false);
  });
 }
 const pullMissing=(t:Task)=>!t.pull_url&&!t.corrected_at&&!!t.patch.trim();
 // Corrections of one pull request run one at a time, so two of Kinetic's tasks never race for its branch.
 const branches=new Map<string,Promise<unknown>>(),pushing=new Set<number>();
 const serial=<T>(key:string,f:()=>Promise<T>):Promise<T>=>{
  const p=(branches.get(key)??Promise.resolve()).catch(()=>{}).then(f);
  const tail=p.catch(()=>{});branches.set(key,tail);
  void tail.then(()=>{if(branches.get(key)===tail)branches.delete(key)});
  return p;
 };
 const installation=(repo:string)=>db.get<{installation_id:number}>('projects',{full_name:ci(repo),active:1},{cols:['installation_id']})?.installation_id??null;

 // before: run once the installation's token is there, with nothing awaited between it and the request (github-app.ts): what
 // it throws is thrown on and nothing is sent. Past it the request counts as sent, and its answer is recorded.
 async function call(inst:number,method:'GET'|'POST'|'PATCH'|'DELETE',path:string,body?:unknown,expect:number[]=[200,201],maxBytes?:number,before?:()=>void,once=false){
  const r=await app!.installationCall(inst,method,path,body,maxBytes,before||once?{...before&&{before},...once&&{once}}:undefined);
  if(!expect.includes(r.status)){
   // Only what the answer says of itself is kept (GitHubError.why), never its body.
   throw new GitHubError(r.status,path.split('?')[0]!,answerWhy(r.status,r.limited,messageOf(r.body)));
  }
  return r;
 }
 // A write of a proposal, checked before its token is asked for (a stop is no failure of the token's) and again right before
 // the request (#259).
 const post=(inst:number,path:string,body:unknown,before:()=>void)=>{before();return call(inst,'POST',path,body,undefined,undefined,before)};
 // An issue proposal's base still on its target branch (#176, ancestry.ts), checked before each write of it: displaced or
 // unprovable is skipped (not tried again by itself); a check GitHub did not answer fails the publication, which its timer
 // tries again (a failure for a while when GitHub did not answer, or answered a rate limit or a 5xx: afterCheck, #198).
 const reads=(inst:number):Get=>path=>app!.installationCall(inst,'GET',path);
 async function based(f:()=>Promise<void>){
  try{await f()}
  catch(e){
   if(!(e instanceof Ancestry))throw e;
   const text=`${e.message}. Nothing more was written to GitHub`;
   throw e.kind==='unavailable'?afterCheck(e,Error(text)):new Skipped(e.kind==='displaced'?'displaced-base':'unproven-base',text,true);
  }
 }

 // Reads files of the repository's trees: only the paths asked for, one directory at a time (a large
 // repository's whole tree, ?recursive=1, is more than GitHub sends in one response), each directory and
 // file once. once: not at all what any such reader read before (github-app.ts), for the many looks at open drafts; what is
 // written to GitHub is worked out from what it says then.
 function reader(inst:number,repo:string,once=false){
  const dirs=new Map<string,Promise<Map<string,{sha:string,mode:string,type:string}>>>(),blobs=new Map<string,Promise<string>>();
  const dir=(sha:string)=>{
   let d=dirs.get(sha);
   if(!d){d=(async()=>{
    const tree=record((await call(inst,'GET',`/repos/${repo}/git/trees/${sha}`,undefined,[200,201],bigBytes,undefined,once)).body);
    if(!tree||!Array.isArray(tree.tree)||tree.truncated)throw Error('A directory of the repository is too large to read');
    const out=new Map<string,{sha:string,mode:string,type:string}>();
    for(const e of tree.tree)if(typeof e?.path==='string'&&typeof e.sha==='string')out.set(e.path,{sha:e.sha,mode:String(e.mode),type:String(e.type)});
    return out;
   })();dirs.set(sha,d)}
   return d;
  };
  const lookup=async(root:string,path:string)=>{
   const parts=path.split('/');let tree=root;
   for(const [i,name] of parts.entries()){
    const e=(await dir(tree)).get(name);
    if(!e)return null;
    if(i===parts.length-1)return e.type==='blob'?e:null;
    if(e.type!=='tree')return null;
    tree=e.sha;
   }
   return null;
  };
  // The paths where tree b is not as tree a, each with the file b has there (null: none), or null once one is not in within: the
  // rest is not read then. A directory that is the same in both is not read either.
  async function changed(a:string,b:string,within:{has(path:string):boolean}){
   const out=new Map<string,{blob:string,mode:string}|null>(),todo:[string|null,string|null,string][]=[[a,b,'']];
   for(let next=todo.pop();next;next=todo.pop()){
    const [x,y,at]=next,was=x===null?null:await dir(x),now=y===null?null:await dir(y);
    for(const name of new Set([...was?.keys()??[],...now?.keys()??[]])){
     const p=was?.get(name),q=now?.get(name);
     if(p&&q&&p.sha===q.sha&&p.mode===q.mode)continue;
     const under=[p,q].map(e=>e?.type==='tree'?e.sha:null) as [string|null,string|null];
     if(under[0]!==null||under[1]!==null)todo.push([...under,`${at}${name}/`]);
     if((!p||p.type==='tree')&&(!q||q.type==='tree'))continue;
     if(!within.has(at+name))return null;
     out.set(at+name,q&&q.type!=='tree'?{blob:q.sha,mode:q.mode}:null);
    }
   }
   return out;
  }
  return Object.assign((root:string)=>async(path:string)=>{
   const e=await lookup(root,path);
   if(!e)return null;
   let b=blobs.get(e.sha);
   if(!b){b=(async()=>{
    const blob=record((await call(inst,'GET',`/repos/${repo}/git/blobs/${e.sha}`,undefined,[200,201],bigBytes,undefined,once)).body);
    if(typeof blob?.content!=='string')throw Error('Invalid blob response');
    const bytes=Buffer.from(blob.content,blob.encoding==='base64'?'base64':'utf8');
    try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes)}
    catch{throw new NotText(path,bytes)}
   })();blobs.set(e.sha,b)}
   return {content:await b,mode:e.mode};
  },{changed,
   // What the tree has at a path as git names it, read from the tree alone: its blob id and mode, or null (revision-compare.ts).
   entry:(root:string)=>async(path:string)=>{const e=await lookup(root,path);return e?{blob:e.sha,mode:e.mode}:null}});
 }
 // The commit and its tree; the commit alone (git/commits), not /commits/REF: that one also carries the commit's whole diff.
 async function commitAt(inst:number,repo:string,ref:string,once=false){
  const commit=record((await call(inst,'GET',/^[0-9a-f]{40}$/.test(ref)?`/repos/${repo}/git/commits/${ref}`:`/repos/${repo}/commits/${ref}`,undefined,[200,201],bigBytes,undefined,once)).body);
  const sha=commit?.sha,tree=commit?.tree?.sha??commit?.commit?.tree?.sha;
  if(typeof sha!=='string'||typeof tree!=='string')throw Error('Invalid commit response');
  return {sha,tree};
 }

 // The head of a branch for all who ask at once: every draft on a branch is looked at when it moves. The first is read for
 // right away; who asks while that read is on its way shares the one after it, so nobody is told of a head older than their
 // question.
 type Head=ReturnType<typeof commitAt>;
 const heads=new Map<string,{next:Head|null,done:Head|null}>();
 function headTogether(inst:number,repo:string,branch:string):Head{
  const k=`${inst} ${repo} ${branch}`,going=heads.get(k);
  const read=():Head=>{
   const mine:{next:Head|null,done:Head|null}={next:null,done:null};
   heads.set(k,mine);
   return mine.done=commitAt(inst,repo,branch).finally(()=>{if(!mine.next&&heads.get(k)===mine)heads.delete(k)});
  };
  if(!going)return read();
  return going.next??=going.done!.then(read,read);
 }

 // The task's patch as one commit on parent (whose tree is baseTree), crediting every contributor.
 // subject: the first line of its message (references in scope.ts), never a closing keyword it did not mean.
 // merged: a second parent, the commit of the base branch whose tree baseTree is (a merge commit).
 // before: checked right before each write (post: a first publication's hold, #199; a writer or a newer revision, #259); it
 // throws to write nothing more.
 async function commit(t:Task,inst:number,people:{login:string,account:number}[],files:ReturnType<typeof reader>,parent:string,baseTree:string,subject:string,merged?:string,message=commitMessage(t,subject,people),before=()=>{}){
  const repo=t.repo;
  // A revision or result kept by an older hub: the gitlink of a nested repository is no work anyone can fetch (#225).
  const links=withoutGitlinks(t.patch).paths;
  if(links.length)throw new PatchError(`The patch is incomplete, it lacks the files of ${omittedText(links)}`);
  const changes=await applyPatch(t.patch,files(baseTree));
  if(!changes.length)throw new PatchError('The patch changes nothing');
  const items=[];
  for(const c of changes){
   if(c.content===null){items.push({path:c.path,mode:'100644',type:'blob',sha:null});continue}
   const blob=record((await post(inst,`/repos/${repo}/git/blobs`,{content:c.content,encoding:c.encoding??'utf-8'},before)).body);
   // A binary literal's blob id was checked against the patch: GitHub must have stored exactly those bytes.
   if(c.encoding==='base64'&&blob?.sha!==blobId(Buffer.from(c.content,'base64')))throw Error(`GitHub stored ${c.path} with another blob id`);
   items.push({path:c.path,mode:c.mode,type:'blob',sha:blob?.sha});
  }
  const newTree=record((await post(inst,`/repos/${repo}/git/trees`,{base_tree:baseTree,tree:items},before)).body);
  const made=record((await post(inst,`/repos/${repo}/git/commits`,{message,tree:newTree?.sha,parents:[parent,...merged?[merged]:[]]},before)).body)?.sha;
  if(typeof made!=='string'||!/^[0-9a-f]{40}$/.test(made))throw Error('Invalid commit response');
  return {sha:made,tree:newTree?.sha};
 }

 // A pull request task's patch, as a correction of that pull request: one commit appended to its branch,
 // only when the pull request is Kinetic's own (from this repository, on the kinetic/task-N branch of
 // task N, whose recorded publication is this very pull request), open, and its branch still at the head
 // the task was given. The branch only moves forward (force: false), so work pushed meanwhile is never
 // overwritten. The commit is kept on the task before the branch moves: a retry after a lost answer, a
 // restart or a refused update finds it again (on the branch, or under commits pushed on top of it) and
 // never writes a second one. Anything else is skipped (Skipped): nothing is written to the repository and
 // no other pull request is opened; the patch stays with the task.
 // Receipt recovery only observes an earlier attempt (never writes).
 async function correct(t:Task,inst:number,people:{login:string,account:number}[]|'observe-only'):Promise<string>{
  const repo=t.repo,url=`https://github.com/${repo}/pull/${t.number}`;
  // Older publishers could push any role's patch. Look for its receipt, but
  // never create a commit or retry a ref update for a non-writer.
  const blocked=!isWriter(t.role)?new Skipped('not-writer',`Role ${t.role} is not a writer; Kinetic does not push its patches to pull requests.`):null;
  if(blocked&&!t.correction_sha)throw blocked;
  // A task-scoped SHA may belong to a previous result. Without evidence
  // tying it to this attempt we can recover a receipt, but not move a ref.
  const made=t.correction_sha??null;
  if(made&&redone(t.id)&&!prepared(t,made))people='observe-only';
  const check=async(made:string|null)=>{
   const got=await call(inst,'GET',`/repos/${repo}/pulls/${t.number}`,undefined,[200,404]);
   const pr=got.status===200?record(got.body):null;
   if(!pr)throw new Skipped('not-kinetic',`${repo}#${t.number} is not a pull request GitHub knows.`);
   const head=record(pr.head),base=record(pr.base),branch=typeof head?.ref==='string'?head.ref:'';
   const project=db.get<{repo_id:number}>('projects',{full_name:ci(repo),installation_id:inst,active:1},{cols:['repo_id']});
   const sameRepo=project&&[head,base].every(side=>{
    const r=record(side?.repo);
    return r?.id===project.repo_id&&String(r?.full_name??'').toLowerCase()===repo.toLowerCase();
   });
   const origin=sameRepo?coord.tasksForPull(repo,t.number).find(o=>o.id!==t.id&&branchName(o.id)===branch):undefined;
   if(!origin)throw new Skipped('not-kinetic',`${repo}#${t.number} is not a pull request Kinetic opened from this repository, so Kinetic does not push to it.`);
   if(t.target!==null&&t.target!==branch)throw new Skipped('not-kinetic',`The task was given for branch ${t.target}, and ${repo}#${t.number} is on ${branch} now.`);
   const itemClosed=()=>new Skipped('item-closed',`${repo}#${t.number} is ${pr.merged===true?'merged':'closed'}.`);
   const closed=pr.state!=='open'||pr.merged===true;
   // After close the branch may be deleted or reused. Only the PR's frozen
   // head can prove a lost update; never follow the live branch or write it.
   let now:string;
   if(closed){
    if(!made||typeof head?.sha!=='string'||!/^[0-9a-f]{40}$/.test(head.sha))throw itemClosed();
    now=head.sha;
   }else{
    const at=await call(inst,'GET',`/repos/${repo}/git/ref/heads/${branch}`,undefined,[200,404]);
    const live=at.status===200?record(record(at.body)?.object)?.sha:null;
    if(typeof live!=='string')throw new Skipped('moved',`Branch ${branch} of ${repo}#${t.number} is gone.`);
    now=live;
   }
   // A commit an earlier try made: at the head, or under commits pushed on top since.
   if(made&&now===made)return {branch,landed:true};
   if(made&&now!==t.ref){
    const cmp=await call(inst,'GET',`/repos/${repo}/compare/${made}...${now}`,undefined,[200,404]);
    const status=record(cmp.body)?.status;
    if(cmp.status===200&&(status==='ahead'||status==='identical'))return {branch,landed:true};
   }
   if(closed)throw itemClosed();
   if(blocked)throw blocked;
   if(now!==t.ref)throw new Skipped('moved',`Branch ${branch} of ${repo}#${t.number} is at ${now.slice(0,12)}, not at ${t.ref.slice(0,12)} the task was done for; Kinetic does not overwrite work pushed since.`);
   if(head?.sha!==t.ref)throw new Skipped('moved',`Pull request ${repo}#${t.number} no longer reports the task head.`);
   return {branch,landed:false};
  };
  const current=()=>{
   if(!currentResult(t))throw new Skipped('superseded','Task reopened during correction.');
  };
  const {branch,landed}=await check(made);
  if(made&&landed)return made;
  if(people==='observe-only')throw new Skipped('stale','The saved correction is not on the branch.');
  let sha=made;
  if(!sha){
   const {tree}=await commitAt(inst,repo,t.ref);
   // A correction follows up on its pull request: the title it quotes ("Fix #5: ...") must not close #5 again.
   const {sha:created}=await commit(t,inst,people,reader(inst,repo),t.ref,tree,references(t,{partial:false}).subject);
   current();
   store.write(emit=>{
    db.update('task',{id:t.id},{correction_sha:created,correction:'pending'});
    emit('task.correction_prepared',String(t.id),{sha:created,attempt:t.attempts},false);
   });
   sha=created;
   // Preparing objects can take time. A non-forced update alone would
   // still accept a rewind, or move a branch after its PR was closed.
   const latest=await check(sha);
   if(latest.branch!==branch)throw new Skipped('moved','Pull request branch changed during correction.');
   if(latest.landed)return sha;
  }
  current();
  const moved=await call(inst,'PATCH',`/repos/${repo}/git/refs/heads/${branch}`,{sha,force:false},[200,201,409,422]);
  if(moved.status===200||moved.status===201)return sha;
  // Refused (not a fast-forward): somebody pushed meanwhile. Unless that was this very commit, nothing is written.
  const again=record(record((await call(inst,'GET',`/repos/${repo}/git/ref/heads/${branch}`,undefined,[200,404])).body)?.object)?.sha;
  if(again===sha)return sha;
  throw new Skipped('moved',`Branch ${branch} of ${repo}#${t.number} moved to ${String(again??'nowhere').slice(0,12)} while the correction was written; Kinetic does not overwrite work pushed since. (${url})`);
 }

 // The old publisher could have opened a follow-up and died before saving its URL.
 // Look for the PR, not the ref (deleted after closing, or created without a PR).
 // Only an empty list licenses a correction. Two results already mean ambiguity.
 async function legacyPull(t:Task,inst:number):Promise<string|null>{
  const repo=t.repo,branch=branchName(t.id),owner=repo.split('/')[0]!;
  const {body}=await call(inst,'GET',`/repos/${repo}/pulls?head=${owner}:${branch}&state=all&per_page=2`,undefined,[200]);
  if(Array.isArray(body)&&body.length===0)return null;
  const pr=Array.isArray(body)&&body.length===1?record(body[0]):null;
  const target=t.target??t.base;
  const sameRepo=(r:unknown)=>String(record(r)?.full_name??'').toLowerCase()===repo.toLowerCase();
  if(!pr||!Number.isSafeInteger(pr.number)||pr.number<=0||pr.number===t.number||
   typeof pr.html_url!=='string'||pr.html_url.toLowerCase()!==`https://github.com/${repo.toLowerCase()}/pull/${pr.number}`||
   pr.head?.ref!==branch||!sameRepo(pr.head.repo)||!sameRepo(pr.base?.repo)||
   (target&&pr.base.ref!==target)||typeof pr.body!=='string'||!pr.body.includes(marker(t.id))||
   coord.tasksForPull(repo,pr.number).length)throw Error(`Cannot uniquely verify legacy pull request for ${repo}:${branch}`);
  return pr.html_url;
 }

 // A task-scoped PR, branch or saved correction may predate the replacement
 // patch. Only attest to the attempt when we built the commit from this result.
 const writeAttempt=(t:Task,fresh:boolean)=>fresh&&redone(t.id)?{attempt:t.attempts}:{};
 // An issue task's scope is saved in the same write as its link: the patch it was read from is compacted
 // after 30 days (retention.ts), and a link saved without it would read as a fix.
 // What became of it is saved in that write too (listed: as GitHub gave it), read again there, as a webhook may have come since the list
 // (#284): one not known saves nothing, and throws. Merged or closed, it closes the draft it publishes, no other, as its webhook
 // does. Returns that state, and whether it closed the draft.
 function savePull(t:Task,url:string,fresh=false,scope?:Scope,sha?:string|null,listed?:Listed):{state:PullState,ended:boolean}{
  return store.write(emit=>{
   const {state,dated}=listed?pullState(db,t.repo,listed.from,listed.made):{state:'open' as const,dated:false};
   if(listed&&!listed.made&&state===null)throw contradicts(listed.from);
   db.update('task',{id:t.id},{pull_url:url,scope:t.kind==='issue'&&scope?scopeKey(scope):null,publish_error:null});
   // The draft this pull request publishes (draft_publish chose the task): published at the revision the task wrote. One closed
   // since the request was sent stays closed (#261), with the task whose pull request it is, an earlier revision's too (#268).
   // One that has another revision's pull request keeps that: this one is its own task's only.
   const d=draftOf(t);
   if(d&&(d.pull_task===t.id||d.pull_url===null)){
    const rev=db.get<{n:number}>('draft_revision',{draft:d.id,task:t.id},{order:[['n','desc']],cols:['n']})?.n??null;
    db.update('draft',{id:d.id},r=>({state:r.state==='closed'?r.state:'published',pull_task:t.id,pull_url:url,published_rev:rev,pushed_sha:sha??r.pushed_sha,updated_at:store.now()}));
    emit('draft.published',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:rev,url,kind:'pull_request',...sha?{sha}:{}},false);
   }
   emit('task.published',String(t.id),{url,kind:'pull_request',...writeAttempt(t,fresh)},true);
   if(!listed||state!=='merged'&&state!=='closed')return {state,ended:false};
   outcomeFound(emit,t,url,listed.from,state,dated);
   const now=d&&draftById(db,d.id);
   return {state,ended:!!now&&now.pull_task===t.id&&now.pull_url===url&&drafts!.end(now,state==='merged'?'merged':'pull request closed')};
  });
 }
 // The merge or the closing of t's pull request, found with it: on the task, and told as its webhook would have (found), once (#283,
 // #284). When it was is not known from it: GitHub's merged_at is kept for people only. A merge that only another webhook of it
 // told is recorded, but is no evidence of when (fixed-elsewhere.ts): its own webhook tells it then.
 function outcomeFound(emit:Emit,t:Task,url:string,p:Record<string,any>,state:'merged'|'closed',dated:boolean){
  const {repo,number}=pullOf(url)!,merged=state==='merged',of={id:t.id,pull_url:url};
  const told=merged?!dated&&!mergeTold(db,repo,number).length||mergeResults(db,of).length>0:closeResults(db,of).length>0;
  const base=record(p.base),main=record(base?.repo)?.default_branch;
  recordOutcome(db,emit,t,{repo:t.repo,number,url},state,(merged?null:coord.task(t.id)?.closed_at)??store.now(),told?null:{by:null,found:true,
   ...merged&&typeof base?.ref==='string'?{base:base.ref,...typeof main==='string'?{default_branch:main}:{}}:{},...merged&&dated?{github_merged_at:p.merged_at}:{}});
 }
 // GitHub's list of the pull requests of a branch does not say what became of p, or not what the hub was told: it settles nothing.
 const contradiction=(p:Record<string,any>)=>`GitHub's list contradicts itself on its pull request, or what the hub was told of it (${(['number','html_url','state','merged_at','updated_at'] as const).map(k=>`${k} ${clip(JSON.stringify(p[k])??'absent',100)}`).join(', ')}), which settles nothing: delete nothing, and publish again once GitHub lists it plainly`;
 const contradicts=(p:Record<string,any>)=>Error(contradiction(p));

 // A partial task's pull request or branch left by an earlier attempt (an older hub) whose title,
 // description or commit still closes the issue: reported (residual), never rewritten. A GitHub error
 // while reading the commit is logged, not fatal: the pull request is there and its link is kept.
 async function closes(t:Task,inst:number,pull:Record<string,any>|null,ref?:{status:number,body:unknown}){
  const says=(text:unknown)=>typeof text==='string'&&linkedIssues(text,0).includes(t.number);
  if(pull&&(says(pull.title)||says(pull.body)))return true;
  try{
   ref??=await call(inst,'GET',`/repos/${t.repo}/git/ref/heads/${branchName(t.id)}`,undefined,[200,404]);
   const sha=record(record(ref.body)?.object)?.sha;
   if(ref.status!==200||typeof sha!=='string'||!/^[0-9a-f]{40}$/.test(sha))return false;
   return says(record((await call(inst,'GET',`/repos/${t.repo}/git/commits/${sha}`,undefined,[200,404])).body)?.message);
  }catch(e){
   if(!(e instanceof GitHubError))throw e;
   log({level:'warn',job:'publish',task:t.id,residual:`could not read the commit an earlier attempt left: ${e.message}`});
   return false;
  }
 }

 const migrationNotes=(d:Draft,n:number,fixes?:ReadonlyMap<string,MigrationFix>)=>publishedNotes(db,coord,d,n,fixes);
 // What revision n of draft d, by task t, proposed to retire (supersession.ts), applied by the commit of its first publication: the
 // same record as a lead's correction, by its writer, and a note that names the lines by their pins only.
 function recordRetired(emit:Emit,d:Draft,t:Task,p:Proposals){
  const n=p.revision,login=coord.attempt(t.id,revisionAt(db,d.id,n)!.attempt)?.login??null;
  emit('draft.breaking_corrected',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:n,replaces:p.record,
   why:`Proposed in the report of revision ${n} (task ${t.id}), which this publication carries`,by:{kind:'agent',login,task:t.id,revision:n}},false);
  const room=itemRoom(d.repo,d.number);
  createRoom(emit,store,room,false);
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],text:
   `Migration notes corrected by the first publication, as the writer of revision ${n} (task ${t.id}) proposed: ${p.record.map(r=>`revision ${r.revision}'s line ${r.index} (sha256 ${r.digest.slice(0,12)}) retired in favour of revision ${n}'s line ${r.superseded_by.index}`).join('; ')}. `+
   'Every other line ships; the reports, credit and scope stay as they are.'},false);
 }

 const sha40=(v:unknown)=>typeof v==='string'&&/^[0-9a-f]{40}$/.test(v)?v:null;
 // The pull request on the branch of task t, in any state, as GitHub lists it, or null. Of several, the one that is Kinetic's
 // (ownPull), wherever it is in the list: which came first says nothing (#272). One that is alone is not proved Kinetic's here (asked).
 async function foundPull(t:Proposal,inst:number){
  const branch=branchName(t.id);
  const {body}=await call(inst,'GET',`/repos/${t.repo}/pulls?head=${t.repo.split('/')[0]!}:${branch}&state=all&per_page=100`);
  // Only an empty list says there is none (#264), and one that contradicts itself, or links to another repository or number, says nothing.
  const at=`https://github.com/${t.repo}/pull/`.toLowerCase();
  const odd=(p:any)=>!Number.isSafeInteger(p?.number)||p.number<=0||String(p.html_url).toLowerCase()!==at+p.number||typeof p.head?.ref==='string'&&p.head.ref!==branch||p.state==='open'&&(p.merged===true||p.merged_at!=null);
  if(!Array.isArray(body)||body.length>=100||body.some(odd)||new Set(body.map(p=>p.html_url)).size<body.length)throw Error(`Invalid list of the pull requests of ${branch}`);
  if(body.length&&t.revision!==undefined&&body.every(p=>p.user?.type==='User'&&!lined(t,p)&&pullState(db,t.repo,p).state==='closed'))
   throw new Others(body.map(p=>p.number),`GitHub has only pull requests of ${branch} that people opened and closed (${body.map(p=>p.html_url).join(', ')}): what became of the hub's own request is not known while ${branch} is there`);
  return ours(t,body.length>1?await ownPull(t,body,false):record(body[0]));
 }
 // The pull request listed for t, unless its head or base is in another repository, as a fork's branch of that name: not Kinetic's (#284).
 function ours<P extends Record<string,any>|null>(t:Task,p:P):P{
  for(const side of ['head','base'] as const){
   const repo=p?.[side]?.repo;
   if(repo!==undefined&&String(repo?.full_name).toLowerCase()!==t.repo.toLowerCase())throw new PatchError(`the ${side} of the pull request of ${branchName(t.id)}, ${p!.html_url}, is in ${typeof repo?.full_name==='string'?repo.full_name:'a repository GitHub does not name'}, not in ${t.repo}`);
  }
  return p;
 }
 // Whether pull request p has t's marker as a line of its own, and whether the App with that login opened it.
 const lined=(t:Task,p:Record<string,any>)=>String(p.body??'').split(/\r?\n/).includes(marker(t.id));
 const byApp=(p:Record<string,any>,login:string)=>p.user?.type==='Bot'&&p.user.login===login;
 // Throws unless found, the pull request of the branch of a draft's publication t, is the one the hub asked for: opened by its App,
 // into target (#272). Anyone can open one from that branch, at the same commit and into any, and GitHub may still accept the hub's
 // own beside it: that one is not recorded, revised, nor taken for what closes a consolidation's sources. Its line may be edited out.
 async function asked(t:Task,found:Record<string,any>,target:string){
  const into=record(found.base)?.ref,of=`the pull request of ${branchName(t.id)}, ${found.html_url},`;
  if(typeof into!=='string')throw Error(`Invalid list of the pull requests of ${branchName(t.id)}`);
  if(into!==target)throw new PatchError(`${of} is into ${into}, not ${target}, which Kinetic asked for`);
  const login=await appLogin();
  if(!byApp(found,login))throw new PatchError(`${of} was not opened by Kinetic's App (${login}): what became of the hub's own request is not known`);
 }
 // The login GitHub gives what this hub's App opens, SLUG[bot]. Asked for each time: an App can be renamed.
 async function appLogin(){
  const own=record(await app!.appJson('/app'));
  if(own?.id!==app!.appId||typeof own.slug!=='string'||!own.slug)throw Error('Invalid answer for /app: it does not name this hub\'s GitHub App');
  return `${own.slug}[bot]`;
 }
 // The same for what a closed draft had sent (receipt, #268), where an empty list may let another pull request open and nothing
 // compares the one found with the proposal: the whole list, each entry of that branch, and only the one that has t's marker as a
 // line of its own (not named in a sentence or quoted), also when it is alone: one someone opened by hand says nothing of what the
 // hub asked for, which GitHub may still accept. Anyone can write that line, and one opened by hand has the same head: this hub's
 // App must have opened it too. gone: the branch was gone before the list, so none can open any more; the one that has the line is
 // then taken whoever opened it, on an operator's word (HUB.md, Left to a person), but not beside one of this App's that lost the
 // line: that one says what became of the request.
 async function sentPull(t:Task,inst:number,gone:boolean){
  const branch=branchName(t.id);
  const {body}=await call(inst,'GET',`/repos/${t.repo}/pulls?head=${t.repo.split('/')[0]!}:${branch}&state=all&per_page=100`);
  if(!Array.isArray(body)||body.length>=100||body.some(p=>typeof p?.html_url!=='string'||p.head?.ref!==branch))throw Error(`Invalid list of the pull requests of ${branch}`);
  return body.length?ours(t,await ownPull(t,body,gone)):null;
 }
 // Which of the pull requests of t's branch (body, not empty) is Kinetic's, as sentPull says; throws when that is not told.
 async function ownPull(t:Task,body:Record<string,any>[],gone:boolean){
  const branch=branchName(t.id),line=marker(t.id);
  const said=body.filter(p=>lined(t,p));
  if(gone&&said.length===1&&body.length===1)return said[0] as Record<string,any>;
  const login=said.length?await appLogin():'',apps=body.filter(p=>byApp(p,login)),own=apps.filter(p=>said.includes(p));
  if(own.length===1)return own[0] as Record<string,any>;
  if(gone&&said.length===1&&!apps.length)return said[0] as Record<string,any>;
  const one=body.length===1,which=`GitHub has ${one?'a pull request':`${body.length} pull requests`} of ${branch} (${body.map(p=>p.html_url).join(', ')})`;
  throw new PatchError(!said.length?`${which}${one?' without':', none of them with'} the line \`${line}\` that says which is Kinetic's`
   :!own.length&&apps.length?`${which}: Kinetic's App (${login}) opened ${apps.map(p=>p.html_url).join(', ')} without the line \`${line}\` it had, and only what others opened has it (${said.map(p=>p.html_url).join(', ')}): which answers the hub's request is not known until the App's has it again`
   :`${which}${one?' with':`, ${said.length} of them with`} the line \`${line}\`, but ${own.length?`${own.length} of these were opened by Kinetic's App (${login}): which answers the hub's request is not known`
    :`${one?'it was not':'none of these was'} opened by Kinetic's App (${login}): anyone can write that line, so what became of the hub's request is not known`}`);
 }
 // The commits recorded as sent for t: what a pull request was asked of. Not one only seen on its branch (found), which someone may
 // have moved, nor one of another revision the task made.
 const proposed=(t:Proposal)=>eventsOf(db,{subject:String(t.id),type:'task.proposal_sent'})
  .filter(e=>e.data?.found!==true&&sha40(e.data?.sha)!==null&&(t.revision===undefined||e.data.revision===undefined||e.data.revision===t.revision)).map(e=>e.data.sha as string);
 // Whether commit sha is the patch of t on its base and nothing else: its one parent is t's ref, and its tree has every change of
 // the patch and no other. What an older hub sent it did not record, so only that tells its commit (#272).
 async function carries(t:Proposal,inst:number,sha:string){
  const c=record((await call(inst,'GET',`/repos/${t.repo}/git/commits/${sha}`)).body),tree=record(c?.tree)?.sha;
  if(typeof tree!=='string'||!Array.isArray(c?.parents))throw Error('Invalid commit response');
  const base=await commitAt(inst,t.repo,t.ref),files=reader(inst,t.repo);
  if(c.parents.length!==1||c.parents[0]?.sha!==base.sha)return false;
  return matchesTree(t.patch,files,base.tree,tree);
 }
 async function matchesTree(patch:string,files:ReturnType<typeof reader>,baseTree:string,tree:string){
  try{
   const want=new Map((await applyPatch(patch,files(baseTree))).map(x=>[x.path,x])),now=await files.changed(baseTree,tree,want);
   if(!now)return false;
   for(const [path,x] of want){
    // A patch may leave the path unchanged. Compare blob IDs in either
    // case: decoding the live text would discard a leading UTF-8 BOM.
    const at=now.has(path)?now.get(path):await files.entry(baseTree)(path);
    if(x.content===null){if(at!==null)return false;continue}
    if(!at||at.mode!==x.mode||at.blob!==blobId(Buffer.from(x.content,x.encoding??'utf8')))return false;
   }
   return true;
  }catch(e){if(e instanceof PatchError)return false;throw e}
 }
 // Throws unless sha, the head of what an earlier try left on GitHub (of), is what Kinetic proposed for t: the commit recorded or, only
 // when none is, the reviewed patch on its base. Another one on the same base is someone's work: not taken for Kinetic's, nor written to (#272).
 async function isProposed(t:Proposal,inst:number,sha:string,of:string){
  const sent=proposed(t);
  if(sent.includes(sha))return;
  if(sent.length)throw new PatchError(`its head is ${sha.slice(0,12)}, not ${sent.at(-1)!.slice(0,12)} Kinetic sent (${of}): someone replaced it`);
  if(!t.patch.trim())throw new PatchError(`the head of ${of}, ${sha.slice(0,12)}, cannot be compared: the reviewed patch is not kept any more, nor is the commit Kinetic sent`);
  parsePatch(t.patch);
  if(!await carries(t,inst,sha))throw new PatchError(`the head of ${of} is ${sha.slice(0,12)}, not the reviewed patch on its base: someone replaced it`);
 }
 // The scope of the pull request found for t: the one it was proposed with or, when that is lost, the one it says.
 const foundScope=async(t:Proposal,inst:number,found:Record<string,any>):Promise<Scope>=>
  t.lost===undefined?t.made??scopeOf(t):scopeWritten(t,found.body)??(await closes(t,inst,found)?{partial:false}:{partial:true,what:'Part'});

 // ready: checked right before each write (proposable); observe: only a pull request already there is wanted (an earlier try's,
 // its answer lost); Unwritten before any write. A revision whose message or scope is lost is only looked for: its pull request
 // is recorded with the scope it says, and nothing is written. credited: its writers, or how to read them once they are needed.
 // alone: run once GitHub has none of t, before anything is written: throws when another may be there for the issue (#268).
 async function openPull(t:Proposal,inst:number,credited:{login:string,account:number}[]|(()=>Promise<{login:string,account:number}[]>),force:boolean,extra:string[],ready:()=>void,observe=false,alone?:()=>Promise<void>):Promise<Opened>{
  const repo=t.repo,branch=branchName(t.id);
  const found=await foundPull(t,inst);
  if(observe&&!found)throw new Unwritten();
  if(!found)await alone?.();
  let target=t.target??t.base;
  if(!target)target=record((await call(inst,'GET',`/repos/${repo}`)).body)?.default_branch;
  if(typeof target!=='string')throw Error('No branch to open the pull request against');
  const ray=t.kind==='issue'&&rayforceDev(repo,target);
  // The task's ref still on the target, and a commit an earlier try left (on the branch or its pull request) on that ref.
  const current=async()=>{if(t.kind==='issue')await based(()=>onTarget(reads(inst),repo,target,[t.ref]))};
  const onRef=async(sha:string|null,of:string)=>{if(t.kind==='issue')await based(()=>parentIs(reads(inst),repo,sha,t.ref,`the head of ${of} (someone may have pushed on it since)`))};
  // Before any return or write: a pull request found (a lost answer) is recorded only for work still on the target.
  await current();
  // A draft's is only taken as the one the hub asked for, with a head to compare (#272).
  if(found&&t.revision!==undefined){
   const head=sha40(record(found.head)?.sha);
   if(!head)throw Error(`Invalid list of the pull requests of ${branch}`);
   await onRef(head,'the pull request an earlier try opened');
   await asked(t,found,target);
  }
  const preparations=ray?eventsOf(db,{subject:String(t.id),type:'task.proposal_prepared'}).filter(e=>e.data?.attempt===t.attempts):[];
  const preparing=preparations[0],prepared=preparations.at(-1)?.data;
  // Rayforce dev's is compared with its message below; one whose message is lost, with the commit prepared for it.
  if(typeof found?.html_url==='string'&&(!ray||t.lost!==undefined&&prepared?.attempt===t.attempts&&sha40(prepared.sha)!==null&&record(found.head)?.sha===prepared.sha)){
   const head=sha40(record(found.head)?.sha);
   // Without a head in the answer it is recorded without one, and a merge of it checks its oldest commit (startsOn).
   if(head&&t.revision===undefined)await onRef(head,'the pull request an earlier try opened');
   if(head&&!ray&&t.revision!==undefined)await isProposed(t,inst,head,'the pull request an earlier try opened');
   const scope=await foundScope(t,inst,found);
   return {url:found.html_url,fresh:false,residual:scope.partial&&await closes(t,inst,found),sha:head,scope,from:found,state:pullState(db,repo,found).state};
  }
  if(t.lost!==undefined)throw new PatchError(t.lost);
  const people=typeof credited==='function'?await credited():credited;
  const scope=t.made??scopeOf(t),refs=references(t,scope);
  const ref=await call(inst,'GET',`/repos/${repo}/git/ref/heads/${branch}`,undefined,[200,404]);
  const residual=ref.status===200&&scope.partial&&await closes(t,inst,null,ref);
  // The branch of a pull request found may be deleted since, as on its merge: its head is the commit then.
  const written=ref.status===200||!!found;
  let sha=ref.status===200?sha40(record(record(ref.body)?.object)?.sha):sha40(record(found?.head)?.sha);
  if(ref.status===200){
   await onRef(sha,`${branch}, which an earlier try left`);
   if(sha&&!ray&&t.revision!==undefined)await isProposed(t,inst,sha,`${branch}, which an earlier try left`);
  }
  if(!found&&t.revision!==undefined)await notAsked(t,inst,ref.status===200?sha:null);
  let title=ray?raySubject(t,scope):refs.title.slice(0,250);
  const body=[refs.body,'',`Proposed by the coding agents of ${credit(people)} through Kinetic (task ${t.id}, role ${t.role}). Review it like any contribution.`,'',
   ...residual?['Its commit, made by an earlier attempt, still has a closing keyword for the issue: reword it when merging (squash), or the issue will close.','']:[],
   ...extra.length?[...extra,'']:[],
   marker(t.id)].join('\n');
  let message:string|undefined,fixedAt=0,retires:Proposals|null=null;
  if(ray){
   const d=draftOf(t),rev=d&&db.get<{n:number}>('draft_revision',{draft:d.id,task:t.id},{order:[['n','desc']],cols:['n']});
   if(d&&!rev)throw new PatchError('Rayforce dev: cannot verify the publishing revision');
   const fixes=d?breakingCorrections(db,d.id,rev?.n):[];
   fixedAt=fixes.at(-1)?.seq??0;
   // The first preparation fixes the notes for this attempt, even if the ref write failed (#343).
   retires=d&&rev&&!written&&!preparing?proposalsOf(db,d.id,rev.n):null;
   const unsound=retires&&refusalOf(retires,false);
   if(unsound)throw new PatchError(`Rayforce dev: ${unsound}`);
   // A commit already prepared has the notes as they were corrected before it, not since, for a newer revision (#264).
   const notes=d&&rev?migrationNotes(d,rev.n,retires?.fixes??migrationFixes(preparing?fixes.filter(c=>c.seq<preparing.seq):fixes)):breakingOf(t.output,true);
   if(d&&rev&&!coord.draftContributors(d.id,0,rev.n).length)throw new PatchError('Rayforce dev: missing draft writer credit');
   message=commitMessage(t,title,people,notes,refs.body);
   if(written){
    const c=sha&&record((await call(inst,'GET',`/repos/${repo}/git/commits/${sha}`)).body);
    // A previous version may already have pushed the old subject. Reconstruct the
    // entire legacy proposal, never take a title or footer on trust from GitHub.
    if(c&&c.message!==message){
     title=raySubject(t,scope,'legacy');
     message=commitMessage(t,title,people,notes,refs.body);
    }
    if(!c||!prepared||prepared.attempt!==t.attempts||prepared.sha!==sha||!sha40(prepared.tree)||prepared.tree!==c.tree?.sha||
     c.message!==message||c.parents?.length!==1||c.parents[0].sha!==t.ref)
     throw new PatchError('Rayforce dev: existing branch does not match the reviewed tree, squash message, credits or base'+(found?'':'; give a new revision'));
   }
   previewSquash(t,scope,title,body,[message],notes,people);
   if(typeof found?.html_url==='string'){
    // The line of verdicts (draftLines) is the one its revision had then: reviews since, of it or a newer one, change it (#264).
    const bare=(text:unknown,n:number|string)=>rev&&typeof text==='string'?text.replace(verdictLine(n),''):text;
    if(!sha||found.head?.sha!==sha||found.base?.ref!==target||found.title!==title||bare(found.body,rev?.n??0)!==bare(body,'\\d+'))
     throw new PatchError('Rayforce dev: existing PR does not match the reviewed title, body or head');
    return {url:found.html_url,fresh:false,residual:false,sha,scope,from:found,state:pullState(db,repo,found).state};
   }
  }
  // Recovery with a branch but no PR skips commit(), so validate before opening the PR.
  if(ref.status===200)parsePatch(t.patch);
  if(ref.status===404){
   const files=reader(inst,repo);
   const {sha:parent,tree:baseTree}=await commitAt(inst,repo,t.ref);
   // Work that already reached the target branch another way (another pull request, a push) is not
   // proposed again: when the branch has moved past the task's commit and has every hunk already.
   // The target goes into the ref path as is (a '/' as in kinetic/task-N is part of the ref there; the
   // App's path check refuses any '%'), so a target with characters that would need encoding is not
   // looked up, and its work is proposed as when the target is not found.
   if(!force&&/^[A-Za-z0-9._/-]+$/.test(target)){
    const at=await call(inst,'GET',`/repos/${repo}/git/ref/heads/${target}`,undefined,[200,404]);
    const head=record(record(at.body)?.object)?.sha;
    if(at.status===200&&typeof head==='string'&&head!==parent){
     const there=await commitAt(inst,repo,head);
     let contained=false;
     try{contained=await patchContained(t.patch,files(there.tree))}catch(e){if(!(e instanceof PatchError))throw e}
     if(contained)throw new Skipped('already-applied',`${target} at ${head.slice(0,12)} already has every change of the patch`);
    }
   }
   const {sha:made,tree}=await commit(t,inst,people,files,parent,baseTree,refs.subject,undefined,message,ready);
   // The target may have been rewritten while the commit was built: checked again before anything is recorded or written.
   await current();
   ready();
   // Persist before the ref write: either that response or PR creation can be lost.
   if(ray){
    if(!sha40(tree))throw Error('Invalid proposed tree');
    store.write(emit=>{
     // A correction of the draft's migration notes recorded while this commit was written: its message is not the one
     // the draft now wants, and once prepared it could not change. Nothing is recorded; the next try writes it anew.
     const d=draftOf(t);
     if(d&&(breakingCorrections(db,d.id,retires?.revision).at(-1)?.seq??0)!==fixedAt)throw new PatchError('Rayforce dev: the draft\'s migration notes were corrected while its commit was written; publish it again');
     // With the commit that carries them, never without: a retry finds them recorded, and records none again.
     if(d&&retires?.record.length)recordRetired(emit,d,t,retires);
     emit('task.proposal_prepared',String(t.id),{attempt:t.attempts,sha:made,tree,credited:people.map(p=>({login:p.login,account:p.account}))},false);
    });
   }
   await post(inst,`/repos/${repo}/git/refs`,{ref:`refs/heads/${branch}`,sha:made},ready);
   sha=made;
  }
  await current();
  // Recorded as it is sent, and once GitHub refused it: whether a newer revision may take an empty list for its refusal
  // (unanswered). Only a 4xx is one: behind a 408 or a 5xx GitHub may have opened it, or still do. Nor is a 422 one that says
  // there is one already (it is not listed yet), or that does not say why.
  let sent=false,unclear=false,pull:Record<string,any>|null;
  // A branch an earlier try left may have been moved since it was read.
  if(ref.status===200&&t.revision!==undefined&&record(record((await branchRef(t,inst)).body)?.object)?.sha!==sha)throw Error(`${branch} moved while its pull request was prepared`);
  ready();
  try{
   const answer=await call(inst,'POST',`/repos/${repo}/pulls`,{title,head:branch,base:target,body},[200,201,422],undefined,()=>{
    ready();
    store.write(emit=>emit('task.proposal_sent',String(t.id),{attempt:t.attempts,...t.revision!==undefined?{revision:t.revision}:{},sha},false));
    sent=true;
   });
   if(answer.status===422){
    unclear=!messageOf(answer.body)||/already exists/i.test(JSON.stringify(answer.body));
    throw new GitHubError(422,`/repos/${repo}/pulls`);
   }
   pull=record(answer.body);
  }catch(e){
   if(sent&&!unclear&&e instanceof GitHubError&&e.status>=400&&e.status<500&&e.status!==408)store.write(emit=>emit('task.proposal_refused',String(t.id),{attempt:t.attempts,status:e.status},false));
   throw e;
  }
  if(typeof pull?.html_url!=='string')throw Error('Invalid pull request response');
  return {url:pull.html_url,fresh:ref.status===404,residual,sha,scope,from:pull,made:true,state:'open'};
 }

 // Why a retry or a resumption at start would publish something nobody wants any more: the result is
 // for an older head, a newer task on the item replaced it, the item is closed, the issue already has a
 // pull request that fixes it (open or merged), or it finished too long ago. Only task_republish
 // publishes such a task.
 // Another of Kinetic's pull requests (open or merged) that fixes this issue: one issue, one pull request.
 // The predicate draft_status shares (fixed-elsewhere.ts): partial work does not fix the issue, a legacy
 // pull request (no scope) does until an operator corrects it. Every match is named.
 // The Kinetic pull requests a draft's first publication replaces (draft_publish supersedes), by the
 // publishing task: they do not count as the issue's pull request while it opens, and close after.
 // They are recorded with the publication (draft.publishing supersedes), so a retry after a failure (its timer,
 // draft_publish again, the resumption at start) still replaces them, credits their writers and closes them.
 function supersededBy(t:Task):number[]{
  const d=draftOf(t);
  if(!d)return [];
  const e=eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.publishing'}).filter(e=>e.data?.draft===d.id&&e.data?.task===t.id&&e.data?.sha===undefined).at(-1);
  const list=e?.data?.supersedes;
  return Array.isArray(list)?list.filter((n:unknown)=>Number.isSafeInteger(n)&&(n as number)>0):[];
 }
 // The head each of them was at when the publication of draft d by task t first named it (draft.publishing sources): what it
 // carries of them. A later try keeps it, also when it read another since; undefined for good when that one, an older hub's,
 // did not record it: what a later try reads is not what it was then.
 function startedAt(d:Draft,t:Task){
  const out=new Map<number,string|undefined>();
  for(const e of eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.publishing'})){
   if(e.data?.draft!==d.id||e.data.task!==t.id||e.data.sha!==undefined||!Array.isArray(e.data.supersedes))continue;
   const heads=Array.isArray(e.data.sources)?e.data.sources:[];
   for(const n of e.data.supersedes)if(!out.has(n)){
    const head=heads.find((s:any)=>s?.number===n)?.head;
    out.set(n,typeof head==='string'?head:undefined);
   }
  }
  return out;
 }
 // Why pr, the pull request of t, closes none of those it was to replace, or null: closed unmerged itself, or not known to be at
 // the commit Kinetic proposed.
 function replacesNone(t:Task,pr:Pick<Opened,'url'|'sha'|'state'>){
  if(pr.state==='closed')return `${pr.url} is closed, unmerged: it replaces nothing`;
  if(pr.state===null)return `GitHub does not tell whether ${pr.url} is open`;
  const sent=eventsOf(db,{subject:String(t.id),type:'task.proposal_sent'}).map(e=>e.data?.sha);
  return pr.sha&&sent.includes(pr.sha)?null:`it is not known whether ${pr.url} is at the commit Kinetic proposed`;
 }
 // Why #n of repo, at want when the publication started, is not to be closed, or null: read from GitHub now.
 async function moved(inst:number,repo:string,n:number,want:string|undefined){
  if(want===undefined)return 'its head when this publication started is not known (an older hub started it)';
  let head:unknown;
  try{
   const got=await call(inst,'GET',`/repos/${repo}/pulls/${n}`,undefined,[200,404]);
   head=record(record(got.body)?.head)?.sha;
   if(got.status===200&&typeof head!=='string')throw Error('invalid answer');
  }catch(e){return `its head could not be read, so whether it moved since this publication started is not known: ${String((e as Error)?.message??e).slice(0,200)}`}
  return head===want?null:`its head is ${typeof head==='string'?head.slice(0,12):'gone'}, not ${want.slice(0,12)} as when this publication started: what was pushed since is not in it`;
 }
 // The merged pull request an operator waived for the draft this task publishes, after the issue was reopened
 // (fixed-elsewhere.ts, draft_waive): checked again at each publication and retry, so a waiver that no longer
 // holds (another close or reopen, the draft published or closed) waives nothing.
 const waivedFor=(t:Task)=>{
  const d=t.kind==='issue'?drafts?.publishing(t):null;
  return d?reopenWaiver(db,d):null;
 };
 function fixedByKinetic(t:Task):Skipped|null{
  // A consolidation that replaces an open one (draft_publish supersedes) is not a second pull request.
  const replaced=new Set(supersededBy(t)),w=waivedFor(t);
  const all=fixingPulls(db,t.repo,t.number,[t.id]).filter(p=>{
   const n=/\/pull\/(\d+)$/.exec(p.pull_url)?.[1];
   if(w&&String(p.task)===w.task&&p.pull_url.toLowerCase()===w.pull_url.toLowerCase())return false;
   return !(p.state==='open'&&n&&replaced.has(Number(n)));
  });
  if(!all.length)return null;
  const one=all.length===1?all[0]!:null,n=one?/\/pull\/(\d+)$/.exec(one.pull_url)?.[1]:null;
  return new Skipped('fixed-elsewhere',one?`${describeFixing(one)} already fixes ${t.repo}#${t.number}`
   +(one.state==='open'?`; further work on it is given on the pull request${n?` (#${n})`:''}, which takes it as a commit on its branch`:'')
   :`${all.length} pull requests already fix ${t.repo}#${t.number}: ${listFixing(t.repo,all)}`,true);
 }
 async function stale(t:Task,inst:number):Promise<Skipped|null>{
  if(t.stale_at!==null)return new Skipped('stale',`Done for ${t.ref.slice(0,12)}; ${t.repo}#${t.number} has moved to a newer head since`);
  // For a draft's first publication, a finished writer that made no revision of it replaced nothing (#259).
  const none=(n:{id:number,draft:number|null})=>(t as Proposal).revision!==undefined&&n.draft===t.draft&&!db.exists('draft_revision',{task:n.id});
  // Nor one whose pull request this consolidation replaces, whichever of the two a start reports first (#272).
  const from=supersededBy(t).map(n=>`https://github.com/${t.repo}/pull/${n}`.toLowerCase());
  const newer=db.find<Row&{state:string,published_at:number|null,publish_error:string|null,draft:number|null,pull_url:string|null}>('task',{repo:ci(t.repo),number:t.number,role:t.role,parent:null,id:gt(t.id)},
   {order:'id',cols:['id','repo','number','attempts','state','published_at','publish_error','draft','pull_url']})
   .find(n=>!from.includes(String(n.pull_url).toLowerCase())&&(['open','assigned','waiting'].includes(n.state)||n.published_at!==null||(n.publish_error===null&&!none(n)&&reportedRow(n))));
  if(newer)return new Skipped('superseded',`Task ${newer.id}, newer ${t.role} work on ${t.repo}#${t.number}, is ${newer.state==='done'?'published':newer.state}`);
  const item=db.get<{state:string,merged:number}>('item',{repo:ci(t.repo),number:t.number},{cols:['state','merged']});
  if(item?.state==='closed')return new Skipped('item-closed',`${t.repo}#${t.number} is ${item.merged?'merged':'closed'}`);
  // A draft's first publication is not too old to try again, nor to record what an earlier try left on GitHub: it was decided
  // when it started (draft_publish, or the hub on its approval), not when its writer finished, and its tries are counted
  // (maxTries; #198). A held draft's keeps the limit it had, and writes nothing while held (#199, heldFirst).
  if(t.ended_at!==null&&store.now()-t.ended_at>autoMaxAgeMs&&!firstOf(t)&&!t.publish_error?.startsWith(retriedPrefix))return new Skipped('too-old',`Finished ${Math.round((store.now()-t.ended_at)/3600_000)} h ago; publish it with task_republish`);
  if(t.kind!=='issue'||!t.patch.trim())return null;
  // Partial work (task.scope, written when its pull request was opened) does not fix the issue: a fix is
  // still wanted after it. Kept when the patch is compacted; null is a pull request from before it, a fix.
  const other=fixedByKinetic(t);
  if(other)return other;
  // A pull request by anyone that says it fixes the issue: GitHub's timeline names those that mention it. The
  // one waived for this task's draft after a reopen is not another (the waiver is checked again here).
  try{
   const w=waivedFor(t);
   const one=(await timelineFixes(t.repo,t.number,[t.id],inst)??[]).find(p=>!(w&&p.url.toLowerCase()===w.pull_url.toLowerCase())&&!from.includes(p.url.toLowerCase()));
   if(one)return new Skipped('fixed-elsewhere',`${one.url} (${one.state}) already fixes ${t.repo}#${t.number}`);
  }catch(e){log({level:'warn',job:'publish',task:t.id,timeline:String((e as Error)?.message??e).slice(0,200)})}
  return null;
 }
 // Pull requests by anyone that GitHub's timeline of an issue names as fixing it (cross-referenced, saying so
 // in their description), open or merged, in the issue's repository, but those of the tasks given (own: their
 // marker). null when GitHub does not answer 200; throws when it cannot be asked.
 async function timelineFixes(repo:string,number:number,own:number[],inst:number):Promise<{url:string,state:'open'|'merged'}[]|null>{
  const r=await app!.installationCall(inst,'GET',`/repos/${repo}/issues/${number}/timeline?per_page=100`);
  if(r.status!==200||!Array.isArray(r.body))return null;
  const out:{url:string,state:'open'|'merged'}[]=[];
  for(const e of r.body as any[]){
   const i=record(record(e?.source)?.issue);
   if(e?.event!=='cross-referenced'||!i?.pull_request||typeof i.body!=='string'&&i.body!==null)continue;
   const from=record(i.repository)?.full_name;
   if(typeof from==='string'&&from.toLowerCase()!==repo.toLowerCase())continue;
   if(own.some(id=>String(i.body??'').includes(marker(id))))continue;
   const merged=!!record(i.pull_request)?.merged_at;
   if(!merged&&i.state!=='open')continue;
   if(!linkedIssues(i.body,0).includes(number))continue;
   out.push({url:String(i.html_url??`#${i.number}`),state:merged?'merged':'open'});
  }
  return out;
 }
 // The draft whose first publication task t is, in any state; drafts.publishing gives one that is not closed. An unpublished draft's
 // are all that ever started one (#268, #272): what a newer revision then came to says nothing of what an earlier one had sent.
 const draftOf=(t:{id:number,kind:string}):Draft|null=>{
  if(!drafts||t.kind!=='issue')return null;
  const d=db.get<Draft>('draft',{pull_task:t.id});
  if(d)return d;
  const of=db.get<{draft:number}>('draft_revision',{task:t.id},{cols:['draft']}),was=of&&draftById(db,of.draft);
  return was&&was.state!=='published'&&publishers([was])[0]!.tasks.includes(t.id)?was:null;
 };
 // The tasks that started a first publication of each of these drafts, oldest first.
 function publishers(of:Draft[]):{d:Draft,tasks:number[]}[]{
  const one=of.length===1?of[0]!:null,by=new Map<number,Set<number>>(of.map(d=>[d.id,new Set<number>()]));
  if(of.length)for(const e of eventsOf(db,{...one?{subject:`${one.repo}#${one.number}`}:{},type:'draft.publishing'}))if(e.data?.sha===undefined&&Number.isSafeInteger(e.data?.task))by.get(e.data.draft)?.add(e.data.task);
  return of.map(d=>({d,tasks:[...by.get(d.id)!.add(d.pull_task!)].filter(id=>id!=null).sort((a,b)=>a-b)}));
 }
 // The task t as it was when it made the revision r its reviews read (#259): the patch, attempt, final message and scope kept
 // with r, never those of its record now, which task_reopen lets change since. What an older hub did not keep is not guessed.
 const reviewedAs=(t:Task,r:Revision):Proposal=>{
  const output=outputOf(db,r),made=scopeAt(db,r),way='give a writer (item_give fix) for a new revision and publish that';
  // Rayforce dev's squash message repeats the lines of every revision (migrationNotes): a new one does not bring these back.
  const other=rayforceDev(t.repo,t.target??t.base)?'close and reopen the issue for a new draft':way;
  return {...t,patch:r.patch,attempts:r.attempt,output:output??null,revision:r.n,made,
   ...output===undefined?{lost:`The final message of revision ${r.n} is gone: an older hub replaced it when task ${t.id} finished again, and with it its SCOPE: and BREAKING CHANGE: lines: ${other}`}
   :made===undefined?{lost:`The scope revision ${r.n} was given is not known: task ${t.id} was given another since, under an older hub: ${way}`}
   :unreported(r)};
 };
 // A revision an older hub kept as a fix although it says nothing of its scope and an earlier one was reported partial (#309):
 // its first publication would close the issue, so it is only looked for, as one whose scope is lost: a pull request an earlier
 // try opened is recorded with the scope it says (a mismatch with the report then stops its merge, scope-conflict.ts), and
 // nothing is written. A published draft's pull request says what it says already.
 const unreported=(r:Revision):{lost?:string}=>{
  const report=draftById(db,r.draft)?.pull_url?null:unsafeFix(db,r);
  return report?{lost:`Revision ${r.n} would close the issue: an older hub kept it as the fix only because its message says no scope, after revision ${report.revision} (task ${report.task}) ${report.lost?'whose message is lost, taken as partial work':report.granted?'was made as partial work':'reported SCOPE: partial'}. Give a writer (item_give fix) for a new revision, with SCOPE: fix if it resolves the whole issue, and publish that once it is reviewed`}:{};
 };
 // A draft's first publication proposes its revision so. Whatever its task's state is now, the revision can be published. Any
 // other task as it is. So does one of a draft closed since, for what it sent (receipt).
 const proposal=(t:Task):Proposal=>{
  const d=t.pull_url?null:draftOf(t);
  const r=d&&d.state!=='published'?db.get<Revision>('draft_revision',{draft:d.id,task:t.id},{order:[['n','desc']]}):null;
  return !r||r.compacted?t:reviewedAs(t,r);
 };
 // The result a try publishes still stands. A draft's revision always does: what GitHub answered for it is recorded.
 const currentResult=(t:Task)=>{
  if((t as Proposal).revision!==undefined)return true;
  const now=coord.task(t.id);
  return now?.state==='done'&&now.attempts===t.attempts;
 };
 // A skipped task is not tried again by itself (its tries are used up); task_republish starts it over.
 // tell: nobody asked for this try (a timer's, at start), so a refusal for its base, which a person has to settle, is said
 // to the lead here (#176); one asked for has it as its answer, and the hub's own publication says it (pipeline.ts).
 // settled: a newer revision replaced it once GitHub was known to have no pull request of it (#264), not merely by its number.
 const skip=(t:Task,s:Skipped,tell=false,settled=false)=>{
  if(!currentResult(t))return;
  const cut=(text:string)=>s.whole?text:text.slice(0,300);
  store.write(emit=>{
   report(t);
   db.update('task',{id:t.id},{publish_tries:maxTries,publish_error:cut(`Skipped (${s.reason}): ${s.message}`)});
   emit('task.publish_skipped',String(t.id),{reason:s.reason,detail:cut(s.message),
    ...s.reason==='prior-correction'?{step:'correction',sha:t.correction_sha,attempt:t.attempts}:{},...settled?{settled:true}:{}},false);
   if(tell&&(s.reason==='displaced-base'||s.reason==='unproven-base')){
    const room=ensureRoom(emit,store,t);
    emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:baseRefusal(`task ${t.id}`,`Skipped (${s.reason}): ${s.message}`),mentions:['lead'],for:LEAD_WIRE,about:baseAbout,...itemOf(room)?{task:t.id}:{}},false);
   }
  });
  log({level:'info',job:'publish',task:t.id,skipped:s.reason,detail:cut(s.message)});
 };
 // The commit was prepared for this attempt, with no reopen since.
 const prepared=(t:Task,sha:string)=>{
  const log=eventsOf(db,{subject:String(t.id),type:oneOf(['task.correction_prepared','task.reopened'])});
  return log.some(p=>p.type==='task.correction_prepared'&&p.data?.attempt===t.attempts&&p.data.sha===sha&&!log.some(r=>r.type==='task.reopened'&&r.seq>p.seq));
 };
 // A report for the replacement result is not a receipt for its patch.
 const priorCorrection=(t:Task)=>t.kind==='pr'&&isWriter(t.role)&&!t.pull_url&&t.patch.trim()&&
  t.correction_sha&&redone(t.id)&&!prepared(t,t.correction_sha)?t.correction_sha:null;
 const skipPrior=(t:Task,sha:string,landed:boolean)=>skip(t,new Skipped('prior-correction',
  `Correction ${sha.slice(0,12)} belongs to an earlier attempt and ${landed?'was pushed':'was not confirmed on the branch'}. `+
  `The new patch was not pushed. It is kept on task ${t.id}. Start a new writer task at the current PR head to push a new correction.`));
 function saveCorrection(t:Task,sha:string){
  const id=t.id;
  const url=`https://github.com/${t.repo}/pull/${t.number}`;
  const done={pushed:true as const,sha,url:`${url}/commits/${sha}`};
  store.write(emit=>{
   const saved=db.update('task',{id,corrected_at:null},r=>({correction_sha:sha,correction:'pushed',corrected_at:store.now(),
    publish_error:r.state==='done'&&r.attempts===t.attempts?null:r.publish_error}));
   if(!saved)return;
   // The correction's receipt: the commit on the pull request. The pull request stays the result of the task that opened it.
   emit('task.published',String(id),{url:done.url,kind:'correction',pull:url,sha,...writeAttempt(t,prepared(t,sha))},true);
  });
  return done;
 }

 // The credit of the draft whose first publication is this task's pull request: the writers of its
 // revisions up to the one this task wrote. null for any other task, credited as itself.
 function draftPeople(t:Task){
  const d=draftOf(t);
  const rev=d&&db.get<{n:number}>('draft_revision',{draft:d.id,task:t.id},{order:[['n','desc']],cols:['n']})?.n;
  return d&&rev?coord.draftContributors(d.id,0,rev):null;
 }
 // The commits of a pull request, oldest first, as GitHub lists them: all of them or none. GitHub gives at most
 // pullCommitsMax, 100 a page; a list shorter than the count the pull request reports, or that does not end at
 // the head read with it, is refused (Provenance) rather than read as the whole.
 async function pullCommits(inst:number,repo:string,number:number,pr:Record<string,any>):Promise<Record<string,any>[]>{
  const total=pr.commits,head=record(pr.head)?.sha;
  if(!Number.isSafeInteger(total)||total<1)throw new Provenance(`GitHub did not say how many commits ${repo}#${number} has`);
  if(total>pullCommitsMax)throw new Provenance(`${repo}#${number} has ${total} commits, more than the ${pullCommitsMax} GitHub lists: its credit cannot be read whole`);
  const out:Record<string,any>[]=[];
  for(let page=1;out.length<total&&page<=Math.ceil(pullCommitsMax/100);page++){
   const r=await call(inst,'GET',`/repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`,undefined,[200],bigBytes);
   if(!Array.isArray(r.body))throw Error('Invalid commits response');
   if(!r.body.length)break;
   out.push(...r.body.map(c=>record(c)??{}));
  }
  if(out.length!==total)throw new Provenance(`GitHub listed ${out.length} of the ${total} commits of ${repo}#${number}: its credit cannot be read whole`);
  if(typeof head!=='string'||out.at(-1)?.sha!==head)throw new Provenance(`${repo}#${number} moved while its commits were read (its head is not ${String(head).slice(0,12)} any more)`);
  return out;
 }
 // A Rayforce footer replaces the entire previous footer. Require the same
 // complete, connected history as the live merge check before composing it.
 async function draftCommits(inst:number,repo:string,number:number,pr:Record<string,any>){
  if(!rayforceDev(repo,pr.base?.ref))return pullCommits(inst,repo,number,pr);
  const history=await squashHistory({call:(_,method,path,body,max)=>app!.installationCall(inst,method,`/repos/${repo}${path}`,body,max)},repo,number,pr);
  if(history.why!==undefined)throw new Refused('invalid',`Rayforce dev: ${history.why}`);
  return history.commits;
 }
 // Read declarations as liveSquash does, but keep the original messages for the squash preview.
 function historyMessage(c:Record<string,any>,ray:boolean){
  const message=String(record(c.commit)?.message??'');
  return ray?historyDeclarations(message):message;
 }
 // The co-author trailers of a commit message: every Co-authored-by line, each as trailer() writes it, or (bad)
 // the first line that is not.
 const trailersOf=(message:unknown)=>{
  const out:{login:string,account:number}[]=[];
  for(const line of String(message??'').split('\n')){
   if(!/^\s*co-authored-by\s*:/i.test(line))continue;
   const m=coAuthor.exec(line.trim());
   if(!m||m[1]!.toLowerCase()!==m[3]!.toLowerCase()||!Number.isSafeInteger(Number(m[2])))return {bad:line.trim().slice(0,200)};
   out.push({login:m[1]!,account:Number(m[2])});
  }
  return {people:out};
 };
 // The credit a consolidation inherits (#110): the co-authors of the commits of the Kinetic pull requests it
 // replaces, in their order, once per account. Each pull request must be the one Kinetic's task opened from this
 // repository (on kinetic/task-N, with that task's pull_url); each of its commits written by the App that opened
 // it (the pull request's author, a bot) and verified by GitHub; each trailer's login and account those of an
 // attempt on the hub in this repository, both, not a name alone. Anything else is refused (Provenance), naming the
 // commit: read only, nothing is written. heads: the head each must still be at (a consolidation mark's), refused as moved
 // otherwise (since: when they were pinned, for the refusal); open: each must be open on GitHub; seen: where the heads read are put.
 async function inherited(inst:number,repo:string,numbers:number[],o:{heads?:Map<number,string>,since?:string,open?:boolean,seen?:Map<number,string>}={}):Promise<{login:string,account:number}[]>{
  let out:{login:string,account:number}[]=[];
  const project=db.get<{repo_id:number}>('projects',{full_name:ci(repo),installation_id:inst,active:1},{cols:['repo_id']});
  const tasks=new Set(db.find<{id:number}>('task',{repo:ci(repo)},{cols:['id']}).map(t=>t.id));
  for(const n of numbers){
   const own=db.get<{id:number}>('task',{pull_url:ci(`https://github.com/${repo}/pull/${n}`)},{order:[['id','desc']],cols:['id']});
   if(!own)throw new Provenance(`#${n} is not a pull request Kinetic opened in ${repo}`);
   const got=await call(inst,'GET',`/repos/${repo}/pulls/${n}`,undefined,[200,404]);
   const pr=got.status===200?record(got.body):null;
   if(!pr)throw new Provenance(`${repo}#${n} is not a pull request GitHub knows`);
   const head=record(pr.head),bot=record(pr.user);
   const sameRepo=!!project&&[head,record(pr.base)].every(side=>record(side?.repo)?.id===project.repo_id&&String(record(side?.repo)?.full_name??'').toLowerCase()===repo.toLowerCase());
   if(!sameRepo||head?.ref!==branchName(own.id))throw new Provenance(`${repo}#${n} is not on ${branchName(own.id)} of ${repo}, the branch Kinetic's task ${own.id} opened it from`);
   if(typeof bot?.login!=='string'||!bot.login.endsWith('[bot]')||bot.type!=='Bot')throw new Provenance(`${repo}#${n} was not opened by Kinetic's App`);
   if(o.open&&(pr.state!=='open'||pr.merged===true))throw new Provenance(`${repo}#${n} is ${pr.merged===true?'merged':'closed'}`);
   const want=o.heads?.get(n);
   if(o.heads&&head?.sha!==want)throw new Moved(`${repo}#${n} moved since ${o.since??'the draft was marked as a consolidation'}: its head is ${String(head?.sha??'gone').slice(0,12)}, not ${String(want).slice(0,12)}`);
   if(typeof head?.sha==='string')o.seen?.set(n,head.sha);
   for(const c of await pullCommits(inst,repo,n,pr)){
    const sha=String(c.sha??'?'),author=record(c.author),verified=record(record(c.commit)?.verification)?.verified===true;
    if(author?.type!=='Bot'||author.login!==bot.login||!verified)
     throw new Provenance(`Commit ${sha} of ${repo}#${n} is not ${verified?'':'verified and '}written by Kinetic's App (${bot.login}): its credit cannot be verified`);
    const t=trailersOf(historyMessage(c,rayforceDev(repo,pr.base?.ref)));
    if('bad' in t)throw new Provenance(`Commit ${sha} of ${repo}#${n} has a co-author trailer Kinetic did not write: ${t.bad}`);
    for(const p of t.people){
     const ok=db.find<{task:number,login:string}>('attempt',{account:p.account},{cols:['task','login']}).some(a=>tasks.has(a.task)&&a.login.toLowerCase()===p.login.toLowerCase());
     if(!ok)throw new Provenance(`Commit ${sha} of ${repo}#${n} credits ${p.login} (account ${p.account}), whom no attempt on the hub in ${repo} matches`);
    }
    out=plus(out,t.people);
   }
  }
  return out;
 }
 // The pull requests a draft's first publication replaced, closed after it opened, as draft.superseded recorded; failed: those
 // not closed, GitHub refusing it or (left) not even tried.
 type NotClosed={number:number,error:string,left?:true};
 function supersession(draft:number){
  const e=eventsOf(db,{type:'draft.superseded',data:like(`%"draft":${draft}%`)}).filter(e=>e.data?.draft===draft).at(-1);
  return e?{closed:(e.data.closed??[]) as number[],failed:(e.data.failed??[]) as NotClosed[]}:null;
 }
 // The credit a consolidation's pull request, opened by task t, inherited: as recorded with its commit (credited, Rayforce
 // dev's), as what it replaced may have moved since, with work that is not in it. Else read from what it replaced.
 const inheritedOf=async(t:Task,inst:number)=>creditedIn(t)??inherited(inst,t.repo,supersededBy(t));
 const creditedIn=(t:Task)=>{
  const kept=eventsOf(db,{subject:String(t.id),type:'task.proposal_prepared'}).at(-1)?.data?.credited;
  return Array.isArray(kept)?kept as {login:string,account:number}[]:null;
 };
 // After a consolidation's pull request opened (whichever try opened it): the pull requests it replaces close, each
 // with a comment linking it, and draft.superseded records it, once. Nothing is written to one it does not cover, as each is read
 // again right before (moved), nor to any when it cannot replace them (replacesNone). The lead is told of each still open. A push
 // between that read and the close is not seen: GitHub closes a pull request whatever its head. saved: what became of pr as it was
 // recorded (savePull), which counts here, not the list: a draft that very pull request ended is not one closed before it (#284).
 // as, stay: whose this is, and what was decided of the draft before pr ended it, which stops them (stayed); none closes then either (#321).
 async function retire(d:Draft,t:Task,pr:Pick<Opened,'url'|'sha'|'from'|'made'>,saved:ReturnType<typeof savePull>,replaced:number[],inst:number,as?:Asker,stay:string|null=null){
  if(supersession(d.id))return;
  const url=pr.url,pins=startedAt(d,t),closed:number[]=[],failed:NotClosed[]=[];
  // Its draft closed while the request was in flight, or since (#261): nothing more is written for it.
  const none=!saved.ended&&draftById(db,d.id)?.state==='closed'?`the draft it was published from is closed (${closedWhy(d)})`:replacesNone(t,{...pr,state:saved.state})??stay;
  // Closed since, or no longer known not to be, as webhooks told; or another revision's merged after all.
  const since=()=>{
   const {state}=pullState(db,d.repo,pr.from,pr.made);
   return state==='closed'?`${url} was closed since, unmerged: it replaces nothing`:state===null?`what became of ${url} is not known: what the hub was told of it contradicts itself`:mergedBeside(d)?.message??staying(d,as);
  };
  const still=()=>{const why=since();if(why)throw Error(why)};
  for(const p of replaced){
   const why=none??await moved(inst,d.repo,p,pins.get(p))??since();
   if(why!==null){failed.push({number:p,error:why,left:true});continue}
   try{
    await call(inst,'POST',`/repos/${d.repo}/issues/${p}/comments`,{body:`Superseded by ${url}, which consolidates this work for ${d.repo}#${d.number}. Closed by Kinetic.`},[201],undefined,still);
    await call(inst,'PATCH',`/repos/${d.repo}/pulls/${p}`,{state:'closed'},[200],undefined,still);
    closed.push(p);
   }catch(e){failed.push({number:p,error:String((e as Error)?.message??e).slice(0,200)})}
  }
  const by=eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.publishing'}).filter(e=>e.data?.draft===d.id&&e.data?.task===t.id).at(-1)?.data?.by??{};
  store.write(emit=>{
   emit('draft.superseded',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,pull_url:url,closed,failed,by},false);
   if(failed.length)tellLead(db,store,emit,d,revisionOf(d,t)??0,leftOpenAbout,leftOpenNotice(url,failed));
  });
 }

 // Report pins retire only those occurrences. Suppress their historical copies through
 // the pinned parent, never a later report or a new note on a subsequent commit.
 function squashFooter(d:Draft,n:number,commits:Record<string,any>[],extra:{login:string,account:number}[],pending?:Replaces){
  const corrections=breakingCorrections(db,d.id),fixes=migrationFixes(corrections);
  const through=migrationRetirements(db,d,commits.map(c=>c.sha),corrections);
  for(const r of pending??[]){
   through.set(pinnedMigrationText(db,d,r),commits.length);
   fixes.set(`${r.revision}:${r.index}`,{digest:r.digest,superseded_by:r.superseded_by});
  }
  const notes=migrationNotes(d,n,fixes);
  let expected=plus(coord.draftContributors(d.id,0,n),extra);
  // Keep all landed repairs, even after reselection. Never re-read a moved
  // source to infer new credit from an earlier coverage approval.
  const sup=supersession(d.id);
  for(const e of eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.credited'})){
   if(e.data?.draft===d.id&&(e.data.selection||sup)&&Array.isArray(e.data.credited))expected=plus(expected,e.data.credited);
  }
  const credits=new Set<string>();
  const history=commits.map((c,i)=>{
   const prior=c.commit?.message;
   if(typeof prior!=='string'||!prior.trim())throw new PatchError('Rayforce dev: missing commit message');
   const declarations=historyDeclarations(prior);
   for(const note of breakingOf(declarations,'history'))if(i>=(through.get(note)??0)&&!notes.includes(note))notes.push(note);
   // A correction changes advice only. Preserve even credits outside the hub's
   // records on the pinned history, including when a later append replaces its footer.
   for(const line of historyCredits(declarations))credits.add(line);
   return prior;
  });
  for(const person of expected)credits.delete(trailer(person));
  return {notes,expected,history,additional:[...credits],retired:through};
 }

 // For Rayforce dev every append replaces the squash footer. Validate the actual
 // history plus the outgoing message against the original scope and all writers.
 function squashAppend(d:Draft,n:number,t:Task,pr:Record<string,any>,commits:Record<string,any>[],extra:{login:string,account:number}[],subject?:string,migration?:string,head=d.pushed_sha,review?:string,pending?:Replaces){
  if(pr.base?.ref!=='dev'||pr.head.sha!==head||typeof pr.title!=='string'||typeof pr.body!=='string')throw new PatchError('Rayforce dev: cannot verify the PR base, head, title or body');
  if(commits.length>=pullCommitsMax)throw new Refused('invalid',`Rayforce dev: appending would exceed the ${pullCommitsMax} commits GitHub lists`);
  const scope=scopeStored(coord.task(d.pull_task!)!),{notes,expected,history,additional}=squashFooter(d,n,commits,extra,pending);
  if(migration&&!notes.includes(migration))notes.push(migration);
  const message=[commitMessage(t,subject??pr.title,expected,notes,references(t,scope).body,review),...additional].join('\n');
  previewSquash(t,scope,pr.title,pr.body,[...history,message],notes,expected,additional);
  return message;
 }

 // draft_credit (#110): the co-authors of the pull requests a published consolidation replaced (draft.superseded)
 // that its pull request's commits do not carry yet, added as one commit on its branch that changes no file: its
 // tree is its parent's, its parent the head Kinetic last wrote (pushed_sha), its message carries only the missing
 // trailers except on Rayforce dev, which repeats the complete squash footer. The title, description, scope and every earlier commit stay as they are;
 // checks run again at the new head, as on any push, before automerge can merge it. Refused as stale, nothing
 // written, when the pull request is closed or merged or its branch or head is not pushed_sha; refused when the
 // credit cannot be verified (inherited). The commit is recorded (draft.credit_prepared) before the branch
 // moves: a retry after a lost answer finds it there and writes no second one. Nothing missing: already.
 async function creditDraft(repo:string,number:number,why:string,by:Record<string,unknown>){
  if(!drafts)throw new Refused('invalid','Drafts are not available');
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  const d0=liveDraft(db,repo,number);
  if(!d0)throw new Refused('not-found',`${repo}#${number} has no draft`);
  const inst=installation(d0.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  return serial(`${d0.repo.toLowerCase()}#${d0.number}`,async()=>{
   const d=draftById(db,d0.id);
   if(!d||d.state!=='published'||!d.pull_url||!d.pull_task||!d.pushed_sha)throw new Refused('invalid',`The draft of ${d0.repo}#${d0.number} has no pull request Kinetic wrote yet`);
   const sup=supersession(d.id);
   // Without draft.superseded: the selection recorded since (draft_credit_sources), reviewed, every head as recorded.
   const sel=sup?null:creditSourcesOf(db,d.id);
   const sources=sel?sel.sources.map(s=>s.number):[...new Set([...sup?.closed??[],...(sup?.failed??[]).map(f=>f.number)])];
   if(!sources.length)throw new Refused('invalid',`${d.pull_url} replaced no pull requests (no draft.superseded): there is no inherited credit to add. `+
    'For a consolidation published without them, record the pull requests it carries and their heads first (draft_credit_sources), then have that coverage reviewed');
   const pullNo=Number(/\/pull\/(\d+)$/.exec(d.pull_url)?.[1]),branch=branchName(d.pull_task),base={repo:d.repo,number:d.number,draft:d.id,pull_url:d.pull_url};
   // Right before each write, as a revision's (pushRevision).
   const alone=()=>{const other=mergedBeside(d);if(other)throw other};
   const again=`Record the selection again at the current heads (draft_credit_sources) and have its coverage reviewed again`;
   if(sel){
    // Credit already added for this selection (also when its answer was lost after it was recorded): nothing to write.
    const done=creditedFor(db,sel);
    if(done)return {...base,already:true,credited:[],sha:done.sha,selection:sel.seq};
    if(latestRevision(db,d.id)?.n!==sel.revision||d.published_rev!==sel.revision||d.pushed_sha!==sel.head)
     throw new Refused('stale',`${d.pull_url} moved since its credit sources were recorded (at ${sel.head.slice(0,12)}, revision ${sel.revision}; it is at ${d.pushed_sha.slice(0,12)}, revision ${d.published_rev}). ${again}. Nothing was written`);
   }
   const read=async()=>{
    const got=await call(inst,'GET',`/repos/${d.repo}/pulls/${pullNo}`,undefined,[200,404]);
    const pr=got.status===200?record(got.body):null;
    if(!pr||pr.state!=='open'||pr.merged===true)throw new Refused('stale',`${d.pull_url} is ${pr?.merged===true?'merged':pr?'closed':'gone'}: Kinetic adds credit only to an open pull request`);
    if(record(pr.head)?.ref!==branch)throw new Refused('stale',`${d.pull_url} is not on ${branch}`);
    const at=await call(inst,'GET',`/repos/${d.repo}/git/ref/heads/${branch}`,undefined,[200,404]);
    const live=record(record(at.body)?.object)?.sha;
    return {pr,live:typeof live==='string'?live:null,head:String(record(pr.head)?.sha??'')};
   };
   const landed=(sha:string,credited:{login:string,account:number}[],already:boolean)=>store.write(emit=>{
    db.update('draft',{id:d.id},{pushed_sha:sha,updated_at:store.now()});
    emit('draft.credited',`${d.repo}#${d.number}`,{...base,sha,parent:d.pushed_sha,sources,credited,why,by,...sel?{selection:sel.seq}:{}},false);
    const t=coord.task(d.pull_task!);
    if(t){
     const room=ensureRoom(emit,store,t);
     emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:`Credit added to ${d.pull_url} as ${sha.slice(0,12)} (no file changed): ${credited.map(p=>profile(p.login)).join(', ')}, writers of ${sources.map(n=>`#${n}`).join(', ')} it ${sel?'carries (recorded with draft_credit_sources: nothing was closed)':'replaced'}. Its checks run again at the new head. Why: ${why}`,mentions:[],...itemOf(room)?{task:t.id}:{}},false);
    }
    return {...base,credited:credited.map(p=>p.login),sha,url:`${d.pull_url}/commits/${sha}`,...already?{already:true}:{}};
   });
   const prepared=eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.credit_prepared'}).filter(e=>e.data?.draft===d.id&&e.data?.parent===d.pushed_sha&&e.data.selection===sel?.seq).at(-1)?.data as {sha:string,credited:{login:string,account:number}[]}|undefined;
   const now=await read();
   // An earlier try whose ref update landed but whose answer was lost: recorded, nothing written.
   if(prepared&&now.live===prepared.sha&&now.head===prepared.sha)return landed(prepared.sha,prepared.credited,true);
   if(sel){
    const approved=db.find<{id:number,role:string,output:string|null}>('task',{credit_selection:sel.seq,draft:d.id,kind:'issue',parent:null,state:'done',stale_at:null,verdict:'approve',draft_rev:sel.revision,id:gt(sel.after_task)},
     {cols:['id','role','output']}).filter(t=>!isWriter(t.role));
    if(!approved.length)throw new Refused('invalid',`The credit sources of ${d.pull_url} (${sel.sources.map(s=>`#${s.number}`).join(', ')}) were recorded after task ${sel.after_task}: `+
     `no review given since approved revision ${sel.revision}. Give a review of their coverage (item_give review) and run draft_credit once it approves. Nothing was written`);
    if(!approved.some(t=>covers(sel,t.output)))throw new Refused('invalid','Give another coverage review (item_give review): one approval must include a line for every recorded source: '+coverageFormat+'. Nothing was written');
   }
   if(now.live!==d.pushed_sha||now.head!==d.pushed_sha)
    throw new Refused('stale',`${d.pull_url} is at ${(now.live??now.head??'nothing').slice(0,12)}${now.live!==now.head?` (its pull request at ${now.head.slice(0,12)})`:''}, not at ${d.pushed_sha.slice(0,12)} Kinetic last wrote: nothing was written`);
   const subject=`Credit the writers of ${sources.map(n=>`#${n}`).join(', ')}, which this ${sel?'carries':'replaces'} (follow-up to #${d.number})`;
   let credit:{login:string,account:number}[],squash:string|undefined;
   try{
    const want=await inherited(inst,d.repo,sources,sel?{open:true,heads:headsOf(sel),since:'its credit sources were recorded'}:{});
    const have=new Set<number>();
    const commits=await draftCommits(inst,d.repo,pullNo,now.pr);
    const ray=rayforceDev(d.repo,d.base)||rayforceDev(d.repo,now.pr.base?.ref);
    for(const c of commits){
     const message=historyMessage(c,ray);
     if(ray){
      for(const line of historyCredits(message)){
       const parsed=trailersOf(line);
       for(const p of parsed.people??[])have.add(p.account);
      }
      continue;
     }
     const t=trailersOf(message);
     if('bad' in t)throw new Provenance(`Commit ${String(c.sha)} of ${d.pull_url} has a co-author trailer Kinetic did not write: ${t.bad}`);
     for(const p of t.people)have.add(p.account);
    }
    credit=want.filter(p=>!have.has(p.account));
    if(credit.length&&ray){
     if(!d.published_rev)throw new PatchError('Rayforce dev: missing published revision');
     squash=squashAppend(d,d.published_rev,coord.task(d.pull_task)!,now.pr,commits,want,subject);
    }
   }catch(e){
    if(e instanceof Moved)throw new Refused('stale',`${e.message}. ${again}. Nothing was written`);
    if(e instanceof Provenance||e instanceof PatchError)throw new Refused('invalid',e.message);throw e;
   }
   // Provenance is tied to immutable commits, but their PRs can move while we
   // prepare the repair. Re-read destination and pins last, including on
   // retries and empty repairs. GitHub has no atomic cross-ref condition.
   const recheck=async()=>{
    const current=await read();
    if(current.live!==d.pushed_sha||current.head!==d.pushed_sha)throw new Refused('stale',`${d.pull_url} moved while the credit was written; nothing was pushed`);
    for(const pin of sel?.sources??[]){
     const got=await call(inst,'GET',`/repos/${d.repo}/pulls/${pin.number}`,undefined,[200,404]);
     const pr=got.status===200?record(got.body):null;
     if(pr?.state!=='open'||pr.merged===true||record(pr.head)?.sha!==pin.head)
      throw new Refused('stale',`${d.repo}#${pin.number} moved or closed since its credit sources were recorded. ${again}. Nothing was pushed`);
    }
   };
   if(!credit.length){
    // Complete even an empty repair. No new head, so do not mark any checks pending.
    if(sel)await recheck();
    if(sel)store.write(emit=>emit('draft.credited',`${d.repo}#${d.number}`,{...base,sha:d.pushed_sha,sources,credited:[],selection:sel.seq,why,by},false));
    return {...base,already:true,credited:[],sha:d.pushed_sha};
   }
   const same=(a:{account:number}[],b:{account:number}[])=>a.map(p=>p.account).join()===b.map(p=>p.account).join();
   let made=prepared&&same(prepared.credited,credit)?prepared.sha:null;
   // A prepared but unpushed commit may predate cumulative footers.
   if(made&&squash&&record((await call(inst,'GET',`/repos/${d.repo}/git/commits/${made}`)).body)?.message!==squash)made=null;
   if(!made){
    const parent=record((await call(inst,'GET',`/repos/${d.repo}/git/commits/${d.pushed_sha}`,undefined,[200])).body);
    const tree=record(parent?.tree)?.sha;
    if(typeof tree!=='string')throw Error('Invalid commit response');
    const message=squash??[subject,'',
     `Kinetic adds the co-authors of the pull requests this consolidation ${sel?'carries':'replaced'}, task ${d.pull_task}. No file changes.`,'',...credit.map(trailer)].join('\n');
    const sha=record((await post(inst,`/repos/${d.repo}/git/commits`,{message,tree,parents:[d.pushed_sha]},alone)).body)?.sha;
    if(typeof sha!=='string'||!/^[0-9a-f]{40}$/.test(sha))throw Error('Invalid commit response');
    made=sha;
    store.write(emit=>emit('draft.credit_prepared',`${d.repo}#${d.number}`,{...base,sha,parent:d.pushed_sha,credited:credit,...sel?{selection:sel.seq}:{}},false));
   }
   await recheck();
   const moved=await call(inst,'PATCH',`/repos/${d.repo}/git/refs/heads/${branch}`,{sha:made,force:false},[200,201,409,422],undefined,alone);
   if(moved.status===200||moved.status===201||(await read()).live===made)return landed(made,credit,false);
   throw new Refused('stale',`Branch ${branch} of ${d.pull_url} moved while the credit was written; Kinetic does not overwrite work pushed since`);
  });
 }
 // draft_breaking replaces (#138): before a draft's first publication, the lead or an operator corrects BREAKING CHANGE:
 // lines of its writers' reports, each pinned by revision, index and digest (draft_status lists them; a refused publication
 // names the invalid one), as of the latest revision. text replaces them with one line, validated as strictly as a
 // writer's; without it each is retired in favour of another line (superseded_by, pinned the same way) that stays. Only
 // metadata: the reports, the revisions, their reviews, credit and scope stay as they are, nothing goes to GitHub, and
 // every publication of the draft reads its notes through the corrections (migrationNotes). One write, all checks in it:
 // refused as stale, nothing recorded, for another revision than the latest, a published draft, or a publishing task
 // whose proposal commit is prepared (its squash message is fixed then); refused for a line that is not there, a digest
 // that differs, or a correction that leaves a retired line without a successor. The same correction again: already.
 type Replaces={revision:number,index:number,digest:string,superseded_by?:{revision:number,index:number,digest:string}}[];
 // board (#146): an operator's correction from the board, which retires report lines in favour of one valid line of the
 // latest revision that no correction names, chosen there (never typed). preview: checks it as it would be recorded and
 // returns the migration notes before (or the refusal) and after it, with the fingerprint of the draft as read; nothing
 // is recorded. fingerprint: recorded only while the draft still has that fingerprint (no new revision, correction or
 // prepared commit since), else refused as stale. The board's own audit (via board) goes in the same write, and its
 // room note asks the lead for the explicit retry the publication waits for.
 type BoardCorrection={preview?:boolean,fingerprint?:string};
 function correctBreaking(repo:string,number:number,revision:number,replaces:Replaces,text:string|undefined,why:string,by:Record<string,unknown>,board?:BoardCorrection){
  const line=text===undefined?undefined:text.replace(/^\s*BREAKING[ -]CHANGE\s*:\s*/i,'').replace(/\s+/g,' ').trim();
  if(line!==undefined){
   if(!line||line.length>500)throw new Refused('invalid','text is 1 to 500 characters: what changes for users and how to migrate');
   try{breakingOf(breakingTrailer(line),true)}catch(e){if(e instanceof PatchError)throw new Refused('invalid',`text: ${e.message}`);throw e}
  }
  const key=(r:{revision:number,index:number})=>`${r.revision}:${r.index}`;
  if(!replaces.length||new Set(replaces.map(key)).size!==replaces.length)throw new Refused('invalid','replaces names each report line once');
  if(line!==undefined&&replaces.some(r=>r.superseded_by))throw new Refused('invalid','Give text (the line that replaces them) or superseded_by on each line (the line that stays instead), not both');
  if(line===undefined&&!replaces.every(r=>r.superseded_by))throw new Refused('invalid','Without text, each replaced line names its successor (superseded_by): a migration is never dropped without one');
  return store.write(emit=>{
   const d=liveDraft(db,repo,number);
   if(!d)throw new Refused('not-found',`${repo}#${number} has no draft`);
   if(d.state!=='open')throw new Refused('stale',`The draft of ${d.repo}#${d.number} is published as ${d.pull_url}: the migration notes of its commits are not rewritten. Nothing was recorded; draft_breaking without replaces adds a line`);
   const last=latestRevision(db,d.id)!;
   if(revision!==last.n)throw new Refused('stale',`The draft of ${d.repo}#${d.number} is at revision ${last.n}, not ${revision}: read draft_status and correct its lines as of revision ${last.n}. Nothing was recorded`);
   const t=coord.task(last.task);
   if(t?.pull_url)throw new Refused('stale',`Revision ${last.n} is published as ${t.pull_url}: nothing was recorded`);
   if(t&&eventsOf(db,{subject:String(t.id),type:'task.proposal_prepared'}).some(e=>e.data?.attempt===last.attempt))
    throw new Refused('stale',`The publication of revision ${last.n} (task ${t.id}) already prepared its commit, whose squash message is fixed: a correction would not reach it. Nothing was recorded; give a writer round for a new revision to change its notes`);
   const lineAt=(r:number,i:number)=>{
    const rev=r>=1&&r<=last.n?revisionAt(db,d.id,r):null,output=rev&&outputOf(db,rev);
    return output?migrationLines(output).find(l=>l.index===i)??null:null;
   };
   const want=(r:Replaces[number]):MigrationFix=>({digest:r.digest,...line!==undefined?{text:line}:{},...r.superseded_by?{superseded_by:r.superseded_by}:{}});
   const same=(a:MigrationFix|undefined,b:MigrationFix)=>!!a&&a.digest===b.digest&&a.text===b.text&&JSON.stringify(a.superseded_by??null)===JSON.stringify(b.superseded_by??null);
   const pin=(r:{revision:number,index:number,digest:string},what:string)=>{
    const l=lineAt(r.revision,r.index);
    if(!l)throw new Refused('invalid',`${what}: revision ${r.revision} of the draft has no migration line ${r.index} (draft_status lists each revision's lines). Nothing was recorded`);
    if(l.digest!==r.digest)throw new Refused('invalid',`${what}: revision ${r.revision}'s migration line ${r.index} has digest ${l.digest}, not ${r.digest}. Nothing was recorded`);
    return l;
   };
   for(const r of replaces)pin(r,'replaces');
   const corrections=breakingCorrections(db,d.id),fixes=migrationFixes(corrections);
   if(board){
    // One successor, a valid line of the latest revision that stays as written, retiring no line of its own.
    const s=replaces[0]!.superseded_by;
    if(line!==undefined||!s||replaces.some(r=>JSON.stringify(r.superseded_by)!==JSON.stringify(s)))throw new Refused('invalid','The board retires lines in favour of one line that stays. Nothing was recorded');
    if(s.revision!==last.n)throw new Refused('invalid',`The line that stays is one of revision ${last.n}, the latest, not of revision ${s.revision}. Nothing was recorded`);
    const l=pin(s,'the line that stays');
    if(fixes.has(key(s)))throw new Refused('invalid',`Revision ${s.revision}'s migration line ${s.index} is retired or replaced by a correction: it cannot stay. Nothing was recorded`);
    if(l.text===null)throw new Refused('invalid',`Revision ${s.revision}'s migration line ${s.index} is invalid (${l.length} characters): it cannot stay. Nothing was recorded`);
    if(replaces.some(r=>key(r)===key(s)))throw new Refused('invalid','The line that stays cannot be retired too. Nothing was recorded');
   }
   const base={repo:d.repo,number:d.number,draft:d.id,revision:last.n};
   // An older correction a proposal of this revision contradicts (#343) is confirmed by recording it again as of this revision.
   const contested=new Set(proposalsOf(db,d.id,last.n).all.flatMap(p=>p.state==='invalid'&&p.pin?[key(p.pin)]:[]));
   const already=replaces.every(r=>same(fixes.get(key(r)),want(r))&&!contested.has(key(r)));
   const after=new Map(fixes);
   for(const r of replaces)after.set(key(r),want(r));
   // Every retired line keeps a successor that stays: its own valid text, or a replacement.
   for(const [k,f] of after){
    if(!f.superseded_by)continue;
    const s=f.superseded_by,l=pin(s,`superseded_by of revision ${k.replace(':','\'s migration line ')}`),sf=after.get(key(s));
    if(!(sf?sf.digest===l.digest&&!!sf.text:l.text!==null))
     throw new Refused('invalid',`Revision ${k.replace(':','\'s migration line ')} would have no successor: revision ${s.revision}'s line ${s.index} ${sf?'is retired too':'is invalid'}. Nothing was recorded`);
   }
   // The draft as read, for the board's confirmation: its revision (and its task) and its corrections, with the selection.
   const fingerprint=board&&createHash('sha256').update(JSON.stringify({draft:d.id,revision:last.n,task:last.task,corrections:corrections.map(c=>c.seq),
    replaces:replaces.map(r=>[r.revision,r.index,r.digest,r.superseded_by?[r.superseded_by.revision,r.superseded_by.index,r.superseded_by.digest]:null])})).digest('hex');
   if(board?.preview){
    const notes=(f:ReadonlyMap<string,MigrationFix>)=>{
     try{return {notes:migrationNotes(d,last.n,f)}}
     catch(e){if(e instanceof PatchError)return {refused:e.message};throw e}
    };
    return {...base,replaces,fingerprint,before:notes(fixes),after:already?notes(fixes):notes(after),...already?{already:true}:{}};
   }
   if(already)return {...base,replaces,...line!==undefined?{text:line}:{},already:true};
   if(board&&board.fingerprint!==fingerprint)
    throw new Refused('stale',`The draft of ${d.repo}#${d.number} changed since the preview (a new revision, another correction or a prepared publication): preview it again. Nothing was recorded`);
   const replaced=replaces.map(r=>({revision:r.revision,index:r.index,digest:r.digest,...r.superseded_by?{superseded_by:{revision:r.superseded_by.revision,index:r.superseded_by.index,digest:r.superseded_by.digest}}:{}}));
   emit('draft.breaking_corrected',`${d.repo}#${d.number}`,{...base,replaces:replaced,...line!==undefined?{text:line}:{},why,by},false);
   const room=itemRoom(d.repo,d.number);
   createRoom(emit,store,room,false);
   const who=String(by.login??by.token??'someone');
   // The note names lines by their pins and lengths: the reports' text stays private.
   const said=replaced.map(r=>`revision ${r.revision}'s line ${r.index} (sha256 ${r.digest.slice(0,12)}, ${lineAt(r.revision,r.index)!.length} characters)`+
    (r.superseded_by?` retired in favour of revision ${r.superseded_by.revision}'s line ${r.superseded_by.index}`:''));
   if(board)emit('action.draft_breaking',`${d.repo}#${d.number}`,{...base,why,replaces:replaced,corrected:true,via:'board',by},false);
   // From the board, the lead hears it (for: routed to the lead, as every hub note meant for it; rooms.ts): the publication
   // is the lead's, and a refused one waits for its explicit retry. draft_breaking's own note stays as it was.
   const refused=board?refusedPublication(db,d,last):null;
   emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:board?['lead']:[],...board?{for:LEAD_WIRE}:{},text:
    `${board?'@lead ':''}Migration notes corrected before the first publication by ${who}${board?' on the board':''}, as of revision ${last.n}: ${said.join('; ')}`+
    `${line!==undefined?`, replaced with one line of ${line.length} characters`:''}. The reports, revisions, reviews, credit and scope stay as they are; nothing was written to GitHub and no round was used. `+
    `The draft's publications put the corrected notes in the squash footer. Why: ${why}`+
    (board?` The draft is not published: ${refused?`its refused publication (task ${refused.task}) stands and `:''}publication needs an explicit retry (draft_publish); the correction publishes nothing by itself.`:'')},false);
   return {...base,replaces:replaced,...line!==undefined?{text:line}:{},corrected:true};
  });
 }
 // The board's view of a draft's report migration lines (#146), for a signed-in operator (bus-server.ts): each revision's
 // lines with their pins, validity and text (null when invalid), what a correction did to each, the corrections, and where
 // its publication stands: published, or not, with the refusal its first publication of the current revision waits on.
 function migrationView(repo:string,number:number){
  const d=liveDraft(db,repo,number);
  if(!d)throw new Refused('not-found',`${repo}#${number} has no draft`);
  const last=latestRevision(db,d.id)!,corrections=breakingCorrections(db,d.id),fixes=migrationFixes(corrections);
  const revisions=db.find<Revision>('draft_revision',{draft:d.id},{order:'n'}).map(r=>({n:r.n,task:String(r.task),
   lines:migrationLines(outputOf(db,r)).map(l=>{
    const fix=fixes.get(`${r.n}:${l.index}`),hit=fix?.digest===l.digest?fix:undefined;
    return {index:l.index,digest:l.digest,length:l.length,valid:l.text!==null,text:l.text,
     ...hit?{corrected:hit.text?'replaced' as const:'superseded' as const,...hit.superseded_by?{superseded_by:hit.superseded_by}:{}}:{}};
   })}));
  const t=d.pull_task!==null?coord.task(d.pull_task):null,refused=refusedPublication(db,d,last);
  const prepared=!!t&&!t.pull_url&&eventsOf(db,{subject:String(t.id),type:'task.proposal_prepared'}).some(e=>e.data?.attempt===proposal(t).attempts);
  return {repo:d.repo,number:d.number,draft:d.id,state:d.state,revision:last.n,revisions,
   corrections:corrections.map(c=>({revision:c.revision,replaces:c.replaces,...c.text?{text:c.text}:{},why:c.why,by:c.by,at:c.seq})),
   publication:{published:d.state==='published',pull_url:d.pull_url,
    refused:refused?{task:String(refused.task),revision:last.n,error:refused.error}:null,
    // Not published: only an explicit draft_publish publishes it (the lead's, or the hub's own when it publishes by itself).
    retry:d.state==='open'&&!!refused,prepared,
    corrected_since_refusal:!!refused&&corrections.some(c=>c.seq>(eventsOf(db,{subject:String(refused.task),type:oneOf(['task.patch_rejected','task.publish_skipped'])}).at(-1)?.seq??0))}};
 }
 type Retire={revision:number,retire:{revision:number,index:number,digest:string}[],successor:{index:number,digest:string}};
 const retiring=(r:Retire):Replaces=>r.retire.map(x=>({revision:x.revision,index:x.index,digest:x.digest,superseded_by:{revision:r.revision,index:r.successor.index,digest:r.successor.digest}}));
 const previewRetire=(repo:string,number:number,r:Retire)=>correctBreaking(repo,number,r.revision,retiring(r),undefined,'',{},{preview:true});
 const retireLines=(repo:string,number:number,r:Retire,fingerprint:string,why:string,by:Record<string,unknown>)=>
  correctBreaking(repo,number,r.revision,retiring(r),undefined,why,by,{fingerprint});
 // A metadata-only successor (#166): one commit someone else pushed on a published draft's branch, directly on the head
 // Kinetic last wrote (pushed_sha), with the very same tree (it changes no file), whose metadata stays inside the draft:
 // its closing directives name only the draft's own issue, and only when the draft closes it; its Co-authored-by lines
 // credit only the draft's expected writers; its BREAKING CHANGE lines are already the draft's migration notes. An
 // operator previews it on the board and acknowledges it for the latest revision; nothing is written to GitHub then.
 // The lead's next draft_publish of that revision checks it all again and pushes the revision on top of it, as a fast
 // forward: the commit stays in the branch's history, never rewritten, and pushed_sha only ever becomes the revision's
 // own commit. Anything else (a changed tree, a merge, more commits, a closed or merged pull request, another head
 // ref, a ref or head that moved, a write of Kinetic's own in flight) is refused, and nothing is recorded.
 // Any mention of a breaking change, in any form (a trailer, a list item, a heading, inside a sentence).
 const breakingWord=/BREAKING[ -]CHANGE/i;
 // A footer line that is a trailer of its own (Token: value, or GitHub's Token #value), not a continuation of the one above.
 const trailerLine=/^(?:BREAKING[ -]CHANGE|[A-Za-z][\w-]*): \S|^[A-Za-z][\w-]* #\S/;
 // What in a commit message goes beyond the draft, or null when nothing does.
 async function successorMetadata(d:Draft,n:number,message:string,inst:number):Promise<string|null>{
  const scope=scopeStored(coord.task(d.pull_task!)!);
  for(const m of message.matchAll(closingDirective)){
   for(const r of m[1]!.matchAll(new RegExp(closingRef,'gi'))){
    const ref=r[0],local=/^(?:([\w.-]+\/[\w.-]+))?#(\d+)$/.exec(ref)??/^()gh-(\d+)$/i.exec(ref),url=/^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?[.,;:]?$/i.exec(ref);
    const at=local??url,repo=at?.[1]||d.repo;
    const own=!!at&&repo.toLowerCase()===d.repo.toLowerCase()&&Number(at[2])===d.number;
    if(!own||scope.partial)return `a closing directive outside the draft's scope (${m[0].trim().slice(0,80)})${own?`: the draft is partial work on #${d.number} and closes nothing`:''}`;
   }
  }
  let expected=plus(coord.draftContributors(d.id,0,n),await inheritedOf(coord.task(d.pull_task!)!,inst));
  for(const e of eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.credited'}))if(e.data?.draft===d.id&&Array.isArray(e.data.credited))expected=plus(expected,e.data.credited);
  const credit=trailersOf(message);
  if('bad' in credit)return `a Co-authored-by line Kinetic does not read: ${credit.bad}`;
  for(const p of credit.people)if(!expected.some(x=>x.account===p.account&&x.login.toLowerCase()===p.login.toLowerCase()))
   return `a Co-authored-by line outside the draft's expected credit (${p.login}, account ${p.account})`;
  // Release notes read a breaking change from a ! after the subject's type and from BREAKING CHANGE text anywhere: each
  // must say only what the draft's migration notes already say, as a trailer of its own line (BREAKING CHANGE: <note>),
  // with no line continuing it.
  const lines=message.split('\n');
  let notes:string[]|null=null;
  const known=()=>notes??=migrationNotes(d,n);
  try{
   if(/^[\w-]+(?:\([^()]*\))?!:/.test(lines[0]!.trim())&&!known().length)return 'a breaking-change marker (!) in its subject, and the draft has no migration notes';
   for(let i=0;i<lines.length;i++){
    const l=lines[i]!;
    if(!breakingWord.test(l))continue;
    const m=/^BREAKING[ -]CHANGE: (\S.*?)\s*$/.exec(l);
    if(!m||!known().includes(m[1]!))return `a BREAKING CHANGE line that is not in the draft's migration notes (line ${i+1}, ${l.trim().length} characters)`;
    const next=lines[i+1]?.trim();
    if(next&&!trailerLine.test(next))return `a line continuing BREAKING CHANGE text (line ${i+2}), which is not in the draft's migration notes`;
   }
  }catch(e){if(e instanceof PatchError)return `breaking-change text, and the draft's migration notes cannot be read: ${e.message}`;throw e}
  return null;
 }
 // A write of Kinetic's own on the draft's branch not settled yet (a push whose answer may have been lost, a draft_credit or
 // draft_breaking commit prepared and not recorded as pushed): what it is, or null. While one is, nothing is acknowledged:
 // whether it landed decides what the branch is, and with someone's commit on the branch neither draft_publish nor the
 // tool that prepared it can settle it (both refuse a head that is not pushed_sha). It is not settled here either: a
 // person decides (the lead, then the maintainers).
 function inFlight(d:Draft,prepared=false):string|null{
  const how=(tool:string)=>`If it landed, ${tool} run again records it. If someone's commit is on the branch instead, ${tool} refuses too (someone pushed meanwhile) `+
   `and a person decides: moving the branch back to ${String(d.pushed_sha).slice(0,12)} drops that commit. Nothing is acknowledged until then`;
  if(d.pending_sha&&!prepared)return `Kinetic's push of revision ${d.pending_rev} (${d.pending_sha.slice(0,12)}) to ${d.pull_url} is pending: its answer may have been lost. ${how('draft_publish')}`;
  for(const [type,done] of [['draft.credit_prepared','draft.credited'],['draft.breaking_prepared','draft.breaking'],['draft.footer_prepared','draft.footer']] as const){
   const p=eventsOf(db,{subject:`${d.repo}#${d.number}`,type}).filter(e=>e.data?.draft===d.id&&e.data?.parent===d.pushed_sha).at(-1)?.data;
   const tool=type==='draft.credit_prepared'?'draft_credit':type==='draft.footer_prepared'?'draft_footer':'draft_breaking';
   if(p&&!eventsOf(db,{subject:`${d.repo}#${d.number}`,type:done}).some(e=>e.data?.draft===d.id&&e.data?.sha===p.sha))
    return `Kinetic prepared commit ${String(p.sha).slice(0,12)} (${tool}) on ${String(d.pushed_sha).slice(0,12)} and its push is not recorded. ${how(tool)}`;
  }
  return null;
 }
 type Successor={repo:string,number:number,draft:number,revision:number,task:number,pull_url:string,pull:number,branch:string,parent:string,child:string,tree:string,
  message:{subject:string,length:number,closes:boolean,credit:number,breaking:number,text:string},author:Signature|null,committer:Signature|null,commit_url:string,fingerprint:string};
 // Who wrote and who committed a commit, as git records them (GitHub's git commit API): for the operator's preview only.
 type Signature={name:string,email:string,date:string};
 const signature=(v:unknown):Signature|null=>{
  const r=record(v);
  if(!r)return null;
  // Very long values are cut, visibly.
  const s=(x:unknown)=>typeof x!=='string'?'':x.length>300?`${x.slice(0,300)}…`:x;
  return {name:s(r.name),email:s(r.email),date:s(r.date)};
 };
 // The draft's branch as it is on GitHub, checked as above: the successor, or Refused with what is wrong. at: whether
 // the board asks (a write of Kinetic's own in flight refuses too) or draft_publish (its own pending commit is its retry's).
 async function successorOf(d:Draft,inst:number,at:'board'|'publish'):Promise<Successor>{
  const last=latestRevision(db,d.id)!,no=(why:string):never=>{throw new Refused('invalid',`${why}. ${at==='board'?'Nothing was recorded':'Nothing was pushed'}`)};
  if(d.state!=='published'||!d.pull_url||!d.pull_task||!d.pushed_sha)no(`The draft of ${d.repo}#${d.number} has no pull request Kinetic wrote yet`);
  if((d.published_rev??0)>=last.n)no(`Revision ${last.n}, the latest, is on ${d.pull_url} already: there is nothing to publish on top of another commit`);
  // draft_publish settles its own pending push itself (pushRevision); a prepared draft_credit or draft_breaking commit not.
  const busy=inFlight(d,at==='publish');
  if(busy)no(busy);
  const pull=Number(/\/pull\/(\d+)$/.exec(d.pull_url!)?.[1]),branch=branchName(d.pull_task!);
  try{
   const got=await call(inst,'GET',`/repos/${d.repo}/pulls/${pull}`,undefined,[200,404]);
   const pr=got.status===200?record(got.body):null;
   if(!pr||pr.state!=='open'||pr.merged===true)no(`${d.pull_url} is ${pr?.merged===true?'merged':pr?'closed':'gone'}`);
   if(record(pr!.head)?.ref!==branch)no(`${d.pull_url} is not on ${branch}, the branch Kinetic wrote`);
   const ref=await call(inst,'GET',`/repos/${d.repo}/git/ref/heads/${branch}`,undefined,[200,404]);
   const child=record(record(ref.body)?.object)?.sha;
   if(typeof child!=='string')no(`Branch ${branch} of ${d.pull_url} is gone`);
   if(record(pr!.head)?.sha!==child)no(`${d.pull_url}'s head (${String(record(pr!.head)?.sha??'none').slice(0,12)}) is not its branch's (${child.slice(0,12)}): GitHub has not caught up, try again`);
   if(child===d.pushed_sha)no(`Branch ${branch} of ${d.pull_url} is at ${child.slice(0,12)}, where Kinetic last wrote: there is no other commit to acknowledge`);
   const c=record((await call(inst,'GET',`/repos/${d.repo}/git/commits/${child}`,undefined,[200,404])).body);
   const parents:string[]=Array.isArray(c?.parents)?c!.parents.map((p:any)=>String(p?.sha)):[];
   if(!c||typeof c.message!=='string')no(`Commit ${child.slice(0,12)} cannot be read`);
   if(parents.length!==1)no(`Commit ${child.slice(0,12)} on ${branch} is a merge (${parents.length} parents), not one commit on ${d.pushed_sha!.slice(0,12)} Kinetic last wrote`);
   if(parents[0]!==d.pushed_sha){
    const cmp=await call(inst,'GET',`/repos/${d.repo}/compare/${d.pushed_sha}...${child}`,undefined,[200,404]);
    no(cmp.status===200&&record(cmp.body)?.status==='ahead'?`Branch ${branch} of ${d.pull_url} has more than one commit on ${d.pushed_sha!.slice(0,12)} Kinetic last wrote: only one can be acknowledged`
     :`Branch ${branch} of ${d.pull_url} is at ${child.slice(0,12)}, which is not on ${d.pushed_sha!.slice(0,12)} Kinetic last wrote`);
   }
   const p=record((await call(inst,'GET',`/repos/${d.repo}/git/commits/${d.pushed_sha}`,undefined,[200,404])).body);
   const tree=record(c!.tree)?.sha;
   if(typeof tree!=='string'||tree!==record(p?.tree)?.sha)no(`Commit ${child.slice(0,12)} changes files (its tree ${String(tree).slice(0,12)} is not ${String(record(p?.tree)?.sha??'?').slice(0,12)} of ${d.pushed_sha!.slice(0,12)}): only a commit that changes no file can be acknowledged`);
   const message=String(c!.message),wrong=await successorMetadata(d,last.n,message,inst);
   if(wrong)no(`Commit ${child.slice(0,12)} has ${wrong}`);
   // On Rayforce dev the revision's commit repeats the whole squash footer, checked against the pull request's history
   // with this commit in it, as pushRevision does: what would not publish is not acknowledged either.
   if(rayforceDev(d.repo,d.base)||rayforceDev(d.repo,record(pr!.base)?.ref)){
    try{
     if(!coord.draftContributors(d.id,d.published_rev??0,last.n).length)throw new PatchError('Rayforce dev: missing revision writer credit');
     squashAppend(d,last.n,coord.task(last.task)!,pr!,await draftCommits(inst,d.repo,pull,pr!),await inheritedOf(coord.task(d.pull_task!)!,inst),undefined,undefined,child);
    }catch(e){
     if(e instanceof PatchError)no(`Revision ${last.n} would not publish on top of commit ${child.slice(0,12)}: ${e.message}`);
     throw e;
    }
   }
   const base={repo:d.repo,number:d.number,draft:d.id,revision:last.n,task:last.task,pull_url:d.pull_url!,pull,branch,parent:d.pushed_sha!,child,tree:tree as string};
   // The whole message (untrusted text: the board shows it inert), its author and committer and a link to the pinned
   // commit are for the operator's preview: never recorded, audited or said in a room (#172).
   return {...base,message:{subject:message.split('\n')[0]!.slice(0,200),length:message.length,closes:new RegExp(closingDirective.source,'i').test(message),
    credit:trailersOf(message).people?.length??0,breaking:message.split('\n').filter(l=>breakingWord.test(l)).length,text:message},
    author:signature(c!.author),committer:signature(c!.committer),commit_url:`https://github.com/${d.repo}/commit/${child}`,
    fingerprint:createHash('sha256').update(JSON.stringify(['successor',base.draft,base.revision,base.task,base.pull_url,base.branch,base.parent,base.child,base.tree])).digest('hex')};
  }catch(e){
   if(e instanceof Provenance||e instanceof GitHubError)no(`GitHub could not tell: ${e.message}`);
   throw e;
  }
 }
 // The acknowledgment of the latest revision, its task and the draft's pushed_sha, for the commit child: the event's data, or null.
 function acknowledged(d:Draft,n:number,task:number,child:string){
  return eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.successor_acknowledged'}).filter(e=>e.data?.draft===d.id&&e.data?.revision===n&&e.data?.task===task
   &&e.data?.parent===d.pushed_sha&&e.data?.child===child).at(-1)?.data??null;
 }
 // The board's preview (an operator's, bus-server.ts): the successor as GitHub has it now, or the refusal; nothing is recorded.
 async function successorPreview(repo:string,number:number){
  const d=liveDraft(db,repo,number);
  if(!d)throw new Refused('not-found',`${repo}#${number} has no draft`);
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  const inst=installation(d.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  const s=await successorOf(d,inst,'board');
  return {...s,...acknowledged(d,s.revision,s.task,s.child)?{already:true}:{}};
 }
 // The board's confirmation: the preview's pins (revision, parent, child) and fingerprint, checked again on GitHub and
 // in the store, then recorded in one write with its audit and a note to the lead; the same again answers already.
 // Publishes nothing, writes nothing to GitHub, moves no pushed_sha.
 async function acknowledgeSuccessor(repo:string,number:number,pins:{revision:number,parent:string,child:string,fingerprint:string},why:string,by:Record<string,unknown>){
  const d0=liveDraft(db,repo,number);
  if(!d0)throw new Refused('not-found',`${repo}#${number} has no draft`);
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  const inst=installation(d0.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  const stale=(what:string)=>new Refused('stale',`${what} since the preview: preview it again. Nothing was recorded`);
  // In the draft's serial queue, as draft_publish, draft_credit and draft_breaking: none of them writes meanwhile.
  return serial(`${d0.repo.toLowerCase()}#${d0.number}`,async()=>{
   const d=liveDraft(db,repo,number);
   if(!d||d.id!==d0.id)throw stale(`The draft of ${repo}#${number} changed`);
   const last=latestRevision(db,d.id)!;
   if(last.n!==pins.revision)throw stale(`The draft of ${d.repo}#${d.number} is at revision ${last.n}, not ${pins.revision},`);
   if(d.pushed_sha!==pins.parent)throw stale(`Kinetic last wrote ${String(d.pushed_sha).slice(0,12)} on the draft's branch, not ${pins.parent.slice(0,12)},`);
   const s=await successorOf(d,inst,'board');
   if(s.child!==pins.child)throw stale(`Branch ${s.branch} of ${s.pull_url} is at ${s.child.slice(0,12)}, not ${pins.child.slice(0,12)}: it moved`);
   if(s.fingerprint!==pins.fingerprint)throw stale(`The draft of ${d.repo}#${d.number} or its pull request changed`);
   return store.write(emit=>{
    // Revised, published, pushed or written meanwhile (the reads above wait on GitHub): nothing is recorded.
    const now=draftById(db,d.id),at=latestRevision(db,d.id);
    if(!now||now.id!==s.draft||now.state!=='published'||now.pushed_sha!==s.parent||now.published_rev!==d.published_rev||at?.n!==s.revision||at.task!==s.task)
     throw stale(`The draft of ${repo}#${number} changed`);
    const busy=inFlight(now);
    if(busy)throw new Refused('invalid',`${busy}. Nothing was recorded`);
    const base={repo:s.repo,number:s.number,draft:s.draft,revision:s.revision,task:s.task,pull_url:s.pull_url,branch:s.branch,parent:s.parent,child:s.child,tree:s.tree};
    if(acknowledged(now,s.revision,s.task,s.child))return {...base,already:true};
    const who=String(by.login??(by.scope==='operator'?undefined:by.token)??'an operator'),via=typeof by.login==='string'?'board':'mcp';
    emit('draft.successor_acknowledged',`${d.repo}#${d.number}`,{...base,fingerprint:s.fingerprint,why,by},false);
    emit('action.draft_successor',`${d.repo}#${d.number}`,{...base,why,acknowledged:true,via,by},false);
    const room=itemRoom(d.repo,d.number);
    createRoom(emit,store,room,false);
    emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,text:
     `@lead ${who} acknowledged${via==='board'?' on the board':''} commit ${s.child.slice(0,12)} on ${s.branch} of ${s.pull_url}: one commit on ${s.parent.slice(0,12)} Kinetic last wrote, `+
     `with the same tree (${s.tree.slice(0,12)}), whose metadata stays inside the draft. Revision ${s.revision} may now go on top of it as a fast forward, the commit kept in the branch's history. `+
     `Nothing was written to GitHub and nothing is published, and the hub does not publish on top of it by itself (autopublish leaves it to you): publish it with your own draft_publish, which checks the branch, the commit and every gate again; reviews and checks count at the revision's own head. Why: ${why}`},false);
    return {...base,acknowledged:true};
   });
  });
 }
 // A published correction cannot change a prior decision, with one exception (#457): a survivor of earlier retirements is retired
 // itself together with every line retired in its favour, all named here, all to one line that stays. So no line is left without
 // a successor, none comes back, and what stays was never retired.
 function validateRetirement(d:Draft,revision:number,replaces:Replaces,fixes:ReadonlyMap<string,MigrationFix>){
  const key=(r:Replaces[number])=>`${r.revision}:${r.index}`;
  const survivor=replaces[0]?.superseded_by,old=new Set(replaces.map(key));
  if(!survivor||old.size!==replaces.length||old.has(key(survivor))||replaces.some(r=>JSON.stringify(r.superseded_by)!==JSON.stringify(survivor)))
   throw new Refused('invalid','Name distinct lines and one shared survivor with superseded_by');
  for(const r of [...replaces,survivor]){
   const rev=r.revision<=revision&&revisionAt(db,d.id,r.revision);
   const l=rev&&migrationLines(outputOf(db,rev))[r.index-1];
   const was=fixes.get(key(r)),redirect=r!==survivor&&!!was?.superseded_by&&old.has(key(was.superseded_by));
   if(!l||!l.text||l.digest!==r.digest||was&&!redirect)throw new Refused('invalid','Migration pin is invalid, retired or replaced');
  }
  if(!replaces.some(r=>!fixes.has(key(r))))throw new Refused('invalid','Migration pin is invalid, retired or replaced');
  const lost=[...fixes].filter(([k,f])=>f.superseded_by&&old.has(key(f.superseded_by))&&!old.has(k)).map(([k])=>k);
  if(lost.length)throw new Refused('invalid',`A retired line would have no successor: name ${lost.join(', ')} (revision:index) in replaces too, with the same superseded_by`);
 }

 // Published migration corrections and footer repairs share the same branch and reviewed-tree pins.
 function metadataReader(inst:number,d:Draft,pullNo:number,branch:string,correction:boolean){
  const readRef=async()=>{
   const at=await call(inst,'GET',`/repos/${d.repo}/git/ref/heads/${branch}`,undefined,[200,404]);
   const live=record(record(at.body)?.object)?.sha;
   return typeof live==='string'?live:null;
  };
  const read=async()=>{
   // Read PR state last for a correction. Only the ref has an atomic precondition.
   const ref=correction?await readRef():null;
   const got=await call(inst,'GET',`/repos/${d.repo}/pulls/${pullNo}`,undefined,[200,404]);
   const pr=got.status===200?record(got.body):null;
   if(!pr||pr.state!=='open'||pr.merged===true)throw new Refused('stale',`${d.pull_url} is ${pr?.merged===true?'merged':pr?'closed':'gone'}: Kinetic updates only an open pull request`);
   if(record(pr.head)?.ref!==branch)throw new Refused('stale',`${d.pull_url} is not on ${branch}`);
   if(correction&&(!rayforceDev(d.repo,d.base)||pr.base?.ref!=='dev'||pr.head.repo?.full_name?.toLowerCase()!==d.repo.toLowerCase()))
    throw new Refused('stale','Published corrections require the Rayforce dev draft branch');
   return {pr,live:correction?ref:await readRef(),head:String(record(pr.head)?.sha??'')};
  };
  return read;
 }
 // GitHub moves a pull request's head a moment after its branch: with the branch at the commit just written and
 // the pull request still at its parent, the same is asked again, a few times. Anything else is an answer.
 async function readWritten(read:ReturnType<typeof metadataReader>,made:string,parent:string){
  let now=await read();
  for(let n=0;n<5&&now.live===made&&now.head===parent;n++){await Bun.sleep(options.headMs??1000);now=await read()}
  return now;
 }
 async function checkReviewedTree(inst:number,d:Draft,head:string,tree:string){
  const rev=latestRevision(db,d.id)!;
  if((await commitAt(inst,d.repo,head)).tree!==tree||rev.compacted||
   !await matchesTree(rev.patch,reader(inst,d.repo),(await commitAt(inst,d.repo,rev.base_ref??d.base_ref)).tree,tree))
   throw new Refused('stale','Head tree does not match the pinned reviewed revision');
 }
 // A REST fast-forward can silently undo a concurrent rewind. Require the exact old object.
 function movePinned(inst:number,repositoryId:unknown,branch:string,parent:string,sha:string,before:()=>void,sending?:()=>void){
  if(typeof repositoryId!=='string'||!repositoryId)throw new Refused('invalid','Missing repository node ID');
  const input={repositoryId,refUpdates:[{name:`refs/heads/${branch}`,beforeOid:parent,afterOid:sha,force:false}]};
  const query='mutation CorrectMetadata($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}';
  before();
  return call(inst,'POST','/graphql',{query,variables:{input}},undefined,undefined,()=>{before();sending?.()});
 }

 // draft_breaking: what a published draft's pull request breaks for users, as a BREAKING CHANGE: line the project's
 // release notes read from commit messages, added the way draft_credit adds credit: one commit on its branch that
 // changes no file (its parent the head Kinetic last wrote), repeating the complete squash footer on Rayforce dev. The
 // checks run again at the new head. Refused as stale, nothing written, when the pull request is closed or merged or
 // its branch moved; the same line already on one of its commits: already. Recorded before the branch moves
 // (draft.breaking_prepared), so a retry after a lost answer writes no second commit.
 // With head and tree, only an explicit retirement on Rayforce dev. Keep the decision
 // with its prepared commit, separate from the corrections readers apply until both
 // the pull request and its ref confirm that exact commit.
 async function breakingDraft(repo:string,number:number,text:string|undefined,why:string,by:Record<string,unknown>,correction?:{revision:number,replaces:Replaces,head?:string,tree?:string}){
  if(!drafts)throw new Refused('invalid','Drafts are not available');
  if(correction&&correction.head===undefined&&correction.tree===undefined)return correctBreaking(repo,number,correction.revision,correction.replaces,text,why,by);
  if(!correction&&text===undefined)throw new Refused('invalid','text is what changes for users and how to migrate');
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  const line=(text??'').replace(/^\s*BREAKING[ -]CHANGE\s*:\s*/i,'').replace(/\s+/g,' ').trim();
  if(!correction&&(!line||line.length>500))throw new Refused('invalid','text is 1 to 500 characters: what changes for users and how to migrate');
  const d0=liveDraft(db,repo,number);
  if(!d0)throw new Refused('not-found',`${repo}#${number} has no draft`);
  const inst=installation(d0.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  return serial(`${d0.repo.toLowerCase()}#${d0.number}`,async()=>{
   const d=draftById(db,d0.id);
   if(!d||d.state!=='published'||!d.pull_url||!d.pull_task||!d.pushed_sha)throw new Refused('invalid',`The draft of ${d0.repo}#${d0.number} has no pull request Kinetic wrote yet`);
   const pullNo=Number(/\/pull\/(\d+)$/.exec(d.pull_url)?.[1]),branch=branchName(d.pull_task),base={repo:d.repo,number:d.number,draft:d.id,pull_url:d.pull_url};
   const pins=correction?{revision:correction.revision,tree:correction.tree,replaces:correction.replaces}:{text:line};
   const alone=()=>{
    const other=mergedBeside(d);if(other)throw other;
    if(!correction)return;
    const stop=halted(d,'lead');
    if(stop)throw stop;
    const current=draftById(db,d.id);
    if(current?.state!=='published'||current.pushed_sha!==d.pushed_sha||current.pending_sha||
     current.published_rev!==correction.revision||latestRevision(db,d.id)?.n!==correction.revision||writersOn(db,d.id).length)
     throw new Refused('stale','Pin the latest revision, already published, with no pending push');
   };
   const read=metadataReader(inst,d,pullNo,branch,!!correction);
   const landed=(sha:string,already:boolean)=>store.write(emit=>{
    db.update('draft',{id:d.id},{pushed_sha:sha,updated_at:store.now()});
    emit(correction?'draft.breaking_corrected':'draft.breaking',`${d.repo}#${d.number}`,{...base,sha,parent:d.pushed_sha,...pins,why,by},false);
    const t=coord.task(d.pull_task!);
    if(t){
     const room=ensureRoom(emit,store,t);
     emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:correction?
      `Migration notes corrected on ${d.pull_url} as ${sha.slice(0,12)} (no file changed), revision ${correction.revision}. Its checks run again at the new head. Why: ${why}`:
      `Breaking change noted on ${d.pull_url} as ${sha.slice(0,12)} (no file changed): ${line}. Its checks run again at the new head. Why: ${why}`,mentions:[],...itemOf(room)?{task:t.id}:{}},false);
    }
    return {...base,sha,...pins,...correction?{corrected:true}:{},url:`${d.pull_url}/commits/${sha}`,...already?{already:true}:{}};
   });
   const same=(data:Record<string,unknown>)=>data?.draft===d.id&&(correction?
    data.parent===correction.head&&data.revision===correction.revision&&data.tree===correction.tree&&JSON.stringify(data.replaces)===JSON.stringify(correction.replaces):
    data.parent===d.pushed_sha&&data.text===line);
   const prepared=eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.breaking_prepared'}).filter(e=>same(e.data)).at(-1)?.data as {sha:string}|undefined;
   let now=await read();
   if(correction){
    const {head,tree,replaces,revision}=correction;
    if(!sha40(head)||!sha40(tree)||text!==undefined)throw new Refused('invalid','Pin head and tree without text');
    const corrections=breakingCorrections(db,d.id);
    if(now.live===d.pushed_sha&&now.head===now.live&&corrections.some(c=>same(c)&&c.sha===now.live))
     return {...base,...pins,corrected:true,already:true,sha:now.live};
    if(head!==d.pushed_sha)throw new Refused('stale','Pin the head Kinetic last wrote');
    // Both heads confirm the exact prepared decision. Recording it writes
    // nothing to GitHub, even if a newer revision now awaits publication.
    if(prepared&&now.live===prepared.sha&&now.head===prepared.sha)return landed(prepared.sha,true);
    alone();
    validateRetirement(d,revision,replaces,migrationFixes(corrections));
   }else if(prepared&&now.live===prepared.sha&&now.head===prepared.sha)return landed(prepared.sha,true);
   if(now.live!==d.pushed_sha||now.head!==d.pushed_sha)
    throw new Refused('stale',`${d.pull_url} is at ${(now.live??now.head??'nothing').slice(0,12)}${now.live!==now.head?` (its pull request at ${now.head.slice(0,12)})`:''}, not at ${d.pushed_sha.slice(0,12)} Kinetic last wrote: nothing was written`);
   const ray=rayforceDev(d.repo,d.base)||rayforceDev(d.repo,now.pr.base?.ref);
   if(correction)await checkReviewedTree(inst,d,d.pushed_sha,correction.tree!);
   const normalized=!correction&&ray?breakingOf(breakingTrailer(line),true)[0]!:line;
   const commits=await draftCommits(inst,d.repo,pullNo,now.pr);
   if(normalized&&ray&&d.published_rev&&breakingCorrections(db,d.id).some(c=>c.sha)){
    const {notes,retired}=squashFooter(d,d.published_rev,commits,[]);
    if(retired.has(normalized)&&!notes.includes(normalized))throw new Refused('invalid','This migration line was retired by a published correction');
   }
   if(!correction)for(const c of commits)
    if(breakingOf(historyMessage(c,ray),ray?'history':false).includes(normalized))return {...base,sha:d.pushed_sha,text:line,already:true};
   const subject=correction?`Correct migration notes for #${pullNo}`:`Note what #${pullNo} breaks for users (follow-up to #${d.number})`;
   let squash:string|undefined;
   if(ray){
    if(!d.published_rev)throw new PatchError('Rayforce dev: missing published revision');
    const original=coord.task(d.pull_task)!;
    const extra=await inheritedOf(original,inst);
    squash=squashAppend(d,d.published_rev,original,now.pr,commits,extra,subject,normalized,d.pushed_sha,undefined,correction?.replaces);
   }
   let made=prepared?.sha??null;
   if(made&&squash&&record((await call(inst,'GET',`/repos/${d.repo}/git/commits/${made}`)).body)?.message!==squash)made=null;
   if(!made){
    const tree=correction?.tree??(await commitAt(inst,d.repo,d.pushed_sha)).tree;
    const message=squash??[subject,'',
     `Kinetic records a breaking change of this pull request, task ${d.pull_task}, where release notes read it. No file changes.`,'',breakingTrailer(line)].join('\n');
    const sha=record((await post(inst,`/repos/${d.repo}/git/commits`,{message,tree,parents:[d.pushed_sha]},alone)).body)?.sha;
    if(typeof sha!=='string'||!/^[0-9a-f]{40}$/.test(sha))throw Error('Invalid commit response');
    made=sha;
    store.write(emit=>emit('draft.breaking_prepared',`${d.repo}#${d.number}`,{...base,sha,parent:d.pushed_sha,...pins},false));
   }
   if(correction||made!==prepared?.sha){
    const before=now.pr;
    now=await read();
    if(correction&&(before.title!==now.pr.title||before.body!==now.pr.body))throw new Refused('stale','Pull request changed during correction');
    if(now.live!==d.pushed_sha||now.head!==d.pushed_sha)throw new Refused('stale',`${d.pull_url} moved while the commit was written; nothing was pushed (commit ${made.slice(0,12)} is on no branch)`);
   }
   if(correction){
    const result=await movePinned(inst,now.pr.head.repo.node_id,branch,d.pushed_sha,made,alone);
    const after=await readWritten(read,made,d.pushed_sha);
    if(after.live===made&&after.head===made)return landed(made,false);
    if(after.live===made&&after.head===d.pushed_sha)
     throw new Refused('stale',`Commit ${made.slice(0,12)} is on the branch of ${d.pull_url}, which GitHub does not show there yet: repeat the same call, which records it and writes nothing more`);
    if(after.live===d.pushed_sha&&after.head===d.pushed_sha&&!record(result.body)?.data?.updateRefs)
     throw new Refused('invalid','GitHub did not accept the conditional migration update');
   }else{
    const moved=await call(inst,'PATCH',`/repos/${d.repo}/git/refs/heads/${branch}`,{sha:made,force:false},[200,201,409,422],undefined,alone);
    if(moved.status===200||moved.status===201||(await read()).live===made)return landed(made,false);
   }
   throw new Refused('stale',`Branch ${branch} of ${d.pull_url} moved while the commit was written; Kinetic does not overwrite work pushed since`);
  }).catch(e=>{
   if(e instanceof PatchError)throw new Refused('invalid',e.message);
   throw e;
  });
 }

 // Repair only the partial footer left after draft_scope settled a fix. Like a published retirement,
 // a prepared commit counts as landed only when the branch and pull request both confirm it.
 async function footerDraft(repo:string,number:number,pins:{revision:number,head:string,tree:string,scope:string},why:string,by:Record<string,unknown>){
  if(!drafts)throw new Refused('invalid','Drafts are not available');
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  if(!sha40(pins.head)||!sha40(pins.tree)||!Number.isSafeInteger(pins.revision)||pins.revision<1)throw new Refused('invalid','Pin revision, head and tree (full SHAs) as draft_status and GitHub read them');
  if(pins.scope!=='fix')throw new Refused('invalid',`draft_footer repairs the footer of a pull request settled as a fix: scope is "fix". Partial work on Rayforce dev is not settled: close the pull request and give the issue again with item_give scope partial; nothing written`);
  const d0=liveDraft(db,repo,number);
  if(!d0)throw new Refused('not-found',`${repo}#${number} has no draft`);
  const inst=installation(d0.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  return serial(`${d0.repo.toLowerCase()}#${d0.number}`,async()=>{
   const d=draftById(db,d0.id);
   if(!d||d.state!=='published'||!d.pull_url||!d.pull_task||!d.pushed_sha)throw new Refused('invalid',`The draft of ${d0.repo}#${d0.number} has no pull request Kinetic wrote yet`);
   if(!rayforceDev(d.repo,d.base))throw new Refused('invalid','draft_footer repairs the squash footer of a Rayforce dev draft only; nothing written');
   const pullNo=Number(/\/pull\/(\d+)$/.exec(d.pull_url)?.[1]),branch=branchName(d.pull_task),base={repo:d.repo,number:d.number,draft:d.id,pull_url:d.pull_url};
   const pinned={revision:pins.revision,head:pins.head,tree:pins.tree,scope:pins.scope};
   const retry=`draft_footer {repo: "${d.repo}", number: ${d.number}, revision: ${pins.revision}, head: "${pins.head}", tree: "${pins.tree}", scope: "${pins.scope}", why: ${JSON.stringify(why)}}`;
   const next=(sha:string)=>`draft_scope {repo: "${d.repo}", number: ${d.number}, scope: "${pins.scope}", head: "${sha}", why: "Confirm the settled fix after footer repair."}`;
   const same=(data:Record<string,any>)=>data?.draft===d.id&&data.parent===pins.head&&data.revision===pins.revision&&data.tree===pins.tree&&data.scope===pins.scope;
   const last=(type:string)=>eventsOf(db,{subject:`${d.repo}#${d.number}`,type}).filter(e=>same(e.data)).at(-1);
   const previous=(type:string)=>{
    const event=last(type);
    // Only a refusal after this attempt clears it. A later attempt can have the very same SHA.
    if(!event||(type==='draft.footer_creating'||type==='draft.footer_updating')&&(last(type+'_refused')?.seq??0)>event.seq)return;
    return event.data as {sha:string,date?:number};
   };
   const prepared=previous('draft.footer_prepared'),creating=previous('draft.footer_creating');
   const recordAttempt=(type:string,sha:string,extra:Record<string,unknown>={})=>store.write(emit=>emit(type,`${d.repo}#${d.number}`,{...base,sha,parent:pins.head,...pinned,...extra},false));
   // As for proposal creation, a timeout or server error can hide a successful write.
   const attempt=async<T>(type:string,sha:string,send:(sending:()=>void)=>Promise<T>,uncertain:()=>Error,extra?:Record<string,unknown>)=>{
    let sent=false;
    try{return await send(()=>{recordAttempt(type,sha,extra);sent=true})}
    catch(e){
     if(!sent)throw e;
     if(e instanceof GitHubError&&e.status>=400&&e.status<500&&e.status!==408){
      recordAttempt(type+'_refused',sha);
      throw new Refused('stale',`${e.message}. Retry with the same pins, ${retry}`);
     }
     throw uncertain();
    }
   };
   const checkDecision=(current:Draft)=>{
    const s=draftScope(db,current);
    if(!s?.decision)throw new Refused('invalid','No recovery without settlement: no draft_scope decision');
    if(s.decision.scope!==pins.scope||s.recorded!==pins.scope||!decisionHolds(s,live))
     throw new Refused('stale',`The draft_scope decision does not hold for ${pins.scope} at ${pins.head}: settle it again first`);
    const conflict=scopeConflict(s,live);
    if(conflict)throw new Refused('invalid',`Pull request does not agree with the decision: ${conflict.reason}`);
   };
   // Recheck local state immediately before each write, including after token acquisition.
   const alone=()=>{
    const other=mergedBeside(d);if(other)throw other;
    const stop=halted(d,'lead');
    if(stop)throw stop;
    const x=draftById(db,d.id),w=writersOn(db,d.id);
    if(w.length)throw new Refused('stale',`${w.map(t=>`${t.role} (task ${t.id})`).join(', ')} is writing the next revision: nothing written`);
    if(x?.state!=='published'||x.pushed_sha!==pins.head||x.pending_sha||x.published_rev!==pins.revision||latestRevision(db,d.id)?.n!==pins.revision)
     throw new Refused('stale',`Pin the latest revision (${latestRevision(db,d.id)?.n}), already published, at the head Kinetic last wrote (${String(x?.pushed_sha).slice(0,12)}), with no push pending: nothing written`);
    checkDecision(x);
   };
   const read=metadataReader(inst,d,pullNo,branch,true);
   const landed=(sha:string,already:boolean)=>store.write(emit=>{
    if(!already||draftById(db,d.id)?.pushed_sha!==sha){
     db.update('draft',{id:d.id},{pushed_sha:sha,updated_at:store.now()});
     emit('draft.footer',`${d.repo}#${d.number}`,{...base,sha,parent:pins.head,...pinned,why,by},false);
     const t=coord.task(d.pull_task!);
     if(t){
      const room=ensureRoom(emit,store,t);
      emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:
       `Squash footer of ${d.pull_url} repaired for its ${pins.scope} scope as ${sha.slice(0,12)} on ${pins.head.slice(0,12)} (no file changed), revision ${pins.revision}. `+
       `The draft_scope decision was made at the old head: settle the new one with ${next(sha)}. Its checks run again at the new head. Why: ${why}`,mentions:[],...itemOf(room)?{task:t.id}:{}},false);
     }
    }
    return {...base,...pinned,parent:pins.head,sha,url:`${d.pull_url}/commits/${sha}`,next:next(sha),...already?{already:true}:{}};
   });
   const unconfirmed=(sha:string,reason:string)=>new Refused('stale',`Commit ${sha} was prepared on ${pins.head.slice(0,12)}, but ${reason}. Retry with the same pins, ${retry}`);
   const missing=(sha:string)=>new Refused('stale',`Creation of commit ${sha} could not be confirmed. Nothing pushed. Retry with the same pins, ${retry}`);
   const readHeads=(sha?:string)=>read().catch(e=>{
    if(sha)throw unconfirmed(sha,e instanceof Refused?e.message:'GitHub could not be read');
    if(e instanceof Refused)throw e;
    if(creating)throw missing(creating.sha);
    throw e;
   });
   const landedSha=previous('draft.footer')?.sha??prepared?.sha;
   const now=await readHeads(landedSha);
   if(landedSha&&(now.live===landedSha||now.head===landedSha)){
    if(now.live!==now.head)throw unconfirmed(landedSha,'the branch and PR heads disagree');
    if(d.pushed_sha===landedSha||d.pushed_sha===pins.head)return landed(landedSha,true);
   }
   // The update may have landed even when its answer never arrived. Seeing the parent
   // again cannot distinguish a lagging read from an intentional rewind.
   if(landedSha&&previous('draft.footer_updating')?.sha===landedSha)
    throw unconfirmed(landedSha,'the branch and PR do not confirm the attempted update. No further update will be sent');
   if(pins.head!==d.pushed_sha)throw new Refused('stale',`Pin the head Kinetic last wrote (${d.pushed_sha.slice(0,12)}), not ${pins.head.slice(0,12)}: nothing written`);
   if(now.live!==pins.head||now.head!==pins.head)
    throw new Refused('stale',`${d.pull_url} is at ${(now.live??now.head??'nothing').slice(0,12)}${now.live!==now.head?` (its pull request at ${now.head.slice(0,12)})`:''}, not at ${pins.head.slice(0,12)}: nothing written`);
   const live=liveText(now.pr);
   alone();
   await checkReviewedTree(inst,d,pins.head,pins.tree);
   const original=coord.task(d.pull_task);
   if(!original)throw new Refused('invalid',`The task that opened ${d.pull_url} is gone: nothing written`);
   const commits=await draftCommits(inst,d.repo,pullNo,now.pr);
   const {message:joined}=squashMessage(now.pr.title,commits.map(c=>String(record(c.commit)?.message??'')));
   if(!scopeWritten(original,rayFooter(joined).lines[0])?.partial)
    throw new Refused('invalid',`No partial footer for #${d.number} to repair`);
   const subject=`Repair the squash footer of #${pullNo} for its settled scope`;
   const extra=await inheritedOf(original,inst);
   const squash=squashAppend(d,pins.revision,original,now.pr,commits,extra,subject,undefined,pins.head);
   const recheck=async(sha?:string)=>{
    const current=await readHeads(sha);
    if(sha&&(!sha40(current.live)||!sha40(current.head)))throw unconfirmed(sha,'the branch or PR head is unavailable');
    if(current.live!==pins.head||current.head!==pins.head)throw new Refused('stale',`${d.pull_url} moved while the footer was being prepared: nothing pushed`);
    if(current.pr.title!==now.pr.title||current.pr.body!==now.pr.body)throw new Refused('stale',`${d.pull_url} changed while the footer was being prepared: nothing pushed`);
    return current.pr;
   };
   const prior=prepared?.sha??creating?.sha;
   // Git objects are content-addressed. When GitHub definitively has no object at the recorded SHA (404, not an
   // error or timeout), an explicit retry may send the very same creation again: same tree, parent, message and the
   // signature date recorded with the attempt, so it can only yield that SHA. Nothing else is ever created for these pins.
   let replay:number|undefined;
   if(prior){
    const got=await call(inst,'GET',`/repos/${d.repo}/git/commits/${prior}`,undefined,[200,404]).catch(()=>{throw missing(prior)});
    const commit=got.status===200?record(got.body):null;
    if(!commit){
     if(got.status!==404||creating?.sha!==prior||!Number.isSafeInteger(creating.date))throw missing(prior);
     replay=creating.date;
    }else if(commit.sha!==prior||commit.message!==squash||commit.tree?.sha!==pins.tree||commit.parents?.length!==1||commit.parents[0]?.sha!==pins.head)
     throw new Refused('stale',`Prepared commit ${prior} differs from the current squash preview: nothing pushed`);
   }
   const create=async(date?:number)=>{
    // Pin author, committer and UTC second. With server-chosen dates a lost POST
    // response leaves no way to look up the unreferenced Git object by its SHA.
    const name=await appLogin(),id=now.pr.user?.id;
    if(!byApp(now.pr,name)||!Number.isSafeInteger(id))throw new Refused('invalid','Cannot verify the GitHub App that opened the pull request');
    const seconds=date??Math.floor(store.now()/1000),email=`${id}+${name}@users.noreply.github.com`;
    const author={name,email,date:new Date(seconds*1000).toISOString().replace('.000Z','Z')};
    const signature=`${name} <${email}> ${seconds} +0000`;
    const raw=`tree ${pins.tree}\nparent ${pins.head}\nauthor ${signature}\ncommitter ${signature}\n\n${squash}`;
    const expected=createHash('sha1').update(`commit ${Buffer.byteLength(raw)}\0`).update(raw).digest('hex');
    // A replay sends only the identical object: anything that changed since (the preview, the app) refuses.
    if(date!==undefined&&expected!==prior)
     throw new Refused('stale',`Commit ${prior} was never created, and the current squash preview gives another commit: nothing pushed`);
    await recheck();
    alone();
    const body={message:squash,tree:pins.tree,parents:[pins.head],author,committer:author};
    const result=await attempt('draft.footer_creating',expected,sending=>
     call(inst,'POST',`/repos/${d.repo}/git/commits`,body,undefined,undefined,()=>{alone();sending()}),()=>missing(expected),{date:seconds});
    const sha=sha40(record(result.body)?.sha);
    // Never push an object other than the one computed and previewed here.
    if(sha&&sha!==expected)
     throw new Refused('stale',`GitHub answered commit ${sha} for the creation of ${expected}; only ${expected} can be pushed, and nothing was. Retry with the same pins, ${retry}`);
    if(sha!==expected)throw missing(expected);
    return sha;
   };
   const made=prior&&replay===undefined?prior:await create(replay);
   if(!prepared)recordAttempt('draft.footer_prepared',made);
   const pr=await recheck(made);
   const update=await attempt('draft.footer_updating',made,sending=>
    movePinned(inst,pr.head.repo.node_id,branch,pins.head,made,alone,sending),()=>unconfirmed(made,"GitHub's answer to the branch update was lost"));
   // GraphQL can refuse the request at HTTP 200. Partial results or execution errors remain uncertain.
   const response=record(update.body),errors=response?.errors;
   if(response?.data==null&&Array.isArray(errors)&&errors.length&&errors.every(e=>e?.type==='RATE_LIMITED'&&!e.path)){
    recordAttempt('draft.footer_updating_refused',made);
    throw new Refused('stale',`GitHub rate limited the branch update for ${made}. Retry with the same pins, ${retry}`);
   }
   const after=await readWritten(()=>readHeads(made),made,pins.head);
   if(after.live===made&&after.head===made)return landed(made,false);
   if(after.live===made||after.head===made||[after.live,after.head].every(head=>!sha40(head)||head===pins.head))
    throw unconfirmed(made,'the branch and PR do not yet confirm it');
   throw new Refused('stale',`Branch ${branch} of ${d.pull_url} moved while the footer was written; Kinetic does not overwrite work pushed since`);
  }).catch(e=>{
   if(e instanceof PatchError)throw new Refused('invalid',e.message);
   throw e;
  });
 }

 // draft_credit_sources (#116): for a consolidation published without the pull requests it carries (no draft.superseded,
 // as before #115), records them for draft_credit, with the heads the caller read: the replacement's (its pull request's
 // and branch's head, the one Kinetic last wrote) and each source's, every one compared with GitHub. Each source is checked
 // as a consolidation's are (Kinetic's, open, from its task's branch, its credit verifiable: inherited). Nothing is written
 // to GitHub, nothing closes (no draft.superseded), the publication's own records (draft.publishing, draft.published) stay
 // as they are and no merge is allowed by it: draft_credit then wants a review given since that approved the published
 // revision, and every head still as recorded. The same selection at the same heads again: already. Refused, nothing
 // recorded, for a head that differs, a draft that did record what it replaced, or another set of pull requests than one
 // already credited.
 async function recordCreditSources(repo:string,number:number,head:string,given:{number:number,head:string}[],why:string,by:Record<string,unknown>){
  if(!drafts)throw new Refused('invalid','Drafts are not available');
  return serial(`${repo.toLowerCase()}#${number}`,()=>recordSources(repo,number,head,given,why,by));
 }
 async function recordSources(repo:string,number:number,head:string,given:{number:number,head:string}[],why:string,by:Record<string,unknown>){
  const d=liveDraft(db,repo,number);
  if(!d)throw new Refused('not-found',`${repo}#${number} has no draft`);
  if(d.state!=='published'||!d.pull_url||!d.pull_task||!d.pushed_sha||d.published_rev===null)
   throw new Refused('invalid',`The draft of ${d.repo}#${d.number} is not published: an unpublished consolidation is marked with draft_consolidate before its review`);
  if(latestRevision(db,d.id)?.n!==d.published_rev)throw new Refused('invalid','The published revision is not the latest draft revision. Nothing was recorded');
  const sup=supersession(d.id);
  if(sup)throw new Refused('invalid',`${d.pull_url} recorded the pull requests it replaced when it was published (${[...sup.closed,...sup.failed.map(f=>f.number)].map(n=>`#${n}`).join(', ')}, draft.superseded): draft_credit uses those. Nothing was recorded`);
  const pullNo=Number(/\/pull\/(\d+)$/.exec(d.pull_url)?.[1]);
  const byNo=new Map<number,string>();
  for(const s of given){
   if(byNo.has(s.number)&&byNo.get(s.number)!==s.head)throw new Refused('invalid',`#${s.number} is named twice with different heads`);
   byNo.set(s.number,s.head);
  }
  const list=[...byNo.keys()];
  if(!list.length)throw new Refused('invalid','sources names the pull requests the consolidation carries, each with its head');
  if(byNo.has(pullNo))throw new Refused('invalid',`#${pullNo} is the consolidation's own pull request, not one it carries`);
  // Credit already added for another set: the trailers it wrote stay, and another selection would credit what was not reviewed with them.
  const credited=eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.credited'}).filter(e=>e.data?.draft===d.id&&Array.isArray(e.data.sources));
  const other=credited.find(e=>!sameSet(e.data.sources,list));
  if(other)throw new Refused('invalid',`${d.pull_url} was credited for ${(other.data.sources as number[]).map(n=>`#${n}`).join(', ')} already (${String(other.data.sha).slice(0,12)}): `+
   `a different selection (${list.map(n=>`#${n}`).join(', ')}) conflicts with it. Nothing was recorded`);
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  const inst=installation(d.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  if(head!==d.pushed_sha)throw new Refused('invalid',`${d.pull_url} is at ${d.pushed_sha.slice(0,12)} as Kinetic last wrote it, not ${head.slice(0,12)}: name its current head. Nothing was recorded`);
  const before=creditSourcesOf(db,d.id),branch=branchName(d.pull_task);
  if(before&&creditedFor(db,before)){
   if(before.sources.some(s=>byNo.get(s.number)!==s.head))throw new Refused('invalid','Those source heads conflict with the selection already credited');
  }
  const got=await call(inst,'GET',`/repos/${d.repo}/pulls/${pullNo}`,undefined,[200,404]);
  const pr=got.status===200?record(got.body):null;
  if(!pr||pr.state!=='open'||pr.merged===true)throw new Refused('invalid',`${d.pull_url} is ${pr?.merged===true?'merged':pr?'closed':'gone'}: credit sources are recorded only for an open pull request. Nothing was recorded`);
  const at=record(record((await call(inst,'GET',`/repos/${d.repo}/git/ref/heads/${branch}`,undefined,[200,404])).body)?.object)?.sha;
  const live=String(record(pr.head)?.sha??'');
  if(record(pr.head)?.ref!==branch||live!==head||at!==head)
   throw new Refused('invalid',`${d.pull_url} is at ${(typeof at==='string'?at:live||'nothing').slice(0,12)}${at!==live?` (its pull request at ${live.slice(0,12)})`:''} on GitHub, not ${head.slice(0,12)}: nothing was recorded`);
  const seen=new Map<number,string>();
  try{await inherited(inst,d.repo,list,{open:true,seen})}
  catch(e){if(e instanceof Provenance||e instanceof GitHubError)throw new Refused('invalid',`${e.message}. Nothing was recorded`);throw e}
  const differ=list.filter(n=>seen.get(n)!==byNo.get(n));
  if(differ.length)throw new Refused('invalid',`${differ.map(n=>`${d.repo}#${n} is at ${String(seen.get(n)??'nothing').slice(0,12)} on GitHub, not ${byNo.get(n)!.slice(0,12)}`).join('; ')}: nothing was recorded`);
  const sources=list.map(n=>({number:n,head:byNo.get(n)!}));
  if(before&&creditedFor(db,before))return {repo:d.repo,number:d.number,draft:d.id,pull_url:d.pull_url,head,revision:before.revision,sources:before.sources,already:true};
  const base={repo:d.repo,number:d.number,draft:d.id,pull_url:d.pull_url};
  return store.write(emit=>{
   const now=draftById(db,d.id),prev=creditSourcesOf(db,d.id);
   if(!now||now.state!=='published'||latestRevision(db,d.id)?.n!==d.published_rev||now.pushed_sha!==head||now.published_rev!==d.published_rev||prev?.seq!==before?.seq||supersession(d.id))
    throw new Refused('invalid',`The draft of ${d.repo}#${d.number} changed while its sources were read: nothing was recorded. Read draft_status and record them again`);
   const key=(x:{number:number,head:string}[])=>x.map(s=>`${s.number}@${s.head}`).sort().join();
   if(prev&&prev.head===head&&key(prev.sources)===key(sources))return {...base,head,revision:prev.revision,sources:prev.sources,already:true};
   const after=db.get<{id:number}>('task',{},{order:[['id','desc']],cols:['id']})?.id??0;
   emit('draft.credit_sources',`${d.repo}#${d.number}`,{...base,head,revision:d.published_rev,sources,after_task:after,why,by},false);
   const room=itemRoom(d.repo,d.number);
   createRoom(emit,store,room,false);
   const who=String(by.login??by.token??'someone');
   emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],text:
    `${prev?`Credit sources recorded again (they were ${prev.sources.map(s=>`#${s.number} at ${s.head.slice(0,12)}`).join(', ')})`:'Credit sources recorded'} by ${who} for ${d.pull_url} at ${head.slice(0,12)} (revision ${d.published_rev}): `+
    `it carries ${sources.map(s=>`#${s.number} at ${s.head.slice(0,12)}`).join(', ')}. Once a review given from now on approves revision ${d.published_rev} (it must give ${coverageFormat} for each source), `+
    `draft_credit adds their writers' co-author credit as one commit that changes no file, refused if any of these heads moved. Nothing was written to GitHub, nothing closes and no merge follows from this. Why: ${why}`},false);
   return {...base,head,revision:d.published_rev,sources,review_needed:true,...prev?{was:prev.sources}:{}};
  });
 }
 // o.start: the resumption at start (pending), which alone tries again a draft's first publication that failed only for a while
 // past its tries (#198). o.look: only the pull request an earlier try left is looked for (leftBehind).
 // o.as: whose an explicit one is (publishDraft, republish), as a decision about the draft may stop the hub's and the lead's (stayed).
 // One at a time for an unpublished draft (serial), whichever revision's: each settles what the others had sent before it writes.
 function run(id:number,mode:Mode,force:boolean,o:{start?:boolean,look?:boolean,as?:Asker}={}):Promise<Outcome>{
  const t=coord.task(id),d=t?.kind==='issue'&&!t.pull_url?drafts?.publishing(t):null;
  // A new result of a task whose revision is being published is only reported.
  return d?.state==='open'&&!(mode==='first'&&redone(id))?serial(firstKey(d.id),()=>attempt(id,mode,force,o)):attempt(id,mode,force,o);
 }
 const firstKey=(draft:number)=>`first ${draft}`;
 // A first publication without the sources its draft is marked with (draft_consolidate).
 const unmarked=(t:Proposal)=>{
  const d=t.kind==='issue'?drafts?.publishing(t):null,mark=d?pinned(db,d):null;
  return mark&&!sameSet(supersededBy(t),mark.sources.map(s=>s.number))?new Skipped('consolidation',
   `The draft of ${t.repo}#${t.number} is marked as a consolidation of ${sourceList(mark)}: its first publication is the lead's, with exactly those (draft_publish supersedes)`):null;
 };
 async function attempt(id:number,mode:Mode,force:boolean,o:{start?:boolean,look?:boolean,as?:Asker}):Promise<Outcome>{
  const row=coord.task(id);
  // Subtasks return to their parent; only the top-level result goes to GitHub.
  if(!row||!delivers(row))return;
  const t=proposal(row),revision=t.revision!==undefined;
  // Of a draft closed since: only what it had sent is looked for (ended), also when its patch was compacted (retention.ts).
  const over=row.kind==='issue'&&!row.pull_url&&draftOf(row)?.state==='closed';
  if(row.state!=='done'&&!revision&&!over)return;
  // passed: pull requests of the draft's other revisions, closed unmerged when this one was let go on beside them (reconcile). One a
  // webhook says merged since is not: nothing more is written, nor this one's recorded, and the next try reads them all again (#284).
  let passed:Opened[]=[];
  const still=()=>{const x=passed.find(x=>pullState(db,t.repo,x.from).state!=='closed');if(x)throw Error(`${x.url}, of another revision of this draft, is not closed unmerged after all: publish again`)};
  const as=mode==='explicit'?o.as:'hub',may=proposable(t,as),ready=()=>{may();still()};
  // Reopening a completed task requests a new report, not another GitHub push.
  const retry=mode==='auto'&&t.publish_error!==null&&receipts(t).retried(t);
  // Nor does it change the draft revision it wrote before, whose publication goes on (proposal).
  if(mode!=='explicit'&&!retry&&redone(id)){
   if(row.state==='done')report(row);
   if(!revision&&!over||mode==='first')return;
  }
  if(!t.patch.trim()&&!t.pull_url&&!over&&!o.look){
   store.write(()=>{
    report(t);
    if(t.publish_error)db.update('task',{id},{publish_error:null,publish_tries:0});
   });
   return;
  }
  // An issue's result is a draft revision (drafts.ts): it stays inside Kinetic until the lead publishes
  // the draft, which makes its task the draft's pull request (publishing).
  if(drafts&&t.kind==='issue'&&!t.pull_url&&!drafts.publishing(t)){
   if(over)return ended(t,mode,!o.start);
   if(row.state!=='done')return;
   store.write(()=>{
    report(row,drafts.noteFor(row));
    if(t.publish_error)db.update('task',{id},{publish_error:null,publish_tries:0});
   });
   return;
  }
  if(o.look){await leftBehind(t,!o.start);return}
  // A deterministic rejection waits for an explicit retry, even after restart.
  if(mode!=='explicit'&&t.kind==='issue'&&t.publish_error?.startsWith(rejectedPrefix))return;
  // So does one GitHub refused for the App's permissions: neither its timer nor a start tries it here. A start that sees GitHub
  // grant the App other permissions than those recorded with the refusal (both known) has the hub publish the draft once,
  // with every check of draft_publish (pipeline.ts, regranted).
  if(mode!=='explicit'&&t.kind==='issue'&&t.publish_error?.startsWith(deniedPrefix))return;
  if(t.publish_tries>=maxTries&&!(o.start&&passing(t)))return;
  // Only a resumed or explicitly retried task can predate corrections.
  const legacy=mode!=='first'&&t.kind==='pr'&&pullMissing(t)&&!t.correction&&!t.correction_sha;
  const receiptOnly=legacy&&mode==='auto'&&!retry&&t.published_at!==null;
  const prior=priorCorrection(t);
  if(prior&&t.corrected_at!=null)return skipPrior(t,prior,true);
  if(!prior&&!receiptOnly&&reported(t)&&!t.publish_error&&!(mode==='explicit'&&pullMissing(t)))return;
  // failure (failureOf), kept with the event: a draft's first publication refused for the App's permissions has no timer and
  // is recorded (denied); one whose automatic tries are spent on failures that are not transient tells the lead once (drafts.ts,
  // spent: a publish-refused blocker).
  const fail=async(error:string,e?:unknown)=>{
   if(!currentResult(t))return;
   const failure=failureOf(e),d=t.kind==='issue'?drafts?.publishing(t)??null:null,n=d?revisionOf(d,t):null;
   const denial=failure==='denied'&&d&&n!==null&&e instanceof GitHubError?e:null;
   const grants=denial?await grantsOf(t.repo):null;
   if(!currentResult(t))return;
   const tries=t.publish_tries+1,retry_at=denial?null:later(id,tries);
   store.write(emit=>{
    report(t);
    db.update('task',{id},{publish_tries:tries,publish_error:((denial?deniedPrefix:'')+error).slice(0,300)});
    emit('task.publish_failed',String(id),{error:error.slice(0,300),tries,...retry_at?{retry_at}:{},...d&&failure?{failure}:{}},false);
    if(denial)denied(emit,d!,n!,id,'pull_request',denial,grants);
    else if(failure!=='transient'&&d&&n!==null&&tries>=maxTries)
     tellLead(db,store,emit,d,n,failure==='forbidden'?forbiddenAbout:stuckAbout,(failure==='forbidden'?forbiddenNotice:stuckNotice)(n,error.slice(0,300)));
   });
   log({level:'error',job:'publish',task:id,error:error.slice(0,300),tries,...retry_at?{retry_at}:{},...failure?{failure}:{}});
  };
  // A held draft's first publication counts no try for a hub that cannot write either (#199): its release resumes it. Nor does
  // one a writer or a newer revision overtook (#259).
  if(mode!=='explicit'&&(!app||installation(t.repo)===null)&&(waitsFirst(t)||overtakenFirst(t)))return;
  if(!app)return fail('This hub does not act as a GitHub App');
  const inst=installation(t.repo);
  if(inst===null)return fail('The project is not registered');
  // A draft's first publication proposes its whole patch (every revision so far): it credits every
  // writer of the revisions it publishes, not only the one that wrote the last (drafts.ts).
  let people=draftPeople(t)??coord.contributors(id);
  // A guarded retry of a denied first publication starts here, before anything is asked of GitHub: the denial is retired in one
  // write (it stays in the history), so a hub stopped from here on resumes it and records the pull request it may have opened.
  if(mode==='explicit'&&t.kind==='issue'&&t.publish_error?.startsWith(deniedPrefix))store.write(emit=>{
   const d=drafts?.publishing(t),n=d?revisionOf(d,t):null;
   db.update('task',{id},{publish_error:(retriedPrefix+t.publish_error!.slice(deniedPrefix.length)).slice(0,300)});
   if(d&&n!==null)emit('draft.publish_retry',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:n,task:id},false);
  });
  // Such a retry resumed while its draft is held writes nothing: only a pull request it opened is looked for and recorded.
  if(mode!=='explicit'&&t.kind==='issue'&&t.publish_error?.startsWith(retriedPrefix)&&!firstOf(t)){await leftBehind(t,!o.start);return}
  try{
   if(prior){
    // Recover a lost response for the old commit, never retry its ref update
    // or attribute that commit to the replacement (even with force).
    try{
     const sha=await serial(`${t.repo.toLowerCase()}#${t.number}`,()=>correct(t,inst,'observe-only'));
     store.write(()=>{
      saveCorrection(t,sha);
      skipPrior(t,prior,true);
     });
    }catch(e){
     if(!(e instanceof Skipped))throw e;
     return skipPrior(t,prior,false);
    }
    return;
   }
   let pull=t.pull_url,detail='';
   if(legacy){
    pull=await legacyPull(t,inst);
    if(pull)savePull(t,pull);
    else if(receiptOnly&&t.publish_error)store.write(()=>db.update('task',{id},{publish_error:null}));
    if(receiptOnly||(pull&&t.comment_url&&t.published_at!==null))return;
   }
   // A draft's first publication whose draft a writer is at work on, or has a newer revision (a retry's timer, a start, that
   // writer's end): only a pull request an earlier try opened, its answer lost, is looked for and recorded (#259). With the
   // writer still at work, or GitHub not telling, nothing is counted and the earlier error stays: the writer's end or the next
   // start looks again. A newer revision and nothing found: superseded (leftBehind).
   if(mode!=='explicit'&&!pull&&overtakenFirst(t)&&(!await leftBehind(t,!o.start)||coord.task(id)?.pull_url||!drafts!.publishing(t)||overtakenFirst(t)))return;
   // What every other revision of the draft had sent is settled before anything of this one is taken, skipped or written (#272).
   // Not settled, no try is counted: the hub looks again, or a person settles it (missed). Another's pull request is the draft's.
   // Not for one republished over a newer revision of a draft marked since: it never goes out, and says so (republish).
   const first=!pull&&t.kind==='issue'?drafts?.publishing(t):null,never=first&&mode==='explicit'&&overtakenFirst(t)?unmarked(t):null;
   if(never)return skip(t,never);
   // Nor while it is held: such a try settles nothing (below).
   const held=mode!=='explicit'&&waitsFirst(t);
   if(first?.state==='open'&&!held){
    let r:Awaited<ReturnType<typeof reconcile>>;
    try{r=await reconcile(first.id,inst,{tell:mode!=='explicit',as})}
    catch(e){
     if(!(e instanceof Refused))throw e;
     log({level:'warn',job:'publish',task:id,unsettled:e.message.slice(0,300)});
     return e instanceof HeldRefused?e:Object.assign(new HeldRefused(e.code,e.message),{failure:failureOf(e)});
    }
    passed=r.passed;
    if(r.adopted){
     const n=revisionOf(first,t),d=draftById(db,first.id)!;
     // Merged or closed already, which ended the draft: nothing goes on it (#284).
     if(d.state==='closed')return closedRefusal(d);
     if(!o.start)store.write(emit=>emit('draft.settled',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,task:r.adopted!.id,revision:latestRevision(db,d.id)!.n},false));
     return new HeldRefused('invalid',`GitHub has the pull request of revision ${d.published_rev} of this draft, ${d.pull_url}, recorded now: revision ${n} goes on it as a commit. Publish it with draft_publish`);
    }
   }
   if(mode==='auto'&&!pull&&(!t.comment_url||retry)){
    const s=await stale(t,inst);
    // Closed while GitHub was read: a stop, no skip (#261).
    if(draftOf(t)?.state==='closed')return ended(t,mode,!o.start);
    // Released meanwhile: the try starts over, as what the other revisions had sent is not settled yet.
    if(held&&!waitsFirst(t))return attempt(id,mode,force,o);
    if(s){
     // A lost PATCH response can be followed by synchronize before the retry.
     // Recover only the receipt; stale work must not push or post a comment.
     if(t.kind==='pr'&&t.correction==='pending'&&t.correction_sha&&!t.corrected_at){
      try{
       const sha=await serial(`${t.repo.toLowerCase()}#${t.number}`,()=>correct(t,inst,'observe-only'));
       saveCorrection(t,sha);return report(t);
      }catch(e){if(!(e instanceof Skipped))throw e}
     }
     return skip(t,s);
    }
   }
   // Any other first publication (a retry's timer, a start) whose draft is held, past the limits above, writes nothing and counts
   // no try: only a pull request an earlier try opened, its answer lost, is looked for and recorded (#199). Its release resumes it.
   // Released while that is looked for, the latest revision goes on what was found (draft.settled).
   if(mode!=='explicit'&&waitsFirst(t)){await leftBehind(t,!o.start);return}
   // A pull request's patch: a correction of that pull request, never another pull request (a task that
   // opened one before corrections existed keeps it).
   if(t.kind==='pr'){
    if(!t.corrected_at&&!pull&&t.patch.trim()){
     try{
      const sha=await serial(`${t.repo.toLowerCase()}#${t.number}`,async()=>{
       const current=coord.task(id);
       // Never substitute a later reopened result while waiting for the branch.
       if(!current||current.state!=='done'||current.attempts!==t.attempts)throw new Skipped('superseded','Task reopened before correction.');
       return correct(current,inst,people);
      });
      const done=saveCorrection(t,sha);
      detail=`Pushed to this pull request as ${sha.slice(0,12)}: ${done.url}`;
     }catch(e){
      if(!(e instanceof Skipped||e instanceof PatchError))throw e;
      if(!currentResult(t))return;
      const kept=coord.task(id)?.correction_sha??null;
      detail=`The change was not pushed: ${e.message} Its patch is kept with Kinetic task ${id}${kept?` (commit ${kept.slice(0,12)}, on no branch)`:''}.`;
      store.write(emit=>{
       db.update('task',{id},{correction:'skipped'});
       emit('task.publish_skipped',String(id),{reason:e instanceof Skipped?e.reason:'patch',detail:e.message.slice(0,300),step:'correction',...kept?{sha:kept}:{}},false);
      });
      log({level:'warn',job:'publish',task:id,correction:e instanceof Skipped?e.reason:'patch',detail:e.message.slice(0,300)});
     }
    }
   }
   else if(!pull&&t.patch.trim()){
    // Never a second pull request for an issue Kinetic already has one for (a writer given on the issue
    // while its pull request is open); task_republish with force overrides.
    const dup=force?null:fixedByKinetic(t);
    if(dup)return skip(t,dup);
    // A consolidation (draft_publish supersedes) also credits the writers of the pull requests it replaces,
    // after its own, once per account: read from their commits and verified before anything is written.
    // A consolidation mark (draft_consolidate): its first publication replaces exactly its sources, still at their
    // heads, or nothing is written (a publication started without them is the lead's to start again).
    const replaced=supersededBy(t),marked=t.kind==='issue'?drafts?.publishing(t):null,mark=marked?pinned(db,marked):null;
    const other=unmarked(t);
    if(other)return skip(t,other);
    // A source moved since the mark: skipped, not retried (nothing a retry can change), with the way on.
    if(replaced.length){
     try{people=plus(people,await inherited(inst,t.repo,replaced,mark?{heads:headsOf(mark)}:{}))}
     catch(e){if(e instanceof Moved)return skip(t,new Skipped('consolidation',`${e.message}. ${anew(t.id)}`,true));throw e}
    }
    try{
     const d=draftOf(t);
     // Whichever way this try started (an older hub may have started this publication), nothing is written while an earlier draft's
     // request may still open a pull request (#268).
     const alone=async()=>{
      if(d?.state!=='open')return;
      // Closed or held meanwhile itself: a stop, no failure.
      try{await settleClosed(d)}catch(e){ready();throw e}
      const dup=force?null:fixedByKinetic(t);
      if(dup)throw dup;
     };
     const opened=await openPull(t,inst,people,force,d?await draftLines(d):[],ready,false,alone);
     if(!opened.made)still();
     pull=opened.url;
     const stay=d&&staying(d,as),saved=savePull(t,pull,opened.fresh,opened.scope,opened.sha,opened);
     if(d&&replaced.length)await retire(d,t,opened,saved,replaced,inst,as,stay);
     if(opened.residual){
      detail='**Note:** this is partial work, but its pull request (opened by an earlier attempt) or its branch\'s commit still has a closing keyword for the issue. Reword it before merging, or the issue will close.';
      log({level:'warn',job:'publish',task:id,residual:'partial work, but its pull request or commit from an earlier attempt still closes the issue'});
     }
    }catch(e){
     // Closed (#261), held, or overtaken by a writer or a newer revision (#259), while it was being published: nothing more
     // written, no try counted, no timer (#199). Said to the explicit request that started this try (draft_publish, task_republish; #218), whose
     // answer is this try's, not the hold or the writer seen afterwards.
     if(e instanceof HeldRefused){log({level:'info',job:'publish',task:id,held:e.message.slice(0,300)});return e}
     if(e instanceof Skipped)return skip(t,e,mode!=='explicit');
     if(!(e instanceof PatchError))throw e;
     if(!currentResult(t))return;
     // Its writer was reopened and took another attempt meanwhile: asked for again, not recorded.
     if(revision&&coord.task(id)?.attempts!==row.attempts)
      return overtakenFirst(t)??new HeldRefused('stale',`Task ${id} changed while its revision ${t.revision} was being published (${e.message}): nothing was written. Publish it again`);
     const error=e.message.slice(0,300-rejectedPrefix.length),reason=rejectedPrefix+error;
     const notice='**No pull request:** '+reason;
     store.write(emit=>{
      // A transient failure or reopen may have delivered the output already.
      // In that case add only the rejection, once per attempt.
      if(!reported(t))report(t,notice);
      else if(!eventsOf(db,{subject:String(id),type:'task.patch_rejected'}).some(e=>e.data?.attempt===t.attempts&&e.data.error===error)){
       const room=ensureRoom(emit,store,t);
       emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:notice,mentions:[],...itemOf(room)?{task:id}:{}},false);
      }
      db.update('task',{id},{publish_error:reason});
      emit('task.patch_rejected',String(id),{error,step:'pull_request',attempt:t.attempts},false);
     });
     log({level:'warn',job:'publish',task:id,patch:error});
     return;
    }
   }
   if(!currentResult(t))return;
   store.write(()=>{
    report(t,[pull?`Proposed change: ${pull}`:'',detail].filter(Boolean).join('\n\n'));
    db.update('task',{id},{publish_error:null});
   });
  }catch(e){await fail(String((e as Error)?.message??e),e)}
 }

 // The revision of draft d whose task t publishes it first.
 const revisionOf=(d:Draft,t:{id:number})=>db.get<{n:number}>('draft_revision',{draft:d.id,task:t.id},{order:[['n','desc']],cols:['n']})?.n??null;
 // What GitHub grants the App's installation for repo now (github-app.ts, grants), or null when it does not say.
 async function grantsOf(repo:string){
  const inst=app?installation(repo):null;
  if(inst===null||!app?.grants)return null;
  try{return await app.grants(inst)}catch{return null}
 }
 // Revision n of draft d refused for the App's permissions, and GitHub seen granting other ones since: both known, never inferred.
 async function regranted(d:Draft,n:number){
  const x=deniedAt(db,d,n);
  if(!x?.grants)return false;
  const now=await grantsOf(d.repo);
  return !!now&&!sameGrants(now,x.grants);
 }
 // The automatic tries the first publication of draft d, task t, has used, for the hub's own to go on from (always one left: it
 // comes here only when they are not spent). A skip filled the count (skip), so the last failure says them, unless someone
 // started it over since (draft_publish, task_republish; the hub's own never does).
 function used(d:Draft,t:Task){
  if(!t.publish_error?.startsWith('Skipped ('))return Math.min(t.publish_tries,maxTries-1);
  const failed=eventsOf(db,{subject:String(t.id),type:'task.publish_failed'}).at(-1);
  if(!failed)return 0;
  const over=eventsOf(db,{subject:String(t.id),type:'task.republish'}).some(e=>e.seq>failed.seq)
   ||eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.publishing'}).some(e=>e.seq>failed.seq&&e.data?.task===t.id&&e.data.by?.scope!=='hub');
  return over?0:Math.min(Number(failed.data?.tries??0),maxTries-1);
 }
 // The draft whose first publication task t is, held (draft_hold, kept in pr_hold under the issue's number) or not.
 const draftHeld=(d:Draft)=>db.exists('pr_hold',{repo:d.repo.toLowerCase(),number:d.number});
 const heldFirst=(t:Task)=>{
  const d=t.kind==='issue'&&!t.pull_url?drafts?.publishing(t):null;
  return !!d&&draftHeld(d);
 };
 // Why the hub publishes nothing of draft d by itself: more rounds were refused, and it is not to be published as it is (drafts.ts,
 // handsOff). Not what the lead or an operator asked for since (draft_publish, task_republish), which its timer goes on with. null: no reason.
 // as lead: why the lead's own request does not either (drafts.ts, againstLead).
 const staySaid=(x:Disposition)=>x.choice?decisionSaid(x):'it was refused more rounds, and what becomes of it is undecided';
 const stayed=(d:Draft,as:Asker):HeldRefused|null=>{
  const now=draftById(db,d.id),x=now&&handsOff(db,now);
  if(!x)return null;
  if(as==='lead')return againstLead(db,now)?new HeldRefused('invalid',`The draft of ${d.repo}#${d.number} is not published: ${leadStopped(x)}. Nothing was written`):null;
  const since=gt(x.at??x.since),last=latestRevision(db,d.id)!;
  if(db.find<{data:string}>('event',{subject:`${d.repo}#${d.number}`,type:'draft.publishing',ts:since},{cols:['data']}).map(e=>JSON.parse(e.data))
    .some(e=>e.draft===d.id&&e.revision===last.n&&e.by?.scope!=='hub')
   ||now.pull_task===last.task&&db.exists('event',{subject:String(last.task),type:'task.republish',ts:since}))return null;
  return new HeldRefused('invalid',`The hub does not publish the draft of ${d.repo}#${d.number} by itself: ${staySaid(x)}. draft_publish does it. Nothing was written`);
 };
 // The same as why nothing it was to replace closes (retire).
 const staying=(d:Draft,as?:Asker)=>as&&stayed(d,as)?staySaid(handsOff(db,draftById(db,d.id)!)!):null;
 // A first publication the hub does not go on with by itself: held, or for what was decided of its draft.
 const waitsFirst=(t:Task)=>{
  const d=t.kind==='issue'&&!t.pull_url?drafts?.publishing(t):null;
  return !!d&&(draftHeld(d)||!!stayed(d,'hub'));
 };
 // task_republish of a held draft's first publication (#199), or a later revision's push (#261): nothing was written by this
 // request, after the hold.
 const heldRefusal=(t:{repo:string,number:number},during=false)=>{
  const h=db.get<{by:string,why:string}>('pr_hold',{repo:t.repo.toLowerCase(),number:t.number},{cols:['by','why']});
  return new HeldRefused('invalid',`The draft of ${t.repo}#${t.number} is held${h?` by ${h.by} (${h.why})`:''}${during?' since this try started: it stopped before its next write':''}: `+
   `draft_release it first. Nothing was written${during?' after the hold':''}`);
 };
 // Why draft d was closed (drafts.ts): its issue closed, or its pull request closed or merged.
 const closedWhy=(d:Draft)=>String(eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.closed'}).filter(e=>e.data?.draft===d.id).at(-1)?.data?.why??'closed');
 // The same for a closed draft (#261). For good: the issue reopened begins another draft, and so does the next writer on an issue still
 // open once the draft's pull request is merged or closed (#284).
 const closedRefusal=(d:Draft,during=false)=>{
  const why=closedWhy(d),url=why==='issue closed'?null:draftById(db,d.id)?.pull_url;
  return new HeldRefused('invalid',`The draft of ${d.repo}#${d.number} is closed (${why})${during?' since this try started: it stopped before its next write':''}: `+
   `${url?`its pull request is ${url}, and `:''}nothing more is published from it, ${url?'and the next writer on the issue':'also when the issue is reopened, which'} begins a new draft. Nothing was written${during?' after it closed':''}`);
 };
 // Whether draft d, as it is now, takes no more writes, whichever revision they are for: closed, or held (draft_hold; a hold on
 // its pull request, pr_hold, stops the merge only), or not from the one asking (as, stayed). The refusal, or null.
 const halted=(d:Draft,as?:Asker)=>draftById(db,d.id)?.state==='closed'?closedRefusal(d,true):draftHeld(d)?heldRefusal(d,true):as?stayed(d,as):null;
 // The same for a writer at work on the draft d, or a newer revision than its revision n (#259); why: drafts.ts, overtaken.
 const overtakenRefusal=(d:Draft,n:number,why:string,during=false)=>new HeldRefused('invalid',`Revision ${n} of the draft of ${d.repo}#${d.number} is not published: ${why}. `+
  (during?'The try stopped before its next write: nothing was written after that':'Nothing was written'));
 const overtakenFirst=(t:Task)=>{
  const d=t.kind==='issue'&&!t.pull_url?drafts?.publishing(t):null,n=d?revisionOf(d,t):null,why=d&&n!==null?overtaken(db,d.id,n):null;
  return why?overtakenRefusal(d!,n!,why):null;
 };
 // What a try of task t checks right before each write of a draft's first publication: the draft closed, the hold, a writer, a
 // newer revision.
 // The draft and its revision are those the try started with: a later publication may make another task the draft's.
 const proposable=(t:Task,as?:Asker)=>{
  const d=t.pull_url?null:draftOf(t),n=d?revisionOf(d,t):null;
  return ()=>{
   const stop=d&&halted(d,as);
   if(stop)throw stop;
   const why=d&&n!==null?overtaken(db,d.id,n):null;
   if(why)throw overtakenRefusal(d!,n!,why,true);
  };
 };
 // The draft whose first publication task t is, not held, or null. A held draft's keeps the limits it had (#199).
 const firstOf=(t:Task)=>{
  const d=t.kind==='issue'&&!t.pull_url?drafts?.publishing(t):null;
  return d&&!draftHeld(d)?d:null;
 };
 // A draft's first publication whose last failure was GitHub's for a while (drafts.ts, taskFailure: as recorded, or told by an
 // older hub's error): resumed at each start, past its tries (not while its project is paused), until it is done; its timer
 // stops after them as before.
 const passing=(t:Task)=>!!t.publish_error&&!!firstOf(t)&&taskFailure(db,t.id,t.publish_error)==='transient'&&!(t.publish_tries>=maxTries&&isPaused(db,t.repo));
 // Whether GitHub may still open t's pull request when the list of its branch's is empty (#264): until when the hub waits before
 // it tells the lead (settleMs), and the commits it was asked to open one of. null: it has none for good. A request to open it
 // was sent (task.proposal_sent) and the next thing recorded is not GitHub's refusal of it. What an older hub sent is not
 // recorded (its draft.publishing has no tracked): it was before this one began, unless its own records rule that out (neverSent);
 // its commit is the one its branch had (found), or one it prepared (task.proposal_prepared, Rayforce dev; #268). seen: only the
 // branch told it, which may have moved since that request. sent: a request with no clear answer is on record, not only not ruled out.
 function unanswered(d:Draft,t:Task):{until:number,heads:string[],seen:boolean,sent:boolean}|null{
  const log=db.find<{seq:number,ts:number,type:string,data:string}>('event',{subject:String(t.id),type:oneOf(['task.proposal_sent','task.proposal_refused','task.proposal_prepared','task.publish_skipped'])},
   {order:'seq',cols:['seq','ts','type','data']}).map(e=>({...e,data:JSON.parse(e.data)}));
  // None can come of any request before this (receipt, #261; a newer revision over it, skip).
  const end=log.findLastIndex(e=>e.data.settled===true),since=end<0?0:log[end]!.seq;
  log.splice(0,end+1);
  const asked=log.filter(e=>e.type==='task.proposal_sent'||e.type==='task.proposal_refused');
  const old=!neverSent(d,t,since);
  // The commit a branch had (found) is no request: it counts only while an older hub's records rule none out.
  const open=asked.filter((e,i)=>e.type==='task.proposal_sent'&&(old||e.data.found!==true)&&asked[i+1]?.type!=='task.proposal_refused'),at=open.map(e=>e.ts);
  const told=[...open,...old?log.filter(e=>e.type==='task.proposal_sent'||e.type==='task.proposal_prepared'):[]].filter(e=>sha40(e.data.sha)!==null);
  const heads=[...new Set(told.map(e=>e.data.sha as string))];
  if(!at.length&&old)at.push(began);
  return at.length?{until:Math.max(...at)+settling,heads,seen:told.length>0&&told.every(e=>e.data.found===true),sent:open.some(e=>e.data.found!==true)}:null;
 }
 // Whether the records of an older hub, which did not record its requests, show that none of its tries of t's first publication
 // came to ask for a pull request. Each of its starts must be followed by the one outcome of a try that ends before that request
 // (unsentOutcome, or a refusal of an earlier write for the App's permissions: denialOf), and then by the answer to that start,
 // which only the hub that made the try records: a hub stopped meanwhile leaves none, and what a later one resumed and refused says
 // nothing of what the first had sent. Anything else (no outcome or answer, another failure or outcome) is not known. What this hub
 // starts (tracked) has its requests recorded: not looked at here.
 // since: the event that settled all before it (unanswered), or 0: after one, no start at all is none sent.
 function neverSent(d:Draft,t:Task,since:number):boolean{
  const item=ci(`${d.repo}#${d.number}`),n=revisionOf(d,t),starts=eventsOf(db,{subject:item,type:'draft.publishing'}).filter(e=>e.data?.sha===undefined);
  const failed=eventsOf(db,{subject:String(t.id),type:'task.publish_failed'});
  const denials=eventsOf(db,{subject:item,type:'draft.publish_denied'}).filter(e=>e.data?.task===t.id);
  // A failure is one of a write before the request only as recorded: with no retry timer, which may have tried again with no start of its
  // own, and in the same write (the next event) as the refusal's status and exact path. Its text says nothing (#335).
  const denialOf=(e:{seq:number,data:any})=>e.data?.failure==='denied'&&e.data.retry_at===undefined?denials.find(x=>x.seq===e.seq+1&&
   x.data.draft===d.id&&x.data.revision===n&&x.data.step==='pull_request'&&x.data.status===403&&beforeRequest(t.repo).includes(x.data.path)):undefined;
  const paired=new Set(failed.map(e=>denialOf(e)?.seq));
  // The hub's own answer to a refused try has its error.
  const answersDenied=(e:{seq:number,data:any})=>{
   const last=failed.findLast(x=>x.seq<e.seq);
   return !!last&&!!denialOf(last)&&e.data.error===(deniedPrefix+last.data.error).slice(0,300);
  };
  // s, r: a start (draft_publish or the hub's own, task_republish), t: one of this hub's; o: an outcome before the request, d: a denial
  // before it, x: any other; a: draft_publish's answer, p, q: the hub's own to an o, a d; b: task_republish's.
  const log=[
   ...starts.filter(e=>e.data?.task===t.id).map(e=>({seq:e.seq,is:e.data.tracked===true?'t':'s'})),
   ...eventsOf(db,{subject:String(t.id),type:'task.republish'}).map(e=>({seq:e.seq,is:e.data?.tracked===true?'t':'r'})),
   ...eventsOf(db,{subject:String(t.id),type:oneOf(['task.patch_rejected','task.publish_skipped'])}).filter(e=>e.data?.settled!==true).map(e=>({seq:e.seq,is:unsentOutcome(e)?'o':'x'})),
   ...failed.map(e=>({seq:e.seq,is:denialOf(e)?'d':'x'})),
   ...denials.filter(e=>!paired.has(e.seq)).map(e=>({seq:e.seq,is:'x'})),
   // draft_publish's, or the hub's own: that one also records a refusal before anything starts, which has another error. Neither
   // names its task: it answers the last start on the issue, which may be a new draft's of the same revision number (#268).
   ...eventsOf(db,{subject:item,type:oneOf(['action.draft_publish','action.autopublish'])}).filter(e=>e.data?.revision===n&&e.data.published===false&&starts.findLast(s=>s.seq<e.seq)?.data.task===t.id&&
    (e.type==='action.draft_publish'||e.data.draft===d.id&&/^(?:Patch rejected: |Skipped \(|Denied by GitHub: )/.test(String(e.data.error))))
    .map(e=>({seq:e.seq,is:e.type==='action.draft_publish'?'a':!String(e.data.error).startsWith(deniedPrefix)?'p':answersDenied(e)?'q':'x'})),
   ...eventsOf(db,{subject:String(t.id),type:'action.task_republish'}).filter(e=>e.data?.published===false).map(e=>({seq:e.seq,is:'b'})),
  ].filter(e=>e.seq>since).sort((a,b)=>a.seq-b.seq).map(e=>e.is).join('');
  // Answers before the first are to what was settled.
  return since>0&&/^[abpq]*$/.test(log)||/^[abpq]*(?:so[ap]|sd[aq]|r[od]b|t[odxabpq]*)+$/.test(log);
 }
 // An unanswered request, still not known: looked at once more at the end of its wait, then the lead is told, once.
 function undecided(d:Draft,t:Task,e:Undecided,also:string){
  if(!e.late)return lookAt(d.pull_task??t.id,e.until);
  const n=revisionOf(d,t);
  if(n!==null)store.write(emit=>tellLead(db,store,emit,d,n,unsettledAbout,unsettledNotice(n,branchName(t.id),e.head,{sent:e.sent,gone:e.gone!==null})+also));
 }
 // A look for the pull request of t, which a newer revision waits for, that failed says nothing of it: it is looked for again
 // after as long (settleMs), until GitHub answers. One it will not answer by itself (no permission, not as Kinetic proposed it)
 // is said to the lead, once (tell: not when that is the answer to a draft_publish).
 // For a closed draft (#261) no one is told, unless a new draft of the issue waits for it (#268): once, with the way on.
 // An open draft's looks are its publishing task's, for all its revisions (leftBehind). also: what else is known, for the lead. When
 // they go on failing for as long (unread), the lead is told that too, once, and they go on, a minute apart at least (#272).
 function missed(d:Draft,t:Task,e:unknown,tell:boolean,also=''){
  const final=unfit(e)||e instanceof GitHubError&&failureOf(e)!=='transient';
  if(draftById(db,d.id)?.state==='closed'){
   if(e instanceof Undecided?!e.late:!final)return lookAt(t.id,e instanceof Undecided?e.until:store.now()+settling);
   const n=revisionOf(d,t),open=unanswered(d,t),head=e instanceof Undecided?e.head:open?.heads.at(-1)??null;
   if(n!==null&&liveDraft(db,d.repo,d.number)?.state==='open')
    store.write(emit=>tellLead(db,store,emit,d,n,unsettledClosedAbout,unsettledClosedNotice(n,t.id,branchName(t.id),marker(t.id),head,open?.seen===true,String((e as Error).message).slice(0,600))));
   return;
  }
  if(e instanceof Undecided)return undecided(d,t,e,also);
  const n=revisionOf(d,t);
  if(n===null||e instanceof HeldRefused)return;
  if(!final){
   const since=unread(t),now=store.now(),late=now>=(since??now)+settling,error=String((e as Error)?.message??e).slice(0,300);
   store.write(emit=>{
    if(since===null)emit('task.proposal_unread',String(t.id),{attempt:t.attempts,revision:n,error},false);
    if(late)tellLead(db,store,emit,d,n,unreadAbout,unreadNotice(n,branchName(t.id),error)+also);
   });
   return lookAt(d.pull_task??t.id,late?now+Math.max(settling,60_000):(since??now)+settling);
  }
  if(tell)store.write(emit=>tellLead(db,store,emit,d,n,unlookedAbout,unlookedNotice(n,branchName(t.id),String((e as Error).message).slice(0,300))+also));
 }
 // Found, but not what Kinetic proposed or can take: looking again does not change that.
 const unfit=(e:unknown)=>e instanceof PatchError||e instanceof Skipped||e instanceof Provenance;
 // Since when the looks for what t had sent fail (missed), over restarts too; null: the last one was answered (heard).
 function unread(t:Task){
  const last=db.find<{ts:number,data:string}>('event',{subject:String(t.id),type:'task.proposal_unread'},{order:'seq',cols:['ts','data']}).at(-1);
  return last&&JSON.parse(last.data).answered!==true?last.ts:null;
 }
 const heard=(t:Task)=>{if(unread(t)!==null)store.write(emit=>emit('task.proposal_unread',String(t.id),{attempt:t.attempts,answered:true},false))};
 const branchRef=(t:Task,inst:number)=>call(inst,'GET',`/repos/${t.repo}/git/ref/heads/${branchName(t.id)}`,undefined,[200,404]);
 // What an older hub sent for t: the commit its branch (ref) has, kept for when the branch is gone.
 function sawBranch(t:Proposal,open:{heads:string[]},ref:{status:number,body:unknown}){
  const sha=ref.status===404?null:record(record(ref.body)?.object)?.sha;
  if(!open.heads.length&&typeof sha==='string')store.write(emit=>emit('task.proposal_sent',String(t.id),{attempt:t.attempts,...t.revision!==undefined?{revision:t.revision}:{},sha,found:true},false));
  return typeof sha==='string'?sha:null;
 }
 // GitHub lists no pull request of t, whose requests to open one (open) got no clear answer: returns when none can open any more,
 // its branch (ref, read before that list) being gone and GitHub having none of its commits, but people's own (others). Throws Undecided else.
 async function ruledOut(t:Proposal,open:{until:number,heads:string[],sent:boolean},ref:{status:number,body:unknown},inst:number,others:number[]=[]){
  const branch=branchName(t.id),late=store.now()>=open.until;
  if(ref.status!==404){
   const sha=sawBranch(t,open,ref);
   throw new Undecided(open.until,late,open.heads.at(-1)??sha,open.sent);
  }
  if(!open.heads.length)throw new Undecided(open.until,late,null,open.sent,'its branch is gone and its commit is not known');
  for(const head of open.heads){
   const not=await ofCommit(t,inst,head,others);
   if(not)throw new Undecided(open.until,late,head,open.sent,`its branch is gone and GitHub ${not}`);
  }
 }
 // Why GitHub does not rule out a pull request of t for its commit head, or null when it has none but others.
 async function ofCommit(t:Task,inst:number,head:string,others:number[]=[]){
  const branch=branchName(t.id),of=await call(inst,'GET',`/repos/${t.repo}/commits/${head}/pulls?per_page=100`,undefined,[200,404,422]);
  if(of.status!==200)return `does not find its commit ${head}`;
  return !Array.isArray(of.body)||of.body.length>=100||of.body.some(p=>typeof p?.head?.sha!=='string'||(p.head.sha===head||p.head.ref===branch)&&!others.includes(p.number))?`does not rule one out for its commit ${head}`:null;
 }
 // A pull request the hub was told of (item), but others, whose head is one of these commits: one GitHub accepted, whatever a list says now.
 const toldPull=(repo:string,heads:string[],others:number[]=[])=>heads.length?db.find<{number:number,url:string}>('item',{repo:ci(repo),kind:'pr',head:oneOf(heads)},{cols:['number','url']}).find(i=>!others.includes(i.number))?.url??null:null;
 // GitHub lists no pull request of t, which is about to ask for one: refused for now when an earlier request of t may have opened
 // one (#272). Asked again from the same branch, GitHub refuses a second while the first is open, but not once it is merged or
 // closed. So neither the hub's own record nor GitHub's of the commit, nor, with no commit known, the issue's timeline, may name one.
 // head: what its branch has now, null when it is gone.
 async function notAsked(t:Proposal,inst:number,head:string|null){
  const d=draftOf(t),open=d&&unanswered(d,t),heads=[...new Set([...proposed(t),...open?.heads??[],...head?[head]:[]])];
  const no=(why:string)=>Object.assign(Error(`GitHub lists no pull request of ${branchName(t.id)}, but ${why}: no other is asked for`),{failure:'transient' as const});
  const told=toldPull(t.repo,heads);
  if(told)throw no(`the hub knows of ${told}, which is at the commit Kinetic proposed`);
  if(!open)return;
  for(const sha of heads){
   const not=await ofCommit(t,inst,sha);
   if(not)throw no(`it ${not}`);
  }
  if(heads.length)return;
  // Oldest first, the whole of it: the mention of a late one is on its last page.
  for(let page=1;;page++){
   const line=page<=timelinePages?await call(inst,'GET',`/repos/${t.repo}/issues/${t.number}/timeline?per_page=100&page=${page}`):null;
   if(!Array.isArray(line?.body))throw no('its timeline of the issue cannot be read whole');
   const by=line.body.map(e=>record(record(record(e)?.source)?.issue)).find(i=>i?.pull_request&&String(i.body??'').includes(marker(t.id)));
   if(by)throw no(`the issue's timeline names ${by.html_url??`#${by.number}`}`);
   if(line.body.length<100)return;
  }
 }
 // What the first publication t of draft d, closed since, had sent (#261), reading GitHub only: its pull request, if there is one,
 // is recorded on the draft, which stays closed, whatever became of it since. Nothing is published from it any more, so it need
 // not be as it was proposed. Returns once it is recorded, or none can come; throws while that is not known. What is taken because
 // the branch is gone holds only if it is still gone after all else was read. An older hub's request whose commit no record and no
 // branch tells cannot be ruled out: long after (settleMs from this hub's start), with its branch gone before and after an empty
 // list, a new draft may go on. That proves no refusal, so nothing is recorded: the next look is afresh (#268).
 // Found merged or closed, that is recorded with it, as an open draft's is (savePull; #283, #284). A list that does not say which
 // (pullState) settles nothing (Undecided).
 async function receipt(d:Draft,t:Proposal):Promise<void>{
  const open=unanswered(d,t),inst=app?installation(t.repo):null;
  if(!open)return;
  if(inst===null)throw new Refused('invalid',app?'The project is not registered':'This hub does not act as a GitHub App');
  const due=store.now()>=open.until,ref=await branchRef(t,inst);
  // A list that settles nothing still leaves the commit known: the branch may be gone by the next look.
  const found=await sentPull(t,inst,ref.status===404).catch(e=>{sawBranch(t,open,ref);throw e});
  // Its patch compacted since (retention.ts), the scope it was proposed with is the one the pull request says.
  const scope=found&&await foundScope(t.made||t.patch.trim()?t:{...t,lost:'compacted'},inst,found);
  const unknown=!found&&ref.status===404&&!open.heads.length&&due;
  if(!found&&!unknown)await ruledOut(t,open,ref,inst);
  if(ref.status===404){
   const again=await branchRef(t,inst);
   if(again.status!==404)await ruledOut(t,open,again,inst);
  }
  if(unknown)return;
  if(!found||!scope){
   store.write(emit=>emit('task.proposal_refused',String(t.id),{attempt:t.attempts,settled:true},false));
   return;
  }
  if(coord.task(t.id)?.pull_url)return;
  const head=sha40(record(found.head)?.sha);
  if(pullState(db,t.repo,found).state===null){
   const sha=sawBranch(t,open,ref);
   throw Object.assign(new Undecided(open.until,due,open.heads.at(-1)??sha,open.sent),{message:contradiction(found)});
  }
  // The commit Kinetic proposed, not what someone pushed on it since.
  const sha=head&&open.heads.includes(head)?head:open.heads.at(-1)??head;
  clearTimeout(retries.get(t.id));retries.delete(t.id);
  const saved=savePull(t,found.html_url,false,scope,sha,{from:found});
  const replaced=supersededBy(t);
  if(replaced.length)await retire(d,t,{url:found.html_url,sha,from:found},saved,replaced,inst);
 }
 // A try of a first publication whose draft is closed (#261): what was sent is looked for (receipt), nothing is written to GitHub.
 // While GitHub does not tell, the error stays, and the next look or start goes on. An explicit one is refused, unless its pull
 // request was found. tell: a newer draft of the issue may have waited for this (settleClosed): not at start, which publishes it.
 async function ended(t:Proposal,mode:Mode,tell:boolean):Promise<Outcome>{
  const d=draftOf(t)!;
  let known=true;
  try{await receipt(d,t)}
  catch(e){
   known=false;
   if(!(e instanceof Refused))missed(d,t,e,false);
   log({level:'warn',job:'publish',task:t.id,left:String((e as Error)?.message??e).slice(0,200)});
  }
  const now=coord.task(t.id)!;
  store.write(emit=>{
   if(now.state==='done')report(now,now.pull_url?`Proposed change: ${now.pull_url}`:drafts!.noteFor(now));
   if(known&&now.publish_error)db.update('task',{id:t.id},{publish_error:null,publish_tries:0});
   const live=tell&&known&&mode==='auto'?liveDraft(db,d.repo,d.number):null;
   if(live?.state==='open')emit('draft.settled',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:live.id,task:t.id,revision:latestRevision(db,live.id)!.n},false);
  });
  if(mode==='explicit'&&!now.pull_url)return closedRefusal(d);
 }
 // Before a draft of an issue is first published: what an earlier one, closed since, had sent is settled (#261), so that an issue
 // closed and reopened gets no second pull request. Refused while that is not known, however long ago it was sent (#268): each
 // task that started a publication of a closed draft, whatever a newer revision came to, or its own error or this hub's records say.
 // now: the new draft. Only those before it: closed meanwhile itself, its own running try (run) is not waited for by that try.
 async function settleClosed(now:Draft){
  for(const {d,tasks} of publishers(db.find<Draft>('draft',{repo:ci(now.repo),number:now.number,state:'closed',id:lt(now.id)},{order:'id'})))for(const id of tasks){
   for(let r=running.get(id);r;r=running.get(id))await r.p;
   const row=coord.task(id);
   if(!row||row.pull_url||!unanswered(d,row))continue;
   let error:unknown=null;
   const p=receipt(d,proposal(row)).then(()=>{},e=>{error=e}).finally(()=>running.delete(id));
   running.set(id,{p,mode:'auto',force:false,attempt:row.attempts});
   await p;
   if(error===null)continue;
   missed(d,row,error,false);
   throw Object.assign(new Refused('invalid',`The draft of ${d.repo}#${d.number} is not published yet: it is not known whether GitHub has the pull request of an earlier draft of the issue, closed since (task ${id}, ${branchName(id)}): `+
    `${String((error as Error)?.message??error)}. Nothing was written. Publish it again later`),{failure:'transient' as const});
  }
 }
 // The pull request of t, a first publication of the open draft d, looked for, reading GitHub only: null, there is none. Throws when
 // GitHub cannot tell or the pull request is not the one t proposed. sure: another revision goes on once there is none, so a request
 // that may still be accepted throws too (Undecided): not once its branch is gone, before and after all else was read, as none can
 // open from it then, and GitHub has none, in any state, of the branch nor of its commit. Those people opened from the branch by hand and
 // closed (Others) are none of t's, but say so only once the branch is gone.
 async function probe(d:Draft,t:Proposal,inst:number,sure:boolean):Promise<Opened|null>{
  const open=unanswered(d,t),replaced=supersededBy(t),own=draftPeople(t)??coord.contributors(t.id),was=t.pull_url;
  // Read before the list, which then has one that opened before the branch was deleted.
  const ref=open&&await branchRef(t,inst);
  // Whom its commit credits, as recorded when it was made: what it replaces may have moved since.
  const credited=async()=>creditedIn(t)??plus(own,await inherited(inst,t.repo,replaced));
  let found:Opened,others:number[]=[];
  try{found=await openPull(t.made||t.patch.trim()?t:{...t,lost:'compacted'},inst,replaced.length?credited:own,false,[],()=>{},true)}
  catch(e){
   if(e instanceof Others&&(ref??await branchRef(t,inst)).status===404)others=e.numbers;
   else if(!(e instanceof Unwritten)){
    // A list that settles nothing still leaves the commit known: the branch may be gone by the next look.
    if(open&&(e instanceof Others||!unfit(e)))sawBranch(t,open,ref!);
    throw e;
   }
   const told=was??toldPull(t.repo,[...proposed(t),...open?.heads??[]],others);
   if(told)throw Error(`GitHub lists none, but the hub knows of ${told}`);
   if(open&&sure){
    await ruledOut(t,open,ref!,inst,others);
    const again=await branchRef(t,inst);
    if(again.status!==404)await ruledOut(t,open,again,inst,others);
   }
   return null;
  }
  const sent=proposed(t);
  if(found.sha&&sent.length&&!sent.includes(found.sha))throw new PatchError(`its head is ${found.sha.slice(0,12)}, not ${sent.at(-1)!.slice(0,12)} Kinetic opened it at`);
  return found;
 }
 // The task t as the attempt it made at the first publication of draft d: with the revision it proposed.
 const attemptOf=(d:Draft,t:Task):Proposal=>{
  const r=db.get<Revision>('draft_revision',{draft:d.id,task:t.id},{order:[['n','desc']]});
  return r&&!r.compacted?reviewedAs(t,r):{...t,...r?{revision:r.n,patch:''}:{}};
 };
 // What every revision of an open draft had sent for its first publication, settled before anything is recorded or written for one
 // (#272), so that a draft never has two pull requests, whichever revision, timer, start or request goes on. Under the draft's lock
 // (firstKey). Each attempt is looked at by itself: what one came to says nothing of another. The latest revision's own is looked at
 // here only when that decides something (another's pull request found or not known), or to look alone (look); its publication does it else.
 // - one not known: refused, nothing recorded as published, each that was found kept as evidence (draft.pull_seen);
 // - one pull request, the others ruled out: recorded at its own revision (adopted), and those it replaces close, but those retire
 //   leaves open. The latest's own is its publication's to record, unless look. One closed unmerged gives way to one that is not
 //   (passed). Merged or closed itself, it ends the draft (savePull);
 // - more: refused, each named, none closed: a person decides;
 // - none: the latest may open its own.
 // as: whose this is. What was decided of the draft (stayed) stops them as a hold does, but one merged or closed is recorded, the latest's
 // own too, and what it was to replace stays open (#321).
 // tell: nobody asked, so the lead is told what is refused. cleared: a request that held the draft back is settled now.
 async function reconcile(id:number,inst:number,o:{look?:boolean,tell?:boolean,as?:Asker}={}):Promise<{adopted:Task|null,cleared:boolean,passed:Opened[]}>{
  const d=draftById(db,id);
  if(d?.state!=='open')return {adopted:null,cleared:false,passed:[]};
  const last=latestRevision(db,d.id)!,seen:{t:Proposal,pull:Opened}[]=[],open:{t:Proposal,e:unknown}[]=[];
  const tasks=publishers([d])[0]!.tasks.map(x=>coord.task(x)).filter(t=>t!==null),own=tasks.find(t=>t.id===last.task);
  const look=async(t:Proposal,sure:boolean)=>{
   try{
    const pull=await probe(d,t,inst,sure);
    if(pull)seen.push({t,pull});
    if(pull?.state===null)throw contradicts(pull.from);
    heard(t);
    return !pull;
   }catch(e){
    if(draftById(db,d.id)?.state==='closed')throw closedRefusal(d,true);
    if(e instanceof Undecided||unfit(e))heard(t);
    open.push({t,e});
    return false;
   }
  };
  let cleared=false;
  for(const row of tasks)if(row!==own){
   const t=attemptOf(d,row),asked=!!row.pull_url||unanswered(d,t)!==null;
   if(!asked&&row.id!==d.pull_task||!await look(t,true))continue;
   cleared||=asked;
   if(row.id===d.pull_task){
    clearTimeout(retries.get(t.id));retries.delete(t.id);
    if(!row.publish_error?.startsWith('Skipped (superseded)')||asked)
     skip(t,new Skipped('superseded',`Revision ${last.n} (task ${last.task}) of the draft of ${t.repo}#${t.number} replaced revision ${t.revision}, and GitHub has no pull request of it`),false,true);
   }else store.write(emit=>emit('task.proposal_refused',String(t.id),{attempt:t.attempts,settled:true},false));
  }
  const others=seen.length+open.length>0;
  if(own){
   const t=attemptOf(d,own);
   if(others?!!own.pull_url||unanswered(d,t)!==null:o.look&&own.id===d.pull_task)await look(t,others);
  }
  // What became of each is read again now that all are known, as a webhook may have come meanwhile: from here to what is recorded
  // nothing is awaited. One not known holds the draft back, and is kept as evidence beside the others (#284).
  for(const x of seen){
   x.pull.state=pullState(db,d.repo,x.pull.from).state;
   if(x.pull.state===null&&!open.some(y=>y.t===x.t))open.push({t:x.t,e:contradicts(x.pull.from)});
  }
  const named=(x:{t:Proposal})=>`revision ${x.t.revision} (task ${x.t.id}, ${branchName(x.t.id)})`;
  const live=seen.filter(x=>x.pull.state!=='closed'),one=live.length===1?live[0]!:seen.length===1?seen[0]!:null;
  // One let go beside the one that goes on (passed) too: it may turn out merged after all (mergedBeside).
  if(open.length||seen.length>1)keepSeen(d,open.length||!one?seen:seen.filter(x=>x!==one));
  if(open.length){
   const found=seen.filter(x=>!open.some(y=>y.t===x.t)).map(x=>`${x.pull.url} of ${named(x)}`).join(', ');
   // The latest's own, when nothing else is in question, is its publication's to try again and to tell of.
   if(others)for(const x of open)missed(d,x.t,x.e,o.tell===true,found?` GitHub has ${found}: the hub keeps that as evidence and records nothing as published before this is settled.`:'');
   throw notSettled(d,last.n,open,named,found);
  }
  if(!seen.length)return {adopted:null,cleared,passed:[]};
  if(!one){
   const n=Math.min(...seen.map(x=>x.t.revision??0)),list=seen.map(x=>`${x.pull.url} (${x.pull.state??'state not told'}) of ${named(x)}`).join(' and ');
   store.write(emit=>tellLead(db,store,emit,d,n,severalAbout,severalNotice(list)));
   throw Object.assign(new Refused('invalid',`Revision ${last.n} of the draft of ${d.repo}#${d.number} is not published: GitHub has ${seen.length} pull requests of this draft, ${list}. `+
    'The hub closes none of them and wrote nothing. A person decides which one stays (HUB.md, Left to a person), then draft_publish goes on'),{unsettled:true});
  }
  const {t,pull}=one,replaced=supersededBy(t),stop=o.as?stayed(d,o.as):null,over=stop!==null&&pull.state!=='open';
  if(t.id===own?.id&&(!o.look||!over&&(replaced.length||pinned(db,d))))return {adopted:null,cleared,passed:seen.filter(x=>x!==one).map(x=>x.pull)};
  // Closing what it replaces is a write: held meanwhile, it is looked for again.
  if(replaced.length&&draftHeld(d))throw heldRefusal(d,true);
  if(replaced.length&&stop&&!over)throw stop;
  for(const x of [t.id,d.pull_task!]){clearTimeout(retries.get(x));retries.delete(x)}
  const stay=staying(d,o.as),saved=savePull(t,pull.url,pull.fresh,pull.scope,pull.sha,pull);
  if(replaced.length)await retire(d,t,pull,saved,replaced,inst,o.as,stay);
  return {adopted:t,cleared:true,passed:[]};
 }
 // The pull requests found for revisions of open draft d while another is not settled, or let go beside another's, kept as evidence,
 // once each as it is.
 function keepSeen(d:Draft,seen:{t:Proposal,pull:Opened}[]){
  const had=eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.pull_seen'}).map(e=>e.data);
  store.write(emit=>{
   for(const {t,pull} of seen)if(!had.some(x=>x?.task===t.id&&x.url===pull.url&&x.head===pull.sha&&x.state===pull.state))
    emit('draft.pull_seen',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:t.revision??null,task:t.id,url:pull.url,head:pull.sha,state:pull.state},false);
  });
 }
 // Why nothing more is written for draft d, or null: a pull request of another of its revisions, let go as closed unmerged beside the
 // draft's own (keepSeen), was merged after all, as the hub was told since: before the next write, or long after (#284).
 function mergedBeside(d:Draft):Refused|null{
  const own=draftById(db,d.id)?.pull_url,x=eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.pull_seen'}).map(e=>e.data)
   .find(x=>x?.draft===d.id&&x.url!==own&&pullState(db,d.repo,{html_url:x.url,number:pullOf(x.url)?.number}).state==='merged');
  return x?Object.assign(new Refused('invalid',`${x.url} of revision ${x.revision} (task ${x.task}, ${branchName(x.task)}) was merged, and the draft of ${d.repo}#${d.number} has ${own??'another pull request'} beside it: `+
   `nothing more is written to that one. Close it on GitHub, which ends the draft, and give a writer if the issue still needs work (HUB.md, Left to a person)`),{unsettled:true,beside:true}):null;
 }
 // Why revision n of draft d is not published while what others had sent (open) is not known, or is there but not as proposed.
 function notSettled(d:Draft,n:number,open:{t:Proposal,e:unknown}[],named:(x:{t:Proposal})=>string,found:string):Refused{
  const held=open.find(x=>x.e instanceof HeldRefused)?.e as HeldRefused|undefined;
  if(held)return held;
  const text=(x:{e:unknown})=>String((x.e as Error)?.message??x.e),final=(x:{e:unknown})=>unfit(x.e);
  const x=open.find(final)??open[0]!,rest=open.filter(y=>y!==x).map(y=>` ${final(y)?'Nor can it take over':'Nor is it known whether GitHub has'} that of ${named(y)}: ${text(y)}.`).join('');
  const kept=found?` GitHub has ${found}, which is kept as evidence only.`:'',was=`the pull request of ${named(x)}`;
  // An older hub did not record whom its commit credits (Rayforce dev): read from what it replaces, which may be what changed.
  const from=supersededBy(x.t),other=from.length&&rayforceDev(d.repo,x.t.target??x.t.base)&&!creditedIn(x.t)?` (or ${from.map(y=>`#${y}`).join(', ')}, which it replaces, moved since, and an older hub did not record whom it credited: put that back instead)`:'';
  if(final(x))return Object.assign(new Refused('invalid',`Revision ${n} of the draft of ${d.repo}#${d.number} is not published: GitHub has ${was}, which Kinetic cannot take over: ${text(x)}.${rest}${kept} Nothing was written. `+
   `Put it back as Kinetic opened it${other} and publish again, or have a person settle it (HUB.md, Left to a person)`),{unsettled:true});
  return Object.assign(new Refused('invalid',`Revision ${n} of the draft of ${d.repo}#${d.number} is not published yet: it is not known whether GitHub has ${was}: ${text(x)}.${rest}${kept} Nothing was written. Publish it again later`),
   {failure:'transient' as const,unsettled:true});
 }
 // A draft's first publication no start resumes (its tries used up, or its guarded retry stopped and the draft held since), or one
 // overtaken, or one beside which another revision's is not settled: the pull requests tries may have opened, their answer lost, are
 // looked for and recorded (reconcile). Whatever fails leaves the task as it was, for the next start or draft_publish. Not a
 // consolidation's, as recording it closes the pull requests it replaces, which draft_publish does; unless a newer revision overtook
 // it and the draft is not held, or it was merged or closed under a decision that lets it close none (reconcile). false: not known.
 // tell: the hub may publish the latest revision, which waited for this (draft.settled; pipeline.ts): not at start, which does so itself.
 async function leftBehind(t:Task,tell=false):Promise<boolean>{
  const d=t.kind==='issue'?drafts?.publishing(t):null,inst=app?installation(t.repo):null;
  if(d?.state!=='open'||inst===null||t.pull_url)return true;
  let r:Awaited<ReturnType<typeof reconcile>>;
  try{r=await reconcile(d.id,inst,{look:true,tell:true,as:'hub'})}
  catch(e){
   log({level:'warn',job:'publish',task:t.id,left:String((e as Error)?.message??e).slice(0,200)});
   return false;
  }
  const last=latestRevision(db,d.id)!,now=draftById(db,d.id)!;
  if(tell&&now.state!=='closed'&&(r.adopted?(now.published_rev??0)<last.n:last.task!==t.id||r.cleared))
   store.write(emit=>emit('draft.settled',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,task:r.adopted?.id??t.id,revision:last.n},false));
  return true;
 }
 // Before the latest revision of draft d, never published, goes out over earlier ones (draft_publish, or the hub's own): what they
 // had sent is settled (reconcile), their running tries ended first. Refused, with nothing written, while that is not known.
 function settle(d:Draft,as?:Asker){
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  const inst=installation(d.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  return serial(firstKey(d.id),()=>reconcile(d.id,inst,{tell:as==='hub',as}));
 }
 // Revision n of draft d refused for the App's permissions: recorded with GitHub's status, the path and the grants seen (no
 // body, no token), and said to the lead once per revision with the way on (draft_publish).
 function denied(emit:Parameters<Parameters<Store['write']>[0]>[0],d:Draft,n:number,task:number,step:'pull_request'|'commit',e:GitHubError,grants:Record<string,string>|null){
  emit('draft.publish_denied',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:n,task,step,status:e.status,path:e.path,grants},false);
  tellLead(db,store,emit,d,n,deniedAbout,deniedNotice(n,e.message));
 }
 // What earlier tries left of draft id, at start (pipeline.ts, sweep), reading GitHub only: a publication whose answer was lost
 // recorded (leftBehind, landed), and the lead told of tries spent with no one told (drafts.ts, tellSpent).
 async function recover(id:number){
  const d=draftById(db,id),t=d?.state==='open'&&d.pull_task!==null?coord.task(d.pull_task):null;
  // Also one with no failure recorded that a writer or a newer revision overtook (#259): a try the hub's stop cut off. And one
  // skipped as superseded whose draft no newer revision took over yet: an older hub may not have looked for it (#264).
  const own=!!t&&!t.pull_url&&!running.has(t.id)&&!!(t.publish_error&&!t.publish_error.startsWith('Skipped (superseded)')?usedUp(t)&&!passing(t):overtakenFirst(t));
  // Nor does a start resume it, when it was refused, though an earlier revision's request may have opened one: an older hub made
  // this task the draft's without looking (#272).
  const beside=()=>{const now=draftById(db,id);return now?.state==='open'&&now.pull_task===t!.id&&publishers([now])[0]!.tasks.some(x=>{const o=x===t!.id?null:coord.task(x);return !!o&&(!!o.pull_url||unanswered(now,o)!==null)})};
  if(t&&!own)for(let r=running.get(t.id);r&&beside();r=running.get(t.id))await r.p;
  if(t&&(own||beside()))await publish(t.id,'auto',false,{look:true,start:true});
  const r=await landed(id);
  tellSpent(db,store,id);
  return r;
 }
 // A later revision whose commit reached its branch with the answer lost (pending_sha): recorded at its own revision, reading
 // the branch only, writing nothing (at start, also when its publication is not tried again by itself). recorded: it was;
 // head: the branch's head read when it was not, so the hub's own publication at this start need not read it again (pipeline.ts).
 // A closed draft's too (#261), which stays closed: its branch may be deleted since, so its pull request's head is read as well. A
 // commit in neither, long after it was sent, never landed: its pending_sha is cleared, as nothing sends it again.
 async function landed(id:number):Promise<{recorded:boolean,head?:string}>{
  const no={recorded:false};
  const d=draftById(db,id);
  if(!app||!d||d.state==='open'||!d.pending_sha||d.pending_rev===null||(d.published_rev??0)>=d.pending_rev||d.pull_task===null)return no;
  const inst=installation(d.repo);
  if(inst===null)return no;
  try{
   return await serial(`${d.repo.toLowerCase()}#${d.number}`,async()=>{
    const x=draftById(db,id);
    if(!x||x.pending_sha!==d.pending_sha||x.pending_rev!==d.pending_rev)return no;
    const sha=x.pending_sha!,n=x.pending_rev!,branch=branchName(x.pull_task!);
    // Whether the commit is at head, which GitHub just gave, or under it. One it does not find, or that shares nothing with it, is not.
    const under=async(head:string)=>{
     if(head===sha)return true;
     const cmp=await call(inst,'GET',`/repos/${x.repo}/compare/${sha}...${head}`,undefined,[200,404]);
     return cmp.status===200&&['ahead','identical'].includes(String(record(cmp.body)?.status));
    };
    const ref=await call(inst,'GET',`/repos/${x.repo}/git/ref/heads/${branch}`,undefined,[200,404]),head=record(record(ref.body)?.object)?.sha;
    const on=typeof head==='string'?await under(head):ref.status===404?false:null;
    if(on!==true){
     const no=typeof head==='string'?{recorded:false,head}:{recorded:false};
     if(x.state!=='closed')return no;
     const at=record(record((await call(inst,'GET',`/repos/${x.repo}/pulls/${/\/pull\/(\d+)$/.exec(x.pull_url??'')?.[1]}`,undefined,[200,404])).body)?.head)?.sha;
     const inPull=typeof at==='string'?await under(at):null;
     if(inPull!==true){
      if(on===false&&inPull===false&&store.now()-x.updated_at>=settling){
       store.write(()=>db.update('draft',{id,pending_sha:sha},{pending_sha:null,pending_rev:null,updated_at:store.now()}));
       log({level:'info',job:'publish',draft:id,cleared:`${sha.slice(0,12)}, revision ${n}, never reached ${branch}`});
      }
      return no;
     }
    }
    return store.write(emit=>{
     const y=draftById(db,id);
     if(!y||y.pending_sha!==sha||y.pending_rev!==n)return no;
     db.update('draft',{id},r=>({pushed_sha:sha,pending_sha:null,pending_rev:null,published_rev:Math.max(r.published_rev??0,n),updated_at:store.now()}));
     emit('draft.published',`${y.repo}#${y.number}`,{repo:y.repo,number:y.number,draft:y.id,revision:n,url:`${y.pull_url}/commits/${sha}`,kind:'commit',sha},false);
     return {recorded:true};
    });
   });
  }catch(e){log({level:'warn',job:'publish',draft:id,recover:String((e as Error)?.message??e).slice(0,200)});return no}
 }

 // The line draftLines writes for revision n (a number, or a pattern), with the blank line after it.
 const verdictLine=(n:number|string)=>{
  const one=String.raw`[^\s,()]+ (?:approve|changes|comment|no verdict)(?: \(\[[\w-]+\]\(https://github\.com/[\w-]+\)'s agent\))?`;
  return new RegExp(`^Reviewed inside Kinetic at draft revision ${n}: ${one}(?:, ${one})*\\.\n\n`,'m');
 };
 // The pull request's account of the draft: the verdicts of the roles that ran on the revision it publishes.
 async function draftLines(d:Draft):Promise<string[]>{
  const st=await drafts!.status(d.repo,d.number);
  const current=st?.verdicts.filter(v=>v.current)??[];
  if(!st||!current.length)return [];
  return [`Reviewed inside Kinetic at draft revision ${st.revision}: ${current.map(v=>`${v.role} ${v.verdict??'no verdict'}${v.by?` (${profile(v.by)}'s agent)`:''}`).join(', ')}.`];
 }
 // What a later revision's commit says of its reviews (#312), as the description names only those of the revision that opened
 // the pull request: the verdicts in the status that let this revision out, not those known when the commit is written. Plain
 // text, no mention or link; a result without a verdict is no review. undefined when there is none.
 const reviewLine=(st:DraftStatus)=>{
  const said=st.verdicts.filter(v=>v.current&&v.verdict!==null);
  return said.length?`Reviewed inside Kinetic at draft revision ${st.revision}: ${said.map(v=>`${v.role} ${v.verdict} (${v.by?`${v.by}'s agent, `:''}task ${v.task})`).join(', ')}.`:undefined;
 };
 // A later revision of a published draft: one commit on its pull request's branch whose tree is the draft's
 // base with the revision's whole patch (so a change dropped since an earlier revision is dropped there too),
 // on top of the head Kinetic last wrote. The branch moves only forward and only from that head: work pushed
 // meanwhile is never overwritten. The commit is kept on the draft (pending_sha) before the branch moves, so a
 // retry after a lost answer finds it on the branch instead of writing a second one, even when a newer revision
 // is published first: the earlier one is recorded at its own revision (once) and the newer one goes on top of it,
 // or is refused when someone pushed on top of it meanwhile. The commit credits the writers of the revisions it
 // adds (after published_rev, up to n), not those of revisions published before. review: its reviews (reviewLine), said in it.
 async function pushRevision(d:Draft,n:number,inst:number,as?:Asker,review?:string):Promise<{sha:string,url:string}>{
  const rev=revisionAt(db,d.id,n)!,t=reviewedAs(coord.task(rev.task)!,rev),repo=d.repo,branch=branchName(d.pull_task!),number=Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1]);
  if(!Number.isSafeInteger(number))throw new Refused('invalid','The draft has no pull request');
  const got=await call(inst,'GET',`/repos/${repo}/pulls/${number}`,undefined,[200,404]);
  const pr=got.status===200?record(got.body):null;
  // Closed or held meanwhile: that is why nothing is written, whatever else GitHub says (#261).
  const halt=()=>{const stop=halted(d,as);if(stop)throw stop};
  if(!pr||pr.state!=='open'||pr.merged===true){halt();throw new Refused('invalid',`${d.pull_url} is ${pr?.merged===true?'merged':pr?'closed':'gone'}`)}
  if(record(pr.head)?.ref!==branch)throw new Refused('invalid',`${d.pull_url} is not on ${branch}`);
  const at=async()=>{const r=await call(inst,'GET',`/repos/${repo}/git/ref/heads/${branch}`,undefined,[200,404]);const v=record(record(r.body)?.object)?.sha;return typeof v==='string'?v:null};
  const now=await at();
  if(!now)throw new Refused('invalid',`Branch ${branch} of ${d.pull_url} is gone`);
  const landed=(sha:string,r=n)=>store.write(emit=>{
   db.update('draft',{id:d.id},x=>({pushed_sha:sha,pending_sha:null,pending_rev:null,published_rev:Math.max(x.published_rev??0,r),updated_at:store.now()}));
   const url=`${d.pull_url}/commits/${sha}`;
   emit('draft.published',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:r,url,kind:'commit',sha},false);
   return {sha,url};
  });
  // Whether the pending commit is on the branch: its head, or an ancestor of it. An unavailable comparison
  // says no (the commit is then not recorded, and the branch not moved over it).
  const onBranch=async(sha:string)=>{
   if(now===sha)return true;
   const cmp=await call(inst,'GET',`/repos/${repo}/compare/${sha}...${now}`,undefined,[200,404]);
   return cmp.status===200&&['ahead','identical'].includes(String(record(cmp.body)?.status));
  };
  // An earlier try of this revision whose answer was lost.
  if(d.pending_sha&&d.pending_rev===n&&await onBranch(d.pending_sha))return landed(d.pending_sha);
  // An earlier revision's try whose answer was lost before this newer one was asked for: that revision is
  // published, recorded at its own revision, and this one continues from it (its head, its credit boundary).
  // Recording it authorizes nothing: the check below still refuses unless the branch is exactly at that commit,
  // so work someone pushed on top of it is left alone.
  if(d.pending_sha&&d.pending_rev!==null&&d.pending_rev<n&&await onBranch(d.pending_sha)){
   landed(d.pending_sha,d.pending_rev);
   d=draftById(db,d.id)!;
  }
  // What already landed is recorded above, whoever writes meanwhile. From here on nothing more is written once the draft is closed
  // or held (#261), a writer is at work on it or finished a newer revision (#259), or another revision's pull request was merged
  // beside it (#284): checked now, and right before each write.
  const ready=()=>{
   halt();
   const other=mergedBeside(d);
   if(other)throw other;
   const why=overtaken(db,d.id,n);
   if(why)throw new HeldRefused('stale',`The draft of ${repo}#${d.number} changed while revision ${n} was written: nothing was pushed, as ${why}`);
  };
  ready();
  // Its own scope is not needed here (below), its message is.
  if(outputOf(db,rev)===undefined)throw new PatchError(t.lost!);
  // A metadata-only successor an operator acknowledged on the board for this revision (#166), at this very head, used
  // only by the lead's own draft_publish (lead), never by the hub's publication by itself (autopublish, at start, on a
  // late approval or a release): checked all again (tree, parent, metadata, the pull request's head), the revision goes
  // on top of it. pushed_sha stays the head Kinetic last wrote until the revision's own commit lands.
  let successor:string|null=null;
  const ack=!!d.pushed_sha&&now!==d.pushed_sha&&!!acknowledged(d,n,rev.task,now);
  if(ack&&as==='lead'){
   const s=await successorOf(d,inst,'publish');
   if(s.child!==now||s.revision!==n)throw new Refused('stale',`Branch ${branch} of ${d.pull_url} moved while it was checked; Kinetic does not overwrite work pushed since`);
   successor=s.fingerprint;
  }
  if(d.pushed_sha&&now!==d.pushed_sha&&!successor){
   // Updated with its base (GitHub's "Update branch", item_update_branch): a merge on top of Kinetic's commit.
   // A revision is its own base with its patch, so pushing it would undo that merge: said, not done.
   const c=record((await call(inst,'GET',`/repos/${repo}/git/commits/${now}`,undefined,[200,404])).body);
   const parents=Array.isArray(c?.parents)?c.parents.map((p:any)=>p?.sha):[];
   // Each refusal carries the head it was said of (head): the hub's own publication says it once per head (pipeline.ts).
   const said=(r:Refused)=>Object.assign(r,{head:now});
   if(parents.length===2&&parents[0]===d.pushed_sha)throw said(new Refused('stale',`Branch ${branch} of ${d.pull_url} was updated with its base (merge ${now.slice(0,12)} on top of ${d.pushed_sha.slice(0,12)} Kinetic last wrote). `+
    `A revision is built on the draft's own base, so pushing it would undo that merge. Move the branch back to ${d.pushed_sha.slice(0,12)} and publish again: when the pull request conflicts with ${d.base??'its base branch'}, the hub brings the draft up to date itself`));
   // Acknowledged, and this is not the lead's own draft_publish: said shortly (the hub's refusal is kept to 300 characters).
   if(ack)throw said(new Refused('stale',`Branch ${branch} is at ${now.slice(0,12)}, someone's commit an operator acknowledged for revision ${n}: only the lead's own draft_publish publishes on top of it, never the hub by itself. Nothing was pushed`));
   throw said(new Refused('stale',`Branch ${branch} of ${d.pull_url} is at ${now.slice(0,12)}, not at ${d.pushed_sha.slice(0,12)} Kinetic last wrote: someone pushed meanwhile, and Kinetic does not overwrite it`));
  }
  // Every base Kinetic put on the branch and the one this revision brings must still be on the pull request's target
  // branch (#176, ancestry.ts): checked before the commit is built and again once it is, before anything is recorded or
  // the ref moves. Recording a commit of Kinetic's that already landed (above) writes nothing to GitHub and stays allowed.
  const based=async(f:()=>Promise<void>)=>{
   try{await f()}catch(e){if(e instanceof Ancestry)throw afterCheck(e,new Refused('invalid',`Revision ${n} was not pushed: ${e.message}`));throw e}
  };
  let bases:string[]=[];
  const target=String(pr.base?.ref??''),current=()=>onTarget(reads(inst),repo,target,bases,d.base);
  await based(async()=>{
   const ref=coord.task(d.pull_task!)?.ref??'',put=draftBases(db,d,ref);
   bases=[...put.bases,d.base_ref];
   await current();
   await startsOn(reads(inst),repo,number,put.first,ref);
  });
  const {tree}=await commitAt(inst,repo,d.base_ref);
  const people=coord.draftContributors(d.id,d.published_rev??0,n);
  // The scope is the pull request's: a commit on one that leaves the issue open does not close it either.
  const subject=`${references(t,scopeStored(coord.task(d.pull_task!)!)).subject} (revision ${n})`;
  let message=commitMessage(t,subject,people,undefined,undefined,review);
  if(rayforceDev(repo,d.base)||rayforceDev(repo,pr.base?.ref)){
   const original=coord.task(d.pull_task!)!;
   if(!people.length)throw new PatchError('Rayforce dev: missing revision writer credit');
   const extra=await inheritedOf(original,inst);
   message=squashAppend(d,n,t,pr,await draftCommits(inst,repo,number,pr),extra,undefined,undefined,now,review);
  }
  const {sha:made}=await commit(t,inst,people,reader(inst,repo),now,tree,subject,
   // The draft moved to a newer commit of its base since the branch was last written: the commit merges it, as git merge would.
   revisionAt(db,d.id,d.published_rev??0)?.base_ref===d.base_ref?undefined:d.base_ref,message,ready);
  // Building the commit takes a while (blobs, trees, the commit itself): the branch, its pull request and the draft are
  // read again before anything is recorded or the ref moves (#172). A force:false update only refuses what is not a fast
  // forward, so a branch moved back meanwhile (to pushed_sha under an acknowledged commit, or further) would take the
  // revision and bring back what was removed, and a closed or merged pull request would get it too. Refused as stale,
  // nothing recorded: the commit object stays unreferenced. The pull request and the branch are the last reads of GitHub;
  // what remains is the time from them to the ref update below (no compare-and-swap on GitHub's ref API; each call may
  // first wait for an installation token): see HUB.md.
  const stale=(why:string):never=>{throw new Refused('stale',`${why} while revision ${n} was written: nothing was pushed, and Kinetic does not overwrite work pushed since`)};
  await based(current);
  try{
   // The acknowledged commit, its metadata and every pin of it (the pull request's head too) checked again, as at the
   // start: first, as it reads more of GitHub (the commit, its parent, on Rayforce dev the pull request's commits) after
   // its own look at the branch, which the reads below then repeat last, just before the ref update.
   if(successor!==null){
    const s=await successorOf(draftById(db,d.id)??d,inst,'publish');
    if(s.child!==now||s.revision!==n||s.fingerprint!==successor)stale(`The acknowledged commit on ${branch} of ${d.pull_url} changed`);
   }
   const again=await call(inst,'GET',`/repos/${repo}/pulls/${number}`,undefined,[200,404]);
   const p=again.status===200?record(again.body):null;
   if(!p||p.state!=='open'||p.merged===true)stale(`${d.pull_url} was ${p?.merged===true?'merged':p?'closed':'removed'}`);
   if(record(p!.head)?.ref!==branch)stale(`${d.pull_url} left ${branch}`);
   // Its bases were checked on the target it had then (#176).
   if(String(record(p!.base)?.ref??'')!==target)stale(`${d.pull_url} was moved from ${target} to ${record(p!.base)?.ref??'no branch'}`);
   const head=await at();
   if(head!==now)stale(`Branch ${branch} of ${d.pull_url} moved from ${now.slice(0,12)} to ${head?head.slice(0,12):'nowhere'}`);
  }catch(e){
   if(e instanceof Refused)halt();
   if(e instanceof Refused&&e.code!=='stale'){
    const why=e.message.replace(/\. Nothing was pushed$/,'');
    // GitHub not answering is not a change of the commit: said so, to be tried again.
    stale(why.startsWith('GitHub could not tell')?`The acknowledged commit could not be checked again, try again (${why})`:`The acknowledged commit failed its check again (${why})`);
   }
   throw e;
  }
  // The draft's own pins, read and recorded in one write: no write of Kinetic's own (another push, a credit or breaking
  // commit) settled or prepared meanwhile, the same revision still the one acknowledged, the draft not closed or held, no writer and no newer revision. Run
  // right before the ref update is sent, its token there (call, before): one not sent leaves no pending_sha.
  const pin=()=>store.write(()=>{
   ready();
   const x=draftById(db,d.id);
   if(!x||x.state!=='published'||x.pushed_sha!==d.pushed_sha||x.pending_sha!==d.pending_sha||x.pending_rev!==d.pending_rev||x.published_rev!==d.published_rev)
    stale(`The draft of ${repo}#${d.number} changed`);
   if(successor!==null){
    if(latestRevision(db,d.id)?.n!==n||!acknowledged(x!,n,rev.task,now))stale(`The draft of ${repo}#${d.number} changed`);
    const busy=inFlight(x!,true);
    if(busy)stale(`A write of Kinetic's own appeared on ${branch}`);
   }
   db.update('draft',{id:d.id},{pending_sha:made,pending_rev:n,updated_at:store.now()});
  });
  ready();
  const moved=await call(inst,'PATCH',`/repos/${repo}/git/refs/heads/${branch}`,{sha:made,force:false},[200,201,409,422],undefined,pin);
  if(moved.status===200||moved.status===201||await at()===made)return landed(made);
  throw new Refused('stale',`Branch ${branch} of ${d.pull_url} moved while revision ${n} was written; Kinetic does not overwrite work pushed since`);
 }
 // draft_consolidate (#114): marks an issue's unpublished draft as a consolidation of Kinetic's own open pull requests
 // (sources), each read from GitHub and pinned at its head, before review. Checked as draft_publish checks them
 // (Kinetic's, open, from its task's branch, their credit verifiable: inherited), with nothing written to GitHub. The
 // hub then never publishes the draft by itself; reviews given from now on are told the sources (coordinator), and
 // only they count; draft_publish names exactly them, each still at its head. Marked again with another list or a
 // source at another head: a new mark, and a fresh review. The same list at the same heads: already, nothing recorded.
 // Refused once the draft is published or closed, and while its first publication is in progress.
 async function markConsolidation(repo:string,number:number,supersedes:number[],why:string,by:Record<string,unknown>){
  if(!drafts)throw new Refused('invalid','Drafts are not available');
  const d=liveDraft(db,repo,number);
  if(!d)throw new Refused('not-found',`${repo}#${number} has no draft`);
  if(d.state!=='open')throw new Refused('invalid',`The draft of ${d.repo}#${d.number} is published as ${d.pull_url}: a consolidation is marked before its first publication`);
  const list=[...new Set(supersedes)];
  if(!list.length)throw new Refused('invalid','supersedes names the pull requests the draft consolidates');
  const last=latestRevision(db,d.id)!;
  const t=d.pull_task===last.task?coord.task(last.task):null;
  if(t&&!t.pull_url)throw new Refused('invalid',`The first publication of the draft of ${d.repo}#${d.number} (task ${last.task}) is in progress: its sources were fixed when it started. ${anew(last.task)}`);
  for(const n of list){
   const own=db.get<{id:number,closed_at:number|null,merged_at:number|null}>('task',{pull_url:ci(`https://github.com/${d.repo}/pull/${n}`)},
    {order:[['id','desc']],cols:['id','closed_at','merged_at']});
   if(!own)throw new Refused('invalid',`#${n} is not a pull request Kinetic opened in ${d.repo}: supersedes names Kinetic's own only`);
   if(own.merged_at||own.closed_at)throw new Refused('invalid',`#${n} is already ${own.merged_at?'merged':'closed'}`);
  }
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  const inst=installation(d.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  const before=consolidationOf(db,d.id),seen=new Map<number,string>();
  try{await inherited(inst,d.repo,list,{open:true,seen})}
  catch(e){if(e instanceof Provenance||e instanceof GitHubError)throw new Refused('invalid',e.message);throw e}
  const sources=list.map(n=>({number:n,head:seen.get(n)!}));
  const base={repo:d.repo,number:d.number,draft:d.id};
  return store.write(emit=>{
   const now=draftById(db,d.id),prev=consolidationOf(db,d.id);
   if(!now||now.state!=='open'||prev?.seq!==before?.seq||now.pull_task!==d.pull_task||latestRevision(db,d.id)?.n!==last.n)
    throw new Refused('invalid',`The draft of ${d.repo}#${d.number} changed while its sources were read: nothing was recorded. Mark it again`);
   const key=(x:{number:number,head:string}[])=>x.map(s=>`${s.number}@${s.head}`).sort().join();
   if(prev&&key(prev.sources)===key(sources))return {...base,revision:prev.revision,sources:prev.sources,already:true};
   const after=db.get<{id:number}>('task',{},{order:[['id','desc']],cols:['id']})?.id??0;
   emit('draft.consolidation',`${d.repo}#${d.number}`,{...base,revision:last.n,sources,after_task:after,why,by},false);
   const room=itemRoom(d.repo,d.number);
   createRoom(emit,store,room,false);
   const who=String(by.login??by.token??'someone');
   emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],text:
    `${prev?`Marked again as a consolidation (it was of ${sourceList(prev)})`:'Marked as a consolidation'} by ${who}: the first publication of this draft replaces `+
    `${sources.map(s=>`#${s.number} at ${s.head.slice(0,12)}`).join(', ')}. The hub does not publish it by itself. Reviews given from now on are told these sources, and only they count: `+
    `once one approved the current revision, the lead publishes it with draft_publish supersedes [${list.join(', ')}], refused for another list or a source that moved since. `+
    `Nothing was written to GitHub, and nothing closes before then. Why: ${why}`},false);
   return {...base,revision:last.n,sources,review_needed:true,...prev?{was:prev.sources}:{}};
  });
 }
 // draft_publish: the lead (or an operator) publishes an issue's draft once it is ready (drafts.status):
 // its first publication opens the pull request of the task that wrote the current revision, with the
 // usual publication of that task (retries, credit, scope); a published draft's newer revision goes to
 // its branch as one commit. why is kept with the publication and said in the draft's room.
 // o.lead: the lead's own draft_publish (mcp.ts), the only publication that may go on top of a commit an operator
 // acknowledged on the board (#166); the hub's (autopublish) and any other never does. o.own: the hub's own (pipeline.ts),
 // which goes on from the automatic tries made before (used); asked for by anyone else, they start over.
 async function publishDraft(repo:string,number:number,why:string,by:Record<string,unknown>,supersedes:number[]=[],o:{lead?:boolean,own?:boolean}={}){
  if(!drafts)throw new Refused('invalid','Drafts are not available');
  const asked=liveDraft(db,repo,number),as:Asker|undefined=o.own?'hub':o.lead?'lead':undefined;
  if(asked?.state==='open')await settleClosed(asked);
  let st=await drafts.status(repo,number),d=liveDraft(db,repo,number);
  const none=()=>{
   const last=st&&draftById(db,st.draft);
   return last?.state==='closed'?closedRefusal(last):new Refused('not-found',`${repo}#${number} has no draft`);
  };
  if(!st||!d)throw none();
  // Earlier revisions' first publications (#264), each that ever started one (#272), not only the last: settled before this one goes
  // on, also when it was tried before, once nothing but another pull request for the issue is in the way (those an earlier one
  // replaces close with it). Everything is then read again: this revision goes on the pull request found, or opens its own.
  const n=st.revision,latest=latestRevision(db,d.id)!.task;
  if(d.state==='open'&&publishers([d])[0]!.tasks.some(x=>x!==latest)&&!overtaken(db,d.id,n)&&st.blockers.every(b=>b.kind==='publish-refused'||b.kind==='supersession-invalid'||b.kind.startsWith('fixed-elsewhere'))){
   await settle(d,as);
   st=await drafts.status(repo,number);d=liveDraft(db,repo,number);
   if(!st||!d)throw none();
   const late=overtaken(db,d.id,n);
   if(late)throw overtakenRefusal(d,n,late);
   // Those the pull request found replaced are closed: nothing more to replace. Others are refused below.
   if(d.state==='published'){const was=supersededBy(coord.task(d.pull_task!)!);supersedes=supersedes.filter(x=>!was.includes(x))}
  }
  // Pull requests this consolidation replaces: Kinetic's own, open, in the same repository. They do not
  // block it as fixed-elsewhere; every other blocker does.
  const replaced=[...new Set(supersedes)];
  const last=latestRevision(db,d.id)!;
  // A draft marked as a consolidation (draft_consolidate) goes out first with exactly the sources it pinned, named
  // again here (never filled in, nor by the hub's own publication), each still at its pinned head (checked below).
  const mark=pinned(db,d),going=d.state==='open'&&d.pull_task===last.task&&!coord.task(last.task)?.pull_url;
  if(mark&&!sameSet(replaced,mark.sources.map(s=>s.number)))
   throw new Refused('invalid',`The draft of ${d.repo}#${number} is marked as a consolidation of ${sourceList(mark)} (draft_consolidate): its first publication names exactly those in supersedes`+
    `${replaced.length?`, not ${replaced.map(n=>`#${n}`).join(', ')}`:going?`, also when it is tried again (task ${last.task}): the recorded set is never filled in`:''}. Nothing was written`);
  // A first publication that failed is retried with the pull requests it was recorded to replace: draft_publish
  // again need not name them, and may not name others (its branch's commit already carries their credit).
  if(d.state==='open'&&d.pull_task===last.task){
   const t=coord.task(last.task),was=t&&!t.pull_url?supersededBy(t):[];
   if(was.length&&!replaced.length)replaced.push(...was);
   else if(was.length&&[...was].sort().join()!==[...replaced].sort().join())
    throw new Refused('invalid',`The publication of task ${last.task} in progress replaces ${was.map(n=>`#${n}`).join(', ')}; supersedes cannot change before it opens its pull request`);
  }
  // A refused first publication waits for this: the explicit retry.
  const blocking=st.blockers.filter(b=>b.kind!=='publish-refused'&&!(b.kind==='fixed-elsewhere'&&b.pull_state==='open'&&d.state==='open'
   &&replaced.some(n=>b.pull_url.toLowerCase()===`https://github.com/${d.repo}/pull/${n}`.toLowerCase())));
  const say=(text:string)=>store.write(emit=>{
   const t=coord.task(last.task);
   const room=t?ensureRoom(emit,store,t):itemRoom(d.repo,d.number);
   if(!t)createRoom(emit,store,room,false);
   emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text,mentions:[],...itemOf(room)?{task:last.task}:{}},false);
  });
  // The hub's own retry of a denied first publication, for other grants, refused before it starts (a pull request it replaces
  // was closed): the denial holds on, with the grants seen now, so the same ones do not try it again (drafts.ts, deniedAt).
  const unsent=async(e:Refused)=>{
   if(o.own&&d.state==='open'&&failureOf(e)!=='transient'&&deniedAt(db,d,last.n)){
    const grants=await grantsOf(d.repo);
    if(grants)store.write(emit=>emit('draft.publish_failed',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:last.n,task:last.task,failure:null,kept:true,grants},false));
   }
   return e;
  };
  if(replaced.length&&d.state!=='open')throw new Refused('invalid',`supersedes applies to a draft's first publication; ${d.repo}#${number} is published as ${d.pull_url}`);
  for(const n of replaced){
   const own=db.get<{id:number,closed_at:number|null,merged_at:number|null}>('task',{pull_url:ci(`https://github.com/${d.repo}/pull/${n}`)},
    {order:[['id','desc']],cols:['id','closed_at','merged_at']});
   if(!own)throw new Refused('invalid',`#${n} is not a pull request Kinetic opened in ${d.repo}: supersedes names Kinetic's own only`);
   if(own.merged_at||own.closed_at)throw await unsent(new Refused('invalid',`#${n} is already ${own.merged_at?'merged':'closed'}`));
  }
  if(blocking.length)throw new Refused('invalid',`The draft of ${d.repo}#${number} is not ready at revision ${st.revision}: ${blocking.map(b=>b.detail).join('; ')}`);
  // A writer that started, or finished a newer revision, while the status was read: what it says is of revision st.revision.
  const late=overtaken(db,d.id,st.revision);
  if(late)throw overtakenRefusal(d,st.revision,late);
  const stay=as?stayed(d,as):null;
  if(stay)throw stay;
  // A refused one tried again asks GitHub for a new token: the hub's may be from before the App was granted what it needs.
  const again=refusedPublication(db,d,last)?installation(d.repo):null;
  if(again!==null)app?.renew?.(again);
  if(d.state==='open'){
   // The replaced pull requests' credit is verified before anything is recorded or written, and their heads kept with it.
   const seen=new Map<number,string>();
   if(replaced.length){
    const inst=app?installation(d.repo):null;
    if(inst===null)throw new Refused('invalid',app?'The project is not registered':'This hub does not act as a GitHub App');
    try{await inherited(inst,d.repo,replaced,{seen,...mark?{heads:headsOf(mark)}:{}})}
    catch(e){
     if(e instanceof Moved)throw await unsent(new Refused('invalid',`${e.message}. ${going?anew(last.task):remark}. Nothing was written`));
     if(e instanceof Provenance||e instanceof GitHubError)throw await unsent(Object.assign(new Refused('invalid',e.message),{failure:failureOf(e)}));throw e;
    }
   }
   store.write(emit=>{
    // Marked, marked again or published meanwhile (the reads above wait on GitHub): nothing is recorded.
    const now=draftById(db,d.id);
    if(now?.state==='closed')throw closedRefusal(now);
    if(consolidationOf(db,d.id)?.seq!==mark?.seq||now?.state!=='open')
     throw new Refused('invalid',`The draft of ${d.repo}#${number} ${now?.state!=='open'?'changed':'is marked as a consolidation (again)'} while it was being published: nothing was written. Read draft_status and publish it again`);
    const late=overtaken(db,d.id,last.n);
    if(late)throw overtakenRefusal(d,last.n,late);
    const stay=as?stayed(d,as):null;
    if(stay)throw stay;
    // A correction recorded meanwhile may have retired the line a proposal keeps (#343).
    const unsound=supersessionRefusal(db,now,last);
    if(unsound)throw new Refused('invalid',`The draft of ${d.repo}#${number} is not ready at revision ${last.n}: ${unsound}`);
    db.update('draft',{id:d.id},{pull_task:last.task,updated_at:store.now()});
    emit('draft.publishing',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:last.n,task:last.task,why,by,...replaced.length?{supersedes:replaced,sources:replaced.map(n=>({number:n,head:seen.get(n)}))}:{},tracked:true},false);
   });
   // The task's own publication, from the start: its tries reset, as task_republish does, unless this is the hub's own.
   const id=last.task;
   clearTimeout(retries.get(id));retries.delete(id);
   store.write(()=>db.update('task',{id},{publish_tries:o.own?used(d,coord.task(id)!):0}));
   for(let r=running.get(id);r;r=running.get(id))await r.p;
   const outcome=await publish(id,'explicit',false,{as});
   const n=coord.task(id)!;
   // This try stopped on the closed draft (#261), the hold (#218), a writer or a newer revision (#259) before its next write: refused for that, not
   // answered with an error a try before it left. A write already in flight then is answered with what it got (its error, or
   // its pull request).
   if(outcome)throw outcome;
   if(!n.pull_url)return {repo:d.repo,number,revision:last.n,published:false,task:String(id),...n.publish_error?{error:n.publish_error}:{},...retries.has(id)?{retrying:true}:{}};
   // The replaced pull requests closed after it opened (retire), each with a word pointing at the consolidation.
   const sup=replaced.length?supersession(d.id):null,closed:number[]=sup?.closed??[],failed:NotClosed[]=sup?.failed??[];
   // Found merged or closed already, which ended the draft (savePull).
   const became=n.merged_at!==null?'merged':n.closed_at!==null?'closed':null;
   say(`Draft revision ${last.n} published as ${n.pull_url}${became?`, ${became==='merged'?'merged':'closed unmerged'} already`:''}. Why: ${why}`+(closed.length?` It supersedes ${closed.map(x=>`#${x}`).join(', ')}, closed with a link to it.`:'')
    +(failed.length?` Not closed: ${failed.map(f=>`#${f.number}`).join(', ')} (said to the lead).`:''));
   return {repo:d.repo,number,revision:last.n,published:true,kind:'pull_request',pull_url:n.pull_url,...became?{pull_state:became}:{},task:String(last.task),...replaced.length?{superseded:closed,...failed.length?{not_closed:failed}:{}}:{}};
  }
  if(!app)throw new Refused('invalid','This hub does not act as a GitHub App');
  const inst=installation(d.repo);
  if(inst===null)throw new Refused('invalid','The project is not registered');
  const reviewed=reviewLine(st);
  const done=await serial(`${d.repo.toLowerCase()}#${number}`,async()=>{
   const now=draftById(db,d.id);
   if(now?.state==='closed')throw closedRefusal(now);
   if(now?.state!=='published')throw new Refused('invalid','The draft changed during publication');
   if((now.published_rev??0)>=last.n)return null;
   const at={repo:now.repo,number:now.number,draft:now.id,revision:last.n,task:last.task,...o.lead?{by:'lead'}:{}};
   // A refused one tried again: the refusal is retired before anything is asked of GitHub (it stays in the history), so a hub
   // stopped from here on tries it, or records it, as any interrupted publication (drafts.ts, deniedAt and triedOut).
   const again=!!refusedPublication(db,now,last);
   if(again)store.write(emit=>emit('draft.publish_retry',`${now.repo}#${now.number}`,at,false));
   pushing.add(last.task);
   try{return await pushRevision(now,last.n,inst,as,reviewed)}
   catch(e){
    // Stopped before its next write by the draft closed or held (#261), a writer or a newer revision (#259): no failure.
    if(e instanceof HeldRefused)throw e;
    // Refused for the App's permissions: recorded, and said to the lead once (#198), whoever tried. Any other failure of the
    // push is recorded too, so the latest outcome decides (drafts.ts, deniedAt and triedOut): a lead's retry answered 502
    // after a denial, or whose base check was, is tried again at start as any transient failure. A retry refused by the hub's
    // own checks (the branch gone) says nothing of the refusal before it, which holds on (kept), with the grants seen now: the
    // same ones do not try it again. Not those when someone's commit is on the branch: that is said once per head (pipeline.ts),
    // and the grants are not tried yet.
    const failure=failureOf(e),refusal=e instanceof Refused&&failure!=='transient';
    if(e instanceof Refused&&(e as {beside?:boolean}).beside)store.write(emit=>tellLead(db,store,emit,now,last.n,mergedBesideAbout,mergedBesideNotice(e.message)));
    if(e instanceof GitHubError&&e.why==='denied'){const grants=await grantsOf(d.repo);store.write(emit=>denied(emit,now,last.n,last.task,'commit',e,grants))}
    else if(!refusal||again){
     const grants=refusal&&!('head' in e)?await grantsOf(d.repo):null;
     store.write(emit=>emit('draft.publish_failed',`${now.repo}#${now.number}`,{...at,failure,...refusal?{kept:true}:{},...grants?{grants}:{}},false));
    }
    if(e instanceof GitHubError||e instanceof PatchError||e instanceof Provenance)throw Object.assign(new Refused('invalid',`Revision ${last.n} was not pushed: ${e.message}`),{failure});
    throw Object.assign(e as object,{failure});
   }finally{pushing.delete(last.task)}
  });
  if(!done)return {repo:d.repo,number,revision:last.n,published:true,already:true,pull_url:d.pull_url};
  store.write(emit=>emit('draft.publishing',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:last.n,task:last.task,why,by,sha:done.sha},false));
  say(`Draft revision ${last.n} pushed to ${d.pull_url} as ${done.sha.slice(0,12)}: ${done.url}. Why: ${why}`);
  return {repo:d.repo,number,revision:last.n,published:true,kind:'commit',pull_url:d.pull_url,sha:done.sha,url:done.url};
 }

 // A draft's latest revision merged into the current head of its base branch (pipeline.ts, draft.conflict),
 // three ways, as GitHub merges a pull request: reading only the files it touches. conflicts: where both
 // changed the same place; patch: the result against that head, with markers there. null when the hub
 // cannot tell (no App, no base branch, GitHub not answering). overlap: the revision's paths the head changed too, sorted;
 // upstream: what the head has at them, as digests, so that two heads with the same are told apart from others (#372).
 async function refreshed(d:Draft):Promise<({base_sha:string,overlap?:string[],upstream?:string}&Merged)|null>{
  if(!app||!d.base)return null;
  const inst=installation(d.repo);
  const rev=latestRevision(db,d.id);
  if(inst===null||!rev||!rev.patch.trim())return null;
  try{
   const {sha,tree}=await headTogether(inst,d.repo,d.base);
   if(sha===d.base_ref)return {base_sha:sha,patch:rev.patch,conflicts:[],overlap:[],upstream:''};
   const from=await commitAt(inst,d.repo,d.base_ref,true),read=reader(inst,d.repo,true),overlap=new Map<string,string>();
   const m=await mergePatch(rev.patch,read(from.tree),read(tree),{ours:oursLabel(rev.n),theirs:d.base},overlap);
   const paths=[...overlap.keys()].sort();
   return {base_sha:sha,...m,overlap:paths,upstream:paths.map(p=>`${p}\0${overlap.get(p)}`).join('\n')};
  }catch(e){log({level:'warn',job:'publish',draft:d.id,refreshed:String((e as Error)?.message??e).slice(0,200)});return null}
 }

 // Revision n of a draft compared with the last revision a review approved before it, replayed onto n's base (#364,
 // revision-compare.ts): null when no earlier revision was approved. Whatever fails is said in it (indeterminate), never thrown.
 async function compared(d:Draft,n:number):Promise<Comparison|null>{
  const now=revisionAt(db,d.id,n),ok=now&&approvedBefore(db,d.id,n),was=ok&&revisionAt(db,d.id,ok.revision);
  if(!now||!ok||!was)return null;
  const inst=app?installation(d.repo):null;
  const sides={approved:{revision:was.n,base:was.base_ref??'',tasks:ok.tasks,...ok.more_tasks?{more_tasks:ok.more_tasks}:{},patch:was.patch,compacted:!!was.compacted},current:{revision:now.n,base:now.base_ref??'',patch:now.patch}};
  if(inst===null)return compareRevisions({...sides,trees:()=>Promise.reject(Error(app?'the project is not registered':'this hub does not act as a GitHub App')),descends:async()=>true});
  const read=reader(inst,d.repo,true);
  return compareRevisions({...sides,labels:{ours:oursLabel(was.n),theirs:d.base??'the base branch'},
   trees:async sha=>{const {tree}=await commitAt(inst,d.repo,sha,true);return {read:read(tree),entry:read.entry(tree)}},
   // GitHub's comparison of the two (its second page: no list of files, ancestry.ts): ahead or identical, the new base has the old.
   descends:async(old,next)=>{
    const r=await app!.installationCall(inst,'GET',`/repos/${d.repo}/compare/${old}...${next}?per_page=1&page=2`);
    const status=record(r.body)?.status;
    if(r.status===404&&/no common ancestor/i.test(messageOf(r.body)??''))return false;
    if(r.status!==200||typeof status!=='string')throw Error(`GitHub answered ${r.status} for the comparison of the bases`);
    return status==='ahead'||status==='identical';
   }});
 }

 // Whether a draft's pull request would merge into its base branch as that is now, by the hub's own merge (#332): what blocks it,
 // or null. GitHub's word is of lines alone, and draft.conflict of the draft's latest revision, which may not be published. This
 // is of what is published, at head: the revision Kinetic wrote there, whole; at a head someone else wrote (or of a revision whose
 // patch is not kept any more), the root changelog, which is what GitHub's own merge gets wrong. Not a draft's: null, nothing read.
 // What was found holds for a head and a base commit, so it is worked out once for both: asked again, only the base is read.
 const merges=new Map<string,Promise<string[]>>();
 async function mergeBlocker(repo:string,number:number,head:string,target:string):Promise<{kind:'base-conflict'|'mergeability-unknown',detail:string}|null>{
  const d=db.get<Draft>('draft',{pull_url:ci(`https://github.com/${repo}/pull/${number}`)});
  if(!d)return null;
  const unknown=(why:string)=>({kind:'mergeability-unknown' as const,detail:`the hub could not check that what is published at ${head.slice(0,12)} merges into ${target}: ${why}. Ask again in a moment`});
  const inst=app?installation(d.repo):null;
  if(inst===null)return unknown('the project is not registered');
  try{
   const tip=async()=>{
    const sha=record(record((await call(inst,'GET',`/repos/${d.repo}/git/ref/heads/${target}`)).body)?.object)?.sha;
    if(typeof sha!=='string'||!/^[0-9a-f]{40}$/.test(sha))throw Error(`GitHub did not say where ${target} is`);
    return sha;
   };
   const n=head===d.pushed_sha?d.published_rev:head===d.pending_sha?d.pending_rev:null;
   // A prepared correction head still requires every line until recorded. Once
   // one landed, every later head, a maintainer's too, must keep the correction
   // commit in its history and the surviving footer. Uncorrected drafts keep
   // the changelog-only check for heads Kinetic did not write.
   const preparing=head!==d.pushed_sha&&eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.breaking_prepared'}).some(e=>
    e.data?.draft===d.id&&e.data.parent===d.pushed_sha&&e.data.sha===head&&e.data.replaces);
   if(rayforceDev(d.repo,target)&&d.published_rev&&d.pull_task&&(preparing||breakingCorrections(db,d.id).some(c=>c.sha))){
    const pr=record((await call(inst,'GET',`/repos/${d.repo}/pulls/${number}`)).body);
    if(!pr||pr.head?.sha!==head||pr.base?.ref!==target)return unknown('pull request moved');
    const commits=await draftCommits(inst,d.repo,number,pr);
    const {notes,expected,history,additional}=squashFooter(d,d.published_rev,commits,[]);
    const original=coord.task(d.pull_task)!;
    previewSquash(original,scopeStored(original),pr.title,pr.body,history,notes,expected,additional);
    if(preparing)return unknown('retry draft_breaking to confirm the prepared correction before merging');
   }
   // Once more when the base moved while it was read, never on and on.
   for(let sha=await tip(),again=false;;again=true){
    const key=`${d.id} ${n} ${head} ${target} ${sha}`;
    let found=merges.get(key);
    const fresh=!found;
    if(!found){
     merges.set(key,found=published(d,inst,head,n,target,sha));
     found.catch(()=>{if(merges.get(key)===found)merges.delete(key)});
     if(merges.size>500)merges.delete(merges.keys().next().value!);
    }
    const paths=await found,now=fresh?await tip():sha;
    if(now===sha)return paths.length?{kind:'base-conflict',detail:`${n===null?'what is':`draft revision ${n},`} published at ${head.slice(0,12)} does not merge into ${target} at ${sha.slice(0,12)} by the hub's own merge, whatever GitHub says: `+
     `${paths.slice(0,10).join(', ')}${paths.length>10?` and ${paths.length-10} more`:''}. `+
     // Kinetic publishes no revision over a commit it did not write (publishDraft).
     (n===null&&d.pushed_sha?`Kinetic did not write that commit and publishes no revision over it: correct ${changelog} on the branch by hand, or move the branch back to ${d.pushed_sha.slice(0,12)}`:'It goes once a revision brought up to that base is published')}:null;
    if(again)return unknown(`${target} moved while it was read`);
    sha=now;
   }
  }catch(e){return unknown(String((e as Error)?.message??e).slice(0,200))}
 }
 // The files of what is published at head that do not merge into the commit sha of target. n: the revision Kinetic wrote there.
 async function published(d:Draft,inst:number,head:string,n:number|null,target:string,sha:string):Promise<string[]>{
  const read=reader(inst,d.repo),at=async(c:string)=>read((await commitAt(inst,d.repo,c)).tree);
  const rev=n??d.published_rev,r=rev===null?null:revisionAt(db,d.id,rev),kept=r&&r.patch.trim()&&r.base_ref&&/^[0-9a-f]{40}$/.test(r.base_ref)?{patch:r.patch,base:r.base_ref}:null;
  if(n!==null&&kept)return kept.base===sha?[]:(await mergePatch(kept.patch,await at(kept.base),await at(sha),{ours:oursLabel(n),theirs:target})).conflicts.map(c=>c.path);
  // The commit of the base branch it has: the second page leaves the list of files out (ancestry.ts).
  const merged=record(record((await call(inst,'GET',`/repos/${d.repo}/compare/${sha}...${head}?per_page=1&page=2`)).body)?.merge_base_commit)?.sha;
  if(typeof merged!=='string')throw Error(`GitHub did not say what ${head.slice(0,12)} and ${target} have in common`);
  return await changelogWrong({head:await at(head),merged:await at(merged),next:await at(sha),...kept?{patch:kept.patch,base:await at(kept.base)}:{}})?[changelog]:[];
 }

 const publish=(id:number,mode:Mode='auto',force=false,o:{start?:boolean,look?:boolean,as?:Asker}={})=>{
  const r=running.get(id);
  // A previous attempt can still be waiting on GitHub when the new result arrives.
  if(r&&mode==='first'&&redone(id))return run(id,mode,force);
  if(r)return r.p;
  const attempt=coord.task(id)?.attempts;
  const p=run(id,mode,force,o).finally(()=>running.delete(id));
  running.set(id,{p,mode,force,attempt,as:o.as});
  return p;
 };
 store.listen(e=>{if(e.type==='task.done')void publish(Number(e.subject),'first')});
 // A draft released (draft_release) whose first publication failed and was left to its own retries: one held writes nothing
 // and sets no timer (#199, heldFirst), so its release resumes it once, as its timer would have (its tries, refusals and denial
 // as they are: run). Not while its timer is still to fire; after a try still running (held, it wrote nothing); one that never
 // failed is the pipeline's to publish on the release (pipeline.ts, autopublish). The same when a writer is done with the draft
 // (#259): cancelled, abandoned or finished without a revision, what it stopped is resumed; with a newer revision, only a pull
 // request an earlier try opened is looked for (run). The same when what was decided of the draft stops it no more (stayed).
 async function released(repo:string,number:number){
  const of=()=>{
   const d=liveDraft(db,repo,number),t=d?.state==='open'&&d.pull_task!==null?coord.task(d.pull_task):null;
   return t&&t.kind==='issue'&&!t.pull_url&&drafts?.publishing(t)&&t.publish_error!=null&&!t.publish_error.startsWith('Skipped (')
    &&!t.publish_error.startsWith(deniedPrefix)&&!retries.has(t.id)?t:null;
  };
  let t=of();
  while(t){const r=running.get(t.id);if(!r)break;await r.p;t=of()}
  if(t)await publish(t.id,'auto');
 }
 store.listen(e=>{
  // What an earlier draft had sent is settled (ended): a publication that waited for it goes on (#268).
  let at=(e.type==='draft.released'||e.type==='draft.settled'||e.type==='draft.decided'&&e.data?.choice==='publish'||e.type==='draft.granted'&&e.data?.answer===true)&&typeof e.data?.repo==='string'?{repo:e.data.repo as string,number:Number(e.data.number)}:null;
  if(e.type==='task.done'||e.type==='task.cancelled'||e.type==='task.abandoned'){
   const t=coord.task(Number(e.subject));
   // A project removed from the hub ends its writers too: nothing to resume there.
   if(t&&t.parent===null&&t.kind==='issue'&&t.draft!=null&&isWriter(t.role)&&installation(t.repo)!==null)at={repo:t.repo,number:t.number};
  }
  if(at)void released(at.repo,at.number).catch(x=>log({level:'error',job:'publish',released:String((x as Error)?.message??x).slice(0,300)}));
 });
 const api={
  publish,publishDraft,recover,regranted,creditDraft,breakingDraft,footerDraft,migrationView,previewRetire,retireLines,successorPreview,acknowledgeSuccessor,recordCreditSources,markConsolidation,refreshed,compared,mergeBlocker,
  // drafts.ts (a waived draft's status): the timeline's fixing pull requests, or why they cannot be read.
  async timelineFixes(repo:string,number:number,own:number[]){
   if(!app)throw Error('This hub does not act as a GitHub App');
   const inst=installation(repo);
   if(inst===null)throw Error('The project is not registered');
   const all=await timelineFixes(repo,number,own,inst);
   if(!all)throw Error('GitHub did not answer');
   return all;
  },
  // Resume unfinished publications and look for missing legacy receipts even after a comment.
  pending:()=>{
   const log=receipts(),blank=(p:string)=>p.replace(/^ +| +$/g,'')==='';
   // First publications of drafts that failed, whose task was reopened since: tried on, or looked for while it is at work (#259).
   const again=db.find<{pull_task:number}>('draft',{state:'open',pull_task:notNull},{order:'id',cols:['pull_task']}).map(d=>coord.task(d.pull_task)!)
    .filter(t=>t.pull_url===null&&t.publish_error!==null&&(t.state!=='done'||log.redone(t.id))&&(t.publish_tries<maxTries||passing(t))).map(t=>t.id);
   // Those of closed drafts that asked for a pull request and got no clear answer (#261), whatever became of their task since,
   // each that started a publication, also with no error left on it, as an older hub cleared it once the draft closed (#268).
   const ended=publishers(db.find<Draft>('draft',{state:'closed'},{order:'id'}));
   const open=new Set(db.find<{id:number}>('task',{id:oneOf(ended.flatMap(x=>x.tasks)),pull_url:null},{cols:['id']}).map(t=>t.id));
   const left=ended.flatMap(({d,tasks})=>tasks.filter(id=>open.has(id)&&unanswered(d,coord.task(id)!)!==null));
   return Promise.all([...new Set([...db.find<Task>('task',{state:'done',parent:null},{order:'id',cols:['id','repo','number','kind','attempts','patch','pull_url','published_at',
    'publish_tries','publish_error','correction','correction_sha','corrected_at']}).filter(t=>
    t.publish_tries<maxTries&&log.retried(t)?true
    :t.published_at===null&&passing(t)?true
    :log.redone(t.id)?!log.reported(t)
    :(t.publish_tries<maxTries||(blank(t.patch)&&t.pull_url===null))
     &&((t.published_at===null&&(t.publish_error!==null||!log.reported(t)))||(t.published_at!==null&&t.kind==='pr'&&t.pull_url===null&&t.correction==null&&t.correction_sha==null
      &&t.corrected_at==null&&!blank(t.patch)))).map(t=>t.id),...again,...left])].map(id=>publish(id,'auto',false,{start:true})));
  },
  // Publishes a finished task again from the start (task_republish): reset tries but keep the error until the failed step succeeds.
  // Refused, with the reason, for a task that is not a finished top-level one, or (unless force) whose
  // pull request moved past the head it was done for.
  // o.lead: asked for by the lead, which a person's decision about the draft stops (stayed), also past one that is not.
  async republish(id:number,o:{force?:boolean,lead?:boolean}={}){
   const requested=coord.task(id)?.attempts,as:Asker|undefined=o.lead?'lead':undefined;
   const force=o.force===true;
   const check=()=>{
    const row=coord.task(id);
    if(!row)throw new Refused('not-found',`No task ${id}`);
    const t=proposal(row);
    if(row.attempts!==requested)throw new Refused('invalid',`Task ${id} changed while waiting for publication`);
    if(!delivers(t))throw new Refused('invalid',`Task ${id} is a subtask: its result went to task ${t.parent}, not to GitHub`);
    // A draft revision it wrote is published whatever became of it since (proposal); one at work again is refused below.
    if(t.state!=='done'&&t.revision===undefined)throw new Refused('invalid',`Task ${id} is ${t.state}${t.state==='superseded'?': a newer task for a newer head replaced it':''}; only a finished task is published`);
    // An issue's result goes to GitHub as its draft, when the lead publishes it: not while that is held, nor once it is closed (#261).
    if(drafts&&t.kind==='issue'&&!t.pull_url&&t.patch.trim()&&!drafts.publishing(t)){
     const d=t.draft!=null?draftById(db,t.draft):null;
     if(d?.state==='closed')throw closedRefusal(d);
     if(d&&draftHeld(d))throw heldRefusal(d);
     throw new Refused('invalid',`Task ${id} worked on the draft of ${t.repo}#${t.number}: publish the draft with draft_publish`);
    }
    if(!app&&t.patch.trim())throw new Refused('invalid','This hub does not act as a GitHub App');
    // A held draft's first publication is refused as draft_publish refuses it (#199), before its tries are reset or a try is
    // reported: its tries, error, denial and timer stay as they were.
    if(heldFirst(t))throw heldRefusal(t);
    const first=as&&t.kind==='issue'&&!t.pull_url?drafts?.publishing(t):null,stay=first&&stayed(first,as!);
    if(stay)throw stay;
    // So is one a writer is at work past, or that has a newer revision (#259), also with force. Not one without the sources
    // the draft was marked with since (draft_consolidate): run answers it as that, writing nothing.
    const late=overtakenFirst(t),d=late&&drafts!.publishing(t)!,mark=d&&!writersOn(db,d.id).length?pinned(db,d):null;
    if(late&&!(mark&&!sameSet(supersededBy(t),mark.sources.map(s=>s.number))))throw late;
    if(t.stale_at!==null&&!force){
     const head=db.get<{head:string|null}>('item',{repo:ci(t.repo),number:t.number},{cols:['head']})?.head;
     throw new Refused('stale',`Task ${id} is stale: it was done for ${t.ref.slice(0,12)}, and ${t.repo}#${t.number} moved to ${head?head.slice(0,12):'a newer head'}. Open the work again at the new head, or pass force: true to publish it as it is under the usual correction checks`);
    }
    return t;
   };
   let t=check(),joined:Promise<Outcome>|undefined;
   // Recheck after each wait: another waiter may have started a try. A
   // stronger request must not inherit a non-forced already-applied skip.
   for(let r=running.get(id);r;r=running.get(id)){
    if(r.mode==='explicit'&&r.as===as&&r.attempt===requested&&(r.force||!force)){joined=r.p;break}
    await r.p;
    t=check();
   }
   const was=reported(t)&&!t.publish_error&&!priorCorrection(t)&&!(t.kind==='issue'&&pullMissing(t));
   if(!joined){
    clearTimeout(retries.get(id));retries.delete(id);
    if(!was||pullMissing(t))store.write(emit=>{
     db.update('task',{id},{publish_tries:0});
     emit('task.republish',String(id),{tries:t.publish_tries,...t.publish_error?{error:t.publish_error}:{},...t.revision!==undefined?{tracked:true}:{}},false);
    });
    joined=publish(id,'explicit',force,{as});
   }
   const outcome=await joined;
   const n=coord.task(id)!;
   // Held or overtaken while this try read GitHub: it stopped before its next write (openPull, ready; #218, #259). The error a try before it left is
   // not this request's result. Told by the try itself, never by the hold now: a write in flight when the hold came is answered
   // with its own error or pull request.
   if(outcome)throw outcome;
   if(!currentResult(t))throw new Refused('invalid',`Task ${id} changed during publication`);
   return {task:String(id),published:reported({...n,attempts:t.attempts})&&!n.publish_error,already:was,pull_url:n.pull_url,comment_url:n.comment_url,...n.publish_error?{error:n.publish_error}:{},
    ...n.publish_error?.startsWith(rejectedPrefix)?{rejected:n.publish_error.slice(rejectedPrefix.length)}:{},
    ...n.publish_error?.startsWith('Skipped (')?{skipped:/^Skipped \(([^)]+)\)/.exec(n.publish_error)![1]}:{},
    ...retries.has(id)?{retrying:true}:{},...n.stale_at!==null?{stale:true}:{}};
  },
  publishing:(task:number)=>running.has(task)||pushing.has(task),
  idle:()=>Promise.all([...running.values()].map(r=>r.p)),
  stop(){stopped=true;for(const t of retries.values())clearTimeout(t);retries.clear()},
 };
 return api;
}
