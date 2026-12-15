import type {Database} from 'bun:sqlite';
import {pairing} from './device-pair';
import {deviceChannel} from './device-channel';
import {panelAccess} from './panel-auth';
import {githubPairing,type Policy} from './github-pair';
import {api} from './api';
import {githubApp} from './github-app';
import {githubLoops,type Job,type Scheduler} from './github-loops';
import {checkOrigin} from './origin';
import {migrate} from './schema';
import {graceLeases} from './open-queue';
import {siteFiles} from './site-files';
export {checkOrigin};

// The public hub: pairing and the signed node channel behind one
// listener. Handlers see URLs rebuilt from the configured public origin, never
// from the Host header, so it runs the same behind a TLS-terminating proxy as
// with Bun terminating TLS itself.

export type Options={
 db:Database,
 origin:string,           // public https origin, for example https://kinetic.example.org
 verifier:string,         // SHA-256 hex of the operator's random 64-hex password
 trustProxy?:boolean,     // take the client address from the proxy's X-Forwarded-For
 github?:{clientId:string,policy?:Policy,fetch?:typeof fetch}, // pair by GitHub sign-in
 // Act as the Kinetic GitHub App: register projects and take in labelled PRs.
 githubApp?:{appId:number,privateKey:string,fetch?:typeof fetch,every?:Partial<Record<Job,number>>},
 log?:(line:Record<string,unknown>)=>void,
 now?:()=>number,
};

// Requests per client address per minute.
const limits:Record<string,number>={'/api':240,'/pair/request':5,'/pair/status':60,'/pair':60,'/node/v1':240,other:60};
export const bodyLimit=512*1024;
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

export type Hub=((req:Request,address:string|null)=>Promise<Response>)&{
 scheduler:Scheduler|null,   // the GitHub App's loops, not yet started; null without the app
};

export function createHub(options:Options):Hub{
 const origin=checkOrigin(options.origin);
 migrate(options.db);
 const now=options.now??Date.now;
 // Nodes could not reach a stopped hub: open attempts get a fresh lease.
 graceLeases(options.db,now());
 const operator=panelAccess(options.verifier);
 const pair=pairing(options.db),channel=deviceChannel(options.db);
 const rest=api(options.db);
 const signIn=options.github?githubPairing(options.db,{...options.github,now}):null;
 const limited=rateLimiter(now);
 const log=options.log??(line=>console.log(JSON.stringify(line)));
 let scheduler:Scheduler|null=null;
 if(options.githubApp){
  const {every,...app}=options.githubApp;
  const shutdown=new AbortController();
  scheduler=githubLoops(options.db,githubApp({...app,signal:shutdown.signal}),{log,now,every,onStop:()=>shutdown.abort()});
 }
 const plain=(status:number,headers:Record<string,string>={})=>new Response(null,{status,headers:{'cache-control':'no-store',...headers}});

 async function route(req:Request,path:string):Promise<Response>{
  if(path==='/healthz')return req.method==='GET'?Response.json({ok:true},{headers:{'cache-control':'no-store'}}):plain(405);
  const target=new URL(path+new URL(req.url).search,origin);
  const forwarded=new Request(target.href,{method:req.method,headers:req.headers,body:req.method==='GET'||req.method==='HEAD'?null:req.body,signal:req.signal});
  if(path.startsWith('/api/'))return rest(req)!;
  const site=siteFiles[path];
  if(site){
   if(req.method!=='GET'&&req.method!=='HEAD')return plain(405);
   return new Response(Bun.file(site[0]),{headers:{...siteHeaders,'Content-Type':site[1]}});
  }
  if(path==='/node/v1')return channel(forwarded);
  if(path==='/pair'){
   if(!operator(req))return plain(401,{'www-authenticate':'Basic realm="Kinetic hub", charset="UTF-8"'});
   return pair(forwarded,true);
  }
  if(path==='/pair/request'||path==='/pair/status')return signIn?signIn(forwarded):pair(forwarded,false);
  return plain(404);
 }

 const handle=async(req:Request,address:string|null):Promise<Response>=>{
  const started=now();
  const path=new URL(req.url).pathname;
  let client=address??'unknown';
  if(options.trustProxy){
   // The trusted proxy appends the address it saw; earlier entries are client-supplied.
   const hops=req.headers.get('x-forwarded-for')?.split(',').map(h=>h.trim()).filter(Boolean);
   if(hops?.length)client=hops.at(-1)!;
  }
  let response:Response;
  const bucket=path.startsWith('/api/')?'/api':path in limits?path:'other';
  const wait=limited(`${client} ${bucket}`,limits[bucket]!);
  if(wait)response=plain(429,{'retry-after':String(wait)});
  else{
   try{response=await route(req,path)}
   catch(e){
    log({level:'error',path,error:String((e as Error)?.message??e)});
    response=Response.json({error:'unavailable'},{status:503,headers:{'cache-control':'no-store'}});
   }
  }
  log({time:new Date(started).toISOString(),client,method:req.method,path,status:response.status,ms:now()-started});
  return response;
 };
 return Object.assign(handle,{scheduler});
}

// Kept so `bun src/hub/server.ts ...` still starts a hub; see kinetic-hub.ts.
if(import.meta.main){
 const {main}=await import('./kinetic-hub');
 process.exitCode=await main(['serve',...Bun.argv.slice(2)]);
}
