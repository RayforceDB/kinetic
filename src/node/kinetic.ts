import {connect} from "./node-loop";
import {runtime} from "./live-run";
import {dashboard} from './dashboard';
import {Database} from 'bun:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {mkdirSync,lstatSync} from 'node:fs';
import {hub,HubMismatch,setup,reset,RESET} from './setup-node';
import {status,login} from './providers';
import {acquireInstance} from './instance';
import {controls} from './live';
import {explain,guide,lineReader,login as account,paired,contributing,remaining} from './first-run';
import {host,service} from './service';
import {listen,recent} from './activity';
import {changeScope,describeScope,projectScope} from './project-scope';
import {describeLimits,limitState,parseDaily,parseHours,setDaily,setHours} from './limits';
import {failAbandoned} from '../shared/role-slots';
import {NodeError,poster} from './node-error';
// Imported, not read at run time, so `bun build --compile` embeds it.
import pkg from '../../package.json';
const COMMANDS:[string,string][]=[
 ['start','Set up this computer if needed, then open the dashboard (default)'],
 ['setup','Walk through the guided setup again'],
 ['dashboard','Open the dashboard, skipping the guided setup'],
 ['run','Run the node without the dashboard (what the background service runs)'],
 ['service','Background service: service install | uninstall | status | start | stop'],
 ['logs','Follow the background service\'s log'],
 ['status','Show pairing state and local task limits'],
 ['pause','Stop taking work; running reviews are handed off with their checkpoints'],
 ['resume','Restore the limit of every authorized agent to its capacity'],
 ['projects','Show or choose projects: projects all | add OWNER/NAME... | remove OWNER/NAME...'],
 ['limits','Show or set limits: limits hours HH:MM-HH:MM|off | daily N|off (local time)'],
 ['reset','Remove this computer\'s key and pairing; keeps task history (requires --yes)'],
 ['version','Print the version (also --version)'],
 ['help','Show this help (also --help, -h)'],
];
const usage=()=>['Usage: kinetic [command]','',...COMMANDS.map(([c,d])=>`  ${c.padEnd(10)} ${d}`)].join('\n');
const [first='start',...rest]=Bun.argv.slice(2);
const cmd=({'--help':'help','-h':'help','--version':'version'} as Record<string,string>)[first]??first;
const projectArgs=cmd==='projects'&&(rest.length===0||(rest[0]==='all'&&rest.length===1)||(['add','remove'].includes(rest[0]!)&&rest.length>1));
const limitArgs=cmd==='limits'&&(rest.length===0||(rest.length===2&&['hours','daily'].includes(rest[0]!)));
const SERVICE=['install','uninstall','status','start','stop'] as const;
const serviceArgs=cmd==='service'&&rest.length===1&&(SERVICE as readonly string[]).includes(rest[0]!);
if(!COMMANDS.some(([c])=>c===cmd)||(cmd==='projects'?!projectArgs:cmd==='limits'?!limitArgs:cmd==='service'?!serviceArgs:rest.length>(cmd==='reset'?1:0)||(rest.length&&rest[0]!=='--yes'))){console.error(usage());process.exit(2)}
// The value is checked before any file is touched, so a typo changes nothing.
let limitChange:((db:Database)=>void)|undefined;
if(cmd==='limits'&&rest.length){
 const [what,value]=rest as [string,string];
 try{
  if(what==='hours'){const hours=value==='off'?null:parseHours(value);limitChange=db=>setHours(db,hours)}
  else{const daily=value==='off'?0:parseDaily(value);limitChange=db=>setDaily(db,daily)}
 }catch(e){console.error((e as Error).message);process.exit(2)}
}

if(cmd==='help'){console.log(usage());process.exit(0)}
if(cmd==='version'){console.log(pkg.version);process.exit(0)}
if(cmd==='reset'&&rest[0]!=='--yes'){
 console.error('kinetic reset removes this computer\'s key from the system keychain and forgets its pairing.\nTask history and local limits are kept. Run kinetic afterwards to pair again.\nRun kinetic reset --yes to continue.');
 process.exit(2);
}
try{
 process.umask(0o077);
 const dir=join(homedir(),'.kinetic');mkdirSync(dir,{recursive:true,mode:0o700});
 const s=lstatSync(dir);if(!s.isDirectory()||s.uid!==process.getuid!()||(s.mode&0o077))throw Error('directory');
 using db=new Database(join(dir,'node.db'),{create:true});
 // Reset must work whichever hub is requested; it forgets the pairing anyway.
 const origin=cmd==='reset'?'':hub(db);
 const ui:import("./setup-node").UI={status,login,vault:Bun.secrets,say:console.log,wait:()=>Bun.sleep(3000),open:url=>{const bin=Bun.which(process.platform==="darwin"?"open":"xdg-open");if(bin)Bun.spawn([bin,url],{stdin:"ignore",stdout:"ignore",stderr:"ignore"}).unref()},post:poster(origin),origin};
 if(cmd==='status'||cmd==='pause'||cmd==='resume'){await setup(db,cmd,ui);if(cmd==='status')console.log([describeScope(projectScope(db)),...describeLimits(limitState(db)),...service(host()).status()].join('\n'))}
 else if(cmd==='limits'){limitChange?.(db);console.log(describeLimits(limitState(db)).join('\n'))}
 else if(cmd==='projects')console.log(describeScope(rest.length?changeScope(db,rest[0] as 'all'|'add'|'remove',rest.slice(1)):projectScope(db)));
 else if(cmd==='reset'){
  // A running node may be signing with the key; refuse rather than pull it away.
  using _instance=acquireInstance(join(dir,'instance.lock'));
  const done=await reset(db,Bun.secrets);
  console.log(done==='none'?'Nothing to reset · this computer is not paired':'Reset · run kinetic to pair again');
  if(done==='kept')console.error('Could not remove the key from the system keychain. Remove the com.rayforcedb.kinetic entry by hand.');
 }else if(cmd==='service'){
  if(rest[0]==='install'&&!paired(db))throw Error('unpaired');
  const svc=service(host());
  try{for(const line of svc[rest[0] as typeof SERVICE[number]]())console.log(line)}catch(e){console.error((e as Error).message);process.exitCode=1}
 }else if(cmd==='logs'){
  const svc=service(host()),follow=svc.logs();
  if(!svc.installed()){console.error('The background service is not installed, so there is no log yet. Install it with kinetic service install.');process.exitCode=1}
  else if(!Bun.which(follow[0]!)){console.error(`Cannot follow the log: ${follow[0]} is not available.`);process.exitCode=1}
  else process.exitCode=await Bun.spawn(follow,{stdio:['inherit','inherit','inherit']}).exited;
 }else if(cmd==='run'){
  if(!paired(db)){console.error('This computer is not signed in. Run kinetic in a terminal to set it up.');process.exitCode=78}
  else await headless(db,ui,join(dir,'instance.lock'),origin);
 }else await start(db,ui,join(dir,'instance.lock'));
}catch(e){
 const message=String((e as Error)?.message??e);
 const errors:Record<string,string>={
  running:'Kinetic is already running for this user, as the background service or in another terminal. Stop it first (kinetic service stop); kinetic status works alongside it.',
  directory:'Expected a private ~/.kinetic directory owned by you (mode 700).',
  terminal:'Run kinetic in a terminal.',
  pair:'Pairing failed or expired. Run kinetic again.',
  vault:'Could not store or read this computer\'s key in the system keychain. Check that it is available and unlocked.',
  [RESET]:RESET,
  hub:'KINETIC_HUB must be an https origin, such as https://kinetic.example.org.',
  unpaired:'This computer is not signed in yet. Run kinetic to set it up first.',
 };
 console.error(e instanceof HubMismatch?message:errors[message]??(e instanceof NodeError&&e.kind==='offline'?'Cannot reach the hub. Check your connection.':`Kinetic failed: ${message}`));
 process.exitCode=1;
}

// Holding the lock proves no other node process owns an unfinished claim.
async function work(db:Database,ui:import('./setup-node').UI,lock:Database,show:(link:ReturnType<typeof connect>,node:ReturnType<typeof runtime>)=>Promise<void>){
 using _instance=lock;
 const node=runtime(db);
 for(const provider of ['claude','codex'] as const)failAbandoned(db,provider);
 const link=connect(db,node,ui);
 // Keep repeated interrupts from abandoning a provider while shutdown waits for exit.
 const signals=["SIGINT","SIGTERM","SIGHUP"] as const;
 const draining=()=>{};
 for(const s of signals)process.on(s,draining);
 try{await show(link,node)}finally{
  try{await link.stop(()=>console.error('Stopping · handing running reviews back…'))}finally{for(const s of signals)process.off(s,draining)}
 }
}
function take(path:string){try{return acquireInstance(path)}catch(e){if((e as Error).message==='running')return undefined;throw e}}

// kinetic, kinetic setup and kinetic dashboard: the guided setup when something is left, then the
// dashboard. When another process holds the lock, a read-only view of it instead.
async function start(db:Database,ui:import('./setup-node').UI,path:string){
 const tty=!!process.stdin.isTTY&&!!process.stdout.isTTY,svc=service(host());
 const lock=take(path);
 if(!lock){
  if(!tty)throw Error('running');
  const last=()=>recent(db).findLast(e=>e.kind==='connection')?.text;
  const kind=(t?:string)=>!t?'connecting':t==='Online'?'online':t==='Not paired'?'not-paired':t.startsWith('Offline')?'offline':'error';
  return dashboard(db,ui,controls(db),()=>last()??'Running',()=>kind(last()),undefined,
   svc.active()?'Read-only · the background service is running · kinetic service stop to take over':'Read-only · Kinetic is running in another terminal');
 }
 if(cmd!=='dashboard'){
  const todo=remaining(db,svc.supported?{installed:svc.installed()}:undefined);
  if(cmd==='setup'||todo.length){
   if(!tty){lock.close();console.error(todo.length?explain(todo):'Run kinetic setup in a terminal.');process.exitCode=1;return}
   const reader=lineReader(process.stdin,process.stdout);
   try{
    const io={say:(s:string)=>console.log(s),ask:reader.ask,claude:()=>ui.status('claude'),login:()=>ui.login('claude'),
     pair:(say:(s:string)=>void)=>setup(db,'pair',{...ui,say}),
     service:svc.supported?{installed:svc.installed,install:svc.install,describe:process.platform==='darwin'?'a launchd agent in ~/Library/LaunchAgents':'a systemd user service'}:null};
    if(!await guide(db,io,{all:cmd==='setup'})||await reader.ask('\nPress Enter to open the dashboard (Q quits it). ')===null){
     lock.close();console.log('\nStopped. Run kinetic again to pick up where you left off.');process.exitCode=1;return;
    }
   }finally{reader.close()}
  }
 }
 await work(db,ui,lock,(link,node)=>dashboard(db,ui,node.control,link.state,link.kind));
}

// kinetic run: the node without the dashboard, logging what it does to stdout. While a dashboard
// holds the lock it waits, and takes over once that closes.
async function headless(db:Database,ui:import('./setup-node').UI,path:string,origin:string){
 const pad=(n:number)=>String(n).padStart(2,'0');
 const log=(s:string)=>{const d=new Date();console.log(`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${s}`)};
 const stop=new AbortController(),signals=['SIGINT','SIGTERM','SIGHUP'] as const,quit=()=>stop.abort();
 for(const s of signals)process.on(s,quit);
 try{
  let lock=take(path);
  if(!lock)log('Kinetic is open in a terminal · waiting for it to close');
  while(!lock&&!stop.signal.aborted){
   await new Promise<void>(r=>{const t=setTimeout(r,5000);stop.signal.addEventListener('abort',()=>{clearTimeout(t);r()},{once:true})});
   if(!stop.signal.aborted)lock=take(path);
  }
  if(!lock)return;
  const who=account(db);
  log(`Kinetic ${pkg.version} · ${who?'@'+who:'paired'} · hub ${origin}`);
  if(!contributing(db))log('Not opted in to reviews · run kinetic in a terminal to opt in');
  for(const line of describeLimits(limitState(db)))log(line);
  const off=listen(a=>log(`${a.kind.padEnd(10)} ${a.text}`));
  try{await work(db,ui,lock,()=>new Promise(r=>stop.signal.aborted?r():stop.signal.addEventListener('abort',()=>r(),{once:true})))}finally{off()}
  log('Stopped');
 }finally{for(const s of signals)process.off(s,quit)}
}
