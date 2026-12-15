import type {Database} from 'bun:sqlite';

// A local record of when this node started and finished each attempt, so the daily cap can count
// starts per local day. Rows are keyed TASK#ATTEMPT; settings.ts writes them beside attempt_log.
// Days are local date strings (YYYY-MM-DD), so a day is a calendar day whatever DST does.

const pad=(n:number)=>String(n).padStart(2,'0');
/** The local calendar day of `at`, as YYYY-MM-DD. */
export const localDay=(at:Date)=>`${at.getFullYear()}-${pad(at.getMonth()+1)}-${pad(at.getDate())}`;

export const LEDGER=`CREATE TABLE IF NOT EXISTS task_ledger(id TEXT PRIMARY KEY,day TEXT NOT NULL,started INTEGER NOT NULL,role TEXT NOT NULL,
 repo TEXT,number INTEGER,part TEXT,finished INTEGER,finished_day TEXT,outcome TEXT CHECK(outcome IN ('finished','failed')))`;
const exists=(db:Database)=>!!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_ledger'").get();

/** Attempts started on the local day of `now`. */
export function startedOn(db:Database,now=new Date()){
 if(!exists(db))return 0;
 return (db.query('SELECT COUNT(*) n FROM task_ledger WHERE day=?').get(localDay(now)) as {n:number}).n;
}
