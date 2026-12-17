import {Database} from 'bun:sqlite';
import {mkdirSync,readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import pkg from '../../package.json';
import {bodyLimit,createHub,type Options} from './server';
import {gather,label,parseFlags,resolve,type Raw} from './config';
import {backup} from './backup';
import {hasTables,migrate,schemaVersion,userVersion} from './schema';
import {check,DEFAULT_CONFIG,init} from './setup';
import {admin} from './admin';

// The kinetic-hub binary: serve, set up, check and back up a hub, and manage
// its roles, tokens, mutes and approvals.

const usage=`Usage: kinetic-hub [serve] [--config=FILE] [--option=VALUE ...]
       kinetic-hub init [--config=FILE] [--force] [--origin=... --github-client-id=... --github-app-id=... --github-app-key=...]
       kinetic-hub check [--config=FILE] [--offline]
       kinetic-hub backup FILE [--config=FILE | --db=PATH]
       kinetic-hub health [--config=FILE]
       kinetic-hub role list | role show NAME | role set NAME --prompt-file=FILE [--model=fast|standard|strong|none] [--effort=low|medium|high|xhigh|max|none] | role rm NAME  (each with --project=OWNER/NAME for a project's role)
       kinetic-hub rule list | rule show NAME | rule set NAME --file=RULE.json | rule rm NAME | rule on|off NAME  (each with --project=OWNER/NAME for a project's rule)
       kinetic-hub token create NAME [--lead [--github LOGIN]] | token github NAME LOGIN|--clear
       kinetic-hub token list | token revoke NAME
       kinetic-hub mute [LOGIN|TOKEN] | unmute LOGIN|TOKEN
       kinetic-hub project list | project on OWNER/NAME | project off OWNER/NAME | project ci OWNER/NAME on|off
                         | project autofill OWNER/NAME on|off | project autopublish OWNER/NAME on|off
                         | project automerge OWNER/NAME off|kinetic | project reviews OWNER/NAME comment|request_changes|off
                         | project lead-merges OWNER/NAME on|off | project rule OWNER/NAME RULE on|off
       kinetic-hub waiting | approve SEQ [TEXT] | deny SEQ [TEXT]
       kinetic-hub labels clean OWNER/NAME [--apply]  (Kinetic's labels from before 1.5.0: dry run unless --apply)
       kinetic-hub version
Every command takes --config=FILE or --db=PATH to find the hub.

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
  --github-app-id=N --github-app-key=FILE --github-webhook-secret=SECRET
  --github-client-secret=SECRET | --github-client-secret-file=FILE  sign in to the board
  --operators=LOGIN,...         GitHub logins that see and decide everything
  --operator-verifier=HEX | --operator-verifier-file=FILE
  --draft-rounds=N              writer rounds a draft gets after its first revision (default 3)
  --lead-wait=MINUTES           how long the lead has to answer a backlog entry before the hub gives it itself (default 30)
  --projects-default=active|paused  whether a repository the GitHub App newly reaches is worked on at once (default active)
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
 const adminCommands=['role','rule','token','mute','unmute','waiting','approve','deny','project','labels'];
 // --prompt-file FILE as well as --prompt-file=FILE (and --model, --effort; token's --github).
 const spaced=['--prompt-file','--file','--model','--effort',...command==='token'?['--github']:[]];
 const joined=args.flatMap((a,i)=>spaced.includes(a)&&args[i+1]!==undefined?[`${a}=${args[i+1]}`]:spaced.includes(args[i-1]!)?[]:[a]);
 const {flags,rest,errors}=parseFlags(joined);
 const extra=({serve:[],init:['force'],check:['offline'],backup:[],health:[],role:['prompt-file','project','model','effort'],rule:['file','project'],token:['lead','brain','github','clear'],labels:['apply']} as Record<string,string[]>)[command]??(adminCommands.includes(command)?[]:undefined);
 if(!extra){say(`Unknown command ${command}.\n\n${usage}`);return 2}
 if(!adminCommands.includes(command)&&rest.length!==(command==='backup'?1:0)){say(usage);return 2}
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
 if(adminCommands.includes(command))return adminCommand(command,rest,flags,raw);
 const {config,errors:problems}=resolve(raw);
 if(!config){say(problems.join('\n')+'\nRun kinetic-hub check for details, or kinetic-hub help.');return 2}
 if(command==='health'){
  try{const r=await fetch(local(config)+'/healthz',{signal:AbortSignal.timeout(5000)});return r.ok?0:1}catch{return 1}
 }
 return serve(config,raw);
}

// Where this host reaches its own hub.
function local(config:NonNullable<ReturnType<typeof resolve>['config']>){
 const host=['0.0.0.0','::'].includes(config.hostname)?'127.0.0.1':config.hostname;
 return config.tls?config.origin:`http://${host.includes(':')?`[${host}]`:host}:${config.port}`;
}

async function adminCommand(command:string,rest:string[],flags:Map<string,string>,raw:Raw):Promise<number>{
 const path=raw.values.get('db');
 if(!path){say('Give the database with --db, KINETIC_HUB_DB or --config.');return 2}
 let db:Database;
 try{db=new Database(path,{create:true})}catch(e){say(`Cannot open ${path}: ${(e as Error).message}`);return 1}
 try{
  db.run('PRAGMA busy_timeout=5000');
  const v=userVersion(db);
  if(v>schemaVersion){say(`The database has schema version ${v}, newer than this kinetic-hub (${schemaVersion}).`);return 2}
  if(v<schemaVersion&&hasTables(db)){say('The database is from an older hub: start the hub once to upgrade it (it keeps a backup), then run this again.');return 2}
  migrate(db);
  const {config}=resolve(raw);
  // Most commands answer at once; labels_cleanup reads every label's items from GitHub, which takes a
  // while on a big repository.
  const slow=new Set(['labels_cleanup']);
  const reach=config?async(tool:string,args:Record<string,unknown>,token:string)=>{
   const ms=slow.has(tool)?600_000:10_000;
   try{
    const r=await fetch(local(config)+'/mcp',{method:'POST',signal:AbortSignal.timeout(ms),
     headers:{'content-type':'application/json',authorization:`Bearer ${token}`,origin:config.origin},
     body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:tool,arguments:args}})});
    if(!r.ok)return null;
    const body=await r.json() as any;
    return {ok:!body?.result?.isError,text:String(body?.result?.content?.[0]?.text??'')};
   }catch(e){
    // A hub that answered nothing in time is running, not down: say so rather than "start it".
    if((e as Error)?.name==='TimeoutError')return {ok:false,text:`The hub did not answer ${tool} within ${ms/1000} s. It may still be at work: look at its log, then run this again.`};
    return null;
   }
  }:undefined;
  return await admin(db,command,rest,flags,{out:line=>console.log(line),err:say},reach);
 }finally{db.close()}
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
  const github=config.github&&{clientId:config.github.clientId,clientSecret:config.github.clientSecret,policy:{minAgeDays:config.github.minAgeDays,allow:config.github.allow}};
  handle=createHub({db,updates:config.updaterDir?{dir:config.updaterDir}:undefined,origin:config.origin,verifier,trustProxy:config.trustProxy,github,operators:config.operators,githubApp,webhookSecret:config.webhookSecret,log,
   drafts:{rounds:config.draftRounds},projects:{default:config.projectsDefault},retro:config.retro,autofill:config.autofill,idle:{leadWaitMs:config.leadWaitMs},autopublish:config.autopublish,...config.releaseCheck?{releases:{}}:{}});
 }catch(e){
  db.close();
  const m=(e as Error).message;
  say(m.startsWith('GitHub App private key')?`${label(raw,'github-app-key')}: ${m}.`:m);
  return 2;
 }
 const server=Bun.serve({hostname:config.hostname,port:config.port,tls,development:false,maxRequestBodySize:bodyLimit,idleTimeout:120,
  fetch:(req,self)=>handle(req,self.requestIP(req)?.address??null,self),
  websocket:handle.websocket,
  error:()=>new Response(null,{status:500})});
 // On stderr, apart from the request log.
 say(JSON.stringify({level:'info',version:pkg.version,schema:userVersion(db),listening:server.url.href,origin:config.origin,
  github:!!config.github,webSignIn:!!config.github?.clientSecret,operators:config.operators.size,githubApp:config.githubApp?.appId??null,webhooks:!!config.webhookSecret,
  updater:!!config.updaterDir}));
 void handle.start();
 const stop=async()=>{await handle.stop();await server.stop(true);db.close();process.exit(0)};
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 return 0;
}

if(import.meta.main)process.exitCode=await main(Bun.argv.slice(2));
