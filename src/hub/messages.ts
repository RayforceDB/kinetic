import type {Rdb} from './rdb';
import {isLeadKind} from '../shared/bus';

// Room messages by column (tables.ts, message): what reads rooms filters these and never parses the events'
// JSON. A row is written with its room.message event, in the same transaction (store.ts); the messages a hub
// had before this table are copied once as it starts (backfill).

export type MessageRow={seq:number,room:string,ts:number,kind:string,from_kind:string,from_login:string|null,from_name:string|null,from_task:number|null,
 from_scope:string|null,task:number|null,reply_to:number|null,passes:number|null,lead_until:number|null,for_lead:number,undecided:number,options:number,about:string|null,mentions:string};

const int=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)?v:null;
const str=(v:unknown)=>typeof v==='string'&&v?v:null;
/** The addresses a message names, lowercase: an array, an object's values, or one value. */
export const mentionList=(m:unknown):string[]=>(Array.isArray(m)?m:m!==null&&typeof m==='object'?Object.values(m):m==null||m===''?[]:[m])
 .filter((x):x is string=>typeof x==='string'&&x!=='').map(x=>x.replace(/^@/,'').toLowerCase());

/** A room.message event's row. */
export function messageRow(e:{seq:number,ts:number,subject:string,data:any}):MessageRow{
 const d=e.data??{},f=d.from??{};
 const names=mentionList(d.mentions);
 return {seq:e.seq,room:e.subject,ts:e.ts,kind:typeof d.kind==='string'?d.kind:'message',from_kind:String(f.kind??''),from_login:str(f.login),from_name:str(f.name),
  from_task:int(f.task),from_scope:str(f.scope),task:int(d.task),reply_to:int(d.reply_to),passes:int(d.passes),lead_until:int(d.lead_until),
  for_lead:isLeadKind(d.for)?1:0,undecided:d.undecided?1:0,options:Array.isArray(d.options)&&d.options.length?1:0,about:str(d.about),
  mentions:names.length?` ${names.join(' ')} `:' '};
}

/** Copies the messages a hub had before the table, once: nothing when the table has rows or there are none. */
export function backfill(db:Rdb,log:(line:Record<string,unknown>)=>void=()=>{}):number{
 if(db.count('message')>0||!db.exists('event',{type:'room.message'}))return 0;
 const rows=db.find<{seq:number,ts:number,subject:string,data:string}>('event',{type:'room.message'},{cols:['seq','ts','subject','data']})
  .map(r=>messageRow({...r,data:JSON.parse(r.data)}));
 // Outside the AOF and checkpointed at once: a crash before it leaves the table empty, and the next start copies again.
 db.load('message',rows);
 db.checkpoint();
 log({level:'info',job:'messages',backfilled:rows.length});
 return rows.length;
}
