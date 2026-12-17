import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pkg from '../../package.json';
import {legacyPairing} from './legacy-sqlite';
import {schemaVersion} from './schema';
import {Rdb} from './rdb';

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

test('serves from an env file, imports a SQLite hub once, takes commands and backs up while it runs',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-hub-'));
 try{
  // A database as a hub before 1.0 left it: tables, data, user_version 0.
  const old=new Database(join(dir,'hub.db'));legacyPairing(old);
  old.run("INSERT INTO device_pair_keys (public_key,name,approved_at) VALUES ('k','laptop',1)");old.close();
  const config=join(dir,'hub.env');
  writeFileSync(config,`KINETIC_HUB_ORIGIN=https://hub.example.org\nKINETIC_HUB_DB=${join(dir,'hub.db')}\nKINETIC_HUB_LISTEN=127.0.0.1:0\nKINETIC_HUB_OPERATOR_VERIFIER=${verifier}\n`);
  const child=Bun.spawn([process.execPath,entry,`--config=${config}`],{env:clean,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
  try{
   const reader=child.stderr.getReader();let text='';
   while(!text.includes('\n')){const {value,done}=await reader.read();if(done)break;text+=new TextDecoder().decode(value)}
   const started=JSON.parse(text.split('\n')[0]!);
   expect(started).toMatchObject({level:'info',version:pkg.version,database:join(dir,'hub.rdb'),origin:'https://hub.example.org'});
   expect(await (await fetch(new URL('/healthz',started.listening))).json()).toEqual({ok:true});
   const site=await fetch(new URL('/',started.listening));
   expect(site.headers.get('content-type')).toStartWith('text/html');
   expect(await site.text()).toContain('<html');
   // The SQLite file is as it was: the older hub still runs on it.
   const saved=new Database(join(dir,'hub.db'),{readonly:true});
   expect(saved.query('PRAGMA user_version').get()).toEqual({user_version:0});
   saved.close();
   // While the hub runs, commands go to it.
   const token=run(['token','create','ci',`--config=${config}`]);
   expect(token).toMatchObject({code:0});
   expect(run(['token','list',`--config=${config}`]).out).toContain('ci');
   const copy=join(dir,'copy.rdb');
   expect(run(['backup',copy,`--config=${config}`])).toMatchObject({code:0,err:expect.stringContaining(`Backed up ${join(dir,'hub.rdb')} to ${copy}`)});
   expect(run(['backup',copy,`--db=${join(dir,'hub.db')}`])).toMatchObject({code:1,err:expect.stringContaining('already exists')});
   expect(run(['backup'])).toMatchObject({code:2});
   // The backup is a database: the imported rows and the token made since.
   const b=new Rdb({dir:copy});
   try{
    expect(b.find('device_pair_keys',{},{cols:['name']})).toEqual([{name:'laptop'}]);
    expect(b.exists('token',{name:'ci'})).toBe(true);
   }finally{b.close()}
  }finally{child.kill();await child.exited}
  // Stopped, the commands open the database themselves; the import is not done again.
  expect(run(['token','list',`--config=${config}`]).out).toContain('ci');
  expect(run(['check','--offline',`--config=${config}`])).toMatchObject({code:0,out:expect.stringContaining(`ok    database ${join(dir,'hub.rdb')}\n`)});
 }finally{rmSync(dir,{recursive:true,force:true})}
},30_000);

test('refuses to start on a database from a newer hub',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-hub-'));
 try{
  const db=new Database(join(dir,'hub.db'));db.run(`PRAGMA user_version=${schemaVersion+1}`);db.close();
  const r=run([],{KINETIC_HUB_DB:join(dir,'hub.db'),KINETIC_HUB_ORIGIN:'https://hub.example.org',KINETIC_HUB_OPERATOR_VERIFIER:verifier,KINETIC_HUB_LISTEN:'127.0.0.1:0'});
  expect(r).toMatchObject({code:2,err:expect.stringContaining('Upgrade kinetic-hub')});
  expect(run([],{KINETIC_HUB_DB:join(dir,'x.db'),KINETIC_HUB_ORIGIN:'https://hub.example.org'})).toMatchObject({code:2,err:expect.stringContaining('No operator verifier')});
 }finally{rmSync(dir,{recursive:true,force:true})}
});
