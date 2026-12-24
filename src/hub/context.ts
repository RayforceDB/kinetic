import {ci,ne,oneOf,raw,type Rdb} from './rdb';
import {isRepo} from '../shared/bus';
import {contextLimits,type ContextEntry} from '../shared/context';
import {clip} from './coordinator';
import type {ProjectItems} from './project-items';

// Instructions and context (HUB.md, Instructions and context): an agent sees only its own item's room,
// so work the coordinator refers to travels with the assignment. item_give and task_instruct take
// context [{task}, {message}, {item}], each resolved here into a bounded excerpt (ContextEntry), and their
// answers carry notes on instructions that will be hard for an agent to use (checkInstructions).

export class ContextError extends Error{}
const excerpt=1536;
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

// A task of this hub as a context entry: its role, state, verdict and the end of its final report.
export function taskEntry(db:Rdb,id:number,note?:string):ContextEntry{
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
 const prefix=[`${t.role} on ${t.repo}#${t.number}, ${t.state}${verdict?`, verdict ${verdict}`:''}.`,source.join(' '),
  t.why?`Why it was given: ${head(t.why,300)}`:'',report?'The end of its final report:\n':'No final report.'].filter(Boolean).join('\n');
 // Reserve the report's end even with long refs and why.
 const text=prefix+(report?tail(report,Math.min(excerpt,contextLimits.text-Buffer.byteLength(prefix))):'');
 const url=[t.pull_url,t.comment_url].find(u=>typeof u==='string'&&u.startsWith('https://'));
 return {kind:'task',ref:`task ${t.id}`,title:head(t.title,200),text:clip(text,contextLimits.text),...url?{url}:{},...note?{note}:{}};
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
   out.push({kind:'message',ref:`message ${a.seq} in ${m.subject}`.slice(0,contextLimits.ref),title:`${speakerOf(d.from)}${d.kind&&d.kind!=='message'?` (${d.kind})`:''}`.slice(0,contextLimits.title),
    text:clip(head(String(d.text??''),excerpt),contextLimits.text),...note});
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
 const issue=db.get<{number:number,pull_url:string|null}>('draft',Object.assign(raw('(or (== number @n) (== (lower pull_url) @u))',{n:number,u:`https://github.com/${repo}/pull/${number}`.toLowerCase()}),{repo:ci(repo)}),
  {order:[['id','desc']]});
 if(issue){numbers.add(issue.number);const p=Number(/\/pull\/(\d+)$/.exec(issue.pull_url??'')?.[1]);if(Number.isSafeInteger(p)&&p>0)numbers.add(p)}
 const list=[...numbers];
 const earlier=db.count('task',{repo:ci(repo),number:oneOf(list),parent:null,id:ne(o.exclude??0)});
 if(earlier>0&&!o.context.length)notes.push(`This item has ${earlier} earlier task${earlier===1?'':'s'}: give the relevant ones in context ({task: N} with a note on why each matters) and say why this step now. The agent sees none of them otherwise.`);
 const words=o.instructions?.trim()?o.instructions.trim().split(/\s+/).length:0;
 if(words>0&&words<25)notes.push(`The instructions are ${words} word${words===1?'':'s'}: say what this task is to achieve and why now, what must not change and when it is done (Goal, Must not change, Done when), with the work it continues in context.`);
 return notes;
}
