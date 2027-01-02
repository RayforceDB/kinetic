import {createHash} from 'node:crypto';
import {isRepo,isRoleName} from '../shared/bus';
import {kindOf} from './catalog';
import type {Task,Attempt} from './coordinator';
import {oneOf,ne,type Rdb} from './rdb';

type Reader=Pick<Rdb,'get'|'find'|'exists'>;
type EventRow={seq:number,ts:number,type:string,subject:string,public:number,data:string};
export type ContentSelection={repo:string,tasks:readonly number[]};
const title='[task content retired]';
const cleared={title,body:null,prompt:null,instructions:null,why:null,brief:null,rounds:null,context:null,output:null,patch:'',omitted:null};
export type ContentPlan={
 digest:string,
 tasks:{id:number,set:typeof cleared}[],
 attempts:{task:number,n:number,set:{reason:null}}[],
 events:{seq:number,subject:string,type:string,set:{data:string}}[],
 unhandled:string[]
};

// A durable marker on the opening receipt, not a title convention, a null output or the
// journal's compacted bit. Before enabling apply, guard coordinator.reopen and all paths
// that reuse a task as work/context with this check. New work needs a fresh ID and brief.
// This module alone cannot enforce that at runtime.
export function contentRetired(db:Reader,id:number):boolean{
 return db.find<{data:string}>('event',{subject:String(id),type:'task.opened'},{cols:['data']})
  .some(e=>payload(e.data).content_retired===true);
}
/** contentRetired for many tasks in one read: the ids among these with a marked task.opened receipt. Per task exactly as
 * contentRetired: its receipts in the log's order, the first marked one settles it, and one that does not parse before it throws. */
export function contentRetiredAmong(db:Reader,ids:readonly number[]):Set<number>{
 const out=new Set<number>();
 if(!ids.length)return out;
 for(const e of db.find<{subject:string,data:string}>('event',{subject:oneOf([...new Set(ids)].map(String)),type:'task.opened'},{cols:['subject','data']})){
  const id=Number(e.subject);
  if(!out.has(id)&&payload(e.data).content_retired===true)out.add(id);
 }
 return out;
}
function payload(data:string){
 let d;
 try{d=JSON.parse(data)}catch{throw Error('Invalid task event')}
 if(!d||typeof d!=='object'||Array.isArray(d))throw Error('Invalid task event');
 return d as Record<string,unknown>;
}

// Exact task.* subjects only. In particular a numeric subject in another namespace may
// name a completely different record. Never search text for task IDs or follow links.
const receipts=new Set(['task.assigned','task.started','task.usage','task.given','task.prioritized','task.required','task.placed',
 'task.waiting','task.resumed','task.published','task.stale','task.earlier','task.acceptance','task.scope_given']);
const remove=new Map<string,string[]>([
 ['task.instructed',['instructions','added']],['task.why',['why']],['task.handoff',['note']],
 ['task.released',['detail']],['task.abandoned',['detail']],['task.cancelled',['reason']],
 ['task.done',['output','patch','omitted']],['task.checkpoint',['omitted','patch']],['task.publish_failed',['error']],['task.publish_skipped',['detail']],
 ['task.patch_rejected',['error']],['task.republish',['error']]
]);
function redact(e:EventRow,d:Record<string,unknown>,unhandled:Set<string>){
 if(receipts.has(e.type))return;
 switch(e.type){
  case 'task.opened':
   d.title=title;d.content_retired=true;
   for(const k of ['body','prompt','instructions','brief','rounds','why','context','output','patch','omitted'])delete d[k];
   break;
  case 'task.context':d.context=[];break;
  case 'task.checked':{
   if(!Array.isArray(d.checks))throw Error('Invalid task checks');
   for(const c of d.checks){
    if(!c||typeof c!=='object'||Array.isArray(c))throw Error('Invalid task check');
    c.command=title;delete c.output;
   }
   break;
  }
  default:{
   const fields=remove.get(e.type);
   if(!fields){unhandled.add(e.type);return}
   for(const key of fields)delete d[key];
  }
 }
 const data=JSON.stringify(d);
 if(data!==e.data)return {seq:e.seq,subject:e.subject,type:e.type,set:{data}};
}

// Read-only logical redaction plan. Never apply a plan with unhandled types. Recompute
// under the offline write lock and compare the approved digest before applying all sets
// atomically (including the opening marker). No room, journal or cross-task copies here.
export function planRetireContent(db:Reader,{repo,tasks}:ContentSelection):ContentPlan{
 if(!isRepo(repo)||!Array.isArray(tasks)||!tasks.length||new Set(tasks).size!==tasks.length||
    ![...tasks].every(id=>Number.isSafeInteger(id)&&id>0))throw Error('Invalid content selection');
 const ids=[...tasks].sort((a,b)=>a-b),unhandled=new Set<string>();
 const hash=createHash('sha256').update(JSON.stringify(['retire-content/v1',repo,ids]));
 const plan:ContentPlan={digest:'',tasks:[],attempts:[],events:[],unhandled:[]};
 const refuse=():never=>{throw Error('Task not eligible for content retirement')};
 if(db.exists('task',{parent:oneOf(ids)})||db.exists('draft_round',{task:oneOf(ids)})||
    db.exists('draft_revision',{task:oneOf(ids)})||db.exists('draft',{refresh_task:oneOf(ids)}))refuse();
 const selected=new Map<string,Task>();
 for(const id of ids){
  // Hub-generated audits and finding checks (also number zero) feed other work.
  const t=db.get<Task>('task',{id});
  if(!t||t.repo!==repo||t.number!==0||t.kind!=='issue'||(t.origin!=='lead'&&t.origin!=='operator')||t.parent!==null||t.depth!==0||t.draft!==null||t.draft_rev!==null||
     !isRoleName(t.role)||kindOf(t.role)!=='reads'||t.state!=='done'||t.ended_at===null||t.publish_error!==null||t.correction==='pending'||
     !Number.isSafeInteger(t.attempts)||t.attempts<1)return refuse();
  const attempts=db.find<Pick<Attempt,'n'|'ended_at'|'outcome'|'reason'>>('attempt',{task:id},{order:'n',cols:['n','ended_at','outcome','reason']});
  if(attempts.length!==t.attempts||attempts.some((a,i)=>a.n!==i+1||a.ended_at===null||!a.outcome||(a.outcome==='done')!==(a.n===t.attempts)))refuse();
  hash.update(JSON.stringify([t,attempts]));
  selected.set(String(id),t);
  plan.tasks.push({id,set:{...cleared}});
  for(const a of attempts)if(a.reason!==null)plan.attempts.push({task:id,n:a.n,set:{reason:null}});
 }
 const opened=new Set<string>(),done=new Set<string>();
 for(const e of db.find<EventRow>('event',{subject:oneOf([...selected.keys()]),type:ne('task.journal')},{order:'seq'})){
  const t=selected.get(e.subject);
  if(!t||!e.type.startsWith('task.'))continue;
  const d=payload(e.data);
  hash.update(JSON.stringify(e));
  if(d.draft!=null||d.number!==undefined&&d.number!==0||e.type==='task.reopened'||e.type==='task.spawned'||d.repo!==undefined&&d.repo!==repo||
     d.task!==undefined&&d.task!==t.id&&d.task!==e.subject)refuse();
  if(e.type==='task.opened'){
   if(opened.has(e.subject)||d.content_retired!==undefined||d.repo!==repo||d.kind!==t.kind||d.number!==0||d.role!==t.role||d.ref!==t.ref||d.parent!=null||d.draft!=null)refuse();
   opened.add(e.subject);
  }
  if(e.type==='task.done'){
   if(!opened.has(e.subject)||done.has(e.subject)||d.attempt!==t.attempts)refuse();
   done.add(e.subject);
  }
  const update=redact(e,d,unhandled);
  if(update)plan.events.push(update);
 }
 if(done.size!==ids.length)refuse();
 plan.unhandled=[...unhandled].sort();
 plan.digest=hash.update(JSON.stringify(plan)).digest('hex');
 return plan;
}
