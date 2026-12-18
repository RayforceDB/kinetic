import {le,ne,type Rdb} from './rdb';
import {createPublicKey} from 'node:crypto';
import {mediaType,readText} from './http';

// Pairing by GitHub sign-in. The hub runs GitHub's device flow, so no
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

export function githubPairing(db:Rdb,options:Options){
 if(!/^[A-Za-z0-9._-]{8,64}$/.test(options.clientId))throw Error('GitHub client ID required');
 const fetcher=options.fetch??fetch,now=options.now??Date.now,policy=options.policy??{};
 const github=async(url:string,init:RequestInit)=>{
  const r=await fetcher(url,{...init,redirect:'error',signal:AbortSignal.timeout(10000),
   headers:{Accept:'application/json','User-Agent':'kinetic-hub',...init.headers}});
  const body=await r.json().catch(()=>null) as Record<string,unknown>|null;
  return {status:r.status,body:body??{}};
 };
 const form=(fields:Record<string,string>)=>({method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields).toString()});

 const approvedLogin=(key:string)=>db.get<{github_login:string|null}>('device_pair_keys',{public_key:key},{cols:['github_login']});
 // One GitHub exchange per code at a time: a device code can be redeemed once.
 const inflight=new Map<string,Promise<Response>>();

 async function request(key:string,name:string){
  db.delete('github_pair_requests',{expires_at:le(now())});
  const live=db.count('github_pair_requests',{public_key:ne(key)});
  if(live>=liveLimit)return reply({error:'unavailable'},503);
  const {status,body}=await github('https://github.com/login/device/code',form({client_id:options.clientId}));
  const {device_code,user_code,expires_in,interval}=body;
  if(status!==200||typeof device_code!=='string'||typeof user_code!=='string'||!/^[A-Z0-9-]{6,24}$/.test(user_code)||
     !Number.isSafeInteger(expires_in)||!Number.isSafeInteger(interval))return reply({error:'unavailable'},503);
  const t=now();
  // One request per key: a key's new request takes the place of its earlier one.
  const row={code:user_code,name,device_code,expires_at:t+(expires_in as number)*1000,interval_ms:(interval as number)*1000,next_poll:t+(interval as number)*1000};
  db.tx(()=>{
   if(db.exists('github_pair_requests',{public_key:key}))db.update('github_pair_requests',{public_key:key},row);
   else db.insert('github_pair_requests',{...row,public_key:key});
  });
  return reply({code:user_code,method:'github',verify:DEVICE_URL});
 }

 async function advance(key:string,code:string):Promise<Response>{
  const row=db.get<{device_code:string,name:string,expires_at:number,interval_ms:number,next_poll:number}>(
   'github_pair_requests',{code,public_key:key},{cols:['device_code','name','expires_at','interval_ms','next_poll']});
  if(!row||row.expires_at<=now())return reply({state:'expired'});
  if(now()<row.next_poll)return reply({state:'pending'});
  const token=await github('https://github.com/login/oauth/access_token',
   form({client_id:options.clientId,device_code:row.device_code,grant_type:'urn:ietf:params:oauth:grant-type:device_code'}));
  const error=token.body.error,access=token.body.access_token;
  if(typeof access!=='string'){
   if(error==='authorization_pending'||error==='slow_down'){
    const interval=error==='slow_down'?Math.max(row.interval_ms+5000,Number(token.body.interval)*1000||0):row.interval_ms;
    db.update('github_pair_requests',{code},{interval_ms:interval,next_poll:now()+interval});
    return reply({state:'pending'});
   }
   db.delete('github_pair_requests',{code});
   return reply({state:error==='access_denied'?'denied':'expired'});
  }
  const user=await github('https://api.github.com/user',{headers:{Authorization:`Bearer ${access}`,'X-GitHub-Api-Version':'2022-11-28'}});
  const {id,login,type,created_at}=user.body;
  // The request is spent either way; the token is dropped here.
  db.delete('github_pair_requests',{code});
  if(user.status!==200||!Number.isSafeInteger(id)||typeof login!=='string'||!/^[A-Za-z0-9-]{1,39}$/.test(login)||
     typeof type!=='string'||typeof created_at!=='string')return reply({error:'unavailable'},503);
  const verdict=admits({id:id as number,login,type,created_at},policy,now());
  if(verdict!==true)return reply({state:'refused',reason:verdict});
  db.upsert('device_pair_keys',{public_key:key,name:row.name,approved_at:now(),github_id:id as number,github_login:login});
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
