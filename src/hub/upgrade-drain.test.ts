import {expect,test} from 'bun:test';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startHub,type StartedHub} from './testing';

const open=(h:StartedHub,number:number)=>h.hub.coord.open({repo:'octo/project',kind:'issue',number,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix',authorId:42}).id;
async function until(f:()=>boolean){
 const end=Date.now()+4000;
 while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(20)}
}
async function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'upgrade-'));
 let time=Date.now();
 const options={updates:{dir},now:()=>time};
 let h=await startHub(options);
 const read=(name:string)=>existsSync(join(dir,name))?readFileSync(join(dir,name),'utf8').trim():'';
 const write=(request:string)=>writeFileSync(join(dir,'drain'),request);
 async function pause(state='busy'){
  const nonce=read('drain-ready');
  expect(nonce).toBeTruthy();
  const request=nonce+' generation '+(time+10000);
  write(request);
  await until(()=>read('drain-ack')===request+' '+state);
  return request;
 }
 return {h,read,write,pause,advance:(ms:number)=>{time+=ms},cancel:()=>rmSync(join(dir,'drain')),
  async replace(){
   await h.stop();
   h=await startHub({...options,db:h.db});
   return h;
  },
  async stop(){await h.stop();rmSync(dir,{recursive:true,force:true})}};
}

test('sustained backlog: interruption and idle slot cost at the planned replacement',async()=>{
 for(const wait of [0,10]){
  const w=await fixture(),{h}=w;
  try{
   const node=h.pairNode(),a=await h.connect(node);
   await a.request('ready',{agents:2,projects:'all'});
   const ids=[1,2,3,4,5].map(n=>open(h,n));
   const short=await a.next('task.assign'),long=await a.next('task.assign');
   const at={task:long.task,attempt:1,n:0},entries=[{type:'assistant',text:'half'}],patch='diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+half\n';
   const start=h.hub.store.now();
   if(wait)await w.pause();
   await a.request('task.journal',{...at,entries});
   await a.request('task.checkpoint',{...at,patch});
   let idle=0;
   if(wait){
    w.advance(3000);
    await a.request('task.done',{task:short.task,attempt:1,output:'ok',patch:''});
    w.advance(7000);
    expect(h.hub.coord.pump()).toEqual([]);
    expect(h.db.count('attempt',{outcome:null})).toBe(1);
    idle=(h.hub.store.now()-h.hub.coord.task(ids[0]!)!.ended_at!)/1000;
   }
   const elapsed=(h.hub.store.now()-start)/1000;
   expect([elapsed,idle]).toEqual([wait,wait?7:0]);
   console.log({elapsed,idle_slot_seconds:idle,interrupted:h.db.count('attempt',{outcome:null})});
   // The old request still exists when the replacement starts.
   const replacement=await w.replace();
   const b=await replacement.connect(node);
   await b.request('ready',{agents:2,projects:'all'});
   const resumed=[await b.next('task.assign'),await b.next('task.assign')];
   expect(resumed.filter(x=>x.task===long.task)).toEqual([expect.objectContaining({attempt:2,journal:entries,patch})]);
   expect(replacement.hub.coord.task(ids[0]!)).toMatchObject(wait?{state:'done',attempts:1}:{attempts:2});
   expect(h.db.count('attempt',{task:Number(long.task),outcome:'lost'})).toBe(1);
   expect(h.db.count('attempt',{task:Number(long.task),outcome:null})).toBe(1);
  }finally{await w.stop()}
 }
});

test('direct handoff queues, a live parent can spawn, and waiting for approval cannot move cutoff',async()=>{
 const w=await fixture(),{h}=w,{coord}=h.hub;
 try{
  const a=await h.connect(h.pairNode()),b=await h.connect(h.pairNode());
  await a.request('ready',{agents:1,projects:'all'});
  const first=open(h,1);
  await a.next('task.assign');
  await b.request('ready',{agents:3,projects:'all'});
  const parent=open(h,2);
  await b.next('task.assign');
  await w.pause();
  expect(coord.handOff(coord.attempt(first,1)!,{to:`agent:${parent}`,note:'continue'})).toBeNull();
  const spawn=()=>coord.spawn(coord.attempt(parent,1)!,{role:'fix',title:'part',prompt:'help'}).id;
  const child=spawn();
  await until(()=>coord.task(child)!.attempts===1);
  expect(coord.waiting(parent,1,123)).toBe(true);
  w.advance(10000);
  const late=spawn();
  expect(coord.pump()).toEqual([]);
  expect(coord.task(first)!.attempts).toBe(1);
  expect(coord.task(late)!.attempts).toBe(0);
  // Even an abandoned backup releases admission without a restart.
  w.advance(30000);
  await until(()=>coord.task(first)!.attempts===2);
  expect(coord.task(parent)!.state).toBe('waiting');
  expect(coord.task(late)!.attempts).toBe(1);
 }finally{await w.stop()}
});

test('cancellation pumps a pending retry, preserves holds and rejects a replayed generation',async()=>{
 const w=await fixture(),{h}=w,{coord}=h.hub;
 try{
  const held=h.pairNode(),b=await h.connect(held);
  await b.request('ready',{agents:2,projects:'all'});
  coord.hold(held.pin,true,{login:'operator'});
  const a=await h.connect(h.pairNode());
  await a.request('ready',{agents:1,projects:'all'});
  const id=open(h,1);
  await a.next('task.assign');
  await a.request('ready',{agents:0,projects:'all'});
  await a.request('task.fail',{task:String(id),attempt:1,reason:'crashed'});
  const request=await w.pause('idle');
  await a.request('ready',{agents:1,projects:'all'});
  expect(coord.pump()).toEqual([]);
  expect(coord.task(id)).toMatchObject({state:'open',attempts:1});
  w.cancel();
  expect(await a.next('task.assign')).toMatchObject({task:String(id),attempt:2});
  const next=await w.pause();
  expect(next).not.toBe(request);
  const queued=open(h,2);
  await a.request('task.done',{task:String(id),attempt:2,output:'ok',patch:''});
  await until(()=>w.read('drain-ack')===next+' idle');
  expect(coord.task(queued)!.attempts).toBe(0);
  w.write(request);
  expect(await a.next('task.assign')).toMatchObject({task:String(queued),attempt:1});
  expect(h.db.exists('node',{pin:held.pin,hold:1})).toBe(true);
  expect(b.seen('task.assign')).toEqual([]);
 }finally{await w.stop()}
});
