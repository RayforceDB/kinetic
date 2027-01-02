import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {reportDigest} from './context';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// The goal ledger through the hub (goals.ts, mcp.ts): the lead's four tools alone, on real internal tasks that agents
// finish; private events that no board, node, operator or advisor is given; nothing opened or dispatched for a goal; and
// the goals as they were after the hub restarts on its database on disk.

const repo='octo/project',other='octo/other';
// start: tokens are named per start, as a restarted hub keeps the ones it had.
async function world(db?:ReturnType<typeof openDatabase>,start=''){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 gh.addRepo(9,{id:101,full_name:other,files:{'README':'x\n'}});
 const h=await startHub({...db?{db}:{},fake:gh,catalog:true,rules:true,operators:['boss'],idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'lead'+start,Date.now(),'lead'),op=createToken(h.db,'ops'+start,Date.now(),'operator'),advisor=createToken(h.db,'morsel'+start,Date.now(),'advisor');
 const open=(title:string,r=repo)=>h.tool(lead,'task_open',{repo:r,role:'design',title,instructions:'Measure it.',why:'the goal'});
 // One node with one agent: it takes the one open task, reports, and goes.
 async function run(login:string,id:number,output:string){
  const c=await h.connect(h.pairNode({login,id}));
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
  await c.close();
  return a;
 }
 return {h,lead,op,advisor,open,run};
}
const goalEvents=(db:ReturnType<typeof openDatabase>|any)=>db.find('event',{},{order:'seq'}).filter((e:any)=>String(e.type).startsWith('goal.')) as {seq:number,type:string,public:number,data:string}[];

test('the lead keeps goals on real tasks; operators and the advisor cannot; nothing is dispatched; no board, node or operator hears of it',async()=>{
 const w=await world(),{h,lead}=w;
 try{
  const board=await h.board(h.signIn('boss',5));
  await board.request('subscribe',{topics:['public','rooms','tasks','projects','roles','nodes','items','results','capacity','rules','lead']});
  const watcher=await h.connect(h.pairNode({login:'eve',id:50}));
  await watcher.request('subscribe',{topics:['public','rooms','tasks','projects','roles','nodes','self']});
  const operator=await h.connect(w.op);
  await operator.request('subscribe',{topics:['all']});
  const leadBus=await h.connect(lead);
  await leadBus.request('subscribe',{topics:['all']});

  const tasks=()=>h.db.count('task',{});
  const made=await h.tool(lead,'goal_create',{key:'join-speed',repo,title:'Make the join fast',criteria:['p50 under 10ms','no result changes'],priority:3,budget:2,next:'Measure the join'});
  expect(made).toMatchObject({replayed:false,goal:{key:'join-speed',repo,status:'active',revision:1,tasks:[],evidence:[null,null],finishable:false}});
  // A second goal on the same repo, one on another.
  await h.tool(lead,'goal_create',{key:'join-memory',repo,title:'Halve the join\'s memory',criteria:['peak under 1GB'],budget:1,next:'Profile'});
  await h.tool(lead,'goal_create',{key:'docs',repo:other,title:'Document the flags',criteria:['every flag documented'],budget:1,next:'List them'});
  // A goal opens nothing: status is for the lead to act on.
  expect(tasks()).toBe(0);
  await expect(h.tool(lead,'goal_create',{key:'docs',repo,title:'x',criteria:['y'],budget:1,next:'z'})).rejects.toThrow('goal keys are unique on this hub');

  const t=await w.open('Measure the join'),far=await w.open('Flags',other);
  let g=(await h.tool(lead,'goal_update',{key:'join-speed',revision:1,link:[t.task]})).goal;
  expect(g).toMatchObject({revision:2,tasks:[Number(t.task)],budget_left:1});
  // Shared by the other goal of the repo; not by the goal of another repo, and no task of another repo is linked.
  expect((await h.tool(lead,'goal_update',{key:'join-memory',revision:1,link:[t.task]})).goal.tasks).toEqual([Number(t.task)]);
  await expect(h.tool(lead,'goal_update',{key:'docs',revision:1,link:[t.task]})).rejects.toThrow('of its own project only');
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:2,link:[far.task]})).rejects.toThrow(`is on ${other}`);
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:1,priority:1})).rejects.toThrow('is at revision 2, not 1');
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:2,evidence:[{criterion:0,task:t.task,reason:'early'}]})).rejects.toThrow('evidence is the report of a done task');

  const a=await w.run('alice',7,'PRIVATE: p50 is 8ms and every result is the same.');
  const sha=reportDigest('PRIVATE: p50 is 8ms and every result is the same.');
  // Where the lead takes a verdict's pins: task_get report_from:0, as it reads the report.
  const read=await h.tool(lead,'task_get',{id:t.task,report_from:0});
  expect(read).toMatchObject({attempt:a.attempt,sha256:sha});
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:2,evidence:[{criterion:0,task:t.task,reason:'8ms',sha256:sha,verdict:'accepted'}]})).rejects.toThrow(`missing attempt: reread it with task_get {id: ${t.task}, report_from: 0}`);
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:2,status:'done',next:''})).rejects.toThrow('every criterion needs accepted evidence that holds now');
  // Bad assessments: refused, nothing written.
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:2,evidence:[{criterion:0,task:t.task,reason:'8ms',verdict:'fine'}]})).rejects.toThrow('verdict is accepted, partial, rejected');
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:2,evidence:[{criterion:0,task:t.task,reason:'8ms',finding:'fast'}]})).rejects.toThrow('goes with a verdict');
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:2,evidence:[{criterion:0,task:t.task,reason:'8ms',verdict:'accepted',finding:'two\nlines'}]})).rejects.toThrow('one line');
  // Criterion 0 accepted with a finding; criterion 1 attached, unassessed: not met.
  g=(await h.tool(lead,'goal_update',{key:'join-speed',revision:2,next:'Check the results',next_actor:'worker',
   evidence:[{criterion:0,task:t.task,reason:'8ms',attempt:read.attempt,sha256:read.sha256,verdict:'accepted',finding:'p50 measured under 10ms'},{criterion:1,task:t.task,reason:'same results'}]}));
  expect(g).toMatchObject({progress:true,goal:{revision:3,criteria_met:1,unaccepted:[1],finishable:false,next_actor:'worker',
   evidence:[{task:Number(t.task),attempt:a.attempt,sha256:sha,verdict:'accepted',finding:'p50 measured under 10ms',stale:null},{sha256:sha,verdict:null,finding:null}]}});
  await expect(h.tool(lead,'goal_update',{key:'join-speed',revision:3,status:'done',next:''})).rejects.toThrow('criterion 1 (no result changes): its evidence is unassessed, not accepted');
  // Assessed on the same digest: recorded, no progress, nothing else reset; a new next clears next_actor.
  g=(await h.tool(lead,'goal_update',{key:'join-speed',revision:3,next:'Finish it',evidence:[{criterion:1,task:t.task,reason:'same results',attempt:a.attempt,sha256:sha,verdict:'accepted'}]}));
  expect(g).toMatchObject({progress:false,goal:{revision:4,criteria_met:2,finishable:true,next_actor:null,evidence:[{verdict:'accepted',revision:3},{verdict:'accepted',revision:4}]}});
  expect(g.goal).not.toHaveProperty('unaccepted');
  // Still active: nothing finishes a goal but the lead.
  expect((await h.tool(lead,'goal_get',{key:'join-speed'}))).toMatchObject({status:'active',finishable:true});
  const done=await h.tool(lead,'goal_update',{key:'join-speed',revision:4,status:'done',next:'',blocker:''});
  expect(done).toMatchObject({progress:true,goal:{status:'done',revision:5}});
  // The same call again: a replay, nothing written.
  const n=goalEvents(h.db).length;
  expect(await h.tool(lead,'goal_update',{key:'join-speed',revision:4,status:'done',next:'',blocker:''})).toMatchObject({replayed:true,goal:{revision:5}});
  expect(goalEvents(h.db)).toHaveLength(n);
  await h.tool(lead,'goal_update',{key:'join-memory',revision:2,status:'blocked',blocker:'no profiler on the nodes'});
  const list=(await h.tool(lead,'goal_list',{})).goals;
  expect(list.map((x:any)=>[x.key,x.status])).toEqual([['docs','active'],['join-memory','blocked'],['join-speed','done']]);
  expect((await h.tool(lead,'goal_list',{repo})).goals.map((x:any)=>x.key)).toEqual(['join-memory','join-speed']);
  expect((await h.tool(lead,'goal_list',{status:'blocked'})).goals).toEqual([expect.objectContaining({key:'join-memory',blocker:'no profiler on the nodes'})]);
  // Still nothing opened for any goal: the two tasks are the lead's own.
  expect(tasks()).toBe(2);

  // No operator's token has these tools; the advisor reads goals and changes none (the next test).
  for(const tool of ['goal_create','goal_get','goal_list','goal_update'])
   await expect(h.tool(w.op,tool,{key:'join-speed',revision:1,repo,title:'x',criteria:['y'],budget:1,next:'z'})).rejects.toThrow('Unknown tool');
  expect(((await h.mcp(w.op,'tools/list')).result.tools.map((x:any)=>x.name) as string[]).filter(x=>x.startsWith('goal_'))).toEqual([]);
  expect(((await h.mcp(w.advisor,'tools/list')).result.tools.map((x:any)=>x.name) as string[]).filter(x=>x.startsWith('goal_')).sort()).toEqual(['goal_get','goal_list']);
  expect(((await h.mcp(lead,'tools/list')).result.tools.map((x:any)=>x.name) as string[]).filter(x=>x.startsWith('goal_')).sort()).toEqual(['goal_create','goal_get','goal_list','goal_update']);

  // Private events, no word of any report; the lead's bus hears them all, no other is sent one.
  const all=goalEvents(h.db);
  expect(all.length).toBe(n+1);
  expect(all.every(e=>e.public===0)).toBe(true);
  expect(JSON.stringify(all)+JSON.stringify(list)).not.toContain('PRIVATE');
  const goalsOf=(c:any)=>c.seen('event').filter((e:any)=>String(e.type).startsWith('goal.'));
  for(let i=0;i<200&&goalsOf(leadBus).length<all.length;i++)await Bun.sleep(10);
  expect(goalsOf(leadBus)).toHaveLength(all.length);
  expect(operator.seen('event').length).toBeGreaterThan(0);
  for(const c of [board,watcher,operator])expect(goalsOf(c)).toEqual([]);
  // The log through MCP: the lead's has them, an operator's not.
  const first=all[0]!.seq-1;
  expect(await h.tool(lead,'events_since',{since:first,types:['goal.created','goal.updated']})).toHaveLength(all.length);
  expect(await h.tool(w.op,'events_since',{since:first,types:['goal.created','goal.updated']})).toEqual([]);
  expect((await h.tool(w.op,'events_since',{since:first,limit:50})).some((e:any)=>e.type.startsWith('goal.'))).toBe(false);
  // No public read names a goal.
  for(const path of ['/api/v1/tasks/'+t.task,'/api/v1/tasks'])expect(await (await fetch(h.url+path)).text()).not.toContain('join-speed');
 }finally{await w.h.stop()}
},30000);

test('on a database on disk, the hub restarts with its goals as they were, evidence checked against the task as it is then',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'goals-mcp-disk-')),path=join(dir,'hub.rdb');
 let db=openDatabase(path);
 try{
  let w=await world(db);
  db.checkpoint();
  await w.h.tool(w.lead,'goal_create',{key:'cache',repo,title:'Warm the cache',criteria:['hit rate over 90%'],budget:2,next:'Measure it'});
  const t=await w.open('Measure the hit rate');
  await w.h.tool(w.lead,'goal_update',{key:'cache',revision:1,link:[t.task]});
  db.checkpoint();
  await w.run('alice',7,'PRIVATE: 93%.');
  const read=await w.h.tool(w.lead,'task_get',{id:t.task,report_from:0});
  const pinned={criterion:0,task:t.task,reason:'93%',attempt:read.attempt,sha256:read.sha256,verdict:'accepted'};
  await w.h.tool(w.lead,'goal_update',{key:'cache',revision:2,evidence:[pinned]});
  const before=await w.h.tool(w.lead,'goal_get',{key:'cache'});
  expect(before).toMatchObject({revision:3,finishable:true,evidence:[{stale:null}]});
  await w.h.stop();db.close();

  db=openDatabase(path);
  w=await world(db,'2');
  const lead=w.lead;
  expect(await w.h.tool(lead,'goal_get',{key:'cache'})).toEqual(before);
  expect(await w.h.tool(lead,'goal_update',{key:'cache',revision:2,evidence:[pinned]})).toMatchObject({replayed:true});
  // Reopened after the restart and done again: the evidence is stale, told, and the goal does not finish on it.
  await w.h.tool(lead,'task_reopen',{id:t.task});
  const now=await w.h.tool(lead,'goal_get',{key:'cache'});
  expect(now).toMatchObject({revision:3,finishable:false,stale:[0],evidence:[{stale:`task ${t.task} is open, not done`}]});
  await expect(w.h.tool(lead,'goal_update',{key:'cache',revision:3,status:'done'})).rejects.toThrow('is open, not done');
  expect(JSON.stringify(goalEvents(db))).not.toContain('PRIVATE');
  await w.h.stop();
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
},30000);

test('the advisor reads goals (goal_get, goal_list) as the lead does, changes none, and is given nothing else of them',async()=>{
 const w=await world(),{h,lead,advisor}=w;
 try{
  const names=async(t:string)=>((await h.mcp(t,'tools/list')).result.tools.map((x:any)=>x.name) as string[]).sort();
  const mine=await names(advisor),leads=await names(lead),ops=await names(w.op);
  // Visible: the two reads; not the two changes.
  expect(mine.filter(x=>x.startsWith('goal_'))).toEqual(['goal_get','goal_list']);
  // Nothing else widened: what the lead has and the advisor not, and the advisor's own, are as they were but for the reads.
  expect(leads.filter(n=>!mine.includes(n))).toEqual(['ask','events_since','goal_create','goal_update','lead_actions','loop_get','loop_list','loop_register','loop_settle','review_claim','review_complete']);
  expect(mine.filter(n=>!leads.includes(n))).toEqual(['advice_wanted','ask_person']);
  expect(ops.filter(x=>x.startsWith('goal_'))).toEqual([]);

  await h.tool(lead,'goal_create',{key:'join-speed',repo,title:'Make the join fast',criteria:['p50 under 10ms'],priority:2,budget:2,next:'Measure the join'});
  await h.tool(lead,'goal_create',{key:'docs',repo:other,title:'Document the flags',criteria:['every flag documented'],budget:1,next:'List them'});
  const t=await w.open('Measure the join');
  await h.tool(lead,'goal_update',{key:'join-speed',revision:1,link:[t.task]});
  await w.run('alice',7,'PRIVATE: p50 is 8ms.');
  const pin=async(id:unknown)=>{const r=await h.tool(lead,'task_get',{id,report_from:0});return {attempt:r.attempt as number,sha256:r.sha256 as string}};
  await h.tool(lead,'goal_update',{key:'join-speed',revision:2,evidence:[{criterion:0,task:t.task,reason:'8ms',...await pin(t.task),verdict:'accepted'}]});
  const events=()=>goalEvents(h.db).length,before=events();

  // Invoked: the same answers as the lead's, and reading writes nothing.
  const got=await h.tool(advisor,'goal_get',{key:'join-speed'});
  expect(got).toEqual(await h.tool(lead,'goal_get',{key:'join-speed'}));
  expect(got).toMatchObject({revision:3,criteria_met:1,finishable:true,evidence:[{task:Number(t.task),stale:null}]});
  expect(await h.tool(advisor,'goal_list',{})).toEqual(await h.tool(lead,'goal_list',{}));
  expect((await h.tool(advisor,'goal_list',{repo})).goals.map((x:any)=>x.key)).toEqual(['join-speed']);
  expect((await h.tool(advisor,'goal_list',{status:'done'})).goals).toEqual([]);
  await expect(h.tool(advisor,'goal_get',{key:'nope'})).rejects.toThrow('No goal nope');
  expect(JSON.stringify(got)).not.toContain('PRIVATE');
  expect(events()).toBe(before);

  // Denied: neither change is the advisor's, as a tool it does not have, and nothing is written.
  await expect(h.tool(advisor,'goal_update',{key:'join-speed',revision:3,priority:9})).rejects.toThrow('Unknown tool');
  await expect(h.tool(advisor,'goal_update',{key:'join-speed',revision:3,status:'done'})).rejects.toThrow('Unknown tool');
  await expect(h.tool(advisor,'goal_create',{key:'mine',repo,title:'x',criteria:['y'],budget:1,next:'z'})).rejects.toThrow('Unknown tool');
  for(const name of ['goal_create','goal_update'])expect((await h.mcp(advisor,'tools/call',{name,arguments:{key:'join-speed',revision:3}})).error.code).toBe(-32602);
  expect(events()).toBe(before);
  expect(await h.tool(lead,'goal_get',{key:'join-speed'})).toMatchObject({revision:3,priority:2,status:'active'});
  // Nor the log the goal events are in; an operator still reads no goal.
  await expect(h.tool(advisor,'events_since',{since:0})).rejects.toThrow('Unknown tool');
  for(const tool of ['goal_get','goal_list'])await expect(h.tool(w.op,tool,{key:'join-speed'})).rejects.toThrow('Unknown tool');

  // The lead's changes are as they were.
  expect(await h.tool(lead,'goal_update',{key:'join-speed',revision:3,status:'done'})).toMatchObject({progress:true,goal:{status:'done',revision:4}});
  expect(await h.tool(advisor,'goal_get',{key:'join-speed'})).toMatchObject({status:'done',revision:4});
 }finally{await w.h.stop()}
},30000);

test('#559: a review the lead completed with review_complete is done at attempt 0, and its report is evidence a goal accepts at attempt 0',async()=>{
 const number=27,erin={id:5,login:'erin'},A='a'.repeat(40);
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number,title:'Parallel joins',labels:[],user:erin,pr:{head:A,headRef:'joins',mergeableState:'clean'}});
 gh.checkRuns.set(A,[{name:'ci',status:'completed',conclusion:'success'}]);
 gh.permissions.set(`${repo} maint`,'maintain');
 const h=await startHub({fake:gh,prStatus:{delayMs:0},backlog:{refreshMs:0,minMs:0},autofill:false});
 h.hub.coord.defineRole('review','Read it.');
 await h.hub.start();
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  // The goal_update schema takes an attempt of 0 and no less.
  const update=((await h.mcp(lead,'tools/list')).result.tools as any[]).find(x=>x.name==='goal_update');
  expect(update.inputSchema.properties.evidence.items.properties.attempt).toMatchObject({type:'integer',minimum:0});
  // Only the author's node would take the review: the lead takes it over and completes it with a GitHub review.
  const mine=await h.connect(h.pairNode({login:'erin',id:erin.id}));
  await mine.request('ready',{agents:1,projects:'all',name:'atlas',version:'1.0.0',agents_detail:[{name:'claude',state:'ready',running:0}]});
  const id=h.hub.coord.open({repo,kind:'pr',number,ref:A,role:'review',title:'Parallel joins',authorId:erin.id}).id;
  await h.tool(lead,'review_claim',{task:String(id),head:A});
  gh.reviews.set(`${repo}#${number}`,[{id:20,user:{login:'maint'},state:'APPROVED',body:'Ran the probe: no hang.',commit_id:A,
   submitted_at:new Date().toISOString(),html_url:`https://github.com/${repo}/pull/${number}#pullrequestreview-20`}]);
  expect(await h.tool(lead,'review_complete',{task:String(id),review_id:20})).toMatchObject({state:'done',verdict:'approve'});
  expect(h.db.get<{attempts:number}>('task',{id})!.attempts).toBe(0);
  // The lead reads the report for its pins: attempt 0.
  const read=await h.tool(lead,'task_get',{id:String(id),report_from:0});
  expect(read.attempt).toBe(0);
  expect(read.sha256).toBe(reportDigest(h.db.get<{output:string}>('task',{id})!.output));
  await h.tool(lead,'goal_create',{key:'review-joins',repo,title:'Review the joins',criteria:['reviewed independently'],budget:1,next:'Review'});
  await h.tool(lead,'goal_update',{key:'review-joins',revision:1,link:[String(id)]});
  // A negative attempt stays refused, nothing written.
  await expect(h.tool(lead,'goal_update',{key:'review-joins',revision:2,evidence:[{criterion:0,task:String(id),reason:'approved',attempt:-1,sha256:read.sha256,verdict:'accepted'}]})).rejects.toThrow('attempt is a whole number from 0');
  expect((await h.tool(lead,'goal_get',{key:'review-joins'})).revision).toBe(2);
  // A pin of another attempt is still compared and refused.
  await expect(h.tool(lead,'goal_update',{key:'review-joins',revision:2,evidence:[{criterion:0,task:String(id),reason:'approved',attempt:1,sha256:read.sha256,verdict:'accepted'}]})).rejects.toThrow('is of attempt 0 now, not 1');
  const g=await h.tool(lead,'goal_update',{key:'review-joins',revision:2,evidence:[{criterion:0,task:String(id),reason:'approved',attempt:read.attempt,sha256:read.sha256,verdict:'accepted'}]});
  expect(g).toMatchObject({progress:true,goal:{revision:3,criteria_met:1,finishable:true,evidence:[{task:id,attempt:0,sha256:read.sha256,verdict:'accepted',stale:null}]}});
  expect(await h.tool(lead,'goal_update',{key:'review-joins',revision:3,status:'done',next:''})).toMatchObject({goal:{status:'done',revision:4}});
 }finally{await h.stop()}
});
