import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, initDispatch, nextDispatch, recordFailure, recordRefusal, recordResult } from './node-dispatch';
import { describeTask, recordPoll, snapshot } from './panel-data';
import { makeTask } from '../shared/role-packet';

const base = 'a'.repeat(40);
const instruction = 'private task instruction';
const source = 'private task source';
const output = 'private provider output';
const task = (digit: string, role: Parameters<typeof makeTask>[2]) =>
  makeTask(digit.repeat(32), base, role, instruction, source);

const pin = (digit: string) => digit.repeat(64);

test('slot reports show liveness and pause; slot-less reports clear old counts', () => {
  using db = new Database(':memory:');
  initDispatch(db);
  const node = pin('d');
  enqueue(db, node, task('1', 'code'));

  recordPoll(db, node, { held: 0, limit: 0, available: 0 }, 1000);
  const paused = snapshot(db, 1500).nodes[0]!;
  expect(paused).toMatchObject({ provider: 'claude', seen: 1000, paused: true, held: 0, limit: 0, available: 0 });

  recordPoll(db, node, null, 2000);
  expect(snapshot(db, 2500).nodes).toEqual([{
    node: paused.node, seen: 2000, provider: 'claude', paused: null, held: null, limit: null, available: null,
  }]);

  // An older report never overwrites a newer one.
  recordPoll(db, node, { held: 1, limit: 1, available: 0 }, 1500);
  expect(snapshot(db, 2500).nodes[0]).toMatchObject({ seen: 2000, held: null });
  expect(snapshot(db, 2500).jobs[0]).toMatchObject({ state: 'queued', node: paused.node });
});

test('a paused node can recover a held grant while queued work waits for capacity', () => {
  using db = new Database(':memory:');
  initDispatch(db);
  const node = pin('d');
  const first = task('1', 'code');
  const second = task('2', 'test');
  enqueue(db, node, first);
  enqueue(db, node, second);

  recordPoll(db, node, { held: 0, limit: 1, available: 1 });
  expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: first });
  const initial = snapshot(db);
  expect(initial.nodes[0]).toMatchObject({ paused: false, limit: 1, held: 0, available: 1 });
  expect(initial.jobs.map(job => job.state)).toEqual(['granted', 'queued']);

  recordPoll(db, node, { held: 1, limit: 0, available: 0 });
  expect(nextDispatch(db, node, false)).toEqual({ op: 'lookup', task: first });
  expect(recordResult(db, node, { id: first.id, digest: first.digest, output })).toBe(true);
  const recovered = snapshot(db);
  expect(recovered.nodes[0]).toMatchObject({ node: initial.nodes[0]!.node, paused: true, held: 1, limit: 0 });
  expect(recovered.jobs).toEqual([{ ...initial.jobs[0]!, state: 'finished' }, initial.jobs[1]!]);

  recordPoll(db, node, { held: 0, limit: 0, available: 0 });
  expect(nextDispatch(db, node, false)).toBeNull();
  recordPoll(db, node, { held: 0, limit: 1, available: 1 });
  expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: second });
  expect(snapshot(db).nodes[0]).toMatchObject({ paused: false, held: 0, limit: 1, available: 1 });
});

test('read-only snapshots include dispatch-only and poll-only nodes and redact private fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-panel-'));
  try {
    const file = join(dir, 'controller.db');
    const firstPin = 'b'.repeat(64);
    const secondPin = 'c'.repeat(64);
    const polledPin = 'd'.repeat(64);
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
      db.run("UPDATE node_dispatch SET task = json_set(task, '$.role', ?) WHERE id = ?", [privateRole, unknown.id]);
      describeTask(db, 'private-task-key', 'Review the changes', 'Check the proposed changes.', 'Review complete.', [finished.id]);

      expect(snapshot(db, 5).nodes).toHaveLength(2);
      recordPoll(db, polledPin, { held: 1, limit: 2, available: 1 });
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
    for (const value of [
      firstPin, secondPin, polledPin, base, instruction, source, output, privateRole, 'private-task-key',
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
  db.run("UPDATE node_dispatch SET task = json_set(task, '$.base', ?) WHERE id = ?", [privateBase, first.id]);
  db.run('UPDATE node_dispatch SET task = ? WHERE id = ?', ['invalid JSON with private text', second.id]);

  const { jobs, tasks } = snapshot(db);
  expect(tasks).toEqual([
    { title: 'code run', description: 'Dispatch queued.', outcome: null, runs: [jobs[0]!.id] },
    { title: 'unknown run', description: 'Dispatch queued.', outcome: null, runs: [jobs[1]!.id] },
  ]);
});
