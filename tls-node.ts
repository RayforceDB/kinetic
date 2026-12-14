import {endpoint} from "./endpoint";
import {pool,readCapacity} from './node-limit';
// Disposable loopback experiment. One fixed assignment per outbound connection.
import {connect, type TLSSocket} from 'node:tls';
import {Database} from 'bun:sqlite';
import {implement,review} from './example';
import {digest} from './protocol';

export function receive(socket:TLSSocket,limit=8192):Promise<any>{
 return new Promise((resolve,reject)=>{
  let bytes=Buffer.alloc(0);
  socket.setTimeout(3000,()=>socket.destroy());
  socket.once('error',reject);
  socket.once('close',()=>reject(Error('Disconnected')));
  socket.on('data',chunk=>{
   bytes=Buffer.concat([bytes,chunk]);
   if(bytes.length>limit)return socket.destroy();
   if(!bytes.includes(10))return;
   socket.pause();
   try{resolve(JSON.parse(bytes.toString()))}catch{reject(Error('Invalid frame'))}
  });
 });
}
export async function node(afterCommit?:()=>void,afterAdmission?:()=>void){
 const {port,key,cert,ca,role,address='127.0.0.1'}=await Bun.stdin.json();
 if(!['author','reviewer'].includes(role))throw Error('Invalid role');
 const socket=connect({host:endpoint({address,port}).address,servername:'localhost',port,key,cert,ca,rejectUnauthorized:true});
 const message=await receive(socket);
 const {op,attempt,offer}=message;
 if(op==='capacity'){
  if(!socket.authorized||message.role!==role||Object.keys(message).length!==2)throw Error('Invalid capacity query');
  const db=new Database('results.db',{readonly:true});
  try{socket.end(JSON.stringify({op,role,...readCapacity(db)})+'\n');socket.resume()}
  finally{db.close()}
  return;
 }
 if(!['run','lookup'].includes(op)||typeof attempt!=='string'||!/^[a-f0-9-]{36}$/.test(attempt))throw Error('Invalid request');
 if(!socket.authorized||offer.state!=='ready'||offer.role!==role||!(/^[a-f0-9]{32}$/).test(offer.job)||typeof offer.job!=='string'||typeof offer.mask!=='string')throw Error('Invalid offer');
 const db=new Database('results.db',op==='lookup'?{readonly:true}:{create:true});
 if(op==='run')db.run('CREATE TABLE IF NOT EXISTS packets(attempt TEXT PRIMARY KEY, input TEXT, packet TEXT)');
 const local=op==='run'?pool(db):null;
 const input=digest(offer);
 const reserve=db.transaction(()=>{
  const row=db.query('SELECT input,packet FROM packets WHERE attempt=?').get(attempt) as {input:string,packet:string}|null;
  if(row){if(row.input!==input)throw Error('Conflict');return row.packet}
  if(!local)throw Error('No result');
  if(!local.claim(attempt)){
   const refusal=JSON.stringify({attempt,job:offer.job,role,refused:'capacity',input});
   db.run('INSERT INTO packets VALUES(?,?,?)',[attempt,input,refusal]);
   return refusal;
  }
  return null;
 });
 let packet=local?reserve.immediate():reserve.deferred();
 if(packet===null){
  afterAdmission?.();
  try{
   if(role==='reviewer'&&!review(offer.files,offer.mask))throw Error('Rejected artifact');
   const value=role==='author'?implement(offer.mask):digest(offer.files);
   packet=JSON.stringify({attempt,job:offer.job,role,value});
  }catch(error){db.transaction(()=>local!.finish(attempt)).immediate();throw error}
  db.transaction(()=>{
   local!.finish(attempt);
   db.run('INSERT INTO packets VALUES(?,?,?)',[attempt,input,packet]);
  }).immediate();
 }
 db.close();
 afterCommit?.();
 socket.end(packet+'\n');socket.resume();
}

if(import.meta.main)await node();
