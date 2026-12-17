import type {Database} from 'bun:sqlite';
import type {HubEvent,Store} from './store';
import {itemOf,itemRoom,roomsOfTask,taskOf} from './room-names';
import {isLeadAddress,isLeadKind} from '../shared/bus';
// SQL: message q has a reply. The lead's own word under a question, not given as its answer, is none, nor is one by
// somebody who does not decide it (undecided, rooms.ts): the question stays open.
export const repliedSql=(q:string)=>`EXISTS (SELECT 1 FROM event rx WHERE rx.subject=${q}.subject AND rx.type='room.message' AND rx.seq>${q}.seq AND json_extract(rx.data,'$.reply_to')=${q}.seq
 AND json_extract(rx.data,'$.undecided') IS NULL AND NOT (coalesce(json_extract(rx.data,'$.from.scope'),'')='lead' AND coalesce(json_extract(rx.data,'$.kind'),'message') NOT IN ('answer','approval.reply')))`;

// Rooms settle by themselves (HUB.md, Rooms; design/room-first.md F). Only a task's thread and an
// item's room do: #lobby, projects' rooms and rooms people made never settle. Such a room is active
// while there is something to do in it (activeReason), and settled otherwise: out of the board's room
// list (its "Settled" filter shows it), closed to agents, its history kept. room.settled_at holds the
// answer, worked out again on every event that may change it (a message in the room, a task of it
// starting or ending, its item reopening) and for every room when the hub starts; a change is an
// event, room.settled or room.active, so boards follow it. Nothing runs on a timer.

const live="state IN ('open','assigned','waiting')";
export const settles=(name:string)=>taskOf(name)!==null||itemOf(name)!==null;
type Row={seq:number,ts:number,data:string};

// The tasks whose work a room holds: a thread's task, or every task on an item.
function tasksOf(db:Database,name:string):{id:number,repo:string,state:string}[]{
 const task=taskOf(name),item=itemOf(name);
 if(task!==null)return db.query<{id:number,repo:string,state:string},[number]>('SELECT id,repo,state FROM task WHERE id=?').all(task);
 return item?db.query<{id:number,repo:string,state:string},[string,number]>('SELECT id,repo,state FROM task WHERE lower(repo)=? AND number=?').all(item.repo,item.number):[];
}
// Whether a message's mentions address a person: a login, @operators or @maintainers (not @lead,
// @brain or an agent). A token's name is no address: it is shown, never written to.
export function addressesPerson(_db:Database,mentions:unknown):boolean{
 if(!Array.isArray(mentions)||!mentions.length)return false;
 return mentions.some(m=>typeof m==='string'&&!m.startsWith('agent:')&&!isLeadAddress(m));
}

// Why a room is active, or null when it has settled. The one place that decides it: a reason added
// here keeps rooms active everywhere, as long as the events that change it also reach settling().
export function activeReason(db:Database,name:string):string|null{
 if(!settles(name))return 'open';
 const addresses=(mentions:unknown)=>addressesPerson(db,mentions);
 const tasks=tasksOf(db,name);
 // A task in it is open, assigned or waiting.
 if(tasks.some(t=>['open','assigned','waiting'].includes(t.state)))return 'task';
 // An item's draft that is not closed and has a revision not yet published (drafts.ts).
 const item0=itemOf(name);
 if(item0&&db.query(`SELECT 1 FROM draft d WHERE lower(d.repo)=? AND d.number=? AND d.state<>'closed'
  AND (SELECT max(n) FROM draft_revision r WHERE r.draft=d.id)>coalesce(d.published_rev,0)`).get(item0.repo,item0.number))return 'draft';
 // A question or approval request nobody answered (or dismissed) that still waits on someone: an
 // approval while its task is live, a question while the agent that asked is working, or one put
 // to a person.
 const liveTask=(v:unknown)=>typeof v==='number'&&!!db.query(`SELECT 1 FROM task WHERE id=? AND ${live}`).get(v);
 const open=db.query<Row,[string]>(`SELECT e.seq,e.ts,e.data FROM event e WHERE e.subject=?1 AND e.type='room.message'
  AND json_extract(e.data,'$.kind') IN ('question','approval.request')
  AND NOT ${repliedSql('e')}
  AND NOT EXISTS (SELECT 1 FROM need_dismissed d WHERE d.seq=e.seq)`).all(name);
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
 const started=tasks.length?db.query<{seq:number|null},string[]>(`SELECT max(seq) AS seq FROM event WHERE type='task.opened' AND subject IN (${tasks.map(()=>'?').join(',')})`)
  .get(...tasks.map(t=>String(t.id)))!.seq??0:0;
 const recent=db.query<{seq:number,data:string},[string]>("SELECT seq,data FROM event WHERE subject=? AND type='room.message' ORDER BY seq DESC LIMIT 200").all(name);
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
  const spellings=[...new Set([...tasks.map(t=>t.repo),...db.query<{full_name:string},[string]>('SELECT full_name FROM projects WHERE lower(full_name)=?').all(item.repo).map(p=>p.full_name),item.repo])];
  let reopened=0;
  for(const sp of spellings){
   const r=db.query<{seq:number|null},[string]>("SELECT max(seq) AS seq FROM event WHERE subject=? AND type='item.opened' AND json_extract(data,'$.action')='reopened'").get(`${sp}#${item.number}`);
   reopened=Math.max(reopened,r?.seq??0);
  }
  if(reopened>Math.max(started,recent[0]?.seq??0))return 'reopened';
 }
 return null;
}

const taskEvents=new Set(['task.opened','task.started','task.released','task.waiting','task.resumed','task.done','task.cancelled','task.superseded','task.abandoned','task.reopened']);

export function settling(store:Store){
 const {db}=store;
 const row=(name:string)=>db.query<{public:number,settled_at:number|null},[string]>('SELECT public,settled_at FROM room WHERE name=?').get(name);
 // Works out a room's state again; a change is written with its event.
 function update(name:string){
  if(!settles(name))return;
  const r=row(name);
  if(!r)return;
  const reason=activeReason(db,name);
  if(reason===null&&r.settled_at===null)store.write(emit=>{db.run('UPDATE room SET settled_at=? WHERE name=?',[store.now(),name]);emit('room.settled',name,{},r.public===1)});
  else if(reason!==null&&r.settled_at!==null)store.write(emit=>{db.run('UPDATE room SET settled_at=NULL WHERE name=?',[name]);emit('room.active',name,{reason},r.public===1)});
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
   db.transaction(()=>{for(const {name,settled_at} of db.query<{name:string,settled_at:number|null},[]>("SELECT name,settled_at FROM room WHERE public=0").all()){
    if(!settles(name))continue;
    const now=activeReason(db,name)===null;
    if(now&&settled_at===null){db.run('UPDATE room SET settled_at=? WHERE name=?',[t,name]);settled++}
    else if(!now&&settled_at!==null){db.run('UPDATE room SET settled_at=NULL WHERE name=?',[name]);active++}
   }})();
   return {settled,active};
  },
 };
}
export type Settling=ReturnType<typeof settling>;
