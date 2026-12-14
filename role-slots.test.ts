import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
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
   reopened.run("UPDATE role_run SET output='changed' WHERE id=?",id);
   expect(()=>recoverRole(a,id,digest)).toThrow('receipt');
  }finally{reopened.close()}
 }finally{a.close();b.close();rmSync(dir,{recursive:true,force:true})}
});
