import {test,expect,beforeEach,afterEach} from 'bun:test';
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkOrigin,createHub} from './server';
import {Rdb} from './rdb';
import {testHubs,trackTimers} from './testing';

const origin='https://kinetic.example.test';
const password=randomBytes(32).toString('hex');
const verifier=createHash('sha256').update(password).digest('hex');
const basic='Basic '+Buffer.from('kinetic:'+password).toString('base64');

const hubs=testHubs();
beforeEach(hubs.begin);
afterEach(async()=>{expect(await hubs.end()).toEqual([])});

function setup(options:{trustProxy?:boolean,now?:()=>number}={}){
 const db=new Rdb();const lines:Record<string,unknown>[]=[];
 const handle=hubs.create({db,origin,verifier,log:l=>lines.push(l),...options});
 // What a TLS-terminating proxy forwards: plain HTTP on loopback, any Host.
 const send=async(path:string,init:RequestInit={},address='203.0.113.7')=>(await handle(new Request('http://127.0.0.1:8080'+path,init),address))!;
 return {db,lines,handle,send};
}
const node=()=>{
 const {publicKey}=generateKeyPairSync('ed25519');
 return {key:publicKey.export({format:'der',type:'spki'}).toString('base64')};
};
const json=(body:unknown)=>({method:'POST',headers:{'content-type':'application/json'},body:typeof body==='string'?body:JSON.stringify(body)});

test('pairs end to end behind a TLS-terminating proxy',async()=>{
 const {send,db}=setup();const n=node();
 const issued=await send('/pair/request',json({publicKey:n.key,name:'laptop'}));
 expect(issued.status).toBe(200);
 const {code}=await issued.json() as {code:string};

 // Only the operator can open or submit the approval form.
 expect((await send('/pair')).status).toBe(401);
 expect((await send('/pair')).headers.get('www-authenticate')).toContain('Basic');
 expect((await send('/pair',{headers:{authorization:'Basic '+Buffer.from('kinetic:'+'0'.repeat(64)).toString('base64')}})).status).toBe(401);
 expect((await send('/pair',{headers:{authorization:basic}})).status).toBe(200);
 const form=(fields:Record<string,string>,from=origin)=>send('/pair',{method:'POST',headers:{authorization:basic,origin:from,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields)});
 const review=await form({code});
 expect(review.status).toBe(200);
 expect(await review.text()).toContain('laptop');
 // The browser's Origin is the public origin, not the proxy's upstream address.
 expect((await form({code,confirm:'1'},'http://127.0.0.1:8080')).status).toBe(403);
 expect((await form({code,confirm:'1'})).status).toBe(200);
 expect(await (await send('/pair/status',json({publicKey:n.key,code}))).json()).toEqual({state:'approved'});

 expect(db.find('device_pair_keys',{},{cols:['name']})).toEqual([{name:'laptop'}]);
 // The bus needs a WebSocket upgrade, which a plain request is not.
 expect((await send('/bus/v1')).status).toBe(426);
 expect((await send('/healthz')).status).toBe(200);
 expect((await send('/elsewhere')).status).toBe(404);
});

test('rate limits each client and route, honouring only the proxy-appended address',async()=>{
 let t=1_000_000;
 const {send}=setup({trustProxy:true,now:()=>t});
 const ask=(xff:string)=>send('/pair/request',{...json({}),headers:{'content-type':'application/json','x-forwarded-for':xff}},'127.0.0.1');
 for(let i=0;i<5;i++)expect((await ask('198.51.100.1')).status).toBe(400);
 const limited=await ask('198.51.100.1');
 expect(limited.status).toBe(429);
 expect(limited.headers.get('retry-after')).toBe('60');
 // A spoofed first hop does not escape the limit; another client is unaffected.
 expect((await ask('10.0.0.1, 198.51.100.1')).status).toBe(429);
 expect((await ask('198.51.100.2')).status).toBe(400);
 expect((await send('/pair/status',{...json({}),headers:{'content-type':'application/json','x-forwarded-for':'198.51.100.1'}},'127.0.0.1')).status).toBe(400);
 t+=60_000;
 expect((await ask('198.51.100.1')).status).toBe(400);
});

test('internal errors become 503 and logs carry no bodies or credentials',async()=>{
 const {send,lines,db}=setup();const n=node();
 const {code}=await (await send('/pair/request',json({publicKey:n.key,name:'secret-name'}))).json() as {code:string};
 db.run('(set $device_pair_requests null)');   // the table gone
 const failed=await send('/pair/status',json({publicKey:n.key,code}));
 expect(failed.status).toBe(503);
 expect(await send('/pair',{headers:{authorization:basic}}).then(r=>r.status)).toBe(200);
 const text=JSON.stringify(lines);
 for(const secret of [n.key,code,'secret-name',password,basic])expect(text).not.toContain(secret);
 expect(lines.some(l=>l.level==='error')).toBe(true);
 expect(lines.filter(l=>l.path==='/pair/status').map(l=>l.status)).toContain(503);
});

test('the public origin must be a bare https origin',()=>{
 expect(checkOrigin('https://kinetic.example.test')).toBe('https://kinetic.example.test');
 expect(checkOrigin('https://kinetic.example.test/')).toBe('https://kinetic.example.test');
 for(const bad of ['http://kinetic.example.test','https://kinetic.example.test/base','kinetic.example.test',''])expect(()=>checkOrigin(bad)).toThrow('origin');
});

// createHub throws and returns nothing to stop: whatever timers it has set by then are cleared here, not by the teardown.
test('after a hub fails to start and its test cleans up, no timer is live',()=>{
 const outer=globalThis.setTimeout;
 for(const [bad,error] of [[{verifier:'weak'},'verifier'],[{verifier,github:{clientId:'bad'}},'GitHub client ID']] as const){
  const timers=trackTimers();
  try{
   expect(()=>createHub({db:new Rdb(),origin,log:()=>{},...bad})).toThrow(error);
  }finally{timers.clear();timers.restore()}
  expect(timers.live()).toEqual([]);
  expect(globalThis.setTimeout).toBe(outer);
 }
});

// What broke the board's tests (#340): a clock installed after the hub was started got its next timer.
test('a live hub sets its next timer on a clock installed later; a stopped one sets none',async()=>{
 const settleMs=1234,first=trackTimers();
 const run=async(stop:'never'|'before its timer'|'mid-read')=>{
  const hub=hubs.create({db:new Rdb(),origin,verifier,log:()=>{},leadActions:{settleMs}});
  // Its read of the backlog waits until it is let go.
  const {list}=hub.backlog,read=Promise.withResolvers<void>();let reads=0;
  hub.backlog.list=async(...a)=>{reads++;await read.promise;return list(...a)};
  const due=()=>first.live().filter(t=>t.ms===settleMs);
  expect(due()).toHaveLength(1);
  const later=trackTimers();
  try{
   if(stop==='before its timer')await hub.stop();
   for(const t of due())t.fire();
   if(stop==='mid-read')await hub.stop();
   read.resolve();
   // The read and what follows it are promises only: all of it has run by the next turn of the event loop.
   await new Promise(r=>setImmediate(r));
   return {reads,set:later.live().map(t=>t.ms)};
  }finally{later.restore()}
 };
 try{
  expect(await run('never')).toEqual({reads:1,set:[60_000]});
  expect(await run('before its timer')).toEqual({reads:0,set:[]});
  expect(await run('mid-read')).toEqual({reads:1,set:[]});
 }finally{first.restore()}
});

test('a failing test has its hubs stopped, and a hub left running fails its test',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-teardown-'));
 try{
  const file=join(dir,'teardown.test.ts'),at=(f:string)=>JSON.stringify(join(import.meta.dir,f));
  writeFileSync(file,`
import {test,expect,beforeEach,afterEach} from 'bun:test';
import {Rdb} from ${at('rdb')};
import {createHub} from ${at('server')};
import {testHubs,trackTimers} from ${at('testing')};
const all=trackTimers(),own=globalThis.setTimeout,hubs=testHubs(),left=[],stopped=[],after=[];
const options=()=>({db:new Rdb(),origin:'${origin}',verifier:'${verifier}',log:()=>{}});
beforeEach(hubs.begin);
afterEach(async()=>{const ms=await hubs.end();left.push(ms.length);after.push(all.live().length,globalThis.setTimeout===own);expect(ms).toEqual([])});
test('fails',()=>{
 for(let i=0;i<2;i++){const hub=hubs.create(options()),{stop}=hub;hub.stop=()=>{stopped.push(i);return stop()}}
 throw Error('the test failed');
});
test('stopped after it',()=>{expect(stopped).toEqual([0,1]);expect(left).toEqual([0])});
test('leaves a hub',()=>{createHub(options())});
test('caught after it',()=>{expect(left[2]).toBeGreaterThan(0);expect(after).toEqual([0,true,0,true,0,true])});
`);
  const r=Bun.spawnSync([process.execPath,'test',file],{cwd:join(import.meta.dir,'../..'),env:{...process.env,FORCE_COLOR:undefined,NO_COLOR:'1'},stdout:'pipe',stderr:'pipe'});
  const out=r.stderr.toString();
  for(const line of ['error: the test failed','(fail) fails','(fail) leaves a hub',' 2 pass',' 2 fail'])expect(out).toContain(line);
  expect(out).not.toMatch(/\d+ errors?\n/);
  expect(r.exitCode).not.toBe(0);
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('the server process starts, answers health checks and refuses oversized bodies',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-server-'));
 const child=Bun.spawn([process.execPath,join(import.meta.dir,'server.ts'),`--db=${join(dir,'c.db')}`,`--origin=${origin}`,'--listen=127.0.0.1:0'],{stdin:new Blob([verifier]),stdout:'pipe',stderr:'pipe'});
 try{
  const reader=child.stderr.getReader();let text='';
  while(!text.includes('\n')){const {value,done}=await reader.read();if(done)break;text+=new TextDecoder().decode(value)}
  const {listening}=JSON.parse(text.split('\n')[0]!);
  expect((await fetch(new URL('/healthz',listening))).status).toBe(200);
  const big=await fetch(new URL('/github/webhook',listening),{method:'POST',headers:{'content-type':'application/json'},body:'x'.repeat(13<<20)}).catch(()=>null);
  expect(big===null||big.status===413).toBe(true);
  expect((await fetch(new URL('/healthz',listening))).status).toBe(200);
 }finally{child.kill();await child.exited;rmSync(dir,{recursive:true,force:true})}
});

test('the server refuses to start without required options',()=>{
 for(const args of [[],[`--origin=${origin}`],['--db=x','--origin=http://insecure'],['--db=x',`--origin=${origin}`,'--tls-cert=a'],['--db=x',`--origin=${origin}`,'--bogus']]){
  const r=Bun.spawnSync([process.execPath,join(import.meta.dir,'server.ts'),...args],{stdin:new Blob([verifier]),stderr:'pipe'});
  expect(r.exitCode).not.toBe(0);
 }
});

test('with a GitHub client ID, nodes pair by signing in with GitHub',async()=>{
 const db=new Rdb();
 const fetch=(async(url:string)=>url.endsWith('/device/code')
  ?Response.json({device_code:'d',user_code:'ABCD-EFGH',expires_in:900,interval:0})
  :url.endsWith('/access_token')?Response.json({access_token:'t'})
  :Response.json({id:1,login:'octo',type:'User',created_at:'2015-01-01T00:00:00Z'})) as unknown as typeof globalThis.fetch;
 const handle=hubs.create({db,origin,verifier,log:()=>{},github:{clientId:'Iv1.0123456789abcdef',fetch}});
 const send=async(path:string,body:object)=>(await handle(new Request('http://127.0.0.1:8080'+path,json(body)),'203.0.113.9'))!;
 const n=node();
 expect(await (await send('/pair/request',{publicKey:n.key,name:'box'})).json()).toEqual({code:'ABCD-EFGH',method:'github',verify:'https://github.com/login/device'});
 expect(await (await send('/pair/status',{publicKey:n.key,code:'ABCD-EFGH'})).json()).toEqual({state:'approved',login:'octo'});
 expect(db.find('device_pair_keys',{},{cols:['github_id','github_login']})).toEqual([{github_id:1,github_login:'octo'}]);
});

test('the GitHub App options are required together and a bad key fails clearly',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-app-'));
 try{
  const junk=join(dir,'junk.pem');writeFileSync(junk,'not a key');
  const ed=join(dir,'ed.pem');writeFileSync(ed,generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}).toString());
  const run=(...extra:string[])=>{
   const r=Bun.spawnSync([process.execPath,join(import.meta.dir,'server.ts'),`--db=${join(dir,'c.db')}`,`--origin=${origin}`,'--listen=127.0.0.1:0',...extra],{stdin:new Blob([verifier]),stderr:'pipe'});
   return {code:r.exitCode,err:r.stderr.toString()};
  };
  expect(run('--github-app-id=1').code).toBe(2);
  expect(run(`--github-app-key=${junk}`).code).toBe(2);
  const missing=run('--github-app-id=1',`--github-app-key=${join(dir,'missing.pem')}`);
  expect(missing).toEqual({code:2,err:expect.stringContaining('Cannot read --github-app-key')});
  expect(missing.err).toContain('ENOENT');
  for(const key of [junk,ed])expect(run('--github-app-id=1',`--github-app-key=${key}`)).toEqual({code:2,err:expect.stringContaining('PEM RSA private key')});
  for(const id of ['0','abc','1.5','-3'])expect(run(`--github-app-id=${id}`,`--github-app-key=${junk}`)).toEqual({code:2,err:expect.stringContaining('numeric App ID')});
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('the board is served at / and its routes with a strict content security policy',async()=>{
 const {send}=setup();
 for(const [path,type] of [['/','text/html'],['/t/12','text/html'],['/p/octo/project','text/html'],['/r/task/3','text/html'],['/waiting','text/html'],['/app.js','text/javascript'],['/style.css','text/css']]){
  const r=await send(path);
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type')).toStartWith(type!);
  const csp=r.headers.get('content-security-policy')!;
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self';");
  expect(csp).toContain("style-src 'self';");
  // The bus on this origin and nothing else.
  expect(csp).toContain("connect-src 'self' wss://kinetic.example.test;");
  expect(csp).toContain("img-src 'self' data: https://avatars.githubusercontent.com;");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  expect(r.headers.get('cache-control')).toBe('no-cache');
  const body=await r.text();
  expect(body.length).toBeGreaterThan(500);
  if(type==='text/html'){expect(body).toContain('<div id="root">');expect(body).not.toMatch(/<script(?![^>]*\bsrc=)/)}
 }
 // The page names its script and style by build: that build's are kept for good, and an open page asks which is the newest.
 const {build}=await (await send('/build.json')).json() as {build:string},page=await (await send('/')).text();
 for(const f of ['/app.js','/style.css']){
  expect(page).toContain(`"${f}?v=${build}"`);
  expect((await send(`${f}?v=${build}`)).headers.get('cache-control')).toContain('immutable');
  expect((await send(`${f}?v=older`)).headers.get('cache-control')).toBe('no-cache');
 }
 expect((await send('/build.json')).headers.get('cache-control')).toBe('no-cache');
 const img=await send('/img/icon-chat-240.webp');
 expect(img.status).toBe(200);
 expect(img.headers.get('content-type')).toBe('image/webp');
 expect((await img.arrayBuffer()).byteLength).toBeGreaterThan(5000);
 expect((await send('/',{method:'POST'})).status).toBe(405);
 // The marketing site is not here any more: it lives on its own site.
 for(const gone of ['/img/hero-1536.webp','/site/app.js','/img/missing.webp','/t/x','/elsewhere'])expect((await send(gone)).status).toBe(404);
 expect((await send('/img/../index.html')).status).not.toBe(500);
 // The API, the bus, health and pairing are where they were.
 expect((await send('/api/v1/stats')).status).toBe(200);
 expect((await send('/bus/v1')).status).toBe(426);
 expect((await send('/healthz')).status).toBe(200);
});
