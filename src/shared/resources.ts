// A point-in-time node.resources reply. No names, paths, or free-form strings.
type Disk={free_bytes:number,total_bytes:number};
export const managedTempLimit=256;
// Levels above the node's own cgroup that are read at most.
export const cgroupLevels=64;
// Visible cgroup v2 memory controls (#349). null: unknown (missing, unreadable or malformed);
// 'max': the kernel reports no hard limit. nearest: the visible level with the smallest margin,
// max(0, max_bytes - current_bytes), which is not available memory. complete: every level up to
// the real root was read; false means a tighter limit may be hidden.
export type CgroupMemory={
 own:{current_bytes:number|null,max_bytes:number|'max'|null,file_bytes:number|null,oom:number|null,oom_kill:number|null},
 nearest:{levels_up:number,current_bytes:number,max_bytes:number,file_bytes:number|null,margin_bytes:number}|null,
 complete:boolean,
};
export type Resources={
 managed_temp?:{directories:number,unrecorded:number,truncated:boolean},
 cgroup_memory?:CgroupMemory,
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
const uint=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
const known=(n:unknown)=>n===null||uint(n);
const nearest=(v:unknown)=>v===null||fields(v,5)&&typeof v.levels_up==='number'&&Number.isInteger(v.levels_up)
 &&v.levels_up>=0&&v.levels_up<=cgroupLevels&&uint(v.current_bytes)&&uint(v.max_bytes)&&known(v.file_bytes)
 &&v.margin_bytes===Math.max(0,v.max_bytes-v.current_bytes);
const cgroup=(v:unknown)=>fields(v,3)&&typeof v.complete==='boolean'&&nearest(v.nearest)
 &&fields(v.own,5)&&known(v.own.current_bytes)&&(v.own.max_bytes==='max'||known(v.own.max_bytes))
 &&known(v.own.file_bytes)&&known(v.own.oom)&&known(v.own.oom_kill);
// Each optional field is negotiated on its own, so each one present adds exactly one key.
const optional=(v:Record<string,unknown>)=>(!('managed_temp' in v)||managed(v.managed_temp))
 &&(!('cgroup_memory' in v)||cgroup(v.cgroup_memory));
export function isResources(v:unknown):v is Resources{
 return !!v&&typeof v==='object'&&fields(v,4+Number('managed_temp' in v)+Number('cgroup_memory' in v))&&optional(v)
  &&typeof v.timestamp==='number'&&Number.isSafeInteger(v.timestamp)&&v.timestamp>0
  &&fields(v.disk,2)&&disk(v.disk.workspace)&&disk(v.disk.tmp)
  &&fields(v.memory,3)&&(v.memory.scope==='proc_meminfo'||v.memory.scope==='os_free')&&bytes(v.memory.available_bytes,v.memory.total_bytes)
  &&fields(v.cpu,2)&&v.cpu.scope==='system'&&Array.isArray(v.cpu.loadavg)&&v.cpu.loadavg.length===3
  &&v.cpu.loadavg.every(x=>Number.isFinite(x)&&x>=0);
}
