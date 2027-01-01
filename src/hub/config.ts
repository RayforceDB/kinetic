import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {checkOrigin} from './origin';

// Hub settings come from flags, the environment and an env file, in that
// order of precedence. Every flag --some-name has the variable
// KINETIC_HUB_SOME_NAME. The env file (--config or KINETIC_HUB_CONFIG) holds
// KINETIC_HUB_* lines in the format systemd's EnvironmentFile and Docker's
// env_file read; other variables in it are ignored.

export const settings=['config','db','origin','listen','tls-cert','tls-key','trust-proxy',
 'github-client-id','github-min-age-days','github-allow','github-app-id','github-app-key','github-webhook-secret',
 'github-client-secret','github-client-secret-file','operators',
 'operator-verifier','operator-verifier-file','release-check','updater-dir','board','draft-rounds','draft-rounds-then','projects-default','retro','autofill','autopublish','lead-wait','fill-wait'] as const;
export type Setting=(typeof settings)[number];
export const envName=(s:string)=>'KINETIC_HUB_'+s.toUpperCase().replace(/-/g,'_');
const bySetting=new Map(settings.map(s=>[envName(s),s]));

export type Source={kind:'flag'|'env'|'file'|'default',file?:string};
export type Raw={values:Map<Setting,string>,sources:Map<Setting,Source>};

// KEY=value lines; # comments and blank lines skipped; one pair of matching
// quotes around a value is removed.
export function parseEnvFile(text:string):Map<string,string>{
 const out=new Map<string,string>();
 for(const [i,line] of text.split(/\r?\n/).entries()){
  const t=line.trim();
  if(!t||t.startsWith('#'))continue;
  const m=/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(t);
  if(!m)throw Error(`line ${i+1} is not KEY=value`);
  const v=m[2]!;
  out.set(m[1]!,/^(["']).*\1$/.test(v)&&v.length>=2?v.slice(1,-1):v);
 }
 return out;
}

export function formatEnvFile(header:string[],values:[string,string][]):string{
 for(const [k,v] of values)if(/[\r\n]/.test(v)||!/^[A-Z_][A-Z0-9_]*$/.test(k))throw Error(`Cannot write ${k}`);
 return [...header.map(h=>h?`# ${h}`:''),'',...values.map(([k,v])=>`${k}=${v}`),''].join('\n');
}

// Parses --name[=value] flags; anything else lands in `rest`.
export function parseFlags(argv:string[]):{flags:Map<string,string>,rest:string[],errors:string[]}{
 const flags=new Map<string,string>(),rest:string[]=[],errors:string[]=[];
 for(const arg of argv){
  const m=/^--([a-z][a-z0-9-]*)(?:=(.*))?$/s.exec(arg);
  if(!m){rest.push(arg);continue}
  if(flags.has(m[1]!))errors.push(`--${m[1]} is given twice.`);
  flags.set(m[1]!,m[2]??'true');
 }
 return {flags,rest,errors};
}

// Merges flags, environment and env file. Unknown flags and unknown
// KINETIC_HUB_* variables are errors, so a typo never goes unnoticed.
export function gather(flags:Map<string,string>,env:Record<string,string|undefined>,
 read:(path:string)=>string=p=>readFileSync(p,'utf8'),extraFlags:string[]=[]):Raw&{errors:string[]}{
 const values=new Map<Setting,string>(),sources=new Map<Setting,Source>(),errors:string[]=[];
 for(const [k,v] of flags){
  if((settings as readonly string[]).includes(k)){values.set(k as Setting,v);sources.set(k as Setting,{kind:'flag'})}
  else if(!extraFlags.includes(k))errors.push(`Unknown option --${k}.`);
 }
 for(const [k,v] of Object.entries(env)){
  if(!k.startsWith('KINETIC_HUB_')||v===undefined)continue;
  const s=bySetting.get(k);
  if(!s){errors.push(`Unknown variable ${k}.`);continue}
  if(!values.has(s)){values.set(s,v);sources.set(s,{kind:'env'})}
 }
 const file=values.get('config');
 if(file){
  let parsed:Map<string,string>|null=null;
  try{parsed=parseEnvFile(read(file))}
  catch(e){
   const code=(e as NodeJS.ErrnoException).code;
   errors.push(code==='ENOENT'?`Config ${file} does not exist; kinetic-hub init writes it.`:`Cannot read config ${file}: ${code??(e as Error).message}.`);
  }
  for(const [k,v] of parsed??[]){
   if(!k.startsWith('KINETIC_HUB_'))continue;
   const s=bySetting.get(k);
   if(!s||s==='config'){errors.push(`Unknown variable ${k} in ${file}.`);continue}
   if(!values.has(s)){values.set(s,v);sources.set(s,{kind:'file',file})}
  }
 }
 // systemd's StateDirectory= sets STATE_DIRECTORY.
 const state=env.STATE_DIRECTORY?.split(':')[0];
 if(!values.has('db')&&state){values.set('db',join(state,'hub.db'));sources.set('db',{kind:'default'})}
 return {values,sources,errors};
}

// How to name a setting in a message: the way the operator gave it.
export function label(raw:Raw,s:Setting):string{
 const src=raw.sources.get(s);
 if(src?.kind==='flag')return `--${s}`;
 if(src?.kind==='env')return envName(s);
 if(src?.kind==='file')return `${envName(s)} in ${src.file}`;
 return `--${s} or ${envName(s)}`;
}

export type HubConfig={
 db:string,
 origin:string,
 hostname:string,port:number,
 tls?:{cert:string,key:string},          // file paths
 trustProxy:boolean,
 // clientSecret: the app's client secret, for signing in to the board on the web.
 github?:{clientId:string,minAgeDays:number,allow?:Set<string>,clientSecret?:string},
 operators:Set<string>,                   // GitHub logins (lowercase) that see and decide everything on the board
 githubApp?:{appId:number,keyPath:string},
 webhookSecret?:string,                   // verifies GitHub webhooks (X-Hub-Signature-256)
 verifier?:string,                        // absent: the caller may read it on stdin
 verifierFile?:string,
 releaseCheck:boolean,                    // ask GitHub for the newest Kinetic release, which nodes update to
 updaterDir?:string,                      // the host updater's directory (updater.ts); a Docker install sets it
 board?:string,                           // the board's server (http address) or a built board's directory (pages.ts)
 draftRounds:number,                      // writer rounds a draft gets past its first revision (drafts.ts)
 draftRoundsThen:'ask'|'design',          // what follows once they are spent: people are asked, or the approach changes by itself
 projectsDefault:'active'|'paused',       // whether a repository the GitHub App newly reaches starts active or paused (registry.ts)
 retro:boolean,                           // a retrospective of every draft that ends (retro.ts); off by default
 autofill:boolean,                        // the hub fills free agents from the backlog by itself (autofill.ts); on by default
 leadWaitMs:number,                       // how long the lead has to answer a backlog entry before auto-fill takes it (turns.ts, capacity.ts)
 fillWaitMs:number,                       // how long a routine step waits for the lead before a free agent takes it (capacity.ts); 0: not at all
 autopublish:boolean,                     // the hub publishes ready drafts by itself (pipeline.ts); on by default, each project may turn it off
};

const truthy=new Set(['1','true','yes','on']),falsy=new Set(['','0','false','no','off']);

// Validates the merged settings. `read` loads a verifier file.
export function resolve(raw:Raw,read:(path:string)=>string=p=>readFileSync(p,'utf8')):{config:HubConfig|null,errors:string[]}{
 const errors:string[]=[];
 const get=(s:Setting)=>raw.values.get(s);
 const has=(s:Setting)=>raw.values.has(s)&&get(s)!=='';
 const need=(s:Setting)=>{if(!has(s))errors.push(`${label(raw,s)} is required.`);return get(s)??''};
 const db=need('db');
 let origin='';
 if(need('origin'))try{origin=checkOrigin(get('origin')!)}
 catch{errors.push(`${label(raw,'origin')} must be a bare https origin, such as https://kinetic.example.org (got ${get('origin')}).`)}
 const listen=/^(.+):(\d{1,5})$/.exec(get('listen')||'127.0.0.1:8080');
 if(!listen||Number(listen[2])>65535)errors.push(`${label(raw,'listen')} must be ADDRESS:PORT, such as 127.0.0.1:8080.`);
 if(has('tls-cert')!==has('tls-key'))errors.push(`${label(raw,'tls-cert')} and ${label(raw,'tls-key')} go together.`);
 const proxy=(get('trust-proxy')??'').toLowerCase();
 if(!truthy.has(proxy)&&!falsy.has(proxy))errors.push(`${label(raw,'trust-proxy')} must be true or false.`);
 let github:HubConfig['github'];
 const age=Number(get('github-min-age-days')||30);
 if(!Number.isInteger(age)||age<0)errors.push(`${label(raw,'github-min-age-days')} must be a whole number of days.`);
 if(has('github-client-id')){
  const clientId=get('github-client-id')!;
  if(!/^[A-Za-z0-9._-]{8,64}$/.test(clientId))errors.push(`${label(raw,'github-client-id')} is not a valid client ID (it starts with Iv).`);
  github={clientId,minAgeDays:age,allow:has('github-allow')?new Set(get('github-allow')!.split(',').map(l=>l.trim().toLowerCase()).filter(Boolean)):undefined};
 }else if(has('github-allow')||has('github-min-age-days'))errors.push(`${label(raw,'github-allow')} and ${label(raw,'github-min-age-days')} need ${label(raw,'github-client-id')}.`);
 let clientSecret:string|undefined;
 if(has('github-client-secret')&&has('github-client-secret-file'))errors.push(`Give ${label(raw,'github-client-secret')} or ${label(raw,'github-client-secret-file')}, not both.`);
 else if(has('github-client-secret'))clientSecret=get('github-client-secret')!.trim();
 else if(has('github-client-secret-file')){
  try{clientSecret=read(get('github-client-secret-file')!).trim()}
  catch(e){errors.push(`Cannot read ${label(raw,'github-client-secret-file')} ${get('github-client-secret-file')}: ${(e as NodeJS.ErrnoException).code??(e as Error).message}.`)}
 }
 if(clientSecret!==undefined){
  if(!/^[A-Za-z0-9_-]{20,128}$/.test(clientSecret))errors.push(`The GitHub client secret (${label(raw,has('github-client-secret')?'github-client-secret':'github-client-secret-file')}) does not look like one: 20 to 128 letters, digits, dashes or underscores.`);
  else if(github)github.clientSecret=clientSecret;
  else errors.push(`${label(raw,'github-client-secret')} needs ${label(raw,'github-client-id')}.`);
 }
 const operators=new Set((get('operators')??'').split(',').map(l=>l.trim().replace(/^@/,'').toLowerCase()).filter(Boolean));
 for(const o of operators)if(!/^[a-z0-9-]{1,39}$/.test(o))errors.push(`${label(raw,'operators')}: ${o} is not a GitHub login.`);
 let githubApp:HubConfig['githubApp'];
 if(has('github-app-id')!==has('github-app-key'))errors.push(`${label(raw,'github-app-id')} and ${label(raw,'github-app-key')} go together.`);
 else if(has('github-app-id')){
  const id=get('github-app-id')!;
  if(!/^[1-9]\d{0,15}$/.test(id)||!Number.isSafeInteger(Number(id)))errors.push(`${label(raw,'github-app-id')} must be the GitHub App's numeric App ID, not its client ID.`);
  githubApp={appId:Number(id),keyPath:get('github-app-key')!};
 }
 let webhookSecret:string|undefined;
 if(has('github-webhook-secret')){
  webhookSecret=get('github-webhook-secret')!;
  if(webhookSecret.length<16||webhookSecret.length>256||/\s/.test(webhookSecret))errors.push(`${label(raw,'github-webhook-secret')} must be 16 to 256 characters without spaces; kinetic-hub init makes one.`);
 }
 let verifier:string|undefined,verifierFile:string|undefined;
 if(has('operator-verifier')&&has('operator-verifier-file'))errors.push(`Give ${label(raw,'operator-verifier')} or ${label(raw,'operator-verifier-file')}, not both.`);
 else if(has('operator-verifier'))verifier=get('operator-verifier')!.trim();
 else if(has('operator-verifier-file')){
  verifierFile=get('operator-verifier-file')!;
  try{verifier=read(verifierFile).trim()}
  catch(e){errors.push(`Cannot read ${label(raw,'operator-verifier-file')} ${verifierFile}: ${(e as NodeJS.ErrnoException).code??(e as Error).message}.`)}
 }
 if(verifier!==undefined&&!/^[a-f0-9]{64}$/.test(verifier))
  errors.push(`The operator verifier must be 64 lowercase hex characters, the SHA-256 of the operator password (${label(raw,verifierFile?'operator-verifier-file':'operator-verifier')}).`);
 const releaseCheck=(get('release-check')??'true').toLowerCase();
 if(!truthy.has(releaseCheck)&&!falsy.has(releaseCheck))errors.push(`${label(raw,'release-check')} must be true or false.`);
 const updaterDir=has('updater-dir')?get('updater-dir')!:undefined;
 if(updaterDir!==undefined&&!updaterDir.startsWith('/'))errors.push(`${label(raw,'updater-dir')} must be an absolute path.`);
 const board=has('board')?get('board')!.trim():undefined;
 if(board!==undefined&&!/^https?:\/\/[A-Za-z0-9.\[\]:_-]+\/?$/.test(board)&&!board.startsWith('/'))errors.push(`${label(raw,'board')} must be the address of the board's server, such as http://board:8080, or the absolute path of a built board.`);
 const rounds=get('draft-rounds')||'1';
 if(!/^\d{1,3}$/.test(rounds))errors.push(`${label(raw,'draft-rounds')} must be a whole number of writer rounds (default 1).`);
 const roundsThen=(get('draft-rounds-then')||'design').toLowerCase();
 if(roundsThen!=='ask'&&roundsThen!=='design')errors.push(`${label(raw,'draft-rounds-then')} must be design or ask (default design).`);
 const projectsDefault=(get('projects-default')||'active').toLowerCase();
 if(projectsDefault!=='active'&&projectsDefault!=='paused')errors.push(`${label(raw,'projects-default')} must be active or paused: whether a repository the GitHub App newly reaches is worked on at once (default active).`);
 const retro=(get('retro')??'').toLowerCase();
 if(!truthy.has(retro)&&!falsy.has(retro))errors.push(`${label(raw,'retro')} must be on or off: a retrospective of every draft that ends (default off).`);
 const autofill=(get('autofill')||'on').toLowerCase();
 if(!truthy.has(autofill)&&!falsy.has(autofill))errors.push(`${label(raw,'autofill')} must be on or off: whether the hub fills free agents from the projects' backlog by itself (default on).`);
 const leadWait=get('lead-wait')||'30';
 if(!/^\d{1,4}$/.test(leadWait)||Number(leadWait)>1440)errors.push(`${label(raw,'lead-wait')} must be whole minutes from 0 to 1440: how long the lead has to answer a backlog entry before the hub gives it itself (default 30; 0: the hub never waits).`);
 const fillWait=get('fill-wait')||'0';
 if(!/^\d{1,4}$/.test(fillWait)||Number(fillWait)>1440)errors.push(`${label(raw,'fill-wait')} must be whole minutes from 0 to 1440: how long a routine step of the backlog waits for the lead before a free agent takes it (default 0: not at all).`);
 const autopublish=(get('autopublish')||'on').toLowerCase();
 if(!truthy.has(autopublish)&&!falsy.has(autopublish))errors.push(`${label(raw,'autopublish')} must be on or off: whether the hub publishes a draft by itself once every required review approved it (default on).`);
 if(errors.length)return {config:null,errors};
 return {errors,config:{retro:truthy.has(retro),autofill:truthy.has(autofill),leadWaitMs:Number(leadWait)*60_000,fillWaitMs:Number(fillWait)*60_000,autopublish:truthy.has(autopublish),projectsDefault:projectsDefault as 'active'|'paused',updaterDir,board,db,origin,hostname:listen![1]!.replace(/^\[|\]$/g,''),port:Number(listen![2]),
  tls:has('tls-cert')?{cert:get('tls-cert')!,key:get('tls-key')!}:undefined,
  trustProxy:truthy.has(proxy),github,operators,githubApp,webhookSecret,verifier,verifierFile,releaseCheck:releaseCheck===''||truthy.has(releaseCheck),draftRounds:Number(rounds),draftRoundsThen:roundsThen as 'ask'|'design'}};
}
