import {hostname} from 'node:os';
import {writeSync} from 'node:fs';
import type {Database} from 'bun:sqlite';
import {controls} from './live';
import {render} from './terminal-view';
import {REFUSED} from './local-model';
import {setup,RESET,Refused,type UI} from './setup-node';
import {enabledRoles,toggleRole,PROJECT_ROLES,type ProjectRole} from '../shared/project-policy';
// Opt-in rows for tool-free public RayforceDB tasks. Off until the operator presses O on a row;
// the choice lives in the node database, so it survives restarts and is re-read on every paint.
const PROJECT_LABEL:Record<ProjectRole,string>={review:'Reviews',code:'Code proposals',test:'Test proposals'};
export async function dashboard(db:Database,ui:UI,c=controls(db),connection=()=>'Paired · offline'){
 const input=process.stdin,out=process.stdout;
 if(!input.isTTY||!out.isTTY)throw Error('terminal');
 let selected=0,message='B  Pair this computer   ·   A  Add agent',busy=false,closed=false;
 let focus='',confirm='',code='';
 // Execution support comes from the local model adapter, not from sign-in state: a provider it
 // refuses can never run here, so it is never offered A/+/-/P and never shown as enabled.
 const unsupported=(name:string)=>Object.hasOwn(REFUSED,name);
 const UNSUPPORTED=(name:string)=>`${name} is unsupported here · its CLI cannot run tool-free`;
 const usable=(a:{name:string,capacity:number|null})=>unsupported(a.name)?(a.capacity===null?[]:['R']):a.capacity===null?['A']:['+/-','P','R'];
 const paired=()=>!!db.query("select 1 from sqlite_master where name='device'").get()&&!!db.query('select 1 from device where approved=1').get();
 function paint(){
  if(closed)return;
  const agents=c.agents().map(a=>({...a,state:unsupported(a.name)?'Unsupported':a.capacity===null?'Not added':a.limit?'Enabled':`Paused (${a.capacity})`}));
  const on=enabledRoles(db),projects=PROJECT_ROLES.map(role=>({role,label:PROJECT_LABEL[role],on:on.includes(role)}));
  const jobs=c.jobs(),keys=[...agents.map(a=>a.name),...PROJECT_ROLES.map(r=>'project:'+r),...jobs.map(j=>j.id)];
  if(focus&&!keys.includes(focus)){selected=0;confirm=''}
  else if(focus)selected=keys.indexOf(focus);
  focus=keys[selected]!;
  const sel=agents[selected],role=sel?undefined:PROJECT_ROLES[selected-agents.length],job=sel||role?undefined:jobs[selected-agents.length-PROJECT_ROLES.length];
  const enabled=['B',...(sel?usable(sel):role?['O']:job?.state==='running'?['S']:[])];
  const text=render({node:hostname(),connection:paired()?connection():'Not paired',agents,projects,jobs,selected,message,enabled,code},out.columns||80,out.rows||24);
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
  const k=buf.toString().toLowerCase();if(k==='\x03'||k==='q'){exit();return}if(busy||closed)return;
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
 const signals=['SIGINT','SIGTERM','SIGHUP'] as const;
 for(const s of signals)process.on(s,exit);
 process.on('exit',leave);
 try{enter();input.on('data',onData);input.resume();input.once('end',exit);await done}
 finally{
  exit();clearInterval(timer);input.off('data',onData);input.off('end',exit);input.pause();
  // Signal handlers stay installed until the child is gone, so a repeated Ctrl-C cannot kill us
  // mid-cleanup. The provider runner escalates to SIGKILL; the cap covers a custom UI that ignores abort.
  let cap:ReturnType<typeof setTimeout>|undefined;
  await Promise.race([child,new Promise(r=>cap=setTimeout(r,5000))]);clearTimeout(cap);
  leave();
  for(const s of signals)process.off(s,exit);
  process.off('exit',leave);
 }
}
