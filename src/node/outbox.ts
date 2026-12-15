import type {Database} from 'bun:sqlite';

// Everything a node reports about an attempt goes here first, in the state directory's database,
// and leaves only when the hub has answered it. After a reconnect the bus client sends whatever is
// still here, in order. Journal and checkpoint messages carry a per-attempt `n`, and done, yield
// and fail end an attempt, so a message the hub already had is harmless when it comes again.
// room.delivered: a room message the hub pushed is in the agent's inbox, or the agent read it.
export type Method='task.journal'|'task.usage'|'task.checkpoint'|'task.done'|'task.yield'|'task.fail'|'room.delivered';
export type Item={id:number,method:Method,params:Record<string,unknown>};
const TABLE='CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,method TEXT NOT NULL,task TEXT NOT NULL,attempt INTEGER NOT NULL,params TEXT NOT NULL,at INTEGER NOT NULL)';

export function outbox(db:Database){
 db.run(TABLE);
 const listeners=new Set<(i:Item)=>void>();
 return {
  /** Stores a message and hands it to the listeners (the bus client sends it if it is connected). */
  put(method:Method,params:{task:string,attempt:number}&Record<string,unknown>):Item{
   const {lastInsertRowid}=db.run('INSERT INTO outbox(method,task,attempt,params,at) VALUES(?,?,?,?,?)',[method,params.task,params.attempt,JSON.stringify(params),Date.now()]);
   const item={id:Number(lastInsertRowid),method,params};
   for(const f of listeners)try{f(item)}catch{}
   return item;
  },
  /** Every message the hub has not acknowledged, oldest first. */
  pending():Item[]{
   return (db.query('SELECT id,method,params FROM outbox ORDER BY id').all() as {id:number,method:Method,params:string}[]).map(r=>({id:r.id,method:r.method,params:JSON.parse(r.params)}));
  },
  ack(id:number){db.run('DELETE FROM outbox WHERE id=?',[id])},
  size:()=>(db.query('SELECT COUNT(*) n FROM outbox').get() as {n:number}).n,
  listen(f:(i:Item)=>void){listeners.add(f);return ()=>{listeners.delete(f)}},
 };
}
export type Outbox=ReturnType<typeof outbox>;
