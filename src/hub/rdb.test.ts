import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Rdb, range, ci, oneOf, noneOf, like, isNull, notNull, gt, lt, ne, raw, ConstraintError, likePattern, type Where } from './rdb';
import { TABLES } from './tables';

const task = (o: Record<string, unknown> = {}) => ({ repo: 'Ray/A', kind: 'issue', number: 1, ref: 'main', role: 'fix', title: 't', state: 'open', created_at: 1, ...o });

describe('rdb in memory', () => {
  test('insert gives ids and defaults, reads nulls back as null', () => {
    const db = new Rdb();
    const a = db.insert('task', task());
    const b = db.insert('task', task({ number: 2 }));
    expect([a.id, b.id]).toEqual([1, 2]);
    const r = db.get('task', { id: 1 })!;
    expect(r.priority).toBe(0);
    expect(r.patch).toBe('');
    expect(r.body).toBeNull();
    expect(r.parent).toBeNull();
    db.close();
  });

  test('NOT NULL and unique rules are kept', () => {
    const db = new Rdb();
    expect(() => db.insert('task', { repo: 'x' })).toThrow(ConstraintError);
    db.insert('task', task());
    expect(() => db.insert('task', task({ repo: 'ray/a' }))).toThrow(/UNIQUE/);
    db.insert('task', task({ repo: 'ray/a', state: 'done' }));
    db.insert('task', task({ repo: 'ray/a', parent: 1 }));
    expect(db.insert('task', task(), { or: 'ignore' }).changes).toBe(0);
    expect(db.count('task')).toBe(3);
    db.close();
  });

  test('find: ci, in, like, null, order, limit', () => {
    const db = new Rdb();
    for (let i = 1; i <= 5; i++) db.insert('task', task({ number: i, repo: i % 2 ? 'Ray/A' : 'ray/b', state: i < 3 ? 'done' : 'open', pull_url: i === 4 ? 'https://g/pull/4' : null }));
    expect(db.find('task', { repo: ci('ray/a') }).map((r) => r.number)).toEqual([1, 3, 5]);
    expect(db.count('task', { state: oneOf(['open', 'waiting']) })).toBe(3);
    expect(db.find('task', { pull_url: like('%/pull/%') }).map((r) => r.number)).toEqual([4]);
    expect(db.count('task', { pull_url: isNull })).toBe(4);
    expect(db.count('task', { pull_url: notNull })).toBe(1);
    db.update('task', { number: 5 }, { ended_at: 50 });
    expect(db.count('task', { ended_at: lt(100) })).toBe(1);
    expect(db.count('task', { ended_at: ne(50) })).toBe(0);
    expect(db.count('task', { ended_at: noneOf([1]) })).toBe(1);
    expect(db.count('task', { ...raw('(> number @n)', { n: 3 }), state: 'open' })).toBe(2);
    expect(db.find('task', { number: gt(2) }, { order: [['number', 'desc']], limit: 2 }).map((r) => r.number)).toEqual([5, 4]);
    expect(db.find('task', {}, { limit: 50 }).length).toBe(5);
    expect(db.find('task', { state: ne('open') }, { cols: ['id', 'state'] })).toEqual([{ id: 1, state: 'done' }, { id: 2, state: 'done' }]);
    expect(db.find('task', {}, { cols: ['id'], order: [['number', 'desc']], limit: 2 })).toEqual([{ id: 5 }, { id: 4 }]);
    db.insert('pr_hold', { repo: 'a/b', number: 1, by: 'lead', by_kind: 'lead', why: 'w', at: 1 });
    expect(db.find('pr_hold', {}, { cols: ['by', 'why'] })).toEqual([{ by: 'lead', why: 'w' }]);
    db.close();
  });

  test('update, upsert, delete count their rows', () => {
    const db = new Rdb();
    db.insert('task', task());
    db.insert('task', task({ number: 2 }));
    expect(db.update('task', { state: 'open' }, { state: 'done', ended_at: 5 })).toBe(2);
    expect(db.update('task', { id: 1 }, (r) => ({ priority: r.priority + 3 }))).toBe(1);
    expect(db.get('task', { id: 1 })!.priority).toBe(3);
    db.upsert('role', { name: 'fix', project: '', prompt: 'p1', version: 1, updated_at: 1 });
    db.upsert('role', { name: 'fix', project: '', prompt: 'p2', version: 2, updated_at: 2 });
    expect(db.find('role', {})).toMatchObject([{ name: 'fix', prompt: 'p2', version: 2 }]);
    db.upsert('room_read', { account: 1, room: 'r', seq: 1, at: 1 });
    db.upsert('room_read', { account: 1, room: 'r', seq: 5, at: 2 }, ['seq']);
    expect(db.get('room_read', { account: 1, room: 'r' })).toEqual({ account: 1, room: 'r', seq: 5, at: 1 });
    expect(db.delete('task', { id: 2 })).toBe(1);
    expect(db.count('task')).toBe(1);
    db.close();
  });

  test('a transaction that throws leaves nothing', () => {
    const db = new Rdb();
    db.insert('task', task());
    expect(() => db.tx(() => {
      db.insert('task', task({ number: 9 }));
      db.update('task', { id: 1 }, { title: 'changed' });
      db.delete('task', { id: 1 });
      throw new Error('no');
    })).toThrow('no');
    expect(db.find('task', {}).map((r) => [r.id, r.title])).toEqual([[1, 't']]);
    expect(db.insert('task', task({ number: 3 })).id).toBe(2);
    db.close();
  });

  test('raw Rayfall with tables and parameters', () => {
    const db = new Rdb();
    db.insert('task', task());
    db.insert('task', task({ number: 2, state: 'done' }));
    const rows = db.all('(select {from: $task where: (== state @s) n: number})', { s: 'done' });
    expect(rows).toEqual([{ n: 2 }]);
    expect(db.num('(count $task)')).toBe(2);
    db.close();
  });

  test('the values of conditions take no more engine globals as queries go by', () => {
    const db = new Rdb();
    db.insert('task', task());
    const globals = () => db.num('(count (env 0))')!;
    db.find('task', { number: 0, title: 'warm' });
    const before = globals();
    for (let i = 1; i <= 2000; i++) db.find('task', { number: i, title: `t${i}` });
    expect(globals() - before).toBeLessThanOrEqual(5);
    db.close();
  });

  test('a raw condition keeps its own parameters beside column conditions, whichever comes first', () => {
    const db = new Rdb();
    for (let i = 1; i <= 4; i++) db.insert('task', task({ number: i, priority: i * 10, title: i === 4 ? 'other' : 't' }));
    const both = (r: Where, cols: Where): Where[] => [{ ...r, ...cols }, { ...cols, ...r }];
    const numbers = (where: Where) => { const rows = db.find('task', where, { order: 'number' }).map((r) => r.number); expect(db.count('task', where)).toBe(rows.length); return rows; };
    // Values of one type: one taking the place of another gives other rows, not an error.
    for (const w of both(raw('(and (>= number @w0) (<= number @w1))', { w0: 2, w1: 3 }), { priority: lt(30), created_at: 1 })) expect(numbers(w)).toEqual([2]);
    for (const w of both(raw('(or (== title @w1) (== title @w0))', { w1: 'other', w0: 'none' }), { state: 'open', ref: 'main' })) expect(numbers(w)).toEqual([4]);
    // A list is bound through a second name, NAME_v: a parameter of that name is the caller's too.
    for (const w of both(raw('(>= number @w0_v)', { w0_v: 2 }), { priority: oneOf([10, 20, 40]) })) expect(numbers(w)).toEqual([2, 4]);
    for (const w of both(raw('(in number @w0)', { w0: [1, 2, 4] }), { priority: oneOf([20, 30, 40]) })) expect(numbers(w)).toEqual([2, 4]);
    db.close();
  });

  test('a raw parameter that was not given fails, and takes no value from a column condition', () => {
    const db = new Rdb();
    db.insert('task', task());
    for (const where of [{ ...raw('(== number @w0)'), id: 1 }, { id: 1, ...raw('(== number @w0)') }, { id: 1, ...raw('(== number @w1)', { w0: 1 }) }]) {
      expect(() => db.find('task', where)).toThrow(/parameter @w[01] was not given/);
      expect(() => db.count('task', where)).toThrow(/parameter @w[01] was not given/);
    }
    db.close();
  });

  test('a condition takes values of another type from one query to the next', () => {
    const db = new Rdb();
    for (let i = 1; i <= 3; i++) db.insert('task', task({ number: i, title: `t${i}` }));
    const ids = (where: Where) => db.find('task', where, { order: 'id' }).map((r) => r.id);
    for (let i = 0; i < 3; i++) {
      expect(ids({ number: 2 })).toEqual([2]);
      expect(ids({ title: 't3' })).toEqual([3]);
      expect(ids({ number: oneOf([1, 3]) })).toEqual([1, 3]);
      expect(ids({ title: oneOf(['t1', 't2']) })).toEqual([1, 2]);
      expect(ids({ number: lt(2.5) })).toEqual([1, 2]);
      expect(ids({ title: like('t_'), number: gt(2) })).toEqual([3]);
      expect(db.count('task', { number: 3 })).toBe(1);
    }
    db.close();
  });

  test('select is not for callers: the parameters of two of its results have the same names', () => {
    const db = new Rdb();
    // @ts-expect-error private: the typecheck fails here if select can be called from outside.
    expect(db.select('task', { id: 1 }).params).toEqual({ w0: 1 });
    db.close();
  });

  test('two databases in one process keep apart', () => {
    const a = new Rdb(), b = new Rdb();
    a.insert('task', task());
    expect(b.count('task')).toBe(0);
    a.close(); b.close();
  });

  test('like patterns', () => {
    expect(likePattern('%/pull/_%')).toBe('*/pull/?*');
    expect(likePattern('a*b')).toBe('a\\*b');
  });
});

describe('rdb on disk', () => {
  test('every checkpointEvery transactions a checkpoint by itself, counting those a reopen applies from the AOF', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdb-'));
    const gen = () => readFileSync(join(dir, 'CURRENT'), 'utf8').trim();
    try {
      // The node never called maybeCheckpoint: its AOF grew for good. Now each transaction counts.
      let db = new Rdb({ dir, checkpointEvery: 5 });
      for (let i = 1; i <= 4; i++) db.insert('task', task({ number: i }));
      db.close();
      expect(existsSync(join(dir, 'CURRENT')) ? gen() : '0').toBe('0');
      // Reopened, the four in the AOF count: the next one makes five.
      db = new Rdb({ dir, checkpointEvery: 5 });
      db.insert('task', task({ number: 5 }));
      expect(gen()).toBe('1');
      for (let i = 6; i <= 10; i++) db.insert('task', task({ number: i }));
      expect(gen()).toBe('2');
      db.close();
      db = new Rdb({ dir, checkpointEvery: 5 });
      expect(db.count('task')).toBe(10);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a reopened database has what was committed, through the AOF and through a checkpoint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdb-'));
    try {
      let db = new Rdb({ dir });
      db.insert('task', task());
      db.insert('task', task({ number: 2 }));
      db.update('task', { id: 2 }, { state: 'done' });
      db.delete('task', { id: 1 });
      try { db.tx(() => { db.insert('task', task({ number: 7 })); throw new Error('x'); }); } catch { /* rolled back */ }
      db.close();

      db = new Rdb({ dir });
      expect(db.find('task', {}).map((r) => [r.id, r.state])).toEqual([[2, 'done']]);
      expect(db.insert('task', task({ number: 3 })).id).toBe(3);
      db.checkpoint();
      db.update('task', { id: 3 }, { title: 'after checkpoint' });
      db.close();
      expect(readFileSync(join(dir, 'CURRENT'), 'utf8').trim()).toBe('1');
      expect(existsSync(join(dir, 'gen-0'))).toBe(false);

      db = new Rdb({ dir });
      expect(db.find('task', {}).map((r) => [r.id, r.title, r.body])).toEqual([[2, 't', null], [3, 'after checkpoint', null]]);
      expect(db.insert('task', task({ number: 4 })).id).toBe(4);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('one process holds a database; a backup is a database; load replaces a table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdb-'));
    try {
      const db = new Rdb({ dir });
      expect(() => new Rdb({ dir })).toThrow(/in use|locked/);
      db.load('task', [task({ id: 5 }), task({ id: 9, number: 2 })]);
      expect(db.insert('task', task({ number: 3 })).id).toBe(10);
      const target = join(dir, '..', `${dir.split('/').pop()}-copy`);
      try {
        const { generation } = db.backup(target);
        expect(generation).toBe(1);
        expect(() => db.backup(target)).toThrow('already exists');
        db.close();
        const copy = new Rdb({ dir: target });
        expect(copy.find('task', {}).map((r) => r.id)).toEqual([5, 9, 10]);
        copy.close();
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a backup made before readiness records opens with the tables before them, its tasks and attempts intact', () => {
    // The layout of 1.19.0: no readiness table, and no column for it on attempts.
    const { readiness: _, ...rest } = TABLES;
    const before = { ...rest, attempt: { ...TABLES.attempt!, cols: TABLES.attempt!.cols.filter((c) => c.name !== 'readiness') } };
    const dir = mkdtempSync(join(tmpdir(), 'rdb-')), backup = `${dir}-backup`;
    const attempt = { task: 5, n: 1, node: 'n', login: 'alice', assigned_at: 1, outcome: 'lost', entries: 3 };
    try {
      let db = new Rdb({ dir, tables: before });
      db.insert('task', task({ id: 5, role: 'fix', patch: 'diff' }));
      db.insert('attempt', attempt);
      db.backup(backup);
      db.close();
      // Upgraded: the older rows read as having no record, and records are written.
      db = new Rdb({ dir });
      expect(db.get('attempt', { task: 5 })).toMatchObject({ ...attempt, readiness: null });
      db.insert('readiness', { task: 5, n: 1, repo: 'o/r', number: 1, outcome: 'It works.', verification: 'Tests.', basis: '{}', digest: 'd', by: '{}', at: 2 });
      db.insert('attempt', { ...attempt, n: 2, readiness: 1 });
      db.close();
      db = new Rdb({ dir });
      expect(db.get('readiness', { task: 5 })).toMatchObject({ n: 1, constraints: '', question: null, title: null, body: null });
      db.close();
      // The backup, restored, under the tables it was made with.
      db = new Rdb({ dir: backup, tables: before });
      expect(db.find('task', {})).toEqual([expect.objectContaining({ id: 5, role: 'fix', patch: 'diff' })]);
      expect(db.find('attempt', {})).toEqual([expect.objectContaining(attempt)]);
      expect(db.insert('task', task({ number: 2 })).id).toBe(6);
      db.close();
    } finally {
      for (const d of [dir, backup]) rmSync(d, { recursive: true, force: true });
    }
  });

  test('the history is kept by day: partitions on disk, changes and new days through the AOF', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdb-'));
    const day = 86_400_000, t0 = Date.UTC(2026, 11, 15, 12);
    const ev = (ts: number, type: string, data = '{}') => ({ ts, type, subject: 's', data, public: 0 });
    try {
      let db = new Rdb({ dir });
      db.insert('event', ev(t0, 'a'));
      db.insert('event', ev(t0 + day, 'b'));
      db.insert('event', ev(t0 + 2 * day, 'c'));
      db.checkpoint();
      expect(readdirSync(join(dir, 'events')).filter((n) => !n.startsWith('.')).sort()).toEqual(['2026.12.15', '2026.12.16', '2026.12.17']);
      expect(db.find('event', {}, { order: 'seq' }).map((e) => [e.seq, e.type])).toEqual([[1, 'a'], [2, 'b'], [3, 'c']]);
      expect(Object.keys(db.get('event', { seq: 1 })!)).toEqual(['seq', 'ts', 'type', 'subject', 'data', 'public']);
      db.update('event', { seq: 1 }, { data: '{"compacted":3}' });
      db.insert('event', ev(t0 + 2 * day + 1, 'd'));
      db.insert('event', ev(t0 + 3 * day, 'e'));
      db.delete('event', { seq: 2 });
      db.close();

      db = new Rdb({ dir });
      const rows = () => db.find('event', {}, { order: 'seq' }).map((e) => [e.seq, e.type, e.data]);
      expect(rows()).toEqual([[1, 'a', '{"compacted":3}'], [3, 'c', '{}'], [4, 'd', '{}'], [5, 'e', '{}']]);
      expect(db.count('event', { type: oneOf(['c', 'd']) })).toBe(2);
      db.checkpoint();
      db.close();

      db = new Rdb({ dir });
      expect(rows()).toEqual([[1, 'a', '{"compacted":3}'], [3, 'c', '{}'], [4, 'd', '{}'], [5, 'e', '{}']]);
      expect(db.insert('event', ev(t0 + 3 * day + 5, 'f')).id).toBe(6);
      const target = join(dir, '..', `${dir.split('/').pop()}-copy`);
      try {
        db.backup(target);
        db.close();
        const copy = new Rdb({ dir: target });
        expect(copy.find('event', {}, { order: 'seq', cols: ['seq'] }).map((e) => e.seq)).toEqual([1, 3, 4, 5, 6]);
        copy.close();
      } finally {
        rmSync(target, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a strict table never gives an id twice, across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdb-'));
    const tables = { box: { name: 'box', key: ['id'], autoinc: 'id', strict: true, cols: [{ name: 'id', type: 'int' as const, notNull: true }, { name: 'v', type: 'text' as const, notNull: true }] } };
    try {
      let db = new Rdb({ dir, tables });
      expect([db.insert('box', { v: 'a' }).id, db.insert('box', { v: 'b' }).id]).toEqual([1, 2]);
      db.delete('box', { id: 2 });
      expect(db.insert('box', { v: 'c' }).id).toBe(3);
      db.delete('box', { id: 3 });
      db.close();
      db = new Rdb({ dir, tables });
      expect(db.insert('box', { v: 'd' }).id).toBe(4);
      db.checkpoint();
      db.delete('box', { id: 4 });
      db.close();
      db = new Rdb({ dir, tables });
      expect(db.insert('box', { v: 'e' }).id).toBe(5);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rdb test mode (KINETIC_RDB_TEST_DIR)', () => {
  const root = join(import.meta.dir, '..', '..');
  test('a relative directory is refused, and nothing is made in the working directory', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'rdb-cwd-'));
    try {
      const src = `import { Rdb } from ${JSON.stringify(join(import.meta.dir, 'rdb.ts'))}; new Rdb();`;
      const r = Bun.spawnSync([process.execPath, '--eval', src], { cwd, env: { ...process.env, KINETIC_RDB_TEST_DIR: '1' }, stdout: 'pipe', stderr: 'pipe' });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.toString()).toContain('KINETIC_RDB_TEST_DIR must be an absolute directory');
      // bun test refuses it before a test runs (a path from the checkout to the same directory).
      const t = Bun.spawnSync([process.execPath, 'test', join(import.meta.dir, 'fixtures', 'rdb-scratch.ts')], { cwd: root, env: { ...process.env, KINETIC_RDB_TEST_DIR: relative(root, cwd) }, stdout: 'pipe', stderr: 'pipe' });
      expect(t.exitCode).not.toBe(0);
      expect(t.stderr.toString()).toContain('KINETIC_RDB_TEST_DIR must be an absolute directory');
      expect(readdirSync(cwd)).toEqual([]);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test('bun test removes the databases of its run, open ones and those of a child it stopped, and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdb-test-dir-'));
    try {
      writeFileSync(join(dir, 'sentinel'), 'x');
      mkdirSync(join(dir, 'rdb-other'));
      writeFileSync(join(dir, 'rdb-other', 'CURRENT'), 'x');
      const r = Bun.spawnSync([process.execPath, 'test', join(import.meta.dir, 'fixtures', 'rdb-scratch.ts')], { cwd: root, env: { ...process.env, KINETIC_RDB_TEST_DIR: dir }, stdout: 'pipe', stderr: 'pipe' });
      expect(r.stderr.toString()).toContain('1 pass');
      expect(r.exitCode).toBe(0);
      expect(readdirSync(dir).sort()).toEqual(['rdb-other', 'sentinel']);
      expect(readdirSync(join(dir, 'rdb-other'))).toEqual(['CURRENT']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('rdb: what was read is kept until its tables change', () => {
  test('memo: read once, again after an insert, an update, a delete and an undone transaction', () => {
    const db = new Rdb();
    let reads = 0;
    const open = () => db.memo('open', ['task'], () => { reads++; return db.count('task', { state: 'open' }); });
    expect([open(), open(), reads]).toEqual([0, 0, 1]);
    const { id } = db.insert('task', task());
    expect([open(), open(), reads]).toEqual([1, 1, 2]);
    db.insert('pr_hold', { repo: 'x', number: 1, by: 'x', by_kind: 'lead', why: 'w', at: 1 });
    expect([open(), reads]).toEqual([1, 2]);
    expect(() => db.tx(() => { db.update('task', { id }, { state: 'done' }); expect(open()).toBe(0); throw new Error('undone'); })).toThrow('undone');
    expect(open()).toBe(1);
    db.update('task', { id }, { state: 'done' });
    expect(open()).toBe(0);
    db.delete('task', { id });
    expect(db.memo('all', ['task'], () => db.count('task'))).toBe(0);
    db.close();
  });

  test('the history by day: a cheap condition first, the same rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdb-stages-'));
    try {
      const db = new Rdb({ dir });
      for (let i = 1; i <= 40; i++) db.insert('event', { ts: i * 40_000_000, type: i % 4 ? 'a' : 'b', subject: i % 8 ? 'Ray/A#1' : 'ray/a#1', data: `{"n":${i}}`, public: 0 });
      db.checkpoint();
      db.insert('event', { ts: 41 * 40_000_000, type: 'b', subject: 'RAY/A#1', data: '{"n":41}', public: 0 });
      expect(db.find('event', { type: 'b', data: like('%"n":8}%') }).map((r) => r.seq)).toEqual([8]);
      expect(db.find('event', { type: 'b', subject: ci('ray/a#1'), seq: gt(30) }, { order: 'seq', cols: ['seq'] })).toEqual([{ seq: 32 }, { seq: 36 }, { seq: 40 }, { seq: 41 }]);
      expect(db.count('event', { type: 'b', data: like('%"n":4%') })).toBe(3);
      let reads = 0;
      const last = () => db.memo('last', ['event'], () => { reads++; return db.num("(max (at $event 'seq))"); });
      expect([last(), last(), reads]).toEqual([41, 41, 1]);
      db.insert('event', { ts: 42 * 40_000_000, type: 'b', subject: 's', data: '{}', public: 0 });
      expect(last()).toBe(42);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test('store.since brings only the events it gives into memory, on disk by day too: the same answers as reading everything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-since-'));
  const db = new Rdb({ dir });
  try {
    const { store } = await import('./store');
    const s = store(db);
    expect(s.since(0)).toEqual([]);
    const day = 86_400_000, from = Date.now() - 4 * day;
    db.tx(() => { for (let i = 1; i <= 400; i++) db.insert('event', { ts: from + i * day / 100, type: i % 7 ? 'task.progress' : 'room.message', subject: `s${i % 3}`, data: `{"i":${i}}`, public: 0 }); });
    const check = () => {
      const all = db.find<{ seq: number; type: string; subject: string }>('event', {}, { order: 'seq' });
      for (const [seq, limit] of [[0, 10], [0, 1000], [150, 1], [150, 90], [395, 10], [400, 5], [900, 5], [0, 0]] as const) {
        const after = all.filter((e) => e.seq > seq);
        expect(s.since(seq, limit).map((e) => e.seq)).toEqual(after.slice(0, limit).map((e) => e.seq));
        expect(s.since(seq, limit, { types: ['room.message'], subject: 's1' }).map((e) => e.seq)).toEqual(after.filter((e) => e.type === 'room.message' && e.subject === 's1').slice(0, limit).map((e) => e.seq));
      }
      expect(s.since(150, 1)[0]!.data).toEqual({ i: 151 });
    };
    check();
    await db.checkpoint();
    check();
    expect(db.find('event', { seq: range(10, 12) }, { order: 'seq' }).map((e) => e.seq)).toEqual([11, 12]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
