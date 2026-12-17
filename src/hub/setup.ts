import {ITEM_EVENTS} from './item-events';
import {accessSync,constants,existsSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {dirname,join} from 'node:path';
import {appJwt,rsaKey,API,API_VERSION} from './github-app';
import {envName,formatEnvFile,label,resolve,type Raw,type Setting} from './config';
import {checkOrigin} from './origin';
import {Database} from 'bun:sqlite';
import {askHub,dataPaths,hasGeneration} from './database';
import {schemaVersion,userVersion} from './schema';
import {Rdb} from './rdb';
import {extraRoles} from './catalog';

// `kinetic-hub init` writes a hub's env file; `kinetic-hub check` validates
// one before the hub starts on it.

export const DEFAULT_CONFIG='/etc/kinetic-hub/hub.env';
export const DEFAULT_DB='/var/lib/kinetic-hub/hub.db';
// Repository permissions the app needs, and nothing more. Checks and commit statuses are read so the
// the lead hears how pull requests' checks end.
export const APP_PERMISSIONS:Record<string,string>={metadata:'read',contents:'write',issues:'write',pull_requests:'write',checks:'read',statuses:'read'};
// Permissions the app may have for more: actions: read gives a fix round for a red pipeline the failed jobs' logs
// (pull-rounds.ts); without it the round gets the checks' summaries.
export const APP_OPTIONAL_PERMISSIONS:Record<string,string>={actions:'read'};
// Webhook events the app must subscribe to; installation events always arrive. Tasks come from issues
// and pull_request; the lead sees all of them (item-events.ts).
export const APP_EVENTS:string[]=ITEM_EVENTS;

export type Ask=(question:string,fallback?:string)=>Promise<string|null>;   // null at end of input
const errno=(e:unknown)=>(e as NodeJS.ErrnoException).code??(e as Error).message;

export type InitOptions={path:string,force?:boolean,given:Map<string,string>,ask:Ask,out:(line:string)=>void};

export async function init({path,force,given,ask,out}:InitOptions):Promise<number>{
 if(existsSync(path)&&!force){
  out(`${path} already exists. Pass --force to replace it; that also replaces the operator password.`);
  return 2;
 }
 try{mkdirSync(dirname(path),{recursive:true,mode:0o700});accessSync(dirname(path),constants.W_OK)}
 catch(e){out(`Cannot write to ${dirname(path)} (${errno(e)}). Create it for the hub's user first, for example: sudo install -d -o kinetic-hub -m 700 ${dirname(path)}`);return 2}

 // A value from a flag, or asked until valid. Blank is allowed when `optional`.
 async function field(name:Setting,question:string,check:(v:string)=>string|null,fallback?:string,optional=false):Promise<string|null>{
  if(given.has(name)){
   const v=given.get(name)!,problem=v||!optional?check(v):null;
   if(problem){out(`--${name}: ${problem}`);return null}
   return v;
  }
  for(;;){
   const v=await ask(question,fallback);
   if(v===null)return null;
   const answer=v.trim()||fallback||'';
   if(!answer&&optional)return '';
   const problem=check(answer);
   if(!problem)return answer;
   out(`  ${problem}`);
  }
 }
 const origin=await field('origin','Public https origin of this hub (for example https://kinetic.example.org)',v=>{
  try{checkOrigin(v);return null}catch{return 'Expected a bare https origin, such as https://kinetic.example.org'}});
 if(origin===null)return 2;
 out('GitHub App settings are under Settings > Developer settings > GitHub Apps; HUB.md explains how to create the app.');
 const clientId=await field('github-client-id','GitHub App client ID, starts with Iv (blank: operator approves every node)',
  v=>/^[A-Za-z0-9._-]{8,64}$/.test(v)?null:'A client ID looks like Iv23liEXAMPLE.',undefined,true);
 if(clientId===null)return 2;
 let clientSecret='';
 if(clientId){
  const v=await field('github-client-secret','GitHub App client secret, for signing in to the board (blank: the board is read-only)',
   v=>/^[A-Za-z0-9_-]{20,128}$/.test(v)?null:'Generate one under "Client secrets" in the app settings; it is 40 hex characters.',undefined,true);
  if(v===null)return 2;
  clientSecret=v;
 }
 const operators=await field('operators','GitHub logins of the hub\'s operators, comma-separated (blank: none)',
  v=>v.split(',').map(l=>l.trim().replace(/^@/,'')).filter(Boolean).every(l=>/^[A-Za-z0-9-]{1,39}$/.test(l))?null:'Logins are letters, digits and dashes.',undefined,true);
 if(operators===null)return 2;
 const appId=await field('github-app-id','GitHub App numeric App ID (blank: no project intake)',
  v=>/^[1-9]\d{0,15}$/.test(v)?null:'The App ID is a number, shown at the top of the app settings page.',undefined,true);
 if(appId===null)return 2;
 let keyPath='';
 if(appId){
  const key=await field('github-app-key','Path of the app private key (.pem)',v=>{
   try{rsaKey(readFileSync(v,'utf8'));return null}
   catch(e){return e instanceof Error&&e.message.startsWith('GitHub App')?`${v} is not an RSA private key.`:`Cannot read ${v} (${errno(e)}).`}
  },join(dirname(path),'github-app.pem'));
  if(key===null)return 2;
  keyPath=key;
 }
 const webhookSecret=given.get('github-webhook-secret')||randomBytes(24).toString('hex');
 const password=randomBytes(32).toString('hex');
 const verifier=createHash('sha256').update(password).digest('hex');
 const values:[string,string][]=[
  [envName('origin'),origin],
  [envName('db'),given.get('db')||DEFAULT_DB],
  [envName('listen'),given.get('listen')||'127.0.0.1:8080'],
  [envName('trust-proxy'),given.get('trust-proxy')??'true'],
  ...(clientId?[[envName('github-client-id'),clientId] as [string,string]]:[]),
  ...(clientSecret?[[envName('github-client-secret'),clientSecret] as [string,string]]:[]),
  ...(operators?[[envName('operators'),operators.split(',').map(l=>l.trim().replace(/^@/,'')).filter(Boolean).join(',')] as [string,string]]:[]),
  ...(appId?[[envName('github-app-id'),appId],[envName('github-app-key'),keyPath],[envName('github-webhook-secret'),webhookSecret]] as [string,string][]:[]),
  [envName('operator-verifier'),verifier],
 ];
 const text=formatEnvFile([
  `Kinetic hub settings, written by kinetic-hub init on ${new Date().toISOString().slice(0,10)}.`,
  'Every variable can also be given as a flag: KINETIC_HUB_SOME_NAME is --some-name.',
  'KINETIC_HUB_OPERATOR_VERIFIER is the SHA-256 of the operator password; to change',
  'the password, run kinetic-hub init --force again. See HUB.md for every setting.',
 ],values);
 const partial=`${path}.partial-${randomBytes(4).toString('hex')}`;
 try{writeFileSync(partial,text,{mode:0o600,flag:'wx'});renameSync(partial,path)}
 catch(e){rmSync(partial,{force:true});out(`Cannot write ${path} (${errno(e)}).`);return 2}
 out('');
 out(`Wrote ${path} (mode 600).`);
 out('');
 out('Operator password. It is shown only now; store it in a password manager:');
 out(`  ${password}`);
 out(`Sign in at ${origin}/pair as "kinetic" with it to approve nodes by hand.`);
 if(appId){
  out('');
  out('In the GitHub App settings, set the webhook URL and secret:');
  out(`  Webhook URL:    ${origin}/github/webhook`);
  out(`  Webhook secret: ${webhookSecret}`);
  out('  Subscribe to the events "Issues", "Issue comment", "Pull request", "Pull request review",');
  out('  "Check suite" and "Status".');
 }
 if(clientSecret){
  out('');
  out('For signing in to the board, add this Redirect URI in the app settings (Identifying and authorizing users):');
  out(`  ${origin}/auth/github/callback`);
 }
 out('');
 out('Next:');
 out(`  1. kinetic-hub check --config=${path}  (Docker: docker compose run --rm hub check)`);
 out('  2. Start the hub: systemctl enable --now kinetic-hub, or docker compose up -d.');
 out(`  3. Open ${origin}/healthz; it answers {"ok":true}.`);
 return 0;
}

export type CheckOptions={fetch?:typeof fetch,offline?:boolean,now?:()=>number,out:(line:string)=>void};

// Validates settings, files, the database and, unless offline, the GitHub
// credentials. Returns 0 when nothing failed.
export async function check(raw:Raw,gatherErrors:string[],{fetch:fetcher=fetch,offline,now=Date.now,out}:CheckOptions):Promise<number>{
 let failed=0;
 const ok=(m:string)=>out(`ok    ${m}`),warn=(m:string)=>out(`warn  ${m}`),fail=(m:string)=>{failed++;out(`FAIL  ${m}`)};
 const file=raw.values.get('config');
 if(file&&!gatherErrors.some(e=>e.includes(`config ${file} `)||e.includes(`Config ${file} `)))ok(`config ${file}`);
 for(const e of gatherErrors)fail(e);
 const {config,errors}=resolve(raw);
 for(const e of errors)fail(e);
 if(!config){out(`${failed} problem${failed===1?'':'s'}.`);return 1}
 ok(`origin ${config.origin}`);
 ok(`listen ${config.hostname}:${config.port}${config.tls?' with TLS':config.trustProxy?' behind a trusted proxy':''}`);
 if(!config.tls&&!config.trustProxy&&!['127.0.0.1','::1','localhost'].includes(config.hostname))
  warn('Listening without TLS and without trust-proxy; put a TLS-terminating proxy in front and set KINETIC_HUB_TRUST_PROXY=true.');
 if(config.verifier)ok('operator verifier set');
 else fail(`No operator verifier: set ${envName('operator-verifier')} or ${envName('operator-verifier-file')} (kinetic-hub init writes one).`);
 for(const [what,file] of config.tls?[['TLS certificate',config.tls.cert],['TLS key',config.tls.key]]:[]){
  try{readFileSync(file!,'utf8');ok(`${what} ${file}`)}catch(e){fail(`Cannot read ${what} ${file} (${errno(e)}).`)}
 }

 // The database: a directory the hub can write, and not held by another process.
 const paths=dataPaths(config.db);
 const running=existsSync(paths.socket)&&!!(await askHub(paths.socket,{command:'waiting',rest:[],flags:[]},5000).catch(()=>null));
 if(running)ok(`database ${paths.dir}, in use by the running hub`);
 else if(!hasGeneration(paths.dir)){
  const parent=dirname(paths.dir);
  try{
   accessSync(parent,constants.W_OK);
   if(paths.legacy&&existsSync(paths.legacy)){
    // A SQLite hub's file, imported at start: one this hub's importer knows.
    const old=new Database(paths.legacy,{readonly:true});
    try{
     const v=userVersion(old);
     if(v>schemaVersion)fail(`Database schema version ${v} is newer than this hub supports (${schemaVersion}); upgrade kinetic-hub.`);
     else ok(`database ${paths.dir} will be made at start from ${paths.legacy}, schema version ${v} (the file is kept)`);
    }finally{old.close()}
   }else ok(`database ${paths.dir} will be created at start`);
  }catch(e){
   // systemd's StateDirectory= creates the directory when the service first starts.
   if(errno(e)==='ENOENT')warn(`${parent} does not exist yet. systemd creates it at first start; otherwise create it, writable by the hub's user.`);
   else fail(`Cannot create the database: ${parent} is not writable (${errno(e)}).`);
  }
 }else{
  let db:Rdb|null=null;
  try{
   db=new Rdb({dir:paths.dir});
   ok(`database ${paths.dir}`);
   // Hub-wide roles outside the catalog (catalog.ts): candidates to remove once their tasks ended.
   const extra=extraRoles(db);
   for(const r of extra)warn(`role ${r.name} is not in Kinetic's catalog${r.superseded_by?`: superseded by ${r.superseded_by}`:''}. Roles are lasting ways of working; what one task needs goes in its instructions. Remove it once its tasks ended (kinetic-hub role rm ${r.name}).`);
   if(!extra.length)ok('hub-wide roles: the catalog\'s');
  }catch(e){fail(`Cannot open the database ${paths.dir} (${(e as Error).message}). Run check as the hub's user.`)}
  finally{db?.close()}
 }

 let appKey:string|null=null;
 if(config.githubApp){
  try{appKey=readFileSync(config.githubApp.keyPath,'utf8');rsaKey(appKey);ok(`GitHub App key ${config.githubApp.keyPath}`)}
  catch(e){appKey=null;fail(e instanceof Error&&e.message.startsWith('GitHub App')?`${label(raw,'github-app-key')}: ${config.githubApp.keyPath} is not a PEM RSA private key.`:`Cannot read ${label(raw,'github-app-key')} ${config.githubApp.keyPath} (${errno(e)}).`)}
 if(config.webhookSecret)ok('GitHub webhook secret set');
  else fail(`No ${envName('github-webhook-secret')}: GitHub webhooks would be refused, so the hub would not hear of pushes, reviews, checks or closed items.`);
 }else warn('No GitHub App ID and key: projects cannot join and results are not posted.');
 if(!config.github)warn('No GitHub client ID: nodes pair only when the operator approves them at /pair.');
 if(config.github?.clientSecret)ok(`board sign-in with GitHub; the app's Redirect URI must be ${config.origin}/auth/github/callback`);
 else warn(`No ${envName('github-client-secret')}: nobody can sign in to the board, so it is read-only and approvals are decided with kinetic-hub approve.`);
 if(config.operators.size)ok(`operators ${[...config.operators].join(', ')}`);

 if(offline){out(failed?`${failed} problem${failed===1?'':'s'}.`:'Configuration is valid (GitHub not contacted).');return failed?1:0}
 const github=async(url:string,init:RequestInit={})=>{
  const r=await fetcher(url,{...init,redirect:'error',signal:AbortSignal.timeout(10000),
   headers:{Accept:'application/json','User-Agent':'kinetic-hub','X-GitHub-Api-Version':API_VERSION,...init.headers}});
  return {status:r.status,body:(await r.json().catch(()=>null) as Record<string,any>|null)??{}};
 };
 if(config.githubApp&&appKey){
  try{
   const {status,body}=await github(`${API}/app`,{headers:{Authorization:`Bearer ${appJwt(config.githubApp.appId,appKey,now())}`}});
   if(status===200){
    ok(`GitHub App "${body.name}" (${body.html_url}), installed on ${body.installations_count??'?'} account(s)`);
    if(config.github&&body.client_id&&body.client_id!==config.github.clientId)
     fail(`${label(raw,'github-client-id')} is ${config.github.clientId}, but App ID ${config.githubApp.appId} has client ID ${body.client_id}.`);
    const granted:Record<string,string>=body.permissions??{};
    const wrong=Object.entries(APP_PERMISSIONS).filter(([p,v])=>granted[p]!==v).map(([p,v])=>`${p}: ${v}`);
    const extra=Object.keys(granted).filter(p=>!(p in APP_PERMISSIONS)&&granted[p]!==APP_OPTIONAL_PERMISSIONS[p]);
    if(wrong.length)warn(`The app should have ${wrong.join(', ')} (it has ${JSON.stringify(granted)}).`);
    if(extra.length)warn(`The app has permissions Kinetic does not use: ${extra.join(', ')}. Remove them.`);
    const events:string[]=Array.isArray(body.events)?body.events:[];
    const missing=APP_EVENTS.filter(e=>!events.includes(e));
    if(missing.length)fail(`The app does not subscribe to the webhook events ${missing.join(', ')}; check them under "Subscribe to events".`);
   }else if(status===401)fail(`GitHub rejected App ID ${config.githubApp.appId} with this key. Check the App ID and that the key belongs to this app and is not revoked.`);
   else fail(`GitHub answered ${status} for the app.`);
  }catch(e){warn(`Could not reach GitHub to check the app (${(e as Error).message}).`)}
 }
 if(config.github){
  try{
   const {status,body}=await github('https://github.com/login/device/code',{method:'POST',
    headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:config.github.clientId}).toString()});
   if(status===200&&typeof body.device_code==='string')ok('GitHub sign-in: Device Flow is enabled for the client ID');
   else if(body.error==='device_flow_disabled')fail('Device Flow is off. Check "Enable Device Flow" in the app settings.');
   else fail(`GitHub does not accept client ID ${config.github.clientId} (${body.error??status}).`);
  }catch(e){warn(`Could not reach GitHub to check sign-in (${(e as Error).message}).`)}
 }
 if(config.github?.clientSecret){
  // Checking a made-up token: GitHub answers 404 when the client ID and secret are right, 401 when not.
  try{
   const {status}=await github(`${API}/applications/${config.github.clientId}/token`,{method:'POST',
    headers:{Authorization:'Basic '+Buffer.from(`${config.github.clientId}:${config.github.clientSecret}`).toString('base64'),'Content-Type':'application/json'},
    body:JSON.stringify({access_token:'ghu_'+'0'.repeat(36)})});
   if(status===404||status===422)ok('GitHub accepts the client secret');
   else if(status===401)fail(`GitHub rejects ${label(raw,'github-client-secret')} for client ID ${config.github.clientId}; generate a new client secret in the app settings.`);
   else warn(`GitHub answered ${status} when checking the client secret.`);
  }catch(e){warn(`Could not reach GitHub to check the client secret (${(e as Error).message}).`)}
 }
 out(failed?`${failed} problem${failed===1?'':'s'}.`:'Configuration is valid.');
 return failed?1:0;
}
