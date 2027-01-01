import {oneOf,type Rdb} from './rdb';
import {isRoom} from '../shared/bus';

// A lookup, not an eligibility check. Never include event payloads in the result.
export function contextIndex(db:Rdb,filter:{notes:number[],rooms:string[],tasks:number[]}){
 const bad=()=>{throw Error('Invalid context index filter')};
 if(!filter||Object.keys(filter).sort().join(',')!=='notes,rooms,tasks')bad();
 const {notes,rooms,tasks}=filter;
 for(const ids of [notes,tasks])if(!Array.isArray(ids)||ids.some(n=>!Number.isSafeInteger(n)||n<1))bad();
 if(!Array.isArray(rooms)||rooms.some(n=>typeof n!=='string'||!isRoom(n))||!(rooms.length+notes.length+tasks.length))bad();
 const events=(types:string[],subjects:string[])=>subjects.length?db.find<{seq:number,type:string,subject:string}>('event',{type:oneOf(types),subject:oneOf(subjects)},{cols:['seq','type','subject'],order:'seq'}):[];
 return {
  notes:events(['memory.kept','memory.forgotten'],notes.map(String)).map(({seq,type,subject})=>({seq,type,note:Number(subject)})),
  rooms:events(['room.message','decision.recorded'],rooms).map(({seq,type,subject})=>({seq,type,room:subject})),
  tasks:tasks.length?db.find('task',{id:oneOf(tasks)},{cols:['id','repo','number','parent','draft','origin','state'],order:'id'}):[],
 };
}
