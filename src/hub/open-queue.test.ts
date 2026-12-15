import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {addWork,attemptTask,type Work} from './open-queue';

const work=(head:string,extra:Partial<Work>={}):Work=>({repo:'octo/project',number:7,base:'a'.repeat(40),head:head.repeat(40),role:'review',source:'diff --git a/x b/x\n',authorId:1001,...extra});
const states=(db:Database)=>db.query('SELECT head,state FROM work ORDER BY key').values();

test('work is added once per PR head and role, and a new head supersedes open work',()=>{
 using db=new Database(':memory:');
 expect(addWork(db,work('b'))).toBe('added');
 expect(addWork(db,work('b'))).toBe('exists');
 expect(addWork(db,work('b',{role:'test'}))).toBe('added');
 db.run("UPDATE work SET state='assigned' WHERE role='test'");
 expect(addWork(db,work('c'))).toBe('added');
 expect(addWork(db,work('c',{role:'test'}))).toBe('added');
 expect(states(db)).toEqual([['b'.repeat(40),'superseded'],['b'.repeat(40),'assigned'],['c'.repeat(40),'open'],['c'.repeat(40),'open']]);
});

test('each attempt round is a distinct task, and invalid work is rejected',()=>{
 expect(attemptTask(work('b'),1).id).not.toBe(attemptTask(work('b'),2).id);
 using db=new Database(':memory:');
 for(const bad of [work('b',{repo:'not a repo'}),work('b',{authorId:0}),work('b',{source:''}),work('z')])
  expect(()=>addWork(db,bad)).toThrow();
});

import {claimWork,settleWork,maxAttempts,leaseMs,releaseQueued,renewLeases,retakeMs} from './open-queue';
import {initDispatch,nextDispatch,recordFailure,recordRefusal,recordResult,recordYield} from './node-dispatch';

const pin=(d:string)=>d.repeat(64);
const taker=(d:string,accountId:number,extra:object={})=>({pin:pin(d),accountId,roles:['review'],...extra});
const review=JSON.stringify({verdict:'pass',summary:'Looks right.'});
function ledger(){const db=new Database(':memory:');initDispatch(db);return db}
const workState=(db:Database)=>db.query('SELECT state,attempts FROM work').get();

test('nobody takes work on their own PR, and opt-ins limit roles and projects',()=>{
 using db=ledger();addWork(db,work('b'));
 expect(claimWork(db,taker('a',1001))).toBeNull();
 expect(claimWork(db,taker('c',2002,{roles:['code']}))).toBeNull();
 expect(claimWork(db,taker('c',2002,{projects:['someone/else']}))).toBeNull();
 // GitHub names are case-insensitive.
 expect(claimWork(db,taker('h',6006,{projects:['OCTO/Project'],roles:['test']}))).toBeNull();
 const task=claimWork(db,taker('c',2002,{projects:['Octo/PROJECT']}))!;
 expect(task.id).toBe(attemptTask(work('b'),1).id);
 expect(workState(db)).toEqual({state:'assigned',attempts:1});
 // Assigned work is not offered to anyone else.
 expect(claimWork(db,taker('d',3003))).toBeNull();
 expect(nextDispatch(db,pin('c'),true)).toEqual({op:'run',task});
});

test('a finished attempt completes the work and records who did it',()=>{
 using db=ledger();addWork(db,work('b'));
 const task=claimWork(db,taker('c',2002))!;
 nextDispatch(db,pin('c'),true);
 recordResult(db,pin('c'),{id:task.id,digest:task.digest,output:review});
 settleWork(db);
 expect(workState(db)).toEqual({state:'done',attempts:1});
 expect(db.query('SELECT account_id,outcome FROM work_attempt').all()).toEqual([{account_id:2002,outcome:'finished'}]);
});

test('failed and refused attempts reopen under a new round for someone else; only failures count toward the limit',()=>{
 using db=ledger();addWork(db,work('b'));
 const first=claimWork(db,taker('c',2002))!;
 nextDispatch(db,pin('c'),true);recordFailure(db,pin('c'),first.id,first.digest,'exited');settleWork(db);
 expect(db.query('SELECT state,attempts,failures FROM work').get()).toEqual({state:'open',attempts:1,failures:1});
 // The same account does not get the item again.
 expect(claimWork(db,taker('e',2002))).toBeNull();
 const second=claimWork(db,taker('d',3003))!;
 expect(second.id).toBe(attemptTask(work('b'),2).id);
 // A refusal (paused, no free slot) is a handoff, not a failure.
 nextDispatch(db,pin('d'),true);recordRefusal(db,pin('d'),second.id,second.digest,'declined');settleWork(db);
 expect(db.query('SELECT state,failures FROM work').get()).toEqual({state:'open',failures:1});
 for(const [d,account] of [['1',4004],['2',5005]] as const){
  const t=claimWork(db,taker(d,account))!;
  nextDispatch(db,pin(d),true);recordFailure(db,pin(d),t.id,t.digest,'not-started');settleWork(db);
 }
 expect(db.query('SELECT state,attempts,failures FROM work').get()).toEqual({state:'abandoned',attempts:4,failures:maxAttempts});
 expect(db.query('SELECT outcome,reason FROM work_attempt ORDER BY round').all()).toEqual([
  {outcome:'failed',reason:'exited'},{outcome:'refused',reason:'declined'},{outcome:'failed',reason:'not-started'},{outcome:'failed',reason:'not-started'}]);
 expect(claimWork(db,taker('h',6006))).toBeNull();
});

test('a running attempt keeps its lease while its node polls, and loses it two minutes after',()=>{
 using db=ledger();addWork(db,work('b'),0);
 const t0=1_000_000;
 claimWork(db,taker('c',2002),t0);nextDispatch(db,pin('c'),true);
 renewLeases(db,pin('c'),t0+1000);
 settleWork(db,t0+1000+leaseMs);
 expect(workState(db)).toEqual({state:'assigned',attempts:1});
 settleWork(db,t0+1000+leaseMs+1);
 expect(workState(db)).toEqual({state:'open',attempts:1});
 // It saved no checkpoint, so the missed lease counts as a failure.
 expect(db.query('SELECT outcome,reason FROM work_attempt').get()).toEqual({outcome:'expired',reason:'lease'});
 expect(db.query('SELECT failures FROM work').get()).toEqual({failures:1});
 // The reclaimed dispatch is terminal: never offered again, no result accepted.
 expect(nextDispatch(db,pin('c'),true)).toBeNull();
 const task=attemptTask(work('b'),1);
 expect(()=>recordResult(db,pin('c'),{id:task.id,digest:task.digest,output:review})).toThrow('released');
});

test('work queued for a node that never starts it is reclaimed after the lease, or at once when it has no capacity',()=>{
 using db=ledger();addWork(db,work('b'),0);addWork(db,{...work('c'),number:8},0);
 const t0=1_000_000;
 claimWork(db,taker('c',2002),t0);
 // Polls do not renew queued work: the node is busy and never takes it.
 renewLeases(db,pin('c'),t0+60_000);
 settleWork(db,t0+leaseMs+1);
 expect(db.query('SELECT outcome,reason FROM work_attempt').get()).toEqual({outcome:'expired',reason:'lease'});
 claimWork(db,taker('d',3003),t0+leaseMs+2);
 releaseQueued(db,pin('d'),'paused',t0+leaseMs+3);
 settleWork(db,t0+leaseMs+3);
 expect(db.query('SELECT outcome,reason FROM work_attempt WHERE node_pin=?').get(pin('d'))).toEqual({outcome:'yielded',reason:'paused'});
 expect(db.query('SELECT failures FROM work WHERE number=7').get()).toEqual({failures:1});
});

test('an account that gave work back gets it again only after it waited open for retakeMs',()=>{
 using db=ledger();addWork(db,work('b'),0);
 const t0=1_000_000;
 const first=claimWork(db,taker('c',2002),t0)!;nextDispatch(db,pin('c'),true);
 recordYield(db,pin('c'),first.id,first.digest,'paused');settleWork(db,t0+10);
 expect(db.query('SELECT outcome,reason FROM work_attempt').get()).toEqual({outcome:'yielded',reason:'paused'});
 expect(db.query('SELECT state,failures FROM work').get()).toEqual({state:'open',failures:0});
 expect(claimWork(db,taker('c',2002),t0+10+retakeMs-1)).toBeNull();
 expect(claimWork(db,taker('c',2002),t0+10+retakeMs)).not.toBeNull();
});

test('a reservation that never reached the ledger is released',()=>{
 using db=ledger();addWork(db,work('b'));
 const conflicting=attemptTask(work('b'),1);
 // Another device already holds a dispatch with this ID, so queueing fails and the claim rolls back.
 db.run("INSERT INTO node_dispatch (id,node_pin,task,state) VALUES (?,?,?,'queued')",[conflicting.id,pin('z'),JSON.stringify(conflicting)]);
 expect(()=>claimWork(db,taker('c',2002))).toThrow();
 expect(workState(db)).toEqual({state:'open',attempts:0});
 expect(db.query('SELECT COUNT(*) AS n FROM work_attempt').get()).toEqual({n:0});
 // A reservation left by a stopped process is swept after a minute.
 db.run("UPDATE work SET state='assigned',attempts=1");
 db.run("INSERT INTO work_attempt (dispatch_id,work_key,round,node_pin,account_id,assigned_at) VALUES ('orphan',1,1,?,2002,0)",[pin('c')]);
 settleWork(db,120_000);
 expect(workState(db)).toEqual({state:'open',attempts:0});
});

import {graceLeases,saveCheckpoint,stepsComplete} from './open-queue';
import {taskFrame} from '../shared/step-packet';
const bigFile=(name:string)=>`diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1,400 @@\n-a\n`+Array.from({length:400},(_,i)=>`+${name} ${i} ${'x'.repeat(40)}`).join('\n')+'\n';
const stepped=(head:string)=>work(head,{source:bigFile('a.ts')+bigFile('b.ts')+bigFile('c.ts')});
const out=(n:number)=>JSON.stringify({verdict:'pass',findings:[`finding ${n}`],notes:`after ${n}`});

test('nodes without steps never get multi-step work; stepped nodes start at the first open step',()=>{
 using db=ledger();addWork(db,stepped('b'),0);
 expect(db.query('SELECT steps FROM work').get()).toEqual({steps:3});
 expect(claimWork(db,taker('c',2002),1)).toBeNull();
 const task=claimWork(db,taker('c',2002,{steps:true}),1)!;
 expect(taskFrame(task)).toMatchObject({step:0,total:3,label:'a.ts',resumed:0,done:[],remaining:['b.ts','c.ts']});
 expect(db.query('SELECT step,lease_until FROM work_attempt').get()).toEqual({step:0,lease_until:1+leaseMs});
});

test('checkpoints are saved in order, renew the lease, answer with the next frame and replay exactly',()=>{
 using db=ledger();addWork(db,stepped('b'),0);
 const task=claimWork(db,taker('c',2002,{steps:true}),1)!;
 // Not yet granted: a checkpoint for queued work is refused.
 expect(()=>saveCheckpoint(db,pin('c'),task.id,0,out(0),2)).toThrow('not running');
 nextDispatch(db,pin('c'),true);
 expect(()=>saveCheckpoint(db,pin('c'),task.id,1,out(1),2)).toThrow('out of order');
 expect(()=>saveCheckpoint(db,pin('c'),task.id,0,'not a step result',2)).toThrow('Invalid checkpoint');
 expect(()=>saveCheckpoint(db,pin('d'),task.id,0,out(0),2)).toThrow();
 const first=saveCheckpoint(db,pin('c'),task.id,0,out(0),1000);
 expect(first).toMatchObject({accepted:true,next:{step:1,label:'b.ts',resumed:0,done:[{step:0,label:'a.ts',verdict:'pass',findings:['finding 0']}],notes:'after 0'}});
 expect(db.query('SELECT step,lease_until FROM work_attempt').get()).toEqual({step:1,lease_until:1000+leaseMs});
 // A lost reply: the same checkpoint again gets the same answer; a different one conflicts.
 expect(saveCheckpoint(db,pin('c'),task.id,0,out(0),1001)).toEqual(first);
 expect(()=>saveCheckpoint(db,pin('c'),task.id,0,out(9),1001)).toThrow('Conflicting');
 saveCheckpoint(db,pin('c'),task.id,1,out(1),1002);
 expect(stepsComplete(db,task.id)).toBe(false);
 expect(saveCheckpoint(db,pin('c'),task.id,2,out(2),1003)).toEqual({accepted:true,next:null});
 expect(stepsComplete(db,task.id)).toBe(true);
 recordResult(db,pin('c'),{id:task.id,digest:task.digest,output:out(2)});settleWork(db,1004);
 expect(db.query('SELECT state,failures FROM work').get()).toEqual({state:'done',failures:0});
 expect(db.query('SELECT step,account_id,dispatch_id=? AS mine FROM work_step ORDER BY step').all(task.id)).toEqual([0,1,2].map(step=>({step,account_id:2002,mine:1})));
});

test('a lease missed after a checkpoint is a handoff; the next attempt resumes and the old one is told it was reclaimed',()=>{
 using db=ledger();addWork(db,stepped('b'),0);
 const t0=1_000_000;
 const a=claimWork(db,taker('c',2002,{steps:true}),t0)!;nextDispatch(db,pin('c'),true);
 saveCheckpoint(db,pin('c'),a.id,0,out(0),t0+10);
 settleWork(db,t0+10+leaseMs);
 expect(workState(db)).toEqual({state:'assigned',attempts:1});
 settleWork(db,t0+11+leaseMs);
 expect(db.query('SELECT state,failures FROM work').get()).toEqual({state:'open',failures:0});
 expect(saveCheckpoint(db,pin('c'),a.id,1,out(1),t0+12+leaseMs)).toEqual({accepted:false,reclaimed:true});
 const b=claimWork(db,taker('d',3003,{steps:true}),t0+13+leaseMs)!;
 expect(b.id).not.toBe(a.id);
 expect(taskFrame(b)).toMatchObject({step:1,resumed:1,others:1,done:[{step:0,findings:['finding 0']}],notes:'after 0'});
});

test('work whose last step was saved is done even if its attempt then fails',()=>{
 using db=ledger();addWork(db,stepped('b'),0);
 const a=claimWork(db,taker('c',2002,{steps:true}),1)!;nextDispatch(db,pin('c'),true);
 for(const s of [0,1,2])saveCheckpoint(db,pin('c'),a.id,s,out(s),2);
 recordFailure(db,pin('c'),a.id,a.digest,'exited');settleWork(db,3);
 expect(db.query('SELECT state FROM work').get()).toEqual({state:'done'});
});

test('a hub restart gives open attempts a fresh lease',()=>{
 using db=ledger();addWork(db,work('b'),0);
 claimWork(db,taker('c',2002),0);
 graceLeases(db,10*leaseMs);
 settleWork(db,10*leaseMs+leaseMs-1);
 expect(workState(db)).toEqual({state:'assigned',attempts:1});
});

test('a single review from a node without steps becomes the checkpoint of the only step',()=>{
 using db=ledger();addWork(db,work('b'));
 const task=claimWork(db,taker('c',2002))!;
 nextDispatch(db,pin('c'),true);recordResult(db,pin('c'),{id:task.id,digest:task.digest,output:review});settleWork(db,5);
 expect(db.query('SELECT step,account_id,result,done_at FROM work_step').all()).toEqual([{step:0,account_id:2002,result:review,done_at:5}]);
});
