import { generateClaimed } from "./role-generation";
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { connect, type TLSSocket } from 'node:tls';
import type { Database } from 'bun:sqlite';
import { pullTarget } from './pull-target';
import { nextDispatch, recordFailure, recordRefusal, recordResult } from './node-dispatch';
import { availability, type Availability } from './node-policy';
import { recordPoll } from './panel-data';
import { checkResult, checkTask } from './role-packet';
import { admitRole, isRefused, roleFailure, recoverRole } from './role-slots';
import { identityPin } from './tls-attempt';
import { listen, type Credentials } from './tls-coordinator';

type Task = ReturnType<typeof checkTask>;
type Local = {
  key: string;
  cert: string;
  controller: string;
  accept: (task: Task) => boolean;
  address?: string;
  fixedDigest?: string;
  signal?: AbortSignal;
};
type Status = "failed" | 'refused' | 'idle' | 'pending' | 'finished';

const loopback = '127.0.0.1';
const provider = 'claude';
// Allow up to six JSON bytes per role packet text byte, plus the envelope.
const maxFrameBytes = 416 * 1024;
const visitTimeoutMs = 3000;

function frame(value: unknown): string {
  const line = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(line) > maxFrameBytes) throw Error('Pull frame too large');
  return line;
}

function receiveFrame(socket: TLSSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed || socket.readableEnded) return reject(Error('Pull connection closed'));
    const chunks: Buffer[] = [];
    let bytes = 0;

    function cleanup() {
      socket.pause();
      socket.off('data', read);
      socket.off('end', closed);
      socket.off('close', closed);
      socket.off('error', failed);
    }

    function failed(error: Error) {
      cleanup();
      reject(error);
    }

    function closed() {
      failed(Error('Pull connection closed'));
    }

    function read(chunk: Buffer) {
      bytes += chunk.length;
      if (bytes > maxFrameBytes) return failed(Error('Pull frame too large'));
      const newline = chunk.indexOf(10);
      if (newline === -1) {
        chunks.push(chunk);
        return;
      }
      if (newline !== chunk.length - 1) return failed(Error('Invalid pull frame'));

      cleanup();
      chunks.push(chunk.subarray(0, newline));
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
          .decode(Buffer.concat(chunks, bytes - 1));
        resolve(JSON.parse(text));
      } catch {
        reject(Error('Invalid pull frame'));
      }
    }

    socket.once('end', closed);
    socket.once('close', closed);
    socket.once('error', failed);
    socket.on('data', read);
    socket.resume();
  });
}

function send(socket: TLSSocket, value: unknown): Promise<void> {
  const line = frame(value);
  return new Promise((resolve, reject) => {
    socket.write(line, error => error ? reject(error) : resolve());
  });
}

function hasFields<K extends string>(value: unknown, ...keys: K[]): value is Record<K, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function readPoll(poll: unknown): { available: boolean; slots: Availability | null } {
  if (hasFields(poll, 'available') && typeof poll.available === 'boolean') {
    return { available: poll.available, slots: null };
  }
  if (hasFields(poll, 'provider', 'limit', 'held', 'available')) {
    const { provider: reportedProvider, limit, held, available } = poll;
    if (reportedProvider === provider &&
        typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0 && limit <= 64 &&
        typeof held === 'number' && Number.isSafeInteger(held) && held >= 0 &&
        available === Math.max(0, limit - held)) {
      return { available: available > 0, slots: { provider, limit, held, available } };
    }
  }
  throw Error('Invalid pull poll');
}

export async function servePull(
  db: Database, host: Credentials, nodeCert: string,
): Promise<{ port: number; done: Promise<Status> }> {
  const { bind, key, cert, ca } = host;
  if (bind !== undefined && bind.address !== loopback) throw Error('Pull listener requires loopback');
  const pins = new Set([identityPin(nodeCert)]);
  return listen<Status>({ bind, key, cert, ca }, (socket, peer, expired) =>
    handlePull(db, socket, peer, pins, expired));
}

export async function handlePull(
  db: Database, socket: TLSSocket, peer: Buffer, pins: ReadonlySet<string>, expired: () => boolean,
  fixedDigest?: string,
): Promise<Status> {
  // Reads and writes report errors through their promises. Also cover errors
  // emitted between those operations.
  socket.on('error', () => {});
  const pin = identityPin(peer);
  if (!pins.has(pin)) throw Error('Unexpected pull node');
  const nodePin = pin.split('/')[1]!;
  const { available, slots } = readPoll(await receiveFrame(socket));
  if (expired()) throw Error('Pull deadline');

  recordPoll(db, nodePin, slots);
  const dispatch = nextDispatch(db, nodePin, available, fixedDigest);
  if (dispatch === null) {
    await send(socket, { op: 'idle' });
    return 'idle';
  }

  await send(socket, dispatch);
  const reply = await receiveFrame(socket);
  if (expired()) throw Error('Pull deadline');
  if (hasFields(reply, "failed", "kind") && reply.failed === dispatch.task.digest &&
      (reply.kind === "exited" || reply.kind === "not-started")) {
    recordFailure(db, nodePin, dispatch.task.id, dispatch.task.digest, reply.kind);
    return "failed";
  }
  if (hasFields(reply, 'refused') && reply.refused === dispatch.task.digest) {
    recordRefusal(db, nodePin, dispatch.task.id, dispatch.task.digest);
    return 'refused';
  }
  if (hasFields(reply, 'pending') && reply.pending === dispatch.task.digest) return 'pending';

  recordResult(db, nodePin, checkResult(dispatch.task, reply));
  return 'finished';
}

export async function visitPull(
  db: Database, local: Local, port: number, generate: (task: Task) => Promise<string>,
): Promise<void> {
  const { key, cert, controller, accept, address = loopback, fixedDigest, signal } = local;
  signal?.throwIfAborted();
  const target = pullTarget({ address, port });
  const pin = identityPin(controller);
  const socket = connect({
    ...target, key, cert, ca: controller,
    rejectUnauthorized: true,
  });
  const timer = setTimeout(() => socket.destroy(Error('Pull connection deadline')), visitTimeoutMs);

  let work: Promise<void> | undefined;
  try {
    // Keeping the close waiter also covers socket errors between operations.
    await Promise.race([
      once(socket, 'secureConnect'),
      once(socket, 'close').then(() => { throw Error('Pull connection closed'); }),
    ]);
    if (!socket.authorized || identityPin(socket.getPeerCertificate().raw) !== pin) {
      throw Error('Unexpected pull controller');
    }

    signal?.throwIfAborted();
    const slots = availability(db);
    const available = slots.available > 0;
    await send(socket, slots);
    const request = await receiveFrame(socket);
    if (hasFields(request, 'op') && request.op === 'idle') return;
    if (!hasFields(request, 'op', 'task') || (request.op !== 'run' && request.op !== 'lookup')) {
      throw Error('Invalid pull dispatch');
    }
    const task = checkTask(request.task);
    const { id, digest } = task;
    if (fixedDigest !== undefined && digest !== fixedDigest) throw Error('Pull dispatch outside fixed digest');
    if (request.op === 'run') {
      signal?.throwIfAborted();
      const accepted = available && accept(task);
      // The acceptance callback can abort before the admission transaction.
      signal?.throwIfAborted();
      if (admitRole(db, id, digest, provider, accepted) === 'started') {
        // Start work after the independent commit even if the pending reply fails.
        work = Promise.resolve().then(() => generateClaimed(db, task, () => generate(task)));
        void work.catch(() => {});
      }
    }

    const saved = recoverRole(db, id, digest);
    const refused = !saved && isRefused(db, id, digest, provider);
    if (!saved && !refused) throw Error('No local claim for dispatch');
    if (saved && saved.provider !== provider) throw Error('Unexpected role provider');
    const output = saved?.output ?? null;
    const kind = roleFailure(db, id, digest, provider);
    const reply = kind ? {failed: digest, kind} : refused ? { refused: digest } : output === null ? { pending: digest } : checkResult(task, { id, digest, output });
    const line = frame(reply);
    const sent = finished(socket, { readable: false, cleanup: true });
    socket.end(line);
    socket.resume();
    await sent;
  } catch (error) {
    socket.destroy();
    try {
      await work;
    } catch (failure) {
      throw new AggregateError([error, failure], 'Pull reply and generation failed');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
  await work;
}
