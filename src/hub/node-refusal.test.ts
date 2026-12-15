import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, initDispatch, nextDispatch, recordRefusal, recordResult } from './node-dispatch';
import { makeTask } from '../shared/role-packet';

const node = 'a'.repeat(64);
const otherNode = 'b'.repeat(64);
const base = '1'.repeat(40);
const id = (n: number) => n.toString(16).padStart(32, '0');
const task = (n: number) => makeTask(id(n), base, 'test', 'Propose tests', 'source');
const resultFor = (t: ReturnType<typeof task>) => ({ id: t.id, digest: t.digest, output: 'done' });

async function withLedger(run: (path: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'node-refusal-'));
  try {
    await run(join(dir, 'dispatch.sqlite'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function open(path: string) {
  const db = new Database(path);
  initDispatch(db);
  return db;
}

test('a confirmed refusal is terminal and survives reopening', () => withLedger(path => {
  const refused = task(1);
  const other = task(2);
  {
    using db = open(path);
    enqueue(db, node, refused);
    enqueue(db, node, other);
    expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: refused });
    recordRefusal(db, node, refused.id, refused.digest);
    // Replay in the same session is a no-op.
    recordRefusal(db, node, refused.id, refused.digest);
  }
  {
    using db = open(path);
    recordRefusal(db, node, refused.id, refused.digest);
    // No requeue: the exact assignment replays as already known.
    expect(enqueue(db, node, refused)).toBe(false);
    expect(nextDispatch(db, node, false)).toBeNull();
    expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: other });
    // Only the unrefused assignment is ever offered for lookup.
    for (let i = 0; i < 3; i++) {
      expect(nextDispatch(db, node, true)).toEqual({ op: 'lookup', task: other });
    }
    expect(() => recordResult(db, node, resultFor(refused))).toThrow(/was refused/);
    expect(recordResult(db, node, resultFor(other))).toBe(true);
    expect(nextDispatch(db, node, true)).toBeNull();
  }
  {
    using db = open(path);
    expect(() => recordResult(db, node, resultFor(refused))).toThrow(/was refused/);
    expect(nextDispatch(db, node, true)).toBeNull();
    recordRefusal(db, node, refused.id, refused.digest);
    const row = db.query('SELECT state, result FROM node_dispatch WHERE id = ?').get(refused.id);
    expect(row).toEqual({ state: 'pending', result: null });
  }
}));

test('refusals arriving out of order are rejected without changing the ledger', () => withLedger(path => {
  const first = task(1);
  const second = task(2);
  {
    using db = open(path);
    // Unknown and not yet dispatched assignments cannot be refused.
    expect(() => recordRefusal(db, node, first.id, first.digest)).toThrow(/no matching dispatched assignment/i);
    enqueue(db, node, first);
    enqueue(db, node, second);
    expect(() => recordRefusal(db, node, first.id, first.digest)).toThrow(/no matching dispatched assignment/i);
    expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: first });
    expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: second });
    expect(recordResult(db, node, resultFor(first))).toBe(true);
  }
  {
    using db = open(path);
    // A refusal after a recorded result does not overturn it.
    expect(() => recordRefusal(db, node, first.id, first.digest)).toThrow(/already has a result/);
    expect(recordResult(db, node, resultFor(first))).toBe(false);
    expect(db.query('SELECT count(*) AS n FROM node_refusal').get()).toEqual({ n: 0 });
    // A refusal after a lookup offer (lost reply) is still accepted.
    expect(nextDispatch(db, node, false)).toEqual({ op: 'lookup', task: second });
    recordRefusal(db, node, second.id, second.digest);
  }
  {
    using db = open(path);
    // A late result for the refused task is rejected, then the refusal replays.
    expect(() => recordResult(db, node, resultFor(second))).toThrow(/was refused/);
    recordRefusal(db, node, second.id, second.digest);
    expect(nextDispatch(db, node, true)).toBeNull();
  }
}));

test('refusals bind the exact node, ID and digest', () => {
  using db = open(':memory:');
  const pending = task(1);
  const changed = makeTask(pending.id, base, 'test', 'Different instruction', 'source');
  enqueue(db, node, pending);
  nextDispatch(db, node, true);

  for (const invalid of [node.toUpperCase(), node.slice(1), node + '\n', 'g'.repeat(64)]) {
    expect(() => recordRefusal(db, invalid, pending.id, pending.digest)).toThrow(/node pin/i);
  }
  for (const invalid of ['A'.repeat(32), pending.id.slice(1), 'g'.repeat(32), 1 as never]) {
    expect(() => recordRefusal(db, node, invalid, pending.digest)).toThrow(/refusal ID/);
  }
  for (const invalid of [pending.digest.toUpperCase(), pending.digest.slice(1), null as never]) {
    expect(() => recordRefusal(db, node, pending.id, invalid)).toThrow(/refusal digest/);
  }
  expect(() => recordRefusal(db, otherNode, pending.id, pending.digest)).toThrow(/no matching dispatched assignment/i);
  expect(() => recordRefusal(db, node, id(2), pending.digest)).toThrow(/no matching dispatched assignment/i);
  expect(() => recordRefusal(db, node, pending.id, changed.digest)).toThrow(/binding mismatch/);
  expect(db.query('SELECT count(*) AS n FROM node_refusal').get()).toEqual({ n: 0 });

  recordRefusal(db, node, pending.id, pending.digest);
  // Conflicting replays after the refusal are still rejected.
  expect(() => recordRefusal(db, otherNode, pending.id, pending.digest)).toThrow(/no matching dispatched assignment/i);
  expect(() => recordRefusal(db, node, pending.id, changed.digest)).toThrow(/binding mismatch/);
  expect(() => enqueue(db, node, changed)).toThrow(/conflicting dispatch assignment/i);
  expect(() => enqueue(db, otherNode, pending)).toThrow(/conflicting dispatch assignment/i);
  expect(() => recordResult(db, otherNode, resultFor(pending))).toThrow(/no matching dispatched assignment/i);

  db.transaction(() => {
    expect(() => recordRefusal(db, node, pending.id, pending.digest)).toThrow(/independent transaction/);
  })();
});

test('the ledger refuses to finish a refused assignment even through direct writes', () => {
  using db = open(':memory:');
  const pending = task(1);
  enqueue(db, node, pending);
  nextDispatch(db, node, true);
  recordRefusal(db, node, pending.id, pending.digest);
  expect(() => db.run("UPDATE node_dispatch SET state = 'finished', result = '{}' WHERE id = ?", [pending.id]))
    .toThrow(/was refused/);
});

test('a ledger created before refusals opens unchanged and gains refusal support', () => withLedger(path => {
  const finished = task(1);
  const pending = task(2);
  const queued = task(3);
  {
    // Schema and rows as written by the previous ledger version.
    using db = new Database(path);
    db.run(`CREATE TABLE node_dispatch (
      position INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      node_pin TEXT NOT NULL,
      task TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'pending', 'finished')),
      result TEXT,
      CHECK ((state = 'finished') = (result IS NOT NULL))
    ) STRICT`);
    db.run(`CREATE INDEX node_dispatch_unfinished
      ON node_dispatch(node_pin, position) WHERE state <> 'finished'`);
    const insert = db.query('INSERT INTO node_dispatch (position, id, node_pin, task, state, result) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run(1, finished.id, node, JSON.stringify(finished), 'finished', JSON.stringify(resultFor(finished)));
    insert.run(2, pending.id, node, JSON.stringify(pending), 'pending', null);
    insert.run(3, queued.id, node, JSON.stringify(queued), 'queued', null);
  }
  {
    using db = open(path);
    const columns = db.query<{ name: string }, []>('PRAGMA table_info(node_dispatch)').all().map(c => c.name);
    expect(columns).toEqual(['position', 'id', 'node_pin', 'task', 'state', 'result']);
    expect(recordResult(db, node, resultFor(finished))).toBe(false);
    expect(() => recordRefusal(db, node, finished.id, finished.digest)).toThrow(/already has a result/);
    expect(() => recordRefusal(db, node, queued.id, queued.digest)).toThrow(/no matching dispatched assignment/i);
    recordRefusal(db, node, pending.id, pending.digest);
  }
  {
    using db = open(path);
    expect(nextDispatch(db, node, false)).toBeNull();
    expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: queued });
    expect(nextDispatch(db, node, true)).toEqual({ op: 'lookup', task: queued });
    expect(() => recordResult(db, node, resultFor(pending))).toThrow(/was refused/);
    recordRefusal(db, node, pending.id, pending.digest);
  }
}));
