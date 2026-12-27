import {expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';

// A day of the history is replaced by renames (rdb.ts, publishDays): the day aside as .old-DAY, the
// staged .stage-DAY in its place. Killed at a chosen rename (fixtures/rdb-interrupt.ts), the database
// opens with exactly what was committed, and keeps it across further interruptions and opens.

type Step=['e',number,number]|['u',number]|['d',number];
const day=86_400_000,t0=Date.UTC(2026,11,10);

/** rdb-writer.ts's transactions: event i (days apart every 40), event i-10 changed at every 17th, i-20 removed at every 29th. */
function writerPlan(n:number):Step[][]{
 return Array.from({length:n},(_,k)=>{
  const i=k+1,steps:Step[]=[['e',i,Math.floor(i/40)]];
  if(i%17===0)steps.push(['u',i-10]);
  if(i%29===0)steps.push(['d',i-20]);
  return steps;
 });
}

/** Runs the plan in a writer; with a rename, the writer must be killed at it. Returns its last acknowledgement. */
async function run(dir:string,every:number,rename:string,plan:Step[][]){
 const child=Bun.spawn([process.execPath,join(import.meta.dir,'fixtures','rdb-interrupt.ts'),dir,String(every),rename,JSON.stringify(plan)],{stdout:'pipe',stderr:'pipe'});
 const timer=setTimeout(()=>child.kill(9),20_000);
 const [out,err]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text()]);
 await child.exited;
 clearTimeout(timer);
 if(rename==='-'){if(child.exitCode!==0)throw new Error(`Writer failed (${child.exitCode} ${child.signalCode}): ${err}`)}
 else if(child.signalCode!=='SIGKILL'||child.exitCode!==null)throw new Error(`Writer was not killed at ${rename} (${child.exitCode}): ${err}`);
 return Number(out.trim().split('\n').at(-1)||0);
}

/** Opens the database and checks it holds exactly the plan's first `counter` transactions, and no day aside but `keep`. */
function check(dir:string,plan:Step[][],counter:number,keep:string[]=[]){
 const want=new Map<number,{ts:number,data:string}>();
 for(const steps of plan.slice(0,counter))for(const s of steps){
  if(s[0]==='e')want.set(s[1],{ts:t0+s[2]*day+s[1],data:JSON.stringify({i:s[1]})});
  else if(s[0]==='u')want.get(s[1])!.data=JSON.stringify({i:s[1],changed:true});
  else want.delete(s[1]);
 }
 const db=new Rdb({dir});
 try{
  expect(Number(db.get('mute',{who:'counter'})?.at??0)).toBe(counter);
  const ev=db.find('event',{},{order:'seq'});
  expect(new Set(ev.map(e=>e.seq)).size).toBe(ev.length);
  const got=ev.map(({seq:_,...e})=>e).sort((a,b)=>Number(a.subject)-Number(b.subject));
  expect(got).toEqual([...want].sort((a,b)=>a[0]-b[0]).map(([i,w])=>({ts:w.ts,type:'t',subject:String(i),data:w.data,public:0})));
 }finally{db.close()}
 expect(readdirSync(join(dir,'events')).filter(n=>n.startsWith('.')&&n!=='.sym').sort()).toEqual([...keep].sort());
}

async function withDir(fn:(dir:string)=>Promise<void>){
 const dir=mkdtempSync(join(tmpdir(),'rdb-recovery-'));
 try{await fn(dir)}finally{rmSync(dir,{recursive:true,force:true})}
}

test('killed between moving a day aside and putting its replacement in place, no event is lost, through counter 61',()=>withDir(async dir=>{
 const plan=writerPlan(61);
 // Checkpoints every 20; the change to event 41 at 51 replaces the day that starts with event 40.
 expect(await run(dir,20,'2026.12.11>.old-2026.12.11@1:after',plan)).toBe(50);
 expect(readdirSync(join(dir,'events')).sort()).toEqual(['.old-2026.12.11','.stage-2026.12.11','2026.12.10']);
 check(dir,plan,51);
 check(dir,plan,51);
 expect(await run(dir,20,'-',plan)).toBe(61);
 check(dir,plan,61);
 check(dir,plan,61);
}),60_000);

test('killed again while opening, in recovery and in replay, the history stays as committed',()=>withDir(async dir=>{
 const plan=writerPlan(61);
 await run(dir,20,'2026.12.11>.old-2026.12.11@1:after',plan);
 // Opening: killed before and after the day aside goes back, then while the AOF's change to event 41 replaces the day again.
 for(const at of ['.old-2026.12.11>2026.12.11@1:before','.old-2026.12.11>2026.12.11@1:after','2026.12.11>.old-2026.12.11@1:after','.stage-2026.12.11>2026.12.11@1:before','.stage-2026.12.11>2026.12.11@1:after']){
  await run(dir,20,at,plan.slice(0,51));
 }
 check(dir,plan,51);
 // Opening applies the change to event 41 again until the next checkpoint: killed there before writing on.
 expect(await run(dir,20,'2026.12.11>.old-2026.12.11@1:after',plan)).toBe(0);
 check(dir,plan,51);
 // Writing on: killed as the removal of event 38 at 58 replaces the first day, then to the end.
 expect(await run(dir,20,'2026.12.10>.old-2026.12.10@1:after',plan)).toBe(57);
 check(dir,plan,58);
 expect(await run(dir,20,'-',plan)).toBe(61);
 check(dir,plan,61);
}),60_000);

test('two transactions on one day: killed at each rename of the second checkpoint, both events stay',async()=>{
 const plan:Step[][]=[[['e',1,0]],[['e',2,0]]];
 for(const at of ['2026.12.10>.old-2026.12.10@1:before','2026.12.10>.old-2026.12.10@1:after','.stage-2026.12.10>2026.12.10@2:before','.stage-2026.12.10>2026.12.10@2:after']){
  await withDir(async dir=>{
   await run(dir,1,at,plan);
   check(dir,plan,2);
   check(dir,plan,2);
   expect(await run(dir,1,'-',[...plan,[['e',3,0]]])).toBe(3);
   check(dir,[...plan,[['e',3,0]]],3);
  });
 }
},60_000);

test('a new day killed before it is in place comes back through the AOF; its stage, even incomplete, is never put in place',()=>withDir(async dir=>{
 const plan=writerPlan(41);
 // The checkpoint at 40 writes the day that event 40 starts.
 expect(await run(dir,20,'.stage-2026.12.11>2026.12.11@1:before',plan)).toBe(39);
 rmSync(join(dir,'events','.stage-2026.12.11','event','data'),{recursive:true,force:true});
 check(dir,plan,40);
 expect(await run(dir,20,'-',plan)).toBe(41);
 check(dir,plan,41);
}),60_000);

test('an incomplete stage beside a day moved aside is never put in place',()=>withDir(async dir=>{
 const plan=writerPlan(61);
 await run(dir,20,'2026.12.11>.old-2026.12.11@1:after',plan);
 rmSync(join(dir,'events','.stage-2026.12.11','event','data'),{recursive:true,force:true});
 check(dir,plan,51);
}),60_000);

test('a day left aside after its replacement is in place never comes back, nor do the events removed from it, an emptied day included',async()=>{
 // Event 1 alone on the first day, then removed: its day is emptied; event 3 removed from the second day.
 const plan:Step[][]=[[['e',1,0]],[['e',2,1]],[['e',3,1]],[['d',1]],[['d',3]],[['e',4,1]]];
 for(const [at,counter] of [['.stage-2026.12.10>2026.12.10@2:after',4],['.stage-2026.12.11>2026.12.11@3:after',5],['2026.12.10>.old-2026.12.10@1:after',4],['2026.12.11>.old-2026.12.11@2:after',5]] as const){
  await withDir(async dir=>{
   await run(dir,1,at,plan);
   check(dir,plan,counter);
   check(dir,plan,counter);
   expect(await run(dir,1,'-',plan)).toBe(6);
   check(dir,plan,6);
  });
 }
},60_000);

test('entries in the history\'s root that a rewrite did not make, and their contents, are left alone',()=>withDir(async dir=>{
 const plan=writerPlan(61);
 expect(await run(dir,20,'2026.12.11>.old-2026.12.11@1:after',plan)).toBe(50);
 // Names like a rewrite's, but not one of a real day's: each with a file in it, a plain file too.
 const keep=['.old-notes','.stage-keep','.old-2026.13.99','.stage-2026.12.11.bak','.old-2026.12.1','.oldfoo'];
 for(const n of keep){mkdirSync(join(dir,'events',n));writeFileSync(join(dir,'events',n,'kept'),n)}
 writeFileSync(join(dir,'events','.old-file'),'file');
 keep.push('.old-file');
 check(dir,plan,51,keep);
 check(dir,plan,51,keep);
 expect(await run(dir,20,'-',plan)).toBe(61);
 check(dir,plan,61,keep);
 for(const n of keep)expect(readFileSync(n==='.old-file'?join(dir,'events',n):join(dir,'events',n,'kept'),'utf8')).toBe(n==='.old-file'?'file':n);
}),60_000);
