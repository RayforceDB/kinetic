import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { enqueue, initDispatch, nextDispatch, recordFailure, recordRefusal, recordResult } from './node-dispatch';
import { handlePull } from './node-pull';
import { describeTask, snapshot } from './panel-data';
import { makeTask } from './role-packet';
import { identityPin } from './tls-attempt';

const base = 'a'.repeat(40);
const instruction = 'private task instruction';
const source = 'private task source';
const output = 'private provider output';
const task = (digit: string, role: Parameters<typeof makeTask>[2]) =>
  makeTask(digit.repeat(32), base, role, instruction, source);

function certificate(): Buffer {
  const result = Bun.spawnSync([
    'openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-days', '1', '-subj', '/CN=private-node', '-keyout', '/dev/null', '-out', '-',
  ], { env: { PATH: process.env.PATH } });
  if (result.exitCode !== 0) throw Error('Cannot create a test certificate');
  return Buffer.from(result.stdout);
}

async function poll(
  db: Database,
  peer: Buffer,
  message: unknown,
  options: { reply?: unknown; pins?: ReadonlySet<string>; expired?: boolean } = {},
) {
  const requests: unknown[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      requests.push(JSON.parse(chunk.toString()));
      done();
      if (options.reply !== undefined) this.push(JSON.stringify(options.reply) + '\n');
    },
  });
  try {
    socket.push(JSON.stringify(message) + '\n');
    const status = await handlePull(
      db, socket as unknown as TLSSocket, peer,
      options.pins ?? new Set([identityPin(peer)]), () => options.expired === true,
    );
    return { status, requests };
  } finally {
    socket.destroy();
  }
}

test('legacy polls retain liveness, clear old slot counts and preserve boolean grants', async () => {
  using db = new Database(':memory:');
  initDispatch(db);
  const peer = certificate();
  const pin = identityPin(peer).split('/')[1]!;
  const work = task('1', 'code');
  enqueue(db, pin, work);

  await poll(db, peer, { provider: 'claude', limit: 0, held: 0, available: 0 });
  const full = snapshot(db).nodes[0]!;
  expect(full).toMatchObject({ provider: 'claude', paused: true, held: 0, limit: 0, available: 0 });
  const before = Date.now();
  expect(await poll(db, peer, { available: false })).toEqual({
    status: 'idle', requests: [{ op: 'idle' }],
  });
  const legacy = snapshot(db);
  expect(legacy.nodes).toEqual([{
    node: full.node, seen: expect.any(Number), provider: 'claude',
    paused: null, held: null, limit: null, available: null,
  }]);
  expect(legacy.nodes[0]!.seen!).toBeGreaterThanOrEqual(before);
  expect(legacy.nodes[0]!.seen!).toBeLessThanOrEqual(legacy.now);
  expect(legacy.jobs[0]).toMatchObject({ state: 'queued', node: full.node });

  expect(await poll(db, peer, { available: true }, { reply: { pending: work.digest } })).toEqual({
    status: 'pending', requests: [{ op: 'run', task: work }],
  });
  expect(snapshot(db).jobs[0]).toEqual({ ...legacy.jobs[0]!, state: 'granted' });
});

test('a paused node can recover a held grant while queued work waits for capacity', async () => {
  using db = new Database(':memory:');
  initDispatch(db);
  const peer = certificate();
  const pin = identityPin(peer).split('/')[1]!;
  const first = task('1', 'code');
  const second = task('2', 'test');
  enqueue(db, pin, first);
  enqueue(db, pin, second);

  const running = { provider: 'claude', limit: 1, held: 0, available: 1 };
  await poll(db, peer, running, { reply: { pending: first.digest } });
  const initial = snapshot(db);
  expect(initial.nodes[0]).toMatchObject({ paused: false, limit: 1, held: 0, available: 1 });

  const paused = { provider: 'claude', limit: 0, held: 1, available: 0 };
  expect(await poll(db, peer, paused, {
    reply: { id: first.id, digest: first.digest, output },
  })).toEqual({ status: 'finished', requests: [{ op: 'lookup', task: first }] });
  const recovered = snapshot(db);
  expect(recovered.nodes[0]).toMatchObject({
    node: initial.nodes[0]!.node, paused: true, limit: 0, held: 1, available: 0,
  });
  expect(recovered.jobs).toEqual([
    { ...initial.jobs[0]!, state: 'finished' },
    initial.jobs[1]!,
  ]);
  expect(await poll(db, peer, { ...paused, held: 0 })).toEqual({
    status: 'idle', requests: [{ op: 'idle' }],
  });
  expect(await poll(db, peer, running, { reply: { pending: second.digest } })).toEqual({
    status: 'pending', requests: [{ op: 'run', task: second }],
  });
  expect(snapshot(db).nodes[0]).toMatchObject({ paused: false, held: 0, limit: 1, available: 1 });
});

test('invalid, unpinned and expired polls leave telemetry and grants untouched', async () => {
  using db = new Database(':memory:');
  initDispatch(db);
  const peer = certificate();
  const pin = identityPin(peer).split('/')[1]!;
  const valid = { provider: 'claude', limit: 1, held: 0, available: 1 };
  await poll(db, peer, { ...valid, limit: 0, available: 0 });
  enqueue(db, pin, task('1', 'code'));
  const before = snapshot(db, 100);

  for (const invalid of [
    { ...valid, provider: 'private-provider' },
    { ...valid, providerToken: 'private-token' },
    { ...valid, limit: 65, available: 65 },
    { ...valid, limit: -1, available: 0 },
    { ...valid, held: 0.5, available: 0.5 },
    { ...valid, held: -1, available: 2 },
    { ...valid, held: Number.MAX_SAFE_INTEGER + 1, available: 0 },
    { ...valid, available: 0 },
    { available: 1 },
  ]) {
    await expect(poll(db, peer, invalid)).rejects.toThrow('Invalid pull poll');
  }
  await expect(poll(db, peer, valid, { pins: new Set() })).rejects.toThrow('Unexpected pull node');
  await expect(poll(db, peer, valid, { expired: true })).rejects.toThrow('Pull deadline');
  expect(snapshot(db, 100)).toEqual(before);
});

test('read-only snapshots include dispatch-only and poll-only nodes and redact private fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-panel-'));
  try {
    const file = join(dir, 'controller.db');
    const firstPin = 'b'.repeat(64);
    const secondPin = 'c'.repeat(64);
    const peer = certificate();
    const queued = task('1', 'code');
    const granted = task('2', 'test');
    const finished = task('3', 'review');
    const refused = task('4', 'code');
    const failed = task('5', 'test');
    const unknown = task('6', 'review');
    const privateRole = 'private-role';
    {
      using db = new Database(file);
      expect(snapshot(db, 0)).toEqual({ now: 0, nodes: [], jobs: [], tasks: [] });
      initDispatch(db);
      for (const work of [granted, finished, refused, failed]) enqueue(db, firstPin, work);
      for (const work of [granted, finished, refused, failed]) {
        expect(nextDispatch(db, firstPin, true)).toEqual({ op: 'run', task: work });
        if (work === finished) recordResult(db, firstPin, { id: work.id, digest: work.digest, output });
        if (work === refused) recordRefusal(db, firstPin, work.id, work.digest);
        if (work === failed) recordFailure(db, firstPin, work.id, work.digest, 'exited');
      }
      enqueue(db, secondPin, queued);
      enqueue(db, secondPin, unknown);
      db.run("UPDATE node_dispatch SET task = json_set(task, '$.role', ?) WHERE id = ?", privateRole, unknown.id);
      describeTask(db, 'private-task-key', 'Review the changes', 'Check the proposed changes.', 'Review complete.', [finished.id]);

      expect(snapshot(db, 5).nodes).toHaveLength(2);
      await poll(db, peer, { provider: 'claude', limit: 2, held: 1, available: 1 });
    }

    using db = new Database(file, { readonly: true });
    const first = snapshot(db, 10);
    expect(first.now).toBe(10);
    const [queuedJob, grantedJob, finishedJob, refusedJob, failedJob, unknownJob] = first.jobs;
    expect(first.jobs.map(({ role, state }) => [role, state])).toEqual([
      ['code', 'queued'], ['test', 'granted'], ['review', 'finished'],
      ['code', 'refused'], ['test', 'failed'], ['unknown', 'queued'],
    ]);
    expect(new Set(first.jobs.map(job => job.id)).size).toBe(6);
    expect(first.nodes).toHaveLength(3);
    expect(first.nodes).toEqual(expect.arrayContaining([
      { node: queuedJob!.node, provider: 'claude', seen: null, paused: null, held: null, limit: null, available: null },
      { node: grantedJob!.node, provider: 'claude', seen: null, paused: null, held: null, limit: null, available: null },
      { node: expect.any(String), provider: 'claude', seen: expect.any(Number), paused: false, held: 1, limit: 2, available: 1 },
    ]));
    expect([finishedJob, refusedJob, failedJob].map(job => job!.node)).toEqual(Array(3).fill(grantedJob!.node));
    expect(unknownJob!.node).toBe(queuedJob!.node);
    expect(first.tasks).toEqual([
      {
        title: 'Review the changes', description: 'Check the proposed changes.',
        outcome: 'Review complete.', runs: [finishedJob!.id],
      },
      ...[queuedJob!, grantedJob!, refusedJob!, failedJob!, unknownJob!].map(job => ({
        title: `${job.role} run`, description: `Dispatch ${job.state} on base aaaaaaa.`,
        outcome: null, runs: [job.id],
      })),
    ]);
    expect(snapshot(db, 20)).toEqual({ ...first, now: 20 });

    const json = JSON.stringify(first);
    const [fingerprint, peerPin] = identityPin(peer).split('/');
    for (const value of [
      firstPin, secondPin, fingerprint!, peerPin!, base, instruction, source, output, privateRole, 'private-task-key',
      ...[queued, granted, finished, refused, failed, unknown].flatMap(work => [work.id, work.digest]),
    ]) {
      expect(json).not.toContain(value);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('descriptions can precede dispatches and updates add links without removing earlier runs', () => {
  using db = new Database(':memory:');
  db.run('PRAGMA foreign_keys = ON');
  const key = 'private task key';
  const pin = 'b'.repeat(64);
  const code = task('1', 'code');
  const review = task('2', 'review');
  const title = "Operator's summary";
  describeTask(db, key, title, 'Waiting for work.', null, []);
  expect(snapshot(db).tasks).toEqual([{ title, description: 'Waiting for work.', outcome: null, runs: [] }]);

  initDispatch(db);
  enqueue(db, pin, code);
  enqueue(db, pin, review);
  const { jobs: [codeJob, reviewJob] } = snapshot(db);
  describeTask(db, key, title, 'Implementation started.', null, [code.id]);
  describeTask(db, key, title, 'Review started.', 'Ready for review.', [review.id, review.id]);
  expect(snapshot(db).tasks).toEqual([{
    title, description: 'Review started.', outcome: 'Ready for review.', runs: [codeJob!.id, reviewJob!.id],
  }]);

  describeTask(db, key, 'Revised summary', 'Both runs are tracked.', null, []);
  expect(snapshot(db).tasks).toEqual([{
    title: 'Revised summary', description: 'Both runs are tracked.', outcome: null, runs: [codeJob!.id, reviewJob!.id],
  }]);
});

test('unknown or already linked runs roll back both descriptions and links', () => {
  using db = new Database(':memory:');
  const missing = task('4', 'code');
  expect(() => describeTask(db, 'missing', 'Missing run', '', null, [missing.id])).toThrow('Unknown dispatch ID');
  expect(snapshot(db).tasks).toEqual([]);

  initDispatch(db);
  const pin = 'b'.repeat(64);
  const first = task('1', 'code');
  const second = task('2', 'test');
  const third = task('3', 'review');
  for (const work of [first, second, third]) enqueue(db, pin, work);
  describeTask(db, 'first', 'First task', 'Original summary.', null, [first.id]);
  describeTask(db, 'second', 'Second task', 'Original summary.', null, [second.id]);
  const before = snapshot(db, 10);

  expect(() => describeTask(db, 'first', 'Changed', '', 'Changed', [third.id, missing.id])).toThrow('Unknown dispatch ID');
  expect(snapshot(db, 10)).toEqual(before);
  expect(() => describeTask(db, 'first', 'Changed', '', null, [third.id, second.id])).toThrow('already linked');
  expect(snapshot(db, 10)).toEqual(before);
  expect(() => describeTask(db, 'new', 'New task', '', null, [third.id, first.id])).toThrow('already linked');
  expect(snapshot(db, 10)).toEqual(before);

  describeTask(db, 'new', 'New task', 'Third run assigned.', null, [third.id]);
  expect(snapshot(db, 10).tasks.find(task => task.title === 'New task')?.runs).toEqual([before.jobs[2]!.id]);
});

test('fallbacks omit invalid bases and keep malformed dispatches separate', () => {
  using db = new Database(':memory:');
  initDispatch(db);
  const pin = 'b'.repeat(64);
  const first = task('1', 'code');
  const second = task('2', 'code');
  enqueue(db, pin, first);
  enqueue(db, pin, second);
  const privateBase = 'a'.repeat(7) + 'private base'.padEnd(33, 'a');
  db.run("UPDATE node_dispatch SET task = json_set(task, '$.base', ?) WHERE id = ?", privateBase, first.id);
  db.run('UPDATE node_dispatch SET task = ? WHERE id = ?', 'invalid JSON with private text', second.id);

  const { jobs, tasks } = snapshot(db);
  expect(tasks).toEqual([
    { title: 'code run', description: 'Dispatch queued.', outcome: null, runs: [jobs[0]!.id] },
    { title: 'unknown run', description: 'Dispatch queued.', outcome: null, runs: [jobs[1]!.id] },
  ]);
});
