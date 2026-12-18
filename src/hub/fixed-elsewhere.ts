import {Refused,type Task} from './coordinator';
import {ci,gt,ne,noneOf,notNull,oneOf,type Rdb,type Where} from './rdb';
import {createRoom,itemRoom} from './rooms';
import {isWriter} from './rules';
import {scopeOf} from './scope';
import type {Store} from './store';

// Another of Kinetic's pull requests (open or merged) that fixes an issue: one issue, one pull request
// (HUB.md, Publishing). Partial work (task.scope docs, tests, docs-tests or part, written when its pull
// request was opened) does not fix the issue; null is a pull request from before scopes, which said
// "Fixes #N" and is taken as a fix (legacy) until an operator corrects it (correctScope). A closed
// pull request fixes nothing. The one predicate for draft_status (drafts.ts) and the publication's own
// check (publish.ts): every match, merged ones first. except: the tasks asking (the draft's own).
export type FixingPull={task:number,pull_url:string,state:'open'|'merged',scope:'fix'|'legacy'};
export function fixingPulls(db:Rdb,repo:string,number:number,except:number[]):FixingPull[]{
 const ids=except.filter(Number.isSafeInteger);
 return db.find<{id:number,pull_url:string,merged_at:number|null,scope:string|null}>('task',{repo:ci(repo),number,kind:'issue',parent:null,
  ...ids.length?{id:noneOf(ids)}:{},pull_url:notNull,closed_at:null},{order:[['id','desc']],cols:['id','pull_url','merged_at','scope']})
  .filter(r=>r.scope===null||r.scope==='fix').sort((a,b)=>Number(a.merged_at===null)-Number(b.merged_at===null))
  .map(r=>({task:r.id,pull_url:r.pull_url,state:r.merged_at?'merged':'open',scope:r.scope===null?'legacy':'fix'}));
}
export const describeFixing=(p:FixingPull)=>`task ${p.task}'s pull request ${p.pull_url} (${p.state}, ${p.scope==='legacy'?'legacy, no scope':'scope fix'})`;
// The short form for a list of several: #N when the pull request is in the issue's repository (the full URL
// otherwise), its task, open or merged, legacy or fix. The list is stored whole (publish.ts, skip): an
// operator corrects records one by one from it, so none may be cut off.
export function listFixing(repo:string,all:FixingPull[]){
 const short=(p:FixingPull)=>{
  const m=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i.exec(p.pull_url);
  return m&&m[1]!.toLowerCase()===repo.toLowerCase()?`#${m[2]}`:p.pull_url;
 };
 return all.map(p=>`${short(p)} (task ${p.task}, ${p.state}, ${p.scope})`).join('; ');
}

// task_scope_correct (operator tokens only): a legacy pull request (task.scope null, read as a fix) that a
// person confirmed is partial work gets the partial scope it has, so it no longer blocks the issue's
// draft. Compare-and-set on scope null and the pull request the operator names; refused, with nothing
// written, for a task whose scope is set (fix included), whose patch reads as a fix (scopeOf), whose pull
// request is closed, has corrections pushed to it or a writer still working on it. A patch that changes code
// (scopeOf reads it as a fix) is recorded only as part, which a person confirmed: never as tests or docs. The scope, a private task.scope_corrected, the action
// audit and a note in the issue's room are one write; nothing goes to GitHub, and the task's pull request,
// credit, draft and branch stay as they are. The publication's checks run as usual afterwards.
export const correctableScopes=['tests','docs','docs-tests','part'] as const;
export type CorrectableScope=typeof correctableScopes[number];
const eventsOf=(db:Rdb,type:string,subject?:string)=>db.find<{data:string}>('event',subject===undefined?{type}:{type,subject},{order:'seq',cols:['data']})
 .map(e=>JSON.parse(e.data) as Record<string,any>);
/** The task whose scope may be corrected, or Refused with why: what correctScope checks, also before a lead's proposal (proposals.ts). */
export function scopeCorrectable(db:Rdb,a:{task:number,pull_url:string,scope:CorrectableScope}):Task{
  const t=db.get<Task>('task',{id:a.task});
  if(!t)throw new Refused('not-found',`No task ${a.task}`);
  if(t.kind!=='issue'||t.parent!==null)throw new Refused('invalid',`Task ${t.id} is not a top-level task on an issue: only an issue's pull request has a scope`);
  if(!t.pull_url)throw new Refused('invalid',`Task ${t.id} has no pull request`);
  if(t.pull_url.toLowerCase()!==a.pull_url.toLowerCase())throw new Refused('stale',`Task ${t.id}'s pull request is ${t.pull_url}, not ${a.pull_url}: nothing written`);
  if(t.scope!=null){
   const e=eventsOf(db,'task.scope_corrected',String(t.id)).at(-1);
   if(e){
    throw new Refused('stale',`Task ${t.id}'s scope changed meanwhile: it was corrected to ${t.scope} by ${String(e.by?.token??'an operator')}; nothing written`);
   }
   throw new Refused('invalid',`Task ${t.id}'s scope is ${t.scope}, stored when its pull request was opened: only a legacy pull request (no scope) is corrected; nothing written`);
  }
  if(t.closed_at!==null)throw new Refused('invalid',`${t.pull_url} is closed: it fixes nothing and blocks nothing; nothing written`);
  // A person confirmed it does part of what the issue asks; the paths cannot say so, but they do say it is not tests or docs alone.
  if(a.scope!=='part'&&t.patch.trim()&&!scopeOf(t).partial)throw new Refused('invalid',`Task ${t.id}'s patch reads as a fix (it changes more than documentation or tests, and its report does not say SCOPE: partial): it is recorded as part, not ${a.scope}; nothing written`);
  const m=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i.exec(t.pull_url);
  const pull=m?Number(m[2]):null;
  const corrected=pull!==null&&db.find<{correction_sha:string|null,corrected_at:number|null,correction:string|null}>('task',{repo:ci(m![1]!),number:pull,kind:'pr'},
   {cols:['correction_sha','corrected_at','correction']}).some(r=>r.correction_sha!==null||r.corrected_at!==null||r.correction==='pushed');
  const pushed=db.find<{id:number,pending_sha:string|null}>('draft',{pull_url:ci(t.pull_url)},{cols:['id','pending_sha']})
   .some(d=>d.pending_sha!==null||eventsOf(db,'draft.published').some(e=>e?.draft===d.id&&e.kind==='commit'));
  if(corrected||pushed)throw new Refused('invalid',`${t.pull_url} has corrections pushed to it since it was opened: what it does now is not what task ${t.id} wrote; nothing written`);
  // A writer still working on the pull request may push a correction after this one is recorded.
  const writing=pull===null?undefined:db.find<{id:number,role:string}>('task',{repo:ci(m![1]!),number:pull,kind:'pr',state:oneOf(['open','assigned','waiting'])},
   {order:'id',cols:['id','role']}).find(w=>isWriter(w.role));
  if(writing)throw new Refused('invalid',`Task ${writing.id}, a writer on ${t.pull_url}, is still working and may push a correction: try again once it is done; nothing written`);
  return t;
}
export function correctScope(store:Store,a:{task:number,pull_url:string,scope:CorrectableScope,why:string,by:Record<string,unknown>}){
 const {db}=store;
 return store.write(emit=>{
  const t=scopeCorrectable(db,a);
  const set=db.update('task',{id:t.id,scope:null,pull_url:t.pull_url,closed_at:null},{scope:a.scope});
  if(set!==1)throw new Refused('stale',`Task ${t.id} changed meanwhile; nothing written`);
  const data={task:String(t.id),repo:t.repo,number:t.number,pull_url:t.pull_url,from:null,to:a.scope,why:a.why,by:a.by};
  emit('task.scope_corrected',String(t.id),data,false);
  emit('action.task_scope_correct',String(t.id),data,false);
  const room=itemRoom(t.repo,t.number);
  createRoom(emit,store,room,false);
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],task:t.id,
   text:`Task ${t.id}'s pull request ${t.pull_url} is recorded as partial work (${a.scope}), not a fix of ${t.repo}#${t.number}, corrected by ${String(a.by.login??a.by.token??'an operator')}${a.by.proposed?`, as the lead (${String(a.by.proposed)}) proposed`:''}. `+
    `Nothing changed on GitHub; it no longer blocks publishing a fix of the issue.\n\nWhy: ${a.why}`},false);
  return {task:String(t.id),pull_url:t.pull_url,from:null,to:a.scope,remaining:fixingPulls(db,t.repo,t.number,[]).map(p=>({...p,task:String(p.task)}))};
 });
}

// Reopened after a fix (issue #108, HUB.md, Fixed elsewhere): a Kinetic pull request that fixed the issue was
// merged, then the issue was reopened with a new goal, and a new draft does what is asked now. The merged pull
// request stays a fix (its task's scope, merged_at, pull_url and credit are not touched); an operator (or a lead
// proposal an operator approves) waives it for that one draft, after this reopen: draft_waive {task, pull_url, why}.
// The evidence is the hub's own: the task's result.merged and the issue's item.opened (action reopened) after it,
// with no item.closed since. A waiver holds for that draft across its revisions while that reopen is the issue's
// latest; another close or reopen ends it (and the draft, which closes with the issue). It covers that one pull
// request only: open fixes, other merged ones, pull requests on GitHub's timeline and every other blocker stay;
// each revision still needs its required approvals, given after the reopen (drafts.ts). One waiver per draft and
// reopen. One write: a private draft.waived, the action.draft_waive audit and a note in the issue's room.
//
// draft.waived  subject OWNER/REPO#N, data {repo, number, draft, task, pull_url, merged {seq, ts, at}, reopened {seq, ts, by}, why, by}
type Seen={seq:number,ts:number,data:Record<string,any>};
const seen=(db:Rdb,where:Where):Seen[]=>db.find<{seq:number,ts:number,data:string}>('event',where,{order:'seq',cols:['seq','ts','data']})
 .map(e=>({seq:e.seq,ts:e.ts,data:JSON.parse(e.data) as Record<string,any>}));
export type ReopenWaiver={repo:string,number:number,draft:number,task:string,pull_url:string,merged:{seq:number,ts:number,at:number},
 reopened:{seq:number,ts:number,by:string|null},why:string,by:Record<string,unknown>};
// The issue's latest reopen as the hub recorded it, and whether it was closed since; null when never reopened.
export function lastReopen(db:Rdb,repo:string,number:number):{seq:number,ts:number,by:string|null,closed:boolean}|null{
 const subject=ci(`${repo}#${number}`);
 const r=seen(db,{type:'item.opened',subject}).filter(e=>e.data.action==='reopened'&&e.data.kind==='issue').at(-1);
 if(!r)return null;
 const closed=seen(db,{type:'item.closed',subject,seq:gt(r.seq)}).some(e=>e.data.kind==='issue');
 return {seq:r.seq,ts:r.ts,by:typeof r.data.by==='string'?r.data.by:null,closed};
}
const mergeOf=(db:Rdb,task:number)=>seen(db,{type:'result.merged',subject:String(task)}).at(-1)??null;
const same=(a:string|null|undefined,b:string|null|undefined)=>!!a&&!!b&&a.toLowerCase()===b.toLowerCase();
// The waiver in force for a draft, or null: the latest draft.waived for it, its draft still unpublished, the
// reopen it names still the issue's latest and not closed since, and the merge it names still the task's.
export function reopenWaiver(db:Rdb,d:{id:number,repo:string,number:number,state:string}):ReopenWaiver|null{
 if(d.state!=='open')return null;
 const w=seen(db,{type:'draft.waived',subject:ci(`${d.repo}#${d.number}`)}).filter(e=>e.data.draft===d.id).at(-1)?.data as ReopenWaiver|undefined;
 if(!w)return null;
 const r=lastReopen(db,d.repo,d.number);
 if(!r||r.closed||r.seq!==w.reopened?.seq)return null;
 const t=db.get<{pull_url:string|null,merged_at:number|null,closed_at:number|null}>('task',{id:Number(w.task)},{cols:['pull_url','merged_at','closed_at']});
 if(!t||!same(t.pull_url,w.pull_url)||!t.merged_at||t.closed_at!==null||mergeOf(db,Number(w.task))?.seq!==w.merged?.seq)return null;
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
 const merged=mergeOf(db,t.id);
 if(!merged)throw new Refused('invalid',`The hub has no record of ${t.pull_url} being merged (result.merged): without it the reopen cannot be placed after the merge; nothing written`);
 const r=lastReopen(db,t.repo,t.number);
 if(!r||r.seq<merged.seq)throw new Refused('invalid',`The hub recorded no reopen of ${t.repo}#${t.number} after ${t.pull_url} was merged${r?` (its latest reopen came before the merge)`:''}: a fix that was merged stands; nothing written`);
 if(r.closed)throw new Refused('invalid',`${t.repo}#${t.number} was closed again after its latest reopen; nothing written`);
 const had=reopenWaiver(db,d);
 if(had)throw new Refused('stale',`The draft of ${t.repo}#${t.number} already has a waiver since this reopen (${had.pull_url}, by ${String(had.by?.login??had.by?.token??'an operator')}): one per draft and reopen; nothing written`);
 return {t,d,merged,reopened:r};
}
export function draftWaive(store:Store,a:{task:number,pull_url:string,why:string,by:Record<string,unknown>}){
 const {db}=store;
 return store.write(emit=>{
  const {t,d,merged,reopened}=waivable(db,a);
  const data:ReopenWaiver={repo:d.repo,number:d.number,draft:d.id,task:String(t.id),pull_url:t.pull_url!,merged:{seq:merged.seq,ts:merged.ts,at:t.merged_at!},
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
