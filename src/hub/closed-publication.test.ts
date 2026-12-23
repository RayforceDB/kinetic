import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// The issue closed, or its draft held (draft_hold), while a revision of the draft is being published (#261), the first one or a
// later one: nothing more is written for it, the wait for the installation's token included. A write already sent keeps the answer
// it gets, what GitHub accepted with its answer lost is recorded reading only, and the draft closed stays closed. A release
// publishes what is ready, once; the issue reopened begins another draft and gets no second pull request. All on the fake GitHub.

const repo='octo/project',user={id:42,login:'maintainer'},bot={id:99,login:'kinetic[bot]',type:'Bot'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;'),rev2=rev1+diff('README.md','# Project','# Project!');
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
// What runs is waited for (idle), then a turn of the event loop: a fixed wait here, over so many worlds, was half of this file's time.
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(0)}};
// Until c holds, at most 10 s: a loaded machine's late timer does not fail the test.
const until=async(h:StartedHub,c:()=>boolean)=>{for(const end=Date.now()+10_000;!c()&&Date.now()<end;)await Bun.sleep(20);await settle(h);expect(c()).toBe(true)};
const ask=(p:Promise<unknown>)=>p.then(a=>({a:a as Record<string,any>,e:''}),(e:Error)=>({a:null,e:e.message}));
const token='POST /app/installations/9/access_tokens';
type Row={id:number,state:string,pull_url:string|null,pushed_sha:string|null,pending_sha:string|null,pending_rev:number|null,published_rev:number|null};

// Issue #6's draft, revision 1 approved and held. sources: older pull requests of Kinetic's for the issue, to consolidate.
async function world(o:{delays?:number[],autopublish?:boolean,settleMs?:number,sources?:number[]}={}){
 const gh=fakeGitHub(),items=()=>gh.items.get(repo)!;
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main',files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 items().push({number:6,title:'Crash on empty input',labels:[],user});
 // log: each call as it is sent. answers: what GitHub says instead, by "METHOD /path": a status, or accepted with its answer lost.
 const log:string[]=[],answers=new Map<string,number|'lost'>(),opened=new Set<number>();
 let barrier:{is:(call:string)=>boolean,reached:(call:string)=>void,wait:Promise<void>}|null=null,tokens=false;
 // A pull request accepted is there as GitHub has it from then on.
 const send=async(input:string,init:RequestInit)=>{
  const r=await gh.fetch(input,init);
  for(const p of gh.pulls)if(!opened.has(p.number)){
   opened.add(p.number);
   items().push({number:p.number,title:p.title,body:p.body,labels:[],user:bot,pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head,base:'main',mergeableState:'clean'}});
  }
  return r;
 };
 const fetch=(async(input:string,init:RequestInit={})=>{
  const url=new URL(input),call=`${init.method??'GET'} ${url.pathname}`;
  log.push(call);
  const b=barrier;
  if(b?.is(call)){barrier=null;b.reached(call);await b.wait}
  const a=answers.get(call);
  answers.delete(call);
  if(a==='lost'){await send(input,init);throw Error('connection reset')}
  if(a)return Response.json({message:'Server Error'},{status:a});
  if(call===`GET /repos/${repo}/pulls`)return Response.json(items().filter(i=>i.pr?.headRef===url.searchParams.get('head')?.split(':')[1]).map(i=>({number:i.number,title:i.title,body:i.body,
   state:i.state??'open',merged_at:i.pr!.merged?'2026-12-02T00:00:00Z':null,html_url:`https://github.com/${repo}/pull/${i.number}`,head:{ref:i.pr!.headRef,sha:i.pr!.head},base:{ref:i.pr!.base}})));
  const of=/\/commits\/([0-9a-f]{40})\/pulls$/.exec(url.pathname)?.[1];
  if(of)return Response.json(items().filter(i=>i.pr?.head===of).map(i=>({number:i.number,head:{ref:i.pr!.headRef,sha:of}})));
  // Each call first asks for a token of its own.
  if(tokens&&call.endsWith('/access_tokens'))return Response.json({token:'ghs_9',expires_at:new Date(Date.now()+1000).toISOString()},{status:201});
  return send(input,init);
 }) as typeof globalThis.fetch;
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish??false,prStatus:{delayMs:0},
  publish:{delays:o.delays??[],...o.settleMs!==undefined?{settleMs:o.settleMs}:{}},...db?{db}:{}});
 let h=await start(),c:BusClient;
 const node=h.pairNode({login:'alice',id:7});
 const connect=async()=>{c=await h.connect(node);await c.request('ready',{agents:1,projects:'all',drafts:true})};
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 await connect();
 const finish=async(output:string,patch='')=>{
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
  await settle(h);
  return Number(a.task);
 };
 for(const n of o.sources??[]){
  const at=Date.now()-86_400_000,id=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'fix',title:'older',state:'done',created_at:at,ended_at:at,output:'Fixed.',pull_url:`https://github.com/${repo}/pull/${n}`}).id;
  h.db.insert('attempt',{task:id,n:1,node:'n',account:10,login:'dave',assigned_at:at,outcome:'done',entries:2});
  gh.kineticPull(repo,n,`kinetic/task-${id}`,[{message:'Fix #6: older\n\nCo-authored-by: dave <10+dave@users.noreply.github.com>'}]);
 }
 const issue=async(action:'closed'|'reopened')=>{
  items().find(i=>i.number===6)!.state=action==='closed'?'closed':'open';
  expect((await h.webhook('issues',gh.payload(action,repo,6,{sender:user}))).ok).toBe(true);
 };
 await give(h,repo,6,'fix');
 const task=await finish('Fixed.',rev1);
 const hold=(why='Not yet.')=>h.tool(lead,'draft_hold',{repo,number:6,why});
 await hold();
 await finish(approve);
 const id=h.db.get<{id:number}>('draft',{})!.id,branch=`kinetic/task-${task}`;
 const w={gh,log,answers,task,lead,finish,hold,items,branch,pulls:`POST /repos/${repo}/pulls`,patch:`PATCH /repos/${repo}/git/refs/heads/${branch}`,task2:0,
  get h(){return h},
  draft:()=>h.db.get<Row>('draft',{id})!,
  row:(t=task)=>h.db.get<{publish_tries:number,publish_error:string|null,pull_url:string|null}>('task',{id:t},{cols:['publish_tries','publish_error','pull_url']})!,
  head:()=>gh.refs.get(`${repo} ${branch}`),
  writes:(n=0)=>log.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  // What the hub recorded or said to the lead of a publication that failed.
  failures:()=>[...['task.publish_failed','draft.publish_failed','task.publish_skipped','task.patch_rejected','draft.publish_denied'].flatMap(t=>events(h,t)),...events(h,'action.autopublish').filter(e=>!e.published),
   ...events(h,'room.message').filter(e=>/could not publish|did not publish|No pull request/.test(String(e.text)))].length,
  published:(n:number)=>events(h,'draft.published').filter(e=>e.draft===id&&e.revision===n),
  tokens:()=>{tokens=true;h.hub.app!.renew!(9)},
  // As if this much time went by since what was sent.
  age(ms:number){for(const e of h.db.find<{seq:number,ts:number}>('event',{type:'task.proposal_sent'},{cols:['seq','ts']}))h.db.update('event',{seq:e.seq},{ts:e.ts-ms})},
  connect,issue,
  close:()=>issue('closed'),
  // Closed and opened again before anything else happens.
  bounce:async()=>{await issue('closed');await issue('reopened')},
  async restart(){await h.stop();h=await start(h.db);await h.hub.start();await settle(h)},
  release:async()=>{await h.tool(lead,'draft_release',{repo,number:6});await settle(h)},
  publish:(supersedes?:number[])=>h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.',...supersedes?{supersedes}:{}}),
  republish:(t=task)=>h.tool(lead,'task_republish',{task:String(t)}),
  // The next call that is one of these (a name, or the k-th from now) waits: there tells it, go lets it through.
  pause(which:string|number){
   let reached!:(call:string)=>void,go!:()=>void,i=0;
   const there=new Promise<string>(r=>{reached=r});
   barrier={is:x=>typeof which==='number'?i++===which:x===which,reached,wait:new Promise<void>(r=>{go=r})};
   return {there,go:()=>go()};
  },
  // The k-th token asked for from now waits so.
  pauseToken(k:number){
   const q=w.pause(token),is=barrier!.is;
   let i=0;
   barrier!.is=x=>is(x)&&i++===k;
   return q;
  },
  // Revision 1 published, revision 2 written and approved, and held.
  async second(){
   await w.release();
   if(w.draft().state!=='published')await w.publish();
   await settle(h);
   expect(w.draft()).toMatchObject({state:'published',published_rev:1});
   await hold();
   h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Docs too'});
   w.task2=await finish('Docs too.',rev2);
   await finish(approve);
  },
  // The issue given again once reopened: another draft, its revision approved.
  async again(){
   await give(h,repo,6,'fix');
   const t=await finish('Fixed again.',rev1);
   await finish(approve);
   return t;
  },
 };
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Parameters<typeof world>[0]={},ms=60_000)=>test(`a draft closed or held during a publication (#261): ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
},ms);

// ---- A stop at each GitHub call ----

const stops={closes:'the issue closed',bounces:'the issue closed and reopened',holds:'the draft held'};
type Stop=keyof typeof stops;
const stop=(w:World,s:Stop)=>s==='closes'?w.close():s==='bounces'?w.bounce():w.hold('Wait.');
const refusal=(s:Stop)=>s==='holds'?`The draft of ${repo}#6 is held by morsel (Wait.) since this try started: it stopped before its next write`
 :`The draft of ${repo}#6 is closed (issue closed) since this try started: it stopped before its next write`;
const kinds=(seen:string[])=>[...new Set(seen.map(c=>c.replace(/[0-9a-f]{40}/g,'SHA').replace(`/repos/${repo}`,'').replace(/kinetic\/task-\d+/,'BRANCH').replace(/\/pulls\/\d+/,'/pulls/N')))];

// The k-th call of the publication waits (the tokens asked for are calls), the stop comes, and the call is let go: it is the last write.
for(const s of Object.keys(stops) as Stop[])for(const later of [false,true])test(`${stops[s]} at any call of ${later?'a later revision\'s push':'a first publication'} is followed by no write (#261)`,async()=>{
 const seen:string[]=[],n=later?2:1;
 for(let k=0;;k++){
  const w=await world();
  try{
   if(later)await w.second();
   await w.release();
   w.tokens();
   const failed=w.failures(),tries=w.row(),head=w.head(),from=w.log.length,q=w.pause(k),asked=ask(w.publish());
   const call=await Promise.race([q.there,asked.then(()=>null)]);
   const sent=later?w.patch:w.pulls;
   if(call===null||seen.at(-1)===sent)break;
   seen.push(call);
   await stop(w,s);
   const m=w.log.length;
   q.go();
   const {a,e}=await asked;
   await settle(w.h);
   expect([call,w.writes(m)]).toEqual([call,[]]);
   expect(w.log.slice(from,m).filter(x=>x===sent)).toHaveLength(call===sent?1:0);
   const state=s==='holds'?later?'published':'open':'closed';
   if(call===sent){
    // Sent already: its answer is recorded, once, and a draft closed since stays closed.
    expect(a).toMatchObject({published:true,revision:n,pull_url:w.gh.pulls[0]!.html_url});
    expect(w.draft()).toMatchObject({state:s==='holds'?'published':'closed',pull_url:w.gh.pulls[0]!.html_url,published_rev:n,pushed_sha:w.head()!,pending_sha:null,pending_rev:null});
    expect(w.published(n)).toHaveLength(1);
    expect(w.failures()).toBe(failed);
    const l=w.log.length;
    await w.restart();
    expect(w.writes(l)).toEqual([]);
    expect(w.published(n)).toHaveLength(1);
    continue;
   }
   expect(e).toContain(refusal(s));
   expect(w.failures()).toBe(failed);
   expect(w.row()).toEqual(tries);
   expect(w.draft()).toMatchObject({state,pending_sha:null,pending_rev:null,published_rev:later?1:null});
   expect(w.gh.pulls).toHaveLength(later?1:0);
   if(later)expect(w.head()).toBe(head!);
  }finally{await w.h.stop()}
 }
 const all=kinds(seen);
 for(const c of [token,'POST /git/blobs','POST /git/trees','POST /git/commits',...later?['GET /pulls/N','PATCH /git/refs/heads/BRANCH']:['GET /pulls','POST /git/refs','POST /pulls']])expect(all).toContain(c);
 // Each write waited for a token of its own.
 for(const [i,c] of seen.entries())if(/^(POST|PATCH) \/repos\//.test(c))expect(seen[i-1]).toBe(token);
},240_000);

// ---- The last write waiting for its token ----

// The publication started by start, stopped where its last write (POST pulls, or the ref update) waits for its token: the nth
// token asked for, as one that went through asked for it.
const nth=new Map<string,Promise<number>>();
const dry=async(later:boolean)=>{
 const w=await world();
 try{
  if(later)await w.second();
  await w.release();
  w.tokens();
  const n=w.log.length;
  expect(await w.publish()).toMatchObject({published:true});
  const calls=w.log.slice(n);
  return calls.slice(0,calls.indexOf(later?w.patch:w.pulls)).filter(c=>c===token).length-1;
 }finally{await w.h.stop()}
};
async function unsent(w:World,later:boolean,start:()=>Promise<unknown>){
 const key=String(later);
 if(!nth.has(key))nth.set(key,dry(later));
 const k=await nth.get(key)!;
 w.tokens();
 const n=w.log.length,q=w.pauseToken(k),asked=ask(start());
 await q.there;
 // Everything before it was written, and it was not sent.
 expect(w.writes(n).at(-1)).toBe(`POST /repos/${repo}/git/${later?'commits':'refs'}`);
 return {asked,go:q.go};
}
const release=(w:World)=>w.h.tool(w.lead,'draft_release',{repo,number:6});

for(const later of [false,true])run(`a hold on ${later?'a later revision':'a first publication'} whose last write waits for its token survives two starts with no write; its release publishes once`,async w=>{
 if(later)await w.second();
 const write=later?w.patch:w.pulls,n=later?2:1,failed=w.failures();
 const q=await unsent(w,later,()=>release(w));
 await w.hold('Wait.');
 const m=w.log.length;
 q.go();
 await q.asked;await settle(w.h);
 for(let i=0;i<2;i++)await w.restart();
 expect(w.writes(m)).toEqual([]);
 expect(w.failures()).toBe(failed);
 expect(w.draft()).toMatchObject({state:later?'published':'open',published_rev:later?1:null,pending_sha:null,pending_rev:null});
 expect((await ask(w.publish())).e).toContain('held by morsel (lead): Wait.');
 expect((await ask(w.republish(later?w.task2:w.task))).e).toContain(`The draft of ${repo}#6 is held by morsel (Wait.)`);
 expect(w.writes(m)).toEqual([]);
 await w.release();
 expect(w.writes(m).filter(c=>c===write)).toHaveLength(1);
 expect(w.published(n)).toHaveLength(1);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:n,pushed_sha:w.head()!});
 const l=w.log.length;
 await w.restart();
 expect(w.writes(l)).toEqual([]);
},{autopublish:true});

for(const later of [false,true])run(`the hub's own ${later?'push of a later revision':'first publication'} stopped by the closure says and records no failure; a start writes nothing and the draft stays closed`,async w=>{
 if(later)await w.second();
 const failed=w.failures(),q=await unsent(w,later,()=>release(w));
 await w.close();
 const m=w.log.length;
 q.go();
 await q.asked;await settle(w.h);
 await w.restart();
 expect(w.writes(m)).toEqual([]);
 expect(w.failures()).toBe(failed);
 expect(w.row()).toMatchObject({publish_tries:0,publish_error:null});
 expect(w.draft()).toMatchObject({state:'closed',published_rev:later?1:null,pending_sha:null});
},{autopublish:true});

run('a hold on the pull request (pr_hold) does not stop a later revision\'s push',async w=>{
 await w.second();
 await w.release();
 const q=await unsent(w,true,w.publish);
 await w.h.tool(w.lead,'pr_hold',{repo,number:w.gh.pulls[0]!.number,why:'A question.'});
 q.go();
 expect((await q.asked).a).toMatchObject({published:true,revision:2,sha:w.head()!});
});

run('the pull request closed while a later revision\'s ref update waits for its token stops it',async w=>{
 await w.second();
 await w.release();
 const q=await unsent(w,true,w.publish),n=w.gh.pulls[0]!.number,head=w.head()!;
 w.items().find(i=>i.number===n)!.state='closed';
 await w.h.webhook('pull_request',w.gh.payload('closed',repo,n));
 const m=w.log.length;
 q.go();
 expect((await q.asked).e).toContain(`The draft of ${repo}#6 is closed (pull request closed) since this try started`);
 expect(w.writes(m)).toEqual([]);
 expect(w.head()).toBe(head);
 expect(w.draft()).toMatchObject({state:'closed',pending_sha:null,published_rev:1});
});

// ---- Explicit retries ----

for(const s of ['holds','closes'] as const)run(`task_republish stopped by ${stops[s]} is refused naming it, its earlier error kept and no try counted`,async w=>{
 await w.release();
 w.answers.set(w.pulls,422);
 expect(await w.publish()).toMatchObject({published:false});
 const error=w.row().publish_error,q=w.pause(`GET /repos/${repo}/pulls`),asked=ask(w.republish()),n=w.writes().length;
 await q.there;
 await stop(w,s);
 q.go();
 expect((await asked).e).toContain(refusal(s));
 expect(w.writes()).toHaveLength(n);
 expect(w.row()).toMatchObject({publish_tries:0,publish_error:error});
});

for(const later of [false,true])run(`draft_publish and task_republish of a closed draft${later?' with a later revision to push':''} are refused naming the closure, with nothing written`,async w=>{
 if(later)await w.second();
 await w.release();
 if(!later){w.answers.set(w.pulls,422);await w.publish()}
 await w.close();
 const n=w.log.length,row=w.row();
 const closed=`The draft of ${repo}#6 is closed (issue closed): nothing more is published from it`;
 expect((await ask(w.publish())).e).toContain(closed);
 expect((await ask(w.republish(later?w.task2:w.task))).e).toContain(closed);
 await w.issue('reopened');
 expect((await ask(w.publish())).e).toContain(closed);
 expect((await ask(w.republish(later?w.task2:w.task))).e).toContain(closed);
 expect(w.writes(n)).toEqual([]);
 expect(w.row()).toEqual(row);
});

// ---- Answers in flight ----

run('a POST pulls in flight at the closure answered 502 is recorded as that failure; its timer writes nothing',async w=>{
 await w.release();
 const q=w.pause(w.pulls),asked=ask(w.publish());
 w.answers.set(w.pulls,502);
 await q.there;
 await w.close();
 q.go();
 const n=w.log.length;
 expect((await asked).a).toMatchObject({published:false,error:`GitHub response 502 for /repos/${repo}/pulls`});
 expect(events(w.h,'task.publish_failed')).toHaveLength(1);
 await until(w.h,()=>w.log.slice(n).includes(`GET /repos/${repo}/pulls`));
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.gh.pulls).toEqual([]);
 // GitHub gave no clear answer: an empty list is no refusal, so the error stays.
 expect(w.row()).toMatchObject({publish_tries:1,publish_error:`GitHub response 502 for /repos/${repo}/pulls`});
},{delays:[300,300,300,300]});

// ---- Answers lost ----

for(const via of ['timer','start','start, its tries used up','start, the hub cut off'] as const)for(const when of ['before','while'] as const)
 run(`a pull request accepted with its answer lost ${when} the issue ${when==='before'?'closes':'is closing'} is recorded by the ${via}, with no write, and the issue given again gets no second one`,async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 if(when==='before'){await w.publish();await w.close()}
 else{
  const q=w.pause(w.pulls),asked=ask(w.publish());
  await q.there;await w.close();q.go();await asked;
 }
 expect(w.gh.pulls).toHaveLength(1);
 const n=w.log.length,url=w.gh.pulls[0]!.html_url;
 if(via==='start, its tries used up')w.h.db.update('task',{id:w.task},{publish_tries:5});
 if(via==='start, the hub cut off'){w.h.db.update('task',{id:w.task},{publish_error:null,publish_tries:0});w.h.db.delete('event',{type:'task.publish_failed'})}
 if(via==='timer')await until(w.h,()=>w.row().pull_url!==null);
 else await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.row()).toMatchObject({pull_url:url,publish_error:null});
 expect(w.draft()).toMatchObject({state:'closed',pull_url:url,published_rev:1,pushed_sha:w.head()!});
 expect(w.published(1)).toHaveLength(1);
 await w.restart();
 expect(w.published(1)).toHaveLength(1);
 await w.issue('reopened');
 await w.connect();
 await w.again();
 expect((await ask(w.publish())).e).toContain(`${url} (open, scope fix) already fixes ${repo}#6`);
 expect(w.gh.pulls).toHaveLength(1);
},{delays:via==='timer'?[300,300,300,300]:[60_000]});

run('the issue closed, reopened and given again before the timer or a start: the lost pull request is recorded before the new draft is published, which opens none',async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 await w.publish();
 await w.bounce();
 await w.again();
 // While GitHub cannot tell, nothing is published.
 w.answers.set(`GET /repos/${repo}/pulls`,502);
 const n=w.log.length;
 expect((await ask(w.publish())).e).toContain('it is not known whether GitHub has the pull request of an earlier draft of the issue, closed since');
 expect((await ask(w.publish())).e).toContain(`${w.gh.pulls[0]!.html_url} (open, scope fix) already fixes ${repo}#6`);
 expect(w.writes(n)).toEqual([]);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'closed',pull_url:w.gh.pulls[0]!.html_url,published_rev:1});
},{delays:[60_000]});

run('a request GitHub never accepted holds a new draft of the issue only while it may still be; then the new draft opens its own',async w=>{
 await w.release();
 w.answers.set(w.pulls,502);
 await w.publish();
 await w.bounce();
 await w.again();
 expect((await ask(w.publish())).e).toContain('which it may still open');
 expect(w.gh.pulls).toEqual([]);
 w.age(3_600_000);
 expect(await w.publish()).toMatchObject({published:true});
 expect(w.gh.pulls).toHaveLength(1);
},{delays:[60_000]});

run('a closed draft\'s pull request pushed to and closed since is recorded as it is, and blocks no pull request of a new draft',async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 await w.publish();
 const sent=w.head()!,pr=w.items().find(i=>i.pr)!;
 w.gh.commits.set('b'.repeat(40),{tree:w.gh.commits.get(sent)!.tree,parents:[sent],message:'More'});
 pr.pr!.head='b'.repeat(40);pr.state='closed';
 await w.close();
 await w.restart();
 expect(w.draft()).toMatchObject({state:'closed',pull_url:w.gh.pulls[0]!.html_url,pushed_sha:sent});
 // Closed unmerged, it fixes nothing: the issue given again gets a pull request of its own.
 await w.issue('reopened');
 await w.connect();
 const t=await w.again();
 expect(await w.publish()).toMatchObject({published:true,task:String(t)});
},{delays:[60_000]});

run('a new draft refused while a request of the closed one may still open a pull request is published by the hub once its timer looked again',async w=>{
 w.answers.set(w.pulls,502);
 await w.release();
 expect(w.row()).toMatchObject({publish_tries:1});
 await w.bounce();
 const t=await w.again();
 expect(events(w.h,'action.autopublish').at(-1)).toMatchObject({published:false,failure:'transient'});
 expect(w.gh.pulls).toEqual([]);
 w.age(3_600_000);
 await until(w.h,()=>w.row(t).pull_url!==null);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.row()).toMatchObject({pull_url:null});
 expect(w.draft()).toMatchObject({state:'closed',pull_url:null});
},{autopublish:true,delays:[4000]});

run('a closed draft whose requests came to nothing is not looked at again once its branch is gone',async w=>{
 await w.release();
 for(let i=0;i<2;i++){w.answers.set(w.pulls,502);await w.publish()}
 expect(events(w.h,'task.proposal_sent')).toHaveLength(2);
 await w.close();
 w.gh.refs.delete(`${repo} ${w.branch}`);
 await w.restart();
 expect(w.row()).toMatchObject({publish_error:null,pull_url:null});
 const n=w.log.length;
 await w.restart();
 expect(w.log.slice(n).filter(c=>/\/pulls|kinetic\/task/.test(c))).toEqual([]);
},{delays:[60_000]});

for(const gone of [false,true])run(`a ref update accepted with its answer lost before the closure is recorded by the next start, with no write${gone?', also when the branch is deleted since':''}`,async w=>{
 await w.second();
 await w.release();
 w.answers.set(w.patch,'lost');
 expect((await ask(w.publish())).a).toBeNull();
 const sent=w.draft().pending_sha!;
 expect(w.head()).toBe(sent);
 await w.close();
 if(gone)w.gh.refs.delete(`${repo} ${w.branch}`);
 const n=w.log.length;
 for(let i=0;i<2;i++)await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'closed',published_rev:2,pushed_sha:sent,pending_sha:null,pending_rev:null});
 expect(w.published(2)).toHaveLength(1);
 await w.issue('reopened');
 await w.connect();
 await w.again();
 expect((await ask(w.publish())).e).toContain(`${w.gh.pulls[0]!.html_url} (open, scope fix) already fixes ${repo}#6`);
});

run('a ref update accepted with its answer lost before a hold is recorded by the next start, with no write; the release writes nothing more',async w=>{
 await w.second();
 await w.release();
 w.answers.set(w.patch,'lost');
 await ask(w.publish());
 await w.hold('Wait.');
 const n=w.log.length;
 await w.restart();
 await w.release();
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'published',published_rev:2,pushed_sha:w.head()!,pending_sha:null});
 expect(w.published(2)).toHaveLength(1);
});

for(const old of [false,true])run(`a ref update that never landed before the closure ${old?'is forgotten by a start long after':'is kept while GitHub may still take it'}`,async w=>{
 await w.second();
 await w.release();
 w.answers.set(w.patch,502);
 await ask(w.publish());
 const sent=w.draft().pending_sha!;
 await w.close();
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'closed',published_rev:1,pending_sha:old?null:sent,pending_rev:old?null:2});
},{settleMs:old?0:600_000});

// ---- A consolidation ----

for(const lost of [false,true])run(`a consolidation whose pull request was ${lost?'accepted with its answer lost':'in flight'} at the closure is recorded and closes none it was to replace`,async w=>{
 await w.release();
 if(lost)w.answers.set(w.pulls,'lost');
 const q=w.pause(w.pulls),asked=ask(w.publish([12]));
 await q.there;
 await w.close();
 const n=w.log.length;
 q.go();
 await asked;
 if(lost)await w.restart();
 await settle(w.h);
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'closed',pull_url:w.gh.pulls[0]!.html_url,published_rev:1});
 expect(w.items().find(i=>i.number===12)!.state??'open').toBe('open');
 expect(events(w.h,'draft.superseded')).toEqual([expect.objectContaining({closed:[],failed:[expect.objectContaining({number:12,left:true,error:expect.stringContaining('is closed (issue closed)')})]})]);
},{sources:[12],delays:[60_000]});
