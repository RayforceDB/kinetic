import type { AddressInfo, Socket } from 'node:net';
import { createServer } from 'node:tls';
import type { Database } from 'bun:sqlite';
import { endpoint } from './endpoint';
import { handlePull } from './node-pull';
import { identityPin } from './tls-attempt';
import type { Credentials } from './tls-coordinator';

const loopback = '127.0.0.1';
const connectionTimeoutMs = 5000;

type Connection = { socket: Socket; deadline: number; cleanup: () => void };

function connectionKey(socket: Socket): string | undefined {
  const { remoteAddress, remotePort } = socket;
  if (remoteAddress === undefined || remotePort === undefined) return undefined;
  return `${remoteAddress}:${remotePort}`;
}

export async function startService(
  db: Database, host: Credentials & { fixedDigest?: string }, nodeCerts: string[],
): Promise<{ port: number; close: () => Promise<void> }> {
  const { bind, key, cert, ca, fixedDigest } = host;
  const { address, port } = endpoint(bind === undefined ? { address: loopback, port: 0 } : bind, true);
  const pins = new Set(nodeCerts.map(nodeCert => identityPin(nodeCert)));
  const connections = new Map<string, Connection>();
  const sessions = new Set<Promise<void>>();
  let closing = false;
  let closed: Promise<void> | undefined;

  const server = createServer({ key, cert, ca, requestCert: true, rejectUnauthorized: true }, socket => {
    const peer = connectionKey(socket);
    const connection = peer === undefined ? undefined : connections.get(peer);
    if (closing || !connection || !socket.authorized) {
      socket.destroy();
      return;
    }

    if (socket !== connection.socket) socket.once('close', connection.cleanup);
    connection.socket = socket;
    const expired = () => closing || performance.now() >= connection.deadline;
    if (expired()) {
      socket.destroy();
      return;
    }

    const session = handlePull(db, socket, socket.getPeerCertificate().raw, pins, expired, fixedDigest)
      .then(() => {
        socket.end();
        socket.resume();
      })
      .catch(() => { socket.destroy(); })
      .finally(() => { sessions.delete(session); });
    sessions.add(session);
  });

  server.on('connection', socket => {
    const peer = connectionKey(socket);
    if (closing || peer === undefined) {
      socket.destroy();
      return;
    }

    // The peer address and port identify the connection across TLS wrapping.
    const cleanup = () => {
      clearTimeout(timer);
      if (connections.get(peer) === connection) connections.delete(peer);
    };
    const connection: Connection = { socket, deadline: performance.now() + connectionTimeoutMs, cleanup };
    const timer = setTimeout(() => connection.socket.destroy(), connectionTimeoutMs);
    connections.set(peer, connection);
    socket.on('error', () => {});
    socket.once('close', cleanup);
  });

  const ready = Promise.withResolvers<void>();
  server.on('error', ready.reject);
  server.listen(port, address, ready.resolve);
  await ready.promise;

  function close(): Promise<void> {
    if (closed) return closed;
    closing = true;
    const stopped = new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    for (const { socket } of connections.values()) socket.destroy();
    closed = stopped.then(async () => { await Promise.all(sessions); });
    return closed;
  }

  return { port: (server.address() as AddressInfo).port, close };
}
