import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('lost replies after commit: recover without issuing another task',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'kinetic-model-'));
 const id='ba'.repeat(16);
 const file=join(import.meta.dir,'model-job.ts');
 const call=(op:string,text='')=>Bun.spawnSync([process.execPath,file,op,id],{cwd,env:{},stdin:Buffer.from(text)});
 const read=(op:string,text='')=>JSON.parse(call(op,text).stdout.toString());
 try {
  const {task}=read('reserve');
  expect(task.id).toBe(id);
  expect(read('reserve')).toEqual({id,created:false,state:'unconfirmed'});
  const text=JSON.stringify({id,input:task.input,cases:[['00',0],['ff',255],['1a',26],['FF',null],['x0',null],['0',null]]});
  for(const bad of [text.replace(task.input,'wrong'),text.replace('255','254')])expect(call('submit',bad).exitCode).not.toBe(0);
  expect(read('status').state).toBe('unconfirmed');
  const p=Bun.spawnSync([process.execPath,'-e',`import {modelJob} from ${JSON.stringify(file)};modelJob('submit','${id}',await Bun.stdin.text());process.kill(process.pid,'SIGKILL')`],{cwd,env:{},stdin:Buffer.from(text)});
  expect(p.signalCode).toBe('SIGKILL');
  const result=read('status');
  expect(result.state).toBe('verified');
  expect(read('submit',text)).toEqual(result);
  expect(read('reserve')).toEqual(result);
  expect(call('submit',text+' ').exitCode).not.toBe(0);
  const db=new Database(join(cwd,'.kinetic/jobs.db'));
  try {
    db.run("UPDATE parser_jobs SET report=report||' '");
    expect(call('status').exitCode).not.toBe(0);
  } finally {db.close()}
 } finally {rmSync(cwd,{recursive:true,force:true})}
});
