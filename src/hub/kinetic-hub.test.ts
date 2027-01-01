import {test,expect} from 'bun:test';
import {mkdirSync,existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import pkg from '../../package.json';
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

test('serves from an env file, takes commands and backs up while it runs',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-hub-'));
 try{
  const config=join(dir,'hub.env');
  writeFileSync(config,`KINETIC_HUB_ORIGIN=https://hub.example.org\nKINETIC_HUB_DB=${join(dir,'hub.db')}\nKINETIC_HUB_LISTEN=127.0.0.1:0\nKINETIC_HUB_OPERATOR_VERIFIER=${verifier}\nKINETIC_HUB_BOARD=${join(dir,'board')}\n`);
  mkdirSync(join(dir,'board'));writeFileSync(join(dir,'board','index.html'),'<html></html>');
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
   // While the hub runs, commands go to it.
   const token=run(['token','create','ci',`--config=${config}`]);
   expect(token).toMatchObject({code:0});
   expect(run(['token','list',`--config=${config}`]).out).toContain('ci');
   const copy=join(dir,'copy.rdb');
   expect(run(['backup',copy,`--config=${config}`])).toMatchObject({code:0,err:expect.stringContaining(`Backed up ${join(dir,'hub.rdb')} to ${copy}`)});
   expect(run(['backup',copy,`--db=${join(dir,'hub.db')}`])).toMatchObject({code:1,err:expect.stringContaining('already exists')});
   expect(run(['backup'])).toMatchObject({code:2});
   // The backup is a database, with the token made while it ran.
   const b=new Rdb({dir:copy});
   try{
    expect(b.exists('token',{name:'ci'})).toBe(true);
   }finally{b.close()}
  }finally{child.kill();await child.exited}
  // Stopped, the commands open the database themselves.
  expect(run(['token','list',`--config=${config}`]).out).toContain('ci');
  expect(run(['check','--offline',`--config=${config}`])).toMatchObject({code:0,out:expect.stringContaining(`ok    database ${join(dir,'hub.rdb')}\n`)});
 }finally{rmSync(dir,{recursive:true,force:true})}
},30_000);

test('refuses to start beside the database of a hub before 1.10 that 1.10.x did not import',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-hub-'));
 try{
  writeFileSync(join(dir,'hub.db'),'SQLite format 3\0');
  const env={KINETIC_HUB_DB:join(dir,'hub.db'),KINETIC_HUB_ORIGIN:'https://hub.example.org',KINETIC_HUB_OPERATOR_VERIFIER:verifier,KINETIC_HUB_LISTEN:'127.0.0.1:0'};
  expect(run([],env)).toMatchObject({code:2,err:expect.stringContaining('run kinetic-hub 1.10.2 on it once')});
  expect(run(['token','list'],env)).toMatchObject({code:2,err:expect.stringContaining('run kinetic-hub 1.10.2 on it once')});
  expect(existsSync(join(dir,'hub.rdb','CURRENT'))).toBe(false);
  expect(run([],{KINETIC_HUB_DB:join(dir,'x.db'),KINETIC_HUB_ORIGIN:'https://hub.example.org'})).toMatchObject({code:2,err:expect.stringContaining('No operator verifier')});
 }finally{rmSync(dir,{recursive:true,force:true})}
});
