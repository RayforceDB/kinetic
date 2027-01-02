import {createHash} from 'node:crypto';
import {ci,oneOf,type Rdb} from './rdb';
import {LEAD_WIRE} from '../shared/bus';
import {Refused,type By,type Task} from './coordinator';
import {settledAt,settledAtMany} from './decisions';
import {delivers,draftById,pinned,repliedTo} from './drafts';
import {knownText,textDigest,type ItemText,type Known} from './item-text';
import {keptEvents} from './kept-events';
import {mentionList} from './messages';
import {acceptanceSaid,triageOf} from './quality';
import {createRoom,itemRoom} from './rooms';
import {isWriter} from './rules';
import {readinessRepos} from './settings';
import {repliedTo as repliedToMany} from './settle';
import type {Emit,Store} from './store';

// The readiness record (HUB.md, Readiness): what the lead or an operator agreed before a writer starts, its outcome,
// constraints, verification and any open question with who answers it, tied to the exact version it was agreed for. In a
// project with the setting readiness on, a writer without a current record stays queued: it has no attempt, holds no node,
// and its task says who acts next. The last word is the coordinator's, in the write that creates an attempt (assignTo), so
// it holds however the writer came to the queue. Reading roles never meet it, nor subtasks, whose work goes to their parent
// alone (drafts.ts, delivers).
//
// A record is current while the basis it was agreed for is the task's basis now: a hash of each input of its assignment.
// Nothing is filled in for older tasks, as the basis is read from what the hub has. Records are only added: n is the latest.
//
// The record holds the item's title and text it was agreed for (item-text.ts), and those are what its writer is sent
// (coordinator.ts, sentText), not the task's, which stay as it opened. So what is confirmed and what is sent are one copy.
// While the hub does not know the text, or not which of two is the later, no record is current and none can be confirmed.
//
// task.readiness  subject the task id, data {n, digest, by, question?, clarifies?}: a record was added
// task.unready    subject the task id, data {key, state, changed, next}: the item's room was told, once per key

export const maxReadiness=2000;
export type Basis=Record<keyof typeof labels,string|number|null>;
// What each part of the basis is called where a task says what changed.
const labels={item:'item',role:'role',commit:'commit',base:'base branch',revision:'draft revision',issue:'issue title or text',instructions:'instructions',context:'attached context',
 scope:'scope',consolidation:'consolidation mark',triage:'triage',answers:'answers in the item\'s room'};
/** The names a task gives of what changed since a record was agreed (Readiness.changed): those of its basis, and task, for
 * a record that is another task's. Names only, never what they are. */
export const changedNames:ReadonlySet<string>=new Set([...Object.values(labels),'task']);
type Content={outcome:string,constraints:string,verification:string,question:number|null,answer_by:string|null};
export type Agreement=Content&{task:number,n:number,repo:string,number:number,basis:string,digest:string,by:string,at:number,title:string|null,body:string|null};
// current: a writer may start. missing: no record for its item yet. outdated: the one there is was agreed for another version
// (changed). question: the record's question is open. answered: it was answered since, and the record waits to be confirmed again.
export type State='current'|'missing'|'outdated'|'question'|'answered';
export type Readiness={state:State,digest:string,basis:Basis,changed:string[],next:{act:'confirm'|'answer',who:string}|null,
 // The task's own record, and the one a confirmation starts from: its own, else the item's latest writer's.
 record:Agreement|null,previous:Agreement|null,
 // Two edits of the item's text have no order, so the hub does not know which one holds.
 unsettled?:true};
export const confirms='the lead or an operator';

const sha=(...parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
type Of=Pick<Task,'id'|'repo'|'kind'|'number'|'ref'|'base'|'target'|'role'|'title'|'body'|'parent'|'instructions'|'context'|'scope_given'|'draft'|'draft_rev'>;

/** Whether this task is one a record is for: a writer whose work can go anywhere but to another task. */
export const recorded=(t:{role:string,parent:number|null})=>delivers(t)&&isWriter(t.role);
/** Whether it starts only under a current record: one of those, in a project with the setting on. */
export const gated=(db:Rdb,t:{repo:string,role:string,parent:number|null})=>recorded(t)&&readinessRepos(db).has(t.repo.toLowerCase());

// The item's text as the hub knows it: by what it says, so an edit taken back is none. Not settled, it is like no other.
const textBasis=(k:Known|null)=>!k?null:k.settled?textDigest(k):`unsettled ${k.at}`;

/** The inputs of a task's assignment that an agreement is about. Not among them: its saved patch (every checkpoint changes
 * it), priority, requirements and placement, and where the base branch is now while the task keeps its commit. */
export function basisOf(db:Rdb,t:BasisOf,text=knownText(db,t.repo,t.number)):Basis{return basisWith(db,single(db),t,text)}
function basisWith(db:Rdb,inp:Inputs<RecordSlim>,t:BasisOf,text:Known|null):Basis{
 const issue=t.kind==='issue',tr=issue?inp.triage(t.repo,t.number):null;
 const d=issue&&t.draft!=null?inp.draft(t.draft):null,mark=d?pinned(db,d):null;
 return {item:`${t.repo.toLowerCase()}#${t.number} ${t.kind}`,role:t.role,commit:t.ref,base:t.target??t.base??null,revision:t.draft!=null?`${t.draft}:${t.draft_rev??0}`:null,
  issue:textBasis(text),instructions:sha(t.instructions??''),context:sha(t.context??''),scope:t.scope_given??null,
  consolidation:mark?sha(mark.sources):null,triage:tr?`${tr.id}:${tr.attempts}:${sha(acceptanceSaid(tr.output))}`:null,
  answers:issue?inp.settled(t.repo,t.number).join(':'):null};
}
const digestOf=(b:Basis)=>sha(b);
const parse=(r:{basis:string}):Partial<Basis>=>{try{return JSON.parse(r.basis)}catch{return {}}};
const differs=(was:Partial<Basis>,now:Basis)=>(Object.keys(labels) as (keyof Basis)[]).filter(k=>(was[k]??null)!==now[k]);

export const recordOf=(db:Rdb,task:number)=>db.get<Agreement>('readiness',{task},{order:[['n','desc']]})??null;
const answered=(db:Rdb,r:Pick<Agreement,'question'|'repo'|'number'>)=>r.question===null||repliedTo(db,{seq:r.question,subject:itemRoom(r.repo,r.number)});

// What an evaluation reads of the hub, behind one interface: one task's at a time (single: the queue, its nodes, the board
// and the tools, readinessOf) or many tasks of one project at once (readinessMany: the goal flow). The decision made of
// them (basisWith, stateWith) is one and the same code either way.
type BasisOf=Omit<Of,'title'|'body'>;
type Triage={id:number,attempts:number,output:string|null};
/** A record as the decision needs it. kept: whether it holds the agreed text (its title is not null), where the text
 * itself is not read; a whole record says it by its title. Neither: not known, as for a record only compared with. */
export type RecordSlim=Pick<Agreement,'task'|'n'|'repo'|'number'|'digest'|'basis'|'question'|'answer_by'|'at'>&{title?:string|null,kept?:boolean};
type Inputs<R extends RecordSlim>={
 text(repo:string,number:number):Known|null,
 triage(repo:string,number:number):Triage|null|undefined,
 draft(id:number):{id:number,state:string}|null|undefined,
 settled(repo:string,number:number):[number,number],
 /** The task's own latest record. */
 record(task:number):R|null,
 /** The item's latest record of any task, the one a confirmation starts from where the task has none. */
 previous(repo:string,number:number):R|null,
 answered(r:R):boolean,
};
const single=(db:Rdb):Inputs<Agreement>=>({
 text:(repo,number)=>knownText(db,repo,number),
 triage:(repo,number)=>triageOf(db,repo,number),
 draft:id=>draftById(db,id),
 settled:(repo,number)=>settledAt(db,repo,number),
 record:task=>recordOf(db,task),
 previous:(repo,number)=>db.get<Agreement>('readiness',{repo:ci(repo),number},{order:[['at','desc'],['task','desc'],['n','desc']]})??null,
 answered:r=>answered(db,r),
});
const kept=(r:RecordSlim)=>r.kept??(r.title!==undefined&&r.title!==null);
/** Readiness with the records as read: whole (readinessOf), or as the decision needs them (readinessMany). */
export type ReadinessWith<R extends RecordSlim>=Omit<Readiness,'record'|'previous'>&{record:R|null,previous:R|null};

export function readinessOf(db:Rdb,t:Of):Readiness{return evaluate(db,single(db),t)}
function evaluate<R extends RecordSlim>(db:Rdb,inp:Inputs<R>,t:BasisOf):ReadinessWith<R>{
 const text=inp.text(t.repo,t.number),r=stateWith(db,inp,t,text);
 return text&&!text.settled?{...r,unsettled:true}:r;
}
function stateWith<R extends RecordSlim>(db:Rdb,inp:Inputs<R>,t:BasisOf,text:Known|null):ReadinessWith<R>{
 const basis=basisWith(db,inp as Inputs<RecordSlim>,t,text),digest=digestOf(basis),record=inp.record(t.id);
 const previous=record??inp.previous(t.repo,t.number);
 const confirm={act:'confirm' as const,who:confirms};
 if(!previous)return {state:'missing',digest,basis,changed:[],next:confirm,record,previous};
 const keys=previous.digest===digest?[]:differs(parse(previous),basis),changed=keys.map(k=>labels[k]);
 if(!record)return {state:'outdated',digest,basis,changed:changed.length?changed:['task'],next:confirm,record,previous};
 if(record.question!==null)return inp.answered(record)?{state:'answered',digest,basis,changed,next:confirm,record,previous}
  :{state:'question',digest,basis,changed,next:{act:'answer',who:record.answer_by??'an operator'},record,previous};
 return record.digest===digest&&kept(record)?{state:'current',digest,basis,changed:[],next:null,record,previous}:{state:'outdated',digest,basis,changed:changed.length?changed:[labels.issue],next:confirm,record,previous};
}

/** readinessOf for many tasks of one project, read in batches: a fixed number of queries whatever their number, none of
 * one row at a time, and nothing of another project. Of another task, only what the decision compares with is read: the
 * item's latest record (task, n, time, digest and basis), where a task has none of its own. The records' texts are not
 * read: kept says whether a record holds one. The same decision as readinessOf (stateWith), so the same state, digest,
 * basis, changes and next act; the records as RecordSlim. The tasks are taken as given: whether one is gated, the caller
 * says (gated). The caches the single reads go through (the draft and decision events, kept-events.ts) serve both. */
export function readinessMany(db:Rdb,repo:string,tasks:readonly BasisOf[]):Map<number,ReadinessWith<RecordSlim>>{
 const lower=repo.toLowerCase(),out=new Map<number,ReadinessWith<RecordSlim>>();
 const mine=tasks.filter(t=>t.repo.toLowerCase()===lower);
 if(!mine.length)return out;
 const numbers=[...new Set(mine.map(t=>t.number))],issues=[...new Set(mine.filter(t=>t.kind==='issue').map(t=>t.number))];
 const texts=new Map<number,Known>();
 for(const {number,...r} of db.find<{number:number,title:string,body:string|null,at:number|null,whole:number|null,settled:number,rev:number}>('item_text',{repo:lower,number:oneOf(numbers)},
  {cols:['number','title','body','at','whole','settled','rev']}))texts.set(number,{...r,settled:r.settled===1});
 const triage=new Map<number,Triage>();
 if(issues.length)for(const {number,...r} of db.find<Triage&{number:number}>('task',{repo:ci(repo),number:oneOf(issues),kind:'issue',role:'triage',parent:null,state:'done'},
  {order:[['id','desc']],cols:['id','number','attempts','output']}))if(!triage.has(number))triage.set(number,r);
 const draftIds=[...new Set(mine.flatMap(t=>t.kind==='issue'&&t.draft!=null?[t.draft]:[]))];
 const drafts=new Map((draftIds.length?db.find<{id:number,state:string}>('draft',{id:oneOf(draftIds)},{cols:['id','state']}):[]).map(d=>[d.id,d]));
 const settled=settledAtMany(db,repo,issues);
 const ids=mine.map(t=>t.id),own=new Map<number,RecordSlim>();
 const cols=['task','n','repo','number','digest','basis','question','answer_by','at'];
 for(const r of db.find<RecordSlim>('readiness',{task:oneOf(ids)},{cols}))if((own.get(r.task)?.n??0)<r.n)own.set(r.task,{...r,kept:true});
 if(own.size)for(const r of db.find<{task:number,n:number}>('readiness',{task:oneOf([...own.keys()]),title:null},{cols:['task','n']})){
  const x=own.get(r.task);if(x&&x.n===r.n)x.kept=false;
 }
 // The item's latest record, only for the items of tasks with none of their own: readinessOf's order (time, task, n).
 const bare=[...new Set(mine.filter(t=>!own.has(t.id)).map(t=>t.number))],latest=new Map<number,RecordSlim>();
 const later=(a:RecordSlim,b:RecordSlim)=>a.at!==b.at?a.at>b.at:a.task!==b.task?a.task>b.task:a.n>b.n;
 if(bare.length)for(const r of db.find<RecordSlim>('readiness',{repo:ci(repo),number:oneOf(bare)},{cols})){
  const x=latest.get(r.number);if(!x||later(r,x))latest.set(r.number,r);
 }
 const asked=[...own.values()].filter(r=>r.question!==null).map(r=>({seq:r.question!,subject:itemRoom(r.repo,r.number)}));
 const replied=repliedToMany(db,asked);
 const inp:Inputs<RecordSlim>={
  text:(_,number)=>texts.get(number)??null,
  triage:(_,number)=>triage.get(number)??null,
  draft:id=>drafts.get(id)??null,
  settled:(_,number)=>settled.get(number)??[0,0],
  record:task=>own.get(task)??null,
  previous:(_,number)=>latest.get(number)??null,
  answered:r=>r.question===null||replied.has(r.question),
 };
 for(const t of mine)out.set(t.id,evaluate(db,inp,t));
 return out;
}
/** Whether a queued task may start as far as its readiness goes: the one check for the queue, its nodes and its attempts. */
export const startable=(db:Rdb,t:Of&{role:string,parent:number|null})=>!gated(db,t)||readinessOf(db,t).state==='current';

/** The open writers that wait for a record, by task id. Asked for with each item of a project, so kept until something it
 * is read from changes; never changed by who asks. */
export const unready=(db:Rdb,repo?:string|null):ReadonlyMap<number,Task&{readiness:Readiness}>=>
 !readinessRepos(db).size?none:db.memo(`unready ${repo?.toLowerCase()??''}`,['project_setting','readiness','task','draft','draft_revision','message','event','item_text'],()=>readUnready(db,repo));
const none:ReadonlyMap<number,Task&{readiness:Readiness}>=new Map();
function readUnready(db:Rdb,repo?:string|null):Map<number,Task&{readiness:Readiness}>{
 const on=readinessRepos(db),out=new Map<number,Task&{readiness:Readiness}>();
 if(!on.size||repo!=null&&!on.has(repo.toLowerCase()))return out;
 for(const t of db.find<Task>('task',{state:'open',parent:null,...repo!=null?{repo:ci(repo)}:{}},{order:'id'}))if(gated(db,t)){
  const r=readinessOf(db,t);
  if(r.state!=='current')out.set(t.id,{...t,readiness:r});
 }
 return out;
}

const list=(xs:string[])=>xs.length<2?xs.join(''):`${xs.slice(0,-1).join(', ')} and ${xs.at(-1)}`;
/** Why a writer waits and who acts next, for people: the names of what changed, never its text. asked: with the question's message and who answers it. */
export function readinessText(r:Pick<Readiness,'state'|'changed'|'next'|'record'|'unsettled'>,asked=true):string{
 const text=stateText(r,asked);
 return r.unsettled?`${text} Two different versions of the title or text have the same time, so which one holds is not known: readiness_confirm without digest reads it again.`:text;
}
function stateText(r:Pick<Readiness,'state'|'changed'|'next'|'record'>,asked:boolean):string{
 const q=asked&&r.record?`the question in message ${r.record.question}`:'an open question';
 const since=r.changed.length?` Changed since it was agreed: ${list(r.changed)}.`:'';
 switch(r.state){
  case 'current':return 'Its readiness record is current.';
  case 'missing':return `It waits for a readiness record: none was agreed for this item. Next: ${confirms} confirms one.`;
  case 'outdated':return `It waits: its readiness record is outdated.${since} Next: ${confirms} confirms it for this version.`;
  case 'question':return `It waits for an answer to ${q}.${since} Next: ${asked?r.next!.who:'whoever was asked'} answers it; then ${confirms} confirms the record.`;
  case 'answered':return `It waits: ${q} was answered, and an answer starts nothing by itself.${since} Next: ${confirms} confirms the record.`;
 }
}
const whyOf=(r:Readiness,state:string,asked=true)=>state==='open'||r.state==='current'?readinessText(r,asked):`An agent is at work on what was agreed when it started. A next attempt would wait. ${readinessText(r,asked)}`;
/** What a task and the board show of it. state: the task's; an agent at work goes on under what it started with. texts:
 * with the record's own, for those who see the task. */
export function readinessShown(r:Readiness,state:string,texts=false){
 return {state:r.state,why:whyOf(r,state),changed:r.changed,next:r.next,
  ...texts?{digest:r.digest,...r.previous?{record:{task:String(r.previous.task),n:r.previous.n,...contentOf(r.previous),at:r.previous.at}}:{}}:{}};
}
/** The same for everyone who sees the board: no message, and not who was asked. */
export const readinessPublic=(r:Readiness,state:string)=>({state:r.state,why:whyOf(r,state,false)});
export const contentOf=(r:Content):Content=>({outcome:r.outcome,constraints:r.constraints,verification:r.verification,question:r.question,answer_by:r.answer_by});

/** The record as its writer is told it, in its assignment. */
export function agreedText(r:Agreement):string{
 return ['## Agreed before you start','',`The lead or an operator confirmed this for the version you start from (readiness record ${r.n}). Work to it; what goes past it needs a new agreement first: say so in your report.`,'',
  `Outcome: ${r.outcome}`,...r.constraints?['',`Constraints: ${r.constraints}`]:[],'',`Verification: ${r.verification}`].join('\n');
}

/** The text a record of this task is for now. Refused while there is none to agree on. */
function settledText(db:Rdb,t:Of):ItemText{
 const k=knownText(db,t.repo,t.number),of=`${t.repo}#${t.number}`;
 if(!k)throw new Refused('invalid',`Nothing was recorded: the hub does not know the title and text of ${of}. readiness_confirm without digest reads them`);
 if(!k.settled)throw new Refused('invalid',`Nothing was recorded: two different versions of the title or text of ${of} have the same time, and which one holds is not known. readiness_confirm without digest reads it again`);
 return k;
}
/** An agreement given with an edit (item_give, task_instruct) names the title and text its caller read by their textDigest:
 * nobody is shown the text in that call, and it may have been edited since. */
export function readText(db:Rdb,t:Of,digest:string|undefined):void{
 const of=`the title and text of ${t.repo}#${t.number}`,how='Read them with readiness_confirm without digest (or item_get) and give the text_digest in that answer';
 if(digest===undefined)throw new Refused('invalid',`Nothing was changed: readiness does not say which version of ${of} was read. ${how}`);
 if(digest!==textDigest(settledText(db,t)))throw new Refused('stale',`Nothing was changed: ${of} are not those of that text_digest any more. ${how}`);
}
export type Confirmation={outcome?:string,constraints?:string,verification?:string,question?:number|null,answer_by?:string};
function add(emit:Emit,store:Store,t:Of,r:Readiness,c:Content,by:By,more:Record<string,unknown>={}):Agreement{
 const {title,body}=settledText(store.db,t),n=(r.record?.n??0)+1,row:Agreement={task:t.id,n,repo:t.repo,number:t.number,...c,basis:JSON.stringify(r.basis),digest:r.digest,by:JSON.stringify(by),at:store.now(),title,body};
 store.db.insert('readiness',row);
 emit('task.readiness',String(t.id),{n,digest:r.digest,by,...c.question!==null?{question:c.question}:{},...more},false);
 return row;
}
/** Agrees the record for the version digest names: what a leaves out is the previous record's. Refused, with nothing
 * written, when the task is at another version by now. */
export function confirm(emit:Emit,store:Store,t:Of&{state:string},digest:string,a:Confirmation,by:By):Agreement{
 const {db}=store;
 if(!recorded(t))throw new Refused('invalid',t.parent!==null?`Task ${t.id} is a subtask, whose result goes to its parent: it needs no readiness record`:`Role ${t.role} reads: it needs no readiness record`);
 if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${t.id} is ${t.state}; a readiness record is for live tasks`);
 const r=readinessOf(db,t),was=r.previous;
 if(digest!==r.digest)throw new Refused('stale',`Nothing was recorded: task ${t.id} is not at the version of that digest any more${was&&r.changed.length?` (changed since its latest record: ${list(r.changed)})`:''}. Read it again with readiness_confirm without digest`);
 settledText(db,t);
 const text=(k:'outcome'|'constraints'|'verification')=>{
  const v=a[k]??was?.[k]??'';
  if(typeof v!=='string'||v.trim().length>maxReadiness)throw new Refused('invalid',`${k} is at most ${maxReadiness} characters`);
  if(!v.trim()&&k!=='constraints')throw new Refused('invalid',`Give ${k}: there is no earlier record of this item to take it from`);
  return v.trim();
 };
 const c={outcome:text('outcome'),constraints:text('constraints'),verification:text('verification')};
 // A question still open is not dropped without a word: it is named again, or null says it is settled another way.
 if(a.question===undefined&&was&&was.question!==null&&!answered(db,was))throw new Refused('invalid',`The question in message ${was.question} is still open: give question: ${was.question} to keep waiting for its answer, or question: null if it needs none`);
 const question=a.question??null;
 if(question===null)return add(emit,store,t,r,{...c,question,answer_by:null},by);
 const room=itemRoom(t.repo,t.number),q=db.get<{kind:string,mentions:string}>('message',{seq:question,room},{cols:['kind','mentions']});
 if(q?.kind!=='question')throw new Refused('invalid',`question is the number of a question in ${room} (room_ask)`);
 if(repliedTo(db,{seq:question,subject:room}))throw new Refused('invalid',`The question in message ${question} was answered: confirm with question: null`);
 // By default whom it was put to: the people, where the lead or the advisor only heard it too.
 const put=mentionList(q.mentions.trim().split(' ')),people=put.filter(x=>x!=='lead'&&x!=='advisor');
 const who=(a.answer_by??(question===was?.question?was.answer_by:null)??(people.length?people:put).join(', ')).trim();
 if(!who||who.length>200)throw new Refused('invalid','Give answer_by: who answers the question');
 return add(emit,store,t,r,{...c,question,answer_by:who},by);
}
/** The same agreement for the task as it is now, after an edit that only made it clearer. */
export const clarified=(emit:Emit,store:Store,t:Of,by:By):Agreement=>{
 const r=readinessOf(store.db,t),was=r.record!;
 return was.digest===r.digest?was:add(emit,store,t,r,contentOf(was),by,{clarifies:true});
};

/** Tells the item's room that a writer waits, why and who acts next: once for each version and state, however often asked. */
export function tellUnready(emit:Emit,store:Store,t:Task,r:Readiness):boolean{
 const key=`${r.state} ${r.digest}`,told=keptEvents(store.db,'task.unready',['task.unready'],e=>String(JSON.parse(e.data).key));
 if(told.by.get(String(t.id))?.includes(key))return false;
 const room=itemRoom(t.repo,t.number);
 createRoom(emit,store,room,false);
 emit('task.unready',String(t.id),{key,state:r.state,changed:r.changed,next:r.next},false);
 emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,task:t.id,
  text:`@lead Task ${t.id} (${t.role}) has not started. ${readinessText(r)} readiness_confirm {task: "${t.id}"} shows what to confirm.`},false);
 return true;
}
