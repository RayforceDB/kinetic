import {expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {marker} from './publish';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub,type Test} from './testing';
import {oneOf} from './rdb';

// In parts, beside each other: closed-publication-1.test.ts and on (testing.ts, part).
export default (test:Test)=>{
// The issue closed, or its draft held (draft_hold), while a revision of the draft is being published (#261), the first one or a
// later one: nothing more is written for it, the wait for the installation's token included. A write already sent keeps the answer
// it gets, what GitHub accepted with its answer lost is recorded reading only, and the draft closed stays closed. A release
// publishes what is ready, once; the issue reopened begins another draft and gets no second pull request. Nor does it when an older
// hub, which recorded less, had started the closed one's publication (#268). All on the fake GitHub.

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
type Row={id:number,state:string,pull_task:number|null,pull_url:string|null,pushed_sha:string|null,pending_sha:string|null,pending_rev:number|null,published_rev:number|null};

// Issue #6's draft, revision 1 approved and held. sources: older pull requests of Kinetic's for the issue, to consolidate.
async function world(o:{delays?:number[],autopublish?:boolean,settleMs?:number,sources?:number[],first?:string}={}){
 const gh=fakeGitHub(),items=()=>gh.items.get(repo)!;
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main',files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 items().push({number:6,title:'Crash on empty input',labels:[],user});
 // log: each call as it is sent. answers: what GitHub says instead, by "METHOD /path": a status, another body, accepted with its
 // answer lost, or not answered (accepted later, or never: accept).
 const log:string[]=[],answers=new Map<string,number|'lost'|'unanswered'|{body:unknown,status?:number}>(),opened=new Set<number>();
 let late:(()=>Promise<unknown>)|null=null,passed=0,mergedAt='2026-12-02T00:00:00Z';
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
  if(a==='unanswered'){late=()=>send(input,init);throw Error('timed out')}
  if(typeof a==='object')return Response.json(a.body,{status:a.status});
  if(a)return Response.json({message:'Server Error'},{status:a});
  if(call===`GET /repos/${repo}/pulls`)return Response.json(items().filter(i=>i.pr?.headRef===url.searchParams.get('head')?.split(':')[1]).map(i=>({number:i.number,title:i.title,body:i.body,user:i.user,
   state:i.state??'open',merged_at:i.pr!.merged?mergedAt:null,html_url:`https://github.com/${repo}/pull/${i.number}`,head:{ref:i.pr!.headRef,sha:i.pr!.head},base:{ref:i.pr!.base}})));
  const of=/\/commits\/([0-9a-f]{40})\/pulls$/.exec(url.pathname)?.[1];
  if(of)return Response.json(items().filter(i=>i.pr?.head===of).map(i=>({number:i.number,head:{ref:i.pr!.headRef,sha:of}})));
  // Each call first asks for a token of its own.
  if(tokens&&call.endsWith('/access_tokens'))return Response.json({token:'ghs_9',expires_at:new Date(Date.now()+1000).toISOString()},{status:201});
  return send(input,init);
 }) as typeof globalThis.fetch;
 // The hub's clock, read once for what runs without a wait: all that one write records has one time, also when a millisecond ends in it.
 let read:number|null=null;
 const clock=()=>{if(read===null){read=Date.now()+passed;queueMicrotask(()=>{read=null})}return read};
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish??false,prStatus:{delayMs:0},now:clock,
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
 const task=await finish('Fixed.',o.first??rev1);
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
  // When GitHub's lists say a pull request merged.
  dated(at:string){mergedAt=at},
  // This much time goes by, for the hub too.
  pass(ms:number){passed+=ms},
  // GitHub takes what it never answered.
  accept:async()=>{await late!()},
  add:(type:string,subject:string|number,data:Record<string,unknown>)=>{h.db.insert('event',{ts:Date.now(),type,subject:String(subject),data:JSON.stringify(data),public:0})},
  // The records as an older hub leaves them: no request, nor that its start is one of a hub that records them. cleared: it ran the
  // closed draft's task again, which takes the error off.
  legacy(cleared=false){
   for(const e of h.db.find<{seq:number,data:string}>('event',{type:'draft.publishing'},{cols:['seq','data']}))h.db.update('event',{seq:e.seq},{data:JSON.stringify({...JSON.parse(e.data),sources:undefined,tracked:undefined})});
   for(const type of ['task.proposal_sent','task.proposal_refused'])h.db.delete('event',{type});
   if(cleared)h.db.update('task',{id:task},{publish_error:null,publish_tries:0});
  },
  told:()=>events(h,'room.message').filter(e=>e.about==='publish-unsettled-closed'),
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

run('a request GitHub never accepted holds a new draft of the issue, however long ago, until a person deletes its branch; then the new draft opens its own',async w=>{
 await w.release();
 w.answers.set(w.pulls,502);
 await w.publish();
 await w.bounce();
 await w.again();
 expect((await ask(w.publish())).e).toContain(mayOpen(true));
 expect(w.told()).toEqual([]);
 w.age(3_600_000);
 const n=w.log.length;
 expect((await ask(w.publish())).e).toContain('a person settles it (HUB.md, Left to a person)');
 expect(w.writes(n)).toEqual([]);
 expect(w.gh.pulls).toEqual([]);
 w.gh.refs.delete(`${repo} ${w.branch}`);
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

for(const gone of [true,false])run(`a new draft refused while a request of the closed one may still open a pull request ${gone?'is published by the hub once its timer finds the branch gone':'stays so when its timer finds the branch there: the lead is told once'}`,async w=>{
 w.answers.set(w.pulls,502);
 await w.release();
 expect(w.row()).toMatchObject({publish_tries:1});
 await w.bounce();
 const t=await w.again();
 expect(events(w.h,'action.autopublish').at(-1)).toMatchObject({published:false,failure:'transient'});
 expect(w.gh.pulls).toEqual([]);
 w.age(3_600_000);
 if(gone){
  w.gh.refs.delete(`${repo} ${w.branch}`);
  await until(w.h,()=>w.row(t).pull_url!==null);
  expect(w.gh.pulls).toHaveLength(1);
  expect(w.told()).toEqual([]);
 }else{
  await until(w.h,()=>w.told().length>0);
  const tried=events(w.h,'action.autopublish').length;
  await Bun.sleep(100);await settle(w.h);
  expect(events(w.h,'action.autopublish')).toHaveLength(tried);
  await w.restart();
  expect(w.told()).toHaveLength(1);
  expect(w.gh.pulls).toEqual([]);
 }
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

// ---- A closed draft an older hub published (#268) ----

const list=`GET /repos/${repo}/pulls`,ref=(w:World)=>`GET /repos/${repo}/git/ref/heads/${w.branch}`,ten=600_000;
const upgrade=(name:string,f:(w:World)=>Promise<void>,o:Parameters<typeof world>[0]={})=>test(`a closed draft's request across an upgrade (#268): ${name}`,async()=>{
 const w=await world({delays:[60_000],...o});
 try{await f(w)}finally{await w.h.stop()}
},60_000);
const posts=(w:World)=>w.log.filter(c=>c===w.pulls).length;
const reopen=async(w:World)=>{await w.issue('reopened');await w.connect();return w.again()};
// The first publication's request answered so, by an older hub, its issue closed, this hub started.
async function sent(w:World,answer:number|'lost'|'unanswered',o:{recorded?:boolean,cleared?:boolean}={}){
 await w.release();
 w.answers.set(w.pulls,answer);
 await w.publish();
 await w.close();
 if(!o.recorded)w.legacy(o.cleared);
}
// Why it is, with no pull request there: a request on record that was not answered, or an older hub's records that show none (#335).
const mayOpen=(recorded=false)=>recorded?'its request got no clear answer and GitHub shows no pull request of it yet, which it may still open; '
 :'the older hub\'s records do not show whether one was requested, and GitHub shows none, but one may still open; ';
// The new draft is refused, writing nothing.
async function blocked(w:World,text:string){
 const n=w.log.length,m=posts(w);
 expect((await ask(w.publish())).e).toContain(text);
 expect(w.writes(n)).toEqual([]);
 expect(posts(w)).toBe(m);
}
// The closed draft has its pull request, read only since n; the new one opens none.
async function adopted(w:World,n:number){
 const url=w.gh.pulls[0]!.html_url;
 await blocked(w,`${url} (open, scope fix) already fixes ${repo}#6`);
 expect(w.writes(n)).toEqual([]);
 expect(w.row()).toMatchObject({pull_url:url});
 expect(w.draft()).toMatchObject({state:'closed',pull_task:w.task,pull_url:url,published_rev:1,pushed_sha:w.head()!});
 expect(w.published(1)).toHaveLength(1);
 expect(w.gh.pulls).toHaveLength(1);
 expect(posts(w)).toBe(1);
}

for(const cleared of [false,true])for(const fails of [null,'list','branch'] as const)
upgrade(`accepted with its answer lost, its error ${cleared?'cleared':'kept'}, the first look ${fails?`answered 502 for the ${fails}`:'answered'}: one pull request`,async w=>{
 await sent(w,'lost',{cleared});
 const n=w.log.length;
 if(fails)w.answers.set(fails==='list'?list:ref(w),502);
 await w.restart();
 expect(w.answers.size).toBe(0);
 expect(w.row().pull_url===null).toBe(fails!==null);
 await reopen(w);
 await adopted(w,n);
});

upgrade('the older hub stopped while it waited for the answer, and nothing says a request was made: one pull request',async w=>{
 await sent(w,'lost',{cleared:true});
 for(const type of ['task.publish_failed','action.draft_publish'])w.h.db.delete('event',{type});
 const n=w.log.length;
 w.answers.set(list,502);
 await w.restart();
 await reopen(w);
 await adopted(w,n);
});

for(const cleared of [false,true])upgrade(`compacted since (31 days), its error ${cleared?'cleared':'kept'}: a start records it with the scope it says`,async w=>{
 await sent(w,'lost',{cleared});
 w.h.db.update('draft_revision',{n:1},{patch:'',compacted:1});
 if(cleared)w.h.db.update('task',{id:w.task},{patch:'',compacted:1});
 const i=w.items().find(i=>i.pr)!;
 i.body=i.body!.replace(/^Fixes #6\./,'Partial work on #6 (part of what it asks): merging it leaves the issue open.');
 await w.restart();
 expect(w.h.db.get('task',{id:w.task},{cols:['pull_url','scope']})).toMatchObject({pull_url:w.gh.pulls[0]!.html_url,...cleared?{scope:'part'}:{}});
});

for(const recorded of [false,true])upgrade(`${recorded?'recorded by this hub':'an older hub\'s'}, not accepted while its branch is there: refused after ten minutes and restarts too, the lead told once, and one accepted later is adopted`,async w=>{
 await sent(w,'unanswered',{recorded});
 const n=w.log.length;
 await w.restart();
 await reopen(w);
 await blocked(w,`${mayOpen(recorded)}the hub looks again after `);
 expect(w.told()).toEqual([]);
 for(let i=0;i<2;i++){
  w.pass(ten+1000);
  await blocked(w,`${mayOpen(recorded)}a person settles it`);
  await w.restart();
  await blocked(w,mayOpen(recorded));
 }
 expect(w.told()).toEqual([expect.objectContaining({mentions:['lead'],revision:1,draft:w.draft().id})]);
 for(const text of [recorded?`${w.branch} at ${w.head()})`:`${w.branch}, which was at ${w.head()} when this hub first looked: an older hub did not record the commit it proposed)`,marker(w.task),`kept/task-${w.task}`,'delete nothing','do not add the line to one','exactly one that is not merged','HUB.md, Left to a person','@lead'])expect(w.told()[0].text).toContain(text);
 // The hub leaves the branch alone.
 expect(w.head()).toBeDefined();
 expect(w.writes(n)).toEqual([]);
 await w.accept();
 await adopted(w,w.log.length);
});

for(const from of ['a request this hub recorded','its branch, seen once','the commit an older hub prepared'] as const)upgrade(`its commit known from ${from}: the branch gone and no pull request of either settles it for good`,async w=>{
 await sent(w,502,{recorded:from==='a request this hub recorded'});
 const head=w.head()!,of=`GET /repos/${repo}/commits/${head}/pulls`;
 if(from==='the commit an older hub prepared')w.add('task.proposal_prepared',w.task,{attempt:1,sha:head,tree:'a'.repeat(40)});
 if(from==='its branch, seen once')await w.restart();
 w.gh.refs.delete(`${repo} ${w.branch}`);
 // Not while GitHub cannot say it of the commit, however long.
 for(const [answer,text] of [[404,'does not find its commit'],[502,'GitHub response 502'],[{body:{}},'does not rule one out'],[{body:[{number:5,head:{ref:'other',sha:head}}]},'does not rule one out']] as const){
  w.answers.set(of,answer);
  await w.restart();
  expect(w.answers.size).toBe(0);
  if(answer===404)await reopen(w);
  w.pass(ten+1000);
  w.answers.set(of,answer);
  await blocked(w,text);
 }
 let n=w.log.length;
 await w.restart();
 expect(w.log.slice(n)).toContain(of);
 n=w.log.length;
 await w.restart();
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.log.slice(n).filter(c=>c===of||c===ref(w))).toEqual([]);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.gh.refs.has(`${repo} ${w.branch}`)).toBe(false);
});

// Its records show that it asked for nothing (#335): no branch or pull request is waited for.
upgrade('an older hub\'s, denied by GitHub at git/trees before the request: the new draft opens its own at once',async w=>{
 await w.release();
 w.answers.set(`POST /repos/${repo}/git/trees`,{body:{message:'Resource not accessible by integration'},status:403});
 await w.publish();
 expect(events(w.h,'draft.publish_denied')).toHaveLength(1);
 await w.close();
 w.legacy();
 await w.restart();
 await reopen(w);
 expect((await ask(w.publish())).a).toMatchObject({published:true,revision:1,kind:'pull_request'});
 expect(posts(w)).toBe(1);
 expect(w.told()).toEqual([]);
});

// Someone puts the branch back while this hub looks: GitHub may accept the first request again.
for(const recorded of [false,true])for(const during of ['list','commit'] as const)for(const by of ['draft_publish','a start'] as const)
upgrade(`${recorded?'recorded by this hub':'an older hub\'s'}, not answered, its commit known and its branch gone, but back during the look of ${by} at the ${during}: nothing is settled, also after a restart, and one accepted then is adopted`,async w=>{
 await sent(w,'unanswered',{recorded});
 await w.restart();
 await reopen(w);
 const head=w.head()!,at=`${repo} ${w.branch}`,of=`GET /repos/${repo}/commits/${head}/pulls`,n=w.log.length;
 for(let i=0;i<2;i++){
  w.gh.refs.delete(at);
  const q=w.pause(during==='list'?list:of),p=by==='a start'?w.restart():blocked(w,mayOpen(recorded));
  expect(await q.there).toBe(during==='list'?list:of);
  w.gh.refs.set(at,head);q.go();
  await p;
  expect(events(w.h,'task.proposal_refused')).toEqual([]);
  await w.restart();
  await blocked(w,mayOpen(recorded));
  expect(w.writes(n)).toEqual([]);
 }
 await w.accept();
 await adopted(w,n);
});

upgrade('its commit known, its branch gone, but read again after the look at the commit it answered 502, then is back: refused; gone for good, settled, and the new draft is published once',async w=>{
 await sent(w,'unanswered',{recorded:true});
 await w.restart();
 await reopen(w);
 const head=w.head()!,at=`${repo} ${w.branch}`,of=`GET /repos/${repo}/commits/${head}/pulls`;
 w.gh.refs.delete(at);
 for(const again of ['502','back']){
  const q=w.pause(of),p=blocked(w,again==='502'?'GitHub response 502':mayOpen(true));
  await q.there;
  if(again==='502')w.answers.set(ref(w),502);else w.gh.refs.set(at,head);
  q.go();
  await p;
  expect(events(w.h,'task.proposal_refused')).toEqual([]);
 }
 w.gh.refs.delete(at);
 const n=w.log.length;
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.log.slice(n).filter(c=>c===ref(w)||c===list||c===of).slice(0,4)).toEqual([ref(w),list,of,ref(w)]);
 expect(events(w.h,'task.proposal_refused')).toEqual([expect.objectContaining({settled:true})]);
 await w.restart();
 expect(w.gh.pulls).toHaveLength(1);
 expect(posts(w)).toBe(2);
});

// The branch gone before this hub ever saw it: no record tells the commit.
async function unknown(w:World,cleared=true){
 await sent(w,502,{cleared});
 const head=w.head()!;
 w.gh.refs.delete(`${repo} ${w.branch}`);
 await w.restart();
 await reopen(w);
 return head;
}
for(const cleared of [false,true])upgrade(`its commit not known, its error ${cleared?'cleared':'kept'}: a new draft goes out ten minutes after this hub's start, the branch absent before and after an empty list`,async w=>{
 await unknown(w,cleared);
 await blocked(w,'its branch is gone and its commit is not known; the hub looks again after ');
 w.pass(ten-60_000);
 await blocked(w,'its commit is not known');
 // Counted from the start of the hub that looks.
 await w.restart();
 w.pass(ten-60_000);
 await blocked(w,'its commit is not known');
 w.pass(61_000);
 const n=w.log.length;
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 const reads=w.log.slice(n).filter(c=>c===ref(w)||c===list);
 expect(reads.slice(0,3)).toEqual([ref(w),list,ref(w)]);
 expect(w.gh.pulls).toHaveLength(1);
 // No proof of a refusal, so none is recorded.
 expect(events(w.h,'task.proposal_refused')).toEqual([]);
 expect(w.gh.refs.has(`${repo} ${w.branch}`)).toBe(false);
});

const unclear:[string,'ref'|'list'|'again',number|{body:unknown},string][]=[['the branch answered 502','ref',502,'GitHub response 502'],['the list answered 502','list',502,'GitHub response 502'],
 ['no list','list',{body:{message:'odd'}},'Invalid list'],['a list of something else','list',{body:[{number:5}]},'Invalid list'],['a list of another branch','list',{body:[{html_url:`https://github.com/${repo}/pull/5`,head:{ref:'other'}}]},'Invalid list'],
 ['a pull request without its branch','list',{body:[{html_url:`https://github.com/${repo}/pull/5`}]},'Invalid list'],
 ['a list that may have more','list',{body:Array.from({length:100},(_,i)=>({html_url:`https://github.com/${repo}/pull/${i}`,head:{ref:'BRANCH'}}))},'Invalid list'],
 ['the branch read again answered 502','again',502,'GitHub response 502']];
for(const [how,at,answer,text] of unclear)upgrade(`its commit not known, ten minutes on, ${how}: refused`,async w=>{
 await unknown(w);
 w.pass(ten+1000);
 const is=typeof answer==='object'?{body:JSON.parse(JSON.stringify(answer.body).replaceAll('BRANCH',w.branch))}:answer;
 if(at!=='again'){w.answers.set(at==='ref'?ref(w):list,is);await blocked(w,text)}
 else{
  const q=w.pause(list),p=blocked(w,text);
  await q.there;w.answers.set(ref(w),is);q.go();
  await p;
 }
 expect(w.gh.pulls).toEqual([]);
 expect(await w.publish()).toMatchObject({published:true});
});

upgrade('its commit not known, ten minutes on, the branch back after the empty list: refused, and its commit is known from then on',async w=>{
 const head=await unknown(w);
 w.pass(ten+1000);
 const q=w.pause(list),p=blocked(w,mayOpen());
 await q.there;w.gh.refs.set(`${repo} ${w.branch}`,head);q.go();
 await p;
 expect(events(w.h,'task.proposal_sent')).toEqual([expect.objectContaining({sha:head,found:true})]);
 w.gh.refs.delete(`${repo} ${w.branch}`);
 const n=w.log.length;
 expect(await w.publish()).toMatchObject({published:true});
 expect(w.log.slice(n)).toContain(`GET /repos/${repo}/commits/${head}/pulls`);
});

upgrade('its commit not known, as the first look at its branch was answered 502, and the branch there ten minutes on: refused, and one accepted later is adopted',async w=>{
 await sent(w,'unanswered',{cleared:true});
 const n=w.log.length;
 w.answers.set(ref(w),502);
 await w.restart();
 expect(events(w.h,'task.proposal_sent')).toEqual([]);
 await reopen(w);
 w.pass(ten+1000);
 await blocked(w,'a person settles it');
 expect(events(w.h,'task.proposal_sent')).toEqual([expect.objectContaining({sha:w.head(),found:true})]);
 await w.accept();
 await adopted(w,n);
});

for(const how of ['answered 502','garbled'] as const)upgrade(`its commit not known, the first list ${how}, the branch deleted then: the commit seen on it is checked, with no ten minutes' fallback`,async w=>{
 await sent(w,502,{cleared:true});
 const head=w.head()!,of=`GET /repos/${repo}/commits/${head}/pulls`;
 w.answers.set(list,how==='garbled'?{body:{}}:502);
 await w.restart();
 expect(events(w.h,'task.proposal_sent')).toEqual([expect.objectContaining({sha:head,found:true})]);
 w.gh.refs.delete(`${repo} ${w.branch}`);
 await reopen(w);
 w.pass(ten+1000);
 w.answers.set(of,404);
 await blocked(w,'does not find its commit');
 expect(await w.publish()).toMatchObject({published:true});
});

upgrade('its commit not known, a closed pull request of its deleted branch: recorded, and the new draft opens its own',async w=>{
 await sent(w,'lost',{cleared:true});
 const url=w.gh.pulls[0]!.html_url;
 w.items().find(i=>i.pr)!.state='closed';
 w.gh.refs.delete(`${repo} ${w.branch}`);
 await w.restart();
 expect(w.draft()).toMatchObject({state:'closed',pull_url:url,published_rev:1});
 const t=await reopen(w);
 expect(await w.publish()).toMatchObject({published:true,task:String(t)});
 expect(w.gh.pulls).toHaveLength(2);
});

upgrade('several pull requests of its branch: the one Kinetic\'s App opened is recorded, by its line; with none or more that have it, nothing goes on',async w=>{
 await sent(w,'lost',{cleared:true});
 const i=w.items().find(i=>i.pr)!,url=w.gh.pulls[0]!.html_url,body=i.body!;
 const other={number:77,title:'Another',body,labels:[],user:bot as typeof user,pr:{...i.pr!}};
 w.items().push(other);
 await w.restart();
 await reopen(w);
 for(const mark of [true,false]){
  if(!mark)i.body=other.body='Edited.';
  await blocked(w,`GitHub has 2 pull requests of ${w.branch}`);
  expect(w.row().pull_url).toBeNull();
 }
 expect(w.told()).toHaveLength(1);
 expect(w.told()[0].text).toContain('/pull/77');
 // Both have it again, but a person opened the other.
 i.body=other.body=body;
 other.user=user;
 await adopted(w,w.log.length);
 expect(w.row().pull_url).toBe(url);
});

// A pull request of the closed draft's branch opened by hand, and closed: GitHub may still accept the request the hub made.
const byHand=(w:World,state:'open'|'closed')=>{
 const i={number:77,title:'By hand',body:`Work of ${w.branch}, not kinetic:task:${w.task} nor ${marker(w.task+100)}`,labels:[],user,state,pr:{head:w.head()!,headRef:w.branch,base:'main',mergeableState:'clean' as const}};
 w.items().push(i);
 return i;
};
for(const recorded of [false,true])for(const state of ['closed','open'] as const)
upgrade(`${recorded?'recorded by this hub':'an older hub\'s'}, not answered, and an ${state==='open'?'open':'already closed'} pull request of its branch without Kinetic's line: not taken for its own, the new draft stays refused, and the one accepted later is adopted`,async w=>{
 await sent(w,'unanswered',{recorded});
 await w.restart();
 await reopen(w);
 byHand(w,state);
 const n=w.log.length;
 for(let i=0;i<2;i++){
  await blocked(w,`GitHub has a pull request of ${w.branch} (https://github.com/${repo}/pull/77) without the line \`${marker(w.task)}\``);
  w.pass(ten+1000);
  await w.restart();
 }
 expect(w.row()).toMatchObject({pull_url:null});
 expect(w.draft()).toMatchObject({state:'closed',pull_url:null});
 expect(w.told()).toHaveLength(1);
 expect(w.told()[0].text).toContain('/pull/77');
 // The commit is known also from a look that settled nothing: named in the note, and there once the branch is gone.
 expect(w.told()[0].text).toContain(w.head()!);
 expect(events(w.h,'task.proposal_sent')).toEqual([expect.objectContaining({sha:w.head(),...recorded?{}:{found:true}})]);
 expect(w.writes(n)).toEqual([]);
 await w.accept();
 await adopted(w,w.log.length);
});

// One that has the line's text, or the line itself, but is not what the hub's request opened (#268): while the branch is there, only
// a pull request of Kinetic's own App with the line, alone on it, is.
const other={id:77,login:'helper[bot]',type:'Bot'},claims:[string,(m:string)=>string,Record<string,unknown>|null|undefined,string][]=[
 ['a person\'s that names it in a sentence',m=>`By hand, not Kinetic's: it has no \`${m}\` line.`,user,'without the line'],
 ['a person\'s that quotes it',m=>`> ${m}\n\nBy hand.`,user,'without the line'],
 ['a person\'s with the line added',m=>`By hand.\n\n${m}`,user,'it was not opened by Kinetic\'s App (kinetic[bot])'],
 ['a person\'s with the line added on github.com (CRLF)',m=>`By hand.\r\n\r\n${m}\r\n`,user,'it was not opened by Kinetic\'s App (kinetic[bot])'],
 ['another App\'s with the line',m=>`By a bot.\n\n${m}`,other,'it was not opened by Kinetic\'s App (kinetic[bot])'],
 ['Kinetic\'s App\'s that only quotes it',m=>`> ${m}`,bot,'without the line'],
 ['a person\'s named as the App',m=>m,{...user,login:'kinetic[bot]',type:'User'},'it was not opened by Kinetic\'s App (kinetic[bot])'],
 ['nobody\'s (its account is gone) with the line',m=>m,null,'it was not opened by Kinetic\'s App (kinetic[bot])'],
 ['one GitHub names no author of, with the line',m=>m,undefined,'it was not opened by Kinetic\'s App (kinetic[bot])']];
for(const recorded of [false,true])for(const [who,body,by,text] of claims)
upgrade(`${recorded?'recorded by this hub':'an older hub\'s'}, not answered, and a closed pull request of its branch, ${who}: the new draft stays refused, and the one accepted later is adopted`,async w=>{
 await sent(w,'unanswered',{recorded});
 await w.restart();
 await reopen(w);
 Object.assign(byHand(w,'closed'),{body:body(marker(w.task)),user:by});
 const n=w.log.length;
 for(let i=0;i<2;i++){
  await blocked(w,text);
  w.pass(ten+1000);
  await w.restart();
 }
 expect(w.row()).toMatchObject({pull_url:null});
 expect(w.draft()).toMatchObject({state:'closed',pull_url:null});
 expect(w.told()).toHaveLength(1);
 expect(w.writes(n)).toEqual([]);
 await w.accept();
 await w.restart();
 await adopted(w,n);
});

upgrade('Kinetic\'s own pull request edited on github.com (CRLF, text around its line): recorded',async w=>{
 await sent(w,'lost',{cleared:true});
 const i=w.items().find(i=>i.pr)!;
 i.body=`${i.body}\nA note after it.`.replaceAll('\n','\r\n');
 const n=w.log.length;
 await w.restart();
 await reopen(w);
 await adopted(w,n);
});

for(const [how,answer,text] of [['answered 502',502,'GitHub response 502 for /app'],['of another App',{body:{id:2,slug:'helper'}},'Invalid answer'],['without its name',{body:{id:1}},'Invalid answer']] as const)
upgrade(`who Kinetic's App is, ${how}: its pull request is not taken for its own until GitHub says`,async w=>{
 await sent(w,'lost',{cleared:true});
 w.items().find(i=>i.pr)!.state='closed';
 w.answers.set('GET /app',answer);
 await w.restart();
 expect(w.answers.size).toBe(0);
 expect(w.row().pull_url).toBeNull();
 await reopen(w);
 w.answers.set('GET /app',answer);
 await blocked(w,text);
 expect(w.told()).toEqual([]);
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.draft()).toMatchObject({state:'closed',pull_url:w.gh.pulls[0]!.html_url});
});

upgrade('its branch gone, a pull request a person put the line on, and the branch back right after the list: refused; gone again, recorded on the person\'s word',async w=>{
 await sent(w,'unanswered');
 await w.restart();
 await reopen(w);
 const head=w.head()!,i=byHand(w,'closed');
 i.body=marker(w.task);
 await blocked(w,'not opened by Kinetic\'s App');
 w.gh.refs.delete(`${repo} ${w.branch}`);
 const q=w.pause(list),p=blocked(w,mayOpen());
 await q.there;w.gh.refs.set(`${repo} ${w.branch}`,head);q.go();
 await p;
 expect(w.row().pull_url).toBeNull();
 w.gh.refs.delete(`${repo} ${w.branch}`);
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.row().pull_url).toBe(`https://github.com/${repo}/pull/77`);
 expect(w.gh.pulls).toHaveLength(1);
});

upgrade('its branch gone, its patch compacted since, and the branch back after the read for the scope of a pull request a person put the line on: refused',async w=>{
 await sent(w,'unanswered');
 await w.restart();
 await reopen(w);
 w.h.db.update('draft_revision',{task:w.task},{patch:'',compacted:1});
 w.h.db.update('task',{id:w.task},{patch:'',compacted:1});
 const head=w.head()!;
 byHand(w,'closed').body=marker(w.task);
 w.gh.refs.delete(`${repo} ${w.branch}`);
 let q=w.pause(ref(w));
 const p=blocked(w,mayOpen());
 // The first look, the one for the scope, and the last.
 for(let i=0;i<2;i++){await q.there;const next=w.pause(ref(w));q.go();q=next}
 await q.there;w.gh.refs.set(`${repo} ${w.branch}`,head);q.go();
 await p;
 expect(w.row().pull_url).toBeNull();
});

upgrade('its branch gone, two pull requests that have the line: refused when people opened both; else the App\'s is recorded, and the new draft opens its own',async w=>{
 await sent(w,'lost',{cleared:true});
 const own=w.items().find(i=>i.pr)!;
 byHand(w,'closed').body=marker(w.task);
 Object.assign(own,{state:'closed',user});
 w.gh.refs.delete(`${repo} ${w.branch}`);
 await w.restart();
 await reopen(w);
 await blocked(w,'2 of them with the line');
 Object.assign(own,{user:bot});
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.row().pull_url).toBe(w.gh.pulls[0]!.html_url);
 expect(w.gh.pulls).toHaveLength(2);
});

// The operator's way (a person's with the line) is for when the App opened none: its own, the line edited out, says what became of
// the request.
for(const state of ['merged','closed'] as const)upgrade(`its branch gone, the App's own pull request ${state} without the line, beside a person's closed one with it: refused naming the App's, also after a restart; the line back on it, it is recorded`,async w=>{
 await sent(w,'lost',{cleared:true});
 const own=w.items().find(i=>i.pr)!,url=w.gh.pulls[0]!.html_url,body=own.body!,copy=byHand(w,'closed');
 copy.body=marker(w.task);
 Object.assign(own,{state:'closed',body:'Edited.',pr:{...own.pr!,merged:state==='merged'}});
 w.gh.refs.delete(`${repo} ${w.branch}`);
 const n=w.log.length;
 await w.restart();
 await reopen(w);
 for(let i=0;i<2;i++){
  await blocked(w,`Kinetic's App (kinetic[bot]) opened ${url} without the line`);
  // Nor while GitHub does not say who the App is.
  w.answers.set('GET /app',502);
  await blocked(w,'GitHub response 502 for /app');
  w.pass(ten+1000);
  await w.restart();
 }
 // A second person's with the line changes nothing.
 const second={...copy,number:78};
 w.items().push(second);
 await blocked(w,`Kinetic's App (kinetic[bot]) opened ${url} without the line`);
 expect(w.row().pull_url).toBeNull();
 expect(w.draft()).toMatchObject({state:'closed',pull_url:null});
 expect(events(w.h,'draft.published')).toEqual([]);
 expect(w.told()).toHaveLength(1);
 expect(w.told()[0].text).toContain(`opened ${url} without the line`);
 expect(w.writes(n)).toEqual([]);
 // Its line is back: it goes before those of people that have it too.
 own.body=body;
 if(state==='merged')await blocked(w,`${url} (merged, scope fix) already fixes ${repo}#6`);
 else expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.row().pull_url).toBe(url);
 expect(posts(w)).toBe(state==='merged'?1:2);
});

// HUB.md, Left to a person: the line goes on one that is not merged.
upgrade('its branch gone, the line put on a merged pull request: recorded, but the new draft is refused as already fixed',async w=>{
 await sent(w,'unanswered');
 await w.restart();
 await reopen(w);
 const i=byHand(w,'closed');
 Object.assign(i,{body:marker(w.task),pr:{...i.pr,merged:true}});
 w.gh.refs.delete(`${repo} ${w.branch}`);
 await blocked(w,`https://github.com/${repo}/pull/77 (merged, scope `);
});

upgrade('its commit not known, its branch gone, and a closed pull request of it without Kinetic\'s line: refused after ten minutes too, until an operator puts the line there',async w=>{
 const head=await unknown(w);
 w.gh.refs.set(`${repo} ${w.branch}`,head);
 const i=byHand(w,'closed');
 w.gh.refs.delete(`${repo} ${w.branch}`);
 w.pass(ten+1000);
 for(const body of [i.body,'',undefined]){
  Object.assign(i,{body});
  await blocked(w,'without the line');
 }
 Object.assign(i,{body:`By hand.\n\n${marker(w.task)}`});
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.draft()).toMatchObject({state:'closed',pull_url:`https://github.com/${repo}/pull/77`});
 expect(w.gh.pulls).toHaveLength(1);
});

// HUB.md, Left to a person: the old pull request stays closed, as the new draft has its own by then.
upgrade('accepted just before the operator deletes the branch, which closes it: recorded, and the new draft opens its own in the same draft_publish, once',async w=>{
 await sent(w,'unanswered');
 await w.restart();
 await reopen(w);
 w.pass(ten+1000);
 await blocked(w,'a person settles it');
 await w.accept();
 const old=w.items().find(i=>i.pr)!;
 old.state='closed';
 w.gh.refs.delete(`${repo} ${w.branch}`);
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.row().pull_url).toBe(w.gh.pulls[0]!.html_url);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 // Reopened now, the old one would be a second open one: nothing of the hub's does that.
 expect(w.items().filter(i=>i.pr&&i.state!=='closed').map(i=>i.number)).toEqual([w.gh.pulls[1]!.number]);
 expect(w.gh.pulls).toHaveLength(2);
 expect(w.gh.refs.has(`${repo} ${w.branch}`)).toBe(false);
});

// ---- What an older hub refused itself ----

for(const [how,o] of [['a patch that does not apply',{first:rev1.replace('-export const a=1;','-export const a=0;')}],['a base not proved',{}]] as const)for(const cleared of [false,true])
upgrade(`${how}, refused before any request, its error ${cleared?'cleared':'kept'}: the new draft is published at once, also after a try of its own failed`,async w=>{
 if(how==='a base not proved')w.h.db.update('task',{id:w.task},{ref:'main'});
 await w.release();
 expect(await w.publish()).toMatchObject({published:false,error:expect.stringMatching(/^(Patch rejected|Skipped \(unproven-base\)): /)});
 await w.close();
 w.legacy(cleared);
 const n=w.log.length;
 await w.restart();
 expect(w.log.slice(n)).not.toContain(list);
 await reopen(w);
 w.answers.set(`POST /repos/${repo}/git/refs`,502);
 expect(await w.publish()).toMatchObject({published:false});
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.log.slice(n)).not.toContain(ref(w));
 expect(w.gh.pulls).toHaveLength(1);
},o);

upgrade('a 422 this hub recorded lets the new draft out at once, its branch still there',async w=>{
 await sent(w,422,{recorded:true});
 await w.restart();
 await reopen(w);
 expect(await w.publish()).toMatchObject({published:true,revision:1});
 expect(w.gh.pulls).toHaveLength(1);
});

// ---- Earlier revisions ----

// Revision 1's request answered so, then revision 2, which an older hub made the draft's publication without a look at the first.
async function taken(w:World,answer:'lost'|'unanswered',two:'refused'|'published'){
 await w.release();
 w.answers.set(w.pulls,answer);
 await w.publish();
 await w.hold();
 w.h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Docs too'});
 w.task2=await w.finish('Docs too.',rev2);
 await w.finish(approve);
 await w.release();
 expect(posts(w)).toBe(1);
 w.legacy();
 const id=w.draft().id;
 w.h.db.update('draft',{id},{pull_task:w.task2});
 w.add('draft.publishing',`${repo}#6`,{repo,number:6,draft:id,revision:2,task:w.task2,why:'Reviewed.',by:{}});
 if(two==='refused'){
  w.h.db.update('task',{id:w.task2},{publish_error:'Skipped (unproven-base): x',publish_tries:5});
  w.add('task.publish_skipped',w.task2,{reason:'unproven-base',detail:'x'});
  w.add('action.draft_publish',`${repo}#6`,{repo,number:6,revision:2,published:false});
 }else{
  const url=`https://github.com/${repo}/pull/88`;
  w.items().push({number:88,title:'Two',body:'Fixes #6.',labels:[],user:bot,state:'closed',pr:{head:'d'.repeat(40),headRef:`kinetic/task-${w.task2}`,base:'main',mergeableState:'clean'}});
  w.h.db.update('task',{id:w.task2},{pull_url:url,closed_at:Date.now()});
  w.h.db.update('draft',{id},{state:'published',pull_url:url,published_rev:2,pushed_sha:'d'.repeat(40)});
 }
 await w.close();
}

for(const fails of [false,true])upgrade(`revision 1 accepted with its answer lost, revision 2 refused by the older hub itself, the first look ${fails?'answered 502':'answered'}: revision 1's is recorded as its own`,async w=>{
 await taken(w,'lost','refused');
 const n=w.log.length;
 if(fails)w.answers.set(list,502);
 await w.restart();
 await reopen(w);
 await adopted(w,n);
 expect(w.row(w.task2)).toMatchObject({pull_url:null});
});

upgrade('revision 1 not answered, revision 2 refused by the older hub itself: refused until its branch is gone; accepted before, adopted',async w=>{
 await taken(w,'unanswered','refused');
 await w.restart();
 await reopen(w);
 w.pass(ten+1000);
 await w.restart();
 w.pass(ten+1000);
 await blocked(w,`(task ${w.task}, ${w.branch})`);
 expect(w.told()).toEqual([expect.objectContaining({revision:1})]);
 await w.accept();
 await adopted(w,w.log.length);
});

upgrade('both revisions\' requests accepted with their answers lost: each is its own task\'s, and the new draft is refused naming both',async w=>{
 await taken(w,'lost','refused');
 for(const type of ['task.publish_skipped','action.draft_publish'])w.h.db.delete('event',{type,subject:type==='task.publish_skipped'?String(w.task2):`${repo}#6`});
 w.items().push({number:88,title:'Two',body:`Fixes #6.\n\n${marker(w.task2)}`,labels:[],user:bot,pr:{head:'d'.repeat(40),headRef:`kinetic/task-${w.task2}`,base:'main',mergeableState:'clean'}});
 await w.restart();
 const url=w.gh.pulls[0]!.html_url,two=`https://github.com/${repo}/pull/88`,d=w.draft();
 expect([w.row().pull_url,w.row(w.task2).pull_url]).toEqual([url,two]);
 expect([`${w.task} ${url} 1`,`${w.task2} ${two} 2`]).toContain(`${d.pull_task} ${d.pull_url} ${d.published_rev}`);
 expect(events(w.h,'draft.published')).toHaveLength(1);
 await reopen(w);
 for(const u of [url,two])await blocked(w,`${u} (open, scope fix) already fixes ${repo}#6`);
});

upgrade('revision 1 accepted with its answer lost, revision 2\'s own pull request closed: revision 1\'s is found, and the draft keeps revision 2\'s',async w=>{
 await taken(w,'lost','published');
 const n=w.log.length,was=w.draft();
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.row().pull_url).toBe(w.gh.pulls[0]!.html_url);
 expect(w.draft()).toEqual(was);
 await reopen(w);
 await blocked(w,`${w.gh.pulls[0]!.html_url} (open, scope fix) already fixes ${repo}#6`);
});

upgrade('a revision this hub let another replace once GitHub had none of it is not looked at again',async w=>{
 await w.release();
 w.answers.set(w.pulls,502);
 await w.publish();
 await w.hold();
 w.h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Docs too'});
 await w.finish('Docs too.',rev2);
 await w.finish(approve);
 w.gh.refs.delete(`${repo} ${w.branch}`);
 await w.release();
 expect(await w.publish()).toMatchObject({published:true,revision:2});
 const n=w.gh.pulls[0]!.number;
 w.items().find(i=>i.number===n)!.state='closed';
 await w.h.webhook('pull_request',w.gh.payload('closed',repo,n));
 expect(w.draft().state).toBe('closed');
 const from=w.log.length;
 await w.restart();
 await w.connect();
 const t=await w.again();
 expect(await w.publish()).toMatchObject({published:true,task:String(t)});
 expect(w.log.slice(from)).not.toContain(ref(w));
});

// ---- A new draft's publication an older hub started ----

// The new draft of task t, whose publication an older hub started and which failed before its request.
function started(w:World,t:number){
 const d=w.h.db.get<{id:number}>('draft',{state:'open'})!;
 w.h.db.update('draft',{id:d.id},{pull_task:t});
 w.h.db.update('task',{id:t},{publish_error:`GitHub response 502 for /repos/${repo}/git/refs`,publish_tries:1});
 w.add('draft.publishing',`${repo}#6`,{repo,number:6,draft:d.id,revision:1,task:t,why:'Reviewed.',by:{}});
 w.add('task.publish_failed',t,{error:`GitHub response 502 for /repos/${repo}/git/refs`,tries:1});
}
upgrade('a start goes on with the new draft\'s publication only once the closed one\'s request is settled, and by itself then',async w=>{
 await sent(w,'unanswered',{cleared:true});
 const t=await reopen(w);
 started(w,t);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.row(t)).toMatchObject({pull_url:null,publish_error:expect.stringContaining('it is not known whether GitHub has the pull request of an earlier draft')});
 expect((await w.republish(t)).published).toBe(false);
 expect(w.writes(n)).toEqual([]);
 w.gh.refs.delete(`${repo} ${w.branch}`);
 await w.restart();
 expect(w.row(t).pull_url).toBe(w.gh.pulls[0]!.html_url);
 expect(posts(w)).toBe(2);
 expect(w.gh.pulls).toHaveLength(1);
});

// Pull request 88 on the new draft's branch, as the older hub's lost request left it: a commit on the base with this tree.
function lostPull(w:World,t:number,tree:string){
 const at=w.gh.refs.get(`${repo} main`)!;
 w.gh.commits.set('d'.repeat(40),{tree,parents:[at],message:'Fix #6'});
 w.items().push({number:88,title:'Fix #6',body:'Fixes #6.',labels:[],user:bot,pr:{head:'d'.repeat(40),headRef:`kinetic/task-${t}`,base:'main',mergeableState:'clean'}});
}
upgrade('a start records the new draft\'s own lost pull request while the closed one\'s request is not settled',async w=>{
 await sent(w,502,{cleared:true});
 const t=await reopen(w);
 started(w,t);
 const url=`https://github.com/${repo}/pull/88`;
 // The reviewed patch, as the closed draft's commit has it too.
 lostPull(w,t,w.gh.commits.get(w.head()!)!.tree);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.row(t)).toMatchObject({pull_url:url,publish_error:null});
});

upgrade('a start does not take a pull request of the new draft whose commit is empty for its lost one (#272)',async w=>{
 await sent(w,502,{cleared:true});
 const t=await reopen(w);
 started(w,t);
 lostPull(w,t,w.gh.commits.get(w.gh.refs.get(`${repo} main`)!)!.tree);
 const n=w.log.length,made=posts(w);
 for(let i=0;i<2;i++){
  await w.restart();
  expect(w.row(t)).toMatchObject({pull_url:null,publish_error:expect.stringContaining('not the reviewed patch on its base')});
  expect((await ask(w.publish())).a?.published??false).toBe(false);
 }
 expect(w.writes(n)).toEqual([]);
 expect(posts(w)).toBe(made);
 expect(w.h.db.get<Row>('draft',{state:'open'})).toMatchObject({pull_task:t,pull_url:null,published_rev:null});
 // Nor is the closed draft's request settled by it.
 expect(w.row().pull_url).toBeNull();
 expect(events(w.h,'task.proposal_refused').filter(e=>e.settled)).toEqual([]);
});

for(const s of ['closes','holds'] as const)upgrade(`${stops[s]} while the new draft's publication reads what the closed one had sent: a stop, with no write and no failure`,async w=>{
 await sent(w,'unanswered',{cleared:true});
 const t=await reopen(w);
 started(w,t);
 w.h.db.update('task',{id:t},{publish_error:null,publish_tries:0});
 const n=w.log.length,failed=events(w.h,'task.publish_failed').length,q=w.pause(ref(w)),asked=ask(w.republish(t));
 await q.there;
 await stop(w,s);
 q.go();
 expect((await asked).e).toContain(refusal(s));
 expect(w.writes(n)).toEqual([]);
 expect(events(w.h,'task.publish_failed')).toHaveLength(failed);
 expect(w.row(t)).toMatchObject({publish_tries:0,publish_error:null});
 if(s==='holds')return;
 // The draft after it waits for the oldest one's request too, and gets its pull request once accepted.
 await w.issue('reopened');
 await w.again();
 await blocked(w,`(task ${w.task}, ${w.branch})`);
 expect(w.writes(n)).toEqual([]);
 await w.accept();
 // What the older hub had sent for the second one is not known either: no commit, no branch.
 await blocked(w,`(task ${t}, kinetic/task-${t})`);
 expect(w.row().pull_url).toBe(w.gh.pulls[0]!.html_url);
 w.pass(ten+1000);
 await adopted(w,n);
});

// Its own draft is a closed one then: a try that waited for the tries of every closed draft would wait for itself (#268).
run('the issue closed while a first publication looks for its own pull request: it does not wait for itself, and is refused',async w=>{
 await w.release();
 const q=w.pause(list),asked=ask(w.publish()),n=w.writes().length;
 await q.there;
 await w.close();
 q.go();
 expect((await Promise.race([asked,Bun.sleep(5000).then(()=>({e:'still waiting'}))])).e).toContain(refusal('closes'));
 expect(w.writes()).toHaveLength(n);
},{},20_000);

// ---- An older hub's consolidation ----

for(const cleared of [false,true])upgrade(`a consolidation's pull request, its error ${cleared?'cleared':'kept'}, is recorded and closes none it was to replace`,async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 await w.publish([12]);
 await w.close();
 w.legacy(cleared);
 const n=w.log.length;
 w.answers.set(list,502);
 await w.restart();
 await reopen(w);
 await ask(w.publish());
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'closed',pull_url:w.gh.pulls[0]!.html_url,published_rev:1});
 expect(w.items().find(i=>i.number===12)!.state??'open').toBe('open');
 expect(w.gh.comments.get(`${repo}#12`)??[]).toEqual([]);
 expect(posts(w)).toBe(1);
},{sources:[12]});

// ---- Its pull request found already merged (#283) ----

// The hub's own records order the merge and the issue's reopen, by sequence: its earliest of the merge (the webhook's item.closed,
// else the result.merged the recovery writes) against the reopen's. GitHub's dates never do, and nothing is waived by itself.
const merged=(name:string,f:(w:World)=>Promise<void>)=>test(`a closed draft's lost pull request found merged (#283): ${name}`,async()=>{
 const w=await world({delays:[60_000]});
 try{await f(w)}finally{await w.h.stop()}
},60_000);
const url=(w:World)=>w.gh.pulls[0]!.html_url,own=(w:World)=>w.items().find(i=>i.number===w.gh.pulls[0]!.number)!;
// A webhook of its pull request, as GitHub has it now, or at another time (at: its updated_at).
const tell=async(w:World,action='closed',at?:string)=>{
 const i=own(w),was=i.pr!.updatedAt;
 i.pr!.updatedAt=at??was;
 expect((await w.h.webhook('pull_request',w.gh.payload(action,repo,i.number,{sender:user}))).ok).toBe(true);
 i.pr!.updatedAt=was;
};
const merge=async(w:World,told=true)=>{const i=own(w);i.state='closed';i.pr!.merged=true;if(told)await tell(w)};
const lost=async(w:World)=>{await w.release();w.answers.set(w.pulls,'lost');await w.publish();expect(w.row().pull_url).toBeNull()};
const results=(w:World)=>events(w.h,'result.merged').filter(e=>e.task===String(w.task));
const told=(w:World)=>events(w.h,'item.closed').filter(e=>e.kind==='pr'&&e.merged===true);
const state=(w:World)=>w.h.db.get<{merged_at:number|null,closed_at:number|null,pull_url:string|null}>('task',{id:w.task},{cols:['merged_at','closed_at','pull_url']})!;
const waivers=(w:World)=>w.h.db.count('event',{type:oneOf(['draft.waived','action.draft_waive'])});
const waive=(w:World,pull_url=url(w))=>{
 const operator=createToken(w.h.db,`boss-${Math.random()}`,Date.now(),'operator');
 return w.h.tool(operator,'draft_waive',{task:String(w.task),pull_url,why:'Reopened for what it did not do.'});
};
const fixed=(w:World)=>blocked(w,`${url(w)} (merged, scope fix) already fixes ${repo}#6`);
// Refused, nothing written.
const unwaived=async(w:World,text:string)=>{const n=waivers(w);await expect(waive(w)).rejects.toThrow(text);expect(waivers(w)).toBe(n)};
// Blocked until an operator waives it; then one new pull request opens, also after another start.
async function once(w:World,t:number,evidence:number){
 const n=waivers(w);
 await fixed(w);
 expect(waivers(w)).toBe(n);
 const got=await waive(w);
 expect(got.merged.seq).toBe(evidence);
 expect(got.reopened.seq).toBeGreaterThan(evidence);
 expect(got.merged.at).toBeLessThanOrEqual(got.merged.ts);
 await unwaived(w,'already has a waiver');
 // The merge told again changes nothing, nor does a start.
 const was=state(w);
 await tell(w);
 await w.restart();
 expect(state(w)).toEqual(was);
 expect(results(w)).toHaveLength(1);
 expect(await w.publish()).toMatchObject({published:true,kind:'pull_request',task:String(t)});
 await w.restart();
 expect(w.gh.pulls).toHaveLength(2);
 expect(posts(w)).toBe(2);
 expect(results(w)).toHaveLength(1);
}
const again=async(w:World)=>{await w.connect();return w.again()};

for(const by of ['a start before the reopen','a start after the reopen','the new draft\'s publication'] as const)for(const changed of [false,true])
merged(`told by its webhook before the reopen, recovered by ${by}${changed?', its head changed since':''}: an operator can waive it`,async w=>{
 // Before the hub was there and long after: neither date counts.
 w.dated(changed?'2001-01-01T00:00:00Z':'2099-01-01T00:00:00Z');
 await lost(w);
 const sent=w.head()!;
 if(changed){
  w.gh.commits.set('b'.repeat(40),{tree:w.gh.commits.get(sent)!.tree,parents:[sent],message:'More'});
  own(w).pr!.head='b'.repeat(40);
 }
 await merge(w);
 await w.close();
 if(by==='a start before the reopen')await w.restart();
 await w.issue('reopened');
 if(by==='a start after the reopen')await w.restart();
 const t=await again(w);
 await fixed(w);
 expect(w.draft()).toMatchObject({state:'closed',pull_url:url(w),pushed_sha:sent});
 expect(results(w)).toEqual([expect.objectContaining({repo,number:own(w).number,url:url(w),item:6,item_kind:'issue',base:'main',found:true})]);
 expect(told(w)).toHaveLength(1);
 await once(w,t,told(w)[0]!.seq);
});

merged('the reopen recorded before its webhook: refused, whatever GitHub dates say',async w=>{
 w.dated('2001-01-01T00:00:00Z');
 await lost(w);
 await w.bounce();
 await merge(w);
 await w.again();
 await fixed(w);
 await unwaived(w,'its latest reopen came before the merge');
 await w.restart();
 await unwaived(w,'its latest reopen came before the merge');
 expect(results(w)).toHaveLength(1);
});

for(const by of ['a start','the new draft\'s publication'] as const)
merged(`its webhook missed, the reopen recorded before ${by} found it: the order is not known, also once the webhook comes; closed and reopened again, an operator can waive it`,async w=>{
 w.dated('2001-01-01T00:00:00Z');
 await lost(w);
 await merge(w,false);
 await w.bounce();
 if(by==='a start')await w.restart();
 await again(w);
 await fixed(w);
 const unknown=async()=>{
  await unwaived(w,'which came first is not known');
  await unwaived(w,`close and reopen ${repo}#6`);
 };
 await unknown();
 await tell(w);
 expect(results(w)).toHaveLength(1);
 await unknown();
 await w.bounce();
 const t=await w.again();
 await once(w,t,results(w)[0]!.seq);
});

merged('its webhook missed, recovered, then reopened: an operator can waive it, and the webhook coming late keeps the waiver and tells nothing twice',async w=>{
 await lost(w);
 await merge(w,false);
 await w.close();
 await w.restart();
 expect(results(w)).toEqual([expect.objectContaining({found:true})]);
 expect(told(w)).toEqual([]);
 await w.issue('reopened');
 const t=await again(w);
 await once(w,t,results(w)[0]!.seq);
 expect(told(w).length).toBeGreaterThan(0);
});

// What GitHub's list may say of a merge that nothing else told: no evidence, and not closed unmerged either.
const odd:[string,Record<string,unknown>][]=[['a date that is none',{merged_at:'yesterday'}],['a date of another kind',{merged_at:1764633600}],['no date, but merged',{merged_at:null,merged:true}],
 ['a date, but not merged',{merged:false}],['a date, but open',{state:'open'}],['a date, but no state',{state:null}],['another pull request\'s URL',{html_url:`https://github.com/${repo}/pull/77`}],
 ['another repository\'s URL',{html_url:'https://github.com/octo/other/pull/1000'}],
 // A day there is none of, which Date.parse takes for one in March.
 ['a day that is none',{merged_at:'2026-02-31T00:00:00Z'}],['an hour that is none',{merged_at:'2026-12-02T24:00:00Z'}],
 // Only null says it is not merged.
 ['closed, and nothing of a merge',{merged_at:undefined}],['open, and nothing of a merge',{merged_at:undefined,state:'open'}],
 ...['',false,0].map((merged_at):[string,Record<string,unknown>]=>[`closed, and ${JSON.stringify(merged_at)} for a date`,{merged_at}]),['no date and no state',{merged_at:null,state:undefined}]];
const says=(w:World,o:Record<string,unknown>)=>{
 const i=own(w);
 w.answers.set(list,{body:[{number:i.number,title:i.title,body:i.body,user:i.user,state:'closed',merged_at:'2026-12-02T00:00:00Z',html_url:url(w),head:{ref:i.pr!.headRef,sha:i.pr!.head},base:{ref:'main'},...o}]});
};
for(const [how,o] of odd)merged(`its webhook missed, the list says ${how}: not known, so nothing is recorded and the new draft is refused until GitHub says it plainly`,async w=>{
 await lost(w);
 await merge(w,false);
 await w.close();
 says(w,o);
 await w.restart();
 expect(w.answers.size).toBe(0);
 await w.issue('reopened');
 const t=await again(w);
 says(w,o);
 await blocked(w,'it is not known whether GitHub has the pull request of an earlier draft');
 expect(state(w)).toEqual({merged_at:null,closed_at:null,pull_url:null});
 expect(results(w)).toEqual([]);
 await unwaived(w,'has no pull request');
 await fixed(w);
 await unwaived(w,'which came first is not known');
 await w.bounce();
 await once(w,await w.again(),results(w)[0]!.seq);
 expect(w.row(t).pull_url).toBeNull();
});

// An entry that names another pull request than its own says nothing of either, in any state, whatever the hub was told of its merge.
const elsewhere:[string,Record<string,unknown>][]=[['another pull request\'s URL',{html_url:`https://github.com/${repo}/pull/77`}],['another repository\'s URL',{html_url:'https://github.com/octo/other/pull/1000'}],
 ['a URL that is none',{html_url:'pull 1000'}],['another number',{number:77}],['no number',{number:undefined}]];
for(const [how,o] of elsewhere)for(const [as,s] of [['closed',{merged_at:null}],['open',{merged_at:null,state:'open'}],['merged',{}]] as [string,Record<string,unknown>][])for(const knew of [true,false])
merged(`its webhook ${knew?'told':'missed'}, the list has it ${as} with ${how}: not known, neither recorded nor another opened, until GitHub says it plainly`,async w=>{
 await lost(w);
 await merge(w,knew);
 await w.close();
 says(w,{...s,...o});
 await w.restart();
 expect(w.answers.size).toBe(0);
 await w.issue('reopened');
 const t=await again(w);
 says(w,{...s,...o});
 await blocked(w,'it is not known whether GitHub has the pull request of an earlier draft');
 expect(state(w)).toEqual({merged_at:null,closed_at:null,pull_url:null});
 expect(w.draft()).toMatchObject({state:'closed',pull_url:null});
 expect(w.row(t).pull_url).toBeNull();
 expect(results(w)).toEqual([]);
 expect(told(w)).toHaveLength(knew?1:0);
 expect(w.gh.pulls).toHaveLength(1);
 await fixed(w);
 if(knew)return once(w,t,told(w)[0]!.seq);
 await unwaived(w,'which came first is not known');
 await w.bounce();
 await once(w,await w.again(),results(w)[0]!.seq);
});

for(const [how,o] of [['another pull request\'s URL',{html_url:`https://github.com/${repo}/pull/77`,merged_at:null}],['nothing of a merge',{merged_at:undefined}]] as [string,Record<string,unknown>][])
merged(`the list goes on saying ${how}: the lead is told once, after ten minutes, and one it says plainly later is recorded`,async w=>{
 await lost(w);
 await merge(w,false);
 await w.bounce();
 await w.again();
 const look=async()=>{says(w,o);await blocked(w,'GitHub\'s list contradicts itself on its pull request')};
 await look();
 expect(w.told()).toEqual([]);
 for(let i=0;i<3;i++){
  w.pass(ten+1000);
  await look();
  says(w,o);
  await w.restart();
  expect(w.answers.size).toBe(0);
 }
 expect(w.told()).toEqual([expect.objectContaining({mentions:['lead'],revision:1,draft:w.draft().id})]);
 for(const text of [`${w.branch} at ${w.head()})`,'GitHub\'s list contradicts itself on its pull request','delete nothing','@lead'])expect(w.told()[0].text).toContain(text);
 expect(state(w)).toEqual({merged_at:null,closed_at:null,pull_url:null});
 expect(results(w)).toEqual([]);
 expect(posts(w)).toBe(1);
 await fixed(w);
 expect(results(w)).toHaveLength(1);
});

merged('its result.merged on record already: the recovery writes no second one',async w=>{
 await lost(w);
 await merge(w,false);
 await w.close();
 w.add('result.merged',w.task,{task:String(w.task),repo,number:own(w).number,url:url(w)});
 await w.restart();
 expect(state(w)).toEqual({merged_at:expect.any(Number),closed_at:null,pull_url:url(w)});
 expect(results(w)).toHaveLength(1);
});

for(const [how,o] of [['closed without a date',{merged_at:null}],['open, as it was before',{merged_at:null,state:'open'}],['a date that is none',{merged_at:'yesterday'}]] as [string,Record<string,unknown>][])
for(const when of ['before','during'] as const)merged(`its webhook came ${when} the look and the list says ${how}: recorded merged, and no second pull request without a waiver`,async w=>{
 await lost(w);
 if(when==='before')await merge(w);
 await w.close();
 if(when==='during'){
  // The list is read before the webhook comes.
  await w.issue('reopened');
  const t=await w.again(),q=w.pause(`GET /repos/${repo}/pulls`),asked=ask(w.publish());
  says(w,o);
  await q.there;
  await merge(w);
  q.go();
  expect((await asked).e).toContain('(merged, scope fix)');
  expect(state(w)).toMatchObject({merged_at:expect.any(Number),closed_at:null});
  await unwaived(w,'its latest reopen came before the merge');
  expect(w.row(t).pull_url).toBeNull();
  expect(w.gh.pulls).toHaveLength(1);
  return;
 }
 says(w,o);
 await w.restart();
 expect(w.answers.size).toBe(0);
 expect(state(w)).toEqual({merged_at:expect.any(Number),closed_at:null,pull_url:url(w)});
 await w.issue('reopened');
 await once(w,await again(w),told(w)[0]!.seq);
});

merged('recorded closed from a list older than the merge, its webhook then says merged: merged, and it blocks',async w=>{
 await lost(w);
 await merge(w,false);
 await w.close();
 says(w,{merged_at:null});
 await w.restart();
 expect(state(w)).toEqual({merged_at:null,closed_at:expect.any(Number),pull_url:url(w)});
 expect(results(w)).toEqual([]);
 await tell(w);
 expect(state(w)).toEqual({merged_at:expect.any(Number),closed_at:null,pull_url:url(w)});
 await w.issue('reopened');
 await once(w,await again(w),told(w)[0]!.seq);
});

merged('a webhook of an earlier closing that comes after the recovery does not make it closed unmerged',async w=>{
 await lost(w);
 await merge(w,false);
 await w.close();
 await w.restart();
 const was=state(w);
 own(w).pr!.merged=false;
 await tell(w,'closed','2026-12-01T00:00:00Z');
 own(w).pr!.merged=true;
 expect(state(w)).toEqual(was);
 expect(events(w.h,'result.closed')).toEqual([]);
 await tell(w,'closed','2026-12-02T00:00:00Z');
 expect(results(w)).toHaveLength(1);
 await w.issue('reopened');
 await once(w,await again(w),results(w)[0]!.seq);
});

merged('another pull request\'s merge is no evidence, and draft_waive takes its own URL only',async w=>{
 await lost(w);
 // Neither another pull request's webhook nor a result of the task that names another.
 const other={...own(w),number:77,title:'Another',body:'Else.',state:'closed' as const,pr:{head:'c'.repeat(40),headRef:'other',base:'main',merged:true}};
 w.items().push(other);
 await w.h.webhook('pull_request',w.gh.payload('closed',repo,77,{sender:user}));
 w.add('result.merged',w.task,{task:String(w.task),repo,number:77,url:`https://github.com/${repo}/pull/77`});
 await merge(w,false);
 await w.bounce();
 await w.again();
 await fixed(w);
 await unwaived(w,'which came first is not known');
 await expect(waive(w,`https://github.com/${repo}/pull/77`)).rejects.toThrow(`is ${url(w)}, not`);
 expect(results(w).filter(e=>e.url===url(w))).toHaveLength(1);
 expect(waivers(w)).toBe(0);
});

// An older hub recorded the merge it found on the task, and no event.
for(const told of [true,false])merged(`recovered by an older hub, which wrote no result.merged, ${told?'its webhook told: an operator can waive it':'its webhook missed: refused with the way on, which works'}`,async w=>{
 await lost(w);
 await merge(w,told);
 await w.close();
 await w.restart();
 w.h.db.delete('event',{type:'result.merged'});
 await w.issue('reopened');
 let t=await again(w);
 if(told){
  await fixed(w);
  await waive(w);
  await w.restart();
  expect(results(w)).toEqual([]);
  expect(await w.publish()).toMatchObject({published:true,task:String(t)});
  expect(w.gh.pulls).toHaveLength(2);
  return;
 }
 await unwaived(w,'no record of');
 await unwaived(w,'redeliver');
 await unwaived(w,'open a new issue for what is still to do');
 const was=state(w);
 await tell(w);
 expect(state(w)).toEqual(was);
 await unwaived(w,'its latest reopen came before the merge');
 await w.bounce();
 t=await w.again();
 await once(w,t,events(w.h,'item.closed').find(e=>e.kind==='pr')!.seq);
});

// The hub knows it merged from another webhook of it only (its label), the merge's own missed.
for(const plain of [true,false])merged(`another webhook said it is merged, its own missed, and the list says ${plain?'so too':'closed without a date'}: recorded merged, ${plain?'found':'with no evidence until its own comes'}`,async w=>{
 await lost(w);
 await merge(w,false);
 await tell(w,'labeled');
 await w.close();
 if(!plain)says(w,{merged_at:null});
 await w.restart();
 expect(state(w)).toEqual({merged_at:expect.any(Number),closed_at:null,pull_url:url(w)});
 expect(results(w)).toHaveLength(plain?1:0);
 await w.issue('reopened');
 let t=await again(w);
 await fixed(w);
 if(!plain){
  await unwaived(w,'no record of');
  await tell(w);
  expect(results(w)).toHaveLength(1);
  await unwaived(w,'its latest reopen came before the merge');
  await w.bounce();
  t=await w.again();
 }
 await once(w,t,plain?results(w)[0]!.seq:told(w)[0]!.seq);
});
};
