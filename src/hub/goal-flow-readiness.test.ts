import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as board from '../../board/src/goal-flow';
import {openDatabase} from './database';
import {goalFlow,type FlowTask,type GoalFlow} from './goal-flow';
import {buildGoalFlow,readinessFor} from './goal-flow-model';
import {goalLedger} from './goals';
import {goalService,localDbOperator,type GoalViewerAuthority} from './goal-service';
import {privateGraph} from './private-graph';
import {readinessMany,readinessOf} from './readiness';
import {Rdb} from './rdb';
import {store} from './store';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';
import {createToken} from './tokens';

// Readiness in a goal's flow (goal-flow-contract.ts, FlowReadiness; board/src/goal-flow.ts, readinessLine): per linked task,
// whether a readiness record is asked of it, its own latest record, which record each attempt started under, and for a
// queued writer whether a confirmation (or first an answer) is needed and who acts next, as readiness.ts says. Over a real
// hub on a database on disk: item_give, readiness_confirm, a question and its answer, attempts that fail, are lost and are
// retried, an instruction kept for the next attempt, a record from before #561, the setting turned off, and a restart.
// Nothing of the record, the issue text, its digest, the question, its answer or who was asked is in the flow.

const repo='octo/project',user={id:42,login:'maintainer'},room=`#${repo}/6`;
const said={outcome:'OUTCOME-SECRET: empty input gives an empty list.',constraints:'CONSTRAINT-SECRET',verification:'VERIFY-SECRET bun test'};
type Row=Record<string,any>;
async function until(ok:()=>boolean,ms=8000){const end=Date.now()+ms;while(!ok()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}}
const refuse:GoalViewerAuthority={operator:()=>false,prepare:async()=>{},maintains:()=>false,unsure:()=>false};
const assigned=async(c:BusClient,id:number)=>{let a=await c.next('task.assign');while(Number(a.task)!==id)a=await c.next('task.assign');return a};
const taskOf=(f:GoalFlow,id:number)=>f.tasks.find(t=>t.id===id)!;
const noAt=({at:_,...f}:GoalFlow)=>f;

test('a goal\'s flow says, per linked task, where its readiness stands and who acts next; retries, a legacy record, the setting off and a restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'goal-flow-readiness-')),path=join(dir,'hub.rdb');
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.permissions.set(`${repo} maint`,'maintain');
 gh.items.get(repo)!.push({number:6,title:'TITLE-SECRET crash on empty input',body:'BODY-SECRET it crashes.',labels:[],user},
  {number:7,title:'TITLE-SECRET another crash',body:'BODY-SECRET tabs.',labels:[],user});
 let db=openDatabase(path);
 const start=async()=>{const h=await startHub({db,fake:gh,operators:['boss'],catalog:true,rules:false,autofill:false,backlog:{refreshMs:0,minMs:0},
  idle:{delayMs:60_000},prStatus:{delayMs:0}});await h.hub.start();return h};
 let h:StartedHub=await start();
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead'),op=createToken(h.db,'ops',Date.now(),'operator');
  // The goal service's local read: the projection the board's private route answers (goal-flow-http.test.ts), the same JSON.
  const read=()=>goalService({store:h.hub.store,viewers:refuse}).localGoalFlow(localDbOperator(),{repo,key:'ready'});
  // Every read: each queued required writer says what the hub's own readinessOf (coord.readiness) says of it now.
  const flow=()=>{const f=read();for(const t of f.tasks)if(t.readiness.state!==null){const one=h.hub.coord.readiness(t.id)!;
   expect([t.readiness.state,t.readiness.changed,t.readiness.next?.act??null,t.readiness.unsettled]).toEqual([one.state,one.changed,one.next?.act??null,!!one.unsettled])}return f};
  const give=async(number:number,role='fix')=>Number((await h.tool(op,'item_give',{repo,number,role})).task);
  const digests:string[]=[];
  const confirm=async(id:number,more:object=said)=>{
   const r=await h.tool(op,'readiness_confirm',{task:String(id)});digests.push(r.digest,r.issue?.text_digest);
   return h.tool(op,'readiness_confirm',{task:String(id),digest:r.digest,...more});
  };
  const attempts=(id:number)=>h.db.find<Row>('attempt',{task:id},{order:'n'});
  const secretFree=(f:GoalFlow)=>{
   const s=JSON.stringify(f);
   for(const x of ['SECRET','maint','Keep the old error','Yes, keep it',...digests.filter(Boolean)])expect(s).not.toContain(x);
  };

  await h.tool(op,'project_set',{repo,readiness:'on'});
  const a=await give(6),b=await give(7),reads=await give(7,'review');
  await h.tool(lead,'goal_create',{key:'ready',repo,title:'Fix the crashes',criteria:['no crash on empty input'],budget:5,next:'Fix them'});
  await h.tool(lead,'goal_update',{key:'ready',revision:1,link:[a,b,reads]});

  // Queued writers with no record: each waits for one, and the lead or an operator acts next. A reading task needs none.
  let f=flow();
  for(const id of [a,b])expect(taskOf(f,id).readiness).toEqual({requirement:'required',state:'missing',needed:true,changed:[],
   next:{act:'confirm',by:'lead_or_operator'},unsettled:false,record:null});
  expect(taskOf(f,reads).readiness).toEqual({requirement:'not_applicable',state:null,needed:null,changed:[],next:null,unsettled:false,record:null});
  expect(f.totals.readiness_needed).toBe(2);
  expect(board.totalsLines(f)).toContain('Readiness: 2 queued writers wait for a confirmation or an answer');
  expect(board.readinessLine(taskOf(f,a))).toEqual({needed:true,text:'Waits for a readiness record: none was agreed for this item. Next: the lead or an operator confirms one.'});
  expect(board.readinessLine(taskOf(f,reads))).toBeNull();

  // Confirmed: current, with its record; nothing says it started.
  await confirm(b);
  f=flow();
  expect(taskOf(f,b).readiness).toMatchObject({requirement:'required',state:'current',needed:false,next:null,record:{n:1,legacy:false}});
  expect(taskOf(f,b).readiness.record!.at).toBeGreaterThan(0);
  expect(taskOf(f,b).attempts.total).toBe(0);
  expect(board.readinessLine(taskOf(f,b))!.text).toStartWith('Its readiness record is current: no confirmation is needed before it starts (other things may still hold it).');
  expect(f.totals.readiness_needed).toBe(1);

  // A record with an open question: whoever was asked answers, not named; answered, the lead or an operator confirms again.
  await h.tool(lead,'ask',{who:'maint',room,text:'Keep the old error text?'});
  const q=h.db.find<{seq:number}>('message',{room,kind:'question'},{order:[['seq','desc']],cols:['seq']})[0]!.seq;
  await confirm(a,{...said,question:q});
  f=flow();
  expect(taskOf(f,a).readiness).toMatchObject({state:'question',needed:true,next:{act:'answer',by:'asked'},record:{n:1}});
  expect(board.readinessLine(taskOf(f,a))!.text).toContain('Next: whoever was asked answers it; then the lead or an operator confirms the record.');
  secretFree(f);
  const person=await h.board(h.signIn('maint',50));await person.request('room.post',{room,kind:'answer',reply_to:q,text:'Yes, keep it.'});await person.close();
  f=flow();
  expect(taskOf(f,a).readiness).toMatchObject({state:'answered',needed:true,next:{act:'confirm',by:'lead_or_operator'},record:{n:1}});
  await confirm(a,{});
  f=flow();
  expect(taskOf(f,a).readiness).toMatchObject({state:'current',needed:false,record:{n:2}});
  expect(f.totals.readiness_needed).toBe(0);

  // Running: each attempt says the record it started under; the next attempt's readiness is not evaluated.
  let c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:2,projects:'all',drafts:true,context:true,project_work:false});
  const runA=await assigned(c,a),runB=await assigned(c,b);
  f=flow();
  expect(taskOf(f,a).readiness).toMatchObject({requirement:'required',state:null,needed:null,next:null,record:{n:2}});
  expect(taskOf(f,a).attempts.list.map(x=>[x.n,x.outcome,x.readiness])).toEqual([[1,'running',2]]);
  expect(board.readinessLine(taskOf(f,a))).toEqual({needed:false,
   text:'Readiness required: attempt 1 started under readiness record 2; its latest readiness record 2. Whether a next attempt would need a new confirmation is not evaluated here.'});
  expect(board.attemptLine(taskOf(f,a).attempts.list[0]!)).toContain('under readiness record 2');

  // A retry with nothing changed goes on under the same record; an instruction given while A works is kept for its next
  // attempt, which then waits for a confirmation naming what changed.
  await c.request('task.fail',{task:runB.task,attempt:runB.attempt,reason:'crashed'});
  expect((await assigned(c,b)).attempt).toBe(2);
  await h.tool(op,'task_instruct',{task:String(a),instructions:'Cover tabs too.'});
  expect(runA.attempt).toBe(1);
  await c.close();
  await until(()=>h.hub.coord.task(a)!.state==='open'&&h.hub.coord.task(b)!.state==='open');
  f=flow();
  expect(attempts(b).map(x=>[x.outcome,x.readiness])).toEqual([['failed',1],['lost',1]]);
  expect(taskOf(f,b).attempts.list.map(x=>[x.n,x.retry,x.outcome,x.readiness])).toEqual([[1,0,'failed',1],[2,1,'lost',1]]);
  expect(taskOf(f,b).readiness).toMatchObject({state:'current',needed:false,record:{n:1}});
  expect(taskOf(f,a).readiness).toEqual({requirement:'required',state:'outdated',needed:true,changed:['instructions'],
   next:{act:'confirm',by:'lead_or_operator'},unsettled:false,record:{n:2,at:expect.any(Number),legacy:false}});
  expect(board.readinessLine(taskOf(f,a))!.text).toBe('Waits: its readiness record is outdated. Changed since it was agreed: instructions. Next: the lead or an operator confirms it for this version. Its latest: readiness record 2.');
  // The flow agrees with what the hub itself says of them.
  expect(h.hub.coord.readiness(a)).toMatchObject({state:'outdated',changed:['instructions']});
  expect(h.hub.coord.readiness(b)).toMatchObject({state:'current'});

  // A record from before the hub kept the agreed text (#561): never current again, marked legacy.
  h.db.update('readiness',{task:b},{title:null,body:null});
  f=flow();
  expect(taskOf(f,b).readiness).toMatchObject({state:'outdated',needed:true,changed:['issue title or text'],record:{n:1,legacy:true}});
  expect(board.readinessLine(taskOf(f,b))!.text).toContain('readiness record 1 was confirmed before the hub kept the agreed text: it is never current again');
  expect(f.totals.readiness_needed).toBe(2);
  secretFree(f);

  // Across a restart on the same database: the same flow.
  const before=flow();
  await h.stop();db.close();db=openDatabase(path);h=await start();
  expect(noAt(flow())).toEqual(noAt(before));

  // The setting off: no record is asked of them now; their own records stay on record; nothing is needed.
  await h.tool(createToken(h.db,'ops2',Date.now(),'operator'),'project_set',{repo,readiness:'off'});
  f=flow();
  expect(taskOf(f,a).readiness).toEqual({requirement:'off',state:null,needed:null,changed:[],next:null,unsettled:false,record:{n:2,at:expect.any(Number),legacy:false}});
  expect(f.totals.readiness_needed).toBe(0);
  expect(board.readinessLine(taskOf(f,a))!.text).toBe('The project\'s readiness setting is off now; readiness record 2.');
  expect(board.totalsLines(f).some(l=>l.startsWith('Readiness'))).toBe(false);
  secretFree(f);
 }finally{await h.stop();db.close();rmSync(dir,{recursive:true,force:true})}
});

/** The meter of goal-flow-batch.test.ts, in short: every outermost call into the database. */
function meter(db:Rdb){
 const calls:string[]=[];let depth=0;
 const hows=['find','get','count','exists','all','one','num','q','historyAfter'] as const;
 for(const how of hows){const was=(db as any)[how].bind(db);(db as any)[how]=(...a:unknown[])=>{if(depth++===0)calls.push(`${how} ${typeof a[0]==='string'&&how==='find'?a[0]:''}`);try{return was(...a)}finally{depth--}}}
 return {calls,restore(){for(const how of hows)delete (db as any)[how]}};
}

/** A hub's tables, not started: n queued linked writers of one mix, and unrelated queued writers beside them (on the same
 * items, on others, on another repository), none linked. own: each linked writer has a record of its own, in turn
 * with an open question, an answered one, current, outdated, legacy (#561); else none, and every other item has an
 * unrelated writer's record to start from. The first linked writer has an open question, so a single one meets every
 * batch read sixty do. Every item has its text: two versions of the same time on every tenth from the sixth, whose writer
 * has an open question (a real hub records no current record for such a text: confirm refuses). Every third item has a
 * done triage, and an answer to a question in its room. */
function coldWorld(n:number,own:boolean,unrelated:number){
 const db=new Rdb(),s=store(db,()=>5000),l=goalLedger(s),by={token:'lead',scope:'lead'};
 const repo='o/r',room=(k:number)=>`#${repo}/${k}`;
 for(const r of [repo,'x/y'])db.insert('project_setting',{repo:r,key:'readiness',value:'on',updated_at:1});
 const writer=(o:Record<string,unknown>)=>db.insert('task',{repo,kind:'issue',ref:'main',role:'fix',title:'TITLE-SECRET',body:'BODY-SECRET',state:'open',created_at:1,
  instructions:'INSTRUCTIONS-SECRET',...o}).id as number;
 const record=(task:number,number:number,o:Record<string,unknown>={})=>db.insert('readiness',{task,n:1,repo,number,outcome:'OUTCOME-SECRET',verification:'VERIFY-SECRET',
  basis:'{}',digest:'d',by:'{}',at:7,title:'TITLE-SECRET',body:'BODY-SECRET',...o});
 const say=(k:number,data:Record<string,unknown>)=>s.write(emit=>emit('room.message',room(k),{from:{kind:'person',login:'SECRET-LOGIN'},mentions:['SECRET-LOGIN'],text:'SECRET',...data}).seq);
 const linked:number[]=[];
 for(let i=0;i<n;i++){
  const k=100+i;
  db.insert('item_text',{repo,number:k,title:'TITLE-SECRET',body:'BODY-SECRET',at:1,whole:1,settled:i%10===5?0:1,rev:1});
  if(i%3===0){
   db.insert('task',{repo,kind:'issue',number:k,ref:'main',role:'triage',title:'t',state:'done',created_at:1,parent:null,output:'SECRET'});
   say(k,{kind:'answer',reply_to:say(k,{kind:'question'})});
  }
  const id=writer({number:k});linked.push(id);
  // An unrelated queued writer on the same item, with a record of its own: the item's latest, to start from.
  if(!own&&i%2===0)record(writer({number:k,role:'writer-earlier',ref:'other'}),k,{at:9});
 }
 const single=(id:number)=>readinessOf(db,db.get<any>('task',{id})!);
 if(own)linked.forEach((id,i)=>{
  const k=100+i,r=single(id);
  const q=(i+3)%5===3||(i+3)%5===4?say(k,{kind:'question'}):null;
  if((i+3)%5===4)say(k,{kind:'answer',reply_to:q});
  record(id,k,(i+3)%5===0?{digest:r.digest,basis:JSON.stringify(r.basis)}:(i+3)%5===2?{digest:r.digest,basis:JSON.stringify(r.basis),title:null,body:null}:{question:q,answer_by:q===null?null:'SECRET-LOGIN'});
 });
 for(let i=0;i<unrelated;i++){writer({number:900+i});writer({number:100+i%Math.max(1,n),role:`writer-u${i}`,ref:'again'})}
 db.insert('task',{repo:'x/y',kind:'issue',number:1,ref:'main',role:'fix',title:'t',state:'open',created_at:1});
 l.create({key:'g',repo,title:'g',criteria:['c'],budget:200,next:'go'},by);
 for(let i=0;i<linked.length;i+=50)l.update({key:'g',revision:l.get('g')!.revision,link:linked.slice(i,i+50)},by);
 const g=l.get('g')!,ref={key:'g',repo,tasks:g.tasks,criteria_revision:g.criteria_revision,criteria:1};
 const read=()=>goalFlow(s,ref,{graph:privateGraph(s,{scope:new Set([repo]),goals:l.lineage})});
 return {db,s,linked,single,read,say};
}

test('readiness in a flow, read cold: the same batch reads for 1 and 60 queued linked writers, whatever unrelated writers wait, and again after a change; as readinessOf decides',()=>{
 const shapes:Record<string,string[]>={};
 for(const own of [true,false])for(const [n,unrelated] of [[1,0],[60,5],[60,40]] as const){
  const w=coldWorld(n,own,unrelated);
  /** The flow agrees with readinessOf for each linked writer, and with readinessMany, which readinessOf's decision makes. */
  const agrees=(f:GoalFlow)=>{
   const many=readinessMany(w.db,'o/r',w.linked.map(id=>w.db.get<any>('task',{id})!));
   for(const id of w.linked){
    const one=w.single(id),r=taskOf(f,id).readiness,m=many.get(id)!;
    expect({state:m.state,digest:m.digest,basis:m.basis,changed:m.changed,next:m.next,unsettled:m.unsettled,record:m.record&&[m.record.task,m.record.n],previous:m.previous&&[m.previous.task,m.previous.n]})
     .toEqual({state:one.state,digest:one.digest,basis:one.basis,changed:one.changed,next:one.next,unsettled:one.unsettled,record:one.record&&[one.record.task,one.record.n],previous:one.previous&&[one.previous.task,one.previous.n]});
    expect(r.state).toBe(one.state);
    expect(r.needed).toBe(one.state!=='current');
    expect(r.changed).toEqual(one.changed);
    expect(r.unsettled).toBe(!!one.unsettled);
    expect(r.next).toEqual(one.next===null?null:one.next.act==='confirm'?{act:'confirm',by:'lead_or_operator'}:{act:'answer',by:'asked'});
   }
   // No unlinked task, and nothing of a record, a text or who was asked.
   const s=JSON.stringify(f);
   expect(s).not.toContain('SECRET');
   expect(f.tasks.map(t=>t.id)).toEqual(w.linked);
  };
  // Cold: a database nobody read yet, so nothing readiness.ts or the event caches keep.
  let m=meter(w.db),f:GoalFlow;
  try{f=w.read()}finally{m.restore()}
  const cold=m.calls;
  expect(cold.filter(c=>!/^(find|all|q|historyAfter) /.test(c))).toEqual([]);
  agrees(f);
  // After a change that invalidates what is kept: a decision in the first item's room (its answers' basis), read again.
  w.say(100,{kind:'decision'});
  w.s.write(emit=>emit('decision.recorded',`#o/r/100`,{by:{kind:'lead'}}));
  m=meter(w.db);
  try{f=w.read()}finally{m.restore()}
  const after=m.calls;
  expect(after.filter(c=>!/^(find|all|q|historyAfter) /.test(c))).toEqual([]);
  agrees(f);
  const key=`${own?'own':'bare'}`;
  // Per mix, the same reads for 1 and 60 linked writers and for any number of unrelated ones, cold and after the change.
  for(const [k,calls] of [[`${key} cold`,cold],[`${key} after`,after]] as const){
   if(shapes[k])expect(calls).toEqual(shapes[k]!);else shapes[k]=calls;
  }
  if(n===60){
   const states=new Set(f.tasks.map(t=>t.readiness.state));
   expect([...states].sort()).toEqual(own?['answered','current','outdated','question']:['missing','outdated']);
  }
 }
 // The readiness reads themselves, in order: which linked writers are no subtask, their records and the legacy ones; which
 // projects have the setting on (kept, so cold only); then readinessMany: the queued ones' assignment columns, the items'
 // texts, triage, the decisions (the event cache settledAt keeps), answers and their questions, the writers' own records,
 // the legacy ones among them or, with none of their own, the items' latest records; and whether the open questions were
 // answered (own only, as only those have one). None of them of one row, none per task, none of all the project's writers.
 const segment=(calls:string[])=>calls.slice(calls.indexOf('find readiness')-1,calls.lastIndexOf('find item'));
 const core=['find task','find item_text','find task','historyAfter ','find message','find message','find readiness','find readiness'];
 expect(segment(shapes['own cold']!)).toEqual(['find task','find readiness','find readiness','find project_setting',...core,'all ']);
 expect(segment(shapes['own after']!)).toEqual(['find task','find readiness','find readiness',...core,'all ']);
 expect(segment(shapes['bare cold']!)).toEqual(['find task','find readiness','find readiness','find project_setting',...core]);
 expect(segment(shapes['bare after']!)).toEqual(['find task','find readiness','find readiness',...core]);
});
test('the model takes nothing for granted: no readiness read is unknown; a state it does not name is not evaluated; who was asked is never named',()=>{
 const t=(o:Partial<{id:number,writes:boolean,state:string}>={})=>({id:1,writes:true,state:'open',...o});
 const none={state:null,needed:null,changed:[],next:null,unsettled:false};
 expect(readinessFor(t(),undefined)).toEqual({requirement:'unknown',...none,record:null});
 expect(readinessFor(t(),{on:true,tasks:new Map()})).toEqual({requirement:'unknown',...none,record:null});
 expect(readinessFor(t({writes:false}),{on:true,tasks:new Map()})).toEqual({requirement:'not_applicable',...none,record:null});
 const row=(o:object={})=>({on:true,tasks:new Map([[1,{top:true,waits:null,record:null,...o}]])});
 expect(readinessFor(t(),{...row(),tasks:new Map([[1,{top:false,waits:null,record:null}]])}).requirement).toBe('not_applicable');
 expect(readinessFor(t(),row({waits:{state:'someday',changed:[],next:{act:'confirm'}}}))).toEqual({requirement:'required',...none,record:null});
 expect(readinessFor(t(),row({waits:{state:'question',changed:['scope'],next:{act:'answer',who:'maint'}},record:{n:3,at:9,legacy:false}})))
  .toEqual({requirement:'required',state:'question',needed:true,changed:['scope'],next:{act:'answer',by:'asked'},unsettled:false,record:{n:3,at:9,legacy:false}});
 expect(readinessFor(t(),row({waits:{state:'outdated',changed:['issue title or text'],next:{act:'confirm'},unsettled:true}})).unsettled).toBe(true);
 // Running or waiting: what it would need next is not evaluated.
 for(const state of ['assigned','waiting','done'])expect(readinessFor(t({state}),row({record:{n:1,at:2,legacy:false}}))).toEqual({requirement:'required',...none,record:{n:1,at:2,legacy:false}});
 // A flow built without readiness input: every task unknown, nothing counted, attempts under no record said.
 const f=buildGoalFlow({goal:{key:'g',repo:'o/r',criteria_revision:1},at:1,linked:[1],retired:new Set(),graph:{edges:[],open:new Map(),held_by:new Map()},
  tasks:new Map([[1,{id:1,repo:'o/r',number:2,kind:'issue',role:'fix',writes:true,state:'open',origin:null,priority:0,failures:0,created_at:1,ended_at:null,pull_url:null,
   published_at:null,merged_at:null,closed_at:null,verdict:null,stale_at:null,findings:false}]]),
  attempts:new Map([[1,[{n:1,assigned_at:2,ended_at:3,outcome:'failed',input_tokens:0,output_tokens:0,cost_usd:0,checkout_failed_at:null}]]]),
  plans:new Map(),items:new Map(),findings:new Map(),merged:new Map(),drafts:new Map(),shipped:()=>null});
 expect(f.tasks[0]!.readiness.requirement).toBe('unknown');
 expect(f.tasks[0]!.attempts.list[0]!.readiness).toBeNull();
 expect(f.totals.readiness_needed).toBe(0);
 expect(board.readinessLine(f.tasks[0]!)).toEqual({text:'Readiness not read for this task.',needed:false});
});

test('the board reads an older hub\'s flow, with no readiness at all, and says nothing of it',()=>{
 const task={state:'open',attempts:{total:1,retries:0,failures:0,more:0,list:[{ref:'attempt:1/1',n:1,retry:0,started_at:1,ended_at:2,outcome:'failed',duration_ms:1,
  cost:{usd:null,state:'unreported'},tokens:{input:0,output:0},checkout_failed:false}],cost:{usd:0,reported:0,unreported:1},time:{ms:1,known:1,running:0,unknown:0}}} as unknown as FlowTask;
 expect(board.readinessLine(task)).toBeNull();
 expect(board.attemptLine(task.attempts.list[0]!)).not.toContain('readiness');
 // Required and running, where the older hub sent no readiness of its attempts: nothing is said of what they started under.
 const legacy={...task,state:'assigned',readiness:{requirement:'required',state:null,needed:null,changed:[],next:null,unsettled:false,record:null}} as unknown as FlowTask;
 expect(board.readinessLine(legacy)!.text).toBe('Readiness required: it has no readiness record. Whether a next attempt would need a new confirmation is not evaluated here.');
});
