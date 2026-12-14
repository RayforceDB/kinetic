import type {Database} from 'bun:sqlite';
import {projectTask} from '../shared/project-packet';

// Open work: tasks any eligible contributor's node may take, as opposed to
// node_dispatch, the per-device assignment ledger. Taking work assigns one
// attempt to one device through node_dispatch, which keeps its lost-reply,
// refusal and failure handling. A failed or refused attempt reopens the work
// under a new round, so its task ID changes and a late copy of the old
// attempt cannot be confused with the new one.

export type Role='review'|'code'|'test';
export type Work={repo:string,number:number,base:string,head:string,role:Role,source:string,authorId:number};
export const maxAttempts=3;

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
   outcome TEXT CHECK (outcome IN ('finished','failed','refused')),
   UNIQUE (work_key, round)
  ) STRICT;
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
