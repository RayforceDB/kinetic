import {retireReports} from './retire-reports';
import {createHash} from 'node:crypto';
import {oneOf,type Rdb} from './rdb';
import {retiredNotes} from './retire-notes';
import {planRetireContent,type ContentSelection} from './retire-content';
import {planRoomRetirement,type RoomSelection,type RoomHistoryEvent} from './retire-rooms';
import type {MessageRow} from './messages';

export type Selection={projects:ContentSelection[],versions:number[],rooms:RoomSelection[]};
function exact(v:unknown,keys:string[]){
 if(!v||typeof v!=='object'||Object.keys(v).sort().join('|')!==keys.sort().join('|')||keys.some(k=>!Object.hasOwn(v,k)))throw Error('Invalid selection');
}
function plan(db:Rdb,s:Selection){
 exact(s,['projects','versions','rooms']);
 if(!Array.isArray(s.projects)||!Array.isArray(s.rooms)||!Array.isArray(s.versions)||new Set(s.projects.map(p=>p.repo)).size!==s.projects.length||new Set(s.rooms.map(r=>r.room)).size!==s.rooms.length)throw Error('Invalid selection');
 if(db.exists('task',{state:oneOf(['assigned','waiting','open'])}))throw Error('Drain the hub first');
 const hash=createHash('sha256').update(JSON.stringify(['retirement/v1',s]));
 const events=retiredNotes(db,s.versions),messages:MessageRow[]=[];
 const projects=s.projects.map(p=>{
  exact(p,['repo','tasks']);
  const c=planRetireContent(db,p);
  if(c.unhandled.length)throw Error('Unsupported event');
  hash.update(c.digest);
  for(const e of c.events)events.set(e.seq,e.set.data);
  for(const e of db.find<RoomHistoryEvent>('event',{subject:oneOf(p.tasks.map(String)),type:'task.journal'},{order:'seq'})){
   const d=JSON.parse(e.data);
   if(!Array.isArray(d.entries)||!Number.isSafeInteger(d.attempt)||!Number.isSafeInteger(d.n))throw Error('Invalid batch');
   if(d.entries.length)events.set(e.seq,JSON.stringify({attempt:d.attempt,n:d.n,entries:[],compacted:d.entries.length}));
  }
  return c;
 });
 for(const change of retireReports(db,projects.flatMap(p=>p.tasks.map(t=>t.id)))){
  events.set(change.seq,change.data);
  messages.push(change.message);
 }
 for(const r of s.rooms){
  exact(r,['room','messages','decisions']);
  const room=db.get<{name:string,public:number,settled_at:number|null}>('room',{name:r.room});
  if(!room)throw Error('Missing room');
  const history={room,events:db.find<RoomHistoryEvent>('event',{subject:r.room,type:oneOf(['room.message','decision.recorded'])},{order:'seq'}),messages:db.find<MessageRow>('message',{room:r.room},{order:'seq'})};
  const changes=planRoomRetirement(history,r);
  hash.update(JSON.stringify(history));
  for(const e of changes.events)events.set(e.seq,e.data);
  messages.push(...changes.messages);
 }
 if(!events.size)throw Error('No changes');
 const original=db.find('event',{seq:oneOf([...events.keys()])},{order:'seq'});
 const digest=hash.update(JSON.stringify([original,[...events],messages])).digest('hex');
 return {projects,messages,events,receipt:{digest,tasks:projects.flatMap(p=>p.tasks.map(t=>t.id)),events:original.map(e=>e.seq),messages:messages.map(m=>m.seq)}};
}
export function retire(db:Rdb,s:Selection,confirm?:string){
 if(confirm===undefined)return plan(db,s).receipt;
 return db.tx(()=>{
  const p=plan(db,s);
  if(confirm!==p.receipt.digest)throw Error('Stale preview');
  const check=(actual:number,n=1)=>{if(actual!==n)throw Error('Changed selection')};
  for(const c of p.projects){
   for(const t of c.tasks)check(db.update('task',{id:t.id},t.set));
   for(const a of c.attempts)check(db.update('attempt',{task:a.task,n:a.n},a.set));
  }
  for(const {seq,...set} of p.messages)check(db.update('message',{seq},set));
  check(db.update('event',{seq:oneOf(p.receipt.events)},e=>({data:p.events.get(e.seq)!})),p.events.size);
  return p.receipt;
 });
}
