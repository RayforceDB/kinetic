import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {session} from './session';

test('two persistent roles handle distinct jobs and disconnect before offline inspection',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'kinetic-session-'));
  const items=['01','80','ff'].map(mask=>mask.repeat(16)+':'+mask);
  try {
    const rows:any[]=await session(items,cwd);
    expect(rows.map(r=>r.state)).toEqual(items.map(()=> 'verified'));
    expect(new Set(rows.map(r=>r.digest)).size).toBe(3);
    expect(new Set(rows[0].nodes).size).toBe(2);
    for (const [i,item] of items.entries()) {
      expect(rows[i].nodes).toEqual(rows[0].nodes);
      const p=Bun.spawnSync([process.execPath,join(import.meta.dir,'local.ts'),'status',...item.split(':')],{cwd,env:{}});
      expect(JSON.parse(p.stdout.toString())).toEqual({...rows[i],nodes:[]});
    }
    expect(await session(items,cwd)).toEqual(rows.map(r=>({...r,nodes:[]})));
  } finally {rmSync(cwd,{recursive:true,force:true})}
});
