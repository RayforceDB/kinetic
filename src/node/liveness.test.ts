import {expect,test} from 'bun:test';
import {generateKeyPairSync} from 'node:crypto';
import {codes,fail,notify,PROTOCOL,reply} from '../shared/bus';
import {Rdb} from './rdb';
import {outbox} from './outbox';
import {busClient} from './bus-client';

for(const phase of ['hello','auth','online'])test(`silent ${phase} recovers, legacy and current replies keep the replacement live`,async()=>{
 const db=new Rdb(),box=outbox(db),sockets:Socket[]=[];
 let probes=0,acks=0;
 class Socket{
  constructor(){sockets.push(this)}
  onmessage!:(e:{data:string})=>void;
  onclose!:()=>void;
  receive(m:unknown){this.onmessage({data:JSON.stringify(m)})}
  terminated=false;
  terminate(){this.terminated=true}
  close(){}
  hello(){this.receive(notify('hello',{protocol:PROTOCOL,nonce:'test',now:1}))}
  sent:string[]=[];
  send(raw:string){
   const {id,method}=JSON.parse(raw);this.sent.push(method);
   if(method==='auth'&&(sockets.length>1||phase==='online'))this.receive(reply(id,{ok:true}));
   if(method==='node.ping'&&sockets.length===1&&acks<4){
    box.put('task.yield',{task:String(10+acks++),attempt:1,reason:'limit'});
   }
   if(method==='task.yield'&&acks>0)this.receive(reply(id,{ok:true}));
   if(method==='node.ping'&&sockets.length>1)this.receive(++probes<=4?fail(id,codes.method,'legacy'):reply(id,{ok:true}));
  }
 }
 const bus=busClient({url:'ws://test.invalid',WebSocket:Socket as unknown as typeof WebSocket,
  key:generateKeyPairSync('ed25519').privateKey,publicKey:'test',outbox:box,probeMs:10,random:()=>0,
  ready:()=>({agents:1,projects:'all'}),assign:()=>({ok:true}),cancel:()=>{}});
 try{
  bus.start();const first=sockets[0]!;if(phase!=='hello')first.hello();
  expect(bus.online()).toBe(phase==='online');
  box.put('task.yield',{task:'1',attempt:1,reason:'limit'});
  async function until(f:()=>boolean){for(let i=0;i<200&&!f();i++)await Bun.sleep(5);expect(f()).toBe(true)}
  await until(()=>sockets.length===2);
  if(phase==='online')expect(acks).toBe(4);
  expect(first.terminated).toBe(true);expect(bus.online()).toBe(false);
  sockets[1]!.hello();first.onclose();first.hello();
  expect(sockets[1]!.sent.slice(0,3)).toEqual(['auth','task.yield','ready']);
  await until(()=>probes>=8);expect(bus.online()).toBe(true);
  bus.stop();const n=probes;await Bun.sleep(45);expect(probes).toBe(n);
 }finally{bus.stop();db.close()}
});
