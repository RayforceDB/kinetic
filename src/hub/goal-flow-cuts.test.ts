import {expect,test} from 'bun:test';
import type {Who} from './access';
import {goalLedger} from './goals';
import {goalService,type GoalActor,type GoalViewerAuthority} from './goal-service';
import {setUntil} from './gates';
import {Rdb} from './rdb';
import {store} from './store';
import type {FlowSourceHold,FlowTask,FlowWait,GoalFlow} from './goal-flow-contract';
import {CUT_NAMED,cutNotes,holdCutLine,limitNotes,showHoldLine,taskGates,waitCutLine} from '../../board/src/goal-flow';

// Cuts inside a wait or a hold (a wait's holds_more, a hold's tasks_more): the hub counts them in truncated, and the board
// says them, shows the wait and the hold on a task they hold but do not list, and warns where it cannot tell. End to end
// through a real ledger, store and the goal service's private flow read, as goal-flow-waits.test.ts does.

const repo='octo/lab',by={token:'lead',scope:'lead'};
const FUTURE='2030-01-01T00:00:00.000Z';

function viewers():GoalViewerAuthority{
 const login=(w:Who)=>w.kind==='person'?w.login:'';
 const a:GoalViewerAuthority={operator:()=>false,prepare:async()=>{},maintains:(w,r)=>r.toLowerCase()===repo&&login(w)==='ann',unsure:()=>false};
 return a;
}

test('21 tasks on one held item, all behind one time gate: 20 listed and 1 more in each, truncated, and the 21st shows both',async()=>{
 const db=new Rdb(),s=store(db,()=>5000),ledger=goalLedger(s);
 const svc=goalService({store:s,ledger,viewers:viewers(),now:()=>5000});
 db.insert('item',{repo,number:40,kind:'issue',title:'#40',state:'open',url:'u',updated_at:1});
 const ids=Array.from({length:21},(_,i)=>db.insert('task',{repo,kind:'issue',number:40,ref:'main',role:`fix${i}`,title:'t',state:'open',created_at:1}).id as number);
 ledger.create({key:'speed',repo,title:'speed',criteria:['fast'],budget:30,next:'Go',next_actor:'lead'},by);
 ledger.update({key:'speed',revision:ledger.told('speed').revision,link:ids},by);
 for(const id of ids)db.insert('edge',{src:`time:${FUTURE}`,dst:`task:${id}`,kind:'blocks',why:'private',by:'lead',at:1});
 db.insert('pr_hold',{repo,number:40,by:'lead',by_kind:'lead',why:'PRIVATE',at:1});
 setUntil(s,{repo,number:40,why:'PRIVATE',by:'lead',at:1},[`task:${ids[0]}`]);
 const f=await svc.goalFlow({kind:'person',login:'ann',account:1} as GoalActor,{key:'speed',repo}) as GoalFlow;

 expect(f.tasks).toHaveLength(21);
 expect([f.tasks_more,f.drafts_more,f.links_more,f.waits_more,f.holds_more]).toEqual([0,0,0,0,0]);
 expect(f.waits).toHaveLength(1);
 expect([f.waits[0]!.holds.length,f.waits[0]!.holds_more]).toEqual([20,1]);
 expect(f.holds).toHaveLength(1);
 expect([f.holds[0]!.tasks.length,f.holds[0]!.tasks_more]).toEqual([20,1]);
 // Nothing at the top level is cut: only the nested cuts make it truncated.
 expect(f.truncated).toBe(true);

 const last=f.tasks[20]!;
 expect(f.waits[0]!.holds).not.toContain(last.ref);
 expect(f.holds[0]!.tasks).not.toContain(last.ref);
 const g=taskGates(f,last);
 expect(g.waits.map(w=>w.ref)).toEqual([`time:${FUTURE}`]);
 expect(g.holds.map(h=>h.ref)).toEqual([f.holds[0]!.ref]);
 expect(g.unsure).toEqual([]);
 expect(waitCutLine(f.waits[0]!)).toBe('It holds 1 more task not listed with it.');
 expect(holdCutLine(f.holds[0]!)).toBe('It stands on 1 more task on #40 not listed with it; every traced task on #40 shows it.');
 const notes=limitNotes(f);
 expect(notes).toEqual([
  'A time gate holds 1 more task not listed with it: a task shows it where its own held-by names it, and says so where that cannot be told.',
  'The hold on #40 stands on 1 more task not listed with it: every traced task on #40 shows it.',
 ]);
 expect(notes).not.toContain('The hub says part of this flow was left out.');
});

// ---- The board on flows as the hub may send them ------------------------------------------------------------------

const flow=(o:Partial<GoalFlow>={}):GoalFlow=>({v:1,goal:{key:'k',repo,ref:'goal:k',criteria_revision:1},at:1,tasks:[],tasks_more:0,drafts:[],drafts_more:0,
 links:[],links_more:0,criteria_past:{revisions:0,asked:0,more:0},waits:[],waits_more:0,holds:[],holds_more:0,totals:{} as GoalFlow['totals'],truncated:true,...o});
const q=(n:number,holds:string[],holds_more:number):FlowWait=>({ref:`question:${n}`,kind:'question',holds,holds_more,next_action:'answer',responsible:null,until:null});
const hold=(n:number,tasks:string[],tasks_more:number):FlowSourceHold=>({ref:`hold:${repo}#${n}`,source:`item:${repo}#${n}`,tasks,tasks_more,stops:'draft_and_new_work',
 gates_task_start:false,conditions:[],conditions_more:0,release:null});
type T=Pick<FlowTask,'ref'|'blocked_by'|'source'>;
const task=(id:number,refs:string[],more:number,item:number|null):T=>({ref:`task:${id}`,blocked_by:{refs,more},
 source:{ref:item===null?null:`item:${repo}#${item}`,kind:'issue',number:item,item_state:'open',item_merged:null,blocked_by:{refs:[],more:0}}});

test('a task no cut list names: held by what its own held-by names, warned where its held-by is cut too, silent where it is whole',()=>{
 const f=flow({waits:[q(1,['task:1'],4),q(2,['task:1'],0)]});
 // Its held-by names question 1: shown, with the cut said; no warning.
 expect(taskGates(f,task(9,['question:1'],0,null))).toEqual({waits:[f.waits[0]],holds:[],unsure:[]});
 // Its held-by is whole and does not name it: question 1 does not hold it.
 expect(taskGates(f,task(9,['task:3'],0,null)).unsure).toEqual([]);
 // Its held-by is cut too: question 1 may hold it (question 2 lists all it holds, so it does not).
 expect(taskGates(f,task(9,['task:3'],5,null))).toEqual({waits:[],holds:[],
  unsure:["Question 1 lists only part of the tasks it holds, and this task's own held-by list is cut too: it may hold this task."]});
 // Many such waits: at most CUT_NAMED named, the rest counted.
 const many=flow({waits:Array.from({length:CUT_NAMED+2},(_,i)=>q(10+i,['task:1'],1))});
 expect(taskGates(many,task(9,[],1,null)).unsure).toEqual(
  ["Question 10, Question 11, Question 12 and 2 more waits list only part of the tasks they hold, and this task's own held-by list is cut too: they may hold this task."]);
});

test('source holds: every task on a held item shows the hold, whatever its list; an item not sent among held_more is said to be possibly held',()=>{
 const f=flow({holds:[hold(40,['task:1'],3)],holds_more:2});
 // Case aside: the hub writes the hold's source lower-case.
 const on={...task(21,[],0,40),source:{...task(21,[],0,40).source,ref:'item:Octo/Lab#40'}};
 expect(taskGates(f,on)).toEqual({waits:[],holds:[f.holds[0]],unsure:[]});
 expect(taskGates(f,task(22,[],0,41)).unsure).toEqual(['Its item may be held on the hub too: 2 more held items were not sent.']);
 // No source item, or the project as a whole: nothing to hold.
 expect(taskGates(f,task(23,[],0,null)).unsure).toEqual([]);
 expect(taskGates(f,task(24,[],0,0)).unsure).toEqual([]);
 // Every held item sent: no warning.
 expect(taskGates(flow({holds:[hold(40,['task:1'],0)]}),task(22,[],0,41)).unsure).toEqual([]);
});

test('the limit notes name at most CUT_NAMED cut waits and holds and count the rest; an older hub with none says nothing of them',()=>{
 const f=flow({waits:[q(1,[],0),...Array.from({length:CUT_NAMED+1},(_,i)=>q(10+i,['task:1'],i+1))],
  holds:Array.from({length:CUT_NAMED+2},(_,i)=>hold(40+i,['task:1'],1))});
 expect(cutNotes(f)).toEqual([
  'Question 10 holds 1 more task not listed with it: a task shows it where its own held-by names it, and says so where that cannot be told.',
  'Question 11 holds 2 more tasks not listed with it: a task shows it where its own held-by names it, and says so where that cannot be told.',
  'Question 12 holds 3 more tasks not listed with it: a task shows it where its own held-by names it, and says so where that cannot be told.',
  '1 more wait also holds more tasks than it lists.',
  'The hold on #40 stands on 1 more task not listed with it: every traced task on #40 shows it.',
  'The hold on #41 stands on 1 more task not listed with it: every traced task on #41 shows it.',
  'The hold on #42 stands on 1 more task not listed with it: every traced task on #42 shows it.',
  '2 more holds also stand on more tasks than they list.',
 ]);
 const {waits:_w,holds:_h,waits_more:_a,holds_more:_b,...older}=flow();
 expect(cutNotes(older as GoalFlow)).toEqual([]);
 expect(taskGates(older as GoalFlow,task(1,[],3,40))).toEqual({waits:[],holds:[],unsure:[]});
});

test('the generic "No visible hold" line is not shown beside a wait or a source hold; a named held-by always is',()=>{
 const w=q(1,['task:9'],0),h=hold(40,['task:9'],0),none={waits:[],holds:[]};
 const live={state:'open' as const,blocked_by:{refs:[],more:0}};
 expect(showHoldLine(live,none)).toBe(true);
 expect(showHoldLine(live,{waits:[w],holds:[]})).toBe(false);
 expect(showHoldLine(live,{waits:[],holds:[h]})).toBe(false);
 expect(showHoldLine({state:'open',blocked_by:{refs:['question:1'],more:0}},{waits:[w],holds:[h]})).toBe(true);
 expect(showHoldLine({state:'done',blocked_by:{refs:[],more:0}},none)).toBe(false);
 // The cap fixture's 21st task, by its gates: held by the time gate, so its line names it.
 const f=flow({waits:[q(300,['task:1'],1)],holds:[hold(40,['task:1'],1)]}),t=task(21,['question:300'],0,40);
 expect(showHoldLine({...t,state:'open'},taskGates(f,t))).toBe(true);
});
