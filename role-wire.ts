import { generateClaimed } from "./role-generation";
import { Buffer } from 'node:buffer';
import { finished } from 'node:stream/promises';
import { connect, type TLSSocket } from 'node:tls';
import type { Database } from 'bun:sqlite';
import { endpoint } from './endpoint';
import { checkResult, checkTask } from './role-packet';
import { claimRole, roleFailure, recoverRole } from './role-slots';
import { identityPin } from './tls-attempt';
import { listen, type Credentials } from './tls-coordinator';

type Task = ReturnType<typeof checkTask>;
type Result = ReturnType<typeof checkResult>;
type Local = { key: string; cert: string; controller: string; digest: string; provider: 'claude' };

const loopback = '127.0.0.1';
// JSON can expand each text byte to six bytes. Leave room for the packet and envelope fields.
const maxFrameBytes = 416 * 1024;
const visitTimeoutMs = 3000;

function frame(value: unknown) {
  const line = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(line) > maxFrameBytes) throw Error('Role frame too large');
  return line;
}

function receiveFrame(socket: TLSSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;

    function read(chunk: Buffer) {
      bytes += chunk.length;
      const newline = chunk.indexOf(10);
      if (bytes <= maxFrameBytes && newline === -1) {
        chunks.push(chunk);
        return;
      }

      socket.off('data', read);
      socket.pause();
      if (bytes > maxFrameBytes) return reject(Error('Role frame too large'));
      if (newline !== chunk.length - 1) return reject(Error('Invalid role frame'));

      chunks.push(chunk.subarray(0, newline));
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
          .decode(Buffer.concat(chunks, bytes - 1));
        resolve(JSON.parse(text));
      } catch {
        reject(Error('Invalid role frame'));
      }
    }

    socket.once('error', reject);
    socket.once('close', () => {
      socket.off('data', read);
      reject(Error('Role connection closed'));
    });
    socket.on('data', read);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function offerRole(
  host: Credentials, nodeCert: string, input: Task, op: 'run' | 'lookup',
): Promise<{ port: number; done: Promise<Result | null> }> {
  if (host.bind !== undefined && host.bind.address !== loopback) throw Error('Role listener requires loopback');
  if (op !== 'run' && op !== 'lookup') throw Error('Invalid role operation');
  const task = checkTask(input);
  const pin = identityPin(nodeCert);
  const request = frame({ op, task });

  return listen(host, async (socket, peer) => {
    if (identityPin(peer) !== pin) throw Error('Unexpected role node');
    const reply = receiveFrame(socket);
    socket.write(request);
    const answer = await reply;
    if (isRecord(answer) && Object.keys(answer).length === 1 &&
        Object.hasOwn(answer, 'pending') && answer.pending === task.digest) return null;
    return checkResult(task, answer);
  });
}

export async function visitRole(
  db: Database, local: Local, port: number, generate: (task: Task) => Promise<string>,
): Promise<void> {
  const { key, cert, controller, digest, provider } = local;
  if (provider !== 'claude' || typeof digest !== 'string' || digest.length !== 64 || /[^a-f0-9]/.test(digest)) {
    throw Error('Invalid local role assignment');
  }
  const target = endpoint({ address: loopback, port });
  const pin = identityPin(controller);
  const socket = connect({
    host: target.address, port: target.port, key, cert, ca: controller,
    servername: 'localhost', rejectUnauthorized: true,
  });
  const timer = setTimeout(() => socket.destroy(Error('Role connection deadline')), visitTimeoutMs);
  socket.once('close', () => clearTimeout(timer));

  // Once a run claim is durable, generation starts exactly once whether or not the
  // pending reply reaches the controller. A failed reply never frees the slot.
  let work: Promise<{ error?: unknown }> | undefined;
  try {
    const request = await receiveFrame(socket);
    if (!socket.authorized || identityPin(socket.getPeerCertificate().raw) !== pin) {
      throw Error('Unexpected role controller');
    }
    if (!isRecord(request) || Object.keys(request).length !== 2 ||
        !Object.hasOwn(request, 'op') || !Object.hasOwn(request, 'task') ||
        (request.op !== 'run' && request.op !== 'lookup')) throw Error('Invalid role request');
    const task = checkTask(request.task);
    if (task.digest !== digest) throw Error('Unexpected role task');

    const { id } = task;
    if (request.op === 'run' && claimRole(db, id, digest, provider)) {
      work = Promise.resolve().then(() => generateClaimed(db, task, () => generate(task)))
        .then(() => ({}), error => ({ error }));
    }
    const saved = recoverRole(db, id, digest);
    if (!saved || saved.provider !== provider) throw Error('No matching role receipt');
    const failure = roleFailure(db, id, digest, provider);
    if (failure) throw Error(`Role generation failed: ${failure}`);
    const response = saved.output === null
      ? { pending: digest }
      : checkResult(task, { id, digest, output: saved.output });
    const reply = frame(response);
    const sent = finished(socket, { readable: false, cleanup: true });
    socket.end(reply);
    socket.resume();
    await sent;
  } catch (error) {
    socket.destroy();
    if (!work) throw error;
    // The controller's view is uncertain: recover by lookup, never by another launch.
    const { error: failed } = await work;
    if (failed !== undefined) throw AggregateError([error, failed], 'Role reply and generation failed');
    throw error;
  }

  if (work) {
    const { error } = await work;
    if (error !== undefined) throw error;
  }
}
