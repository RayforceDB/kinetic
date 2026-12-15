import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enqueue, initDispatch, nextDispatch, recordResult } from './node-dispatch';
import { makeTask } from '../shared/role-packet';

const node = 'a'.repeat(64);
const otherNode = 'b'.repeat(64);
const base = '1'.repeat(40);
const id = (n: number) => n.toString(16).padStart(32, '0');
const task = (n: number) => makeTask(id(n), base, 'test', 'Propose tests', 'source');

async function withLedger(run: (path: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'node-dispatch-'));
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

test('a lost run reply remains lookup-only across restarts, including while paused', () => withLedger(path => {
  const queued = task(1);
  const result = { id: queued.id, digest: queued.digest, output: "résumé\n" };

  {
    using db = open(path);
    expect(enqueue(db, node, queued)).toBe(true);
    expect(nextDispatch(db, node, false)).toBeNull();
  }
  {
    using db = open(path);
    db.transaction(() => {
      expect(() => nextDispatch(db, node, true)).toThrow(/independent transaction/);
    })();
    expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: queued });
  }
  {
    using db = open(path);
    expect(enqueue(db, node, queued)).toBe(false);
    expect(nextDispatch(db, node, false)).toEqual({ op: 'lookup', task: queued });
    expect(nextDispatch(db, node, true)).toEqual({ op: 'lookup', task: queued });
    expect(recordResult(db, node, result)).toBe(true);
  }
  {
    using db = open(path);
    expect(recordResult(db, node, result)).toBe(false);
    expect(() => recordResult(db, node, { ...result, output: result.output.trimEnd() }))
      .toThrow(/conflicting dispatch result/i);
    expect(enqueue(db, node, queued)).toBe(false);
    expect(nextDispatch(db, node, true)).toBeNull();
    expect(nextDispatch(db, node, false)).toBeNull();
  }
}));

test('assignments bind the node, ID and complete role packet', () => {
  using db = open(':memory:');
  const queued = task(1);
  const changed = makeTask(queued.id, base, 'test', 'Different instruction', 'source');
  const result = { id: queued.id, digest: queued.digest, output: "done" };

  for (const invalid of [node.toUpperCase(), node.slice(1), node + '\n', 'g'.repeat(64)]) {
    expect(() => enqueue(db, invalid, queued)).toThrow(/node pin/i);
    expect(() => nextDispatch(db, invalid, true)).toThrow(/node pin/i);
    expect(() => recordResult(db, invalid, result)).toThrow(/node pin/i);
  }
  expect(() => enqueue(db, node, { ...queued, digest: changed.digest })).toThrow(/digest mismatch/i);
  expect(enqueue(db, node, queued)).toBe(true);
  expect(() => enqueue(db, otherNode, queued)).toThrow(/conflicting dispatch assignment/i);
  expect(() => enqueue(db, node, changed)).toThrow(/conflicting dispatch assignment/i);
  expect(() => recordResult(db, node, result)).toThrow(/no matching dispatched assignment/i);

  expect(nextDispatch(db, otherNode, true)).toBeNull();
  expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: queued });
  expect(nextDispatch(db, otherNode, false)).toBeNull();
  expect(() => recordResult(db, otherNode, result)).toThrow(/no matching dispatched assignment/i);
  expect(() => recordResult(db, node, { ...result, id: id(2) })).toThrow(/no matching dispatched assignment/i);
  expect(() => recordResult(db, node, { ...result, digest: changed.digest })).toThrow(/binding mismatch/i);
  for (const output of ["", "  ", "résumé\0", "\uD800"])
    expect(() => recordResult(db, node, { ...result, output })).toThrow(/result output/i);
  expect(() => recordResult(db, node, { ...result, output: 'é'.repeat(32769) })).toThrow(/result output/i);
  expect(nextDispatch(db, node, false)).toEqual({ op: 'lookup', task: queued });
  expect(recordResult(db, node, result)).toBe(true);
  expect(() => enqueue(db, otherNode, queued)).toThrow(/conflicting dispatch assignment/i);
});

test('pending lookups rotate and cannot starve new work', () => {
  using db = open(':memory:');
  const first = task(1);
  const second = task(2);
  const later = task(3);
  enqueue(db, node, first);
  enqueue(db, node, second);
  expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: first });
  expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: second });

  enqueue(db, node, later);
  expect(nextDispatch(db, node, false)).toEqual({ op: 'lookup', task: first });
  expect(nextDispatch(db, node, false)).toEqual({ op: 'lookup', task: second });
  expect(nextDispatch(db, node, true)).toEqual({ op: 'run', task: later });

  for (const pending of [first, second, later, first]) {
    expect(nextDispatch(db, node, true)).toEqual({ op: 'lookup', task: pending });
  }
});

function controller(path: string) {
  const ready = Promise.withResolvers<boolean>();
  const polling = Promise.withResolvers<boolean>();
  const child = Bun.spawn([process.execPath, '--eval', `
    import { Database } from 'bun:sqlite';
    const [module, path, pin] = process.argv.slice(1);
    const { initDispatch, nextDispatch } = await import(module);
    using db = new Database(path);
    initDispatch(db);
    const start = new Promise(resolve => process.once('message', resolve));
    process.send('ready');
    await start;
    process.send('polling');
    console.log(JSON.stringify(nextDispatch(db, pin, true)));
    process.disconnect();
  `, join(import.meta.dir, 'node-dispatch.ts'), path, node], {
    stdout: 'pipe',
    stderr: 'inherit',
    ipc(message) {
      if (message === 'ready') ready.resolve(true);
      if (message === 'polling') polling.resolve(true);
    },
  });
  const exited = child.exited.then(() => false);
  return {
    child,
    ready: Promise.race([ready.promise, exited]),
    polling: Promise.race([polling.promise, exited]),
    output: child.stdout.text(),
  };
}

test('two controller processes contending for the same task get one run grant', () => withLedger(async path => {
  using db = open(path);
  const queued = task(1);
  enqueue(db, node, queued);
  const controllers = [controller(path), controller(path)];
  try {
    expect(await Promise.all(controllers.map(entry => entry.ready))).toEqual([true, true]);
    db.run('BEGIN IMMEDIATE');
    try {
      for (const { child } of controllers) child.send('poll');
      expect(await Promise.all(controllers.map(entry => entry.polling))).toEqual([true, true]);
    } finally {
      db.run('ROLLBACK');
    }

    expect(await Promise.all(controllers.map(({ child }) => child.exited))).toEqual([0, 0]);
    const offers = await Promise.all(controllers.map(async entry => JSON.parse(await entry.output)));
    expect(offers.sort((a, b) => a.op.localeCompare(b.op))).toEqual([
      { op: 'lookup', task: queued },
      { op: 'run', task: queued },
    ]);
    expect(nextDispatch(db, node, true)).toEqual({ op: 'lookup', task: queued });
  } finally {
    for (const { child } of controllers) if (child.exitCode === null) child.kill();
    await Promise.all(controllers.map(({ child }) => child.exited));
  }
}));
