import { gt, le, type Rdb } from './rdb';
import { createHash, createPublicKey, randomBytes } from 'node:crypto';
import { mediaType, readText } from './http';

const lifetimeMs = 10 * 60 * 1000;
const bodyLimit = 4096;
// Live (unexpired, unapproved) requests across all keys. Each key holds at most one.
const liveLimit = 1000;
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

const escape = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
// The same SHA-256 of the SPKI key that identifies the device everywhere else.
export const keyFingerprint = (key: string) =>
  createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex');

function review(code: string, name: string, key: string, expires: number) {
  const pin = keyFingerprint(key);
  const minutes = Math.max(1, Math.ceil((expires - Date.now()) / 60000));
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Confirm device</title>
<h1>Confirm device</h1>
<p>Approve only a device you are setting up yourself.</p>
<dl>
  <dt>Device name</dt><dd>${escape(name)}</dd>
  <dt>Key fingerprint</dt><dd><code>${pin.slice(0, 16).match(/..../g)!.join(' ')}</code></dd>
  <dt>Code expires</dt><dd>in ${minutes} min</dd>
</dl>
<form method="post" action="/pair">
  <input type="hidden" name="code" value="${escape(code)}">
  <input type="hidden" name="confirm" value="1">
  <button type="submit">Approve this device</button>
</form>
</html>`;
}

function reply(body: string, status = 200, extra?: Record<string, string>) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers, ...extra },
  });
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

export function pairing(db: Rdb): (req: Request, operator: boolean) => Promise<Response> {
  const live = () => db.count('device_pair_requests', { approved: 0 });
  const findRequest = (code: string, now: number) =>
    db.get<{ public_key: string; name: string | null; expires_at: number }>('device_pair_requests',
      { code, expires_at: gt(now), approved: 0 }, { cols: ['public_key', 'name', 'expires_at'] });
  const isApproved = (key: string) => db.exists('device_pair_keys', { public_key: key });
  const getRequest = (code: string, key: string) =>
    db.get<{ expires_at: number; approved: number }>('device_pair_requests', { code, public_key: key }, { cols: ['expires_at', 'approved'] });

  const issue = (key: string, name: string) => db.tx(() => {
    const now = Date.now();
    db.delete('device_pair_requests', { expires_at: le(now) });
    // A new request replaces the key's earlier one, so one key holds one code.
    db.delete('device_pair_requests', { public_key: key, approved: 0 });
    if (live() >= liveLimit) return null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomBytes(8).toString('hex').toUpperCase();
      if (db.insert('device_pair_requests', { code, public_key: key, expires_at: now + lifetimeMs, name }, { or: 'ignore' }).changes === 1) return code;
    }
    return null;
  });
  const approve = (code: string) => db.tx(() => {
    const row = findRequest(code, Date.now());
    if (!row) return false;
    db.update('device_pair_requests', { code }, { approved: 1 });
    db.upsert('device_pair_keys', { public_key: row.public_key, name: row.name, approved_at: Date.now() }, ['name', 'approved_at']);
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

      const body = await readText(req, bodyLimit);
      const codes = body === null ? [] : new URLSearchParams(body).getAll('code');
      const code = codes.length === 1 ? displayCode(codes[0]) : null;
      if (!code) return reply('Invalid pairing code', 400);
      // First show what is being approved; only an explicit confirmation approves.
      if (new URLSearchParams(body!).get('confirm') !== '1') {
        const row = findRequest(code, Date.now());
        if (!row) return reply('Pairing code unavailable', 404);
        return reply(review(code, row.name ?? 'unnamed device', row.public_key, row.expires_at), 200,
          { 'Content-Type': 'text/html; charset=utf-8' });
      }
      return approve(code) ? reply('Pairing approved') : reply('Pairing code unavailable', 404);
    }

    if (url.pathname !== '/pair/request' && url.pathname !== '/pair/status') return reply('Not found', 404);
    if (req.method !== 'POST') return reply('Method not allowed', 405, { Allow: 'POST' });
    if (mediaType(req) !== 'application/json') return reply('Expected JSON', 415);

    const data = parseJSON(await readText(req, bodyLimit));
    const key = publicKey(data?.publicKey);
    if (!data || !key) return reply('Invalid pairing payload', 400);
    if (url.pathname === '/pair/request') {
      const name = typeof data.name === 'string' ? data.name.trim() : '';
      if (!name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) return reply('Invalid device name', 400);
      const code = issue(key, name);
      return code ? Response.json({ code }, { headers }) : reply('Pairing code unavailable', 503);
    }

    const code = displayCode(data.code);
    if (!code) return reply('Invalid pairing code', 400);
    const row = getRequest(code, key);
    // An approved key stays approved after its request lapses, so a device
    // that was offline at approval time can still finish pairing.
    const state = isApproved(key) ? 'approved'
      : !row || row.expires_at <= Date.now() ? 'expired' : row.approved ? 'approved' : 'pending';
    return Response.json({ state }, { headers });
  };
}
