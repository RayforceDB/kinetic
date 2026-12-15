import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pkg from '../../package.json';
import {pairing} from './device-pair';
import {schemaVersion} from './schema';

const entry=join(import.meta.dir,'kinetic-hub.ts');
const verifier='ab'.repeat(32);
// Only the variables under test: a stray KINETIC_HUB_* in the runner's environment would be an error.
const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('KINETIC_HUB_')));
const run=(args:string[],env:Record<string,string>={})=>{
 const r=Bun.spawnSync([process.execPath,entry,...args],{env:{...clean,...env},stdin:'ignore',stdout:'pipe',stderr:'pipe'});
 return {code:r.exitCode,out:r.stdout.toString(),err:r.stderr.toString()};
};

test('prints its version and usage',()=>{
 expect(run(['--version'])).toMatchObject({code:0,out:pkg.version+'\n'});
 expect(run(['help']).out).toContain('kinetic-hub init');
 expect(run(['frobnicate'])).toMatchObject({code:2,err:expect.stringContaining('Unknown command frobnicate')});
 expect(run(['serve'],{KINETIC_HUB_ORGIN:'x'})).toMatchObject({code:2,err:expect.stringContaining('Unknown variable KINETIC_HUB_ORGIN')});
});

test('serves from an env file, upgrades an old database after backing it up, and backs up on demand',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-hub-'));
 try{
  // A database as a hub before 1.0 left it: tables, data, user_version 0.
  const old=new Database(join(dir,'hub.db'));pairing(old);
  old.run("INSERT INTO device_pair_keys (public_key,name,approved_at) VALUES ('k','laptop',1)");old.close();
  const config=join(dir,'hub.env');
  writeFileSync(config,`KINETIC_HUB_ORIGIN=https://hub.example.org\nKINETIC_HUB_DB=${join(dir,'hub.db')}\nKINETIC_HUB_LISTEN=127.0.0.1:0\nKINETIC_HUB_OPERATOR_VERIFIER=${verifier}\n`);
  const child=Bun.spawn([process.execPath,entry,`--config=${config}`],{env:clean,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
  try{
   const reader=child.stderr.getReader();let text='';
   while(!text.includes('\n')){const {value,done}=await reader.read();if(done)break;text+=new TextDecoder().decode(value)}
   const started=JSON.parse(text.split('\n')[0]!);
   expect(started).toMatchObject({level:'info',version:pkg.version,schema:schemaVersion,origin:'https://hub.example.org'});
   expect(await (await fetch(new URL('/healthz',started.listening))).json()).toEqual({ok:true});
   const site=await fetch(new URL('/',started.listening));
   expect(site.headers.get('content-type')).toStartWith('text/html');
   expect(await site.text()).toContain('<html');
   expect(readdirSync(join(dir,'backups'))).toEqual([expect.stringMatching(/^hub-v0-.*\.db$/)]);
   const saved=new Database(join(dir,'backups',readdirSync(join(dir,'backups'))[0]!),{readonly:true});
   expect(saved.query('PRAGMA user_version').get()).toEqual({user_version:0});
   expect(saved.query('SELECT name FROM device_pair_keys').all()).toEqual([{name:'laptop'}]);
   saved.close();
   // While the hub runs.
   const copy=join(dir,'copy.db');
   expect(run(['backup',copy,`--config=${config}`])).toMatchObject({code:0,err:expect.stringContaining(`schema version ${schemaVersion}`)});
   expect(run(['backup',copy,`--db=${join(dir,'hub.db')}`])).toMatchObject({code:1,err:expect.stringContaining('already exists')});
   expect(run(['backup'])).toMatchObject({code:2});
  }finally{child.kill();await child.exited}
  // The upgraded database starts without another backup.
  expect(run(['check','--offline',`--config=${config}`])).toMatchObject({code:0,out:expect.stringContaining(`schema version ${schemaVersion}\n`)});
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('refuses to start on a database from a newer hub',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-hub-'));
 try{
  const db=new Database(join(dir,'hub.db'));db.run(`PRAGMA user_version=${schemaVersion+1}`);db.close();
  const r=run([],{KINETIC_HUB_DB:join(dir,'hub.db'),KINETIC_HUB_ORIGIN:'https://hub.example.org',KINETIC_HUB_OPERATOR_VERIFIER:verifier,KINETIC_HUB_LISTEN:'127.0.0.1:0'});
  expect(r).toMatchObject({code:2,err:expect.stringContaining('Upgrade kinetic-hub')});
  expect(run([],{KINETIC_HUB_DB:join(dir,'x.db'),KINETIC_HUB_ORIGIN:'https://hub.example.org'})).toMatchObject({code:2,err:expect.stringContaining('No operator verifier')});
 }finally{rmSync(dir,{recursive:true,force:true})}
});
