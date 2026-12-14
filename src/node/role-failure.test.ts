import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { availability, init, setLimit } from './node-policy';
import { admitRole, claimRole, configure, failRole, finishRole, isRefused, recoverRole, roleFailure } from '../shared/role-slots';

const failed = 'a'.repeat(32);
const exited = 'b'.repeat(32);
const held = 'c'.repeat(32);
const next = 'd'.repeat(32);
const unknown = 'e'.repeat(32);
const digest = '1'.repeat(64);
const otherDigest = '2'.repeat(64);

function withDatabaseFile(run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'role-failure-'));
  try {
    run(join(dir, 'roles.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function expectTerminal(db: Database, id: string, kind: 'not-started' | 'exited') {
  expect(roleFailure(db, id, digest, 'claude')).toBe(kind);
  expect(recoverRole(db, id, digest)).toEqual({ provider: 'claude', output: null });
  expect(() => claimRole(db, id, digest, 'claude')).toThrow('Role failed');
  expect(() => admitRole(db, id, digest, 'claude', true)).toThrow('Role failed');
  expect(() => admitRole(db, id, digest, 'claude', false)).toThrow('Role failed');
  expect(() => finishRole(db, id, digest, 'claude', 'late')).toThrow('Role failed');
  expect(isRefused(db, id, digest, 'claude')).toBe(false);
  expect(recoverRole(db, id, digest)).toEqual({ provider: 'claude', output: null });
}

test('failures free capacity, fence every claim path and survive reopen', () => {
  withDatabaseFile(path => {
    const db = new Database(path);
    try {
      init(db);
      setLimit(db, 3);
      expect(claimRole(db, failed, digest, 'claude')).toBe(true);
      expect(admitRole(db, exited, digest, 'claude', true)).toBe('started');
      expect(claimRole(db, held, digest, 'claude')).toBe(true);
      expect(availability(db)).toEqual({ provider: 'claude', limit: 3, held: 3, available: 0 });
      expect(() => claimRole(db, next, digest, 'claude')).toThrow('No capacity');

      expect(roleFailure(db, failed, digest, 'claude')).toBeNull();
      failRole(db, failed, digest, 'claude', 'not-started');
      failRole(db, exited, digest, 'claude', 'exited');
      expect(availability(db)).toEqual({ provider: 'claude', limit: 3, held: 1, available: 2 });
      expectTerminal(db, failed, 'not-started');
      expectTerminal(db, exited, 'exited');
      // The unrelated pending role is still held and can still finish.
      expect(roleFailure(db, held, digest, 'claude')).toBeNull();
      expect(claimRole(db, held, digest, 'claude')).toBe(false);
    } finally {
      db.close();
    }

    const reopened = new Database(path);
    try {
      expect(availability(reopened)).toEqual({ provider: 'claude', limit: 3, held: 1, available: 2 });
      expectTerminal(reopened, failed, 'not-started');
      expectTerminal(reopened, exited, 'exited');
      // Replay of the same kind is accepted; a different kind is rejected and changes nothing.
      failRole(reopened, failed, digest, 'claude', 'not-started');
      failRole(reopened, exited, digest, 'claude', 'exited');
      expect(() => failRole(reopened, failed, digest, 'claude', 'exited')).toThrow('Conflicting failure');
      expect(() => failRole(reopened, exited, digest, 'claude', 'not-started')).toThrow('Conflicting failure');
      expect(() => failRole(reopened, failed, otherDigest, 'claude', 'not-started')).toThrow('receipt');
      expect(() => failRole(reopened, failed, digest, 'codex', 'not-started')).toThrow('Provider');
      expect(() => roleFailure(reopened, failed, otherDigest, 'claude')).toThrow('receipt');
      expect(() => roleFailure(reopened, failed, digest, 'codex')).toThrow('Provider');
      expect(() => claimRole(reopened, failed, otherDigest, 'claude')).toThrow('receipt');
      expect(() => claimRole(reopened, failed, digest, 'codex')).toThrow('Provider');
      expectTerminal(reopened, failed, 'not-started');
      expectTerminal(reopened, exited, 'exited');

      // Freed slots admit new work up to the limit, through both claim paths.
      expect(claimRole(reopened, next, digest, 'claude')).toBe(true);
      expect(admitRole(reopened, unknown, digest, 'claude', true)).toBe('started');
      expect(availability(reopened)).toEqual({ provider: 'claude', limit: 3, held: 3, available: 0 });
      expect(admitRole(reopened, '3'.repeat(32), digest, 'claude', true)).toBe('refused');
      expect(finishRole(reopened, held, digest, 'claude', 'done')).toBe(true);
      expect(availability(reopened)).toEqual({ provider: 'claude', limit: 3, held: 2, available: 1 });
      expect(reopened.query('SELECT COUNT(*) AS n FROM role_run').get()).toEqual({ n: 5 });
    } finally {
      reopened.close();
    }

    const readonly = new Database(path, { readonly: true });
    try {
      expect(availability(readonly)).toEqual({ provider: 'claude', limit: 3, held: 2, available: 1 });
      expect(roleFailure(readonly, failed, digest, 'claude')).toBe('not-started');
    } finally {
      readonly.close();
    }
  });
});

test('only an exact pending role can fail; unknown and finished roles stay as they were', () => {
  const db = new Database(':memory:');
  try {
    configure(db, 'claude', 1);
    configure(db, 'codex', 1);
    expect(() => failRole(db, unknown, digest, 'claude', 'exited')).toThrow('Not assigned');
    expect(recoverRole(db, unknown, digest)).toBeNull();
    expect(roleFailure(db, unknown, digest, 'claude')).toBeNull();

    expect(claimRole(db, held, digest, 'claude')).toBe(true);
    expect(() => failRole(db, held, otherDigest, 'claude', 'exited')).toThrow('receipt');
    expect(() => failRole(db, held, digest, 'codex', 'exited')).toThrow('Provider');
    expect(() => Reflect.apply(failRole, undefined, [db, held, digest, 'claude', 'timeout'])).toThrow('Invalid failure');
    expect(() => failRole(db, 'X'.repeat(32), digest, 'claude', 'exited')).toThrow('Invalid pin');
    // A rejected failure leaves the held role pending and holding its slot.
    expect(roleFailure(db, held, digest, 'claude')).toBeNull();
    expect(() => claimRole(db, next, digest, 'claude')).toThrow('No capacity');

    expect(finishRole(db, held, digest, 'claude', 'done')).toBe(true);
    expect(() => failRole(db, held, digest, 'claude', 'exited')).toThrow('Role finished');
    expect(roleFailure(db, held, digest, 'claude')).toBeNull();
    expect(recoverRole(db, held, digest)).toEqual({ provider: 'claude', output: 'done' });

    // Failure of a role for another provider frees only that provider's slot.
    expect(claimRole(db, failed, digest, 'codex')).toBe(true);
    expect(claimRole(db, next, digest, 'claude')).toBe(true);
    failRole(db, failed, digest, 'codex', 'not-started');
    expect(() => claimRole(db, unknown, digest, 'claude')).toThrow('No capacity');
    expect(claimRole(db, unknown, digest, 'codex')).toBe(true);
    expect(availability(db)).toEqual({ provider: 'claude', limit: 1, held: 1, available: 0 });
  } finally {
    db.close();
  }
});

test('legacy databases without the failure table keep counting pending roles', () => {
  withDatabaseFile(path => {
    const legacy = new Database(path);
    try {
      legacy.run('CREATE TABLE role_policy(provider TEXT PRIMARY KEY,slots INTEGER NOT NULL CHECK(slots BETWEEN 0 AND 64))');
      legacy.run('CREATE TABLE role_run(id TEXT PRIMARY KEY,digest TEXT NOT NULL,provider TEXT NOT NULL,output TEXT,checksum TEXT,CHECK ((output IS NULL)=(checksum IS NULL)))');
      legacy.run("INSERT INTO role_policy VALUES('claude',1)");
      legacy.run("INSERT INTO role_run(id,digest,provider) VALUES(?,?,'claude')", [held, digest]);
    } finally {
      legacy.close();
    }

    const status = new Database(path, { readonly: true });
    try {
      expect(availability(status)).toEqual({ provider: 'claude', limit: 1, held: 1, available: 0 });
      expect(roleFailure(status, held, digest, 'claude')).toBeNull();
      expect(status.query("SELECT name FROM sqlite_schema WHERE name='role_failure'").get()).toBeNull();
    } finally {
      status.close();
    }

    const db = new Database(path);
    try {
      expect(() => claimRole(db, next, digest, 'claude')).toThrow('No capacity');
      expect(claimRole(db, held, digest, 'claude')).toBe(false);
      failRole(db, held, digest, 'claude', 'exited');
      expect(availability(db)).toEqual({ provider: 'claude', limit: 1, held: 0, available: 1 });
      expectTerminal(db, held, 'exited');
      expect(claimRole(db, next, digest, 'claude')).toBe(true);
    } finally {
      db.close();
    }
  });
});

test('a failure inside an outer transaction is refused and writer contention records nothing', () => {
  withDatabaseFile(path => {
    const writer = new Database(path);
    const contender = new Database(path);
    try {
      configure(writer, 'claude', 1);
      expect(claimRole(writer, held, digest, 'claude')).toBe(true);
      writer.run('BEGIN IMMEDIATE');
      try {
        expect(() => failRole(writer, held, digest, 'claude', 'exited')).toThrow('Independent commit');
        expect(() => failRole(contender, held, digest, 'claude', 'exited')).toThrow('database is locked');
      } finally {
        writer.run('ROLLBACK');
      }
      expect(roleFailure(contender, held, digest, 'claude')).toBeNull();
      expect(() => claimRole(contender, next, digest, 'claude')).toThrow('No capacity');
      failRole(contender, held, digest, 'claude', 'exited');
      expect(roleFailure(writer, held, digest, 'claude')).toBe('exited');
    } finally {
      contender.close();
      writer.close();
    }
  });
});

test('a tampered failure receipt is rejected', () => {
  const db = new Database(':memory:');
  try {
    configure(db, 'claude', 1);
    expect(claimRole(db, held, digest, 'claude')).toBe(true);
    failRole(db, held, digest, 'claude', 'exited');
    db.run("UPDATE role_failure SET digest=? WHERE id=?", [otherDigest, held]);
    expect(availability(db).available).toBe(0);
    expect(() => roleFailure(db, held, digest, 'claude')).toThrow('Invalid failure receipt');
    expect(() => claimRole(db, held, digest, 'claude')).toThrow('Invalid failure receipt');
    expect(() => finishRole(db, held, digest, 'claude', 'late')).toThrow('Invalid failure receipt');
    expect(recoverRole(db, held, digest)).toEqual({ provider: 'claude', output: null });
  } finally {
    db.close();
  }
});
