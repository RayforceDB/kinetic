import type { Database } from 'bun:sqlite';
import { types } from 'node:util';
import { checkResult, checkTask } from './role-packet';

type Dispatch = { op: 'run' | 'lookup'; task: ReturnType<typeof checkTask> };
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
    `, task.id, nodePin, packet);
    return true;
  });
}

export function nextDispatch(db: Database, nodePin: string, available: boolean): Dispatch | null {
  checkPin(nodePin);
  if (typeof available !== 'boolean') throw new TypeError('Dispatch availability must be a boolean');
  return write(db, () => {
    const saved = db.query<Pick<Assignment, 'task' | 'state'>, [string, number]>(`
      SELECT task, state FROM node_dispatch
      WHERE node_pin = ? AND state <> 'finished' AND (state = 'pending' OR ?)
      ORDER BY position LIMIT 1
    `).get(nodePin, Number(available));
    if (!saved) return null;

    const task = checkTask(JSON.parse(saved.task));
    const op = saved.state === 'queued' ? 'run' : 'lookup';
    // Rotate each offer behind all existing work and consume the run grant in
    // the same transaction. The caller sees the offer only after commit.
    db.run(`
      UPDATE node_dispatch
      SET state = 'pending', position = (SELECT max(position) + 1 FROM node_dispatch)
      WHERE id = ?
    `, task.id);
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
    const packet = JSON.stringify(checkResult(JSON.parse(saved.task), result));
    if (saved.state === 'finished') {
      if (saved.result !== packet) throw Error('Conflicting dispatch result');
      return false;
    }
    db.run("UPDATE node_dispatch SET state = 'finished', result = ? WHERE id = ?", packet, id);
    return true;
  });
}
