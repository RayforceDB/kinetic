import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, initDispatch } from './node-dispatch';
import { availability, init, pause, setLimit } from './node-policy';
import { startService } from './node-service';
import { makeTask } from './role-packet';
import { recoverRole } from './role-slots';
import { identityPin } from './tls-attempt';

type Task = ReturnType<typeof makeTask>;
type Identity = { key: string; cert: string };
const intervalMs = 50;
const outputPrefix = 'Mock output for ';
const mockOutput = (id: string) => outputPrefix + id;

function identity(): Identity {
  const openssl = Bun.spawnSync([
    'openssl', 'req', '-config', '/dev/null', '-x509', '-newkey', 'ec',
    '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'subjectKeyIdentifier=hash', '-addext', 'authorityKeyIdentifier=keyid:always',
    '-keyout', '-', '-out', '-',
  ], {
    env: { PATH: process.env.PATH },
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 3000,
  });
  const pem = openssl.stdout.toString();
  const split = pem.indexOf('-----BEGIN CERTIFICATE-----');
  if (openssl.exitCode !== 0 || split <= 0) throw Error('Could not generate test identity');
  return { key: pem.slice(0, split), cert: pem.slice(split) };
}

function startWorker(path: string, local: Identity, controller: string, port: number) {
  const calls: string[] = [];
  let stopping = false;
  const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', '--eval', `
    import { Database } from 'bun:sqlite';
    import { pollNode } from './node-worker';

    const { path, local, port, intervalMs } = await Bun.stdin.json();
    const abort = new AbortController();
    const releases = new Map();
    process.on('message', ({ op, id }) => {
      if (op === 'release') releases.get(id)?.();
      if (op === 'stop') {
        abort.abort();
        process.send('stopping');
      }
    });

    using db = new Database(path, { create: false });
    db.run('PRAGMA busy_timeout=2000');
    await pollNode(db, { ...local, accept: () => true }, port, async task => {
      const { promise, resolve } = Promise.withResolvers();
      releases.set(task.id, resolve);
      process.send({ started: task.id });
      await promise;
      releases.delete(task.id);
      return ${JSON.stringify(outputPrefix)} + task.id;
    }, { signal: abort.signal, intervalMs });
    process.disconnect();
  `], {
    cwd: import.meta.dir, env: {},
    // OpenSSL stdout and this bootstrap stdin are anonymous pipes. IPC carries
    // only generation events and commands.
    stdin: Buffer.from(JSON.stringify({ path, local: { ...local, controller }, port, intervalMs })),
    stdout: 'ignore', stderr: 'ignore',
    ipc(message) {
      if (message === 'stopping') stopping = true;
      else if (typeof message?.started === 'string') calls.push(message.started);
    },
  });
  return {
    child, calls,
    stopping: () => stopping,
    release: (task: Task) => child.send({ op: 'release', id: task.id }),
    stop: () => child.send({ op: 'stop' }),
  };
}

type Worker = ReturnType<typeof startWorker>;

function exited({ child }: Worker) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function until(label: string, check: () => boolean, live: Worker[] = []) {
  const deadline = performance.now() + 6000;
  while (true) {
    for (const worker of live) {
      if (exited(worker)) {
        const { child } = worker;
        throw Error(`Worker ${child.pid} exited while waiting for ${label} (${child.exitCode ?? child.signalCode})`);
      }
    }
    if (check()) return;
    if (performance.now() >= deadline) throw Error(`Timed out waiting for ${label}`);
    await Bun.sleep(10);
  }
}

function open(path: string) {
  const db = new Database(path);
  db.run('PRAGMA busy_timeout=2000');
  return db;
}

function dispatch(db: Database, task: Task) {
  return db.query<{ state: string; result: string | null }, [string]>(
    'SELECT state, result FROM node_dispatch WHERE id = ?',
  ).get(task.id);
}

function task(n: number) {
  return makeTask(String(n).padStart(32, '0'), 'a'.repeat(40), 'code', `Mock task ${n}`, '');
}

function savedOutput(db: Database, task: Task) {
  return recoverRole(db, task.id, task.digest)?.output;
}

test('independent pollNode processes pause, recover across a controller restart, and drain on stop', async () => {
  const controller = identity();
  const [a, b] = [identity(), identity()];
  const certs = [a.cert, b.cert];
  const host = { ...controller, ca: certs };
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-node-process-'));
  const workers: Worker[] = [];
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  let ledger: Database | undefined;
  try {
    const ledgerPath = join(dir, 'controller.db');
    let db = ledger = open(ledgerPath);
    initDispatch(db);
    const aPath = join(dir, 'a.db');
    const bPath = join(dir, 'b.db');
    using aDb = open(aPath);
    using bDb = open(bPath);
    init(aDb);
    init(bDb);
    setLimit(aDb, 2);
    setLimit(bDb, 1);
    const [aFirst, bFirst, aDrain, bDrain, aQueued, bQueued] = [1, 2, 3, 4, 5, 6].map(task);
    const assign = (node: Identity, task: Task) => {
      expect(enqueue(db, identityPin(node.cert).split('/')[1]!, task)).toBe(true);
    };

    assign(a, aFirst);
    assign(b, bFirst);
    service = await startService(db, host, certs);
    const { port } = service;
    const workerA = startWorker(aPath, a, controller.cert, port);
    workers.push(workerA);
    const workerB = startWorker(bPath, b, controller.cert, port);
    workers.push(workerB);
    expect(new Set([process.pid, workerA.child.pid, workerB.child.pid]).size).toBe(3);

    await until('both mock generations to start', () => workerA.calls.length > 0 && workerB.calls.length > 0, workers);
    expect(workerA.calls).toEqual([aFirst.id]);
    expect(workerB.calls).toEqual([bFirst.id]);
    for (const [local, first] of [[aDb, aFirst], [bDb, bFirst]] as const) {
      expect(savedOutput(local, first)).toBeNull();
      expect(dispatch(db, first)?.state).toBe('pending');
    }

    // A has a spare slot. Pausing it preserves its claim and blocks the next grant.
    expect(availability(aDb).available).toBe(1);
    expect(pause(aDb)).toMatchObject({ limit: 0, held: 1 });
    assign(a, aDrain);
    await service.close();
    service = undefined;
    db.close();
    ledger = undefined;

    // Both results commit locally with the listener down.
    workerA.release(aFirst);
    workerB.release(bFirst);
    await until('both offline results', () =>
      savedOutput(aDb, aFirst) === mockOutput(aFirst.id) &&
      savedOutput(bDb, bFirst) === mockOutput(bFirst.id), workers);
    await Bun.sleep(intervalMs * 5);

    db = ledger = open(ledgerPath);
    initDispatch(db);
    for (const first of [aFirst, bFirst]) expect(dispatch(db, first)).toEqual({ state: 'pending', result: null });
    service = await startService(db, { ...host, bind: { address: '127.0.0.1', port } }, certs);
    expect(service.port).toBe(port);
    await until('both results on the restarted controller', () =>
      [aFirst, bFirst].every(first => dispatch(db, first)?.state === 'finished'), workers);
    for (const first of [aFirst, bFirst]) {
      expect(JSON.parse(dispatch(db, first)!.result!)).toEqual({
        id: first.id, digest: first.digest, output: mockOutput(first.id),
      });
    }
    expect(workerA.calls).toEqual([aFirst.id]);
    expect(workerB.calls).toEqual([bFirst.id]);

    assign(b, bDrain);
    await until('B to start new work while A is paused', () => workerB.calls.includes(bDrain.id), workers);
    await Bun.sleep(intervalMs * 5);
    expect(dispatch(db, aDrain)?.state).toBe('queued');
    expect(savedOutput(aDb, aDrain)).toBeUndefined();
    expect(workerA.calls).toEqual([aFirst.id]);
    setLimit(aDb, 1);
    await until('A to resume', () => workerA.calls.includes(aDrain.id), workers);

    for (const worker of workers) worker.stop();
    await until('both stop requests to be acknowledged', () => workers.every(worker => worker.stopping()), workers);
    assign(a, aQueued);
    assign(b, bQueued);
    await Bun.sleep(intervalMs * 5);
    expect(workers.some(exited)).toBe(false);
    expect(savedOutput(aDb, aDrain)).toBeNull();
    expect(savedOutput(bDb, bDrain)).toBeNull();

    // Each process exits cleanly only after its own gate opens and its result is durable.
    workerA.release(aDrain);
    await until('A to exit', () => exited(workerA), [workerB]);
    expect(await workerA.child.exited).toBe(0);
    expect(savedOutput(aDb, aDrain)).toBe(mockOutput(aDrain.id));
    expect(savedOutput(bDb, bDrain)).toBeNull();

    workerB.release(bDrain);
    await until('B to exit', () => exited(workerB));
    expect(await workerB.child.exited).toBe(0);
    expect(savedOutput(bDb, bDrain)).toBe(mockOutput(bDrain.id));
    expect(workerA.calls).toEqual([aFirst.id, aDrain.id]);
    expect(workerB.calls).toEqual([bFirst.id, bDrain.id]);
    for (const queued of [aQueued, bQueued]) expect(dispatch(db, queued)?.state).toBe('queued');
  } finally {
    for (const worker of workers) if (!exited(worker)) worker.child.kill('SIGKILL');
    await Promise.all(workers.map(({ child }) => child.exited));
    try {
      await service?.close();
    } finally {
      ledger?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 25_000);
