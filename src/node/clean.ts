import {chmodSync,existsSync,lstatSync,readdirSync} from 'node:fs';
import {lstat,readdir,rm} from 'node:fs/promises';
import {join,relative,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import type {Rdb} from './rdb';
import {STUCK_MAX,type CleanReport,type Stuck} from '../shared/cleanup';

// What earlier attempts left on this node, and its removal while nothing runs here (HUB.md, Cleaning the nodes).
// Whose a file is follows from where it is, never from its name: Kinetic's own container has a /tmp of its own, where
// nothing but this node and what it ran ever wrote. Outside that container, or where /tmp is another filesystem (a mount
// of the host's), the node says 'shared' and touches nothing. With the owner's KINETIC_ALLOW_CLEANUP=0 it does neither.
// Nothing goes while a run is alive or a result has not reached the hub: what continues work is in the outbox and on the
// hub, never in these places. Removal runs on by itself; the hub asks again for how far it is, so nothing is retried blindly.
const LOOK_MS=3000;
type Options={db:Rdb,state:string,work:string,running:()=>number,unsent:()=>number,changed:()=>void,keep?:string[],
 tmp?:string,root?:string,isolated?:()=>boolean,force?:(path:string)=>Promise<void>};
// The image says it is Kinetic's (Dockerfile); the engine's marker, that this is a container.
const ownContainer=()=>process.platform==='linux'&&process.env.KINETIC_ISOLATED==='1'&&!process.env.KINETIC_NATIVE&&(existsSync('/.dockerenv')||existsSync('/run/.containerenv'));

// An agent may leave root's files there (it has sudo in the container, and so has the node).
const asRoot=async(path:string)=>{
 const p=Bun.spawn(['sudo','-n','rm','-rf','--one-file-system','--',path],{stdin:'ignore',stdout:'ignore',stderr:'ignore'});
 await p.exited;
};
const codeOf=(e:unknown)=>String((e as {code?:unknown})?.code??'error');

export function cleaner(o:Options){
 const tmp=resolve(o.tmp??tmpdir()),isolated=o.isolated??ownContainer;
 let cleaning:Promise<void>|null=null,failed=0,stuck:Stuck[]=[];
 const force=o.force??asRoot;
 const fail=(name:string,why:string)=>{failed++;if(stuck.length<STUCK_MAX)stuck.push({name:name.slice(0,100),why})};
 const dirAt=(p:string)=>{try{const s=lstatSync(p);return s.isDirectory()?s:null}catch{return null}};
 const own=()=>{const t=dirAt(tmp),r=dirAt(o.root??'/');return isolated()&&!!t&&!!r&&t.dev===r.dev};
 // Where attempts leave things: the container's temp, the workspaces, and the managed temp under the node's state.
 function places():{dir:string,dev:number,managed?:true}[]{
  const out:{dir:string,dev:number,managed?:true}[]=[];
  for(const [dir,managed] of [[tmp,false],[resolve(o.work),false],[join(resolve(o.state),'task-temp-v1'),true]] as const){
   const s=dirAt(dir);
   if(!s||!managed&&s.dev!==dirAt(tmp)?.dev)continue;
   if(dir!==tmp&&!relative(tmp,dir).startsWith('..'))continue; // inside the first
   out.push({dir,dev:s.dev,...managed?{managed}:{}});
  }
  return out;
 }
 // The node's own socket, and the links Bun makes there for programs that call node.
 const mine=(dir:string,name:string)=>(o.keep??[]).some(k=>resolve(k)===join(dir,name))||dir===tmp&&/^bun-node-/.test(name);
 const items=(unread:Stuck[]=[])=>places().flatMap(p=>{let names:string[]=[];try{names=readdirSync(p.dir)}catch(e){unread.push({name:p.dir,why:codeOf(e)})}
  return names.filter(n=>!mine(p.dir,n)).map(name=>({...p,name,path:join(p.dir,name)}))});
 // The size of a tree, as far as time allows; mounted: something in it is another filesystem, so it is left alone.
 async function size(path:string,dev:number,until:number):Promise<{bytes:number,cut:boolean,mounted:boolean}>{
  const total={bytes:0,cut:false,mounted:false},left=[path];
  while(left.length){
   if(performance.now()>until){total.cut=true;break}
   const at=left.pop()!,s=await lstat(at).catch(()=>null);
   if(!s)continue;
   if(s.dev!==dev){total.mounted=true;continue}
   total.bytes+=s.blocks*512;
   if(s.isDirectory())for(const n of await readdir(at).catch(()=>[] as string[]))left.push(join(at,n));
  }
  return total;
 }
 function writable(path:string){
  const s=dirAt(path);if(!s)return;
  try{chmodSync(path,s.mode|0o700)}catch{return}
  for(const n of readdirSync(path))writable(join(path,n));
 }
 async function remove(){
  const unread:Stuck[]=[],found=items(unread);
  for(const u of unread)fail(u.name,u.why);
  for(const i of found){
   try{
    if((await size(i.path,i.dev,Infinity)).mounted){fail(i.name,'mount');continue}
    await rm(i.path,{recursive:true,force:true}).catch(()=>{writable(i.path);return rm(i.path,{recursive:true,force:true})})
     .catch(async e=>{await force(i.path).catch(()=>{});if(await lstat(i.path).catch(()=>null))throw e});
    if(i.managed)o.db.delete('completed_scratch',{id:i.name});
   }catch(e){fail(i.name,codeOf(e))}
  }
 }
 async function look():Promise<CleanReport>{
  const at={entries:0,bytes:0,truncated:false,failed,running:o.running(),unsent:o.unsent(),...stuck.length?{stuck}:{}};
  if(process.env.KINETIC_ALLOW_CLEANUP==='0')return {state:'disabled',...at};
  if(!own())return {state:'shared',...at};
  const until=performance.now()+LOOK_MS,found=items();
  at.entries=found.length;
  for(const i of found){const s=await size(i.path,i.dev,until);at.bytes+=s.bytes;at.truncated||=s.cut}
  return {state:cleaning?'cleaning':at.running?'busy':at.unsent?'unsent':at.entries?'leftovers':'clean',...at};
 }
 return {
  active:()=>cleaning!==null,
  look,
  /** Starts the removal when nothing runs and everything reached the hub; else only says how it is. */
  async clean():Promise<CleanReport>{
   const before=await look();
   if(before.state!=='leftovers'||cleaning||o.running()||o.unsent())return before.state==='leftovers'?look():before;
   failed=0;stuck=[];
   cleaning=remove().finally(()=>{cleaning=null;o.changed()});
   o.changed();
   return {...before,state:'cleaning',failed:0,stuck:undefined};
  },
 };
}
