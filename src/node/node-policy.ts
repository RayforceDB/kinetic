import {Database} from 'bun:sqlite';
import {configure,heldSql} from '../shared/role-slots';

// Local operator policy for the Claude role slots in one node database.
// Changes only role_policy through role-slots.ts. Never deletes, resets or releases role_run rows.
// Only a recorded role failure (role-slots.ts failRole) stops a pending role holding a slot.
export type Availability={provider:'claude',limit:number,held:number,available:number};

// One read transaction, so limit, held and the failure schema come from the same snapshot.
export function availability(db:Database):Availability{
 let row:{lim:number,held:number}|null;
 try{
  row=db.transaction(()=>db.query(`SELECT p.slots AS lim,${heldSql(db)} AS held FROM role_policy p WHERE p.provider='claude'`).get())() as {lim:number,held:number}|null;
 }catch(e){
  if(/no such table/.test(String((e as Error)?.message)))throw Error('Not initialized');
  throw e;
 }
 if(!row)throw Error('Not initialized');
 const {lim,held}=row;
 if(!Number.isInteger(lim)||lim<0||lim>64||!Number.isInteger(held)||held<0)throw Error('Invalid policy');
 // Lowering the limit or pausing never releases held work, so held can exceed limit.
 return {provider:'claude',limit:lim,held,available:Math.max(0,lim-held)};
}

function initialized(db:Database){
 try{availability(db);return true}
 catch(e){if((e as Error)?.message==='Not initialized')return false;throw e}
}

// Creates the policy only when absent. An existing policy and its role runs are left untouched.
// New nodes start paused (limit 0) until the operator sets a limit.
export function init(db:Database){
 const created=configure(db,"claude",0,true);
 return {created,...availability(db)};
}

export function setLimit(db:Database,limit:number){
 if(!Number.isInteger(limit)||limit<0||limit>64)throw Error('Invalid limit');
 if(!initialized(db))throw Error('Not initialized');
 configure(db,'claude',limit);
 return availability(db);
}

// Stops new claims only. Held roles stay assigned and can still finish or be recovered.
export const pause=(db:Database)=>setLimit(db,0);

const USAGE='Usage: bun src/node/node-policy.ts <db> init|pause|status|limit <0..64>';
export function run(args:string[]){
 const [file,op,value,...rest]=args;
 const ok=file&&!rest.length&&(op==='limit'?typeof value==='string'&&/^(0|[1-9][0-9]?)$/.test(value)&&Number(value)<=64:['init','pause','status'].includes(op)&&value===undefined);
 if(!ok)throw Error(USAGE);
 // Only init may create the file. Status is read-only.
 const db=new Database(file,op==='init'?{create:true}:op==='status'?{readonly:true}:{readwrite:true,create:false});
 try{
  db.run('PRAGMA busy_timeout=2000');
  if(op==='init')return init(db);
  if(op==='pause')return pause(db);
  if(op==='limit')return setLimit(db,Number(value));
  return availability(db);
 }finally{db.close()}
}

if(import.meta.main){
 try{console.log(JSON.stringify(run(process.argv.slice(2))))}
 catch(e){console.error((e as Error)?.message??String(e));process.exitCode=1}
}
