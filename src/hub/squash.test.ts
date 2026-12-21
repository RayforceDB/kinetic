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

async function world(o:{autopublish?:boolean,delivery?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,default_branch:"dev",full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish!==false,reviewDelivery:o.delivery!==false,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 return {gh,h,lead,op,c};
}
const approve='Fine.\nRAN: bun test\nVERDICT: approve';
const publish={repo,number:6,why:'Reviewed.'};
const writes=(calls:string[])=>calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));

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
