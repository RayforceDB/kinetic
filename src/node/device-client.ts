import {enabledRoles} from '../shared/project-policy';
import {checkProjectTask} from '../shared/project-packet';
import {checkReviewPartTask,hasReviewPartHeader,reviewPartFormat} from '../shared/part-packet';
import {withHeartbeat} from './heartbeat';
import {sign,randomBytes} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import type {UI} from './setup-node';
import type {runtime} from './live-run';
import {pilotTask} from '../shared/pilot-task';
import {checkTask} from '../shared/role-packet';
import raw from '../shared/offline-task.json';
import {NodeError} from './node-error';
const pilot=pilotTask(raw,'claude');
export async function exchange(db:Database,node:ReturnType<typeof runtime>,ui:UI,signal:AbortSignal,status:(online:boolean)=>void=()=>{}){
 const device=db.query('SELECT publicKey,account FROM device WHERE approved=1').get() as {publicKey:string,account:string}|null;
 if(!device)throw Error('Not paired');
 const secret=await ui.vault.get({service:'com.rayforcedb.kinetic',name:device.account}).catch(()=>null);
 if(!secret)throw new NodeError('keychain','Keychain unavailable');
 const send=(body:object)=>{
  signal.throwIfAborted();
  const payload=JSON.stringify({nonce:randomBytes(16).toString('hex'),time:Date.now(),body});
  const signature=sign(null,Buffer.from('kinetic.node.v1\n'+payload),secret).toString('base64');
  return ui.post('/node/v1',{key:device.publicKey,payload,signature});
 };
 const before=node.control.agents().find(a=>a.name==='claude')!;
 const enabled=!!before.capacity&&before.limit>0&&await ui.status('claude',signal)==='ready';
 const a=node.control.agents().find(a=>a.name==='claude')!;
 const limit=enabled&&a.capacity?a.limit:0;
 const roles=enabledRoles(db);
 // Keep advertising support after opting out so pending parts can be recovered.
 const {offer}=await send({op:'poll',limit,held:a.held,projectRoles:roles,reviewPart:reviewPartFormat});
 signal.throwIfAborted();
 if(offer===null)return;
 let task=pilot,project=false;
 try{
  if(!['run','lookup'].includes(offer.op))throw Error('Invalid offer');
  const packet=checkTask(offer.task);
  project=packet.digest!==pilot.digest;
  if(project)task=hasReviewPartHeader(packet)?checkReviewPartTask(packet):checkProjectTask(packet);
 }catch(e){throw new NodeError('invalid-offer',String((e as Error)?.message??e))}
 status(true);
 const saved=offer.op==='lookup'?node.lookup(task,project):await withHeartbeat(node,send,signal,()=>{
  const allowed=!project||(roles.includes(task.role)&&enabledRoles(db).includes(task.role));
  return node.runGranted(task,allowed&&limit>a.held,project);
 },status);
 if(saved&&saved.op!=='pending')await send({...saved,id:task.id,digest:task.digest});
}
