import {expect,test} from 'bun:test';
import * as flow from '../../board/src/goal-flow';
import {reportDigest} from './context';
import {buildGoalFlow,type FlowTaskRow} from './goal-flow-model';
import {goalLedger} from './goals';
import {goalService,type GoalActor,type GoalViewerAuthority} from './goal-service';
import {Rdb} from './rdb';
import {store} from './store';

// Project-wide work (task.number 0) through the real service, private graph and board helpers: the graph never gives an
// edge to item #0 (graph.ts drops it), so the flow reads the scoped task's own number. Such a task is internal: nothing on
// GitHub by design, no pull request to merge or deliver. A task on an item whose edge is missing stays unknown.

const repo='octo/lab',by={token:'lead',scope:'lead'};
const ann:GoalActor={kind:'person',login:'ann',account:1};
const authority:GoalViewerAuthority={operator:()=>false,prepare:async()=>{},maintains:()=>true,unsure:()=>false};

test('project-wide design and fix tasks are internal through the real service and board: source internal, merge and delivery do not apply',async()=>{
 const db=new Rdb(),s=store(db,()=>5000),ledger=goalLedger(s);
 const svc=goalService({store:s,ledger,viewers:authority,now:()=>5000});
 const task=(role:string)=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role,title:'t',state:'open',created_at:1}).id as number;
 const design=task('design'),fix=task('fix');
 db.insert('attempt',{task:fix,n:1,node:'p1',account:1,login:'ann',assigned_at:10,ended_at:20,outcome:'done'});
 db.update('task',{id:fix},{state:'done',attempts:1,output:'report'});
 ledger.create({key:'wide',repo,title:'wide',criteria:['fast'],budget:20,next:'Go'},by);
 ledger.update({key:'wide',revision:ledger.told('wide').revision,link:[design,fix],
  evidence:[{criterion:0,task:fix,reason:'r',attempt:1,sha256:reportDigest('report')}]},by);
 const f=await svc.goalFlow(ann,{key:'wide',repo});
 expect(f.tasks.map(t=>t.id)).toEqual([design,fix]);
 for(const t of f.tasks){
  expect(t).toMatchObject({source:{kind:'internal',ref:null,number:null,blocked_by:{refs:[],more:0}},merge:{state:'not_applicable'},delivery:{state:'not_applicable'}});
  const steps=flow.taskSteps(t,f);
  expect(steps.find(x=>x.key==='source')).toMatchObject({text:'The project as a whole: nothing on GitHub by design',phase:'past'});
  expect(steps.find(x=>x.key==='merge')!.text).toBe('No pull request, by design (project-wide or report-only work)');
  expect(steps.find(x=>x.key==='delivery')).toMatchObject({phase:'na'});
 }
 // The graph named no item #0: nothing of it is sent.
 expect(JSON.stringify(f)).not.toMatch(/#0\b/);
});

test('a task on an item with no part-of edge stays unknown; only number 0 is internal',()=>{
 const row=(id:number,number:number):FlowTaskRow=>({id,repo,number,kind:'issue',role:'fix',writes:true,state:'open',origin:'lead',priority:0,failures:0,
  created_at:1000,ended_at:null,pull_url:null,published_at:null,merged_at:null,closed_at:null,verdict:null,stale_at:null,findings:true});
 const tasks=[row(1,9),row(2,0)];
 const f=buildGoalFlow({goal:{key:'speed',repo,criteria_revision:1,criteria:0},at:9999,linked:[1,2],tasks:new Map(tasks.map(t=>[t.id,t])),retired:new Set(),
  graph:{edges:[],open:new Map(),held_by:new Map()},attempts:new Map(),plans:new Map(),items:new Map(),findings:new Map(),merged:new Map(),drafts:new Map(),shipped:()=>null});
 expect(f.tasks.map(t=>[t.id,t.source.kind,t.merge.state,t.delivery.state])).toEqual([[1,'unknown','unknown','not_recorded'],[2,'internal','not_applicable','not_applicable']]);
});
