import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {reportDigest,taskEntry} from './context';
import {loopLedger,loopLimits,loopWakes,ROUND_ENDED} from './loops';
import {store} from './store';
import {pending,turnText} from '../../lead/src/digest';

// Settlement feedback (#547): beside an offered next.register, loop_get and loop_settle tell the lead what it settled last
// and which round the next prior rests on, with its reasons clipped. Lead-only and read-only: the register step, the
// events, the list, the next task's context and the lead's turns carry none of it; a terminal or stale loop says nothing.

const repo='octo/lab',PIN='a'.repeat(40),by={token:'lead',scope:'lead'},SECRET='REASON-X';
type Db=ReturnType<typeof openDatabase>;
function onDisk(check:(w:ReturnType<typeof world>)=>void){
 const dir=mkdtempSync(join(tmpdir(),'loops-feedback-')),path=join(dir,'hub.rdb');
 const w=world(path);
 try{check(w)}finally{w.close();rmSync(dir,{recursive:true,force:true})}
}
function world(path:string){
 let db:Db=openDatabase(path),s=store(db),l=loopLedger(s),wakes=loopWakes(s);
 const task=()=>db.insert('task',{repo,kind:'issue',number:0,ref:PIN,role:'design',title:'t',state:'open',created_at:1}).id as number;
 const attempt=(id:number,outcome:string)=>{
  const n=db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts+1;
  db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome});
  return n;
 };
 const finish=(id:number,output:string)=>s.write(emit=>{
  const n=attempt(id,'done');db.update('task',{id},{state:'done',attempts:n,output});emit('task.done',String(id),{attempt:n});
  return {task:id,attempt:n,sha256:reportDigest(output)};
 });
 const abandon=(id:number)=>s.write(emit=>{const n=attempt(id,'failed');db.update('task',{id},{state:'abandoned',attempts:n});emit('task.abandoned',String(id),{})});
 const give=(id:number,from:number)=>db.update('task',{id},{context:JSON.stringify([taskEntry(db,from)])});
 const reg=(a:Record<string,unknown>)=>l.register({key:'k',repo,pin:PIN,why:'w',...a},by) as any;
 const settle=(a:Record<string,unknown>)=>l.settle({key:'k',...a},by) as any;
 const trial=(round:number,prior:{task:number})=>{const t=task();give(t,prior.task);reg({round,kind:'trial',task:t,prior});return t};
 const events=()=>db.find<{seq:number,ts:number,type:string,subject:string,data:string}>('event',{},{order:'seq'}).map(e=>({...e,data:JSON.parse(e.data)}));
 return {
  get db(){return db},get l(){return l},task,finish,abandon,give,reg,settle,trial,events,
  // The hub stops and starts again on the same database.
  restart(){wakes.stop();db.checkpoint();db.close();db=openDatabase(path);s=store(db);l=loopLedger(s);wakes=loopWakes(s)},
  stopWakes(){wakes.stop()},
  close(){wakes.stop();db.close()},
 };
}
const hypothesis=(w:ReturnType<typeof world>,max=2)=>{
 const h=w.task();w.reg({round:0,kind:'hypothesis',task:h,max_trials:max});
 const p=w.finish(h,'Hypothesis: join slow.');w.settle({round:0,task:h,outcome:'stated',reason:'plausible'});
 return p;
};

test('an inconclusive trial\'s reason is told beside next.register, survives a restart, and reaches no task, event, list or turn',()=>onDisk(w=>{
 const hp=hypothesis(w);
 const t1=w.trial(1,hp);
 // Interrupted: the trial ends while the hub is down; the start tells it, as before.
 w.stopWakes();
 const p1=w.finish(t1,'Trial 1 numbers: 10,13,7');
 w.restart();
 expect(w.events().filter(e=>e.type===ROUND_ENDED).map(e=>[e.data.round,e.data.because])).toEqual([[0,'ended'],[1,'sweep']]);
 const settled=w.settle({round:1,task:t1,outcome:'inconclusive',reason:`${SECRET}: variance 30%`});
 // next.register is unchanged in shape; feedback is apart from it.
 expect(settled.next).toEqual({register:{round:2,kind:'trial',prior:p1}});
 const latest={round:1,kind:'trial',task:t1,attempt:1,outcome:'inconclusive',reason:`${SECRET}: variance 30%`};
 expect(settled.feedback).toEqual({latest,latest_is_evidence:true,evidence:latest,passed_over:{}});
 w.restart();
 const after=w.l.get('k') as any;
 expect(after.feedback).toEqual(settled.feedback);
 expect(after.next).toEqual(settled.next);
 expect(w.l.pending()).toEqual([]);
 expect(w.events().filter(e=>e.type===ROUND_ENDED)).toHaveLength(2);
 // No leaks: the list, the events' data beyond the settlement's own record, the lead's turns and the next task's context.
 expect(JSON.stringify(w.l.list())).not.toContain(SECRET);
 expect(w.events().filter(e=>e.type!=='loop.settled'&&JSON.stringify(e.data).includes(SECRET))).toEqual([]);
 expect(w.events().some(e=>'feedback' in e.data)).toBe(false);
 expect(turnText(pending(w.events()))).not.toContain(SECRET);
 const t2=w.trial(2,p1);
 const ctx=w.db.get<{context:string}>('task',{id:t2},{cols:['context']})!.context;
 expect(ctx).toContain('Trial 1 numbers');
 expect(ctx).not.toContain(SECRET);
 // A round waits: no feedback until it settles.
 expect(w.l.get('k')).not.toHaveProperty('feedback');
 // Exhausted: terminal, next null, and quiet.
 w.finish(t2,'Trial 2 numbers: 9,14,8');
 const ex=w.settle({round:2,task:t2,outcome:'inconclusive',reason:`${SECRET} again`});
 expect(ex).toMatchObject({status:'exhausted',terminal:true,next:null});
 expect(ex).not.toHaveProperty('feedback');
 w.restart();
 expect(w.l.get('k')).not.toHaveProperty('feedback');
 expect(w.l.pending()).toEqual([]);
}));

test('a failed latest round is told apart from the evidence the next prior still names; long reasons are clipped',()=>onDisk(w=>{
 const hp=hypothesis(w,3);
 const t1=w.trial(1,hp);
 const p1=w.finish(t1,'Trial 1: slower');
 const long='y'.repeat(loopLimits.feedbackReason+50);
 w.settle({round:1,task:t1,outcome:'rejected',reason:long});
 const t2=w.trial(2,p1);
 w.abandon(t2);
 const failed=w.settle({round:2,task:t2,reason:'agent gave up'});
 expect(failed.next).toEqual({register:{round:3,kind:'trial',prior:p1}});
 expect(failed.feedback).toEqual({
  latest:{round:2,kind:'trial',task:t2,attempt:1,outcome:'failed',reason:'agent gave up'},latest_is_evidence:false,
  evidence:{round:1,kind:'trial',task:t1,attempt:1,outcome:'rejected',reason:'y'.repeat(loopLimits.feedbackReason),reason_clipped:true},
  passed_over:{failed:1},
 });
 // The ledger keeps the reason whole; only the feedback is clipped.
 expect(failed.rounds[1].settled.reason).toBe(long);
}));

test('a stale loop and a stale prior: no feedback where nothing goes on; a stale_prior round is passed over',()=>onDisk(w=>{
 const hp=hypothesis(w,3);
 // The trial's stored context is replaced before it settles: it settles inconclusive, stale_prior, and is no evidence.
 const t1=w.trial(1,hp);
 w.finish(t1,'Trial 1');
 w.db.update('task',{id:t1},{context:'[]'});
 const s1=w.settle({round:1,task:t1,outcome:'inconclusive',reason:'context lost'});
 expect(s1.next).toEqual({register:{round:2,kind:'trial',prior:hp}});
 expect(s1.feedback).toMatchObject({latest:{round:1,outcome:'inconclusive',stale_prior:true},latest_is_evidence:false,evidence:{round:0,kind:'hypothesis'},passed_over:{stale_prior:1}});
 // The hypothesis's report runs again: the loop is evidence_stale, terminal, next null, no feedback.
 w.finish(hp.task,'Hypothesis: join slow, again.');
 const g=w.l.get('k') as any;
 expect(g).toMatchObject({status:'evidence_stale',next:null});
 expect(g).not.toHaveProperty('feedback');
}));
