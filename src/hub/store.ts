import {gt,oneOf,range,type Rdb,type Where} from './rdb';
import {messageRow} from './messages';
import {noteIdentity} from './project-identity';

// The event log (ARCHITECTURE.md). Every state change runs in write(), which
// records its events in the same transaction as the change (outbox pattern);
// listeners hear the events only after the commit, in seq order. A listener
// that writes again queues its events behind the ones being delivered, so
// delivery never nests and never reorders.

export type HubEvent={seq:number,ts:number,type:string,subject:string,data:any,public:boolean};
export type Listener=(e:HubEvent)=>void;
// What may quote an agent's workspace: why it failed, and the note it handed its task on with.
// Public events carry them only for those who see the task (board.ts, bus-server.ts); everyone else gets this view.
export function redact(e:HubEvent):HubEvent{
 if((e.type==='task.released'&&'detail' in (e.data??{}))||(e.type==='task.handoff'&&'note' in (e.data??{}))){
  const {detail:_d,note:_n,...data}=e.data;return {...e,data};
 }
 return e;
}
export type Emit=(type:string,subject:string,data:unknown,isPublic?:boolean)=>HubEvent;

export type Store={
 db:Rdb,
 now:()=>number,
 write<T>(fn:(emit:Emit)=>T):T,
 listen(fn:Listener):()=>void,
 // Hears each event as it is emitted, inside its write's transaction: what it writes commits with the event, and what it
 // throws undoes the whole write (an answer and the decision it records are one, drafts.ts).
 within(fn:Listener):()=>void,
 since(seq:number,limit?:number,filter?:{types?:string[],subject?:string}):HubEvent[],
 head():number,
};

type Row={seq:number,ts:number,type:string,subject:string,data:string,public:number};
export const toEvent=(r:Row):HubEvent=>({seq:r.seq,ts:r.ts,type:r.type,subject:r.subject,data:JSON.parse(r.data),public:r.public===1});

export function store(db:Rdb,now:()=>number=Date.now,log:(line:Record<string,unknown>)=>void=()=>{}):Store{
 const listeners=new Set<Listener>(),inside=new Set<Listener>();
 const queue:HubEvent[]=[];let delivering=false,depth=0,pending:HubEvent[]=[];
 const deliver=()=>{
  if(delivering)return;
  delivering=true;
  try{
   while(queue.length){
    const e=queue.shift()!;
    for(const l of [...listeners]){
     try{l(e)}catch(err){log({level:'error',event:e.type,error:String((err as Error)?.message??err).slice(0,300)})}
    }
   }
  }finally{delivering=false}
 };
 return {
  db,now,
  write<T>(fn:(emit:Emit)=>T):T{
   // Nested writes join the outer transaction; events go out after the outermost commits.
   if(depth>0)return fn(emitter);
   depth++;
   const mine:HubEvent[]=[];pending=mine;
   let result:T;
   try{result=db.tx(()=>fn(emitter))}
   catch(e){pending=[];throw e}
   finally{depth--}
   pending=[];
   queue.push(...mine);
   deliver();
   db.maybeCheckpoint();
   return result;
  },
  listen(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
  within(fn){inside.add(fn);return ()=>inside.delete(fn)},
  since(seq,limit=1000,filter={}){
   const where:Where={seq:gt(seq)};
   if(filter.types?.length)where.type=oneOf(filter.types);
   if(filter.subject!==undefined)where.subject=filter.subject;
   // The keys first, then only the rows they reach: read whole, every event after seq would be brought into memory for its first few.
   const last=db.lastKey('event',where,'seq',limit);
   return last===null?[]:db.find<Row>('event',{...where,seq:range(seq,last)},{order:'seq'}).map(toEvent);
  },
  head:()=>db.num('(max (at $event \'seq))')??0,
 };
 function emitter(type:string,subject:string,data:unknown,isPublic=false):HubEvent{
  const ts=now(),text=JSON.stringify(data??{});
  const seq=db.insert('event',{ts,type,subject,data:text,public:isPublic?1:0}).id;
  const e={seq,ts,type,subject,data:JSON.parse(text),public:isPublic};
  // A room's message by column too (messages.ts), in the same transaction.
  if(type==='room.message')db.insert('message',messageRow(e));
  // A project's name, read by its key in the transaction that records it too (project-identity.ts).
  noteIdentity(db,e);
  pending.push(e);
  for(const l of [...inside])l(e);
  return e;
 }
}
