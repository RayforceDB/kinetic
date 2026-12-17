import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';

// The database survives its process being killed at any moment (rdb.ts): after each kill it opens
// with exactly the transactions committed before it, the history's days and the checkpoints included.
test('killed while writing, the database opens with what was committed and nothing else',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'rdb-crash-'));
 try{
  let acked=0;
  for(let round=0;round<6;round++){
   const child=Bun.spawn([process.execPath,join(import.meta.dir,'fixtures','rdb-writer.ts'),dir,'20'],{stdout:'pipe',stderr:'ignore'});
   let text='';const reader=child.stdout.getReader();
   const until=Date.now()+150+round*60;
   while(Date.now()<until){const r=await Promise.race([reader.read(),Bun.sleep(20).then(()=>null)]);if(r&&!r.done)text+=new TextDecoder().decode(r.value)}
   child.kill(9);await child.exited;
   const last=Number(text.trim().split('\n').at(-1)||0);if(last)acked=last;
   const db=new Rdb({dir});
   try{
    const counter=Number(db.get('mute',{who:'counter'})?.at??0);
    // Committed before the kill; at most the one being printed further.
    expect(counter).toBeGreaterThanOrEqual(acked);
    const ev=db.find('event',{},{order:'seq'});
    const deleted=new Set<number>();for(let k=29;k<=counter;k+=29)deleted.add(k-20);
    const subjects=ev.map(e=>Number(e.subject));
    expect(new Set(ev.map(e=>e.seq)).size).toBe(ev.length);
    expect(subjects.sort((a,b)=>a-b)).toEqual(Array.from({length:counter},(_,k)=>k+1).filter(k=>!deleted.has(k)));
    for(let k=17;k<=counter;k+=17)if(!deleted.has(k-10))expect(JSON.parse(ev.find(e=>e.subject===String(k-10))!.data)).toEqual({i:k-10,changed:true});
   }finally{db.close()}
  }
  expect(acked).toBeGreaterThan(20);
 }finally{rmSync(dir,{recursive:true,force:true})}
},60_000);
