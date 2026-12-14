import {hostname} from 'node:os';
import type {Database} from 'bun:sqlite';
import {controls} from './live';
import {render} from './terminal-view';
import {REFUSED} from './local-model';
import {setup,type UI} from './setup-node';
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
  const jobs=c.jobs(),keys=[...agents.map(a=>a.name),...jobs.map(j=>j.id)];
  if(focus&&!keys.includes(focus)){selected=0;confirm=''}
  else if(focus)selected=keys.indexOf(focus);
  focus=keys[selected]!;
  const sel=agents[selected],job=sel?undefined:jobs[selected-agents.length];
  const enabled=['B',...(sel?usable(sel):job?.state==='running'?['S']:[])];
  const text=render({node:hostname(),connection:paired()?connection():'Not paired',agents,jobs,selected,message,enabled,code},out.columns||80,out.rows||24);
  out.write('\x1b[H'+text.replaceAll('\n','\r\n')+'\x1b[J');
 }
 const enter=()=>{input.setRawMode(true);out.write('\x1b[?1049h\x1b[?25l');paint()};
 const leave=()=>{input.setRawMode(false);out.write('\x1b[0m\x1b[?25h\x1b[?1049l')};
 let finish:()=>void;const done=new Promise<void>(r=>finish=r);
 const abort=new AbortController();
 const exit=()=>{closed=true;abort.abort();finish()};
 async function key(buf:Buffer){
  const k=buf.toString().toLowerCase();if(k==='\x03'||k==='q'){exit();return}if(busy||closed)return;
  const agents=c.agents(),a=agents[selected];const id=focus;
  const again=confirm===k+id;confirm='';
  if(k==='\x1b[a'||k==='\x1b[b'){
   const n=agents.length+c.jobs().length;selected=(selected+n+(k.endsWith('a')?-1:1))%n;focus='';message='';
  }else if(a&&unsupported(a.name)&&['a','+','-','p'].includes(k)){
   message=UNSUPPORTED(a.name);
  }else if(k==='r'&&a&&unsupported(a.name)&&a.capacity===null){
   message=`Nothing to revoke · ${a.name} is unsupported here`;
  }else if((k==='r'&&a)||(k==='s'&&!a)){
   if(!again){confirm=k+id;message=`Press ${k.toUpperCase()} again to ${a?'revoke':'stop'} ${id.slice(0,12)}`}
   else message=a?c.change(a.name,k):c.stop(id)?'Stopping…':'Not owned by this process';
  }else if(a&&['+','-','p'].includes(k))message=c.change(a.name,k);
  else if(k==='a'&&a){
   busy=true;message=`Checking ${a.name}…`;paint();
   try{
    const state=await ui.status(a.name);if(closed)return;
    if(state==='missing')message=`Install ${a.name} first`;
    else if(state==='ready')message=c.change(a.name,'a');
    else if(!again){confirm=k+id;message=state==='signed-out'?`${a.name} is not signed in · press A again to sign in`:`Could not confirm ${a.name} sign-in · press A again to sign in`}
    else{
     input.off('data',onData);input.pause();leave();let ok=false;
     try{ok=await ui.login(a.name)&&await ui.status(a.name)==='ready'}finally{if(!closed){input.on('data',onData);input.resume();enter()}}
     if(!closed)message=ok?c.change(a.name,'a'):`${a.name} is still not signed in`;
    }
   }finally{busy=false}
  }else if(k==='b'){
   busy=true;message='Pairing…';paint();
   try{await setup(db,'pair',{...ui,say:s=>{const m=/^(.*?) · ([A-Z0-9-]{6,24})$/.exec(s);code=m?m[2]!:'';message=m?m[1]!.replace('this computer at','at'):s;paint()},wait:async()=>{await ui.wait();abort.signal.throwIfAborted()},post:async(...args)=>{const r=await ui.post(...args);abort.signal.throwIfAborted();return r}});message='Paired · A to add an agent'}finally{busy=false;code=''}
  }
  paint();
 }
 function onData(b:Buffer){key(b).catch(()=>{message='Action failed · check connection and system keychain';paint()})}
 const timer=setInterval(()=>{if(!busy)paint()},1500);
 try{enter();input.on('data',onData);input.resume();input.once('end',exit);process.once('SIGTERM',exit);await done}
 finally{clearInterval(timer);input.off('data',onData);input.off('end',exit);process.off('SIGTERM',exit);input.pause();leave()}
}
