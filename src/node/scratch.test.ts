import {afterEach,beforeEach,expect,test,spyOn} from 'bun:test';
import {Rdb} from './rdb';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,linkSync,lstatSync,mkdirSync,readdirSync,readFileSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {basename,join} from 'node:path';
import {taskScratch} from './scratch';
import {assignment,fixtureDir,fixtureRepo} from './fixtures';
import {runAgent} from './agent-run';

let state:string,db:Rdb,scratch:ReturnType<typeof taskScratch>;
const previous=process.env.KINETIC_ALLOW_CLEANUP;
const previousAuto=process.env.KINETIC_AUTO_CLEANUP;
const linux=test.skipIf(process.platform!=='linux');
beforeEach(()=>{
 delete process.env.KINETIC_AUTO_CLEANUP;
 state=fixtureDir('kinetic-scratch-test-');
 process.env.KINETIC_ALLOW_CLEANUP='1';
 db=new Rdb();scratch=taskScratch(db,state);
});
afterEach(()=>{
 if(previousAuto===undefined)delete process.env.KINETIC_AUTO_CLEANUP;else process.env.KINETIC_AUTO_CLEANUP=previousAuto;
 if(previous===undefined)delete process.env.KINETIC_ALLOW_CLEANUP;else process.env.KINETIC_ALLOW_CLEANUP=previous;
 db.close();rmSync(state,{recursive:true,force:true});
});
async function done(){
 const a=scratch.begin()!;
 mkdirSync(join(a.temp,'sub'));writeFileSync(join(a.temp,'sub','x'),'hello');await a.complete();return a.temp;
}
linux('only sealed scratch survives restart as eligible; preview is read only, opaque and single-use',async()=>{
 const active=scratch.begin()!.temp,finished=await done();
 for(const name of ['cache','work','tools'])mkdirSync(join(state,name));
 for(const name of ['cache/data','work/journal.jsonl','work/previous.patch','tools/compiler','task-temp-v1/unknown'])writeFileSync(join(state,name),'keep');
 const {preview,apply}=taskScratch(db,state).cleanup;
 const p=await preview();expect(p).toMatchObject({count:1,estimatedBytes:5});expect(JSON.stringify(p)).not.toContain(state);
 expect((await apply(finished)).status).toBe('stale');expect(existsSync(finished)).toBe(true);
 expect(await apply(p.token)).toEqual({status:'applied',removed:1,estimatedBytes:5});
 expect(existsSync(finished)).toBe(false);expect((await apply(p.token)).status).toBe('stale');expect((await preview()).count).toBe(0);
 expect(existsSync(active)).toBe(true);
 for(const name of ['cache/data','work/journal.jsonl','work/previous.patch','tools/compiler','task-temp-v1/unknown'])expect(readFileSync(join(state,name),'utf8')).toBe('keep');
});
linux('owner must allow deletion both at preview and apply',async()=>{
 const dir=await done(),{preview,apply}=scratch.cleanup,p=await preview();delete process.env.KINETIC_ALLOW_CLEANUP;
 expect((await apply(p.token)).status).toBe('disabled');expect(scratch.begin()).toBeUndefined();
 const q=await preview();expect(q.allowed).toBe(false);process.env.KINETIC_ALLOW_CLEANUP='1';
 expect((await apply(q.token)).status).toBe('disabled');expect(existsSync(dir)).toBe(true);
});
linux('superseded, expanded and changed snapshots fail before any deletion',async()=>{
 const first=await done(),{preview,apply}=scratch.cleanup,p=await preview(),q=await preview();
 expect((await apply(p.token)).status).toBe('stale');const second=await done();expect((await apply(q.token)).status).toBe('stale');
 const both=await preview();writeFileSync(join(second,'sub','x'),'changed');
 expect((await apply(both.token)).status).toBe('stale');expect((await preview()).count).toBe(1);expect(existsSync(first)).toBe(true);
});
linux('linked files, forged paths and nested or ancestor symlink swaps are not candidates',async()=>{
 const target=join(state,'valuable');writeFileSync(target,'keep');
 const a=scratch.begin()!,b=scratch.begin()!;symlinkSync(target,join(a.temp,'link'));linkSync(target,join(b.temp,'link'));await a.complete();await b.complete();
 db.insert('completed_scratch',{id:'../valuable',seal:'bogus',finished:1});
 const {preview,apply}=scratch.cleanup;expect((await preview()).count).toBe(0);
 const dir=await done(),p=await preview();renameSync(join(dir,'sub'),join(dir,'saved'));symlinkSync(state,join(dir,'sub'));
 expect((await apply(p.token)).status).toBe('stale');expect((await preview()).count).toBe(0);
 await done();const q=await preview();renameSync(join(state,'task-temp-v1'),join(state,'moved'));symlinkSync(join(state,'moved'),join(state,'task-temp-v1'));
 expect((await apply(q.token)).status).toBe('stale');expect(scratch.begin()).toBeUndefined();expect(readFileSync(target,'utf8')).toBe('keep');
});
linux('only a successful synthetic run with an affirmative ACK seals agent TMPDIR',async()=>{
 const {gitBase}=fixtureRepo(state),bin=join(state,'fake');
 writeFileSync(bin,`#!/bin/sh
cat >/dev/null
printf abc > "$TMPDIR/from-agent"
echo '{"type":"result","subtype":"success","result":"ok","is_error":false}'
exit "$STATUS"
`,{mode:0o700});
 const run=(STATUS:string,ack?:boolean)=>runAgent(assignment(),{gitBase,state,bin,work:join(state,'work'),send:()=>{},submitDone:ack===undefined?undefined:async()=>ack,env:{STATUS},beginScratch:scratch.begin}).end;
 expect((await run('1',true)).outcome).toBe('failed');expect((await scratch.cleanup.preview()).count).toBe(0);
 for(const ack of [undefined,false]){expect((await run('0',ack)).outcome).toBe('done');expect((await scratch.cleanup.preview()).count).toBe(0)}
 expect((await run('0',true)).outcome).toBe('done');expect(await scratch.cleanup.preview()).toMatchObject({count:1,estimatedBytes:3});
});
linux('expired previews are refused even with no changes',async()=>{
 const dir=await done(),{preview,apply}=scratch.cleanup,p=await preview();
 const clock=spyOn(performance,'now').mockReturnValue(performance.now()+61_000);
 try{expect((await apply(p.token)).status).toBe('stale')}finally{clock.mockRestore()}
 expect(existsSync(dir)).toBe(true);
});
linux('swap after final inventory, during claim, cannot redirect deletion',async()=>{
 const dir=await done(),{preview,apply}=scratch.cleanup,p=await preview();
 const saved=join(state,'saved');
 const del=db.delete.bind(db);
 const claim=spyOn(db,'delete').mockImplementation((table,...args)=>{
  const result=del(table,...args);
  if(table==='completed_scratch'){renameSync(dir,saved);symlinkSync(saved,dir)}
  return result;
 });
 try{expect(await apply(p.token)).toMatchObject({status:'partial',removed:0})}finally{claim.mockRestore()}
 expect(readFileSync(join(saved,'sub','x'),'utf8')).toBe('hello');
});
linux('persistent-looking data disqualifies even a managed tree',async()=>{
 for(const name of ['journal.jsonl','previous.patch','cache','.kinetic']){
  const a=scratch.begin()!;writeFileSync(join(a.temp,name),'keep');await a.complete();
 }
 expect((await scratch.cleanup.preview()).count).toBe(0);
});
linux('auto needs both owner flags and leaves older previews, active and unknown trees alone',async()=>{
 const older=await done(),p=await scratch.cleanup.preview();
 process.env.KINETIC_AUTO_CLEANUP='1';delete process.env.KINETIC_ALLOW_CLEANUP;
 expect(scratch.begin()).toBeUndefined();process.env.KINETIC_ALLOW_CLEANUP='1';
 const active=scratch.begin()!,unknown=join(state,'task-temp-v1','unknown');mkdirSync(unknown);
 // No scan of the records: a claim reads only its own record.
 const find=spyOn(db,'find');
 try{
  expect(existsSync(await done())).toBe(false);
  expect(find.mock.calls.filter(([table,where])=>table==='completed_scratch'&&!Object.keys(where??{}).length)).toEqual([]);
 }finally{find.mockRestore()}
 for(const path of [older,active.temp,unknown])expect(existsSync(path)).toBe(true);
 expect(await scratch.cleanup.apply(p.token)).toMatchObject({status:'applied',removed:1});
});
linux('auto rechecks the seal after recording completion and cannot reseal changed data',async()=>{
 process.env.KINETIC_AUTO_CLEANUP='1';
 const a=scratch.begin()!,file=join(a.temp,'data');writeFileSync(file,'original');
 const put=db.insert.bind(db);
 const insert=spyOn(db,'insert').mockImplementation((table,...args)=>{
  const result=put(table,...args);
  if(table==='completed_scratch')writeFileSync(file,'changed');
  return result;
 });
 try{await a.complete()}finally{insert.mockRestore()}
 await a.complete();expect(readFileSync(file,'utf8')).toBe('changed');expect((await scratch.cleanup.preview()).count).toBe(0);
});
linux('auto removes successful synthetic agent temp but not failed or stopped attempts',async()=>{
 process.env.KINETIC_AUTO_CLEANUP='1';
 const {gitBase}=fixtureRepo(state),bin=join(state,'fake-auto');
 writeFileSync(bin,`#!/bin/sh
cat >/dev/null
echo '{"type":"result","subtype":"success","result":"ok","is_error":false}'
exit "$STATUS"
`,{mode:0o700});
 for(const mode of ['failed','cancelled','done'] as const){
  let temp='';
  const run=runAgent(assignment(),{gitBase,state,bin,work:join(state,'work'),send:()=>{},submitDone:async()=>true,env:{STATUS:mode==='failed'?'1':'0'},
   beginScratch:()=>{const a=scratch.begin()!;temp=a.temp;if(mode==='cancelled')queueMicrotask(()=>run.stop('cancel'));return a}});
  expect((await run.end).outcome).toBe(mode);expect(temp).not.toBe('');expect(existsSync(temp)).toBe(mode!=='done');
 }
 expect((await scratch.cleanup.preview()).count).toBe(0);
});
// Batch size and restart, not speed: a frozen clock keeps the 3.5 s request budget from cutting a
// slow apply short. Partial progress under an expiring budget is covered separately below.
linux('257 sealed records drain in one-use batches across a database restart',async()=>{
 const file=join(state,'node.rdb'),clock=spyOn(performance,'now').mockReturnValue(performance.now());
 try{
  // Fixture, not behaviour: each tree is sealed for real, but into the in-memory database, and the
  // 257 records then reach the on-disk one in a single transaction rather than 257 durable commits.
  const dirs:string[]=[];
  for(let i=0;i<257;i++)dirs.push(await done());
  const records=db.find<{id:string}>('completed_scratch');expect(records.map(r=>r.id)).toEqual(dirs.map(dir=>basename(dir)));
  db.close();db=new Rdb({dir:file});db.tx(()=>{for(const record of records)db.insert('completed_scratch',record)});
  scratch=taskScratch(db,state);const {preview,apply}=scratch.cleanup;
  const p=await preview();expect(p).toMatchObject({count:256,estimatedBytes:1280,more:true});
  expect(dirs.every(dir=>existsSync(dir))).toBe(true);
  expect(await apply(p.token)).toEqual({status:'applied',removed:256,estimatedBytes:1280});
  expect((await apply(p.token)).status).toBe('stale');
  expect(dirs.filter(dir=>existsSync(dir))).toEqual(dirs.slice(256));
  const pending=await preview();expect(pending.count).toBe(1);
  db.close();db=new Rdb({dir:file});const restarted=taskScratch(db,state).cleanup;
  expect((await restarted.apply(pending.token)).status).toBe('stale');expect(existsSync(dirs[256])).toBe(true);
  const q=await restarted.preview();expect(q).toMatchObject({count:1,more:false,estimatedBytes:5});
  expect(await restarted.apply(q.token)).toEqual({status:'applied',removed:1,estimatedBytes:5});
  expect(existsSync(dirs[256])).toBe(false);expect((await restarted.preview()).count).toBe(0);
 }finally{clock.mockRestore()}
});
linux('a budget expiring after the second of three claims stops partway; a fresh preview after restart drains the rest',async()=>{
 db.close();const file=join(state,'node.rdb');db=new Rdb({dir:file});scratch=taskScratch(db,state);
 const start=performance.now(),clock=spyOn(performance,'now').mockReturnValue(start);
 try{
  const [first,second,third]=[await done(),await done(),await done()],{preview,apply}=scratch.cleanup;
  const p=await preview();expect(p).toMatchObject({count:3,more:false,estimatedBytes:15});
  const del=db.delete.bind(db);let claims=0;
  const claim=spyOn(db,'delete').mockImplementation((table,...args)=>{
   const result=del(table,...args);
   if(table==='completed_scratch'&&++claims===2)clock.mockReturnValue(start+5000);
   return result;
  });
  try{expect(await apply(p.token)).toEqual({status:'partial',removed:1,estimatedBytes:5})}finally{claim.mockRestore()}
  expect(claims).toBe(2);
  // The second record is consumed but its tree is untouched; the third was never claimed.
  expect(existsSync(first)).toBe(false);
  for(const dir of [second,third])expect(readFileSync(join(dir,'sub','x'),'utf8')).toBe('hello');
  expect(readdirSync(join(state,'task-temp-v1')).sort()).toEqual([second,third].map(dir=>basename(dir)).sort()); // no staging left
  expect((await apply(p.token)).status).toBe('stale');
  const pending=await preview();expect(pending).toMatchObject({count:1,more:false,estimatedBytes:5});
  db.close();db=new Rdb({dir:file});const restarted=taskScratch(db,state).cleanup;
  expect((await restarted.apply(pending.token)).status).toBe('stale');
  expect((await restarted.apply(p.token)).status).toBe('stale');
  for(const dir of [second,third])expect(existsSync(dir)).toBe(true);
  const q=await restarted.preview();expect(q).toMatchObject({count:1,more:false,estimatedBytes:5});
  expect(await restarted.apply(q.token)).toEqual({status:'applied',removed:1,estimatedBytes:5});
  expect(existsSync(third)).toBe(false);expect(readFileSync(join(second,'sub','x'),'utf8')).toBe('hello');
  expect((await restarted.preview()).count).toBe(0);
 }finally{clock.mockRestore()}
});
linux('a full invalid page cannot starve a sealed record or authorize a later addition',async()=>{
 db.tx(()=>{for(let i=0;i<256;i++)db.insert('completed_scratch',{id:String(i),seal:'unknown',finished:1})});
 const dir=await done(),{preview,apply}=scratch.cleanup,p=await preview();
 expect(p).toMatchObject({count:0,more:true});const q=await preview();
 expect((await apply(p.token)).status).toBe('stale');expect(q).toMatchObject({count:1,more:false});
 expect((await apply(q.token)).removed).toBe(1);expect(existsSync(dir)).toBe(false);
 const x=await done(),r=await preview();await done();expect((await apply(r.token)).status).toBe('stale');expect(existsSync(x)).toBe(true);
});
// The entry cap, not speed: frozen time keeps the request budget from ending the apply first.
linux('aggregate entry cap defers the entire overflowing tree',async()=>{
 const clock=spyOn(performance,'now').mockReturnValue(performance.now());
 try{
  for(let i=0;i<65;i++){
   const a=scratch.begin()!;
   for(let j=0;j<64;j++)writeFileSync(join(a.temp,String(j)),'x');
   await a.complete();
  }
  const {preview,apply}=scratch.cleanup,p=await preview();
  expect(p).toMatchObject({count:63,more:true,estimatedBytes:4032});
  expect(await apply(p.token)).toEqual({status:'applied',removed:63,estimatedBytes:4032});
  const q=await preview();expect(q).toMatchObject({count:2,more:false});
  expect(await apply(q.token)).toEqual({status:'applied',removed:2,estimatedBytes:128});
 }finally{clock.mockRestore()}
});
linux('rejected and individually oversized trees consume budget but cannot block later records',async()=>{
 const a=await done(),b=await done(),dir=await done(),{preview,apply}=scratch.cleanup,p=await preview();
 for(const path of [a,b]){
  mkdirSync(join(path,'.git'));
  for(let i=0;i<(path===a?2050:4100);i++)writeFileSync(join(path,String(i)),'');
 }
 expect((await apply(p.token)).status).toBe('stale');expect(existsSync(dir)).toBe(true);
 for(let i=0;i<2;i++)expect(await preview()).toMatchObject({count:0,more:true});
 const q=await preview();expect(q).toMatchObject({count:1,more:false});
 expect((await apply(q.token)).removed).toBe(1);expect(existsSync(dir)).toBe(false);
 for(const path of [a,b])expect(existsSync(join(path,'.git'))).toBe(true);
});
linux('scan yields to the bus and an expired operation stops before claiming',async()=>{
 const dir=await done(),{preview,apply}=scratch.cleanup,p=await preview();
 let now=performance.now(),ran=false;
 const clock=spyOn(performance,'now').mockImplementation(()=>now+=1);
 setImmediate(()=>{ran=true;now+=5000});
 try{
  expect((await apply(p.token)).status).toBe('stale');expect(ran).toBe(true);
 }finally{clock.mockRestore()}
 expect(existsSync(dir)).toBe(true);expect((await preview()).count).toBe(1);
});
linux('deadline after claim stops even the first filesystem mutation',async()=>{
 const dir=await done(),{preview,apply}=scratch.cleanup,p=await preview();
 const del=db.delete.bind(db),clock=spyOn(performance,'now');
 const claim=spyOn(db,'delete').mockImplementation((table,...args)=>{
  const result=del(table,...args);
  if(table==='completed_scratch')clock.mockReturnValue(performance.now()+5000);
  return result;
 });
 try{expect(await apply(p.token)).toMatchObject({status:'partial',removed:0})}
 finally{claim.mockRestore();clock.mockRestore()}
 expect(existsSync(dir)).toBe(true);expect((await preview()).count).toBe(0);
});
linux('2000 files seal and auto-remove in yielding passes with independent deadlines',async()=>{
 process.env.KINETIC_AUTO_CLEANUP='1';
 const a=scratch.begin()!;
 for(let i=0;i<2000;i++)writeFileSync(join(a.temp,String(i)),'x');
 let now=0,sealYield=false,autoYield=false,inserted=false,claimed=false;
 const clock=spyOn(performance,'now').mockImplementation(()=>now+=0.01);
 const put=db.insert.bind(db),del=db.delete.bind(db);
 const observeInsert=spyOn(db,'insert').mockImplementation((table,...args)=>{
  const result=put(table,...args);
  if(table==='completed_scratch'){
   inserted=true;
   setImmediate(()=>{autoYield=!claimed;now+=2000});
  }
  return result;
 });
 const observeDelete=spyOn(db,'delete').mockImplementation((table,...args)=>{
  const result=del(table,...args);
  if(table==='completed_scratch')claimed=true;
  return result;
 });
 setImmediate(()=>{sealYield=!inserted;now+=2000});
 try{await a.complete()}finally{observeInsert.mockRestore();observeDelete.mockRestore();clock.mockRestore()}
 expect(sealYield).toBe(true);expect(autoYield).toBe(true);expect(claimed).toBe(true);
 expect(existsSync(a.temp)).toBe(false);
});
linux('an expired seal is not retried and diagnostics contain only fixed reasons',async()=>{
 const a=scratch.begin()!,b=scratch.begin()!,c=scratch.begin()!;
 writeFileSync(join(a.temp,'private'),'data');mkdirSync(join(b.temp,'cache'));
 for(let i=0;i<4096;i++)writeFileSync(join(c.temp,String(i)),'');
 const warn=spyOn(console,'warn').mockImplementation(()=>{});
 try{
  let now=0;
  const clock=spyOn(performance,'now').mockImplementation(()=>++now);
  setImmediate(()=>{now+=5000});
  try{await a.complete()}finally{clock.mockRestore()}
  await a.complete();await b.complete();await c.complete();
  expect(warn.mock.calls).toEqual([['scratch seal skipped: time budget'],['scratch seal skipped: unsafe or unsupported tree'],['scratch seal skipped: entry cap']]);
 }finally{warn.mockRestore()}
 expect((await scratch.cleanup.preview()).count).toBe(0);
});
// A tree of one file under any id, sealed here without scratch.ts: the format older records have.
function sealed(id:string){
 const root=join(state,'task-temp-v1'),dir=join(root,id);
 mkdirSync(dir,{recursive:true,mode:0o700});writeFileSync(join(dir,'x'),'older');
 const stat=(path:string)=>{
  const s=lstatSync(path,{bigint:true}),key=`${s.dev}:${s.ino}:${s.birthtimeNs}`;
  return {key,stamp:`${key}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`};
 };
 const tree={name:id,...stat(dir),children:[{name:'x',...stat(join(dir,'x'))}]};
 const seal=createHash('sha256').update(JSON.stringify([stat(root).key,tree])).digest('hex');
 db.insert('completed_scratch',{id,seal,finished:Date.now()});return dir;
}
linux('plain records of older nodes and hidden new ones are cleaned together after a reopen',async()=>{
 db.close();const file=join(state,'node.rdb');db=new Rdb({dir:file});scratch=taskScratch(db,state);
 mkdirSync(join(state,'task-temp-v1'),{mode:0o700});
 const unrecorded=join(state,'task-temp-v1',randomUUID());mkdirSync(unrecorded);
 const older=sealed(randomUUID()),newer=await done(),active=scratch.begin()!.temp;
 for(const path of [newer,active])expect(basename(path)).toMatch(/^\.[a-f0-9-]{36}$/);
 db.checkpoint();db.close();db=new Rdb({dir:file});scratch=taskScratch(db,state);
 const {preview,apply}=scratch.cleanup,p=await preview();
 expect(p).toMatchObject({count:2,more:false,estimatedBytes:10});expect(existsSync(older)).toBe(true);
 expect(await apply(p.token)).toEqual({status:'applied',removed:2,estimatedBytes:10});
 for(const path of [older,newer])expect(existsSync(path)).toBe(false);
 for(const path of [unrecorded,active])expect(existsSync(path)).toBe(true);
 expect(db.count('completed_scratch')).toBe(0);
});
linux('malformed dotted ids are never candidates, even with a matching seal',async()=>{
 const id='0b6f3c1e-7d42-4a58-9c03-5e1f2a7b8d90',ids=['..'+id,'._'+id,'.'+id+'.','.'+id+'0','.'+id+'\n','.'+id.slice(1),'.'+id.toUpperCase(),
  '.'+id.replace('-4','-1'),'.'+id.replace('-9','-7'),'.'+id.replaceAll('-',''),id+'.','x'+id,'./'+id,'.hidden'];
 mkdirSync(join(state,'task-temp-v1'),{mode:0o700});
 const dirs=ids.map(sealed),good=sealed('.'+id),{preview,apply}=scratch.cleanup,p=await preview();
 for(const bad of ['.','..','../'+id])db.insert('completed_scratch',{id:bad,seal:'bogus',finished:1});
 expect((await apply(p.token)).status).toBe('stale');
 const q=await preview();expect(q).toMatchObject({count:1,more:false,estimatedBytes:5});
 expect((await apply(q.token)).removed).toBe(1);expect(existsSync(good)).toBe(false);
 for(const dir of dirs)expect(readFileSync(join(dir,'x'),'utf8')).toBe('older');
});
