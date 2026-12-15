import type {Database} from 'bun:sqlite';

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
 db:Database,
 now:()=>number,
 write<T>(fn:(emit:Emit)=>T):T,
 listen(fn:Listener):()=>void,
 since(seq:number,limit?:number,filter?:{types?:string[],subject?:string}):HubEvent[],
 head():number,
};

type Row={seq:number,ts:number,type:string,subject:string,data:string,public:number};
export const toEvent=(r:Row):HubEvent=>({seq:r.seq,ts:r.ts,type:r.type,subject:r.subject,data:JSON.parse(r.data),public:r.public===1});

export function store(db:Database,now:()=>number=Date.now,log:(line:Record<string,unknown>)=>void=()=>{}):Store{
 const listeners=new Set<Listener>();
 const insert=db.prepare<{seq:number},[number,string,string,string,number]>('INSERT INTO event (ts,type,subject,data,public) VALUES (?,?,?,?,?) RETURNING seq');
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
   try{result=db.transaction(()=>fn(emitter)).immediate()}
   catch(e){pending=[];throw e}
   finally{depth--}
   pending=[];
   queue.push(...mine);
   deliver();
   return result;
  },
  listen(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
  since(seq,limit=1000,filter={}){
   const types=filter.types?.length?` AND type IN (${filter.types.map(()=>'?').join(',')})`:'';
   const subject=filter.subject!==undefined?' AND subject=?':'';
   const args:(string|number)[]=[seq,...filter.types??[],...filter.subject!==undefined?[filter.subject]:[],limit];
   return db.query<Row,(string|number)[]>(`SELECT * FROM event WHERE seq>?${types}${subject} ORDER BY seq LIMIT ?`).all(...args).map(toEvent);
  },
  head:()=>db.query<{seq:number|null},[]>('SELECT max(seq) AS seq FROM event').get()!.seq??0,
 };
 function emitter(type:string,subject:string,data:unknown,isPublic=false):HubEvent{
  const ts=now(),text=JSON.stringify(data??{});
  const {seq}=insert.get(ts,type,subject,text,isPublic?1:0)!;
  const e={seq,ts,type,subject,data:JSON.parse(text),public:isPublic};
  pending.push(e);
  return e;
 }
}
