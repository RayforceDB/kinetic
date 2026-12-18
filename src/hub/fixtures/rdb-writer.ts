// A process for rdb-crash.test.ts: writes transactions until it is killed, each an event (days apart
// every 40), a counter, now and then a change to an earlier event and a removal of one; it prints each
// transaction's number once it is committed.
import {Rdb} from '../rdb';
const db=new Rdb({dir:process.argv[2]!,checkpointEvery:Number(process.argv[3]??25)});
let i=Number(db.get('mute',{who:'counter'})?.at??0);
const day=86_400_000,t0=Date.UTC(2026,11,10);
for(;;){
 i++;
 db.tx(()=>{
  db.insert('event',{ts:t0+Math.floor(i/40)*day+i,type:'t',subject:String(i),data:JSON.stringify({i}),public:0});
  db.upsert('mute',{who:'counter',at:i});
  if(i%17===0)db.update('event',{subject:String(i-10)},{data:JSON.stringify({i:i-10,changed:true})});
  if(i%29===0)db.delete('event',{subject:String(i-20)});
 });
 db.maybeCheckpoint();
 process.stdout.write(i+'\n');
}
