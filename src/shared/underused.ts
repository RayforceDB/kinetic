import {createHash} from 'node:crypto';

export type BacklogStep='triage'|'fix'|'review'|'round'|'relook';
// The exact step an entry stands for, for whoever must tell an answer to this step from one to another (hub.answered):
// the item, its step and role, the full head of the pull request it is about and the draft revision it starts from where
// those name it, and what made it actionable (trigger: the result, the person's word, the checks at that head). id: a
// digest of all of it (v 1), equal only for the same step. Two steps on the same head differ by their trigger.
export type StepTrigger={kind:'no-task'|'triage'|'untriaged'|'person'|'changes'|'missing-role'|'checks'|'change-request'|'findings'|'carried-findings'|'unreviewed-head',
 task?:number,tasks?:string[],completions?:number[],runs?:number[],event?:number,at?:number,by?:string};
export type StepIdentity={v:1,id:string,repo:string,number:number,kind:'issue'|'pr',step:BacklogStep,role:string,
 head?:string,pull?:number,draft?:{id:number,revision:number},trigger:StepTrigger};
const fullSha=/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// head: the full head the step is about; null when the step needs one and it is not known (then no identity, as for a
// head that is not a full commit id).
type Step={repo:string,number:number,kind:'issue'|'pr',step:BacklogStep,next_role:string};
export function stepIdentity(e:Step,
 x:{trigger:StepTrigger,head?:string|null,pull?:number|null,draft?:{id:number,revision:number}|null}):StepIdentity|undefined{
 const {kind,task,tasks,completions,runs,event,at,by}=x.trigger;
 const positive=(n:unknown)=>Number.isSafeInteger(n)&&Number(n)>0;
 if(e.kind==='issue'&&x.pull&&!x.draft)return undefined;
 if(kind!=='checks'&&runs!==undefined)return undefined;
 if(x.draft&&(!positive(x.draft.id)||!positive(x.draft.revision)))return undefined;
 if(x.pull!==undefined&&(!positive(x.pull)||!x.head))return undefined;
 if(event!==undefined&&!positive(event))return undefined;
 if(task!==undefined&&!positive(task))return undefined;
 if(tasks!==undefined&&(!Array.isArray(tasks)||!tasks.length||tasks.some(t=>typeof t!=='string'||String(Number(t))!==t||!positive(Number(t)))))return undefined;
 const count=tasks?.length??(task===undefined?0:1);
 if(task!==undefined&&tasks!==undefined||!count&&completions!==undefined)return undefined;
 if(count&&(!Array.isArray(completions)||completions.length!==count||completions.some(n=>!positive(n))))return undefined;
 switch(kind){
  case 'changes':case 'findings':case 'carried-findings':
   if(!tasks||(kind==='changes'?!x.draft:!x.pull))return undefined;
   break;
  case 'triage':case 'untriaged':
   if(!task)return undefined;
   break;
  case 'person':case 'change-request':
   if(!event||!Number.isSafeInteger(at)||typeof by!=='string'||!by.trim()||(kind==='person'?!task:!x.pull))return undefined;
   break;
  case 'checks':
   if(!x.pull||x.draft&&!event||!Array.isArray(runs)||!runs.length||runs.some(n=>!positive(n)))return undefined;
   break;
  case 'missing-role':
   if(!x.draft&&!x.pull)return undefined;
   break;
  case 'unreviewed-head':
   if(!x.pull)return undefined;
   break;
  case 'no-task':break;
  default:return undefined;
 }
 if(e.kind==='pr'&&(!x.head||x.pull!==e.number))return undefined;
 if(x.head===null||x.head!==undefined&&!fullSha.test(x.head))return undefined;
 const core={v:1 as const,repo:e.repo.toLowerCase(),number:e.number,kind:e.kind,step:e.step,role:e.next_role,
  ...x.head?{head:x.head}:{},...x.pull?{pull:x.pull}:{},...x.draft?{draft:{id:x.draft.id,revision:x.draft.revision}}:{},trigger:x.trigger};
 const id=createHash('sha256').update(JSON.stringify([core.v,core.repo,core.number,core.kind,core.step,core.role,core.head??null,core.pull??null,
  core.draft?[core.draft.id,core.draft.revision]:null,[x.trigger.kind,x.trigger.task??null,x.trigger.tasks??null,x.trigger.event??null,x.trigger.at??null,x.trigger.by??null,...x.trigger.runs?[x.trigger.runs]:[],...completions?[completions]:[]]])).digest('hex');
 return {...core,id};
}

// Validate both the repeated fields and the digest, including when reading older events.
function valid(e:Step,id:StepIdentity|undefined):id is StepIdentity{
 return id?.v===1&&!!id.trigger&&typeof id.id==='string'&&typeof e.repo==='string'&&id.repo===e.repo.toLowerCase()&&
  id.number===e.number&&id.kind===e.kind&&id.step===e.step&&id.role===e.next_role&&stepIdentity(e,id)?.id===id.id;
}

type ListedStep=Step&{draft?:{id:number,revision:number,issue?:number},pull?:number,
 round?:{from:string,pull:number,tasks?:string[]},kinetic?:{pull:number,blocker:string,legacy:boolean,tasks?:string[]}};
export function matchesStep(e:ListedStep,id:StepIdentity|undefined):id is StepIdentity{
 if(!valid(e,id))return false;
 if(e.draft?.id!==id.draft?.id||e.draft?.revision!==id.draft?.revision||
  e.draft?.issue!==undefined&&e.draft.issue!==id.number||e.pull!==undefined&&e.pull!==id.pull)return false;
 const t=id.trigger,from=t.kind==='change-request'?'review':t.kind;
 if(e.step==='round'){
  if(!e.round||e.round.pull!==id.pull||e.round.from!==from||
   JSON.stringify(e.round.tasks)!==JSON.stringify(t.tasks))return false;
 }else if(e.round!==undefined)return false;
 const blocker=t.kind==='checks'?'checks-failing':t.kind==='carried-findings'?'findings-unresolved':t.kind;
 if(e.kinetic!==undefined&&(!e.kinetic||e.kinetic.pull!==id.pull||e.kinetic.legacy!==!id.draft||
  e.kinetic.blocker!==blocker||JSON.stringify(e.kinetic.tasks)!==JSON.stringify(t.kind==='carried-findings'?t.tasks:undefined)))return false;
 return true;
}

// A projection for the lead's delivery queue. Pass pending listings and receipts from one hub, in any order.
// Keep raw events (including decisions) for replay. A receipt can cover earlier reminders of the same step.
type CapacityEvent={seq:number,type:string,data:any};
export function deliver(arrived:readonly CapacityEvent[]){
 const answered=new Map<string,number>();
 const listings=new Map<number,CapacityEvent>();
 for(const e of arrived){
  if(e.type==='hub.underused')listings.set(e.seq,e);
  if(e.type!=='hub.answered'||e.data?.v!==1)continue;
  const {identity:id,question,answer}=e.data;
  if(!Number.isSafeInteger(question)||question<=0||question>=e.seq||!valid({...id,next_role:id?.role},id))continue;
  if(answer?.kind==='give'&&(typeof answer.task!=='string'||!answer.task||!Number.isSafeInteger(answer.attempt)||answer.attempt<1||
   !Number.isSafeInteger(answer.opened)||answer.opened<=question||answer.opened>=answer.started))continue;
  const proof=answer?.kind==='give'?answer.started:answer?.kind==='ask'?answer.message:
   answer?.kind==='skip'||answer?.kind==='defer'?answer.decided:null;
  if(!Number.isSafeInteger(proof)||proof<=question||proof>=e.seq)continue;
  answered.set(id.id,Math.max(question,answered.get(id.id)??0));
 }
 return [...listings.values()].sort((a,b)=>a.seq-b.seq).flatMap(q=>{
  const {top,as_of}=q.data??{};
  if(!Array.isArray(top))return [{seq:q.seq,top}];
  const remaining=top.filter((x,index)=>{
   if(!Number.isSafeInteger(as_of)||as_of<0||as_of>=q.seq)return true;
   const id=x?.identity;
   if(!matchesStep(x,id))return true;
   // Check uniqueness in this listing, even when the receipt names a later reminder.
   if(top.some((y,i)=>i!==index&&typeof y?.repo==='string'&&y.repo.toLowerCase()===x.repo.toLowerCase()&&y.number===x.number&&y.next_role===x.next_role))return true;
   return (answered.get(id.id)??0)<q.seq;
  });
  return remaining.length?[{seq:q.seq,top:remaining}]:[];
 });
}
