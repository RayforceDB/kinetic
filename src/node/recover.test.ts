import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describeRecover,parseRecover,readRecover,recoverPath,writeRecover} from './recover';
import {reset} from './pair';
import {Rdb} from './rdb';

const digest='ab'.repeat(32),base='c'.repeat(40);

test('kinetic recover binds the node once: parsed, written, read back for ready; another binding is refused',()=>{
 const dir=mkdtempSync(join(process.env.TMPDIR??tmpdir(),'recover-'));
 try{
  expect(readRecover(dir)).toBeNull();
  expect(describeRecover(null)).toContain('Not bound');
  const r=parseRecover(['4321','review',base,'3',digest.toUpperCase()]);
  expect(r).toEqual({task:'4321',role:'review',base,revision:3,digest});
  expect(writeRecover(dir,r)).toBe('written');
  expect(readRecover(dir)).toEqual(r);
  expect(writeRecover(dir,r)).toBe('same');
  expect(()=>writeRecover(dir,{...r,task:'4317'})).toThrow('already bound to review task 4321');
  expect(describeRecover(r)).toContain('takes that review and nothing else');
  // A file that is not a binding is no binding, and is not overwritten.
  rmSync(recoverPath(dir));writeFileSync(recoverPath(dir),'{"task":1}');
  expect(readRecover(dir)).toBeNull();
  expect(()=>writeRecover(dir,r)).toThrow('is not a binding');
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('kinetic recover refuses arguments that are not a binding',()=>{
 for(const args of [[],['x','review',base,'3',digest],['4321','Review',base,'3',digest],['4321','review',base,'0',digest],['4321','review',base,'3','abc'],['4321','review','a b','3',digest]])
  expect(()=>parseRecover(args)).toThrow('kinetic recover TASK ROLE BASE REVISION DIGEST');
});

test('kinetic reset forgets the binding with the key, so the computer pairs again as an ordinary node',()=>{
 const dir=mkdtempSync(join(process.env.TMPDIR??tmpdir(),'recover-'));
 try{
  writeRecover(dir,parseRecover(['4321','review',base,'3',digest]));
  reset(new Rdb(),dir);
  expect(readRecover(dir)).toBeNull();
 }finally{rmSync(dir,{recursive:true,force:true})}
});
