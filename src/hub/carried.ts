import {parseContext,verdictOf,type Coordinator,type Task} from './coordinator';
import {taskEntry} from './context';
import {contextLimits} from '../shared/context';
import {isWriter} from './rules';
import {RETRO,supersededBy} from './catalog';
import {ci,ne,raw,type Rdb} from './rdb';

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
 const draft=db.get<{id:number,published_rev:number|null,pushed_sha:string|null}>('draft',{state:ne('closed'),pull_url:ci(`https://github.com/${repo}/pull/${number}`)});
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

// What a task given to answer carried findings is asked, past its role.
export function dispositionText(carried:Carried[]):string{
 const tasks=carried.map(c=>c.task);
 return ['## Findings of a role that no longer exists',
  '',
  `${carried.map(c=>`${c.role} (task ${c.task}, at ${c.where})`).join(', ')} asked for changes, and ${carried.length===1?'that role no longer exists':'those roles no longer exist'}: `+
  `${carried.length===1?'its findings come':'their findings come'} to you (attached as context). Check each against the current head, as well as your own review.`,
  '',
  'For each of those tasks, put one line in your final report, before the VERDICT line:',
  '',
  ...tasks.map(t=>`${asked(t)} — why`),
  '',
  'addressed: the head fixes it (say what shows it); obsolete: it no longer applies (say why); outstanding: it still stands. A task with no line stays outstanding, and so does the pull request\'s merge gate.'].join('\n');
}

// Hands a live task of the role they are carried to the findings it has not been handed yet: each source
// task as context (first, with what it had), and a disposition of each asked for in its instructions. A task
// given (item_give) or opened by a rule, new or already running, is asked once per source task.
export function handCarried(db:Rdb,coord:Pick<Coordinator,'setContext'|'instruct'>,id:number,carried:Carried[]){
 if(!carried.length)return;
 const t=db.get<{context:string|null,instructions:string|null}>('task',{id,credit_selection:null},{cols:['context','instructions']});
 if(!t)return;
 const hub={token:'hub',scope:'hub'},had=parseContext(t.context);
 const add=carried.filter(c=>!had.some(e=>e.ref===`task ${c.task}`))
  .map(c=>taskEntry(db,Number(c.task),`${c.role}'s change request (task ${c.task}): ${c.role} no longer exists, so it is carried to ${c.to}. Dispose of it: ${asked(c.task)}`));
 // The context holds contextLimits.entries: what it had is kept, the source tasks past it are named in the instructions only.
 const room=Math.max(0,contextLimits.entries-had.length);
 if(add.length&&room)coord.setContext(id,[...add.slice(0,room),...had],undefined,hub);
 const ask=carried.filter(c=>!(t.instructions??'').includes(asked(c.task)));
 if(ask.length)coord.instruct(id,dispositionText(ask),{append:true,by:hub});
}
