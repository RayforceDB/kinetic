import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pool } from './node-limit';

test('releaseStopped preserves the active claim if recording the stop fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kinetic-pool-recovery-'));
  const path = join(dir, 'pool.db');
  const attempt = 'attempt-to-stop';

  try {
    const db = new Database(path);
    try {
      const local = pool(db);
      expect(db.transaction(() => local.claim(attempt)).immediate()).toBe(true);
      db.run(`
        CREATE TEMP TRIGGER fail_stopped_insert BEFORE INSERT ON main.stopped
        BEGIN
          SELECT RAISE(ABORT, 'stopped insert failed');
        END
      `);
      expect(() => local.releaseStopped(attempt)).toThrow('stopped insert failed');
    } finally {
      db.close();
    }

    const reopened = new Database(path);
    try {
      const local = pool(reopened);
      expect(local.status()).toEqual({ slots: 1, used: 1 });
      expect(reopened.transaction(() => local.claim('other-attempt')).immediate()).toBe(false);

      expect(local.releaseStopped(attempt)).toBe(true);
      expect(local.status()).toEqual({ slots: 1, used: 0 });
      expect(() => reopened.transaction(() => local.claim(attempt)).immediate()).toThrow('Stopped attempt');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
