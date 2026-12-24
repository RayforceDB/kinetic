import {expect,test} from 'bun:test';
import {codes} from '../shared/bus';
import {access} from './access';
import {githubApp,type GitHubApp} from './github-app';
import {fakeGitHub,startHub,type BusClient} from './testing';
import {createToken} from './tokens';

// A board stays open longer than GitHub's answer about its person is good for (access.ts): what the bus sends it while
// the hub asks again, live and after a reconnect (bus-server.ts, Feed). Sessions, permissions and the clock are synthetic.

const repo='octo/project',other='octo/other',lapse=6*60_000;
const room=(r=repo)=>`#${r}/9`;
function latch(){let open!:()=>void;const wait=new Promise<void>(r=>{open=r});return {open,wait}}
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}}

async function world(o:{renewMs?:number}={}){
 const gh=fakeGitHub();
 gh.addRepo(7,{id:100,full_name:repo});gh.addRepo(7,{id:101,full_name:other});
 for(const r of [repo,other])for(const [login,role] of [['maint','maintain'],['second','write'],['reader','read']])gh.permissions.set(`${r} ${login}`,role!);
 // Every permission lookup, as 'login repo'; held: what a person's lookups wait on; failing: whose are answered 502.
 const asked:string[]=[],held=new Map<string,Promise<void>>(),failing=new Set<string>();
 const fetcher=(async(url:string,init?:RequestInit)=>{
  const m=/\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/.exec(new URL(url).pathname);
  if(m){
   asked.push(`${m[2]} ${m[1]}`);
   await (held.get(`${m[2]} ${m[1]}`)??held.get(m[2]!));
   if(failing.has(m[2]!))return Response.json({message:'Bad gateway'},{status:502});
  }
  return gh.fetch(url,init);
 }) as typeof fetch;
 let skew=0;
 const h=await startHub({operators:['boss'],githubApp:githubApp({appId:1,privateKey:gh.key,fetch:fetcher}),now:()=>Date.now()+skew,...o});
 [repo,other].forEach((full_name,i)=>{
  h.db.insert('projects',{repo_id:100+i,full_name,installation_id:7,active:1,synced_at:0});
  h.hub.coord.addProject(full_name);
 });
 const task=h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix the parser',authorId:42}).id;
 h.hub.coord.open({repo:other,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix the lexer',authorId:42});
 const say=(name:string,text:string,open:boolean)=>h.hub.store.write(emit=>emit('room.message',name,{from:{kind:'person',login:'someone'},kind:'message',text,mentions:[]},open)).seq;
 const topics=['public','rooms','tasks'];
 return {h,gh,asked,held,failing,task,topics,
  pass:(ms:number)=>{skew+=ms},
  hold(who:string){const l=latch();held.set(who,l.wait);return ()=>{held.delete(who);l.open()}},
  // P: a private message in an item's room; L: a public one in the lobby.
  P:(text:string,r=repo)=>say(room(r),text,false),L:(text:string)=>say('#lobby',text,true),
  sessions:{maint:h.signIn('maint',601),second:h.signIn('second',602),reader:h.signIn('reader',603),boss:h.signIn('boss',604)},
  // A board that is open and subscribed, its person's permissions known.
  async board(s:{cookie:string,csrf:string}|null,since?:number){
   const b=await h.board(s);
   await b.request('rooms.list',{});
   await b.request('subscribe',{topics,...since!==undefined?{since}:{}});
   return b;
  },
 };
}
// The messages a board got, in the order they came; every event of the log came in order and once.
function got(b:BusClient){
 const all=b.seen('event') as {seq:number,type:string,data:any}[];
 expect(all.map(e=>e.seq)).toEqual([...new Set(all.map(e=>e.seq))].sort((x,y)=>x-y));
 return all.filter(e=>e.type==='room.message').map(e=>e.data.text as string);
}
// What the hub sent before now has arrived: this is answered at once.
const flushed=(b:BusClient)=>b.request('work.counts',{});

test('live: a lapsed grant holds that board\'s events until GitHub answers, then all come in order, once, for one lookup',async()=>{
 const w=await world();
 try{
  const b=await w.board(w.sessions.maint);
  w.pass(lapse);
  const release=w.hold('maint'),before=w.asked.length;
  w.P('P1');w.L('L1');w.h.hub.store.write(emit=>{emit('task.journal',String(w.task),{attempt:1,n:0,entries:[]},false)});w.P('P2');w.L('L2');
  await until(()=>w.asked.length>before);
  await flushed(b);
  // Not even the public ones: the tab's cursor would pass P1.
  expect(b.seen('event')).toEqual([]);
  release();
  await until(()=>b.seen('event').length===5);
  w.P('P3');w.L('L3');
  await flushed(b);
  expect(got(b)).toEqual(['P1','L1','P2','L2','P3','L3']);
  expect(b.seen('event').some((e:any)=>e.type==='task.journal')).toBe(true);
  expect(w.asked.slice(before)).toEqual([`maint ${repo}`]);
 }finally{await w.h.stop()}
});

test('reconnect: a replay waits for the answer, keeps its order, takes what came meanwhile, and subscribe replies after it',async()=>{
 const w=await world();
 try{
  const first=await w.board(w.sessions.maint),since=w.h.hub.store.head();
  await first.close();
  w.P('P1');w.L('L1');w.P('P2');
  w.pass(lapse);
  const release=w.hold('maint'),before=w.asked.length;
  const b=await w.h.board(w.sessions.maint);
  let replied=false;
  const sub=b.request('subscribe',{topics:w.topics,since}).then(r=>{replied=true;return {r,had:got(b)}});
  await flushed(b);
  w.P('P3');w.L('L3');
  await flushed(b);
  expect(replied).toBe(false);expect(b.seen('event')).toEqual([]);
  release();
  const {r,had}=await sub;
  expect(had).toEqual(['P1','L1','P2','P3','L3']);
  expect(r).toEqual({seq:w.h.hub.store.head(),replayed:5,more:false});
  w.P('P4');await flushed(b);
  expect(got(b)).toEqual(['P1','L1','P2','P3','L3','P4']);
  // Signing in asked about both projects; the replay asked nothing more.
  expect(w.asked.slice(before).sort()).toEqual([`maint ${other}`,`maint ${repo}`]);
 }finally{await w.h.stop()}
});

test('revoked: nothing private comes, live or on reconnect, public events go on, and the refusal is not asked about again',async()=>{
 const w=await world();
 try{
  const b=await w.board(w.sessions.maint),since=w.h.hub.store.head();
  w.gh.permissions.set(`${repo} maint`,'read');
  w.pass(lapse);
  const before=w.asked.length;
  w.P('P1');w.L('L1');w.P('P2');w.L('L2');
  await until(()=>got(b).length===2);
  // A refusal stays one when its minute is over: events ask nothing.
  w.pass(lapse);
  w.P('P3');w.L('L3');await flushed(b);
  expect(got(b)).toEqual(['L1','L2','L3']);
  expect(w.asked.slice(before)).toEqual([`maint ${repo}`]);
  const again=await w.h.board(w.sessions.maint);
  await again.request('subscribe',{topics:w.topics,since});
  expect(got(again)).toEqual(['L1','L2','L3']);
 }finally{await w.h.stop()}
});

test('a failed lookup: nothing private for 15 s and no lookups, then a private event asks again and comes',async()=>{
 const w=await world();
 try{
  const b=await w.board(w.sessions.maint),since=w.h.hub.store.head();
  w.pass(lapse);w.failing.add('maint');
  const before=w.asked.length;
  w.P('P1');w.L('L1');w.P('P2');w.L('L2');
  await until(()=>got(b).length===2);
  const again=await w.h.board(w.sessions.maint);
  await again.request('subscribe',{topics:w.topics,since});
  expect(got(again)).toEqual(['L1','L2']);
  expect(w.asked.slice(before).filter(a=>a.endsWith(repo))).toHaveLength(1);
  w.failing.clear();w.pass(16_000);
  w.P('P3');w.L('L3');
  await until(()=>got(b).length===4&&got(again).length===4);
  expect(got(b)).toEqual(['L1','L2','P3','L3']);expect(got(again)).toEqual(['L1','L2','P3','L3']);
  expect(w.asked.slice(before).filter(a=>a.endsWith(repo))).toHaveLength(2);
 }finally{await w.h.stop()}
});

test('a hung lookup delays nobody else, and its own board only for the budget, once',async()=>{
 const w=await world({renewMs:1000});
 try{
  const [b,second,reader,boss,anon]=[await w.board(w.sessions.maint),await w.board(w.sessions.second),await w.board(w.sessions.reader),await w.board(w.sessions.boss),await w.board(null)];
  w.pass(lapse);
  const release=w.hold('maint'),before=w.asked.length;
  const t=performance.now();
  w.P('P1');w.L('L1');w.P('P2');w.L('L2');
  for(const x of [reader,boss,anon])await flushed(x);
  expect(got(boss)).toEqual(['P1','L1','P2','L2']);
  expect(got(reader)).toEqual(['L1','L2']);expect(got(anon)).toEqual(['L1','L2']);
  await until(()=>got(second).length===4);
  expect(got(second)).toEqual(['P1','L1','P2','L2']);
  await flushed(b);
  expect(performance.now()-t).toBeLessThan(1000);   // all of that while the first board still waits
  expect(got(b)).toEqual([]);
  await until(()=>got(b).length===2);
  expect(got(b)).toEqual(['L1','L2']);
  expect(performance.now()-t).toBeGreaterThan(990);
  // The same lookup still hangs: no second pause, and no second lookup.
  w.P('P3');w.L('L3');await flushed(b);
  expect(got(b)).toEqual(['L1','L2','L3']);
  expect(w.asked.slice(before).filter(a=>a.startsWith('maint'))).toEqual([`maint ${repo}`]);
  // It answers after all: what is private comes again.
  release();
  await until(()=>{w.P('P4');return got(b).includes('P4')});
  expect(got(b).slice(0,3)).toEqual(['L1','L2','L3']);
 }finally{await w.h.stop()}
});

test('one budget covers a whole catch-up, however many repositories hang',async()=>{
 const w=await world({renewMs:1000});
 try{
  const b=await w.board(w.sessions.maint);
  w.pass(lapse);w.hold('maint');
  const t=performance.now();
  w.P('P1');w.L('L1');w.P('Q1',other);w.L('L2');
  await until(()=>got(b).length===2);
  expect(performance.now()-t).toBeLessThan(1900);
  w.P('P2');w.P('Q2',other);w.L('L3');await flushed(b);
  expect(got(b)).toEqual(['L1','L2','L3']);
 }finally{await w.h.stop()}
});

test('five tabs and a burst over two repositories ask GitHub twice; a refused person\'s tabs ask nothing',async()=>{
 const w=await world();
 try{
  const tabs=await Promise.all(Array.from({length:5},()=>w.board(w.sessions.maint))),reader=await w.board(w.sessions.reader);
  w.pass(lapse);
  const release=w.hold('maint'),before=w.asked.length,sent:string[]=[];
  for(let i=0;i<30;i++){const text=`P${i}`;w.P(text,i%2?other:repo);sent.push(text)}
  await flushed(reader);
  release();
  await until(()=>tabs.every(b=>got(b).length===30));
  for(const b of tabs)expect(got(b)).toEqual(sent);
  expect(w.asked.slice(before).sort()).toEqual([`maint ${other}`,`maint ${repo}`]);
  expect(got(reader)).toEqual([]);
 }finally{await w.h.stop()}
});

test('closing the board during the wait sends it nothing more; the next one gets everything',async()=>{
 const w=await world();
 try{
  const b=await w.board(w.sessions.maint),since=w.h.hub.store.head();
  w.pass(lapse);
  const release=w.hold('maint');
  w.P('P1');w.L('L1');
  await flushed(b);await b.close();
  const next=await w.h.board(w.sessions.maint),sub=next.request('subscribe',{topics:w.topics,since});
  release();await sub;
  expect(got(b)).toEqual([]);expect(got(next)).toEqual(['P1','L1']);
 }finally{await w.h.stop()}
});

test('subscribing again during the wait: the newer subscription takes over, with nothing twice or lost',async()=>{
 const w=await world();
 try{
  const b=await w.board(w.sessions.maint),since=w.h.hub.store.head();
  w.pass(lapse);
  let release=w.hold('maint');
  w.P('P1');w.L('L1');await flushed(b);
  const one=b.request('subscribe',{topics:w.topics,since}).catch(e=>e);
  // Without since it goes on from what the board was still owed.
  const two=b.request('subscribe',{topics:w.topics});
  w.P('P2');await flushed(b);
  expect(got(b)).toEqual([]);
  release();
  expect(await one).toMatchObject({code:codes.stale});
  expect(await two).toMatchObject({replayed:3,more:false});
  w.L('L2');await flushed(b);
  expect(got(b)).toEqual(['P1','L1','P2','L2']);
  // Topics that need no answer do not wait for one, and the older catch-up does not come back.
  w.pass(lapse);release=w.hold('maint');
  w.P('P3');await flushed(b);
  await b.request('subscribe',{topics:['tasks']});
  release();await Bun.sleep(30);
  w.P('P4');await flushed(b);
  expect(got(b)).toEqual(['P1','L1','P2','L2']);
 }finally{await w.h.stop()}
});

test('signing out during the wait, or a session that ended: nothing private is sent, live or as a replay',async()=>{
 const w=await world();
 try{
  const b=await w.board(w.sessions.maint),since=w.h.hub.store.head();
  w.pass(lapse);
  let release=w.hold('maint');
  w.P('P1');w.L('L1');await flushed(b);
  const out=await fetch(w.h.url+'/auth/logout',{method:'POST',headers:{origin:w.h.origin,cookie:w.sessions.maint.cookie,'x-kinetic-csrf':w.sessions.maint.csrf}});
  expect(out.status).toBe(204);
  release();
  expect((await b.closed).code).toBe(4001);
  expect(got(b)).toEqual([]);
  await until(()=>w.h.hub.access.maintains({kind:'person',login:'maint',account:601},repo));
  // The session is gone but nobody closed its socket: found out after the wait.
  w.pass(lapse);release=w.hold('maint');
  const next=await w.h.board(w.h.signIn('maint',601)),sub=next.request('subscribe',{topics:w.topics,since}).catch(e=>e);
  await flushed(next);
  w.h.db.delete('web_session',{login:'maint'});
  release();
  expect((await next.closed).code).toBe(4001);
  expect(got(next)).toEqual([]);
  void sub;
 }finally{await w.h.stop()}
});

test('a contributor\'s own task needs no answer from GitHub',async()=>{
 const w=await world();
 try{
  const n=w.h.pairNode({login:'reader',id:603}),node=await w.h.connect(n);
  await node.request('ready',{agents:1,projects:[repo]});await node.next('task.assign');
  const b=await w.board(w.sessions.reader);
  w.pass(lapse);w.hold('reader');
  w.P('P1');w.L('L1');await flushed(b);
  expect(got(b)).toEqual(['P1','L1']);
 }finally{await w.h.stop()}
});

test('more missed than a replay carries: a live catch-up closes for a reconnect, a subscribe says more; nothing is lost',async()=>{
 const w=await world();
 try{
  const b=await w.board(w.sessions.maint),since=w.h.hub.store.head();
  w.pass(lapse);
  const release=w.hold('maint'),n=11_500;
  w.P('P1');
  w.h.hub.store.write(emit=>{for(let i=0;i<n;i++)emit('room.message','#lobby',{from:{kind:'person',login:'someone'},kind:'message',text:`L${i}`,mentions:[]},true)});
  await flushed(b);
  release();
  expect((await b.closed).code).toBe(1013);
  const had=b.seen('event');
  expect(had.length).toBeGreaterThanOrEqual(10_000);expect(had.length).toBeLessThan(n);
  expect(got(b)[0]).toBe('P1');
  const next=await w.h.board(w.sessions.maint),r=await next.request('subscribe',{topics:w.topics,since:had.at(-1).seq});
  expect(r).toMatchObject({replayed:n+1-had.length,more:false});
  // From the start again: a page of the replay, no live events until the board asks for the rest.
  w.pass(lapse);
  const page=await w.h.board(w.sessions.maint),p=await page.request('subscribe',{topics:w.topics,since});
  expect(p.more).toBe(true);
  w.L('late');await flushed(page);
  expect(got(page)).toHaveLength(p.replayed);
  await page.request('subscribe',{topics:w.topics,since:p.seq});
  const all=got(page);
  expect(all).toHaveLength(n+2);expect(all.at(0)).toBe('P1');expect(all.at(-1)).toBe('late');
 }finally{await w.h.stop()}
});

test('what is not in the log still reaches a board that waits: the lead\'s presence and status, rooms read elsewhere',async()=>{
 const w=await world();
 try{
  const since=w.h.hub.store.head();
  const elsewhere=await w.board(w.sessions.maint);
  w.P('P1');w.pass(lapse);
  const release=w.hold('maint');
  // Its first subscribe is the one that waits.
  const b=await w.h.board(w.sessions.maint),sub=b.request('subscribe',{topics:w.topics,since});
  await flushed(b);
  const kit=await w.h.connect(createToken(w.h.db,'morsel',Date.now(),'lead'));
  await kit.request('subscribe',{topics:['rooms']});
  await kit.request('lead.status',{state:'unavailable',reason:'rate limit'});
  await elsewhere.request('room.seen',{room:'#lobby',seq:since});
  expect(await b.next('presence')).toMatchObject({lead:true});
  expect(await b.next('lead.status')).toMatchObject({state:'unavailable'});
  expect(await b.next('room.seen')).toMatchObject({room:'#lobby'});
  expect(b.seen('event')).toEqual([]);
  release();await sub;
  expect(got(b)).toEqual(['P1']);
 }finally{await w.h.stop()}
});

test('an answer that already counts a held event comes after it, as it does when nothing is held',async()=>{
 const w=await world();
 try{
  const b=await w.board(w.sessions.maint);
  w.pass(lapse);
  const release=w.hold('maint');
  const seq=w.h.hub.store.write(emit=>emit('room.message',room(),{from:{kind:'person',login:'someone'},kind:'message',text:'@maint look',mentions:['maint']},false)).seq;
  const needs=b.request('needs.list',{}).then(r=>({needs:r.needs,had:got(b)}));
  await flushed(b);
  release();
  const r=await needs;
  expect(r.needs.map((n:any)=>n.request)).toEqual([seq]);
  expect(r.had).toEqual(['@maint look']);
 }finally{await w.h.stop()}
});

test('access.unsettled: never asked, asking, a grant or a failure that ran out; never a refusal, an operator or a client without a login',async()=>{
 const w=await world();
 try{
  let now=0,answer:()=>Promise<{status:number,body:unknown}>=async()=>({status:200,body:{permission:'write'}});
  const app={installationCall:()=>answer()} as unknown as GitHubApp;
  const a=access(w.h.db,app,new Set(['boss']),{now:()=>now}),p=(login:string)=>({kind:'person' as const,login,account:1});
  const state=()=>[a.maintains(p('ann'),repo),a.unsettled(p('ann'),repo)];
  expect(state()).toEqual([false,true]);
  await a.prepare(p('ann'),[repo]);expect(state()).toEqual([true,false]);
  now+=5*60_000;expect(state()).toEqual([false,true]);
  let fail!:(e:Error)=>void;answer=()=>new Promise((_,no)=>{fail=no});
  const failing=a.prepare(p('ann'),[repo.toUpperCase()]);expect(state()).toEqual([false,true]);
  fail(Error('unreachable'));await failing;expect(state()).toEqual([false,false]);
  now+=15_000;expect(state()).toEqual([false,true]);
  answer=async()=>({status:404,body:null});
  await a.prepare(p('ann'),[repo]);expect(state()).toEqual([false,false]);
  now+=60*60_000;expect(state()).toEqual([false,false]);
  // Asked again by a request, and GitHub does not answer: still refused, while asking and after.
  answer=()=>new Promise((_,no)=>{fail=no});
  const again=a.prepare(p('ann'),[repo]);expect(state()).toEqual([false,false]);
  fail(Error('unreachable'));await again;
  now+=15_000;expect(state()).toEqual([false,false]);
  // A request that finds the person a maintainer after all settles it the other way.
  answer=async()=>({status:200,body:{permission:'admin'}});
  await a.prepare(p('ann'),[repo]);expect(state()).toEqual([true,false]);
  expect([a.unsettled(p('boss'),repo),a.unsettled({kind:'lead'},repo),a.unsettled({kind:'anonymous'},repo),a.unsettled({kind:'agent',task:w.task},repo)]).toEqual([false,false,false,false]);
 }finally{await w.h.stop()}
});
