import type {Database} from 'bun:sqlite';
import {reviewPartFormat} from '../shared/part-packet';
import {stepTaskFormat} from '../shared/step-packet';

// A local record of when this node started and finished each task, so the daily cap can count
// starts per local day and the dashboard can show what ran for which project. role_run (shared)
// keeps no times; this table sits beside it and is keyed by the same task id.
// Days are local date strings (YYYY-MM-DD), so a day is a calendar day whatever DST does.

const pad=(n:number)=>String(n).padStart(2,'0');
/** The local calendar day of `at`, as YYYY-MM-DD. */
export const localDay=(at:Date)=>`${at.getFullYear()}-${pad(at.getMonth()+1)}-${pad(at.getDate())}`;
/** The local day `days` calendar days before `at`. Uses calendar arithmetic, never 24 h steps. */
export const daysBefore=(at:Date,days:number)=>localDay(new Date(at.getFullYear(),at.getMonth(),at.getDate()-days));

const TABLE=`CREATE TABLE IF NOT EXISTS task_ledger(id TEXT PRIMARY KEY,day TEXT NOT NULL,started INTEGER NOT NULL,role TEXT NOT NULL,
 repo TEXT,number INTEGER,part TEXT,finished INTEGER,finished_day TEXT,outcome TEXT CHECK(outcome IN ('finished','failed')))`;
const exists=(db:Database)=>!!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_ledger'").get();

export type TaskInfo={repo?:string,number?:number,part?:string,role:string};
const REPO=/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
/** What a task is for, read from its instruction header (project and review-part packets). */
export function describeTask(task:{role:string,instruction:string}):TaskInfo{
 const info:TaskInfo={role:task.role};
 let header:unknown;
 try{header=JSON.parse(task.instruction.split('\n',1)[0]!)}catch{return info}
 if(!Array.isArray(header)||(header[0]!=='kinetic.project-task.v1'&&header[0]!==reviewPartFormat&&header[0]!==stepTaskFormat))return info;
 const [,repo,number]=header;
 if(typeof repo==='string'&&REPO.test(repo))info.repo=repo;
 if(Number.isSafeInteger(number)&&number>0)info.number=number;
 if(header[0]===reviewPartFormat&&Number.isInteger(header[7])&&Number.isInteger(header[8]))info.part=`${header[7]+1}/${header[8]}`;
 // Stepped work has no fixed part: recordProgress keeps the step it is on in the ledger.
 return info;
}
/** " part 2/5" for review parts, " step 2/5" for stepped work. */
export const partLabel=(part?:string)=>part?(part.startsWith('step ')?` ${part}`:` part ${part}`):'';
/** A short label such as "owner/name#12 review" or "task 0123abcd review". */
export function taskLabel(id:string,info:TaskInfo){
 const where=info.repo?`${info.repo}${info.number?'#'+info.number:''}`:`task ${id.slice(0,8)}`;
 return `${where} ${info.role}${partLabel(info.part)}`;
}

/** Records a start. Called right after admission returns 'started', in the same synchronous turn. */
export function recordStart(db:Database,task:{id:string,role:string,instruction:string},now=new Date()){
 const info=describeTask(task);
 db.run(TABLE);
 db.run('INSERT OR IGNORE INTO task_ledger(id,day,started,role,repo,number,part) VALUES(?,?,?,?,?,?,?)',
  [task.id,localDay(now),now.getTime(),info.role,info.repo??null,info.number??null,info.part??null]);
}
/** The step a running stepped task is on, for the dashboard. */
export function recordProgress(db:Database,id:string,step:number,total:number){
 if(!exists(db))return;
 db.run('UPDATE task_ledger SET part=? WHERE id=?',[`step ${step+1}/${total}`,id]);
}
export function recordFinish(db:Database,id:string,outcome:'finished'|'failed',now=new Date()){
 if(!exists(db))return;
 db.run('UPDATE task_ledger SET finished=?,finished_day=?,outcome=? WHERE id=? AND finished IS NULL',[now.getTime(),localDay(now),outcome,id]);
}
/** Tasks started on the local day of `now`. */
export function startedOn(db:Database,now=new Date()){
 if(!exists(db))return 0;
 return (db.query('SELECT COUNT(*) n FROM task_ledger WHERE day=?').get(localDay(now)) as {n:number}).n;
}
export type LedgerRow=TaskInfo&{started:number};
export function ledgerEntry(db:Database,id:string):LedgerRow|null{
 if(!exists(db))return null;
 const r=db.query('SELECT role,repo,number,part,started FROM task_ledger WHERE id=?').get(id) as {role:string,repo:string|null,number:number|null,part:string|null,started:number}|null;
 if(!r)return null;
 return {role:r.role,started:r.started,...r.repo?{repo:r.repo}:{},...r.number?{number:r.number}:{},...r.part?{part:r.part}:{}};
}
export type Contribution={today:number,week:number,total:number};
/** Tasks finished with a result: today, in the last 7 local days, and all time (from role_run). */
export function contribution(db:Database,now=new Date()):Contribution{
 const hasRuns=!!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='role_run'").get();
 const total=hasRuns?(db.query('SELECT COUNT(*) n FROM role_run WHERE output IS NOT NULL').get() as {n:number}).n:0;
 if(!hasRuns||!exists(db))return {today:0,week:0,total};
 const since=(day:string)=>(db.query('SELECT COUNT(*) n FROM task_ledger l JOIN role_run r USING(id) WHERE r.output IS NOT NULL AND l.finished_day>=?').get(day) as {n:number}).n;
 return {today:since(localDay(now)),week:since(daysBefore(now,6)),total};
}
