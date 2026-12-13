import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cancelBefore, initCancellation } from './node-cancel';
import { pool, readCapacity } from './node-limit';

const node = 'local worker / Pin A';
const input = 'ab'.repeat(32);
const otherInput = 'cd'.repeat(32);

function withDatabase(run: (db: Database, reopen: () => Database) => void, safeIntegers = false) {
  const dir = mkdtempSync(join(tmpdir(), 'node-cancel-'));
  const file = join(dir, 'worker.sqlite');
  let db = new Database(file, { safeIntegers });
  try {
    run(db, () => {
      db.close();
      db = new Database(file, { create: false, safeIntegers });
      return db;
    });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('cancellation persists an exact receipt and blocks pool admission without using a slot', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    expect(readCapacity(db)).toEqual({ slots: 1, used: 0 });
    expect(cancelBefore(db, node, attempt, input)).toBe(true);
    expect(cancelBefore(db, node, attempt, input)).toBe(false);

    db = reopen();
    expect(() => cancelBefore(db, node.toLowerCase(), attempt, input)).toThrow();
    expect(() => cancelBefore(db, node, attempt, otherInput)).toThrow();
    expect(cancelBefore(db, node, attempt, input)).toBe(false);

    const local = pool(db);
    expect(local.status()).toEqual({ slots: 1, used: 0 });
    expect(() => db.transaction(() => local.claim(attempt)).immediate()).toThrow('Stopped attempt');
    expect(db.transaction(() => local.claim(crypto.randomUUID())).immediate()).toBe(true);
  });
});

test('safe integers support fresh initialization, cancellation, and identical replay', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    expect(cancelBefore(db, node, attempt, input)).toBe(true);
    expect(cancelBefore(db, node, attempt, input)).toBe(false);
    db = reopen();
    expect(cancelBefore(db, node, attempt, input)).toBe(false);
  }, true);
});

test('safe integers reject fresh initialization with a nonzero schema_version', () => {
  withDatabase((db, reopen) => {
    db.run('CREATE TABLE unrelated(value TEXT)');
    db.run('DROP TABLE unrelated');
    db = reopen();

    const version = db.query<{ schema_version: bigint }, []>('PRAGMA main.schema_version').get()?.schema_version;
    expect(typeof version).toBe('bigint');
    expect(version).toBeGreaterThan(0n);
    expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual([]);
    expect(() => initCancellation(db, node)).toThrow();
    expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual([]);
  }, true);
});

for (const pragma of ['user_version', 'application_id']) {
  test(`safe integers reject fresh initialization with a nonzero ${pragma}`, () => {
    withDatabase((db, reopen) => {
      db.run(`PRAGMA main.${pragma} = 1`);
      db = reopen();

      expect(db.query(`PRAGMA main.${pragma}`).get()).toEqual({ [pragma]: 1n });
      expect(() => initCancellation(db, node)).toThrow();
      expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual([]);
    }, true);
  });
}

test('cancellation requires explicit initialization and the matching local pin', () => {
  withDatabase((db) => {
    const attempt = crypto.randomUUID();
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    expect(() => initCancellation(db, '')).toThrow();
    initCancellation(db, node);
    expect(() => initCancellation(db, 'different pin')).toThrow();
    expect(() => cancelBefore(db, 'different pin', attempt, input)).toThrow();
    expect(() => cancelBefore(db, '', attempt, input)).toThrow();
    expect(cancelBefore(db, node, attempt, input)).toBe(true);
  });
});

test('a legacy pool cannot be initialized for cancellation even when no work is active', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    const local = pool(db);
    db.transaction(() => {
      expect(local.claim(attempt)).toBe(true);
      local.finish(attempt);
    }).immediate();

    db = reopen();
    expect(() => initCancellation(db, node)).toThrow();
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    expect(() => cancelBefore(db, node, crypto.randomUUID(), input)).toThrow();
    expect(readCapacity(db)).toEqual({ slots: 1, used: 0 });
  });
});

test('initialization rejects an unused legacy pool', () => {
  withDatabase((db, reopen) => {
    pool(db);
    db = reopen();
    expect(() => initCancellation(db, node)).toThrow();
    expect(() => cancelBefore(db, node, crypto.randomUUID(), input)).toThrow();
    expect(readCapacity(db)).toEqual({ slots: 1, used: 0 });
  });
});

test('initialization rejects a database that already contains unrelated data', () => {
  withDatabase((db) => {
    db.run('CREATE TABLE unrelated(value TEXT)');
    db.run('INSERT INTO unrelated VALUES (?)', 'keep');
    expect(() => initCancellation(db, node)).toThrow();
    expect(() => cancelBefore(db, node, crypto.randomUUID(), input)).toThrow();
    expect(db.query('SELECT value FROM unrelated').get()).toEqual({ value: 'keep' });
  });
});

test('initialization rejects a database after an AUTOINCREMENT table was dropped', () => {
  withDatabase((db, reopen) => {
    db.run('CREATE TABLE unrelated(id INTEGER PRIMARY KEY AUTOINCREMENT)');
    db.run('DROP TABLE unrelated');
    db = reopen();

    const schema = [{ name: 'sqlite_sequence' }];
    expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual(schema);
    expect(() => initCancellation(db, node)).toThrow();
    expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual(schema);
  });
});

test('initialization rejects an empty schema with a nonzero schema_version after a table was dropped', () => {
  withDatabase((db, reopen) => {
    db.run('CREATE TABLE unrelated(value TEXT)');
    db.run('DROP TABLE unrelated');
    db = reopen();

    expect(db.query<{ schema_version: number }, []>('PRAGMA main.schema_version').get()?.schema_version).toBeGreaterThan(0);
    expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual([]);
    expect(() => initCancellation(db, node)).toThrow();
    expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual([]);
  });
});

for (const pragma of ['user_version', 'application_id']) {
  test(`initialization rejects an empty schema with a nonzero ${pragma}`, () => {
    withDatabase((db, reopen) => {
      db.run(`PRAGMA main.${pragma} = 1`);
      db = reopen();

      expect(db.query(`PRAGMA main.${pragma}`).get()).toEqual({ [pragma]: 1 });
      expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual([]);
      expect(() => initCancellation(db, node)).toThrow();
      expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual([]);
    });
  });
}

test('initialization and cancellation reject unrelated temp schema objects', () => {
  withDatabase((db) => {
    const attempt = crypto.randomUUID();
    db.run('CREATE TEMP VIEW unrelated AS SELECT 1 AS value');
    expect(() => initCancellation(db, node)).toThrow();
    expect(db.query('SELECT name FROM main.sqlite_schema').all()).toEqual([]);
    db.run('DROP VIEW temp.unrelated');

    initCancellation(db, node);
    db.run('CREATE TEMP VIEW unrelated AS SELECT 1 AS value');
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    db.run('DROP VIEW temp.unrelated');
    expect(cancelBefore(db, node, attempt, otherInput)).toBe(true);
  });
});

test('cancellation requires canonical UUIDv4 and lowercase 64-digit hex input', () => {
  withDatabase((db) => {
    const attempt = 'abcdef01-2345-4678-8abc-def012345678';
    initCancellation(db, node);
    for (const invalid of [
      attempt.toUpperCase(),
      attempt.replace('-4', '-5'),
      attempt.replace('-8', '-7'),
      attempt.replaceAll('-', ''),
      attempt + '\n',
    ]) {
      expect(() => cancelBefore(db, node, invalid, input)).toThrow();
    }
    for (const invalid of [input.toUpperCase(), input.slice(1), input + '0', 'g' + input.slice(1), input + '\n']) {
      expect(() => cancelBefore(db, node, attempt, invalid)).toThrow();
    }
    expect(cancelBefore(db, node, attempt, input)).toBe(true);
  });
});

test('an active claim and a finished claim both prevent cancellation', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    const local = pool(db);
    expect(db.transaction(() => local.claim(attempt)).immediate()).toBe(true);
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    expect(local.status().used).toBe(1);

    db.transaction(() => local.finish(attempt)).immediate();
    db = reopen();
    expect(readCapacity(db).used).toBe(0);
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    expect(cancelBefore(db, node, crypto.randomUUID(), input)).toBe(true);
  });
});

test('admission history covers direct active inserts and rolls back with aborted claims', () => {
  withDatabase((db, reopen) => {
    const direct = crypto.randomUUID();
    const aborted = crypto.randomUUID();
    initCancellation(db, node);
    const local = pool(db);
    db.transaction(() => {
      db.run('INSERT INTO active(attempt) VALUES (?)', direct);
      local.finish(direct);
    }).immediate();
    const abortClaim = db.transaction(() => {
      expect(local.claim(aborted)).toBe(true);
      throw new Error('abort claim');
    });
    expect(() => abortClaim.immediate()).toThrow('abort claim');

    db = reopen();
    expect(() => cancelBefore(db, node, direct, input)).toThrow();
    expect(cancelBefore(db, node, aborted, input)).toBe(true);
  });
});

test('a stopped attempt without a cancellation receipt is a conflict', () => {
  withDatabase((db) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    db.run('INSERT INTO stopped(attempt) VALUES (?)', attempt);
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
  });
});

test('a temp stopped table prevents cancellation and leaves no tombstone in either schema', () => {
  withDatabase((db) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    db.run('CREATE TEMP TABLE stopped(attempt TEXT PRIMARY KEY)');
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    expect(db.query('SELECT attempt FROM temp.stopped').all()).toEqual([]);
    expect(db.query('SELECT attempt FROM main.stopped').all()).toEqual([]);
    db.run('DROP TABLE temp.stopped');
    expect(cancelBefore(db, node, attempt, otherInput)).toBe(true);
  });
});

test('an existing packet prevents cancellation even without admission history for its attempt', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    const packet = JSON.stringify({ attempt, input, refused: 'capacity' });
    initCancellation(db, node);
    db.run('CREATE TABLE IF NOT EXISTS packets(attempt TEXT PRIMARY KEY, input TEXT, packet TEXT)');
    db.run('INSERT INTO packets VALUES (?, ?, ?)', attempt, input, packet);
    db = reopen();
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    expect(() => cancelBefore(db, node, attempt, otherInput)).toThrow();
    expect(db.query('SELECT input, packet FROM packets WHERE attempt = ?').get(attempt)).toEqual({ input, packet });

    db.run('DELETE FROM packets WHERE attempt = ?', attempt);
    expect(cancelBefore(db, node, attempt, input)).toBe(true);
  });
});

test('an empty temp packets table cannot hide a packet in main', () => {
  withDatabase((db) => {
    const attempt = crypto.randomUUID();
    const packet = JSON.stringify({ attempt, input, refused: 'capacity' });
    initCancellation(db, node);
    db.run('CREATE TABLE IF NOT EXISTS main.packets(attempt TEXT PRIMARY KEY, input TEXT, packet TEXT)');
    db.run('INSERT INTO main.packets VALUES (?, ?, ?)', attempt, input, packet);
    db.run('CREATE TEMP TABLE packets(attempt TEXT PRIMARY KEY, input TEXT, packet TEXT)');
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    expect(() => cancelBefore(db, node, crypto.randomUUID(), input)).toThrow();
    db.run('DROP TABLE temp.packets');
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    db.run('DELETE FROM main.packets WHERE attempt = ?', attempt);
    expect(cancelBefore(db, node, attempt, otherInput)).toBe(true);
  });
});

test('cancellation rejects a database missing its admission history trigger', () => {
  withDatabase((db, reopen) => {
    const previouslyClaimed = crypto.randomUUID();
    const unused = crypto.randomUUID();
    initCancellation(db, node);
    const local = pool(db);
    db.transaction(() => {
      expect(local.claim(previouslyClaimed)).toBe(true);
      local.finish(previouslyClaimed);
    }).immediate();

    const triggers = db.query<{ name: string; sql: string }, []>(
      "SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = 'active'",
    ).all();
    const historyTrigger = triggers.find(({ sql }) => /\bINSERT\s+ON\s+/i.test(sql));
    if (!historyTrigger) throw new Error('Expected an insert trigger on active');
    db.run(`DROP TRIGGER main."${historyTrigger.name.replaceAll('"', '""')}"`);

    db = reopen();
    expect(() => cancelBefore(db, node, previouslyClaimed, input)).toThrow();
    expect(() => cancelBefore(db, node, unused, input)).toThrow();
    expect(db.query('SELECT attempt FROM main.stopped').all()).toEqual([]);
  });
});

test('a failed tombstone insert leaves the attempt eligible for a fresh cancellation', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    db.run(`
      CREATE TRIGGER reject_test_tombstone AFTER INSERT ON stopped
      BEGIN SELECT RAISE(FAIL, 'test tombstone failure'); END
    `);
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    db = reopen();
    expect(db.query('SELECT attempt FROM stopped WHERE attempt = ?').get(attempt)).toBeNull();

    db.run('DROP TRIGGER reject_test_tombstone');
    expect(cancelBefore(db, node, attempt, otherInput)).toBe(true);
    expect(cancelBefore(db, node, attempt, otherInput)).toBe(false);
  });
});

test('an ignored tombstone insert throws and leaves cancellation eligible for a fresh retry', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    db.run(`
      CREATE TRIGGER ignore_test_tombstone BEFORE INSERT ON stopped
      BEGIN SELECT RAISE(IGNORE); END
    `);
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();

    db = reopen();
    db.run('DROP TRIGGER ignore_test_tombstone');
    expect(cancelBefore(db, node, attempt, input)).toBe(true);
    expect(cancelBefore(db, node, attempt, input)).toBe(false);
  });
});

test('a later packet conflicts with an otherwise identical cancellation retry', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    expect(cancelBefore(db, node, attempt, input)).toBe(true);
    db.run('CREATE TABLE IF NOT EXISTS packets(attempt TEXT PRIMARY KEY, input TEXT, packet TEXT)');
    db.run('INSERT INTO packets VALUES (?, ?, ?)', attempt, input, JSON.stringify({ attempt, input, refused: 'capacity' }));

    db = reopen();
    expect(() => cancelBefore(db, node, attempt, input)).toThrow();
    db.run('DELETE FROM packets WHERE attempt = ?', attempt);
    expect(cancelBefore(db, node, attempt, input)).toBe(false);
  });
});

test('cancellation throws inside a caller-owned transaction without leaving a receipt or tombstone', () => {
  withDatabase((db, reopen) => {
    const attempt = crypto.randomUUID();
    initCancellation(db, node);
    const caller = db.transaction(() => {
      expect(() => cancelBefore(db, node, attempt, input)).toThrow();
      expect(db.inTransaction).toBe(true);
    });
    caller.immediate();
    expect(db.query('SELECT attempt FROM main.stopped WHERE attempt = ?').get(attempt)).toBeNull();

    db = reopen();
    expect(cancelBefore(db, node, attempt, otherInput)).toBe(true);
  });
});
