import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {onTarget} from './ancestry';
import {failureIn} from './drafts';
import {gt} from './rdb';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// The hub's own publication of a draft across restarts (#198, HUB.md, Publication refused by GitHub): what GitHub
// refused for good (the App's permission denied, someone's commit on the pull request's branch) is not tried again by
// the timer, a release or a start, and the lead is told once; what GitHub could not do then (rate limits, 5xx, no
// answer) is tried again at most once per start until it is done; what reached GitHub with its answer lost is recorded
// without another write. All on the fake GitHub, its answers changed by the test (no live GitHub).

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(5)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
const denial={message:'Resource not accessible by integration',documentation_url:'https://docs.github.com/rest'};
type Answer={status:number,body?:unknown,headers?:Record<string,string>}|'lost'|'none';
// An answer of GitHub's for a call: a status (and its body and headers) instead of the fake's own, 'lost' (done on
// the fake, its answer never arrives) or 'none' (no answer, nothing done).
const reply=(a:Exclude<Answer,'lost'|'none'>)=>new Response(JSON.stringify(a.body??{message:'Forbidden'}),{status:a.status,headers:{'content-type':'application/json',...a.headers}});

// Issue #6's draft, revision 1 approved and held (the hub publishes by itself once it is released).
async function world(o:{delays?:number[],grants?:Record<string,string>}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main',files:{'src/a.ts':'export const a=0;\n','README.md':'# Project\n'}});
 gh.push(repo,'main',{'src/a.ts':'export const a=1;\n'});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 // answers: by "METHOD /path" prefix, what GitHub says instead, while there are any; grants: what an installation
 // token is said to be granted (none: not said, as the fake does).
 // seen: told of each call before it is answered (a test's look at the hub's state at that moment).
 const net={answers:new Map<string,Answer[]>(),grants:(o.grants??null) as Record<string,string>|null,seen:null as ((call:string)=>void)|null};
 const fetch=(async(input:string,init:RequestInit={})=>{
  const call=`${init.method??'GET'} ${new URL(input).pathname}`;
  net.seen?.(call);
  const k=[...net.answers.keys()].find(p=>call.startsWith(p)),a=k?net.answers.get(k)!.shift():undefined;
  if(k&&!net.answers.get(k)!.length)net.answers.delete(k);
  if(a==='none'){gh.calls.push(call);throw Error('connection reset')}
  if(a==='lost'){await gh.fetch(input,init);throw Error('connection reset')}
  if(a){gh.calls.push(call);return reply(a)}
  const r=await gh.fetch(input,init);
  if(/\/access_tokens$/.test(call)&&net.grants)return Response.json({...await r.json() as object,permissions:net.grants},{status:201});
  return r;
 }) as typeof globalThis.fetch;
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:true,prStatus:{delayMs:0},publish:{delays:o.delays??[]},...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 const task=Number((await finish(h,c,'Fixed.',rev1)).task);
 await h.tool(lead,'draft_hold',{repo,number:6,why:'Not yet.'});
 await finish(h,c,approve);
 const branch=`kinetic/task-${task}`,key=`${repo} ${branch}`;
 const w={gh,net,task,branch,key,lead,op,c,
  get h(){return h},
  draft:()=>h.db.get<{id:number,state:string,pushed_sha:string|null,pending_sha:string|null,pending_rev:number|null,published_rev:number|null,pull_task:number|null}>('draft',{})!,
  answer(call:string,...a:Answer[]){net.answers.set(call,[...net.answers.get(call)??[],...a])},
  async restart(){await h.stop();h=await start(h.db);await h.hub.start();await settle(h)},
  writes:(n=0)=>gh.calls.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  trees:(n=0)=>gh.calls.slice(n).filter(x=>x.startsWith(`POST /repos/${repo}/git/trees`)).length,
  branchReads:(n=0)=>gh.calls.slice(n).filter(x=>x.startsWith(`GET /repos/${repo}/git/ref/heads/`)).length,
  release:async()=>{await h.tool(lead,'draft_release',{repo,number:6});await settle(h)},
  hold:()=>h.tool(lead,'draft_hold',{repo,number:6,why:'Wait.'}),
  publish:()=>h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'}),
  status:()=>h.tool(lead,'draft_status',{repo,number:6}),
  // The hub's own tries that did not publish.
  tries:()=>events(h,'action.autopublish').filter(e=>!e.published),
  // The hub's notes in the issue's room, and those that address the lead.
  notes:()=>events(h,'room.message').filter(m=>m.subject===`#${repo}/6`&&m.from?.name==='hub'),
  leadNotes:()=>events(h,'room.message').filter(m=>m.subject===`#${repo}/6`&&m.from?.name==='hub'&&String(m.text).includes('@lead')),
  // The published pull request as GitHub has it from now on.
  opened(){
   const p=gh.pulls[0]!;
   if(!gh.items.get(repo)!.some(i=>i.number===p.number))
    gh.items.get(repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(key)!,headRef:branch,base:'main',mergeableState:'clean'}});
   return p.number;
  },
  // Revision 1 published by the hub, then revision 2 written, approved and held.
  async published(){
   await w.release();
   expect(w.draft()).toMatchObject({state:'published',published_rev:1});
   w.opened();
   await w.hold();
   await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Docs too.'});
   await finish(h,c,'Docs too.',rev2);
   await finish(h,c,approve);
  },
  // The writer of the current revision finished hours ago.
  aged(hours=48){
   const t=h.db.get<{task:number}>('draft_revision',{draft:w.draft().id},{order:[['n','desc']],cols:['task']})!.task;
   h.db.update('task',{id:t},{ended_at:Date.now()-hours*3600_000});
  },
 };
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Parameters<typeof world>[0]={})=>test(`publication refused (#198): ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
});

// ---- Someone's commit on the pull request's branch ----

run('an unchanged displaced head is read once per start, with nothing written or said again; a changed one is tried once',async w=>{
 await w.published();
 w.gh.push(repo,w.branch,{'NOTES.md':'mine\n'});
 await w.release();
 expect(w.tries()).toEqual([expect.objectContaining({published:false,revision:2,error:expect.stringContaining('someone pushed meanwhile')})]);
 const notes=w.notes().length,tries=w.tries().length;
 for(let i=0;i<3;i++){
  const n=w.gh.calls.length;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
  expect(w.branchReads(n)).toBeLessThanOrEqual(1);
  expect(w.tries()).toHaveLength(tries);
  expect(w.notes()).toHaveLength(notes);
 }
 // Someone pushed again: one full try at the next start, refused again, then quiet again.
 w.gh.push(repo,w.branch,{'NOTES.md':'mine, again\n'});
 let n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.tries()).toHaveLength(tries+1);
 expect(w.tries().at(-1)).toMatchObject({published:false,revision:2,error:expect.stringContaining('someone pushed meanwhile')});
 n=w.gh.calls.length;
 await w.restart();
 expect(w.tries()).toHaveLength(tries+1);
 expect(w.writes(n)).toEqual([]);
});

// ---- The App's permission denied ----

for(const later of [false,true])run(`a denied tree write is sent once across the timer, a release and three starts (${later?'a later revision':'first publication'}); draft_publish tries again`,async w=>{
 if(later)await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 expect(w.trees()).toBe(later?2:1);
 const sent=w.trees();
 // The timer had its chance (delays of a few ms); then a hold and a release, and three starts.
 await Bun.sleep(60);await settle(w.h);
 await w.hold();await w.release();
 for(let i=0;i<3;i++)await w.restart();
 expect(w.trees()).toBe(sent);
 expect(w.leadNotes()).toEqual([expect.objectContaining({kind:'note',text:expect.stringContaining('draft_publish')})]);
 expect(w.leadNotes()[0].text).toContain('not accessible');
 const st=await w.status();
 expect(st).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'publish-refused'})]});
 // Nothing of GitHub's answer is kept but its status and its known message.
 for(const e of [...events(w.h,'draft.publish_denied'),...events(w.h,'task.publish_failed'),...w.tries()])expect(JSON.stringify(e)).not.toContain('docs.github.com');
 // The lead's draft_publish tries again, with every check; GitHub now takes it.
 expect(await w.publish()).toMatchObject({published:true,revision:later?2:1});
 expect(w.trees()).toBe(sent+1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:later?2:1});
 expect(w.leadNotes()).toHaveLength(1);
},{delays:[10,10,10,10]});

run('a denial is said once, also when the lead\'s own retry is denied again',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial},{status:403,body:denial});
 await w.release();
 expect(await w.publish()).toMatchObject({published:false,error:expect.stringContaining('not accessible')});
 expect(w.trees()).toBe(2);
 await w.restart();
 expect(w.trees()).toBe(2);
 expect(w.leadNotes()).toHaveLength(1);
});

for(const later of [false,true])run(`after a denial a start tries once only when known grants changed (${later?'a later revision':'first publication'})`,async w=>{
 if(later)await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 const sent=w.trees();
 // The same grants, then grants not said: no try.
 await w.restart();
 expect(w.trees()).toBe(sent);
 w.net.grants=null;
 await w.restart();
 expect(w.trees()).toBe(sent);
 // Grants changed: one try at this start; denied again, nothing more at the next.
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.restart();
 expect(w.trees()).toBe(sent+1);
 await w.restart();
 expect(w.trees()).toBe(sent+1);
 expect(w.leadNotes()).toHaveLength(1);
 // Changed again, and GitHub takes it now.
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write',actions:'read'};
 await w.restart();
 expect(w.trees()).toBe(sent+2);
 expect(w.draft()).toMatchObject({state:'published',published_rev:later?2:1});
},{grants:{contents:'write',pull_requests:'write'}});

run('after a denial a new revision is tried normally',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 expect(w.trees()).toBe(1);
 await w.hold();
 await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Without the workflow.'});
 await finish(w.h,w.c,'Without the workflow.',rev2);
 await finish(w.h,w.c,approve);
 await w.release();
 expect(w.trees()).toBe(2);
 expect(w.draft()).toMatchObject({state:'published',published_rev:2});
});

// ---- What GitHub could not do then ----

const transient:[string,Answer][]=[
 ['a rate-limited 403',{status:403,body:{message:'API rate limit exceeded for installation ID 9.'},headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':'1'}}],
 ['a secondary rate limit',{status:403,body:{message:'You have exceeded a secondary rate limit.'},headers:{'retry-after':'60'}}],
 ['a 429',{status:429,body:{message:'Too many requests'}}],
 ['a 502',{status:502,body:{message:'Server Error'}}],
 ['no answer','none'],
];
for(const later of [false,true])for(const [what,answer] of transient)run(`${what} stays eligible: one tree write per start, published at the first start after GitHub recovers, its writer 48 h old (${later?'a later revision':'first publication'})`,async w=>{
 if(later)await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,...Array(30).fill(answer));
 await w.release();
 w.aged();
 for(let i=0;i<6;i++){
  const n=w.trees();
  await w.restart();
  expect(w.trees()-n).toBe(1);
 }
 expect(w.draft()).toMatchObject({published_rev:later?1:null});
 // GitHub recovers.
 w.net.answers.clear();
 await w.restart();
 expect(w.draft()).toMatchObject({state:'published',published_rev:later?2:1});
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
});

for(const later of [false,true])run(`a 403 neither rate-limited nor denied gets at most 5 automatic tries, then the lead is told once (${later?'a later revision':'first publication'})`,async w=>{
 if(later)await w.published();
 const forbidden={status:403,body:{message:'Forbidden'}};
 w.answer(`POST /repos/${repo}/git/trees`,...Array(20).fill(forbidden));
 const before=w.trees();
 await w.release();
 for(let i=0;i<7;i++)await w.restart();
 expect(w.trees()-before).toBe(5);
 expect(w.leadNotes()).toEqual([expect.objectContaining({text:expect.stringContaining('draft_publish')})]);
 // The lead's draft_publish still tries.
 w.net.answers.clear();
 expect(await w.publish()).toMatchObject({published:true});
});

// ---- An answer lost ----

run('a pull request that reached GitHub with its answer lost is recorded at the next start, with no write, its writer 48 h old',async w=>{
 w.answer(`POST /repos/${repo}/pulls`,'lost');
 await w.release();
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'open'});
 w.aged();
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

run('a pull request the lead\'s retry after a denial opened, its answer lost, is recorded at the next start with no write',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 w.answer(`POST /repos/${repo}/pulls`,'lost');
 expect(await w.publish()).toMatchObject({published:false});
 expect(w.gh.pulls).toHaveLength(1);
 w.aged();
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

for(const denied of [false,true])run(`a revision that reached its branch with its answer lost is recorded at the next start with no write${denied?', after a denial and the lead\'s retry':''}`,async w=>{
 await w.published();
 if(denied){
  w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
  await w.release();
  w.answer(`PATCH /repos/${repo}/git/refs/heads/`,'lost');
  await expect(w.publish()).rejects.toThrow();
 }
 else{
  // The lead's one try, released while the hub does not publish by itself (a release may try twice, the second recording
  // what the first left).
  await w.h.tool(w.op,'project_set',{repo,autopublish:'off'});
  await w.release();
  w.answer(`PATCH /repos/${repo}/git/refs/heads/`,'lost');
  await expect(w.publish()).rejects.toThrow();
  await w.h.tool(w.op,'project_set',{repo,autopublish:'on'});
 }
 const d=w.draft();
 expect(d).toMatchObject({published_rev:1,pending_rev:2});
 expect(w.gh.refs.get(w.key)).toBe(d.pending_sha!);
 w.aged();
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({published_rev:2,pushed_sha:d.pending_sha,pending_sha:null});
});

// ---- Never tried ----

run('a ready draft never tried before is published at start',async w=>{
 // Released while the hub does not publish by itself (project autopublish off), then on again before a start.
 await w.h.tool(w.op,'project_set',{repo,autopublish:'off'});
 await w.release();
 expect(w.draft()).toMatchObject({state:'open'});
 await w.h.tool(w.op,'project_set',{repo,autopublish:'on'});
 await w.restart();
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

run('a held draft\'s first publication that GitHub did not take keeps the limits it had: no try past them at start',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:502,body:{message:'Server Error'}});
 await w.release();
 expect(w.trees()).toBe(1);
 await w.hold();
 w.aged();
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open'});
});

// ---- What review of revision 1 found (#198): nothing is dropped silently, nothing tried past its budget ----

// The record an older hub, or a hub stopped mid-try, left of the first publication's failure.
const forget=(w:World,o:{failure?:boolean,error?:boolean}={})=>{
 for(const e of events(w.h,'task.publish_failed').filter(e=>e.subject===String(w.task))){
  if(o.failure===false){const {seq:_s,subject:_t,failure:_f,...data}=e;w.h.db.update('event',{seq:e.seq},{data:JSON.stringify(data)})}
  else w.h.db.delete('event',{seq:e.seq});
 }
 if(o.error===false)w.h.db.update('task',{id:w.task},{publish_error:null,publish_tries:0});
};
const task=(w:World)=>w.h.db.get<{publish_tries:number,publish_error:string|null,pull_url:string|null}>('task',{id:w.task},{cols:['publish_tries','publish_error','pull_url']})!;

for(const how of ['its failure records gone','nothing recorded'] as const)run(`a first publication whose hub stopped mid-try (${how}), its writer 48 h old, records the pull request GitHub opened with no write`,async w=>{
 w.answer(`POST /repos/${repo}/pulls`,'lost');
 await w.release();
 expect(w.gh.pulls).toHaveLength(1);
 forget(w,how==='nothing recorded'?{error:false}:{});
 w.aged();
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

run('a 502, the draft held over a start with its writer 48 h old, then released: published on the release',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:502,body:{message:'Server Error'}});
 await w.release();
 await w.hold();
 w.aged();
 await w.restart();
 expect(w.draft()).toMatchObject({state:'open'});
 const n=w.trees();
 await w.release();
 expect(w.trees()-n).toBe(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

for(const spent of [false,true])run(`a 502 an older hub recorded (no failure kind${spent?', its tries spent':''}), its writer 48 h old, is published at the next start`,async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:502,body:{message:'Server Error'}});
 await w.release();
 forget(w,{failure:false});
 if(spent)w.h.db.update('task',{id:w.task},{publish_tries:5});
 w.aged();
 await w.restart();
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

run('a first publication an older hub skipped as too old is published at the next start',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:502,body:{message:'Server Error'}});
 await w.release();
 w.h.db.update('task',{id:w.task},{publish_tries:5,publish_error:'Skipped (too-old): Finished 48 h ago; publish it with task_republish'});
 w.aged();
 const n=w.trees();
 await w.restart();
 expect(w.trees()-n).toBe(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

run('another 403, then its writer 48 h old: 5 automatic tries in all, then the lead is told once',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,...Array(20).fill({status:403,body:{message:'Forbidden'}}));
 await w.release();
 w.aged();
 for(let i=0;i<7;i++)await w.restart();
 expect(w.trees()).toBe(5);
 expect(w.leadNotes()).toEqual([expect.objectContaining({text:expect.stringContaining('draft_publish')})]);
 expect(await w.status()).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'publish-refused'})]});
});

for(const later of [false,true])run(`an error of no known kind (422) gets 5 automatic tries, then a blocker and one lead note; draft_publish publishes it (${later?'a later revision':'first publication'})`,async w=>{
 if(later)await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,...Array(20).fill({status:422,body:{message:'Unprocessable'}}));
 const before=w.trees();
 await w.release();
 for(let i=0;i<7;i++)await w.restart();
 expect(w.trees()-before).toBe(5);
 const told=w.leadNotes().filter(m=>m.about);
 expect(told).toEqual([expect.objectContaining({text:expect.stringContaining('draft_publish')})]);
 expect(await w.status()).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'publish-refused'})]});
 // GitHub would take it now: still nothing by itself, the lead's draft_publish does it.
 w.net.answers.clear();
 const n=w.trees();
 await w.restart();
 expect(w.trees()).toBe(n);
 expect(await w.publish()).toMatchObject({published:true});
 expect(w.draft()).toMatchObject({state:'published',published_rev:later?2:1});
 expect(w.leadNotes().filter(m=>m.about)).toHaveLength(1);
});

run('a denied first publication, its writer 48 h old, gets its one try at a start that sees other grants',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 w.aged();
 await w.restart();
 expect(w.trees()).toBe(1);
 expect(await w.status()).toMatchObject({ready:false});
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
 await w.restart();
 expect(w.trees()).toBe(2);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
},{grants:{contents:'write',pull_requests:'write'}});

run('a first publication denied on its 5th try gets its one try at a start that sees other grants',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,...Array(4).fill({status:502,body:{message:'Server Error'}}),{status:403,body:denial});
 await w.release();
 for(let i=0;i<4;i++)await w.restart();
 expect(w.trees()).toBe(5);
 expect(task(w).publish_error).toStartWith('Denied by GitHub: ');
 await w.restart();
 expect(w.trees()).toBe(5);
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
 await w.restart();
 expect(w.trees()).toBe(6);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
},{grants:{contents:'write',pull_requests:'write'}});

for(const later of [false,true])run(`a denied draft held is not tried at a start that sees other grants (${later?'a later revision':'first publication'})`,async w=>{
 if(later)await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 await w.hold();
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
},{grants:{contents:'write',pull_requests:'write'}});

run('a later revision denied, then the lead\'s retry answered 502: published at the first start after GitHub recovers',async w=>{
 await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 expect(await w.status()).toMatchObject({ready:false});
 w.answer(`POST /repos/${repo}/git/trees`,{status:502,body:{message:'Server Error'}});
 await expect(w.publish()).rejects.toThrow();
 expect(await w.status()).toMatchObject({ready:true});
 await w.restart();
 expect(w.draft()).toMatchObject({published_rev:2});
 expect(w.leadNotes()).toHaveLength(1);
});

run('an unchanged displaced head is said once, also with a failed read of the branch between two starts',async w=>{
 await w.published();
 w.gh.push(repo,w.branch,{'NOTES.md':'mine\n'});
 await w.release();
 await w.restart();
 w.answer(`GET /repos/${repo}/git/ref/heads/`,{status:502,body:{message:'Server Error'}});
 await w.restart();
 const tries=w.tries().length,notes=w.notes().length;
 for(let i=0;i<2;i++){
  const n=w.gh.calls.length;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
  expect(w.tries()).toHaveLength(tries);
  expect(w.notes()).toHaveLength(notes);
 }
 expect(w.tries().filter(e=>String(e.error).includes('someone pushed meanwhile'))).toHaveLength(1);
});

run('a push GitHub refused, then someone\'s commit on the branch: one branch read per start',async w=>{
 await w.published();
 w.answer(`PATCH /repos/${repo}/git/refs/heads/`,...Array(5).fill({status:422,body:{message:'Update is not a fast forward'}}));
 await w.release();
 expect(w.draft()).toMatchObject({published_rev:1});
 w.gh.push(repo,w.branch,{'NOTES.md':'mine\n'});
 await w.restart();
 for(let i=0;i<2;i++){
  const n=w.gh.calls.length;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
  expect(w.branchReads(n)).toBeLessThanOrEqual(1);
 }
});

// ---- What review of revision 2 found (#198): a failure for a while anywhere is tried again, old records and a killed retry ----

// The base check (the target branch read) and the token request failing for a while: tried at each start, never spent.
const limited403={status:403,body:{message:'API rate limit exceeded for installation ID 9.'},headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':'1'}};
const failing:[string,string,Answer][]=[
 ['the base check answered 502',`GET /repos/${repo}/git/ref/heads/main`,{status:502,body:{message:'Server Error'}}],
 ['the base check not answered',`GET /repos/${repo}/git/ref/heads/main`,'none'],
 ['the base check rate limited',`GET /repos/${repo}/git/ref/heads/main`,limited403],
 ['the token request rate limited','POST /app/installations/9/access_tokens',limited403],
];
for(const later of [false,true])for(const [what,call,answer] of failing)run(`${what} over six starts stays eligible, and is published once GitHub recovers (${later?'a later revision':'first publication'})`,async w=>{
 if(later)await w.published();
 w.answer(call,...Array(5000).fill(answer));
 // A start of the held draft first: the hub's token is asked for anew (the running one has it).
 await w.restart();
 const calls=w.gh.calls.length;
 await w.release();
 w.aged();
 for(let i=0;i<6;i++)await w.restart();
 expect(w.writes(calls)).toEqual([]);
 expect(w.gh.calls.slice(calls).filter(x=>x.startsWith(call)).length).toBeGreaterThanOrEqual(7);
 expect(w.draft()).toMatchObject({published_rev:later?1:null});
 expect((await w.status()).blockers).not.toContainEqual(expect.objectContaining({kind:'publish-refused'}));
 expect(w.leadNotes().filter(m=>m.about)).toEqual([]);
 w.net.answers.clear();
 await w.restart();
 expect(w.draft()).toMatchObject({state:'published',published_rev:later?2:1});
});

run('a later revision denied, then the lead\'s retry failing on the base check: published at the first start after GitHub recovers',async w=>{
 await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 w.answer(`GET /repos/${repo}/git/ref/heads/main`,{status:502,body:{message:'Server Error'}});
 await expect(w.publish()).rejects.toThrow();
 expect(await w.status()).toMatchObject({ready:true});
 await w.restart();
 expect(w.draft()).toMatchObject({published_rev:2});
 expect(w.leadNotes()).toHaveLength(1);
});

// Five refusals over someone's commit as 1.11.23 recorded them, one per start (no head, no failure kind).
async function legacyHeads(w:World){
 await w.published();
 w.gh.push(repo,w.branch,{'NOTES.md':'mine\n'});
 await w.release();
 const e=w.tries().at(-1)!;
 const {seq:_s,subject,head:_h,failure:_f,...data}=e;
 w.h.db.update('event',{seq:e.seq},{data:JSON.stringify(data)});
 for(let i=0;i<4;i++)w.h.db.insert('event',{ts:Date.now(),type:'action.autopublish',subject,data:JSON.stringify(data),public:0});
 expect(w.tries()).toHaveLength(5);
}
run('five displaced-head refusals an older hub recorded do not spend the tries: the branch restored, the revision is published',async w=>{
 await legacyHeads(w);
 w.gh.refs.set(w.key,w.draft().pushed_sha!);
 await w.restart();
 expect(w.draft()).toMatchObject({published_rev:2});
});
run('five displaced-head refusals an older hub recorded do not spend the tries: the head is said once, then nothing more',async w=>{
 await legacyHeads(w);
 const notes=w.notes().length;
 let n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.tries()).toHaveLength(6);
 expect(w.tries().at(-1)).toMatchObject({head:expect.any(String),error:expect.stringContaining('someone pushed meanwhile')});
 expect(w.notes()).toHaveLength(notes+1);
 for(let i=0;i<2;i++){
  n=w.gh.calls.length;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
  expect(w.branchReads(n)).toBeLessThanOrEqual(1);
  expect(w.tries()).toHaveLength(6);
  expect(w.notes()).toHaveLength(notes+1);
 }
 expect((await w.status()).blockers).not.toContainEqual(expect.objectContaining({kind:'publish-refused'}));
 // Someone pushed again: one full try.
 w.gh.push(repo,w.branch,{'NOTES.md':'mine, again\n'});
 await w.restart();
 expect(w.tries()).toHaveLength(7);
 // Then the branch is put back where Kinetic left it: published.
 w.gh.refs.set(w.key,w.draft().pushed_sha!);
 await w.restart();
 expect(w.draft()).toMatchObject({published_rev:2});
});

// The lead's retry with the hub stopped as it sends call (answered so): what the hub had written by then, nothing after it.
async function killed(w:World,call:string,answer:Answer){
 let kept:{seq:number,task:{publish_tries:number,publish_error:string|null}}|null=null;
 w.net.seen=x=>{
  if(!kept&&x.startsWith(call))kept={seq:w.h.db.get<{seq:number}>('event',{},{order:[['seq','desc']],cols:['seq']})!.seq,task:{...task(w)}};
 };
 w.answer(call,answer);
 await w.publish().catch(()=>{});
 w.net.seen=null;
 const {seq,task:row}=kept!;
 w.h.db.update('task',{id:w.task},{publish_tries:row.publish_tries,publish_error:row.publish_error});
 for(const e of w.h.db.find<{seq:number}>('event',{seq:gt(seq)},{cols:['seq']}))w.h.db.delete('event',{seq:e.seq});
}
run('the lead\'s retry after a denial, the hub stopped once GitHub opened the pull request: recorded at the next start with no write',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 await killed(w,`POST /repos/${repo}/pulls`,'lost');
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'open'});
 w.aged();
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
 // The denial stays in the history.
 expect(events(w.h,'draft.publish_denied')).toHaveLength(1);
});

run('four plain 403s, then held over a start with its writer 48 h old and released: 5 automatic tries in all',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,...Array(20).fill({status:403,body:{message:'Forbidden'}}));
 await w.release();
 for(let i=0;i<3;i++)await w.restart();
 expect(w.trees()).toBe(4);
 await w.hold();
 w.aged();
 await w.restart();
 expect(w.trees()).toBe(4);
 await w.release();
 for(let i=0;i<3;i++)await w.restart();
 expect(w.trees()).toBe(5);
 expect(w.leadNotes().filter(m=>m.about)).toHaveLength(1);
 expect(await w.status()).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'publish-refused'})]});
});

run('a later revision denied, other grants seen, then its branch gone: one try, no try nor note at later starts',async w=>{
 await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 w.gh.refs.delete(w.key);
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
 await w.restart();
 const tries=w.tries().length,notes=w.notes().length;
 for(let i=0;i<3;i++){
  const n=w.gh.calls.length;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
  expect(w.tries()).toHaveLength(tries);
  expect(w.notes()).toHaveLength(notes);
 }
},{grants:{contents:'write',pull_requests:'write'}});

for(const later of [false,true])run(`the lead's retry after a denial, the hub stopped before GitHub took a write: tried at the next start (${later?'a later revision':'first publication'})`,async w=>{
 if(later)await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 await killed(w,`POST /repos/${repo}/git/trees`,'none');
 const n=w.trees();
 await w.restart();
 expect(w.trees()-n).toBe(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:later?2:1});
 expect(events(w.h,'draft.publish_denied')).toHaveLength(1);
 expect(events(w.h,'draft.publish_retry')).toHaveLength(1);
});

for(const opened of [false,true])run(`the lead's retry after a denial, the hub stopped in it and the draft then held: no write while held${opened?', the pull request it opened recorded':', published at the first start after the release'}`,async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 if(opened)await killed(w,`POST /repos/${repo}/pulls`,'lost');
 else await killed(w,`POST /repos/${repo}/git/trees`,'none');
 await w.hold();
 w.aged();
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:opened?'published':'open'});
 if(opened)return;
 await w.release();
 await w.restart();
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

run('a later revision denied, then the lead\'s retry over a branch that is gone: still waits for draft_publish, which publishes it once the branch is back',async w=>{
 await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 const head=w.gh.refs.get(w.key)!;
 w.gh.refs.delete(w.key);
 await expect(w.publish()).rejects.toThrow('is gone');
 w.gh.refs.set(w.key,head);
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(await w.status()).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'publish-refused'})]});
 expect(await w.publish()).toMatchObject({published:true,revision:2});
},{grants:{contents:'write',pull_requests:'write'}});

run('a later revision denied, other grants seen while someone\'s commit is on the branch: said once, published once the branch is put back',async w=>{
 await w.published();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 w.gh.push(repo,w.branch,{'NOTES.md':'mine\n'});
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
 await w.restart();
 const tries=w.tries().length,notes=w.notes().length;
 for(let i=0;i<3;i++){
  const n=w.gh.calls.length;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
  expect(w.branchReads(n)).toBeLessThanOrEqual(1);
  expect(w.tries()).toHaveLength(tries);
  expect(w.notes()).toHaveLength(notes);
 }
 w.gh.refs.set(w.key,w.draft().pushed_sha!);
 await w.restart();
 expect(w.draft()).toMatchObject({published_rev:2});
},{grants:{contents:'write',pull_requests:'write'}});

run('a first publication denied, other grants seen, but a pull request it replaces was closed: one try, no note at later starts',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 w.h.db.insert('task',{repo,kind:'issue',number:7,ref:'a'.repeat(40),role:'fix',title:'x',state:'done',created_at:1,pull_url:`https://github.com/${repo}/pull/50`,closed_at:1});
 const p=w.h.db.find<{seq:number,data:string}>('event',{type:'draft.publishing'},{cols:['seq','data']}).at(-1)!;
 w.h.db.update('event',{seq:p.seq},{data:JSON.stringify({...JSON.parse(p.data),supersedes:[50]})});
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
 await w.restart();
 expect(w.tries().map(e=>e.error)).toEqual([expect.stringContaining('not accessible'),'#50 is already closed']);
 const notes=w.notes().length;
 for(let i=0;i<3;i++){
  const n=w.gh.calls.length;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
  expect(w.tries()).toHaveLength(2);
  expect(w.notes()).toHaveLength(notes);
 }
},{grants:{contents:'write',pull_requests:'write'}});

run('displaced-head refusals of an older hub leave the failures that count as they are: 5 of them still end the tries',async w=>{
 await legacyHeads(w);
 w.gh.refs.set(w.key,w.draft().pushed_sha!);
 w.answer(`POST /repos/${repo}/git/trees`,...Array(20).fill({status:403,body:{message:'Forbidden'}}));
 const n=w.trees();
 for(let i=0;i<8;i++)await w.restart();
 expect(w.trees()-n).toBe(5);
 expect(w.leadNotes().filter(m=>m.about)).toHaveLength(1);
});

run('four plain 403s, the lead\'s own draft_publish skipped, then the hub\'s: the lead\'s started the 5 tries over',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,...Array(20).fill({status:403,body:{message:'Forbidden'}}));
 await w.release();
 for(let i=0;i<3;i++)await w.restart();
 expect(w.trees()).toBe(4);
 await w.publish();
 expect(w.trees()).toBe(5);
 expect(task(w).publish_tries).toBe(1);
 await w.hold();
 w.aged();
 await w.restart();
 expect(task(w).publish_error).toStartWith('Skipped (too-old)');
 await w.release();
 for(let i=0;i<6;i++)await w.restart();
 expect(w.trees()).toBe(9);
});

for(const older of [false,true])run(`four plain 403s and a denial, then other grants: one try more, a plain 403, and no other${older?' (an older hub skipped it as too old after four)':''}`,async w=>{
 const plain={status:403,body:{message:'Forbidden'}};
 w.answer(`POST /repos/${repo}/git/trees`,...Array(4).fill(plain),...older?[]:[{status:403,body:denial}],...Array(20).fill(plain));
 await w.release();
 for(let i=0;i<(older?3:4);i++)await w.restart();
 const n=w.trees();
 expect(n).toBe(older?4:5);
 if(older)w.h.db.update('task',{id:w.task},{publish_tries:5,publish_error:'Skipped (too-old): Finished 48 h ago; publish it with task_republish'});
 w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
 for(let i=0;i<4;i++)await w.restart();
 expect(w.trees()-n).toBe(1);
 expect(await w.status()).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'publish-refused'})]});
},{grants:{contents:'write',pull_requests:'write'}});

// ---- What review of revision 3 found (#198): tries an older hub spent are said to the lead, never silently final ----

// The five tries 1.11.23 spent on answer: it kept only the error's text (no kind, no note addressed to the lead). A denial,
// a rate limit and any other 403 left the same text.
async function legacySpent(w:World,later:boolean,answer:Answer,call=`POST /repos/${repo}/git/trees`){
 if(later)await w.published();
 w.answer(call,...Array(9).fill(answer));
 await w.release();
 w.net.answers.clear();
 if(later){
  const made=w.tries(),{seq:_s,subject,failure:_f,...data}=made[0]!;
  for(const {seq} of made)w.h.db.update('event',{seq},{data:JSON.stringify(data)});
  for(const e of events(w.h,'draft.publish_failed'))w.h.db.delete('event',{seq:e.seq});
  for(let i=made.length;i<5;i++)w.h.db.insert('event',{ts:Date.now(),type:'action.autopublish',subject,data:JSON.stringify(data),public:0});
 }
 else{
  forget(w,{failure:false});
  w.h.db.update('task',{id:w.task},{publish_tries:5});
 }
 w.aged();
}
const addressed=(w:World)=>w.leadNotes().filter(m=>m.about);
const plain403:Answer={status:403,body:{message:'Forbidden'}},unprocessable:Answer={status:422,body:{message:'Unprocessable'}};

for(const later of [false,true])for(const [what,answer] of [['a 403',plain403],['a 422',unprocessable],['no answer','none']] as [string,Answer][])run(`five tries an older hub spent on ${what}: no write, the lead told once over three starts and other grants, then draft_publish publishes it (${later?'a later revision':'first publication'})`,async w=>{
 await legacySpent(w,later,answer);
 expect(addressed(w)).toEqual([]);
 const n=w.gh.calls.length;
 for(let i=0;i<3;i++){
  // Other grants tell nothing of an error that may be no denial.
  if(i===1)w.net.grants={contents:'write',pull_requests:'write',workflows:'write'};
  await w.restart();
  expect(addressed(w)).toEqual([expect.objectContaining({kind:'note',mentions:['lead'],revision:later?2:1,text:expect.stringContaining('draft_publish')})]);
 }
 expect(w.writes(n)).toEqual([]);
 if(!later)expect(task(w).publish_tries).toBe(5);
 expect(await w.status()).toMatchObject({ready:false,blockers:[expect.objectContaining({kind:'publish-refused'})]});
 // The way on keeps its checks: not while held.
 await w.hold();
 await expect(w.publish()).rejects.toThrow('held');
 await w.release();
 expect(w.writes(n)).toEqual([]);
 expect(await w.publish()).toMatchObject({published:true,revision:later?2:1});
 await w.restart();
 expect(addressed(w)).toHaveLength(1);
},{grants:{contents:'write',pull_requests:'write'}});

for(const held of [false,true])run(`a pull request open on GitHub, its answer lost on an older hub's fifth try, is recorded at the next start with no write and no note${held?', also while held':''}`,async w=>{
 await legacySpent(w,false,'lost',`POST /repos/${repo}/pulls`);
 expect(w.gh.pulls).toHaveLength(1);
 if(held)await w.hold();
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
 expect(task(w)).toMatchObject({publish_error:null,pull_url:expect.stringContaining('/pull/')});
 expect(addressed(w)).toEqual([]);
});

run('a pull request left by an older hub\'s fifth try, its look-up failing at the first start: the lead told once, recorded at the next',async w=>{
 await legacySpent(w,false,'lost',`POST /repos/${repo}/pulls`);
 w.answer(`GET /repos/${repo}/pulls`,{status:502,body:{message:'Server Error'}});
 const n=w.gh.calls.length;
 await w.restart();
 expect(w.draft()).toMatchObject({state:'open'});
 expect(task(w)).toMatchObject({publish_tries:5,publish_error:'connection reset'});
 expect(addressed(w)).toHaveLength(1);
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
 expect(addressed(w)).toHaveLength(1);
});

run('five tries an older hub spent, the lead\'s draft_publish then denied: recorded as a denial, sent once',async w=>{
 await legacySpent(w,false,plain403);
 await w.restart();
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 const n=w.trees();
 expect(await w.publish()).toMatchObject({published:false,error:expect.stringContaining('not accessible')});
 for(let i=0;i<2;i++)await w.restart();
 expect(w.trees()-n).toBe(1);
 expect(addressed(w).map(m=>m.about)).toEqual(['publish-forbidden','publish-denied']);
});

run('the lead\'s retry after a denial stopped, the draft then held, and its look-up failing: still no write while held, by a start or the timer',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 await killed(w,`POST /repos/${repo}/git/trees`,'none');
 await w.hold();
 w.answer(`GET /repos/${repo}/pulls`,{status:502,body:{message:'Server Error'}});
 const n=w.gh.calls.length;
 for(let i=0;i<2;i++){await w.restart();await Bun.sleep(40);await settle(w.h)}
 expect(w.writes(n)).toEqual([]);
 await w.release();
 await w.restart();
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
},{delays:[10,10,10,10]});

run('a consolidation an older hub spent the tries of is left to draft_publish: a start closes nothing, and says so once',async w=>{
 await legacySpent(w,false,'lost',`POST /repos/${repo}/pulls`);
 const p=w.h.db.find<{seq:number,data:string}>('event',{type:'draft.publishing'},{cols:['seq','data']}).at(-1)!;
 w.h.db.update('event',{seq:p.seq},{data:JSON.stringify({...JSON.parse(p.data),supersedes:[50]})});
 const n=w.gh.calls.length;
 for(let i=0;i<2;i++)await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open'});
 expect(addressed(w)).toHaveLength(1);
});

run('tries this hub spent are said once: a start after them adds no other note',async w=>{
 // A base check whose token request is refused: told as of no known kind, though its text names a 403.
 w.answer('POST /app/installations/9/access_tokens',...Array(5000).fill(plain403));
 await w.restart();
 await w.release();
 for(let i=0;i<7;i++)await w.restart();
 expect(task(w).publish_tries).toBe(5);
 expect(addressed(w)).toHaveLength(1);
});

run('a paused project\'s first publication that keeps failing for a while stops at its tries, and is resumed once the project is on',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,...Array(30).fill({status:502,body:{message:'Server Error'}}));
 await w.release();
 await w.h.tool(w.op,'project_set',{repo,active:false});
 for(let i=0;i<7;i++)await w.restart();
 expect(w.trees()).toBe(5);
 w.net.answers.clear();
 await w.restart();
 expect(w.trees()).toBe(5);
 await w.h.tool(w.op,'project_set',{repo,active:true});
 await w.restart();
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
});

run('draft_publish after a denial asks GitHub for a new token: the one denied may not have what was granted since',async w=>{
 w.answer(`POST /repos/${repo}/git/trees`,{status:403,body:denial});
 await w.release();
 const minted=()=>w.gh.calls.filter(x=>x.endsWith('/access_tokens')).length,n=minted();
 expect(await w.publish()).toMatchObject({published:true});
 expect(minted()).toBe(n+1);
});

test('the kind of a failure an older hub recorded is told by its text, a base check\'s too (#198)',()=>{
 const check='Could not check that the work\'s base is still on main: ';
 for(const [text,kind] of [
  [`${check}GitHub answered 502 for the branch. Try again at the same head. Nothing more was written to GitHub`,'transient'],
  [`Revision 2 was not pushed: ${check}GitHub answered 429 for the comparison. Try again at the same head`,'transient'],
  [`${check}GitHub did not answer (connection reset). Try again at the same head`,'transient'],
  [`${check}GitHub did not answer (GitHub response 502 for /app/installations/9/access_tokens). Try again at the same head`,'transient'],
  [`${check}GitHub did not answer (GitHub response 403 for /app/installations/9/access_tokens). Try again at the same head`,'forbidden'],
  [`${check}GitHub did not answer (Oversize GitHub response). Try again at the same head`,null],
  [`${check}GitHub answered 403 for the branch. Try again at the same head`,null],
  ['GitHub response 429 for /repos/o/r/pulls','transient'],
  ['GitHub response 422 for /repos/o/r/pulls',null],
 ] as const)expect([text,failureIn(text)]).toEqual([text,kind]);
});

test('a base check says whether GitHub could not answer it for a while, for the branch and for the comparison (#198)',async()=>{
 const a='a'.repeat(40),b='b'.repeat(40),branch={status:200,body:{object:{sha:b}}};
 const kind=async(...answers:{status:number,body:unknown,limited?:boolean}[])=>{
  const e=await onTarget(async()=>answers.shift()!,repo,'main',[a]).catch(e=>e);
  return [e.kind,e.transient];
 };
 for(const first of [[],[branch]]){
  for(const bad of [{status:502,body:null},{status:429,body:{message:'Slow down'}},{status:403,body:null,limited:true},{status:403,body:{message:'API rate limit exceeded'}}])
   expect(await kind(...first,bad)).toEqual(['unavailable',true]);
  expect(await kind(...first,{status:403,body:{message:'Forbidden'}})).toEqual(['unavailable',false]);
 }
 expect(await kind(branch,{status:200,body:{status:'diverged'}})).toEqual(['displaced',false]);
});
