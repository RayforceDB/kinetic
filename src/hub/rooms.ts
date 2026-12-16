import {FOR_BRAIN,isMention,isRoom,MESSAGE_KINDS,type MessageKind} from '../shared/bus';
import type {Emit,HubEvent,Store} from './store';
import type {Access} from './access';
import {lead as defaultLead,mentionsLead,type HubScope,type Lead} from '../shared/lead';

// Chat rooms (ARCHITECTURE.md, Rooms). A message is a room.message event; its
// seq is its id. #lobby and one room per project are public; #task/ID is the
// task's thread, readable by operators, the brain, the maintainers of the task's
// repository and the contributors whose agents worked on the task (access.ts);
// rooms the owner or brain create may be either. Maintainers, operators and the
// brain decide approval requests.
// Mentions route messages: outside its own thread an agent sees only what
// mentions @agent:TASK or answers something it said.
// Someone always answers (recipients below): a message reaches the agents working
// now that it is meant for (the bus pushes it to their nodes), and one a person wrote
// that reaches no working agent and names no other person is for the brain: its
// event carries for:'brain'. So does anything that mentions the lead by its name, @NAME in any case
// (shared/lead.ts: Morsel unless the hub owner chose another). for:'brain' and a speaker of kind 'brain'
// are the protocol's words for the lead, not addresses: @brain, @coordinator, a token's name or a name the
// lead had before address a person of that login, if any, never the lead.

// A speaker of kind 'brain' carries its scope, from what the hub authenticated (shared/lead.ts, senderOrigin):
// the token's scope, or the hub's own notes and rules. Only scope 'brain' is the lead; never its name.
export type Speaker=
 |{kind:'agent',login:string|null,account:number|null,task:number,attempt:number,key:string}
 |{kind:'person',login:string,account:number|null,key:string}
 |{kind:'brain',name:string,scope:HubScope,key:string};
export type Reader={kind:'anonymous'}|Speaker;
export type Message={seq:number,ts:number,room:string,from:Record<string,unknown>,kind:MessageKind,text:string,mentions:string[],reply_to?:number,decision?:'approve'|'deny',for?:typeof FOR_BRAIN};
// A running attempt a message goes to: the task, the attempt and the node that runs it.
export type Recipient={task:number,attempt:number,node:string};
export type Post={kind?:MessageKind,mentions?:string[],reply_to?:number,decision?:'approve'|'deny'};
export class RoomError extends Error{constructor(readonly code:'not-found'|'denied'|'muted'|'busy'|'invalid',message:string){super(message)}}

export const textLimit=16*1024;
const perMinute=20,perRoomMinute=120;
export const taskRoom=(task:number)=>`#task/${task}`;
export const projectRoom=(repo:string)=>`#${repo}`;
export const taskOf=(room:string)=>{const m=/^#task\/(\d+)$/.exec(room);return m?Number(m[1]):null};
// Mentions written in the text count as well as those given. Text that shows source rather than
// addresses anyone is skipped: code blocks, `inline code` (a run of backticks closed by the next run
// of the same length on the line), > quoted lines, git trailers (Signed-off-by: …, Co-authored-by: …)
// and spans in matched quotes on one line ("…", '…', “…”, ‘…’: an opening quote follows no word
// character and precedes no space, a closing one follows no space and precedes no word character,
// so don't/it's/users' pair nothing; inline code next to a quote counts as text, not as space).
// Code blocks follow Markdown's blocks, measured in columns (a tab to the next multiple of 4) from
// the content of the list item a line belongs to (- * + or 1. 1) items; a line indented less than an
// item's content ends that item, except paragraph text straight after paragraph text, which
// continues it lazily: a fence, a > quote, a # heading or a thematic break ends the item there too.
// An empty item ends at a blank line, and straight after paragraph text in the same item only a
// bullet or 1. item with text after it opens one. After a heading, a thematic break or a setext
// underline the paragraph has ended, as after a blank line):
// - a ``` or ~~~ fence indented at most 3 columns past that content (a ``` line with a backtick after
//   it is not a fence), closed by a line of at least as many of the same character and nothing else,
//   indented at most 3 columns past the content the fence opened in; a line indented less than that
//   content first ends the fence unclosed (so a column-zero ``` does not close a fence opened in a
//   list item, it opens its own). Text indented further than 3 is not a fence;
// - indented code: a line indented 4 columns or more past that content that does not continue a
//   paragraph (it follows a blank line, code, a closed fence, a heading or a thematic break, or
//   opens the text), up to the next line indented less that is not blank. Straight after paragraph
//   text such a line is text.
// Quoted spans nest but never cross: a closing quote closes the latest open one of its kind and
// whatever opened after it, so in '…"…' the " is quoted and pairs with nothing later. Unmatched
// delimiters (and unclosed fences) skip nothing. Texts are at most 16 KiB (room.post, room.route and
// rooms.post check), and the work stays linear in the text anyway: a few passes over the lines and
// one over each line's characters. Only the mentions are worked out from this; the message keeps
// its text.
const isWord=(c:number)=>c>=48&&c<=57||c>=65&&c<=90||c>=97&&c<=122||c===95;
const isSpace=(c:number)=>c===32||c===9||c===13||c===10||c===12||c===11||c===0xa0;
// Each quote character's kind (0 ", 1 ', 2 “”, 3 ‘’; -1 for none) and each kind's opening and closing one.
const quoteKind=(c:number)=>c===0x22?0:c===0x27?1:c===0x201c||c===0x201d?2:c===0x2018||c===0x2019?3:-1;
const opens=[0x22,0x27,0x201c,0x2018],closes=[0x22,0x27,0x201d,0x2019];
// A fence run starting at i as one number: its length times 4, plus 2 for ~ (else `), plus 1 when
// nothing but spaces follows, so it may close a fence; 0 when no fence starts there.
const fenceAt=(text:string,i:number,b:number)=>{
 const ch=text.charCodeAt(i);if(i>=b||ch!==96&&ch!==126)return 0;
 let j=i;while(j<b&&text.charCodeAt(j)===ch)j++;
 if(j-i<3)return 0;
 let rest=j;while(rest<b&&isSpace(text.charCodeAt(rest)))rest++;
 if(ch===96){const t=text.indexOf('`',j);if(t>=0&&t<b)return 0}
 return (j-i)*4+(ch===126?2:0)+(rest===b?1:0);
};
// A list item's marker at i (- * + or up to 9 digits and . or ), then a space, a tab or the line's
// end): the index just past it, or -1.
const markerAt=(text:string,i:number,b:number)=>{
 let j=i;const ch=text.charCodeAt(i);
 if(ch===45||ch===42||ch===43)j++;
 else{while(j<b&&j-i<9&&text.charCodeAt(j)>=48&&text.charCodeAt(j)<=57)j++;if(j===i||j>=b||text.charCodeAt(j)!==46&&text.charCodeAt(j)!==41)return -1;j++}
 return j>=b||text.charCodeAt(j)===32||text.charCodeAt(j)===9||text.charCodeAt(j)===13?j:-1;
};
// A thematic break at i (three or more of one of - * _ and nothing else but spaces and tabs).
const breakAt=(text:string,i:number,b:number)=>{
 const ch=text.charCodeAt(i);if(i>=b||ch!==45&&ch!==42&&ch!==95)return false;
 let runs=0;for(let j=i;j<b;j++){const d=text.charCodeAt(j);if(d===ch)runs++;else if(!isSpace(d))return false}
 return runs>=3;
};
// A # heading at i (one to six #, then a space, a tab or the line's end).
const headingAt=(text:string,i:number,b:number)=>{
 let j=i;while(j<b&&j-i<7&&text.charCodeAt(j)===35)j++;
 return j>i&&j-i<=6&&(j>=b||isSpace(text.charCodeAt(j)));
};
// A setext heading's underline at i (= or - repeated, then only spaces and tabs).
const underlineAt=(text:string,i:number,b:number)=>{
 const ch=text.charCodeAt(i);if(i>=b||ch!==61&&ch!==45)return false;
 let j=i;while(j<b&&text.charCodeAt(j)===ch)j++;while(j<b&&isSpace(text.charCodeAt(j)))j++;
 return j===b;
};
const quoteLine=/[ \t]*>/y,trailerLine=/[ \t]*[A-Za-z]+(?:-[A-Za-z]+)*-by:/iy;
const startsLine=(re:RegExp,text:string,a:number)=>{re.lastIndex=a;return re.test(text)};
// A fence that found no closer, kept per content column and character so that later openers inside
// its reach are answered without reading those lines again: up to line end nothing closes a fence
// opened there, and lines/longest list the closing lines it passed (all shorter than its own run)
// with the longest at or after each.
type Missed={end:number,lines:Int32Array,longest:Int32Array,at:number};
// Which characters show source (non-zero), to be read as spaces. Each line is read a bounded number
// of times, apart from fences that find no closer: those read on to where the list item they opened
// in ends, which only lines indented at least that far keep going, and openers within reach of one
// that missed with the same column and character are answered from it, so the lines read stay within
// the text's indentation columns plus its lines. The extra memory is a byte per character, a few
// numbers per line and three per character of the longest line.
function source(text:string){
 const n=text.length,mask=new Uint8Array(n);
 const ends=(a:number)=>{const j=text.indexOf('\n',a);return j<0?n:j};
 let lines=0;for(let a=0;a<=n;a=ends(a)+1)lines++;
 // Per line: where it starts, its indentation in columns (-1 when blank), the next line that is not
 // blank, and as a closing fence line its run (as fenceAt, 0 when it cannot close).
 const start=new Int32Array(lines+1),col=new Int32Array(lines),next=new Int32Array(lines+1),close=new Int32Array(lines);
 const indent=(i:number,b:number,c:number)=>{for(;i<b;i++){const ch=text.charCodeAt(i);if(ch===32)c++;else if(ch===9)c+=4-c%4;else break}return [i,c] as const};
 for(let a=0,k=0;a<=n;a=ends(a)+1,k++){
  const b=ends(a),[i,c]=indent(a,b,0);start[k]=a;
  let r=i;while(r<b&&isSpace(text.charCodeAt(r)))r++;
  col[k]=r===b?-1:c;const f=fenceAt(text,i,b);close[k]=f&1?f:0;
 }
 start[lines]=n+1;next[lines]=lines;
 for(let k=lines-1;k>=0;k--)next[k]=col[k]<0?next[k+1]!:k;
 const missed=new Map<number,Missed>();
 // The line that closes a fence of run f opened on line k in content column base, or -1.
 const closer=(k:number,base:number,f:number)=>{
  const key=base*2+(f>>1&1),m=missed.get(key);
  if(m&&k<m.end){while(m.at<m.lines.length&&m.lines[m.at]!<=k)m.at++;if(m.at>=m.lines.length||m.longest[m.at]!<f>>2)return -1}
  const passed:number[]=[];
  let t=next[k+1]!;
  for(;t<lines;t=next[t+1]!){
   if(col[t]!<base)break;
   const c=close[t]!;
   if(c&&(c&2)===(f&2)&&col[t]!<=base+3){if(c>>2>=f>>2)return t;passed.push(t,c>>2)}
  }
  const ls=new Int32Array(passed.length/2),longest=new Int32Array(passed.length/2);
  for(let i=0;i<ls.length;i++){ls[i]=passed[2*i]!;longest[i]=passed[2*i+1]!}
  for(let i=ls.length-2;i>=0;i--)longest[i]=Math.max(longest[i]!,longest[i+1]!);
  missed.set(key,{end:t,lines:ls,longest,at:0});
  return -1;
 };
 // Content columns of the open list items, innermost last; para: the last line was paragraph text
 // (or a fence opener that found no closer, whose lines are read as text); lazy: it was paragraph
 // text that the next line may continue lazily, below the content of the items it is in; quote: that
 // text is in a > quote, which a line without > continues only as text, so a line that may not
 // interrupt a paragraph (a setext underline, an empty item, an ordered one not at 1) opens it.
 // bare: the line opened an item and nothing else, which a blank line straight after ends.
 const items:number[]=[];
 let para=false,lazy=false,quote=false,bare=false,work=new Int32Array(64);
 for(let k=0;k<lines;k++){
  const a=start[k]!,b=start[k+1]!-1,c=col[k]!;
  if(c<0){if(bare)items.pop();para=lazy=quote=bare=false;continue}
  let [p,pc]=indent(a,b,0);
  // Only paragraph text continues lazily: straight after it, a line indented less than an item's
  // content still ends that item when it opens a fence, a > quote, a # heading or a thematic break
  // (indented at most 3 past the content of the item it then belongs to). keep: the items whose
  // content the line reaches (contents grow inward, so a binary search).
  let keep=0;for(let hi=items.length;keep<hi;){const mid=(keep+hi)>>1;if(items[mid]!<=c)keep=mid+1;else hi=mid}
  const outer=c-(keep?items[keep-1]!:0)<=3,heading=outer&&(breakAt(text,p,b)||headingAt(text,p,b));
  if(!lazy||heading||outer&&(fenceAt(text,p,b)||text.charCodeAt(p)===62))items.length=keep;
  let base=items.at(-1)??0;
  // A heading or thematic break, or a setext underline straight after paragraph text in the same
  // item, is no paragraph: it opens no list item and the line after it may be indented code.
  const rule:boolean=heading||lazy&&!quote&&keep===items.length&&c-base<=3&&underlineAt(text,p,b);
  bare=false;
  if(!para&&c>=base+4){mask.fill(1,a,b);lazy=quote=false;continue}
  // List markers open items (and close deeper ones), each with the content after it; a thematic
  // break (* * *, - - -) opens none.
  const p0=p;
  // Straight after paragraph text in the same item, only a bullet or 1. with text after it is one.
  for(let m;!rule&&pc-base<=3&&(m=markerAt(text,p,b))>=0;){
   const mc=pc+m-p,[q,qc]=indent(m,b,mc);
   let r=q;while(r<b&&isSpace(text.charCodeAt(r)))r++;
   const empty=r>=b;
   if(p===p0&&lazy&&!quote&&keep===items.length&&(empty||m-p>1&&Number(text.slice(p,m-1))!==1))break;
   while(items.length&&items[items.length-1]!>pc)items.pop();
   const content=empty||qc-mc>4?mc+1:qc;
   items.push(content);base=content;
   bare=empty;
   if(empty||qc-mc>4)break;
   p=q;pc=qc;
  }
  const f=pc-base<=3?fenceAt(text,p,b):0,t=f?closer(k,base,f):-1;
  if(t>=0){mask.fill(1,a,start[t+1]!-1);k=t;para=lazy=quote=false;continue}
  para=!(bare||rule||p>p0&&(breakAt(text,p,b)||headingAt(text,p,b)));lazy=para&&!f;
  quote=text.charCodeAt(p)===62||quote&&lazy&&p===p0;
  if(startsLine(quoteLine,text,a)||startsLine(trailerLine,text,a)){mask.fill(1,a,b);continue}
  code(text,a,b,mask);
  if(work.length<3*(b-a)+1)work=new Int32Array(Math.max(3*(b-a)+1,work.length*2));
  quoted(text,a,b,mask,work);
 }
 return mask;
}
// Code spans: a run of backticks closes at the next run of the same length on the line; the runs in
// between are part of the code, so every run is read once.
function code(text:string,a:number,b:number,mask:Uint8Array){
 const last=new Map<number,number>();
 for(let i=a;i<b;){if(text.charCodeAt(i)!==96){i++;continue}let j=i;while(j<b&&text.charCodeAt(j)===96)j++;last.set(j-i,i);i=j}
 for(let i=a;i<b;){
  if(text.charCodeAt(i)!==96){i++;continue}
  let j=i;while(j<b&&text.charCodeAt(j)===96)j++;
  const len=j-i;
  if(last.get(len)!>i){
   for(let x=j;;){
    while(text.charCodeAt(x)!==96)x++;
    let y=x;while(y<b&&text.charCodeAt(y)===96)y++;
    if(y-x===len){mask.fill(1,i,y);j=y;break}
    x=y;
   }
  }
  i=j;
 }
}
// Quoted spans, outside code, in one pass over the line for all kinds of quote. Open quotes wait on
// one stack, each linked to the previous open one of its kind; a closing quote takes the latest open
// one of its kind and drops those above it (opened inside the span, so they are quoted text), so
// spans nest and never cross and each open quote is pushed and dropped once. A span adds one at its
// start and takes one away after its end, and a running sum marks what is inside any span. work
// holds, per character of the line, the stack's positions, its links and these counts. Code reads as
// text (character 0: neither space nor word), so "`x`" is a quoted span.
function quoted(text:string,a:number,b:number,mask:Uint8Array,work:Int32Array){
 const c=(i:number)=>i<a||i>=b?32:mask[i]?0:text.charCodeAt(i);
 const len=b-a,pos=0,link=len,count=2*len;
 work.fill(0,count,count+len+1);
 const latest=[-1,-1,-1,-1];
 let top=0,any=false;
 for(let i=a;i<b;i++){
  const q=c(i),k=quoteKind(q);
  if(k<0)continue;
  if(q===closes[k]&&latest[k]!>=0&&!isSpace(c(i-1))&&!isWord(c(i+1))){
   const d=latest[k]!,from=work[pos+d]!;
   while(top>d){top--;latest[quoteKind(text.charCodeAt(work[pos+top]!))]=work[link+top]!}
   work[count+from-a]!++;work[count+i-a+1]!--;any=true;continue;
  }
  if(q===opens[k]&&!isWord(c(i-1))&&!isSpace(c(i+1))){work[pos+top]=i;work[link+top]=latest[k]!;latest[k]=top++}
 }
 if(any)for(let i=a,sum=0;i<b;i++){sum+=work[count+i-a]!;if(sum>0)mask[i]!|=2}
}
const mention=/@(brain|agent:\d{1,15}|[A-Za-z0-9-]{1,39})(?![\w-])/y;
export const mentionsIn=(text:string)=>{
 const mask=source(text),found:string[]=[];
 for(let i=text.indexOf('@');i>=0;i=text.indexOf('@',i+1)){
  if(mask[i]||i>0&&!mask[i-1]&&/[\w@/]/.test(text[i-1]!))continue;
  // A mention is at most 40 characters; what follows it is read as a space when it shows source.
  let j=i+1;while(j<text.length&&j<i+42&&!mask[j])j++;
  mention.lastIndex=0;
  const m=mention.exec(text.slice(i,j)+(j<text.length&&!mask[j]?text[j]:' '));
  if(m&&isMention(m[1]!))found.push(m[1]!);
 }
 return found;
};

export function createRoom(emit:Emit,store:Store,name:string,isPublic:boolean,task?:number){
 const r=store.db.run('INSERT INTO room (name,public,task,created_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING',[name,isPublic?1:0,task??null,store.now()]);
 if(r.changes)emit('room.created',name,{public:isPublic},isPublic);
 return r.changes>0;
}
export const toMessage=(e:HubEvent):Message=>({seq:e.seq,ts:e.ts,room:e.subject,from:e.data.from,kind:e.data.kind??'message',text:e.data.text,mentions:e.data.mentions??[],
 ...e.data.reply_to!==undefined?{reply_to:e.data.reply_to}:{},...e.data.decision?{decision:e.data.decision}:{},...e.data.for===FOR_BRAIN?{for:FOR_BRAIN}:{}});

export function rooms(store:Store,onApproval?:(task:number,request:number,decision:'approve'|'deny')=>void,access?:Access,lead:Lead=defaultLead()){
 const {db}=store;
 const recent=new Map<string,number[]>();
 const deliverers=new Set<(m:Message,to:Recipient[])=>void>();
 const room=(name:string)=>db.query<{name:string,public:number,task:number|null},[string]>('SELECT name,public,task FROM room WHERE name=?').get(name);
 const worked=(task:number,account:number|null)=>account!==null&&!!db.query('SELECT 1 FROM attempt WHERE task=? AND account=?').get(task,account);
 const message=(seq:number)=>{const e=store.since(seq-1,1)[0];return e&&e.seq===seq&&e.type==='room.message'?toMessage(e):null};
 // The attempt running a task now, if one is.
 const live=(task:number):Recipient|null=>db.query<Recipient,[number]>('SELECT task,n AS attempt,node FROM attempt WHERE task=? AND outcome IS NULL').get(task)??null;

 // Who a message is for. agents: the running attempts it goes to now (the bus pushes it to their
 // nodes); brain: whether the brain is the one to answer it (its event has for:'brain').
 // - An agent gets what mentions @agent:TASK, what answers something it said, and what a person or
 //   the brain writes in its own task thread (not notes or approval replies: the approval tool has
 //   those). A person's message reaches it only if that person may read the task's thread.
 // - The brain (the lead) gets what mentions the lead's name, and what a person writes that reaches no
 //   working agent and is not addressed to another person (a mention, or an answer to a person).
 function recipients(m:Pick<Message,'room'|'from'|'kind'|'mentions'|'reply_to'>,sender?:Speaker,replied?:Message|null):{agents:Recipient[],brain:boolean}{
  const from=m.from as {kind?:string,task?:number};
  const self=from.kind==='agent'?from.task:undefined;
  const r=replied!==undefined?replied:m.reply_to!==undefined?message(m.reply_to):null;
  const out=new Map<number,Recipient>();
  const add=(task:number)=>{
   if(task===self||out.has(task))return;
   const a=live(task);if(!a)return;
   // Whoever may not read the task's thread does not get to talk into its agent.
   if(sender?.kind==='person'&&!(access?access.seesTask(sender,task):worked(task,sender.account)))return;
   out.set(task,a);
  };
  if(m.kind!=='approval.reply'){
   for(const x of m.mentions){const t=/^agent:(\d{1,15})$/.exec(x);if(t)add(Number(t[1]))}
   const rf=r?.from as {kind?:string,task?:unknown}|undefined;
   if(rf?.kind==='agent'&&typeof rf.task==='number')add(rf.task);
   const own=taskOf(m.room);
   if(own!==null&&m.kind!=='note'&&(from.kind==='person'||from.kind==='brain'))add(own);
  }
  const agents=[...out.values()];
  if(from.kind==='brain')return {agents,brain:false};
  if(m.mentions.some(x=>mentionsLead(x,lead)))return {agents,brain:true};
  if(from.kind!=='person'||agents.length||!['message','question','answer'].includes(m.kind))return {agents,brain:false};
  if(m.mentions.some(x=>!x.startsWith('agent:')))return {agents,brain:false};
  if(r&&(r.from as {kind?:string}).kind==='person')return {agents,brain:false};
  return {agents,brain:true};
 }

 function canRead(who:Reader,name:string):boolean{
  const r=room(name);
  if(!r)return false;
  if(r.public)return true;
  if(who.kind==='brain'||access?.operator(who))return true;
  const task=r.task??taskOf(name);
  if(task===null)return false;
  if(who.kind==='agent')return who.task===task;
  if(who.kind==='person')return access?access.seesTask(who,task):worked(task,who.account);
  return false;
 }
 // Whether a message reaches this reader: agents outside their thread only see what is meant for them.
 function routed(who:Reader,m:Message,own:Set<number>):boolean{
  if(who.kind!=='agent'||taskOf(m.room)===who.task)return true;
  return m.mentions.includes(`agent:${who.task}`)||(m.reply_to!==undefined&&own.has(m.reply_to))||(m.from.kind==='agent'&&m.from.task===who.task);
 }
 const ownSeqs=(who:Reader,name:string)=>new Set(who.kind!=='agent'?[]:db.query<{seq:number},[string,number]>(
  "SELECT seq FROM event WHERE subject=? AND type='room.message' AND json_extract(data,'$.from.task')=?").all(name,who.task).map(r=>r.seq));
 const muted=(who:Speaker)=>{
  const names=who.kind==='brain'?[who.name]:who.login?[who.login.toLowerCase()]:[];
  return names.some(n=>db.query('SELECT 1 FROM mute WHERE lower(who)=lower(?)').get(n));
 };
 const from=(who:Speaker):Record<string,unknown>=>who.kind==='agent'?{kind:'agent',...who.login?{login:who.login}:{},task:who.task}
  :who.kind==='person'?{kind:'person',login:who.login}:{kind:'brain',name:who.name,scope:who.scope};
 function limited(key:string,max:number,t:number){
  const times=(recent.get(key)??[]).filter(x=>t-x<60_000);
  recent.set(key,times);
  return times.length>=max;
 }

 function post(who:Speaker,name:string,text:string,opts:Post={}):Message{
  const kind=opts.kind??'message';
  if(!isRoom(name))throw new RoomError('invalid','Invalid room name');
  if(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>textLimit)throw new RoomError('invalid',`Messages are 1 to ${textLimit} bytes`);
  if(!MESSAGE_KINDS.includes(kind))throw new RoomError('invalid','Unknown message kind');
  if(opts.mentions!==undefined&&(!Array.isArray(opts.mentions)||opts.mentions.length>16||!opts.mentions.every(isMention)))throw new RoomError('invalid',`Mentions are ${lead.name}, LOGIN or agent:TASK, at most 16`);
  if(!canRead(who,name))throw new RoomError(room(name)?'denied':'not-found',room(name)?'Not allowed in this room':'No such room');
  if(muted(who))throw new RoomError('muted','Muted by the hub owner');
  const replied=opts.reply_to!==undefined?message(opts.reply_to):null;
  if(opts.reply_to!==undefined&&(!replied||replied.room!==name))throw new RoomError('invalid','reply_to is not a message in this room');
  if((kind==='answer'||kind==='approval.reply')&&!replied)throw new RoomError('invalid',`An ${kind} needs reply_to`);
  if(kind==='approval.reply'){
   const task=taskOf(name);
   if(who.kind!=='brain'&&!(who.kind==='person'&&task!==null&&access?.approves(who,task)))throw new RoomError('denied','Only maintainers of the project, operators and the brain decide approvals');
   if(replied!.kind!=='approval.request')throw new RoomError('invalid','reply_to is not an approval request');
   if(opts.decision!=='approve'&&opts.decision!=='deny')throw new RoomError('invalid','An approval reply has decision approve or deny');
   if(db.query("SELECT 1 FROM event WHERE subject=? AND type='room.message' AND json_extract(data,'$.kind')='approval.reply' AND json_extract(data,'$.reply_to')=?").get(name,replied!.seq))
    throw new RoomError('invalid','That request is already decided');
  }else if(opts.decision!==undefined)throw new RoomError('invalid','Only approval replies have a decision');
  if(kind==='approval.request'&&(who.kind!=='agent'||taskOf(name)!==who.task))throw new RoomError('denied','Agents ask for approval in their own task thread');
  const t=store.now();
  if(limited(who.key,perMinute,t))throw new RoomError('busy',`At most ${perMinute} messages a minute`);
  if(limited('room '+name,perRoomMinute,t))throw new RoomError('busy','This room is busy; try again in a minute');
  recent.get(who.key)!.push(t);recent.get('room '+name)!.push(t);
  if(recent.size>10000)for(const [k,v] of recent)if(!v.some(x=>t-x<60_000))recent.delete(k);
  const mentions=[...new Set([...opts.mentions??[],...mentionsIn(text)])].slice(0,16);
  const speaker=from(who);
  const route=recipients({room:name,from:speaker,kind,mentions,...opts.reply_to!==undefined?{reply_to:opts.reply_to}:{}},who,replied);
  const data={from:speaker,kind,text,mentions,...opts.reply_to!==undefined?{reply_to:opts.reply_to}:{},...opts.decision?{decision:opts.decision}:{},...route.brain?{for:FOR_BRAIN}:{}};
  const e=store.write(emit=>emit('room.message',name,data,room(name)!.public===1));
  const m=toMessage(e);
  if(route.agents.length)for(const f of deliverers)try{f(m,route.agents)}catch{}
  return m;
 }

 // Who a message would reach if this speaker posted it now (the board's composer); nothing is posted.
 function route(who:Speaker,name:string,text='',opts:Post={}){
  if(!isRoom(name))throw new RoomError('invalid','Invalid room name');
  if(!canRead(who,name))throw new RoomError(room(name)?'denied':'not-found',room(name)?'Not allowed in this room':'No such room');
  const replied=opts.reply_to!==undefined?message(opts.reply_to):null;
  const kind=opts.kind??(replied&&replied.kind==='question'?'answer':'message');
  const mentions=[...new Set([...opts.mentions??[],...mentionsIn(text)])].slice(0,16);
  const r=recipients({room:name,from:from(who),kind,mentions,...replied?{reply_to:replied.seq}:{}},who,replied);
  return {agents:r.agents.map(a=>a.task),brain:r.brain,mentions};
 }

 // newest: only the newest that many messages (people's reads; agents read in order).
 function read(who:Reader,name:string,since=0,limit=200,newest?:number):Message[]{
  if(!isRoom(name))throw new RoomError('invalid','Invalid room name');
  if(!canRead(who,name))throw new RoomError(room(name)?'denied':'not-found',room(name)?'Not allowed in this room':'No such room');
  if(newest!==undefined&&who.kind!=='agent'){
   const cut=db.query<{seq:number},[string,number,number]>("SELECT seq FROM event WHERE subject=? AND type='room.message' AND seq>? ORDER BY seq DESC LIMIT 1 OFFSET ?").get(name,since,newest-1);
   if(cut)since=cut.seq-1;
   limit=newest;
  }
  const own=ownSeqs(who,name),out:Message[]=[];
  let last=since;
  for(;;){
   const batch=store.since(last,1000,{types:['room.message'],subject:name});
   for(const e of batch){const m=toMessage(e);if(routed(who,m,own))out.push(m);if(out.length>=Math.min(Math.max(limit,1),1000))return out}
   if(batch.length<1000)return out;
   last=batch.at(-1)!.seq;
  }
 }

 function list(who:Reader){
  const all=db.query<{name:string,public:number,task:number|null,messages:number,last:number|null},[]>(`SELECT r.name,r.public,r.task,
   (SELECT COUNT(*) FROM event e WHERE e.subject=r.name AND e.type='room.message') AS messages,
   (SELECT max(seq) FROM event e WHERE e.subject=r.name AND e.type='room.message') AS last
   FROM room r ORDER BY r.name`).all();
  return all.filter(r=>r.public||who.kind==='brain'||access?.operator(who)||(who.kind==='agent'&&r.task===who.task)
   ||(who.kind==='person'&&r.task!==null&&(access?access.seesTask(who,r.task):worked(r.task,who.account))))
   .map(r=>({room:r.name,public:r.public===1,messages:r.messages,last:r.last}));
 }

 // Resolves with the first reply to `question`, or null after `waitMs` or when `stop` fires.
 function answer(question:number,name:string,waitMs:number,stop?:(e:HubEvent)=>boolean,kind?:MessageKind):Promise<Message|null>{
  return new Promise(resolve=>{
   let done=false;
   const fits=(m:Message)=>m.reply_to===question&&(!kind||m.kind===kind);
   const finish=(m:Message|null)=>{if(done)return;done=true;off();clearTimeout(timer);resolve(m)};
   const off=store.listen(e=>{
    if(e.type==='room.message'&&e.subject===name&&fits(toMessage(e)))finish(toMessage(e));
    else if(stop?.(e))finish(null);
   });
   const timer=setTimeout(()=>finish(null),waitMs);
   // A reply may already be in the log.
   for(const r of db.query<{seq:number},[string,number,number]>("SELECT seq FROM event WHERE subject=? AND type='room.message' AND seq>? AND json_extract(data,'$.reply_to')=?").all(name,question,question)){
    const m=message(r.seq);
    if(m&&fits(m)){finish(m);break}
   }
  });
 }

 // Approval requests nobody has answered yet, on tasks that are still live: the "waiting on you" list.
 function waiting(){
  return db.query<{seq:number,ts:number,room:string,data:string,task:number,repo:string,number:number,role:string,state:string},[]>(`
   SELECT e.seq,e.ts,e.subject AS room,e.data,t.id AS task,t.repo,t.number,t.role,t.state FROM event e JOIN room r ON r.name=e.subject JOIN task t ON t.id=r.task
   WHERE e.type='room.message' AND json_extract(e.data,'$.kind')='approval.request' AND t.state IN ('open','assigned','waiting')
    AND NOT EXISTS (SELECT 1 FROM event x WHERE x.subject=e.subject AND x.type='room.message' AND x.seq>e.seq
     AND json_extract(x.data,'$.kind')='approval.reply' AND json_extract(x.data,'$.reply_to')=e.seq)
   ORDER BY e.seq`).all().map(r=>{const d=JSON.parse(r.data);return {request:r.seq,ts:r.ts,room:r.room,task:r.task,repo:r.repo,number:r.number,role:r.role,state:r.state,from:d.from,text:d.text}});
 }

 if(onApproval)store.listen(e=>{
  if(e.type!=='room.message'||e.data.kind!=='approval.reply')return;
  const task=taskOf(e.subject);
  if(task!==null)onApproval(task,e.data.reply_to,e.data.decision);
 });

 return {lead,canRead,post,read,list,answer,room,waiting,message,recipients,live,route,
  /** Hears every message posted with the running attempts it goes to (the bus pushes it to their nodes). */
  onDeliver(f:(m:Message,to:Recipient[])=>void){deliverers.add(f);return ()=>{deliverers.delete(f)}},
  /** Pushes a message already in the log to running attempts (the coordinator's instructions to a working agent). */
  deliver(m:Message,to:Recipient[]){if(to.length)for(const f of deliverers)try{f(m,to)}catch{}},
  create:(name:string,isPublic:boolean)=>{
   if(!isRoom(name)||/^#task\//.test(name))throw new RoomError('invalid','Room names look like #name; #task/ID rooms are made with their task');
   return store.write(emit=>createRoom(emit,store,name,isPublic));
  },
 };
}
export type Rooms=ReturnType<typeof rooms>;
