import type {Choice} from '../shared/choices';
import {parseContext,type Task} from './coordinator';
import {gated,readinessOf,readinessPublic,readinessShown} from './readiness';
import {CONTROL_ROOM,itemOf,itemRoom,roomOfTask,taskRoom,taskOf,taskOfMessage,toMessage,passedMs,type Message,type Reader,type Rooms} from './rooms';
import type {Access,Who} from './access';
import {redact,type Store} from './store';
import {defaultRole} from './github-events';
import {catalog,catalogRole,kindOf} from './catalog';
import {knownClosed,outcome} from './item-events';
import {mainModel} from '../shared/bus';
import type {Rules} from './rules';
import type {Capacity} from './capacity';
import {ci,gt,ge,ne,noneOf,notNull,oneOf,raw,likePattern,type FindOptions,type Where} from './rdb';
import {currentName,isNamed} from './project-identity';

// What the board reads over the bus (ARCHITECTURE.md, The board): one snapshot
// for the first paint, one task at a time and a person's recent messages, each
// filtered for whoever asks (access.ts). The public side is what the REST API
// and public events already show: task cards, whose agent works on what, usage,
// public rooms. Node identities, private threads and journals never reach a
// viewer who may not see them.

const recentMs=7*24*3600_000;
// How far back "Needs you" looks for questions and mentions (approvals wait as long as their task, a question about a
// hold as long as the hold).
const needsMs=30*24*3600_000;
// A question put aside for later (needs.dismiss later) and still unanswered this long after comes back to "Needs you".
export const backAfterMs=24*3600_000;
// An entry of "Needs you": an approval the person may decide, a question put to them, a message that
// mentions them (@login, @operators for an operator, @maintainers for a maintainer of the room's
// project). to: how it addresses them. request: the message's seq.
export type Need={kind:'approval'|'question'|'mention',request:number,ts:number,room:string,task:number|null,repo?:string,number?:number,role?:string,
 from:Record<string,unknown>,text:string,options?:Choice[],derived?:true,to?:'you'|'operators'|'maintainers',
 // passes: the question the lead passed on as this one (its seq).
 passes?:number,
 // lead_until: until when the question was the lead's first (ms): when it came to the viewer.
 lead_until?:number,
 // back: a question the viewer put aside then (ms), back on the list because nobody answered it since; back_since: since when (ms).
 back?:number,back_since?:number};
// A card: the task's columns, and from its attempts the live one, who and which agents worked on it, its handoffs and usage.
const cardCols=['id','parent','repo','kind','number','role','title','state','priority','attempts','created_at','ended_at','comment_url','pull_url',
 'merged_at','closed_at','review_state','checks','stale_at','verdict','draft_rev'];
type Att={task:number,n:number,account:number|null,login:string|null,agent:string|null,models:string|null,tier:string|null,effort:string|null,effort_unsupported:string|null,
 assigned_at:number,outcome:string|null,entries:number,checkpoint:number,input_tokens:number,output_tokens:number,cost_usd:number};
const attCols=['task','n','account','login','agent','models','tier','effort','effort_unsupported','assigned_at','outcome','entries','checkpoint','input_tokens','output_tokens','cost_usd'];
const worked=(a:Att)=>a.outcome==='done'||a.entries>0||a.checkpoint>=0;
const handoffs=new Set(['yield','lost','failed','handoff']);
const round6=(n:number)=>Math.round(n*1e6)/1e6;
const json=(v:string|null)=>{if(v===null)return null;try{return JSON.parse(v)}catch{return null}};
export type Card=Record<string,unknown>&{id:number,repo:string,state:string};
// The log's head at a person's first look (room_read with no room): a room they had no cursor of then, because they could not
// read it yet (GitHub answered late or said no), starts there as it would have had they read it then. An account from before
// this has none, and such a room starts from the beginning, as before.
export const firstLook='';
/** How far a person read these rooms: the later of their own cursor and their first look (firstLook), else not at all (no entry).
 * A cursor a room got after the first look may be older than it (room.seen of an older seq): the first look still covers that. */
export function readTo(db:Store['db'],account:number,rooms:string[]):Map<string,number>{
 const rows=db.find<{room:string,seq:number}>('room_read',{account,room:oneOf([...new Set([...rooms,firstLook])])},{cols:['room','seq']});
 const own=new Map(rows.map(r=>[r.room,r.seq])),base=own.get(firstLook);
 return new Map(rooms.flatMap(r=>{const o=own.get(r),seq=o===undefined?base:base===undefined?o:Math.max(o,base);return seq===undefined?[]:[[r,seq] as [string,number]]}));
}
// An attempt's models column as the views show it: models {name: tokens} and model, the main one (both null when unknown).
export const modelsField=(v:unknown)=>{let m:Record<string,number>|null=null;try{m=typeof v==='string'?JSON.parse(v):null}catch{}return {models:m,model:mainModel(m)}};
// as: the task's attempts, by n.
const card=(r:Record<string,unknown>,as:Att[]):Card=>{
 const {merged_at:_m,closed_at:_c,review_state:_r,checks:_k,...rest}=r;
 const a=as.find(x=>x.outcome===null);
 const live=a?{login:a.login,agent:a.agent,models:json(a.models),tier:a.tier,effort:a.effort,effort_unsupported:a.effort_unsupported,since:a.assigned_at,attempt:a.n,
  input_tokens:a.input_tokens,output_tokens:a.output_tokens,cost_usd:a.cost_usd}:null;
 // Who worked on it, each account once in the order they first did; the agents likewise.
 const accounts=new Map<number|null,string>(),agents=new Set<string>();
 for(const x of as){if(x.login!==null&&worked(x)&&!accounts.has(x.account))accounts.set(x.account,x.login);if(x.agent!==null)agents.add(x.agent)}
 const sum=(f:(x:Att)=>number)=>as.reduce((s,x)=>s+f(x),0);
 return {...rest,live:live?{...live,model:mainModel(live.models)}:null,contributors:[...accounts.values()],agents:[...agents],
  handoffs:as.filter(x=>x.outcome!==null&&handoffs.has(x.outcome)).length,
  usage:{input_tokens:sum(x=>x.input_tokens),output_tokens:sum(x=>x.output_tokens),cost_usd:round6(sum(x=>x.cost_usd))},outcome:outcome(r)} as unknown as Card;
};
// A message's mentions as text (json_each: an array's elements, an object's values, a single value as itself).
const mentionsOf=(d:any):string[]=>{const m=d.mentions;return (Array.isArray(m)?m:m!==null&&typeof m==='object'?Object.values(m):m==null?[]:[m]).filter(x=>x!=null).map(x=>typeof x==='object'?JSON.stringify(x):String(x))};
// A message's lead_until is over (or it has none).
const leadOver=(until:unknown,now:number)=>until==null||(typeof until==='number'||typeof until==='boolean'?Number(until)<=now:false);
// The board's columns.
export const column=(state:string)=>state==='open'?'todo':state==='assigned'?'doing':state==='waiting'?'waiting':state==='done'?'done':'closed';
// Public task events, in the order they happened: the task's history as anyone may see it.
const timelineTypes=['task.opened','task.stale','result.merged','result.closed','result.reviewed','result.checks','task.started','task.released','task.handoff','task.waiting','task.resumed','task.done','task.published',
 'task.abandoned','task.cancelled','task.superseded','task.reopened','task.spawned','task.prioritized','task.required','task.instructed'];
// Private timeline events: only those who see the task get them.
const privateTimeline=(type:string)=>type.startsWith('result.')||type==='task.instructed';
const clipText=(v:string,max:number)=>v.length>max?v.slice(0,max)+'…':v;
// Journal entries as the board shows them: very long strings (tool output, file contents) are cut.
function clipEntry(v:unknown,depth=0):unknown{
 if(typeof v==='string')return v.length>4000?v.slice(0,4000)+`… [${v.length-4000} more characters]`:v;
 if(depth>8||v===null||typeof v!=='object')return v;
 if(Array.isArray(v))return v.slice(0,200).map(x=>clipEntry(x,depth+1));
 return Object.fromEntries(Object.entries(v).slice(0,100).map(([k,x])=>[k,clipEntry(x,depth+1)]));
}

type Row={seq:number,ts:number,type:string,subject:string,data:string};
type Activity=Record<string,unknown>&{seq:number,ts:number,type:string};
// One event of a project's activity as the board shows it. In an action.* event by is the token that acted.
function activityOf(r:Row):Activity{
 const d=JSON.parse(r.data),action=r.type.startsWith('action.');
 const text=d.comment?.excerpt??d.review?.excerpt??(d.action==='opened'||d.action==='edited'?d.body?.excerpt:undefined);
 return {seq:r.seq,ts:r.ts,type:r.type,number:d.number,kind:d.kind??'pr',title:d.title??'',action:d.action??null,
  by:action?(d.by?.token??d.by?.login??null):d.by??d.comment?.author??d.review?.author??null,...action&&d.by?.scope?{scope:d.by.scope}:{},
  ...d.label?{label:d.label}:{},...d.merged!==undefined?{merged:d.merged}:{},...d.review?{review:d.review.state}:{},...d.check?{check:d.check.name,conclusion:d.check.conclusion}:{},
  ...d.checks?{checks:d.checks}:{},...d.task&&!action?{task:Number(d.task),item:d.item}:{},...text?{text:String(text).slice(0,300)}:{},
  ...action?{...d.method?{method:d.method}:{},...d.event?{event:d.event}:{},...d.role?{role:d.role}:{},...Array.isArray(d.added)?{added:d.added}:{},
   ...Array.isArray(d.removed)?{removed:d.removed}:{},...d.forced?{forced:true}:{},
   // A give or a withdrawal on the hub (1.5.0): the task it opened or the tasks it cancelled; nothing went to GitHub.
   ...(r.type==='action.item_give'||r.type==='action.autofill')&&d.task?{given:String(d.task)}:{},...d.step?{step:d.step}:{},...Array.isArray(d.cancelled)?{cancelled:d.cancelled}:{},...d.comment?{github:true}:{},...d.via?{via:d.via}:{}}:{},
  url:d.comment?.url??(typeof d.comment==='string'?d.comment:undefined)??d.review?.url??d.url??null};
}

export function board(store:Store,rooms:Rooms,access:Access,more:{rules?:Rules,capacity?:Capacity}={}){
 const {db}=store;
 // Active projects, by name case-folded.
 const activeProjects=()=>db.find<{full_name:string,paused:number}>('projects',{active:1},{cols:['full_name','paused']})
  .sort((a,b)=>{const x=a.full_name.toLowerCase(),y=b.full_name.toLowerCase();return x<y?-1:x>y?1:0});
 // What tokens did on GitHub to an item (action.item_*) and auto-fill's gives.
 const actionTypes=()=>raw('(or (like type @item_action) (== type @autofill))',{item_action:likePattern('action.item_%'),autofill:'action.autofill'});
 const now=()=>store.now();
 const dayStart=()=>{const d=new Date(now());d.setUTCHours(0,0,0,0);return d.getTime()};

 function cards(where:Where,o:FindOptions={}):Card[]{
  const rows=db.find<Record<string,unknown>&{id:number}>('task',where,{...o,cols:cardCols});
  if(!rows.length)return [];
  const as=new Map<number,Att[]>();
  for(const a of db.find<Att>('attempt',{task:oneOf(rows.map(r=>r.id))},{order:[['task','asc'],['n','asc']],cols:attCols})){
   let l=as.get(a.task);if(!l)as.set(a.task,l=[]);l.push(a);
  }
  return rows.map(r=>card(r,as.get(r.id)??[]));
 }
 // What the navigation and the project cards count, without the cards: tasks by state, the hub's and each
 // project's, those done in the last week, and who works on each project now. One pass over the live tasks.
 function counts(){
  const live=db.find<{id:number,repo:string,state:string}>('task',{state:oneOf(['open','assigned','waiting'])},{cols:['id','repo','state']});
  const done=db.find<{repo:string}>('task',{state:'done',ended_at:gt(now()-recentMs)},{cols:['repo']});
  const working=db.find<{task:number,login:string|null}>('attempt',{task:oneOf(live.filter(t=>t.state!=='open').map(t=>t.id)),ended_at:null},{cols:['task','login']});
  const repoOfTask=new Map(live.map(t=>[t.id,t.repo.toLowerCase()]));
  type C={todo:number,doing:number,waiting:number,done:number,working:string[]};
  const all:C={todo:0,doing:0,waiting:0,done:0,working:[]},by:Record<string,C>={};
  const of=(repo:string)=>by[repo.toLowerCase()]??=({todo:0,doing:0,waiting:0,done:0,working:[]});
  for(const t of live){const k=column(t.state) as 'todo'|'doing'|'waiting';all[k]++;of(t.repo)[k]++}
  for(const t of done){all.done++;of(t.repo).done++}
  for(const a of working){const r=repoOfTask.get(a.task);if(r&&a.login&&!of(r).working.includes(a.login))of(r).working.push(a.login)}
  return {...all,working:[...new Set(Object.values(by).flatMap(c=>c.working))],by_repo:by};
 }
 // Who the board is showing things to, and which projects they decide approvals on. unconfirmed: those GitHub has not said
 // yes or no about now (it is slow, or the lookup failed), so their not being in maintains means nothing.
 function viewer(who:Who,projects:{repo:string}[]=activeProjects().map(p=>({repo:p.full_name}))){
  if(who.kind!=='person')return {kind:who.kind,operator:who.kind==='lead',maintains:[] as string[]};
  const repos=projects.map(p=>p.repo),unconfirmed=repos.filter(r=>!access.certain(who,r));
  return {kind:'person',login:who.login,operator:access.operator(who),maintains:repos.filter(r=>access.maintains(who,r)),...unconfirmed.length?{unconfirmed}:{}};
 }
 // The repository a room belongs to: an item's, a task thread's task's, or a project's.
 function repoOf(room:string):string|null{
  const item=itemOf(room);if(item)return item.repo;
  const t=taskOf(room);if(t!==null)return db.get<{repo:string}>('task',{id:t},{cols:['repo']})?.repo??null;
  const m=/^#([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})$/.exec(room);return m?m[1]!:null;
 }
 // What a task's or an item's room is about: the item (its repository as the task has it) and its title.
 function aboutOf(room:string):{repo:string,number:number,kind:string,title:string}|null{
  const item=itemOf(room),t=taskOf(room);
  type About={repo:string,number:number,kind:string,title:string};
  const cols=['repo','number','kind','title'];
  // The item's repository as the room names it, against the task's lowercased.
  const r=item?db.get<About>('task',Object.assign(raw('(== (lower repo) @about_repo)',{about_repo:item.repo}),{number:item.number,parent:null}),{order:[['id','desc']],cols})
   :t!==null?db.get<About>('task',{id:t},{cols}):null;
  return r??(item?{repo:item.repo,number:item.number,kind:'issue',title:''}:null);
 }
 // How a message addresses the viewer: who they are, what they decide (operators, maintainers: the mentions that reach them, else '').
 function addressing(who:Who,room:string){
  const login=who.kind==='person'?who.login:'',repo=repoOf(room);
  const operator=access.operator(who),maintains=!!repo&&access.isMaintainer(who,repo);
  return {login,decides:operator||maintains?1:0,operators:operator?'operators':'',maintainers:maintains||operator?'maintainers':''};
 }
 // Those of these messages that are questions about a hold (nudges.ts): the hub's, or the lead's that passed one on.
 function aboutHold<M extends {about:string|null,passes:number|null}>(ms:M[]):M[]{
  const passed=[...new Set(ms.flatMap(m=>m.passes!==null?[m.passes]:[]))];
  const holds=new Set(passed.length?db.find<{seq:number}>('message',{seq:oneOf(passed),about:'hold'},{cols:['seq']}).map(m=>m.seq):[]);
  return ms.filter(m=>m.about==='hold'||(m.passes!==null&&holds.has(m.passes)));
 }
 // Which of these messages are questions about a hold whose item is known closed: nothing to decide now. They stay in
 // their room, off people's lists and counts until the item is open again.
 function shelved(ms:{seq:number,room:string,about:string|null,passes:number|null}[]):Set<number>{
  const closed=new Map<string,boolean>(),out=new Set<number>();
  for(const m of aboutHold(ms)){
   let c=closed.get(m.room);
   if(c===undefined){const item=itemOf(m.room);closed.set(m.room,c=!!item&&knownClosed(db,item.repo,item.number))}
   if(c)out.add(m.seq);
  }
  return out;
 }
 // The questions that decide the holds standing now, however old: of each hold on an item not known closed the newest
 // one the hub asked since it was given (one given again is another hold), and the lead's that passed one on since the item
 // was last released: the lead gives a hold again to word it anew, before or after it asks, and its question stands until
 // it is answered. By message, a number the questions of one hold share. Found by the holds' rooms, so what it reads grows with the holds.
 function holdDecisions():Map<number,number>{
  const held=new Map(db.find<{repo:string,number:number,at:number}>('pr_hold',{},{cols:['repo','number','at']}).map(h=>[itemRoom(h.repo,h.number),h]));
  const newest=new Map<string,number>();
  if(held.size)for(const q of db.find<{seq:number,room:string,ts:number}>('message',{room:oneOf([...held.keys()]),about:'hold',kind:'question',passes:null},{cols:['seq','room','ts']}))
   if(q.ts>held.get(q.room)!.at)newest.set(q.room,Math.max(newest.get(q.room)??0,q.seq));
  const passed=held.size?aboutHold(db.find<{seq:number,room:string,about:string|null,passes:number|null}>('message',{room:oneOf([...held.keys()]),kind:'question',passes:ne(null)},{cols:['seq','room','about','passes']})):[];
  const out=new Map<number,number>();
  for(const [room,h] of held){
   const own=newest.get(room),copies=passed.filter(m=>m.room===room);
   if(own===undefined&&!copies.length||knownClosed(db,h.repo,h.number))continue;
   const released=copies.length?db.get<{seq:number}>('event',{type:oneOf(['pr.released','draft.released']),subject:ci(`${h.repo}#${h.number}`)},{order:[['seq','desc']],cols:['seq']})?.seq??0:0;
   const all=[...own!==undefined?[own]:[],...copies.flatMap(m=>m.seq>released?[m.seq]:[])];
   for(const seq of all)out.set(seq,all[0]!);
  }
  return out;
 }
 // Of a room's messages since the viewer read it (rows): how many address them (unread, at most 99) and whether others wrote any (fresh).
 // The lead's first counts once its time is over, unless the lead passed it on (a later message passes it). off: see shelved.
 // seqs: those unread, the newest 99, but the lead's first, which come to the viewer by "Needs you" alone.
 type NewsRow={seq:number,room:string,kind:string,from_kind:string,from_login:string|null,lead_until:number|null,passes:number|null,options:number,about:string|null,mentions:string,from_name:string|null};
 const newsCols=['seq','room','kind','from_kind','from_login','from_name','lead_until','passes','options','about','mentions'];
 function news(who:Who,room:string,rows:NewsRow[],off:Set<number>){
  const a=addressing(who,room),t=now(),me=a.login.toLowerCase();
  const passed=new Map<number,number>();
  for(const r of rows)if(r.passes!=null)passed.set(r.passes,Math.max(passed.get(r.passes)??0,r.seq));
  const to=[me,a.operators,a.maintainers].filter(Boolean).map(x=>` ${String(x).toLowerCase()} `);
  let unread=0,fresh=false;
  const seqs:number[]=[];
  // A person's own conversation with the lead: whatever comes there is for them.
  const own=!!me&&room===`#lead/${me}`,control=room===CONTROL_ROOM;
  for(const r of rows){
   if(r.from_kind==='person'&&(r.from_login??'').toLowerCase()===me)continue;
   // The hub's record of what it did is nothing new to read.
   if(r.kind==='note'&&r.from_name==='hub'&&!own)continue;
   fresh=true;
   if(own){if(unread<99)unread++;continue}
   if(off.has(r.seq)||!leadOver(r.lead_until,t)||(r.lead_until!=null&&(passed.get(r.seq)??0)>r.seq))continue;
   if((r.kind==='approval.request'&&a.decides)||((r.from_kind==='person'||r.kind==='question'||r.options===1)&&to.some(x=>r.mentions.includes(x)))||(control&&!!me&&r.mentions.includes(` ${me} `))){
    if(unread<99)unread++;
    if(r.lead_until==null)seqs.push(r.seq);
   }
  }
  return {unread,fresh,seqs:seqs.slice(-99)};
 }
 // Rooms the viewer may read, newest activity first, with their last messages; settled ones (their
 // work is over) marked so, without them. A signed-in person also gets how far they read each room
 // (seen, a seq), how many messages since address them (unread, at most 99: a person's mention of their login
 // (an agent's or the lead's only in a question or a message with options),
 // of @operators for an operator or @maintainers for a maintainer, an approval request they decide)
 // and whether others wrote anything else since (new); with any unread, which (unread_seqs), but those they took off
 // "Needs you": what the board tells after a late yes. Their first look starts with everything read.
 // Of the settled rooms only the settledMax most recently active come.
 // all: every room (the Rooms view, rooms.list), settled ones too; otherwise the snapshot's: the live rooms
 // newest first, at most `top` of them, the lobby and the control room (the menu has it), and any other with something for the viewer.
 function roomList(who:Who,o:{all?:boolean,top?:number}={},recent=3,max=60,settledMax=200){
  // Settled rooms: the most recently active ones only (a hub keeps thousands), and only when all are asked for.
  let settled=0;
  const visible=rooms.list(who as Reader,{settled:!!o.all}).sort((a,b)=>(b.last??0)-(a.last??0)).filter(r=>!r.settled||settled++<settledMax);
  const account=who.kind==='person'&&who.account!==null?who.account:null;
  let cursors=new Map<string,number>();
  if(account!==null){
   const read=db.find<{room:string,seq:number}>('room_read',{account},{cols:['room','seq']});
   cursors=new Map(read.map(r=>[r.room,r.seq]));
   // The first look: what is there is read, also in the rooms they may read only later (firstLook), at the snapshot's seq.
   if(!read.length){
    const t=now(),head=store.head();
    db.tx(()=>{
     for(const r of visible){const seq=r.last??0;db.insert('room_read',{account,room:r.room,seq,at:t},{or:'ignore'});cursors.set(r.room,seq)}
     db.insert('room_read',{account,room:firstLook,seq:head,at:t},{or:'ignore'});cursors.set(firstLook,head);
    });
   }
   const base=cursors.get(firstLook);
   cursors.delete(firstLook);
   if(base!==undefined)for(const r of visible)cursors.set(r.room,Math.max(cursors.get(r.room)??base,base));
  }
  // One query over the message table's columns for every room with something new (messages.ts).
  const ahead=account!==null?visible.filter(r=>r.last&&r.last>(cursors.get(r.room)??0)):[];
  const byRoom=new Map<string,NewsRow[]>();
  if(ahead.length)for(const m of db.find<NewsRow>('message',{room:oneOf(ahead.map(r=>r.room)),seq:gt(Math.min(...ahead.map(r=>cursors.get(r.room)??0)))},
   {cols:newsCols}))(byRoom.get(m.room)??byRoom.set(m.room,[]).get(m.room)!).push(m);
  const off=shelved([...byRoom.values()].flat());
  const aside=new Set(byRoom.size?db.find<{seq:number}>('need_dismissed',{account:account!},{cols:['seq']}).map(r=>r.seq):[]);
  const since=(room:string,seen:number)=>news(who,room,(byRoom.get(room)??[]).filter(r=>r.seq>seen),off);
  // When each room's last message was: one query for every room. (Each room read its last event with
  // since(last-1, 1), which sorted every event after it to take one: a second of the snapshot on prod.)
  const lastTs=new Map(db.find<{seq:number,ts:number}>('event',{seq:oneOf(visible.filter(r=>r.last).map(r=>r.last!))},{cols:['seq','ts']}).map(r=>[r.seq,r.ts]));
  let shown=0;
  const top=o.all?Infinity:o.top??40;
  const kept=visible.filter((r,i)=>i<top||r.room==='#lobby'||r.room===CONTROL_ROOM||(account!==null&&!!r.last&&r.last>(cursors.get(r.room)??0)&&since(r.room,cursors.get(r.room)??0).unread>0));
  return kept.map(r=>{
   const task=taskOf(r.room),about=aboutOf(r.room);
   const full=!r.settled&&shown++<max;
   const lastAt=r.last?lastTs.get(r.last)??null:null;
   const messages=full&&r.messages?rooms.read(who as Reader,r.room,0,recent,recent,true).map(m=>({...m,text:clipText(m.text,600)})):[];
   const seen=cursors.get(r.room)??0,ahead=!!r.last&&r.last>seen;
   const s=account!==null&&ahead?since(r.room,seen):null;
   const read=account!==null?{seen,unread:s?.unread??0,new:s?.fresh??false,...s?.unread?{unread_seqs:s.seqs.filter(q=>!aside.has(q))}:{}}:{};
   return {room:r.room,public:r.public,task,item:about,settled:r.settled,messages:r.messages,last:r.last,last_ts:lastAt,recent:messages,...read};
  });
 }
 // What waits on this viewer ("Needs you"): approvals they may decide, questions put to them and
 // messages that mention them, each until it is answered, decided or dismissed (needs.dismiss); a
 // mention also once they wrote in its room after it. Operators get the same: what addresses them,
 // not every room. Questions and mentions of the last 30 days; a question about a hold as long as that hold stands,
 // one entry for each hold (holdDecisions).
 function needs(who:Who):Need[]{
  const account=who.kind==='person'?who.account:null;
  // What the viewer took off their list: for good, or a question put aside for later (until), which comes back
  // then while nobody answers it, marked so (back: when it was put aside).
  const aside=new Map(account!==null?db.find<{seq:number,at:number,until:number|null}>('need_dismissed',{account},{cols:['seq','at','until']},).map(r=>[r.seq,r]):[]);
  const dismissed=new Set(aside.keys());
  const approvals:Need[]=who.kind==='anonymous'?[]:rooms.waiting().filter(w=>!dismissed.has(w.request)&&(who.kind==='lead'||access.approves(who,w.task)))
   .map(w=>({kind:'approval',request:w.request,ts:w.ts,room:w.room,task:w.task,repo:w.repo,number:w.number,role:w.role,from:w.from,text:w.text}));
  if(who.kind!=='person')return approvals;
  const operator=access.operator(who),me=who.login.toLowerCase(),t=now();
  // The last 30 days' messages that mention the viewer (or operators, maintainers), not their own, unanswered: newest first,
  // at most 500; and the questions about holds, read by their seqs, beside those and past every limit.
  type M={seq:number,ts:number,subject:string,kind:string,fk:string,fl:string,m:unknown,about:string|null,passes:number|null};
  // The message table's columns (messages.ts): those that mention anyone, read without their JSON.
  const addressed=(where:Where)=>db.find<{seq:number,ts:number,room:string,kind:string,from_kind:string,from_login:string|null,about:string|null,passes:number|null,mentions:string}>('message',
   {...where,kind:oneOf(['message','question','note']),mentions:ne(' ')},{cols:['seq','ts','room','kind','from_kind','from_login','about','passes','mentions']})
   .map(r=>({seq:r.seq,ts:r.ts,subject:r.room,kind:r.kind,fk:r.from_kind,fl:r.from_login??'',m:r.mentions.trim().split(' '),about:r.about,passes:r.passes}) as M)
   .filter(r=>['message','question','note'].includes(r.kind)&&!(r.fk==='person'&&r.fl.toLowerCase()===me)
    &&mentionsOf({mentions:r.m}).some(m=>{const l=m.toLowerCase();return l===me||l==='operators'||l==='maintainers'}));
  const recent=addressed({ts:gt(t-needsMs)}),onHolds=new Set(aboutHold(recent)),msgs=recent.filter(r=>!onHolds.has(r));
  // holds: which question about a hold still decides one; decisions: those that address the viewer, whatever their age.
  const holds=holdDecisions(),decisions=holds.size?addressed({seq:oneOf([...holds.keys()])}):[];
  // What came after the oldest of them in their rooms: replies, the lead passing a question on, the viewer's own words.
  // Only what can take care of one: a reply, a question passed on, a person's own words.
  const following=(where:Where)=>db.find<{seq:number,ts:number,room:string,kind:string,from_kind:string,from_login:string|null,from_scope:string|null,reply_to:number|null,passes:number|null,undecided:number}>('message',where,
   {cols:['seq','ts','room','kind','from_kind','from_login','from_scope','reply_to','passes','undecided']})
   .map(x=>({seq:x.seq,ts:x.ts,subject:x.room,kind:x.kind,fk:x.from_kind,fl:x.from_login??'',scope:x.from_scope??'',reply:x.reply_to,passes:x.passes,undecided:x.undecided}));
  const after=[...msgs.length?following({seq:gt(msgs.reduce((a,r)=>Math.min(a,r.seq),Infinity)),...raw('(or (not (nil? reply_to)) (not (nil? passes)) (== from_kind "person"))')}):[],
   // What takes care of a question about a hold: by the seq it names, not everything since an old one was asked.
   ...decisions.length?following(raw('(or (in reply_to @decisions) (in passes @decisions))',{decisions:decisions.map(r=>r.seq)})):[]];
  const later=(m:Map<string,number[]>,room:string,seq:unknown)=>m.get(`${room} ${seq}`)??[];
  const add=(m:Map<string,number[]>,room:string,seq:unknown,v:number)=>{const k=`${room} ${seq}`;const l=m.get(k);if(l)l.push(v);else m.set(k,[v])};
  // replies: a reply to a message (the lead's own word under it, not given as its answer, is none); passes: the lead put it to a person
  // (in the last passedMs); wrote: the viewer's last word in a room.
  const replies=new Map<string,number[]>(),passes=new Map<string,number[]>(),wrote=new Map<string,number>();
  for(const x of after){
   if(typeof x.reply==='number'&&!x.undecided&&!(x.scope==='lead'&&!['answer','approval.reply'].includes(x.kind||'message')))add(replies,x.subject,x.reply,x.seq);
   if(typeof x.passes==='number'&&x.ts>t-passedMs)add(passes,x.subject,x.passes,x.seq);
   if(x.fk==='person'&&x.fl.toLowerCase()===me)wrote.set(x.subject,Math.max(wrote.get(x.subject)??0,x.seq));
  }
  const open=(ms:M[])=>ms.filter(r=>!later(replies,r.subject,r.seq).some(s=>s>r.seq)).sort((a,b)=>b.seq-a.seq);
  const rows=[...open(msgs).slice(0,500),...open(decisions)].sort((a,b)=>b.seq-a.seq);
  const data=new Map(db.find<{seq:number,data:string}>('event',{seq:oneOf(rows.map(r=>r.seq))},{cols:['seq','data']}).map(r=>[r.seq,r.data]));
  // decided: the holds whose entry for the viewer was found, by the hub's question.
  const out:Need[]=[],drafted=new Set<number>(),decided=new Set<number>(),disposed=new Set<number>();
  for(const r of rows){
   const d=JSON.parse(data.get(r.seq)!),mentions=mentionsOf(d).map(m=>m.toLowerCase());
   const repo=repoOf(r.subject);
   // Operators decide everything on the hub: what asks a project's maintainers reaches them too.
   const to=mentions.includes(me)?'you':operator&&mentions.includes('operators')?'operators'
    :mentions.includes('maintainers')&&(operator||(repo&&access.isMaintainer(who,repo)))?'maintainers':null;
   if(!to||!rooms.canRead(who as Reader,r.subject))continue;
   // A hold is one entry: the newest question about it that reaches the viewer (what the lead put to them, else the
   // hub's), also while they have that one put aside.
   const hold=holds.get(r.seq);
   // The hub's newer question that is still the lead's hides nothing the lead put to the viewer before.
   if(hold!==undefined&&typeof d.lead_until==='number'&&t<d.lead_until)continue;
   if(hold!==undefined){if(decided.has(hold))continue;decided.add(hold)}
   // So is what becomes of a draft (disposition.ts): the newest of the hub's question and what the lead made of it for a
   // person that reaches the viewer, also once the lead's turn on it is over and the question is people's again.
   const asked=r.passes!==null&&(d.about==='disposition'||db.get<{about:string|null}>('message',{seq:r.passes},{cols:['about']})?.about==='disposition')?r.passes:d.about==='disposition'?r.seq:undefined;
   if(asked!==undefined){if(disposed.has(asked))continue;disposed.add(asked)}
   const put=aside.get(r.seq);
   if(put&&!(r.kind==='question'&&put.until!==null&&t>=put.until))continue;
   // The lead's first: here only once its time is over, unless it passed the question on in its own words (rooms.ts, withLead).
   if(typeof d.lead_until==='number'&&(t<d.lead_until||later(passes,r.subject,r.seq).some(s=>s>r.seq)))continue;
   const m=toMessage({seq:r.seq,ts:r.ts,type:'room.message',subject:r.subject,data:d,public:false});
   const kind=m.kind==='question'?'question':'mention';
   // An agent's or the lead's note that mentions someone is information, not a request: it shows in its room,
   // not here. Only a question (or a message with options to pick) from them waits on a person.
   if(kind==='mention'&&m.from.kind!=='person'&&!m.options?.length)continue;
   // A mention is taken care of once they wrote in the room after it.
   if(kind==='mention'&&(wrote.get(r.subject)??0)>r.seq)continue;
   const about=aboutOf(r.subject);
   if(d.about||hold!==undefined||asked!==undefined)drafted.add(r.seq);
   out.push({kind,request:r.seq,ts:r.ts,room:r.subject,task:taskOfMessage(m),...about?{repo:about.repo,number:about.number}:{},from:m.from,text:m.text,...m.options?{options:m.options,...m.derived?{derived:true as const}:{}}:{},to,
    ...r.passes!==null?{passes:r.passes}:{},...put?{back:put.at,...put.until!==null?{back_since:put.until}:{}}:{},...typeof d.lead_until==='number'?{lead_until:d.lead_until}:{}});
  }
  // An agent's, the lead's or the hub's question for a task that has ended: once other work goes on on its item, or the item
  // is closed, nobody waits on the answer, so it stays in its room, marked unanswered, and leaves the list. An open item with
  // nothing on it stands still for want of that answer (backlog.ts, asked), so there the question stays. A person's stays.
  // The hub's questions about a draft (about: rounds, refresh) are about the draft, not a task: they stay. So does
  // one about a hold, also as the lead passed it on.
  const forTask=(n:Need)=>n.kind==='question'&&n.from.kind!=='person'&&n.task!==null&&!drafted.has(n.request);
  const ended=new Set(db.find<{id:number}>('task',{id:oneOf([...new Set(out.flatMap(n=>forTask(n)?[n.task!]:[]))]),
   state:noneOf(['open','assigned','waiting'])},{cols:['id']}).map(t=>t.id));
  const goesOn=(room:string)=>{
   const i=itemOf(room);
   return !i||knownClosed(db,i.repo,i.number)||db.exists('task',{repo:ci(i.repo),number:i.number,parent:null,state:oneOf(['open','assigned','waiting'])});
  };
  // At most 100; the questions about holds are beside them.
  let left=100;
  return [...approvals,...out.filter(n=>!(forTask(n)&&ended.has(n.task!)&&goesOn(n.room))&&(holds.has(n.request)||left-->0))];
 }
 // A task's messages: its own thread, and in its item's room those about it and those about no task
 // in particular while it was live.
 function threadOf(id:number){
  const own=taskRoom(id),room=rooms.room(own)?own:roomOfTask(db,id);
  const t=db.get<{created_at:number,ended_at:number|null}>('task',{id},{cols:['created_at','ended_at']});
  const from=t?.created_at??0,to=t?.ended_at??Number.MAX_SAFE_INTEGER;
  const rows=db.find<{seq:number,ts:number,type:string,subject:string,data:string,public:number}>('event',{type:'room.message',subject:oneOf([own,room])},
   {order:'seq',cols:['seq','ts','type','subject','data','public']}).map(r=>({...r,d:JSON.parse(r.data)}))
   .filter(r=>r.subject===own||(r.subject===room&&(r.d.task===id||(r.d.task==null&&r.ts>=from&&r.ts<=to)))).slice(-500);
  return {room,messages:rows.map(r=>toMessage({seq:r.seq,ts:r.ts,type:r.type,subject:r.subject,data:r.d,public:r.public===1}))};
 }

 return {
  /** What a room message is to a person, for a notification (push.ts), by the rules of their unread count: their own
   * conversation with the lead ('lead'), something for them ('you': a person's mention of them, @operators or @maintainers
   * for one, a question or options from an agent or the lead, an approval they decide), or nothing (null). */
  addresses(who:Who,e:{subject:string,data:Record<string,any>}):'lead'|'you'|null{
   if(who.kind!=='person')return null;
   const me=who.login.toLowerCase(),d=e.data,from=(d.from??{}) as Record<string,unknown>;
   if(from.kind==='person'&&String(from.login??'').toLowerCase()===me)return null;
   if(!rooms.canRead(who as Reader,e.subject))return null;
   if(e.subject===`#lead/${me}`)return 'lead';
   // The lead's first: it reaches people only if the lead leaves it.
   if(!leadOver(d.lead_until,now()))return null;
   if(shelved([{seq:0,room:e.subject,about:d.about??null,passes:d.passes??null}]).size)return null;
   const a=addressing(who,e.subject);
   if(d.kind==='approval.request')return a.decides?'you':null;
   // In the control room the lead's or the advisor's word to them is told too (rooms.ts, post).
   const mine=e.subject===CONTROL_ROOM&&Array.isArray(d.mentions)&&d.mentions.some((x:unknown)=>String(x).toLowerCase()===me);
   if(mine&&d.kind!=='note')return 'you';
   if(from.kind!=='person'&&d.kind!=='question'&&!(Array.isArray(d.options)&&d.options.length))return null;
   const mentions=(Array.isArray(d.mentions)?d.mentions:[]).map((x:unknown)=>String(x).toLowerCase());
   return [me,a.operators,a.maintainers].filter(Boolean).some(x=>mentions.includes(x))?'you':null;
  },
  /** Asks GitHub what a person may see, before their snapshot: at most 2.5 s, after which it leaves out what is not known. */
  async prepare(who:Who){
   if(who.kind==='person')await Promise.race([access.prepare(who),new Promise(r=>setTimeout(r,2500))]);
  },
  // The board's first paint, after which events keep it current. Never async: it must be as old as the seq it is sent with
  // (bus-server.ts, snapshot).
  snapshot(who:Who){
   const day=dayStart();
   // paused: an operator turned the project off (HUB.md, Projects on and off).
   // name: what GitHub calls it, where that is not its key (project-identity.ts).
   const projects=activeProjects().map(p=>({repo:p.full_name,paused:p.paused===1,...isNamed(db,p.full_name,p.full_name)?{}:{name:currentName(db,p.full_name)}}));
   const online=db.find<{agents:number}>('node',{online:1},{cols:['agents']});
   const agents={agents:online.reduce((s,n)=>s+n.agents,0),nodes:online.length};
   const today={done:db.count('task',{state:'done',ended_at:ge(day)})};
   const used=db.find<{input_tokens:number,output_tokens:number,cost_usd:number}>('attempt',raw('(or (>= assigned_at @day) (>= ended_at @day) (nil? ended_at))',{day}),
    {cols:['input_tokens','output_tokens','cost_usd']});
   const usage={input_tokens:used.reduce((s,a)=>s+a.input_tokens,0),output_tokens:used.reduce((s,a)=>s+a.output_tokens,0),cost_usd:round6(used.reduce((s,a)=>s+a.cost_usd,0))};
   // No task cards: each view asks for the ones it shows (work.list); the counts the navigation shows come here.
   return {viewer:viewer(who,projects),agents,today:{since:day,done:today.done,...usage},counts:counts(),
    projects,rooms:roomList(who),waiting:needs(who),now:now()};
  },
  /** Every room the viewer may read, settled ones too (the Rooms view: the snapshot has the live ones). */
  rooms(who:Who){
   return roomList(who,{all:true});
  },

  /** What one room still has for a person who read it up to seen, as rooms and the snapshot count it, and the newest message counted
   * (last; seen when none is newer). Null in a room they may not read, and where the count hangs on whether they maintain
   * the project and GitHub's word on that has run out: nothing is asked here. */
  unread(who:Who,room:string,seen:number):{last:number,unread:number,new:boolean}|null{
   if(who.kind!=='person'||!rooms.canRead(who as Reader,room))return null;
   const rows=db.find<NewsRow>('message',{room,seq:gt(seen)},{cols:newsCols});
   if(!rows.length)return {last:seen,unread:0,new:false};
   const repo=repoOf(room);
   if(repo&&!access.certain(who,repo)&&rows.some(r=>r.kind==='approval.request'||r.mentions.includes(' maintainers ')))return null;
   const {unread,fresh}=news(who,room,rows,shelved(rows));
   return {last:rows.reduce((a,r)=>Math.max(a,r.seq),seen),unread,new:fresh};
  },

  /**
   * Task cards for a view (work.list): the live ones, those ended in the last week (recent), one project's
   * (repo), one item's (repo and number), or by id; newest first, at most limit (1000).
   */
  /** The counts the navigation shows (work.counts), asked again by a board as tasks move. */
  counts,
  work(q:{live?:boolean,recent?:boolean,repo?:string,number?:number,ids?:number[],limit?:number}){
   const live=['open','assigned','waiting'];
   const where:Where={...q.repo?{repo:ci(q.repo)}:{},...q.number!==undefined?{number:q.number}:{},...q.ids?{id:oneOf(q.ids)}:{}};
   if(q.live&&q.recent)Object.assign(where,raw('(or (in state @live) (> ended_at @recent))',{live,recent:now()-recentMs}));
   else if(q.live)where.state=oneOf(live);
   else if(q.recent)where.ended_at=gt(now()-recentMs);
   return cards(where,{order:[['id','desc']],limit:Math.min(1000,Math.max(1,q.limit??1000))}).map(c=>({...c,column:column(c.state)}));
  },

  // One task: its card, attempts, public history and subtasks for anyone; its thread,
  // journal, checkpoints and output for those who may see them.
  async task(who:Who,id:number){
   await access.prepareTask(who,id);
   const [c]=cards({id});
   if(!c)return null;
   const sees=access.seesTask(who,id),approves=access.approves(who,id);
   const t=db.get<{body:string|null,ref:string,base:string|null,output:string|null,published_at:number|null,prompt:string|null,budget_tokens:number|null,instructions:string|null,
    why:string|null,context:string|null,scope_given:string|null,origin:string|null}>('task',{id},
    {cols:['body','ref','base','output','published_at','prompt','budget_tokens','instructions','why','context','scope_given','origin']})!;
   // GitHub receipts belong to the task, not to a later result after task_reopen (as coordinator.ts has it).
   if(db.find<{data:string}>('event',{subject:String(id),type:'task.reopened'},{cols:['data']}).some(e=>JSON.parse(e.data).from==='done'))t.published_at=null;
   const attempts=db.find<Record<string,unknown>>('attempt',{task:id},{order:'n',cols:['n','login','agent','models','tier','effort','effort_unsupported','assigned_at','ended_at',
    'outcome','reason','retry_at','entries','checkpoint','input_tokens','output_tokens','cost_usd']})
    // Why an agent failed may quote its workspace: only for those who see the task.
    // models: what its agent ran on, by tokens; model: the one that did most of it.
    .map(a=>({...a,...modelsField(a.models),reason:sees||a.outcome==='yield'||a.outcome==='lost'||a.outcome==='cancelled'?a.reason:null}));
   // result.* and task.instructed events are private: only those who see the task get them in its history.
   const timeline=store.since(0,2000,{types:sees?timelineTypes:timelineTypes.filter(t=>!privateTimeline(t)),subject:String(id)}).map(e=>sees?e:redact(e)).map(e=>({seq:e.seq,ts:e.ts,type:e.type,data:e.data}));
   const parent=c.parent!==null?cards({id:Number(c.parent)})[0]??null:null;
   const subtasks=cards({parent:id},{order:'id'}).map(s=>({...s,column:column(s.state)}));
   const own=sees?threadOf(id):null;
   const room=own?.room??roomOfTask(db,id);
   const thread=own&&rooms.room(room)?own.messages:null;
   let journal:unknown[]|null=null,checkpoints:unknown[]|null=null;
   if(sees){
    const rows=db.find<{seq:number,ts:number,data:string}>('event',{subject:String(id),type:'task.journal'},{order:[['seq','desc']],limit:400,cols:['seq','ts','data']}).reverse();
    journal=rows.map(r=>{const d=JSON.parse(r.data);return {seq:r.seq,ts:r.ts,attempt:d.attempt,n:d.n,entries:clipEntry(d.entries)}});
    checkpoints=db.find<{seq:number,ts:number,data:string}>('event',{subject:String(id),type:'task.checkpoint'},{order:'seq',cols:['seq','ts','data']})
     .map(r=>({seq:r.seq,ts:r.ts,...JSON.parse(r.data)}));
   }
   // A live writer that starts only under a readiness record: where it stands; the record itself for those who see the task.
   const w=db.get<Task>('task',{id})!,ready=['open','assigned','waiting'].includes(w.state)&&gated(db,w)?readinessOf(db,w):null;
   const readiness=ready&&(sees?readinessShown(ready,w.state,true):readinessPublic(ready,w.state));
   const pending=thread?rooms.waiting().filter(w=>w.task===id):[];
   // What tokens (the lead, operators) did on GitHub to the task's item and to its pull request: private, for operators.
   let actions:Activity[]|null=null;
   if(access.operator(who)){
    const pr=typeof c.pull_url==='string'?/\/pull\/(\d+)$/.exec(c.pull_url)?.[1]:undefined;
    const subjects=[`${c.repo}#${c.number}`,...pr?[`${c.repo}#${pr}`]:[]];
    actions=db.find<Row>('event',Object.assign(actionTypes(),{subject:oneOf(subjects)}),{order:'seq',limit:200,cols:['seq','ts','type','subject','data']}).map(activityOf);
   }
   return {task:{...c,column:column(c.state),body:t.body?clipText(t.body,8000):null,ref:t.ref,base:t.base,budget_tokens:t.budget_tokens,
     // The result is public once it is posted on GitHub.
     output:sees||t.published_at!==null?(t.output?clipText(t.output,64*1024):null):null},
    // What the coordinator asked of this task past its role, for those who see its thread; null for everyone else.
    instructions:sees?t.instructions??'':null,
    // Why it was given, who gave it, the work its instructions refer to and its scope (item_give): with the instructions.
    brief:sees?{why:t.why,origin:t.origin,context:parseContext(t.context),scope:t.scope_given}:null,
    ...readiness?{readiness}:{},
    parent,subtasks,attempts,timeline,access:{thread:sees,journal:sees,approve:approves},room,thread,journal,checkpoints,waiting:pending,...actions?{actions}:{}};
  },

  // Recent messages by one person or their agents, in rooms the viewer may read.
  messagesBy(who:Who,login:string,limit=50):Message[]{
   const out:Message[]=[];
   const rows=db.all<{seq:number,ts:number,type:string,subject:string,data:string,public:number}>(`(do (let r (xdesc (select {from: (select {from: $event where: (== type @type)})
    where: (== (lower (.json.get data "from.login")) @login)}) 'seq)) (take r (min 1000 (count r))))`,{type:'room.message',login:login.toLowerCase()});
   const readable=new Map<string,boolean>();
   for(const r of rows){
    let ok=readable.get(r.subject);
    if(ok===undefined){ok=rooms.canRead(who as Reader,r.subject);readable.set(r.subject,ok)}
    if(!ok)continue;
    out.push(toMessage({seq:r.seq,ts:r.ts,type:r.type,subject:r.subject,data:JSON.parse(r.data),public:r.public===1}));
    if(out.length>=limit)break;
   }
   return out;
  },
  needs,
  viewer:(who:Who)=>viewer(who),
  // Takes an entry off a person's "Needs you" (bus-server.ts checks it is on it).
  // For good, or (later) until backAfterMs from now; again after it came back: from now on.
  dismiss(account:number,seq:number,later=false){db.upsert('need_dismissed',{account,seq,at:now(),until:later?now()+backAfterMs:null})},

  // Roles as anyone may see them (prompts are not secret): how many tasks used each, how many are
  // live. A project's role (project set) serves that project only and
  // adds to the hub-wide role of the same name there (adds). Operators may change them (HUB.md, Roles on the board).
  roles(who:Who){
   const rows=db.find<{name:string,project:string,prompt:string,version:number,updated_at:number,model:string|null,effort:string|null}>('role',{},
    {order:[['name','asc'],['project','asc']],cols:['name','project','prompt','version','updated_at','model','effort']});
   const used=db.all<{role:string,repo:string,total:number,live:number}>('(select {from: $task by: {role_: role repo_: (lower repo)} total: (count id) live: (sum (in state @live))})',
    {live:['open','assigned','waiting']}).map(u=>({role:(u as any).role_ as string,repo:(u as any).repo_ as string,total:u.total,live:u.live}));
   const roles=rows.map(r=>{
    const mine=used.filter(u=>u.role===r.name&&(!r.project||u.repo===r.project.toLowerCase()));
    // model, effort: the tier and effort its tasks run with at least (null: none set).
    return {name:r.name,project:r.project||null,...r.project&&rows.some(b=>b.name===r.name&&!b.project)?{adds:true}:{},prompt:r.prompt,version:r.version,updated_at:r.updated_at,model:r.model??null,effort:r.effort??null,
     builtin:!r.project&&catalogRole(r.name)?.prompt===r.prompt,kind:kindOf(r.name),default_for:r.project?[]:(['pr','issue'] as const).filter(k=>defaultRole[k]===r.name),
     tasks:{total:mine.reduce((n,u)=>n+u.total,0),live:mine.reduce((n,u)=>n+u.live,0)}};
   });
   const projects=activeProjects().map(p=>p.full_name);
   // Pipeline rules (rules.ts) are no secret either; the deficit names nodes, so only operators get it.
   const rules=more.rules?.list()??[];
   const operator=access.operator(who);
   const r=operator?more.capacity?.report():undefined;
   return {roles,defaults:defaultRole,builtin:catalog.map(c=>c.name),projects,can_edit:operator,rules,
    ...r?{reserve:{free:r.free,running:r.running,open:r.queue.open,deficit:r.deficit.total,replenish:r.replenish,by_project:r.deficit.by_project}}:{}};
  },
  // A role's versions, newest first, from its role.defined and role.removed events (of one project's role, or the hub-wide one).
  roleHistory(name:string,project?:string,limit=100){
   const of=(project??'').toLowerCase();
   const rows=db.find<{seq:number,ts:number,type:string,data:string}>('event',{subject:name,type:oneOf(['role.defined','role.removed'])},{order:[['seq','desc']],cols:['seq','ts','type','data']})
    .map(r=>({...r,d:JSON.parse(r.data) as {project?:unknown,prompt?:string,version?:number,by?:{login?:string,token?:string}}})).filter(r=>String(r.d.project??'').toLowerCase()===of);
   return (limit<0?rows:rows.slice(0,limit)).map(({d,...r})=>{
     return {seq:r.seq,ts:r.ts,type:r.type,...r.type==='role.defined'?{version:d.version??null,prompt:d.prompt??''}:{},by:d.by?.login??(d.by?.token?`token ${d.by.token}`:null)};
    });
  },
  // What happened lately on a project's issues and pull requests, and to Kinetic's pull requests there:
  // its newest item.*, result.* and action.* events (what tokens did through the App), for operators (they are private).
  activity(repo:string,limit=40){
   // The project's items' events (subjects OWNER/REPO#N), and result.* of its tasks that opened pull requests.
   const tasks=db.find<{id:number}>('task',{repo:ci(repo),pull_url:notNull},{cols:['id']}).map(t=>String(t.id));
   const items='(and (>= subject @lo) (< subject @hi) (or (like type @item) (like type @action) (== type @autofill)))';
   const where=raw(tasks.length?`(or ${items} (and (like type @result) (in subject @tasks)))`:items,
    {lo:`${repo}#`,hi:`${repo}$`,item:likePattern('item.%'),action:likePattern('action.item_%'),autofill:'action.autofill',...tasks.length?{result:likePattern('result.%'),tasks}:{}});
   return db.find<Row>('event',where,{order:[['seq','desc']],...limit<0?{}:{limit},cols:['seq','ts','type','subject','data']}).map(activityOf);
  },
 };
}
export type Board=ReturnType<typeof board>;
