import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// #312: the commit a later draft revision adds to an open pull request names the reviews of that very revision, in one
// plain paragraph before the trailers. The description keeps naming the review of the revision that opened it.

const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>JSON.parse(e.data));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const revK=(k:number)=>diff('src/a.ts','export const a=1;',`export const a=${k+1};`);
const co=(login:string,id:number)=>`Co-authored-by: ${login} <${id}+${login}@users.noreply.github.com>`;
const approve='Fine.\nRAN: bun test\nVERDICT: approve',why='Approved.';

const kinds=[
 {name:'an ordinary repository',repo:'octo/project',base:'main',ray:false,title:'Reworded by a person',first:'Fix #6: Crash on empty input',later:(n:number)=>`Fix #6: Crash on empty input (revision ${n})`},
 {name:'Rayforce dev',repo:'RayforceDB/rayforce',base:'dev',ray:true,title:'fix: reworded by a person',first:'fix: Crash on empty input',later:()=>'fix: reworded by a person'},
];
type Kind=typeof kinds[number];

// One node takes one task and leaves, so each attempt is the one meant. login null: a node of nobody known.
async function solo(h:StartedHub,login:string|null,id:number,output:string,patch=''){
 const c=await h.connect(h.pairNode({login,id}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await h.hub.publish.idle();await h.hub.pipeline.idle();
 await c.close();await Bun.sleep(20);
 return Number(a.task);
}
// Revision 1 by alice, reviewed by bob, published; then a person rewords its pull request.
async function opened(k:Kind){
 const gh=fakeGitHub(),{repo}=k;
 gh.addRepo(9,{id:100,default_branch:k.base,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss'],drafts:{rounds:9}});
 await h.hub.start();
 await give(h,repo,6,'fix');
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 const fix=await solo(h,'alice',7,'BREAKING CHANGE: update imports.',revK(1));
 await h.tool(lead,'item_give',{repo,number:6,role:'review',why});
 await solo(h,'bob',8,approve);
 expect(await h.tool(lead,'draft_publish',{repo,number:6,why})).toMatchObject({kind:'pull_request',revision:1});
 const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
 // The first publication is as it always was: its commit names no review, its description does.
 const footer=[...k.ray?['Fixes #6.']:[],'BREAKING CHANGE: update imports.',co('alice',7)];
 expect(gh.commits.get(gh.refs.get(key)!)!.message).toBe(`${k.first}\n\nKinetic fix task ${fix}, written by volunteer coding agents.\n\n${footer.join('\n')}`);
 expect(pull.body).toBe(['Fixes #6.',`Proposed by the coding agents of [alice](https://github.com/alice) through Kinetic (task ${fix}, role fix). Review it like any contribution.`,
  `Reviewed inside Kinetic at draft revision 1: review approve ([bob](https://github.com/bob)'s agent).`,`<!-- kinetic:task:${fix} -->`].join('\n\n'));
 const item={number:pull.number,title:k.title,body:`${pull.body}\n\nA note by a person.`,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(key)!,headRef:pull.head}};
 gh.items.get(repo)!.push(item);
 const before=gh.calls.length;
 const w={gh,h,lead,key,repo,pull,
  write:async(login:string,id:number,n:number)=>{await w.h.tool(lead,'item_give',{repo,number:6,role:'fix',why});return solo(w.h,login,id,`Revision ${n}.`,revK(n))},
  review:async(login:string|null,id:number,output=approve,role='review')=>{await w.h.tool(lead,'item_give',{repo,number:6,role,why});return solo(w.h,login,id,output)},
  publish:()=>w.h.tool(lead,'draft_publish',{repo,number:6,why}),
  // GitHub moved the branch to sha, whatever it answered.
  moved:(sha:string)=>{gh.refs.set(key,sha);item.pr.head=sha},
  synced:()=>{item.pr.head=gh.refs.get(key)!},
  // The next call of this kind is answered 502; the fake fails before it does anything.
  fail:(call:string)=>{gh.limits.fail={call,status:502,times:1}},
  patchRef:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,
  pending:()=>h.db.get<{pending_sha:string}>('draft',{},{cols:['pending_sha']})!.pending_sha,
  message:(sha=gh.refs.get(key)!)=>gh.commits.get(sha)!.message as string,
  commits:()=>gh.calls.filter(c=>c===`POST /repos/${repo}/git/commits`).length,
  published:()=>events(w.h,'draft.published').map(e=>[e.revision,e.sha]),
  restart:async()=>{await w.h.stop();w.h=await startHub({fake:gh,operators:['boss'],db:h.db,drafts:{rounds:9}});await w.h.hub.start();await w.h.hub.publish.idle();await w.h.hub.pipeline.idle()},
  // Nothing but blobs, trees, commits and the branch was written: no title, description, comment or review.
  untouched:()=>{
   expect(gh.calls.slice(before).filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c)&&!/\/git\/(blobs|trees|commits|refs\/heads\/[^ ]+)$/.test(c))).toEqual([]);
   expect([item.title,item.body]).toEqual([k.title,`${pull.body}\n\nA note by a person.`]);
  },
 };
 return w;
}
const line=(n:number,verdicts:string)=>`Reviewed inside Kinetic at draft revision ${n}: ${verdicts}.`;

for(const k of kinds){
 // The whole message of revision n's commit. On Rayforce dev the footer is cumulative.
 const full=(n:number,task:number,review:string|null,all:string[],own:string[])=>[k.later(n),`Kinetic fix task ${task}, written by volunteer coding agents.`,...review?[review]:[],
  (k.ray?['Fixes #6.','BREAKING CHANGE: update imports.',...all]:own).join('\n')].join('\n\n');

 test(`a later revision's commit names each verdict of that revision before its trailers, on ${k.name}`,async()=>{
  const w=await opened(k);
  try{
   w.h.hub.coord.defineRole('verify','Check one claim.');
   const two=await w.write('dave',10,2),r=await w.review('carol',9),v=await w.review('erin',11,'Could not tell.\nVERDICT: comment','verify');
   expect(await w.publish()).toMatchObject({kind:'commit',revision:2});
   expect(w.message()).toBe(full(2,two,line(2,`review approve (carol's agent, task ${r}), verify comment (erin's agent, task ${v})`),[co('alice',7),co('dave',10)],[co('dave',10)]));
   w.synced();
   // The next one names only its own: a reviewer without a known login by the task, a review without a verdict not at all.
   const three=await w.write('dave',10,3),r3=await w.review(null,0);
   await w.review('erin',11,'No verdict here.','verify');
   expect(await w.publish()).toMatchObject({kind:'commit',revision:3});
   expect(w.message()).toBe(full(3,three,line(3,`review approve (task ${r3})`),[co('alice',7),co('dave',10)],[co('dave',10)]));
   w.synced();
   // No verdict at the revision: no line, and nothing of an earlier revision's.
   const four=await w.write('dave',10,4);
   await w.review('erin',11,'No verdict here.','verify');
   expect(await w.publish()).toMatchObject({kind:'commit',revision:4});
   expect(w.message()).toBe(full(4,four,null,[co('alice',7),co('dave',10)],[co('dave',10)]));
   w.untouched();
  }finally{await w.h.stop()}
 });

 for(const path of ['again','after a restart','once a newer revision exists'] as const)test(`a push whose answer was lost keeps its commit and its own review line, tried ${path}, on ${k.name}`,async()=>{
  const w=await opened(k);
  try{
   w.h.hub.coord.defineRole('verify','Check one claim.');
   const two=await w.write('dave',10,2),r=await w.review('carol',9);
   w.fail(w.patchRef);
   await expect(w.publish()).rejects.toThrow();
   const sha=w.pending(),said=full(2,two,line(2,`review approve (carol's agent, task ${r})`),[co('alice',7),co('dave',10)],[co('dave',10)]);
   expect(w.message(sha)).toBe(said);
   w.moved(sha);
   const n=w.commits();
   if(path==='once a newer revision exists'){
    const three=await w.write('erin',11,3),r3=await w.review('bob',8);
    expect(await w.publish()).toMatchObject({kind:'commit',revision:3});
    expect(w.commits()).toBe(n+1);
    expect(w.gh.commits.get(w.gh.refs.get(w.key)!)!.parents).toEqual([sha]);
    expect(w.message()).toBe(full(3,three,line(3,`review approve (bob's agent, task ${r3})`),[co('alice',7),co('dave',10),co('erin',11)],[co('erin',11)]));
   }else{
    // Another review of revision 2 since: the commit says what let it out, not what is known now.
    await w.review('erin',11,approve,'verify');
    if(path==='after a restart')await w.restart();
    // Recorded by the hub as it starts, or by this retry.
    await w.publish().catch(e=>expect(String(e)).toContain('already'));
    expect(w.commits()).toBe(n);
    expect(w.gh.refs.get(w.key)).toBe(sha);
   }
   expect(w.message(sha)).toBe(said);
   expect(w.published().filter(([rev])=>rev===2)).toEqual([[2,sha]]);
   w.untouched();
  }finally{await w.h.stop()}
 });

 test(`a review that ends while the revision is pushed is not named: its commit says what let it out, on ${k.name}`,async()=>{
  const w=await opened(k);
  try{
   w.h.hub.coord.defineRole('verify','Check one claim.');
   const two=await w.write('dave',10,2),r=await w.review('carol',9);
   // Held at the push's first read of the pull request, after the draft was found ready and before its commit is built.
   const held=w.gh.hold(`GET /repos/${w.repo}/pulls/${w.pull.number}`),out=w.publish();
   await held.reached;
   const late=await w.review('erin',11,'It fails.\nVERDICT: changes','verify');
   held.release();
   expect(await out).toMatchObject({kind:'commit',revision:2});
   expect(w.h.hub.coord.task(late)).toMatchObject({verdict:'changes',draft_rev:2});
   expect(w.message()).toBe(full(2,two,line(2,`review approve (carol's agent, task ${r})`),[co('alice',7),co('dave',10)],[co('dave',10)]));
   w.untouched();
  }finally{await w.h.stop()}
 });

 test(`a push that failed before its commit names the review once it is written, on ${k.name}`,async()=>{
  const w=await opened(k);
  try{
   const two=await w.write('dave',10,2),r=await w.review('carol',9),n=w.commits(),head=w.gh.refs.get(w.key);
   w.fail(`POST /repos/${w.repo}/git/trees`);
   await expect(w.publish()).rejects.toThrow();
   expect([w.commits(),w.gh.refs.get(w.key)]).toEqual([n,head]);
   expect(await w.publish()).toMatchObject({kind:'commit',revision:2});
   expect(w.commits()).toBe(n+1);
   expect(w.message()).toBe(full(2,two,line(2,`review approve (carol's agent, task ${r})`),[co('alice',7),co('dave',10)],[co('dave',10)]));
   w.untouched();
  }finally{await w.h.stop()}
 });
}
