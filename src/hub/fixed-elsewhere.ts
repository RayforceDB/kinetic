import {Refused,type Task} from './coordinator';
import {ci,noneOf,notNull,oneOf,type Rdb} from './rdb';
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
// request is closed, has corrections pushed to it or a writer still working on it. The scope, a private task.scope_corrected, the action
// audit and a note in the issue's room are one write; nothing goes to GitHub, and the task's pull request,
// credit, draft and branch stay as they are. The publication's checks run as usual afterwards.
export const correctableScopes=['tests','docs','docs-tests','part'] as const;
export type CorrectableScope=typeof correctableScopes[number];
const eventsOf=(db:Rdb,type:string,subject?:string)=>db.find<{data:string}>('event',subject===undefined?{type}:{type,subject},{order:'seq',cols:['data']})
 .map(e=>JSON.parse(e.data) as Record<string,any>);
/** The task whose scope may be corrected, or Refused with why: what correctScope checks, also before a lead's proposal (proposals.ts). */
export function scopeCorrectable(db:Rdb,a:{task:number,pull_url:string}):Task{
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
  if(t.patch.trim()&&!scopeOf(t).partial)throw new Refused('invalid',`Task ${t.id}'s patch reads as a fix (it changes more than documentation or tests, and its report does not say SCOPE: partial); nothing written`);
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
