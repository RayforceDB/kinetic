import {expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {publishCall} from './fake-call';

test('polling the fake call directory sees only finished records',()=>{
 const root=mkdtempSync(join(tmpdir(),'publish-')),log=join(root,'log');
 try{
  mkdirSync(log);
  const calls=()=>readdirSync(log).map(f=>JSON.parse(readFileSync(join(log,f),'utf8')));
  const record={prompt:'first call'};
  publishCall(log,record,(file,data)=>{
   writeFileSync(file,'{');expect(calls()).toEqual([]);
   writeFileSync(file,data);
  });
  expect(calls()).toEqual([record]);
  expect(()=>publishCall(log,{},file=>{writeFileSync(file,'{');throw Error('interrupted')})).toThrow('interrupted');
  expect(calls()).toEqual([record]);expect(readdirSync(root)).toEqual(['log']);
 }finally{rmSync(root,{recursive:true,force:true})}
});
