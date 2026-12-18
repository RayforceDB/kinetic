import {gt,le,type Rdb} from './rdb';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';

// Signing in to the board with GitHub (HUB.md, The board). The GitHub App's
// user-to-server OAuth web flow, with a state bound to the browser by a cookie
// and PKCE (S256). The hub exchanges the code with the app's client secret,
// reads who signed in, revokes the user's token and keeps none of it: what it
// keeps is a server-side session, a random id in an HttpOnly, Secure,
// SameSite=Lax cookie (only its SHA-256 is stored) with a CSRF token the board
// sends back on every state-changing request. Permissions on repositories are
// asked with the App's installation token (access.ts), never the user's.

export const SESSION_COOKIE='__Host-kinetic-session';
export const LOGIN_COOKIE='__Host-kinetic-login';
export const CALLBACK_PATH='/auth/github/callback';
export const sessionMs=7*24*3600_000;
const loginMs=10*60_000,liveLogins=10_000;
const AUTHORIZE='https://github.com/login/oauth/authorize',TOKEN='https://github.com/login/oauth/access_token',API='https://api.github.com';

export type Session={id:string,account:number,login:string,csrf:string,expires_at:number};
export type WebUser={id:number,login:string,type:string,created_at:string};
export type WebAuthOptions={
 origin:string,
 clientId?:string,
 clientSecret?:string,     // web sign-in is off without it
 fetch?:typeof fetch,
 now?:()=>number,
 admit?:(user:WebUser)=>true|string,  // a reason when the account may not sign in
 operator?:(login:string)=>boolean,
 log?:(line:Record<string,unknown>)=>void,
 onLogout?:(sessionId:string)=>void,  // the stored id (a hash): close what it has open
};

const b64=(n:number)=>randomBytes(n).toString('base64url');
const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const same=(a:string,b:string)=>a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export const cookies=(req:Request)=>{
 const out=new Map<string,string>();
 for(const part of (req.headers.get('cookie')??'').split(';')){
  const i=part.indexOf('=');
  if(i>0)out.set(part.slice(0,i).trim(),part.slice(i+1).trim());
 }
 return out;
};
const cookie=(name:string,value:string,maxAge:number)=>`${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
// Where to go after signing in: a path on this hub, never another site.
export const safeReturn=(v:string|null)=>v&&v.length<=300&&/^\/(?![/\\])[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/.test(v)?v:'/';

export function webAuth(db:Rdb,options:WebAuthOptions){
 const now=options.now??Date.now,fetcher=options.fetch??fetch,log=options.log??(()=>{});
 const enabled=!!(options.clientId&&options.clientSecret);
 const plain=(status:number,headers:Record<string,string>={})=>new Response(null,{status,headers:{'cache-control':'no-store',...headers}});
 const redirect=(to:string,set:string[]=[])=>{
  const h=new Headers({location:to,'cache-control':'no-store','referrer-policy':'no-referrer'});
  for(const c of set)h.append('set-cookie',c);
  return new Response(null,{status:302,headers:h});
 };

 function lookup(req:Request):Session|null{
  const id=cookies(req).get(SESSION_COOKIE);
  if(!id||!/^[A-Za-z0-9_-]{43}$/.test(id))return null;
  const row=db.get<Session>('web_session',{id:sha(id),expires_at:gt(now())},{cols:['id','account','login','csrf','expires_at']});
  return row??null;
 }
 // A state-changing request from the board: same origin, a live session and its CSRF token.
 function verify(req:Request):Session|null{
  if(req.headers.get('origin')!==options.origin)return null;
  const s=lookup(req),token=req.headers.get('x-kinetic-csrf')??'';
  return s&&same(token,s.csrf)?s:null;
 }

 async function github(url:string,init:RequestInit){
  const r=await fetcher(url,{...init,redirect:'error',signal:AbortSignal.timeout(10000),
   headers:{Accept:'application/json','User-Agent':'kinetic-hub','X-GitHub-Api-Version':'2022-11-28',...init.headers}});
  const body=await r.json().catch(()=>null) as Record<string,unknown>|null;
  return {status:r.status,body:body??{}};
 }

 function start(url:URL):Response{
  if(!enabled)return Response.json({error:'web-sign-in-off'},{status:404,headers:{'cache-control':'no-store'}});
  db.delete('web_login',{expires_at:le(now())});
  if(db.count('web_login')>=liveLogins)return plain(503,{'retry-after':'60'});
  const state=b64(32),verifier=b64(48);
  db.insert('web_login',{state,verifier,return_to:safeReturn(url.searchParams.get('return')),expires_at:now()+loginMs});
  const challenge=createHash('sha256').update(verifier).digest('base64url');
  const q=new URLSearchParams({client_id:options.clientId!,redirect_uri:options.origin+CALLBACK_PATH,state,code_challenge:challenge,code_challenge_method:'S256',allow_signup:'false'});
  return redirect(`${AUTHORIZE}?${q}`,[cookie(LOGIN_COOKIE,state,loginMs/1000)]);
 }

 async function callback(req:Request,url:URL):Promise<Response>{
  const clear=cookie(LOGIN_COOKIE,'',0);
  const back=(why:string)=>redirect(`/?signin=${why}`,[clear]);
  if(!enabled)return back('off');
  const state=url.searchParams.get('state')??'',code=url.searchParams.get('code')??'';
  const bound=cookies(req).get(LOGIN_COOKIE)??'';
  if(!/^[A-Za-z0-9_-]{43}$/.test(state))return back('failed');
  const row=db.get<{verifier:string,return_to:string,expires_at:number}>('web_login',{state},{cols:['verifier','return_to','expires_at']});
  // A state is used once, by the browser that started it, within ten minutes.
  db.delete('web_login',{state});
  if(!row||row.expires_at<=now()||!same(bound,state))return back('failed');
  if(url.searchParams.get('error'))return back('denied');
  if(!/^[A-Za-z0-9_-]{1,512}$/.test(code))return back('failed');
  const token=await github(TOKEN,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},
   body:new URLSearchParams({client_id:options.clientId!,client_secret:options.clientSecret!,code,redirect_uri:options.origin+CALLBACK_PATH,code_verifier:row.verifier}).toString()});
  const access=token.body.access_token;
  if(token.status!==200||typeof access!=='string'||!/^[\x21-\x7e]{1,1024}$/.test(access)){
   log({level:'warn',job:'web-sign-in',error:String(token.body.error??token.status).slice(0,100)});
   return back('failed');
  }
  let user:{status:number,body:Record<string,unknown>};
  try{user=await github(API+'/user',{headers:{Authorization:`Bearer ${access}`}})}
  finally{void revoke(access)}
  const {id,login,type,created_at}=user.body;
  if(user.status!==200||!Number.isSafeInteger(id)||typeof login!=='string'||!/^[A-Za-z0-9-]{1,39}$/.test(login)||typeof type!=='string'||typeof created_at!=='string')return back('failed');
  const verdict=options.operator?.(login)?true:options.admit?.({id:id as number,login,type,created_at})??true;
  if(verdict!==true){log({level:'info',job:'web-sign-in',refused:verdict});return back('refused')}
  const sid=b64(32);
  db.delete('web_session',{expires_at:le(now())});
  db.insert('web_session',{id:sha(sid),account:id as number,login,csrf:b64(32),created_at:now(),expires_at:now()+sessionMs});
  return redirect(row.return_to,[clear,cookie(SESSION_COOKIE,sid,sessionMs/1000)]);
 }

 // The user's token is not needed past reading who they are.
 async function revoke(access:string){
  try{
   await fetcher(`${API}/applications/${options.clientId}/token`,{method:'DELETE',redirect:'error',signal:AbortSignal.timeout(10000),
    headers:{Accept:'application/vnd.github+json','User-Agent':'kinetic-hub','X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json',
     Authorization:'Basic '+Buffer.from(`${options.clientId}:${options.clientSecret}`).toString('base64')},body:JSON.stringify({access_token:access})});
  }catch{/* it expires on its own */}
 }

 function session(req:Request):Response{
  const s=lookup(req);
  const body=s?{signIn:enabled,user:{login:s.login,id:s.account,csrf:s.csrf,operator:!!options.operator?.(s.login),expires_at:s.expires_at}}:{signIn:enabled,user:null};
  return Response.json(body,{headers:{'cache-control':'no-store','x-content-type-options':'nosniff'}});
 }

 function logout(req:Request):Response{
  const s=verify(req);
  if(!s)return plain(403);
  db.delete('web_session',{id:s.id});
  options.onLogout?.(s.id);
  const h=new Headers({'cache-control':'no-store'});
  h.append('set-cookie',cookie(SESSION_COOKIE,'',0));
  return new Response(null,{status:204,headers:h});
 }

 return {
  enabled,lookup,verify,
  // Sessions of the board's WebSocket: only from a page on the hub's own origin.
  fromUpgrade:(req:Request)=>req.headers.get('origin')===options.origin?lookup(req):null,
  alive:(id:string)=>db.exists('web_session',{id,expires_at:gt(now())}),
  async handle(req:Request,path:string):Promise<Response|undefined>{
   const url=new URL(req.url);
   if(path==='/auth/github')return req.method==='GET'?start(url):plain(405);
   if(path===CALLBACK_PATH)return req.method==='GET'?callback(req,url):plain(405);
   if(path==='/auth/session')return req.method==='GET'?session(req):plain(405);
   if(path==='/auth/logout')return req.method==='POST'?logout(req):plain(405);
   return undefined;
  },
 };
}
export type WebAuth=ReturnType<typeof webAuth>;
