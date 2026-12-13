import type {Database} from 'bun:sqlite';
import {assignment,verify} from './model';
import {pool} from './node-limit';
import {digest} from './protocol';

type Provider=(prompt:string,signal:AbortSignal)=>Promise<string>;
// The only prompt is constructed locally. The caller supplies the provider, never the peer.
export async function provide(db:Database,request:unknown,provider:Provider,timeout=2000){
 if(db.inTransaction)throw Error("Independent commit required");
 if(!Number.isInteger(timeout)||timeout<1||timeout>30000)throw Error('Invalid timeout');
 const {saved,task}=admit(db,request);
 if(saved!==null)return saved;
 const abort=new AbortController();
 const deadline=Promise.withResolvers<never>();
 const timer=setTimeout(()=>{deadline.reject(Error('Deadline'));abort.abort()},timeout);
 try{
  const report=await Promise.race([provider(JSON.stringify(task),abort.signal),deadline.promise]);
  return complete(db,task.id,report);
 }finally{clearTimeout(timer)}
}

function admit(db:Database,request:unknown){
 if(!request||typeof request!=="object"||Array.isArray(request))throw Error("Invalid request");
 const {op,id,input}=request as Record<string,unknown>;
 if(Object.keys(request).length!==3||!['id','input','op'].every(k=>Object.hasOwn(request,k))||
    typeof id!=='string'||(op!=='run'&&op!=='lookup'))throw Error('Invalid request');
 const task=assignment(id);
 if(input!==task.input)throw Error('Input mismatch');
 const key='parser:'+id;
 if(op==='run')db.run('CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY,input TEXT NOT NULL,report TEXT,checksum TEXT)');
 const local=op==='run'?pool(db):null;
 const begin=db.transaction(()=>{
  const row=db.query('SELECT * FROM reports WHERE id=?').get(id) as {input:string,report:string|null,checksum:string|null}|null;
  if(row){
   if(row.input!==input)throw Error('Input mismatch');
   if(row.report===null&&row.checksum===null)throw Error('Unconfirmed');
   if(row.report===null||digest(row.report)!==row.checksum)throw Error('Invalid receipt');
   verify(id,row.report);return row.report;
  }
  if(!local)throw Error('Missing receipt');
  if(!local.claim(key))throw Error('Capacity unavailable');
  db.run('INSERT INTO reports(id,input) VALUES(?,?)',id,input);
  return null;
 });
 const saved=local?begin.immediate():begin();
 return {saved,task};
}

function complete(db:Database,id:string,report:string){
 const {input}=assignment(id),key='parser:'+id,local=pool(db);
  if(typeof report!=='string')throw Error('Expected text');
  verify(id,report);
  db.transaction(()=>{
   if(db.run('UPDATE reports SET report=?,checksum=? WHERE id=? AND input=? AND report IS NULL AND checksum IS NULL',report,digest(report),id,input).changes!==1)throw Error('Claim changed');
   local.finish(key);
  }).immediate();
  return report;
}

// A durable intake is not a provider launch grant. The local scheduler must
// reserve the ID once before starting work, and reconcile on repeated reads.
export function intake(db:Database,request:unknown){
 if(db.inTransaction)throw Error('Independent commit required');
 return db.transaction(()=>{
  const {saved,task}=admit(db,request);
  if(saved!==null)return saved;
  db.run('CREATE TABLE IF NOT EXISTS deferred(id TEXT PRIMARY KEY,input TEXT NOT NULL)');
  db.run('INSERT INTO deferred VALUES(?,?)',task.id,task.input);
  return null;
 }).immediate();
}

export function pending(db:Database,id:string){
 const task=assignment(id);
 if(!db.query(`SELECT 1 FROM deferred d JOIN reports r USING(id,input)
   JOIN active a ON a.attempt='parser:'||d.id WHERE d.id=? AND d.input=?
   AND r.report IS NULL AND r.checksum IS NULL`).get(id,task.input))throw Error('Not pending');
 return task;
}

export function finishPending(db:Database,id:string,report:string){
 if(db.inTransaction)throw Error("Independent commit required");
 return db.transaction(()=>{
  pending(db,id);
  return complete(db,id,report);
 }).immediate();
}
