import {test,expect} from 'bun:test';
import {githubApp} from './github-app';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// #194: what GitHub says of a draft's pull request is about the head it read. While a newer revision waits to be
// pushed, and after a push, a conflict of an earlier head starts no writer: only a conflict of the current revision
// does, found by the hub's own merge or said by GitHub of the very head Kinetic wrote for it.

const repo='octo/project',user={id:42,login:'maintainer'};
const approve='Fine.\nRAN: bun test\nVERDICT: approve';
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
const diff=(from:string,to:string)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=${from};\n+export const a=${to};\n`;
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
}
type Base='clean'|'conflicting';

// Revision 1 is published at `first`, main moved and conflicts with it, and revision 2 resolves that; its review is
// running, and main moved once more, where revision 2 merges cleanly or conflicts. GitHub still judges `first`.
async function world(base:Base){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 // after: GitHub did what the next such call asked, and its answer is still on the way.
 let late:{call:string,arrive:()=>void,wait:Promise<void>}|null=null;
 const fetch=(async(input:string,init:RequestInit={})=>{
  const r=await gh.fetch(input,init);
  if(late&&`${init.method??'GET'} ${new URL(input).pathname}`.startsWith(late.call)){const l=late;late=null;l.arrive();await l.wait}
  return r;
 }) as typeof globalThis.fetch;
 const after=(call:string)=>{const a=Promise.withResolvers<void>(),b=Promise.withResolvers<void>();late={call,arrive:a.resolve,wait:b.promise};return {reached:a.promise,release:b.resolve}};
 const start=(db?:StartedHub['db'])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:true,prStatus:{delayMs:0},...db?{db}:{}});
 const h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 await finish(h,c,'Bounded the input.',diff('1','2'));
 await finish(h,c,approve);
 const opened=gh.pulls[0]!,number=opened.number,first=gh.refs.get(`${repo} ${opened.head}`)!;
 const item={number,title:opened.title,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:first,headRef:opened.head,mergeable:true}};
 gh.items.get(repo)!.push(item);
 await h.hub.prs.check(repo,number);
 gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
 const w={gh,h,c,lead,number,first,next:'',pr:item.pr,after,ref:`/repos/${repo}/git/refs/heads/${opened.head}`,branch:`${repo} ${opened.head}`,
  // A new hub on the same records, as after a restart; w.h is it from then on.
  async restart(o:{start?:boolean}={}){await w.h.stop();w.h=await start(w.h.db);if(o.start!==false){await w.h.hub.start();await settle(w.h)}},
  draft:()=>w.h.db.get<{id:number,published_rev:number,pushed_sha:string,pending_sha:string|null}>('draft',{})!,
  writers:()=>w.h.hub.coord.liveTasks(repo,6).filter(t=>t.role==='fix').map(t=>t.ref),
  conflicts:(revision=2)=>events(w.h,'draft.conflict').filter(e=>e.revision===revision).map(e=>[e.source,e.base_sha]),
  // Another pull request merges into main, so the hub checks the project's drafts.
  async merged(n:number){
   gh.items.get(repo)!.push({number:n,title:'Other change',labels:[],user,state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
   await w.h.webhook('pull_request',gh.payload('closed',repo,n));
   await settle(w.h);
  },
  // GitHub's word on a head, as pr.status tells it, whenever it arrives.
  async told(head:string|undefined){
   w.h.hub.store.write(emit=>{emit('pr.status',`${repo}#${number}`,{repo,number,head,kinetic:true,ready_to_merge:false,blockers:[{kind:'conflicts'}],was:null,added:['conflicts'],removed:[]},false)});
   await settle(w.h);
  },
  // As an older hub recorded it: for the latest revision, whatever head GitHub had read.
  stored(){
   const d=w.draft();
   w.h.db.insert('event',{ts:Date.now(),type:'draft.conflict',subject:`${repo}#6`,public:0,data:JSON.stringify({repo,number:6,draft:d.id,revision:2,base:'main',base_sha:w.next,source:'pull'})});
  },
  // The review of revision 2 approves; its push waits at GitHub, before (hold) or after (after) the branch moved.
  async approve(how:(call:string)=>{reached:Promise<void>,release:()=>void}=gh.hold){
   const push=how(`PATCH ${w.ref}`),a=await w.c.next('task.assign');
   await w.c.request('task.done',{task:a.task,attempt:a.attempt,output:approve,patch:''});
   await push.reached;
   return {release:async()=>{push.release();await settle(w.h)}};
  }};
 await w.merged(50);
 await finish(h,c,'Merged.',diff('3','5'));
 expect(w.conflicts()).toEqual([]);
 w.next=gh.push(repo,'main',base==='clean'?{'README.md':'# Theirs\n'}:{'src/a.ts':'export const a=4;\n'});
 item.pr.mergeable=false;
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const during=async()=>{await Bun.sleep(100)};
const published=(w:World)=>{expect(w.draft()).toMatchObject({published_rev:2,pending_sha:null});expect(w.pr.head).toBe(w.draft().pushed_sha);expect(w.pr.head).not.toBe(w.first)};

const seen:Record<string,(w:World)=>Promise<unknown>>={
 'pr.status':w=>w.h.hub.prs.check(repo,w.number),
 'auto-fill':w=>w.h.hub.pipeline.refresh(repo,6),
};
for(const base of ['clean','conflicting'] as const){
 const writers=(w:World)=>base==='clean'?[]:[w.next];
 test(`the old head's conflict seen during the review, newest revision ${base}`,async()=>{
  const w=await world(base);
  try{
   await w.h.hub.prs.check(repo,w.number);
   await settle(w.h);
   expect(w.writers()).toEqual([]);
   if(base==='clean'){
    const push=await w.approve();
    await during();
    expect(w.writers()).toEqual([]);
    await push.release();
    published(w);
   }else{
    // The round to bring it up to its base opens on the approval, while the push still reads GitHub: revision 2 is not
    // pushed any more (#259).
    await finish(w.h,w.c,approve);
    expect(w.gh.calls.filter(c=>c.startsWith(`PATCH ${w.ref}`))).toEqual([]);
    expect(w.draft()).toMatchObject({published_rev:1,pending_sha:null,pushed_sha:w.first});
   }
   expect(w.writers()).toEqual(writers(w));
   expect(w.conflicts().map(x=>x[1])).toEqual(base==='clean'?[]:[w.next]);
  }finally{await w.h.stop()}
 });
 for(const [by,see] of Object.entries(seen))test(`the old head's conflict seen by ${by} during the push, newest revision ${base}`,async()=>{
  const w=await world(base);
  try{
   const push=await w.approve();
   await see(w);await during();
   expect(w.writers()).toEqual(writers(w));
   await push.release();
   published(w);
   // GitHub judges the new head next: the same conflict there is no second writer, and none is no writer.
   w.pr.mergeable=base==='clean';
   await w.h.hub.prs.check(repo,w.number);
   await settle(w.h);
   expect(w.writers()).toEqual(writers(w));
   expect(w.conflicts().map(x=>x[1])).toEqual(base==='clean'?[]:[w.next]);
  }finally{await w.h.stop()}
 });
 test(`a pull request merged during the push, newest revision ${base}`,async()=>{
  const w=await world(base);
  try{
   const push=await w.approve();
   w.gh.items.get(repo)!.push({number:51,title:'Other change',labels:[],user,state:'closed',pr:{head:'d'.repeat(40),headRef:'other2',merged:true}});
   await w.h.webhook('pull_request',w.gh.payload('closed',repo,51));
   await w.h.hub.prs.check(repo,w.number);
   await during();
   expect(w.writers()).toEqual(writers(w));
   await push.release();
   published(w);
   expect(w.writers()).toEqual(writers(w));
  }finally{await w.h.stop()}
 });
 test(`a conflict an older hub stored for the old head, after a restart before and after publication, newest revision ${base}`,async()=>{
  const w=await world(base);
  try{
   // The hub stops with revision 2 approved and not pushed.
   w.gh.limits.fail={call:`PATCH ${w.ref}`,status:500,times:1};
   const a=await w.c.next('task.assign');
   await w.c.request('task.done',{task:a.task,attempt:a.attempt,output:approve,patch:''});
   await settle(w.h);
   expect(w.draft().published_rev).toBe(1);
   w.stored();
   await w.restart();
   expect(w.writers()).toEqual(writers(w));
   if(base==='conflicting')return;
   published(w);
   w.pr.mergeable=true;
   await w.restart();
   expect(w.writers()).toEqual([]);
   expect(w.conflicts()).toEqual([['pull',w.next]]);
  }finally{await w.h.stop()}
 });
 test(`a late status of the old head after publication, newest revision ${base}`,async()=>{
  const w=await world(base);
  try{
   await(await w.approve()).release();
   published(w);
   w.pr.mergeable=true;
   await w.told(w.first);
   expect(w.writers()).toEqual(writers(w));
   // Neither does one that names no head, or a head Kinetic did not write: the hub's own merge decides.
   await w.told(undefined);await w.told('f'.repeat(40));
   expect(w.writers()).toEqual(writers(w));
   expect(w.conflicts().map(x=>x[1])).toEqual(base==='clean'?[]:[w.next]);
  }finally{await w.h.stop()}
 });
}

test('a failed push: the old head\'s conflict opens no writer, and the next start publishes the revision',async()=>{
 const w=await world('clean');
 try{
  await w.h.hub.prs.check(repo,w.number);
  w.gh.limits.fail={call:`PATCH ${w.ref}`,status:500,times:1};
  await finish(w.h,w.c,approve);
  expect(events(w.h,'action.autopublish').at(-1)).toMatchObject({revision:2,published:false});
  expect(w.draft()).toMatchObject({published_rev:1,pending_sha:expect.any(String)});
  await w.told(w.first);
  expect(w.writers()).toEqual([]);
  await w.restart();
  published(w);
  expect(w.writers()).toEqual([]);
  expect(w.conflicts()).toEqual([]);
 }finally{await w.h.stop()}
});

// Only GitHub sees a conflict (the hub's own merge is clean), at the head Kinetic pushed for the revision.
test('a conflict GitHub still reports at the new head opens one writer, though the old head conflicted at the same base',async()=>{
 const w=await world('clean');
 try{
  await w.h.hub.prs.check(repo,w.number);
  await(await w.approve()).release();
  published(w);
  expect(w.writers()).toEqual([]);
  await w.h.hub.prs.check(repo,w.number);
  await settle(w.h);
  // Nothing was added, only the head is another.
  expect(events(w.h,'pr.status').at(-1)).toMatchObject({head:w.pr.head,added:[],was:{head:w.first}});
  expect(w.writers()).toEqual([w.next]);
  expect(events(w.h,'draft.conflict').at(-1)).toMatchObject({revision:2,source:'pull',base_sha:w.next,head:w.pr.head});
  await w.told(w.pr.head);
  await w.restart();
  expect(w.writers()).toEqual([w.next]);
  expect(w.conflicts()).toEqual([['pull',w.next]]);
 }finally{await w.h.stop()}
});

test('auto-fill gives the writer for a conflict only GitHub sees at the new head',async()=>{
 const w=await world('clean');
 try{
  await(await w.approve()).release();
  published(w);
  expect(await w.h.hub.pipeline.refresh(repo,6)).toMatchObject({role:'fix',ref:w.next,draft_rev:2});
  expect(w.writers()).toEqual([w.next]);
 }finally{await w.h.stop()}
});

test('a conflict GitHub reports at the new head before the push has its answer is not lost',async()=>{
 const w=await world('clean');
 try{
  await w.h.hub.prs.check(repo,w.number);
  const push=await w.approve(w.after);
  expect(w.draft()).toMatchObject({published_rev:1,pending_sha:w.pr.head});
  await w.h.hub.prs.check(repo,w.number);
  await during();
  await push.release();
  published(w);
  expect(w.writers()).toEqual([w.next]);
  expect(w.conflicts()).toEqual([['pull',w.next]]);
 }finally{await w.h.stop()}
});

test('a conflict at the new head that an older hub kept without the head still opens its writer after a restart',async()=>{
 const w=await world('clean');
 try{
  await(await w.approve()).release();
  published(w);
  await w.restart({start:false});
  w.stored();
  w.h.db.upsert('pr_state',{repo,number:w.number,status:JSON.stringify({ready_to_merge:false,blockers:['conflicts'],head:w.pr.head}),updated_at:Date.now()},['status','updated_at']);
  w.h.hub.pipeline.sweep();
  await settle(w.h);
  expect(w.writers()).toEqual([w.next]);
 }finally{await w.h.stop()}
});

// Commits Kinetic adds on top of a published revision move the head too: a migration note (draft_breaking), credit.
for(const kind of ['migration','credit'] as const)test(`a ${kind} commit's earlier head: its conflict opens no writer, the one at the new head does`,async()=>{
 const w=await world('clean');
 try{
  await(await w.approve()).release();
  published(w);
  w.pr.mergeable=true;
  await w.h.hub.prs.check(repo,w.number);
  // The conflict is reported at the revision's commit while a task runs, so its writer waits.
  const revised=w.pr.head;
  await w.h.tool(w.lead,'item_give',{repo,number:6,role:'verify',why:'Once more.'});
  await w.told(revised);
  expect(w.conflicts()).toEqual([['pull',w.next]]);
  if(kind==='migration')await w.h.tool(w.lead,'draft_breaking',{repo,number:6,text:'errors name the column: match on it',why:'Release notes.'});
  else{
   const sha=new Bun.CryptoHasher('sha1').update(`credit ${revised}`).digest('hex');
   w.gh.commits.set(sha,{...w.gh.commits.get(revised)!,parents:[revised],message:'Credit'});
   w.gh.refs.set(w.branch,sha);w.pr.head=sha;
   w.h.hub.store.write(emit=>{
    w.h.db.update('draft',{id:w.draft().id},{pushed_sha:sha});
    emit('draft.credited',`${repo}#6`,{repo,number:6,draft:w.draft().id,sha,parent:revised,sources:[],credited:[]},false);
   });
  }
  await settle(w.h);
  expect(w.draft().pushed_sha).toBe(w.pr.head);
  expect(w.pr.head).not.toBe(revised);
  await finish(w.h,w.c,approve);
  expect(w.writers()).toEqual([]);
  await w.told(revised);
  await w.restart();
  expect(w.writers()).toEqual([]);
  w.pr.mergeable=false;
  await w.h.hub.prs.check(repo,w.number);
  await settle(w.h);
  expect(w.writers()).toEqual([w.next]);
 }finally{await w.h.stop()}
});

test('a conflict GitHub reports at a migration commit before its push has its answer is not lost',async()=>{
 const w=await world('clean');
 try{
  await(await w.approve()).release();
  w.pr.mergeable=true;
  await w.h.hub.prs.check(repo,w.number);
  const push=w.after(`PATCH ${w.ref}`),done=w.h.tool(w.lead,'draft_breaking',{repo,number:6,text:'errors name the column: match on it',why:'Release notes.'});
  await push.reached;
  w.pr.mergeable=false;
  await w.h.hub.prs.check(repo,w.number);
  await during();
  expect(w.writers()).toEqual([]);
  push.release();await done;await settle(w.h);
  expect(w.writers()).toEqual([w.next]);
 }finally{await w.h.stop()}
});

test('a credit commit pushed while the writer for its earlier head is being opened stops it',async()=>{
 const w=await world('clean');
 try{
  await(await w.approve()).release();
  w.pr.mergeable=true;
  await w.h.hub.prs.check(repo,w.number);
  // The second read of main is the hub's own merge, for the writer about to open.
  const merge=w.gh.hold(`GET /repos/${repo}/commits/main`);
  const told=w.told(w.pr.head);
  await merge.reached;
  expect(w.conflicts()).toEqual([['pull',w.next]]);
  w.h.db.update('draft',{id:w.draft().id},{pushed_sha:'a'.repeat(40)});
  merge.release();await told;
  expect(w.writers()).toEqual([]);
 }finally{await w.h.stop()}
});

test('a revision made while the one before it is merged is not blamed for that one\'s conflict',async()=>{
 const w=await world('conflicting');
 try{
  const merge=w.gh.hold(`GET /repos/${repo}/commits/main`),check=w.h.hub.pipeline.checkBase(w.draft().id);
  await merge.reached;
  const d=w.draft(),r=w.h.db.get<Record<string,any>>('draft_revision',{draft:d.id,n:2})!;
  w.h.db.insert('draft_revision',{...r,n:3});
  merge.release();await check;
  expect(events(w.h,'draft.conflict').filter(e=>e.revision!==1)).toEqual([]);
 }finally{await w.h.stop()}
});

test('many looks at drafts when the base moved read its head at most twice and each commit, directory and file once (#474)',async()=>{
 const w=await world('clean');
 try{
  await settle(w.h);
  const next=w.gh.push(repo,'main',{'src/a.ts':'export const a=4;\n'}),from=w.gh.calls.length;
  await Promise.all(Array.from({length:20},()=>w.h.hub.pipeline.checkBase(w.draft().id)));
  const reads=w.gh.calls.slice(from).filter(c=>c.startsWith('GET ')),heads=reads.filter(c=>c===`GET /repos/${repo}/commits/main`),fixed=reads.filter(c=>/\/git\/(commits|trees|blobs)\//.test(c));
  expect(heads.length).toBe(2);
  expect(new Set(fixed).size).toBe(fixed.length);
  // They saw the head as it is.
  expect(w.conflicts().map(x=>x[1])).toEqual([next]);
 }finally{await w.h.stop()}
});
