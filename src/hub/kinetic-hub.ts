import {Database} from 'bun:sqlite';
import {mkdirSync,readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import pkg from '../../package.json';
import {bodyLimit,createHub,type Options} from './server';
import {gather,label,parseFlags,resolve,type Raw} from './config';
import {backup} from './backup';
import {hasTables,migrate,schemaVersion,userVersion} from './schema';
import {retention} from './retention';
import {check,DEFAULT_CONFIG,init} from './setup';

// The kinetic-hub binary: serve, set up, check and back up a hub.

const usage=`Usage: kinetic-hub [serve] [--config=FILE] [--option=VALUE ...]
       kinetic-hub init [--config=FILE] [--force] [--origin=... --github-client-id=... --github-app-id=... --github-app-key=...]
       kinetic-hub check [--config=FILE] [--offline]
       kinetic-hub backup FILE [--config=FILE | --db=PATH]
       kinetic-hub health [--config=FILE]
       kinetic-hub version

Options (each also read from KINETIC_HUB_<NAME>, for example --github-app-id
from KINETIC_HUB_GITHUB_APP_ID; flags win over the environment, which wins
over the --config env file):
  --config=FILE                 env file of KINETIC_HUB_* lines
  --db=PATH                     SQLite database ($STATE_DIRECTORY/hub.db under systemd)
  --origin=https://HOST         public origin nodes and browsers use
  --listen=ADDRESS:PORT         default 127.0.0.1:8080
  --trust-proxy[=true|false]    rate limit by the proxy's X-Forwarded-For
  --tls-cert=FILE --tls-key=FILE  terminate TLS in the hub
  --github-client-id=ID [--github-min-age-days=N] [--github-allow=LOGIN,...]
  --github-app-id=N --github-app-key=FILE
  --operator-verifier=HEX | --operator-verifier-file=FILE
Without a verifier option, serve reads the verifier on stdin. See HUB.md.`;

const say=(line:string)=>console.error(line);

// Answers one line at a time, from a terminal or a pipe; null at end of input.
function stdinLines(){
 const queue:string[]=[];let buffer='',ended=false,waiting:((line:string|null)=>void)|null=null;
 const push=(line:string|null)=>{if(waiting){const w=waiting;waiting=null;w(line)}else if(line!==null)queue.push(line)};
 process.stdin.setEncoding('utf8');
 process.stdin.on('data',(chunk:string)=>{
  buffer+=chunk;
  for(let i;(i=buffer.indexOf('\n'))>=0;buffer=buffer.slice(i+1))push(buffer.slice(0,i).replace(/\r$/,''));
 });
 process.stdin.on('end',()=>{if(buffer)push(buffer);buffer='';ended=true;push(null)});
 return {
  next:():Promise<string|null>=>queue.length?Promise.resolve(queue.shift()!):ended?Promise.resolve(null):new Promise(r=>{waiting=r}),
  close:()=>{process.stdin.pause();process.stdin.destroy()},
 };
}

export async function main(argv:string[]):Promise<number>{
 const command=argv[0]===undefined||argv[0].startsWith('-')&&!['--version','--help','-h'].includes(argv[0])?'serve':argv[0];
 const args=command==='serve'&&argv[0]!=='serve'?argv:argv.slice(1);
 if(command==='version'||command==='--version'){console.log(pkg.version);return 0}
 if(command==='help'||command==='--help'||command==='-h'){console.log(usage);return 0}
 const {flags,rest,errors}=parseFlags(args);
 const extra=({serve:[],init:['force'],check:['offline'],backup:[],health:[]} as Record<string,string[]>)[command];
 if(!extra){say(`Unknown command ${command}.\n\n${usage}`);return 2}
 if(rest.length!==(command==='backup'?1:0)){say(usage);return 2}
 const env={...process.env};
 if(command==='init'){
  if(errors.length){say(errors.join('\n'));return 2}
  const path=flags.get('config')??env.KINETIC_HUB_CONFIG??DEFAULT_CONFIG;
  const lines=stdinLines();
  try{
   return await init({path,force:flags.has('force'),given:flags,out:say,
    ask:async(q,fallback)=>{process.stderr.write(`${q}${fallback?` [${fallback}]`:''}: `);return lines.next()}});
  }finally{lines.close()}
 }
 const raw=gather(flags,env,undefined,extra);
 if(command==='check')return check(raw,[...errors,...raw.errors],{offline:flags.has('offline'),out:line=>console.log(line)});
 if(errors.length||raw.errors.length){say([...errors,...raw.errors].join('\n'));return 2}
 if(command==='backup'){
  const path=raw.values.get('db');
  if(!path){say('Give the database with --db, KINETIC_HUB_DB or --config.');return 2}
  let db:Database;
  try{db=new Database(path,{readwrite:true,create:false})}catch(e){say(`Cannot open ${path}: ${(e as Error).message}`);return 1}
  try{
   db.run('PRAGMA busy_timeout=5000');
   const {bytes,version}=backup(db,rest[0]!);
   say(`Backed up ${path} to ${rest[0]} (${bytes} bytes, schema version ${version}).`);
   return 0;
  }catch(e){say(`Backup failed: ${(e as Error).message}`);return 1}
  finally{db.close()}
 }
 const {config,errors:problems}=resolve(raw);
 if(!config){say(problems.join('\n')+'\nRun kinetic-hub check for details, or kinetic-hub help.');return 2}
 if(command==='health'){
  const host=['0.0.0.0','::'].includes(config.hostname)?'127.0.0.1':config.hostname;
  const url=config.tls?`${config.origin}/healthz`:`http://${host.includes(':')?`[${host}]`:host}:${config.port}/healthz`;
  try{const r=await fetch(url,{signal:AbortSignal.timeout(5000)});return r.ok?0:1}catch{return 1}
 }
 return serve(config,raw);
}

async function serve(config:NonNullable<ReturnType<typeof resolve>['config']>,raw:Raw):Promise<number>{
 const log=(line:Record<string,unknown>)=>console.log(JSON.stringify(line));
 let verifier=config.verifier;
 if(verifier===undefined){
  // Compatibility: before 1.0 the verifier came only on stdin.
  verifier=process.stdin.isTTY?'':(await Bun.stdin.text()).trim();
  if(!/^[a-f0-9]{64}$/.test(verifier)){say('No operator verifier. Set KINETIC_HUB_OPERATOR_VERIFIER (kinetic-hub init writes it) or pipe it on stdin.');return 2}
 }
 let githubApp:Options['githubApp'];
 if(config.githubApp){
  try{githubApp={appId:config.githubApp.appId,privateKey:readFileSync(config.githubApp.keyPath,'utf8')}}
  catch(e){say(`Cannot read ${label(raw,'github-app-key')} ${config.githubApp.keyPath}: ${(e as NodeJS.ErrnoException).code??(e as Error).message}`);return 2}
 }
 let tls:{cert:string,key:string}|undefined;
 try{tls=config.tls&&{cert:readFileSync(config.tls.cert,'utf8'),key:readFileSync(config.tls.key,'utf8')}}
 catch(e){say(`Cannot read the TLS certificate or key: ${(e as NodeJS.ErrnoException).code??(e as Error).message}`);return 2}
 let db:Database;
 try{db=new Database(config.db,{create:true})}catch(e){say(`Cannot open the database ${config.db}: ${(e as Error).message}`);return 2}
 db.run('PRAGMA journal_mode=WAL');db.run('PRAGMA busy_timeout=5000');
 const from=userVersion(db);
 if(from>schemaVersion){db.close();say(`The database ${config.db} has schema version ${from}, newer than this hub supports (${schemaVersion}). Upgrade kinetic-hub, or restore a backup taken before the upgrade.`);return 2}
 if(from<schemaVersion&&hasTables(db)){
  // Keep the database as it was before changing its schema.
  const target=join(dirname(config.db),'backups',`hub-v${from}-${new Date().toISOString().replace(/[:.]/g,'-')}.db`);
  try{mkdirSync(dirname(target),{recursive:true,mode:0o700});backup(db,target);log({level:'info',backup:target,schema:from})}
  catch(e){db.close();say(`Not upgrading the database: the backup before the upgrade failed (${(e as Error).message}).`);return 1}
 }
 let handle:ReturnType<typeof createHub>;
 try{
  migrate(db);
  handle=createHub({db,origin:config.origin,verifier,trustProxy:config.trustProxy,github:config.github,githubApp,log});
 }catch(e){
  db.close();
  const m=(e as Error).message;
  say(m.startsWith('GitHub App private key')?`${label(raw,'github-app-key')}: ${m}.`:m);
  return 2;
 }
 const server=Bun.serve({hostname:config.hostname,port:config.port,tls,development:false,maxRequestBodySize:bodyLimit,
  fetch:(req,self)=>handle(req,self.requestIP(req)?.address??null),
  error:()=>new Response(null,{status:500})});
 // On stderr, apart from the request log.
 say(JSON.stringify({level:'info',version:pkg.version,schema:userVersion(db),listening:server.url.href,origin:config.origin,
  github:!!config.github,githubApp:config.githubApp?.appId??null}));
 handle.scheduler?.start();
 const stopRetention=retention(db,log);
 const stop=async()=>{stopRetention();await handle.scheduler?.stop();await server.stop();db.close();process.exit(0)};
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 return 0;
}

if(import.meta.main)process.exitCode=await main(Bun.argv.slice(2));
