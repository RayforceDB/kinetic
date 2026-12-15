import {takes,toolsOf,type Coordinator,type Task} from './coordinator';
import {provides,unmet} from '../shared/bus';
import type {HubEvent,Store} from './store';
import {lastModelsOf} from './nodes';

// What the agents online can take now (HUB.md, The brain: capacity): how many are free, on which
// nodes, for which projects, and whether the queue holds anything they could take. The brain reads it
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

export function capacity(store:Store,coord:Coordinator){
 const {db}=store;
 function nodes(){
  return db.query<NodeRow,[]>(`SELECT n.pin,n.account,n.login,n.agents,n.projects,n.hold,n.detail,
   (SELECT COUNT(*) FROM attempt a WHERE a.node=n.pin AND a.outcome IS NULL) AS running FROM node n WHERE n.online=1 ORDER BY n.pin`).all()
   .map(n=>{
    const detail=JSON.parse(n.detail||'{}') as Record<string,unknown>;
    const free=n.hold?0:Math.max(0,n.agents-n.running);
    return {...n,chosen:JSON.parse(n.projects) as 'all'|string[],free,name:typeof detail.name==='string'?detail.name:null,tools:toolsOf(n.detail),
     agents_detail:(Array.isArray(detail.agents_detail)?detail.agents_detail:[]) as AgentDetail[],last:lastModelsOf(db,n.pin)};
   });
 }
 function report(){
  const online=nodes(),free=online.filter(n=>n.free>0);
  const open=db.query<Task,[]>("SELECT * FROM task WHERE state='open' ORDER BY priority DESC,id").all();
  const roles=new Map<string,boolean>();
  const hasRole=(t:Task)=>{const k=t.role+'\n'+t.repo.toLowerCase();if(!roles.has(k))roles.set(k,!!coord.role(t.role,t.repo));return roles.get(k)!};
  // Takeable: a free node may take it now (the pump hands it out at once, so after it this is 0 unless agents are short).
  const needs=new Map<number,string[]>(open.map(t=>[t.id,coord.needs(t)]));
  const takeable=open.filter(t=>hasRole(t)&&free.some(n=>takes(n,{...t,needs:needs.get(t.id)})));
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
  const count=(list:Task[],key:(t:Task)=>string)=>{const o:Record<string,number>={};for(const t of list)o[key(t)]=(o[key(t)]??0)+1;return o};

  // Projects: those registered, those with open tasks, and those nodes chose; named as registered.
  const names=new Map<string,string>();
  for(const p of db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1 ORDER BY full_name').all())names.set(p.full_name.toLowerCase(),p.full_name);
  for(const t of open)if(!names.has(t.repo.toLowerCase()))names.set(t.repo.toLowerCase(),t.repo);
  for(const n of online)if(n.chosen!=='all')for(const r of n.chosen)if(!names.has(r))names.set(r,r);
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
  const r={
   nodes_online:online.length,
   nodes_held:online.filter(n=>n.hold).length,
   nodes_free:free.length,
   agents_total:sum(n=>n.agents),
   running:sum(n=>n.running),
   free:sum(n=>n.free),
   waiting_for_person:db.query<{n:number},[]>("SELECT COUNT(*) AS n FROM task WHERE state='waiting'").get()!.n,
   queue:{open:open.length,takeable:takeable.length,by_project:count(open,t=>t.repo),by_role:count(open,t=>t.role),requirements,notes},
   by_agent,
   projects,
   nodes:online.map(n=>({pin:n.pin,name:n.name,login:n.login,agents:n.agents,running:n.running,free:n.free,hold:n.hold===1,projects:n.chosen,
    agents_ready:n.agents_detail.filter(d=>d?.state==='ready').map(d=>d.name),
    // The toolchains it reported (null: it did not say, so it takes no task that requires any) and the requirements they meet.
    tools:n.tools,provides:provides(n.tools).concat(Object.keys(n.tools??{}).filter(k=>k.startsWith('pkg:'))),
    // Each ready agent's model: chosen by the owner ('default': the CLI decides), and what it last ran on here.
    models:Object.fromEntries(n.agents_detail.filter(d=>d?.state==='ready').map(d=>[d.name,{configured:typeof d.model==='string'&&d.model?d.model:'default',actual:n.last.get(d.name)??null}]))})),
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
 function watch(o:{delayMs?:number,quietMs?:number}={}){
  const delayMs=o.delayMs??5000,quietMs=o.quietMs??60_000;
  const last=db.query<{type:string,ts:number},[]>("SELECT type,ts FROM event WHERE type IN ('hub.idle','hub.busy') ORDER BY seq DESC LIMIT 1").get();
  let idle=last?.type==='hub.idle',lastIdle=db.query<{ts:number},[]>("SELECT ts FROM event WHERE type='hub.idle' ORDER BY seq DESC LIMIT 1").get()?.ts??-Infinity;
  let timer:ReturnType<typeof setTimeout>|null=null,stopped=false;
  const schedule=(ms:number)=>{
   if(timer||stopped)return;
   timer=setTimeout(check,Math.max(0,ms));
   (timer as {unref?:()=>void}).unref?.();
  };
  function check(){
   timer=null;
   if(stopped)return;
   const r=report();
   if(r.idle===idle)return;
   const now=store.now();
   if(r.idle&&now-lastIdle<quietMs){schedule(lastIdle+quietMs-now);return}
   idle=r.idle;
   if(idle)lastIdle=now;
   store.write(emit=>emit(idle?'hub.idle':'hub.busy','hub',idle?idleData(r):{free:r.free,running:r.running,queue_open:r.queue.open,takeable:r.queue.takeable},false));
  }
  const off=store.listen(e=>{if(relevant(e))schedule(delayMs)});
  // Whatever the log last said may be stale after a restart: look once.
  schedule(delayMs);
  return {check,stop(){stopped=true;off();if(timer)clearTimeout(timer);timer=null}};
 }
 return {report,watch};
}
export type Capacity=ReturnType<typeof capacity>;
