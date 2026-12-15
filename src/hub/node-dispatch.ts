import type { Database } from 'bun:sqlite';
import { types } from 'node:util';
import { checkResult, checkTask } from '../shared/role-packet';
import { releaseDdl } from './schema';

type Dispatch = { op: 'run' | 'lookup'; task: ReturnType<typeof checkTask> };
type FailureKind = 'not-started' | 'exited';
export type RefusalReason = 'declined' | 'lost-grant';
type Assignment = {
  node_pin: string;
  task: string;
  state: 'queued' | 'pending' | 'finished';
  result: string | null;
};

function isHex(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && !/[^0-9a-f]/.test(value);
}

function checkPin(nodePin: string) {
  if (!isHex(nodePin, 64)) throw new TypeError('Node pin must be 64 lowercase hex characters');
}

function write<T>(db: Database, operation: () => T): T {
  if (db.inTransaction) throw Error('Dispatch ledger requires an independent transaction');
  return db.transaction(operation).immediate();
}

function stamp(db: Database, id: string, event: 'queued_at' | 'granted_at' | 'ended_at'): void {
  db.run(`
    INSERT INTO panel_clock (id, ${event}) VALUES (?, ?)
    ON CONFLICT (id) DO UPDATE SET ${event} = excluded.${event}
    WHERE panel_clock.${event} IS NULL
  `, [id, Date.now()]);
}

export function initDispatch(db: Database): void {
  const { timeout } = db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()!;
  if (timeout === 0) db.run('PRAGMA busy_timeout = 2000');
  write(db, () => {
    db.run(`CREATE TABLE IF NOT EXISTS node_dispatch (
      position INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      node_pin TEXT NOT NULL,
      task TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'pending', 'finished')),
      result TEXT,
      CHECK ((state = 'finished') = (result IS NOT NULL))
    ) STRICT`);
    db.run(`CREATE INDEX IF NOT EXISTS node_dispatch_unfinished
      ON node_dispatch(node_pin, position) WHERE state <> 'finished'`);
    db.run(`CREATE TABLE IF NOT EXISTS panel_clock (
      id TEXT PRIMARY KEY REFERENCES node_dispatch(id),
      queued_at INTEGER,
      granted_at INTEGER,
      ended_at INTEGER
    ) STRICT`);
    // Refusals live in their own table so existing ledgers keep their
    // node_dispatch schema. A refused assignment stays 'pending' there and is
    // terminal only through this table.
    db.run(`CREATE TABLE IF NOT EXISTS node_refusal (
      id TEXT PRIMARY KEY REFERENCES node_dispatch(id),
      node_pin TEXT NOT NULL,
      digest TEXT NOT NULL
    ) STRICT`);
    // The device's stated cause, kept apart so existing node_refusal rows stay valid.
    // Refusals from older devices or the TLS pull path have no row here.
    db.run(`CREATE TABLE IF NOT EXISTS node_refusal_reason (
      id TEXT PRIMARY KEY REFERENCES node_refusal(id),
      reason TEXT NOT NULL CHECK (reason IN ('declined', 'lost-grant'))
    ) STRICT`);
    db.run(`CREATE TRIGGER IF NOT EXISTS node_refusal_terminal
      BEFORE UPDATE OF state, result ON node_dispatch
      WHEN NEW.state = 'finished' AND EXISTS (SELECT 1 FROM node_refusal WHERE id = NEW.id)
      BEGIN SELECT RAISE(ABORT, 'Dispatch assignment was refused'); END`);
    db.run(`CREATE TABLE IF NOT EXISTS node_failure (
      id TEXT PRIMARY KEY REFERENCES node_dispatch(id),
      node_pin TEXT NOT NULL,
      digest TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('not-started', 'exited'))
    ) STRICT`);
    db.run(`CREATE TRIGGER IF NOT EXISTS node_failure_terminal
      BEFORE UPDATE OF state, result ON node_dispatch
      WHEN NEW.state = 'finished' AND EXISTS (SELECT 1 FROM node_failure WHERE id = NEW.id)
      BEGIN SELECT RAISE(ABORT, 'Dispatch assignment already has a failure'); END`);
    // A dispatch the node yielded or the hub reclaimed is terminal: it is never
    // offered again and accepts no result, failure or refusal.
    db.exec(releaseDdl);
  });
}

export function isReleased(db: Database, id: string): boolean {
  return db.query('SELECT 1 FROM node_release WHERE id = ?').get(id) !== null;
}

export type YieldReason = 'paused' | 'hours' | 'quota' | 'stopped';
export const yieldReasons: readonly YieldReason[] = ['paused', 'hours', 'quota', 'stopped'];
// Records that the node gave a running assignment back (paused, outside its
// hours, out of agent quota, or stopping). An exact replay is a no-op.
export function recordYield(db: Database, nodePin: string, id: string, digest: string, reason: YieldReason): void {
  checkPin(nodePin);
  if (!isHex(id, 32)) throw Error('Invalid role yield ID');
  if (!isHex(digest, 64)) throw Error('Invalid role yield digest');
  if (!yieldReasons.includes(reason)) throw Error('Invalid role yield reason');
  write(db, () => {
    checkDispatchedBinding(db, nodePin, id, digest, 'yield');
    if (db.query('SELECT 1 FROM node_refusal WHERE id = ?').get(id)) throw Error('Dispatch assignment was refused');
    if (db.query('SELECT 1 FROM node_failure WHERE id = ?').get(id)) throw Error('Dispatch assignment already has a failure');
    const saved = db.query<{ released_by: string; reason: string }, [string]>(
      'SELECT released_by, reason FROM node_release WHERE id = ?',
    ).get(id);
    if (saved) {
      if (saved.released_by !== 'node' || saved.reason !== reason) throw Error('Conflicting dispatch release');
      return;
    }
    db.run("INSERT INTO node_release (id, node_pin, released_by, reason, at) VALUES (?, ?, 'node', ?, ?)", [id, nodePin, reason, Date.now()]);
    stamp(db, id, 'ended_at');
  });
}

// True for a new assignment, false for an exact replay at any stage.
export function enqueue(db: Database, nodePin: string, input: unknown): boolean {
  checkPin(nodePin);
  const task = checkTask(input);
  const packet = JSON.stringify(task);
  return write(db, () => {
    const saved = db.query<Pick<Assignment, 'node_pin' | 'task'>, [string]>(
      'SELECT node_pin, task FROM node_dispatch WHERE id = ?',
    ).get(task.id);
    if (saved) {
      if (saved.node_pin !== nodePin || saved.task !== packet) throw Error('Conflicting dispatch assignment');
      return false;
    }
    db.run(`
      INSERT INTO node_dispatch (id, node_pin, task, state) VALUES (?, ?, ?, 'queued')
    `, [task.id, nodePin, packet]);
    stamp(db, task.id, 'queued_at');
    return true;
  });
}

export function nextDispatch(
  db: Database, nodePin: string, available: boolean, fixedDigest?: string,
): Dispatch | null {
  checkPin(nodePin);
  if (typeof available !== 'boolean') throw new TypeError('Dispatch availability must be a boolean');
  return write(db, () => {
    const saved = db.query<Pick<Assignment, 'task' | 'state'>, [string, number, string | null]>(`
      SELECT task, state FROM node_dispatch
      WHERE node_pin = ? AND state <> 'finished' AND (state = 'pending' OR ?)
        AND (?3 IS NULL OR json_extract(task, '$.digest') = ?3)
        AND NOT EXISTS (SELECT 1 FROM node_refusal WHERE node_refusal.id = node_dispatch.id)
        AND NOT EXISTS (SELECT 1 FROM node_failure WHERE node_failure.id = node_dispatch.id)
        AND NOT EXISTS (SELECT 1 FROM node_release WHERE node_release.id = node_dispatch.id)
      ORDER BY position LIMIT 1
    `).get(nodePin, Number(available), fixedDigest ?? null);
    if (!saved) return null;

    const task = checkTask(JSON.parse(saved.task));
    const op = saved.state === 'queued' ? 'run' : 'lookup';
    // Rotate each offer behind all existing work and consume the run grant in
    // the same transaction. The caller sees the offer only after commit.
    db.run(`
      UPDATE node_dispatch
      SET state = 'pending', position = (SELECT max(position) + 1 FROM node_dispatch)
      WHERE id = ?
    `, [task.id]);
    if (op === 'run') stamp(db, task.id, 'granted_at');
    return { op, task };
  });
}

// True for a newly recorded result, false for an exact replay.
export function recordResult(db: Database, nodePin: string, result: unknown): boolean {
  checkPin(nodePin);
  // Read the lookup key without invoking a getter or proxy trap. checkResult
  // validates the whole packet once the assigned task is known.
  const id = typeof result === 'object' && result !== null && !types.isProxy(result)
    ? Object.getOwnPropertyDescriptor(result, 'id')?.value
    : undefined;
  if (!isHex(id, 32)) throw Error('Invalid role result ID');

  return write(db, () => {
    const saved = db.query<Assignment, [string]>(
      'SELECT node_pin, task, state, result FROM node_dispatch WHERE id = ?',
    ).get(id);
    if (!saved || saved.node_pin !== nodePin || saved.state === 'queued') {
      throw Error('No matching dispatched assignment');
    }
    if (db.query('SELECT 1 FROM node_refusal WHERE id = ?').get(id)) {
      throw Error('Dispatch assignment was refused');
    }
    if (db.query('SELECT 1 FROM node_failure WHERE id = ?').get(id)) {
      throw Error('Dispatch assignment already has a failure');
    }
    if (isReleased(db, id)) throw Error('Dispatch assignment was released');
    const packet = JSON.stringify(checkResult(JSON.parse(saved.task), result));
    if (saved.state === 'finished') {
      if (saved.result !== packet) throw Error('Conflicting dispatch result');
      return false;
    }
    db.run("UPDATE node_dispatch SET state = 'finished', result = ? WHERE id = ?", [packet, id]);
    stamp(db, id, 'ended_at');
    return true;
  });
}

function checkDispatchedBinding(db: Database, nodePin: string, id: string, digest: string, outcome: 'refusal' | 'failure' | 'yield') {
  const saved = db.query<Pick<Assignment, 'node_pin' | 'task' | 'state'>, [string]>(
    'SELECT node_pin, task, state FROM node_dispatch WHERE id = ?',
  ).get(id);
  if (!saved || saved.node_pin !== nodePin || saved.state === 'queued') {
    throw Error('No matching dispatched assignment');
  }
  if (checkTask(JSON.parse(saved.task)).digest !== digest) throw Error(`Role ${outcome} binding mismatch`);
  if (saved.state === 'finished') throw Error('Dispatch assignment already has a result');
  if (outcome !== 'yield' && isReleased(db, id)) throw Error('Dispatch assignment was released');
}

// Records a refusal the node has confirmed for one of its pending assignments.
// The refusal is terminal: the assignment is never offered again, accepts no
// result and is not requeued. An exact replay is a no-op. A reason, when the device
// states one, is stored once; a replay may add it but never change it.
export function recordRefusal(
  db: Database, nodePin: string, id: string, digest: string, reason?: RefusalReason,
): void {
  checkPin(nodePin);
  if (!isHex(id, 32)) throw Error('Invalid role refusal ID');
  if (!isHex(digest, 64)) throw Error('Invalid role refusal digest');
  if (reason !== undefined && reason !== 'declined' && reason !== 'lost-grant') throw Error('Invalid role refusal reason');

  write(db, () => {
    checkDispatchedBinding(db, nodePin, id, digest, 'refusal');
    if (db.query('SELECT 1 FROM node_failure WHERE id = ?').get(id)) {
      throw Error('Dispatch assignment already has a failure');
    }

    const refused = db.query<{ node_pin: string; digest: string }, [string]>(
      'SELECT node_pin, digest FROM node_refusal WHERE id = ?',
    ).get(id);
    if (refused) {
      if (refused.node_pin !== nodePin || refused.digest !== digest) throw Error('Conflicting dispatch refusal');
    } else {
      db.run('INSERT INTO node_refusal (id, node_pin, digest) VALUES (?, ?, ?)', [id, nodePin, digest]);
      stamp(db, id, 'ended_at');
    }
    if (reason === undefined) return;
    const saved = db.query<{ reason: string }, [string]>(
      'SELECT reason FROM node_refusal_reason WHERE id = ?',
    ).get(id);
    if (saved) {
      if (saved.reason !== reason) throw Error('Conflicting dispatch refusal');
      return;
    }
    db.run('INSERT INTO node_refusal_reason (id, reason) VALUES (?, ?)', [id, reason]);
  });
}

// Records a terminal failure for a dispatched assignment. An exact replay is a no-op.
export function recordFailure(db: Database, nodePin: string, id: string, digest: string, kind: FailureKind): void {
  checkPin(nodePin);
  if (!isHex(id, 32)) throw Error('Invalid role failure ID');
  if (!isHex(digest, 64)) throw Error('Invalid role failure digest');
  if (kind !== 'not-started' && kind !== 'exited') throw Error('Invalid role failure kind');

  write(db, () => {
    checkDispatchedBinding(db, nodePin, id, digest, 'failure');
    if (db.query('SELECT 1 FROM node_refusal WHERE id = ?').get(id)) {
      throw Error('Dispatch assignment was refused');
    }

    const failed = db.query<{ node_pin: string; digest: string; kind: FailureKind }, [string]>(
      'SELECT node_pin, digest, kind FROM node_failure WHERE id = ?',
    ).get(id);
    if (failed) {
      if (failed.node_pin !== nodePin || failed.digest !== digest || failed.kind !== kind) {
        throw Error('Conflicting dispatch failure');
      }
      return;
    }
    db.run('INSERT INTO node_failure (id, node_pin, digest, kind) VALUES (?, ?, ?, ?)', [id, nodePin, digest, kind]);
    stamp(db, id, 'ended_at');
  });
}
