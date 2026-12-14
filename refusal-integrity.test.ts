import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { Ledger } from './ledger';
import { digest } from './protocol';
import { dispatch, outstanding, recordRefusal, replaceRefused } from './tls-attempt';

test('a corrupted refusal receipt cannot be reported or used to replace the current attempt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'refusal-integrity-'));
  const path = join(dir, 'ledger.sqlite');
  const job = 'bc'.repeat(16);
  const role = 'author';
  const [certificate, replacementCertificate] = rootCertificates;
  try {
    const ledger = new Ledger(path);
    try {
      const { attempt, offer, node } = dispatch(ledger, job, role, certificate);
      const packet = { attempt, job, role, refused: 'capacity', input: digest(offer) };
      recordRefusal(ledger, job, role, packet, certificate);
      expect(outstanding(ledger, job, role)).toEqual({ attempt, state: 'refused' });

      const raw = new Database(path);
      try {
        const corrupted = JSON.stringify([node, { ...packet, input: digest(null) }]);
        const update = raw.run('UPDATE tls_refusals SET receipt = ? WHERE attempt = ?', corrupted, attempt);
        expect(update.changes).toBe(1);

        expect(() => outstanding(ledger, job, role)).toThrow('Invalid receipt');
        expect(ledger.current(job, role)).toBe(attempt);

        expect(() => replaceRefused(ledger, job, role, replacementCertificate, attempt)).toThrow('Invalid receipt');
        expect(ledger.current(job, role)).toBe(attempt);
        expect(raw.query('SELECT id FROM attempts WHERE job = ? AND role = ?').all(job, role)).toEqual([{ id: attempt }]);
      } finally {
        raw.close();
      }
    } finally {
      ledger.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
