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
