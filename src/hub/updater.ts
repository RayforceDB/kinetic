import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {UpdateControl,UpdateStatus} from './update-control';
import {isVersion,newer} from '../shared/version';

// The hub's side of the host updater a Docker install sets up (install.sh --hub; HUB.md, Updates).
// The hub cannot replace its own container, so it talks to the updater through a directory both
// can reach (KINETIC_HUB_UPDATER_DIR, data/update on the host):
//   request      the hub writes it to ask for an update now (an operator on the board, the lead's
//                hub_update, or `kinetic-hub update` on the host); a systemd path unit starts the
//                updater, which removes it.
//   status.json  the updater writes what it is doing: {phase,from,to,detail,at,auto}. Phases are
//                idle, queued, checking, pulling, updating, rolled-back and failed.
// The updater installs the newest release of the same major version, pulls its image before the
// hub stops, keeps a database backup, and goes back to the previous release when the new one does
// not become healthy.
type Written={phase?:unknown,from?:unknown,to?:unknown,detail?:unknown,at?:unknown,auto?:unknown};

export function hostUpdater(o:{dir:string,current:string,latest:()=>string|null,look?:()=>Promise<void>,now?:()=>number}):UpdateControl{
 const now=o.now??Date.now;
 let requested=0;
 const read=():Written=>{
  try{const v:unknown=JSON.parse(readFileSync(join(o.dir,'status.json'),'utf8'));return v&&typeof v==='object'?v as Written:{}}
  catch{return {}}
 };
 function status():UpdateStatus{
  const w=read(),latest=o.latest();
  const at=typeof w.at==='number'&&Number.isFinite(w.at)?w.at:0;
  let phase=typeof w.phase==='string'&&w.phase?w.phase:'idle';
  let detail=typeof w.detail==='string'?w.detail.slice(0,500):'';
  // A request the updater has not picked up yet.
  if(requested>at&&!['checking','pulling','updating'].includes(phase)){phase='queued';detail='Waiting for the host updater'}
  const target=typeof w.to==='string'&&isVersion(w.to)&&newer(w.to,o.current)?w.to
   :latest&&newer(latest,o.current)?latest:null;
  return {running:o.current,automatic:w.auto===true,phase,target,detail,at:Math.max(at,requested)};
 }
 return {
  status,
  ...o.look?{look:o.look}:{},
  request(){
   requested=now();
   mkdirSync(o.dir,{recursive:true,mode:0o700});
   const tmp=join(o.dir,`.request.${process.pid}`);
   writeFileSync(tmp,`${new Date(requested).toISOString()}\n`,{mode:0o600});
   renameSync(tmp,join(o.dir,'request'));
   return status();
  },
 };
}

// A single-use challenge scopes a drain to this running hub and this preparation.
// The host echoes it with its generation and absolute deadline, and keeps the file
// through backup. Neither replacement nor rollback inherits the old challenge.
export function watchDrain(dir:string,now:()=>number,drain:(until:number|null)=>void,busy:()=>boolean,pump:()=>void){
 const path=join(dir,'drain');
 function publish(name:string,text:string){
  const tmp=join(dir,'.'+name+'.'+process.pid);
  writeFileSync(tmp,text+'\n',{mode:0o600});
  renameSync(tmp,join(dir,name));
 }
 let nonce=crypto.randomUUID();
 try{
  mkdirSync(dir,{recursive:true,mode:0o700});
  publish('drain-ready',nonce);
 }catch{return ()=>{}} // Older or read-only install: the host proceeds without waiting.
 let active:{request:string,until:number,ack:string}|null=null;
 function resume(){
  if(!active)return;
  active=null;
  drain(null);
  pump();
 }
 function poll(){
  try{
   const request=existsSync(path)?readFileSync(path,'utf8').trim():'';
   if(active&&(request!==active.request||now()>=active.until+30000))resume();
   if(!request)return;
   if(!active){
    const [key,generation,end,...extra]=request.split(' '),until=Number(end);
    if(key!==nonce||!generation||extra.length||!Number.isSafeInteger(until)||until<=now()||until>now()+600000)return;
    nonce=crypto.randomUUID();
    publish('drain-ready',nonce);
    active={request,until,ack:''};
    drain(until);
   }
   const ack=busy()?'busy':'idle';
   if(active.ack!==ack){
    publish('drain-ack',request+' '+ack);
    active.ack=ack;
   }
  }catch{resume()}
 }
 const timer=setInterval(poll,500);
 return ()=>clearInterval(timer);
}
