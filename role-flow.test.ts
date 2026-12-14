import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverRoleFlow, RoleFlowError, runRoleFlow } from './role-flow';
import { makeTask } from './role-packet';
import { claimRole, configure, finishRole } from './role-slots';
import { visitRole } from './role-wire';
import { identityPin } from './tls-attempt';

type Task = ReturnType<typeof makeTask>;
type Role = Task['role'];
type Connect = Parameters<typeof runRoleFlow>[2];

function identity(key?: string) {
  const openssl = Bun.spawnSync([
    'openssl', 'req', '-config', devNull, '-x509',
    ...(key ? ['-key', '/dev/stdin'] : [
      '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', '-',
    ]),
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'subjectKeyIdentifier=hash', '-addext', 'authorityKeyIdentifier=keyid:always',
    '-out', '-',
  ], {
    env: { PATH: process.env.PATH },
    stdin: key ? Buffer.from(key) : 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  if (openssl.exitCode !== 0) throw Error('Cannot create disposable TLS identity');
  const pem = openssl.stdout.toString();
  const split = pem.indexOf('-----BEGIN CERTIFICATE-----');
  if (split < 0 || (!key && split === 0)) throw Error('Missing disposable TLS identity');
  return { key: key ?? pem.slice(0, split), cert: pem.slice(split) };
}

const base = 'a'.repeat(40);
const codeTask = makeTask('1'.repeat(32), base, 'code', 'Implement the change.', 'original source');
const testTask = makeTask('2'.repeat(32), base, 'test', 'Write tests.', 'original test source');

async function fixture(use: (local: ReturnType<typeof setup>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-role-flow-'));
  try {
    await use(setup(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function setup(dir: string) {
  const controller = identity();
  const nodes = { code: identity(), test: identity(), review: identity() };
  const roles = ['code', 'test', 'review'] as const;
  const host = { ...controller, ca: roles.map(role => nodes[role].cert) };
  const assignments = {
    code: { task: codeTask, certificate: nodes.code.cert },
    test: { task: testTask, certificate: nodes.test.cert },
    reviewerCertificate: nodes.review.cert,
  };
  const pins = {
    code: identityPin(nodes.code.cert),
    test: identityPin(nodes.test.cert),
    review: identityPin(nodes.review.cert),
  };
  const outputs = {
    code: '"code"\r\n\\🙂\nthrow Error("opaque code");\n' + 'é'.repeat(5_000) + '\n',
    test: '"test"\n\\雪\r\nthrow Error("opaque tests");\n' + 'x'.repeat(10_000) + '\n',
    review: 'Mock review of both artifacts.\n',
  };
  const calls: string[] = [];
  const generated: Record<Role, Task[]> = { code: [], test: [], review: [] };
  function withDb<T>(role: Role, readonly: boolean, use: (db: Database) => T): T {
    using db = new Database(join(dir, role + '.db'), readonly ? { readonly: true } : { create: true });
    return use(db);
  }
  for (const role of roles) withDb(role, false, db => configure(db, 'claude', 1));

  const connect: Connect = async ({ port, role, op, pin, digest }) => {
    calls.push(`${role}:${op}`);
    expect(pin).toBe(pins[role]);
    using db = new Database(join(dir, role + '.db'), { readonly: op === 'lookup' });
    await visitRole(db, { ...nodes[role], controller: controller.cert, digest, provider: 'claude' },
      port, async task => {
        expect(op).toBe('run');
        generated[role].push(task);
        return outputs[role];
      });
  };
  return { nodes, host, assignments, pins, outputs, calls, generated, withDb, connect };
}

test('recovers both authors by lookup and binds the independent review to exact outputs and pins', async () => {
  await fixture(async ({ host, assignments, pins, outputs, calls, generated, withDb, connect }) => {
    const outcome = await runRoleFlow(host, assignments, connect);
    expect(calls).toEqual(['code:run', 'code:lookup', 'test:run', 'test:lookup', 'review:run', 'review:lookup']);
    expect(generated.code).toEqual([codeTask]);
    expect(generated.test).toEqual([testTask]);
    expect(generated.review).toHaveLength(1);
    const [review] = generated.review;
    expect(review.role).toBe('review');
    expect(review.base).toBe(base);
    expect(JSON.parse(review.source)).toEqual({
      reviewerPin: pins.review,
      code: { pin: pins.code, id: codeTask.id, digest: codeTask.digest, output: outputs.code },
      test: { pin: pins.test, id: testTask.id, digest: testTask.digest, output: outputs.test },
    });
    expect(outcome).toEqual({
      receipts: {
        code: { pin: pins.code, result: { id: codeTask.id, digest: codeTask.digest, output: outputs.code } },
        test: { pin: pins.test, result: { id: testTask.id, digest: testTask.digest, output: outputs.test } },
        review: { pin: pins.review, result: { id: review.id, digest: review.digest, output: outputs.review } },
      },
      recoveryPlan: {
        code: { op: 'lookup', pin: pins.code, task: codeTask },
        test: { op: 'lookup', pin: pins.test, task: testTask },
        review: { op: 'lookup', pin: pins.review, task: review },
      },
    });
    expect(Object.isFrozen(outcome.recoveryPlan)).toBe(true);
    expect(Object.isFrozen(outcome.recoveryPlan.review)).toBe(true);
    expect(Object.isFrozen(review)).toBe(true);

    for (const role of ['code', 'test', 'review'] as const) {
      withDb(role, false, db => configure(db, 'claude', 0));
    }
    calls.length = 0;
    expect(await recoverRoleFlow(host, assignments, connect)).toEqual(outcome);
    expect(calls).toEqual(['code:lookup', 'test:lookup', 'review:lookup']);
    expect(generated).toEqual({ code: [codeTask], test: [testTask], review: [review] });
  });
});

test('rejects invalid parent assignments and shared public keys before offering any role', async () => {
  await fixture(async ({ host, assignments, nodes }) => {
    const shared = identity(nodes.code.key);
    expect(identityPin(shared.cert)).not.toBe(identityPin(nodes.code.cert));
    let offers = 0;
    const connect = async () => { offers++; };

    await expect(runRoleFlow(host, { ...assignments, reviewerCertificate: shared.cert }, connect))
      .rejects.toThrow('distinct public keys');
    await expect(runRoleFlow(host, {
      ...assignments, test: { ...assignments.test, certificate: shared.cert },
    }, connect)).rejects.toThrow('distinct public keys');

    for (const task of [
      codeTask,
      makeTask(codeTask.id, base, 'test', 'Write tests.', ''),
      makeTask(testTask.id, 'b'.repeat(40), 'test', 'Write tests.', ''),
    ]) {
      await expect(runRoleFlow(host, { ...assignments, test: { ...assignments.test, task } }, connect))
        .rejects.toThrow('shared base');
    }
    const tampered = { ...codeTask, source: 'different source' };
    await expect(runRoleFlow(host, { ...assignments, code: { ...assignments.code, task: tampered } }, connect))
      .rejects.toThrow('digest mismatch');
    expect(offers).toBe(0);
  });
});

test('allows exactly 64 KiB of review source and rejects one additional UTF-8 byte before review', async () => {
  for (const extra of [0, 1]) {
    await fixture(async ({ host, assignments, pins, outputs, calls, generated, connect }) => {
      outputs.test = '"\\\r\n';
      const overhead = Buffer.byteLength(JSON.stringify({
        reviewerPin: pins.review,
        code: { pin: pins.code, id: codeTask.id, digest: codeTask.digest, output: '' },
        test: { pin: pins.test, id: testTask.id, digest: testTask.digest, output: outputs.test },
      }));
      const available = 64 * 1024 - overhead;
      outputs.code = 'é'.repeat(Math.floor(available / 2)) + 'x'.repeat(available % 2 + extra);
      const work = runRoleFlow(host, assignments, connect);
      if (extra === 0) {
        const outcome = await work;
        expect(Buffer.byteLength(generated.review[0].source)).toBe(64 * 1024);
        expect(outcome.receipts.review?.result.output).toBe(outputs.review);
      } else {
        const error = await work.catch(cause => cause);
        expect(error).toBeInstanceOf(RoleFlowError);
        expect(error.message).toMatch('Review source exceeds 65536 UTF-8 bytes');
        expect(error.progress.receipts.code.result.output).toBe(outputs.code);
        expect(error.progress.receipts.test.result.output).toBe(outputs.test);
        expect(error.progress.recoveryPlan.review).toBeNull();
        expect(calls).toEqual(['code:run', 'code:lookup', 'test:run', 'test:lookup']);
        expect(generated.review).toEqual([]);
      }
    });
  }
});

test('pending authors block review and a missing review receipt never triggers a run during recovery', async () => {
  await fixture(async ({ host, assignments, pins, outputs, calls, generated, withDb, connect }) => {
    withDb('code', false, db => claimRole(db, codeTask.id, codeTask.digest, 'claude'));
    const pending = await runRoleFlow(host, assignments, connect);
    expect(pending.receipts.code).toBeNull();
    expect(pending.receipts.test?.result.output).toBe(outputs.test);
    expect(pending.recoveryPlan.review).toBeNull();
    expect(calls).toEqual(['code:run', 'code:lookup', 'test:run', 'test:lookup']);

    calls.length = 0;
    expect(await recoverRoleFlow(host, assignments, connect)).toEqual(pending);
    expect(calls).toEqual(['code:lookup', 'test:lookup']);

    withDb('code', false, db => finishRole(db, codeTask.id, codeTask.digest, 'claude', outputs.code));
    calls.length = 0;
    const error = await recoverRoleFlow(host, assignments, connect).catch(cause => cause);
    expect(error).toBeInstanceOf(RoleFlowError);
    expect(error.progress.recoveryPlan.review).toMatchObject({ op: 'lookup', pin: pins.review });
    expect(error.progress.receipts.review).toBeNull();
    expect(calls).toEqual(['code:lookup', 'test:lookup', 'review:lookup']);
    expect(generated).toEqual({ code: [], test: [testTask], review: [] });

    const completed = await runRoleFlow(host, assignments, connect);
    expect(completed.recoveryPlan).toEqual(error.progress.recoveryPlan);
    expect(completed.receipts.review?.result.output).toBe(outputs.review);
    expect(generated.code).toEqual([]);
    expect(generated.test).toEqual([testTask]);
  });
});
