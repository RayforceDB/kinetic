import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {offerRole,visitRole} from './role-wire';
import {makeTask,checkTask} from './role-packet';
import {configure,recoverRole} from './role-slots';
type Task=ReturnType<typeof checkTask>;
// Throwaway self-signed identities, delivered only through anonymous pipes.
function identity(){
 const p=Bun.spawnSync(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout','-','-out','-'],{env:{PATH:process.env.PATH}});
 if(p.exitCode)throw Error('Cannot create test identity');
 const text=p.stdout.toString(),i=text.indexOf('-----BEGIN CERTIFICATE');
 return {key:text.slice(0,i),cert:text.slice(i)};
}
// Generated text is opaque data: it is compared and stored, never evaluated.
const big=(label:string)=>`// ${label}\nthrow Error("${label} was executed");\n`+'x'.repeat(9*1024)+'\n';
const base='b'.repeat(40);
test('code and test authors on separate nodes, independent review, paused read-only reconnect',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kin-role-wire-'));
 const paths={code:join(dir,'code.db'),test:join(dir,'test.db'),review:join(dir,'review.db')};
 const c=identity(),code=identity(),tester=identity(),reviewer=identity();
 const host={...c,ca:[code.cert,tester.cert,reviewer.cert]};
 const source=big('source');
 const codeTask=makeTask('1'.repeat(32),base,'code','Implement the change.',source);
 const testTask=makeTask('2'.repeat(32),base,'test','Write tests for the change.',source);
 const codeOut=big('code output'),testOut=big('test output');
 expect(Buffer.byteLength(source)).toBeGreaterThan(8192);
 expect(Buffer.byteLength(codeOut)).toBeGreaterThan(8192);
 const gate=Promise.withResolvers<void>();
 const calls:Record<string,Task[]>={code:[],test:[],review:[]};
 const generator=(name:'code'|'test'|'review',output:()=>string,wait?:Promise<void>)=>async(task:Task)=>{
  calls[name].push(task);
  expect(Object.isFrozen(task)).toBe(true);
  if(wait)await wait;
  return output();
 };
 const local=(id:{key:string,cert:string},task:Task)=>({...id,controller:c.cert,digest:task.digest,provider:'claude' as const});
 const dbs:Database[]=[];
 const open=(path:string,readonly=false)=>{const db=new Database(path,readonly?{readonly:true}:{create:true});dbs.push(db);return db};
 try{
  const codeDb=open(paths.code),testDb=open(paths.test),reviewDb=open(paths.review);
  // One slot per node: both authors only fit because their ledgers are separate.
  for(const db of [codeDb,testDb,reviewDb])configure(db,'claude',1);
  const genCode=generator('code',()=>codeOut,gate.promise),genTest=generator('test',()=>testOut,gate.promise);
  const firstCode=await offerRole(host,code.cert,codeTask,'run');
  const codeWork=visitRole(codeDb,local(code,codeTask),firstCode.port,genCode);
  expect(await firstCode.done).toBeNull();
  const firstTest=await offerRole(host,tester.cert,testTask,'run');
  const testWork=visitRole(testDb,local(tester,testTask),firstTest.port,genTest);
  expect(await firstTest.done).toBeNull();
  // Reconnect while pending: still pending, no second launch.
  const again=await offerRole(host,code.cert,codeTask,'run');
  await visitRole(codeDb,local(code,codeTask),again.port,genCode);
  expect(await again.done).toBeNull();
  // A node accepts only its own controller and pinned task digest.
  const wrong=await offerRole(host,tester.cert,codeTask,'run');
  const wrongVisit=visitRole(testDb,local(tester,testTask),wrong.port,genTest);
  expect((await Promise.allSettled([wrongVisit,wrong.done])).map(r=>r.status)).toEqual(["rejected","rejected"]);
  expect(recoverRole(codeDb,testTask.id,testTask.digest)).toBeNull();
  expect(recoverRole(testDb,codeTask.id,codeTask.digest)).toBeNull();
  gate.resolve();await Promise.all([codeWork,testWork]);
  expect(calls.code.map(t=>t.digest)).toEqual([codeTask.digest]);
  expect(calls.test.map(t=>t.digest)).toEqual([testTask.digest]);
  expect(calls.code[0]).toEqual(codeTask);expect(calls.test[0]).toEqual(testTask);
  // Pause the code node, then reconnect read-only: results recover without work.
  configure(codeDb,'claude',0);codeDb.close();
  const pausedCode=open(paths.code,true);
  const looked=await offerRole(host,code.cert,codeTask,'lookup');
  await visitRole(pausedCode,local(code,codeTask),looked.port,genCode);
  const codeResult=await looked.done;
  expect(codeResult).toEqual({id:codeTask.id,digest:codeTask.digest,output:codeOut});
  // Paused writable node: a finished run is returned, a new run is refused.
  configure(testDb,'claude',0);
  const rerun=await offerRole(host,tester.cert,testTask,'run');
  await visitRole(testDb,local(tester,testTask),rerun.port,genTest);
  const testResult=await rerun.done;
  expect(testResult).toEqual({id:testTask.id,digest:testTask.digest,output:testOut});
  const extra=makeTask('3'.repeat(32),base,'test','Write more tests.',source);
  const refused=await offerRole(host,tester.cert,extra,'run');
  const refusedVisit=visitRole(testDb,local(tester,extra),refused.port,genTest);
  expect((await Promise.allSettled([refusedVisit,refused.done])).map(r=>r.status)).toEqual(["rejected","rejected"]);
  // Read-only lookup of unknown work never becomes a launch.
  const missing=await offerRole(host,code.cert,extra,'lookup');
  const missingVisit=visitRole(pausedCode,local(code,extra),missing.port,genCode);
  expect((await Promise.allSettled([missingVisit,missing.done])).map(r=>r.status)).toEqual(["rejected","rejected"]);
  expect(calls.code.length).toBe(1);expect(calls.test.length).toBe(1);
  // Independent reviewer node sees exactly the combined author output.
  const combined=codeResult!.output+testResult!.output;
  expect(Buffer.byteLength(combined)).toBeGreaterThan(16384);
  const reviewTask=makeTask('4'.repeat(32),base,'review','Review the combined change.',combined);
  const verdict='Review: generated code and tests are consistent.\n'+'r'.repeat(9*1024);
  const genReview=generator('review',()=>verdict);
  const reviewRun=await offerRole(host,reviewer.cert,reviewTask,'run');
  await visitRole(reviewDb,local(reviewer,reviewTask),reviewRun.port,genReview);
  expect(await reviewRun.done).toBeNull();
  expect(recoverRole(reviewDb,reviewTask.id,reviewTask.digest)?.output).toBe(verdict);
  // The reviewer identity is not accepted for an author's lookup on the author's ledger.
  const impostor=await offerRole(host,code.cert,codeTask,'lookup');
  const impostorVisit=visitRole(pausedCode,local(reviewer,codeTask),impostor.port,genReview);
  expect((await Promise.allSettled([impostorVisit,impostor.done])).map(r=>r.status)).toEqual(["rejected","rejected"]);
  reviewDb.close();
  const pausedReview=open(paths.review,true);
  const reviewLook=await offerRole(host,reviewer.cert,reviewTask,'lookup');
  await visitRole(pausedReview,local(reviewer,reviewTask),reviewLook.port,genReview);
  expect(await reviewLook.done).toEqual({id:reviewTask.id,digest:reviewTask.digest,output:verdict});
  expect(calls.review).toEqual([reviewTask]);
  expect(calls.review[0].source).toBe(codeOut+testOut);
  expect(calls.code.length+calls.test.length).toBe(2);
 }finally{gate.resolve();for(const db of dbs)db.close();rmSync(dir,{recursive:true,force:true})}
});
