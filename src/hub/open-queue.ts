import type {Database} from 'bun:sqlite';
import {projectTask} from '../shared/project-packet';
import {budget,jsonBytes,leaseMs,makeFrame,parseSavedResult,parseStepOutput,planSteps,stepTask,stepTaskId,type Frame,type StepPlan} from '../shared/step-packet';
import {enqueue,initDispatch} from './node-dispatch';
import {stepsSchema} from './schema';

// Open work: tasks any eligible contributor's node may take, as opposed to
// node_dispatch, the per-device assignment ledger. Taking work assigns one
// attempt to one device through node_dispatch, which keeps its lost-reply,
// refusal and failure handling.
//
// A work item is split into ordered steps (work_step). An attempt holds a
// lease and works through the remaining steps in order; after each step the
// node sends a checkpoint, which is saved with the step. When an attempt ends
// without finishing (failure, refusal, yield or a missed lease) the work
// reopens at once with its checkpoints, and the next attempt, normally another
// contributor's, starts at the first unfinished step. Each attempt is a new
// round, so its task ID changes and a late copy of an old attempt cannot be
// confused with the new one.

export type Role='review'|'code'|'test';
export type Work={repo:string,number:number,base:string,head:string,role:Role,source:string,authorId:number};
// Failures (not handoffs) after which work is abandoned. Yields, refusals and
// lease expiries after progress are handoffs and never count.
export const maxAttempts=3;
// An attempt's lease (shared with nodes, which stop retrying a checkpoint once it is gone).
export {leaseMs};
// An account that failed, yielded or lost an attempt on an item does not get
// it again, unless it has waited open this long without anyone else taking it.
export const retakeMs=30*60_000;
const maxSourceBytes=2*1024*1024;

const workDdl=`
 CREATE TABLE IF NOT EXISTS work (
  key INTEGER PRIMARY KEY,
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  base TEXT NOT NULL,
  head TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('review','code','test')),
  source TEXT NOT NULL,
  author_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open','assigned','done','superseded','abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (repo, number, head, role)
 ) STRICT;
 CREATE INDEX IF NOT EXISTS work_open ON work (state, key) WHERE state = 'open';
 CREATE TABLE IF NOT EXISTS work_attempt (
  dispatch_id TEXT PRIMARY KEY,
  work_key INTEGER NOT NULL,
  round INTEGER NOT NULL,
  node_pin TEXT NOT NULL,
  account_id INTEGER,
  assigned_at INTEGER NOT NULL,
  outcome TEXT CHECK (outcome IN ('finished','failed','refused','expired')),
  settled_at INTEGER,
  UNIQUE (work_key, round)
 ) STRICT;
 CREATE INDEX IF NOT EXISTS work_attempt_open ON work_attempt (work_key) WHERE outcome IS NULL;
 CREATE INDEX IF NOT EXISTS work_attempt_account ON work_attempt (account_id, settled_at);
`;
const ready=new WeakSet<Database>();
// The tables as version 1 made them, brought to version 2 (see schema.ts).
export function initWork(db:Database){
 if(ready.has(db))return;
 const run=()=>{db.exec(workDdl);stepsSchema(db)};
 if(db.inTransaction)run();else db.transaction(run).immediate();
 ready.add(db);
}

// The single-review task of one attempt, for nodes that predate steps and for
// roles other than review. Round 1 is the first attempt.
export function attemptTask(w:Pick<Work,'repo'|'number'|'base'|'head'|'role'|'source'>,round:number){
 return projectTask({repo:w.repo,number:w.number,base:w.base,head:w.head,role:w.role,source:w.source,round});
}

function plan(w:Work):StepPlan[]{
 if(w.role!=='review')return [{label:'patch',start:0,end:w.source.length}];
 return planSteps(w.source);
}

// Adds work for a pull request at one head commit, split into steps. A new head
// supersedes open work for earlier heads of the same PR and role; work already
// being done finishes. Returns 'exists' for a repeat.
export function addWork(db:Database,w:Work,now=Date.now()):'added'|'exists'{
 if(typeof w.source!=='string'||Buffer.byteLength(w.source)>maxSourceBytes)throw Error('Oversize patch');
 const steps=plan(w);
 // One step is offered to every node as a single review, so it must make a valid one.
 if(steps.length===1)attemptTask(w,1);
 else projectTask({repo:w.repo,number:w.number,base:w.base,head:w.head,role:w.role,source:'validation',round:1});
 if(!w.source.isWellFormed()||w.source.includes('\0'))throw Error('Invalid project source');
 if(!Number.isSafeInteger(w.authorId)||w.authorId<1)throw Error('Invalid author');
 initWork(db);
 return db.transaction(()=>{
  if(db.query('SELECT 1 FROM work WHERE repo=? AND number=? AND head=? AND role=?').get(w.repo,w.number,w.head,w.role))return 'exists';
  db.run("UPDATE work SET state='superseded' WHERE repo=? AND number=? AND role=? AND state='open'",[w.repo,w.number,w.role]);
  const {lastInsertRowid}=db.run("INSERT INTO work (repo,number,base,head,role,source,author_id,state,created_at,steps,opened_at) VALUES (?,?,?,?,?,?,?,'open',?,?,?)",
   [w.repo,w.number,w.base,w.head,w.role,w.source,w.authorId,now,steps.length,now]);
  for(const [i,s] of steps.entries())db.run('INSERT INTO work_step (work_key,step,label,src_start,src_end) VALUES (?,?,?,?,?)',[lastInsertRowid,i,s.label,s.start,s.end]);
  return 'added';
 }).immediate() as 'added'|'exists';
}

// steps: the node runs stepped tasks (polls with steps=kinetic.step.v1). Nodes
// without it take only single-step work, as a single review.
export type Taker={pin:string,accountId:number,roles:readonly string[],projects?:readonly string[],steps?:boolean};
type WorkRow={key:number,repo:string,number:number,base:string,head:string,role:Role,source:string,attempts:number,steps:number};

// The frame for one step of a work item, with the saved context of every
// finished step. resumed counts steps finished before the attempt began.
export function frameFor(db:Database,w:Pick<WorkRow,'key'|'source'|'steps'>,step:number,attempt:{dispatchId:string,accountId:number|null}):Frame{
 const rows=db.query<{step:number,label:string,src_start:number,src_end:number,dispatch_id:string|null,account_id:number|null,result:string|null},[number]>(
  'SELECT step,label,src_start,src_end,dispatch_id,account_id,result FROM work_step WHERE work_key=? ORDER BY step').all(w.key);
 const at=rows.find(r=>r.step===step);
 if(!at||at.dispatch_id!==null)throw Error('No such open step');
 const done=rows.filter(r=>r.dispatch_id!==null&&r.step<step);
 const earlier=done.filter(r=>r.dispatch_id!==attempt.dispatchId);
 return makeFrame({step,total:w.steps,label:at.label,patch:w.source.slice(at.src_start,at.src_end),
  resumed:earlier.length,others:earlier.filter(r=>r.account_id!==attempt.accountId).length,
  done:done.map(r=>({step:r.step,label:r.label,result:parseSavedResult(r.result)??{verdict:'inconclusive',findings:[],notes:''}})),
  remaining:rows.filter(r=>r.step>step&&r.dispatch_id===null).map(r=>r.label)});
}
const firstOpenStep=(db:Database,key:number)=>
 db.query<{step:number},[number]>('SELECT step FROM work_step WHERE work_key=? AND dispatch_id IS NULL ORDER BY step LIMIT 1').get(key)?.step??null;

// Assigns the first open work this contributor may take to their device and
// queues it there. Nobody takes work on their own PR. An account that already
// attempted an item does not get it again unless it has waited open for
// retakeMs. Returns the queued task.
export function claimWork(db:Database,taker:Taker,now=Date.now()){
 initWork(db);initDispatch(db);
 if(!taker.roles.length)return null;
 const roles=JSON.stringify(taker.roles),projects=taker.projects?JSON.stringify(taker.projects):null;
 const reserved=db.transaction(()=>{
  const w=db.query<WorkRow,[string,string|null,number,number,number]>(`
   SELECT key,repo,number,base,head,role,source,attempts,steps FROM work w
   WHERE state='open' AND role IN (SELECT value FROM json_each(?1))
    AND (?2 IS NULL OR lower(repo) IN (SELECT lower(value) FROM json_each(?2)))
    AND author_id<>?3
    AND (?5 OR steps=1)
    AND (NOT EXISTS (SELECT 1 FROM work_attempt a WHERE a.work_key=w.key AND a.account_id=?3)
     OR coalesce(opened_at,created_at)<=?4)
   ORDER BY key LIMIT 1`).get(roles,projects,taker.accountId,now-retakeMs,Number(!!taker.steps));
  if(!w)return null;
  const round=w.attempts+1,step=firstOpenStep(db,w.key);
  if(step===null)return null;
  // A single step too large for a frame (work queued before steps, up to 64 KiB)
  // is offered as the single review it was queued as.
  const span=db.query<{src_start:number,src_end:number},[number,number]>('SELECT src_start,src_end FROM work_step WHERE work_key=? AND step=?').get(w.key,step)!;
  const stepped=!!taker.steps&&w.role==='review'&&(w.steps>1||jsonBytes(w.source.slice(span.src_start,span.src_end))<=budget.patch);
  let task;
  if(stepped){
   const dispatchId=stepTaskId(w.repo,w.number,w.base,w.head,round);
   task=stepTask({repo:w.repo,number:w.number,base:w.base,head:w.head,round,frame:frameFor(db,w,step,{dispatchId,accountId:taker.accountId})});
  }else task=attemptTask(w,round);
  db.run("UPDATE work SET state='assigned',attempts=? WHERE key=?",[round,w.key]);
  db.run('INSERT INTO work_attempt (dispatch_id,work_key,round,node_pin,account_id,assigned_at,lease_until,step) VALUES (?,?,?,?,?,?,?,?)',
   [task.id,w.key,round,taker.pin,taker.accountId,now,now+leaseMs,stepped?step:null]);
  return {key:w.key,round,task};
 }).immediate();
 if(!reserved)return null;
 try{enqueue(db,taker.pin,reserved.task)}
 catch(e){
  db.transaction(()=>{
   db.run('DELETE FROM work_attempt WHERE dispatch_id=?',[reserved.task.id]);
   db.run("UPDATE work SET state='open',attempts=? WHERE key=?",[reserved.round-1,reserved.key]);
  }).immediate();
  throw e;
 }
 return reserved.task;
}

// Extends the lease of every attempt this device is running: granted, not
// ended. Queued work is not renewed, so work a busy node never starts is
// reclaimed when its lease runs out.
export function renewLeases(db:Database,pin:string,now=Date.now()){
 initWork(db);
 db.run(`UPDATE work_attempt SET lease_until=max(coalesce(lease_until,0),?) WHERE node_pin=? AND outcome IS NULL
  AND EXISTS (SELECT 1 FROM node_dispatch d WHERE d.id=dispatch_id AND d.state='pending')`,[now+leaseMs,pin]);
}

// A device that advertises no capacity (paused, outside its hours, out of
// quota) cannot start what is queued for it: hand that back at once.
export function releaseQueued(db:Database,pin:string,reason:string,now=Date.now()){
 initWork(db);initDispatch(db);
 db.transaction(()=>{
  for(const {dispatch_id} of db.query<{dispatch_id:string},[string]>(`SELECT a.dispatch_id FROM work_attempt a JOIN node_dispatch d ON d.id=a.dispatch_id
   WHERE a.node_pin=? AND a.outcome IS NULL AND d.state='queued'`).all(pin))
   db.run("INSERT OR IGNORE INTO node_release (id,node_pin,released_by,reason,at) VALUES (?,?,'hub',?,?)",[dispatch_id,pin,reason,now]);
 }).immediate();
}

// Gives attempts open when the hub starts a fresh lease: nodes could not reach
// a stopped hub, so its downtime must not count against them.
export function graceLeases(db:Database,now=Date.now()){
 initWork(db);
 db.run('UPDATE work_attempt SET lease_until=max(coalesce(lease_until,0),?) WHERE outcome IS NULL',[now+leaseMs]);
}

export type CheckpointReply={accepted:true,next:Frame|null}|{accepted:false,reclaimed:true};
// Saves a node's checkpoint: the result of the step its attempt is on. Renews
// the lease and answers with the next step's frame, or null when every step is
// done and the node should deliver its result. A replay gets the same answer.
// An attempt that was reclaimed is told so; its checkpoint is not saved.
export function saveCheckpoint(db:Database,pin:string,id:string,step:number,output:string,now=Date.now()):CheckpointReply{
 initWork(db);initDispatch(db);
 if(!Number.isInteger(step)||step<0)throw Error('Invalid checkpoint step');
 return db.transaction(():CheckpointReply=>{
  const a=db.query<{work_key:number,account_id:number|null,outcome:string|null,step:number|null,state:string,released:number},[string,string]>(`
   SELECT a.work_key,a.account_id,a.outcome,a.step,d.state,EXISTS (SELECT 1 FROM node_release r WHERE r.id=a.dispatch_id) AS released
   FROM work_attempt a JOIN node_dispatch d ON d.id=a.dispatch_id WHERE a.dispatch_id=? AND d.node_pin=?`).get(id,pin);
  if(!a||a.step===null)throw Error('No stepped attempt');
  if(a.released||a.outcome!==null)return {accepted:false,reclaimed:true};
  if(a.state!=='pending')throw Error('Attempt is not running');
  const w=db.query<{key:number,source:string,steps:number},[number]>('SELECT key,source,steps FROM work WHERE key=?').get(a.work_key)!;
  const saved=db.query<{dispatch_id:string|null,result:string|null},[number,number]>('SELECT dispatch_id,result FROM work_step WHERE work_key=? AND step=?').get(a.work_key,step);
  if(!saved)throw Error('No such step');
  if(saved.dispatch_id!==null){
   if(saved.dispatch_id!==id||saved.result!==output)throw Error('Conflicting checkpoint');
  }else{
   if(step!==a.step)throw Error('Checkpoint out of order');
   if(!parseStepOutput(output))throw Error('Invalid checkpoint result');
   db.run('UPDATE work_step SET dispatch_id=?,account_id=?,result=?,done_at=? WHERE work_key=? AND step=?',[id,a.account_id,output,now,a.work_key,step]);
  }
  db.run('UPDATE work_attempt SET lease_until=max(coalesce(lease_until,0),?) WHERE dispatch_id=?',[now+leaseMs,id]);
  const next=firstOpenStep(db,a.work_key);
  if(next===null)return {accepted:true,next:null};
  db.run('UPDATE work_attempt SET step=? WHERE dispatch_id=?',[next,id]);
  return {accepted:true,next:frameFor(db,w,next,{dispatchId:id,accountId:a.account_id})};
 }).immediate();
}

// Whether every step of the work behind this attempt has a checkpoint.
export function stepsComplete(db:Database,id:string){
 initWork(db);
 return db.query(`SELECT 1 FROM work_attempt a WHERE a.dispatch_id=?
  AND NOT EXISTS (SELECT 1 FROM work_step s WHERE s.work_key=a.work_key AND s.dispatch_id IS NULL)`).get(id)!==null;
}

// Brings work up to date with what its attempts' devices reported, and reclaims
// attempts whose lease ran out.
//   finished               -> outcome finished; work done
//   failed (node)          -> outcome failed; counts as a failure
//   refused (node)         -> outcome refused; a handoff
//   yielded (node or hub)  -> outcome yielded; a handoff
//   lease missed           -> outcome expired; a failure only if the attempt saved no checkpoint
// Reopened work keeps its checkpoints; work whose every step is done is done.
export function settleWork(db:Database,now=Date.now()){
 initWork(db);initDispatch(db);
 db.transaction(()=>{
  const open=db.query<{dispatch_id:string,work_key:number,assigned_at:number,lease_until:number|null,step:number|null,state:string|null,result:string|null,
   failure:string|null,refusal:string|null,refused:number,released_by:string|null,released_reason:string|null,progress:number},[]>(`
   SELECT a.dispatch_id,a.work_key,a.assigned_at,a.lease_until,a.step,d.state,d.result,
    (SELECT kind FROM node_failure f WHERE f.id=a.dispatch_id) AS failure,
    (SELECT reason FROM node_refusal_reason r WHERE r.id=a.dispatch_id) AS refusal,
    EXISTS (SELECT 1 FROM node_refusal r WHERE r.id=a.dispatch_id) AS refused,
    (SELECT released_by FROM node_release r WHERE r.id=a.dispatch_id) AS released_by,
    (SELECT reason FROM node_release r WHERE r.id=a.dispatch_id) AS released_reason,
    (SELECT COUNT(*) FROM work_step s WHERE s.dispatch_id=a.dispatch_id) AS progress
   FROM work_attempt a LEFT JOIN node_dispatch d ON d.id=a.dispatch_id WHERE a.outcome IS NULL`).all();
  for(const a of open){
   let outcome:string|null=null,reason:string|null=null,failed=false;
   if(a.state==='finished'){
    outcome='finished';
    // A single review from a node without steps is the checkpoint of the only step.
    if(a.step===null){
     const output=(JSON.parse(a.result!) as {output:string}).output;
     db.run(`UPDATE work_step SET dispatch_id=?,account_id=(SELECT account_id FROM work_attempt WHERE dispatch_id=?),result=?,done_at=?
      WHERE work_key=? AND dispatch_id IS NULL`,[a.dispatch_id,a.dispatch_id,output,now,a.work_key]);
    }
   }
   else if(a.failure){outcome='failed';reason=a.failure;failed=true}
   else if(a.refused){outcome='refused';reason=a.refusal}
   else if(a.released_by==='hub'&&a.released_reason==='lease'){outcome='expired';reason='lease';failed=a.progress===0}
   else if(a.released_by){outcome='yielded';reason=a.released_reason}
   else if(a.state===null){
    // Reserved but never queued: the claiming process stopped in between.
    if(now-a.assigned_at>60_000){db.run('DELETE FROM work_attempt WHERE dispatch_id=?',[a.dispatch_id]);reopen(a.work_key,true,false)}
    continue;
   }
   else if(now>(a.lease_until??a.assigned_at+leaseMs)){
    db.run("INSERT OR IGNORE INTO node_release (id,node_pin,released_by,reason,at) SELECT dispatch_id,node_pin,'hub','lease',? FROM work_attempt WHERE dispatch_id=?",[now,a.dispatch_id]);
    outcome='expired';reason='lease';failed=a.progress===0;
   }
   if(!outcome)continue;
   db.run('UPDATE work_attempt SET outcome=?,reason=?,settled_at=? WHERE dispatch_id=?',[outcome,reason,now,a.dispatch_id]);
   reopen(a.work_key,false,failed);
  }
 }).immediate();
 function reopen(key:number,uncount:boolean,failed:boolean){
  if(uncount)db.run('UPDATE work SET attempts=attempts-1 WHERE key=?',[key]);
  if(failed)db.run('UPDATE work SET failures=failures+1 WHERE key=?',[key]);
  db.run(`UPDATE work SET opened_at=?,state=CASE
    WHEN NOT EXISTS (SELECT 1 FROM work_step s WHERE s.work_key=work.key AND s.dispatch_id IS NULL) THEN 'done'
    WHEN failures>=? THEN 'abandoned' ELSE 'open' END WHERE key=? AND state='assigned'`,[now,maxAttempts,key]);
 }
}
