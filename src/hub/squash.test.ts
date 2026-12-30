import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {breakingOf,commitMessage,previewSquash,rayforceDev,raySubject,trailer} from "./squash";
import {references,type Scope} from "./scope";
import type {Task} from "./coordinator";
const repo='RayforceDB/rayforce',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch='',role?:string){
 const a=await c.next('task.assign');
 if(role)expect(a.role?.name??a.role).toBe(role);
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}

async function world(o:{other?:string,autopublish?:boolean,delivery?:boolean,title?:string}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,default_branch:"dev",full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:o.title??'Crash on empty input',labels:[],user});
 if(o.other)gh.addRepo(9,{id:101,default_branch:'main',full_name:o.other});
 const backlog={minMs:30_000,reads:1};
 const h=await startHub({fake:gh,...o.other?{backlog}:{},operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish!==false,reviewDelivery:o.delivery!==false,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 return {gh,h,lead,op,c};
}
const approve='Fine.\nRAN: bun test\nVERDICT: approve';
const publish={repo,number:6,why:'Reviewed.'};
const writes=(calls:string[])=>calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));

const docs='docs: distinguish grouped index lists from typed dictionary values'; // Rayforce #3100
const feat='feat(repl): search builtin names and summaries'; // Rayforce #3095
test('only full issues inherit a recognized nonbreaking subject, after neutralization and within the limit',()=>{
 const subject=(title:string,scope:Scope={partial:false})=>raySubject({kind:'issue',title} as Task,scope);
 for(const title of [docs,feat,'fix: handle EOF','perf(io): read faster'])expect(subject(title)).toBe(title);
 for(const title of ['Plain title','unknown: x','feat!: x','feat(api)!: x','docs(): x','feat:no space','docs:'])expect(subject(title)).toBe(`fix: ${title}`);
 expect(raySubject({kind:"pr",title:feat} as Task,{partial:false})).toBe(`fix: ${feat}`);
 expect(subject(' docs:  Closes\n#7 ')).toBe('docs: C\u200bloses #7');
 expect(subject('fix: #7')).toBe('fix: f\u200bix: #7');
 expect(subject('docs: '+ 'a'.repeat(220))).toBe('docs: '+'a'.repeat(194));
 const longScope=`feat(${'a'.repeat(199)}): x`;
 expect(subject(longScope)).toBe(`fix: ${longScope}`.slice(0,200));
 for(const what of ['Docs','Docs and tests','Tests','Part'] as const){
  const type=what==='Tests'?'test':what==='Part'?'fix':'docs';
  expect(subject(feat,{partial:true,what})).toBe(`${type}: ${feat}`);
 }
});

test('full Rayforce issue uses the same scoped subject in the commit and PR, with the original footer',async()=>{
 const {gh,h,lead,c}=await world({autopublish:false,title:feat});
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'BREAKING CHANGE: update imports.',rev1,'fix');
  await finish(h,c,approve,'','review');
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  const pull=gh.pulls[0],message=gh.commits.get(gh.refs.get(`${repo} ${pull.head}`)!)!.message;
  expect(pull.title).toBe(feat);
  expect(pull.body).toStartWith('Fixes #6.');
  expect(message).toStartWith(feat+'\n\n');
  expect(message).toEndWith('Fixes #6.\nBREAKING CHANGE: update imports.\nCo-authored-by: alice <7+alice@users.noreply.github.com>');
 }finally{await h.stop()}
});

for(const {reason,scope,output,patch,title,detail} of [
 {reason:'coordinator partial overrides SCOPE: fix',scope:'partial',output:'SCOPE: fix',patch:rev1,title:`fix: ${feat}`,detail:'part of what it asks'},
 {reason:'docs-only patch without a scope override',scope:undefined,output:'Updated README.',patch:diff('README.md','# Project','# Project!'),title:`docs: ${feat}`,detail:'documentation only'},
] as const)test(`partial publication keeps a feat issue open: ${reason}`,async()=>{
 const {gh,h,lead,c}=await world({autopublish:false,title:feat});
 try{
  await h.hub.items.give(repo,6,'fix',undefined,{origin:'operator',scope});
  await finish(h,c,output,patch,'fix');
  await finish(h,c,approve,'','review');
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  const pull=gh.pulls[0],message=gh.commits.get(gh.refs.get(`${repo} ${pull.head}`)!)!.message;
  const link=`Partial work on #6 (${detail}): merging it leaves the issue open.`;
  expect(pull.title).toBe(title);
  expect(message).toStartWith(title+'\n\n');
  expect(pull.body).toStartWith(link);
  expect(message).toContain(link);
  for(const text of [pull.body,message])expect(text).not.toMatch(/\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s*:?\s*#6\b/i);
 }finally{await h.stop()}
});

for(const existing of [false,true])test(`retry a legacy subject with an existing ${existing?'PR':'branch'} without rewriting it`,async()=>{
 const {gh,h,lead,c}=await world({autopublish:false,title:docs});
 try{
  await give(h,repo,6,'fix');
  const {task,attempt}=await finish(h,c,'SCOPE: fix',rev1,'fix');
  await finish(h,c,approve,'','review');
  const post=`POST /repos/${repo}/pulls`;
  // Build the reviewed tree but stop before creating the branch.
  gh.limits.fail={call:`POST /repos/${repo}/git/refs`,status:502,times:1};
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false});
  const prepared=events(h,'task.proposal_prepared').at(-1),commit=gh.commits.get(prepared.sha)!;
  expect(commit.message).toStartWith(docs+'\n');
  const headRef=`kinetic/task-${task}`,key=`${repo} ${headRef}`,before=gh.calls.length;
  const legacy=`fix: ${commit.message}`;
  function seed(sha:string,message:string){
   gh.commits.set(sha,{...commit,message});
   gh.refs.set(key,sha);
   h.hub.store.write(emit=>emit('task.proposal_prepared',String(task),{attempt,sha,tree:commit.tree},false));
  }
  seed('a'.repeat(40),legacy.replace('alice','bob'));
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false,error:expect.stringContaining('existing branch')});
  const head='b'.repeat(40),moved='c'.repeat(40);
  seed(head,legacy);
  // A different commit with identical content is not the prepared head.
  gh.commits.set(moved,{...gh.commits.get(head)!});
  gh.refs.set(key,moved);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false,error:expect.stringContaining('existing branch')});
  gh.refs.set(key,head);
  if(existing){
   const body=['Fixes #6.',`Proposed by the coding agents of [alice](https://github.com/alice) through Kinetic (task ${task}, role fix). Review it like any contribution.`,
    `Reviewed inside Kinetic at draft revision 1: review approve ([alice](https://github.com/alice)'s agent).`,`<!-- kinetic:task:${task} -->`].join('\n\n');
   const item={number:1000,title:docs,body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head,headRef}};
   gh.items.get(repo)!.push(item);
   expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false,error:expect.stringContaining('existing PR')});
   item.title=`fix: ${docs}`;
  }
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  expect(writes(gh.calls.slice(before))).toEqual(existing?[]:[post]);
  if(!existing)expect(gh.pulls[0].title).toBe(`fix: ${docs}`);
 }finally{await h.stop()}
});


test('automatic and explicit publication refuse an empty migration repeatedly before GitHub writes',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'BREAKING CHANGE: ',rev1,'fix');
  await finish(h,c,approve,'','review');
  expect(events(h,'action.autopublish')).toMatchObject([{published:false,error:expect.stringContaining('migration text')}]);
  for(let i=0;i<2;i++)expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false,error:expect.stringContaining('migration text')});
  expect(writes(gh.calls)).toEqual([]);
 }finally{await h.stop()}
});

test('single commit subject matches title; third revision keeps partial scope and four migrations from two reports',async()=>{
 const {gh,h,lead,c}=await world({autopublish:false});
 try{
  await give(h,repo,6,'fix');
  const note='BREAKING CHANGE: migrate vectors.\nBREAKING CHANGE: use an explicit empty vector instead.';
  await finish(h,c,'SCOPE: partial\n'+note,rev1,'fix');
  await finish(h,c,approve,'','review');
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  const pull=gh.pulls[0],key=`${repo} ${pull.head}`,head=gh.refs.get(key)!;
  expect(pull.title).toBe('fix: Crash on empty input');
  const message=()=>gh.commits.get(gh.refs.get(key)!)!.message;
  expect(message()).toStartWith(pull.title+'\n');
  expect(message()).toContain(note+'\nCo-authored-by: alice');
  const item={number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:pull.head}};
  gh.items.get(repo)!.push(item);
  await give(h,repo,6,'fix');
  const more='BREAKING CHANGE: migrate lists.\nBREAKING CHANGE: update list imports.';
  await finish(h,c,more,rev2,'fix');
  await finish(h,c,approve,'','review');
  const first=gh.commits.get(head)!,original=first.message;
  first.message=original.replace('Kinetic fix','Resolves GH-6. Kinetic fix');
  expect((await h.hub.prs.get(repo,pull.number,true)).blockers.map(b=>b.kind)).toContain('squash-scope');
  first.message=original;
  item.body+='\nCloses #6';
  const before=gh.calls.length;
  await expect(h.tool(lead,'draft_publish',publish)).rejects.toThrow('closing directive');
  expect(writes(gh.calls.slice(before))).toEqual([]);
  item.body=pull.body;
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:2});
  expect(message()).toContain('Partial work on #6');
  expect(message()).not.toContain('Fix #6');
  const footer=()=>message().split('\n\n').at(-1);
  expect(footer()).toContain(note+'\n'+more+'\nCo-authored-by: alice');
  expect(()=>breakingOf(note+'\n'+more,true)).toThrow('at most three');
  item.pr.head=gh.refs.get(key)!;
  await give(h,repo,6,'fix');
  await finish(h,c,'Docs too.',rev2.replace('# Project!', '# Project!!'),'fix');
  await finish(h,c,approve,'','review');
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:3});
  expect(footer()).toContain(note+'\n'+more+'\nCo-authored-by: alice');
 }finally{await h.stop()}
});

test('lost PR creation: validate the actual existing commit on every retry without rewriting the branch',async()=>{
 const {gh,h,lead,c}=await world({autopublish:false});
 try{
  await give(h,repo,6,'fix');
  const task=await finish(h,c,'SCOPE: partial',rev1,'fix');
  await finish(h,c,approve,'','review');
  gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false});
  const commit=gh.commits.get(gh.refs.get(`${repo} kinetic/task-${task.task}`)!)!;
  const original=commit.message,before=gh.calls.length;
  commit.message=original.replace('fix:','Fix #6:');
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false,error:expect.stringContaining('existing branch')});
  expect(writes(gh.calls.slice(before))).toEqual([]);
  commit.message=original;
  const proposed=commit.tree;
  commit.tree=gh.commits.get(commit.parents[0])!.tree;
  expect(commit.tree).not.toBe(proposed);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false,error:expect.stringContaining('existing branch')});
  expect(writes(gh.calls.slice(before))).toEqual([]);
  commit.tree=proposed;
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  expect(writes(gh.calls.slice(before))).toEqual([`POST /repos/${repo}/pulls`]);
 }finally{await h.stop()}
});

// Captured before manual follow-ups on #3042, #3039 and #3040. A PR title
// edit alone cannot fix any of these single-commit squashes.
const historical=[
 {sha:'1600a78f31f0',number:2628,id:2256,scope:{partial:true,what:'Part'},
  title:'Question: are these internal functions meant to stay internal, or could they become public?',
  person:{login:'ser-vasilich',account:23247647},notes:[]},
 {sha:'8f67d708425d',number:2729,id:2226,scope:{partial:true,what:'Part'},
  title:'update by: nested helper calls over a free vector plan k^levels nodes, and exec_if is quadratic in them',
  person:{login:'MorrowTeneral',account:357848101},notes:['Supply equal-length vectors in conditional arms.']},
 {sha:'65e837c4e1e8',number:3029,id:2229,scope:{partial:false},
  title:"`(as 'bool 0Ni)` returns `true`: a null casts to true, but `if`/`and`/`or` treat it as false",
  person:{login:'ser-vasilich',account:23247647},notes:['Null casts to false; test for null explicitly.']},
] as const;
for(const {sha,number,id,scope,title,person,notes} of historical)test(`Rayforce dev squash at ${sha}`,()=>{
 const t={id,number,title,role:'fix',kind:'issue'} as Task;
 const subject=raySubject(t,scope),link=references(t,scope).body;
 const old=`${scope.partial?'Part of':'Fix'} #${number}: ${title}\n\nKinetic fix task ${id}, written by volunteer coding agents.\n\n${trailer(person)}`;
 const preview=(message:string)=>previewSquash(t,scope,subject,link,[message],[...notes],[person]);
 expect(()=>preview(old)).toThrow('conventional subject');
 const message=commitMessage(t,subject,[person],[...notes],link);
 if(notes.length){
  expect(()=>preview(commitMessage(t,subject,[person],[],link))).toThrow('migration text');
  expect(()=>preview(message.replace('\nCo-authored','\n\nCo-authored'))).toThrow('migration text');
 }
 expect(preview(message)).toEqual({subject,message:message.split('\n').slice(2).join('\n')});
});

test('multi-commit preview checks final writer and inherited credit, migration declarations and scope',()=>{
 const t={kind:'issue',role:'fix',number:6,id:100,title:'Fixes #17 too'} as Task;
 const scope:Scope={partial:true,what:'Part'},link=references(t,scope).body,title=raySubject(t,scope);
 const a={login:'alice',account:7},b={login:'bob',account:8};
 const marked='feat(repl)!: change input';
 expect(()=>previewSquash(t,scope,marked,link,[commitMessage(t,marked,[a],[],link)],[],[a])).toThrow('migration text');
 const first=commitMessage(t,title,[a],[],link),last=commitMessage(t,title,[a,b],[],link);
 const preview=(message:string)=>previewSquash(t,scope,title,link,[first,message],[],[a,b]);
 expect(preview(last)).toEqual({subject:title,message:`* ${first}\n\n* ${last}`});
 for(const who of [a,b])expect(()=>preview(last.replace('\n'+trailer(who),''))).toThrow('Co-authored-by');
 for(const bad of ['Closes #6','Resolved RayforceDB/rayforce#6','Fix #2335'])expect(()=>preview(`${bad}\n${last}`)).toThrow('closing directive');
 expect(()=>previewSquash(t,{partial:false},title,link,[first,last],[],[a,b])).toThrow('scope linkage');
 for(const bad of ['__BREAKING CHANGE:__','__BREAKING CHANGE__: TBD','**BREAKING CHANGE:**','BREAKING CHANGE: TBD','BREAKING-CHANGE: '+ 'a'.repeat(501)])expect(()=>breakingOf(bad,true)).toThrow('migration text');
 expect(breakingOf('**BREAKING CHANGE:** pass a list',true)).toEqual(['pass a list']);
 expect(rayforceDev('rayforcedb/RayForce','dev')).toBe(true);
 expect(rayforceDev('octo/rayforce','dev')).toBe(false);
 expect(rayforceDev(repo,'main')).toBe(false);
});

async function publishedWorld(other?:string){
 const {gh,h,lead,c}=await world({autopublish:false,other});
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'BREAKING CHANGE: update imports.',rev1,'fix');
  await finish(h,c,approve,'','review');
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  const pull=gh.pulls[0],head=gh.refs.get(`${repo} ${pull.head}`)!,commit=gh.commits.get(head)!;
  const pr={head,base:'dev',headRef:pull.head,commits:1,updatedAt:'2026-12-01T00:00:00Z'};
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user,pr});
  const get=()=>h.hub.prs.get(repo,pull.number,true);
  const push=(id:string,message:string)=>{
   gh.commits.set(id,{...commit,message,parents:[pr.head]});
   pr.head=id;pr.commits++;
  };
  await settle(h);
  const before=gh.calls.length,path=`GET /repos/${repo}/pulls/${pull.number}/commits`;
  const kinds=async()=>(await get()).blockers.map(b=>b.kind);
  return {gh,h,pull,pr,commit,get,push,kinds,path,stop:async()=>{
   try{expect(writes(gh.calls.slice(before))).toEqual([])}finally{await h.stop()}
  }};
 }catch(e){await h.stop();throw e}
}

test('live Rayforce readiness follows the published, prose and restored heads',async()=>{
 const {gh,h,pull,pr,commit,get,push,kinds,stop}=await publishedWorld();
 try{
  const published=await get();
  const account=async()=>(await h.hub.backlog.report({accounted:true})).accounted!.find(x=>x.number===6);
  expect(await account()).toMatchObject({reason:'ready-to-merge',head:pr.head});
  push('b'.repeat(40),'Document a correction\n\nSome prose.');
  const prose=await h.hub.prs.get(repo,pull.number);
  gh.limits.fail={call:`GET /repos/${repo}/pulls/${pull.number}`,status:502,times:1};
  expect((await account())?.reason).toBe('status-pending');
  push('c'.repeat(40),'Restore\n\n'+commit.message.split('\n\n').at(-1));
  const restored=await get();
  expect([published,prose,restored].map(s=>s.ready_to_merge)).toEqual([true,false,true]);
  expect(prose.blockers.map(b=>b.kind)).toEqual(['squash-scope','squash-migration','squash-credit']);
  // A correct footer cannot rescue a cycle through a second parent.
  commit.parents.push(pr.head);
  expect(await kinds()).toContain('squash-unknown');
  commit.parents.pop();
  const last=gh.commits.get(pr.head)!,exact=last.message;
  last.message=exact+'\n\n---\n\nCo-authored-by: Extra <1+Extra@users.noreply.github.com>';
  expect(await kinds()).toEqual([]);
  last.message='';
  expect(await kinds()).toContain('squash-unknown');
  last.message=exact+'\nBREAKING CHANGE: TBD';
  expect(await kinds()).toEqual(['squash-migration']);
  last.message=exact.replace('update imports.','use another API.');
  expect(await kinds()).toEqual(['squash-migration']);
  last.message=exact.replace('Fixes #6.','Refs #6.');
  expect(await kinds()).toEqual(['squash-scope']);
  last.message=exact.replace('Co-authored-by:', '\nCo-authored-by:');
  expect(await kinds()).toEqual(['squash-credit']);
  last.message=exact;
 }finally{await stop()}
});

test('a cached green backlog does not recommend a later push before its webhook',async()=>{
 const {h,pr,push,stop}=await publishedWorld();
 try{
  const account=async()=>(await h.hub.backlog.report({accounted:true})).accounted!.find(x=>x.number===6);
  expect(await account()).toMatchObject({reason:'ready-to-merge',head:pr.head});
  push('b'.repeat(40),'Prose only');
  expect(await account()).toMatchObject({reason:'waits',detail:expect.stringContaining('Rayforce dev')});
 }finally{await stop()}
});

test('live squash refuses incomplete evidence and a green read overtaken by a push',async()=>{
 const {gh,h,pull,pr,get,push,kinds,path,stop}=await publishedWorld();
 try{
  gh.limits.fail={call:path,status:502,times:1};
  expect(await kinds()).toContain('squash-unknown');
  for(const n of [0,2,251]){
   pr.commits=n;
   expect(await kinds()).toContain('squash-unknown');
  }
  pr.commits=1;
  const barrier=gh.hold(path),older=get();
  await barrier.reached;
  const old=pr.head;
  push('d'.repeat(40),'Prose only');
  expect((await get()).ready_to_merge).toBe(false);
  // Even if GitHub answers the older read consistently, it has been overtaken: it says what the newer one found.
  pr.head=old;pr.commits=1;
  barrier.release();
  expect(await older).toMatchObject({ready_to_merge:false,head:{sha:'d'.repeat(40)},blockers:expect.arrayContaining([expect.objectContaining({kind:'squash-migration'})])});
  expect((await h.hub.prs.get(repo,pull.number)).head.sha).toBe(old);
  const moving=gh.hold(path),reading=get();
  await moving.reached;
  pr.head='d'.repeat(40);pr.commits=2;
  moving.release();
  expect((await reading).blockers.map(b=>b.kind)).toContain('squash-unknown');
  gh.checkRuns.set(pr.head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  gh.permissions.set(`${repo.toLowerCase()} carol`,'write');
  gh.reviews.set(`${repo}#${pull.number}`,[{id:1,user:{login:'carol'},state:'CHANGES_REQUESTED',body:'Wait',submitted_at:'2026-12-01T00:00:00Z'}]);
  h.hub.prs.hold(repo,pull.number,'wait',{by:'lead',by_kind:'lead'});
  expect(await kinds()).toEqual(expect.arrayContaining(['held','checks-failing','changes-requested','squash-migration']));
 }finally{await stop()}
});

test('a read overtaken by another of the same head answers ready, not unknown',async()=>{
 const {gh,get,path,stop}=await publishedWorld();
 try{
  const barrier=gh.hold(path),older=get();
  await barrier.reached;
  expect(await get()).toMatchObject({ready_to_merge:true,blockers:[]});
  barrier.release();
  expect(await older).toMatchObject({ready_to_merge:true,blockers:[]});
 }finally{await stop()}
});

test('no commit reads for unmanaged Rayforce PRs or managed PRs targeting a different branch',async()=>{
 const {gh,h,pr,get,path,stop}=await publishedWorld();
 try{
  gh.items.get(repo)!.push({number:77,title:'Other',labels:[],user,pr:{head:'7'.repeat(40),commits:251}});
  const before=gh.calls.length;
  expect((await h.hub.prs.get(repo,77,true)).ready_to_merge).toBe(true);
  Object.assign(pr,{base:'main',commits:251});
  expect((await get()).blockers.some(b=>b.kind.startsWith('squash-'))).toBe(false);
  expect(gh.calls.slice(before).filter(c=>c.startsWith(path)||c.includes('/pulls/77/commits'))).toEqual([]);
 }finally{await stop()}
});

for(const via of ['status','backlog'])test(`a managed PR retargeted to dev at the same SHA refreshes ${via}`,async()=>{
 const {gh,h,pull,pr,push,stop}=await publishedWorld();
 try{
  push('b'.repeat(40),'Prose only');
  const ready=async()=>via==='status'?(await h.hub.prs.get(repo,pull.number)).ready_to_merge:
   (await h.hub.backlog.report({accounted:true})).accounted!.find(x=>x.number===6)?.reason==='ready-to-merge';
  pr.base='main';
  gh.refs.set(`${repo} main`,gh.refs.get(`${repo} dev`)!);
  expect(await ready()).toBe(true);
  pr.base='dev';
  expect(await ready()).toBe(false);
 }finally{await stop()}
});

test('a green Rayforce refresh leaves the shared read budget for an unread project',async()=>{
 const other='Zed/project';
 const {gh,h,stop}=await publishedWorld(other);
 try{
  gh.items.get(other)!.push({number:77,title:'Other',labels:[],user:{id:99,login:'other[bot]'},pr:{head:'7'.repeat(40)}});
  const report=async()=>(await h.hub.backlog.report({accounted:true})).accounted!;
  const first=await report();
  expect(first.find(x=>x.number===6)?.reason).toBe('ready-to-merge');
  expect(first.find(x=>x.repo===other)?.reason).toBe('status-pending');
  const second=await report();
  expect(second.find(x=>x.repo===other)?.reason).toBe('bot');
  expect(second.find(x=>x.number===6)?.reason).toBe('status-pending');
  expect((await report()).find(x=>x.number===6)?.reason).toBe('ready-to-merge');
 }finally{await stop()}
});
