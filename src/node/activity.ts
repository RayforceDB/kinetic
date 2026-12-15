import type {Database} from 'bun:sqlite';

// What this node did recently, for the dashboard: tasks started, finished, failed and declined,
// work resumed from another attempt's checkpoint, steps saved, work handed off, results
// delivered, and connection changes. Kept in memory per database and mirrored to a small
// capped table, so a restart still shows recent history. Recording never throws: a full disk or
// a locked database must not change what a task does.
export type ActivityKind='started'|'finished'|'failed'|'declined'|'delivered'|'connection'|'resumed'|'checkpoint'|'handed-off'|'room'|'cancelled'|'settings';
export type Activity={at:number,kind:ActivityKind,text:string};
export const KEEP=200;
const KINDS=new Set<string>(['started','finished','failed','declined','delivered','connection','resumed','checkpoint','handed-off','room','cancelled','settings']);
const TABLE="CREATE TABLE IF NOT EXISTS activity(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL)";
const memory=new WeakMap<Database,Activity[]>();
const listeners=new Set<(a:Activity)=>void>();

function load(db:Database):Activity[]{
 let list=memory.get(db);
 if(list)return list;
 list=[];
 try{
  const rows=db.query('SELECT at,kind,text FROM activity ORDER BY seq DESC LIMIT ?').all(KEEP) as Activity[];
  list=rows.reverse().filter(r=>KINDS.has(r.kind)&&typeof r.text==='string'&&Number.isFinite(r.at));
 }catch{} // no table yet: no history
 memory.set(db,list);
 return list;
}

export function record(db:Database,kind:ActivityKind,text:string,now=Date.now()){
 const list=load(db),event={at:now,kind,text:text.slice(0,200)};
 list.push(event);
 for(const f of listeners)try{f(event)}catch{}
 if(list.length>KEEP)list.splice(0,list.length-KEEP);
 try{
  if(db.inTransaction)return;
  db.run(TABLE);
  const {lastInsertRowid}=db.run('INSERT INTO activity(at,kind,text) VALUES(?,?,?)',[event.at,event.kind,event.text]);
  db.run('DELETE FROM activity WHERE seq<=?',[Number(lastInsertRowid)-KEEP]);
 }catch{}
}

/** The last `n` events, oldest first. */
export function recent(db:Database,n=KEEP):Activity[]{
 const list=load(db);
 return n>0?list.slice(-n):[];
}

/** Calls `f` for every event recorded in this process (kinetic run logs them). Returns an unsubscribe. */
export function listen(f:(a:Activity)=>void){listeners.add(f);return ()=>{listeners.delete(f)}}
/** Rereads history from the table, for a view that watches a node running in another process. */
export function reload(db:Database){memory.delete(db)}
