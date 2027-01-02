import {observePR} from './outcomes';
import {isRepo,LEAD_WIRE} from '../shared/bus';
import {itemRoom} from './room-names';
import {noteText,type Observed} from './item-text';
import type {Coordinator,Task} from './coordinator';
import type {GitHubApp} from './github-app';
import type {Emit,Store} from './store';
import {watchesCi} from './registry';
import {skipOver} from './turns';
import {closeResults,mergeResults,mergeTold} from './fixed-elsewhere';
import {ci,notNull,type Rdb} from './rdb';
import {currentName,githubUrl,isNamed,pullIn} from './project-identity';

// Every issue and pull request of a project, labelled or not, as the lead
// sees it (HUB.md, The lead). The App's webhooks become private events on the
// `items` topic, and what happens to the pull requests Kinetic opened becomes
// private events on the `results` topic, with the outcome kept on the task.
// The hub only records: what to do about an item is the lead's decision.
//
// item.opened | item.updated | item.closed | item.commented | item.reviewed | item.checks
//   subject OWNER/REPO#NUMBER, data {repo, number, kind, title, author, labels, state, merged?, draft?, url, action, by, ...}
// item.branch_checks
//   subject OWNER/REPO@BRANCH, data {repo, branch, sha, check, runs, checks, failing}: the default branch's checks, only
//   in a project whose operators watch them (projects.watch_ci; pull-rounds.ts asks people about a red one)
// result.merged | result.closed | result.reviewed | result.checks
//   subject the task id, data {task, repo, number, url, role, item, ...}

// The webhook events the App must subscribe to: tasks need issues and pull_request, the lead all of them.
export const ITEM_EVENTS=['issues','issue_comment','pull_request','pull_request_review','check_suite','status'];
export const excerptMax=1000;
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;
const posInt=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>0;
const login=(u:unknown)=>typeof record(u)?.login==='string'?String(record(u)!.login):null;
// A long text as an event carries it: its start, and whether there is more (item_get has it whole).
export function excerpt(text:unknown,max=excerptMax){
 const s=typeof text==='string'?text.replace(/\r\n/g,'\n'):'';
 return s.length>max?{excerpt:s.slice(0,max),truncated:true,length:s.length}:{excerpt:s,truncated:false,length:s.length};
}
// An issue's or a pull request's title and text as GitHub gives them, in a webhook or an answer; null when it does not.
export const observed=(i:Record<string,any>):Observed|null=>typeof i.title==='string'&&(typeof i.body==='string'||i.body===null)
 ?{title:i.title,body:i.body,at:typeof i.updated_at==='string'?Date.parse(i.updated_at):null}:null;
// Conclusions that fail a check, and those that pass it.
export const failing=new Set(['failure','timed_out','cancelled','action_required','error','startup_failure','stale']);
export type Checks={sha:string,runs:Record<string,string>};
export function checksState(c:Checks|null){
 if(!c||!Object.keys(c.runs).length)return null;
 const failed=Object.entries(c.runs).filter(([,v])=>failing.has(v)).map(([k])=>k).sort();
 return {state:failed.length?'failure':'success' as 'failure'|'success',failing:failed,total:Object.keys(c.runs).length};
}
// What became of the pull request Kinetic opened for a task, from GitHub's webhooks; null without one.
export function outcome(r:{pull_url?:unknown,merged_at?:unknown,closed_at?:unknown,review_state?:unknown,checks?:unknown}){
 if(!r.pull_url)return null;
 let c:Checks|null=null;
 try{c=typeof r.checks==='string'?JSON.parse(r.checks):null}catch{c=null}
 const st=checksState(c);
 return {state:r.merged_at?'merged':r.closed_at?'closed':'open',merged_at:(r.merged_at as number|null)??null,closed_at:(r.closed_at as number|null)??null,
  review:(r.review_state as string|null)??null,checks:st?.state??null,failing:st?.failing??[]};
}
// What became of task t's pull request s, on the task and told as result.merged or result.closed: the one writer of it, for the webhook
// (closed), the recovery of a lost publication (publish.ts, outcomeFound) and the repair of an older hub's record (outcome-repair.ts).
// at: when, as the hub knows it. more: what its event says besides; null: no event, as it is told already or proves nothing.
export function recordOutcome(db:Rdb,emit:Emit,t:Pick<Task,'id'|'role'|'number'|'kind'>,s:{repo:string,number:number,url:string},state:'merged'|'closed',at:number,more:Record<string,unknown>|null){
 db.update('task',{id:t.id},r=>state==='merged'?{merged_at:r.merged_at??at,closed_at:null}:{closed_at:at});
 if(more)emit(`result.${state}`,String(t.id),{...resultBase(t,s),...more});
}
const resultBase=(t:Pick<Task,'id'|'role'|'number'|'kind'>,s:{repo:string,number:number,url:string})=>({task:String(t.id),repo:s.repo,number:s.number,url:s.url,role:t.role,item:t.number,item_kind:t.kind});
export type ItemSummary={repo:string,number:number,kind:'pr'|'issue',title:string,author:string|null,labels:string[],state:'open'|'closed',merged?:boolean,draft?:boolean,url:string};
// GitHub's own limit for an item: rules look for a pull request's labels here (current), so none may be cut.
const labelsMax=100;
const labelsOf=(i:Record<string,any>)=>Array.isArray(i.labels)?i.labels.map((l:any)=>typeof l==='string'?l:l?.name).filter((n:unknown):n is string=>typeof n==='string').slice(0,labelsMax):[];
const htmlUrl=(db:Rdb,repo:string,kind:'pr'|'issue',number:number,given:unknown)=>typeof given==='string'&&given.startsWith('https://github.com/')?given:githubUrl(db,repo,`/${kind==='pr'?'pull':'issues'}/${number}`);

// A pull request as the hub knows it now, for what a webhook or a read of it (pr, already recorded), or a task
// done on it, may open: its title, labels, draft, state and head from the row, its base from the latest
// observation. What pr itself says of them no longer counts. null when the state or base cannot be established:
// the observation conflicts (two of the same second disagree, or one without updated_at came once the pull
// request had a time), is missing, or does not match the row, or a later comment said another state.
// A pull request never timed takes pr's base; so does one without an observation when pr is not a payload that may
// be older than its time but what a task was opened with (opened): no later webhook said another base.
export function currentPull(db:Rdb,repo:string,pr:Record<string,any>,opened=false):Record<string,any>|null{
 const row=db.get<{title:string,labels:string,state:string,merged:number,draft:number,head:string|null,head_at:number|null,meta_at:number|null,meta_state:string|null,pr_observation:string|null}>('item',{repo:ci(repo),number:pr.number});
 if(!row)return pr;
 const obs=row.pr_observation?JSON.parse(row.pr_observation) as {at:number|null,state:string|null,base:string|null,conflict?:boolean}:null;
 if(row.meta_state!==null&&row.meta_state!==row.state)return null;
 const timed=(obs?.at??row.head_at??row.meta_at)!==null&&!(opened&&!obs);
 if(timed&&(!obs||obs.conflict||obs.state!==row.state||!obs.base))return null;
 const base=timed?{...pr.base,ref:obs!.base}:pr.base;
 return {...pr,title:row.title,labels:(JSON.parse(row.labels) as string[]).map(name=>({name})),draft:row.draft===1,state:row.state,merged:row.merged===1,
  head:{...pr.head,sha:row.head??pr.head?.sha},base};
}

// Whether the hub knows an item is closed, by its row. Not known: no row, or a pull request a later comment showed
// open (meta_state), whose reopening the hub may have missed.
export const closedRow=(row:{state:string,meta_state:string|null})=>row.state==='closed'&&(row.meta_state===null||row.meta_state==='closed');
export const knownClosed=(db:Rdb,repo:string,number:number)=>{
 const row=db.get<{state:string,meta_state:string|null}>('item',{repo:ci(repo),number},{cols:['state','meta_state']});
 return !!row&&closedRow(row);
};

// A date as GitHub writes one, in ms, or null. Date.parse takes 31 February for a day in March: it has to read back the same.
function dateOf(v:unknown):number|null{
 const at=typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v)?Date.parse(v):NaN;
 return Number.isFinite(at)&&new Date(at).toISOString().slice(0,19)===(v as string).slice(0,19)?at:null;
}
export type PullState='open'|'merged'|'closed'|null;
// What the hub was told of a pull request (webhooks, its own reads); null: nothing. Merged is for good. last: open or closed, as said
// last, at GitHub's time of it (at). state: that, when it tells what became of it: null when two observations of one second disagree
// (conflict: two webhooks, or one and a comment), or only a comment told the closing, not whether it was merged. unmergedAt: when an
// observation had it closed without merging.
type Told={state:PullState,last:string,at:number|null,unmergedAt:number|null,conflict:boolean};
export function toldState(db:Rdb,repo:string,number:number):Told|null{
 const row=db.get<{state:string,merged:number,head_at:number|null,meta_at:number|null,meta_state:string|null,pr_observation:string|null}>('item',{repo:ci(repo),number,kind:'pr'},
  {cols:['state','merged','head_at','meta_at','meta_state','pr_observation']});
 if(row?.merged===1||mergeTold(db,repo,number).length)return {state:'merged',last:'closed',at:null,unmergedAt:null,conflict:false};
 if(!row)return null;
 const obs=row.pr_observation?JSON.parse(row.pr_observation) as {at:number|null,state:string|null,merged:boolean|null,conflict?:boolean}:null;
 const last=row.meta_state??row.state,unmergedAt=obs&&!obs.conflict&&obs.state==='closed'&&obs.merged===false?obs.at:null;
 const conflict=!!obs&&(obs.conflict===true||obs.state!==null&&row.meta_state!==null&&obs.state!==row.meta_state&&obs.at===row.meta_at);
 return {state:conflict?null:last==='open'?'open':unmergedAt!==null?'closed':null,last,at:Math.max(obs?.at??0,row.head_at??0,row.meta_at??0)||null,unmergedAt,conflict};
}
// What became of pull request p of repo, as GitHub's list gives it, beside what the hub was told of that very one (#283, #284): the one
// answer for every recovery of a lost publication, of an open draft and of a closed one. A merge the hub was told of holds whatever
// the list says, which may lag. Else the entry has to say it plainly: closed at a date there is, or not merged with merged_at null (not
// absent, nor another value). Where the two disagree, the one GitHub's updated_at says is later holds; where what the hub was told
// disagrees with itself, which came last says nothing, and only an entry later than it holds. null: not known, also when it
// does not say, or when the entry's URL is not that of its own number in repo. dated: the entry itself proves the merge.
// made: p is GitHub's answer to the request that opened it, so what the hub was told of it came later.
export function pullState(db:Rdb,repo:string,p:Record<string,any>,made=false):{state:PullState,dated:boolean}{
 const at=pullIn(db,repo,p.html_url),none={state:null,dated:false};
 if(!at||at.repo.toLowerCase()!==repo.toLowerCase()||!made&&p.number!==at.number)return made?{state:'open',dated:false}:none;
 const told=toldState(db,repo,at.number);
 if(made)return {state:told?told.state:'open',dated:false};
 const dated=p.state==='closed'&&p.merged!==false&&dateOf(p.merged_at)!==null;
 if(told?.state==='merged')return {state:'merged',dated};
 const says:PullState=dated?'merged':p.merged_at===null&&p.merged!==true&&(p.state==='open'||p.state==='closed')?p.state:null;
 if(says===null||!told)return {state:says,dated};
 const listed=dateOf(p.updated_at),order=listed===null||told.at===null?0:Math.sign(listed-told.at);
 if(told.conflict)return order>0?{state:says,dated}:none;
 // Nothing comes after a merge but comments and the like: not a closing without one, nor being open.
 if(says==='merged')return (told.unmergedAt===null||listed!==null&&listed>told.unmergedAt)&&!(told.last==='open'&&order<0)?{state:says,dated}:none;
 if(order>0||says===told.last&&(says==='open'||told.unmergedAt!==null||order===0))return {state:says,dated};
 return order<0?{state:told.state,dated}:none;
}

export function itemEvents(store:Store,coord:Coordinator,app:GitHubApp|null,log:(line:Record<string,unknown>)=>void=()=>{}){
 const {db}=store;
 type Row={pr_observation:string|null,repo:string,number:number,kind:'pr'|'issue',title:string,author:string|null,labels:string,state:string,merged:number,draft:number,url:string,head:string|null,head_at:number|null,meta_at:number|null,meta_state:string|null,checks:string|null};
 const known=(repo:string,number:number)=>db.get<Row>('item',{repo:ci(repo),number});
 const fromRow=(r:Row):ItemSummary=>({repo:r.repo,number:r.number,kind:r.kind,title:r.title,author:r.author,labels:JSON.parse(r.labels),state:r.state==='closed'?'closed':'open',
  ...r.kind==='pr'?{merged:r.merged===1,draft:r.draft===1}:{},url:r.url});

 // What a webhook says about an item, kept so later events (checks) can name it.
 function summary(repo:string,kind:'pr'|'issue',i:Record<string,any>):ItemSummary{
  const before=known(repo,i.number);
  // An issue_comment on a pull request carries the issue side of it: no merge, no draft.
  const merged=kind==='pr'?(typeof i.merged==='boolean'?i.merged:i.merged_at?true:before?before.merged===1:false):undefined;
  const draft=kind==='pr'?(typeof i.draft==='boolean'?i.draft:before?before.draft===1:false):undefined;
  return {repo,number:i.number,kind,title:String(i.title??'').slice(0,300),author:login(i.user),labels:labelsOf(i),state:i.state==='closed'?'closed':'open',
   ...kind==='pr'?{merged,draft}:{},url:htmlUrl(db,repo,kind,i.number,kind==='pr'&&i.pull_request?.html_url?i.pull_request.html_url:i.html_url)};
 }
 // A pull request's head only moves forward: a head is taken when GitHub's updated_at for it (at) is no
 // older than the one the known head came with. A webhook delivered late, or a read of GitHub that
 // raced a push, never puts back an older head. Equal times keep the order things arrived in, unless
 // strict (a read of the API) or when a metadata snapshot would undo a push of the same second.
 // Its title, labels and draft move forward the same way, against the latest time the hub has of it
 // (stamp): an older webhook or an equal or older read leaves them, and so does one without updated_at
 // once the pull request has a time. at alone (no pr: a comment's) times the metadata, not the head.
 // meta_state is the state said with them: a comment never changes the state kept, but one that says
 // closed keeps an older webhook from opening the pull request again, and rules from trusting it (current).
 // Returns the head kept, and the item as the hub now has it (what its event carries). action: the webhook that said it.
 function keep(s:ItemSummary,head?:string|null,at?:number|null,strict=false,pr?:Record<string,any>,action?:string):{head:string|null,s:ItemSummary}{
  const before=known(s.repo,s.number);
  const t=typeof at==='number'&&Number.isFinite(at)?at:null;
  // A metadata webhook may carry a pre-push snapshot. Only a strictly newer snapshot can
  // reveal a missed push. Apply this to the head alone: same-second labels, edits and base
  // changes still count, and a real synchronize (even a force-push back) still wins a tie.
  const snapshot=action&&action!=='synchronize';
  if(snapshot&&before?.head&&(t===null||t<=(before.head_at??0)))head=null;
  const ht=pr&&head?t:null;
  const older=!!head&&!!before?.head&&before.head!==head&&ht!==null&&before.head_at!==null&&(strict?ht<=before.head_at:ht<before.head_at);
  const next=older?before!.head:head??before?.head??null;
  const nextAt=older?before!.head_at:head&&head!==before?.head?ht:Math.max(ht??0,before?.head_at??0)||null;
  const checks=next&&before?.head&&before.head!==next?null:before?.checks??null;   // a new head starts its checks afresh
  const observation=pr?observePR(before?.pr_observation??null,pr,t,before?.head_at??null):before?.pr_observation??null;
  const previousAt=before?.pr_observation?JSON.parse(before.pr_observation).at:null;
  const seenAt=Math.max(previousAt??0,before?.head_at??0);
  const late=!!before&&s.kind==='pr'&&(!pr||t!==null&&(strict?t<=seenAt:t<seenAt));
  const stamp=before&&s.kind==='pr'?Math.max(previousAt??0,before.head_at??0,before.meta_at??0)||null:null;
  const stale=stamp!==null&&(t===null||(strict?t<=stamp:t<stamp));
  const meta=stale?{title:before!.title,labels:JSON.parse(before!.labels) as string[],draft:before!.draft===1}:{title:s.title,labels:s.labels,draft:s.draft};
  const shut=stale&&t!==null&&before!.state==='closed'&&before!.meta_state==='closed'&&s.state==='open';
  const state=late||shut?before!.state:s.state,merged=late||shut?before!.merged===1:s.merged===true;
  db.upsert('item',{repo:before?.repo??s.repo,number:s.number,kind:s.kind,title:meta.title,author:s.author,labels:JSON.stringify(meta.labels),pr_observation:observation,state,merged:merged?1:0,draft:meta.draft?1:0,
   url:s.url,head:next,head_at:nextAt,checks,meta_at:s.kind==='pr'&&!stale?Math.max(t??0,stamp??0)||null:before?.meta_at??null,meta_state:s.kind==='pr'&&!stale?s.state:before?.meta_state??null,updated_at:store.now()});
  if(s.kind==='pr'&&next&&!before?.head)pinSkips(s.repo,s.number,next,nextAt,action==='synchronize');
  if(s.kind==='pr'&&head&&!older)endSkips(s.repo,s.number,head,ht,head!==before?.head);
  return {head:next,s:stale?{...s,...meta,state:state==='closed'?'closed':'open',merged}:s};
 }
 // The lead's skip of a pull request (turns.ts) made while the hub knew no head of it (its opened missed): the first head
 // the hub learns says which head was skipped. A push GitHub timed after the skip (or did not time) was not skipped: the
 // skip ends there, as endSkips ends one. A label, an edit, a read or a late push timed before the skip shows the head
 // that was there: the skip stands at it. Where no head was known, nothing tells a head pushed after the skip from one
 // first seen then without a push.
 function pinSkips(repo:string,number:number,head:string,at:number|null,push:boolean){
  for(const r of db.find<{repo:string,number:number,role:string,decided_at:number}>('backlog_turn',{repo:repo.toLowerCase(),number,decision:'skip',decided_at:notNull,head:null},{cols:['repo','number','role','decided_at']}))
   db.update('backlog_turn',{repo:r.repo,number:r.number,role:r.role},{head:push&&(at===null||at>r.decided_at)?skipOver:head,head_at:at});
 }
 // A new head ends a skip made at another head (turns.ts, headThen), and the end is kept in its head: a push back to the
 // skipped head does not hide the entry again. Its waiting time is left to turns.waiting, which starts it when the entry is
 // listed again: until then (a draft, a pass that began before the push) the row is still a decision, and is kept with
 // what was decided. An older head delivered late never gets here (keep leaves the newer one). A skip an older hub saved
 // (no head) was made before the known head moved now: it ends too.
 // A skip may be of a head only a read of GitHub showed, ahead of the webhooks (head_at: GitHub's time of that read). What
 // GitHub timed before it (at) came before the skipped head: that skip stands, though the head known moves. And the head
 // known said again (moved: false) ends it only when timed later: a push back to it whose own webhooks were missed.
 function endSkips(repo:string,number:number,head:string,at:number|null,moved:boolean){
  for(const r of db.find<{repo:string,number:number,role:string,head:string|null,head_at:number|null}>('backlog_turn',{repo:repo.toLowerCase(),number,decision:'skip',decided_at:notNull},{cols:['repo','number','role','head','head_at']})){
   const later=at===null||r.head_at===null?0:at-r.head_at;
   if(r.head!==head&&(moved?later>=0:later>0))db.update('backlog_turn',{repo:r.repo,number:r.number,role:r.role},{head:skipOver});
  }
 }
 const updatedAt=(i:Record<string,any>)=>typeof i.updated_at==='string'?Date.parse(i.updated_at):null;
 const subject=(s:{repo:string,number:number})=>`${s.repo}#${s.number}`;

 // Whether the opening of a pull request was told (a reopening is not it): its `opened` webhook came in order.
 const openingTold=(repo:string,number:number)=>db.find<{data:string}>('event',{type:'item.opened',subject:ci(`${repo}#${number}`)},{cols:['data']})
  .some(e=>{const d=JSON.parse(e.data);return d.kind==='pr'&&d.action==='opened'});
 // GitHub took a pull request the hub talks about out of its merge queue without merging it: the lead decides what follows.
 function dequeued(emit:Emit,repo:string,number:number,p:Record<string,any>,i:Record<string,any>):string{
  const reason=typeof p.reason==='string'?p.reason.slice(0,60):null,room=itemRoom(repo,number),by=login(p.sender);
  if(i.merged===true||/^(MERGE|ALREADY_MERGED)$/i.test(reason??'')||!db.exists('room',{name:room}))return 'ignored';
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:`GitHub took ${repo}#${number} out of the merge queue without merging it${reason?`: ${reason.toLowerCase().replaceAll('_',' ')}`:''}${by&&!by.endsWith('[bot]')?` (by ${by})`:''}. The hub does not queue it again by itself. @lead: look at why (pr_status), then item_merge puts it back.`,mentions:['lead'],for:LEAD_WIRE},false);
  return 'dequeued';
 }
 // Tells that an item was closed, and what that means for the tasks of a pull request. s: the item as the event carries it.
 function closed(emit:Emit,s:ItemSummary,p:Record<string,any>,i:Record<string,any>){
  const by=login(p.sender);
  emit('item.closed',subject(s),{...s,action:'closed',by,...s.kind==='issue'&&typeof i.state_reason==='string'?{reason:i.state_reason}:{}});
  if(s.kind==='pr')for(const t of coord.tasksForPull(s.repo,s.number)){
   const merged=s.merged===true;
   // Merged is for good: not closed unmerged by a webhook that comes late, nor told twice, as when a lost publication was found
   // merged before its webhook came (publish.ts, receipt; #283).
   // Nor is a closing without a merge that such a recovery told (#284), or the repair of an older hub's record (#285).
   const last=merged||t.closed_at===null?null:closeResults(db,t).at(-1)?.data;
   if(merged?mergeResults(db,t).length>0:t.merged_at!==null||last&&(last.found===true||last.recorded))continue;
   // Where it was merged, so metrics tell a fix on the default branch from a step of a stack.
   const into=merged&&typeof i.base?.ref==='string'?{base:i.base.ref,...typeof record(p.repository)?.default_branch==='string'?{default_branch:p.repository.default_branch}:{}}:{};
   recordOutcome(db,emit,t,s,merged?'merged':'closed',store.now(),{by,...into});
  }
  return 'closed';
 }

 function itemChanged(emit:Emit,name:string,action:string,repo:string,p:Record<string,any>){
  const kind=name==='pull_request'?'pr':'issue';
  const i=record(kind==='pr'?p.pull_request:p.issue)!;
  const said=summary(repo,kind,i);
  // A rejected lifecycle observation must not close live work or rewrite result timestamps.
  if(kind==='pr'&&['opened','closed','reopened'].includes(action)){
   const before=known(repo,i.number),at=updatedAt(i);
   const prior=before?.pr_observation?JSON.parse(before.pr_observation).at:null,latest=Math.max(prior??0,before?.head_at??0);
   if(at!==null&&at<=latest){
    // A pull request merges once: its merge is told once, also when a later webhook that showed it merged came
    // first. The item stays as that one set it.
    const merge=action==='closed'&&i.merged===true&&before?.state==='closed'&&before.merged===1,told=merge&&mergeTold(db,repo,i.number).length>0;
    if(at<latest){
     if(!merge||told)return 'stale';
     return closed(emit,{...fromRow(before),repo},p,i);
    }
    if(told){
     // Sent again. One of the same second that says otherwise still makes the merge evidence conflict.
     db.update('item',{repo:before!.repo,number:i.number},{pr_observation:observePR(before!.pr_observation,i,at,before!.head_at)});
     return 'stale';
    }
   }
   // Sent again after a newer comment, which times only the metadata (keep): the opening was told, and is not again.
   if(action==='opened'&&at!==null&&at<(before?.meta_at??0)&&openingTold(repo,i.number))return 'stale';
  }
  const given=kind==='pr'&&typeof i.head?.sha==='string'?i.head.sha:null;
  // An older webhook's event carries what the hub knows (title, labels, draft, state, merged), not its own.
  const changes=record(p.changes)?Object.keys(p.changes).slice(0,10):undefined;
  const kept=kind==='pr'?keep(said,given,updatedAt(i),false,i,action):keep(said);
  const s=kept.s,head=kind==='pr'?kept.head:null;
  // older_head names a rejected snapshot, not proof of ordering when timestamps tie or are absent.
  const older=!!given&&!!head&&given!==head;
  const by=login(p.sender);
  const pr=kind==='pr'?{head,base:typeof i.base?.ref==='string'?i.base.ref:null,...older?{older_head:given}:{}}:{};
  if(action==='opened'||action==='reopened'){
   emit('item.opened',subject(s),{...s,action,by,...pr,body:excerpt(i.body)});
   if(kind==='pr'&&action==='reopened')for(const t of coord.tasksForPull(repo,s.number))db.update('task',{id:t.id},{closed_at:null});
   return 'opened';
  }
  if(action==='closed')return closed(emit,s,p,i);
  const label=typeof record(p.label)?.name==='string'?String(p.label.name):undefined;
  const reviewer=login(p.requested_reviewer)??(typeof record(p.requested_team)?.slug==='string'?`team:${p.requested_team.slug}`:null);
  emit('item.updated',subject(s),{...s,action,by,...pr,...label!==undefined?{label}:{},...reviewer?{reviewer}:{},
   ...changes?{changes}:{},...action==='edited'&&changes?.includes('body')?{body:excerpt(i.body)}:{}});
  return 'updated';
 }

 // Checks finished on a commit: every open pull request at that head hears it.
 async function pullsAt(repo:string,sha:string,given:unknown[]):Promise<number[]>{
  const numbers=new Set<number>();
  for(const pr of given)if(posInt(record(pr)?.number)&&isNamed(db,repo,record(record(pr)!.base)?.repo?.full_name??currentName(db,repo)))numbers.add(record(pr)!.number);
  for(const r of db.find<{number:number}>('item',{repo:ci(repo),head:sha,kind:'pr'},{cols:['number']}))numbers.add(r.number);
  if(!numbers.size&&app){
   // A fork's pull request is not in the payload: ask GitHub which pull requests have this commit.
   const inst=db.get<{installation_id:number}>('projects',{full_name:ci(repo),active:1})?.installation_id;
   if(inst)try{
    const r=await app.installationCall(inst,'GET',`/repos/${repo}/commits/${sha}/pulls`,undefined,2*1024*1024);
    if(r.status===200&&Array.isArray(r.body))for(const pr of r.body as any[])if(posInt(pr?.number)&&pr.state==='open')numbers.add(pr.number);
   }catch(e){log({level:'warn',job:'items',repo,error:String((e as Error)?.message??e).slice(0,200)})}
  }
  return [...numbers].slice(0,20);
 }
 async function checks(repo:string,p:Record<string,any>,name:string){
  let sha:string,run:string,conclusion:string,url:string|null;
  if(name==='check_suite'){
   const s=record(p.check_suite);
   if(p.action!=='completed'||!s||typeof s.head_sha!=='string'||typeof s.conclusion!=='string')return 'ignored';
   sha=s.head_sha;conclusion=s.conclusion;
   run=String(record(s.app)?.slug??record(s.app)?.name??'checks').slice(0,100);
   url=null;
  }else{
   if(typeof p.sha!=='string'||!['success','failure','error'].includes(p.state))return 'ignored';
   sha=p.sha;conclusion=p.state;run=String(p.context??'status').slice(0,100);
   url=typeof p.target_url==='string'&&/^https:\/\//.test(p.target_url)?p.target_url.slice(0,500):null;
  }
  if(!/^[0-9a-f]{40}$/.test(sha))return 'ignored';
  // A commit of the default branch, in a project whose operators asked the hub to watch it (pull-rounds.ts).
  const main=typeof record(p.repository)?.default_branch==='string'?String(p.repository.default_branch):null;
  const onMain=!!main&&(name==='check_suite'?p.check_suite.head_branch===main:Array.isArray(p.branches)&&p.branches.some((b:any)=>b?.name===main&&record(b.commit)?.sha===sha));
  if(onMain&&watchesCi(db,repo)){
   const check={name:run,conclusion,sha,...url?{url}:{},source:name};
   return store.write(emit=>{
    const key=`${repo}@${main}`;
    const before=db.get<{data:string}>('event',{type:'item.branch_checks',subject:key},{order:[['seq','desc']]});
    let runs:Record<string,string>={};
    try{const b=before?JSON.parse(before.data):null;if(b?.sha===sha&&b.runs&&typeof b.runs==='object')runs=b.runs}catch{}
    runs[run]=conclusion;
    const state=checksState({sha,runs})!;
    emit('item.branch_checks',key,{repo,branch:main,sha,check,runs,checks:state.state,failing:state.failing});
    return `branch checks ${main}`;
   });
  }
  const numbers=await pullsAt(repo,sha,name==='check_suite'?(Array.isArray(p.check_suite.pull_requests)?p.check_suite.pull_requests:[]):[]);
  if(!numbers.length)return 'ignored';
  const merge=(old:string|null):Checks=>{
   let c:Checks|null=null;
   try{c=old?JSON.parse(old):null}catch{c=null}
   if(!c||c.sha!==sha)c={sha,runs:{}};
   c.runs[run]=conclusion;
   return c;
  };
  return store.write(emit=>{
   for(const number of numbers){
    const row=known(repo,number);
    // A late result for a head the pull request has moved past is told, but not kept.
    const current=!row?.head||row.head===sha;
    const c=merge(row?.head===sha?row.checks:null);
    if(row&&current)db.update('item',{repo:row.repo,number},{checks:JSON.stringify(c),head:sha,updated_at:store.now()});
    if(row&&!row.head)pinSkips(row.repo,number,sha,null,false);
    const s:ItemSummary=row?fromRow(row):{repo,number,kind:'pr',title:'',author:null,labels:[],state:'open',url:htmlUrl(db,repo,'pr',number,null)};
    const state=checksState(c)!;
    const check={name:run,conclusion,sha,...url?{url}:{},source:name};
    emit('item.checks',subject(s),{...s,action:'completed',check,checks:state.state,failing:state.failing});
    for(const t of coord.tasksForPull(repo,number)){
     const tc=current?merge(t.checks):c;
     if(current)db.update('task',{id:t.id},{checks:JSON.stringify(tc)});
     const ts=checksState(tc)!;
     emit('result.checks',String(t.id),{...resultBase(t,s),check,checks:ts.state,failing:ts.failing});
    }
   }
   return `checks ${numbers.join(',')}`;
  });
 }

 return {
  // Records one webhook of a registered project as events. Returns what it did, for the log.
  async handle(name:string,p:Record<string,any>):Promise<string>{
   const repo=record(p.repository)?.full_name,action=String(p.action??'');
   if(!isRepo(repo))return 'ignored';
   if(name==='check_suite'||name==='status')return checks(repo,p,name);
   return store.write(emit=>{
    // Whatever a webhook is about, it says what the item's text is, and that a read under way may be older (item-text.ts).
    const hear=(i:Record<string,any>)=>{const text=observed(i);if(text)noteText(emit,store,repo,i.number,text)};
    if(name==='issues'||name==='pull_request'){
     const i=record(name==='pull_request'?p.pull_request:p.issue);
     if(!i||!posInt(i.number))return 'ignored';
     hear(i);
     const actions=name==='issues'?['opened','reopened','edited','closed','labeled','unlabeled']
      :['opened','reopened','edited','closed','labeled','unlabeled','synchronize','ready_for_review','converted_to_draft','review_requested','review_request_removed'];
     if(name==='pull_request'&&action==='dequeued')return dequeued(emit,repo,i.number,p,i);
     return actions.includes(action)?itemChanged(emit,name,action,repo,p):'ignored';
    }
    if(name==='issue_comment'){
     const i=record(p.issue),c=record(p.comment);
     if(i&&posInt(i.number))hear(i);
     if(action!=='created'||!i||!c||!posInt(i.number))return 'ignored';
     const kind=i.pull_request?'pr':'issue';
     const s=keep(summary(repo,kind,i),null,kind==='pr'?updatedAt(i):null).s;
     emit('item.commented',subject(s),{...s,action,by:login(p.sender),comment:{id:c.id,author:login(c.user),...excerpt(c.body),url:typeof c.html_url==='string'?c.html_url:s.url,
      kinetic:!!app&&record(c.performed_via_github_app)?.id===app.appId}});
     return 'commented';
    }
    if(name==='pull_request_review'){
     const i=record(p.pull_request),r=record(p.review);
     if(i&&posInt(i.number))hear(i);
     if(action!=='submitted'||!i||!r||!posInt(i.number))return 'ignored';
     const s=keep(summary(repo,'pr',i),typeof i.head?.sha==='string'?i.head.sha:null,updatedAt(i),false,i,action).s;
     const review={id:r.id,author:login(r.user),state:String(r.state??'').toLowerCase().slice(0,40),...excerpt(r.body),url:typeof r.html_url==='string'?r.html_url:s.url,
      ...typeof r.commit_id==='string'?{commit:r.commit_id}:{},...record(r.user)?.type==='Bot'||String(login(r.user)??'').endsWith('[bot]')?{bot:true}:{}};
     emit('item.reviewed',subject(s),{...s,action,by:login(p.sender),review});
     for(const t of coord.tasksForPull(repo,s.number)){
      // A plain comment does not change where a review stands.
      if(review.state==='approved'||review.state==='changes_requested'||review.state==='dismissed'||!t.review_state)db.update('task',{id:t.id},{review_state:review.state});
      emit('result.reviewed',String(t.id),{...resultBase(t,s),review});
     }
     return 'reviewed';
    }
    return 'ignored';
   });
  },
  known,
  openingTold,
  // An older API snapshot cannot establish a label removal or closure either.
  // As in keep(strict), a tie cannot move a webhook's head backwards.
  outdated(repo:string,pr:Record<string,any>){
   const row=known(repo,pr.number),at=updatedAt(pr);
   return !!row?.head&&row.head_at!==null&&at!==null&&(at<row.head_at||(at===row.head_at&&pr.head?.sha!==row.head));
  },
  // How a pull request as the API returned it stands to the head the hub knows. unknown: another head, with
  // GitHub's updated_at missing or in the same second as the known head's, so nothing says which is newer.
  // A known head without a time (nothing to compare with) gives way, as in keep.
  order(repo:string,pr:Record<string,any>):'same'|'newer'|'older'|'unknown'{
   const row=known(repo,pr.number),at=updatedAt(pr);
   if(row?.head&&row.head===pr.head?.sha)return 'same';
   if(!row?.head||row.head_at===null)return 'newer';
   if(at===null||!Number.isFinite(at)||at===row.head_at)return 'unknown';
   return at>row.head_at?'newer':'older';
  },
  // A pull request as the API returned it (reconciling, or one Kinetic just opened): recorded like a
  // webhook, but its head never replaces one learned at the same time or later. Returns the head to use.
  observe(repo:string,pr:Record<string,any>):string|null{
   if(!posInt(pr.number))return null;
   return store.write(emit=>{
    const prior=known(repo,pr.number)?.pr_observation;
    const head=keep(summary(repo,'pr',pr),typeof pr.head?.sha==='string'?pr.head.sha:null,updatedAt(pr),true,pr).head;
    if(known(repo,pr.number)?.pr_observation!==prior)emit('graph.observed',repo+'#'+pr.number,{repo,number:pr.number});
    return head;
   });
  },
  // The head the hub knows a pull request is at, or null.
  head:(repo:string,number:number)=>known(repo,number)?.head??null,
  current:(repo:string,pr:Record<string,any>)=>currentPull(db,repo,pr),
 };
}
export type ItemEvents=ReturnType<typeof itemEvents>;
