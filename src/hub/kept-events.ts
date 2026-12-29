import {type Cond,type Rdb,type Where} from './rdb';

// Events the hub asks for again and again, kept in memory by what they are about: the history has no index, so each
// question to it goes over every event there is. The first question reads the history once; the next ones read the
// events since. A change to an event that was there (retention, a transaction undone) reads them anew.

type Row={seq:number,ts:number,type:string,subject:string,data:string};
type Kept<T>={rewrites:number,version:number,last:number,all:T[],by:Map<string,T[]>};
const kept=new WeakMap<Rdb,Map<string,Kept<unknown>>>();

/**
 * What `pick` takes of each event of these types (null: nothing), oldest first, and the same by subject. key names the
 * pick: one key, one pick. The lists are shared by those who ask: they never change them.
 */
export function keptEvents<T>(db:Rdb,key:string,types:string[],pick:(e:Row)=>T|null):{all:readonly T[],by:ReadonlyMap<string,readonly T[]>}{
 let mine=kept.get(db);
 if(!mine)kept.set(db,mine=new Map());
 let k=mine.get(key) as Kept<T>|undefined;
 const version=db.version('event'),rewrites=db.historyRewrites;
 if(k&&k.version===version)return k;
 if(!k||k.rewrites!==rewrites)mine.set(key,k={rewrites,version:-1,last:0,all:[],by:new Map()});
 const rows=db.historyAfter<Row>(k.last,types,['seq','ts','type','subject','data']);
 for(const r of rows){
  k.last=r.seq;
  const x=pick(r);
  if(x===null)continue;
  k.all.push(x);
  const of=k.by.get(r.subject);
  if(of)of.push(x);else k.by.set(r.subject,[x]);
 }
 // Without a new one of these types the next look still starts at the newest event there is.
 k.last=Math.max(k.last,db.newestEvent);k.version=version;
 return k;
}

const has=(c:Cond|undefined,op:string):c is Extract<Cond,{op:string}>=>typeof c==='object'&&c!==null&&(c as {op?:string}).op===op;
/**
 * The events where admits, when it is one type of a draft's (draft.*: few, and asked for with every draft) and says no
 * more than a subject, a key and a text its data has; null otherwise: the history is asked.
 */
export function draftEvents(db:Rdb,where:Where):Row[]|null{
 const {type,subject,data,seq,...rest}=where as Record<string,Cond|undefined>;
 if(typeof type!=='string'||!type.startsWith('draft.')||Object.keys(rest).length)return null;
 const text=data===undefined?'':has(data,'like')?/^%([^%_]*)%$/.exec(String((data as {v:unknown}).v))?.[1]:undefined;
 if(text===undefined)return null;
 if(subject!==undefined&&typeof subject!=='string'&&!has(subject,'ci'))return null;
 if(seq!==undefined&&!has(seq,'gt'))return null;
 const {all,by}=keptEvents(db,type,[type],e=>({seq:e.seq,ts:e.ts,type:e.type,subject:e.subject,data:e.data}));
 const any=has(subject,'ci')?String((subject as {v:unknown}).v).toLowerCase():null,after=seq===undefined?0:Number((seq as {v:unknown}).v);
 return (typeof subject==='string'?by.get(subject)??[]:all).filter(e=>e.seq>after&&(any===null||e.subject.toLowerCase()===any)&&e.data.includes(text));
}
