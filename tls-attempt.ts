import {X509Certificate,createHash} from 'node:crypto';

// Derive both identifiers from the same enrolled or authenticated certificate.
export function identityPin(raw:Buffer|string){
 try{
  const cert=new X509Certificate(raw);
  const spki=cert.publicKey.export({type:'spki',format:'der'});
  return cert.fingerprint256+'/'+createHash('sha256').update(spki).digest('hex');
 }catch{throw Error('Invalid node pin')}
}
import {digest,round,type Role} from './protocol';
import type {Ledger} from './ledger';

function independent(db:Ledger,job:string,role:Role,node:string){
 if(role!=='reviewer')return;
 const source=db.current(job,'author');
 if(!source||db.nodePin(source).split('/')[1]===node.split('/')[1])throw Error('Independent node required');
}

// A reconnect can only look up a result. Starting work requires a fresh claim.
export function dispatch(db:Ledger,job:string,role:Role,certificate:Buffer|string,stopped?:string){
 const node=identityPin(certificate);
 const attempt=db.decide(true,()=>{
  const id=stopped===undefined?db.claim(job,role):db.replaceStopped(job,role,stopped);
  if(id){independent(db,job,role,node);db.pinNode(id,node)}
  return id;
 });
 if(!attempt)throw Error('Capacity exhausted');
 return request(db,job,role,attempt,'run');
}
export function recover(db:Ledger,job:string,role:Role){
 const attempt=db.current(job,role);
 if(!attempt)throw Error('Missing attempt');
 return request(db,job,role,attempt,'lookup');
}
function request(db:Ledger,job:string,role:Role,attempt:string,op:'lookup'|'run'){
 const offer=round(job,db,attempt).offer(role);
 if(offer.state!=='ready')throw Error('Not ready');
 const node=db.nodePin(attempt);
 independent(db,job,role,node);
 return {op,attempt,offer,node};
}
export function accept(db:Ledger,job:string,role:Role,packet:any,certificate:Buffer|string){
 const peer=identityPin(certificate);
 if(!packet?.attempt||packet.attempt!==db.current(job,role))throw Error('Stale attempt');
 if(db.nodePin(packet.attempt)!==peer)throw Error('Wrong node');
 independent(db,job,role,peer);
 return round(job,db,packet.attempt).record(role,packet);
}

function refusalReceipt(req:ReturnType<typeof recover>,job:string,role:Role){
 const packet={attempt:req.attempt,job,role,refused:'capacity',input:digest(req.offer)};
 return {packet,receipt:JSON.stringify([req.node,packet])};
}
export function recordRefusal(db:Ledger,job:string,role:Role,packet:unknown,certificate:Buffer|string){
 return db.decide(true,()=>{
  const req=recover(db,job,role);
  const expected=refusalReceipt(req,job,role);
  if(identityPin(certificate)!==req.node||JSON.stringify(packet)!==JSON.stringify(expected.packet))throw Error('Invalid refusal');
  db.storeRefusal(req.attempt,expected.receipt);
  return {refused:'capacity' as const,attempt:req.attempt};
 });
}
export function outstanding(db:Ledger,job:string,role:Role){
 return db.decide(false,()=>{
  const req=recover(db,job,role),stored=db.refusal(req.attempt);
  if(stored!==undefined&&stored!==refusalReceipt(req,job,role).receipt)throw Error('Invalid receipt');
  return {attempt:req.attempt,state:stored===undefined?'unconfirmed':'refused'};
 });
}
export function replaceRefused(db:Ledger,job:string,role:Role,certificate:Buffer|string,attempt:string){
 return db.decide(true,()=>{
  const prior=outstanding(db,job,role);
  if(prior.state!=='refused'||prior.attempt!==attempt)throw Error('No matching refusal');
  return dispatch(db,job,role,certificate,attempt);
 });
}
