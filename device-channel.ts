import {createHash,createPublicKey,verify} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import {initDispatch,nextDispatch,recordResult,recordFailure,recordRefusal} from './node-dispatch';
import {recordPoll} from './panel-data';
import {pilotTask} from './pilot-task';
import raw from './offline-task.json';
const task=pilotTask(raw,'claude');
export const devicePin=(key:string)=>createHash('sha256').update(Buffer.from(key,'base64')).digest('hex');
export function deviceChannel(db:Database){
 initDispatch(db);
 db.run('CREATE TABLE IF NOT EXISTS device_nonce(pin TEXT, nonce TEXT, expiry INTEGER, PRIMARY KEY(pin,nonce))');
 return async(req:Request)=>{
  const deny=()=>new Response(null,{status:403});
  const url=new URL(req.url);
  if(url.protocol!=='https:'||url.pathname!=='/node/v1'||req.method!=='POST'||req.headers.get('content-type')!=='application/json')return deny();
  try{
   const {key,payload,signature}=await req.json();
   if(typeof key!=='string'||typeof payload!=='string'||typeof signature!=='string'||payload.length>420000||signature.length!==88||!db.query('select 1 from device_pair_keys where public_key=?').get(key))return deny();
   const publicKey=createPublicKey({key:Buffer.from(key,'base64'),type:'spki',format:'der'});
   if(publicKey.asymmetricKeyType!=='ed25519'||!verify(null,Buffer.from('kinetic.node.v1\n'+payload),publicKey,Buffer.from(signature,'base64')))return deny();
   const {nonce,time,body}=JSON.parse(payload),now=Date.now(),pin=devicePin(key);
   if(!Number.isSafeInteger(time)||Math.abs(time-now)>60000||typeof nonce!=='string'||!/^[a-f0-9]{32}$/.test(nonce))return deny();
   db.run('DELETE FROM device_nonce WHERE expiry<?',[now]);
   if(!db.run('INSERT OR IGNORE INTO device_nonce VALUES(?,?,?)',[pin,nonce,time+60000]).changes)return deny();
   const reply=(value:unknown)=>Response.json(value,{headers:{'cache-control':'no-store'}});
   if(body.op==='poll'||body.op==='heartbeat'){
    const {held,limit}=body;
    if(!Number.isInteger(held)||held<0||held>64||!Number.isInteger(limit)||limit<0||limit>64)return deny();
    const available=Math.max(0,limit-held);
    recordPoll(db,pin,{held,limit,available});
    if(body.op==='heartbeat')return reply({accepted:true});
    return reply({offer:nextDispatch(db,pin,available>0,task.digest)});
   }
   if(body.id!==task.id||body.digest!==task.digest)return deny();
   if(body.op==='result')recordResult(db,pin,{id:task.id,digest:task.digest,output:body.output});
   else if(body.op==='failed'&&['exited','not-started'].includes(body.failure))recordFailure(db,pin,task.id,task.digest,body.failure);
   else if(body.op==='refused')recordRefusal(db,pin,task.id,task.digest);
   else return deny();
   return reply({accepted:true});
  }catch{return deny()}
 };
}
