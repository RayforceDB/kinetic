import {createHash} from 'node:crypto';
import {ci,like,oneOf} from './rdb';
import {isWriter} from './rules';
import {expectedPaths,overlap} from './quality';
import {patchFiles} from './drafts';
import {itemOf,itemRoom,roomOfTask,taskRoom,toMessage,type Recipient,type Rooms} from './rooms';
import type {HubEvent,Store} from './store';

// Peer writers (HUB.md, Peer writers; #412): two writers at work at once on different issues of one project whose paths touch
// are told of each other, once per pair, by a private hub note in each one's own room, pushed to its node like any note for a
// working agent: the other's @agent:TASK, its issue and only the paths they share. Nothing more of the other task (no
// instructions, context, why or patch), nothing blocks, nothing is routed differently: they write to each other with
// room_post from their own rooms, as any agent may. The notes carry a peer record, so a reconnect (a new attempt of the same
// task) or a hub restart does not introduce a pair again. A writer of an introduced pair that ends (done, cancelled,
// abandoned) or is replaced (superseded) leaves its still-live peer one note saying so.
// Triggers: an assignment sent to a node (the bus calls started after its task.assign frame), and a writer's checkpoint
// (its patch may touch new paths). Never a room message: its own notes start nothing.

type Writer={id:number,repo:string,number:number,role:string,paths:string[]};
type PeerNote={of:number,task:number,note:'introduced'|'ended'|'replaced',paths?:string[],by?:number};

const liveStates=['assigned','waiting'];
// overlap() gives at most this many shared paths: a note with as many says it may not name them all.
const PATHS=20;
const ending=new Set(['task.done','task.cancelled','task.superseded','task.abandoned']);

export function peers(store:Store,rooms:Rooms,log:(line:Record<string,unknown>)=>void=()=>{}){
 const {db}=store;
 // The files of each writer's saved patch, read again only when the patch changed (kept by its hash, not its text).
 const files=new Map<number,{sha:string,files:string[]}>();
 const patchOf=(id:number,patch:string)=>{
  const sha=createHash('sha256').update(patch).digest('hex'),was=files.get(id);
  if(was&&was.sha===sha)return was.files;
  const f=patch?patchFiles(patch):[];
  files.set(id,{sha,files:f});
  return f;
 };
 type Row={id:number,repo:string,kind:string,number:number,role:string,parent:number|null,state:string,patch:string|null};
 const cols=['id','repo','kind','number','role','parent','state','patch'];
 // A writer at work now: a top-level writer on an issue with a running attempt. Its paths: what its item is expected to touch
 // (its draft's latest files, else its triage's PATHS) and what its saved patch changes.
 const writer=(t:Row|null):Writer|null=>{
  if(!t||t.kind!=='issue'||t.parent!==null||!liveStates.includes(t.state)||!isWriter(t.role)||!rooms.live(t.id))return null;
  const paths=[...new Set([...expectedPaths(db,t.repo,t.number).paths,...patchOf(t.id,t.patch??'')])];
  return {id:t.id,repo:t.repo,number:t.number,role:t.role,paths};
 };
 const writerOf=(id:number)=>writer(db.get<Row>('task',{id},{cols}));
 const writersIn=(repo:string)=>db.find<Row>('task',{repo:ci(repo),kind:'issue',parent:null,state:oneOf(liveStates)},{order:'id',cols})
  .map(writer).filter((w):w is Writer=>w!==null);

 // The peer notes to a task, in its rooms (its own thread or its item's); about: only those about that task.
 function notesTo(of:number,about?:number):PeerNote[]{
  const t=db.get<{repo:string,number:number}>('task',{id:of},{cols:['repo','number']});
  if(!t)return [];
  return db.find<{data:string}>('event',{type:'room.message',subject:oneOf([taskRoom(of),itemRoom(t.repo,t.number)]),data:like(`%"peer":{"of":${of},"task":${about??'%'},%`)},{cols:['data']})
   .map(r=>JSON.parse(r.data).peer as PeerNote|undefined).filter((p):p is PeerNote=>p?.of===of&&(about===undefined||p.task===about));
 }
 const told=(of:number,about:number,note:PeerNote['note'])=>notesTo(of,about).some(p=>p.note===note);
 // Writes the notes in one go, then pushes each to its task's running attempt. A push that fails is not tried again: the
 // note stays in the room, and the task's next attempt finds it in its journal.
 function say(notes:{to:number,text:string,peer:PeerNote}[]){
  if(!notes.length)return;
  const written=store.write(emit=>notes.map(n=>{
   const room=roomOfTask(db,n.to);
   return {to:n.to,e:emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:n.text,mentions:[],...itemOf(room)?{task:n.to}:{},peer:n.peer},false)};
  }));
  for(const w of written){
   const a:Recipient|null=rooms.live(w.to);
   if(a)rooms.deliver(toMessage(w.e as HubEvent),[a]);
  }
 }
 const intro=(other:Writer,paths:string[])=>`Another writer works in this project on paths yours touches too: @agent:${other.id} on #${other.number}. Shared paths${paths.length>=PATHS?` (the first ${PATHS})`:''}: ${paths.join(', ')}. `+
  `If your changes there could conflict or depend on each other, coordinate with it directly: room_post in your own room mentioning @agent:${other.id} reaches it, and its answer reaches you. `+
  'Nothing waits on this, and you need not answer; ordering or merging the items stays with the lead.';

 // Introduces a writer at work to every other one in its project whose paths touch its own, each pair once.
 function introduce(id:number){
  const me=writerOf(id);
  if(!me||!me.paths.length)return;
  const notes:{to:number,text:string,peer:PeerNote}[]=[];
  for(const other of writersIn(me.repo)){
   if(other.id===me.id||other.number===me.number||!other.paths.length)continue;
   const shared=overlap(me.paths,other.paths);
   if(!shared.length)continue;
   if(!told(me.id,other.id,'introduced'))notes.push({to:me.id,text:intro(other,shared),peer:{of:me.id,task:other.id,note:'introduced',paths:shared}});
   if(!told(other.id,me.id,'introduced'))notes.push({to:other.id,text:intro(me,overlap(other.paths,me.paths)),peer:{of:other.id,task:me.id,note:'introduced',paths:overlap(other.paths,me.paths)}});
  }
  say(notes);
 }

 // A task that ended: each live writer it was introduced to hears so once, with its replacement if it was superseded.
 function ended(e:HubEvent){
  const id=Number(e.subject);
  const t=db.get<{id:number,number:number,state:string}>('task',{id},{cols:['id','number','state']});
  if(!t||liveStates.includes(t.state)||t.state==='open')return;
  const by=e.type==='task.superseded'&&Number.isSafeInteger(Number(e.data?.by))?Number(e.data.by):null;
  // A pair is introduced both ways at once, so the ended task's own notes name every task that was told of it.
  const peers=new Set(notesTo(id).filter(p=>p.note==='introduced').map(p=>p.task));
  const notes:{to:number,text:string,peer:PeerNote}[]=[];
  for(const of of peers){
   if(!writerOf(of)||told(of,id,'ended')||told(of,id,'replaced'))continue;
   notes.push(by!==null
    ?{to:of,text:`@agent:${id} on #${t.number}, the writer you were introduced to, was replaced by task ${by} (@agent:${by}). If its paths touch yours, it is introduced to you once it runs.`,peer:{of,task:id,note:'replaced',by}}
    :{to:of,text:`@agent:${id} on #${t.number}, the writer you were introduced to, has ended (${t.state}): it no longer reads messages.`,peer:{of,task:id,note:'ended'}});
  }
  say(notes);
 }

 const guarded=(f:()=>void,what:string)=>{try{f()}catch(err){log({level:'error',job:'peers',what,error:String((err as Error)?.message??err).slice(0,500)})}};
 const stop=store.listen(e=>{
  if(e.type==='task.checkpoint')guarded(()=>introduce(Number(e.subject)),'checkpoint');
  else if(ending.has(e.type)){files.delete(Number(e.subject));guarded(()=>ended(e),'ended')}
 });
 return {
  /** A task's assignment went to its node (after its task.assign frame): introduces it, when it is a writer. */
  started(task:number){guarded(()=>introduce(task),'started')},
  stop,
 };
}
export type Peers=ReturnType<typeof peers>;
