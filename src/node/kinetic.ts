import {connect} from "./node-loop";
import {runtime} from "./live-run";
import {dashboard} from './dashboard';
import {Database} from 'bun:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {mkdirSync,lstatSync} from 'node:fs';
import {host,setup} from './setup-node';
import {status,login} from './providers';
import {acquireInstance} from './instance';
import {failAbandoned} from '../shared/role-slots';
const cmd=Bun.argv[2]??'start';
if(['help','--help','-h'].includes(cmd)){console.log('kinetic [start | setup | status | pause]');process.exit(0)}
if(!['start','setup','status','pause'].includes(cmd)||Bun.argv.length>3)process.exit(2);
try{
 process.umask(0o077);
 const dir=join(homedir(),'.kinetic');mkdirSync(dir,{recursive:true,mode:0o700});
 const s=lstatSync(dir);if(!s.isDirectory()||s.uid!==process.getuid!()||(s.mode&0o077))throw Error('directory');
 using db=new Database(join(dir,'node.db'),{create:true});
 const ui:import("./setup-node").UI={status,login,vault:Bun.secrets,say:console.log,wait:()=>Bun.sleep(3000),open:url=>{const bin=Bun.which(process.platform==="darwin"?"open":"xdg-open");if(bin)Bun.spawn([bin,url],{stdin:"ignore",stdout:"ignore",stderr:"ignore"}).unref()},
 post:async(path,data)=>{const r=await fetch(host+path,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error('pair');return r.json()}};
 if(cmd==='status'||cmd==='pause')await setup(db,cmd,ui);else {
  // Holding the lock proves no other node process owns an unfinished claim.
  using _instance=acquireInstance(join(dir,'instance.lock'));
  const node=runtime(db);
  for(const provider of ['claude','codex'] as const)failAbandoned(db,provider);
  const link=connect(db,node,ui);
  // Keep repeated interrupts from abandoning a provider while shutdown waits for exit.
  const signals=["SIGINT","SIGTERM","SIGHUP"] as const;
  const draining=()=>{};
  for(const s of signals)process.on(s,draining);
  try{await dashboard(db,ui,node.control,link.state)}finally{
   try{await link.stop()}finally{for(const s of signals)process.off(s,draining)}
  }
 }
}catch(e){const errors:Record<string,string>={running:'Kinetic is already running for this user. Use kinetic status to inspect it.',directory:'Expected a private ~/.kinetic directory.',limit:'Enter 0–64 tasks.',terminal:'Run setup in a terminal.',pair:'Pairing failed or expired. Run kinetic again.',cancel:'Setup cancelled.'};console.error(errors[(e as Error).message]??'Setup unavailable. Check your system keychain and connection.');process.exitCode=1}
