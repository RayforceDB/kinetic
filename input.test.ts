import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {local} from './local';
import {implement,review} from './example';

test('all masks: independent output check and protected test',()=>{
  for(let i=0;i<256;i++) {
    const mask=i.toString(16).padStart(2,'0');
    const files=implement(mask);
    expect(review(files,mask)).toBe(true);
    expect(review(files,mask==='00'?'01':'00')).toBe(false);
    expect(files[0][1]).toContain(`counts[255]).toBe(${i.toString(2).replaceAll('0','').length})`);
  }
});

test('distinct jobs retain input through review and refuse changed retries before dispatch',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kinetic-input-'));
  try {
    let launches=0;
    const refuse=async()=>{launches++;throw Error('unexpected launch')};
    const a='aa'.repeat(16), b='bb'.repeat(16);
    for(const bad of ['0','00x','0F','']) await expect(local(['start',a,bad],dir,refuse)).rejects.toThrow('mask');
    await Promise.all([local(['start',a,'01'],dir),local(['start',b,'80'],dir)]);
    await expect(local(['start',a,'80'],dir,refuse)).rejects.toThrow('input mismatch');
    const results=await Promise.all([a,b].map(job=>local(['resume',job],dir)));
    expect(results.map(r=>r.state)).toEqual(['verified','verified']);
    expect(results[0].digest).not.toBe(results[1].digest);
    await expect(local(['start',a],dir,refuse)).rejects.toThrow('input mismatch');
    expect((await local(['start',a,'01'],dir,refuse)).nodes).toEqual([]);
    expect(launches).toBe(0);
  } finally {rmSync(dir,{recursive:true,force:true})}
});
