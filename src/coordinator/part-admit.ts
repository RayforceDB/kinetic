import type {Database} from 'bun:sqlite';
import {reviewParts} from './part-receipts';
import {approvedKeys} from './project-cli';
import {checkTask} from '../shared/role-packet';

type Selection=Parameters<typeof reviewParts>[0];
type Reader=Parameters<typeof reviewParts>[1];

// Controller only. Admit every part of a freshly reconstructed review plan to one approved
// device in a single write transaction, or nothing. An exact replay of the whole set writes
// nothing and relaunches nothing. Any partial, conflicting or differently pinned set is
// refused without writes. The caller's expected manifest must match the fresh public plan.
export async function admitParts(db:Database,selection:Selection,manifest:string,pin:string,request?:Reader){
 if(typeof pin!=='string'||!/^[a-f0-9]{64}$/.test(pin))throw Error('Invalid device pin');
 if(typeof manifest!=='string'||!/^[a-f0-9]{64}$/.test(manifest))throw Error('Invalid review manifest');
 const plan=await reviewParts(selection,request);
 if(plan.manifest!==manifest)throw Error('Changed review plan');
 const tasks=plan.tasks.map(t=>checkTask(t));
 if(new Set(tasks.map(t=>t.id)).size!==tasks.length)throw Error('Duplicate part task');
 const ids=tasks.map(t=>t.id);
 const base={manifest,patchHash:plan.patchHash,pin,ids};
 if(db.inTransaction)throw Error('Part admission requires an independent transaction');
 return db.transaction(()=>{
  const keys=approvedKeys(db,pin);
  if(keys.length===0)return {...base,state:'unapproved' as const};
  if(keys.length>1)return {...base,state:'ambiguous' as const};
  const lookup=db.query<{node_pin:string,task:string},[string]>('SELECT node_pin, task FROM node_dispatch WHERE id = ?');
  const saved=tasks.map(t=>lookup.get(t.id));
  const present=saved.filter(Boolean).length;
  if(present===tasks.length){
   const exact=saved.every((row,i)=>row!.node_pin===pin&&row!.task===JSON.stringify(tasks[i]));
   return {...base,state:exact?'existing' as const:'conflict' as const};
  }
  if(present>0)return {...base,state:'conflict' as const};
  const now=Date.now();
  for(const t of tasks){
   db.run("INSERT INTO node_dispatch (id, node_pin, task, state) VALUES (?, ?, ?, 'queued')",[t.id,pin,JSON.stringify(t)]);
   db.run(`INSERT INTO panel_clock (id, queued_at) VALUES (?, ?)
    ON CONFLICT (id) DO UPDATE SET queued_at = excluded.queued_at WHERE panel_clock.queued_at IS NULL`,[t.id,now]);
  }
  return {...base,state:'queued' as const};
 }).immediate();
}
