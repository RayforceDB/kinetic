import {withHeartbeat} from './heartbeat';
import {sign,randomBytes} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import type {UI} from './setup-node';
import type {runtime} from './live-run';
import {pilotTask} from './pilot-task';
import {checkTask} from './role-packet';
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
 const enabled=!!before.capacity&&before.limit>0&&await ui.status('claude',signal)==='ready';
 const a=node.control.agents().find(a=>a.name==='claude')!;
 const limit=enabled&&a.capacity?a.limit:0;
 const {offer}=await send({op:'poll',limit,held:a.held});
 signal.throwIfAborted();
 if(offer===null)return;
 if(!['run','lookup'].includes(offer.op)||checkTask(offer.task).digest!==task.digest)throw Error('Outside pilot');
 status(true);
 const saved=offer.op==='run'?await withHeartbeat(node,send,signal,()=>node.runGranted(task,limit>a.held),status):node.lookup(task);
 if(saved&&saved.op!=='pending')await send({...saved,id:task.id,digest:task.digest});
}
