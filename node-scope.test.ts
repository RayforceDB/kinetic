import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { enqueue, initDispatch, nextDispatch } from './node-dispatch';
import { init, pause, setLimit } from './node-policy';
import { servePull, visitPull } from './node-pull';
import { startService } from './node-service';
import { makeTask } from './role-packet';
import { admitRole, finishRole, isRefused, recoverRole } from './role-slots';
import { identityPin } from './tls-attempt';
import { listen } from './tls-coordinator';

function identity() {
  const result = Bun.spawnSync([
    'openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', '-', '-out', '-',
  ], { env: { PATH: process.env.PATH } });
  if (result.exitCode !== 0) throw Error('Cannot create test identity');
  const pem = result.stdout.toString();
  const certStart = pem.indexOf('-----BEGIN CERTIFICATE');
  return { key: pem.slice(0, certStart), cert: pem.slice(certStart) };
}

function fixture() {
  const controller = identity();
  const node = identity();
  const host = { ...controller, ca: [node.cert] };
  const local = { ...node, controller: controller.cert, accept: () => true };
  const pin = identityPin(node.cert).split('/')[1]!;
  const dispatch = new Database(':memory:');
  const worker = new Database(':memory:');
  initDispatch(dispatch);
  init(worker);
  setLimit(worker, 1);
  return { host, local, pin, dispatch, worker, close: () => { dispatch.close(); worker.close(); } };
}

const task = (id: string) => makeTask(id.repeat(32), 'b'.repeat(40), 'review', 'Review the source.', `Source ${id}`);
const output = 'Review complete.';

function assignment(db: Database, id: string) {
  return db.query<{ position: number; state: string; result: string | null }, [string]>(
    'SELECT position, state, result FROM node_dispatch WHERE id = ?',
  ).get(id);
}

function expectNoAdmission(db: Database, offered: ReturnType<typeof task>) {
  expect(recoverRole(db, offered.id, offered.digest)).toBeNull();
  expect(isRefused(db, offered.id, offered.digest, 'claude')).toBe(false);
}

test('a scoped service grants and looks up only its digest without rotating other assignments', async () => {
  const { host, local, pin, dispatch, worker, close } = fixture();
  const pending = task('1');
  const queued = task('2');
  const fixed = task('3');
  const calls: string[] = [];
  const generate = async (offered: ReturnType<typeof task>) => {
    calls.push(offered.digest);
    return output;
  };
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    enqueue(dispatch, pin, pending);
    expect(nextDispatch(dispatch, pin, true)).toEqual({ op: 'run', task: pending });
    enqueue(dispatch, pin, queued);
    enqueue(dispatch, pin, fixed);
    const untouched = [pending, queued].map(({ id }) => assignment(dispatch, id));

    service = await startService(dispatch, { ...host, fixedDigest: fixed.digest }, [local.cert]);
    const scoped = { ...local, fixedDigest: fixed.digest };
    const port = service.port;
    pause(worker);
    await visitPull(worker, scoped, port, generate);
    expect(assignment(dispatch, fixed.id)?.state).toBe('queued');

    setLimit(worker, 1);
    await visitPull(worker, scoped, port, generate);
    expect(assignment(dispatch, fixed.id)?.state).toBe('pending');
    pause(worker);
    await visitPull(worker, scoped, port, generate);
    const deadline = performance.now() + 2000;
    while (assignment(dispatch, fixed.id)?.state === 'pending' && performance.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(assignment(dispatch, fixed.id)).toMatchObject({
      state: 'finished', result: JSON.stringify({ id: fixed.id, digest: fixed.digest, output }),
    });
    setLimit(worker, 1);
    await visitPull(worker, scoped, port, generate);
    expect(calls).toEqual([fixed.digest]);
    expect([pending, queued].map(({ id }) => assignment(dispatch, id))).toEqual(untouched);
  } finally {
    await service?.close();
    close();
  }
});

test.each(['run', 'result lookup', 'refusal lookup'])('a scoped worker fences an unrelated %s', async mode => {
  const { host, local, pin, dispatch, worker, close } = fixture();
  const offered = task('1');
  const accept = () => { throw Error('Unexpected acceptance'); };
  const generate = async () => { throw Error('Unexpected generation'); };
  try {
    enqueue(dispatch, pin, offered);
    if (mode !== 'run') {
      nextDispatch(dispatch, pin, true);
      admitRole(worker, offered.id, offered.digest, 'claude', mode === 'result lookup');
      if (mode === 'result lookup') finishRole(worker, offered.id, offered.digest, 'claude', output);
    }

    const { port, done } = await servePull(dispatch, host, local.cert);
    const [visit, served] = await Promise.allSettled([
      visitPull(worker, { ...local, accept, fixedDigest: task('2').digest }, port, generate), done,
    ]);
    expect(visit).toEqual({ status: 'rejected', reason: Error('Pull dispatch outside fixed digest') });
    expect(served).toMatchObject({ status: 'rejected' });
    expect(assignment(dispatch, offered.id)).toMatchObject({ state: 'pending', result: null });
    expect(dispatch.query('SELECT id FROM node_refusal').all()).toEqual([]);
    if (mode === 'run') expectNoAdmission(worker, offered);
  } finally {
    close();
  }
});

test('abort after the pull poll prevents a late run from reaching acceptance or admission', async () => {
  const { host, local, worker, close } = fixture();
  const offered = task('1');
  const abort = new AbortController();
  const reason = Error('Stopped after poll');
  const accept = () => { throw Error('Unexpected acceptance'); };
  const generate = async () => { throw Error('Unexpected generation'); };
  try {
    const { port, done } = await listen(host, async socket => {
      await once(socket, 'data');
      abort.abort(reason);
      const closed = once(socket, 'close');
      socket.write(JSON.stringify({ op: 'run', task: offered }) + '\n');
      await closed;
    });
    const [visit, served] = await Promise.allSettled([
      visitPull(worker, { ...local, accept, signal: abort.signal }, port, generate), done,
    ]);
    expect(visit).toEqual({ status: 'rejected', reason });
    expect(served).toMatchObject({ status: 'fulfilled' });
    expectNoAdmission(worker, offered);
  } finally {
    close();
  }
});

test('abort during acceptance leaves no claim or refusal', async () => {
  const { host, local, pin, dispatch, worker, close } = fixture();
  const offered = task('1');
  const abort = new AbortController();
  const reason = Error('Stopped during acceptance');
  const accept = () => { abort.abort(reason); return false; };
  const generate = async () => { throw Error('Unexpected generation'); };
  try {
    enqueue(dispatch, pin, offered);
    const { port, done } = await servePull(dispatch, host, local.cert);
    const [visit, served] = await Promise.allSettled([
      visitPull(worker, { ...local, accept, signal: abort.signal }, port, generate), done,
    ]);
    expect(visit).toEqual({ status: 'rejected', reason });
    expect(served).toMatchObject({ status: 'rejected' });
    expectNoAdmission(worker, offered);
  } finally {
    close();
  }
});
