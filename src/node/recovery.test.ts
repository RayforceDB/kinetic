import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runtime} from './live-run';
import {generateClaimed} from './role-generation';
import {acquireInstance} from './instance';
import {claimRole,failAbandoned,finishRole} from '../shared/role-slots';
import {makeTask} from '../shared/role-packet';

const task=(n:string)=>makeTask(n.repeat(32),'a'.repeat(40),'review','Review it.','src');
function node(db:Database){
 const n=runtime(db);
 if(n.control.change('claude','a')!=='Already authorized')n.control.change('claude','p');
 return n;
}
const held=(n:ReturnType<typeof runtime>)=>n.control.agents().find(a=>a.name==='claude')!.held;

test('a claim left by a dead process is failed on recovery and frees its slot',async()=>{
 using db=new Database(':memory:');
 const first=node(db),crashed=task('1'),done=task('2');
 expect(claimRole(db,crashed.id,crashed.digest,'claude')).toBe(true);
 expect(held(first)).toBe(1);
 // The owning process died before recording a result or failure.
 const second=node(db);
 expect(second.lookup(crashed)).toEqual({op:'pending'});
 expect(failAbandoned(db,'claude')).toBe(1);
 expect(held(second)).toBe(0);
 expect(second.control.jobs()).toEqual([]);
 expect(second.lookup(crashed)).toEqual({op:'failed',failure:'exited'});
 // Finished and already failed roles are untouched, and a repeat is a no-op.
 expect(claimRole(db,done.id,done.digest,'claude')).toBe(true);
 finishRole(db,done.id,done.digest,'claude','ok');
 expect(failAbandoned(db,'claude')).toBe(0);
 expect(second.lookup(done)).toEqual({op:'result',output:'ok'});
});

test('any error after a claim records a terminal failure instead of holding the slot',async()=>{
 using db=new Database(':memory:');
 const n=node(db);
 for(const [digit,generate] of [
  ['3',async()=>{throw Error('Could not read provider output')}],
  ['4',async()=>'\u0000 not text'],
 ] as const){
  const t=task(digit);
  expect(claimRole(db,t.id,t.digest,'claude')).toBe(true);
  await generateClaimed(db,t,generate);
  expect(n.lookup(t)).toEqual({op:'failed',failure:'exited'});
  expect(held(n)).toBe(0);
 }
});

test('only one process can hold the node instance lock, and it is released on exit',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-lock-'));
 const path=join(dir,'instance.lock');
 const holder=Bun.spawn([process.execPath,'-e',`
  import {acquireInstance} from ${JSON.stringify(join(import.meta.dir,'instance.ts'))};
  acquireInstance(${JSON.stringify(path)});console.log('held');await Bun.sleep(60000);`],{stdout:'pipe'});
 try{
  const reader=holder.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain('held');
  expect(()=>acquireInstance(path)).toThrow('running');
  holder.kill('SIGKILL');await holder.exited;
  const lock=acquireInstance(path);
  expect(()=>acquireInstance(path)).toThrow('running');
  lock.close();
 }finally{holder.kill('SIGKILL');rmSync(dir,{recursive:true,force:true})}
});
