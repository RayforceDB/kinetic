import { expect, test } from 'bun:test';
import { checkJob, checkReport, makeJob } from './review-packet';

const id = 'a'.repeat(32);
const base = 'b'.repeat(40);
const head = 'c'.repeat(40);
const diff = '@@ -1 +1 @@\n-old\n+new\n';
const job = makeJob(id, base, head, diff);
const report = { id, digest: job.digest, verdict: 'clean', summary: ' Checked the diff.\n' };

test('job has a stable domain-bound digest and round trips through JSON', () => {
  expect(job).toEqual({
    id, base, head, diff,
    digest: '3b9b286893a295c553694a395d4840c7333c43e6b098cc8a4e38378d00d88d8f',
  });
  const wire = JSON.parse(JSON.stringify({ digest: job.digest, diff, head, base, id }));
  const checked = checkJob(wire);
  expect(checked).toEqual(job);
  expect(checked).not.toBe(wire);

  for (const changed of [
    { id: 'd'.repeat(32) }, { base: 'e'.repeat(40) }, { head: 'f'.repeat(40) },
    { diff: diff.trimEnd() }, { base: head, head: base },
  ]) {
    expect(() => checkJob({ ...job, ...changed })).toThrow('Review job digest mismatch');
  }
});

test('job requires full lowercase hex identifiers and distinct refs', () => {
  for (const badId of [id.slice(1), id + 'a', id + '\n', id.toUpperCase(), 'g'.repeat(32)]) {
    expect(() => makeJob(badId, base, head, diff)).toThrow('Invalid review job ID');
  }
  for (const ref of ['main', head.slice(1), head + '\n', head.toUpperCase(), 'g'.repeat(40)]) {
    expect(() => makeJob(id, ref, head, diff)).toThrow('Invalid review refs');
    expect(() => makeJob(id, base, ref, diff)).toThrow('Invalid review refs');
  }
  expect(() => makeJob(id, base, base, diff)).toThrow('Invalid review refs');
});

test('diff is required and limited to 64 KiB of UTF-8', () => {
  for (const text of ['x'.repeat(64 * 1024), 'é'.repeat(32 * 1024)]) {
    const packet = makeJob(id, base, head, text);
    expect(checkJob(packet).diff).toBe(text);
    expect(() => makeJob(id, base, head, text + 'x')).toThrow('Invalid review diff');
    expect(() => checkJob({ ...packet, diff: text + 'x' })).toThrow('Invalid review diff');
  }
  expect(() => makeJob(id, base, head, '')).toThrow('Invalid review diff');
  expect(() => checkJob({ ...job, diff: 1 })).toThrow('Invalid review diff');
});

test('report returns canonical data for all supported verdicts', () => {
  for (const verdict of ['clean', 'findings', 'inconclusive'] as const) {
    const wire = { summary: report.summary, verdict, digest: job.digest, id };
    const checked = checkReport(job, wire);
    expect(checked).toEqual({ ...report, verdict });
    expect(checked).not.toBe(wire);
    expect(Object.keys(checked)).toEqual(['id', 'digest', 'verdict', 'summary']);
  }
});

test('report requires a validated job and its exact ID and digest', () => {
  expect(() => checkReport({ ...job, diff: diff + ' ' }, report)).toThrow('Review job digest mismatch');
  expect(() => checkReport(job, { ...report, id: 'd'.repeat(32) })).toThrow('Review report binding mismatch');
  expect(() => checkReport(job, { ...report, digest: job.digest.toUpperCase() })).toThrow('Review report binding mismatch');
  expect(() => checkReport(makeJob(id, base, head, diff + ' '), report)).toThrow('Review report binding mismatch');
  expect(() => checkReport(job, { ...report, verdict: 'approve' })).toThrow('Invalid review verdict');
});

test('summary requires text and is limited to 4 KiB of UTF-8', () => {
  for (const text of ['x'.repeat(4 * 1024), 'é'.repeat(2 * 1024)]) {
    expect(checkReport(job, { ...report, summary: text }).summary).toBe(text);
    expect(() => checkReport(job, { ...report, summary: text + 'x' })).toThrow('Invalid review summary');
  }
  for (const summary of ['', ' \t\n', null, ['text']]) {
    expect(() => checkReport(job, { ...report, summary })).toThrow('Invalid review summary');
  }
});

test('packets require exactly their own enumerable data fields', () => {
  for (const [packet, validate] of [
    [job, checkJob],
    [report, (value: unknown) => checkReport(job, value)],
  ] as const) {
    const { id: _, ...missingId } = packet;
    const inherited = Object.create({ id }, Object.getOwnPropertyDescriptors(missingId));
    const hidden = Object.defineProperty({ ...packet }, 'id', { enumerable: false });
    const accessor = Object.defineProperty({ ...packet }, 'id', {
      get() { throw Error('Accessor invoked'); },
    });
    const proxy = new Proxy(packet, {
      getPrototypeOf() { throw Error('Proxy trap invoked'); },
    });
    for (const invalid of [
      null, [], JSON.stringify(packet), missingId, inherited, hidden, accessor, proxy,
      { ...packet, path: 'input.ts' }, { ...packet, [Symbol('extra')]: true },
    ]) {
      expect(() => validate(invalid)).toThrow(/Invalid review (job|report)$/);
    }
    expect(validate(Object.assign(Object.create(null), packet))).toEqual(packet);
  }
});
