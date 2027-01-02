import {agentsOf,contextOf,draftsOf,projectWorkOf,Refused,takes,toolsOf,type Coordinator,type Task} from './coordinator';
import {dispositionsOf,findingsOf,readsOf,roleExists,carriedTo,type Outcome} from './carried';
import {reviewsDraft} from './drafts';
import type {ProjectItems} from './project-items';
import {ci} from './rdb';
import {isWriter} from './rules';
import {RETRO} from './catalog';
import {createRoom,itemRoom} from './rooms';
import type {Store} from './store';
import {tokenSender} from './tokens';
import {verdictOf} from '../shared/verdict';
import {githubUrl} from './project-identity';

// A review no node may run because the only nodes that would take it are the pull request author's own (HUB.md, Reviews
// only the author's nodes could run): the lead claims it (review_claim) and completes it (review_complete) with a review
// submitted on GitHub by someone independent of the author, at the pull request's live head. The claim keeps the task
// from every node (coordinator.ts, pump) and lives in the review_claim table, so it survives a restart. Completion marks
// that same task done with the verdict the review's state says (never its text), and the DISPOSITION of each earlier
// finding of the role, so pr_status reads it as any result of the role at the head. Holds, required roles, CI and
// GitHub's own review rules are read as before: nothing here touches them.
//
// review.claimed   subject the task id, data {task, repo, number, role, head, by, login, recovered?}
// review.released  subject the task id, data {task, repo, number, role, head, now, by, reason: head-moved}: the pull
//                  request moved past the claimed head (rules.ts, headMoved), and the task is the nodes' again
// review.completed subject the task id, data {task, repo, number, role, head, by, login, review: {id, url, by, state},
//                  verdict, dispositions}

export type Prior={task:string,role:string,where:string};
type Row={task:number,repo:string,number:number,role:string,head:string,token:string,login:string,at:number,recovered:number,review_id:number|null,completed_at:number|null};
type Node={pin:string,name:string|null,login:string|null,account:number|null,slot:boolean,chosen:'all'|string[],tools:ReturnType<typeof toolsOf>,ready_agents:ReturnType<typeof agentsOf>,drafts:boolean,context:boolean};

const verdictOfTask=(t:Task)=>t.state==='done'?t.verdict??verdictOf(t.output):null;
const after=(a:Task,b:Task)=>(a.ended_at??0)-(b.ended_at??0)||a.id-b.id;
const sameLogin=(a:unknown,b:unknown)=>typeof a==='string'&&typeof b==='string'&&a.toLowerCase()===b.toLowerCase();
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;

// The findings of role that a result of it at head has to dispose of: each change request of the role since its last
// approval (at any head), and those of retired roles carried to it (carried.ts) that no result at head cleared.
export function priorFindings(db:Store['db'],repo:string,number:number,role:string,head:string|null):Prior[]{
 const reads=readsOf(db,repo,number,head);
 const decided=reads.filter(r=>r.t.role===role&&['approve','changes'].includes(verdictOfTask(r.t)??'')).sort((a,b)=>after(a.t,b.t));
 const approved=decided.findLastIndex(r=>verdictOfTask(r.t)==='approve');
 const own=decided.slice(approved+1).map(r=>({task:String(r.t.id),role,where:r.where}));
 const {carried}=findingsOf(db,repo,reads);
 return [...own,...carried.filter(c=>c.to===role&&!own.some(o=>o.task===c.task)).map(c=>({task:c.task,role:c.role,where:c.where}))];
}

// The nodes that count for a review's wait, one list for lead_actions and review_claim alike: online and not held, with
// a slot (slot) or draining for an update (lead-actions.ts, node-updating). A node its owner paused (no slot, no update)
// counts for neither: it takes nothing until it is on again.
export const updateStates=new Set(['draining','updating']);
export const drainsForUpdate=(detail:string|null|undefined)=>{
 try{const d=JSON.parse(detail||'{}');return !!d?.update&&typeof d.update==='object'&&updateStates.has(d.update.state)&&d.paused!==true}catch{return false}
};
export function countedNodes(db:Store['db']):Node[]{
 return db.find<{pin:string,login:string|null,account:number|null,projects:string,detail:string,agents:number}>('node',{online:1,hold:0},{cols:['pin','login','account','projects','detail','agents']})
  // A node bound to one interrupted review (coordinator, recovery) takes nothing else, so no other review waits for it.
  .filter(n=>(n.agents>0||drainsForUpdate(n.detail))&&!db.exists('recovery_node',{pin:n.pin}))
  .map(n=>{let name:string|null=null;try{const d=JSON.parse(n.detail);if(typeof d?.name==='string')name=d.name}catch{}
   return {pin:n.pin,name,login:n.login,account:n.account,slot:n.agents>0,chosen:JSON.parse(n.projects),tools:toolsOf(n.detail),ready_agents:agentsOf(n.detail),drafts:draftsOf(n.detail),context:contextOf(n.detail),project_work:projectWorkOf(n.detail)}});
}
// A read of a pull request at its head, not the retro: what the lead may take over.
export const reviewable=(t:Pick<Task,'kind'|'parent'|'role'>)=>t.kind==='pr'&&t.parent===null&&!isWriter(t.role)&&t.role!==RETRO;
// Whether a task waits only because the nodes that would take it are its author's: those of them with a slot (excluded),
// and the nodes of another account that would take it, busy or draining (others: then it waits for them, not excluded).
export function exclusion(coord:Coordinator,t:Task,nodes:readonly Node[]){
 const job={...t,needs:coord.needs(t),run:coord.runNeeds(t),reviews:reviewsDraft(t),fits:coord.fits(t)};
 const others=nodes.filter(n=>takes(n,job));
 const excluded=t.author_id===null||!reviewable(t)||others.length?[]:nodes.filter(n=>n.slot&&n.account===t.author_id&&takes(n,{...job,author_id:null}));
 return {others,excluded};
}

export function reviewClaims(store:Store,coord:Coordinator,o:{items:()=>ProjectItems}){
 const {db}=store;
 const claimOf=(task:number)=>db.get<Row>('review_claim',{task})??null;
 const pull=async(repo:string,number:number)=>{
  const r=await o.items().call(repo,'GET',`/pulls/${number}`);
  const pr=r.status===200?record(r.body):null;
  if(!pr||pr.number!==number||typeof pr.head?.sha!=='string'||typeof pr.user?.login!=='string')
   throw new Refused('invalid',`Could not read ${repo}#${number} on GitHub (it answered ${r.status}): nothing was claimed or completed`);
  return {head:pr.head.sha as string,author:pr.user.login as string,authorId:Number.isSafeInteger(pr.user.id)?pr.user.id as number:null,
   open:pr.state==='open'&&pr.merged!==true};
 };
 const loginOf=(token:string)=>{
  const s=tokenSender(db,token);
  if(!s||s.scope!=='lead'||!s.github)throw new Refused('denied','Only a lead token with a linked GitHub login (kinetic-hub token github) claims or completes a review: the review must be independent of the pull request\'s author, and without a login that cannot be told');
  return s.github;
 };
 // A cancelled review that never ran, the latest of its role on the item, at its head: a takeover the lead may resume.
 const recoverable=(t:Task)=>t.state==='cancelled'&&t.attempts===0&&!db.exists('attempt',{task:t.id})
  &&!db.find<{id:number}>('task',{repo:ci(t.repo),number:t.number,role:t.role,parent:null},{cols:['id']}).some(x=>x.id>t.id);

 async function claim(a:{task:number,head:string,token:string}){
  const login=loginOf(a.token);
  const t0=coord.task(a.task);
  if(!t0)throw new Refused('not-found',`No task ${a.task}`);
  if(!reviewable(t0))throw new Refused('invalid',`Task ${a.task} (${t0.role} on ${t0.kind} ${t0.repo}#${t0.number}) is not a review of a pull request: only a role that reads a pull request is claimed`);
  const had=claimOf(t0.id);
  if(had&&had.completed_at===null&&t0.state==='open'){
   if(had.token===a.token&&had.head===a.head)return {task:String(t0.id),head:had.head,login:had.login,already:true};
   throw new Refused('invalid',`Task ${t0.id} is claimed already, by ${had.token} (${had.login}) at ${had.head.slice(0,12)}`);
  }
  if(t0.state!=='open'&&!recoverable(t0))throw new Refused('invalid',`Task ${t0.id} is ${t0.state}: only an open review, or a cancelled one that never ran and nothing replaced, is claimed`);
  if(a.head!==t0.ref)throw new Refused('stale',`Task ${t0.id} is for ${t0.ref.slice(0,12)}, not ${a.head.slice(0,12)}: claim it at its own head`);
  const pr=await pull(t0.repo,t0.number);
  if(!pr.open)throw new Refused('invalid',`${t0.repo}#${t0.number} is not open`);
  if(sameLogin(pr.author,login))throw new Refused('denied',`${t0.repo}#${t0.number} was opened by ${pr.author}, the GitHub account of this lead token: the lead never reviews its own pull request`);
  if(pr.head!==a.head)throw new Refused('stale',`${t0.repo}#${t0.number} is at ${pr.head.slice(0,12)} on GitHub, not ${a.head.slice(0,12)}: the review is for its live head`);
  return store.write(emit=>{
   // Read again in the write: a node may have taken it, or it moved, while GitHub was asked.
   const t=coord.task(t0.id)!;
   if(t.ref!==a.head)throw new Refused('stale',`Task ${t.id} is for ${t.ref.slice(0,12)} now`);
   const item=db.get<{head:string|null}>('item',{repo:ci(t.repo),number:t.number},{cols:['head']});
   if(item?.head&&item.head!==a.head)throw new Refused('stale',`${t.repo}#${t.number} moved to ${item.head.slice(0,12)}`);
   const recovered=t.state!=='open';
   if(recovered&&!recoverable(t))throw new Refused('invalid',`Task ${t.id} is ${t.state}`);
   if(t.state==='open'&&claimOf(t.id))throw new Refused('invalid',`Task ${t.id} is claimed already`);
   // Independence: a node of another account that would take it runs Kinetic's own review, busy or draining as it may be.
   // Only a wait on the author's nodes is the lead's to take over, not a toolchain or project shortage.
   const {others,excluded}=exclusion(coord,t,countedNodes(db));
   if(others.length)throw new Refused('invalid',`Task ${t.id} waits for ${others.map(n=>n.name??n.pin).join(', ')}, a node of another account than the author's that takes it: Kinetic reviews it there`);
   if(!excluded.length)throw new Refused('invalid',`No node of ${t.repo}#${t.number}'s author would take task ${t.id} either: it waits for a compatible node (no-eligible-node), not on the author's exclusion`);
   if(recovered){
    if(db.exists('task',{repo:ci(t.repo),number:t.number,role:t.role,state:'open',parent:null}))throw new Refused('invalid',`${t.repo}#${t.number} has a live ${t.role} task already`);
    coord.reopen(t.id);
   }
   db.insert('review_claim',{task:t.id,repo:t.repo,number:t.number,role:t.role,head:a.head,token:a.token,login,at:store.now(),recovered:recovered?1:0},{or:'replace'});
   emit('review.claimed',String(t.id),{task:String(t.id),repo:t.repo,number:t.number,role:t.role,head:a.head,by:a.token,login,...recovered?{recovered:true}:{}});
   const room=itemRoom(t.repo,t.number);
   createRoom(emit,store,room,false);
   emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],task:t.id,
    text:`The lead (${a.token}, ${login}) claimed the ${t.role} of task ${t.id} at ${a.head.slice(0,12)}${recovered?' (it was cancelled before it ever ran)':''}: no node is given it, and it is done with an independent GitHub review at this head (review_complete).`},false);
   return {task:String(t.id),head:a.head,login,...recovered?{recovered:true}:{},prior_findings:priorFindings(db,t.repo,t.number,t.role,a.head)};
  });
 }

 async function complete(a:{task:number,review_id:number,token:string,dispositions?:{task:string,outcome:Outcome,why:string}[]}){
  const login=loginOf(a.token);
  const t0=coord.task(a.task);
  if(!t0)throw new Refused('not-found',`No task ${a.task}`);
  const c0=claimOf(t0.id);
  if(c0?.completed_at!=null&&c0.review_id===a.review_id&&t0.state==='done')return {task:String(t0.id),state:'done',verdict:t0.verdict,already:true};
  if(t0.state!=='open')throw new Refused('invalid',`Task ${t0.id} is ${t0.state}: nothing to complete`);
  if(!c0)throw new Refused('invalid',`Task ${t0.id} is not claimed: review_claim it first`);
  if(c0.token!==a.token||!sameLogin(c0.login,login))throw new Refused('denied',`Task ${t0.id} was claimed by ${c0.token} (${c0.login}): only that lead completes it`);
  const pr=await pull(t0.repo,t0.number);
  if(!pr.open)throw new Refused('invalid',`${t0.repo}#${t0.number} is not open`);
  if(pr.head!==c0.head||t0.ref!==c0.head)throw new Refused('stale',`${t0.repo}#${t0.number} moved to ${pr.head.slice(0,12)} since the claim at ${c0.head.slice(0,12)}: a review of the new head is a new task`);
  const got=await o.items().call(t0.repo,'GET',`/pulls/${t0.number}/reviews/${a.review_id}`);
  const r=got.status===200?record(got.body):null;
  if(!r||r.id!==a.review_id||typeof r.user?.login!=='string')throw new Refused('not-found',`No review ${a.review_id} on ${t0.repo}#${t0.number} (GitHub answered ${got.status})`);
  const reviewer=r.user.login as string,state=String(r.state??'').toUpperCase();
  if(sameLogin(reviewer,pr.author)||(pr.authorId!==null&&r.user.id===pr.authorId))
   throw new Refused('denied',`Review ${a.review_id} is by ${reviewer}, who opened ${t0.repo}#${t0.number}: a self-review counts for nothing`);
  if(state!=='APPROVED'&&state!=='CHANGES_REQUESTED')
   throw new Refused('invalid',`Review ${a.review_id} is ${state||'of no known state'}: only a submitted APPROVED or CHANGES_REQUESTED review is a verdict (a comment, a pending or a dismissed review is not)`);
  if(typeof r.submitted_at!=='string'||!r.submitted_at)throw new Refused('invalid',`Review ${a.review_id} is not submitted`);
  if(r.commit_id!==pr.head)throw new Refused('stale',`Review ${a.review_id} is of ${String(r.commit_id??'no commit').slice(0,12)}, not of the live head ${pr.head.slice(0,12)}`);
  // Independent of the author, and either the lead's own or a maintainer's of the repository.
  if(!sameLogin(reviewer,login)){
   const p=await o.items().call(t0.repo,'GET',`/collaborators/${encodeURIComponent(reviewer)}/permission`);
   const b=p.status===200?record(p.body):null,role=String(b?.role_name??''),perm=String(b?.permission??'');
   if(!(perm==='admin'||role==='admin'||role==='maintain'))
    throw new Refused('denied',`Review ${a.review_id} is by ${reviewer}, who is neither this lead's GitHub account (${login}) nor a maintainer of ${t0.repo} (GitHub says ${role||perm||`nothing: ${p.status}`})`);
  }
  const body=typeof r.body==='string'?r.body:'',verdict=state==='APPROVED'?'approve' as const:'changes' as const;
  // Evidence: what the review says it checked. Each earlier finding of the role, disposed of in the review or by the lead here.
  if(verdict==='approve'&&!body.trim())throw new Refused('invalid',`Review ${a.review_id} approves with no text: an approval says what was checked, and disposes of each earlier finding`);
  const prior=priorFindings(db,t0.repo,t0.number,t0.role,pr.head);
  const said=new Map(dispositionsOf(body).map(d=>[d.source,d]));
  const lead=new Map((a.dispositions??[]).map(d=>[String(Number(d.task)),{source:String(Number(d.task)),outcome:d.outcome,why:d.why}]));
  const items=prior.map(p=>{
   const x=said.get(p.task),y=lead.get(p.task);
   // Either one saying outstanding keeps it outstanding: the lead never overrides the reviewer.
   const d=x?.outcome==='outstanding'||!y?x:y;
   return {prior:p,d:d??null};
  });
  if(verdict==='approve'){
   const missing=items.filter(i=>!i.d).map(i=>i.prior.task),open=items.filter(i=>i.d?.outcome==='outstanding').map(i=>i.prior.task);
   if(open.length)throw new Refused('invalid',`Review ${a.review_id} approves while ${open.map(t=>`task ${t}`).join(', ')} ${open.length===1?'is':'are'} outstanding: an approval with an outstanding finding is no approval`);
   if(missing.length)throw new Refused('invalid',`Earlier findings of ${t0.role} have no disposition: ${missing.map(t=>`task ${t}`).join(', ')}. Each needs DISPOSITION: <task> addressed|obsolete — why, in the review or in dispositions`);
  }
  const url=typeof r.html_url==='string'?r.html_url:githubUrl(db,t0.repo,`/pull/${t0.number}#pullrequestreview-${a.review_id}`);
  const lines=items.filter(i=>i.d).map(i=>`DISPOSITION: ${i.prior.task} ${i.d!.outcome} — ${i.d!.why||'(no reason given)'}${lead.has(i.prior.task)&&i.d===lead.get(i.prior.task)?` (said by the lead, ${login})`:''}`);
  // The review's text, quoted so none of its lines reads as a verdict or a disposition of this result.
  const quoted=body.trim()?body.trim().slice(0,6000).split('\n').map(l=>`| ${l}`):['| (no text)'];
  const output=[`Independent review by ${reviewer} on GitHub (${state}, review ${a.review_id}, at ${pr.head}), attached to task ${t0.id} by the lead ${a.token} (${login}) because only the pull request author's nodes could run it: ${url}`,
   '',`CHECKED: GitHub review ${a.review_id} by ${reviewer} at ${pr.head}`,'',...quoted,...lines.length?['',...lines]:[],'',`VERDICT: ${verdict}`].join('\n');
  return store.write(emit=>{
   const t=coord.task(t0.id)!,c=claimOf(t.id);
   if(t.state!=='open'||!c||c.token!==a.token||c.completed_at!==null||c.head!==pr.head||t.ref!==pr.head)throw new Refused('stale',`Task ${t.id} changed while GitHub was asked (${t.state}): nothing was completed`);
   const item=db.get<{head:string|null}>('item',{repo:ci(t.repo),number:t.number},{cols:['head']});
   if(item?.head&&item.head!==pr.head)throw new Refused('stale',`${t.repo}#${t.number} moved to ${item.head.slice(0,12)}`);
   const now=store.now();
   db.update('review_claim',{task:t.id},{review_id:a.review_id,completed_at:now});
   db.update('task',{id:t.id},{state:'done',output,patch:'',omitted:null,ended_at:now,verdict,changed:0});
   const dispositions=items.filter(i=>i.d).map(i=>({source:i.prior.task,outcome:i.d!.outcome,why:i.d!.why}));
   emit('review.completed',String(t.id),{task:String(t.id),repo:t.repo,number:t.number,role:t.role,head:pr.head,by:a.token,login,
    review:{id:a.review_id,url,by:reviewer,state},verdict,dispositions});
   emit('task.done',String(t.id),{attempt:0,contributors:[],verdict,review:{id:a.review_id,url,by:reviewer}},true);
   if(dispositions.length)emit('task.dispositions',String(t.id),{task:String(t.id),role:t.role,repo:t.repo,number:t.number,head:pr.head,
    items:dispositions.map(d=>{
     const src=db.get<{role:string,repo:string,credit_selection:number|null}>('task',{id:Number(d.source)},{cols:['role','repo','credit_selection']});
     return {...d,counts:!!src&&src.credit_selection==null&&src.repo.toLowerCase()===t.repo.toLowerCase()&&!roleExists(db,src.role,t.repo)&&carriedTo(src.role)===t.role};
    })},false);
   createRoom(emit,store,itemRoom(t.repo,t.number),false);
   emit('room.message',itemRoom(t.repo,t.number),{from:{kind:'brain',name:'hub'},kind:'note',mentions:[],task:t.id,
    text:`Task ${t.id} (${t.role}) is done with ${reviewer}'s GitHub review ${a.review_id} (${state}) at ${pr.head.slice(0,12)}, attached by the lead: ${url}. VERDICT: ${verdict}.`},false);
   return {task:String(t.id),state:'done',verdict,review:{id:a.review_id,url,by:reviewer},dispositions};
  });
 }
 return {claim,complete,claimOf};
}
export type ReviewClaims=ReturnType<typeof reviewClaims>;
