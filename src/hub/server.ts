import {Database} from 'bun:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {pairing} from './device-pair';
import {deviceChannel} from './device-channel';
import {panelAccess} from './panel-auth';
import {githubPairing,type Policy} from './github-pair';
import {api} from './api';
import {githubApp} from './github-app';
import {githubLoops,type Job,type Scheduler} from './github-loops';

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
// The public site, built from web/ into site/: three files and the
// illustrations in site/img.
const siteDir=`${import.meta.dir}/../../site`;
const siteFiles:Record<string,[string,string]>={'/':['index.html','text/html; charset=utf-8'],'/index.html':['index.html','text/html; charset=utf-8'],
 '/app.js':['app.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8']};
try{for(const f of readdirSync(`${siteDir}/img`))if(/^[a-z0-9-]+\.webp$/.test(f))siteFiles[`/img/${f}`]=[`img/${f}`,'image/webp']}catch{}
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

export function checkOrigin(origin:string){
 let url:URL;
 try{url=new URL(origin)}catch{throw Error('origin')}
 if(url.protocol!=='https:'||url.origin!==origin.replace(/\/$/,''))throw Error('origin');
 return url.origin;
}

export type Hub=((req:Request,address:string|null)=>Promise<Response>)&{
 scheduler:Scheduler|null,   // the GitHub App's loops, not yet started; null without the app
};

export function createHub(options:Options):Hub{
 const origin=checkOrigin(options.origin);
 const now=options.now??Date.now;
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
   return new Response(Bun.file(`${siteDir}/${site[0]}`),{headers:{...siteHeaders,'Content-Type':site[1]}});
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

const usage=`Usage: bun src/hub/server.ts --db=PATH --origin=https://HOST [--listen=ADDRESS:PORT]
  [--tls-cert=FILE --tls-key=FILE] [--trust-proxy]
  [--github-client-id=ID [--github-min-age-days=N] [--github-allow=LOGIN,...]]
  [--github-app-id=N --github-app-key=FILE]
Reads the operator verifier (SHA-256 hex of a random 64-hex password) on stdin.`;

if(import.meta.main){
 const args=new Map<string,string>();
 for(const arg of Bun.argv.slice(2)){
  const m=/^--([a-z-]+)(?:=(.*))?$/.exec(arg);
  if(!m||args.has(m[1]!)){console.error(usage);process.exit(2)}
  args.set(m[1]!,m[2]??'true');
 }
 const known=new Set(['db','origin','listen','tls-cert','tls-key','trust-proxy','github-client-id','github-min-age-days','github-allow','github-app-id','github-app-key']);
 if(!args.get('db')||!args.get('origin')||[...args.keys()].some(k=>!known.has(k))||args.has('tls-cert')!==args.has('tls-key')||
    args.has('github-app-id')!==args.has('github-app-key')){console.error(usage);process.exit(2)}
 let githubAppOptions:Options['githubApp'];
 if(args.has('github-app-id')){
  const appId=Number(args.get('github-app-id'));
  if(!/^[1-9]\d{0,15}$/.test(args.get('github-app-id')!)||!Number.isSafeInteger(appId)){console.error('--github-app-id must be the GitHub App\'s numeric App ID.');process.exit(2)}
  let privateKey:string;
  try{privateKey=readFileSync(args.get('github-app-key')!,'utf8')}
  catch(e){console.error(`Cannot read --github-app-key ${args.get('github-app-key')}: ${(e as NodeJS.ErrnoException).code??(e as Error).message}`);process.exit(2)}
  githubAppOptions={appId,privateKey};
 }
 const [hostname,port]=(()=>{const m=/^(.+):(\d+)$/.exec(args.get('listen')??'127.0.0.1:8080');if(!m){console.error(usage);process.exit(2)}return [m[1]!.replace(/^\[|\]$/g,''),Number(m[2])]})();
 const db=new Database(args.get('db')!,{create:true});
 db.run('PRAGMA journal_mode=WAL');db.run('PRAGMA busy_timeout=5000');
 const age=Number(args.get('github-min-age-days')??30);
 if(!args.has('github-client-id')&&(args.has('github-min-age-days')||args.has('github-allow'))||!Number.isInteger(age)||age<0){console.error(usage);process.exit(2)}
 const github=args.has('github-client-id')?{clientId:args.get('github-client-id')!,policy:{minAgeDays:age,
  allow:args.has('github-allow')?new Set(args.get('github-allow')!.split(',').map(l=>l.trim().toLowerCase()).filter(Boolean)):undefined}}:undefined;
 let handle:ReturnType<typeof createHub>;
 try{handle=createHub({db,origin:args.get('origin')!,verifier:(await Bun.stdin.text()).trim(),trustProxy:args.has('trust-proxy'),github,githubApp:githubAppOptions})}
 catch(e){
  db.close();
  const m=(e as Error).message;
  console.error(m.startsWith('GitHub App private key')?`--github-app-key: ${m}.`:m==='GitHub client ID required'?'--github-client-id is not a valid client ID.':m==='origin'?'--origin must be a bare https origin, such as https://kinetic.example.org':'Expected the operator verifier (64 lowercase hex characters) on stdin.');
  process.exit(2);
 }
 const tls=args.has('tls-cert')?{cert:readFileSync(args.get('tls-cert')!,'utf8'),key:readFileSync(args.get('tls-key')!,'utf8')}:undefined;
 const server=Bun.serve({hostname,port,tls,development:false,maxRequestBodySize:bodyLimit,
  fetch:(req,self)=>handle(req,self.requestIP(req)?.address??null),
  error:()=>new Response(null,{status:500})});
 console.error(JSON.stringify({level:'info',listening:server.url.href,origin:args.get('origin')}));
 handle.scheduler?.start();
 const stop=async()=>{await handle.scheduler?.stop();await server.stop();db.close();process.exit(0)};
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
}
