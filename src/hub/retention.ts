import type {Database} from 'bun:sqlite';

// Housekeeping for tables that only grow. Short-lived records are dropped once
// they can no longer matter; dedup markers for pull request heads are dropped
// after 90 days, which at worst costs intake one more patch fetch for a PR
// that is still open at the same head. Checkpoint results are cleared 30 days
// after their review is posted or their work superseded or abandoned. The contribution ledger (work,
// work_attempt, node_dispatch, work_publication, device_pair_keys, projects)
// is never pruned: it is the public record of who did what.

export const DAY=86400_000;
export const MARKER_DAYS=90;
export const RETENTION_EVERY_MS=3600_000;

export type Pruned={nonces:number,pairRequests:number,githubPairRequests:number,intakeSkips:number,intakeQueued:number,checkpoints:number};
// Checkpoint results (model output) are needed until the review is posted, or
// the work is superseded or abandoned; then for this long, for inspection.
export const CHECKPOINT_DAYS=30;

const rules:[keyof Pruned,string,string,(now:number)=>number][]=[
 ['nonces','device_nonce','expiry < ?',now=>now],
 ['pairRequests','device_pair_requests','expires_at <= ?',now=>now],
 ['githubPairRequests','github_pair_requests','expires_at <= ?',now=>now],
 ['intakeSkips','intake_skips','at < ?',now=>now-MARKER_DAYS*DAY],
 ['intakeQueued','intake_queued','at < ?',now=>now-MARKER_DAYS*DAY],
];

export function prune(db:Database,now=Date.now()):Pruned{
 const counts={} as Pruned;
 for(const [name,table,where,cutoff] of rules){
  const exists=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  counts[name]=exists?db.run(`DELETE FROM ${table} WHERE ${where}`,[cutoff(now)]).changes:0;
 }
 // Who finished which step stays forever; what the agent wrote does not.
 const steps=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='work_step'").get();
 const posted=db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='work_publication'").get();
 counts.checkpoints=steps?db.run(`UPDATE work_step SET result=NULL WHERE result IS NOT NULL AND done_at<? AND work_key IN (
  SELECT key FROM work WHERE state IN ('superseded','abandoned')${posted?" OR key IN (SELECT work_key FROM work_publication WHERE posted_at IS NOT NULL)":''})`,[now-CHECKPOINT_DAYS*DAY]).changes:0;
 return counts;
}

// Prunes now and then every hour, logging one JSON line per run.
export function retention(db:Database,log:(line:Record<string,unknown>)=>void,every=RETENTION_EVERY_MS,now=Date.now){
 const run=()=>{
  try{log({level:'info',job:'retention',...prune(db,now())})}
  catch(e){log({level:'error',job:'retention',error:String((e as Error)?.message??e).slice(0,500)})}
 };
 run();
 const timer=setInterval(run,every);
 timer.unref?.();
 return ()=>clearInterval(timer);
}
