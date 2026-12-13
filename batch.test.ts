import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
    await expect(batch(args, async () => { calls++; throw Error(); })).rejects.toThrow('Expected');
  }
  expect(calls).toBe(0);
});

test('a held author does not block a sibling or permit duplicate launches', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kinetic-batch-'));
  const release = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  let active = 0, peak = 0;
  const run = (args: string[]) => local(args, cwd, async (path, job, roles, attempt) => {
    peak = Math.max(peak, ++active);
    try {
      if (job === ids[0] && roles[0] === 'author') await release.promise;
      const result = await execute(path, job, roles, attempt);
      if (job === ids[2] && result.state === 'verified') complete.resolve();
      return result;
    } finally { active--; }
  });
  const pending = batch(['2', ...ids], run);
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
