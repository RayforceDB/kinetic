// The guided setup as a state machine: keys in, state out, and the slow things (pairing, installs,
// sign-ins, the hub's project list) done through injected IO. setup-view.ts draws the state; the
// driver (runSetup) connects both to a terminal. Each finished step is remembered in the node
// database (first-run.ts), so running kinetic again picks up where it stopped.
import type {Rdb} from './rdb';
import {formatHours,parseDaily,parseHours,readLimits,setDaily,setHours} from './limits';
import {projectScope} from './project-scope';
import {readSettings,writeSettings,MAX_AGENTS} from './settings';
import {login as pairedLogin,paired,Refused} from './pair';
import {readAgents,setAgent} from './agents';
import {AGENT_NAMES,HARNESSES,type AgentName,type AuthState,type Effort} from './harness';
import {answer,remaining,type Step,type Outcome} from './first-run';
import {picker,pickerKey,loaded,failed,applyPicker,type Picker,type ProjectItem} from './picker';
import {letter,type Key} from './keys';
import {modelPicker,modelKey,modelsAsked,type ModelPicker} from './model-picker';
import type {NetworkMode} from './network';

export type StepId='github'|'agents'|'projects'|'limits'|'start';
export const STEPS:{id:StepId,label:string,step:Step}[]=[
 {id:'github',label:'GitHub',step:'github'},{id:'agents',label:'Agents',step:'agent'},{id:'projects',label:'Projects',step:'projects'},
 {id:'limits',label:'Limits',step:'limits'},{id:'start',label:'Start',step:'start'},
];
export type SetupIO={
 status:(agent:AgentName)=>Promise<AuthState>,
 install:(agent:AgentName)=>Promise<boolean>,
 version?:(agent:AgentName)=>Promise<string|null>,
 /** The agent's own sign-in, on the terminal (the screen steps aside meanwhile). */
 login:(agent:AgentName)=>Promise<boolean>,
 /** Gemini also signs in with an API key; throws when the key is not one. */
 apiKey:(agent:AgentName,key:string)=>Promise<void>,
 pair:(say:(s:string)=>void)=>Promise<void>,
 projects:()=>Promise<ProjectItem[]>,
 open?:(url:string)=>void,
 copy?:(text:string)=>void,
 /** The models the agent's CLI lists (harness models.ask), or [] when it cannot say. */
 models?:(agent:AgentName)=>Promise<string[]>,
};
// model, effort: the ones chosen for it, null when the CLI decides.
// atOnce: its own limit of tasks at once (+ and - on its card), within the node's; null, none: it shares the node's.
export type Card={name:AgentName,auth:AuthState|'checking',on:boolean,userOff?:boolean,busy:''|'installing'|'signing in'|'checking',version?:string|null,note?:string,model:string|null,effort?:Effort|null,atOnce?:number|null};
export type Toast={text:string,tone:'ok'|'bad'|'info'};
export type SetupState={
 screen:'welcome'|StepId|'finished',
 done:StepId[],
 hub:string,
 github:{phase:'idle'|'waiting'|'ok'|'error',code?:string,url?:string,operator?:boolean,login?:string,error?:string},
 // focus: 0-3 a card, 4 "at once", 5 continue.
 agents:{cards:Card[],focus:number,atOnce:number},
 // Gemini's sign-in asks how: Google, or an API key typed here.
 modal?:{agent:AgentName,phase:'choose'|'key',key:string,error?:string},
 // Choosing an agent's model (M on its card).
 models?:ModelPicker,
 projects:Picker,
 // focus: 0 hours, 1 daily cap, 2 continue.
 limits:{hours:string,daily:string,focus:number,error?:string},
 // network: the container's network (advanced, N), when the setup may choose it; host is this computer's.
 start:{background:boolean,network?:NetworkMode},
 toast?:Toast,
 tick:number,
 outcome?:Outcome,
 resumed:boolean,
};

const why=(e:unknown)=>{
 const m=String((e as Error)?.message??e);
 if(e instanceof Refused)return `the hub did not accept this GitHub account (${e.reason})`;
 return m==='offline'?'cannot reach the hub · check your connection':m==='pair'?'the code expired or was not approved':m==='key'?'the key file of this pairing is missing; run kinetic reset --yes, then kinetic':m;
};
export const ABOUT_SHORT:Record<AgentName,[string,string]>={
 claude:['Anthropic','Claude Pro or Max plan, or an API key'],
 codex:['OpenAI','ChatGPT plan, or an API key'],
 gemini:['Google','Google account, or an API key'],
 opencode:['Open source','any provider, your own key'],
};

export class Setup{
 state:SetupState;
 private pending=new Set<Promise<unknown>>();
 private finish!:(o:Outcome)=>void;
 readonly result:Promise<Outcome>;
 onChange:()=>void=()=>{};
 constructor(private db:Rdb,private io:SetupIO,o:{all?:boolean,hub:string,network?:{mode:NetworkMode,set:(m:NetworkMode)=>void}}){
  this.net=o.network;
  this.result=new Promise(r=>this.finish=r);
  const left=remaining(db);
  const done=STEPS.filter(s=>!left.includes(s.step)).map(s=>s.id);
  const agents=readAgents(db),s=readSettings(db),lim=readLimits(db);
  this.state={
   screen:'welcome',done,hub:o.hub,
   github:paired(db)?{phase:'ok',login:pairedLogin(db)}:{phase:'idle'},
   agents:{cards:AGENT_NAMES.map(name=>({name,auth:'checking',on:agents.find(a=>a.name===name)!.enabled&&done.includes('agents'),busy:'checking',model:agents.find(a=>a.name===name)!.model,effort:agents.find(a=>a.name===name)!.effort,atOnce:agents.find(a=>a.name===name)!.atOnce})),focus:0,atOnce:s.agents},
   projects:picker(projectScope(db)),
   limits:{hours:lim.hours?formatHours(lim.hours):'',daily:lim.daily?String(lim.daily):'',focus:0},
   start:{background:s.background,...o.network?{network:o.network.mode}:{}},
   tick:0,
   resumed:done.length>0,
  };
  this.all=!!o.all;
  for(const c of AGENT_NAMES)this.track(this.check(c));
  this.track(this.loadProjects());
 }
 private all:boolean;
 private net?:{mode:NetworkMode,set:(m:NetworkMode)=>void};
 private set(f:(s:SetupState)=>void){f(this.state);this.onChange()}
 private track<T>(p:Promise<T>):Promise<T>{this.pending.add(p);p.finally(()=>this.pending.delete(p)).catch(()=>{});return p}
 /** Waits until nothing is in flight (for tests and the driver). */
 async settle(){while(this.pending.size)await Promise.allSettled([...this.pending])}
 toast(text:string,tone:Toast['tone']='info'){this.set(s=>s.toast={text,tone})}
 private card(name:AgentName){return this.state.agents.cards.find(c=>c.name===name)!}
 private async check(name:AgentName){
  this.set(()=>{const c=this.card(name);c.busy='checking'});
  let auth:AuthState;try{auth=await this.io.status(name)}catch{auth='unknown'}
  const version=auth==='missing'?null:await this.io.version?.(name).catch(()=>null)??null;
  this.set(()=>{const c=this.card(name);c.auth=auth;c.busy='';c.version=version;if(auth!=='ready'&&c.on&&c.busy===''){c.on=false;c.note=auth==='missing'?'not installed any more · Space installs it':'signed out · Space signs in again'}});
  return auth;
 }
 private async loadProjects(){
  try{const items=await this.io.projects();this.set(s=>s.projects=loaded(s.projects,items))}
  catch(e){this.set(s=>s.projects=failed(s.projects,String((e as Error)?.message??e).slice(0,60)))}
 }
 /** The first step still to do; the agents step again when a chosen agent is signed out. */
 private firstStep():StepId{
  if(this.all)return 'github';
  const next=STEPS.find(s=>!this.state.done.includes(s.id));
  if(next)return next.id;
  return 'agents';
 }
 private go(screen:SetupState['screen']){this.set(s=>{s.screen=screen;s.toast=undefined;s.modal=undefined;s.models=undefined})}
 private next(from:StepId){
  const i=STEPS.findIndex(s=>s.id===from);
  this.set(s=>{if(!s.done.includes(from))s.done.push(from)});
  this.go(STEPS[i+1]?.id??'finished');
 }
 private back(){
  const i=STEPS.findIndex(s=>s.id===this.state.screen);
  this.go(i<=0?'welcome':STEPS[i-1]!.id);
 }
 private end(o:Outcome){if(this.state.outcome)return;this.set(s=>s.outcome=o);this.finish(o)}
 /** Moves the spinner. */
 tick(){this.set(s=>s.tick++)}

 /** Whether a key goes to a text field (so letters are typed, not commands). */
 typing(){
  const s=this.state;
  return !!s.modal&&s.modal.phase==='key'||!!s.models?.typing||s.screen==='projects'||(s.screen==='limits'&&s.limits.focus<2);
 }
 key(k:Key){
  const s=this.state;
  if(s.outcome)return;
  if(k.name==='ctrl-c'){this.end('stopped');return}
  if(s.modal){this.modalKey(k);return}
  if(s.models){this.modelsKey(k);return}
  if(letter(k)==='q'&&!this.typing()){this.end('stopped');return}
  switch(s.screen){
   case 'welcome':
    if(k.name==='enter'||k.name==='space'||k.name==='right')this.go(this.firstStep());
    else if(k.name==='escape')this.end('stopped');
    return;
   case 'github':return this.githubKey(k);
   case 'agents':return this.agentsKey(k);
   case 'projects':return this.projectsKey(k);
   case 'limits':return this.limitsKey(k);
   case 'start':return this.startKey(k);
   case 'finished':if(k.name==='enter'||k.name==='escape')this.end('incomplete');return;
  }
 }

 // ---------- GitHub ----------
 private githubKey(k:Key){
  const g=this.state.github;
  if(k.name==='escape'){this.back();return}
  if(g.phase==='ok'){if(k.name==='enter'||k.name==='right'||k.name==='tab')this.next('github');return}
  if(g.phase==='waiting'){
   if(letter(k)==='c'&&g.code){this.io.copy?.(g.code);this.toast('Code copied to the clipboard (if your terminal allows it)','ok')}
   if(letter(k)==='o'&&g.url){this.io.open?.(g.url);this.toast(`Opening ${g.url}`,'info')}
   return;
  }
  if(k.name==='enter')this.track(this.pair());
 }
 private async pair(){
  this.set(s=>{s.github={phase:'waiting'};s.toast=undefined});
  try{
   await this.io.pair(line=>{
    const m=/^(.*?)(?: at (\S+))? · ([A-Z0-9-]{6,24})$/.exec(line);
    if(!m)return;
    this.set(s=>{s.github={phase:'waiting',code:m[3],url:m[2],operator:!m[2]}});
   });
   const who=pairedLogin(this.db);
   this.set(s=>{s.github={phase:'ok',login:who};if(!s.done.includes('github'))s.done.push('github')});
   this.toast(`Signed in${who?` as @${who}`:''}`,'ok');
   if(this.state.screen==='github')this.next('github');
  }catch(e){this.set(s=>s.github={phase:'error',error:why(e)})}
 }

 // ---------- Agents ----------
 private agentsKey(k:Key){
  const a=this.state.agents,n=a.cards.length;
  const move=(f:number)=>this.set(s=>s.agents.focus=f);
  if(k.name==='escape'){this.back();return}
  if(k.name==='tab')return move((a.focus+1)%(n+2));
  if(k.name==='backtab')return move((a.focus+n+1)%(n+2));
  if(a.focus<n){
   if(k.name==='left')return move((a.focus+n-1)%n);
   if(k.name==='right')return move((a.focus+1)%n);
   if(k.name==='down')return move(a.focus+1);
   if(k.name==='up')return a.focus?move(a.focus-1):undefined;
   if(k.name==='space'||k.name==='enter'){this.track(this.toggle(a.cards[a.focus]!.name));return}
   if(letter(k)==='s'){this.track(this.signIn(a.cards[a.focus]!.name,true));return}
   if(letter(k)==='m'){this.openModels(a.cards[a.focus]!.name);return}
   // Its own limit, from what it may run now (its own or none, within the node's): - gives it one less; + one
   // more, and only + raises the node's with it.
   const own=(d:number)=>this.set(s=>{
    const c=s.agents.cards[s.agents.focus]!,next=Math.max(1,Math.min(MAX_AGENTS,Math.min(c.atOnce??s.agents.atOnce,s.agents.atOnce)+d));
    c.atOnce=next;if(next>s.agents.atOnce)s.agents.atOnce=next;
   });
   if(letter(k)==='-')return own(-1);
   if(letter(k)==='+'||letter(k)==='=')return own(1);
   if(letter(k)==='a'){this.set(s=>s.agents.cards[s.agents.focus]!.atOnce=null);return}
   return;
  }
  if(a.focus===n){
   const step=(d:number)=>this.set(s=>s.agents.atOnce=Math.max(1,Math.min(MAX_AGENTS,s.agents.atOnce+d)));
   if(k.name==='left'||letter(k)==='-')return step(-1);
   if(k.name==='right'||letter(k)==='+'||letter(k)==='=')return step(1);
   if(k.name==='up')return move(n-1);
   if(k.name==='down')return move(n+1);
   if(k.name==='enter')return this.saveAgents();
   return;
  }
  if(k.name==='up')return move(n);
  if(k.name==='enter'||k.name==='space'||k.name==='right')return this.saveAgents();
 }
 /** Turns an agent on (installing it and signing it in first when needed) or off. */
 async toggle(name:AgentName){
  const c=this.card(name);
  if(c.busy&&c.busy!=='checking')return;
  if(c.on){this.set(()=>{c.on=false;c.userOff=true;c.note=undefined});return}
  if(c.auth==='checking'||c.busy==='checking')await this.check(name);
  if(c.auth==='missing'){
   const h=HARNESSES[name];
   if(!h.package){this.set(()=>c.note=`missing from this image · update Kinetic`);return}
   this.set(()=>{c.busy='installing';c.note=undefined});
   const ok=await this.io.install(name).catch(()=>false);
   this.set(()=>c.busy='');
   if(!ok){this.set(()=>c.note='could not install · check the connection');this.toast(`Could not install ${h.label}`,'bad');return}
   await this.check(name);
  }
  if(c.auth!=='ready')await this.signIn(name,false);
  if(c.auth==='ready'){this.set(()=>{c.on=true;c.note=undefined})}
 }
 /** The agent's own sign-in. Gemini asks how first. */
 async signIn(name:AgentName,again:boolean){
  const c=this.card(name);
  if(c.busy&&c.busy!=='checking')return;
  if(c.auth==='missing'){await this.toggle(name);return}
  if(name==='gemini'){this.set(s=>s.modal={agent:name,phase:'choose',key:''});return}
  await this.runLogin(name);
  if(again&&c.auth==='ready'&&!c.on)this.set(()=>c.on=true);
 }
 private async runLogin(name:AgentName){
  const c=this.card(name),h=HARNESSES[name];
  this.set(()=>{c.busy='signing in';c.note=undefined});
  try{await this.io.login(name)}catch{}
  this.set(()=>c.busy='');
  const st=await this.check(name);
  if(st==='ready'){this.set(()=>c.on=true);this.toast(`${h.label} is signed in`,'ok')}
  else{this.set(()=>c.note='not signed in · Space tries again');this.toast(`${h.label} is not signed in yet`,'bad')}
 }
 /** M on a card: choose its model. The suggestions show at once; the CLI's own list replaces them when it answers. */
 openModels(name:AgentName){
  const c=this.card(name),ask=!!this.io.models&&c.auth!=='missing';
  this.set(s=>{s.models=modelPicker(name,c.model,ask,c.effort??null);s.toast=undefined});
  if(ask)this.track(this.io.models!(name).catch(()=>[] as string[]).then(list=>{if(this.state.models?.agent===name)this.set(s=>s.models=modelsAsked(s.models!,list))}));
 }
 private modelsKey(k:Key){
  if(k.name==='ctrl-c'){this.end('stopped');return}
  const r=modelKey(this.state.models!,k);
  if(r.action==='cancel'){this.set(s=>s.models=undefined);return}
  if(r.action==='done'){
   const p=r.p,model=r.model??null,effort=p.efforts.length?r.effort??null:null;
   try{setAgent(this.db,p.agent,p.efforts.length?{model,effort}:{model})}catch(e){this.set(s=>s.models={...p,error:String((e as Error)?.message??e)});return}
   this.set(s=>{s.models=undefined;const c=this.card(p.agent);c.model=model;if(p.efforts.length)c.effort=effort});
   this.toast(`${HARNESSES[p.agent].label} runs on ${model??'the model it chooses itself'}${effort?` at ${effort} effort`:''} · from its next task`,'ok');
   return;
  }
  this.set(s=>s.models=r.p);
 }
 private modalKey(k:Key){
  const m=this.state.modal!;
  if(k.name==='ctrl-c'){this.end('stopped');return}
  if(m.phase==='choose'){
   if(k.name==='escape'||letter(k)==='q'){this.set(s=>s.modal=undefined);return}
   if(k.name==='enter'||letter(k)==='g'){this.set(s=>s.modal=undefined);this.track(this.runLogin(m.agent));return}
   if(letter(k)==='k')this.set(()=>{m.phase='key';m.key=''});
   return;
  }
  if(k.name==='escape'){this.set(()=>{m.phase='choose';m.error=undefined});return}
  if(k.name==='backspace'){this.set(()=>m.key=[...m.key].slice(0,-1).join(''));return}
  if(k.name==='ctrl-u'){this.set(()=>m.key='');return}
  if(k.name==='char'&&/^[A-Za-z0-9_-]$/.test(k.ch)&&m.key.length<200){this.set(()=>{m.key+=k.ch;m.error=undefined});return}
  if(k.name==='enter'){
   const key=m.key.trim();
   this.track((async()=>{
    try{await this.io.apiKey(m.agent,key)}catch(e){this.set(()=>m.error=String((e as Error)?.message??e));return}
    this.set(s=>s.modal=undefined);
    const st=await this.check(m.agent);
    if(st==='ready'){this.set(()=>this.card(m.agent).on=true);this.toast(`${HARNESSES[m.agent].label} uses your API key`,'ok')}
   })());
  }
 }
 private saveAgents(){
  const a=this.state.agents,on=a.cards.filter(c=>c.on);
  if(!on.length){this.toast('Turn on at least one agent: Space on its card','bad');return}
  if(a.cards.some(c=>c.busy&&c.busy!=='checking')){this.toast('Wait for the agent to finish installing or signing in','info');return}
  for(const c of a.cards)setAgent(this.db,c.name,{...c.on?{enabled:true}:{enabled:false,...c.userOff?{off:true}:{}},atOnce:c.atOnce??null});
  writeSettings(this.db,{enabled:true,agents:a.atOnce});
  answer(this.db,'agent');
  this.next('agents');
 }

 // ---------- Projects ----------
 private projectsKey(k:Key){
  if(k.name==='tab'){this.saveProjects();return}
  if(k.name==='backtab'){this.back();return}
  const r=pickerKey(this.state.projects,k);
  this.set(s=>s.projects=r.p);
  if(r.action==='cancel')this.back();
  else if(r.action==='done')this.saveProjects();
 }
 private saveProjects(){
  const p=this.state.projects;
  if(!p.all&&!p.chosen.length){this.set(s=>s.projects={...p,warn:'Tick at least one project with Space, or choose every project'});return}
  applyPicker(this.db,p);answer(this.db,'projects');this.next('projects');
 }

 // ---------- Limits ----------
 private limitsKey(k:Key){
  const l=this.state.limits;
  const field=l.focus===0?'hours':'daily';
  if(k.name==='escape'){this.back();return}
  if(k.name==='up'||k.name==='backtab'){this.set(s=>s.limits.focus=(l.focus+2)%3);return}
  if(k.name==='down'||k.name==='tab'){this.set(s=>s.limits.focus=(l.focus+1)%3);return}
  if(k.name==='enter'){this.saveLimits();return}
  if(l.focus===2){if(k.name==='space'||k.name==='right')this.saveLimits();return}
  if(k.name==='backspace'){this.set(s=>{s.limits[field]=[...l[field]].slice(0,-1).join('');s.limits.error=undefined});return}
  if(k.name==='ctrl-u'){this.set(s=>{s.limits[field]='';s.limits.error=undefined});return}
  if(k.name==='char'){
   const ok=field==='hours'?/^[0-9:\-]$/.test(k.ch)&&l.hours.length<11:/^[0-9]$/.test(k.ch)&&l.daily.length<5;
   if(ok)this.set(s=>{s.limits[field]+=k.ch;s.limits.error=undefined});
  }
 }
 private saveLimits(){
  const l=this.state.limits;
  let hours,daily;
  try{hours=l.hours.trim()?parseHours(l.hours.trim()):null}catch(e){this.set(s=>{s.limits.error=(e as Error).message;s.limits.focus=0});return}
  try{daily=l.daily.trim()?parseDaily(l.daily.trim()):0}catch(e){this.set(s=>{s.limits.error=(e as Error).message;s.limits.focus=1});return}
  setHours(this.db,hours);setDaily(this.db,daily);answer(this.db,'limits');this.next('limits');
 }

 // ---------- Start ----------
 private startKey(k:Key){
  if(k.name==='escape'){this.back();return}
  if(['up','down','left','right','tab','backtab','space'].includes(k.name)){this.set(s=>s.start.background=!s.start.background);return}
  if(this.net&&k.name==='char'&&(k.ch==='n'||k.ch==='N')){this.set(s=>s.start.network=s.start.network==='host'?'default':'host');return}
  if(k.name==='enter'){
   const bg=this.state.start.background;
   if(this.net&&this.state.start.network&&this.state.start.network!==this.net.mode){this.net.set(this.state.start.network);this.net.mode=this.state.start.network}
   writeSettings(this.db,{background:bg});answer(this.db,'start');
   this.set(s=>{if(!s.done.includes('start'))s.done.push('start')});
   if(!readSettings(this.db).enabled||!readAgents(this.db).some(a=>a.enabled)){this.go('finished');return}
   this.end(bg?'background':'foreground');
  }
 }
}

/** Whether setup has anything to ask: a step left, or a chosen agent that is not signed in. */
export async function needed(db:Rdb,status:(n:AgentName)=>Promise<AuthState>):Promise<boolean>{
 if(remaining(db).length)return true;
 for(const a of readAgents(db))if(a.enabled&&await status(a.name)!=='ready')return true;
 return false;
}
