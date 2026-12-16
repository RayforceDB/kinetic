import {beforeEach,afterEach,test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {existsSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {isResources,managedTempLimit} from '../shared/resources';
import {resources} from './resources';
import {taskScratch} from './scratch';
import {assignment,fixtureRepo} from './fixtures';
import {runAgent} from './agent-run';

let state:string,root:string,db:Database,scratch:ReturnType<typeof taskScratch>;
const linux=test.skipIf(process.platform!=='linux');
const allow=process.env.KINETIC_ALLOW_CLEANUP,auto=process.env.KINETIC_AUTO_CLEANUP;
const sample=()=>resources(state,{state,db});
beforeEach(()=>{
 process.env.KINETIC_ALLOW_CLEANUP='1';delete process.env.KINETIC_AUTO_CLEANUP;
 state=mkdtempSync(join(import.meta.dir,'.counts-'));root=join(state,'task-temp-v1');
 db=new Database(':memory:');scratch=taskScratch(db,state);
});
afterEach(()=>{
 if(allow===undefined)delete process.env.KINETIC_ALLOW_CLEANUP;else process.env.KINETIC_ALLOW_CLEANUP=allow;
 if(auto===undefined)delete process.env.KINETIC_AUTO_CLEANUP;else process.env.KINETIC_AUTO_CLEANUP=auto;
 db.close();rmSync(state,{recursive:true,force:true});
});
linux('only immediate directories count; records distinguish sealed from active',async()=>{
 const completed=scratch.begin()!,active=scratch.begin()!;
 await completed.complete();mkdirSync(join(active.temp,'nested'));
 symlinkSync(state,join(root,'link'));writeFileSync(join(root,'file'),'');
 const r=await sample();
 expect(r.managed_temp).toEqual({directories:2,unrecorded:1,truncated:false});
 expect(isResources(r)).toBe(true);expect(JSON.stringify(r)).not.toContain(state);
 const p=await scratch.cleanup.preview();expect(p.count).toBe(1);
 expect((await scratch.cleanup.apply(p.token)).removed).toBe(1);
 expect(existsSync(active.temp)).toBe(true);
});
linux('failed and cancelled attempts accumulate even with automatic cleanup',async()=>{
 process.env.KINETIC_AUTO_CLEANUP='1';
 const {gitBase}=fixtureRepo(state),bin=join(state,'fail');
 writeFileSync(bin,'#!/bin/sh\ncat >/dev/null\nexit 1\n',{mode:0o700});
 for(const mode of ['failed','cancelled'] as const){
  const run=runAgent(assignment(),{gitBase,state,bin,work:join(state,'work'),send:()=>{},submitDone:async()=>true,
   beginScratch:()=>{const a=scratch.begin();if(mode==='cancelled')queueMicrotask(()=>run.stop('cancel'));return a}});
  expect((await run.end).outcome).toBe(mode);
 }
 expect((await sample()).managed_temp).toEqual({directories:2,unrecorded:2,truncated:false});
 expect((await scratch.cleanup.preview()).count).toBe(0);
});
linux('entry budget includes non-directories',async()=>{
 mkdirSync(root,{mode:0o700});
 for(let i=0;i<managedTempLimit;i++)writeFileSync(join(root,String(i)),'');
 expect((await sample()).managed_temp?.truncated).toBe(false);
 writeFileSync(join(root,'extra'),'');
 expect((await sample()).managed_temp).toEqual({directories:0,unrecorded:0,truncated:true});
});
test('unavailable counts leave a valid legacy sample and do not create state',async()=>{
 const r=await sample();expect(isResources(r)).toBe(true);expect(r).not.toHaveProperty('managed_temp');
 expect(existsSync(root)).toBe(false);symlinkSync(state,root);
 expect(await sample()).not.toHaveProperty('managed_temp');
 const valid={directories:1,unrecorded:0,truncated:false};
 for(const bad of [{path:state},{directories:-1},{directories:managedTempLimit+1},{unrecorded:2},{unrecorded:0.1},{truncated:1}])
  expect(isResources({...r,managed_temp:{...valid,...bad}})).toBe(false);
});
