import {afterEach,beforeEach,expect,test,spyOn} from 'bun:test';
import {Database} from 'bun:sqlite';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {taskScratch} from './scratch';
import {assignment,fixtureRepo} from './fixtures';
import {runAgent} from './agent-run';

let state:string,db:Database,scratch:ReturnType<typeof taskScratch>;
const previous=process.env.KINETIC_ALLOW_CLEANUP;
const previousAuto=process.env.KINETIC_AUTO_CLEANUP;
const linux=test.skipIf(process.platform!=='linux');
beforeEach(()=>{
 delete process.env.KINETIC_AUTO_CLEANUP;
 state=mkdtempSync(join(import.meta.dir,'.scratch-test-'));
 process.env.KINETIC_ALLOW_CLEANUP='1';
 db=new Database(':memory:');scratch=taskScratch(db,state);
});
afterEach(()=>{
 if(previousAuto===undefined)delete process.env.KINETIC_AUTO_CLEANUP;else process.env.KINETIC_AUTO_CLEANUP=previousAuto;
 if(previous===undefined)delete process.env.KINETIC_ALLOW_CLEANUP;else process.env.KINETIC_ALLOW_CLEANUP=previous;
 db.close();rmSync(state,{recursive:true,force:true});
});
function done(){
 const a=scratch.begin()!;
 mkdirSync(join(a.temp,'sub'));writeFileSync(join(a.temp,'sub','x'),'hello');a.complete();return a.temp;
}
linux('only sealed scratch survives restart as eligible; preview is read only, opaque and single-use',async()=>{
 const active=scratch.begin()!.temp,finished=done();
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
 const dir=done(),{preview,apply}=scratch.cleanup,p=await preview();delete process.env.KINETIC_ALLOW_CLEANUP;
 expect((await apply(p.token)).status).toBe('disabled');expect(scratch.begin()).toBeUndefined();
 const q=await preview();expect(q.allowed).toBe(false);process.env.KINETIC_ALLOW_CLEANUP='1';
 expect((await apply(q.token)).status).toBe('disabled');expect(existsSync(dir)).toBe(true);
});
linux('superseded, expanded and changed snapshots fail before any deletion',async()=>{
 const first=done(),{preview,apply}=scratch.cleanup,p=await preview(),q=await preview();
 expect((await apply(p.token)).status).toBe('stale');const second=done();expect((await apply(q.token)).status).toBe('stale');
 const both=await preview();writeFileSync(join(second,'sub','x'),'changed');
 expect((await apply(both.token)).status).toBe('stale');expect((await preview()).count).toBe(1);expect(existsSync(first)).toBe(true);
});
linux('linked files, forged paths and nested or ancestor symlink swaps are not candidates',async()=>{
 const target=join(state,'valuable');writeFileSync(target,'keep');
 const a=scratch.begin()!,b=scratch.begin()!;symlinkSync(target,join(a.temp,'link'));linkSync(target,join(b.temp,'link'));a.complete();b.complete();
 db.run('INSERT INTO completed_scratch VALUES(?,?,?)',['../valuable','bogus',1]);
 const {preview,apply}=scratch.cleanup;expect((await preview()).count).toBe(0);
 const dir=done(),p=await preview();renameSync(join(dir,'sub'),join(dir,'saved'));symlinkSync(state,join(dir,'sub'));
 expect((await apply(p.token)).status).toBe('stale');expect((await preview()).count).toBe(0);
 done();const q=await preview();renameSync(join(state,'task-temp-v1'),join(state,'moved'));symlinkSync(join(state,'moved'),join(state,'task-temp-v1'));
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
 const dir=done(),{preview,apply}=scratch.cleanup,p=await preview();
 const clock=spyOn(performance,'now').mockReturnValue(performance.now()+61_000);
 try{expect((await apply(p.token)).status).toBe('stale')}finally{clock.mockRestore()}
 expect(existsSync(dir)).toBe(true);
});
linux('swap after final inventory, during claim, cannot redirect deletion',async()=>{
 const dir=done(),{preview,apply}=scratch.cleanup,p=await preview();
 const saved=join(state,'saved');
 const run=db.run.bind(db);
 const claim=spyOn(db,'run').mockImplementation((sql,...args)=>{
  const result=run(sql,...args);
  if(String(sql).startsWith('DELETE FROM completed_scratch')){renameSync(dir,saved);symlinkSync(saved,dir)}
  return result;
 });
 try{expect(await apply(p.token)).toMatchObject({status:'partial',removed:0})}finally{claim.mockRestore()}
 expect(readFileSync(join(saved,'sub','x'),'utf8')).toBe('hello');
});
linux('persistent-looking data disqualifies even a managed tree',async()=>{
 for(const name of ['journal.jsonl','previous.patch','cache','.kinetic']){
  const a=scratch.begin()!;writeFileSync(join(a.temp,name),'keep');a.complete();
 }
 expect((await scratch.cleanup.preview()).count).toBe(0);
});
linux('auto needs both owner flags and leaves older previews, active and unknown trees alone',async()=>{
 const older=done(),p=await scratch.cleanup.preview();
 process.env.KINETIC_AUTO_CLEANUP='1';delete process.env.KINETIC_ALLOW_CLEANUP;
 expect(scratch.begin()).toBeUndefined();process.env.KINETIC_ALLOW_CLEANUP='1';
 const active=scratch.begin()!,unknown=join(state,'task-temp-v1','unknown');mkdirSync(unknown);
 const query=spyOn(db,'query');
 try{expect(existsSync(done())).toBe(false);expect(query).not.toHaveBeenCalled()}finally{query.mockRestore()}
 for(const path of [older,active.temp,unknown])expect(existsSync(path)).toBe(true);
 expect(await scratch.cleanup.apply(p.token)).toMatchObject({status:'applied',removed:1});
});
linux('auto rechecks the seal after recording completion and cannot reseal changed data',async()=>{
 process.env.KINETIC_AUTO_CLEANUP='1';
 const a=scratch.begin()!,file=join(a.temp,'data');writeFileSync(file,'original');
 const run=db.run.bind(db);
 const insert=spyOn(db,'run').mockImplementation((sql,...args)=>{
  const result=run(sql,...args);
  if(String(sql).startsWith('INSERT INTO completed_scratch'))writeFileSync(file,'changed');
  return result;
 });
 try{a.complete()}finally{insert.mockRestore()}
 a.complete();expect(readFileSync(file,'utf8')).toBe('changed');expect((await scratch.cleanup.preview()).count).toBe(0);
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
linux('257 sealed records drain in one-use batches across a database restart',async()=>{
 db.close();const file=join(state,'node.db');db=new Database(file);db.run('PRAGMA synchronous=OFF');scratch=taskScratch(db,state);
 const dirs=Array.from({length:257},done),{preview,apply}=scratch.cleanup;
 const p=await preview();expect(p).toMatchObject({count:256,estimatedBytes:1280,more:true});
 expect(dirs.every(dir=>existsSync(dir))).toBe(true);
 expect(await apply(p.token)).toEqual({status:'applied',removed:256,estimatedBytes:1280});
 expect((await apply(p.token)).status).toBe('stale');
 expect(dirs.filter(dir=>existsSync(dir))).toEqual(dirs.slice(256));
 const pending=await preview();expect(pending.count).toBe(1);
 db.close();db=new Database(file);const restarted=taskScratch(db,state).cleanup;
 expect((await restarted.apply(pending.token)).status).toBe('stale');
 const q=await restarted.preview();expect(q).toMatchObject({count:1,more:false,estimatedBytes:5});
 expect(await restarted.apply(q.token)).toEqual({status:'applied',removed:1,estimatedBytes:5});
 expect(existsSync(dirs[256])).toBe(false);expect((await restarted.preview()).count).toBe(0);
});
linux('a full invalid page cannot starve a sealed record or authorize a later addition',async()=>{
 for(let i=0;i<256;i++)db.run('INSERT INTO completed_scratch VALUES(?,?,?)',[String(i),'unknown',1]);
 const dir=done(),{preview,apply}=scratch.cleanup,p=await preview();
 expect(p).toMatchObject({count:0,more:true});const q=await preview();
 expect((await apply(p.token)).status).toBe('stale');expect(q).toMatchObject({count:1,more:false});
 expect((await apply(q.token)).removed).toBe(1);expect(existsSync(dir)).toBe(false);
 const x=done(),r=await preview();done();expect((await apply(r.token)).status).toBe('stale');expect(existsSync(x)).toBe(true);
});
linux('aggregate entry cap defers the entire overflowing tree',async()=>{
 for(let i=0;i<65;i++){
  const a=scratch.begin()!;
  for(let j=0;j<64;j++)writeFileSync(join(a.temp,String(j)),'x');
  a.complete();
 }
 const {preview,apply}=scratch.cleanup,p=await preview();
 expect(p).toMatchObject({count:63,more:true,estimatedBytes:4032});
 expect(await apply(p.token)).toEqual({status:'applied',removed:63,estimatedBytes:4032});
 const q=await preview();expect(q).toMatchObject({count:2,more:false});
 expect(await apply(q.token)).toEqual({status:'applied',removed:2,estimatedBytes:128});
});
linux('rejected and individually oversized trees consume budget but cannot block later records',async()=>{
 const a=done(),b=done(),dir=done(),{preview,apply}=scratch.cleanup,p=await preview();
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
 const dir=done(),{preview,apply}=scratch.cleanup,p=await preview();
 let now=performance.now(),ran=false;
 const clock=spyOn(performance,'now').mockImplementation(()=>now+=1);
 setImmediate(()=>{ran=true;now+=5000});
 try{
  expect((await apply(p.token)).status).toBe('stale');expect(ran).toBe(true);
 }finally{clock.mockRestore()}
 expect(existsSync(dir)).toBe(true);expect((await preview()).count).toBe(1);
});
linux('deadline after claim stops even the first filesystem mutation',async()=>{
 const dir=done(),{preview,apply}=scratch.cleanup,p=await preview();
 const run=db.run.bind(db),clock=spyOn(performance,'now');
 const claim=spyOn(db,'run').mockImplementation((sql,...args)=>{
  const result=run(sql,...args);
  if(String(sql).startsWith('DELETE FROM completed_scratch'))clock.mockReturnValue(performance.now()+5000);
  return result;
 });
 try{expect(await apply(p.token)).toMatchObject({status:'partial',removed:0})}
 finally{claim.mockRestore();clock.mockRestore()}
 expect(existsSync(dir)).toBe(true);expect((await preview()).count).toBe(0);
});
