import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {local} from './local';
import {Ledger} from './ledger';
import {capacity} from './capacity';

test('lost replacement grant fences prior worker and cannot be reused',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'kinetic-replace-'));
  const job='ab'.repeat(16);
  const status=async()=> (await local(['status',job],cwd) as {attempt:string}).attempt;
  try {
    await expect(local(['start',job],cwd,async()=>{throw Error('stopped')})).rejects.toThrow('stopped');
    const first=await status();
    const args=['replace-stopped',job,first];
    capacity(['0'],cwd);
    await expect(local(args,cwd)).rejects.toThrow('Capacity');
    capacity(['1'],cwd);
    const script=`import {local} from './local';await local(${JSON.stringify(args)},${JSON.stringify(cwd)},async()=>{process.kill(process.pid,'SIGKILL');throw Error()})`;
    const p=Bun.spawnSync([process.execPath,'-e',script],{cwd:import.meta.dir,env:{}});
    expect(p.signalCode).toBe('SIGKILL');
    const second=await status();
    expect(second).not.toBe(first);
    await expect(local(args,cwd)).rejects.toThrow('current outstanding');
    expect(await status()).toBe(second);
    const db=new Ledger(join(cwd,'.kinetic','jobs.db'));
    try {
      expect(()=>db.record(job,'author','stale',first)).toThrow('Stale attempt');
      expect(db.read(job,'author')).toBeNull();
      const retry=['replace-stopped',job,second];
      const results=await Promise.allSettled([local(retry,cwd),local(retry,cwd)]);
      expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
      const saved=db.read(job,'author');expect(saved).not.toBeNull();
      expect(()=>db.record(job,'author','late',second)).toThrow('Stale attempt');
      await expect(local(retry,cwd)).rejects.toThrow('current outstanding');
      expect((await local(['resume',job],cwd)).state).toBe('verified');
      expect(db.read(job,'author')).toBe(saved);
    } finally {db.close()}
  } finally {rmSync(cwd,{recursive:true,force:true})}
});
