import {closeSync,ftruncateSync,openSync,writeSync} from 'node:fs';
import {dlopen} from 'bun:ffi';

// An exclusive lock on a file, held while the process lives: flock(2), which the kernel releases
// however the process ends (SIGKILL included) and which holds across containers that share the
// file, whatever their process ids. A second holder, in this process or another, is refused.

const LOCK_EX=2,LOCK_NB=4,LOCK_UN=8;
let libc:{flock:(fd:number,op:number)=>number}|null|undefined;
function flockFn(){
 if(libc!==undefined)return libc;
 libc=null;
 for(const name of process.platform==='darwin'?['/usr/lib/libSystem.B.dylib']:['libc.so.6','libc.so']){
  try{const lib=dlopen(name,{flock:{args:['i32','i32'],returns:'i32'}});libc={flock:(fd,op)=>lib.symbols.flock(fd,op)};break}catch{/* the next name */}
 }
 return libc;
}

export class Locked extends Error{constructor(path:string){super(`${path} is locked by another process`);this.name='Locked'}}

/** Takes the lock on `path` (created if missing, mode 600), or throws Locked. The file says the holder's pid, for people. */
export function lockFile(path:string):{release():void}{
 const fd=openSync(path,'a+',0o600);
 const f=flockFn();
 if(!f){closeSync(fd);throw new Error('flock is not available on this system')}
 if(f.flock(fd,LOCK_EX|LOCK_NB)!==0){closeSync(fd);throw new Locked(path)}
 try{ftruncateSync(fd,0);writeSync(fd,`${process.pid}\n`)}catch{/* the pid is only a hint */}
 let held=true;
 return {release(){if(!held)return;held=false;try{f.flock(fd,LOCK_UN)}finally{closeSync(fd)}}};
}
