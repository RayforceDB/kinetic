import {expect,test} from 'bun:test';
import {Rdb} from './rdb';
import {store} from './store';
import {reportDigest,taskEntry} from './context';
import {carriesReport,independence,loopLedger,LoopError,statusOf} from './loops';

// The experiment ledger (loops.ts; HUB.md, Experiment loops): rounds of internal tasks, settled on the task's actual
// state and its report's digest, as private events; replay writes nothing, and nothing goes past a stop or the budget.

const repo='octo/lab',PIN='a'.repeat(40),OTHER='b'.repeat(40),by={token:'lead',scope:'lead'};
function setup(){
 const db=new Rdb(),s=store(db,()=>1000),l=loopLedger(s);
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:PIN,role:'design',title:'t',state:'open',created_at:1,...o}).id as number;
 // Its agent's attempt, done with this report, on this account.
 const finish=(id:number,output:string,account=1,login='ann')=>{
  const n=(db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
  db.insert('attempt',{task:id,n,node:'p'+account,account,login,assigned_at:1,ended_at:2,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:n,output});
  return {task:id,attempt:n,sha256:reportDigest(output)};
 };
 const end=(id:number,state:'abandoned'|'cancelled'|'superseded')=>{
  const n=(db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
  db.insert('attempt',{task:id,n,node:'p9',account:9,login:'zed',assigned_at:1,ended_at:2,outcome:state==='abandoned'?'failed':'cancelled'});
  db.update('task',{id},{state,attempts:n});
 };
 // What task_instruct context [{task: from}] stores on the task: the hub's own excerpt of that report.
 const give=(id:number,...from:number[])=>db.update('task',{id},{context:JSON.stringify(from.map(f=>taskEntry(db,f)))});
 const events=()=>db.find<{type:string,subject:string,public:number,data:string}>('event',{},{order:'seq'}).filter(e=>e.type.startsWith('loop.'));
 const reg=(a:Record<string,unknown>)=>l.register({key:'speed',repo,pin:PIN,why:'w',...a},by);
 const settle=(a:Record<string,unknown>)=>l.settle({key:'speed',reason:'because',...a},by);
 // A hypothesis, stated: a loop open for trials, and the pointer the first trial rests on.
 const hypothesis=(max=3)=>{const h=task();reg({round:0,kind:'hypothesis',task:h,max_trials:max});const p=finish(h,'Hypothesis: the join is slow.');settle({round:0,task:h,outcome:'stated'});return p};
 // The next trial, given the prior report as context, registered.
 const trial=(round:number,prior:{task:number,attempt:number,sha256:string},o:Record<string,unknown>={})=>{const t=task(o);give(t,prior.task);reg({round,kind:'trial',task:t,prior});return t};
 return {db,s,l,task,finish,end,give,events,reg,settle,hypothesis,trial};
}
const refuses=(f:()=>unknown,text:string|RegExp)=>expect(f).toThrow(text);

test('a whole loop: hypothesis, a rejected trial, a candidate, a confirmed validation; pointers and states, never a report',()=>{
 const w=setup();
 const h=w.task();
 const first=w.reg({round:0,kind:'hypothesis',task:h,max_trials:3});
 expect(first).toMatchObject({replayed:false,status:'hypothesis_pending',next:{settle:{round:0,task:h}},adopted:false});
 const hp=w.finish(h,'SECRET hypothesis text');
 expect(w.settle({round:0,task:h,outcome:'stated'})).toMatchObject({status:'open',next:{register:{round:1,kind:'trial',prior:hp}}});
 const t1=w.trial(1,hp);
 const p1=w.finish(t1,'SECRET trial one: slower');
 expect(w.settle({round:1,task:t1,outcome:'rejected',reason:'slower by 4%'})).toMatchObject({status:'open',next:{register:{round:2,prior:p1}}});
 const t2=w.trial(2,p1);
 const p2=w.finish(t2,'SECRET trial two: faster',2,'bob');
 expect(w.settle({round:2,task:t2,outcome:'candidate'})).toMatchObject({status:'pending_validation',next:{register:{kind:'validation',prior:p2}}});
 const v=w.task();w.give(v,t2);
 w.reg({round:3,kind:'validation',task:v,prior:p2});
 w.finish(v,'SECRET validation: holds',3,'cyd');
 const done=w.settle({round:3,task:v,outcome:'confirmed'}) as any;
 expect(done).toMatchObject({status:'validated',terminal:true,adopted:false,next:null});
 expect(done.rounds[3].settled).toMatchObject({outcome:'confirmed',independent:true,task_state:'done',attempt:1,attempt_outcome:'done'});
 expect(done.rounds[1].settled).toMatchObject({outcome:'rejected',reason:'slower by 4%',sha256:p1.sha256,attempt:1});
 expect(done.totals).toMatchObject({rounds:4,reconciled:true,trials:{max:3,registered:2,settled:2,pending:0,left:1,rejected:1,candidate:1,reconciled:true},validations:{registered:1,confirmed:1}});
 // Private, under the loop's subject, and without a word of any report.
 const ev=w.events();
 expect(ev.map(e=>e.type)).toEqual(['loop.registered','loop.settled','loop.registered','loop.settled','loop.registered','loop.settled','loop.registered','loop.settled']);
 expect(ev.every(e=>e.public===0&&e.subject==='loop:speed')).toBe(true);
 expect(JSON.stringify(ev)+JSON.stringify(done)+JSON.stringify(w.l.list())).not.toContain('SECRET');
 expect(JSON.parse(ev[2]!.data).prior).toEqual({round:0,...hp});
 expect(w.l.list()).toEqual([{key:'speed',repo,pin:PIN,status:'validated',terminal:true,rounds:4,trials:{used:2,max:3},reconciled:true}]);
 // Terminal: nothing more.
 const more=w.task();w.give(more,v);
 refuses(()=>w.reg({round:4,kind:'trial',task:more,prior:p2}),'validated: it takes no more rounds');
});

test('replay writes nothing; another task, kind or prior for a round that stands is refused',()=>{
 const w=setup();
 const h=w.task();
 w.reg({round:0,kind:'hypothesis',task:h,max_trials:2});
 expect(w.reg({round:0,kind:'hypothesis',task:h,max_trials:2})).toMatchObject({replayed:true});
 expect(w.events()).toHaveLength(1);
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task(),max_trials:2}),'registered already, as the hypothesis of task');
 const hp=w.finish(h,'hyp');
 w.settle({round:0,task:h,outcome:'stated'});
 expect(w.settle({round:0,task:h,outcome:'stated'})).toMatchObject({replayed:true});
 expect(w.reg({round:0,kind:"hypothesis",task:h,max_trials:2})).toMatchObject({replayed:true,feedback:{latest:{round:0,outcome:"stated"}},next:{register:{round:1,prior:hp}}});
 refuses(()=>w.settle({round:0,task:h,outcome:'rejected'}),'settled already (stated');
 refuses(()=>w.settle({round:0,task:h,outcome:'stated',reason:'other words'}),'settled already');
 const t=w.trial(1,hp);
 expect(w.reg({round:1,kind:'trial',task:t,prior:hp})).toMatchObject({replayed:true});
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:{...hp,attempt:2}}),'registered already');
 expect(w.events()).toHaveLength(3);
 // A task is one round of one loop: not again here, nor in another loop.
 w.finish(t,'trial');w.settle({round:1,task:t,outcome:'inconclusive'});
 refuses(()=>w.reg({round:2,kind:'trial',task:t,prior:{task:t,attempt:1,sha256:reportDigest('trial')}}),'a task is one round of one loop');
 refuses(()=>w.l.register({key:'other',round:0,kind:'hypothesis',task:h,repo,pin:PIN,max_trials:1,why:'w'},by),'round 0 of loop speed already');
 expect(w.events()).toHaveLength(4);
});

test('repo, pin, internal task, key and fields: refused, and nothing written',()=>{
 const w=setup();
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task(),max_trials:2,key:'Bad Key'}),'key is');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task()}),'max_trials is required');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task(),max_trials:11}),'at most 10');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task(),max_trials:0}),'max_trials is a whole number from 1');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task(),max_trials:2,pin:'main'}),'pin is the full 40-digit commit');
 refuses(()=>w.reg({round:1,kind:'hypothesis',task:w.task(),max_trials:2}),'The hypothesis is round 0');
 refuses(()=>w.reg({round:0,kind:'trial',task:w.task()}),'No loop speed');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task({ref:OTHER}),max_trials:2}),'not the pin');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task({repo:'octo/else'}),max_trials:2}),'is on octo/else');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task({number:7}),max_trials:2}),'not an internal task');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task({parent:1}),max_trials:2}),'not an internal task');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task({state:'cancelled'}),max_trials:2}),'is cancelled');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:999,max_trials:2}),'No task 999');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:w.task(),max_trials:2,why:' '}),'why is');
 refuses(()=>w.reg({round:0,kind:'nonsense',task:w.task()}),'kind is');
 expect(w.events()).toHaveLength(0);
 const hp=w.hypothesis(2);
 const t=w.task();w.give(t,hp.task);
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:hp,pin:OTHER}),`on ${repo} at ${PIN}`);
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:hp,repo:'octo/else'}),`on ${repo} at ${PIN}`);
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:hp,max_trials:5}),'max_trials does not change');
 refuses(()=>w.reg({round:2,kind:'trial',task:t,prior:hp}),'next round of loop speed is 1, not 2');
 refuses(()=>w.reg({round:1,kind:'validation',task:t,prior:hp}),'no candidate to validate');
 refuses(()=>w.reg({round:1,kind:'hypothesis',task:t,prior:hp}),'has its hypothesis');
 expect(w.reg({round:1,kind:'trial',task:t,prior:hp,repo:'OCTO/Lab',max_trials:2})).toMatchObject({replayed:false});
});

test('prior: required, exactly what the ledger settled, not stale, and in the task\'s stored context',()=>{
 const w=setup();
 const hp=w.hypothesis(3);
 const t=w.task();
 refuses(()=>w.reg({round:1,kind:'trial',task:t}),'prior is required: the report of round 0');
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:{...hp,sha256:'c'.repeat(64)}}),'prior must be the report of round 0');
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:{...hp,extra:1}}),'only task, attempt and sha256');
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:{...hp,sha256:'short'}}),'64 hex digits');
 // No context, or context of another task: the trial would not read what came before.
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:hp}),'stored context does not carry the report of task');
 const elsewhere=w.task();w.finish(elsewhere,'unrelated');w.give(t,elsewhere);
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:hp}),'stored context does not carry');
 // Context taken while the hypothesis still ran names no report: not the one the ledger settled.
 w.db.update('task',{id:hp.task},{state:'open'});w.give(t,hp.task);w.db.update('task',{id:hp.task},{state:'done'});
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:hp}),'stored context does not carry');
 // The hypothesis ran again since it settled: its report is not the one the loop rests on any more.
 w.give(t,hp.task);
 w.finish(hp.task,'Hypothesis, rewritten');
 refuses(()=>w.reg({round:1,kind:'trial',task:t,prior:hp}),'is evidence_stale (round 0: task');
 expect((w.l.get('speed') as any).rounds[0].evidence_stale).toContain('attempt 2 now');
 expect(w.events().filter(e=>e.type==='loop.registered')).toHaveLength(1);
});

test('budget: failures and cancellations count; no trial past max_trials; totals reconcile',()=>{
 const w=setup();
 const hp=w.hypothesis(3);
 const t1=w.trial(1,hp);
 refuses(()=>w.settle({round:1,task:t1,outcome:'rejected'}),'is open: a round settles once its task is done or ended');
 w.db.update('task',{id:t1},{state:'assigned'});
 refuses(()=>w.settle({round:1,task:t1,outcome:'rejected'}),'is assigned');
 // A second trial while one is unsettled.
 const x=w.task();w.give(x,hp.task);
 refuses(()=>w.reg({round:2,kind:'trial',task:x,prior:hp}),'Round 1 (task');
 w.end(t1,'abandoned');
 expect((w.l.get('speed') as any).rounds[1]).toMatchObject({task_state:'abandoned',ended_unsettled:true});
 refuses(()=>w.settle({round:1,task:t1,outcome:'candidate'}),'its round\'s outcome is failed, not candidate');
 refuses(()=>w.settle({round:1,task:x}),`Round 1 of loop speed is task ${t1}, not ${x}`);
 expect(w.settle({round:1,task:t1,reason:'the agent failed three times'})).toMatchObject({status:'open',rounds:[{},{settled:{outcome:'failed',task_state:'abandoned',attempt_outcome:'failed',sha256:null}}]});
 // A failed trial has no report: the next still rests on the hypothesis.
 w.reg({round:2,kind:'trial',task:x,prior:hp});
 w.end(x,'cancelled');
 w.settle({round:2,task:x,outcome:'cancelled'});
 const t3=w.trial(3,hp);
 w.finish(t3,'inconclusive numbers');
 const last=w.settle({round:3,task:t3,outcome:'inconclusive'}) as any;
 expect(last).toMatchObject({status:'exhausted',terminal:true,next:null});
 expect(last.totals).toMatchObject({reconciled:true,trials:{max:3,registered:3,settled:3,pending:0,left:0,failed:1,cancelled:1,inconclusive:1,rejected:0,candidate:0}});
 const y=w.task();w.give(y,t3);
 refuses(()=>w.reg({round:4,kind:'trial',task:y,prior:{task:t3,attempt:1,sha256:reportDigest('inconclusive numbers')}}),'exhausted: it takes no more rounds (all 3 trials were used)');
 expect(statusOf([])).toBe('hypothesis_pending');
});

test('a correctness stop ends the loop; a candidate takes only a validation, and the same account cannot confirm it',()=>{
 const w=setup();
 let hp=w.hypothesis(5);
 const t1=w.trial(1,hp);w.finish(t1,'wrong results on NULLs');
 expect(w.settle({round:1,task:t1,outcome:'correctness_stop',reason:'wrong answers'})).toMatchObject({status:'stopped',terminal:true});
 const y=w.task();w.give(y,t1);
 refuses(()=>w.reg({round:2,kind:'trial',task:y,prior:{task:t1,attempt:1,sha256:reportDigest('wrong results on NULLs')}}),'stopped: it takes no more rounds (a trial stopped it for correctness)');

 const v=setup();
 hp=v.hypothesis(5);
 const t=v.trial(1,hp);const cp=v.finish(t,'faster',1,'ann');
 refuses(()=>v.settle({round:1,task:t,outcome:'confirmed'}),'outcome of a trial is rejected, inconclusive, correctness_stop, candidate');
 v.settle({round:1,task:t,outcome:'candidate'});
 const more=v.task();v.give(more,t);
 refuses(()=>v.reg({round:2,kind:'trial',task:more,prior:cp}),'register a validation, not another trial');
 // The validation rests on the candidate's report, and must carry it.
 const val=v.task();v.give(val,hp.task);
 refuses(()=>v.reg({round:2,kind:'validation',task:val,prior:hp}),'prior must be the report of round 1');
 refuses(()=>v.reg({round:2,kind:'validation',task:val,prior:cp}),'stored context does not carry');
 v.give(val,t);
 v.reg({round:2,kind:'validation',task:val,prior:cp});
 v.finish(val,'holds',1,'ann');
 refuses(()=>v.settle({round:2,task:val,outcome:'confirmed'}),'not an independent validation');
 expect(v.settle({round:2,task:val,outcome:'inconclusive',reason:'same account'})).toMatchObject({status:'pending_validation',rounds:[{},{},{settled:{independent:false}}]});
 // Two more validations at most; a refuted one ends it.
 const v2=v.task();v.give(v2,t);v.reg({round:3,kind:'validation',task:v2,prior:cp});v.end(v2,'abandoned');v.settle({round:3,task:v2});
 expect(v.l.get('speed')).toMatchObject({feedback:{latest:{round:3,outcome:'failed'},evidence:{round:1,outcome:'candidate'},passed_over:{inconclusive:1,failed:1}}});
 const v3=v.task();v.give(v3,t);v.reg({round:4,kind:'validation',task:v3,prior:cp});v.finish(v3,'slower here',4,'dee');
 const end=v.settle({round:4,task:v3,outcome:'refuted'}) as any;
 expect(end).toMatchObject({status:'refuted',terminal:true,adopted:false,totals:{reconciled:true,validations:{max:3,registered:3,inconclusive:1,failed:1,refuted:1,confirmed:0}}});
});

test('evidence that changed under a running round settles only as inconclusive, and says so',()=>{
 const w=setup();
 const hp=w.hypothesis(3);
 const t=w.trial(1,hp);
 w.finish(t,'faster');
 // Its context was replaced after it registered.
 w.db.update('task',{id:t},{context:'[]'});
 refuses(()=>w.settle({round:1,task:t,outcome:'candidate'}),'stale (task');
 const r=w.settle({round:1,task:t,outcome:'inconclusive'}) as any;
 expect(r.rounds[1].settled).toMatchObject({outcome:'inconclusive',stale_prior:true});
 // A settled round whose task runs again: replay is refused, and the ledger shows the report it settled on is gone.
 w.db.update('task',{id:t},{state:'open'});
 refuses(()=>w.settle({round:1,task:t,outcome:'inconclusive'}),'its task is open again');
 expect((w.l.get('speed') as any).rounds[1].evidence_stale).toContain('is open, not done');
});

test('a retired report settles its round as report_missing, never as evidence; a hypothesis may rest on earlier evidence, checked',()=>{
 const w=setup();
 const before=w.task();const bp=w.finish(before,'earlier measurement');
 const h=w.task();
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:h,max_trials:1,prior:{...bp,attempt:2}}),'prior is stale');
 refuses(()=>w.reg({round:0,kind:'hypothesis',task:h,max_trials:1,prior:{...bp,task:h}}),'does not rest on its own report');
 w.reg({round:0,kind:'hypothesis',task:h,max_trials:1,prior:bp});
 w.finish(h,'hyp');
 w.db.insert('event',{ts:1,type:'task.opened',subject:String(h),data:JSON.stringify({content_retired:true}),public:1});
 expect(()=>w.settle({round:0,task:h,outcome:'stated'})).toThrow(LoopError);
 refuses(()=>w.settle({round:0,task:h,outcome:'stated'}),'its round\'s outcome is report_missing, not stated');
 expect(w.settle({round:0,task:h})).toMatchObject({status:'failed',terminal:true,next:null,rounds:[{settled:{outcome:'report_missing',sha256:null,task_state:'done'}}]});
});

test('carriesReport: the hub\'s excerpt of that task, done, at that attempt and digest',()=>{
 const w=setup();
 const id=w.task();const p=w.finish(id,'x'.repeat(5000));
 const e=taskEntry(w.db,id);
 expect(e.text).toContain('Cut to fit');
 expect(carriesReport(e,p)).toBe(true);
 expect(carriesReport(e,{...p,sha256:'0'.repeat(64)})).toBe(false);
 expect(carriesReport(e,{...p,attempt:2})).toBe(false);
 expect(carriesReport({...e,ref:'task 999'},p)).toBe(false);
 expect(carriesReport({...e,kind:'message'},p)).toBe(false);
});

test('seat: the loop is asked inside the write that opens the task; a refusal before or after opening leaves no task',()=>{
 const w=setup();
 const opened=()=>w.db.count('task',{});
 // Round 0 opened and recorded in one write.
 const made=w.s.write(()=>{
  const seat=w.l.seat({key:'open',kind:'hypothesis',round:0,repo,pin:PIN,max_trials:1,why:'w'});
  if(seat.replay)throw Error('not a replay');
  const id=w.task();
  return {id,loop:seat.record(id,by)};
 });
 expect(made.loop).toMatchObject({key:'open',round:0,replayed:false,status:'hypothesis_pending'});
 const n=opened();
 // The same round again: its task, and nothing to open.
 expect(w.l.precheck({key:'open',kind:'hypothesis',round:0,repo,pin:PIN,max_trials:1,why:'w'})).toMatchObject({task:made.id,loop:{replayed:true}});
 expect(w.s.write(()=>w.l.seat({key:'open',kind:'hypothesis',round:0,repo,pin:PIN,max_trials:1,why:'w'}).replay)).toMatchObject({task:made.id});
 // A round the loop does not take is refused before anything is opened.
 refuses(()=>w.l.precheck({key:'open',kind:'trial',round:1,repo,pin:PIN,why:'w'}),'Round 0 (task');
 refuses(()=>w.s.write(()=>{w.l.seat({key:'open',kind:'trial',round:1,repo,pin:PIN,why:'w'});w.task()}),'Round 0 (task');
 expect(opened()).toBe(n);
 // Settled, one trial allowed: a trial opened without the prior in its context is refused after opening, and the write,
 // the task with it, is undone.
 const hp=w.finish(made.id,'hyp');
 w.l.settle({key:'open',round:0,task:made.id,outcome:'stated',reason:'r'},by);
 const trial={key:'open',kind:'trial',round:1,repo,pin:PIN,prior:hp,why:'w'};
 expect(w.l.precheck(trial)).toBeNull();
 refuses(()=>w.s.write(()=>{const s=w.l.seat(trial);if(s.replay)throw Error('x');s.record(w.task(),by)}),'stored context does not carry');
 expect(opened()).toBe(n);
 expect(w.events().filter(e=>e.type==='loop.registered')).toHaveLength(1);
 // Given it, it opens; the budget is then spent, and the next is refused before any task.
 const t=w.s.write(()=>{const s=w.l.seat(trial);if(s.replay)throw Error('x');const id=w.task({context:JSON.stringify([taskEntry(w.db,made.id)])});s.record(id,by);return id});
 w.finish(t,'no better');w.l.settle({key:'open',round:1,task:t,outcome:'rejected',reason:'r'},by);
 refuses(()=>w.l.precheck({...trial,round:2,prior:{task:t,attempt:1,sha256:reportDigest('no better')}}),'exhausted');
 refuses(()=>w.s.write(()=>{w.l.seat({...trial,round:2,prior:{task:t,attempt:1,sha256:reportDigest('no better')}});w.task()}),'exhausted');
 expect(opened()).toBe(n+1);
});

// A candidate in loop speed (its report by the given attempts), and a registered validation of it: what a settle of the
// validation is then asked to judge.
type Who={account:number|null,login:string|null};
function toValidate(cand:Who[],val:Who[]){
 const w=setup();
 const hp=w.hypothesis(2);
 const t=w.trial(1,hp);
 // Earlier attempts that did not finish (lost, handed on): their work goes on in the next one.
 const ran=(id:number,who:Who[])=>{
  for(const x of who.slice(0,-1)){
   const n=(w.db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
   w.db.insert('attempt',{task:id,n,node:'n'+n,account:x.account,login:x.login,assigned_at:1,ended_at:2,outcome:'lost'});
   w.db.update('task',{id},{attempts:n});
  }
  const last=who.at(-1)!;
  return w.finish(id,`report of ${id}`,last.account as number,last.login as string);
 };
 const cp=ran(t,cand);
 w.settle({round:1,task:t,outcome:'candidate'});
 const v=w.task();w.give(v,t);
 w.reg({round:2,kind:'validation',task:v,prior:cp});
 ran(v,val);
 return {w,v,judge:(outcome:string)=>w.settle({round:2,task:v,outcome})};
}
const ann={account:1,login:'ann'},bob={account:2,login:'bob'};

test('independence compares accounts: account-only against login-only, or any unknown, proves nothing',()=>{
 for(const [cand,val] of [
  [[{account:null,login:'ann'}],[{account:2,login:null}]],   // incomparable: one has only a login, the other only an account
  [[{account:1,login:null}],[{account:null,login:'bob'}]],
  [[{account:null,login:'ann'}],[{account:null,login:'bob'}]], // logins alone: renamed and reused, no identity
  [[{account:null,login:null}],[bob]],                          // a node paired without GitHub
  [[ann],[{account:null,login:null}]],
 ] as Who[][][]){
  for(const outcome of ['confirmed','refuted']){
   const {judge}=toValidate(cand,val);
   refuses(()=>judge(outcome),'not an independent validation');
  }
  const {judge}=toValidate(cand,val);
  expect((judge('inconclusive') as any).rounds[2].settled).toMatchObject({outcome:'inconclusive',independent:false});
 }
});

test('the same account neither confirms nor refutes, renamed or not; a different account with the same login neither',()=>{
 for(const val of [ann,{account:1,login:'ann-renamed'},{account:1,login:null},{account:7,login:'ANN'}]){
  for(const outcome of ['confirmed','refuted']){
   const {judge}=toValidate([ann],[val]);
   refuses(()=>judge(outcome),'not an independent validation');
  }
 }
});

test('every attempt counts: a candidate or a validation that ran on the other\'s account, or on an unknown one, earlier',()=>{
 const cases:[Who[],Who[]][]=[[[bob,ann],[bob]],[[ann],[ann,bob]],[[{account:null,login:null},ann],[bob]],[[ann],[{account:null,login:null},bob]]];
 for(const [cand,val] of cases){
  const {judge}=toValidate(cand,val);
  refuses(()=>judge('refuted'),'not an independent validation');
 }
 // Known and apart, every attempt: it confirms, or it refutes.
 const one=toValidate([ann,{account:3,login:'cyd'}],[bob]);
 expect(one.judge('confirmed')).toMatchObject({status:'validated',rounds:[{},{},{settled:{independent:true}}]});
 const two=toValidate([ann],[{account:3,login:'cyd'},bob]);
 expect(two.judge('refuted')).toMatchObject({status:'refuted',rounds:[{},{},{settled:{independent:true}}]});
});

test('a round settled on a stale prior is never the next round\'s evidence',()=>{
 const w=setup();
 const hp=w.hypothesis(3);
 const t1=w.trial(1,hp);
 const p1=w.finish(t1,'read without the hypothesis');
 // Its context was replaced before it settled: it did not rest on what the loop says it did.
 w.db.update('task',{id:t1},{context:'[]'});
 expect((w.settle({round:1,task:t1,outcome:'inconclusive'}) as any).rounds[1].settled.stale_prior).toBe(true);
 // The next trial rests on the hypothesis, the last report with a valid predecessor, never on trial 1.
 expect((w.l.get('speed') as any).next).toEqual({register:{round:2,kind:'trial',prior:hp}});
 const t2=w.task();w.give(t2,t1);
 refuses(()=>w.reg({round:2,kind:'trial',task:t2,prior:p1}),'prior must be the report of round 0');
 w.give(t2,hp.task);
 expect(w.reg({round:2,kind:'trial',task:t2,prior:hp})).toMatchObject({replayed:false});
});

test('a hypothesis whose predecessor evidence went stale before it settled cannot be stated, so no trial rests on it',()=>{
 const w=setup();
 const before=w.task();const bp=w.finish(before,'earlier measurement');
 const h=w.task();
 w.reg({round:0,kind:'hypothesis',task:h,max_trials:2,prior:bp});
 w.finish(h,'hypothesis');
 w.finish(before,'earlier measurement, run again');
 refuses(()=>w.settle({round:0,task:h,outcome:'stated'}),'stale');
 const r=w.settle({round:0,task:h,outcome:'rejected'}) as any;
 expect(r).toMatchObject({status:'evidence_stale',recorded_status:'rejected',terminal:true,next:null,rounds:[{settled:{outcome:'rejected',stale_prior:true}}]});
});

test('independence, pure: every attempt on a known account, none shared, no login shared',()=>{
 const no=(a:Who[],b:Who[],why:string)=>expect(independence(a,b)).toEqual({independent:false,why:expect.stringContaining(why)});
 expect(independence([ann],[bob])).toEqual({independent:true});
 expect(independence([ann,{account:3,login:null}],[bob])).toEqual({independent:true});
 no([],[bob],'not on record');
 no([ann],[],'not on record');
 no([{account:null,login:'ann'}],[{account:2,login:null}],'cannot be compared');
 no([{account:null,login:'ann'}],[{account:null,login:'bob'}],'cannot be compared');
 no([ann],[{account:1,login:'other'}],'same GitHub account');
 no([ann],[{account:1,login:null}],'same GitHub account');
 no([ann],[{account:9,login:'Ann'}],'same login');
 no([ann,bob],[{account:3,login:'cyd'},{account:2,login:'bob'}],'same GitHub account');
});

test('a settled report that ran again (even to the same words) stops the loop: evidence_stale, no next step, no new round',()=>{
 const w=setup();
 const hp=w.hypothesis(3);
 // Reopened and done again with the very same report: another attempt, so not what the loop recorded.
 w.finish(hp.task,'Hypothesis: the join is slow.');
 const v=w.l.get('speed') as any;
 expect(v).toMatchObject({status:'evidence_stale',recorded_status:'open',terminal:true,next:null,
  evidence_stale:[{round:0,task:hp.task,why:expect.stringContaining('attempt 2 now')}],rounds:[{settled:{outcome:'stated',attempt:1,sha256:hp.sha256}}]});
 const t=w.task();w.give(t,hp.task);
 for(const f of [()=>w.reg({round:1,kind:'trial',task:t,prior:hp}),()=>w.l.precheck({key:'speed',kind:'trial',round:1,repo,pin:PIN,prior:hp,why:'w'}),
  ()=>w.s.write(()=>w.l.seat({key:'speed',kind:'trial',round:1,repo,pin:PIN,prior:hp,why:'w'}))])refuses(f,'is evidence_stale (round 0');
 expect(w.l.list()).toEqual([expect.objectContaining({key:'speed',status:'evidence_stale'})]);
 expect(w.events().filter(e=>e.type==='loop.registered')).toHaveLength(1);
});

test('chained: an earlier report that changes under a later round fails the whole chain closed',()=>{
 const w=setup();
 const hp=w.hypothesis(3);
 const t1=w.trial(1,hp);const p1=w.finish(t1,'no better');w.settle({round:1,task:t1,outcome:'rejected'});
 const t2=w.trial(2,p1);w.finish(t2,'faster');
 // The hypothesis, two rounds back, is reopened: trial 2's own prior (trial 1) still holds, but what it rests on does not.
 w.db.update('task',{id:hp.task},{state:'open'});
 refuses(()=>w.settle({round:2,task:t2,outcome:'candidate'}),'stale (round 0: task');
 const r=w.settle({round:2,task:t2,outcome:'inconclusive'}) as any;
 expect(r).toMatchObject({status:'evidence_stale',recorded_status:'open',next:null,rounds:[{},{settled:{outcome:'rejected'}},{settled:{outcome:'inconclusive',stale_prior:true}}]});
 expect(r.totals).toMatchObject({reconciled:true,trials:{registered:2,rejected:1,inconclusive:1}});
});

test('a reopened candidate takes no validation; a validated loop whose candidate or validation changed says so, its outcomes kept',()=>{
 const pend=setup();
 let hp=pend.hypothesis(2);
 const c=pend.trial(1,hp);const cp=pend.finish(c,'faster',1,'ann');pend.settle({round:1,task:c,outcome:'candidate'});
 pend.db.update('task',{id:c},{state:'open'});
 expect(pend.l.get('speed')).toMatchObject({status:'evidence_stale',recorded_status:'pending_validation',next:null});
 const v=pend.task();pend.give(v,c);
 refuses(()=>pend.reg({round:2,kind:'validation',task:v,prior:cp}),'is evidence_stale (round 1');

 for(const changed of ['candidate','validation'] as const){
  const w=setup();
  hp=w.hypothesis(2);
  const t=w.trial(1,hp);const p=w.finish(t,'faster',1,'ann');w.settle({round:1,task:t,outcome:'candidate'});
  const val=w.task();w.give(val,t);w.reg({round:2,kind:'validation',task:val,prior:p});w.finish(val,'holds',2,'bob');
  expect(w.settle({round:2,task:val,outcome:'confirmed'})).toMatchObject({status:'validated'});
  w.finish(changed==='candidate'?t:val,'rerun',3,'cyd');
  expect(w.l.get('speed')).toMatchObject({status:'evidence_stale',recorded_status:'validated',terminal:true,next:null,adopted:false,
   evidence_stale:[{task:changed==='candidate'?t:val}],rounds:[{},{settled:{outcome:'candidate',sha256:p.sha256}},{settled:{outcome:'confirmed',independent:true}}]});
 }
});

test('a done task with no report settles as report_missing: counted, no evidence, the loop goes on from the last report',()=>{
 const w=setup();
 const hp=w.hypothesis(2);
 const t1=w.trial(1,hp);
 w.finish(t1,'x');w.db.update('task',{id:t1},{output:null});
 refuses(()=>w.settle({round:1,task:t1,outcome:'candidate'}),'its round\'s outcome is report_missing');
 expect(w.settle({round:1,task:t1,reason:'the report is gone'})).toMatchObject({status:'open',next:{register:{round:2,kind:'trial',prior:hp}},
  rounds:[{},{settled:{outcome:'report_missing',sha256:null,attempt:1}}],totals:{reconciled:true,trials:{registered:1,report_missing:1,left:1}}});
 // Replay writes nothing.
 expect(w.settle({round:1,task:t1,reason:'the report is gone'})).toMatchObject({replayed:true});
 const t2=w.trial(2,hp);const p2=w.finish(t2,'faster',1,'ann');w.settle({round:2,task:t2,outcome:'candidate'});
 // A validation without a report is no verdict: the candidate still waits.
 const v=w.task();w.give(v,t2);w.reg({round:3,kind:'validation',task:v,prior:p2});w.finish(v,'x',2,'bob');w.db.update('task',{id:v},{output:null});
 expect(w.settle({round:3,task:v})).toMatchObject({status:'pending_validation',totals:{reconciled:true,validations:{report_missing:1}}});
 // A settled report retired later (retiring clears it): evidence_stale.
 w.db.update('task',{id:t2},{output:null});
 expect(w.l.get('speed')).toMatchObject({status:'evidence_stale',recorded_status:'pending_validation'});
 expect(w.l.list()).toEqual([expect.objectContaining({status:'evidence_stale'})]);
});
