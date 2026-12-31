import {draftOfPull,latestRevision,liveDraft,roundsClosed,writersOn,writerStopped,type Draft} from './drafts';
import {graph,holdRef,itemRef,planRef,taskRef} from './graph';
import {nonBlocking} from './nudges';
import {onlyAnswered} from './participants';
import {plannedSteps} from './plans';
import {noImplementation,triageOf} from './quality';
import {isPaused} from './registry';
import {itemRoom} from './room-names';
import {isWriter} from './rules';
import {isAuditIssue,onlyGiven} from './settings';
import {AUDIT,RETRO} from './catalog';
import {ci,oneOf,type Rdb} from './rdb';
import type {Store} from './store';

// The planner (HUB.md, The planner): the one place that says whether the hub may give an item a piece of work by itself, now.
// It reads the work graph: what stands before the item (its gates and the edges into it) and where its draft is. The modules
// that see something happen (rules.ts, pipeline.ts, pull-rounds.ts, autofill.ts) only propose work and prepare what its agent
// is told; coordinator.open asks here, in the write that opens it, so nothing comes between the question and the task.
// What the lead or a person gives is theirs to decide, and is not asked about.

export type Work={repo:string,number:number,kind:'issue'|'pr',role:string,
 // refresh: it only brings the draft up to its base, which is no writer round.
 refresh?:boolean,
 // asked: something outside asked for it on the item just now and will not again (a label, a review on GitHub, a failed
 // check): neither what an earlier triage said, nor an edge, a plan or an open question drops it.
 asked?:boolean,
 // reviews: a round for the reviews that asked for changes.
 reviews?:boolean};
export type Stop={reason:'paused'|'given'|'closed'|'blocked'|'planned'|'held'|'asked'|'writer'|'disposition'|'rounds'|'disagree'|'complete'|'audit',
 // The vertex that stands before it, as graph names it.
 by:string,detail:string};

type Question={seq:number,room:string,ts:number,about:string|null,mentions:string};
/** The questions people have to answer, by room, oldest first: nobody did, nor put them aside. The lead's own word under one,
 * not given as its answer, is none, nor that of somebody who does not decide it (undecided, rooms.ts). One about a hold
 * (nudges.ts) waits on nobody's work: the item's work goes on meanwhile. */
export const questions=(db:Rdb)=>db.memo('planner.questions',['message','need_dismissed'],()=>{
 const open=new Map(db.find<Question>('message',{kind:'question'},{order:'seq',cols:['seq','room','ts','about','mentions']})
  .filter(q=>!(q.about!==null&&nonBlocking.has(q.about))&&q.mentions.trim().split(' ').some(m=>m!==''&&m!=='lead'&&m!=='brain'&&m!=='advisor')).map(q=>[q.seq,q]));
 if(open.size)for(const r of db.find<{seq:number,room:string,kind:string,from_scope:string|null,reply_to:number}>('message',{reply_to:oneOf([...open.keys()]),undecided:0},{order:'seq',cols:['seq','room','kind','from_scope','reply_to']}))
  if(r.seq>r.reply_to&&open.get(r.reply_to)?.room===r.room&&!(r.from_scope==='lead'&&!['answer','approval.reply'].includes(r.kind)))open.delete(r.reply_to);
 if(open.size)for(const d of db.find<{seq:number}>('need_dismissed',{seq:oneOf([...open.keys()])},{cols:['seq']}))open.delete(d.seq);
 const rooms=new Map<string,Question[]>();
 for(const q of open.values()){const of=rooms.get(q.room);if(of)of.push(q);else rooms.set(q.room,[q])}
 return rooms;
});

export function planner(store:Store,o:{rounds:number}){
 const {db}=store,kg=graph(store);
 const pullOf=(d:Draft)=>{const n=Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1]);return Number.isSafeInteger(n)?n:null};
 /** What stands before this work now, all of it; empty when the hub may give it. */
 function stops(w:Work):Stop[]{
  const out:Stop[]=[],stop=(reason:Stop['reason'],by:string,detail:string)=>{out.push({reason,by,detail})};
  const d=w.kind==='pr'?draftOfPull(db,w.repo,w.number):liveDraft(db,w.repo,w.number);
  const pull=d?pullOf(d):null,on=[...new Set([w.number,...d?[d.number]:[],...pull?[pull]:[]])];
  if(isPaused(db,w.repo))stop('paused',`project:${w.repo}`,'its project is paused');
  if(onlyGiven(db,w.repo))stop('given',`project:${w.repo}`,'its project works only on what the lead or a person gives');
  // A review of a revision that is there waits for nothing, nor does a retrospective of what has ended. Work that begins
  // something (a triage, a first fix, a round, another approach to a draft) waits for what blocks its item.
  const writes=isWriter(w.role);
  if(d&&!writes&&w.role!=='design'||w.role===RETRO)return out;
  // The issue a project's audits were kept on asks for nothing.
  if(w.role!==AUDIT&&!w.asked&&isAuditIssue(db,w.repo,w.number))stop('audit',itemRef(w.repo,w.number),`#${w.number} is where its audits were kept: it asks for nothing`);
  for(const n of on)if(db.exists('item',{repo:ci(w.repo),number:n,state:'closed'}))stop('closed',itemRef(w.repo,n),`#${n} is closed`);
  const begins=!w.asked&&(writes||w.role==='triage'||w.role==='design');
  if(begins)for(const n of on)for(const by of kg.heldBy(w.repo,n))stop('blocked',by,`#${n} waits for ${by}`);
  if(begins)for(const p of plannedSteps(db))if(p.repo.toLowerCase()===w.repo.toLowerCase()&&on.includes(p.number))stop('planned',planRef(p.id),`step ${p.id} is planned on #${p.number}`);
  // A hold on an issue or its draft stops its writers. One on a pull request stops the merge alone, and what settles it goes on;
  // only a writer a rule wants on a published draft's pull request itself waits for that one too.
  const holds=d?[d.number,...w.kind==='pr'?[w.number]:[]]:writes&&w.kind==='issue'?[w.number]:[];
  for(const n of holds)if(db.exists('pr_hold',{repo:ci(w.repo),number:n}))stop('held',holdRef(w.repo,n),`#${n} is held on the hub`);
  if(!d&&w.kind==='issue'&&!w.asked&&(writes||w.role==='triage')&&noImplementation(triageOf(db,w.repo,w.number)?.output))stop('complete',itemRef(w.repo,w.number),'its triage says no change is needed');
  if(!writes)return out;
  // Bringing a draft up to its base takes no round: a question of the hub about the draft does not hold it.
  const asks=()=>{if(!w.asked)for(const n of on)for(const q of questions(db).get(itemRoom(w.repo,n))??[])if(!w.refresh||q.about===null)stop('asked',`question:${q.seq}`,`a question to people in the room of #${n} waits`);};
  if(!d){asks();return out}
  for(const t of writersOn(db,d.id))stop('writer',taskRef(t.id),`${t.role} (task ${t.id}) is at work on its draft`);
  if(writerStopped(db,d,!!w.refresh))stop('disposition',itemRef(d.repo,d.number),'what becomes of its draft after "No more rounds" is open or decided');
  if(w.refresh){asks();return out}
  const last=latestRevision(db,d.id);
  // Spent rounds have a way on of their own (another approach, or people asked), a disagreement at the last one too.
  if(roundsClosed(db,d,o.rounds))stop('rounds',itemRef(d.repo,d.number),'its draft has used its writer rounds');
  else if(w.reviews&&last&&onlyAnswered(db,d.id))stop('disagree',`revision:${d.id}/${last.n}`,'its author and its reviewer disagree: the lead decides');
  asks();
  return out;
 }
 return {stops};
}
export type Planner=ReturnType<typeof planner>;
