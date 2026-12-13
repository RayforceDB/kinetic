import { test, expect } from 'bun:test';
import { Ledger } from './ledger';
import { implement } from './example';
import { digest, round } from './protocol';
import { demo } from './demo';

test('review must follow the exact assignment and artifact', () => {
  const db = new Ledger(':memory:');
  try {
    const c = round('one', db);
    const value = implement();
    const a = { job: 'one', role: 'author', value };
    const b = { job: 'one', role: 'reviewer', value: digest(value) };
    expect(c.offer('reviewer').state).toBe('waiting');
    expect(() => c.record('reviewer', b)).toThrow();
    expect(() => c.record('author', {...a, value: []})).toThrow();
    expect(c.record('author', a).created).toBe(true);
    expect(c.record('author', a).created).toBe(false);
    expect(c.offer('reviewer').files).toEqual(value);
    expect(() => c.record('author', b)).toThrow();
    expect(() => c.record('reviewer', {...b, job: 'two'})).toThrow();
    expect(() => c.record('reviewer', {...b, value: digest([])})).toThrow();
    expect(c.status().state).toBe('awaiting-review');
    c.record('reviewer', b);
    expect(c.status()).toEqual({state:'verified', digest:b.value});
  } finally { db.close(); }
});

test('two outbound processes and durable review', async () => {
  const result = await demo();
  expect(new Set(result.nodes).size).toBe(2);
  expect(result.digest).toBe(digest(implement()));
});
