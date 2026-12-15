import type {Database} from 'bun:sqlite';
import type {Server} from 'bun';
import {pairing} from './device-pair';
import {operatorAccess} from './operator-auth';
import {githubPairing,type Policy} from './github-pair';
import {api} from './api';
import {githubApp as makeApp,type GitHubApp} from './github-app';
import {checkOrigin} from './origin';
import {migrate} from './schema';
import {siteFiles} from './site-files';
import {store as makeStore} from './store';
import {coordinator} from './coordinator';
import {rooms as makeRooms} from './rooms';
import {bus as makeBus,type Peer} from './bus-server';
import {githubEvents} from './github-events';
import {publisher} from './publish';
import {mcp as makeMcp} from './mcp';
import {retention} from './retention';
import {BUS_PATH,type TaskAssign} from '../shared/bus';
export {checkOrigin};

// The public hub behind one listener: pairing, the bus, GitHub webhooks, MCP,
// the read-only REST API and the site. Handlers see URLs rebuilt from the
// configured public origin, never from the Host header, so it runs the same
// behind a TLS-terminating proxy as with Bun terminating TLS itself.

export type Options={
 db:Database,
 origin:string,           // public https origin, for example https://kinetic.example.org
 verifier:string,         // SHA-256 hex of the operator's random 64-hex password
 trustProxy?:boolean,     // take the client address from the proxy's X-Forwarded-For
 github?:{clientId:string,policy?:Policy,fetch?:typeof fetch}, // pair by GitHub sign-in
 // Act as the Kinetic GitHub App: projects, webhooks and publishing.
 githubApp?:{appId:number,privateKey:string,fetch?:typeof fetch}|GitHubApp,
 webhookSecret?:string,
 pingMs?:number,
 log?:(line:Record<string,unknown>)=>void,
 now?:()=>number,
};

// Requests per client address per minute.
const limits:Record<string,number>={'/api':240,'/pair/request':5,'/pair/status':60,'/pair':60,[BUS_PATH]:60,'/github/webhook':3000,'/mcp':1200,other:60};
export const bodyLimit=6*1024*1024;
const siteHeaders={'Cache-Control':'public, max-age=300','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
 'Content-Security-Policy':"default-src 'none'; font-src data:; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"};

function rateLimiter(now:()=>number){
 const windows=new Map<string,{start:number,count:number}>();
 return (key:string,limit:number):number=>{
  const t=now();
  if(windows.size>100000)for(const [k,w] of windows)if(t-w.start>=60000)windows.delete(k);
  let w=windows.get(key);
  if(!w||t-w.start>=60000){w={start:t,count:0};windows.set(key,w)}
  // Seconds until the window resets when over the limit, otherwise 0.
  return ++w.count>limit?Math.max(1,Math.ceil((w.start+60000-t)/1000)):0;
 };
}

export function createHub(options:Options){
 const origin=checkOrigin(options.origin);
 migrate(options.db);
 const now=options.now??Date.now;
 const log=options.log??(line=>console.log(JSON.stringify(line)));
 const shutdown=new AbortController();
 const app:GitHubApp|null=!options.githubApp?null:'jwt' in options.githubApp?options.githubApp:makeApp({...options.githubApp,signal:shutdown.signal});
 const store=makeStore(options.db,now,log);
 const coord=coordinator(store,origin);
 const rooms=makeRooms(store,(task,request,decision)=>coord.resumed(task,request,decision));
 // No node is connected yet: whatever they held goes back, and housekeeping runs once.
 coord.restart();
 const stopRetention=retention(store,log);
 const bus=makeBus(store,coord,rooms,{pingMs:options.pingMs,log});
 const publish=publisher(store,coord,app,log);
 const github=githubEvents(store,coord,app,options.webhookSecret,log);
 const deliver=(pin:string,assign:TaskAssign)=>{
  if(!bus.send(pin,assign))coord.lost(pin);
 };
 const agentMcp=makeMcp(store,coord,rooms,{origin,deliver});
 const operator=operatorAccess(options.verifier);
 const pair=pairing(options.db);
 const rest=api(options.db);
 const signIn=options.github?githubPairing(options.db,{...options.github,now}):null;
 const limited=rateLimiter(now);
 const plain=(status:number,headers:Record<string,string>={})=>new Response(null,{status,headers:{'cache-control':'no-store',...headers}});

 async function route(req:Request,path:string,address:string,server?:Server<Peer>):Promise<Response|undefined>{
  if(path==='/healthz')return req.method==='GET'?Response.json({ok:true},{headers:{'cache-control':'no-store'}}):plain(405);
  if(path.startsWith('/api/'))return rest(req)!;
  if(path===BUS_PATH){
   if(!server)return plain(426,{upgrade:'websocket'});
   return bus.upgrade(req,server,address);
  }
  if(path==='/mcp')return agentMcp(req,server?()=>server.timeout(req,0):undefined);
  if(path==='/github/webhook')return github.handle(req);
  const site=siteFiles[path];
  if(site){
   if(req.method!=='GET'&&req.method!=='HEAD')return plain(405);
   return new Response(Bun.file(site[0]),{headers:{...siteHeaders,'Content-Type':site[1]}});
  }
  const target=new URL(path+new URL(req.url).search,origin);
  const forwarded=new Request(target.href,{method:req.method,headers:req.headers,body:req.method==='GET'||req.method==='HEAD'?null:req.body,signal:req.signal});
  if(path==='/pair'){
   if(!operator(req))return plain(401,{'www-authenticate':'Basic realm="Kinetic hub", charset="UTF-8"'});
   return pair(forwarded,true);
  }
  if(path==='/pair/request'||path==='/pair/status')return signIn?signIn(forwarded):pair(forwarded,false);
  return plain(404);
 }

 const handle=async(req:Request,address:string|null,server?:Server<Peer>):Promise<Response|undefined>=>{
  const started=now();
  const path=new URL(req.url).pathname;
  let client=address??'unknown';
  if(options.trustProxy){
   // The trusted proxy appends the address it saw; earlier entries are client-supplied.
   const hops=req.headers.get('x-forwarded-for')?.split(',').map(h=>h.trim()).filter(Boolean);
   if(hops?.length)client=hops.at(-1)!;
  }
  let response:Response|undefined;
  const bucket=path.startsWith('/api/')?'/api':path in limits?path:'other';
  const wait=limited(`${client} ${bucket}`,limits[bucket]!);
  if(wait)response=plain(429,{'retry-after':String(wait)});
  else{
   try{response=await route(req,path,client,server)}
   catch(e){
    log({level:'error',path,error:String((e as Error)?.message??e)});
    response=Response.json({error:'unavailable'},{status:503,headers:{'cache-control':'no-store'}});
   }
  }
  log({time:new Date(started).toISOString(),client,method:req.method,path,status:response?.status??101,ms:now()-started});
  return response;
 };
 return Object.assign(handle,{
  websocket:bus.websocket,
  store,coord,rooms,bus,publish,github,app,
  // Once the listener is up: reconcile with GitHub, then publish what was left unpublished.
  async start(){
   try{const r=await github.reconcile();if(r)log({level:'info',job:'reconcile',...r})}
   catch(e){log({level:'error',job:'reconcile',error:String((e as Error)?.message??e).slice(0,500)})}
   await publish.pending();
  },
  async stop(){
   bus.stop();stopRetention();shutdown.abort();
   await publish.idle().catch(()=>{});
  },
 });
}
export type Hub=ReturnType<typeof createHub>;

// Kept so `bun src/hub/server.ts ...` still starts a hub; see kinetic-hub.ts.
if(import.meta.main){
 const {main}=await import('./kinetic-hub');
 process.exitCode=await main(['serve',...Bun.argv.slice(2)]);
}
