import {isNoPerson,isRoom,MESSAGE_KINDS} from '../shared/bus';
import {deriveChoices} from '../shared/choices';
import {messageRow,type MessageRow} from './messages';
import {itemOf,leadRoomOf,taskOf} from './room-names';

// One private room at a time. Supply its complete room.message + decision.recorded history
// (including unselected replies and copies), and message rows from the same offline snapshot.
// The caller must check scope, live consumers (e.g. task context), holds and authorisation;
// revalidate the whole snapshot before applying both sets atomically. No DB handles here.
export type RoomHistoryEvent={seq:number,ts:number,type:string,subject:string,public:number,data:string};
export type RoomHistory={room:{name:string,public:number,settled_at:number|null},events:readonly RoomHistoryEvent[],messages:readonly MessageRow[]};
export type RoomSelection={room:string,messages:readonly number[],decisions:readonly number[]};

const positive=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0;
function ids(ns:readonly number[]){
 if(!Array.isArray(ns)||new Set(ns).size!==ns.length||![...ns].every(positive))throw new Error('Invalid room selection');
 return new Set(ns);
}
function object(v:unknown):v is Record<string,unknown>{return !!v&&typeof v==='object'&&!Array.isArray(v)}
function decode(raw:string){
 let d:unknown;
 try{d=JSON.parse(raw)}catch{throw new Error('Invalid room history')}
 if(!object(d)||typeof d.text!=='string')throw new Error('Invalid room history');
 return d;
}
// Do not accidentally carry forward unknown free text, or strip operational fields. In
// particular, reports feed other tasks and the retention gate, and draft/hold questions
// have answers whose *words* are interpreted. Leave those, approvals and hub records alone.
const metadata=new Set(['from','kind','mentions','reply_to','for','task','lead_until','first','undecided']);
const content=new Set(['text','choice','options','derived','choices','attachments','attachment']);
function ordinary(d:Record<string,unknown>){
 if(!object(d.from)||d.from.name==='hub'||!['person','brain','lead','agent','advisor'].includes(String(d.from.kind))||
    !['message','question','answer','note','decision'].includes(String(d.kind??'message'))||
    Object.keys(d).some(k=>!metadata.has(k)&&!content.has(k)))throw new Error('Protected or unsupported message');
}
function redact(d:Record<string,unknown>){
 // Actual uploads are /f/ URLs in text (attachments.ts), NOT owned by the message.
 return {...Object.fromEntries(Object.entries(d).filter(([k])=>!content.has(k))),text:'[retired]'};
}

/** Logical replacement of selected event.data and corresponding full message rows. Not an
 * erasure receipt: unlinked quotations, notes, context excerpts, journals, uploaded files,
 * deliveries, backups and storage generations may still contain the original material. */
export function planRoomRetirement(history:RoomHistory,selection:RoomSelection){
 const {room,events,messages}=history,name=selection.room;
 const chosen=ids(selection.messages),decisions=ids(selection.decisions);
 if(!chosen.size||!isRoom(name)||room.name!==name||room.public!==0||
    !(leadRoomOf(name)||((itemOf(name)||taskOf(name)!==null)&&positive(room.settled_at))))throw new Error('Expected selected history in a private inactive room');
 const rows=new Map(messages.map(m=>[m.seq,m]));
 if(rows.size!==messages.length)throw new Error('Duplicate projection');
 const seen=new Set<number>(),answered=new Set<number>(),shared=new Set<number>();
 const linked=new Set<number>();
 const spoken=new Map<number,Record<string,unknown>>();
 const updates:{seq:number,data:string}[]=[],projections:MessageRow[]=[];
 for(const e of [...events].sort((a,b)=>a.seq-b.seq)){
  const {seq}=e;
  if(!positive(seq)||seen.has(seq)||e.subject!==name||e.public!==0)throw new Error('Invalid or shared history');
  seen.add(seq);
  const d=decode(e.data);
  if(e.type==='decision.recorded'){
   // One lead message can emit several decisions. Never infer consent from a matching
   // subject, date or excerpt, nor silently leave an indexed copy of a selected message.
   if(!positive(d.message)||!spoken.has(d.message)||chosen.has(d.message)!==decisions.has(seq))throw new Error('Expected exact linked decision selection');
   if(decisions.has(seq)){
    linked.add(d.message);
    if(!object(d.by)||Object.keys(d).some(k=>k!=='by'&&k!=='message'&&!content.has(k)))throw new Error('Unsupported decision');
    updates.push({seq,data:JSON.stringify(redact(d))});
   }
   continue;
  }
  if(e.type!=='room.message'||!MESSAGE_KINDS.some(k=>k===(d.kind??'message')))throw new Error('Unexpected room event');
  const row=rows.get(seq),expected=messageRow({...e,data:d});
  if(!row||Object.keys(expected).some(k=>row[k as keyof MessageRow]!==expected[k as keyof MessageRow]))throw new Error('Stale message projection');
  spoken.set(seq,d);
  for(const link of [d.copy_of,d.passes])if(link!==undefined){
   if(!positive(link))throw new Error('Invalid shared message');
   shared.add(link);shared.add(seq);
  }
  // Conservative subset of rooms.ts settles: a later explicit answer, never a
  // dismissal, commentary by the lead, or another participant's undecided reply.
  if(d.reply_to!==undefined){
   if(!positive(d.reply_to)||d.reply_to>=seq||!spoken.has(d.reply_to))throw new Error('Invalid reply');
   if(d.kind==='answer'&&!d.undecided&&object(d.from)&&typeof d.from.kind==='string'&&String(d.text).trim())answered.add(d.reply_to);
  }
  if(chosen.has(seq)){
   const data=redact(d);
   updates.push({seq,data:JSON.stringify(data)});
   projections.push(messageRow({...e,data}));
  }
 }
 if(rows.size!==spoken.size||projections.length!==chosen.size||updates.length!==chosen.size+decisions.size)throw new Error('Missing or wrong room selection');
 function eligible(seq:number){
  const d=spoken.get(seq)!;
  ordinary(d);
  if(d.kind==='decision'&&!linked.has(seq))throw new Error('Missing decision record');
  if(shared.has(seq))throw new Error('Copied or passed message');
  const legacyOptions=object(d.from)&&d.from.kind==='agent'&&Array.isArray(d.mentions)&&d.mentions.some(m=>!isNoPerson(m))&&deriveChoices(String(d.text));
  if((d.kind==='question'||d.options||d.derived||d.choices||legacyOptions)&&!answered.has(seq))throw new Error('Pending question');
 }
 for(const seq of chosen){
  eligible(seq);
  const parent=spoken.get(seq)!.reply_to;
  if(positive(parent))eligible(parent);
  else if(spoken.get(seq)!.kind==='answer')throw new Error('Unlinked answer');
 }
 return {events:updates,messages:projections};
}
