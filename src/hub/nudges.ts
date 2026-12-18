import {isLeadKind} from '../shared/bus';
import {liveDraft} from './drafts';
import {ci} from './rdb';
import {createRoom,itemRoom,leadFirst} from './rooms';
import type {Store} from './store';

// What waits on someone while agents are free (HUB.md, Nudges): the hub asks, so nothing waits on someone
// remembering. Each question goes to the lead first (leadFirst: `for` it, with `lead_until`), and to the
// operators' and maintainers' "Needs you" when the lead leaves it unanswered.
//
// - A backlog item only the lead may take further (`lead-decides`: a writer that ended without a pull request, a
//   person's change request, findings nobody disposed of) is asked about once agents are free and it has waited
//   `waitMs`: in the item's room, once for each reason it waits.
// - A hold (pr_hold, draft_hold) older than `holdMs` is asked about in its item's room: release it, or keep it.
//   Released when an operator, a maintainer of the project, or the lead for a lead's hold answers release; kept,
//   it is asked about again `holdMs` after the answer. A question about a hold does not hold back work on its item
//   (backlog.ts, pipeline.ts read questions with `about: hold` as nobody's to wait on).
//
// Each question is a private `hub.nudged {repo, number, about, key, question}`.

export type NudgeAbout='lead-decides'|'hold';
export const RELEASE='Release it',KEEP='Keep it held';
type Who={by:string,by_kind:'lead'|'operator'|'maintainer'};
type Account={repo:string,number:number,kind:string,title?:string,reason:string,detail:string};
type Person={kind:'person',login:string,account:number|null};

export function nudges(store:Store,o:{
 leadFirst?:()=>number,
 access?:{maintains(who:Person,repo:string):boolean,isMaintainer(who:Person,repo:string):boolean}|null,
 release:(repo:string,number:number,who:Who,o:{onlyLead?:boolean,draft?:boolean})=>unknown,
 holdMs?:number,waitMs?:number,everyMs?:number,
 log?:(line:Record<string,unknown>)=>void,
}){
 const {db}=store;
 const holdMs=o.holdMs??24*3600_000,waitMs=o.waitMs??30*60_000;
 const log=o.log??(()=>{});
 const nudged=(repo:string,number:number,about:NudgeAbout)=>db.find<{ts:number,data:string}>('event',{type:'hub.nudged',subject:`${repo.toLowerCase()}#${number}`},
  {order:[['seq','desc']],cols:['ts','data']}).map(e=>({ts:e.ts,...JSON.parse(e.data) as {about:NudgeAbout,key:string,question:number}})).filter(e=>e.about===about);
 // The answer under a question, or null: what a reader said in reply (the lead's own word under it counts here: it was asked first).
 const answerOf=(room:string,q:number)=>db.get<{seq:number,ts:number}>('message',{room,reply_to:q},{order:'seq',cols:['seq','ts']});
 function ask(repo:string,number:number,about:NudgeAbout,key:string,text:string,options?:{label:string,detail:string}[]){
  const room=itemRoom(repo,number);
  store.write(emit=>{
   createRoom(emit,store,room,false);
   const q=emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'question',mentions:['operators','maintainers'],about,
    ...options?{options}:{},...leadFirst(o.leadFirst?.()??0,store.now()),text},false);
   emit('hub.nudged',`${repo.toLowerCase()}#${number}`,{repo,number,about,key,question:q.seq},false);
  });
 }

 // When each item was first seen waiting on the lead, for this process (a restart waits once more).
 const firstSeen=new Map<string,{key:string,at:number}>();
 /** From a backlog pass while agents are free: ask about what only the lead may take further and has left. */
 function backlog(free:number,accounted:Account[]){
  const now=store.now(),seen=new Set<string>();
  for(const a of accounted){
   if(a.reason!=='lead-decides')continue;
   const k=`${a.repo.toLowerCase()}#${a.number}`;seen.add(k);
   const f=firstSeen.get(k);
   if(!f||f.key!==a.detail){firstSeen.set(k,{key:a.detail,at:now});continue}
   if(free<=0||now-f.at<waitMs)continue;
   if(nudged(a.repo,a.number,'lead-decides').some(e=>e.key===a.detail))continue;
   ask(a.repo,a.number,'lead-decides',a.detail,
    `@operators and the maintainers of ${a.repo}: agents are free, and ${a.kind==='pr'?'this pull request':'this issue'} waits on a decision only the lead takes: ${a.detail}. `+
    'Lead: give the next step (item_give, draft_round, item_plan), or say here why it waits. Otherwise a person decides.');
  }
  for(const k of firstSeen.keys())if(!seen.has(k))firstSeen.delete(k);
 }

 /** Asks about each hold older than holdMs that nobody was asked about since (or since the last keep). */
 function holds(){
  const now=store.now();
  for(const h of db.find<{repo:string,number:number,by:string,by_kind:string,why:string,at:number}>('pr_hold',{},{cols:['repo','number','by','by_kind','why','at']})){
   if(now-h.at<holdMs)continue;
   const repo=db.get<{full_name:string}>('projects',{full_name:ci(h.repo)},{cols:['full_name']})?.full_name??h.repo;
   const last=nudged(repo,h.number,'hold').find(e=>e.key===String(h.at));
   if(last){
    const a=answerOf(itemRoom(repo,h.number),last.question);
    // Not answered yet: it is on the lists. Kept: asked again a while after.
    if(!a||now-a.ts<holdMs)continue;
   }
   const draft=!!liveDraft(db,repo,h.number);
   const days=Math.floor((now-h.at)/86_400_000),age=days>=1?`${days} day${days===1?'':'s'}`:`${Math.floor((now-h.at)/3600_000)} hours`;
   ask(repo,h.number,'hold',String(h.at),
    `@operators and the maintainers of ${repo}: ${draft?'this draft':'the merge of this pull request'} has been held by ${h.by} (${h.by_kind}) for ${age}: ${h.why}\n\n`+
    `Is it still waiting for that? ${RELEASE} if it is settled; ${KEEP} and it is asked about again in ${Math.round(holdMs/3600_000)} hours.`+
    `${h.by_kind==='lead'?' Lead: release it yourself (pr_release or draft_release) once it is settled, or say what it still waits for.':''}`,
    [{label:RELEASE,detail:'What it waited for is settled: the hold goes.'},{label:KEEP,detail:`It still waits: asked about again in ${Math.round(holdMs/3600_000)} hours.`}]);
  }
 }

 // An answer to a question about a hold: release, when the one answering may.
 const off=store.listen(e=>{
  // undecided: the room took it as a reply of someone who does not decide this (rooms.ts).
  if(e.type!=='room.message'||typeof e.data?.reply_to!=='number'||e.data.undecided)return;
  const choice=String(e.data.choice??e.data.text??'').trim().toLowerCase();
  if(!choice.startsWith(RELEASE.toLowerCase()))return;
  const q=db.get<{about:string|null,kind:string}>('message',{seq:e.data.reply_to,room:e.subject},{cols:['about','kind']});
  if(!q||q.about!=='hold'||q.kind!=='question')return;
  const n=db.find<{data:string}>('event',{type:'hub.nudged'},{order:[['seq','desc']],cols:['data']}).map(x=>JSON.parse(x.data)).find(x=>x.question===e.data.reply_to&&x.about==='hold');
  if(!n)return;
  const h=db.get<{at:number,by_kind:string}>('pr_hold',{repo:ci(n.repo),number:n.number},{cols:['at','by_kind']});
  if(!h||String(h.at)!==n.key)return;
  const from=e.data.from??{};
  let who:Who|null=null,onlyLead=false;
  if(isLeadKind(from.kind)&&from.scope==='operator')who={by:String(from.name??'operator'),by_kind:'operator'};
  else if(isLeadKind(from.kind)&&from.scope==='lead'){who={by:String(from.name??'lead'),by_kind:'lead'};onlyLead=true}
  else if(from.kind==='person'&&typeof from.login==='string'){
   const p:Person={kind:'person',login:from.login,account:typeof from.account==='number'?from.account:null};
   if(o.access?.maintains(p,n.repo))who={by:from.login,by_kind:o.access.isMaintainer(p,n.repo)?'maintainer':'operator'};
  }
  if(!who||(onlyLead&&h.by_kind!=='lead'))return;
  const by=who;
  // After this write: a release is a write of its own.
  queueMicrotask(()=>{
   try{o.release(n.repo,n.number,by,{onlyLead,draft:!!liveDraft(db,n.repo,n.number)})}
   catch(err){log({level:'warn',job:'nudges',repo:n.repo,number:n.number,error:String((err as Error)?.message??err).slice(0,200)})}
  });
 });
 const timer=setInterval(()=>{try{holds()}catch(err){log({level:'error',job:'nudges',error:String((err as Error)?.message??err).slice(0,200)})}},o.everyMs??15*60_000);
 (timer as {unref?:()=>void}).unref?.();
 return {backlog,holds,stop(){clearInterval(timer);off()}};
}
export type Nudges=ReturnType<typeof nudges>;
// Questions that wait on nobody's work: a question about a hold leaves its item's work going.
export const nonBlocking=new Set(['hold']);
