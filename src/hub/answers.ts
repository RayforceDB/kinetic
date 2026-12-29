import {matchesStep,type StepIdentity} from '../shared/underused';
import type {Backlog,BacklogEntry} from './backlog';
import {decidedStep} from './turns';
import {graph,planRef} from './graph';
import type {Task} from './coordinator';
import type {Findings} from './pull-rounds';
import {nonBlocking} from './nudges';
import {ci} from './rdb';
import {itemOf,itemRoom} from './room-names';
import type {HubEvent,Store} from './store';

// Private answer receipts (HUB.md, Exact steps). Listen after commit so a failed give, rolled-back decision or
// uncommitted question can never count. Use the existing log on restart too. A gap in the proof leaves the entry visible.
type Evidence=Pick<HubEvent,'seq'|'type'|'subject'|'data'>;
type Asked={question:number,as_of:number,identity:StepIdentity};

// What may make a step another one: on its items' subjects, or a result of another task on them.
const changes=['item.opened','item.closed','item.updated','item.commented','item.reviewed','item.checks','draft.revised','draft.round','draft.ci','draft.published','draft.closed','draft.superseded','backlog.decided','task.done','task.reopened','task.cancelled','task.abandoned','task.superseded','task.opened','room.message'];
// The most events read between a backlog's read and an answer; more is no proof.
const spanMost=5000;
// Both reads sort run IDs. An incomplete read never matches, even when no failure is expected.
const sameRuns=(actual:number[]|undefined,expected:number[]|undefined)=>actual!==undefined&&expected!==undefined&&
 actual.length===expected.length&&actual.every((run,i)=>run===expected[i]);

export function answers(store:Store,work:Backlog){
 const pending=new Map<string,Promise<void>>();
 let stopped=false;
 const {db}=store,kg=graph(store);
 // Read only recent history of the relevant types. In particular do not scan the whole log for each node start.
 function recent(before:number,types:string[]):Evidence[]{
  return db.historyAfter<{seq:number,type:string,subject:string,data:string}>(Math.max(0,before-spanMost),types,['seq','type','subject','data'])
   .filter(e=>e.seq<before).map(e=>({...e,data:JSON.parse(e.data)}));
 }
 // The steps the latest hub.underused before seq listing each role of the item named (null: listed without one).
 // pull: also an entry whose identity is about that pull request (a draft's, listed on its issue).
 function listed(before:number,repo:string,number:number,o:{role?:string,pull?:boolean}={}):Map<string,Asked|null>{
  const out=new Map<string,Asked|null>(),r=repo.toLowerCase();
  for(const row of recent(before,['hub.underused']).reverse()){
   const d=row.data as {top?:BacklogEntry[],as_of?:unknown};
   for(const e of Array.isArray(d.top)?d.top:[]){
    if(typeof e?.repo!=='string'||e.repo.toLowerCase()!==r||typeof e.next_role!=='string'||o.role!==undefined&&e.next_role!==o.role)continue;
    if(e.number!==number&&!(o.pull&&e.identity?.pull===number))continue;
    if(out.has(e.next_role)){
     // Two candidate steps in the same batch would make the answer ambiguous.
     if(out.get(e.next_role)?.question===row.seq)out.set(e.next_role,null);
     continue;
    }
    const id=e.identity;
    out.set(e.next_role,matchesStep(e,id)&&typeof d.as_of==='number'&&Number.isSafeInteger(d.as_of)&&d.as_of>=0&&d.as_of<row.seq
     ?{question:row.seq,as_of:d.as_of,identity:id}:null);
   }
   if(o.role!==undefined&&out.has(o.role))break;
  }
  return out;
 }
 // Whether nothing from the backlog's read up to the answer (before seq upTo) may have made the step another one.
 // task: the given task itself, whose own events say nothing against it.
 function stands(a:Asked,upTo:number,task?:number):boolean{
  const id=a.identity,nums=new Set([id.number,...id.pull?[id.pull]:[]]);
  const subjects=new Set([...nums].map(n=>`${id.repo}#${n}`)),rooms=new Set([...nums].map(n=>itemRoom(id.repo,n)));
  if(upTo-a.as_of>spanMost)return false;
  // Match the merged replacement guard on legacy missing reviews in backlog and auto-fill.
  if(id.kind==='pr'&&id.trigger.kind==='missing-role'&&kg.supersededBy(id.repo,id.number).some(r=>r.state==='merged'))return false;
  // A writer on an issue starts at the issue's base. Its attached round must prove both the pull head
  // and the trigger. A review round may include only selected threads, leaving the change request out.
  let round:number|undefined;
  if(task!==undefined&&id.kind==='issue'&&id.head){
   if(!id.draft||!id.pull||id.step!=='round')return false;
   const kind=id.trigger.kind==='checks'?'checks':id.trigger.kind==='change-request'?'review':null;
   if(!kind)return false;
   const r=db.get<{id:number,findings:string}>('draft_round',{task,draft:id.draft.id,pull:id.pull,head:id.head,kind,state:'open'},{cols:['id','findings']});
   if(!r)return false;
   const findings=JSON.parse(r.findings) as Findings;
   if(kind==='checks'){
    if(findings.omitted||!sameRuns(findings.runs,id.trigger.runs))return false;
   }else{
    const seq=id.trigger.event;
    if(!seq||seq>a.as_of)return false;
    const event=store.since(seq-1,1)[0],review=event?.data?.review;
    if(event?.seq!==seq||event.type!=='item.reviewed'||event.subject.toLowerCase()!==`${id.repo}#${id.pull}`||
     !Number.isSafeInteger(review?.id)||review.state!=='changes_requested'||review.author!==id.trigger.by||review.commit&&review.commit!==id.head)return false;
    if(!findings.items.some(f=>f.kind==='review'&&f.id===review.id&&f.author===review.author&&f.state==='CHANGES_REQUESTED'))return false;
   }
   round=r.id;
  }
  const span=store.since(a.as_of,spanMost,{types:changes}).filter(e=>e.seq<upTo);
  let tasks:Set<string>|null=null;
  const onItem=(e:Evidence)=>{
   tasks??=new Set([...nums].flatMap(n=>db.find<{id:number}>('task',{repo:ci(id.repo),number:n},{cols:['id']}).map(t=>String(t.id))));
   return tasks.has(e.subject);
  };
  for(const e of span){
   if(e.type==='task.opened'){
    // Even an unsuccessful task of another role changes no-task and the last untriaged task.
    if(e.subject!==String(task)&&(e.data.role===id.role||id.trigger.kind==='no-task'||id.trigger.kind==='untriaged')&&onItem(e))return false;
    continue;
   }
   if(e.type.startsWith('task.')){if(onItem(e))return false;continue}
   if(e.type==='room.message'){if(rooms.has(e.subject)&&e.data?.from?.kind==='person')return false;continue}
   const subject=e.subject.toLowerCase();
   if(!subjects.has(subject))continue;
   if(e.type==='item.checks'&&id.trigger.kind!=='checks'&&id.trigger.kind!=='findings')continue;
   if(round!==undefined&&e.data.draft===id.draft?.id&&e.data.round===round&&e.data.head===id.head){
    if(e.type==='draft.round'&&e.data.task===String(task))continue;
    if(e.type==='draft.ci'&&id.trigger.kind==='checks'&&e.data.state==='fixing')continue;
   }
   if(e.type==='backlog.decided'&&e.data?.role!==id.role)continue;
   if(e.type==='item.updated'){
    const action=e.data?.action,head=typeof e.data?.head==='string'?e.data.head:null;
    if(action==='edited'||action==='reopened')return false;
    // The head it was read at, told again late, is no other step; any other head is.
    if(id.head&&subject===`${id.repo}#${id.pull??id.number}`){if((head!==null||action==='synchronize')&&head!==id.head)return false;continue}
    if(action==='synchronize')return false;
    continue;
   }
   return false;
  }
  return true;
 }
 function receipt(a:Asked,answer:{kind:'give',task:string,attempt:number,opened:number,started:number}|{kind:'skip'|'defer',decided:number}|{kind:'ask',message:number}){
  const subject=`${a.identity.repo}#${a.identity.number}`;
  store.write(emit=>emit('hub.answered',subject,{v:1,identity:a.identity,question:a.question,answer},false));
 }

 function started(e:HubEvent){
  const entries=Array.isArray(e.data?.entries)?e.data.entries as {type?:unknown,agent?:unknown,attempt?:unknown}[]:[];
  const attempt=e.data?.attempt;
  if(!Number.isSafeInteger(attempt)||!entries.some(x=>typeof x?.agent==='string'&&x.agent&&
   x.type==='kinetic.launch'&&x.attempt===attempt))return;
  const id=Number(e.subject);
  if(!Number.isSafeInteger(id))return;
  const t=db.get<Task>('task',{id},{cols:['id','repo','number','kind','role','ref','parent','draft','draft_rev','state','attempts','stale_at']});
  // Begun while it is the node's: a journal that comes after the task was cancelled or superseded proves nothing.
  if(!t||t.parent!==null||t.attempts!==attempt||t.stale_at!==null||(t.state!=='assigned'&&t.state!=='waiting'))return;
  const history=recent(e.seq,['task.opened','hub.answered','plan.created']);
  // A duplicate launch, or another attempt on the same task, proves nothing new.
  if(history.some(x=>x.type==='hub.answered'&&x.data.answer?.kind==='give'&&x.data.answer.task===e.subject))return;
  const opened=history.find(x=>x.type==='task.opened'&&x.subject===e.subject)?.seq;
  if(opened===undefined)return;
  const a=listed(opened,t.repo,t.number,{role:t.role}).get(t.role);
  if(!a)return;
  const s=a.identity;
  if(t.kind!==s.kind||!s.draft&&t.draft!==null)return;
  // A plan may predate this episode. It must have been made for the very same listing or an earlier reminder of it.
  const plan=db.get<{id:number}>('plan',{task:id},{cols:['id']});
  if(plan){
   const made=history.find(x=>x.type==='plan.created'&&x.subject===planRef(plan.id))?.seq;
   const original=made&&listed(made,t.repo,t.number,{role:t.role}).get(t.role);
   if(!original||original.identity.id!==s.id||!stands(original,e.seq,id))return;
  }
  // The task starts from the step's revision, and a task at a pull request's head is at the step's head.
  if(s.draft&&(t.draft!==s.draft.id||t.draft_rev!==s.draft.revision))return;
  if(t.kind==='pr'&&t.ref!==s.head)return;
  if(!stands(a,e.seq,id))return;
  const answer={kind:'give' as const,task:e.subject,attempt,opened,started:e.seq};
  if(s.draft||s.trigger.kind!=='checks'&&s.trigger.kind!=='findings'){receipt(a,answer);return}
  verify(a,answer);
 }
 // Never wait on GitHub in dispatch or a decision. A cached listing cannot prove the blockers at answer time.
 function verify(a:Asked,answer:Parameters<typeof receipt>[1]){
  if(!a.identity.pull){receipt(a,answer);return}
  const give=answer.kind==='give'?answer:null;
  const key=give?give.task:`${a.question}:${a.identity.id}`;
  if(pending.has(key))return;
  // Each caller checked stands and the answer itself at its commit sequence. Later replies,
  // task endings and new listings belong to the next episode, even while GitHub is answering.
  const check=async()=>{
   if(await work.currentPull(a.identity)&&!stopped)receipt(a,answer);
  };
  pending.set(key,check().catch(()=>{/* No proof: leave the question visible. */}).finally(()=>pending.delete(key)));
 }
 function decided(e:HubEvent){
  const d=e.data??{};
  if(typeof d.repo!=='string'||typeof d.number!=='number'||typeof d.role!=='string'||(d.decision!=='defer'&&d.decision!=='skip'))return;
  const a=listed(e.seq,d.repo,d.number,{role:d.role}).get(d.role);
  if(!a||decidedStep.get(e)!==a.identity.id||!stands(a,e.seq))return;
  verify(a,{kind:d.decision,decided:e.seq});
 }
 function question(e:HubEvent){
  if(e.data?.kind!=='question')return;
  const item=itemOf(e.subject);
  if(!item)return;
  // As the backlog counts one (backlog.ts, askedRooms): the lead's, of a person, not about a hold.
  const m=db.get<{from_scope:string|null,about:string|null,mentions:string}>('message',{seq:e.seq},{cols:['from_scope','about','mentions']});
  if(!m||m.from_scope!=='lead'||m.about!==null&&nonBlocking.has(m.about)||!m.mentions.trim().split(' ').some(x=>x!==''&&x!=='lead'&&x!=='brain'&&x!=='advisor'))return;
  for(const a of listed(e.seq,item.repo,item.number,{pull:true}).values())
   if(a&&stands(a,e.seq))verify(a,{kind:'ask',message:e.seq});
 }
 const off=store.listen(e=>{
  if(e.type==='task.journal')started(e);
  else if(e.type==='backlog.decided')decided(e);
  else if(e.type==='room.message')question(e);
 });
 return {stop(){stopped=true;off()},idle:()=>Promise.all(pending.values())};
}
