import {dlopen,read,type Pointer} from 'bun:ffi';
import {closeSync,readFileSync,readdirSync} from 'node:fs';
import {constants} from 'node:os';

// The process group of one command, and its bounded end (#355). Bun starts a detached command as the leader of its
// own session and group, whose number is its pid. That number belongs to the group only while it has members, the
// leader until it is reaped included: later it may name a stranger's. So nothing is sent by number once the leader
// was reaped. What stays the group's own is a pidfd of its leader, opened before that:
//  group    Linux 6.9 and later: the kernel signals the leader's group through it, whether the leader still lives or not.
//  members  before (pidfds, but no group signal): once the leader was reaped, each process of the group and session
//           whose environment has the attempt's own value (mark) is signalled through a pidfd of its own. One without
//           it is not proven to be the attempt's, and is left alone.
//  number   macOS, which has no pidfds: a number names no new process while a group has it, so the group is signalled
//           by it until it is once seen gone. What is left, a number taken again in that instant, cannot be a
//           stranger's: the node's sandbox lets it signal only what runs in it (packaging/node/kinetic).
//  none     no pidfds (another system, an older kernel): nothing is sent once the leader was reaped.
// Only ESRCH says that a group is gone. EPERM (a member of another user) does not, nor does a zombie nobody reaped.
export const GROUP=4; // PIDFD_SIGNAL_PROCESS_GROUP
const TERM_MS=2000,KILL_MS=1000,STOP_MS=5000,POLL_MS=25;
/** The two system calls: open, a pidfd or -1; send, 0 or the error's name. */
export type Kernel={open:(pid:number)=>number,send:(fd:number,sig:number,flags:number)=>0|string};
const NAMES=new Map(Object.entries(constants.errno).map(([name,n])=>[n,name]));
let calls:Kernel|null|undefined;
export function linux():Kernel|null{
 if(calls!==undefined)return calls;
 calls=null;
 // The numbers are the same on both.
 if(process.platform==='linux'&&['x64','arm64'].includes(process.arch))try{
  const {syscall,__errno_location}=dlopen('libc.so.6',{syscall:{args:['i64','i64','i64','ptr','i64'],returns:'i32'},__errno_location:{args:[],returns:'ptr'}}).symbols;
  calls={open:pid=>syscall(434,pid,0,null,0),
   send:(fd,sig,flags)=>{
    if(syscall(424,fd,sig,null,flags)===0)return 0;
    const n=read.i32(__errno_location() as Pointer,0);return NAMES.get(n)??`errno ${n}`;
   }};
 }catch{/* no such libc */}
 return calls;
}
type Leader=Pick<Bun.Subprocess,'pid'|'exitCode'|'signalCode'>;
export type ProcessGroup=ReturnType<typeof processGroup>;
/** The group of a command just spawned with detached: call it in the same tick, before Bun can reap the command.
 * mark: NAME=value, in the environment of this attempt's processes and no other's. */
export function processGroup(proc:Leader,mark:string,kernel:Kernel|null=linux(),byNumber=process.platform==='darwin'){
 const id=proc.pid,fd=kernel?kernel.open(id):-1;
 const how=!kernel||fd<0?byNumber?'number':'none':kernel.send(fd,0,GROUP)===0?'group':kernel.send(fd,0,0)===0?'members':'none';
 let ended=false,closed=false,killer:ReturnType<typeof setTimeout>|undefined;
 // The leader was not reaped yet, so the number is its group's.
 const held=()=>proc.exitCode===null&&proc.signalCode===null&&(how!=='members'||kernel!.send(fd,0,0)===0);
 /** Whether no process is left in the group; once true it stays so, and nothing is sent any more. */
 function gone():boolean{
  if(ended||closed)return ended;
  if(how==='group')ended=kernel!.send(fd,0,GROUP)==='ESRCH';
  // By number, but signal 0 sends nothing, and a number taken again only reads as not gone.
  else try{process.kill(-id,0)}catch(e){ended=(e as NodeJS.ErrnoException).code==='ESRCH'}
  return ended;
 }
 const inGroup=(pid:number)=>{
  try{const s=readFileSync(`/proc/${pid}/stat`,'latin1'),f=s.slice(s.lastIndexOf(')')+2).split(' ');return Number(f[2])===id&&Number(f[3])===id}catch{return false}
 };
 const marked=(pid:number)=>{
  try{return Buffer.concat([Buffer.from([0]),readFileSync(`/proc/${pid}/environ`)]).includes(`\0${mark}\0`)}catch{return false}
 };
 function members(sig:number){
  let pids:string[]=[];try{pids=readdirSync('/proc')}catch{}
  for(const name of pids){
   const pid=Number(name);if(!Number.isInteger(pid)||!inGroup(pid))continue;
   const one=kernel!.open(pid);if(one<0)continue;
   // Read again once the pidfd holds the process: when it was not reaped by then, what was read is its own.
   try{if(inGroup(pid)&&marked(pid)&&kernel!.send(one,0,0)===0)kernel!.send(one,sig,0)}finally{closeSync(one)}
  }
 }
 function signal(sig:'SIGTERM'|'SIGKILL'){
  if(closed||gone())return;
  if(how==='group')kernel!.send(fd,constants.signals[sig],GROUP);
  else if(held()||how==='number')try{process.kill(-id,sig)}catch{}
  else if(how==='members')members(constants.signals[sig]);
 }
 return {
  signal,gone,
  /** Asks a command that still runs to end: SIGTERM, then SIGKILL after 5 s unless the group was settled or closed. */
  stop(){signal('SIGTERM');clearTimeout(killer);killer=setTimeout(()=>signal('SIGKILL'),STOP_MS)},
  /** Ends what is left of the group: SIGTERM, 2 s later SIGKILL, 1 s for that. Resolves as soon as the group is gone; false: not proven. */
  async settle():Promise<boolean>{
   clearTimeout(killer);
   for(const [sig,ms] of [['SIGTERM',TERM_MS],['SIGKILL',KILL_MS]] as const){
    signal(sig);
    // Nothing can be sent, so nothing is worth waiting for.
    if(how==='none'&&!held())return gone();
    for(const end=performance.now()+ms;!gone()&&performance.now()<end;)await Bun.sleep(POLL_MS);
    if(gone())return true;
   }
   return false;
  },
  close(){clearTimeout(killer);if(closed)return;closed=true;if(fd>=0)closeSync(fd)},
 };
}
