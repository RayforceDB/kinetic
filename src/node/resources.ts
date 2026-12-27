import {dlopen} from 'bun:ffi';
import type {Rdb} from './rdb';
import {closeSync,constants,fstatSync,openSync} from 'node:fs';
import {readFile,statfs} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {freemem,loadavg,tmpdir,totalmem} from 'node:os';
import {managedTempLimit,type Resources} from '../shared/resources';
import {cgroupMemory} from './cgroup';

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
async function memory(proc:string):Promise<Resources['memory']>{
 if(process.platform==='linux'){
  const info=await readFile(`${proc}/meminfo`,'utf8').catch(()=>'');
  const available=/^MemAvailable:\s+(\d+) kB/m.exec(info),total=/^MemTotal:\s+(\d+) kB/m.exec(info);
  if(available&&total)return {scope:'proc_meminfo',available_bytes:Number(available[1])*1024,total_bytes:Number(total[1])*1024};
 }
 return {scope:'os_free',available_bytes:freemem(),total_bytes:totalmem()};
}

type Local={state:string,db:Rdb};
// Bun opendir can materialize the whole directory. Like scratch, use fixed
// Linux dirent64 batches instead; charge even files, links and unknown names.
function libc(){return dlopen('libc.so.6',{getdents64:{args:['i32','ptr','usize'],returns:'i64'}})}
let native:ReturnType<typeof libc>|undefined;
function counts(fd:number,db:Rdb):NonNullable<Resources['managed_temp']>{
 const api=native??=libc(),buf=Buffer.alloc(4096);
 const recorded=(id:string)=>db.exists('completed_scratch',{id});
 let entries=0,directories=0,unrecorded=0;
 for(;;){
  const size=Number(api.symbols.getdents64(fd,buf,buf.length));
  if(size<0||size>buf.length)throw Error('directory read');
  if(!size)return {directories,unrecorded,truncated:false};
  for(let pos=0;pos<size;){
   const len=buf.readUInt16LE(pos+16),type=buf[pos+18];
   if(len<21||pos+len>size)throw Error('directory entry');
   const field=buf.subarray(pos+19,pos+len),end=field.indexOf(0);
   if(end<=0)throw Error('directory name');
   const name=field.toString('utf8',0,end);
   pos+=len;
   if(name==='.'||name==='..')continue;
   if(++entries>managedTempLimit)return {directories,unrecorded,truncated:true};
   if(type===0)throw Error('unknown directory entry type');
   if(type!==4)continue; // DT_DIR only; never open a child
   directories++;
   if(!recorded(name))unrecorded++;
  }
 }
}
function managedTemp({state,db}:Local){
 if(process.platform!=='linux'||!['x64','arm64'].includes(process.arch))return;
 const parts=resolve(state).slice(1).split('/');
 if(!parts[0]||parts.length>64)return;
 // Pin each component without following links. Missing or unsafe roots are
 // unavailable, not zero. Never create state on behalf of a resource query.
 const flags=constants.O_DIRECTORY|constants.O_NOFOLLOW;
 let fd:number|undefined;
 try{
  let parent='';
  for(const part of parts){
   const next=openSync(`${parent}/${part}`,flags|0x200000); // O_PATH
   if(fd!==undefined)closeSync(fd);
   fd=next;parent=`/proc/self/fd/${fd}`;
  }
  const base=fstatSync(fd!);
  if(base.uid!==process.getuid!()||(base.mode&0o022))return;
  const root=openSync(`${parent}/task-temp-v1`,flags|constants.O_RDONLY);
  try{
   const s=fstatSync(root);
   if(s.uid!==base.uid||s.dev!==base.dev||(s.mode&0o077))return;
   return counts(root,db);
  }finally{closeSync(root)}
 }catch{return undefined}finally{if(fd!==undefined)closeSync(fd)}
}
// probe: where /proc and the filesystem root are, for tests. The host memory sample stays as it was;
// cgroup memory is separate and absent when unknown. The bus client strips what was not asked for.
export async function resources(work:string,local?:Local,probe={proc:'/proc',root:'/'}):Promise<Resources>{
 const [workspace,tmp,mem,cgroup_memory]=await Promise.all([disk(work,true),disk(tmpdir()),memory(probe.proc),
  process.platform==='linux'?cgroupMemory(probe.proc,probe.root):undefined]);
 const managed_temp=local&&managedTemp(local);
 return {timestamp:Date.now(),disk:{workspace,tmp},memory:mem,cpu:{scope:'system',loadavg:loadavg()},
  ...(managed_temp&&{managed_temp}),...(cgroup_memory&&{cgroup_memory})};
}
