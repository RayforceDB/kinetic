import {contentRetired} from './retire-content';
import {ci,ne,oneOf,raw,type Rdb} from './rdb';
import {isRepo} from '../shared/bus';
import {contextBudget,contextLimits,focusedRead,messagePointer,type ContextEntry,type ContextWhole,type MessageAt} from '../shared/context';
import {clip,parseContext} from './coordinator';
import {createHash} from 'node:crypto';
import {kindOf} from './catalog';
import {verdictLine,verdictOf} from '../shared/verdict';
import type {ProjectItems} from './project-items';
import {pullUrls} from './project-identity';

// Instructions and context (HUB.md, Instructions and context): an agent sees only its own item's room,
// so work the coordinator refers to travels with the assignment. item_give and task_instruct take
// context [{task}, {message}, {item}], each resolved here into a bounded excerpt (ContextEntry), and their
// answers carry notes on instructions that will be hard for an agent to use (checkInstructions).

export class ContextError extends Error{}
const excerpt=contextLimits.excerpt;
// The end of a text, at most max bytes, marked when cut.
const tail=(text:string,max:number)=>{
 if(Buffer.byteLength(text)<=max)return text;
 max-=Buffer.byteLength('[…] ');
 if(max<=0)return '';
 let out=text.slice(-max);
 while(Buffer.byteLength(out)>max)out=out.slice(1);
 return '[…] '+out.replace(/^[\uDC00-\uDFFF]/,'');
};
const head=(text:string,max:number)=>Buffer.byteLength(text)<=max?text:clip(text,max)+' […]';
const speakerOf=(from:any)=>from?.kind==='person'||from?.kind==='agent'?(from.login?`@${from.login}`:from.kind)+(from.kind==='agent'?`'s agent${from.task?` (task ${from.task})`:''}`:'')
 :from?.kind==='brain'||from?.kind==='lead'?(from.name==='hub'?'the hub':`the lead (${from.name??'lead'})`):'someone';

type Ask={kind:'task',task:number,note?:string}|{kind:'message',seq:number,note?:string}|{kind:'item',repo:string,number:number,note?:string};
// The context argument as asked: at most contextLimits.entries entries, each one of task, message or item.
export function contextArg(v:unknown):Ask[]{
 const bad=()=>new ContextError(`context is a list of at most ${contextLimits.entries} of {task: N}, {message: SEQ} or {item: "owner/repo#N"}, each with an optional note (at most ${contextLimits.note} characters)`);
 if(!Array.isArray(v)||v.length>contextLimits.entries)throw bad();
 return v.map(e=>{
  if(!e||typeof e!=='object'||Array.isArray(e))throw bad();
  const keys=Object.keys(e).filter(k=>k!=='note');
  if(keys.length!==1)throw bad();
  const note=(e as any).note;
  if(note!==undefined&&(typeof note!=='string'||!note.trim()||note.length>contextLimits.note))throw bad();
  const n=note===undefined?{}:{note:note.trim()};
  const num=(x:unknown)=>{const k=typeof x==='string'&&/^\d{1,15}$/.test(x)?Number(x):x;if(!Number.isSafeInteger(k)||(k as number)<1)throw bad();return k as number};
  if(keys[0]==='task')return {kind:'task',task:num((e as any).task),...n};
  if(keys[0]==='message')return {kind:'message',seq:num((e as any).message),...n};
  if(keys[0]==='item'){
   const m=typeof (e as any).item==='string'?/^([^#\s]+\/[^#\s]+)#(\d{1,9})$/.exec((e as any).item):null;
   if(!m||!isRepo(m[1]))throw new ContextError('item is "owner/repo#N"');
   return {kind:'item',repo:m[1]!,number:Number(m[2]),...n};
  }
  throw bad();
 });
}

const snapshot=(stale:boolean)=>`Snapshot at selection: ${stale?'marked stale':'staleness not flagged'}; not authority.`;
// Whether two entries quote the same: a source task marked stale since the first was taken is no other evidence.
export const sameExcerpt=(a:ContextEntry,b:ContextEntry)=>{
 const of=(e:ContextEntry)=>JSON.stringify([e.kind,e.ref,e.title,e.url,e.kind==='task'?e.text.replace(snapshot(true),snapshot(false)):e.text]);
 return of(a)===of(b);
};

// A review's report as related work (#425): its findings first. The lines that say what it ran or checked (RAN:, CHECKED:)
// repeat, so they give way first, then the middle of the findings (their last lines keep up to a quarter of the room); its
// verdict line stays last. A report that is cut says so,
// and names the read that returns it whole (context_report) to the task it is selected for: that attempt's report, by digest.
const logLine=/^[\s>*_`-]*(?:RAN|CHECKED)[*_`]*[ \t]*:/;
const reviewOf=(role:string,report:string)=>kindOf(role)==='reads'&&verdictOf(report)!==null;
export const reportDigest=(output:string)=>createHash('sha256').update(output).digest('hex');
function findingsFirst(report:string,max:number):string{
 const lines=report.split('\n'),v=lines.findLastIndex(l=>verdictLine.test(l));
 const logs=lines.filter((l,i)=>i!==v&&logLine.test(l)).length;
 const body=lines.filter((l,i)=>i!==v&&!logLine.test(l)).join('\n').replace(/\n{3,}/g,'\n\n').trim();
 const end=[logs?`[… ${logs} RAN:/CHECKED: line${logs===1?'':'s'} left out]`:'',v<0?'':clip(lines[v]!.trim(),200)].filter(Boolean).join('\n');
 const whole=[body,end].filter(Boolean).join('\n');
 if(Buffer.byteLength(whole)<=max)return whole;
 const room=max-Buffer.byteLength(end)-Buffer.byteLength(end?'\n':'')-Buffer.byteLength(' […]');
 if(room<=0)return clip(end,max);
 const rest=body.split('\n');
 let k=rest.length;
 while(k>1&&Buffer.byteLength(rest.slice(k-1).join('\n'))+1<=room/4)k--;
 const last=rest.slice(k).join('\n').trim(),first=rest.slice(0,k).join('\n');
 return [clip(first,room-(last?Buffer.byteLength(last)+1:0)).trimEnd()+' […]',last,end].filter(Boolean).join('\n');
}
// The read that returns a cut report whole, as the excerpt names it: the source task, its attempt and the report's digest.
type Pointer={task:string,attempt:number,sha256:string};
const pointerLine=(p:Pointer,bytes:number)=>`Cut to fit: the whole report is ${bytes} bytes${p.attempt>0?`; read it with context_report ${JSON.stringify(p)}`:'.'}`;
export function reportPointer(e:ContextEntry):Pointer|null{
 if(e.kind!=='task')return null;
 const m=/^Cut to fit: the whole report is \d+ bytes; read it with context_report (\{[^\n]*\})$/m.exec(e.text);
 try{
  const p=m&&JSON.parse(m[1]!);
  return p&&e.ref===`task ${p.task}`&&Number.isSafeInteger(p.attempt)&&p.attempt>0&&/^[0-9a-f]{64}$/.test(p.sha256)?{task:p.task,attempt:p.attempt,sha256:p.sha256}:null;
 }catch{return null}
}
// Whether a task's excerpt holds less than its final report: cut here, or only the end of it as saved before #425.
export const reportCut=(e:ContextEntry)=>e.kind==='task'&&(/^Cut to fit: the whole report is \d+ bytes/m.test(e.text)||e.text.includes('The end of its final report:\n[…] '));

// A task of this hub as a context entry: its role, state, verdict and its final report: a review's findings first, the end of
// any other's.
export function taskEntry(db:Rdb,id:number,note?:string):ContextEntry{
 if(contentRetired(db,id))throw new ContextError(`Task ${id} was retired`);
 const t=db.get<{id:number,repo:string,number:number,kind:string,ref:string,base:string|null,draft:number|null,draft_rev:number|null,attempts:number,stale_at:number|null,role:string,state:string,title:string,why:string|null,output:string|null,pull_url:string|null,comment_url:string|null,verdict:string|null}>(
  'task',{id},{cols:['id','repo','number','kind','ref','base','draft','draft_rev','attempts','stale_at','role','state','title','why','output','pull_url','comment_url','verdict']});
 if(!t)throw new ContextError(`context: there is no task ${id} on this hub`);
 // Reopening retains output but clears the hub verdict, which may have downgraded the report.
 const done=t.state==='done';
 const verdict=done?t.verdict:null;
 // draft_rev is the input, not the revision this attempt may have produced (0 means no input).
 const source=[snapshot(t.stale_at!=null)];
 if(t.attempts>0)source.push(`${t.state==='open'?'last ':''}attempt ${t.attempts}`);
 if(t.kind==='pr'){
  if(t.ref)source.push(`PR head ${head(t.ref,80)}`);
  if(t.base)source.push(`base branch ${head(t.base,255)}`);
 }else if(t.ref)source.push(`issue starting ref ${head(t.ref,255)}`);
 if(t.kind==='issue'&&t.draft!=null){
  source.push(`draft ${t.draft}`);
  if(t.draft_rev!=null&&t.draft_rev>0)source.push(`input draft revision ${t.draft_rev}`);
  const made=done&&db.get<{n:number}>('draft_revision',{draft:t.draft,task:t.id,attempt:t.attempts},{cols:['n']});
  if(made)source.push(`produced draft revision ${made.n}`);
 }
 const report=done?t.output?.trim():null;
 const lead=[`${t.role} on ${t.repo}#${t.number}, ${t.state}${verdict?`, verdict ${verdict}`:''}.`,source.join(' '),
  t.why?`Why it was given: ${head(t.why,300)}`:''].filter(Boolean).join('\n');
 const url=[t.pull_url,t.comment_url].find(u=>typeof u==='string'&&u.startsWith('https://'));
 const entry=(text:string):ContextEntry=>({kind:'task',ref:`task ${t.id}`,title:head(t.title,200),text:clip(text,contextLimits.text),...url?{url}:{},...note?{note}:{}});
 const ended=(text:string,label:string)=>`${lead}\n${label}\n${text}`;
 if(!report)return entry(`${lead}\nNo final report.`);
 const pointer=()=>pointerLine({task:String(t.id),attempt:t.attempts,sha256:reportDigest(t.output!)},Buffer.byteLength(t.output!));
 // A review's findings fill what its entry has room for; the end of another report keeps to the excerpt, as before.
 if(reviewOf(t.role,report)){
  const whole=ended(report,'The end of its final report:');
  if(Buffer.byteLength(whole)<=contextLimits.text)return entry(whole);
  const at=`${lead}\n${pointer()}\nIts final report, findings first:\n`;
  return entry(at+findingsFirst(report,contextLimits.text-Buffer.byteLength(at)));
 }
 const label='The end of its final report:';
 const whole=ended(report,label);
 if(Buffer.byteLength(report)<=excerpt&&Buffer.byteLength(whole)<=contextLimits.text)return entry(whole);
 const prefix=`${lead}\n${pointer()}\n${label}\n`;
 // Reserve the report's end even with long refs and why.
 return entry(prefix+tail(report,Math.min(excerpt,contextLimits.text-Buffer.byteLength(prefix))));
}

// A page of a report cut in the excerpt of the task's related work, for the agent of that task (context_report; #425). Only
// what its related work holds now, and only the attempt that excerpt was taken from: a report that changed since (the task
// was reopened, ran again) is refused, never another attempt's given in its place.
export const reportPageBytes=8192;
export function reportPage(db:Rdb,reader:number,ask:{task:number,attempt:number,sha256:string,from:number}){
 const r=db.get<{context:string|null}>('task',{id:reader},{cols:['context']});
 const selected=parseContext(r?.context).filter(e=>e.ref===`task ${ask.task}`);
 const p=selected.map(reportPointer).find(x=>x!==null);
 if(!p)throw new ContextError(selected.length?`The excerpt of task ${ask.task} in your related work is not cut, or names no whole report: there is nothing more of it to read here.`
  :`Task ${ask.task} is not in the related work your task has now: context_report reads only reports selected for your task. Ask @lead if you need it.`);
 if(p.attempt!==ask.attempt||p.sha256!==ask.sha256)throw new ContextError(`Your related work has the report of attempt ${p.attempt} of task ${ask.task}, sha256 ${p.sha256}: give those, as its excerpt names them.`);
 const t=db.get<{state:string,attempts:number,output:string|null}>('task',{id:ask.task},{cols:['state','attempts','output']});
 if(!t||t.state!=='done'||t.attempts!==p.attempt||t.output==null||reportDigest(t.output)!==p.sha256)
  throw new ContextError(`The report of attempt ${p.attempt} of task ${ask.task} selected for you is no longer on this hub: that task ${!t?'is gone':t.state!=='done'?`is ${t.state} again`:t.attempts!==p.attempt?`has a report of attempt ${t.attempts} since`:'has another report since'}. The hub gives no other attempt's in its place: ask @lead for that report, or to select the current one.`);
 return reportSlice(t.output,p,ask.from,reportPageBytes);
}

export function reportSlice(output:string,p:Pointer,from:number,limit:number){
 return {task:p.task,attempt:p.attempt,sha256:p.sha256,...slice(output,from,limit)};
}
// One page of a text's UTF-8 bytes from from, at most limit, never splitting a character.
export function slice(text:string,from:number,limit:number){
 const all=Buffer.from(text);
 if(!Number.isSafeInteger(from)||from<0||from>all.length||(from<all.length&&(all[from]!&0xc0)===0x80))throw new ContextError('from is next of the page before, or 0');
 let to=Math.min(all.length,from+limit);
 while(to<all.length&&(all[to]!&0xc0)===0x80)to--;
 return {bytes:all.length,from,next:to<all.length?to:null,text:all.subarray(from,to).toString('utf8')};
}

// A room message as related work: its text whole when it fits the excerpt; otherwise its start, after a line that says it
// was cut, how long the message is and the read that returns it whole (context_message) to the task it is selected for:
// that message, by the digest of its text. A selected decision is often longer than an excerpt, and the agent cannot read
// the room it was said in.
const messageLine=(p:MessageAt,bytes:number)=>`Cut to fit: the whole message is ${bytes} bytes; read it with context_message ${JSON.stringify(p)}`;
const messageDigest=(text:string)=>createHash('sha256').update(text).digest('hex');
function messageText(seq:number,text:string):string{
 if(Buffer.byteLength(text)<=excerpt)return text;
 const line=messageLine({message:String(seq),sha256:messageDigest(text)},Buffer.byteLength(text));
 return clip(`${line}\n${slice(text,0,excerpt).text} […]`,contextLimits.text);
}
// A page of a message cut in the excerpt of the task's related work, for the agent of that task (context_message). Only what
// its related work holds now, and only the text that excerpt was taken from: a message changed, retired or gone since is
// refused, never anything else given in its place. It reads what the lead or a person selected, nothing more of that room.
export function messagePage(db:Rdb,reader:number,ask:{message:number,sha256:string,from:number}){
 const r=db.get<{context:string|null,parent:number|null,number:number,role:string}>('task',{id:reader},{cols:['context','parent','number','role']});
 // The focused internal reads are given no related work but their review target (node: agent-run.ts), so none to read here.
 if(r&&focusedRead({parent:r.parent!==null,number:r.number,kind:kindOf(r.role),role:r.role}))
  throw new ContextError('Your task reads only its brief and its review target: context_message gives it no related work.');
 const selected=parseContext(r?.context).filter(e=>e.kind==='message'&&e.ref.startsWith(`message ${ask.message} in `));
 const e=selected.find(x=>messagePointer(x)!==null),p=e?messagePointer(e):null;
 if(!e||!p)throw new ContextError(selected.length?`The excerpt of message ${ask.message} in your related work is not cut, or names no whole message: there is nothing more of it to read here. Ask @lead if you need more.`
  :`Message ${ask.message} is not in the related work your task has now: context_message reads only messages selected for your task. Ask @lead if you need it.`);
 if(p.sha256!==ask.sha256)throw new ContextError(`Your related work has message ${p.message} with sha256 ${p.sha256}: give that, as its excerpt names it.`);
 const text=generated(db,e,p);
 if(typeof text!=='string')throw new ContextError(text.refused);
 return {message:p.message,sha256:p.sha256,...slice(text,ask.from,reportPageBytes)};
}
// The text of the message an entry's pointer names, as it is on the hub now: only while it is there, in the room the entry
// names, not retired, longer than an excerpt, and the entry is exactly the excerpt the hub generates from it now (which holds
// its digest). So no pointer a message forges in its own text, and no entry changed since, reads anything. Otherwise why not.
function generated(db:Rdb,e:ContextEntry,p:MessageAt):string|{refused:string}{
 const m=db.get<{subject:string,data:string}>('event',{seq:Number(p.message),type:'room.message'},{cols:['subject','data']});
 if(!m)return {refused:`Message ${p.message} selected for you is no longer on this hub. Ask @lead for what it said.`};
 const d=JSON.parse(m.data);
 if(d.content_retired===true||Number.isSafeInteger(d.report)&&contentRetired(db,d.report))return {refused:`Message ${p.message} was retired since it was selected for you: nothing more of it is given.`};
 const text=String(d.text??'');
 if(e.ref!==`message ${p.message} in ${m.subject}`.slice(0,contextLimits.ref)||Buffer.byteLength(text)<=excerpt||messageText(Number(p.message),text)!==e.text)
  return {refused:`Message ${p.message} is not the text selected for you any more (changed or retired since). Ask @lead to select it again.`};
 return text;
}

// Cut messages of a task's related work given whole at assignment (TaskAssign.context_whole), for a node that renders them:
// each verified now, in the order selected, where the whole context stays within contextBudget (a whole text takes its
// excerpt's place), never in place of another entry. What does not fit, or fails its check, keeps its excerpt and pointer.
// cut: the cut messages; unread: those of them not given whole.
export function wholeMessages(db:Rdb,context:readonly ContextEntry[]):{whole:ContextWhole[],cut:number,unread:number}{
 let spare=contextBudget-context.reduce((n,e)=>n+Buffer.byteLength(e.text),0),cut=0;
 const whole:ContextWhole[]=[];
 for(const e of context){
  const p=messagePointer(e);
  if(!p)continue;
  cut++;
  const text=generated(db,e,p);
  if(typeof text!=='string')continue;
  const more=Buffer.byteLength(text)-Buffer.byteLength(e.text);
  if(more>spare||Buffer.byteLength(text)>contextLimits.message)continue;
  spare-=Math.max(0,more);
  whole.push({ref:e.ref,sha256:p.sha256,text});
 }
 return {whole,cut,unread:cut-whole.length};
}

// Resolves what was asked into excerpts. Everything is on this hub (a task, a message of any room: the
// lead sees all) or one of its projects (an item, read through the App). Unknown references are refused.
export async function resolveContext(db:Rdb,items:ProjectItems|null,asked:Ask[]):Promise<ContextEntry[]>{
 const out:ContextEntry[]=[];
 for(const a of asked){
  const note=a.note?{note:a.note}:{};
  if(a.kind==='task')out.push(taskEntry(db,a.task,a.note));
  else if(a.kind==='message'){
   const m=db.get<{subject:string,data:string}>('event',{seq:a.seq,type:'room.message'},{cols:['subject','data']});
   if(!m)throw new ContextError(`context: there is no room message ${a.seq} on this hub`);
   const d=JSON.parse(m.data);
   if(d.content_retired===true||Number.isSafeInteger(d.report)&&contentRetired(db,d.report))throw new ContextError(`Message ${a.seq} was retired`);
   out.push({kind:'message',ref:`message ${a.seq} in ${m.subject}`.slice(0,contextLimits.ref),title:`${speakerOf(d.from)}${d.kind&&d.kind!=='message'?` (${d.kind})`:''}`.slice(0,contextLimits.title),
    text:messageText(a.seq,String(d.text??'')),...note});
  }else{
   if(!items)throw new ContextError('context: items are read through the GitHub App, which this hub does not act as');
   const r=await items.call(a.repo,'GET',`/issues/${a.number}`);
   if(r.status!==200)throw new ContextError(`context: no item #${a.number} in ${a.repo}`);
   const i=r.body as any,kind=i?.pull_request?'pull request':'issue';
   const url=typeof i?.html_url==='string'&&i.html_url.startsWith('https://github.com/')?i.html_url:undefined;
   const body=typeof i?.body==='string'?i.body.trim():'';
   out.push({kind:'item',ref:`${items.project(a.repo).full_name}#${a.number}`,title:head(String(i?.title??''),200),
    text:clip(`${kind}, ${i?.state==='closed'?'closed':'open'}${typeof i?.user?.login==='string'?`, by @${i.user.login}`:''}.${body?`\n${head(body,excerpt)}`:''}`,contextLimits.text),...url?{url}:{},...note});
  }
 }
 return out;
}

// Common technical acronyms are not shouting.
const acronyms=new Set(['API','CLI','MCP','URL','URI','JSON','YAML','TOML','HTTP','HTTPS','SQL','CPU','GPU','RAM','IPC','TCP','UDP','DNS','TLS','SSH','CSS','HTML','XML','CSV','UTF','ABI','AST','JIT','SIMD','AVX','ARM','UUID','OOM','EOF','README','CHANGELOG','TODO','FIXME','NULL','NaN','PR','CI','LTS','GNU','GCC','LLVM','WASM','REST','RPC','SDK','IDE','PDF','PNG','SVG','ASCII','ANSI','POSIX','MIT','BSD','GPL']);
const service=/\b(SCOPE|VERDICT|RAN|PATHS|ACCEPT|FINDING|RECOMMEND|DISPOSITION)\s*:/g;
// Notes on instructions that will be hard for an agent to use. Warnings only: the work is given anyway.
// context: what was attached, so references it covers are not flagged.
export function checkInstructions(text:string|undefined,context:readonly ContextEntry[]=[]):string[]{
 if(!text?.trim())return [];
 const notes:string[]=[];
 const covered=new Set(context.flatMap(c=>[...c.ref.matchAll(/\d+/g)].map(m=>m[0])));
 // References an agent cannot follow: "task 1917", "design 1884", "decision 333045", or a bare number
 // of four or more digits. #N is an issue or pull request of the repository, which an agent can read.
 const refs=new Set<string>();
 for(const m of text.matchAll(/\b(task|tasks|decision|design|message|review|verdict|triage|room|draft|revision|comment)\s+(?:#\s*)?(\d{1,15})\b/gi))
  if(!covered.has(m[2]!))refs.add(`${m[1]} ${m[2]}`);
 for(const m of text.matchAll(/(?<![#\w.\/-])(\d{4,15})(?![\w.]*\d)(?!%)/g)){
  const n=m[1]!;
  if(covered.has(n)||[...refs].some(r=>r.endsWith(' '+n)))continue;
  // A year is not a reference.
  if(/^(19|20)\d\d$/.test(n)&&/\b(in|since|until|of|year)\s*$/i.test(text.slice(0,m.index)))continue;
  refs.add(n);
 }
 if(refs.size)notes.push(`The instructions refer to ${[...refs].slice(0,8).map(r=>`"${r}"`).join(', ')}${refs.size>8?' and more':''}: the agent sees only its own item's room, so a bare number means nothing to it. Attach the work with context [{task: N}, {message: SEQ}, {item: "owner/repo#N"}], or say in words what it decided.`);
 const lines=[...new Set([...text.matchAll(service)].map(m=>m[1]!))];
 if(lines.length)notes.push(`The instructions contain ${lines.map(l=>`${l}:`).join(', ')}, which are lines agents write in their final report, not instructions. ${lines.includes('SCOPE')?'Give scope as a field (item_give scope: "partial" or "fix"). ':''}Say what you need in sentences.`);
 const words=text.trim().split(/\s+/).length;
 if(words>150)notes.push(`The instructions are ${words} words. Keep them to what this task needs past its role, in three short parts: Goal, Must not change, Done when (about 150 words at most); put referenced work in context.`);
 const loud=[...new Set([...text.matchAll(/\b[A-Z]{3,}\b/g)].map(m=>m[0]).filter(w=>!acronyms.has(w)&&!lines.includes(w)))];
 if(loud.length>=2)notes.push(`The instructions shout (${loud.slice(0,5).join(', ')}): capitals do not make a rule clearer to an agent. Write plain sentences, and put what must not change under "Must not change".`);
 return notes;
}

// Briefs without context (HUB.md, Instructions and context): the item already has history (earlier tasks on
// it, on its draft's pull request or, for a draft's pull request, on its issue) and the brief attaches none of
// it, or the instructions are a line. Warnings only: they never refuse the work. exclude: the task just given.
export function historyNotes(db:Rdb,repo:string,number:number,o:{instructions?:string,context:readonly unknown[],exclude?:number}):string[]{
 const notes:string[]=[];
 const numbers=new Set<number>([number]);
 const issue=db.get<{number:number,pull_url:string|null}>('draft',Object.assign(raw('(or (== number @n) (in (lower pull_url) @u))',{n:number,u:pullUrls(db,repo,number)}),{repo:ci(repo)}),
  {order:[['id','desc']]});
 if(issue){numbers.add(issue.number);const p=Number(/\/pull\/(\d+)$/.exec(issue.pull_url??'')?.[1]);if(Number.isSafeInteger(p)&&p>0)numbers.add(p)}
 const list=[...numbers];
 const earlier=db.count('task',{repo:ci(repo),number:oneOf(list),parent:null,id:ne(o.exclude??0)});
 if(earlier>0&&!o.context.length)notes.push(`This item has ${earlier} earlier task${earlier===1?'':'s'}: give the relevant ones in context ({task: N} with a note on why each matters) and say why this step now. The agent sees none of them otherwise.`);
 const words=o.instructions?.trim()?o.instructions.trim().split(/\s+/).length:0;
 if(words>0&&words<25)notes.push(`The instructions are ${words} word${words===1?'':'s'}: say what this task is to achieve and why now, what must not change and when it is done (Goal, Must not change, Done when), with the work it continues in context.`);
 return notes;
}
