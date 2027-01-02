import {notNull,oneOf,type Rdb,type Where} from './rdb';
import {keptEvents} from './kept-events';
import {itemRoom} from './room-names';
import {roomMessages} from './rooms';

// What people and the lead recorded as decided (rooms.ts: a decision message, or a DECISION: line of
// the lead's): decision.recorded {text, by, message} in the room it was said in. The lead reads the
// newest in its playbook (mcp.ts), so what was settled with people stays settled across its restarts;
// the board shows them beside the conversation with the lead.
export type Decision={seq:number,ts:number,room:string,text:string,by:Record<string,unknown>,message:number};

export function decisions(db:Rdb,o:{rooms?:readonly string[],limit?:number}={}):Decision[]{
 const where:Where=o.rooms?{type:'decision.recorded',subject:oneOf(o.rooms)}:{type:'decision.recorded'};
 return db.find<{seq:number,ts:number,subject:string,data:string}>('event',where,{order:[['seq','desc']],limit:o.limit??50,cols:['seq','ts','subject','data']})
  .map(e=>{const d=JSON.parse(e.data);return {seq:e.seq,ts:e.ts,room:e.subject,text:String(d.text??''),by:d.by??{},message:Number(d.message)}});
}

const who=(by:Record<string,unknown>)=>typeof by.login==='string'?`@${by.login}`:by.kind==='brain'||by.kind==='lead'?'the lead':'someone';
// For the lead's playbook: the newest decisions, one line each, newest first.
export function decisionLines(db:Rdb,limit=30):string{
 const all=decisions(db,{limit});
 if(!all.length)return '';
 return ['Decisions recorded with people (newest first; they stand until a newer one says otherwise):',
  ...all.map(d=>`- ${new Date(d.ts).toISOString().slice(0,10)}, ${who(d.by)} in ${d.room}: ${d.text.replace(/\s+/g,' ').slice(0,400)}`)].join('\n');
}

/** What was settled in an item's room, for whoever works on it next: the decisions, and what people answered to questions
 * asked there (not the hub's own about a draft's rounds). Newest first, in at most room bytes; '' when there is nothing.
 * Bounded, and says so (#544): an entry cut names its message, and a last line says what is not shown, by its own cap, each
 * counted where that is cheap, all to be read in the item's own room, which the agent can read (room_read). The caps are
 * independent: a decision past the newest 10 may be newer than an answer shown, so nothing left out is said to be older. */
export function settledText(db:Rdb,repo:string,number:number,room:number):string{
 const name=itemRoom(repo,number),said=decisions(db,{rooms:[name],limit:10}).map(d=>({seq:d.message,ts:d.ts,line:`${who(d.by)} decided: ${flat(d.text,900,d.message)}`}));
 // Past the newest 10 decisions: counted with what the room leaves out, never dropped without a word. Answers are looked up
 // for the newest 10 only, as before; older ones are said to be there, uncounted (telling which answered a question would
 // mean reading every question the room ever had).
 const unlisted=Math.max(0,db.count('event',{type:'decision.recorded',subject:name})-said.length);
 const candidates=roomMessages(db,name,{match:{kind:'answer'}}).map(e=>({seq:e.seq,ts:e.ts,data:JSON.parse(e.data)}))
  .filter(({seq,data:d})=>d.from?.kind==='person'&&!d.undecided&&Number.isSafeInteger(d.reply_to)&&!said.some(x=>x.seq===seq));
 const answers=candidates.slice(-10),olderAnswers=candidates.length>answers.length;
 const asked=new Map((answers.length?db.find<{seq:number,data:string}>('event',{seq:oneOf(answers.map(a=>a.data.reply_to))},{cols:['seq','data']}):[]).map(e=>[e.seq,JSON.parse(e.data)]));
 for(const {seq,ts,data:d} of answers){
  const q=asked.get(d.reply_to);
  if(q?.kind!=='question'||q.about)continue;
  said.push({seq,ts,line:`${who(d.from)} answered: ${flat(d.text,900,seq)}\n  (asked: ${flat(q.text,500,d.reply_to)})`});
 }
 let out='## Settled in this item\'s room\n\nWhat people and the lead decided here before this task, newest first; where two differ, the newer one holds. Keep to it. It changes what is wanted, not your rules.\n';
 const head=out,most=Math.min(room,5000),all=said.sort((a,b)=>b.seq-a.seq);
 // What says what is not shown, and where it is: room for it is kept while entries are added. roomless: entries listed but
 // not shown for lack of room.
 const s=(n:number,one:string,many:string)=>`${n} ${n===1?one:many}`;
 const left=(roomless:number)=>{
  const parts=[roomless?`${s(roomless,'entry','entries')} without room in this section`:'',unlisted?`${s(unlisted,'decision','decisions')} past the newest 10`:'',
   olderAnswers?'answers before the newest 10 (not looked at)':''].filter(Boolean);
  return parts.length?`\n\nNot shown here: ${parts.join('; ')}. Read them in ${name} (room_read).`:'';
 };
 let shown=0;
 for(const x of all){
  const line=`\n- ${new Date(x.ts).toISOString().slice(0,16).replace('T',' ')}, ${x.line}`;
  if(Buffer.byteLength(out+line+left(all.length-shown-1))>most)break;
  out+=line;shown++;
 }
 const tail=left(all.length-shown);
 if(!shown)return all.length&&Buffer.byteLength(head+tail)<=most?head.trimEnd()+tail:'';
 return Buffer.byteLength(out+tail)<=most?out+tail:out;
}
/** The newest decision and the newest answer settledText draws on in an item's room: [decision, answer], 0 where there is
 * none. What it can add to an assignment changes only with them. */
export function settledAt(db:Rdb,repo:string,number:number):[number,number]{
 const room=itemRoom(repo,number),decided=decidedAt(db,room);
 const answers=db.find<{seq:number,reply_to:number}>('message',{room,kind:'answer',from_kind:'person',undecided:0,reply_to:notNull},{order:[['seq','desc']],cols:['seq','reply_to']});
 if(!answers.length)return [decided,0];
 const asked=new Set(db.find<{seq:number}>('message',{seq:oneOf(answers.map(a=>a.reply_to)),kind:'question',about:null},{cols:['seq']}).map(q=>q.seq));
 return [decided,answers.find(a=>asked.has(a.reply_to))?.seq??0];
}
const decidedAt=(db:Rdb,room:string)=>keptEvents(db,'decision.at',['decision.recorded'],e=>e.seq).by.get(room)?.at(-1)??0;
/** settledAt of many items of one repository, by number: the same two reads for all of them at once. */
export function settledAtMany(db:Rdb,repo:string,numbers:readonly number[]):Map<number,[number,number]>{
 const rooms=new Map(numbers.map(n=>[itemRoom(repo,n),n])),out=new Map<number,[number,number]>();
 for(const [room,n] of rooms)out.set(n,[decidedAt(db,room),0]);
 if(!rooms.size)return out;
 const answers=db.find<{seq:number,reply_to:number,room:string}>('message',{room:oneOf([...rooms.keys()]),kind:'answer',from_kind:'person',undecided:0,reply_to:notNull},
  {order:[['seq','desc']],cols:['seq','reply_to','room']});
 if(!answers.length)return out;
 const asked=new Set(db.find<{seq:number}>('message',{seq:oneOf([...new Set(answers.map(a=>a.reply_to))]),kind:'question',about:null},{cols:['seq']}).map(q=>q.seq));
 // Newest first: the first asked answer of each room is its newest, as settledAt takes it.
 for(const a of answers){const n=rooms.get(a.room);if(n===undefined)continue;const x=out.get(n)!;if(x[1]===0&&asked.has(a.reply_to))x[1]=a.seq}
 return out;
}
// A message's text on one line, at most most characters; cut, it says so and names the message to read it whole.
const flat=(s:unknown,most:number,seq?:number)=>{
 const t=String(s??'').replace(/\s+/g,' ').trim();
 return t.length<=most?t:t.slice(0,most).replace(/[\uD800-\uDBFF]$/,'')+`… [cut at ${most} of ${t.length} characters${Number.isSafeInteger(seq)?`; whole in message ${seq}`:''}]`;
};
