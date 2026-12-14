import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
// Contract under test (node-worker.ts is written separately; these tests are black-box):
// pollNode(db,local,port,generate,{signal,intervalMs}) keeps one node polling a loopback
// controller by repeated outbound visitPull visits, roughly every intervalMs, until signal aborts.
// - Generation is not serialized: a node with two free slots runs two tasks at once, and later
//   visits keep collecting while earlier generations are still held. Every run grant the node
//   receives is claimed locally, so no grant is spent without a local claim.
// - Local policy is read on every visit: pause stops new grants but held work is still collected.
// - A failed visit (controller down, connection refused) does not end the loop; the node
//   reconnects to a restarted controller on the same port and collects by lookup only.
// - Abort stops new visits and drains: the promise resolves (never rejects) only after every
//   started generation has settled and been stored locally. An already-aborted signal visits
//   nothing. No visit happens after the promise settles.
import {pollNode} from './node-worker';
import {startService} from './node-service';
import {enqueue,initDispatch} from './node-dispatch';
import {availability,init,pause,setLimit} from './node-policy';
import {makeTask,checkTask} from './role-packet';
import {recoverRole} from './role-slots';
import {identityPin} from './tls-attempt';
const nodePin=(cert:string)=>identityPin(cert).split('/')[1];
type Task=ReturnType<typeof checkTask>;
type Id={key:string,cert:string};
type Service=Awaited<ReturnType<typeof startService>>;
const intervalMs=100;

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
const task=(n:string,label:string)=>makeTask(hex(n),base,'code',`Implement ${label}.`,big(`${label} source`));
const outputOf=(t:Task)=>big(`${t.id} output`);

function row(db:Database,id:string){
 return db.query('SELECT state,result FROM node_dispatch WHERE id=?').get(id) as {state:string,result:string|null}|null;
}
async function until(check:()=>boolean,label:string,ms=4000){
 const end=Date.now()+ms;
 while(!check()){
  if(Date.now()>end)throw Error(`Timed out waiting for ${label}`);
  await Bun.sleep(10);
 }
}
async function recorded(db:Database,t:Task){
 await until(()=>row(db,t.id)?.state==='finished',`${t.id} finished`);
 return JSON.parse(row(db,t.id)!.result!) as {id:string,digest:string,output:string};
}
const expectRecorded=async(db:Database,t:Task)=>
 expect(await recorded(db,t)).toEqual({id:t.id,digest:t.digest,output:outputOf(t)});
// Several polling intervals with nothing allowed to change.
const quiet=()=>Bun.sleep(intervalMs*5);

// One held generation per task, released individually.
function gated(){
 const calls:Task[]=[];
 const gates=new Map<string,PromiseWithResolvers<void>>();
 const gate=(id:string)=>{let g=gates.get(id);if(!g){g=Promise.withResolvers<void>();gates.set(id,g)}return g};
 const generate=async(t:Task)=>{
  calls.push(t);
  expect(Object.isFrozen(t)).toBe(true);
  await gate(t.id).promise;
  return outputOf(t);
 };
 const ids=()=>calls.map(t=>t.id);
 return {calls,ids,generate,release:(t:Task)=>gate(t.id).resolve(),releaseAll:()=>{for(const t of calls)gate(t.id).resolve()}};
}

function track(p:Promise<void>){
 const s={settled:false,error:undefined as unknown};
 p.then(()=>{s.settled=true},e=>{s.settled=true;s.error=e});
 return s;
}

function harness(){
 const dir=mkdtempSync(join(tmpdir(),'kin-node-worker-'));
 const dbs:Database[]=[];
 const services:Service[]=[];
 const pollers:{abort:AbortController,run:Promise<void>}[]=[];
 const gens:ReturnType<typeof gated>[]=[];
 const open=(name:string)=>{const db=new Database(join(dir,name),{create:true});dbs.push(db);return db};
 const controller=()=>{const db=open('controller.db');initDispatch(db);return db};
 const node=(name:string,limit:number)=>{const db=open(name);init(db);setLimit(db,limit);return db};
 const close=(db:Database)=>{db.close();dbs.splice(dbs.indexOf(db),1)};
 const serve=async(...args:Parameters<typeof startService>)=>{const s=await startService(...args);services.push(s);return s};
 const stop=async(s:Service)=>{services.splice(services.indexOf(s),1);await s.close()};
 const gen=()=>{const g=gated();gens.push(g);return g};
 const poll=(db:Database,node:Id,controller:string,port:number,g:ReturnType<typeof gated>,accept:(t:Task)=>boolean=()=>true)=>{
  const abort=new AbortController();
  const run=pollNode(db,{...node,controller,accept},port,g.generate,{signal:abort.signal,intervalMs});
  run.catch(()=>{});
  pollers.push({abort,run});
  return {abort,run,state:track(run)};
 };
 const cleanup=async()=>{
  for(const p of pollers)p.abort.abort();
  for(const g of gens)g.releaseAll();
  await Promise.allSettled(pollers.map(p=>p.run));
  await Promise.allSettled(services.map(s=>s.close()));
  for(const db of dbs)db.close();
  rmSync(dir,{recursive:true,force:true});
 };
 return {controller,node,close,serve,stop,gen,poll,cleanup};
}

// Every grant the controller has spent on this node is backed by a local claim.
function claimedEverywhere(ctrl:Database,nodeDb:Database,tasks:Task[]){
 for(const t of tasks){
  if(row(ctrl,t.id)?.state==='queued')continue;
  expect(recoverRole(nodeDb,t.id,t.digest)).not.toBeNull();
 }
}

test('two slots generate concurrently and later visits collect while generation is held',async()=>{
 const h=harness();
 const c=identity(),a=identity();
 const g=h.gen();
 try{
  const ctrl=h.controller();
  const aDb=h.node('a.db',2);
  const t1=task('1','one'),t2=task('2','two'),t3=task('3','three');
  for(const t of [t1,t2,t3])expect(enqueue(ctrl,nodePin(a.cert),t)).toBe(true);
  const svc=await h.serve(ctrl,{...c,ca:[a.cert]},[a.cert]);
  const p=h.poll(aDb,a,c.cert,svc.port,g);

  // Both slots fill without either generation finishing; the third task waits.
  await until(()=>g.calls.length===2,'two generations started');
  expect(g.ids()).toEqual([t1.id,t2.id]);
  await quiet();
  expect(g.calls.length).toBe(2);
  expect(row(ctrl,t3.id)?.state).toBe('queued');
  expect(row(ctrl,t1.id)?.state).toBe('pending');expect(row(ctrl,t2.id)?.state).toBe('pending');
  expect(availability(aDb)).toMatchObject({limit:2,held:2,available:0});
  claimedEverywhere(ctrl,aDb,[t1,t2,t3]);

  // Release the second one first: it is collected while the first is still held,
  // and its freed slot goes to the third task.
  g.release(t2);
  await expectRecorded(ctrl,t2);
  await until(()=>g.calls.length===3,'third generation started');
  expect(g.ids()).toEqual([t1.id,t2.id,t3.id]);
  expect(row(ctrl,t1.id)?.state).toBe('pending');
  expect(recoverRole(aDb,t1.id,t1.digest)?.output).toBeNull();

  g.release(t1);g.release(t3);
  await expectRecorded(ctrl,t1);
  await expectRecorded(ctrl,t3);
  await quiet();
  expect(g.ids()).toEqual([t1.id,t2.id,t3.id]);
  expect(availability(aDb)).toMatchObject({held:0,available:2});
  expect(p.state.settled).toBe(false);
  claimedEverywhere(ctrl,aDb,[t1,t2,t3]);
 }finally{await h.cleanup()}
},20000);

test('pause while held still collects but grants nothing new until the limit is restored',async()=>{
 const h=harness();
 const c=identity(),a=identity(),b=identity();
 const ga=h.gen(),gb=h.gen();
 try{
  const ctrl=h.controller();
  const aDb=h.node('a.db',2),bDb=h.node('b.db',1);
  const t1=task('1','a one'),t2=task('2','a two'),tb=task('4','b one');
  enqueue(ctrl,nodePin(a.cert),t1);enqueue(ctrl,nodePin(a.cert),t2);
  enqueue(ctrl,nodePin(b.cert),tb);
  const svc=await h.serve(ctrl,{...c,ca:[a.cert,b.cert]},[a.cert,b.cert]);
  const pa=h.poll(aDb,a,c.cert,svc.port,ga);
  const pb=h.poll(bDb,b,c.cert,svc.port,gb);
  await until(()=>ga.calls.length===2&&gb.calls.length===1,'all generations started');

  // Pause A while both of its slots are held, then queue more work for it.
  pause(aDb);
  const t3=task('3','a three');
  enqueue(ctrl,nodePin(a.cert),t3);
  ga.release(t1);ga.release(t2);
  await expectRecorded(ctrl,t1);
  await expectRecorded(ctrl,t2);
  await quiet();
  expect(row(ctrl,t3.id)?.state).toBe('queued');
  expect(ga.ids()).toEqual([t1.id,t2.id]);
  expect(availability(aDb)).toMatchObject({limit:0,held:0,available:0});

  // B is unaffected by A's pause and is still held.
  expect(row(ctrl,tb.id)?.state).toBe('pending');
  gb.release(tb);
  await expectRecorded(ctrl,tb);

  // Restoring the limit lets the same running poller take the queued task.
  setLimit(aDb,1);
  await until(()=>ga.calls.length===3,'resumed generation started');
  ga.release(t3);
  await expectRecorded(ctrl,t3);
  expect(ga.ids()).toEqual([t1.id,t2.id,t3.id]);
  expect(gb.ids()).toEqual([tb.id]);
  expect(pa.state.settled).toBe(false);expect(pb.state.settled).toBe(false);
  claimedEverywhere(ctrl,aDb,[t1,t2,t3]);
 }finally{await h.cleanup()}
},20000);

test('failed visits do not end polling and a restarted controller is collected by lookup',async()=>{
 const h=harness();
 const c=identity(),a=identity();
 const g=h.gen();
 try{
  let ctrl=h.controller();
  const aDb=h.node('a.db',2);
  const t1=task('1','one'),t2=task('2','two');
  enqueue(ctrl,nodePin(a.cert),t1);enqueue(ctrl,nodePin(a.cert),t2);
  let svc=await h.serve(ctrl,{...c,ca:[a.cert]},[a.cert]);
  const port=svc.port;
  const host={...c,ca:[a.cert],bind:{address:'127.0.0.1',port}};
  const p=h.poll(aDb,a,c.cert,port,g);
  await until(()=>g.calls.length===2,'two generations started');

  // Controller goes away. Visits fail for several intervals; one generation finishes meanwhile.
  await h.stop(svc);
  await quiet();
  g.release(t1);
  await until(()=>recoverRole(aDb,t1.id,t1.digest)?.output!=null,'t1 stored locally');
  await quiet();
  expect(p.state.settled).toBe(false);
  h.close(ctrl);ctrl=h.controller();
  expect(row(ctrl,t1.id)?.state).toBe('pending');expect(row(ctrl,t2.id)?.state).toBe('pending');

  // Same port, reopened ledger: the finished task is collected without regenerating.
  svc=await h.serve(ctrl,host,[a.cert]);
  expect(svc.port).toBe(port);
  await expectRecorded(ctrl,t1);
  expect(row(ctrl,t2.id)?.state).toBe('pending');
  expect(g.ids()).toEqual([t1.id,t2.id]);

  // The other one finishes after the restart; new work is granted through the new listener.
  g.release(t2);
  await expectRecorded(ctrl,t2);
  const t3=task('3','three');
  enqueue(ctrl,nodePin(a.cert),t3);
  await until(()=>g.calls.length===3,'new work after restart');
  g.release(t3);
  await expectRecorded(ctrl,t3);

  // A second restart never re-offers collected work.
  await h.stop(svc);h.close(ctrl);ctrl=h.controller();
  svc=await h.serve(ctrl,host,[a.cert]);
  await quiet();
  expect(g.ids()).toEqual([t1.id,t2.id,t3.id]);
  expect(availability(aDb)).toMatchObject({held:0});
  claimedEverywhere(ctrl,aDb,[t1,t2,t3]);

  // Abort while the controller is down still resolves.
  await h.stop(svc);
  p.abort.abort();
  await expect(Promise.race([p.run.then(()=>'resolved'),Bun.sleep(2000).then(()=>'stuck')])).resolves.toBe('resolved');
 }finally{await h.cleanup()}
},20000);

test('abort stops new visits, drains held generations and leaves results for the next poller',async()=>{
 const h=harness();
 const c=identity(),a=identity();
 const g=h.gen(),later=h.gen();
 try{
  const ctrl=h.controller();
  const aDb=h.node('a.db',2);

  // An already-aborted signal visits nothing.
  const t1=task('1','one'),t2=task('2','two');
  enqueue(ctrl,nodePin(a.cert),t1);enqueue(ctrl,nodePin(a.cert),t2);
  const svc=await h.serve(ctrl,{...c,ca:[a.cert]},[a.cert]);
  const gone=new AbortController();gone.abort();
  await pollNode(aDb,{...a,controller:c.cert,accept:()=>true},svc.port,g.generate,{signal:gone.signal,intervalMs});
  await quiet();
  expect(row(ctrl,t1.id)?.state).toBe('queued');expect(row(ctrl,t2.id)?.state).toBe('queued');
  expect(g.calls).toEqual([]);

  // Abort with both slots held: the promise waits for both generations.
  const p=h.poll(aDb,a,c.cert,svc.port,g);
  await until(()=>g.calls.length===2,'two generations started');
  p.abort.abort();
  const t3=task('3','three');
  enqueue(ctrl,nodePin(a.cert),t3);
  await quiet();
  expect(p.state.settled).toBe(false);
  g.release(t1);
  await until(()=>recoverRole(aDb,t1.id,t1.digest)?.output!=null,'t1 stored locally');
  await quiet();
  expect(p.state.settled).toBe(false);
  g.release(t2);
  await expect(Promise.race([p.run.then(()=>'resolved'),Bun.sleep(2000).then(()=>'stuck')])).resolves.toBe('resolved');
  expect(recoverRole(aDb,t2.id,t2.digest)?.output).toBe(outputOf(t2));

  // Nothing visits after abort, even once slots are free again.
  await quiet();
  expect(row(ctrl,t3.id)?.state).toBe('queued');
  expect(g.ids()).toEqual([t1.id,t2.id]);
  expect(availability(aDb)).toMatchObject({held:0,available:2});

  // A new poller on the same node database reports the drained results without regenerating.
  const q=h.poll(aDb,a,c.cert,svc.port,later);
  await expectRecorded(ctrl,t1);
  await expectRecorded(ctrl,t2);
  await until(()=>later.calls.length===1,'queued work picked up');
  expect(later.ids()).toEqual([t3.id]);
  later.release(t3);
  await expectRecorded(ctrl,t3);
  q.abort.abort();
  await expect(Promise.race([q.run.then(()=>'resolved'),Bun.sleep(2000).then(()=>'stuck')])).resolves.toBe('resolved');
  claimedEverywhere(ctrl,aDb,[t1,t2,t3]);
 }finally{await h.cleanup()}
},20000);

test('a delayed dispatch cannot spend another grant before admission',async()=>{
 const {createServer}=await import('node:tls');
 const h=harness(),a=identity(),c=identity();
 const server=createServer({...c,ca:[a.cert],requestCert:true,rejectUnauthorized:true});
 let polls=0;
 const waiting=new Set<import('node:tls').TLSSocket>();
 server.on('secureConnection',socket=>{
  socket.on('error',()=>{});
  socket.once('data',()=>{polls++;waiting.add(socket)});
 });
 try{
  await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok)});
  const port=(server.address() as import('node:net').AddressInfo).port;
  const p=h.poll(h.node('slow',1),a,c.cert,port,h.gen());
  await until(()=>polls>0,'first poll');
  await quiet();
  p.abort.abort();
  expect(polls).toBe(1);
  for(const socket of waiting)socket.end('{"op":"idle"}\n');
  await p.run;
 }finally{
  for(const socket of waiting)socket.destroy();
  await h.cleanup();server.close();
 }
});
