import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {reportDigest} from './context';
import {store} from './store';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';
import {GOALS_PATH,goalView,viewOrder,type GoalView,type GoalsAnswer} from './goal-board';
import * as page from '../../board/src/goals';

// The goal service as the hub wires it (server.ts): one ledger, read by goal wakes, under one goal service that both the
// lead's and the advisor's MCP tools and the board's private read (GET /private/v1/goals) go through. Nothing is mocked
// but GitHub: goals written through MCP, tasks done by a node, the board read over HTTP with a real session, on a
// database on disk that the hub is restarted on. A goal an earlier hub wrote (no verdict, finding, next_actor or
// criteria_revision) is read by the current hub, and the current answer by the board's client as it is.

const repo='octo/project',other='octo/other';
type Db=ReturnType<typeof openDatabase>;
const OLD_FIELDS=['blocker','budget','criteria','criteria_more','done_stale','evidence','evidence_count','full','key','next','priority','progress_at','repo','revision','status','tasks','tasks_more','title','updated_at','used'];

/** The history as a hub from before verdicts wrote it: a done task's report attached, unassessed; no next_actor. */
function olderHub(db:Db){
 const s=store(db,()=>1000),by={token:'lead-old',scope:'lead'};
 const t=db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'design',title:'Old task',state:'done',created_at:1,attempts:1,output:'OLD PRIVATE report'}).id as number;
 db.insert('attempt',{task:t,n:1,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
 s.write(emit=>{
  emit('goal.created','goal:legacy',{key:'legacy',repo,title:'Legacy goal',criteria:['old criterion'],priority:0,budget:2,next:'Look again',status:'active',blocker:'',revision:1,by},false);
  emit('goal.updated','goal:legacy',{key:'legacy',base:1,revision:2,link:[t],evidence:[{criterion:0,text:'old criterion',task:t,attempt:1,sha256:reportDigest('OLD PRIVATE report'),reason:'OLD reason'}],progress:true,asked:{},by},false);
 });
 return t;
}

async function boot(db:Db,gh:ReturnType<typeof fakeGitHub>){
 const h=await startHub({db,fake:gh,catalog:true,rules:true,operators:['boss'],idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 return h;
}

test('MCP and the board read one goal service: same goals across a restart, role filters, stale and missing, verdicts, an older goal and client',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'goal-wiring-')),path=join(dir,'hub.rdb');
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 gh.addRepo(9,{id:101,full_name:other,files:{'README':'x\n'}});
 gh.permissions.set(`${repo} maya`,'write');gh.accounts.set('maya',7);
 gh.permissions.set(`${repo} carl`,'read');gh.accounts.set('carl',8);
 let db=openDatabase(path);
 const legacyTask=olderHub(db);
 let h=await boot(db,gh);
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead'),advisor=createToken(h.db,'morsel',Date.now(),'advisor'),op=createToken(h.db,'ops',Date.now(),'operator');
  // Sessions live in the database: the same people, signed in once, read again after the restart.
  const boss=h.signIn('boss',5),maya=h.signIn('maya',7),carl=h.signIn('carl',8);
  const read=async(s:{cookie:string,csrf:string}|null,q='',headers:Record<string,string>={})=>{
   const r=await fetch(h.url+GOALS_PATH+q,{headers:{...s?{cookie:s.cookie,'x-kinetic-csrf':s.csrf}:{},'sec-fetch-site':'same-origin',...headers}});
   return {status:r.status,body:await r.json() as GoalsAnswer&{error?:string}};
  };
  const goalsOf=async(s:{cookie:string,csrf:string})=>{const r=await read(s);expect(r.status).toBe(200);return r.body.goals};
  const by=(gs:GoalView[],key:string)=>gs.find(g=>g.key===key)!;

  // ---- The lead writes through MCP: a goal with a next actor, a report accepted with a finding, one criterion missing.
  await h.tool(lead,'goal_create',{key:'join',repo,title:'Make the join fast',criteria:['p50 under 10ms','no result changes'],priority:2,budget:3,next:'Measure the join',next_actor:'worker'});
  await h.tool(lead,'goal_create',{key:'docs',repo:other,title:'Document the flags',criteria:['every flag documented'],budget:1,next:'List them'});
  const t=await h.tool(lead,'task_open',{repo,role:'design',title:'Measure the join',instructions:'Measure it.',why:'the goal'});
  await h.tool(lead,'goal_update',{key:'join',revision:1,link:[t.task],next_actor:'worker'});
  const node=await h.connect(h.pairNode({login:'alice',id:70}));
  await node.request('ready',{agents:1,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});
  const a=await node.next('task.assign');
  await node.request('task.done',{task:a.task,attempt:a.attempt,output:'PRIVATE: p50 is 8ms.',patch:''});
  await node.close();
  const sha=reportDigest('PRIVATE: p50 is 8ms.');
  await h.tool(lead,'goal_update',{key:'join',revision:2,next:'Check the results',next_actor:'advisor',
   evidence:[{criterion:0,task:t.task,reason:'PRIVATE reason: 8ms',attempt:a.attempt,sha256:sha,verdict:'accepted',finding:'p50 measured at 8 ms'}]});

  // ---- MCP's role filters, as they were: the lead keeps goals, the advisor reads them, an operator's token has none.
  const names=async(tok:string)=>((await h.mcp(tok,'tools/list')).result.tools.map((x:any)=>x.name) as string[]).filter(n=>n.startsWith('goal_')).sort();
  expect(await names(lead)).toEqual(['goal_create','goal_get','goal_list','goal_update']);
  expect(await names(advisor)).toEqual(['goal_get','goal_list']);
  expect(await names(op)).toEqual([]);
  await expect(h.tool(advisor,'goal_update',{key:'join',revision:3,priority:9})).rejects.toThrow('Unknown tool');
  await expect(h.tool(op,'goal_get',{key:'join'})).rejects.toThrow('Unknown tool');
  await expect(h.tool(lead,'goal_update',{key:'join',revision:1,priority:9})).rejects.toThrow('is at revision 3, not 1');
  await expect(h.tool(lead,'goal_get',{key:'nope'})).rejects.toThrow('No goal nope');
  await expect(h.tool(lead,'goal_list',{status:'nope'})).rejects.toThrow();
  expect(await h.tool(advisor,'goal_list',{})).toEqual(await h.tool(lead,'goal_list',{}));

  // ---- The board's role filters, as they were: an operator every goal, a maintainer theirs, a contributor none.
  expect((await read(null)).status).toBe(401);
  expect((await read(null,'',{cookie:boss.cookie})).status).toBe(403);
  expect((await read(boss,'',{'sec-fetch-site':'cross-site'})).status).toBe(403);
  expect((await read(boss,'?repo=not-a-repo')).status).toBe(400);
  expect((await read(carl,'?repo='+repo)) as unknown).toEqual({status:403,body:{error:'not a maintainer of this repository'}});
  expect((await read(maya,'?repo='+other)).status).toBe(403);
  const bossView=await read(boss);
  expect(bossView.body.scope).toBe('operator');
  expect(bossView.body.goals.map(g=>g.key)).toEqual(['docs','join','legacy']);
  expect((await read(maya)).body).toMatchObject({scope:'maintainer',partial:null});
  expect((await goalsOf(maya)).map(g=>g.key)).toEqual(['join','legacy']);
  expect(await goalsOf(carl)).toEqual([]);

  // ---- Parity: the board's goals are the projection of what MCP answers the lead, in the board's order; nothing private.
  const projected=async()=>((await h.tool(lead,'goal_list',{})).goals as unknown[]).map(goalView).filter((g):g is GoalView=>!!g).sort(viewOrder);
  expect(bossView.body.goals).toEqual(await projected());
  const text=JSON.stringify(bossView.body);
  for(const secret of ['PRIVATE','OLD reason',sha,'sha256','reason'])expect(text).not.toContain(secret);

  // ---- The current projection: verdict and finding on holding evidence, criteria_revision, next_actor; missing as missing.
  expect(by(bossView.body.goals,'join')).toMatchObject({next_actor:'advisor',criteria_revision:1,revision:3,evidence_count:{valid:1,missing:1,stale:0},
   evidence:[{state:'valid',task:Number(t.task),attempt:a.attempt,verdict:'accepted',finding:'p50 measured at 8 ms'},{state:'missing',task:null,attempt:null,verdict:null,finding:null}]});
  // The older goal: criteria_revision 1, no next actor, its report unassessed; MCP reads it so too.
  expect(by(bossView.body.goals,'legacy')).toMatchObject({next_actor:null,criteria_revision:1,revision:2,
   evidence:[{state:'valid',task:legacyTask,attempt:1,verdict:null,finding:null}]});
  expect(await h.tool(advisor,'goal_get',{key:'legacy'})).toMatchObject({criteria_revision:1,next_actor:null,evidence:[{verdict:null,finding:null,stale:null}]});
  // The current answer carries every field an older client read, as it read them, and four more it ignores.
  for(const g of bossView.body.goals)expect(Object.keys(g).sort()).toEqual([...OLD_FIELDS,'criteria_revision','next_actor'].sort());

  // ---- The board's client as it is, loading the current answer through the hub.
  const viaHub=(s:{cookie:string})=>(async(url:string,init:RequestInit)=>fetch(h.url+url,{...init,headers:{...init.headers as Record<string,string>,cookie:s.cookie}})) as unknown as typeof fetch;
  const loaded=await page.loadGoals('maya-7',maya.csrf,repo,viaHub(maya));
  expect(loaded.kind).toBe('ready');
  const shown=(loaded as {answer:page.GoalsAnswer}).answer.goals;
  const join_=shown.find(g=>g.key==='join')!,legacy=shown.find(g=>g.key==='legacy')!;
  expect(join_.evidence.map(e=>page.criterionMark(e))).toEqual([{mark:'accepted',finding:'p50 measured at 8 ms'},{mark:'missing',finding:''}]);
  expect(page.acceptedLine(join_)).toBe('1 of 2 criteria accepted');
  expect(page.nextActor(join_).actor).toBe('advisor');
  expect(page.criterionMark(legacy.evidence[0]!).mark).toBe('unchecked');
  expect(page.nextActor(legacy)).toEqual({actor:null,who:'not recorded'});
  expect((await page.loadGoals('carl-8',carl.csrf,repo,viaHub(carl))).kind).toBe('refused');

  // ---- Stale, then reworded: both seen alike through MCP and the board.
  await h.tool(lead,'task_reopen',{id:t.task});
  expect(await h.tool(lead,'goal_get',{key:'join'})).toMatchObject({stale:[0],evidence:[{stale:`task ${t.task} is open, not done`,verdict:'accepted'},null]});
  const stale=by(await goalsOf(maya),'join');
  expect(stale.evidence[0]).toEqual({state:'stale',task:Number(t.task),attempt:a.attempt,verdict:null,finding:null});
  expect(JSON.stringify(stale)).not.toContain('open, not done');
  const reworded=(await h.tool(lead,'goal_update',{key:'join',revision:3,criteria:['p50 under 8ms','no result changes'],next:'Measure again',next_actor:'lead'})).goal;
  expect(reworded).toMatchObject({revision:4,criteria_revision:4,next_actor:'lead'});
  const after=by(await goalsOf(boss),'join');
  expect(after).toMatchObject({revision:4,criteria_revision:4,next_actor:'lead',criteria:['p50 under 8ms','no result changes'],
   evidence:[{state:'missing',verdict:null,finding:null},{state:'missing'}]});
  const beforeRestart={board:await read(boss),maya:await read(maya),mcp:await h.tool(lead,'goal_list',{})};
  expect(beforeRestart.board.body.goals).toEqual(await projected());

  // ---- Restart on the database on disk: the same people, the same tokens, the same goals on both transports.
  await h.stop();db.close();
  db=openDatabase(path);
  h=await boot(db,gh);
  const again={board:await read(boss),maya:await read(maya),mcp:await h.tool(lead,'goal_list',{})};
  expect(again.mcp).toEqual(beforeRestart.mcp);
  expect(again.board.status).toBe(200);
  expect({...again.board.body,at:0}).toEqual({...beforeRestart.board.body,at:0});
  expect({...again.maya.body,at:0}).toEqual({...beforeRestart.maya.body,at:0});
  expect(again.board.body.goals).toEqual(await projected());
  expect(await h.tool(advisor,'goal_get',{key:'join'})).toEqual(await h.tool(lead,'goal_get',{key:'join'}));
  expect(await goalsOf(carl)).toEqual([]);
  await expect(h.tool(op,'goal_list',{})).rejects.toThrow('Unknown tool');
  // The lead keeps changing it after the restart, and the board follows.
  await h.tool(lead,'goal_update',{key:'join',revision:4,status:'blocked',blocker:'no profiler'});
  expect(by(await goalsOf(maya),'join')).toMatchObject({status:'blocked',blocker:'no profiler',next_actor:null,revision:5});
 }finally{await h.stop();db.close();rmSync(dir,{recursive:true,force:true})}
},30000);
