import type {Database} from 'bun:sqlite';
import type {runtime} from './live-run';
import type {UI} from './setup-node';
import {exchange} from './device-client';
export function connect(db:Database,node:ReturnType<typeof runtime>,ui:UI){
 const controller=new AbortController();let state='Paired · connecting',active=false;
 async function tick(){
  if(active||controller.signal.aborted)return;
  if(!db.query("select 1 from sqlite_master where name='device'").get()||!db.query('select 1 from device where approved=1').get())return;
  active=true;
  try{await exchange(db,node,ui,controller.signal,online=>{state=online?'Online':'Offline · retrying'});state='Online'}catch{state='Offline · retrying'}finally{active=false}
 }
 let pending=tick();const timer=setInterval(()=>{if(!active)pending=tick()},3000);
 return {state:()=>state,async stop(){clearInterval(timer);controller.abort();for(const job of node.control.jobs())if(job.state==='running')node.control.stop(job.id);await pending}};
}
