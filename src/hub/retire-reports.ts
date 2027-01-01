import {isDeepStrictEqual} from 'node:util';
import type {Task} from './coordinator';
import {messageRow,type MessageRow} from './messages';
import {like,oneOf,type Rdb} from './rdb';
import type {RoomHistoryEvent} from './retire-rooms';
import {followUpsRoom,taskRoom} from './room-names';

// Only after planRetireContent has checked these standalone tasks. publish.ts uses
// the report itself as the durable publication receipt; keep its report and attempt.
export function retireReports(db:Rdb,ids:number[]){
 const changes:{seq:number,data:string,message:MessageRow}[]=[];
 if(!ids.length)return changes;
 const tasks=new Map(db.find<Task>('task',{id:oneOf(ids)}).map(t=>[t.id,t]));
 const seen=new Set<number>();
 function replace(e:RoomHistoryEvent,d:Record<string,unknown>,task:number|null){
  const room=db.get('room',{name:e.subject});
  if(e.public!==0||!room||room.public!==0||room.task!==task||(task!==null&&!room.settled_at))throw Error('Invalid task message room');
  const row=db.get<MessageRow>('message',{seq:e.seq});
  if(!isDeepStrictEqual(row,messageRow({...e,data:d})))throw Error('Stale task message projection');
  const data={...d,text:'[retired]',content_retired:true};
  changes.push({seq:e.seq,data:JSON.stringify(data),message:messageRow({...e,data})});
 }
 // Check even reports outside the selected rooms. Never follow a mismatched
 // link into another room, accept a legacy/ambiguous receipt, or race publication.
 for(const e of db.find<RoomHistoryEvent>('event',{type:'room.message',data:like('%"report"%')},{order:'seq'})){
  const d=JSON.parse(e.data),t=tasks.get(d.report);
  if(!t)continue;
  const login=db.get('attempt',{task:t.id,n:t.attempts})?.login;
  const expected={from:{kind:'agent',...login?{login}:{},task:t.id},kind:'note',text:d.text,mentions:[],report:t.id,attempt:t.attempts};
  if(seen.has(t.id)||e.subject!==taskRoom(t.id)||typeof d.text!=='string'||!isDeepStrictEqual(d,expected))throw Error('Invalid task report');
  replace(e,d,t.id);
  seen.add(t.id);
 }
 if(seen.size!==ids.length)throw Error('Missing task report');
 // Coordinator-generated copies have no report key. Match the entire generated
 // note and its exact destination, never a phrase or a task number in prose.
 const notes=new Map<string,{task:number|null,data:object}>();
 const from={kind:'brain',name:'hub'},kind='note';
 const rooms=new Set<string>();
 for(const t of tasks.values()){
  const room=taskRoom(t.id),follow=followUpsRoom(t.repo);
  rooms.add(room);rooms.add(follow);
  if(t.origin==='lead'){
   const text=`@lead Task ${t.id} (${t.role}) you opened on ${t.repo} at ${t.ref.slice(0,12)} is done: ${t.title}\nIts report is output in task_get {id: "${t.id}"}.`;
   notes.set(`${follow}\n${text}`,{task:null,data:{from,kind,mentions:['lead'],for:'brain',text}});
  }
 }
 for(const e of db.find('event',{subject:oneOf(ids.map(String)),type:'task.why'})){
  const {why}=JSON.parse(e.data),task=Number(e.subject),text=`Why this task: ${why}`;
  if(typeof why==='string')notes.set(`${taskRoom(task)}\n${text}`,{task,data:{from,kind,text,mentions:[]}});
 }
 for(const e of db.find<RoomHistoryEvent>('event',{subject:oneOf([...rooms]),type:'room.message'},{order:'seq'})){
  const d=JSON.parse(e.data),note=notes.get(`${e.subject}\n${d.text}`);
  if(note&&isDeepStrictEqual(d,note.data))replace(e,d,note.task);
 }
 return changes;
}
