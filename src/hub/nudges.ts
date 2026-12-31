import {isLeadKind} from '../shared/bus';
import {latestRevision,liveDraft} from './drafts';
import {correctScope,draftWaive,fixingPulls,scopeCorrectable,waivable,type FixingPull} from './fixed-elsewhere';
import {knownClosed} from './item-events';
import {plainQuestion,type PlainChoice} from './plain';
import {ci,ge} from './rdb';
import {holdByAgents} from './prs';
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
//   (backlog.ts, pipeline.ts read questions with `about: hold` as nobody's to wait on). While the hub knows the item
//   closed there is nothing to decide: it is not asked about, and one asked already is on nobody's list (board.ts).
//   The hold stands, and so do its times: reopened, it is asked about as if the item had been open.
//
// - A pull request ready to merge (backlog `ready-to-merge`: checks pass, reviews approve, nothing holds it) that has
//   stood so for `mergeWaitMs` while agents are free: the lead merges it or says what it waits for.
// - An issue whose approved draft waits only on another pull request recorded as fixing it (`fixed-elsewhere`) is
//   asked about the same way, to people (only they may change that record): publish the new fix anyway (draft_waive,
//   where the issue was reopened after that pull request merged), record that pull request as partial work
//   (task_scope_correct to part, where it is a legacy one), or leave it. An answer by an operator or a maintainer of
//   the project does it, as theirs; the hub says in the room when it may not.
//
// - A draft refused more rounds before the hub asked what becomes of it is asked about one at a time (`undecided`,
//   drafts.ts askUndecided): at most one question per project per pass.
//
// Every question says, in plain words (plain.ts), what happened, what is needed and what each answer does.
// Each question is a private `hub.nudged {repo, number, about, key, question, pull?}`.

export type NudgeAbout='lead-decides'|'hold'|'fixed-elsewhere'|'ready-to-merge';
export const RELEASE='Release it',KEEP='Keep it held',PUBLISH='Publish the new fix',PART='It did only part of it',LEAVE='Leave it';
type Who={by:string,by_kind:'lead'|'advisor'|'operator'|'maintainer'};
type Account={repo:string,number:number,kind:string,title?:string,reason:string,detail:string};
type Person={kind:'person',login:string,account:number|null};
const n=(x:number,one:string)=>`${x} ${one}${x===1?'':'s'}`;
const pullNo=(url:string)=>`#${/\/pull\/(\d+)$/.exec(url)?.[1]??url}`;

export function nudges(store:Store,o:{
 leadFirst?:()=>number,
 access?:{maintains(who:Person,repo:string):boolean,isMaintainer(who:Person,repo:string):boolean}|null,
 release:(repo:string,number:number,who:Who,o:{onlyLead?:boolean,draft?:boolean})=>unknown,
 holdMs?:number,waitMs?:number,everyMs?:number,
 // How long a pull request ready to merge waits, while agents are free, before the hub asks about it.
 mergeWaitMs?:number,
 // Asks what becomes of the next drafts refused more rounds and not asked about yet (drafts.ts).
 undecided?:()=>void,
 log?:(line:Record<string,unknown>)=>void,
}){
 const {db}=store;
 const holdMs=o.holdMs??24*3600_000,waitMs=o.waitMs??30*60_000,mergeWaitMs=o.mergeWaitMs??3*3600_000;
 const log=o.log??(()=>{});
 const nudged=(repo:string,number:number,about:NudgeAbout)=>db.find<{ts:number,data:string}>('event',{type:'hub.nudged',subject:`${repo.toLowerCase()}#${number}`},
  {order:[['seq','desc']],cols:['ts','data']}).map(e=>({ts:e.ts,...JSON.parse(e.data) as {about:NudgeAbout,key:string,question:number,pull?:{task:number,pull_url:string}}})).filter(e=>e.about===about);
 // The answer under a question, or null: what a reader said in reply (the lead's own word under it counts here: it was asked first).
 const answerOf=(room:string,q:number)=>db.get<{seq:number,ts:number}>('message',{room,reply_to:q},{order:'seq',cols:['seq','ts']});
 // x.people: straight to people (what only they may change), not the lead first.
 function ask(repo:string,number:number,about:NudgeAbout,key:string,text:string,options?:PlainChoice[],x:{people?:boolean,pull?:{task:number,pull_url:string}}={}){
  const room=itemRoom(repo,number);
  store.write(emit=>{
   createRoom(emit,store,room,false);
   const q=emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'question',mentions:['operators','maintainers'],about,
    ...options?{options}:{},...x.people?{}:leadFirst(o.leadFirst?.()??0,store.now()),text},false);
   emit('hub.nudged',`${repo.toLowerCase()}#${number}`,{repo,number,about,key,question:q.seq,...x.pull?{pull:x.pull}:{}},false);
  });
 }
 const to=(repo:string)=>`@operators and the maintainers of ${repo}:`;

 // What can be done about an issue whose draft waits only on another pull request recorded as fixing it: one such
 // pull request of Kinetic's, and the answers the hub can carry out for it now (checked again when answered).
 function fixedElsewhere(repo:string,number:number):{pull:FixingPull,options:PlainChoice[]}|null{
  const d=liveDraft(db,repo,number),last=d?latestRevision(db,d.id):null;
  if(!d||!last)return null;
  const pulls=fixingPulls(db,repo,number,[Number(last.task),...d.pull_task===null?[]:[d.pull_task]]);
  if(pulls.length!==1)return null;
  const p=pulls[0]!,no=pullNo(p.pull_url),options:PlainChoice[]=[];
  const can=(f:()=>unknown)=>{try{f();return true}catch{return false}};
  if(can(()=>waivable(db,{task:p.task,pull_url:p.pull_url})))
   options.push({label:PUBLISH,detail:`${no} stays on record as a fix, and the approved draft goes out as a new pull request for this issue.`});
  if(can(()=>scopeCorrectable(db,{task:p.task,pull_url:p.pull_url,scope:'part'})))
   options.push({label:PART,detail:`${no} is recorded as partial work, not the fix, and the approved draft goes out as the fix.`});
  if(!options.length)return null;
  options.push({label:LEAVE,detail:'nothing changes: the draft stays unpublished.'});
  return {pull:p,options};
 }

 // When each item was first seen waiting on the lead, for this process (a restart waits once more).
 // withheld: its question was due but not asked, as the item changed while the backlog was read: when that read began.
 const firstSeen=new Map<string,{key:string,at:number,withheld?:number}>();
 // A task opened since then and cancelled may be named in the reason it waits for now: that is no new reason, and its
 // time goes on.
 const passed=(a:Account,withheld:number|undefined)=>{
  if(withheld===undefined)return false;
  const since=db.find<{state:string}>('task',{repo:ci(a.repo),number:a.number,parent:null,created_at:ge(withheld)},{cols:['state']});
  return since.length>0&&since.every(t=>t.state==='cancelled');
 };
 /** From a backlog pass while agents are free: ask about what only the lead may take further and has left. The
  * backlog takes time to read (read: when that began, its computed_at): still says whether an item waits as it was
  * read, asked just before its question. One withheld keeps its time, so that it is asked about on the next pass
  * that still finds it. */
 function backlog<A extends Account>(free:number,accounted:A[],read:{at:number,still:(a:A)=>boolean}={at:store.now(),still:()=>true}){
  const now=store.now(),seen=new Set<string>();
  for(const a of accounted){
   if(a.reason!=='lead-decides'&&a.reason!=='fixed-elsewhere'&&a.reason!=='ready-to-merge')continue;
   const about=a.reason as NudgeAbout;
   const k=`${a.repo.toLowerCase()}#${a.number}`;seen.add(k);
   const f=firstSeen.get(k);
   if(!f||(f.key!==a.detail&&!passed(a,f.withheld))){firstSeen.set(k,{key:a.detail,at:now});continue}
   f.key=a.detail;f.withheld=undefined;
   if(free<=0||now-f.at<(about==='ready-to-merge'?mergeWaitMs:waitMs))continue;
   if(nudged(a.repo,a.number,about).some(e=>e.key===a.detail))continue;
   if(!read.still(a)){f.withheld=read.at;continue}
   const what=a.kind==='pr'?'this pull request':'this issue';
   if(about==='lead-decides'){
    ask(a.repo,a.number,about,a.detail,plainQuestion({to:to(a.repo),
     happened:`agents are free, and ${what} waits on a decision only the lead takes: ${a.detail}.`,
     need:'the lead says what comes next. If the lead has not answered within half an hour, you decide: give it to agents from the board (Give work), close it, or say here why it waits.',
     lead:'give the next step (item_give, draft_round, item_plan), or say here why it waits.'}));
    continue;
   }
   if(about==='ready-to-merge'){
    const pull=a.kind==='pr'?`#${a.number}`:/#(\d+)/.exec(a.detail)?.[0]??'its pull request';
    const hours=Math.max(1,Math.round((now-f.at)/3600_000));
    ask(a.repo,a.number,about,a.detail,plainQuestion({to:to(a.repo),
     happened:`${pull} is ready to merge: its checks pass, its reviews approve it and nothing holds it. It has waited ${n(hours,'hour')} like that while agents are free, and until it merges, the work after it waits too.`,
     need:'the lead merges it, or says here what it still waits for. If the lead has not answered within half an hour, you decide: merge it on GitHub, or hold it saying why.',
     lead:`merge ${pull}, or hold it (pr_hold) with what it waits for.`}));
    continue;
   }
   const fe=fixedElsewhere(a.repo,a.number);
   if(!fe)continue;
   const no=pullNo(fe.pull.pull_url);
   ask(a.repo,a.number,about,a.detail,plainQuestion({to:to(a.repo),
    happened:`agents made a fix for this issue and reviewers approved it, but the hub does not publish it: ${no} (${fe.pull.state}) is recorded as fixing this issue, `+
     'and the hub never opens a second pull request for an issue that already has its fix. Yet the issue is still open.',
    need:`say which is true about ${no}.`,options:fe.options}),fe.options,{people:true,pull:{task:fe.pull.task,pull_url:fe.pull.pull_url}});
  }
  for(const k of firstSeen.keys())if(!seen.has(k))firstSeen.delete(k);
 }

 /** Asks about each hold older than holdMs that nobody was asked about since (or since the last keep), none on an item known closed. */
 function holds(){
  const now=store.now();
  for(const h of db.find<{repo:string,number:number,by:string,by_kind:string,why:string,at:number}>('pr_hold',{},{cols:['repo','number','by','by_kind','why','at']})){
   if(now-h.at<holdMs||knownClosed(db,h.repo,h.number))continue;
   const repo=db.get<{full_name:string}>('projects',{full_name:ci(h.repo)},{cols:['full_name']})?.full_name??h.repo;
   const last=nudged(repo,h.number,'hold').find(e=>e.key===String(h.at));
   if(last){
    const a=answerOf(itemRoom(repo,h.number),last.question);
    // Not answered yet: it is on the lists. Kept: asked again a while after.
    if(!a||now-a.ts<holdMs)continue;
   }
   // draft: on an issue, for the draft it has or gets.
   const live=!!liveDraft(db,repo,h.number),draft=live||db.exists('item',{repo:ci(repo),number:h.number,kind:'issue'});
   const days=Math.floor((now-h.at)/86_400_000),age=days>=1?n(days,'day'):n(Math.floor((now-h.at)/3600_000),'hour');
   const options=[{label:RELEASE,detail:draft?'what it waited for is settled: the change goes on.':'what it waited for is settled: it may be merged.'},
    {label:KEEP,detail:`it still waits: asked about again in ${Math.round(holdMs/3600_000)} hours.`}];
   ask(repo,h.number,'hold',String(h.at),plainQuestion({to:to(repo),
    happened:`${h.by} (${h.by_kind==='lead'?'the lead':h.by_kind==='advisor'?'the advisor':h.by_kind}) stopped ${live?'this draft from going on':draft?'a change for this issue from going out':'this pull request from being merged'} ${age} ago, until this is settled: ${h.why}`,
    need:`say whether it still waits for that. ${draft?'':'Agents keep working on it meanwhile; only the merge waits.'}`.trim(),options,
    ...holdByAgents(h.by_kind)?{lead:'release it yourself (pr_release or draft_release) once it is settled, or say what it still waits for.'}:{}}),options);
  }
 }

 // An answer to a question about another pull request recorded as fixing an issue: done as the person's, when they
 // are an operator or maintain the project (the checks run again now); said in the room when it is not done.
 function fixAnswer(e:{subject:string,data:Record<string,any>},what:'publish'|'part'){
  const q=db.get<{about:string|null,kind:string}>('message',{seq:e.data.reply_to,room:e.subject},{cols:['about','kind']});
  if(!q||q.about!=='fixed-elsewhere'||q.kind!=='question')return;
  const nd=db.find<{data:string}>('event',{type:'hub.nudged'},{order:[['seq','desc']],cols:['data']}).map(x=>JSON.parse(x.data)).find(x=>x.question===e.data.reply_to&&x.about==='fixed-elsewhere');
  if(!nd?.pull)return;
  const from=e.data.from??{};
  const p:Person|null=from.kind==='person'&&typeof from.login==='string'?{kind:'person',login:from.login,account:typeof from.account==='number'?from.account:null}:null;
  const room=e.subject,no=pullNo(nd.pull.pull_url);
  const note=(text:string)=>store.write(emit=>emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],text},false));
  queueMicrotask(()=>{
   if(!p||!o.access?.maintains(p,nd.repo)){note(`Only an operator or a maintainer of ${nd.repo} changes what is recorded about ${no}: nothing was done. One of them answers the question above.`);return}
   const by={login:p.login,via:'nudge',question:e.data.reply_to};
   const why=`${p.login} answered "${what==='part'?PART:PUBLISH}" to the hub's question (message ${e.data.reply_to}).`;
   try{
    if(what==='part')correctScope(store,{task:nd.pull.task,pull_url:nd.pull.pull_url,scope:'part',why,by});
    else draftWaive(store,{task:nd.pull.task,pull_url:nd.pull.pull_url,why,by});
   }catch(err){note(`${p.login} answered ${what==='part'?PART:PUBLISH}, and the hub could not do it: ${String((err as Error)?.message??err).slice(0,300)}`)}
  });
 }
 // An answer to a question about a hold: release, when the one answering may.
 const off=store.listen(e=>{
  // undecided: the room took it as a reply of someone who does not decide this (rooms.ts).
  if(e.type!=='room.message'||typeof e.data?.reply_to!=='number'||e.data.undecided)return;
  const choice=String(e.data.choice??e.data.text??'').trim().toLowerCase();
  if(choice.startsWith(PUBLISH.toLowerCase())||choice.startsWith(PART.toLowerCase())){fixAnswer(e,choice.startsWith(PART.toLowerCase())?'part':'publish');return}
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
  if(!who||(onlyLead&&!holdByAgents(h.by_kind)))return;
  const by=who;
  // After this write: a release is a write of its own.
  queueMicrotask(()=>{
   try{o.release(n.repo,n.number,by,{onlyLead,draft:!!liveDraft(db,n.repo,n.number)||db.exists('item',{repo:ci(n.repo),number:n.number,kind:'issue'})})}
   catch(err){log({level:'warn',job:'nudges',repo:n.repo,number:n.number,error:String((err as Error)?.message??err).slice(0,200)})}
  });
 });
 const undecided=()=>o.undecided?.();
 const timer=setInterval(()=>{for(const pass of [holds,undecided])try{pass()}catch(err){log({level:'error',job:'nudges',error:String((err as Error)?.message??err).slice(0,200)})}},o.everyMs??15*60_000);
 (timer as {unref?:()=>void}).unref?.();
 return {backlog,holds,undecided,stop(){clearInterval(timer);off()}};
}
export type Nudges=ReturnType<typeof nudges>;
// Questions that wait on nobody's work: a question about a hold leaves its item's work going.
export const nonBlocking=new Set(['hold']);
