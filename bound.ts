import {Database} from 'bun:sqlite';
import {mkdirSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {snapshot,inspect} from './snapshot';
import {pool,readCapacity} from './node-limit';
import {identityPin} from './tls-attempt';

/**
 * Local submission storage in .kinetic/jobs.db. Run in the Git repository.
 * The caller authenticates the author and obtains the certificate from a trusted
 * source (e.g. the authenticated connection). Pinning it does not prove possession.
 * Trust local storage: row checksums are unkeyed. Git checks use pinned objects.
 *
 * reserve treats application_id zero with both bound tables absent as first use.
 * Only then, if no pool tables exist, can it create a one-slot pool. Otherwise a
 * valid pool is required. Resetting that header and losing both tables can erase
 * assignment history while surviving active claims still consume capacity.
 *
 * Only reserve returning created:true grants a launch. A successful exact retry
 * returns the original attempt with created:false. Never relaunch on retry.
 * Capacity refusal vs ambiguous failure: AdmissionFull means the pool definitively
 * refused a new claim and nothing was recorded, so callers may reconsider admission
 * (e.g. retry later or elsewhere). Every other error is ambiguous; do not treat it
 * as refusal. Either way, launch nothing until reserve returns a fresh created:true grant.
 * Even matching requests can fail on stopped attempts or missing evidence.
 * submit records the first accepted head and releases its slot atomically. A
 * successful same-head retry reconstructs the proposal and checks its digest.
 * status(id) reads the attempt and proposal (null while pending) without a cert.
 */
export class AdmissionFull extends Error{}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
type Cert=Buffer|string;
type Row={body:string,pin:string};
type Rec={id:string,author:string,base:string,tree:string,paths:string[],binding:string,peer:string,attempt:string,head?:string,digest?:string};
type Result={created:boolean,attempt:string,proposal:ReturnType<typeof inspect>|null};

function name(id:unknown){
  if(typeof id!=='string'||!/^bound:[a-f0-9]{32}$/.test(id))throw Error('Invalid bound id');
  return id;
}
function actor(n:unknown){
  if(typeof n!=='string'||!/^[a-z][a-z0-9-]{0,47}$/.test(n))throw Error('Invalid participant');
  return n;
}
function uuid(a:unknown){
  if(typeof a!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(a))throw Error('Invalid attempt');
  return a;
}
function canonical(r:Rec){
  const o:Rec={id:r.id,author:r.author,base:r.base,tree:r.tree,paths:r.paths,binding:r.binding,peer:r.peer,attempt:r.attempt};
  if(r.head!==undefined){o.head=r.head;o.digest=r.digest}
  return JSON.stringify(o);
}
const has=(db:Database,t:string)=>!!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
// Exact DDL as SQLite stores it for the tables created by node-limit.ts and this module.
const DDL:Record<string,string>={
  policy:'CREATE TABLE policy(id INTEGER PRIMARY KEY CHECK(id=1), slots INTEGER NOT NULL)',
  active:'CREATE TABLE active(attempt TEXT PRIMARY KEY)',
  stopped:'CREATE TABLE stopped(attempt TEXT PRIMARY KEY)',
  bound:'CREATE TABLE bound(id TEXT PRIMARY KEY,body TEXT NOT NULL,pin TEXT NOT NULL)',
  bound_init:'CREATE TABLE bound_init(id INTEGER PRIMARY KEY CHECK(id=1))'
};
function schema(db:Database,t:string){
  const row=db.query<{sql:string|null},[string]>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(t);
  if(!row||row.sql!==DDL[t])throw Error('Unsupported '+t+' schema');
}
// Every operation needs the full, valid pool with exact schemas; nothing here creates it.
function requirePool(db:Database){
  for(const t of ['policy','active','stopped']){
    if(!has(db,t))throw Error('Missing pool evidence');
    schema(db,t);
  }
  readCapacity(db);
}
// Bound storage is all-or-nothing: exact header plus both tables.
// Assumption: main.application_id survives loss of the bound tables (e.g. dropped or
// corrupted tables). It does NOT defend against deletion or reset of the whole database
// file, which is indistinguishable from first use.
const APP_ID=1263095364;
const appId=(db:Database)=>(db.query('PRAGMA main.application_id').get() as {application_id:number}).application_id;
// True when initialized (header and both tables valid); false only on apparent first use
// (zero header, no bound tables). Everything else throws.
function requireBound(db:Database){
  const h=appId(db),b=has(db,'bound'),i=has(db,'bound_init');
  if(h!==0&&h!==APP_ID)throw Error('Unknown database header');
  if(h===0&&!b&&!i)return false;
  if(h!==APP_ID||!b||!i)throw Error('Missing bound evidence');
  schema(db,'bound');schema(db,'bound_init');
  const m=db.query('SELECT id FROM bound_init').all() as {id:number}[];
  if(m.length!==1||m[0].id!==1)throw Error('Missing bound evidence');
  return true;
}
function exists(db:Database,table:'active'|'stopped',key:string){
  return !!db.query(`SELECT 1 FROM ${table} WHERE attempt=?`).get(key);
}
// Re-derive everything from stored evidence: row integrity, Git, and pool state.
function load(db:Database,id:string){
  requirePool(db);
  if(!requireBound(db))throw Error('Unknown bound assignment');
  const row=db.query<Row,[string]>('SELECT body,pin FROM bound WHERE id=?').get(id);
  if(!row)throw Error('Unknown bound assignment');
  if(typeof row.body!=='string'||typeof row.pin!=='string'||row.pin!==hash(row.body))throw Error('Damaged bound evidence');
  let r:Rec;
  try{r=JSON.parse(row.body)}catch{throw Error('Invalid bound evidence')}
  if(!r||typeof r!=='object'||Array.isArray(r)||!Array.isArray(r.paths)||canonical(r)!==row.body||
    !/^[0-9A-F]{2}(?::[0-9A-F]{2}){31}\/[a-f0-9]{64}$/.test(r.peer))throw Error('Invalid bound evidence');
  if(r.id!==id)throw Error('Bound id mismatch');
  actor(r.author);uuid(r.attempt);
  const s=snapshot('.',r.base,r.paths);
  if(s.tree!==r.tree||s.binding!==r.binding)throw Error('Assignment mismatch');
  let proposal:ReturnType<typeof inspect>|null=null;
  if(r.head!==undefined){
    proposal=inspect('.',r.base,r.paths,r.binding,r.head);
    if(proposal.digest!==r.digest)throw Error('Proposal changed');
  }
  if(exists(db,'stopped',r.attempt))throw Error('Stopped attempt');
  const active=exists(db,'active',r.attempt);
  if(r.head===undefined&&!active)throw Error('Missing local claim');
  if(r.head!==undefined&&active)throw Error('Unreleased claim');
  return {r,proposal,body:row.body};
}
// Read everything back after a write: a trigger may have ignored or rewritten it.
function confirm(db:Database,id:string,expected:string){
  const seen=load(db,id);
  if(seen.body!==expected)throw Error('Rewritten bound evidence');
  return seen;
}
function open(op:'reserve'|'submit'|'status'){
  if(op==='reserve')mkdirSync('.kinetic',{recursive:true,mode:0o700});
  const db=new Database('.kinetic/jobs.db',op==='status'?{readonly:true}:op==='reserve'?{create:true}:{readwrite:true});
  db.run('PRAGMA busy_timeout=5000');
  return db;
}

export function reserve(id:string,author:string,base:string,paths:string[],cert:Cert):Result{
  name(id);actor(author);
  if(!Array.isArray(paths))throw Error('Invalid paths');
  const peer=identityPin(cert);
  const s=snapshot('.',base,paths);
  const db=open('reserve');
  try{
    return db.transaction((): Result=>{
      const initialized=requireBound(db);
      if(initialized||['policy','active','stopped','bound','bound_init'].some(t=>has(db,t)))requirePool(db);
      if(initialized&&db.query('SELECT 1 FROM bound WHERE id=?').get(id)){
        const {r,proposal}=load(db,id);
        if(r.author!==author||r.base!==s.base||JSON.stringify(r.paths)!==JSON.stringify(s.paths)||r.peer!==peer)throw Error('Conflicting retry');
        return {created:false,attempt:r.attempt,proposal};
      }
      if(!initialized){
        db.run(DDL.bound);
        db.run(DDL.bound_init);
        db.run('INSERT INTO bound_init VALUES(1)');
        db.run('PRAGMA main.application_id='+APP_ID); // same transaction as the tables
        if(appId(db)!==APP_ID)throw Error('Header not set');
      }
      const local=pool(db);
      const r:Rec={id,author,base:s.base,tree:s.tree,paths:s.paths,binding:s.binding,peer,attempt:randomUUID()};
      if(!local.claim(r.attempt))throw new AdmissionFull('Capacity unavailable');
      const body=canonical(r);
      if(db.run('INSERT INTO bound VALUES(?,?,?)',id,body,hash(body)).changes!==1)throw Error('Ignored write');
      confirm(db,id,body);
      return {created:true,attempt:r.attempt,proposal:null};
    }).immediate();
  }finally{db.close()}
}

export function submit(id:string,attemptId:string,head:string,cert:Cert):Result{
  name(id);uuid(attemptId);
  const peer=identityPin(cert);
  const db=open('submit');
  try{
    return db.transaction((): Result=>{
      const {r,proposal}=load(db,id);
      if(r.attempt!==attemptId||r.peer!==peer)throw Error('Wrong attempt or peer');
      if(proposal){
        if(r.head!==head)throw Error('Conflicting retry');
        return {created:false,attempt:r.attempt,proposal};
      }
      const p=inspect('.',r.base,r.paths,r.binding,head);
      const next:Rec={...r,head,digest:p.digest};
      const body=canonical(next);
      if(db.run('UPDATE bound SET body=?,pin=? WHERE id=?',body,hash(body),id).changes!==1)throw Error('Ignored write');
      readCapacity(db); // require existing policy; pool() would recreate it
      pool(db).finish(r.attempt);
      confirm(db,id,body);
      return {created:true,attempt:r.attempt,proposal:p};
    }).immediate();
  }finally{db.close()}
}

export function status(id:string):Result{
  name(id);
  const db=open('status');
  try{
    return db.transaction((): Result=>{
      const {r,proposal}=load(db,id);
      return {created:false,attempt:r.attempt,proposal};
    })();
  }finally{db.close()}
}
