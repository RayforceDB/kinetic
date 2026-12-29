import type {EarlierRound,JournalEntry} from '../shared/bus';
import {outputOf} from './drafts';
import type {Round} from './graph';
import {oneOf,type Rdb} from './rdb';
import {taskRoom} from './room-names';
import {roomOfTask} from './rooms';

// What the writer of a draft's next round gets of the writers before it (HUB.md, Tasks). A round is a task of its own, and
// task.journal is kept per task: the rounds are found over the work graph (graph.ts, roundsBefore), and each brings what its
// writer reported, what it left for the next one (task_note, and whatever else it said in its room) and its journal. Only a
// writer gets them: a review judges the change itself, not what its author thought.

/** At most this much of an assignment is earlier rounds; the draft, the task's own journal and patch go first. */
export const EARLIER_BYTES=1536*1024;
const REPORT=16*1024,NOTES=8*1024;
// What a tool printed or a file held is cut in its middle; what the agent itself wrote is kept longer.
const cut=(s:string,max:number)=>s.length<=max?s:`${s.slice(0,Math.ceil(max*2/3))}\n[${s.length-max} characters left out]\n${s.slice(-Math.floor(max/3))}`;
const bytes=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));
function shorter(v:unknown,max:number):unknown{
 if(typeof v==='string')return cut(v,max);
 if(Array.isArray(v))return v.map(x=>shorter(x,max));
 if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,shorter(x,max)]));
 return v;
}
const said=(e:JournalEntry)=>e.type==='assistant'||e.type==='message'&&e.role==='assistant'||(e.item as {type?:unknown}|undefined)?.type==='agent_message'||e.type==='text';
const short=(e:JournalEntry)=>shorter(e,said(e)?8000:1500) as JournalEntry;

/** The rounds before, oldest first, in at most room bytes: reports and notes of all first, then journals, the latest round's
 * first and of each its end. left_out counts the entries a journal is short of. */
export function earlierRounds(db:Rdb,rounds:Round[],room:number):EarlierRound[]{
 let left=Math.min(room,EARLIER_BYTES)-64;
 const out:EarlierRound[]=[];
 if(!rounds.length)return out;
 for(const r of rounds){
  const t=db.get<{id:number,repo:string,kind:string,number:number}>('task',{id:r.task},{cols:['id','repo','kind','number']});
  if(!t)continue;
  const notes=db.find<{type:string,data:string}>('event',{subject:oneOf([...new Set([taskRoom(r.task),roomOfTask(db,r.task)])]),type:'room.message'},{order:'seq',cols:['type','data']})
   .map(e=>JSON.parse(e.data)).filter(d=>d.from?.kind==='agent'&&Number(d.from.task??d.task)===r.task&&!d.report&&typeof d.text==='string').map(d=>String(d.text));
  const kept:string[]=[];let size=0;
  for(const n of notes.reverse()){const s=cut(n,NOTES/2);if((size+=Buffer.byteLength(s))>NOTES)break;kept.unshift(s)}
  const e:EarlierRound={task:String(r.task),revision:r.revision,report:cut(outputOf(db,r)??'',REPORT),notes:kept,journal:[],left_out:0};
  if(bytes(e)+1>left)break;
  left-=bytes(e)+1;out.push(e);
 }
 for(const e of out){
  const r=rounds.find(x=>String(x.task)===e.task&&x.revision===e.revision)!;
  const rows=db.find<{data:string}>('event',{subject:e.task,type:'task.journal'},{order:'seq',cols:['data']}).map(x=>JSON.parse(x.data)).filter(d=>Number(d.attempt)<=r.attempt);
  const all=rows.flatMap(d=>(d.entries??[]) as JournalEntry[]);
  let k=all.length;
  while(k>0){const s=short(all[k-1]!),n=bytes(s)+1;if(n>left)break;left-=n;e.journal.push(s);k--}
  e.journal.reverse();
  e.left_out=k;
  const agent=all.findLast(x=>typeof x.agent==='string')?.agent;
  if(typeof agent==='string'&&agent.length<=32&&left>64){e.agent=agent;left-=64}
 }
 return out.reverse();
}
