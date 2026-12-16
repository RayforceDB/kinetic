import {appendFileSync,existsSync,readFileSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {socketPath} from './control';

// What the node does before it answers on its control socket (README, Running in the background):
// a new container installs again the Debian packages agents added (a minute or more), and only then
// starts the node. Meanwhile kinetic, kinetic status and the dashboard say it is starting, and what
// it does, instead of "not running". The file sits beside the socket, in the container, so the
// commands docker exec runs there see it and its process.
export type Starting={pid:number,since:number,phase:string,packages?:number};
export const startingPath=(socket=socketPath())=>`${socket}.starting`;

/** Says what the starting node does now (replaces what it said before). */
export function markStarting(s:Omit<Starting,'pid'|'since'>&{since?:number},path=startingPath()){
 const prev=readStarting(path);
 const tmp=`${path}.${process.pid}`;
 writeFileSync(tmp,JSON.stringify({pid:process.pid,since:s.since??prev?.since??Date.now(),phase:s.phase,...s.packages!==undefined?{packages:s.packages}:{}}),{mode:0o600});
 renameSync(tmp,path);
}
export function clearStarting(path=startingPath()){rmSync(path,{force:true})}
/** The starting node's state, or null: none, or the process that wrote it is gone (a stale file). */
export function readStarting(path=startingPath()):Starting|null{
 try{
  const s=JSON.parse(readFileSync(path,'utf8')) as Starting;
  if(!Number.isSafeInteger(s.pid)||s.pid<=0||typeof s.since!=='number'||typeof s.phase!=='string')return null;
  try{process.kill(s.pid,0)}catch(e){if((e as NodeJS.ErrnoException).code==='ESRCH')return null}
  return s;
 }catch{return null}
}
const minutes=(ms:number)=>ms<60_000?`${Math.max(1,Math.round(ms/1000))} s`:`${Math.round(ms/60_000)} min`;
const clock=(t:number)=>{const d=new Date(t),p=(n:number)=>String(n).padStart(2,'0');return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`};
/** One line: "Kinetic is starting: installing 12 packages agents added before (since 12:03:04, 1 min)". */
export function describeStarting(s:Starting,now=Date.now()){
 return `Kinetic is starting: ${s.phase} (since ${clock(s.since)}, ${minutes(now-s.since)})`;
}

// Why the node stopped, kept in ~/.kinetic (which outlives the container and its log): one line a
// stop, the newest last, at most the last 50.
export const exitsFile=(state:string)=>join(state,'exits.log');
export function recordExit(state:string,why:string,now=new Date()){
 const f=exitsFile(state);
 try{
  appendFileSync(f,`${now.toISOString()} ${why.replace(/[\x00-\x1f\x7f]+/g,' ').slice(0,500)}\n`,{mode:0o600});
  if(statSync(f).size>32_000){const lines=readFileSync(f,'utf8').trimEnd().split('\n');writeFileSync(f,lines.slice(-50).join('\n')+'\n',{mode:0o600})}
 }catch{}
}
/** The newest line of exits.log, if any. */
export function lastExit(state:string):string|null{
 const f=exitsFile(state);
 if(!existsSync(f))return null;
 try{return readFileSync(f,'utf8').trimEnd().split('\n').at(-1)||null}catch{return null}
}
