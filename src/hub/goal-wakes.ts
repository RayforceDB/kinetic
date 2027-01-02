import {LEAD_WIRE} from '../shared/bus';
import {keptEvents} from './kept-events';
import {oneOf} from './rdb';
import {CONTROL_ROOM} from './room-names';
import {createRoom,leadNotesRoom} from './rooms';
import type {Emit,Store} from './store';

// Goals that stopped moving: the lead's goals (goals.ts, goalLedger) are read at start and then every `everyMs`. A goal
// that is neither paused nor done and has made no progress for `idleMs` is told to the lead first, in the project's
// follow-ups room (#lead/follow-ups/OWNER/REPO, private to the lead and the operators), as a note routed to the lead, which
// the lead program takes as a turn (lead/src/digest.ts). Once `escalateMs` has passed after that note and the goal has
// still not moved, it goes up to the advisor as a question in #control, which advice_wanted lists until it is answered.
// A reply to the note is an acknowledgement, never a resolution: it is said in the question (who replied, when, which
// message), and the question is asked all the same. Only the goal moving, or being paused or done, ends it. While it does
// not, the lead is reminded every `remindMs` (a new round) and the advisor asked again, unless its last question is still
// unanswered. On a hub without an advisor token nothing goes up; an advisor added later is asked at the next look.
// It only tells: it opens, gives, assigns, approves, releases and holds nothing, and changes no goal.
//
// Each goal is its own: goals of one project, sharing tasks or not, are told apart, one note each.
//
// What counts as progress is what moved, never what was planned: the goal's progress_at, and of its tasks their
// opening, an attempt beginning or ending and their end. updated_at and revision change with every edit of the plan
// (next, blocker, title, priority) and count for nothing, so planning alone neither puts a reminder off nor tells it
// again. A goal seen paused or done, and seen live again later, starts its clock when the hub saw it live again.
//
// Why it waits, from its tasks (the goal's `tasks`), at the time of the look:
//  - running: a task of it is assigned: work is going on, so it is not idle whatever its age.
//  - approval: a task of it waits on an approval and none runs: stalled on someone's decision. Told, never decided here.
//  - queued: tasks of it are open and none runs: stuck in the queue (no node may take them, or held back).
//  - tasks-done: every task of it ended and nothing follows: the lead gives the next step or closes the goal.
//  - no-tasks: it has no task at all.
// A goal marked blocked is told as blocked unless it runs.
//
// An idle spell is an episode, named by the time of the last progress (`episode`), told in rounds (0, 1, ...). What was
// told is read from the log (kept-events.ts: read once, then from the last event on), never kept in memory, so a restart
// repeats nothing. A look that finds nothing new writes nothing, a paused goal's neither. An episode that ends after it went
// up (the goal moved, was paused or done, or is gone) has its open questions answered in #control by the hub, so the
// advisor's list does not keep them.
//
// What goes where: the note in the follow-ups room names the goal's title, next step and blocker. #control is read by the
// operators and the advisor too, so the question there says only the goal's key, a reason code, how long, and the
// acknowledgement; the events carry no title, next step or blocker either.
//
// The events are private (subject goal:KEY, on the bus topic capacity like hub.idle): a lead or operator token and
// operators signed in on the board see them, never a node nor a public board.
//
// hub.goal_idle      {key, repo, episode, round, reason, idle_ms, open, waiting, ended, room, note}
// hub.goal_escalated {key, episode, round, reason, note, question, acknowledged: {seq, at, by, name} | null}
// hub.goal_settled   {key, episode, why: 'moved'|'paused'|'done'|'gone', questions}: questions, those the hub answered.
// hub.goal_state     {key, status: 'paused'|'done'|'active'|'blocked'}: a goal seen held (paused, done) or live again after it.

export type GoalStatus='active'|'blocked'|'paused'|'done';
/** A goal as goals.ts (goalLedger(store).list()) gives it: timestamps in epoch ms. */
export type Goal={key:string,repo:string,title:string,priority:number,budget:number,tasks:number[],status:GoalStatus,next:string,
 blocker:string,updated_at:number,progress_at:number,revision:number};
export type IdleReason='approval'|'queued'|'tasks-done'|'no-tasks'|'blocked';
export type GoalIdle={key:string,repo:string,episode:number,reason:IdleReason,idle_ms:number,open:number[],waiting:number[],ended:number[]};
export type GoalWakeOptions={
 /** The goals now (goals.ts goalLedger(store).list()); injected so tests and hubs without goals give their own. */
 list:()=>Goal[],
 idleMs?:number,escalateMs?:number,everyMs?:number,
 /** Between two rounds of one episode: the lead reminded again, the advisor asked again (at least escalateMs). */
 remindMs?:number,
 /** Whether the hub has an advisor (an unrevoked advisor token). */
 advisor?:()=>boolean,
 /** Look once at construction (default true); a hub that reconciles first calls check() itself. */
 atStart?:boolean,
 /** Timer: calls fn every ms until the returned function is called. */
 every?:(ms:number,fn:()=>void)=>()=>void,
 log?:(line:Record<string,unknown>)=>void,
};

export const GOAL_IDLE='hub.goal_idle',GOAL_ESCALATED='hub.goal_escalated',GOAL_SETTLED='hub.goal_settled',GOAL_STATE='hub.goal_state';
const GOAL_TYPES=[GOAL_IDLE,GOAL_ESCALATED,GOAL_SETTLED,GOAL_STATE];
const HELD=new Set<GoalStatus>(['paused','done']);
const subjectOf=(key:string)=>`goal:${key}`;
const clip=(s:string,n:number)=>{const t=String(s??'').replace(/\s+/g,' ').trim();return t.length>n?`${t.slice(0,n-1)}…`:t};
const hours=(ms:number)=>{const h=Math.round(ms/3600_000);return h>=1?`${h} hour${h===1?'':'s'}`:`${Math.max(1,Math.round(ms/60_000))} minutes`};
const ids=(xs:number[])=>xs.slice(0,10).map(x=>`#${x}`).join(', ')+(xs.length>10?` and ${xs.length-10} more`:'');
// What the question in #control may say of why: no word of the goal's own.
const REASON:Record<IdleReason,string>={approval:'a task of it waits on an approval',queued:'its tasks wait in the queue',
 'tasks-done':'its tasks ended and nothing follows','no-tasks':'it has no task',blocked:'it is marked blocked'};

/** Whether a goal is idle now, and why: null while it is held (paused, done), a task of it runs, or it moved within idleMs.
 * `since` is when the hub last saw it live again after a hold (hub.goal_state), 0 if never. Reads tasks and attempts only. */
export function goalIdle(store:Store,g:Goal,now:number,idleMs:number,since=0):GoalIdle|null{
 if(HELD.has(g.status))return null;
 const {db}=store;
 const list=[...new Set((Array.isArray(g.tasks)?g.tasks:[]).filter(t=>Number.isSafeInteger(t)&&t>0))];
 const tasks=list.length?db.find<{id:number,state:string,created_at:number,ended_at:number|null}>('task',{id:oneOf(list)},{cols:['id','state','created_at','ended_at']}):[];
 if(tasks.some(t=>t.state==='assigned'))return null;
 const waiting=tasks.filter(t=>t.state==='waiting').map(t=>t.id),open=tasks.filter(t=>t.state==='open').map(t=>t.id);
 const ended=tasks.filter(t=>t.state!=='open'&&t.state!=='waiting').map(t=>t.id);
 // The last time something moved: progress the goal recorded (or, before any, when it was written), its tasks, a resume.
 let last=Math.max(0,since,Number(g.progress_at)>0?Number(g.progress_at):Number(g.updated_at)||0);
 for(const t of tasks)last=Math.max(last,t.created_at??0,t.ended_at??0);
 if(list.length)for(const a of db.find<{assigned_at:number,ended_at:number|null}>('attempt',{task:oneOf(list)},{cols:['assigned_at','ended_at']}))
  last=Math.max(last,a.assigned_at??0,a.ended_at??0);
 if(now-last<idleMs)return null;
 const reason:IdleReason=g.status==='blocked'?'blocked':waiting.length?'approval':open.length?'queued':tasks.length?'tasks-done':'no-tasks';
 return {key:g.key,repo:g.repo,episode:last,reason,idle_ms:now-last,open,waiting,ended};
}

type Row={seq:number,ts:number,type:string,d:Record<string,any>};
type Told={ts:number,episode:number,round:number,note:number,room:string};
type Up={ts:number,episode:number,round:number,question:number};
// What the log says of one goal, folded from its kept events.
type Fold={state:{status:GoalStatus,ts:number}|null,told:Told[],ups:Up[],settled:Set<number>};
function fold(rows:readonly Row[]):Fold{
 const f:Fold={state:null,told:[],ups:[],settled:new Set()};
 for(const r of rows){
  if(r.type===GOAL_STATE)f.state={status:r.d.status,ts:r.ts};
  else if(r.type===GOAL_IDLE)f.told.push({ts:r.ts,episode:r.d.episode,round:r.d.round??0,note:r.d.note,room:r.d.room});
  else if(r.type===GOAL_ESCALATED)f.ups.push({ts:r.ts,episode:r.d.episode,round:r.d.round??0,question:r.d.question});
  else if(r.type===GOAL_SETTLED)f.settled.add(r.d.episode);
 }
 return f;
}
type Ack={seq:number,at:number,by:'lead'|'operator'|'token',name:string};
type Step=(emit:Emit)=>void;

export function goalWakes(store:Store,o:GoalWakeOptions){
 const {db}=store;
 const idleMs=o.idleMs??60*60_000,escalateMs=o.escalateMs??60*60_000,everyMs=o.everyMs??5*60_000;
 const remindMs=Math.max(o.remindMs??24*3600_000,escalateMs+1);
 const log=o.log??(()=>{});
 const warn=(error:unknown,goal?:string)=>log({level:'warn',job:'goal-wakes',...goal?{goal}:{},error:String((error as Error)?.message??error).slice(0,300)});
 const kept=()=>keptEvents<Row>(db,'goal.wakes',GOAL_TYPES,r=>({seq:r.seq,ts:r.ts,type:r.type,d:JSON.parse(r.data)}));
 const notHub=(m:{from_kind:string,from_name:string|null})=>!(m.from_kind===LEAD_WIRE&&m.from_name==='hub');
 // The latest reply to the episode's notes by someone other than the hub: the lead, an operator, or an operator's token.
 function acknowledged(told:Told[]):Ack|null{
  let best:Ack|null=null;
  for(const room of new Set(told.map(t=>t.room))){
   const notes=told.filter(t=>t.room===room).map(t=>t.note);
   for(const m of db.find<{seq:number,ts:number,from_kind:string,from_name:string|null,from_login:string|null,from_scope:string|null}>('message',{room,reply_to:oneOf(notes)},
    {cols:['seq','ts','from_kind','from_name','from_login','from_scope']})){
    if(!notHub(m)||best&&best.seq>m.seq)continue;
    best={seq:m.seq,at:m.ts,by:m.from_kind==='person'?'operator':m.from_scope==='lead'||m.from_scope==='brain'?'lead':'token',name:m.from_login??m.from_name??''};
   }
  }
  return best;
 }
 const answered=(q:number)=>db.find<{from_kind:string,from_name:string|null}>('message',{room:CONTROL_ROOM,reply_to:q},{cols:['from_kind','from_name']}).some(notHub);

 function tellLead(emit:Emit,g:Goal,idle:GoalIdle,round:number,first:Told|undefined){
  const room=leadNotesRoom(emit,store,g.repo);
  // No private room for that name (not a valid OWNER/REPO): nothing is told, and it is tried again at the next look.
  if(!room){warn(`no follow-ups room for ${clip(g.repo,120)}`,g.key);return}
  const why={
   approval:`its task${idle.waiting.length===1?'':'s'} ${ids(idle.waiting)} ${idle.waiting.length===1?'waits':'wait'} on an approval and nothing of it runs`,
   queued:`its open task${idle.open.length===1?'':'s'} ${ids(idle.open)} ${idle.open.length===1?'has':'have'} waited in the queue and nothing of it runs`,
   'tasks-done':`every task of it (${ids(idle.ended)}) ended and nothing follows`,
   'no-tasks':'it has no task',
   blocked:`it is marked blocked${g.blocker?`: ${clip(g.blocker,300)}`:''}`,
  }[idle.reason];
  const text=`@lead ${round?`Reminder ${round}: goal`:'Goal'} "${clip(g.title,120)}" (${g.key}, ${g.repo}) has not moved for ${hours(idle.idle_ms)}${first?` (first told ${hours(store.now()-first.ts)} ago)`:''}: ${why}.`+
   (g.next?` Its next step as planned: ${clip(g.next,300)}.`:'')+
   ` Give it its next step, or pause it or mark it done. Editing its plan or replying here does not count as moving it:`+
   ` if it has not moved ${hours(escalateMs)} after this note, the advisor is asked in ${CONTROL_ROOM}, with what was replied here.`;
  const note=emit('room.message',room,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,goal:g.key,text},false);
  emit(GOAL_IDLE,subjectOf(g.key),{key:g.key,repo:g.repo,episode:idle.episode,round,reason:idle.reason,idle_ms:idle.idle_ms,
   open:idle.open,waiting:idle.waiting,ended:idle.ended,room,note:note.seq},false);
 }
 function askAdvisor(emit:Emit,key:string,idle:GoalIdle,told:Told[],ack:Ack|null){
  const last=told.at(-1)!,first=told[0]!,now=store.now();
  const who=ack?ack.by==='lead'?'the lead':ack.by==='operator'?`the operator ${ack.name}`:`the token ${ack.name}`:'';
  const text=`@advisor The lead's goal ${key} has not moved for ${hours(idle.idle_ms)}: ${REASON[idle.reason]}.`+
   ` The lead was told ${hours(now-first.ts)} ago${told.length>1?`, ${told.length} times`:''}, in its follow-ups room (message ${last.note}); `+
   (ack?`${who} replied ${hours(now-ack.at)} ago (message ${ack.seq}), and it has not moved since.`:'nobody replied there.')+
   ` Look at the goal with the lead, by its key: say what it needs, or whether it should be paused.`;
  createRoom(emit,store,CONTROL_ROOM,false);
  const q=emit('room.message',CONTROL_ROOM,{from:{kind:LEAD_WIRE,name:'hub'},kind:'question',mentions:['advisor'],goal:key,text},false);
  emit(GOAL_ESCALATED,subjectOf(key),{key,episode:idle.episode,round:last.round,reason:idle.reason,note:last.note,question:q.seq,
   acknowledged:ack?{seq:ack.seq,at:ack.at,by:ack.by,name:ack.name}:null},false);
 }
 // An episode that went up and is over: the hub answers its questions nobody answered, so they leave the advisor's list.
 function settle(emit:Emit,key:string,episode:number,ups:Up[],why:'moved'|'paused'|'done'|'gone'){
  const text={moved:`Goal ${key} moved again: nothing is needed now.`,paused:`Goal ${key} was paused: nothing is needed now.`,
   done:`Goal ${key} is done: nothing is needed now.`,gone:`Goal ${key} is no longer on the lead's list: nothing is needed now.`}[why];
  const open=ups.filter(u=>!answered(u.question)).map(u=>u.question);
  for(const q of open)emit('room.message',CONTROL_ROOM,{from:{kind:LEAD_WIRE,name:'hub'},kind:'answer',reply_to:q,mentions:[],goal:key,text},false);
  emit(GOAL_SETTLED,subjectOf(key),{key,episode,why,questions:open},false);
 }
 const unsettled=(f:Fold,keep?:number)=>{
  const by=new Map<number,Up[]>();
  for(const u of f.ups)if(!f.settled.has(u.episode)&&u.episode!==keep)by.set(u.episode,[...by.get(u.episode)??[],u]);
  return by;
 };

 /** What one goal needs written now, decided from what is kept and read: nothing, when nothing changed. */
 function plan(g:Goal,f:Fold,now:number,found:GoalIdle[]):Step[]{
  const steps:Step[]=[];
  const held=HELD.has(g.status),wasHeld=!!f.state&&HELD.has(f.state.status);
  const turned=held!==wasHeld&&(held||!!f.state);
  if(turned)steps.push(emit=>{emit(GOAL_STATE,subjectOf(g.key),{key:g.key,status:g.status},false)});
  const since=held?0:turned?now:f.state?.ts??0;
  const idle=goalIdle(store,g,now,idleMs,since);
  const why=g.status==='paused'?'paused':g.status==='done'?'done':'moved';
  for(const [episode,ups] of unsettled(f,idle?.episode))steps.push(emit=>settle(emit,g.key,episode,ups,why));
  if(!idle)return steps;
  found.push(idle);
  const told=f.told.filter(t=>t.episode===idle.episode),last=told.at(-1);
  if(!last){steps.push(emit=>tellLead(emit,g,idle,0,undefined));return steps}
  const ups=f.ups.filter(u=>u.episode===idle.episode),up=ups.find(u=>u.round===last.round);
  if(!up&&now-last.ts>=escalateMs&&(o.advisor?.()??false)){
   // The advisor's last question on this episode, still unanswered, stands: no second one beside it.
   const prior=ups.at(-1);
   if(!prior||answered(prior.question)){const ack=acknowledged(told);steps.push(emit=>askAdvisor(emit,g.key,idle,told,ack));return steps}
  }
  if(now-last.ts>=remindMs)steps.push(emit=>tellLead(emit,g,idle,last.round+1,told[0]));
  return steps;
 }

 /** One look at every goal; returns what it found idle. Writes only what is new. */
 function check():GoalIdle[]{
  let goals:Goal[];
  // A list that cannot be read says nothing, not that every goal is gone: nothing is told or answered on it.
  try{goals=o.list();if(!Array.isArray(goals))throw new Error('the goal list is not a list')}
  catch(error){warn(error);return []}
  let by:ReadonlyMap<string,readonly Row[]>;
  try{by=kept().by}catch(error){warn(error);return []}
  const now=store.now(),found:GoalIdle[]=[],seen=new Set<string>();
  const run=(key:string,steps:Step[])=>{if(steps.length)store.write(emit=>{for(const s of steps)s(emit)})};
  for(const g of goals){
   if(!g||typeof g.key!=='string'||!g.key||seen.has(g.key))continue;
   // Seen even when it cannot be read further: only a goal missing from the list is gone.
   seen.add(g.key);
   if(typeof g.repo!=='string'||!g.repo){warn('no repo',g.key);continue}
   try{run(g.key,plan(g,fold(by.get(subjectOf(g.key))??[]),now,found))}catch(error){warn(error,g.key)}
  }
  // Goals gone from the list with a question still up.
  for(const [subject,rows] of by){
   const key=subject.slice('goal:'.length);
   if(!subject.startsWith('goal:')||seen.has(key))continue;
   try{const f=fold(rows);run(key,[...unsettled(f)].map(([episode,ups])=>(emit:Emit)=>settle(emit,key,episode,ups,'gone')))}catch(error){warn(error,key)}
  }
  return found;
 }

 const every=o.every??((ms:number,fn:()=>void)=>{const t=setInterval(fn,ms);(t as {unref?:()=>void}).unref?.();return ()=>clearInterval(t)});
 // At start: what stood idle while the hub was down is told now (once: the log says what was told before).
 if(o.atStart!==false)check();
 const cancel=every(everyMs,()=>{check()});
 return {check,stop:cancel};
}
export type GoalWakes=ReturnType<typeof goalWakes>;
