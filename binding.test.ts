import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Ledger} from './ledger';
import {round, digest} from './protocol';
import {implement} from './example';

for (const stage of ['reservation','offer','receipt','status']) {
  test(`another author attempt with identical bytes cannot pass ${stage}`, () => {
    const dir = mkdtempSync(join(tmpdir(),'kinetic-binding-'));
    const path = join(dir,'jobs.db');
    const db = new Ledger(path);
    const raw = new Database(path);
    const job = 'ea'.repeat(16);
    const claim = (role: 'author'|'reviewer') => db.decide(true, () => {
      const id = db.claim(job,role);
      if (!id) throw Error('busy');
      return id;
    });
    try {
      const files = implement();
      const original = claim('author');
      round(job,db,original).record('author',{job,role:'author',value:files});
      const review = stage === 'reservation' ? null : round(job,db,claim('reviewer'));
      const message = {job,role:'reviewer',value:digest(files)};
      if (stage === 'status') review!.record('reviewer',message);
      function swap(id: string) {
        raw.transaction(() => {
          raw.run(`UPDATE attempts SET id=? WHERE role='author'`,id);
          raw.run(`UPDATE heads SET id=? WHERE role='author'`,id);
        })();
      }
      swap(crypto.randomUUID());
      const check = () => {
        if (!review) return claim('reviewer');
        if (stage === 'offer') return review.offer('reviewer');
        if (stage === 'receipt') return review.record('reviewer',message);
        const reader = new Ledger(path,true);
        try { return round(job,reader).status(); } finally { reader.close(); }
      };
      expect(check).toThrow('Author binding');
      swap(original);
      expect(check).not.toThrow();
    } finally { raw.close(); db.close(); rmSync(dir,{recursive:true,force:true}); }
  });
}
