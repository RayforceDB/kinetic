import {round,type Role} from './protocol';
import type {Ledger} from './ledger';

// A reconnect can only look up a result. Starting work requires a fresh claim.
export function dispatch(db:Ledger,job:string,role:Role,node:string,stopped?:string){
 const attempt=db.decide(true,()=>{
  const id=stopped===undefined?db.claim(job,role):db.replaceStopped(job,role,stopped);
  if(id)db.pinNode(id,node);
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
 return {op,attempt,offer,node:db.nodePin(attempt)};
}
export function accept(db:Ledger,job:string,role:Role,packet:any,peer:string){
 if(!packet?.attempt||packet.attempt!==db.current(job,role))throw Error('Stale attempt');
 if(db.nodePin(packet.attempt)!==peer)throw Error('Wrong node');
 return round(job,db,packet.attempt).record(role,packet);
}
