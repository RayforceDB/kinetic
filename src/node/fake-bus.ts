import {createPublicKey,randomBytes,verify} from 'node:crypto';
import type {ServerWebSocket} from 'bun';
import {BUS_PATH,PROTOCOL,authMessage,check,codes,fail,notify,parseMessage,reply,request} from '../shared/bus';

// A hub's bus for tests, built from the protocol contract alone: hello, auth with a device key,
// acknowledgements for everything a node sends, and assign/cancel pushed to the node.
export type Got={method:string,params:any,id:string|number|undefined};
type Data={nonce:string,device?:string};
export function fakeBus(o:{devices:string[],ack?:(g:Got)=>boolean|{code:number,message:string}}){
 const got:Got[]=[],sockets=new Set<ServerWebSocket<Data>>(),waits=new Set<()=>void>(),answers=new Map<string,(m:any)=>void>();
 let seq=0;
 const server=Bun.serve<Data>({port:0,
  fetch(req,srv){
   if(new URL(req.url).pathname!==BUS_PATH)return new Response('not found',{status:404});
   return srv.upgrade(req,{data:{nonce:randomBytes(16).toString('hex')}})?undefined:new Response('upgrade',{status:400});
  },
  websocket:{
   open(ws){sockets.add(ws);ws.send(JSON.stringify(notify('hello',{protocol:PROTOCOL,nonce:ws.data.nonce,now:Date.now()})))},
   close(ws){sockets.delete(ws)},
   message(ws,raw){
    const m=parseMessage(String(raw));if(!m)return;
    if(!('method' in m)){const f=answers.get(String(m.id));answers.delete(String(m.id));f?.(m);return}
    const id='id' in m?(m as {id:string|number}).id:undefined;
    if(m.method==='auth'){
     const a=check.auth(m.params) as {device:string,signature:string}|null;
     const ok=!!a&&o.devices.includes(a.device)&&(()=>{try{return verify(null,Buffer.from(authMessage(ws.data.nonce)),createPublicKey({key:Buffer.from(a.device,'base64'),format:'der',type:'spki'}),Buffer.from(a.signature,'base64'))}catch{return false}})();
     got.push({method:'auth',params:{...m.params as object,valid:ok},id});
     if(ok)ws.data.device=a!.device;
     ws.send(JSON.stringify(ok?reply(id!,{ok:true}):fail(id!,codes.unauthorized,'unknown device')));
    }else{
     const valid=(check as Record<string,(p:unknown)=>unknown>)[m.method]?.(m.params);
     const g={method:m.method,params:m.params,id};got.push(g);
     if(!ws.data.device)ws.send(JSON.stringify(fail(id!,codes.unauthorized,'auth first')));
     else if(!valid)ws.send(JSON.stringify(fail(id!,codes.params,'invalid params')));
     else{const r=o.ack?o.ack(g):true;if(r===true)ws.send(JSON.stringify(reply(id!,{ok:true})));else if(r)ws.send(JSON.stringify(fail(id!,r.code,r.message)))}
    }
    for(const f of [...waits])f();
   },
  }});
 const authed=()=>[...sockets].find(s=>s.data.device);
 return {
  url:`ws://localhost:${server.port}${BUS_PATH}`,origin:`http://localhost:${server.port}`,got,
  sockets:()=>sockets.size,
  /** Resolves with the first message that matches, now or when it arrives. */
  waitFor(pred:(g:Got)=>boolean,ms=15000):Promise<Got>{
   return new Promise((resolve,reject)=>{
    const f=()=>{const g=got.find(pred);if(g){waits.delete(f);clearTimeout(t);resolve(g)}};
    const t=setTimeout(()=>{waits.delete(f);reject(Error('timed out waiting; got '+got.map(g=>g.method).join(',')))},ms);
    waits.add(f);f();
   });
  },
  /** Sends a request to the authenticated node and resolves with its answer. */
  call(method:string,params:unknown):Promise<any>{
   const ws=authed();if(!ws)return Promise.reject(Error('no node'));
   const id=`h${++seq}`;
   return new Promise(r=>{answers.set(id,r);ws.send(JSON.stringify(request(id,method,params)))});
  },
  async whenAuthed(ms=15000){await this.waitFor(g=>g.method==='ready',ms)},
  drop(){for(const s of sockets)s.close(4002,'test drop')},
  stop(){server.stop(true)},
 };
}
export type FakeBus=ReturnType<typeof fakeBus>;
