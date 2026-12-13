import {test,expect} from 'bun:test';
import {createServer} from 'node:tls';
import {once} from 'node:events';
import {join} from 'node:path';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {X509Certificate} from 'node:crypto';
import {Database} from 'bun:sqlite';
import {Ledger} from './ledger';
import {round,type Role} from './protocol';
import {receive} from './tls-node';

// Throwaway self-signed identities, delivered only through anonymous pipes.
function identity(){
 const p=Bun.spawnSync(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout','-','-out','-'],{env:{PATH:process.env.PATH}});
 if(p.exitCode)throw Error('Cannot create test identity');
 const text=p.stdout.toString(),i=text.indexOf('-----BEGIN CERTIFICATE');
 return {key:text.slice(0,i),cert:text.slice(i)};
}
test('role-pinned outbound nodes recover a discarded packet',async()=>{
 const dir=mkdtempSync('/tmp/kin-tls-');
 const host=identity(),nodes={author:identity(),reviewer:identity()};
 const db=new Ledger(join(dir,'controller.db')),task=round('aa'.repeat(16),db);
 for(const role of Object.keys(nodes))mkdirSync(join(dir,role));
 async function exchange(role:Role,peer:Role,mode='normal'){
  const result=Promise.withResolvers<any>();
  const server=createServer({...host,ca:Object.values(nodes).map(n=>n.cert),requestCert:true,rejectUnauthorized:true},s=>{
   if(!s.authorized||s.getPeerCertificate().fingerprint256!==new X509Certificate(nodes[role].cert).fingerprint256){s.destroy();result.resolve(null);return}
   receive(s).then(result.resolve,result.reject).finally(()=>s.destroy());
   if(mode==='silent')return;
   s.write(JSON.stringify(task.offer(role))+'\n');
  });
  server.on('tlsClientError',()=>result.reject(Error('TLS rejected')));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const port=(server.address() as {port:number}).port;
  const child=Bun.spawn([process.execPath,join(import.meta.dir,'tls-node.ts')],{cwd:join(dir,role),env:{},stdin:'pipe',stderr:'ignore'});
  child.stdin.write(JSON.stringify({port,role,...nodes[peer],ca:mode==='wrong'?identity().cert:host.cert}));child.stdin.end();
  const timer=setTimeout(()=>{child.kill();result.reject(Error("Deadline"))},4000);
  try{const packet=await result.promise;expect(await child.exited).toBe(packet?0:1);return packet}
  finally{clearTimeout(timer);server.close();child.kill();await child.exited}
 }
 try{
  expect(await exchange('author','reviewer')).toBeNull();
  const file=join(dir,'author','results.db');expect(await Bun.file(file).exists()).toBe(false);
  await expect(exchange('author','author','wrong')).rejects.toThrow('TLS rejected');
  const start=Date.now();
  await expect(exchange('author','author','silent')).rejects.toThrow('Disconnected');
  expect(Date.now()-start).toBeLessThan(4000);
  expect(await Bun.file(file).exists()).toBe(false);
  const lost=await exchange('author','author');
  expect(task.status().state).toBe('awaiting-author');
  const local=new Database(file);local.run("CREATE TRIGGER no_insert BEFORE INSERT ON packets BEGIN SELECT RAISE(ABORT,'no rerun'); END");local.close();
  const recovered=await exchange('author','author');expect(recovered).toEqual(lost);task.record('author',recovered);
  task.record('reviewer',await exchange('reviewer','reviewer'));
  expect(task.status().state).toBe('verified');
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
},15000);
