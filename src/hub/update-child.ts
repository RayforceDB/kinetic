import type {Database} from 'bun:sqlite';
import type {UpdateControl,UpdateStatus} from './update-control';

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
 return {updates,ready(db:Database,activate:()=>void,stop:(code:number,afterGate?:()=>void)=>void){
  process.once('disconnect',()=>stop(1));
  if(!process.connected)return stop(1);
  process.on('message',message=>{
   if(message==='activate')activate();
   else if(message==='drain'){
    // Do not yield between checking for work and blocking assignments.
    if(busy(db))process.send!('busy');
    else stop(75,()=>process.send!('drain-accepted'));
   }else if(message&&typeof message==='object'&&'status' in message&&isStatus(message.status))status=message.status;
  });
  busy(db); // Exercise both tables before the parent commits to this child.
  process.send!('ready');
 }};
}
