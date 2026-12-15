import type {Database} from 'bun:sqlite';
import {formatHours,parseDaily,parseHours,readLimits,setDaily,setHours} from './limits';
import {changeScope,describeScope,isRepo,projectScope} from './project-scope';
import {readSettings,writeSettings,parseAgents,MAX_AGENTS} from './settings';
import {login,paired,Refused} from './pair';
import {parseAgentNames,readAgents,setAgent} from './agents';
import {AGENT_NAMES,HARNESSES,type AgentName,type AuthState} from './harness';

// The guided first run, inside the node's container: sign in with GitHub, choose the agents (Claude
// Code, Codex, Gemini CLI, OpenCode: any of them), sign each in and say how many run at once, choose
// projects, optional hours and a daily cap, and whether it runs in the background. Each answered
// step is remembered, so running kinetic again picks up where it stopped; kinetic setup asks
// everything again. Roles are not chosen here: the hub sends one with every task, whichever agent
// runs it.
export type Step='github'|'agent'|'projects'|'limits'|'start';
export type Outcome='background'|'foreground'|'incomplete'|'stopped';
export type IO={
 say:(line:string)=>void,
 ask:(question:string)=>Promise<string|null>, // null when input closed
 status:(agent:AgentName)=>Promise<AuthState>, // signed in? 'missing' when its CLI is not installed
 install:(agent:AgentName)=>Promise<boolean>, // installs its CLI into ~/.kinetic/tools
 login:(agent:AgentName)=>Promise<boolean>, // runs its sign-in on this terminal
 pair:(say:(s:string)=>void)=>Promise<void>,
};
// Who makes each agent and what it signs in with, for the contributor choosing.
export const ABOUT:Record<AgentName,string>={
 claude:'Anthropic · a Claude Pro or Max plan, or an Anthropic API key',
 codex:'OpenAI · a ChatGPT plan (Plus, Pro, Business), or an OpenAI API key',
 gemini:'Google · a Google account (free tier included), or a Gemini API key',
 opencode:'open source · any provider: OpenCode Zen, Anthropic, OpenAI, GitHub Copilot, OpenRouter, ...',
};
const TABLE='CREATE TABLE IF NOT EXISTS node_setup(step TEXT PRIMARY KEY,at INTEGER NOT NULL)';
const answered=(db:Database,step:Step)=>{db.run(TABLE);return !!db.query('SELECT 1 FROM node_setup WHERE step=?').get(step)};
const answer=(db:Database,step:Step)=>{db.run(TABLE);db.run('INSERT OR REPLACE INTO node_setup VALUES(?,?)',[step,Date.now()])};
/** Steps not done yet. The agents' sign-ins are checked live, so they are not listed here. */
export function remaining(db:Database):Step[]{
 const out:Step[]=[];
 if(!paired(db))out.push('github');
 for(const s of ['agent','projects','limits','start'] as const)if(!answered(db,s))out.push(s);
 return out;
}
const TODO:Record<Step,string>={github:'sign in with GitHub',agent:'choose and sign in your agents',projects:'choose projects',limits:'choose limits',start:'choose how it runs'};
export const explain=(steps:Step[])=>['Kinetic is not set up yet. Run kinetic in a terminal to finish setup:',...steps.map(s=>`  · ${TODO[s]}`)].join('\n');
const why=(e:unknown)=>{
 const m=String((e as Error)?.message??e);
 if(e instanceof Refused)return `the hub did not accept this GitHub account (${e.reason})`;
 return m==='offline'?'cannot reach the hub · check your connection':m==='pair'?'the code expired or was not approved':m==='key'?'the key file of this pairing is missing; run kinetic reset --yes, then kinetic':m;
};
const STEPS=5;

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

 say('Welcome to Kinetic. Your computer lends its coding agents to open-source projects: the hub sends');
 say('tasks (reviews, fixes), your agents work on them, and the results are credited to you on GitHub.');
 say('Enter accepts the answer in capitals; Ctrl-C stops. Run kinetic again to pick up where you left off.');

 head(1,'Sign in with GitHub');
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

 // Installed and signed in, or the contributor said not now (the agent is then left off).
 async function ready(name:AgentName):Promise<'ready'|'skipped'|'quit'>{
  const h=HARNESSES[name];
  let st=await io.status(name);
  if(st==='missing'){
   if(!h.package){say(`  ${h.label} is missing from this image. Update Kinetic, then run kinetic again.`);return 'skipped'}
   say(`  Installing ${h.label} (${h.package}) into ~/.kinetic/tools, once…`);
   if(!await io.install(name)){say(`  Could not install ${h.label}; check the connection and try kinetic agents enable ${name}.`);return 'skipped'}
   st=await io.status(name);
  }
  while(st!=='ready'){
   say(st==='signed-out'?`  ${h.label} is not signed in yet. Its login stays in ~/.kinetic/${name} on this computer.`:`  Could not confirm that ${h.label} is signed in.`);
   for(const l of h.login.help)say(`  ${l}`);
   const r=await yes(`Sign in to ${h.label} now?`);
   if(r==='quit')return 'quit';
   if(r==='no'){say(`  ${h.label} stays off until it is signed in: kinetic agents login ${name}.`);return 'skipped'}
   await io.login(name);
   st=await io.status(name);
  }
  say(`  ✓ ${h.label} is signed in.`);
  return 'ready';
 }
 head(2,'Your agents');
 const s=readSettings(db),on=()=>readAgents(db).filter(a=>a.enabled).map(a=>a.name);
 if(!ask('agent')){
  // Choices stand; sign-ins are checked every time, since a login can expire.
  for(const n of on()){const r=await ready(n);if(r==='quit')return 'stopped';if(r==='skipped')setAgent(db,n,{enabled:false})}
  const names=on();
  say(`  ✓ ${s.enabled&&names.length?`${names.map(n=>HARNESSES[n].label).join(', ')} · up to ${s.agents} at once`:'Not enabled · kinetic agents enable NAME, then kinetic resume'}.`);
 }else{
  say('  · The hub sends tasks from projects that asked for help; each comes with its role, whichever agent runs it.');
  say('  · Each task runs in a fresh clone inside this container, with every tool on: the agent can');
  say('    run commands, build and test. It cannot see your files: only ~/.kinetic is shared with it.');
  say('  · Its work goes back to the hub as it happens; if it stops, another agent (any of these) continues from there.');
  say(`  · It uses your own plan or key with that agent${who?`, and the results are credited to @${who}`:''}.`);
  say('  Choose any of these; with several, tasks go to whichever is free, and one out of quota leaves the rest working:');
  for(const n of AGENT_NAMES)say(`    ${n.padEnd(9)} ${HARNESSES[n].label} · ${ABOUT[n]}`);
  const dflt=on().join(' ')||'claude';
  const pick=await value('Which agents? Names separated by spaces, or none:',dflt,t=>t.toLowerCase()==='none'?[]:parseAgentNames(t.split(/[\s,]+/).filter(Boolean)));
  if(pick===null)return 'stopped';
  const chosen:AgentName[]=[];
  for(const n of pick.v){const r=await ready(n);if(r==='quit')return 'stopped';if(r==='ready')chosen.push(n)}
  for(const n of AGENT_NAMES)setAgent(db,n,{enabled:chosen.includes(n)});
  if(chosen.length){
   const n=await value(`How many tasks may run at once, across these agents (1-${MAX_AGENTS})?`,String(s.agents),parseAgents);
   if(n===null)return 'stopped';
   writeSettings(db,{enabled:true,agents:n.v});say(`  ✓ ${chosen.map(n=>HARNESSES[n].label).join(', ')} · up to ${n.v} at once.`);
  }else{writeSettings(db,{enabled:false});say('  No agent enabled · nothing runs until kinetic agents enable NAME and kinetic resume.')}
  answer(db,'agent');
 }

 head(3,'Projects');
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

 head(4,'Hours and a daily cap (optional)');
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

 head(5,'Start');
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
 if(!readSettings(db).enabled||!on().length){say('Set up, but no agent is enabled. kinetic agents enable NAME, then kinetic resume.');return 'incomplete'}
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
