import {Database} from 'bun:sqlite';
import {configure,heldSql,type Engine,roleFailure,type YieldReason} from '../shared/role-slots';
export function controls(db:Database){
 for(const name of ['claude','codex'] as const)configure(db,name,0,true);
 db.run('CREATE TABLE IF NOT EXISTS local_access(provider TEXT PRIMARY KEY,capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 64))');
 const agents=()=>db.query(`SELECT p.provider name,p.slots AS 'limit',a.capacity,${heldSql(db)} held FROM role_policy p LEFT JOIN local_access a USING(provider) ORDER BY name`).all() as {name:Engine,limit:number,capacity:number|null,held:number}[];
 const change=db.transaction((name:Engine,key:string)=>{
  const a=agents().find(x=>x.name===name);if(!a)throw Error('Unknown provider');
  let limit=a.limit;
  if(key==='r'){
   db.run('DELETE FROM local_access WHERE provider=?',[name]);limit=0;
  }else if(key==='a'){
   if(a.capacity!==null)return 'Already authorized';
   db.run('INSERT INTO local_access VALUES(?,1)',[name]);limit=0;
  }else{
   if(!a.capacity)return 'Press A to authorize first';
   if(key==='p')limit=limit?0:a.capacity;
   else if(key==='+'||key==='-'){
    const n=Math.max(1,Math.min(64,a.capacity+(key==='+'?1:-1)));
    db.run('UPDATE local_access SET capacity=? WHERE provider=?',[n,name]);if(limit)limit=n;
   }else throw Error('Unknown key');
  }
  db.run('UPDATE role_policy SET slots=? WHERE provider=?',[limit,name]);
  return key==='r'?'Access revoked · existing tasks drain':limit?`Local limit: ${limit}`:'Paused · P to resume';
 });
 const owned=new Map<string,AbortController>(),yieldable=new Set<string>(),reasons=new Map<string,YieldReason>();
 const jobs=()=> (db.query('SELECT id,digest,provider FROM role_run WHERE output IS NULL ORDER BY rowid').all() as {id:string,digest:string,provider:Engine}[]).filter(r=>!roleFailure(db,r.id,r.digest,r.provider)).map(r=>({id:r.id,agent:r.provider,title:r.id.slice(0,12),state:!owned.has(r.id)?'unconfirmed':owned.get(r.id)!.signal.aborted?'stopping':'running'}));
 return {agents,jobs,change:change.immediate.bind(change),async track<T>(id:string,run:(signal:AbortSignal)=>Promise<T>,canYield=false){
  if(owned.has(id)||!jobs().some(j=>j.id===id))throw Error('Unknown or active job');
  const c=new AbortController();owned.set(id,c);if(canYield)yieldable.add(id);
  try{return await run(c.signal)}finally{owned.delete(id);yieldable.delete(id);reasons.delete(id)}
 },stop(id:string){const c=owned.get(id);if(!c||c.signal.aborted)return false;c.abort();return true},
 // Stepped work is handed back rather than stopped: its checkpoints are on the hub.
 // False for work that cannot yield (single reviews), which only stop() ends.
 yield(id:string,reason:YieldReason){
  const c=owned.get(id);if(!c||!yieldable.has(id))return false;
  if(!reasons.has(id))reasons.set(id,reason);
  if(!c.signal.aborted)c.abort();return true;
 },yielding:(id:string)=>reasons.get(id)};
}
