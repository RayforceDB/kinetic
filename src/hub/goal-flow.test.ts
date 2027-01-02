import {expect,test} from 'bun:test';
import {Rdb} from './rdb';
import {store} from './store';
import {graph} from './graph';
import {goalFlow,type FlowGraphBatch,type GoalFlow} from './goal-flow';
import {buildGoalFlow,costOf,flowRefs,pullNumber,stageOf,type FlowGraphEdge,type FlowInput,type FlowTaskRow} from './goal-flow-model';

// The goal flow (goal-flow-contract.ts): a projection of the work graph (graph.ts) for one goal, from source to delivery.
// The model (goal-flow-model.ts) takes its topology from a graph slice alone and keeps to the goal's scope; the adapter
// (goal-flow.ts) gets that slice from an injected batch read and reads only in-scope vertex attributes. Synthetic fixtures.

const repo='octo/lab';
const row=(o:Partial<FlowTaskRow>&{id:number}):FlowTaskRow=>({repo,number:7,kind:'issue',role:'fix',writes:true,state:'open',origin:'lead',
 priority:0,failures:0,created_at:1000,ended_at:null,pull_url:null,published_at:null,merged_at:null,closed_at:null,verdict:null,stale_at:null,
 findings:true,...o});
const edge=(from:string,kind:string,to:string,derived=true):FlowGraphEdge=>({from,to,kind,derived});
/** Each task part-of item #7 unless edges say otherwise: the graph's derived edge for a task on an item. */
const input=(tasks:FlowTaskRow[],o:Partial<FlowInput>&{edges?:FlowGraphEdge[]}={}):FlowInput=>{
 const {edges,...rest}=o;
 return {goal:{key:'speed',repo,criteria_revision:3,criteria:2},at:9999,linked:tasks.map(t=>t.id),tasks:new Map(tasks.map(t=>[t.id,t])),retired:new Set(),
  graph:{edges:edges??tasks.map(t=>edge(`task:${t.id}`,'part-of',`item:${repo}#7`)),open:new Map(),held_by:new Map()},
  attempts:new Map(),plans:new Map(),items:new Map(),findings:new Map(),merged:new Map(),drafts:new Map(),shipped:()=>null,...rest};
};
const one=(f:GoalFlow,id:number)=>f.tasks.find(t=>t.id===id)!;
/** Every key of a value, however deep. */
const keysOf=(v:unknown,into=new Set<string>()):Set<string>=>{if(Array.isArray(v))v.forEach(x=>keysOf(x,into));else if(v&&typeof v==='object')for(const [k,x] of Object.entries(v)){into.add(k);keysOf(x,into)}return into};
const attempt=(n:number)=>({n,assigned_at:100*n,ended_at:100*n+50,outcome:'done',input_tokens:0,output_tokens:0,cost_usd:0,checkout_failed_at:null});

test('refs: criterion refs carry the criteria revision; stages come from the role; pull numbers only on the goal\'s repository',()=>{
 expect([flowRefs.goal('speed'),flowRefs.criterion('speed',4,1),flowRefs.attempt(12,3),flowRefs.task(12),flowRefs.revision(9,2),flowRefs.item('Octo/Lab',7)])
  .toEqual(['goal:speed','criterion:speed/4/1','attempt:12/3','task:12','revision:9/2','item:octo/lab#7']);
 expect([stageOf('fix',true),stageOf('design',false),stageOf('triage',false),stageOf('review',false),stageOf('requirements-review',false),
  stageOf('verify',false),stageOf('audit',false),stageOf('retro',false),stageOf('measure',false)])
  .toEqual(['execution','plan','plan','review','review','verification','audit','retro','other']);
 expect(pullNumber('https://github.com/Octo/Lab/pull/12',repo)).toBe(12);
 expect(pullNumber('https://github.com/octo/other/pull/12',repo)).toBeNull();
 expect(pullNumber('https://example.com/octo/lab/pull/12',repo)).toBeNull();
});

test('cost: 0 is unreported, never $0; out of bounds or not finite is unreported; totals are lower bounds that count what is missing',()=>{
 expect(costOf(0)).toEqual({usd:null,state:'unreported'});
 expect(costOf(Number.NaN)).toEqual({usd:null,state:'unreported'});
 expect(costOf(-1)).toEqual({usd:null,state:'unreported'});
 expect(costOf(1e9)).toEqual({usd:null,state:'unreported'});
 expect(costOf(0.1234567)).toEqual({usd:0.123457,state:'reported'});
 const f=buildGoalFlow(input([row({id:1,state:'done',failures:1})],{attempts:new Map([[1,[
  {n:2,assigned_at:3000,ended_at:3500,outcome:'done',input_tokens:10,output_tokens:20,cost_usd:0.5,checkout_failed_at:null},
  {n:1,assigned_at:1500,ended_at:2000,outcome:'failed',input_tokens:5,output_tokens:5,cost_usd:0,checkout_failed_at:null},
  {n:3,assigned_at:4000,ended_at:3000,outcome:'lost',input_tokens:0,output_tokens:0,cost_usd:0.25,checkout_failed_at:3900}]]])}));
 const a=one(f,1).attempts;
 expect(a.list.map(x=>[x.ref,x.retry,x.outcome,x.duration_ms,x.cost.usd,x.checkout_failed])).toEqual([
  ['attempt:1/1',0,'failed',500,null,false],['attempt:1/2',1,'done',500,0.5,false],['attempt:1/3',2,'lost',null,0.25,true]]);
 expect(a).toMatchObject({total:3,retries:2,failures:1,more:0,cost:{usd:0.75,reported:2,unreported:1},time:{ms:1000,known:2,running:0,unknown:1}});
 expect(one(f,1).queue).toMatchObject({created_at:1000,first_started_at:1500,wait_ms:500});
 expect(f.totals).toMatchObject({attempts:3,retries:2,cost:{usd:0.75,reported:2,unreported:1}});
});

test('a running attempt has no duration; attempts past the limit are counted, the newest kept, and the flow says it was cut',()=>{
 const rows=Array.from({length:5},(_,i)=>({...attempt(i+1),ended_at:i===4?null:100*(i+1)+50,outcome:i===4?null:'yield'}));
 const f=buildGoalFlow(input([row({id:1,state:'assigned',created_at:0})],{attempts:new Map([[1,rows]]),limits:{attempts:2}}));
 expect(one(f,1).attempts.list.map(x=>[x.n,x.outcome,x.duration_ms])).toEqual([[4,'yield',50],[5,'running',null]]);
 expect(one(f,1).attempts).toMatchObject({total:5,more:3,time:{ms:200,known:4,running:1,unknown:0}});
 expect(f.truncated).toBe(true);
});

test('review outcomes: approval is a verdict of approve only; no new findings and no verdict are not approvals',()=>{
 const reads=(o:Partial<FlowTaskRow>&{id:number})=>row({role:'review',writes:false,state:'done',...o});
 const tasks=[reads({id:1,verdict:'approve'}),reads({id:2,verdict:'changes'}),reads({id:3,verdict:'comment'}),reads({id:4,verdict:'comment'}),
  reads({id:5,verdict:null}),reads({id:6,number:0,verdict:'comment',findings:false}),reads({id:7,verdict:'approve',stale_at:5000}),reads({id:8,state:'waiting'}),
  reads({id:9,state:'cancelled'}),reads({id:10,role:'verify',verdict:null})];
 const f=buildGoalFlow(input(tasks,{findings:new Map([[3,{reported:2,new:1}],[4,{reported:2,new:0}]]),
  edges:[...tasks.filter(t=>t.id!==6).map(t=>edge(`task:${t.id}`,'part-of',`item:${repo}#7`)),edge('task:10','reviews','revision:3/2')],
  drafts:new Map([[3,{id:3,repo,number:7,state:'open',pull_url:null,published_rev:null,pull:null,revisions_total:2,revisions:[],decisions_total:0,decisions:[]}]])}));
 expect(f.tasks.map(t=>t.review?.outcome)).toEqual(['approved','changes_requested','findings_reported','no_new_findings','no_verdict','commented','stale','pending','not_completed','no_verdict']);
 expect(one(f,4).review).toEqual({verdict:'comment',outcome:'no_new_findings',findings:{reported:2,new:0},target:null});
 expect(one(f,6)).toMatchObject({source:{kind:'internal',ref:null,number:null},review:{findings:null},merge:{state:'not_applicable'},delivery:{state:'not_applicable'}});
 expect(one(f,10)).toMatchObject({stage:'verification',review:{target:{ref:'revision:3/2',draft:3,revision:2}},draft:{id:3,revision:2,starts_from:null,in_published:false}});
 expect(f.totals.reviews).toMatchObject({approved:1,no_new_findings:1,no_verdict:2,commented:1});
});

test('topology is the slice\'s alone; out-of-scope vertices are neither named nor counted; gates only in explicit scope',()=>{
 const f=buildGoalFlow({...input([row({id:1,state:'done'}),row({id:2,role:'design',writes:false,state:'done'}),row({id:3})]),
  gates:new Set(['question:41']),
  graph:{edges:[
   edge('task:1','part-of',`item:${repo}#7`),edge('task:1','part-of','task:2'),edge('plan:5','produces','task:1'),
   edge('task:1','continues','revision:9/1'),edge('task:1','produces','revision:9/2'),edge('task:1','produces','revision:9/3'),
   edge('task:2','part-of',`item:${repo}#7`),
   // Out of scope: another repository's item, a task not linked, the lead's note, gates nobody put in scope.
   edge('item:octo/other#4','blocks','task:1',false),edge('task:77','part-of',`item:${repo}#7`),edge('note:3','about','task:1',false),
   edge('question:42','blocks','task:1'),edge('time:2027-02-01T00:00:00Z','blocks','task:1'),
   // In scope: a gate the caller named, a drawn blocker of the goal's repository, the draft's pull request.
   edge('question:41','blocks','task:1'),edge(`item:${repo}#8`,'blocks','task:1',false),
   edge(`item:${repo}#30`,'fixes',`item:${repo}#7`),edge('task:1','part-of',`item:${repo}#7`)],
   open:new Map([['question:41',true],['question:42',true],['time:2027-02-01T00:00:00Z',true]]),
   held_by:new Map([['task:1',['item:octo/other#4',`item:${repo}#8`,'task:77']]])},
  plans:new Map([[5,{repo,state:'opened',created_at:900,ended_at:950}]]),
  drafts:new Map([[9,{id:9,repo,number:7,state:'published',pull_url:'https://github.com/octo/lab/pull/30',published_rev:2,
   pull:{pull_url:'https://github.com/octo/lab/pull/30',published_at:1700,merged_at:null,closed_at:null,merged:null},
   revisions_total:3,revisions:[{n:3,attempt:2,refresh:0,created_at:3},{n:2,attempt:1,refresh:0,created_at:2},{n:1,attempt:1,refresh:1,created_at:1}],decisions_total:0,decisions:[]}]])});
 expect(one(f,1)).toMatchObject({ref:'task:1',parent:2,source:{ref:`item:${repo}#7`,kind:'issue',number:7},
  queue:{plan:{ref:'plan:5',id:5,state:'opened',created_at:900,ended_at:950}},
  draft:{id:9,revision:3,starts_from:1,in_published:false},merge:{state:'via_draft'},
  blocked_by:{refs:[`item:${repo}#8`,'question:41'],more:0}});
 // No edges: no source, no plan, no draft, whatever the attributes are.
 expect(one(f,3)).toMatchObject({source:{ref:null,kind:'unknown',number:null},queue:{plan:null},draft:null,parent:null,blocked_by:{refs:[],more:0}});
 expect(f.drafts).toEqual([expect.objectContaining({id:9,item:`item:${repo}#7`,merge:expect.objectContaining({state:'open',pull:30}),
  revisions:[{ref:'revision:9/1',n:1,task:null,attempt:1,refresh:true,created_at:1},{ref:'revision:9/2',n:2,task:1,attempt:1,refresh:false,created_at:2},
   {ref:'revision:9/3',n:3,task:1,attempt:2,refresh:false,created_at:3}]})]);
 expect(f.links).toContainEqual({from:`item:${repo}#8`,to:'task:1',kind:'blocks',drawn:true});
 expect(f.links).toContainEqual({from:'question:41',to:'task:1',kind:'blocks',drawn:false});
 expect(f.links.filter(l=>l.from==='task:1'&&l.kind==='part-of'&&l.to===`item:${repo}#7`)).toHaveLength(1);
 const text=JSON.stringify(f);
 for(const never of ['octo/other','task:77','note:3','question:42','time:'])expect(text).not.toContain(never);
 for(const k of ['hidden','excluded','links_hidden','other_repo','retired','not_found'])expect(keysOf(f).has(k)).toBe(false);
});

test('goal, criterion and attempt refs: this goal, its criteria at its criteria revision, attempts the hub has of its tasks',()=>{
 const f=buildGoalFlow({...input([row({id:1,state:'done'})]),attempts:new Map([[1,[attempt(1),attempt(2)]]]),gates:new Set(['time:2027-03-01']),
  graph:{open:new Map(),held_by:new Map(),edges:[
   edge('task:1','part-of',`item:${repo}#7`),
   edge('criterion:speed/3/0','part-of','goal:speed',false),edge('attempt:1/2','evidences','criterion:speed/3/0',false),edge('task:1','part-of','goal:speed',false),
   edge('time:2027-03-01','blocks','goal:speed',false),
   // Not this goal's: another goal, a criterion of an older revision or past its count, an attempt the hub does not have,
   // an attempt of a task that is not the goal's, a time nobody put in scope.
   edge('criterion:other/3/0','part-of','goal:other',false),edge('criterion:speed/2/0','part-of','goal:speed',false),
   edge('criterion:speed/3/5','part-of','goal:speed',false),edge('attempt:1/9','evidences','criterion:speed/3/0',false),
   edge('attempt:99/1','evidences','criterion:speed/3/0',false),edge('time:2027-04-01','blocks','goal:speed',false)]}});
 expect(f.goal).toEqual({key:'speed',repo,ref:'goal:speed',criteria_revision:3});
 expect(f.links).toEqual([{from:'task:1',to:`item:${repo}#7`,kind:'part-of',drawn:false},{from:'criterion:speed/3/0',to:'goal:speed',kind:'part-of',drawn:true},
  {from:'attempt:1/2',to:'criterion:speed/3/0',kind:'evidences',drawn:true},{from:'task:1',to:'goal:speed',kind:'part-of',drawn:true},
  {from:'time:2027-03-01',to:'goal:speed',kind:'blocks',drawn:true}]);
 expect(f).toMatchObject({links_more:0,truncated:false});
});

test('merge is not delivery: release notes naming an item are not a delivery, and nothing is counted delivered',()=>{
 const f=buildGoalFlow(input([
  row({id:1,state:'done',pull_url:'https://github.com/octo/lab/pull/20',published_at:2000,merged_at:3000,closed_at:3000}),
  row({id:2,state:'done',pull_url:'https://github.com/octo/lab/pull/21',published_at:2000,closed_at:2500}),
  row({id:3,state:'done',pull_url:'https://github.com/octo/lab/pull/22',published_at:2000}),
  row({id:5,state:'done'}),
  row({id:6,number:9,state:'done',pull_url:'https://github.com/octo/lab/pull/23',published_at:2000,merged_at:3000}),
 ],{merged:new Map([[1,{base:'main',default_branch:'main'}],[6,{base:'release',default_branch:'main'}]]),shipped:n=>n===7,
  edges:[1,2,3,5,6].map(id=>edge(`task:${id}`,'part-of',`item:${repo}#${id===6?9:7}`))}));
 expect(one(f,1).merge).toEqual({state:'merged',pull:20,published_at:2000,merged_at:3000,closed_at:null,base:'main',to_default:true});
 expect(one(f,1).delivery).toEqual({state:'named_in_release_notes'});
 expect(one(f,2)).toMatchObject({merge:{state:'closed_unmerged',pull:21},delivery:{state:'not_recorded'}});
 expect(one(f,3).merge.state).toBe('open');
 // A writer with no pull request of its own and no draft edge: not on record, never "unpublished".
 expect(one(f,5).merge.state).toBe('unknown');
 expect(one(f,6)).toMatchObject({merge:{state:'merged',base:'release',to_default:false},delivery:{state:'not_recorded'}});
 expect(f.totals).toMatchObject({merged:2,named_in_release_notes:1,delivered:null});
 expect(keysOf(f).has('via')).toBe(false);
 expect(JSON.stringify(f)).not.toContain('"recorded"');
});

test('linked tasks out of scope are absent, not counted; past the limit counts in-scope tasks only',()=>{
 const f=buildGoalFlow({...input([row({id:1}),row({id:2,repo:'octo/other'}),row({id:3}),row({id:4}),row({id:5})],{retired:new Set([3]),limits:{tasks:1}}),
  linked:[1,1,2,3,99,4,5]});
 expect(f.tasks.map(t=>t.id)).toEqual([1]);
 expect(f.tasks_more).toBe(2);
 expect(f.truncated).toBe(true);
 expect(JSON.stringify(f)).not.toContain('octo/other');
});

// ---- The store adapter, on a synthetic hub database and an injected synthetic batch ----

/** A batch read over a fixed edge list, as the graph's batch would answer: every edge with an end among the refs asked,
 * the open vertices, and held_by for the refs asked. calls: what it was asked, call by call. */
function batch(all:FlowGraphEdge[],open:Record<string,boolean>={},held:Record<string,string[]>={}):FlowGraphBatch&{calls:string[][]}{
 const calls:string[][]=[];
 return {calls,slice(refs){
  calls.push([...refs]);const s=new Set(refs);
  return {edges:all.filter(e=>s.has(e.from)||s.has(e.to)),open:new Map(Object.entries(open)),held_by:new Map(refs.filter(r=>held[r]).map(r=>[r,held[r]!]))};
 }};
}

function world(publisherAs:'in'|'retired'|'foreign'='in'){
 const db=new Rdb(),s=store(db,()=>50_000);
 const task=(o:Record<string,unknown>)=>db.insert('task',{repo,kind:'issue',number:7,ref:'main',role:'fix',title:'SECRET-TITLE',body:'SECRET-BODY',state:'open',
  created_at:1000,instructions:'SECRET-INSTRUCTIONS',why:'SECRET-WHY',...o}).id as number;
 const attempt=(t:number,n:number,o:Record<string,unknown>={})=>db.insert('attempt',{task:t,n,node:'SECRET-NODE',account:77,login:'secret-login',token:`SECRET-TOKEN-${t}-${n}`,
  assigned_at:1000+n*100,ended_at:1050+n*100,outcome:'done',reason:'SECRET-REASON',...o});
 const event=(type:string,subject:string,data:unknown)=>s.write(emit=>{emit(type,subject,data,false)});
 const design=task({role:'design',state:'done',verdict:'comment',output:'SECRET-REPORT design',ended_at:1300});
 const draft=db.insert('draft',{repo,number:7,base_ref:'main',state:'published',pull_url:'https://github.com/octo/lab/pull/30',published_rev:2,created_at:1400,updated_at:1400}).id as number;
 const fix=task({role:'fix',state:'done',draft,attempts:2,failures:1,output:'SECRET-REPORT fix',ended_at:2000});
 const review=task({role:'review',state:'done',draft,draft_rev:2,verdict:'approve',output:'SECRET-REPORT review'});
 const unlinked=task({role:'fix',state:'done',draft});
 const other=task({repo:'octo/other',number:1,role:'fix'});
 const internal=task({number:0,role:'audit',state:'done',verdict:'comment',origin:'lead'});
 const retired=task({role:'verify',state:'done'});
 event('task.opened',String(retired),{content_retired:true});
 const plan=db.insert('plan',{repo,number:7,role:'design',args:'{"instructions":"SECRET-PLAN"}',why:'SECRET-PLAN-WHY',by:'lead',created_at:900,state:'opened',task:design,ended_at:1000}).id as number;
 attempt(design,1);
 attempt(fix,1,{outcome:'failed',cost_usd:0});
 attempt(fix,2,{cost_usd:1.25,input_tokens:100,output_tokens:50});
 attempt(review,1,{cost_usd:0.5});
 attempt(internal,1,{cost_usd:0.1});
 attempt(retired,1,{cost_usd:9});
 db.insert('draft_revision',{draft,n:1,task:fix,attempt:2,patch:'SECRET-PATCH',files:'[]',created_at:1500,output:'"SECRET-OUT"'});
 db.insert('draft_revision',{draft,n:2,task:unlinked,attempt:1,patch:'SECRET-PATCH',files:'[]',created_at:1600});
 const publisher=task({repo:publisherAs==='foreign'?'octo/other':repo,role:'fix',state:'done',pull_url:'https://github.com/octo/lab/pull/30',published_at:1700,merged_at:1800});
 if(publisherAs==='retired')event('task.opened',String(publisher),{content_retired:true});
 db.update('draft',{id:draft},{pull_task:publisher});
 event('result.merged',String(publisher),{task:String(publisher),repo,number:30,url:'https://github.com/octo/lab/pull/30',base:'main',default_branch:'main'});
 event('draft.decided',`${repo}#7`,{repo,number:7,draft,revision:2,choice:'publish',why:'SECRET-DECISION-WHY',by:{kind:'person',name:'secret-person'}});
 event('decision.recorded',`#${repo}/7`,{text:'SECRET-DECISION-TEXT',by:{kind:'person',login:'secret-person'},message:1});
 db.insert('item',{repo,number:7,kind:'issue',title:'SECRET-ITEM',labels:'[]',state:'closed',merged:0,draft:0,url:'https://github.com/octo/lab/issues/7',updated_at:1});
 const fid=db.insert('finding',{repo,key:'k',severity:'low',title:'SECRET-FINDING',state:'open',reports:1,first_task:design,last_task:design,created_at:1,updated_at:1}).id;
 db.insert('finding_report',{finding:fid,task:design,at:1});
 const item=`item:${repo}#7`,rev=(n:number)=>`revision:${draft}/${n}`;
 // The edges graph.ts derives for these rows (and two it would have drawn), as its batch would give them.
 const g=batch([
  edge(`task:${design}`,'part-of',item),edge(`plan:${plan}`,'produces',`task:${design}`),edge(`plan:${plan}`,'part-of',item),
  edge(`task:${fix}`,'part-of',item),edge(`task:${fix}`,'produces',rev(1)),
  edge(`task:${review}`,'part-of',item),edge(`task:${review}`,'reviews',rev(2)),
  edge(`task:${unlinked}`,'part-of',item),edge(`task:${unlinked}`,'produces',rev(2)),
  edge(`task:${retired}`,'part-of',item),edge(`task:${publisher}`,'part-of',item),
  edge(`task:${other}`,'part-of','item:octo/other#1'),
  edge(`item:${repo}#30`,'fixes',item),
  edge(`item:${repo}#5`,'blocks',`task:${fix}`,false),edge('item:octo/other#9','blocks',`task:${review}`,false),
  edge('question:77','blocks',item),edge('question:78','blocks',item),
  edge('criterion:speed/4/0','part-of','goal:speed',false),edge('criterion:speed/3/0','part-of','goal:speed',false)],
  {'question:77':true,'question:78':true},
  {[`task:${fix}`]:[`item:${repo}#5`],[`task:${review}`]:['item:octo/other#9'],[item]:['question:77','question:78']});
 return {db,s,g,design,draft,fix,review,unlinked,other,internal,retired,publisher,plan};
}
const goalOf=(w:ReturnType<typeof world>)=>({key:'speed',repo,tasks:[w.design,w.fix,w.review,w.other,w.internal,w.retired,12345],criteria_revision:4,criteria:1,gates:['question:77']});

test('goalFlow asks the injected batch at most twice, each in-scope ref once (a source item with its hold), and never about out-of-scope vertices',()=>{
 const w=world();
 goalFlow(w.s,goalOf(w),{graph:w.g});
 expect(w.g.calls).toEqual([[`task:${w.design}`,`task:${w.fix}`,`task:${w.review}`,`task:${w.internal}`,'goal:speed','criterion:speed/4/0'],[`item:${repo}#7`,`hold:${repo}#7`]]);
 const asked=w.g.calls.flat();
 expect(new Set(asked).size).toBe(asked.length);
 for(const never of [`task:${w.other}`,`task:${w.retired}`,`task:${w.unlinked}`,`item:${repo}#0`,'item:octo/other#1'])expect(asked).not.toContain(never);
});

test('goalFlow projects a goal from plan through a draft\'s rounds and reviews to its merge, and leaks no text, link, secret or out-of-scope count',()=>{
 const w=world();
 const f=goalFlow(w.s,goalOf(w),{graph:w.g});
 expect(f).toMatchObject({v:1,goal:{key:'speed',repo,ref:'goal:speed',criteria_revision:4},at:50_000,tasks_more:0,truncated:false});
 expect(f.tasks.map(t=>[t.ref,t.stage])).toEqual([[`task:${w.design}`,'plan'],[`task:${w.fix}`,'execution'],[`task:${w.review}`,'review'],[`task:${w.internal}`,'audit']]);
 expect(one(f,w.design)).toMatchObject({source:{ref:`item:${repo}#7`,kind:'issue',number:7,item_state:'closed',item_merged:null,blocked_by:{refs:['question:77'],more:0}},
  queue:{plan:{ref:`plan:${w.plan}`,state:'opened',created_at:900,ended_at:1000},first_started_at:1100,wait_ms:100},
  review:{verdict:'comment',outcome:'findings_reported',findings:{reported:1,new:1}},merge:{state:'not_applicable'}});
 expect(one(f,w.fix)).toMatchObject({draft:{id:w.draft,revision:1,starts_from:null,in_published:true},merge:{state:'via_draft'},delivery:{state:'via_draft'},
  attempts:{total:2,retries:1,failures:1,cost:{usd:1.25,reported:1,unreported:1}},blocked_by:{refs:[`item:${repo}#5`],more:0}});
 // Held only by another repository's item: nothing named, nothing counted.
 expect(one(f,w.review)).toMatchObject({review:{verdict:'approve',outcome:'approved',target:{ref:`revision:${w.draft}/2`,draft:w.draft,revision:2}},blocked_by:{refs:[],more:0}});
 expect(one(f,w.internal)).toMatchObject({source:{kind:'internal',ref:null},review:{outcome:'commented',findings:null},merge:{state:'not_applicable'}});
 expect(f.drafts).toHaveLength(1);
 expect(f.drafts[0]).toMatchObject({id:w.draft,item:`item:${repo}#7`,number:7,state:'published',revisions_total:2,published_revision:2,
  merge:{state:'merged',pull:30,published_at:1700,merged_at:1800,base:'main',to_default:true},delivery:{state:'not_recorded'}});
 expect(f.drafts[0]!.revisions.map(r=>[r.ref,r.task])).toEqual([[`revision:${w.draft}/1`,w.fix],[`revision:${w.draft}/2`,null]]);
 expect(f.drafts[0]!.decisions.map(d=>[d.kind,d.choice,d.revision,d.by]).sort()).toEqual([['draft','publish',2,'person'],['room',null,null,'person']]);
 expect(f.links).toContainEqual({from:`item:${repo}#30`,to:`item:${repo}#7`,kind:'fixes',drawn:false});
 expect(f.links).toContainEqual({from:'criterion:speed/4/0',to:'goal:speed',kind:'part-of',drawn:true});
 // The retired task's attempt ($9) is in no total.
 expect(f.totals).toMatchObject({tasks:4,attempts:5,retries:1,merged:1,named_in_release_notes:0,delivered:null,cost:{usd:1.85,reported:3,unreported:2}});

 const text=JSON.stringify(f);
 for(const secret of ['SECRET','secret','https://','github.com','octo/other','question:78','criterion:speed/3/'])expect(text).not.toContain(secret);
 const keys=keysOf(f);
 for(const k of ['node','login','account','token','reason','url','pull_url','title','body','report','instructions','why','note','text','patch','detail','sha256',
  'hidden','excluded','links_hidden','other_repo','retired','not_found'])expect([k,keys.has(k)]).toEqual([k,false]);
 // Task ids named anywhere are the in-scope ones only.
 const named=new Set([...text.matchAll(/task:(\d+)/g)].map(m=>Number(m[1])));
 for(const t of f.tasks)named.add(t.id);
 for(const d of f.drafts)for(const r of d.revisions)if(r.task!==null)named.add(r.task);
 expect([...named].sort()).toEqual([w.design,w.fix,w.review,w.internal].sort());
});

test('a draft\'s publishing task retired or on another repository: none of its attributes are read, and the merge is unknown',()=>{
 for(const as of ['retired','foreign'] as const){
  const w=world(as);
  const d=goalFlow(w.s,goalOf(w),{graph:w.g}).drafts[0]!;
  expect([as,d.merge]).toEqual([as,{state:'unknown',pull:30,published_at:null,merged_at:null,closed_at:null,base:null,to_default:null}]);
  expect(d.delivery.state).toBe('not_recorded');
 }
});

test('goalFlow with no tasks asks only about the goal and its criteria, writes nothing, and keeps their edges to the goal\'s scope',()=>{
 const db=new Rdb(),s=store(db,()=>1),g=batch([edge('criterion:empty/1/0','part-of','goal:empty',false),
  edge("criterion:empty/1/1","part-of","goal:empty",false),edge('criterion:other/1/0','part-of','goal:empty',false),edge('criterion:empty/0/0','part-of','goal:empty',false)]);
 const before=db.count('event',{});
 const f=goalFlow(s,{key:'empty',repo,tasks:[],criteria_revision:1,criteria:1},{graph:g});
 expect(g.calls).toEqual([['goal:empty','criterion:empty/1/0']]);
 expect(f).toMatchObject({tasks:[],drafts:[],truncated:false,totals:{tasks:0,attempts:0,cost:{usd:0,reported:0,unreported:0}},
  links:[{from:'criterion:empty/1/0',to:'goal:empty',kind:'part-of',drawn:true}],links_more:0});
 expect(db.count('event',{})).toBe(before);
});

test('Kinetic\'s own repository: a merged item named in this hub\'s release notes is named_in_release_notes, not delivered',()=>{
 const db=new Rdb(),s=store(db,()=>1),own='RayforceDB/kinetic';
 const task=(number:number,pull:number)=>db.insert('task',{repo:own,kind:'issue',number,ref:'main',role:'fix',title:'t',state:'done',created_at:1,
  pull_url:`https://github.com/${own}/pull/${pull}`,merged_at:2000}).id as number;
 // #544 is named in a released section of the notes this hub carries; an issue number no release could name is not.
 const shippedTask=task(544,5),pending=task(999_999_999,6);
 const g=batch([edge(`task:${shippedTask}`,'part-of','item:rayforcedb/kinetic#544'),edge(`task:${pending}`,'part-of','item:rayforcedb/kinetic#999999999')]);
 const f=goalFlow(s,{key:'own',repo:own,tasks:[shippedTask,pending],criteria_revision:1},{graph:g});
 expect(one(f,pending)).toMatchObject({merge:{state:'merged',pull:6},delivery:{state:'not_recorded'}});
 expect(one(f,shippedTask)).toMatchObject({merge:{state:'merged',pull:5},delivery:{state:'named_in_release_notes'}});
 expect(f.totals).toMatchObject({merged:2,named_in_release_notes:1,delivered:null});
});

test('graph.ts derives the edge kinds and refs the projection reads (what its batch is to return)',()=>{
 const db=new Rdb(),s=store(db,()=>1);
 const t=(o:Record<string,unknown>)=>db.insert('task',{repo,kind:'issue',number:7,ref:'main',role:'fix',title:'t',state:'done',created_at:1,...o}).id as number;
 const d=db.insert('draft',{repo,number:7,base_ref:'main',state:'published',pull_url:`https://github.com/${repo}/pull/30`,created_at:1,updated_at:1}).id as number;
 const writer=t({draft:d}),reader=t({role:'review',draft:d,draft_rev:1}),child=t({parent:writer});
 db.insert('draft_revision',{draft:d,n:1,task:writer,attempt:1,patch:'',files:'[]',created_at:1});
 const p=db.insert('plan',{repo,number:7,role:'fix',args:'{}',why:'w',by:'lead',created_at:1,state:'opened',task:writer}).id as number;
 const kg=graph(s),seen=(ref:string)=>kg.around(ref,1).edges.map(e=>`${e.from} ${e.kind} ${e.to}`);
 expect(seen(`task:${writer}`)).toEqual(expect.arrayContaining([`task:${writer} part-of item:${repo}#7`,`task:${writer} produces revision:${d}/1`,
  `plan:${p} produces task:${writer}`,`task:${child} part-of task:${writer}`]));
 expect(seen(`task:${reader}`)).toContain(`task:${reader} reviews revision:${d}/1`);
 expect(seen(`item:${repo}#7`)).toContain(`item:${repo}#30 fixes item:${repo}#7`);
});

// ---- Regressions (independent review) ----

test('regression: the draft\'s publishing task, linked, is via_draft, and its pull request is counted once',()=>{
 const db=new Rdb(),s=store(db,()=>1);
 const d=db.insert('draft',{repo,number:7,base_ref:'main',state:'published',pull_url:`https://github.com/${repo}/pull/30`,published_rev:1,created_at:1,updated_at:1}).id as number;
 // publish.ts savePull: the task whose revision is published gets the pull request, and the draft names it as its pull_task.
 const writer=db.insert('task',{repo,kind:'issue',number:7,ref:'main',role:'fix',title:'t',state:'done',created_at:1,draft:d,
  pull_url:`https://github.com/${repo}/pull/30`,published_at:5,merged_at:9}).id as number;
 db.update('draft',{id:d},{pull_task:writer});
 db.insert('draft_revision',{draft:d,n:1,task:writer,attempt:1,patch:'',files:'[]',created_at:2});
 const f=goalFlow(s,{key:'speed',repo,tasks:[writer],criteria_revision:1,criteria:0},{graph:batch([
  edge(`task:${writer}`,'part-of',`item:${repo}#7`),edge(`task:${writer}`,'produces',`revision:${d}/1`),edge(`item:${repo}#30`,'fixes',`item:${repo}#7`)])});
 expect(one(f,writer)).toMatchObject({merge:{state:'via_draft'},delivery:{state:'via_draft'}});
 expect(f.drafts[0]!.merge).toMatchObject({state:'merged',pull:30});
 expect(f.totals.merged).toBe(1);
 // A task naming the draft's pull request without a draft edge still counts with the draft's merge once, by number.
 const g=buildGoalFlow(input([row({id:1,state:'done',pull_url:`https://github.com/${repo}/pull/30`,merged_at:9}),row({id:2,state:'done'})],{
  edges:[edge('task:1','part-of',`item:${repo}#7`),edge('task:2','part-of',`item:${repo}#7`),edge('task:2','produces','revision:4/1'),edge(`item:${repo}#30`,'fixes',`item:${repo}#7`)],
  drafts:new Map([[4,{id:4,repo,number:7,state:'published',pull_url:`https://github.com/${repo}/pull/30`,published_rev:1,
   pull:{pull_url:`https://github.com/${repo}/pull/30`,published_at:5,merged_at:9,closed_at:null,merged:null},revisions_total:1,revisions:[],decisions_total:0,decisions:[]}]])}));
 expect([one(g,1).merge.state,g.drafts[0]!.merge.state,g.totals.merged]).toEqual(['merged','merged',1]);
});

test('regression: more drafts than the list holds are all read; the model alone caps them, and no task is falsely unpublished',()=>{
 const db=new Rdb(),s=store(db,()=>1),n=52,tasks:number[]=[],edges:FlowGraphEdge[]=[];
 for(let i=0;i<n;i++){
  const d=db.insert('draft',{repo,number:100+i,base_ref:'main',state:'open',created_at:1,updated_at:1}).id as number;
  const t=db.insert('task',{repo,kind:'issue',number:100+i,ref:'main',role:'fix',title:'t',state:'done',created_at:1,draft:d}).id as number;
  db.insert('draft_revision',{draft:d,n:1,task:t,attempt:1,patch:'',files:'[]',created_at:2});
  tasks.push(t);edges.push(edge(`task:${t}`,'part-of',`item:${repo}#${100+i}`),edge(`task:${t}`,'produces',`revision:${d}/1`));
 }
 // Each table the drafts need is read once, not per draft.
 const reads=new Map<string,number>(),find=db.find.bind(db);
 db.find=((table:string,...rest:unknown[])=>{reads.set(table,(reads.get(table)??0)+1);return (find as any)(table,...rest)}) as typeof db.find;
 const f=goalFlow(s,{key:'speed',repo,tasks,criteria_revision:1,criteria:0},{graph:batch(edges)});
 expect([f.drafts.length,f.drafts_more,f.truncated]).toEqual([50,2,true]);
 expect(f.tasks.every(t=>t.draft!==null&&t.merge.state==='via_draft')).toBe(true);
 expect(f.tasks.some(t=>t.merge.state==='unpublished')).toBe(false);
 expect([reads.get('draft'),reads.get('draft_revision')]).toEqual([1,1]);
});

test('regression: a correction writer on a pull request, with no pull_url of its own, is unknown, not unpublished',()=>{
 const f=buildGoalFlow(input([row({id:1,number:12,kind:'pr',state:'done'})],{edges:[edge('task:1','part-of',`item:${repo}#12`)],
  items:new Map([[12,{kind:'pr',state:'open',merged:0}]])}));
 expect(one(f,1)).toMatchObject({source:{kind:'pr',number:12},merge:{state:'unknown',pull:null},delivery:{state:'not_recorded'}});
});

test('regression: duplicate edges are one, drawn if any copy was; the derived edge wins when picking a task\'s item, parent and revision',()=>{
 const f=buildGoalFlow({...input([row({id:1,state:'done'}),row({id:2,writes:false,role:'design'}),row({id:3,writes:false,role:'design'})]),
  graph:{open:new Map(),held_by:new Map(),edges:[
   // Drawn ones listed first: an unrelated item, parent and revision someone drew.
   edge('task:1','part-of',`item:${repo}#9`,false),edge('task:1','part-of','task:2',false),edge('task:1','produces','revision:5/9',false),
   edge('task:1','part-of',`item:${repo}#7`),edge('task:1','part-of','task:3'),edge('task:1','produces','revision:4/1'),
   // The same edge derived and drawn.
   edge('task:1','part-of',`item:${repo}#7`,false),edge('task:1','part-of',`item:${repo}#7`)]},
  drafts:new Map([[4,{id:4,repo,number:7,state:'open',pull_url:null,published_rev:null,pull:null,revisions_total:1,revisions:[],decisions_total:0,decisions:[]}],
   [5,{id:5,repo,number:9,state:'open',pull_url:null,published_rev:null,pull:null,revisions_total:9,revisions:[],decisions_total:0,decisions:[]}]])});
 expect(one(f,1)).toMatchObject({source:{ref:`item:${repo}#7`,number:7},parent:3,draft:{id:4,revision:1}});
 expect(f.links.filter(l=>l.from==='task:1'&&l.to===`item:${repo}#7`)).toEqual([{from:'task:1',to:`item:${repo}#7`,kind:'part-of',drawn:true}]);
 expect(f.links).toContainEqual({from:'task:1',to:`item:${repo}#9`,kind:'part-of',drawn:true});
});

test('regression: an empty blocked_by is no visible blocker, with no hint of a hidden one',()=>{
 const f=buildGoalFlow({...input([row({id:1})]),graph:{edges:[edge('task:1','part-of',`item:${repo}#7`),edge('item:octo/other#2','blocks','task:1',false)],
  open:new Map([['item:octo/other#2',true]]),held_by:new Map([['task:1',['item:octo/other#2']]])}});
 expect(one(f,1).blocked_by).toEqual({refs:[],more:0});
 const keys=keysOf(f);
 for(const k of ['hidden','held','blocked','clear','ready'])expect(keys.has(k)).toBe(false);
 expect(JSON.stringify(f)).not.toContain('octo/other');
});

// ---- Reads: scope first, batched, limited ----

/** Every read of db, in order: table, the where's keys and values, the columns. */
function spy(db:Rdb){
 const log:{how:'find'|'get'|'count',table:string,where:Record<string,any>,cols:string[]|undefined}[]=[];
 for(const how of ['find','get','count'] as const){
  const was=(db as any)[how].bind(db);
  (db as any)[how]=(table:string,where:Record<string,any>={},o:{cols?:string[]}={})=>{log.push({how,table,where,cols:o?.cols});return was(table,where,o)};
 }
 return log;
}
const idsIn=(w:Record<string,any>)=>w.id?.v??(typeof w.id==='number'?[w.id]:[]);

test('scope first: a linked task\'s id is read on the goal\'s repository, then its retirement marker, and only then the traced tasks\' columns',()=>{
 const w=world(),log=spy(w.db);
 goalFlow(w.s,goalOf(w),{graph:w.g});
 const taskReads=log.filter(r=>r.table==='task');
 // The first read of any task: ids only, selected by the goal's repository (no other repository's value is read).
 expect(taskReads[0]).toMatchObject({how:'find',cols:['id'],where:{repo:{op:'ci',v:repo}}});
 expect(log.findIndex(r=>r.table==='event'&&r.where.type==='task.opened')).toBeGreaterThan(log.indexOf(taskReads[0]!));
 // Columns beyond the id, of the traced in-scope tasks only: never the other repository's, the retired one, 12345 or the
 // unlinked publisher (whose pull request metadata alone is read).
 const wide=taskReads.filter(r=>r.cols&&r.cols.length>1&&r.cols.includes('role'));
 expect(wide).toHaveLength(1);
 expect([...idsIn(wide[0]!.where)].sort()).toEqual([w.design,w.fix,w.review,w.internal].sort());
 const publisherReads=taskReads.filter(r=>idsIn(r.where).includes(w.publisher));
 expect(publisherReads.map(r=>r.cols)).toEqual([['id'],['id','pull_url','published_at','merged_at','closed_at']]);
 // No task is read one at a time, and nothing is read of the other repository's or the retired task past the scope read.
 expect(taskReads.some(r=>r.how==='get')).toBe(false);
 for(const out of [w.other,w.retired,12345])expect(taskReads.filter(r=>idsIn(r.where).includes(out)).map(r=>r.cols)).toEqual([['id']]);
 // Events: each kind read once, by the selected subjects only.
 for(const type of ['result.merged','draft.decided','decision.recorded'])
  expect(log.filter(r=>r.table==='event'&&r.where.type===type).map(r=>r.how+':'+(r.where.subject?.op??typeof r.where.subject))).toEqual(['find:in']);
 expect(log.filter(r=>r.table==='event'&&r.where.type===undefined)).toHaveLength(0);
});

test('in-scope tasks past the trace limit: counted, nameable by ref, nothing of them read',()=>{
 const db=new Rdb(),s=store(db,()=>1),n=202,ids:number[]=[];
 for(let i=0;i<n;i++)ids.push(db.insert('task',{repo,kind:'issue',number:7,ref:'main',role:'design',title:'t',state:'done',created_at:1}).id as number);
 const last=ids[n-1]!,first=ids[0]!,log=spy(db);
 const f=goalFlow(s,{key:'speed',repo,tasks:ids,criteria_revision:1,criteria:0},{graph:batch([edge(`task:${first}`,'part-of',`task:${last}`)])});
 expect([f.tasks.length,f.tasks_more]).toEqual([200,2]);
 // Untraced but in scope and linked: its id may be named (here as the parent), though it is not in tasks.
 expect(one(f,first).parent).toBe(last);
 expect(f.tasks.some(t=>t.id===last)).toBe(false);
 const wide=log.filter(r=>r.table==='task'&&r.cols&&r.cols.includes('role'));
 expect(wide.flatMap(r=>idsIn(r.where)).includes(last)).toBe(false);
 expect(log.filter(r=>r.table==='attempt').flatMap(r=>r.where.task?.v??[]).includes(last)).toBe(false);
});

test('findings ancestry: read a generation at a time, same repository and not retired only; past that, findings are not known',()=>{
 const db=new Rdb(),s=store(db,()=>1);
 const t=(o:Record<string,unknown>)=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'review',title:'t',state:'done',verdict:'comment',created_at:1,...o}).id as number;
 const root=t({origin:'hub'}),kept=t({parent:root,origin:null});
 const retiredRoot=t({origin:'hub'}),underRetired=t({parent:retiredRoot,origin:null});
 db.insert('event',{seq:1,ts:1,type:'task.opened',subject:String(retiredRoot),data:JSON.stringify({content_retired:true}),public:0});
 const foreignRoot=t({repo:'octo/other',origin:'hub'}),underForeign=t({parent:foreignRoot,origin:null});
 const mine=[kept,underRetired,underForeign],log=spy(db);
 const f=goalFlow(s,{key:'speed',repo,tasks:mine,criteria_revision:1,criteria:0},{graph:batch([])});
 // A subtask of the hub's own internal task: its findings are recorded (findings.ts); under an ancestor out of scope: not known.
 expect(one(f,kept).review!.findings).toEqual({reported:0,new:0});
 expect(one(f,underRetired).review!.findings).toBeNull();
 expect(one(f,underForeign).review!.findings).toBeNull();
 // The ancestors' number, parent and origin are read once per generation, and only of those in scope.
 const walked=log.filter(r=>r.table==='task'&&r.cols?.join()==='id,number,parent,origin');
 expect(walked).toHaveLength(2);
 expect(walked[1]!.where.id.v).toEqual([root]);
 expect(JSON.stringify(f)).not.toMatch(new RegExp(`task:(${root}|${retiredRoot}|${foreignRoot})\\b`));
});

test('earlier criteria: only the revisions the goal\'s history gives, below the current, asked newest first, the rest counted',()=>{
 const crit=(r:number,i:number)=>`criterion:speed/${r}/${i}`;
 const edges=[edge(crit(3,0),'part-of','goal:speed'),edge(crit(2,0),'was-part-of','goal:speed'),edge(crit(2,1),'was-part-of','goal:speed'),
  edge(crit(1,0),'was-part-of','goal:speed'),edge(crit(3,0),'continues',crit(2,1)),edge(crit(2,1),'continues',crit(1,0)),
  // Not this goal's history: a revision it does not have, one past the current, an index past a revision's count, another goal's.
  edge(crit(9,0),'was-part-of','goal:speed'),edge(crit(0,0),'was-part-of','goal:speed'),edge(crit(2,5),'was-part-of','goal:speed'),
  edge('criterion:side/2/0','was-part-of','goal:speed')];
 const goal={key:'speed',repo,criteria_revision:3,criteria:2,past:[{criteria_revision:1,criteria:1},{criteria_revision:2,criteria:2},
  {criteria_revision:9,criteria:3},{criteria_revision:2,criteria:20}]};
 const all=buildGoalFlow(input([],{goal,edges}));
 expect(all.criteria_past).toEqual({revisions:2,asked:3,more:0});
 expect(all.truncated).toBe(false);
 // Current first, then history (an edge with an end of an earlier revision is history) newest revision first.
 expect(all.links.map(l=>`${l.from} ${l.kind} ${l.to}`)).toEqual([
  `${crit(3,0)} part-of goal:speed`,
  `${crit(2,0)} was-part-of goal:speed`,`${crit(2,1)} was-part-of goal:speed`,`${crit(3,0)} continues ${crit(2,1)}`,`${crit(2,1)} continues ${crit(1,0)}`,
  `${crit(1,0)} was-part-of goal:speed`]);
 // Two asked (revision 2's): revision 1's criterion is out of scope, not named, and counted only in criteria_past.more.
 const cut=buildGoalFlow(input([],{goal,edges,past_asked:2}));
 expect(cut.criteria_past).toEqual({revisions:2,asked:2,more:1});
 expect(cut.truncated).toBe(true);
 expect(JSON.stringify(cut.links)).not.toContain(crit(1,0));
 expect(cut.links_more).toBe(0);
 // No history given: the current revision's criteria alone, as before.
 const none=buildGoalFlow(input([],{edges}));
 expect(none.criteria_past).toEqual({revisions:0,asked:0,more:0});
 expect(none.links.map(l=>l.from)).toEqual([crit(3,0)]);
});

test('drawn item links cannot manufacture a source or overflow the source batch',()=>{
 const db=new Rdb(),s=store(db,()=>1);
 const t=db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'design',title:'t',state:'done',created_at:1}).id as number;
 const g=batch(Array.from({length:501},(_,i)=>edge(`task:${t}`,'part-of',`item:${repo}#${i+1}`,false)));
 const f=goalFlow(s,{key:'wide',repo,tasks:[t],criteria_revision:1},{graph:g});
 expect(g.calls.every(refs=>refs.length<=500)).toBe(true);
 expect(one(f,t).source.kind).toBe('internal');
 expect(f.links_more).toBeGreaterThan(0);
 expect(f.truncated).toBe(true);
});
