import {Refused,type Task} from './coordinator';
import {draftEvents} from './kept-events';
import {ci,gt,ne,noneOf,notNull,oneOf,type Rdb,type Where} from './rdb';
import {createRoom,itemRoom} from './rooms';
import {isWriter} from './rules';
import {evidenceSaid} from './quality';
import {scopeOf} from './scope';
import type {Store} from './store';

// Another of Kinetic's pull requests (open or merged) that fixes an issue: one issue, one pull request
// (HUB.md, Publishing). Partial work (task.scope docs, tests, docs-tests or part, written when its pull
// request was opened) does not fix the issue; null is a pull request from before scopes, which said
// "Fixes #N" and is taken as a fix (legacy) until an operator corrects it (correctScope). A closed
// pull request fixes nothing. The one predicate for draft_status (drafts.ts) and the publication's own
// check (publish.ts): every match, merged ones first. except: the tasks asking (the draft's own).
export type FixingPull={task:number,pull_url:string,state:'open'|'merged',scope:'fix'|'legacy',moved?:string};
export function fixingPulls(db:Rdb,repo:string,number:number,except:number[]):FixingPull[]{
 const ids=except.filter(Number.isSafeInteger);
 return db.find<{id:number,pull_url:string,merged_at:number|null,scope:string|null}>('task',{repo:ci(repo),number,kind:'issue',parent:null,
  ...ids.length?{id:noneOf(ids)}:{},pull_url:notNull,closed_at:null},{order:[['id','desc']],cols:['id','pull_url','merged_at','scope']})
  .map(r=>({...r,moved:r.scope==='part'?movedSince(db,r):null}))
  .filter(r=>r.scope===null||r.scope==='fix'||r.moved!==null).sort((a,b)=>Number(a.merged_at===null)-Number(b.merged_at===null))
  .map(r=>({task:r.id,pull_url:r.pull_url,state:r.merged_at?'merged':'open',scope:r.scope==='fix'?'fix':'legacy',...r.moved!==null?{moved:r.moved}:{}}));
}
// A legacy pull request corrected after corrections were pushed to it (issue #118) is partial work at the head
// the operator pinned only: once its head is another (a later push, or a merge at another head), it is a legacy
// one again (scope legacy, moved: the pinned head). Null while it holds, and for any other record. So is one opened as a
// fix that draft_scope settled as partial (#310): its decision was made at a head too.
function movedSince(db:Rdb,t:{id:number,pull_url:string}):string|null{
 const settled=eventsOf(db,'draft.scope_settled').filter(e=>e.pull_url===t.pull_url).at(-1);
 const pin=settled?.published==='fix'&&settled.scope==='partial'?settled:eventsOf(db,'task.scope_corrected',String(t.id)).at(-1);
 if(typeof pin?.head!=='string')return null;
 const pull=pullOf(t.pull_url);
 const now=pull&&db.get<{head:string|null}>('item',{repo:ci(pull.repo),number:pull.number},{cols:['head']})?.head;
 return now===pin.head?null:pin.head;
}
export const describeFixing=(p:FixingPull)=>`task ${p.task}'s pull request ${p.pull_url} (${p.state}, ${p.scope==='legacy'?'legacy, no scope':'scope fix'}${p.moved?`; recorded as part at ${p.moved.slice(0,12)}, its head moved since`:''})`;
// The short form for a list of several: #N when the pull request is in the issue's repository (the full URL
// otherwise), its task, open or merged, legacy or fix. The list is stored whole (publish.ts, skip): an
// operator corrects records one by one from it, so none may be cut off.
export function listFixing(repo:string,all:FixingPull[]){
 const short=(p:FixingPull)=>{
  const m=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i.exec(p.pull_url);
  return m&&m[1]!.toLowerCase()===repo.toLowerCase()?`#${m[2]}`:p.pull_url;
 };
 return all.map(p=>`${short(p)} (task ${p.task}, ${p.state}, ${p.scope}${p.moved?`, moved since part at ${p.moved.slice(0,12)}`:''})`).join('; ');
}

// task_scope_correct (operator tokens only): a legacy pull request (task.scope null, read as a fix) that a
// person confirmed is partial work gets the partial scope it has, so it no longer blocks the issue's
// draft. Compare-and-set on scope null and the pull request the operator names; refused, with nothing
// written, for a task whose scope is set (fix included), whose patch reads as a fix (scopeOf), whose pull
// request is closed, has corrections pushed to it or a writer still working on it. A patch that changes code
// (scopeOf reads it as a fix) is recorded only as part, which a person confirmed: never as tests or docs. The scope, a private task.scope_corrected, the action
// audit and a note in the issue's room are one write; nothing goes to GitHub, and the task's pull request,
// credit, draft and branch stay as they are. The publication's checks run as usual afterwards.
//
// Corrected since (issue #118): what a pull request with corrections pushed to it does now is not what its task
// wrote, so its patch says nothing. An operator who reviewed the whole corrected pull request records it as part
// with head (its current head while open, its merged head once merged, as the hub has it: item.head) and review
// (a done, current review task on that pull request at exactly that head, approving with RAN or CHECKED evidence,
// given after the last correction). Refused, nothing written, on anything else: another head, no such review, a
// stale one, one at another ref, asking for changes or without evidence, a correction pending, a writer working,
// a scope other than part, the pull request or the issue closed. The record is pinned to that head: once the pull
// request's head moves (fixingPulls, movedSince) it blocks again as legacy. The audit adds head, review and mode
// (open or merged). Once moved, it is recorded again the same way at its new head (from part). A record without
// corrections is corrected exactly as before; head and review are for these.
export const correctableScopes=['tests','docs','docs-tests','part'] as const;
export type CorrectableScope=typeof correctableScopes[number];
const eventsOf=(db:Rdb,type:string,subject?:string)=>readEvents(db,subject===undefined?{type}:{type,subject})
 .map(e=>JSON.parse(e.data) as Record<string,any>);
export const pullOf=(url:string)=>{
 const m=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i.exec(url);
 return m?{repo:m[1]!,number:Number(m[2])}:null;
};
type Ask={task:number,pull_url:string,scope:CorrectableScope,head?:string,review?:number};
export type ScopePin={head:string,review:number,mode:'open'|'merged'};
// What was pushed to a task's pull request since it was opened: corrections by writers on it (pushed, or
// prepared and pending) and commits of a draft published as it (pushed, or pending). last: when the latest landed.
function correctionsOf(db:Rdb,pull_url:string){
 const pull=pullOf(pull_url);
 const rows=pull===null?[]:db.find<{id:number,correction_sha:string|null,corrected_at:number|null,correction:string|null}>('task',{repo:ci(pull.repo),number:pull.number,kind:'pr'},
  {order:'id',cols:['id','correction_sha','corrected_at','correction']}).filter(r=>r.correction_sha!==null||r.corrected_at!==null||r.correction==='pushed');
 const drafts=db.find<{id:number,pending_sha:string|null}>('draft',{pull_url:ci(pull_url)},{order:'id',cols:['id','pending_sha']});
 const ids=new Set(drafts.map(d=>d.id));
 const commits=db.find<{seq:number,ts:number,data:string}>('event',{type:'draft.published'},{order:'seq',cols:['seq','ts','data']})
  .filter(e=>{const d=JSON.parse(e.data);return ids.has(d?.draft)&&d.kind==='commit'});
 const pushed=rows.some(r=>r.corrected_at!==null||r.correction==='pushed')||commits.length>0;
 const pending=rows.some(r=>r.corrected_at===null&&r.correction==='pending')||drafts.some(d=>d.pending_sha!==null);
 const last=Math.max(0,...rows.map(r=>r.corrected_at??0),...commits.map(e=>e.ts));
 return {rows,drafts,commits:commits.map(e=>e.seq),pushed,pending,any:rows.length>0||commits.length>0||drafts.some(d=>d.pending_sha!==null),last};
}
/** What a lead's proposal is checked against again at approval (proposals.ts): the pull request's head as the hub
 * has it, what was pushed to it, and the review named; any change since makes the approval stale. */
export function scopeState(db:Rdb,a:{pull_url:string,review?:number}):string{
 const pull=pullOf(a.pull_url);
 const item=pull&&db.get<{head:string|null,state:string,merged:number}>('item',{repo:ci(pull.repo),number:pull.number},{cols:['head','state','merged']});
 const c=correctionsOf(db,a.pull_url);
 const review=a.review===undefined?null:db.get('task',{id:a.review},{cols:['id','state','stale_at','verdict','ref','ended_at']})??'missing';
 return JSON.stringify({head:item?.head??null,state:item?.state??null,merged:item?.merged??null,corrections:c.rows,drafts:c.drafts,commits:c.commits,review});
}
/** The task whose scope may be corrected, or Refused with why: what correctScope checks, also before a lead's proposal (proposals.ts). */
export function scopeCorrectable(db:Rdb,a:Ask):Task{return scopeCorrection(db,a).t}
export function scopeCorrection(db:Rdb,a:Ask):{t:Task,pin:ScopePin|null}{
  const t=db.get<Task>('task',{id:a.task});
  if(!t)throw new Refused('not-found',`No task ${a.task}`);
  if(t.kind!=='issue'||t.parent!==null)throw new Refused('invalid',`Task ${t.id} is not a top-level task on an issue: only an issue's pull request has a scope`);
  if(!t.pull_url)throw new Refused('invalid',`Task ${t.id} has no pull request`);
  if(t.pull_url.toLowerCase()!==a.pull_url.toLowerCase())throw new Refused('stale',`Task ${t.id}'s pull request is ${t.pull_url}, not ${a.pull_url}: nothing written`);
  // Recorded as part at a head the pull request has moved past (movedSince): blocking again, recorded again at its new head.
  const repin=t.scope==='part'&&(a.head!==undefined||a.review!==undefined)&&movedSince(db,{id:t.id,pull_url:t.pull_url})!==null;
  if(t.scope!=null&&!repin){
   const e=eventsOf(db,'task.scope_corrected',String(t.id)).at(-1);
   if(e){
    throw new Refused('stale',`Task ${t.id}'s scope changed meanwhile: it was corrected to ${t.scope} by ${String(e.by?.token??'an operator')}; nothing written`);
   }
   throw new Refused('invalid',`Task ${t.id}'s scope is ${t.scope}, stored when its pull request was opened: only a legacy pull request (no scope) is corrected; nothing written`);
  }
  if(t.closed_at!==null)throw new Refused('invalid',`${t.pull_url} is closed: it fixes nothing and blocks nothing; nothing written`);
  const pull=pullOf(t.pull_url);
  const c=correctionsOf(db,t.pull_url);
  const pinned=a.head!==undefined||a.review!==undefined;
  if(!c.any){
   if(pinned)throw new Refused('invalid',`${t.pull_url} has no corrections pushed to it: it is corrected from what task ${t.id} wrote, without head and review; nothing written`);
   // A person confirmed it does part of what the issue asks; the paths cannot say so, but they do say it is not tests or docs alone.
   if(a.scope!=='part'&&t.patch.trim()&&!scopeOf(t).partial)throw new Refused('invalid',`Task ${t.id}'s patch reads as a fix (it changes more than documentation or tests, and its report does not say SCOPE: partial): it is recorded as part, not ${a.scope}; nothing written`);
  }else{
   if(a.head===undefined||a.review===undefined)throw new Refused('invalid',`${t.pull_url} has corrections pushed to it since it was opened: what it does now is not what task ${t.id} wrote; `+
    `nothing written. An operator who reviewed the whole corrected pull request records it as part with head (its current or merged head) and review (an approving review at that head)`);
   if(c.pending)throw new Refused('invalid',`A correction of ${t.pull_url} is pending (prepared, not pushed yet): try again once it is pushed and reviewed; nothing written`);
   if(a.scope!=='part')throw new Refused('invalid',`${t.pull_url} has corrections pushed to it: it is recorded as part (what its reviewed head does), not ${a.scope}; nothing written`);
  }
  // A writer still working on the pull request may push a correction after this one is recorded.
  const writing=pull===null?undefined:db.find<{id:number,role:string}>('task',{repo:ci(pull.repo),number:pull.number,kind:'pr',state:oneOf(['open','assigned','waiting'])},
   {order:'id',cols:['id','role']}).find(w=>isWriter(w.role));
  if(writing)throw new Refused('invalid',`Task ${writing.id}, a writer on ${t.pull_url}, is still working and may push a correction: try again once it is done; nothing written`);
  if(!c.any)return {t,pin:null};
  const issue=db.get<{state:string}>('item',{repo:ci(t.repo),number:t.number},{cols:['state']});
  if(issue?.state==='closed')throw new Refused('invalid',`${t.repo}#${t.number} is closed; nothing written`);
  const item=pull&&db.get<{head:string|null,state:string,merged:number}>('item',{repo:ci(pull.repo),number:pull.number},{cols:['head','state','merged']});
  if(!item?.head)throw new Refused('invalid',`The hub has no head recorded for ${t.pull_url}: the head cannot be checked; nothing written`);
  const mode=t.merged_at!==null||item.merged?'merged':'open';
  if(mode==='open'&&item.state!=='open')throw new Refused('invalid',`${t.pull_url} is ${item.state} on GitHub; nothing written`);
  if(item.head!==a.head)throw new Refused('stale',`${t.pull_url}'s ${mode==='merged'?'merged ':''}head is ${item.head}, not ${a.head}: review the pull request at its head; nothing written`);
  const r=db.get<Task>('task',{id:a.review!});
  const at=`review task ${a.review}`;
  if(!r)throw new Refused('not-found',`No task ${a.review}: name the review of ${t.pull_url} at ${a.head}; nothing written`);
  if(r.kind!=='pr'||r.repo.toLowerCase()!==pull!.repo.toLowerCase()||r.number!==pull!.number)throw new Refused('invalid',`Task ${r.id} is not on ${t.pull_url}; nothing written`);
  if(isWriter(r.role))throw new Refused('invalid',`Task ${r.id} is a writer (${r.role}), not a review; nothing written`);
  if(r.state!=='done')throw new Refused('invalid',`The ${at} is ${r.state}, not done; nothing written`);
  if(r.stale_at!==null)throw new Refused('stale',`The ${at} is stale (done for an older head); nothing written`);
  if(r.ref!==a.head)throw new Refused('invalid',`The ${at} ran at ${r.ref}, not ${a.head}; nothing written`);
  if(r.verdict!=='approve')throw new Refused('invalid',`The ${at} does not approve (${r.verdict==='changes'?'it asks for changes':`verdict ${r.verdict??'missing'}`}); nothing written`);
  if(!evidenceSaid(r.output))throw new Refused('invalid',`The ${at} approves without saying what it ran or checked (RAN: or CHECKED:); nothing written`);
  if(r.created_at<c.last)throw new Refused('stale',`The ${at} was given before the last correction of ${t.pull_url}; nothing written`);
  return {t,pin:{head:a.head!,review:r.id,mode}};
}
export function correctScope(store:Store,a:Ask&{why:string,by:Record<string,unknown>,expect?:string}){
 const {db}=store;
 return store.write(emit=>{
  // A lead's proposal approved: the pull request, its corrections and its review as they were when it was proposed.
  if(a.expect!==undefined&&scopeState(db,a)!==a.expect)throw new Refused('stale',`${a.pull_url}'s head, its corrections or its review changed since it was proposed; nothing written`);
  const {t,pin}=scopeCorrection(db,a);
  const set=db.update('task',{id:t.id,scope:t.scope??null,pull_url:t.pull_url,closed_at:null},{scope:a.scope});
  if(set!==1)throw new Refused('stale',`Task ${t.id} changed meanwhile; nothing written`);
  const data={task:String(t.id),repo:t.repo,number:t.number,pull_url:t.pull_url,from:t.scope??null,to:a.scope,...pin?{head:pin.head,review:String(pin.review),mode:pin.mode}:{},why:a.why,by:a.by};
  emit('task.scope_corrected',String(t.id),data,false);
  emit('action.task_scope_correct',String(t.id),data,false);
  const room=itemRoom(t.repo,t.number);
  createRoom(emit,store,room,false);
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],task:t.id,
   text:`Task ${t.id}'s pull request ${t.pull_url} is recorded as partial work (${a.scope}), not a fix of ${t.repo}#${t.number}, corrected by ${String(a.by.login??a.by.token??'an operator')}${a.by.proposed?`, as the lead (${String(a.by.proposed)}) proposed`:''}. `+
    (pin?`It has corrections pushed to it: this holds for its ${pin.mode} head ${pin.head}, as review task ${pin.review} approved it; if its head moves, it blocks again. `:'')+
    `Nothing changed on GitHub; it no longer blocks publishing a fix of the issue.\n\nWhy: ${a.why}`},false);
  return {task:String(t.id),pull_url:t.pull_url,from:t.scope??null,to:a.scope,...pin?{head:pin.head,review:String(pin.review),mode:pin.mode}:{},remaining:fixingPulls(db,t.repo,t.number,[]).map(p=>({...p,task:String(p.task)}))};
 });
}

// Reopened after a fix (issue #108, HUB.md, Fixed elsewhere): a Kinetic pull request that fixed the issue was
// merged, then the issue was reopened with a new goal, and a new draft does what is asked now. The merged pull
// request stays a fix (its task's scope, merged_at, pull_url and credit are not touched); an operator (or a lead
// proposal an operator approves) waives it for that one draft, after this reopen: draft_waive {task, pull_url, why}.
// The evidence is the hub's own: its earliest record of the merge (mergesOf) and the issue's item.opened (action reopened)
// after it, by sequence, with no item.closed since. When that record is only the merge found by the recovery of a lost
// publication (found, #283) and the reopen came before it, which came first is not known: refused, and another reopen counts.
// A waiver holds for that draft across its revisions while that reopen is the issue's latest; another close or reopen ends it (and the draft, which closes with the issue). It covers that one pull
// request only: open fixes, other merged ones, pull requests on GitHub's timeline and every other blocker stay;
// each revision still needs its required approvals, given after the reopen (drafts.ts). One waiver per draft and
// reopen. One write: a private draft.waived, the action.draft_waive audit and a note in the issue's room.
//
// draft.waived  subject OWNER/REPO#N, data {repo, number, draft, task, pull_url, merged {seq, ts, at, found?}, reopened {seq, ts, by}, why, by}
type Seen={seq:number,ts:number,data:Record<string,any>};
const readEvents=(db:Rdb,where:Where)=>draftEvents(db,where)??db.find<{seq:number,ts:number,data:string}>('event',where,{order:'seq',cols:['seq','ts','data']});
const seen=(db:Rdb,where:Where):Seen[]=>readEvents(db,where)
 .map(e=>({seq:e.seq,ts:e.ts,data:JSON.parse(e.data) as Record<string,any>}));
export type ReopenWaiver={repo:string,number:number,draft:number,task:string,pull_url:string,merged:{seq:number,ts:number,at:number,found?:true},
 reopened:{seq:number,ts:number,by:string|null},why:string,by:Record<string,unknown>};
// The issue's latest reopen as the hub recorded it, and whether it was closed since; null when never reopened.
export function lastReopen(db:Rdb,repo:string,number:number):{seq:number,ts:number,by:string|null,closed:boolean}|null{
 const subject=ci(`${repo}#${number}`);
 const r=seen(db,{type:'item.opened',subject}).filter(e=>e.data.action==='reopened'&&e.data.kind==='issue').at(-1);
 if(!r)return null;
 const closed=seen(db,{type:'item.closed',subject,seq:gt(r.seq)}).some(e=>e.data.kind==='issue');
 return {seq:r.seq,ts:r.ts,by:typeof r.data.by==='string'?r.data.by:null,closed};
}
// The hub's records of the merge of a pull request, in the order it wrote them (#283). A pull request merges once, so the first
// is the one that says before what it merged. mergeTold: the webhook's own (item.closed), also of a pull request no task had yet.
// mergeResults: the task's result.merged, but one that names another pull request. closeResults: its result.closed, the same way.
export const mergeTold=(db:Rdb,repo:string,number:number)=>seen(db,{type:'item.closed',subject:ci(`${repo}#${number}`)}).filter(e=>e.data.kind==='pr'&&e.data.merged===true);
type Pulled={id:number,pull_url:string|null};
export const mergeResults=(db:Rdb,t:Pulled)=>resultsOf(db,t,'result.merged');
export const closeResults=(db:Rdb,t:Pulled)=>resultsOf(db,t,'result.closed');
function resultsOf(db:Rdb,t:Pulled,type:string):Seen[]{
 const pull=pullOf(t.pull_url??'');
 return seen(db,{type,subject:String(t.id)}).filter(e=>!pull||e.data.number===undefined||e.data.number===pull.number&&same(e.data.repo,pull.repo));
}
function mergesOf(db:Rdb,t:Pulled):Seen[]{
 const pull=pullOf(t.pull_url??'');
 return [...mergeResults(db,t),...pull?mergeTold(db,pull.repo,pull.number):[]].sort((a,b)=>a.seq-b.seq);
}
const same=(a:string|null|undefined,b:string|null|undefined)=>!!a&&!!b&&a.toLowerCase()===b.toLowerCase();
// The waiver in force for a draft, or null: the latest draft.waived for it, its draft still unpublished, the
// reopen it names still the issue's latest and not closed since, and the merge it names one of the task's (mergesOf; any, as an
// older hub named the last result.merged).
export function reopenWaiver(db:Rdb,d:{id:number,repo:string,number:number,state:string}):ReopenWaiver|null{
 if(d.state!=='open')return null;
 const w=seen(db,{type:'draft.waived',subject:ci(`${d.repo}#${d.number}`)}).filter(e=>e.data.draft===d.id).at(-1)?.data as ReopenWaiver|undefined;
 if(!w)return null;
 const r=lastReopen(db,d.repo,d.number);
 if(!r||r.closed||r.seq!==w.reopened?.seq)return null;
 const t=db.get<Pulled&{merged_at:number|null,closed_at:number|null}>('task',{id:Number(w.task)},{cols:['id','pull_url','merged_at','closed_at']});
 if(!t||!same(t.pull_url,w.pull_url)||!t.merged_at||t.closed_at!==null||!mergesOf(db,t).some(e=>e.seq===w.merged?.seq))return null;
 return w;
}
/** What draftWaive checks, also before a lead's proposal (proposals.ts): the draft, the task, the evidence; or Refused with why. */
export function waivable(db:Rdb,a:{task:number,pull_url:string}){
 const t=db.get<Task>('task',{id:a.task});
 if(!t)throw new Refused('not-found',`No task ${a.task}`);
 if(t.kind!=='issue'||t.parent!==null)throw new Refused('invalid',`Task ${t.id} is not a top-level task on an issue: only an issue's pull request fixes it; nothing written`);
 if(!t.pull_url)throw new Refused('invalid',`Task ${t.id} has no pull request; nothing written`);
 if(!same(t.pull_url,a.pull_url))throw new Refused('stale',`Task ${t.id}'s pull request is ${t.pull_url}, not ${a.pull_url}: nothing written`);
 if(t.closed_at!==null)throw new Refused('invalid',`${t.pull_url} is closed: it fixes nothing and blocks nothing; nothing written`);
 if(t.scope!==null&&t.scope!=='fix')throw new Refused('invalid',`${t.pull_url} is partial work (${t.scope}): it does not block a fix; nothing written`);
 if(!t.merged_at)throw new Refused('invalid',`${t.pull_url} is open: further work on ${t.repo}#${t.number} goes to it, and an open fix is never waived; nothing written`);
 const d=db.get<{id:number,repo:string,number:number,state:string,pull_url:string|null}>('draft',{repo:ci(t.repo),number:t.number,state:ne('closed')});
 if(!d)throw new Refused('invalid',`${t.repo}#${t.number} has no live draft to publish; nothing written`);
 if(d.state!=='open')throw new Refused('invalid',`The draft of ${t.repo}#${t.number} is ${d.state}${d.pull_url?` as ${d.pull_url}`:''}: only a draft not published yet is waived; nothing written`);
 const item=db.get<{state:string}>('item',{repo:ci(t.repo),number:t.number},{cols:['state']});
 if(item?.state==='closed')throw new Refused('invalid',`${t.repo}#${t.number} is closed; nothing written`);
 const merged=mergesOf(db,t)[0];
 if(!merged)throw new Refused('invalid',`The hub has no record of ${t.pull_url} being merged (item.closed or result.merged): without it the reopen cannot be placed after the merge; nothing written. `+
  `To go on, redeliver the pull_request webhook of its merge from the GitHub App's settings (GitHub does so for 3 days), then close and reopen ${t.repo}#${t.number}: that reopen is after the merge on record, and its new draft can be waived. `+
  'Once GitHub no longer redelivers it, this cannot be waived: open a new issue for what is still to do');
 const r=lastReopen(db,t.repo,t.number);
 if(r&&r.seq<merged.seq&&merged.data.found===true)throw new Refused('invalid',`The hub has no webhook of the merge of ${t.pull_url} from before it found it merged, and it had recorded the latest reopen of ${t.repo}#${t.number} by then: `+
  `which came first is not known, and GitHub's dates do not decide it; nothing written. If there is still something to do that ${t.pull_url} did not, close and reopen ${t.repo}#${t.number}: the merge is on record now, so that reopen counts, and its new draft can be waived`);
 if(!r||r.seq<merged.seq)throw new Refused('invalid',`The hub recorded no reopen of ${t.repo}#${t.number} after ${t.pull_url} was merged${r?` (its latest reopen came before the merge)`:''}: a fix that was merged stands; nothing written${r?`. If its webhook only came late, or there is more to do, close and reopen the issue: that reopen counts`:''}`);
 if(r.closed)throw new Refused('invalid',`${t.repo}#${t.number} was closed again after its latest reopen; nothing written`);
 const had=reopenWaiver(db,d);
 if(had)throw new Refused('stale',`The draft of ${t.repo}#${t.number} already has a waiver since this reopen (${had.pull_url}, by ${String(had.by?.login??had.by?.token??'an operator')}): one per draft and reopen; nothing written`);
 return {t,d,merged,reopened:r};
}
export function draftWaive(store:Store,a:{task:number,pull_url:string,why:string,by:Record<string,unknown>}){
 const {db}=store;
 return store.write(emit=>{
  const {t,d,merged,reopened}=waivable(db,a);
  // A lost publication's merged_at is when it was recovered, which may be after the merge was told, and the reopen (#283).
  const result=mergeResults(db,t)[0],at=result&&result.data.found!==true?t.merged_at!:Math.min(t.merged_at!,merged.ts);
  const data:ReopenWaiver={repo:d.repo,number:d.number,draft:d.id,task:String(t.id),pull_url:t.pull_url!,merged:{seq:merged.seq,ts:merged.ts,at,...merged.data.found===true?{found:true as const}:{}},
   reopened:{seq:reopened.seq,ts:reopened.ts,by:reopened.by},why:a.why,by:a.by};
  emit('draft.waived',`${d.repo}#${d.number}`,data,false);
  emit('action.draft_waive',`${d.repo}#${d.number}`,data,false);
  const room=itemRoom(d.repo,d.number);
  createRoom(emit,store,room,false);
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],task:t.id,
   text:`${t.pull_url} (task ${t.id}, merged) no longer blocks publishing the draft of ${d.repo}#${d.number}: the issue was reopened after it merged${reopened.by?` (by ${reopened.by})`:''}, `+
    `waived by ${String(a.by.login??a.by.token??'an operator')}${a.by.proposed?`, as the lead (${String(a.by.proposed)}) proposed`:''}. `+
    `It stays a fix on record and nothing changed on GitHub. The draft still needs every other check, and approvals given after the reopen; another close or reopen ends the waiver.\n\nWhy: ${a.why}`},false);
  return {...data,remaining:fixingPulls(db,d.repo,d.number,[]).filter(p=>!same(p.pull_url,t.pull_url)).map(p=>({...p,task:String(p.task)}))};
 });
}
