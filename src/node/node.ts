import type {Database} from 'bun:sqlite';
import type {KeyObject} from 'node:crypto';
import {codes,type TaskAssign,type TaskCancel,type YieldReason} from '../shared/bus';
import {busClient,type BusState} from './bus-client';
import {outbox} from './outbox';
import {runAgent,type AgentRun,type Progress} from './agent-run';
import {want,readSettings,writeSettings,recordStart,recordEnd,contribution,usageTotals,REASON,type Usage,type UsageTotals,type Want,type Settings,type Contribution} from './settings';
import {record,recent,type Activity} from './activity';
import {busUrl,login} from './pair';
import {projectScope,type Scope} from './project-scope';
import {formatHours,limitState} from './limits';
import {serve} from './control';

// The node: one bus connection, up to N agents, and the contributor's choices. Everything here
// happens because something happened: the hub assigned or cancelled, an agent finished, the
// contributor changed a setting (the control socket), or the one scheduled moment when want()
// changes by itself (an hour boundary, midnight, a quota reset) arrived.
export type RunView={task:string,attempt:number,parent?:string,repo:string,kind:string,number:number,role:string,title:string,started:number,continued:boolean}&Progress;
export type Snapshot={hub:string,login?:string,connection:BusState,want:Want,reason?:string,settings:Settings,running:RunView[],outbox:number,
 activity:Activity[],scope:Scope,limits:{hours:string|null,inside:boolean,today:number,cap:number|null},contribution:Contribution,usage:UsageTotals};
export type NodeOptions={
 db:Database,origin:string,publicKey:string,key:KeyObject,
 claude:string,work:string,gitBase?:string,socket?:string,
 WebSocket?:typeof WebSocket,log?:(s:string)=>void,now?:()=>Date,keep?:boolean,
 env?:Record<string,string|undefined>,
};
const MAX_WAIT=2**31-1;

export function startNode(o:NodeOptions){
 const {db}=o,now=o.now??(()=>new Date()),log=o.log??(()=>{});
 const box=outbox(db);
 const runs=new Map<string,{a:TaskAssign,run:AgentRun,started:number,continued:boolean}>();
 const listeners=new Set<()=>void>();
 let wasOnline=false,queued=false,wake:ReturnType<typeof setTimeout>|undefined,stopped=false;
 // Many events arrive together (a chunk of agent output); watchers get one update for them.
 function changed(){if(queued)return;queued=true;queueMicrotask(()=>{queued=false;for(const f of listeners)try{f()}catch{};control?.publish()})}
 const active=()=>[...runs.values()].filter(r=>r.run.progress().phase!=='stopping');
 const label=(a:TaskAssign)=>`${a.repo}#${a.number} ${a.role.name}`;
 // Stopping, the node is ready for nothing, and says so before it hands its work back.
 const ready=()=>{const w=want(db,active().length,now());return {agents:stopped?0:w.agents,projects:w.projects}};
 const bus=busClient({url:busUrl(o.origin),publicKey:o.publicKey,key:o.key,outbox:box,ready,assign,cancel,log,WebSocket:o.WebSocket,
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
  const w=want(db,active().length,now());
  if(stopped||active().length>=w.agents)return {ok:false,code:codes.busy,message:w.reason?`not taking work: ${REASON[w.reason]}`:'no free agent'} as const;
  const continued=a.journal.length>0||a.patch.length>0;
  const sub=a.parent?` · subtask of ${a.parent}`:'';
  recordStart(db,{...a,continued},now());
  record(db,continued?'resumed':'started',`${label(a)} · ${continued?`continuing another agent's work (${a.journal.length} events${a.patch?', changes applied':''})`:a.title.slice(0,80)}${sub}`);
  const run=runAgent(a,{work:o.work,claude:o.claude,gitBase:o.gitBase,keep:o.keep,env:o.env,now,
   send:(method,params)=>box.put(method,params),progress:changed,
   room:(tool,room)=>record(db,'room',`${label(a)} · ${tool}${room?' '+room:''}`),
   // The hub must hear "no capacity" before the yield, or it hands the task straight back.
   quota:until=>{if(readSettings(db).quotaUntil===null){writeSettings(db,{quotaUntil:until});quotaNote(until)}refresh()}});
  runs.set(id,{a,run,started:now().getTime(),continued});
  run.end.then(end=>{
   runs.delete(id);
   const outcome=end.outcome==='yielded'?'yielded':end.outcome;
   recordEnd(db,a.task,a.attempt,outcome,end.reason,now(),run.progress().usage);
   if(end.outcome==='done')record(db,'finished',`${label(a)} · done`);
   else if(end.outcome==='yielded')record(db,'handed-off',`${label(a)} · handed back (${end.reason}) with its journal and changes`);
   else if(end.outcome==='cancelled')record(db,'cancelled',`${label(a)} · cancelled by the hub`);
   else if(end.outcome==='handed-off')record(db,'handed-off',`${label(a)} · handed off to ${end.reason==='queue'?'the queue':'@'+end.reason.replace(/^@/,'')}`);
   else record(db,'failed',`${label(a)} · ${end.reason.slice(0,140)}`);
   if(end.quota&&readSettings(db).quotaUntil===null){writeSettings(db,{quotaUntil:end.quota.until});quotaNote(end.quota.until)}
   refresh();
  },e=>{runs.delete(id);log(`run ${id} crashed: ${(e as Error)?.message}`);refresh()});
  refresh();
  return {ok:true} as const;
 }
 // A handoff the agent made is released by the hub as a cancel with reason 'handoff': the agent stops,
 // the workspace goes as a last checkpoint, and the outbox keeps flushing.
 const quotaNote=(until:number)=>record(db,'settings',until?`Claude usage limit · taking work again at ${new Date(until).toLocaleString()}`:'Claude usage limit · taking no work until kinetic resume');
 function cancel(c:TaskCancel){runs.get(`${c.task}#${c.attempt}`)?.run.stop(/^handoff\b/.test(c.reason)?'handoff':'cancel')}
 // Applies the current choices: hands back work beyond what may run now, tells the hub, and
 // schedules the next moment the answer changes by itself.
 function refresh(){
  if(stopped)return;
  const w=want(db,active().length,now()),running=active();
  // The hub hears the new capacity first: a yield it got before would come straight back.
  bus.refresh();
  if(running.length>w.agents){
   const why:YieldReason=w.reason==='paused'||w.reason==='disabled'?'paused':w.reason==='quota'?'quota':'limit';
   for(const r of running.sort((x,y)=>y.started-x.started).slice(0,running.length-w.agents))r.run.stop(why);
  }
  clearTimeout(wake);wake=undefined;
  if(w.wake!==undefined)wake=setTimeout(refresh,Math.min(MAX_WAIT,Math.max(0,w.wake-now().getTime()+50)));
  changed();
 }
 // Totals include what running attempts used so far.
 function withRunning(t:UsageTotals):UsageTotals{
  const add=(a:Usage)=>{const r={...a};for(const x of runs.values()){const u=x.run.progress().usage;r.input_tokens+=u.input_tokens;r.output_tokens+=u.output_tokens;if(u.cost_usd!==undefined)r.cost_usd=(r.cost_usd??0)+u.cost_usd}return r};
  return {today:add(t.today),total:add(t.total)};
 }
 function snapshot():Snapshot{
  const w=want(db,active().length,now()),lim=limitState(db,now());
  return {hub:o.origin,login:login(db),connection:bus.state(),want:w,...w.reason?{reason:REASON[w.reason]}:{},settings:readSettings(db),
   running:[...runs.values()].map(r=>({task:r.a.task,attempt:r.a.attempt,...r.a.parent?{parent:r.a.parent}:{},repo:r.a.repo,kind:r.a.kind,number:r.a.number,role:r.a.role.name,title:r.a.title,started:r.started,continued:r.continued,...r.run.progress()})),
   outbox:box.size(),activity:recent(db,40),scope:projectScope(db),
   limits:{hours:lim.hours?formatHours(lim.hours):null,inside:lim.inside,today:lim.today,cap:lim.daily},contribution:contribution(db,now()),usage:withRunning(usageTotals(db,now()))};
 }
 const control=o.socket?serve(o.socket,{changed:()=>{record(db,'settings','Settings changed');refresh()},state:snapshot}):null;
 bus.start();refresh();
 return {
  snapshot,refresh,bus,
  subscribe(f:()=>void){listeners.add(f);return ()=>{listeners.delete(f)}},
  /** Hands every running attempt back ('stopped'), waits for the hub to have it, and closes. */
  async stop(grace=15000){
   if(stopped)return;stopped=true;clearTimeout(wake);bus.refresh();
   for(const r of runs.values())r.run.stop('stopped');
   let t:ReturnType<typeof setTimeout>|undefined;
   await Promise.race([Promise.allSettled([...runs.values()].map(r=>r.run.end)),new Promise(r=>t=setTimeout(r,grace))]);clearTimeout(t);
   await bus.drained(5000);
   bus.stop();control?.stop();
  },
 };
}
export type Node=ReturnType<typeof startNode>;
