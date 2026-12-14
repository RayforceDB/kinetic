import {expect, test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {rootCertificates} from 'node:tls';
import {pool} from './node-limit';
import {inspect, snapshot} from './snapshot';

const id = 'bound:' + 'ab'.repeat(16);
const nextId = 'bound:' + 'cd'.repeat(16);
const [cert, otherCert] = rootCertificates;
const paths = ['foo.ts'];
const modulePath = join(import.meta.dir, 'bound.ts');
const legacyPath = join(import.meta.dir, 'coding.ts');

type Result = {
  created: boolean;
  attempt: string;
  proposal: ReturnType<typeof inspect> | null;
};

function withRepo(check: (repo: ReturnType<typeof fixture>) => void) {
  const cwd = mkdtempSync(join(tmpdir(), 'bound-'));
  try {
    check(fixture(cwd));
  } finally {
    rmSync(cwd, {recursive: true, force: true});
  }
}

function fixture(cwd: string) {
  function run(...cmd: string[]) {
    const proc = Bun.spawnSync(cmd, {cwd, env: {PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'}, timeout: 8000});
    if (proc.exitCode !== 0) throw Error(proc.stderr.toString() || String(proc.signalCode));
    return proc.stdout.toString().trim();
  }
  const git = (...args: string[]) =>
    run('git', '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args);
  function commit(path: string, value: string) {
    return commitFiles({[path]: value});
  }
  function commitFiles(files: Record<string, string>) {
    for (const [path, value] of Object.entries(files)) {
      writeFileSync(join(cwd, path), value);
    }
    git('add', '--', ...Object.keys(files));
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }

  git('init', '-q', '--object-format=sha1');
  const base = commit('foo.ts', 'before\n');

  function call(operation: 'reserve' | 'submit' | 'status', args: unknown[]): Result {
    const script = `import * as bound from ${JSON.stringify(modulePath)};
      console.log(JSON.stringify(await bound[${JSON.stringify(operation)}](...${JSON.stringify(args)})));`;
    return JSON.parse(run(process.execPath, '-e', script));
  }

  function reservationError(job: string, author = 'author'): {admissionFull: boolean; message: string} {
    const args = [job, author, base, paths, cert];
    const script = `import * as bound from ${JSON.stringify(modulePath)};
      const error = await (async () => {
        try {
          await bound.reserve(...${JSON.stringify(args)});
        } catch (error) {
          return error;
        }
        throw Error('Expected reservation to fail');
      })();
      console.log(JSON.stringify({
        admissionFull: typeof bound.AdmissionFull === 'function' && error instanceof bound.AdmissionFull,
        message: error.message,
      }));`;
    return JSON.parse(run(process.execPath, '-e', script));
  }

  return {
    cwd, base, commit, commitFiles, reservationError,
    legacy: (...args: string[]) => run(process.execPath, legacyPath, ...args),
    reset: () => git('reset', '--hard', base),
    reserve: (job = id, author = 'author', pem = cert, scope = paths) => call('reserve', [job, author, base, scope, pem]),
    submit: (attempt: string, head: string, pem = cert, job = id) => call('submit', [job, attempt, head, pem]),
    status: (job = id) => call('status', [job]),
    open: () => new Database(join(cwd, '.kinetic/jobs.db'), {readwrite: true}),
  };
}

test('bound submissions require the reserved certificate, attempt, and Git scope', () => withRepo(repo => {
  const reserved = repo.reserve();
  expect(reserved).toEqual({created: true, attempt: expect.any(String), proposal: null});
  expect(reserved.attempt).not.toBe('');
  const pending = {...reserved, created: false};
  expect(repo.reserve()).toEqual(pending);
  expect(() => repo.reserve(id, 'another-author')).toThrow();
  expect(() => repo.reserve(id, 'author', otherCert)).toThrow();

  const outside = repo.commit('other.ts', 'outside\n');
  repo.reset();
  const head = repo.commit('foo.ts', 'after\n');
  const descendant = repo.commit('foo.ts', 'another commit\n');
  expect(() => repo.submit(reserved.attempt, outside)).toThrow('Outside assignment');
  expect(() => repo.submit(reserved.attempt, descendant)).toThrow('Wrong parent');
  expect(() => repo.submit(reserved.attempt, head, otherCert)).toThrow();
  const wrongAttempt = reserved.attempt.slice(0, -1) + (reserved.attempt.endsWith('0') ? '1' : '0');
  expect(() => repo.submit(wrongAttempt, head)).toThrow();
  expect(repo.status()).toEqual(pending);

  const {binding} = snapshot(repo.cwd, repo.base, paths);
  const completed = {
    created: true,
    attempt: reserved.attempt,
    proposal: inspect(repo.cwd, repo.base, paths, binding, head),
  };
  expect(repo.submit(reserved.attempt, head)).toEqual(completed);
  const replay = {...completed, created: false};
  expect(repo.reserve()).toEqual(replay);
  expect(repo.submit(reserved.attempt, head)).toEqual(replay);
  expect(() => repo.submit(reserved.attempt, head, otherCert)).toThrow();
  repo.reset();
  const alternate = repo.commit('foo.ts', 'different valid proposal\n');
  expect(() => repo.submit(reserved.attempt, alternate)).toThrow();
  expect(() => repo.reserve(id, 'another-author')).toThrow();

  const db = repo.open();
  try {
    // A competing writer prevents status from taking an immediate write transaction.
    db.run('BEGIN IMMEDIATE');
    expect(repo.status()).toEqual(replay);
  } finally {
    db.close();
  }
}), 15000);

test('two-file bound submissions replay the full proposal and release capacity', () => withRepo(repo => {
  const scope = ['foo.ts', 'other.ts'];
  const reserve = () => repo.reserve(id, 'author', cert, scope);
  const reserved = reserve();
  expect(reserved).toEqual({created: true, attempt: expect.any(String), proposal: null});

  const db = repo.open();
  try {
    const local = pool(db);
    local.set(1);
    expect(local.status()).toEqual({slots: 1, used: 1});

    const head = repo.commitFiles({'foo.ts': 'after\n', 'other.ts': 'second edit\n'});
    const submit = () => repo.submit(reserved.attempt, head);
    const completed = submit();
    expect(completed).toMatchObject({created: true, attempt: reserved.attempt, proposal: {head}});
    expect(completed.proposal?.files.map(file => file.path)).toEqual(scope);
    expect(local.status()).toEqual({slots: 1, used: 0});

    const replay = {...completed, created: false};
    expect(submit()).toEqual(replay);
    expect(reserve()).toEqual(replay);
    expect(local.status()).toEqual({slots: 1, used: 0});
    expect(repo.reserve(nextId).created).toBe(true);
  } finally {
    db.close();
  }
}), 15000);

test('bound reservation retries reject changed paths before and after submission', () => withRepo(repo => {
  const reserved = repo.reserve();
  const retry = () => repo.reserve(id, 'author', cert, [...paths, 'other.ts']);
  const db = repo.open();
  try {
    const local = pool(db);
    local.set(1);
    expect(() => retry()).toThrow('Conflicting retry');
    expect(repo.status()).toEqual({...reserved, created: false});
    expect(local.status()).toEqual({slots: 1, used: 1});

    const head = repo.commit('foo.ts', 'after\n');
    const completed = repo.submit(reserved.attempt, head);
    expect(completed).toMatchObject({created: true, attempt: reserved.attempt, proposal: {head}});
    expect(() => retry()).toThrow('Conflicting retry');
    expect(repo.status()).toEqual({...completed, created: false});
    expect(local.status()).toEqual({slots: 1, used: 0});
  } finally {
    db.close();
  }
}), 15000);

test('legacy coding rejects bound job IDs', () => withRepo(repo => {
  expect(() => repo.legacy('assign', id, 'author', repo.base, ...paths)).toThrow('Invalid coding request');
  expect(() => repo.legacy('status', id)).toThrow('Invalid coding request');
}));

test('bound reservations report AdmissionFull when capacity is exhausted or paused', () => withRepo(repo => {
  const prior = repo.reserve();
  const db = repo.open();
  try {
    const local = pool(db);
    const active = () => db.query('SELECT attempt FROM active').all();
    const unavailable = {admissionFull: true, message: 'Capacity unavailable'};
    local.set(1);
    expect(repo.reservationError(id, 'another-author')).toEqual({
      admissionFull: false, message: 'Conflicting retry',
    });
    expect(repo.reservationError(nextId)).toEqual(unavailable);
    expect(active()).toEqual([{attempt: prior.attempt}]);
    expect(db.query('SELECT id FROM bound WHERE id=?').get(nextId)).toBeNull();

    local.set(0);
    expect(local.releaseStopped(prior.attempt)).toBe(true);
    expect(repo.reservationError(nextId)).toEqual(unavailable);
    expect(active()).toEqual([]);
    expect(db.query('SELECT id FROM bound WHERE id=?').get(nextId)).toBeNull();

    local.set(1);
    const reserved = repo.reserve(nextId);
    expect(reserved).toEqual({created: true, attempt: expect.any(String), proposal: null});
    expect(repo.reserve(nextId)).toEqual({...reserved, created: false});
    expect(active()).toEqual([{attempt: reserved.attempt}]);
  } finally {
    db.close();
  }
}), 15000);

test('bound reservations share capacity and stopped attempts cannot submit', () => withRepo(repo => {
  const reserved = repo.reserve();
  const db = repo.open();
  try {
    const local = pool(db);
    local.set(1);
    expect(local.status()).toEqual({slots: 1, used: 1});
    expect(() => repo.reserve(nextId)).toThrow();
    expect(db.query('SELECT id FROM bound WHERE id=?').get(nextId)).toBeNull();

    const row = () => db.query('SELECT body,pin FROM bound WHERE id=?').get(id);
    const before = row();
    expect(before).not.toBeNull();
    expect(local.releaseStopped(reserved.attempt)).toBe(true);
    const head = repo.commit('foo.ts', 'after\n');
    expect(() => repo.submit(reserved.attempt, head)).toThrow();
    expect(() => repo.status()).toThrow();
    expect(() => repo.reserve()).toThrow();
    expect(row()).toEqual(before);
    expect(local.status()).toEqual({slots: 1, used: 0});
    expect(repo.reserve(nextId).created).toBe(true);
    expect(local.status()).toEqual({slots: 1, used: 1});
  } finally {
    db.close();
  }
}), 15000);

test('bound submission rolls back the proposal when retiring the active claim fails', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  const db = repo.open();
  try {
    const row = () => db.query('SELECT body,pin FROM bound WHERE id=?').get(id);
    const before = row();
    expect(before).not.toBeNull();
    db.run(`CREATE TRIGGER reject_finish BEFORE DELETE ON active
      BEGIN SELECT RAISE(ABORT, 'test finish abort'); END`);
    expect(() => repo.submit(reserved.attempt, head)).toThrow('test finish abort');
    expect(row()).toEqual(before);
    expect(db.query('SELECT attempt FROM active').all()).toEqual([{attempt: reserved.attempt}]);
    expect(repo.status()).toEqual({...reserved, created: false});

    db.run('DROP TRIGGER reject_finish');
    expect(repo.submit(reserved.attempt, head)).toMatchObject({created: true, proposal: {head}});
    expect(db.query('SELECT attempt FROM active').all()).toEqual([]);
  } finally {
    db.close();
  }
}), 15000);

test('bound operations fail closed when the stored pin is corrupted', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  const db = repo.open();
  try {
    expect(db.run("UPDATE bound SET pin='corrupt' WHERE id=?", id).changes).toBe(1);
    const row = () => db.query('SELECT body,pin FROM bound WHERE id=?').get(id);
    const damaged = row();
    expect(() => repo.status()).toThrow();
    expect(() => repo.reserve()).toThrow();
    expect(() => repo.submit(reserved.attempt, head)).toThrow();
    expect(row()).toEqual(damaged);
    expect(db.query('SELECT attempt FROM active').all()).toEqual([{attempt: reserved.attempt}]);
  } finally {
    db.close();
  }
}), 15000);

test('bound reservation rejects an ignored active insert without recording the job', () => withRepo(repo => {
  const prior = repo.reserve(nextId);
  const db = repo.open();
  try {
    expect(pool(db).releaseStopped(prior.attempt)).toBe(true);
    db.run(`CREATE TRIGGER ignore_claim BEFORE INSERT ON active
      BEGIN SELECT RAISE(IGNORE); END`);
    expect(() => repo.reserve()).toThrow();
    expect(db.query('SELECT id FROM bound WHERE id=?').get(id)).toBeNull();
    expect(db.query('SELECT attempt FROM active').all()).toEqual([]);

    db.run('DROP TRIGGER ignore_claim');
    const reserved = repo.reserve();
    expect(reserved).toEqual({created: true, attempt: expect.any(String), proposal: null});
    expect(db.query('SELECT attempt FROM active').all()).toEqual([{attempt: reserved.attempt}]);
  } finally {
    db.close();
  }
}), 15000);

test('bound submission rejects a missing active claim without recording the proposal', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  const db = repo.open();
  try {
    const row = () => db.query('SELECT body,pin FROM bound WHERE id=?').get(id);
    const before = row();
    expect(before).not.toBeNull();
    expect(db.run('DELETE FROM active WHERE attempt=?', reserved.attempt).changes).toBe(1);

    expect(() => repo.submit(reserved.attempt, head)).toThrow();
    expect(row()).toEqual(before);
    expect(db.query('SELECT attempt FROM active').all()).toEqual([]);

    db.run('INSERT INTO active(attempt) VALUES(?)', reserved.attempt);
    expect(repo.submit(reserved.attempt, head)).toMatchObject({created: true, proposal: {head}});
    expect(db.query('SELECT attempt FROM active').all()).toEqual([]);
  } finally {
    db.close();
  }
}), 15000);

test('bound submission keeps the active claim when the proposal update is ignored', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  const db = repo.open();
  try {
    const row = () => db.query('SELECT body,pin FROM bound WHERE id=?').get(id);
    const before = row();
    expect(before).not.toBeNull();
    db.run(`CREATE TRIGGER ignore_proposal BEFORE UPDATE ON bound
      BEGIN SELECT RAISE(IGNORE); END`);
    expect(() => repo.submit(reserved.attempt, head)).toThrow();
    expect(row()).toEqual(before);
    expect(db.query('SELECT attempt FROM active').all()).toEqual([{attempt: reserved.attempt}]);
    expect(repo.status()).toEqual({...reserved, created: false});

    db.run('DROP TRIGGER ignore_proposal');
    expect(repo.submit(reserved.attempt, head)).toMatchObject({created: true, proposal: {head}});
    expect(db.query('SELECT attempt FROM active').all()).toEqual([]);
  } finally {
    db.close();
  }
}), 15000);

test('bound submission rolls back the proposal when active claim deletion is ignored', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  const db = repo.open();
  try {
    const row = () => db.query('SELECT body,pin FROM bound WHERE id=?').get(id);
    const before = row();
    expect(before).not.toBeNull();
    db.run(`CREATE TRIGGER ignore_finish BEFORE DELETE ON active
      BEGIN SELECT RAISE(IGNORE); END`);
    expect(() => repo.submit(reserved.attempt, head)).toThrow();
    expect(row()).toEqual(before);
    expect(db.query('SELECT attempt FROM active').all()).toEqual([{attempt: reserved.attempt}]);
    expect(repo.status()).toEqual({...reserved, created: false});

    db.run('DROP TRIGGER ignore_finish');
    expect(repo.submit(reserved.attempt, head)).toMatchObject({created: true, proposal: {head}});
    expect(db.query('SELECT attempt FROM active').all()).toEqual([]);
  } finally {
    db.close();
  }
}), 15000);

test('bound status and submission reject a body and pin copied to another job ID', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  const db = repo.open();
  try {
    const row = (job: string) => db.query('SELECT body,pin FROM bound WHERE id=?').get(job);
    const original = row(id);
    expect(db.run('INSERT INTO bound(id,body,pin) SELECT ?,body,pin FROM bound WHERE id=?',
      nextId, id).changes).toBe(1);
    expect(row(nextId)).toEqual(original);

    expect(() => repo.status(nextId)).toThrow();
    expect(() => repo.submit(reserved.attempt, head, cert, nextId)).toThrow();
    expect(row(nextId)).toEqual(original);
    expect(row(id)).toEqual(original);
    expect(db.query('SELECT attempt FROM active').all()).toEqual([{attempt: reserved.attempt}]);
    expect(repo.status()).toEqual({...reserved, created: false});
  } finally {
    db.close();
  }
}), 15000);

test('bound operations reject missing policy after completion without recreating it', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  const completed = repo.submit(reserved.attempt, head);
  expect(completed).toMatchObject({created: true, proposal: {head}});
  const db = repo.open();
  try {
    const row = (job: string) => db.query('SELECT body,pin FROM bound WHERE id=?').get(job);
    const before = row(id);
    const policy = () => db.query('SELECT id FROM policy WHERE id=1').get();
    expect(db.run('DELETE FROM policy WHERE id=1').changes).toBe(1);

    expect(() => repo.status()).toThrow();
    expect(policy()).toBeNull();
    expect(() => repo.reserve()).toThrow();
    expect(policy()).toBeNull();
    expect(() => repo.submit(reserved.attempt, head)).toThrow();
    expect(policy()).toBeNull();
    expect(() => repo.reserve(nextId)).toThrow();
    expect(policy()).toBeNull();
    expect(row(id)).toEqual(before);
    expect(row(nextId)).toBeNull();
    expect(db.query('SELECT attempt FROM active').all()).toEqual([]);
  } finally {
    db.close();
  }
}), 15000);

test('bound reservation rejects a dropped bound table without recreating it', () => withRepo(repo => {
  const reserved = repo.reserve();
  expect(reserved.created).toBe(true);
  const db = repo.open();
  try {
    db.run('DROP TABLE bound');
    expect(() => repo.reserve(nextId)).toThrow();
    expect(db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name='bound'").get()).toBeNull();
    expect(db.query('SELECT attempt FROM active').all()).toEqual([{attempt: reserved.attempt}]);
  } finally {
    db.close();
  }
}), 15000);

test('bound reservation rejects a completed job after both bound tables are dropped', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  expect(repo.submit(reserved.attempt, head)).toMatchObject({created: true, proposal: {head}});
  const db = repo.open();
  try {
    db.run('DROP TABLE bound');
    db.run('DROP TABLE bound_init');

    expect(() => repo.reserve()).toThrow();
    expect(db.query("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('bound', 'bound_init')").all()).toEqual([]);
    expect(db.query('SELECT attempt FROM active').all()).toEqual([]);
  } finally {
    db.close();
  }
}), 15000);

test('bound reservation rejects an unknown nonzero application ID before first use', () => withRepo(repo => {
  mkdirSync(join(repo.cwd, '.kinetic'));
  const db = new Database(join(repo.cwd, '.kinetic/jobs.db'), {create: true});
  try {
    const local = pool(db);
    local.set(2);
    db.run('PRAGMA main.application_id=42');

    expect(() => repo.reserve()).toThrow('Unknown database header');
    expect(db.query('PRAGMA main.application_id').get()).toEqual({application_id: 42});
    expect(local.status()).toEqual({slots: 2, used: 0});
    expect(db.query("SELECT name FROM sqlite_schema WHERE name IN ('bound', 'bound_init')").all()).toEqual([]);
  } finally {
    db.close();
  }
}), 15000);

test('bound operations reject a zero application ID after initialization', () => withRepo(repo => {
  const reserved = repo.reserve();
  const head = repo.commit('foo.ts', 'after\n');
  const db = repo.open();
  try {
    const local = pool(db);
    local.set(2);
    const jobs = () => db.query('SELECT id,body,pin FROM bound ORDER BY id').all();
    const before = jobs();
    db.run('PRAGMA main.application_id=0');

    for (const operation of [
      () => repo.status(),
      () => repo.reserve(),
      () => repo.submit(reserved.attempt, head),
      () => repo.reserve(nextId),
    ]) {
      expect(operation).toThrow('Missing bound evidence');
      expect(db.query('PRAGMA main.application_id').get()).toEqual({application_id: 0});
      expect(local.status()).toEqual({slots: 2, used: 1});
      expect(db.query('SELECT attempt FROM active').all()).toEqual([{attempt: reserved.attempt}]);
      expect(jobs()).toEqual(before);
    }
  } finally {
    db.close();
  }
}), 15000);

for (const table of ['active', 'stopped'] as const) {
  test(`bound operations reject ${table} without a primary key and preserve database state`, () => withRepo(repo => {
    const prior = repo.reserve('bound:' + 'ef'.repeat(16));
    const db = repo.open();
    try {
      expect(pool(db).releaseStopped(prior.attempt)).toBe(true);
      const reserved = repo.reserve();
      const head = repo.commit('foo.ts', 'after\n');
      const state = () => ({
        schema: db.query('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all(),
        policy: db.query('SELECT * FROM policy ORDER BY id').all(),
        bound: db.query('SELECT * FROM bound ORDER BY id').all(),
        active: db.query('SELECT * FROM active ORDER BY attempt').all(),
        stopped: db.query('SELECT * FROM stopped ORDER BY attempt').all(),
      });
      const original = state();
      expect(original.active).toEqual([{attempt: reserved.attempt}]);
      expect(original.stopped).toEqual([{attempt: prior.attempt}]);

      db.transaction(() => {
        db.run(`ALTER TABLE ${table} RENAME TO original_${table}`);
        db.run(`CREATE TABLE ${table}(attempt TEXT)`);
        db.run(`INSERT INTO ${table}(attempt) SELECT attempt FROM original_${table}`);
        db.run(`DROP TABLE original_${table}`);
      })();

      const malformed = state();
      expect(malformed[table]).toEqual(original[table]);
      expect(db.query(`PRAGMA table_info(${table})`).all()).toMatchObject([{name: 'attempt', pk: 0}]);
      for (const operation of [
        () => repo.status(),
        () => repo.reserve(),
        () => repo.submit(reserved.attempt, head),
        () => repo.reserve(nextId),
      ]) {
        expect(operation).toThrow();
        expect(state()).toEqual(malformed);
      }
    } finally {
      db.close();
    }
  }), 15000);
}
