export function validPlan(s:unknown):s is string{return typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s)}
export function cleanupArgs(p:unknown):p is {preview?:string}{
 if(!p||typeof p!=='object'||Array.isArray(p))return false;
 const keys=Object.keys(p);
 return keys.length===0||(keys.length===1&&keys[0]==='preview'&&validPlan((p as {preview:unknown}).preview));
}
const count=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
export function cleanupResult(value:unknown,apply:boolean){
 if(!value||typeof value!=='object'||Array.isArray(value))return;
 const {preview,allowed,more,count:n,expires,status,removed,estimatedBytes}=value as Record<string,unknown>;
 if(!count(estimatedBytes))return;
 if(!apply&&validPlan(preview)&&typeof allowed==='boolean'&&count(n)&&count(expires)&&(more===undefined||typeof more==='boolean'))return {preview,allowed,count:n,expires,estimatedBytes,...(more===undefined?{}:{more})};
 if(apply&&typeof status==='string'&&['disabled','stale','applied','partial'].includes(status)&&count(removed))return {status,removed,estimatedBytes};
}

// node.clean {apply?}: what earlier attempts left on a node, and its removal while it is idle (node/clean.ts).
// leftovers: something is there; busy, unsent: not while it works or has results the hub lacks; cleaning: under way;
// shared: its temp is not its own container's; disabled: its owner turned this off. failed: how many could not be removed; stuck: the first of them, by name, with why
// (mount: something in it is another filesystem; else the system's code, such as EACCES).
export const CLEAN_STATES=['clean','leftovers','busy','unsent','cleaning','shared','disabled'] as const;
export type CleanReport={state:typeof CLEAN_STATES[number],entries:number,bytes:number,truncated:boolean,failed:number,running:number,unsent:number,stuck?:Stuck[]};
export type Stuck={name:string,why:string};
export const STUCK_MAX=8;
export const cleanArgs=(p:unknown):p is {apply?:true}=>!!p&&typeof p==='object'&&!Array.isArray(p)&&Object.entries(p).every(([k,v])=>k==='apply'&&v===true);
export function cleanReport(v:unknown):CleanReport|null{
 if(!v||typeof v!=='object')return null;
 const {state,entries,bytes,truncated,failed,running,unsent}=v as Record<string,unknown>;
 const stuck=(Array.isArray((v as {stuck?:unknown}).stuck)?(v as {stuck:unknown[]}).stuck:[]).slice(0,STUCK_MAX).flatMap(x=>{
  const {name,why}=(x??{}) as Record<string,unknown>;
  return typeof name==='string'&&typeof why==='string'?[{name:name.slice(0,100),why:why.slice(0,40)}]:[];
 });
 return CLEAN_STATES.includes(state as CleanReport['state'])&&[entries,bytes,failed,running,unsent].every(count)&&typeof truncated==='boolean'
  ?{state,entries,bytes,truncated,failed,running,unsent,...stuck.length?{stuck}:{}} as CleanReport:null;
}
