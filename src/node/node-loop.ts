import type {Database} from 'bun:sqlite';
import type {runtime} from './live-run';
import type {UI} from './setup-node';
import {poll,handle} from './device-client';
import {backoff,describe,NodeError} from './node-error';
import {cachedStatus} from './providers';
import {record} from './activity';
// The connection category the dashboard colours: a NodeError kind, or one of these.
export type Connection='connecting'|'online'|'error'|import('./node-error').Kind;
type Options={random?:()=>number,sleep?:(ms:number,signal:AbortSignal)=>Promise<void>,beat?:number};
const pause=(ms:number,signal:AbortSignal)=>new Promise<void>(done=>{
 if(signal.aborted)return done();
 const timer=setTimeout(done,ms);signal.addEventListener('abort',()=>{clearTimeout(timer);done()},{once:true});
});
export function connect(db:Database,node:ReturnType<typeof runtime>,ui:UI,{random=Math.random,sleep=pause,beat}:Options={}){
 const controller=new AbortController(),signal=controller.signal;let state='Paired · connecting',kind:Connection='connecting',failures=0,last:unknown;
 const tasks=new Set<Promise<void>>(),live:UI={...ui,status:cachedStatus(ui.status)};
 const paired=()=>!!db.query("select 1 from sqlite_master where name='device'").get()&&!!db.query('select 1 from device where approved=1').get();
 // Connection changes go to the activity log once, not on every poll.
 const set=(next:string,k:Connection)=>{if(next!==state)record(db,'connection',next);state=next;kind=k};
 const ok=()=>{set('Online','online');failures=0;last=undefined};
 function fail(e:unknown){
  if(signal.aborted)return;failures++;last=e;set(describe(e),e instanceof NodeError?e.kind:'error');
  // The coordinator no longer knows this key. Keep it, so pressing B pairs the same key again.
  if(e instanceof NodeError&&e.kind==='unknown-device'){db.run('UPDATE device SET approved=0');failures=0;last=undefined}
 }
 const status=(online:boolean,e?:unknown)=>online?ok():fail(e);
 // Each offer runs in its own task, so polling continues while generations run. Slot admission
 // (admitRole) keeps the number running within the local limit.
 async function once(){
  let offer;
  try{offer=await poll(db,node,live,signal);ok()}catch(e){fail(e);return}
  if(!offer)return;
  const task=handle(db,node,offer,signal,status,beat).then(ok,fail).finally(()=>tasks.delete(task));
  tasks.add(task);
 }
 // Only one poll is in flight at a time. Every 3 s while healthy; after failures, full jitter
 // up to 60 s, never sooner than Retry-After.
 const loop=(async()=>{
  while(!signal.aborted){
   if(paired())await once();
   await sleep(backoff(failures,last,random),signal);
  }
 })();
 const halt=()=>{for(const job of node.control.jobs())if(job.state==='running')node.control.stop(job.id)};
 return {state:()=>state,kind:()=>kind,running:()=>tasks.size,async stop(stopping=()=>{}){
  if(tasks.size)stopping();
  controller.abort();halt();await loop;
  // A task admitted by the last poll is tracked by now; stop it too, then wait for every task.
  halt();await Promise.allSettled([...tasks]);
 }};
}
