import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {apply,serve,snapshot} from './control';
import type {Op} from './rdb';

// The control socket (control.ts) carries a node's tables to a command beside it, and its changes back:
// megabytes, more than a socket takes in one write, with characters of more than one byte.
test('a snapshot of megabytes, and changes of megabytes, arrive whole, characters split across chunks included',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-control-')),path=join(dir,'node.sock');
 const rows=Array.from({length:3000},(_,i)=>({id:i,log:`попытка ${i} · ✓ `.repeat(200)}));
 let got:Op[]=[];
 const server=serve(path,{changed:()=>{},state:()=>({}),snapshot:()=>({attempt_log:rows}),apply:ops=>{got=ops}});
 try{
  const t=await snapshot(path);
  expect(JSON.stringify(t).length).toBeGreaterThan(8_000_000);
  expect(t).toEqual({attempt_log:rows});
  const ops=rows.slice(0,1500).map(r=>({t:'attempt_log',k:'put',r} as unknown as Op));
  expect(await apply(path,ops)).toMatchObject({ok:true});
  expect(got).toEqual(ops);
 }finally{server.stop();rmSync(dir,{recursive:true,force:true})}
});
