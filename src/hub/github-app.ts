import {createPrivateKey,sign,type KeyObject} from 'node:crypto';

// The hub acting as the Kinetic GitHub App. A project's installation
// of the app is its maintainers' consent; the hub reads through that
// installation with a short-lived installation token, never a personal one.
// Tokens stay in memory, are never logged and never appear in error messages.

export const API='https://api.github.com';
export const API_VERSION='2022-11-28';
const TIMEOUT_MS=15000;
const REFRESH_MS=5*60*1000;      // Replace a token this long before it expires.
const JSON_LIMIT=4*1024*1024;
const LOG_READ=64*1024*1024;   // The most of one log read before giving up on its end.

// Same shape as project-source's reader: a path under /repos/, an Accept type
// and a byte limit; resolves to the UTF-8 body.
export type Reader=(path:string,accept:string,maxBytes:number)=>Promise<string>;

export type AppOptions={
 appId:number,
 privateKey:string,              // PEM, as downloaded from the app's settings
 fetch?:typeof fetch,
 now?:()=>number,
 signal?:AbortSignal,            // aborts every request, for shutdown
};

export type GitHubApp={
 appId:number,
 jwt():string,
 installationToken(installationId:number):Promise<string>,
 request(installationId:number):Reader,
 appJson(path:string,maxBytes?:number):Promise<unknown>,
 installationJson(installationId:number,path:string,maxBytes?:number):Promise<unknown>,
 // POSTs JSON as the installation and returns the parsed reply; any status other than 200 or 201 throws.
 installationPost(installationId:number,path:string,body:unknown,maxBytes?:number):Promise<unknown>,
 // Any method as the installation; the status is returned, not thrown. The body is null when it is not JSON.
 // A redirect throws, unless options.redirect is 'report': then a 3xx is returned as it is, with its
 // Location header (null without one), and never followed, so the token goes nowhere else.
 // options.before runs once the token is there (it may have to be fetched) with nothing awaited between it
 // and the request: what it throws is thrown on, and nothing is sent.
 installationCall(installationId:number,method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',path:string,body?:unknown,maxBytes?:number,
  options?:{redirect?:'report',before?:()=>void}):Promise<{status:number,body:unknown,location?:string|null,limited?:boolean,next?:boolean}>,
 // The permissions GitHub said it granted the installation's current token (minted for it if there is none), or null
 // when it did not say: what changed grants are told by (publish.ts, a denied publication), never a probe of a write.
 grants?(installationId:number):Promise<Record<string,string>|null>,
 // Forgets the installation's current token, so the next call asks for a new one: one minted before the App was granted more
 // may not have it (publish.ts, a refused publication tried again).
 renew?(installationId:number):void,
 // A log as the installation (an Actions job's, /repos/R/actions/jobs/ID/logs): GitHub answers with a
 // redirect to a short-lived download URL, which is fetched without the token. The last maxBytes and optionally the first maxBytes
 // are kept (truncated says so). scan sees every byte read, once, and keeps what it needs; partial says the
 // read stopped before the log's end. status is GitHub's own answer: 403 when the App lacks actions: read.
 installationLog?(installationId:number,path:string,maxBytes:number,keepStart?:boolean,scan?:(chunk:Uint8Array)=>void):Promise<{status:number,text:string|null,truncated?:boolean,start?:string,partial?:boolean}>,
};

// The message GitHub answers a write the App's installation is not granted with (403), whatever the permission.
export const deniedMessage='Resource not accessible by integration';
// why: what the answer says of itself, never more of its body. denied: 403 with deniedMessage; limited: a rate limit (429,
// or 403 with a Retry-After, no requests remaining or a rate limit message), which passes.
export class GitHubError extends Error{
 constructor(readonly status:number,readonly path:string,readonly why?:'denied'|'limited'){
  super(`GitHub response ${status} for ${path}${why==='denied'?` (${deniedMessage})`:why==='limited'?' (rate limited)':''}`);
 }
}

// A request GitHub's answer to never arrived (no connection, reset, timed out, cut short): marked (isUnanswered) as it is
// thrown, its message unchanged, so a publication tells it from an answer (publish.ts, failureOf: transient).
const unanswered=(e:unknown)=>Object.assign(e instanceof Error?e:Error(String(e)),{unanswered:true});
export const isUnanswered=(e:unknown)=>!!e&&typeof e==='object'&&(e as {unanswered?:unknown}).unanswered===true;
// What a refused answer says of itself (GitHubError.why) from its status, the rate limit's headers get() saw (limited) and its
// message: a 429, or a 403 with a rate limit's signs or message, is limited; a 403 with deniedMessage, denied.
export function answerWhy(status:number,limited:boolean|undefined,message:string):'denied'|'limited'|undefined{
 if(status===429||(status===403&&(limited===true||/rate limit/i.test(message))))return 'limited';
 return status===403&&message===deniedMessage?'denied':undefined;
}
// GitHub's answer, or its absence, says it could not do it for a while: no answer, a rate limit, a 429 or a 5xx (#198).
export const isTransient=(e:unknown)=>isUnanswered(e)||e instanceof GitHubError&&(e.why==='limited'||e.status===429||e.status>=500);
export const transientAnswer=(status:number,limited:boolean|undefined,message:string)=>status>=500||answerWhy(status,limited,message)==='limited';
// The message of a JSON answer's body, or ''.
export const messageOf=(body:unknown)=>{
 const v=typeof body==='string'?(()=>{try{return JSON.parse(body) as unknown}catch{return null}})():body;
 return v&&typeof v==='object'&&!Array.isArray(v)?String((v as {message?:unknown}).message??''):'';
};

const base64url=(value:string|Buffer)=>Buffer.from(value).toString('base64url');

export function rsaKey(pem:string):KeyObject{
 let key:KeyObject;
 try{key=createPrivateKey(pem)}catch{throw Error('GitHub App private key must be a PEM RSA private key')}
 if(key.asymmetricKeyType!=='rsa')throw Error('GitHub App private key must be a PEM RSA private key');
 return key;
}

// RS256 JWT that authenticates as the app itself. iat is backdated 60 s for
// clock drift; exp is 10 minutes after iat, the most GitHub accepts.
export function appJwt(appId:number,key:KeyObject|string,now=Date.now()):string{
 if(!Number.isSafeInteger(appId)||appId<1)throw Error('GitHub App ID must be a positive integer');
 const iat=Math.floor(now/1000)-60;
 const unsigned=base64url(JSON.stringify({alg:'RS256',typ:'JWT'}))+'.'+base64url(JSON.stringify({iat,exp:iat+600,iss:appId}));
 const signature=sign('sha256',Buffer.from(unsigned),typeof key==='string'?rsaKey(key):key);
 return unsigned+'.'+base64url(signature);
}

// An absolute API path with no dot segments, encoded characters or fragments,
// so a path built from GitHub-supplied names cannot leave the intended resource.
function validPath(path:string){
 if(!path.startsWith('/')||/[\s#\\%]/.test(path))return false;
 return path.split('?',1)[0]!.slice(1).split('/').every(s=>s!==''&&s!=='.'&&s!=='..');
}

export function githubApp(options:AppOptions):GitHubApp{
 const {appId}=options;
 const key=rsaKey(options.privateKey);
 appJwt(appId,key);
 const fetcher=options.fetch??fetch,now=options.now??Date.now;
 const tokens=new Map<number,{token:string,refreshAt:number}>();
 const pending=new Map<number,Promise<string>>();
 const granted=new Map<number,Record<string,string>>();

 // redirect 'manual' hands a 3xx back unfollowed (with its Location); 'error', the default, throws on one.
 async function get(path:string,auth:string,accept:string,maxBytes:number,method='GET',json?:unknown,redirect:'error'|'manual'='error'):Promise<{status:number,body:string,location:string|null,limited?:boolean,next?:boolean}>{
  if(!validPath(path))throw Error('Invalid GitHub path');
  const timeout=AbortSignal.timeout(TIMEOUT_MS);
  let r:Response;
  try{
   r=await fetcher(API+path,{method,redirect,...json===undefined?{}:{body:JSON.stringify(json)},
    signal:options.signal?AbortSignal.any([timeout,options.signal]):timeout,
    headers:{Accept:accept,Authorization:auth,'User-Agent':'kinetic-hub','X-GitHub-Api-Version':API_VERSION,...json===undefined?{}:{'Content-Type':'application/json'}}});
  }catch(e){throw unanswered(e)}
  const declared=Number(r.headers.get('content-length'));
  if(Number.isFinite(declared)&&declared>maxBytes){await r.body?.cancel().catch(()=>{});throw Error('Oversize GitHub response')}
  const chunks:Buffer[]=[];let size=0;
  try{
   if(r.body)for await(const part of r.body){
    size+=part.length;
    if(size>maxBytes)throw Error('Oversize GitHub response');
    chunks.push(Buffer.from(part));
   }
  }catch(e){throw size>maxBytes?e:unanswered(e)}
  let body:string;
  try{body=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))}catch{throw Error(`GitHub response not UTF-8 for ${path}`)}
  // A rate limit's own signs (GitHub: a secondary limit says Retry-After, the primary one no requests remaining).
  const limited=(r.status===403||r.status===429)&&(r.headers.get('retry-after')!==null||r.headers.get('x-ratelimit-remaining')==='0');
  // A list with more pages names the next one, however many entries this page has.
  const next=/;\s*rel="?next"?/i.test(r.headers.get('link')??'');
  return {status:r.status,body,location:r.headers.get('location'),...limited?{limited}:{},...next?{next}:{}};
 }
 const parse=(body:string,path:string)=>{try{return JSON.parse(body) as unknown}catch{throw Error(`GitHub response not JSON for ${path}`)}};

 async function mint(id:number):Promise<string>{
  const path=`/app/installations/${id}/access_tokens`;
  const r=await get(path,'Bearer '+appJwt(appId,key,now()),'application/vnd.github+json',64*1024,'POST');
  if(r.status!==201)throw new GitHubError(r.status,path,answerWhy(r.status,r.limited,messageOf(r.body)));
  const body=parse(r.body,path) as {token?:unknown,expires_at?:unknown}|null;
  const expires=typeof body?.expires_at==='string'?Date.parse(body.expires_at):NaN;
  if(typeof body?.token!=='string'||!/^[\x21-\x7e]{1,512}$/.test(body.token)||!Number.isFinite(expires))throw Error(`Invalid installation token response for installation ${id}`);
  // Only names and levels of what it grants are kept, never the token beside them.
  const p=(body as {permissions?:unknown}).permissions,entries=p&&typeof p==='object'&&!Array.isArray(p)?Object.entries(p).filter(([k,v])=>/^[a-z_]{1,64}$/.test(k)&&typeof v==='string'&&/^[a-z]{1,16}$/.test(v)):[];
  if(entries.length)granted.set(id,Object.fromEntries(entries.sort(([a],[b])=>a<b?-1:1)) as Record<string,string>);else granted.delete(id);
  // A token too close to expiry serves this caller only.
  if(expires-REFRESH_MS>now())tokens.set(id,{token:body.token,refreshAt:expires-REFRESH_MS});
  return body.token;
 }

 async function installationToken(id:number):Promise<string>{
  if(!Number.isSafeInteger(id)||id<1)throw Error('Invalid installation ID');
  const cached=tokens.get(id);
  if(cached&&now()<cached.refreshAt)return cached.token;
  tokens.delete(id);
  let p=pending.get(id);
  if(!p){p=mint(id).finally(()=>pending.delete(id));pending.set(id,p)}
  return p;
 }

 // A 401 means the cached token was revoked or the installation changed;
 // forget it so the next call mints a fresh one.
 async function asInstallation(id:number,path:string,accept:string,maxBytes:number){
  const token=await installationToken(id);
  const r=await get(path,'token '+token,accept,maxBytes);
  if(r.status===401&&tokens.get(id)?.token===token)tokens.delete(id);
  if(r.status!==200)throw new GitHubError(r.status,path);
  return r.body;
 }

 return {
  appId,
  jwt:()=>appJwt(appId,key,now()),
  installationToken,
  async grants(id){await installationToken(id);return granted.get(id)??null},
  renew(id){tokens.delete(id)},
  request:id=>(path,accept,maxBytes)=>asInstallation(id,'/repos/'+path,accept,maxBytes),
  async appJson(path,maxBytes=JSON_LIMIT){
   const r=await get(path,'Bearer '+appJwt(appId,key,now()),'application/vnd.github+json',maxBytes);
   if(r.status!==200)throw new GitHubError(r.status,path);
   return parse(r.body,path);
  },
  async installationJson(id,path,maxBytes=JSON_LIMIT){
   return parse(await asInstallation(id,path,'application/vnd.github+json',maxBytes),path);
  },
  async installationPost(id,path,body,maxBytes=JSON_LIMIT){
   const token=await installationToken(id);
   const r=await get(path,'token '+token,'application/vnd.github+json',maxBytes,'POST',body);
   if(r.status===401&&tokens.get(id)?.token===token)tokens.delete(id);
   if(r.status!==200&&r.status!==201)throw new GitHubError(r.status,path);
   return parse(r.body,path);
  },
  async installationLog(id,path,maxBytes,keepStart=false,scan){
   if(!validPath(path))throw Error('Invalid GitHub path');
   const token=await installationToken(id);
   const signal=()=>{const t=AbortSignal.timeout(TIMEOUT_MS*4);return options.signal?AbortSignal.any([t,options.signal]):t};
   const r=await fetcher(API+path,{redirect:'manual',signal:signal(),headers:{Accept:'application/vnd.github+json',Authorization:'token '+token,'User-Agent':'kinetic-hub','X-GitHub-Api-Version':API_VERSION}});
   if(r.status===401&&tokens.get(id)?.token===token)tokens.delete(id);
   let from:Response=r;
   if(r.status>=300&&r.status<400){
    const location=r.headers.get('location');
    await r.body?.cancel().catch(()=>{});
    if(!location||!/^https:\/\//.test(location))return {status:r.status,text:null};
    // The download URL carries its own signature: the installation token goes nowhere else.
    from=await fetcher(location,{redirect:'error',signal:signal(),headers:{'User-Agent':'kinetic-hub'}});
   }
   if(from.status!==200){await from.body?.cancel().catch(()=>{});return {status:from===r?r.status:from.status,text:null}}
   // Keep the tail: a job's log may be far larger than what is worth reading. At most LOG_READ is read at all.
   let parts:Buffer[]=[],held=0,size=0,truncated=false,partial=false;
   let start:string|undefined;
   const trim=()=>{
    const all=Buffer.concat(parts);
    if(keepStart)start??=all.subarray(0,maxBytes).toString('utf8');
    parts=[all.subarray(Math.max(0,all.length-maxBytes))];if(all.length>maxBytes)truncated=true;held=parts[0]!.length};
   if(from.body)for await(const part of from.body){
    size+=part.length;
    scan?.(part);
    parts.push(Buffer.from(part));held+=part.length;
    if(held>2*maxBytes)trim();
    if(size>LOG_READ){truncated=partial=true;await from.body.cancel().catch(()=>{});break}
   }
   trim();
   return {status:200,text:new TextDecoder('utf-8').decode(parts[0]),...keepStart?{start}:{},...truncated?{truncated}:{},...partial?{partial}:{}};
  },
  async installationCall(id,method,path,body,maxBytes=JSON_LIMIT,options){
   const token=await installationToken(id);
   const report=options?.redirect==='report';
   options?.before?.();
   const r=await get(path,'token '+token,'application/vnd.github+json',maxBytes,method,body,report?'manual':'error');
   if(r.status===401&&tokens.get(id)?.token===token)tokens.delete(id);
   let json:unknown=null;
   try{json=r.body?JSON.parse(r.body):null}catch{json=null}
   return report&&r.status>=300&&r.status<400?{status:r.status,body:json,location:r.location}:{status:r.status,body:json,...r.limited?{limited:true}:{},...r.next?{next:true}:{}};
  },
 };
}
