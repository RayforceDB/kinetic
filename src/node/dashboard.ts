import type {Rdb} from './rdb';
import {render,type View,type Job,type Agent} from './terminal-view';
import {ceiling,describeUsage,readSettings,writeSettings,pause as pauseNode,resume as resumeNode,MAX_AGENTS} from './settings';
import {formatHours,parseDaily,parseHours,readLimits,setDaily,setHours} from './limits';
import {agentChoice,readAgents,setAgent,signedIn} from './agents';
import {describeScope} from './project-scope';
import {picker,pickerKey,loaded,failed,applyPicker,type Picker,type ProjectItem} from './picker';
import {AGENT_NAMES,HARNESSES,type AgentName,type AuthState,type Effort} from './harness';
import {letter,type Key} from './keys';
import {describeChoice,modelPicker,modelKey,modelsAsked,type ModelPicker} from './model-picker';
import {mainModel} from '../shared/bus';
import type {Term} from './term';
import type {Snapshot} from './node';
import {updateBanner} from './update';

// The dashboard: the node's state as it changes, and every setting it can change. It draws from a
// Snapshot, which comes from the node in this process (kinetic start) or from the running node's
// control socket (kinetic, while the background container runs). A change is written to the node
// database, which this process shares with the node, and the node is told at once (`changed` on
// its socket, or a direct refresh); the new state comes back on the watch stream, and a short
// message says what happened. Read-only only when there is no way to reach the node.
export type Source={snapshot:()=>Snapshot|null,subscribe:(f:()=>void)=>()=>void};
export type Result={text:string,tone:'ok'|'bad'|'info'};
export type Control={
 pause():Promise<Result>,
 atOnce(delta:number):Promise<Result>,
 /** + and - on an agent's row: its own limit of tasks at once, within the node's (raised with it when it goes above). */
 agentAtOnce(name:AgentName,delta:number):Promise<Result>,
 setAgent(name:AgentName,on:boolean):Promise<Result>,
 /** The model and effort for an agent's next tasks; null: the CLI decides. Effort left out stays as it is. */
 model(name:AgentName,model:string|null,effort?:Effort|null):Promise<Result>,
 /** After a sign-in that worked: on, unless turned off on purpose. */
 signedIn(name:AgentName):Promise<Result>,
 projects(p:Picker):Promise<Result>,
 hours(text:string):Promise<Result>,
 daily(text:string):Promise<Result>,
 refresh():Promise<Result>,
 /** U: update now (the node drains first, then the host replaces it). */
 update?():Promise<Result>,
};
// What the dashboard does with an agent's CLI, inside the container.
export type AgentOps={
 status:(name:AgentName)=>Promise<AuthState>,
 install:(name:AgentName)=>Promise<boolean>,
 login:(name:AgentName)=>Promise<boolean>,
 apiKey:(name:AgentName,key:string)=>Promise<void>,
 projects:()=>Promise<ProjectItem[]>,
 /** The models the agent's CLI lists, or [] when it cannot say. */
 models?:(name:AgentName)=>Promise<string[]>,
};

/**
 * Settings changes on the node database; `apply` tells the node (its socket, or a refresh in this
 * process) and says whether it heard.
 */
export function dbControl(db:Rdb,apply:(note:string)=>Promise<boolean>|boolean,more:{update?:()=>Promise<Result>}={}):Control{
 const done=async(text:string,note=text):Promise<Result>=>await apply(note)?{text,tone:'ok'}:{text:`${text} · saved, but the node did not answer; it applies when the node starts`,tone:'bad'};
 const label=(n:AgentName)=>HARNESSES[n].label;
 return {
  async pause(){
   const p=!readSettings(db).paused;
   if(p)pauseNode(db);else{writeSettings(db,{enabled:true});resumeNode(db)}
   return done(p?'Paused · running tasks go back to the hub with their work':'Resumed · taking work again');
  },
  async atOnce(d){
   const s=readSettings(db),agents=Math.max(1,Math.min(MAX_AGENTS,s.agents+d));
   if(agents===s.agents)return {text:`Already ${agents===1?'at the lowest: 1':`at the highest: ${MAX_AGENTS}`} at once`,tone:'info'};
   writeSettings(db,{agents});return done(`Up to ${agents} at once`);
  },
  async agentAtOnce(name,d){
   // From what it may run now: its own limit or none, within the node's. - gives it one less; + one more, and only
   // + raises the node's with it.
   const total=readSettings(db).agents,a=agentChoice(db,name),cur=Math.min(a.atOnce??total,total);
   const next=Math.max(1,Math.min(MAX_AGENTS,cur+d));
   if(next===a.atOnce)return {text:`${label(name)} already ${next===1?'at the lowest: 1':`at the highest: ${MAX_AGENTS}`} at once`,tone:'info'};
   setAgent(db,name,{atOnce:next});
   if(next>total)writeSettings(db,{agents:next});
   return done(`${label(name)}: up to ${next} at once${next>total?` · the node up to ${next}`:''}`);
  },
  async setAgent(name,on){
   setAgent(db,name,on?{enabled:true}:{enabled:false,off:true});
   if(on&&!readSettings(db).enabled)writeSettings(db,{enabled:true});
   return done(on?`On: ${label(name)}`:`Off: ${label(name)} · its running tasks go back to the hub with their work`);
  },
  async model(name,model,effort){
   setAgent(db,name,effort===undefined?{model}:{model,effort});
   const e=effort===undefined?agentChoice(db,name).effort:effort;
   return done(`${label(name)} runs on ${model??'the model it chooses itself'}${e?` at ${e} effort`:''} from its next task · running tasks keep theirs`);
  },
  async signedIn(name){
   const was=agentChoice(db,name).enabled,on=signedIn(db,name);
   if(on&&!readSettings(db).enabled)writeSettings(db,{enabled:true});
   if(was||!on)return {text:`${label(name)} is signed in${on?'':' · it stays off, as you turned it off: Space turns it on'}`,tone:'ok'};
   return done(`${label(name)} is signed in and on`);
  },
  async projects(p){const s=applyPicker(db,p);return done(describeScope(s))},
  async hours(text){
   const t=text.trim();
   const h=!t||['any','off'].includes(t.toLowerCase())?null:parseHours(t);
   setHours(db,h);return done(h?`Active hours ${formatHours(h)} local time`:'Active hours: any time');
  },
  async daily(text){
   const t=text.trim();
   const d=!t||['none','off'].includes(t.toLowerCase())?0:parseDaily(t);
   setDaily(db,d);return done(d?`Daily cap: ${d} tasks`:'No daily cap');
  },
  async refresh(){return done('The node read its settings again','Settings read again')},
  ...more.update?{update:more.update}:{},
 };
}

const pad=(n:number)=>String(n).padStart(2,'0');
const dayOf=(d:Date)=>`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const stamp=(at:number,now:Date)=>{const d=new Date(at);return (dayOf(d)===dayOf(now)?'':`${pad(d.getMonth()+1)}-${pad(d.getDate())} `)+`${pad(d.getHours())}:${pad(d.getMinutes())}`};
const KIND:Record<string,string>={online:'online',connecting:'connecting',offline:'offline',unpaired:'not-paired',denied:'denied'};
const tokens=(n:number)=>n>=1e6?`${(n/1e6).toFixed(1)}M`:n>=1e3?`${(n/1e3).toFixed(1)}k`:String(n);
export const KEYS_ON=['+/-','</>','P','J','Space','S','M','H','D'];

export type ViewOptions={node:string,now:Date,selected:number,message:string,help:boolean,prompt:View['prompt']|string|null,readOnly:boolean,
 auth?:Partial<Record<AgentName,string>>,busy?:Partial<Record<AgentName,string>>,picker?:Picker|null,models?:ModelPicker|null,tone?:View['tone'],version?:string};
/** The view of one snapshot. Every agent has a row; subtasks are listed under their parent when this node runs both. */
export function toView(s:Snapshot|null,o:ViewOptions):View{
 const prompt=typeof o.prompt==='string'?{label:'Projects',value:o.prompt,hint:'owner/name adds · -owner/name removes · all'}:o.prompt??undefined;
 // An update, when there is one, is the line under the header, in amber.
 const banner=updateBanner(s?.update);
 const base={...banner?{update:banner}:{},node:o.node,selected:o.selected,message:o.message,help:o.help,...prompt?{prompt}:{},...o.picker?{picker:o.picker}:{},...o.models?{models:o.models}:{},...o.tone?{tone:o.tone}:{},...o.version?{version:o.version}:{}};
 if(!s)return {...base,connection:'Not running',connectionKind:'offline',agents:[],jobs:[],enabled:[]};
 const running=s.running.filter(r=>r.phase!=='stopping').length;
 const state=s.reason?s.reason[0]!.toUpperCase()+s.reason.slice(1):'Ready';
 const ids=new Set(s.running.map(r=>r.task));
 const order=[...s.running.filter(r=>!r.parent||!ids.has(r.parent))];
 for(const r of s.running.filter(r=>r.parent&&ids.has(r.parent)))order.splice(order.findIndex(p=>p.task===r.parent)+1,0,r);
 // The model a task runs on: what the CLI said, else the one chosen for its agent (until the CLI says).
 const chosen=(n:string)=>s.agents?.find(a=>a.name===n)?.model??null;
 const jobs:Job[]=order.map(r=>({id:`${r.task}#${r.attempt}`,agent:r.agent??'claude',title:r.title,repo:r.repo,number:r.number,role:r.role,
  model:mainModel(r.models)??chosen(r.agent??'claude')??'default model',
  elapsed:Math.max(0,(o.now.getTime()-r.started)/1000),child:!!(r.parent&&ids.has(r.parent)),
  state:r.waiting?'waiting for approval':r.phase==='stopping'?(r.handoff?'handing off':'handing back'):r.phase,
  detail:[r.continued?'continued from another agent':'',r.parent&&!ids.has(r.parent)?`subtask of ${r.parent}`:'',`${r.events} events`,r.lastTool?r.lastTool.replace(/^mcp__kinetic__/,'#'):'',
   r.usage.input_tokens||r.usage.output_tokens?`${tokens(r.usage.input_tokens)} in · ${tokens(r.usage.output_tokens)} out${r.usage.cost_usd!==undefined?` · $${r.usage.cost_usd.toFixed(2)}`:''}`:''].filter(Boolean).join(' · ')}));
 // One row per agent CLI, on or off: whether it is on and signed in, its state, the tasks it holds of the shared limit, and what it used today.
 const day=(u:{input_tokens:number,output_tokens:number,cost_usd?:number})=>u.input_tokens||u.output_tokens?`today ${tokens(u.input_tokens)} in · ${tokens(u.output_tokens)} out${u.cost_usd?` · $${u.cost_usd.toFixed(2)}`:''}`:'';
 const agents:Agent[]=(s.agents??[]).map(a=>({name:a.name,label:a.label,on:a.enabled,auth:o.auth?.[a.name]??'checking',...o.busy?.[a.name]?{busy:o.busy[a.name]}:{},
  model:describeChoice(a.model,a.effort),state:a.quotaUntil!==null?'Out of quota':!a.enabled?'Off':state,limit:a.limit??s.settings.agents,held:a.running,...day(a.usage.today)?{usage:day(a.usage.today)}:{}}));
 const host=s.hub.replace(/^https?:\/\//,'');
 const status=s.settings.paused?'Paused · P resumes':s.reason?`Not taking work: ${s.reason}`
  :s.connection.kind!=='online'?`Not connected yet · takes work once the hub answers`:`Taking work · up to ${ceiling(s.settings.agents,(s.agents??[]).filter(a=>a.enabled&&a.quotaUntil===null).map(a=>({atOnce:a.atOnce??null})))} at once`;
 return {...base,connection:s.connection.text,connectionKind:KIND[s.connection.kind]??'error',login:s.login,hub:host,status,
  ...s.network?{network:s.network.mode+(s.network.pending?` · ${s.network.chosen} next start`:'')}:{},
  agents:s.agents?agents:[{name:'claude',state,limit:s.settings.agents,held:running}],jobs,limits:s.limits,scope:s.scope,
  contribution:{...s.contribution,usage:{today:describeUsage(s.usage.today),total:describeUsage(s.usage.total)}},
  activity:s.activity.map(e=>({time:stamp(e.at,o.now),kind:e.kind,text:e.text})),
  enabled:o.readOnly?[]:banner&&s.update?.state==='available'&&s.update.updater?[...KEYS_ON,'U']:KEYS_ON};
}

type Prompt={kind:'hours'|'daily'|'gemini',value:string};
const PROMPT:Record<Prompt['kind'],{label:string,hint:string,ok:RegExp,max:number}>={
 hours:{label:'Active hours',hint:'like 22:00-07:00 · empty: any time',ok:/^[0-9:\-]$/,max:11},
 daily:{label:'Daily cap',hint:'tasks started a day · empty: no cap',ok:/^[0-9]$/,max:5},
 gemini:{label:'Gemini CLI',hint:'Enter alone: sign in with Google · or paste an API key from aistudio.google.com/apikey',ok:/^[A-Za-z0-9_-]$/,max:200},
};

/** The dashboard's state and keys, apart from the terminal. */
export class Dash{
 selected=0;help=false;message='';tone:Result['tone']='info';at=0;tick=0;
 prompt:Prompt|null=null;picker:Picker|null=null;models:ModelPicker|null=null;
 auth:Partial<Record<AgentName,AuthState>>={};busy:Partial<Record<AgentName,string>>={};
 private pending=new Set<Promise<unknown>>();
 onChange:()=>void=()=>{};
 onExit:()=>void=()=>{};
 constructor(private source:Source,private o:{node:string,control?:Control,ops?:AgentOps,readOnly?:string,clock?:()=>Date,version?:string}){
  if(o.readOnly)this.say(o.readOnly,'info');
  if(o.ops)for(const n of AGENT_NAMES)this.track(this.check(n));
 }
 private now(){return this.o.clock?.()??new Date()}
 private track<T>(p:Promise<T>):Promise<T>{this.pending.add(p);p.finally(()=>this.pending.delete(p)).catch(()=>{});return p}
 async settle(){while(this.pending.size)await Promise.allSettled([...this.pending])}
 say(text:string,tone:Result['tone']='info'){this.message=text;this.tone=tone;this.at=this.now().getTime();this.onChange()}
 private async check(n:AgentName){
  try{this.auth[n]=await this.o.ops!.status(n)}catch{this.auth[n]='unknown'}
  this.onChange();return this.auth[n]!;
 }
 private agents(){return [...(this.source.snapshot()?.agents??[])]}
 view():View{
  const p=this.prompt;
  return toView(this.source.snapshot(),{node:this.o.node,now:this.now(),selected:this.selected,message:this.message,tone:this.tone,help:this.help,
   prompt:p?{label:PROMPT[p.kind].label,value:p.kind==='gemini'?'•'.repeat(Math.min(40,p.value.length)):p.value,hint:PROMPT[p.kind].hint}:null,
   readOnly:!this.o.control,auth:this.auth,busy:this.busy,picker:this.picker,models:this.models,version:this.o.version});
 }
 /** Clears an old message (called every second). */
 age(){if(this.message&&!this.o.readOnly&&this.now().getTime()-this.at>8000&&!this.prompt){this.message=''}this.tick++}
 private run(p:Promise<Result>){this.track(p.then(r=>this.say(r.text,r.tone),e=>this.say(String((e as Error)?.message??e),'bad')))}
 key(k:Key){
  if(k.name==='ctrl-c'){this.onExit();return}
  if(this.prompt){this.promptKey(k);this.onChange();return}
  if(this.picker){
   const r=pickerKey(this.picker,k);this.picker=r.p;
   if(r.action==='cancel'){this.picker=null;this.say('Projects unchanged')}
   else if(r.action==='done'){const p=this.picker;this.picker=null;this.run(this.o.control!.projects(p))}
   this.onChange();return;
  }
  if(this.models){
   const r=modelKey(this.models,k);this.models=r.p;
   if(r.action==='cancel'){this.models=null;this.say('Model unchanged')}
   else if(r.action==='done'){const name=r.p.agent;this.models=null;this.run(this.o.control!.model(name,r.model??null,r.p.efforts.length?r.effort??null:undefined))}
   this.onChange();return;
  }
  const l=letter(k);
  if(l==='q'){this.onExit();return}
  if(this.help){this.help=false;this.onChange();return}
  if(l==='?'){this.help=true;this.onChange();return}
  const total=this.agents().length+(this.source.snapshot()?.running.length??0)||1;
  if(k.name==='up'||k.name==='down'){this.selected=(this.selected+total+(k.name==='up'?-1:1))%total;this.onChange();return}
  if(k.name==='escape')return;
  const c=this.o.control;
  if(!c){if(l||k.name==='space')this.say(this.o.readOnly??'Read-only','info');return}
  const agent=this.agents()[this.selected]?.name as AgentName|undefined;
  // On an agent's row, + and - change its own limit; elsewhere (a task, or no agents listed), the node's.
  // > and < change the node's wherever the cursor is.
  if(l==='+'||l==='=')this.run(agent?c.agentAtOnce(agent,1):c.atOnce(1));
  else if(l==='-')this.run(agent?c.agentAtOnce(agent,-1):c.atOnce(-1));
  else if(l==='>'||l==='.')this.run(c.atOnce(1));
  else if(l==='<'||l===',')this.run(c.atOnce(-1));
  else if(l==='p')this.run(c.pause());
  else if(l==='r')this.run(c.refresh());
  else if(l==='u'){if(c.update)this.run(c.update());else this.say('Run kinetic update on this computer','info')}
  else if(l==='j')this.openPicker();
  else if(l==='h'){const h=this.source.snapshot()?.limits.hours;this.prompt={kind:'hours',value:h??''};this.message=''}
  else if(l==='d'){const d=this.source.snapshot()?.limits.cap;this.prompt={kind:'daily',value:d?String(d):''};this.message=''}
  else if(k.name==='space'||l==='e'||k.name==='enter'){if(agent)this.track(this.toggle(agent));else this.say('Select an agent with ↑↓ first','info')}
  else if(l==='s'){if(agent)this.track(this.signIn(agent));else this.say('Select an agent with ↑↓ first','info')}
  else if(l==='m'){if(agent)this.openModels(agent);else this.say('Select an agent with ↑↓ first','info')}
  this.onChange();
 }
 private openPicker(){
  const s=this.source.snapshot();if(!s)return;
  this.picker=picker(s.scope);this.message='';
  const ops=this.o.ops;
  if(!ops){this.picker=failed(this.picker,'no hub list here');return}
  this.track(ops.projects().then(items=>{if(this.picker)this.picker=loaded(this.picker,items);this.onChange()},
   e=>{if(this.picker)this.picker=failed(this.picker,String((e as Error)?.message??e).slice(0,60));this.onChange()}));
 }
 /** M on an agent: choose its model. The suggestions show at once; the CLI's own list replaces them when it answers. */
 private openModels(name:AgentName){
  const a=this.agents().find(x=>x.name===name),ops=this.o.ops,ask=!!ops?.models&&this.auth[name]!=='missing';
  this.models=modelPicker(name,a?.model??null,ask,a?.effort??null);this.message='';
  if(ask)this.track(ops!.models!(name).catch(()=>[] as string[]).then(list=>{if(this.models?.agent===name)this.models=modelsAsked(this.models,list);this.onChange()}));
 }
 private promptKey(k:Key){
  const p=this.prompt!,spec=PROMPT[p.kind];
  if(k.name==='escape'){this.prompt=null;this.say(p.kind==='gemini'?'Gemini CLI unchanged':`${spec.label} unchanged`);return}
  if(k.name==='backspace'){p.value=[...p.value].slice(0,-1).join('');return}
  if(k.name==='ctrl-u'){p.value='';return}
  if(k.name==='char'&&spec.ok.test(k.ch)&&p.value.length<spec.max){p.value+=k.ch;return}
  if(k.name!=='enter')return;
  this.prompt=null;
  const c=this.o.control!;
  if(p.kind==='hours')this.run(c.hours(p.value));
  else if(p.kind==='daily')this.run(c.daily(p.value));
  else this.track(this.gemini(p.value.trim()));
 }
 private async gemini(key:string){
  const ops=this.o.ops!;
  if(key){
   try{await ops.apiKey('gemini',key)}catch(e){this.say(String((e as Error)?.message??e),'bad');return}
   await this.afterSignIn('gemini');return;
  }
  await this.login('gemini');
 }
 private async login(name:AgentName){
  this.busy[name]='signing in';this.onChange();
  try{await this.o.ops!.login(name)}catch{}
  delete this.busy[name];
  await this.afterSignIn(name);
 }
 private async afterSignIn(name:AgentName){
  const st=await this.check(name);
  if(st==='ready'){const r=await this.o.control!.signedIn(name);this.say(r.text,r.tone)}
  else this.say(`${HARNESSES[name].label} is not signed in yet · S tries again`,'bad');
 }
 /** Turns an agent on (installing and signing it in first when needed) or off. */
 async toggle(name:AgentName){
  const ops=this.o.ops,c=this.o.control!;
  if(this.busy[name])return;
  const a=this.agents().find(x=>x.name===name);
  if(a?.enabled){const r=await c.setAgent(name,false);this.say(r.text,r.tone);return}
  if(!ops){const r=await c.setAgent(name,true);this.say(r.text,r.tone);return}
  let st=this.auth[name]??await this.check(name);
  if(st==='missing'){
   if(!HARNESSES[name].package){this.say(`${HARNESSES[name].label} is missing from this image · update Kinetic`,'bad');return}
   this.busy[name]='installing';this.say(`Installing ${HARNESSES[name].label} into ~/.kinetic/tools…`);
   const ok=await ops.install(name).catch(()=>false);
   delete this.busy[name];
   if(!ok){this.say(`Could not install ${HARNESSES[name].label} · check the connection`,'bad');return}
   st=await this.check(name);
  }
  if(st!=='ready'){await this.signIn(name);return}
  const r=await c.setAgent(name,true);this.say(r.text,r.tone);
 }
 async signIn(name:AgentName){
  if(this.busy[name])return;
  if((this.auth[name]??await this.check(name))==='missing'){await this.toggle(name);return}
  if(name==='gemini'){this.prompt={kind:'gemini',value:''};this.message='';this.onChange();return}
  await this.login(name);
 }
}

/**
 * Runs the dashboard on a terminal until Q. An agent's sign-in steps aside for its own screen and
 * comes back. Without a control, it is read-only and `readOnly` says why.
 */
export async function dashboard(source:Source,o:{node:string,term:Term,control?:Control,ops?:AgentOps,readOnly?:string,clock?:()=>Date,version?:string}){
 const {term}=o;
 const ops=o.ops?{...o.ops,login:(n:AgentName)=>term.suspend(()=>o.ops!.login(n))}:undefined;
 const d=new Dash(source,{...o,ops});
 let closed=false,queued=false;
 const paint=()=>{
  if(closed||queued)return;queued=true;
  queueMicrotask(()=>{queued=false;if(closed)return;const {w,h}=term.size();term.draw(render(d.view(),w,h,{level:term.level,tick:d.tick}))});
 };
 let finish:()=>void;const done=new Promise<void>(r=>finish=r);
 d.onChange=paint;d.onExit=()=>finish();
 const off=source.subscribe(paint);
 // Once a second for the elapsed times; faster while an agent installs or signs in.
 const tick=setInterval(()=>{d.age();paint()},1000);
 const spin=setInterval(()=>{if(Object.keys(d.busy).length){d.tick++;paint()}},120);
 const signals=['SIGINT','SIGTERM','SIGHUP'] as const,exit=()=>finish();
 for(const s of signals)process.on(s,exit);
 try{
  term.start({key:k=>d.key(k),resize:paint});paint();
  await done;
 }finally{
  closed=true;off();clearInterval(tick);clearInterval(spin);term.stop();
  for(const s of signals)process.off(s,exit);
 }
}
