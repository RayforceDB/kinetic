import type {Database} from 'bun:sqlite';
import {limits as bus} from '../shared/bus';
import {insideHours,readLimits,type Hours} from './limits';
import {startedOn} from './task-ledger';
import {projectScope} from './project-scope';

// What the contributor chose, in the node database: whether the agent is enabled, how many agents
// may run at once, a pause, and a quota block the agent reported (until a time, or until resume).
// Active hours, the daily cap (limits.ts) and the projects (project-scope.ts) live beside it.
// want() turns all of it into what the node tells its hub with `ready`, and the one moment that
// answer changes by itself (an hour boundary, midnight, a quota reset), for a single wake.
export const MAX_AGENTS=bus.agents;
const TABLE=`CREATE TABLE IF NOT EXISTS node_settings(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0,
 agents INTEGER NOT NULL DEFAULT 1 CHECK(agents BETWEEN 1 AND ${MAX_AGENTS}),paused INTEGER NOT NULL DEFAULT 0,quota_until INTEGER,background INTEGER NOT NULL DEFAULT 1)`;
export type Settings={enabled:boolean,agents:number,paused:boolean,quotaUntil:number|null,background:boolean};
// quotaUntil: null when not blocked; 0 means blocked until the contributor resumes.

export function readSettings(db:Database):Settings{
 db.run(TABLE);
 const r=db.query('SELECT enabled,agents,paused,quota_until,background FROM node_settings').get() as {enabled:number,agents:number,paused:number,quota_until:number|null,background:number}|null;
 return r?{enabled:!!r.enabled,agents:r.agents,paused:!!r.paused,quotaUntil:r.quota_until,background:!!r.background}:{enabled:false,agents:1,paused:false,quotaUntil:null,background:true};
}
export function writeSettings(db:Database,change:Partial<Settings>):Settings{
 if(change.agents!==undefined&&(!Number.isInteger(change.agents)||change.agents<1||change.agents>MAX_AGENTS))throw Error(`Choose a number from 1 to ${MAX_AGENTS}`);
 db.run('PRAGMA busy_timeout=2000');
 db.transaction(()=>{
  const s={...readSettings(db),...change};
  db.run('INSERT OR REPLACE INTO node_settings(id,enabled,agents,paused,quota_until,background) VALUES(1,?,?,?,?,?)',[+s.enabled,s.agents,+s.paused,s.quotaUntil,+s.background]);
 }).immediate();
 return readSettings(db);
}
export const parseAgents=(t:string)=>{const n=Number(t);if(!/^\d{1,2}$/.test(t)||n<1||n>MAX_AGENTS)throw Error(`Choose a number from 1 to ${MAX_AGENTS}`);return n};
// Resume also lifts a quota block: the contributor knows best when their plan has room again.
export const pause=(db:Database)=>writeSettings(db,{paused:true});
export const resume=(db:Database)=>writeSettings(db,{paused:false,quotaUntil:null});

export type Reason='disabled'|'paused'|'quota'|'hours'|'daily';
export type Want={agents:number,projects:'all'|string[],reason?:Reason,wake?:number};
// The next local time with minute-of-day `m`, strictly after `now`.
function nextAt(now:Date,m:number){
 const d=new Date(now.getFullYear(),now.getMonth(),now.getDate(),Math.floor(m/60),m%60);
 if(d.getTime()<=now.getTime())d.setDate(d.getDate()+1);
 return d.getTime();
}
const nextBoundary=(h:Hours,now:Date)=>Math.min(nextAt(now,h.start),nextAt(now,h.end));
/**
 * What to tell the hub now. `running` is how many attempts this node holds: a daily cap counts
 * starts, so it never takes work that already runs, it only stops new work.
 */
export function want(db:Database,running=0,now=new Date()):Want{
 const s=readSettings(db),l=readLimits(db),scope=projectScope(db);
 const projects=scope.mode==='all'?'all' as const:scope.repos;
 const wakes:number[]=[];
 if(l.hours)wakes.push(nextBoundary(l.hours,now));
 const today=startedOn(db,now),capped=!!l.daily&&today>=l.daily;
 if(l.daily)wakes.push(nextAt(now,0)); // a new day, a new count
 const quota=s.quotaUntil!==null&&(s.quotaUntil===0||s.quotaUntil>now.getTime());
 if(quota&&s.quotaUntil)wakes.push(s.quotaUntil);
 const wake=wakes.length?Math.min(...wakes):undefined,w=(agents:number,reason?:Reason):Want=>({agents,projects,...reason?{reason}:{},...wake?{wake}:{}});
 if(!s.enabled)return w(0,'disabled');
 if(s.paused)return w(0,'paused');
 if(quota)return w(0,'quota');
 if(!insideHours(l.hours,now))return w(0,'hours');
 if(l.daily){const left=Math.max(0,l.daily-today);if(capped)return w(Math.min(s.agents,running),'daily');return w(Math.min(s.agents,running+left))}
 return w(s.agents);
}
const pad=(n:number)=>String(n).padStart(2,'0');
const localDay=(at:Date)=>`${at.getFullYear()}-${pad(at.getMonth()+1)}-${pad(at.getDate())}`;
export const REASON:Record<Reason,string>={disabled:'not enabled',paused:'paused',quota:'Claude usage limit reached',hours:'outside active hours',daily:'daily cap reached'};

// The attempts this node ran. Starts also go to task_ledger, which the daily cap counts.
const ATTEMPTS=`CREATE TABLE IF NOT EXISTS attempt_log(task TEXT NOT NULL,attempt INTEGER NOT NULL,repo TEXT NOT NULL,kind TEXT NOT NULL,number INTEGER NOT NULL,
 role TEXT NOT NULL,title TEXT NOT NULL,started INTEGER NOT NULL,continued INTEGER NOT NULL,finished INTEGER,outcome TEXT,detail TEXT,
 input_tokens INTEGER NOT NULL DEFAULT 0,output_tokens INTEGER NOT NULL DEFAULT 0,cost_usd REAL,PRIMARY KEY(task,attempt))`;
const LEDGER=`CREATE TABLE IF NOT EXISTS task_ledger(id TEXT PRIMARY KEY,day TEXT NOT NULL,started INTEGER NOT NULL,role TEXT NOT NULL,
 repo TEXT,number INTEGER,part TEXT,finished INTEGER,finished_day TEXT,outcome TEXT CHECK(outcome IN ('finished','failed')))`;
export type Outcome='done'|'yielded'|'failed'|'cancelled'|'handed-off';
export function recordStart(db:Database,a:{task:string,attempt:number,repo:string,kind:string,number:number,role:{name:string},title:string,continued:boolean},now=new Date()){
 db.run(ATTEMPTS);db.run(LEDGER);
 db.transaction(()=>{
  db.run('INSERT OR IGNORE INTO attempt_log(task,attempt,repo,kind,number,role,title,started,continued) VALUES(?,?,?,?,?,?,?,?,?)',[a.task,a.attempt,a.repo,a.kind,a.number,a.role.name,a.title.slice(0,200),now.getTime(),+a.continued]);
  db.run('INSERT OR IGNORE INTO task_ledger(id,day,started,role,repo,number) VALUES(?,?,?,?,?,?)',[`${a.task}#${a.attempt}`,localDay(now),now.getTime(),a.role.name,a.repo,a.number]);
 })();
}
export type Usage={input_tokens:number,output_tokens:number,cost_usd?:number};
export function recordEnd(db:Database,task:string,attempt:number,outcome:Outcome,detail='',now=new Date(),usage?:Usage){
 db.run(ATTEMPTS);db.run(LEDGER);
 db.run('UPDATE attempt_log SET finished=?,outcome=?,detail=?,input_tokens=?,output_tokens=?,cost_usd=? WHERE task=? AND attempt=? AND finished IS NULL',
  [now.getTime(),outcome,detail.slice(0,300),usage?.input_tokens??0,usage?.output_tokens??0,usage?.cost_usd??null,task,attempt]);
 if(outcome==='done'||outcome==='failed')db.run('UPDATE task_ledger SET finished=?,finished_day=?,outcome=? WHERE id=? AND finished IS NULL',[now.getTime(),localDay(now),outcome==='done'?'finished':'failed',`${task}#${attempt}`]);
}
export type Contribution={today:number,week:number,total:number};
/** Attempts that finished with a result: today, in the last 7 local days, and all time. */
export function contribution(db:Database,now=new Date()):Contribution{
 db.run(ATTEMPTS);
 const since=(t:number)=>(db.query("SELECT COUNT(*) n FROM attempt_log WHERE outcome='done' AND finished>=?").get(t) as {n:number}).n;
 const day=new Date(now.getFullYear(),now.getMonth(),now.getDate());
 return {today:since(day.getTime()),week:since(new Date(day.getFullYear(),day.getMonth(),day.getDate()-6).getTime()),total:since(0)};
}
export type UsageTotals={today:Usage,total:Usage};
/** Tokens and cost of finished attempts: today (by start, local day) and all time. */
export function usageTotals(db:Database,now=new Date()):UsageTotals{
 db.run(ATTEMPTS);
 const day=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
 const sum=(t:number)=>{const r=db.query('SELECT COALESCE(SUM(input_tokens),0) i,COALESCE(SUM(output_tokens),0) o,SUM(cost_usd) c FROM attempt_log WHERE started>=?').get(t) as {i:number,o:number,c:number|null};
  return {input_tokens:r.i,output_tokens:r.o,...r.c===null?{}:{cost_usd:r.c}}};
 return {today:sum(day),total:sum(0)};
}
const k=(n:number)=>n>=1e6?`${(n/1e6).toFixed(1)}M`:n>=1e3?`${(n/1e3).toFixed(1)}k`:String(n);
/** "12.3k in · 1.2k out · $0.42" */
export const describeUsage=(u:Usage)=>`${k(u.input_tokens)} in · ${k(u.output_tokens)} out${u.cost_usd!==undefined?` · $${u.cost_usd.toFixed(2)}`:''}`;
