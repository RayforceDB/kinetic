import type {runtime} from './live-run';

// A long generation must still report held slots. Never ask for a second grant.
export async function withHeartbeat<T>(node:ReturnType<typeof runtime>,send:(body:object)=>Promise<unknown>,
 signal:AbortSignal,run:()=>Promise<T>,status:(online:boolean,error?:unknown)=>void,ms=10000){
 let pending:Promise<void>|undefined;
 async function beat(){
  const a=node.control.agents().find(a=>a.name==='claude')!;
  try{await send({op:'heartbeat',held:a.held,limit:a.capacity&&node.allows()?a.limit:0});status(true)}
  catch(e){status(false,e)}
 }
 const timer=setInterval(()=>{
  if(!pending&&!signal.aborted)pending=beat().finally(()=>{pending=undefined});
 },ms);
 try{return await run()}finally{clearInterval(timer);await pending}
}
