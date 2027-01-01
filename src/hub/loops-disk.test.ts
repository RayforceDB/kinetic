import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {reportDigest,taskEntry} from './context';
import {loopLedger,loopWakes,ROUND_ENDED} from './loops';
import {store} from './store';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// The experiment ledger on a database on disk, as a hub runs it: after a checkpoint the history is kept by day, and an
// event written in a transaction reaches it only when the transaction commits (rdb.ts, putRows). What a write reads back
// of its own loop events must not depend on that.

const repo='octo/lab',PIN='a'.repeat(40),by={token:'lead',scope:'lead'};
function onDisk(check:(db:ReturnType<typeof openDatabase>)=>void){
 const dir=mkdtempSync(join(tmpdir(),'loops-disk-'));
 const db=openDatabase(join(dir,'hub.rdb'));
 try{check(db)}finally{db.close();rmSync(dir,{recursive:true,force:true})}
}

test('on a hub database on disk, a done internal task registers as a loop\'s hypothesis, settles, and takes a trial',()=>onDisk(db=>{
 const s=store(db),l=loopLedger(s);
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:PIN,role:'design',title:'t',state:'open',created_at:1,...o}).id as number;
 const h=task();
 db.insert('attempt',{task:h,n:1,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
 db.update('task',{id:h},{state:'done',attempts:1,output:'Hypothesis: the join is slow.'});
 s.write(emit=>emit('task.done',String(h),{attempt:1}));
 // The history partitioned by day, as on a hub that has run a while.
 db.checkpoint();
 const first=l.register({key:'speed',repo,pin:PIN,why:'w',round:0,kind:'hypothesis',task:h,max_trials:2},by);
 expect(first).toMatchObject({replayed:false,round:0,status:'hypothesis_pending',next:{settle:{round:0,task:h}},totals:{rounds:1},told:expect.any(Number)});
 expect(l.get('speed')).toMatchObject({status:'hypothesis_pending',totals:{rounds:1}});
 const stated=l.settle({key:'speed',round:0,task:h,outcome:'stated',reason:'plausible'},by);
 expect(stated).toMatchObject({status:'open',next:{register:{round:1,kind:'trial',prior:{task:h,attempt:1,sha256:reportDigest('Hypothesis: the join is slow.')}}}});
}));

test('on a hub database on disk, task_open\'s loop seats a hypothesis in the write that opens its task',()=>onDisk(db=>{
 const s=store(db),l=loopLedger(s);
 s.write(emit=>emit('hub.started','hub',{}));
 db.checkpoint();
 const seat=l.seat({key:'speed',repo,pin:PIN,why:'w',round:0,kind:'hypothesis',max_trials:2});
 if(seat.replay)throw Error('not a replay');
 const id=db.insert('task',{repo,kind:'issue',number:0,ref:PIN,role:'design',title:'t',state:'open',created_at:1}).id as number;
 expect(seat.record(id,by)).toMatchObject({key:'speed',round:0,replayed:false,status:'hypothesis_pending',next:{settle:{round:0,task:id}}});
 expect(l.get('speed')).toMatchObject({totals:{rounds:1}});
}));

test('on a hub database on disk, a round whose task ends wakes the lead once: at its end, and at a start that missed it',()=>{
 const dir=mkdtempSync(join(tmpdir(),'loops-disk-')),path=join(dir,'hub.rdb');
 const wakes=(db:ReturnType<typeof openDatabase>)=>db.find<{data:string}>('event',{type:ROUND_ENDED},{order:'seq'}).map(e=>JSON.parse(e.data) as {round:number,because:string});
 const task=(db:ReturnType<typeof openDatabase>)=>db.insert('task',{repo,kind:'issue',number:0,ref:PIN,role:'design',title:'t',state:'open',created_at:1}).id as number;
 const finish=(db:ReturnType<typeof openDatabase>,s:ReturnType<typeof store>,id:number,output:string)=>s.write(emit=>{
  db.insert('attempt',{task:id,n:1,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:1,output});
  emit('task.done',String(id),{attempt:1});
 });
 try{
  let db=openDatabase(path),s=store(db),l=loopLedger(s),w=loopWakes(s);
  db.checkpoint();
  const h=task(db);
  expect(l.register({key:'speed',repo,pin:PIN,why:'w',round:0,kind:'hypothesis',task:h,max_trials:2},by)).toMatchObject({status:'hypothesis_pending'});
  db.checkpoint();
  // Its end, heard as it commits.
  finish(db,s,h,'Hypothesis: the join is slow.');
  expect(wakes(db)).toMatchObject([{round:0,because:'ended'}]);
  expect(l.pending()).toMatchObject([{key:'speed',round:0,told:expect.any(Number)}]);
  expect(l.settle({key:'speed',round:0,task:h,outcome:'stated',reason:'plausible'},by)).toMatchObject({status:'open'});
  // A trial whose end the hub did not hear (it was down): told once at the next start, not again at the one after.
  const t=task(db),prior={task:h,attempt:1,sha256:reportDigest('Hypothesis: the join is slow.')};
  db.update('task',{id:t},{context:JSON.stringify([taskEntry(db,h)])});
  expect(l.register({key:'speed',repo,pin:PIN,why:'w',round:1,kind:'trial',task:t,prior},by)).toMatchObject({status:'trial_pending'});
  w.stop();
  finish(db,s,t,'Trial: 2x faster.');
  db.checkpoint();db.close();
  for(const start of [1,2]){
   db=openDatabase(path);s=store(db);w=loopWakes(s);
   expect(wakes(db).map(x=>[x.round,x.because])).toEqual([[0,'ended'],[1,'sweep']]);
   w.stop();db.checkpoint();db.close();
  }
  db=openDatabase(path);s=store(db);l=loopLedger(s);
  expect(l.settle({key:'speed',round:1,task:t,outcome:'candidate',reason:'2x'},by)).toMatchObject({status:'pending_validation',next:{register:{round:2,kind:'validation'}}});
  db.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('through the hub on a database on disk: task_open\'s loop opens the hypothesis; a done task registers; settles answer the loop after',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'loops-disk-')),db=openDatabase(join(dir,'hub.rdb'));
 const gh=fakeGitHub(),head=gh.addRepo(9,{id:100,full_name:'octo/project',files:{'src/a.c':'int a[16];\n'}}),pin='b'.repeat(40);
 gh.commits.set(pin,{...gh.commits.get(head)!,message:'before'});
 const h=await startHub({db,fake:gh,catalog:true,rules:true,operators:['boss'],idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 try{
  await h.hub.start();
  const lead=createToken(db,'lead',Date.now(),'lead'),r='octo/project';
  const open=(title:string,a:object={})=>h.tool(lead,'task_open',{repo:r,role:'design',title,instructions:'Measure it.',why:'the loop',ref:pin,...a});
  const run=async(login:string,id:number,output:string)=>{
   const c=await h.connect(h.pairNode({login,id}));
   await c.request('ready',{agents:1,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});
   const a=await c.next('task.assign');
   await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
   await c.close();
  };
  db.checkpoint();
  const opened=await open('Why is the join slow?',{loop:{key:'join',round:0,kind:'hypothesis',pin,max_trials:2}});
  expect(opened.loop).toMatchObject({key:'join',round:0,replayed:false,status:'hypothesis_pending'});
  await run('alice',7,'The hash table is rebuilt per row.');
  db.checkpoint();
  expect(await h.tool(lead,'loop_settle',{key:'join',round:0,task:opened.task,outcome:'stated',reason:'plausible'})).toMatchObject({status:'open',next:{register:{round:1,kind:'trial'}}});
  // The reported case: an internal task done before it was registered, as another loop's hypothesis.
  const done=await open('Is the build slow?');
  await run('bob',8,'Linking takes most of it.');
  db.checkpoint();
  expect(await h.tool(lead,'loop_register',{key:'build',round:0,kind:'hypothesis',task:done.task,repo:r,pin,max_trials:1,why:'find the slow step'}))
   .toMatchObject({replayed:false,status:'hypothesis_pending',next:{settle:{round:0,task:Number(done.task)}},told:expect.any(Number)});
 }finally{await h.stop();db.close();rmSync(dir,{recursive:true,force:true})}
});
