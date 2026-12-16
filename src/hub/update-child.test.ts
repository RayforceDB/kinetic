import {expect,test} from 'bun:test';
import {generateKeyPairSync} from 'node:crypto';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createToken} from './tokens';

const initial={running:'1.0.6',automatic:true,phase:'idle',target:null,detail:'Ready',at:10};
const linux=test.skipIf(process.platform!=='linux');
function launch(delayReconcile=false){
 const dir=mkdtempSync(join(tmpdir(),'kinetic-child-')),path=join(dir,'hub.db');
 const messages:unknown[]=[];
 const args:string[]=[],runtime:string[]=[];
 if(delayReconcile){
  const key=join(dir,'app.pem'),preload=join(dir,'delay.js');
  writeFileSync(key,generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs1'}));
  writeFileSync(preload,`globalThis.fetch=(url,{signal})=>new Promise((_,reject)=>{
   process.send(new URL(url).pathname);
   signal.addEventListener('abort',()=>reject(signal.reason));
  })`);
  runtime.push('--preload',preload);
  args.push('--github-app-id=1',`--github-app-key=${key}`);
 }
 const child=Bun.spawn([process.execPath,...runtime,join(import.meta.dir,'kinetic-hub.ts'),'serve','--release-check=false',...args,
  '--listen=127.0.0.1:0','--origin=https://hub.example.org',`--db=${path}`,`--operator-verifier=${'ab'.repeat(32)}`],{
  env:{KINETIC_MANAGED_STATUS:JSON.stringify(initial)},stdin:'ignore',stdout:'ignore',stderr:'pipe',ipc:m=>messages.push(m)});
 async function next(){
  for(let i=0;i<200&&!messages.length&&child.exitCode===null;i++)await Bun.sleep(10);
  return messages.shift();
 }
 return {path,child,next,async cleanup(){if(child.exitCode===null)child.kill('SIGKILL');await child.exited;rmSync(dir,{recursive:true,force:true})}};
}

linux('IPC gates all requests until activation, forwards updates and drains only when idle',async()=>{
 const {path,child,next,cleanup}=launch();
 try{
  expect(await next()).toBe('ready:2');
  const {value}=await child.stderr.getReader().read();
  const url=JSON.parse(new TextDecoder().decode(value).split('\n')[0]!).listening;
  const health=async()=>(await fetch(new URL('/healthz',url))).status;
  expect(await health()).toBe(503);
  expect((await fetch(new URL('/mcp',url),{method:'POST'})).status).toBe(503);
  using db=new Database(path,{create:false});
  const token=createToken(db,'test');
  async function tool(name:string){
   const r=await fetch(new URL('/mcp',url),{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}})});
   return JSON.parse((await r.json() as any).result.content[0].text);
  }
  child.send('activate');
  expect(await next()).toBe('activated');
  expect(await health()).toBe(200);
  expect(await tool('hub_update')).toEqual(initial);
  expect(await next()).toBe('request');
  const status={...initial,phase:'queued',target:'1.0.7'};
  child.send({status});
  db.run(`INSERT INTO task(id,repo,kind,number,ref,role,title,state,created_at) VALUES (1,'a/b','issue',1,'main','test','test','waiting',1)`);
  for(const sql of ["UPDATE task SET state='waiting'","UPDATE task SET state='assigned'",
   "UPDATE task SET state='open'; INSERT INTO attempt(task,n,node,assigned_at) VALUES(1,1,'pin',1)"]){
   db.exec(sql);
   child.send({id:sql,drain:'probe'});
   expect(await next()).toEqual({id:sql,drain:'busy'});
   expect(await tool('hub_update_status')).toEqual(status);
  }
  db.run("UPDATE attempt SET outcome='done'");
  const offer=async(id:string)=>{
   child.send({id,drain:'probe'});
   expect(await next()).toEqual({id,drain:'offer'});
  };
  const confirm=(id:string,until=Date.now()+5000)=>child.send({id,drain:'confirm',until});
  await offer('expired');confirm('expired',Date.now()-1);
  await offer('old');await offer('new');confirm('old');
  expect(await tool('hub_update_status')).toEqual(status);
  db.run("UPDATE task SET state='waiting'");
  confirm('new');
  expect(await next()).toEqual({id:'new',drain:'busy'});
  db.run("UPDATE task SET state='open'");
  await offer('final');confirm('final');
  expect(await next()).toEqual({id:'final',drain:'accepted'});
  expect(await child.exited).toBe(75);
 }finally{await cleanup()}
});

linux('parent disconnect stops the listener even before activation',async()=>{
 const {child,next,cleanup}=launch();
 try{
  expect(await next()).toBe('ready:2');
  child.disconnect();
  expect(await child.exited).toBe(1);
 }finally{await cleanup()}
});

linux('activation acknowledges local serving while GitHub reconciliation is blocked',async()=>{
 const {child,next,cleanup}=launch(true);
 try{
  expect(await next()).toBe('ready:2');
  const {value}=await child.stderr.getReader().read();
  const url=JSON.parse(new TextDecoder().decode(value).split('\n')[0]!).listening;
  expect((await fetch(new URL('/healthz',url))).status).toBe(503);
  child.send('activate');
  expect(await next()).toBe('/app/installations');
  expect(await next()).toBe('activated');
  expect((await fetch(new URL('/healthz',url))).status).toBe(200);
  child.kill('SIGTERM');
  expect(await child.exited).toBe(0);
 }finally{await cleanup()}
});
