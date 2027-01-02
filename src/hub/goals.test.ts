import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {Rdb} from './rdb';
import {store,type Store} from './store';
import {reportDigest} from './context';
import {goalLedger,GoalError,type Goal} from './goals';

// The goal ledger (goals.ts): several durable goals, each on one project, folded from private events. Optimistic
// revisions, a budget of distinct tasks, evidence pinned to a report's digest and checked for staleness on every read,
// finishing only on fresh evidence for every criterion, planning kept apart from progress; and a write is one
// transaction, also on a database on disk, where the history takes an event only when its transaction commits.

const repo='octo/lab',by={token:'lead',scope:'lead'};
type Db=Rdb;
function world(db:Db=new Rdb()){
 const clock={t:1000},s=store(db,()=>clock.t),g=goalLedger(s);
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'design',title:'t',state:'open',created_at:1,...o}).id as number;
 // Its agent's attempt, done with this report.
 const finish=(id:number,output:string)=>{
  const n=(db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
  db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:n,output});
  return {attempt:n,sha256:reportDigest(output)};
 };
 const events=()=>db.find<{seq:number,type:string,subject:string,public:number,data:string}>('event',{},{order:'seq'}).filter(e=>e.type.startsWith('goal.'));
 const create=(a:Record<string,unknown>={})=>g.create({key:'speed',repo,title:'Make the join fast',criteria:['p50 under 10ms','no result changes'],budget:3,next:'Measure the join',...a},by);
 const update=(a:Record<string,unknown>)=>g.update({key:'speed',...a},by);
 // The pins a verdict is given with: the task's attempt and its report's sha256, as task_get report_from:0 gives them now.
 const pin=(id:number)=>{const t=db.get<{attempts:number,output:string}>('task',{id},{cols:['attempts','output']})!;return {attempt:t.attempts,sha256:reportDigest(t.output)}};
 return {db,s,g,clock,task,finish,events,create,update,pin};
}
const refuses=(f:()=>unknown,text:string|RegExp)=>{expect(f).toThrow(GoalError);expect(f).toThrow(text)};
function onDisk(check:(db:ReturnType<typeof openDatabase>,path:string)=>void){
 const dir=mkdtempSync(join(tmpdir(),'goals-disk-')),path=join(dir,'hub.rdb');
 const db=openDatabase(path);
 try{check(db,path)}finally{try{db.close()}catch{/* closed by the test */}rmSync(dir,{recursive:true,force:true})}
}

test('a goal is created active at revision 1, as one private event; the same call again writes nothing; its key is the hub\'s',()=>{
 const w=world();
 const made=w.create();
 expect(made).toMatchObject({replayed:false,goal:{key:'speed',repo,title:'Make the join fast',criteria:['p50 under 10ms','no result changes'],priority:0,budget:3,tasks:[],
  evidence:[null,null],status:'active',next:'Measure the join',blocker:'',updated_at:1000,progress_at:1000,revision:1,criteria_met:0,budget_left:3,finishable:false,missing:[0,1]}});
 expect(w.events()).toMatchObject([{type:'goal.created',subject:'goal:speed',public:0}]);
 expect(w.create()).toMatchObject({replayed:true,goal:{revision:1}});
 expect(w.events()).toHaveLength(1);
 // Another definition under the key, or the key on another repo: refused, nothing written.
 refuses(()=>w.create({title:'Something else'}),'exists already');
 refuses(()=>w.create({repo:'octo/other'}),'goal keys are unique on this hub');
 expect(w.events()).toHaveLength(1);
 // Bad input: refused before anything is read.
 refuses(()=>w.create({key:'Bad Key'}),'key is 1 to 64');
 refuses(()=>w.create({key:'x',criteria:[]}),'criteria are 1 to');
 refuses(()=>w.create({key:'x',criteria:['a','a']}),'each different');
 refuses(()=>w.create({key:'x',budget:0}),'budget is a whole number');
 refuses(()=>w.create({key:'x',next:' '}),'next is 1 to');
 refuses(()=>w.create({key:'x',repo:'nope'}),'repo is owner/name');
 const got:Goal=w.g.get('speed')!;
 expect(got.revision).toBe(1);
 expect(w.g.get('none')).toBeNull();
});

test('several goals on one repo share its tasks; a task of another repo is linked by none of them',()=>{
 const w=world();
 w.create();
 w.g.create({key:'memory',repo,title:'Halve memory',criteria:['peak under 1GB'],priority:5,budget:2,next:'Profile'},by);
 w.g.create({key:'docs',repo:'octo/other',title:'Docs',criteria:['every flag documented'],budget:1,next:'List flags'},by);
 const t=w.task(),far=w.task({repo:'octo/other'});
 expect(w.update({revision:1,link:[t]}).goal.tasks).toEqual([t]);
 expect(w.g.update({key:'memory',revision:1,link:[t]},by).goal.tasks).toEqual([t]);
 refuses(()=>w.g.update({key:'memory',revision:2,link:[far]},by),`Task ${far} is on octo/other, not octo/lab`);
 refuses(()=>w.g.update({key:'docs',revision:1,link:[t]},by),'of its own project only');
 refuses(()=>w.update({revision:2,link:[999]}),'No task 999');
 // Listed: active first, highest priority first; filtered by repo or status.
 expect(w.g.list().map(x=>x.key)).toEqual(['memory','docs','speed']);
 expect(w.g.list({repo:'OCTO/LAB'}).map(x=>x.key)).toEqual(['memory','speed']);
 expect(w.g.list({status:'done'})).toEqual([]);
});

test('optimistic revisions: a change on a revision that is not the goal\'s is refused; the same change again is a replay',()=>{
 const w=world();
 w.create();
 w.clock.t=2000;
 const a=w.update({revision:1,priority:7,next:'Profile the hash table'});
 expect(a).toMatchObject({replayed:false,progress:false,goal:{revision:2,priority:7,next:'Profile the hash table',updated_at:2000,progress_at:1000}});
 // The same call again, on the revision it read: answered by the change it made, nothing written.
 expect(w.update({revision:1,priority:7,next:'Profile the hash table'})).toMatchObject({replayed:true,goal:{revision:2}});
 expect(w.events()).toHaveLength(2);
 // Anything else on a stale revision: refused.
 refuses(()=>w.update({revision:1,priority:8}),'is at revision 2, not 1');
 refuses(()=>w.update({revision:3,priority:8}),'is at revision 2, not 3');
 // Asked for what it is: nothing written, the revision stays.
 expect(w.update({revision:2,priority:7})).toMatchObject({unchanged:true,goal:{revision:2}});
 refuses(()=>w.update({revision:2}),'Nothing to change');
 refuses(()=>w.g.update({key:'nope',revision:1,priority:1},by),'No goal nope');
 expect(w.events()).toHaveLength(2);
});

test('the budget caps distinct linked tasks, ever: over it nothing is linked, and it is never set below what was spent',()=>{
 const w=world();
 w.create({budget:2});
 const [a,b,c]=[w.task(),w.task(),w.task()];
 refuses(()=>w.update({revision:1,link:[a,b,c]}),'may link 2 tasks: 0 linked, 3 more asked');
 expect(w.events()).toHaveLength(1);
 expect(w.update({revision:1,link:[a,b,a,String(b)]}).goal).toMatchObject({tasks:[a,b],revision:2});
 // Linked again: spends nothing, changes nothing.
 expect(w.update({revision:2,link:[a]})).toMatchObject({unchanged:true});
 refuses(()=>w.update({revision:2,link:[c]}),'may link 2 tasks');
 refuses(()=>w.update({revision:2,budget:1}),'it has linked 2 already');
 expect(w.update({revision:2,budget:3,link:[c]}).goal).toMatchObject({tasks:[a,b,c],budget:3,revision:3});
 expect(w.g.told('speed')).toMatchObject({budget_left:0});
 // The ledger's Goal is the stored shape alone.
 expect(Object.keys(w.g.get('speed')!).sort()).toEqual(['blocker','budget','criteria','criteria_revision','evidence','key','next','next_actor','priority','progress_at','repo','revision','status','tasks','title','updated_at']);
});

test('evidence is a linked done task\'s report digest, with a reason; it moves progress, planning does not; a stale report is told and does not finish',()=>{
 const w=world();
 w.create();
 const t=w.task(),u=w.task();
 w.clock.t=2000;
 w.update({revision:1,link:[t,u]});
 refuses(()=>w.update({revision:2,evidence:[{criterion:0,task:t,reason:'measured'}]}),`Task ${t} is open`);
 const r=w.finish(t,'PRIVATE report: p50 is 8ms on the benchmark.');
 refuses(()=>w.update({revision:2,evidence:[{criterion:0,task:999,reason:'x'}]}),'is not linked');
 refuses(()=>w.update({revision:2,evidence:[{criterion:5,task:t,reason:'x'}]}),'has 2 criteria');
 refuses(()=>w.update({revision:2,evidence:[{criterion:0,task:t,reason:'x',sha256:'f'.repeat(64)}]}),`reread it with task_get {id: ${t}, report_from: 0}`);
 refuses(()=>w.update({revision:2,evidence:[{criterion:0,task:t,reason:'x',nope:1}]}),'has only criterion');
 w.clock.t=3000;
 const got=w.update({revision:2,evidence:[{criterion:0,task:t,reason:'p50 is 8ms',sha256:r.sha256.toUpperCase()}]});
 expect(got).toMatchObject({progress:true,goal:{revision:3,updated_at:3000,progress_at:3000,
  evidence:[{criterion:'p50 under 10ms',task:t,attempt:1,sha256:r.sha256,reason:'p50 is 8ms',verdict:null,finding:null,recorded_at:3000,revision:3,stale:null},null],
  criteria_met:0,missing:[1],unaccepted:[0],finishable:false}});
 // Not finished: criterion 1 has nothing.
 refuses(()=>w.update({revision:3,status:'done'}),'criterion 1 (no result changes): no evidence');
 // Planning: no progress.
 w.clock.t=4000;
 expect(w.update({revision:3,title:'Make the join faster',priority:2,next:'Check results'})).toMatchObject({progress:false,goal:{updated_at:4000,progress_at:3000}});
 // The same report recorded again, with another reason and now accepted: a change, no progress.
 expect(w.update({revision:4,evidence:[{criterion:0,task:t,reason:'p50 is 8ms, confirmed',...w.pin(t),verdict:'accepted'}]})).toMatchObject({progress:false,goal:{revision:5,progress_at:3000,criteria_met:1}});
 w.finish(u,'PRIVATE report: results identical.');
 w.update({revision:5,evidence:[{criterion:1,task:u,reason:'identical',...w.pin(u),verdict:'accepted'}]});
 expect(w.g.told('speed')).toMatchObject({criteria_met:2,finishable:true});
 // t is reopened and done again with another report: its evidence is stale, told, and the goal does not finish on it.
 w.db.update('task',{id:t},{state:'open'});
 expect(w.g.get('speed')!.evidence[0]!.stale).toBe(`task ${t} is open, not done`);
 const r2=w.finish(t,'PRIVATE report: p50 is 9ms.');
 expect(w.g.get('speed')!.evidence[0]!.stale).toBe(`task ${t}'s report is of attempt 2 now, not 1`);
 expect(w.g.told('speed')).toMatchObject({criteria_met:1,stale:[0],finishable:false});
 const activity=w.g.activity()[0]!;
 expect(activity).not.toHaveProperty("evidence");
 expect(activity.tasks).toEqual([t,u]);
 activity.tasks.length=0;
 expect(w.g.activity()[0]!.tasks).toEqual([t,u]);
 expect(w.g.list()[0]!.evidence[0]!.stale).toContain('attempt 2 now');
 refuses(()=>w.update({revision:6,status:'done',next:''}),'criterion 0 (p50 under 10ms): task');
 // Fresh evidence and done in one change: taken, progress.
 w.clock.t=5000;
 const done=w.update({revision:6,status:'done',evidence:[{criterion:0,task:t,reason:'p50 is 9ms',attempt:r2.attempt,sha256:r2.sha256,verdict:'accepted'}]});
 expect(done).toMatchObject({progress:true,goal:{status:'done',revision:7,progress_at:5000,evidence:[{attempt:2,stale:null},{stale:null}],finishable:false}});
 // No event carries a report.
 expect(JSON.stringify(w.events())).not.toContain('PRIVATE');
 expect(w.events().every(e=>e.public===0)).toBe(true);
});

test('a retired report is stale evidence, and no evidence at all when recorded',()=>{
 const w=world();
 w.create({criteria:['one']});
 const t=w.task();
 w.update({revision:1,link:[t]});
 w.finish(t,'report');
 w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r'}]});
 // What retire-content does: the report cleared and the task marked retired.
 w.s.write(emit=>{w.db.update('task',{id:t},{output:null});emit('task.opened',String(t),{content_retired:true})});
 expect(w.g.get('speed')!.evidence[0]!.stale).toBe(`task ${t}'s report was retired`);
 expect(w.g.list()[0]!.evidence[0]!.stale).toContain('is not the one with sha256');
 refuses(()=>w.update({revision:3,status:'done'}),'was retired');
 refuses(()=>w.update({revision:3,evidence:[{criterion:0,task:t,reason:'again'}]}),'no report on this hub');
});

test('status comes with an explicit blocker or next; a done goal changes only when reopened; criteria carry evidence by their words',()=>{
 const w=world();
 w.create();
 refuses(()=>w.update({revision:1,status:'blocked'}),'give blocker');
 refuses(()=>w.update({revision:1,blocker:'waiting'}),'has no blocker');
 refuses(()=>w.update({revision:1,next:''}),'says what comes next');
 refuses(()=>w.update({revision:1,status:'finished'}),'status is active, blocked, paused, done');
 expect(w.update({revision:1,status:'blocked',blocker:'the benchmark box is down'}).goal).toMatchObject({status:'blocked',blocker:'the benchmark box is down'});
 // Still blocked unless the blocker is cleared, explicitly.
 refuses(()=>w.update({revision:2,status:'active'}),'give blocker "" to clear it');
 expect(w.update({revision:2,status:'paused',blocker:'',next:'Wait for the box'}).goal).toMatchObject({status:'paused',blocker:'',next:'Wait for the box',revision:3});
 expect(w.update({revision:3,status:'active'}).progress).toBe(false);
 // Criteria reworded: evidence stays with the words it was recorded for.
 const t=w.task();
 w.update({revision:4,link:[t]});
 w.finish(t,'report');
 w.update({revision:5,evidence:[{criterion:0,task:t,reason:'r'},{criterion:1,task:t,reason:'r'}]});
 const moved=w.update({revision:6,criteria:['no result changes','p50 under 5ms']});
 expect(moved).toMatchObject({progress:false,goal:{criteria:['no result changes','p50 under 5ms'],evidence:[{criterion:'no result changes',task:t},null]}});
 // Cleared: planning.
 expect(w.update({revision:7,clear_evidence:[0]})).toMatchObject({progress:false,goal:{evidence:[null,null]}});
 refuses(()=>w.update({revision:8,clear_evidence:[0],evidence:[{criterion:0,task:t,reason:'r'}]}),'either cleared or given evidence');
 w.update({revision:8,evidence:[{criterion:0,task:t,reason:'r',...w.pin(t),verdict:'accepted'},{criterion:1,task:t,reason:'r',...w.pin(t),verdict:'accepted'}]});
 w.update({revision:9,status:'done'});
 refuses(()=>w.update({revision:10,priority:3}),'is done: reopen it');
 refuses(()=>w.update({revision:10,status:'active'}),'say what comes next now');
 expect(w.update({revision:10,status:'active',next:'Go below 3ms'}).goal).toMatchObject({status:'active',revision:11});
});

test('a write is one transaction: a refusal in the same write undoes the change, and two changes in one write read each other',()=>{
 const w=world();
 w.create();
 expect(()=>w.s.write(()=>{w.update({revision:1,priority:9});throw Error('the caller changed its mind')})).toThrow('changed its mind');
 expect(w.g.get('speed')).toMatchObject({revision:1,priority:0});
 expect(w.events()).toHaveLength(1);
 w.s.write(()=>{w.update({revision:1,priority:9});w.update({revision:2,next:'Then this'})});
 expect(w.g.get('speed')).toMatchObject({revision:3,priority:9,next:'Then this'});
 // A second ledger on the same store, folding from the start, agrees with the one that folded as it went.
 expect(goalLedger(w.s).list()).toEqual(w.g.list());
});

test('on a hub database on disk: deferred history, nested changes, an undone write, and a restart replay the goals as they were',()=>onDisk((db0,path)=>{
 let db=db0,w=world(db);
 db.checkpoint();
 w.create();
 w.create({key:'memory',title:'Halve memory',criteria:['peak under 1GB'],budget:1,next:'Profile'});
 // The history is by day now: an event reaches it only when its transaction commits.
 db.checkpoint();
 const t=w.task();
 expect(w.update({revision:1,link:[t]}).goal).toMatchObject({revision:2,tasks:[t]});
 expect(w.g.get('speed')).toMatchObject({revision:2,tasks:[t]});
 // Two changes in one outer write: the second reads the first, though neither is in the history yet.
 w.s.write(()=>{
  expect(w.update({revision:2,priority:4}).goal.revision).toBe(3);
  expect(w.update({revision:3,next:'Profile first'}).goal).toMatchObject({revision:4,priority:4,next:'Profile first'});
  expect(w.g.list().find(x=>x.key==='speed')).toMatchObject({revision:4});
 });
 expect(w.g.get('speed')).toMatchObject({revision:4,priority:4});
 // An outer write undone: nothing of it stays, and the next change is on the revision before it.
 expect(()=>w.s.write(()=>{w.update({revision:4,priority:5});throw Error('undone')})).toThrow('undone');
 expect(w.g.get('speed')).toMatchObject({revision:4,priority:4});
 expect(()=>w.s.write(()=>{w.update({revision:4,priority:5});throw Error('undone')})).toThrow('undone');
 w.s.write(()=>{expect(w.update({revision:4,priority:6}).goal.revision).toBe(5)});
 w.finish(t,'PRIVATE disk report');
 w.clock.t=7000;
 w.update({revision:5,evidence:[{criterion:0,task:t,reason:'r'}]});
 const before=w.g.list();
 expect(before.find(x=>x.key==='speed')).toMatchObject({revision:6,progress_at:7000,priority:6});
 db.checkpoint();db.close();
 // Restarted: the same goals, folded from the history alone.
 db=openDatabase(path);w=world(db);
 expect(w.g.list()).toEqual(before);
 // The last change asked again after the restart: a replay; on its old revision otherwise: refused.
 const n=w.events().length;
 expect(w.update({revision:5,evidence:[{criterion:0,task:t,reason:'r'}]})).toMatchObject({replayed:true,goal:{revision:6}});
 refuses(()=>w.update({revision:5,priority:1}),'is at revision 6, not 5');
 expect(w.events()).toHaveLength(n);
 // It goes on where it was, and survives a restart without a checkpoint (the AOF).
 w.update({revision:6,status:'blocked',blocker:'waiting on the box'});
 db.close();
 db=openDatabase(path);w=world(db);
 expect(w.g.get('speed')).toMatchObject({revision:7,status:'blocked',blocker:'waiting on the box',evidence:[{task:t,stale:null},null]});
 expect(JSON.stringify(w.events())).not.toContain('PRIVATE');
 db.close();
}));

test('a ledger folds as events come, and starts over when the history is rewritten',()=>{
 const w=world();
 w.create();
 const first=w.g.list();
 for(let i=1;i<=30;i++)w.update({revision:i,priority:i});
 expect(w.g.get('speed')).toMatchObject({revision:31,priority:30});
 // The history rewritten (the events of a goal dropped, as retention would): the fold starts over.
 w.db.delete('event',{type:'goal.updated'});
 expect(w.g.list()).toEqual(first);
 expect(w.g.get('speed')!.revision).toBe(1);
});

// Type check only: a Store is what goalLedger takes.
const _typed:(s:Store)=>unknown=goalLedger;void _typed;

test('Rdb.transaction: an opaque token per outer transaction, shared by its nested writes, null outside, never one again',()=>{
 const db=new Rdb(),tokens:(object|null)[]=[];
 expect(db.transaction).toBeNull();
 db.tx(()=>{tokens.push(db.transaction);db.tx(()=>tokens.push(db.transaction));db.insert('event',{ts:1,type:'x',subject:'s',data:'{}',public:0});tokens.push(db.transaction)});
 expect(db.transaction).toBeNull();
 expect(tokens[0]).not.toBeNull();
 expect(tokens[1]).toBe(tokens[0]!);
 expect(tokens[2]).toBe(tokens[0]!);
 // It holds nothing and cannot be made to.
 expect(Object.isFrozen(tokens[0])).toBe(true);
 expect(Reflect.ownKeys(tokens[0]!)).toEqual([]);
 expect(Object.getPrototypeOf(tokens[0])).toBeNull();
 // Undone or committed, the next outer transaction has another.
 expect(()=>db.tx(()=>{tokens.push(db.transaction);throw Error('undone')})).toThrow('undone');
 db.tx(()=>tokens.push(db.transaction));
 expect(new Set(tokens).size).toBe(3);
 expect(db.transaction).toBeNull();
});

// An undone write, then in the same synchronous turn another whose first event (not a goal's) is given the seq the undone
// goal event had: nothing of the undone one is read, before that event or after it.
function undoneThenReused(db:Db){
 const w=world(db),seqs:{seq:number,type:string}[]=[];
 w.s.within(e=>seqs.push({seq:e.seq,type:e.type}));
 w.create();
 expect(()=>w.s.write(()=>{w.update({revision:1,priority:9,next:'Undone'});throw Error('undone')})).toThrow('undone');
 const undone=seqs.at(-1)!;
 expect(undone.type).toBe('goal.updated');
 w.s.write(emit=>{
  // Before anything is written in it.
  expect(w.g.get('speed')).toMatchObject({revision:1,priority:0,next:'Measure the join'});
  const other=emit('hub.note','hub',{});
  expect(other.seq).toBe(undone.seq);
  // After an unrelated event took that seq.
  expect(w.g.get('speed')).toMatchObject({revision:1,priority:0});
  expect(w.g.list()[0]).toMatchObject({revision:1,priority:0});
  expect(w.update({revision:1,priority:2}).goal).toMatchObject({revision:2,priority:2,next:'Measure the join'});
  expect(w.update({revision:2,budget:4}).goal).toMatchObject({revision:3,priority:2,budget:4});
 });
 expect(w.g.get('speed')).toMatchObject({revision:3,priority:2,budget:4,next:'Measure the join'});
 expect(goalLedger(w.s).list()).toEqual(w.g.list());
 expect(w.events().map(e=>JSON.parse(e.data).revision)).toEqual([1,2,3]);
 return w;
}

test('after an undone write, an unrelated event reusing its seq brings back nothing of it: in memory',()=>{undoneThenReused(new Rdb())});

test('after an undone write, an unrelated event reusing its seq brings back nothing of it: on disk, and after a restart',()=>onDisk((db0,path)=>{
 db0.checkpoint();
 db0.insert('event',{ts:1,type:'hub.started',subject:'hub',data:'{}',public:0});
 db0.checkpoint();
 undoneThenReused(db0);
 db0.close();
 const db=openDatabase(path);
 try{expect(goalLedger(store(db)).get('speed')).toMatchObject({revision:3,priority:2,budget:4})}finally{db.close()}
}));

test('one transaction listener per store, however many ledgers are made on it',()=>{
 const db=new Rdb(),s=store(db);
 let within=0;
 const real=s.within.bind(s);
 s.within=fn=>{within++;return real(fn)};
 const ledgers=Array.from({length:5},()=>goalLedger(s));
 expect(within).toBe(1);
 ledgers[0]!.create({key:'a',repo,title:'A',criteria:['c'],budget:1,next:'n'},by);
 // Each ledger reads the same goals, in and out of a transaction.
 s.write(()=>{ledgers[1]!.update({key:'a',revision:1,priority:3},by);expect(ledgers[4]!.get('a')).toMatchObject({revision:2,priority:3})});
 for(const l of ledgers)expect(l.get('a')).toMatchObject({revision:2,priority:3});
 // Another store on the same database has its own.
 goalLedger(store(db));
 expect(within).toBe(1);
});

const progressFlags=(w:ReturnType<typeof world>)=>w.events().filter(e=>e.type==='goal.updated').map(e=>JSON.parse(e.data).progress as boolean);

test('progress counts a report once, ever: not again when cleared and re-added, its criterion reworded, or given to another criterion',()=>{
 const w=world();
 w.create({criteria:['a','b']});
 const t=w.task(),u=w.task();
 w.update({revision:1,link:[t,u]});
 const p=w.finish(t,'report one');
 const step=(at:number,a:Record<string,unknown>)=>{w.clock.t=at;const rev=w.g.get('speed')!.revision;return w.update({revision:rev,...a})};
 expect(step(2000,{evidence:[{criterion:0,task:t,reason:'first'}]})).toMatchObject({progress:true,goal:{progress_at:2000}});
 // Cleared, then the same report again: planning both times.
 expect(step(3000,{clear_evidence:[0]})).toMatchObject({progress:false,goal:{progress_at:2000,evidence:[null,null]}});
 expect(step(4000,{evidence:[{criterion:0,task:t,reason:'back'}]})).toMatchObject({progress:false,goal:{progress_at:2000,evidence:[{task:t,sha256:p.sha256,recorded_at:4000},null]}});
 // The same report for another criterion.
 expect(step(5000,{evidence:[{criterion:1,task:t,reason:'also b'}]})).toMatchObject({progress:false,goal:{progress_at:2000}});
 // Its criterion reworded (its evidence goes), then the same report for the new words.
 expect(step(6000,{criteria:['a, reworded','b']}).goal).toMatchObject({progress_at:2000,evidence:[null,{task:t}]});
 const last={evidence:[{criterion:0,task:t,reason:'reworded'}]};
 expect(step(7000,last)).toMatchObject({progress:false,goal:{progress_at:2000,revision:8}});
 // The same call again: a replay, nothing written, no progress.
 const n=w.events().length;
 w.clock.t=7500;
 expect(w.update({revision:7,...last})).toMatchObject({replayed:true,goal:{revision:8,progress_at:2000}});
 expect(w.events()).toHaveLength(n);
 // Another task's report, and another attempt of the same task: each counts, once.
 w.finish(u,'report two');
 expect(step(8000,{evidence:[{criterion:0,task:u,reason:'u'}]})).toMatchObject({progress:true,goal:{progress_at:8000}});
 w.db.update('task',{id:t},{state:'open'});
 w.finish(t,'report one, again');
 expect(step(9000,{evidence:[{criterion:0,task:t,reason:'t, attempt 2',...w.pin(t),verdict:'accepted'}]})).toMatchObject({progress:true,goal:{progress_at:9000,evidence:[{attempt:2},{attempt:1}]}});
 // Finishing the first time is progress, though its report counted already; after a reopen, finishing again is not.
 expect(step(10000,{status:'done',evidence:[{criterion:1,task:t,reason:'t, attempt 2',...w.pin(t),verdict:'accepted'}]})).toMatchObject({progress:true,goal:{status:'done',progress_at:10000}});
 expect(step(11000,{status:'active',next:'Once more'})).toMatchObject({progress:false,goal:{progress_at:10000}});
 expect(step(12000,{status:'done'})).toMatchObject({progress:false,goal:{status:'done',progress_at:10000,updated_at:12000}});
 // As recorded, and as a ledger folding the history from the start takes it.
 expect(progressFlags(w)).toEqual([false,true,false,false,false,false,false,true,true,true,false,false]);
 expect(goalLedger(w.s).get('speed')).toEqual(w.g.get('speed'));
});

// A report recorded in an undone write was never given: recorded after, it is progress. In one write, the second time is not.
function rollbackCounts(db:Db){
 const w=world(db);
 w.create({criteria:['a','b']});
 const t=w.task();
 w.update({revision:1,link:[t]});
 w.finish(t,'report');
 w.clock.t=2000;
 expect(()=>w.s.write(()=>{expect(w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r'}]}).progress).toBe(true);throw Error('undone')})).toThrow('undone');
 expect(w.g.get('speed')).toMatchObject({revision:2,progress_at:1000,evidence:[null,null]});
 w.clock.t=3000;
 w.s.write(()=>{
  expect(w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r'}]})).toMatchObject({progress:true,goal:{progress_at:3000}});
  w.clock.t=3500;
  expect(w.update({revision:3,evidence:[{criterion:1,task:t,reason:'r'}]})).toMatchObject({progress:false,goal:{progress_at:3000}});
 });
 expect(w.g.get('speed')).toMatchObject({revision:4,progress_at:3000,updated_at:3500});
 expect(progressFlags(w)).toEqual([false,true,false]);
 return {w,t};
}

test('progress across an undone write and two changes in one write: in memory',()=>{rollbackCounts(new Rdb())});

test('progress on a database on disk: an undone write counts nothing, and after a restart a report given before is not progress again',()=>onDisk((db0,path)=>{
 db0.checkpoint();
 db0.insert('event',{ts:1,type:'hub.started',subject:'hub',data:'{}',public:0});
 db0.checkpoint();
 const {w,t}=rollbackCounts(db0);
 w.clock.t=4000;
 w.update({revision:4,clear_evidence:[0,1]});
 const before=w.g.get('speed')!;
 expect(before).toMatchObject({revision:5,progress_at:3000,evidence:[null,null]});
 db0.close();
 // Restarted: folded from the history alone, it knows the report was given.
 const db=openDatabase(path);
 try{
  const again=world(db);
  expect(again.g.get('speed')).toEqual(before);
  again.clock.t=5000;
  expect(again.update({revision:5,evidence:[{criterion:0,task:t,reason:'again'}]})).toMatchObject({progress:false,goal:{revision:6,progress_at:3000,updated_at:5000}});
  // The same call again after another restart: a replay.
  db.close();
  const db2=openDatabase(path);
  try{
   const third=world(db2);
   expect(third.update({revision:5,evidence:[{criterion:0,task:t,reason:'again'}]})).toMatchObject({replayed:true,goal:{revision:6,progress_at:3000}});
   expect(progressFlags(third)).toEqual([false,true,false,false,false]);
  }finally{db2.close()}
 }finally{try{db.close()}catch{/* closed above */}}
}));

test('a goal\'s repo is a project as the board names it, with a follow-up room the board opens (at most 140 characters)',()=>{
 const w=world();
 for(const bad of ['nope','octo/','/lab','octo/lab/x','oc to/lab','octo/la b','octo_org/lab','octo/lab+1','a'.repeat(40)+'/lab','octo/'+'b'.repeat(101)])
  refuses(()=>w.create({key:'x',repo:bad}),'repo is owner/name');
 // #lead/follow-ups/ is 17 characters: a repo of 123 fits, one of 124 does not.
 const fits='o'.repeat(23)+'/'+'n'.repeat(99),over='o'.repeat(23)+'/'+'n'.repeat(100);
 expect(`#lead/follow-ups/${fits}`.length).toBe(140);
 refuses(()=>w.create({key:'long',repo:over}),`its follow-up room, #lead/follow-ups/${over}, would be 141 characters`);
 expect(w.events()).toHaveLength(0);
 expect(w.create({key:'long',repo:fits}).goal.repo).toBe(fits);
 expect(w.create({key:'named',repo:'Octo-Org/my.repo_x-1'}).goal.repo).toBe('Octo-Org/my.repo_x-1');
});

test('attached is not accepted: only accepted evidence that holds meets a criterion; a rejected report is no progress until assessed again',()=>{
 const w=world();
 w.create();
 const t=w.task(),u=w.task();
 w.update({revision:1,link:[t,u]});
 const r=w.finish(t,'report t'),q=w.finish(u,'report u');
 refuses(()=>w.update({revision:2,evidence:[{criterion:0,task:t,reason:'x',verdict:'yes'}]}),'verdict is accepted, partial, rejected');
 refuses(()=>w.update({revision:2,evidence:[{criterion:0,task:t,reason:'x',finding:'fine'}]}),'goes with a verdict');
 refuses(()=>w.update({revision:2,evidence:[{criterion:0,task:t,reason:'x',...w.pin(t),verdict:'partial',finding:'a\tb'}]}),'one line');
 refuses(()=>w.update({revision:2,evidence:[{criterion:0,task:t,reason:'x',...w.pin(t),verdict:'partial',finding:'f'.repeat(281)}]}),'finding is 1 to 280');
 expect(w.events()).toHaveLength(2);
 // Rejected: attached, recorded, not progress.
 w.clock.t=2000;
 const rej=w.update({revision:2,evidence:[{criterion:0,task:t,reason:'PRIVATE why not',...w.pin(t),verdict:'rejected',finding:'p50 still above target'}]});
 expect(rej).toMatchObject({progress:false,goal:{progress_at:1000,criteria_met:0,unaccepted:[0],missing:[1],
  evidence:[{task:t,sha256:r.sha256,verdict:'rejected',finding:'p50 still above target',stale:null},null]}});
 // The same report, same reason and assessment: nothing written. Accepted on the same digest: progress, once.
 expect(w.update({revision:3,evidence:[{criterion:0,task:t,reason:'PRIVATE why not',...w.pin(t),verdict:'rejected',finding:'p50 still above target'}]})).toMatchObject({unchanged:true});
 w.clock.t=3000;
 expect(w.update({revision:3,evidence:[{criterion:0,task:t,reason:'re-read',...w.pin(t),verdict:'accepted',finding:'p50 under target'}]}))
  .toMatchObject({progress:true,goal:{revision:4,progress_at:3000,criteria_met:1,evidence:[{verdict:'accepted',finding:'p50 under target'},null]}});
 // Downgraded and upgraded again on that digest: planning, progress_at stays.
 w.clock.t=4000;
 expect(w.update({revision:4,evidence:[{criterion:0,task:t,reason:'re-read',...w.pin(t),verdict:'partial'}]})).toMatchObject({progress:false,goal:{progress_at:3000,criteria_met:0,unaccepted:[0]}});
 expect(w.update({revision:5,evidence:[{criterion:0,task:t,reason:'re-read',...w.pin(t),verdict:'accepted'}]})).toMatchObject({progress:false,goal:{progress_at:3000,criteria_met:1,
  evidence:[{verdict:'accepted',finding:null},null]}});
 // Partial for criterion 1: not finishable, and done is refused saying why.
 w.update({revision:6,evidence:[{criterion:1,task:u,reason:'some',attempt:q.attempt,sha256:q.sha256,verdict:'partial'}]});
 expect(w.g.told('speed')).toMatchObject({criteria_met:1,unaccepted:[1],finishable:false});
 refuses(()=>w.update({revision:7,status:'done'}),'criterion 1 (no result changes): its evidence is partial, not accepted');
 w.update({revision:7,evidence:[{criterion:1,task:u,reason:'all',...w.pin(u),verdict:'accepted'}]});
 expect(w.g.told('speed')).toMatchObject({criteria_met:2,finishable:true});
 // Stale never counts, accepted or not.
 w.db.update('task',{id:u},{state:'open'});
 expect(w.g.told('speed')).toMatchObject({criteria_met:1,stale:[1],finishable:false,evidence:[{verdict:'accepted'},{verdict:'accepted',stale:`task ${u} is open, not done`}]});
 expect(w.g.told('speed')).not.toHaveProperty('unaccepted');
 refuses(()=>w.update({revision:8,status:'done'}),`criterion 1 (no result changes): task ${u} is open, not done`);
 // As recorded, and as a ledger folding the history takes it; no reason in what the board reads beyond the ledger's Goal.
 expect(progressFlags(w)).toEqual([false,false,true,false,false,true,false]);
 expect(goalLedger(w.s).get('speed')).toEqual(w.g.get('speed'));
 expect(JSON.parse(w.events()[2]!.data).evidence).toEqual([{criterion:0,text:'p50 under 10ms',task:t,attempt:1,sha256:r.sha256,reason:'PRIVATE why not',verdict:'rejected',finding:'p50 still above target'}]);
 expect(JSON.parse(w.events()[5]!.data).evidence[0]).not.toHaveProperty('finding');
});

test('legacy evidence, recorded before verdicts, is unassessed: a goal done on it stays done, finishing it again takes accepted evidence',()=>{
 const w=world();
 const t=w.task();
 const r=w.finish(t,'old report');
 // The history as an earlier hub wrote it: no verdict, no finding, no next_actor.
 w.s.write(emit=>{
  emit('goal.created','goal:speed',{key:'speed',repo,title:'Old',criteria:['a'],priority:0,budget:2,next:'go',status:'active',blocker:'',revision:1,by},false);
  emit('goal.updated','goal:speed',{key:'speed',base:1,revision:2,link:[t],evidence:[{criterion:0,text:'a',task:t,attempt:1,sha256:r.sha256,reason:'old'}],progress:true,asked:{},by},false);
  emit('goal.updated','goal:speed',{key:'speed',base:2,revision:3,set:{status:'done',next:''},progress:true,asked:{},by},false);
 });
 const g=goalLedger(w.s);
 expect(g.told('speed')).toMatchObject({status:'done',revision:3,next_actor:null,criteria_met:0,unaccepted:[0],finishable:false,
  evidence:[{task:t,verdict:null,finding:null,stale:null}]});
 // Reopened: the same report does not finish it until accepted, and accepting it (the same digest) is no new progress.
 w.clock.t=5000;
 g.update({key:'speed',revision:3,status:'active',next:'Assess it'},by);
 refuses(()=>g.update({key:'speed',revision:4,status:'done',next:''},by),'criterion 0 (a): its evidence is unassessed, not accepted');
 expect(g.update({key:'speed',revision:4,evidence:[{criterion:0,task:t,reason:'old',...w.pin(t),verdict:'accepted'}]},by)).toMatchObject({progress:false,goal:{criteria_met:1,finishable:true,progress_at:1000}});
 expect(g.update({key:'speed',revision:5,status:'done',next:''},by)).toMatchObject({progress:false,goal:{status:'done'}});
});

test('next_actor is informational: given on create or update, cleared when next is replaced unless given with it',()=>{
 const w=world();
 refuses(()=>w.create({next_actor:'robot'}),'next_actor is lead, advisor, person, worker');
 expect(w.create({next_actor:'worker'}).goal).toMatchObject({next_actor:'worker',revision:1});
 expect(w.create({next_actor:'worker'})).toMatchObject({replayed:true});
 refuses(()=>w.create({next_actor:'lead'}),'exists already');
 // The same next again: nothing changes. A new next: next_actor goes, recorded.
 expect(w.update({revision:1,next:'Measure the join'})).toMatchObject({unchanged:true});
 expect(w.update({revision:1,next:'Profile'}).goal).toMatchObject({next:'Profile',next_actor:null,revision:2});
 expect(JSON.parse(w.events()[1]!.data).set).toEqual({next:'Profile',next_actor:null});
 // Resupplied with next: kept. Changed alone: next stays.
 expect(w.update({revision:2,next:'Ask',next_actor:'person'}).goal).toMatchObject({next:'Ask',next_actor:'person'});
 expect(w.update({revision:3,next_actor:'advisor'}).goal).toMatchObject({next:'Ask',next_actor:'advisor'});
 expect(w.update({revision:4,priority:2}).goal).toMatchObject({next_actor:'advisor'});
 expect(w.update({revision:5,next_actor:''}).goal).toMatchObject({next_actor:null});
 expect(w.update({revision:6,next_actor:null})).toMatchObject({unchanged:true});
 // No next set and none before: nothing recorded for next_actor.
 expect(JSON.parse(w.events().at(-1)!.data).set).toEqual({next_actor:null});
 expect(w.update({revision:6,next:'Again'})).toMatchObject({goal:{revision:7}});
 expect(JSON.parse(w.events().at(-1)!.data).set).toEqual({next:'Again'});
 expect(goalLedger(w.s).get('speed')).toEqual(w.g.get('speed'));
 // Nothing dispatched: no task opened by any of it.
 expect(w.db.count('task',{})).toBe(0);
});

test('criteria_revision is the revision of the last effective criteria change: 1 as created, not moved by anything else, the same on replay',()=>{
 const w=world();
 expect(w.create().goal).toMatchObject({revision:1,criteria_revision:1});
 const t=w.task();
 w.finish(t,'report');
 // Planning, links, evidence, status, next_actor and criteria given as they stand: no bump.
 w.update({revision:1,title:'T',priority:4,budget:2,next:'n',next_actor:'lead',link:[t]});
 w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r',...w.pin(t),verdict:'accepted'}]});
 w.update({revision:3,status:'blocked',blocker:'b'});
 expect(w.update({revision:4,criteria:['p50 under 10ms','no result changes']})).toMatchObject({unchanged:true});
 expect(w.g.told('speed')).toMatchObject({revision:4,criteria_revision:1});
 // Reworded (with another field in the same change): bumped to that revision. Reordered: bumped, the indexes moved.
 expect(w.update({revision:4,criteria:['p50 under 5ms','no result changes'],priority:5}).goal).toMatchObject({revision:5,criteria_revision:5});
 w.update({revision:5,next_actor:'worker'});
 expect(w.g.get('speed')).toMatchObject({revision:6,criteria_revision:5});
 expect(w.update({revision:6,criteria:['no result changes','p50 under 5ms']}).goal).toMatchObject({revision:7,criteria_revision:7});
 w.update({revision:7,status:'active',blocker:'',next:'go'});
 expect(w.g.get('speed')!.criteria_revision).toBe(7);
 expect(goalLedger(w.s).get('speed')).toEqual(w.g.get('speed'));
 expect(w.g.list()[0]!.criteria_revision).toBe(7);
});

test('criteria_revision over a legacy history: worked out by the fold, a set.criteria equal to what stood is no change',()=>{
 const w=world();
 w.s.write(emit=>{
  emit('goal.created','goal:old',{key:'old',repo,title:'Old',criteria:['a','b'],priority:0,budget:2,next:'go',status:'active',blocker:'',revision:1,by},false);
  emit('goal.updated','goal:old',{key:'old',base:1,revision:2,set:{title:'Older'},progress:false,asked:{},by},false);
  emit('goal.updated','goal:old',{key:'old',base:2,revision:3,set:{criteria:['a','c']},progress:false,asked:{},by},false);
  emit('goal.updated','goal:old',{key:'old',base:3,revision:4,set:{criteria:['a','c'],next:'again'},progress:false,asked:{},by},false);
  emit('goal.updated','goal:old',{key:'old',base:4,revision:5,set:{priority:1},progress:false,asked:{},by},false);
 });
 expect(goalLedger(w.s).get('old')).toMatchObject({revision:5,criteria:['a','c'],criteria_revision:3});
 expect(w.g.get('old')).toEqual(goalLedger(w.s).get('old'));
});

test('retry of the last legacy evidence request across upgrade is a replay, not an assessment',()=>{
 const w=world(),t=w.task(),r=w.finish(t,'prior');
 const entry={criterion:0,task:t,reason:'old'};
 w.s.write(emit=>{
  emit('goal.created','goal:speed',{key:'speed',repo,title:'Old',criteria:['a'],priority:0,budget:2,next:'go',status:'active',blocker:'',revision:1,by},false);
  emit('goal.updated','goal:speed',{key:'speed',base:1,revision:2,link:[t],evidence:[{...entry,text:'a',attempt:1,sha256:r.sha256}],progress:true,asked:{set:{},links:[t],clears:[],asked:[entry]},by},false);
 });
 const g=goalLedger(w.s),a={key:'speed',revision:1,link:[t],evidence:[entry]};
 expect(g.update(a,by)).toMatchObject({replayed:true,goal:{revision:2,criteria_met:0}});
 refuses(()=>g.update({...a,evidence:[{...entry,verdict:'accepted'}]},by),'changed since');
});

test('responsibility cannot survive a changed blocker or completion; findings are display-safe',()=>{
 const w=world(),task=w.task();w.finish(task,'ok');w.create({criteria:['one'],next_actor:'worker'});
 expect(w.update({revision:1,status:'blocked',blocker:'decision'}).goal.next_actor).toBeNull();
 expect(w.update({revision:2,blocker:'another',next_actor:'person'}).goal.next_actor).toBe('person');
 const entry={criterion:0,task,reason:'ok',...w.pin(task),verdict:'accepted'};
 for(const c of ['\u0085','\u2028','\u202e','\u2066'])refuses(()=>w.update({revision:3,link:[task],evidence:[{...entry,finding:'a'+c+'b'}]}),'control characters');
 expect(w.update({revision:3,status:'done',blocker:'',link:[task],evidence:[entry]}).goal.next_actor).toBeNull();
});

test('a verdict is pinned by attempt and sha256 both, compared with the task as it is in the verdict\'s transaction; stale pins say reread, reassess, reattach',()=>{
 const w=world();
 w.create({criteria:['one']});
 const t=w.task();
 w.update({revision:1,link:[t]});
 const p1=w.finish(t,'report');
 const entry={criterion:0,task:t,reason:'r'};
 const reread=`reread it with task_get {id: ${t}, report_from: 0} (plain task_get gives no digest), reassess it, and reattach the evidence with the attempt and sha256 that read gives`;
 const n=w.events().length;
 // Missing pins: refused, naming task_get with report_from: 0, giving no digest. A bare attachment needs neither (below).
 refuses(()=>w.update({revision:2,evidence:[{...entry,verdict:'accepted'}]}),`a verdict needs both attempt and sha256 of the report you assessed, missing attempt and sha256: ${reread}`);
 refuses(()=>w.update({revision:2,evidence:[{...entry,sha256:p1.sha256,verdict:'partial'}]}),`missing attempt: ${reread}`);
 refuses(()=>w.update({revision:2,evidence:[{...entry,attempt:p1.attempt,verdict:'rejected'}]}),`missing sha256: ${reread}`);
 expect(()=>w.update({revision:2,evidence:[{...entry,verdict:'accepted'}]})).not.toThrow(p1.sha256);
 refuses(()=>w.update({revision:2,evidence:[{...entry,attempt:-1,sha256:p1.sha256,verdict:'accepted'}]}),'attempt is a whole number from 0');
 refuses(()=>w.update({revision:2,evidence:[{...entry,attempt:0,sha256:p1.sha256,verdict:'accepted'}]}),`report is of attempt 1 now, not 0: ${reread}`);
 refuses(()=>w.update({revision:2,evidence:[{...entry,attempt:2,sha256:p1.sha256,verdict:'accepted'}]}),`report is of attempt 1 now, not 2: ${reread}`);
 expect(w.events()).toHaveLength(n);
 const pinned={...entry,...p1,verdict:'rejected' as const};
 expect(w.update({revision:2,evidence:[pinned]})).toMatchObject({goal:{revision:3,evidence:[{attempt:1,sha256:p1.sha256,verdict:'rejected'}]}});
 // The exact call again: a replay, nothing written.
 expect(w.update({revision:2,evidence:[pinned]})).toMatchObject({replayed:true,goal:{revision:3}});
 expect(w.events()).toHaveLength(n+1);

 // Control: changed bytes, same attempt. The attempt pin matches; the digest does not, and the verdict is refused.
 w.db.update('task',{id:t},{output:'report, edited in place'});
 const edited={attempt:1,sha256:reportDigest('report, edited in place')};
 expect(w.pin(t)).toEqual(edited);
 const bytes=()=>w.update({revision:3,evidence:[{...pinned,verdict:'accepted'}]});
 refuses(bytes,`Task ${t}'s report is not the one with sha256 ${p1.sha256} now: ${reread}`);
 expect(bytes).not.toThrow('is of attempt');
 expect(bytes).not.toThrow(edited.sha256);
 // Pinned to it as it now reads: taken. Then put back, a fresh read pinned, as the lead would.
 expect(w.update({revision:3,evidence:[{...entry,...edited,verdict:'partial'}]})).toMatchObject({goal:{revision:4,evidence:[{attempt:1,sha256:edited.sha256,verdict:'partial'}]}});
 w.db.update('task',{id:t},{output:'report'});

 // Control: changed attempt, identical bytes. The digest pin matches; the attempt does not, and the verdict is refused.
 w.db.update('task',{id:t},{state:'open'});
 const p2=w.finish(t,'report');
 expect(p2).toEqual({attempt:2,sha256:p1.sha256});
 const redo=()=>w.update({revision:4,evidence:[{...entry,...p1,verdict:'accepted'}]});
 refuses(redo,`Task ${t}'s report is of attempt 2 now, not 1: ${reread}`);
 expect(redo).not.toThrow('is not the one with sha256');
 refuses(()=>w.update({revision:4,evidence:[{...entry,sha256:p2.sha256,verdict:'accepted'}]}),`missing attempt: ${reread}`);
 // Both off (a redo with other bytes): both said.
 w.db.update('task',{id:t},{state:'open'});
 const p3=w.finish(t,'report, redone');
 refuses(()=>w.update({revision:4,evidence:[{...entry,...p2,verdict:'accepted'}]}),`report is of attempt 3 now, not 2 and is not the one with sha256 ${p2.sha256} now: ${reread}`);
 // Nor does a stale pin slip through on a bare attachment.
 refuses(()=>w.update({revision:4,evidence:[{...entry,attempt:p2.attempt}]}),`is of attempt 3 now, not 2: ${reread}`);
 expect(w.events()).toHaveLength(n+2);
 expect(w.g.told('speed')).toMatchObject({criteria_met:0,stale:[0]});

 // In one transaction: a task redone inside the write that gives the verdict is what the pins are compared with.
 expect(()=>w.s.write(()=>{
  w.db.update('task',{id:t},{state:'open'});w.finish(t,'report, redone');
  w.update({revision:4,evidence:[{...entry,...p3,verdict:'accepted'}]});
 })).toThrow('is of attempt 4 now, not 3');
 expect(w.pin(t)).toEqual(p3);
 expect(w.events()).toHaveLength(n+2);
 // Pinned to the report as it is: taken, and done on it.
 expect(w.update({revision:4,status:'done',next:'',evidence:[{...entry,...p3,verdict:'accepted'}]}))
  .toMatchObject({goal:{status:'done',evidence:[{attempt:3,sha256:p3.sha256,verdict:'accepted',stale:null}]}});
 // Reopening retains the same assessment on bare reattachment.
 w.update({revision:5,status:'active',next:'again'});
 expect(w.update({revision:6,evidence:[{...entry,reason:'bare'}]})).toMatchObject({goal:{evidence:[{attempt:3,verdict:'accepted'}]}});
 expect(goalLedger(w.s).get('speed')).toEqual(w.g.get('speed'));
});

test('a verdict recorded by a client from before pins replays as it was; a new one from it is refused',()=>{
 const w=world(),t=w.task(),r=w.finish(t,'prior');
 const entry={criterion:0,task:t,reason:'old',verdict:'accepted'};
 w.s.write(emit=>{
  emit('goal.created','goal:speed',{key:'speed',repo,title:'Old',criteria:['a'],priority:0,budget:2,next:'go',status:'active',blocker:'',revision:1,by},false);
  emit('goal.updated','goal:speed',{key:'speed',base:1,revision:2,link:[t],evidence:[{criterion:0,text:'a',task:t,attempt:1,sha256:r.sha256,reason:'old',verdict:'accepted'}],progress:true,
   asked:{set:{},links:[t],clears:[],asked:[{...entry,finding:null}]},by},false);
 });
 const g=goalLedger(w.s);
 expect(g.update({key:'speed',revision:1,link:[t],evidence:[entry]},by)).toMatchObject({replayed:true,goal:{revision:2,criteria_met:1}});
 refuses(()=>g.update({key:'speed',revision:2,evidence:[{...entry,finding:'new'}]},by),`a verdict needs both attempt and sha256 of the report you assessed, missing attempt and sha256: reread it with task_get {id: ${t}, report_from: 0}`);
 // A bare attachment from it preserves the existing acceptance.
 expect(g.update({key:'speed',revision:2,evidence:[{criterion:0,task:t,reason:'again'}]},by)).toMatchObject({goal:{revision:3,evidence:[{verdict:'accepted'}]}});
});
