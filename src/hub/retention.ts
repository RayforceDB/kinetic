import {le,oneOf,raw,type Rdb} from './rdb';
import type {Store} from './store';

// Housekeeping, run at start-up and after the events that end a task, never on
// a clock. Expired pairing requests are dropped. 30 days after a task was
// published, reported privately, abandoned, cancelled or superseded, its journal entries and
// workspace patch are compacted: the events stay (who did what, when) but
// their contents go. Room messages, attempts and credits are never pruned.
// A draft revision's patch (drafts.ts) goes the same way once nothing can need it: 30 days after it was
// made, when its draft is closed or a newer revision replaced it (continuing and publishing a draft use
// its latest revision only). Its files stay. So does a draft task's own patch then: an issue task whose
// result is such a revision, or was kept off the draft (draft.kept), compacts like a published one.

export const DAY=86400_000;
export const JOURNAL_DAYS=30;
export type Pruned={pairRequests:number,githubPairRequests:number,compacted:number,revisions:number};
const ending=new Set(['task.published','task.abandoned','task.cancelled','task.superseded','task.done','draft.revised','draft.closed']);

export function prune(db:Rdb,now=Date.now(),options:{compact?:boolean}={}):Pruned{
 const cutoff=now-JOURNAL_DAYS*DAY;
 const pairRequests=db.delete('device_pair_requests',{expires_at:le(now)});
 const githubPairRequests=db.delete('github_pair_requests',{expires_at:le(now)});
 // A revision's patch goes when its draft is closed or a newer revision replaced it.
 const old=db.find<{draft:number}>('draft_revision',{compacted:0,created_at:le(cutoff)},{cols:['draft']});
 const draftIds=[...new Set(old.map(r=>r.draft))];
 const closed=new Set(db.find<{id:number}>('draft',{id:oneOf(draftIds),state:'closed'},{cols:['id']}).map(d=>d.id));
 const latest=new Map<number,number>();
 for(const r of db.find<{draft:number,n:number}>('draft_revision',{draft:oneOf(draftIds)},{cols:['draft','n']}))latest.set(r.draft,Math.max(latest.get(r.draft)??r.n,r.n));
 const revisions=db.update('draft_revision',{compacted:0,created_at:le(cutoff)},r=>closed.has(r.draft)||r.n<latest.get(r.draft)!?{patch:'',compacted:1}:null);
 type T={id:number,repo:string,number:number,state:string,kind:string,parent:number|null,published_at:number|null,publish_error:string|null,
  pull_url:string|null,corrected_at:number|null,patch:string,attempts:number,draft:number|null};
 const ended=db.find<T>('task',Object.assign(raw('(and (not (nil? ended_at)) (<= ended_at @cutoff))',{cutoff}),{compacted:0,state:oneOf(['abandoned','cancelled','superseded','done'])}),
  {order:'id',cols:['id','repo','number','state','kind','parent','published_at','publish_error','pull_url','corrected_at','patch','attempts','draft']});
 const done=ended.filter(t=>t.state==='done');
 // What a done task's events say: the task's own (reopened, published, done, draft.kept), and the
 // room messages that may be its report, in its own thread or its item's room.
 type E={seq:number,type:string,subject:string,data:any};
 const read=(rows:{seq:number,type:string,subject:string,data:string}[]):E[]=>rows.map(r=>({...r,data:JSON.parse(r.data)}));
 const own=new Map<string,E[]>();
 for(const e of read(db.find('event',{subject:oneOf(done.map(t=>String(t.id))),type:oneOf(['task.reopened','task.published','task.done','draft.kept'])},{order:'seq',cols:['seq','type','subject','data']})))
  own.set(e.subject,[...own.get(e.subject)??[],e]);
 const rooms=(t:T)=>['#task/'+t.id,'#'+t.repo.toLowerCase()+'/'+t.number];
 const said=new Map<string,E[]>();
 for(const e of read(db.find('event',{subject:oneOf([...new Set(done.flatMap(rooms))]),type:'room.message'},{order:'seq',cols:['seq','type','subject','data']})))
  said.set(e.subject,[...said.get(e.subject)??[],e]);
 const revs=new Map<number,{attempt:number,compacted:number}[]>();
 for(const r of db.find<{task:number,attempt:number,compacted:number}>('draft_revision',{task:oneOf(done.map(t=>t.id))},{cols:['task','attempt','compacted']}))
  revs.set(r.task,[...revs.get(r.task)??[],r]);
 const field=(e:E,k:string)=>e.data?.[k]??null;
 const isDue=(t:T)=>{
  if(t.state!=='done')return true;
  const events=own.get(String(t.id))??[];
  // GitHub receipts belong to the task, not to a later result after task_reopen.
  const redone=events.some(e=>e.type==='task.reopened'&&field(e,'from')==='done');
  if(t.parent!==null||(t.published_at!==null&&!redone))return true;
  // A draft task's result is a compacted revision, or was kept off the draft.
  const mine=(revs.get(t.id)??[]).filter(r=>r.attempt===t.attempts);
  if(t.kind==='issue'&&t.pull_url===null&&t.publish_error===null&&(mine.some(r=>r.compacted===1)||
   (t.draft!==null&&events.some(e=>e.type==='draft.kept')&&!mine.length)))return true;
  if(t.publish_error!==null)return false;
  // A private report can also accompany a failure or skip. Keep the task
  // retryable until any nonempty patch has a pull or correction receipt.
  // Reopening a completed task keeps its GitHub fields. For a replacement
  // patch require a write recorded after this completion, not the old fields
  // alone. A later unnumbered receipt may just recover an earlier write.
  // Sequence numbers distinguish events even on the same clock tick.
  const doneAt=events.filter(e=>e.type==='task.done'&&field(e,'attempt')===t.attempts).map(e=>e.seq);
  const currentWrite=doneAt.length>0&&events.some(p=>p.type==='task.published'&&field(p,'attempt')===t.attempts&&p.seq>Math.max(...doneAt)&&
   ((field(p,'kind')==='pull_request'&&t.pull_url!==null)||(field(p,'kind')==='correction'&&t.corrected_at!==null)));
  if(!(/^[\t\n\v\f\r ]*$/.test(t.patch)||(redone?currentWrite:t.pull_url!==null||t.corrected_at!==null)))return false;
  return rooms(t).some(room=>(said.get(room)??[]).some(e=>field(e,'report')===t.id&&
   (field(e,'attempt')===t.attempts||(field(e,'attempt')===null&&!redone))));
 };
 const due=options.compact===false?[]:ended.filter(isDue).map(t=>t.id);
 // The journal events stay; their entries go, counted.
 if(due.length)db.tx(()=>{
  db.update('event',{subject:oneOf(due.map(String)),type:'task.journal'},e=>{
   const d=JSON.parse(e.data),entries=d?.entries;
   if(Array.isArray(entries)&&!entries.length&&d.compacted!==undefined)return null;
   return {data:JSON.stringify({attempt:d?.attempt??null,n:d?.n??null,entries:[],compacted:entries===undefined?null:Array.isArray(entries)?entries.length:0})};
  });
  db.update('task',{id:oneOf(due)},{patch:'',compacted:1});
 });
 return {pairRequests,githubPairRequests,compacted:due.length,revisions};
}

// Prunes now, and again after each event that ends a task. Compacting rewrites the days of history
// the journals lie in (rdb.ts), so it gathers what fell due: once it compacted something it waits an
// hour before compacting again, and the tasks due meanwhile go together.
export const COMPACT_EVERY=3600_000;
export function retention(store:Store,log:(line:Record<string,unknown>)=>void){
 let compactedAt=-Infinity;
 const run=()=>{
  try{
   const now=store.now(),compact=now-compactedAt>=COMPACT_EVERY;
   const r=prune(store.db,now,{compact});
   if(r.compacted)compactedAt=now;
   if(r.compacted||r.revisions||r.pairRequests||r.githubPairRequests)log({level:'info',job:'retention',...r});
  }
  catch(e){log({level:'error',job:'retention',error:String((e as Error)?.message??e).slice(0,500)})}
 };
 run();
 return store.listen(e=>{if(ending.has(e.type)||(e.type==='room.message'&&e.data.report!==undefined))run()});
}
