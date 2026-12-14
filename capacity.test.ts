import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { capacity } from './capacity';
import { batch } from './batch';
import { local } from './local';

test('two processes compete for one slot; interruption keeps the winning claim', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kinetic-slots-'));
  const ids = ['aa','bb'].map(x => x.repeat(16));
  try {
    expect(capacity(['1'],cwd)).toEqual({limit:1,used:0});
    for (const arg of ['-1','1.5','65']) expect(()=>capacity([arg],cwd)).toThrow();
    const children = ids.map(id => {
      const script = `import {local} from './local'; import {batch} from './batch';
        const launch = async () => {process.kill(process.pid,'SIGKILL'); throw Error()};
        console.log(JSON.stringify(await batch(['1','${id}'],${JSON.stringify(cwd)},launch)));`;
      return Bun.spawn([process.execPath,'-e',script],{cwd:import.meta.dir,env:{},timeout:5000,stdout:'pipe'});
    });
    await Promise.all(children.map(p=>p.exited));
    expect(children.filter(p=>p.signalCode==='SIGKILL')).toHaveLength(1);
    const blocked = children.find(p=>p.exitCode===0)!;
    const [busy] = await new Response(blocked.stdout).json();
    expect(busy.state).toBe('busy');
    expect(capacity([],cwd)).toEqual({limit:1,used:1});
    const run = (args:string[])=>local(args,cwd);
    expect((await batch(['2',...ids],cwd)).map((r:any)=>r.state).sort()).toEqual(['busy','unconfirmed']);
    expect(capacity(['0'],cwd)).toEqual({limit:0,used:1});
    expect((await run(['start',busy.job])).state).toBe('busy');
    capacity(['2'],cwd);
    expect((await batch(['1',busy.job],cwd))[0]).toMatchObject({state:'verified'});
    expect(capacity([],cwd)).toEqual({limit:2,used:1});
  } finally { rmSync(cwd,{recursive:true,force:true}); }
});

test('invalid capacity arguments leave a previously set limit unchanged', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kinetic-cap-invalid-'));
  try {
    expect(capacity(['7'],cwd)).toEqual({limit:7,used:0});
    const bad = [['-1'],['1.5'],['65'],['abc'],[''],['01'],['3','4']];
    for (const args of bad) {
      expect(()=>capacity(args,cwd)).toThrow('Expected slot limit 0-64');
      expect(capacity([],cwd)).toEqual({limit:7,used:0});
    }
  } finally { rmSync(cwd,{recursive:true,force:true}); }
});

test('limit 64 persists across reopen; invalid 65 leaves it unchanged', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'kinetic-cap-64-'));
  try {
    expect(capacity(['64'],cwd)).toEqual({limit:64,used:0});
    expect(capacity([],cwd)).toEqual({limit:64,used:0});
    expect(()=>capacity(['65'],cwd)).toThrow('Expected slot limit 0-64');
    expect(capacity([],cwd)).toEqual({limit:64,used:0});
  } finally { rmSync(cwd,{recursive:true,force:true}); }
});
