import {test, expect, mock} from 'bun:test';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {local} from './local';
import {implement,review} from './example';

test('all masks: independent output check and protected test',()=>{
  for(let i=0;i<256;i++) {
    const mask=i.toString(16).padStart(2,'0');
    const files=implement(mask);
    expect(review(files,mask)).toBe(true);
    expect(review(files,mask==='00'?'01':'00')).toBe(false);
    expect(files[0][1]).toContain(`counts[255]).toBe(${i.toString(2).replaceAll('0','').length})`);
  }
});

test('distinct jobs retain input through review and refuse changed retries before dispatch',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kinetic-input-'));
  try {
    let launches=0;
    const refuse=async()=>{launches++;throw Error('unexpected launch')};
    const a='aa'.repeat(16), b='bb'.repeat(16);
    for(const bad of ['0','00x','0F','']) await expect(local(['start',a,bad],dir,refuse)).rejects.toThrow('mask');
    await Promise.all([local(['start',a,'01'],dir),local(['start',b,'80'],dir)]);
    await expect(local(['start',a,'80'],dir,refuse)).rejects.toThrow('input mismatch');
    const results=await Promise.all([a,b].map(job=>local(['resume',job],dir)));
    expect(results.map(r=>r.state)).toEqual(['verified','verified']);
    expect(results[0].digest).not.toBe(results[1].digest);
    await expect(local(['start',a],dir,refuse)).rejects.toThrow('input mismatch');
    expect((await local(['start',a,'01'],dir,refuse)).nodes).toEqual([]);
    expect(launches).toBe(0);
  } finally {rmSync(dir,{recursive:true,force:true})}
});

import {Database} from 'bun:sqlite';
import {Ledger} from './ledger';
import {round} from './protocol';

test('a mask with trailing whitespace is rejected before admission or launch',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kinetic-invalid-mask-'));
  const job='ac'.repeat(16);
  const launch=mock(async()=>{throw Error('unexpected launch')});
  try {
    const state=join(dir,'.kinetic');
    mkdirSync(state);
    const path=join(state,'jobs.db');
    new Ledger(path).close();

    await expect(local(['start',job,'01 '],dir,launch)).rejects.toThrow('mask');
    expect(launch).not.toHaveBeenCalled();

    const raw=new Database(path,{readonly:true});
    try {
      expect(raw.query('SELECT mask FROM inputs WHERE job=?').get(job)).toBeNull();
      expect(raw.query('SELECT role FROM claims WHERE job=?').get(job)).toBeNull();
    } finally {raw.close()}
  } finally {rmSync(dir,{recursive:true,force:true})}
});

test('stopped author retains its admitted mask through replacement',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kinetic-pin-'));
  const job='da'.repeat(16);
  try {
    await expect(local(['start',job,'01'],dir,async()=>{throw Error('stopped')})).rejects.toThrow('stopped');
    const path=join(dir,'.kinetic','jobs.db');
    const db=new Ledger(path), raw=new Database(path);
    try {
      const attempt=db.current(job,'author')!;
      const delayed=round(job,db,attempt);
      for(const changed of ['80','ff']) {
        raw.run(changed==='80'?"UPDATE inputs SET mask='80'":"DELETE FROM inputs");
        expect(()=>delayed.offer('author')).toThrow('Input pin');
        expect(()=>delayed.record('author',{job,role:'author',value:implement(changed)})).toThrow('Input pin');
        await expect(local(['replace-stopped',job,attempt],dir)).rejects.toThrow('Input pin');
        expect(db.read(job,'author')).toBeNull();
      }
      raw.run("INSERT INTO inputs VALUES(?, '01')",job);
      expect((await local(['replace-stopped',job,attempt],dir)).state).toBe('awaiting-review');
      expect((await local(['resume',job],dir)).state).toBe('verified');
    } finally {db.close();raw.close()}
  } finally {rmSync(dir,{recursive:true,force:true})}
});

test('pre-mask fixed job resumes after schema upgrade',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kinetic-fixed-'));
  const job='ad'.repeat(16);
  try {
    await local(['start',job],dir);
    const raw=new Database(join(dir,'.kinetic','jobs.db'));
    try {raw.exec('DROP TABLE inputs; ALTER TABLE claims DROP COLUMN admitted');}
    finally {raw.close()}
    expect((await local(['status',job],dir)).state).toBe('awaiting-review');
    expect((await local(['resume',job],dir)).state).toBe('verified');
  } finally {rmSync(dir,{recursive:true,force:true})}
});

test('machine distinguishes preflight conflict from unknown execution',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'kinetic-machine-'));
  const job='bf'.repeat(16);
  function call(script:string,...args:string[]) {
    const p=Bun.spawnSync([process.execPath,join(import.meta.dir,script),...args],{cwd,env:{}});
    expect(p.exitCode).toBe(2);
    expect(JSON.parse(p.stdout.toString())).toEqual({job,requested:'80',nodes:[],state:'input-conflict'});
  }
  try {
    await local(['start',job,'01'],cwd);
    call('local.ts','status',job,'80');
    call('batch.ts','2','fa'.repeat(16),job+':80');
    expect((await local(['status',job,'01'],cwd)).state).toBe('awaiting-review');
    await expect(local(['status','fa'.repeat(16)],cwd)).rejects.toThrow('No recorded');
  } finally {rmSync(cwd,{recursive:true,force:true})}
});
