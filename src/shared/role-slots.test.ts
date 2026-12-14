import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {claimRole,finishRole,recoverRole,configure} from './role-slots';
test('pausing one node leaves sibling and outstanding receipts independent',()=>{
 const dir=mkdtempSync(join(tmpdir(),'slots-')),path=join(dir,'a.db'),a=new Database(path),b=new Database(':memory:');
 const id='a'.repeat(32),next='b'.repeat(32),digest='c'.repeat(64);
 try{
  for(const db of [a,b])configure(db,'codex',1);
  expect(claimRole(a,id,digest,'codex')).toBe(true);
  expect(()=>claimRole(a,next,digest,'codex')).toThrow('capacity');
  configure(a,'codex',0);
  expect(claimRole(b,next,digest,'codex')).toBe(true);
  expect(()=>claimRole(a,id,digest,'claude')).toThrow('Provider');
  expect(()=>claimRole(a,id,'d'.repeat(64),'codex')).toThrow('receipt');
  expect(finishRole(a,id,digest,'codex','done')).toBe(true);
  const reopened=new Database(path);
  try{
   expect(claimRole(reopened,id,digest,'codex')).toBe(false);
   expect(()=>claimRole(reopened,next,digest,'codex')).toThrow('capacity');
   configure(reopened,'claude',1);expect(claimRole(reopened,next,digest,'claude')).toBe(true);
   expect(recoverRole(a,id,digest)?.output).toBe('done');
   expect(()=>finishRole(a,id,digest,'codex','other')).toThrow('Conflicting');
   reopened.run("UPDATE role_run SET output='changed' WHERE id=?",[id]);
   expect(()=>recoverRole(a,id,digest)).toThrow('receipt');
  }finally{reopened.close()}
 }finally{a.close();b.close();rmSync(dir,{recursive:true,force:true})}
});

test('finishing rejects invalid output without changing the pending receipt', () => {
 const db = new Database(':memory:');
 const digest = 'c'.repeat(64);
 const atLimit = ['x'.repeat(64 * 1024), 'é'.repeat(32 * 1024), '🙂'.repeat(16 * 1024)];
 try {
  configure(db, 'codex', 1);
  for (const [index, output] of [...atLimit, '\ufeff  café 🙂 \ufffd\r\n'].entries()) {
   const id = index.toString(16).repeat(32);
   expect(claimRole(db, id, digest, 'codex')).toBe(true);
   for (const invalid of ['', ' \t\r\n\u00a0\ufeff', 'a\0b', 'a\ud800', '\udc00b', ...atLimit.map(text => text + 'x')]) {
    expect(() => finishRole(db, id, digest, 'codex', invalid)).toThrow('Invalid output');
   }
   expect(recoverRole(db, id, digest)).toEqual({ provider: 'codex', output: null });
   expect(finishRole(db, id, digest, 'codex', output)).toBe(true);
   expect(finishRole(db, id, digest, 'codex', output)).toBe(false);
   expect(recoverRole(db, id, digest)).toEqual({ provider: 'codex', output });
  }
 } finally {
  db.close();
 }
});

test('an oversized legacy receipt can still be recovered but cannot be submitted again', () => {
 const db = new Database(':memory:');
 const id = 'a'.repeat(32);
 const digest = 'c'.repeat(64);
 const provider = 'codex';
 const output = 'x'.repeat(64 * 1024 + 1);
 const checksum = createHash('sha256').update(JSON.stringify([id, digest, provider, output])).digest('hex');
 try {
  configure(db, provider, 1);
  db.run('INSERT INTO role_run (id, digest, provider, output, checksum) VALUES (?, ?, ?, ?, ?)',
   [id, digest, provider, output, checksum]);
  expect(claimRole(db, id, digest, provider)).toBe(false);
  expect(() => finishRole(db, id, digest, provider, output)).toThrow('Invalid output');
  expect(recoverRole(db, id, digest)).toEqual({ provider, output });
 } finally {
  db.close();
 }
});
