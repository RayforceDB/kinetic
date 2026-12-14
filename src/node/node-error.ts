// Why a coordinator exchange failed, in categories the dashboard can show.
export type Kind='offline'|'unknown-device'|'clock'|'denied'|'too-large'|'rate-limited'|'unavailable'|'keychain'|'invalid-offer';
export class NodeError extends Error{
 constructor(readonly kind:Kind,message:string=kind,readonly extra:{retryAfter?:number,skew?:number}={}){super(message);this.name='NodeError'}
}
export function describe(e:unknown):string{
 if(!(e instanceof NodeError))return `Error · ${String((e as Error)?.message??e).replace(/\s+/g,' ').slice(0,60)} · retrying`;
 switch(e.kind){
  case 'offline':return 'Offline · retrying';
  case 'unknown-device':return 'Not paired';
  case 'clock':return `Clock differs from coordinator by ${Math.round(Math.abs(e.extra.skew??0)/1000)}s · fix system time`;
  case 'denied':return 'Rejected by coordinator';
  case 'too-large':return 'Rejected by coordinator · request too large';
  case 'rate-limited':return 'Rate limited · retrying';
  case 'unavailable':return 'Coordinator unavailable · retrying';
  case 'keychain':return 'Keychain unavailable';
  case 'invalid-offer':return 'Invalid task from coordinator';
 }
}
// Retry-After in seconds or as an HTTP date, clamped to an hour.
export function retryAfter(value:string|null,now=Date.now()):number|undefined{
 if(value===null)return;
 const s=/^\s*\d+\s*$/.test(value)?Number(value):(Date.parse(value)-now)/1000;
 if(!Number.isFinite(s))return;
 return Math.min(3600,Math.max(0,s));
}
// Full jitter: uniform in [0, min(cap, base·2^failures)], never sooner than Retry-After.
export const BASE=3000,CAP=60000;
export function backoff(failures:number,e?:unknown,random=Math.random){
 if(failures<=0)return BASE;
 const wait=random()*Math.min(CAP,BASE*2**Math.min(failures,20));
 const after=e instanceof NodeError&&e.extra.retryAfter!==undefined?e.extra.retryAfter*1000:0;
 return Math.max(wait,after);
}
const LIMIT=1<<20;
// Reads at most 1 MiB of a response before parsing it as JSON.
export async function boundedJson(r:Response,limit=LIMIT):Promise<any>{
 const declared=Number(r.headers.get('content-length'));
 if(declared>limit){await r.body?.cancel();throw new NodeError('unavailable','Response too large')}
 const chunks:Uint8Array[]=[];let size=0;
 if(r.body)for await(const chunk of r.body){
  size+=chunk.length;
  if(size>limit)throw new NodeError('unavailable','Response too large');
  chunks.push(chunk);
 }
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}
 catch{throw new NodeError('unavailable','Invalid response')}
}
// POST JSON to the coordinator. /node/v1 maps its error contract to NodeError;
// /pair/* keeps failing with Error('pair') on any non-2xx response.
export function poster(host:string,fetcher:typeof fetch=fetch){
 return async(path:string,data:object,cancel?:AbortSignal):Promise<any>=>{
  const timeout=AbortSignal.timeout(10000),signal=cancel?AbortSignal.any([cancel,timeout]):timeout;
  let r:Response;
  try{r=await fetcher(host+path,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal})}
  catch(e){throw new NodeError('offline',String((e as Error)?.message??e))}
  if(r.ok)return boundedJson(r);
  if(!path.startsWith('/node/')){await r.body?.cancel();throw Error('pair')}
  const body=await boundedJson(r).catch(()=>({}));
  const error=body&&typeof body==='object'?body.error:undefined;
  if(r.status===401)throw new NodeError('unknown-device');
  if(r.status===403&&error==='clock'&&Number.isFinite(body.now))throw new NodeError('clock','clock',{skew:body.now-Date.now()});
  if(r.status===403)throw new NodeError('denied');
  if(r.status===413)throw new NodeError('too-large');
  if(r.status===429)throw new NodeError('rate-limited','rate-limited',{retryAfter:retryAfter(r.headers.get('retry-after'))});
  throw new NodeError('unavailable',`HTTP ${r.status}`,{retryAfter:retryAfter(r.headers.get('retry-after'))});
 };
}
