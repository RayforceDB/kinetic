import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger';

test('connections share immutable records and reject conflicting replays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const path = join(dir, 'ledger.sqlite');
  try {
    const first = new Ledger(path);
    try {
      const second = new Ledger(path);
      try {
        expect(second.read('a', 'author')).toBeNull();
        expect(first.record('a', 'author', 'draft')).toBe(true);
        expect(second.read('a', 'author')).toBe('draft');
        expect(second.record('a', 'author', 'draft')).toBe(false);
        expect(() => second.record('a', 'author', 'draft ')).toThrow(/conflict/i);
        expect(first.read('a', 'author')).toBe('draft');
        expect(second.record('a', 'reviewer', '')).toBe(true);
        expect(first.read('a', 'reviewer')).toBe('');
        expect(first.record('b', 'author', 'other')).toBe(true);
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('records and retry semantics persist after reopening', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const path = join(dir, 'ledger.sqlite');
  try {
    const initial = new Ledger(path);
    try {
      expect(initial.record('a', 'reviewer', 'approved')).toBe(true);
    } finally {
      initial.close();
    }
    const reopened = new Ledger(path);
    try {
      expect(reopened.read('a', 'reviewer')).toBe('approved');
      expect(reopened.record('a', 'reviewer', 'approved')).toBe(false);
      expect(() => reopened.record('a', 'reviewer', 'changed')).toThrow(/conflict/i);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
