import {Database} from 'bun:sqlite';
import {pool} from './node-limit';

// Contract and assumptions
// - The trusted caller must provide a brand-new, never-used database. initCancellation requires no
//   main schema objects at all (including sqlite_sequence) and schema_version, user_version and
//   application_id all zero before setup; anything else throws.
// - The database is a trusted, local, freshly created SQLite file; only `main` is used. Every query
//   here is main-qualified, and any object in the temp schema (tables, views, triggers, indexes,
//   including shadow tables such as a temp `active`/`stopped`/`policy`) is rejected by both
//   initCancellation and cancelBefore, because unqualified names in node-limit's pool() could
//   otherwise resolve to temp objects instead of main.
// - Callers must not hold a transaction: both functions reject db.inTransaction and run their own
//   BEGIN IMMEDIATE transaction, so checks and writes are atomic against other connections.
// - Pool compatibility: the pool tables (policy, active, stopped) come from node-limit's pool().
// - Receipt durability: the stopped row and cancel_receipt row commit in one transaction, so both
//   persist or neither does. Durability against power loss is whatever the connection's journal and
//   synchronous settings provide (not changed here). Receipts are never deleted by this module;
//   a retry with the same input returns false, a different input throws.
// - Admission history: a trigger records every attempt ever inserted into `active` in
//   cancel_admitted, so a cancelled attempt cannot be one that was previously admitted. Limits: the
//   history only covers admissions after initCancellation (hence the empty-database requirement);
//   anyone who can drop the trigger or edit tables is trusted/out of scope, though a missing or
//   altered trigger is detected and rejected. Rows in `packets` (if that table exists, matched
//   case-insensitively) with the attempt also block cancellation. No network or credentials.

const TRIGGER='CREATE TRIGGER cancel_admit AFTER INSERT ON active BEGIN INSERT OR IGNORE INTO cancel_admitted VALUES(NEW.attempt); END';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const isZero=(v:unknown)=>v===0||v===0n;
const norm=(s:string)=>s.replace(/\s+/g,' ').trim();

function requireClean(db:Database):void{
 if(db.inTransaction)throw Error('Outer transaction not allowed');
}
function requireNoTemp(db:Database):void{
 if(db.query('SELECT 1 FROM temp.sqlite_master LIMIT 1').get())throw Error('Temp schema objects not allowed');
}

// Explicit one-time setup on an empty new database; never runs implicitly.
export function initCancellation(db:Database,node:string):void{
 if(typeof node!=='string'||!node)throw Error('Invalid node');
 requireClean(db);
 db.transaction(()=>{
  requireNoTemp(db);
  if(db.query('SELECT 1 FROM main.sqlite_master LIMIT 1').get())throw Error('Database not empty');
  for(const p of ['schema_version','user_version','application_id']){
   const r=db.query(`PRAGMA main.${p}`).get() as Record<string,number|bigint>|null;
   if(!r||!isZero(r[p]))throw Error('Database not new: '+p+' is nonzero');
  }
  pool(db);
  db.run('CREATE TABLE main.cancel_identity(id INTEGER PRIMARY KEY CHECK(id=1), node TEXT NOT NULL CHECK(node<>\'\'))');
  db.run('CREATE TABLE main.cancel_admitted(attempt TEXT PRIMARY KEY)');
  db.run('CREATE TABLE main.cancel_receipt(attempt TEXT PRIMARY KEY, input TEXT NOT NULL)');
  db.run(TRIGGER);
  db.run('INSERT INTO main.cancel_identity VALUES(1,?)',node);
  requireNoTemp(db);
 }).immediate();
}

// true: fresh tombstone written; false: identical retry; throws on any conflict.
export function cancelBefore(db:Database,node:string,attempt:string,input:string):boolean{
 if(typeof node!=='string'||!node)throw Error('Invalid node');
 if(typeof attempt!=='string'||!UUID.test(attempt))throw Error('Invalid attempt');
 if(typeof input!=='string'||!/^[a-f0-9]{64}$/.test(input))throw Error('Invalid input');
 requireClean(db);
 return db.transaction(()=>{
  requireNoTemp(db);
  const tables=new Set((db.query("SELECT name FROM main.sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name.toLowerCase()));
  for(const t of ['policy','active','stopped','cancel_identity','cancel_admitted','cancel_receipt'])if(!tables.has(t))throw Error('Cancellation not initialized');
  const id=db.query('SELECT node FROM main.cancel_identity WHERE id=1').get() as {node:string}|null;
  if(!id||id.node!==node)throw Error('Node mismatch');
  const trg=db.query("SELECT sql FROM main.sqlite_master WHERE type='trigger' AND lower(name)='cancel_admit' AND lower(tbl_name)='active'").get() as {sql:string}|null;
  if(!trg||norm(trg.sql)!==norm(TRIGGER))throw Error('Missing admission history');
  if(db.query('SELECT 1 FROM main.active WHERE attempt NOT IN (SELECT attempt FROM main.cancel_admitted) LIMIT 1').get())throw Error('Inconsistent admission history');
  if(db.query('SELECT 1 FROM main.active WHERE attempt=?').get(attempt))throw Error('Attempt active');
  if(db.query('SELECT 1 FROM main.cancel_admitted WHERE attempt=?').get(attempt))throw Error('Attempt previously admitted');
  if(tables.has('packets')){
   const cols=db.query('PRAGMA main.table_info(packets)').all() as {name:string}[];
   const col=cols.find(c=>c.name.toLowerCase()==='attempt');
   if(!col||db.query(`SELECT 1 FROM main.packets WHERE "${col.name.replace(/"/g,'""')}"=?`).get(attempt))throw Error('Attempt has packets');
  }
  const stopped=()=>Number((db.query('SELECT count(*) AS n FROM main.stopped WHERE attempt=?').get(attempt) as {n:number|bigint}).n);
  const receipts=()=>db.query('SELECT input FROM main.cancel_receipt WHERE attempt=?').all(attempt) as {input:string}[];
  const r=receipts();
  if(r.length){
   if(r.length!==1||r[0].input!==input||stopped()!==1)throw Error('Cancellation conflict');
   return false;
  }
  if(stopped())throw Error('Attempt stopped');
  db.run('INSERT INTO main.stopped VALUES(?)',attempt);
  db.run('INSERT INTO main.cancel_receipt VALUES(?,?)',attempt,input);
  const after=receipts();
  if(stopped()!==1||after.length!==1||after[0].input!==input)throw Error('Cancellation write not persisted');
  return true;
 }).immediate();
}
