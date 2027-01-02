import type {Task} from './coordinator';
import {draftById,keptOpenAbout,keptOpenNotice,latestRevision,overtaken,tellOnce,type Draft,type Drafts} from './drafts';
import {closeResults,mergeResults} from './fixed-elsewhere';
import {knownClosed,recordOutcome,toldState} from './item-events';
import {ci,like,ne,notNull,oneOf,type Rdb} from './rdb';
import {isWriter} from './rules';
import type {Emit,Store} from './store';
import {pullIn,pullWhere,samePull} from './project-identity';

// An older hub that recovered a lost pull request saved its link alone (#285; since #283 and #284 the outcome is saved with it): one
// merged or closed before that link stayed open on its task, as its webhook had found no task to tell. That webhook is on record
// (item.closed), so each start looks once at the tasks still without an outcome and records what it says, as the webhook would have
// (recordOutcome): the task's outcome at the time of that event, and one result.merged or result.closed that points to it (recorded).
// The pull request's own published draft ends with it. One write for each task, so a start that is interrupted leaves the rest to the
// next, and what was repaired is never looked at again. Only the hub's own records are read: GitHub is not asked, no event is
// changed, nothing is waived, and no pull request is closed. Where the records do not agree, the task stays as it is.

type Seen={seq:number,ts:number,type:string,data:Record<string,any>};
const eventsOn=(db:Rdb,subject:string):Seen[]=>db.find<{seq:number,ts:number,type:string,data:string}>('event',{subject:ci(subject)},{order:'seq',cols:['seq','ts','type','data']})
 .map(e=>({...e,data:JSON.parse(e.data) as Record<string,any>}));
// The blocker of a pr.status that says the pull request is not open.
const closedBy=(e:Seen)=>Array.isArray(e.data.blockers)?e.data.blockers.find((b:any)=>b?.kind==='closed'):undefined;
const same=(a:unknown,b:string)=>typeof a==='string'&&a.toLowerCase()===b.toLowerCase();

// What the records say became of task t's pull request before the task was linked to it, and the event that says so; null: nothing, or
// not without a doubt.
function evidence(db:Rdb,t:Task):{state:'merged'|'closed',event:Seen,repo:string,number:number}|null{
 const url=t.pull_url!,pull=pullIn(db,t.repo,url),its=(u:unknown)=>samePull(db,t.repo,u,url);
 if(!pull||!same(pull.repo,t.repo)||mergeResults(db,t).length||closeResults(db,t).length)return null;
 // Whose it is: one task's alone, by the tasks, the drafts and the publications on record.
 if(db.count('task',pullWhere(db,t.repo,pull.number))!==1||db.exists('draft',{...pullWhere(db,t.repo,pull.number),pull_task:ne(t.id)}))return null;
 const published=db.find<{seq:number,ts:number,subject:string,data:string}>('event',{type:'task.published',data:like(`%/pull/${pull.number}"%`)},{order:'seq',cols:['seq','ts','subject','data']})
  .map(e=>({seq:e.seq,ts:e.ts,subject:e.subject,data:JSON.parse(e.data) as Record<string,any>}));
 const links=published.filter(e=>e.data.kind==='pull_request'&&its(e.data.url)),link=links[0];
 if(!link||links.some(e=>e.subject!==String(t.id)))return null;
 const all=eventsOn(db,`${pull.repo}#${pull.number}`),life=all.filter(e=>(e.type==='item.closed'||e.type==='item.opened')&&e.data.kind==='pr');
 const found=(state:'merged'|'closed',event:Seen)=>event.seq<link.seq&&its(event.data.url)?{state,event,repo:pull.repo,number:pull.number}:null;
 const first=life.findIndex(e=>e.type==='item.closed'&&e.data.merged===true);
 if(first>=0){
  // A merge is for good, whatever else was seen of it late. But a closing without one, before or after it, or an opening after it, contradicts it.
  const whole=life.slice(first).every(e=>e.type==='item.closed'&&e.data.merged===true)&&(first===0||life[first-1]!.type==='item.opened');
  return whole?found('merged',life[first]!):null;
 }
 // Closed without merging: only while that is the last word of every record. The time GitHub gave it (toldState) tells that no late webhook said it.
 const last=life.at(-1),told=toldState(db,pull.repo,pull.number);
 if(!last||last.type!=='item.closed'||last.data.merged!==false||!knownClosed(db,pull.repo,pull.number)||told?.state!=='closed')return null;
 // The hub merged it itself, whenever that was, or a check of its status found it merged: no closing without a merge is the last word.
 if(all.some(e=>e.type==='action.item_merge'||e.type==='action.automerge'&&!e.data.error||e.type==='pr.status'&&closedBy(e)?.detail==='already merged'))return null;
 // Open since, by any webhook of it (an older hub did not keep a comment's state on the item).
 if(all.some(e=>e.seq>last.seq&&e.type.startsWith('item.')&&e.data.state==='open'))return null;
 // Or by what the hub did or read on GitHub itself, whose webhook may never have come: it reopened it, updated its branch, pushed a
 // commit to it (a revision, a correction, a credit, a breaking change), all of which only an open one takes, or found it open.
 // The closing's own webhook may come after that: GitHub's time of it counts too.
 const later=(e:{seq:number,ts:number})=>e.seq>last.seq||e.ts>told.at!;
 if(all.some(e=>later(e)&&(e.type==='action.item_reopen'||e.type==='action.item_update_branch'||e.type==='pr.status'&&Array.isArray(e.data.blockers)&&!closedBy(e))))return null;
 if(published.some(e=>later(e)&&e.data.kind==='correction'&&its(e.data.pull)))return null;
 if(eventsOn(db,`${t.repo}#${t.number}`).some(e=>later(e)&&(e.type==='draft.pull_seen'&&its(e.data.url)&&e.data.state!=='closed'
  ||e.type==='draft.published'&&e.data.kind==='commit'&&its(String(e.data.url).replace(/(\/pull\/\d+)\/.*$/,'$1'))
  ||/^draft\.(credit|breaking)/.test(e.type)&&its(e.data.pull_url))))return null;
 // Or as one that another draft carries, read open as that was recorded.
 if(db.find<{seq:number,ts:number,data:string}>('event',{type:oneOf(['draft.consolidation','draft.credit_sources']),data:like(`%"number":${pull.number},%`)},{cols:['seq','ts','data']})
  .some(e=>{const d=JSON.parse(e.data);return later(e)&&same(d.repo,pull.repo)&&d.sources?.some((x:any)=>x?.number===pull.number)}))return null;
 return found('closed',last);
}

// What is unfinished on published draft d, which ending it would displace, or null.
function unfinished(db:Rdb,d:Draft):string|null{
 const pull=pullIn(db,d.repo,d.pull_url)!;
 const newer=overtaken(db,d.id,d.published_rev??0);
 if(newer)return newer;
 if(d.pending_sha!==null)return `the publication of revision ${d.pending_rev??'?'} (commit ${d.pending_sha.slice(0,12)}) is pending`;
 const correcting=db.get<{id:number}>('task',{repo:ci(pull.repo),number:pull.number,kind:'pr',correction:'pending',corrected_at:null},{cols:['id']});
 if(correcting)return `a correction of task ${correcting.id} is pending`;
 const work=db.find<{id:number,role:string,kind:string,number:number,draft:number|null}>('task',{repo:ci(d.repo),number:oneOf([d.number,pull.number]),state:oneOf(['open','assigned','waiting'])},
  {order:'id',cols:['id','role','kind','number','draft']}).filter(t=>t.draft===d.id||(t.kind==='pr'?t.number===pull.number:t.number===d.number&&isWriter(t.role)));
 return work.length?`${work.map(t=>`${t.role} (task ${t.id})`).join(', ')} is at work on it`:null;
}

export type Repaired={merged:number,closed:number,kept:number};
export function repairOutcomes(store:Store,drafts:Pick<Drafts,'end'>,log:(line:Record<string,unknown>)=>void=()=>{}):Repaired{
 const {db}=store,done:Repaired={merged:0,closed:0,kept:0};
 // All that decides is read in the write itself, the draft too.
 const repair=(emit:Emit,id:number)=>{
  const t=db.get<Task>('task',{id,parent:null,pull_url:notNull,merged_at:null,closed_at:null}),x=t&&evidence(db,t);
  if(!t||!x)return null;
  const {state,event}=x;
  recordOutcome(db,emit,t,{repo:x.repo,number:x.number,url:t.pull_url!},state,event.ts,{by:event.data.by??null,recorded:{seq:event.seq,ts:event.ts}});
  const own=db.get<{id:number}>('draft',{...pullWhere(db,t.repo,x.number),pull_task:t.id,state:'published'},{cols:['id']}),d=own&&draftById(db,own.id);
  const why=d&&unfinished(db,d);
  if(d&&why)tellOnce(db,store,emit,d,latestRevision(db,d.id)?.n??0,keptOpenAbout,keptOpenNotice(t.pull_url!,state,why));
  else if(d)drafts.end(d,state==='merged'?'merged':'pull request closed');
  return {state,kept:!!why};
 };
 const failed=(e:unknown,task?:number)=>log({level:'error',job:'outcome-repair',...task!==undefined?{task}:{},error:String((e as Error)?.message??e).slice(0,300)});
 try{
  // Only one whose closing is on record can be repaired: looked up once for all, not for every open pull request at each start.
  const closings=new Set(db.find<{subject:string}>('event',{type:'item.closed'},{cols:['subject']}).map(e=>e.subject.toLowerCase()));
  for(const {id,repo,pull_url} of db.find<{id:number,repo:string,pull_url:string}>('task',{parent:null,pull_url:notNull,merged_at:null,closed_at:null},{order:'id',cols:['id','repo','pull_url']})){
   const pull=pullIn(db,repo,pull_url);
   if(!pull||!closings.has(`${pull.repo}#${pull.number}`.toLowerCase()))continue;
   try{
    const r=store.write(emit=>repair(emit,id));
    if(r){done[r.state]++;if(r.kept)done.kept++}
   }catch(e){failed(e,id)}
  }
 }catch(e){failed(e)}
 if(done.merged||done.closed)log({level:'info',job:'outcome-repair',...done});
 return done;
}
