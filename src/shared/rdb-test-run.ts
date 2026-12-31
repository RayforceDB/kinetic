// Loaded before the tests by bunfig.toml ([test] preload). With KINETIC_RDB_TEST_DIR set, the run's
// databases go to a directory of its own inside it, removed when the tests end, with whatever a test
// left open in it: `bun test` does not run the 'exit' handlers (rdb.ts), and a child process a test
// stops with a signal runs none. Children given process.env put theirs there too.
import { afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { rayLibrary, rdbTestDir } from './rdb';

// Children a test starts with another HOME find the developer's build of the library too, whichever file runs first.
try { rayLibrary(); } catch { /* the tests that need it say so */ }

const parent = rdbTestDir();
if (parent) {
  mkdirSync(parent, { recursive: true });
  const run = mkdtempSync(join(parent, 'rdb-'));
  process.env.KINETIC_RDB_TEST_DIR = run;
  afterAll(() => rmSync(run, { recursive: true, force: true }));
}
