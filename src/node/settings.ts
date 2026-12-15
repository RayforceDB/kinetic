import type {Database} from 'bun:sqlite';
import {limits as bus} from '../shared/bus';
import {insideHours,readLimits,type Hours} from './limits';
import {LEDGER,localDay,startedOn} from './task-ledger';
import {projectScope} from './project-scope';
import {blocked,clearQuotas,readAgents} from './agents';
import type {AgentName} from './harness';

// What the contributor chose, in the node database: whether Kinetic is enabled, how many agents
// may run at once (in total, whichever CLIs run them) and a pause. Which agent CLIs are enabled and
// their quota blocks are in agents.ts; active hours, the daily cap (limits.ts) and the projects
// (project-scope.ts) live beside it.
// want() turns all of it into what the node tells its hub with `ready`, and the one moment that
// answer changes by itself (an hour boundary, midnight, a quota reset), for a single wake.
export const MAX_AGENTS=bus.agents;
const TABLE=`CREATE TABLE IF NOT EXISTS node_settings(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0,
 agents INTEGER NOT NULL DEFAULT 1 CHECK(agents BETWEEN 1 AND ${MAX_AGENTS}),paused INTEGER NOT NULL DEFAULT 0,quota_until INTEGER,background INTEGER NOT NULL DEFAULT 1)`;
// quota_until is from before agents.ts kept a block per agent; it is read there once.
export type Settings={enabled:boolean,agents:number,paused:boolean,background:boolean};

export function readSettings(db:Database):Settings{
 db.run(TABLE);
 const r=db.query('SELECT enabled,agents,paused,background FROM node_settings').get() as {enabled:number,agents:number,paused:number,background:number}|null;
 return r?{enabled:!!r.enabled,agents:r.agents,paused:!!r.paused,background:!!r.background}:{enabled:false,agents:1,paused:false,background:true};
}
export function writeSettings(db:Database,change:Partial<Settings>):Settings{
 if(change.agents!==undefined&&(!Number.isInteger(change.agents)||change.agents<1||change.agents>MAX_AGENTS))throw Error(`Choose a number from 1 to ${MAX_AGENTS}`);
 db.run('PRAGMA busy_timeout=2000');
 db.transaction(()=>{
  const s={...readSettings(db),...change};
  db.run('INSERT INTO node_settings(id,enabled,agents,paused,background) VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,agents=excluded.agents,paused=excluded.paused,background=excluded.background',
   [+s.enabled,s.agents,+s.paused,+s.background]);
 }).immediate();
 return readSettings(db);
}
export const parseAgents=(t:string)=>{const n=Number(t);if(!/^\d{1,2}$/.test(t)||n<1||n>MAX_AGENTS)throw Error(`Choose a number from 1 to ${MAX_AGENTS}`);return n};
// Resume also lifts quota blocks: the contributor knows best when their plans have room again.
export const pause=(db:Database)=>writeSettings(db,{paused:true});
export const resume=(db:Database)=>{clearQuotas(db);return writeSettings(db,{paused:false})};

export type Reason='disabled'|'paused'|'none'|'quota'|'hours'|'daily';
// usable: the enabled agent CLIs that may take work now (not out of quota).
export type Want={agents:number,projects:'all'|string[],usable:AgentName[],reason?:Reason,wake?:number};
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
 const enabled=readAgents(db).filter(a=>a.enabled),usable=enabled.filter(a=>!blocked(a,now)).map(a=>a.name);
 // A quota that lifts brings its agent back, so it is a moment to look again.
 for(const a of enabled)if(blocked(a,now)&&a.quotaUntil)wakes.push(a.quotaUntil);
 const wake=wakes.length?Math.min(...wakes):undefined,w=(agents:number,reason?:Reason):Want=>({agents,projects,usable,...reason?{reason}:{},...wake?{wake}:{}});
 if(!s.enabled)return w(0,'disabled');
 if(s.paused)return w(0,'paused');
 if(!enabled.length)return w(0,'none');
 if(!usable.length)return w(0,'quota');
 if(!insideHours(l.hours,now))return w(0,'hours');
 if(l.daily){const left=Math.max(0,l.daily-today);if(capped)return w(Math.min(s.agents,running),'daily');return w(Math.min(s.agents,running+left))}
 return w(s.agents);
}
export const REASON:Record<Reason,string>={disabled:'not enabled',paused:'paused',none:'no agent enabled',quota:'every agent is out of quota',hours:'outside active hours',daily:'daily cap reached'};

// The attempts this node ran. Starts also go to task_ledger, which the daily cap counts.
const ATTEMPTS=`CREATE TABLE IF NOT EXISTS attempt_log(task TEXT NOT NULL,attempt INTEGER NOT NULL,repo TEXT NOT NULL,kind TEXT NOT NULL,number INTEGER NOT NULL,
 role TEXT NOT NULL,title TEXT NOT NULL,started INTEGER NOT NULL,continued INTEGER NOT NULL,finished INTEGER,outcome TEXT,detail TEXT,
 input_tokens INTEGER NOT NULL DEFAULT 0,output_tokens INTEGER NOT NULL DEFAULT 0,cost_usd REAL,agent TEXT,PRIMARY KEY(task,attempt))`;
// The agent column came later: added on first use to logs from before.
function attempts(db:Database){
 db.run(ATTEMPTS);
 if(!db.query("SELECT 1 FROM pragma_table_info('attempt_log') WHERE name='agent'").get())db.run('ALTER TABLE attempt_log ADD COLUMN agent TEXT');
}
export type Outcome='done'|'yielded'|'failed'|'cancelled'|'handed-off';
export function recordStart(db:Database,a:{task:string,attempt:number,repo:string,kind:string,number:number,role:{name:string},title:string,continued:boolean,agent?:AgentName},now=new Date()){
 attempts(db);db.run(LEDGER);
 db.transaction(()=>{
  db.run('INSERT OR IGNORE INTO attempt_log(task,attempt,repo,kind,number,role,title,started,continued,agent) VALUES(?,?,?,?,?,?,?,?,?,?)',[a.task,a.attempt,a.repo,a.kind,a.number,a.role.name,a.title.slice(0,200),now.getTime(),+a.continued,a.agent??'claude']);
  db.run('INSERT OR IGNORE INTO task_ledger(id,day,started,role,repo,number) VALUES(?,?,?,?,?,?)',[`${a.task}#${a.attempt}`,localDay(now),now.getTime(),a.role.name,a.repo,a.number]);
 })();
}
export type Usage={input_tokens:number,output_tokens:number,cost_usd?:number};
export function recordEnd(db:Database,task:string,attempt:number,outcome:Outcome,detail='',now=new Date(),usage?:Usage){
 attempts(db);db.run(LEDGER);
 db.run('UPDATE attempt_log SET finished=?,outcome=?,detail=?,input_tokens=?,output_tokens=?,cost_usd=? WHERE task=? AND attempt=? AND finished IS NULL',
  [now.getTime(),outcome,detail.slice(0,300),usage?.input_tokens??0,usage?.output_tokens??0,usage?.cost_usd??null,task,attempt]);
 // Every end closes the ledger's row; only a result or a failure has an outcome there.
 db.run('UPDATE task_ledger SET finished=?,finished_day=?,outcome=? WHERE id=? AND finished IS NULL',[now.getTime(),localDay(now),outcome==='done'?'finished':outcome==='failed'?'failed':null,`${task}#${attempt}`]);
}
/**
 * At start: attempts a node before this one left open (it was killed, or stopped before they ended)
 * run no more. They are closed as handed back, so nothing counts them as running. Returns how many.
 */
export function closeLeftOpen(db:Database,now=new Date()){
 attempts(db);db.run(LEDGER);
 return db.transaction(()=>{
  const n=db.run("UPDATE attempt_log SET finished=?,outcome='yielded',detail='the node stopped before it ended' WHERE finished IS NULL",[now.getTime()]).changes;
  db.run('UPDATE task_ledger SET finished=?,finished_day=? WHERE finished IS NULL',[now.getTime(),localDay(now)]);
  return n;
 })();
}
export type Contribution={today:number,week:number,total:number};
/** Attempts that finished with a result: today, in the last 7 local days, and all time. */
export function contribution(db:Database,now=new Date()):Contribution{
 attempts(db);
 const since=(t:number)=>(db.query("SELECT COUNT(*) n FROM attempt_log WHERE outcome='done' AND finished>=?").get(t) as {n:number}).n;
 const day=new Date(now.getFullYear(),now.getMonth(),now.getDate());
 return {today:since(day.getTime()),week:since(new Date(day.getFullYear(),day.getMonth(),day.getDate()-6).getTime()),total:since(0)};
}
export type UsageTotals={today:Usage,total:Usage};
/** Tokens and cost of finished attempts: today (by start, local day) and all time; of one agent, or of all. */
export function usageTotals(db:Database,now=new Date(),agent?:AgentName):UsageTotals{
 attempts(db);
 const day=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
 const sum=(t:number)=>{const r=db.query("SELECT COALESCE(SUM(input_tokens),0) i,COALESCE(SUM(output_tokens),0) o,SUM(cost_usd) c FROM attempt_log WHERE started>=? AND (?2 IS NULL OR coalesce(agent,'claude')=?2)").get(t,agent??null) as {i:number,o:number,c:number|null};
  return {input_tokens:r.i,output_tokens:r.o,...r.c===null?{}:{cost_usd:r.c}}};
 return {today:sum(day),total:sum(0)};
}
const k=(n:number)=>n>=1e6?`${(n/1e6).toFixed(1)}M`:n>=1e3?`${(n/1e3).toFixed(1)}k`:String(n);
/** "12.3k in · 1.2k out · $0.42" */
export const describeUsage=(u:Usage)=>`${k(u.input_tokens)} in · ${k(u.output_tokens)} out${u.cost_usd!==undefined?` · $${u.cost_usd.toFixed(2)}`:''}`;
