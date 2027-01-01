import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {reportDigest} from './context';
import {loopLedger} from './loops';
import {store} from './store';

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
