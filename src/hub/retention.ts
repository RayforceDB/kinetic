import type {Database} from 'bun:sqlite';
import {redoneSQL} from './coordinator';
import type {Store} from './store';

// Housekeeping, run at start-up and after the events that end a task, never on
// a clock. Expired pairing requests are dropped. 30 days after a task was
// published, reported privately, abandoned, cancelled or superseded, its journal entries and
// workspace patch are compacted: the events stay (who did what, when) but
// their contents go. Room messages, attempts and credits are never pruned.

export const DAY=86400_000;
export const JOURNAL_DAYS=30;
export type Pruned={pairRequests:number,githubPairRequests:number,compacted:number};
const ending=new Set(['task.published','task.abandoned','task.cancelled','task.superseded','task.done']);

export function prune(db:Database,now=Date.now()):Pruned{
 const has=(t:string)=>!!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t);
 const pairRequests=has('device_pair_requests')?db.run('DELETE FROM device_pair_requests WHERE expires_at<=?',[now]).changes:0;
 const githubPairRequests=has('github_pair_requests')?db.run('DELETE FROM github_pair_requests WHERE expires_at<=?',[now]).changes:0;
 // A private report can also accompany a failure or skip. Keep the task
 // retryable until any nonempty patch has a pull or correction receipt.
 // Reopening a completed task keeps its GitHub fields. For a replacement
 // patch require a write recorded after this completion, not the old fields
 // alone. A later unnumbered receipt may just recover an earlier write.
 // Sequence numbers distinguish events even on the same clock tick.
 const currentWrite=`EXISTS (SELECT 1 FROM event p WHERE p.subject=CAST(task.id AS TEXT) AND p.type='task.published'
  AND json_extract(p.data,'$.attempt')=task.attempts
  AND p.seq>(SELECT max(d.seq) FROM event d WHERE d.subject=p.subject AND d.type='task.done'
   AND json_extract(d.data,'$.attempt')=task.attempts)
  AND ((json_extract(p.data,'$.kind')='pull_request' AND task.pull_url IS NOT NULL)
    OR (json_extract(p.data,'$.kind')='correction' AND task.corrected_at IS NOT NULL)))`;
 const due=db.query<{id:number},[number]>(`SELECT id FROM task WHERE compacted=0 AND ended_at IS NOT NULL AND ended_at<=?
  AND (state IN ('abandoned','cancelled','superseded') OR (state='done' AND (
   parent IS NOT NULL OR (published_at IS NOT NULL AND NOT ${redoneSQL}) OR (
    publish_error IS NULL AND (trim(patch,char(9,10,11,12,13,32))='' OR
     CASE WHEN ${redoneSQL} THEN ${currentWrite} ELSE pull_url IS NOT NULL OR corrected_at IS NOT NULL END)
    AND EXISTS (SELECT 1 FROM event WHERE subject='#task/'||task.id AND type='room.message' AND json_extract(data,'$.report')=task.id
     AND (json_extract(data,'$.attempt')=task.attempts OR (json_extract(data,'$.attempt') IS NULL AND NOT ${redoneSQL})))
   ))))`).all(now-JOURNAL_DAYS*DAY);
 for(const {id} of due)db.transaction(()=>{
  db.run(`UPDATE event SET data=json_object('attempt',json_extract(data,'$.attempt'),'n',json_extract(data,'$.n'),
   'entries',json('[]'),'compacted',json_array_length(data,'$.entries')) WHERE subject=? AND type='task.journal'`,[String(id)]);
  db.run("UPDATE task SET patch='',compacted=1 WHERE id=?",[id]);
 })();
 return {pairRequests,githubPairRequests,compacted:due.length};
}

// Prunes now, and again after each event that ends a task.
export function retention(store:Store,log:(line:Record<string,unknown>)=>void){
 const run=()=>{
  try{const r=prune(store.db,store.now());if(r.compacted||r.pairRequests||r.githubPairRequests)log({level:'info',job:'retention',...r})}
  catch(e){log({level:'error',job:'retention',error:String((e as Error)?.message??e).slice(0,500)})}
 };
 run();
 return store.listen(e=>{if(ending.has(e.type)||(e.type==='room.message'&&e.data.report!==undefined))run()});
}
