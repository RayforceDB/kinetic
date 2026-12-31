import {expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {outputOf,scopeAt,type Revision} from './drafts';
import {Rdb} from './rdb';
import {TABLES} from './tables';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub,type Test} from './testing';

// In parts, beside each other: publish-correction-1.test.ts and on (testing.ts, part).
export default (test:Test)=>{
// A writer that starts on a draft, or finishes a newer revision, while a revision of it is being published (#259): from then on
// nothing more is written for it, whatever GitHub call the publication was at, the wait for the installation's token included.
// A write already sent keeps the answer it gets, what an earlier try left on GitHub is recorded without a write, no try is
// counted for the stop, and the writer's end resumes what is still ready, once. All on the fake GitHub.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!'),rev3=rev1+diff('README.md','# Project','# Project?');
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(2)}};
// Until c holds, at most 10 s: a loaded machine's late timer does not fail the test.
const until=async(h:StartedHub,c:()=>boolean)=>{for(const end=Date.now()+10_000;!c()&&Date.now()<end;)await Bun.sleep(20);await settle(h);expect(c()).toBe(true)};
type Answer=number|'lost';

// Issue #6's draft, revision 1 approved and held. tokens: each GitHub call first asks for a new installation token.
async function world(o:{delays?:number[],autopublish?:boolean,output?:string,scope?:'partial'|'fix'}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main',files:{'src/a.ts':'export const a=0;\n','README.md':'# Project\n'}});
 gh.push(repo,'main',{'src/a.ts':'export const a=1;\n'});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 // log: each call as it is sent. sent, messages: the file contents and commit messages written to GitHub. answers: what GitHub says instead, by "METHOD /path". barrier: the one call that waits.
 const log:string[]=[],answers=new Map<string,Answer>(),sent:string[]=[],messages:string[]=[];
 let barrier:{is:(call:string)=>boolean,reached:(call:string)=>void,wait:Promise<void>}|null=null,tokens=false;
 const fetch=(async(input:string,init:RequestInit={})=>{
  const call=`${init.method??'GET'} ${new URL(input).pathname}`;
  log.push(call);
  if(call===`POST /repos/${repo}/git/blobs`)sent.push(JSON.parse(String(init.body)).content);
  if(call===`POST /repos/${repo}/git/commits`)messages.push(JSON.parse(String(init.body)).message);
  const b=barrier;
  if(b?.is(call)){barrier=null;b.reached(call);await b.wait}
  const a=answers.get(call);
  answers.delete(call);
  if(a==='lost'){await gh.fetch(input,init);throw Error('connection reset')}
  if(a)return Response.json({message:'Server Error'},{status:a});
  // The list of a branch's pull requests with what GitHub says of each, past the fake's number and link.
  if(call===`GET /repos/${repo}/pulls`)return Response.json(((await (await gh.fetch(input,init)).json()) as {number:number}[]).map(p=>{const x=gh.pulls.find(y=>y.number===p.number);return x?{...p,title:x.title,body:x.body,head:{sha:gh.refs.get(`${repo} ${x.head}`)}}:p}));
  if(tokens&&call.endsWith('/access_tokens'))return Response.json({token:'ghs_9',expires_at:new Date(Date.now()+1000).toISOString()},{status:201});
  return gh.fetch(input,init);
 }) as typeof globalThis.fetch;
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish??false,prStatus:{delayMs:0},publish:{delays:o.delays??[]},...db?{db}:{}});
 let h=await start(),c:BusClient;
 const node=h.pairNode({login:'alice',id:7});
 const connect=async()=>{c=await h.connect(node);await c.request('ready',{agents:1,projects:'all',drafts:true})};
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 await connect();
 const finish=async(output:string,patch='')=>{
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
  return Number(a.task);
 };
 await give(h,repo,6,'fix');
 if(o.scope)h.hub.coord.setContext(h.hub.coord.liveTasks(repo,6)[0]!.id,undefined,o.scope);
 const task=await finish(o.output??'Fixed.',rev1);
 await settle(h);
 await h.tool(lead,'draft_hold',{repo,number:6,why:'Not yet.'});
 await finish(approve);
 await settle(h);
 const pulls=`POST /repos/${repo}/pulls`,refs=`POST /repos/${repo}/git/refs`,branch=`kinetic/task-${task}`;
 const w={gh,log,answers,sent,messages,task,lead,finish,pulls,refs,patch:`PATCH /repos/${repo}/git/refs/heads/${branch}`,
  get h(){return h},get c(){return c},
  draft:()=>h.db.get<{id:number,state:string,pull_url:string|null,pushed_sha:string|null,pending_sha:string|null,pending_rev:number|null,published_rev:number|null}>('draft',{})!,
  row:()=>h.db.get<{publish_tries:number,publish_error:string|null,pull_url:string|null}>('task',{id:task},{cols:['publish_tries','publish_error','pull_url']})!,
  head:()=>gh.refs.get(`${repo} ${branch}`),
  writes:(n=0)=>log.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  // What the hub recorded or said of a publication that failed.
  failures:()=>[...events(h,'task.publish_failed'),...events(h,'draft.publish_failed'),...events(h,'task.publish_skipped'),...events(h,'action.autopublish').filter(e=>!e.published),
   ...events(h,'room.message').filter(e=>/could not publish|did not publish|No pull request/.test(String(e.text)))].length,
  tokens:()=>{tokens=true;h.hub.app!.renew!(9)},
  connect,
  async restart(){await h.stop();h=await start(h.db);await h.hub.start();await settle(h)},
  release:async()=>{await h.tool(lead,'draft_release',{repo,number:6});await settle(h)},
  hold:()=>h.tool(lead,'draft_hold',{repo,number:6,why:'Wait.'}),
  publish:()=>h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'}),
  republish:(force=false)=>h.tool(lead,'task_republish',{task:String(task),...force?{force}:{}}),
  // A writer starts on the draft, asking GitHub for nothing.
  writer:()=>h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Correct it'}).id,
  // The next call that is one of these (a name, or the k-th from now) waits: there tells it, go lets it through.
  pause(which:string|number){
   let reached!:(call:string)=>void,go!:()=>void,i=0;
   const there=new Promise<string>(r=>{reached=r});
   barrier={is:x=>typeof which==='number'?i++===which:x===which,reached,wait:new Promise<void>(r=>{go=r})};
   return {there,go:()=>go()};
  },
  // The published pull request as GitHub has it from now on.
  listed(){
   const p=gh.pulls[0]!;
   gh.items.get(repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:w.head()!,headRef:branch,base:'main',mergeableState:'clean'}});
  },
  // Revision 1 published, revision 2 written, approved and held.
  async published(){
   await w.release();
   if(w.draft().state!=='published')await w.publish();
   await settle(h);
   expect(w.draft()).toMatchObject({state:'published',published_rev:1});
   w.listed();
   await w.hold();
   w.writer();
   await finish('Docs too.',rev2);await settle(h);
   await finish(approve);await settle(h);
  },
 };
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Parameters<typeof world>[0]={},ms=30_000)=>test(`a writer during a publication (#259): ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
},ms);
const ask=(p:Promise<unknown>)=>p.then(a=>({a:a as Record<string,any>,e:''}),(e:Error)=>({a:null,e:e.message}));

// ---- A barrier at each GitHub call ----

type How='starts'|'finishes'|'reopened';
const hows={starts:'a writer that starts',finishes:'a writer that finishes a newer revision',reopened:'the revision\'s own writer, reopened'};
// The publication of revision n, with a barrier at its k-th call (tokens asked for included), a writer that starts or finishes a
// newer revision there, or its own reopened, and the call then let go. The call held, or null when the publication makes fewer; what came of it.
async function at(w:World,k:number,how:How,n:number){
 const from=w.log.length,q=w.pause(k),asked=ask(w.publish());
 const call=await Promise.race([q.there,asked.then(()=>null)]);
 if(call===null)return null;
 let id:number;
 if(how==='reopened'){id=w.h.db.get<{task:number}>('draft_revision',{n})!.task;w.h.hub.coord.reopen(id)}
 else id=w.writer();
 if(how==='finishes')expect(await w.finish('Corrected.',rev3)).toBe(id);
 const m=w.log.length;
 q.go();
 const {a,e}=await asked;
 await settle(w.h);
 return {call,id,a,e,from,after:w.writes(m),why:how!=='finishes'?`fix (task ${id}) is writing the next revision`:`revision ${n+1} (task ${id}) is newer`};
}
const kinds=(seen:string[])=>new Set(seen.map(c=>c.replace(/[0-9a-f]{40}/g,'SHA').replace(`/repos/${repo}`,'').replace(/kinetic\/task-\d+/,'BRANCH').replace(/\/pulls\/\d+/,'/pulls/N')));

for(const how of Object.keys(hows) as How[])for(const left of [false,true])test(`${hows[how]} at any call of a first publication${left?' whose branch exists without a pull request':''} is followed by no write (#259)`,async()=>{
 const seen:string[]=[];
 for(let k=0;;k++){
  const w=await world();
  try{
   await w.release();
   if(left){
    w.answers.set(w.pulls,502);
    expect(await w.publish()).toMatchObject({published:false});
    expect(w.head()).toBeTruthy();
   }
   w.tokens();
   const failed=w.failures(),error=w.row().publish_error;
   const r=await at(w,k,how,1);
   // Past the POST pulls, what is held is no call of the publication's any more.
   if(!r||seen.includes(w.pulls))break;
   seen.push(r.call);
   expect([r.call,r.after]).toEqual([r.call,[]]);
   if(r.call===w.pulls){
    // Sent before the writer started: its answer is recorded, for the revision it was sent for.
    expect(r.a).toMatchObject({published:true,revision:1,pull_url:w.gh.pulls[0]!.html_url});
    expect(w.draft()).toMatchObject({state:'published',published_rev:1,pull_url:w.gh.pulls[0]!.html_url});
    continue;
   }
   expect(r.e).toContain(`Revision 1 of the draft of ${repo}#6 is not published: ${r.why}. The try stopped before its next write`);
   expect(w.gh.pulls).toEqual([]);
   expect(w.draft()).toMatchObject({state:'open',pull_url:null});
   expect(events(w.h,'task.proposal_prepared')).toEqual([]);
   if(how!=='finishes')expect(w.row()).toEqual({publish_tries:0,publish_error:error,pull_url:null});
   if(how!=='finishes'||!left)expect(w.failures()).toBe(failed);
  }finally{await w.h.stop()}
 }
 const all=kinds(seen);
 for(const c of ['POST /app/installations/9/access_tokens','GET /pulls','GET /git/ref/heads/BRANCH','POST /pulls',
  ...left?[]:['GET /git/commits/SHA','GET /git/trees/SHA','GET /git/blobs/SHA','POST /git/blobs','POST /git/trees','POST /git/commits','POST /git/refs']])expect([...all]).toContain(c);
},240_000);

for(const how of Object.keys(hows) as How[])test(`${hows[how]} at any call of a later revision's push is followed by no write and leaves no pending_sha (#259)`,async()=>{
 const seen:string[]=[];
 for(let k=0;;k++){
  const w=await world();
  try{
   await w.published();
   await w.release();
   w.tokens();
   const failed=w.failures(),head=w.head()!;
   const r=await at(w,k,how,2);
   if(!r)break;
   seen.push(r.call);
   expect([r.call,r.after]).toEqual([r.call,[]]);
   if(r.call===w.patch){
    expect(r.a).toMatchObject({published:true,revision:2,sha:w.head()!});
    expect(w.head()).not.toBe(head);
    expect(w.draft()).toMatchObject({published_rev:2,pushed_sha:w.head()!,pending_sha:null});
    continue;
   }
   expect(r.e).toContain(`The draft of ${repo}#6 changed while revision 2 was written: nothing was pushed, as ${r.why}`);
   expect(w.head()).toBe(head);
   expect(w.draft()).toMatchObject({published_rev:1,pushed_sha:head,pending_sha:null,pending_rev:null});
   expect(w.failures()).toBe(failed);
  }finally{await w.h.stop()}
 }
 const all=kinds(seen);
 for(const c of ['POST /app/installations/9/access_tokens','GET /pulls/N','GET /git/ref/heads/BRANCH','GET /git/commits/SHA','GET /git/trees/SHA','GET /git/blobs/SHA','POST /git/blobs','POST /git/trees','POST /git/commits','PATCH /git/refs/heads/BRANCH'])expect([...all]).toContain(c);
},240_000);

// ---- A write already sent ----

run('a POST pulls in flight answered 502 is recorded as that failure; the timer then writes nothing and counts no try, and the writer\'s end resumes it once',async w=>{
 await w.release();
 const q=w.pause(w.pulls),asked=ask(w.publish());
 w.answers.set(w.pulls,502);
 await q.there;
 const id=w.writer();
 q.go();
 expect((await asked).a).toMatchObject({published:false,error:`GitHub response 502 for /repos/${repo}/pulls`,retrying:true});
 const row=w.row(),failed=w.failures(),n=w.log.length;
 expect(row).toMatchObject({publish_tries:1,publish_error:`GitHub response 502 for /repos/${repo}/pulls`});
 // The timer only looks for the branch's pull request.
 await until(w.h,()=>w.log.slice(n).includes(`GET /repos/${repo}/pulls`));
 expect(w.writes(n)).toEqual([]);
 expect(w.row()).toEqual(row);
 expect(w.failures()).toBe(failed);
 w.h.hub.coord.cancel(id,'Not needed.');
 await settle(w.h);
 expect(w.writes(n)).toEqual([w.pulls]);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
},{delays:[300,300,300,300]});

for(const answer of [502,'lost'] as const)run(`a ref update in flight answered with ${answer==='lost'?'nothing':answer} is recorded as that failure, its pending_sha kept`,async w=>{
 await w.published();
 await w.release();
 const q=w.pause(w.patch),asked=ask(w.publish());
 w.answers.set(w.patch,answer);
 await q.there;
 const sent=w.draft().pending_sha;
 expect(sent).toMatch(/^[0-9a-f]{40}$/);
 w.writer();
 const n=w.log.length;
 q.go();
 expect((await asked).a).toBeNull();
 expect(w.writes(n)).toEqual([]);
 expect(events(w.h,'draft.publish_failed')).toEqual([expect.objectContaining({revision:2,failure:'transient'})]);
 expect(w.draft()).toMatchObject({published_rev:1,pending_sha:sent,pending_rev:2});
});

// ---- Answers lost ----

for(const via of ['draft_publish','task_republish','task_republish with force','timer','start'] as const)run(`a pull request opened with its answer lost is recorded with a writer at work, by the ${via}, with no write`,async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 expect(await w.publish()).toMatchObject({published:false});
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.row()).toMatchObject({publish_tries:1,pull_url:null});
 const n=w.log.length;
 if(via==='timer'){w.writer();await until(w.h,()=>w.row().pull_url!==null)}
 else if(via==='start'){w.writer();await w.restart()}
 else{
  const q=w.pause(`GET /repos/${repo}/pulls`),asked=ask(via==='draft_publish'?w.publish():w.republish(via.endsWith('force')));
  await q.there;
  w.writer();
  q.go();
  expect((await asked).a).toMatchObject({published:true,pull_url:w.gh.pulls[0]!.html_url});
 }
 expect(w.writes(n)).toEqual([]);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.row()).toMatchObject({pull_url:w.gh.pulls[0]!.html_url,publish_error:null});
 expect(w.draft()).toMatchObject({state:'published',published_rev:1,pull_url:w.gh.pulls[0]!.html_url});
},{delays:via==='timer'?[300,300,300,300]:[60_000]});

run('a pull request opened with its answer lost is recorded by the start after a newer revision, with no write',async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 await w.publish();
 w.writer();
 await w.finish('Corrected.',rev2);await settle(w.h);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1,pull_url:w.gh.pulls[0]!.html_url});
 expect(events(w.h,'task.publish_skipped')).toEqual([]);
},{delays:[60_000]});

run('a pull request opened with its answer lost is recorded as soon as the writer finishes a newer revision, when no timer is left; that revision then goes on its branch',async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 await w.publish();
 w.writer();
 const n=w.log.length;
 await w.finish('Corrected.',rev2);await settle(w.h);
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
 w.listed();
 await w.finish(approve);await settle(w.h);
 expect(await w.publish()).toMatchObject({published:true,revision:2,kind:'commit'});
 expect(w.gh.pulls).toHaveLength(1);
});

for(const via of ['draft_publish','start'] as const)run(`a ref update with its answer lost is recorded with a writer at work, by the ${via}, with no write`,async w=>{
 await w.published();
 await w.release();
 w.answers.set(w.patch,'lost');
 expect((await ask(w.publish())).a).toBeNull();
 const sent=w.draft().pending_sha!;
 expect(w.head()).toBe(sent);
 const n=w.log.length;
 if(via==='start'){w.writer();await w.restart()}
 else{
  const q=w.pause(`GET /repos/${repo}/pulls/${w.gh.pulls[0]!.number}`),asked=ask(w.publish());
  await q.there;
  w.writer();
  q.go();
  expect((await asked).a).toMatchObject({published:true,sha:sent});
 }
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({published_rev:2,pushed_sha:sent,pending_sha:null});
 expect(events(w.h,'draft.published').filter(e=>e.revision===2)).toHaveLength(1);
});

// ---- Refusals ----

run('draft_publish and task_republish, also with force, are refused naming the live writer, then the newer revision, with tries, error and timer kept',async w=>{
 await w.release();
 w.answers.set(w.pulls,502);
 await w.publish();
 const row=w.row(),failed=w.failures(),id=w.writer(),n=w.log.length;
 for(const f of [()=>w.publish(),()=>w.republish(),()=>w.republish(true)])
  expect((await ask(f())).e).toContain(`fix (task ${id}) is writing the next revision`);
 expect(w.row()).toEqual(row);
 await w.finish('Corrected.',rev2);await settle(w.h);
 for(const force of [false,true])expect((await ask(w.republish(force))).e).toBe(`Revision 1 of the draft of ${repo}#6 is not published: revision 2 (task ${id}) is newer. Nothing was written`);
 expect(w.row()).toEqual(row);
 expect(w.failures()).toBe(failed);
 expect(events(w.h,'task.republish')).toEqual([]);
 expect(w.writes(n)).toEqual([]);
},{delays:[60_000]});

// ---- The writer's end ----

const ends={
 cancelled:async(w:World,id:number)=>w.h.hub.coord.cancel(id,'Not needed.'),
 // Its last of three failures.
 abandoned:async(w:World,id:number)=>{const a=await w.c.next('task.assign');w.h.db.update('task',{id},{failures:2});await w.c.request('task.fail',{task:a.task,attempt:a.attempt,reason:'crashed'});expect(w.h.hub.coord.task(id)!.state).toBe('abandoned')},
 'finished without a change':async(w:World)=>{await w.finish('Nothing to correct.')},
};
for(const [how,end] of Object.entries(ends))for(const stage of ['nothing','a branch','a later revision'] as const)run(`autopublish stopped with ${stage==='nothing'?'nothing written':stage==='a branch'?'its branch written':stage} says no failure, and publishes once when the writer is ${how}`,async w=>{
 const later=stage==='a later revision';
 if(later)await w.published();
 const from=w.log.length,failed=w.failures();
 const q=w.pause(stage==='a branch'?w.refs:later?`POST /repos/${repo}/git/trees`:`GET /repos/${repo}/pulls`);
 await w.h.tool(w.lead,'draft_release',{repo,number:6});
 await q.there;
 const id=w.writer();
 q.go();
 await settle(w.h);
 expect(w.failures()).toBe(failed);
 expect(w.row()).toMatchObject({publish_tries:0,publish_error:null});
 expect(w.log.slice(from).filter(c=>c===(later?w.patch:w.pulls))).toEqual([]);
 const n=w.log.length;
 await end(w,id);
 await settle(w.h);
 expect(w.log.slice(n).filter(c=>c===(later?w.patch:w.pulls))).toHaveLength(1);
 if(stage==='a branch')expect(w.writes(n)).toEqual([w.pulls]);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:later?2:1,pending_sha:null});
 expect(w.failures()).toBe(failed);
 const m=w.log.length;
 await w.restart();
 expect(w.writes(m)).toEqual([]);
},{autopublish:true});

run('with autopublish off, a publication stopped before its pull request waits for draft_publish, which reuses its branch with a single POST pulls',async w=>{
 await w.release();
 const q=w.pause(w.refs),asked=ask(w.publish());
 await q.there;
 const id=w.writer();
 q.go();
 expect((await asked).e).toContain(`fix (task ${id})`);
 const n=w.log.length;
 w.h.hub.coord.cancel(id,'Not needed.');
 await settle(w.h);
 expect(w.writes(n)).toEqual([]);
 expect(await w.publish()).toMatchObject({published:true});
 expect(w.writes(n)).toEqual([w.pulls]);
});

run('a writer that starts and is cancelled within one read stops nothing: one pull request',async w=>{
 const q=w.pause(`GET /repos/${repo}/pulls`),n=w.log.length;
 await w.h.tool(w.lead,'draft_release',{repo,number:6});
 await q.there;
 w.h.hub.coord.cancel(w.writer(),'Not needed.');
 q.go();
 await settle(w.h);
 expect(w.log.slice(n).filter(c=>c===w.pulls)).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
},{autopublish:true});

// ---- The revision's own writer, reopened ----

// What is published is the revision its reviews read, whatever became of the task that wrote it since: here another patch
// (a=99), kept on the task and made no revision, a cancellation, or no change.
const other=diff('src/a.ts','export const a=1;','export const a=99;'),reviewed='export const a=2;\n';
const reopened={
 'finished with another patch':async(w:World)=>{expect(await w.finish('Again.\nSCOPE: partial',other)).toBe(w.task);expect(w.h.hub.coord.task(w.task)!.patch).toBe(other)},
 'finished without a change':async(w:World)=>{expect(await w.finish('Nothing to add.')).toBe(w.task)},
 'cancelled':async(w:World)=>{await w.c.next('task.assign');w.h.hub.coord.cancel(w.task,'Not needed.')},
 'abandoned':async(w:World)=>ends.abandoned(w,w.task),
};
// Published once, at revision 1, with the reviewed content only and the scope its writer gave.
function reviewedOnly(w:World){
 expect(w.sent).toEqual([reviewed]);
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.gh.pulls[0]).toMatchObject({title:'Fix #6: Crash on empty input'});
 expect(w.draft()).toMatchObject({state:'published',published_rev:1,pull_url:w.gh.pulls[0]!.html_url});
}
// Autopublish on, held at its first read of GitHub; its writer reopened there, which stops it.
async function stoppedByOwn(w:World){
 const q=w.pause(`GET /repos/${repo}/pulls`);
 await w.h.tool(w.lead,'draft_release',{repo,number:6});
 await q.there;
 w.h.hub.coord.reopen(w.task);
 q.go();
 await settle(w.h);
 expect(w.writes()).toEqual([]);
}
for(const [how,end] of Object.entries(reopened)){
 run(`autopublish stopped by its own writer reopened publishes the reviewed revision, once, when that is ${how}`,async w=>{
  await stoppedByOwn(w);
  await end(w);await settle(w.h);
  reviewedOnly(w);
  const n=w.log.length;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
 },{autopublish:true});

 for(const second of Object.keys(ends) as (keyof typeof ends)[])run(`a second writer ${second}, after the revision's own was ${how}, publishes nothing but the reviewed revision`,async w=>{
  await stoppedByOwn(w);
  // Held meanwhile, so that only the second writer's end can publish it.
  await w.hold();
  await end(w);await settle(w.h);
  expect(w.writes()).toEqual([]);
  const id=w.writer();
  await w.release();
  expect(w.writes()).toEqual([]);
  await ends[second](w,id);await settle(w.h);
  reviewedOnly(w);
 },{autopublish:true});

 for(const via of ['draft_publish','task_republish','task_republish with force','start'] as const)run(`the ${via} publishes the reviewed revision after its own writer, reopened, was ${how}`,async w=>{
  await w.release();
  w.answers.set(w.pulls,502);
  expect(await w.publish()).toMatchObject({published:false});
  w.h.hub.coord.reopen(w.task);
  await settle(w.h);
  for(const f of [()=>w.publish(),()=>w.republish(),()=>w.republish(true)])expect((await ask(f())).e).toContain(`fix (task ${w.task}) is writing the next revision`);
  await end(w);await settle(w.h);
  // Its timer has yet to fire: the end leaves it to it.
  expect(w.writes().filter(c=>c===w.pulls)).toHaveLength(1);
  if(via==='start')await w.restart();
  else expect(await (via==='draft_publish'?w.publish():w.republish(via.endsWith('force')))).toMatchObject({published:true,pull_url:w.gh.pulls[0]!.html_url});
  expect(w.sent).toEqual([reviewed]);
  expect(w.writes().filter(c=>c===w.refs)).toHaveLength(1);
  expect(w.gh.pulls).toHaveLength(1);
  expect(w.row()).toMatchObject({publish_error:null,pull_url:w.gh.pulls[0]!.html_url});
  expect(w.draft()).toMatchObject({state:'published',published_rev:1});
 },{delays:[60_000]});

 run(`a retry's timer publishes the reviewed revision after its own writer, reopened, was ${how}`,async w=>{
  await w.release();
  w.answers.set(`POST /repos/${repo}/git/trees`,502);
  expect(await w.publish()).toMatchObject({published:false,retrying:true});
  w.sent.length=0;
  w.h.hub.coord.reopen(w.task);
  await end(w);
  await until(w.h,()=>w.row().pull_url!==null);
  reviewedOnly(w);
 },{delays:[1500,1500,1500,1500]});
}

for(const answer of [502,'lost','accepted'] as const)run(`a POST pulls in flight when its own writer is reopened, answered ${answer}, is recorded as that`,async w=>{
 await w.release();
 const q=w.pause(w.pulls),asked=ask(w.publish());
 if(answer!=='accepted')w.answers.set(w.pulls,answer);
 await q.there;
 w.h.hub.coord.reopen(w.task);
 await w.c.next('task.assign');
 const n=w.log.length;
 q.go();
 const {a}=await asked;
 expect(w.writes(n)).toEqual([]);
 if(answer==='accepted'){expect(a).toMatchObject({published:true,revision:1});return reviewedOnly(w)}
 const error=answer===502?`GitHub response 502 for /repos/${repo}/pulls`:'connection reset';
 expect(a).toMatchObject({published:false,error,retrying:true});
 expect(w.row()).toMatchObject({publish_tries:1,publish_error:error});
 expect(events(w.h,'task.publish_failed')).toEqual([expect.objectContaining({error,tries:1})]);
},{delays:[60_000]});

for(const via of ['timer','start'] as const)run(`a pull request opened with its answer lost is recorded with its own writer reopened and at work, by the ${via}, with no write`,async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 expect(await w.publish()).toMatchObject({published:false});
 w.h.hub.coord.reopen(w.task);
 const n=w.log.length;
 if(via==='start')await w.restart();
 else await until(w.h,()=>w.row().pull_url!==null);
 expect(w.writes(n)).toEqual([]);
 expect(w.h.hub.coord.task(w.task)!.state).not.toBe('done');
 reviewedOnly(w);
},{delays:via==='timer'?[300,300,300,300]:[60_000]});

run('a pull request opened by a try a stop of the hub cut off is recorded at the start, with a writer at work and no error kept, with no write',async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 await w.publish();
 // As the hub leaves it when it stops before the answer: no failure recorded.
 w.h.db.update('task',{id:w.task},{publish_error:null,publish_tries:0});
 w.writer();
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 reviewedOnly(w);
},{delays:[60_000]});

run('a first publication that failed is resumed, not taken for superseded, when a writer finishes without a change',async w=>{
 await w.release();
 w.answers.set(w.pulls,502);
 await w.publish();
 const id=w.writer(),n=w.log.length;
 await ends['finished without a change'](w);await settle(w.h);
 expect(w.h.hub.coord.task(id)!.state).toBe('done');
 expect(w.writes(n)).toEqual([w.pulls]);
 reviewedOnly(w);
});

run('a revision keeps its writer\'s scope and migration line when that is reopened and says otherwise',async w=>{
 await stoppedByOwn(w);
 await w.finish('Again.\nSCOPE: fix\nBREAKING CHANGE: nothing reviewed',other);await settle(w.h);
 expect(w.sent).toEqual([reviewed]);
 expect(w.gh.pulls[0]).toMatchObject({title:'Part of #6: Crash on empty input'});
 expect(w.messages).toHaveLength(1);
 expect(w.messages[0]).toContain('BREAKING CHANGE: use b instead of a');
 expect(w.messages[0]).not.toContain('nothing reviewed');
 const st=await w.h.tool(w.lead,'draft_status',{repo,number:6});
 expect(st.revisions[0].migration).toEqual([expect.objectContaining({length:'use b instead of a'.length,valid:true})]);
},{autopublish:true,output:'Half.\nSCOPE: partial\nBREAKING CHANGE: use b instead of a'});

for(const [how,end] of Object.entries(reopened))run(`a later revision whose own writer, reopened during its push, was ${how} goes out as its reviews read it, once`,async w=>{
 await w.published();
 const last=w.h.db.get<{task:number}>('draft_revision',{n:2})!.task,from=w.log.length;
 w.sent.length=0;w.messages.length=0;
 const q=w.pause(`GET /repos/${repo}/pulls/${w.gh.pulls[0]!.number}`);
 await w.h.tool(w.lead,'draft_release',{repo,number:6});
 await q.there;
 w.h.hub.coord.reopen(last);
 q.go();
 await settle(w.h);
 expect(w.writes(from)).toEqual([]);
 if(how==='finished with another patch')expect(await w.finish('Again.\nBREAKING CHANGE: nothing reviewed',other)).toBe(last);
 else if(how==='finished without a change')expect(await w.finish('Nothing to add.')).toBe(last);
 else if(how==='cancelled'){await w.c.next('task.assign');w.h.hub.coord.cancel(last,'Not needed.')}
 else await ends.abandoned(w,last);
 await settle(w.h);
 expect(w.sent.sort()).toEqual(['# Project!\n',reviewed]);
 expect(w.messages).toHaveLength(1);
 expect(w.messages[0]).not.toContain('nothing reviewed');
 expect(w.log.slice(from).filter(c=>c===w.patch)).toHaveLength(1);
 expect(w.draft()).toMatchObject({published_rev:2,pushed_sha:w.head()!,pending_sha:null});
},{autopublish:true});

// ---- The scope a revision was reviewed with ----

const partOf={title:expect.stringMatching(/^Part of #6: /),body:expect.stringContaining('Partial work on #6 (part of what it asks): merging it leaves the issue open.')};
const noFix=(w:World)=>{for(const x of [...w.gh.pulls.flatMap(p=>[p.title,p.body]),...w.messages])expect(x).not.toMatch(/fix(es)? #6/i)};
// Its own writer reopened with another scope than the revision was reviewed with, as the lead gives it.
async function rescoped(w:World,scope:'partial'|'fix'){
 w.h.hub.coord.reopen(w.task);
 await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',scope,why:'Do the rest.'});
 expect(w.h.hub.coord.task(w.task)).toMatchObject({scope_given:scope});
}
// As an older hub leaves a revision: without its scope and message kept (of a message a later result replaced, nothing is left).
const older=(w:World,n:number)=>w.h.db.update('draft_revision',{n},{output:null,scope:null});
const revision=(w:World,n:number)=>w.h.db.get<{task:number,scope:string|null,output:string|null}>('draft_revision',{n})!;

for(const how of ['cancelled','finished without a change'] as const)for(const by of ['this hub','an older hub'] as const)for(const via of ['autopublish','draft_publish','task_republish','start'] as const)
run(`a revision ${by} made with a partial scope given stays partial, by the ${via}, after its writer was given fix, reopened, and ${how}`,async w=>{
 if(via==='autopublish'){
  const q=w.pause(`GET /repos/${repo}/pulls`);
  await w.h.tool(w.lead,'draft_release',{repo,number:6});
  await q.there;
  await rescoped(w,'fix');
  q.go();
  await settle(w.h);
 }else{
  await w.release();
  w.answers.set(w.pulls,502);
  await w.publish();
  expect(w.gh.pulls).toEqual([]);
  await rescoped(w,'fix');
 }
 if(by==='an older hub'){older(w,1);expect(revision(w,1).scope).toBeNull()}
 await reopened[how](w);await settle(w.h);
 if(via==='start')await w.restart();
 else if(via==='draft_publish')await w.publish();
 else if(via==='task_republish')await w.republish(true);
 expect(w.sent).toEqual([reviewed]);
 expect(w.gh.pulls).toEqual([expect.objectContaining(partOf)]);
 noFix(w);
 expect(w.h.db.get<{scope:string}>('task',{id:w.task},{cols:['scope']})!.scope).toBe('part');
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
},{scope:'partial',autopublish:via==='autopublish',delays:via==='autopublish'?[]:[60_000]});

run('a revision made as a fix stays one after its writer was given partial, reopened, and cancelled',async w=>{
 await w.release();
 await rescoped(w,'partial');
 await reopened.cancelled(w);await settle(w.h);
 await w.publish();
 reviewedOnly(w);
 expect(w.gh.pulls[0]!.body).toContain('Fixes #6.');
});

run('a later revision on a partial pull request does not close the issue by its commit either',async w=>{
 await w.published();
 expect(w.gh.pulls).toEqual([expect.objectContaining(partOf)]);
 w.messages.length=0;
 await w.release();
 await w.publish();
 expect(w.messages).toEqual([expect.stringMatching(/^Part of #6: Correct it \(revision 2\)\n/)]);
 noFix(w);
 expect(w.draft()).toMatchObject({published_rev:2,pushed_sha:w.head()!});
},{scope:'partial'});

// ---- What an older hub did not keep ----

const lost=(n:number,task:number)=>`The final message of revision ${n} is gone: an older hub replaced it when task ${task} finished again`;
// Revision 1 was made half, with a migration line; its writer, reopened under an older hub, finished again and said otherwise.
const half={output:'Half.\nSCOPE: partial\nBREAKING CHANGE: use b instead of a'};
async function replaced(w:World,n=1){
 const id=revision(w,n).task;
 w.h.hub.coord.reopen(id);
 expect(await w.finish('Again.\nSCOPE: fix\nBREAKING CHANGE: never reviewed')).toBe(id);
 older(w,n);
 await settle(w.h);
 return id;
}
const notes=(w:World)=>events(w.h,'room.message').filter(e=>String(e.text).includes('The final message of revision')).length;

for(const via of ['autopublish','start','draft_publish','task_republish with force'] as const)run(`a first publication whose message an older hub lost is refused by the ${via}, saying why, and a new revision goes out`,async w=>{
 const auto=via==='autopublish'||via==='start';
 await replaced(w);
 if(via==='start'){w.h.db.delete('pr_hold',{});await w.restart()}
 else await w.release();
 if(via==='task_republish with force'){
  // Its publication began before (a branch is left), under the older hub.
  w.h.db.update('draft',{},{pull_task:w.task});
  expect(await w.republish(true)).toMatchObject({published:false,rejected:expect.stringContaining(lost(1,w.task))});
 }else if(!auto)expect(await w.publish()).toMatchObject({published:false,error:expect.stringContaining(lost(1,w.task))});
 expect(w.writes()).toEqual([]);
 expect(w.gh.pulls).toEqual([]);
 expect(w.row().publish_error).toContain(lost(1,w.task));
 const st=await w.h.tool(w.lead,'draft_status',{repo,number:6});
 expect(st.blockers).toEqual([expect.objectContaining({kind:'publish-refused',detail:expect.stringContaining('give a writer (item_give fix) for a new revision')})]);
 expect(notes(w)).toBe(1);
 await w.restart();
 expect(w.writes()).toEqual([]);
 expect(notes(w)).toBe(1);
 await w.connect();
 // The way on it names.
 w.writer();
 await w.finish('Whole.\nSCOPE: partial\nBREAKING CHANGE: use b instead of a',rev2);await settle(w.h);
 await w.finish(approve);await settle(w.h);
 if(!auto)await w.publish();
 expect(w.gh.pulls).toEqual([expect.objectContaining(partOf)]);
 expect(w.messages).toEqual([expect.stringContaining('BREAKING CHANGE: use b instead of a')]);
 expect(w.messages[0]).not.toContain('never reviewed');
 expect(w.draft()).toMatchObject({state:'published',published_rev:2});
},{...half,autopublish:via==='autopublish'||via==='start'});

run('a revision an older hub made is refused when the hub cannot tell the scope it was given either',async w=>{
 await w.release();
 await rescoped(w,'fix');
 await reopened.cancelled(w);await settle(w.h);
 older(w,1);
 w.h.db.delete('event',{type:'draft.revised'});
 expect(await w.publish()).toMatchObject({published:false,error:expect.stringContaining('The scope revision 1 was given is not known')});
 expect(w.writes()).toEqual([]);
},{scope:'partial'});

for(const via of ['timer','start','draft_publish','task_republish'] as const)for(const edited of [false,true])run(`a pull request opened with its answer lost is recorded by the ${via}, with the scope it ${edited?'still says once a person edited it':'was opened with'}, after an older hub lost the message`,async w=>{
 await w.release();
 w.answers.set(w.pulls,'lost');
 expect(await w.publish()).toMatchObject({published:false});
 expect(w.gh.pulls).toHaveLength(1);
 if(edited)w.gh.pulls[0]!.body='Closes #6, all of it.';
 const n=w.log.length;
 await replaced(w);
 if(via==='timer')await until(w.h,()=>w.row().pull_url!==null);
 else if(via==='start')await w.restart();
 else await (via==='draft_publish'?w.publish():w.republish());
 expect(w.writes(n)).toEqual([]);
 expect(w.row()).toMatchObject({publish_error:null,pull_url:w.gh.pulls[0]!.html_url});
 expect(w.h.db.get<{scope:string}>('task',{id:w.task},{cols:['scope']})!.scope).toBe(edited?'fix':'part');
 expect(w.draft()).toMatchObject({state:'published',published_rev:1,pushed_sha:w.head()!});
},{...half,delays:via==='timer'?[1500,1500,1500,1500]:[60_000]});

for(const via of ['autopublish','start','draft_publish'] as const)run(`a later revision whose message an older hub lost is not pushed by the ${via}, saying why, and a new revision is`,async w=>{
 const auto=via!=='draft_publish';
 await w.published();
 w.messages.length=0;
 const head=w.head()!,from=w.log.length,id=await replaced(w,2);
 if(via==='start'){w.h.db.delete('pr_hold',{});await w.restart();await w.connect()}
 else await w.release();
 if(!auto)expect((await ask(w.publish())).e).toContain(lost(2,id));
 else expect(events(w.h,'action.autopublish').at(-1)).toMatchObject({published:false,revision:2,error:expect.stringContaining(lost(2,id))});
 expect(w.writes(from)).toEqual([]);
 expect(w.head()).toBe(head);
 expect(w.draft()).toMatchObject({published_rev:1,pushed_sha:head,pending_sha:null});
 w.writer();
 await w.finish('Whole.\nBREAKING CHANGE: reviewed',rev3);await settle(w.h);
 await w.finish(approve);await settle(w.h);
 if(!auto)await w.publish();
 expect(w.messages).toEqual([expect.stringContaining('BREAKING CHANGE: reviewed')]);
 expect(w.draft()).toMatchObject({published_rev:3,pushed_sha:w.head()!,pending_sha:null});
},{autopublish:via!=='draft_publish'});

for(const via of ['start','draft_publish'] as const)run(`a ref update with its answer lost is recorded by the ${via} after an older hub lost the message, with no write`,async w=>{
 await w.published();
 await w.release();
 w.answers.set(w.patch,'lost');
 // The reads after it fail too: the hub cannot tell.
 await ask(w.publish());
 const sent=w.draft().pending_sha;
 expect(w.head()).toBe(sent!);
 const n=w.log.length;
 await replaced(w,2);
 if(via==='start')await w.restart();else await w.publish();
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({published_rev:2,pushed_sha:sent,pending_sha:null});
});

// Rayforce dev's squash message is checked against the draft's migration reports and the branch an earlier try left.
test('on Rayforce dev a branch left by an earlier try gets its pull request after the revision\'s own writer finished again otherwise (#259)',async()=>{
 const ray='RayforceDB/rayforce',gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:ray,default_branch:'dev',files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(ray)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,publish:{delays:[]}});
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7})),lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const finish=async(output:string,patch:string)=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});await settle(h);return Number(a.task)};
  await give(h,ray,6,'fix');
  const task=await finish('Fixed.\nBREAKING CHANGE: use b instead of a',rev1);
  gh.limits.fail={call:`POST /repos/${ray}/pulls`,status:502,times:1};
  expect(await h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Reviewed.'})).toMatchObject({published:false});
  const head=gh.refs.get(`${ray} kinetic/task-${task}`)!;
  h.hub.coord.reopen(task);
  await finish('Again.\nBREAKING CHANGE: nothing reviewed',other);
  // Its end resumed it, as no timer is left.
  expect(h.db.get('draft',{})).toMatchObject({state:'published',published_rev:1});
  expect(gh.pulls).toHaveLength(1);
  expect(gh.refs.get(`${ray} kinetic/task-${task}`)).toBe(head);
  expect(gh.commits.get(head)!.message).toContain('BREAKING CHANGE: use b instead of a');
  expect(gh.fileAt(ray,`kinetic/task-${task}`,'src/a.ts')).toBe(reviewed);
 }finally{await h.stop()}
},30_000);

for(const opened of [false,true])test(`on Rayforce dev a revision whose message an older hub lost ${opened?'has the pull request it opened, its answer lost, recorded':'is refused with the way on'}, with no write (#259)`,async()=>{
 const ray='RayforceDB/rayforce',gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:ray,default_branch:'dev',files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(ray)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const calls:string[]=[];
 let lose=opened;
 const fetch=(async(input:string,init:RequestInit={})=>{
  const call=`${init.method??'GET'} ${new URL(input).pathname}`,r=await gh.fetch(input,init);
  calls.push(call);
  if(call===`GET /repos/${ray}/pulls`)return Response.json(gh.pulls.map(p=>({...p,state:'open',merged_at:null,user:{id:99,login:'kinetic[bot]',type:'Bot'},head:{sha:gh.refs.get(`${ray} ${p.head}`)},base:{ref:p.base}})));
  if(lose&&call===`POST /repos/${ray}/pulls`){lose=false;throw Error('connection reset')}
  return r;
 }) as typeof globalThis.fetch;
 const h=await startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),publish:{delays:[60_000]}});
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7})),lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const finish=async(output:string,patch:string)=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});await settle(h);return Number(a.task)};
  await give(h,ray,6,'fix');
  const task=await finish('Half.\nSCOPE: partial\nBREAKING CHANGE: use b instead of a',rev1),publish=()=>h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Reviewed.'});
  if(opened)expect(await publish()).toMatchObject({published:false});
  h.hub.coord.reopen(task);
  await finish('Again.\nBREAKING CHANGE: never reviewed',other);
  h.db.update('draft_revision',{},{output:null,scope:null});
  const n=calls.length,r=await publish();
  if(opened)expect(r).toMatchObject({published:true,pull_url:gh.pulls[0]!.html_url});
  else{
   expect(r.published).toBe(false);
   expect(r.error).toStartWith(`Patch rejected: ${lost(1,task)}`);
   expect(r.error).toEndWith(': close and reopen the issue for a new draft');
  }
  expect(calls.slice(n).filter(x=>/^(POST|PATCH) \/repos/.test(x))).toEqual([]);
  expect(gh.pulls).toHaveLength(opened?1:0);
  if(opened)return expect(h.db.get('task',{id:task},{cols:['scope']})).toEqual({scope:'part'});
  // The way on it names.
  for(const action of ['closed','reopened']){gh.items.get(ray)![0]!.state=action==='closed'?'closed':'open';await h.webhook('issues',gh.payload(action,ray,6,{sender:user}));await settle(h)}
  await give(h,ray,6,'fix');
  await finish('Half.\nSCOPE: partial\nBREAKING CHANGE: use b instead of a',rev1);
  expect(await publish()).toMatchObject({published:true});
  expect(gh.pulls).toEqual([expect.objectContaining({body:expect.stringContaining('merging it leaves the issue open')})]);
 }finally{await h.stop()}
},30_000);

test('a draft revision kept by an older hub has its task\'s message, until a later result replaced it there, and the scope it was given then (#259)',()=>{
 const dir=mkdtempSync(join(tmpdir(),'revision-output-'));
 try{
  const table=TABLES.draft_revision!;
  let db=new Rdb({dir,tables:{...TABLES,draft_revision:{...table,cols:table.cols.filter(c=>c.name!=='output'&&c.name!=='scope')}}});
  const add=(task:number,outputs:string)=>{
   db.insert('task',{id:task,repo,kind:'issue',number:task,ref:'main',role:'fix',title:'Fix',state:'done',attempts:2,output:outputs,created_at:1});
   db.insert('draft_revision',{draft:task,n:1,task,attempt:1,patch:rev1,created_at:1});
   db.insert('attempt',{task,n:1,node:'n',assigned_at:1,outcome:'done'});
  };
  add(1,'First.');add(2,'Second.');add(3,'Third.');add(4,'Fourth.');
  const event=(type:string,subject:string,data:unknown)=>db.insert('event',{ts:1,type,subject,data:JSON.stringify(data),public:0});
  // 1 and 3 were given a partial scope, then another after their revision; what the hub recorded of 3's revision is gone.
  for(const id of [1,3]){
   event('task.context',String(id),{context:[],scope:'partial'});
   if(id===1)event('draft.revised',`${repo}#1`,{draft:1,revision:1});
   event('task.context',String(id),{context:[],scope:'fix'});
   db.update('task',{id},{scope_given:'fix'});
  }
  db.insert('attempt',{task:1,n:2,node:'n',assigned_at:2,outcome:'cancelled'});
  db.insert('attempt',{task:2,n:2,node:'n',assigned_at:2,outcome:'done'});
  db.close();
  db=new Rdb({dir});
  const kept=(draft:number)=>db.get<Revision>('draft_revision',{draft})!,said=(draft:number)=>outputOf(db,kept(draft));
  expect([1,2,3,4].map(n=>scopeAt(db,kept(n)))).toEqual([{partial:true,what:'Part'},undefined,undefined,{partial:false}]);
  expect(said(1)).toBe('First.');
  expect(said(2)).toBeUndefined();
  db.update('draft_revision',{draft:2},{output:JSON.stringify('')});
  expect(said(2)).toBe('');
  db.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});
};
