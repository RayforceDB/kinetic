import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
// Contract under test (node-pull.ts is written separately; these tests are black-box):
// servePull(db,host,nodeCert) listens for one loopback TLS connection from the pinned node,
// takes at most one dispatch from the controller ledger, and resolves done with
// 'idle' (nothing offered), 'pending' (node holds the role, no output yet) or 'finished'
// (result recorded in the controller ledger). visitPull makes that one connection and
// applies the node's own local policy and role ledger.
// The node_dispatch key for a node is the lowercase hex SHA-256 of its certificate's DER
// SubjectPublicKeyInfo, i.e. the part of identityPin(cert) after '/'.
import {servePull,visitPull} from './node-pull';
import {enqueue,initDispatch,nextDispatch} from './node-dispatch';
import {availability,init,pause,setLimit} from './node-policy';
import {makeTask,checkTask} from './role-packet';
import {admitRole,recoverRole,roleFailure} from './role-slots';
import {GenerationFailed,ProviderError} from './local-model';
import {identityPin} from './tls-attempt';
const nodePin=(cert:string)=>identityPin(cert).split('/')[1];
type Task=ReturnType<typeof checkTask>;
type Id={key:string,cert:string};

// Throwaway self-signed identities, delivered only through anonymous pipes.
function identity():Id{
 const p=Bun.spawnSync(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout','-','-out','-'],{env:{PATH:process.env.PATH}});
 if(p.exitCode)throw Error('Cannot create test identity');
 const text=p.stdout.toString(),i=text.indexOf('-----BEGIN CERTIFICATE');
 return {key:text.slice(0,i),cert:text.slice(i)};
}
// Generated text is opaque data: compared and stored, never evaluated.
const big=(label:string)=>`// ${label}\nthrow Error("${label} was executed");\n`+'x'.repeat(9*1024)+'\n';
const base='b'.repeat(40);
const hex=(c:string)=>c.repeat(32);

// Controller-side ledger inspection, read through the existing node_dispatch schema.
function row(db:Database,id:string){
 return db.query('SELECT state,result FROM node_dispatch WHERE id=?').get(id) as {state:string,result:string|null}|null;
}
function recorded(db:Database,task:Task){
 const r=row(db,task.id);
 expect(r?.state).toBe('finished');
 return JSON.parse(r!.result!) as {id:string,digest:string,output:string};
}

function harness(){
 const dir=mkdtempSync(join(tmpdir(),'kin-node-pull-'));
 const dbs:Database[]=[];
 const open=(name:string,readonly=false)=>{
  const db=new Database(join(dir,name),readonly?{readonly:true}:{create:true});dbs.push(db);return db;
 };
 const controller=()=>{const db=open('controller.db');initDispatch(db);return db};
 const node=(name:string,limit:number)=>{const db=open(name);init(db);setLimit(db,limit);return db};
 const close=(db:Database)=>{db.close();dbs.splice(dbs.indexOf(db),1)};
 const cleanup=()=>{for(const db of dbs)db.close();rmSync(dir,{recursive:true,force:true})};
 return {open,controller,node,close,cleanup};
}

function counter(output:()=>string,wait?:Promise<void>){
 const calls:Task[]=[];
 const generate=async(task:Task)=>{
  calls.push(task);
  expect(Object.isFrozen(task)).toBe(true);
  if(wait)await wait;
  return output();
 };
 return {calls,generate};
}

// One servePull listener and one visitPull connection.
async function pull(ctrl:Database,host:{key:string,cert:string,ca:string[]},node:Id,nodeDb:Database,
 generate:(t:Task)=>Promise<string>,accept:(t:Task)=>boolean=()=>true,controller=host.cert,serveAs=node.cert){
 const served=await servePull(ctrl,host,serveAs);
 const visit=visitPull(nodeDb,{...node,controller,accept},served.port,generate);
 visit.catch(()=>{});
 return {done:served.done,visit};
}
const statuses=async(...p:Promise<unknown>[])=>(await Promise.allSettled(p)).map(r=>r.status);

test('a paused or full node stays idle and keeps queued work queued',async()=>{
 const h=harness();
 const c=identity(),n=identity();
 const host={...c,ca:[n.cert]},pin=nodePin(n.cert);
 const gate=Promise.withResolvers<void>();
 const out=big('code output');
 const gen=counter(()=>out,gate.promise);
 try{
  const ctrl=h.controller(),nodeDb=h.node('node.db',0);
  // Nothing queued, paused: idle.
  let p=await pull(ctrl,host,n,nodeDb,gen.generate);
  expect(await p.done).toBe('idle');await p.visit;
  const first=makeTask(hex('1'),base,'code','Implement the change.',big('source'));
  const second=makeTask(hex('2'),base,'code','Implement another change.',big('source 2'));
  expect(enqueue(ctrl,pin,first)).toBe(true);
  // Queued, still paused: idle, and the run grant is not consumed.
  for(let i=0;i<2;i++){
   p=await pull(ctrl,host,n,nodeDb,gen.generate);
   expect(await p.done).toBe('idle');await p.visit;
  }
  expect(row(ctrl,first.id)?.state).toBe('queued');
  expect(gen.calls).toEqual([]);
  expect(recoverRole(nodeDb,first.id,first.digest)).toBeNull();

  // Local limit raised: the node claims and reports pending while generation is held.
  setLimit(nodeDb,1);
  const running=await pull(ctrl,host,n,nodeDb,gen.generate);
  expect(await running.done).toBe('pending');
  expect(row(ctrl,first.id)?.state).toBe('pending');
  expect(availability(nodeDb)).toMatchObject({limit:1,held:1,available:0});

  // Full node: a new queued task is not granted, the held one is only looked up.
  expect(enqueue(ctrl,pin,second)).toBe(true);
  p=await pull(ctrl,host,n,nodeDb,gen.generate);
  expect(await p.done).toBe('pending');await p.visit;
  expect(row(ctrl,second.id)?.state).toBe('queued');
  expect(gen.calls.map(t=>t.id)).toEqual([first.id]);

  // Pause while held: held work still finishes and is collected by lookup.
  pause(nodeDb);
  gate.resolve();await running.visit;
  p=await pull(ctrl,host,n,nodeDb,gen.generate);
  expect(await p.done).toBe('finished');await p.visit;
  expect(recorded(ctrl,first)).toEqual({id:first.id,digest:first.digest,output:out});
  // Paused with a slot free again: still idle, second never granted.
  expect(availability(nodeDb)).toMatchObject({limit:0,held:0});
  p=await pull(ctrl,host,n,nodeDb,gen.generate);
  expect(await p.done).toBe('idle');await p.visit;
  expect(row(ctrl,second.id)?.state).toBe('queued');
  expect(gen.calls).toEqual([first]);
 }finally{gate.resolve();h.cleanup()}
});

test('code, test and review roles recover after SQLite reopen and pause without regenerating',async()=>{
 const h=harness();
 const c=identity(),coder=identity(),tester=identity(),reviewer=identity();
 const host={...c,ca:[coder.cert,tester.cert,reviewer.cert]};
 const gate=Promise.withResolvers<void>();
 const source=big('source');
 const codeTask=makeTask(hex('1'),base,'code','Implement the change.',source);
 const testTask=makeTask(hex('2'),base,'test','Write tests for the change.',source);
 const codeOut=big('code output'),testOut=big('test output');
 const verdict='Review: generated code and tests are consistent.\n'+'r'.repeat(9*1024);
 const code=counter(()=>codeOut,gate.promise),tests=counter(()=>testOut,gate.promise),review=counter(()=>verdict);
 const accepted:Task[]=[];
 const accept=(t:Task)=>{accepted.push(t);return true};
 try{
  let ctrl=h.controller();
  let codeDb=h.node('code.db',1),testDb=h.node('test.db',1),reviewDb=h.node('review.db',1);
  expect(enqueue(ctrl,nodePin(coder.cert),codeTask)).toBe(true);
  expect(enqueue(ctrl,nodePin(tester.cert),testTask)).toBe(true);

  // Both authors start on separate nodes while generation is held.
  const codeRun=await pull(ctrl,host,coder,codeDb,code.generate,accept);
  expect(await codeRun.done).toBe('pending');
  const testRun=await pull(ctrl,host,tester,testDb,tests.generate,accept);
  expect(await testRun.done).toBe('pending');

  // Repeat pulls and a controller restart while pending: lookup only, no second launch.
  let p=await pull(ctrl,host,coder,codeDb,code.generate,accept);
  expect(await p.done).toBe('pending');await p.visit;
  h.close(ctrl);ctrl=h.controller();
  p=await pull(ctrl,host,coder,codeDb,code.generate,accept);
  expect(await p.done).toBe('pending');await p.visit;
  p=await pull(ctrl,host,tester,testDb,tests.generate,accept);
  expect(await p.done).toBe('pending');await p.visit;
  expect(code.calls).toEqual([codeTask]);expect(tests.calls).toEqual([testTask]);

  gate.resolve();await Promise.all([codeRun.visit,testRun.visit]);

  // Restart every database. Pause both author nodes; reopen the code node read-only.
  for(const db of [ctrl,codeDb,testDb])h.close(db);
  ctrl=h.controller();
  pause(codeDb=h.open('code.db'));h.close(codeDb);
  codeDb=h.open('code.db',true);
  testDb=h.open('test.db');pause(testDb);
  p=await pull(ctrl,host,coder,codeDb,code.generate,accept);
  expect(await p.done).toBe('finished');await p.visit;
  p=await pull(ctrl,host,tester,testDb,tests.generate,accept);
  expect(await p.done).toBe('finished');await p.visit;
  const codeResult=recorded(ctrl,codeTask),testResult=recorded(ctrl,testTask);
  expect(codeResult).toEqual({id:codeTask.id,digest:codeTask.digest,output:codeOut});
  expect(testResult).toEqual({id:testTask.id,digest:testTask.digest,output:testOut});
  // Collected work is not offered again.
  p=await pull(ctrl,host,coder,codeDb,code.generate,accept);
  expect(await p.done).toBe('idle');await p.visit;

  // Independent reviewer node reviews exactly the recovered author outputs.
  const combined=codeResult.output+testResult.output;
  expect(Buffer.byteLength(combined)).toBeGreaterThan(16384);
  const reviewTask=makeTask(hex('4'),base,'review','Review the combined change.',combined);
  expect(enqueue(ctrl,nodePin(reviewer.cert),reviewTask)).toBe(true);
  const reviewRun=await pull(ctrl,host,reviewer,reviewDb,review.generate,accept);
  expect(await reviewRun.done).toBe('pending');await reviewRun.visit;
  expect(recoverRole(reviewDb,reviewTask.id,reviewTask.digest)?.output).toBe(verdict);
  expect(row(ctrl,reviewTask.id)?.state).toBe('pending');

  for(const db of [ctrl,reviewDb])h.close(db);
  ctrl=h.controller();reviewDb=h.open('review.db');pause(reviewDb);
  p=await pull(ctrl,host,reviewer,reviewDb,review.generate,accept);
  expect(await p.done).toBe('finished');await p.visit;
  expect(recorded(ctrl,reviewTask)).toEqual({id:reviewTask.id,digest:reviewTask.digest,output:verdict});

  expect(code.calls).toEqual([codeTask]);
  expect(tests.calls).toEqual([testTask]);
  expect(review.calls).toEqual([reviewTask]);
  expect(review.calls[0].source).toBe(codeOut+testOut);
  // The node only ever judged the tasks assigned to it.
  for(const t of accepted)expect([codeTask,testTask,reviewTask]).toContainEqual(t);
 }finally{gate.resolve();h.cleanup()}
});

test('a lost or refused run grant never reruns, and only the pinned peers exchange',async()=>{
 const h=harness();
 const c=identity(),rogue=identity(),lost=identity(),picky=identity(),target=identity(),impostor=identity();
 const host={...c,ca:[lost.cert,picky.cert,target.cert,impostor.cert]};
 const out=()=>big('should not run');
 try{
  let ctrl=h.controller();

  // Grant committed but never delivered (controller stopped before sending).
  const lostDb=h.node('lost.db',1),lostGen=counter(out);
  const a=makeTask(hex('a'),base,'code','Implement A.',big('a'));
  enqueue(ctrl,nodePin(lost.cert),a);
  expect(nextDispatch(ctrl,nodePin(lost.cert),true)).toEqual({op:'run',task:a});
  h.close(ctrl);ctrl=h.controller();
  for(const paused of [false,true]){
   if(paused)pause(lostDb);
   const p=await pull(ctrl,host,lost,lostDb,lostGen.generate);
   expect(await statuses(p.done,p.visit)).toEqual(['rejected','rejected']);
  }
  setLimit(lostDb,1);
  const again=await pull(ctrl,host,lost,lostDb,lostGen.generate);
  expect(await statuses(again.done,again.visit)).toEqual(['rejected','rejected']);
  expect(lostGen.calls).toEqual([]);
  expect(recoverRole(lostDb,a.id,a.digest)).toBeNull();
  expect(availability(lostDb)).toMatchObject({held:0});
  expect(row(ctrl,a.id)?.state).toBe('pending');

  // Node refuses the delivered task: the grant is spent, later visits never launch it.
  const pickyDb=h.node('picky.db',1),pickyGen=counter(out);
  const b=makeTask(hex('b'),base,'test','Write tests for B.',big('b'));
  enqueue(ctrl,nodePin(picky.cert),b);
  const refused=await pull(ctrl,host,picky,pickyDb,pickyGen.generate,()=>false);
  const [doneR]=await Promise.allSettled([refused.done,refused.visit]);
  expect(doneR).toEqual({status:'fulfilled',value:'refused'});
  for(let i=0;i<2;i++){
   const p=await pull(ctrl,host,picky,pickyDb,pickyGen.generate);
   expect(await p.done).toBe('idle');
   await Promise.allSettled([p.visit]);
  }
  expect(pickyGen.calls).toEqual([]);
  expect(recoverRole(pickyDb,b.id,b.digest)).toBeNull();
  expect(row(ctrl,b.id)?.state).not.toBe('finished');
  const race=makeTask(hex('e'),base,'test','Pause during admission.',big('e'));
  enqueue(ctrl,nodePin(picky.cert),race);
  const late=await pull(ctrl,host,picky,pickyDb,pickyGen.generate,()=>{pause(pickyDb);return true});
  expect(await Promise.all([late.done,late.visit])).toEqual(['refused',undefined]);
  setLimit(pickyDb,1);
  const resumed=await pull(ctrl,host,picky,pickyDb,pickyGen.generate);
  expect(await Promise.all([resumed.done,resumed.visit])).toEqual(['idle',undefined]);
  expect(pickyGen.calls).toEqual([]);

  // Refusal committed locally but its reply never reached the controller.
  const missed=makeTask(hex("f"),base,"test","Recover refusal.",big("f"));
  enqueue(ctrl,nodePin(picky.cert),missed);
  expect(nextDispatch(ctrl,nodePin(picky.cert),true)?.op).toBe("run");
  expect(admitRole(pickyDb,missed.id,missed.digest,"claude",false)).toBe("refused");
  h.close(pickyDb);h.close(ctrl);ctrl=h.controller();
  const reopened=h.node("picky.db",1);
  const retry=await pull(ctrl,host,picky,reopened,pickyGen.generate);
  expect(await Promise.all([retry.done,retry.visit])).toEqual(["refused",undefined]);
  expect(nextDispatch(ctrl,nodePin(picky.cert),true)).toBeNull();
  expect(pickyGen.calls).toEqual([]);
  // Another trusted node connecting to a listener pinned to target gets nothing.
  const targetDb=h.node('target.db',1),impostorDb=h.node('impostor.db',1);
  const targetGen=counter(out),impostorGen=counter(out);
  const t=makeTask(hex('c'),base,'review','Review C.',big('c'));
  enqueue(ctrl,nodePin(target.cert),t);
  const wrongNode=await pull(ctrl,host,impostor,impostorDb,impostorGen.generate,()=>true,c.cert,target.cert);
  expect(await statuses(wrongNode.done)).toEqual(['rejected']);
  await Promise.allSettled([wrongNode.visit]);
  expect(row(ctrl,t.id)?.state).toBe('queued');
  expect(impostorGen.calls).toEqual([]);
  expect(recoverRole(impostorDb,t.id,t.digest)).toBeNull();

  // A listener with a different controller identity is refused by the node before any claim.
  const rogueDb=h.open('rogue.db');initDispatch(rogueDb);
  enqueue(rogueDb,nodePin(target.cert),t);
  const wrongController=await pull(rogueDb,{...rogue,ca:[target.cert]},target,targetDb,targetGen.generate,()=>true,c.cert);
  expect(await statuses(wrongController.visit)).toEqual(['rejected']);
  await Promise.allSettled([wrongController.done]);
  expect(targetGen.calls).toEqual([]);
  expect(recoverRole(targetDb,t.id,t.digest)).toBeNull();
  expect(availability(targetDb)).toMatchObject({held:0});
  expect(row(ctrl,t.id)?.state).toBe('queued');
 }finally{h.cleanup()}
});

// Generation that waits for the test to release it, then fails with the given error.
// Provider errors are constructed directly: no provider CLI is launched.
function failing(error:()=>unknown){
 const calls:Task[]=[];
 const gate=Promise.withResolvers<void>();
 const generate=async(task:Task):Promise<string>=>{
  calls.push(task);
  await gate.promise;
  throw error();
 };
 return {calls,gate,generate};
}

for(const kind of ['not-started','exited'] as const){
 test(`a ${kind} generation failure is recorded once, reported as failed, then never offered or retried`,async()=>{
  const h=harness();
  const c=identity(),n=identity();
  const host={...c,ca:[n.cert]},pin=nodePin(n.cert);
  const gen=failing(()=>new GenerationFailed(kind,`provider ${kind}`));
  const later=counter(()=>big('later output'),new Promise<void>(()=>{}));
  try{
   let ctrl=h.controller(),nodeDb=h.node('node.db',1);
   const task=makeTask(hex('1'),base,'code','Implement the change.',big('source'));
   const queued=makeTask(hex('2'),base,'code','Implement another change.',big('source 2'));
   expect(enqueue(ctrl,pin,task)).toBe(true);

   // The node claims and replies pending before generation ends.
   const run=await pull(ctrl,host,n,nodeDb,gen.generate);
   expect(await run.done).toBe('pending');
   expect(availability(nodeDb)).toMatchObject({limit:1,held:1,available:0});
   // While the role is held, a newly queued task is not granted.
   expect(enqueue(ctrl,pin,queued)).toBe(true);
   let p=await pull(ctrl,host,n,nodeDb,gen.generate);
   expect(await p.done).toBe('pending');await p.visit;
   expect(row(ctrl,queued.id)?.state).toBe('queued');

   // The typed failure is persisted locally and the visit resolves.
   gen.gate.resolve();
   expect(await run.visit).toBeUndefined();
   expect(roleFailure(nodeDb,task.id,task.digest,'claude')).toBe(kind);
   expect(recoverRole(nodeDb,task.id,task.digest)).toEqual({provider:'claude',output:null});
   expect(availability(nodeDb)).toMatchObject({limit:1,held:0,available:1});

   // Pause so the next pulls can only look up held work, not grant the queued task.
   pause(nodeDb);
   // The next pull reports the failure to the controller, which records no result.
   p=await pull(ctrl,host,n,nodeDb,gen.generate);
   expect(await Promise.all([p.done,p.visit])).toEqual(['failed',undefined]);
   expect(row(ctrl,task.id)?.state).not.toBe('finished');
   expect(row(ctrl,task.id)?.result).toBeNull();
   // The failed task is never offered again.
   p=await pull(ctrl,host,n,nodeDb,gen.generate);
   expect(await Promise.all([p.done,p.visit])).toEqual(['idle',undefined]);

   // Reopen both ledgers: the failure is still terminal on both sides.
   h.close(ctrl);h.close(nodeDb);
   ctrl=h.controller();nodeDb=h.open('node.db');
   expect(roleFailure(nodeDb,task.id,task.digest,'claude')).toBe(kind);
   expect(availability(nodeDb)).toMatchObject({limit:0,held:0,available:0});
   for(let i=0;i<2;i++){
    p=await pull(ctrl,host,n,nodeDb,gen.generate);
    expect(await Promise.all([p.done,p.visit])).toEqual(['idle',undefined]);
   }
   expect(row(ctrl,task.id)?.result).toBeNull();
   expect(row(ctrl,queued.id)?.state).toBe('queued');

   // The released slot admits the queued task; the failed one is never rerun.
   setLimit(nodeDb,1);
   const next=await pull(ctrl,host,n,nodeDb,later.generate);
   expect(await next.done).toBe('pending');
   expect(row(ctrl,queued.id)?.state).toBe('pending');
   expect(availability(nodeDb)).toMatchObject({limit:1,held:1,available:0});
   expect(later.calls).toEqual([queued]);
   expect(gen.calls).toEqual([task]);
   expect(roleFailure(nodeDb,queued.id,queued.digest,'claude')).toBeNull();
  }finally{gen.gate.resolve();h.cleanup()}
 });
}

for(const [label,error] of [
 ['an ordinary error',()=>Error('generation broke')],
 ['an unconfirmed provider exit',()=>new ProviderError('Could not confirm provider exit')],
] as const){
 test(`${label} rejects the visit and keeps the role held without a failure record`,async()=>{
  const h=harness();
  const c=identity(),n=identity();
  const host={...c,ca:[n.cert]},pin=nodePin(n.cert);
  const gen=failing(error);
  const other=counter(()=>big('should not run'));
  try{
   let ctrl=h.controller(),nodeDb=h.node('node.db',1);
   const task=makeTask(hex('1'),base,'code','Implement the change.',big('source'));
   const queued=makeTask(hex('2'),base,'code','Implement another change.',big('source 2'));
   expect(enqueue(ctrl,pin,task)).toBe(true);

   const run=await pull(ctrl,host,n,nodeDb,gen.generate);
   expect(await run.done).toBe('pending');
   gen.gate.resolve();
   expect(await statuses(run.visit)).toEqual(['rejected']);

   // Nothing terminal is recorded and the slot stays held.
   expect(roleFailure(nodeDb,task.id,task.digest,'claude')).toBeNull();
   expect(recoverRole(nodeDb,task.id,task.digest)).toEqual({provider:'claude',output:null});
   expect(availability(nodeDb)).toMatchObject({limit:1,held:1,available:0});

   // Later pulls only look the role up: still pending, no relaunch, no new grant.
   expect(enqueue(ctrl,pin,queued)).toBe(true);
   for(let i=0;i<2;i++){
    const p=await pull(ctrl,host,n,nodeDb,other.generate);
    expect(await Promise.all([p.done,p.visit])).toEqual(['pending',undefined]);
   }
   expect(row(ctrl,task.id)?.state).toBe('pending');
   expect(row(ctrl,queued.id)?.state).toBe('queued');

   // Reopen both ledgers: the role is still held and pending.
   h.close(ctrl);h.close(nodeDb);
   ctrl=h.controller();nodeDb=h.open('node.db');
   expect(roleFailure(nodeDb,task.id,task.digest,'claude')).toBeNull();
   expect(availability(nodeDb)).toMatchObject({limit:1,held:1,available:0});
   const p=await pull(ctrl,host,n,nodeDb,other.generate);
   expect(await Promise.all([p.done,p.visit])).toEqual(['pending',undefined]);
   expect(row(ctrl,task.id)?.state).toBe('pending');
   expect(row(ctrl,task.id)?.result).toBeNull();
   expect(row(ctrl,queued.id)?.state).toBe('queued');
   expect(gen.calls).toEqual([task]);
   expect(other.calls).toEqual([]);
  }finally{gen.gate.resolve();h.cleanup()}
 });
}
