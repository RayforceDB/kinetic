import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {Rdb} from './rdb';
import {store} from './store';
import {reportDigest} from './context';
import {goalLedger,type GoalHistory} from './goals';

// The goal lineage (goals.ts, goalLedger(store).lineage): a goal's private history replayed with the fold, every effective
// criteria revision and every attachment per revision it applied to, read with the open transaction, changing nothing.

const repo='octo/lab',by={token:'lead',scope:'lead'};
function world(db:Rdb=new Rdb()){
 const clock={t:1000},s=store(db,()=>clock.t),g=goalLedger(s);
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'design',title:'t',state:'open',created_at:1,...o}).id as number;
 const finish=(id:number,output:string)=>{
  const n=(db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
  db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:n,output});
  return {attempt:n,sha256:reportDigest(output)};
 };
 const events=()=>db.find<{seq:number}>('event',{},{order:'seq'});
 const create=(a:Record<string,unknown>={})=>g.create({key:'speed',repo,title:'Make the join fast',criteria:['a','b'],budget:3,next:'Measure',...a},by);
 const update=(a:Record<string,unknown>,key='speed')=>g.update({key,...a},by);
 return {db,s,g,clock,task,finish,events,create,update};
}
function onDisk(check:(db:ReturnType<typeof openDatabase>)=>void){
 const dir=mkdtempSync(join(tmpdir(),'goal-lineage-')),db=openDatabase(join(dir,'hub.rdb'));
 try{check(db)}finally{try{db.close()}catch{/* closed */}rmSync(dir,{recursive:true,force:true})}
}
const keys=(h:GoalHistory[])=>h.map(x=>x.key);

test('filters: keys, tasks linked (any), both as an intersection; an empty list matches none',()=>{
 const w=world();
 w.create();
 w.create({key:'memory',priority:5});
 w.create({key:'docs',repo:'octo/other'});
 const t1=w.task(),t2=w.task(),t3=w.task({repo:'octo/other'});
 w.update({revision:1,link:[t1]});
 w.update({revision:1,link:[t1,t2]},'memory');
 w.update({revision:1,link:[t3]},'docs');
 // Ordered as goals are: active, then priority, highest first, then key.
 expect(keys(w.g.lineage())).toEqual(['memory','docs','speed']);
 expect(keys(w.g.lineage({}))).toEqual(['memory','docs','speed']);
 expect(keys(w.g.lineage({keys:['speed','none']}))).toEqual(['speed']);
 expect(keys(w.g.lineage({tasks:[t1]}))).toEqual(['memory','speed']);
 expect(keys(w.g.lineage({tasks:[t2,t3]}))).toEqual(['memory','docs']);
 expect(keys(w.g.lineage({keys:['speed','docs'],tasks:[t1,t2]}))).toEqual(['speed']);
 expect(keys(w.g.lineage({keys:['docs'],tasks:[t1]}))).toEqual([]);
 expect(w.g.lineage({keys:[]})).toEqual([]);
 expect(w.g.lineage({tasks:[]})).toEqual([]);
 expect(w.g.lineage({keys:['speed'],tasks:[]})).toEqual([]);
 expect(w.g.lineage({tasks:[999]})).toEqual([]);
 expect(w.g.lineage({keys:['speed']})[0]).toMatchObject({key:'speed',repo,status:'active',tasks:[t1],criteria_revision:1,
  revisions:[{criteria_revision:1,criteria:[{text:'a',previous:null},{text:'b',previous:null}]}],evidence:[]});
});

test('history: every criteria revision oldest first, reorder carries, a replace or clear in the same change leaves no carried record, stale as goal_get',()=>{
 const w=world();
 w.create();
 const t=w.task();
 w.update({revision:1,link:[t]});
 const one=w.finish(t,'report one');
 w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r'}]});
 // Reordered: the report goes with its words, to index 1, recorded for revision 4 too.
 w.update({revision:3,criteria:['b','a']});
 // Reordered back and 'a' cleared in the same change: nothing carried for revision 5.
 w.update({revision:4,criteria:['a','b'],clear_evidence:[0]});
 w.update({revision:5,evidence:[{criterion:1,task:t,reason:'r'}]});
 // Reworded and the carried 'b' replaced in the same change: only the new attachment for revision 7.
 w.update({revision:6,criteria:['c','b'],evidence:[{criterion:1,task:t,reason:'again'}]});
 // Not a criteria change: no revision.
 w.update({revision:7,priority:2});
 w.update({revision:8,criteria:['c','b'],next:'Then'});
 const before=w.g.get('speed');
 const [h]=w.g.lineage({keys:['speed']});
 expect(h).toEqual({key:'speed',repo,status:'active',tasks:[t],criteria_revision:7,
  revisions:[
   {criteria_revision:1,criteria:[{text:'a',previous:null},{text:'b',previous:null}]},
   {criteria_revision:4,criteria:[{text:'b',previous:1},{text:'a',previous:0}]},
   {criteria_revision:5,criteria:[{text:'a',previous:1},{text:'b',previous:0}]},
   {criteria_revision:7,criteria:[{text:'c',previous:null},{text:'b',previous:1}]},
  ],
  evidence:[
   {criteria_revision:1,index:0,task:t,...one,verdict:null,current:false,stale:null},
   {criteria_revision:4,index:1,task:t,...one,verdict:null,current:false,stale:null},
   {criteria_revision:5,index:1,task:t,...one,verdict:null,current:false,stale:null},
   {criteria_revision:7,index:1,task:t,...one,verdict:null,current:true,stale:null},
  ]});
 // Reading changes nothing, and what it hands out is its own.
 h!.revisions.length=0;h!.evidence[3]!.current=false;h!.tasks.push(99);
 expect(w.g.get('speed')).toEqual(before);
 expect(w.g.lineage({keys:['speed']})[0]!.evidence[3]!.current).toBe(true);
 expect(w.g.lineage({keys:['speed']})).toEqual(goalLedger(w.s).lineage({keys:['speed']}));
 // A new attempt: the current attachment is stale, as goal_get says; past ones carry no reason.
 w.finish(t,'report two');
 const told=w.g.told('speed');
 expect(told.evidence[1]!.stale).toMatch(/attempt 2 now, not 1/);
 const ev=w.g.lineage({keys:['speed']})[0]!.evidence;
 expect(ev.map(e=>e.stale)).toEqual([null,null,null,told.evidence[1]!.stale]);
 // Cleared: nothing is current.
 w.update({revision:9,clear_evidence:[1]});
 expect(w.g.lineage({keys:['speed']})[0]!.evidence.map(e=>[e.current,e.stale])).toEqual([[false,null],[false,null],[false,null],[false,null]]);
});

test('verdict: recorded with each attachment, carried with it across criteria revisions, kept by a bare reattachment, and a reassessment is a new record',()=>{
 const w=world();
 w.create();
 const t=w.task(),u=w.task();
 w.update({revision:1,link:[t,u]});
 const one=w.finish(t,'report one'),other=w.finish(u,'report u');
 const pin=(p:{attempt:number,sha256:string},verdict:string)=>({...p,verdict});
 w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r',...pin(one,'accepted')},{criterion:1,task:u,reason:'r',...pin(other,'partial')}]});
 // Reordered, then 'b' reworded: each verdict goes with its words; a reworded criterion has none.
 w.update({revision:3,criteria:['b','a']});
 w.update({revision:4,criteria:['b, reworded','a']});
 const ev=()=>w.g.lineage({keys:['speed']})[0]!.evidence.map(e=>[e.criteria_revision,e.index,e.task===t?'t':'u',e.verdict,e.current]);
 expect(ev()).toEqual([[1,0,'t','accepted',false],[1,1,'u','partial',false],[4,0,'u','partial',false],[4,1,'t','accepted',false],[5,1,'t','accepted',true]]);
 // A bare reattachment of the same report keeps the verdict (as the event records it); a new verdict replaces it.
 w.update({revision:5,evidence:[{criterion:1,task:t,reason:'again'}]});
 w.update({revision:6,evidence:[{criterion:1,task:t,reason:'again',...pin(one,'rejected')}]});
 expect(ev().slice(4)).toEqual([[5,1,'t','accepted',false],[5,1,'t','accepted',false],[5,1,'t','rejected',true]]);
 // As goal_get has it for the current attachment.
 expect(w.g.get('speed')!.evidence[1]!.verdict).toBe('rejected');
 // Stale keeps its verdict: staleness and assessment are told apart.
 w.finish(t,'report two');
 expect(w.g.lineage({keys:['speed']})[0]!.evidence.at(-1)).toMatchObject({verdict:'rejected',current:true,stale:expect.stringMatching(/attempt 2 now, not 1/)});
});

function inTransaction(db:Rdb,disk=false){
 const w=world(db);
 w.create();
 w.create({key:'memory'});
 if(disk)db.checkpoint(); // Partition existing events before the open writes.
 const t=w.task();
 w.update({revision:1,link:[t]});
 w.finish(t,'report');
 const before=w.g.lineage();
 const n=w.events().length;
 // Read within the write: the open changes show; undone, they never happened.
 expect(()=>w.s.write(()=>{
  w.update({revision:2,criteria:['b','a'],evidence:[{criterion:0,task:t,reason:'r'}]});
  const [h]=w.g.lineage({keys:['speed'],tasks:[t]});
  expect(h).toMatchObject({criteria_revision:3,revisions:[{criteria_revision:1},{criteria_revision:3}],evidence:[{criteria_revision:3,index:0,current:true,stale:null}]});
  w.update({revision:3,criteria:['a','b']});
  expect(w.g.lineage({keys:['speed']})[0]!.evidence.map(e=>[e.criteria_revision,e.index,e.current])).toEqual([[3,0,false],[4,1,true]]);
  throw Error('undone');
 })).toThrow('undone');
 expect(w.events()).toHaveLength(n);
 expect(w.g.lineage()).toEqual(before);
 expect(w.g.lineage({keys:['speed']})[0]).toMatchObject({criteria_revision:1,evidence:[]});
 // Committed: two changes in one write, read after as within.
 w.s.write(()=>{
  w.update({revision:2,criteria:['b','a'],evidence:[{criterion:0,task:t,reason:'r'}]});
  w.update({revision:3,criteria:['a','b']});
 });
 const after=w.g.lineage({keys:['speed']});
 expect(after[0]!.evidence.map(e=>[e.criteria_revision,e.index,e.current])).toEqual([[3,0,false],[4,1,true]]);
 expect(goalLedger(w.s).lineage()).toEqual(w.g.lineage());
 expect(w.g.lineage({keys:['memory']})[0]).toMatchObject({key:'memory',tasks:[],evidence:[]});
}

test('the open transaction is read, and an undone one leaves nothing: in memory',()=>{inTransaction(new Rdb())});
test('the open transaction is read, and an undone one leaves nothing: on disk',()=>onDisk(db=>{inTransaction(db,true)}));
