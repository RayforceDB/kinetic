import type {Rdb} from './rdb';
import type {KeyObject} from 'node:crypto';
import {asleep,drop,forget,sleep} from './sleep';
import {codes,type Ready,type TaskAssign,type TaskCancel,type Tools,type YieldReason} from '../shared/bus';
import {hostname} from 'node:os';
// Imported, not read at run time, so the version travels with the code.
import pkg from '../../package.json';
import {taskScratch} from './scratch';
import {cleanArgs,cleanupArgs} from '../shared/cleanup';
import {cleaner} from './clean';
import {resources} from './resources';
import {busClient,type BusState} from './bus-client';
import {outbox} from './outbox';
import {runAgent,type AgentRun,type Progress} from './agent-run';
import {ceiling,want,readSettings,writeSettings,recordStart,recordEnd,closeLeftOpen,contribution,usageTotals,REASON,type Usage,type UsageTotals,type Want,type Settings,type Contribution} from './settings';
import {record,recent,type Activity} from './activity';
import {busUrl,login} from './pair';
import {hostName,machineOf} from './machine';
import {projectScope,type Scope} from './project-scope';
import {formatHours,limitState} from './limits';
import {serve} from './control';
import {agentChoice,agentLimit,blocked,boundQuotas,hasRoom,QUOTA_MAX,quotaBlock,usableReset,readAgents,setAgent} from './agents';
import {offers,plan,type Plan} from './run-plan';
import {agentBin,harness,stateDir,type AgentName,type Effort} from './harness';
import {readRecover} from './recover';
import {detectTools} from './toolchain';
import {network,type NetworkMode} from './network';
import {retryFile,updateMode,updates,type UpdateView} from './update';

// The node: one bus connection, up to N agents, and the contributor's choices. Everything here
// happens because something happened: the hub assigned or cancelled, an agent finished, the
// contributor changed a setting (the control socket), or the one scheduled moment when want()
// changes by itself (an hour boundary, midnight, a quota reset) arrived.
export type RunView={task:string,attempt:number,parent?:string,repo:string,kind:string,number:number,role:string,title:string,started:number,continued:boolean,agent:AgentName}&Progress;
// Each agent CLI: whether it is enabled, out of quota (until), how many tasks it runs and what it used.
// effort: optional, as a dashboard may follow an older node that sends none. atOnce: its own limit of tasks
// at once (null: none); limit: what it may run now, within the node's limit; both optional likewise.
export type AgentView={name:AgentName,label:string,enabled:boolean,quotaUntil:number|null,model:string|null,effort?:Effort|null,atOnce?:number|null,limit?:number,running:number,usage:UsageTotals};
// offer: what the node offers the hub now (its ready's agents: 0 while it stops, drains for an update or has
// no enabled agent installed; fewer while stopping or finishing runs linger) and held, the slots
// runs hold (a run replaced by a newer attempt of its task holds none). Older nodes send neither.
export type Snapshot={hub:string,login?:string,connection:BusState,want:Want,offer?:{agents:number,held:number},reason?:string,settings:Settings,running:RunView[],outbox:number,
 activity:Activity[],scope:Scope,limits:{hours:string|null,inside:boolean,today:number,cap:number|null},contribution:Contribution,usage:UsageTotals,agents:AgentView[],
 network?:{mode:NetworkMode,chosen:NetworkMode,pending:boolean},tools?:Tools|null,update?:UpdateView};
export type NodeOptions={
 db:Rdb,origin:string,publicKey:string,key:KeyObject,
 // The command of each agent; one not given is looked up on PATH and in ~/.kinetic/tools/bin.
 bins?:Partial<Record<AgentName,string>>,
 state?:string, // ~/.kinetic: each agent's login and config
 work:string,gitBase?:string,socket?:string,
 WebSocket?:typeof WebSocket,log?:(s:string)=>void,now?:()=>Date,keep?:boolean,
 env?:Record<string,string|undefined>,
 // The toolchains agents can run (default: detectTools); asked at start and after each task, which may have installed one.
 tools?:()=>Promise<Tools>,
 // This node's version (default: the package's) and how long an update waits for running tasks (default 2 hours).
 version?:string,drainMs?:number,
 // The host's name, for ready's machine (default: hostName(); null: say none).
 host?:string|null,
 // Where cleaning looks and whether this is Kinetic's own container (clean.ts), for tests.
 clean?:{tmp?:string,root?:string,isolated?:()=>boolean},
};
const MAX_WAIT=2**31-1;

export function startNode(o:NodeOptions){
 const {db}=o,now=o.now??(()=>new Date()),log=o.log??(()=>{});
 const box=outbox(db);
 // This process runs nothing yet: what the attempt log still shows as running ended with the last one.
 closeLeftOpen(db,(o.now??(()=>new Date()))());
 boundQuotas(db,now());
 // Every run whose agent has not ended, keyed TASK#ATTEMPT. replaced: the hub gave its task a new
 // attempt here, which holds the slot now; the old one is stopping.
 const runs=new Map<string,{a:TaskAssign,run:AgentRun,started:number,continued:boolean,agent:AgentName,replaced?:boolean}>();
 const state=o.state??stateDir(),bin=(name:AgentName)=>o.bins?.[name]??agentBin(name,process.env,state);
 const scratch=taskScratch(db,state);
 const cleaning=cleaner({db,state,work:o.work,keep:o.socket?[o.socket]:[],running:()=>runs.size,unsent:()=>box.size(),changed:()=>{if(!stopped)refresh()},...o.clean});
 // Which agent runs the next task: of those that may take work and are installed, the one running
 // the fewest now; on a tie, the one that started a task longest ago, so work goes round.
 const picked=new Map<AgentName,number>();let picks=0;
 function choose(usable:AgentName[]):AgentName|null{
  const load=(n:AgentName)=>held().filter(r=>r.agent===n).length;
  const ready=usable.filter(n=>bin(n));
  if(!ready.length)return null;
  return ready.reduce((best,n)=>load(n)<load(best)||(load(n)===load(best)&&(picked.get(n)??-1)<(picked.get(best)??-1))?n:best);
 }
 // The toolchains found, once looked for; the hub sends a task that requires one only to a node that has it.
 let tools:Tools|null=null,looking:Promise<void>|null=null,again=false;
 function lookForTools(){
  if(looking){again=true;return looking}
  looking=(async()=>{
   do{again=false;
    try{
     const found=await (o.tools??(()=>detectTools(state,{env:{...process.env,...o.env}})))();
     if(JSON.stringify(found)!==JSON.stringify(tools)){tools=found;if(!stopped)bus.refresh();changed()}
    }catch(e){log(`could not look for toolchains: ${(e as Error).message}`)}
   }while(again&&!stopped);
  })().finally(()=>{looking=null});
  return looking;
 }
 const listeners=new Set<()=>void>();
 let wasOnline=false,queued=false,wake:ReturnType<typeof setTimeout>|undefined,stopped=false;
 // Many events arrive together (a chunk of agent output); watchers get one update for them.
 function changed(){if(queued)return;queued=true;queueMicrotask(()=>{queued=false;for(const f of listeners)try{f()}catch{};control?.publish()})}
 const active=()=>[...runs.values()].filter(r=>r.run.progress().phase!=='stopping');
 // The slots in use: every run still alive, stopping ones too (a stop takes a while, and one that
 // hangs must not let the node take more than its limit), but not one replaced by a newer attempt of
 // its task, whose slot that attempt took over. Runs end at most a minute after a stop (agent-run).
 const held=()=>[...runs.values()].filter(r=>!r.replaced);
 // The hub can release a cancelled run or a submitted result before the run ends locally.
 // Reserve its slot once, even if a stop interrupts the ACK wait or scratch sealing.
 const lingering=()=>held().filter(r=>r.run.finishing()||r.run.progress().phase==='stopping').length;
 const running=(name:AgentName)=>held().filter(r=>r.agent===name).length;
 const label=(a:TaskAssign)=>`${a.repo}${a.number?`#${a.number}`:''} ${a.role.name}`;
 // Stopping, the node is ready for nothing, and says so before it hands its work back.
 // An enabled agent that is not installed cannot take work either.
 // With it, what the hub's Nodes view shows the operators and this node's owner: its name and
 // version, how many agents it runs at most, why it takes less now, and each agent CLI's state.
 const host=o.host===undefined?hostName():o.host;
 // Only installed agents count: one that is not runs nothing, so its share of the node's limit is not offered.
 const offer=(w:Want)=>{
  const installed=w.usable.filter(n=>bin(n));
  if(stopped||cleaning.active()||!upd.accepting()||!installed.length)return 0;
  const most=ceiling(readSettings(db).agents,readAgents(db).filter(c=>installed.includes(c.name)));
  return Math.max(0,Math.min(w.agents,most)-lingering());
 };
 const ready=():Ready=>{
  const w=want(db,held().length,now()),st=readSettings(db),t=now(),machine=machineOf(login(db),host),recover=readRecover(state);
  return {agents:offer(w),projects:w.projects,
   name:hostname().slice(0,64),version,limit:Math.min(ceiling(st.agents,readAgents(db).filter(x=>x.enabled)),32),paused:st.paused||stopped,
   ...w.reason?{reason:REASON[w.reason]}:stopped?{reason:'stopping'}:cleaning.active()?{reason:'cleaning up'}:upd.reason()?{reason:upd.reason()!}:{},
   update:upd.ready(),
   ...tools?{tools}:{},...machine?{machine}:{},drafts:true,context:true,context_whole:true,project_work:true,...recover?{recover}:{},
   agents_detail:readAgents(db).slice(0,8).map(x=>({name:x.name,state:!x.enabled?'disabled' as const:!bin(x.name)?'missing' as const:blocked(x,t)?'quota' as const:'ready' as const,
    ...blocked(x,t)?{until:x.quotaUntil??0}:{},running:running(x.name),
    // Its own limit of tasks at once, when below the node's: a hub sends a task only it can run only while it has room.
    ...x.atOnce!==null&&x.atOnce<st.agents?{max:x.atOnce}:{},
    // The model chosen for it ('default': the CLI decides). Hubs before 1.1 take at most 64 characters: a longer name is left out, not cut.
    ...!x.model?{model:'default'}:x.model.length<=64?{model:x.model}:{},
    // The model tiers and highest effort it runs a role's task with, within the contributor's caps (run-plan.ts).
    ...offers(x)}))};
 };
 const version=o.version??pkg.version;
 // Updates (update.ts): the host's updater replaces this node when it is idle and older than the hub's latest release.
 const upd=updates({current:version,mode:()=>updateMode(state),running:()=>runs.size,drained:()=>bus.drained(10_000),drainMs:o.drainMs,
  handBack:()=>{for(const r of active())r.run.stop('stopped')},
  changed:()=>{if(!stopped)bus.refresh();changed()},log:s=>record(db,'update',s),now:()=>now().getTime(),retry:retryFile(state)});
 const bus=busClient({url:busUrl(o.origin),publicKey:o.publicKey,key:o.key,outbox:box,ready,assign,cancel,log,WebSocket:o.WebSocket,
  requests:{'node.clean':{
   valid:cleanArgs,
   run:p=>(p as {apply?:true}).apply?cleaning.clean():cleaning.look(),
  },'node.cleanup':{
   valid:cleanupArgs,
   run:async p=>{
    if(!cleanupArgs(p))throw Error('invalid cleanup');
    if(p.preview)return scratch.cleanup.apply(p.preview);
    const {token,...plan}=await scratch.cleanup.preview();return {...plan,preview:token};
   },
  },'node.resources':{
   valid:p=>p!==null&&typeof p==='object'&&!Array.isArray(p)&&Object.keys(p).length===0,
   run:()=>resources(o.work,{state,db}),
  }},
  // A room message for a running agent: into its workspace's inbox, where its hook shows it at the next step.
  latest:v=>upd.latest(v),
  update:u=>{const r=upd.remote(u.latest,u.by??'an operator');if(r.ok)record(db,'update',`@${u.by??'an operator'} asked this node to update to ${u.latest}`)},
  message:d=>{const r=runs.get(`${d.task}#${d.attempt}`);if(!r)return;r.run.deliver(d);record(db,'room',`${label(r.a)} · message #${d.seq} in ${d.room} for the agent`);changed()},
  onState:s=>{
   record(db,"connection",s.text);
   // The hub releases every attempt of a node whose socket closed, so ours are another agent's
   // now: stop them; what they did is in the outbox and goes when the node is back.
   if(s.kind!=='online'&&wasOnline)for(const r of active())r.run.stop('stopped');
   wasOnline=s.kind==='online';changed();
  }});

 function assign(a:TaskAssign){
  const id=`${a.task}#${a.attempt}`;
  if(runs.has(id))return {ok:true} as const;
  // A new attempt of a task this node still runs: the hub ended the old one (a cancel that has not
  // arrived, or a reconnect). It replaces the old run, which stops, and takes over its slot.
  for(const r of runs.values())if(r.a.task===a.task&&!r.replaced){r.replaced=true;r.run.stop('cancel');record(db,'cancelled',`${label(r.a)} · replaced by attempt ${a.attempt}`)}
  const w=want(db,held().length,now());
  // Refused, the attempt goes straight back to the hub (which does not read the refusal), after the
  // ready that says why, so it is not handed back here at once.
  const refuse=(message:string)=>{bus.refresh();box.put('task.yield',{task:a.task,attempt:a.attempt,reason:'limit'});changed();return {ok:false,code:codes.busy,message} as const};
  if(stopped||held().length>=w.agents)return refuse(w.reason?`not taking work: ${REASON[w.reason]}`:'no free agent');
  if(cleaning.active())return refuse('not taking work: cleaning up');
  if(!upd.accepting())return refuse(`not taking work: ${upd.reason()}`);
  // A role's model tier and effort (#84): only an agent that runs them within its caps takes the task;
  // none here, it goes back rather than running below them. The contributor's model, effort and caps as
  // they are now (#81): a change reaches the runs that start after it.
  const choices=readAgents(db);
  const plans=new Map<AgentName,Plan>(w.usable.map(n=>[n,plan(choices.find(c=>c.name===n)!,a.role)]));
  const able=w.usable.filter(n=>plans.get(n)!.ok);
  if(!able.length&&w.usable.some(n=>bin(n))){
   const why=[...plans.values()].find(p=>!p.ok) as {why:string}|undefined;
   record(db,'handed-off',`${label(a)} · not taken: ${why?.why??'no agent runs its model and effort'}`);
   return refuse(`no agent runs ${a.role.name}'s model and effort: ${why?.why??''}`);
  }
  // An agent with a limit of its own (kinetic limits agents NAME N) takes no task beyond it; the others may.
  const fits=able.filter(n=>bin(n)&&hasRoom(choices.find(c=>c.name===n)!,running(n)));
  if(able.length&&!fits.length)return refuse(`every agent that runs ${a.role.name} is at its own limit`);
  // Continuity: the agent asleep here that did the round before, else one of the kind that wrote the revision, when it fits.
  const z=asleep(db,o.work,a,now().getTime()),known=z&&fits.includes(z.agent)&&bin(z.agent)?z:null;
  const agent=known?known.agent:a.prefer_agent&&fits.includes(a.prefer_agent as AgentName)&&bin(a.prefer_agent as AgentName)?a.prefer_agent as AgentName:choose(fits);
  if(!agent)return refuse('no enabled agent is installed');
  const run0=plans.get(agent) as Extract<Plan,{ok:true}>;
  picked.set(agent,++picks);
  const continued=a.journal.length>0||a.patch.length>0;
  const sub=a.parent?` · subtask of ${a.parent}`:'';
  recordStart(db,{...a,continued,agent},now());
  record(db,continued?'resumed':'started',`${label(a)} · ${agent} · ${continued?`continuing another agent's work (${a.journal.length} events${a.patch?', changes applied':''})`:a.title.slice(0,80)}${sub}`);
  const run=runAgent(a,{beginScratch:scratch.begin,
   // Submission already marks this run as finishing. Send the reduced offer before
   // task.done can trigger another assignment; run.end restores it after sealing.
   submitDone:(done,signal)=>{bus.refresh();return bus.submitDone(done,signal)},
   work:o.work,agent,bin:bin(agent)!,model:run0.model,effort:run0.effort,...run0.tier?{tier:run0.tier}:{},state,gitBase:o.gitBase,keep:o.keep,env:o.env,now,wake:known&&{session:known.session,dir:known.dir},keepSession:a.parent===undefined,tools:tools??undefined,
   send:(method,params)=>box.put(method,params),progress:changed,
   room:(tool,room)=>record(db,'room',`${label(a)} · ${tool}${room?' '+room:''}`),
   // The hub must hear "no capacity" before the yield, or it hands the task straight back.
   quota:until=>{blockAgent(agent,until);refresh()}});
  runs.set(id,{a,run,started:now().getTime(),continued,agent});
  run.end.then(end=>{
   runs.delete(id);
   const outcome=end.outcome==='yielded'?'yielded':end.outcome;
   recordEnd(db,a.task,a.attempt,outcome,end.reason,now(),run.progress().usage);
   // It sleeps until the next round (sleep.ts). A woken one sleeps on in its session, now as the newer task's.
   // One whose woken run failed is not gone on with again: the session may be what fails. Handed back, it still may be.
   const session=run.session();
   if(end.outcome==='failed'&&known)forget(db,known.task);
   if(end.outcome==='done'&&a.parent===undefined){
    if(session)sleep(db,o.work,state,{task:a.task,repo:a.repo,agent,session,dir:run.dir},now().getTime());
    if(session&&session===known?.session)forget(db,known.task);
   }
   if(session)drop(db,state,agent,session);
   if(end.outcome==='done')record(db,'finished',`${label(a)} · done`);
   else if(end.outcome==='yielded')record(db,'handed-off',`${label(a)} · handed back (${end.reason}) with its journal and changes`);
   else if(end.outcome==='cancelled')record(db,'cancelled',`${label(a)} · cancelled by the hub`);
   else if(end.outcome==='handed-off')record(db,'handed-off',`${label(a)} · handed off to ${end.reason==='queue'?'the queue':'@'+end.reason.replace(/^@/,'')}`);
   else record(db,'failed',`${label(a)} · ${end.reason.slice(0,140)}`);
   if(end.quota)blockAgent(agent,end.quota.until);
   refresh();upd.idle();
   // The agent may have installed a toolchain the hub should hear of.
   void lookForTools();
  },e=>{runs.delete(id);log(`run ${id} crashed: ${(e as Error)?.message}`);refresh();upd.idle()});
  refresh();
  return {ok:true} as const;
 }
 // A handoff the agent made is released by the hub as a cancel with reason 'handoff': the agent stops,
 // the workspace goes as a last checkpoint, and the outbox keeps flushing.
 // One agent out of quota takes no work until its reset; the others keep working.
 function blockAgent(name:AgentName,until:number){
  // Without a usable reset time ahead, it rests QUOTA_FALLBACK; at most QUOTA_MAX; a block that has ended is no block.
  const t=now(),at=quotaBlock(agentChoice(db,name),until,t);
  if(at===null)return;
  setAgent(db,name,{quotaUntil:at});
  const reset=usableReset(until,t);
  record(db,'settings',`${harness(name).limit} · ${name} takes work again at ${new Date(at).toLocaleString()}${!reset?' (no reset time reported)':reset<until?` (the reported reset is more than ${QUOTA_MAX/86_400_000} days ahead)`:''}`);
 }
 function cancel(c:TaskCancel){
  const r=runs.get(`${c.task}#${c.attempt}`);if(!r)return;
  r.run.stop(/^handoff\b/.test(c.reason)?'handoff':'cancel');
  // The hub no longer counts it: until it ended, the node offers one agent less.
  refresh();
 }
 // Applies the current choices: hands back work beyond what may run now, tells the hub, and
 // schedules the next moment the answer changes by itself.
 function refresh(){
  if(stopped)return;
  const w=want(db,held().length,now());
  // The hub hears the new capacity first: a yield it got before would come straight back.
  bus.refresh();
  // An agent that was disabled or ran out of quota hands its tasks back; the others carry on.
  if(w.agents>0)for(const r of active())if(!w.usable.includes(r.agent))r.run.stop(readAgents(db).some(x=>x.name===r.agent&&blocked(x,now()))?'quota':'paused');
  // An agent above a limit of its own that was lowered hands back its newest tasks, like the node above its own.
  for(const x of readAgents(db)){
   if(x.atOnce===null)continue;
   const mine=active().filter(r=>r.agent===x.name);
   if(mine.length>x.atOnce)for(const r of mine.sort((p,q)=>q.started-p.started).slice(0,mine.length-x.atOnce))r.run.stop('limit');
  }
  const running=active();
  if(running.length>w.agents){
   const why:YieldReason=w.reason==='paused'||w.reason==='disabled'?'paused':w.reason==='quota'?'quota':'limit';
   for(const r of running.sort((x,y)=>y.started-x.started).slice(0,running.length-w.agents))r.run.stop(why);
  }
  clearTimeout(wake);wake=undefined;
  if(w.wake!==undefined)wake=setTimeout(refresh,Math.min(MAX_WAIT,Math.max(0,w.wake-now().getTime()+50)));
  changed();
 }
 // Totals include what running attempts used so far.
 function withRunning(t:UsageTotals,agent?:AgentName):UsageTotals{
  const add=(a:Usage)=>{const r={...a};for(const x of runs.values()){if(agent&&x.agent!==agent)continue;const u=x.run.progress().usage;r.input_tokens+=u.input_tokens;r.output_tokens+=u.output_tokens;if(u.cost_usd!==undefined)r.cost_usd=(r.cost_usd??0)+u.cost_usd}return r};
  return {today:add(t.today),total:add(t.total)};
 }
 function snapshot():Snapshot{
  const w=want(db,held().length,now()),lim=limitState(db,now()),settings=readSettings(db);
  return {hub:o.origin,login:login(db),connection:bus.state(),want:w,offer:{agents:offer(w),held:held().length},...w.reason?{reason:REASON[w.reason]}:{},settings,
   running:[...runs.values()].map(r=>({task:r.a.task,attempt:r.a.attempt,...r.a.parent?{parent:r.a.parent}:{},repo:r.a.repo,kind:r.a.kind,number:r.a.number,role:r.a.role.name,title:r.a.title,started:r.started,continued:r.continued,agent:r.agent,...r.run.progress()})),
   outbox:box.size(),activity:recent(db,40),scope:projectScope(db),
   limits:{hours:lim.hours?formatHours(lim.hours):null,inside:lim.inside,today:lim.today,cap:lim.daily},contribution:contribution(db,now()),usage:withRunning(usageTotals(db,now())),
   agents:readAgents(db).map(x=>({name:x.name,label:harness(x.name).label,enabled:x.enabled,quotaUntil:blocked(x,now())?x.quotaUntil:null,model:x.model,effort:x.effort,atOnce:x.atOnce,limit:agentLimit(x,settings.agents),running:running(x.name),usage:withRunning(usageTotals(db,now(),x.name),x.name)})),
   network:network(state,{...process.env,...o.env}),tools,update:upd.view()};
 }
 const control=o.socket?serve(o.socket,{changed:note=>{record(db,'settings',note||'Settings changed');upd.refresh();refresh()},state:snapshot,
  // The host's updater (kinetic await-update), and the owner asking to update now (U, kinetic update).
  attach:send=>upd.attach(send),none:installed=>upd.none(installed),
  // A kinetic command beside the node works on a copy of the database and hands its changes back (kinetic.ts).
  snapshot:()=>db.snapshot(),apply:ops=>db.applyOps(ops),
  update:force=>!force&&upd.ready().state==='current'?{ok:false,text:`Kinetic ${version} is the latest release the hub knows`}:upd.request('asked by the owner')}):null;
 bus.start();refresh();void lookForTools();
 return {
  snapshot,refresh,bus,updates:upd,cleanup:scratch.cleanup,
  /** Looks for toolchains again; resolves once the hub has been told of a change. */
  tools:()=>lookForTools().then(()=>tools),
  subscribe(f:()=>void){listeners.add(f);return ()=>{listeners.delete(f)}},
  /** Hands every running attempt back ('stopped'), waits for the hub to have it, and closes. */
  async stop(grace=15000){
   if(stopped)return;stopped=true;clearTimeout(wake);upd.stop();bus.refresh();
   for(const r of runs.values())r.run.stop('stopped');
   let t:ReturnType<typeof setTimeout>|undefined;
   await Promise.race([Promise.allSettled([...runs.values()].map(r=>r.run.end)),new Promise(r=>t=setTimeout(r,grace))]);clearTimeout(t);
   await bus.drained(5000);
   bus.stop();control?.stop();
  },
 };
}
export type Node=ReturnType<typeof startNode>;
