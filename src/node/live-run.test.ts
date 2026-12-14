import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,writeFileSync,rmSync,existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runtime} from './live-run';
import {makeTask} from '../shared/role-packet';
test('agent process: pause drains, stop waits for exit, revoke denies, replay never relaunches',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kin-live-')),old=process.env.PATH;
 const marker=join(dir,'started');
 try{
  writeFileSync(join(dir,'claude'),`#!${process.execPath}\nimport {appendFileSync} from 'node:fs';const t=await Bun.stdin.text();appendFileSync(${JSON.stringify(marker)},'x');if(t.includes('hold'))await Bun.sleep(10000);console.log('done');`,{mode:0o700});
  process.env.PATH=dir;
  using db=new Database(':memory:');const {control:c,run}=runtime(db);
  const a=makeTask('a'.repeat(32),'b'.repeat(40),'review','hold','sample');
  const b=makeTask('b'.repeat(32),'b'.repeat(40),'review','check','sample');
  const key=(k:string)=>c.change('claude',k);
  key('a');await expect(run(a)).rejects.toThrow('Not enabled');key('p');
  const running=run(a);
  for(let i=0;i<200&&!existsSync(marker);i++)await Bun.sleep(5);
  expect(existsSync(marker)).toBe(true);key('p');await expect(run(b)).rejects.toThrow('Not enabled');
  expect(c.jobs()[0].state).toBe('running');expect(c.stop(a.id)).toBe(true);expect(c.agents()[0].held).toBe(1);
  expect((await running).failure).toBe('exited');expect(c.agents()[0].held).toBe(0);
  key('p');key('r');await expect(run(b)).rejects.toThrow('Not enabled');key('a');key('p');
  expect((await run(b)).output?.trim()).toBe('done');key('r');
  expect((await run(a)).failure).toBe('exited');expect((await run(b)).output?.trim()).toBe('done');
  expect(readFileSync(marker,'utf8')).toBe('xx');
 }finally{process.env.PATH=old;rmSync(dir,{recursive:true,force:true})}
});
