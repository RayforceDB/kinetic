import type { Database } from 'bun:sqlite';
import { createPublicKey, randomBytes } from 'node:crypto';

const lifetimeMs = 10 * 60 * 1000;
const bodyLimit = 4096;
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};
const form = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Pair a device</title>
<h1>Pair a device</h1>
<form method="post" action="/pair">
  <label for="code">Code shown on your device</label>
  <input id="code" name="code" autocomplete="off" spellcheck="false" maxlength="16" required>
  <button type="submit">Approve pairing</button>
</form>
</html>`;

function reply(body: string, status = 200, extra?: Record<string, string>) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers, ...extra },
  });
}

function mediaType(req: Request) {
  return req.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
}

async function readBody(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const bytes = new Uint8Array(bodyLimit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
      if (length + value.byteLength > bodyLimit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

function parseJSON(body: string | null): Record<string, unknown> | null {
  if (body === null) return null;
  try {
    const data: unknown = JSON.parse(body);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function publicKey(value: unknown): string | null {
  // Ed25519 SPKI is exactly 44 DER bytes. Require its canonical base64 encoding.
  if (typeof value !== 'string' || value.length !== 60) return null;
  const der = Buffer.from(value, 'base64');
  if (der.length !== 44 || der.toString('base64') !== value) return null;
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(der)) {
      return value;
    }
  } catch {
    return null;
  }
  return null;
}

function displayCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim();
  return /^[a-fA-F0-9]{16}$/.test(code) ? code.toUpperCase() : null;
}

export function pairing(db: Database): (req: Request, operator: boolean) => Promise<Response> {
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_pair_requests (
      code TEXT PRIMARY KEY NOT NULL,
      public_key TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1))
    );
    CREATE INDEX IF NOT EXISTS device_pair_requests_expiry ON device_pair_requests (expires_at);
    CREATE TABLE IF NOT EXISTS device_pair_keys (
      public_key TEXT PRIMARY KEY NOT NULL
    );
  `);

  const deleteExpired = db.query('DELETE FROM device_pair_requests WHERE expires_at <= ?');
  const addRequest = db.query(`
    INSERT INTO device_pair_requests (code, public_key, expires_at) VALUES (?, ?, ?)
    ON CONFLICT (code) DO NOTHING
  `);
  const getRequest = db.query<{ expires_at: number; approved: number }, [string, string]>(`
    SELECT expires_at, approved FROM device_pair_requests WHERE code = ? AND public_key = ?
  `);
  const approveRequest = db.query<{ public_key: string }, [string, number]>(`
    UPDATE device_pair_requests SET approved = 1
    WHERE code = ? AND expires_at > ? AND approved = 0
    RETURNING public_key
  `);
  const addKey = db.query('INSERT INTO device_pair_keys (public_key) VALUES (?) ON CONFLICT (public_key) DO NOTHING');

  const issue = db.transaction((key: string) => {
    const now = Date.now();
    deleteExpired.run(now);
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomBytes(8).toString('hex').toUpperCase();
      if (addRequest.run(code, key, now + lifetimeMs).changes === 1) return code;
    }
    return null;
  });
  const approve = db.transaction((code: string) => {
    const row = approveRequest.get(code, Date.now());
    if (!row) return false;
    addKey.run(row.public_key);
    return true;
  });

  return async (req, operator) => {
    const url = new URL(req.url);
    if (url.protocol !== 'https:') return reply('HTTPS required', 403);

    if (url.pathname === '/pair') {
      if (req.method !== 'GET' && req.method !== 'POST') {
        return reply('Method not allowed', 405, { Allow: 'GET, POST' });
      }
      if (!operator) return reply('Operator access required', 403);
      if (req.method === 'GET') return reply(form, 200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.headers.get('origin') !== url.origin) return reply('Same-origin confirmation required', 403);
      if (mediaType(req) !== 'application/x-www-form-urlencoded') return reply('Expected form data', 415);

      const body = await readBody(req);
      const codes = body === null ? [] : new URLSearchParams(body).getAll('code');
      const code = codes.length === 1 ? displayCode(codes[0]) : null;
      if (!code) return reply('Invalid pairing code', 400);
      return approve.immediate(code) ? reply('Pairing approved') : reply('Pairing code unavailable', 404);
    }

    if (url.pathname !== '/pair/request' && url.pathname !== '/pair/status') return reply('Not found', 404);
    if (req.method !== 'POST') return reply('Method not allowed', 405, { Allow: 'POST' });
    if (mediaType(req) !== 'application/json') return reply('Expected JSON', 415);

    const data = parseJSON(await readBody(req));
    const key = publicKey(data?.publicKey);
    if (!data || !key) return reply('Invalid pairing payload', 400);
    if (url.pathname === '/pair/request') {
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      if (!name || name.length > 100) return reply('Invalid device name', 400);
      const code = issue.immediate(key);
      return code ? Response.json({ code }, { headers }) : reply('Pairing code unavailable', 503);
    }

    const code = displayCode(data.code);
    if (!code) return reply('Invalid pairing code', 400);
    const row = getRequest.get(code, key);
    const state = !row || row.expires_at <= Date.now() ? 'expired' : row.approved ? 'approved' : 'pending';
    return Response.json({ state }, { headers });
  };
}
