import {codes,request,type Request,type Response,type ResourceOptions} from '../shared/bus';

type Result={ok:true,result:unknown}|{ok:false,reason:'disconnected'|'unsupported'|'busy'|'timeout'|'failed'};
export type RequestNode=(pin:string,method:string,params:unknown,options?:ResourceOptions)=>Promise<Result>;

// Only hub code chooses the method and parameters. Never retry across connections:
// a timed out operation may already have run. The caller validates the result.
export function nodeRequests<S extends object>(connected:Map<string,S>,send:(socket:S,message:Request)=>boolean){
 const pending=new Map<S,{id:string,finish:(r:Result)=>void}>();
 let seq=0;
 const requestNode:RequestNode=async(pin,method,params,options)=>{
  const socket=connected.get(pin);
  if(!socket)return {ok:false,reason:'disconnected'};
  if(pending.has(socket)||pending.size>=64)return {ok:false,reason:'busy'};
  const id=`hub:${++seq}`;
  return new Promise<Result>(resolve=>{
   const finish=(r:Result)=>{clearTimeout(timer);pending.delete(socket);resolve(r)};
   const timer=setTimeout(()=>finish({ok:false,reason:'timeout'}),5000);
   pending.set(socket,{id,finish});
   const message=request(id,method,params);
   if(method==='node.resources'&&options?.managed_temp)message.managed_temp=true;
   if(method==='node.resources'&&options?.cgroup_memory)message.cgroup_memory=true;
   try{if(send(socket,message))return}catch{}
   finish({ok:false,reason:'disconnected'});
  });
 };
 function receive(socket:S,m:Response){
  const call=pending.get(socket);
  if(!call||call.id!==m.id)return;
  if('error' in m)call.finish({ok:false,reason:m.error?.code===codes.method?'unsupported':m.error?.code===codes.busy?'busy':'failed'});
  else call.finish({ok:true,result:m.result});
 }
 function drop(socket:S){pending.get(socket)?.finish({ok:false,reason:'disconnected'})}
 return {requestNode,receive,drop};
}
