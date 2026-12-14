import {afterEach, beforeEach, expect, test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {generateKeyPairSync} from 'node:crypto';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deviceChannel, devicePin} from './device-channel';
import {pairing} from './device-pair';
import {nextDispatch, recordRefusal, recordResult} from './node-dispatch';
import {main} from './project-cli';
import {publicPacket} from './project-source';

// Fixture-only: global fetch is replaced so no request leaves the process.
const repo = 'RayforceDB/example', base = 'a'.repeat(40), head = 'b'.repeat(40);
const diff = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n';
const pr = {number: 5, state: 'open', draft: false, changed_files: 1, additions: 1, deletions: 1,
  base: {sha: base, repo: {full_name: repo, private: false}}, head: {sha: head, repo: {private: false}}};
const realFetch = globalThis.fetch;
let urls: string[] = [], dir = '', db = '', fixture = {pr: pr as object, diff, fail: false};

function key() {
  return generateKeyPairSync('ed25519').publicKey.export({type: 'spki', format: 'der'}).toString('base64');
}
function sel(role = 'review', round = 1) {
  return [`--repo=${repo}`, '--pr=5', `--base=${base}`, `--head=${head}`, `--role=${role}`, `--round=${round}`];
}
async function run(...args: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await main(args, {out: l => out.push(l), err: l => err.push(l)});
  return {code, json: args[0] !== 'help' && out.length ? JSON.parse(out[0]) : null, out: out.join('\n'), err: err.join('\n')};
}
function rows() {
  using d = new Database(db, {readonly: true});
  return d.query('SELECT id, node_pin, state FROM node_dispatch').all();
}

beforeEach(() => {
  urls = []; fixture = {pr, diff, fail: false};
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    if (!url.startsWith('https://api.github.com/repos/')) throw Error('unexpected host');
    if (fixture.fail) return new Response('down', {status: 503});
    return new Response(url.includes('/compare/') ? fixture.diff : JSON.stringify(fixture.pr));
  }) as typeof fetch;
  dir = mkdtempSync(join(tmpdir(), 'project-cli-'));
  db = join(dir, 'gateway.db');
  using d = new Database(db);
  pairing(d); deviceChannel(d);
});
afterEach(() => { globalThis.fetch = realFetch; rmSync(dir, {recursive: true, force: true}); });

function approve(k: string) {
  using d = new Database(db);
  d.run('INSERT INTO device_pair_keys (public_key) VALUES (?)', [k]);
}
async function inspected(role = 'review', round = 1) {
  const r = await run('inspect', ...sel(role, round));
  expect(r.code).toBe(0);
  return r.json.digest as string;
}

test('help covers unresolved grants, refusal reasons and the O opt-in; bad usage exits 1', async () => {
  const h = await run('help');
  expect(h.code).toBe(0);
  expect(h.out).toContain('Unresolved grants');
  for (const reason of ['lost-grant', 'declined', 'unreported']) expect(h.out).toContain(reason);
  expect(h.out).toContain('not an opt-in or capacity decision');
  expect(h.out).toContain('presses O');
  expect(h.out).toContain('nothing is retried automatically');
  for (const args of [[], ['launch'], ['inspect'], ['inspect', ...sel(), '--db=x'], ['verify', ...sel()],
    ['inspect', ...sel(), `--repo=${repo}`], ['inspect', ...sel('admin')], ['inspect', ...sel('review', 0)]]) {
    const r = await run(...args);
    expect(r.code).toBe(1);
    expect(r.err).toContain('Usage');
  }
  expect(urls).toEqual([]);
});

test('inspect fetches the pinned selection only and touches no ledger', async () => {
  const before = rows();
  const r = await run('inspect', ...sel());
  expect(r.code).toBe(0);
  const {task, patchHash} = await publicPacket({repo, number: 5, base, head, role: 'review', round: 1},
    async p => p.includes('/compare/') ? diff : JSON.stringify(pr));
  expect(r.json).toEqual({state: 'inspected', id: task.id, digest: task.digest, patchHash, repo, pr: 5,
    base, head, role: 'review', round: 1, files: 1, bytes: diff.length});
  expect(urls).toEqual([
    `https://api.github.com/repos/${repo}/pulls/5`,
    `https://api.github.com/repos/${repo}/compare/${base}...${head}`,
    `https://api.github.com/repos/${repo}/pulls/5`,
  ]);
  expect(rows()).toEqual(before);
});

test('keys are never accepted on the command line and are not echoed', async () => {
  const k = key(); approve(k);
  const digest = await inspected(); urls = [];
  for (const bad of [[`--pin=${k}`], [`--key=${k}`, `--pin=${devicePin(k)}`], [k, `--pin=${devicePin(k)}`]]) {
    const r = await run('enqueue', `--db=${db}`, `--digest=${digest}`, ...sel(), ...bad);
    expect(r.code).toBe(1);
    expect(r.out + r.err).not.toContain(k);
    expect(r.out + r.err).not.toContain(k.slice(0, 20));
  }
  expect(urls).toEqual([]);
  expect(rows()).toEqual([]);
});

test('enqueue resolves only an approved key from the pin and requires the operator digest', async () => {
  const k = key(), stranger = key(); approve(k);
  const pin = devicePin(k), digest = await inspected(); urls = [];

  const unknown = await run('enqueue', `--db=${db}`, `--pin=${devicePin(stranger)}`, `--digest=${digest}`, ...sel());
  expect(unknown.code).toBe(2);
  expect(unknown.json.state).toBe('unapproved');
  expect(unknown.err).toContain('Approve the device');
  expect(urls).toEqual([]);

  const wrong = await run('enqueue', `--db=${db}`, `--pin=${pin}`, `--digest=${'c'.repeat(64)}`, ...sel());
  expect(wrong.code).toBe(9);
  expect(wrong.json.state).toBe('changed');
  expect(rows()).toEqual([]);

  const ok = await run('enqueue', `--db=${db}`, `--pin=${pin}`, `--digest=${digest}`, ...sel());
  expect(ok.code).toBe(0);
  expect(ok.json).toMatchObject({state: 'queued', digest, nodePin: pin});
  expect(JSON.stringify(ok.json)).not.toContain(k);
  const again = await run('enqueue', `--db=${db}`, `--pin=${pin}`, `--digest=${digest}`, ...sel());
  expect(again.json.state).toBe('existing');
  expect(rows()).toEqual([{id: ok.json.id, node_pin: pin, state: 'queued'}]);

  const other = key(); approve(other);
  const taken = await run('enqueue', `--db=${db}`, `--pin=${devicePin(other)}`, `--digest=${digest}`, ...sel());
  expect(taken.code).toBe(3);
  expect(taken.json.state).toBe('conflict');
});

test('a failed GitHub read or drifted PR is reported once and never retried', async () => {
  const k = key(); approve(k);
  const digest = await inspected(); urls = [];
  fixture.fail = true;
  const down = await run('enqueue', `--db=${db}`, `--pin=${devicePin(k)}`, `--digest=${digest}`, ...sel());
  expect(down.code).toBe(1);
  expect(down.json).toEqual({state: 'error'});
  expect(down.err).toContain('Nothing was retried');
  expect(urls.length).toBe(1);

  fixture = {pr: {...pr, state: 'closed'}, diff, fail: false}; urls = [];
  const closed = await run('enqueue', `--db=${db}`, `--pin=${devicePin(k)}`, `--digest=${digest}`, ...sel());
  expect(closed.code).toBe(1);
  expect(urls.length).toBe(1);
  expect(rows()).toEqual([]);
});

test('verify walks queued, unresolved grant and verified without writing', async () => {
  const k = key(); approve(k);
  const pin = devicePin(k), digest = await inspected();
  const verify = (p = pin, d = digest) => run('verify', `--db=${db}`, `--pin=${p}`, `--digest=${d}`, ...sel());

  expect((await verify()).json.state).toBe('missing');
  const {json: queued} = await run('enqueue', `--db=${db}`, `--pin=${pin}`, `--digest=${digest}`, ...sel());
  const q = await verify();
  expect(q.code).toBe(6);
  expect(q.json.state).toBe('queued');

  {using d = new Database(db); expect(nextDispatch(d, pin, true)?.op).toBe('run');}
  const pending = await verify();
  expect(pending.code).toBe(6);
  expect(pending.json.state).toBe('pending');
  expect(pending.err).toContain('Unresolved grant');
  expect(pending.err).toContain('No retry');
  // Repeated verify is read-only: no re-grant, no state change.
  const before = rows();
  await verify(); await verify();
  expect(rows()).toEqual(before);

  const {task} = await publicPacket({repo, number: 5, base, head, role: 'review', round: 1},
    async p => p.includes('/compare/') ? diff : JSON.stringify(pr));
  {using d = new Database(db);
   recordResult(d, pin, {id: task.id, digest: task.digest, output: JSON.stringify({verdict: 'pass', summary: 'fixture'})});}
  const done = await verify();
  expect(done.code).toBe(0);
  expect(done.json).toMatchObject({state: 'verified', id: queued.id, nodePin: pin, verdict: 'pass'});

  const elsewhere = await verify('d'.repeat(64));
  expect(elsewhere.code).toBe(3);
  expect(elsewhere.json.state).toBe('conflict');
});

test('verify requires the fresh selection to keep the operator digest', async () => {
  const k = key(); approve(k);
  const pin = devicePin(k), digest = await inspected();
  await run('enqueue', `--db=${db}`, `--pin=${pin}`, `--digest=${digest}`, ...sel());
  fixture.diff = diff.replace('+b', '+c');
  const r = await run('verify', `--db=${db}`, `--pin=${pin}`, `--digest=${digest}`, ...sel());
  expect(r.code).toBe(9);
  expect(r.json).toMatchObject({state: 'changed', digest});
  expect(r.json.fresh).not.toBe(digest);
});

test('refusal reports why: a lost grant is not blamed on opt-in; declined and unreported say so', async () => {
  const k = key(); approve(k);
  const pin = devicePin(k);
  const cases = [
    {round: 1, reason: 'lost-grant' as const, says: 'run grant was lost', never: 'presses O'},
    {round: 2, reason: 'declined' as const, says: 'presses O', never: 'was lost'},
    {round: 3, reason: undefined, says: 'gave no reason', never: 'presses O'},
  ];
  for (const {round, reason, says, never} of cases) {
    const digest = await inspected('test', round);
    const {json} = await run('enqueue', `--db=${db}`, `--pin=${pin}`, `--digest=${digest}`, ...sel('test', round));
    {using d = new Database(db); nextDispatch(d, pin, true); recordRefusal(d, pin, json.id, digest, reason);}
    const refused = await run('verify', `--db=${db}`, `--pin=${pin}`, `--digest=${digest}`, ...sel('test', round));
    expect(refused.code).toBe(7);
    expect(refused.json).toMatchObject({state: 'refused', reason: reason ?? 'unreported'});
    expect(refused.err).toContain(says);
    expect(refused.err).not.toContain(never);
    expect(refused.err).toContain('new --round');
  }
  // A ledger last initialized before reasons existed verifies read-only as unreported.
  {using d = new Database(db); d.run('DROP TABLE node_refusal_reason');}
  const digest = await inspected('test', 1);
  const old = await run('verify', `--db=${db}`, `--pin=${pin}`, `--digest=${digest}`, ...sel('test', 1));
  expect(old.code).toBe(7);
  expect(old.json).toMatchObject({state: 'refused', reason: 'unreported'});
});

test('code role returns an unreviewed proposal', async () => {
  const k = key(); approve(k);
  const pin = devicePin(k);

  const code = await inspected('code');
  const e = await run('enqueue', `--db=${db}`, `--pin=${pin}`, `--digest=${code}`, ...sel('code'));
  {using d = new Database(db); nextDispatch(d, pin, true);
   recordResult(d, pin, {id: e.json.id, digest: code, output: 'proposed change'});}
  const p = await run('verify', `--db=${db}`, `--pin=${pin}`, `--digest=${code}`, ...sel('code'));
  expect(p.code).toBe(10);
  expect(p.json).toMatchObject({state: 'proposal', role: 'code', output: 'proposed change'});
});

test('verify and enqueue never create a ledger', async () => {
  const k = key(), missing = join(dir, 'absent.db');
  const digest = await inspected();
  for (const cmd of ['verify', 'enqueue']) {
    const r = await run(cmd, `--db=${missing}`, `--pin=${devicePin(k)}`, `--digest=${digest}`, ...sel());
    expect(r.code).toBe(1);
    expect(existsSync(missing)).toBe(false);
  }
});

test('approved device pins before dispatch, no public keys or assignments',async()=>{
 const key=generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64');
 approve(key);
 const result=await run('devices',`--db=${db}`);
 expect(result.json).toEqual({devices:[{nodePin:devicePin(key)}]});
 expect(result.out).not.toContain(key);expect(rows()).toEqual([]);
});
