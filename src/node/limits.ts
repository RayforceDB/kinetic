import type {Database} from 'bun:sqlite';
import {startedOn} from './task-ledger';

// Contributor limits: when this computer takes new work, and how much per day. Only the local
// operator sets them (kinetic limits). Outside them the node takes no new task and lookups are
// still answered. When active hours end, running stepped work is handed back with its checkpoints;
// other running tasks finish. The daily cap only stops new work. A missing table means no limits.
export type Hours={start:number,end:number}; // minutes after local midnight; end may be before start
export type Limits={hours:Hours|null,daily:number|null};
export const MAX_DAILY=10000;

const TABLE='CREATE TABLE IF NOT EXISTS node_limits(id INTEGER PRIMARY KEY CHECK(id=1),hours_start INTEGER,hours_end INTEGER,daily INTEGER,'+
 'CHECK((hours_start IS NULL)=(hours_end IS NULL)),CHECK(hours_start IS NULL OR (hours_start BETWEEN 0 AND 1439 AND hours_end BETWEEN 0 AND 1439 AND hours_start<>hours_end)),'+
 `CHECK(daily IS NULL OR daily BETWEEN 1 AND ${MAX_DAILY}))`;

const clock=(m:number)=>`${String(Math.floor(m/60)).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`;
export const formatHours=(h:Hours)=>`${clock(h.start)}-${clock(h.end)}`;

/** Parses "HH:MM-HH:MM" (24-hour, local time). The window may cross midnight; it may not be empty. */
export function parseHours(text:string):Hours{
 const m=/^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
 if(!m)throw Error('Active hours must look like 22:00-07:00 (24-hour local time)');
 const start=Number(m[1])*60+Number(m[2]),end=Number(m[3])*60+Number(m[4]);
 if(start===end)throw Error('Active hours must start and end at different times');
 return {start,end};
}
/** Parses a daily cap: a whole number up to MAX_DAILY. 0 means no cap. */
export function parseDaily(text:string):number{
 if(!/^(0|[1-9]\d{0,4})$/.test(text)||Number(text)>MAX_DAILY)throw Error(`Daily cap must be a whole number up to ${MAX_DAILY} (0 or off: no cap)`);
 return Number(text);
}

export function readLimits(db:Database):Limits{
 let row:{hours_start:number|null,hours_end:number|null,daily:number|null}|null;
 try{row=db.query('SELECT hours_start,hours_end,daily FROM node_limits').get() as typeof row}
 catch(e){if(/no such table/.test(String((e as Error)?.message)))return {hours:null,daily:null};throw e}
 if(!row)return {hours:null,daily:null};
 return {hours:row.hours_start===null||row.hours_end===null?null:{start:row.hours_start,end:row.hours_end},daily:row.daily};
}
export function setHours(db:Database,hours:Hours|null):Limits{return write(db,{hours})}
export function setDaily(db:Database,daily:number|null):Limits{
 if(daily!==null&&(!Number.isInteger(daily)||daily<0||daily>MAX_DAILY))throw Error('Invalid daily cap');
 return write(db,{daily:daily||null}); // 0 means no cap
}
function write(db:Database,change:Partial<Limits>){
 if(db.inTransaction)throw Error('Independent commit required');
 db.run('PRAGMA busy_timeout=2000');
 db.transaction(()=>{
  db.run(TABLE);
  const next={...readLimits(db),...change};
  db.run('INSERT OR REPLACE INTO node_limits(id,hours_start,hours_end,daily) VALUES(1,?,?,?)',[next.hours?.start??null,next.hours?.end??null,next.daily]);
 }).immediate();
 return readLimits(db);
}

/** Whether local wall-clock time `now` is inside the window. Start is inclusive, end exclusive. */
export function insideHours(hours:Hours|null,now:Date){
 if(!hours)return true;
 const m=now.getHours()*60+now.getMinutes();
 return hours.start<hours.end?m>=hours.start&&m<hours.end:m>=hours.start||m<hours.end;
}

export type LimitState={hours:Hours|null,daily:number|null,inside:boolean,today:number,ok:boolean,reason?:'hours'|'daily'};
/** Whether a new task may start now, and why not. */
export function limitState(db:Database,now=new Date()):LimitState{
 const {hours,daily}=readLimits(db);
 const inside=insideHours(hours,now),today=startedOn(db,now);
 const reason=!inside?'hours':daily&&today>=daily?'daily':undefined;
 return {hours,daily,inside,today,ok:!reason,...reason?{reason}:{}};
}
export const allowsWork=(db:Database,now=new Date())=>limitState(db,now).ok;

/** Lines for kinetic limits and kinetic status. */
export function describeLimits(s:LimitState):string[]{
 return [
  s.hours?`Active hours: ${formatHours(s.hours)} local · ${s.inside?'inside now':'outside now, taking no new work'}`:'Active hours: any time',
  s.daily?`Daily cap: ${s.today}/${s.daily} tasks started today${s.today>=s.daily?' · reached, taking no new work':''}`:`Daily cap: none · ${s.today} tasks started today`,
 ];
}
