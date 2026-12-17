import {Refused,type Coordinator,type Task} from './coordinator';
import {resolveContext} from './context';
import {draftById,draftOfPull,latestRevision,liveDraft,type Draft,type Drafts} from './drafts';
import type {ProjectItems} from './project-items';
import type {PrStatusApi} from './prs';
import {isPaused} from './registry';
import {createRoom,itemRoom} from './rooms';
import {isWriter,type Rules} from './rules';
import {settingsOf} from './settings';
import type {Emit,Store} from './store';

// The built-in pipeline (HUB.md, The pipeline): the mechanical steps between a result and the next one do
// not wait for the lead. The lead keeps judgement (priorities, scope, people, exceptions, roles); the hub
// does the rest by itself, on events, never on a timer:
//
// - Rounds on a draft. A draft whose current revision a required review asked changes on (and no required
//   review still runs there) fires draft.changes; a draft that no longer applies to its base branch's head
//   (its pull request conflicting, or, unpublished, its patch failing on a base that moved) fires
//   draft.conflict, once per base head. The built-in rules draft-changes and draft-conflict give a fix round
//   on each, with the reviews as context or the base to merge in its instructions. Never while anything
//   runs on the item, on a held draft, in a paused project, past the writer rounds (people are asked), or
//   while a question to people waits there.
// - Auto-publish. draft.ready (every required review approved the current revision): the hub publishes it
//   itself, as draft_publish does, unless the draft is held (draft_hold), the project sets autopublish off
//   or the hub runs with KINETIC_HUB_AUTOPUBLISH=off. A draft whose rules require no review is the lead's.
// - Reviews of people's pull requests delivered. A read role's result on a person's pull request is posted
//   there as one review from the App (COMMENT, or REQUEST_CHANGES where the project says so), marked as
//   Kinetic's automated review, once per head (review_post, and a marker in its body GitHub keeps).
// - Auto-merge, where a project sets automerge kinetic: a Kinetic pull request whose pr_status says
//   ready_to_merge is merged by the hub (squash where allowed, at the head it checked).
//
// draft.conflict      subject OWNER/REPO#N, data {repo, number, draft, revision, base, base_sha, source: pull|draft, detail?}
// action.autopublish  subject OWNER/REPO#N, data {repo, number, draft, revision, why, published, pull_url?, kind?, sha?, error?, by}
// action.automerge    subject OWNER/REPO#N, data {repo, number, kind: pr, head, method?, sha?, error?, by}
// review.delivered    subject OWNER/REPO#N, data {repo, number, head, task, role, verdict, event, url?, review?, error?}

const hub={token:'hub',scope:'hub'};
const clip=(s:string,n:number)=>s.length>n?s.slice(0,n)+'\n\n[…cut: the whole report is on the hub, task_get]':s;
export const reviewMarker=(head:string,task:number)=>`<!-- kinetic:review:${head} task:${task} -->`;
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;
const isBot=(u:any)=>u?.type==='Bot'||typeof u?.login!=='string'||u.login.endsWith('[bot]');

type Publisher={publishDraft:(repo:string,number:number,why:string,by:Record<string,unknown>)=>Promise<Record<string,unknown>>,
 applies:(d:Draft)=>Promise<{base_sha:string,ok:boolean,error?:string}|null>};

// Whether the hub publishes a ready draft itself (the hub's own switch aside): the project's autopublish on, the
// project active, and every role its rules require approved the current revision. draft.ready says it (autopublish),
// so the lead knows the event needs nothing from it; otherwise the lead decides.
export function willAutopublish(db:import('bun:sqlite').Database,repo:string,s:{ready:boolean,required_roles:string[],verdicts:{role:string,verdict:string|null,current:boolean}[]}){
 if(!s.ready||!s.required_roles.length||isPaused(db,repo)||!settingsOf(db,repo).autopublish)return false;
 return s.required_roles.every(r=>s.verdicts.some(v=>v.current&&v.verdict==='approve'&&v.role===r));
}

export function pipeline(store:Store,coord:Coordinator,o:{rules:Rules,drafts:Drafts,publish:Publisher,prs:PrStatusApi|null,items:ProjectItems|null,
 autopublish?:boolean,delivery?:boolean,log?:(line:Record<string,unknown>)=>void}){
 const {db}=store,{rules,drafts}=o,log=o.log??(()=>{});
 const autopublishOn=o.autopublish!==false,deliveryOn=o.delivery!==false;
 const work=new Set<Promise<unknown>>(),chains=new Map<string,Promise<unknown>>();
 // One thing at a time per item: its reads of GitHub and the hub's writes never interleave.
 function serial(key:string,f:()=>Promise<unknown>){
  const p=(chains.get(key)??Promise.resolve()).then(f).catch(e=>log({level:'error',job:'pipeline',key,error:String((e as Error)?.message??e).slice(0,300)}));
  chains.set(key,p);work.add(p);
  void p.finally(()=>{work.delete(p);if(chains.get(key)===p)chains.delete(key)});
  return p;
 }
 const k=(repo:string,number:number)=>`${repo.toLowerCase()}#${number}`;
 const held=(repo:string,number:number)=>!!db.query('SELECT 1 FROM pr_hold WHERE repo=lower(?) AND number=?').get(repo,number);
 // A question to people in the item's room nobody answered (as backlog.ts reads it).
 const asked=(repo:string,number:number)=>!!db.query(`SELECT q.seq FROM event q WHERE q.subject=? AND q.type='room.message'
  AND json_extract(q.data,'$.kind')='question' AND EXISTS (SELECT 1 FROM json_each(q.data,'$.mentions') m WHERE m.value NOT IN ('lead','brain'))
  AND NOT EXISTS (SELECT 1 FROM event a WHERE a.subject=q.subject AND a.type='room.message' AND a.seq>q.seq AND json_extract(a.data,'$.reply_to')=q.seq)
  LIMIT 1`).get(itemRoom(repo,number));
 const say=(emit:Emit,repo:string,number:number,text:string)=>{
  const room=itemRoom(repo,number);
  createRoom(emit,store,room,false);
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text,mentions:[]},false);
 };
 const pullOf=(d:Draft)=>Number(/\/pull\/(\d+)$/.exec(d.pull_url??'')?.[1]);

 // ---- Rounds on a draft: draft.changes and draft.conflict ----

 // The required reviews at the current revision that asked for changes, once none of them runs there.
 async function changesAt(d:Draft){
  const s=await drafts.status(d.repo,d.number);
  if(!s||!s.required_roles.length)return null;
  if(s.running.some(r=>!isWriter(r.role)&&r.revision===s.revision&&s.required_roles.includes(r.role)))return null;
  const against=s.verdicts.filter(v=>v.current&&v.verdict==='changes'&&s.required_roles.includes(v.role));
  return against.length?{revision:s.revision,tasks:against.map(v=>({role:v.role,task:Number(v.task)}))}:null;
 }
 // The conflict found at the current revision and not given to a round yet.
 function conflictAt(d:Draft){
  const rev=latestRevision(db,d.id);
  if(!rev)return null;
  const e=db.query<{data:string},[number,number]>("SELECT data FROM event WHERE type='draft.conflict' AND json_extract(data,'$.draft')=? AND json_extract(data,'$.revision')=? ORDER BY seq DESC LIMIT 1").get(d.id,rev.n);
  return e?JSON.parse(e.data) as {base:string,base_sha:string,source:string,detail?:string,revision:number}:null;
 }
 // Gives the draft its next round where one is due and nothing stands in the way.
 async function advance(id:number){
  const d=draftById(db,id);
  if(!d||d.state==='closed')return;
  const rev=latestRevision(db,d.id);
  if(!rev)return;
  // A writer from this revision already, whatever became of it (a person may have withdrawn it): the round was given.
  if(db.query<{role:string},[number,number]>('SELECT role FROM task WHERE draft=? AND draft_rev=? AND parent IS NULL').all(d.id,rev.n).some(t=>isWriter(t.role)))return;
  const changes=await changesAt(d),conflict=conflictAt(d);
  if(!changes&&!conflict)return;
  if(coord.liveTasks(d.repo,d.number).length)return;
  if(isPaused(db,d.repo)||held(d.repo,d.number)||d.question!==null||asked(d.repo,d.number))return;
  const triggers=[...changes?['draft.changes']:[],...conflict?['draft.conflict']:[]];
  if(!rules.wants(d.repo,triggers))return;
  const item=rules.draftItem(d,rev);
  if(!item.opening)return;
  const fired=await rules.fire(triggers,{...item,opening:item.opening});
  const opened=fired.flatMap(x=>x.opened.map(Number)).map(t=>coord.task(t)).filter((t):t is Task=>!!t&&isWriter(t.role));
  for(const t of opened){
   const parts:string[]=[];
   if(changes){
    parts.push(`## Changes the reviews asked for\n\nThe required review${changes.tasks.length===1?'':'s'} of draft revision ${changes.revision} asked for changes: ${changes.tasks.map(x=>`${x.role} (task ${x.task})`).join(', ')}. `+
     'Their reports are in this task\'s related work. Address each finding in this revision, or say in your report why it does not apply; keep the draft\'s earlier fixes.');
    try{
     const ctx=await resolveContext(db,null,changes.tasks.map(x=>({kind:'task' as const,task:x.task,note:`the ${x.role} of revision ${changes.revision} that asked for changes`})) as any);
     coord.setContext(t.id,ctx,undefined,hub);
    }catch(e){log({level:'warn',job:'pipeline',task:t.id,context:String((e as Error)?.message??e).slice(0,200)})}
   }
   if(conflict)parts.push(`## Bring the draft up to its base\n\nThis draft no longer applies to ${conflict.base} at ${conflict.base_sha.slice(0,12)}${conflict.source==='pull'?' (its pull request conflicts with its base)':''}. `+
    `Merge ${conflict.base} at ${conflict.base_sha} into your checkout, resolve the conflicts keeping what the draft changes, and run the tests. Change nothing else: this round only brings the draft up to the current base.`);
   if(parts.length)try{coord.instruct(t.id,parts.join('\n\n'),{append:!!t.instructions,by:hub})}catch(e){log({level:'warn',job:'pipeline',task:t.id,instruct:String((e as Error)?.message??e).slice(0,200)})}
  }
  if(!opened.length&&fired.some(x=>x.skipped.some(s=>s.reason==='rounds')))
   drafts.ask(draftById(db,d.id)!,changes?`The required reviews of revision ${rev.n} asked for changes, and the built-in pipeline wants a fix round for them.`:`The draft no longer applies to ${conflict!.base}, and the built-in pipeline wants a round to bring it up to date.`);
 }
 // A conflict found: recorded once per (draft, revision, base head), then a round where one may open.
 function conflicted(d:Draft,base:string,base_sha:string,source:'pull'|'draft',detail?:string){
  const rev=latestRevision(db,d.id);
  if(!rev)return;
  const seen=db.query("SELECT 1 FROM event WHERE type='draft.conflict' AND json_extract(data,'$.draft')=? AND json_extract(data,'$.revision')=? AND json_extract(data,'$.base_sha')=?").get(d.id,rev.n,base_sha);
  if(seen)return;
  store.write(emit=>{
   emit('draft.conflict',`${d.repo}#${d.number}`,{repo:d.repo,number:d.number,draft:d.id,revision:rev.n,base,base_sha,source,...detail?{detail}:{}},false);
   say(emit,d.repo,d.number,`The draft's revision ${rev.n} no longer applies to ${base} at ${base_sha.slice(0,12)}${source==='pull'?`: ${d.pull_url} conflicts with its base`:''}. `+
    'The hub gives a fix round to bring it up to date as soon as nothing else runs on it.');
  });
 }
 // An unpublished draft's base moved: does its revision still apply?
 async function checkBase(id:number){
  const d=draftById(db,id);
  if(!d||d.state!=='open'||!d.base||!rules.wants(d.repo,['draft.conflict']))return;
  const r=await o.publish.applies(d);
  if(r&&!r.ok)conflicted(d,d.base,r.base_sha,'draft',r.error);
 }
 // The draft's pull request conflicts with its base: the base's head, as GitHub has it.
 async function pullConflict(id:number){
  const d=draftById(db,id);
  if(!d||d.state!=='published'||!d.base||!o.items||!rules.wants(d.repo,['draft.conflict']))return;
  const r=await o.items.call(d.repo,'GET',`/git/ref/heads/${d.base}`);
  const sha=record(record(r.body)?.object)?.sha;
  if(r.status!==200||typeof sha!=='string')return;
  conflicted(d,d.base,sha,'pull');
 }

 // ---- Auto-publish ----

 async function autopublish(repo:string,number:number){
  if(!autopublishOn)return;
  const d=liveDraft(db,repo,number);
  if(!d||isPaused(db,d.repo)||!settingsOf(db,d.repo).autopublish)return;
  const s=await drafts.status(d.repo,d.number);
  // A draft the rules want no review of is published by the lead, never unreviewed by the hub.
  if(!s||!willAutopublish(db,d.repo,s))return;
  const approved=s.verdicts.filter(v=>v.current&&v.verdict==='approve'&&s.required_roles.includes(v.role));
  const why=`every required review approved revision ${s.revision}: ${approved.map(v=>`${v.role} (task ${v.task})`).join(', ')}`;
  const subject=`${d.repo}#${d.number}`;
  try{
   const r=await o.publish.publishDraft(d.repo,d.number,why,hub);
   if(r.already)return;
   store.write(emit=>emit('action.autopublish',subject,{repo:d.repo,number:d.number,draft:d.id,revision:s.revision,why,published:r.published===true,
    ...r.pull_url?{pull_url:r.pull_url}:{},...r.kind?{kind:r.kind}:{},...r.sha?{sha:r.sha}:{},...r.error?{error:r.error}:{},by:hub},false));
  }catch(e){
   const error=String((e as Error)?.message??e).slice(0,300);
   // Refused because something changed since draft.ready (a hold, a new task): nothing to report.
   if(e instanceof Refused&&/is not ready at revision/.test(error))return;
   store.write(emit=>{
    emit('action.autopublish',subject,{repo:d.repo,number:d.number,draft:d.id,revision:s.revision,why,published:false,error,by:hub},false);
    say(emit,d.repo,d.number,`The hub could not publish revision ${s.revision} of this draft by itself: ${error}. @lead: this needs a decision (publish it with draft_publish once settled, or hold it with draft_hold).`);
   });
   log({level:'warn',job:'pipeline',autopublish:subject,error});
  }
 }

 // ---- Reviews of people's pull requests, delivered on GitHub ----

 async function deliver(id:number){
  const t=coord.task(id);
  if(!deliveryOn||!o.items||!t||t.kind!=='pr'||t.parent!==null||t.state!=='done'||isWriter(t.role)||t.role==='retro')return;
  const mode=settingsOf(db,t.repo).review_delivery;
  if(mode==='off')return;
  if(draftOfPull(db,t.repo,t.number)||coord.tasksForPull(t.repo,t.number).length)return;
  const got=await o.items.call(t.repo,'GET',`/pulls/${t.number}`);
  const pr=got.status===200?record(got.body):null;
  if(!pr||pr.state!=='open'||pr.merged===true)return;
  // A person's pull request only: not the App's, not a bot's, not one of Kinetic's branches.
  if(isBot(pr.user)||/^kinetic\/task-\d+$/.test(String(pr.head?.ref??'')))return;
  const head=String(pr.head?.sha??''),subject=`${t.repo}#${t.number}`;
  if(head!==t.ref||t.stale_at!==null){
   store.write(emit=>say(emit,t.repo,t.number,`The ${t.role} of task ${t.id} was done for ${t.ref.slice(0,12)}, and the pull request is at ${head.slice(0,12)||'a newer head'} now: the hub does not post a review for an older head.`));
   return;
  }
  // Once per head: claimed on the hub first, then GitHub's own reviews searched for the marker.
  const claim=store.write(()=>{
   const was=db.query<{state:string,task:number},[string,number,string]>('SELECT state,task FROM review_post WHERE repo=lower(?) AND number=? AND head=?').get(t.repo,t.number,head);
   if(was?.state==='posted')return false;
   if(was&&was.task!==t.id&&was.state==='posting')return false;
   db.run(`INSERT INTO review_post (repo,number,head,task,state,created_at,updated_at) VALUES (lower(?),?,?,?,'posting',?,?)
    ON CONFLICT (repo,number,head) DO UPDATE SET task=excluded.task,state='posting',error=NULL,updated_at=excluded.updated_at`,[t.repo,t.number,head,t.id,store.now(),store.now()]);
   return true;
  });
  if(!claim)return;
  const mark=`<!-- kinetic:review:${head} `;
  const list=await o.items.call(t.repo,'GET',`/pulls/${t.number}/reviews?per_page=100`);
  const found=(Array.isArray(list.body)?list.body as any[]:[]).find(r=>typeof r?.body==='string'&&r.body.includes(mark));
  const verdict=t.verdict;
  const event=verdict==='changes'&&mode==='request_changes'?'REQUEST_CHANGES':'COMMENT';
  const done=(state:'posted'|'failed',x:{url?:string|null,review?:number|null,error?:string,already?:boolean})=>store.write(emit=>{
   db.run('UPDATE review_post SET state=?,event=?,review_id=?,url=?,error=?,updated_at=? WHERE repo=lower(?) AND number=? AND head=?',
    [state,event,x.review??null,x.url??null,x.error??null,store.now(),t.repo,t.number,head]);
   emit('review.delivered',subject,{repo:t.repo,number:t.number,head,task:String(t.id),role:t.role,verdict,event,...x.url?{url:x.url}:{},...x.review?{review:x.review}:{},...x.error?{error:x.error}:{},...x.already?{already:true}:{}},false);
   if(state==='posted'&&!x.already)say(emit,t.repo,t.number,`The ${t.role} of task ${t.id} is posted on ${subject} as Kinetic's automated review (${event==='REQUEST_CHANGES'?'requesting changes':'a comment'}) at ${head.slice(0,12)}: ${x.url??''}`);
   if(state==='failed')say(emit,t.repo,t.number,`The hub could not post the ${t.role} of task ${t.id} on ${subject}: ${x.error}.`);
  });
  if(found){done('posted',{url:found.html_url??null,review:found.id??null,already:true});return}
  const by=db.query<{login:string|null},[number]>('SELECT login FROM attempt WHERE task=? ORDER BY n DESC LIMIT 1').get(t.id)?.login??null;
  const v=verdict==='approve'?'approve':verdict==='changes'?'changes requested':verdict==='comment'?'comment (it could not tell)':'none given';
  const body=[`**Kinetic's automated review** of ${head.slice(0,12)}: role \`${t.role}\`, Kinetic task ${t.id}${by?`, run by ${by}'s volunteer agent`:''}.`,
   'This is not a maintainer\'s review: it is what a coding agent found on this head, with the evidence it reported (RAN and CHECKED lines). A maintainer decides.',
   '',`**Verdict:** ${v}`,'','---','',clip((t.output??'').trim()||'(The agent finished without a report.)',50_000),'',reviewMarker(head,t.id)].join('\n');
  try{
   const r=await o.items.call(t.repo,'POST',`/pulls/${t.number}/reviews`,{commit_id:head,event,body});
   const b=record(r.body);
   if(r.status===200||r.status===201)done('posted',{url:typeof b?.html_url==='string'?b.html_url:null,review:Number.isSafeInteger(b?.id)?b!.id:null});
   else done('failed',{error:`GitHub answered ${r.status}${typeof b?.message==='string'?`: ${b.message.slice(0,200)}`:''}`});
  }catch(e){done('failed',{error:String((e as Error)?.message??e).slice(0,200)})}
 }

 // ---- Auto-merge ----

 async function automerge(repo:string,number:number){
  if(!o.prs||!o.items||isPaused(db,repo)||settingsOf(db,repo).automerge!=='kinetic')return;
  const s=await o.prs.get(repo,number,true);
  // Only Kinetic's own pull requests (opened by its App from a kinetic/task-N branch), ready, not held.
  if(!s.kinetic||!s.ready_to_merge||s.state!=='open'||s.held||!s.author?.endsWith('[bot]')||!s.head.sha)return;
  const subject=`${s.repo}#${number}`,head=s.head.sha;
  if(db.query("SELECT 1 FROM event WHERE type='action.automerge' AND subject=? AND json_extract(data,'$.head')=?").get(subject,head))return;
  try{
   const done=await o.items.merge(s.repo,number,{sha:head});
   store.write(emit=>{
    emit('action.automerge',subject,{repo:s.repo,number,kind:'pr',head,method:done.method,sha:done.sha,by:hub},false);
    say(emit,s.repo,number,`Merged by the hub (${done.method}, automerge kinetic): pr_status said ready to merge at ${head.slice(0,12)}.`);
   });
  }catch(e){
   const error=String((e as Error)?.message??e).slice(0,300);
   store.write(emit=>{
    emit('action.automerge',subject,{repo:s.repo,number,kind:'pr',head,error,by:hub},false);
    say(emit,s.repo,number,`The hub could not merge this pull request by itself at ${head.slice(0,12)}: ${error}. @lead: decide what follows.`);
   });
  }
 }

 store.listen(e=>{
  const data=e.data??{};
  if(e.type==='draft.ready'&&typeof data.repo==='string')void serial(`publish:${k(data.repo,data.number)}`,()=>autopublish(data.repo,data.number));
  else if(e.type==='draft.released'&&typeof data.repo==='string'){
   void serial(`publish:${k(data.repo,data.number)}`,()=>autopublish(data.repo,data.number));
   const d=liveDraft(db,data.repo,data.number);
   if(d)void serial(`draft:${d.id}`,()=>advance(d.id));
  }
  else if(e.type==='draft.granted'||e.type==='draft.conflict'){
   const id=Number(data.draft);
   if(Number.isSafeInteger(id))void serial(`draft:${id}`,()=>advance(id));
  }
  else if(e.type==='task.done'||e.type==='task.cancelled'||e.type==='task.abandoned'){
   const t=coord.task(Number(e.subject));
   if(!t||t.parent!==null)return;
   if(t.draft!=null&&t.kind==='issue')void serial(`draft:${t.draft}`,()=>advance(t.draft!));
   if(e.type==='task.done'&&t.kind==='pr')void serial(`review:${k(t.repo,t.number)}`,()=>deliver(t.id));
  }
  else if(e.type==='pr.status'&&typeof data.repo==='string'){
   const d=draftOfPull(db,data.repo,data.number);
   if(d&&Array.isArray(data.added)&&data.added.includes('conflicts'))void serial(`draft:${d.id}`,()=>pullConflict(d.id));
   if(data.ready_to_merge===true&&data.kinetic===true)void serial(`merge:${k(data.repo,data.number)}`,()=>automerge(data.repo,data.number));
  }
  else if(e.type==='item.closed'&&data.kind==='pr'&&data.merged===true&&typeof data.repo==='string'){
   // The base branch moved: the project's unpublished drafts are checked against it.
   for(const d of db.query<{id:number},[string]>("SELECT id FROM draft WHERE lower(repo)=lower(?) AND state='open' ORDER BY id LIMIT 20").all(data.repo))
    void serial(`draft:${d.id}`,()=>checkBase(d.id));
  }
 });

 return {
  advance,autopublish,deliver,automerge,checkBase,pullConflict,
  // At start: drafts that became ready while the hub was down (or before it published by itself).
  sweep(){
   for(const d of db.query<{repo:string,number:number},[]>("SELECT repo,number FROM draft WHERE state<>'closed' ORDER BY id").all())
    void serial(`publish:${k(d.repo,d.number)}`,()=>autopublish(d.repo,d.number));
  },
  idle:async()=>{while(work.size)await Promise.all([...work])},
 };
}
export type Pipeline=ReturnType<typeof pipeline>;
