import type {UpdateControl} from './update-control';
import {hostUpdater} from './updater';
import type {Database} from 'bun:sqlite';
import type {Server} from 'bun';
import {pairing} from './device-pair';
import {operatorAccess} from './operator-auth';
import {admits,githubPairing,type Policy} from './github-pair';
import {api} from './api';
import {githubApp as makeApp,type GitHubApp} from './github-app';
import {checkOrigin} from './origin';
import {migrate} from './schema';
import {boardFiles,boardIndex,isBoardRoute} from './board-files';
import {access as makeAccess} from './access';
import {board as makeBoard} from './board';
import {webAuth} from './web-auth';
import {store as makeStore} from './store';
import {coordinator} from './coordinator';
import {rooms as makeRooms} from './rooms';
import {bus as makeBus,type Peer} from './bus-server';
import {githubEvents} from './github-events';
import {publisher} from './publish';
import {mcp as makeMcp} from './mcp';
import {capacity as makeCapacity} from './capacity';
import {rules as makeRules} from './rules';
import {projectItems} from './project-items';
import {prStatus} from './prs';
import {metrics as makeMetrics} from './metrics';
import {retention} from './retention';
import {GITHUB_LATEST,releases as makeReleases} from './releases';
// Imported, not read at run time, so the version travels with the code.
import pkg from '../../package.json';
import {BUS_PATH,type TaskAssign} from '../shared/bus';
import {createHash} from 'node:crypto';
import {AVATAR_PATH,DEFAULT_LEAD_NAME,lead as makeLead,readAvatar,retiredIn,type Lead} from '../shared/lead';
export {checkOrigin};

// The public hub behind one listener: pairing, the bus, GitHub webhooks, MCP,
// the read-only REST API, signing in with GitHub on the web and the board. Handlers see URLs rebuilt from the
// configured public origin, never from the Host header, so it runs the same
// behind a TLS-terminating proxy as with Bun terminating TLS itself.

export type Options={
 // Hub updates for the board and MCP: a control, or the host updater's directory (updater.ts).
 updates?:UpdateControl|{dir:string},
 db:Database,
 origin:string,           // public https origin, for example https://kinetic.example.org
 verifier:string,         // SHA-256 hex of the operator's random 64-hex password
 trustProxy?:boolean,     // take the client address from the proxy's X-Forwarded-For
 // Pair nodes by GitHub sign-in (device flow); with clientSecret, also sign in to the board on the web.
 github?:{clientId:string,clientSecret?:string,policy?:Policy,fetch?:typeof fetch},
 operators?:Iterable<string>,  // GitHub logins that see and decide everything on the board
 // Act as the Kinetic GitHub App: projects, webhooks and publishing.
 githubApp?:{appId:number,privateKey:string,fetch?:typeof fetch}|GitHubApp,
 webhookSecret?:string,
 pingMs?:number,
 // hub.idle and hub.busy: one check delayMs after a change, a second hub.idle no sooner than quietMs after the last;
 // hub.low no sooner than lowMs after the last.
 idle?:{delayMs?:number,quietMs?:number,lowMs?:number},
 log?:(line:Record<string,unknown>)=>void,
 now?:()=>number,
 // Ask GitHub for the newest Kinetic release, to tell nodes to update (releases.ts). Without it the
 // hub's own version is the latest it announces.
 releases?:{url?:string,fetch?:typeof fetch,refreshMs?:number,settleMs?:number,current?:string},
 // Waits before each retry of a failed publication (publish.ts, retryDelays).
 publish?:{delays?:number[]},
 // How long after a change a pull request's status is computed again for pr.status (prs.ts).
 prStatus?:{delayMs?:number},
 // The agent lead's name (shared/lead.ts; default Morsel): what agents report to and reach as @NAME.
 lead?:string,
 // Its picture on the board: an image the hub serves at /lead-avatar (readAvatar), or a GitHub avatar URL.
 leadAvatar?:{bytes:Uint8Array,type:string}|{url:string},
};

export {readAvatar};

// The hub's lead: its name now, with the names it had before (hub.lead events, the audit of every change).
// A change is written once, at the first start under the new name.
// avatar: the board's URL of its picture; a file's carries a hash of the image, so a new one is loaded at once.
export function hubLead(store:ReturnType<typeof makeStore>,name=DEFAULT_LEAD_NAME,log?:(line:Record<string,unknown>)=>void,avatar?:Options['leadAvatar']):Lead{
 const rows=store.db.query<{name:string,avatar:string|null},[]>("SELECT json_extract(data,'$.name') AS name,json_extract(data,'$.avatar') AS avatar FROM event WHERE type='hub.lead' ORDER BY seq").all();
 const names=rows.map(r=>String(r.name)),last=names.at(-1),lastAvatar=rows.at(-1)?.avatar??null;
 const url=!avatar?null:'url' in avatar?avatar.url:`${AVATAR_PATH}?v=${createHash('sha256').update(avatar.bytes).digest('hex').slice(0,16)}`;
 // Every former name: the hub's own notes and briefs explain them all; a node is sent at most FORMER_MAX (wireLead).
 const l={...makeLead(name,names,Infinity),...url?{avatar:url}:{}};
 if(last!==l.name||lastAvatar!==url){
  // Never the file's path: only the URL the board loads. Public, so a board that resumes
  // across the restart replays it and shows the new name and picture.
  store.write(emit=>{emit('hub.lead','hub',{name:l.name,title:l.title,...url?{avatar:url}:{},...last!==undefined&&last!==l.name?{was:last}:{}},true)});
  if(last!==undefined)log?.({level:'info',lead:l.name,was:last,note:`The agent lead is ${l.name} now; @${last} no longer reaches it`});
 }
 // Roles and live instructions that still name the lead the old way: agents are told what they mean,
 // but whoever wrote them should say @NAME.
 const old=[...store.db.query<{what:string,text:string},[]>(`SELECT 'role '||name||CASE WHEN project<>'' THEN ' ('||project||')' ELSE '' END AS what,prompt AS text FROM role
  UNION ALL SELECT 'instructions of task '||id,instructions FROM task WHERE instructions IS NOT NULL AND state IN ('open','assigned','waiting')
  UNION ALL SELECT 'pending instructions for '||repo||'#'||number||' ('||role||')',instructions FROM pending_instructions`).all()]
  .map(r=>({what:r.what,names:retiredIn([r.text],l)})).filter(r=>r.names.length);
 if(old.length)log?.({level:'warn',lead:l.name,note:`${old.length} role prompt(s) or instructions name the lead by a retired name; agents are told it means ${l.name}, but say @${l.name} there`,
  retired:old.slice(0,50).map(r=>`${r.what}: ${r.names.join(', ')}`)});
 return l;
}

// Requests per client address per minute.
const limits:Record<string,number>={[AVATAR_PATH]:600,'/api':240,'/pair/request':5,'/pair/status':60,'/pair':60,[BUS_PATH]:60,'/github/webhook':3000,'/mcp':1200,
 '/auth/github':20,'/auth/github/callback':20,'/auth/session':240,'/auth/logout':20,board:600,other:60};
export const bodyLimit=6*1024*1024;
// The board's policy: its own script, style and images, GitHub avatars, and the bus on this origin.
export const boardCsp=(origin:string)=>`default-src 'none'; font-src data:; script-src 'self'; style-src 'self'; connect-src 'self' ${origin.replace(/^https:/,'wss:')}; img-src 'self' data: https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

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
 const lead=hubLead(store,options.lead,log,options.leadAvatar);
 const avatar=options.leadAvatar&&'bytes' in options.leadAvatar?options.leadAvatar:null;
 const coord=coordinator(store,origin,lead);
 const operators=new Set([...options.operators??[]].map(o=>o.toLowerCase()));
 const acl=makeAccess(options.db,app,operators,{now,log});
 const rooms=makeRooms(store,(task,request,decision)=>coord.resumed(task,request,decision),acl,lead);
 // No node is connected yet: whatever they held goes back, and housekeeping runs once.
 coord.restart();
 const stopRetention=retention(store,log);
 const web=webAuth(options.db,{origin,clientId:options.github?.clientId,clientSecret:options.github?.clientSecret,fetch:options.github?.fetch,now,log,
  admit:user=>admits(user,{minAgeDays:options.github?.policy?.minAgeDays},now()),operator:login=>operators.has(login.toLowerCase()),
  onLogout:id=>bus.dropSession(id)});
 const pipeline=makeRules(store,coord,app,log);
 const release=makeReleases({current:options.releases?.current??pkg.version,url:options.releases?(options.releases.url??GITHUB_LATEST):null,
  fetch:options.releases?.fetch,refreshMs:options.releases?.refreshMs,settleMs:options.releases?.settleMs,now,log,onChange:latest=>bus.announce(latest)});
 const capacity=makeCapacity(store,coord,()=>release.latest());
  const items=projectItems(options.db,app,{now,log});
 const boardData=makeBoard(store,rooms,acl,{rules:pipeline,capacity,lead});
 const prs=prStatus(store,coord,app?items:null,pipeline,{delayMs:options.prStatus?.delayMs,log});
 const measure=makeMetrics(options.db,now);
 const updates=options.updates&&'dir' in options.updates
  ?hostUpdater({dir:options.updates.dir,current:pkg.version,latest:()=>release.latest(),now})
  :options.updates;
 const bus=makeBus(store,coord,rooms,{pingMs:options.pingMs,log,access:acl,board:boardData,sessions:web,items,releases:release,prs,updates,metrics:measure});
 const publish=publisher(store,coord,app,log,options.publish);
 const github=githubEvents(store,coord,app,options.webhookSecret,log,(repo,listed)=>{if(listed)items.invalidate(repo);bus.itemsChanged(repo)},pipeline);
 const deliver=(pin:string,assign:TaskAssign)=>{
  if(!bus.send(pin,assign))coord.lost(pin);
 };
 const idleWatch=capacity.watch(options.idle);
 const agentMcp=makeMcp(store,coord,rooms,{origin,deliver,lead,requestNode:bus.requestNode,items,capacity,rules:pipeline,publish,prs,updates,metrics:measure,...bus.views?{nodes:bus.views}:{}});
 const operator=operatorAccess(options.verifier);
 const pair=pairing(options.db);
 const rest=api(options.db);
 const signIn=options.github?githubPairing(options.db,{...options.github,now}):null;
 const limited=rateLimiter(now);
 const plain=(status:number,headers:Record<string,string>={})=>new Response(null,{status,headers:{'cache-control':'no-store',...headers}});
 const boardHeaders={'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':boardCsp(origin)};

 async function route(req:Request,path:string,address:string,server?:Server<Peer>):Promise<Response|undefined>{
  if(path==='/healthz')return req.method==='GET'?Response.json({ok:true},{headers:{'cache-control':'no-store'}}):plain(405);
  // The lead's picture, when the hub owner gave a file: an image only, never run as a page.
  if(path===AVATAR_PATH){
   if(!avatar)return plain(404);
   if(req.method!=='GET'&&req.method!=='HEAD')return plain(405);
   return new Response(req.method==='HEAD'?null:avatar.bytes,{headers:{'content-type':avatar.type,'content-length':String(avatar.bytes.length),'x-content-type-options':'nosniff',
    'content-security-policy':"default-src 'none'; sandbox",'cross-origin-resource-policy':'same-origin','cache-control':'public, max-age=86400'}});
  }
  if(path.startsWith('/api/'))return rest(req)!;
  if(path===BUS_PATH){
   if(!server)return plain(426,{upgrade:'websocket'});
   return bus.upgrade(req,server,address);
  }
  if(path==='/mcp')return agentMcp(req,server?()=>server.timeout(req,0):undefined);
  if(path==='/github/webhook')return github.handle(req);
  if(path.startsWith('/auth/'))return web.handle(req,path);
  const file=boardFiles[path]??(isBoardRoute(path)?[boardIndex,'text/html; charset=utf-8'] as [string,string]:null);
  if(file){
   if(req.method!=='GET'&&req.method!=='HEAD')return plain(405);
   // The page itself is never cached: a new hub version brings a new board at once.
   const cache=file[1].startsWith('text/html')?'no-cache':'public, max-age=300';
   return new Response(Bun.file(file[0]),{headers:{...boardHeaders,'Cache-Control':cache,'Content-Type':file[1]}});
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
  const bucket=path.startsWith('/api/')?'/api':path in limits?path:path in boardFiles||isBoardRoute(path)?'board':'other';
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
  lead,store,coord,rooms,bus,publish,prs,metrics:measure,releases:release,github,app,access:acl,web,board:boardData,items,capacity,idleWatch,rules:pipeline,
  // Once the listener is up: reconcile with GitHub, then publish what was left unpublished.
  async start(){
   void release.check();
   try{const r=await github.reconcile();if(r)log({level:'info',job:'reconcile',...r})}
   catch(e){log({level:'error',job:'reconcile',error:String((e as Error)?.message??e).slice(0,500)})}
   if(!shutdown.signal.aborted)await publish.pending();
  },
  async stop(){
   bus.stop();idleWatch.stop();stopRetention();release.stop();publish.stop();prs.stop();shutdown.abort();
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
