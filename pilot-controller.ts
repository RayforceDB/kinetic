import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addAbortSignal } from 'node:stream';
import { startService } from './node-service';
import { enqueue, initDispatch } from './node-dispatch';
import { verifyOffline } from './offline-result';
import { pilotTask } from './pilot-task';
import { identityPin } from './tls-attempt';

// Pilot controller for the single fixed offline-task.json review.
//
//   bun pilot-controller.ts DB [--mock | --claude] < credentials.json
//
// stdin: {"key","cert","node","address","port"} — the controller's ephemeral
// TLS key and certificate, the one enrolled node certificate, and the listener
// endpoint (loopback or RFC 1918 IPv4; port 0 picks a free port). Credentials
// are read only from stdin, never written, logged or echoed. Input is read as
// a stream and rejected as soon as it exceeds 64 KiB, without waiting for EOF.
//
// stderr: one line {"state":"listening","port":N} once the listener is up.
// stdout: exactly one JSON line with the outcome:
//   {"state":"verified","mode","verdict","summary"}  verifyOffline accepted the result
//   {"state":"refused"} | {"state":"failed","kind"}  terminal node report
//   {"state":"invalid"}  a stored result failed offline verification
//   {"state":"stopped","assignment":"queued"|"pending"}  SIGINT/SIGTERM first
//   {"state":"stopped"}  SIGINT/SIGTERM before the ledger was opened
//   {"state":"unresolved","assignment":"queued"|"pending"}  no terminal report
//       within 60s of listening
//   {"state":"error","stage"[,"message"]}
// Exit codes:
//   0 verified   2 refused   3 failed   4 invalid   5 stopped   6 unresolved
//   1 error
//
// The assignment is pinned to the node's public-key pin in DB. Reopening the
// same DB never grants a second run: a pending assignment is offered only as a
// lookup, and a terminal one is reported without listening. Neither stopped
// nor unresolved retries, resets or releases the assignment, and neither is
// evidence that the node stopped working on it.

// Supplied separately from the task file (OFFLINE.md); the file must match it.
let mode: 'mock' | 'claude' = 'mock';
const maxInputBytes = 64 * 1024;
const pollMs = 50;
const resultWindowMs = 60_000;

type Assignment = 'queued' | 'pending';

type Outcome =
  | { state: 'verified'; mode: 'mock' | 'claude'; verdict: string; summary: string }
  | { state: 'refused' }
  | { state: 'failed'; kind: string }
  | { state: 'invalid' }
  | { state: 'stopped' | 'unresolved'; assignment: Assignment };

type Terminal = Exclude<Outcome, { state: 'stopped' | 'unresolved' }>;

const exitCodes = { verified: 0, refused: 2, failed: 3, invalid: 4, stopped: 5, unresolved: 6 } as const;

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
  return pilotTask(JSON.parse(readFileSync(join(import.meta.dir, 'offline-task.json'), 'utf8')), mode);
}

async function readInput(signal: AbortSignal): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of addAbortSignal(signal, process.stdin)) {
    bytes += chunk.length;
    if (bytes > maxInputBytes) throw new SafeError('Credentials input too large');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
  } catch { throw new SafeError('Credentials input is not UTF-8'); }
}

async function readCredentials(signal: AbortSignal) {
  const raw = await readInput(signal);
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
function outcome(db: Database, task: ReturnType<typeof loadTask>): Terminal | null {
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
      const { verdict, summary } = verifyOffline(task, task.digest, receipt);
      return { state: 'verified' as const, mode, verdict, summary };
    } catch {
      return { state: 'invalid' as const };
    }
  })();
}

// Read-only view of an outstanding assignment; never changes the row.
function assignment(db: Database, task: ReturnType<typeof loadTask>): Assignment {
  return db.query<{ state: Assignment }, [string]>(
    'SELECT state FROM node_dispatch WHERE id = ?').get(task.id)?.state ?? 'pending';
}

function finish(db: Database, result: Outcome): never {
  db.close();
  emit(process.stdout, result);
  process.exit(exitCodes[result.state]);
}

async function main() {
  // Signals are handled from startup so a stop during bootstrap or listener
  // setup is reported instead of killing the process silently.
  const abort = new AbortController();
  let onSignal = () => abort.abort();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => onSignal());

  const args = Bun.argv.slice(2);
  if (!args[0] || args.length > 2 || !['--mock','--claude'].includes(args[1] ?? '--mock')) throw new SafeError('Usage: bun pilot-controller.ts DB [--mock | --claude]');
  mode = args[1] === '--claude' ? 'claude' : 'mock';

  const stoppedBeforeLedger = (): never => {
    emit(process.stdout, { state: 'stopped' });
    process.exit(exitCodes.stopped);
  };
  let task: ReturnType<typeof loadTask>;
  try { task = loadTask(); } catch (e) { fail('task', e); }
  let credentials: Awaited<ReturnType<typeof readCredentials>>;
  try { credentials = await readCredentials(abort.signal); } catch (e) {
    if (abort.signal.aborted) stoppedBeforeLedger();
    fail('input', e);
  }
  if (abort.signal.aborted) stoppedBeforeLedger();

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

  // The service only offers work matching this digest; enforced in
  // startService. Passed as a variable so the field is accepted before
  // Credentials declares it.
  const host = { ...credentials.host, fixedDigest: task.digest };
  let service: Awaited<ReturnType<typeof startService>>;
  try { service = await startService(db, host, [credentials.node]); } catch (e) {
    if (abort.signal.aborted) finish(db, { state: 'stopped', assignment: assignment(db, task) });
    db.close();
    fail('listen', e);
  }

  let stopping = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const stop = async (state: 'stopped' | 'unresolved' | Terminal) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    clearTimeout(deadline);
    await service.close().catch(() => {});
    // Pick up a terminal state recorded by a session that drained during close.
    const result = typeof state === 'string'
      ? outcome(db, task) ?? { state, assignment: assignment(db, task) }
      : state;
    finish(db, result);
  };
  onSignal = () => void stop('stopped');
  if (abort.signal.aborted) return void stop('stopped');

  emit(process.stderr, { state: 'listening', port: service.port });
  timer = setInterval(() => {
    if (stopping) return;
    let result: Terminal | null;
    try { result = outcome(db, task); } catch { result = null; }
    if (result) void stop(result);
  }, pollMs);
  // One bounded window per invocation, with no retry: the ledger row is left
  // exactly as the node last reported it.
  deadline = setTimeout(() => void stop('unresolved'), resultWindowMs);
}

if (import.meta.main) main().catch(e => fail('usage', e));
