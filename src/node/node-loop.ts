import type {Database} from 'bun:sqlite';
import type {runtime} from './live-run';
import type {UI} from './setup-node';
import {exchange} from './device-client';
import {backoff,describe,NodeError} from './node-error';
type Options={random?:()=>number,sleep?:(ms:number,signal:AbortSignal)=>Promise<void>};
const pause=(ms:number,signal:AbortSignal)=>new Promise<void>(done=>{
 const timer=setTimeout(done,ms);signal.addEventListener('abort',()=>{clearTimeout(timer);done()},{once:true});
});
export function connect(db:Database,node:ReturnType<typeof runtime>,ui:UI,{random=Math.random,sleep=pause}:Options={}){
 const controller=new AbortController(),signal=controller.signal;let state='Paired · connecting',failures=0,last:unknown;
 const paired=()=>!!db.query("select 1 from sqlite_master where name='device'").get()&&!!db.query('select 1 from device where approved=1').get();
 async function once(){
  try{await exchange(db,node,ui,signal,online=>{state=online?'Online':'Offline · retrying'});state='Online';failures=0;last=undefined}
  catch(e){
   if(signal.aborted)return;failures++;last=e;state=describe(e);
   // The coordinator no longer knows this key. Keep it, so pressing B pairs the same key again.
   if(e instanceof NodeError&&e.kind==='unknown-device'){db.run('UPDATE device SET approved=0');failures=0;last=undefined}
  }
 }
 // Poll every 3 s while healthy. After failures, back off with full jitter up to 60 s, honouring Retry-After.
 const loop=(async()=>{
  while(!signal.aborted){
   if(paired())await once();
   await sleep(backoff(failures,last,random),signal);
  }
 })();
 return {state:()=>state,async stop(){controller.abort();for(const job of node.control.jobs())if(job.state==='running')node.control.stop(job.id);await loop}};
}
