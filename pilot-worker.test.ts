import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startService} from './node-service';
import {initDispatch,enqueue} from './node-dispatch';
import {init,setLimit} from './node-policy';
import {identityPin} from './tls-attempt';
import {verifyOffline} from './offline-result';
import raw from './offline-task.json';
import {pilotTask} from './pilot-task';
const task=pilotTask(raw,'mock');
function identity(){
 const p=Bun.spawnSync(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout','-','-out','-'],{env:{PATH:process.env.PATH}});
 if(p.exitCode)throw Error('Cannot create test identity');
 const text=p.stdout.toString(),i=text.indexOf('-----BEGIN CERTIFICATE');
 return {key:text.slice(0,i),cert:text.slice(i)};
}
test('pilot worker defaults to mock and returns a verifiable fixed review',async()=>{
 const host=identity(),node=identity();
 const dir=mkdtempSync(join(tmpdir(),'mock-pilot-')),file=join(dir,'worker.db');
 const db=new Database(':memory:');
 try{
  const local=new Database(file,{create:true});init(local);setLimit(local,1);local.close();
  initDispatch(db);enqueue(db,identityPin(node.cert).split('/')[1]!,task);
  const service=await startService(db,{...host,ca:[node.cert]},[node.cert]);
  const p=Bun.spawn([process.execPath,join(import.meta.dir,'pilot-worker.ts'),file],{cwd:dir,env:{PATH:dir,HOME:dir},stdin:Buffer.from(JSON.stringify({...node,controller:host.cert,address:'127.0.0.1',port:service.port})),stdout:'pipe',stderr:'pipe'});
  try{
   let result=null;
   for(let i=0;i<100&&!result;i++){
    if(p.exitCode!==null)throw Error(`worker exited ${p.exitCode}`);
    await Bun.sleep(100);result=(db.query('select result from node_dispatch where id=?').get(task.id) as any).result;
   }
   expect(result).toBeTruthy();
   const review=verifyOffline(task,task.digest,JSON.stringify({state:'finished',result:JSON.parse(result)}));
   expect(review.verdict).toBe('inconclusive');
  }finally{
   p.kill('SIGTERM');const timer=setTimeout(()=>p.kill('SIGKILL'),3000);await p.exited;clearTimeout(timer);await service.close();
  }
  expect(p.exitCode).toBe(0);expect(await new Response(p.stdout).text()).toBe('');expect(await new Response(p.stderr).text()).toBe('');
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
},16000);

test('pilot CLIs recover the recorded mock without listening again',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'pilot-pair-'));
 const host=identity(),node=identity(),address='127.0.0.1';
 const launch=(name:string,config:object,args:string[]=[])=>Bun.spawn([process.execPath,join(import.meta.dir,`pilot-${name}.ts`),join(dir,name+'.db'),...args],{cwd:dir,env:{PATH:dir,HOME:dir},stdin:Buffer.from(JSON.stringify(config)),stdout:'pipe',stderr:'pipe'});
 const start=()=>launch('controller',{...host,node:node.cert,address,port:0});
 const children:ReturnType<typeof launch>[]=[];
 const stop=()=>children.forEach(p=>{if(p.exitCode===null)p.kill('SIGKILL')});
 const timer=setTimeout(stop,12000);
 try{
  const db=new Database(join(dir,'worker.db'),{create:true});init(db);setLimit(db,1);db.close();
  const ctrl=start();children.push(ctrl);
  const reader=ctrl.stderr.getReader();const {value}=await reader.read();reader.releaseLock();
  const info=JSON.parse(new TextDecoder().decode(value));expect(info.state).toBe('listening');
  const worker=launch('worker',{...node,controller:host.cert,address,port:info.port});children.push(worker);
  expect(await ctrl.exited).toBe(0);
  const output=await new Response(ctrl.stdout).text();
  expect(JSON.parse(output)).toMatchObject({state:'verified',mode:'mock',verdict:'inconclusive'});
  worker.kill('SIGTERM');expect(await worker.exited).toBe(0);
  const replay=start();children.push(replay);expect(await replay.exited).toBe(0);
  expect(await new Response(replay.stdout).text()).toBe(output);
  expect(await new Response(replay.stderr).text()).toBe('');
  const wrong=launch('controller',{...host,node:node.cert,address,port:0},['--claude']);children.push(wrong);
  expect(await wrong.exited).toBe(1);expect(JSON.parse(await new Response(wrong.stdout).text()).stage).toBe('ledger');
 }finally{clearTimeout(timer);stop();await Promise.all(children.map(p=>p.exited));rmSync(dir,{recursive:true,force:true})}
},16000);

test('pilot modes cannot reuse each other or the preceding offline receipt',()=>{
 const live=pilotTask(raw,'claude');
 expect(new Set([raw.digest,task.digest,live.digest]).size).toBe(3);
 using db=new Database(':memory:');initDispatch(db);
 const pin='a'.repeat(64);enqueue(db,pin,task);
 for(const other of [raw,live])expect(()=>enqueue(db,pin,other)).toThrow('Conflicting dispatch assignment');
});
