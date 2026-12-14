import { expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, initDispatch, nextDispatch, recordFailure, recordRefusal, recordResult } from './node-dispatch';
import { readClocks } from './panel-clock';
import { makeTask } from '../shared/role-packet';

const pin = 'a'.repeat(64);
const epoch = 1_800_000_000_000;
const unknown = { queuedAt: null, grantedAt: null, endedAt: null };
const task = (n: number) => makeTask(n.toString(16).padStart(32, '0'), '1'.repeat(40), 'test', 'Propose tests', 'source');
type Task = ReturnType<typeof task>;
const result = (job: Task) => ({ id: job.id, digest: job.digest, output: 'done' });
const outcomes = [
  (db: Database, job: Task) => recordResult(db, pin, result(job)),
  (db: Database, job: Task) => recordRefusal(db, pin, job.id, job.digest),
  (db: Database, job: Task) => recordFailure(db, pin, job.id, job.digest, 'not-started'),
  (db: Database, job: Task) => recordFailure(db, pin, job.id, job.digest, 'exited'),
];

test('controller event times survive reopening, lookups, and duplicate outcomes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'panel-clock-'));
  const path = join(dir, 'dispatch.sqlite');
  const now = spyOn(Date, 'now');
  const jobs = outcomes.map((finish, index) => ({ job: task(index), finish }));
  const expected: ReturnType<typeof readClocks> = new Map();
  try {
    {
      using db = new Database(path);
      initDispatch(db);
      for (const [index, { job, finish }] of jobs.entries()) {
        const queuedAt = epoch + index * 100;
        const grantedAt = queuedAt + 10;
        const endedAt = queuedAt + 30;

        now.mockReturnValue(queuedAt);
        enqueue(db, pin, job);
        expect(readClocks(db).get(job.id)).toEqual({ ...unknown, queuedAt });
        now.mockReturnValue(queuedAt + 5);
        expect(enqueue(db, pin, job)).toBe(false);
        expect(nextDispatch(db, pin, false)).toBeNull();
        expect(() => finish(db, job)).toThrow(/no matching dispatched assignment/i);
        expect(readClocks(db).get(job.id)).toEqual({ ...unknown, queuedAt });

        now.mockReturnValue(grantedAt);
        expect(nextDispatch(db, pin, true)).toEqual({ op: 'run', task: job });
        now.mockReturnValue(grantedAt + 10);
        expect(nextDispatch(db, pin, false)).toEqual({ op: 'lookup', task: job });
        expect(readClocks(db).get(job.id)).toEqual({ ...unknown, queuedAt, grantedAt });

        now.mockReturnValue(endedAt);
        finish(db, job);
        expected.set(job.id, { queuedAt, grantedAt, endedAt });
      }
    }
    {
      using db = new Database(path);
      initDispatch(db);
      now.mockReturnValue(epoch + 1000);
      for (const { job, finish } of jobs) {
        expect(enqueue(db, pin, job)).toBe(false);
        finish(db, job);
      }
      expect(nextDispatch(db, pin, true)).toBeNull();
    }
    {
      using db = new Database(path, { readonly: true });
      expect(readClocks(db)).toEqual(expected);
    }
  } finally {
    now.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('old ledgers keep unknown event times and record new events as they happen', () => {
  using db = new Database(':memory:');
  expect(readClocks(db)).toEqual(new Map());
  initDispatch(db);
  const completed = outcomes.map((finish, index) => {
    const job = task(index);
    enqueue(db, pin, job);
    nextDispatch(db, pin, true);
    finish(db, job);
    return { job, finish };
  });
  const pending = task(4);
  const queued = task(5);
  enqueue(db, pin, pending);
  nextDispatch(db, pin, true);
  enqueue(db, pin, queued);
  db.run('DROP TABLE panel_clock'); // Reproduce the pre-clock schema and rows.
  const expected: ReturnType<typeof readClocks> = new Map([...completed.map(({ job }) => job.id), pending.id, queued.id]
    .map(id => [id, unknown]));
  expect(readClocks(db)).toEqual(expected);
  expect(db.query("SELECT name FROM sqlite_schema WHERE name = 'panel_clock'").get()).toBeNull();

  const now = spyOn(Date, 'now').mockReturnValue(epoch);
  try {
    initDispatch(db);
    for (const { job, finish } of completed) finish(db, job);
    expect(enqueue(db, pin, queued)).toBe(false);
    expect(nextDispatch(db, pin, false)).toEqual({ op: 'lookup', task: pending });
    expect(readClocks(db)).toEqual(expected);

    recordResult(db, pin, result(pending));
    expected.set(pending.id, { ...unknown, endedAt: epoch });
    now.mockReturnValue(epoch + 10);
    expect(nextDispatch(db, pin, true)).toEqual({ op: 'run', task: queued });
    expected.set(queued.id, { ...unknown, grantedAt: epoch + 10 });
    expect(readClocks(db)).toEqual(expected);
  } finally {
    now.mockRestore();
  }
});

test('a clock write failure rolls back the corresponding dispatch change', () => {
  using db = new Database(':memory:');
  initDispatch(db);
  function rejectStamp(change: () => unknown) {
    db.run(`CREATE TEMP TRIGGER reject_clock BEFORE INSERT ON panel_clock
      BEGIN SELECT RAISE(ABORT, 'clock unavailable'); END`);
    try {
      expect(change).toThrow('clock unavailable');
    } finally {
      db.run('DROP TRIGGER reject_clock');
    }
  }

  for (const [index, finish] of outcomes.entries()) {
    const job = task(index);
    rejectStamp(() => enqueue(db, pin, job));
    expect(readClocks(db).has(job.id)).toBe(false);
    expect(enqueue(db, pin, job)).toBe(true);

    rejectStamp(() => nextDispatch(db, pin, true));
    expect(nextDispatch(db, pin, false)).toBeNull();
    expect(nextDispatch(db, pin, true)).toEqual({ op: 'run', task: job });

    rejectStamp(() => finish(db, job));
    expect(nextDispatch(db, pin, false)).toEqual({ op: 'lookup', task: job });
    finish(db, job);
  }
});
