import {expect,test} from 'bun:test';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';
import {CONTROL_ROOM,followUpsRoom} from './room-names';
import {GOALS_PATH,type GoalsAnswer} from './goal-board';

// The goal ledger, goal wakes and the goals board together, on a database on disk, across a restart. Nothing is mocked:
// the goals are written through the lead's MCP tools into the real ledger (goals.ts), goal-wakes reads that ledger (the
// hub's default list), and the board reads it through /private/v1/goals. Two goals of one project: one progresses, which
// must not mask the other's idle episode; the lead is told once before the restart, the advisor asked once after it, and
// neither is repeated; a paused goal and a pull request's merge hold (pr_hold) stay as they were; nothing is opened or
// dispatched for any goal.

const repo='octo/project';
const H=3600_000,M=60_000;
type Db=ReturnType<typeof openDatabase>;
const goalWakeEvents=(db:Db)=>db.find<{seq:number,type:string,subject:string,public:number,data:string}>('event',{},{order:'seq'})
 .filter(e=>String(e.type).startsWith('hub.goal_')).map(e=>({seq:e.seq,type:e.type,subject:e.subject,public:e.public,d:JSON.parse(e.data)}));

test('two goals of one project across a restart on disk: progress does not mask the other\'s episode, lead then advisor once, holds intact, nothing dispatched',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'goals-integration-')),path=join(dir,'hub.rdb');
 // The hub's clock: real time plus a skew the test moves, so hours pass without waiting. Nodes run at skew 0.
 let skew=0;
 const now=()=>Date.now()+skew;
 const goalWakes={idleMs:H,escalateMs:30*M,everyMs:24*H,remindMs:24*H};
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 // A pull request of the project, held on the hub by the lead before the restart.
 gh.items.get(repo)!.push({number:5,title:'Speed up the join',labels:[],user:{id:42,login:'maintainer'},pr:{head:'b'.repeat(40),headRef:'speed'}});
 const pr={repo,number:5};
 const boot=async(db:Db)=>{const h=await startHub({db,fake:gh,catalog:true,rules:true,operators:['boss'],now,goalWakes,idle:{delayMs:10,quietMs:0,leadWaitMs:0}});await h.hub.start();return h};
 // A board session that outlives the skew (testing.signIn expires in an hour of real time).
 const session=(db:Db)=>{
  const sid=randomBytes(32).toString('base64url'),csrf=randomBytes(32).toString('base64url');
  db.insert('web_session',{id:createHash('sha256').update(sid).digest('hex'),account:5,login:'boss',csrf,created_at:Date.now(),expires_at:Date.now()+48*H});
  return {cookie:`__Host-kinetic-session=${sid}`,csrf};
 };
 const boardRead=async(url:string,s:{cookie:string,csrf:string})=>{
  const r=await fetch(url+GOALS_PATH+'?repo='+encodeURIComponent(repo),{headers:{cookie:s.cookie,'x-kinetic-csrf':s.csrf,'sec-fetch-site':'same-origin'}});
  expect(r.status).toBe(200);
  return (await r.json()) as GoalsAnswer;
 };
 let db=openDatabase(path);
 try{
  // ---- Before the restart.
  let h=await boot(db);
  const lead=createToken(h.db,'lead',Date.now(),'lead'),advisor=createToken(h.db,'morsel',Date.now(),'advisor');
  await h.tool(lead,"project_set",{repo,work:"given",why:"Only explicit tasks in this restart test"});
  await h.tool(lead,'goal_create',{key:'stuck',repo,title:'STUCK-TITLE shrink the index',criteria:['index under 1GB'],priority:1,budget:2,next:'Profile the index'});
  await h.tool(lead,'goal_create',{key:'moving',repo,title:'Make the join fast',criteria:['p50 under 10ms'],priority:2,budget:2,next:'Measure the join'});
  await h.tool(lead,'goal_create',{key:'held',repo,title:'Drop legacy flags',criteria:['no legacy flag'],priority:3,budget:1,next:'List them'});
  const paused=(await h.tool(lead,'goal_update',{key:'held',revision:1,status:'paused'})).goal;
  expect(paused).toMatchObject({status:'paused',blocker:'',revision:2});
  // The moving goal's own task, done by a node (the lead's dispatch, not a goal's).
  const t=await h.tool(lead,'task_open',{repo,role:'design',title:'Measure the join',instructions:'Measure it.',why:'the goal'});
  await h.tool(lead,'goal_update',{key:'moving',revision:1,link:[t.task]});
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});
  const a=await c.next('task.assign');
  expect(a.task).toBe(t.task);
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'PRIVATE: p50 is 8ms.',patch:''});
  await c.close();
  const tasks=h.db.count('task',{}),attempts=h.db.count('attempt',{});
  expect(tasks).toBe(1);
  // start() looked before any goal existed: nothing written yet.
  expect(goalWakeEvents(db)).toEqual([]);

  // Two hours on: both live goals idle, each told once in the project's follow-ups room; the paused one not.
  skew=2*H;
  h.hub.goalWakes!.check();
  // The paused goal's hold is recorded (hub.goal_state), nothing told of it.
  expect(goalWakeEvents(db).map(e=>[e.type,e.d.key])).toEqual([['hub.goal_idle','moving'],['hub.goal_idle','stuck'],['hub.goal_state','held']]);
  const told=goalWakeEvents(db).filter(e=>e.type==='hub.goal_idle');
  expect(told.map(e=>[e.d.key,e.d.reason,e.d.round,e.d.room])).toEqual([['moving','tasks-done',0,followUpsRoom(repo)],['stuck','no-tasks',0,followUpsRoom(repo)]]);
  const stuckTold=told.find(e=>e.d.key==='stuck')!,stuckEpisode=stuckTold.d.episode,stuckNote=stuckTold.d.note;
  // Not yet up to the advisor: escalateMs has not passed since the note.
  h.hub.goalWakes!.check();
  expect(goalWakeEvents(db).filter(e=>e.type!=='hub.goal_state')).toHaveLength(2);

  // Ten minutes later the moving goal progresses (evidence from its done task); the lead replies to the stuck goal's note,
  // which acknowledges it and resolves nothing.
  skew=2*H+10*M;
  const read=await h.tool(lead,'task_get',{id:t.task,report_from:0});
  const moved=await h.tool(lead,'goal_update',{key:'moving',revision:2,evidence:[{criterion:0,task:t.task,reason:'8ms',attempt:read.attempt,sha256:read.sha256,verdict:'accepted'}]});
  expect(moved).toMatchObject({progress:true,goal:{revision:3,criteria_met:1,finishable:true}});
  const reply=await h.tool(lead,'room_post',{room:followUpsRoom(repo),text:'Looking at the index next.',reply_to:stuckNote});
  h.hub.goalWakes!.check();
  expect(goalWakeEvents(db).filter(e=>e.type!=='hub.goal_state')).toHaveLength(2);
  const ledgerBefore=(await h.tool(lead,'goal_list',{repo})).goals;
  const s=session(db);
  const boardBefore=await boardRead(h.url,s);
  expect(boardBefore.goals.map(g=>[g.key,g.status])).toEqual([['moving','active'],['stuck','active'],['held','paused']]);
  // A real merge hold (pr_hold), given by the lead, kept in pr_hold with a private pr.held event.
  const held=await h.tool(lead,'pr_hold',{...pr,why:'HOLD-WHY wait for the join numbers.'});
  expect(held).toMatchObject({repo,number:5,held:{by:'lead',by_kind:'lead',why:'HOLD-WHY wait for the join numbers.'}});
  const holdRow=h.db.get<{at:number}>('pr_hold',{repo,number:5});
  expect(holdRow).toMatchObject({by:'lead',by_kind:'lead',why:'HOLD-WHY wait for the join numbers.'});
  const heldEvent=db.find<{seq:number,public:number}>('event',{type:'pr.held'},{order:'seq'});
  expect(heldEvent.map(e=>e.public)).toEqual([0]);
  const lastSeq=db.find<{seq:number}>('event',{},{order:'seq'}).at(-1)!.seq;
  db.checkpoint();
  await h.stop();db.close();

  // ---- After the restart, 45 minutes after the note: the start look puts the stuck goal to the advisor, once.
  skew=2*H+45*M;
  db=openDatabase(path);
  h=await boot(db);
  const after=()=>goalWakeEvents(db).filter(e=>e.seq>lastSeq);
  expect(after().map(e=>[e.type,e.d.key])).toEqual([['hub.goal_escalated','stuck']]);
  const up=after()[0]!;
  // The same episode as before the restart, the lead's reply carried as an acknowledgement; the events are private.
  expect(up.d).toMatchObject({key:'stuck',episode:stuckEpisode,round:0,reason:'no-tasks',note:stuckNote,acknowledged:{by:'lead',seq:reply.seq}});
  expect(goalWakeEvents(db).every(e=>e.public===0)).toBe(true);
  // No second note to the lead for either goal, no second question; another look writes nothing.
  h.hub.goalWakes!.check();h.hub.goalWakes!.check();
  expect(after()).toHaveLength(1);
  expect(goalWakeEvents(db).filter(e=>e.type==='hub.goal_idle').map(e=>e.d.key)).toEqual(['moving','stuck']);
  const notes=db.find<{data:string}>('event',{type:'room.message',subject:followUpsRoom(repo)},{order:'seq'}).map(e=>JSON.parse(e.data)).filter(m=>m.from?.name==='hub'&&m.goal);
  expect(notes.map(m=>m.goal)).toEqual(['moving','stuck']);

  // The advisor's list has the stuck goal's question, by key, and nothing of the moving or held goal.
  const wanted=JSON.stringify(await h.tool(advisor,'advice_wanted',{}));
  expect(wanted).toContain('@advisor The lead\'s goal stuck');
  expect(wanted).toContain(CONTROL_ROOM);
  expect(wanted).toContain('the lead replied');
  expect(wanted).not.toContain('goal moving');
  expect(wanted).not.toContain('goal held');
  expect(wanted).not.toContain('STUCK-TITLE');
  const questions=db.find<{data:string}>('event',{type:'room.message',subject:CONTROL_ROOM},{order:'seq'}).map(e=>JSON.parse(e.data)).filter(m=>m.kind==='question'&&m.goal);
  expect(questions.map(m=>m.goal)).toEqual(['stuck']);

  // The ledger as it was: holds intact (still paused, same revision), the moving goal's progress kept; the board
  // reads the same after the restart, with the same session.
  expect((await h.tool(lead,'goal_list',{repo})).goals).toEqual(ledgerBefore);
  expect(await h.tool(lead,'goal_get',{key:'held'})).toMatchObject({status:'paused',blocker:'',revision:2});
  const boardAfter=await boardRead(h.url,s);
  expect(boardAfter.goals).toEqual(boardBefore.goals);
  expect(boardAfter.goals.find(g=>g.key==='held')).toMatchObject({status:'paused',blocker:'',revision:2});
  expect(boardAfter.goals.find(g=>g.key==='moving')!.progress_at).toBeGreaterThan(boardAfter.goals.find(g=>g.key==='stuck')!.progress_at!);

  // Nothing dispatched: no task, no attempt, no hold, no goal write by the hub since the restart.
  expect(h.db.count('task',{})).toBe(tasks);
  expect(h.db.count('attempt',{})).toBe(attempts);
  // The merge hold as it was given: the same row, not released nor replaced; the hub still says it is held.
  expect(h.db.count('pr_hold',{})).toBe(1);
  expect(h.db.get('pr_hold',{repo,number:5})).toEqual(holdRow);
  expect(h.hub.prs!.held(repo,5).held).toEqual({by:'lead',by_kind:'lead',why:'HOLD-WHY wait for the join numbers.',at:holdRow!.at});
  const status=await h.tool(lead,'pr_status',pr);
  expect(status.ready_to_merge).toBe(false);
  expect(status.blockers).toContainEqual(expect.objectContaining({kind:'held'}));
  expect(db.find<{seq:number,type:string}>('event',{},{order:'seq'}).filter(e=>e.seq>lastSeq&&/^(pr|draft)\.(held|released)$/.test(e.type))).toEqual([]);
  // The goal wakes never name the hold.
  expect(JSON.stringify(goalWakeEvents(db))).not.toContain('HOLD-WHY');
  const since=db.find<{type:string}>('event',{},{order:'seq'}).filter((e:any)=>e.seq>lastSeq).map(e=>e.type);
  expect(since.filter(x=>x.startsWith('task.')||x.startsWith('attempt.')||x.startsWith('goal.'))).toEqual([]);
  expect(JSON.stringify(goalWakeEvents(db))).not.toContain('PRIVATE');
  await h.stop();
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
},30000);
