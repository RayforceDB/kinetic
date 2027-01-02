import {expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDatabase} from './database';
import {reportDigest} from './context';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';
import {GOAL_FLOW_PATH,GOALS_PATH} from './goal-board';
import type {GoalFlow} from './goal-flow';

// The board's private flow read over HTTP, as the hub wires it (server.ts, goal-board.ts): GET /private/v1/goals/flow
// ?repo=owner/name&key=KEY answers the goal service's goalFlow for a person signed in on the board, with the session's CSRF
// token, same origin only, never stored. Nothing is mocked but GitHub: goals written through MCP, a task done by a node,
// sessions in a database on disk that the hub is restarted on, each read a fresh connection.

const repo='octo/project',other='octo/other';
type Session={cookie:string,csrf:string};
const PRIVATE=['PRIVATE','private reason','p50 measured',reportDigest('PRIVATE: p50 is 8ms.'),'sha256','reason','maya','alice','Measure it.'];

async function boot(db:ReturnType<typeof openDatabase>,gh:ReturnType<typeof fakeGitHub>,board:string){
 const h=await startHub({db,fake:gh,board,catalog:true,rules:true,operators:['boss'],idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 return h;
}

test('GET /private/v1/goals/flow: who reads a goal\'s flow, hidden and missing alike, refusals fail closed, never cached, the same across a restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'goal-flow-http-')),path=join(dir,'hub.rdb'),board=join(dir,'board');
 // A built board, so that a path the hub does not route would get its public page: the private paths must never.
 mkdirSync(board);
 writeFileSync(join(board,'index.html'),'<!doctype html><title>PUBLIC BOARD PAGE</title>');
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 gh.addRepo(9,{id:101,full_name:other,files:{'README':'x\n'}});
 gh.permissions.set(`${repo} maya`,'write');gh.accounts.set('maya',7);
 gh.permissions.set(`${repo} carl`,'read');gh.accounts.set('carl',8);
 gh.permissions.set(`${other} eve`,'write');gh.accounts.set('eve',9);
 let db=openDatabase(path);
 let h=await boot(db,gh,board);
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead'),op=createToken(h.db,'ops',Date.now(),'operator');
  const boss=h.signIn('boss',5),maya=h.signIn('maya',7),carl=h.signIn('carl',8),eve=h.signIn('eve',9);
  // Each read on a connection of its own, as a browser that reconnects: nothing rides on a kept-alive socket.
  const raw=(q:string,o:{s?:Session|null,headers?:Record<string,string>,method?:string,path?:string}={})=>fetch(h.url+(o.path??GOAL_FLOW_PATH)+q,{method:o.method??'GET',keepalive:false,
   headers:{connection:'close',...o.s?{cookie:o.s.cookie,'x-kinetic-csrf':o.s.csrf}:{},'sec-fetch-site':'same-origin',...o.headers}});
  const read=async(s:Session|null,q:string,headers:Record<string,string>={})=>{
   const r=await raw(q,{s,headers}),text=await r.text();
   return {status:r.status,headers:r.headers,text,body:JSON.parse(text) as GoalFlow&{error?:string}};
  };
  const q=(key:string,r=repo)=>`?repo=${encodeURIComponent(r)}&key=${encodeURIComponent(key)}`;
  const never=(r:{headers:Headers,text:string})=>{
   expect(r.headers.get('cache-control')).toBe('no-store, private');
   expect(r.headers.get('vary')).toBe('Cookie, X-Kinetic-CSRF');
   expect(r.headers.get('content-type')).toContain('application/json');
   expect(r.text).not.toContain('PUBLIC BOARD PAGE');
  };

  // ---- The lead writes through MCP: a goal on each repository, one with a report done by a node as evidence.
  await h.tool(lead,'goal_create',{key:'join',repo,title:'Make the join fast',criteria:['p50 under 10ms','no result changes'],budget:3,next:'Measure the join'});
  await h.tool(lead,'goal_create',{key:'docs',repo:other,title:'Document the flags',criteria:['every flag documented'],budget:1,next:'List them'});
  const t=await h.tool(lead,'task_open',{repo,role:'design',title:'Measure the join',instructions:'Measure it.',why:'the goal'});
  await h.tool(lead,'goal_update',{key:'join',revision:1,link:[t.task]});
  const node=await h.connect(h.pairNode({login:'alice',id:70}));
  await node.request('ready',{agents:1,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});
  const a=await node.next('task.assign');
  await node.request('task.done',{task:a.task,attempt:a.attempt,output:'PRIVATE: p50 is 8ms.',patch:''});
  await node.close();
  await h.tool(lead,'goal_update',{key:'join',revision:2,evidence:[{criterion:0,task:t.task,reason:'private reason',attempt:a.attempt,
   sha256:reportDigest('PRIVATE: p50 is 8ms.'),verdict:'accepted',finding:'p50 measured at 8 ms'}]});

  // ---- Read: a maintainer of the goal's repository and an operator, the same flow; nothing private leaves.
  const mine=await read(maya,q('join'));
  expect(mine.status).toBe(200);
  never(mine);
  expect(mine.body.goal).toEqual({key:'join',repo,ref:'goal:join',criteria_revision:1});
  expect(mine.body.tasks.map(x=>x.id)).toEqual([Number(t.task)]);
  expect(mine.body.tasks[0]!.attempts.total).toBe(1);
  expect(mine.body.links).toContainEqual({from:`attempt:${t.task}/${a.attempt}`,to:'criterion:join/1/0',kind:'evidence',drawn:false});
  for(const x of [...PRIVATE,other,'goal:docs'])expect(mine.text).not.toContain(x);
  const ops=await read(boss,q('join'));
  expect(ops.status).toBe(200);
  expect({...ops.body,at:0}).toEqual({...mine.body,at:0});
  // The repository in any case is the goal's; an operator reads a goal on any repository, asked there.
  expect((await read(maya,q('join','Octo/Project'))).body.goal.key).toBe('join');
  expect((await read(boss,q('docs',other))).body.goal).toMatchObject({key:'docs',repo:other});
  expect((await read(eve,q('docs',other))).status).toBe(200);

  // ---- Hidden and missing: one 404, told only to whom may see the repository asked; the repository's refusal otherwise.
  const missing=await read(maya,q('nope')),hidden=await read(maya,q('docs'));
  expect({status:missing.status,body:missing.body}).toEqual({status:404,body:{error:'No goal nope on octo/project'}} as never);
  expect({status:hidden.status,body:hidden.body}).toEqual({status:404,body:{error:'No goal docs on octo/project'}} as never);
  never(missing);never(hidden);
  for(const key of ['docs','nope']){
   const r=await read(maya,q(key,other));
   expect({status:r.status,body:r.body}).toEqual({status:403,body:{error:'not a maintainer of this repository'}} as never);
   never(r);
  }
  // A contributor (read only) and a maintainer of another repository: forbidden on the goal's, whether it has the goal or not.
  for(const [s,key] of [[carl,'join'],[carl,'nope'],[eve,'join'],[eve,'nope']] as const)expect((await read(s,q(key))).status).toBe(403);
  expect((await read(boss,q('docs'))).status).toBe(404);

  // ---- Anonymous, a session without its token or with another's, a token, another site: refused before the service.
  for(const r of [
   await read(null,q('join')),
  ])expect({status:r.status,body:r.body}).toEqual({status:401,body:{error:'sign in on the board'}} as never);
  expect((await read(null,q('join'),{cookie:maya.cookie})).status).toBe(403);
  expect((await read(null,q('join'),{cookie:maya.cookie,'x-kinetic-csrf':boss.csrf})).status).toBe(403);
  expect((await read(maya,q('join'),{'sec-fetch-site':'cross-site'})).status).toBe(403);
  expect((await read(maya,q('join'),{'sec-fetch-site':'same-site'})).status).toBe(403);
  // Bearer tokens are MCP's: the lead's and an operator's token read nothing here, signed in or not.
  for(const tok of [lead,op]){
   const r=await read(null,q('join'),{authorization:`Bearer ${tok}`});
   expect(r.status).toBe(401);never(r);
   expect(r.text).not.toContain('goal:join');
  }
  expect((await read(null,q('join'),{authorization:`Bearer ${lead}`,cookie:maya.cookie})).status).toBe(403);

  // ---- Bad arguments: 400, whoever asks; a key or repo given twice is not guessed between.
  for(const bad of ['','?repo='+repo,'?key=join','?repo=not-a-repo&key=join',q('Bad Key'),q('join')+'&key=docs',q('join')+'&repo='+other,`?repo=${repo}&repo=${repo}&key=join`]){
   const r=await read(boss,bad);
   expect([bad,r.status]).toEqual([bad,400]);never(r);
  }

  // ---- Methods: GET only, at both private paths; no body, nothing stored.
  for(const p of [GOAL_FLOW_PATH,GOALS_PATH])for(const method of ['POST','PUT','DELETE','PATCH','HEAD']){
   const r=await raw(q('join'),{s:boss,method,path:p});
   expect([p,method,r.status,r.headers.get('allow'),r.headers.get('cache-control')]).toEqual([p,method,405,'GET','no-store, private']);
   expect(await r.text()).toBe('');
  }

  // ---- No public fallback: a near miss under /private/ is 404, never the board's page, signed in or not.
  for(const p of [GOAL_FLOW_PATH+'/',GOAL_FLOW_PATH+'/join','/private/v1/goals/flows','/private/v1/goals/','/private/v2/goals/flow','/private/','/private/v1/goals/flow.json']){
   for(const s of [null,boss]){
    const r=await raw(q('join'),{s,path:p}),text=await r.text();
    expect([p,r.status]).toEqual([p,404]);
    expect(r.headers.get('cache-control')).toContain('no-store');
    expect(text).not.toContain('PUBLIC BOARD PAGE');
    expect(text).not.toContain('goal:join');
   }
  }
  // While the board's page is served where it should be: the fallback above is the router's, not a missing board.
  expect(await (await fetch(h.url+'/goals')).text()).toContain('PUBLIC BOARD PAGE');
  // The list stays as it was beside it.
  const listed=await (await raw('',{s:maya,path:GOALS_PATH})).json() as {scope:string,goals:{key:string}[]};
  expect(listed).toMatchObject({scope:'maintainer'});
  expect(listed.goals.map(g=>g.key)).toEqual(['join']);

  const before=await read(maya,q('join'));
  expect(before.status).toBe(200);

  // ---- Restart on the database on disk: the same sessions read the same flow on new connections; refusals as before.
  await h.stop();db.close();
  db=openDatabase(path);
  h=await boot(db,gh,board);
  const again=await read(maya,q('join'));
  expect(again.status).toBe(200);never(again);
  expect({...again.body,at:0}).toEqual({...before.body,at:0});
  expect({...(await read(boss,q('join'))).body,at:0}).toEqual({...before.body,at:0});
  expect((await read(maya,q('docs'))).status).toBe(404);
  expect((await read(maya,q('docs',other))).status).toBe(403);
  expect((await read(carl,q('join'))).status).toBe(403);
  expect((await read(null,q('join'))).status).toBe(401);
  // Reconnected readers see the next change, bounded as before.
  await h.tool(lead,'goal_update',{key:'join',revision:3,criteria:['p50 under 8ms','no result changes']});
  const changed=await read(maya,q('join'));
  expect(changed.body.goal.criteria_revision).toBeGreaterThan(1);
  expect(changed.body).toMatchObject({tasks_more:0,drafts_more:0,links_more:0,truncated:false});
  for(const x of PRIVATE)expect(changed.text).not.toContain(x);
 }finally{await h.stop();db.close();rmSync(dir,{recursive:true,force:true})}
},30000);
