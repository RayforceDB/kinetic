import {connect} from "./node-loop";
import {runtime} from "./live-run";
import {dashboard} from './dashboard';
import {Database} from 'bun:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {mkdirSync,lstatSync} from 'node:fs';
import {coordinator,CoordinatorMismatch,setup,reset,RESET} from './setup-node';
import {status,login} from './providers';
import {acquireInstance} from './instance';
import {changeScope,describeScope,projectScope} from './project-scope';
import {describeLimits,limitState,parseDaily,parseHours,setDaily,setHours} from './limits';
import {failAbandoned} from '../shared/role-slots';
import {NodeError,poster} from './node-error';
// Imported, not read at run time, so `bun build --compile` embeds it.
import pkg from '../../package.json';
const COMMANDS:[string,string][]=[
 ['start','Pair this computer if needed, then run the node dashboard (default)'],
 ['setup','Alias of start'],
 ['status','Show pairing state and local task limits'],
 ['pause','Set every local task limit to 0; running tasks finish'],
 ['resume','Restore the limit of every authorized agent to its capacity'],
 ['projects','Show or choose projects: projects all | add OWNER/NAME... | remove OWNER/NAME...'],
 ['limits','Show or set limits: limits hours HH:MM-HH:MM|off | daily N|off (local time)'],
 ['reset','Remove this computer\'s key and pairing; keeps task history (requires --yes)'],
 ['version','Print the version (also --version)'],
 ['help','Show this help (also --help, -h)'],
];
const usage=()=>['Usage: kinetic [command]','',...COMMANDS.map(([c,d])=>`  ${c.padEnd(8)} ${d}`)].join('\n');
const [first='start',...rest]=Bun.argv.slice(2);
const cmd=({'--help':'help','-h':'help','--version':'version'} as Record<string,string>)[first]??first;
const projectArgs=cmd==='projects'&&(rest.length===0||(rest[0]==='all'&&rest.length===1)||(['add','remove'].includes(rest[0]!)&&rest.length>1));
const limitArgs=cmd==='limits'&&(rest.length===0||(rest.length===2&&['hours','daily'].includes(rest[0]!)));
if(!COMMANDS.some(([c])=>c===cmd)||(cmd==='projects'?!projectArgs:cmd==='limits'?!limitArgs:rest.length>(cmd==='reset'?1:0)||(rest.length&&rest[0]!=='--yes'))){console.error(usage());process.exit(2)}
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
 // Reset must work whichever coordinator is requested; it forgets the pairing anyway.
 const origin=cmd==='reset'?'':coordinator(db);
 const ui:import("./setup-node").UI={status,login,vault:Bun.secrets,say:console.log,wait:()=>Bun.sleep(3000),open:url=>{const bin=Bun.which(process.platform==="darwin"?"open":"xdg-open");if(bin)Bun.spawn([bin,url],{stdin:"ignore",stdout:"ignore",stderr:"ignore"}).unref()},post:poster(origin),origin};
 if(cmd==='status'||cmd==='pause'||cmd==='resume'){await setup(db,cmd,ui);if(cmd==='status')console.log([describeScope(projectScope(db)),...describeLimits(limitState(db))].join('\n'))}
 else if(cmd==='limits'){limitChange?.(db);console.log(describeLimits(limitState(db)).join('\n'))}
 else if(cmd==='projects')console.log(describeScope(rest.length?changeScope(db,rest[0] as 'all'|'add'|'remove',rest.slice(1)):projectScope(db)));
 else if(cmd==='reset'){
  // A running node may be signing with the key; refuse rather than pull it away.
  using _instance=acquireInstance(join(dir,'instance.lock'));
  const done=await reset(db,Bun.secrets);
  console.log(done==='none'?'Nothing to reset · this computer is not paired':'Reset · run kinetic to pair again');
  if(done==='kept')console.error('Could not remove the key from the system keychain. Remove the com.rayforcedb.kinetic entry by hand.');
 }else{
  // Holding the lock proves no other node process owns an unfinished claim.
  using _instance=acquireInstance(join(dir,'instance.lock'));
  const node=runtime(db);
  for(const provider of ['claude','codex'] as const)failAbandoned(db,provider);
  const link=connect(db,node,ui);
  // Keep repeated interrupts from abandoning a provider while shutdown waits for exit.
  const signals=["SIGINT","SIGTERM","SIGHUP"] as const;
  const draining=()=>{};
  for(const s of signals)process.on(s,draining);
  try{await dashboard(db,ui,node.control,link.state,link.kind)}finally{
   try{await link.stop(()=>console.error('Stopping…'))}finally{for(const s of signals)process.off(s,draining)}
  }
 }
}catch(e){
 const message=String((e as Error)?.message??e);
 const errors:Record<string,string>={
  running:'Kinetic is already running for this user. Stop it first; kinetic status works alongside it.',
  directory:'Expected a private ~/.kinetic directory owned by you (mode 700).',
  terminal:'Run kinetic in a terminal.',
  pair:'Pairing failed or expired. Run kinetic again.',
  vault:'Could not store or read this computer\'s key in the system keychain. Check that it is available and unlocked.',
  [RESET]:RESET,
  coordinator:'KINETIC_COORDINATOR must be an https origin, such as https://kinetic.example.org.',
 };
 console.error(e instanceof CoordinatorMismatch?message:errors[message]??(e instanceof NodeError&&e.kind==='offline'?'Cannot reach the coordinator. Check your connection.':`Kinetic failed: ${message}`));
 process.exitCode=1;
}
