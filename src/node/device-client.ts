import {enabledRoles} from '../shared/project-policy';
import {checkProjectTask} from '../shared/project-packet';
import {checkReviewPartTask,hasReviewPartHeader,reviewPartFormat} from '../shared/part-packet';
import {checkStepTask,hasStepHeader,leaseMs,stepFormat} from '../shared/step-packet';
import {withHeartbeat} from './heartbeat';
import {sign,randomBytes} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import type {UI} from './setup-node';
import type {runtime,CheckpointReply} from './live-run';
import {pilotTask} from '../shared/pilot-task';
import {checkTask} from '../shared/role-packet';
import {pollProjects} from './project-scope';
import raw from '../shared/offline-task.json';
import {backoff,NodeError} from './node-error';
import {deviceKey} from './device-key';
import {record} from './activity';
import {describeTask,taskLabel} from './task-ledger';
const pilot=pilotTask(raw,'claude');
type Status=(online:boolean,error?:unknown)=>void;
export type Offer=Awaited<ReturnType<typeof poll>>;
// One poll. Returns the validated offer, if any, with what the node reported when it was granted.
// The poll itself is cancelled by `signal`; the offer's own exchanges (heartbeats,
// checkpoints, the receipt) by `tasks`, so a stopping node can still hand work back.
export async function poll(db:Database,node:ReturnType<typeof runtime>,ui:UI,signal:AbortSignal,tasks=signal){
 const device=db.query('SELECT publicKey,account FROM device WHERE approved=1').get() as {publicKey:string,account:string}|null;
 if(!device)throw Error('Not paired');
 const secret=await deviceKey(ui.vault,device.account,device.publicKey);
 const post=(body:object,cancel:AbortSignal)=>{
  cancel.throwIfAborted();
  const payload=JSON.stringify({nonce:randomBytes(16).toString('hex'),time:Date.now(),body});
  const signature=sign(null,Buffer.from('kinetic.node.v1\n'+payload),secret).toString('base64');
  return ui.post('/node/v1',{key:device.publicKey,payload,signature},cancel);
 };
 const send=(body:object)=>post(body,tasks);
 const before=node.control.agents().find(a=>a.name==='claude')!;
 const enabled=!!before.capacity&&before.limit>0&&await ui.status('claude',signal)==='ready';
 const a=node.control.agents().find(a=>a.name==='claude')!;
 // Outside the contributor's active hours or past the daily cap, advertise no capacity at all.
 const limit=enabled&&a.capacity&&node.allows()?a.limit:0;
 const roles=enabledRoles(db);
 // Keep advertising support after opting out so pending parts can be recovered.
 const projects=pollProjects(db);
 // steps: this node runs stepped work, sends checkpoints and yields. Hubs without steps ignore it.
 const {offer}=await post({op:'poll',limit,held:a.held,projectRoles:roles,reviewPart:reviewPartFormat,steps:stepFormat,...projects?{projects}:{}},signal);
 signal.throwIfAborted();
 if(offer===null)return null;
 let task=pilot,project=false;
 try{
  if(!['run','lookup'].includes(offer.op))throw Error('Invalid offer');
  const packet=checkTask(offer.task);
  project=packet.digest!==pilot.digest;
  if(project)task=hasStepHeader(packet)?checkStepTask(packet):hasReviewPartHeader(packet)?checkReviewPartTask(packet):checkProjectTask(packet);
 }catch(e){throw new NodeError('invalid-offer',String((e as Error)?.message??e))}
 return {op:offer.op as 'run'|'lookup',task,project,roles,limit,held:a.held,send};
}
// Runs or looks up one offer and delivers its receipt. Admission happens before the first await,
// so offers handled side by side are admitted in the order they were polled.
// Sends one checkpoint, retrying through short outages for as long as the lease could
// still hold. Past that the hub has reclaimed the attempt anyway.
async function deliver(send:(body:object)=>Promise<any>,body:object,signal:AbortSignal,sleep:(ms:number)=>Promise<void>):Promise<CheckpointReply>{
 const until=Date.now()+leaseMs;
 for(let failures=1;;failures++){
  try{return await send(body)}
  catch(e){
   const transient=e instanceof NodeError&&['offline','unavailable','rate-limited'].includes(e.kind);
   if(!transient||signal.aborted||Date.now()>until)throw e;
   await sleep(Math.min(backoff(failures,e),Math.max(0,until-Date.now())));
  }
 }
}
// Runs or looks up one offer and delivers its receipt. Stepped work sends a checkpoint
// after every step and is watched while it runs: a pause, or the end of active hours,
// hands it back (a yield) with its checkpoints instead of finishing or losing it.
export async function handle(db:Database,node:ReturnType<typeof runtime>,offer:NonNullable<Offer>,signal:AbortSignal,status:Status=()=>{},beat?:number,
 {watchMs=1000,sleep=(ms:number)=>Bun.sleep(ms)}:{watchMs?:number,sleep?:(ms:number)=>Promise<void>}={}){
 const {task,project,roles,limit,held,send}=offer;
 status(true);
 const stepped=project&&hasStepHeader(task);
 const io=stepped?{checkpoint:(step:number,output:string)=>deliver(send,{op:'checkpoint',id:task.id,digest:task.digest,step,output},signal,sleep)}:undefined;
 const watch=stepped&&offer.op==='run'?setInterval(()=>{const why=node.yieldReason();if(why)node.control.yield(task.id,why)},watchMs):undefined;
 let saved;
 try{
  saved=offer.op==='lookup'?node.lookup(task,project):await withHeartbeat(node,send,signal,()=>{
   const allowed=!project||(roles.includes(task.role)&&enabledRoles(db).includes(task.role));
   return node.runGranted(task,allowed&&limit>held,project,io);
  },status,beat);
 }finally{clearInterval(watch)}
 // A reclaimed attempt is already the hub's again: nothing to deliver.
 if(saved&&saved.op!=='pending'&&!(saved.op==='yield'&&saved.reason==='reclaimed')){
  await send({...saved,id:task.id,digest:task.digest});
  const what=saved.op==='result'?'result':saved.op==='failed'?'failure':saved.op==='yield'?'handoff':'refusal';
  record(db,'delivered',`${taskLabel(task.id,describeTask(task))} · ${what}`);
 }
}
export async function exchange(db:Database,node:ReturnType<typeof runtime>,ui:UI,signal:AbortSignal,status:Status=()=>{}){
 const offer=await poll(db,node,ui,signal);
 if(offer)await handle(db,node,offer,signal,status);
}
