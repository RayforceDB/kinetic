import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {codes,fail,notify,PROTOCOL,reply} from '../shared/bus';
import {runAgent} from './agent-run';
import {busClient} from './bus-client';
import {assignment,fixtureRepo} from './fixtures';
import {outbox} from './outbox';

// No server or network. Drive the real outbox and response parser by hand.
function fixture(){
 const db=new Database(':memory:'),box=outbox(db);
 let socket!:Socket;
 class Socket{
  constructor(){socket=this}
  onmessage!:(e:{data:string})=>void;
  onclose!:()=>void;
  send(_raw:string){}
  close(){}
 }
 const receive=(m:unknown)=>socket.onmessage({data:JSON.stringify(m)});
 const bus=busClient({url:'ws://test.invalid',WebSocket:Socket as unknown as typeof WebSocket,
  key:generateKeyPairSync('ed25519').privateKey,publicKey:'test',outbox:box,
  ready:()=>({agents:1,projects:'all'}),assign:()=>({ok:true}),cancel:()=>{}});
 bus.start();receive(notify('hello',{protocol:PROTOCOL,nonce:'test',now:1}));receive(reply('r1',{ok:true}));
 const submit=(task:string)=>bus.submitDone({task,attempt:1,output:'ok',patch:''},new AbortController().signal);
 return {bus,box,receive,submit,drop:()=>socket.onclose(),close(){bus.stop();db.close()}};
}
test('only the exact live outbox request with affirmative result earns a receipt',async()=>{
 const t=fixture();
 try{
  const a=t.submit('a'),b=t.submit('b');
  t.receive(reply('o01',{ok:true}));t.receive(reply('o2',{ok:true,duplicate:true}));
  expect(await b).toBe(true);expect(t.box.size()).toBe(1);
  t.receive(fail('o1',codes.stale,'stale'));expect(await a).toBe(false);expect(t.box.size()).toBe(0);
  for(const result of [false,null,{}, {ok:false},{ok:1}]){
   const ack=t.submit('c');t.receive(reply(`o${t.box.pending()[0].id}`,result));expect(await ack).toBe(false);
  }
  const retry=t.submit('d'),id=`o${t.box.pending()[0].id}`;
  t.receive(fail(id,codes.busy,'busy'));t.receive(reply(id,{ok:true}));
  expect(await retry).toBe(false);expect(t.box.size()).toBe(1);
 }finally{t.close()}
});
test('disconnect and offline enqueue preserve delivery but forfeit sealing',async()=>{
 const t=fixture();
 try{
  const ack=t.submit('a');t.drop();t.receive(reply('o1',{ok:true}));
  expect(await ack).toBe(false);expect(await t.submit('b')).toBe(false);expect(t.box.size()).toBe(2);
 }finally{t.close()}
});
test('stop while awaiting task.done revokes scratch completion even with a late ACK',async()=>{
 const state=mkdtempSync(join(import.meta.dir,'.ack-test-')),t=fixture();
 try{
  const {gitBase}=fixtureRepo(state),bin=join(state,'fake');
  writeFileSync(bin,`#!/bin/sh
cat >/dev/null
echo '{"type":"result","subtype":"success","result":"ok","is_error":false}'
`,{mode:0o700});
  let sealed=0;
  const queued=Promise.withResolvers<number>();
  t.box.listen(item=>{if(item.method==='task.done')queued.resolve(item.id)});
  const run=runAgent(assignment(),{gitBase,state,bin,work:join(state,'work'),send:t.box.put,submitDone:t.bus.submitDone,
   beginScratch:()=>({temp:state,async complete(){sealed++}})});
  const id=await queued.promise;expect(sealed).toBe(0);
  run.stop('stopped');t.receive(reply(`o${id}`,{ok:true}));await run.end;
  expect(sealed).toBe(0);expect(t.box.pending().some(i=>i.method==='task.yield')).toBe(false);
 }finally{t.close();rmSync(state,{recursive:true,force:true})}
});
test('silence expires only the receipt, not the durable report',async()=>{
 const t=fixture();
 try{
  expect(await t.submit('a')).toBe(false);expect(t.box.size()).toBe(1);
  t.receive(reply('o1',{ok:true}));expect(t.box.size()).toBe(0);
 }finally{t.close()}
},8000);
test('a confirmed run waits for asynchronous scratch completion',async()=>{
 const state=mkdtempSync(join(import.meta.dir,'.ack-test-'));
 try{
  const {gitBase}=fixtureRepo(state),bin=join(state,'fake');
  writeFileSync(bin,`#!/bin/sh
cat >/dev/null
echo '{"type":"result","subtype":"success","result":"ok","is_error":false}'
`,{mode:0o700});
  const events:string[]=[];
  const run=runAgent(assignment(),{gitBase,state,bin,work:join(state,'work'),send:()=>{},
   submitDone:async()=>{events.push('ack');return true},
   beginScratch:()=>({temp:state,async complete(){
    await new Promise<void>(resolve=>setImmediate(resolve));events.push('sealed');
   }})});
  expect((await run.end).outcome).toBe('done');expect(events).toEqual(['ack','sealed']);
 }finally{rmSync(state,{recursive:true,force:true})}
});
