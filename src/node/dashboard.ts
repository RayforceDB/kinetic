import {hostname} from 'node:os';
import {writeSync} from 'node:fs';
import type {Database} from 'bun:sqlite';
import {controls} from './live';
import {render} from './terminal-view';
import {REFUSED} from './local-model';
import {setup,RESET,Refused,type UI} from './setup-node';
import {enabledRoles,toggleRole,PROJECT_ROLES,type ProjectRole} from '../shared/project-policy';
import {limitState,formatHours} from './limits';
import {projectScope} from './project-scope';
import {recent,reload} from './activity';
import {contribution,ledgerEntry,localDay} from './task-ledger';
import {applyScopeInput,editLine} from './scope-prompt';
// Opt-in rows for tool-free public project tasks. Off until the operator presses O on a row;
// the choice lives in the node database, so it survives restarts and is re-read on every paint.
const PROJECT_LABEL:Record<ProjectRole,string>={review:'Reviews',code:'Code proposals',test:'Test proposals'};
const PROMPT_HINT='owner/name adds · -owner/name removes · all';
const pad=(n:number)=>String(n).padStart(2,'0');
// Activity times: HH:MM today, MM-DD HH:MM before.
const stamp=(at:number,now:Date)=>{const d=new Date(at);return (localDay(d)===localDay(now)?'':`${pad(d.getMonth()+1)}-${pad(d.getDate())} `)+`${pad(d.getHours())}:${pad(d.getMinutes())}`};
// `watch` makes it a read-only view of a node that runs in another process (the background
// service): `watch` is the message it shows, and only ↑↓, ? and Q work.
export async function dashboard(db:Database,ui:UI,c=controls(db),connection=()=>'Paired · offline',kind:()=>string|undefined=()=>undefined,clock=()=>new Date(),watch?:string){
 const input=process.stdin,out=process.stdout;
 if(!input.isTTY||!out.isTTY)throw Error('terminal');
 const ready=()=>{const a=c.agents().find(x=>x.name==='claude');return !!a?.capacity&&enabledRoles(db).length>0};
 let selected=0,message='',busy=false,closed=false;
 let focus='',confirm='',code='',help=false,prompt:string|null=null;
 // Execution support comes from the local model adapter, not from sign-in state: a provider it
 // refuses can never run here, so it is never offered A/+/-/P and never shown as enabled.
 const unsupported=(name:string)=>Object.hasOwn(REFUSED,name);
 const UNSUPPORTED=(name:string)=>`${name} is unsupported here · its CLI cannot run tool-free`;
 const usable=(a:{name:string,capacity:number|null})=>unsupported(a.name)?(a.capacity===null?[]:['R']):a.capacity===null?['A']:['+/-','P','R'];
 const paired=()=>!!db.query("select 1 from sqlite_master where name='device'").get()&&!!db.query('select 1 from device where approved=1').get();
 message=watch??(!paired()?'B  Pair this computer   ·   A  Add agent   ·   ?  Help':ready()?'Ready · reviews run when the hub has work   ·   ?  Help':'A  Add agent   ·   O  Opt in   ·   ?  Help');
 // The GitHub account this computer is paired to, if the hub bound one.
 const login=()=>{
  if(!db.query("SELECT 1 FROM sqlite_master WHERE name='device'").get()||!db.query("SELECT 1 FROM pragma_table_info('device') WHERE name='login'").get())return undefined;
  return (db.query('SELECT login FROM device WHERE approved=1').get() as {login:string|null}|null)?.login??undefined;
 };
 function paint(){
  if(closed)return;
  const agents=c.agents().map(a=>({...a,state:unsupported(a.name)?'Unsupported':a.capacity===null?'Not added':a.limit?'Enabled':`Paused (${a.capacity})`}));
  const on=enabledRoles(db),projects=PROJECT_ROLES.map(role=>({role,label:PROJECT_LABEL[role],on:on.includes(role)}));
  const now=clock();
  if(watch)reload(db);
  // Each job with what it is for and how long it has run, from the local task ledger.
  const jobs=c.jobs().map(j=>{
   const e=ledgerEntry(db,j.id);
   // Jobs of the watched process are not owned here, but they are running there.
   if(watch&&j.state==='unconfirmed')j={...j,state:'running'};
   return e?{...j,title:`task ${j.id.slice(0,8)}`,repo:e.repo,number:e.number,part:e.part,role:e.role,elapsed:Math.max(0,(now.getTime()-e.started)/1000)}:{...j,title:`task ${j.id.slice(0,8)}`};
  });
  const keys=[...agents.map(a=>a.name),...PROJECT_ROLES.map(r=>'project:'+r),...jobs.map(j=>j.id)];
  if(focus&&!keys.includes(focus)){selected=0;confirm=''}
  else if(focus)selected=keys.indexOf(focus);
  focus=keys[selected]!;
  const sel=agents[selected],role=sel?undefined:PROJECT_ROLES[selected-agents.length],job=sel||role?undefined:jobs[selected-agents.length-PROJECT_ROLES.length];
  const enabled=watch?[]:['B','J',...(sel?usable(sel):role?['O']:job?.state==='running'?['S']:[])];
  const isPaired=paired(),lim=limitState(db,now);
  const text=render({node:hostname(),connection:isPaired?connection():'Not paired',connectionKind:isPaired?kind():'not-paired',login:isPaired?login():undefined,
   limits:{hours:lim.hours?formatHours(lim.hours):null,inside:lim.inside,today:lim.today,cap:lim.daily},
   scope:projectScope(db),contribution:contribution(db,now),activity:recent(db,50).map(e=>({time:stamp(e.at,now),kind:e.kind,text:e.text})),
   agents,projects,jobs,selected,message,enabled,code,help,...prompt===null?{}:{prompt:{label:'Projects',value:prompt,hint:PROMPT_HINT}}},out.columns||80,out.rows||24);
  out.write('\x1b[H'+text.replaceAll('\n','\r\n')+'\x1b[J');
 }
 let alt=false,dirty=false;
 const enter=()=>{dirty=true;input.setRawMode(true);out.write('\x1b[?1049h\x1b[?25l');alt=true;paint()};
 // Synchronous so it also works from the 'exit' fallback. Leaving raw mode reapplies the settings
 // saved before our first raw switch, which also undoes any mode an interrupted login CLI left
 // behind, so it runs again after a login. Only leave the alternate screen if we are on it.
 const leave=()=>{
  if(!dirty)return;dirty=false;
  try{input.setRawMode(false)}catch{}
  try{writeSync(out.fd,'\x1b[0m\x1b[?25h'+(alt?'\x1b[?1049l':''))}catch{}
  alt=false;
 };
 let finish:()=>void;const done=new Promise<void>(r=>finish=r);
 const abort=new AbortController();
 const exit=()=>{closed=true;abort.abort();finish()};
 // The provider CLI call in flight, if any. Shutdown aborts it and waits for the child to exit
 // before restoring the terminal, so an interactive login cannot write over the shell afterwards.
 let child:Promise<unknown>=Promise.resolve();
 const run=<T>(p:Promise<T>)=>{child=p.catch(()=>{});return p};
 async function key(buf:Buffer){
  const raw=buf.toString(),k=raw.toLowerCase();if(k==='\x03'){exit();return}
  // The project prompt takes every key until Enter or Esc, so Q and the other letters type.
  if(prompt!==null){
   const e=editLine(prompt,raw);prompt=e.action==='edit'?e.value:null;
   if(e.action==='cancel')message='Projects unchanged';
   else if(e.action==='submit'){
    try{message=applyScopeInput(db,e.value)}catch{message='Could not save projects · check local storage'}
   }
   paint();return;
  }
  if(k==='q'){exit();return}
  // Help is an overlay: ? or Esc closes it, any other key just closes it too.
  if(help){help=false;paint();return}
  if(k==='?'){help=true;paint();return}
  if(busy||closed)return;
  if(watch&&k!=='\x1b[a'&&k!=='\x1b[b'){message=watch;paint();return}
  if(k==='j'){prompt='';message='';paint();return}
  const agents=c.agents(),a=agents[selected],role=a?undefined:PROJECT_ROLES[selected-agents.length];const id=focus;
  const again=confirm===k+id;confirm='';
  if(k==='\x1b[a'||k==='\x1b[b'){
   const n=agents.length+PROJECT_ROLES.length+c.jobs().length;selected=(selected+n+(k.endsWith('a')?-1:1))%n;focus='';message='';
  }else if(a&&unsupported(a.name)&&['a','+','-','p'].includes(k)){
   message=UNSUPPORTED(a.name);
  }else if(k==='r'&&a&&unsupported(a.name)&&a.capacity===null){
   message=`Nothing to revoke · ${a.name} is unsupported here`;
  }else if(k==='o'&&role){
   // Only an explicit O on a row changes the opt-in. Pairing and agent limits are untouched.
   try{const now=toggleRole(db,role).includes(role);message=now?`${PROJECT_LABEL[role]}: opted in · tool-free public tasks`:`${PROJECT_LABEL[role]}: off`}
   catch{message='Could not save opt-in · check local storage'}
  }else if((k==='r'&&a)||(k==='s'&&!a&&!role)){
   if(!again){confirm=k+id;message=`Press ${k.toUpperCase()} again to ${a?'revoke':'stop'} ${id.slice(0,12)}`}
   else message=a?c.change(a.name,k):c.stop(id)?'Stopping…':'Not owned by this process';
  }else if(a&&['+','-','p'].includes(k))message=c.change(a.name,k);
  else if(k==='a'&&a){
   busy=true;message=`Checking ${a.name}…`;paint();
   try{
    const state=await run(ui.status(a.name,abort.signal));if(closed)return;
    if(state==='missing')message=`Install ${a.name} first`;
    else if(state==='ready')message=c.change(a.name,'a');
    else if(!again){confirm=k+id;message=state==='signed-out'?`${a.name} is not signed in · press A again to sign in`:`Could not confirm ${a.name} sign-in · press A again to sign in`}
    else{
     input.off('data',onData);input.pause();leave();dirty=true;let ok=false;
     try{ok=await run(ui.login(a.name,abort.signal))&&!closed&&await run(ui.status(a.name,abort.signal))==='ready'}finally{if(!closed){input.on('data',onData);input.resume();enter()}}
     if(!closed)message=ok?c.change(a.name,'a'):`${a.name} is still not signed in`;
    }
   }finally{busy=false}
  }else if(k==='b'){
   busy=true;message='Pairing…';paint();
   try{await setup(db,'pair',{...ui,say:s=>{const m=/^(.*?) · ([A-Z0-9-]{6,24})$/.exec(s);code=m?m[2]!:'';message=m?m[1]!.replace('this computer at','at'):s;paint()},wait:async()=>{await ui.wait();abort.signal.throwIfAborted()},post:async(...args)=>{const r=await ui.post(...args);abort.signal.throwIfAborted();return r}});message='Paired · A to add an agent'}finally{busy=false;code=''}
  }
  paint();
 }
 function onData(b:Buffer){key(b).catch(e=>{message=(e as Error)?.message===RESET?'Keychain lost the paired key · run kinetic reset':e instanceof Refused?`GitHub account not accepted · ${e.reason}`:'Action failed · check connection and system keychain';paint()})}
 const timer=setInterval(()=>{if(!busy)paint()},1500);
 const resized=()=>paint();out.on('resize',resized);
 const signals=['SIGINT','SIGTERM','SIGHUP'] as const;
 for(const s of signals)process.on(s,exit);
 process.on('exit',leave);
 try{enter();input.on('data',onData);input.resume();input.once('end',exit);await done}
 finally{
  exit();clearInterval(timer);out.off('resize',resized);input.off('data',onData);input.off('end',exit);input.pause();
  // Signal handlers stay installed until the child is gone, so a repeated Ctrl-C cannot kill us
  // mid-cleanup. The provider runner escalates to SIGKILL; the cap covers a custom UI that ignores abort.
  let cap:ReturnType<typeof setTimeout>|undefined;
  await Promise.race([child,new Promise(r=>cap=setTimeout(r,5000))]);clearTimeout(cap);
  leave();
  for(const s of signals)process.off(s,exit);
  process.off('exit',leave);
 }
}
