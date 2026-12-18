import type {Rdb} from './rdb';

// A local record of when this node started and finished each attempt, so the daily cap can count
// starts per local day. Rows are keyed TASK#ATTEMPT; settings.ts writes them beside attempt_log.
// Days are local date strings (YYYY-MM-DD), so a day is a calendar day whatever DST does.

const pad=(n:number)=>String(n).padStart(2,'0');
/** The local calendar day of `at`, as YYYY-MM-DD. */
export const localDay=(at:Date)=>`${at.getFullYear()}-${pad(at.getMonth()+1)}-${pad(at.getDate())}`;

/** Attempts started on the local day of `now`. */
export function startedOn(db:Rdb,now=new Date()){
 return db.count('task_ledger',{day:localDay(now)});
}
