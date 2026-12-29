import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createToken} from './tokens';
import {Rdb} from './rdb';
import {TABLES} from './tables';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// #249: the lead's skip of a person's pull request ends at a new head (turns.ts, headMoved; item-events.ts, pinSkips),
// also on one without tasks, whose entry's since is when it opened, and also when the hub never heard it open. It
// stands at the head it was made at. Offline: a fake GitHub, people-pr-review on, no rules (nothing dispatches by itself).

const repo='octo/project',other='octo/zeta',frank={id:9,login:'frank'};
const sha=(c:string)=>c.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const iso=(ms:number)=>new Date(ms).toISOString();

async function world(o:{autofill?:boolean,db?:Rdb,two?:boolean,name?:string,backlog?:{refreshMs:number,minMs:number}}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 // A second project, which a pass over the backlog reads after the first.
 if(o.two)gh.addRepo(9,{id:101,full_name:other,files:{'src/b.ts':'export const b=1;\n'}});
 // Holds GitHub's next answer to a GET whose path ends so: hold.reached once it was asked, hold.release lets it through.
 let gate:{path:string,arrive:()=>void,wait:Promise<void>}|null=null;
 const hold=(path:string)=>{let arrive!:()=>void,release!:()=>void;const reached=new Promise<void>(r=>{arrive=r});gate={path,arrive,wait:new Promise<void>(r=>{release=r})};return {reached,release}};
 const fetcher=(async(input:string,init?:RequestInit)=>{
  const r=await (gh.fetch as any)(input,init),g=gate;
  if(g&&(init?.method??'GET')==='GET'&&new URL(String(input)).pathname.endsWith(g.path)){gate=null;g.arrive();await g.wait}
  return r;
 }) as unknown as typeof fetch;
 const h=await startHub({fake:{...gh,fetch:fetcher},autofill:o.autofill??false,...o.db?{db:o.db}:{},backlog:o.backlog??{refreshMs:0,minMs:0},idle:{delayMs:10,quietMs:0,lowMs:50,graceMs:0}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 const lead=createToken(h.db,o.name??'lead',Date.now(),'lead');
 gh.items.get(repo)!.push({number:10,title:'Change 10',labels:[],user:frank,pr:{head:sha('1'),headRef:'feature-10',updatedAt:iso(Date.now()-3600_000)}});
 const pr=gh.items.get(repo)!.find(i=>i.number===10)!.pr!;
 // A webhook on #10 as GitHub times it; head moves it first.
 const hook=(action:string,at:number,x:{head?:string,before?:string,draft?:boolean,label?:string}={})=>{
  if(x.head)pr.head=x.head;
  pr.updatedAt=iso(at);
  const p:any=gh.payload(action,repo,10,{sender:frank,...x.before?{before:x.before}:{},...x.label?{label:{name:x.label}}:{}});
  if(x.draft!==undefined)p.pull_request.draft=x.draft;
  return h.webhook('pull_request',p);
 };
 const backlog=()=>h.tool(lead,'backlog',{accounted:true});
 const entry=async()=>(await backlog()).entries.find((e:any)=>e.number===10);
 const skip=async(why='Not for us to review.')=>{
  const r=await h.tool(lead,'backlog_decide',{decisions:[{repo,number:10,decision:'skip',why}]});
  expect(r.decisions[0]).toMatchObject({decision:'skip'});
  await Bun.sleep(5);
 };
 const turn=()=>h.db.get<{head:string|null,decided_at:number|null,waiting_since:number,first_asked_at:number|null}>('backlog_turn',{repo,number:10,role:'review'});
 return {gh,h,lead,pr,hold,hook,backlog,entry,skip,turn};
}

for(const opened of [true,false])
test(`#249: a skipped first review of a person's pull request comes back at a new head with no comment (opened ${opened?'delivered':'missed'})`,async()=>{
 const w=await world();
 try{
  const t0=Date.now();
  if(opened)await w.hook('opened',t0-60_000);
  await w.h.hub.start();
  expect(await w.entry()).toMatchObject({step:'triage',courtesy:true,next_role:'review'});
  await w.skip();
  expect(w.turn()!.head).toBe(opened?sha('1'):null);
  let r=await w.backlog();
  expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
  expect(r.accounted.find((x:any)=>x.number===10)).toMatchObject({reason:'decided'});
  // The author pushes: GitHub times it after the skip. No comment, no task.
  await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
  const e=await w.entry();
  expect(e).toMatchObject({step:'triage',courtesy:true,was:{decision:'skip',why:'Not for us to review.'}});
  // Its since is still when it opened (or was first seen): the push does not make it newer.
  expect(e.since).toBeLessThan(t0+5_000);
  // A free agent: the lead is told of it (auto-fill off).
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>events(w.h,'hub.underused').some(x=>x.top?.some((t:any)=>t.number===10)));
  expect(w.h.db.count('task')).toBe(0);
 }finally{await w.h.stop()}
});

for(const opened of [true,false])
test(`#249: with auto-fill on, the new head opens exactly one review task, also after the synchronize is redelivered (opened ${opened?'delivered':'missed'})`,async()=>{
 const w=await world({autofill:true});
 try{
  if(opened)await w.hook('opened',Date.now()-60_000);
  await w.h.hub.start();
  await w.skip();
  const at=Date.now()+1000;
  await w.hook('synchronize',at,{head:sha('2'),before:sha('1')});
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:2,projects:'all'});
  await until(()=>events(w.h,'action.autofill').some(x=>x.number===10));
  // Sent again by GitHub, and once more after the task opened.
  await w.hook('synchronize',at,{head:sha('2'),before:sha('1')});
  await Bun.sleep(300);
  const tasks=w.h.db.find<{role:string,ref:string}>('task',{repo,number:10},{cols:['role','ref']});
  expect(tasks).toEqual([{role:'review',ref:sha('2')}]);
  expect(events(w.h,'action.autofill').filter(x=>x.number===10).length).toBe(1);
 }finally{await w.h.stop()}
});

test('#249: a skip stands at the head it was made at: a synchronize or label there, a redelivery of an older push',async()=>{
 const w=await world();
 try{
  await w.hook('opened',Date.now()-60_000);
  await w.h.hub.start();
  await w.skip();
  await w.hook('labeled',Date.now()+1000,{label:'needs-docs'});
  await w.hook('synchronize',Date.now()+2000,{before:sha('0')});   // GitHub sent a push at the same head
  await w.hook('synchronize',Date.now()-120_000,{head:sha('3'),before:sha('0')});   // late: older than the head known
  w.pr.head=sha('1');
  const r=await w.backlog();
  expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
  expect(r.accounted.find((x:any)=>x.number===10)).toMatchObject({reason:'decided'});
  expect(w.turn()!.head).toBe(sha('1'));
 }finally{await w.h.stop()}
});

test('#249: skipped while no head was known: a late push or a label first shows the skipped head; a later push ends it; a new skip there stands',async()=>{
 const w=await world();
 try{
  await w.h.hub.start();
  await w.skip();
  // A synchronize GitHub timed before the skip, delivered only now: the head it carries was there when skipped.
  await w.hook('synchronize',Date.now()-30_000,{before:sha('0')});
  expect(w.turn()!.head).toBe(sha('1'));
  expect(await w.entry()).toBeUndefined();
  // A label after the skip at the same head changes nothing.
  await w.hook('labeled',Date.now()+1000,{label:'needs-docs'});
  expect(await w.entry()).toBeUndefined();
  // A push after it does.
  await w.hook('synchronize',Date.now()+2000,{head:sha('2'),before:sha('1')});
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
  // Skipped again at the new head: it stands, through a redelivery.
  await w.skip('Still not ours.');
  expect(w.turn()!.head).toBe(sha('2'));
  await w.hook('synchronize',Date.now()+2000,{head:sha('2'),before:sha('1')});
  expect(await w.entry()).toBeUndefined();
 }finally{await w.h.stop()}
});

test('#249: skipped while no head was known, the first head a label shows is the skipped one; a push after brings it back',async()=>{
 const w=await world();
 try{
  await w.h.hub.start();
  await w.skip();
  await w.hook('labeled',Date.now()+1000,{label:'needs-docs'});
  expect(w.turn()!.head).toBe(sha('1'));
  expect(await w.entry()).toBeUndefined();
  await w.hook('synchronize',Date.now()+2000,{head:sha('2'),before:sha('1')});
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

test('#249: a person\'s pull request with a stale review, skipped at head A, comes back at B though B\'s commit is dated before the skip',async()=>{
 const w=await world();
 try{
  const old='2026-10-01T00:00:00Z';
  for(const c of ['1','2'])w.gh.commits.set(sha(c),{tree:'',parents:[],message:`commit ${c}`,date:old});
  await w.hook('opened',Date.parse(old));
  // Its review ran at an older head and was made stale by an earlier push.
  w.h.db.insert('task',{repo,kind:'pr',number:10,ref:sha('9'),role:'review',title:'t',state:'done',created_at:Date.parse(old),ended_at:Date.parse(old),stale_at:Date.parse(old)+1,output:'Read.'});
  await w.h.hub.start();
  expect(await w.entry()).toMatchObject({step:'review',courtesy:true});
  await w.skip();
  expect(w.turn()!.head).toBe(sha('1'));
  await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
  expect(await w.entry()).toMatchObject({step:'review',was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

test('#249: a new head on a GitHub draft gives no entry and no task until it is marked ready',async()=>{
 const w=await world({autofill:true});
 try{
  await w.hook('opened',Date.now()-60_000);
  await w.h.hub.start();
  await w.skip();
  // GitHub's list was read before it became a draft (the fake still lists it ready): the webhook's word counts.
  await w.hook('converted_to_draft',Date.now()+1000,{draft:true});
  await w.hook('synchronize',Date.now()+2000,{head:sha('2'),before:sha('1'),draft:true});
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await Bun.sleep(300);
  let r=await w.backlog();
  expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
  expect(r.accounted.find((x:any)=>x.number===10)).toMatchObject({reason:'github-draft'});
  expect(w.h.db.count('task')).toBe(0);
  await w.hook('ready_for_review',Date.now()+3000,{draft:false});
  await until(()=>w.h.db.count('task',{repo,number:10})===1);
  expect(events(w.h,'action.autofill').filter(x=>x.number===10).length).toBe(1);
 }finally{await w.h.stop()}
});

test('#249: a skip that ended at a new head still leaves asked, paused and rule-off pull requests out of the backlog',async()=>{
 const w=await world();
 try{
  await w.hook('opened',Date.now()-60_000);
  await w.h.hub.start();
  await w.skip();
  await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
  w.h.hub.settings.set(repo,'rule:people-pr-review','off');
  let r=await w.backlog();
  expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
  expect(r.accounted.find((x:any)=>x.number===10)).toMatchObject({reason:'rule-off'});
  w.h.hub.settings.set(repo,'rule:people-pr-review','on');
  await w.h.tool(w.lead,'ask',{room:'#octo/project/10',who:'frank',text:'Is this ready for a review?'});
  r=await w.backlog();
  expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
  expect(r.accounted.find((x:any)=>x.number===10)).toMatchObject({reason:'asked'});
  w.h.db.update('projects',{full_name:repo},{paused:1});
  r=await w.backlog();
  expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
 }finally{await w.h.stop()}
});

test('#249: an undecided entry\'s since and the lead\'s waiting time do not restart on a push',async()=>{
 const w=await world();
 try{
  await w.hook('opened',Date.now()-60_000);
  await w.h.hub.start();
  const lead=await w.h.connect(w.lead);
  await lead.request('subscribe',{topics:['capacity','rooms']});
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>w.turn()?.first_asked_at!=null);
  const before=w.turn()!,since=(await w.entry()).since;
  await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
  await Bun.sleep(100);
  expect((await w.entry()).since).toBe(since);
  const after=w.turn()!;
  expect([after.waiting_since,after.first_asked_at]).toEqual([before.waiting_since,before.first_asked_at]);
 }finally{await w.h.stop()}
});

test('#249: a database saved before backlog_turn kept the head opens; its skip stands at the head it was made at and ends at another',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'skip-head-'));
 let db:Rdb|null=null;
 try{
  const turn=TABLES.backlog_turn!;
  db=new Rdb({dir,tables:{...TABLES,backlog_turn:{...turn,cols:turn.cols.filter(c=>!['head','head_at'].includes(c.name))}}});
  const at=Date.now()-60_000;
  db.insert('event',{ts:at-1000,type:'item.opened',subject:`${repo}#10`,data:JSON.stringify({repo,number:10,kind:'pr',action:'opened',head:sha('1')}),public:0});
  db.insert('item',{repo,number:10,kind:'pr',title:'Change 10',author:'frank',labels:'[]',state:'open',merged:0,draft:0,url:`https://github.com/${repo}/pull/10`,head:sha('1'),head_at:at-1000,updated_at:at-1000});
  db.insert('backlog_turn',{repo,number:10,role:'review',waiting_since:at,asked:0,decision:'skip',why:'Not ours.',by:'lead',decided_at:at});
  db.close();
  db=new Rdb({dir});
  expect(db.get<{head:string|null}>('backlog_turn',{repo,number:10,role:'review'})!.head).toBeNull();
  const w=await world({db});
  w.gh.items.get(repo)!.find(i=>i.number===10)!.created=iso(at-3600_000);
  try{
   await w.h.hub.start();
   await w.hook('labeled',Date.now(),{label:'needs-docs'});
   expect(await w.entry()).toBeUndefined();
   await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
   expect(await w.entry()).toMatchObject({was:{decision:'skip',why:'Not ours.'}});
  }finally{await w.h.stop()}
 }finally{
  try{db?.close()}catch{}
  rmSync(dir,{recursive:true,force:true});
 }
});

test('#249: while an agent is idle and the lead there, a push past a skip alone brings the lead a question naming it',async()=>{
 const w=await world();
 try{
  await w.hook('opened',Date.now()-60_000);
  await w.h.hub.start();
  const lead=await w.h.connect(w.lead);
  await lead.request('subscribe',{topics:['capacity','rooms']});
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const asked=()=>events(w.h,'hub.underused').filter(x=>x.ask&&x.top?.some((t:any)=>t.number===10));
  await until(()=>asked().length===1);
  await w.skip();
  await Bun.sleep(300);
  const n=asked().length;
  // Nothing else happens: only the push.
  await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
  await until(()=>asked().length>n);
  expect(asked().at(-1).top.find((t:any)=>t.number===10)).toMatchObject({was:{decision:'skip'}});
  expect(w.h.db.count('task')).toBe(0);
 }finally{await w.h.stop()}
});

test('#249: a delayed older head after a known newer one neither ends a skip at the current head nor brings back one that ended',async()=>{
 const w=await world();
 try{
  const t0=Date.now();
  await w.hook('opened',t0-60_000);
  await w.hook('synchronize',t0-30_000,{head:sha('2'),before:sha('1')});
  await w.h.hub.start();
  await w.skip();
  expect(w.turn()!.head).toBe(sha('2'));
  // GitHub's push to A, sent late: older than B, the head known. The skip at B stands.
  await w.hook('synchronize',t0-45_000,{head:sha('1'),before:sha('0')});
  w.pr.head=sha('2');
  expect(w.h.db.get<{head:string}>('item',{repo,number:10})!.head).toBe(sha('2'));
  expect(await w.entry()).toBeUndefined();
  // A real push to C ends it; the late push to B, delivered again, and then a push back to B keep it ended.
  await w.hook('synchronize',Date.now()+1000,{head:sha('3'),before:sha('2')});
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
  await w.hook('synchronize',t0-30_000,{head:sha('2'),before:sha('1')});
  w.pr.head=sha('3');
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
  await w.hook('synchronize',Date.now()+2000,{head:sha('2'),before:sha('3')});
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

test('#249: a skip an older hub saved, with no event before it to say its head: a label leaves it, a synchronize after it ends it',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'skip-head-'));
 let db:Rdb|null=null;
 try{
  const turn=TABLES.backlog_turn!;
  db=new Rdb({dir,tables:{...TABLES,backlog_turn:{...turn,cols:turn.cols.filter(c=>!['head','head_at'].includes(c.name))}}});
  const at=Date.now()-60_000;
  db.insert('item',{repo,number:10,kind:'pr',title:'Change 10',author:'frank',labels:'[]',state:'open',merged:0,draft:0,url:`https://github.com/${repo}/pull/10`,head:sha('1'),head_at:at-1000,updated_at:at-1000});
  db.insert('backlog_turn',{repo,number:10,role:'review',waiting_since:at,asked:0,decision:'skip',why:'Not ours.',by:'lead',decided_at:at});
  db.close();
  db=new Rdb({dir});
  const w=await world({db});
  w.gh.items.get(repo)!.find(i=>i.number===10)!.created=iso(at-3600_000);
  try{
   await w.h.hub.start();
   expect(await w.entry()).toBeUndefined();
   await w.hook('labeled',Date.now(),{label:'needs-docs'});
   expect(await w.entry()).toBeUndefined();
   expect(w.turn()!.head).toBeNull();
   await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
   expect(await w.entry()).toMatchObject({was:{decision:'skip',why:'Not ours.'}});
  }finally{await w.h.stop()}
 }finally{
  try{db?.close()}catch{}
  rmSync(dir,{recursive:true,force:true});
 }
});

test('#249: the first synchronize seen after a skip with no head known counts as a push after it only when GitHub timed it later than the skip',async()=>{
 for(const [offset,back] of [[-1500,false],[0,false],[1000,true]] as const){
  const w=await world();
  try{
   await w.h.hub.start();
   await w.skip();
   const decided=w.turn()!.decided_at!;
   // GitHub's times are whole seconds: offset 0 is the skip's own second, at or before it.
   const at=Math.floor((decided+offset)/1000)*1000;
   await w.hook('synchronize',at,{head:sha('2'),before:sha('1')});
   expect([offset,w.turn()!.head]).toEqual([offset,back?'-':sha('2')]);
   expect([offset,!!(await w.entry())]).toEqual([offset,back]);
  }finally{await w.h.stop()}
 }
});

// Review of revision 1: an opened says nothing new (a redelivery, or one delivered late), with or without a head known.
for(const known of [true,false])
test(`#249: an opened ${known?'redelivered after the skip':'first delivered after the skip, timed before it'} leaves the skip standing and opens no task`,async()=>{
 const w=await world({autofill:true});
 try{
  const t0=Date.now()-60_000;
  if(known)await w.hook('opened',t0);
  await w.h.hub.start();
  await w.skip();
  await w.hook('opened',t0);
  expect(w.turn()!.head).toBe(sha('1'));
  expect(events(w.h,'item.opened').length).toBe(known?2:1);
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await Bun.sleep(300);
  const r=await w.backlog();
  expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
  expect(r.accounted.find((x:any)=>x.number===10)).toMatchObject({reason:'decided'});
  expect(w.h.db.count('task')).toBe(0);
  expect(events(w.h,'action.autofill').length).toBe(0);
 }finally{await w.h.stop()}
});

test('#249: a person reopening, editing or reviewing the pull request still ends a skip at the same head',async()=>{
 for(const what of ['reopened','edited','reviewed']){
  const w=await world();
  try{
   await w.hook('opened',Date.now()-60_000);
   await w.h.hub.start();
   await w.skip();
   if(what==='reviewed'){
    w.pr.updatedAt=iso(Date.now()+1000);
    await w.h.webhook('pull_request_review',{...w.gh.payload('submitted',repo,10,{sender:frank}),review:{id:510,user:frank,state:'commented',body:'A note',commit_id:sha('1')}});
   }else{
    if(what==='reopened'){await w.hook('closed',Date.now()+500);w.gh.items.get(repo)!.find(i=>i.number===10)!.state='open'}
    await w.hook(what,Date.now()+1000);
   }
   expect([what,(await w.entry())?.was?.decision]).toEqual([what,'skip']);
  }finally{await w.h.stop()}
 }
});

test('#249: skipped while no head was known, a push and a push back to the skipped head keep the skip over, with no backlog read between',async()=>{
 const w=await world();
 try{
  await w.h.hub.start();
  await w.skip();
  await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
  expect(w.turn()!.head).toBe('-');
  await w.hook('synchronize',Date.now()+2000,{head:sha('1'),before:sha('2')});
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

test('#249: a skip an older hub saved, its head said by an event before it: a push and a push back keep it over, with no backlog read between',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'skip-head-'));
 let db:Rdb|null=null;
 try{
  const turn=TABLES.backlog_turn!;
  db=new Rdb({dir,tables:{...TABLES,backlog_turn:{...turn,cols:turn.cols.filter(c=>!['head','head_at'].includes(c.name))}}});
  const at=Date.now()-60_000;
  db.insert('event',{ts:at-1000,type:'item.opened',subject:`${repo}#10`,data:JSON.stringify({repo,number:10,kind:'pr',action:'opened',head:sha('1')}),public:0});
  db.insert('item',{repo,number:10,kind:'pr',title:'Change 10',author:'frank',labels:'[]',state:'open',merged:0,draft:0,url:`https://github.com/${repo}/pull/10`,head:sha('1'),head_at:at-1000,updated_at:at-1000});
  db.insert('backlog_turn',{repo,number:10,role:'review',waiting_since:at,asked:0,decision:'skip',why:'Not ours.',by:'lead',decided_at:at});
  db.close();
  db=new Rdb({dir});
  const w=await world({db});
  w.gh.items.get(repo)!.find(i=>i.number===10)!.created=iso(at-3600_000);
  try{
   await w.h.hub.start();
   await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
   await w.hook('synchronize',Date.now()+2000,{head:sha('1'),before:sha('2')});
   expect(await w.entry()).toMatchObject({was:{decision:'skip',why:'Not ours.'}});
  }finally{await w.h.stop()}
 }finally{
  try{db?.close()}catch{}
  rmSync(dir,{recursive:true,force:true});
 }
});

test('#249: a skip an older hub saved stands when the head it knows came from a read, not a push after the skip',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'skip-head-'));
 let db:Rdb|null=null;
 try{
  const turn=TABLES.backlog_turn!;
  db=new Rdb({dir,tables:{...TABLES,backlog_turn:{...turn,cols:turn.cols.filter(c=>!['head','head_at'].includes(c.name))}}});
  const at=Date.now()-60_000;
  // Its last event before the skip said head 0; the older hub then read head 1 from GitHub, without an event, and the lead skipped it there.
  db.insert('event',{ts:at-5000,type:'item.opened',subject:`${repo}#10`,data:JSON.stringify({repo,number:10,kind:'pr',action:'opened',head:sha('0')}),public:0});
  db.insert('item',{repo,number:10,kind:'pr',title:'Change 10',author:'frank',labels:'[]',state:'open',merged:0,draft:0,url:`https://github.com/${repo}/pull/10`,head:sha('1'),head_at:at-1000,updated_at:at-1000});
  db.insert('backlog_turn',{repo,number:10,role:'review',waiting_since:at,asked:0,decision:'skip',why:'Not ours.',by:'lead',decided_at:at});
  db.close();
  db=new Rdb({dir});
  const w=await world({db});
  w.gh.items.get(repo)!.find(i=>i.number===10)!.created=iso(at-3600_000);
  try{
   await w.h.hub.start();
   expect(await w.entry()).toBeUndefined();
   await w.hook('labeled',Date.now(),{label:'needs-docs'});
   expect(await w.entry()).toBeUndefined();
  }finally{await w.h.stop()}
 }finally{
  try{db?.close()}catch{}
  rmSync(dir,{recursive:true,force:true});
 }
});

test('#249: skipped while no head was known, a synchronize without GitHub\'s time counts as a push after the skip',async()=>{
 const w=await world();
 try{
  await w.h.hub.start();
  await w.skip();
  w.pr.head=sha('2');
  const p:any=w.gh.payload('synchronize',repo,10,{sender:frank,before:sha('1')});
  delete p.pull_request.updated_at;
  await w.h.webhook('pull_request',p);
  expect(w.turn()!.head).toBe('-');
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

test('#249: a pull request opened as a draft, its ready_for_review missed, is listed once the list says ready, also after a comment',async()=>{
 const w=await world();
 try{
  const t0=Date.now()-60_000;
  await w.hook('opened',t0,{draft:true});
  expect(w.h.db.get<{draft:number}>('item',{repo,number:10})!.draft).toBe(1);
  // Marked ready on GitHub (the webhook lost), then the author comments: GitHub's list has the comment's time.
  const ct=t0+30_000,item=w.gh.items.get(repo)!.find(i=>i.number===10)!;
  item.updated=iso(ct);
  const p:any=w.gh.payload('created',repo,10,{sender:frank});
  const issue={number:10,title:item.title,state:'open',labels:[],user:frank,html_url:p.pull_request.html_url,pull_request:{html_url:p.pull_request.html_url},updated_at:iso(ct)};
  await w.h.webhook('issue_comment',{...p,pull_request:undefined,issue,comment:{id:610,user:frank,body:'Ready now.',html_url:p.pull_request.html_url}});
  await w.h.hub.start();
  expect(await w.entry()).toMatchObject({number:10});
 }finally{await w.h.stop()}
});

// Review of revision 2: the end of a skip is kept with the decision, also when a pass over the backlog that does not
// list the pull request comes between.

// Counts the passes of the capacity watcher that have taken in what they read.
function passes(h:StartedHub){
 const t=h.hub.backlog.turns,was=t.waiting;
 const n={count:0};
 t.waiting=list=>{const r=was(list);n.count++;return r};
 return n;
}

test('#249: a push while a capacity pass reads a second project brings the entry back with what was decided',async()=>{
 const w=await world({two:true});
 try{
  await w.hook('opened',Date.now()-60_000);
  await w.h.hub.start();
  await w.skip();
  // The pass has read the first project (the skip stands there) and waits for GitHub's list of the second.
  w.gh.items.get(other)!.push({number:1,title:'Crash',labels:[],user:frank});
  await w.h.webhook('issues',w.gh.payload('opened',other,1,{sender:frank}));
  const held=w.hold(`/${other}/issues`);
  const n=passes(w.h);
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await held.reached;
  await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
  expect(n.count).toBe(0);
  held.release();
  await until(()=>events(w.h,'hub.underused').some(x=>x.top?.some((t:any)=>t.number===10)));
  expect(n.count).toBeGreaterThan(1);
  for(const x of events(w.h,'hub.underused'))for(const t of x.top.filter((t:any)=>t.number===10))expect(t).toMatchObject({was:{decision:'skip',why:'Not for us to review.'}});
  expect(await w.entry()).toMatchObject({was:{decision:'skip',why:'Not for us to review.'}});
 }finally{await w.h.stop()}
});

for(const opened of [true,false])
test(`#249: skipped, turned into a draft, pushed to, a capacity pass, then ready: it comes back with what was decided (opened ${opened?'delivered':'missed'})`,async()=>{
 const w=await world();
 try{
  if(opened)await w.hook('opened',Date.now()-60_000);
  await w.h.hub.start();
  await w.skip();
  await w.hook('converted_to_draft',Date.now()+1000,{draft:true});
  await w.hook('synchronize',Date.now()+2000,{head:sha('2'),before:sha('1'),draft:true});
  const n=passes(w.h);
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>n.count>0);
  expect(await w.entry()).toBeUndefined();
  // Also a push back to the skipped head while it is a draft.
  const m=n.count;
  await w.hook('synchronize',Date.now()+3000,{head:sha('1'),before:sha('2'),draft:true});
  await until(()=>n.count>m);
  await w.hook('ready_for_review',Date.now()+4000,{draft:false});
  expect(await w.entry()).toMatchObject({was:{decision:'skip',why:'Not for us to review.'}});
  await until(()=>events(w.h,'hub.underused').some(x=>x.top?.some((t:any)=>t.number===10&&t.was?.decision==='skip')));
 }finally{await w.h.stop()}
});

test('#249: a skip that ended stays over, with what was decided, across a restart, a capacity pass and a push back',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'skip-head-'));
 let db:Rdb|null=null;
 try{
  db=new Rdb({dir});
  let w=await world({db});
  try{
   await w.hook('opened',Date.now()-60_000);
   await w.h.hub.start();
   await w.skip();
   await w.hook('converted_to_draft',Date.now()+1000,{draft:true});
   await w.hook('synchronize',Date.now()+2000,{head:sha('2'),before:sha('1'),draft:true});
  }finally{await w.h.stop()}
  try{db.close()}catch{}
  db=new Rdb({dir});
  w=await world({db,name:'lead-2'});
  w.pr.head=sha('2');w.pr.draft=true;w.pr.updatedAt=iso(Date.now()+2000);
  try{
   const n=passes(w.h);
   await w.h.hub.start();
   const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
   await c.request('ready',{agents:1,projects:'all'});
   await until(()=>n.count>0);
   await w.hook('synchronize',Date.now()+5000,{head:sha('1'),before:sha('2'),draft:true});
   w.pr.draft=false;
   await w.hook('ready_for_review',Date.now()+6000,{draft:false});
   expect(await w.entry()).toMatchObject({was:{decision:'skip',why:'Not for us to review.'}});
  }finally{await w.h.stop()}
 }finally{
  try{db?.close()}catch{}
  rmSync(dir,{recursive:true,force:true});
 }
});

// A person's pull request at head 1 that Kinetic worked on an hour ago. Commits are dated as they are pushed.
const worked=(...tasks:Record<string,unknown>[])=>workedIn({},...tasks);
async function workedIn(o:Parameters<typeof world>[0],...tasks:Record<string,unknown>[]){
 const w=await world(o),old=Date.now()-3600_000;
 w.gh.commits.set(sha('1'),{tree:'',parents:[],message:'commit 1',date:iso(old)});
 await w.hook('opened',old);
 for(const t of tasks)w.h.db.insert('task',{repo,kind:'pr',number:10,title:'t',created_at:old,ended_at:old,...t} as any);
 await w.h.hub.start();
 return {...w,push:async(c:string,before:string,ms:number)=>{
  w.gh.commits.set(sha(c),{tree:'',parents:[],message:`commit ${c}`,date:iso(Date.now()+ms)});
  await w.hook('synchronize',Date.now()+ms,{head:sha(c),before:sha(before)});
 }};
}
const read={role:'review',state:'done',ref:sha('9'),output:'Read.'},fixed={role:'fix',state:'done',ref:sha('1'),output:'Fixed.'};
// What Kinetic did on it before: with none of these does it have a review at its head.
const histories:Record<string,Record<string,unknown>[]>={
 'a stale review':[{...read,stale_at:Date.now()-3500_000}],
 'a review whose first push the hub missed':[read],
 'a stale review and a fix at its head':[{...read,stale_at:Date.now()-3500_000},fixed],
 'only a finished fix':[fixed],
 'a review cancelled at an older head':[{role:'review',state:'cancelled',ref:sha('9')}],
 'a review abandoned at an older head':[{role:'review',state:'abandoned',ref:sha('9')}],
 'a review superseded at an older head':[{role:'review',state:'superseded',ref:sha('9')}],
};
const defer=async(w:Awaited<ReturnType<typeof world>>)=>{
 const r=await w.h.tool(w.lead,'backlog_decide',{decisions:[{repo,number:10,decision:'defer',until:iso(Date.now()+86_400_000),why:'After the release.'}]});
 expect(r.decisions[0]).toMatchObject({decision:'defer'});
 await Bun.sleep(5);
};
const decided=async(w:Awaited<ReturnType<typeof world>>)=>{
 const r=await w.backlog();
 expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
 expect(r.accounted.find((x:any)=>x.number===10)).toMatchObject({reason:'decided'});
};

for(const [what,tasks] of Object.entries(histories))
test(`#249: with ${what}, an undecided entry's since and the lead's waiting time do not restart on a push of a new commit`,async()=>{
 const w=await worked(...tasks);
 try{
  const lead=await w.h.connect(w.lead);
  await lead.request('subscribe',{topics:['capacity','rooms']});
  const n=passes(w.h);
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>w.turn()?.first_asked_at!=null);
  const before=w.turn()!,e=await w.entry();
  expect(e).toMatchObject({step:'review',courtesy:true});
  for(const [head,from] of [['2','1'],['3','2']] as const){
   const m=n.count;
   await w.push(head,from,Number(head)*1000);
   await until(()=>n.count>m);
   const now=await w.entry();
   expect(now.why).toContain(sha(head).slice(0,12));   // read at the new head
   expect(now.since).toBe(e.since);
   const after=w.turn()!;
   expect([after.waiting_since,after.first_asked_at]).toEqual([before.waiting_since,before.first_asked_at]);
  }
 }finally{await w.h.stop()}
});

for(const [what,tasks] of Object.entries({'no task':[],...histories}))
test(`#249: a deferral stands through pushes alone and ends on a person's edit (${what})`,async()=>{
 const w=await worked(...tasks);
 try{
  expect(await w.entry()).toMatchObject({step:tasks.length?'review':'triage'});
  await defer(w);
  await w.push('2','1',1000);
  await decided(w);
  await w.push('3','2',2000);
  await decided(w);
  await w.hook('edited',Date.now()+3000);
  expect(await w.entry()).toMatchObject({was:{decision:'defer',why:'After the release.'}});
 }finally{await w.h.stop()}
});

for(const what of ['a stale review','only a finished fix'])
test(`#249: with ${what}, a push whose webhook the hub missed ends a skip, not a deferral; skipped again it stands`,async()=>{
 for(const decision of ['skip','defer']){
  const w=await worked(...histories[what]!);
  try{
   expect(await w.entry()).toMatchObject({step:'review'});
   if(decision==='skip')await w.skip();else await defer(w);
   // Only a read of GitHub shows the new head: first one whose commit is older than the decision says nothing.
   const missed=(c:string,ms:number)=>{w.gh.commits.set(sha(c),{tree:'',parents:[],message:`commit ${c}`,date:iso(Date.now()+ms)});w.pr.head=sha(c)};
   missed('2',-60_000);
   await decided(w);
   missed('3',0);
   if(decision==='defer'){await decided(w);continue}
   expect(await w.entry()).toMatchObject({step:'review',was:{decision:'skip'}});
   expect(w.h.db.get<{head:string}>('item',{repo,number:10})!.head).toBe(sha('1'));
   await Bun.sleep(5);
   await w.skip('Still not ours.');
   await decided(w);
  }finally{await w.h.stop()}
 }
});

test('#249: a skip at a head whose commit is dated ahead of the hub\'s clock stands there',async()=>{
 const w=await worked(fixed);
 try{
  await w.push('2','1',600_000);
  expect(await w.entry()).toMatchObject({step:'review'});
  await w.skip();
  await decided(w);
 }finally{await w.h.stop()}
});

test('#249: a deferral of another look a person asked for stands through the push that makes the review stale',async()=>{
 const w=await worked({...read,ref:sha('1')});
 try{
  await w.hook('edited',Date.now()-30_000);
  expect(await w.entry()).toMatchObject({step:'relook',next_role:'review'});
  await Bun.sleep(5);
  await defer(w);
  await w.push('2','1',1000);
  expect(w.h.db.count('task',{number:10,stale_at:null})).toBe(0);
  await decided(w);
  await w.hook('edited',Date.now()+2000);
  expect(await w.entry()).toMatchObject({step:'review',was:{decision:'defer'}});
 }finally{await w.h.stop()}
});

test('#249: a deferral made before a review that finished since is over once a push leaves that review behind',async()=>{
 const w=await worked(fixed);
 try{
  await defer(w);
  const now=Date.now();
  w.h.db.insert('task',{...read,repo,kind:'pr',number:10,title:'t',ref:sha('1'),created_at:now,ended_at:now});
  await w.push('2','1',1000);
  expect(await w.entry()).toMatchObject({step:'review',was:{decision:'defer'}});
 }finally{await w.h.stop()}
});

test('#249: a deferral of a pull request Kinetic worked on, which neither GitHub\'s list nor an opened dates, stands after a restart',async()=>{
 const w=await world();
 try{
  const old=Date.now()-3600_000;
  w.gh.commits.set(sha('1'),{tree:'',parents:[],message:'commit 1',date:iso(old)});
  w.h.db.insert('task',{...fixed,repo,kind:'pr',number:10,title:'t',created_at:old,ended_at:old});
  await w.h.hub.start();
  expect(await w.entry()).toMatchObject({step:'review',since:old});
  await defer(w);
  w.h.hub.backlog.reset();   // when each was first seen is not kept over a restart
  await decided(w);
 }finally{await w.h.stop()}
});

test('#249: skipped while no head was known, a head first told by a checks webhook is the skipped one; a push after brings it back',async()=>{
 const w=await world();
 try{
  // The hub knows the pull request only from a comment, which says no head.
  const p:any=w.gh.payload('created',repo,10,{sender:frank}),url=p.pull_request.html_url;
  await w.h.webhook('issue_comment',{...p,pull_request:undefined,comment:{id:611,user:frank,body:'Hello.',html_url:url},
   issue:{number:10,title:'Change 10',state:'open',labels:[],user:frank,html_url:url,pull_request:{html_url:url},updated_at:iso(Date.now()-30_000)}});
  await w.h.hub.start();
  await w.skip();
  expect(w.turn()!.head).toBeNull();
  await w.h.webhook('check_suite',{...w.gh.payload('completed',repo,10,{sender:frank}),pull_request:undefined,check_suite:{head_sha:sha('1'),conclusion:'success',app:{slug:'ci'},pull_requests:[{number:10}]}});
  expect(w.turn()!.head).toBe(sha('1'));
  await decided(w);
  await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')});
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

// Review of revision 4: a skip is of the head the entry was shown at, also when only a read of GitHub said it. The hub's
// webhooks are at head 1; the push to head 2 is on GitHub, its webhook lost or late.
const lost=(w:Awaited<ReturnType<typeof world>>,c:string,at:number,commit=at)=>{
 w.gh.commits.set(sha(c),{tree:'',parents:[],message:`commit ${c}`,date:iso(commit)});
 w.pr.head=sha(c);w.pr.updatedAt=iso(at);
};
const known=(w:Awaited<ReturnType<typeof world>>)=>w.h.db.get<{head:string}>('item',{repo,number:10})!.head;
// GitHub's times are whole seconds.
const secs=(ms:number)=>Math.floor(ms/1000)*1000;
const checksAt=(w:Awaited<ReturnType<typeof world>>,c:string)=>w.h.webhook('check_suite',{...w.gh.payload('completed',repo,10,{sender:frank}),pull_request:undefined,
 check_suite:{head_sha:sha(c),conclusion:'success',app:{slug:'ci'},pull_requests:[{number:10}]}});
// Every read of the backlog but the first goes by the statuses read before.
const cached={refreshMs:300_000,minMs:60_000};

for(const what of ['a stale review','only a finished fix'])
for(const [event,send] of Object.entries({
 'a label':w=>w.hook('labeled',Date.now()+1000,{label:'needs-docs'}),
 'a bot\'s review':async w=>{
  w.pr.updatedAt=iso(Date.now()+1000);
  await w.h.webhook('pull_request_review',{...w.gh.payload('submitted',repo,10,{sender:{id:77,login:'lint[bot]',type:'Bot'}}),review:{id:511,user:{id:77,login:'lint[bot]',type:'Bot'},state:'commented',body:'Nit.',commit_id:sha('2')}});
 },
 'the push\'s own synchronize, late':w=>w.hook('synchronize',secs(Date.now()-60_000),{before:sha('1')}),
 'a synchronize timed after the skip':w=>w.hook('synchronize',Date.now()+1000,{before:sha('1')}),
} as Record<string,(w:Awaited<ReturnType<typeof world>>)=>Promise<unknown>>))
test(`#249: with ${what}, a skip at a head only a read of GitHub showed stands through ${event} there; a push ends it for good`,async()=>{
 const w=await worked(...histories[what]!);
 try{
  lost(w,'2',secs(Date.now()-60_000));
  expect((await w.entry()).why).toContain(sha('2').slice(0,12));
  expect(known(w)).toBe(sha('1'));
  await w.skip();
  await send(w);
  expect(known(w)).toBe(sha('2'));
  await decided(w);
  expect(w.turn()!.head).toBe(sha('2'));
  // To another head and back, with no backlog read between.
  await w.push('3','2',2000);
  expect(w.turn()!.head).toBe('-');
  await w.push('2','3',3000);
  expect(await w.entry()).toMatchObject({step:'review',was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

test('#249: with auto-fill on, a label at a skipped head only a read of GitHub showed opens no task',async()=>{
 const w=await workedIn({autofill:true},fixed);
 try{
  lost(w,'2',secs(Date.now()-60_000));
  expect((await w.entry()).why).toContain(sha('2').slice(0,12));
  await w.skip();
  await w.hook('labeled',Date.now()+1000,{label:'needs-docs'});
  const n=passes(w.h),before=w.h.db.count('task');
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>n.count>0);
  await Bun.sleep(200);
  expect(w.h.db.count('task')).toBe(before);
  expect(events(w.h,'action.autofill')).toEqual([]);
  await decided(w);
 }finally{await w.h.stop()}
});

test('#249: two pushes whose webhooks are late: a skip at the second, as read, stands through both; a later push ends it',async()=>{
 const w=await worked(fixed);
 try{
  const at=secs(Date.now()-60_000);
  lost(w,'2',at);lost(w,'3',at+10_000);
  expect((await w.entry()).why).toContain(sha('3').slice(0,12));
  await w.skip();
  await w.hook('synchronize',at,{head:sha('2'),before:sha('1')});
  lost(w,'3',at+10_000);
  expect(known(w)).toBe(sha('2'));
  await decided(w);
  await w.hook('synchronize',at+10_000,{head:sha('3'),before:sha('2')});
  await decided(w);
  await w.push('4','3',1000);
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

test('#249: a push back to the head the webhooks know, after a skip at one only a read showed, ends the skip; a redelivery of that head does not',async()=>{
 const w=await worked(fixed);
 try{
  const at=secs(Date.now()-60_000);
  await w.hook('labeled',at,{label:'x'});
  lost(w,'2',at);   // in the same second as the label at head 1
  expect(await w.entry()).toBeTruthy();
  await w.skip();
  await w.hook('labeled',at,{head:sha('1'),label:'x'});
  lost(w,'2',at);
  await decided(w);
  await w.push('1','2',1000);
  expect(w.turn()!.head).toBe('-');
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
 }finally{await w.h.stop()}
});

for(const [what,c,ms,ends] of [['the skipped head','2',1000,false],['an older head, timed before the read','1',-120_000,false],['another head, by a label timed after the skip','3',1000,true]] as const)
test(`#249: skipped at a head a read showed while the webhooks had said none, the first webhook shows ${what}: the skip ${ends?'ends':'stands'}`,async()=>{
 const w=await world(),old=Date.now()-3600_000;
 try{
  w.h.db.insert('task',{...fixed,repo,kind:'pr',number:10,title:'t',created_at:old,ended_at:old});
  lost(w,'2',secs(Date.now()-60_000));
  await w.h.hub.start();
  expect((await w.entry()).why).toContain(sha('2').slice(0,12));
  await w.skip();
  await w.hook(c==='1'?'synchronize':'labeled',secs(Date.now()+ms),{head:sha(c),before:sha('0'),label:'x'});
  expect(known(w)).toBe(sha(c));
  if(c==='1')lost(w,'2',secs(Date.now()-60_000));
  expect(w.turn()!.head).toBe(ends?'-':sha('2'));
  if(ends)expect(await w.entry()).toMatchObject({was:{decision:'skip'}});else await decided(w);
 }finally{await w.h.stop()}
});

test('#249: checks at a head only a read showed, just before the skip, leave it the skipped head',async()=>{
 const w=await workedIn({backlog:cached},fixed);
 try{
  lost(w,'2',secs(Date.now()-60_000));
  expect((await w.entry()).why).toContain(sha('2').slice(0,12));
  await checksAt(w,'2');   // something changed since the read, but no newer head
  expect(known(w)).toBe(sha('1'));
  await w.skip();
  await w.hook('labeled',Date.now()+1000,{label:'needs-docs'});
  await decided(w);
 }finally{await w.h.stop()}
});

for(const same of [false,true])
test(`#249: a push since the backlog last read GitHub${same?', in the same second as that read,':''} is the skipped head, and that older read does not end the skip though its commit is dated ahead`,async()=>{
 const w=await workedIn({backlog:cached},...histories['a stale review']!);
 try{
  const at=secs(Date.now()-60_000);
  lost(w,'2',at,Date.now()+600_000);
  expect((await w.entry()).why).toContain(sha('2').slice(0,12));
  await w.hook('synchronize',same?at:at+1000,{head:sha('3'),before:sha('2')});
  await w.skip();
  expect(w.turn()!.head).toBe(sha('3'));
  await decided(w);
  await w.hook('labeled',Date.now()+1000,{label:'needs-docs'});
  await decided(w);
 }finally{await w.h.stop()}
});

// With the late opening (#247): what the rules ask of the lead's decision (backlog.ts, decidedOn) is what the backlog says.
for(const [what,tasks] of Object.entries({'no task':[],...histories}))
for(const decision of ['defer','skip'])
test(`#249: ${decision} with ${what}, then a push: decidedOn agrees with the backlog`,async()=>{
 const w=await worked(...tasks);
 try{
  const agree=async()=>{const listed=!!(await w.entry());expect(w.h.hub.backlog.decidedOn(repo,10,'review')).toBe(!listed);return listed};
  expect(await w.entry()).toBeTruthy();
  if(decision==='defer')await defer(w);else await w.skip();
  expect(await agree()).toBe(false);
  await w.push('2','1',1000);
  expect(await agree()).toBe(decision==='skip');   // read at the new head by now
  await w.hook('edited',Date.now()+2000);
  expect(await agree()).toBe(true);
 }finally{await w.h.stop()}
});

for(const [what,tasks,decision,push,opens] of [
 ['only a finished fix',[fixed],'defer',true,false],['a review cancelled at an older head',[],'defer',true,false],['no task',[],'defer',true,false],
 ['no task',[],'skip',false,false],['no task',[],'skip',true,true],['only a finished fix',[fixed],'skip',true,true]] as const)
test(`#249: ${decision} with ${what}${push?', a push':''}, then the first opened, late: ${opens?'one review opens, once':'nothing opens'}`,async()=>{
 const w=await world(),old=Date.now()-3600_000;
 try{
  w.gh.commits.set(sha('1'),{tree:'',parents:[],message:'commit 1',date:iso(old)});
  await w.hook('labeled',old+1000,{label:'x'});
  for(const t of what.startsWith('a review')?[{role:'review',state:'cancelled',ref:sha('9')}]:tasks)w.h.db.insert('task',{repo,kind:'pr',number:10,title:'t',created_at:old,ended_at:old,...t} as any);
  await w.h.tool(w.h.token(),'rule_define',{name:'on-open',on:'pull_request.opened',roles:[{role:'review'}],when:{}});
  await w.h.hub.start();
  expect(await w.entry()).toBeTruthy();
  if(decision==='defer')await defer(w);else await w.skip();
  if(push){w.gh.commits.set(sha('2'),{tree:'',parents:[],message:'commit 2',date:iso(Date.now()+1000)});await w.hook('synchronize',Date.now()+1000,{head:sha('2'),before:sha('1')})}
  await w.backlog();
  const live=()=>w.h.db.count('task',{repo,number:10,state:'open',role:'review'});
  for(let i=0;i<2;i++){await w.hook('opened',old);await Bun.sleep(30);expect(live()).toBe(opens?1:0)}
 }finally{await w.h.stop()}
});

test('#249: decidedOn agrees with the backlog: a deferral is over once a review finished after it and a push left that review behind',async()=>{
 const w=await worked(fixed);
 try{
  await defer(w);
  expect(w.h.hub.backlog.decidedOn(repo,10,'review')).toBe(true);
  const now=Date.now();
  w.h.db.insert('task',{...read,repo,kind:'pr',number:10,title:'t',ref:sha('1'),created_at:now,ended_at:now});
  await w.push('2','1',1000);
  expect(await w.entry()).toMatchObject({step:'review',was:{decision:'defer'}});
  expect(w.h.hub.backlog.decidedOn(repo,10,'review')).toBe(false);
 }finally{await w.h.stop()}
});

test('#249: decidedOn agrees with the backlog: a skip at a head only a read showed stands through a label there, and ends at a push',async()=>{
 const w=await worked(fixed);
 try{
  lost(w,'2',secs(Date.now()-60_000));
  expect(await w.entry()).toBeTruthy();
  await w.skip();
  await w.hook('labeled',Date.now()+1000,{label:'needs-docs'});
  await decided(w);
  expect(w.h.hub.backlog.decidedOn(repo,10,'review')).toBe(true);
  await w.push('3','2',2000);
  expect(await w.entry()).toMatchObject({was:{decision:'skip'}});
  expect(w.h.hub.backlog.decidedOn(repo,10,'review')).toBe(false);
 }finally{await w.h.stop()}
});
