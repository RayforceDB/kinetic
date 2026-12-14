import type {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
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
  db.run('INSERT INTO role_policy VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET slots=excluded.slots',provider,slots);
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
function priorAdmission(db:Database,id:string,digest:string,provider:Engine):'existing'|'refused'|undefined{
 const saved=recoverRole(db,id,digest);
 if(saved){
  if(saved.provider!==provider)throw Error('Provider changed');
  return 'existing';
 }
 if(isRefused(db,id,digest,provider))return 'refused';
}
function startRole(db:Database,id:string,digest:string,provider:Engine){
 const inserted=db.run(`INSERT INTO role_run(id,digest,provider) SELECT ?,?,provider FROM role_policy p WHERE provider=? AND slots>(SELECT COUNT(*) FROM role_run r WHERE r.provider=p.provider AND r.output IS NULL)`,id,digest,provider);
 return inserted.changes!==0;
}
export function admitRole(db:Database,id:string,digest:string,provider:Engine,accepted:boolean):'started'|'existing'|'refused'{
 engine(provider);
 if(typeof accepted!=='boolean')throw Error('Invalid acceptance');
 return tx(db,()=>{
  const prior=priorAdmission(db,id,digest,provider);
  if(prior)return prior;
  if(accepted&&startRole(db,id,digest,provider))return 'started';
  db.run('CREATE TABLE IF NOT EXISTS role_refusal(id TEXT PRIMARY KEY,digest TEXT NOT NULL,provider TEXT NOT NULL)');
  db.run('INSERT INTO role_refusal(id,digest,provider) VALUES(?,?,?)',id,digest,provider);
  return 'refused';
 });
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
 if(typeof output!=='string'||!output.trim()||Buffer.byteLength(output)>1024*1024||Buffer.from(output).toString()!==output||output.includes('\0'))throw Error('Invalid output');
 return tx(db,()=>{
  const saved=recoverRole(db,id,digest);
  if(!saved||saved.provider!==provider)throw Error('Not assigned');
  if(saved.output===output)return false;
  if(saved.output!==null)throw Error('Conflicting output');
  db.run('UPDATE role_run SET output=?,checksum=? WHERE id=?',output,hash(id,digest,provider,output),id);return true;
 });
}
