import {le,type Rdb} from './rdb';

// What this node did recently, for the dashboard: attempts started, finished, failed, cancelled
// and handed off, work continued from another agent, room tools used, settings and connection
// changes. Kept in memory per database and mirrored to a small capped table, so a restart still
// shows recent history. Recording never throws: a full disk or
// a locked database must not change what a task does.
export type ActivityKind='started'|'finished'|'failed'|'connection'|'resumed'|'handed-off'|'room'|'cancelled'|'settings'|'update';
export type Activity={at:number,kind:ActivityKind,text:string};
export const KEEP=200;
const KINDS=new Set<string>(['started','finished','failed','connection','resumed','handed-off','room','cancelled','settings','update']);
const memory=new WeakMap<Rdb,Activity[]>();
const listeners=new Set<(a:Activity)=>void>();

function load(db:Rdb):Activity[]{
 let list=memory.get(db);
 if(list)return list;
 list=[];
 try{
  const rows=db.find<Activity>('activity',{},{order:[['seq','desc']],limit:KEEP,cols:['at','kind','text']});
  list=rows.reverse().filter(r=>KINDS.has(r.kind)&&typeof r.text==='string'&&Number.isFinite(r.at));
 }catch{} // an unreadable database: no history
 memory.set(db,list);
 return list;
}

/** Whether `db` is inside a transaction (Rdb keeps its depth private). */
const inTransaction=(db:Rdb)=>db.inTransaction;

export function record(db:Rdb,kind:ActivityKind,text:string,now=Date.now()){
 const list=load(db),event={at:now,kind,text:text.slice(0,200)};
 list.push(event);
 for(const f of listeners)try{f(event)}catch{}
 if(list.length>KEEP)list.splice(0,list.length-KEEP);
 try{
  // Not inside another transaction: undoing it must not take the record along, nor recording fail it.
  if(inTransaction(db))return;
  db.tx(()=>{
   const {id}=db.insert('activity',{at:event.at,kind:event.kind,text:event.text});
   db.delete('activity',{seq:le(id-KEEP)});
  });
 }catch{}
}

/** The last `n` events, oldest first. */
export function recent(db:Rdb,n=KEEP):Activity[]{
 const list=load(db);
 return n>0?list.slice(-n):[];
}

/** Calls `f` for every event recorded in this process (kinetic run logs them). Returns an unsubscribe. */
export function listen(f:(a:Activity)=>void){listeners.add(f);return ()=>{listeners.delete(f)}}
/** Rereads history from the table, for a view that watches a node running in another process. */
