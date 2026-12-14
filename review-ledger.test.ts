import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REPORT_LIMIT, ReviewCapacityError, ReviewPinError, ReviewReportConflict, admit, finish, lookup,
} from './review-ledger';

const id = (n: number) => n.toString(16).padStart(32, '0');
const D1 = 'a'.repeat(64);
const D2 = 'b'.repeat(64);

function withDb(fn: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'review-ledger-'));
  try { fn(join(dir, 'reviews.sqlite')); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('admission is one-use and survives lost replies and reopen', () => withDb(path => {
  let db = new Database(path);
  expect(lookup(db, id(1), D1)).toBeNull();
  expect(admit(db, id(1), D1, 1)).toEqual({ created: true, state: 'admitted' });
  // The reply was lost; a retry must not be told to launch.
  expect(admit(db, id(1), D1, 1)).toEqual({ created: false, state: 'admitted' });
  db.close();

  db = new Database(path);
  const other = new Database(path);
  try {
    expect(admit(other, id(1), D1, 5)).toEqual({ created: false, state: 'admitted' });
    expect(lookup(db, id(1), D1)).toEqual({ state: 'admitted', report: null });
    expect(finish(db, id(1), D1, 'ok')).toBe(true);
    expect(lookup(other, id(1), D1)).toEqual({ state: 'finished', report: 'ok' });
    // Finished jobs are never re-armed, even with free capacity.
    expect(admit(other, id(1), D1, 5)).toEqual({ created: false, state: 'finished' });
  } finally { db.close(); other.close(); }

  const ro = new Database(path, { readonly: true });
  try { expect(lookup(ro, id(1), D1)).toEqual({ state: 'finished', report: 'ok' }); } finally { ro.close(); }
}));

test('capacity counts running jobs, including zero, and replays need none', () => withDb(path => {
  const db = new Database(path);
  try {
    expect(() => admit(db, id(1), D1, 0)).toThrow(ReviewCapacityError);
    expect(lookup(db, id(1), D1)).toBeNull();
    expect(admit(db, id(1), D1, 2).created).toBe(true);
    expect(admit(db, id(2), D1, 2).created).toBe(true);
    expect(() => admit(db, id(3), D1, 2)).toThrow(ReviewCapacityError);
    expect(admit(db, id(2), D1, 0)).toEqual({ created: false, state: 'admitted' });
    finish(db, id(1), D1, 'r');
    expect(admit(db, id(3), D1, 2).created).toBe(true);
    expect(() => admit(db, id(4), D1, 2)).toThrow(ReviewCapacityError);
    for (const bad of [-1, 1.5, NaN, Infinity]) expect(() => admit(db, id(5), D1, bad)).toThrow(RangeError);
  } finally { db.close(); }
}));

test('changed pins are rejected everywhere without side effects', () => withDb(path => {
  const db = new Database(path);
  try {
    admit(db, id(1), D1, 1);
    expect(() => admit(db, id(1), D2, 1)).toThrow(ReviewPinError);
    expect(() => finish(db, id(1), D2, 'x')).toThrow(ReviewPinError);
    expect(() => lookup(db, id(1), D2)).toThrow(ReviewPinError);
    expect(lookup(db, id(1), D1)).toEqual({ state: 'admitted', report: null });
    expect(() => finish(db, id(9), D1, 'x')).toThrow(/never admitted/);
  } finally { db.close(); }
}));

test('finish is idempotent on exact bytes only', () => withDb(path => {
  const db = new Database(path);
  try {
    const report = '﻿résumé\r\n\0🙂 ';
    admit(db, id(1), D1, 1);
    expect(finish(db, id(1), D1, report)).toBe(true);
    expect(finish(db, id(1), D1, report)).toBe(false);
    expect(() => finish(db, id(1), D1, report.trimEnd())).toThrow(ReviewReportConflict);
    expect(() => finish(db, id(1), D1, report.normalize('NFD'))).toThrow(ReviewReportConflict);
    expect(lookup(db, id(1), D1)!.report).toBe(report);

    admit(db, id(2), D1, 1);
    expect(finish(db, id(2), D1, '')).toBe(true);
    expect(lookup(db, id(2), D1)).toEqual({ state: 'finished', report: '' });
  } finally { db.close(); }
}));

test('report limits are enforced in UTF-8 bytes before any write', () => withDb(path => {
  const db = new Database(path);
  try {
    admit(db, id(1), D1, 2);
    expect(() => finish(db, id(1), D1, 'x'.repeat(REPORT_LIMIT + 1))).toThrow(RangeError);
    // Within the code-unit count but over the byte limit.
    expect(() => finish(db, id(1), D1, 'é'.repeat(REPORT_LIMIT / 2 + 1))).toThrow(RangeError);
    expect(() => finish(db, id(1), D1, 'bad \uD800')).toThrow(TypeError);
    expect(lookup(db, id(1), D1)).toEqual({ state: 'admitted', report: null });
    expect(finish(db, id(1), D1, 'x'.repeat(REPORT_LIMIT))).toBe(true);
  } finally { db.close(); }
  const again = new Database(path);
  try { expect(lookup(again, id(1), D1)!.report).toBe('x'.repeat(REPORT_LIMIT)); } finally { again.close(); }
}));

test('ids, digests and transactions are validated', () => withDb(path => {
  const db = new Database(path);
  try {
    for (const bad of ['', id(1).toUpperCase().replace(/0/g, 'A'), id(1) + '0', 'g'.repeat(32)]) {
      expect(() => admit(db, bad, D1, 1)).toThrow(TypeError);
    }
    for (const bad of [D1.toUpperCase(), D1.slice(1), D1 + 'a']) expect(() => admit(db, id(1), bad, 1)).toThrow(TypeError);
    db.run('BEGIN');
    expect(() => admit(db, id(1), D1, 1)).toThrow(/open transaction/);
    db.run('ROLLBACK');
    expect(lookup(db, id(1), D1)).toBeNull();
  } finally { db.close(); }
}));
