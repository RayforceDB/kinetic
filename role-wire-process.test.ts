import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTask } from './role-packet';
import { recoverRole } from './role-slots';
import { offerRole } from './role-wire';

function identity(cwd: string) {
  const openssl = Bun.spawnSync([
    'openssl', 'req', '-config', devNull, '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', '-', '-out', '-',
  ], { cwd, env: { PATH: process.env.PATH }, stdout: 'pipe', stderr: 'ignore' });
  if (openssl.exitCode !== 0) throw Error('Cannot create ephemeral TLS identity');
  const pem = openssl.stdout.toString();
  const split = pem.indexOf('-----BEGIN CERTIFICATE-----');
  if (split <= 0) throw Error('OpenSSL did not return a key and certificate');
  return { key: pem.slice(0, split), cert: pem.slice(split) };
}

const output = 'export const answer = 42;\n';
const nodeScript = `
  import { Database } from 'bun:sqlite';
  import { existsSync, writeFileSync } from 'node:fs';
  import { configure } from ${JSON.stringify(join(import.meta.dir, 'role-slots.ts'))};
  import { visitRole } from ${JSON.stringify(join(import.meta.dir, 'role-wire.ts'))};

  const [, operation, port, digest] = process.argv;
  const tls = JSON.parse(await Bun.stdin.text());
  const db = new Database('role.db', operation === 'lookup' ? { readonly: true } : { create: true });
  try {
    if (operation === 'run') configure(db, 'claude', 1);
    await visitRole(db, { ...tls, digest, provider: 'claude' }, Number(port), async task => {
      if (operation !== 'run') throw Error('Lookup invoked generation');
      if (task.role !== 'code') throw Error('Expected the code role');
      writeFileSync('started', '', { flag: 'wx' });
      while (!existsSync('release')) await Bun.sleep(10);
      return ${JSON.stringify(output)};
    });
  } finally {
    db.close();
  }
`;

test('a code role finishes after controller disconnect and a fresh Bun process recovers it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-role-wire-process-'));
  const dbPath = join(dir, 'role.db');
  const started = join(dir, 'started');
  const task = makeTask(
    'a'.repeat(32), 'b'.repeat(40), 'code', 'Set the answer to 42.', 'export const answer = 0;',
  );
  const children: Bun.Subprocess[] = [];
  const offers: Promise<unknown>[] = [];
  try {
    const controller = identity(dir);
    const node = identity(dir);
    const host = { ...controller, ca: [node.cert], bind: { address: '127.0.0.1', port: 0 } };

    async function connectNode(operation: 'run' | 'lookup') {
      const { port, done } = await offerRole(host, node.cert, task, operation);
      offers.push(done);
      void done.catch(() => {});
      // Only the anonymous stdin pipe carries the child's TLS identity.
      const child = Bun.spawn([process.execPath, '--eval', nodeScript, operation, String(port), task.digest], {
        cwd: dir,
        env: { HOME: dir, TMPDIR: dir },
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      children.push(child);
      const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
      void child.exited.then(() => clearTimeout(timeout));
      child.stdin.write(JSON.stringify({ ...node, controller: controller.cert }));
      child.stdin.end();
      return { child, done };
    }

    function receipt() {
      const db = new Database(dbPath, { readonly: true });
      try {
        return recoverRole(db, task.id, task.digest);
      } finally {
        db.close();
      }
    }

    const run = await connectNode('run');
    // The controller closes the one-shot connection when the pending reply settles.
    expect(await run.done).toBeNull();
    const deadline = performance.now() + 4_000;
    while (!existsSync(started)) {
      if (run.child.exitCode !== null) throw Error(`Role process exited before generation (${run.child.exitCode})`);
      if (performance.now() >= deadline) throw Error('Mock generation did not start');
      await Bun.sleep(10);
    }
    expect(receipt()).toEqual({ provider: 'claude', output: null });
    writeFileSync(join(dir, 'release'), '');
    expect(await run.child.exited).toBe(0);
    expect(receipt()).toEqual({ provider: 'claude', output });

    const lookup = await connectNode('lookup');
    const [result, exitCode] = await Promise.all([lookup.done, lookup.child.exited]);
    expect(exitCode).toBe(0);
    expect(result).toEqual({ id: task.id, digest: task.digest, output });
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await Promise.allSettled([...offers, ...children.map(child => child.exited)]);
    rmSync(dir, { recursive: true, force: true });
  }
}, 25_000);
