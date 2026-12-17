import type {Rdb} from './rdb';
import {startedOn} from './task-ledger';

// Contributor limits: when this computer takes new work, and how much per day. Only the local
// contributor sets them (kinetic limits). When active hours end, the node tells its hub it has no
// capacity and running agents hand their work back with its journal and changes. The daily cap
// only stops new work. No row means no limits.
export type Hours={start:number,end:number}; // minutes after local midnight; end may be before start
export type Limits={hours:Hours|null,daily:number|null};
export const MAX_DAILY=10000;

// One row, node_limits id 1 (tables.ts). Hours are both set or both not, whole minutes of the day
// and not the same; a daily cap is from 1 to MAX_DAILY, or none. write() refuses anything else.
const minute=(m:unknown)=>Number.isInteger(m)&&(m as number)>=0&&(m as number)<=1439;
function valid(l:Limits){
 if(l.hours&&(!minute(l.hours.start)||!minute(l.hours.end)||l.hours.start===l.hours.end))return false;
 return l.daily===null||(Number.isInteger(l.daily)&&l.daily>=1&&l.daily<=MAX_DAILY);
}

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

export function readLimits(db:Rdb):Limits{
 const row=db.get<{hours_start:number|null,hours_end:number|null,daily:number|null}>('node_limits',{},{cols:['hours_start','hours_end','daily']});
 if(!row)return {hours:null,daily:null};
 return {hours:row.hours_start===null||row.hours_end===null?null:{start:row.hours_start,end:row.hours_end},daily:row.daily};
}
export function setHours(db:Rdb,hours:Hours|null):Limits{return write(db,{hours})}
export function setDaily(db:Rdb,daily:number|null):Limits{
 if(daily!==null&&(!Number.isInteger(daily)||daily<0||daily>MAX_DAILY))throw Error('Invalid daily cap');
 return write(db,{daily:daily||null}); // 0 means no cap
}
// Rdb keeps whether a transaction is open to itself; a write here must commit on its own.
const inTransaction=(db:Rdb)=>db.inTransaction;
function write(db:Rdb,change:Partial<Limits>){
 if(inTransaction(db))throw Error('Independent commit required');
 db.tx(()=>{
  const next={...readLimits(db),...change};
  if(!valid(next))throw Error('Invalid limits');
  db.insert('node_limits',{id:1,hours_start:next.hours?.start??null,hours_end:next.hours?.end??null,daily:next.daily},{or:'replace'});
 });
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
export function limitState(db:Rdb,now=new Date()):LimitState{
 const {hours,daily}=readLimits(db);
 const inside=insideHours(hours,now),today=startedOn(db,now);
 const reason=!inside?'hours':daily&&today>=daily?'daily':undefined;
 return {hours,daily,inside,today,ok:!reason,...reason?{reason}:{}};
}

/** Lines for kinetic limits and kinetic status. */
export function describeLimits(s:LimitState):string[]{
 return [
  s.hours?`Active hours: ${formatHours(s.hours)} local · ${s.inside?'inside now':'outside now, taking no new work'}`:'Active hours: any time',
  s.daily?`Daily cap: ${s.today}/${s.daily} tasks started today${s.today>=s.daily?' · reached, taking no new work':''}`:`Daily cap: none · ${s.today} tasks started today`,
 ];
}
