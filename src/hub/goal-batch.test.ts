import {expect,spyOn,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {Rdb} from './rdb';
import {store} from './store';
import * as context from './context';
import {goalLedger} from './goals';

// goalLedger(store).lineage checks the current attachments of every chosen goal together: the tasks in one read, their
// retirement markers in one more, each task's report hashed at most once; staleness exactly as goal_get has it.

const repo='octo/lab',by={token:'lead',scope:'lead'};
function world(db:Rdb=new Rdb()){
 const s=store(db,()=>1000),g=goalLedger(s);
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'design',title:'t',state:'open',created_at:1,...o}).id as number;
 const finish=(id:number,output:string)=>{
  const n=(db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
  db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:n,output});
 };
 // A receipt emitted as the hub does; a string is written as it is (one that may not parse).
 const opened=(id:number,data:unknown)=>typeof data==='string'?db.insert('event',{ts:1,type:'task.opened',subject:String(id),public:0,data}):s.write(emit=>emit('task.opened',String(id),data));
 /** A goal whose two criteria rest on these tasks' reports (finished first). */
 const goal=(key:string,tasks:[number,number])=>{
  g.create({key,repo,title:key,criteria:['a','b'],budget:3,next:'n'},by);
  g.update({key,revision:1,link:[...new Set(tasks)],evidence:tasks.map((task,criterion)=>({criterion,task,reason:'r'}))},by);
 };
 return {db,s,g,task,finish,opened,goal};
}
function spy(db:Rdb){
 const log:{how:string,table:string,where:Record<string,any>}[]=[];
 for(const how of ['find','get','count','exists'] as const){
  const was=(db as any)[how].bind(db);
  (db as any)[how]=(table:string,where:Record<string,any>={},o:unknown)=>{log.push({how,table,where});return was(table,where,o)};
 }
 return log;
}
/** What goal_get says of each current record (the one-at-a-time path), in lineage's order. */
const viaGet=(w:ReturnType<typeof world>)=>w.g.lineage().flatMap(h=>{
 const g=w.g.get(h.key)!;
 return h.evidence.filter(e=>e.current).map(e=>g.evidence[e.index]!.stale);
});
const currentStale=(w:ReturnType<typeof world>)=>w.g.lineage().flatMap(h=>h.evidence.filter(e=>e.current).map(e=>e.stale));

for(const n of [1,50,200])test(`${n} goals with current records: two reads, no task read alone, each report hashed once`,()=>{
 const w=world(),shared=w.task();
 w.finish(shared,'shared report');
 for(let i=0;i<n;i++){const t=w.task();w.finish(t,`report ${i}`);w.goal(`g${String(i).padStart(3,'0')}`,[t,shared])}
 w.g.lineage(); // The fold caught up: what follows is the staleness reads alone.
 const log=spy(w.db),hash=spyOn(context,'reportDigest');
 try{
  const h=w.g.lineage();
  expect(h).toHaveLength(n);
  expect(h.flatMap(x=>x.evidence.map(e=>[e.current,e.stale]))).toEqual(Array(2*n).fill([true,null]));
  const tasks=log.filter(r=>r.table==='task'),opened=log.filter(r=>r.table==='event'&&r.where.type==='task.opened');
  expect(tasks.map(r=>r.how)).toEqual(['find']);
  expect(tasks[0]!.where.id.v).toHaveLength(n+1);
  expect(opened.map(r=>r.how)).toEqual(['find']);
  expect(opened[0]!.where.subject.v).toHaveLength(n+1);
  expect(log.filter(r=>r.table!=='task'&&!(r.table==='event'&&r.where.type==='task.opened'))).toEqual([]);
  // n goals' own reports and the shared one: each hashed once, however many goals rest on it.
  expect(hash).toHaveBeenCalledTimes(n+1);
 }finally{hash.mockRestore()}
});

test('missing, retired and stale records read as goal_get has them, in its order of reasons',()=>{
 const w=world();
 const ok=w.task(),gone=w.task(),retired=w.task(),reopened=w.task(),again=w.task(),rewritten=w.task(),doneRetired=w.task(),clean=w.task();
 for(const t of [ok,gone,retired,reopened,again,rewritten,doneRetired,clean])w.finish(t,`report ${t}`);
 w.goal('a',[ok,gone]);
 w.goal('b',[retired,reopened]);
 w.goal('c',[again,rewritten]);
 w.goal('d',[doneRetired,ok]);
 w.goal('e',[clean,clean]);
 w.db.delete('task',{id:gone});
 // Retirement is told before the task's state: the marker is looked at whatever the rest says.
 w.opened(retired,{title:'x'});
 w.opened(retired,{content_retired:true});
 w.db.update('task',{id:retired},{state:'open'});
 w.db.update('task',{id:reopened},{state:'running'});
 w.finish(again,`report ${again}`);
 w.db.update('task',{id:rewritten},{output:'other'});
 w.opened(doneRetired,{content_retired:true});
 w.opened(clean,{content_retired:false});
 const got=currentStale(w);
 expect(got).toEqual(viaGet(w));
 expect(got).toEqual([
  null,`task ${gone} is not on this hub`,
  `task ${retired}'s report was retired`,`task ${reopened} is running, not done`,
  `task ${again}'s report is of attempt 2 now, not 1`,`task ${rewritten}'s report is not the one with sha256 ${w.g.get('c')!.evidence[1]!.sha256}`,
  `task ${doneRetired}'s report was retired`,null,
  null,null,
 ]);
 // A missing task's marker is never read (goal_get's order); a cleared report is stale by its digest.
 const log=spy(w.db);
 w.g.lineage({keys:['a']});
 expect(log.find(r=>r.table==='event'&&r.where.type==='task.opened')!.where.subject.v).toEqual([String(ok)]);
 w.db.update('task',{id:clean},{output:null});
 expect(currentStale(w).slice(-2)).toEqual(Array(2).fill(`task ${clean}'s report is not the one with sha256 ${w.g.get('e')!.evidence[0]!.sha256}`));
});

test('receipts as contentRetired reads them: the first marked one settles it, one that does not parse before it throws',()=>{
 const w=world(),marked=w.task(),broken=w.task();
 w.finish(marked,'m');w.finish(broken,'b');
 w.goal('a',[marked,broken]);
 w.opened(marked,{content_retired:true});
 w.opened(marked,'not json');
 expect(currentStale(w)).toEqual([`task ${marked}'s report was retired`,null]);
 w.opened(broken,'not json');
 expect(()=>w.g.get('a')).toThrow('Invalid task event');
 expect(()=>w.g.lineage()).toThrow('Invalid task event');
 // Nothing current, nothing read: a goal with no evidence reads neither tasks nor markers.
 const v=world();
 v.g.create({key:'bare',repo,title:'t',criteria:['a'],budget:1,next:'n'},by);
 v.g.lineage();
 const log=spy(v.db);
 expect(v.g.lineage()[0]!.evidence).toEqual([]);
 expect(log.filter(r=>r.table==='task'||r.table==='event'&&r.where.type==='task.opened')).toEqual([]);
});

test('on disk: the open transaction is read with two reads, and undone it leaves lineage as it was',()=>{
 const dir=mkdtempSync(join(tmpdir(),'goal-batch-')),db=openDatabase(join(dir,'hub.rdb'));
 try{
  const w=world(db),ts:number[]=[];
  for(let i=0;i<20;i++){const t=w.task();w.finish(t,`report ${i}`);ts.push(t);w.goal(`g${String(i).padStart(2,'0')}`,[t,t])}
  w.opened(ts[0]!,{content_retired:true}); // Committed: a receipt emitted in the open transaction is read with the log on disk only once committed.
  db.checkpoint(); // Partition what is there before the open writes.
  const before=w.g.lineage();
  const retired=`task ${ts[0]}'s report was retired`;
  expect(currentStale(w)).toEqual([retired,retired,...Array(38).fill(null)]);
  const events=db.count('event',{});
  expect(()=>w.s.write(()=>{
   db.update('task',{id:ts[3]!},{state:'running'});
   db.update('task',{id:ts[1]!},{output:'changed'});
   const fresh=w.task();
   w.finish(fresh,'fresh');
   w.g.update({key:'g02',revision:2,link:[ts[2]!,fresh],evidence:[{criterion:0,task:fresh,reason:'r'}]},by);
   const log=spy(db);
   const h=w.g.lineage();
   expect(log.filter(r=>r.table==='task').map(r=>r.how)).toEqual(['find']);
   expect(log.filter(r=>r.table==='event'&&r.where.type==='task.opened').map(r=>r.how)).toEqual(['find']);
   expect(h.slice(0,4).map(x=>x.evidence.filter(e=>e.current).map(e=>e.stale))).toEqual([
    [retired,retired],
    [`task ${ts[1]}'s report is not the one with sha256 ${before[1]!.evidence[0]!.sha256}`,`task ${ts[1]}'s report is not the one with sha256 ${before[1]!.evidence[0]!.sha256}`],
    [null,null],
    [`task ${ts[3]} is running, not done`,`task ${ts[3]} is running, not done`],
   ]);
   expect(h[2]!.evidence.find(e=>e.current&&e.index===0)!.task).toBe(fresh);
   expect(currentStale(w)).toEqual(viaGet(w));
   throw Error('undone');
  })).toThrow('undone');
  expect(db.count('event',{})).toBe(events);
  expect(w.g.lineage()).toEqual(before);
  expect(goalLedger(w.s).lineage()).toEqual(before);
 }finally{try{db.close()}catch{/* closed */}rmSync(dir,{recursive:true,force:true})}
});
