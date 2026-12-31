import {expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {fakeGitHub,give,startHub,type StartedHub,type Test} from './testing';

// In parts, beside each other: overtaken-publication-1.test.ts and on (testing.ts, part).
export default (test:Test)=>{
// A newer revision of a draft whose first publication, of an earlier one, has no pull request the hub knows of (#264): its answer
// was lost, it is still in flight, or the hub stopped while it waited. What was sent is settled before the newer revision takes
// over, so a draft never has two pull requests: the one found is recorded at its own revision and the newer revision goes on it as
// a commit; none at all, the newer one opens its own. All on the fake GitHub.

const plain='octo/project',ray='RayforceDB/rayforce',user={id:42,login:'maintainer'},bot={id:99,login:'kinetic[bot]',type:'Bot'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;'),rev2=rev1+diff('README.md','# Project','# Project!');
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(2)}};
const until=async(h:StartedHub,c:()=>boolean)=>{for(const end=Date.now()+10_000;!c()&&Date.now()<end;)await Bun.sleep(20);await settle(h);expect(c()).toBe(true)};
const ask=(p:Promise<unknown>)=>p.then(a=>({a:a as Record<string,any>,e:''}),(e:Error)=>({a:null,e:e.message}));
// GitHub's 422 for a branch that has an open pull request.
const exists={message:'Validation Failed',errors:[{resource:'PullRequest',code:'custom',message:'A pull request already exists for octo:kinetic/task.'}]};
// What GitHub does with a call: a status, accepted with its answer lost or a 502 for one, not answered (accepted later, or never),
// or another body.
type Answer=number|'lost'|'gateway'|'unanswered'|{body:unknown,status?:number};
// marked: the draft is marked as a consolidation of its sources (draft_consolidate), and reviewed since.
// first: revision 1's final message and patch, for one GitHub never sees.
type Options={repo?:string,delays?:number[],settleMs?:number,autopublish?:boolean,sources?:number[],marked?:boolean,first?:{output?:string,patch?:string}};

// Issue #6's draft with revision 1 approved, and held.
async function world(o:Options={}){
 const repo=o.repo??plain,base=repo===ray?'dev':'main',gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:base,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.refs.set(`${repo} main`,gh.refs.get(`${repo} ${base}`)!);
 const items=gh.items.get(repo)!;
 items.push({number:6,title:'Crash on empty input',labels:[],user});
 const log:string[]=[],answers=new Map<string,Answer>(),opened:string[]=[];
 let late:(()=>Promise<unknown>)|null=null,hidden=false,held:{call:string,reached:()=>void,wait:Promise<void>}|null=null;
 // A pull request accepted is there as GitHub has it from then on.
 const send=async(input:string,init:RequestInit)=>{
  const r=await gh.fetch(input,init),p=gh.pulls.at(-1);
  if(init.method==='POST'&&new URL(input).pathname===pulls&&p&&!opened.includes(p.html_url)){
   opened.push(p.html_url);
   items.push({number:p.number,title:p.title,body:p.body,labels:[],user:bot,pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head,base,mergeableState:'clean',updatedAt:'2026-12-01T00:00:00Z'}});
  }
  return r;
 };
 const pulls=`/repos/${repo}/pulls`,list=`GET ${pulls}`,post=`POST ${pulls}`,refs=`POST /repos/${repo}/git/refs`;
 const fetch=(async(input:string,init:RequestInit={})=>{
  const url=new URL(input),call=`${init.method??'GET'} ${url.pathname}`;
  log.push(call);
  if(held?.call===call){const b=held;held=null;b.reached();await b.wait}
  const a=answers.get(call);
  answers.delete(call);
  if(a==='lost'){await send(input,init);throw Error('connection reset')}
  if(a==='gateway'){await send(input,init);return Response.json({message:'Bad Gateway'},{status:502})}
  if(a==='unanswered'){if(call===post)late=()=>send(input,init);throw Error('timed out')}
  if(typeof a==='object')return Response.json(a.body,{status:a.status??200});
  if(a)return Response.json({message:'Server Error'},{status:a});
  // The list of a branch's pull requests, as GitHub gives it now.
  if(call===list)return Response.json(items.filter(i=>!hidden&&i.pr?.headRef===url.searchParams.get('head')?.split(':')[1]).map(i=>({number:i.number,title:i.title,body:i.body,user:i.user,
   state:i.state??'open',merged_at:i.pr!.merged?'2026-12-02T00:00:00Z':null,
   html_url:`https://github.com/${repo}/pull/${i.number}`,head:{ref:i.pr!.headRef,sha:i.pr!.head},base:{ref:i.pr!.base}})));
  // The pull requests of a commit: open and merged ones only.
  const of=/\/commits\/([0-9a-f]{40})\/pulls$/.exec(url.pathname)?.[1];
  if(of)return Response.json(items.filter(i=>!hidden&&i.pr?.head===of&&(i.pr.merged||i.state!=='closed')).map(i=>({number:i.number,head:{ref:i.pr!.headRef,sha:of}})));
  // One open pull request per branch.
  if(call===post&&items.some(i=>i.pr?.headRef===JSON.parse(String(init.body)).head&&i.state!=='closed'))return Response.json(exists,{status:422});
  return send(input,init);
 }) as typeof globalThis.fetch;
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish??false,
  prStatus:{delayMs:0},publish:{delays:o.delays??[60_000],...o.settleMs!==undefined?{settleMs:o.settleMs}:{}},...db?{db}:{}});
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
  const at=Date.now()-86_400_000,id=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'fix',title:'older',state:'done',created_at:at,ended_at:at,output:'Fixed.',pull_url:`https://github.com/${repo}/pull/${n}`}).id;
  h.db.insert('attempt',{task:id,n:1,node:'n',account:10,login:'dave',assigned_at:at,outcome:'done',entries:2});
  gh.kineticPull(repo,n,`kinetic/task-${id}`,[{message:'Fix #6: older\n\nCo-authored-by: dave <10+dave@users.noreply.github.com>'}]);
 }
 await give(h,repo,6,'fix');
 const t1=await finish(o.first?.output??'Fixed.\nBREAKING CHANGE: use b instead of a',o.first?.patch??rev1);
 await h.tool(lead,'draft_hold',{repo,number:6,why:'Not yet.'});
 await finish(approve);
 const review=async()=>{await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'With its sources.'});await finish(approve)};
 const mark=()=>h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:o.sources,why:'It carries them.'});
 if(o.marked){await mark();await review()}
 const w={gh,mark,review,log,answers,items,repo,lead,t1,t2:0,post,refs,list,opened,finish,
  get h(){return h},
  draft:()=>h.db.get<{state:string,pull_task:number|null,pull_url:string|null,published_rev:number|null,pushed_sha:string|null}>('draft',{})!,
  task:(id:number)=>h.hub.coord.task(id)!,
  writes:(n=0)=>log.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  release:async()=>{await h.tool(lead,'draft_release',{repo,number:6});await settle(h)},
  publish:(supersedes?:number[])=>ask(h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.',...supersedes?{supersedes}:{}})),
  // Revision 2, by another task, and its approval.
  async second(approved=true){
   h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Correct it'});
   w.t2=await finish('Docs too.',rev2);
   if(approved)await finish(approve);
  },
  // Whether what GitHub accepted does not show in its lists yet.
  hide(on:boolean){hidden=on},
  // A commit on the branch of pull request n: the App's, crediting erin, or a person's.
  move(n:number,who:'kinetic'|'person'='kinetic'){
   const pr=items.find(i=>i.number===n)!.pr!,sha=(who==='kinetic'?'a':'b').repeat(40);
   h.db.insert('attempt',{task:t1,n:9,node:'n',account:11,login:'erin',assigned_at:1,outcome:'lost',entries:0});
   gh.commits.set(sha,{tree:gh.commits.get(pr.head)!.tree,parents:[pr.head],message:'More\n\nCo-authored-by: erin <11+erin@users.noreply.github.com>',
    author:who==='kinetic'?{login:'kinetic[bot]',type:'Bot',id:99}:{login:'erin',type:'User',id:11},verified:who==='kinetic'});
   gh.refs.set(`${repo} ${pr.headRef}`,sha);pr.head=sha;
  },
  told:(about:string)=>h.db.find<{data:string}>('event',{type:'room.message'},{cols:['data']}).map(e=>JSON.parse(e.data)).filter(e=>e.about===about),
  // GitHub finishes what it never answered.
  accept:async()=>{await late!()},
  pause(call:string){
   let reached!:()=>void,go!:()=>void;
   const there=new Promise<void>(r=>{reached=r});
   held={call,reached,wait:new Promise<void>(r=>{go=r})};
   return {there,go:()=>go()};
  },
  async restart(){await h.stop();h=await start(h.db);await h.hub.start();await settle(h)},
  reconnect:async()=>{c=await connect()},
  // The hub stopped before a request was answered: nothing of it is recorded past its being sent.
  cut(){
   h.db.update('task',{id:t1},{publish_error:null,publish_tries:0});
   h.db.delete('event',{type:'task.publish_failed'});
  },
  // As if this much time went by since what was sent.
  age(ms:number){for(const e of h.db.find<{seq:number,ts:number}>('event',{type:'task.proposal_sent'},{cols:['seq','ts']}))h.db.update('event',{seq:e.seq},{ts:e.ts-ms})},
  closed:()=>items.filter(i=>i.state==='closed').map(i=>i.number),
 };
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Options={})=>test(`a newer revision over a first publication (#264): ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
},30_000);

const published=(w:World)=>events(w.h,'draft.published').map(e=>({revision:e.revision,kind:e.kind}));
// One pull request, revision 1's, recorded first, with revision 2 on it as one commit.
function both(w:World){
 expect(w.opened).toHaveLength(1);
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'},{revision:2,kind:'commit'}]);
 expect(w.draft()).toMatchObject({state:'published',pull_task:w.t1,pull_url:w.opened[0]!,published_rev:2});
 expect(w.task(w.t1)).toMatchObject({pull_url:w.opened[0]!,publish_error:null});
 expect(w.task(w.t2).pull_url).toBeNull();
 const branch=`kinetic/task-${w.t1}`,head=w.gh.refs.get(`${w.repo} ${branch}`)!,first=events(w.h,'draft.published')[0].sha;
 expect(w.draft().pushed_sha).toBe(head);
 expect(w.gh.commits.get(head)!.parents).toEqual([first]);
 expect(w.gh.fileAt(w.repo,branch,'README.md')).toBe('# Project!\n');
 expect(w.gh.refs.has(`${w.repo} kinetic/task-${w.t2}`)).toBe(false);
}
// Revision 2's own pull request, the only one.
function own(w:World){
 expect(w.opened).toHaveLength(1);
 expect(published(w)).toEqual([{revision:2,kind:'pull_request'}]);
 expect(w.draft()).toMatchObject({state:'published',pull_task:w.t2,pull_url:w.opened[0]!,published_rev:2});
 expect(w.task(w.t2).pull_url).toBe(w.opened[0]!);
 expect(w.task(w.t1)).toMatchObject({pull_url:null,publish_error:expect.stringMatching(/^Skipped \(superseded\): /)});
}
// Revision 1's POST pulls answered so, revision 2 then ready. No writer's end looks for the first one: its timer is still to fire.
async function sent(w:World,answer:Answer,supersedes?:number[]){
 await w.release();
 w.answers.set(w.post,answer);
 expect((await w.publish(supersedes)).a).toMatchObject({published:false,retrying:true});
 await w.second();
}

// ---- Accepted, the answer lost ----

run('a pull request accepted with its answer lost takes revision 2 as a commit, asked for before the timer',async w=>{
 await sent(w,'lost');
 expect(w.task(w.t1).pull_url).toBeNull();
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit',pull_url:w.opened[0]!});
 both(w);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
});

run('two draft_publish at once settle it once',async w=>{
 await sent(w,'lost');
 const [a,b]=await Promise.all([w.publish(),w.publish()]);
 expect([a,b].filter(x=>x.a?.published)).not.toEqual([]);
 for(const x of [a,b])if(!x.a)expect(x.e).toContain(`revision 2 is on ${w.opened[0]} already`);
 both(w);
});

for(const cut of [false,true])for(const ready of [false,true])run(`a start with revision 2 ${ready?'ready':'written'} records what ${cut?'a hub stopped while waiting':'a lost answer'} left, and a further start writes nothing`,async w=>{
 await w.release();
 w.answers.set(w.post,'lost');
 await w.publish();
 if(cut)w.cut();
 await w.second(ready);
 let n=w.log.length;
 await w.restart();
 if(ready)both(w);
 else{
  expect(w.writes(n)).toEqual([]);
  expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
  expect(w.draft()).toMatchObject({state:'published',pull_task:w.t1,pull_url:w.opened[0]!});
 }
 n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.opened).toHaveLength(1);
},{autopublish:true});

// ---- Still in flight ----

for(const at of ['refs','post'] as const)for(const answer of at==='post'?['accepted','lost'] as const:['accepted'] as const)
run(`revision 1 held at ${at==='refs'?'POST git/refs':'POST pulls'}, its answer ${answer}, and draft_publish of revision 2 end with one pull request`,async w=>{
 await w.release();
 const q=w.pause(w[at]),first=w.publish();
 if(answer==='lost')w.answers.set(w[at],'lost');
 await q.there;
 await w.h.hub.coord.open({repo:w.repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Correct it'});
 // Not finish: settling would wait for the call held.
 const db=w.h.db,done=async(output:string,patch='')=>{const p=w.finish(output,patch);await Bun.sleep(150);return p};
 const two=done('Docs too.',rev2);
 for(const end=Date.now()+5000;!db.exists('draft_revision',{n:2})&&Date.now()<end;)await Bun.sleep(5);
 w.t2=db.get<{task:number}>('draft_revision',{n:2})!.task;
 // Its review, recorded without the settling.
 for(const end=Date.now()+5000;!w.h.hub.coord.liveTasks(w.repo,6).length&&Date.now()<end;)await Bun.sleep(5);
 const review=w.h.hub.coord.liveTasks(w.repo,6)[0]!.id;
 const approved=w.finish(approve);
 for(const end=Date.now()+5000;w.task(review).state!=='done'&&Date.now()<end;)await Bun.sleep(5);
 const n=w.log.length,second=w.publish();
 await Bun.sleep(50);
 expect(w.writes(n)).toEqual([]);
 q.go();
 const [r1,r2]=await Promise.all([first,second,two,approved]);
 expect(r2.a).toMatchObject({published:true,revision:2});
 if(at==='post'){
  if(answer==='accepted')expect(r1.a).toMatchObject({published:true,revision:1,pull_url:w.opened[0]!});
  both(w);
 }else{
  expect(r1.e).toContain('The try stopped before its next write');
  own(w);
 }
});

// ---- The lookup fails ----

const failing:[string,Answer][]=[['answered 502',502],['answered 404',404],['not answered','unanswered'],['no list',{body:{message:'odd'}}],['a list of something else',{body:[{number:5}]}],
 ['a pull request of another branch',{body:[{number:5,html_url:`https://github.com/${plain}/pull/5`,head:{ref:'other',sha:'a'.repeat(40)}}]}]];
for(const [how,answer] of failing)for(const via of ['draft_publish','start'] as const)run(`the lookup ${how} refuses revision 2 for now, writing nothing, and a later ${via} completes`,async w=>{
 await sent(w,'lost');
 w.answers.set(w.list,answer);
 const n=w.log.length,r=await ask(w.h.hub.publish.publishDraft(w.repo,6,'Reviewed.',{}).catch(e=>{expect(e.failure).toBe('transient');throw e}));
 expect(r.e).toContain(`Revision 2 of the draft of ${w.repo}#6 is not published yet: it is not known whether GitHub has the pull request of revision 1 (task ${w.t1}`);
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1,pull_url:null});
 expect(events(w.h,'draft.publishing')).toHaveLength(1);
 if(via==='start')await w.restart();
 expect((await w.publish()).a).toMatchObject({published:true,revision:2});
 both(w);
});

// ---- Never accepted, or not known yet ----

run('a request GitHub refused (422), with no pull request, leaves revision 2 its own single one',async w=>{
 await sent(w,422);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
 own(w);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 own(w);
});

run('a publication that failed before its pull request was asked for is never-sent work: no wait',async w=>{
 await w.release();
 w.answers.set(w.refs,'unanswered');
 expect((await w.publish()).a).toMatchObject({published:false});
 expect(events(w.h,'task.proposal_sent')).toEqual([]);
 await w.second();
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
 own(w);
});

run('the timer of a superseded publication with nothing on GitHub ends as skipped, revision 2 not published yet',async w=>{
 await w.release();
 w.answers.set(w.post,422);
 await w.publish();
 await w.second(false);
 await until(w.h,()=>/^Skipped \(superseded\)/.test(w.task(w.t1).publish_error??''));
 expect(events(w.h,'task.publish_skipped')).toHaveLength(1);
 await w.restart();
 expect(events(w.h,'task.publish_skipped')).toHaveLength(1);
},{delays:[400,400,400,400]});

for(const cut of [false,true])run(`a request ${cut?'the hub stopped waiting for':'that got no answer'} and is accepted after an empty lookup still ends with one pull request`,async w=>{
 await sent(w,'unanswered');
 if(cut){w.cut();await w.restart()}
 const n=w.log.length,r=await w.publish();
 expect(r.e).toContain('its request got no clear answer and GitHub shows no pull request of it yet, which it may still open; the hub looks again after ');
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1});
 expect(w.task(w.t1).publish_error??'').not.toContain('superseded');
 await w.accept();
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
});

// The lead is told once, naming the branch, and revision 2 stays unpublished. legacy: an older hub's, with no request on record (#335), its
// branch there or gone.
function unsettled(w:World,legacy?:'there'|'gone'){
 const branch=`kinetic/task-${w.t1}`,head=w.gh.refs.get(`${w.repo} ${branch}`),at=`revision 1 of this draft (${branch}${head?` at ${head}`:''})`;
 const [note]=w.told('publish-unsettled');
 expect(w.told('publish-unsettled')).toEqual([expect.objectContaining({mentions:['lead'],revision:1})]);
 // As it was before #335 for a request on record.
 if(!legacy)expect(note.text).toBe(`GitHub gave no clear answer (none, or a server error) to the hub's request to open the pull request of ${at}, and shows none. It may open yet, so the hub publishes no newer revision: that could make two. `+
  `@lead: have an operator settle it on GitHub (HUB.md, Left to a person). A pull request from ${branch}, open, closed or merged: draft_publish records it. None: the operator first keeps the commit under another branch, checks again, and only then deletes ${branch}, so that none can open from it any more; draft_publish then checks that itself and publishes the latest revision.`);
 else{
  expect(note.text).toContain(`An older hub began to publish ${at}, and its records do not show whether a pull request was requested. `);
  if(legacy==='there')expect(note.text).toContain(`only then deletes ${branch}`);else expect(note.text).not.toMatch(/keeps|deletes/);
 }
 expect(w.log.filter(c=>c===w.post)).toHaveLength(1);
 expect(w.opened).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1,published_rev:null});
 expect(w.task(w.t1).publish_error??'').not.toContain('superseded');
}

for(const restarts of [false,true])run(`a request that got no answer stays unsettled past its deadline${restarts?' and restarts':''}, is said to the lead once, and accepted then is adopted before revision 2 updates it`,async w=>{
 await sent(w,'unanswered');
 const n=w.log.length;
 w.age(86_400_000);
 for(let i=0;i<2;i++){
  if(restarts)await w.restart();
  expect((await w.publish()).e).toContain('a person settles it (HUB.md, Left to a person)');
  unsettled(w);
 }
 expect(w.writes(n)).toEqual([]);
 await w.accept();
 if(restarts){await w.restart();expect(published(w)).toEqual([{revision:1,kind:'pull_request'}])}
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 expect(w.log.filter(c=>c===w.post)).toHaveLength(1);
 both(w);
});

// A person deletes revision 1's branch; its commit, as it was sent.
function deleted(w:World){
 const key=`${w.repo} kinetic/task-${w.t1}`,head=w.gh.refs.get(key)!;
 w.gh.refs.delete(key);
 return {head,call:`GET /repos/${w.repo}/commits/${head}/pulls`};
}

run('the branch deleted by a person, with no pull request of it nor of its commit, settles an unanswered request: revision 2 opens its own',async w=>{
 await sent(w,'unanswered');
 expect((await w.publish()).e).toContain('got no clear answer');
 const {call}=deleted(w),n=w.log.length;
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
 expect(w.log.slice(n)).toContain(call);
 own(w);
});

const incomplete:[string,Answer,string][]=[['GitHub does not find its commit',404,'does not find its commit'],['GitHub refuses its commit',422,'does not find its commit'],['the lookup of its commit fails',502,'GitHub response 502'],
 ['the pull requests of its commit are no list',{body:{}},'does not rule one out'],['one of its commit is there, but not listed for the branch',{body:[{number:5,head:{ref:'other',sha:'HEAD'}}]},'does not rule one out']];
for(const [how,answer,text] of incomplete)run(`the branch deleted, ${how}: revision 2 stays refused`,async w=>{
 await sent(w,'unanswered');
 const {head,call}=deleted(w),n=w.log.length;
 w.answers.set(call,typeof answer==='object'?{body:JSON.parse(JSON.stringify(answer.body).replace('HEAD',head))}:answer);
 expect((await w.publish()).e).toContain(text);
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1});
});

for(const repo of [plain,ray])for(const how of ['closed','merged'] as const)for(const via of ['draft_publish','start'] as const)
run(`on ${repo}, a pull request accepted with its answer lost, then ${how} and its branch deleted, is recorded by the ${via}, and no other opens`,async w=>{
 await sent(w,'lost');
 const i=w.items.find(i=>i.pr?.headRef===`kinetic/task-${w.t1}`)!;
 i.state='closed';if(how==='merged')i.pr!.merged=true;
 const {head}=deleted(w),n=w.log.length;
 if(via==='start'){await w.restart();expect(published(w)).toEqual([{revision:1,kind:'pull_request'}])}
 expect((await w.publish()).e).toContain(`is closed (${how==='merged'?how:'pull request closed'}): its pull request is ${w.opened[0]}`);
 expect(w.writes(n)).toEqual([]);
 expect(w.log.filter(c=>c===w.post)).toHaveLength(1);
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
 expect(w.draft()).toMatchObject({state:'closed',pull_task:w.t1,published_rev:1,pull_url:w.opened[0]!,pushed_sha:head});
},{repo});

run('a pull request whose head was replaced by another commit on the same base is not taken over',async w=>{
 await sent(w,'lost');
 const pr=w.items.find(i=>i.pr?.headRef===`kinetic/task-${w.t1}`)!.pr!,sha='e'.repeat(40);
 w.gh.commits.set(sha,{...w.gh.commits.get(pr.head)!});
 pr.head=sha;w.gh.refs.set(`${w.repo} ${pr.headRef}`,sha);
 const n=w.log.length;
 expect((await w.publish()).e).toContain(`which Kinetic cannot take over: its head is ${sha.slice(0,12)}, not `);
 expect(w.writes(n)).toEqual([]);
});

for(const later of ['accepted','not accepted'] as const)run(`the hub looks again by itself at the deadline of a request that got no answer, ${later} by then`,async w=>{
 w.answers.set(w.post,'unanswered');
 await w.release();
 await until(w.h,()=>w.log.includes(w.post));
 await w.second();
 expect(w.opened).toEqual([]);
 if(later==='accepted'){
  await w.accept();
  await until(w.h,()=>w.draft().published_rev===2);
  both(w);
 }else{
  await until(w.h,()=>events(w.h,'room.message').some(e=>e.about==='publish-unsettled'));
  unsettled(w);
 }
},{autopublish:true,delays:[],settleMs:1500});

run('a refusal of a later request does not answer an earlier one',async w=>{
 await w.release();
 for(const a of ['unanswered',422] as const){w.answers.set(w.post,a);expect((await w.publish()).a).toMatchObject({published:false})}
 await w.second();
 expect((await w.publish()).e).toContain('got no clear answer');
 expect(w.opened).toEqual([]);
});

for(const status of [408,500,502,503,504])run(`a ${status} is no refusal`,async w=>{
 await sent(w,status);
 const n=w.log.length;
 expect((await w.publish()).e).toContain('got no clear answer');
 expect(w.writes(n)).toEqual([]);
 expect(w.opened).toEqual([]);
});

for(const [how,body] of [['says there is one already',exists],['does not say why',{}]] as const)run(`a 422 that ${how} is no refusal`,async w=>{
 await sent(w,{status:422,body});
 expect((await w.publish()).e).toContain('got no clear answer');
 expect(w.opened).toEqual([]);
});

// Opened, though a gateway answered 502 for it, and GitHub's lists show it only later.
for(const via of ['draft_publish','start'] as const)for(const deadline of ['before','after'] as const)
run(`a pull request opened behind a 502 that shows only later, ${deadline} its deadline, is adopted by the ${via}, and no other is asked for`,async w=>{
 w.hide(true);
 await sent(w,'gateway');
 expect(w.opened).toHaveLength(1);
 if(deadline==='after')w.age(86_400_000);
 const n=w.log.length;
 for(let i=0;i<2;i++){
  if(via==='start')await w.restart();
  expect((await w.publish()).e).toContain('got no clear answer');
 }
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1});
 expect(w.told('publish-unsettled')).toHaveLength(deadline==='after'?1:0);
 w.hide(false);
 if(via==='start'){await w.restart();expect(published(w)).toEqual([{revision:1,kind:'pull_request'}])}
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 expect(w.log.filter(c=>c===w.post)).toHaveLength(1);
 both(w);
});

run('a pull request opened behind a 502, its retry refused as there is one already, still holds revision 2 until it shows',async w=>{
 w.hide(true);
 await w.release();
 w.answers.set(w.post,'gateway');
 for(let i=0;i<2;i++)expect((await w.publish()).a).toMatchObject({published:false});
 expect(events(w.h,'task.proposal_sent')).toHaveLength(2);
 expect(events(w.h,'task.proposal_refused')).toEqual([]);
 await w.second();
 expect((await w.publish()).e).toContain('got no clear answer');
 w.hide(false);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
});

// ---- The look at the deadline fails ----

for(const [how,answer] of failing.filter(([,a])=>a!==404))for(const later of ['accepted','not accepted'] as const)
run(`the hub's look at the deadline ${how} is made again by itself, the request ${later} by then`,async w=>{
 w.answers.set(w.post,'unanswered');
 await w.release();
 await until(w.h,()=>w.log.includes(w.post));
 await w.second();
 const n=w.log.length;
 w.answers.set(w.list,answer);
 await until(w.h,()=>!w.answers.has(w.list));
 // The failed look says nothing of the pull request, and nothing is taken from it.
 expect(w.told('publish-unsettled')).toEqual([]);
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1});
 if(later==='accepted'){
  await w.accept();
  await until(w.h,()=>w.draft().published_rev===2);
  both(w);
 }else{
  await until(w.h,()=>w.told('publish-unsettled').length>0);
  unsettled(w);
 }
},{autopublish:true,delays:[],settleMs:1500});

run('a look at the deadline GitHub refuses is said to the lead once, and draft_publish goes on from there',async w=>{
 w.answers.set(w.post,'unanswered');
 await w.release();
 await until(w.h,()=>w.log.includes(w.post));
 await w.second();
 w.answers.set(w.list,404);
 await until(w.h,()=>w.told('publish-unlooked').length>0);
 expect(w.told('publish-unlooked')).toEqual([expect.objectContaining({mentions:['lead'],revision:1,text:expect.stringContaining('GitHub response 404')})]);
 expect(w.opened).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1});
 await w.accept();
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
},{autopublish:true,delays:[],settleMs:1500});

for(const kept of [true,false])run(`what an older hub sent is not recorded: an empty lookup does not say it was refused, ${kept?'and its branch says which commit to rule out':'nor does its branch, gone before the commit was known'}`,async w=>{
 await sent(w,422);
 w.h.db.delete('event',{type:'task.proposal_sent'});w.h.db.delete('event',{type:'task.proposal_refused'});
 for(const e of w.h.db.find<{seq:number,data:string}>('event',{type:'draft.publishing'},{cols:['seq','data']}))w.h.db.update('event',{seq:e.seq},{data:JSON.stringify({...JSON.parse(e.data),tracked:undefined})});
 if(!kept)deleted(w);
 expect((await w.publish()).e).toContain(`the older hub's records do not show whether one was requested, and GitHub shows none, ${kept?'but one may still open':'its branch is gone and its commit is not known'}; `);
 unsettled(w,kept?'there':'gone');
 if(!kept)return;
 deleted(w);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
 own(w);
},{settleMs:0});

// ---- What an older hub's own records rule out ----

// Revision 1 refused by an older hub before it asked GitHub for anything: what makes it refuse, and what revision 2 needs then.
const unsent:Record<string,{o:Options,refused:RegExp,before?:(w:World)=>void,after?:(w:World)=>Promise<unknown>}>={
 'whose patch does not apply':{o:{first:{patch:rev1.replace('-export const a=1;','-export const a=0;')}},refused:/^Patch rejected: /},
 'whose migration line is invalid':{o:{repo:ray,first:{output:'Fixed.\nBREAKING CHANGE: none'}},refused:/^Patch rejected: .*migration/i,after:async w=>{
  const line=(await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6})).revisions[0].migration[0];
  await w.h.tool(w.lead,'draft_breaking',{repo:w.repo,number:6,revision:2,replaces:[{revision:1,index:line.index,digest:line.digest}],text:'use b instead of a',why:'It is b.'});
 }},
 'whose base is not proved':{o:{},refused:/^Skipped \(unproven-base\): /,before:w=>w.h.db.update('task',{id:w.t1},{ref:'main'})},
};
// The older hub's try, or tries, of revision 1, by draft_publish or by itself; then this hub on its database, and revision 2.
async function refused(w:World,kind:typeof unsent[string],o:{tries?:number,change?:(w:World)=>void}={}){
 kind.before?.(w);
 await w.release();
 for(let i=events(w.h,'draft.publishing').length;i<(o.tries??1);i++)expect((await w.publish()).a).toMatchObject({published:false});
 expect(w.task(w.t1).publish_error).toMatch(kind.refused);
 expect(w.writes().filter(c=>!/\/access_tokens$/.test(c))).toEqual([]);
 legacy(w);
 o.change?.(w);
 await w.restart();
 await w.reconnect();
 await w.second();
 await kind.after?.(w);
}
for(const [how,kind] of Object.entries(unsent))for(const by of ['draft_publish','the hub itself'] as const)for(const tries of [1,2])
run(`a revision 1 ${how}, refused by an older hub before it sent anything (${tries}x, first by ${by}), leaves revision 2 its own pull request`,async w=>{
 await refused(w,kind,{tries});
 expect(events(w.h,'draft.publishing').filter(e=>e.revision===1)).toHaveLength(tries);
 if(!w.draft().published_rev)expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
 own(w);
 expect([...w.told('publish-unsettled'),...w.told('publish-unlooked')]).toEqual([]);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 own(w);
},{...kind.o,autopublish:by==='the hub itself'});

run('an older hub\'s refused revision 1, settled by a draft_publish refused for something else, stays settled',async w=>{
 await refused(w,unsent['whose patch does not apply']!);
 const n=w.log.length;
 for(let i=0;i<2;i++)expect((await w.publish([77])).e).toContain('#77 is not a pull request Kinetic opened');
 expect(events(w.h,'task.publish_skipped')).toHaveLength(1);
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
 own(w);
},unsent['whose patch does not apply']!.o);

// What else such records can say. An earlier refusal excuses no later start, nor does a later one an earlier start.
const add=(w:World,type:string,subject:string,data:Record<string,unknown>)=>{w.h.db.insert('event',{ts:Date.now(),type,subject,data:JSON.stringify(data),public:0})};
const start=(w:World)=>add(w,'draft.publishing',`${w.repo}#6`,{...events(w.h,'draft.publishing')[0],seq:undefined});
const outcome=(w:World,type:string,data:Record<string,unknown>)=>add(w,type,String(w.t1),data);
const answer=(w:World)=>add(w,'action.draft_publish',`${w.repo}#6`,{repo:w.repo,number:6,revision:1,published:false});
const rejected={error:'The patch changes nothing',step:'pull_request',attempt:1};
const forget=(w:World,...types:string[])=>{for(const type of types)w.h.db.delete('event',{type})};
const unknown:Record<string,(w:World)=>void>={
 'a later start without an outcome':start,
 'a later start with an outcome but no answer, as of a hub stopped and started again':w=>{start(w);outcome(w,'task.patch_rejected',rejected)},
 'an earlier start without an answer':w=>{forget(w,'action.draft_publish');start(w);outcome(w,'task.patch_rejected',rejected);answer(w)},
 'a later task_republish without an outcome':w=>outcome(w,'task.republish',{tries:0}),
 'an answer, and no outcome':w=>forget(w,'task.patch_rejected'),
 'an outcome, and no answer':w=>forget(w,'action.draft_publish'),
 'neither':w=>forget(w,'task.patch_rejected','action.draft_publish'),
 'the answer to another revision':w=>{forget(w,'action.draft_publish');add(w,'action.draft_publish',`${w.repo}#6`,{repo:w.repo,number:6,revision:2,published:false})},
 'a refusal of the hub\'s own before it started':w=>{forget(w,'action.draft_publish');add(w,'action.autopublish',`${w.repo}#6`,{draft:events(w.h,'draft.publishing')[0].draft,revision:1,published:false,error:'GitHub response 502'})},
 'a failure too':w=>{start(w);outcome(w,'task.publish_failed',{error:'connection reset',tries:1});answer(w)},
 'a failure before':w=>{forget(w,'task.patch_rejected','action.draft_publish');outcome(w,'task.publish_failed',{error:'GitHub response 502',tries:1});answer(w);start(w);outcome(w,'task.patch_rejected',rejected);answer(w)},
 'an outcome after the answer':w=>outcome(w,'task.patch_rejected',rejected),
 ...Object.fromEntries(['superseded','too-old','item-closed','stale','something-new'].map(reason=>[`a skip as ${reason}`,(w:World)=>{start(w);outcome(w,'task.publish_skipped',{reason,detail:'x'});answer(w)}])),
 'a rejection for what an earlier try left':w=>{start(w);outcome(w,'task.patch_rejected',{...rejected,error:'Rayforce dev: existing branch does not match the reviewed tree'});answer(w)},
};
for(const [what,change] of Object.entries(unknown))run(`an older hub's refused revision 1 whose records have ${what} is not known: revision 2 stays refused until its pull request shows`,async w=>{
 await refused(w,unsent['whose patch does not apply']!,{change});
 const n=w.log.length;
 for(let i=0;i<2;i++){
  expect((await w.publish()).e).toContain('its branch is gone and its commit is not known');
  await w.restart();
 }
 expect(w.writes(n)).toEqual([]);
 expect(w.opened).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1});
 expect(w.task(w.t1).publish_error).not.toContain('superseded');
},{...unsent['whose patch does not apply']!.o,settleMs:0});

run('the request of an older hub stopped while it waited is not excused by its refusal at the next start: its pull request is adopted once it shows',async w=>{
 w.hide(true);
 await w.release();
 w.answers.set(w.post,'lost');
 await w.publish();
 w.cut();
 legacy(w);
 forget(w,'action.draft_publish');
 outcome(w,'task.publish_skipped',{reason:'unproven-base',detail:'x'});
 const branch=deleted(w);
 await w.restart();
 await w.reconnect();
 await w.second();
 const n=w.log.length;
 expect((await w.publish()).e).toContain('its commit is not known');
 expect(w.writes(n)).toEqual([]);
 w.gh.refs.set(`${w.repo} kinetic/task-${w.t1}`,branch.head);
 w.hide(false);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
});

run('a revision 1 an older hub refused and this one sent, refused by GitHub, leaves revision 2 its own pull request',async w=>{
 unsent['whose base is not proved']!.before!(w);
 const ref=w.gh.refs.get(`${w.repo} main`)!;
 await w.release();
 await w.publish();
 legacy(w);
 await w.restart();
 await w.reconnect();
 w.h.db.update('task',{id:w.t1},{ref});
 for(const how of ['task_republish','draft_publish'] as const){
  w.answers.set(w.post,422);
  if(how==='task_republish')await w.h.tool(w.lead,how,{task:String(w.t1)});
  else expect((await w.publish()).a).toMatchObject({published:false});
  expect(w.task(w.t1).publish_error).toContain('422');
 }
 await w.second();
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
 own(w);
});

run('a list GitHub garbled is no empty one, also after a refusal',async w=>{
 await sent(w,422);
 w.answers.set(w.list,{body:{message:'odd'}});
 expect((await w.publish()).e).toContain('Invalid list of the pull requests');
 expect(w.opened).toEqual([]);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2});
 own(w);
});

run('a pull request closed before the hub knew of it is recorded, takes no revision, and no other opens',async w=>{
 await sent(w,'lost');
 w.items.find(i=>i.pr?.headRef===`kinetic/task-${w.t1}`)!.state='closed';
 const n=w.log.length;
 expect((await w.publish()).e).toContain(`is closed (pull request closed): its pull request is ${w.opened[0]}`);
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'closed',published_rev:1,pull_url:w.opened[0]!});
});

run('a pull request someone pushed on is not taken over, and no other opens',async w=>{
 await sent(w,'lost');
 const pr=w.items.find(i=>i.pr?.headRef===`kinetic/task-${w.t1}`)!.pr!,sha='c'.repeat(40);
 w.gh.commits.set(sha,{...w.gh.commits.get(pr.head)!,parents:[pr.head]});
 pr.head=sha;w.gh.refs.set(`${w.repo} ${pr.headRef}`,sha);
 const n=w.log.length;
 expect((await w.publish()).e).toContain('which Kinetic cannot take over');
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1});
});

// ---- Consolidations ----

for(const marked of [false,true])for(const via of ['draft_publish','start'] as const)run(`a ${marked?'marked ':''}consolidation's pull request is adopted by the ${via} and closes what it replaces, once`,async w=>{
 await sent(w,'lost',[900]);
 expect(w.closed()).toEqual([]);
 if(via==='start'){await w.restart();expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);expect(w.closed()).toEqual([900])}
 // Named again, or not: what revision 1 replaced is no new list.
 expect((await w.publish(via==='start'?undefined:[900])).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
 expect(w.closed()).toEqual([900]);
 expect(w.gh.comments.get(`${w.repo}#900`)).toHaveLength(1);
 expect(events(w.h,'draft.superseded')).toEqual([expect.objectContaining({closed:[900],pull_url:w.opened[0]!})]);
 await w.restart();
 expect(w.gh.comments.get(`${w.repo}#900`)).toHaveLength(1);
 expect(w.told('supersedes-left-open')).toEqual([]);
},{sources:[900],marked});

// Nothing written to these, and the lead told of them once.
function leftOpen(w:World,numbers:number[],why:string){
 for(const n of numbers){
  expect(w.items.find(i=>i.number===n)!.state??'open').toBe('open');
  expect(w.gh.comments.get(`${w.repo}#${n}`)??[]).toEqual([]);
 }
 expect(w.told('supersedes-left-open')).toEqual([expect.objectContaining({mentions:['lead'],revision:1,text:expect.stringContaining(why)})]);
 for(const n of numbers)expect(w.told('supersedes-left-open')[0].text).toContain(`#${n} (`);
}

for(const repo of [plain,ray])for(const marked of [false,true])for(const via of ['draft_publish','start'] as const)for(const who of ['kinetic','person'] as const)
run(`on ${repo}, a ${marked?'marked ':''}consolidation's source that ${who==='person'?'a person pushed on':'moved'} since stays open when the ${via} adopts its pull request; one that did not closes`,async w=>{
 await sent(w,'lost',[900,901]);
 w.move(900,who);
 if(via==='start'){await w.restart();expect(published(w)).toEqual([{revision:1,kind:'pull_request'}])}
 const r=await w.publish(via==='start'?undefined:[900,901]);
 expect(r.e).toBe('');
 both(w);
 expect(w.closed()).toEqual([901]);
 // What moved on is not in it, nor is it credited.
 for(const [sha,c] of w.gh.commits)if(sha!=='a'.repeat(40)&&sha!=='b'.repeat(40))expect(c.message).not.toContain('erin');
 leftOpen(w,[900],'what was pushed since is not in it');
 expect(events(w.h,'draft.superseded')).toEqual([expect.objectContaining({closed:[901],failed:[expect.objectContaining({number:900,left:true})]})]);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 leftOpen(w,[900],'#900 (');
},{repo,sources:[900,901],marked});

run('a source marked again at its new head for revision 2 is still not what revision 1 carries',async w=>{
 await sent(w,'lost',[900]);
 w.move(900);
 expect(await w.mark()).toMatchObject({revision:2,sources:[{number:900,head:'a'.repeat(40)}]});
 await w.review();
 expect((await w.publish([900])).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
 leftOpen(w,[900],'what was pushed since is not in it');
},{sources:[900],marked:true});

for(const marked of [false,true])for(const how of ['closed','merged'] as const)for(const via of ['draft_publish','start','draft_publish of revision 1'] as const)
run(`a ${marked?'marked ':''}consolidation's pull request already ${how} is recorded by the ${via} and ${how==='closed'?'closes nothing':'closes what it replaces'}`,async w=>{
 const same=via==='draft_publish of revision 1';
 await w.release();
 w.answers.set(w.post,'lost');
 await w.publish([900]);
 if(!same)await w.second();
 const i=w.items.find(i=>i.pr?.headRef===`kinetic/task-${w.t1}`)!,n=w.log.length;
 i.state='closed';if(how==='merged')i.pr!.merged=true;
 if(via==='start')await w.restart();
 else await w.publish([900]);
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
 expect(w.opened).toHaveLength(1);
 if(how==='merged'){
  expect(w.closed()).toEqual([900,i.number]);
  expect(w.told('supersedes-left-open')).toEqual([]);
  return;
 }
 expect(w.writes(n)).toEqual([]);
 leftOpen(w,[900],'is closed, unmerged: it replaces nothing');
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 leftOpen(w,[900],'#900 (');
},{sources:[900],marked});

run('a source that moved since revision 1 was first sent stays open when revision 1 is asked for again',async w=>{
 await w.release();
 w.answers.set(w.post,'lost');
 await w.publish([900]);
 w.move(900);
 expect((await w.publish([900])).a).toMatchObject({published:true,revision:1,superseded:[],not_closed:[expect.objectContaining({number:900,left:true})]});
 leftOpen(w,[900],'what was pushed since is not in it');
},{sources:[900]});

// Someone's pull request from revision 1's branch, at the commit Kinetic sent, while its own request is not answered (#272).
for(const repo of [plain,ray])for(const base of ['release','its target'] as const)for(const marked of [false,true])for(const names of [true,false])
run(`on ${repo}, the only pull request of a ${marked?'marked ':''}consolidation's branch is one into ${base} ${names?'a person opened':'GitHub names no author of'}: it is not adopted and nothing closes; Kinetic's, accepted late, is and does`,async w=>{
 await sent(w,'unanswered',[900]);
 const headRef=`kinetic/task-${w.t1}`,into=base==='release'?base:repo===ray?'dev':'main';
 w.items.push({number:77,title:'Mine',body:'See #6.',labels:[],user:(names?{id:5,login:'carol'}:undefined) as typeof user,pr:{head:w.gh.refs.get(`${w.repo} ${headRef}`)!,headRef,base:into,mergeableState:'clean'}});
 const n=w.log.length;
 for(let i=0;i<2;i++){
  await w.restart();
  expect((await w.publish()).e).toContain(base==='release'?`is into release, not ${repo===ray?'dev':'main'}`:"was not opened by Kinetic's App (kinetic[bot])");
  expect(w.writes(n)).toEqual([]);
  expect(w.closed()).toEqual([]);
  expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1,pull_url:null,published_rev:null});
  expect(events(w.h,'draft.superseded')).toEqual([]);
 }
 expect(w.told('publish-unlooked')).toHaveLength(1);
 const theirs=w.items.splice(w.items.findIndex(i=>i.number===77),1)[0]!;
 await w.accept();
 w.items.push(theirs);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit',pull_url:w.opened[0]!});
 both(w);
 expect(w.closed()).toEqual([900]);
},{repo,sources:[900],marked});

// The commit it sent is on record: another, though of the same base and tree, is not it (#272).
for(const same of [false,true])run(`a consolidation whose head ${same?'is the commit Kinetic sent is recorded for revision 1 asked for again, and closes what it replaces':'someone replaced is not recorded for revision 1 asked for again, and closes nothing'}`,async w=>{
 await w.release();
 w.answers.set(w.post,'lost');
 await w.publish([900]);
 if(same){
  expect((await w.publish([900])).a).toMatchObject({published:true,revision:1,superseded:[900]});
  expect(w.closed()).toEqual([900]);
  return;
 }
 const pr=w.items.find(i=>i.pr?.headRef===`kinetic/task-${w.t1}`)!.pr!,sha='e'.repeat(40);
 w.gh.commits.set(sha,{...w.gh.commits.get(pr.head)!});
 pr.head=sha;w.gh.refs.set(`${w.repo} ${pr.headRef}`,sha);
 const n=w.log.length;
 for(let i=0;i<2;i++){
  expect((await w.publish([900])).a).toMatchObject({published:false,error:expect.stringContaining(`its head is ${sha.slice(0,12)}, not `)});
  await w.restart();
 }
 expect(w.writes(n)).toEqual([]);
 expect(w.closed()).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_url:null,published_rev:null});
 expect(w.gh.refs.get(`${w.repo} ${pr.headRef}`)).toBe(sha);
 expect(events(w.h,'draft.superseded')).toEqual([]);
},{sources:[900]});

for(const [how,change] of Object.entries<(w:World)=>void>({
 'whose sources\' heads an older hub did not record':w=>{for(const e of w.h.db.find<{seq:number,data:string}>('event',{type:'draft.publishing'},{cols:['seq','data']}))w.h.db.update('event',{seq:e.seq},{data:JSON.stringify({...JSON.parse(e.data),sources:undefined})})},
 'whose commit an older hub did not record':w=>{w.h.db.delete('event',{type:'task.proposal_sent'})},
}))for(const via of ['draft_publish','start'] as const)run(`a consolidation ${how} is recorded by the ${via} and closes nothing`,async w=>{
 await sent(w,'lost',[900]);
 change(w);
 if(via==='start')await w.restart();
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
 expect(w.closed()).toEqual([]);
 leftOpen(w,[900],'not known');
},{sources:[900],marked:true});

// As an older hub recorded a publication it started: no heads, and none of its requests.
function legacy(w:World){
 for(const e of w.h.db.find<{seq:number,data:string}>('event',{type:'draft.publishing'},{cols:['seq','data']}))w.h.db.update('event',{seq:e.seq},{data:JSON.stringify({...JSON.parse(e.data),sources:undefined,tracked:undefined})});
 for(const type of ['task.proposal_sent','task.proposal_refused'])w.h.db.delete('event',{type});
}
// One an older hub started, whose request GitHub refused; the hub, upgraded, tried it again at its start, refused too.
async function upgraded(w:World){
 await w.release();
 w.answers.set(w.post,422);
 await w.publish([900]);
 legacy(w);
 w.answers.set(w.post,422);
 await w.restart();
 await w.reconnect();
 expect(w.opened).toEqual([]);
}

// What the retry reads is not what the source was when the older hub started: never a pin.
for(const via of ['draft_publish of revision 1','draft_publish','start'] as const)
run(`a source that moved after an older hub started its consolidation, which this hub tried again since, stays open when its pull request ${via==='draft_publish of revision 1'?'opens':`is adopted by the ${via}`}`,async w=>{
 await upgraded(w);
 w.move(900);
 if(via==='draft_publish of revision 1'){
  expect((await w.publish([900])).a).toMatchObject({published:true,revision:1,superseded:[],not_closed:[expect.objectContaining({number:900,left:true})]});
 }else{
  w.answers.set(w.post,'lost');
  expect((await w.publish([900])).a).toMatchObject({published:false});
  expect(events(w.h,'draft.publishing').at(-1).sources).toEqual([{number:900,head:'a'.repeat(40)}]);
  await w.second();
  if(via==='start')await w.restart();
  expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
  both(w);
 }
 expect(w.closed()).toEqual([]);
 leftOpen(w,[900],'is not known (an older hub started it)');
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
},{sources:[900]});

for(const moved of [false,true])for(const via of ['draft_publish of revision 1','draft_publish','start'] as const)
run(`a marked consolidation an older hub started and this one tried again closes nothing, its source ${moved?'moved since':'where it was'}, by the ${via}`,async w=>{
 await upgraded(w);
 w.answers.set(w.post,'lost');
 await w.publish([900]);
 expect(w.opened).toHaveLength(1);
 if(moved)w.move(900);
 if(via==='draft_publish of revision 1'){
  const n=w.log.length,r=await w.publish([900]);
  // Its mark holds the source where it was: refused as before, nothing written.
  if(moved){expect(r.e).toContain('moved since the draft was marked as a consolidation');expect(w.writes(n)).toEqual([]);expect(w.closed()).toEqual([]);return}
  expect(r.a).toMatchObject({published:true,revision:1,superseded:[],not_closed:[expect.objectContaining({number:900,left:true})]});
 }else{
  await w.second();
  if(via==='start'){await w.restart();expect(published(w)).toEqual([{revision:1,kind:'pull_request'}])}
  expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
  both(w);
 }
 expect(w.closed()).toEqual([]);
 leftOpen(w,[900],'is not known (an older hub started it)');
},{sources:[900],marked:true});

run('a pull request that only a later try of revision 1 names is pinned where that try read it',async w=>{
 // #900 fixes the issue only once revision 1 was sent.
 const at=(number:number)=>w.h.db.update('task',{pull_url:`https://github.com/${w.repo}/pull/900`},{number});
 at(7);
 await w.release();
 w.answers.set(w.post,422);
 await w.publish();
 at(6);
 expect((await w.publish([900])).a).toMatchObject({published:true,revision:1,superseded:[900]});
 expect(w.closed()).toEqual([900]);
 expect(w.told('supersedes-left-open')).toEqual([]);
},{sources:[900]});

// Revision 1 of a consolidation held at a call, meanwhile what is done before it goes on.
async function during(w:World,call:string,meanwhile:()=>void){
 await w.release();
 const q=w.pause(call),first=w.publish([900,901]);
 await q.there;
 meanwhile();
 q.go();
 return first;
}
for(const repo of [plain,ray])for(const marked of [false,true])for(const at of ['refs','post'] as const)for(const who of ['kinetic','person',null] as const)
run(`on ${repo}, a ${marked?'marked ':''}consolidation held at ${at==='refs'?'POST git/refs':'POST pulls'} ${who?`leaves the source ${who==='person'?'a person pushed on':'that moved'} meanwhile open, and closes the other`:'closes both sources, unchanged'}`,async w=>{
 const r=await during(w,w[at],()=>{if(who)w.move(900,who)});
 expect(r.e).toBe('');
 expect(r.a).toMatchObject({published:true,revision:1,pull_url:w.opened[0]!,superseded:who?[901]:[900,901]});
 expect(r.a!.not_closed).toEqual(who?[expect.objectContaining({number:900,left:true})]:undefined);
 expect(w.closed()).toEqual(who?[901]:[900,901]);
 for(const n of w.closed())expect(w.gh.comments.get(`${w.repo}#${n}`)).toHaveLength(1);
 if(who)leftOpen(w,[900],'what was pushed since is not in it');
 else expect(w.told('supersedes-left-open')).toEqual([]);
 expect(w.log.filter(c=>c===w.post)).toHaveLength(1);
 // The receipt is whole: revision 2 goes on it, crediting no one for what is not in it.
 await w.second();
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
 expect(w.gh.commits.get(w.draft().pushed_sha!)!.message).not.toContain('erin');
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
},{repo,sources:[900,901],marked});

// Each is read right before it closes, not once before all of them.
for(const marked of [false,true])for(const adopted of [false,true])run(`a source that moves while another of a ${marked?'marked ':''}consolidation ${adopted?'adopted for revision 2':'just opened'} closes stays open`,async w=>{
 const comment=`POST /repos/${w.repo}/issues/900/comments`;
 if(adopted){
  await sent(w,'lost',[900,901]);
  const q=w.pause(comment),r=w.publish();
  await q.there;
  w.move(901);
  q.go();
  expect((await r).a).toMatchObject({published:true,revision:2,kind:'commit'});
  both(w);
 }else expect((await during(w,comment,()=>w.move(901))).a).toMatchObject({published:true,revision:1,superseded:[900]});
 expect(w.closed()).toEqual([900]);
 leftOpen(w,[901],'what was pushed since is not in it');
},{sources:[900,901],marked});

const unread:[string,Answer][]=[['502',502],['403',403],['no answer','unanswered'],['garbled',{body:{}}],['404',404]];
for(const [how,answer] of unread)for(const via of ['in flight','draft_publish','start'] as const)
run(`a source whose last read fails (${how}) stays open, the other closes and the receipt is kept, ${via==='in flight'?'its publication in flight':`adopted by the ${via}`}`,async w=>{
 const read=`GET /repos/${w.repo}/pulls/900`;
 if(via==='in flight'){
  const r=await during(w,w.post,()=>{w.answers.set(read,answer)});
  expect(r.a).toMatchObject({published:true,revision:1,superseded:[901],not_closed:[expect.objectContaining({number:900,left:true})]});
  expect(w.draft()).toMatchObject({state:'published',pull_task:w.t1,pull_url:w.opened[0]!,published_rev:1});
 }else{
  await sent(w,'lost',[900,901]);
  w.answers.set(read,answer);
  if(via==='start'){await w.restart();expect(published(w)).toEqual([{revision:1,kind:'pull_request'}])}
  expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
  both(w);
 }
 expect(w.answers.has(read)).toBe(false);
 expect(w.closed()).toEqual([901]);
 leftOpen(w,[900],how==='404'?'its head is gone':'its head could not be read');
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 leftOpen(w,[900],'#900 (');
},{sources:[900,901]});

run('supersedes named by revision 2 only closes nothing and is refused naming the adopted pull request; without it revision 2 goes out',async w=>{
 // #900 fixes the issue only once revision 1 was sent.
 w.h.db.update('task',{pull_url:`https://github.com/${w.repo}/pull/900`},{number:7});
 await sent(w,'lost');
 w.h.db.update('task',{pull_url:`https://github.com/${w.repo}/pull/900`},{number:6});
 const n=w.log.length;
 expect((await w.publish([900])).e).toBe(`supersedes applies to a draft's first publication; ${w.repo}#6 is published as ${w.opened[0]}`);
 expect(w.writes(n)).toEqual([]);
 expect(w.closed()).toEqual([]);
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 both(w);
},{sources:[900]});

run('a consolidation held meanwhile closes nothing at a start',async w=>{
 await sent(w,'lost',[900]);
 await w.h.tool(w.lead,'draft_hold',{repo:w.repo,number:6,why:'Wait.'});
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.closed()).toEqual([]);
 expect(w.task(w.t1).publish_error).not.toContain('superseded');
 await w.release();
 await w.publish();
 both(w);
 expect(w.closed()).toEqual([900]);
},{sources:[900]});

// ---- Rayforce dev ----

for(const sources of [[],[900]])run(`on Rayforce dev revision 1's pull request${sources.length?', a consolidation,':''} is adopted after revision 2 was reviewed and its notes corrected`,async w=>{
 await sent(w,'lost',sources.length?sources:undefined);
 // A correction made for revision 2 changes the notes from then on, not the commit already there.
 const st=await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6}),line=st.revisions[0].migration[0];
 await w.h.tool(w.lead,'draft_breaking',{repo:w.repo,number:6,revision:2,replaces:[{revision:1,index:line.index,digest:line.digest}],text:'use c instead of a',why:'It is c now.'});
 const r=await w.publish();
 expect(r.e).toBe('');
 both(w);
 expect(w.closed()).toEqual(sources);
 expect(w.items.find(i=>i.number===w.gh.pulls[0]!.number)!.body).toContain('Reviewed inside Kinetic at draft revision 1: ');
},{repo:ray,sources});

run('on Rayforce dev revision 2, asked for while revision 1 closes what it replaces, credits no one for what moved since',async w=>{
 const q=w.pause(`POST /repos/${w.repo}/issues/900/comments`);
 await sent(w,'lost',[900,901]);
 const one=w.publish();
 await q.there;
 expect(w.draft().state).toBe('published');
 w.move(901);
 const two=w.publish();
 await Bun.sleep(150);
 q.go();
 for(const r of await Promise.all([one,two]))if(r.e)expect(r.e).toContain(`revision 2 is on ${w.opened[0]} already`);
 both(w);
 expect(w.gh.commits.get(w.draft().pushed_sha!)!.message).not.toContain('erin');
 leftOpen(w,[901],'what was pushed since is not in it');
},{repo:ray,sources:[900,901]});

run('on Rayforce dev a consolidation an older hub started is refused once its source moved, saying so',async w=>{
 await sent(w,'lost',[900]);
 legacy(w);
 for(const e of w.h.db.find<{seq:number,data:string}>('event',{type:'task.proposal_prepared'},{cols:['seq','data']}))w.h.db.update('event',{seq:e.seq},{data:JSON.stringify({...JSON.parse(e.data),credited:undefined})});
 w.move(900);
 const n=w.log.length;
 expect((await w.publish()).e).toContain('or #900, which it replaces, moved since');
 expect(w.writes(n)).toEqual([]);
 expect(w.opened).toHaveLength(1);
 expect(w.closed()).toEqual([]);
},{repo:ray,sources:[900]});

const changed:Record<string,(w:World,i:World['items'][number])=>void>={
 title:(_,i)=>{i.title='Something else'},
 description:(_,i)=>{i.body=i.body!.replace('Review it like any contribution.','Merge it now.')},
 'line of verdicts':(_,i)=>{i.body=i.body!.replace('at draft revision 1: ','at draft revision 1: fixes #7, ')},
 head:(w,i)=>{const sha='d'.repeat(40);w.gh.commits.set(sha,{...w.gh.commits.get(i.pr!.head)!});i.pr!.head=sha},
 tree:(w,i)=>recommit(w,i,{tree:w.gh.commits.get(w.gh.refs.get(`${ray} dev`)!)!.tree}),
 'commit message':(w,i)=>recommit(w,i,{message:'fix: something else'}),
};
function recommit(w:World,i:World['items'][number],o:{tree?:string,message?:string}){
 const c=w.gh.commits.get(i.pr!.head)!;
 w.gh.commits.set(i.pr!.head,{...c,...o});
}
for(const [what,change] of Object.entries(changed))for(const gone of [false,true])run(`on Rayforce dev revision 1's pull request with another ${what}${gone?', its branch deleted,':''} is refused, and no other opens`,async w=>{
 await sent(w,'lost');
 change(w,w.items.find(i=>i.pr?.headRef===`kinetic/task-${w.t1}`)!);
 if(gone)deleted(w);
 const n=w.log.length;
 expect((await w.publish()).e).toContain('which Kinetic cannot take over');
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.opened).toHaveLength(1);
 expect(w.draft()).toMatchObject({state:'open',pull_task:w.t1,pull_url:null});
},{repo:ray});
};
