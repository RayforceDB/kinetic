import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {connect,type TLSSocket} from 'node:tls';
// Contract under test (node-service.ts is written separately; these tests are black-box):
// startService(db,host,nodeCerts) opens one persistent loopback mTLS listener for a fixed set
// of node certificates. Each authenticated connection from one of those nodes is handled
// independently with the same one-poll exchange as servePull, keyed by that peer's own pin,
// so the unchanged visitPull client works against it. close() stops the listener and drops
// open connections. All state lives in the controller node_dispatch ledger, so a new service
// on a reopened database only looks up work that was already granted.
import {startService} from './node-service';
import {visitPull} from './node-pull';
import {enqueue,initDispatch} from './node-dispatch';
import {availability,init,pause,setLimit} from './node-policy';
import {makeTask,checkTask} from './role-packet';
import {recoverRole} from './role-slots';
import {identityPin} from './tls-attempt';
const nodePin=(cert:string)=>identityPin(cert).split('/')[1];
type Task=ReturnType<typeof checkTask>;
type Id={key:string,cert:string};
type Service=Awaited<ReturnType<typeof startService>>;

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

function row(db:Database,id:string){
 return db.query('SELECT state,result FROM node_dispatch WHERE id=?').get(id) as {state:string,result:string|null}|null;
}
// The service records a result after the node's reply, which can land after visitPull resolves.
async function until(check:()=>boolean,label:string,ms=2000){
 const end=Date.now()+ms;
 while(!check()){
  if(Date.now()>end)throw Error(`Timed out waiting for ${label}`);
  await Bun.sleep(10);
 }
}
async function recorded(db:Database,task:Task){
 await until(()=>row(db,task.id)?.state==='finished',`${task.id} finished`);
 return JSON.parse(row(db,task.id)!.result!) as {id:string,digest:string,output:string};
}

function harness(){
 const dir=mkdtempSync(join(tmpdir(),'kin-node-service-'));
 const dbs:Database[]=[];
 const services:Service[]=[];
 const raws:TLSSocket[]=[];
 const open=(name:string)=>{const db=new Database(join(dir,name),{create:true});dbs.push(db);return db};
 const controller=()=>{const db=open('controller.db');initDispatch(db);return db};
 const node=(name:string,limit:number)=>{const db=open(name);init(db);setLimit(db,limit);return db};
 const close=(db:Database)=>{db.close();dbs.splice(dbs.indexOf(db),1)};
 const serve=async(...args:Parameters<typeof startService>)=>{const s=await startService(...args);services.push(s);return s};
 const stop=async(s:Service)=>{services.splice(services.indexOf(s),1);await s.close()};
 const cleanup=async()=>{
  for(const s of raws)s.destroy();
  await Promise.allSettled(services.map(s=>s.close()));
  for(const db of dbs)db.close();
  rmSync(dir,{recursive:true,force:true});
 };
 return {open,controller,node,close,serve,stop,raws,cleanup};
}

function gated(output:()=>string){
 const calls:Task[]=[];
 let gate=Promise.withResolvers<void>();
 const generate=async(task:Task)=>{
  calls.push(task);
  expect(Object.isFrozen(task)).toBe(true);
  await gate.promise;
  return output();
 };
 return {calls,generate,release:()=>gate.resolve(),hold:()=>{gate=Promise.withResolvers<void>()}};
}

// One visitPull connection to a running service.
function visit(port:number,node:Id,controller:string,db:Database,generate:(t:Task)=>Promise<string>,accept:(t:Task)=>boolean=()=>true){
 const p=visitPull(db,{...node,controller,accept},port,generate);
 p.catch(()=>{});
 return p;
}

// A raw authenticated peer that speaks only as much of the protocol as the test asks.
async function rawPeer(h:{raws:TLSSocket[]},port:number,node:Id,controller:string){
 const socket=connect({host:'127.0.0.1',port,key:node.key,cert:node.cert,ca:controller,servername:'localhost',rejectUnauthorized:true});
 h.raws.push(socket);
 socket.on('error',()=>{});
 const closed=once(socket,'close').then(()=>true);
 let text='';
 socket.on('data',d=>{text+=d});
 await once(socket,'secureConnect');
 return {
  socket,closed,
  send:(line:string)=>socket.write(line),
  frame:async()=>{await until(()=>text.includes('\n'),'raw frame');return JSON.parse(text.slice(0,text.indexOf('\n')))},
 };
}

test('two nodes generate concurrently through one listener and pause independently',async()=>{
 const h=harness();
 const c=identity(),a=identity(),b=identity();
 const host={...c,ca:[a.cert,b.cert]};
 const outA=big('a output'),outB=big('b output'),outA2=big('a second output');
 const genA=gated(()=>genA.calls.length===1?outA:outA2),genB=gated(()=>outB);
 try{
  const ctrl=h.controller();
  const aDb=h.node('a.db',1),bDb=h.node('b.db',1);
  const ta=makeTask(hex('1'),base,'code','Implement A.',big('a source'));
  const tb=makeTask(hex('2'),base,'test','Write tests for B.',big('b source'));
  expect(enqueue(ctrl,nodePin(a.cert),ta)).toBe(true);
  expect(enqueue(ctrl,nodePin(b.cert),tb)).toBe(true);
  const svc=await h.serve(ctrl,host,[a.cert,b.cert]);
  expect(Number.isInteger(svc.port)&&svc.port>0).toBe(true);

  // Both nodes connect at once to the same port; both generations are held together.
  const runA=visit(svc.port,a,c.cert,aDb,genA.generate);
  const runB=visit(svc.port,b,c.cert,bDb,genB.generate);
  await until(()=>genA.calls.length===1&&genB.calls.length===1,'both generations started');
  expect(genA.calls).toEqual([ta]);expect(genB.calls).toEqual([tb]);
  expect(row(ctrl,ta.id)?.state).toBe('pending');expect(row(ctrl,tb.id)?.state).toBe('pending');
  expect(recoverRole(aDb,ta.id,ta.digest)).toEqual({provider:'claude',output:null});
  expect(recoverRole(bDb,tb.id,tb.digest)).toEqual({provider:'claude',output:null});

  // Concurrent repeat visits while held are lookups only.
  await Promise.all([visit(svc.port,a,c.cert,aDb,genA.generate),visit(svc.port,b,c.cert,bDb,genB.generate)]);
  expect(genA.calls).toEqual([ta]);expect(genB.calls).toEqual([tb]);

  // Pause A while held and let only A finish; B stays held and unaffected.
  pause(aDb);
  genA.release();await runA;
  await visit(svc.port,a,c.cert,aDb,genA.generate);
  expect(await recorded(ctrl,ta)).toEqual({id:ta.id,digest:ta.digest,output:outA});
  expect(row(ctrl,tb.id)?.state).toBe('pending');
  expect(recoverRole(bDb,tb.id,tb.digest)?.output).toBeNull();

  // Paused A is not granted new work while B is still running.
  const ta2=makeTask(hex('3'),base,'code','Implement A again.',big('a source 2'));
  expect(enqueue(ctrl,nodePin(a.cert),ta2)).toBe(true);
  await visit(svc.port,a,c.cert,aDb,genA.generate);
  expect(row(ctrl,ta2.id)?.state).toBe('queued');
  expect(genA.calls).toEqual([ta]);

  genB.release();await runB;
  await visit(svc.port,b,c.cert,bDb,genB.generate);
  expect(await recorded(ctrl,tb)).toEqual({id:tb.id,digest:tb.digest,output:outB});

  // Resume A: the queued task runs now, still through the same listener.
  setLimit(aDb,1);
  await visit(svc.port,a,c.cert,aDb,genA.generate);
  await visit(svc.port,a,c.cert,aDb,genA.generate);
  expect(await recorded(ctrl,ta2)).toEqual({id:ta2.id,digest:ta2.digest,output:outA2});
  expect(genA.calls).toEqual([ta,ta2]);expect(genB.calls).toEqual([tb]);
  expect(availability(aDb)).toMatchObject({held:0});expect(availability(bDb)).toMatchObject({held:0});
 }finally{genA.release();genB.release();await h.cleanup()}
},20000);

test('a stalled peer never blocks its sibling and its spent grant is not rerun',async()=>{
 const h=harness();
 const c=identity(),a=identity(),b=identity();
 const host={...c,ca:[a.cert,b.cert]};
 const outB=big('b output'),outB2=big('b second output');
 const genA=gated(()=>big('a should not run')),genB=gated(()=>genB.calls.length===1?outB:outB2);
 genA.release();genB.release();
 try{
  const ctrl=h.controller();
  const aDb=h.node('a.db',1),bDb=h.node('b.db',1);
  const ta=makeTask(hex('1'),base,'code','Implement A.',big('a source'));
  const tb=makeTask(hex('2'),base,'test','Write tests for B.',big('b source'));
  const tb2=makeTask(hex('3'),base,'review','Review B.',big('b source 2'));
  enqueue(ctrl,nodePin(a.cert),ta);
  enqueue(ctrl,nodePin(b.cert),tb);
  const svc=await h.serve(ctrl,host,[a.cert,b.cert]);

  // A connects and says nothing. B completes a full run and collection meanwhile.
  const silent=await rawPeer(h,svc.port,a,c.cert);
  await visit(svc.port,b,c.cert,bDb,genB.generate);
  await visit(svc.port,b,c.cert,bDb,genB.generate);
  expect(await recorded(ctrl,tb)).toEqual({id:tb.id,digest:tb.digest,output:outB});
  // A silent connection takes no grant.
  expect(row(ctrl,ta.id)?.state).toBe('queued');
  silent.socket.destroy();await silent.closed;

  // A polls, receives its run grant, then stalls before replying. B is still served.
  const stalled=await rawPeer(h,svc.port,a,c.cert);
  stalled.send(JSON.stringify({available:true})+'\n');
  expect(await stalled.frame()).toEqual({op:'run',task:{...ta}});
  expect(row(ctrl,ta.id)?.state).toBe('pending');
  enqueue(ctrl,nodePin(b.cert),tb2);
  await visit(svc.port,b,c.cert,bDb,genB.generate);
  await visit(svc.port,b,c.cert,bDb,genB.generate);
  expect(await recorded(ctrl,tb2)).toEqual({id:tb2.id,digest:tb2.digest,output:outB2});

  // close() completes while the stalled connection is still open, and drops it.
  await h.stop(svc);
  expect(await Promise.race([stalled.closed,Bun.sleep(1000).then(()=>false)])).toBe(true);

  // The grant went to the stalled connection; A's real node only looks it up and never launches.
  const again=await h.serve(ctrl,host,[a.cert,b.cert]);
  await expect(visit(again.port,a,c.cert,aDb,genA.generate)).rejects.toThrow();
  expect(genA.calls).toEqual([]);
  expect(recoverRole(aDb,ta.id,ta.digest)).toBeNull();
  expect(availability(aDb)).toMatchObject({held:0});
  expect(row(ctrl,ta.id)?.state).toBe('pending');
  expect(genB.calls).toEqual([tb,tb2]);
 }finally{await h.cleanup()}
},20000);

test('a controller restart on the same port looks up granted work without regenerating',async()=>{
 const h=harness();
 const c=identity(),a=identity(),b=identity();
 const outA=big('a output'),outB=big('b output');
 const genA=gated(()=>outA),genB=gated(()=>outB);
 try{
  let ctrl=h.controller();
  const aDb=h.node('a.db',1),bDb=h.node('b.db',1);
  const ta=makeTask(hex('1'),base,'code','Implement A.',big('a source'));
  const tb=makeTask(hex('2'),base,'test','Write tests for B.',big('b source'));
  enqueue(ctrl,nodePin(a.cert),ta);
  enqueue(ctrl,nodePin(b.cert),tb);
  let svc=await h.serve(ctrl,{...c,ca:[a.cert,b.cert]},[a.cert,b.cert]);
  const port=svc.port;
  const host={...c,ca:[a.cert,b.cert],bind:{address:'127.0.0.1',port}};

  const runA=visit(port,a,c.cert,aDb,genA.generate);
  const runB=visit(port,b,c.cert,bDb,genB.generate);
  await until(()=>genA.calls.length===1&&genB.calls.length===1,'both generations started');

  // Controller stops. A finishes while it is down; B is still generating.
  await h.stop(svc);
  await expect(visit(port,a,c.cert,aDb,genA.generate)).rejects.toThrow();
  genA.release();await runA;
  h.close(ctrl);ctrl=h.controller();
  expect(row(ctrl,ta.id)?.state).toBe('pending');
  expect(row(ctrl,tb.id)?.state).toBe('pending');

  // New service, same fixed port and node set, fresh connection to the reopened ledger.
  svc=await h.serve(ctrl,host,[a.cert,b.cert]);
  expect(svc.port).toBe(port);
  await Promise.all([visit(port,a,c.cert,aDb,genA.generate),visit(port,b,c.cert,bDb,genB.generate)]);
  expect(await recorded(ctrl,ta)).toEqual({id:ta.id,digest:ta.digest,output:outA});
  expect(row(ctrl,tb.id)?.state).toBe('pending');
  expect(genA.calls).toEqual([ta]);expect(genB.calls).toEqual([tb]);

  // B finishes after the restart and is collected by lookup.
  genB.release();await runB;
  await visit(port,b,c.cert,bDb,genB.generate);
  expect(await recorded(ctrl,tb)).toEqual({id:tb.id,digest:tb.digest,output:outB});

  // Another restart: collected work is never offered again.
  await h.stop(svc);h.close(ctrl);ctrl=h.controller();
  svc=await h.serve(ctrl,host,[a.cert,b.cert]);
  await Promise.all([visit(port,a,c.cert,aDb,genA.generate),visit(port,b,c.cert,bDb,genB.generate)]);
  expect(genA.calls).toEqual([ta]);expect(genB.calls).toEqual([tb]);
  expect(availability(aDb)).toMatchObject({held:0});expect(availability(bDb)).toMatchObject({held:0});
 }finally{genA.release();genB.release();await h.cleanup()}
},20000);

test('defaults to loopback; only listed nodes are served and a bad peer does not stop the listener',async()=>{
 const h=harness();
 const c=identity(),a=identity(),b=identity(),outsider=identity(),rogue=identity();
 // The outsider is trusted by TLS but is not in the service node set.
 const host={...c,ca:[a.cert,b.cert,outsider.cert]};
 const outA=big('a output');
 const genA=gated(()=>outA),genOut=gated(()=>big('outsider should not run'));
 genA.release();genOut.release();
 try{
  const ctrl=h.controller();
  await expect(startService(ctrl,{...host,bind:{address:'0.0.0.0',port:0}},[a.cert,b.cert])).rejects.toThrow();

  const aDb=h.node('a.db',1),outDb=h.node('outsider.db',1);
  const ta=makeTask(hex('1'),base,'code','Implement A.',big('a source'));
  const to=makeTask(hex('2'),base,'code','Implement outsider.',big('o source'));
  enqueue(ctrl,nodePin(a.cert),ta);
  enqueue(ctrl,nodePin(outsider.cert),to);
  const svc=await h.serve(ctrl,host,[a.cert,b.cert]);

  await expect(visit(svc.port,outsider,c.cert,outDb,genOut.generate)).rejects.toThrow();
  expect(row(ctrl,to.id)?.state).toBe('queued');
  expect(genOut.calls).toEqual([]);
  expect(recoverRole(outDb,to.id,to.digest)).toBeNull();

  // A node that refuses the controller identity never claims.
  await expect(visit(svc.port,a,rogue.cert,aDb,genA.generate)).rejects.toThrow();
  expect(row(ctrl,ta.id)?.state).toBe('queued');

  // A malformed poll is dropped without taking a grant.
  const bad=await rawPeer(h,svc.port,a,c.cert);
  bad.send('{"available":"yes"}\n');
  expect(await Promise.race([bad.closed,Bun.sleep(2000).then(()=>false)])).toBe(true);
  expect(row(ctrl,ta.id)?.state).toBe('queued');

  // The listener is still serving the listed node.
  await visit(svc.port,a,c.cert,aDb,genA.generate);
  await visit(svc.port,a,c.cert,aDb,genA.generate);
  expect(await recorded(ctrl,ta)).toEqual({id:ta.id,digest:ta.digest,output:outA});
  expect(genA.calls).toEqual([ta]);

  await h.stop(svc);
  await expect(visit(svc.port,a,c.cert,aDb,genA.generate)).rejects.toThrow();
 }finally{await h.cleanup()}
},20000);
