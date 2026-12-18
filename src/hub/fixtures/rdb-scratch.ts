// Run by rdb.test.ts as `bun test` with KINETIC_RDB_TEST_DIR set: a database the test never closes,
// and a child process with one of its own, stopped with SIGTERM. Neither may leave its directory.
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Rdb } from '../rdb';

test('scratch databases left open and in a stopped child', async () => {
  const run = process.env.KINETIC_RDB_TEST_DIR!;
  const db = new Rdb();
  db.insert('task', { repo: 'Ray/A', kind: 'issue', number: 1, ref: 'main', role: 'fix', title: 't', state: 'open', created_at: 1 });
  expect(db.dir!.startsWith(run + '/')).toBe(true);
  const src = `import { Rdb } from ${JSON.stringify(join(import.meta.dir, '..', 'rdb.ts'))}; console.log(new Rdb().dir); setInterval(() => {}, 1000);`;
  const child = Bun.spawn([process.execPath, '--eval', src], { env: { ...process.env }, stdout: 'pipe', stderr: 'inherit', stdin: 'ignore' });
  const reader = child.stdout.getReader();
  let out = '';
  while (!out.includes('\n')) { const { value, done } = await reader.read(); if (done) break; out += new TextDecoder().decode(value); }
  const dir = out.trim();
  expect(dir.startsWith(run + '/')).toBe(true);
  expect(existsSync(join(dir, 'CURRENT'))).toBe(true);
  child.kill('SIGTERM');
  await child.exited;
  expect(existsSync(dir)).toBe(true);
});
