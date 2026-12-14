import type {Database} from 'bun:sqlite';
import {planReview} from './project-parts';
import {reviewPartTask} from '../shared/part-packet';
import {inspectPart} from './standalone-pilot';

type Selection=Parameters<typeof planReview>[0];
type Reader=Parameters<typeof planReview>[1];
// Controller-only reconstruction. Never trust a supplied list of expected tasks.
export async function reviewParts(selection:Selection,request?:Reader){
 const {repo,number,base,head,round,role}=selection;
 const fixed={repo,number,base,head,round,role};
 const {manifest,parts,patchHash}=await planReview(fixed,request);
 const tasks=parts.map(({index,text})=>
  reviewPartTask({repo,number,base,head,round,manifest,index,total:parts.length,source:text}));
 return Object.freeze({manifest,patchHash,tasks:Object.freeze(tasks)});
}

// A complete set is evidence for an independent integration review, never a PR pass.
export async function collectParts(db:Database,selection:Selection,manifest:string,pin:string,request?:Reader){
 if(typeof pin!=='string'||!/^[a-f0-9]{64}$/.test(pin))throw Error('Invalid device pin');
 const plan=await reviewParts(selection,request);
 if(plan.manifest!==manifest)throw Error('Changed review plan');
 if(db.inTransaction)throw Error('Fresh snapshot required');
 return db.transaction(()=>{
  const receipts=plan.tasks.map(task=>inspectPart(db,task,pin));
  const complete=receipts.every(r=>r.state==='verified');
  const state=!complete?'incomplete':receipts.some(r=>r.state==='verified'&&r.verdict==='changes')?'changes':
   receipts.some(r=>r.state==='verified'&&r.verdict!=='pass')?'inconclusive':'integration-required';
  return {state,manifest,patchHash:plan.patchHash,receipts};
 })();
}
