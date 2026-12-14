import type {Database} from 'bun:sqlite';
import {createPublicKey} from 'node:crypto';
import {mediaType,readText} from './http';

// Pairing by GitHub sign-in. The coordinator runs GitHub's device flow, so no
// client secret ships with nodes. Each node poll of /pair/status advances the
// flow; once the contributor signs in, the device key is bound to their GitHub
// account and the user token is discarded. The account is how a contributor
// is recognized and credited.

export const DEVICE_URL='https://github.com/login/device';
export type GitHubUser={id:number,login:string,type:string,created_at:string};
export type Policy={minAgeDays?:number,allow?:ReadonlySet<string>};
export type Options={clientId:string,fetch?:typeof fetch,now?:()=>number,policy?:Policy};

const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
const reply=(value:unknown,status=200)=>Response.json(value,{status,headers});
const liveLimit=1000;

function publicKey(value:unknown):string|null{
 if(typeof value!=='string'||value.length!==60)return null;
 const der=Buffer.from(value,'base64');
 if(der.length!==44||der.toString('base64')!==value)return null;
 try{
  const key=createPublicKey({key:der,format:'der',type:'spki'});
  return key.asymmetricKeyType==='ed25519'?value:null;
 }catch{return null}
}

// Whether policy admits this account, or why not.
export function admits(user:GitHubUser,policy:Policy,now:number):true|string{
 if(user.type!=='User')return 'not-a-user';
 if(policy.allow&&!policy.allow.has(user.login.toLowerCase()))return 'not-allowed';
 const age=(now-Date.parse(user.created_at))/86400000;
 if(policy.minAgeDays&&!(age>=policy.minAgeDays))return 'account-too-new';
 return true;
}

export function githubPairing(db:Database,options:Options){
 if(!/^[A-Za-z0-9._-]{8,64}$/.test(options.clientId))throw Error('GitHub client ID required');
 const fetcher=options.fetch??fetch,now=options.now??Date.now,policy=options.policy??{};
 db.exec(`
  CREATE TABLE IF NOT EXISTS device_pair_keys (public_key TEXT PRIMARY KEY NOT NULL);
  CREATE TABLE IF NOT EXISTS github_pair_requests (
   code TEXT PRIMARY KEY NOT NULL,
   public_key TEXT NOT NULL UNIQUE,
   name TEXT NOT NULL,
   device_code TEXT NOT NULL,
   expires_at INTEGER NOT NULL,
   interval_ms INTEGER NOT NULL,
   next_poll INTEGER NOT NULL
  ) STRICT;
 `);
 const columns=new Set(db.query<{name:string},[]>("SELECT name FROM pragma_table_info('device_pair_keys')").all().map(c=>c.name));
 for(const [column,type] of [['name','TEXT'],['approved_at','INTEGER'],['github_id','INTEGER'],['github_login','TEXT']])
  if(!columns.has(column))db.run(`ALTER TABLE device_pair_keys ADD COLUMN ${column} ${type}`);
 db.run('CREATE INDEX IF NOT EXISTS device_pair_keys_github ON device_pair_keys (github_id)');

 const github=async(url:string,init:RequestInit)=>{
  const r=await fetcher(url,{...init,redirect:'error',signal:AbortSignal.timeout(10000),
   headers:{Accept:'application/json','User-Agent':'kinetic-coordinator',...init.headers}});
  const body=await r.json().catch(()=>null) as Record<string,unknown>|null;
  return {status:r.status,body:body??{}};
 };
 const form=(fields:Record<string,string>)=>({method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields).toString()});

 const approvedLogin=(key:string)=>db.query<{github_login:string|null},[string]>('SELECT github_login FROM device_pair_keys WHERE public_key=?').get(key);
 // One GitHub exchange per code at a time: a device code can be redeemed once.
 const inflight=new Map<string,Promise<Response>>();

 async function request(key:string,name:string){
  db.run('DELETE FROM github_pair_requests WHERE expires_at<=?',[now()]);
  const live=db.query<{n:number},[string]>('SELECT COUNT(*) AS n FROM github_pair_requests WHERE public_key<>?').get(key)!.n;
  if(live>=liveLimit)return reply({error:'unavailable'},503);
  const {status,body}=await github('https://github.com/login/device/code',form({client_id:options.clientId}));
  const {device_code,user_code,expires_in,interval}=body;
  if(status!==200||typeof device_code!=='string'||typeof user_code!=='string'||!/^[A-Z0-9-]{6,24}$/.test(user_code)||
     !Number.isSafeInteger(expires_in)||!Number.isSafeInteger(interval))return reply({error:'unavailable'},503);
  const t=now();
  db.run(`INSERT INTO github_pair_requests VALUES (?,?,?,?,?,?,?)
   ON CONFLICT (public_key) DO UPDATE SET code=excluded.code,name=excluded.name,device_code=excluded.device_code,
   expires_at=excluded.expires_at,interval_ms=excluded.interval_ms,next_poll=excluded.next_poll`,
   [user_code,key,name,device_code,t+(expires_in as number)*1000,(interval as number)*1000,t+(interval as number)*1000]);
  return reply({code:user_code,method:'github',verify:DEVICE_URL});
 }

 async function advance(key:string,code:string):Promise<Response>{
  const row=db.query<{device_code:string,name:string,expires_at:number,interval_ms:number,next_poll:number},[string,string]>(
   'SELECT device_code,name,expires_at,interval_ms,next_poll FROM github_pair_requests WHERE code=? AND public_key=?').get(code,key);
  if(!row||row.expires_at<=now())return reply({state:'expired'});
  if(now()<row.next_poll)return reply({state:'pending'});
  const token=await github('https://github.com/login/oauth/access_token',
   form({client_id:options.clientId,device_code:row.device_code,grant_type:'urn:ietf:params:oauth:grant-type:device_code'}));
  const error=token.body.error,access=token.body.access_token;
  if(typeof access!=='string'){
   if(error==='authorization_pending'||error==='slow_down'){
    const interval=error==='slow_down'?Math.max(row.interval_ms+5000,Number(token.body.interval)*1000||0):row.interval_ms;
    db.run('UPDATE github_pair_requests SET interval_ms=?,next_poll=? WHERE code=?',[interval,now()+interval,code]);
    return reply({state:'pending'});
   }
   db.run('DELETE FROM github_pair_requests WHERE code=?',[code]);
   return reply({state:error==='access_denied'?'denied':'expired'});
  }
  const user=await github('https://api.github.com/user',{headers:{Authorization:`Bearer ${access}`,'X-GitHub-Api-Version':'2022-11-28'}});
  const {id,login,type,created_at}=user.body;
  // The request is spent either way; the token is dropped here.
  db.run('DELETE FROM github_pair_requests WHERE code=?',[code]);
  if(user.status!==200||!Number.isSafeInteger(id)||typeof login!=='string'||!/^[A-Za-z0-9-]{1,39}$/.test(login)||
     typeof type!=='string'||typeof created_at!=='string')return reply({error:'unavailable'},503);
  const verdict=admits({id:id as number,login,type,created_at},policy,now());
  if(verdict!==true)return reply({state:'refused',reason:verdict});
  db.run(`INSERT INTO device_pair_keys (public_key,name,approved_at,github_id,github_login) VALUES (?,?,?,?,?)
   ON CONFLICT (public_key) DO UPDATE SET name=excluded.name,approved_at=excluded.approved_at,
   github_id=excluded.github_id,github_login=excluded.github_login`,[key,row.name,now(),id as number,login]);
  return reply({state:'approved',login});
 }

 return async(req:Request):Promise<Response>=>{
  const url=new URL(req.url);
  if(url.protocol!=='https:')return reply({error:'denied'},403);
  if(url.pathname!=='/pair/request'&&url.pathname!=='/pair/status')return reply({error:'not-found'},404);
  if(req.method!=='POST')return reply({error:'method'},405);
  if(mediaType(req)!=='application/json')return reply({error:'denied'},415);
  let data:Record<string,unknown>;
  try{data=JSON.parse((await readText(req,4096))??'')}catch{return reply({error:'denied'},400)}
  const key=publicKey(data?.publicKey);
  if(!key)return reply({error:'denied'},400);
  if(url.pathname==='/pair/request'){
   const name=typeof data.name==='string'?data.name.trim():'';
   if(!name||name.length>100||/[\u0000-\u001f\u007f]/.test(name))return reply({error:'denied'},400);
   return request(key,name);
  }
  const code=typeof data.code==='string'?data.code:'';
  if(!/^[A-Z0-9-]{6,24}$/.test(code))return reply({error:'denied'},400);
  const approved=approvedLogin(key);
  if(approved)return reply(approved.github_login?{state:'approved',login:approved.github_login}:{state:'approved'});
  const id=`${key} ${code}`;
  let pending=inflight.get(id);
  if(!pending){pending=advance(key,code).finally(()=>inflight.delete(id));inflight.set(id,pending)}
  return (await pending).clone() as Response;
 };
}
