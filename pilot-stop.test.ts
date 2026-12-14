import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {init,setLimit} from './node-policy';
import {pollNode} from './node-worker';
import raw from './offline-task.json';
import {pilotTask} from './pilot-task';
const task=pilotTask(raw,'mock');

// Local processes and loopback TLS only; the node side generates nothing real.
function identity(){
 const p=Bun.spawnSync(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout','-','-out','-'],{env:{PATH:process.env.PATH}});
 if(p.exitCode)throw Error('Cannot create test identity');
 const text=p.stdout.toString(),i=text.indexOf('-----BEGIN CERTIFICATE');
 return {key:text.slice(0,i),cert:text.slice(i)};
}

function harness(prefix:string){
 const dir=mkdtempSync(join(tmpdir(),prefix)),file=join(dir,'controller.db');
 const children:ReturnType<typeof Bun.spawn>[]=[];
 const start=()=>{
  const p=Bun.spawn([process.execPath,join(import.meta.dir,'pilot-controller.ts'),file],{cwd:dir,env:{PATH:dir,HOME:dir},stdin:'pipe',stdout:'pipe',stderr:'pipe'});
  children.push(p);return p;
 };
 const cleanup=async()=>{
  children.forEach(p=>{if(p.exitCode===null)p.kill('SIGKILL')});
  await Promise.all(children.map(p=>p.exited));
  rmSync(dir,{recursive:true,force:true});
 };
 return {dir,file,start,cleanup};
}

async function listening(p:{stderr:ReadableStream<Uint8Array>}){
 const reader=p.stderr.getReader();const {value}=await reader.read();reader.releaseLock();
 const info=JSON.parse(new TextDecoder().decode(value));
 expect(info.state).toBe('listening');
 return info.port as number;
}

const text=(stream:ReadableStream<Uint8Array>)=>new Response(stream).text();

test('oversized bootstrap is rejected while stdin is still open',async()=>{
 const h=harness('pilot-big-');
 try{
  const p=h.start();
  p.stdin.write('x'.repeat(64*1024+1));p.stdin.flush();
  // stdin is never closed; a buffered read would wait here forever.
  expect(await p.exited).toBe(1);
  expect(JSON.parse(await text(p.stdout))).toEqual({state:'error',stage:'input',message:'Credentials input too large'});
  expect(existsSync(h.file)).toBe(false);
 }finally{await h.cleanup()}
},10000);

test('SIGTERM during bootstrap stops without opening the ledger',async()=>{
 const h=harness('pilot-boot-');
 try{
  const p=h.start();
  p.stdin.write('{"key":');p.stdin.flush();
  await Bun.sleep(1000);
  p.kill('SIGTERM');
  expect(await p.exited).toBe(5);
  expect(await text(p.stdout)).toBe('{"state":"stopped"}\n');
  expect(await text(p.stderr)).toBe('');
  expect(existsSync(h.file)).toBe(false);
 }finally{await h.cleanup()}
},10000);

test('SIGINT while listening reports the queued assignment',async()=>{
 const h=harness('pilot-int-');
 const host=identity(),node=identity();
 try{
  const p=h.start();
  p.stdin.write(JSON.stringify({...host,node:node.cert,address:'127.0.0.1',port:0}));p.stdin.end();
  await listening(p);
  p.kill('SIGINT');
  expect(await p.exited).toBe(5);
  expect(JSON.parse(await text(p.stdout))).toEqual({state:'stopped',assignment:'queued'});
 }finally{await h.cleanup()}
},10000);

test('no result within 60s is unresolved and leaves the claimed assignment pending',async()=>{
 const h=harness('pilot-late-');
 const host=identity(),node=identity(),address='127.0.0.1';
 const policy=new Database(join(h.dir,'node.db'),{create:true});init(policy);setLimit(policy,1);
 // Local mock node: claims the assignment, then never produces a result.
 const release=Promise.withResolvers<string>();
 let generated=0;
 const abort=new AbortController();
 let polling:Promise<void>|undefined;
 const credentials=JSON.stringify({...host,node:node.cert,address,port:0});
 try{
  const p=h.start();p.stdin.write(credentials);p.stdin.end();
  const port=await listening(p);
  const begun=performance.now();
  polling=pollNode(policy,{key:node.key,cert:node.cert,controller:host.cert,address,accept:o=>o.digest===task.digest},port,
   ()=>{generated++;return release.promise},{signal:abort.signal,intervalMs:200}).catch(()=>{});
  expect(await p.exited).toBe(6);
  const elapsed=performance.now()-begun;
  expect(elapsed).toBeGreaterThanOrEqual(59_000);expect(elapsed).toBeLessThan(65_000);
  expect(JSON.parse(await text(p.stdout))).toEqual({state:'unresolved',assignment:'pending'});
  expect(generated).toBe(1);

  // Not retried or reset: one row, still pending, and a rerun listens again
  // for the same assignment rather than offering a fresh run.
  const view=new Database(h.file,{readonly:true});
  try{
   expect(view.query('select state from node_dispatch').all()).toEqual([{state:'pending'}]);
  }finally{view.close()}
  const again=h.start();again.stdin.write(credentials);again.stdin.end();
  await listening(again);
  again.kill('SIGTERM');
  expect(await again.exited).toBe(5);
  expect(JSON.parse(await text(again.stdout))).toEqual({state:'stopped',assignment:'pending'});
  expect(generated).toBe(1);
 }finally{
  abort.abort();release.resolve('{}');await polling;policy.close();await h.cleanup();
 }
},90000);
