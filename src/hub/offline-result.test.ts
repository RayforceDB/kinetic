import { expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { verifyOffline } from './offline-result';
import { makeTask } from '../shared/role-packet';

const task = makeTask(
  'a'.repeat(32), 'b'.repeat(40), 'review', 'Review the public diff.',
  'diff --git a/example.ts b/example.ts\n+export const answer = 42;\n',
);
const digest = task.digest;
const output = JSON.stringify({ verdict: 'pass', summary: 'The change is sound.' });
const result = { id: task.id, digest, output };

function stdout(modelOutput = output) {
  return JSON.stringify({ state: 'finished', result: { ...result, output: modelOutput } }) + '\n';
}

test('reads finished stdout and returns each allowed verdict with the original summary', () => {
  const summary = '  Review: \"example.ts\" uses C:\\src.\n';
  for (const verdict of ['pass', 'changes', 'inconclusive']) {
    const raw = stdout(JSON.stringify({ summary, verdict }, null, 2));
    expect(verifyOffline(task, digest, raw)).toEqual({ verdict, summary });
  }
});

test('requires a valid review task, the separately known digest, and a bound result', () => {
  const revised = makeTask(task.id, task.base, 'review', task.instruction, task.source + '\n');
  const code = makeTask(task.id, task.base, 'code', task.instruction, task.source);
  const codeRaw = JSON.stringify({
    state: 'finished', result: { ...result, digest: code.digest },
  });
  expect(() => verifyOffline(code, code.digest, codeRaw)).toThrow('Expected a review task');
  expect(() => verifyOffline({ ...task, source: '' }, digest, stdout())).toThrow('Role task digest mismatch');
  expect(() => verifyOffline({ ...task, extra: true }, digest, stdout())).toThrow('Invalid role task');
  expect(() => verifyOffline(task, digest.toUpperCase(), stdout())).toThrow('Offline task digest mismatch');
  const revisedRaw = JSON.stringify({
    state: 'finished', result: { ...result, digest: revised.digest },
  });
  expect(() => verifyOffline(revised, digest, revisedRaw)).toThrow('Offline task digest mismatch');
  for (const mismatch of [{ id: 'c'.repeat(32) }, { digest: revised.digest }]) {
    const raw = JSON.stringify({ state: 'finished', result: { ...result, ...mismatch } });
    expect(() => verifyOffline(task, digest, raw)).toThrow('Role result binding mismatch');
  }
});

test('refuses pending, malformed, or ambiguous receipts', () => {
  const invalid = [
    '',
    'null',
    '[]',
    stdout() + stdout(),
    JSON.stringify({ state: 'pending', result: null }),
    JSON.stringify({ state: 'pending', result }),
    JSON.stringify({ state: 'finished', result: null }),
    JSON.stringify({ state: 'finished', result, extra: true }),
    JSON.stringify({ state: 'finished', result: { ...result, extra: true } }),
    JSON.stringify({ state: 'finished', result: { id: task.id, digest, text: output } }),
    JSON.stringify({ state: 'finished', result: { ...result, output: { verdict: 'pass' } } }),
    `{"state":"pending","st\\u0061te":"finished","result":${JSON.stringify(result)}}`,
    stdout().replace('"result":{', '"result":{"output":"earlier",'),
  ];
  for (const raw of invalid) expect(() => verifyOffline(task, digest, raw)).toThrow();
});

test('requires an exact JSON object as the model output', () => {
  const invalid = [
    '',
    'null',
    '[]',
    'Review complete.',
    '```json\n' + output + '\n```',
    output + '{}',
    '{"verdict":"pass"}',
    '{"verdict":"PASS","summary":"ok"}',
    '{"verdict":"pass","summary":"ok","extra":true}',
    '{"verdict":"pass","summary":"ok","__proto__":{}}',
    '{"verdict":"changes","v\\u0065rdict":"pass","summary":"ok"}',
    '{"verdict":"pass","summary":null}',
    '{"verdict":"pass","summary":""}',
    JSON.stringify({ verdict: 'pass', summary: ' \t\n\u00a0' }),
  ];
  for (const modelOutput of invalid) {
    expect(() => verifyOffline(task, digest, stdout(modelOutput))).toThrow();
  }
});

test('enforces the 4096-byte UTF-8 summary limit', () => {
  const summary = '🙂'.repeat(1024);
  const raw = (text: string) => stdout(JSON.stringify({ verdict: 'changes', summary: text }));
  expect(verifyOffline(task, digest, raw(summary))).toEqual({ verdict: 'changes', summary });
  expect(() => verifyOffline(task, digest, raw(summary + 'x'))).toThrow('Invalid offline review summary');
});

test('preserves the role output limit and bounds stdout before parsing', () => {
  const maxOutputBytes = 64 * 1024;
  const maxReceiptBytes = 6 * maxOutputBytes + 1024;
  const maxOutput = output.padEnd(maxOutputBytes, '\t');
  expect(verifyOffline(task, digest, stdout(maxOutput)).verdict).toBe('pass');
  expect(() => verifyOffline(task, digest, stdout(maxOutput + '\t'))).toThrow('Invalid role result output');

  const raw = stdout(JSON.stringify({ verdict: 'pass', summary: '🙂' }));
  const atLimit = raw + ' '.repeat(maxReceiptBytes - Buffer.byteLength(raw, 'utf8'));
  expect(verifyOffline(task, digest, atLimit).summary).toBe('🙂');
  expect(() => verifyOffline(task, digest, atLimit + ' ')).toThrow('Offline receipt too large');
  expect(() => verifyOffline(task, digest, ' '.repeat(maxReceiptBytes + 1))).toThrow('Offline receipt too large');
});
