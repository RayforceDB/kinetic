import {test,expect,beforeEach,afterEach} from 'bun:test';
import {Rdb} from './rdb';
import {createHash} from 'node:crypto';
import {testHubs} from './testing';
import {safeReturn} from './web-auth';

const origin='https://hub.example.test';
const clientId='Iv23liEXAMPLE';
const clientSecret='s'.repeat(40);

const hubs=testHubs();
beforeEach(hubs.begin);
afterEach(async()=>{expect(await hubs.end()).toEqual([])});

// A fake GitHub for the OAuth web flow: it records what the hub sends and checks PKCE like GitHub does.
function fakeGitHub(user:Record<string,unknown>={id:42,login:'octo',type:'User',created_at:'2015-01-01T00:00:00Z'}){
 const calls:{url:string,method:string,body:string,auth:string|null}[]=[];
 let challenge='';
 const fetch=(async(input:string,init:RequestInit={})=>{
  const url=String(input),body=String(init.body??''),headers=new Headers(init.headers);
  calls.push({url,method:init.method??'GET',body,auth:headers.get('authorization')});
  if(url==='https://github.com/login/oauth/access_token'){
   const f=new URLSearchParams(body);
   const ok=f.get('client_id')===clientId&&f.get('client_secret')===clientSecret&&f.get('code')==='good-code'
    &&createHash('sha256').update(f.get('code_verifier')??'').digest('base64url')===challenge&&f.get('redirect_uri')===origin+'/auth/github/callback';
   return Response.json(ok?{access_token:'ghu_usertoken',token_type:'bearer'}:{error:'bad_verification_code'});
  }
  if(url==='https://api.github.com/user')return headers.get('authorization')==='Bearer ghu_usertoken'?Response.json(user):Response.json({message:'Bad credentials'},{status:401});
  if(url===`https://api.github.com/applications/${clientId}/token`)return new Response(null,{status:204});
  return Response.json({message:'Not Found'},{status:404});
 }) as unknown as typeof globalThis.fetch;
 return {fetch,calls,setChallenge:(c:string)=>{challenge=c}};
}

function setup(o:{secret?:string|null,user?:Record<string,unknown>,now?:()=>number,operators?:string[]}={}){
 const db=new Rdb();
 const gh=fakeGitHub(o.user);
 const hub=hubs.create({db,origin,verifier:'0'.repeat(64),log:()=>{},now:o.now,operators:o.operators,
  github:{clientId,...o.secret===null?{}:{clientSecret:o.secret??clientSecret},fetch:gh.fetch,policy:{minAgeDays:30}}});
 const send=async(path:string,init:RequestInit={})=>(await hub(new Request('http://127.0.0.1:8080'+path,init),'203.0.113.5'))!;
 return {db,gh,hub,send};
}
const cookieOf=(r:Response,name:string)=>r.headers.getSetCookie().find(c=>c.startsWith(name+'='));

async function signIn(s:ReturnType<typeof setup>,ret='/t/5'){
 const start=await s.send(`/auth/github?return=${encodeURIComponent(ret)}`);
 const to=new URL(start.headers.get('location')!);
 s.gh.setChallenge(to.searchParams.get('code_challenge')!);
 const login=cookieOf(start,'__Host-kinetic-login')!.split(';')[0]!;
 const back=await s.send(`/auth/github/callback?code=good-code&state=${to.searchParams.get('state')}`,{headers:{cookie:login}});
 return {start,to,login,back};
}

test('signing in: GitHub authorize with state and PKCE, the code exchanged with the client secret, a session cookie',async()=>{
 const s=setup();
 const {start,to,back}=await signIn(s);
 expect(start.status).toBe(302);
 expect(to.origin+to.pathname).toBe('https://github.com/login/oauth/authorize');
 expect(to.searchParams.get('client_id')).toBe(clientId);
 expect(to.searchParams.get('redirect_uri')).toBe(origin+'/auth/github/callback');
 expect(to.searchParams.get('code_challenge_method')).toBe('S256');
 expect(to.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
 expect(cookieOf(start,'__Host-kinetic-login')).toMatch(/; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
 expect(back.status).toBe(302);
 expect(back.headers.get('location')).toBe('/t/5');
 const session=cookieOf(back,'__Host-kinetic-session')!;
 expect(session).toMatch(/^__Host-kinetic-session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=604800; HttpOnly; Secure; SameSite=Lax$/);
 expect(cookieOf(back,'__Host-kinetic-login')).toContain('Max-Age=0');
 // Only a hash of the session id is stored, and no GitHub token at all.
 const sid=session.split(';')[0]!.split('=')[1]!;
 const row=s.db.get<{id:string,login:string,account:number}>('web_session',{},{cols:['id','login','account']})!;
 expect(row).toMatchObject({id:createHash('sha256').update(sid).digest('hex'),login:'octo',account:42});
 expect(JSON.stringify(s.db.find('web_session'))).not.toContain('ghu_usertoken');
 // The user's token was revoked once the hub knew who they are.
 const revoke=s.gh.calls.find(c=>c.method==='DELETE')!;
 expect(revoke.url).toBe(`https://api.github.com/applications/${clientId}/token`);
 expect(revoke.auth).toBe('Basic '+Buffer.from(`${clientId}:${clientSecret}`).toString('base64'));
 expect(JSON.parse(revoke.body)).toEqual({access_token:'ghu_usertoken'});
 // The board learns who it is and its CSRF token; without the cookie it is signed out.
 const me=await (await s.send('/auth/session',{headers:{cookie:session.split(';')[0]!}})).json() as any;
 expect(me).toMatchObject({signIn:true,user:{login:'octo',id:42,operator:false,csrf:expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)}});
 const anon=await s.send('/auth/session');
 expect(await anon.json()).toEqual({signIn:true,user:null});
 expect(anon.headers.get('cache-control')).toBe('no-store');
 expect(anon.headers.get('access-control-allow-origin')).toBeNull();
});

test('a state works once, only in the browser that started it, and only for ten minutes',async()=>{
 let t=1_700_000_000_000;
 const s=setup({now:()=>t});
 const start=async()=>{
  const r=await s.send('/auth/github');
  const to=new URL(r.headers.get('location')!);s.gh.setChallenge(to.searchParams.get('code_challenge')!);
  return {state:to.searchParams.get('state')!,cookie:cookieOf(r,'__Host-kinetic-login')!.split(';')[0]!};
 };
 const callback=(state:string,cookie?:string,code='good-code')=>s.send(`/auth/github/callback?code=${code}&state=${state}`,cookie?{headers:{cookie}}:{});
 const a=await start();
 // Another browser (no cookie, or another state's cookie) cannot finish it: login CSRF.
 expect((await callback(a.state)).headers.get('location')).toBe('/?signin=failed');
 const b=await start(),c=await start();
 expect((await callback(b.state,c.cookie)).headers.get('location')).toBe('/?signin=failed');
 expect((await callback(b.state,b.cookie)).headers.get('location')).toBe('/?signin=failed');   // spent by the failed try
 const d=await start();
 expect((await callback(d.state,d.cookie,'bad-code')).headers.get('location')).toBe('/?signin=failed');
 const e=await start();
 t+=11*60_000;
 expect((await callback(e.state,e.cookie)).headers.get('location')).toBe('/?signin=failed');
 const f=await start();
 const ok=await callback(f.state,f.cookie);
 expect(ok.headers.get('location')).toBe('/');
 expect((await callback(f.state,f.cookie)).headers.get('location')).toBe('/?signin=failed');   // replay
 expect((await s.send(`/auth/github/callback?error=access_denied&state=${(await start()).state}`)).headers.get('location')).toBe('/?signin=failed');
 const g=await start();
 expect((await s.send(`/auth/github/callback?error=access_denied&state=${g.state}`,{headers:{cookie:g.cookie}})).headers.get('location')).toBe('/?signin=denied');
 expect(s.db.count('web_session')).toBe(1);
});

test('the return path stays on the hub',()=>{
 expect(safeReturn('/p/octo/project')).toBe('/p/octo/project');
 for(const bad of ['//evil.example','https://evil.example','/\\evil.example','javascript:alert(1)','',null,'/'+'a'.repeat(400)])expect(safeReturn(bad)).toBe('/');
});

test('new accounts are refused unless they operate the hub, and sign-in is off without a client secret',async()=>{
 const young={id:7,login:'fresh',type:'User',created_at:new Date().toISOString()};
 expect((await signIn(setup({user:young}))).back.headers.get('location')).toBe('/?signin=refused');
 expect((await signIn(setup({user:{...young,type:'Bot'}}))).back.headers.get('location')).toBe('/?signin=refused');
 const op=setup({user:young,operators:['Fresh']});
 const {back}=await signIn(op);
 expect(back.headers.get('location')).toBe('/t/5');
 const me=await (await op.send('/auth/session',{headers:{cookie:cookieOf(back,'__Host-kinetic-session')!.split(';')[0]!}})).json() as any;
 expect(me.user).toMatchObject({login:'fresh',operator:true});
 const off=setup({secret:null});
 expect((await off.send('/auth/github')).status).toBe(404);
 expect(await (await off.send('/auth/session')).json()).toEqual({signIn:false,user:null});
});

test('signing out needs the same origin and the session\'s CSRF token, and ends the session',async()=>{
 const s=setup();
 const {back}=await signIn(s);
 const cookie=cookieOf(back,'__Host-kinetic-session')!.split(';')[0]!;
 const {user}=await (await s.send('/auth/session',{headers:{cookie}})).json() as any;
 const out=(headers:Record<string,string>)=>s.send('/auth/logout',{method:'POST',headers:{cookie,...headers}});
 expect((await out({origin,'x-kinetic-csrf':'wrong'})).status).toBe(403);
 expect((await out({origin:'https://evil.example','x-kinetic-csrf':user.csrf})).status).toBe(403);
 expect((await out({'x-kinetic-csrf':user.csrf})).status).toBe(403);
 expect((await s.send('/auth/logout',{headers:{cookie}})).status).toBe(405);
 const done=await out({origin,'x-kinetic-csrf':user.csrf});
 expect(done.status).toBe(204);
 expect(cookieOf(done,'__Host-kinetic-session')).toContain('Max-Age=0');
 expect(await (await s.send('/auth/session',{headers:{cookie}})).json()).toEqual({signIn:true,user:null});
 expect(s.db.count('web_session')).toBe(0);
});

test('sessions expire',async()=>{
 let t=1_700_000_000_000;
 const s=setup({now:()=>t,user:{id:42,login:'octo',type:'User',created_at:'2015-01-01T00:00:00Z'}});
 const {back}=await signIn(s);
 const cookie=cookieOf(back,'__Host-kinetic-session')!.split(';')[0]!;
 expect((await (await s.send('/auth/session',{headers:{cookie}})).json() as any).user.login).toBe('octo');
 t+=7*24*3600_000+1;
 expect((await (await s.send('/auth/session',{headers:{cookie}})).json() as any).user).toBeNull();
});
