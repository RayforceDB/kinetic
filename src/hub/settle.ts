import {ci,ne,oneOf,type Rdb} from './rdb';
import type {HubEvent,Store} from './store';
import {itemOf,itemRoom,roomsOfTask,taskOf} from './room-names';
import {isLeadAddress,isLeadKind} from '../shared/bus';
// Which of these messages have a reply: a later message in the same room that answers it. The lead's own word under a
// question, not given as its answer, is none: the question stays open. Read in one query over the rooms' messages.
export function repliedTo(db:Rdb,qs:readonly {seq:number,subject:string}[]):Set<number>{
 const out=new Set<number>();
 if(!qs.length)return out;
 const room=new Map(qs.map(q=>[q.seq,q.subject]));
 const replies=db.all<{seq:number,subject:string,reply_to:number,scope:string|null,kind:string|null}>(`(select {from: (select {from: $event where: (and (== type @type) (in subject @rooms))})
  where: (in (.json.get data "reply_to") @seqs) seq: seq subject: subject reply_to: (.json.get data "reply_to") scope: (.json.get data "from.scope") kind: (.json.get data "kind")})`,
  {type:'room.message',rooms:[...new Set(room.values())],seqs:[...room.keys()]},{nulls:['scope','kind']});
 for(const r of replies){
  if(room.get(r.reply_to)!==r.subject||r.seq<=r.reply_to)continue;
  if((r.scope??'')==='lead'&&!['answer','approval.reply'].includes(r.kind??'message'))continue;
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
type Row={seq:number,ts:number,data:string};

// The tasks whose work a room holds: a thread's task, or every task on an item.
function tasksOf(db:Rdb,name:string):{id:number,repo:string,state:string}[]{
 const task=taskOf(name),item=itemOf(name),cols=['id','repo','state'];
 if(task!==null)return db.find('task',{id:task},{cols});
 return item?db.find('task',{repo:ci(item.repo),number:item.number},{cols}):[];
}
// Whether a message's mentions address a person: a login, @operators or @maintainers (not @lead,
// @brain or an agent). A token's name is no address: it is shown, never written to.
export function addressesPerson(_db:Rdb,mentions:unknown):boolean{
 if(!Array.isArray(mentions)||!mentions.length)return false;
 return mentions.some(m=>typeof m==='string'&&!m.startsWith('agent:')&&!isLeadAddress(m));
}

// Why a room is active, or null when it has settled. The one place that decides it: a reason added
// here keeps rooms active everywhere, as long as the events that change it also reach settling().
export function activeReason(db:Rdb,name:string):string|null{
 if(!settles(name))return 'open';
 const addresses=(mentions:unknown)=>addressesPerson(db,mentions);
 const tasks=tasksOf(db,name);
 // A task in it is open, assigned or waiting.
 if(tasks.some(t=>['open','assigned','waiting'].includes(t.state)))return 'task';
 // An item's draft that is not closed and has a revision not yet published (drafts.ts).
 const item0=itemOf(name);
 if(item0){
  const drafts=db.find<{id:number,published_rev:number|null}>('draft',{repo:ci(item0.repo),number:item0.number,state:ne('closed')},{cols:['id','published_rev']});
  const newest=new Map<number,number>();
  for(const r of db.find<{draft:number,n:number}>('draft_revision',{draft:oneOf(drafts.map(d=>d.id))},{cols:['draft','n']}))newest.set(r.draft,Math.max(newest.get(r.draft)??-Infinity,r.n));
  if(drafts.some(d=>newest.has(d.id)&&newest.get(d.id)!>(d.published_rev??0)))return 'draft';
 }
 // A question or approval request nobody answered (or dismissed) that still waits on someone: an
 // approval while its task is live, a question while the agent that asked is working, or one put
 // to a person.
 const liveTask=(v:unknown)=>typeof v==='number'&&db.exists('task',{id:v,state:oneOf(live)});
 const asked=db.all<Row>(`(select {from: (select {from: $event where: (and (== subject @room) (== type @type))}) where: (in (.json.get data "kind") @kinds) seq: seq ts: ts data: data})`,
  {room:name,type:'room.message',kinds:['question','approval.request']});
 const replied=repliedTo(db,asked.map(r=>({seq:r.seq,subject:name})));
 const dismissed=new Set(db.find<{seq:number}>('need_dismissed',{seq:oneOf(asked.map(r=>r.seq))},{cols:['seq']}).map(d=>d.seq));
 const open=asked.filter(r=>!replied.has(r.seq)&&!dismissed.has(r.seq));
 for(const r of open){
  const d=JSON.parse(r.data);
  if(d.kind==='approval.request'){if(liveTask(d.task??d.from?.task??taskOf(name)))return 'approval';continue}
  if((d.from?.kind==='agent'&&liveTask(d.from.task))||liveTask(d.task)||addresses(d.mentions))return 'question';
 }
 // Someone spoke to it since its work ended, and nobody else has answered yet: the newest message
 // that addresses someone (a person's message or question, which the lead answers, or a question to a
 // person) with no later message by anyone else (the hub's own notes aside) and no task
 // opened after it; or its item
 // reopened after everything said and started there.
 const started=tasks.length?db.num("(max (at (select {from: $event where: (and (== type @type) (in subject @ids))}) 'seq))",{type:'task.opened',ids:tasks.map(t=>String(t.id))})??0:0;
 const recent=db.find<{seq:number,data:string}>('event',{subject:name,type:'room.message'},{order:[['seq','desc']],limit:200,cols:['seq','data']});
 const later=new Set<string>();
 for(const r of recent){
  const d=JSON.parse(r.data),f=d.from??{};
  const who=f.kind==='agent'?`a${f.task}`:f.kind==='person'?`p${String(f.login).toLowerCase()}`:`b${f.name}`;
  // An agent's or the lead's note that mentions someone is information and keeps nothing awake; their
  // question (or a message with options to pick) to a person does, as a person's message does.
  const asks=d.kind==='question'||(Array.isArray(d.options)&&d.options.length>0);
  const wakes=(f.kind==='person'&&['message','question'].includes(d.kind??'message'))||(d.kind!=='answer'&&d.kind!=='approval.reply'&&addresses(d.mentions)&&(f.kind==='person'||asks));
  if(wakes){
   if(r.seq>started&&![...later].some(x=>x!==who))return 'woken';
   break;
  }
  // The hub's own notes (reports, subtasks done) answer nobody.
  if(!(isLeadKind(f.kind)&&f.name==='hub'))later.add(who);
 }
 const item=itemOf(name);
 if(item){
  const spellings=[...new Set([...tasks.map(t=>t.repo),...db.find<{full_name:string}>('projects',{full_name:ci(item.repo)},{cols:['full_name']}).map(p=>p.full_name),item.repo])];
  const reopened=db.num(`(max (at (select {from: (select {from: $event where: (and (== type @type) (in subject @subjects))}) where: (== (.json.get data "action") @action)}) 'seq))`,
   {type:'item.opened',subjects:spellings.map(sp=>`${sp}#${item.number}`),action:'reopened'})??0;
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
   db.tx(()=>{for(const {name,settled_at} of db.find<{name:string,settled_at:number|null}>('room',{public:0},{cols:['name','settled_at']})){
    if(!settles(name))continue;
    const now=activeReason(db,name)===null;
    if(now&&settled_at===null){db.update('room',{name},{settled_at:t});settled++}
    else if(!now&&settled_at!==null){db.update('room',{name},{settled_at:null});active++}
   }});
   return {settled,active};
  },
 };
}
export type Settling=ReturnType<typeof settling>;
