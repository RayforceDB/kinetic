import {expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {fakeGitHub,give,startHub,trackTimers,type StartedHub,type Test} from './testing';

// In parts, beside each other: recovered-outcome-1.test.ts and on (testing.ts, part).
export default (test:Test)=>{
// An open draft's pull request whose create reply was lost, found merged or closed when the hub recovers it (#284): by its retry
// timer, a start, draft_publish of the same revision or of a newer one. What became of it is recorded with it, in one write, and ends
// the draft it publishes, as its webhook would have; what is not known records nothing and holds the draft back. All on the fake
// GitHub, whose list of a branch's pull requests says what the test has it say (w.says), whatever really became of them.

const repo='octo/project',user={id:42,login:'maintainer'},bot={id:99,login:'kinetic[bot]',type:'Bot'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({...JSON.parse(e.data),seq:e.seq}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;'),rev2=rev1+diff('README.md','# Project','# Project!');
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(2)}};
const ask=(p:Promise<unknown>)=>p.then(a=>({a:a as Record<string,any>,e:''}),(e:Error)=>({a:null,e:e.message}));
const day=(n:number)=>`2026-12-0${n}T00:00:00Z`;
const url=(n:number)=>`https://github.com/${repo}/pull/${n}`;
const retryMs=123_456; // Distinct and beyond the test timeout. Only fire it once the fixture is ready.
type Options={controlledRetry?:boolean,delays?:number[],sources?:number[],output?:string};

// Issue #6's draft: revision 1 approved, its pull request #1000 accepted by GitHub on day 1 with the reply lost.
async function world(o:Options,timers?:ReturnType<typeof trackTimers>){
 const gh=fakeGitHub(),log:string[]=[],lost={next:false},says=new Map<number,Record<string,unknown>>();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main',files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 const items=gh.items.get(repo)!,pulls=`/repos/${repo}/pulls`,list=`GET ${pulls}`,post=`POST ${pulls}`;
 items.push({number:6,title:'Crash on empty input',labels:[],user});
 let held:{call:string,reached:()=>void,wait:Promise<void>}|null=null;
 const opened:number[]=[],listed:string[]=[];
 const send=async(input:string,init:RequestInit)=>{
  const r=await gh.fetch(input,init),p=gh.pulls.at(-1);
  if(init.method==='POST'&&new URL(input).pathname===pulls&&p&&!opened.includes(p.number)){
   opened.push(p.number);
   items.push({number:p.number,title:p.title,body:p.body,labels:[],user:bot,pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head,base:'main',mergeableState:'clean',updatedAt:day(1)}});
  }
  return r;
 };
 const here={id:100,full_name:repo};
 const answer=async(input:string,init:RequestInit,call:string)=>{
  const at=new URL(input);
  if(call===post&&lost.next){lost.next=false;await send(input,init);throw Error('connection reset')}
  if(call===list)listed.push(at.searchParams.get('head')??'');
  if(call===list)return Response.json(items.filter(i=>i.pr?.headRef===at.searchParams.get('head')?.split(':')[1]).map(i=>({number:i.number,title:i.title,body:i.body,user:i.user,state:i.state??'open',
   merged_at:i.pr!.merged?i.pr!.updatedAt:null,updated_at:i.pr!.updatedAt,html_url:url(i.number),head:{ref:i.pr!.headRef,sha:i.pr!.head,repo:here},base:{ref:'main',repo:{...here,default_branch:'main'}},...says.get(i.number)})));
  const of=/\/commits\/([0-9a-f]{40})\/pulls$/.exec(at.pathname)?.[1];
  if(of)return Response.json(items.filter(i=>i.pr?.head===of).map(i=>({number:i.number,head:{ref:i.pr!.headRef,sha:of}})));
  return send(input,init);
 };
 // A call held has its answer already: what happens meanwhile is not in it.
 const fetch=(async(input:string,init:RequestInit={})=>{
  const call=`${init.method??'GET'} ${new URL(input).pathname}`;
  log.push(call);
  const r=await answer(input,init,call);
  if(held?.call===call){const b=held;held=null;b.reached();await b.wait}
  return r;
 }) as typeof globalThis.fetch;
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:false,prStatus:{delayMs:0},
  publish:{delays:timers?[retryMs]:o.delays??[60_000]},...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),node=h.pairNode({login:'alice',id:7});
 const connect=async()=>{const c=await h.connect(node);await c.request('ready',{agents:1,projects:'all',drafts:true});return c};
 let c=await connect();
 const finish=async(output:string,patch='')=>{
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
  await settle(h);
  return Number(a.task);
 };
 // Older pull requests of Kinetic's for the issue, that a consolidation replaces.
 for(const n of o.sources??[]){
  const at=Date.now()-86_400_000,id=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'fix',title:'older',state:'done',created_at:at,ended_at:at,output:'Fixed.',pull_url:url(n)}).id;
  h.db.insert('attempt',{task:id,n:1,node:'n',account:10,login:'dave',assigned_at:at,outcome:'done',entries:2});
  gh.kineticPull(repo,n,`kinetic/task-${id}`,[{message:'Fix #6: older\n\nCo-authored-by: dave <10+dave@users.noreply.github.com>'}]);
 }
 await give(h,repo,6,'fix');
 const t1=await finish(o.output??'Fixed.',rev1);
 await finish(approve);
 const draft1=h.db.get<{id:number}>('draft',{})!.id;
 const w={gh,log,items,lead,finish,t1,t2:0,draft1,post,list,opened,says,
  get h(){return h},
  drafts:()=>h.db.find<{id:number,state:string,pull_task:number|null,pull_url:string|null,published_rev:number|null}>('draft',{},{order:'id',cols:['id','state','pull_task','pull_url','published_rev']}),
  draft:()=>w.drafts()[0]!,
  state:(t=t1)=>{const r=h.hub.coord.task(t)!;return {pull_url:r.pull_url,outcome:r.merged_at!==null&&r.closed_at===null?'merged':r.closed_at!==null&&r.merged_at===null?'closed':r.closed_at===null?null:'both'}},
  writes:(n=0)=>log.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  posts:()=>log.filter(x=>x===post).length,
  publish:(supersedes?:number[])=>ask(h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.',...supersedes?{supersedes}:{}})),
  pull:(n=1000)=>items.find(i=>i.number===n)!,
  // What became of a pull request on GitHub, on a day.
  end(how:'merged'|'closed',n=1000,on=2){const i=w.pull(n);i.state='closed';i.pr!.merged=how==='merged';i.pr!.updatedAt=day(on)},
  // Its closing told while the hub waits for a call held: what it does is not waited for.
  hook:async(n=1000)=>{expect((await h.webhook('pull_request',gh.payload('closed',repo,n,{sender:user}))).ok).toBe(true)},
  // A webhook of it, as GitHub has it now or had it then.
  async tell(action='closed',n=1000,then:{state?:'open'|'closed',merged?:boolean,at?:string}={}){
   const p=gh.payload(action,repo,n,{sender:user}) as {pull_request:Record<string,unknown>};
   Object.assign(p.pull_request,then.state?{state:then.state}:{},then.merged!==undefined?{merged:then.merged}:{},then.at?{updated_at:then.at}:{});
   expect((await h.webhook('pull_request',p)).ok).toBe(true);
   await settle(h);
  },
  async issue(action:'closed'|'reopened'){
   items.find(i=>i.number===6)!.state=action==='closed'?'closed':'open';
   expect((await h.webhook('issues',gh.payload(action,repo,6,{sender:user}))).ok).toBe(true);
   await settle(h);
  },
  async retry(){
   const pending=timers!.live().filter(t=>t.ms===retryMs),before=listed.length;
   expect(pending).toHaveLength(1);
   pending[0]!.fire();
   await h.hub.publish.idle();
   // An open pull under a stop looks unchanged even if the retry never looked for it.
   expect(listed.slice(before)).toContain(`octo:${w.pull().pr!.headRef}`);
  },
  pause(call:string){
   let reached!:()=>void,go!:()=>void;
   const there=new Promise<void>(r=>{reached=r});
   held={call,reached,wait:new Promise<void>(r=>{go=r})};
   return {there,go:()=>go()};
  },
  async begin(){h=await start(h.db);await h.hub.start();await settle(h);c=await connect()},
  async restart(){await h.stop();await w.begin()},
  // Another writer's revision, approved: of the same draft while it is open, else of a new one.
  async write(patch=rev2,output='Docs too.'){
   if(w.drafts().some(d=>d.state!=='closed'))h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Go on'});
   else await give(h,repo,6,'fix');
   const t=await finish(output,patch);
   await finish(approve);
   return t;
  },
  results:(what:'merged'|'closed',t=t1)=>events(h,`result.${what}`).filter(e=>e.task===String(t)),
  ended:(id=draft1)=>events(h,'draft.closed').filter(e=>e.draft===id).map(e=>e.why),
  told:(about:string)=>events(h,'room.message').filter(e=>e.about===about),
  waive:()=>ask(h.tool(createToken(h.db,`boss-${Math.random()}`,Date.now(),'operator'),'draft_waive',{task:String(t1),pull_url:url(1000),why:'Reopened for what it did not do.'})),
  closed:()=>items.filter(i=>i.state==='closed').map(i=>i.number),
 };
 lost.next=true;
 expect((await w.publish(o.sources)).a).toMatchObject({published:false,retrying:true});
 expect(opened).toEqual([1000]);
 expect(w.state()).toEqual({pull_url:null,outcome:null});
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Options={})=>test(`an open draft's lost pull request (#284): ${name}`,async()=>{
 const timers=o.controlledRetry?trackTimers():undefined;
 try{
  const w=await world(o,timers);
  try{await f(w)}finally{await w.h.stop()}
 }finally{timers?.restore()}
},60_000);

// Every way to recover it. ready: what comes before it is lost sight of; go: the recovery.
const ways={
 'the retry timer':{ready:async()=>{},go:async(w:World)=>{for(const end=Date.now()+10_000;w.state().pull_url===null&&Date.now()<end;)await Bun.sleep(10);await settle(w.h)}},
 'a start':{ready:async()=>{},go:(w:World)=>w.restart()},
 'draft_publish of the same revision':{ready:async()=>{},go:async(w:World)=>{await w.publish()}},
 'draft_publish of a newer one':{ready:async(w:World)=>{w.t2=await w.write()},go:async(w:World)=>{await w.publish()}},
 'a start with a newer one':{ready:async(w:World)=>{w.t2=await w.write()},go:(w:World)=>w.restart()},
};
type Way=keyof typeof ways;
const all=Object.keys(ways) as Way[],delays=(way:Way)=>({delays:way==='the retry timer'?[700]:[60_000]});
// Recorded with its outcome on its own draft, once, whatever is told or started again.
async function recorded(w:World,how:'merged'|'closed',o:{result?:number}={}){
 const check=()=>{
  expect(w.state()).toEqual({pull_url:url(1000),outcome:how});
  expect(w.draft()).toMatchObject({state:'closed',pull_task:w.t1,pull_url:url(1000),published_rev:1});
  expect(w.ended()).toEqual([how==='merged'?'merged':'pull request closed']);
  expect(w.results(how)).toHaveLength(o.result??1);
  expect(w.results(how==='merged'?'closed':'merged')).toEqual([]);
  expect(events(w.h,'draft.published').filter(e=>e.draft===w.draft1)).toHaveLength(1);
 };
 check();
 const {merged_at,closed_at}=w.h.hub.coord.task(w.t1)!;
 for(let i=0;i<2;i++){await w.tell();await w.restart()}
 check();
 expect(w.h.hub.coord.task(w.t1)!).toMatchObject({merged_at,closed_at});
}

// ---- Merged ----

for(const way of all)for(const when of ['before','during','after','never'] as const)
run(`merged, its webhook ${when==='never'?'never':when} recovered by ${way}: recorded merged, and an operator can waive it once the issue is closed and reopened`,async w=>{
 await ways[way].ready(w);
 const n=w.log.length;
 if(when==='during'){
  // The list was read before it merged.
  const q=w.pause(w.list),go=ways[way].go(w);
  await q.there;
  w.end('merged');
  await w.hook();
  q.go();
  await go;
 }else{
  w.end('merged');
  if(when==='before')await w.tell();
  await ways[way].go(w);
  if(when==='after')await w.tell();
 }
 expect(w.writes(n)).toEqual([]);
 expect(w.results('merged')).toEqual([expect.objectContaining({repo,number:1000,url:url(1000),item:6,item_kind:'issue',base:'main',found:true})]);
 expect((await w.waive()).e).not.toBe('');
 // Nothing but the webhook of its merge that never came is told again.
 if(when!=='never')await recorded(w,'merged');
 await w.issue('closed');
 await w.issue('reopened');
 if(when==='never'&&way!=='a start'&&way!=='a start with a newer one')await w.restart();
 const t=await w.write(rev2,'Fixed again.');
 expect((await w.publish()).e).toContain(`${url(1000)} (merged, scope fix) already fixes ${repo}#6`);
 expect(events(w.h,'draft.waived')).toEqual([]);
 expect((await w.waive()).e).toBe('');
 expect((await w.publish()).a).toMatchObject({published:true,kind:'pull_request',task:String(t)});
 await w.tell();
 expect(w.posts()).toBe(2);
 expect(w.drafts()[1]).toMatchObject({state:'published',pull_task:t,pull_url:url(1001)});
 expect(w.results('merged')).toHaveLength(1);
 expect(w.ended()).toEqual(['merged']);
},delays(way));

run('merged and its issue closed with it while the list is read: the draft closes once, for its issue, and the merge is recorded',async w=>{
 const q=w.pause(w.list),go=w.publish();
 await q.there;
 w.end('merged');
 await w.hook();
 expect((await w.h.webhook('issues',w.gh.payload('closed',repo,6,{sender:user}))).ok).toBe(true);
 q.go();
 await go;
 expect(w.state()).toEqual({pull_url:url(1000),outcome:'merged'});
 expect(w.ended()).toEqual(['issue closed']);
 await w.tell();
 expect(w.results('merged')).toHaveLength(1);
 expect(w.ended()).toEqual(['issue closed']);
});

// ---- Closed unmerged ----

for(const way of all)for(const when of ['before','during','never'] as const)for(const stale of when==='before'?[false,true]:[false])
run(`closed unmerged, its webhook ${when==='never'?'never':when} recovered by ${way}${stale?', the list still saying open':''}: recorded closed, and the next writer's new draft opens its own`,async w=>{
 await ways[way].ready(w);
 const n=w.log.length;
 if(when==='during'){
  const q=w.pause(w.list),go=ways[way].go(w);
  await q.there;
  w.end('closed');
  await w.hook();
  q.go();
  await go;
 }else{
  w.end('closed');
  if(when==='before')await w.tell();
  if(stale)w.says.set(1000,{state:'open',merged_at:null,updated_at:day(1)});
  await ways[way].go(w);
 }
 expect(w.writes(n)).toEqual([]);
 expect(w.results('closed')).toEqual([expect.objectContaining({repo,number:1000,url:url(1000),found:true})]);
 await recorded(w,'closed');
 expect((await w.waive()).e).toContain('is closed: it fixes nothing');
 const t=await w.write();
 expect(w.drafts()).toHaveLength(2);
 expect((await w.publish()).a).toMatchObject({published:true,kind:'pull_request',pull_url:url(1001),task:String(t)});
 // Told again, late: the new draft is not its own.
 await w.tell('closed',1000,{at:day(3)});
 await w.restart();
 expect(w.drafts()[1]).toMatchObject({state:'published',pull_task:t,pull_url:url(1001)});
 expect(w.ended(w.drafts()[1]!.id)).toEqual([]);
 expect(w.ended()).toEqual(['pull request closed']);
 expect(w.posts()).toBe(2);
},delays(way));

run('recorded closed from a list older than its merge: its webhook makes it merged, and the draft is not closed twice',async w=>{
 w.end('merged');
 w.says.set(1000,{merged_at:null});
 await w.publish();
 expect(w.state().outcome).toBe('closed');
 for(let i=0;i<2;i++)await w.tell();
 expect(w.state().outcome).toBe('merged');
 expect(w.results('merged')).toHaveLength(1);
 expect(w.ended()).toEqual(['pull request closed']);
});

// ---- Partial work, the issue still open ----

for(const way of all)run(`partial work merged, recovered by ${way}: only its draft closes, and the next writer's new draft, on the same open issue, is left alone by a late webhook`,async w=>{
 await ways[way].ready(w);
 w.end('merged');
 await ways[way].go(w);
 expect(w.ended()).toEqual(['merged']);
 if(w.t2)expect((await w.publish()).e).toContain(`is closed (merged): its pull request is ${url(1000)}`);
 const t=await w.write();
 expect(w.drafts()).toHaveLength(2);
 await w.tell();
 expect(w.drafts()[1]).toMatchObject({state:'open',pull_url:null});
 expect((await w.publish()).a).toMatchObject({published:true,task:String(t),pull_url:url(1001)});
 await w.tell('closed',1000,{at:day(3)});
 expect(w.drafts()).toEqual([expect.objectContaining({state:'closed',pull_url:url(1000)}),expect.objectContaining({state:'published',pull_url:url(1001),pull_task:t})]);
 expect(w.results('merged')).toHaveLength(1);
},{...delays(way),output:'Did half of it.\nSCOPE: partial'});

// ---- The list against what the hub was told ----

for(const way of all)for(const [says,o] of [['open',{state:'open',merged_at:null}],['closed unmerged',{merged_at:null}],['closed unmerged, later',{merged_at:null,updated_at:day(5)}],['closed at a date that is none',{merged_at:'yesterday'}]] as const)
run(`its merge told, the list says ${says}, recovered by ${way}: merged`,async w=>{
 await ways[way].ready(w);
 w.end('merged');
 await w.tell();
 w.says.set(1000,o);
 await ways[way].go(w);
 await recorded(w,'merged');
},delays(way));

// Not known: neither recorded nor another opened, whoever asks, until GitHub says it plainly.
async function unknown(w:World,way:Way,then:'merged'|'closed'|'open',plain:()=>unknown){
 const n=w.log.length;
 if(way==='the retry timer')for(const end=Date.now()+10_000;!w.log.slice(n).includes(w.list)&&Date.now()<end;)await Bun.sleep(10);
 else await ways[way].go(w);
 await settle(w.h);
 const held=()=>{
  expect(w.log.slice(n)).toContain(w.list);
  expect(w.writes(n)).toEqual([]);
  expect(w.state()).toEqual({pull_url:null,outcome:null});
  expect(w.draft()).toMatchObject({state:'open',pull_url:null,published_rev:null});
  expect(w.closed().filter(x=>x!==1000)).toEqual([]);
  expect([...w.results('merged'),...w.results('closed'),...w.ended(),...events(w.h,'draft.superseded')]).toEqual([]);
 };
 held();
 const r=await w.publish();
 expect(r.e||r.a!.error).toContain('GitHub\'s list contradicts itself on its pull request, or what the hub was told of it');
 held();
 expect((await w.waive()).e).toContain('has no pull request');
 plain();
 if(way==='draft_publish of a newer one'||way==='a start with a newer one')expect(events(w.h,'draft.pull_seen')).toEqual([expect.objectContaining({url:url(1000),state:null,task:w.t1})]);
 const {e}=await w.publish();
 expect(w.state()).toEqual({pull_url:url(1000),outcome:then==='open'?null:then});
 if(then!=='open')return expect(w.ended()).toEqual([then==='merged'?'merged':'pull request closed']);
 expect(e).toBe('');
 expect(w.draft()).toMatchObject({state:'published',pull_url:url(1000)});
}
const odd:[string,Record<string,unknown>][]=[['a merge date that is none',{merged_at:'yesterday'}],['31 February',{merged_at:'2026-02-31T00:00:00Z'}],['a merge date and no state',{state:undefined}],['neither date nor state',{merged_at:null,state:undefined}],
 ...[undefined,false,'',0].map((merged_at):[string,Record<string,unknown>]=>[`closed, and ${JSON.stringify(merged_at)??'nothing'} for a merge date`,{merged_at}]),['a merge date, and not merged',{merged:false}],['no merge date, and merged',{merged_at:null,merged:true}]];
for(const way of all)for(const [how,o] of odd)run(`the list says ${how}, looked at by ${way}: not known, so nothing is recorded, closed or opened, until it is said plainly`,async w=>{
 await ways[way].ready(w);
 w.end('merged');
 w.says.set(1000,o);
 await unknown(w,way,'merged',()=>w.says.clear());
},{...delays(way),sources:/^draft_publish/.test(way)?[900]:[]});

// What the hub was told of it on day 3, against a list of another day: the later one holds, and of the same second, or without a time, neither.
const told:[string,(w:World)=>Promise<unknown>,Record<string,unknown>,'open'|'closed'|'merged'][]=[
 ['reopened',w=>w.tell('reopened',1000,{state:'open',merged:false,at:day(3)}),{state:'closed',merged_at:null},'closed'],
 ['closed unmerged',w=>w.tell('closed',1000,{state:'closed',merged:false,at:day(3)}),{state:'open',merged_at:null},'open'],
 ['closed unmerged',w=>w.tell('closed',1000,{state:'closed',merged:false,at:day(3)}),{state:'closed',merged_at:day(3)},'merged'],
];
for(const [what,tell,o,then] of told)for(const way of ['draft_publish of the same revision','draft_publish of a newer one','a start'] as const)for(const at of [day(3),undefined,'soon'])
run(`${what}, as the hub was told, and the list says ${then} ${at===undefined?'without a time':at==='soon'?'at a time that is none':'at that second'}, looked at by ${way}: not known; at a later one the list holds`,async w=>{
 await ways[way].ready(w);
 await tell(w);
 w.says.set(1000,{...o,updated_at:at});
 await unknown(w,way,then,()=>w.says.set(1000,{...o,updated_at:day(4)}));
});
for(const [what,tell,o,then] of [
 ['reopened',told[0]![1],{state:'closed',merged_at:null},null],['closed unmerged',told[1]![1],{state:'open',merged_at:null},'closed'],
] as const)run(`${what}, as the hub was told, and an older list says otherwise: what the hub was told holds`,async w=>{
 await tell(w);
 w.says.set(1000,{...o,updated_at:day(2)});
 await w.publish();
 expect(w.state()).toEqual({pull_url:url(1000),outcome:then});
 expect(w.draft().state).toBe(then?'closed':'published');
});
for(const [what,tell] of [told[0]!,told[1]!])run(`${what} after the merge an older list tells: not known`,async w=>{
 await tell(w);
 w.says.set(1000,{state:'closed',merged_at:day(2),updated_at:day(2)});
 await unknown(w,'draft_publish of the same revision','merged',()=>w.says.set(1000,{state:'closed',merged_at:day(4),updated_at:day(4)}));
});

// Two webhooks of one second that say otherwise settle nothing, in whichever order they come: only a list of later does.
const closing=(w:World,at=day(3))=>w.tell('closed',1000,{state:'closed',merged:false,at}),reopening=(w:World,at=day(3))=>w.tell('reopened',1000,{state:'open',merged:false,at});
for(const [what,first,second] of [['closed, then reopened',closing,reopening],['reopened, then closed',reopening,closing]] as const)
for(const [says,o,then] of [['open',{state:'open',merged_at:null},'open'],['closed unmerged',{state:'closed',merged_at:null},'closed'],['merged',{state:'closed',merged_at:day(2)},'merged']] as const)
for(const [when,at] of [['of that second',day(3)],['older',day(1)],['without a time',undefined]] as const)
run(`${what} in one second, as the hub was told, and a list ${when} says ${says}: not known, and what it was to replace stays open; a later list holds`,async w=>{
 await first(w);
 await second(w);
 w.says.set(1000,{...o,updated_at:at});
 await unknown(w,'draft_publish of the same revision',then,()=>w.says.set(1000,{...o,updated_at:day(4)}));
 expect(w.closed().includes(900)).toBe(then!=='closed');
},{sources:[900]});
run('closed, and a comment of that second still says open, as an older list does: not known',async w=>{
 await closing(w);
 const c=w.gh.payload('created',repo,1000,{sender:user}) as Record<string,any>,issue={...c.issue??c.pull_request,number:1000,state:'open',updated_at:day(3),pull_request:{html_url:url(1000)}};
 expect((await w.h.webhook('issue_comment',{action:'created',repository:c.repository,installation:c.installation,sender:user,issue,comment:{id:1,body:'Done here.',user,html_url:`${url(1000)}#c1`}})).ok).toBe(true);
 expect(w.h.db.get('item',{number:1000},{cols:['state','meta_state']})).toEqual({state:'closed',meta_state:'open'});
 w.says.set(1000,{state:'open',merged_at:null,updated_at:day(3)});
 await unknown(w,'draft_publish of the same revision','closed',()=>w.says.set(1000,{state:'closed',merged_at:null,updated_at:day(4)}));
},{sources:[900]});

run('not known for long: the lead is told once, delete nothing, and the look that finds it plain records it',async w=>{
 w.t2=await w.write();
 w.end('merged');
 w.says.set(1000,{merged_at:undefined});
 await w.publish();
 w.h.db.update('event',{type:'task.proposal_unread'},{ts:Date.now()-3_600_000});
 for(let i=0;i<2;i++){await w.restart();await w.publish()}
 expect(w.told('publish-unread')).toEqual([expect.objectContaining({mentions:['lead'],text:expect.stringContaining('delete nothing')})]);
 w.says.clear();
 await w.restart();
 await recorded(w,'merged');
});

// ---- Another pull request's ----

const elsewhere:[string,Record<string,unknown>,string][]=[
 ['its URL is another number\'s',{html_url:url(77)},'Invalid list'],['its URL is another repository\'s',{html_url:'https://github.com/octo/other/pull/1000'},'Invalid list'],['its number is another',{number:77},'Invalid list'],
 ['its head is in another repository',{head:{ref:'HEAD',sha:'SHA',repo:{id:7,full_name:'octo/fork'}}},'the head of the pull request of'],
 ['its head\'s repository is gone',{head:{ref:'HEAD',sha:'SHA',repo:null}},'the head of the pull request of'],
 ['its base is in another repository',{base:{ref:'main',repo:{id:7,full_name:'octo/upstream'}}},'the base of the pull request of'],
];
for(const way of all.filter(x=>x!=='the retry timer'))for(const [how,o,text] of elsewhere)for(const as of ['open','merged','closed'] as const)
run(`listed ${as}, but ${how}, looked at by ${way}: neither recorded nor another opened`,async w=>{
 await ways[way].ready(w);
 if(as!=='open')w.end(as);
 if(as==='merged')await w.tell();
 const pr=w.pull().pr!,head=o.head as Record<string,unknown>|undefined;
 w.says.set(1000,{...o,...head?{head:{...head,ref:pr.headRef,sha:pr.head}}:{}});
 const n=w.log.length;
 await ways[way].go(w);
 const r=await w.publish();
 expect(r.e||r.a!.error).toContain(text);
 expect(w.writes(n)).toEqual([]);
 expect(w.state()).toEqual({pull_url:null,outcome:null});
 expect(w.draft()).toMatchObject({state:'open',pull_url:null});
 expect([...w.results('merged'),...w.results('closed')]).toEqual([]);
 w.says.clear();
 await w.publish();
 expect(w.state()).toEqual({pull_url:url(1000),outcome:as==='open'?null:as});
});

run('a closed draft\'s is not taken from another repository either',async w=>{
 w.end('merged');
 await w.issue('closed');
 const pr=w.pull().pr!;
 w.says.set(1000,{head:{ref:pr.headRef,sha:pr.head,repo:{id:7,full_name:'octo/fork'}}});
 await w.restart();
 expect(w.state()).toEqual({pull_url:null,outcome:null});
 w.says.clear();
 await w.restart();
 expect(w.state()).toEqual({pull_url:url(1000),outcome:'merged'});
});

run('a closed draft\'s closed unmerged, as the hub was told, is recorded so though a stale list says open, and told once',async w=>{
 w.end('closed');
 await w.issue('closed');
 await w.tell();
 w.says.set(1000,{state:'open',updated_at:day(1)});
 for(let i=0;i<2;i++){await w.restart();await w.tell('closed',1000,{at:day(3)})}
 expect(w.state()).toEqual({pull_url:url(1000),outcome:'closed'});
 expect(w.results('closed')).toHaveLength(1);
 expect(w.ended()).toEqual(['issue closed']);
});

// ---- A consolidation ----

const left=(w:World,why:string)=>{
 expect(w.pull(900).state??'open').toBe('open');
 expect(w.gh.comments.get(`${repo}#900`)??[]).toEqual([]);
 expect(w.told('supersedes-left-open')).toEqual([expect.objectContaining({text:expect.stringContaining(why)})]);
};
for(const way of ['draft_publish of the same revision','draft_publish of a newer one','a start with a newer one'] as const)for(const how of ['the list says so','told, and a stale list says open','told while a stale list is read'] as const)
run(`a consolidation's closed unmerged (${how}), recovered by ${way}, closes none it was to replace`,async w=>{
 await ways[way].ready(w);
 const n=w.log.length;
 if(how==='told while a stale list is read'){
  const q=w.pause(w.list),go=ways[way].go(w);
  await q.there;
  w.end('closed');
  await w.hook();
  q.go();
  await go;
 }else{
  w.end('closed');
  if(how!=='the list says so'){await w.tell();w.says.set(1000,{state:'open',updated_at:day(1)})}
  await ways[way].go(w);
 }
 expect(w.writes(n)).toEqual([]);
 expect(w.state().outcome).toBe('closed');
 left(w,'is closed, unmerged: it replaces nothing');
 await w.restart();
 expect(w.writes(n)).toEqual([]);
},{sources:[900]});

for(const way of ['draft_publish of the same revision','draft_publish of a newer one'] as const)run(`a consolidation's merged, recovered by ${way}: the draft closes with it, and what it replaces does too, once`,async w=>{
 await ways[way].ready(w);
 w.end('merged');
 await w.tell();
 w.says.set(1000,{state:'open',merged_at:null});
 await ways[way].go(w);
 expect(w.ended()).toEqual(['merged']);
 expect(w.closed()).toEqual([900,1000]);
 await w.restart();
 expect(w.gh.comments.get(`${repo}#900`)).toHaveLength(1);
},{sources:[900]});

run('a consolidation\'s closed unmerged while the hub reads the first it replaces: that one stays open',async w=>{
 const q=w.pause(`GET /repos/${repo}/pulls/900`);
 // The first read is the credit's, the second the one right before it closes.
 const go=w.publish([900]);
 await q.there;
 const again=w.pause(`GET /repos/${repo}/pulls/900`);
 q.go();
 let at=again;
 for(;;){
  await at.there;
  if(w.state().pull_url)break;
  const next=w.pause(`GET /repos/${repo}/pulls/900`);
  at.go();at=next;
 }
 w.end('closed');
 await w.hook();
 at.go();
 await go;
 expect(w.state().outcome).toBe('closed');
 left(w,'was closed since, unmerged');
},{sources:[900]});

// ---- Stopped, and concurrent ----

for(const way of ['draft_publish of the same revision','draft_publish of a newer one'] as const)for(const how of ['merged','closed'] as const)
run(`${how}, the hub stopped while ${way} reads the list: the next start records it, once`,async w=>{
 await ways[way].ready(w);
 w.end(how);
 const q=w.pause(w.list);
 void ways[way].go(w).catch(()=>{});
 await q.there;
 expect(w.state().pull_url).toBeNull();
 expect(w.ended()).toEqual([]);
 const stop=w.h.stop();
 q.go();
 await stop;
 await w.begin();
 await recorded(w,how);
});

run('the outcome, the pull request and the end of the draft are one write: none is there without the others',async w=>{
 w.end('merged');
 const seen:unknown[]=[];
 // What a hub stopped after that write leaves: every event of it was committed when the first is heard.
 w.h.hub.store.listen(e=>{if(e.type==='draft.published'||e.type==='draft.closed'||e.type==='result.merged')seen.push([e.type,w.state().outcome,w.draft().state,w.results('merged').length,w.ended()])});
 await w.publish();
 expect(seen).toEqual(['draft.published','result.merged','draft.closed'].map(x=>[x,'merged','closed',1,['merged']]));
});

run('two draft_publish at once, and the webhook with them, record it once',async w=>{
 w.t2=await w.write();
 w.end('merged');
 await Promise.all([w.publish(),w.publish(),w.tell(),w.tell()]);
 await recorded(w,'merged');
 expect(w.posts()).toBe(1);
});

// ---- Two pull requests of one draft, of two revisions ----

// Revision 2 has one too, #1001, as an older hub asked for it.
async function two(w:World){
 w.t2=await w.write();
 const first=w.h.db.get<{seq:number,data:string}>('event',{type:'draft.publishing'},{cols:['seq','data']})!;
 const sent=w.h.db.get<{data:string}>('event',{type:'task.proposal_sent'},{cols:['data']})!,head=w.pull().pr!.head;
 // Its commit: revision 2 on the same base.
 w.gh.refs.set(`${repo} kinetic/task-${w.t2}`,head);
 const sha=w.gh.push(repo,`kinetic/task-${w.t2}`,{'README.md':'# Project!\n'});
 w.gh.commits.set(sha,{...w.gh.commits.get(sha)!,parents:w.gh.commits.get(head)!.parents});
 const add=(type:string,subject:string,data:unknown)=>w.h.db.insert('event',{ts:Date.now(),type,subject,data:JSON.stringify(data),public:0});
 add('draft.publishing',`${repo}#6`,{...JSON.parse(first.data),revision:2,task:w.t2});
 add('task.proposal_sent',String(w.t2),{...JSON.parse(sent.data),revision:2,sha});
 w.h.db.update('draft',{},{pull_task:w.t2});
 w.items.push({...w.pull(),number:1001,body:w.pull().body!.replaceAll(`task:${w.t1} `,`task:${w.t2} `),pr:{...w.pull().pr!,head:sha,headRef:`kinetic/task-${w.t2}`}});
}
const both=(w:World,n:number)=>{
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_url:null,published_rev:null});
 for(const t of [w.t1,w.t2])expect(w.state(t)).toEqual({pull_url:null,outcome:null});
};
for(const third of [false,true])for(const via of ['draft_publish','a start'] as const)
run(`revision 1's merged, as the hub was told, a stale list says closed unmerged, and revision 2 has one open: the ${via==='a start'?'start':via} takes neither${third?' and pushes no revision 3':''}, and names both`,async w=>{
 await two(w);
 if(third)await w.write(rev2.replace('Project!','Project?'));
 w.end('merged');
 await w.tell();
 w.says.set(1000,{merged_at:null});
 const n=w.log.length;
 if(via==='a start')await w.restart();
 const {e}=await w.publish();
 for(const text of [`${url(1000)} (merged) of revision 1`,`${url(1001)} (open) of revision 2`])expect(e).toContain(text);
 both(w,n);
 expect(events(w.h,'draft.pull_seen')).toEqual([expect.objectContaining({url:url(1000),state:'merged',revision:1}),expect.objectContaining({url:url(1001),state:'open',revision:2})]);
 expect(w.told('publish-several')).toHaveLength(1);
});

for(const [how,o] of [['nothing for a merge date',{merged_at:undefined}],['false for one',{merged_at:false}],['an empty one',{merged_at:''}]] as const)
run(`revision 1's listed closed with ${how} is not closed unmerged: revision 2's open one is not taken, and both are kept as evidence`,async w=>{
 await two(w);
 w.end('merged');
 w.says.set(1000,o);
 const n=w.log.length,{e}=await w.publish();
 expect(e).toContain('GitHub\'s list contradicts itself on its pull request');
 expect(e).toContain(`GitHub has ${url(1001)} of revision 2`);
 both(w,n);
 expect(events(w.h,'draft.pull_seen').map(x=>[x.url,x.state])).toEqual([[url(1000),null],[url(1001),'open']]);
});

for(const third of [false,true])run(`revision 1's merge told while revision 2's is read, the list of the first saying closed: ${third?'no revision 3 goes on the second':'the second is not taken'}`,async w=>{
 await two(w);
 if(third)await w.write(rev2.replace('Project!','Project?'));
 w.end('merged');
 w.says.set(1000,{merged_at:null});
 const n=w.log.length;
 let q=w.pause(w.list);
 const go=w.publish();
 await q.there;
 const next=w.pause(w.list);
 q.go();
 q=next;
 await q.there;
 await w.hook();
 q.go();
 const {e}=await go;
 expect(e).toContain(`${url(1000)} (merged) of revision 1`);
 both(w,n);
});

run('revision 1\'s merge told once revision 2 was let go on beside it: the second is not recorded, and both are named by the next try',async w=>{
 await two(w);
 w.end('merged');
 w.says.set(1000,{merged_at:null});
 const n=w.log.length,go=w.publish();
 // Both are looked at twice before the fifth list, of revision 2's to record it.
 for(let i=0,q=w.pause(w.list);;i++){
  await q.there;
  if(i===4){await w.hook();q.go();break}
  const next=w.pause(w.list);
  q.go();q=next;
 }
 expect((await go).a).toMatchObject({published:false,error:expect.stringContaining(`${url(1000)}, of another revision of this draft, is not closed unmerged after all`)});
 both(w,n);
 expect((await w.publish()).e).toContain(`${url(1000)} (merged) of revision 1`);
 both(w,n);
});

// Revision 2's is taken beside revision 1's, which a list that lags shows closed unmerged, and revision 3 is to go on it: the merge
// of the first is told once the second was read, before or after anything of revision 3 is written, or before it is asked for.
const third=rev2.replace('Project!','Project?'),pull2=`/repos/${repo}/pulls/1001`,git=`/repos/${repo}/git`;
const beside=async(w:World)=>{w.end('merged');w.says.set(1000,{merged_at:null})};
const kept=(w:World,head:string|undefined)=>{
 expect(w.gh.refs.get(`${repo} kinetic/task-${w.t2}`)).toBe(head!);
 expect(w.draft()).toMatchObject({state:'published',pull_task:w.t2,pull_url:url(1001),published_rev:2});
 expect(events(w.h,'draft.pull_seen')).toEqual([expect.objectContaining({url:url(1000),state:'closed',revision:1,task:w.t1})]);
 expect(w.told('publish-merged-beside')).toEqual([expect.objectContaining({mentions:['lead'],text:expect.stringContaining(url(1000))})]);
};
const names=(w:World,e:string)=>{for(const x of [`${url(1000)} of revision 1 (task ${w.t1}, kinetic/task-${w.t1}) was merged`,url(1001)])expect(e).toContain(x)};
for(const [when,call,nth] of [['its pull request is first read',`GET ${pull2}`,2],['its branch is first read',`GET ${git}/ref/heads/BRANCH`,1],['its files are written',`POST ${git}/blobs`,1],
 ['its tree is written',`POST ${git}/trees`,1],['its commit is written',`POST ${git}/commits`,1],['its pull request is read again',`GET ${pull2}`,3]] as const)
run(`revision 1's merge told while ${when} for revision 3, revision 2's taken beside it: nothing more is written, the branch stays, and both are named`,async w=>{
 await two(w);
 await w.write(third);
 await beside(w);
 const head=w.gh.refs.get(`${repo} kinetic/task-${w.t2}`),at=call.replace('BRANCH',`kinetic/task-${w.t2}`);
 // Of the reads that follow the recording of the second only: the first of its pull request is the item's status, not the push.
 let q=w.pause(at);
 const from=w.log.length,go=w.publish();
 for(let i=0;;){
  await q.there;
  if(w.draft().state==='published'&&++i===nth)break;
  const next=w.pause(at);
  q.go();q=next;
 }
 const n=w.log.length;
 expect(w.log.slice(from).includes(`POST ${git}/commits`)).toBe(when.endsWith('its commit is written')||when.endsWith('read again'));
 await w.hook();
 q.go();
 names(w,(await go).e);
 expect(w.writes(n)).toEqual([]);
 kept(w,head);
 // Nor by a later request, or after a start.
 await w.restart();
 names(w,(await w.publish()).e);
 expect(w.writes(n)).toEqual([]);
 kept(w,head);
});
run('revision 1\'s merge told after revision 2\'s was published beside it: no commit goes on the second, and once that is closed a new draft waits for a waiver of the first',async w=>{
 await two(w);
 await beside(w);
 expect((await w.publish()).e).toBe('');
 await w.tell();
 await w.write(third);
 const n=w.log.length,head=w.gh.refs.get(`${repo} kinetic/task-${w.t2}`);
 for(let i=0;i<2;i++){names(w,(await w.publish()).e);await w.restart()}
 names(w,(await ask(w.h.tool(w.lead,'draft_breaking',{repo,number:6,text:'a is 2 now: pass 1.',why:'Noted.'}))).e);
 expect(w.writes(n)).toEqual([]);
 kept(w,head);
 // The way on: a person closes the second, and the next writer begins a new draft.
 w.end('closed',1001);
 await w.tell('closed',1001);
 expect(w.ended()).toEqual(['pull request closed']);
 await w.write(third);
 const {e}=await w.publish();
 expect(e).toContain(`${url(1000)} (merged, scope fix) already fixes ${repo}#6`);
 expect(w.state()).toEqual({pull_url:url(1000),outcome:'merged'});
 expect(w.results('merged')).toHaveLength(1);
 expect(w.writes(n)).toEqual([]);
});
run('revision 1\'s merge told once revision 2\'s, a consolidation, replaced what it was to: no credit is added to it',async w=>{
 await two(w);
 await beside(w);
 await w.publish();
 expect(w.closed()).toContain(900);
 const n=w.log.length,credit=()=>ask(w.h.tool(w.lead,'draft_credit',{repo,number:6,why:'Theirs too.'})),q=w.pause(`GET /repos/${repo}/pulls/1001`),go=credit();
 await q.there;
 await w.hook();
 q.go();
 names(w,(await go).e);
 names(w,(await credit()).e);
 expect(w.writes(n)).toEqual([]);
},{sources:[900]});
run('revision 1\'s closed unmerged stays so: revision 3 goes on revision 2\'s, and the first is kept as evidence',async w=>{
 await two(w);
 await w.write(third);
 w.end('closed');
 await w.publish();
 await w.tell();
 expect(w.draft()).toMatchObject({state:'published',pull_url:url(1001),published_rev:3});
 expect(events(w.h,'draft.pull_seen')).toEqual([expect.objectContaining({url:url(1000),state:'closed',revision:1})]);
 expect(w.told('publish-merged-beside')).toEqual([]);
});
// What a consolidation is to replace, while the hub reads the first of them right before closing it.
for(const [what,tell,why] of [
 ['revision 1\'s merge is told',async(w:World)=>{await w.hook()},`${url(1000)} of revision 1`],
 ['revision 2\'s own is told closed and reopened in one second',async(w:World)=>{
  for(const [action,state] of [['closed','closed'],['reopened','open']] as const){
   const p=w.gh.payload(action,repo,1001,{sender:user}) as {pull_request:Record<string,unknown>};
   Object.assign(p.pull_request,{state,merged:false,updated_at:day(3)});
   expect((await w.h.webhook('pull_request',p)).ok).toBe(true);
  }
 },`what became of ${url(1001)} is not known`],
] as const)run(`a consolidation's of revision 2, taken beside revision 1's: ${what} while what it replaces is read, which stays open`,async w=>{
 await two(w);
 await w.write(third);
 await beside(w);
 let q=w.pause(`GET /repos/${repo}/pulls/900`);
 const go=w.publish();
 for(;;){
  await q.there;
  if(w.draft().state==='published')break;
  const next=w.pause(`GET /repos/${repo}/pulls/900`);
  q.go();q=next;
 }
 await tell(w);
 q.go();
 await go;
 left(w,why);
},{sources:[900]});

run('revision 1\'s closed unmerged for good gives way to revision 2\'s open one, as before',async w=>{
 await two(w);
 w.end('closed');
 await w.tell();
 expect((await w.publish()).e).toBe('');
 expect(w.draft()).toMatchObject({state:'published',pull_task:w.t2,pull_url:url(1001)});
 expect(w.posts()).toBe(1);
});

// ---- The scope a recovered one says (#310) ----

for(const [from,to] of [['fix','partial'],['partial','fix']] as const)for(const way of ['draft_publish of the same revision','a start'] as const)
run(`recovered open as ${from} by ${way}, and a revision that says ${to} goes on it: its merge waits for the scope to be settled`,async w=>{
 await ways[way].go(w);
 expect(w.draft()).toMatchObject({state:'published',pull_url:url(1000),published_rev:1});
 expect(w.h.hub.coord.task(w.t1)!.scope).toBe(from==='fix'?'fix':'part');
 const status=()=>w.h.tool(w.lead,'draft_status',{repo,number:6}) as Promise<Record<string,unknown>>;
 expect(await status()).not.toHaveProperty('scope_mismatch');
 await w.write(rev2,`Docs too.\nSCOPE: ${to}`);
 expect((await w.publish()).a).toMatchObject({published:true,kind:'commit',revision:2});
 await w.restart();
 expect(await status()).toHaveProperty('scope_mismatch');
 const n=w.log.length;
 expect((await ask(w.h.tool(w.lead,'item_merge',{repo,number:1000,why:'Ready.',force:true}))).e).toContain(`its scope is ${to==='fix'?'fix':'partial'} now`);
 expect(w.writes(n)).toEqual([]);
},{output:from==='partial'?'Half of it.\nSCOPE: partial':'Fixed.'});

// ---- One opened now ----

for(const how of ['merged','closed'] as const)run(`${how} before GitHub's reply to the request that opened it reaches the hub: recorded so`,async w=>{
 // The first is out of the way, and the issue's new draft is published with the reply on its way.
 w.end('closed');
 await w.publish();
 const t=await w.write(),q=w.pause(w.post),go=w.publish();
 await q.there;
 w.end(how,1001);
 await w.hook(1001);
 q.go();
 expect((await go).a).toMatchObject({published:true,pull_url:url(1001),pull_state:how});
 expect(w.state(t)).toEqual({pull_url:url(1001),outcome:how});
 expect(w.ended(w.drafts()[1]!.id)).toEqual([how==='merged'?'merged':'pull request closed']);
 expect(w.results(how,t)).toHaveLength(1);
});

// ---- After "No more rounds" (#321) ----

// A person refuses the draft more rounds, and says what becomes of it, where said. q: the hub's question about that.
const room=`#${repo}/6`;
const questions=(w:World)=>events(w.h,'room.message').filter(e=>e.kind==='question'&&e.about==='disposition'&&e.passes===undefined).map(e=>e.seq as number);
const reply=(w:World,q:number,choice:string)=>w.h.hub.rooms.post({kind:'person',key:'boss',login:'boss',account:5},room,'',{kind:'answer',reply_to:q,choice});
async function refuse(w:World,said?:string){
 reply(w,w.h.hub.drafts.ask(w.h.hub.drafts.live(repo,6)!,'It takes long.')!,'No more rounds');
 const q=questions(w).at(-1)!;
 if(said)reply(w,q,said);
 await settle(w.h);
 return q;
}
const operator=(w:World)=>ask(w.h.tool(createToken(w.h.db,`ops-${Math.random()}`,Date.now(),'operator'),'draft_publish',{repo,number:6,why:'Look for it.'}));
const needs=async(w:World)=>((await (await w.h.board(w.h.signIn('boss',5))).request('needs.list')).needs as {request:number}[]).map(n=>n.request);
const fixes=(w:World)=>w.h.db.find<{id:number}>('task',{repo,number:6,role:'fix'},{cols:['id']}).length;
// Its question is over, no other comes, a late answer changes nothing, and the hub gives the closed draft no writer.
async function over(w:World,q:number,decided:number){
 const count=questions(w).length,given=fixes(w),n=w.log.length;
 expect(await needs(w)).toEqual([]);
 reply(w,q,'Publish it as it is');
 await settle(w.h);
 await w.restart();
 w.h.hub.nudges.undecided();
 await settle(w.h);
 expect([questions(w).length,fixes(w),events(w.h,'draft.decided').length]).toEqual([count,given,decided]);
 expect(await needs(w)).toEqual([]);
 expect(w.h.hub.drafts.live(repo,6)).toBeNull();
 expect(w.writes(n)).toEqual([]);
}

for(const how of ['merged','closed'] as const)for(const said of [undefined,'Take it over','Close it','Publish it as it is'])for(const way of ['the retry timer','a start','an operator\'s draft_publish'] as const)
run(`${how}, after "No more rounds"${said?` and "${said}"`:', still undecided'}, recovered by ${way}: the draft closes with it, the question is over, and nothing is written`,async w=>{
 const q=await refuse(w,said),n=w.log.length;
 expect(await needs(w)).toEqual(said?[]:[q]);
 w.end(how);
 if(way==='an operator\'s draft_publish')await operator(w);else await ways[way].go(w);
 expect(w.writes(n)).toEqual([]);
 await recorded(w,how);
 await over(w,q,said?1:0);
 expect(w.writes(n)).toEqual([]);
},{delays:way==='the retry timer'?[700]:[60_000]});

for(const how of ['merged','closed'] as const)run(`${how}, after a person's "Close it": the lead's draft_publish is refused for that, and a start still records it`,async w=>{
 const q=await refuse(w,'Close it'),n=w.log.length;
 w.end(how);
 expect((await w.publish()).e).toContain('boss decided to close it');
 expect(w.state()).toEqual({pull_url:null,outcome:null});
 await w.restart();
 await recorded(w,how);
 await over(w,q,1);
 expect(w.writes(n)).toEqual([]);
});

for(const how of ['merged','closed'] as const)for(const what of ['refused','decided'] as const)for(const stop of [false,true])
run(`${how}, more rounds ${what} while the list is read${stop?', and the hub stopped before it is recorded':''}: recorded once, with nothing written`,async w=>{
 const before=what==='decided'?await refuse(w):null,n=w.log.length;
 w.end(how);
 const p=w.pause(w.list),go=w.publish();
 await p.there;
 // Nothing is awaited here: the read is still on its way.
 if(before===null)reply(w,w.h.hub.drafts.ask(w.h.hub.drafts.live(repo,6)!,'It takes long.')!,'No more rounds');
 else reply(w,before,'Close it');
 const q=questions(w).at(-1)!;
 if(stop){const s=w.h.stop();p.go();await s;await go;await w.begin()}
 else{p.go();await go}
 await settle(w.h);
 expect(w.writes(n)).toEqual([]);
 await recorded(w,how);
 await over(w,q,what==='decided'?1:0);
 expect(w.writes(n)).toEqual([]);
});

// A person opens a round over their own stop: its revision is the draft's, and what the first had sent is still looked for.
for(const how of ['merged','closed'] as const)for(const again of [false,true])
run(`${how}, a newer revision written since "No more rounds"${again?', itself refused another':''}: it is not published on the ended draft, nor taken for the one published`,async w=>{
 const first=await refuse(w,'Close it');
 w.t2=await w.write();
 expect(w.h.hub.drafts.live(repo,6)).toMatchObject({id:w.draft1,state:'open'});
 let q=first;
 if(again){w.h.hub.drafts.ask(w.h.hub.drafts.live(repo,6)!,'And again.');q=questions(w).at(-1)!;expect(q).not.toBe(first);expect(await needs(w)).toEqual([q])}
 const n=w.log.length;
 w.end(how);
 if(again)await w.restart();else await w.publish();
 await recorded(w,how);
 expect(w.state(w.t2)).toEqual({pull_url:null,outcome:null});
 expect(w.h.db.find('draft_revision',{draft:w.draft1})).toHaveLength(2);
 await over(w,q,1);
 expect((await w.publish()).a).toBeNull();
 expect(w.writes(n)).toEqual([]);
});

run('merged as part of the issue, after "Close it": the next writer\'s new draft is not stopped by what was said of the ended one',async w=>{
 const q=await refuse(w,'Close it');
 w.end('merged');
 await w.restart();
 await recorded(w,'merged');
 await over(w,q,1);
 const t=await w.write(rev2,'The rest.\nSCOPE: partial'),d=w.drafts()[1]!;
 expect(d).toMatchObject({state:'open'});
 expect((await w.h.tool(w.lead,'draft_status',{repo,number:6})).disposition).toBeUndefined();
 expect(w.h.hub.drafts.stopped(w.h.hub.drafts.live(repo,6)!)).toBeNull();
 expect((await w.publish()).a).toMatchObject({published:true,task:String(t),pull_url:url(1001)});
},{output:'Half of it.\nSCOPE: partial'});

// A consolidation found under a stop, its own revision's or one a base round overtook: that keeps what was said of the draft.
for(const said of [undefined,'Close it'])for(const as of ['open','merged','closed'] as const)for(const base of [false,true])for(const way of ['the retry timer','a start','the lead\'s draft_publish'] as const)
run(`a consolidation's ${as}, found by ${way} after ${said?`a person's "${said}"`:'"No more rounds"'}${base?', beside a revision that only brought the draft up to its base':''}: what it was to replace is not closed`,async w=>{
 const lead=way==='the lead\'s draft_publish',d=w.h.hub.drafts.live(repo,6)!,q=await refuse(w,said);
 if(base){
  // A base round already at work when more rounds were refused.
  w.t2=w.h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Bring it up'}).id;
  w.h.db.update('draft',{id:d.id},{refresh_task:w.t2});
  await w.finish('Merged the base.',rev2);
  await w.finish(approve);
  expect((await w.h.tool(w.lead,'draft_status',{repo,number:6})).disposition).toMatchObject({...said?{choice:'close'}:{state:'open'},question:q});
 }
 const n=w.log.length;
 if(as!=='open')w.end(as);
 // While what becomes of it is open the lead's own draft_publish is its decision, and closes them as ever.
 if(lead&&!said){
  await w.publish([900]);
  expect(w.pull(900).state??'open').toBe(as==='closed'?'open':'closed');
  return;
 }
 if(lead){
  const {e}=await w.publish([900]);
  expect(e).toContain(base&&as!=='open'?`is closed (${as==='merged'?'merged':'pull request closed'})`:'boss decided to close it');
 }else if(way==='a start')await w.restart();
 else await w.retry();
 await settle(w.h);
 expect(w.writes(n)).toEqual([]);
 expect(w.pull(900).state??'open').toBe('open');
 if(as==='open'){
  // Not taken for the draft's while the stop stands; to be published, it is, and what it replaces closes.
  expect(w.draft()).toMatchObject({state:'open',pull_url:null});
  reply(w,q,'Publish it as it is');
  await settle(w.h);
  await w.publish([900]);
  expect(w.state().pull_url).toBe(url(1000));
  expect(w.closed()).toEqual([900]);
  return;
 }
 if(lead&&!base)await w.restart();
 expect(w.state()).toEqual({pull_url:url(1000),outcome:as});
 expect(w.draft()).toMatchObject({state:'closed',pull_url:url(1000)});
 left(w,as==='closed'?'it replaces nothing':said?'boss decided to close it':'it was refused more rounds');
 await w.restart();
 expect(w.writes(n)).toEqual([]);
},{sources:[900],controlledRetry:way==='the retry timer'});
};
