import {contextOf,draftsOf,projectWorkOf,eligibility,takes,toolsOf,type Coordinator,type Task} from './coordinator';
import {latestRevision,reviewsDraft} from './drafts';
import type {Nudges} from './nudges';
import {provides,runsNeeds,runsNeedsNow,unmet} from '../shared/bus';
import type {HubEvent,Store} from './store';
import {lastModelsOf} from './nodes';
import {newer} from '../shared/version';
import {overlaps} from './quality';
import {pausedRepos} from './registry';
import {givenOnly,waitsToBeGiven} from './settings';
import {backlogKey,type Backlog,type BacklogReport,type FreeNode,type MatchedEntry} from './backlog';
import type {Autofill,Left} from './autofill';
import {askAgainMs} from './turns';
import {oneOf} from './rdb';
import type {LeadActions} from './lead-actions';
import {reconciler} from './reconcile';
import {readinessText,unready} from './readiness';

// What the agents online can take now (HUB.md, The lead: capacity): how many are free, on which
// nodes, for which projects, and whether the queue holds anything they could take. The lead reads it
// with the MCP tool capacity, and hears hub.idle when free agents start sitting with nothing they may
// take (and hub.busy when that stops). Free counts as the coordinator's pump does: an online node not
// held by an operator, with fewer attempts running than the agents it offers; a task is takeable by
// a free node that chose its project, whose owner did not ask for the work, and that has the toolchains
// the task requires (its own requires, else its role's), and what the task must be told fits in an
// assignment (coordinator.fits): one that does not is the lead's to shorten (lead_actions, brief-too-large). Nor does
// it wait for another node (coordinator.eligibility, the pump's own decision): a review for one that is not its writer's,
// work an account failed or handed back for a busy account that did not.

type NodeRow={pin:string,account:number|null,login:string|null,agents:number,projects:string,hold:number,detail:string,seen_at:number,running:number};
type AgentDetail={name:string,state:string,until?:number,running?:number,max?:number,model?:string};
// models: on the nodes it is enabled on, the models their owners chose for it (configured, 'default':
// the CLI decides) and the ones its latest attempt there actually ran on (actual), each with how many nodes.
type AgentKind={enabled_on:number,ready_on:number,quota_on:number,running:number,free:number,quota_until?:number,models:{configured:Record<string,number>,actual:Record<string,number>}};
export type CapacityReport=ReturnType<ReturnType<typeof capacity>['report']>;

// Events after which what is free, what is open, or the backlog may have changed. Not the busy ones
// (journal, checkpoints, usage): they change none of them.
const quiet=new Set(['task.journal','task.checkpoint','task.usage','task.instructed']);
// In a room only a question (it takes its item out of the backlog) and a person's word (it may bring one back).
const relevant=(e:HubEvent)=>!quiet.has(e.type)&&(/^(task|node|role|project|item|draft|pr|backlog)\./.test(e.type)
 ||e.type==='room.message'&&(e.data?.kind==='question'||e.data?.from?.kind==='person'));
// The most entries one question is about.
const askMost=30;

type Online={pin:string,name:string|null,account:number|null,free:number,hold:number,chosen:'all'|string[],tools:ReturnType<typeof toolsOf>,drafts?:boolean,context?:boolean};
type Fits=ReturnType<Coordinator['fits']>;
type Eligible={candidates:{pin:string}[],may:{pin:string}[]};
// Free slots against open tasks (those with a role): the most slots the open tasks can fill, each task
// one slot of a node that may take it (a matching, so ten free slots and ten tasks only one two-slot node
// may take leave a deficit of eight), and for each free node why the rest is not its to take.
// who: which nodes may take each task (coordinator.eligibility); by default those that meet its needs.
export function deficitOf(online:Online[],open:Task[],needs:Map<number,string[]>,projects:string[],
 who:(t:Task)=>Eligible=t=>eligibility(online,{...t,needs:needs.get(t.id)},null,[])){
 const free=online.filter(n=>n.free>0);
 const nodesOf=open.map(who).map(e=>({may:new Set(e.may.map(n=>n.pin)),candidates:new Set(e.candidates.map(n=>n.pin))}));
 const eligible=free.map(n=>nodesOf.flatMap((e,i)=>e.may.has(n.pin)?[i]:[]));
 const slots:number[]=[];free.forEach((n,i)=>{for(let k=0;k<n.free;k++)slots.push(i)});
 const owner=new Array<number>(open.length).fill(-1);
 const assign=(slot:number,seen:Set<number>):boolean=>{
  for(const t of eligible[slots[slot]!]!){
   if(seen.has(t))continue;
   seen.add(t);
   if(owner[t]===-1||assign(owner[t]!,seen)){owner[t]=slot;return true}
  }
  return false;
 };
 let filled=0;
 for(let s=0;s<slots.length;s++)if(eligible[slots[s]!]!.length&&assign(s,new Set()))filled++;
 const total=slots.length-filled;
 const lower=(r:string)=>r.toLowerCase();
 const chose=(n:Online,repo:string)=>n.chosen==='all'||n.chosen.includes(lower(repo));
 const by_node=free.map((n,i)=>{
  const reasons={no_tasks_for_projects:[] as string[],missing_tools:{} as Record<string,number>,project_not_chosen:0,author_excluded:0,waits_for_other_account:0};
  for(const [j,t] of open.entries()){
   if(nodesOf[j]!.candidates.has(n.pin)&&!nodesOf[j]!.may.has(n.pin))reasons.waits_for_other_account++;
   if(!chose(n,t.repo))reasons.project_not_chosen++;
   else if(n.account!==null&&n.account===t.author_id)reasons.author_excluded++;
   else for(const r of unmet(n.tools,needs.get(t.id)))reasons.missing_tools[r]=(reasons.missing_tools[r]??0)+1;
  }
  reasons.no_tasks_for_projects=n.chosen==='all'?(open.length?[]:['all']):n.chosen.filter(p=>!open.some(t=>lower(t.repo)===p));
  return {pin:n.pin,name:n.name,free:n.free,takeable:eligible[i]!.length,reasons};
 });
 const by_project=projects.map(repo=>{
  const choosing=free.filter(n=>chose(n,repo));
  const mine=open.map((t,i)=>[t,i] as const).filter(([t])=>lower(t.repo)===lower(repo));
  const slotsFor=choosing.reduce((s,n)=>s+n.free,0);
  const takeable=mine.filter(([,i])=>eligible.some(e=>e.includes(i))).length;
  // What tasks there may require and still find a free node: what every free node choosing it has.
  const tools=choosing.length?choosing.map(n=>provides(n.tools).concat(Object.keys(n.tools??{}).filter(k=>k.startsWith('pkg:')))).reduce((a,b)=>a.filter(x=>b.includes(x))):[];
  return {repo,free_slots_choosing_it:slotsFor,open:mine.length,takeable_tasks:takeable,missing:Math.max(0,slotsFor-takeable),tools};
 }).filter(p=>p.free_slots_choosing_it>0).sort((a,b)=>b.missing-a.missing||a.repo.localeCompare(b.repo));
 const plural=(n:number,one:string,many=one+'s')=>`${n} ${n===1?one:many}`;
 const replenish:string[]=[];
 if(total>0){
  // Only what keeps open work from free agents. Free agents with nothing to do are not a reason to make
  // work: no line asks for more tasks.
  for(const n of by_node){
   const who=n.name??n.pin;
   for(const [tool,count] of Object.entries(n.reasons.missing_tools).sort((a,b)=>b[1]-a[1]))
    replenish.push(`${who}: ${plural(count,'open task')} in its projects need${count===1?'s':''} ${tool}, which it lacks`);
   if(!n.takeable&&n.reasons.project_not_chosen&&n.reasons.project_not_chosen===open.length)
    replenish.push(`${who}: all ${plural(n.reasons.project_not_chosen,'open task')} are in projects it did not choose`);
  }
 }
 return {deficit:{total,free:slots.length,filled,by_node,by_project},replenish:replenish.slice(0,20)};
}

// latest: the newest Kinetic release the hub knows (releases.ts); a node older than it is outdated.
// backlog: the real backlog (backlog.ts); with it capacity lists what free agents could take there, and
// the watcher tells hub.underused (HUB.md, Backlog).
// autofill: the hub opens the backlog's routine steps the lead left unanswered, on the same checks (autofill.ts); hub.underused
// then lists only what it left.
// lead: whether a lead is connected now; without one nothing waits for it.
// actions: lead_actions (lead-actions.ts); with it hub.idle says how many are open and new, and the drain is
// reconciled (reconcile.ts, hub.reconcile).
export function capacity(store:Store,coord:Coordinator,latest:()=>string|null=()=>null,o:{backlog?:Backlog|null,autofill?:Autofill|null,lead?:()=>boolean,nudges?:Pick<Nudges,'backlog'>|null,actions?:Pick<LeadActions,'list'>|null}={}){
 const {db}=store;
 function nodes(){
  // Attempts running on each node.
  const running=new Map<string,number>();
  for(const a of db.find<{node:string}>('attempt',{outcome:null},{cols:['node']}))running.set(a.node,(running.get(a.node)??0)+1);
  const pins=coord.boundPins();
  // A node running an exclusive task, or kept for one that waits (coordinator, reserved), is free for nothing else.
  const alone=coord.aloneNodes(),kept=coord.drained();
  const list=db.find<Omit<NodeRow,'running'>>('node',{online:1},{order:'pin',cols:['pin','account','login','agents','projects','hold','detail','seen_at']})
   .map((x):NodeRow=>({...x,running:running.get(x.pin)??0}))
   .map(n=>{
    const detail=JSON.parse(n.detail||'{}') as Record<string,unknown>;
    // A node bound to one interrupted review (coordinator, recovery) is free for nothing else: notes below say how it stands.
    const bound=pins.has(n.pin);
    const {limit,checkout}=coord.checkoutStatus(n.pin);
    const free=n.hold||bound||alone.has(n.pin)||kept.has(n.pin)?0:Math.min(limit,Math.max(0,n.agents-n.running));
    const ready_agents=(Array.isArray(detail.agents_detail)?detail.agents_detail:[]) as AgentDetail[];
    const version=typeof detail.version==='string'?detail.version:null,update=detail.update as {state?:unknown}|undefined;
    return {...n,bound,checkout,chosen:JSON.parse(n.projects) as 'all'|string[],free,name:typeof detail.name==='string'?detail.name:null,tools:toolsOf(n.detail),drafts:draftsOf(n.detail),context:contextOf(n.detail),project_work:projectWorkOf(n.detail),
     version,outdated:newer(latest(),version),updating:update?.state==='draining'||update?.state==='updating',
     agents_detail:ready_agents,ready_agents,last:lastModelsOf(db,n.pin)};
   });
  // What the pump sent since a node's last ready counts as its agent's, as the pump counts it.
  coord.claimSent(list);
  return list;
 }
 // Why a review of a draft's current revision waits, as far as accounts go (HUB.md, Recovering an interrupted draft
 // review; #413): no node online (not held) may take it; those that may are all of its writers' accounts or of none; or
 // those of another account are busy. Its writers are the accounts draft_status lists in the revision's by
 // (contributors). A review that had an attempt is called interrupted. Reporting only: the pump compares nodes, not
 // accounts, and gives the review to a node of the writers' account or of none once one is free. null: not such a review,
 // or none of these.
 function waitingReview(t:Task,takers:{pin:string,account:number|null,free:number}[]):string|null{
  const r=latestRevision(db,t.draft!);
  if(!r||r.n!==t.draft_rev)return null;
  const writers=new Set(coord.contributors(r.task).map(c=>c.account));
  const what=`review of ${t.repo}#${t.number} (task ${t.id}) at revision ${r.n},${db.exists('attempt',{task:t.id})?' interrupted,':''}`;
  if(!takers.length)return `${what} waits: no node online and not held may take it`;
  const others=takers.filter(n=>n.account!==null&&!writers.has(n.account));
  if(!others.length)return `${what} has no node of an account other than its writers' online, only of theirs or without an account; the hub does not compare accounts and gives it to one of those once it is free`;
  if(others.every(n=>n.free===0))return `${what} waits for a busy node of an account other than its writers'`;
  return null;
 }
 function report(){
  const online=nodes(),free=online.filter(n=>n.free>0);
  // A paused project's queued tasks are not for anyone until it is on again (coordinator.pump).
  const paused=pausedRepos(db),given=givenOnly(db);
  // Nor is a review the lead claimed (review-claim.ts): the pump never gives it.
  const claimed=new Set(db.find<{task:number}>('review_claim',{},{cols:['task']}).map(c=>c.task));
  // Nor a writer that waits for a readiness record (readiness.ts): listed apart, with who acts next.
  const unreadyOf=unready(db);
  const queued=db.find<Task>('task',{state:'open'},{order:[['priority','desc'],['id','asc']]}).filter(t=>(t.parent!==null||!paused.has(t.repo.toLowerCase())&&!waitsToBeGiven(t,given))&&!claimed.has(t.id)),open=queued.filter(t=>!unreadyOf.has(t.id));
  const unconfirmed=queued.flatMap(t=>unreadyOf.get(t.id)??[]);
  const roles=new Map<string,boolean>();
  const hasRole=(t:Task)=>{const k=t.role+'\n'+t.repo.toLowerCase();if(!roles.has(k))roles.set(k,!!coord.role(t.role,t.repo));return roles.get(k)!};
  // Takeable: a free node may take it now (the pump hands it out at once, so after it this is 0 unless agents are short).
  const needs=new Map<number,string[]>(open.map(t=>[t.id,coord.needs(t)]));
  // And the model tier and effort each runs with at least (its own or its role's): only a node with a ready agent that runs them takes it.
  const runs=new Map(open.map(t=>[t.id,coord.runNeeds(t)]));
  const fits=new Map(open.map(t=>[t.id,coord.fits(t)]));
  // A task placed on one node (task_placement) is that node's alone; an exclusive one goes only to a node running nothing.
  const placed=new Map(open.map(t=>[t.id,coord.placementOf(t.id)]));
  const jobOf=(t:Task,fit:Fits|undefined=fits.get(t.id))=>({...t,needs:needs.get(t.id),run:runs.get(t.id),reviews:reviewsDraft(t),fits:fit,only:placed.get(t.id)!.only});
  const can=(n:typeof online[number],t:Task,fit:Fits|undefined=fits.get(t.id))=>takes(n,jobOf(t,fit));
  // Who may take each task, busy nodes too, as the pump decides it.
  const offering=online.filter(n=>!n.hold&&!n.bound&&n.agents>0),prior=coord.prior(open);
  const who=new Map(open.map(t=>{
   const e=eligibility(offering,jobOf(t),coord.reviewWriter(t),prior.get(t.id)??[]),idle=(n:{running:number})=>n.running===0;
   return [t.id,placed.get(t.id)!.exclusive?{...e,candidates:e.candidates.filter(idle),may:e.may.filter(idle)}:e];
  }));
  const takeable=open.filter(t=>hasRole(t)&&who.get(t.id)!.may.some(n=>n.free>0&&runsNeedsNow(n.agents_detail,runs.get(t.id))));
  // Each requirement open tasks have: how many need it, how many of those a free node could take now,
  // and how many nodes online (not held) and free have it. A note says when none free has it.
  const reqs=new Map<string,{requires:string,open:number,takeable:number,nodes:number,free_nodes:number}>();
  const takeableIds=new Set(takeable.map(t=>t.id));
  for(const t of open)for(const r of needs.get(t.id)!){
   const k=reqs.get(r)??{requires:r,open:0,takeable:0,nodes:online.filter(n=>!n.hold&&!unmet(n.tools,[r]).length).length,free_nodes:free.filter(n=>!unmet(n.tools,[r]).length).length};
   k.open++;if(takeableIds.has(t.id))k.takeable++;reqs.set(r,k);
  }
  const requirements=[...reqs.values()].sort((a,b)=>b.open-a.open||a.requires.localeCompare(b.requires));
  const notes=requirements.filter(r=>r.free_nodes===0&&r.takeable<r.open)
   .map(r=>`${r.open} open task${r.open===1?' needs':'s need'} ${r.requires}; ${r.nodes?'no free node has it':'no node online has it'}`);
  // The same for what tasks run with (model strong, effort high; one agent must run both): open tasks that
  // need it, and nodes online (not held) and free with a ready agent that runs it.
  const runReqs=new Map<string,{needs:string,open:number,takeable:number,nodes:number,free_nodes:number}>();
  for(const t of open){
   const r=runs.get(t.id)!;
   if(!r.model&&!r.effort)continue;
   const k=[r.model&&`model ${r.model}`,r.effort&&`effort ${r.effort}`].filter(Boolean).join(', ');
   const e=runReqs.get(k)??{needs:k,open:0,takeable:0,nodes:online.filter(n=>!n.hold&&runsNeeds(n.agents_detail,r)).length,free_nodes:free.filter(n=>runsNeedsNow(n.agents_detail,r)).length};
   e.open++;if(takeableIds.has(t.id))e.takeable++;runReqs.set(k,e);
  }
  const run_needs=[...runReqs.values()].sort((a,b)=>b.open-a.open||a.needs.localeCompare(b.needs));
  for(const r of run_needs)if(r.free_nodes===0&&r.takeable<r.open)
   notes.push(`${r.open} open task${r.open===1?' needs':'s need'} ${r.needs}; ${r.nodes?'no free node runs it':'no node online runs it'}`);
  for(const t of open){
   const writer=coord.reviewWriter(t);
   if(writer&&!takeableIds.has(t.id)&&!who.get(t.id)!.candidates.some(n=>n.pin===writer)&&free.some(n=>n.pin===writer&&can(n,t)))
    notes.push(`review of ${t.repo}#${t.number} (task ${t.id}) waits for a node other than its writer's`);
   // A free node held back by its account's failure is in the count note below instead.
   else if(writer&&!takeableIds.has(t.id)&&hasRole(t)&&!who.get(t.id)!.candidates.some(n=>n.free>0)){
    const n=waitingReview(t,offering.filter(n=>can(n,t)));
    if(n)notes.push(n);
   }
   // Compatible nodes, and none that what it must be told fits on.
   const able=takeableIds.has(t.id)||!hasRole(t)?[]:offering.filter(n=>can(n,t,()=>true));
   if(able.length&&!able.some(n=>can(n,t)))notes.push(`${t.role} of ${t.repo}#${t.number} (task ${t.id}) waits: what it must be told does not fit in an assignment (lead_actions, brief-too-large)`);
  }
  // Each node bound to one interrupted review, online and not held, that does not run it: why not (HUB.md, A node for one
  // interrupted review). It takes nothing else, so this is all it waits for.
  for(const n of online.filter(n=>n.bound&&!n.hold)){
   const b=coord.recovery(n.pin)!;
   if(db.exists('attempt',{task:b.task,node:n.pin,outcome:null}))continue;
   const why=n.agents-n.running<=0?'it has no free agent':coord.recoveryRefusal(n,b);
   if(why)notes.push(`node ${n.name??n.pin} is bound to ${b.role} task ${b.task} at revision ${b.revision} and takes no other work; it does not take it: ${why}`);
  }
  // An exclusive task that waits for a node to run nothing else: the one kept for it, if any, drains for it.
  const keeps=new Map([...coord.drained()].map(([pin,id])=>[id,pin]));
  for(const t of open)if(placed.get(t.id)!.exclusive&&hasRole(t)&&!takeableIds.has(t.id)){
   const pin=keeps.get(t.id),n=pin?online.find(n=>n.pin===pin):undefined;
   notes.push(`${t.role} of ${t.repo}${t.number?`#${t.number}`:''} (task ${t.id}) is exclusive and waits for a node running no other Kinetic task${n?`: node ${n.name??n.pin} takes nothing else until its ${n.running} running end${n.running===1?'s':''}`:''}`);
  }
  // Work a free node could take, had its account not failed it or handed it back: it waits for a busy one that did not.
  const waiting=open.filter(t=>hasRole(t)&&!takeableIds.has(t.id)&&who.get(t.id)!.candidates.some(n=>n.free>0)).length;
  if(waiting)notes.push(`${waiting} open task${waiting===1?' waits':'s wait'} for a busy node of another account: the accounts with free agents failed ${waiting===1?'it or handed it':'them or handed them'} back`);
  // A node that could not check a task out may take it again only from retry_at on (#380); the others may meanwhile.
  const named=new Map(online.map(n=>[n.pin,n.name]));
  const retries=open.filter(hasRole).flatMap(t=>[...who.get(t.id)!.waiting].map(([pin,until])=>({task:t.id,repo:t.repo,number:t.number,node:pin,name:named.get(pin)??null,retry_at:until})))
   .sort((a,b)=>a.retry_at-b.retry_at||a.task-b.task);
  for(const t of open.filter(t=>hasRole(t)&&!takeableIds.has(t.id))){
   const mine=retries.filter(x=>x.task===t.id&&named.has(x.node));
   if(mine.length)notes.push(`${t.role} of ${t.repo}${t.number?`#${t.number}`:''} (task ${t.id}) waits after a checkout failure: ${mine.map(x=>`${x.name??x.node} may retry it at ${new Date(x.retry_at).toISOString()}`).join(', ')}`);
  }
  for(const t of unconfirmed)notes.push(`${t.role} of ${t.repo}#${t.number} (task ${t.id}) has not started. ${readinessText(t.readiness)}`);
  const count=(list:Task[],key:(t:Task)=>string)=>{const o:Record<string,number>={};for(const t of list)o[key(t)]=(o[key(t)]??0)+1;return o};

  // Projects: those registered, those with open tasks, and those nodes chose; named as registered.
  const names=new Map<string,string>();
  for(const p of db.find<{full_name:string}>('projects',{active:1},{order:'full_name',cols:['full_name']}))if(!paused.has(p.full_name.toLowerCase()))names.set(p.full_name.toLowerCase(),p.full_name);
  for(const t of open)if(!names.has(t.repo.toLowerCase()))names.set(t.repo.toLowerCase(),t.repo);
  for(const n of online)if(n.chosen!=='all')for(const r of n.chosen)if(!names.has(r)&&!paused.has(r))names.set(r,r);
  const projects=[...names].map(([key,repo])=>{
   const choosing=online.filter(n=>!n.hold&&(n.chosen==='all'||n.chosen.includes(key)));
   const mine=open.filter(t=>t.repo.toLowerCase()===key);
   return {repo,nodes:choosing.length,free:choosing.reduce((s,n)=>s+n.free,0),open:mine.length,takeable:takeable.filter(t=>t.repo.toLowerCase()===key).length};
  });

  // Each coding-agent CLI, as the nodes report them (ready's agents_detail). A node's free slots
  // count for every CLI ready on it: which one runs the next task is the node's choice.
  const by_agent:Record<string,AgentKind>={};
  for(const n of online)for(const d of n.agents_detail){
   if(!d||typeof d.name!=='string')continue;
   const k=by_agent[d.name]??={enabled_on:0,ready_on:0,quota_on:0,running:0,free:0,models:{configured:{},actual:{}}};
   if(d.state!=='disabled'&&d.state!=='missing'){
    k.enabled_on++;
    const chosen=typeof d.model==='string'&&d.model?d.model:'default',ran=n.last.get(d.name);
    k.models.configured[chosen]=(k.models.configured[chosen]??0)+1;
    if(ran)k.models.actual[ran]=(k.models.actual[ran]??0)+1;
   }
   // An agent with a limit of its own (max) has no more free than its room under it.
   if(d.state==='ready'){k.ready_on++;k.free+=typeof d.max==='number'?Math.min(n.free,Math.max(0,d.max-(typeof d.running==='number'?d.running:0))):n.free}
   if(d.state==='quota'){
    k.quota_on++;
    // The earliest a quota ends; 0 means until the person resumes it.
    const until=typeof d.until==='number'?d.until:0;
    if(k.quota_until===undefined||(until>0&&(k.quota_until===0||until<k.quota_until)))k.quota_until=until;
   }
   k.running+=typeof d.running==='number'?d.running:0;
  }
  const sum=(f:(n:typeof online[number])=>number)=>online.reduce((s,n)=>s+f(n),0);
  const withRole=open.filter(hasRole);
  const short=deficitOf(online,withRole,needs,projects.map(p=>p.repo),t=>who.get(t.id)!);
  const r={
   nodes_online:online.length,
   nodes_held:online.filter(n=>n.hold).length,
   // The newest release, and the nodes online older than it (they update themselves when idle, if their owners allow).
   latest:latest(),
   nodes_outdated:online.filter(n=>n.outdated).length,
   nodes_free:free.length,
   agents_total:sum(n=>n.agents),
   running:sum(n=>n.running),
   free:sum(n=>n.free),
   waiting_for_person:db.count('task',{state:'waiting'}),
   queue:{open:open.length,takeable:takeable.length,by_project:count(open,t=>t.repo),by_role:count(open,t=>t.role),requirements,run_needs,notes,
    // Nodes that wait to retry a task they could not check out (#380): until retry_at, the hub's time in ms.
    checkout_retries:retries,
    // Writers that wait for a readiness record, counted in none of the above.
    ...unconfirmed.length?{unready:unconfirmed.map(t=>({task:String(t.id),repo:t.repo,number:t.number,role:t.role,state:t.readiness.state,changed:t.readiness.changed,next:t.readiness.next}))}:{}},
   by_agent,
   projects,
   // Projects an operator paused: no work is taken in or handed out there (their queued tasks wait).
   paused:db.find<{full_name:string}>('projects',{active:1,paused:1},{cols:['full_name']}).map(p=>p.full_name).sort((a,b)=>a.toLowerCase()<b.toLowerCase()?-1:a.toLowerCase()>b.toLowerCase()?1:0),
   nodes:online.map(n=>({pin:n.pin,name:n.name,login:n.login,version:n.version,outdated:n.outdated,updating:n.updating,agents:n.agents,running:n.running,free:n.free,hold:n.hold===1,projects:n.chosen,
    ...n.checkout?{checkout:n.checkout}:{},
    agents_ready:n.agents_detail.filter(d=>d?.state==='ready').map(d=>d.name),
    // The toolchains it reported (null: it did not say, so it takes no task that requires any) and the requirements they meet.
    tools:n.tools,provides:provides(n.tools).concat(Object.keys(n.tools??{}).filter(k=>k.startsWith('pkg:'))),
    // Each ready agent's model: chosen by the owner ('default': the CLI decides), and what it last ran on here.
    models:Object.fromEntries(n.agents_detail.filter(d=>d?.state==='ready').map(d=>[d.name,{configured:typeof d.model==='string'&&d.model?d.model:'default',actual:n.last.get(d.name)??null}]))})),
   // Free slots no open task can fill, and why (HUB.md, Deficit); replenish says what keeps open work from them.
   deficit:short.deficit,
   replenish:short.replenish,
   // Live drafts and writers of one project whose paths touch (quality.ts), at most 20: the lead merges or orders them.
   overlaps:overlaps(db,null,20),
   idle:false,
  };
  r.idle=r.free>0&&takeable.length===0;
  return r;
 }
 // The free nodes, as the backlog matches its entries to them.
 const freeNodes=(r:CapacityReport):FreeNode[]=>{
  const free=new Map(nodes().map(n=>[n.pin,n]));
  return r.nodes.filter(n=>n.free>0&&!n.hold).map(n=>{const x=free.get(n.pin);return {pin:n.pin,name:n.name,login:n.login,account:x?.account??null,free:n.free,chosen:n.projects,
   tools:n.tools as Record<string,unknown>|null,agents_detail:x?.agents_detail??[],drafts:x?.drafts}});
 };
 // The backlog matched to the free agents of a report (null without a backlog).
 async function backlogFor(r:CapacityReport,opt:{repo?:string|null,limit?:number,all?:boolean,accounted?:boolean}={}):Promise<BacklogReport|null>{
  if(!o.backlog)return null;
  return o.backlog.report({...opt,free:freeNodes(r)});
 }
 // The whole backlog read a while ago (all), as it is now: without the entries whose item was taken up, decided on or
 // held back meanwhile, the others matched to what is free in r, and the counts of those alone.
 function current(b:BacklogReport,r:CapacityReport):BacklogReport{
  const kept=o.backlog!.still(b.entries,b.computed_at);
  return {...b,total:kept.length,...o.backlog!.match(kept,freeNodes(r))};
 }
 // capacity with the backlog: what free agents could take there (the first ten entries; backlog gives up to 50).
 async function full(){
  const r=report();
  const b=await backlogFor(r,{limit:10}).catch(()=>null);
  return {...r,backlog:b?{total:b.total,takeable:b.takeable,fillable:b.fillable,excluded:b.excluded,accounted_total:b.accounted_total,accounted_counts:b.accounted_counts,entries:b.entries}:null};
 }
 // What hub.idle says: who is free, and for which projects they may take work.
 function idleData(r:CapacityReport){
  const free=r.nodes.filter(n=>n.free>0);
  const agents:Record<string,number>={};
  for(const n of free)for(const a of n.agents_ready)agents[a]=(agents[a]??0)+n.free;
  return {free:r.free,nodes:free.length,queue_open:r.queue.open,takeable:0,agents,
   ...r.queue.notes.length?{notes:r.queue.notes,requirements:r.queue.requirements}:{},
   any_project:free.some(n=>n.projects==='all'),
   projects_with_free_agents:r.projects.filter(p=>p.free>0).map(p=>p.repo),
   free_nodes:free.map(n=>({pin:n.pin,name:n.name,free:n.free,projects:n.projects,agents:n.agents_ready,models:n.models,provides:n.provides}))};
 }

 // hub.idle on the transition into "agents free and nothing they may take, in the queue or the backlog",
 // hub.busy when that stops. Nothing polls: an event that may change it schedules one check after delayMs,
 // which also lets the pump hand out what it can first and gathers a burst of events into one check. A
 // second hub.idle within quietMs of the last waits for the end of that time (one check, then).
 // hub.low, apart from it: when free slots have nothing they may take (the deficit) becomes more than
 // none, grows, or a slot frees while it lasts (a task finished and nothing waits for that agent), with
 // the numbers and what would fill them; at most one per lowMs, the last change told after it.
 // hub.underused: free agents and backlog entries they may take, while the queue has nothing for them;
 // told when that starts and when what it says changes (the free slots, the entries matched to them), at
 // most one per lowMs, the last change told after it; hub.used when it stops (once told).
 // The lead's turn (turns.ts): what hub.underused lists waits for the lead's answer. With ask in it, it is
 // a question: an entry the lead was not asked about yet, or one still unanswered 10, 20, 40, then every 60
 // minutes after; at most one question per askMs, so that what comes up together is asked together. The
 // routine ones nobody answered for leadWaitMs after the lead was first asked go to auto-fill. Without a lead
 // (none connected for graceMs, or no lead token at all) auto-fill does not wait.
 function watch(w:{delayMs?:number,quietMs?:number,lowMs?:number,leadWaitMs?:number,fillWaitMs?:number,askMs?:number,graceMs?:number,
  // A minute of the spacing between questions (tests make it short).
  minuteMs?:number}={}){
  const delayMs=w.delayMs??5000,quietMs=w.quietMs??60_000,lowMs=w.lowMs??30_000;
  const minuteMs=w.minuteMs??60_000,leadWaitMs=w.fillWaitMs??w.leadWaitMs??30*60_000,askMs=w.askMs??5*60_000,graceMs=w.graceMs??5*60_000;
  // A lead that reconnects, or a hub that just started, is no hub without a lead.
  let goneSince:number|null=null;
  const leadThere=()=>{
   if(!o.lead)return false;
   if(o.lead()){goneSince=null;return true}
   goneSince??=store.now();
   return store.now()-goneSince<graceMs&&db.exists('token',{scope:'brain',revoked_at:null});
  };
  const newest=(types:string[])=>db.get<{type:string,ts:number,data:string}>('event',{type:oneOf(types)},{order:[['seq','desc']],cols:['seq','type','ts','data']});
  const last=newest(['hub.idle','hub.busy']);
  let idle=last?.type==='hub.idle',lastIdle=newest(['hub.idle'])?.ts??-Infinity;
  const lastLowRow=newest(['hub.low']);
  let lastLow=lastLowRow?.ts??-Infinity;
  // The deficit and free slots last told, lowered as they fall, so growing again is told; null while there is no deficit.
  let low:{deficit:number,free:number}|null=lastLowRow?(()=>{const d=JSON.parse(lastLowRow.data);return {deficit:Number(d.deficit)||0,free:Number(d.free)||0}})():null;
  // What hub.underused last said (free slots and the entries matched), null when not underused (or hub.used said it ended).
  const signature=(free:number,takeable:number,top:{repo:string,number:number,next_role:string}[])=>JSON.stringify([free,takeable,top.map(backlogKey)]);
  const lastUnderRow=newest(['hub.underused','hub.used']);
  let under:string|null=lastUnderRow?.type==='hub.underused'?(()=>{const d=JSON.parse(lastUnderRow.data);return signature(Number(d.free)||0,Number(d.takeable_backlog)||0,Array.isArray(d.top)?d.top:[])})():null;
  let lastUnder=newest(['hub.underused'])?.ts??-Infinity;
  let timer:ReturnType<typeof setTimeout>|null=null,due=Infinity,stopped=false,checking=false,again=false;
  // The drain's reconciliation (reconcile.ts), and how many changes the watch heard: one heard while lead_actions
  // was read makes what it read stale, so that check tells nothing and looks again.
  const rec=o.actions?reconciler(store):null;
  let changes=0;
  // Since when (a seq) agents sit free with nothing to take while the quiet window holds hub.idle back: what told
  // the lead after it was told while they were free, as after a hub.idle (reconcile.ts).
  let heldSince:number|null=null;
  // One check at a time, at the earliest any change asked for.
  const schedule=(ms:number)=>{
   if(stopped)return;
   const at=Date.now()+Math.max(0,ms);
   if(timer&&due<=at)return;
   if(timer)clearTimeout(timer);
   due=at;timer=setTimeout(()=>void check(),Math.max(0,ms));
   (timer as {unref?:()=>void}).unref?.();
  };
  async function check(){
   if(timer)clearTimeout(timer);
   timer=null;due=Infinity;
   if(stopped)return;
   // The backlog is read asynchronously: a change meanwhile checks again once this one is done.
   if(checking){again=true;return}
   checking=true;
   try{await once()}
   catch{/* the next change checks again */}
   finally{checking=false;if(again&&!stopped){again=false;schedule(0)}}
  }
  async function once(){
   let r=report();
   // Free agents and nothing in the queue for them: what the backlog has for them.
   let b:BacklogReport|null=null;
   // The last event before the backlog was read: what came after may not be in it (hub.answered checks from here).
   const asOf=store.head();
   if(r.free>0&&r.queue.takeable===0&&o.backlog){
    b=await backlogFor(r,{all:true,accounted:true});
    if(stopped)return;
    r=report();
    if(b)b=current(b,r);
    // Where only what is given is worked on, free agents are no reason to ask for more.
    const given=givenOnly(db);
    if(b&&given.size){const asks=(e:{repo:string})=>!given.has(e.repo.toLowerCase());b={...b,entries:b.entries.filter(asks),...b.accounted?{accounted:b.accounted.filter(asks)}:{}}}
    // What only the lead may take further, asked about while agents are free (nudges.ts).
    try{o.nudges?.backlog(r.free,b?.accounted??[],b?{at:b.computed_at,still:a=>o.backlog!.stillWaits(a,b!.computed_at)}:undefined)}catch{/* asked again on the next check */}
   }
   const listens=!!o.lead?.(),lead=leadThere(),fill=o.autofill,turns=o.backlog?.turns;
   if(r.free===0)turns?.ended();
   let waits=b&&turns?turns.waiting(b.entries):null;
   // What free agents could take and nobody has answered; decided on while it was read: answered.
   const unanswered=()=>b?b.entries.filter(e=>e.takers.length&&(!waits||waits.has(e))):[];
   let open=unanswered();
   const now=store.now();
   // With a lead, its time runs from the first question about an entry, so nothing is given that it was not asked about.
   // Finishing what is begun (Kinetic's own pull requests) is the hub's, lead or not.
   // So are the routine steps where they wait for nobody (KINETIC_HUB_FILL_WAIT 0): free agents take them, and the lead
   // says where things go by importance, priority, holds and decisions, not one task at a time.
   const unasked=(e:MatchedEntry)=>!!fill&&(fill.finishing(e)||leadWaitMs===0&&fill.routine(e));
   const opensAt=(e:MatchedEntry)=>lead&&!unasked(e)?(waits?.get(e)?.first_asked_at??Infinity)+leadWaitMs:-Infinity;
   let left:(MatchedEntry|Left)[]=open;
   if(fill&&open.length){
    // Auto-fill first, for what the lead's time has passed on: what it opens is handed out by the pump, whose
    // events check again; this check ends here. Matched to the free slots apart, so that entries only the
    // lead may give do not hold the slots of those the hub may.
    const late=open.filter(e=>opensAt(e)<=now&&fill.routine(e));
    if(late.length){
     const f=await fill.fill({entries:o.backlog!.match(late,freeNodes(r)).entries},e=>!turns?.standing(e),o.backlog!.drafted);
     if(stopped)return;
     if(f.opened.length)return;
     // It read GitHub and opened nothing: what is left is told, and counted as asked, as things are now.
     r=report();b=current(b!,r);
     if(r.free===0)turns?.ended();
     waits=turns?turns.waiting(b.entries):null;
     open=unanswered();
    }
    left=open.flatMap((e):Left[]=>{
     if(lead&&unasked(e))return [];
     const why=fill.reason(e);
     if(why)return [{...e,not_autofilled:why.not,...why.detail?{detail:why.detail}:{}}];
     // Neither opened nor refused: no longer there.
     if(opensAt(e)<=now)return [];
     return [{...e,not_autofilled:'lead-first',detail:`the hub gives it itself after ${new Date(Number.isFinite(opensAt(e))?opensAt(e):now+leadWaitMs).toISOString().slice(0,16)}Z if the lead has not answered`}];
    });
   }
   // Entries are told by what they are in the report: the copies above keep repo, number and role.
   const turnOf=(e:MatchedEntry)=>{for(const [k,v] of waits??[])if(k.repo===e.repo&&k.number===e.number&&k.next_role===e.next_role)return v;return null};
   const againAt=(e:MatchedEntry)=>{const t=turnOf(e);return !t||t.asked_at===null?-Infinity:t.asked_at+askAgainMs(t.asked,minuteMs)};
   // A question is about every entry without an answer, those asked about least first when there are more than
   // it can hold: one that had to wait for a free slot would be a question of its own later. A lead that is
   // away is asked when it is back.
   const soonest=left.length&&listens?Math.max(Math.min(...left.map(againAt)),(turns?.lastAsked()??-Infinity)+askMs):Infinity;
   const ask=!!turns&&soonest<=now;
   const top=ask?left.map((e,i)=>({e,i,n:turnOf(e)?.asked??0})).sort((a,b)=>a.n-b.n||a.i-b.i).slice(0,askMost).map(x=>x.e):left.filter(e=>e.assign).slice(0,10);
   // Nothing else may happen until then: look again when the next question is due, the lead's time is over, a
   // deferral ends by its time (one that ended while the backlog was read was still left out of it: read it once
   // more), or a lead that went away has been gone for good.
   const next=Math.min(ask?Infinity:soonest,...lead?open.filter(e=>fill?.routine(e)).map(opensAt).filter(at=>at>now):[],turns?.nextEnd(b?.computed_at)??Infinity);
   if(Number.isFinite(next))schedule(Math.min(Math.max(next-now,delayMs),86_400_000));
   if(lead&&!listens&&open.length)schedule(Math.max(goneSince!+graceMs-now,delayMs));
   const underused=!!b&&r.free>0&&r.queue.takeable===0&&top.length>0;
   // Idle: free with nothing real to take. Free beside takeable backlog is underused, not idle.
   const idleNow=r.idle&&!underused;
   if(!(idleNow&&!idle&&now-lastIdle<quietMs))heldSince=null;
   else heldSince??=store.head();
   // Idle: what lead_actions holds, read after the backlog. A change heard meanwhile, or a failed read, leaves the
   // reconciliation to the next check; hub.idle goes on as before.
   let drain:ReturnType<NonNullable<typeof rec>['plan']>|null=null;
   if(idleNow&&rec){
    const heard=changes;
    const rows=await o.actions!.list().catch(()=>null);
    if(stopped)return;
    if(rows&&heard===changes)drain=rec.plan(rows,b?.accounted??[],heldSince);
    else schedule(delayMs);
   }
   if(idleNow!==idle){
    if(idleNow&&now-lastIdle<quietMs)schedule(lastIdle+quietMs-now);
    else{
     const was=idle;
     idle=idleNow;
     if(idle)lastIdle=now;
     // Out of idle into underused: hub.underused says so; hub.busy is for agents taken up.
     if(idle||!(was&&underused))store.write(emit=>{
      emit(idle?'hub.idle':'hub.busy','hub',idle?{...idleData(r),...drain?{lead_actions:drain.summary}:{}}:{free:r.free,running:r.running,queue_open:r.queue.open,takeable:r.queue.takeable},false);
     });
    }
   }
   // Free agents with nothing they may take, whether other work still runs or the queue drained: reconciled when the
   // follow-ups differ from those last told (one opened, one ended), not per slot that frees or per idle spell; a
   // note only for a new one.
   if(drain?.changed)store.write(emit=>rec!.write(emit,drain!));
   if(underused){
    const sig=signature(r.free,b!.takeable,top);
    if(sig!==under||ask){
     if(now-lastUnder<lowMs)schedule(lastUnder+lowMs-now);
     else{
      lastUnder=now;under=sig;
      // ask: the lead is to answer these entries; again: how many of them it was asked about before. null: news, not a question.
      const asks={ask:ask?{entries:top.length,again:top.filter(e=>(turnOf(e)?.asked??0)>0).length}:null};
      store.write(emit=>emit('hub.underused','hub',{free:r.free,takeable_backlog:b!.takeable,fillable:b!.fillable,backlog_total:b!.total,...asks,top,as_of:asOf},false));
      if(ask){
       turns!.asked(top);
       // The next question and the end of the lead's time are worked out from what was just asked.
       schedule(delayMs);
      }
     }
    }
   }else if(under!==null){
    under=null;
    store.write(emit=>emit('hub.used','hub',{free:r.free,running:r.running,takeable_backlog:b?.takeable??0,reason:r.free===0?'no-free':r.queue.takeable>0?'queue':'no-backlog'},false));
   }
   // hub.low is about open work that free agents cannot take (a requirement they lack, a project they did
   // not choose). Free agents with nothing open are idle, not short of work: hub.idle says so once.
   const d=r.replenish.length?r.deficit.total:0;
   if(d===0){low=null;return}
   const reason=!low?'deficit':d>low.deficit?'grew':r.free>low.free?'slot-freed':null;
   if(!reason){low={deficit:Math.min(low!.deficit,d),free:Math.min(low!.free,r.free)};return}
   if(now-lastLow<lowMs){schedule(lastLow+lowMs-now);return}
   lastLow=now;low={deficit:d,free:r.free};
   store.write(emit=>emit('hub.low','hub',{deficit:d,reason,free:r.free,running:r.running,open:r.queue.open,takeable:r.queue.takeable,
    by_node:r.deficit.by_node,by_project:r.deficit.by_project,replenish:r.replenish},false));
  }
  const off=store.listen(e=>{
   if(relevant(e)){changes++;schedule(delayMs)}
   // An episode of lead_actions opened or ended (its own scan): the drain's follow-ups may have changed.
   else if(rec&&(e.type==='hub.actionable'||e.type==='hub.action_end'))schedule(delayMs);
  });
  // Whatever the log last said may be stale after a restart: look once.
  schedule(delayMs);
  // look: something the log does not say may have changed (the lead came or went). pending: when the watch checks
  // next by itself (Date.now()'s time, Infinity for never) and whether a check runs now (tests: that it stopped).
  return {check,look:()=>schedule(delayMs),pending:()=>({due,checking}),stop(){stopped=true;off();if(timer)clearTimeout(timer);timer=null}};
 }
 return {report,watch,full,backlog:backlogFor};
}
export type Capacity=ReturnType<typeof capacity>;
