import {withHeartbeat} from './heartbeat';
import {sign,randomBytes} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import type {UI} from './setup-node';
import type {runtime} from './live-run';
import {pilotTask} from './pilot-task';
import {checkTask} from './role-packet';
import {recoverRole} from './role-slots';
import raw from './offline-task.json';
const task=pilotTask(raw,'claude');
export async function exchange(db:Database,node:ReturnType<typeof runtime>,ui:UI,signal:AbortSignal,status:(online:boolean)=>void=()=>{}){
 const device=db.query('SELECT publicKey,account FROM device WHERE approved=1').get() as {publicKey:string,account:string}|null;
 if(!device)throw Error('Not paired');
 const secret=await ui.vault.get({service:'com.rayforcedb.kinetic',name:device.account});
 if(!secret)throw Error('Keychain unavailable');
 const send=(body:object)=>{
  signal.throwIfAborted();
  const payload=JSON.stringify({nonce:randomBytes(16).toString('hex'),time:Date.now(),body});
  const signature=sign(null,Buffer.from('kinetic.node.v1\n'+payload),secret).toString('base64');
  return ui.post('/node/v1',{key:device.publicKey,payload,signature});
 };
 const before=node.control.agents().find(a=>a.name==='claude')!;
 const enabled=!!before.capacity&&before.limit>0&&await ui.status('claude')==='ready';
 const a=node.control.agents().find(a=>a.name==='claude')!;
 const {offer}=await send({op:'poll',limit:enabled&&a.capacity?a.limit:0,held:a.held});
 signal.throwIfAborted();
 if(offer===null)return;
 if(!['run','lookup'].includes(offer.op)||checkTask(offer.task).digest!==task.digest)throw Error('Outside pilot');
 const {id,digest}=task;
 if(!recoverRole(db,id,digest)&&(offer.op==='lookup'||!enabled||!a.capacity||!a.limit))return;
 status(true);
 const saved=await withHeartbeat(node,send,signal,()=>node.run(task),status);
 if(saved.failure)await send({op:'failed',id,digest,failure:saved.failure});
 else if(saved.output!==null)await send({op:'result',id,digest,output:saved.output});
}
