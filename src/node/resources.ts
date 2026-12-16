import {readFile,statfs} from 'node:fs/promises';
import {dirname} from 'node:path';
import {freemem,loadavg,tmpdir,totalmem} from 'node:os';
import type {Resources} from '../shared/resources';

async function diskFs(path:string,workspace:boolean):Promise<import('node:fs').StatsFs>{
 // Before the first assignment the work directory may not exist yet. Use its parent
 // filesystem without creating anything. bavail excludes blocks reserved for root.
 return statfs(path).catch(e=>{
  if(workspace&&e.code==='ENOENT'&&dirname(path)!==path)return diskFs(dirname(path),true);
  throw e;
 });
}
async function disk(path:string,workspace=false){
 const fs=await diskFs(path,workspace);
 return {free_bytes:fs.bavail*fs.bsize,total_bytes:fs.blocks*fs.bsize};
}
async function memory():Promise<Resources['memory']>{
 if(process.platform==='linux'){
  const info=await readFile('/proc/meminfo','utf8').catch(()=>'');
  const available=/^MemAvailable:\s+(\d+) kB/m.exec(info),total=/^MemTotal:\s+(\d+) kB/m.exec(info);
  if(available&&total)return {scope:'proc_meminfo',available_bytes:Number(available[1])*1024,total_bytes:Number(total[1])*1024};
 }
 return {scope:'os_free',available_bytes:freemem(),total_bytes:totalmem()};
}
export async function resources(work:string):Promise<Resources>{
 const [workspace,tmp,mem]=await Promise.all([disk(work,true),disk(tmpdir()),memory()]);
 return {timestamp:Date.now(),disk:{workspace,tmp},memory:mem,cpu:{scope:'system',loadavg:loadavg()}};
}
