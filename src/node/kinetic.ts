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
import {describeLimits,limitState,parseDaily,parseHours,setDaily,setHours} from './limits';
import {readSettings,writeSettings,want,parseAgents,pause,resume,usageTotals,describeUsage,REASON,MAX_AGENTS} from './settings';
import {applyScopeInput} from './scope-prompt';
// Imported, not read at run time, so the version travels with the code.
import pkg from '../../package.json';

// The kinetic command inside the node's container. The host wrapper (packaging/node/kinetic)
// passes its commands through: `docker exec` into the running node, or a one-off container.
const COMMANDS:[string,string][]=[
 ['run','Run the node without a dashboard (what the background container runs)'],
 ['start','Set up if needed, then run the node with the dashboard in this terminal'],
 ['first-run','The guided setup; --all asks every step again'],
 ['dashboard','Watch the running node'],
 ['status','Show pairing, choices, limits, usage and the running node'],
 ['pause','Take no new work; running tasks are handed back with their journal and changes'],
 ['resume','Take work again (also after a Claude usage limit)'],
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
 :cmd==='status'?rest.length<=1&&(!rest.length||rest[0]==='--check')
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
const claudeBin=process.env.KINETIC_CLAUDE||'claude';
async function claudeStatus():Promise<'ready'|'signed-out'|'missing'|'unknown'>{
 if(!Bun.which(claudeBin))return 'missing';
 try{
  const p=Bun.spawn([claudeBin,'auth','status','--json'],{stdin:'ignore',stdout:'pipe',stderr:'ignore'});
  const text=await new Response(p.stdout).text();await p.exited;
  return JSON.parse(text).loggedIn===true?'ready':'signed-out';
 }catch{return 'unknown'}
}
async function claudeLogin(){return await Bun.spawn([claudeBin,'auth','login'],{stdio:['inherit','inherit','inherit']}).exited===0}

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
  resume(db);say('Resumed · taking work again.');await changed();
 }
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
  return await guide(db,{say,ask:reader.ask,claude:claudeStatus,login:claudeLogin,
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
 return {db,origin,publicKey,key,claude:claudeBin,work:process.env.KINETIC_WORK||join(tmpdir(),'kinetic-work'),
  gitBase:process.env.KINETIC_GIT_BASE||undefined,socket:socketPath()};
}
async function status(db:Database,origin:string){
 const d=device(db),s=readSettings(db),w=want(db),u=usageTotals(db);
 const problem=ready(db);
 if(rest[0]==='--check'){if(problem)console.error(problem==='unpaired'?'Not set up yet: run kinetic.':'The pairing key is missing: kinetic reset --yes, then kinetic.');process.exitCode=problem?78:0;return}
 say(d?.approved?`Paired as ${d.login?'@'+d.login:'(unknown login)'} · hub ${origin}`:`Not paired · hub ${origin}`);
 if(problem==='key')say('The key of this pairing is missing: kinetic reset --yes, then kinetic.');
 say(`Agent: ${s.enabled?'enabled':'not enabled'} · up to ${s.agents} at once${w.reason?` · not taking work: ${REASON[w.reason]}`:''}`);
 if(w.reason==='quota'&&s.quotaUntil)say(`  Claude usage limit · taking work again at ${new Date(s.quotaUntil).toLocaleString()}`);
 say(describeScope(projectScope(db)));
 for(const l of describeLimits(limitState(db)))say(l);
 say(`Usage today: ${describeUsage(u.today)}`);say(`Usage all time: ${describeUsage(u.total)}`);
 const f=await follow();
 if(!f){say('Node: not running · kinetic up starts it');return}
 const snap=f.source.snapshot();f.close();
 if(!snap){say('Node: running');return}
 say(`Node: running · ${snap.connection.text} · ${snap.running.length} task${snap.running.length===1?'':'s'} running${snap.outbox?` · ${snap.outbox} to send`:''}`);
 for(const r of snap.running)say(`  ${r.repo}#${r.number} ${r.role} · ${r.waiting?'waiting for approval':r.phase} · ${r.events} events · ${describeUsage(r.usage)}${r.continued?' · continued':''}`);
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
 if(remaining(db).length||await claudeStatus()!=='ready'){const o=await setup(db,origin,false);if(o==='stopped'||o==='incomplete'){process.exitCode=1;return}}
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
