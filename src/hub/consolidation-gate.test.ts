import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import type {Rdb} from './rdb';

// #114: a draft marked as a consolidation (draft_consolidate) before review is never published by the hub, on
// draft.ready, on release from a hold or at start; its reviews are told the sources it pinned (and their heads), only
// those given after the mark count, and the lead's draft_publish names exactly those sources, still at their heads.
// Its first publication then credits their writers and closes them, also when it is retried. Unmarked drafts are
// published by the hub as before.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');
const trailers=(message:string)=>message.split('\n').filter(l=>l.startsWith('Co-authored-by: '));
const co=(login:string,id:number)=>`Co-authored-by: ${login} <${id}+${login}@users.noreply.github.com>`;
// Writes to repositories (the App's installation token is no write).
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>!c.startsWith('GET ')&&!c.endsWith('/access_tokens'));
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
const state=(gh:ReturnType<typeof fakeGitHub>,n:number)=>gh.items.get(repo)!.find(i=>i.number===n)!.state??'open';
const options=(gh:ReturnType<typeof fakeGitHub>,o:{delays?:number[],db?:Rdb})=>({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:true,reviewDelivery:false,
 prStatus:{delayMs:0},drafts:{rounds:9},...o.delays?{publish:{delays:o.delays}}:{},...o.db?{db:o.db}:{}});

async function world(o:{delays?:number[]}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub(options(gh,o));
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 return {gh,h,lead,op,c};
}
async function finish(h:StartedHub,c:BusClient,output:string,patch='',role?:string){
 const a=await c.next('task.assign');
 if(role)expect(a.role?.name??a.role).toBe(role);
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
// An older pull request of Kinetic's for issue 6, from a task whose attempts were by people: one commit, written by
// the App and verified, crediting them.
function source(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,number:number,people:[string,number][],issue=6){
 const at=Date.now()-86_400_000;
 const id=h.db.insert('task',{repo,kind:'issue',number:issue,ref:'main',role:'fix',title:'older',state:'done',created_at:at,ended_at:at,output:'Fixed.',
  pull_url:`https://github.com/${repo}/pull/${number}`}).id;
 people.forEach(([login,account],i)=>h.db.insert('attempt',{task:id,n:i+1,node:'n',account,login,assigned_at:at,outcome:'done',entries:2}));
 const message=`Fix #${issue}: older attempt\n\nKinetic fix task ${id}, written by volunteer coding agents.\n\n${people.map(([l,a])=>co(l,a)).join('\n')}`;
 return gh.kineticPull(repo,number,`kinetic/task-${id}`,[{message}],{title:`Fix #${issue}: older attempt`});
}
// Someone's push to a source's branch (a commit by the App, verified, crediting people the hub knows): its head moves.
function move(gh:ReturnType<typeof fakeGitHub>,number:number,message:string){
 const i=gh.items.get(repo)!.find(x=>x.number===number)!,parent=i.pr!.head;
 const sha=new Bun.CryptoHasher('sha1').update(`moved ${number} ${parent} ${message}`).digest('hex');
 gh.commits.set(sha,{tree:gh.commits.get(parent)!.tree,parents:[parent],message,author:{login:'kinetic[bot]',type:'Bot',id:99},verified:true});
 gh.refs.set(`${repo} ${i.pr!.headRef}`,sha);
 i.pr!.head=sha;
 return sha;
}
const ask=(h:StartedHub,lead:string,o:{supersedes?:number[],why?:string}={})=>h.tool(lead,'draft_publish',{repo,number:6,why:o.why??'The consolidation of #900 was reviewed.',...o.supersedes?{supersedes:o.supersedes}:{}});
// alice writes revision 1 (the rule's review opens on it); the lead marks the draft as a consolidation of #900.
async function marked(w:Awaited<ReturnType<typeof world>>,o:{hold?:boolean,sources?:number[]}={}){
 const {gh,h,lead,c}=w;
 const head=source(h,gh,900,[['dave',10],['alice',7]]);
 if(o.sources?.includes(901))source(h,gh,901,[['erin',11]]);
 await give(h,repo,6,'fix');
 await finish(h,c,'Consolidated #900.',rev1,'fix');
 if(o.hold)await h.tool(lead,'draft_hold',{repo,number:6,why:'Choosing the pull requests it replaces.'});
 const mark=await h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:o.sources??[900],why:'It carries #900\'s work.'});
 return {head,mark};
}
// The review that opened before the mark approves (it does not count); the lead gives another, which is told the
// sources and approves.
async function reviewed(w:Awaited<ReturnType<typeof world>>){
 const {h,lead,c}=w;
 const early=await finish(h,c,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','','review');
 await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Review the consolidation with its sources.'});
 const late=await finish(h,c,'Carries #900.\nCHECKED: #900 at its pinned head, every hunk is in the draft\nVERDICT: approve','','review');
 return {early,late};
}

test('#114: a consolidation held, approved and released is not published by the hub, nor after a restart; the lead publishes it with its sources',async()=>{
 const w=await world();
 let h=w.h;
 try{
  const {gh,lead}=w;
  const {head,mark}=await marked(w,{hold:true});
  expect(mark).toMatchObject({repo,number:6,revision:1,sources:[{number:900,head}],review_needed:true});
  expect(events(h,'draft.consolidation')).toEqual([expect.objectContaining({repo,number:6,revision:1,sources:[{number:900,head}],by:{token:'morsel',scope:'lead'}})]);
  expect(events(h,'action.draft_consolidate')).toHaveLength(1);
  // Marking writes nothing to GitHub.
  expect(writes(gh)).toEqual([]);
  const {early,late}=await reviewed(w);
  // The review given before the mark does not count; the one given after it was told the sources and their heads.
  expect(early.instructions??'').not.toContain('## Consolidation');
  expect(late.instructions).toContain('## Consolidation (draft_consolidate)');
  expect(late.instructions).toContain(`- ${repo}#900 (https://github.com/${repo}/pull/900) at ${head}`);
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.consolidation).toMatchObject({sources:[{number:900,head}],revision:1});
  expect(s.blockers.map((b:any)=>b.kind)).toEqual(['held']);
  // Released: ready, said as the lead's, and not published by the hub.
  await h.tool(lead,'draft_release',{repo,number:6});
  await settle(h);
  expect(events(h,'draft.ready')).toEqual([expect.objectContaining({revision:1,autopublish:false})]);
  expect(events(h,'action.autopublish')).toEqual([]);
  expect(events(h,'draft.publishing')).toEqual([]);
  expect(gh.pulls).toEqual([]);
  // A restart (the pipeline's sweep of ready drafts) does not publish it either.
  await h.stop();
  h=await startHub(options(gh,{db:w.h.db}));
  await h.hub.start();
  await settle(h);
  expect(gh.pulls).toEqual([]);
  expect(events(h,'action.autopublish')).toEqual([]);
  // The hub's own publication (as auto-publish calls it) is refused for it.
  await expect(h.hub.publish.publishDraft(repo,6,'every required review approved revision 1',{token:'hub',scope:'hub'})).rejects.toThrow('is marked as a consolidation of #900');
  // The lead's, with exactly its sources: published, crediting #900's writers, #900 closed with a link.
  const out=await ask(h,lead,{supersedes:[900]});
  expect(out).toMatchObject({published:true,kind:'pull_request',superseded:[900]});
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!;
  expect(trailers(gh.commits.get(gh.refs.get(`${repo} ${pull.head}`)!)!.message)).toEqual([co('alice',7),co('dave',10)]);
  expect(events(h,'draft.publishing')).toEqual([expect.objectContaining({supersedes:[900],by:{token:'morsel',scope:'lead'}})]);
  expect(state(gh,900)).toBe('closed');
  expect(gh.comments.get(`${repo}#900`)!.map(c=>c.body)).toEqual([`Superseded by ${pull.html_url}, which consolidates this work for ${repo}#6. Closed by Kinetic.`]);
 }finally{await h.stop()}
});

test('a revision written after the mark and approved: draft.ready says autopublish false, and draft_publish with the recorded sources publishes it',async()=>{
 const w=await world();
 const {gh,h,lead,c}=w;
 try{
  const {head}=await marked(w);
  await finish(h,c,'Sound.\nRAN: bun test\nVERDICT: approve','','review');
  // Revision 1's review was given before the mark: not ready.
  let s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.ready).toBe(false);
  expect(s.blockers.map((b:any)=>b.kind)).toEqual(['missing-role','consolidation-unreviewed']);
  expect(events(h,'draft.ready')).toEqual([]);
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Carry the rest of #900.'});
  const fix=await finish(h,c,'Carried the README change of #900.',rev2,'fix');
  expect(fix.instructions).toContain(`- ${repo}#900 (https://github.com/${repo}/pull/900) at ${head}`);
  const review=await finish(h,c,'Carries #900.\nCHECKED: #900 at its head\nVERDICT: approve','','review');
  expect(review.instructions).toContain('## Consolidation (draft_consolidate)');
  s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s).toMatchObject({revision:2,ready:true});
  expect(events(h,'draft.ready')).toEqual([expect.objectContaining({revision:2,autopublish:false})]);
  expect(gh.pulls).toEqual([]);
  expect(await ask(h,lead,{supersedes:[900]})).toMatchObject({published:true,revision:2,superseded:[900]});
  expect(events(h,'draft.publishing')).toEqual([expect.objectContaining({revision:2,supersedes:[900]})]);
  expect(trailers(gh.commits.get(gh.refs.get(`${repo} ${gh.pulls[0]!.head}`)!)!.message)).toEqual([co('alice',7),co('dave',10)]);
  expect(state(gh,900)).toBe('closed');
 }finally{await h.stop()}
});

test('draft_publish of a marked draft is refused, nothing written, without its sources, with another list, or when a source moved; marked again, it needs a fresh review',async()=>{
 const w=await world();
 const {gh,h,lead,op,c}=w;
 try{
  await marked(w,{sources:[900,901]});
  await reviewed(w);
  expect((await h.tool(lead,'draft_status',{repo,number:6})).ready).toBe(true);
  const before=writes(gh).length;
  const refused=async(supersedes:number[]|undefined,text:string)=>{
   await expect(ask(h,lead,supersedes?{supersedes}:{})).rejects.toThrow(text);
   expect(writes(gh).length).toBe(before);
   expect(events(h,'draft.publishing')).toEqual([]);
   expect(h.hub.drafts.live(repo,6)!.pull_task).toBeNull();
  };
  await refused(undefined,'is marked as a consolidation of #900, #901 (draft_consolidate): its first publication names exactly those in supersedes. Nothing was written');
  await refused([900],'names exactly those in supersedes, not #900');
  await refused([901,902],'not #901, #902');
  // A source moved since it was pinned.
  const moved=move(gh,901,`More\n\n${co('erin',11)}`);
  await refused([901,900],'#901 moved since the draft was marked as a consolidation');
  expect([state(gh,900),state(gh,901)]).toEqual(['open','open']);
  // Marked again (by an operator) at the new head: the reviews given before do not count any more.
  const again=await h.tool(op,'draft_consolidate',{repo,number:6,supersedes:[901,900],why:'#901 has one more commit.'});
  expect(again).toMatchObject({review_needed:true,was:[{number:900},{number:901}]});
  expect(again.sources).toEqual([{number:901,head:moved},{number:900,head:expect.any(String)}]);
  // The same list at the same heads: already, nothing recorded.
  expect(await h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900,901],why:'Again.'})).toMatchObject({already:true});
  expect(events(h,'draft.consolidation')).toHaveLength(2);
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.blockers.map((b:any)=>b.kind)).toEqual(['missing-role','consolidation-unreviewed']);
  await refused([900,901],'is not ready at revision 1');
  // A lead's give of review opens a new one, though one stands from before the mark.
  expect((await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Review the new selection.'})).already).toBeUndefined();
  await finish(h,c,'Carries both.\nCHECKED: #900 and #901 at their heads\nVERDICT: approve','','review');
  expect(await ask(h,lead,{supersedes:[900,901]})).toMatchObject({published:true,superseded:[900,901]});
  expect(trailers(gh.commits.get(gh.refs.get(`${repo} ${gh.pulls[0]!.head}`)!)!.message)).toEqual([co('alice',7),co('dave',10),co('erin',11)]);
  expect([state(gh,900),state(gh,901)]).toEqual(['closed','closed']);
  // Published: a mark applies before the first publication only.
  await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'Late.'})).rejects.toThrow('a consolidation is marked before its first publication');
 }finally{await h.stop()}
});

test('draft_consolidate checks what it pins and who asks, and writes nothing to GitHub',async()=>{
 const w=await world();
 const {gh,h,lead,c}=w;
 try{
  source(h,gh,900,[['dave',10]]);
  await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'Early.'})).rejects.toThrow('has no draft');
  await give(h,repo,6,'fix');
  await finish(h,c,'Consolidated #900.',rev1,'fix');
  await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[77],why:'A person\'s.'})).rejects.toThrow('#77 is not a pull request Kinetic opened');
  await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[],why:'None.'})).rejects.toThrow('supersedes is a list of 1 to 20');
  await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:' '})).rejects.toThrow('why is 1 to');
  // Closed on GitHub (the hub has not heard yet): refused.
  gh.items.get(repo)!.find(i=>i.number===900)!.state='closed';
  await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'Closed.'})).rejects.toThrow(`${repo}#900 is closed`);
  expect(events(h,'draft.consolidation')).toEqual([]);
  expect(writes(gh)).toEqual([]);
 }finally{await h.stop()}
});

test('an unmarked draft is still published by the hub once its review approves it',async()=>{
 const {gh,h,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  expect(gh.pulls).toHaveLength(1);
  expect(events(h,'draft.ready')).toEqual([expect.objectContaining({revision:1,autopublish:true})]);
  expect(events(h,'action.autopublish')).toEqual([expect.objectContaining({revision:1,published:true})]);
  expect(events(h,'draft.consolidation')).toEqual([]);
 }finally{await h.stop()}
});

// The first publication fails once at POST /pulls (the branch and its commit are written), then is retried.
for(const path of ['timer','explicit','restart'] as const)test(`a marked draft whose first publication failed is retried (${path}) with its sources and their credit`,async()=>{
 const w=await world(path==='timer'?{delays:[30]}:{});
 let h=w.h;
 const {gh,lead}=w;
 try{
  await marked(w);
  await reviewed(w);
  const pulls=`POST /repos/${repo}/pulls`;
  gh.limits.fail={call:pulls,status:502,times:1};
  // The fake consumes holds before injecting the 502. Let the first POST through and
  // hold the timer's POST even if it arrives before draft_publish returns.
  if(path==='timer')gh.hold(pulls).release();
  const retry=path==='timer'?gh.hold(pulls):null;
  try{
   expect(await ask(h,lead,{supersedes:[900]})).toMatchObject({published:false,retrying:true});
   if(retry){
    let timeout:ReturnType<typeof setTimeout>|undefined;
    try{
     await Promise.race([retry.reached,new Promise<never>((_,reject)=>{
      timeout=setTimeout(()=>reject(new Error('timer did not retry POST /pulls')),3000);
     })]);
    }finally{clearTimeout(timeout)}
   }
   expect(gh.pulls).toEqual([]);
   expect(state(gh,900)).toBe('open');
   // In progress: the mark cannot change.
   await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'Again.'})).rejects.toThrow('is in progress');
  }finally{retry?.release()}
  if(path==='timer'){
   await h.hub.publish.idle();
  }else if(path==='explicit'){
   // Explicit: the sources are named again, and nothing else is taken.
   await expect(ask(h,lead)).rejects.toThrow('is marked as a consolidation of #900');
   expect(await ask(h,lead,{supersedes:[900]})).toMatchObject({published:true,kind:'pull_request',superseded:[900]});
  }else{
   await h.stop();
   h=await startHub(options(gh,{db:w.h.db}));
   await h.hub.start();
   await settle(h);
  }
  expect(gh.calls.filter(c=>c===pulls)).toHaveLength(2);
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!,sha=gh.refs.get(`${repo} ${pull.head}`)!;
  expect(gh.calls.filter(c=>c===`POST /repos/${repo}/git/commits`)).toHaveLength(1);
  expect(trailers(gh.commits.get(sha)!.message)).toEqual([co('alice',7),co('dave',10)]);
  expect(state(gh,900)).toBe('closed');
  expect(events(h,'draft.superseded')).toEqual([expect.objectContaining({pull_url:pull.html_url,closed:[900],failed:[]})]);
  expect(events(h,'task.publish_skipped')).toEqual([]);
  expect(events(h,'action.autopublish')).toEqual([]);
 }finally{await h.stop()}
});

// The review of revision 1 found a dead end: a source pushed to after the first publication failed made every retry fail
// with advice (mark it again) that draft_consolidate then refused. It is skipped instead, and every refusal names the
// way on, a new revision, which a new mark and a new review cover.
test('a source that moves after a marked draft\'s first publication failed stops its retries; a new revision, marked and reviewed again, goes out',async()=>{
 const w=await world({delays:[200]});
 const {gh,h,lead,c}=w;
 try{
  await marked(w);
  await reviewed(w);
  const pulls=`POST /repos/${repo}/pulls`;
  // Refused for good: behind a 502 it may be there, and the new revision would wait for it (#264).
  gh.limits.fail={call:pulls,status:422,times:1};
  const first=await ask(h,lead,{supersedes:[900]});
  expect(first).toMatchObject({published:false,retrying:true});
  const task=Number(first.task);
  const moved=move(gh,900,`More\n\n${co('dave',10)}`);
  // The timer's retry: skipped as consolidation, not retried again.
  for(let i=0;i<300&&!events(h,'task.publish_skipped').length;i++)await Bun.sleep(10);
  await settle(h);
  const skipped=events(h,'task.publish_skipped');
  expect(skipped).toEqual([expect.objectContaining({subject:String(task),reason:'consolidation'})]);
  expect(skipped[0].detail).toContain('#900 moved since the draft was marked as a consolidation');
  expect(skipped[0].detail).toContain('give a fix round for a new revision');
  await Bun.sleep(300);
  await settle(h);
  expect(gh.calls.filter(x=>x===pulls)).toHaveLength(1);
  expect(gh.pulls).toEqual([]);
  expect(state(gh,900)).toBe('open');
  // Every way the lead might try says what works, and none of them is the step it then refuses.
  await expect(ask(h,lead)).rejects.toThrow(`also when it is tried again (task ${task}): the recorded set is never filled in`);
  await expect(ask(h,lead,{supersedes:[900]})).rejects.toThrow(`#900 moved since the draft was marked as a consolidation`);
  await expect(ask(h,lead,{supersedes:[900]})).rejects.toThrow('give a fix round for a new revision (item_give fix or draft_round), then mark that one again');
  await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'#900 moved.'})).rejects.toThrow('give a fix round for a new revision');
  expect(gh.pulls).toEqual([]);
  // The way on: a new revision, marked again at #900's new head, reviewed after that, published with its credit.
  await give(h,repo,6,'fix');
  await finish(h,c,'Carried #900\'s new commit.',rev2,'fix');
  expect(await h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'#900 moved.'})).toMatchObject({revision:2,sources:[{number:900,head:moved}]});
  await reviewed(w);
  expect(await ask(h,lead,{supersedes:[900]})).toMatchObject({published:true,superseded:[900]});
  expect(gh.pulls).toHaveLength(1);
  expect(trailers(gh.commits.get(gh.refs.get(`${repo} ${gh.pulls[0]!.head}`)!)!.message)).toEqual([co('alice',7),co('dave',10)]);
  expect(state(gh,900)).toBe('closed');
  expect(events(h,'action.autopublish')).toEqual([]);
 }finally{await h.stop()}
});

test('concurrent publications of a marked draft open one pull request and close its source once; a mark racing a publication leaves one of them',async()=>{
 const w=await world();
 const {gh,h,lead}=w;
 try{
  await marked(w);
  await reviewed(w);
  const both=await Promise.allSettled([ask(h,lead,{supersedes:[900]}),ask(h,lead,{supersedes:[900],why:'Again at once.'})]);
  await settle(h);
  // One opens it; the other joins that publication, or is refused once the draft is published (nothing written).
  const won=both.flatMap(r=>r.status==='fulfilled'?[r.value]:[]);
  expect(won.length).toBeGreaterThanOrEqual(1);
  for(const r of won)expect(r).toMatchObject({published:true,pull_url:gh.pulls[0]!.html_url});
  for(const r of both)if(r.status==='rejected')expect(String(r.reason)).toMatch(/applies to a draft's first publication|while it was being published/);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.calls.filter(c=>c===`POST /repos/${repo}/pulls`)).toHaveLength(1);
  expect(gh.comments.get(`${repo}#900`)).toHaveLength(1);
  expect(events(h,'draft.superseded')).toHaveLength(1);
 }finally{await h.stop()}
 // A mark and a publication at once: each reads the sources from GitHub before it writes, and whichever writes second
 // is refused with nothing recorded. Held at the first read of #900's commits, the other lands in between.
 for(const first of ['publish','mark'] as const){
  const v=await world();
  try{
   // #901 is another issue's pull request (as in #114), so it does not block the draft before it is marked.
   source(v.h,v.gh,901,[['erin',11]],7);
   await marked(v);
   await reviewed(v);
   const gate=v.gh.hold(`GET /repos/${repo}/pulls/900/commits`);
   const publish=()=>ask(v.h,v.lead,{supersedes:[900]}),mark=()=>v.h.tool(v.lead,'draft_consolidate',{repo,number:6,supersedes:[900,901],why:'#901 too.'});
   const slow=(first==='publish'?publish:mark)().then(r=>({ok:true as const,r}),e=>({ok:false as const,e:String(e)}));
   await gate.reached;
   const fast=await (first==='publish'?mark:publish)();
   gate.release();
   const late=await slow;
   await settle(v.h);
   expect(late.ok).toBe(false);
   if(first==='publish'){
    // Marked again while the publication read #900: it records nothing and writes nothing.
    expect(fast).toMatchObject({review_needed:true,sources:[{number:900},{number:901}]});
    expect(late.ok?'':late.e).toContain('is marked as a consolidation (again) while it was being published: nothing was written');
    expect(v.gh.pulls).toEqual([]);
    expect(events(v.h,'draft.publishing')).toEqual([]);
    expect(events(v.h,'draft.consolidation')).toHaveLength(2);
   }else{
    // Published while the mark read #900: the mark records nothing, and #901 stays open.
    expect(fast).toMatchObject({published:true,superseded:[900]});
    expect(late.ok?'':late.e).toContain('changed while its sources were read: nothing was recorded');
    expect(events(v.h,'draft.consolidation')).toHaveLength(1);
    expect([state(v.gh,900),state(v.gh,901)]).toEqual(['closed','open']);
   }
  }finally{await v.h.stop()}
 }
});

test('a publication started before the draft was marked does not go out without its sources',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  source(h,gh,900,[['dave',10]],7);
  await give(h,repo,6,'fix');
  const first=await finish(h,c,'Bounded the input.',rev1,'fix');
  // The hub's own publication of revision 1 fails at GitHub and waits for its retry.
  gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  expect(events(h,'action.autopublish')).toEqual([expect.objectContaining({revision:1,published:false})]);
  expect(gh.pulls).toEqual([]);
  // Revision 2 is written, and the draft is marked as a consolidation of #900.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Carry #900.'});
  await finish(h,c,'Carried #900.',rev2,'fix');
  await h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'It carries #900.'});
  // Revision 1's publication, tried again, is skipped: nothing is written.
  const before=writes(gh).length;
  expect(await h.tool(op,'task_republish',{task:first.task})).toMatchObject({published:false,skipped:'consolidation'});
  expect(writes(gh).length).toBe(before);
  expect(gh.pulls).toEqual([]);
  expect(state(gh,900)).toBe('open');
 }finally{await h.stop()}
});

// #292: what the task must be told fits nowhere (assignment-sections.ts), and its brief stays as it is.
test('a review that waits for lack of room for two sources runs once the draft is marked again with one, and does not count for that mark; given again before, it still waits',async()=>{
 const w=await world();
 const {gh,h,lead}=w;
 try{
  const {head}=await marked(w,{sources:[900,901]});
  await finish(h,w.c,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','','review');
  await w.c.close();await Bun.sleep(20);
  const give=(o={})=>h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Its sources.',...o});
  const id=Number((await give({instructions:'b'.repeat(16_384)})).task);
  // The longest role prompt with room for both sources, and a byte more.
  let n=32_200;do h.hub.coord.defineRole('review','p'.repeat(n--),undefined,repo);while(h.hub.coord.oversize(h.hub.coord.task(id)!,false));
  h.hub.coord.defineRole('review','p'.repeat(n+2),undefined,repo);
  const c=await h.connect(h.pairNode({login:'carol',id:9}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const waits=async()=>{await Bun.sleep(30);expect(h.hub.coord.task(id)).toMatchObject({state:'open',attempts:0});expect(c.seen('task.assign')).toEqual([])};
  await waits();
  const [row]=(await h.tool(lead,'lead_actions')).actions.filter((a:any)=>a.task===id);
  expect(row).toMatchObject({reason:'brief-too-large'});
  expect(await give()).toMatchObject({task:String(id),opened:false});
  await waits();
  await h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'#901 is not carried.'});
  const a=await finish(h,c,'Carries #900.\nCHECKED: #900, every hunk\nVERDICT: approve','','review');
  expect(a.task).toBe(String(id));
  expect(a.role.prompt).toContain(`- ${repo}#900 (https://github.com/${repo}/pull/900) at ${head}\n`);
  expect(a.role.prompt).not.toContain('#901');
  // Given before the new mark: a review given after it is still needed.
  expect((await h.tool(lead,'draft_status',{repo,number:6})).blockers.map((b:any)=>b.kind)).toContain('consolidation-unreviewed');
  expect(Number((await give()).task)).toBeGreaterThan(id);
 }finally{await h.stop()}
});
