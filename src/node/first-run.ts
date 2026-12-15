import type {Database} from 'bun:sqlite';
import {formatHours,parseDaily,parseHours,readLimits,setDaily,setHours} from './limits';
import {changeScope,describeScope,isRepo,projectScope} from './project-scope';
import {readSettings,writeSettings,parseAgents,MAX_AGENTS} from './settings';
import {login,paired,Refused} from './pair';

// The guided first run, inside the node's container: sign Claude in, sign in with GitHub, enable
// the agent and say how many run at once, choose projects, optional hours and a daily cap, and
// whether it runs in the background. Each answered step is remembered, so running kinetic again
// picks up where it stopped; kinetic setup asks everything again. Roles are not chosen here: the
// hub sends one with every task.
export type Step='claude'|'github'|'agent'|'projects'|'limits'|'start';
export type Outcome='background'|'foreground'|'incomplete'|'stopped';
export type IO={
 say:(line:string)=>void,
 ask:(question:string)=>Promise<string|null>, // null when input closed
 claude:()=>Promise<'ready'|'signed-out'|'missing'|'unknown'>,
 login:()=>Promise<boolean>, // runs `claude auth login` on this terminal
 pair:(say:(s:string)=>void)=>Promise<void>,
};
const TABLE='CREATE TABLE IF NOT EXISTS node_setup(step TEXT PRIMARY KEY,at INTEGER NOT NULL)';
const answered=(db:Database,step:Step)=>{db.run(TABLE);return !!db.query('SELECT 1 FROM node_setup WHERE step=?').get(step)};
const answer=(db:Database,step:Step)=>{db.run(TABLE);db.run('INSERT OR REPLACE INTO node_setup VALUES(?,?)',[step,Date.now()])};
/** Steps not done yet. Claude's sign-in is checked live, so it is not listed here. */
export function remaining(db:Database):Step[]{
 const out:Step[]=[];
 if(!paired(db))out.push('github');
 for(const s of ['agent','projects','limits','start'] as const)if(!answered(db,s))out.push(s);
 return out;
}
const TODO:Record<Step,string>={claude:'sign in to Claude',github:'sign in with GitHub',agent:'enable your agent',projects:'choose projects',limits:'choose limits',start:'choose how it runs'};
export const explain=(steps:Step[])=>['Kinetic is not set up yet. Run kinetic in a terminal to finish setup:',...steps.map(s=>`  · ${TODO[s]}`)].join('\n');
const why=(e:unknown)=>{
 const m=String((e as Error)?.message??e);
 if(e instanceof Refused)return `the hub did not accept this GitHub account (${e.reason})`;
 return m==='offline'?'cannot reach the hub · check your connection':m==='pair'?'the code expired or was not approved':m==='key'?'the key file of this pairing is missing; run kinetic reset --yes, then kinetic':m;
};
const STEPS=6;

export async function guide(db:Database,io:IO,{all=false}={}):Promise<Outcome>{
 const {say}=io;
 type Reply='yes'|'no'|'quit';
 async function yes(q:string,dflt:'yes'|'no'='yes'):Promise<Reply>{
  for(;;){
   const a=await io.ask(`  ${q} ${dflt==='yes'?'[Y/n]':'[y/N]'} `);
   if(a===null)return 'quit';
   const t=a.trim().toLowerCase();
   if(!t)return dflt;
   if(['y','yes'].includes(t))return 'yes';
   if(['n','no'].includes(t))return 'no';
   say('  Answer y or n.');
  }
 }
 async function value<T>(q:string,dflt:string,parse:(t:string)=>T):Promise<{v:T}|null>{
  for(;;){
   const a=await io.ask(`  ${q} [${dflt}] `);if(a===null)return null;
   try{return {v:parse(a.trim()||dflt)}}catch(e){say(`  ${(e as Error).message}`)}
  }
 }
 const head=(n:number,title:string)=>{say('');say(`${n}/${STEPS} · ${title}`)};
 const ask=(step:Step)=>all||!answered(db,step);

 say('Welcome to Kinetic. Your computer lends its Claude to open-source projects: the hub sends');
 say('tasks (reviews, fixes), your agent works on them, and the results are credited to you on GitHub.');
 say('Enter accepts the answer in capitals; Ctrl-C stops. Run kinetic again to pick up where you left off.');

 head(1,'Claude');
 let claude=await io.claude();
 while(claude!=='ready'){
  if(claude==='missing'){say('  The Claude Code CLI is missing from this image. Update Kinetic, then run kinetic again.');return 'incomplete'}
  say(claude==='signed-out'?'  Claude is not signed in here yet. Your login stays in ~/.kinetic/claude on this computer.':'  Could not confirm that Claude is signed in (claude auth status failed).');
  const r=await yes('Sign in now? (Claude prints a link: open it, approve, and paste the code back here)');
  if(r!=='yes')return r==='quit'?'stopped':'incomplete';
  await io.login();
  claude=await io.claude();
 }
 say('  ✓ Claude is signed in.');

 head(2,'Sign in with GitHub');
 if(!paired(db)){
  say('  Kinetic credits every result to your GitHub account. Nothing else is shared.');
  const r=await yes('Sign in with GitHub now?');
  if(r!=='yes')return r==='quit'?'stopped':'incomplete';
  try{
   await io.pair(s=>{
    const m=/^(.*?) · ([A-Z0-9-]{6,24})$/.exec(s);
    if(!m)return say(`  ${s}`);
    if(m[1]!.startsWith('Sign in with GitHub'))say('  Open https://github.com/login/device in your browser and enter this code:');
    else say(`  ${m[1]}:`);
    say(`      ${m[2]}`);
    say('  Waiting for approval… Ctrl-C stops; run kinetic again to start over.');
   });
  }catch(e){say(`  Sign-in did not finish: ${why(e)}.`);return 'incomplete'}
 }
 const who=login(db);say(`  ✓ Signed in${who?` as @${who}`:''}.`);

 head(3,'Your agent');
 const s=readSettings(db);
 if(!ask('agent'))say(`  ✓ ${s.enabled?`Enabled · up to ${s.agents} at once`:'Not enabled · kinetic resume enables it'}.`);
 else{
  say('  · The hub sends tasks from projects that asked for help; each comes with its role.');
  say('  · Each task runs in a fresh clone inside this container, with every tool on: the agent can');
  say('    run commands, build and test. It cannot see your files: only ~/.kinetic is shared with it.');
  say('  · Its work goes back to the hub as it happens; if it stops, another agent continues from there.');
  say(`  · It uses your Claude plan${who?`, and the results are credited to @${who}`:''}.`);
  const r=await yes('Enable your agent?');
  if(r==='quit')return 'stopped';
  if(r==='yes'){
   const n=await value(`How many agents may run at once (1-${MAX_AGENTS})?`,String(s.agents),parseAgents);
   if(n===null)return 'stopped';
   writeSettings(db,{enabled:true,agents:n.v});say(`  ✓ Enabled · up to ${n.v} at once.`);
  }else{writeSettings(db,{enabled:false});say('  Not enabled · nothing runs until kinetic resume.')}
  answer(db,'agent');
 }

 head(4,'Projects');
 if(!ask('projects'))say(`  ✓ ${describeScope(projectScope(db))}.`);
 else{
  const r=await yes('Help every project on the hub?');
  if(r==='quit')return 'stopped';
  if(r==='yes')changeScope(db,'all');
  else{
   const now=projectScope(db),dflt=now.mode==='list'&&now.repos.length?now.repos.join(' '):'';
   const list=await value('Which projects? owner/name, separated by spaces:',dflt,t=>{
    const repos=t.split(/[\s,]+/).filter(Boolean);
    if(!repos.length)throw Error('Name at least one project, like RayforceDB/rayforce');
    for(const x of repos)if(!isRepo(x))throw Error(`Not a GitHub repository: ${x}`);
    return repos;
   });
   if(list===null)return 'stopped';
   changeScope(db,'all');changeScope(db,'add',list.v);
  }
  say(`  ✓ ${describeScope(projectScope(db))}.`);
  answer(db,'projects');
 }

 head(5,'Hours and a daily cap (optional)');
 const lim=readLimits(db),describe=(h:typeof lim.hours,d:number|null)=>`${h?`only ${formatHours(h)} local time`:'any time of day'}, ${d?`at most ${d} tasks a day`:'no daily cap'}`;
 if(!ask('limits'))say(`  ✓ ${describe(lim.hours,lim.daily)}.`);
 else{
  say(`  Now: ${describe(lim.hours,lim.daily)}.`);
  const r=await yes('Keep that?');
  if(r==='quit')return 'stopped';
  if(r==='no'){
   const hours=await value('Active hours, like 22:00-07:00, or any:',lim.hours?formatHours(lim.hours):'any',t=>['any','off'].includes(t.toLowerCase())?null:parseHours(t));
   if(hours===null)return 'stopped';
   const daily=await value('Daily cap, or none:',lim.daily?String(lim.daily):'none',t=>['none','off'].includes(t.toLowerCase())?0:parseDaily(t));
   if(daily===null)return 'stopped';
   setHours(db,hours.v);setDaily(db,daily.v);
  }
  const l=readLimits(db);say(`  ✓ ${describe(l.hours,l.daily)}. Change it any time with kinetic limits.`);
  answer(db,'limits');
 }

 head(6,'Start');
 let bg=readSettings(db).background;
 if(!ask('start'))say(`  ✓ ${bg?'Runs in the background':'Runs in this terminal'}.`);
 else{
  say('  In the background, Kinetic keeps working with this terminal closed and starts again after a');
  say('  reboot, until kinetic down. Otherwise it runs while the dashboard is open.');
  const r=await yes('Run in the background?');
  if(r==='quit')return 'stopped';
  bg=r==='yes';writeSettings(db,{background:bg});answer(db,'start');
 }
 say('');
 if(!readSettings(db).enabled){say('Set up, but your agent is not enabled. kinetic resume enables it.');return 'incomplete'}
 say(bg?'All set. Starting Kinetic in the background; kinetic opens the dashboard, kinetic down stops it.':'All set. Opening the dashboard; Q stops Kinetic.');
 return bg?'background':'foreground';
}

// Line input for guide() in a cooked terminal. Input is paused between questions, so a login CLI
// started in between owns the terminal. close() hands stdin back, for the dashboard.
export function lineReader(input:NodeJS.ReadStream,out:{write(s:string):unknown}){
 let buf='',ended=false,want:((s:string|null)=>void)|null=null;
 const flush=()=>{
  if(!want)return;
  const i=buf.indexOf('\n');if(i<0&&!ended)return;
  const w=want;want=null;input.pause();
  if(i<0)return w(null);
  const line=buf.slice(0,i).replace(/\r$/,'');buf=buf.slice(i+1);w(line);
 };
 const data=(b:Buffer|string)=>{buf+=b.toString();flush()},end=()=>{ended=true;flush()};
 input.on('data',data);input.on('end',end);
 return {ask(q:string){out.write(q);return new Promise<string|null>(r=>{want=r;input.resume();flush()})},
  close(){input.off('data',data);input.off('end',end);input.pause()}};
}
