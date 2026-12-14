import type {Database} from 'bun:sqlite';
import {projectTask} from '../shared/project-packet';
import {enqueue,initDispatch} from './node-dispatch';

// Open work: tasks any eligible contributor's node may take, as opposed to
// node_dispatch, the per-device assignment ledger. Taking work assigns one
// attempt to one device through node_dispatch, which keeps its lost-reply,
// refusal and failure handling. A failed or refused attempt reopens the work
// under a new round, so its task ID changes and a late copy of the old
// attempt cannot be confused with the new one.

export type Role='review'|'code'|'test';
export type Work={repo:string,number:number,base:string,head:string,role:Role,source:string,authorId:number};
export const maxAttempts=3;
// A node silent this long loses its unfinished attempt to another contributor.
export const silentMs=6*3600_000;

export function initWork(db:Database){
 db.exec(`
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
 `);
}

// The task for one attempt. Round 1 is the first attempt.
export function attemptTask(w:Pick<Work,'repo'|'number'|'base'|'head'|'role'|'source'>,round:number){
 return projectTask({repo:w.repo,number:w.number,base:w.base,head:w.head,role:w.role,source:w.source,round});
}

// Adds work for a pull request at one head commit. A new head supersedes
// open work for earlier heads of the same PR and role; work already being
// done finishes. Returns 'exists' for a repeat.
export function addWork(db:Database,w:Work,now=Date.now()):'added'|'exists'{
 attemptTask(w,1);
 if(!Number.isSafeInteger(w.authorId)||w.authorId<1)throw Error('Invalid author');
 initWork(db);
 return db.transaction(()=>{
  if(db.query('SELECT 1 FROM work WHERE repo=? AND number=? AND head=? AND role=?').get(w.repo,w.number,w.head,w.role))return 'exists';
  db.run("UPDATE work SET state='superseded' WHERE repo=? AND number=? AND role=? AND state='open'",[w.repo,w.number,w.role]);
  db.run("INSERT INTO work (repo,number,base,head,role,source,author_id,state,created_at) VALUES (?,?,?,?,?,?,?,'open',?)",
   [w.repo,w.number,w.base,w.head,w.role,w.source,w.authorId,now]);
  return 'added';
 }).immediate() as 'added'|'exists';
}

export type Taker={pin:string,accountId:number,roles:readonly string[],projects?:readonly string[]};

// Assigns the first open work this contributor may take to their device and
// queues it there. Nobody takes work on their own PR, and an account that
// already attempted an item does not get it again. Returns the queued task.
export function claimWork(db:Database,taker:Taker,now=Date.now()){
 initWork(db);initDispatch(db);
 if(!taker.roles.length)return null;
 const roles=JSON.stringify(taker.roles),projects=taker.projects?JSON.stringify(taker.projects):null;
 const reserved=db.transaction(()=>{
  const w=db.query<{key:number,repo:string,number:number,base:string,head:string,role:Role,source:string,attempts:number},[string,string|null,number]>(`
   SELECT key,repo,number,base,head,role,source,attempts FROM work w
   WHERE state='open' AND role IN (SELECT value FROM json_each(?1))
    AND (?2 IS NULL OR lower(repo) IN (SELECT lower(value) FROM json_each(?2)))
    AND author_id<>?3
    AND NOT EXISTS (SELECT 1 FROM work_attempt a WHERE a.work_key=w.key AND a.account_id=?3)
   ORDER BY key LIMIT 1`).get(roles,projects,taker.accountId);
  if(!w)return null;
  const round=w.attempts+1,task=attemptTask(w,round);
  db.run("UPDATE work SET state='assigned',attempts=? WHERE key=?",[round,w.key]);
  db.run('INSERT INTO work_attempt (dispatch_id,work_key,round,node_pin,account_id,assigned_at) VALUES (?,?,?,?,?,?)',
   [task.id,w.key,round,taker.pin,taker.accountId,now]);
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

// Brings work up to date with what its attempts' devices reported.
export function settleWork(db:Database,now=Date.now()){
 initWork(db);initDispatch(db);
 const seen=db.query("SELECT 1 FROM sqlite_schema WHERE name='panel_poll'").get()!==null;
 db.transaction(()=>{
  const open=db.query<{dispatch_id:string,work_key:number,node_pin:string,assigned_at:number,state:string|null,failed:number,refused:number,last_seen:number|null},[]>(`
   SELECT a.dispatch_id,a.work_key,a.node_pin,a.assigned_at,d.state,
    EXISTS (SELECT 1 FROM node_failure f WHERE f.id=a.dispatch_id) AS failed,
    EXISTS (SELECT 1 FROM node_refusal r WHERE r.id=a.dispatch_id) AS refused,
    ${seen?'(SELECT seen FROM panel_poll p WHERE p.node_pin=a.node_pin)':'NULL'} AS last_seen
   FROM work_attempt a LEFT JOIN node_dispatch d ON d.id=a.dispatch_id WHERE a.outcome IS NULL`).all();
  for(const a of open){
   let outcome:string|null=null;
   if(a.state==='finished')outcome='finished';
   else if(a.failed)outcome='failed';
   else if(a.refused)outcome='refused';
   else if(a.state===null){
    // Reserved but never queued: the claiming process stopped in between.
    if(now-a.assigned_at>60_000){db.run('DELETE FROM work_attempt WHERE dispatch_id=?',[a.dispatch_id]);reopen(a.work_key,true)}
    continue;
   }
   else if(now-Math.max(a.assigned_at,a.last_seen??0)>silentMs)outcome='expired';
   if(!outcome)continue;
   db.run('UPDATE work_attempt SET outcome=?,settled_at=? WHERE dispatch_id=?',[outcome,now,a.dispatch_id]);
   if(outcome==='finished')db.run("UPDATE work SET state='done' WHERE key=? AND state='assigned'",[a.work_key]);
   else reopen(a.work_key,false);
  }
 }).immediate();
 function reopen(key:number,uncount:boolean){
  if(uncount)db.run('UPDATE work SET attempts=attempts-1 WHERE key=?',[key]);
  db.run(`UPDATE work SET state=CASE WHEN attempts>=? THEN 'abandoned' ELSE 'open' END WHERE key=? AND state='assigned'`,[maxAttempts,key]);
 }
}
