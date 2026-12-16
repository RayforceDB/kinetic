import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {parseContributors,parseProfile,parseProjects,parseStats,parseWork} from '../../web/src/site/api';
import {api} from './api';
import {DAY,JOURNAL_DAYS,prune} from './retention';
import {migrate} from './schema';
import {startHub} from './testing';

const SECRET_OUTPUT='secret output',SECRET_PATCH='diff --git a/secret b/secret\n';

async function world(){
 let t=1_000_000;
 const h=await startHub({now:()=>t});
 h.db.run("INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (1,'octo/project',9,1,0),(2,'octo/archived',9,0,0)");
 const open=(number:number)=>h.hub.coord.open({repo:'octo/project',kind:'pr',number,ref:String(number).repeat(40),role:'review',title:`PR ${number}`,authorId:42}).id;
 const t1=open(1),t2=open(2),t3=open(3);
 const alice=h.pairNode({login:'alice',id:2002}),bob=h.pairNode({login:'bob',id:3003});
 const a=await h.connect(alice);
 await a.request('ready',{agents:1,projects:'all'});
 const x=await a.next('task.assign');
 await a.request('task.journal',{task:x.task,attempt:1,n:0,entries:[{type:'assistant',text:SECRET_OUTPUT,agent:'codex'}],agent:'codex'});
 await a.request('task.usage',{task:x.task,attempt:1,input_tokens:1000,output_tokens:200,cost_usd:0.25,agent:'codex',models:{'gpt-6-luna':1200}});
 await a.request('task.done',{task:x.task,attempt:1,output:SECRET_OUTPUT,patch:SECRET_PATCH});
 const b=await h.connect(bob);
 await b.request('ready',{agents:1,projects:'all'});
 await b.next('task.assign');
 return {h,t1,t2,t3,alice,a,advance:(ms:number)=>{t+=ms},get:async(path:string)=>{const r=await fetch(h.url+path);return {status:r.status,body:await r.json() as any,cors:r.headers.get('access-control-allow-origin')}}};
}

test('stats, projects, work and contributors keep the shapes the site parses, with usage',async()=>{
 const {h,get,t1}=await world();
 try{
  const stats=(await get('/api/v1/stats')).body;
  expect(stats).toMatchObject({contributors:2,projects:1,work:{open:0,assigned:2,done:1,superseded:0,abandoned:0},finished:1,handoffs:0,
   usage:{input_tokens:1000,output_tokens:200,cost_usd:0.25}});
  expect(parseStats(stats).work.done).toBe(1);
  const projects=(await get('/api/v1/projects')).body;
  expect(projects.items).toEqual([{repo:'octo/project',paused:false,open:0,done:1,assigned:2,usage:{input_tokens:1000,output_tokens:200,cost_usd:0.25}}]);
  expect(parseProjects(projects)).toHaveLength(1);
  const work=(await get('/api/v1/work')).body;
  expect(parseWork(work).items.map(w=>[w.number,w.state,w.contributor])).toEqual([[1,'done','alice'],[2,'assigned',null],[3,'assigned',null]]);
  expect(work.items[0]).toMatchObject({id:t1,kind:'pr',title:'PR 1',status:'done',contributors:['alice'],agents:['codex'],usage:{input_tokens:1000,output_tokens:200,cost_usd:0.25}});
  expect(work.items[1].agents).toEqual([]); // a node that does not say which agent
  // The models the agents ran on, with their tokens; none when the node did not say.
  expect(work.items[0].models).toEqual({'gpt-6-luna':1200});expect(work.items[1].models).toEqual({});
  expect(h.db.query('SELECT agent FROM attempt WHERE task=?').get(t1)).toEqual({agent:'codex'});
  const people=(await get('/api/v1/contributors')).body;
  expect(parseContributors(people).items.map(p=>[p.login,p.finished,p.attempted])).toEqual([['alice',1,2],['bob',0,1]]);
  expect(people.items[0].usage).toEqual({input_tokens:1000,output_tokens:200,cost_usd:0.25});
  expect(people.items.map((p:any)=>p.agents)).toEqual([['codex'],[]]);
  expect(people.items.map((p:any)=>p.models)).toEqual([{'gpt-6-luna':1200},{}]);
  const profile=(await get('/api/v1/contributors/ALICE'));
  expect(parseProfile(profile.body).recent.map(r=>[r.number,r.outcome])).toEqual([[2,null],[1,'finished']]);
  expect(profile.body.recent.map((r:any)=>r.agent)).toEqual([null,'codex']);expect(profile.body.agents).toEqual(['codex']);
  expect(profile.body.recent.map((r:any)=>r.models)).toEqual([{},{'gpt-6-luna':1200}]);expect(profile.body.models).toEqual({'gpt-6-luna':1200});
  expect(profile.cors).toBe('*');
  expect((await get('/api/v1/work?state=weird')).status).toBe(400);
  expect((await get('/api/v1/work?state=done&repo=OCTO/project')).body.items.map((w:any)=>w.number)).toEqual([1]);
  const all=JSON.stringify(await Promise.all(['/api/v1/stats','/api/v1/projects','/api/v1/work','/api/v1/contributors','/api/v1/contributors/alice','/api/v1/rooms'].map(p=>get(p).then(r=>r.body))));
  for(const secret of [SECRET_OUTPUT,SECRET_PATCH.trim()])expect(all).not.toContain(secret);
  expect((await fetch(h.url+'/api/v1/stats',{method:'POST'})).status).toBe(405);
 }finally{await h.stop()}
});

test('a hub without anything still answers',async()=>{
 const db=new Database(':memory:');migrate(db);
 const r=api(db)(new Request('https://k.example/api/v1/stats'))!;
 expect(await r.json()).toMatchObject({contributors:0,projects:0,work:{open:0,assigned:0,done:0,superseded:0,abandoned:0},finished:0});
 expect(api(db)(new Request('https://k.example/other'))).toBeNull();
});

test('journals and patches are compacted 30 days after publishing, triggered by events, never on a clock',async()=>{
 const {h,t1,advance}=await world();
 try{
  h.db.run('UPDATE task SET published_at=ended_at WHERE id=?',[t1]);
  expect(prune(h.db,1_000_000+JOURNAL_DAYS*DAY-1).compacted).toBe(0);
  advance(JOURNAL_DAYS*DAY+1);
  // Any task-ending event runs housekeeping.
  h.hub.coord.cancel(3,'done with it');
  const journal=h.db.query<{data:string},[]>("SELECT data FROM event WHERE type='task.journal'").get()!;
  expect(JSON.parse(journal.data)).toEqual({attempt:1,n:0,entries:[],compacted:1});
  expect(h.hub.coord.task(t1)).toMatchObject({patch:'',compacted:1,output:SECRET_OUTPUT});
  // The ledger stays.
  expect(h.db.query('SELECT COUNT(*) AS n FROM attempt').get()).toEqual({n:3});
 }finally{await h.stop()}
});
