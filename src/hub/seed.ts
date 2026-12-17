import type {Rdb} from './rdb';
import {defaultRoles} from './schema';

// What a new hub's database starts with, as the SQLite hub's migrations left it: the lobby and the
// two first roles, and the events that say so. A database that has events is left alone.
export function seed(db:Rdb,now=Date.now()):boolean{
 if(db.count('event')>0)return false;
 db.tx(()=>{
  const emit=(type:string,subject:string,data:unknown,pub:boolean)=>db.insert('event',{ts:now,type,subject,data:JSON.stringify(data),public:pub?1:0});
  emit('hub.migrated','3',{tasks:0},false);
  db.insert('room',{name:'#lobby',public:1,created_at:now},{or:'ignore'});
  emit('room.created','#lobby',{public:true},true);
  for(const [name,prompt] of Object.entries(defaultRoles)){
   db.insert('role',{name,prompt,version:1,updated_at:now},{or:'ignore'});
   emit('role.defined',name,{prompt,version:1},false);
  }
 });
 return true;
}
