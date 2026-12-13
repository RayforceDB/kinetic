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

import {capacity} from './capacity';
for(const dropped of ['author','reviewer']) test(`disconnected ${dropped} consumes no later claims`,async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'kinetic-drop-'));
  const items=['11','22','33'].map(mask=>mask.repeat(16)+':'+mask);
  try {
    const rows:any[]=await session(items,cwd,async(role,child)=>{
      if(role===dropped){child.kill('SIGKILL');await child.exited;}
    });
    expect(rows[0].state).toBe('verified');
    expect(capacity([],cwd).used).toBe(0);
    const replay:any[]=await session(items,cwd);
    expect(replay.map(r=>r.state)).toEqual(items.map(()=> 'verified'));
    expect(replay.map(r=>r.nodes.length)).toEqual(dropped==='author'?[0,2,2]:[0,1,1]);
  } finally {rmSync(cwd,{recursive:true,force:true})}
});
