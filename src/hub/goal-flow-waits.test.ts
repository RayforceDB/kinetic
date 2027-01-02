import {expect,spyOn,test} from 'bun:test';
import type {Who} from './access';
import {goalLedger} from './goals';
import {goalService,type GoalActor,type GoalViewerAuthority} from './goal-service';
import {buildWaits,goalWaitAuthority,waitCandidates} from './goal-flow-waits';
import {goalFlow} from './goal-flow';
import {setUntil} from './gates';
import {privateGraph} from './private-graph';
import {flowWaits,WAIT_LIMITS,waitLimitNotes,waitLine} from '../../board/src/goal-flow-waits';
import {isFlow,limitNotes} from '../../board/src/goal-flow';
import {Rdb} from './rdb';
import {store} from './store';

// What a goal's linked tasks wait on (goal-flow-waits.ts), end to end: a real persisted ledger and store, the goal service's
// private flow read (goal-service.ts, goalFlow over private-graph.ts), and the board's reading of it
// (board/src/goal-flow-waits.ts). Questions are room.message events written through the store (their message rows with
// them); time gates are blocks edges in the edge table, as the graph reads them.

const repo='octo/lab',elsewhere='octo/else',by={token:'lead',scope:'lead'};
const FUTURE='2030-01-01T00:00:00.000Z',PAST='1970-01-01T00:00:01.000Z';
const SECRET='SECRET-QUESTION-TEXT';

function viewers():GoalViewerAuthority{
 const login=(w:Who)=>w.kind==='person'?w.login:'';
 const maintainers:Record<string,string[]>={[repo]:['ann'],[elsewhere]:['eve']};
 const a:GoalViewerAuthority={operator:w=>login(w)==='boss',prepare:async()=>{},
  maintains:(w,r)=>a.operator(w)||(maintainers[r.toLowerCase()]??[]).includes(login(w)),unsure:()=>false};
 return a;
}

function world(){
 const db=new Rdb(),clock={t:5000},s=store(db,()=>clock.t),ledger=goalLedger(s);
 const svc=goalService({store:s,ledger,viewers:viewers(),now:()=>clock.t});
 const item=(number:number,r=repo)=>db.insert('item',{repo:r,number,kind:'issue',title:`#${number}`,state:'open',url:'u',updated_at:1});
 let roles=0;
 // Each its own role: open tasks on one item are live, one per role.
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:5,ref:'main',role:`fix${++roles}`,title:'t',state:'open',created_at:1,...o}).id as number;
 const say=(room:string,data:Record<string,unknown>)=>s.write(emit=>emit('room.message',room,data)).seq as number;
 /** A question an agent of task asks in room. */
 const ask=(room:string,task:number,o:Record<string,unknown>={})=>say(room,{from:{kind:'agent',task},kind:'question',text:SECRET,mentions:['maintainers','operators'],...o});
 const answer=(room:string,seq:number)=>say(room,{from:{kind:'person',login:'ann'},kind:'answer',reply_to:seq,text:'the answer'});
 const wait=(at:string,task:number)=>db.insert('edge',{src:`time:${at}`,dst:`task:${task}`,kind:'blocks',why:'a private why',by:'lead',at:1});
 const rev=(key:string)=>ledger.told(key).revision;
 ledger.create({key:'speed',repo,title:'speed',criteria:['p50 under 10ms'],budget:100,next:'Go',next_actor:'lead'},by);
 const link=(ids:number[])=>ledger.update({key:'speed',revision:rev('speed'),link:ids},by);
 const flow=(login='ann')=>svc.goalFlow({kind:'person',login,account:1} as GoalActor,{key:'speed',repo});
 return {db,s,ledger,item,task,ask,answer,wait,link,flow,say};
}

test('open, answered, future and elapsed: only what holds a linked task now, proven visible, with what is recorded of it',async()=>{
 const w=world();w.item(5);w.item(7,elsewhere);
 const open=w.task(),answered=w.task(),future=w.task(),elapsed=w.task(),leadFirst=w.task(),person=w.task(),thread=w.task();
 const unlinked=w.task();
 const other=w.task({repo:elsewhere,number:7});
 // The ledger links tasks of the goal's own project only: the other one is not linked, and its waits are not this goal's.
 w.link([open,answered,future,elapsed,leadFirst,person,thread]);
 const qOpen=w.ask('#octo/lab/5',open);
 const qAnswered=w.ask('#octo/lab/5',answered);w.answer('#octo/lab/5',qAnswered);
 w.wait(FUTURE,future);w.wait(PAST,elapsed);
 // A hand-over recorded (the lead first, until a time), and a person named: no role is sent.
 const qLead=w.ask('#octo/lab/5',leadFirst,{mentions:['maintainers'],for:'brain',lead_until:9_999_999_999_999});
 const qPerson=w.ask('#octo/lab/5',person,{mentions:['ann','maintainers']});
 // The linked task's own thread: in scope. One asked by a linked task in an unlinked task's thread: not proven visible.
 const qThread=w.ask(`#task/${thread}`,thread,{mentions:['lead']});
 const qUnlinked=w.ask(`#task/${unlinked}`,open);
 // Another project: a linked task's agent asking in another repository's room, and the other repository's own task.
 const qElsewhere=w.ask('#octo/else/7',future),qOther=w.ask('#octo/else/7',other);
 w.wait(FUTURE.replace('2030','2031'),other);

 const f=await w.flow();
 expect(f.waits).toEqual([
  {ref:`question:${qOpen}`,kind:'question',holds:[`task:${open}`],holds_more:0,next_action:'answer',responsible:['operators','maintainers'],until:null},
  {ref:`time:${FUTURE}`,kind:'time',holds:[`task:${future}`],holds_more:0,next_action:'wait_until',responsible:null,until:Date.parse(FUTURE)},
  {ref:`question:${qLead}`,kind:'question',holds:[`task:${leadFirst}`],holds_more:0,next_action:'answer',responsible:null,until:null},
  {ref:`question:${qPerson}`,kind:'question',holds:[`task:${person}`],holds_more:0,next_action:'answer',responsible:null,until:null},
  {ref:`question:${qThread}`,kind:'question',holds:[`task:${thread}`],holds_more:0,next_action:'answer',responsible:['lead'],until:null},
 ]);
 expect(f.waits_more).toBe(0);
 expect(f.truncated).toBe(false);
 // The task's holds and the graph's links say the same, and nothing else of questions or times.
 const held=(id:number)=>f.tasks.find(t=>t.id===id)!.blocked_by;
 expect(held(open)).toEqual({refs:[`question:${qOpen}`],more:0});
 expect(held(answered)).toEqual({refs:[],more:0});
 expect(held(future)).toEqual({refs:[`time:${FUTURE}`],more:0});
 expect(held(elapsed)).toEqual({refs:[],more:0});
 expect(f.links.filter(l=>/^(question|time):/.test(l.from)).map(l=>`${l.from} ${l.to}`).sort()).toEqual([
  `question:${qOpen} task:${open}`,`question:${qLead} task:${leadFirst}`,`question:${qPerson} task:${person}`,`question:${qThread} task:${thread}`,`time:${FUTURE} task:${future}`].sort());

 // Nothing of what is not shown, and no text, person, room, why or goal next actor, anywhere in the answer.
 const json=JSON.stringify(f);
 for(const s of [SECRET,'the answer','a private why','ann',elsewhere,'#octo','#task',`question:${qAnswered}`,`question:${qUnlinked}`,`question:${qElsewhere}`,
  `question:${qOther}`,`task:${other}`,`task:${unlinked}`,PAST,'2031','next_actor','lead_until','mentions'])expect([s,json.includes(s)]).toEqual([s,false]);
 // Nor does an unseen wait change any count: the same flow as a world without them.
 const bare=world();bare.item(5);bare.item(7,elsewhere);
 const ids=['open','answered','future','elapsed','leadFirst','person','thread'].map(()=>bare.task());bare.task();bare.task({repo:elsewhere,number:7});
 bare.link(ids);
 const qa=bare.ask('#octo/lab/5',ids[0]!),qb=bare.ask('#octo/lab/5',ids[1]!);bare.answer('#octo/lab/5',qb);
 bare.wait(FUTURE,ids[2]!);bare.wait(PAST,ids[3]!);
 const ql=bare.ask('#octo/lab/5',ids[4]!,{mentions:['maintainers'],for:'brain',lead_until:9_999_999_999_999});
 const qp=bare.ask('#octo/lab/5',ids[5]!,{mentions:['ann','maintainers']});
 const qt=bare.ask(`#task/${ids[6]}`,ids[6]!,{mentions:['lead']});
 const g=await bare.flow();
 expect([qa,ql,qp,qt]).toEqual([qOpen,qLead,qPerson,qThread].map(n=>n-(qOpen-qa)));
 const strip=(x:typeof f)=>JSON.parse(JSON.stringify({...x,at:0}).replace(/question:\d+/g,'question:N'));
 expect(strip(g)).toEqual(strip(f));

 // The board reads it: each task's waits in words, the limits always said beside them.
 expect(isFlow(f,repo,'speed')).toBe(true);
 expect(flowWaits(f,`task:${open}`).map(waitLine)).toEqual([`Question ${qOpen} waits for an answer from operators or maintainers`]);
 expect(flowWaits(f,`task:${future}`).map(waitLine)).toEqual(['Waits until 2030-01-01T00:00:00Z']);
 expect(flowWaits(f,`task:${leadFirst}`).map(waitLine)).toEqual([`Question ${qLead} waits for an answer; who is to answer is not recorded as a role`]);
 expect(flowWaits(f,`task:${thread}`).map(waitLine)).toEqual([`Question ${qThread} waits for an answer from the lead`]);
 for(const id of [answered,elapsed])expect(flowWaits(f,`task:${id}`)).toEqual([]);
 expect(WAIT_LIMITS).toContain('others may hold the work');
 expect(limitNotes(f)).toEqual([]);
 // The goal's next actor is the ledger's, untouched by what holds its tasks.
 expect(w.ledger.told('speed').next_actor).toBe('lead');

 // Answered now, or the time gone by: the wait is gone, on the next read.
 w.answer('#octo/lab/5',qOpen);
 w.db.delete('edge',{src:`time:${FUTURE}`});
 expect((await w.flow()).waits.map(x=>x.ref)).toEqual([`question:${qLead}`,`question:${qPerson}`,`question:${qThread}`]);
});

test('another project\'s goal: its waits are never named on this one, nor this one\'s on it',async()=>{
 const w=world();w.item(5);w.item(7,elsewhere);
 const mine=w.task(),theirs=w.task({repo:elsewhere,number:7});
 w.ledger.create({key:'else',repo:elsewhere,title:'else',criteria:['x'],budget:5,next:'Go'},by);
 w.ledger.update({key:'else',revision:w.ledger.told('else').revision,link:[theirs]},by);
 w.link([mine]);
 const qMine=w.ask('#octo/lab/5',mine),qTheirs=w.ask('#octo/else/7',theirs);
 w.wait(FUTURE,theirs);
 expect((await w.flow()).waits.map(x=>x.ref)).toEqual([`question:${qMine}`]);
 const svcElse=await goalService({store:w.s,ledger:w.ledger,viewers:viewers()}).goalFlow({kind:'person',login:'eve',account:1},{key:'else',repo:elsewhere});
 expect(svcElse.waits.map(x=>x.ref)).toEqual([`question:${qTheirs}`,`time:${FUTURE}`]);
 expect(JSON.stringify(svcElse)).not.toContain(`question:${qMine}`);
});

test('one read of the message rows for every question, however many tasks: no read per task',async()=>{
 const reads=async(n:number)=>{
  const w=world();w.item(5);
  const ids=Array.from({length:n},()=>w.task());w.link(ids);
  for(const id of ids){w.ask('#octo/lab/5',id);w.wait(FUTURE,id)}
  const spy=spyOn(w.db,'find');
  try{
   const f=await w.flow();
   expect(f.waits).toHaveLength(n+1);
   expect(f.waits.find(x=>x.kind==='time')!.holds).toHaveLength(Math.min(n,20));
   expect(f.waits.find(x=>x.kind==='time')!.holds_more).toBe(Math.max(0,n-20));
   return spy.mock.calls.length;
  }finally{spy.mockRestore()}
 };
 const one=await reads(1),many=await reads(40);
 expect(many).toBe(one);
});

test('holds on 200 distinct source items: one item batch of at most 400 refs, no read per task or hold',async()=>{
 const run=(n:number)=>{
  const w=world();
  const ids=Array.from({length:n},(_,i)=>{w.item(10+i);return w.task({number:10+i})});
  w.ledger.update({key:'speed',revision:w.ledger.told('speed').revision,budget:200},by);
  for(let i=0;i<n;i+=50)w.link(ids.slice(i,i+50));
  // As the hold writer does (prs.ts hold): the row, then its until edges (gates.ts setUntil).
  for(let i=0;i<n;i++){
   w.db.insert('pr_hold',{repo,number:10+i,by:'lead',by_kind:'lead',why:'PRIVATE',at:1});
   setUntil(w.s,{repo,number:10+i,why:'PRIVATE',by:'lead',at:1},[`time:${FUTURE}`,`item:${repo}#${10+(i+1)%n}`]);
  }
  const h=w.ledger.lineage({keys:['speed']})[0]!,sizes:number[]=[];
  const reader=privateGraph(w.s,{scope:new Set([repo]),goals:()=>[h]});
  const graph={slice:(refs:readonly string[])=>{sizes.push(refs.length);return reader.slice(refs)}};
  const spy=spyOn(w.db,'find');
  try{
   const f=goalFlow(w.s,{key:'speed',repo,tasks:h.tasks,criteria_revision:h.criteria_revision,criteria:1},{graph,waits:goalWaitAuthority(w.db,repo)});
   return {f,sizes,reads:spy.mock.calls.length};
  }finally{spy.mockRestore()}
 };
 const one=run(1),many=run(200);
 expect(many.reads).toBe(one.reads);
 expect(one.sizes).toEqual([3,2]);
 expect(many.sizes).toEqual([202,400]);
 expect(many.f.holds).toHaveLength(100);
 expect(many.f.holds_more).toBe(100);
 expect(many.f.truncated).toBe(true);
 expect(many.f.holds[0]).toMatchObject({ref:`hold:${repo}#10`,tasks:[`task:${many.f.tasks[0]!.id}`],stops:'draft_and_new_work',gates_task_start:false,release:'hub_when_all_met',
  conditions:[{ref:`item:${repo}#11`,kind:'item',met:false},{ref:`time:${FUTURE}`,kind:'time',met:false}]});
 expect(JSON.stringify(many.f)).not.toContain('PRIVATE');
});


test('past limits.waits: the visible ones past it are counted, and the board says so',()=>{
 const slice={edges:[],open:new Map([['question:1',true],['question:2',true],['question:3',false]]),
  held_by:new Map([['task:1',['question:1','time:2030-01-01T00:00:00.000Z','question:3']],['task:2',['question:2','time:not-a-time']]])};
 expect(waitCandidates(slice,[1,2])).toEqual(['question:1','time:2030-01-01T00:00:00.000Z','question:2','time:not-a-time']);
 const facts=new Map([['question:1',{kind:'question' as const,responsible:null}],['time:2030-01-01T00:00:00.000Z',{kind:'time' as const}],['time:not-a-time',{kind:'time' as const}]]);
 const {waits,waits_more}=buildWaits(slice,[1,2],facts,{waits:2,blockers:20});
 expect(waits.map(x=>x.ref)).toEqual(['question:1','time:2030-01-01T00:00:00.000Z']);
 expect(waits_more).toBe(1);
 const all=buildWaits(slice,[1,2],facts).waits;
 expect(all.find(x=>x.ref==='time:not-a-time')).toEqual({ref:'time:not-a-time',kind:'time',holds:['task:2'],holds_more:0,next_action:null,responsible:null,until:null});
 const f={waits:all,waits_more:3} as unknown as Parameters<typeof waitLimitNotes>[0];
 expect(waitLimitNotes(f)).toEqual(['3 more waits not sent: questions and time gates may be incomplete.']);
 expect(waitLine(all[2]!)).toBe('A time gate holds it; its time is not readable, so it holds until someone removes it');
 // An older hub sends none: nothing is said.
 expect(flowWaits({} as Parameters<typeof flowWaits>[0])).toEqual([]);
 expect(waitLimitNotes({} as Parameters<typeof waitLimitNotes>[0])).toEqual([]);
});

test('the authority: a question is visible only in an item\'s room on the repository or a thread of a task in scope',()=>{
 const db=new Rdb(),s=store(db,()=>1);
 const q=(room:string,o:Record<string,unknown>={})=>`question:${s.write(emit=>emit('room.message',room,{from:{kind:'agent',task:1},kind:'question',text:'x',mentions:['lead'],...o})).seq}`;
 const rooms={item:q('#octo/lab/5'),zero:q('#octo/lab/0'),other:q('#octo/else/5'),project:q('#octo/lab'),lead:q('#lead/ann'),control:q('#control'),
  scoped:q('#task/3'),unscoped:q('#task/4'),note:q('#octo/lab/5',{kind:'note'})};
 const facts=goalWaitAuthority(db,'Octo/Lab')([...Object.values(rooms),'question:999999'],new Set([3]));
 expect([...facts.keys()].sort()).toEqual([rooms.item,rooms.scoped].sort());
});

test('the private reader takes an item\'s hold as it takes the item: seen in scope, absent out of it',()=>{
 const w=world();w.item(5);w.item(7,elsewhere);
 for(const [r,n] of [[repo,5],[elsewhere,7]] as const){
  w.db.insert('pr_hold',{repo:r,number:n,by:'lead',by_kind:'lead',why:'PRIVATE',at:1});
  setUntil(w.s,{repo:r,number:n,why:'PRIVATE',by:'lead',at:1},[`time:${FUTURE}`]);
 }
 const reader=privateGraph(w.s,{scope:new Set([repo]),goals:()=>[]});
 const s=reader.slice([`hold:Octo/Lab#5`,`hold:${elsewhere}#7`]);
 expect(s.edges.map(e=>`${e.from} ${e.kind} ${e.to}`)).toEqual([`time:${FUTURE} blocks hold:${repo}#5`]);
 expect(s.held_by.get(`hold:${repo}#5`)).toEqual([`time:${FUTURE}`]);
 expect([s.open.get(`hold:${repo}#5`),s.open.has(`hold:${elsewhere}#7`),s.held_by.has(`hold:${elsewhere}#7`)]).toEqual([true,false,false]);
});
