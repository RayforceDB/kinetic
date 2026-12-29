import {test,expect} from 'bun:test';
import {Ancestry,onTarget,parentIs,startsOn,type Get} from './ancestry';
import {createToken} from './tokens';
import {LEAD_WIRE} from '../shared/bus';
import {githubApp} from './github-app';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// Issue proposals on history their target branch no longer has (#176, HUB.md, Displaced history): the target rewritten
// (from an older commit of its own, or from a new root) or rolled back under a proposal, on every path that publishes,
// revises or merges one; the target only moved ahead, which must change nothing; a comparison GitHub does not answer;
// and saved bases that prove nothing. All on the fake GitHub, with barriers instead of sleeps for what happens mid-way.

const octo='octo/project',ray='RayforceDB/rayforce',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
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

type Change='rewritten from a shared ancestor'|'rewritten from a new root'|'rolled back'|'ahead';
const gone=['rewritten from a shared ancestor','rewritten from a new root','rolled back'] as const;
const denied='is no longer on',unproven='cannot prove which history',unchecked='Could not check';

// Issue #6's draft, revision 1 approved and not published; its base (base) is the target's second commit.
// held: the hub publishes by itself, and the draft is held.
// hub: the hub may publish by itself; the draft is published by the lead first, its project's autopublish off.
async function world(o:{repo?:string,delays?:number[],held?:boolean,hub?:boolean}={}){
 const repo=o.repo??octo,main=repo===ray?'dev':'main',gh=fakeGitHub(),mainKey=`${repo} ${main}`;
 const root=gh.addRepo(9,{id:100,full_name:repo,default_branch:main,files:{'src/a.ts':'export const a=0;\n','README.md':'# Project\n','GENERATED.md':'old\n'}});
 const base=gh.push(repo,main,{'src/a.ts':'export const a=1;\n'});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 // down: a call that starts so gets no answer at all.
 const net={down:null as string|null};
 const fetch=(async(input:string,init:RequestInit={})=>{
  if(net.down&&`${init.method??'GET'} ${new URL(input).pathname}`.startsWith(net.down))throw Error('connection reset');
  return gh.fetch(input,init);
 }) as typeof globalThis.fetch;
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:o.held===true||o.hub===true,prStatus:{delayMs:0},publish:{delays:o.delays??[]},...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 if(o.hub)await h.tool(op,'project_set',{repo,autopublish:'off'});
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 const task=Number((await finish(h,c,'Fixed.',rev1)).task);
 if(o.held)await h.tool(lead,'draft_hold',{repo,number:6,why:'Not yet.'});
 await finish(h,c,approve);
 const branch=`kinetic/task-${task}`,key=`${repo} ${branch}`;
 const w={gh,h,net,repo,main,root,base,task,branch,key,lead,op,c,
  draft:()=>h.db.get<{id:number,state:string,base_ref:string,pushed_sha:string|null,pending_sha:string|null,published_rev:number|null}>('draft',{})!,
  compares:`GET /repos/${repo}/compare/`,
  // What was sent to the repository since n calls (all of them by default).
  // The hub stopped and started again on the same database.
  async restart(){await h.stop();w.h=h=await start(h.db);await h.hub.start();await settle(h)},
  writes:(n=0)=>gh.calls.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  target(how:Change){
   if(how==='rolled back'){gh.refs.set(mainKey,root);return root}
   const sha=gh.push(repo,main,{'GENERATED.md':null});
   if(how!=='ahead')gh.commits.get(sha)!.parents=how==='rewritten from a new root'?[]:[root];
   return sha;
  },
  publish:()=>h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'}),
  // Everything the hub and GitHub keep of the work.
  kept:()=>JSON.stringify([gh.refs.get(key)??null,gh.pulls.length,h.db.find('draft_revision',{},{order:[['n','asc']]}),h.db.get('draft',{},{cols:['state','base_ref','pushed_sha','pending_sha','pending_rev','published_rev','pull_url']}),
   h.db.get('task',{id:task},{cols:['patch','state','pull_url']})]),
  // The published pull request as GitHub has it from now on.
  opened(){
   const p=gh.pulls[0]!;
   gh.items.get(repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(key)!,headRef:branch,base:main,mergeableState:'clean'}});
   return p.number;
  },
  async published(){expect(await w.publish()).toMatchObject({published:true,revision:1});return w.opened()},
  async revise(){
   await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Docs too.'});
   await finish(h,c,'Docs too.',rev2);
   await finish(h,c,approve);
  },
  item:()=>gh.items.get(repo)!.find(i=>i.pr)!,
  // The target changed a line the draft changes: the hub gives a round on the new head, whose revision 2 is based there.
  async refresh(){
   const head=gh.refs.get(mainKey)!,now=gh.fileAt(repo,main,'src/a.ts')!.trim();
   w.item().pr!.mergeable=false;
   await h.hub.pipeline.pullConflict(w.draft().id);
   await settle(h);
   const a=await finish(h,c,'Brought up to date.',diff('src/a.ts',now,'export const a=9;'));
   expect(a.ref).toBe(head);
   await finish(h,c,approve);
   w.item().pr!.mergeable=true;
   expect(w.draft()).toMatchObject({base_ref:head});
  },
  merge:(x:Record<string,unknown>={})=>h.tool(op,'item_merge',{repo,number:gh.pulls[0]!.number,...x}),
  puts:()=>gh.calls.filter(x=>x.startsWith('PUT ')&&x.endsWith('/merge')).length,
  // Auto-merge on, and the pull request's checks as they become known: each is a change pr.status tells. Turned on while
  // the pull request is not ready: the status check its publication started, still to come, cannot start an attempt first.
  async automerge(){
   await w.checks('failure');
   await h.tool(op,'project_set',{repo,automerge:'kinetic'});
   await w.checks('success');
  },
  async checks(conclusion:'failure'|'success'){
   gh.checkRuns.set(w.item().pr!.head,[{name:'ci',status:'completed',conclusion}]);
   await h.hub.prs.check(repo,w.item().number);
   await settle(h);
  },
  merged:()=>events(h,'action.automerge'),
 };
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Parameters<typeof world>[0]={})=>test(`displaced history: ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
});
// The hub's one note in room #N with text wakes the lead: addressed to it (for) in its event and in the stored message.
function wakes(w:World,number:number,text:string,also:string){
 const notes=w.h.db.find<{seq:number,subject:string,data:string}>('event',{type:'room.message'},{order:'seq',cols:['seq','subject','data']})
  .map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)})).filter(m=>String(m.text).includes(text));
 expect(notes).toEqual([expect.objectContaining({subject:`#${w.repo}/${number}`,kind:'note',mentions:['lead'],for:LEAD_WIRE,text:expect.stringContaining(also)})]);
 expect(notes[0].text).toContain('@lead');
 expect(w.h.db.find<{for_lead:number}>('message',{seq:notes[0].seq},{cols:['for_lead']})).toEqual([{for_lead:1}]);
}
// f refused, with nothing sent to GitHub and everything kept.
async function refused(w:World,f:()=>Promise<any>,text:string,also:string[]=[]){
 const kept=w.kept(),n=w.gh.calls.length;
 const out=await f().then(x=>String(x.error),(e:Error)=>e.message);
 expect(out).toContain(text);
 for(const other of [denied,unproven,unchecked])if(other!==text)expect(out).not.toContain(other);
 for(const x of also)expect(out).toContain(x);
 expect(w.writes(n)).toEqual([]);
 expect(w.kept()).toBe(kept);
}
// A first try that left its branch (and, on Rayforce dev, the prepared commit) without a pull request.
async function leftBranch(w:World){
 w.gh.limits.fail={call:`POST /repos/${w.repo}/pulls`,status:502,times:1};
 expect(await w.publish()).toMatchObject({published:false});
 expect(w.gh.refs.has(w.key)).toBe(true);
 expect(w.gh.pulls).toEqual([]);
}

// ---- The target rewritten or rolled back ----

for(const how of gone){
 run(`${how}: first publication, tried again and forced, writes nothing`,async w=>{
  w.target(how);
  await refused(w,w.publish,denied,['Nothing more was written to GitHub','HUB.md, Displaced history']);
  expect(events(w.h,'task.publish_skipped').at(-1)).toMatchObject({reason:'displaced-base'});
  await refused(w,w.publish,denied);
  await refused(w,()=>w.h.tool(w.op,'task_republish',{task:String(w.task),force:true}),denied);
  expect(w.draft()).toMatchObject({state:'open',base_ref:w.base});
  expect(w.gh.refs.has(w.key)).toBe(false);
 });
 run(`${how}: a branch an earlier try left opens no pull request`,async w=>{
  await leftBranch(w);
  w.target(how);
  await refused(w,w.publish,denied);
 });
 run(`${how}: a prepared commit of Rayforce dev opens no pull request`,async w=>{
  await leftBranch(w);
  expect(events(w.h,'task.proposal_prepared')).toHaveLength(1);
  w.target(how);
  await refused(w,w.publish,denied);
 },{repo:ray});
 run(`${how}: a pull request whose answer was lost is not recorded`,async w=>{
  await leftBranch(w);
  w.gh.items.get(w.repo)!.push({number:1000,title:'Fix #6',labels:[],user,pr:{head:w.gh.refs.get(w.key)!,headRef:w.branch}});
  w.target(how);
  await refused(w,w.publish,denied);
 });
 run(`${how}: a later revision is not pushed`,async w=>{
  await w.published();
  await w.revise();
  w.target(how);
  await refused(w,w.publish,denied,['Revision 2 was not pushed']);
 });
 run(`${how}: item_merge refuses, with force too, and auto-merge does`,async w=>{
  await w.published();
  w.target(how);
  await refused(w,()=>w.merge(),denied,['was not merged']);
  await refused(w,()=>w.merge({force:true}),denied);
  await w.automerge();
  // Rolled back past what the draft changes, the pull request conflicts with the target by the hub's own merge (#332): never ready.
  const stuck=how==='rolled back';
  expect((await w.h.hub.prs.get(w.repo,w.item().number,true)).blockers.map(b=>b.kind).includes('base-conflict')).toBe(stuck);
  expect(w.merged()).toEqual(stuck?[]:[expect.objectContaining({head:w.item().pr!.head,error:expect.stringContaining(denied)})]);
  // Refused once at this head: ready again starts no other attempt.
  await w.checks('failure');await w.checks('success');
  expect(w.merged()).toHaveLength(stuck?0:1);
  expect(w.puts()).toBe(0);
 });
 for(const repo of [octo,ray])run(`${how} while the commit is built: no branch, no pull request (${repo})`,async w=>{
  const built=w.gh.hold(`POST /repos/${repo}/git/commits`),out=w.publish();
  await built.reached;
  w.target(how);
  built.release();
  expect((await out).error).toContain(denied);
  expect(w.writes().filter(x=>/\/git\/refs|\/pulls/.test(x))).toEqual([]);
  expect(w.gh.refs.has(w.key)).toBe(false);
  expect(events(w.h,'task.proposal_prepared')).toEqual([]);
 },{repo});
 run(`${how} while a later revision is built: the branch stays, no pending_sha`,async w=>{
  await w.published();
  await w.revise();
  const kept=w.kept(),built=w.gh.hold(`POST /repos/${w.repo}/git/commits`),out=w.publish().then(()=>'published',(e:Error)=>e.message);
  await built.reached;
  w.target(how);
  built.release();
  expect(await out).toContain(denied);
  expect(w.writes().filter(x=>x.startsWith('PATCH '))).toEqual([]);
  expect(w.kept()).toBe(kept);
  expect(w.draft().pending_sha).toBeNull();
 });
}

run('the hub\'s own publication refused is said in the room, once; the draft stays open',async w=>{
 w.target('rewritten from a shared ancestor');
 const kept=w.kept(),n=w.gh.calls.length;
 await w.h.tool(w.lead,'draft_release',{repo:w.repo,number:6});
 await settle(w.h);
 expect(w.writes(n)).toEqual([]);
 expect(w.kept()).toBe(kept);
 for(const e of events(w.h,'action.autopublish'))expect(e).toMatchObject({published:false,error:expect.stringContaining(denied)});
 wakes(w,6,denied,'draft_publish');
 const tries=events(w.h,'action.autopublish').length;
 await w.restart();
 expect(events(w.h,'action.autopublish')).toHaveLength(tries);
 expect(w.writes(n)).toEqual([]);
 wakes(w,6,denied,'draft_publish');
},{held:true});

// A first publication without an answer from GitHub, by the hub (own) or the lead, then its timer finds the base refused.
const settled:[string,string,string,(w:World)=>void,(w:World)=>void][]=[
 ['displaced-base','rewritten',denied,w=>{w.target('rewritten from a shared ancestor')},w=>{w.gh.refs.set(`${w.repo} ${w.main}`,w.base)}],
 ['unproven-base','not saved',unproven,w=>{w.h.db.update('task',{id:w.task},{ref:'main'})},w=>{w.h.db.update('task',{id:w.task},{ref:w.base})}],
];
for(const own of [true,false])for(const [reason,what,text,spoil,repair] of settled){
 run(`${what} before the timer's try of ${own?'the hub\'s own':'the lead\'s'} publication: the lead is told once, and draft_publish tries again`,async w=>{
  w.target('ahead');
  w.net.down=w.compares;
  if(own){await w.h.tool(w.lead,'draft_release',{repo:w.repo,number:6});await settle(w.h)}
  else expect(await w.publish()).toMatchObject({published:false,retrying:true});
  expect(events(w.h,'task.publish_failed').at(-1)).toMatchObject({error:expect.stringContaining(unchecked)});
  expect(events(w.h,'task.publish_skipped')).toEqual([]);
  spoil(w);w.net.down=null;
  const kept=w.kept(),n=w.gh.calls.length,skips=()=>events(w.h,'task.publish_skipped');
  for(let i=0;i<400&&!skips().length;i++)await Bun.sleep(10);
  await settle(w.h);
  expect(skips()).toEqual([expect.objectContaining({reason})]);
  expect(w.writes(n)).toEqual([]);
  expect(w.kept()).toBe(kept);
  wakes(w,6,text,'draft_publish');
  // Not ready, said why, and not tried again by the hub: neither on a release nor at start.
  expect(await w.h.tool(w.lead,'draft_status',{repo:w.repo,number:6})).toMatchObject({ready:false,blockers:[{kind:'publish-refused',detail:expect.stringContaining(text)}]});
  await w.restart();
  expect(skips()).toHaveLength(1);
  wakes(w,6,text,'draft_publish');
  // The lead's own try has its refusal as the answer, not in the room as well.
  await refused(w,w.publish,text);
  await settle(w.h);
  wakes(w,6,text,'draft_publish');
  repair(w);
  expect(await w.publish()).toMatchObject({published:true,revision:1});
 },{delays:[150],held:own});
}
run('the timer\'s try refused while the hub would publish by itself: said once',async w=>{
 w.gh.limits.fail={call:w.compares,status:502,times:1};
 w.target('ahead');
 expect(await w.publish()).toMatchObject({published:false,retrying:true});
 const asked=w.gh.hold(`GET /repos/${w.repo}/pulls?head=`);
 await asked.reached;
 w.target('rewritten from a shared ancestor');
 await w.h.tool(w.op,'project_set',{repo:w.repo,autopublish:'on'});
 w.h.hub.pipeline.sweep();
 await w.h.hub.pipeline.idle();
 asked.release();
 await settle(w.h);
 // The first publication that failed is its task's own to try again (#198): the hub starts no second try beside the
 // timer's, whose refusal is said once.
 expect(events(w.h,'draft.publishing')).toHaveLength(1);
 expect(events(w.h,'task.publish_skipped')).toHaveLength(1);
 expect(events(w.h,'action.autopublish')).toEqual([]);
 wakes(w,6,denied,'draft_publish');
},{delays:[50],hub:true});

run('rewritten between the branch and the pull request: no pull request opens',async w=>{
 const ref=w.gh.hold(`POST /repos/${w.repo}/git/refs`),out=w.publish();
 await ref.reached;
 w.target('rewritten from a new root');
 ref.release();
 expect((await out).error).toContain(denied);
 expect(w.writes().filter(x=>x.endsWith('/pulls'))).toEqual([]);
 expect(w.gh.pulls).toEqual([]);
});

run('a draft refreshed onto the rewritten target keeps its first base: not pushed, and not merged when it was',async w=>{
 const number=await w.published(),target=w.target('rewritten from a shared ancestor');
 // The rewrite has a line the draft changes too: src/a.ts as it was at the root.
 const head=w.gh.push(w.repo,w.main,{'src/a.ts':'export const a=5;\n'});
 expect(w.gh.commits.get(head)!.parents).toEqual([target]);
 await w.refresh();
 await refused(w,w.publish,denied,[w.base.slice(0,12)]);
 // As a hub without this check left it: revision 2 on the branch, a merge of the new target into the old history.
 const pushed=w.draft().pushed_sha!,made='c'.repeat(40);
 w.gh.commits.set(made,{...w.gh.commits.get(pushed)!,parents:[pushed,head]});
 w.gh.refs.set(w.key,made);w.item().pr!.head=made;
 w.h.db.update('draft',{id:w.draft().id},{pushed_sha:made,published_rev:2});
 w.h.hub.store.write(emit=>emit('draft.published',`${w.repo}#6`,{repo:w.repo,number:6,draft:w.draft().id,revision:2,url:`https://github.com/${w.repo}/pull/${number}/commits/${made}`,kind:'commit',sha:made},false));
 await refused(w,()=>w.merge(),denied,[w.base.slice(0,12)]);
 await refused(w,()=>w.merge({force:true}),denied);
 await w.automerge();
 expect(w.merged()).toEqual([expect.objectContaining({error:expect.stringContaining(denied)})]);
 expect(w.puts()).toBe(0);
});

run('rolled back past the base of a published revision, not past the first: not merged',async w=>{
 await w.published();
 const first=w.gh.refs.get(`${w.repo} ${w.main}`)!;
 w.gh.push(w.repo,w.main,{'src/a.ts':'export const a=5;\n'});
 await w.refresh();
 expect(await w.publish()).toMatchObject({published:true,revision:2});
 w.gh.refs.set(`${w.repo} ${w.main}`,first);
 await refused(w,()=>w.merge(),denied,[w.draft().base_ref.slice(0,12)]);
});

run('rolled back past the base of a revision whose push has no answer yet: not merged',async w=>{
 await w.published();
 const first=w.gh.refs.get(`${w.repo} ${w.main}`)!;
 w.gh.push(w.repo,w.main,{'src/a.ts':'export const a=5;\n'});
 await w.refresh();
 // Its commit may be on the branch already; no draft.published names it.
 w.h.db.update('draft',{id:w.draft().id},{pending_sha:'c'.repeat(40),pending_rev:2});
 expect(events(w.h,'draft.published')).toHaveLength(1);
 w.gh.refs.set(`${w.repo} ${w.main}`,first);
 await refused(w,()=>w.merge(),denied,[w.draft().base_ref.slice(0,12)]);
});

run('the old history back on the target: the same revision is published by the next draft_publish',async w=>{
 w.target('rolled back');
 await refused(w,w.publish,denied);
 w.gh.refs.set(`${w.repo} ${w.main}`,w.base);
 expect(await w.publish()).toMatchObject({published:true,revision:1});
});

// ---- The pull request given another target ----

// Another branch of the repository, without the work's base.
const other=(w:World)=>{w.gh.refs.set(`${w.repo} old`,w.root);return 'old'};
run('given a target without its base: neither revised nor merged, and the refusal names both',async w=>{
 await w.published();
 await w.revise();
 w.item().pr!.base=other(w);
 const text=`is not on old`,also=['the work was started for main'];
 await refused(w,w.publish,text,also);
 await refused(w,()=>w.merge({force:true}),text,also);
});
run('given another target while a later revision is built: not pushed, nothing pending',async w=>{
 await w.published();
 await w.revise();
 const kept=w.kept(),built=w.gh.hold(`POST /repos/${w.repo}/git/commits`),out=w.publish().then(()=>'published',(e:Error)=>e.message);
 await built.reached;
 w.item().pr!.base=other(w);
 built.release();
 expect(await out).toContain('was moved from main to old');
 expect(w.writes().filter(x=>x.startsWith('PATCH '))).toEqual([]);
 expect(w.kept()).toBe(kept);
});
run('given another target while its base is checked: not merged, and auto-merge\'s attempt is not used',async w=>{
 await w.published();
 w.target('ahead');
 other(w);
 for(const force of [false,true]){
  const seen=w.gh.hold(w.compares),out=w.merge({force}).then(()=>'merged',(e:Error)=>e.message);
  await seen.reached;w.item().pr!.base='old';seen.release();
  expect(await out).toContain('its target changed from main to old');
  w.item().pr!.base='main';
 }
 const seen=w.gh.hold(w.compares),auto=w.automerge();
 await seen.reached;w.item().pr!.base='old';seen.release();
 await auto;
 expect(w.merged()).toEqual([]);
 expect(w.puts()).toBe(0);
 wakes(w,w.item().number,'its target changed','item_merge');
 w.item().pr!.base='main';
 await w.checks('failure');await w.checks('success');
 expect(w.merged()).toEqual([expect.objectContaining({method:'squash'})]);
 expect(w.puts()).toBe(1);
});

// ---- The target only moved ahead ----

for(const repo of [octo,ray]){
 run(`ahead: first publication, a later revision and item_merge go on (${repo})`,async w=>{
  w.target('ahead');
  const built=w.gh.hold(`POST /repos/${repo}/git/commits`),first=w.publish();
  await built.reached;w.target('ahead');built.release();
  expect(await first).toMatchObject({published:true,revision:1});
  w.opened();
  expect(w.gh.commits.get(w.gh.refs.get(w.key)!)!.parents).toEqual([w.base]);
  await w.revise();
  const again=w.gh.hold(`POST /repos/${repo}/git/commits`),second=w.publish();
  await again.reached;w.target('ahead');again.release();
  expect(await second).toMatchObject({published:true,revision:2,kind:'commit'});
  w.target('ahead');
  expect(await w.merge()).toMatchObject({merged:true});
  // The list of files is left out of every comparison of a base.
  const asked=w.gh.calls.filter(x=>x.startsWith(w.compares+w.base));
  expect(asked.length).toBeGreaterThan(0);
  for(const x of asked)expect(x).toEndWith('?per_page=1&page=2');
 },{repo});
 run(`ahead: a branch an earlier try left opens its pull request (${repo})`,async w=>{
  await leftBranch(w);
  const made=w.gh.refs.get(w.key),n=w.gh.calls.length;
  w.target('ahead');
  expect(await w.publish()).toMatchObject({published:true});
  expect(w.writes(n)).toEqual([`POST /repos/${repo}/pulls`]);
  expect(w.gh.refs.get(w.key)).toBe(made);
 },{repo});
}
run('ahead: a pull request whose answer was lost is recorded; auto-merge merges it',async w=>{
 await leftBranch(w);
 w.gh.items.get(w.repo)!.push({number:1000,title:'Fix #6',labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:w.gh.refs.get(w.key)!,headRef:w.branch,mergeableState:'clean'}});
 w.target('ahead');
 const n=w.gh.calls.length;
 expect(await w.publish()).toMatchObject({published:true});
 expect(w.writes(n)).toEqual([]);
 await w.automerge();
 expect(w.merged()).toEqual([expect.objectContaining({method:'squash',head:w.item().pr!.head})]);
 expect(w.puts()).toBe(1);
});
run('ahead with a conflict: the refreshed revision is pushed and merged',async w=>{
 await w.published();
 w.gh.push(w.repo,w.main,{'src/a.ts':'export const a=5;\n'});
 await w.refresh();
 w.target('ahead');
 expect(await w.publish()).toMatchObject({published:true,revision:2});
 expect(await w.merge()).toMatchObject({merged:true});
});

// ---- GitHub does not say ----

const down:[string,(w:World)=>()=>void][]=[
 ...[502,403,429].map(status=>[`${status}`,(w:World)=>{w.gh.limits.fail={call:w.compares,status,times:1};return ()=>{}}] as [string,(w:World)=>()=>void]),
 ['no answer',w=>{w.net.down=w.compares;return ()=>{w.net.down=null}}],
 ['the target branch unread',w=>{w.net.down=`GET /repos/${w.repo}/git/ref/heads/${w.main}`;return ()=>{w.net.down=null}}],
];
for(const [what,fail] of down){
 run(`the comparison fails (${what}): nothing written, and the same publication, revision and merge go on once GitHub answers`,async w=>{
  w.target('ahead');
  let up=fail(w);
  await refused(w,w.publish,unchecked);
  expect(events(w.h,'task.publish_skipped')).toEqual([]);
  up();
  await w.published();
  await w.revise();
  up=fail(w);
  await refused(w,w.publish,unchecked,['Revision 2 was not pushed']);
  up();
  expect(await w.publish()).toMatchObject({published:true,revision:2});
  up=fail(w);
  await refused(w,()=>w.merge({sha:w.item().pr!.head}),unchecked);
  up();
  expect(await w.merge({sha:w.item().pr!.head})).toMatchObject({merged:true});
 });
 run(`the comparison fails (${what}) under auto-merge: no attempt at this head, merged when it is ready again`,async w=>{
  await w.published();
  w.target('ahead');
  const up=fail(w),head=w.item().pr!.head;
  await w.automerge();
  expect(w.merged()).toEqual([]);
  expect(w.puts()).toBe(0);
  // The hub's own merge into the target needs that branch too (#332): not ready then, so nothing was tried and nobody is told.
  const unread=what==='the target branch unread',told=()=>unread?expect(events(w.h,'pr.status').at(-1)).toMatchObject({ready_to_merge:false,blockers:[{kind:'mergeability-unknown'}]})
   :wakes(w,w.item().number,unchecked,'item_merge');
  told();
  expect(events(w.h,'room.message').filter(m=>String(m.text).includes(denied))).toEqual([]);
  // Still ready, so a restart starts nothing: no merge, nor the note again.
  await w.restart();
  told();
  expect(w.puts()).toBe(0);
  up();
  await w.checks('failure');await w.checks('success');
  expect(w.merged()).toEqual([expect.objectContaining({head,method:'squash'})]);
  expect(w.puts()).toBe(1);
 });
}
run('a first publication GitHub did not answer about is tried again by its timer',async w=>{
 w.target('ahead');
 w.gh.limits.fail={call:w.compares,status:502,times:1};
 expect(await w.publish()).toMatchObject({published:false,retrying:true,error:expect.stringContaining(unchecked)});
 for(let i=0;i<200&&!w.gh.pulls.length;i++)await Bun.sleep(10);
 await settle(w.h);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
},{delays:[20]});

// ---- A base that proves nothing ----

for(const [what,ref] of [['missing',''],['a branch name','main']] as const){
 run(`the saved base is ${what}: neither published, revised nor merged`,async w=>{
  const save=(ref:string)=>w.h.db.update('task',{id:w.task},{ref});
  save(ref);
  await refused(w,w.publish,unproven);
  expect(events(w.h,'task.publish_skipped').at(-1)).toMatchObject({reason:'unproven-base'});
  save(w.base);
  await w.published();
  await w.revise();
  save(ref);
  await refused(w,w.publish,unproven);
  await refused(w,()=>w.merge({force:true}),unproven);
  await w.automerge();
  expect(w.merged()).toEqual([expect.objectContaining({error:expect.stringContaining(unproven)})]);
  expect(w.puts()).toBe(0);
 });
}
run('the saved base is on the target and not the parent of Kinetic\'s commit: refused on every path that has one',async w=>{
 await leftBranch(w);
 const other=w.target('ahead'),save=(ref:string)=>w.h.db.update('task',{id:w.task},{ref});
 save(other);
 await refused(w,w.publish,unproven,['is not the parent of']);
 save(w.base);
 await w.published();
 await w.revise();
 save(other);
 await refused(w,w.publish,unproven,['is not the parent of']);
 await refused(w,()=>w.merge({force:true}),unproven,['is not the parent of']);
});
run('a pull request whose answer was lost, its head not on the saved base: not recorded',async w=>{
 await leftBranch(w);
 // Someone pushed on the commit Kinetic wrote.
 const made=w.gh.refs.get(w.key)!,theirs='d'.repeat(40);
 w.gh.commits.set(theirs,{...w.gh.commits.get(made)!,parents:[made]});
 w.gh.refs.set(w.key,theirs);
 w.gh.items.get(w.repo)!.push({number:1000,title:'Fix #6',labels:[],user,pr:{head:theirs,headRef:w.branch}});
 await refused(w,w.publish,unproven,['the head of the pull request an earlier try opened','someone may have pushed on it since']);
});
run('the repository renamed since: Kinetic\'s proposal is refused, displaced or not, forced and by auto-merge too',async w=>{
 const number=await w.published(),was='octo/before',save=(repo:string)=>{
  w.h.db.update('task',{id:w.task},{repo,pull_url:`https://github.com/${repo}/pull/${number}`});
  w.h.db.update('draft',{},{repo,pull_url:`https://github.com/${repo}/pull/${number}`});
 };
 // As the registry leaves it: the project has the new name, the task and the draft the old one.
 save(was);
 await refused(w,()=>w.merge(),unproven,[`is recorded for ${was}`]);
 w.target('rewritten from a new root');
 await refused(w,()=>w.merge({force:true}),unproven);
 await w.automerge();
 expect(w.merged()).toEqual([expect.objectContaining({error:expect.stringContaining(unproven)})]);
 // Opened by a person from the branch Kinetic left, without its marker: no project has the old name, so it is the renamed one.
 w.item().user={id:5,login:'carol'};w.item().body='By hand.';
 await refused(w,()=>w.merge(),unproven);
 // The old name is another project's now: Kinetic's marker, or its App, still says whose it is.
 w.gh.addRepo(9,{id:101,full_name:was,default_branch:'main',files:{'a':'a\n'}});
 w.h.db.insert('projects',{...w.h.db.get<Record<string,unknown>>('projects',{full_name:w.repo})!,repo_id:101,full_name:was});
 w.item().body=`By hand.\n<!-- kinetic:task:${w.task} -->`;
 await refused(w,()=>w.merge(),unproven);
 w.item().body='By hand.';w.item().user={id:99,login:'kinetic[bot]',type:'Bot'};
 await refused(w,()=>w.merge(),unproven);
 expect(w.puts()).toBe(0);
 // A person's own branch that only has the name of the other project's task.
 w.item().user={id:5,login:'carol'};
 expect(await w.merge()).toMatchObject({merged:true});
});
run('the base of a published revision, or the record of the pull request, is missing: not merged',async w=>{
 await w.published();
 w.h.db.update('draft_revision',{n:1},{base_ref:''});
 await refused(w,()=>w.merge(),unproven,['revision 1']);
 w.h.db.update('draft_revision',{n:1},{base_ref:w.base});
 w.h.db.update('task',{id:w.task},{pull_url:null});
 await refused(w,()=>w.merge(),unproven,['has not recorded']);
});
run('published before its commit was recorded: the pull request\'s oldest commit must be on the saved base',async w=>{
 await w.published();
 w.target('ahead');
 w.h.db.delete('event',{type:'draft.published'});
 w.h.db.delete('draft',{});
 const pr=w.item().pr!,own=pr.head,moved='d'.repeat(40);
 w.gh.commits.set(moved,{...w.gh.commits.get(own)!,parents:[w.root]});
 pr.head=moved;
 await refused(w,()=>w.merge(),unproven);
 pr.head=own;
 expect(await w.merge()).toMatchObject({merged:true});
});

// ---- What the check leaves alone ----

run('other pull requests merge on a rewritten target, their history unread',async w=>{
 w.target('rewritten from a new root');
 const add=(number:number,headRef:string,login:string)=>w.gh.items.get(w.repo)!.push({number,title:'Theirs',labels:[],user:{id:5,login},pr:{head:w.base,headRef,mergeableState:'clean'}});
 // A person's, and one from a branch of a task this hub does not have.
 add(50,'feature','carol');add(51,'kinetic/task-999','kinetic[bot]');
 const n=w.gh.calls.length;
 for(const number of [50,51])expect(await w.h.tool(w.op,'item_merge',{repo:w.repo,number})).toMatchObject({merged:true});
 expect(w.gh.calls.slice(n).filter(x=>x.startsWith(w.compares))).toEqual([]);
});
run('beforeMerge is still last: every read before it, the merge request right after it',async w=>{
 const number=await w.published();
 w.target('ahead');
 let at=-1;
 await expect(w.h.hub.items.merge(w.repo,number,{beforeMerge(){at=w.gh.calls.length;throw Error('stopped')}})).rejects.toThrow('stopped');
 expect(w.gh.calls.length).toBe(at);
 expect(w.puts()).toBe(0);
 await w.h.hub.items.merge(w.repo,number,{beforeMerge(){at=w.gh.calls.length}});
 expect(w.gh.calls[at]).toBe(`PUT /repos/${w.repo}/pulls/${number}/merge`);
 expect(w.gh.calls.slice(0,at).some(x=>x.startsWith(w.compares))).toBe(true);
});
run('a later revision reads the pull request, then the branch, last before the ref update',async w=>{
 const number=await w.published();
 await w.revise();
 w.target('ahead');
 expect(await w.publish()).toMatchObject({published:true,revision:2});
 const at=w.gh.calls.findIndex(x=>x.startsWith('PATCH ')&&x.includes('/git/refs/'));
 expect(w.gh.calls.slice(at-2,at)).toEqual([`GET /repos/${w.repo}/pulls/${number}`,`GET /repos/${w.repo}/git/ref/heads/${w.branch}`]);
});

// ---- GitHub's answers, one by one ----

const A='a'.repeat(40),B='b'.repeat(40),C='c'.repeat(40);
const kind=(f:Promise<unknown>)=>f.then(()=>'ok',e=>e instanceof Ancestry?e.kind:`threw ${e}`);
test('each answer to the comparison is on the target, displaced, unprovable or unavailable',async()=>{
 const get=(status:number,body:unknown):Get=>async path=>path.includes('/git/ref/')?{status:200,body:{object:{sha:B}}}:{status,body};
 for(const [status,body,want] of [
  [200,{status:'ahead'},'ok'],[200,{status:'identical'},'ok'],[200,{status:'behind'},'displaced'],[200,{status:'diverged'},'displaced'],
  [404,{message:`No common ancestor between ${A} and ${B}.`},'displaced'],[404,{message:'Not Found'},'unprovable'],[404,null,'unprovable'],
  [200,{},'unavailable'],[200,null,'unavailable'],[200,{status:'odd'},'unavailable'],[403,{status:'diverged'},'unavailable'],[429,null,'unavailable'],[500,null,'unavailable'],[503,{},'unavailable'],
 ] as [number,unknown,string][])expect(`${status} ${JSON.stringify(body)} ${await kind(onTarget(get(status,body),octo,'main',[A]))}`).toBe(`${status} ${JSON.stringify(body)} ${want}`);
 // The target's own head needs no comparison; one displaced base among several is enough.
 expect(await kind(onTarget(get(500,null),octo,'main',[B,B]))).toBe('ok');
 expect(await kind(onTarget(async p=>p.includes(`/compare/${C}`)?{status:200,body:{status:'diverged'}}:get(200,{status:'ahead'})(p),octo,'main',[A,C]))).toBe('displaced');
 for(const status of [404,500])expect(await kind(onTarget(async()=>({status,body:null}),octo,'main',[A]))).toBe('unavailable');
 for(const target of ['','a b','a#b','a%b'])expect(await kind(onTarget(get(200,{status:'ahead'}),octo,target,[A]))).toBe('unprovable');
 for(const target of ['release/1.x','v1+fixes','user@topic'])expect(await kind(onTarget(get(200,{status:'ahead'}),octo,target,[A]))).toBe('ok');
 for(const base of ['','main',A.slice(1),A.toUpperCase()])expect(await kind(onTarget(get(200,{status:'ahead'}),octo,'main',[A,base]))).toBe('unprovable');
});
test('the first commit has the saved base as its only parent, or proves nothing',async()=>{
 const get=(status:number,parents:unknown):Get=>async()=>({status,body:parents===undefined?null:{parents}});
 for(const [status,parents,want] of [[200,[{sha:A}],'ok'],[200,[{sha:B}],'unprovable'],[200,[],'unprovable'],[200,[{sha:A},{sha:B}],'unprovable'],[404,undefined,'unprovable'],
  [200,undefined,'unavailable'],[502,undefined,'unavailable']] as [number,unknown,string][])expect(await kind(parentIs(get(status,parents),octo,C,A))).toBe(want);
 expect(await kind(parentIs(get(200,[{sha:A}]),octo,null,A))).toBe('unprovable');
 expect(await kind(startsOn(async()=>({status:200,body:[]}),octo,1,null,A))).toBe('unprovable');
 expect(await kind(startsOn(async()=>({status:502,body:null}),octo,1,null,A))).toBe('unavailable');
});
