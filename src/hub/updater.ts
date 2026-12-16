import {mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {UpdateControl,UpdateStatus} from './update-control';
import {isVersion,newer} from '../shared/version';

// The hub's side of the host updater a Docker install sets up (install.sh --hub; HUB.md, Updates).
// The hub cannot replace its own container, so it talks to the updater through a directory both
// can reach (KINETIC_HUB_UPDATER_DIR, data/update on the host):
//   request      the hub writes it to ask for an update now (an operator on the board, the brain's
//                hub_update, or `kinetic-hub update` on the host); a systemd path unit starts the
//                updater, which removes it.
//   status.json  the updater writes what it is doing: {phase,from,to,detail,at,auto}. Phases are
//                idle, queued, checking, pulling, updating, rolled-back and failed.
// The updater installs the newest release of the same major version, pulls its image before the
// hub stops, keeps a database backup, and goes back to the previous release when the new one does
// not become healthy.
type Written={phase?:unknown,from?:unknown,to?:unknown,detail?:unknown,at?:unknown,auto?:unknown};

export function hostUpdater(o:{dir:string,current:string,latest:()=>string|null,now?:()=>number}):UpdateControl{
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
