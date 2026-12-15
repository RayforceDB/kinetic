import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {createHash,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deviceChannel,devicePin} from './device-channel';
import {exchange} from '../node/device-client';
import {pairing} from './device-pair';
import {runtime} from '../node/live-run';
import {setup,host,type UI} from '../node/setup-node';
import {enqueue,nextDispatch} from './node-dispatch';
import raw from '../shared/offline-task.json';
import {pilotTask} from '../shared/pilot-task';
import {projectTask} from '../shared/project-packet';
import {reviewPartFormat,reviewPartTask} from '../shared/part-packet';
import {stepFormat} from '../shared/step-packet';
import {makeTask} from '../shared/role-packet';
import {enabledRoles,toggleRole} from '../shared/project-policy';
import {verifyProject} from './standalone-pilot';
import {claimRole} from '../shared/role-slots';
test('approved node polls, runs once and recovers missing delivery after restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'node-e2e-')),old=process.env.PATH;
 const marker=join(dir,'launch');
 try{
  writeFileSync(join(dir,'claude'),`#!${process.execPath}\nimport {appendFileSync} from 'node:fs';await Bun.stdin.text();appendFileSync(${JSON.stringify(marker)},'x');console.log('fixture');`,{mode:0o700});
  process.env.PATH=dir;
  const open=()=>new Database(join(dir,'client.db'),{create:true});
  const server=()=>new Database(join(dir,'server.db'),{create:true});
  let db=open(),central=server(),channel=deviceChannel(central),pair=pairing(central);
  let saved='',code='',drop=true;
  const ui:UI={vault:{set:async({value}:{value:string})=>{saved=value},get:async()=>saved} as any,status:async()=> 'ready',login:async()=>false,open:()=>{},say:s=>{code=s.split(' · ').at(-1)!},wait:async()=>{
   expect((await pair(new Request(host+'/pair',{method:'POST',headers:{Origin:host},body:new URLSearchParams({code,confirm:'1'})}),true)).status).toBe(200);
  },post:async(path,data)=>{
   if(drop&&path==='/node/v1'&&JSON.parse((data as any).payload).body.op==='result')throw Error('delivery lost');
   const req=new Request(host+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
   const r=path==='/node/v1'?await channel(req):await pair(req,false);if(r.status!==200)throw Error('Denied');return r.json();
  }};
  await setup(db,'pair',ui);
  const key=(db.query('select publicKey from device').get() as any).publicKey;
  enqueue(central,devicePin(key),pilotTask(raw,'claude'));
  const node=runtime(db),signal=new AbortController().signal;
  node.control.change('claude','a');await exchange(db,node,ui,signal);
  expect(central.query('select available from panel_poll').values()).toEqual([[0]]);
  expect(central.query('select state from node_dispatch').values()).toEqual([['queued']]);
  node.control.change('claude','p');await expect(exchange(db,node,ui,signal)).rejects.toThrow('delivery lost');
  expect(central.query('select state from node_dispatch').values()).toEqual([['pending']]);
  db.close();central.close();drop=false;db=open();central=server();channel=deviceChannel(central);
  const second=runtime(db);second.control.change('claude','p');await exchange(db,second,ui,signal);
  expect(central.query('select state from node_dispatch').values()).toEqual([['finished']]);
  expect(readFileSync(marker,'utf8')).toBe('x');
  central.run('delete from device_pair_keys');await expect(exchange(db,second,ui,signal)).rejects.toThrow('Denied');
  db.close();central.close();
 }finally{process.env.PATH=old;rmSync(dir,{recursive:true,force:true})}
});

const task=pilotTask(raw,'claude');
const projectReview=projectTask({repo:'RayforceDB/example',number:1,base:'a'.repeat(40),head:'b'.repeat(40),role:'review',round:1,source:'diff --git a/example b/example\n--- a/example\n+++ b/example\n@@ -1 +1 @@\n-old\n+new\n'});

async function withPilot(visit:(fixture:{
 local:()=>Database,central:()=>Database,pin:string,launched:()=>boolean,
 ui:(post:UI['post'])=>UI,signal:AbortSignal,request:(body:object,time?:number)=>Request,
})=>Promise<void>, output="fixture"){
 const dir=mkdtempSync(join(tmpdir(),'node-grant-')),old=process.env.PATH;
 const marker=join(dir,'launch');
 try{
  writeFileSync(join(dir,'claude'),`#!${process.execPath}\nimport {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(marker)},'x');console.log(${JSON.stringify(output)});`,{mode:0o700});
  process.env.PATH=dir;
  const local=()=>new Database(join(dir,'local.db'),{create:true});
  const central=()=>new Database(join(dir,'central.db'),{create:true});
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const key=publicKey.export({format:'der',type:'spki'}).toString('base64');
  const pin=devicePin(key);
  {
   using db=local();
   db.run('CREATE TABLE device (publicKey TEXT, account TEXT, approved INTEGER)');
   db.run('INSERT INTO device VALUES(?,?,1)',[key,'fixture']);
   using server=central();
   pairing(server);
   deviceChannel(server);
   server.run('INSERT INTO device_pair_keys(public_key) VALUES(?)',[key]);
   enqueue(server,pin,task);
  }
  const ui=(post:UI['post']):UI=>({
   post,vault:{get:async()=>privateKey.export({format:'pem',type:'pkcs8'}).toString(),set:async()=>{}},
   status:async()=> 'ready',login:async()=>false,open:()=>{},say:()=>{},wait:async()=>{},
  });
  const request=(body:object,time=Date.now())=>{
   const payload=JSON.stringify({nonce:randomBytes(16).toString('hex'),time,body});
   const signature=sign(null,Buffer.from('kinetic.node.v1\n'+payload),privateKey).toString('base64');
   return signedRequest('/node/v1',{key,payload,signature});
  };
  await visit({local,central,pin,ui,request,launched:()=>existsSync(marker),signal:new AbortController().signal});
 }finally{process.env.PATH=old;rmSync(dir,{recursive:true,force:true})}
}

function signedRequest(path:string,data:object){
 return new Request('https://fixture.invalid'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
}

function enable(node:ReturnType<typeof runtime>){
 node.control.change('claude','a');
 node.control.change('claude','p');
}

for(const [change,label] of [['p','pause'],['r','revoke']] as const){
 test(`${label} after a run grant saves a refusal before delivery and replays it after restart`,()=>withPilot(async fixture=>{
  const {id,digest}=task;
  // The device received the run grant and declined it: a policy refusal, reported as such.
  const refusal={op:'refused',reason:'declined',id,digest};
  {
   using db=fixture.local();
   using server=fixture.central();
   const node=runtime(db),channel=deviceChannel(server);
   expect((await channel(fixture.request(refusal))).status).toBe(403);
   enable(node);
   const ui=fixture.ui(async(path,data)=>{
    const {body}=JSON.parse((data as {payload:string}).payload);
    if(body.op==='poll'){
     expect(body.limit).toBe(1);
     const response=await channel(signedRequest(path,data));
     expect(response.status).toBe(200);
     const reply=await response.json() as any;
     expect(reply.offer.op).toBe('run');
     // Change policy through another SQLite connection after the grant commits.
     using other=fixture.local();
     runtime(other).control.change('claude',change);
     return reply;
    }
    expect(body).toEqual(refusal);
    expect(node.lookup(task)).toEqual({op:'refused',reason:'declined'});
    throw Error('refusal delivery lost');
   });
   await expect(exchange(db,node,ui,fixture.signal)).rejects.toThrow('refusal delivery lost');
   expect(server.query('SELECT id FROM node_refusal').get()).toBeNull();
   expect(db.query('SELECT id FROM role_run').get()).toBeNull();
   expect(node.control.agents().find(a=>a.name==='claude')?.held).toBe(0);
  }
  {
   using db=fixture.local();
   using server=fixture.central();
   const node=runtime(db),channel=deviceChannel(server);
   if(change==='r')enable(node);
   const offers:string[]=[];
   const ui=fixture.ui(async(path,data)=>{
    const response=await channel(signedRequest(path,data));
    expect(response.status).toBe(200);
    const reply=await response.json() as any;
    if(Object.hasOwn(reply,'offer'))offers.push(reply.offer?.op??'idle');
    return reply;
   });
   await exchange(db,node,ui,fixture.signal);
   await exchange(db,node,ui,fixture.signal);
   expect(offers).toEqual(['lookup','idle']);
   expect(server.query('SELECT id,node_pin,digest FROM node_refusal').get()).toEqual({id,node_pin:fixture.pin,digest});
   expect(server.query('SELECT id,reason FROM node_refusal_reason').get()).toEqual({id,reason:'declined'});
   expect((await channel(fixture.request(refusal))).status).toBe(200);
   // A replay may omit the reason but never change it, and unknown reasons are rejected.
   expect((await channel(fixture.request({op:'refused',id,digest}))).status).toBe(200);
   expect((await channel(fixture.request({...refusal,reason:'lost-grant'}))).status).toBe(403);
   expect((await channel(fixture.request({...refusal,reason:'operator'}))).status).toBe(403);
   expect(server.query('SELECT reason FROM node_refusal_reason').values()).toEqual([['declined']]);
   expect((await channel(fixture.request({...refusal,digest:'0'.repeat(64)}))).status).toBe(403);
   expect((await channel(fixture.request({...refusal,op:'result',output:'late'}))).status).toBe(403);
   expect((await channel(fixture.request({...refusal,op:'failed',failure:'not-started'}))).status).toBe(403);
   if(change==='p')node.control.change('claude','p');
   expect(await node.runGranted(task,true)).toEqual({op:'refused',reason:'declined'});
   expect(db.query('SELECT id FROM role_run').get()).toBeNull();
   expect(fixture.launched()).toBe(false);
  }
 }));
}

for(const [assignment,claimed,label] of [
 [task,false,'lost pilot grant'],[task,true,'pending pilot claim'],[projectReview,true,'pending project claim'],
] as const){
 test(`lookup after restart leaves a ${label} unconfirmed`,()=>withPilot(async fixture=>{
  {
   using db=fixture.local();
   using server=fixture.central();
   const node=runtime(db),channel=deviceChannel(server);
   enable(node);
   if(assignment===projectReview){
    server.run('DELETE FROM node_dispatch');enqueue(server,fixture.pin,assignment);toggleRole(db,'review');
    node.control.change('claude','+');
   }
   const ui=fixture.ui(async(path,data)=>{
    const response=await channel(signedRequest(path,data));
    expect(response.status).toBe(200);
    expect(((await response.json()) as any).offer.op).toBe('run');
    if(claimed)expect(claimRole(db,assignment.id,assignment.digest,'claude')).toBe(true);
    throw Error('exchange interrupted');
   });
   await expect(exchange(db,node,ui,fixture.signal)).rejects.toThrow('exchange interrupted');
  }
  using db=fixture.local();
  using server=fixture.central();
  const node=runtime(db),channel=deviceChannel(server);
  const ui=fixture.ui(async(path,data)=>{
   expect(JSON.parse((data as {payload:string}).payload).body.op).toBe('poll');
   const response=await channel(signedRequest(path,data));
   expect(response.status).toBe(200);
   const reply=await response.json() as any;
   expect(reply.offer.op).toBe('lookup');
   return reply;
  });
  await exchange(db,node,ui,fixture.signal);
  await exchange(db,node,ui,fixture.signal);
  expect(node.lookup(assignment)).toEqual(claimed?{op:'pending'}:null);
  if(claimed)expect(node.control.jobs()).toEqual([expect.objectContaining({id:assignment.id,state:'unconfirmed'})]);
  expect(server.query('SELECT state,result FROM node_dispatch').get()).toEqual({state:'pending',result:null});
  expect(server.query('SELECT id FROM node_refusal').get()).toBeNull();
  expect(server.query('SELECT id FROM node_failure').get()).toBeNull();
  expect(fixture.launched()).toBe(false);
 }));
}

test('project lookup fences a delayed run grant and replays a lost refusal after restart',()=>withPilot(async f=>{
 const {id,digest}=projectReview;
 // The grant never reached admission here, so the fence is reported as a lost grant, not policy.
 const refusal={op:'refused',reason:'lost-grant',id,digest};
 {
  using central=f.central(),db=f.local();
  const channel=deviceChannel(central),node=runtime(db);
  central.run('DELETE FROM node_dispatch');enqueue(central,f.pin,projectReview);
  enable(node);toggleRole(db,'review');
  const response=await channel(f.request({op:'poll',limit:1,held:0,projectRoles:['review']}));
  expect(response.status).toBe(200);
  const delayed=await response.json() as any;
  expect(delayed).toEqual({offer:{op:'run',task:projectReview}});

  const lookup=f.ui(async(path,data)=>{
   const {body}=JSON.parse((data as {payload:string}).payload);
   if(body.op==='poll'){
    const reply=await channel(signedRequest(path,data));
    expect(reply.status).toBe(200);
    const payload=await reply.json() as any;
    expect(payload.offer.op).toBe('lookup');
    return payload;
   }
   expect(body).toEqual(refusal);
   using other=f.local();
   const delayedNode=runtime(other);
   expect(delayedNode.lookup(projectReview)).toEqual({op:'refused',reason:'lost-grant'});
   const run=f.ui(async(_path,data)=>{
    const {body}=JSON.parse((data as {payload:string}).payload);
    if(body.op==='poll'){
     expect(body).toEqual({op:'poll',limit:1,held:0,projectRoles:['review'],reviewPart:reviewPartFormat,steps:stepFormat});
     return delayed;
    }
    expect(body).toEqual(refusal);
    throw Error('delayed refusal lost');
   });
   await expect(exchange(other,delayedNode,run,f.signal)).rejects.toThrow('delayed refusal lost');
   throw Error('lookup refusal lost');
  });
  await expect(exchange(db,node,lookup,f.signal)).rejects.toThrow('lookup refusal lost');
  expect(central.query('SELECT id FROM node_refusal').get()).toBeNull();
  expect(db.query('SELECT id FROM role_run').get()).toBeNull();
 }
 using central=f.central(),db=f.local();
 const channel=deviceChannel(central),node=runtime(db),offers:string[]=[];
 const ui=f.ui(async(path,data)=>{
  const response=await channel(signedRequest(path,data));
  expect(response.status).toBe(200);
  const reply=await response.json() as any;
  if(Object.hasOwn(reply,'offer'))offers.push(reply.offer?.op??'idle');
  return reply;
 });
 await exchange(db,node,ui,f.signal);
 await exchange(db,node,ui,f.signal);
 expect(offers).toEqual(['lookup','idle']);
 expect(central.query('SELECT id,node_pin,digest FROM node_refusal').get()).toEqual({id,node_pin:f.pin,digest});
 expect(central.query('SELECT id,reason FROM node_refusal_reason').get()).toEqual({id,reason:'lost-grant'});
 expect(verifyProject(central,projectReview,digest,f.pin)).toMatchObject({state:'refused',reason:'lost-grant'});
 // The role was on throughout: the refusal is not an opt-in decision.
 expect(enabledRoles(db)).toEqual(['review']);
 expect(db.query('SELECT id FROM role_run').get()).toBeNull();
 expect(f.launched()).toBe(false);
}));

test('legacy and unrelated role polls leave the project queued; withdrawal during grant persists refusal',()=>withPilot(async f=>{
 using central=f.central(),db=f.local();const channel=deviceChannel(central);
 central.run('DELETE FROM node_dispatch');enqueue(central,f.pin,projectReview);
 for(const projectRoles of [undefined,[],['code','test']]){
  const response=await channel(f.request({op:'poll',limit:1,held:0,projectRoles}));
  expect(await response.json() as any).toEqual({offer:null});
 }
 const node=runtime(db);enable(node);toggleRole(db,'review');
 const ui=f.ui(async(path,data)=>{
  const response=await channel(signedRequest(path,data));expect(response.status).toBe(200);
  const body=await response.json() as any;if(body.offer?.op==='run')toggleRole(db,'review');return body;
 });
 await exchange(db,node,ui,f.signal);
 expect(f.launched()).toBe(false);
 expect(central.query('SELECT id FROM node_refusal').values()).toEqual([[projectReview.id]]);
 expect(verifyProject(central,projectReview,projectReview.digest,f.pin)).toMatchObject({state:'refused',reason:'declined'});
}));
test('project result is delivered by lookup after turning role off and reopening both ledgers',()=>withPilot(async f=>{
 for(const first of [true,false]){
  using central=f.central(),db=f.local();const channel=deviceChannel(central),node=runtime(db);
  if(first){central.run('DELETE FROM node_dispatch');enqueue(central,f.pin,projectReview);enable(node);toggleRole(db,'review')}
  else toggleRole(db,'review');
  const ui=f.ui(async(path,data)=>{
   if(first&&JSON.parse((data as any).payload).body.op==='result')throw Error('delivery lost');
   const response=await channel(signedRequest(path,data));expect(response.status).toBe(200);
   const body=await response.json() as any;if(body.offer)expect(body.offer.op).toBe(first?'run':'lookup');return body;
  });
  if(first)await expect(exchange(db,node,ui,f.signal)).rejects.toThrow('delivery lost');
  else await exchange(db,node,ui,f.signal);
  expect(central.query('select state from node_dispatch').values()).toEqual([[first?'pending':'finished']]);
 }
}));

const reviewPart=reviewPartTask({
 repo:'RayforceDB/example',number:1,base:'a'.repeat(40),head:'b'.repeat(40),round:1,
 manifest:'c'.repeat(64),index:0,total:2,source:projectReview.source,
});
const [partHeader,...partInstructions]=reviewPart.instruction.split('\n');
const wrongSourceHeader=JSON.stringify([...JSON.parse(partHeader).slice(0,9),'0'.repeat(64)]);
const wrongSourceId=createHash('sha256').update(wrongSourceHeader).digest('hex').slice(0,32);
const wrongSourcePart=makeTask(wrongSourceId,reviewPart.base,'review',
 [wrongSourceHeader,...partInstructions].join('\n'),reviewPart.source);

test('only signed polls with matching part support and Reviews enabled receive new parts',()=>withPilot(async f=>{
 using central=f.central();
 const channel=deviceChannel(central);
 central.run('DELETE FROM node_dispatch');
 enqueue(central,f.pin,wrongSourcePart);
 enqueue(central,f.pin,reviewPart);
 enqueue(central,f.pin,projectReview);
 enqueue(central,f.pin,task);
 const poll=async (fields:object)=>{
  const response=await channel(f.request({op:'poll',limit:1,held:0,...fields}));
  expect(response.status).toBe(200);
  return response.json();
 };
 const signed=await f.request({op:"poll",limit:1,held:0,projectRoles:["review"]}).json() as any;
 const changed=JSON.parse(signed.payload);
 changed.body.reviewPart=reviewPartFormat;
 expect((await channel(signedRequest('/node/v1',{...signed,payload:JSON.stringify(changed)}))).status).toBe(403);
 expect(await poll({})).toEqual({offer:{op:'run',task}});
 expect(await poll({projectRoles:['review']})).toEqual({offer:{op:'run',task:projectReview}});
 expect(await poll({projectRoles:['review'],reviewPart:'kinetic.review-part.v2'}))
  .toEqual({offer:{op:'lookup',task}});
 expect(await poll({projectRoles:[],reviewPart:reviewPartFormat})).toEqual({offer:{op:'lookup',task:projectReview}});
 expect(await poll({projectRoles:['code'],reviewPart:reviewPartFormat})).toEqual({offer:{op:'lookup',task}});
 expect(await poll({projectRoles:['review'],reviewPart:reviewPartFormat})).toEqual({offer:{op:'run',task:reviewPart}});
 expect(central.query('SELECT state FROM node_dispatch WHERE id=?').get(wrongSourcePart.id)).toEqual({state:'queued'});

 central.run('DELETE FROM node_dispatch WHERE id NOT IN (?,?)',[reviewPart.id,wrongSourcePart.id]);
 expect(await poll({})).toEqual({offer:null});
 expect(await poll({projectRoles:['review']})).toEqual({offer:null});
 expect(await poll({projectRoles:[],reviewPart:reviewPartFormat,limit:0})).toEqual({offer:{op:'lookup',task:reviewPart}});

 // Even a part already marked pending must pass canonical validation for a result.
 expect(nextDispatch(central,f.pin,true,wrongSourcePart.digest)?.op).toBe('run');
 const result=await channel(f.request({op:'result',id:wrongSourcePart.id,digest:wrongSourcePart.digest,output:'fixture'}));
 expect(result.status).toBe(403);
}));

test('review part result survives delivery loss, restart and Reviews opt-out',()=>withPilot(async f=>{
 for(const first of [true,false]){
  using central=f.central(),db=f.local();
  const channel=deviceChannel(central),node=runtime(db);
  if(first){
   central.run('DELETE FROM node_dispatch');
   enqueue(central,f.pin,reviewPart);
   enable(node);toggleRole(db,'review');
  }else expect(toggleRole(db,'review')).toEqual([]);
  const ui=f.ui(async(path,data)=>{
   const {body}=JSON.parse((data as {payload:string}).payload);
   if(body.op==='poll'){
    expect(body.reviewPart).toBe(reviewPartFormat);
    expect(body.projectRoles).toEqual(first?['review']:[]);
   }
   if(first&&body.op==='result')throw Error('part result delivery lost');
   const response=await channel(signedRequest(path,data));
   expect(response.status).toBe(200);
   const reply=await response.json() as any;
   if(body.op==='poll')expect(reply).toEqual({offer:{op:first?'run':'lookup',task:reviewPart}});
   return reply;
  });
  if(first)await expect(exchange(db,node,ui,f.signal)).rejects.toThrow('part result delivery lost');
  else await exchange(db,node,ui,f.signal);
  expect(central.query('SELECT state FROM node_dispatch').values()).toEqual([[first?'pending':'finished']]);
 }
 expect(f.launched()).toBe(true);
}));

test('client rejects a forged part and durably refuses a grant after Reviews opt-out',()=>withPilot(async f=>{
 using central=f.central(),db=f.local();
 const channel=deviceChannel(central),node=runtime(db);
 enable(node);toggleRole(db,'review');
 const forged=f.ui(async(_path,data)=>{
  expect(JSON.parse((data as {payload:string}).payload).body.op).toBe('poll');
  return {offer:{op:'run',task:wrongSourcePart}};
 });
 await expect(exchange(db,node,forged,f.signal)).rejects.toThrow('canonical packet');
 expect(node.lookup(wrongSourcePart)).toBeNull();

 central.run('DELETE FROM node_dispatch');
 enqueue(central,f.pin,reviewPart);
 const withdrawn=f.ui(async(path,data)=>{
  const response=await channel(signedRequest(path,data));
  expect(response.status).toBe(200);
  const reply=await response.json() as any;
  if(reply.offer?.op==='run')toggleRole(db,'review');
  return reply;
 });
 await exchange(db,node,withdrawn,f.signal);
 expect(node.lookup(reviewPart)).toEqual({op:'refused',reason:'declined'});
 expect(central.query('SELECT id,reason FROM node_refusal_reason').get()).toEqual({id:reviewPart.id,reason:'declined'});
 expect(f.launched()).toBe(false);
}));

import {admitParts} from './part-admit';
import {reviewParts,collectParts} from './part-receipts';
test('approved parts flow through signed polls to verified receipts without implicit approval',()=>withPilot(async f=>{
 using central=f.central(),db=f.local();
 central.run('DELETE FROM node_dispatch');
 const pick={repo:'RayforceDB/example',number:5,role:'review' as const,round:1,base:'a'.repeat(40),head:'b'.repeat(40)};
 const files=['one','two'].map(filename=>({filename,status:'modified',additions:1,deletions:1}));
 const patch=files.map(({filename:n})=>`diff --git a/${n} b/${n}\n--- a/${n}\n+++ b/${n}\n@@ -1 +1 @@\n-x\n+${'ü'.repeat(17000)}\n`).join('');
 const read=async(path:string)=>path.includes('/files?')?JSON.stringify(files):path.includes('/compare/')?patch:JSON.stringify({number:5,state:'open',draft:false,changed_files:2,additions:2,deletions:2,base:{sha:pick.base,repo:{full_name:pick.repo,private:false}},head:{sha:pick.head,repo:{private:false}}});
 const {manifest}=await reviewParts(pick,read);
 const channel=deviceChannel(central),node=runtime(db);
 const ui=f.ui(async(path,data)=>(await channel(signedRequest(path,data))).json());
 enable(node);toggleRole(db,'review');
 expect((await admitParts(central,pick,manifest,f.pin,read)).state).toBe('queued');
 for(const state of ['incomplete','integration-required']){
  await exchange(db,node,ui,f.signal);
  expect((await collectParts(central,pick,manifest,f.pin,read)).state).toBe(state);
 }
 expect((await admitParts(central,pick,manifest,f.pin,read)).state).toBe('existing');
},JSON.stringify({verdict:'pass',summary:'fixture'})));

test('invalid slot reports are denied without touching telemetry or grants',()=>withPilot(async f=>{
 using central=f.central();
 const channel=deviceChannel(central);
 expect((await channel(f.request({op:'poll',limit:0,held:0}))).status).toBe(200);
 const before=central.query('select held,slot_limit,available from panel_poll').all();
 const states=()=>central.query('select state from node_dispatch').values();
 const queued=states();
 for(const invalid of [
  {limit:65,held:0},{limit:-1,held:0},{limit:1,held:0.5},{limit:1,held:-1},{limit:1,held:65},
  {limit:1,held:Number.MAX_SAFE_INTEGER+1},{limit:'1',held:0},{held:0},{limit:1},
 ]){
  expect((await channel(f.request({op:'poll',...invalid}))).status).toBe(403);
  expect((await channel(f.request({op:'heartbeat',...invalid}))).status).toBe(403);
 }
 expect(central.query('select held,slot_limit,available from panel_poll').all()).toEqual(before);
 expect(states()).toEqual(queued);
}));

test('channel errors follow the documented contract',()=>withPilot(async f=>{
 using central=f.central();
 const channel=deviceChannel(central);
 const poll={op:'poll',limit:0,held:0};
 const answer=async(req:Request)=>{const r=await channel(req);return {status:r.status,body:await r.json() as any}};
 // A charset parameter is still JSON.
 const signed=await f.request(poll).json() as object;
 expect((await channel(new Request('https://fixture.invalid/node/v1',{method:'POST',headers:{'Content-Type':'application/json; charset=utf-8'},body:JSON.stringify(signed)}))).status).toBe(200);
 // Skewed clocks are named, with the hub's time.
 const skewed=await answer(f.request(poll,Date.now()-120000));
 expect(skewed.status).toBe(403);
 expect(skewed.body.error).toBe('clock');
 expect(Math.abs(skewed.body.now-Date.now())).toBeLessThan(5000);
 // Replays and malformed envelopes are indistinct denials.
 const once=f.request(poll);const replay=once.clone() as unknown as Request;
 expect((await channel(once)).status).toBe(200);
 expect(await answer(replay)).toEqual({status:403,body:{error:'denied'}});
 expect(await answer(signedRequest('/node/v1',{key:1}))).toEqual({status:403,body:{error:'denied'}});
 expect(await answer(new Request('https://fixture.invalid/node/v1',{method:'POST',headers:{'Content-Type':'application/json'},body:'{'}))).toEqual({status:403,body:{error:'denied'}});
 // Oversized bodies are refused before parsing.
 const big='x'.repeat(1<<20);
 expect((await channel(new Request('https://fixture.invalid/node/v1',{method:'POST',headers:{'Content-Type':'application/json'},body:big}))).status).toBe(413);
 // A revoked key can tell that it must pair again.
 central.run('DELETE FROM device_pair_keys');
 expect(await answer(f.request(poll))).toEqual({status:401,body:{error:'unknown-device'}});
 // Storage failures are retryable, not denials.
 central.run('INSERT INTO device_pair_keys(public_key) VALUES(?)',[JSON.parse(JSON.stringify(signed)).key]);
 central.run('DROP TABLE panel_poll');central.run('CREATE VIEW panel_poll AS SELECT 1 AS node_pin');
 expect(await answer(f.request(poll))).toEqual({status:503,body:{error:'unavailable'}});
}));

import {addWork,attemptTask} from './open-queue';
import {githubPairing} from './github-pair';
test('signed polls take open work for their GitHub account, never on their own PR',()=>withPilot(async f=>{
 using central=f.central();
 const channel=deviceChannel(central);
 githubPairing(central,{clientId:'Iv1.0123456789abcdef'});
 central.run('DELETE FROM node_dispatch');
 const pr={repo:'octo/project',number:3,base:'a'.repeat(40),head:'b'.repeat(40),role:'review' as const,source:'diff --git a/x b/x\n'};
 addWork(central,{...pr,authorId:1001});
 const poll=async(fields:object)=>(await channel(f.request({op:'poll',limit:1,held:0,projectRoles:['review'],...fields}))).json();
 // Operator-paired devices have no account, so they take no open work.
 expect(await poll({})).toEqual({offer:null});
 central.run('UPDATE device_pair_keys SET github_id=1001');
 expect(await poll({})).toEqual({offer:null});
 central.run('UPDATE device_pair_keys SET github_id=2002');
 expect(await poll({projects:['other/repo']})).toEqual({offer:null});
 expect(await poll({projects:['octo/project']})).toEqual({offer:{op:'run',task:attemptTask(pr,1)}});
 expect((await channel(f.request({op:'poll',limit:1,held:0,projectRoles:['review'],projects:'all'}))).status).toBe(403);
}));

import {changeScope} from '../node/project-scope';
test('a node sends its project list only when the contributor chose one',()=>withPilot(async f=>{
 using db=f.local();
 const node=runtime(db);enable(node);
 const bodies:any[]=[];
 const ui=f.ui(async(_path,data)=>{bodies.push(JSON.parse((data as {payload:string}).payload).body);return {offer:null}});
 await exchange(db,node,ui,f.signal);
 changeScope(db,'add',['octo/project']);
 await exchange(db,node,ui,f.signal);
 changeScope(db,'all');
 await exchange(db,node,ui,f.signal);
 expect(bodies.map(b=>b.projects)).toEqual([undefined,['octo/project'],undefined]);
}));
