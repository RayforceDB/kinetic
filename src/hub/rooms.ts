import {ci,gt,like,oneOf,type Params,type Rdb,type Where} from './rdb';
import {isAddress,isAdvisorAddress,isLeadAddress,isLeadKind,isNoPerson,isMention,isRoom,LEAD_WIRE,MESSAGE_KINDS,type MessageKind} from '../shared/bus';
import {toEvent,type Emit,type HubEvent,type Store} from './store';
import type {Access} from './access';
import {tokenSender,type TokenScope} from './tokens';
import {CONTROL_ROOM,itemOf,leadRoomOf,reservedRoom,roomFor,roomOfTask,taskOf,taskRoom,type TaskRef} from './room-names';
import {addressesPerson,repliedTo,settling} from './settle';
import {asks,dispositionSaid,labelOf,picks} from './disposition';
import {deriveChoices,findChoice,isChoices,toChoices,type Choice} from '../shared/choices';
import {followUpsRoom} from './room-names';
export {CONTROL_ROOM,followUpsRoom,itemOf,itemRoom,leadRoom,leadRoomOf,projectRoom,roomFor,roomOfTask,roomsOfTask,taskOf,taskRoom} from './room-names';

// Chat rooms (ARCHITECTURE.md, Rooms). A message is a room.message event; its
// seq is its id. #lobby and one room per project are public. An issue or pull
// request has one room, #owner/repo/N, for all the work on it: each task's
// reports, notes and agents' messages there carry the task (task on the message).
// A subtask, and a task that had one before 1.2.0, keeps its own thread, #task/ID
// (room-names.ts). Both are readable by operators, the lead, the maintainers of
// the repository and the contributors whose agents worked on the item or task
// (access.ts); rooms the owner or the lead create may be either. Maintainers,
// operators and the lead decide approval requests. A task's or an item's room
// settles when its work is over (settle.ts): agents may no longer post there.
// Mentions route messages: outside its own room an agent sees only what
// mentions @agent:TASK or answers something it said. @operators and @maintainers
// address people by what they do (unread counts, "Needs you"; board.ts).
// Someone always answers (recipients below): a message reaches the agents working
// now that it is meant for (the bus pushes it to their nodes), and one a person wrote
// that reaches no working agent and names no other person is for the lead: its
// event carries for (LEAD_WIRE). So does anything that mentions @lead (or @brain, its name
// before 1.2.0: the hub suggests @lead where it is used). The lead is a role, filled by any
// lead token: a token's name is shown beside what it says and is never an address.
// On the wire the lead speaks as from.kind LEAD_WIRE ('brain' in 1.2, for 1.1 nodes and kits).
// A token's message also records which kind of token posted it (from.scope: 'lead' or 'operator'; the
// CLI posts as an operator) and, for a lead token with one, its GitHub login as it was then
// (from.github; tokens.ts), so the board shows the lead's avatar on what it said. Neither is an
// address: routing goes by from.kind as before. Hub notes ({kind LEAD_WIRE, name 'hub'}) have neither.

export type Speaker=
 |{kind:'agent',login:string|null,account:number|null,task:number,attempt:number,key:string}
 |{kind:'person',login:string,account:number|null,key:string}
 // scope: who a token speaks as when no token of that name records it (the CLI: operator).
 |{kind:'lead',name:string,key:string,scope?:TokenScope}
 // An advisor token (tokens.ts): what it says is an opinion, but for its approval replies; what it does, it does with the tools.
 |{kind:'advisor',name:string,key:string};
export type Reader={kind:'anonymous'}|Speaker;
// task: the task a message in an item's room belongs to (the board threads them). options: what a
// question offers to pick from; derived: the hub read them from the text (an agent on an older node
// wrote them out in prose). choice: the option an answer picks, by its label.
export type Message={seq:number,ts:number,room:string,from:Record<string,unknown>,kind:MessageKind,text:string,mentions:string[],reply_to?:number,decision?:'approve'|'deny',for?:typeof LEAD_WIRE,task?:number,
 options?:Choice[],derived?:true,choice?:string,lead_until?:number,first?:'advisor',passes?:number,copy_of?:number,about?:'rounds'|'refresh'|'disposition',undecided?:true};
// undecided: a reply to a question of the hub's about a draft, or to one the lead put to a person, by somebody who
// does not decide it: it is said in the room, and decides nothing.
// about: what a question of the hub's about a draft asks (drafts.ts). lead_until: a question an agent or the hub puts to @operators or @maintainers is the lead's first, until then
// (ms since the epoch): people get it on "Needs you" only when the lead has not answered it by then. passes: the
// question of that kind the lead puts to a person instead (ask {passes}); the person's answer answers both.
// A running attempt a message goes to: the task, the attempt and the node that runs it.
export type Recipient={task:number,attempt:number,node:string};
// A change to a live task (coordinator.ts, instruct and setContext): its note and the attempt it is for, when one runs.
// withheld: nobody was told, as what changed was not agreed for the writer at work (readiness.ts).
export type Noted={to?:Recipient,message?:HubEvent,withheld?:boolean};
export type Post={kind?:MessageKind,mentions?:string[],reply_to?:number,decision?:'approve'|'deny',task?:number,options?:(string|Choice)[],choice?:string,passes?:number,only?:boolean};
export class RoomError extends Error{constructor(readonly code:'not-found'|'denied'|'muted'|'busy'|'invalid',message:string){super(message)}}

export const textLimit=16*1024;
const perMinute=20,perRoomMinute=120;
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
const mention=/@(agent:\d{1,15}|[A-Za-z0-9-]{1,39})(?![\w-])/y;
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
 const r=store.db.insert('room',{name,public:isPublic?1:0,task:task??null,created_at:store.now()},{or:'ignore'});
 if(r.changes)emit('room.created',name,{public:isPublic},isPublic);
 return r.changes>0;
}
/** The lead's own follow-ups room of a project, made if needed (in a write); null when its name is no private room's: only one
 * the lead and the operators alone read will do, never a public one, a task's, or another in its stead. */
export function leadNotesRoom(emit:Emit,store:Store,repo:string):string|null{
 const room=followUpsRoom(repo);
 if(!isRoom(room))return null;
 createRoom(emit,store,room,false);
 const made=store.db.get<{public:number,task:number|null}>('room',{name:room},{cols:['public','task']});
 return made&&!made.public&&made.task===null?room:null;
}
// Makes a task's room if it is not there yet (in a write): its item's, or its own thread.
export function ensureRoom(emit:Emit,store:Store,t:TaskRef){
 const name=roomFor(store.db,t);
 createRoom(emit,store,name,false,name===taskRoom(t.id)?t.id:undefined);
 return name;
}
// Whether a message without options may have them read from its text: a question by anyone but the hub itself, or an agent's
// message to people. The lead and the advisor give options when they ask: a list in what they tell is no choice.
const asksPeople=(kind:unknown,mentions:unknown,from:unknown)=>(kind==='question'||kind==='message'||kind===undefined)
 &&!((from as {name?:unknown}|undefined)?.name==='hub'&&(from as {kind?:unknown}).kind!=='person')
 &&(kind==='question'||(from as {kind?:unknown}|undefined)?.kind==='agent'&&(Array.isArray(mentions)&&mentions.some(m=>typeof m==='string'&&!isNoPerson(m))));
/** Options a message's text lists, when it may have them (asksPeople) and has none of its own. */
export const derivedOptions=(kind:unknown,text:unknown,mentions:unknown,from:unknown):Choice[]|undefined=>
 asksPeople(kind,mentions,from)&&typeof text==='string'?deriveChoices(text):undefined;
/** The hub's own notes: its record of what it did and what it tells one agent or the lead. Not talk: a room is read without
 * them (read, board), and whom they are for gets them by the bus. An agent's report the hub kept as its own note is not one. */
export const isHubNote=(d:{from?:any,kind?:unknown,report?:unknown})=>d.kind==='note'&&isLeadKind(d.from?.kind)&&d.from.name==='hub'&&typeof d.report!=='number';
// Before 1.13.6 an agent's report was kept as the hub's note: it reads as what it is.
const saidBy=(d:any)=>typeof d.report==='number'&&d.from?.name==='hub'?{kind:'agent',task:d.report}:d.from;
export const toMessage=(e:HubEvent):Message=>{
 const own=e.data.derived===true?undefined:toChoices(e.data.options),derived=own?undefined:derivedOptions(e.data.kind,e.data.text,e.data.mentions,e.data.from);
 return {seq:e.seq,ts:e.ts,room:e.subject,from:saidBy(e.data),kind:e.data.kind??'message',text:e.data.text,mentions:e.data.mentions??[],
 ...typeof e.data.copy_of==='number'?{copy_of:e.data.copy_of}:{},
 ...e.data.reply_to!==undefined?{reply_to:e.data.reply_to}:{},...e.data.decision?{decision:e.data.decision}:{},...isLeadKind(e.data.for)?{for:LEAD_WIRE}:{},
 ...typeof e.data.task==='number'?{task:e.data.task}:{},...own?{options:own}:derived?{options:derived,derived:true as const}:{},
 ...typeof e.data.choice==='string'?{choice:e.data.choice}:{},...typeof e.data.lead_until==='number'?{lead_until:e.data.lead_until}:{},...e.data.first==='advisor'?{first:'advisor' as const}:{},...typeof e.data.passes==='number'?{passes:e.data.passes}:{},...e.data.about==='rounds'||e.data.about==='refresh'||e.data.about==='disposition'?{about:e.data.about}:{},...e.data.undecided===true?{undecided:true as const}:{}};
};
// What a question of the hub's to people carries while a lead listens (waitMs, else 0): the lead's first.
// Whether a question came to the lead first. One the lead puts to a person goes to the advisor first (first: advisor), under
// the same lead_until: until then it is on no person's list, unless the advisor passed it on.
const ledFirst=(q:Pick<Message,'lead_until'|'first'>)=>q.lead_until!==undefined&&q.first!=='advisor';
export const leadFirst=(waitMs:number,now:number)=>waitMs>0?{for:LEAD_WIRE,lead_until:now+waitMs}:{};
// Whether a question is still with the lead: its time is not over, or the lead put it to a person in its own words.
// One passed on that nobody answered for a day is people's again, as it was asked: whoever got the lead's may not be there.
export const passedMs=24*3600_000;
export const withLead=(db:Rdb,seq:number,room:string,until:unknown,now:number)=>typeof until==='number'&&(now<until
 ||roomMessages(db,room,{after:seq,since:now-passedMs,match:{passes:seq}}).length>0);
type EventRow={seq:number,ts:number,type:string,subject:string,data:string,public:number};
// A room's messages after a seq (and a time) whose data has these fields (dotted paths) with these values: the room's
// messages are picked first, their data read only then.
// What a match names, as the message table's columns (messages.ts).
const matchCols:Record<string,string>={reply_to:'reply_to',kind:'kind',passes:'passes','from.task':'from_task'};
export function roomMessages(db:Rdb,room:string,o:{after?:number,since?:number,match:Record<string,string|number>}):EventRow[]{
 const where:Where={room,seq:gt(o.after??0),...o.since!==undefined?{ts:gt(o.since)}:{}};
 for(const [path,v] of Object.entries(o.match)){
  const col=matchCols[path];
  if(!col)throw Error(`not a message column: ${path}`);
  where[col]=v;
 }
 // The message table's columns pick them; the events, by seq, carry what they say.
 const seqs=db.find<{seq:number}>('message',where,{cols:['seq']}).map(r=>r.seq);
 return seqs.length?db.find<EventRow>('event',{seq:oneOf(seqs)},{order:'seq',cols:['seq','ts','type','subject','data','public']}):[];
}
// The task a message is about: its tag, the agent that wrote it, or its thread's task.
export const taskOfMessage=(m:Pick<Message,'room'|'from'|'task'>):number|null=>m.task??(m.from.kind==='agent'&&typeof m.from.task==='number'?m.from.task:taskOf(m.room));

export function rooms(store:Store,onApproval?:(task:number,request:number,decision:string)=>void,access?:Access,o:{leadFirst?:()=>number,
 // How long the advisor has before a question reaches a person; 0 without one.
 advisorWait?:()=>number}={}){
 const {db}=store;
 const settle=settling(store);
 const recent=new Map<string,number[]>();
 // Rooms and speakers told that @brain is @lead now.
 const hinted=new Set<string>();
 const deliverers=new Set<(m:Message,to:Recipient[])=>boolean>();
 const room=(name:string)=>db.get<{name:string,public:number,task:number|null,settled_at:number|null}>('room',{name},{cols:['name','public','task','settled_at']});
 // #task/ID of a task that talks in its item's room (an older node names its room so) is that room.
 const resolve=(name:string)=>{const t=taskOf(name);return t!==null&&!room(name)&&db.exists('task',{id:t})?roomOfTask(db,t):name};
 const workedItem=(item:{repo:string,number:number},account:number|null)=>account!==null
  &&db.exists('attempt',{task:oneOf(db.find<{id:number}>('task',{repo:ci(item.repo),number:item.number},{cols:['id']}).map(t=>t.id)),account});
 // The item an agent's task is on.
 const itemOfTask=(task:number)=>{const t=db.get<{repo:string,number:number}>('task',{id:task},{cols:['repo','number']});return t?{repo:t.repo.toLowerCase(),number:t.number}:null};
 const sameItem=(a:{repo:string,number:number}|null,b:{repo:string,number:number}|null)=>!!a&&!!b&&a.repo===b.repo&&a.number===b.number;
 // The live tasks that talk in an item's room (not subtasks, not tasks with their own thread).
 const itemTasks=(item:{repo:string,number:number})=>{
  const ids=db.find<{id:number}>('task',{repo:ci(item.repo),number:item.number,parent:null,state:oneOf(['open','assigned','waiting'])},{order:'id',cols:['id']}).map(r=>r.id);
  const own=new Set(db.find<{name:string}>('room',{name:oneOf(ids.map(taskRoom))},{cols:['name']}).map(r=>r.name));
  return ids.filter(id=>!own.has(taskRoom(id)));
 };
 const worked=(task:number,account:number|null)=>account!==null&&db.exists('attempt',{task,account});
 const message=(seq:number)=>{const e=store.since(seq-1,1)[0];return e&&e.seq===seq&&e.type==='room.message'?toMessage(e):null};
 // The attempt running a task now, if one is.
 const live=(task:number):Recipient|null=>{const a=db.get<{task:number,n:number,node:string}>('attempt',{task,outcome:null},{cols:['task','n','node']});return a?{task:a.task,attempt:a.n,node:a.node}:null};
 // Who a message is for. agents: the running attempts it goes to now (the bus pushes it to their
 // nodes); lead: whether the lead is the one to answer it (its event has for, LEAD_WIRE).
 // - An agent gets what mentions @agent:TASK, what answers something it said, and what a person or
 //   the lead writes in its own task thread (not notes or approval replies: the approval tool has
 //   those). A person's message reaches it only if that person may read the task's thread.
 // - The lead gets what mentions it (@lead, or @brain), and what a person writes that reaches
 //   no working agent and is not addressed to another person (a mention, or an answer to a person).
 function recipients(m:Pick<Message,'room'|'from'|'kind'|'mentions'|'reply_to'|'task'>,sender?:Speaker,replied?:Message|null):{agents:Recipient[],lead:boolean}{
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
   const own=taskOf(m.room),item=itemOf(m.room),speaks=m.kind!=='note'&&(from.kind==='person'||isLeadKind(from.kind));
   if(own!==null&&speaks)add(own);
   // In an item's room a person or the lead speaks to the task the message is about (an answer to
   // something about it), else to every task working there now.
   if(item&&speaks){
    if(typeof m.task==='number')add(m.task);
    else if(!r)for(const t of itemTasks(item))add(t);
   }
  }
  // A decision is kept, not work for an agent; one a person records is for the lead to hear.
  if(m.kind==='decision')return {agents:[],lead:!isLeadKind(from.kind)};
  // A person's own conversation with the lead: everything they say there is for the lead.
  if(leadRoomOf(m.room)!==null&&from.kind==='person')return {agents:[],lead:true};
  // In the control room a person speaks to the lead, unless what they say is for the advisor alone (asksAdvisor has that).
  if(m.room===CONTROL_ROOM&&from.kind==='person')return {agents:[],lead:m.kind==='answer'||m.mentions.some(isLeadAddress)||!toldAdvisor({...m,from})};
  // The advisor speaks to the lead, who decides what an agent hears of it.
  if(from.kind==='advisor')return {agents:[],lead:m.kind!=='note'||m.mentions.some(isLeadAddress)};
  const agents=[...out.values()];
  if(isLeadKind(from.kind))return {agents,lead:false};
  if(m.mentions.some(isLeadAddress))return {agents,lead:true};
  if(from.kind!=='person'||agents.length||!['message','question','answer'].includes(m.kind))return {agents,lead:false};
  if(m.mentions.some(x=>!x.startsWith('agent:')))return {agents,lead:false};
  if(r&&(r.from as {kind?:string}).kind==='person')return {agents,lead:false};
  return {agents,lead:true};
 }

 // A person's conversation with the lead is made when they first open it or write in it.
 function ownLeadRoom(who:Reader,name:string){
  if(who.kind!=='person'||leadRoomOf(name)!==who.login.toLowerCase()||room(name))return;
  store.write(emit=>{createRoom(emit,store,name,false)});
 }
 // The control room is there from the start. The empty #advisor of 1.13.19 and 1.13.20, whose place it took, goes.
 store.write(emit=>{
  if(!room(CONTROL_ROOM))createRoom(emit,store,CONTROL_ROOM,false);
  if(room('#advisor')&&!db.exists('message',{room:'#advisor'}))db.delete('room',{name:'#advisor'});
 });
 function canRead(who:Reader,name:string):boolean{
  const r=room(name);
  if(!r)return false;
  if(r.public)return true;
  // The advisor: what the work is about, and any room it is asked in; never a person's own conversation with the lead.
  if(who.kind==='advisor')return name===CONTROL_ROOM||leadRoomOf(name)===null&&(itemOf(name)!==null||taskOf(name)!==null||db.exists('message',{room:name,mentions:like('% advisor %')}));
  if(who.kind==='lead'||access?.operator(who))return true;
  const lead=leadRoomOf(name);
  if(lead!==null)return who.kind==='person'&&who.login.toLowerCase()===lead;
  const item=itemOf(name);
  if(item){
   if(who.kind==='agent')return sameItem(itemOfTask(who.task),item);
   if(who.kind==='person')return access?access.seesItem(who,item.repo,item.number):workedItem(item,who.account);
   return false;
  }
  const task=r.task??taskOf(name);
  if(task===null)return false;
  if(who.kind==='agent')return who.task===task;
  if(who.kind==='person')return access?access.seesTask(who,task):worked(task,who.account);
  return false;
 }
 // Whether a message reaches this reader: agents outside their thread only see what is meant for them.
 function routed(who:Reader,m:Message,own:Set<number>,home=false):boolean{
  if(who.kind!=='agent'||home||taskOf(m.room)===who.task)return true;
  return m.mentions.includes(`agent:${who.task}`)||(m.reply_to!==undefined&&own.has(m.reply_to))||(m.from.kind==='agent'&&m.from.task===who.task);
 }
 const ownSeqs=(who:Reader,name:string)=>new Set(who.kind!=='agent'?[]:roomMessages(db,name,{match:{'from.task':who.task}}).map(r=>r.seq));
 const muted=(who:Speaker)=>{
  const names=who.kind==='lead'||who.kind==='advisor'?[who.name]:who.login?[who.login.toLowerCase()]:[];
  return names.some(n=>db.exists('mute',{who:ci(n)}));
 };
 const from=(who:Speaker):Record<string,unknown>=>who.kind==='agent'?{kind:'agent',...who.login?{login:who.login}:{},task:who.task}
  :who.kind==='person'?{kind:'person',login:who.login}:who.kind==='advisor'?{kind:'advisor',name:who.name}:{kind:LEAD_WIRE,name:who.name,...sender(who)};
 // A token's scope and its GitHub login now (a lead's only), read when it posts: a change applies to later messages.
 function sender(who:{name:string,key:string,scope?:TokenScope}):{scope?:TokenScope,github?:string}{
  const t=who.key.startsWith('t:')?tokenSender(db,who.name):null;
  const scope=t?.scope??who.scope;
  return {...scope?{scope}:{},...t?.github?{github:t.github}:{}};
 }
 function limited(key:string,max:number,t:number){
  const times=(recent.get(key)??[]).filter(x=>t-x<60_000);
  recent.set(key,times);
  return times.length>=max;
 }

 function post(who:Speaker,name:string,text:string,opts:Post={}):Message{
  let kind:MessageKind=opts.kind??'message';
  if(!isRoom(name))throw new RoomError('invalid','Invalid room name');
  if(opts.choice!==undefined&&(typeof opts.choice!=='string'||!opts.choice.trim()||kind!=='answer'))throw new RoomError('invalid','A choice is for an answer to a question with options');
  if(opts.choice!==undefined&&(text===undefined||text===null))text='';
  if(typeof text!=='string'||(!text.trim()&&opts.choice===undefined)||Buffer.byteLength(text)>textLimit)throw new RoomError('invalid',`Messages are 1 to ${textLimit} bytes`);
  if(!MESSAGE_KINDS.includes(kind))throw new RoomError('invalid','Unknown message kind');
  if(opts.mentions!==undefined&&(!Array.isArray(opts.mentions)||opts.mentions.length>16||!opts.mentions.every(isMention)))throw new RoomError('invalid','Mentions are lead, LOGIN, operators, maintainers or agent:TASK, at most 16');
  if(opts.options!==undefined&&(kind!=='question'||!isChoices(opts.options)))
   throw new RoomError('invalid','Options are for questions: 1 to 8, each a label of 1 to 200 characters (or {label, detail?, recommended?}: a detail of at most 2000, at most one recommended), labels different');
  // Written to #task/ID of a task that talks in its item's room: about that task, there.
  const alias=taskOf(name);
  name=resolve(name);
  if(alias!==null&&taskOf(name)===null&&opts.task===undefined)opts={...opts,task:alias};
  ownLeadRoom(who,name);
  if(who.kind==='advisor'&&kind!=='message'&&kind!=='note'&&kind!=='answer'&&kind!=='approval.reply'&&!(kind==='question'&&opts.passes!==undefined))throw new RoomError('denied','The advisor answers, says what it thinks and decides approvals; a question to a person goes through ask_person');
  if(kind==='decision'&&who.kind!=='person'&&who.kind!=='lead')throw new RoomError('denied','Decisions are recorded by people and the lead');
  if(!canRead(who,name))throw new RoomError(room(name)?'denied':'not-found',room(name)?'Not allowed in this room':'No such room');
  if(muted(who))throw new RoomError('muted','Muted by the hub owner');
  const replied=opts.reply_to!==undefined?message(opts.reply_to):null;
  if(opts.reply_to!==undefined&&(!replied||replied.room!==name))throw new RoomError('invalid','reply_to is not a message in this room');
  if(who.kind==='advisor'){
   if(replied?.kind==='question'&&!replied.mentions.some(isAdvisorAddress)&&!toldAdvisor(replied))throw new RoomError('denied','That question is not the advisor\'s to answer: tell the lead (@lead) what you think');
   if(kind==='answer'&&replied?.kind!=='question'&&!(replied&&toldAdvisor(replied)))throw new RoomError('invalid','An answer needs reply_to, a question to @advisor');
  }
  // Agents ask the lead, who consults the advisor where it helps: one place decides what an agent hears.
  if(who.kind==='agent'&&[...opts.mentions??[],...mentionsIn(text)].some(isAdvisorAddress))throw new RoomError('denied','Agents ask the lead (@lead), who consults the advisor');
  // Whether an option was picked, also where the lead's pick is kept in its text below.
  const chose=opts.choice!==undefined;
  if(who.kind==='lead'&&replied?.kind==='question'){
   // The lead's reply to a question that came to it first is its answer, also when it did not say so: whoever asked goes
   // on. Not once it passed the question on. About a draft's rounds it answers only what is its to decide (drafts.ts).
   if(kind==='message'&&ledFirst(replied)&&!roomMessages(db,name,{after:replied.seq,match:{passes:replied.seq}}).length)kind='answer';
   else if(kind==='answer'&&replied.about==='rounds'&&!ledFirst(replied)&&sender(who).scope==='lead'){
    // The option it picked stays in the text, so "No more rounds" with a reason is not read as a grant.
    kind='message';
    const picked=opts.choice!==undefined&&replied.options?findChoice(replied.options,opts.choice):undefined,more=text.trim();
    if(picked)text=!more||more.toLowerCase()===picked.label.toLowerCase()?picked.label:more.toLowerCase().startsWith(picked.label.toLowerCase())?more:`${picked.label}: ${more}`;
    if(Buffer.byteLength(text)>textLimit)throw new RoomError('invalid',`Messages are 1 to ${textLimit} bytes`);
    if(opts.choice!==undefined)opts={...opts,choice:undefined};
   }
   // What becomes of a draft after "No more rounds" is the lead's to decide whenever it does (disposition.ts).
   else if(kind==='message'&&replied.about==='disposition'&&dispositionSaid(undefined,text))kind='answer';
  }
  if((kind==='answer'||kind==='approval.reply')&&!replied)throw new RoomError('invalid',`An ${kind} needs reply_to`);
  // A choice is one of the question's options (its own, or those read from its text); the answer's
  // text says it too, for whoever reads only text (an agent on an older node).
  let choice:string|undefined;
  if(opts.choice!==undefined){
   const picked=replied?.options?findChoice(replied.options,opts.choice):undefined;
   if(!picked)throw new RoomError('invalid',replied?.options?`choice is not one of the options: ${replied.options.map(o=>o.label).join(', ')}`:'That message has no options to choose from');
   choice=picked.label;
   const more=text.trim();
   text=!more||more.toLowerCase()===choice.toLowerCase()?choice:more.toLowerCase().startsWith(choice.toLowerCase())?more:`${choice}: ${more}`;
   if(Buffer.byteLength(text)>textLimit)throw new RoomError('invalid',`Messages are 1 to ${textLimit} bytes`);
  }
  // A question is for whom it was put to: a person or the advisor only named in its words is not asked.
  const mentions=[...new Set([...opts.mentions??[],...mentionsIn(text).filter(m=>!opts.only||isLeadAddress(m)||m.startsWith('agent:'))])].slice(0,16);
  // In the control room, where several speak, a reply to a person is for them: it counts as unread and is told to them.
  if(name===CONTROL_ROOM&&who.kind!=='person'&&replied){
   const to=(replied.from as {kind?:string,login?:string});
   if(to.kind==='person'&&to.login&&mentions.length<16&&!mentions.some(x=>x.toLowerCase()===to.login!.toLowerCase()))mentions.push(to.login);
  }
  // A settled room is history: agents no longer post there. The lead coordinates and may: its note stays
  // history (the room stays settled), its question to a person wakes it, as a person's message does (settle.ts).
  if(room(name)!.settled_at!==null&&who.kind==='agent')
   throw new RoomError('denied',`${name} has settled: the work there is over. Post in your own task's room (${roomOfTask(db,who.task)}), or in the project's room.`);
  if(kind==='approval.reply'){
   const task=replied?taskOfMessage(replied):taskOf(name);
   if(who.kind!=='lead'&&who.kind!=='advisor'&&!(who.kind==='person'&&task!==null&&access?.approves(who,task)))throw new RoomError('denied','Only maintainers of the project, operators, the lead and the advisor decide approvals');
   if(replied!.kind!=='approval.request')throw new RoomError('invalid','reply_to is not an approval request');
   if(opts.decision!=='approve'&&opts.decision!=='deny')throw new RoomError('invalid','An approval reply has decision approve or deny');
   if(roomMessages(db,name,{match:{kind:'approval.reply',reply_to:replied!.seq}}).length)
    throw new RoomError('invalid','That request is already decided');
  }else if(opts.decision!==undefined)throw new RoomError('invalid','Only approval replies have a decision');
  if(kind==='approval.request'&&(who.kind!=='agent'||roomOfTask(db,who.task)!==name))throw new RoomError('denied','Agents ask for approval in their own task\'s room');
  // In an item's room every message is about a task where one is known: an agent's own, one given,
  // or the one of the message it answers.
  let tag:number|undefined;
  if(itemOf(name)){
   if(who.kind==='agent')tag=who.task;
   else if(opts.task!==undefined)tag=opts.task;
   else if(replied){const t=taskOfMessage(replied);if(t!==null)tag=t}
  }
  const t=store.now();
  if(limited(who.key,perMinute,t))throw new RoomError('busy',`At most ${perMinute} messages a minute`);
  if(limited('room '+name,perRoomMinute,t))throw new RoomError('busy','This room is busy; try again in a minute');
  recent.get(who.key)!.push(t);recent.get('room '+name)!.push(t);
  if(recent.size>10000)for(const [k,v] of recent)if(!v.some(x=>t-x<60_000))recent.delete(k);
  const speaker=from(who);
  const route=recipients({room:name,from:speaker,kind,mentions,...opts.reply_to!==undefined?{reply_to:opts.reply_to}:{},...tag!==undefined?{task:tag}:{}},who,replied);
  const data={from:speaker,kind,text,mentions,...opts.reply_to!==undefined?{reply_to:opts.reply_to}:{},...opts.decision?{decision:opts.decision}:{},...route.lead?{for:LEAD_WIRE}:{},
   ...tag!==undefined?{task:tag}:{},...choice!==undefined?{choice}:{}};
  // Whoever reads a room may reply in it. What the hub asks about a draft, and what the lead put to a person, is decided
  // by a token of the lead or an operator, a maintainer of the project or an operator, or the person asked by name.
  if(replied?.kind==='question'&&(replied.about||replied.passes!==undefined)&&who.kind!=='lead'){
   const repo=itemOf(name)?.repo,named=who.kind==='person'&&!replied.about&&replied.mentions.some(x=>x.toLowerCase()===who.login.toLowerCase());
   // The advisor's opinion settles the lead's own question to it, never one of the hub's about a draft.
   const opinion=who.kind==='advisor'&&!replied.about&&replied.mentions.some(isAdvisorAddress);
   if(!opinion&&(who.kind!=='person'||access&&!named&&!(repo?access.maintains(who,repo):access.operator(who))))Object.assign(data,{undecided:true});
  }
  // A word under the question about a draft's rounds that asks something back ("One more round?") neither grants nor
  // refuses one (drafts.ts): it leaves the question open, unless an option was picked.
  if(replied?.kind==='question'&&replied.about==='rounds'&&!chose&&asks(text))Object.assign(data,{undecided:true});
  // A draft's decision is one of three (disposition.ts): a word that picks none leaves it open, whoever says it and of
  // whatever kind (a question back, a note), and the lead says why.
  const lead=(speaker as {scope?:unknown}).scope==='lead';
  if(replied?.kind==='question'&&replied.about==='disposition'){
   const said=kind==='answer'||kind==='message'?dispositionSaid(choice,text):null;
   // The lead's answer, or its word that names one of the three, that picks none is refused, so it never believes it decided.
   if(!said&&lead&&(opts.kind==='answer'||names(text)))throw new RoomError('invalid',`Nothing was recorded: that picks none of ${Object.values(labelOf).map(l=>`"${l}"`).join(', ')}, or asks back. Answer "LABEL: REASON", or pick the option with a reason; a reason may hold links`);
   if(!said)Object.assign(data,{undecided:true});
   else if(kind==='answer'&&!said.why&&lead)throw new RoomError('invalid',`Say why: "${labelOf[said.choice as keyof typeof labelOf]}: REASON". The reason is kept with the decision`);
  }
  // A person who meant to answer one of the hub's questions about a draft (an answer, or a word that names one of its
  // options) and decided nothing hears so under their word, so nobody believes it was recorded.
  const unheard=who.kind==='person'&&(data as {undecided?:boolean}).undecided===true&&(replied?.about==='disposition'||replied?.about==='rounds')
   &&(kind==='answer'||kind==='message')&&(opts.kind==='answer'||names(text,replied.options?.map(o=>o.label)));
  // Options: the asker's, or those its text lists (kept with the message, so everyone sees the same).
  const options=opts.options?toChoices(opts.options):derivedOptions(kind,text,mentions,speaker);
  if(options)Object.assign(data,{options},opts.options?{}:{derived:true});
  // An agent's question to people, by name too, is the lead's first (but a word back to a person it talks with); the lead's to people is the advisor's first, who answers it
  // or puts it to them (passes). Not in a person's own conversation with the lead or the control room, where the advisor reads it anyway.
  const people=mentions.filter(x=>!isNoPerson(x)).map(x=>x.toLowerCase());
  if(who.kind==='agent'&&(kind==='question'||options)&&people.length&&(replied?.from as {kind?:string}|undefined)?.kind!=='person')Object.assign(data,leadFirst(o.leadFirst?.()??0,t));
  const advises=who.kind==='lead'&&kind==='question'&&people.length&&leadRoomOf(name)===null&&name!==CONTROL_ROOM&&sender(who).scope==='lead'?o.advisorWait?.()??0:0;
  if(advises>0)Object.assign(data,{lead_until:t+advises,first:'advisor',mentions:[...mentions.slice(0,15).filter(x=>!isAdvisorAddress(x)),'advisor']});
  if(opts.passes!==undefined){
   const q=message(opts.passes);
   if(who.kind!=='lead'&&who.kind!=='advisor'||kind!=='question'||who.kind==='advisor'&&!people.length)throw new RoomError('denied','Only the lead or the advisor passes a question on, by asking a person');
   if(!q||q.room!==name||!(who.kind==='advisor'?toAdvisor(q):ledFirst(q)))throw new RoomError('invalid','passes is not a question to people in this room that came to you first');
   if(answered(name,q.seq))throw new RoomError('invalid','That question is answered');
   if(who.kind==='advisor'&&itemOf(name)){const about=taskOfMessage(q);if(about!==null)Object.assign(data,{task:about})}
   // What the hub asks about a draft is decided by its own options, whoever words it.
   Object.assign(data,{passes:q.seq},q.about?{about:q.about}:{},(q.about||!options)&&q.options?{options:q.options}:{});
  }
  const e=store.write(emit=>{
   const e=emit('room.message',name,data,room(name)!.public===1);
   // What is recorded as decided: a decision message, and each DECISION: line of the lead's (its kit
   // posts no decision kind of its own). Kept for the lead's playbook and the board (decisions.ts).
   const decided=kind==='decision'?[text.trim()]:who.kind==='lead'?[...text.matchAll(/^DECISION:[ \t]*(\S.*)$/gm)].map(x=>x[1]!.trim()):[];
   for(const d of decided)emit('decision.recorded',name,{text:d.slice(0,2000),by:speaker,message:e.seq},false);
   if(unheard&&who.kind==='person'){
    const repo=itemOf(name)?.repo,mayDecide=!access||replied!.mentions.some(x=>x.toLowerCase()===who.login.toLowerCase())||(repo?access.maintains(who,repo):access.operator(who));
    emit('room.message',name,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',reply_to:e.seq,mentions:[who.login],...tag!==undefined?{task:tag}:{},
     text:`@${who.login} nothing was recorded: ${mayDecide?`that picks none of ${(replied!.options??[]).map(o=>`"${o.label}"`).join(', ')}, or asks back. Pick one, or write "LABEL: REASON" (a reason may hold links)`
      :'only a maintainer of the project, an operator or the lead decides it'}. The question stays open.`},room(name)!.public===1);
   }
   // @brain reaches the lead in 1.2; the hub says once per room and speaker that it is @lead now.
   if(who.kind!=='lead'&&mentions.some(x=>x.toLowerCase()==='brain')&&!hinted.has(`${name} ${who.key}`)){
    hinted.add(`${name} ${who.key}`);
    if(hinted.size>10000)hinted.clear();
    emit('room.message',name,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',text:'@brain is now @lead: write @lead to reach the lead (@brain still reaches it in this release).',mentions:[],...tag!==undefined?{task:tag}:{}},room(name)!.public===1);
   }
   return e;
  });
  const m=toMessage(e);
  if(route.agents.length)for(const f of deliverers)try{f(m,route.agents)}catch{}
  return m;
 }

 // Whether a text begins with one of the labels (by default a draft's three decisions): it means to pick one.
 const names=(text:unknown,labels:string[]=Object.values(labelOf))=>{const t=String(text??'').trim().toLowerCase();return labels.some(l=>t.startsWith(l.toLowerCase()))};
 // Whether a reply m answers question q: an answer, or a person's plain word under one of the hub's questions about a draft
 // that names one of its options in so many words, which drafts.ts takes as their answer ("No more rounds", "Take it over: ...").
 // What else is said there ("Thanks.", a question back) answers nothing. One by somebody who does not decide it never does.
 const writes=(q:Pick<Message,'about'|'options'>,text:unknown)=>!!q.about&&!!q.options?.some(o=>picks(o.label,undefined,text)!==null);
 const settles=(q:Pick<Message,'about'|'options'>|null,m:any)=>m.undecided!==true&&(m.kind==='answer'||m.kind==='message'&&m.from?.kind==='person'&&!!q&&writes(q,m.text));
 const answered=(name:string,seq:number)=>{const q=message(seq);return roomMessages(db,name,{after:seq,match:{reply_to:seq}}).some(e=>settles(q,JSON.parse(e.data)))};
 // A person answered what the lead passed on: the same answer, in their name, to the question it came from. Also once that
 // is answered, when it asks what becomes of a draft, or they picked an option about one, by a click or in so many words:
 // whose answer holds is drafts.ts's to say. The copy is written in the write that keeps their answer (store.within), so what
 // it decides commits with the answer or neither does (drafts.ts); agents get it once that write committed.
 const copies=new Map<number,HubEvent>();
 store.listen(e=>{
  const c=e.type==='room.message'?copies.get(e.seq):undefined;
  if(!c)return;
  copies.delete(e.seq);
  // A write undone gives its numbers out again: only the copy itself is delivered.
  if(c.ts!==e.ts||JSON.stringify(c.data)!==JSON.stringify(e.data))return;
  const m=toMessage(e),q=message(e.data.reply_to);
  const to=q?recipients(m,undefined,q).agents:[];
  if(to.length)for(const f of deliverers)try{f(m,to)}catch{}
 });
 store.within(e=>{
  if(e.type!=='room.message'||!(e.data.kind==='answer'||e.data.kind==='message'&&e.data.from?.kind==='person')||e.data.undecided||e.data.from?.kind==='advisor'||typeof e.data.reply_to!=='number')return;
  const asked=message(e.data.reply_to),q=asked?.passes!==undefined?message(asked.passes):null;
  if(!q||q.about!=='disposition'&&!(q.about&&(typeof e.data.choice==='string'||writes(q,e.data.text)))&&answered(q.room,q.seq))return;
  const choice=typeof e.data.choice==='string'&&q.options?findChoice(q.options,e.data.choice)?.label:undefined,task=taskOfMessage(q);
  // One that picks none of a draft's three decisions leaves the question open there too.
  const none=q.about==='disposition'&&!dispositionSaid(choice,e.data.text);
  const copy=store.write(emit=>emit('room.message',q.room,{from:e.data.from,kind:'answer',text:e.data.text,mentions:[],copy_of:e.data.copy_of??e.seq,reply_to:q.seq,...choice!==undefined?{choice}:{},...task!==null&&itemOf(q.room)?{task}:{},...none?{undecided:true}:{}},room(q.room)?.public===1));
  if(copies.size>10000)copies.clear();
  copies.set(copy.seq,copy);
 });

 // Who a message would reach if this speaker posted it now (the board's composer); nothing is posted.
 function route(who:Speaker,name:string,text='',opts:Post={}){
  if(!isRoom(name))throw new RoomError('invalid','Invalid room name');
  const alias=taskOf(name);
  name=resolve(name);
  if(!canRead(who,name))throw new RoomError(room(name)?'denied':'not-found',room(name)?'Not allowed in this room':'No such room');
  const replied=opts.reply_to!==undefined?message(opts.reply_to):null;
  const kind=opts.kind??(replied&&replied.kind==='question'?'answer':'message');
  const mentions=[...new Set([...opts.mentions??[],...mentionsIn(text)])].slice(0,16);
  const tag=!itemOf(name)?undefined:opts.task!==undefined?opts.task:alias!==null&&taskOf(name)===null?alias:replied?taskOfMessage(replied)??undefined:undefined;
  const r=recipients({room:name,from:from(who),kind,mentions,...replied?{reply_to:replied.seq}:{},...tag!==undefined?{task:tag}:{}},who,replied);
  return {agents:r.agents.map(a=>a.task),lead:r.lead,mentions,settled:room(name)!.settled_at!==null};
 }

 // newest: only the newest that many messages (people's reads; agents read in order).
 // talk: without the hub's own notes, but those to this agent about its own task.
 function read(who:Reader,name:string,since=0,limit=200,newest?:number,talk=false):Message[]{
  if(!isRoom(name))throw new RoomError('invalid','Invalid room name');
  name=resolve(name);
  ownLeadRoom(who,name);
  if(!canRead(who,name))throw new RoomError(room(name)?'denied':'not-found',room(name)?'Not allowed in this room':'No such room');
  // An agent reads all of its own task's item room.
  const item=itemOf(name),home=who.kind==='agent'&&!!item&&sameItem(itemOfTask(who.task),item);
  // In an item's room only: elsewhere (follow-ups, proposals, a task's own thread) the hub's notes are what the room is for.
  if(!item)talk=false;
  if(newest!==undefined&&who.kind!=='agent'){
   const last=db.find<{seq:number,kind:string,from_name:string|null}>('message',{room:name,seq:gt(since)},{order:[['seq','desc']],limit:talk?1000:Math.max(1,newest),cols:['seq','kind','from_name']});
   const cut=(talk?last.filter(r=>r.kind!=='note'||r.from_name!=='hub'):last)[Math.max(0,newest-1)];
   if(cut)since=cut.seq-1;
   limit=newest;
  }
  const own=ownSeqs(who,name),out:Message[]=[];
  let last=since;
  for(;;){
   // The room's next messages by the message table, then their events by seq.
   const seqs=db.find<{seq:number}>('message',{room:name,seq:gt(last)},{order:'seq',limit:1000,cols:['seq']}).map(r=>r.seq);
   const batch=seqs.length?db.find<EventRow>('event',{seq:oneOf(seqs)},{order:'seq',cols:['seq','ts','type','subject','data','public']}).map(r=>toEvent(r)):[];
   for(const e of batch){const m=toMessage(e);if(talk&&isHubNote(e.data)&&!(who.kind==='agent'&&(m.task===who.task||m.mentions.includes(`agent:${who.task}`))))continue;if(routed(who,m,own,home))out.push(m);if(out.length>=Math.min(Math.max(limit,1),1000))return out}
   if(batch.length<1000)return out;
   last=batch.at(-1)!.seq;
  }
 }

 // Rooms this reader may read; settled ones only when asked (settled: true adds them).
 function list(who:Reader,opts:{settled?:boolean}={}){
  // Each room's messages: how many, and the newest.
  const counts=new Map(db.all<{subject:string,messages:number,last:number}>('(select {from: $event where: (== type @type) by: {subject: subject} messages: (count seq) last: (max seq)})',{type:'room.message'})
   .map(c=>[c.subject,c]));
  const all=db.find<{name:string,public:number,task:number|null,settled_at:number|null}>('room',{},{order:'name',cols:['name','public','task','settled_at']})
   .map(r=>({...r,messages:counts.get(r.name)?.messages??0,last:counts.get(r.name)?.last??null}));
  const mine=who.kind==='agent'?itemOfTask(who.task):null;
  const sees=(r:{name:string,public:number,task:number|null})=>{
   if(who.kind==='advisor')return canRead(who,r.name);
   if(r.public||who.kind==='lead'||access?.operator(who))return true;
   const item=itemOf(r.name);
   if(item)return who.kind==='agent'?sameItem(mine,item):who.kind==='person'&&(access?access.seesItem(who,item.repo,item.number):workedItem(item,who.account));
   return (who.kind==='agent'&&r.task===who.task)||(who.kind==='person'&&r.task!==null&&(access?access.seesTask(who,r.task):worked(r.task,who.account)));
  };
  return all.filter(r=>(opts.settled||r.settled_at===null)&&sees(r))
   .map(r=>({room:r.name,public:r.public===1,messages:r.messages,last:r.last,settled:r.settled_at!==null}));
 }

 // Resolves with the first reply to `question`, or null after `waitMs` or when `stop` fires.
 function answer(question:number,name:string,waitMs:number,stop?:(e:HubEvent)=>boolean,kind?:MessageKind):Promise<Message|null>{
  return new Promise(resolve=>{
   let done=false;
   const fits=(m:Message)=>m.reply_to===question&&!m.undecided&&(!kind||m.kind===kind);
   const finish=(m:Message|null)=>{if(done)return;done=true;off();clearTimeout(timer);resolve(m)};
   const off=store.listen(e=>{
    if(e.type==='room.message'&&e.subject===name&&fits(toMessage(e)))finish(toMessage(e));
    else if(stop?.(e))finish(null);
   });
   const timer=setTimeout(()=>finish(null),waitMs);
   // A reply may already be in the log.
   for(const r of roomMessages(db,name,{after:question,match:{reply_to:question}})){
    const m=toMessage(toEvent(r));
    if(fits(m)){finish(m);break}
   }
  });
 }

 // A question is answered, so whatever else the lead made of it for people is over: their lists lose it too.
 store.listen(e=>{
  if(e.type!=='room.message'||e.data.undecided||typeof e.data.reply_to!=='number')return;
  // A person's plain word that picks one of the options of the hub's question about a draft answers it as well (settles).
  if(!settles(message(e.data.reply_to),e.data))return;
  const all=roomMessages(db,e.subject,{match:{passes:e.data.reply_to}}).filter(r=>r.seq!==e.seq&&JSON.parse(r.data).kind==='question');
  const done=repliedTo(db,all.map(r=>({seq:r.seq,subject:r.subject})));
  const copies=all.filter(r=>!done.has(r.seq));
  if(copies.length)store.write(emit=>{for(const c of copies)emit('room.message',e.subject,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',text:`No answer is needed any more: message ${e.seq} answered it.`,mentions:[],reply_to:c.seq},room(e.subject)?.public===1)});
 });

 // Approval requests nobody has answered yet, on tasks that are still live: the "waiting on you" list.
 function waiting(){
  // The requests in rooms that are not public, then the replies to them, then their tasks.
  const rooms=new Map(db.find<{name:string,task:number|null}>('room',{public:0},{cols:['name','task']}).map(r=>[r.name,r]));
  // The message table's columns find them (messages.ts); only the open requests' events are read.
  const asked=db.find<{seq:number,ts:number,room:string}>('message',{kind:'approval.request',room:oneOf([...rooms.keys()])},{cols:['seq','ts','room']});
  const replies=asked.length?db.find<{seq:number,room:string,reply_to:number}>('message',{kind:'approval.reply',reply_to:oneOf(asked.map(r=>r.seq))},{cols:['seq','room','reply_to']}):[];
  const answered=new Set(replies.filter(x=>asked.some(r=>r.seq===x.reply_to&&r.room===x.room&&x.seq>r.seq)).map(x=>x.reply_to));
  const pending=asked.filter(r=>!answered.has(r.seq));
  const texts=new Map(pending.length?db.find<{seq:number,data:string}>('event',{seq:oneOf(pending.map(r=>r.seq))},{cols:['seq','data']}).map(e=>[e.seq,e.data]):[]);
  const requests=pending.map(r=>({...r,data:texts.get(r.seq)??'{}'}));
  const open=requests.map(r=>{const d=JSON.parse(r.data);return {...r,d,task:rooms.get(r.room)?.task??d.task??d.from?.task??null}});
  const tasks=new Map(db.find<{id:number,repo:string,number:number,role:string,state:string}>('task',
   {id:oneOf(open.flatMap(r=>typeof r.task==='number'?[r.task]:[])),state:oneOf(['open','assigned','waiting'])},{cols:['id','repo','number','role','state']}).map(t=>[t.id,t]));
  return open.flatMap(r=>{const t=tasks.get(r.task);return t?[{request:r.seq,ts:r.ts,room:r.room,task:t.id,repo:t.repo,number:t.number,role:t.role,state:t.state,from:r.d.from,text:r.d.text}]:[]});
 }

 // A decision resumes the task that asked; so does an answer to a question a task waits on (ask).
 if(onApproval)store.listen(e=>{
  if(e.type!=='room.message'||e.data.reply_to===undefined)return;
  if(e.data.kind==='approval.reply'){
   const task=typeof e.data.task==='number'?e.data.task:taskOf(e.subject);
   if(task!==null)onApproval(task,e.data.reply_to,e.data.decision);
  }else if(e.data.kind==='answer'){
   // The newest task.waiting on that request whose task still waits.
   const waits=db.all<{seq:number,subject:string}>(`(select {from: (select {from: $event where: (== type @type)}) where: (== (.json.get data "request") @request) seq: seq subject: subject})`,
    {type:'task.waiting',request:e.data.reply_to}).map(w=>({seq:w.seq,id:Number(w.subject)})).filter(w=>Number.isSafeInteger(w.id));
   const still=new Set(db.find<{id:number}>('task',{id:oneOf(waits.map(w=>w.id)),state:'waiting'},{cols:['id']}).map(t=>t.id));
   const w=waits.filter(x=>still.has(x.id)).sort((a,b)=>b.seq-a.seq)[0];
   if(w)onApproval(w.id,e.data.reply_to,'answered');
  }
 });

 // A question put to a person (room.ask, the ask and room_ask tools): who is a login, operators or
 // maintainers; options, what to pick from. The asker waits on it as on an approval where a task does.
 function ask(who:Speaker,name:string,to:string,text:string,o:{options?:(string|Choice)[],task?:number,passes?:number}={}):Message{
  const address=to.replace(/^@/,'');
  if(!isAddress(address))throw new RoomError('invalid','Ask a person: who is a login, operators or maintainers');
  if(o.task!==undefined&&resolve(name)!==roomOfTask(db,o.task))throw new RoomError('invalid',`Task ${o.task} talks in ${roomOfTask(db,o.task)}: ask there`);
  return post(who,name,text,{kind:'question',mentions:[address],only:true,...o.options?{options:o.options}:{},...o.task!==undefined?{task:o.task}:{},...o.passes!==undefined?{passes:o.passes}:{}});
 }

 // Whether a person (a login, operators or maintainers) decides what the hub asks about a draft in this room; asks GitHub.
 async function decides(to:string,name:string):Promise<boolean>{
  const login=to.replace(/^@/,''),repo=itemOf(resolve(name))?.repo;
  if(!access||['operators','maintainers'].includes(login.toLowerCase()))return true;
  return access.operator({kind:'person',login,account:null})||!!repo&&await access.maintainer(login,repo);
 }

 // A topic a person or the lead posts into, in an item's room: a task on that item (its agent gets
 // the message as part of its conversation). Throws when it is not one.
 function topic(name:string,task:number){
  const item=itemOf(resolve(name));
  if(!item||!sameItem(itemOfTask(task),{repo:item.repo.toLowerCase(),number:item.number}))throw new RoomError('invalid',`Task ${task} is not a task on ${name}: post into a topic of the item's own tasks`);
  return task;
 }

 // What is for the advisor in the control room without being a question: a message that names it, or a person's reply to
 // its word. Not each message there: every word of the advisor wakes the lead already, and the two would answer each
 // other for good.
 function toldAdvisor(m:Pick<Message,'room'|'from'|'kind'|'mentions'|'reply_to'>):boolean{
  const kind=(m.from as {kind?:string}).kind;
  if(m.room!==CONTROL_ROOM||!['message','question','answer'].includes(m.kind)||kind!=='person'&&!isLeadKind(kind))return false;
  if(m.mentions.some(isAdvisorAddress))return true;
  return kind==='person'&&m.kind!=='answer'&&m.reply_to!==undefined&&!m.mentions.some(isLeadAddress)&&(message(m.reply_to)?.from as {kind?:string}|undefined)?.kind==='advisor';
 }
 // Whether a question is the advisor's to put to a person: put to it, or people's that the lead left over its own time.
 function toAdvisor(q:Message):boolean{
  return q.mentions.some(isAdvisorAddress)||ledFirst(q)&&q.kind==='question'&&store.now()>=q.lead_until!-(o.advisorWait?.()??0);
 }
 // The questions to the advisor nobody answered or passed on, oldest first (mcp.ts, advice_wanted).
 function asksAdvisor():Message[]{
  const passed=(m:{room:string,seq:number})=>roomMessages(db,m.room,{after:m.seq,match:{passes:m.seq}}).length>0;
  const left=db.find<{seq:number,room:string}>('message',{kind:'question',lead_until:gt(store.now())},{order:'seq',cols:['seq','room']}).flatMap(q=>{const m=message(q.seq);return m&&ledFirst(m)&&toAdvisor(m)&&!answered(q.room,q.seq)&&!passed(q)&&!db.exists('need_dismissed',{seq:q.seq})?[m]:[]});
  const asked=db.find<{seq:number,room:string}>('message',{kind:'question',mentions:like('% advisor %')},{order:'seq',cols:['seq','room']});
  // Theirs until the advisor or the lead replied to it, or the advisor said anything there after it.
  const told=db.find<{seq:number,room:string}>('message',{room:CONTROL_ROOM,from_kind:oneOf(['person',LEAD_WIRE]),kind:oneOf(['message','question','answer'])},{order:'seq',cols:['seq','room']});
  const spoke=told.length?db.find<{seq:number}>('message',{room:CONTROL_ROOM,from_kind:'advisor'},{order:[['seq','desc']],limit:1,cols:['seq']})[0]?.seq??0:0;
  for(const p of told){const m=p.seq>spoke&&!asked.some(q=>q.seq===p.seq)?message(p.seq):null;if(m&&toldAdvisor(m)&&!roomMessages(db,p.room,{after:p.seq,match:{reply_to:p.seq}}).length)left.push(m)}
  return [...asked.filter(q=>!answered(q.room,q.seq)&&!passed(q)).flatMap(q=>message(q.seq)??[]),...left].sort((a,b)=>a.seq-b.seq);
 }

 /** What the lead and the advisor said to each other in the rooms of items and tasks, and what the advisor said there to people,
  * newest last. Beside the control room: a question about one issue belongs in its room. */
 function withAdvisor(who:Reader,limit=50):Message[]{
  const cols=['seq','room'],o={order:[['seq','desc']] as [string,'desc'][],limit:limit*2,cols};
  const rows=[...db.find<{seq:number,room:string}>('message',{from_kind:'advisor'},o),...db.find<{seq:number,room:string}>('message',{from_kind:LEAD_WIRE,mentions:like('% advisor %')},o)];
  const seen=new Map<string,boolean>(),sees=(r:string)=>{if(!seen.has(r))seen.set(r,canRead(who,r));return seen.get(r)!};
  return [...new Map(rows.map(r=>[r.seq,r])).values()].filter(r=>r.room!==CONTROL_ROOM&&sees(r.room)).sort((a,b)=>b.seq-a.seq).slice(0,limit).reverse().flatMap(r=>message(r.seq)??[]);
 }

 const api={canRead,asksAdvisor,withAdvisor,post,read,list,answer,room,waiting,message,recipients,live,route,ask,decides,resolve,settle,topic,
  /** Hears every message posted with the running attempts it goes to (the bus pushes it to their nodes); true when it was sent to all. */
  onDeliver(f:(m:Message,to:Recipient[])=>boolean){deliverers.add(f);return ()=>{deliverers.delete(f)}},
  /** Pushes a message already in the log to running attempts (the coordinator's instructions to a working agent).
   * True when it was sent to their nodes; that it arrived and was shown, they say themselves (room.delivered). */
  deliver(m:Message,to:Recipient[]){
   let sent=false;
   if(to.length)for(const f of deliverers)try{sent=f(m,to)||sent}catch{}
   return sent;
  },
  /** Pushes the notes of changes to live tasks (Noted), in order: only once the write that made them is committed.
   * True when there was a note and all were sent to their nodes. */
  push(changes:Noted[]){
   const sent=changes.flatMap(r=>r.to&&r.message?[api.deliver(toMessage(r.message),[r.to])]:[]);
   return sent.length>0&&sent.every(Boolean);
  },
  create:(name:string,isPublic:boolean)=>{
   if(!isRoom(name)||reservedRoom(name))throw new RoomError('invalid','Room names look like #name; #task/ID and #owner/repo/N rooms are made with their task');
   return store.write(emit=>createRoom(emit,store,name,isPublic));
  },
 };
 return api;
}
export type Rooms=ReturnType<typeof rooms>;
