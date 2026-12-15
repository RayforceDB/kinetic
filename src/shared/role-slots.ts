import {enabledRoles,type ProjectRole} from "./project-policy";
import type {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {isRoleOutput} from './role-packet';
export type Engine='codex'|'claude';
function engine(x:Engine){if(x!=='codex'&&x!=='claude')throw Error('Unknown provider')}
function pin(id:string,digest:string){
 if(typeof id!=='string'||typeof digest!=='string'||!/^[a-f0-9]{32}$/.test(id)||!/^[a-f0-9]{64}$/.test(digest))throw Error('Invalid pin');
}
function tx<T>(db:Database,fn:()=>T){
 if(db.inTransaction)throw Error('Independent commit required');
 db.run('PRAGMA busy_timeout=2000');return db.transaction(fn).immediate();
}
// Only the local operator sets policy. A machine owns one durable database.
export function configure(db:Database,provider:Engine,slots:number,onlyNew=false){
 engine(provider);if(!Number.isInteger(slots)||slots<0||slots>64)throw Error('Invalid capacity');
 return tx(db,()=>{
  db.run('CREATE TABLE IF NOT EXISTS role_policy(provider TEXT PRIMARY KEY,slots INTEGER NOT NULL CHECK(slots BETWEEN 0 AND 64))');
  db.run(`CREATE TABLE IF NOT EXISTS role_run(id TEXT PRIMARY KEY,digest TEXT NOT NULL,provider TEXT NOT NULL,output TEXT,checksum TEXT,CHECK ((output IS NULL)=(checksum IS NULL)))`);
  if(onlyNew)return db.query("INSERT INTO role_policy VALUES(?,?) ON CONFLICT(provider) DO NOTHING RETURNING provider").get(provider,slots)!==null;
  db.run('INSERT INTO role_policy VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET slots=excluded.slots',[provider,slots]);
 });
}
const hash=(id:string,digest:string,p:Engine,out:string)=>createHash('sha256').update(JSON.stringify([id,digest,p,out])).digest('hex');
export function recoverRole(db:Database,id:string,digest:string){
 pin(id,digest);
 const row=db.query('SELECT digest,provider,output,checksum FROM role_run WHERE id=?').get(id) as {digest:string,provider:Engine,output:string|null,checksum:string|null}|null;
 if(!row)return null;
 engine(row.provider);
 if(row.digest!==digest||row.checksum!==(row.output===null?null:hash(id,digest,row.provider,row.output)))throw Error('Invalid receipt');
 return {provider:row.provider,output:row.output};
}
export function isRefused(db:Database,id:string,digest:string,provider:Engine):boolean{
 pin(id,digest);
 engine(provider);
 // Older databases acquire the refusal table on their first recorded refusal.
 if(!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='role_refusal'").get())return false;
 const row=db.query('SELECT digest,provider FROM role_refusal WHERE id=?').get(id) as {digest:string,provider:Engine}|null;
 if(!row)return false;
 if(row.digest!==digest)throw Error('Invalid refusal receipt');
 if(row.provider!==provider)throw Error('Provider changed');
 return true;
}
export type RoleFailure='not-started'|'exited';
function failureKind(kind:unknown):asserts kind is RoleFailure{if(kind!=='not-started'&&kind!=='exited')throw Error('Invalid failure')}
const hasFailures=(db:Database)=>db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='role_failure'").get()!==null;
// Correlated count of roles holding a slot for role_policy alias p. A recorded failure frees its slot.
// Older databases acquire the failure table on their first recorded failure.
export function heldSql(db:Database){
 return `(SELECT COUNT(*) FROM role_run r WHERE r.provider=p.provider AND r.output IS NULL${hasFailures(db)?' AND NOT EXISTS(SELECT 1 FROM role_failure f WHERE f.id=r.id AND f.provider=r.provider AND f.digest=r.digest)':''})`;
}
// Terminal failure of a pending role. The role_run row stays, so no claim path can start it again.
export function roleFailure(db:Database,id:string,digest:string,provider:Engine):RoleFailure|null{
 pin(id,digest);
 engine(provider);
 if(!hasFailures(db))return null;
 const row=db.query('SELECT digest,provider,kind FROM role_failure WHERE id=?').get(id) as {digest:string,provider:Engine,kind:string}|null;
 if(!row)return null;
 if(row.digest!==digest)throw Error('Invalid failure receipt');
 if(row.provider!==provider)throw Error('Provider changed');
 failureKind(row.kind);
 const saved=recoverRole(db,id,digest);
 if(!saved||saved.provider!==provider||saved.output!==null)throw Error('Invalid failure receipt');
 return row.kind;
}
// Records why an exact pending role ended without a result. Replaying the same kind is a no-op.
export function failRole(db:Database,id:string,digest:string,provider:Engine,kind:RoleFailure):void{
 pin(id,digest);
 engine(provider);
 failureKind(kind);
 tx(db,()=>{
  const saved=recoverRole(db,id,digest);
  if(!saved)throw Error('Not assigned');
  if(saved.provider!==provider)throw Error('Provider changed');
  const prior=roleFailure(db,id,digest,provider);
  if(prior===kind)return;
  if(prior)throw Error('Conflicting failure');
  if(saved.output!==null)throw Error('Role finished');
  db.run("CREATE TABLE IF NOT EXISTS role_failure(id TEXT PRIMARY KEY,digest TEXT NOT NULL,provider TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('not-started','exited')))");
  db.run('INSERT INTO role_failure(id,digest,provider,kind) VALUES(?,?,?,?)',[id,digest,provider,kind]);
 });
}
// Why a stepped role was given back instead of finished: the contributor paused or
// ran out of active hours, the agent hit its quota, the node stopped, or the hub
// had already reclaimed the attempt. A yield frees the slot like a failure (it is
// recorded as one, kind 'exited') and is reported to the hub as a yield, not a failure.
export type YieldReason='paused'|'hours'|'quota'|'stopped'|'reclaimed';
const yieldReasons:readonly string[]=['paused','hours','quota','stopped','reclaimed'];
const hasYields=(db:Database)=>db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='role_yield'").get()!==null;
export function roleYield(db:Database,id:string,digest:string):YieldReason|null{
 pin(id,digest);
 if(!hasYields(db))return null;
 const row=db.query('SELECT digest,reason FROM role_yield WHERE id=?').get(id) as {digest:string,reason:string}|null;
 if(!row)return null;
 if(row.digest!==digest||!yieldReasons.includes(row.reason))throw Error('Invalid yield receipt');
 return row.reason as YieldReason;
}
export function yieldRole(db:Database,id:string,digest:string,provider:Engine,reason:YieldReason):void{
 pin(id,digest);engine(provider);
 if(!yieldReasons.includes(reason))throw Error('Invalid yield');
 tx(db,()=>{
  const saved=recoverRole(db,id,digest);
  if(!saved)throw Error('Not assigned');
  if(saved.provider!==provider)throw Error('Provider changed');
  if(saved.output!==null)throw Error('Role finished');
  const prior=roleYield(db,id,digest);
  if(prior===reason)return;
  if(prior)throw Error('Conflicting yield');
  if(roleFailure(db,id,digest,provider))throw Error('Role failed');
  db.run("CREATE TABLE IF NOT EXISTS role_failure(id TEXT PRIMARY KEY,digest TEXT NOT NULL,provider TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('not-started','exited')))");
  db.run('CREATE TABLE IF NOT EXISTS role_yield(id TEXT PRIMARY KEY,digest TEXT NOT NULL,reason TEXT NOT NULL)');
  db.run("INSERT INTO role_failure(id,digest,provider,kind) VALUES(?,?,?,'exited')",[id,digest,provider]);
  db.run('INSERT INTO role_yield(id,digest,reason) VALUES(?,?,?)',[id,digest,reason]);
 });
}
// Fails every claim of this provider that has neither output nor a failure.
// Call only while holding the node instance lock: such claims then belong to
// a process that has exited, which can no longer deliver a result here.
export function failAbandoned(db:Database,provider:Engine):number{
 engine(provider);
 const open=(db.query('SELECT id,digest FROM role_run WHERE provider=? AND output IS NULL ORDER BY rowid').all(provider) as {id:string,digest:string}[])
  .filter(r=>roleFailure(db,r.id,r.digest,provider)===null);
 // Each failure commits on its own; failRole rechecks the row in its transaction.
 for(const r of open)failRole(db,r.id,r.digest,provider,'exited');
 return open.length;
}
function priorAdmission(db:Database,id:string,digest:string,provider:Engine):'existing'|'refused'|undefined{
 const saved=recoverRole(db,id,digest);
 if(saved){
  if(saved.provider!==provider)throw Error('Provider changed');
  if(roleFailure(db,id,digest,provider))throw Error('Role failed');
  return 'existing';
 }
 if(isRefused(db,id,digest,provider))return 'refused';
}
function startRole(db:Database,id:string,digest:string,provider:Engine){
 const inserted=db.run(`INSERT INTO role_run(id,digest,provider) SELECT ?,?,provider FROM role_policy p WHERE provider=? AND slots>${heldSql(db)}`,[id,digest,provider]);
 return inserted.changes!==0;
}
// Why a role was refused, recorded beside the refusal fence. 'declined': the run grant reached
// admission here and was turned down (project role off, device paused, or no free slot).
// 'lost-grant': a lookup found no local claim, so the run grant never reached admission here;
// the refusal only fences a delayed copy of that grant. Older refusals have no recorded reason.
export type RefusalReason='declined'|'lost-grant';
export function refusalReason(db:Database,id:string,digest:string,provider:Engine):RefusalReason|null{
 if(!isRefused(db,id,digest,provider))throw Error('Not refused');
 // Older databases acquire the reason table on their first refusal after upgrade.
 if(!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='role_refusal_reason'").get())return null;
 const row=db.query('SELECT reason FROM role_refusal_reason WHERE id=?').get(id) as {reason:string}|null;
 if(!row)return null;
 if(row.reason!=='declined'&&row.reason!=='lost-grant')throw Error('Invalid refusal reason');
 return row.reason;
}
function admit(db:Database,id:string,digest:string,provider:Engine,accepted:boolean,reason:RefusalReason,projectRole?:ProjectRole):'started'|'existing'|'refused'{
 engine(provider);
 if(typeof accepted!=='boolean')throw Error('Invalid acceptance');
 return tx(db,()=>{
  const prior=priorAdmission(db,id,digest,provider);
  if(prior)return prior;
  if(accepted&&(projectRole===undefined||enabledRoles(db).includes(projectRole))&&startRole(db,id,digest,provider))return 'started';
  db.run('CREATE TABLE IF NOT EXISTS role_refusal(id TEXT PRIMARY KEY,digest TEXT NOT NULL,provider TEXT NOT NULL)');
  db.run("CREATE TABLE IF NOT EXISTS role_refusal_reason(id TEXT PRIMARY KEY,reason TEXT NOT NULL CHECK(reason IN ('declined','lost-grant')))");
  db.run('INSERT INTO role_refusal(id,digest,provider) VALUES(?,?,?)',[id,digest,provider]);
  db.run('INSERT INTO role_refusal_reason(id,reason) VALUES(?,?)',[id,reason]);
  return 'refused';
 });
}
export function admitRole(db:Database,id:string,digest:string,provider:Engine,accepted:boolean,projectRole?:ProjectRole):'started'|'existing'|'refused'{
 return admit(db,id,digest,provider,accepted,'declined',projectRole);
}
// A lookup found no local claim: the run grant never reached admission on this device. Fence it
// durably so a delayed copy cannot start, and record the cause as a lost grant rather than local
// policy. An existing claim or refusal is returned unchanged.
export function fenceLostGrant(db:Database,id:string,digest:string,provider:Engine):'existing'|'refused'{
 return admit(db,id,digest,provider,false,'lost-grant') as 'existing'|'refused';
}
export function claimRole(db:Database,id:string,digest:string,provider:Engine){
 engine(provider);
 return tx(db,()=>{
  const prior=priorAdmission(db,id,digest,provider);
  if(prior==='existing')return false;
  if(prior==='refused')throw Error('Role refused');
  if(!startRole(db,id,digest,provider))throw Error('No capacity');
  return true;
 });
}
export function finishRole(db:Database,id:string,digest:string,provider:Engine,output:string){
 if(!isRoleOutput(output))throw Error('Invalid output');
 return tx(db,()=>{
  const saved=recoverRole(db,id,digest);
  if(!saved||saved.provider!==provider)throw Error('Not assigned');
  if(roleFailure(db,id,digest,provider))throw Error('Role failed');
  if(saved.output===output)return false;
  if(saved.output!==null)throw Error('Conflicting output');
  db.run('UPDATE role_run SET output=?,checksum=? WHERE id=?',[output,hash(id,digest,provider,output),id]);return true;
 });
}
