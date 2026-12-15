import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, initDispatch, nextDispatch, recordFailure, recordRefusal, recordResult } from './node-dispatch';
import { makeTask } from '../shared/role-packet';

const node = 'a'.repeat(64);
const otherNode = 'b'.repeat(64);
const base = '1'.repeat(40);
const task = (n: number) => makeTask(n.toString(16).padStart(32, '0'), base, 'test', 'Propose tests', 'source');
const resultFor = (t: ReturnType<typeof task>) => ({ id: t.id, digest: t.digest, output: 'done' });

function open(path: string) {
  const db = new Database(path);
  initDispatch(db);
  return db;
}

test('both failure kinds survive reopening and end dispatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'node-failure-'));
  const path = join(dir, 'dispatch.sqlite');
  const failed = [
    { task: task(1), kind: 'not-started', otherKind: 'exited' },
    { task: task(2), kind: 'exited', otherKind: 'not-started' },
  ] as const;
  const queued = task(3);
  try {
    {
      using db = open(path);
      for (const { task: assignment, kind } of failed) {
        expect(enqueue(db, node, assignment)).toBe(true);
        expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: assignment });
        expect(nextDispatch(db, node, false)).toEqual({ op: 'lookup', task: assignment });
        expect(recordFailure(db, node, assignment.id, assignment.digest, kind)).toBeUndefined();
        expect(nextDispatch(db, node, false)).toBeNull();
      }
      enqueue(db, node, queued);
    }
    {
      using db = open(path);
      expect(nextDispatch(db, node, false)).toBeNull();
      for (const { task: assignment, kind, otherKind } of failed) {
        const { id, digest } = assignment;
        const changed = makeTask(id, base, 'test', 'Different instruction', 'source');
        expect(recordFailure(db, node, id, digest, kind)).toBeUndefined();
        expect(() => recordFailure(db, node, id, digest, otherKind)).toThrow(/conflicting dispatch failure/i);
        expect(() => recordFailure(db, node, id, changed.digest, kind)).toThrow(/binding mismatch/i);
        expect(() => recordFailure(db, otherNode, id, digest, kind)).toThrow(/no matching dispatched assignment/i);
        expect(() => recordRefusal(db, node, id, digest)).toThrow(/already has a failure/i);
        expect(() => recordResult(db, node, resultFor(assignment))).toThrow(/already has a failure/i);
        expect(() => db.run("UPDATE node_dispatch SET state = 'finished', result = '{}' WHERE id = ?", [id]))
          .toThrow(/already has a failure/i);
        expect(enqueue(db, node, assignment)).toBe(false);
        expect(recordFailure(db, node, id, digest, kind)).toBeUndefined();
      }
      expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: queued });
      expect(recordResult(db, node, resultFor(queued))).toBe(true);
      expect(nextDispatch(db, node, true)).toBeNull();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failure requires a matching dispatched assignment without a prior terminal outcome', () => {
  using db = open(':memory:');
  const refused = task(1);
  const completed = task(2);
  const { id, digest } = refused;
  const changed = makeTask(id, base, 'test', 'Different instruction', 'source');
  expect(() => recordFailure(db, node, id, digest, 'exited')).toThrow(/no matching dispatched assignment/i);
  enqueue(db, node, refused);
  expect(() => recordFailure(db, node, id, digest, 'not-started')).toThrow(/no matching dispatched assignment/i);
  expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: refused });

  expect(() => recordFailure(db, node.toUpperCase(), id, digest, 'exited')).toThrow(/node pin/i);
  expect(() => recordFailure(db, node, id.slice(1), digest, 'exited')).toThrow(/failure ID/i);
  expect(() => recordFailure(db, node, id, digest.toUpperCase(), 'exited')).toThrow(/failure digest/i);
  expect(() => recordFailure(db, node, id, digest, 'refused' as never)).toThrow(/failure kind/i);
  expect(() => recordFailure(db, node, id, changed.digest, 'exited')).toThrow(/binding mismatch/i);
  expect(() => recordFailure(db, otherNode, id, digest, 'exited')).toThrow(/no matching dispatched assignment/i);
  expect(nextDispatch(db, node, false)).toEqual({ op: 'lookup', task: refused });
  recordRefusal(db, node, id, digest);
  expect(() => recordFailure(db, node, id, digest, 'not-started')).toThrow(/was refused/i);
  recordRefusal(db, node, id, digest);

  enqueue(db, node, completed);
  expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: completed });
  expect(recordResult(db, node, resultFor(completed))).toBe(true);
  expect(() => recordFailure(db, node, completed.id, completed.digest, 'exited')).toThrow(/already has a result/i);
  expect(recordResult(db, node, resultFor(completed))).toBe(false);
  expect(nextDispatch(db, node, true)).toBeNull();
});
