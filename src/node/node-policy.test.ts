import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {availability,init,pause,setLimit,run} from './node-policy';
import {claimRole,configure,finishRole,recoverRole} from '../shared/role-slots';

const digest='c'.repeat(64),ids=['a','b','d'].map(c=>c.repeat(32));
function withDir(fn:(dir:string)=>void){
 const dir=mkdtempSync(join(tmpdir(),'node-policy-'));
 try{fn(dir)}finally{rmSync(dir,{recursive:true,force:true})}
}
function cli(...args:string[]){
 const p=Bun.spawnSync([process.execPath,join(import.meta.dir,'node-policy.ts'),...args],{stdout:'pipe',stderr:'pipe'});
 return {code:p.exitCode,out:p.stdout.toString().trim()?JSON.parse(p.stdout.toString()):null,err:p.stderr.toString()};
}

test('pause with pending roles survives restart and never releases held work',()=>withDir(dir=>{
 const path=join(dir,'node.db');let db=new Database(path);
 try{
  expect(()=>availability(db)).toThrow('Not initialized');
  expect(init(db)).toEqual({created:true,provider:'claude',limit:0,held:0,available:0});
  expect(()=>claimRole(db,ids[0],digest,'claude')).toThrow('capacity');
  expect(setLimit(db,2)).toEqual({provider:'claude',limit:2,held:0,available:2});
  expect(claimRole(db,ids[0],digest,'claude')).toBe(true);
  expect(claimRole(db,ids[1],digest,'claude')).toBe(true);
  expect(availability(db)).toEqual({provider:'claude',limit:2,held:2,available:0});
  // Other provider rows do not count towards Claude.
  configure(db,'codex',1);expect(claimRole(db,ids[2],digest,'codex')).toBe(true);
  expect(pause(db)).toEqual({provider:'claude',limit:0,held:2,available:0});
  expect(()=>claimRole(db,'e'.repeat(32),digest,'claude')).toThrow('capacity');
  // Re-claiming held work is still recognised while paused.
  expect(claimRole(db,ids[0],digest,'claude')).toBe(false);
  // init on an existing node changes nothing.
  expect(init(db)).toEqual({created:false,provider:'claude',limit:0,held:2,available:0});
  db.close();
  db=new Database(path);
  expect(availability(db)).toEqual({provider:'claude',limit:0,held:2,available:0});
  expect(recoverRole(db,ids[0],digest)).toEqual({provider:'claude',output:null});
  expect(finishRole(db,ids[0],digest,'claude','done')).toBe(true);
  expect(availability(db)).toEqual({provider:'claude',limit:0,held:1,available:0});
  // Raising the limit below held work still offers nothing.
  expect(setLimit(db,1)).toEqual({provider:'claude',limit:1,held:1,available:0});
  expect(finishRole(db,ids[1],digest,'claude','done')).toBe(true);
  expect(availability(db)).toEqual({provider:'claude',limit:1,held:0,available:1});
  expect(recoverRole(db,ids[0],digest)?.output).toBe('done');
  expect(recoverRole(db,ids[2],digest)).toEqual({provider:'codex',output:null});
  expect(()=>setLimit(db,65)).toThrow('Invalid limit');
  expect(()=>setLimit(db,1.5)).toThrow('Invalid limit');
 }finally{db.close()}
}));

test('limit and pause refuse an uninitialized database',()=>{
 const db=new Database(':memory:');
 try{
  expect(()=>pause(db)).toThrow('Not initialized');
  expect(()=>setLimit(db,1)).toThrow('Not initialized');
  configure(db,'codex',3);
  expect(()=>availability(db)).toThrow('Not initialized');
  expect(()=>pause(db)).toThrow('Not initialized');
 }finally{db.close()}
});

test('run validates arguments and only init creates a database',()=>withDir(dir=>{
 const path=join(dir,'node.db');
 for(const args of [[],[path],[path,'reset'],[path,'limit'],[path,'limit','65'],[path,'limit','01'],[path,'limit','-1'],[path,'status','x'],[path,'pause','0']])
  expect(()=>run(args)).toThrow('Usage');
 for(const op of [['status'],['pause'],['limit','1']])expect(()=>run([path,...op])).toThrow();
 expect(existsSync(path)).toBe(false);
 expect(run([path,'init'])).toMatchObject({created:true,limit:0});
 expect(run([path,'limit','3'])).toEqual({provider:'claude',limit:3,held:0,available:3});
 expect(run([path,'init'])).toMatchObject({created:false,limit:3});
}));

test('CLI process keeps pending roles across pause and restart',()=>withDir(dir=>{
 const path=join(dir,'node.db');
 const missing=cli(path,'status');
 expect(missing.code).not.toBe(0);expect(existsSync(path)).toBe(false);
 expect(cli(path,'init').out).toEqual({created:true,provider:'claude',limit:0,held:0,available:0});
 expect(cli(path,'limit','1').out).toEqual({provider:'claude',limit:1,held:0,available:1});
 const db=new Database(path);
 try{expect(claimRole(db,ids[0],digest,'claude')).toBe(true)}finally{db.close()}
 expect(cli(path,'pause').out).toEqual({provider:'claude',limit:0,held:1,available:0});
 expect(cli(path,'init').out).toEqual({created:false,provider:'claude',limit:0,held:1,available:0});
 expect(cli(path,'status').out).toEqual({provider:'claude',limit:0,held:1,available:0});
 const bad=cli(path,'limit','99');
 expect(bad.code).not.toBe(0);expect(bad.err).toContain('Usage');
 const again=new Database(path);
 try{expect(recoverRole(again,ids[0],digest)).toEqual({provider:'claude',output:null})}finally{again.close()}
}));
