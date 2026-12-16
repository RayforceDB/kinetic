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
