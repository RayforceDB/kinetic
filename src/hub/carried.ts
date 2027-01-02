import {automatic,contextNote,instructionsNote,parseContext,Refused,verdictOf,type By,type Coordinator,type Task} from './coordinator';
import {sameExcerpt,taskEntry} from './context';
import {limits} from '../shared/bus';
import {contextLimits,contextNames,renderContext,type ContextEntry} from '../shared/context';
import {itemRoom,textLimit,type Noted} from './rooms';
import {taskRef} from './room-names';
import {isWriter} from './rules';
import {RETRO,supersededBy} from './catalog';
import {ci,ne,oneOf,raw,type Rdb} from './rdb';
import {pullWhere} from './project-identity';

// Findings that stand past a new head (HUB.md, Pull request status, Findings of a role that no longer
// exists), shared by pr_status (prs.ts), item_give's gate (drafts.ts), giving (project-items.ts) and the
// backlog, so they say the same thing.
//
// Per role that reads, its latest result that decided (approve or changes) counts. A role that exists
// and asked for changes at an earlier head is unresolved until that role approves. A role that no longer
// exists for the repository (removed, or a project's role gone) can never be given again: its change
// request is carried to the role that supersedes it (catalog.ts, supersededBy; review otherwise), and
// stands until a result of that role at this head disposes of it explicitly, with a line in its report
//
//   DISPOSITION: <task> addressed|obsolete|outstanding — why
//
// addressed and obsolete clear it; outstanding, or no line for it, keeps it. An approval that does not
// name the task clears nothing. Nothing stored is rewritten: the source task keeps its row and output.
//
// task.dispositions  subject the disposing task id, data {task, role, repo, number, head, draft?, revision?,
//                    items: [{source, outcome, why, counts}]}; counts: the source is a retired role's
//                    carried to this task's role (another's line is on the record and clears nothing)

export type Outcome='addressed'|'obsolete'|'outstanding';
export type Disposition={source:string,outcome:Outcome,why:string};
// A read result that speaks for a pull request: at this head, or where it ran (a sha's start, a draft revision).
export type Read={t:Task,atHead:boolean,where:string};
// A retired role's change request carried to the role that answers it now. asked: the latest result of that
// role at this head that was asked to dispose of it (its instructions) or named it, and did not clear it:
// outcome outstanding (it stands, a writer round answers it) or null (it said nothing of it, the lead decides).
// Another result of that role at this head answers nothing more; a new head asks again.
export type Carried={task:string,role:string,to:string,where:string,asked?:{task:string,outcome:'outstanding'|null}};

// The outcome is one word, then the end of the line, a separator (— – - : .) or a space and the reason: the
// template the hub hands out (addressed|obsolete|outstanding), a question (addressed?) or a line in a code
// fence (quoted, not said) is no disposition, as VERDICT: approve|changes is no verdict (verdictOf).
const dispositionLine=/^[\s>*_`-]*disposition[*_`]*[ \t]*:[*_` \t]*(?:task[ \t]*)?#?(\d{1,15})[*_`]*[ \t]+[*_`]*(addressed|obsolete|outstanding)[*_`]*(?:[ \t]*$|[ \t]*[—–:.-]+(?![|?/])[ \t]*(.*)$|[ \t]+(?![|?/])(\S.*)$)/i;
const fence=/^[ \t>]*(```|~~~)/;
// The DISPOSITION lines of a report, one per source task (the last one for a task counts).
export function dispositionsOf(output:string|null|undefined):Disposition[]{
 const by=new Map<string,Disposition>();
 let fenced=false;
 for(const line of (output??'').split('\n')){
  if(fence.test(line)){fenced=!fenced;continue}
  const m=fenced?null:dispositionLine.exec(line);
  if(!m)continue;
  const source=String(Number(m[1]));
  by.delete(source);
  by.set(source,{source,outcome:m[2]!.toLowerCase() as Outcome,why:(m[3]??m[4]??'').trim().slice(0,300)});
 }
 return [...by.values()];
}
// What a result is asked to answer for a carried task (dispositionText, handCarried).
// Carried findings no result of the role they go to was asked about at this head: those a new one answers.
export const unasked=(carried:Carried[])=>carried.filter(c=>!c.asked);
const asked=(task:string)=>`DISPOSITION: ${task} addressed|obsolete|outstanding`;
const named=(carried:Carried[])=>carried.map(c=>`task ${c.task}`).join(', ');
const clears=(o:Outcome|undefined)=>o==='addressed'||o==='obsolete';

export const roleExists=(db:Rdb,name:string,repo:string)=>db.exists('role',{name,project:''})||db.exists('role',{name,project:ci(repo)});
// The role a retired role's findings go to.
export const carriedTo=(role:string)=>supersededBy(role)??'review';
const verdict=(t:Task)=>t.state==='done'?t.verdict??verdictOf(t.output):null;
const after=(a:Task,b:Task)=>(a.ended_at??0)-(b.ended_at??0)||a.id-b.id;

// Kinetic's read results (every role that does not write) that speak for a pull request: those on it, and
// those on the revisions of the draft it publishes. At this head: on the pull request at its head, or on
// the draft's published revision when Kinetic's push of it is the head. tasks: the pull request's own, when
// the caller has them.
export function readsOf(db:Rdb,repo:string,number:number,head:string|null,tasks?:Task[]):Read[]{
 const reads:Read[]=[];
 const reads0=(r:string)=>!isWriter(r)&&r!==RETRO;
 for(const t of tasks??db.find<Task>('task',{repo:ci(repo),number,kind:'pr',parent:null},{order:'id'}))
  if(t.state==='done'&&reads0(t.role))reads.push({t,atHead:t.ref===head&&t.stale_at===null,where:t.ref.slice(0,10)});
 const draft=db.get<{id:number,published_rev:number|null,pushed_sha:string|null}>('draft',{state:ne('closed'),...pullWhere(db,repo,number)});
 if(draft&&draft.published_rev!==null)
  for(const t of db.find<Task>('task',Object.assign(raw('(and (not (nil? draft_rev)) (<= draft_rev @rev))',{rev:draft.published_rev}),{credit_selection:null,draft:draft.id,kind:'issue',parent:null,state:'done'}),{order:'id'}))
   if(reads0(t.role))reads.push({t,atHead:!!head&&draft.pushed_sha===head&&t.draft_rev===draft.published_rev,where:`draft revision ${t.draft_rev}`});
 return reads;
}

// unresolved: roles that exist, whose change request at an earlier head no result of theirs approved since.
// carried: retired roles' change requests (at an earlier head or this one) no result at this head disposed of.
export function findingsOf(db:Rdb,repo:string,reads:Read[]){
 const unresolved:{role:string,task:string,where:string}[]=[],carried:Carried[]=[];
 for(const role of new Set(reads.map(r=>r.t.role))){
  const last=reads.filter(r=>r.t.role===role&&['approve','changes'].includes(verdict(r.t)??'')).sort((a,b)=>after(a.t,b.t)).at(-1);
  if(!last||verdict(last.t)!=='changes')continue;
  if(roleExists(db,role,repo)){if(!last.atHead)unresolved.push({role,task:String(last.t.id),where:last.where});continue}
  const to=carriedTo(role),task=String(last.t.id);
  // The latest result of the role it goes to, at this head, that names it decides.
  const here=reads.filter(r=>r.atHead&&r.t.role===to&&r.t.id!==last.t.id);
  const said=here.map(r=>({r,d:dispositionsOf(r.t.output).find(d=>d.source===task)})).filter(x=>!!x.d).sort((a,b)=>after(a.r.t,b.r.t)).at(-1);
  if(clears(said?.d?.outcome))continue;
  // Asked at this head and not cleared: another review here would be asked the same again.
  const ask=here.filter(r=>r.t.id===said?.r.t.id||(r.t.instructions??'').includes(asked(task))).sort((a,b)=>after(a.t,b.t)).at(-1);
  carried.push({task,role,to,where:last.atHead?'this head':last.where,
   ...ask?{asked:{task:String(ask.t.id),outcome:ask.t.id===said?.r.t.id?'outstanding' as const:null}}:{}});
 }
 return {unresolved,carried};
}

// The carried findings waiting on a give of role on an item: on a pull request at its head as the hub
// knows it; on an issue, on its draft's pull request while the draft's latest revision is the one pushed
// there (a review of it then speaks for that head). at: a pull request's head as the caller read it (GitHub's,
// or the task's), when the hub may not know it yet. Those a result of the role at this head was already
// asked about (asked) want a writer round or the lead, not another result of the role (unasked).
export function carriedFor(db:Rdb,repo:string,number:number,role?:string,at?:{head:string}):Carried[]{
 let pull=number;
 const item=db.get<{kind:string,head:string|null}>('item',{repo:ci(repo),number},{cols:['kind','head']});
 let head=at?.head??(item?.kind==='pr'?item.head:null);
 if(!at&&item?.kind!=='pr'){
  const d=db.get<{id:number,pull_url:string|null,published_rev:number|null,pushed_sha:string|null}>('draft',{repo:ci(repo),number,state:ne('closed')});
  const n=Number(/\/pull\/(\d+)$/.exec(d?.pull_url??'')?.[1]);
  if(!d||!Number.isSafeInteger(n)||d.published_rev===null)return [];
  const last=db.get<{n:number}>('draft_revision',{draft:d.id},{order:[['n','desc']],cols:['n']})?.n;
  const at=db.get<{head:string|null}>('item',{repo:ci(repo),number:n,kind:'pr'},{cols:['head']})?.head??null;
  if(last!==d.published_rev||!at||d.pushed_sha!==at)return [];
  pull=n;head=at;
 }
 if(!head)return [];
 const {carried}=findingsOf(db,repo,readsOf(db,repo,pull,head));
 return role===undefined?carried:carried.filter(c=>c.to===role);
}

// The message with a source task's report (publish.ts, report) that the agent of this task may read: the one of its last
// attempt, in the room of this task's own item (rooms.ts, canRead). None in another item's room, in a thread of its own or
// not posted (yet).
export function reportFor(db:Rdb,reader:number,source:number):{room:string,seq:number}|null{
 const r=taskRef(db,reader),t=db.get<{attempts:number}>('task',{id:source},{cols:['attempts']});
 if(!r||!t)return null;
 const room=itemRoom(r.repo,r.number),seqs=db.find<{seq:number}>('message',{room,task:source,kind:'note'},{cols:['seq']}).map(m=>m.seq);
 const said=seqs.length?db.find<{seq:number,data:string}>('event',{seq:oneOf(seqs)},{order:'seq',cols:['seq','data']}):[];
 const seq=said.findLast(e=>{const d=JSON.parse(e.data);return d.report===source&&d.attempt===t.attempts})?.seq;
 return seq===undefined?null:{room,seq};
}
// How the agent of a task gets the report of each source task that is not attached: the read that returns that message
// alone, however busy the room, or the lead.
const whereabouts=(db:Rdb,reader:number,left:Carried[])=>left.map(c=>{
 const at=reportFor(db,reader,Number(c.task));
 return `task ${c.task} (${c.role}: ${at?`read its report with room_read {room: "${at.room}", since: ${at.seq-1}, limit: 1}`:'ask @lead for its report'})`;
}).join(', ')+'.';

// What a task given to answer carried findings is asked, past its role. id: that task; left: those whose evidence does not come with it.
function dispositionText(db:Rdb,id:number,carried:Carried[],left:Carried[]=[]):string{
 const tasks=carried.map(c=>c.task);
 return ['## Findings of a role that no longer exists',
  '',
  `${carried.map(c=>`${c.role} (task ${c.task}, at ${c.where})`).join(', ')} asked for changes, and ${carried.length===1?'that role no longer exists':'those roles no longer exist'}: `+
  `${carried.length===1?'its findings come':'their findings come'} to you (attached as context). Check each against the current head, as well as your own review.`,
  ...left.length?['',`Not attached, for lack of room: ${whereabouts(db,id,left)}`]:[],
  '',
  'For each of those tasks, put one line in your final report, before the VERDICT line:',
  '',
  ...tasks.map(t=>`${asked(t)} — why`),
  '',
  'addressed: the head fixes it (say what shows it); obsolete: it no longer applies (say why); outstanding: it still stands. A task with no line stays outstanding, and so does the pull request\'s merge gate.'].join('\n');
}

// Those requests in a task's instructions, as dispositionText wrote them: what is left is what the lead or a rule gave.
const requests=/(?:^|\n\n)## Findings of a role that no longer exists\n\n[^\n]+\n\n(?:Not attached, for lack of room: [^\n]+\n\n)?For each of those tasks, [^\n]+\n\n(?:DISPOSITION: \d+ addressed\|obsolete\|outstanding — why\n)+\naddressed: [^\n]+ merge gate\./g;
const withoutRequest=(instructions:string)=>instructions.replace(requests,'').trimStart();
const notAttached=(instructions:string)=>[...instructions.matchAll(/^Not attached, for lack of room: (.*)$/gm)].flatMap(m=>[...m[1]!.matchAll(/task (\d+) \(/g)].map(x=>x[1]!));
// The note of a source task's entry in the context: the hub's own, or the lead's with the request after it.
const disposeOf=(c:Carried)=>`Dispose of it: ${asked(c.task)}`;
const hubNoteOf=(c:Carried)=>`${c.role}'s change request (task ${c.task}): ${c.role} no longer exists, so it is carried to ${c.to}. ${disposeOf(c)}`;
const joined=(...parts:string[])=>parts.filter(Boolean).join('\n\n');
const eventsData=(db:Rdb,id:number,type:string)=>db.find<{data:string}>('event',{type,subject:String(id)},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data) as Record<string,any>);

const isSource=(e:ContextEntry,c:Carried)=>e.ref===`task ${c.task}`;
// The source tasks a context has no entry for: those handCarried adds to it, and item_give's early check counts (project-items.ts).
export const missingFrom=(context:ContextEntry[],carried:Carried[])=>carried.filter(c=>!context.some(e=>isSource(e,c)));

// What item_give changes of a live task. Each field given replaces what the task was given before, not what the hub added.
export type Given={instructions?:string,context?:ContextEntry[],scope?:'partial'|'fix',by?:By};

// Whether a task has these instructions already, as last given: with what the hub added since (the request, a round's sections).
function hasInstructions(db:Rdb,id:number,text:string,now:string,rounds:string|null):boolean{
 if(text===now||text===withoutRequest(now))return true;
 // A refresh can open with the pending brief and round in the same event, or append the round on older hubs.
 return !!rounds&&now===joined(text,...JSON.parse(rounds) as string[])&&
  eventsData(db,id,'task.instructed').some(e=>e.pending&&(e.instructions===text||e.round&&e.instructions===now));
}
// Whether the log has it that people gave just this, last (what a draft's next writer carries: coordinator.ts, draftBrief and draftEvidence).
const gaveInstructions=(db:Rdb,id:number,text:string)=>{
 const last=eventsData(db,id,'task.instructed').filter(e=>!automatic(e.by)).at(-1);
 return last?.instructions===text&&!last.append&&last.from===undefined;
};
const gaveContext=(db:Rdb,id:number,context:ContextEntry[])=>JSON.stringify(eventsData(db,id,'task.context').filter(e=>e.selected).at(-1)?.context)===JSON.stringify(context);

// Hands a live task of the role they are carried to the findings it has not been handed yet: each source
// task as context (first, with what it had), and a disposition of each asked for in its instructions. A task
// given (item_give) or opened by a rule, new or already running, is asked once per source task.
// given: what item_give changes of the task, in the same step. It is compared with what the task has, so a give that
// repeats the last one stores and sends nothing, and evidence its agent was handed is not sent again.
// Returns the notes for the agent already at work on it, to push once the write is committed (rooms.push).
// Instructions with no room for the request: the context asks (each entry's note has the line, after the lead's own words,
// and the note to a working agent starts with the request). Such a task does not count as asked (findingsOf): only what it
// says of a source does. Neither has room, or the task had the request in its instructions and those given leave none for
// it: refused, with nothing stored.
export function handCarried(db:Rdb,coord:Pick<Coordinator,'setContext'|'instruct'>,id:number,carried:Carried[],given?:Given):Noted[]{
 if(!carried.length&&!given)return [];
 const t=db.get<{context:string|null,instructions:string|null,rounds:string|null,scope_given:string|null,credit_selection:number|null}>('task',{id},{cols:['context','instructions','rounds','scope_given','credit_selection']});
 if(!t)return [];
 if(t.credit_selection!==null)carried=[];
 const hub={token:'hub',scope:'hub'},had=parseContext(t.context),was=t.instructions??'';
 const of=(entries:ContextEntry[],c:Carried)=>entries.find(e=>isSource(e,c));
 const source=(e:ContextEntry)=>carried.find(c=>isSource(e,c));
 const asks=(e:ContextEntry|undefined,c:Carried)=>!!e?.note?.includes(asked(c.task));
 const text=given?.instructions?.trim(),replaced=text!==undefined&&!hasInstructions(db,id,text,was,t.rounds);
 const base=replaced?text:was;
 // An excerpt it has already stays as it was taken.
 const own=given?.context?.map(e=>{const h=had.find(h=>sameExcerpt(h,e));return h?{...e,text:h.text}:e})??had;

 // The context holds contextLimits.entries: what it had is kept, the source tasks past it are named in the instructions only.
 const missing=missingFrom(own,carried),room=Math.max(0,contextLimits.entries-own.length);
 const add=missing.slice(0,room),left=missing.slice(room);
 const ask=carried.filter(c=>!base.includes(asked(c.task)));
 const request=ask.length?dispositionText(db,id,ask,ask.filter(c=>left.includes(c))):'';
 const over=ask.length?Buffer.byteLength(joined(base,request))-limits.instructions:0;
 let kept=own;
 if(over>0){
  const back=ask.filter(c=>was.includes(asked(c.task)));
  if(back.length)throw new Refused('invalid',`Instructions are at most ${limits.instructions} bytes, and task ${id}'s ask for a disposition of ${named(back)}, which would not fit after these: make them ${over} bytes shorter`);
  if(ask.some(c=>left.includes(c)))throw new Refused('invalid',`Nothing was changed: task ${id} has no room for the findings carried to it (${named(ask)}). `+
   `Its instructions are ${over} bytes too long to add the request (${limits.instructions} at most), and its context has ${own.length} entries, with room for ${room} of ${missing.length} more (${contextLimits.entries} at most). `+
   `Shorten its instructions by ${over} bytes, or its context to ${Math.max(0,contextLimits.entries-missing.length)} entries, with task_instruct, then give it again`);
  // An entry the lead chose for a source task keeps the lead's note.
  const long:string[]=[];
  kept=own.map(e=>{
   const c=source(e);
   if(!c||!ask.includes(c)||asks(e,c))return e;
   const note=e.note?`${e.note}\n${disposeOf(c)}`:hubNoteOf(c);
   if(note.length>contextLimits.note)long.push(`the note on task ${c.task} to ${contextLimits.note-disposeOf(c).length-1} characters`);
   return {...e,note};
  });
  if(long.length)throw new Refused('invalid',`Nothing was changed: there is no room to ask for a disposition of the findings carried to ${ask[0]!.to} (${named(ask)}). `+
   `The instructions are ${over} bytes too long to add the request (${limits.instructions} at most), and it does not fit after a note in the context (${contextLimits.note} characters at most). `+
   `Shorten the instructions by ${over} bytes, or ${long.join(' and ')}, then give it again`);
 }
 // An entry the hub added before stays as it was.
 const next=[...add.map(c=>{const e=of(had,c);return e&&e.note===hubNoteOf(c)?e:taskEntry(db,Number(c.task),hubNoteOf(c))}),...kept];

 // What is given is recorded as given, then what the hub adds to it as the hub's.
 const noted:Noted[]=[];
 let whole:string|null=null;
 if(replaced){
  // The agent was asked before: the text that replaces its instructions has the request in it, while that fits one note.
  if(over<=0&&ask.length&&ask.every(c=>was.includes(asked(c.task))||asks(of(had,c),c)))whole=instructionsNote(was,joined(text,request));
  if(whole&&Buffer.byteLength(whole)>textLimit)whole=null;
  noted.push(coord.instruct(id,text,{by:given?.by,push:true,...whole?{note:whole}:{}}));
 }else if(text!==undefined&&text===was&&!gaveInstructions(db,id,text))coord.instruct(id,text,{by:given?.by,note:null});

 let stored=had;
 if(given&&(given.context!==undefined||given.scope!==undefined)){
  // Told apart by what an agent reads in them, whoever put a source task there and whether its note asks.
  const plain=(e:ContextEntry)=>{const c=source(e);return JSON.stringify([e.ref,e.title,e.text,e.url,c&&e.note===hubNoteOf(c)?undefined:c?e.note?.replace(`\n${disposeOf(c)}`,''):e.note])};
  const mine=(e:ContextEntry)=>{const c=source(e);return !!c&&e.note===hubNoteOf(c)};
  const changed=given.context!==undefined&&!(own.every(e=>had.some(h=>plain(h)===plain(e)))&&had.every(h=>mine(h)||own.some(e=>plain(h)===plain(e))));
  const scope=given.scope!==undefined&&given.scope!==t.scope_given;
  if(changed||scope||given.context!==undefined&&!gaveContext(db,id,own)){
   // What the agent has of the hub's stays, and is named, not sent again.
   const still=contextNames(next.filter(e=>!own.some(o=>o.ref===e.ref)&&had.some(h=>h.ref===e.ref)));
   const note=still.length?joined(contextNote(own,given.scope??t.scope_given,true),`Still with this task, given before: ${still.join(', ')}.`):undefined;
   noted.push(coord.setContext(id,given.context&&own,given.scope,given.by,true,!changed&&!scope?null:note&&Buffer.byteLength(note)<=textLimit?note:undefined));
   stored=own;
  }
 }
 if(JSON.stringify(next)!==JSON.stringify(stored)){
  const fresh=add.filter(c=>!of(had,c)),asking=over>0?ask.filter(c=>!asks(of(had,c),c)):[];
  const others=contextNames(next.filter(e=>!fresh.some(c=>e.ref===`task ${c.task}`)));
  // Only what is new to the agent; of evidence too long for one note, the last entries are left out, whole, and named first.
  const say=(shown:number,name:boolean)=>'Related work for this task:\n\n'+joined(
   asking.length?dispositionText(db,id,asking):'',
   shown<fresh.length?`Left out of this note for lack of room: ${whereabouts(db,id,fresh.slice(shown))}`:'',
   renderContext(fresh.slice(0,shown).map(c=>of(next,c)!)),
   name&&others.length?`Still with this task, given before: ${others.join(', ')}.`:'');
  let note:string|null=null;
  if(fresh.length||asking.length)for(let n=fresh.length;n>=0;n--){
   note=say(n,true);
   if(Buffer.byteLength(note)>textLimit)note=say(n,false);
   if(Buffer.byteLength(note)<=textLimit)break;
  }
  noted.push(coord.setContext(id,next,undefined,hub,true,note));
 }
 if(ask.length&&over<=0)noted.push(coord.instruct(id,request,{append:true,by:hub,push:true,...whole?{note:null}:{}}));
 else if(!replaced&&!ask.length){
  // The request is there: which of its source tasks are not attached is kept as it now is, for the next attempt.
  const rest=withoutRequest(was),again=carried.filter(c=>!rest.includes(asked(c.task))),out=again.filter(c=>left.includes(c));
  const now=again.length?joined(rest,dispositionText(db,id,again,out)):'';
  if(now&&notAttached(was).sort().join()!==out.map(c=>c.task).sort().join()&&Buffer.byteLength(now)<=limits.instructions)coord.instruct(id,now,{by:hub,note:null});
 }
 return noted;
}
