import {ge,raw,type Rdb} from './rdb';
import {limits as bus} from '../shared/bus';
import {insideHours,readLimits,type Hours} from './limits';
import {localDay,startedOn} from './task-ledger';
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
// One row, node_settings id 1 (tables.ts); agents is from 1 to MAX_AGENTS, which writeSettings checks.
// quota_until is from before agents.ts kept a block per agent; it is read there once.
export type Settings={enabled:boolean,agents:number,paused:boolean,background:boolean};

export function readSettings(db:Rdb):Settings{
 const r=db.get<{enabled:number,agents:number,paused:number,background:number}>('node_settings',{},{cols:['enabled','agents','paused','background']});
 return r?{enabled:!!r.enabled,agents:r.agents,paused:!!r.paused,background:!!r.background}:{enabled:false,agents:1,paused:false,background:true};
}
export function writeSettings(db:Rdb,change:Partial<Settings>):Settings{
 if(change.agents!==undefined&&(!Number.isInteger(change.agents)||change.agents<1||change.agents>MAX_AGENTS))throw Error(`Choose a number from 1 to ${MAX_AGENTS}`);
 db.tx(()=>{
  const s={...readSettings(db),...change};
  db.upsert('node_settings',{id:1,enabled:+s.enabled,agents:s.agents,paused:+s.paused,background:+s.background});
 });
 return readSettings(db);
}
export const parseAgents=(t:string)=>{const n=Number(t);if(!/^\d{1,2}$/.test(t)||n<1||n>MAX_AGENTS)throw Error(`Choose a number from 1 to ${MAX_AGENTS}`);return n};
// Resume also lifts quota blocks: the contributor knows best when their plans have room again.
export const pause=(db:Rdb)=>writeSettings(db,{paused:true});
export const resume=(db:Rdb)=>{clearQuotas(db);return writeSettings(db,{paused:false})};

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
export function want(db:Rdb,running=0,now=new Date()):Want{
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
 // Agents with limits of their own run no more than those together: claude=2 codex=1 is 3 at once, whatever the node's limit above it.
 const most=ceiling(s.agents,enabled.filter(a=>usable.includes(a.name)));
 if(!s.enabled)return w(0,'disabled');
 if(s.paused)return w(0,'paused');
 if(!enabled.length)return w(0,'none');
 if(!usable.length)return w(0,'quota');
 if(!insideHours(l.hours,now))return w(0,'hours');
 if(l.daily){const left=Math.max(0,l.daily-today);if(capped)return w(Math.min(most,running),'daily');return w(Math.min(most,running+left))}
 return w(most);
}
/** The most tasks these agents run at once: the node's limit, or less when each has a limit of its own. */
export function ceiling(total:number,agents:readonly {atOnce:number|null}[]):number{
 let sum=0;
 for(const a of agents){if(a.atOnce===null)return total;sum+=a.atOnce}
 return agents.length?Math.min(total,sum):total;
}
export const REASON:Record<Reason,string>={disabled:'not enabled',paused:'paused',none:'no agent enabled',quota:'every agent is out of quota',hours:'outside active hours',daily:'daily cap reached'};

// The attempts this node ran (attempt_log). Starts also go to task_ledger, which the daily cap counts.
// The agent column came later: null in logs from before, which were Claude Code's.
export type Outcome='done'|'yielded'|'failed'|'cancelled'|'handed-off';
export function recordStart(db:Rdb,a:{task:string,attempt:number,repo:string,kind:string,number:number,role:{name:string},title:string,continued:boolean,agent?:AgentName},now=new Date()){
 db.tx(()=>{
  db.insert('attempt_log',{task:a.task,attempt:a.attempt,repo:a.repo,kind:a.kind,number:a.number,role:a.role.name,title:a.title.slice(0,200),started:now.getTime(),continued:+a.continued,agent:a.agent??'claude'},{or:'ignore'});
  db.insert('task_ledger',{id:`${a.task}#${a.attempt}`,day:localDay(now),started:now.getTime(),role:a.role.name,repo:a.repo,number:a.number},{or:'ignore'});
 });
}
export type Usage={input_tokens:number,output_tokens:number,cost_usd?:number};
export function recordEnd(db:Rdb,task:string,attempt:number,outcome:Outcome,detail='',now=new Date(),usage?:Usage){
 db.update('attempt_log',{task,attempt,finished:null},
  {finished:now.getTime(),outcome,detail:detail.slice(0,300),input_tokens:usage?.input_tokens??0,output_tokens:usage?.output_tokens??0,cost_usd:usage?.cost_usd??null});
 // Every end closes the ledger's row; only a result or a failure has an outcome there.
 db.update('task_ledger',{id:`${task}#${attempt}`,finished:null},{finished:now.getTime(),finished_day:localDay(now),outcome:outcome==='done'?'finished':outcome==='failed'?'failed':null});
}
/**
 * At start: attempts a node before this one left open (it was killed, or stopped before they ended)
 * run no more. They are closed as handed back, so nothing counts them as running. Returns how many.
 */
export function closeLeftOpen(db:Rdb,now=new Date()){
 return db.tx(()=>{
  const n=db.update('attempt_log',{finished:null},{finished:now.getTime(),outcome:'yielded',detail:'the node stopped before it ended'});
  db.update('task_ledger',{finished:null},{finished:now.getTime(),finished_day:localDay(now)});
  return n;
 });
}
export type Contribution={today:number,week:number,total:number};
/** Attempts that finished with a result: today, in the last 7 local days, and all time. */
export function contribution(db:Rdb,now=new Date()):Contribution{
 const since=(t:number)=>db.count('attempt_log',{outcome:'done',finished:ge(t)});
 const day=new Date(now.getFullYear(),now.getMonth(),now.getDate());
 return {today:since(day.getTime()),week:since(new Date(day.getFullYear(),day.getMonth(),day.getDate()-6).getTime()),total:since(0)};
}
export type UsageTotals={today:Usage,total:Usage};
/** Tokens and cost of finished attempts: today (by start, local day) and all time; of one agent, or of all. */
export function usageTotals(db:Rdb,now=new Date(),agent?:AgentName):UsageTotals{
 const day=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();
 // An attempt without an agent is from before there was a choice: Claude Code's.
 const of=agent===undefined?{}:agent==='claude'?raw('(or (nil? agent) (== agent @a))',{a:agent}):{agent};
 const sum=(t:number)=>{
  let i=0,o=0,c:number|null=null;
  for(const r of db.find<{input_tokens:number,output_tokens:number,cost_usd:number|null}>('attempt_log',{...of,started:ge(t)},{cols:['input_tokens','output_tokens','cost_usd']})){
   i+=r.input_tokens;o+=r.output_tokens;if(r.cost_usd!==null)c=(c??0)+r.cost_usd;
  }
  return {input_tokens:i,output_tokens:o,...c===null?{}:{cost_usd:c}}};
 return {today:sum(day),total:sum(0)};
}
const k=(n:number)=>n>=1e6?`${(n/1e6).toFixed(1)}M`:n>=1e3?`${(n/1e3).toFixed(1)}k`:String(n);
/** "12.3k in · 1.2k out · $0.42" */
export const describeUsage=(u:Usage)=>`${k(u.input_tokens)} in · ${k(u.output_tokens)} out${u.cost_usd!==undefined?` · $${u.cost_usd.toFixed(2)}`:''}`;
