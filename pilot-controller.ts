import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startService } from './node-service';
import { enqueue, initDispatch } from './node-dispatch';
import { verifyOffline } from './offline-result';
import { checkTask } from './role-packet';
import { identityPin } from './tls-attempt';

// Pilot controller for the single fixed offline-task.json review.
//
//   bun pilot-controller.ts DB < credentials.json
//
// stdin: {"key","cert","node","address","port"} — the controller's ephemeral
// TLS key and certificate, the one enrolled node certificate, and the listener
// endpoint (loopback or RFC 1918 IPv4; port 0 picks a free port). Credentials
// are read only from stdin, never written, logged or echoed.
//
// stderr: one line {"state":"listening","port":N} once the listener is up.
// stdout: exactly one JSON line with the outcome:
//   {"state":"verified","verdict","summary"}  verifyOffline accepted the result
//   {"state":"refused"} | {"state":"failed","kind"}  terminal node report
//   {"state":"invalid"}  a stored result failed offline verification
//   {"state":"stopped","assignment":"queued"|"pending"}  SIGINT/SIGTERM first
//   {"state":"error","stage"[,"message"]}
// Exit codes:
//   0 verified   2 refused   3 failed   4 invalid   5 stopped   1 error
//
// The assignment is pinned to the node's public-key pin in DB. Reopening the
// same DB never grants a second run: a pending assignment is offered only as a
// lookup, and a terminal one is reported without listening.

// Supplied separately from the task file (OFFLINE.md); the file must match it.
const expectedDigest = '38ca1d1ffaaaf1f4c4917f2259e7335e6c995d1090328e9cbe2b1a7456653259';
const maxInputBytes = 64 * 1024;
const pollMs = 50;

type Outcome =
  | { state: 'verified'; verdict: string; summary: string }
  | { state: 'refused' }
  | { state: 'failed'; kind: string }
  | { state: 'invalid' }
  | { state: 'stopped'; assignment: 'queued' | 'pending' };

const exitCodes = { verified: 0, refused: 2, failed: 3, invalid: 4, stopped: 5 } as const;

class SafeError extends Error {}

function emit(stream: NodeJS.WriteStream, value: unknown) {
  stream.write(JSON.stringify(value) + '\n');
}

function fail(stage: string, error?: unknown): never {
  // Only messages raised deliberately by this file are reported; others may
  // come from parsers or TLS and are reduced to their stage.
  const message = error instanceof SafeError ? error.message : undefined;
  emit(process.stdout, message ? { state: 'error', stage, message } : { state: 'error', stage });
  process.exit(1);
}

function loadTask() {
  const task = checkTask(JSON.parse(readFileSync(join(import.meta.dir, 'offline-task.json'), 'utf8')));
  if (task.digest !== expectedDigest || task.role !== 'review') throw new SafeError('Unexpected offline task');
  return task;
}

async function readCredentials() {
  const raw = await Bun.stdin.text();
  if (Buffer.byteLength(raw, 'utf8') > maxInputBytes) throw new SafeError('Credentials input too large');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new SafeError('Credentials input is not JSON'); }
  const keys = ['key', 'cert', 'node', 'address', 'port'];
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value, k))) {
    throw new SafeError('Credentials must have exactly key, cert, node, address, port');
  }
  const { key, cert, node, address, port } = value as Record<string, unknown>;
  if (typeof key !== 'string' || typeof cert !== 'string' || typeof node !== 'string' ||
      typeof address !== 'string' || !Number.isInteger(port)) {
    throw new SafeError('Invalid credentials field type');
  }
  let nodePin: string;
  try {
    identityPin(cert);
    nodePin = identityPin(node).split('/')[1]!;
  } catch { throw new SafeError('Invalid certificate'); }
  return { host: { bind: { address, port: port as number }, key, cert, ca: [node] }, node, nodePin };
}

// Terminal state of the fixed assignment, or null while still outstanding.
function outcome(db: Database, task: ReturnType<typeof loadTask>): Exclude<Outcome, { state: 'stopped' }> | null {
  return db.transaction(() => {
    if (db.query('SELECT 1 FROM node_refusal WHERE id = ?').get(task.id)) return { state: 'refused' as const };
    const failure = db.query<{ kind: string }, [string]>('SELECT kind FROM node_failure WHERE id = ?').get(task.id);
    if (failure) return { state: 'failed' as const, kind: failure.kind };
    const row = db.query<{ state: string; result: string | null }, [string]>(
      'SELECT state, result FROM node_dispatch WHERE id = ?').get(task.id);
    if (!row) throw new SafeError('Assignment missing from ledger');
    if (row.state !== 'finished' || row.result === null) return null;
    try {
      // The stored result becomes a receipt checked against the original task
      // and the separately supplied digest. Raw output is never reported.
      const receipt = JSON.stringify({ state: 'finished', result: JSON.parse(row.result) });
      const { verdict, summary } = verifyOffline(task, expectedDigest, receipt);
      return { state: 'verified' as const, verdict, summary };
    } catch {
      return { state: 'invalid' as const };
    }
  })();
}

function finish(db: Database, result: Outcome): never {
  db.close();
  emit(process.stdout, result);
  process.exit(exitCodes[result.state]);
}

async function main() {
  const args = Bun.argv.slice(2);
  if (args.length !== 1 || !args[0]) throw new SafeError('Usage: bun pilot-controller.ts DB < credentials.json');

  let task: ReturnType<typeof loadTask>;
  try { task = loadTask(); } catch (e) { fail('task', e); }
  let credentials: Awaited<ReturnType<typeof readCredentials>>;
  try { credentials = await readCredentials(); } catch (e) { fail('input', e); }

  let db: Database;
  try {
    db = new Database(args[0], { create: true });
    initDispatch(db);
    // New assignment or exact replay; a different node pin or task conflicts.
    enqueue(db, credentials.nodePin, task);
  } catch (e) {
    const conflict = e instanceof Error && e.message === 'Conflicting dispatch assignment';
    fail('ledger', conflict ? new SafeError('Ledger is pinned to a different node or task') : e);
  }

  const done = outcome(db, task);
  if (done) finish(db, done);

  let service: Awaited<ReturnType<typeof startService>>;
  try { service = await startService(db, credentials.host, [credentials.node]); } catch (e) {
    db.close();
    fail('listen', e);
  }
  emit(process.stderr, { state: 'listening', port: service.port });

  let stopping = false;
  const stop = async (result: Outcome) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    await service.close().catch(() => {});
    // Pick up a terminal state recorded by a session that drained during close.
    if (result.state === 'stopped') {
      const assignment = db.query<{ state: 'queued' | 'pending' }, [string]>(
        'SELECT state FROM node_dispatch WHERE id = ?').get(task.id)?.state ?? 'pending';
      result = outcome(db, task) ?? { state: 'stopped', assignment };
    }
    finish(db, result);
  };
  const timer = setInterval(() => {
    if (stopping) return;
    let result: Outcome | null;
    try { result = outcome(db, task); } catch { result = null; }
    if (result) void stop(result);
  }, pollMs);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => void stop({ state: 'stopped', assignment: 'pending' }));
  }
}

if (import.meta.main) main().catch(e => fail('usage', e));
