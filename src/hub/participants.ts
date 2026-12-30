import {eventsOf,latestRevision,revisionAt} from './drafts';
import {isWriter} from './rules';
import {ci,ge,lt,ne,type Rdb} from './rdb';
import {reportFor} from './carried';

// Who takes part in a draft, or in the reviews of a pull request, across its rounds (HUB.md, Participants). A round is a task of
// its own; the participant is the agent that did the last one of the same kind: the writer of the revision a writer goes on
// from, the last reviewer in the same role for a review. It sleeps between rounds on its node (node: sleep.ts), and the next
// round goes to that node when it is free, to be gone on with in the same session. Anyone else can take the round over: the
// graph brings the rounds before it (earlier.ts).

type T={id:number,repo:string,kind:string,number:number,role:string,ref:string,parent:number|null,draft?:number|null,draft_rev?:number|null,credit_selection?:unknown,origin?:string|null};
export type Partner={task:number,node:string,agent:string|null};
/** Who did the round before this task's, or null: a first round, a subtask, or a role that reads no revision. */
export function partner(db:Rdb,t:T):Partner|null{
 if(t.parent!==null||t.credit_selection!=null)return null;
 // Given where author and reviewer disagree: a second opinion, not the same agent again.
 if(t.draft!=null&&['lead','operator','maintainer'].includes(t.origin??'')&&onlyAnswered(db,t.draft))return null;
 const did=(task:number,n?:number):Partner|null=>{
  const a=db.find<{node:string,agent:string|null}>('attempt',n===undefined?{task}:{task,n},{order:[['n','desc']],limit:1,cols:['node','agent']})[0];
  return a?{task,...a}:null;
 };
 if(t.kind==='issue'){
  if(t.draft==null||!t.draft_rev)return null;
  if(isWriter(t.role)){
   const last=latestRevision(db,t.draft);
   // In the same role alone: its session was told that role.
   return last&&last.n===t.draft_rev&&db.exists('task',{id:last.task,role:t.role})?did(last.task,last.attempt):null;
  }
 }else if(isWriter(t.role))return null;
 const same={role:t.role,parent:null,state:'done',credit_selection:null,id:lt(t.id)};
 const last=db.get<{id:number}>('task',t.kind==='issue'?{...same,draft:t.draft!}:{...same,repo:ci(t.repo),number:t.number,kind:'pr',ref:ne(t.ref)},{order:[['id','desc']],cols:['id']});
 return last?did(last.id):null;
}

export type ToAnswer={room:string,seq:number,task:string};
/** For a writer that goes on from a refused revision: the latest review of each role there, where it asked for changes, as
 * messages of the item's room. The writer answers each, and the next review reads the answers. */
export function toAnswer(db:Rdb,t:T):ToAnswer[]{
 if(t.parent!==null||t.kind!=='issue'||t.draft==null||!t.draft_rev||!isWriter(t.role))return [];
 const latest=new Map(db.find<{id:number,role:string,verdict:string|null}>('task',{draft:t.draft,draft_rev:t.draft_rev,parent:null,state:'done',credit_selection:null},{order:'id',cols:['id','role','verdict']})
  .filter(r=>!isWriter(r.role)).map(r=>[r.role,r]));
 return [...latest.values()].filter(r=>r.verdict==='changes').flatMap(r=>{const at=reportFor(db,t.id,r.id);return at?[{...at,task:String(r.id)}]:[]});
}
/** What the writer of a task said in reply to a message of its item's room, in order. */
export function answersTo(db:Rdb,writer:number,at:{room:string,seq:number}):string[]{
 return db.find<{data:string}>('event',{subject:at.room,type:'room.message'},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data))
  .filter(d=>d.reply_to===at.seq&&d.from?.kind==='agent'&&Number(d.from.task??d.task)===writer&&typeof d.text==='string').map(d=>d.text.trim()).filter(Boolean);
}
/** Whether a writer that left the draft as it was answered every review that refused it: its answers then go back to the
 * reviewer as a revision with the same change. */
export const answered=(db:Rdb,t:T)=>{const asked=toAnswer(db,t);return asked.length>0&&asked.every(a=>answersTo(db,t.id,a).length>0)};
/** Whether the latest revision only answered the reviews of the one before (the same change on the same base). Refused again,
 * its author and its reviewer disagree: nobody gains from another round of the two, and the lead decides. A round granted
 * since, or another approach settled (a grant too), is that decision. */
export function onlyAnswered(db:Rdb,draft:number):boolean{
 const last=latestRevision(db,draft),was=last&&last.n>1?revisionAt(db,draft,last.n-1):null;
 if(!last||!was||last.patch!==was.patch||last.base_ref!==was.base_ref)return false;
 const d=db.get<{repo:string,number:number}>('draft',{id:draft},{cols:['repo','number']})!;
 return !eventsOf(db,{type:'draft.granted',subject:`${d.repo}#${d.number}`,ts:ge(last.created_at)}).some(e=>e.data?.draft===draft);
}
