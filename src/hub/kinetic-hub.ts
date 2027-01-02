import {contextIndex} from './context-index';
import {retire} from './retire';
import {clearJournals,previewJournalClear} from "./journal-clear";
import {existsSync,readFileSync} from 'node:fs';
import pkg from '../../package.json';
import {bodyLimit,createHub,type Options} from './server';
import {gather,label,parseFlags,resolve,type Raw} from './config';
import {adminSocket,askHub,dataPaths,hasGeneration,legacyOnly,openDatabase,type AdminReply,type AdminRequest} from './database';
import {Rdb} from './rdb';
import {check,DEFAULT_CONFIG,init} from './setup';
import {admin} from './admin';
import {seed} from './seed';

// The kinetic-hub binary: serve, set up, check and back up a hub, and manage
// its roles, tokens, mutes and approvals.

const usage=`Usage: kinetic-hub [serve] [--config=FILE] [--option=VALUE ...]
       kinetic-hub init [--config=FILE] [--force] [--origin=... --github-client-id=... --github-app-id=... --github-app-key=...]
       kinetic-hub check [--config=FILE] [--offline]
       kinetic-hub backup DIR [--config=FILE | --db=PATH]
       kinetic-hub compact-journals OWNER/REPO TASK[,TASK...] [--confirm=DIGEST] --db=PATH
       kinetic-hub retire-context FILE [--confirm=DIGEST] --db=PATH
       kinetic-hub context-index FILE --db=PATH
       kinetic-hub health [--config=FILE]
       kinetic-hub role list | role show NAME | role set NAME --prompt-file=FILE [--model=fast|standard|strong|none] [--effort=low|medium|high|xhigh|max|none] | role rm NAME  (each with --project=OWNER/NAME for a project's role)
       kinetic-hub rule list | rule show NAME | rule set NAME --file=RULE.json | rule rm NAME | rule on|off NAME  (each with --project=OWNER/NAME for a project's rule)
       kinetic-hub note add --title=TITLE --text-file=FILE [--project=OWNER/NAME] | note rm ID --why=TEXT  (what the lead keeps to; the hub has to run)
       kinetic-hub token create NAME [--lead|--advisor [--github LOGIN]] | token github NAME LOGIN|--clear
       kinetic-hub token list | token revoke NAME
       kinetic-hub mute [LOGIN|TOKEN] | unmute LOGIN|TOKEN
       kinetic-hub project list | project on OWNER/NAME | project off OWNER/NAME | project ci OWNER/NAME on|off
                         | project autofill OWNER/NAME on|off | project autopublish OWNER/NAME on|off
                         | project automerge OWNER/NAME off|kinetic | project reviews OWNER/NAME comment|request_changes|off
                         | project importance OWNER/NAME low|normal|high
                         | project work OWNER/NAME auto|given  (given: only what the lead or a person gives is worked on)
                         | project readiness OWNER/NAME on|off  (on: a writer waits until the lead or an operator confirmed what was agreed)
                         | project lead-merges OWNER/NAME on|off | project rule OWNER/NAME RULE on|off
       kinetic-hub waiting | approve SEQ [TEXT] | deny SEQ [TEXT]
       kinetic-hub labels clean OWNER/NAME [--apply]  (Kinetic's labels from before 1.5.0: dry run unless --apply)
       kinetic-hub goal flow OWNER/NAME KEY  (one goal's flow as the board shows an operator, as JSON; reads only)
       kinetic-hub version
Every command takes --config=FILE or --db=PATH to find the hub.

Options (each also read from KINETIC_HUB_<NAME>, for example --github-app-id
from KINETIC_HUB_GITHUB_APP_ID; flags win over the environment, which wins
over the --config env file):
  --config=FILE                 env file of KINETIC_HUB_* lines
  --db=PATH                     the database: hub.db names the directory hub.rdb beside it ($STATE_DIRECTORY/hub.db
                                under systemd); a hub.db file of a hub before 1.10 is imported by 1.10.2, not by this version
  --origin=https://HOST         public origin nodes and browsers use
  --listen=ADDRESS:PORT         default 127.0.0.1:8080
  --trust-proxy[=true|false]    rate limit by the proxy's X-Forwarded-For
  --tls-cert=FILE --tls-key=FILE  terminate TLS in the hub
  --github-client-id=ID [--github-min-age-days=N] [--github-allow=LOGIN,...]
  --github-app-id=N --github-app-key=FILE --github-webhook-secret=SECRET
  --github-client-secret=SECRET | --github-client-secret-file=FILE  sign in to the board
  --operators=LOGIN,...         GitHub logins that see and decide everything
  --operator-verifier=HEX | --operator-verifier-file=FILE
  --draft-rounds=N              writer rounds a draft gets after its first revision (default 1)
  --draft-rounds-then=THEN      once they are spent: design (default) changes the approach by itself, ask waits for people
  --lead-wait=MINUTES           how long a question to people waits for the lead to answer it first (default 30)
  --fill-wait=MINUTES           how long a routine step of the backlog waits for the lead before a free agent takes it (default 0)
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
 const adminCommands=['role','rule','note','token','mute','unmute','waiting','approve','deny','project','labels','goal'];
 // --prompt-file FILE as well as --prompt-file=FILE (and --model, --effort; token's --github).
 const spaced=['--prompt-file','--file','--model','--effort',...command==='token'?['--github']:[]];
 const joined=args.flatMap((a,i)=>spaced.includes(a)&&args[i+1]!==undefined?[`${a}=${args[i+1]}`]:spaced.includes(args[i-1]!)?[]:[a]);
 const {flags,rest,errors}=parseFlags(joined);
 const extra=({serve:[],init:['force'],check:['offline'],backup:[],'context-index':[],'retire-context':['confirm'],'compact-journals':['confirm'],health:[],role:['prompt-file','project','model','effort'],rule:['file','project'],note:['title','text-file','project','why'],token:['lead','brain','advisor','github','clear'],labels:['apply']} as Record<string,string[]>)[command]??(adminCommands.includes(command)?[]:undefined);
 if(!extra){say(`Unknown command ${command}.\n\n${usage}`);return 2}
 if(!adminCommands.includes(command)&&rest.length!==(command==='backup'||command==='context-index'||command==='retire-context'?1:command==='compact-journals'?2:0)){say(usage);return 2}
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
 if(command==='retire-context'||command==='context-index'){
  const path=flags.get('db'),confirm=flags.get('confirm');
  if(!path||!hasGeneration(dataPaths(path).dir)||confirm!==undefined&&!/^[0-9a-f]{64}$/.test(confirm))return 2;
  try{
   const s=JSON.parse(readFileSync(rest[0]!,'utf8'));
   const db=openDatabase(path);
   try{
    if(command==='context-index'){console.log(JSON.stringify(contextIndex(db,s)));return 0}
    const receipt=retire(db,s,confirm);
    if(confirm)db.checkpoint();
    console.log(JSON.stringify(confirm?{retired:receipt}:{preview:receipt}));return 0;
   }finally{db.close()}
  }catch{say(command==='context-index'?'Index unavailable. Check the stopped hub and scope file.':'Retirement refused or incomplete. Check the stopped hub, selection and eligibility before retrying.');return 1}
 }
 if(command==='compact-journals'){
  const path=raw.values.get('db'),ids=rest[1]!,confirm=flags.get('confirm');
  if(!path||!hasGeneration(dataPaths(path).dir)||!/^[1-9]\d*(,[1-9]\d*)*$/.test(ids)||confirm!==undefined&&!/^[0-9a-f]{64}$/.test(confirm)){
   say('Provide an existing hub database, exact repository and comma-separated task numbers; preview before --confirm=DIGEST.');return 2;
  }
  // Offline only: use the exclusive database lock, never the live admin socket.
  try{
   const db=openDatabase(path);
   try{
    const selection={repo:rest[0]!,tasks:ids.split(',').map(Number)};
    const p=previewJournalClear(db,selection);
    if(confirm===undefined){console.log(JSON.stringify({preview:p}));return 0}
    const result=clearJournals(db,{...p,digest:confirm});
    if(result.count)db.checkpoint();
    if(previewJournalClear(db,selection).count)throw Error('Still present');
    console.log(JSON.stringify({compacted:result}));return 0;
   }finally{db.close()}
  }catch{say('Journal compaction unavailable or incomplete. Check the stopped hub, selection and eligibility; preview again before retrying.');return 1}
 }
 if(command==='backup'){
  const path=raw.values.get('db');
  if(!path){say('Give the database with --db, KINETIC_HUB_DB or --config.');return 2}
  const target=rest[0]!;
  const paths=dataPaths(path);
  try{
   const reply=await askHub(paths.socket,{backup:target});
   if(reply){for(const l of reply.out)say(l);for(const l of reply.err)say(l);return reply.code}
   if(!hasGeneration(paths.dir)){say(legacyOnly(paths)??`No database at ${paths.dir}: start the hub once to create it.`);return 1}
   const db=new Rdb({dir:paths.dir});
   try{const {bytes,generation}=db.backup(target);say(`Backed up ${paths.dir} to ${target} (${bytes} bytes, generation ${generation}).`);return 0}
   finally{db.close()}
  }catch(e){say(`Backup failed: ${(e as Error).message}`);return 1}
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
 const paths=dataPaths(path);
 // The running hub carries the command out: it is the database's one writer.
 const reply=await askHub(paths.socket,{command,rest,flags:[...flags]});
 if(reply){for(const l of reply.out)console.log(l);for(const l of reply.err)say(l);return reply.code}
 if(legacyOnly(paths)){say(legacyOnly(paths)!);return 2}
 // goal is a read: of a database that is there (opening a missing one would make it), unseeded, under its lock, so never
 // beside a running hub that did not answer; that one is refused as in use, not read.
 const read=command==='goal';
 if(read&&!hasGeneration(paths.dir)){say(`No database at ${paths.dir}: nothing to read.`);return 1}
 let db:Rdb;
 try{db=openDatabase(path)}catch(e){say(`Cannot open ${paths.dir}: ${(e as Error).message}`);return 1}
 try{
  if(!read)seed(db);
  return await admin(db,command,rest,flags,{out:line=>console.log(line),err:say});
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
 let db:Rdb;
 try{db=openDatabase(config.db)}catch(e){say(`Cannot open the database ${dataPaths(config.db).dir}: ${(e as Error).message}`);return 2}
 let handle:ReturnType<typeof createHub>;
 try{
  const github=config.github&&{clientId:config.github.clientId,clientSecret:config.github.clientSecret,policy:{minAgeDays:config.github.minAgeDays,allow:config.github.allow}};
  handle=createHub({db,updates:config.updaterDir?{dir:config.updaterDir}:undefined,board:config.board,origin:config.origin,verifier,trustProxy:config.trustProxy,github,operators:config.operators,githubApp,webhookSecret:config.webhookSecret,log,
   drafts:{rounds:config.draftRounds,then:config.draftRoundsThen},projects:{default:config.projectsDefault},retro:config.retro,autofill:config.autofill,idle:{leadWaitMs:config.leadWaitMs,fillWaitMs:config.fillWaitMs},autopublish:config.autopublish,...config.releaseCheck?{releases:{}}:{}});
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
 say(JSON.stringify({level:'info',version:pkg.version,database:dataPaths(config.db).dir,listening:server.url.href,origin:config.origin,
  github:!!config.github,webSignIn:!!config.github?.clientSecret,operators:config.operators.size,githubApp:config.githubApp?.appId??null,webhooks:!!config.webhookSecret,
  updater:!!config.updaterDir}));
 // kinetic-hub commands on this machine reach the hub here (database.ts).
 const reach=async(tool:string,args:Record<string,unknown>,token:string)=>{
  const r=await handle(new Request(`${config.origin}/mcp`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`,origin:config.origin},
   body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:tool,arguments:args}})}),'127.0.0.1',server);
  if(!r?.ok)return null;
  const body=await r.json() as any;
  return {ok:!body?.result?.isError,text:String(body?.result?.content?.[0]?.text??'')};
 };
 const door=adminSocket(dataPaths(config.db).socket,async(req:AdminRequest):Promise<AdminReply>=>{
  const out:string[]=[],err:string[]=[];
  if('backup' in req){
   try{const {bytes,generation}=db.backup(req.backup);out.push(`Backed up ${dataPaths(config.db).dir} to ${req.backup} (${bytes} bytes, generation ${generation}).`);return {code:0,out,err}}
   catch(e){return {code:1,out,err:[`Backup failed: ${(e as Error).message}`]}}
  }
  const code=await admin(db,req.command,req.rest,new Map(req.flags),{out:l=>out.push(l),err:l=>err.push(l)},reach);
  return {code,out,err};
 });
 void handle.start();
 const stop=async()=>{door.stop();await handle.stop();await server.stop(true);db.close();process.exit(0)};
 process.once('SIGINT',stop);process.once('SIGTERM',stop);
 return 0;
}

if(import.meta.main)process.exitCode=await main(Bun.argv.slice(2));
