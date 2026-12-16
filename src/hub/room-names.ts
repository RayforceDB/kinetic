import type {Database} from 'bun:sqlite';

// Rooms by name (ARCHITECTURE.md, Rooms). #lobby and #OWNER/REPO (a project's room) are public.
// An issue or pull request has one room, #owner/repo/N (lowercase: GitHub's names are not case
// sensitive), where the reports, notes and agents' messages of every task on it go, each tagged with
// its task. A subtask keeps its own thread, #task/ID, as do the tasks that had one before 1.2.0.
export const taskRoom=(task:number)=>`#task/${task}`;
export const projectRoom=(repo:string)=>`#${repo}`;
export const taskOf=(room:string)=>{const m=/^#task\/(\d+)$/.exec(room);return m?Number(m[1]):null};
export const itemRoom=(repo:string,number:number)=>`#${repo.toLowerCase()}/${number}`;
const itemPattern=/^#([a-z0-9-]{1,39}\/[a-z0-9._-]{1,100})\/(\d{1,15})$/;
export const itemOf=(room:string)=>{const m=itemPattern.exec(room);return m?{repo:m[1]!,number:Number(m[2])}:null};
// What a person may not name a room they create: a task's or an item's.
export const reservedRoom=(room:string)=>/^#task\//.test(room)||/^#[^/]+\/[^/]+\/\d+$/.test(room);

export type TaskRef={id:number,repo:string,number:number,parent:number|null};
// The room a task talks in: its own thread when it is a subtask or already has one, else its item's.
export function roomFor(db:Database,t:TaskRef):string{
 const own=taskRoom(t.id);
 if(t.parent!==null||db.query('SELECT 1 FROM room WHERE name=?').get(own))return own;
 return itemRoom(t.repo,t.number);
}
export const taskRef=(db:Database,id:number)=>db.query<TaskRef,[number]>('SELECT id,repo,number,parent FROM task WHERE id=?').get(id);
export const roomOfTask=(db:Database,id:number)=>{const t=taskRef(db,id);return t?roomFor(db,t):taskRoom(id)};
// The rooms a task's messages may be in: its own thread, if it has one, and its item's.
export function roomsOfTask(db:Database,id:number):string[]{
 const t=taskRef(db,id);
 if(!t)return [];
 return [taskRoom(id),itemRoom(t.repo,t.number)].filter(n=>db.query('SELECT 1 FROM room WHERE name=?').get(n));
}
// The same in SQL, for a task row named t: the subjects its messages (its report among them) may have.
export const taskRoomsSql=(t:string)=>`('#task/'||${t}.id,'#'||lower(${t}.repo)||'/'||${t}.number)`;
