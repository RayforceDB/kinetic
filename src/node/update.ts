import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {UpdateMode,UpdateState} from '../shared/bus';
import {newer} from '../shared/version';

// Updating the node (README, Updates). The hub says which release is the latest (hello, hub.latest).
// The node cannot replace its own container: the host's updater does (the wrapper's kinetic updater,
// a user service that kinetic up installs). It attaches to the running node through the control
// socket (kinetic await-update, by docker exec) and waits. When the node is older than the latest
// and updates are automatic, or its owner (U, kinetic update) or an operator asks, the node drains:
// it takes no new work and lets what runs finish. Once nothing runs and the hub has everything, it
// tells the updater, which installs the release and starts a new container. Tasks that run past
// drainMs (2 hours) are handed back with their journal and changes, as kinetic down does. Without an
// updater attached nothing drains: the owner sees the update and runs kinetic update.
export type {UpdateMode};
export type UpdatePhase=UpdateState['state'];
export type UpdateView={current:string,latest:string|null,mode:UpdateMode,updater:boolean,state:UpdatePhase,to?:string,by?:string,since?:number,deadline?:number};

const file=(state:string)=>join(state,'update');
/** Automatic unless the owner turned it off (kinetic update off writes ~/.kinetic/update). */
export function updateMode(state:string):UpdateMode{
 try{return existsSync(file(state))&&readFileSync(file(state),'utf8').split('\n')[0]!.trim()==='off'?'off':'auto'}catch{return 'auto'}
}
export function setUpdateMode(state:string,mode:UpdateMode){mkdirSync(state,{recursive:true});writeFileSync(file(state),mode+'\n')}

export type UpdaterOptions={
 current:string,mode:()=>UpdateMode,
 // Attempts running now; the node calls idle() when one ends.
 running:()=>number,
 // Resolves once the hub has what the node sent (its outbox is empty), or after a while.
 drained:()=>Promise<unknown>,
 // Hands every running attempt back (the drain took too long).
 handBack:()=>void,
 changed:()=>void,log:(s:string)=>void,now:()=>number,
 drainMs?:number,
 // The host did not replace the node this long after it was told: back to work, and no automatic try for retryMs.
 staleMs?:number,retryMs?:number,
};
export type Request={ok:boolean,text:string};

export function updates(o:UpdaterOptions){
 const drainMs=o.drainMs??2*3600_000,staleMs=o.staleMs??20*60_000,retryMs=o.retryMs??6*3600_000;
 let latest:string|null=null,told:string|null=null,backoff=0,stopped=false;
 let drain:{to?:string,by:string,since:number,deadline:number,timer:ReturnType<typeof setTimeout>,requested:boolean,stale?:ReturnType<typeof setTimeout>}|null=null;
 const waiting=new Set<(to:string)=>void>();
 const available=()=>newer(latest,o.current);
 const unref=(t:ReturnType<typeof setTimeout>)=>{(t as {unref?:()=>void}).unref?.();return t};
 function end(){if(!drain)return;clearTimeout(drain.timer);if(drain.stale)clearTimeout(drain.stale);drain=null}
 function begin(by:string){
  if(drain||stopped)return;
  const since=o.now(),to=available()?latest!:undefined;
  drain={...to?{to}:{},by,since,deadline:since+drainMs,requested:false,timer:unref(setTimeout(()=>{
   if(!drain||drain.requested)return;
   o.log(`Updating: tasks still run after ${Math.round(drainMs/60_000)} minutes · handing them back with their work`);o.handBack();
  },drainMs))};
  const n=o.running();
  o.log(`Updating${to?` to Kinetic ${to}`:''} (${by}) · ${n?`taking no new work; ${n} running task${n===1?'':'s'} finish first`:'nothing runs'}`);
  o.changed();idle();
 }
 function evaluate(){
  if(drain||stopped||!available())return;
  if(o.mode()==='auto'&&waiting.size&&o.now()>=backoff)begin('automatic');
 }
 /** Called when an attempt ended: the last one lets the update go ahead. */
 function idle(){
  if(!drain||drain.requested||o.running()>0)return;
  drain.requested=true;clearTimeout(drain.timer);
  void o.drained().then(()=>{
   const d=drain;if(!d||stopped)return;
   o.log(`Updating: nothing runs · the host replaces this node${d.to?` with Kinetic ${d.to}`:''} now`);
   for(const f of waiting)f(d.to??'latest');
   d.stale=unref(setTimeout(()=>{
    if(drain!==d)return;
    end();backoff=o.now()+retryMs;
    o.log('Updating: the host did not replace this node · taking work again; kinetic update tries again');o.changed();
   },staleMs));
   o.changed();
  });
  o.changed();
 }
 return {
  /** The hub's latest release. Says so once per release, and starts an automatic update when it may. */
  latest(v:string){
   latest=v;
   if(available()&&told!==v){told=v;o.log(`Kinetic ${v} is available (this is ${o.current}) · ${o.mode()==='auto'?'it updates itself when idle':'kinetic update installs it'}`);o.changed()}
   evaluate();
  },
  /** The host's updater attached; send is called with the version once the node is ready to be replaced. Returns the detach. */
  attach(send:(to:string)=>void){
   waiting.add(send);
   if(drain?.requested&&drain.stale)send(drain.to??'latest');
   else evaluate();
   o.changed();
   return ()=>{
    if(!waiting.delete(send))return;
    // No one left to replace the node: back to work.
    if(drain&&!waiting.size&&!drain.stale){o.log('Updating: the host updater went away · taking work again');end()}
    o.changed();
   };
  },
  /** The owner (U, kinetic update) asks to update now, whatever the mode. */
  request(by:string):Request{
   if(drain)return {ok:true,text:drain.requested?'Updating now':'Already updating: running tasks finish first'};
   if(!waiting.size)return {ok:false,text:'This node cannot replace itself here: run kinetic update in a terminal on this computer'};
   begin(by);return {ok:true,text:available()?`Updating to Kinetic ${latest}: running tasks finish first`:'Updating: running tasks finish first'};
  },
  /** An operator asked (node.update): only when the owner lets the node update itself. */
  remote(v:string,by:string):Request{
   latest=v;
   if(!available())return {ok:false,text:`Already on Kinetic ${o.current}`};
   if(o.mode()!=='auto'){o.log(`@${by} asked this node to update to ${v} · automatic updates are off: kinetic update installs it`);return {ok:false,text:'automatic updates are off'}}
   if(!waiting.size){o.log(`@${by} asked this node to update to ${v} · no host updater runs: kinetic update installs it`);return {ok:false,text:'no updater'}}
   if(!drain)begin(`asked by @${by}`);
   return {ok:true,text:'updating'};
  },
  idle,
  /** Settings changed (the mode, say). */
  refresh:evaluate,
  /** Whether the node takes new work: not while it drains for an update. */
  accepting:()=>!drain,
  reason:()=>drain?`updating${drain.to?` to ${drain.to}`:''}`:null,
  ready():UpdateState{
   const state=drain?(drain.requested?'updating':'draining'):available()?'available':'current';
   const to=drain?.to??(available()?latest!:undefined);
   return {mode:o.mode(),updater:waiting.size>0,state,...to?{to}:{}};
  },
  view():UpdateView{
   const r=this.ready();
   return {current:o.current,latest,mode:r.mode,updater:r.updater,state:r.state,...r.to?{to:r.to}:{},...drain?{by:drain.by,since:drain.since,deadline:drain.deadline}:{}};
  },
  stop(){stopped=true;end()},
 };
}
export type Updates=ReturnType<typeof updates>;

/** The line kinetic status, kinetic version and kinetic run say, or null when there is nothing to say. */
export function describeUpdate(u:UpdateView|null|undefined):string|null{
 if(!u)return null;
 if(u.state==='updating')return `Updating to Kinetic ${u.to??'the latest release'}: the host is replacing this node`;
 if(u.state==='draining')return `Updating to Kinetic ${u.to??'the latest release'} · taking no new work until running tasks finish`;
 if(u.state==='available')return `Kinetic ${u.to} is available (this is ${u.current}) · `+(u.mode==='auto'?(u.updater?'it updates itself when idle; kinetic update installs it now':'it updates itself when idle once kinetic up has started the updater; kinetic update installs it now'):'automatic updates are off: kinetic update installs it');
 return null;
}
/** The dashboard's banner, or null. */
export function updateBanner(u:UpdateView|null|undefined):string|null{
 if(!u)return null;
 if(u.state==='updating')return `Updating to Kinetic ${u.to??'the latest release'} · the node restarts in a moment`;
 if(u.state==='draining')return `Updating to Kinetic ${u.to??'the latest release'} · no new work; running tasks finish first`;
 if(u.state!=='available')return null;
 if(!u.updater)return `Kinetic ${u.to} is available · run kinetic update on this computer`;
 return `Kinetic ${u.to} is available · U to update now · `+(u.mode==='auto'?'it updates itself when idle':'automatic updates are off');
}
