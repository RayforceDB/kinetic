import {createHash,randomBytes} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import {effortRank,isAgent,isEffort,isRepo,isRequires,isRoleName,isTier,limits,mainModel,PROTOCOL,runsNeeds,tierRank,unmet,type AgentDetail,type Effort,type Offer,type RunNeeds,type Tier,type Tools,type JournalEntry,type Kind,type TaskAssign,type TaskCheckpoint,type TaskDone,type TaskFail,type TaskJournal,type TaskYield,type TaskUsage,type TaskSpawn,type TaskHandoff,check,spawnLimits} from '../shared/bus';
import {createRoom,ensureRoom,itemOf,itemRoom,projectRoom,roomOfTask,taskRoom} from './rooms';
import {latestRevision,publishedWriter,revise,reviewsDraft,revisionAt,startFrom,type Refresh} from './drafts';
import {acceptanceSaid,evidenceSaid,triageOf} from './quality';
import {kindOf} from './catalog';
import {isPaused,pausedRepos} from './registry';
import {LEAD_WIRE,REQUIREMENTS as REQ} from '../shared/bus';
import {tokenSender} from './tokens';
import type {Emit,HubEvent,Store} from './store';
import {isContext,renderContext,type ContextEntry} from '../shared/context';

// The coordinator: tasks, attempts, roles and nodes as one state machine over
// the event log. Every change is a store.write, so its events commit with it.
// Nothing here waits or polls: pump() hands open tasks to free agents and is
// called whenever an event could have made an assignment possible.

// GitHub receipts belong to the task, not to a later result after task_reopen.
export const redoneSQL=`EXISTS (SELECT 1 FROM event WHERE subject=CAST(task.id AS TEXT)
 AND type='task.reopened' AND json_extract(data,'$.from')='done')`;
export const maxFailures=3;
export type TaskState='open'|'assigned'|'waiting'|'done'|'superseded'|'abandoned'|'cancelled';
export type Task={id:number,repo:string,kind:Kind,number:number,ref:string,base:string|null,target:string|null,role:string,title:string,body:string|null,
 author_id:number|null,state:TaskState,priority:number,failures:number,attempts:number,patch:string,output:string|null,
 comment_url:string|null,pull_url:string|null,published_at:number|null,publish_tries:number,publish_error:string|null,created_at:number,ended_at:number|null,compacted:number,
 parent:number|null,depth:number,prompt:string|null,budget_tokens:number|null,instructions:string|null,
 merged_at:number|null,closed_at:number|null,review_state:string|null,checks:string|null,requires:string|null,stale_at:number|null,verdict?:Verdict|null,changed?:number,
 // A subtask's own model tier and effort (task_spawn), raising its role's; null on others.
 model?:string|null,effort?:string|null,
 correction_sha?:string|null,correction?:'pending'|'pushed'|'skipped'|null,corrected_at?:number|null,scope?:string|null,
 // An issue task's draft (drafts.ts) and the revision it starts from (a writer) or reviews; why it was given.
 draft?:number|null,draft_rev?:number|null,why?:string|null,
 // Who opened it (HUB.md, Giving work to agents): lead, operator or maintainer, rule, or label-legacy (a
 // kinetic label before 1.5.0); null for tasks that ended before origins were kept. context: the
 // referenced work its coordinator attached (JSON, ContextEntry[]); scope_given: partial or fix, said with item_give.
 origin?:Origin|null,context?:string|null,scope_given?:'partial'|'fix'|null};
// hub: auto-fill opened it from the backlog (autofill.ts).
export type Origin='lead'|'operator'|'maintainer'|'rule'|'label-legacy'|'hub';
export const parseContext=(v:string|null|undefined):ContextEntry[]=>{if(!v)return [];try{const c=JSON.parse(v);return isContext(c)?c:[]}catch{return []}};
export type Verdict='approve'|'changes'|'comment';
// A result's verdict: its last nonblank line when it reads exactly VERDICT: approve, changes or comment
// (Markdown emphasis or a code span around it is fine, and so are a full stop or a parenthesis after the
// word, as in the prompt's own "VERDICT: approve (it can be merged as it is)"). A verdict quoted earlier in
// a report is not its verdict, except that a line asking for changes anywhere counts when the last line
// gives none (a signature after it, say): that fails closed. null when it gives none.
const lastVerdict=/^[*_`]*verdict[*_`]*[ \t]*:[*_`]*[ \t]*[*_`]*(approve|changes|comment)[*_`]*[ \t]*(?:[.!]|\([^()]*\))?[ \t]*[*_`]*$/i;
const asksChanges=/^[\s>*_`-]*verdict[*_`]*[ \t]*:[*_`]*[ \t]*[*_`]*changes\b/im;
export function verdictOf(output:string|null|undefined):Verdict|null{
 const text=output?.trimEnd()??'';
 const last=lastVerdict.exec(text.slice(text.lastIndexOf('\n')+1).trim());
 if(last)return last[1]!.toLowerCase() as Verdict;
 return asksChanges.test(text)?'changes':null;
}
export type Attempt={task:number,n:number,node:string,account:number|null,login:string|null,assigned_at:number,ended_at:number|null,
 outcome:'done'|'yield'|'lost'|'failed'|'cancelled'|'handoff'|null,reason:string|null,entries:number,checkpoint:number,input_tokens:number,output_tokens:number,cost_usd:number,agent?:string|null,models?:string|null,
 // What its node ran it with (task.usage): the model's tier, the effort applied, or one asked for its CLI has no option for.
 tier?:string|null,effort?:string|null,effort_unsupported?:string|null};
export type Opening={repo:string,kind:Kind,number:number,ref:string,base?:string|null,target?:string|null,role:string,title:string,body?:string|null,authorId?:number|null,
 // Who asks (default rule), and what the task is given with when it opens: context and scope (item_give).
 origin?:Origin,context?:ContextEntry[],scope?:'partial'|'fix',
 // A round that brings an issue's draft up to its base branch (pipeline.ts): where its writer starts.
 refresh?:Refresh};
// Why a paused project refuses new work.
export const pausedText=(repo:string)=>`${repo} is paused on this hub: Kinetic takes in no new work there until an operator turns it on`;
export class Refused extends Error{constructor(readonly code:'denied'|'stale'|'invalid'|'not-found',message:string){super(message)}}

export const hashToken=(token:string)=>createHash('sha256').update(token).digest('hex');
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
// At most `max` UTF-8 bytes, never splitting a character.
export const clip=(text:string,max:number)=>{
 if(Buffer.byteLength(text)<=max)return text;
 let out=Buffer.from(text).subarray(0,max).toString('utf8');
 while(Buffer.byteLength(out)>max||out.endsWith('\uFFFD'))out=out.slice(0,-1);
 return out;
};
const live="state IN ('open','assigned','waiting')";
type By={login:string}|{token:string,scope:string};
// Who a note to a working agent is from, as rooms.ts records a post: a person, the hub, or a token with its
// scope and (a lead's) GitHub login as they are now. The hub's own changes (rules, retros) name no real token
// and keep the scope they were given.
function noteFrom(db:Database,by?:By):Record<string,unknown>{
 if(!by)return {kind:LEAD_WIRE,name:'hub'};
 if('login' in by)return {kind:'person',login:by.login};
 const t=tokenSender(db,by.token);
 const scope=t?.scope??(by.scope==='brain'||by.scope==='lead'?'lead':'operator');
 return {kind:LEAD_WIRE,name:by.token,scope,...t?.github?{github:t.github}:{}};
}
// Instructions as the hub keeps them: trimmed, at most limits.instructions bytes; blank is none.
function instructionsText(v:unknown):string{
 if(typeof v!=='string')throw new Refused('invalid','instructions are text');
 const text=v.trim();
 if(Buffer.byteLength(text)>limits.instructions)throw new Refused('invalid',`Instructions are at most ${limits.instructions} bytes`);
 return text;
}
// Whether a node may take a task: it chose the task's project (or all), its owner did not ask for the
// work, it has the toolchains the task requires (its own, or its role's: coordinator.needs), one of
// its ready agents runs the model tier and effort the task needs (its own, or its role's: coordinator.runNeeds),
// and, for a task that reviews a draft revision, it applies drafts (ready drafts: older nodes would take
// the revision's changes for the reviewer's own).
export const takes=(n:{chosen:'all'|string[],account:number|null,tools?:Tools|null,ready_agents?:readonly Offer[]|null,drafts?:boolean},t:{repo:string,author_id:number|null,needs?:readonly string[]|null,run?:RunNeeds|null,reviews?:boolean})=>
 (n.chosen==='all'||n.chosen.includes(t.repo.toLowerCase()))&&(n.account===null||n.account!==t.author_id)&&unmet(n.tools,t.needs).length===0&&runsNeeds(n.ready_agents,t.run)&&(!t.reviews||n.drafts===true);
// Review independence (HUB.md, Independence and evidence): of the nodes online that may take a review
// of a draft revision, the writer's node only when no other is among them. writer: the pin of the node
// whose attempt wrote the revision, or null. The pump and capacity both use it, so they agree.
export const reviewers=<N extends {pin:string}>(eligible:N[],writer:string|null):N[]=>
 writer!==null&&eligible.some(n=>n.pin!==writer)?eligible.filter(n=>n.pin!==writer):eligible;
// Whether a node said in ready that it applies drafts (detail.drafts).
export const draftsOf=(detail:string|null|undefined):boolean=>{try{return JSON.parse(detail||'{}')?.drafts===true}catch{return false}};
// Whether a node said in ready that it renders context and scope itself (detail.context, 1.5.0).
export const contextOf=(detail:string|null|undefined):boolean=>{try{return JSON.parse(detail||'{}')?.context===true}catch{return false}};
// The toolchains a node reported in ready (detail.tools), or null when it did not say.
export const toolsOf=(detail:string|null|undefined):Tools|null=>{try{const d=JSON.parse(detail||'{}');return d&&typeof d.tools==='object'&&d.tools&&!Array.isArray(d.tools)?d.tools as Tools:null}catch{return null}};
// The agents a node reported in ready (detail.agents_detail), or null when it did not say.
export const agentsOf=(detail:string|null|undefined):AgentDetail[]|null=>{try{const d=JSON.parse(detail||'{}');return d&&Array.isArray(d.agents_detail)?d.agents_detail as AgentDetail[]:null}catch{return null}};
// A model tier and effort as the hub keeps them (role, task columns): only known values count.
const runOf=(r:{model?:string|null,effort?:string|null}|null|undefined):RunNeeds=>({...isTier(r?.model)?{model:r!.model as Tier}:{},...isEffort(r?.effort)?{effort:r!.effort as Effort}:{}});
// requires as the hub keeps it: a JSON list, null for none.
const requiresJson=(v:readonly string[]|null|undefined)=>v&&v.length?JSON.stringify([...v]):null;
export const parseRequires=(v:string|null|undefined):string[]|null=>{if(!v)return null;try{const r=JSON.parse(v);return isRequires(r)?r:null}catch{return null}};
// The bytes of a task.assign frame.
export const frameBytes=(assign:TaskAssign)=>Buffer.byteLength(JSON.stringify({jsonrpc:'2.0',method:'task.assign',params:assign}));
// A task and every subtask under it.
const subtree=(id:string)=>`WITH RECURSIVE sub(id) AS (SELECT ${id} UNION ALL SELECT t.id FROM task t JOIN sub ON t.parent=sub.id) SELECT id FROM sub`;

export function coordinator(store:Store,origin?:string){
 const {db}=store;
 const task=(id:number)=>db.query<Task,[number]>('SELECT * FROM task WHERE id=?').get(id);
 // The head GitHub last said a pull request is at (item-events.ts), or null.
 const currentHead=(repo:string,number:number)=>db.query<{head:string|null},[string,number]>("SELECT head FROM item WHERE lower(repo)=lower(?) AND number=? AND kind='pr'").get(repo,number)?.head??null;
 const attempt=(id:number,n:number)=>db.query<Attempt,[number,number]>('SELECT * FROM attempt WHERE task=? AND n=?').get(id,n);
 // A role as a task in repo gets it: the project's own role of that name wins over the hub-wide one.
 // Without repo, only the hub-wide role.
 type RoleRow={name:string,project:string|null,prompt:string,version:number,updated_at:number,requires:string|null,model:string|null,effort:string|null};
 const roleCols="name,nullif(project,'') AS project,prompt,version,updated_at,requires,model,effort";
 const role=(name:string,repo?:string|null)=>db.query<RoleRow,[string,string]>(
  `SELECT ${roleCols} FROM role WHERE name=? AND (project='' OR lower(project)=lower(?)) ORDER BY project='' LIMIT 1`).get(name,repo??'');
 // Exactly the role of that scope ('' or null: hub-wide), without falling back.
 const roleIn=(name:string,project?:string|null)=>db.query<RoleRow,[string,string]>(`SELECT ${roleCols} FROM role WHERE name=? AND lower(project)=lower(?)`).get(name,project??'');
 // A project's name as the hub registered it, or null.
 const projectName=(repo:string)=>db.query<{full_name:string},[string]>('SELECT full_name FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo)?.full_name??null;

 // Who to credit: every account whose agent worked on the task, in the order they started.
 // Subtasks feed their parent, so whoever worked on one is credited on it as well.
 // Credit is per account: a handoff between agents of one owner adds none.
 const contributors=(id:number)=>db.query<{login:string,account:number},[number]>(`SELECT login,account FROM attempt
  WHERE task IN (${subtree('?')}) AND login IS NOT NULL AND account IS NOT NULL AND (outcome='done' OR entries>0 OR checkpoint>=0)
  GROUP BY account ORDER BY min(assigned_at)`).all(id);
 // Who to credit for a draft's revisions from < n <= to (publish.ts): a draft's patch is cumulative, so its
 // first publication credits every writer of revisions 1..n, and a later commit only those of the revisions
 // it adds since the last publication. A revision credits the attempts of its task up to the one that wrote
 // it (later attempts did not write it), as contributors does, and the subtasks' attempts that started
 // before it was recorded. Only writers' results become revisions (drafts.revise): a reviewer is never
 // credited here. One per account, in the order of the revisions, then of their start, then by login.
 const draftContributors=(draft:number,from:number,to:number)=>{
  const out=new Map<number,{login:string,account:number}>();
  for(const r of db.query<{login:string,account:number},[number,number,number]>(`WITH RECURSIVE
   rev AS (SELECT n,task,attempt,created_at FROM draft_revision WHERE draft=? AND n>? AND n<=?),
   sub(rev,id) AS (SELECT n,task FROM rev UNION ALL SELECT sub.rev,t.id FROM task t JOIN sub ON t.parent=sub.id)
   SELECT a.login,a.account FROM sub JOIN rev r ON r.n=sub.rev JOIN attempt a ON a.task=sub.id
   WHERE a.login IS NOT NULL AND a.account IS NOT NULL AND (a.outcome='done' OR a.entries>0 OR a.checkpoint>=0)
    AND CASE WHEN sub.id=r.task THEN a.n<=r.attempt ELSE a.assigned_at<=r.created_at END
   ORDER BY r.n,a.assigned_at,a.login,a.task,a.n`).all(draft,from,to))if(!out.has(r.account))out.set(r.account,r);
  return [...out.values()];
 };

 function end(emit:Emit,t:Task,a:Attempt,outcome:Exclude<Attempt['outcome'],null>,reason:string|null){
  db.run('UPDATE attempt SET outcome=?,reason=?,ended_at=? WHERE task=? AND n=?',[outcome,reason,store.now(),a.task,a.n]);
  if(outcome==='done')return;
  emit('task.released',String(t.id),{attempt:a.n,reason:outcome,...reason?{detail:reason.slice(0,500)}:{}},true);
  if(outcome==='cancelled')return;
  const failures=t.failures+(outcome==='failed'?1:0);
  if(failures>=maxFailures){
   db.run("UPDATE task SET state='abandoned',failures=?,ended_at=? WHERE id=?",[failures,store.now(),t.id]);
   emit('task.abandoned',String(t.id),{failures},true);
  }else db.run("UPDATE task SET state='open',failures=? WHERE id=?",[failures,t.id]);
 }

 // Ends a live task: its running attempt is released as cancelled.
 function stop(emit:Emit,t:Task,state:'cancelled'|'superseded',reason:string){
  // Subtasks serve their parent: they end with it.
  for(const c of db.query<Task,[number]>(`SELECT * FROM task WHERE parent=? AND ${live}`).all(t.id)){stop(emit,c,'cancelled',reason);emit('task.cancelled',String(c.id),{reason},true)}
  const a=db.query<Attempt,[number]>('SELECT * FROM attempt WHERE task=? AND outcome IS NULL').get(t.id);
  if(a)end(emit,t,a,'cancelled',reason);
  db.run('UPDATE task SET state=?,ended_at=? WHERE id=?',[state,store.now(),t.id]);
 }

 // The agent CLI an attempt ran with, the first time its node names it.
 function agentOf(a:Attempt,agent?:string){
  if(agent&&!a.agent){db.run('UPDATE attempt SET agent=? WHERE task=? AND n=? AND agent IS NULL',[agent,a.task,a.n]);a.agent=agent}
 }
 // The models an attempt ran on: cumulative like its usage, so each keeps the largest figure seen.
 function modelsOf(a:Attempt,m?:Record<string,number>):Record<string,number>|null{
  let old:Record<string,number>={};try{old=a.models?JSON.parse(a.models):{}}catch{}
  if(!m)return a.models?old:null;
  const out={...old};for(const [k,n] of Object.entries(m))out[k]=Math.max(out[k]??0,n);
  // Kept to 16 models, the most used.
  return Object.fromEntries(Object.entries(out).sort((x,y)=>y[1]-x[1]).slice(0,16));
 }
 function usageIn(emit:Emit,t:Task,a:Attempt,u:{input_tokens:number,output_tokens:number,cost_usd?:number,models?:Record<string,number>,tier?:Tier,effort?:Effort,effort_unsupported?:Effort}){
  const input=Math.max(a.input_tokens,u.input_tokens),output=Math.max(a.output_tokens,u.output_tokens),cost=Math.max(a.cost_usd,u.cost_usd??0);
  const models=modelsOf(a,u.models),json=models?JSON.stringify(models):null;
  // What it ran with: the node says it once it knows; the latest word stands (an effort applied and one
  // unsupported never both).
  // Only values this hub knows are kept (a newer node may name others; check lets them through so its usage counts).
  const ut=isTier(u.tier)?u.tier:undefined,ue=isEffort(u.effort)?u.effort:undefined,uu=isEffort(u.effort_unsupported)?u.effort_unsupported:undefined;
  const tier=ut??a.tier??null,applied=ue??(uu?null:a.effort??null),unsupported=uu??(ue?null:a.effort_unsupported??null);
  if(input===a.input_tokens&&output===a.output_tokens&&cost===a.cost_usd&&json===(a.models??null)&&tier===(a.tier??null)&&applied===(a.effort??null)&&unsupported===(a.effort_unsupported??null))return {changed:false};
  db.run('UPDATE attempt SET input_tokens=?,output_tokens=?,cost_usd=?,models=?,tier=?,effort=?,effort_unsupported=? WHERE task=? AND n=?',[input,output,cost,json,tier,applied,unsupported,t.id,a.n]);
  a.models=json;a.tier=tier;a.effort=applied;a.effort_unsupported=unsupported;
  emit('task.usage',String(t.id),{attempt:a.n,input_tokens:input,output_tokens:output,cost_usd:cost,...a.agent?{agent:a.agent}:{},...models?{models,model:mainModel(models)}:{},
   ...tier?{tier}:{},...applied?{effort:applied}:{},...unsupported?{effort_unsupported:unsupported}:{}},true);
  // A subtree over its budget stops: its live tasks are cancelled.
  for(const b of overBudget(t.id)){
   const node=task(b)!;
   if(['open','assigned','waiting'].includes(node.state)){stop(emit,node,'cancelled','over budget');emit('task.cancelled',String(b),{reason:'over budget'},true)}
   else for(const c of db.query<Task,[number]>(`SELECT * FROM task WHERE parent=? AND ${live}`).all(b)){stop(emit,c,'cancelled','over budget');emit('task.cancelled',String(c.id),{reason:'over budget'},true)}
  }
  return {changed:true};
 }

 const tokens=(id:number)=>db.query<{n:number},[number]>(`SELECT coalesce(sum(input_tokens+output_tokens),0) AS n FROM attempt WHERE task IN (${subtree('?')})`).get(id)!.n;
 // Tasks with a budget, from this one up through its parents, whose subtree has used more than it.
 function overBudget(id:number):number[]{
  const out:number[]=[];
  for(let t=task(id);t;t=t.parent!==null?task(t.parent):null)
   if(t.budget_tokens!==null&&tokens(t.id)>t.budget_tokens)out.push(t.id);
  return out;
 }

 function owned(pin:string,p:{task:string,attempt:number}){
  const id=/^\d{1,15}$/.test(p.task)?Number(p.task):NaN;
  const t=Number.isSafeInteger(id)?task(id):null,a=t?attempt(t.id,p.attempt):null;
  if(!t||!a||a.node!==pin)throw new Refused('denied','Not your attempt');
  return {t,a};
 }

 function assignTo(id:number,n:{pin:string,account:number|null,login:string|null}):TaskAssign|null{
  const made=store.write(emit=>{
   const fresh=task(id)!;
   if(fresh.state!=='open')return null;
   const k=fresh.attempts+1,token='kta_'+randomBytes(24).toString('base64url');
   db.run('INSERT INTO attempt (task,n,node,account,login,assigned_at,token) VALUES (?,?,?,?,?,?,?)',[id,k,n.pin,n.account,n.login,store.now(),hashToken(token)]);
   db.run("UPDATE task SET state='assigned',attempts=? WHERE id=?",[k,id]);
   emit('task.assigned',String(id),{attempt:k,node:n.pin,account:n.account});
   // The public side of an assignment, for the board: whose agent took it, never which node.
   emit('task.started',String(id),{attempt:k,login:n.login},true);
   return {k,token};
  });
  if(!made)return null;
  const assign=api.assignment(id,made.k,made.token);
  if(frameBytes(assign)<=limits.frame-1024)return assign;
  // Even without its journal it is more than one bus frame (a draft revision and the task's own work):
  // it can never be sent, so the task ends here with the reason rather than going round the queue.
  store.write(emit=>{
   const t=task(id)!,a=attempt(id,made.k)!;
   const reason=`The task cannot be sent to a node: with ${assign.draft?.patch?`draft revision ${assign.draft.revision} and `:''}its work it is ${frameBytes(assign)} bytes, more than one bus frame (${limits.frame})`;
   db.run("UPDATE attempt SET outcome='failed',reason=?,ended_at=? WHERE task=? AND n=?",[reason,store.now(),id,a.n]);
   emit('task.released',String(id),{attempt:a.n,reason:'failed',detail:reason},true);
   db.run("UPDATE task SET state='abandoned',failures=?,ended_at=? WHERE id=?",[t.failures+1,store.now(),id]);
   emit('task.abandoned',String(id),{failures:t.failures+1,reason:'too-large'},true);
   hubNote(emit,roomOfTask(db,id),reason+'.',id);
  });
  return null;
 }
 const nodeRow=(pin:string)=>db.query<{pin:string,account:number|null,login:string|null,agents:number,projects:string,online:number,detail:string},[string]>('SELECT * FROM node WHERE pin=? AND hold=0').get(pin);
 // How many agents the online nodes offer, as a public event when it changes (node.* events are private).
 let capacity:{agents:number,nodes:number}|null=null;
 function capacityIn(emit:Emit){
  const c=db.query<{agents:number,nodes:number},[]>('SELECT coalesce(sum(agents),0) AS agents,COUNT(*) AS nodes FROM node WHERE online=1').get()!;
  if(capacity&&capacity.agents===c.agents&&capacity.nodes===c.nodes)return;
  capacity=c;
  emit('hub.capacity','hub',c,true);
 }
 // A note from the hub in a task's room; in an item's room it carries the task it is about.
 const hubNote=(emit:Emit,room:string,text:string,task?:number)=>emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text,mentions:[],...task!==undefined&&itemOf(room)?{task}:{}},false);
 // The attempt that wrote a draft revision: its node and agent CLI, or null.
 const writerOf=(draft:number,n:number)=>{
  const r=revisionAt(db,draft,n);
  return r?db.query<{node:string,agent:string|null},[number,number]>('SELECT node,agent FROM attempt WHERE task=? AND n=?').get(r.task,r.attempt)??null:null;
 };
 // A writer that continues a draft from its latest revision: who wrote that revision (continuity).
 const continues=(t:Task)=>{
  if(t.parent!==null||t.kind!=='issue'||t.draft==null||!t.draft_rev||reviewsDraft(t))return null;
  const last=latestRevision(db,t.draft);
  return last&&last.n===t.draft_rev?writerOf(t.draft,last.n):null;
 };
 // Why a task exists (task.why): the lead's reason (item_give), or a rule's trigger. Shown in its room.
 function explainIn(emit:Emit,id:number,why:string,by?:By){
  db.run('UPDATE task SET why=? WHERE id=?',[why,id]);
  emit('task.why',String(id),{why,...by?{by}:{}},false);
  hubNote(emit,roomOfTask(db,id),`Why this task: ${why}`,id);
 }

 const requiresArg=(v:unknown)=>{if(!isRequires(v))throw new Refused('invalid',`requires is a list of at most 8 of ${Object.keys(REQ).join(', ')}, or pkg:NAME (a Debian package)`);return v};
 const api={
  task,attempt,role,roleIn,contributors,draftContributors,
  // The node whose attempt wrote the draft revision a review task reviews, or null (not a draft review).
  reviewWriter:(t:Task):string|null=>reviewsDraft(t)?writerOf(t.draft!,t.draft_rev!)?.node??null:null,
  // What a task needs on a node: its own requires, else its role's, else nothing.
  needs(t:{requires:string|null,role:string,repo:string}):string[]{return parseRequires(t.requires)??parseRequires(role(t.role,t.repo)?.requires)??[]},
  // The model tier and effort a task runs with at least: its role's, raised by its own (a subtask's) where
  // that asks for more. A subtask never weakens its role: a cheaper run is a cheaper role.
  runNeeds(t:{model?:string|null,effort?:string|null,role:string,repo:string},r=role(t.role,t.repo)):RunNeeds{
   const own=runOf(t),its=runOf(r);
   const model=own.model&&its.model?(tierRank(own.model)>=tierRank(its.model)?own.model:its.model):own.model??its.model;
   const effort=own.effort&&its.effort?(effortRank(own.effort)>=effortRank(its.effort)?own.effort:its.effort):own.effort??its.effort;
   return {...model?{model}:{},...effort?{effort}:{}};
  },
  // Every role, hub-wide first, then each project's; or those a project's tasks may use.
  roles:(repo?:string)=>db.query<RoleRow,[string|null]>(`SELECT ${roleCols} FROM role WHERE ?1 IS NULL OR project='' OR lower(project)=lower(?1) ORDER BY name,project`).all(repo??null),
  // by: who changed it (a person on the board, or a token), kept in the event for the role's history.
  // project: the repository the role belongs to; omitted, the role is the hub's.
  // requires: what its tasks need on a node by default; undefined keeps what it had, [] clears it.
  // run: the model tier and effort its tasks run with at least; a field undefined keeps it, null clears it.
  defineRole(name:string,prompt:string,by?:{login:string}|{token:string,scope:string},project?:string|null,requires?:string[],run:{model?:Tier|null,effort?:Effort|null}={}){
   if(requires!==undefined)requiresArg(requires);
   if(run.model!=null&&!isTier(run.model))throw new Refused('invalid','model is a tier: fast, standard or strong');
   if(run.effort!=null&&!isEffort(run.effort))throw new Refused('invalid','effort is low, medium, high, xhigh or max');
   if(!isRoleName(name))throw new Refused('invalid','Role names are lowercase letters, digits and dashes, starting with a letter, at most 32');
   if(!prompt.trim()||Buffer.byteLength(prompt)>limits.prompt)throw new Refused('invalid',`A prompt is 1 to ${limits.prompt} bytes`);
   let scope='';
   if(project){
    if(!isRepo(project))throw new Refused('invalid','project is a repository, OWNER/NAME');
    const known=projectName(project);
    if(!known)throw new Refused('invalid',`${project} is not a project on this hub`);
    scope=known;
   }
   return store.write(emit=>{
    const had=roleIn(name,scope),version=(had?.version??0)+1;
    const req=requires!==undefined?requiresJson(requires):had?.requires??null;
    const model=run.model!==undefined?run.model:had?.model??null,effort=run.effort!==undefined?run.effort:had?.effort??null;
    db.run('INSERT INTO role (name,project,prompt,version,updated_at,requires,model,effort) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT (name,project) DO UPDATE SET prompt=excluded.prompt,version=excluded.version,updated_at=excluded.updated_at,requires=excluded.requires,model=excluded.model,effort=excluded.effort',[name,scope,prompt,version,store.now(),req,model,effort]);
    emit('role.defined',name,{prompt,version,...scope?{project:scope}:{},...req?{requires:JSON.parse(req)}:{},...model?{model}:{},...effort?{effort}:{},...by?{by}:{}});
    return version;
   });
  },
  removeRole(name:string,by?:{login:string}|{token:string,scope:string},project?:string|null){
   return store.write(emit=>{
    const r=roleIn(name,project??'');
    if(!r)return false;
    const scope=r.project??'';
    // Live tasks that use this very role: in its project, or (hub-wide) in projects without their own.
    const using=scope?db.query(`SELECT 1 FROM task WHERE role=? AND lower(repo)=lower(?) AND ${live}`).get(name,scope)
     :db.query(`SELECT 1 FROM task t WHERE role=?1 AND ${live} AND NOT EXISTS (SELECT 1 FROM role r WHERE r.name=?1 AND r.project<>'' AND lower(r.project)=lower(t.repo))`).get(name);
    if(using)throw new Refused('invalid',`Role ${name}${scope?` of ${scope}`:''} has open tasks; cancel them first`);
    db.run('DELETE FROM role WHERE name=? AND project=?',[name,scope]);
    emit('role.removed',name,{...scope?{project:scope}:{},...by?{by}:{}});
    return true;
   });
  },
  // Pull requests Kinetic opened for its tasks: the tasks whose pull_url is repo's pull request number.
  currentHead,
  tasksForPull:(repo:string,number:number)=>db.query<Task,[string,string]>("SELECT * FROM task WHERE lower(repo)=lower(?) AND parent IS NULL AND pull_url LIKE ? ORDER BY id").all(repo,`%/pull/${number}`)
   .filter(t=>t.pull_url!.toLowerCase()===`https://github.com/${repo.toLowerCase()}/pull/${number}`),

  // Opens a task, or returns the live one for the same item, role and ref. A
  // pull request's live task at another head is superseded by the new one.
  open(o:Opening):{id:number,created:boolean}{
   if(!isRepo(o.repo)||!Number.isSafeInteger(o.number)||o.number<1||!o.ref||o.ref.length>256||(o.base!=null&&o.base.length>256))throw new Refused('invalid','Invalid task');
   // A paused project takes in no new work (HUB.md, Projects on and off); intake checks first, this is the last word.
   if(isPaused(db,o.repo))throw new Refused('invalid',pausedText(o.repo));
   return store.write(emit=>{
    // A writer on a draft's pull request continues the draft on its issue (drafts.ts).
    const onIssue=publishedWriter(db,o);
    if(onIssue)o={...onIssue,role:o.role,...o.refresh?{refresh:o.refresh}:{}};
    // An issue with a draft (drafts.ts): a writer continues it from its latest revision, on its base
    // commit; any other role reviews that revision, so a live one for an older revision is superseded.
    const from=startFrom(db,o);
    if(from)o={...o,ref:from.ref};
    const old=db.query<Task,[string,number,string]>(`SELECT * FROM task WHERE lower(repo)=lower(?) AND number=? AND role=? AND ${live} AND parent IS NULL`).get(o.repo,o.number,o.role);
    // A writer at work on this revision is the one writer, also one that started on the newer base the draft moves to.
    if(old&&from?.writer&&old.draft===from.draft&&old.draft_rev===from.rev)return {id:old.id,created:false};
    if(old&&old.ref===o.ref&&(!from||from.writer||(old.draft===from.draft&&old.draft_rev===from.rev)))return {id:old.id,created:false};
    // Heads only move forward (item-events.ts, keep): an opening for a head the pull request has moved
    // past never supersedes the live work, and opens nothing.
    const head=o.kind==='pr'?currentHead(o.repo,o.number):null;
    if(head&&head!==o.ref){
     if(old)return {id:old.id,created:false};
     throw new Refused('stale',`${o.repo}#${o.number} is at ${head.slice(0,12)} now, not ${o.ref.slice(0,12)}`);
    }
    if(old)stop(emit,old,'superseded','superseded');
    const title=clip(o.title,1024)||`${o.repo}#${o.number}`,body=o.body==null?null:clip(o.body,60*1024);
    const {id}=db.query<{id:number},any[]>(`INSERT INTO task (repo,kind,number,ref,base,target,role,title,body,author_id,state,created_at,origin,context,scope_given)
     VALUES (?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?) RETURNING id`).get(o.repo,o.kind,o.number,o.ref,o.base??null,o.target??null,o.role,title,body,o.authorId??null,store.now(),
     o.origin??'rule',o.context?.length?JSON.stringify(o.context):null,o.scope??null)!;
    if(from)db.run('UPDATE task SET draft=?,draft_rev=?,patch=? WHERE id=?',[from.draft,from.rev,from.writer?from.patch:'',id]);
    if(from?.refresh)db.run('UPDATE draft SET refresh_task=? WHERE id=?',[id,from.draft]);
    emit('task.opened',String(id),{repo:o.repo,kind:o.kind,number:o.number,ref:o.ref,...o.base?{base:o.base}:{},role:o.role,title,origin:o.origin??'rule',...from?{draft:from.draft,revision:from.rev}:{}},true);
    if(o.context?.length||o.scope)emit('task.context',String(id),{context:o.context??[],...o.scope?{scope:o.scope}:{}},false);
    if(old)emit('task.superseded',String(old.id),{by:String(id)},true);
    ensureRoom(emit,store,{id,repo:o.repo,number:o.number,parent:null});
    // Why it was given (item_give from the lead), kept until the webhook opened it.
    const why=db.query<{why:string},[string,number,string]>('SELECT why FROM pending_why WHERE repo=lower(?) AND number=? AND role=?').get(o.repo,o.number,o.role)?.why;
    if(why){db.run('DELETE FROM pending_why WHERE repo=lower(?) AND number=? AND role=?',[o.repo,o.number,o.role]);explainIn(emit,id,why)}
    // A priority the lead asked for when it gave the item (item_give), or the one the superseded task had.
    const pending=db.query<{priority:number},[string,number,string]>('SELECT priority FROM pending_priority WHERE repo=lower(?) AND number=? AND role=?').get(o.repo,o.number,o.role);
    const priority=pending?.priority??(old&&old.priority!==0?old.priority:null);
    if(pending)db.run('DELETE FROM pending_priority WHERE repo=lower(?) AND number=? AND role=?',[o.repo,o.number,o.role]);
    if(priority!==null){
     db.run('UPDATE task SET priority=? WHERE id=?',[priority,id]);
     emit('task.prioritized',String(id),{priority},true);
    }
    // Requirements the lead gave with the item (item_give), or those the superseded task had.
    const req=db.query<{requires:string},[string,number,string]>('SELECT requires FROM pending_requires WHERE repo=lower(?) AND number=? AND role=?').get(o.repo,o.number,o.role);
    const requires=req?.requires??old?.requires??null;
    if(req)db.run('DELETE FROM pending_requires WHERE repo=lower(?) AND number=? AND role=?',[o.repo,o.number,o.role]);
    if(requires){
     db.run('UPDATE task SET requires=? WHERE id=?',[requires,id]);
     emit('task.required',String(id),{requires:JSON.parse(requires)},true);
    }
    // Instructions the lead gave with the item (item_give), or those the superseded task had.
    const asked=db.query<{instructions:string},[string,number,string]>('SELECT instructions FROM pending_instructions WHERE repo=lower(?) AND number=? AND role=?').get(o.repo,o.number,o.role);
    const instructions=asked?.instructions??old?.instructions??null;
    if(asked)db.run('DELETE FROM pending_instructions WHERE repo=lower(?) AND number=? AND role=?',[o.repo,o.number,o.role]);
    if(instructions){
     db.run('UPDATE task SET instructions=? WHERE id=?',[instructions,id]);
     emit('task.instructed',String(id),{instructions,length:Buffer.byteLength(instructions),append:false,...asked?{pending:true}:{from:String(old!.id)}});
    }
    return {id,created:true};
   });
  },
  // Ends every live task of an item (all roles, or one), for example when it closes. A retrospective
  // (retro.ts) looks back at an item that ended, so its closing leaves it running; only naming the role ends it.
  cancelItem(repo:string,number:number,reason:string,roleName?:string){
   return store.write(emit=>{
    const rows=db.query<Task,[string,number]>(`SELECT * FROM task WHERE lower(repo)=lower(?) AND number=? AND ${live}`).all(repo,number).filter(t=>roleName?t.role===roleName:t.role!=='retro');
    for(const t of rows){stop(emit,t,'cancelled',reason);emit('task.cancelled',String(t.id),{reason},true)}
    return rows.length;
   });
  },
  liveTasks:(repo:string,number:number)=>db.query<Task,[string,number]>(`SELECT * FROM task WHERE lower(repo)=lower(?) AND number=? AND ${live} AND parent IS NULL`).all(repo,number),
  cancel(id:number,reason:string){
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is ${t.state}`);
    stop(emit,t,'cancelled',reason);emit('task.cancelled',String(id),{reason},true);
   });
  },
  reopen(id:number){
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is already ${t.state}`);
    if(t.parent===null&&db.query(`SELECT 1 FROM task WHERE lower(repo)=lower(?) AND number=? AND role=? AND ${live} AND parent IS NULL`).get(t.repo,t.number,t.role))
     throw new Refused('invalid',`${t.repo}#${t.number} already has a live ${t.role} task`);
    // The earlier result's verdict and changed are not the next one's (prs.ts); task.done sets them again.
    db.run("UPDATE task SET state='open',failures=0,ended_at=NULL,verdict=NULL,changed=0 WHERE id=?",[id]);
    emit('task.reopened',String(id),{from:t.state},true);
   });
  },
  // A priority for the task the item's next webhook opens with this role; replaces an earlier one.
  pendPriority(repo:string,number:number,roleName:string,priority:number){
   if(!Number.isSafeInteger(priority)||Math.abs(priority)>1_000_000)throw new Refused('invalid','Priority is a whole number');
   db.run('INSERT INTO pending_priority (repo,number,role,priority,created_at) VALUES (lower(?),?,?,?,?) ON CONFLICT (repo,number,role) DO UPDATE SET priority=excluded.priority,created_at=excluded.created_at',
    [repo,number,roleName,priority,store.now()]);
  },
  // What the task the item's next webhook opens with this role needs on a node; replaces earlier ones ([] drops them).
  pendRequires(repo:string,number:number,roleName:string,requires:string[]){
   requiresArg(requires);
   if(!requires.length){api.dropPendingRequires(repo,number,roleName);return}
   db.run('INSERT INTO pending_requires (repo,number,role,requires,created_at) VALUES (lower(?),?,?,?,?) ON CONFLICT (repo,number,role) DO UPDATE SET requires=excluded.requires,created_at=excluded.created_at',
    [repo,number,roleName,requiresJson(requires),store.now()]);
  },
  dropPendingRequires:(repo:string,number:number,roleName?:string)=>db.run('DELETE FROM pending_requires WHERE repo=lower(?) AND number=? AND (?3 IS NULL OR role=?3)',[repo,number,roleName??null]).changes,
  // What one live task needs on a node, replacing what it had ([] clears it: the role's default applies).
  // Only nodes with those toolchains get it from then on; a running attempt goes on.
  require(id:number,requires:string[],by?:By){
   requiresArg(requires);
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is ${t.state}; requires is for live tasks`);
    db.run('UPDATE task SET requires=? WHERE id=?',[requiresJson(requires),id]);
    emit('task.required',String(id),{requires,...by?{by}:{}},true);
    return {task:String(id),requires,needs:api.needs({...t,requires:requiresJson(requires)})};
   });
  },
  dropPendingPriority:(repo:string,number:number,roleName?:string)=>db.run('DELETE FROM pending_priority WHERE repo=lower(?) AND number=? AND (?3 IS NULL OR role=?3)',[repo,number,roleName??null]).changes,
  // Instructions for the task the item's next webhook opens with this role; replace earlier ones
  // (or, with append, add to them). Blank drops them.
  pendInstructions(repo:string,number:number,roleName:string,text:string,append=false){
   let next=instructionsText(text);
   const had=db.query<{instructions:string},[string,number,string]>('SELECT instructions FROM pending_instructions WHERE repo=lower(?) AND number=? AND role=?').get(repo,number,roleName)?.instructions;
   if(append&&had&&next)next=`${had}\n\n${next}`;
   if(Buffer.byteLength(next)>limits.instructions)throw new Refused('invalid',`Instructions are at most ${limits.instructions} bytes`);
   if(!next){api.dropPendingInstructions(repo,number,roleName);return}
   db.run('INSERT INTO pending_instructions (repo,number,role,instructions,created_at) VALUES (lower(?),?,?,?,?) ON CONFLICT (repo,number,role) DO UPDATE SET instructions=excluded.instructions,created_at=excluded.created_at',
    [repo,number,roleName,next,store.now()]);
  },
  dropPendingInstructions:(repo:string,number:number,roleName?:string)=>db.run('DELETE FROM pending_instructions WHERE repo=lower(?) AND number=? AND (?3 IS NULL OR role=?3)',[repo,number,roleName??null]).changes,
  // Why the task the item's next webhook opens with this role is given (item_give's why); replaces an earlier one.
  pendWhy:(repo:string,number:number,roleName:string,why:string)=>db.run('INSERT INTO pending_why (repo,number,role,why,created_at) VALUES (lower(?),?,?,?,?) ON CONFLICT (repo,number,role) DO UPDATE SET why=excluded.why,created_at=excluded.created_at',
   [repo,number,roleName,why,store.now()]),
  dropPendingWhy:(repo:string,number:number,roleName?:string)=>db.run('DELETE FROM pending_why WHERE repo=lower(?) AND number=? AND (?3 IS NULL OR role=?3)',[repo,number,roleName??null]).changes,
  // Why a task exists, set or replaced (a lead's item_give on a live task, a rule's trigger).
  explain(id:number,why:string,by?:By){
   return store.write(emit=>{
    if(!task(id))throw new Refused('not-found','No such task');
    explainIn(emit,id,why,by);
   });
  },
  // The referenced work (and scope) one live task is given with, replacing what it had: private like its
  // instructions. An agent working now gets it at once, as a note in its thread (to and message, as instruct).
  setContext(id:number,context:ContextEntry[]|undefined,scope:'partial'|'fix'|undefined,by?:By){
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is ${t.state}; context is for live tasks`);
    if(context!==undefined)db.run('UPDATE task SET context=? WHERE id=?',[context.length?JSON.stringify(context):null,id]);
    if(scope!==undefined)db.run('UPDATE task SET scope_given=? WHERE id=?',[scope,id]);
    const now=task(id)!;
    emit('task.context',String(id),{context:parseContext(now.context),...now.scope_given?{scope:now.scope_given}:{},...by?{by}:{}},false);
    const running=db.query<{n:number,node:string},[number]>('SELECT n,node FROM attempt WHERE task=? AND outcome IS NULL').get(id);
    if(!running)return {task:String(id)};
    const rendered=renderContext(parseContext(now.context),now.scope_given);
    const text=rendered?`${context!==undefined?'Related work':'A scope'} for this task:\n\n${rendered}`:'The related work given to this task was withdrawn.';
    const room=roomOfTask(db,id);
    const message=emit('room.message',room,{from:noteFrom(db,by),kind:'note',text:clip(text,16*1024-64),mentions:[],...itemOf(room)?{task:id}:{}},false);
    return {task:String(id),to:{task:id,attempt:running.n,node:running.node},message};
   });
  },
  // What the coordinator asks of one live task past its role: private, given to every attempt with
  // task.assign. append adds to what is there; otherwise it is replaced (blank clears it). When an
  // attempt is running, the change also goes into the task thread as a note from whoever gave it,
  // for the bus to push to that agent (message and to; rooms.deliver).
  instruct(id:number,text:string,opts:{append?:boolean,by?:By}={}){
   const add=instructionsText(text);
   if(opts.append&&!add)throw new Refused('invalid','Give the instructions to add');
   return store.write(emit=>{
    const t=task(id);
    if(!t)throw new Refused('not-found','No such task');
    if(!['open','assigned','waiting'].includes(t.state))throw new Refused('invalid',`Task ${id} is ${t.state}; instructions are for live tasks`);
    const next=opts.append&&t.instructions?`${t.instructions}\n\n${add}`:add;
    if(Buffer.byteLength(next)>limits.instructions)throw new Refused('invalid',`Instructions are at most ${limits.instructions} bytes; these would be ${Buffer.byteLength(next)}`);
    db.run('UPDATE task SET instructions=? WHERE id=?',[next||null,id]);
    const running=db.query<{n:number,node:string},[number]>('SELECT n,node FROM attempt WHERE task=? AND outcome IS NULL').get(id);
    let message:HubEvent|null=null;
    if(running){
     const body=!next?'The instructions for this task were withdrawn: follow your role\'s prompt and the task.'
      :opts.append&&t.instructions?`Added to the instructions for this task:\n\n${add}`
      :`${t.instructions?'The instructions for this task were replaced. They are now':'Instructions for this task'}:\n\n${next}`;
     const room=roomOfTask(db,id);
     message=emit('room.message',room,{from:noteFrom(db,opts.by),kind:'note',text:body,mentions:[],...itemOf(room)?{task:id}:{}},false);
    }
    emit('task.instructed',String(id),{instructions:next,length:Buffer.byteLength(next),append:!!opts.append&&!!t.instructions,...opts.append&&t.instructions?{added:add}:{},
     ...running?{attempt:running.n,message:message!.seq}:{},...opts.by?{by:opts.by}:{}});
    return {task:String(id),instructions:next,length:Buffer.byteLength(next),...running&&message?{to:{task:id,attempt:running.n,node:running.node},message}:{}};
   });
  },
  prioritize(id:number,priority:number){
   if(!Number.isSafeInteger(priority)||Math.abs(priority)>1_000_000)throw new Refused('invalid','Priority is a whole number');
   return store.write(emit=>{
    if(!db.run('UPDATE task SET priority=? WHERE id=?',[priority,id]).changes)throw new Refused('not-found','No such task');
    emit('task.prioritized',String(id),{priority},true);
   });
  },

  addProject(repo:string){
   return store.write(emit=>{
    emit('project.added',repo,{},true);
    createRoom(emit,store,projectRoom(repo),true);
   });
  },
  removeProject(repo:string,emitOnly=false){
   return store.write(emit=>{
    emit('project.removed',repo,{},true);
    if(emitOnly)return 0;
    const rows=db.query<Task,[string]>(`SELECT * FROM task WHERE lower(repo)=lower(?) AND ${live}`).all(repo);
    for(const t of rows){stop(emit,t,'cancelled','project removed');emit('task.cancelled',String(t.id),{reason:'project removed'},true)}
    return rows.length;
   });
  },

  // detail: what the node says about itself (Ready past agents and projects), for the Nodes view.
  ready(pin:string,who:{account:number|null,login:string|null},agents:number,projects:'all'|string[],detail:Record<string,unknown>={}){
   return store.write(emit=>{
    const was=db.query<{online:number},[string]>('SELECT online FROM node WHERE pin=?').get(pin);
    const now=store.now();
    db.run(`INSERT INTO node (pin,account,login,agents,projects,online,seen_at,detail,connected_at) VALUES (?,?,?,?,?,1,?,?,?)
     ON CONFLICT (pin) DO UPDATE SET account=excluded.account,login=excluded.login,agents=excluded.agents,projects=excluded.projects,online=1,seen_at=excluded.seen_at,
      detail=excluded.detail,connected_at=CASE WHEN node.online=1 AND node.connected_at IS NOT NULL THEN node.connected_at ELSE excluded.connected_at END`,
     [pin,who.account,who.login,agents,JSON.stringify(projects==='all'?'all':projects.map(p=>p.toLowerCase())),now,JSON.stringify(detail),now]);
    // Back after it was replaced or forgotten: it shows again.
    db.run('UPDATE node SET replaced_by=NULL,replaced_at=NULL,forgotten_at=NULL WHERE pin=? AND (replaced_by IS NOT NULL OR forgotten_at IS NOT NULL)',[pin]);
    emit('node.ready',pin,{agents,projects,...detail,...!was?.online?{connected:true}:{}});
    // The same owner's offline nodes on the same machine are this one under an older key (a
    // reinstall): replaced by it, hidden from the Nodes view; their attempts and credit stay.
    const machine=typeof detail.machine==='string'?detail.machine:null;
    if(machine&&(who.account!==null||who.login))
     for(const old of db.query<{pin:string},[string,string,number|null,string|null]>(`SELECT pin FROM node WHERE pin<>? AND online=0 AND replaced_by IS NULL
      AND json_extract(detail,'$.machine')=? AND (account=?3 OR (?3 IS NULL AND account IS NULL AND lower(login)=lower(?4)))`).all(pin,machine,who.account,who.login)){
      const running=db.query<Attempt,[string]>('SELECT * FROM attempt WHERE node=? AND outcome IS NULL').all(old.pin);
      for(const a of running)end(emit,task(a.task)!,a,'lost','replaced by a new node on the same machine');
      db.run('UPDATE node SET replaced_by=?,replaced_at=? WHERE pin=?',[pin,now,old.pin]);
      emit('node.replaced',old.pin,{by:pin,released:running.map(a=>({task:a.task,attempt:a.n}))});
     }
    capacityIn(emit);
   });
  },
  // The node's owner or an operator forgets an offline node: hidden from the Nodes view, its open
  // attempts back to the queue, its history and credit kept. Refused while it is online.
  forget(pin:string,by:Record<string,unknown>){
   return store.write(emit=>{
    const n=db.query<{online:number,forgotten_at:number|null},[string]>('SELECT online,forgotten_at FROM node WHERE pin=?').get(pin);
    if(!n)throw new Refused('not-found','No such node');
    if(n.online)throw new Refused('invalid','The node is online: only an offline node can be forgotten');
    const running=db.query<Attempt,[string]>('SELECT * FROM attempt WHERE node=? AND outcome IS NULL').all(pin);
    for(const a of running)end(emit,task(a.task)!,a,'lost','node forgotten');
    if(n.forgotten_at===null){
     db.run('UPDATE node SET forgotten_at=? WHERE pin=?',[store.now(),pin]);
     emit('node.forgotten',pin,{by,released:running.map(a=>({task:a.task,attempt:a.n}))});
    }
    return running.map(a=>({task:a.task,attempt:a.n}));
   });
  },
  // Hold stops new assignments, never running work. Token names can be reused after revocation:
  // bind ownership to the credential, but only put its name and scope in the audit.
  hold(pin:string,on:boolean,actor:{login:string}|{token:string}|{tokenHash:string}){
   return store.write(emit=>{
    let brain:string|null=null;
    let by:{login:string}|{token:string,scope?:string};
    if('tokenHash' in actor){
     const token=db.query<{token:string,scope:string},[string]>('SELECT name AS token,scope FROM token WHERE hash=? AND revoked_at IS NULL').get(actor.tokenHash);
     if(!token)throw new Refused('denied','Unknown token');
     // Stored as brain, the lead's name before 1.2.0 (tokens.ts).
     by={token:token.token,scope:token.scope==='brain'?'lead':token.scope};
     if(token.scope==='brain')brain=actor.tokenHash;
    }else by=actor;
    const n=db.query<{hold:number,hold_brain:string|null},[string]>('SELECT hold,hold_brain FROM node WHERE pin=?').get(pin);
    if(!n)throw new Refused('not-found','No such node');
    if(n.hold){
     // A repeated lead hold cannot claim a hold. An operator reasserting it protects it.
     if(on&&(brain!==null||n.hold_brain===null))return false;
     if(!on&&brain!==null&&brain!==n.hold_brain)throw new Refused('denied','A brain can only resume its own hold');
    }else if(!on)return false;
    db.run('UPDATE node SET hold=?,hold_brain=? WHERE pin=?',[on?1:0,on?brain:null,pin]);
    emit('node.held',pin,{hold:on,by});
    return true;
   });
  },
  // An operator hands back what a node runs: its attempts go back to the queue, their work with them
  // (the node sends a last checkpoint when told). Returns the attempts released.
  release(pin:string,by:Record<string,unknown>){
   return store.write(emit=>{
    const running=db.query<Attempt,[string]>('SELECT * FROM attempt WHERE node=? AND outcome IS NULL').all(pin);
    for(const a of running)end(emit,task(a.task)!,a,'yield','released by an operator');
    if(running.length)emit('node.released',pin,{attempts:running.map(a=>({task:a.task,attempt:a.n})),by});
    return running.map(a=>({task:a.task,attempt:a.n}));
   });
  },
  // A closed socket, or a hub restart: every attempt of the node goes back at once.
  lost(pin:string){
   return store.write(emit=>{
    const running=db.query<Attempt,[string]>('SELECT * FROM attempt WHERE node=? AND outcome IS NULL').all(pin);
    for(const a of running)end(emit,task(a.task)!,a,'lost','connection closed');
    const known=db.run('UPDATE node SET online=0,seen_at=? WHERE pin=? AND online=1',[store.now(),pin]).changes;
    if(known||running.length){emit('node.lost',pin,{});capacityIn(emit)}
    return running.length;
   });
  },
  // At start no node is connected: release what they held.
  restart(){
   const pins=db.query<{pin:string},[]>('SELECT pin FROM node WHERE online=1 UNION SELECT node FROM attempt WHERE outcome IS NULL').all();
   for(const {pin} of pins)api.lost(pin);
   return pins.length;
  },

  // Assigns open tasks to free, eligible agents. Returns what to send.
  pump():{pin:string,assign:TaskAssign}[]{
   const out:{pin:string,assign:TaskAssign}[]=[];
   const nodes=db.query<{pin:string,account:number|null,login:string|null,agents:number,projects:string,seen_at:number,running:number,detail:string},[]>(`
    SELECT n.*,(SELECT COUNT(*) FROM attempt a WHERE a.node=n.pin AND a.outcome IS NULL) AS running FROM node n WHERE n.online=1 AND n.agents>0 AND n.hold=0`).all()
    .map(n=>({...n,chosen:JSON.parse(n.projects) as 'all'|string[],tools:toolsOf(n.detail),ready_agents:agentsOf(n.detail),drafts:draftsOf(n.detail)}));
   if(!nodes.some(n=>n.running<n.agents))return out;
   // A paused project's queued tasks wait until it is on again; subtasks serve live work, which finishes.
   const paused=pausedRepos(db);
   const open=db.query<Task,[]>("SELECT * FROM task WHERE state='open' ORDER BY priority DESC,id").all().filter(t=>t.parent!==null||!paused.has(t.repo.toLowerCase()));
   for(const t of open){
    const r=role(t.role,t.repo);
    if(!r)continue;
    const needs=parseRequires(t.requires)??parseRequires(r.requires)??[],run=api.runNeeds(t,r);
    const eligible=nodes.filter(n=>takes(n,{...t,needs,run,reviews:reviewsDraft(t)}));
    if(!eligible.length)continue;
    // An account whose attempt failed or was handed back waits while someone else is eligible.
    const tried=new Set(db.query<{who:string},[number]>("SELECT DISTINCT coalesce('a'||account,'n'||node) AS who FROM attempt WHERE task=? AND outcome IN ('failed','yield','handoff')").all(t.id).map(r=>r.who));
    const who=(n:typeof nodes[number])=>n.account!==null?'a'+n.account:'n'+n.pin;
    // Review independence (HUB.md, Independence and evidence): a review of a draft revision is not run on
    // the node that wrote the revision while any other eligible node is online, even a busy one (the
    // review waits for it); only when no other node online may take it does the writer's node review.
    const candidates=reviewers(eligible,api.reviewWriter(t));
    const fresh=candidates.filter(n=>!tried.has(who(n)));
    const pool=(fresh.length?fresh:candidates).filter(n=>n.running<n.agents);
    if(!pool.length)continue;
    // The least busy node first, then the one waiting longest; continuity first for a writer that
    // continues a draft: the node that wrote the latest revision, when it is free (its agent CLI is
    // asked for in the assignment: prefer_agent).
    pool.sort((a,b)=>a.running/a.agents-b.running/b.agents||a.seen_at-b.seen_at);
    const last=continues(t);
    const n=(last&&pool.find(n=>n.pin===last.node))??pool[0]!;
    const assign=assignTo(t.id,n);
    if(!assign)continue;
    n.running++;n.seen_at=store.now();
    out.push({pin:n.pin,assign});
    if(!nodes.some(n=>n.running<n.agents))break;
   }
   return out;
  },

  // Everything an agent needs to continue a task: the journal of every earlier
  // attempt and the task's messages, in log order, and the latest workspace patch. Its messages: its
  // own thread, and in its item's room those about it and those addressed to nobody in particular
  // since it opened.
  context(id:number):JournalEntry[]{
   const t=task(id);
   const item=t&&roomOfTask(db,id)!==taskRoom(id)?itemRoom(t.repo,t.number):'',since=t?.created_at??0;
   const rows=db.query<{seq:number,type:string,data:string},[string,string,string,number,number]>(`SELECT seq,type,data FROM event WHERE
    (subject=?1 AND type='task.journal') OR (subject=?2 AND type='room.message')
    OR (subject=?3 AND type='room.message' AND (json_extract(data,'$.task')=?4 OR (json_extract(data,'$.task') IS NULL AND ts>=?5))) ORDER BY seq`).all(String(id),taskRoom(id),item,id,since);
   const out:JournalEntry[]=[];
   for(const r of rows){
    const d=JSON.parse(r.data);
    if(r.type==='task.journal')for(const e of d.entries??[])out.push(e);
    else out.push({type:'room.message',seq:r.seq,...d});
   }
   return out;
  },
  assignment(id:number,n:number,token:string):TaskAssign{
   const t=task(id)!,r=role(t.role,t.repo)!;
   let journal=api.context(id);
   // A subtask's prompt is its role's, then what the agent that spawned it asked for.
   const prompt=t.prompt?clip(`${r.prompt}\n\n${t.prompt}`,limits.prompt):r.prompt;
   // The model tier and effort it runs with at least, as they are now: a change reaches the next attempt.
   const assign:TaskAssign={task:String(id),attempt:n,role:{name:r.name,prompt,kind:kindOf(t.role),...api.runNeeds(t,r)},...t.parent!==null?{parent:String(t.parent)}:{},room:roomOfTask(db,id),repo:t.repo,kind:t.kind,number:t.number,ref:t.ref,
    ...t.base?{base:t.base}:{},title:t.title,...t.body?{body:t.body}:{},...t.instructions?{instructions:t.instructions}:{},journal,patch:t.patch,...origin?{mcp:{url:origin+'/mcp',token}}:{}};
   // A task on a draft: a writer starts from the revision in its patch; a review gets the revision to apply.
   if(t.parent===null&&t.draft!=null&&t.draft_rev!=null&&t.draft_rev>0){
    const rev=reviewsDraft(t)?revisionAt(db,t.draft,t.draft_rev):null;
    assign.draft={revision:t.draft_rev,...rev?{patch:rev.patch}:{}};
   }
   // Continuity: the agent CLI that wrote the revision a writer continues, which its node prefers.
   const last=continues(t);
   if(last?.agent&&isAgent(last.agent))assign.prefer_agent=last.agent;
   // Referenced work and scope (item_give context and scope): fields for nodes that render them, text after
   // the instructions for older ones.
   const ctx=parseContext(t.context),scope=t.scope_given==='partial'||t.scope_given==='fix'?t.scope_given:null;
   if(ctx.length||scope){
    const node=attempt(id,n)?.node;
    const detail=node?db.query<{detail:string},[string]>('SELECT detail FROM node WHERE pin=?').get(node)?.detail:null;
    if(contextOf(detail)){if(ctx.length)assign.context=ctx;if(scope)assign.scope=scope}
    else{
     const text=renderContext(ctx,scope);
     assign.instructions=clip(assign.instructions?`${assign.instructions}\n\n${text}`:text,limits.instructions);
    }
   }
   // Done is agreed before code: the issue's triage's acceptance criteria, for its writers and reviews.
   if(t.parent===null&&t.kind==='issue'&&t.role!=='triage'){
    const tr=triageOf(db,t.repo,t.number),accept=acceptanceSaid(tr?.output);
    if(tr&&accept.length){
     const text=`## Acceptance criteria (from triage, task ${tr.id})\n\n${accept.map(c=>`- ${c}`).join('\n')}\n\nA writer works to these; a review checks the change against each and says which hold.`;
     assign.instructions=clip(assign.instructions?`${assign.instructions}\n\n${text}`:text,limits.instructions);
    }
   }
   // One frame carries it: a review of a draft starts afresh without what an earlier attempt changed (a
   // review leaves no changes), then the oldest journal entries go. Still too large, assignTo ends the task.
   const frame=()=>frameBytes(assign);
   if(frame()>limits.frame-1024&&assign.draft?.patch&&assign.patch)assign.patch='';
   if(frame()>limits.frame-1024){
    let dropped=0;
    while(journal.length&&frame()>limits.frame-1024){const cut=Math.max(1,Math.ceil(journal.length/10));journal=journal.slice(cut);dropped+=cut;assign.journal=[{type:'kinetic.truncated',dropped,protocol:PROTOCOL},...journal]}
   }
   return assign;
  },

  journal(pin:string,p:TaskJournal){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    agentOf(a,p.agent);
    if(db.query('SELECT 1 FROM journal WHERE task=? AND attempt=? AND n=?').get(t.id,a.n,p.n))return {duplicate:true};
    const e=emit('task.journal',String(t.id),{attempt:a.n,n:p.n,entries:p.entries});
    db.run('INSERT INTO journal (task,attempt,n,seq) VALUES (?,?,?,?)',[t.id,a.n,p.n,e.seq]);
    db.run('UPDATE attempt SET entries=entries+? WHERE task=? AND n=?',[p.entries.length,t.id,a.n]);
    return {duplicate:false};
   });
  },
  checkpoint(pin:string,p:TaskCheckpoint){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    if(p.n<=a.checkpoint)return {duplicate:true};
    db.run('UPDATE attempt SET checkpoint=? WHERE task=? AND n=?',[p.n,t.id,a.n]);
    // A late checkpoint of an attempt someone else has taken over is kept out of the workspace.
    const current=a.outcome===null||(a.outcome!=='done'&&t.state==='open'&&t.attempts===a.n);
    if(current)db.run('UPDATE task SET patch=? WHERE id=?',[p.patch,t.id]);
    emit('task.checkpoint',String(t.id),{attempt:a.n,n:p.n,patch_sha:sha(p.patch)});
    return {duplicate:false,applied:current};
   });
  },
  // Usage is cumulative per attempt: the hub keeps the largest figures it has seen.
  usage(pin:string,p:TaskUsage){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{agentOf(a,p.agent);return usageIn(emit,t,a,p)});
  },
  done(pin:string,p:TaskDone){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    agentOf(a,p.agent);
    if(p.usage&&check['task.usage']({...p.usage,task:p.task,attempt:p.attempt}))usageIn(emit,t,a,p.usage);
    if(a.outcome==='done')return {duplicate:true};
    // A result that arrives after its connection dropped is still taken while nobody else has the task.
    const late=a.outcome==='lost'||a.outcome==='yield';
    if(a.outcome!==null&&!(late&&t.state==='open'&&t.attempts===a.n))throw new Refused('stale','The attempt has ended');
    db.run("UPDATE attempt SET outcome='done',reason=NULL,ended_at=? WHERE task=? AND n=?",[store.now(),t.id,a.n]);
    let verdict=verdictOf(p.output);
    // An approval of a draft revision says what it ran or checked (RAN:, CHECKED:), or it counts as comment.
    const unproven=verdict==='approve'&&reviewsDraft(t)&&!evidenceSaid(p.output);
    if(unproven)verdict='comment';
    // changed outlives the patch, which retention.ts compacts away (prs.ts reads it).
    db.run("UPDATE task SET state='done',output=?,patch=?,ended_at=?,verdict=?,changed=? WHERE id=?",[p.output,p.patch,store.now(),verdict,p.patch.trim()?1:0,t.id]);
    emit('task.done',String(t.id),{attempt:a.n,contributors:contributors(t.id).map(c=>c.login),...verdict?{verdict}:{},...unproven?{unproven:true}:{}},true);
    if(unproven)hubNote(emit,roomOfTask(db,t.id),'VERDICT: approve without a line saying what was run or checked (RAN: or CHECKED:) counts as comment: the approval is not counted.',t.id);
    // An issue's result becomes its draft's next revision (drafts.ts), in this same write, so whatever
    // hears task.done sees the revision.
    revise(emit,db,store.now(),{...t,patch:p.patch});
    // A review of a revision the draft has moved past is stale, as work for an older head is.
    if(reviewsDraft(t)&&t.stale_at===null){
     const n=db.query<{n:number},[number]>('SELECT max(n) AS n FROM draft_revision WHERE draft=?').get(t.draft!)?.n??null;
     if(n!==null&&n>t.draft_rev!){
      db.run('UPDATE task SET stale_at=? WHERE id=?',[store.now(),t.id]);
      emit('task.stale',String(t.id),{repo:t.repo,number:t.number,ref:t.ref,draft:t.draft,revision:t.draft_rev,now:n},true);
     }
    }
    // Work on a pull request that moved to a new head meanwhile is stale (rules.ts, headMoved).
    const head=t.kind==='pr'&&t.parent===null?db.query<{head:string|null},[string,number]>("SELECT head FROM item WHERE lower(repo)=lower(?) AND number=? AND kind='pr'").get(t.repo,t.number)?.head:null;
    if(head&&head!==t.ref){
     db.run('UPDATE task SET stale_at=? WHERE id=?',[store.now(),t.id]);
     emit('task.stale',String(t.id),{repo:t.repo,number:t.number,ref:t.ref,head},true);
    }
    // The parent's thread hears the result, so it survives the parent's agent too.
    if(t.parent!==null)hubNote(emit,roomOfTask(db,t.parent),`Subtask ${taskRoom(t.id)} is done:\n\n${p.output.slice(0,8000)}`,t.parent);
    return {duplicate:false};
   });
  },
  yield(pin:string,p:TaskYield){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    if(a.outcome!==null)return {duplicate:true};
    end(emit,t,a,'yield',p.reason);
    return {duplicate:false};
   });
  },
  fail(pin:string,p:TaskFail){
   const {t,a}=owned(pin,p);
   return store.write(emit=>{
    if(a.outcome!==null)return {duplicate:true};
    end(emit,t,a,'failed',p.reason||'failed');
    return {duplicate:false};
   });
  },
  // An agent waits for a person's approval: the task holds its place meanwhile.
  waiting(id:number,n:number,request:number){
   return store.write(emit=>{
    if(!db.run("UPDATE task SET state='waiting' WHERE id=? AND attempts=? AND state IN ('assigned','waiting')",[id,n]).changes)return false;
    emit('task.waiting',String(id),{attempt:n,request},true);
    return true;
   });
  },
  resumed(id:number,request:number,decision:string){
   return store.write(emit=>{
    const t=task(id);
    if(!t)return false;
    if(t.state==='waiting')db.run("UPDATE task SET state='assigned' WHERE id=?",[id]);
    emit('task.resumed',String(id),{attempt:t.attempts,request,decision},true);
    return true;
   });
  },
  // An agent divides its work: a subtask with its own thread, queued like any task.
  spawn(a:Attempt,p:TaskSpawn):{id:number}{
   return store.write(emit=>{
    const t=task(a.task)!;
    if(t.depth+1>spawnLimits.depth)throw new Refused('invalid',`Subtasks nest at most ${spawnLimits.depth} deep`);
    if(db.query<{n:number},[number]>('SELECT COUNT(*) AS n FROM task WHERE parent=?').get(t.id)!.n>=spawnLimits.children)throw new Refused('invalid',`A task spawns at most ${spawnLimits.children} subtasks`);
    if(!role(p.role,t.repo))throw new Refused('invalid',`No role ${p.role} for ${t.repo}`);
    if(overBudget(t.id).length||[...function*(){for(let x:Task|null=t;x;x=x.parent!==null?task(x.parent):null)if(x.budget_tokens!==null&&tokens(x.id)>=x.budget_tokens)yield x}()].length)
     throw new Refused('invalid','The token budget is spent');
    if(p.requires!==undefined)requiresArg(p.requires);
    if(p.model!==undefined&&!isTier(p.model))throw new Refused('invalid','model is a tier: fast, standard or strong');
    if(p.effort!==undefined&&!isEffort(p.effort))throw new Refused('invalid','effort is low, medium, high, xhigh or max');
    // More than the role asks for, not less: a cheap search under an expensive review uses a cheaper role.
    const floor=runOf(role(p.role,t.repo));
    if(p.model&&floor.model&&tierRank(p.model)<tierRank(floor.model))throw new Refused('invalid',`Role ${p.role} runs on model ${floor.model} at least: a subtask may ask for more, not less (spawn it with a cheaper role)`);
    if(p.effort&&floor.effort&&effortRank(p.effort)<effortRank(floor.effort))throw new Refused('invalid',`Role ${p.role} runs at effort ${floor.effort} at least: a subtask may ask for more, not less (spawn it with a cheaper role)`);
    const {id}=db.query<{id:number},any[]>(`INSERT INTO task (repo,kind,number,ref,base,target,role,title,body,author_id,state,created_at,parent,depth,prompt,budget_tokens,requires,model,effort)
     VALUES (?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?,?,?,?,?) RETURNING id`).get(t.repo,t.kind,t.number,t.ref,t.base,t.target,p.role,p.title,t.body,t.author_id,store.now(),t.id,t.depth+1,p.prompt,p.budget_tokens??null,requiresJson(p.requires),p.model??null,p.effort??null)!;
    emit('task.opened',String(id),{repo:t.repo,kind:t.kind,number:t.number,ref:t.ref,...t.base?{base:t.base}:{},role:p.role,title:p.title,parent:String(t.id),...p.requires?.length?{requires:p.requires}:{},...p.model?{model:p.model}:{},...p.effort?{effort:p.effort}:{}},true);
    emit('task.spawned',String(id),{parent:String(t.id),role:p.role,title:p.title,by:{login:a.login,task:String(t.id)}},true);
    createRoom(emit,store,taskRoom(id),false,id);
    hubNote(emit,roomOfTask(db,t.id),`Spawned subtask ${taskRoom(id)} (${p.role}): ${p.title}`,t.id);
    return {id};
   });
  },
  // A subtask's result as its parent sees it.
  result(id:number){
   const t=task(id);
   if(!t)return null;
   return {task:String(id),state:t.state,...t.state==='done'?{output:t.output??'',patch:t.patch}:{},contributors:contributors(id).map(c=>c.login)};
  },
  // An agent passes its own task on: to the queue, or to the node running agent:TASK when it has a free slot.
  handOff(a:Attempt,p:TaskHandoff):{pin:string,assign:TaskAssign}|null{
   let target:{pin:string,account:number|null,login:string|null}|null=null;
   const t0=task(a.task)!;
   if(p.to!=='queue'){
    const other=Number(p.to.slice('agent:'.length));
    const run=Number.isSafeInteger(other)?db.query<{node:string},[number]>('SELECT node FROM attempt WHERE task=? AND outcome IS NULL').get(other):null;
    const n=run&&nodeRow(run.node);
    const busy=n?db.query<{n:number},[string]>('SELECT COUNT(*) AS n FROM attempt WHERE node=? AND outcome IS NULL').get(n.pin)!.n:0;
    const chosen:'all'|string[]=n?JSON.parse(n.projects):[];
    if(n&&n.online&&busy<n.agents&&n.pin!==a.node&&takes({chosen,account:n.account,tools:toolsOf(n.detail),ready_agents:agentsOf(n.detail),drafts:draftsOf(n.detail)},{...t0,needs:api.needs(t0),run:api.runNeeds(t0),reviews:reviewsDraft(t0)}))target=n;
   }
   store.write(emit=>{
    const t=task(a.task)!;
    const room=roomOfTask(db,t.id);
    emit('room.message',room,{from:{kind:'agent',...a.login?{login:a.login}:{},task:t.id},kind:'note',text:p.note||'(handed on without a note)',mentions:[],...itemOf(room)?{task:t.id}:{}},false);
    end(emit,t,a,'handoff',p.note||null);
    emit('task.handoff',String(t.id),{attempt:a.n,from:a.login,to:target?p.to:'queue',...p.to!=='queue'&&!target?{asked:p.to}:{},note:p.note},true);
   });
   if(!target)return null;
   const assign=assignTo(a.task,target);
   return assign&&{pin:target.pin,assign};
  },
  // The live attempt an MCP token belongs to.
  attemptByToken(token:string){
   return db.query<Attempt,[string]>('SELECT * FROM attempt WHERE token=? AND outcome IS NULL').get(hashToken(token));
  },
 };
 return api;
}
export type Coordinator=ReturnType<typeof coordinator>;
