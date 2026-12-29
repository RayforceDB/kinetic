import type {Rdb} from './rdb';

// Everything a node reports about an attempt goes here first, in the state directory's database,
// and leaves only when the hub has answered it. After a reconnect the bus client sends whatever is
// still here, in order. Journal and checkpoint messages carry a per-attempt `n`, and done, yield
// and fail end an attempt, so a message the hub already had is harmless when it comes again.
// room.delivered: a room message the hub pushed is in the agent's inbox, or the agent read it.
export type Method='task.journal'|'task.usage'|'task.checkpoint'|'task.done'|'task.yield'|'task.fail'|'task.checked_out'|'room.delivered';
export type Item={id:number,method:Method,params:Record<string,unknown>};
export function outbox(db:Rdb){
 const listeners=new Set<(i:Item)=>void>();
 return {
  /** Stores a message and hands it to the listeners (the bus client sends it if it is connected). */
  put(method:Method,params:{task:string,attempt:number}&Record<string,unknown>):Item{
   const {id}=db.insert('outbox',{method,task:params.task,attempt:params.attempt,params:JSON.stringify(params),at:Date.now()});
   const item={id,method,params};
   for(const f of listeners)try{f(item)}catch{}
   return item;
  },
  /** Every message the hub has not acknowledged, oldest first. */
  pending():Item[]{
   return db.find<{id:number,method:Method,params:string}>('outbox',{},{order:'id',cols:['id','method','params']}).map(r=>({id:r.id,method:r.method,params:JSON.parse(r.params)}));
  },
  ack(id:number){db.delete('outbox',{id})},
  size:()=>db.count('outbox'),
  listen(f:(i:Item)=>void){listeners.add(f);return ()=>{listeners.delete(f)}},
 };
}
export type Outbox=ReturnType<typeof outbox>;
