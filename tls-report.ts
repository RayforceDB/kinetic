import {connect} from 'node:tls';
import type {Database} from 'bun:sqlite';
import {endpoint} from './endpoint';
import {assignment,verify} from './model';
import {intake,provide} from './report-provider';
import {identityPin} from './tls-attempt';
import {listen,type Credentials} from './tls-coordinator';
import {receive} from './tls-node';

// Separate entry point. The normal worker never gains a model callback.
export function requestReport(host:Credentials,certificate:string,id:string,op:'run'|'lookup'){
 const pin=identityPin(certificate),{input}=assignment(id);
 if(op!=='run'&&op!=='lookup')throw Error('Invalid operation');
 return listen(host,async(socket,peer)=>{
  if(identityPin(peer)!==pin)throw Error('Wrong worker');
  const pending=receive(socket);
  socket.write(JSON.stringify({op,id,input})+'\n');
  const encoded=await pending;
  if(typeof encoded!=='string')throw Error('Invalid report');
  const bytes=Buffer.from(encoded,'base64');
  if(bytes.toString('base64')!==encoded)throw Error('Invalid encoding');
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  verify(id,text);
  return text;
 });
}

type Local={key:string,cert:string,controller:string,address?:string,port:number,id:string};
export async function reportNode(db:Database,local:Local,provider:Parameters<typeof provide>[2]|'defer',afterCommit?:()=>void){
 const {key,cert,controller,id}=local;
 const {address,port}=endpoint({address:local.address??'127.0.0.1',port:local.port});
 const pin=identityPin(controller),{input}=assignment(id);
 const socket=connect({host:address,port,key,cert,ca:controller,servername:'localhost',rejectUnauthorized:true});
 try{
  const request=await receive(socket);
  if(!socket.authorized||identityPin(socket.getPeerCertificate().raw)!==pin)throw Error('Wrong controller');
  if(request?.id!==id||request.input!==input)throw Error('Wrong assignment');
  const bind=db.transaction(()=>{
   if(request.op==="run"){
    db.run("CREATE TABLE IF NOT EXISTS report_owners(id TEXT PRIMARY KEY,pin TEXT NOT NULL)");
    const prior=db.query("SELECT 1 FROM sqlite_master WHERE type=\'table\' AND name=\'reports\'").get();
    if(!prior||!db.query("SELECT 1 FROM reports WHERE id=?").get(id))db.run("INSERT OR IGNORE INTO report_owners VALUES(?,?)",id,pin);
   }
   if(!db.query("SELECT 1 FROM report_owners WHERE id=? AND pin=?").get(id,pin))throw Error("Wrong report owner");
  });
  if(request.op==="run")bind.immediate();else bind();
  const text=provider==='defer'&&request.op==='run'?intake(db,request):
   await provide(db,request,provider==='defer'?async()=>{throw Error('Lookup only')}:provider);
  if(text===null){socket.destroy();return}
  afterCommit?.();
  socket.end(JSON.stringify(Buffer.from(text).toString('base64'))+'\n');
  socket.resume();
 }catch(error){socket.destroy();throw error}
}
