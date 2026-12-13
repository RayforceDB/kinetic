// Disposable loopback experiment. One fixed assignment per outbound connection.
import {connect, type TLSSocket} from 'node:tls';
import {Database} from 'bun:sqlite';
import {implement,review} from './example';
import {digest} from './protocol';

export function receive(socket:TLSSocket):Promise<any>{
 return new Promise((resolve,reject)=>{
  let bytes=Buffer.alloc(0);
  socket.setTimeout(3000,()=>socket.destroy());
  socket.once('error',reject);
  socket.once('close',()=>reject(Error('Disconnected')));
  socket.on('data',chunk=>{
   bytes=Buffer.concat([bytes,chunk]);
   if(bytes.length>8192)return socket.destroy();
   if(!bytes.includes(10))return;
   socket.pause();
   try{resolve(JSON.parse(bytes.toString()))}catch{reject(Error('Invalid frame'))}
  });
 });
}
if(import.meta.main){
 const {port,key,cert,ca,role}=await Bun.stdin.json();
 if(!['author','reviewer'].includes(role))throw Error('Invalid role');
 const socket=connect({host:'127.0.0.1',servername:'localhost',port,key,cert,ca,rejectUnauthorized:true});
 const offer=await receive(socket);
 if(!socket.authorized||offer.state!=='ready'||offer.role!==role||!(/^[a-f0-9]{32}$/).test(offer.job)||typeof offer.job!=='string'||typeof offer.mask!=='string')throw Error('Invalid offer');
 const db=new Database('results.db');
 db.run('CREATE TABLE IF NOT EXISTS packets(job TEXT, role TEXT, input TEXT, packet TEXT, PRIMARY KEY(job,role))');
 const packet=db.transaction(()=>{
  const input=digest(offer);
  const row=db.query('SELECT input,packet FROM packets WHERE job=? AND role=?').get(offer.job,role) as {input:string,packet:string}|null;
  if(row){if(row.input!==input)throw Error('Conflict');return row.packet}
  if(role==='reviewer'&&!review(offer.files,offer.mask))throw Error('Rejected artifact');
  const value=role==='author'?implement(offer.mask):digest(offer.files);
  const packet=JSON.stringify({job:offer.job,role,value});
  db.run('INSERT INTO packets VALUES(?,?,?,?)',[offer.job,role,input,packet]);
  return packet;
 }).immediate();
 db.close();socket.end(packet+'\n');socket.resume();
}
