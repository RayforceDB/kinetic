import type {Database} from 'bun:sqlite';
import {Refused,type Task} from './coordinator';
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
export function fixingPulls(db:Database,repo:string,number:number,except:number[]):FixingPull[]{
 const ids=except.filter(Number.isSafeInteger);
 return db.query<{id:number,pull_url:string,merged_at:number|null,scope:string|null},[string,number]>(`SELECT id,pull_url,merged_at,scope FROM task
  WHERE lower(repo)=lower(?) AND number=? AND kind='issue' AND parent IS NULL AND id NOT IN (${ids.length?ids.join(','):'0'}) AND pull_url IS NOT NULL AND closed_at IS NULL
  AND (scope IS NULL OR scope='fix') ORDER BY merged_at IS NULL,id DESC`).all(repo,number)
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
export function correctScope(store:Store,a:{task:number,pull_url:string,scope:CorrectableScope,why:string,by:Record<string,unknown>}){
 const {db}=store;
 return store.write(emit=>{
  const t=db.query<Task,[number]>('SELECT * FROM task WHERE id=?').get(a.task);
  if(!t)throw new Refused('not-found',`No task ${a.task}`);
  if(t.kind!=='issue'||t.parent!==null)throw new Refused('invalid',`Task ${t.id} is not a top-level task on an issue: only an issue's pull request has a scope`);
  if(!t.pull_url)throw new Refused('invalid',`Task ${t.id} has no pull request`);
  if(t.pull_url.toLowerCase()!==a.pull_url.toLowerCase())throw new Refused('stale',`Task ${t.id}'s pull request is ${t.pull_url}, not ${a.pull_url}: nothing written`);
  if(t.scope!=null){
   const fixed=db.query<{data:string},[string]>("SELECT data FROM event WHERE type='task.scope_corrected' AND subject=? ORDER BY seq DESC LIMIT 1").get(String(t.id));
   if(fixed){
    const e=JSON.parse(fixed.data);
    throw new Refused('stale',`Task ${t.id}'s scope changed meanwhile: it was corrected to ${t.scope} by ${String(e.by?.token??'an operator')}; nothing written`);
   }
   throw new Refused('invalid',`Task ${t.id}'s scope is ${t.scope}, stored when its pull request was opened: only a legacy pull request (no scope) is corrected; nothing written`);
  }
  if(t.closed_at!==null)throw new Refused('invalid',`${t.pull_url} is closed: it fixes nothing and blocks nothing; nothing written`);
  if(t.patch.trim()&&!scopeOf(t).partial)throw new Refused('invalid',`Task ${t.id}'s patch reads as a fix (it changes more than documentation or tests, and its report does not say SCOPE: partial); nothing written`);
  const m=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/i.exec(t.pull_url);
  const pull=m?Number(m[2]):null;
  const corrected=pull!==null&&!!db.query(`SELECT 1 FROM task WHERE lower(repo)=lower(?) AND number=? AND kind='pr'
   AND (correction_sha IS NOT NULL OR corrected_at IS NOT NULL OR correction='pushed')`).get(m![1]!,pull);
  const pushed=!!db.query(`SELECT 1 FROM draft d WHERE lower(d.pull_url)=lower(?) AND (d.pending_sha IS NOT NULL
   OR EXISTS (SELECT 1 FROM event e WHERE e.type='draft.published' AND json_extract(e.data,'$.draft')=d.id AND json_extract(e.data,'$.kind')='commit'))`).get(t.pull_url);
  if(corrected||pushed)throw new Refused('invalid',`${t.pull_url} has corrections pushed to it since it was opened: what it does now is not what task ${t.id} wrote; nothing written`);
  // A writer still working on the pull request may push a correction after this one is recorded.
  const writing=pull===null?undefined:db.query<{id:number,role:string},[string,number]>(`SELECT id,role FROM task WHERE lower(repo)=lower(?) AND number=? AND kind='pr'
   AND state IN ('open','assigned','waiting') ORDER BY id`).all(m![1]!,pull).find(w=>isWriter(w.role));
  if(writing)throw new Refused('invalid',`Task ${writing.id}, a writer on ${t.pull_url}, is still working and may push a correction: try again once it is done; nothing written`);
  const set=db.run('UPDATE task SET scope=? WHERE id=? AND scope IS NULL AND pull_url=? AND closed_at IS NULL',[a.scope,t.id,t.pull_url]);
  if(set.changes!==1)throw new Refused('stale',`Task ${t.id} changed meanwhile; nothing written`);
  const data={task:String(t.id),repo:t.repo,number:t.number,pull_url:t.pull_url,from:null,to:a.scope,why:a.why,by:a.by};
  emit('task.scope_corrected',String(t.id),data,false);
  emit('action.task_scope_correct',String(t.id),data,false);
  const room=itemRoom(t.repo,t.number);
  createRoom(emit,store,room,false);
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],task:t.id,
   text:`Task ${t.id}'s pull request ${t.pull_url} is recorded as partial work (${a.scope}), not a fix of ${t.repo}#${t.number}, corrected by ${String(a.by.token??'an operator')}. `+
    `Nothing changed on GitHub; it no longer blocks publishing a fix of the issue.\n\nWhy: ${a.why}`},false);
  return {task:String(t.id),pull_url:t.pull_url,from:null,to:a.scope,remaining:fixingPulls(db,t.repo,t.number,[]).map(p=>({...p,task:String(p.task)}))};
 });
}
