import {createServer} from 'node:tls';
import type {Socket} from 'node:net';
import type {Ledger} from './ledger';
import type {Role} from './protocol';
import {recordRefusal,replaceRefused,accept,dispatch,identityPin,recover} from './tls-attempt';
import {receive} from './tls-node';

type Credentials={key:string,cert:string,ca:string[]};
type Action={mode:'lookup'}|{mode:'replace-refused',certificate:string,attempt:string}|{mode:'run',certificate:string,stopped?:string};

// One connection, one assignment. Never turn a failed lookup into a launch.
export async function coordinate(db:Ledger,job:string,role:Role,host:Credentials,action:Action){
 const result=Promise.withResolvers<ReturnType<typeof accept>|{refused:"capacity",attempt:string}>();
 const sockets=new Set<Socket>();
 let active=false,finished=false;
 const server=createServer({...host,requestCert:true,rejectUnauthorized:true},async socket=>{
  if(finished||active){socket.destroy();return}
  active=true;
  try{
   if(!socket.authorized)throw Error('TLS rejected');
   const peer=socket.getPeerCertificate().raw;
   const lookup=action.mode==='lookup'?recover(db,job,role):null;
   const selected=action.mode==='lookup'?lookup!.node:identityPin(action.certificate);
   if(identityPin(peer)!==selected)throw Error('Wrong node');
   const request=action.mode==='lookup'?lookup!:action.mode==='replace-refused'?replaceRefused(db,job,role,peer,action.attempt):dispatch(db,job,role,peer,action.stopped);
   const reply=receive(socket);
   socket.write(JSON.stringify(request)+'\n');
   const packet=await reply;
   if(finished||packet?.attempt!==request.attempt)throw Error('Stale attempt');
   if('refused' in packet){
    result.resolve(recordRefusal(db,job,role,packet,peer));return;
   }
   result.resolve(accept(db,job,role,packet,peer));
  }catch(error){result.reject(error)}
 });
 server.on('connection',s=>{sockets.add(s);s.once('close',()=>sockets.delete(s))});
 server.on('tlsClientError',()=>{if(!active)result.reject(Error('TLS rejected'))});
 const ready=Promise.withResolvers<number>();
 server.on('error',e=>{ready.reject(e);result.reject(e)});
 server.listen(0,'127.0.0.1',()=>ready.resolve((server.address() as {port:number}).port));
 const timer=setTimeout(()=>result.reject(Error('Deadline')),5000);
 const done=result.promise.finally(()=>{
  finished=true;clearTimeout(timer);server.close();for(const s of sockets)s.destroy();
 });
 try{return {port:await ready.promise,done}}catch(e){await done.catch(()=>{});throw e}
}
