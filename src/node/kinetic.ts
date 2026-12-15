import {Database} from 'bun:sqlite';
import {homedir,hostname,tmpdir} from 'node:os';
import {join} from 'node:path';
import {chmodSync,lstatSync,mkdirSync} from 'node:fs';
import {acquireInstance} from './instance';
import {deviceKey,hub,HubMismatch,login,pair,poster,reset,device} from './pair';
import {guide,lineReader,remaining,explain} from './first-run';
import {dashboard,type Source} from './dashboard';
import {startNode,type Snapshot} from './node';
import {notify,socketPath,watch} from './control';
import {listen} from './activity';
import {changeScope,describeScope,projectScope} from './project-scope';
import {describeLimits,formatHours,limitState,parseDaily,parseHours,setDaily,setHours} from './limits';
import {readSettings,writeSettings,want,parseAgents,pause,resume,usageTotals,describeUsage,REASON,MAX_AGENTS} from './settings';
import {applyScopeInput} from './scope-prompt';
import {blocked,parseAgentNames,readAgents,setAgent} from './agents';
import {AGENT_NAMES,HARNESSES,agentBin,agentEnv,agentHome,authStatus,install,isAgentName,version,type AgentName} from './harness';
import {geminiApiKey} from './harness/gemini';
// Imported, not read at run time, so the version travels with the code.
import pkg from '../../package.json';

// The kinetic command inside the node's container. The host wrapper (packaging/node/kinetic)
// passes its commands through: `docker exec` into the running node, or a one-off container.
const COMMANDS:[string,string][]=[
 ['run','Run the node without a dashboard (what the background container runs)'],
 ['start','Set up if needed, then run the node with the dashboard in this terminal'],
 ['first-run','The guided setup; --all asks every step again'],
 ['dashboard','Watch the running node'],
 ['status','Show pairing, choices, limits, usage and the running node; --json as one JSON object'],
 ['pause','Take no new work; running tasks are handed back with their journal and changes'],
 ['resume','Take work again (also after an agent\'s usage limit)'],
 ['agents','Show the agents: agents enable|disable NAME... | login NAME | model NAME MODEL|default | update'],
 ['projects','Show or choose projects: projects all | add OWNER/NAME... | remove OWNER/NAME...'],
 ['limits',`Show or set limits: limits agents 1-${MAX_AGENTS} | hours HH:MM-HH:MM|off | daily N|off`],
 ['refresh','Tell the running node to read its settings again'],
 ['reset','Forget this computer\'s key and pairing; keeps history and choices (requires --yes)'],
 ['version','Print the version'],
 ['help','Show this help'],
];
const usage=()=>['Usage: kinetic [command]','',...COMMANDS.map(([c,d])=>`  ${c.padEnd(10)} ${d}`)].join('\n');
const [first='start',...rest]=Bun.argv.slice(2);
const cmd=({'--help':'help','-h':'help','--version':'version'} as Record<string,string>)[first]??first;
const argsOk=cmd==='projects'?rest.length===0||(rest[0]==='all'&&rest.length===1)||(['add','remove'].includes(rest[0]!)&&rest.length>1)
 :cmd==='limits'?rest.length===0||(rest.length===2&&['hours','daily','agents'].includes(rest[0]!))
 :cmd==='reset'?rest.length<=1&&(!rest.length||rest[0]==='--yes')
 :cmd==='first-run'?rest.length<=1&&(!rest.length||rest[0]==='--all')
 :cmd==='status'?rest.every(a=>a==='--check'||a==='--json')&&new Set(rest).size===rest.length
 :cmd==='agents'?rest.length===0||(['enable','disable'].includes(rest[0]!)&&rest.length>1)||(rest[0]==='login'&&rest.length===2)
  ||(rest[0]==='model'&&rest.length===3)||(rest[0]==='update'&&rest.length<=2)
 :rest.length===0;
if(!COMMANDS.some(([c])=>c===cmd)||!argsOk){console.error(usage());process.exit(2)}
if(cmd==='help'){console.log(usage());process.exit(0)}
if(cmd==='version'){console.log(pkg.version);process.exit(0)}
if(cmd==='reset'&&rest[0]!=='--yes'){console.error('kinetic reset forgets this computer\'s key and pairing. History and choices are kept.\nRun kinetic reset --yes to continue.');process.exit(2)}
// Checked before anything is written, so a typo changes nothing.
let limitChange:((db:Database)=>void)|undefined;
if(cmd==='limits'&&rest.length){
 const [what,value]=rest as [string,string];
 try{
  if(what==='hours'){const h=value==='off'?null:parseHours(value);limitChange=db=>setHours(db,h)}
  else if(what==='daily'){const d=value==='off'?0:parseDaily(value);limitChange=db=>setDaily(db,d)}
  else{const n=parseAgents(value);limitChange=db=>writeSettings(db,{agents:n})}
 }catch(e){console.error((e as Error).message);process.exit(2)}
}

const dir=join(homedir(),'.kinetic');
const node=process.env.KINETIC_HOST||hostname();
const say=(s:string)=>console.log(s);
// Tells a running node about a change; says whether it took it.
async function changed(){if(await notify(socketPath()))say('The running node took the change.')}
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
 using db=new Database(join(dir,'node.db'),{create:true});
 db.run('PRAGMA journal_mode=WAL');db.run('PRAGMA busy_timeout=2000');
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
  say(`Agents at once: ${readSettings(db).agents}`);for(const l of describeLimits(limitState(db)))say(l);
  if(limitChange)await changed();
 }
 else if(cmd==='projects'){
  say(describeScope(rest.length?changeScope(db,rest[0] as 'all'|'add'|'remove',rest.slice(1)):projectScope(db)));
  if(rest.length)await changed();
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
 else if(cmd==='dashboard'){
  const s=await follow();
  if(!s){console.error('Kinetic is not running. kinetic up starts it in the background.');process.exitCode=1}
  else try{await dashboard(s.source,{node,watch:'Read-only · the background node · kinetic pause, limits and projects change it'})}finally{s.close()}
 }
 else if(cmd==='run')await headless(db,origin);
 else await start(db,origin);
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

async function setup(db:Database,origin:string,all:boolean){
 if(!process.stdin.isTTY){console.error(explain(remaining(db)));return 'incomplete' as const}
 const reader=lineReader(process.stdin,process.stdout);
 try{
  return await guide(db,{say,ask:reader.ask,status:agentStatus,install:agentInstall,login:n=>agentLogin(n,reader.ask),
   pair:say=>pair(db,dir,{post:poster(origin),say,wait:()=>Bun.sleep(3000),origin})},{all});
 }finally{reader.close()}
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
function ready(db:Database){
 const d=device(db);
 if(!d?.approved)return 'unpaired';
 try{deviceKey(db,dir)}catch{return 'key'}
 return null;
}
function nodeOptions(db:Database,origin:string){
 const {publicKey,key}=deviceKey(db,dir);
 return {db,origin,publicKey,key,state:dir,work:process.env.KINETIC_WORK||join(tmpdir(),'kinetic-work'),
  gitBase:process.env.KINETIC_GIT_BASE||undefined,socket:socketPath()};
}
async function status(db:Database,origin:string){
 const d=device(db),s=readSettings(db),w=want(db),u=usageTotals(db);
 const problem=ready(db),check=rest.includes('--check');
 // --check sets the exit code (78: not set up); with --json the object is printed as well.
 if(check)process.exitCode=problem?78:0;
 if(rest.includes('--json')){console.log(JSON.stringify(await statusJson(db,origin,problem)));return}
 if(check){if(problem)console.error(problem==='unpaired'?'Not set up yet: run kinetic.':'The pairing key is missing: kinetic reset --yes, then kinetic.');return}
 say(d?.approved?`Paired as ${d.login?'@'+d.login:'(unknown login)'} · hub ${origin}`:`Not paired · hub ${origin}`);
 if(problem==='key')say('The key of this pairing is missing: kinetic reset --yes, then kinetic.');
 say(`Kinetic: ${s.enabled?'enabled':'not enabled'} · up to ${s.agents} at once${w.reason?` · not taking work: ${REASON[w.reason]}`:''}`);
 for(const a of readAgents(db).filter(a=>a.enabled))say(`  ${a.name.padEnd(9)} ${HARNESSES[a.name].label}${a.model?` · ${a.model}`:''}${blocked(a,new Date())?` · ${quotaText(a.quotaUntil!)}`:''}`);
 say(describeScope(projectScope(db)));
 for(const l of describeLimits(limitState(db)))say(l);
 say(`Usage today: ${describeUsage(u.today)}`);say(`Usage all time: ${describeUsage(u.total)}`);
 const f=await follow();
 if(!f){say('Node: not running · kinetic up starts it');return}
 const snap=f.source.snapshot();f.close();
 if(!snap){say('Node: running');return}
 say(`Node: running · ${snap.connection.text} · ${snap.running.length} task${snap.running.length===1?'':'s'} running${snap.outbox?` · ${snap.outbox} to send`:''}`);
 for(const r of snap.running)say(`  ${r.repo}#${r.number} ${r.role} · ${r.agent} · ${r.waiting?'waiting for approval':r.phase} · ${r.events} events · ${describeUsage(r.usage)}${r.continued?' · continued':''}`);
}
// kinetic status --json: the same facts as the text form, for scripts and monitoring.
async function statusJson(db:Database,origin:string,problem:'unpaired'|'key'|null){
 const d=device(db),s=readSettings(db),w=want(db),u=usageTotals(db),l=limitState(db),scope=projectScope(db),now=new Date();
 const on=readAgents(db).filter(a=>a.enabled);
 const f=await follow(),snap=f?f.source.snapshot():null;f?.close();
 return {
  paired:!!d?.approved,login:d?.approved?d.login??null:null,hub:origin,problem,
  enabled:s.enabled,paused:s.paused,reason:w.reason?REASON[w.reason]:null,
  agents:{limit:s.agents,enabled:on.map(a=>a.name),
   models:Object.fromEntries(on.filter(a=>a.model).map(a=>[a.name,a.model])),
   quota:on.filter(a=>blocked(a,now)).map(a=>({name:a.name,until:a.quotaUntil||null}))},
  projects:scope.mode==='all'?'all':scope.repos,
  hours:l.hours?{range:formatHours(l.hours),inside:l.inside}:null,
  daily:{cap:l.daily,today:l.today},
  usage:u,
  node:{running:!!f,online:snap?snap.connection.kind==='online':null,connection:snap?.connection.text??null,
   tasks:snap?snap.running.length:null,outbox:snap?.outbox??null,
   runningTasks:(snap?.running??[]).map(r=>({repo:r.repo,number:r.number,role:r.role,agent:r.agent,phase:r.waiting?'waiting for approval':r.phase,
    events:r.events,usage:r.usage,continued:r.continued}))},
 };
}
function stamp(){const d=new Date(),p=(n:number)=>String(n).padStart(2,"0");return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`}
// kinetic run: the node with its activity on stdout. Not set up: it says so and waits to be
// stopped, so a container restart policy does not spin.
async function headless(db:Database,origin:string){
 const log=(s:string)=>console.log(`${stamp()} ${s}`);
 const stop=new AbortController(),signals=['SIGINT','SIGTERM','SIGHUP'] as const,quit=()=>stop.abort();
 for(const s of signals)process.on(s,quit);
 const stopped=new Promise<void>(r=>stop.signal.addEventListener('abort',()=>r(),{once:true}));
 try{
  const problem=ready(db);
  if(problem){log(problem==='unpaired'?'Not set up yet · run kinetic in a terminal':'The pairing key is missing · kinetic reset --yes, then kinetic');await stopped;return}
  using _lock=acquireInstance(join(dir,'instance.lock'));
  log(`Kinetic ${pkg.version} · ${login(db)?'@'+login(db):'paired'} · hub ${origin}`);
  const off=listen(a=>log(`${a.kind.padEnd(10)} ${a.text}`));
  const n=startNode({...nodeOptions(db,origin),log});
  await stopped;
  log('Stopping · handing running tasks back');
  await n.stop();off();
  log('Stopped');
 }finally{for(const s of signals)process.off(s,quit)}
}
// kinetic start: setup when something is left, then the node and its dashboard in this terminal.
async function start(db:Database,origin:string){
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('terminal');
 const signedOut=async()=>{for(const a of readAgents(db))if(a.enabled&&await agentStatus(a.name)!=='ready')return true;return false};
 if(remaining(db).length||await signedOut()){const o=await setup(db,origin,false);if(o==='stopped'||o==='incomplete'){process.exitCode=1;return}}
 const problem=ready(db);if(problem)throw Error(problem);
 using _lock=acquireInstance(join(dir,'instance.lock'));
 const n=startNode(nodeOptions(db,origin));
 const actions={
  agents:(d:number)=>{const s=readSettings(db),agents=Math.max(1,Math.min(MAX_AGENTS,s.agents+d));writeSettings(db,{agents});n.refresh();return `Up to ${agents} at once`},
  pause:()=>{const p=!readSettings(db).paused;if(p)pause(db);else{writeSettings(db,{enabled:true});resume(db)}n.refresh();return p?'Paused · running tasks go back with their work':'Resumed'},
  projects:(line:string)=>{const m=applyScopeInput(db,line);n.refresh();return m},
 };
 try{await dashboard({snapshot:n.snapshot,subscribe:n.subscribe},{node,actions})}
 finally{console.log('Stopping · handing running tasks back…');await n.stop()}
}

const quotaText=(until:number)=>until?`out of quota until ${new Date(until).toLocaleString()}`:'out of quota until kinetic resume';
// kinetic agents: which agent CLIs run tasks, their sign-in, model, quota and usage.
async function agents(db:Database){
 const [what,...args]=rest;
 if(!what){
  const s=readSettings(db),now=new Date();
  say(`Up to ${s.agents} task${s.agents===1?'':'s'} at once, across the enabled agents.`);
  for(const a of readAgents(db)){
   const h=HARNESSES[a.name],st=await agentStatus(a.name),v=st==='missing'?null:await version(a.name,dir),u=usageTotals(db,now,a.name);
   say(`${a.enabled?'●':'○'} ${a.name.padEnd(9)} ${h.label}${v?` ${v}`:''} · ${a.enabled?'enabled':'off'} · ${st==='ready'?'signed in':st==='missing'?'not installed':st==='signed-out'?'not signed in':'sign-in unknown'}`
    +`${a.model?` · model ${a.model}`:''}${a.enabled&&blocked(a,now)?` · ${quotaText(a.quotaUntil!)}`:''} · today ${describeUsage(u.today)} · all time ${describeUsage(u.total)}`);
  }
  say('kinetic agents enable NAME... · disable NAME... · login NAME · model NAME MODEL|default · update');
  return;
 }
 if(what==='model'){
  const [name,model]=args as [string,string];
  if(!isAgentName(name))throw Error(`Unknown agent ${name}: choose from ${AGENT_NAMES.join(', ')}`);
  setAgent(db,name,{model:model==='default'?null:model});
  say(`${HARNESSES[name].label} uses ${model==='default'?'its default model':model}.`);await changed();return;
 }
 let names:AgentName[];
 try{names=parseAgentNames(what==='update'&&!args.length?readAgents(db).filter(a=>a.enabled).map(a=>a.name):args)}catch(e){console.error((e as Error).message);process.exitCode=2;return}
 if(what==='disable'){for(const n of names)setAgent(db,n,{enabled:false});say(`Off: ${names.map(n=>HARNESSES[n].label).join(', ')}. Their running tasks go back to the hub with their work.`);await changed();return}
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
    say(st==='ready'?`✓ ${h.label} is signed in.`:`${h.label} is not signed in yet: kinetic agents login ${n}.`);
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
