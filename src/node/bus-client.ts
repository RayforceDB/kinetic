import {sign,type KeyObject} from 'node:crypto';
import {authMessage,checkFromHub,codes,fail,limits,parseMessage,reply,request,type NodeUpdate,type Ready,type RoomDelivery,type TaskAssign,type TaskCancel,type TaskDone} from '../shared/bus';
import type {Item,Outbox} from './outbox';

// The node's one connection to its hub: a WebSocket to /bus/v1 carrying JSON-RPC 2.0. The hub
// says hello with a nonce, the node proves its paired key, then says what it is ready for. From
// there it is events both ways: the hub assigns and cancels, the node streams what its agents do
// from the outbox. A closed socket is reconnected with backoff, and whatever the hub had not
// acknowledged is sent again. Scratch eligibility, unlike delivery, never survives a disconnect.
export type BusState={kind:'connecting'|'online'|'offline'|'unpaired'|'denied',text:string};
export type Accept={ok:true}|{ok:false,code:number,message:string};
export type BusOptions={
 url:string,publicKey:string,key:KeyObject,outbox:Outbox,
 requests?:Record<string,{valid:(params:unknown)=>boolean,run:(params:unknown)=>Promise<unknown>}>,
 ready:()=>Ready,assign:(a:TaskAssign)=>Accept,cancel:(c:TaskCancel)=>void,
 // A room message for one of this node's running agents (live delivery).
 message?:(d:RoomDelivery)=>void,
 // The newest Kinetic release, as the hub says (hello, hub.latest), and an operator's request to update.
 latest?:(version:string)=>void,
 update?:(u:NodeUpdate)=>void,
 onState?:(s:BusState)=>void,log?:(line:string)=>void,
 WebSocket?:typeof WebSocket,random?:()=>number,base?:number,cap?:number,probeMs?:number,
};
// Answers that mean sending again cannot help: the attempt is over, or the message is wrong.
const FINAL=new Set<number>([codes.stale,codes.denied,codes.params,codes.invalid,codes.method]);

export function busClient(o:BusOptions){
 let servicing=false;
 const WS=o.WebSocket??WebSocket,random=o.random??Math.random,base=o.base??1000,cap=o.cap??60000,log=o.log??(()=>{});
 let ws:WebSocket|null=null,authed=false,stopped=false,failures=0,timer:ReturnType<typeof setTimeout>|undefined,seq=0,lastReady='';
 let state:BusState={kind:'connecting',text:'Connecting'};
 const inflight=new Set<number>(),waiting=new Map<string,(m:{result?:unknown,error?:{code:number,message:string}})=>void>();
 // Only a live submission can authorize sealing. Neither deleting an outbox row
 // nor accepting its replay on another connection is evidence for this run.
 const receipts=new Map<number,(ok:boolean)=>void>();
 function interrupt(){for(const finish of receipts.values())finish(false)}
 function submitDone(params:TaskDone,signal:AbortSignal):Promise<boolean>{
  const {id}=o.outbox.put('task.done',params);
  // put synchronously notifies push; WebSocket replies arrive on a later turn.
  if(signal.aborted||!authed||!inflight.has(id))return Promise.resolve(false);
  return new Promise(resolve=>{
   const abort=()=>finish(false);
   const timeout=setTimeout(abort,5000);
   function finish(ok:boolean){
    clearTimeout(timeout);signal.removeEventListener('abort',abort);
    receipts.delete(id);resolve(ok);
   }
   receipts.set(id,finish);signal.addEventListener('abort',abort,{once:true});
  });
 }
 const drainers=new Set<()=>void>();
 const set=(s:BusState)=>{if(s.kind===state.kind&&s.text===state.text)return;state=s;o.onState?.(s)};
 const send=(m:unknown)=>{const t=JSON.stringify(m);if(Buffer.byteLength(t)>limits.frame)return false;ws?.send(t);return true};
 function call(method:string,params:unknown,done?:(m:{result?:unknown,error?:{code:number,message:string}})=>void){
  const id=`r${++seq}`;if(done)waiting.set(id,done);send(request(id,method,params));
 }
 function push(item:Item){
  if(!authed||!ws||inflight.has(item.id))return;
  inflight.add(item.id);
  let sent:boolean;
  try{sent=send(request(`o${item.id}`,item.method,item.params))}
  catch{inflight.delete(item.id);return} // retain for reconnect; no live receipt
  if(!sent){log(`dropped ${item.method} for ${item.params.task}: larger than a bus frame`);inflight.delete(item.id);o.outbox.ack(item.id);settle()}
 }
 const settle=()=>{if(!o.outbox.size())for(const f of [...drainers])f()};
 const off=o.outbox.listen(push);
 function ready(force=false){
  if(!authed)return;
  const r=o.ready(),text=JSON.stringify(r);
  if(!force&&text===lastReady)return;
  lastReady=text;call('ready',r,m=>{if(m.error)log(`ready refused: ${m.error.message}`)});
 }
 function onMessage(raw:string){
  const m=parseMessage(raw);if(!m)return;
  if(!('method' in m)){
   const id=String(m.id);
   if(id.startsWith('o')){
    const n=Number(id.slice(1));
    if(!authed||m.id!==`o${n}`||!inflight.delete(n))return;
    responses++;
    const result=m.result;
    const accepted=!('error' in m)&&typeof result==='object'&&result!==null&&!Array.isArray(result)
     &&'ok' in result&&Object.hasOwn(result,'ok')&&result.ok===true;
    receipts.get(n)?.(accepted);
    if(!m.error||FINAL.has(m.error.code)){if(m.error)log(`hub refused outbox ${n}: ${m.error.message}`);o.outbox.ack(n);settle()}
    return;
   }
   const done=waiting.get(id);if(done)responses++;waiting.delete(id);done?.(m as never);return;
  }
  const id='id' in m?(m as {id:number|string}).id:undefined;
  const answer=(r:unknown)=>{if(id!==undefined)send(r)};
  if(m.method==='hello'){
   const h=checkFromHub.hello(m.params);if(!h){ws?.close(4000,'bad hello');return}
   if(h.latest)o.latest?.(h.latest);
   const signature=sign(null,Buffer.from(authMessage(h.nonce)),o.key).toString('base64');
   call('auth',{device:o.publicKey,signature},r=>{
    if(r.error){
     set(r.error.code===codes.unauthorized?{kind:'unpaired',text:'Hub does not know this computer · run kinetic reset, then kinetic'}:{kind:'denied',text:`Refused by hub · ${String(r.error.message).slice(0,60)}`});
     ws?.close(4001,'auth refused');return;
    }
    // What the outbox holds goes before ready, on the same socket: the hub stores it in order, so a
    // task it hands back to this node is built with it. No waiting for answers: a row the hub
    // refuses for now is sent again later and holds nothing up. Online is said last, so neither
    // its listeners nor a refresh meanwhile can say ready before the replay.
    authed=true;failures=0;
    for(const item of o.outbox.pending())push(item);
    ready(true);
    set({kind:'online',text:'Online'});
   });
   return;
  }
  if(!authed){if(id!==undefined)answer(fail(id,codes.unauthorized,'not authenticated'));return}
  // Live requests are never queued or replayed. A slow read must not answer on a new socket.
  if(o.requests&&Object.hasOwn(o.requests,m.method)){
   if(id===undefined)return;
   const handler=o.requests[m.method];
   if(!handler.valid(m.params)){answer(fail(id,codes.params,'invalid parameters'));return}
   if(servicing){answer(fail(id,codes.busy,'busy'));return}
   const socket=ws;
   servicing=true;
   void (async()=>{
    try{
     let result=await handler.run(m.params);
     // Legacy hubs reject even one extra key. Never infer support from a prior request,
     // nor one optional field from another: each has its own flag on the envelope.
     if(m.method==='node.resources'&&result&&typeof result==='object'){
      for(const k of ['managed_temp','cgroup_memory'] as const)
       if(k in (result as object)&&(m as Record<string,unknown>)[k]!==true){const {[k]:_,...rest}=result as Record<string,unknown>;result=rest}
     }
     if(ws===socket)answer(reply(id,result));
    }catch{if(ws===socket)answer(fail(id,codes.internal,'request failed'))}
    finally{servicing=false}
   })();
   return;
  }
  if(m.method==='task.assign'){
   const a=checkFromHub['task.assign'](m.params);
   if(!a){answer(fail(id??0,codes.params,'invalid task.assign'));return}
   const r=o.assign(a);
   answer(r.ok?reply(id??0,{accepted:true}):fail(id??0,r.code,r.message));
   return;
  }
  if(m.method==='task.cancel'){
   const c=checkFromHub['task.cancel'](m.params);
   if(!c){answer(fail(id??0,codes.params,'invalid task.cancel'));return}
   o.cancel(c);answer(reply(id??0,{ok:true}));return;
  }
  if(m.method==='hub.latest'||m.method==='node.update'){
   const u=m.method==='hub.latest'?checkFromHub['hub.latest'](m.params):checkFromHub['node.update'](m.params);
   if(u&&m.method==='hub.latest')o.latest?.(u.latest);
   else if(u)o.update?.(u as NodeUpdate);
   else log(`ignored an invalid ${m.method}`);
   if(id!==undefined)answer(u?reply(id,{ok:true}):fail(id,codes.params,`invalid ${m.method}`));
   return;
  }
  if(m.method==='room.message'){
   const d=checkFromHub['room.message'](m.params);
   if(d)o.message?.(d);else log('ignored an invalid room.message');
   if(id!==undefined)answer(d?reply(id,{ok:true}):fail(id,codes.params,'invalid room.message'));
   return;
  }
  if(id!==undefined)answer(fail(id,codes.method,`unknown method ${m.method}`));
 }
 let responses=0;
 let watch:ReturnType<typeof setInterval>|undefined;
 function connect(){
  if(stopped)return;
  timer=undefined;
  let socket:WebSocket;
  try{socket=new WS(o.url)}catch(e){log(`cannot connect: ${(e as Error).message}`);return retry()}
  interrupt();ws=socket;authed=false;inflight.clear();lastReady='';
  socket.onmessage=e=>{if(ws===socket)onMessage(typeof e.data==='string'?e.data:Buffer.from(e.data as ArrayBuffer).toString())};
  // A proxy can answer transport pings after losing its upstream. Require a
  // round trip to the hub itself. Even an old hub's method error proves life.
  let missed=0,pending='',before=responses;
  function lost(){
   if(ws!==socket)return;
   clearInterval(watch);ws=null;authed=false;interrupt();inflight.clear();waiting.clear();
   if(state.kind==='online')set({kind:'offline',text:'Offline · reconnecting'});
   retry();
  }
  socket.onclose=lost;
  watch=setInterval(()=>{
   if(ws!==socket)return;
   // A correlated outbox or ready reply also proves a round trip, not a push.
   if(pending&&responses!==before){waiting.delete(pending);pending=''}
   if(!authed||pending){
    if(++missed<2)return;
    log(authed?'Hub probe timed out':'Bus handshake timed out');
    lost();
    try{socket.terminate()}catch{try{socket.close()}catch{}}
    return;
   }
   pending='r'+(++seq);missed=0;before=responses;
   waiting.set(pending,()=>{pending='' });
   try{send(request(pending,'node.ping',{}))}catch{} // deadline still applies
  },o.probeMs??30_000);
  socket.onerror=()=>{};
 }
 // Full jitter, never sooner than half a second.
 function retry(){
  if(stopped||timer)return;
  if(state.kind==='connecting'||state.kind==='online')set({kind:'offline',text:'Offline · reconnecting'});
  const wait=Math.max(500,random()*Math.min(cap,base*2**Math.min(failures++,16)));
  timer=setTimeout(connect,wait);
 }
 return {
  start:connect,submitDone,
  state:()=>state,
  online:()=>authed,
  /** Sends `ready` again if what the node is ready for changed. Call it on every local change. */
  refresh:()=>ready(),
  /** Resolves once the outbox is empty, or after `ms`. */
  drained(ms:number){
   if(!o.outbox.size())return Promise.resolve(true);
   return new Promise<boolean>(r=>{let t:ReturnType<typeof setTimeout>;const f=()=>{clearTimeout(t);drainers.delete(f);r(true)};t=setTimeout(()=>{drainers.delete(f);r(false)},ms);drainers.add(f)});
  },
  /** Closes for good. Whatever is left in the outbox goes out on the next start. */
  stop(){stopped=true;clearInterval(watch);interrupt();off();clearTimeout(timer);const s=ws;ws=null;authed=false;try{s?.close(1000,'node stopping')}catch{}},
 };
}
export type BusClient=ReturnType<typeof busClient>;
