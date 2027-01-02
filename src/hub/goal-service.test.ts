import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {Rdb} from './rdb';
import {store} from './store';
import {reportDigest} from './context';
import {access,type Who} from './access';
import type {GitHubApp} from './github-app';
import {webAuth,SESSION_COOKIE} from './web-auth';
import {goalLedger} from './goals';
import {goalBoard,GOALS_PATH,goalView as oldView} from './goal-board';
import {goalService,goalView,GoalServiceError,viewLimits,ACL_REPOS,FINDING_MAX,type GoalActor,type GoalViewerAuthority,type GoalsAnswer} from './goal-service';

// The goal application service (goal-service.ts): one boundary for the lead's writes and reads, the advisor's reads and
// a person's private board projection, over the goal ledger as it keeps verdicts, findings, next_actor and
// criteria_revision. Everything is synthetic and headless: no network (GitHub's answers are a fake app or a fake
// authority), permissions changed in place.

const repo='octo/lab',T=1_800_000_000_000;
const lead:GoalActor={kind:'brain',name:'lead-token',scope:'lead'};
const advisor:GoalActor={kind:'brain',name:'advisor-token',scope:'advisor'};
const operatorToken:GoalActor={kind:'brain',name:'op-token',scope:'operator'};
const person=(login:string):GoalActor=>({kind:'person',login,account:1});

/** A fake of access.ts for viewers: operators and maintainers by login, repositories GitHub does not answer; changeable. */
function fakeViewers(o:{operators?:string[],maintainers?:Record<string,string[]>,failing?:string[]}={}){
 const state={operators:new Set(o.operators??['boss']),maintainers:o.maintainers??{},failing:new Set(o.failing??[])};
 const asked:string[]=[];
 const login=(w:Who)=>w.kind==='person'?w.login:'';
 const authority:GoalViewerAuthority={
  operator:w=>w.kind==='lead'||state.operators.has(login(w)),
  prepare:async(w,repos=[])=>{for(const r of repos)asked.push(`${login(w)} ${r}`)},
  maintains:(w,r)=>authority.operator(w)||(!state.failing.has(r.toLowerCase())&&(state.maintainers[r.toLowerCase()]??[]).includes(login(w))),
  unsure:(w,r)=>!authority.operator(w)&&state.failing.has(r.toLowerCase()),
 };
 return {authority,state,asked};
}

function world(db:Rdb=new Rdb(),viewers:GoalViewerAuthority=fakeViewers().authority){
 const clock={t:1000},s=store(db,()=>clock.t),ledger=goalLedger(s);
 const svc=goalService({ledger,viewers,now:()=>T});
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'design',title:'t',state:'open',created_at:1,...o}).id as number;
 const finish=(id:number,output:string)=>{
  const n=(db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts)+1;
  db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:n,output});
  return {attempt:n,sha256:reportDigest(output)};
 };
 const events=()=>db.find<{type:string,public:number,data:string}>('event',{},{order:'seq'}).filter(e=>e.type.startsWith('goal.'));
 const rev=(key='speed')=>ledger.told(key).revision;
 const create=(a:Record<string,unknown>={})=>svc.create(lead,{key:'speed',repo,title:'Make the join fast',criteria:['p50 under 10ms','no result changes'],budget:5,next:'Measure the join',...a});
 /** A goal with evidence on both criteria, holding: criterion 0 accepted with a finding, criterion 1 unassessed. */
 const evidenced=(key='speed',o:Record<string,unknown>={})=>{
  create({key,...o});
  const t1=task({repo:(o.repo as string)??repo}),t2=task({repo:(o.repo as string)??repo}),r1=finish(t1,'report one'),r2=finish(t2,'report two');
  svc.update(lead,{key,revision:rev(key),link:[t1,t2],evidence:[
   {criterion:0,task:t1,reason:'private lead reason',attempt:r1.attempt,sha256:r1.sha256,verdict:'accepted',finding:'p50 is 7 ms on the synthetic load'},
   {criterion:1,task:t2,reason:'another private reason'}]});
  return {t1,t2,r1,r2};
 };
 return {db,s,ledger,svc,clock,task,finish,events,create,evidenced,rev};
}
function refused(f:()=>unknown,code:string,text:string|RegExp){
 let e:unknown;
 try{f()}catch(x){e=x}
 expect(e).toBeInstanceOf(GoalServiceError);
 expect((e as GoalServiceError).code).toBe(code as never);
 expect((e as Error).message).toMatch(text);
}
async function refusedAsync(p:Promise<unknown>,code:string,text:string|RegExp){
 let e:unknown;
 try{await p}catch(x){e=x}
 expect(e).toBeInstanceOf(GoalServiceError);
 expect((e as GoalServiceError).code).toBe(code as never);
 expect((e as Error).message).toMatch(text);
}

test('roles as MCP has them: the lead writes and reads, the advisor only reads, nobody else; the board is for people',async()=>{
 const w=world();
 w.create();
 const count=w.events().length;
 for(const a of [advisor,operatorToken,person('boss'),{kind:'agent'} as GoalActor,{kind:'anonymous'} as GoalActor]){
  refused(()=>w.svc.create(a,{key:'x',repo,title:'t',criteria:['c'],budget:1,next:'n'}),'forbidden','Only the lead keeps goals');
  refused(()=>w.svc.update(a,{key:'speed',revision:1,title:'no'}),'forbidden','Only the lead keeps goals');
 }
 // The role is checked before the arguments, as goal_create and goal_update do it.
 refused(()=>w.svc.create(advisor,{}),'forbidden','Only the lead keeps goals');
 refused(()=>w.svc.update(advisor,{evidence:[{finding:'\u202e'}]}),'forbidden','Only the lead keeps goals');
 for(const a of [operatorToken,person('boss'),{kind:'agent'} as GoalActor]){
  refused(()=>w.svc.get(a,'speed'),'forbidden','Only the lead and the advisor read goals');
  refused(()=>w.svc.list(a),'forbidden','Only the lead and the advisor read goals');
  refused(()=>w.svc.list(a,{status:'nope'}),'forbidden','Only the lead and the advisor read goals');
 }
 expect(w.events()).toHaveLength(count);
 expect(w.svc.get(advisor,'speed').key).toBe('speed');
 expect(w.svc.list(advisor).goals.map(g=>g.key)).toEqual(['speed']);
 await refusedAsync(w.svc.viewerGoals(lead),'forbidden','people signed in');
 await refusedAsync(w.svc.viewerGoals({kind:'agent'}),'forbidden','people signed in');
 await refusedAsync(w.svc.viewerGoals({kind:'anonymous'}),'unauthenticated','sign in on the board');
 await refusedAsync(w.svc.viewerGoals(person('boss'),{repo:'not a repo'}),'invalid','repo: owner/name');
});

test('lead and advisor DTOs are the ledger\'s as they are; writes pass straight through, revision and replay the ledger\'s',()=>{
 const w=world();
 const made=w.create({next_actor:'worker'});
 expect(made).toMatchObject({replayed:false,goal:{key:'speed',revision:1,criteria_revision:1,next_actor:'worker'}});
 expect(w.svc.get(lead,'speed')).toEqual(w.ledger.told('speed'));
 expect(w.svc.list(advisor,{repo})).toEqual({goals:w.ledger.list({repo})});
 // The same create again: the ledger's replay; another under the key: refused.
 expect(w.create({next_actor:'worker'})).toMatchObject({replayed:true});
 refused(()=>w.create({title:'Other'}),'invalid','exists already');
 // update: the ledger checks the revision and replays the same call; the service adds nothing of its own.
 const u=w.svc.update(lead,{key:'speed',revision:1,title:'Faster join'});
 expect(u).not.toBeInstanceOf(Promise);
 expect(u).toMatchObject({replayed:false,goal:{revision:2,title:'Faster join'}});
 expect(w.svc.update(lead,{key:'speed',revision:1,title:'Faster join'})).toMatchObject({replayed:true,goal:{revision:2}});
 refused(()=>w.svc.update(lead,{key:'speed',revision:1,title:'Stale'}),'conflict','is at revision 2, not 1');
 refused(()=>w.svc.update(lead,{key:'speed',title:'No revision'}),'invalid','revision is a whole number');
 refused(()=>w.svc.get(lead,'nope'),'not_found','No goal nope: create it with goal_create');
 refused(()=>w.svc.get(lead,'Bad Key'),'invalid','key is 1 to 64');
 refused(()=>w.svc.list(lead,{status:'nope'}),'invalid','status is active, blocked, paused, done');
 refused(()=>w.svc.list(lead,{repo:5}),'invalid','repo is owner/name');
 // Only the ledger's own events: created, updated; nothing of the service's.
 expect(w.events().map(e=>e.type)).toEqual(['goal.created','goal.updated']);
 // One outer transaction: the service's writes join it, and an undone one leaves nothing.
 expect(()=>w.s.write(()=>{w.svc.update(lead,{key:'speed',revision:2,title:'Undone'});throw Error('undo')})).toThrow('undo');
 expect(w.svc.get(lead,'speed')).toMatchObject({revision:2,title:'Faster join'});
});

test('findings: at most 280 Unicode characters, one line, no C0, C1, bidi or line controls, refused without writes',()=>{
 const w=world();
 const {t1,r1}=w.evidenced();
 const before=w.events().length;
 const assess=(finding:unknown)=>()=>w.svc.update(lead,{key:'speed',revision:w.rev(),evidence:[{criterion:0,task:t1,reason:'r',attempt:r1.attempt,sha256:r1.sha256,verdict:'partial',finding}]});
 for(const bad of ['two\nlines','tab\there','c1 \u0085 next line','c1 \u009b csi','bidi \u202e override','isolate \u2066x\u2069','mark \u200f','arabic \u061c mark','line \u2028 sep','para \u2029 sep'])
  refused(assess(bad),'invalid','one line, no control characters');
 refused(assess('x'.repeat(FINDING_MAX+1)),'invalid',`1 to ${FINDING_MAX} characters`);
 expect(w.events()).toHaveLength(before);
 // Counted as given, as the ledger counts it: 280 with padding is refused; exactly 280 is taken.
 refused(assess(' '+'y'.repeat(FINDING_MAX)),'invalid',`1 to ${FINDING_MAX} characters`);
 expect(w.events()).toHaveLength(before);
 const ok=w.svc.update(lead,{key:'speed',revision:w.rev(),evidence:[{criterion:0,task:t1,reason:'r',attempt:r1.attempt,sha256:r1.sha256,verdict:'partial',finding:'y'.repeat(FINDING_MAX)}]});
 expect(ok.goal.evidence[0]).toMatchObject({verdict:'partial',finding:'y'.repeat(FINDING_MAX)});
 const astral="😀".repeat(FINDING_MAX);
 expect((assess(astral)() as any).goal.evidence[0].finding).toBe(astral);
 refused(assess(astral+"a"),"invalid",`1 to ${FINDING_MAX} characters`);
});

test('completion on accepted, fresh evidence only, as the ledger rules; next_actor and criteria_revision as it keeps them',()=>{
 const w=world();
 const {t2,r2}=w.evidenced();
 refused(()=>w.svc.update(lead,{key:'speed',revision:w.rev(),status:'done'}),'invalid','unassessed, not accepted');
 w.svc.update(lead,{key:'speed',revision:w.rev(),evidence:[{criterion:1,task:t2,reason:'r',attempt:r2.attempt,sha256:r2.sha256,verdict:'partial',finding:'reads only'}]});
 refused(()=>w.svc.update(lead,{key:'speed',revision:w.rev(),status:'done'}),'invalid','partial, not accepted');
 w.svc.update(lead,{key:'speed',revision:w.rev(),next_actor:'advisor'});
 expect(w.svc.get(lead,'speed').next_actor).toBe('advisor');
 // A new next without next_actor clears it (the ledger's rule); restated, it stays.
 w.svc.update(lead,{key:'speed',revision:w.rev(),next:'Check writes',next_actor:'worker'});
 expect(w.svc.get(lead,'speed').next_actor).toBe('worker');
 w.svc.update(lead,{key:'speed',revision:w.rev(),next:'Check writes again'});
 expect(w.svc.get(lead,'speed').next_actor).toBeNull();
 // criteria_revision moves with an effective criteria change.
 const cr=w.svc.get(lead,'speed').criteria_revision;
 w.svc.update(lead,{key:'speed',revision:w.rev(),criteria:['p50 under 10ms','no result changes','p99 under 50ms']});
 expect(w.svc.get(lead,'speed').criteria_revision).toBe(w.rev());
 expect(w.rev()).toBeGreaterThan(cr);
});

// ---- The board's private projection ----------------------------------------------------------------------------

function boardWorld(v=fakeViewers({maintainers:{'octo/lab':['maya'],'octo/beta':['maya','carl']}})){
 const w=world(new Rdb(),v.authority);
 const e=w.evidenced('speed');
 w.svc.update(lead,{key:'speed',revision:w.rev(),next_actor:'worker'});
 w.create({key:'beta-goal',repo:'octo/beta'});
 w.create({key:'gamma-goal',repo:'other/gamma'});
 return {...w,...e,v};
}

test('what the board reads: verdict and finding only on valid evidence, next_actor and criteria_revision, no private text',async()=>{
 const w=boardWorld();
 const op=await w.svc.viewerGoals(person('boss'));
 expect(op).toMatchObject({scope:'operator',repo:null,more:0,partial:null,at:T});
 expect(op.goals.map(g=>g.key)).toEqual(['beta-goal','speed','gamma-goal']);
 expect(w.v.asked).toEqual([]);
 const speed=op.goals.find(g=>g.key==='speed')!;
 expect(speed).toMatchObject({next_actor:'worker',criteria_revision:1});
 expect(speed.evidence).toEqual([
  {state:'valid',task:w.t1,attempt:1,verdict:'accepted',finding:'p50 is 7 ms on the synthetic load'},
  {state:'valid',task:w.t2,attempt:1,verdict:null,finding:null}]);
 const text=JSON.stringify(op);
 for(const secret of ['private lead reason','another private reason',w.r1.sha256,'sha256','reason','"stale":"','"stale":null'])expect(text).not.toContain(secret);
 // A stale report: stale, no verdict or finding, and never why.
 w.db.update('task',{id:w.t1},{state:'open'});
 const after=(await w.svc.viewerGoals(person('boss'))).goals.find(g=>g.key==='speed')!;
 expect(after.evidence[0]).toEqual({state:'stale',task:w.t1,attempt:1,verdict:null,finding:null});
 expect(JSON.stringify(after)).not.toContain('not done');
 // Reworded criteria: a new criteria_revision, and the reworded one has no evidence.
 w.db.update('task',{id:w.t1},{state:'done'});
 w.svc.update(lead,{key:'speed',revision:w.rev(),criteria:['p50 under 8ms','no result changes']});
 const reworded=(await w.svc.viewerGoals(person('boss'))).goals.find(g=>g.key==='speed')!;
 expect(reworded.criteria_revision).toBe(w.rev());
 expect(reworded.evidence[0]).toMatchObject({state:'missing',verdict:null,finding:null});
 // A maintainer: their repositories only; a contributor: nothing; a repository asked for and not theirs: forbidden.
 expect((await w.svc.viewerGoals(person('maya'))).goals.map(g=>g.key)).toEqual(['beta-goal','speed']);
 expect((await w.svc.viewerGoals(person('carl'))).goals.map(g=>g.key)).toEqual(['beta-goal']);
 expect(await w.svc.viewerGoals(person('nobody'))).toMatchObject({scope:'maintainer',goals:[],more:0,partial:null});
 await refusedAsync(w.svc.viewerGoals(person('carl'),{repo:'octo/lab'}),'forbidden','not a maintainer of this repository');
 expect((await w.svc.viewerGoals(person('maya'),{repo:'OCTO/LAB'})).goals.map(g=>g.key)).toEqual(['speed']);
});

test('old and odd ledger goals: no criteria_revision, next_actor, verdict or finding read as 1, none and unassessed',()=>{
 const legacy={key:'old',repo,title:'Legacy',criteria:['a','b','c','d'],priority:0,budget:3,tasks:[1],status:'active',next:'n',blocker:'',
  updated_at:5,progress_at:5,revision:4,
  evidence:[{task:1,attempt:1,stale:null},{task:1,attempt:1,stale:null,verdict:'approved',finding:'unknown verdict'},
   {task:1,attempt:1,stale:null,finding:'finding without a verdict'},{task:1,attempt:2,stale:'task 1 is open',verdict:'accepted',finding:'stale'}]};
 const v=goalView(legacy)!;
 expect(v).toMatchObject({criteria_revision:1,next_actor:null});
 expect(v.evidence.map(e=>[e.state,e.verdict,e.finding])).toEqual([['valid',null,null],['valid',null,null],['valid',null,null],['stale',null,null]]);
 expect(goalView({...legacy,next_actor:'boss',criteria_revision:0})).toMatchObject({next_actor:null,criteria_revision:1});
 // A done goal waits on nobody, whatever was kept.
 expect(goalView({...legacy,status:'done',next_actor:'lead'})!.next_actor).toBeNull();
 // A finding kept with controls (from before the ledger refused them) leaves as one clean, bounded line.
 const dirty=goalView({...legacy,evidence:[{task:1,attempt:1,stale:null,verdict:'rejected',finding:'a\u202eb\u0085c\nd\u2028e '+'z'.repeat(400)}]})!;
 expect(dirty.evidence[0]!.finding).toStartWith('a b c d e z');
 expect([...dirty.evidence[0]!.finding!]).toHaveLength(FINDING_MAX);
 expect(dirty.evidence[0]!.finding).toEndWith('…');
 // The route has no projection of its own: goal-board.ts names the service's, so there is one for the board.
 expect(oldView).toBe(goalView);
});

test('changed permissions take effect on the next read; GitHub not answering is unavailable or partial, never a guess',async()=>{
 const w=boardWorld();
 expect((await w.svc.viewerGoals(person('carl'))).goals.map(g=>g.key)).toEqual(['beta-goal']);
 w.v.state.maintainers['octo/lab']=['maya','carl'];
 w.v.state.maintainers['octo/beta']=['maya'];
 expect((await w.svc.viewerGoals(person('carl'))).goals.map(g=>g.key)).toEqual(['speed']);
 w.v.state.operators.add('carl');
 expect(await w.svc.viewerGoals(person('carl'))).toMatchObject({scope:'operator'});
 w.v.state.operators.delete('carl');
 w.v.state.failing.add('octo/lab');
 expect(await w.svc.viewerGoals(person('carl'))).toMatchObject({scope:'maintainer',goals:[],partial:{repos:1}});
 await refusedAsync(w.svc.viewerGoals(person('carl'),{repo:'octo/lab'}),'unavailable','GitHub did not answer; try again');
});

test('independent goals: one goal\'s verdict, finding and next_actor never show on another on the same report',async()=>{
 const w=world();
 const a=w.evidenced('alpha');
 w.create({key:'beta'});
 w.svc.update(lead,{key:'beta',revision:1,link:[a.t1],evidence:[{criterion:0,task:a.t1,reason:'same report',attempt:a.r1.attempt,sha256:a.r1.sha256,verdict:'rejected',finding:'not for beta'}]});
 w.svc.update(lead,{key:'alpha',revision:w.rev('alpha'),next_actor:'person'});
 const got=(await w.svc.viewerGoals(person('boss'))).goals;
 const by=(k:string)=>got.find(g=>g.key===k)!;
 expect(by('alpha')).toMatchObject({next_actor:'person',evidence:[{verdict:'accepted',finding:'p50 is 7 ms on the synthetic load'},{verdict:null}]});
 expect(by('beta')).toMatchObject({next_actor:null,evidence:[{verdict:'rejected',finding:'not for beta'},{state:'missing'}]});
});

test('truncation and counts are of what the viewer may see only: nothing of another repository leaks, not even how many',async()=>{
 const v=fakeViewers({maintainers:{'octo/lab':['maya']}});
 const w=world(new Rdb(),v.authority);
 for(let i=0;i<viewLimits.goals+30;i++)w.create({key:`other-${String(i).padStart(3,'0')}`,repo:'octo/hidden'});
 w.create({key:'mine',repo});
 const maya=await w.svc.viewerGoals(person('maya'));
 expect(maya).toMatchObject({scope:'maintainer',more:0,partial:null});
 expect(maya.goals.map(g=>g.key)).toEqual(['mine']);
 expect(JSON.stringify(maya)).not.toContain('hidden');
 const boss=await w.svc.viewerGoals(person('boss'));
 expect(boss.goals).toHaveLength(viewLimits.goals);
 expect(boss.more).toBe(31);
 const many=world(new Rdb(),v.authority);
 for(let i=0;i<ACL_REPOS+3;i++)many.create({key:`g${i}`,repo:`octo/r${String(i).padStart(3,'0')}`});
 expect(await many.svc.viewerGoals(person('maya'))).toMatchObject({goals:[],partial:{repos:3}});
});

test('parity: GET /private/v1/goals answers what the service reads, verdicts included, over the real access.ts and a fake GitHub',async()=>{
 const db=new Rdb();
 for(const [i,r] of ['octo/lab','octo/beta','other/gamma'].entries())db.insert('projects',{repo_id:i+1,full_name:r,installation_id:9,active:1,synced_at:0});
 const asked:string[]=[];
 const app={installationCall:async(_:number,__:string,path:string)=>{
  const m=/^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/.exec(path)!;
  asked.push(`${m[2]} ${m[1]}`);
  if(m[1]==='other/gamma')throw Error('GitHub is away');
  return {status:200,body:{permission:m[1]==='octo/lab'&&m[2]==='maya'?'write':'read',user:{id:1}}};
 }} as unknown as GitHubApp;
 const acl=access(db,app,new Set(['boss']),{now:()=>T,log:()=>{}});
 const w=world(db,acl);
 w.evidenced('speed');
 w.create({key:'beta-goal',repo:'octo/beta'});
 w.create({key:'gamma-goal',repo:'other/gamma'});
 w.svc.update(lead,{key:'gamma-goal',revision:1,status:'blocked',blocker:'waiting',next:''});
 const web=webAuth(db,{origin:'https://hub.example.test',now:()=>T});
 const route=goalBoard({goals:w.svc,web});
 const sessions=new Map<string,{sid:string,csrf:string}>();
 for(const [n,login] of ['boss','maya','carl'].entries()){
  const sid=createHash('sha256').update(login).digest('base64url').slice(0,43),csrf='c'.repeat(20)+login;
  db.insert('web_session',{id:createHash('sha256').update(sid).digest('hex'),account:1000+n,login,csrf,created_at:T,expires_at:T+3600_000});
  sessions.set(login,{sid,csrf});
 }
 const viaRoute=async(login:string,q='')=>{
  const s=sessions.get(login)!;
  const r=(await route(new Request('https://hub.example.test'+GOALS_PATH+q,{headers:{cookie:`${SESSION_COOKIE}=${s.sid}`,'x-kinetic-csrf':s.csrf}}),GOALS_PATH))!;
  return {status:r.status as number|undefined,body:await r.json() as unknown};
 };
 for(const [login,account] of [['boss',1000],['maya',1001],['carl',1002]] as const){
  for(const q of [{},{repo:'octo/lab'},{repo:'other/gamma'}]){
   const mine:{status:number|undefined,body:unknown}=await w.svc.viewerGoals({kind:'person',login,account},q).then(a=>({status:200,body:a as unknown}),(e:GoalServiceError)=>({status:{forbidden:403,unavailable:503,invalid:400}[e.code as string],body:{error:e.message}}));
   expect(mine).toEqual(await viaRoute(login,q.repo?`?repo=${q.repo}`:''));
  }
 }
 expect(asked.length).toBeGreaterThan(0);
 // What the route sends now: the lead's verdict and finding on holding evidence, criteria_revision; the private reason never.
 const sent=await viaRoute('maya','?repo=octo/lab');
 expect((sent.body as GoalsAnswer).goals).toEqual([expect.objectContaining({key:'speed',criteria_revision:1,next_actor:null,
  evidence:[{state:'valid',task:expect.any(Number),attempt:1,verdict:'accepted',finding:'p50 is 7 ms on the synthetic load'},{state:'valid',task:expect.any(Number),attempt:1,verdict:null,finding:null}]})]);
 expect(JSON.stringify(sent.body)).not.toContain('private lead reason');
});
