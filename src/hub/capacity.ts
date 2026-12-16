import {draftsOf,reviewers,takes,toolsOf,type Coordinator,type Task} from './coordinator';
import {reviewsDraft} from './drafts';
import {provides,runsNeeds,unmet} from '../shared/bus';
import type {HubEvent,Store} from './store';
import {lastModelsOf} from './nodes';
import {newer} from '../shared/version';
import {overlaps} from './quality';
import {pausedRepos} from './registry';

// What the agents online can take now (HUB.md, The lead: capacity): how many are free, on which
// nodes, for which projects, and whether the queue holds anything they could take. The lead reads it
// with the MCP tool capacity, and hears hub.idle when free agents start sitting with nothing they may
// take (and hub.busy when that stops). Free counts as the coordinator's pump does: an online node not
// held by an operator, with fewer attempts running than the agents it offers; a task is takeable by
// a free node that chose its project, whose owner did not ask for the work, and that has the toolchains
// the task requires (its own requires, else its role's).

type NodeRow={pin:string,account:number|null,login:string|null,agents:number,projects:string,hold:number,detail:string,running:number};
type AgentDetail={name:string,state:string,until?:number,running?:number,model?:string};
// models: on the nodes it is enabled on, the models their owners chose for it (configured, 'default':
// the CLI decides) and the ones its latest attempt there actually ran on (actual), each with how many nodes.
type AgentKind={enabled_on:number,ready_on:number,quota_on:number,running:number,free:number,quota_until?:number,models:{configured:Record<string,number>,actual:Record<string,number>}};
export type CapacityReport=ReturnType<ReturnType<typeof capacity>['report']>;

// Events after which what is free, or what is open, may have changed. Not the busy ones (journal,
// checkpoints, usage): they change neither.
const quiet=new Set(['task.journal','task.checkpoint','task.usage','task.instructed']);
const relevant=(e:HubEvent)=>!quiet.has(e.type)&&/^(task|node|role|project)\./.test(e.type);

type Online={pin:string,name:string|null,account:number|null,free:number,hold:number,chosen:'all'|string[],tools:ReturnType<typeof toolsOf>,drafts?:boolean};
// Free slots against open tasks (those with a role): the most slots the open tasks can fill, each task
// one slot of a node that may take it (a matching, so ten free slots and ten tasks only one two-slot node
// may take leave a deficit of eight), and for each free node why the rest is not its to take.
// heldBack: a review of a draft revision and the writer's node it is not given to (coordinator.reviewers).
export function deficitOf(online:Online[],open:Task[],needs:Map<number,string[]>,projects:string[],heldBack:Map<number,string>=new Map()){
 const free=online.filter(n=>n.free>0);
 const eligible=free.map(n=>open.map((t,i)=>heldBack.get(t.id)!==n.pin&&takes(n,{...t,needs:needs.get(t.id),reviews:reviewsDraft(t)})?i:-1).filter(i=>i>=0));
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
  const reasons={no_tasks_for_projects:[] as string[],missing_tools:{} as Record<string,number>,project_not_chosen:0,author_excluded:0};
  for(const t of open){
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
export function capacity(store:Store,coord:Coordinator,latest:()=>string|null=()=>null){
 const {db}=store;
 function nodes(){
  return db.query<NodeRow,[]>(`SELECT n.pin,n.account,n.login,n.agents,n.projects,n.hold,n.detail,
   (SELECT COUNT(*) FROM attempt a WHERE a.node=n.pin AND a.outcome IS NULL) AS running FROM node n WHERE n.online=1 ORDER BY n.pin`).all()
   .map(n=>{
    const detail=JSON.parse(n.detail||'{}') as Record<string,unknown>;
    const free=n.hold?0:Math.max(0,n.agents-n.running);
    const version=typeof detail.version==='string'?detail.version:null,update=detail.update as {state?:unknown}|undefined;
    return {...n,chosen:JSON.parse(n.projects) as 'all'|string[],free,name:typeof detail.name==='string'?detail.name:null,tools:toolsOf(n.detail),drafts:draftsOf(n.detail),
     version,outdated:newer(latest(),version),updating:update?.state==='draining'||update?.state==='updating',
     agents_detail:(Array.isArray(detail.agents_detail)?detail.agents_detail:[]) as AgentDetail[],last:lastModelsOf(db,n.pin)};
   });
 }
 function report(){
  const online=nodes(),free=online.filter(n=>n.free>0);
  // A paused project's queued tasks are not for anyone until it is on again (coordinator.pump).
  const paused=pausedRepos(db);
  const open=db.query<Task,[]>("SELECT * FROM task WHERE state='open' ORDER BY priority DESC,id").all().filter(t=>t.parent!==null||!paused.has(t.repo.toLowerCase()));
  const roles=new Map<string,boolean>();
  const hasRole=(t:Task)=>{const k=t.role+'\n'+t.repo.toLowerCase();if(!roles.has(k))roles.set(k,!!coord.role(t.role,t.repo));return roles.get(k)!};
  // Takeable: a free node may take it now (the pump hands it out at once, so after it this is 0 unless agents are short).
  const needs=new Map<number,string[]>(open.map(t=>[t.id,coord.needs(t)]));
  // And the model tier and effort each runs with at least (its own or its role's): only a node with a ready agent that runs them takes it.
  const runs=new Map(open.map(t=>[t.id,coord.runNeeds(t)]));
  const can=(n:typeof online[number],t:Task)=>takes({...n,ready_agents:n.agents_detail},{...t,needs:needs.get(t.id),run:runs.get(t.id),reviews:reviewsDraft(t)});
  // A review of a draft revision is not the writer's node's to take while another node online (not held)
  // may take it, as the pump hands it out: it waits for that node.
  const heldBack=new Map<number,string>();
  for(const t of open){
   const writer=coord.reviewWriter(t);
   if(writer===null)continue;
   const eligible=online.filter(n=>!n.hold&&n.agents>0&&can(n,t));
   if(reviewers(eligible,writer).every(n=>n.pin!==writer))heldBack.set(t.id,writer);
  }
  const takeable=open.filter(t=>hasRole(t)&&free.some(n=>heldBack.get(t.id)!==n.pin&&can(n,t)));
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
   const e=runReqs.get(k)??{needs:k,open:0,takeable:0,nodes:online.filter(n=>!n.hold&&runsNeeds(n.agents_detail,r)).length,free_nodes:free.filter(n=>runsNeeds(n.agents_detail,r)).length};
   e.open++;if(takeableIds.has(t.id))e.takeable++;runReqs.set(k,e);
  }
  const run_needs=[...runReqs.values()].sort((a,b)=>b.open-a.open||a.needs.localeCompare(b.needs));
  for(const r of run_needs)if(r.free_nodes===0&&r.takeable<r.open)
   notes.push(`${r.open} open task${r.open===1?' needs':'s need'} ${r.needs}; ${r.nodes?'no free node runs it':'no node online runs it'}`);
  for(const t of open){
   const writer=heldBack.get(t.id);
   if(writer&&!takeableIds.has(t.id)&&free.some(n=>n.pin===writer&&can(n,t)))
    notes.push(`review of ${t.repo}#${t.number} (task ${t.id}) waits for a node other than its writer's`);
  }
  const count=(list:Task[],key:(t:Task)=>string)=>{const o:Record<string,number>={};for(const t of list)o[key(t)]=(o[key(t)]??0)+1;return o};

  // Projects: those registered, those with open tasks, and those nodes chose; named as registered.
  const names=new Map<string,string>();
  for(const p of db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1 ORDER BY full_name').all())if(!paused.has(p.full_name.toLowerCase()))names.set(p.full_name.toLowerCase(),p.full_name);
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
   if(d.state==='ready'){k.ready_on++;k.free+=n.free}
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
  const short=deficitOf(online,withRole,needs,projects.map(p=>p.repo),heldBack);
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
   waiting_for_person:db.query<{n:number},[]>("SELECT COUNT(*) AS n FROM task WHERE state='waiting'").get()!.n,
   queue:{open:open.length,takeable:takeable.length,by_project:count(open,t=>t.repo),by_role:count(open,t=>t.role),requirements,run_needs,notes},
   by_agent,
   projects,
   // Projects an operator paused: no work is taken in or handed out there (their queued tasks wait).
   paused:db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1 AND paused=1 ORDER BY lower(full_name)').all().map(p=>p.full_name),
   nodes:online.map(n=>({pin:n.pin,name:n.name,login:n.login,version:n.version,outdated:n.outdated,updating:n.updating,agents:n.agents,running:n.running,free:n.free,hold:n.hold===1,projects:n.chosen,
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

 // hub.idle on the transition into "agents free and nothing in the queue they may take", hub.busy
 // when it stops. Nothing polls: an event that may change it schedules one check after delayMs, which
 // also lets the pump hand out what it can first and gathers a burst of events into one check. A
 // second hub.idle within quietMs of the last waits for the end of that time (one check, then).
 // hub.low, apart from it: when free slots have nothing they may take (the deficit) becomes more than
 // none, grows, or a slot frees while it lasts (a task finished and nothing waits for that agent), with
 // the numbers and what would fill them; at most one per lowMs, the last change told after it.
 function watch(o:{delayMs?:number,quietMs?:number,lowMs?:number}={}){
  const delayMs=o.delayMs??5000,quietMs=o.quietMs??60_000,lowMs=o.lowMs??30_000;
  const last=db.query<{type:string,ts:number},[]>("SELECT type,ts FROM event WHERE type IN ('hub.idle','hub.busy') ORDER BY seq DESC LIMIT 1").get();
  let idle=last?.type==='hub.idle',lastIdle=db.query<{ts:number},[]>("SELECT ts FROM event WHERE type='hub.idle' ORDER BY seq DESC LIMIT 1").get()?.ts??-Infinity;
  const lastLowRow=db.query<{ts:number,data:string},[]>("SELECT ts,data FROM event WHERE type='hub.low' ORDER BY seq DESC LIMIT 1").get();
  let lastLow=lastLowRow?.ts??-Infinity;
  // The deficit and free slots last told, lowered as they fall, so growing again is told; null while there is no deficit.
  let low:{deficit:number,free:number}|null=lastLowRow?(()=>{const d=JSON.parse(lastLowRow.data);return {deficit:Number(d.deficit)||0,free:Number(d.free)||0}})():null;
  let timer:ReturnType<typeof setTimeout>|null=null,due=Infinity,stopped=false;
  // One check at a time, at the earliest any change asked for.
  const schedule=(ms:number)=>{
   if(stopped)return;
   const at=Date.now()+Math.max(0,ms);
   if(timer&&due<=at)return;
   if(timer)clearTimeout(timer);
   due=at;timer=setTimeout(check,Math.max(0,ms));
   (timer as {unref?:()=>void}).unref?.();
  };
  function check(){
   if(timer)clearTimeout(timer);
   timer=null;due=Infinity;
   if(stopped)return;
   const r=report();
   const now=store.now();
   if(r.idle!==idle){
    if(r.idle&&now-lastIdle<quietMs)schedule(lastIdle+quietMs-now);
    else{
     idle=r.idle;
     if(idle)lastIdle=now;
     store.write(emit=>emit(idle?'hub.idle':'hub.busy','hub',idle?idleData(r):{free:r.free,running:r.running,queue_open:r.queue.open,takeable:r.queue.takeable},false));
    }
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
  const off=store.listen(e=>{if(relevant(e))schedule(delayMs)});
  // Whatever the log last said may be stale after a restart: look once.
  schedule(delayMs);
  return {check,stop(){stopped=true;off();if(timer)clearTimeout(timer);timer=null}};
 }
 return {report,watch};
}
export type Capacity=ReturnType<typeof capacity>;
