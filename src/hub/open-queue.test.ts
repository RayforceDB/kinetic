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

import {claimWork,settleWork,maxAttempts,silentMs} from './open-queue';
import {initDispatch,nextDispatch,recordFailure,recordRefusal,recordResult} from './node-dispatch';
import {recordPoll} from './panel-data';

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

test('failed and refused attempts reopen under a new round for someone else, up to a limit',()=>{
 using db=ledger();addWork(db,work('b'));
 const first=claimWork(db,taker('c',2002))!;
 nextDispatch(db,pin('c'),true);recordFailure(db,pin('c'),first.id,first.digest,'exited');settleWork(db);
 expect(workState(db)).toEqual({state:'open',attempts:1});
 // The same account does not get the item again.
 expect(claimWork(db,taker('e',2002))).toBeNull();
 const second=claimWork(db,taker('d',3003))!;
 expect(second.id).toBe(attemptTask(work('b'),2).id);
 nextDispatch(db,pin('d'),true);recordRefusal(db,pin('d'),second.id,second.digest,'declined');settleWork(db);
 const third=claimWork(db,taker('f',4004))!;
 nextDispatch(db,pin('f'),true);recordFailure(db,pin('f'),third.id,third.digest,'not-started');settleWork(db);
 expect(workState(db)).toEqual({state:'abandoned',attempts:maxAttempts});
 expect(claimWork(db,taker('g',5005))).toBeNull();
});

test('an attempt on a node silent for hours goes to someone else',()=>{
 using db=ledger();addWork(db,work('b'),0);
 const t0=1_000_000;
 claimWork(db,taker('c',2002),t0);nextDispatch(db,pin('c'),true);
 recordPoll(db,pin('c'),{held:1,limit:1,available:0},t0+1000);
 settleWork(db,t0+silentMs);
 expect(workState(db)).toEqual({state:'assigned',attempts:1});
 settleWork(db,t0+1000+silentMs+1);
 expect(workState(db)).toEqual({state:'open',attempts:1});
 expect(db.query('SELECT outcome FROM work_attempt').get()).toEqual({outcome:'expired'});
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
