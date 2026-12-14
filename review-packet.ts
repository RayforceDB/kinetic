import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { types } from 'node:util';

const maxDiffBytes = 64 * 1024;
const maxSummaryBytes = 4 * 1024;

type ReviewReport = {
  id: string;
  digest: string;
  verdict: 'clean' | 'findings' | 'inconclusive';
  summary: string;
};

function fields(value: unknown, keys: readonly string[], label: string): unknown[] {
  const invalid = () => Error(`Invalid review ${label}`);
  if (typeof value !== 'object' || value === null || types.isProxy(value)) throw invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw invalid();
  if (Reflect.ownKeys(value).length !== keys.length) throw invalid();

  return keys.map(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw invalid();
    return field.value;
  });
}

function hex(value: unknown, length: number): value is string {
  return typeof value === 'string' && value.length === length && !/[^0-9a-f]/.test(value);
}

function buildJob(id: unknown, base: unknown, head: unknown, diff: unknown) {
  if (!hex(id, 32)) throw Error('Invalid review job ID');
  if (!hex(base, 40) || !hex(head, 40) || base === head) throw Error('Invalid review refs');
  if (typeof diff !== 'string' || !diff.length || diff.length > maxDiffBytes ||
      Buffer.byteLength(diff, 'utf8') > maxDiffBytes) throw Error('Invalid review diff');

  // Hash a fixed-order JSON tuple so the encoding binds every field unambiguously.
  const digest = createHash('sha256')
    .update(JSON.stringify(['kinetic.review-job.v1', id, base, head, diff]), 'utf8')
    .digest('hex');
  return { id, base, head, diff, digest };
}

export function makeJob(id: string, base: string, head: string, diff: string) {
  return buildJob(id, base, head, diff);
}

export function checkJob(value: unknown) {
  const [id, base, head, diff, digest] = fields(value, ['id', 'base', 'head', 'diff', 'digest'], 'job');
  const job = buildJob(id, base, head, diff);
  if (digest !== job.digest) throw Error('Review job digest mismatch');
  return job;
}

export function checkReport(job: unknown, value: unknown): ReviewReport {
  const pinned = checkJob(job);
  const [id, digest, verdict, summary] = fields(value, ['id', 'digest', 'verdict', 'summary'], 'report');
  if (id !== pinned.id || digest !== pinned.digest) throw Error('Review report binding mismatch');
  if (verdict !== 'clean' && verdict !== 'findings' && verdict !== 'inconclusive') {
    throw Error('Invalid review verdict');
  }
  if (typeof summary !== 'string' || summary.length > maxSummaryBytes ||
      Buffer.byteLength(summary, 'utf8') > maxSummaryBytes || !summary.trim()) {
    throw Error('Invalid review summary');
  }
  return { id, digest, verdict, summary };
}
