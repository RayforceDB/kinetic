import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';

function writer(args:string[]){
 return Bun.spawn([process.execPath,...args],{stdout:'pipe',stderr:'ignore'});
}

async function acknowledgements(output:ReadableStream<Uint8Array>,commit:(i:number)=>void){
 const decoder=new TextDecoder();
 let pending='';
 for await(const chunk of output){
  const lines=(pending+decoder.decode(chunk,{stream:true})).split('\n');
  pending=lines.pop()!;
  for(const line of lines){
   const i=Number(line);
   if(!Number.isSafeInteger(i)||i<=0)throw new Error('Invalid writer acknowledgement: '+line);
   commit(i);
  }
 }
}

// The timer kills the writer, so the same reader can drain its pipe through EOF.
async function crash(child:ReturnType<typeof writer>,target:number,windowMs:number,waitMs=8000){
 let last=0,ready=false,timedOut=false,killed=false;
 let timer=setTimeout(()=>{timedOut=true;child.kill(9)},waitMs);
 try{
  await acknowledgements(child.stdout,i=>{
   last=i;
   if(!ready&&!timedOut&&i>=target){
    ready=true;
    clearTimeout(timer);
    timer=setTimeout(()=>{killed=true;child.kill(9)},windowMs);
   }
  });
 }finally{
  clearTimeout(timer);
  if(!killed&&!timedOut)child.kill(9);
  await child.exited;
 }
 if(timedOut)throw new Error(`Timed out waiting for writer acknowledgement ${target} (last ${last})`);
 if(!killed||child.signalCode!=='SIGKILL')throw new Error(`Writer exited before scheduled kill (last acknowledgement ${last})`);
 return last;
}

test('the kill window starts after a slow writer acknowledges progress',async()=>{
 const start=performance.now();
 const child=writer(['-e','await Bun.sleep(650);console.log(1);await Bun.sleep(10000)']);
 expect(await crash(child,1,150)).toBe(1);
 expect(performance.now()-start).toBeGreaterThanOrEqual(790);
 expect(child.stdout.locked).toBe(false);
});

test('delayed, split and batched acknowledgements count once, only through the last newline',async()=>{
 const seen:number[]=[];
 const output=new ReadableStream<Uint8Array>({
  async start(controller){
   for(const chunk of ['2','1\n22\n2','3\n24']){
    await Bun.sleep(50);
    controller.enqueue(new TextEncoder().encode(chunk));
   }
   controller.close();
  }
 });
 await acknowledgements(output,i=>seen.push(i));
 expect(seen).toEqual([21,22,23]);
 expect(output.locked).toBe(false);
});

test('a silent writer, early exit or invalid acknowledgement fails and leaves no writer or reader',async()=>{
 const silent=writer(['-e','await Bun.sleep(10000)']);
 await expect(crash(silent,1,150,100)).rejects.toThrow('Timed out');
 expect(silent.signalCode).toBe('SIGKILL');
 expect(silent.stdout.locked).toBe(false);
 const early=writer(['-e','process.exit(0)']);
 await expect(crash(early,1,150)).rejects.toThrow('exited before scheduled kill');
 expect(early.exitCode).toBe(0);
 expect(early.stdout.locked).toBe(false);
 const invalid=writer(['-e','console.log("bad");await Bun.sleep(10000)']);
 await expect(crash(invalid,1,150)).rejects.toThrow('Invalid writer acknowledgement');
 expect(invalid.signalCode).toBe('SIGKILL');
 expect(invalid.stdout.locked).toBe(false);
});

// The database survives its process being killed at any moment (rdb.ts): after each kill it opens
// with exactly the transactions committed before it, the history's days and the checkpoints included.
test('killed while writing, the database opens with what was committed and nothing else',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'rdb-crash-'));
 try{
  let acked=0;
  for(let round=0;round<6;round++){
   const child=writer([join(import.meta.dir,'fixtures','rdb-writer.ts'),dir,'20']);
   // Pace progress to reach 42 commits (checkpoints every 20, next history day at 40).
   // Each subsequent writer must acknowledge a new commit before its window starts.
   acked=await crash(child,Math.max(acked+1,7*(round+1)),150+round*60);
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
