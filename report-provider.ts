import type {Database} from 'bun:sqlite';
import {assignment,verify} from './model';
import {pool} from './node-limit';
import {digest} from './protocol';

type Provider=(prompt:string,signal:AbortSignal)=>Promise<string>;
// The only prompt is constructed locally. The caller supplies the provider, never the peer.
export async function provide(db:Database,request:unknown,provider:Provider,timeout=2000){
 if(!Number.isInteger(timeout)||timeout<1||timeout>30000)throw Error('Invalid timeout');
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
 if(saved!==null)return saved;
 const abort=new AbortController();
 const deadline=Promise.withResolvers<never>();
 const timer=setTimeout(()=>{deadline.reject(Error('Deadline'));abort.abort()},timeout);
 try{
  const report=await Promise.race([provider(JSON.stringify(task),abort.signal),deadline.promise]);
  if(typeof report!=='string')throw Error('Expected text');
  verify(id,report);
  db.transaction(()=>{
   if(db.run('UPDATE reports SET report=?,checksum=? WHERE id=? AND input=? AND report IS NULL AND checksum IS NULL',report,digest(report),id,input).changes!==1)throw Error('Claim changed');
   local!.finish(key);
  }).immediate();
  return report;
 }finally{clearTimeout(timer)}
}
