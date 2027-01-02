import {afterEach,expect,setSystemTime,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readdirSync,readFileSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {admin} from './admin';
import {reportDigest} from './context';
import {adminSocket,dataPaths,openDatabase} from './database';
import {GOAL_FLOW_PATH} from './goal-board';
import {goalService,GoalServiceError,localDbOperator,type GoalActor,type LocalDbOperator} from './goal-service';
import {Rdb} from './rdb';
import {store} from './store';
import {fakeGitHub,startHub} from './testing';
import {createToken,listTokens} from './tokens';

// kinetic-hub goal flow OWNER/NAME KEY (admin.ts): the board operator's goal flow at this machine's terminal. The same
// service projection (goal-service.ts, localGoalFlow) as GET /private/v1/goals/flow answers an operator signed in on the
// board, so the same JSON; read in the running hub through its admin socket, or offline under the database's lock; no
// token, no session, nothing written. Nothing mocked but GitHub.

const repo='octo/project',other='octo/other';
const entry=join(import.meta.dir,'kinetic-hub.ts');
const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('KINETIC_HUB_')));
const cli=async(args:string[])=>{
 // Async: the running hub that answers the admin socket is this test's process.
 const p=Bun.spawn([process.execPath,entry,...args],{env:clean,stdin:'ignore',stdout:'pipe',stderr:'pipe'});
 const [out,err,code]=await Promise.all([new Response(p.stdout).text(),new Response(p.stderr).text(),p.exited]);
 return {code,out,err};
};
const T=Date.UTC(2027,0,2,12);
afterEach(()=>{setSystemTime()});

// Every mutating method of the database, counted while f runs: a read calls none.
function writesDuring<R>(db:Rdb,f:()=>R):{result:R,writes:string[]}{
 const writes:string[]=[],saved:[string,unknown][]=[];
 for(const m of ['tx','applyOps','insert','upsert','update','delete','checkpoint','load','putFile','backup']){
  const o=(db as unknown as Record<string,(...a:unknown[])=>unknown>);
  saved.push([m,o[m]]);
  const orig=o[m]!.bind(db);
  o[m]=(...a:unknown[])=>{writes.push(m);return orig(...a)};
 }
 try{return {result:f(),writes}}
 finally{for(const [m,f] of saved)(db as unknown as Record<string,unknown>)[m]=f}
}
// What a database directory holds, file by file: the same before and after a read.
function tree(dir:string):Record<string,string>{
 const out:Record<string,string>={};
 const walk=(d:string)=>{for(const n of readdirSync(d).sort()){
  const p=join(d,n),st=statSync(p);
  if(n==='LOCK'||n==='admin.sock')continue;
  if(st.isDirectory())walk(p);else out[p.slice(dir.length)]=createHash('sha256').update(readFileSync(p)).digest('hex');
 }};
 walk(dir);
 return out;
}
// admin() in this process, as the kinetic-hub command and the hub's admin socket run it.
async function local(db:Rdb,args:string[]){
 const out:string[]=[],err:string[]=[];
 const code=await admin(db,'goal',args,new Map(),{out:l=>out.push(l),err:l=>err.push(l)});
 return {code,out,err};
}

async function boot(db:Rdb,gh:ReturnType<typeof fakeGitHub>){
 const h=await startHub({db,fake:gh,catalog:true,rules:true,operators:['boss'],idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 return h;
}

test('goal flow at the terminal: the board operator\'s JSON, live and offline, across a reopen, with nothing written',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'goal-flow-cli-')),path=join(dir,'hub.rdb'),paths=dataPaths(path);
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 gh.addRepo(9,{id:101,full_name:other,files:{'README':'x\n'}});
 gh.permissions.set(`${repo} maya`,'write');gh.accounts.set('maya',7);
 let db=openDatabase(path);
 let h=await boot(db,gh);
 let door:{stop():void}|null=null;
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  const boss=h.signIn('boss',5),maya=h.signIn('maya',7);
  const board=async(s:{cookie:string,csrf:string},key:string,r=repo)=>{
   const res=await fetch(`${h.url}${GOAL_FLOW_PATH}?repo=${encodeURIComponent(r)}&key=${encodeURIComponent(key)}`,
    {headers:{cookie:s.cookie,'x-kinetic-csrf':s.csrf,'sec-fetch-site':'same-origin',connection:'close'}});
   return {status:res.status,text:await res.text()};
  };

  // ---- A goal with a task done by a node and its evidence; another goal on another repository.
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

  // ---- In the running hub's process: byte for byte the board operator's answer, at the same clock; nothing written.
  setSystemTime(T);
  const ops=await board(boss,'join'),docs=await board(boss,'docs',other);
  expect(ops.status).toBe(200);expect(docs.status).toBe(200);
  const tokens=listTokens(h.db).map(x=>x.name);
  const live=writesDuring(h.db,()=>local(h.db,['flow',repo,'join']));
  const mine=await live.result;
  expect(live.writes).toEqual([]);
  expect(mine).toEqual({code:0,out:[ops.text],err:[]});
  // Any repository, as an operator: the other goal too, asked on its own repository, in any case.
  expect((await local(h.db,['flow',other,'docs'])).out).toEqual([docs.text]);
  expect((await local(h.db,['flow','Octo/Project','join'])).out).toEqual([(await board(boss,'join','Octo/Project')).text]);
  // A maintainer's board read is the same flow: the terminal shows no more than the board.
  expect((await board(maya,'join')).text).toBe(ops.text);
  setSystemTime();

  // ---- Through the running hub's admin socket, as kinetic-hub serve opens it: the spawned command is answered by this
  // process, in it; no token made for it, nothing written, the same JSON but its clock.
  door=adminSocket(paths.socket,async req=>{
   if('backup' in req)throw Error('not here');
   const out:string[]=[],err:string[]=[];
   const r=writesDuring(h.db,()=>admin(h.db,req.command,req.rest,new Map(req.flags),{out:l=>out.push(l),err:l=>err.push(l)}));
   const code=await r.result;
   if(r.writes.length)throw Error(`wrote: ${r.writes.join(',')}`);
   return {code,out,err};
  });
  const viaSocket=await cli(['goal','flow',repo,'join',`--db=${path}`]);
  expect(viaSocket.code).toBe(0);
  expect(viaSocket.err).toBe('');
  expect({...JSON.parse(viaSocket.out),at:0}).toEqual({...JSON.parse(ops.text),at:0});
  expect(listTokens(h.db).map(x=>x.name)).toEqual(tokens);
  // Refusals come back the same way: the service's message, a code, nothing on stdout.
  expect(await cli(['goal','flow',repo,'nope',`--db=${path}`])).toEqual({code:1,out:'',err:'No goal nope on octo/project\n'});
  expect(await cli(['goal','flow',repo,'docs',`--db=${path}`])).toEqual({code:1,out:'',err:'No goal docs on octo/project\n'});
  expect(await cli(['goal','flow','not-a-repo','join',`--db=${path}`])).toMatchObject({code:2,out:'',err:'repo: owner/name\n'});
  expect(await cli(['goal','flow',repo,'Bad Key',`--db=${path}`])).toMatchObject({code:2,out:''});
  for(const bad of [['goal'],['goal','flow',repo],['goal','list',repo,'join'],['goal','flow',repo,'join','extra']])
   expect(await cli([...bad,`--db=${path}`])).toMatchObject({code:2,out:'',err:expect.stringContaining('Usage: kinetic-hub goal flow OWNER/NAME KEY')});
  door.stop();door=null;

  // ---- The hub holds the database and its socket is gone: not read beside it, refused as in use.
  const held=await cli(['goal','flow',repo,'join',`--db=${path}`]);
  expect(held).toMatchObject({code:1,out:''});
  expect(held.err).toContain('in use by another process');

  // ---- Offline, after the hub stopped: the same JSON under the database's lock; not one file changed.
  await h.stop();db.close();
  const before=tree(path);
  const offline=await cli(['goal','flow',repo,'join',`--db=${path}`]);
  expect(offline).toMatchObject({code:0,err:''});
  expect({...JSON.parse(offline.out),at:0}).toEqual({...JSON.parse(ops.text),at:0});
  expect(await cli(['goal','flow',repo,'nope',`--db=${path}`])).toEqual({code:1,out:'',err:'No goal nope on octo/project\n'});
  expect(tree(path)).toEqual(before);
  // In this process, at the board's clock: byte for byte; no write asked of the database.
  db=openDatabase(path);
  setSystemTime(T);
  const reopened=writesDuring(db,()=>local(db,['flow',repo,'join']));
  expect(await reopened.result).toEqual({code:0,out:[ops.text],err:[]});
  expect(reopened.writes).toEqual([]);
  setSystemTime();
  db.close();
  expect(tree(path)).toEqual(before);

  // ---- Reopened under the hub: the board operator's answer is still the terminal's, then both follow a change.
  db=openDatabase(path);
  h=await boot(db,gh);
  const boss2=h.signIn('boss',5);
  setSystemTime(T);
  const again=await board(boss2,'join');
  expect(again.text).toBe(ops.text);
  expect((await local(h.db,['flow',repo,'join'])).out).toEqual([again.text]);
  setSystemTime();
  await h.tool(lead,'goal_update',{key:'join',revision:3,criteria:['p50 under 8ms','no result changes']});
  setSystemTime(T+1000);
  const changed=await board(boss2,'join');
  expect(JSON.parse(changed.text).goal.criteria_revision).toBeGreaterThan(1);
  expect((await local(h.db,['flow',repo,'join'])).out).toEqual([changed.text]);
  setSystemTime();
 }finally{door?.stop();await h.stop();db.close();rmSync(dir,{recursive:true,force:true})}
},60000);

test('goal flow offline: a missing database is not made, and no session, token or look-alike is the local operator',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'goal-flow-cli-none-'));
 try{
  const path=join(dir,'hub.rdb');
  expect(await cli(['goal','flow',repo,'join',`--db=${path}`])).toMatchObject({code:1,out:'',err:expect.stringContaining('nothing to read')});
  expect(existsSync(path)).toBe(false);
 }finally{rmSync(dir,{recursive:true,force:true})}

 // The service: only an operator localDbOperator() made is honoured; the shape alone, parsed or copied, is refused, and
 // the board's read still takes only a person: brain, agent and the local look-alike are refused there as before.
 const s=store(new Rdb());
 const svc=goalService({store:s,viewers:{operator:()=>true,prepare:async()=>{},maintains:()=>true,unsure:()=>false}});
 const code=async(f:()=>unknown)=>{try{await f()}catch(e){expect(e).toBeInstanceOf(GoalServiceError);return (e as GoalServiceError).code}return 'answered'};
 const real=localDbOperator();
 expect(await code(()=>svc.localGoalFlow(real,{repo,key:'nope'}))).toBe('not_found');
 for(const fake of [{kind:'local-db-operator'},JSON.parse(JSON.stringify(real)),{...real},Object.create(real),null,undefined,'local-db-operator'])
  expect(await code(()=>svc.localGoalFlow(fake as unknown as LocalDbOperator,{repo,key:'nope'}))).toBe('forbidden');
 for(const actor of [{kind:'local-db-operator'},real,{kind:'brain',name:'ops',scope:'operator'},{kind:'brain',name:'lead',scope:'lead'},{kind:'agent'}])
  expect(await code(()=>svc.goalFlow(actor as unknown as GoalActor,{repo,key:'nope'}))).toBe('forbidden');
 expect(await code(()=>svc.goalFlow({kind:'anonymous'},{repo,key:'nope'}))).toBe('unauthenticated');
});

test('goal flow over HTTP: no header or token makes a caller the local operator',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'a':'a\n'}});
 const h=await startHub({fake:gh,operators:['boss']});
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead'),op=createToken(h.db,'ops',Date.now(),'operator');
  await h.tool(lead,'goal_create',{key:'join',repo,title:'Join',criteria:['fast'],budget:1,next:'Go'});
  const url=`${h.url}${GOAL_FLOW_PATH}?repo=${repo}&key=join`;
  for(const headers of [
   {'x-kinetic-local':'1','sec-fetch-site':'same-origin'},
   {'x-kinetic-actor':'local-db-operator','sec-fetch-site':'same-origin'},
   {authorization:`Bearer ${op}`,'sec-fetch-site':'same-origin'},
   {authorization:'Local local-db-operator','x-forwarded-for':'127.0.0.1','sec-fetch-site':'same-origin'},
  ] as Record<string,string>[]){
   const r=await fetch(url,{headers});
   expect(r.status).toBe(401);
   expect(await r.text()).not.toContain('goal:join');
  }
  // The admin command is not an MCP tool: a token cannot ask for it.
  const r=await fetch(`${h.url}/mcp`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${op}`,origin:h.origin},
   body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'goal_flow',arguments:{repo,key:'join'}}})});
  expect(JSON.stringify(await r.json())).not.toContain('goal:join');
 }finally{await h.stop()}
});
