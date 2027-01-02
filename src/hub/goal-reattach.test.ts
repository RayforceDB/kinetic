import {expect,test} from 'bun:test';
import {Rdb} from './rdb';
import {store} from './store';
import {reportDigest} from './context';
import {goalLedger} from './goals';

// Bare reattachments (goals.ts, #559): attaching the report a criterion already has again, without a verdict, keeps the
// verdict and finding it had, also where the evidence was carried to the criterion by its exact words; and a report ever
// rejected on a goal is no new progress when attached again unassessed, cleared between or not. Accepted or partial
// later still counts it once, and the fold of the history agrees with every answer.

const repo='octo/lab',by={token:'lead',scope:'lead'};
function world(){
 const db=new Rdb(),clock={t:1000},s=store(db,()=>clock.t),g=goalLedger(s);
 const task=()=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'design',title:'t',state:'open',created_at:1}).id as number;
 const finish=(id:number,output:string)=>{
  const n=(db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
  db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:n,output});
  return {attempt:n,sha256:reportDigest(output)};
 };
 const events=()=>db.find<{type:string,data:string}>('event',{},{order:'seq'}).filter(e=>e.type==='goal.updated').map(e=>JSON.parse(e.data));
 const update=(a:Record<string,unknown>)=>g.update({key:'speed',...a},by);
 g.create({key:'speed',repo,title:'Make the join fast',criteria:['p50 under 10ms','no result changes'],budget:3,next:'Measure the join'},by);
 // The history folded again from the start: it agrees with what the ledger answers.
 const refold=()=>expect(goalLedger(s).get('speed')).toEqual(g.get('speed'));
 return {db,s,g,clock,task,finish,events,update,refold};
}

test('a bare reattachment of the same report keeps its verdict and finding, also carried by exact words; a verdict given or another report replaces them',()=>{
 const w=world(),t=w.task(),u=w.task();
 w.update({revision:1,link:[t,u]});
 const p=w.finish(t,'report t'),q=w.finish(u,'report u');
 w.update({revision:2,evidence:[{criterion:0,task:t,reason:'read',...p,verdict:'accepted',finding:'p50 is 8ms'}]});
 // The same call bare, same reason: nothing to record, the revision stays.
 expect(w.update({revision:3,evidence:[{criterion:0,task:t,reason:'read'}]})).toMatchObject({unchanged:true,goal:{revision:3}});
 // Bare with a new reason, unpinned or pinned: the reason is recorded, the verdict and finding kept, in the event too.
 w.clock.t=2000;
 expect(w.update({revision:3,evidence:[{criterion:0,task:t,reason:'read again'}]})).toMatchObject({progress:false,goal:{revision:4,criteria_met:1,progress_at:1000,
  evidence:[{reason:'read again',verdict:'accepted',finding:'p50 is 8ms',stale:null},null]}});
 expect(w.update({revision:4,evidence:[{criterion:0,task:t,reason:'pinned',...p}]}).goal.evidence[0]).toMatchObject({verdict:'accepted',finding:'p50 is 8ms'});
 expect(w.events()[2].evidence).toEqual([{criterion:0,text:'p50 under 10ms',task:t,attempt:1,sha256:p.sha256,reason:'read again',verdict:'accepted',finding:'p50 is 8ms'}]);
 // A retry of the bare call is a replay, answered by the change it made.
 expect(w.update({revision:4,evidence:[{criterion:0,task:t,reason:'pinned',...p}]})).toMatchObject({replayed:true,goal:{revision:5}});

 // Carried by exact words: criterion 0 moves to index 1 and its evidence with it; bare at the new index keeps it,
 // in a later change and in the same change as the reorder.
 w.update({revision:5,criteria:['no result changes','p50 under 10ms']});
 expect(w.update({revision:6,evidence:[{criterion:1,task:t,reason:'after the reorder'}]}).goal).toMatchObject({criteria_revision:6,
  evidence:[null,{criterion:'p50 under 10ms',reason:'after the reorder',verdict:'accepted',finding:'p50 is 8ms'}]});
 expect(w.update({revision:7,criteria:['p50 under 10ms','no result changes','a third'],evidence:[{criterion:0,task:t,reason:'in the same change'}]}).goal.evidence)
  .toMatchObject([{reason:'in the same change',verdict:'accepted',finding:'p50 is 8ms'},null,null]);
 // A partial verdict with no finding is kept as it is: no finding appears.
 w.update({revision:8,evidence:[{criterion:1,task:u,reason:'some',...q,verdict:'partial'}]});
 expect(w.update({revision:9,evidence:[{criterion:1,task:u,reason:'some, again'}]}).goal.evidence[1]).toMatchObject({verdict:'partial',finding:null});
 expect(w.events().at(-1).evidence[0]).not.toHaveProperty('finding');

 // Not kept: a verdict given replaces both (no finding given, none stays); another report on the criterion is unassessed;
 // a reworded criterion has no evidence to keep; the same report on another criterion does not take its verdict.
 expect(w.update({revision:10,evidence:[{criterion:0,task:t,reason:'downgraded',...p,verdict:'partial'}]}).goal.evidence[0]).toMatchObject({verdict:'partial',finding:null});
 expect(w.update({revision:11,evidence:[{criterion:2,task:t,reason:'elsewhere'}]}).goal.evidence[2]).toMatchObject({task:t,verdict:null,finding:null});
 expect(w.update({revision:12,evidence:[{criterion:1,task:t,reason:'another report'}]}).goal.evidence[1]).toMatchObject({task:t,verdict:null});
 w.update({revision:13,criteria:['p50 under 9ms','no result changes','a third']});
 expect(w.update({revision:14,evidence:[{criterion:0,task:t,reason:'reworded'}]}).goal.evidence[0]).toMatchObject({criterion:'p50 under 9ms',verdict:null});

 // A redo of identical bytes is another report: bare on it is unassessed, whatever the old attempt's verdict was.
 w.update({revision:15,evidence:[{criterion:2,task:t,reason:'yes',...p,verdict:'accepted',finding:'ok'}]});
 w.db.update('task',{id:t},{state:'open'});
 const p2=w.finish(t,'report t');
 expect(p2.sha256).toBe(p.sha256);
 expect(w.update({revision:16,evidence:[{criterion:2,task:t,reason:'redone'}]}).goal.evidence[2]).toMatchObject({attempt:2,verdict:null,finding:null});
 w.refold();
});

test('a rejected report is no new progress when attached again bare, directly or after it was cleared; accepted or partial later counts it once',()=>{
 const w=world(),t=w.task(),u=w.task();
 w.update({revision:1,link:[t,u]});
 const p=w.finish(t,'report t'),q=w.finish(u,'report u');
 w.clock.t=2000;
 expect(w.update({revision:2,evidence:[{criterion:0,task:t,reason:'no',...p,verdict:'rejected',finding:'p50 is 14ms'}]})).toMatchObject({progress:false,goal:{progress_at:1000}});
 // Bare on it: the rejection is kept (above), and it is no progress.
 w.clock.t=3000;
 expect(w.update({revision:3,evidence:[{criterion:0,task:t,reason:'bare'}]})).toMatchObject({progress:false,goal:{progress_at:1000,
  evidence:[{verdict:'rejected',finding:'p50 is 14ms'},null]}});
 // Cleared, then attached bare again: unassessed (nothing to keep), and still no progress; nor on another criterion.
 w.update({revision:4,clear_evidence:[0]});
 w.clock.t=4000;
 expect(w.update({revision:5,evidence:[{criterion:0,task:t,reason:'bare after clear'}]})).toMatchObject({progress:false,goal:{progress_at:1000,evidence:[{verdict:null},null]}});
 expect(w.update({revision:6,evidence:[{criterion:1,task:t,reason:'bare elsewhere'}]})).toMatchObject({progress:false,goal:{progress_at:1000}});
 // Cleared both and attached bare again: still none, however often.
 w.update({revision:7,clear_evidence:[0,1]});
 expect(w.update({revision:8,evidence:[{criterion:0,task:t,reason:'once more'}]})).toMatchObject({progress:false,goal:{progress_at:1000}});
 // Accepted: progress, once. Then rejected, cleared and attached bare or partial again: nothing new.
 w.clock.t=5000;
 expect(w.update({revision:9,evidence:[{criterion:0,task:t,reason:'yes',...p,verdict:'accepted'}]})).toMatchObject({progress:true,goal:{progress_at:5000}});
 w.clock.t=6000;
 w.update({revision:10,evidence:[{criterion:0,task:t,reason:'no again',...p,verdict:'rejected'}]});
 w.update({revision:11,clear_evidence:[0]});
 expect(w.update({revision:12,evidence:[{criterion:0,task:t,reason:'bare'}]})).toMatchObject({progress:false,goal:{progress_at:5000}});
 expect(w.update({revision:13,evidence:[{criterion:0,task:t,reason:'partly',...p,verdict:'partial'}]})).toMatchObject({progress:false,goal:{progress_at:5000}});

 // Partial after a rejection counts, once; and a report never rejected still counts bare, once, as before.
 w.clock.t=7000;
 w.update({revision:14,evidence:[{criterion:1,task:u,reason:'no',...q,verdict:'rejected'}]});
 w.update({revision:15,clear_evidence:[1]});
 expect(w.update({revision:16,evidence:[{criterion:1,task:u,reason:'bare'}]})).toMatchObject({progress:false,goal:{progress_at:5000}});
 expect(w.update({revision:17,evidence:[{criterion:1,task:u,reason:'part',...q,verdict:'partial'}]})).toMatchObject({progress:true,goal:{progress_at:7000}});
 w.db.update('task',{id:u},{state:'open'});
 w.finish(u,'report u, redone');
 w.clock.t=8000;
 expect(w.update({revision:18,evidence:[{criterion:1,task:u,reason:'new attempt, bare'}]})).toMatchObject({progress:true,goal:{progress_at:8000}});
 expect(w.update({revision:19,clear_evidence:[1]})).toMatchObject({progress:false});
 expect(w.update({revision:20,evidence:[{criterion:1,task:u,reason:'again'}]})).toMatchObject({progress:false,goal:{progress_at:8000}});

 // As recorded, and as the fold of the history takes it.
 expect(w.events().map(e=>e.progress)).toEqual([false,false,false,false,false,false,false,false,true,false,false,false,false,false,false,false,true,true,false,false]);
 w.refold();
});

test('replays: a history from before verdicts folds as it did, and one written with a rejected then bare report folds by the rule now',()=>{
 const w=world(),t=w.task(),p=w.finish(t,'old');
 const at=(ts:number,f:()=>void)=>{w.clock.t=ts;f()};
 w.s.write(emit=>{
  emit('goal.created','goal:old',{key:'old',repo,title:'Old',criteria:['a'],priority:0,budget:2,next:'go',status:'active',blocker:'',revision:1,by},false);
 });
 // Before verdicts: bare, cleared, bare again; the first counts and nothing after.
 at(2000,()=>w.s.write(emit=>emit('goal.updated','goal:old',{key:'old',base:1,revision:2,link:[t],evidence:[{criterion:0,text:'a',task:t,attempt:1,sha256:p.sha256,reason:'old'}],progress:true,asked:{},by},false)));
 at(3000,()=>w.s.write(emit=>emit('goal.updated','goal:old',{key:'old',base:2,revision:3,clear:[0],progress:false,asked:{},by},false)));
 at(4000,()=>w.s.write(emit=>emit('goal.updated','goal:old',{key:'old',base:3,revision:4,evidence:[{criterion:0,text:'a',task:t,attempt:1,sha256:p.sha256,reason:'old'}],progress:false,asked:{},by},false)));
 expect(goalLedger(w.s).told('old')).toMatchObject({revision:4,progress_at:2000,evidence:[{verdict:null,finding:null,stale:null}]});
 // Written by a hub that counted a rejected report attached bare again: the fold works progress out anew, and does not.
 w.s.write(emit=>emit('goal.created','goal:rej',{key:'rej',repo,title:'Rej',criteria:['a'],priority:0,budget:2,next:'go',status:'active',blocker:'',revision:1,by},false));
 at(5000,()=>w.s.write(emit=>emit('goal.updated','goal:rej',{key:'rej',base:1,revision:2,link:[t],evidence:[{criterion:0,text:'a',task:t,attempt:1,sha256:p.sha256,reason:'no',verdict:'rejected'}],progress:false,asked:{},by},false)));
 at(6000,()=>w.s.write(emit=>emit('goal.updated','goal:rej',{key:'rej',base:2,revision:3,evidence:[{criterion:0,text:'a',task:t,attempt:1,sha256:p.sha256,reason:'bare'}],progress:true,asked:{},by},false)));
 const g=goalLedger(w.s);
 expect(g.told('rej')).toMatchObject({revision:3,progress_at:4000,evidence:[{verdict:null}]});
 // Accepting it now is its first count.
 w.clock.t=7000;
 expect(g.update({key:'rej',revision:3,evidence:[{criterion:0,task:t,reason:'yes',...p,verdict:'accepted'}]},by)).toMatchObject({progress:true,goal:{progress_at:7000}});
});
