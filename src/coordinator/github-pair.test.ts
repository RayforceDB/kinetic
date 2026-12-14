import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {generateKeyPairSync} from 'node:crypto';
import {DEVICE_URL,githubPairing,type Policy} from './github-pair';

const origin='https://kinetic.example.test';
const newKey=()=>generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64');
const TOKEN='ghu_secret_user_token';
const DEVICE='device-code-never-leaves-the-coordinator';

function fakeGitHub(){
 const calls:string[]=[];
 let grant:Record<string,unknown>={error:'authorization_pending'};
 let user:Record<string,unknown>={id:42,login:'octo-cat',type:'User',created_at:'2015-01-01T00:00:00Z'};
 let gate:Promise<void>=Promise.resolve();
 const fetch:typeof globalThis.fetch=(async(url:string,init:RequestInit)=>{
  calls.push(String(url).replace('https://',''));
  if(url==='https://github.com/login/device/code')
   return Response.json({device_code:DEVICE,user_code:'WDJB-MJHT',verification_uri:DEVICE_URL,expires_in:900,interval:5});
  if(url==='https://github.com/login/oauth/access_token'){
   expect(String(init.body)).toContain(DEVICE);
   await gate;
   return Response.json(grant);
  }
  if(url==='https://api.github.com/user'){
   expect((init.headers as Record<string,string>).Authorization).toBe(`Bearer ${TOKEN}`);
   return Response.json(user);
  }
  throw Error('unexpected '+url);
 }) as unknown as typeof globalThis.fetch;
 return {fetch,calls,set grant(g:Record<string,unknown>){grant=g},set user(u:Record<string,unknown>){user=u},set gate(g:Promise<void>){gate=g}};
}

function setup(policy?:Policy){
 const db=new Database(':memory:');let t=1_000_000_000_000;
 const gh=fakeGitHub();
 const handle=githubPairing(db,{clientId:'Iv1.0123456789abcdef',fetch:gh.fetch,now:()=>t,policy});
 const post=async(path:string,body:object)=>{
  const r=await handle(new Request(origin+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}));
  return {status:r.status,body:await r.json() as any};
 };
 return {db,gh,post,advance:(ms:number)=>{t+=ms}};
}

test('a contributor pairs by signing in with GitHub, and the token is never kept',async()=>{
 const {db,gh,post,advance}=setup();const key=newKey();
 const issued=await post('/pair/request',{publicKey:key,name:'laptop'});
 expect(issued).toEqual({status:200,body:{code:'WDJB-MJHT',method:'github',verify:DEVICE_URL}});
 const status=()=>post('/pair/status',{publicKey:key,code:'WDJB-MJHT'});
 // Before GitHub's interval no exchange is attempted.
 expect((await status()).body).toEqual({state:'pending'});
 expect(gh.calls.filter(c=>c.includes('access_token'))).toHaveLength(0);
 advance(5000);
 expect((await status()).body).toEqual({state:'pending'});
 // slow_down lengthens the interval.
 gh.grant={error:'slow_down',interval:10};advance(5000);
 expect((await status()).body).toEqual({state:'pending'});
 gh.grant={access_token:TOKEN};advance(5000);
 expect((await status()).body).toEqual({state:'pending'});
 advance(5000);
 expect(await status()).toEqual({status:200,body:{state:'approved',login:'octo-cat'}});
 expect(db.query('SELECT name,github_id,github_login FROM device_pair_keys WHERE public_key=?').get(key))
  .toEqual({name:'laptop',github_id:42,github_login:'octo-cat'});
 // Approved keys answer from the database alone.
 const before=gh.calls.length;
 expect((await status()).body).toEqual({state:'approved',login:'octo-cat'});
 expect(gh.calls.length).toBe(before);
 const dump=JSON.stringify(db.query("SELECT * FROM github_pair_requests").all())+JSON.stringify(db.query('SELECT * FROM device_pair_keys').all());
 expect(dump).not.toContain(TOKEN);
 expect(dump).not.toContain(DEVICE);
});

test('denied, expired and policy-refused sign-ins do not pair',async()=>{
 for(const [grant,user,policy,expected] of [
  [{error:'access_denied'},undefined,undefined,{state:'denied'}],
  [{error:'expired_token'},undefined,undefined,{state:'expired'}],
  [{access_token:TOKEN},{id:7,login:'some-org',type:'Organization',created_at:'2015-01-01T00:00:00Z'},undefined,{state:'refused',reason:'not-a-user'}],
  [{access_token:TOKEN},{id:8,login:'fresh',type:'User',created_at:new Date(1_000_000_000_000-86400000).toISOString()},{minAgeDays:30},{state:'refused',reason:'account-too-new'}],
  [{access_token:TOKEN},{id:9,login:'Stranger',type:'User',created_at:'2015-01-01T00:00:00Z'},{allow:new Set(['octo-cat'])},{state:'refused',reason:'not-allowed'}],
 ] as const){
  const {db,gh,post,advance}=setup(policy as Policy|undefined);const key=newKey();
  gh.grant=grant;if(user)gh.user=user;
  await post('/pair/request',{publicKey:key,name:'n'});advance(5000);
  expect((await post('/pair/status',{publicKey:key,code:'WDJB-MJHT'})).body).toEqual(expected);
  expect(db.query('SELECT COUNT(*) AS n FROM device_pair_keys').get()).toEqual({n:0});
  // The spent request is gone, so later polls read expired.
  advance(10000);
  expect((await post('/pair/status',{publicKey:key,code:'WDJB-MJHT'})).body).toEqual({state:'expired'});
 }
});

test('concurrent status polls share one token exchange',async()=>{
 const {gh,post,advance}=setup();const key=newKey();
 await post('/pair/request',{publicKey:key,name:'n'});advance(5000);
 let open=()=>{};gh.gate=new Promise<void>(r=>{open=r});gh.grant={access_token:TOKEN};
 const polls=[1,2,3].map(()=>post('/pair/status',{publicKey:key,code:'WDJB-MJHT'}));
 await Bun.sleep(10);open();
 for(const p of await Promise.all(polls))expect(p.body).toEqual({state:'approved',login:'octo-cat'});
 expect(gh.calls.filter(c=>c.includes('access_token'))).toHaveLength(1);
});

test('a key holds one sign-in at a time and other keys cannot read it',async()=>{
 const {db,post,advance}=setup();const key=newKey(),other=newKey();
 await post('/pair/request',{publicKey:key,name:'a'});
 await post('/pair/request',{publicKey:key,name:'b'});
 expect(db.query('SELECT name FROM github_pair_requests').all()).toEqual([{name:'b'}]);
 advance(5000);
 expect((await post('/pair/status',{publicKey:other,code:'WDJB-MJHT'})).body).toEqual({state:'expired'});
 for(const bad of [{publicKey:'x',code:'WDJB-MJHT'},{publicKey:key,code:'lower-case'},{publicKey:key}])
  expect((await post('/pair/status',bad)).status).toBe(400);
 expect((await post('/pair/request',{publicKey:key,name:''})).status).toBe(400);
});
