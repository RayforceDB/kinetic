import {test, expect, mock} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {local} from './local';
import {Ledger} from './ledger';
import {capacity} from './capacity';
import {digest,round} from './protocol';
import {implement} from './example';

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

test('a stale stopped-attempt replacement leaves a reopened verified job unchanged',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'kinetic-completed-'));
  const path=join(cwd,'.kinetic','jobs.db');
  const job='ad'.repeat(16);
  const files=implement();
  const report=digest(files);
  const complete: NonNullable<Parameters<typeof local>[2]>=async(path,job,[role],attempt)=>{
    const db=new Ledger(path);
    try {
      const coordinator=round(job,db,attempt);
      coordinator.record(role,{job,role,value:role==='author'?files:report});
      return {job,nodes:[],...coordinator.status()};
    } finally {db.close()}
  };
  const snapshot=()=>{
    const db=new Database(path,{readonly:true});
    try {
      return {
        results:db.query('SELECT * FROM ledger WHERE job=? ORDER BY role').all(job),
        heads:db.query('SELECT * FROM heads WHERE job=? ORDER BY role').all(job),
        attempts:db.query('SELECT * FROM attempts WHERE job=? ORDER BY seq').all(job),
      };
    } finally {db.close()}
  };
  try {
    await local(['start',job],cwd,complete);
    await expect(local(['resume',job],cwd,async()=>{throw Error('stopped')})).rejects.toThrow('stopped');
    const stopped=await local(['status',job],cwd);
    expect(stopped).toMatchObject({state:'unconfirmed',role:'reviewer'});
    const retry=['replace-stopped',job,(stopped as {attempt:string}).attempt];
    expect(await local(retry,cwd,complete)).toMatchObject({state:'verified',digest:report});

    const saved=snapshot();
    expect(saved.attempts).toHaveLength(3);
    expect(saved.heads).toHaveLength(2);
    expect(saved.results).toHaveLength(2);
    const launch=mock(async()=>{throw Error('Unexpected launch')});
    // Each local request opens the ledger afresh.
    await expect(local(retry,cwd,launch)).rejects.toThrow('Already verified');
    expect(await local(['status',job],cwd)).toMatchObject({state:'verified',digest:report});
    expect(await local(['resume',job],cwd,launch)).toMatchObject({state:'verified',digest:report});
    expect(launch).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(saved);
  } finally {rmSync(cwd,{recursive:true,force:true})}
});

test('review replacement requires the original bytes and complete history', async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'kinetic-review-'));
  const job='ce'.repeat(16);
  const stopped=async()=>{throw Error('stopped')};
  const status=async()=> (await local(['status',job],cwd) as {attempt:string}).attempt;
  try {
    await local(['start',job],cwd);
    await expect(local(['resume',job],cwd,stopped)).rejects.toThrow('stopped');
    const first=await status();
    await expect(local(['replace-stopped',job,first],cwd,stopped)).rejects.toThrow('stopped');
    const second=await status();
    const retry=['replace-stopped',job,second];
    const db=new Database(join(cwd,'.kinetic','jobs.db'));
    try {
      const author=()=>db.query<{payload:string},[]>(`SELECT payload FROM ledger WHERE role='author'`).get()!.payload;
      const saved=author();
      db.run(`UPDATE ledger SET payload=payload||' '`);
      await expect(local(retry,cwd,stopped)).rejects.toThrow('Review input changed');
      db.run('UPDATE ledger SET payload=?',saved);
      db.run('CREATE TEMP TABLE backup AS SELECT * FROM attempts');
      for(const id of [first,second]){
        db.run('DELETE FROM attempts WHERE id=?',id);
        await expect(local(['replace-stopped',job,id===first?second:first],cwd,stopped)).rejects.toThrow('Attempt history');
        db.run('INSERT INTO attempts SELECT * FROM backup WHERE id=?',id);
      }
      expect((await local(retry,cwd)).state).toBe('verified');
      expect(author()).toBe(saved);
      db.run('DELETE FROM attempts WHERE id=?',first);
      await expect(local(['status',job],cwd)).rejects.toThrow('Attempt history');
    } finally {db.close()}
  } finally {rmSync(cwd,{recursive:true,force:true})}
});

for(const stage of ['offer','receipt']) test(`author history must survive until reviewer ${stage}`,async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'kinetic-history-'));
  const job='da'.repeat(16);
  try {
    await local(['start',job],cwd);
    const path=join(cwd,'.kinetic','jobs.db');
    const db=new Ledger(path);
    const raw=new Database(path);
    try {
      const attempt=db.decide(true,()=>db.claim(job,'reviewer'));
      if(!attempt)throw Error('No slot');
      const reviewer=round(job,db,attempt);
      expect(reviewer.offer('reviewer').state).toBe('ready');
      const message={role:'reviewer',job,value:digest(implement())};
      const send=()=>stage==='offer'?reviewer.offer('reviewer'):reviewer.record('reviewer',message);
      raw.run(`CREATE TEMP TABLE saved AS SELECT * FROM attempts WHERE role='author'`);
      raw.run(`DELETE FROM attempts WHERE role='author'`);
      expect(send).toThrow('Attempt history');
      expect(db.read(job,'reviewer')).toBeNull();
      raw.run('INSERT INTO attempts SELECT * FROM saved');
      const next=db.decide(true,()=>db.replaceStopped(job,'reviewer',attempt));
      expect(send).toThrow('Stale attempt');
      expect(round(job,db,next).record('reviewer',message).created).toBe(true);
    } finally {raw.close();db.close()}
  } finally {rmSync(cwd,{recursive:true,force:true})}
});
