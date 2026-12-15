import { Buffer } from 'node:buffer';
import { checkResult, checkTask } from '../shared/role-packet';

// A 64 KiB role output can expand sixfold under JSON escaping. Allow another
// 1 KiB for the receipt envelope, identifiers, and framing whitespace.
const maxReceiptBytes = 6 * 64 * 1024 + 1024;
const maxSummaryBytes = 4096;

function parseJson(raw: string, fieldCount: number, label: string): unknown {
  const invalid = () => Error(`Invalid offline ${label}`);
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid();
  }

  // The schemas below account for every field. Count member separators outside
  // strings so JSON.parse cannot silently discard a duplicate member.
  let inString = false;
  let fields = 0;
  for (let index = 0; index < raw.length; index++) {
    const character = raw[index];
    if (inString && character === '\\') index++;
    else if (character === '"') inString = !inString;
    else if (!inString && character === ':') fields++;
  }
  if (fields !== fieldCount) throw invalid();
  return value;
}

function hasFields<Key extends string>(
  value: unknown, keys: readonly Key[],
): value is Record<Key, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** Verify a finished review receipt against a task and an independently known digest. */
export function verifyOffline(task: unknown, digest: string, raw: string) {
  const expected = checkTask(task);
  if (expected.role !== 'review') throw Error('Expected a review task');
  if (digest !== expected.digest) throw Error('Offline task digest mismatch');
  if (typeof raw !== 'string') throw Error('Invalid offline receipt');
  if (raw.length > maxReceiptBytes || Buffer.byteLength(raw, 'utf8') > maxReceiptBytes) {
    throw Error('Offline receipt too large');
  }

  // Two envelope fields and three result fields.
  const receipt = parseJson(raw, 5, 'receipt');
  if (!hasFields(receipt, ['state', 'result']) || receipt.state !== 'finished') {
    throw Error('Expected a finished offline receipt');
  }
  const { output } = checkResult(expected, receipt.result);

  const review = parseJson(output, 2, 'review output');
  if (!hasFields(review, ['verdict', 'summary'])) throw Error('Invalid offline review output');
  const { verdict, summary } = review;
  if (verdict !== 'pass' && verdict !== 'changes' && verdict !== 'inconclusive') {
    throw Error('Invalid offline review verdict');
  }
  if (typeof summary !== 'string' || Buffer.byteLength(summary, 'utf8') > maxSummaryBytes ||
    !summary.trim()) {
    throw Error('Invalid offline review summary');
  }
  return { verdict, summary };
}
