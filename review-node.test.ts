import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {offer,visit} from './review-node';
import {makeJob} from './review-packet';
// Throwaway self-signed identities, delivered only through anonymous pipes.
function identity(){
 const p=Bun.spawnSync(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost','-keyout','-','-out','-'],{env:{PATH:process.env.PATH}});
 if(p.exitCode)throw Error('Cannot create test identity');
 const text=p.stdout.toString(),i=text.indexOf('-----BEGIN CERTIFICATE');
 return {key:text.slice(0,i),cert:text.slice(i)};
}
test('review disconnects before result, then recovers after reopen',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kin-review-')),file=join(dir,'node.db');
 const a=identity(),b=identity(),host={...a,ca:[b.cert]};
 const job=makeJob('a'.repeat(32),'b'.repeat(40),'c'.repeat(40),String.fromCharCode(1).repeat(65536));
 const local={...b,controller:a.cert,digest:job.digest,limit:1};
 const result={id:job.id,digest:job.digest,verdict:'inconclusive',summary:'x'+String.fromCharCode(10).repeat(4095)};
 const gate=Promise.withResolvers<void>();let calls=0,db=new Database(file);
 const provider=async()=>{calls++;await gate.promise;return result};
 try{
  const first=await offer(host,b.cert,job,'run');
  const work=visit(db,local,first.port,provider);
  expect(await first.done).toBeNull();
  const again=await offer(host,b.cert,job,'run');
  await visit(db,local,again.port,provider);expect(await again.done).toBeNull();
  gate.resolve();await work;db.close();db=new Database(file,{readonly:true});
  const last=await offer(host,b.cert,job,'lookup');
  await visit(db,{...local,limit:0},last.port,provider);expect(await last.done).toEqual(result);
  expect(calls).toBe(1);
 }finally{gate.resolve();db.close();rmSync(dir,{recursive:true,force:true})}
});
