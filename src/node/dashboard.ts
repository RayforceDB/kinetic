import {writeSync} from 'node:fs';
import {render,type View,type Job} from './terminal-view';
import {editLine} from './scope-prompt';
import {describeUsage} from './settings';
import type {Snapshot} from './node';

// The dashboard: the node's state as it changes. It draws from a Snapshot, which comes from the
// node in this process (kinetic start) or from the running node's control socket (kinetic, while
// the background container runs). With actions it can change the agents at once, pause and the
// projects; without, it is a read-only view.
export type Actions={agents:(delta:number)=>string,pause:()=>string,projects:(line:string)=>string};
export type Source={snapshot:()=>Snapshot|null,subscribe:(f:()=>void)=>()=>void};
const pad=(n:number)=>String(n).padStart(2,'0');
const day=(d:Date)=>`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const stamp=(at:number,now:Date)=>{const d=new Date(at);return (day(d)===day(now)?'':`${pad(d.getMonth()+1)}-${pad(d.getDate())} `)+`${pad(d.getHours())}:${pad(d.getMinutes())}`};
const KIND:Record<string,string>={online:'online',connecting:'connecting',offline:'offline',unpaired:'not-paired',denied:'denied'};
const tokens=(n:number)=>n>=1e6?`${(n/1e6).toFixed(1)}M`:n>=1e3?`${(n/1e3).toFixed(1)}k`:String(n);

/** The view of one snapshot. Subtasks are listed under their parent when this node runs both. */
export function toView(s:Snapshot|null,o:{node:string,now:Date,selected:number,message:string,help:boolean,prompt:string|null,readOnly:boolean}):View{
 const base={node:o.node,selected:o.selected,message:o.message,help:o.help,...o.prompt===null?{}:{prompt:{label:'Projects',value:o.prompt,hint:'owner/name adds · -owner/name removes · all'}}};
 if(!s)return {...base,connection:'Not running',connectionKind:'offline',agents:[],jobs:[],enabled:[]};
 const running=s.running.filter(r=>r.phase!=='stopping').length;
 const state=s.reason?s.reason[0]!.toUpperCase()+s.reason.slice(1):'Enabled';
 const ids=new Set(s.running.map(r=>r.task));
 const order=[...s.running.filter(r=>!r.parent||!ids.has(r.parent))];
 for(const r of s.running.filter(r=>r.parent&&ids.has(r.parent)))order.splice(order.findIndex(p=>p.task===r.parent)+1,0,r);
 const jobs:Job[]=order.map(r=>({id:`${r.task}#${r.attempt}`,agent:r.agent??'claude',title:r.title,repo:r.repo,number:r.number,role:r.role,
  elapsed:Math.max(0,(o.now.getTime()-r.started)/1000),child:!!(r.parent&&ids.has(r.parent)),
  state:r.waiting?'waiting for approval':r.phase==='stopping'?(r.handoff?'handing off':'handing back'):r.phase,
  detail:[r.continued?'continued from another agent':'',r.parent&&!ids.has(r.parent)?`subtask of ${r.parent}`:'',`${r.events} events`,r.lastTool?r.lastTool.replace(/^mcp__kinetic__/,'#'):'',
   r.usage.input_tokens||r.usage.output_tokens?`${tokens(r.usage.input_tokens)} in · ${tokens(r.usage.output_tokens)} out${r.usage.cost_usd!==undefined?` · $${r.usage.cost_usd.toFixed(2)}`:''}`:''].filter(Boolean).join(' · ')}));
 // One row per enabled agent CLI: its state, the tasks it holds of the shared limit, and what it used today.
 const day=(u:{input_tokens:number,output_tokens:number,cost_usd?:number})=>u.input_tokens||u.output_tokens?`today ${tokens(u.input_tokens)} in · ${tokens(u.output_tokens)} out${u.cost_usd?` · $${u.cost_usd.toFixed(2)}`:''}`:'';
 const agents=(s.agents??[]).filter(a=>a.enabled||a.running).map(a=>({name:a.name,
  state:a.quotaUntil!==null?'Out of quota':!a.enabled?'Off':state,limit:s.settings.agents,held:a.running,...day(a.usage.today)?{usage:day(a.usage.today)}:{}}));
 return {...base,connection:s.connection.text,connectionKind:KIND[s.connection.kind]??'error',login:s.login,
  agents:s.agents?agents:[{name:'claude',state,limit:s.settings.agents,held:running}],jobs,limits:s.limits,scope:s.scope,
  contribution:{...s.contribution,usage:{today:describeUsage(s.usage.today),total:describeUsage(s.usage.total)}},
  activity:s.activity.map(e=>({time:stamp(e.at,o.now),kind:e.kind,text:e.text})),
  enabled:o.readOnly?[]:['+/-','P','J']};
}

export async function dashboard(source:Source,o:{node:string,actions?:Actions,watch?:string,clock?:()=>Date}){
 const input=process.stdin,out=process.stdout,clock=o.clock??(()=>new Date());
 if(!input.isTTY||!out.isTTY)throw Error('terminal');
 let selected=0,message=o.watch??'',help=false,prompt:string|null=null,closed=false;
 function paint(){
  if(closed)return;
  const s=source.snapshot(),total=1+(s?.running.length??0);
  selected=Math.min(selected,total-1);
  const text=render(toView(s,{node:o.node,now:clock(),selected,message,help,prompt,readOnly:!o.actions}),out.columns||80,out.rows||24);
  out.write('\x1b[H'+text.replaceAll('\n','\r\n')+'\x1b[J');
 }
 let finish:()=>void;const done=new Promise<void>(r=>finish=r);
 const exit=()=>{closed=true;finish()};
 function key(buf:Buffer){
  const raw=buf.toString(),k=raw.toLowerCase();
  if(k==='\x03'){exit();return}
  if(prompt!==null){
   const e=editLine(prompt,raw);prompt=e.action==='edit'?e.value:null;
   if(e.action==='cancel')message='Projects unchanged';
   else if(e.action==='submit')try{message=o.actions!.projects(e.value)}catch{message='Could not save projects'}
   paint();return;
  }
  if(k==='q'){exit();return}
  if(help){help=false;paint();return}
  if(k==='?'){help=true;paint();return}
  const total=1+(source.snapshot()?.running.length??0);
  if(k==='\x1b[a'||k==='\x1b[b'){selected=(selected+total+(k.endsWith('a')?-1:1))%total;paint();return}
  if(!o.actions){message=o.watch??'Read-only';paint();return}
  try{
   if(k==='+'||k==='=')message=o.actions.agents(1);
   else if(k==='-')message=o.actions.agents(-1);
   else if(k==='p')message=o.actions.pause();
   else if(k==='j'){prompt='';message=''}
  }catch(e){message=(e as Error).message}
  paint();
 }
 // Repaints when the node changes; the clock tick only moves the elapsed times.
 const off=source.subscribe(paint);
 const tick=setInterval(paint,1000);
 const resized=()=>paint();out.on('resize',resized);
 const signals=['SIGINT','SIGTERM','SIGHUP'] as const;
 for(const s of signals)process.on(s,exit);
 const leave=()=>{try{input.setRawMode(false)}catch{};try{writeSync(out.fd,'\x1b[0m\x1b[?25h\x1b[?1049l')}catch{}};
 process.on('exit',leave);
 try{
  input.setRawMode(true);out.write('\x1b[?1049h\x1b[?25l');paint();
  input.on('data',key);input.resume();input.once('end',exit);
  await done;
 }finally{
  closed=true;off();clearInterval(tick);out.off('resize',resized);input.off('data',key);input.off('end',exit);input.pause();
  leave();process.off('exit',leave);
  for(const s of signals)process.off(s,exit);
 }
}
