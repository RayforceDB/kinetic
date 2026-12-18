import {ci,ne,oneOf,type Rdb} from './rdb';
import type {HubEvent,Store} from './store';
import {itemOf,itemRoom,roomsOfTask,taskOf} from './room-names';
import {isLeadAddress,isLeadKind} from '../shared/bus';
// Which of these messages have a reply: a later message in the same room that answers it. The lead's own word under a
// question, not given as its answer, is none, nor is one by somebody who does not decide it (undecided, rooms.ts):
// the question stays open. Read in one query over the rooms' messages.
export function repliedTo(db:Rdb,qs:readonly {seq:number,subject:string}[]):Set<number>{
 const out=new Set<number>();
 if(!qs.length)return out;
 const room=new Map(qs.map(q=>[q.seq,q.subject]));
 const replies=db.all<{seq:number,subject:string,reply_to:number,scope:string|null,kind:string|null,undecided:unknown}>(`(select {from: (select {from: $event where: (and (== type @type) (in subject @rooms))})
  where: (in (.json.get data "reply_to") @seqs) seq: seq subject: subject reply_to: (.json.get data "reply_to") scope: (.json.get data "from.scope") kind: (.json.get data "kind") undecided: (.json.get data "undecided")})`,
  {type:'room.message',rooms:[...new Set(room.values())],seqs:[...room.keys()]},{nulls:['scope','kind']});
 for(const r of replies){
  if(room.get(r.reply_to)!==r.subject||r.seq<=r.reply_to)continue;
  if((r.scope??'')==='lead'&&!['answer','approval.reply'].includes(r.kind??'message'))continue;
  if(r.undecided)continue;
  out.add(r.reply_to);
 }
 return out;
}

// Rooms settle by themselves (HUB.md, Rooms; design/room-first.md F). Only a task's thread and an
// item's room do: #lobby, projects' rooms and rooms people made never settle. Such a room is active
// while there is something to do in it (activeReason), and settled otherwise: out of the board's room
// list (its "Settled" filter shows it), closed to agents, its history kept. room.settled_at holds the
// answer, worked out again on every event that may change it (a message in the room, a task of it
// starting or ending, its item reopening) and for every room when the hub starts; a change is an
// event, room.settled or room.active, so boards follow it. Nothing runs on a timer.

const live=['open','assigned','waiting'];
export const settles=(name:string)=>taskOf(name)!==null||itemOf(name)!==null;
// Whether a message's mentions address a person: a login, @operators or @maintainers (not @lead,
// @brain or an agent). A token's name is no address: it is shown, never written to.
export function addressesPerson(_db:Rdb,mentions:unknown):boolean{
 if(!Array.isArray(mentions)||!mentions.length)return false;
 return mentions.some(m=>typeof m==='string'&&!m.startsWith('agent:')&&!isLeadAddress(m));
}

// What decides whether rooms are active, read for many rooms at once: their tasks, drafts and
// messages, and the task and item events that bound them. One set of queries for every room, so the
// sweep at the hub's start reads the event log a few times, not a few times per room.
type Msg={seq:number,data:any};
type Facts={
 tasksOf:(name:string)=>{id:number,repo:string,state:string}[],
 draftActive:(name:string)=>boolean,
 messages:(name:string)=>Msg[],           // the room's messages, oldest first
 liveTask:(v:unknown)=>boolean,
 dismissed:Set<number>,
 started:(ids:number[])=>number,          // the newest task.opened of these tasks
 reopened:(subjects:string[])=>number,    // the newest item.opened 'reopened' of these items
 spellingsOf:(repo:string)=>string[],     // projects' names for a repo, any case
};

function facts(db:Rdb,names:string[]):Facts{
 const threads=new Set<number>(),items=new Map<string,{repo:string,number:number}>();
 for(const n of names){const t=taskOf(n);if(t!==null)threads.add(t);const i=itemOf(n);if(i)items.set(n,i)}
 const itemKey=(repo:string,number:number)=>`${repo.toLowerCase()}#${number}`;
 const wantItems=new Set([...items.values()].map(i=>itemKey(i.repo,i.number)));
 const tasks=db.find<{id:number,repo:string,number:number,state:string}>('task',{},{cols:['id','repo','number','state']});
 const byId=new Map(tasks.map(t=>[t.id,t]));
 const byItem=new Map<string,typeof tasks>();
 for(const t of tasks){const k=itemKey(t.repo,t.number);if(!wantItems.has(k))continue;(byItem.get(k)??byItem.set(k,[]).get(k)!).push(t)}
 const drafts=db.find<{id:number,repo:string,number:number,published_rev:number|null}>('draft',{state:ne('closed')},{cols:['id','repo','number','published_rev']}).filter(d=>wantItems.has(itemKey(d.repo,d.number)));
 const newest=new Map<number,number>();
 if(drafts.length)for(const r of db.find<{draft:number,n:number}>('draft_revision',{draft:oneOf(drafts.map(d=>d.id))},{cols:['draft','n']}))newest.set(r.draft,Math.max(newest.get(r.draft)??-Infinity,r.n));
 const activeDraftItems=new Set(drafts.filter(d=>newest.has(d.id)&&newest.get(d.id)!>(d.published_rev??0)).map(d=>itemKey(d.repo,d.number)));
 const msgs=new Map<string,Msg[]>();
 if(names.length)for(const r of db.find<{seq:number,subject:string,data:string}>('event',{type:'room.message',subject:oneOf(names)},{order:'seq',cols:['seq','subject','data']}))
  (msgs.get(r.subject)??msgs.set(r.subject,[]).get(r.subject)!).push({seq:r.seq,data:JSON.parse(r.data)});
 const asked=[...msgs.values()].flat().filter(m=>m.data.kind==='question'||m.data.kind==='approval.request').map(m=>m.seq);
 const dismissed=new Set(asked.length?db.find<{seq:number}>('need_dismissed',{seq:oneOf(asked)},{cols:['seq']}).map(d=>d.seq):[]);
 const allTaskIds=new Set<number>([...threads]);for(const ts of byItem.values())for(const t of ts)allTaskIds.add(t.id);
 const openedAt=new Map<number,number>();
 if(allTaskIds.size)for(const r of db.find<{seq:number,subject:string}>('event',{type:'task.opened',subject:oneOf([...allTaskIds].map(String))},{cols:['seq','subject']}))openedAt.set(Number(r.subject),Math.max(openedAt.get(Number(r.subject))??0,r.seq));
 const reopenedAt=new Map<string,number>();
 if(items.size)for(const r of db.find<{seq:number,subject:string,data:string}>('event',{type:'item.opened'},{cols:['seq','subject','data']})){
  let d:any;try{d=JSON.parse(r.data)}catch{continue}
  if(d?.action==='reopened')reopenedAt.set(r.subject,Math.max(reopenedAt.get(r.subject)??0,r.seq));
 }
 const projects=items.size?db.find<{full_name:string}>('projects',{},{cols:['full_name']}).map(p=>p.full_name):[];
 return {
  tasksOf:name=>{
   const t=taskOf(name);if(t!==null){const r=byId.get(t);return r?[{id:r.id,repo:r.repo,state:r.state}]:[]}
   const i=itemOf(name);return i?(byItem.get(itemKey(i.repo,i.number))??[]).map(r=>({id:r.id,repo:r.repo,state:r.state})):[];
  },
  draftActive:name=>{const i=itemOf(name);return !!i&&activeDraftItems.has(itemKey(i.repo,i.number))},
  messages:name=>msgs.get(name)??[],
  liveTask:v=>typeof v==='number'&&live.includes(byId.get(v)?.state??''),
  dismissed,
  started:ids=>Math.max(0,...ids.map(id=>openedAt.get(id)??0)),
  reopened:subjects=>Math.max(0,...subjects.map(s=>reopenedAt.get(s)??0)),
  spellingsOf:repo=>projects.filter(p=>p.toLowerCase()===repo.toLowerCase()),
 };
}

// Why a room is active, or null when it has settled. The one place that decides it: a reason added
// here keeps rooms active everywhere, as long as the events that change it also reach settling().
export function activeReason(db:Rdb,name:string):string|null{
 return settles(name)?reasonOf(db,name,facts(db,[name])):'open';
}

function reasonOf(db:Rdb,name:string,f:Facts):string|null{
 if(!settles(name))return 'open';
 const addresses=(mentions:unknown)=>addressesPerson(db,mentions);
 const tasks=f.tasksOf(name);
 // A task in it is open, assigned or waiting.
 if(tasks.some(t=>live.includes(t.state)))return 'task';
 // An item's draft that is not closed and has a revision not yet published (drafts.ts).
 if(f.draftActive(name))return 'draft';
 // A question or approval request nobody answered (or dismissed) that still waits on someone: an
 // approval while its task is live, a question while the agent that asked is working, or one put
 // to a person. An answer is a later message in the room that replies to it; the lead's own word
 // under a question, not given as its answer, is none (repliedTo).
 const messages=f.messages(name);
 const replied=new Set<number>();
 for(const m of messages){
  const to=m.data.reply_to;
  if(typeof to!=='number'||m.seq<=to)continue;
  if((m.data.from?.scope??'')==='lead'&&!['answer','approval.reply'].includes(m.data.kind??'message'))continue;
  if(m.data.undecided===true)continue;
  replied.add(to);
 }
 for(const r of messages){
  const d=r.data;
  if(d.kind!=='question'&&d.kind!=='approval.request')continue;
  if(replied.has(r.seq)||f.dismissed.has(r.seq))continue;
  if(d.kind==='approval.request'){if(f.liveTask(d.task??d.from?.task??taskOf(name)))return 'approval';continue}
  if((d.from?.kind==='agent'&&f.liveTask(d.from.task))||f.liveTask(d.task)||addresses(d.mentions))return 'question';
 }
 // Someone spoke to it since its work ended, and nobody else has answered yet: the newest message
 // that addresses someone (a person's message or question, which the lead answers, or a question to a
 // person) with no later message by anyone else (the hub's own notes aside) and no task
 // opened after it; or its item reopened after everything said and started there.
 const started=f.started(tasks.map(t=>t.id));
 const recent=messages.slice(-200).reverse();
 const later=new Set<string>();
 for(const r of recent){
  const d=r.data,fr=d.from??{};
  const who=fr.kind==='agent'?`a${fr.task}`:fr.kind==='person'?`p${String(fr.login).toLowerCase()}`:`b${fr.name}`;
  // An agent's or the lead's note that mentions someone is information and keeps nothing awake; their
  // question (or a message with options to pick) to a person does, as a person's message does.
  const asks=d.kind==='question'||(Array.isArray(d.options)&&d.options.length>0);
  const wakes=(fr.kind==='person'&&['message','question'].includes(d.kind??'message'))||(d.kind!=='answer'&&d.kind!=='approval.reply'&&addresses(d.mentions)&&(fr.kind==='person'||asks));
  if(wakes){
   if(r.seq>started&&![...later].some(x=>x!==who))return 'woken';
   break;
  }
  // The hub's own notes (reports, subtasks done) answer nobody.
  if(!(isLeadKind(fr.kind)&&fr.name==='hub'))later.add(who);
 }
 const item=itemOf(name);
 if(item){
  const spellings=[...new Set([...tasks.map(t=>t.repo),...f.spellingsOf(item.repo),item.repo])];
  const reopened=f.reopened(spellings.map(sp=>`${sp}#${item.number}`));
  if(reopened>Math.max(started,recent[0]?.seq??0))return 'reopened';
 }
 return null;
}

const taskEvents=new Set(['task.opened','task.started','task.released','task.waiting','task.resumed','task.done','task.cancelled','task.superseded','task.abandoned','task.reopened']);

export function settling(store:Store){
 const {db}=store;
 const row=(name:string)=>db.get<{public:number,settled_at:number|null}>('room',{name},{cols:['public','settled_at']});
 // Works out a room's state again; a change is written with its event.
 function update(name:string){
  if(!settles(name))return;
  const r=row(name);
  if(!r)return;
  const reason=activeReason(db,name);
  if(reason===null&&r.settled_at===null)store.write(emit=>{db.update('room',{name},{settled_at:store.now()});emit('room.settled',name,{},r.public===1)});
  else if(reason!==null&&r.settled_at!==null)store.write(emit=>{db.update('room',{name},{settled_at:null});emit('room.active',name,{reason},r.public===1)});
 }
 function touched(e:HubEvent){
  if(e.type==='room.message'||e.type==='room.created')update(e.subject);
  else if(taskEvents.has(e.type)){const id=Number(e.subject);if(Number.isSafeInteger(id))for(const n of roomsOfTask(db,id))update(n)}
  // A draft revised, published, granted a round or closed (drafts.ts): its issue's room.
  else if(e.type.startsWith('draft.')&&typeof e.data?.repo==='string'&&Number.isSafeInteger(e.data.number))update(itemRoom(e.data.repo,e.data.number));
  else if(e.type==='item.opened'&&e.data?.action==='reopened'&&typeof e.data.repo==='string'&&Number.isSafeInteger(e.data.number))update(itemRoom(e.data.repo,e.data.number));
 }
 const off=store.listen(touched);
 return {
  update,off,
  settled:(name:string)=>row(name)?.settled_at!=null,
  // Every task's and item's room, as the hub starts: quietly, since boards read it from the snapshot.
  sweep(){
   const t=store.now();
   let settled=0,active=0;
   const rooms=db.find<{name:string,settled_at:number|null}>('room',{public:0},{cols:['name','settled_at']}).filter(r=>settles(r.name));
   const f=facts(db,rooms.map(r=>r.name));
   db.tx(()=>{for(const {name,settled_at} of rooms){
    const now=reasonOf(db,name,f)===null;
    if(now&&settled_at===null){db.update('room',{name},{settled_at:t});settled++}
    else if(!now&&settled_at!==null){db.update('room',{name},{settled_at:null});active++}
   }});
   return {settled,active};
  },
 };
}
export type Settling=ReturnType<typeof settling>;
