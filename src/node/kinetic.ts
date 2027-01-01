import {homedir,hostname,tmpdir} from 'node:os';
import {join} from 'node:path';
import {chmodSync,existsSync,lstatSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {Rdb} from './rdb';
import {NODE_TABLES} from './tables';
import {acquireInstance} from './instance';
import {deviceKey,hub,HubMismatch,login,pair,poster,reset,device} from './pair';
import {lineReader,remaining,explain} from './first-run';
import {dashboard,dbControl,type AgentOps,type Source} from './dashboard';
import {runSetup} from './setup-run';
import {needed,type SetupIO} from './setup';
import {tty} from './term';
import {record} from './activity';
import type {ProjectItem} from './picker';
import {startNode,type Snapshot} from './node';
import {restorePackages} from './toolchain';
import {clearStarting,describeStarting,lastExit,markStarting,readStarting,recordExit,type Starting} from './starting';
import {chooseNetwork,chosenNetwork,describeNetwork,network} from './network';
import {apply,askUpdate,awaitUpdate,notify,serve,snapshot,socketPath,updateNone,watch} from './control';
import {describeUpdate,updateMode} from './update';
import {listen} from './activity';
import {changeScope,describeScope,projectScope} from './project-scope';
import {describeLimits,formatHours,limitState,parseDaily,parseHours,setDaily,setHours} from './limits';
import {ceiling,contribution,readSettings,writeSettings,want,parseAgents,pause,resume,usageTotals,describeUsage,REASON,MAX_AGENTS} from './settings';
import {agentLimit,blocked,checkEffort,parseAgentNames,parseAtOnce,readAgents,setAgent,signedIn} from './agents';
import {EFFORTS,isEffort,isTier,TIERS} from '../shared/bus';
import {AGENT_NAMES,HARNESSES,agentBin,agentEnv,agentHome,authStatus,install,isAgentName,listModels,version,type AgentName,type Effort} from './harness';
import {geminiApiKey} from './harness/gemini';
import {describeRecover,parseRecover,readRecover,writeRecover} from './recover';
// Imported, not read at run time, so the version travels with the code.
import pkg from '../../package.json';

// The kinetic command inside the node's container. The host wrapper (packaging/node/kinetic)
// passes its commands through: `docker exec` into the running node, or a one-off container.
const COMMANDS:[string,string][]=[
 ['run','Run the node without a dashboard (what the background container runs)'],
 ['start','Set up if needed, then run the node with the dashboard in this terminal'],
 ['first-run','The guided setup; --all asks every step again'],
 ['dashboard','The running node: watch it and change its settings'],
 ['status','Show pairing, choices, limits, usage and the running node; --json as one object, --check for the exit code'],
 ['pause','Take no new work; running tasks are handed back with their journal and changes'],
 ['resume','Take work again (also after an agent\'s usage limit)'],
 ['agents','Show the agents: agents enable|disable NAME... | login NAME | model NAME MODEL|default | effort NAME LEVEL|default | cap NAME TIER|any [EFFORT|any] | update'],
 ['projects','Show or choose projects: projects all | add OWNER/NAME... | remove OWNER/NAME...'],
 ['recover','Show or set the one interrupted draft review this node takes, and nothing else: recover TASK ROLE BASE REVISION DIGEST'],
 ['limits',`Show or set limits: limits agents 1-${MAX_AGENTS} | agents NAME 1-${MAX_AGENTS}|any | hours HH:MM-HH:MM|off | daily N|off`],
 ['refresh','Tell the running node to read its settings again'],
 ['reset','Forget this computer\'s key and pairing; keeps history and choices (requires --yes)'],
 ['await-update','For the host\'s updater: wait until the running node is ready to be replaced; --now asks it to update now; --none VERSION says nothing newer than VERSION could be installed'],
 ['version','Print the version'],
 ['help','Show this help'],
];
// How this process reaches the node's database (src/shared/rdb.ts), which one process writes: the node
// that runs holds it. A command beside it works on a copy the node hands over (control.ts, snapshot)
// and hands each change back (apply); without a running node the command opens the database itself.
let flush:()=>Promise<void>=async()=>{};
function remoteDb(tables:NonNullable<Awaited<ReturnType<typeof snapshot>>>){
 const db=new Rdb();
 for(const [t,rows] of Object.entries(tables))if(t in NODE_TABLES)db.load(t,rows);
 let chain=Promise.resolve();
 db.onCommit=ops=>{chain=chain.then(async()=>{const r=await apply(socketPath(),ops);if(!r?.ok)console.error(`The running node did not take the change: ${r?.text??'it did not answer'}`)})};
 return {db,flush:()=>chain};
}
const statusPath=()=>socketPath()+'.status';
async function commandSnapshot(){
 // During package restore only status may read a copy. Do not expose a watch or accept edits yet.
 return await snapshot(socketPath())??(cmd==='status'?await snapshot(statusPath()):null);
}
async function openNodeDb(owns:boolean){
 if(!owns){
  const tables=await commandSnapshot();
  if(tables)return remoteDb(tables);
 }
 const at=join(dir,'node.rdb'),legacy=join(dir,'node.db');
 // A node before 1.10 kept node.db (SQLite), which 1.10.x imported; this version does not, so it leaves it be.
 if(existsSync(join(at,'IMPORTING'))||!existsSync(join(at,'CURRENT'))&&existsSync(legacy))
  throw Error(`${legacy} is the database of a node before 1.10, not imported: run kinetic update 1.10.2 and start the node once, which imports it, then kinetic update`);
 let db:Rdb;
 try{db=new Rdb({dir:at})}catch(e){
  if(!/in use/.test(String((e as Error)?.message)))throw e;
  // The restore socket can close mid-copy as the node switches to the live socket.
  if(cmd==='status')for(const ms of [10,40,100,200]){
   await Bun.sleep(ms);
   const tables=await commandSnapshot();
   if(tables)return remoteDb(tables);
  }
  throw Error('running');
 }
 return {db,flush:async()=>{}};
}
const usage=()=>['Usage: kinetic [command]','',...COMMANDS.map(([c,d])=>`  ${c.padEnd(10)} ${d}`)].join('\n');
const [first='start',...rest]=Bun.argv.slice(2);
const cmd=({'--help':'help','-h':'help','--version':'version'} as Record<string,string>)[first]??first;
const argsOk=cmd==='projects'?rest.length===0||(rest[0]==='all'&&rest.length===1)||(['add','remove'].includes(rest[0]!)&&rest.length>1)
 :cmd==='limits'?rest.length===0||(rest.length===2&&['hours','daily','agents'].includes(rest[0]!))||(rest.length===3&&rest[0]==='agents')
 :cmd==='recover'?rest.length===0||rest.length===5
 :cmd==='reset'?rest.length<=1&&(!rest.length||rest[0]==='--yes')
 :cmd==='first-run'?rest.length<=1&&(!rest.length||rest[0]==='--all')
 :cmd==='status'?new Set(rest).size===rest.length&&rest.every(a=>a==='--check'||a==='--json')
 :cmd==='await-update'?(rest.length<=1&&(!rest.length||rest[0]==='--now'))||(rest[0]==='--none'&&rest.length<=2)
 :cmd==='agents'?rest.length===0||(['enable','disable'].includes(rest[0]!)&&rest.length>1)||(rest[0]==='login'&&rest.length===2)
  ||(['model','effort'].includes(rest[0]!)&&rest.length===3)||(rest[0]==='cap'&&(rest.length===3||rest.length===4))||(rest[0]==='update'&&rest.length<=2)
 :rest.length===0;
if(!COMMANDS.some(([c])=>c===cmd)||!argsOk){console.error(usage());process.exit(2)}
if(cmd==='help'){console.log(usage());process.exit(0)}
if(cmd==='version'){
 console.log(pkg.version);
 // The running node knows whether a newer release is out.
 const f=await follow(),line=describeUpdate(f?.source.snapshot()?.update);f?.close();
 if(line)console.log(line);
 process.exit(0);
}
// For the host's updater (the wrapper's kinetic updater and kinetic update): 0 and the version when the
// node is ready to be replaced, 1 when it refuses, 3 when no node runs (or it stopped meanwhile).
if(cmd==='await-update'&&rest[0]==='--none'){
 // The updater installed nothing newer: the node goes back to work and leaves that release alone for a while.
 const r=await updateNone(socketPath(),rest[1]??'');
 if(!r){console.error('Kinetic is not running.');process.exit(3)}
 console.log(r.text);process.exit(r.ok?0:1);
}
if(cmd==='await-update'){
 const r=await awaitUpdate(socketPath(),rest[0]==='--now');
 if(!r){console.error('Kinetic is not running.');process.exit(3)}
 if('refused' in r){console.error(r.refused);process.exit(1)}
 console.log(r.to);process.exit(0);
}
if(cmd==='reset'&&rest[0]!=='--yes'){console.error('kinetic reset forgets this computer\'s key and pairing. History and choices are kept.\nRun kinetic reset --yes to continue.');process.exit(2)}
// Checked before anything is written, so a typo changes nothing.
let limitChange:((db:Rdb)=>void)|undefined;
if(cmd==='limits'&&rest.length){
 const [what,value]=rest as [string,string];
 try{
  if(what==='hours'){const h=value==='off'?null:parseHours(value);limitChange=db=>setHours(db,h)}
  else if(what==='daily'){const d=value==='off'?0:parseDaily(value);limitChange=db=>setDaily(db,d)}
  else if(rest.length===3){
   // An agent's own limit: kinetic limits agents codex 1 (any: none, it shares the node's).
   const [name]=parseAgentNames([value]),n=parseAtOnce(rest[2]!);
   limitChange=db=>{setAgent(db,name!,{atOnce:n});if(n!==null&&n>readSettings(db).agents)writeSettings(db,{agents:n})};
  }
  else{const n=parseAgents(value);limitChange=db=>writeSettings(db,{agents:n})}
 }catch(e){console.error((e as Error).message);process.exit(2)}
}

const dir=join(homedir(),'.kinetic');
const node=process.env.KINETIC_HOST||hostname();
const say=(s:string)=>console.log(s);
// Tells a running node about a change; says whether it took it.
async function changed(){await flush();if(await notify(socketPath()))say('The running node took the change.')}
// A model or effort reaches the tasks that start after it: one already running keeps its own until it ends.
async function changedRuns(){await flush();if(await notify(socketPath()))say('The running node took the change: tasks that start from now on use it; tasks already running keep their setting until they finish.')}
const agentStatus=(name:AgentName)=>authStatus(name,dir);
// Its own sign-in, on this terminal. Gemini can also take an API key, asked for here.
async function agentLogin(name:AgentName,ask?:(q:string)=>Promise<string|null>):Promise<boolean>{
 const h=HARNESSES[name],bin=agentBin(name,process.env,dir);
 if(!bin){console.error(`${h.label} is not installed: kinetic agents enable ${name}`);return false}
 if(name==='gemini'&&ask){
  const how=(await ask('  Sign in with Google (Enter), or use a Gemini API key (k)? '))?.trim().toLowerCase();
  if(how==='k'){
   const key=(await ask('  Paste the API key from https://aistudio.google.com/apikey: '))?.trim();
   if(!key)return false;
   try{geminiApiKey(agentHome('gemini',dir),key);return true}catch(e){say(`  ${(e as Error).message}.`);return false}
  }
 }
 return await Bun.spawn(h.login.argv(bin),{env:{...agentEnv(name,dir),...h.login.env},stdio:['inherit','inherit','inherit']}).exited===0;
}
async function agentInstall(name:AgentName){
 const r=await install(name,dir);
 if(!r.ok)console.error(r.output.split('\n').slice(-5).join('\n'));
 return r.ok;
}

try{
 process.umask(0o077);
 mkdirSync(dir,{recursive:true,mode:0o700});
 const st=lstatSync(dir);
 if(!st.isDirectory()||st.uid!==process.getuid!())throw Error('directory');
 if(st.mode&0o077)chmodSync(dir,0o700);
 if(cmd==='dashboard')await watchDashboard();
 else await command();
}catch(e){
 const message=String((e as Error)?.message??e);
 const errors:Record<string,string>={
  running:'Kinetic is already running (kinetic down stops the background node).',
  directory:'Expected ~/.kinetic to be a directory owned by you.',
  terminal:'Run kinetic in a terminal.',
  hub:'KINETIC_HUB must be an https origin, such as https://hub.example.org.',
  key:'The key of this pairing is missing from ~/.kinetic. Run kinetic reset --yes, then kinetic to pair again.',
  unpaired:'This computer is not signed in yet. Run kinetic to set it up.',
 };
 console.error(e instanceof HubMismatch?message:errors[message]??`Kinetic failed: ${message}`);
 process.exitCode=1;
}

async function command(){
 // The commands that run the node, or reset it, hold its database; the others work beside a running node.
 const opened=await openNodeDb(cmd==='start'||cmd==='run'||cmd==='reset');
 flush=opened.flush;
 using db=opened.db;
 const origin=cmd==='reset'?'':hub(db);
 if(cmd==='status')await status(db,origin);
 else if(cmd==='refresh'){if(!await notify(socketPath())){console.error('Kinetic is not running.');process.exitCode=1}}
 else if(cmd==='pause'){pause(db);say('Paused · running tasks go back to the hub with their work. kinetic resume takes work again.');await changed()}
 else if(cmd==='resume'){
  if(!readSettings(db).enabled)writeSettings(db,{enabled:true});
  resume(db);
  const on=readAgents(db).filter(a=>a.enabled);
  say(on.length?`Resumed · taking work again with ${on.map(a=>HARNESSES[a.name].label).join(', ')}.`:'Resumed, but no agent is enabled: kinetic agents enable NAME.');
  await changed();
 }
 else if(cmd==='agents')await agents(db);
 else if(cmd==='limits'){
  limitChange?.(db);
  say(`Agents at once: ${readSettings(db).agents}${ownLimits(db)}`);for(const l of describeLimits(limitState(db)))say(l);
  if(limitChange)await changed();
 }
 else if(cmd==='projects'){
  say(describeScope(rest.length?changeScope(db,rest[0] as 'all'|'add'|'remove',rest.slice(1)):projectScope(db)));
  if(rest.length)await changed();
 }
 else if(cmd==='recover'){
  if(rest.length){
   const r=parseRecover(rest);
   if(writeRecover(dir,r)==='written'){say(describeRecover(r));await changed()}
   else say(describeRecover(r));
  }
  else say(describeRecover(readRecover(dir)));
 }
 else if(cmd==='reset'){
  using _lock=acquireInstance(join(dir,'instance.lock'));
  say(reset(db,dir)==='none'?'Nothing to reset · this computer is not paired':'Reset · run kinetic to pair again');
 }
 else if(cmd==='first-run'){
  // For the host wrapper: 0 starts the background container, 3 runs in the foreground.
  const outcome=await setup(db,origin,rest[0]==='--all');
  process.exitCode=outcome==='background'?0:outcome==='foreground'?3:1;
 }
 else if(cmd==='run')await headless(db,origin);
 else await start(db,origin);
}

// The hub's projects, for the picker.
async function hubProjects(origin:string):Promise<ProjectItem[]>{
 const r=await fetch(`${origin}/api/v1/projects`,{signal:AbortSignal.timeout(10000),redirect:'error'}).catch(()=>{throw Error('cannot reach the hub')});
 if(!r.ok)throw Error(`the hub answered ${r.status}`);
 const body=await r.json() as {items?:{repo?:unknown,open?:unknown,done?:unknown,paused?:unknown}[]};
 return (body.items??[]).filter(i=>typeof i.repo==='string').slice(0,5000).map(i=>({repo:i.repo as string,open:Number(i.open)||0,done:Number(i.done)||0,...i.paused===true?{paused:true}:{}}));
}
// An agent's sign-in on this terminal, with what to expect first.
async function loginHere(name:AgentName){
 const h=HARNESSES[name];
 process.stdout.write(`\x1b[2J\x1b[H\x1b[1mSigning in to ${h.label}\x1b[0m · its own sign-in runs below; you come back when it ends.\n\n`);
 for(const l of h.login.help)say(`  ${l}`);
 say('');
 const ok=await agentLogin(name);
 const st=await agentStatus(name);
 say(st==='ready'?`\n✓ ${h.label} is signed in. Back in a moment…`:`\n${h.label} is not signed in yet. Back in a moment…`);
 await Bun.sleep(st==='ready'?700:1500);
 return ok&&st==='ready';
}
function agentOps(origin:string):AgentOps{
 return {status:agentStatus,install:agentInstall,login:loginHere,projects:()=>hubProjects(origin),models:n=>listModels(n,dir),
  apiKey:async(name,key)=>{if(name!=='gemini')throw Error('Only Gemini CLI takes an API key here');geminiApiKey(agentHome('gemini',dir),key)}};
}
// The clipboard of the terminal (OSC 52), where the terminal allows it.
function copy(text:string){try{process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`)}catch{}}
// A browser, when this runs where one can open (not in the container).
function open(url:string){
 const bin=Bun.which('xdg-open')??Bun.which('open');
 if(!bin||!(process.env.DISPLAY||process.env.WAYLAND_DISPLAY||process.platform==='darwin'))return;
 try{Bun.spawn([bin,url],{stdio:['ignore','ignore','ignore']}).unref()}catch{}
}
async function setup(db:Rdb,origin:string,all:boolean){
 if(!process.stdin.isTTY||!process.stdout.isTTY){console.error(explain(remaining(db)));return 'incomplete' as const}
 if(!all&&!await needed(db,agentStatus)){
  const bg=readSettings(db).background;
  if(!readSettings(db).enabled||!readAgents(db).some(a=>a.enabled)){say('Set up, but no agent is on: kinetic setup, or kinetic agents enable NAME.');return 'incomplete' as const}
  return bg?'background' as const:'foreground' as const;
 }
 const ops=agentOps(origin);
 const io:SetupIO={...ops,version:n=>version(n,dir),copy,open,
  pair:say=>pair(db,dir,{post:poster(origin),say,wait:()=>Bun.sleep(3000),origin})};
 const outcome=await runSetup(db,io,tty(),{all,hub:origin,network:{mode:chosenNetwork(dir),set:m=>chooseNetwork(dir,m)}});
 if(outcome==='background')say('All set. Starting Kinetic in the background; kinetic opens the dashboard, kinetic down stops it.');
 else if(outcome==='foreground')say('All set. Opening the dashboard; Q stops Kinetic.');
 else if(outcome==='stopped')say('Setup stopped. Run kinetic again to pick up where you left off.');
 return outcome;
}
// A snapshot of the running node, kept current from its control socket.
async function follow():Promise<{source:Source,close:()=>void}|null>{
 let last:Snapshot|null=null;const subs=new Set<()=>void>();
 let ready:()=>void;const first=new Promise<void>(r=>ready=r);
 const close=await watch(socketPath(),s=>{last=s;ready();for(const f of subs)f()},()=>{last=null;for(const f of subs)f()});
 if(!close)return null;
 await Promise.race([first,Bun.sleep(2000)]);
 return {source:{snapshot:()=>last,subscribe:f=>{subs.add(f);return ()=>{subs.delete(f)}}},close};
}
// A dashboard never opens node.rdb: even before the socket exists the node needs its writer lock.
async function watchDashboard(){
 const s=await whileStarting();
 if(!s){
  console.error('Kinetic is not running. kinetic up starts it in the background.');
  const last=lastExit(dir);if(last)console.error(`Last stop: ${last}`);
  process.exitCode=1;return;
 }
 try{
  if(!s.tables){await dashboard(s.source,{node,term:tty(),readOnly:"Read-only: the running node did not hand over its database",version:pkg.version});return}
  const opened=remoteDb(s.tables);
  using db=opened.db;
  const control=dbControl(db,note=>opened.flush().then(()=>notify(socketPath(),note)),{update:async()=>{const r=await askUpdate(socketPath());return r?{text:r.text,tone:r.ok?'ok':'bad'}:{text:'The node did not answer',tone:'bad'}}});
  await dashboard(s.source,{node,term:tty(),control,ops:agentOps(hub(db)),version:pkg.version});
 }finally{s.close()}
}
// Wait for a live view. A watch-only node may not supply an editable copy.
async function whileStarting(){
 const t0=Date.now(),out=process.stderr,live=out.isTTY;
 let said='';
 for(;;){
  const tables=await snapshot(socketPath());
  const f=await follow();
  if(f?.source.snapshot()){if(live&&said)out.write("\r\x1b[2K");return {...f,tables}}
  f?.close();
  const st=readStarting();
  if(!st&&Date.now()-t0>(said?2000:3000)){if(live&&said)out.write('\n');return null}
  if(st){
   const line=`${describeStarting(st)}. The dashboard opens when it is up; Ctrl-C leaves.`;
   if(live)out.write(`\r\x1b[2K${line}`);else if(st.phase!==said)out.write(line+'\n');
   said=st.phase;
  }
  await Bun.sleep(1000);
 }
}
function ready(db:Rdb){
 const d=device(db);
 if(!d?.approved)return 'unpaired';
 try{deviceKey(db,dir)}catch{return 'key'}
 return null;
}
function nodeOptions(db:Rdb,origin:string){
 const {publicKey,key}=deviceKey(db,dir);
 return {db,origin,publicKey,key,state:dir,work:process.env.KINETIC_WORK||join(tmpdir(),'kinetic-work'),
  gitBase:process.env.KINETIC_GIT_BASE||undefined,socket:socketPath()};
}
// kinetic status --check: no summary, an exit code (78: not set up) and why on stderr.
function check(problem:ReturnType<typeof ready>){if(problem)console.error(problem==='unpaired'?'Not set up yet: run kinetic.':'The pairing key is missing: kinetic reset --yes, then kinetic.');process.exitCode=problem?78:0}
function iso(t:number){return new Date(t).toISOString()}
// kinetic status --json: what the text says, for scripts. Fields are only ever added. Times are ISO 8601
// (UTC); a quota "until" of null means until kinetic resume. node.running false: no node answers on
// this computer; true without "online": it answered but sent no snapshot in time.
function statusJson(db:Rdb,origin:string,problem:ReturnType<typeof ready>,running:boolean,snap:Snapshot|null,now=new Date(),starting:Starting|null=running?null:readStarting()){
 const d=device(db),s=readSettings(db),w=want(db,0,now),u=usageTotals(db),l=limitState(db,now);
 // Capacity as the running node reports it: what it offers the hub (its ready) and the slots its runs
 // hold, which the run list overstates (a run replaced by a newer attempt holds none). From an older
 // node, which reports neither: its want and the agents' running counts. Without a node, what
 // one would offer now. Free: what the node would still accept, never more than it offers.
 const c=snap?.want??w,offered=snap?.offer?.agents??c.agents;
 const runningNow=snap?snap.offer?.held??(snap.agents?snap.agents.reduce((n,a)=>n+a.running,0):snap.running.length):0;
 const agents=readAgents(db).filter(a=>a.enabled);
 return {paired:!!d?.approved,login:d?.approved?d.login??null:null,hub:origin,key:problem!=='key',
  enabled:s.enabled,paused:s.paused,reason:w.reason?REASON[w.reason]:null,
  agents:{limit:s.agents,enabled:agents.map(a=>a.name),usable:w.usable,
   list:agents.map(a=>({name:a.name,label:HARNESSES[a.name].label,model:a.model??null,
    // effort: the level chosen (null: the CLI's default); efforts: the levels its CLI takes ([]: it has no effort option).
    effort:a.effort,efforts:[...HARNESSES[a.name].efforts??[]],max_tier:a.maxTier,max_effort:a.maxEffort,
    // at_once: its own limit of tasks at once (null: none, it shares the node's); limit: what it may run, within the node's.
    at_once:a.atOnce,limit:agentLimit(a,s.agents),
    quota:blocked(a,now)?{until:a.quotaUntil?iso(a.quotaUntil):null}:null}))},
  capacity:{limit:s.agents,offered,running:runningNow,free:Math.max(0,Math.min(offered,c.agents-runningNow)),wake:c.wake?iso(c.wake):null},
  contribution:snap?.contribution??contribution(db,now),
  projects:w.projects,network:network(dir),updates:updateMode(dir),
  hours:l.hours?formatHours(l.hours):null,inside_hours:l.inside,daily:{cap:l.daily,today:l.today,reached:!!l.daily&&l.today>=l.daily},usage:u,
  // starting (no node answers yet): what the node does before it does (packages to install); last_exit: why it stopped last (each only when known).
  node:!running?{running:false,...starting?{starting:{phase:starting.phase,since:iso(starting.since),...starting.packages!==undefined?{packages:starting.packages}:{}}}:{},...lastExit(dir)?{last_exit:lastExit(dir)}:{}}:!snap?{running:true}:{running:true,version:snap.update?.current??pkg.version,
   online:snap.connection.kind==='online',connection:snap.connection.text,tasks:snap.running.length,outbox:snap.outbox,
   update:snap.update??null,
   runs:snap.running.map(r=>({task:r.task,attempt:r.attempt,parent:r.parent??null,repo:r.repo,kind:r.kind,number:r.number,role:r.role,title:r.title,
    agent:r.agent,phase:r.phase,waiting:r.waiting,events:r.events,started:iso(r.started),continued:r.continued,usage:r.usage,
    checkpoints:r.checkpoints,handoff:r.handoff??null}))}};
}
async function status(db:Rdb,origin:string){
 const problem=ready(db);
 if(rest.includes('--json')){
  // The text below as one object, from the same sources; with --check, the same exit code.
  const f=await follow(),snap=f?.source.snapshot()??null;f?.close();
  console.log(JSON.stringify(statusJson(db,origin,problem,!!f,snap)));
  if(rest.includes('--check'))check(problem);
  return;
 }
 if(rest[0]==='--check'){check(problem);return}
 const d=device(db),s=readSettings(db),w=want(db),u=usageTotals(db);
 say(d?.approved?`Paired as ${d.login?'@'+d.login:'(unknown login)'} · hub ${origin}`:`Not paired · hub ${origin}`);
 if(problem==='key')say('The key of this pairing is missing: kinetic reset --yes, then kinetic.');
 say(`Kinetic: ${s.enabled?'enabled':'not enabled'} · up to ${ceiling(s.agents,readAgents(db).filter(a=>a.enabled))} at once${w.reason?` · not taking work: ${REASON[w.reason]}`:''}`);
 for(const a of readAgents(db).filter(a=>a.enabled))say(`  ${a.name.padEnd(9)} ${HARNESSES[a.name].label}${a.model?` · ${a.model}`:''}${a.effort?` · effort ${a.effort}`:''}${capText(a)}${a.atOnce!==null?` · up to ${agentLimit(a,s.agents)} at once`:''}${blocked(a,new Date())?` · ${quotaText(a.quotaUntil!)}`:''}`);
 say(describeScope(projectScope(db)));
 say(describeNetwork(network(dir)));
 say(`Updates: ${updateMode(dir)==='auto'?'automatic · it updates itself when idle (kinetic update off turns this off)':'off · kinetic update installs the latest; kinetic update auto turns them on'}`);
 for(const l of describeLimits(limitState(db)))say(l);
 say(`Usage today: ${describeUsage(u.today)}`);say(`Usage all time: ${describeUsage(u.total)}`);
 const f=await follow();
 if(!f){
  const st=readStarting();
  if(st){say(`Node: starting · ${describeStarting(st).replace(/^Kinetic is starting: /,'')}. kinetic opens the dashboard when it is up.`);return}
  say('Node: not running · kinetic up starts it');
  const last=lastExit(dir);if(last)say(`Last stop: ${last}`);
  return;
 }
 const snap=f.source.snapshot();f.close();
 if(!snap){say('Node: running');return}
 say(`Node: running · Kinetic ${snap.update?.current??pkg.version} · ${snap.connection.text} · ${snap.running.length} task${snap.running.length===1?'':'s'} running${snap.outbox?` · ${snap.outbox} to send`:''}`);
 const up=describeUpdate(snap.update);if(up)say(up);
 else if(snap.update&&!snap.update.updater&&snap.update.mode==='auto')say('Updates: no host updater is attached · kinetic up starts it');
 for(const r of snap.running)say(`  ${r.repo}${r.number?`#${r.number}`:''} ${r.role} · ${r.agent} · ${r.waiting?'waiting for approval':r.phase} · ${r.events} events · ${describeUsage(r.usage)}${r.continued?' · continued':''}`);
}
function stamp(){const d=new Date(),p=(n:number)=>String(n).padStart(2,"0");return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`}
// kinetic run: the node with its activity on stdout. Not set up: it says so and waits to be
// stopped, so a container restart policy does not spin.
// Why it stops is said in its log and kept in ~/.kinetic/exits.log, which outlives the container.
async function headless(db:Rdb,origin:string){
 const log=(s:string)=>console.log(`${stamp()} ${s}`);
 let why='it returned';
 const stop=new AbortController(),signals=['SIGINT','SIGTERM','SIGHUP'] as const;
 const quits=signals.map(sig=>{const f=()=>{why=`${sig} received`;stop.abort()};process.on(sig,f);return [sig,f] as const});
 const stopped=new Promise<void>(r=>stop.signal.addEventListener('abort',()=>r(),{once:true}));
 // However it ends (an error the code below does not catch included), the reason is kept.
 const exiting=(code:number)=>{const line=`Exited with code ${code}: ${why}`;console.log(`${stamp()} ${line}`);recordExit(dir,`Kinetic ${pkg.version} · ${line}`)};
 process.once('exit',exiting);
 try{
  const problem=ready(db);
  if(problem){
   why=problem==='unpaired'?'not set up':'the pairing key is missing';log(problem==='unpaired'?'Not set up yet · run kinetic in a terminal':'The pairing key is missing · kinetic reset --yes, then kinetic');
   // kinetic first-run, beside this process, sets the node up through its socket: this process holds the database.
   const door=serve(socketPath(),{changed:()=>{},state:()=>({phase:'not set up'}),snapshot:()=>db.snapshot(),apply:ops=>db.applyOps(ops)});
   try{await stopped}finally{door.stop()}
   return;
  }
  let lock:Disposable;
  try{lock=acquireInstance(join(dir,'instance.lock'))}
  catch(e){why=(e as Error)?.message==='running'?'another node holds ~/.kinetic/instance.lock (one runs already on this state directory)':`the instance lock failed: ${(e as Error)?.message??e}`;throw e}
  using _lock=lock;
  const last=lastExit(dir);
  log(`Kinetic ${pkg.version} · ${login(db)?'@'+login(db):'paired'} · hub ${origin}`);
  if(last)log(`The last stop: ${last}`);
  markStarting({phase:'starting the node'});
  const off=listen(a=>log(`${a.kind.padEnd(10)} ${a.text}`));
  // A new container starts from the image: the packages agents added come back before work does.
  let progress:ReturnType<typeof serve>|undefined;
  try{
   await restorePackages(dir,{log,installing:p=>{
    progress=serve(statusPath(),{state:()=>null,changed:()=>{},snapshot:()=>db.snapshot()});
    markStarting({phase:`installing ${p.length} package${p.length===1?'':'s'} agents added before`,packages:p.length});
   }});
  }finally{progress?.stop()}
  markStarting({phase:'connecting'});
  const n=startNode({...nodeOptions(db,origin),log});
  // The control socket answers from here: kinetic status and the dashboard see the node itself.
  clearStarting();
  await stopped;
  log(`Stopping (${why}) · handing running tasks back`);
  await n.stop();off();
  log('Stopped');
 }catch(e){
  if(why==='it returned')why=`it failed: ${String((e as Error)?.message??e).slice(0,300)}`;
  throw e;
 }finally{clearStarting();for(const [sig,f] of quits)process.off(sig,f)}
}
// kinetic start: setup when something is left, then the node and its dashboard in this terminal.
async function start(db:Rdb,origin:string){
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('terminal');
 const o=await setup(db,origin,false);if(o==='stopped'||o==='incomplete'){process.exitCode=1;return}
 const problem=ready(db);if(problem)throw Error(problem);
 using _lock=acquireInstance(join(dir,'instance.lock'));
 await restorePackages(dir,{log:s=>console.log(s)});
 const n=startNode(nodeOptions(db,origin));
 const control=dbControl(db,note=>{record(db,'settings',note);n.refresh();return true},{update:async()=>{const r=n.updates.request('asked by the owner');return {text:r.text,tone:r.ok?'ok':'bad'}}});
 try{await dashboard({snapshot:n.snapshot,subscribe:n.subscribe},{node,term:tty(),control,ops:agentOps(origin),version:pkg.version})}
 finally{console.log('Stopping · handing running tasks back…');await n.stop()}
}

// A declaration, not a const: kinetic status runs before this line is reached.
// The agents' own limits of tasks at once, after the node's: " · claude 6, codex 1".
function ownLimits(db:Rdb){const s=readSettings(db).agents,l=readAgents(db).filter(a=>a.atOnce!==null);return l.length?` · ${l.map(a=>`${a.name} ${agentLimit(a,s)}`).join(', ')}`:''}
function capText(a:{maxTier:string|null,maxEffort:string|null}){return a.maxTier||a.maxEffort?` · capped at ${[a.maxTier,a.maxEffort&&`effort ${a.maxEffort}`].filter(Boolean).join(', ')}`:''}
function quotaText(until:number){return until?`out of quota until ${new Date(until).toLocaleString()}`:'out of quota until kinetic resume'}
// kinetic agents: which agent CLIs run tasks, their sign-in, model, quota and usage.
async function agents(db:Rdb){
 const [what,...args]=rest;
 if(!what){
  const s=readSettings(db),now=new Date();
  say(`Up to ${s.agents} task${s.agents===1?'':'s'} at once, across the enabled agents${ownLimits(db)}.`);
  for(const a of readAgents(db)){
   const h=HARNESSES[a.name],st=await agentStatus(a.name),v=st==='missing'?null:await version(a.name,dir),u=usageTotals(db,now,a.name);
   say(`${a.enabled?'●':'○'} ${a.name.padEnd(9)} ${h.label}${v?` ${v}`:''} · ${a.enabled?'enabled':'off'} · ${st==='ready'?'signed in':st==='missing'?'not installed':st==='signed-out'?'not signed in':'sign-in unknown'}`
    +`${a.atOnce!==null?` · up to ${agentLimit(a,s.agents)} at once`:''} · model ${a.model??'default'}${!h.efforts?.length?'':` · effort ${a.effort??'default'}`}${capText(a)}${a.enabled&&blocked(a,now)?` · ${quotaText(a.quotaUntil!)}`:''} · today ${describeUsage(u.today)} · all time ${describeUsage(u.total)}`);
  }
  say('kinetic agents enable NAME... · disable NAME... · login NAME · model NAME MODEL|default · effort NAME LEVEL|default · cap NAME TIER|any [EFFORT|any] · update');
  say('default: the CLI\'s own choice, which may be a smaller model than your own computer uses (its settings do not reach the node).');
  return;
 }
 if(what==='model'){
  const [name,model]=args as [string,string];
  if(!isAgentName(name))throw Error(`Unknown agent ${name}: choose from ${AGENT_NAMES.join(', ')}`);
  try{setAgent(db,name,{model:model==='default'?null:model})}catch(e){console.error((e as Error).message);process.exitCode=2;return}
  say(`${HARNESSES[name].label} uses ${model==='default'?'its default model':model}.`);await changedRuns();return;
 }
 if(what==='effort'){
  const [name,level]=args as [string,string];
  if(!isAgentName(name))throw Error(`Unknown agent ${name}: choose from ${AGENT_NAMES.join(', ')}`);
  // Checked before anything is written: a level its CLI would not take, or one above its cap, is refused, not stored.
  try{if(level!=='default')checkEffort(name,level);setAgent(db,name,{effort:level==='default'?null:level as Effort})}catch(e){console.error((e as Error).message);process.exitCode=2;return}
  say(`${HARNESSES[name].label} runs at ${level==='default'?'its default effort':`${level} effort`}.`);await changedRuns();return;
 }
 // The contributor's ceilings (#84): the highest model tier and effort the agent runs, for every task.
 if(what==='cap'){
  const [name,tier,effort]=args as [string,string,string|undefined];
  if(!isAgentName(name)){console.error(`Unknown agent ${name}: choose from ${AGENT_NAMES.join(', ')}`);process.exitCode=2;return}
  if(tier!=='any'&&!isTier(tier)){console.error(`A tier is one of ${TIERS.join(', ')}, or any`);process.exitCode=2;return}
  if(effort!==undefined&&effort!=='any'&&!isEffort(effort)){console.error(`An effort is one of ${EFFORTS.join(', ')}, or any`);process.exitCode=2;return}
  let a;
  try{a=setAgent(db,name,{maxTier:tier==='any'?null:tier,...effort!==undefined?{maxEffort:effort==='any'?null:effort}:{}})}catch(e){console.error((e as Error).message);process.exitCode=2;return}
  say(`${HARNESSES[name].label} runs ${a.maxTier?`models up to ${a.maxTier}`:'any model tier'} and ${a.maxEffort?`effort up to ${a.maxEffort}`:'any effort'}. A task whose role needs more goes to another node.`);
  await changedRuns();return;
 }
 let names:AgentName[];
 try{names=parseAgentNames(what==='update'&&!args.length?readAgents(db).filter(a=>a.enabled).map(a=>a.name):args)}catch(e){console.error((e as Error).message);process.exitCode=2;return}
 if(what==='disable'){for(const n of names)setAgent(db,n,{enabled:false,off:true});say(`Off: ${names.map(n=>HARNESSES[n].label).join(', ')}. Their running tasks go back to the hub with their work.`);await changed();return}
 if(what==='update'){
  for(const n of names.filter(n=>HARNESSES[n].package)){say(`Updating ${HARNESSES[n].label}…`);say(await agentInstall(n)?`  ✓ ${HARNESSES[n].label} ${await version(n,dir)??''}`:'  failed')}
  return;
 }
 const tty=!!process.stdin.isTTY;
 for(const n of names){
  const h=HARNESSES[n];
  if(await agentStatus(n)==='missing'){
   if(!h.package){console.error(`${h.label} is missing from this image. Update Kinetic.`);process.exitCode=1;continue}
   say(`Installing ${h.label} (${h.package}) into ~/.kinetic/tools…`);
   if(!await agentInstall(n)){console.error(`Could not install ${h.label}.`);process.exitCode=1;continue}
  }
  if(what==='login'||await agentStatus(n)!=='ready'){
   if(!tty){console.error(`${h.label} is not signed in: run kinetic agents login ${n} in a terminal.`);if(what==='login'){process.exitCode=1;continue}}
   else{
    for(const l of h.login.help)say(l);
    const reader=lineReader(process.stdin,process.stdout);
    try{await agentLogin(n,reader.ask)}finally{reader.close()}
    const st=await agentStatus(n);
    if(st!=='ready')say(`${h.label} is not signed in yet: kinetic agents login ${n}.`);
    // A sign-in that worked turns the agent on, unless it was turned off on purpose.
    else if(what==='login'){
     const was=readAgents(db).find(a=>a.name===n)!.enabled,on=signedIn(db,n);
     if(on&&!readSettings(db).enabled)writeSettings(db,{enabled:true});
     say(`✓ ${h.label} is signed in${on?was?'.':' and on: it takes tasks now.':`, but stays off as you turned it off: kinetic agents enable ${n}.`}`);
    }else say(`✓ ${h.label} is signed in.`);
   }
  }
  if(what==='enable'){
   if(await agentStatus(n)!=='ready'){say(`${h.label} stays off until it is signed in: kinetic agents login ${n}, then kinetic agents enable ${n}.`);continue}
   setAgent(db,n,{enabled:true});say(`On: ${h.label}.`);
  }
 }
 if(what==='enable'&&!readSettings(db).enabled&&readAgents(db).some(a=>a.enabled))say('Kinetic itself is not enabled yet: kinetic resume.');
 await changed();
}
