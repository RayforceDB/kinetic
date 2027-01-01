import {createHash} from 'node:crypto';
import {isRepo} from '../shared/bus';
import {oneOf,type Rdb} from './rdb';

// Explicit logical redaction only. No journal keys, task fields, patches, or other events change.
// This neither purges storage generations/backups nor invalidates copies already delivered.
export type JournalSelection={repo:string,tasks:readonly number[]};
export type JournalPreview=JournalSelection & {digest:string,count:number,entries:number};
type Reader=Pick<Rdb,'get'|'find'|'exists'>;
type Batch={seq:number,ts:number,subject:string,public:number,data:string};

function parse(data:string){
 try{return JSON.parse(data)}catch{throw new Error('Invalid event data')}
}

// A deliberately narrower gate than retention: done only, never reopened, no live attempt,
// no draft publication to resolve. A private report must identify this attempt.
function completed(db:Reader,repo:string,id:number){
 const t=db.get('task',{id},{cols:['repo','number','state','attempts','ended_at','draft','published_at','publish_error','correction','patch','pull_url','corrected_at']});
 const refuse=()=>{throw new Error('Task not eligible for journal clearing')};
 if(!t||t.repo!==repo||t.state!=='done'||t.ended_at===null||t.publish_error!==null||t.correction==='pending'||
    db.exists('attempt',{task:id,ended_at:null})||db.exists('event',{subject:String(id),type:'task.reopened'}))return refuse();
 if(t.draft!==null&&!db.exists("draft",{id:t.draft,repo,number:t.number,state:"closed",pending_rev:null,pending_sha:null,refresh_task:null}))return refuse();
 if(t.patch.trim()&&t.pull_url===null&&t.corrected_at===null)return refuse();
 if(t.published_at===null){
  const rooms=[`#task/${id}`,`#${repo.toLowerCase()}/${t.number}`];
  const reported=db.find('event',{type:'room.message',subject:oneOf(rooms)},{cols:['data']}).some(e=>{
   const d=parse(e.data);return d?.report===id&&d.attempt===t.attempts;
  });
  if(!reported)return refuse();
 }
 return [id,t.number,t.draft,t.attempts,t.ended_at,t.published_at];
}

function plan(db:Reader,{repo,tasks}:JournalSelection){
 if(!isRepo(repo)||!Array.isArray(tasks)||!tasks.length||new Set(tasks).size!==tasks.length||
    !tasks.every(id=>Number.isSafeInteger(id)&&id>0))throw new Error('Invalid journal selection');
 const ids=[...tasks].sort((a,b)=>a-b);
 const hash=createHash('sha256').update(JSON.stringify(['journal-clear/v1',repo,ids.map(id=>completed(db,repo,id))]));
 const where={type:'task.journal',subject:oneOf(ids.map(String))};
 const replacements=new Map<number,string>();
 let entries=0;
 for(const row of db.find<Batch>('event',where,{order:'seq',cols:['seq','ts','subject','public','data']})){
  hash.update(JSON.stringify([row.seq,row.ts,row.subject,row.public,row.data]));
  const d=parse(row.data);
  if(!Array.isArray(d?.entries)||!Number.isSafeInteger(d.attempt)||d.attempt<1||!Number.isSafeInteger(d.n)||d.n<0)
   throw new Error('Invalid journal batch');
  if(!d.entries.length)continue; // includes retention tombstones: preserve their original counts
  entries+=d.entries.length;
  replacements.set(row.seq,JSON.stringify({attempt:d.attempt,n:d.n,entries:[],compacted:d.entries.length}));
 }
 const preview={repo,tasks:ids,digest:hash.digest('hex'),count:replacements.size,entries};
 return {preview,where,replacements};
}

// Read-only; count is batches to change, entries the number of entries in them.
export function previewJournalClear(db:Reader,selection:JournalSelection):JournalPreview{
 return plan(db,selection).preview;
}

// Call directly, not inside a transaction with other history edits. Recheck before any write.
export function clearJournals(db:Rdb,expected:JournalPreview):JournalPreview{
 return db.tx(()=>{
  const {preview,where,replacements}=plan(db,expected);
  if(expected.digest!==preview.digest||expected.count!==preview.count||expected.entries!==preview.entries)
   throw new Error('Stale journal preview');
  if(preview.count){
   const changed=db.update('event',where,e=>{
    const data=replacements.get(e.seq);return data===undefined?null:{data};
   });
   if(changed!==preview.count)throw new Error('Journal count changed');
  }
  return preview; // newly constructed receipt, never echo caller-supplied fields
 });
}
