import {oneOf,type Rdb} from './rdb';

// Select individual historic versions, not a whole note's lineage. The following
// edit carries a second copy in `was`; a forget event repeats the deleted version.
export function retiredNotes(db:Pick<Rdb,'find'|'exists'>,versions:readonly number[]){
 const bad=():never=>{throw Error('Select unique former memory.kept versions with matching successors')};
 const chosen=new Set(versions);
 if(chosen.size!==versions.length||versions.some(n=>!Number.isSafeInteger(n)||n<1))bad();
 const changes=new Map<number,string>();
 if(!chosen.size)return changes;
 const ids=db.find('event',{type:'memory.kept',seq:oneOf(versions)},{cols:['subject']}).map(e=>e.subject);
 if(ids.length!==chosen.size)bad();
 for(const subject of new Set(ids)){
  const rows=db.find('event',{subject,type:oneOf(['memory.kept','memory.forgotten'])},{order:'seq',cols:['type','seq','data']});
  const values=rows.map(e=>JSON.parse(e.data));
  const dirty=new Set<number>();
  for(const [i,row] of rows.entries()){
   if(!chosen.has(row.seq))continue;
   const d=values[i],next=values[i+1];
   if(!next||typeof d?.text!=='string'||typeof d.title!=='string'||d.id!==Number(subject)||next.id!==d.id)bad();
   const forgotten=rows[i+1]!.type==='memory.forgotten';
   if(forgotten&&(i+2!==rows.length||db.exists('memory',{id:d.id})))bad();
   const copy=forgotten?next:next.was;
   if(copy?.text!==d.text||copy.title!==d.title)bad();
   d.title=copy.title='[removed]';d.text=copy.text='[removed]';
   dirty.add(i);dirty.add(i+1);
  }
  for(const i of dirty){const r=rows[i]!,data=JSON.stringify(values[i]);if(r.data!==data)changes.set(r.seq,data)}
 }
 return changes;
}
