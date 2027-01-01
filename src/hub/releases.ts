import {isVersion,newer} from '../shared/version';

// The newest Kinetic release, which the hub tells its nodes (hello's latest, hub.latest) so that an
// older node updates itself (README, Updates). It is the newest release GitHub has published
// (/releases/latest): asked when the hub starts, then every refreshMs (ten minutes), when an operator
// looks at the hub's updates (look), and when a node connects after that long without an answer. A release is out before its container images are built
// and pushed, and a node that pulls too soon would build its image itself: so it waits until the
// registry has the node's image (published, asked every retryMs), or settleMs (3 hours) at most when
// the registry does not say so. The hub's own version counts only once GitHub has published it the same way: a hub
// deployed before its release exists must not send nodes to their updater for a version the
// updater cannot install yet (it installs GitHub's latest, finds nothing newer, and the node drains
// for nothing). Until GitHub answers the hub knows no latest. Without a URL (release check off) the
// hub's own version is the latest. A failure is logged and tried again
// at the next refresh.
export const GITHUB_LATEST='https://api.github.com/repos/RayforceDB/kinetic/releases/latest';
/** Whether the registry has the node's image of a release: anyone may pull it, with a token anyone gets. */
export async function nodeImagePublished(version:string,f:typeof fetch=fetch):Promise<boolean>{
 const image='rayforcedb/kinetic-node',signal=AbortSignal.timeout(10_000);
 const t=await f(`https://ghcr.io/token?scope=repository:${image}:pull&service=ghcr.io`,{signal});
 if(!t.ok)throw Error(`the image registry answered ${t.status}`);
 const {token}=await t.json() as {token?:unknown};
 const r=await f(`https://ghcr.io/v2/${image}/manifests/${version}`,{method:'HEAD',signal,headers:{authorization:`Bearer ${token}`,
  accept:'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json'}});
 if(r.status===404)return false;
 if(!r.ok)throw Error(`the image registry answered ${r.status}`);
 return true;
}
// Without a token GitHub answers 60 requests an hour to an address, and the host updater is on the same one.
const lookMs=2*60_000;
export type ReleaseOptions={
 current:string,
 // null: do not ask GitHub, the hub's own version is the latest.
 url?:string|null,fetch?:typeof fetch,now?:()=>number,
 refreshMs?:number,settleMs?:number,retryMs?:number,
 // Whether a release's images can be pulled; without it a release waits settleMs.
 published?:(version:string)=>Promise<boolean>,
 log?:(line:Record<string,unknown>)=>void,
 onChange?:(latest:string)=>void,
};
export function releases(o:ReleaseOptions){
 const now=o.now??Date.now,refreshMs=o.refreshMs??10*60_000,settleMs=o.settleMs??3*3600_000,retryMs=o.retryMs??2*60_000,log=o.log??(()=>{});
 const doFetch=o.fetch??fetch;
 let latest=!o.url&&isVersion(o.current)?o.current:null,checked=-Infinity,timer:ReturnType<typeof setTimeout>|null=null,inflight:Promise<void>|null=null,stopped=false;
 const schedule=(ms:number)=>{
  if(stopped||!o.url)return;
  if(timer)clearTimeout(timer);
  timer=setTimeout(()=>{timer=null;void check()},Math.max(1000,Math.min(ms,2**31-1)));
  (timer as {unref?:()=>void}).unref?.();
 };
 function check():Promise<void>{
  if(!o.url||stopped)return Promise.resolve();
  if(inflight)return inflight;
  inflight=(async()=>{
   checked=now();
   let next=refreshMs;
   try{
    const r=await doFetch(o.url!,{headers:{accept:'application/vnd.github+json','user-agent':'kinetic-hub'},redirect:'follow',signal:AbortSignal.timeout(10_000)});
    if(!r.ok)throw Error(`GitHub answered ${r.status}`);
    const body=await r.json() as {tag_name?:unknown,published_at?:unknown,draft?:unknown,prerelease?:unknown};
    const tag=typeof body.tag_name==='string'?body.tag_name.replace(/^v/,''):'';
    if(!isVersion(tag)||body.draft===true||body.prerelease===true)throw Error(`no release version in ${JSON.stringify(body.tag_name)}`);
    const published=typeof body.published_at==='string'?Date.parse(body.published_at):NaN;
    const ready=Number.isFinite(published)?published+settleMs:checked;
    if(latest===null||newer(tag,latest)){
     const young=ready>checked,out=young&&!!o.published&&await o.published(tag).catch(e=>{log({level:'warn',job:'releases',error:String((e as Error)?.message??e).slice(0,200)});return false});
     if(stopped)return;
     if(young&&!out){next=Math.min(o.published?retryMs:refreshMs,ready-checked+60_000);log({level:'info',job:'releases',waiting:tag,until:new Date(ready).toISOString()})}
     else{latest=tag;log({level:'info',job:'releases',latest:tag});o.onChange?.(tag)}
    }
   }catch(e){log({level:'warn',job:'releases',error:String((e as Error)?.message??e).slice(0,200)})}
   schedule(next);
  })().finally(()=>{inflight=null});
  return inflight;
 }
 return {
  latest:()=>latest,
  /** Asks now; resolves when answered. */
  check,
  /** Someone looks at the hub's updates: asks now, unless it did within lookMs. */
  look:():Promise<void>=>now()-checked>=lookMs?check():inflight??Promise.resolve(),
  /** A node connected: asks again when the last answer is older than refreshMs. */
  touch(){if(o.url&&now()-checked>=refreshMs)void check()},
  stop(){stopped=true;if(timer)clearTimeout(timer);timer=null},
 };
}
export type Releases=ReturnType<typeof releases>;
