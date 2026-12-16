import type {Database} from 'bun:sqlite';
import {managedActivated,managedReady,type UpdateControl,type UpdateStatus} from './update-control';

function isStatus(value:unknown):value is UpdateStatus{
 if(!value||typeof value!=='object')return false;
 const s=value as Record<string,unknown>;
 return (s.running===null||typeof s.running==='string')&&typeof s.automatic==='boolean'&&typeof s.phase==='string'&&
  (s.target===null||typeof s.target==='string')&&typeof s.detail==='string'&&typeof s.at==='number';
}

// One snapshot, including attempts whose task state may be out of sync.
function busy(db:Database){
 return !!db.query(`SELECT 1 FROM attempt WHERE outcome IS NULL
  UNION ALL SELECT 1 FROM task WHERE state IN ('waiting','assigned') LIMIT 1`).get();
}

export function updateChild(){
 const initial=process.env.KINETIC_MANAGED_STATUS;
 if(process.platform!=='linux'||!process.send||initial===undefined)return;
 const parsed:unknown=JSON.parse(initial);
 if(!isStatus(parsed))throw Error('Invalid KINETIC_MANAGED_STATUS');
 let status=parsed;
 const updates:UpdateControl={status:()=>status,request(){process.send!('request');return status}};
 return {updates,ready(db:Database,activate:()=>Promise<boolean>,stop:(code:number,afterGate?:()=>void)=>void){
  process.once('disconnect',()=>stop(1));
  if(!process.connected)return stop(1);
  let offered:string|undefined;
  process.on('message',message=>{
   if(message==='activate'){
    void activate().then(serving=>{
     if(serving&&process.connected)process.send!(managedActivated);
    }).catch(e=>{console.error('Activation failed',e);stop(1)});
    return;
   }
   if(!message||typeof message!=='object')return;
   if('status' in message&&isStatus(message.status))status=message.status;
   if(!('id' in message)||typeof message.id!=='string'||!message.id||!('drain' in message))return;
   const {id,drain}=message;
   if(drain==='probe'){
    // An offer reserves nothing: keep serving even if confirmation never comes.
    offered=busy(db)?undefined:id;
    process.send!({id,drain:offered?'offer':'busy'});
   }else if(drain==='confirm'&&id===offered&&'until' in message&&typeof message.until==='number'){
    offered=undefined;
    // Work may have arrived since the offer. Check again immediately before
    // closing admission, including time spent waiting on the database.
    if(busy(db))process.send!({id,drain:'busy'});
    else if(Date.now()<message.until)stop(75,()=>process.send!({id,drain:'accepted'}));
   }
  });
  busy(db); // Exercise both tables before the parent commits to this child.
  process.send!(managedReady);
 }};
}
