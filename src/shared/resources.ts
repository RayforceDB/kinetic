// A point-in-time node.resources reply. No names, paths, or free-form strings.
type Disk={free_bytes:number,total_bytes:number};
export const managedTempLimit=256;
export type Resources={
 managed_temp?:{directories:number,unrecorded:number,truncated:boolean},
 timestamp:number,
 disk:{workspace:Disk,tmp:Disk},
 memory:{scope:'proc_meminfo'|'os_free',available_bytes:number,total_bytes:number},
 cpu:{scope:'system',loadavg:number[]},
};

// Even authenticated nodes are untrusted. Keep the entire shape closed before passing it to MCP.
const fields=(v:unknown,n:number):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===n;
const bytes=(free:unknown,total:unknown)=>typeof free==='number'&&Number.isSafeInteger(free)&&free>=0
 &&typeof total==='number'&&Number.isSafeInteger(total)&&total>0&&free<=total;
const disk=(v:unknown)=>fields(v,2)&&bytes(v.free_bytes,v.total_bytes);
const count=(n:unknown):n is number=>typeof n==='number'&&Number.isInteger(n)&&n>=0&&n<=managedTempLimit;
const managed=(v:unknown)=>fields(v,3)&&count(v.directories)&&count(v.unrecorded)
 &&v.unrecorded<=v.directories&&typeof v.truncated==='boolean';
export function isResources(v:unknown):v is Resources{
 return ((fields(v,4)&&!('managed_temp' in v))||(fields(v,5)&&managed(v.managed_temp)))
  &&typeof v.timestamp==='number'&&Number.isSafeInteger(v.timestamp)&&v.timestamp>0
  &&fields(v.disk,2)&&disk(v.disk.workspace)&&disk(v.disk.tmp)
  &&fields(v.memory,3)&&(v.memory.scope==='proc_meminfo'||v.memory.scope==='os_free')&&bytes(v.memory.available_bytes,v.memory.total_bytes)
  &&fields(v.cpu,2)&&v.cpu.scope==='system'&&Array.isArray(v.cpu.loadavg)&&v.cpu.loadavg.length===3
  &&v.cpu.loadavg.every(x=>Number.isFinite(x)&&x>=0);
}
