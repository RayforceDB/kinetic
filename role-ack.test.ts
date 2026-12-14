import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTask, makeTask } from './role-packet';
import { configure, recoverRole } from './role-slots';
import { listen } from './tls-coordinator';
import { offerRole, visitRole } from './role-wire';

type Task = ReturnType<typeof checkTask>;

// Throwaway self-signed loopback identities, passed only in memory.
function identity() {
  const p = Bun.spawnSync([
    'openssl', 'req', '-config', devNull, '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', '-', '-out', '-',
  ], { env: { PATH: process.env.PATH }, stdout: 'pipe', stderr: 'ignore' });
  if (p.exitCode !== 0) throw Error('Cannot create test identity');
  const pem = p.stdout.toString();
  const split = pem.indexOf('-----BEGIN CERTIFICATE-----');
  return { key: pem.slice(0, split), cert: pem.slice(split) };
}

// Mock fault: the first receipt read after a committed claim fails, so the pending
// acknowledgement cannot be built or sent. The claim itself is already durable.
function failAckAfterClaim(db: Database) {
  let armed = false;
  let used = false;
  return new Proxy(db, {
    get(target, key) {
      if (key === 'transaction') {
        return (fn: () => unknown) => {
          const tx = target.transaction(fn);
          return {
            immediate: () => {
              const result = tx.immediate();
              if (result === true && !used) armed = used = true;
              return result;
            },
          };
        };
      }
      if (key === 'query') {
        return (sql: string) => {
          if (armed) {
            armed = false;
            throw Error('Mock pending ack failure');
          }
          return target.query(sql);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Database;
}

const base = 'b'.repeat(40);
const output = 'export const answer = 42;\n';

async function setup(run: (env: {
  dir: string; dbPath: string; host: Parameters<typeof offerRole>[0];
  node: { key: string; cert: string }; controller: { key: string; cert: string };
  open: (readonly?: boolean) => Database;
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-role-ack-'));
  const dbPath = join(dir, 'role.db');
  const dbs: Database[] = [];
  const open = (readonly = false) => {
    const db = new Database(dbPath, readonly ? { readonly: true } : { create: true });
    dbs.push(db);
    return db;
  };
  try {
    const controller = identity();
    const node = identity();
    const host = { ...controller, ca: [node.cert], bind: { address: '127.0.0.1', port: 0 } };
    await run({ dir, dbPath, host, node, controller, open });
  } finally {
    for (const db of dbs) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const local = (node: { key: string; cert: string }, controller: { cert: string }, task: Task) =>
  ({ ...node, controller: controller.cert, digest: task.digest, provider: 'claude' as const });

test('failed pending ack still starts the committed run once; recovery is read-only', async () => {
  await setup(async ({ host, node, controller, open }) => {
    const db = open();
    configure(db, 'claude', 1);
    const task = makeTask('1'.repeat(32), base, 'code', 'Set the answer.', 'export const answer = 0;\n');
    const other = makeTask('2'.repeat(32), base, 'code', 'Another change.', 'export const x = 0;\n');
    const gate = Promise.withResolvers<void>();
    const calls: Task[] = [];
    const generate = async (t: Task) => { calls.push(t); await gate.promise; return output; };

    const offer = await offerRole(host, node.cert, task, 'run');
    const visit = visitRole(failAckAfterClaim(db), local(node, controller, task), offer.port, generate);
    void visit.catch(() => {});
    // The controller never sees the pending ack: its status is uncertain.
    expect(await offer.done.then(() => 'resolved', () => 'rejected')).toBe('rejected');
    for (let i = 0; i < 100 && calls.length === 0; i++) await Bun.sleep(10);
    expect(calls).toEqual([task]);
    expect(recoverRole(db, task.id, task.digest)).toEqual({ provider: 'claude', output: null });

    // Uncertain status: another run of the same task is pending and does not generate again.
    const again = await offerRole(host, node.cert, task, 'run');
    await visitRole(db, local(node, controller, task), again.port, generate);
    expect(await again.done).toBeNull();
    // The slot is still held: no capacity is freed by the failed ack.
    const busy = await offerRole(host, node.cert, other, 'run');
    const busyVisit = visitRole(db, local(node, controller, other), busy.port, generate);
    expect((await Promise.allSettled([busyVisit, busy.done])).map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(await busyVisit.catch(e => e.message)).toBe('No capacity');

    gate.resolve();
    expect(await visit.catch(e => e.message)).toBe('Mock pending ack failure');
    expect(calls).toEqual([task]);

    // Read-only recovery by lookup returns the stored result without generating.
    db.close();
    const paused = open(true);
    const look = await offerRole(host, node.cert, task, 'lookup');
    await visitRole(paused, local(node, controller, task), look.port, async () => { throw Error('Lookup generated'); });
    expect(await look.done).toEqual({ id: task.id, digest: task.digest, output });
    expect(calls.length).toBe(1);
  });
});

test('failed ack plus failed generation keeps the claim and never retries', async () => {
  await setup(async ({ host, node, controller, open }) => {
    const db = open();
    configure(db, 'claude', 1);
    const task = makeTask('3'.repeat(32), base, 'code', 'Set the answer.', 'export const answer = 0;\n');
    const other = makeTask('4'.repeat(32), base, 'code', 'Another change.', 'export const x = 0;\n');
    let calls = 0;
    const generate = async () => { calls++; throw Error('Mock provider failure'); };

    const offer = await offerRole(host, node.cert, task, 'run');
    const [visit, done] = await Promise.allSettled([
      visitRole(failAckAfterClaim(db), local(node, controller, task), offer.port, generate), offer.done,
    ]);
    expect(done.status).toBe('rejected');
    expect(visit.status).toBe('rejected');
    const error = (visit as PromiseRejectedResult).reason;
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors.map((e: Error) => e.message)).toEqual(['Mock pending ack failure', 'Mock provider failure']);
    expect(calls).toBe(1);

    // No result, claim retained, slot still used, and a repeat run does not regenerate.
    expect(recoverRole(db, task.id, task.digest)).toEqual({ provider: 'claude', output: null });
    const again = await offerRole(host, node.cert, task, 'run');
    await visitRole(db, local(node, controller, task), again.port, generate);
    expect(await again.done).toBeNull();
    const busy = await offerRole(host, node.cert, other, 'run');
    const busyVisit = visitRole(db, local(node, controller, other), busy.port, generate);
    expect((await Promise.allSettled([busyVisit, busy.done])).map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(calls).toBe(1);

    db.close();
    const paused = open(true);
    const look = await offerRole(host, node.cert, task, 'lookup');
    await visitRole(paused, local(node, controller, task), look.port, generate);
    expect(await look.done).toBeNull();
    expect(calls).toBe(1);
  });
});

test('controller that drops the connection after the request: run happens once either way', async () => {
  await setup(async ({ host, node, controller, open }) => {
    const db = open();
    configure(db, 'claude', 1);
    const task = makeTask('5'.repeat(32), base, 'code', 'Set the answer.', 'export const answer = 0;\n');
    let calls = 0;
    // Mock controller: sends a run request, then resets without reading the ack.
    const { port, done } = await listen(host, async socket => {
      await new Promise<void>(resolve => socket.write(JSON.stringify({ op: 'run', task }) + '\n', () => resolve()));
      socket.resetAndDestroy();
      return 'dropped';
    });
    const [visit] = await Promise.allSettled([
      visitRole(db, local(node, controller, task), port, async () => { calls++; return output; }),
      done,
    ]);
    // Whether the ack write fails is timing dependent; the durable outcome is not.
    expect(['fulfilled', 'rejected']).toContain(visit.status);
    expect(calls).toBe(1);
    db.close();
    const paused = open(true);
    const look = await offerRole(host, node.cert, task, 'lookup');
    await visitRole(paused, local(node, controller, task), look.port, async () => { throw Error('Lookup generated'); });
    expect(await look.done).toEqual({ id: task.id, digest: task.digest, output });
  });
});
