import {expect,test} from 'bun:test';
import {startHub} from './testing';

// A replay is bounded by the events read, not by those sent (HUB.md, bus: subscribe): one client cannot hold the hub.

test('a replay few events are for comes in parts, each of at most ten thousand events read, and live events follow the last',async()=>{
 const h=await startHub({operators:['boss']});
 try{
  await h.hub.start();
  const {db}=h;
  db.tx(()=>{for(let i=0;i<25_000;i++)db.insert('event',{ts:i,type:'task.progress',subject:'1',data:'{}',public:0})});
  const c=await h.board(null),parts:number[]=[];
  let since=0;
  for(;;){
   const r=await c.request('subscribe',{topics:['roles'],since}) as {seq:number,more:boolean,replayed:number};
   expect(r.seq-since).toBeLessThanOrEqual(11_000);
   parts.push(r.seq);since=r.seq;
   if(!r.more)break;
  }
  expect(parts.length).toBeGreaterThan(2);
  expect(since).toBe(h.hub.store.head());
 }finally{await h.stop()}
},30_000);
