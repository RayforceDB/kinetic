import type {HubEvent} from './digest';

// The lead's side of the hub: its bus connection, which replays what was missed (subscribe {since}), and the playbook the hub
// gives over MCP. The token goes in a message and a header, never in an address or a log line.
export type Feed={request:(method:string,params?:unknown)=>Promise<unknown>,online:()=>boolean,stop:()=>void};
export type FeedOptions={url:string,token:string,since:()=>number|undefined,event:(e:HubEvent)=>void,
 // Events up to seq were told; a first start, without a since, begins at the head.
 caught:(seq:number)=>void,denied?:(why:string)=>void,log?:(line:string)=>void,base?:number,cap?:number};
export const topics=['rooms','items','results','capacity','projects'];

export function feed(o:FeedOptions):Feed{
 const log=o.log??(()=>{}),base=o.base??1000,cap=o.cap??60_000;
 let ws:WebSocket|null=null,live=false,stopped=false,failures=0,ids=0,timer:ReturnType<typeof setTimeout>|undefined;
 const waiting=new Map<number,{resolve:(v:unknown)=>void,reject:(e:Error)=>void}>();
 const call=(method:string,params?:unknown)=>new Promise<unknown>((resolve,reject)=>{
  if(!ws||ws.readyState!==1)return reject(Error('not connected'));
  const id=++ids;waiting.set(id,{resolve,reject});
  ws.send(JSON.stringify({jsonrpc:'2.0',id,method,...params===undefined?{}:{params}}));
 });
 async function begin(){
  await call('auth',{token:o.token});
  // A long gap comes in parts; the hub sends live events only after the last one.
  for(let since=o.since();;){
   const r=await call('subscribe',{topics,...since===undefined?{}:{since}}) as {seq:number,more?:boolean};
   o.caught(r.seq);
   if(!r.more)break;
   since=r.seq;
  }
  live=true;failures=0;log('connected to the hub');
 }
 function connect(){
  if(stopped)return;
  const s=ws=new WebSocket(new URL('/bus/v1',o.url.replace(/^http/,'ws')));
  s.addEventListener('message',m=>{
   if(s!==ws)return;
   let x:any;try{x=JSON.parse(String(m.data))}catch{return}
   if(x.method==='hello'){begin().catch(e=>{
    log(`the hub refused: ${(e as Error).message}`);
    if((e as Error).message!=='closed')o.denied?.((e as Error).message);
    s.close();
   });return}
   if(x.method==='event'){o.event(x.params as HubEvent);return}
   const w=waiting.get(x.id);if(!w)return;
   waiting.delete(x.id);
   if(x.error)w.reject(Error(String(x.error.message??'refused')));else w.resolve(x.result);
  });
  s.addEventListener('error',()=>{});
  s.addEventListener('close',()=>{
   if(s!==ws)return;
   if(live)log('disconnected from the hub');
   live=false;ws=null;
   for(const w of waiting.values())w.reject(Error('closed'));
   waiting.clear();
   if(!stopped)timer=setTimeout(connect,Math.min(cap,base*2**Math.min(failures++,10))*(0.5+Math.random()/2));
  });
 }
 connect();
 return {request:call,online:()=>live,stop(){stopped=true;clearTimeout(timer);ws?.close()}};
}

/** What the hub tells a lead when it connects over MCP: whole, since a client may cut a server's instructions short. */
export async function playbook(url:string,token:string,f:typeof fetch=fetch):Promise<string>{
 const r=await f(new URL('/mcp',url),{method:'POST',signal:AbortSignal.timeout(30_000),
  headers:{authorization:`Bearer ${token}`,'content-type':'application/json',accept:'application/json, text/event-stream'},
  body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'kinetic-lead',version:'1'}}})});
 if(!r.ok)throw Error(`the hub answered ${r.status} on /mcp`);
 const text=(await r.json() as any)?.result?.instructions;
 if(typeof text!=='string'||!text)throw Error('the hub gave no instructions on /mcp');
 return text;
}
