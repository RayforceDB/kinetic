import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deviceChannel, devicePin } from './device-channel';
import { pairing } from './device-pair';
import { enqueue } from './node-dispatch';
import { pilotTask } from '../shared/pilot-task';
import { enqueueStandalonePilot, verifyStandalonePilot } from './standalone-pilot';
import raw from '../shared/offline-task.json';

const origin = 'https://gateway.invalid';
const task = pilotTask(raw, 'claude');
const { id, digest } = task;
const poll = { op: 'poll', held: 0, limit: 1 };
const review = { verdict: 'changes', summary: 'Fixture review found a portability issue.' };
const output = JSON.stringify(review);

function device() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return {
    key,
    request(body: object) {
      const payload = JSON.stringify({ nonce: randomBytes(16).toString('hex'), time: Date.now(), body });
      const signature = sign(null, Buffer.from('kinetic.node.v1\n' + payload), privateKey).toString('base64');
      return jsonRequest('/node/v1', { key, payload, signature });
    },
  };
}

function jsonRequest(path: string, value: object) {
  return new Request(origin + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
}

async function requestApproval(pair: ReturnType<typeof pairing>, publicKey: string) {
  const response = await pair(jsonRequest('/pair/request', { name: 'Fixture', publicKey }), false);
  expect(response.status).toBe(200);
  const { code } = (await response.json()) as { code: string };
  return async () => {
    const approval = await pair(new Request(origin + '/pair', {
      method: 'POST',
      headers: { Origin: origin },
      body: new URLSearchParams({ code, confirm: '1' }),
    }), true);
    expect(approval.status).toBe(200);
  };
}

async function withLedger(run: (path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'standalone-pilot-'));
  try {
    await run(join(dir, 'gateway.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function command(...args: string[]) {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, 'standalone-pilot.ts'), ...args]);
  return { exit: result.exitCode, json: JSON.parse(result.stdout.toString()) };
}

test('operator admission targets one approved device and a reopened gateway recovers by lookup', () =>
  withLedger(async path => {
    const worker = device();
    const other = device();
    const identity = { id, digest };
    const assignment = { ...identity, nodePin: devicePin(worker.key) };

    expect(command('enqueue', path, worker.key)).toEqual({ exit: 1, json: { state: 'error' } });
    expect(existsSync(path)).toBe(false);

    {
      using db = new Database(path);
      const pair = pairing(db);
      const channel = deviceChannel(db);
      const approve = await requestApproval(pair, worker.key);
      expect(command('verify', path)).toEqual({ exit: 5, json: { ...identity, state: 'missing' } });
      expect(command('enqueue', path, worker.key)).toEqual({ exit: 2, json: { ...identity, state: 'unapproved' } });
      expect(db.query('SELECT id FROM node_dispatch').all()).toEqual([]);
      expect(db.query('SELECT id FROM panel_clock').all()).toEqual([]);
      await approve();
      await (await requestApproval(pair, other.key))();
      expect(command('enqueue', path, worker.key)).toEqual({ exit: 0, json: { ...assignment, state: 'queued' } });
      expect(command('verify', path)).toEqual({ exit: 6, json: { ...assignment, state: 'queued' } });
      expect(enqueueStandalonePilot(db, other.key)).toEqual({ ...identity, state: 'conflict' });
      expect(await (await channel(other.request(poll))).json()).toEqual({ offer: null });
      expect(await (await channel(worker.request(poll))).json()).toEqual({ offer: { op: 'run', task } });
      expect(command('verify', path)).toEqual({ exit: 6, json: { ...assignment, state: 'pending' } });
      // The worker has output but its first delivery never reaches the gateway.
    }

    {
      using db = new Database(path, { create: false });
      const channel = deviceChannel(db);
      expect(enqueueStandalonePilot(db, worker.key)).toEqual({ ...assignment, state: 'existing' });
      expect(await (await channel(worker.request({ ...poll, limit: 0 }))).json())
        .toEqual({ offer: { op: 'lookup', task } });
      const result = { op: 'result', id, digest, output };
      expect((await channel(other.request(result))).status).toBe(403);
      expect(await (await channel(worker.request(result))).json()).toEqual({ accepted: true });
      expect(await (await channel(worker.request(poll))).json()).toEqual({ offer: null });
    }

    expect(command('verify', path)).toEqual({ exit: 0, json: { ...assignment, state: 'verified', ...review } });
    expect(command('enqueue', path, worker.key)).toEqual({ exit: 0, json: { ...assignment, state: 'existing' } });
    expect(command('verify', path)).toEqual({ exit: 0, json: { ...assignment, state: 'verified', ...review } });
  }));

test('a finished receipt with invalid review output stays invalid on disk', () =>
  withLedger(async path => {
    const worker = device();
    {
      using db = new Database(path);
      const channel = deviceChannel(db);
      await (await requestApproval(pairing(db), worker.key))();
      enqueueStandalonePilot(db, worker.key);
      await channel(worker.request(poll));
      const badOutput = '{"verdict":"pass","verdict":"changes","summary":"fixture"}';
      expect(await (await channel(worker.request({ op: 'result', id, digest, output: badOutput }))).json())
        .toEqual({ accepted: true });
      expect(db.query('SELECT state FROM node_dispatch').values()).toEqual([['finished']]);
    }
    expect(command('verify', path)).toEqual({
      exit: 4, json: { id, digest, nodePin: devicePin(worker.key), state: 'invalid' },
    });
  }));

test('verification reports a durable device failure and rejects the other pilot mode', () =>
  withLedger(async path => {
    const worker = device();
    using db = new Database(path);
    const channel = deviceChannel(db);
    await (await requestApproval(pairing(db), worker.key))();
    enqueueStandalonePilot(db, worker.key);
    await channel(worker.request(poll));
    const failure = { op: 'failed', id, digest, failure: 'exited' };
    expect(await (await channel(worker.request(failure))).json()).toEqual({ accepted: true });
    expect(command('verify', path)).toEqual({
      exit: 8, json: { id, digest, nodePin: devicePin(worker.key), state: 'failed', kind: 'exited' },
    });
    expect(await (await channel(worker.request(poll))).json()).toEqual({ offer: null });

    using separate = new Database(join(dirname(path), 'other-mode.db'));
    deviceChannel(separate);
    await (await requestApproval(pairing(separate), worker.key))();
    enqueue(separate, devicePin(worker.key), pilotTask(raw, 'mock'));
    expect(enqueueStandalonePilot(separate, worker.key)).toEqual({ id, digest, state: 'conflict' });
    expect(verifyStandalonePilot(separate)).toEqual({ id, digest, state: 'conflict' });
  }));

test('a clock write failure rolls back admission so the operator can retry', () =>
  withLedger(async path => {
    const worker = device();
    using db = new Database(path);
    deviceChannel(db);
    await (await requestApproval(pairing(db), worker.key))();
    db.run(`
      CREATE TRIGGER reject_pilot_clock BEFORE INSERT ON panel_clock
      BEGIN SELECT RAISE(ABORT, 'fixture clock failure'); END
    `);
    expect(() => enqueueStandalonePilot(db, worker.key)).toThrow('fixture clock failure');
    expect(verifyStandalonePilot(db)).toEqual({ id, digest, state: 'missing' });
    db.run('DROP TRIGGER reject_pilot_clock');
    expect(enqueueStandalonePilot(db, worker.key)).toEqual({
      id, digest, nodePin: devicePin(worker.key), state: 'queued',
    });
    const clock = db.query('SELECT queued_at FROM panel_clock WHERE id = ?').get(id);
    expect(clock).toEqual({ queued_at: expect.any(Number) });
    expect(enqueueStandalonePilot(db, worker.key).state).toBe('existing');
    expect(db.query('SELECT queued_at FROM panel_clock WHERE id = ?').get(id)).toEqual(clock);
  }));
