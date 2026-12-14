import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {generateKeyPairSync} from 'node:crypto';
import {connect} from './node-loop';
import {runtime} from './live-run';
import {NodeError,poster,describe,backoff} from './node-error';
import type {UI} from './setup-node';

function fixture(post:UI['post'],vault=true){
 const db=new Database(':memory:');
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 db.run('CREATE TABLE device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL)');
 db.run('INSERT INTO device VALUES(1,?,?,1)',['fixture',publicKey.export({format:'der',type:'spki'}).toString('base64')]);
 const pem=privateKey.export({format:'pem',type:'pkcs8'}).toString();
 const ui:UI={post,vault:{get:async()=>vault?pem:null,set:async()=>{}} as any,status:async()=>'ready',login:async()=>false,open:()=>{},say:()=>{},wait:async()=>{}};
 return {db,node:runtime(db),ui};
}

test('each coordinator failure has its own state and backs off with full jitter until a 200',async()=>{
 const replies:(()=>unknown)[]=[
  ()=>{throw new NodeError('offline')},
  ()=>{throw new NodeError('clock','clock',{skew:-42400})},
  ()=>{throw new NodeError('denied')},
  ()=>{throw new NodeError('rate-limited','rate-limited',{retryAfter:30})},
  ()=>{throw new NodeError('unavailable')},
  ()=>({offer:{op:'run',task:{}}}),
  ()=>{throw new NodeError('too-large')},
  ()=>({offer:null}),
 ];
 const f=fixture(async()=>replies.shift()!());
 const seen:[string,number][]=[],done=Promise.withResolvers<void>();
 const link=connect(f.db,f.node,f.ui,{random:()=>0.5,sleep:async ms=>{seen.push([link.state(),ms]);if(!replies.length){done.resolve();await new Promise(()=>{})}}});
 await done.promise;
 expect(seen).toEqual([
  ['Offline · retrying',3000],
  ['Clock differs from coordinator by 42s · fix system time',6000],
  ['Rejected by coordinator',12000],
  ['Rate limited · retrying',30000],
  ['Coordinator unavailable · retrying',30000],
  ['Invalid task from coordinator',30000],
  ['Rejected by coordinator · request too large',30000],
  ['Online',3000],
 ]);
 f.db.close();
});

test('a missing keychain secret is shown as such',async()=>{
 const f=fixture(async()=>({offer:null}),false),done=Promise.withResolvers<string>();
 const link=connect(f.db,f.node,f.ui,{sleep:async()=>{done.resolve(link.state());await new Promise(()=>{})}});
 expect(await done.promise).toBe('Keychain unavailable');
 f.db.close();
});

test('backoff is capped at 60 s and returns to the 3 s base',()=>{
 expect(backoff(0)).toBe(3000);
 expect(backoff(30,undefined,()=>0.999999)).toBeLessThanOrEqual(60000);
 expect(backoff(30,undefined,()=>0.999999)).toBeGreaterThan(59000);
 expect(backoff(1,undefined,()=>0)).toBe(0);
 expect(backoff(1,new NodeError('rate-limited','',{retryAfter:5}),()=>0)).toBe(5000);
 expect(describe(Error('disk I/O error'))).toBe('Error · disk I/O error · retrying');
});

test('the coordinator error contract maps to categories and the body is bounded',async()=>{
 const reply=(status:number,body:unknown,headers:Record<string,string>={})=>poster('https://fixture.invalid',(async()=>new Response(body===undefined?null:typeof body==='string'?body:JSON.stringify(body),{status,headers})) as any);
 const kind=(p:Promise<unknown>)=>p.then(()=>'ok',e=>e instanceof NodeError?[e.kind,e.extra]:(e as Error).message);
 expect(await reply(200,{offer:null})('/node/v1',{})).toEqual({offer:null});
 expect(await kind(reply(401,{error:'unknown-device'})('/node/v1',{}))).toEqual(['unknown-device',{}]);
 const now=Date.now()+90000;
 const [k,{skew}]=await kind(reply(403,{error:'clock',now})('/node/v1',{})) as any;
 expect(k).toBe('clock');expect(Math.abs(skew-90000)).toBeLessThan(1000);
 expect(await kind(reply(403,{error:'denied'})('/node/v1',{}))).toEqual(['denied',{}]);
 expect(await kind(reply(403,undefined)('/node/v1',{}))).toEqual(['denied',{}]);
 expect(await kind(reply(413,undefined)('/node/v1',{}))).toEqual(['too-large',{}]);
 expect(await kind(reply(429,undefined,{'retry-after':'7'})('/node/v1',{}))).toEqual(['rate-limited',{retryAfter:7}]);
 expect(await kind(reply(503,{error:'unavailable'})('/node/v1',{}))).toEqual(['unavailable',{retryAfter:undefined}]);
 expect(await kind(reply(200,'x'.repeat((1<<20)+1))('/node/v1',{}))).toEqual(['unavailable',{}]);
 expect(await kind(reply(200,'not json')('/node/v1',{}))).toEqual(['unavailable',{}]);
 expect(await kind(poster('https://fixture.invalid',(async()=>{throw TypeError('fetch failed')}) as any)('/node/v1',{}))).toEqual(['offline',{}]);
 // Pairing keeps its single failure.
 expect(await kind(reply(401,{error:'unknown-device'})('/pair/status',{}))).toBe('pair');
 expect(await reply(200,{state:'pending'})('/pair/status',{})).toEqual({state:'pending'});
});

import {setup} from './setup-node';
test('a revoked key unpairs the device but keeps the key, and pairing again reuses it',async()=>{
 let revoked=true;const keys:string[]=[];const polled=Promise.withResolvers<void>();
 const f=fixture(async(path,data:any)=>{
  if(path==='/pair/request'){keys.push(data.publicKey);return {code:'TEST-ONLY'}}
  if(path==='/pair/status')return {state:'approved'};
  if(revoked)throw new NodeError('unknown-device');
  polled.resolve();return {offer:null};
 });
 const before=f.db.query('select account,publicKey from device').get() as any;
 const link=connect(f.db,f.node,f.ui,{sleep:()=>Bun.sleep(1)});
 const approved=()=>(f.db.query('select approved from device').get() as {approved:number}).approved;
 for(let i=0;i<200&&approved();i++)await Bun.sleep(1);
 expect(f.db.query('select account,publicKey,approved from device').get()).toEqual({...before,approved:0});
 expect(link.state()).toBe('Not paired');
 revoked=false;
 await setup(f.db,'pair',f.ui);
 expect(keys).toEqual([before.publicKey]);
 expect(f.db.query('select account,publicKey,approved from device').get()).toEqual({...before,approved:1});
 await polled.promise;
 await link.stop();
 f.db.close();
});

import {mkdtempSync,writeFileSync,rmSync,existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {projectTask} from '../shared/project-packet';
import {toggleRole} from '../shared/project-policy';
async function until(check:()=>boolean,ms=10000){
 const end=Date.now()+ms;
 while(!check()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}
}
test('limit 2 runs two tasks at once while polling and heartbeats continue; stop ends both',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kin-loop-')),old=process.env.PATH;
 const marker=join(dir,'started'),release=join(dir,'release');
 const started=()=>existsSync(marker)?readFileSync(marker,'utf8').length:0;
 try{
  writeFileSync(join(dir,'claude'),`#!${process.execPath}\nimport {appendFileSync,existsSync} from 'node:fs';await Bun.stdin.text();appendFileSync(${JSON.stringify(marker)},'x');while(!existsSync(${JSON.stringify(release)}))await Bun.sleep(5);console.log('fixture');`,{mode:0o700});
  process.env.PATH=dir;
  const review=(number:number)=>projectTask({repo:'RayforceDB/example',number,base:'a'.repeat(40),head:'b'.repeat(40),role:'review',round:1,source:'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n'});
  const queue=[review(1),review(2)],sent:any[]=[];
  const f=fixture(async(_path,data:any)=>{
   const {body}=JSON.parse(data.payload);sent.push(body);
   if(body.op!=='poll')return {accepted:true};
   const task=queue.shift();return {offer:task?{op:'run',task}:null};
  });
  const c=f.node.control;c.change('claude','a');c.change('claude','+');c.change('claude','p');toggleRole(f.db,'review');
  const link=connect(f.db,f.node,f.ui,{sleep:()=>Bun.sleep(5),beat:20});
  await until(()=>started()===2);
  expect(c.jobs().map(j=>j.state)).toEqual(['running','running']);
  expect(link.running()).toBe(2);
  const polls=()=>sent.filter(b=>b.op==='poll').length,before=polls();
  await until(()=>polls()>before+2&&sent.some(b=>b.op==='heartbeat'));
  expect(sent.filter(b=>b.op==='poll').at(-1)).toMatchObject({limit:2,held:2});
  expect(sent.find(b=>b.op==='heartbeat')).toEqual({op:'heartbeat',held:2,limit:2});
  writeFileSync(release,'');
  await until(()=>sent.filter(b=>b.op==='result').length===2);
  expect(sent.filter(b=>b.op==='result').map(b=>b.id).sort()).toEqual([review(1).id,review(2).id].sort());
  await until(()=>link.running()===0);
  // Two more that never finish: stop kills both providers and records their failures.
  rmSync(release);queue.push(review(3),review(4));
  await until(()=>started()===4);
  const notes:string[]=[];await link.stop(()=>notes.push('Stopping…'));expect(notes).toEqual(['Stopping…']);
  expect(link.running()).toBe(0);expect(c.jobs()).toEqual([]);
  expect([review(3),review(4)].map(t=>f.node.lookup(t,true))).toEqual([{op:'failed',failure:'exited'},{op:'failed',failure:'exited'}]);
  f.db.close();
 }finally{process.env.PATH=old;rmSync(dir,{recursive:true,force:true})}
});

test('stop aborts an in-flight request instead of waiting for it',async()=>{
 const asked=Promise.withResolvers<void>();
 const f=fixture((_path,_data,signal)=>{asked.resolve();return new Promise((_,reject)=>signal?.addEventListener('abort',()=>reject(signal.reason)))});
 const link=connect(f.db,f.node,f.ui);
 await asked.promise;
 const notes:string[]=[];
 const result=await Promise.race([link.stop(()=>notes.push('Stopping…')).then(()=>'stopped'),Bun.sleep(2000).then(()=>'hung')]);
 expect(result).toBe('stopped');expect(notes).toEqual([]);
 f.db.close();
 // The real poster ties the loop signal to fetch alongside its 10 s timeout.
 const quit=new AbortController();let seen:AbortSignal|undefined;
 const post=poster('https://fixture.invalid',((_url:string,init:RequestInit)=>{seen=init.signal!;return new Promise((_,reject)=>init.signal!.addEventListener('abort',()=>reject(Error('aborted'))))}) as any);
 const pending=post('/node/v1',{},quit.signal);quit.abort();
 await expect(pending).rejects.toBeInstanceOf(NodeError);expect(seen?.aborted).toBe(true);
});

import {forgetKey} from './device-key';
import {cachedStatus} from './providers';
test('the keychain is read once per process and claude auth status once a minute',async()=>{
 let reads=0,checks=0,polls=0;const ten=Promise.withResolvers<void>();
 const f=fixture(async()=>{if(++polls===10)ten.resolve();return {offer:null}});
 const get=f.ui.vault.get;f.ui.vault={...f.ui.vault,get:async(e:any)=>{reads++;return get(e)}};
 f.ui.status=async()=>{checks++;return 'ready'};
 f.node.control.change('claude','a');f.node.control.change('claude','p');
 forgetKey();
 const link=connect(f.db,f.node,f.ui,{sleep:()=>Bun.sleep(1)});
 await ten.promise;await link.stop();
 expect(reads).toBe(1);expect(checks).toBe(1);
 forgetKey();
 const again=connect(f.db,f.node,f.ui,{sleep:()=>Bun.sleep(1)});
 for(let i=0;i<500&&reads<2;i++)await Bun.sleep(1);
 await again.stop();expect(reads).toBe(2);
 f.db.close();
 let now=0,calls=0;const status=cachedStatus(async()=>{calls++;return calls===1?'unknown':'ready'},60000,()=>now);
 expect(await status('claude')).toBe('unknown');expect(await status('claude')).toBe('ready');
 now=59999;expect(await status('claude')).toBe('ready');expect(calls).toBe(2);
 now=60001;await status('claude');expect(calls).toBe(3);
});

test('the connection category is exposed and each change is logged once',async()=>{
 const {recent}=await import('./activity');
 const replies:(()=>unknown)[]=[()=>({offer:null}),()=>({offer:null}),()=>{throw new NodeError('rate-limited')},()=>({offer:null})];
 const f=fixture(async()=>replies.shift()!());
 const kinds:string[]=[],done=Promise.withResolvers<void>();
 const link=connect(f.db,f.node,f.ui,{sleep:async()=>{kinds.push(link.kind());if(!replies.length){done.resolve();await new Promise(()=>{})}}});
 expect(link.kind()).toBe('connecting');
 await done.promise;
 expect(kinds).toEqual(['online','online','rate-limited','online']);
 expect(recent(f.db).map(e=>e.text)).toEqual(['Online','Rate limited · retrying','Online']);
 f.db.close();
});
