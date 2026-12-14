import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admitRole, claimRole, configure, fenceLostGrant, finishRole, isRefused, recoverRole, refusalReason } from './role-slots';

const id = 'a'.repeat(32);
const denied = 'b'.repeat(32);
const available = 'c'.repeat(32);
const digest = 'd'.repeat(64);
const otherDigest = 'e'.repeat(64);

function withDatabaseFile(run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'role-refusal-'));
  try {
    run(join(dir, 'roles.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('explicit and capacity refusals survive SQLite reopen and fence both claim paths', () => {
  withDatabaseFile(path => {
    const db = new Database(path);
    try {
      configure(db, 'codex', 1);
      expect(isRefused(db, id, digest, 'codex')).toBe(false);
      expect(admitRole(db, id, digest, 'codex', false)).toBe('refused');
      expect(admitRole(db, available, digest, 'codex', true)).toBe('started');
      expect(admitRole(db, denied, digest, 'codex', true)).toBe('refused');
      expect(finishRole(db, available, digest, 'codex', 'done')).toBe(true);
    } finally {
      db.close();
    }

    const reopened = new Database(path);
    try {
      configure(reopened, 'codex', 2);
      configure(reopened, 'claude', 2);
      for (const refused of [id, denied]) {
        expect(isRefused(reopened, refused, digest, 'codex')).toBe(true);
        expect(recoverRole(reopened, refused, digest)).toBeNull();
        expect(admitRole(reopened, refused, digest, 'codex', true)).toBe('refused');
        expect(admitRole(reopened, refused, digest, 'codex', false)).toBe('refused');
        expect(() => claimRole(reopened, refused, digest, 'codex')).toThrow('Role refused');
        expect(() => finishRole(reopened, refused, digest, 'codex', 'done')).toThrow('Not assigned');

        expect(() => isRefused(reopened, refused, otherDigest, 'codex')).toThrow('receipt');
        expect(() => isRefused(reopened, refused, digest, 'claude')).toThrow('Provider');
        expect(() => admitRole(reopened, refused, otherDigest, 'codex', false)).toThrow('receipt');
        expect(() => admitRole(reopened, refused, digest, 'claude', true)).toThrow('Provider');
        expect(() => claimRole(reopened, refused, otherDigest, 'codex')).toThrow('receipt');
        expect(() => claimRole(reopened, refused, digest, 'claude')).toThrow('Provider');
        expect(isRefused(reopened, refused, digest, 'codex')).toBe(true);
        expect(recoverRole(reopened, refused, digest)).toBeNull();
      }
    } finally {
      reopened.close();
    }
  });
});

test('an existing legacy claim takes precedence over nonacceptance and capacity denial', () => {
  const db = new Database(':memory:');
  try {
    configure(db, 'codex', 1);
    expect(claimRole(db, id, digest, 'codex')).toBe(true);
    configure(db, 'codex', 0);
    expect(admitRole(db, id, digest, 'codex', false)).toBe('existing');
    expect(admitRole(db, id, digest, 'codex', true)).toBe('existing');
    expect(() => admitRole(db, id, otherDigest, 'codex', false)).toThrow('receipt');
    expect(() => admitRole(db, id, digest, 'claude', false)).toThrow('Provider');
    expect(recoverRole(db, id, digest)).toEqual({ provider: 'codex', output: null });
    expect(finishRole(db, id, digest, 'codex', 'done')).toBe(true);
    expect(admitRole(db, id, digest, 'codex', false)).toBe('existing');
    expect(isRefused(db, id, digest, 'codex')).toBe(false);
    expect(recoverRole(db, id, digest)).toEqual({ provider: 'codex', output: 'done' });
  } finally {
    db.close();
  }
});

test('legacy capacity errors and missing acceptance leave no refusal', () => {
  const db = new Database(':memory:');
  try {
    configure(db, 'codex', 0);
    expect(() => claimRole(db, id, digest, 'codex')).toThrow('No capacity');
    expect(recoverRole(db, id, digest)).toBeNull();
    expect(() => Reflect.apply(admitRole, undefined, [db, id, digest, 'codex']))
      .toThrow('Invalid acceptance');
    expect(isRefused(db, id, digest, 'codex')).toBe(false);
    configure(db, 'codex', 1);
    expect(admitRole(db, id, digest, 'codex', true)).toBe('started');
  } finally {
    db.close();
  }
});

test('SQLite writer contention leaves admission undecided', () => {
  withDatabaseFile(path => {
    const writer = new Database(path);
    const contender = new Database(path);
    try {
      configure(writer, 'codex', 1);
      writer.run('BEGIN IMMEDIATE');
      try {
        expect(() => admitRole(contender, id, digest, 'codex', true)).toThrow('database is locked');
      } finally {
        writer.run('ROLLBACK');
      }
      expect(isRefused(contender, id, digest, 'codex')).toBe(false);
      expect(recoverRole(contender, id, digest)).toBeNull();
      expect(admitRole(contender, id, digest, 'codex', true)).toBe('started');
      expect(admitRole(writer, id, digest, 'codex', false)).toBe('existing');
    } finally {
      contender.close();
      writer.close();
    }
  });
});

test('a lost-grant fence and an admission refusal record distinct reasons that survive reopen', () => {
  withDatabaseFile(path => {
    const lost = 'f'.repeat(32), claimed = '1'.repeat(32), legacy = '2'.repeat(32);
    {
      using db = new Database(path);
      configure(db, 'codex', 1);
      expect(fenceLostGrant(db, lost, digest, 'codex')).toBe('refused');
      expect(admitRole(db, denied, digest, 'codex', false)).toBe('refused');
      // A claim that exists wins over the fence and records no refusal.
      expect(admitRole(db, claimed, digest, 'codex', true)).toBe('started');
      expect(fenceLostGrant(db, claimed, digest, 'codex')).toBe('existing');
      expect(isRefused(db, claimed, digest, 'codex')).toBe(false);
      expect(() => refusalReason(db, claimed, digest, 'codex')).toThrow('Not refused');
      // A refusal from before reasons were recorded stays unreported, never guessed.
      db.run('INSERT INTO role_refusal(id,digest,provider) VALUES(?,?,?)', [legacy, digest, 'codex']);
    }
    using db = new Database(path);
    expect(refusalReason(db, lost, digest, 'codex')).toBe('lost-grant');
    expect(refusalReason(db, denied, digest, 'codex')).toBe('declined');
    expect(refusalReason(db, legacy, digest, 'codex')).toBeNull();
    // A delayed run grant after the fence is still refused, and the first reason stands.
    expect(admitRole(db, lost, digest, 'codex', true)).toBe('refused');
    expect(() => claimRole(db, lost, digest, 'codex')).toThrow('Role refused');
    expect(fenceLostGrant(db, denied, digest, 'codex')).toBe('refused');
    expect(refusalReason(db, lost, digest, 'codex')).toBe('lost-grant');
    expect(refusalReason(db, denied, digest, 'codex')).toBe('declined');
    expect(recoverRole(db, lost, digest)).toBeNull();
  });
});

test('a database with refusals but no reason table reads as unreported', () => {
  const db = new Database(':memory:');
  db.run('CREATE TABLE role_refusal(id TEXT PRIMARY KEY,digest TEXT NOT NULL,provider TEXT NOT NULL)');
  db.run('INSERT INTO role_refusal(id,digest,provider) VALUES(?,?,?)', [id, digest, 'codex']);
  expect(refusalReason(db, id, digest, 'codex')).toBeNull();
  db.close();
});
