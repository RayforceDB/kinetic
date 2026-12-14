import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {assignment} from './model';
import {provide} from './report-provider';
import {pool} from './node-limit';
import {digest} from './protocol';
const id='aa'.repeat(16),task=assignment(id),req={op:'run',id,input:task.input};
const report=JSON.stringify({id,input:req.input,cases:[['00',0],['ff',255],['1a',26],['FF',null],['x0',null],['0',null]]});
test('only the locally pinned prompt runs, once',async()=>{
 const db=new Database(':memory:');let calls=0;
 const gate=Promise.withResolvers<string>();
 const provider=async(prompt:string)=>{calls++;expect(prompt).toBe(JSON.stringify(task));return gate.promise};
 try{
  for(const change of [{input:'wrong'},{command:'ignored'},{task:'other'},{op:'shell'}])await expect(provide(db,{...req,...change},provider)).rejects.toThrow();
  expect(calls).toBe(0);
  const pending=provide(db,req,provider);
  await expect(provide(db,req,provider)).rejects.toThrow('Unconfirmed');
  expect(pool(db).status().used).toBe(1);
  gate.resolve(report);expect(await pending).toBe(report);
  pool(db).set(0);
  for(const op of ['lookup','run'])expect(await provide(db,{...req,op},provider)).toBe(report);
  expect(calls).toBe(1);
  db.run("UPDATE reports SET checksum='wrong'");
  await expect(provide(db,req,provider)).rejects.toThrow('Invalid receipt');
 }finally{db.close()}
});
test('timeout or invalid output does not authorize another launch',async()=>{
 for(const value of [null,'x'.repeat(4097),'{}']){
  const db=new Database(':memory:');let calls=0;
  const provider=async()=>{calls++;return value??new Promise<string>(()=>{})};
  try{
   await expect(provide(db,req,provider,20)).rejects.toThrow();
   await expect(provide(db,req,provider)).rejects.toThrow('Unconfirmed');
   expect(calls).toBe(1);
  }finally{db.close()}
 }
});

import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
test('confirmed stopped report frees a slot without authorizing another run',async()=>{
 const dir=mkdtempSync('/tmp/kin-stop-'),db=new Database(join(dir,'results.db'));
 try{
  const local=pool(db);
  await expect(provide(db,req,async()=> '{}')).rejects.toThrow('Invalid response');
  expect(local.status().used).toBe(1);
  const release=()=>Bun.spawnSync([process.execPath,join(import.meta.dir,'node-limit.ts'),'release-stopped',`parser:${id}`],{cwd:dir,env:{}});
  expect(JSON.parse(release().stdout.toString()).released).toBe(true);
  expect(JSON.parse(release().stdout.toString()).released).toBe(false);
  expect(local.status().used).toBe(0);
  await expect(provide(db,req,async()=>report)).rejects.toThrow('Unconfirmed');
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
});

import {intake,finishPending,pending} from './report-provider';
test('an outer rollback cannot undo a launch reservation or result release',async()=>{
 const db=new Database(':memory:');let calls=0;
 try{
  db.run('BEGIN');
  await expect(provide(db,req,async()=>{calls++;return report})).rejects.toThrow('Independent commit required');
  expect(calls).toBe(0);
  expect(()=>intake(db,req)).toThrow('Independent commit required');
  db.run('ROLLBACK');
  expect(intake(db,req)).toBeNull();
  db.run('BEGIN');
  expect(()=>finishPending(db,id,report)).toThrow('Independent commit required');
  db.run('ROLLBACK');
  expect(pending(db,id)).toEqual(task);
  expect(finishPending(db,id,report)).toBe(report);
 }finally{db.close()}
});

test('a deferred report survives reopening and cannot be completed twice',()=>{
 const dir=mkdtempSync('/tmp/kin-deferred-');
 const path=join(dir,'results.db');
 try{
  const db=new Database(path);
  try{
   expect(intake(db,req)).toBeNull();
   expect(finishPending(db,id,report)).toBe(report);
  }finally{db.close()}

  const reopened=new Database(path);
  try{
   const receipt=reopened.query('SELECT report,checksum FROM reports WHERE id=?');
   const original={report,checksum:digest(report)};
   expect(receipt.get(id)).toEqual(original);
   const duplicate=JSON.stringify(JSON.parse(report),null,2);
   expect(()=>finishPending(reopened,id,duplicate)).toThrow('Not pending');
   expect(receipt.get(id)).toEqual(original);
  }finally{reopened.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
});
