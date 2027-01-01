import {expect,test} from 'bun:test';
import {Rdb} from './rdb';
import {store} from './store';
import {reportDigest,taskEntry} from './context';
import {loopLedger,loopWakes} from './loops';

// The lead's continuation of its loops (loops.ts, loopWakes; HUB.md, Experiment loops): a round whose task ended wakes the
// lead once with what to settle, never for a settled round, and a start tells what the hub missed, without repeating itself.

const repo='octo/lab',PIN='a'.repeat(40),by={token:'lead',scope:'lead'};
function setup(){
 const db=new Rdb(),s=store(db,()=>1000),l=loopLedger(s);
 let wakes=loopWakes(s);
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:PIN,role:'design',title:'t',state:'open',created_at:1,...o}).id as number;
 const attempt=(id:number)=>(db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
 // As the coordinator ends a task: its row, then its event in the same write (quiet: the row alone, an end the hub missed).
 const finish=(id:number,output:string|null,quiet=false)=>{
  const n=attempt(id);
  s.write(emit=>{
   db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
   db.update('task',{id},{state:'done',attempts:n,output});
   if(!quiet)emit('task.done',String(id),{attempt:n},true);
  });
  return {task:id,attempt:n,sha256:output===null?'':reportDigest(output)};
 };
 const end=(id:number,state:'abandoned'|'cancelled'|'superseded')=>{
  const n=attempt(id);
  s.write(emit=>{
   db.insert('attempt',{task:id,n,node:'p9',account:9,login:'zed',assigned_at:1,ended_at:2,outcome:state==='abandoned'?'failed':'cancelled'});
   db.update('task',{id},{state,attempts:n});
   emit(`task.${state}`,String(id),{},true);
  });
 };
 const reopen=(id:number)=>s.write(emit=>{db.update('task',{id},{state:'open'});emit('task.reopened',String(id),{},true)});
 const give=(id:number,...from:number[])=>db.update('task',{id},{context:JSON.stringify(from.map(f=>taskEntry(db,f)))});
 const told=()=>db.find<{seq:number,subject:string,public:number,data:string}>('event',{type:'loop.round_ended'},{order:'seq'}).map(e=>({...JSON.parse(e.data),seq:e.seq,public:e.public}));
 const reg=(a:Record<string,unknown>)=>l.register({key:'speed',repo,pin:PIN,why:'w',...a},by);
 const settle=(a:Record<string,unknown>)=>l.settle({key:'speed',reason:'because',...a},by);
 // The hub stopped and started again: the old watcher is gone, a new one sweeps.
 const restart=()=>{wakes.stop();wakes=loopWakes(s)};
 return {db,s,l,task,finish,end,reopen,give,told,reg,settle,restart,stop:()=>wakes.stop()};
}

test('a round whose task is done wakes the lead once, privately, with the loop, round, task and how to settle; settled, it is not told again',()=>{
 const w=setup();
 const h=w.task();
 w.reg({round:0,kind:'hypothesis',task:h,max_trials:2});
 expect(w.told()).toEqual([]);
 expect(w.l.pending()).toEqual([]);
 const hp=w.finish(h,'SECRET hypothesis');
 const [wake]=w.told();
 expect(wake).toMatchObject({key:'speed',round:0,kind:'hypothesis',task:h,task_state:'done',attempt:1,outcome:null,outcomes:['stated','rejected'],because:'ended',public:0});
 expect(wake.next).toContain(`loop_settle {key: "speed", round: 0, task: ${h}, outcome "stated"|"rejected", reason}`);
 expect(JSON.stringify(w.told())).not.toContain('SECRET');
 expect(w.l.pending()).toEqual([expect.objectContaining({key:'speed',round:0,task:h,told:wake.seq})]);
 // The same end heard again (a second event for it, a sweep): nothing more.
 w.s.write(emit=>emit('task.done',String(h),{attempt:1},true));
 w.restart();
 expect(w.told()).toHaveLength(1);
 // Settled: no longer pending, and nothing tells it again, a start neither.
 w.settle({round:0,task:h,outcome:'stated'});
 expect(w.l.pending()).toEqual([]);
 w.restart();
 w.s.write(emit=>emit('task.done',String(h),{attempt:1},true));
 expect(w.told()).toHaveLength(1);
 // The next round, opened by the lead (nothing is opened for it), wakes it when its task ends.
 const t=w.task();w.give(t,h);
 w.reg({round:1,kind:'trial',task:t,prior:hp});
 expect(w.db.count('task',{})).toBe(2);
 w.finish(t,'SECRET trial');
 expect(w.told().map(x=>[x.round,x.task])).toEqual([[0,h],[1,t]]);
 w.stop();
});

test('failed, cancelled, superseded and done without a report: the outcome it must settle as; other tasks wake nothing',()=>{
 const w=setup();
 const h=w.task();
 w.reg({round:0,kind:'hypothesis',task:h,max_trials:4});
 const hp=w.finish(h,'hypothesis');
 w.settle({round:0,task:h,outcome:'stated'});
 // A task of no loop ends: nothing.
 w.end(w.task(),'abandoned');
 expect(w.told()).toHaveLength(1);
 const rounds:[number,'abandoned'|'cancelled'|'superseded'|null,string][]=[[1,'abandoned','failed'],[2,'cancelled','cancelled'],[3,'superseded','cancelled'],[4,null,'report_missing']];
 for(const [round,state,outcome] of rounds){
  const t=w.task();w.give(t,h);
  w.reg({round,kind:'trial',task:t,prior:hp});
  if(state)w.end(t,state);else w.finish(t,null);
  expect(w.told().at(-1)).toMatchObject({round,task:t,task_state:state??'done',outcome,outcomes:[outcome]});
  expect(w.told().at(-1).next).toContain(`outcome "${outcome}"`);
  w.settle({round,task:t});
 }
 expect(w.told()).toHaveLength(5);
 expect(w.l.pending()).toEqual([]);
 w.stop();
});

test('an end the hub missed is told at the next start, once; a round registered after its task was done is told as it registers',()=>{
 const w=setup();
 const h=w.task();
 w.reg({round:0,kind:'hypothesis',task:h,max_trials:2});
 // Done with no event heard (the hub stopped between the end and its wake): pending, untold, until a start tells it.
 w.finish(h,'hypothesis',true);
 expect(w.told()).toEqual([]);
 expect(w.l.pending()).toEqual([expect.objectContaining({round:0,task:h,told:null})]);
 w.restart();
 expect(w.told()).toEqual([expect.objectContaining({round:0,task:h,because:'sweep'})]);
 w.restart();
 expect(w.told()).toHaveLength(1);
 const hp=w.settle({round:0,task:h,outcome:'stated'}).next!;
 // Registered after the fact, its task done already: no end will come, so the registration tells it, once.
 const t=w.task();w.give(t,h);
 w.finish(t,'trial done before it was registered');
 expect(w.told()).toHaveLength(1);
 const r=w.reg({round:1,kind:'trial',task:t,prior:(hp as {register:{prior:unknown}}).register.prior}) as {told?:number};
 const last=w.told().at(-1);
 expect(last).toMatchObject({round:1,task:t,because:'registered',outcome:null});
 expect(r.told).toBe(last.seq);
 w.restart();
 expect(w.told()).toHaveLength(2);
 w.stop();
});

test('a round\'s task that runs again and ends again unsettled is told again, for its new attempt',()=>{
 const w=setup();
 const h=w.task();
 w.reg({round:0,kind:'hypothesis',task:h,max_trials:2});
 w.end(h,'abandoned');
 expect(w.told().map(x=>[x.attempt,x.outcome])).toEqual([[1,'failed']]);
 w.reopen(h);
 expect(w.l.pending()).toEqual([]);
 w.finish(h,'hypothesis, second try');
 expect(w.told().map(x=>[x.attempt,x.task_state,x.outcome])).toEqual([[1,'abandoned','failed'],[2,'done',null]]);
 expect(w.l.pending()).toEqual([expect.objectContaining({attempt:2,told:w.told()[1].seq})]);
 w.stop();
});

test('ending an unrelated task opens no extra write even with a loop present',()=>{
 const w=setup();
 w.reg({round:0,kind:'hypothesis',task:w.task(),max_trials:1});
 let writes=0;
 const write=w.s.write;
 w.s.write=f=>{writes++;return write(f)};
 w.finish(w.task(),'ordinary');
 expect(writes).toBe(1);
 expect(w.told()).toEqual([]);
 w.stop();
});
