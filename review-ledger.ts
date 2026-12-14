import type { Database } from 'bun:sqlite';

// One-use local admission for portable read-only review jobs.
//
// A job is keyed by its id and pinned to its packet digest on first admission.
// The row is never deleted or re-armed: `created: true` is returned exactly once
// per id for the lifetime of the database, so a caller that loses the reply
// (crash, timeout, dropped IPC) and retries sees `created: false` and must not
// launch again. Running jobs ('admitted') occupy local capacity until finished.

export const REPORT_LIMIT = 1 << 20; // bytes of UTF-8

export type ReviewState = 'admitted' | 'finished';

export class ReviewPinError extends Error {
  constructor(id: string) {
    super(`Review ${id} is pinned to a different digest`);
    this.name = 'ReviewPinError';
  }
}

export class ReviewCapacityError extends Error {
  constructor(limit: number) {
    super(`Local review capacity of ${limit} is exhausted`);
    this.name = 'ReviewCapacityError';
  }
}

export class ReviewReportConflict extends Error {
  constructor(id: string) {
    super(`Review ${id} already finished with a different report`);
    this.name = 'ReviewReportConflict';
  }
}

const ID = /^[0-9a-f]{32}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

type Row = { digest: string; state: ReviewState; report: Uint8Array | null };

function check(id: string, digest: string) {
  if (typeof id !== 'string' || !ID.test(id)) throw new TypeError('Review id must be 32 lowercase hex characters');
  if (typeof digest !== 'string' || !DIGEST.test(digest)) throw new TypeError('Review digest must be 64 lowercase hex characters');
}

function encodeReport(report: string): Uint8Array {
  if (typeof report !== 'string') throw new TypeError('Review report must be a string');
  // Lone surrogates would be replaced during encoding and the stored bytes
  // would no longer be the caller's report.
  if (!report.isWellFormed()) throw new TypeError('Review report must be well-formed Unicode');
  const bytes = encoder.encode(report);
  if (bytes.byteLength > REPORT_LIMIT) throw new RangeError(`Review report exceeds ${REPORT_LIMIT} bytes`);
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);
}

function ensure(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS review_jobs (
    id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
    digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
    state TEXT NOT NULL CHECK (state IN ('admitted', 'finished')),
    report BLOB CHECK (report IS NULL OR (typeof(report) = 'blob' AND length(report) <= ${REPORT_LIMIT})),
    CHECK ((state = 'admitted') = (report IS NULL))
  ) STRICT`);
}

function hasTable(db: Database) {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_jobs'").get();
}

function row(db: Database, id: string): Row | null {
  return db.query<Row, [string]>('SELECT digest, state, report FROM review_jobs WHERE id = ?').get(id);
}

function write<T>(db: Database, fn: () => T): T {
  // Our own BEGIN IMMEDIATE is what makes check-then-insert atomic across
  // connections; a caller's outer (possibly deferred) transaction would turn it
  // into a savepoint without the write lock.
  if (db.inTransaction) throw new Error('Review ledger writes must not run inside an open transaction');
  return db.transaction(fn).immediate();
}

export function admit(db: Database, id: string, digest: string, limit: number): { created: boolean; state: ReviewState } {
  check(id, digest);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Review limit must be a non-negative integer');
  return write(db, () => {
    ensure(db);
    const existing = row(db, id);
    if (existing) {
      if (existing.digest !== digest) throw new ReviewPinError(id);
      // Replays never consume or require capacity and never launch again.
      return { created: false, state: existing.state };
    }
    const { running } = db.query<{ running: number }, []>(
      "SELECT count(*) AS running FROM review_jobs WHERE state = 'admitted'",
    ).get()!;
    if (running >= limit) throw new ReviewCapacityError(limit);
    db.query("INSERT INTO review_jobs (id, digest, state, report) VALUES (?, ?, 'admitted', NULL)").run(id, digest);
    return { created: true, state: 'admitted' };
  });
}

// Returns true when this call stored the report, false when the identical
// report was already stored.
export function finish(db: Database, id: string, digest: string, report: string): boolean {
  check(id, digest);
  const bytes = encodeReport(report);
  return write(db, () => {
    ensure(db);
    const existing = row(db, id);
    if (!existing) throw new Error(`Review ${id} was never admitted`);
    if (existing.digest !== digest) throw new ReviewPinError(id);
    if (existing.state === 'finished') {
      if (!sameBytes(existing.report!, bytes)) throw new ReviewReportConflict(id);
      return false;
    }
    db.query("UPDATE review_jobs SET state = 'finished', report = ? WHERE id = ? AND state = 'admitted'").run(bytes, id);
    return true;
  });
}

export function lookup(db: Database, id: string, digest: string): { state: ReviewState; report: string | null } | null {
  check(id, digest);
  // Works on read-only handles and on databases that never admitted a review.
  if (!hasTable(db)) return null;
  const existing = row(db, id);
  if (!existing) return null;
  if (existing.digest !== digest) throw new ReviewPinError(id);
  return { state: existing.state, report: existing.report === null ? null : decoder.decode(existing.report) };
}
