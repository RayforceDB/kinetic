import {checkProjectTask} from '../shared/project-packet';
import {checkReviewPartTask,hasReviewPartHeader,reviewPartFormat} from '../shared/part-packet';
import {checkTask} from '../shared/role-packet';
import {createHash,createPublicKey,verify} from 'node:crypto';
import {SQLiteError,type Database} from 'bun:sqlite';
import {mediaType,readText} from './http';
import {initDispatch,nextDispatch,recordResult,recordFailure,recordRefusal} from './node-dispatch';
import {recordPoll} from './panel-data';
import {claimWork,settleWork} from './open-queue';
import {pilotTask} from '../shared/pilot-task';
import raw from '../shared/offline-task.json';
const pilot=pilotTask(raw,'claude');
export const devicePin=(key:string)=>createHash('sha256').update(Buffer.from(key,'base64')).digest('hex');
const payloadLimit=420000,bodyLimit=payloadLimit+4096;
// The GitHub account a device key is bound to, if it paired by GitHub sign-in.
function account(db:Database,key:string):number|null{
 if(!db.query("SELECT 1 FROM pragma_table_info('device_pair_keys') WHERE name='github_id'").get())return null;
 const row=db.query<{github_id:number|null},[string]>('SELECT github_id FROM device_pair_keys WHERE public_key=?').get(key);
 return row?.github_id??null;
}
export function deviceChannel(db:Database){
 initDispatch(db);
 db.run('CREATE TABLE IF NOT EXISTS device_nonce(pin TEXT, nonce TEXT, expiry INTEGER, PRIMARY KEY(pin,nonce))');
 db.run('CREATE INDEX IF NOT EXISTS device_nonce_expiry ON device_nonce(expiry)');
 const accountOf=(key:string)=>account(db,key);
 return async(req:Request)=>{
  const error=(status:number,value:object)=>Response.json(value,{status,headers:{'cache-control':'no-store'}});
  // A missing approval is reported as such so a revoked node can pair again.
  // Everything else a caller gets wrong is one indistinct denial.
  const deny=()=>error(403,{error:'denied'});
  const url=new URL(req.url);
  if(url.protocol!=='https:'||url.pathname!=='/node/v1'||req.method!=='POST'||mediaType(req)!=='application/json')return deny();
  const text=await readText(req,bodyLimit);
  if(text===null)return error(413,{error:'too-large'});
  try{
   let envelope:unknown;
   try{envelope=JSON.parse(text)}catch{return deny()}
   const {key,payload,signature}=(envelope??{}) as Record<string,unknown>;
   if(typeof key!=='string'||typeof payload!=='string'||typeof signature!=='string'||payload.length>payloadLimit||signature.length!==88)return deny();
   if(!db.query('select 1 from device_pair_keys where public_key=?').get(key))return error(401,{error:'unknown-device'});
   const publicKey=createPublicKey({key:Buffer.from(key,'base64'),type:'spki',format:'der'});
   if(publicKey.asymmetricKeyType!=='ed25519'||!verify(null,Buffer.from('kinetic.node.v1\n'+payload),publicKey,Buffer.from(signature,'base64')))return deny();
   const {nonce,time,body}=JSON.parse(payload),now=Date.now(),pin=devicePin(key);
   if(typeof nonce!=='string'||!/^[a-f0-9]{32}$/.test(nonce)||!Number.isSafeInteger(time)||!body||typeof body!=='object')return deny();
   if(Math.abs(time-now)>60000)return error(403,{error:'clock',now});
   db.run('DELETE FROM device_nonce WHERE expiry<?',[now]);
   if(!db.run('INSERT OR IGNORE INTO device_nonce VALUES(?,?,?)',[pin,nonce,time+60000]).changes)return deny();
   const reply=(value:unknown)=>Response.json(value,{headers:{'cache-control':'no-store'}});
   if(body.op==='poll'||body.op==='heartbeat'){
    const {held,limit}=body;
    if(!Number.isInteger(held)||held<0||held>64||!Number.isInteger(limit)||limit<0||limit>64)return deny();
    const available=Math.max(0,limit-held);
    recordPoll(db,pin,{held,limit,available});
    if(body.op==='heartbeat')return reply({accepted:true});
    // Legacy clients must never consume project grants. New clients may
    // recover pending results even after disabling a role, but not start it.
    if(body.projectRoles===undefined)return reply({offer:nextDispatch(db,pin,available>0,pilot.digest)});
    const roles=body.projectRoles;
    if(!Array.isArray(roles)||roles.length>3||roles.some(r=>!['review','code','test'].includes(r)))return deny();
    const projects=body.projects;
    if(projects!==undefined&&(!Array.isArray(projects)||projects.length>500||projects.some(p=>typeof p!=='string'||p.length>140)))return deny();
    settleWork(db,now);
    // With a free slot and nothing already queued here, take open work for this contributor.
    if(available>0&&!db.query("SELECT 1 FROM node_dispatch WHERE node_pin=? AND state='queued'").get(pin)){
     const account=accountOf(key);
     if(account!==null)claimWork(db,{pin,accountId:account,roles,projects},now);
    }
    const supportsParts=body.reviewPart===reviewPartFormat;
    const candidates=db.query<{task:string,state:string},[string]>(`SELECT task,state FROM node_dispatch
      WHERE node_pin=? AND state <> 'finished'
      AND NOT EXISTS (SELECT 1 FROM node_refusal r WHERE r.id=node_dispatch.id)
      AND NOT EXISTS (SELECT 1 FROM node_failure f WHERE f.id=node_dispatch.id)
      ORDER BY position`).iterate(pin);
    let digest:string|undefined;
    for(const row of candidates){
     if(row.state!=='pending'&&available===0)continue;
     try{
      const packet=checkTask(JSON.parse(row.task));
      if(packet.digest!==pilot.digest){
       if(hasReviewPartHeader(packet)){
        // A pending lookup still needs format support after the role is disabled.
        if(!supportsParts)continue;
        checkReviewPartTask(packet);
       }else checkProjectTask(packet);
       if(row.state==='queued'&&!roles.includes(packet.role))continue;
      }
      digest=packet.digest;break;
     }catch{continue}
    }
    return reply({offer:digest?nextDispatch(db,pin,available>0,digest):null});
   }
   if(typeof body.id!=='string')return deny();
   const saved=db.query<{task:string},[string,string]>('SELECT task FROM node_dispatch WHERE node_pin=? AND id=?').get(pin,body.id);
   if(!saved)return deny();
   let task=pilot;
   if(body.id!==pilot.id){
    const packet=checkTask(JSON.parse(saved.task));
    task=hasReviewPartHeader(packet)?checkReviewPartTask(packet):checkProjectTask(packet);
   }
   if(body.id!==task.id||body.digest!==task.digest)return deny();
   if(body.op==='result')recordResult(db,pin,{id:task.id,digest:task.digest,output:body.output});
   else if(body.op==='failed'&&['exited','not-started'].includes(body.failure))recordFailure(db,pin,task.id,task.digest,body.failure);
   else if(body.op==='refused'&&(body.reason===undefined||body.reason==='declined'||body.reason==='lost-grant'))recordRefusal(db,pin,task.id,task.digest,body.reason);
   else return deny();
   settleWork(db);
   return reply({accepted:true});
  }catch(e){return e instanceof SQLiteError?error(503,{error:'unavailable'}):deny()}
 };
}
