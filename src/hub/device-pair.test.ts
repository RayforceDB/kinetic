import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Rdb } from './rdb';
import { generateKeyPairSync } from 'node:crypto';
import { keyFingerprint, pairing } from './device-pair';

const origin = 'https://pair.example.test';
const key = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const otherKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
let db: Rdb;
let handle: ReturnType<typeof pairing>;

beforeEach(() => {
  db = new Rdb();
  handle = pairing(db);
});
afterEach(() => db.close());

function json(path: string, value: unknown, base = origin) {
  return handle(new Request(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  }), false);
}

function confirm(code: string, operator = true, source: string | null = origin) {
  const headers = new Headers();
  if (source !== null) headers.set('Origin', source);
  return handle(new Request(origin + '/pair', {
    method: 'POST',
    headers,
    body: new URLSearchParams({ code, confirm: '1' }),
  }), operator);
}

async function issue(publicKey = key) {
  const response = await json('/pair/request', { publicKey, name: '<img src=x onerror=alert(1)>' });
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const data = await response.json() as { code: string };
  expect(data).toEqual({ code: expect.stringMatching(/^[A-F0-9]{16}$/) });
  return data.code;
}

async function status(code: string, publicKey = key) {
  const response = await json('/pair/status', { code, publicKey });
  expect(response.status).toBe(200);
  return response.json();
}

test('operator form is static and approval is authenticated, same-origin, and single-use', async () => {
  const code = await issue();
  expect(await status(code)).toEqual({ state: 'pending' });
  expect(await status(code, otherKey)).toEqual({ state: 'expired' });
  expect((await handle(new Request(origin + '/pair'), false)).status).toBe(403);

  const form = await handle(new Request(origin + '/pair'), true);
  expect(form.status).toBe(200);
  expect(form.headers.get('Content-Type')).toContain('text/html');
  expect(form.headers.get('Content-Security-Policy')).toContain("form-action 'self'");
  const html = await form.text();
  expect(html).toContain('name="code"');
  expect(html).not.toContain('<img');
  expect(html).not.toContain(code);
  expect(html).not.toContain(key);

  expect((await confirm(code, false)).status).toBe(403);
  for (const source of [null, 'null', 'https://other.example.test', origin + ':8443']) {
    expect((await confirm(code, true, source)).status).toBe(403);
  }
  expect(await status(code)).toEqual({ state: 'pending' });
  expect(db.find('device_pair_keys', {}, { cols: ['public_key'] })).toEqual([]);

  const responses = await Promise.all([confirm(code.toLowerCase()), confirm(code)]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 404]);
  expect(await status(code)).toEqual({ state: 'approved' });
  expect(await status(code, otherKey)).toEqual({ state: 'expired' });
  expect(db.find('device_pair_keys', {}, { cols: ['public_key'] })).toEqual([{ public_key: key }]);

  handle = pairing(db);
  const secondCode = await issue();
  expect((await confirm(secondCode)).status).toBe(200);
  expect(db.find('device_pair_keys', {}, { cols: ['public_key'] })).toEqual([{ public_key: key }]);
});

test('requests expire at the deadline while previously approved keys persist', async () => {
  const before = Date.now();
  const code = await issue();
  const { expires_at } = db.get<{ expires_at: number }>('device_pair_requests', { code }, { cols: ['expires_at'] })!;
  expect(expires_at).toBeGreaterThanOrEqual(before + 600_000);
  expect(expires_at).toBeLessThanOrEqual(Date.now() + 600_000);

  const approvedCode = await issue(otherKey);
  expect((await confirm(approvedCode)).status).toBe(200);
  db.update('device_pair_requests', { code }, { expires_at: Date.now() });
  db.update('device_pair_requests', { code: approvedCode }, { expires_at: Date.now() - 1 });

  expect(await status(code)).toEqual({ state: 'expired' });
  // Approval outlives the request, so a device that was offline can still finish pairing.
  expect(await status(approvedCode, otherKey)).toEqual({ state: 'approved' });
  expect((await confirm(code)).status).toBe(404);
  expect(db.find('device_pair_keys', {}, { cols: ['public_key'] })).toEqual([{ public_key: otherKey }]);
  const activeCode = await issue();
  expect(db.find('device_pair_requests', {}, { cols: ['code'] })).toEqual([{ code: activeCode }]);
});

test('a failed key write rolls back approval so the operator can retry', async () => {
  const code = await issue();
  const upsert = db.upsert;
  db.upsert = () => { throw new Error('fixture write failure'); };
  await expect(confirm(code)).rejects.toThrow('fixture write failure');
  expect(await status(code)).toEqual({ state: 'pending' });
  db.upsert = upsert;
  expect((await confirm(code)).status).toBe(200);
  expect(await status(code)).toEqual({ state: 'approved' });
});

test('only well-formed HTTPS requests can issue or check codes', async () => {
  expect((await json('/pair/request', { publicKey: key, name: 'Device' }, 'http://pair.example.test')).status).toBe(403);
  const x25519 = generateKeyPairSync('x25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  for (const publicKey of [x25519, key.slice(0, -1), 'invalid', null]) {
    expect((await json('/pair/request', { publicKey, name: 'Device' })).status).toBe(400);
  }
  for (const name of ['', '   ', null, 'x'.repeat(5000)]) {
    expect((await json('/pair/request', { publicKey: key, name })).status).toBe(400);
  }
  expect((await json('/pair/status', { code: 'invalid', publicKey: key })).status).toBe(400);
  expect(await status('0000000000000000')).toEqual({ state: 'expired' });
  expect((await handle(new Request(origin + '/pair/request'), false)).status).toBe(405);
  expect((await handle(new Request(origin + '/pair/request', { method: 'POST', body: '{}' }), false)).status).toBe(415);
  expect((await handle(new Request(origin + '/pair/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  }), false)).status).toBe(400);
  expect(db.find('device_pair_requests', {}, { cols: ['code'] })).toEqual([]);
});

function review(code: string) {
  return handle(new Request(origin + '/pair', {
    method: 'POST',
    headers: { Origin: origin },
    body: new URLSearchParams({ code }),
  }), true);
}

test('the operator reviews the device name and key fingerprint before approving', async () => {
  const code = await issue();
  const page = await review(code);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
  expect(html).not.toContain('<img');
  expect(html).toContain(keyFingerprint(key).slice(0, 4));
  expect(html).toContain('name="confirm" value="1"');
  // Reviewing approves nothing.
  expect(await status(code)).toEqual({ state: 'pending' });
  expect(db.find('device_pair_keys', {}, { cols: ['public_key'] })).toEqual([]);
  expect((await confirm(code)).status).toBe(200);
  const row = db.get<{ name: string; approved_at: number }>('device_pair_keys', {}, { cols: ['name', 'approved_at'] })!;
  expect(row.name).toBe('<img src=x onerror=alert(1)>');
  expect(Math.abs(row.approved_at - Date.now())).toBeLessThan(5000);
  expect((await review(code)).status).toBe(404);
});

test('each key holds one live request and live requests are capped', async () => {
  const first = await issue();
  const second = await issue();
  expect(await status(first)).toEqual({ state: 'expired' });
  expect(await status(second)).toEqual({ state: 'pending' });
  expect(db.count('device_pair_requests')).toBe(1);
  for (let i = 0; i < 999; i++) db.insert('device_pair_requests', { code: `F${i}`, public_key: 'k', expires_at: Date.now() + 600_000 });
  expect((await json('/pair/request', { publicKey: otherKey, name: 'n' })).status).toBe(503);
  // Replacing an existing key's request stays possible at the cap.
  expect(await status(await issue())).toEqual({ state: 'pending' });
});

test('device names must be printable text', async () => {
  for (const name of ['', ' ', 'a\u0000b', 'tab\there', 'x'.repeat(101)]) {
    expect((await json('/pair/request', { publicKey: key, name })).status).toBe(400);
  }
});
