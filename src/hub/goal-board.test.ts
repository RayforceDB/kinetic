import {expect,mock,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {Rdb} from './rdb';
import {access} from './access';
import type {GitHubApp} from './github-app';
import {webAuth,SESSION_COOKIE} from './web-auth';
import {store} from './store';
import {reportDigest} from './context';
import {goalLedger,goalLimits} from './goals';
import {ACL_REPOS,GOALS_PATH,goalBoard,goalView,viewLimits as limits,viewOrder as goalOrder,sameToken,type GoalsAnswer,type LedgerGoal} from './goal-board';
import {goalService} from './goal-service';
import * as page from '../../board/src/goals';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

// The goals board (goal-board.ts, board/src/goals.ts): who may read a project's goals, and what of a goal leaves the hub.
// Goals, people, sessions and GitHub's answers are all synthetic.

const origin='https://hub.example.test',T=1_800_000_000_000;
const goal=(o:Partial<LedgerGoal>&Record<string,unknown>={}):LedgerGoal=>({
 key:'g-ingest',repo:'octo/alpha',title:'Faster ingest',criteria:['p95 under 2 s','no lost rows'],priority:1,budget:4,tasks:[11,12],
 evidence:[{criterion:'p95 under 2 s',task:11,attempt:2,sha256:'ab'.repeat(32),reason:'lead-only reason',recorded_at:T,revision:2,stale:null},null],
 status:'active',next:'Profile the parser',blocker:'',updated_at:T-60_000,progress_at:T-3_600_000,revision:3,...o} as LedgerGoal);
const fixtures:LedgerGoal[]=[
 goal(),
 goal({key:'g-docs',title:'Docs for the API',status:'blocked',blocker:'Waiting on the schema decision',next:'Write the reference',priority:2,tasks:[13,14,15],budget:3}),
 goal({key:'g-old',title:'Drop legacy flags',status:'done',next:'',priority:0,tasks:[9],evidence:[{task:9,attempt:1,stale:null},{task:9,attempt:1,stale:null}]}),
 goal({key:'g-beta',repo:'octo/beta',title:'Beta goal',priority:1,tasks:[]}),
 goal({key:'g-gamma',repo:'other/gamma',title:'Gamma goal',status:'paused',blocker:'Operator paused it'}),
];

// A hub's pieces as the route sees them: sessions in the database, access as GitHub answers for octo/alpha.
// more: further projects; failing: repositories whose permission GitHub does not answer; csrf: a person's token, if not the usual.
function world(goals:readonly unknown[]=fixtures,o:{operators?:string[],maintainers?:Record<string,string[]>,more?:string[],failing?:Set<string>,csrf?:Record<string,string>}={}){
 const db=new Rdb();
 const sids=new Map<string,{sid:string,csrf:string}>();
 let n=0;
 const person=(login:string)=>{
  const sid=createHash('sha256').update(login).digest('base64url').slice(0,43),csrf=o.csrf?.[login]??'c'.repeat(20)+login;
  db.insert('web_session',{id:createHash('sha256').update(sid).digest('hex'),account:1000+(++n),login,csrf,created_at:T,expires_at:T+3600_000});
  sids.set(login,{sid,csrf});
 };
 for(const [i,r] of ['octo/alpha','octo/beta','other/gamma',...o.more??[]].entries())db.insert('projects',{repo_id:i+1,full_name:r,installation_id:9,active:1,synced_at:0});
 const maintainers=o.maintainers??{'octo/alpha':['maya'],'octo/beta':[]};
 const asked:string[]=[];
 const app={installationCall:async(_:number,__:string,path:string)=>{
  const m=/^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/.exec(path)!;
  asked.push(`${m[2]} ${m[1]}`);
  if(o.failing?.has(m[1]!))throw Error('GitHub is away');
  const ok=(maintainers[m[1]!]??[]).includes(m[2]!);
  return ok?{status:200,body:{permission:'write',user:{id:1}}}:{status:200,body:{permission:'read',user:{id:1}}};
 }} as unknown as GitHubApp;
 const acl=access(db,app,new Set(o.operators??['boss']),{now:()=>T,log:()=>{}});
 const web=webAuth(db,{origin,now:()=>T});
 // The route over the goal service, as the hub wires it, on a ledger that only lists these goals.
 const svc=goalService({ledger:{list:()=>goals} as never,viewers:acl,now:()=>T});
 const route=goalBoard({goals:svc,web});
 for(const l of ['boss','maya','carl'])person(l);
 const get=async(login:string|null,q='',h:Record<string,string>={})=>{
  const who=login?sids.get(login)!:null;
  const headers:Record<string,string>={...who?{cookie:`${SESSION_COOKIE}=${who.sid}`,'x-kinetic-csrf':who.csrf}:{},...h};
  return (await route(new Request(origin+GOALS_PATH+q,{headers}),GOALS_PATH))!;
 };
 return {get,asked,route,sids};
}
const keys=async(r:Response)=>((await r.json()) as GoalsAnswer).goals.map(g=>g.key);

test('only a signed-in operator or maintainer reads goals, each goal against its own repository',async()=>{
 const w=world();
 // An operator: every project's goals, blocked first, then by priority; nothing asked of GitHub.
 const op=await w.get('boss');
 expect(op.status).toBe(200);
 const a=(await op.json()) as GoalsAnswer;
 expect(a.scope).toBe('operator');
 expect(a.goals.map(g=>g.key)).toEqual(['g-docs','g-ingest','g-old','g-beta','g-gamma']);
 expect(w.asked).toEqual([]);
 // A maintainer of octo/alpha: its goals only, though GitHub was asked about each repository with goals.
 expect(await keys(await w.get('maya'))).toEqual(['g-docs','g-ingest','g-old']);
 expect(w.asked.sort()).toEqual(['maya octo/alpha','maya octo/beta','maya other/gamma']);
 // A person who maintains nothing here: nothing.
 const carl=await w.get('carl');
 expect(carl.status).toBe(200);
 expect(await keys(carl)).toEqual([]);
 // One repository, asked for.
 expect(await keys(await w.get('maya','?repo=OCTO/alpha'))).toEqual(['g-docs','g-ingest','g-old']);
 expect((await w.get('maya','?repo=octo/beta')).status).toBe(403);
 expect((await w.get('carl','?repo=octo/alpha')).status).toBe(403);
 expect(await keys(await w.get('boss','?repo=octo/beta'))).toEqual(['g-beta']);
 expect((await w.get('boss','?repo=../etc')).status).toBe(400);
});

test('no session, no token, another site or another method reads nothing; nothing is stored on the way',async()=>{
 const w=world();
 const anon=await w.get(null);
 expect(anon.status).toBe(401);
 expect(await anon.text()).not.toContain('g-');
 const maya=w.sids.get('maya')!;
 // The session without its CSRF token (a link or a form from elsewhere), or with another person's.
 expect((await w.get(null,'',{cookie:`${SESSION_COOKIE}=${maya.sid}`})).status).toBe(403);
 expect((await w.get(null,'',{cookie:`${SESSION_COOKIE}=${maya.sid}`,'x-kinetic-csrf':w.sids.get('boss')!.csrf})).status).toBe(403);
 expect((await w.get('boss','',{'sec-fetch-site':'cross-site'})).status).toBe(403);
 expect((await w.get('boss','',{'sec-fetch-site':'same-origin'})).status).toBe(200);
 const post=await w.route(new Request(origin+GOALS_PATH,{method:'POST'}),GOALS_PATH);
 expect(post!.status).toBe(405);
 expect(await w.route(new Request(origin+'/api/v1/goals'),'/api/v1/goals')).toBeUndefined();
 for(const r of [anon,await w.get('boss'),await w.get('maya')]){
  expect(r.headers.get('cache-control')).toBe('no-store, private');
  expect(r.headers.get('vary')).toContain('Cookie');
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
 }
});

test('what leaves the hub is the projection, checked and clipped, never the ledger goal as it is',async()=>{
 const secret={key:'g-x',repo:'octo/alpha',title:'T\u0000itle'+'x'.repeat(500),criteria:[...Array(30)].map((_,i)=>`c${i}`),priority:Number.NaN,budget:2,
  tasks:[5,5,6,-1,1.5,'7',8],status:'active',next:'go\u2028on',blocker:'hidden unless blocked',updated_at:T,progress_at:0,revision:1,
  token:'ghs_secret',prompt:'private prompt',owner_email:'x@example.test'};
 const v=goalView(secret)!;
 expect(Object.keys(v).sort()).toEqual(['blocker','budget','criteria','criteria_more','criteria_revision','next_actor','done_stale','evidence','evidence_count','full','key','next','priority','progress_at','repo','revision','status','tasks','tasks_more','title','updated_at','used'].sort());
 expect(JSON.stringify(v)).not.toMatch(/ghs_secret|private prompt|example\.test|hidden unless/);
 expect(v.title.length).toBe(limits.title);
 // Cut, and it shows: the title ends in an ellipsis; the criteria past the limit are counted, not dropped unsaid.
 expect(v.title.startsWith('T itle')).toBe(true);
 expect(v.title.endsWith('…')).toBe(true);
 expect(goalView({...secret,title:'Short'})!.title).toBe('Short');
 expect(v.criteria.length).toBe(limits.criteria);
 expect(v.criteria_more).toBe(30-limits.criteria);
 expect(v.tasks_more).toBe(0);
 // More linked tasks than are sent: the rest counted, and the budget measured against all of them.
 const many=goalView({...secret,tasks:[...Array(70)].map((_,i)=>i+1),budget:100})!;
 expect([many.tasks.length,many.tasks_more,many.used,many.full]).toEqual([limits.tasks,70-limits.tasks,70,false]);
 expect(page.moreLine(many.tasks_more,'linked task')).toBe('and 20 more linked tasks not shown');
 expect(page.moreLine(1,'criterion','criteria')).toBe('and 1 more criterion not shown');
 expect(page.moreLine(0,'criterion','criteria')).toBe('');
 expect(v).toMatchObject({priority:0,tasks:[5,6,8],used:3,budget:2,full:true,next:'go on',blocker:'',progress_at:null});
 // Not whole enough to show: no goal.
 for(const bad of [null,'g',{...secret,repo:'not a repo'},{...secret,status:'exploded'},{...secret,key:''},{...secret,key:'a\nb'},{...secret,updated_at:'yesterday'},{...secret,revision:-1}])
  expect(goalView(bad)).toBeNull();
 // A broken goal in the ledger is left out; the rest are shown, and nothing else of the goal comes through the route.
 const w=world([secret,{oops:true},goal()]);
 const body=await (await w.get('boss')).text();
 expect(body).not.toMatch(/ghs_secret|private prompt|example\.test|oops/);
 expect(((JSON.parse(body)) as GoalsAnswer).goals.map(g=>g.key)).toEqual(['g-ingest','g-x']);   // priority 1 before 0 (NaN shown as 0)
});

test('the board shows each project\'s parallel goals, what is next or why blocked, last progress and the budget',()=>{
 const views=fixtures.map(goalView).filter(Boolean) as page.GoalView[];
 const projects=page.byProject(views);
 expect(projects.map(p=>[p.repo,p.goals.length])).toEqual([['octo/alpha',3],['octo/beta',1],['other/gamma',1]]);
 expect(page.projectLine(projects[0]!.goals)).toBe('2 goals in parallel · 1 blocked · 1 done · 1 at its linked-task budget');
 expect(page.projectLine(projects[1]!.goals)).toBe('1 goal under way');
 const [ingest,docs,old]=['g-ingest','g-docs','g-old'].map(k=>views.find(g=>g.key===k)!);
 expect(page.nowLine(ingest!)).toEqual({label:'Next',text:'Profile the parser'});
 expect(page.nowLine(docs!)).toEqual({label:'Blocked',text:'Waiting on the schema decision'});
 // The budget is of tasks linked to the goal: reaching it stops linking more to this goal, nothing else.
 expect(page.budgetLine(ingest!)).toBe('2 of 4 linked tasks');
 expect(page.budgetLine(docs!)).toBe('3 of 3 linked tasks · budget reached: no more tasks link to this goal until it is raised');
 expect(page.budgetLine(old!)).toBe('1 of 4 linked tasks');
 expect(ingest!.progress_at).toBe(T-3_600_000);
 expect(page.GOALS_PATH).toBe(GOALS_PATH);
});

const who=(o:{login?:string,id?:number,csrf?:string,operator?:boolean,maintains?:string[],repo?:string|null,out?:boolean}={}):page.GoalsWho=>({
 user:o.out?null:{login:o.login??'maya',id:o.id??7,csrf:o.csrf??'token-one'},viewer:{operator:o.operator??false,maintains:o.maintains??['octo/alpha']},repo:o.repo??null});
const answer=(o:Partial<page.GoalsAnswer>={}):page.GoalsAnswer=>({scope:'maintainer',repo:null,goals:[],more:0,partial:null,at:T,...o});

test('the page is mounted anew for each session, scope and repository, and starts loading, not signed out',()=>{
 const base=page.goalsMount(who());
 // The same identity keeps its page (a refresh, a re-render); case in the login or the repository changes nothing.
 expect(page.goalsMount(who()).key).toBe(base.key);
 expect(page.goalsMount(who({login:'MAYA',maintains:['Octo/Alpha']})).key).toBe(base.key);
 // Any of these is another page: another person, another sign-in of the same person, another scope, another repository.
 const others=[who({login:'carl'}),who({id:8}),who({csrf:'token-two'}),who({operator:true}),who({maintains:['octo/alpha','octo/beta']}),who({maintains:[]}),who({repo:'octo/alpha'}),who({repo:'octo/beta'})];
 const ks=others.map(w=>page.goalsMount(w).key);
 expect(new Set([base.key,...ks]).size).toBe(others.length+1);
 // The key never carries the session's token.
 for(const k of [base.key,...ks])expect(k).not.toContain('token-');
 const out=page.goalsMount(who({out:true}));
 expect(out).toEqual({key:'signed-out',id:null,csrf:'',repo:null});
 expect(page.goalsMount(who({repo:'octo/alpha'}))).toMatchObject({csrf:'token-one',repo:'octo/alpha'});
 // A freshly mounted page: loading for someone signed in, so no sign-in prompt flashes; signed out only when nobody is.
 expect(page.initialGoals(base.id)).toEqual({kind:'loading',id:base.id!});
 expect(page.initialGoals(null)).toEqual({kind:'signed-out'});
 // The view mounts its page under that key, and starts it at initialGoals.
 const src=readFileSync(join(import.meta.dir,'../../board/src/views/goals.tsx'),'utf8');
 expect(src).toContain('<GoalsPage key={m.key}');
 expect(src).toContain('useState<GoalsState>(() => initialGoals(id))');
});

test('nothing loaded for one identity is drawn for another: repository, session, person or scope',()=>{
 const id=(o:Parameters<typeof who>[0]={})=>page.goalsMount(who(o)).id!;
 const ready:page.GoalsState={kind:'ready',id:id(),answer:answer({goals:[goalView(fixtures[0])! as page.GoalView]})};
 expect(page.shownFor(ready,id())).toBe(ready);
 for(const other of [id({repo:'octo/beta'}),id({csrf:'token-two'}),id({login:'carl'}),id({operator:true}),id({maintains:[]})])
  expect(page.shownFor(ready,other)).toEqual({kind:'loading',id:other});
 expect(page.shownFor(ready,null)).toEqual({kind:'signed-out'});
 for(const s of [{kind:'refused',id:id(),why:'no'},{kind:'failed',id:id(),why:'no'}] as page.GoalsState[])
  expect(page.shownFor(s,id({repo:'octo/alpha'})).kind).toBe('loading');
});

test('the page asks with the session\'s token, and what comes back is for the identity that asked',async()=>{
 const sent:{url:string,init:RequestInit}[]=[];
 const fake=(status:number,body:unknown=null)=>(async(url:string,init:RequestInit)=>{sent.push({url,init});return Response.json(body,{status})}) as unknown as typeof fetch;
 expect(await page.loadGoals('id-1','tok','octo/alpha',fake(200,answer({repo:'octo/alpha'})))).toMatchObject({kind:'ready',id:'id-1'});
 expect(sent[0]!.url).toBe(`${GOALS_PATH}?repo=octo%2Falpha`);
 expect(sent[0]!.init).toMatchObject({credentials:'same-origin',cache:'no-store',headers:{'x-kinetic-csrf':'tok'}});
 expect(await page.loadGoals('id-1','tok',null,fake(401))).toEqual({kind:'signed-out'});
 expect(await page.loadGoals('id-1','tok',null,fake(403))).toMatchObject({kind:'refused',id:'id-1'});
 expect((await page.loadGoals('id-1','tok',null,fake(503))).kind).toBe('failed');
 expect((await page.loadGoals('id-1','tok',null,fake(200,{nope:1}))).kind).toBe('failed');
 const boom=(async()=>{throw Error('offline')}) as unknown as typeof fetch;
 expect(await page.loadGoals('id-1','tok',null,boom)).toEqual({kind:'failed',id:'id-1',why:'offline'});
});

test('CSRF tokens are compared as bytes: as many characters but more bytes is a refusal, not an error',async()=>{
 expect(sameToken('abc','abc')).toBe(true);
 expect(sameToken('abc','abd')).toBe(false);
 // Three characters each, three bytes against six: timingSafeEqual would throw on these were lengths counted in characters.
 expect('abc'.length).toBe('äbç'.length);
 expect(sameToken('abc','äbç')).toBe(false);
 expect(sameToken('äbç','abc')).toBe(false);
 expect(sameToken('äbç','äbç')).toBe(true);
 expect(sameToken('','')).toBe(true);
 // Through the route: a session whose token is multibyte, answered with one of as many ASCII characters.
 const w=world(fixtures,{csrf:{boss:'tökén-'+'x'.repeat(20)}});
 const boss=w.sids.get('boss')!;
 const ascii='t'+'o'+'k'+'e'+'n'+'-'+'x'.repeat(20);
 expect(ascii.length).toBe(boss.csrf.length);
 const r=await w.route(new Request(origin+GOALS_PATH,{headers:{cookie:`${SESSION_COOKIE}=${boss.sid}`,'x-kinetic-csrf':ascii}}),GOALS_PATH);
 expect(r!.status).toBe(403);
 // And a multibyte token against an ASCII session's of as many characters.
 const maya=w.sids.get('maya')!;
 const r2=await w.route(new Request(origin+GOALS_PATH,{headers:{cookie:`${SESSION_COOKIE}=${maya.sid}`,'x-kinetic-csrf':'é'+maya.csrf.slice(1)}}),GOALS_PATH);
 expect(r2!.status).toBe(403);
});

test('goals left out because access was not settled are marked partial, never silently missing',async()=>{
 // Past the cap: repositories beyond the first ACL_REPOS (by name) are never asked about, and counted.
 const extra=[...Array(ACL_REPOS+5)].map((_,i)=>`zz/r${String(i).padStart(3,'0')}`);
 const w=world([...fixtures,...extra.map((r,i)=>goal({key:`g-${i}`,repo:r}))],{more:extra,maintainers:{'octo/alpha':['maya'],'zz/r104':['maya']}});
 const m=(await (await w.get('maya')).json()) as GoalsAnswer;
 expect(m.goals.map(g=>g.key)).toEqual(['g-docs','g-ingest','g-old']);
 // 3 + 105 repositories, 100 asked: 8 left unsettled, zz/r104 (which maya maintains) among them.
 expect(m.partial).toEqual({repos:3+extra.length-ACL_REPOS});
 expect(new Set(w.asked).size).toBe(ACL_REPOS);
 expect(w.asked).not.toContain('maya zz/r104');
 expect(page.answerNotes(m as page.GoalsAnswer)).toEqual(['Partial: the goals of 8 projects are left out because whether you maintain them could not be checked now. Open a project\'s goals on their own, or try again later.']);
 // Asked for on its own, that project is checked and shown.
 expect(await keys(await w.get('maya','?repo=zz/r104'))).toEqual(['g-104']);
 // An operator reads them all, nothing partial or held back.
 const op=(await (await w.get('boss')).json()) as GoalsAnswer;
 expect([op.partial,op.more,op.goals.length]).toEqual([null,0,fixtures.length+extra.length]);
 expect(page.answerNotes(op as page.GoalsAnswer)).toEqual([]);
 // Past the goals' own limit, how many more is said.
 const lots=(await (await world([...Array(limits.goals+30)].map((_,i)=>goal({key:`g-${String(i).padStart(3,'0')}`})),{}).get('boss')).json()) as GoalsAnswer;
 expect([lots.goals.length,lots.more]).toEqual([limits.goals,30]);
 expect(page.answerNotes(lots as page.GoalsAnswer)).toEqual([`30 more goals are not shown: the hub sends the first ${limits.goals}.`]);
});

test('a project GitHub does not answer about is partial for a maintainer, and a retry for that project alone',async()=>{
 const w=world(fixtures,{failing:new Set(['octo/beta'])});
 const m=(await (await w.get('maya')).json()) as GoalsAnswer;
 expect(m.goals.map(g=>g.key)).toEqual(['g-docs','g-ingest','g-old']);
 expect(m.partial).toEqual({repos:1});
 expect(page.answerNotes(m as page.GoalsAnswer)[0]).toContain('the goals of 1 project are left out');
 expect((await w.get('maya','?repo=octo/beta')).status).toBe(503);
 // GitHub said no, plainly: refused, and nothing partial.
 expect((await w.get('maya','?repo=other/gamma')).status).toBe(403);
 expect((await (await w.get('carl','?repo=octo/alpha')).json() as {error:string}).error).toBe('not a maintainer of this repository');
 const full=(await (await w.get('maya')).json()) as GoalsAnswer;
 expect(full.partial).toEqual({repos:1});
 expect(((await (await world().get('maya')).json()) as GoalsAnswer).partial).toBeNull();
});

test('the board has a page for goals, all of them or one project\'s',async()=>{
 mock.module('react',()=>({useSyncExternalStore:(_:unknown,get:()=>unknown)=>get(),useEffect(){},useState:(v:unknown)=>[v,()=>{}]}));
 const {parse,goalsPath}=await import('../../board/src/route' as string);
 expect(parse('/goals')).toEqual({view:'goals'});
 expect(parse('/goals/octo/alpha')).toEqual({view:'goals',repo:'octo/alpha'});
 expect(parse('/goals/../x')).toEqual({view:'missing'});
 expect(goalsPath('octo/alpha')).toBe('/goals/octo/alpha');
});

test('within a status the higher priority comes first, as the goal ledger orders it; blocked still leads',()=>{
 const vs=[goal({key:'g-lo',priority:-3}),goal({key:'g-hi',priority:7}),goal({key:'g-mid',priority:1}),goal({key:'g-b',priority:1}),
  goal({key:'g-blk',status:'blocked',blocker:'x',priority:-100}),goal({key:'g-done',status:'done',priority:1000})].map(g=>goalView(g)!);
 expect(vs.sort(goalOrder).map(g=>g.key)).toEqual(['g-blk','g-hi','g-b','g-mid','g-lo','g-done']);
});

test('each criterion\'s evidence leaves as missing, valid or stale with its task and attempt, never a reason, report or digest',async()=>{
 const reason='lead-only reason',sha='cd'.repeat(32),why='task 21\'s report is of attempt 3 now, not 2';
 const g=goal({key:'g-ev',criteria:['a','\u0000','b','c'],
  evidence:[{task:21,attempt:2,sha256:sha,reason,stale:why,recorded_at:T,revision:2},{task:99,attempt:1,stale:null,sha256:sha,reason},null,{task:22,attempt:1,stale:null,sha256:sha,reason,output:'the report body'}] as unknown as LedgerGoal['evidence']});
 const v=goalView(g)!;
 // The control-character criterion is dropped with its own evidence: b keeps null, c keeps task 22.
 expect(v.criteria).toEqual(['a','b','c']);
 expect(v.evidence).toEqual([{state:'stale',task:21,attempt:2,verdict:null,finding:null},{state:'missing',task:null,attempt:null,verdict:null,finding:null},{state:'valid',task:22,attempt:1,verdict:null,finding:null}]);
 expect(v.evidence_count).toEqual({missing:1,valid:1,stale:1});
 expect(v.done_stale).toBe(false);
 for(const e of v.evidence)expect(Object.keys(e).sort()).toEqual(['attempt','finding','state','task','verdict']);
 const body=await (await world([g]).get('boss')).text();
 expect(body).not.toMatch(/lead-only|cdcd|report body|attempt 3 now|sha256|reason/);
 expect(body).toContain('"state":"stale"');
 // Malformed records: no whole task or attempt is missing; stale not plainly null is stale, never valid.
 const odd=goalView(goal({criteria:['a','b','c'],evidence:[{task:'21',attempt:1,stale:null},{task:3,attempt:1},{task:3,attempt:1,stale:''}] as unknown as LedgerGoal['evidence']}))!;
 expect(odd.evidence.map(e=>e.state)).toEqual(['missing','stale','stale']);
 // No evidence array at all: every criterion missing.
 expect(goalView({...goal(),evidence:undefined})!.evidence_count).toEqual({missing:2,valid:0,stale:0});
 // Every criterion the ledger may keep fits: as many as goalLimits.criteria, each as long as goalLimits.criterion, all sent whole.
 const full=goalView(goal({criteria:[...Array(goalLimits.criteria)].map((_,i)=>`${i}`.padEnd(goalLimits.criterion,'x')),
  evidence:[...Array(goalLimits.criteria)].map((_,i)=>({task:i+1,attempt:1,stale:null}))}))!;
 expect([full.criteria.length,full.evidence.length,full.criteria_more]).toEqual([goalLimits.criteria,goalLimits.criteria,0]);
 expect(full.criteria.every((c,i)=>c===`${i}`.padEnd(goalLimits.criterion,'x'))).toBe(true);
 expect(full.evidence.every(e=>e.state==='valid')).toBe(true);
 expect(full.evidence_count).toEqual({missing:0,valid:goalLimits.criteria,stale:0});
 expect(page.evidenceSummary(full as page.GoalView)).toBe(`${goalLimits.criteria} of ${goalLimits.criteria} criteria hold`);
 // A criterion longer than the view's limit (from before the ledger bounded it) is cut, and it shows.
 const long=goalView(goal({criteria:['y'.repeat(limits.criterion+1)],evidence:[null]}))!;
 expect([...long.criteria[0]!]).toHaveLength(limits.criterion);
 expect(long.criteria[0]).toEndWith('…');
 // Clipped criteria: one past the limit, its evidence stale; evidence is sent for those sent, and counted over all of them.
 const n=limits.criteria+1;
 const many=goalView(goal({criteria:[...Array(n)].map((_,i)=>`c${i}`),evidence:[...Array(n)].map((_,i)=>({task:i+1,attempt:1,stale:i===n-1?'gone':null}))}))!;
 expect([many.criteria.length,many.evidence.length,many.criteria_more]).toEqual([limits.criteria,limits.criteria,1]);
 expect(many.evidence[limits.criteria-1]).toEqual({state:'valid',task:limits.criteria,attempt:1,verdict:null,finding:null});
 expect(many.evidence.every(e=>e.state==='valid')).toBe(true);
 expect(many.evidence_count).toEqual({missing:0,valid:limits.criteria,stale:1});
 expect(page.evidenceSummary(many as page.GoalView)).toBe(`${limits.criteria} of ${n} criteria hold · 1 stale`);
 expect(page.evidenceAt(v as page.GoalView,5)).toEqual({state:'missing',task:null,attempt:null});
});

test('a done goal whose evidence no longer holds is flagged, also when the stale criterion is past the clip',()=>{
 const fine=goalView(goal({key:'g-fine',status:'done',next:'',evidence:[{task:11,attempt:1,stale:null},{task:12,attempt:1,stale:null}]}))!;
 const stale=goalView(goal({key:'g-stale',status:'done',next:'',evidence:[{task:11,attempt:1,stale:null},{task:12,attempt:1,stale:'task 12 is open, not done'}]}))!;
 const n=limits.criteria+1;
 const hidden=goalView(goal({key:'g-hidden',status:'done',next:'',criteria:[...Array(n)].map((_,i)=>`c${i}`),
  evidence:[...Array(n)].map((_,i)=>({task:i+1,attempt:1,stale:i===n-1?'retired':null}))}))!;
 const active=goalView(goal({evidence:[{task:11,attempt:1,stale:'x'},null]}))!;
 expect([fine.done_stale,stale.done_stale,hidden.done_stale,active.done_stale]).toEqual([false,true,true,false]);
 expect(hidden.evidence.every(e=>e.state==='valid')).toBe(true);
 expect(page.doneStaleLine(fine as page.GoalView)).toBeNull();
 expect(page.doneStaleLine(active as page.GoalView)).toBeNull();
 expect(page.doneStaleLine(stale as page.GoalView)).toBe('Done, but the evidence for 1 criterion no longer holds: check the tasks below before relying on it.');
 expect(page.projectLine([fine,stale,active] as page.GoalView[])).toBe('1 goal under way · 2 done · 1 done on evidence that no longer holds');
 // The page draws it: a badge, an alert, and the criteria opened.
 const src=readFileSync(join(import.meta.dir,'../../board/src/views/goals.tsx'),'utf8');
 expect(src).toContain('Evidence stale');
 expect(src).toContain('role="alert">{stale}');
 expect(src).toContain('open={!!stale}');
});

test('the board reads the integrated goal ledger: its order, evidence states and stale done goals',async()=>{
 const db=new Rdb(),s=store(db,()=>T),ledger=goalLedger(s),by={token:'lead',scope:'lead'},repo='octo/alpha';
 const task=()=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'design',title:'t',state:'open',created_at:1}).id as number;
 const finish=(id:number,output:string)=>{
  const n=db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts+1;
  db.insert('attempt',{task:id,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at:2,outcome:'done'});
  db.update('task',{id},{state:'done',attempts:n,output});
  return {attempt:n,sha256:reportDigest(output)};
 };
 for(const [key,priority] of [['low',-2],['high',9],['mid',3]] as const)
  ledger.create({key,repo,title:key,criteria:['one','two'],priority,budget:3,next:'go'},by);
 const [t1,t2]=[task(),task()];
 const p1=finish(t1!,'secret report one'),p2=finish(t2!,'secret report two');
 ledger.update({key:'high',revision:1,link:[t1,t2],evidence:[{criterion:0,task:t1,reason:'hidden reason',...p1,verdict:'accepted'},{criterion:1,task:t2,reason:'hidden reason',...p2,verdict:'accepted'}]},by);
 ledger.update({key:'high',revision:2,status:'done',next:''},by);
 ledger.update({key:'mid',revision:1,link:[t1],next_actor:'worker',evidence:[{criterion:0,task:t1,reason:'hidden reason',...p1,verdict:'partial',finding:'reads only, writes unmeasured'}]},by);
 ledger.update({key:'low',revision:1,criteria:['one','two, reworded'],next:'go on',next_actor:'advisor'},by);
 // t2 is done again with another report: high is done on evidence that no longer holds.
 db.update('task',{id:t2},{state:'open'});finish(t2!,'secret report three');
 const route=goalBoard({goals:goalService({ledger,viewers:{operator:()=>true} as never,now:()=>T}),web:{lookup:()=>({login:'boss',account:1,csrf:'tok'} as never)}});
 const r=(await route(new Request(origin+GOALS_PATH,{headers:{'x-kinetic-csrf':'tok'}}),GOALS_PATH))!;
 const text=await r.text();
 expect(text).not.toMatch(/secret report|hidden reason|sha256|reason|[0-9a-f]{64}|attempt \d now/);
 const a=JSON.parse(text) as GoalsAnswer;
 expect(a.goals.map(g=>g.key)).toEqual(['mid','low','high']);
 const [mid,low,high]=a.goals;
 // The ledger's verdict, finding, next_actor and criteria_revision as it keeps them now; a done goal waits on nobody.
 expect(mid).toMatchObject({next_actor:'worker',criteria_revision:1});
 expect(mid!.evidence).toEqual([{state:'valid',task:t1,attempt:1,verdict:'partial',finding:'reads only, writes unmeasured'},{state:'missing',task:null,attempt:null,verdict:null,finding:null}]);
 expect(low).toMatchObject({next_actor:'advisor',criteria_revision:2,criteria:['one','two, reworded']});
 expect(low!.evidence_count).toEqual({missing:2,valid:0,stale:0});
 expect(high).toEqual(expect.objectContaining({status:'done',done_stale:true,next_actor:null,criteria_revision:1,
  evidence:[{state:'valid',task:t1,attempt:1,verdict:'accepted',finding:null},{state:'stale',task:t2,attempt:1,verdict:null,finding:null}]}));
});
