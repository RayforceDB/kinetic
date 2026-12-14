import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {rootCertificates} from 'node:tls';
import {reportStatus} from './report-controller';
import {identityPin} from './tls-attempt';
import {assignment} from './model';
import {digest} from './protocol';

test('reportStatus rejects corrupted checksum and partial receipt after reopen',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kin-integrity-'));
 try{
  // Two bundled public CA certificates; no keys are generated or read.
  const [node,controller]=rootCertificates as [string,string];
  const file=join(dir,'results.db'),id='ab'.repeat(16);
  const binding=digest([assignment(id).input,identityPin(node),identityPin(controller)]);
  const text=JSON.stringify({id,input:assignment(id).input,cases:[['00',0],['ff',255],['1a',26],['FF',null],['x0',null],['0',null]]});
  const checksum=digest([binding,text]);
  // Every access opens a fresh connection, so state must survive reopen.
  const open=<T>(use:(db:Database)=>T)=>{const db=new Database(file);try{return use(db)}finally{db.close()}};
  const status=()=>open(db=>reportStatus(db,id,node,controller));
  const store=(t:string|null,c:string|null)=>open(db=>db.run('UPDATE report_jobs SET text=?,checksum=? WHERE id=?',t,c,id));
  open(db=>{
   db.run('CREATE TABLE report_jobs(id TEXT PRIMARY KEY,binding TEXT NOT NULL,text TEXT,checksum TEXT)');
   db.run('INSERT INTO report_jobs(id,binding) VALUES (?,?)',id,binding);
  });

  expect(status()).toEqual({state:'unconfirmed'});
  store(text,checksum);
  expect(status()).toEqual({state:'verified',text,checksum});
  store(text,digest(['wrong',binding]));
  expect(status).toThrow('Invalid receipt');
  store(text,null);
  expect(status).toThrow('Invalid receipt');
  store(null,checksum);
  expect(status).toThrow('Invalid receipt');
 }finally{rmSync(dir,{recursive:true,force:true})}
});
