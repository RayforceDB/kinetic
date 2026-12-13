import { test, expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';

test('fresh processes resume only the outstanding review', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kinetic-restart-'));
  const job = '01'.repeat(16);
  const path = join(cwd,'.kinetic','jobs.db');
  function call(op:string, id = job) {
    const p = Bun.spawnSync([process.execPath,join(import.meta.dir,'local.ts'),op,id], {cwd, env:{}, timeout:8000});
    if (p.exitCode !== 0) throw Error(p.stderr.toString());
    return JSON.parse(p.stdout.toString());
  }
  try {
    expect(() => call('status')).toThrow('No local ledger');
    expect(() => call('start','../x')).toThrow();
    expect(existsSync(path)).toBe(false);
    expect(call('start').nodes).toHaveLength(1);
    const db = new Database(path);
    try {
      db.exec(`CREATE TRIGGER forbid_author BEFORE INSERT ON ledger WHEN NEW.role='author'
        BEGIN SELECT RAISE(ABORT,'author already finished'); END`);
      expect(call('start').nodes).toEqual([]);
      expect(call('status')).toEqual({job,nodes:[],state:'awaiting-review'});
      expect(() => call('resume','ab'.repeat(16))).toThrow('No recorded author');
      const completed = call('resume');
      expect(completed.nodes).toHaveLength(1);
      expect(completed.state).toBe('verified');
      expect(call('resume')).toEqual({...completed,nodes:[]});
      expect(call('status')).toEqual({...completed,nodes:[]});
      db.run(`UPDATE ledger SET payload='null' WHERE role='author'`);
      expect(() => call("resume")).toThrow("Invalid stored result");
      db.run(`UPDATE ledger SET payload='[]' WHERE role='author'`);
      expect(() => call('status')).toThrow('Invalid artifact');
      expect(() => call('resume')).toThrow('Invalid artifact');
    } finally { db.close(); }
  } finally { rmSync(cwd,{recursive:true,force:true}); }
});
