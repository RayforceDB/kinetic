import type {Rdb} from './rdb';

// Rooms by name (ARCHITECTURE.md, Rooms). #lobby and #OWNER/REPO (a project's room) are public.
// An issue or pull request has one room, #owner/repo/N (lowercase: GitHub's names are not case
// sensitive), where the reports, notes and agents' messages of every task on it go, each tagged with
// its task. A subtask keeps its own thread, #task/ID, as do the tasks that had one before 1.2.0.
export const taskRoom=(task:number)=>`#task/${task}`;
// A person's own conversation with the lead, #lead/LOGIN (lowercase): private to them, the lead and the
// operators; made when its person first opens it; whatever they say there is for the lead.
export const leadRoom=(login:string)=>`#lead/${login.toLowerCase()}`;
export const leadRoomOf=(room:string)=>{const m=/^#lead\/([a-z0-9-]{1,39})$/.exec(room);return m?m[1]!:null};
export const projectRoom=(repo:string)=>`#${repo}`;
// The lead's own follow-ups of a project (#lead/follow-ups/OWNER/REPO, lowercase; reconcile.ts): private to the lead
// and the operators. Its slashes make it neither a person's conversation nor an item's room, and #lead/ is reserved,
// so no one else makes it.
export const followUpsRoom=(repo:string)=>`#lead/follow-ups/${repo.toLowerCase()}`;
// The control room (HUB.md, The advisor): where the operators, the lead and whoever fills the role of advisor talk about what
// belongs to no one item. Private to them. Other people have their own conversation with the lead (leadRoom).
export const CONTROL_ROOM='#control';
export const taskOf=(room:string)=>{const m=/^#task\/(\d+)$/.exec(room);return m?Number(m[1]):null};
export const itemRoom=(repo:string,number:number)=>`#${repo.toLowerCase()}/${number}`;
const itemPattern=/^#([a-z0-9-]{1,39}\/[a-z0-9._-]{1,100})\/(\d{1,15})$/;
export const itemOf=(room:string)=>{const m=itemPattern.exec(room);return m?{repo:m[1]!,number:Number(m[2])}:null};
// What a person may not name a room they create: a task's or an item's.
export const reservedRoom=(room:string)=>room.toLowerCase()===CONTROL_ROOM||/^#(task|lead)\//.test(room)||/^#[^/]+\/[^/]+\/\d+$/.test(room);

export type TaskRef={id:number,repo:string,number:number,parent:number|null};
// The room a task talks in: its own thread when it is a subtask, already has one or has no item (number 0, the project
// as a whole), else its item's.
export function roomFor(db:Rdb,t:TaskRef):string{
 const own=taskRoom(t.id);
 if(t.parent!==null||!t.number||db.exists('room',{name:own}))return own;
 return itemRoom(t.repo,t.number);
}
export const taskRef=(db:Rdb,id:number)=>db.get<TaskRef>('task',{id},{cols:['id','repo','number','parent']});
export const roomOfTask=(db:Rdb,id:number)=>{const t=taskRef(db,id);return t?roomFor(db,t):taskRoom(id)};
// The rooms a task's messages may be in: its own thread, if it has one, and its item's.
export function roomsOfTask(db:Rdb,id:number):string[]{
 const t=taskRef(db,id);
 if(!t)return [];
 return [taskRoom(id),itemRoom(t.repo,t.number)].filter(n=>db.exists('room',{name:n}));
}
