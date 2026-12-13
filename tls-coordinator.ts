import {endpoint,type Endpoint} from "./endpoint";
import {createServer,type TLSSocket} from 'node:tls';
import type {Socket} from 'node:net';
import type {Ledger} from './ledger';
import type {Role} from './protocol';
import {recordRefusal,replaceRefused,accept,dispatch,identityPin,recover} from './tls-attempt';
import {receive} from './tls-node';

export type Credentials={bind?:Endpoint,key:string,cert:string,ca:string[]};
type Action={mode:'lookup'}|{mode:'replace-refused',certificate:string,attempt:string}|{mode:'run',certificate:string,stopped?:string};

// One connection, one assignment. Never turn a failed lookup into a launch.
export async function coordinate(db:Ledger,job:string,role:Role,host:Credentials,action:Action){
 return listen(host,async(socket,peer,expired)=>{
   const lookup=action.mode==='lookup'?recover(db,job,role):null;
   const selected=action.mode==='lookup'?lookup!.node:identityPin(action.certificate);
   if(identityPin(peer)!==selected)throw Error('Wrong node');
   const request=action.mode==='lookup'?lookup!:action.mode==='replace-refused'?replaceRefused(db,job,role,peer,action.attempt):dispatch(db,job,role,peer,action.stopped);
   const reply=receive(socket);
   socket.write(JSON.stringify(request)+'\n');
   const packet=await reply;
   if(expired()||packet?.attempt!==request.attempt)throw Error('Stale attempt');
   if('refused' in packet){
    return recordRefusal(db,job,role,packet,peer);
   }
   return accept(db,job,role,packet,peer);
 });
}

// Snapshot only: admission remains local and may change after the reply.
export function discover(host:Credentials,certificate:string,role:Role){
 const node=identityPin(certificate);
 return listen(host,async(socket,peer)=>{
  if(identityPin(peer)!==node)throw Error('Wrong node');
  const reply=receive(socket);
  socket.write(JSON.stringify({op:'capacity',role})+'\n');
  const packet=await reply;
  const {slots,used}=packet;
  if(packet.op!=='capacity'||packet.role!==role||Object.keys(packet).length!==4||
     !Number.isInteger(slots)||slots<0||slots>64||!Number.isInteger(used)||used<0||used>64)throw Error('Invalid capacity');
  return {node,role,slots,used,free:Math.max(0,slots-used)};
 });
}

export async function listen<T>(host:Credentials,exchange:(socket:TLSSocket,peer:Buffer,expired:()=>boolean)=>Promise<T>){
 const {address,port}=endpoint(host.bind===undefined?{address:'127.0.0.1',port:0}:host.bind,true);
 const result=Promise.withResolvers<T>();
 const sockets=new Set<Socket>();
 let active=false,finished=false;
 const server=createServer({...host,requestCert:true,rejectUnauthorized:true},async socket=>{
  if(finished||active){socket.destroy();return}
  active=true;
  try{
   if(!socket.authorized)throw Error('TLS rejected');
   const peer=socket.getPeerCertificate().raw;
   result.resolve(await exchange(socket,peer,()=>finished));
  }catch(error){result.reject(error)}
 });
 server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s))});
 server.on('tlsClientError',()=>{if(!active)result.reject(Error('TLS rejected'))});
 const ready=Promise.withResolvers<number>();
 server.on('error',e=>{ready.reject(e);result.reject(e)});
 server.listen(port,address,()=>ready.resolve((server.address() as {port:number}).port));
 const timer=setTimeout(()=>result.reject(Error('Deadline')),address==='127.0.0.1'?5000:30000);
 const done=result.promise.finally(()=>{
  finished=true;clearTimeout(timer);server.close();for(const s of sockets)s.destroy();
 });
 try{return {port:await ready.promise,done}}catch(e){await done.catch(()=>{});throw e}
}
