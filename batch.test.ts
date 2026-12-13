import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { batch } from './batch';
import { local } from './local';
import { execute } from './demo';

const ids = ['01','02','03'].map(s => s.repeat(16));
test('preflight rejects invalid batches before any claim', async () => {
  let calls = 0;
  for (const args of [['1'], ['9', ...ids], ['2', ...ids, 'x'], ['2', ...ids, ids[0]],
    ['2', ...Array.from({ length: 65 }, (_, i) => String(i).padStart(32,'0'))]]) {
    await expect(batch(args, process.cwd(), async () => { calls++; throw Error(); })).rejects.toThrow('Expected');
  }
  expect(calls).toBe(0);
});

test('a held author does not block a sibling or permit duplicate launches', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kinetic-batch-'));
  const release = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  let active = 0, peak = 0;
  const launch: typeof execute = async (path, job, roles, attempt) => {
    peak = Math.max(peak, ++active);
    try {
      if (job === ids[0] && roles[0] === 'author') await release.promise;
      const result = await execute(path, job, roles, attempt);
      if (job === ids[2] && result.state === 'verified') complete.resolve();
      return result;
    } finally { active--; }
  };
  const pending = batch(['2', ...ids], cwd, launch);
  try {
    await complete.promise;
    expect(active).toBe(1);
    expect(peak).toBe(2);
    const restart = () => {
      const p = Bun.spawnSync([process.execPath, join(import.meta.dir,'batch.ts'), '2', ...ids], {cwd, env:{}, timeout:5000});
      return {code:p.exitCode, rows:JSON.parse(p.stdout.toString())};
    };
    const during = restart();
    expect(during.code).toBe(1);
    expect(during.rows.map(r => r.state)).toEqual(['unconfirmed','verified','verified']);
    expect(during.rows.flatMap(r => r.nodes)).toEqual([]);
    release.resolve();
    const rows = await pending;
    expect(rows.map((r:any) => r.job)).toEqual(ids);
    expect(rows.flatMap((r:any) => r.nodes)).toHaveLength(6);
    const after = restart();
    expect(after.code).toBe(0);
    expect(after.rows.flatMap(r => r.nodes)).toEqual([]);
  } finally {
    release.resolve(); await pending;
    rmSync(cwd,{recursive:true,force:true});
  }
});

test('mixed masks are reserved before dispatch, including delayed jobs', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kinetic-mixed-'));
  const args = ['1',ids[0],ids[1]+':01',ids[2]+':80'];
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = batch(args,cwd,async (...params) => {
    if (params[1]===ids[0]) {held.resolve();await release.promise;}
    return execute(...params);
  });
  try {
    await held.promise;
    let launches=0;
    const refuse=async()=>{launches++;throw Error('unexpected launch')};
    const fresh='ef'.repeat(16);
    for (const bad of [ids[2]+':00',ids[2],ids[2]+':AB',ids[2]+':01:00',fresh+':00']) {
      await expect(batch(['2',fresh,bad],cwd,refuse)).rejects.toThrow();
    }
    expect(launches).toBe(0);
    await expect(local(['start',ids[1],'80'],cwd,refuse)).rejects.toThrow('input mismatch');
    release.resolve();
    const rows = await pending;
    expect(new Set(rows.map((r:any)=>r.digest)).size).toBe(3);
    const restart = Bun.spawnSync([process.execPath,join(import.meta.dir,'batch.ts'),...args],{cwd,env:{}});
    expect(restart.exitCode).toBe(0);
    expect(JSON.parse(restart.stdout.toString())).toEqual(rows.map((r:any)=>({...r,nodes:[]})));
    await expect(batch(['2',fresh,ids[2]+':81'],cwd,refuse)).rejects.toThrow('input mismatch');
    expect(launches).toBe(0);
    expect((await local(['start',fresh,'aa'],cwd)).state).toBe('awaiting-review');
  } finally {release.resolve();await pending;rmSync(cwd,{recursive:true,force:true})}
});

test('duplicate job IDs with different valid masks are rejected at preflight', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kinetic-dupmask-'));
  let launches = 0;
  const refuse = async () => { launches++; throw Error('unexpected launch'); };
  try {
    await expect(batch(['2', ids[0]+':01', ids[0]+':80'], cwd, refuse)).rejects.toThrow('Expected');
    await expect(batch(['2', ids[0], ids[0]+':01'], cwd, refuse)).rejects.toThrow('Expected');
    expect(launches).toBe(0);
    expect(existsSync(join(cwd,'.kinetic','jobs.db'))).toBe(false);
  } finally {
    rmSync(cwd,{recursive:true,force:true});
  }
});
