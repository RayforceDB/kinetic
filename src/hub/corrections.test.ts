import {test,expect} from 'bun:test';
import {oneOf,Rdb} from './rdb';
import {createToken} from './tokens';
import {fakeGitHub,give,shipDraft,startHub,type BusClient,type StartedHub} from './testing';
import {linkedIssues} from './prs';

// A pull request task's patch is a correction: one commit appended to the branch of the Kinetic pull
// request it was done for, never another pull request. Verification, retries after a lost answer and
// restarts, concurrent writers, and what a new head does to earlier results.

const user={id:42,login:'maintainer'},bot={id:99,login:'kinetic[bot]'};
const repo='octo/project';
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const fixA=diff('src/a.ts','export const a=1;','export const a=2;');
const readme=diff('README.md','# Project','# Project!');
const notes=diff('NOTES.md','notes','more notes');
type Hook=(input:string,init:RequestInit,real:typeof fetch)=>Promise<Response>|null;

// GitHub calls that write to the repository or open a pull request.
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PATCH|DELETE) \/repos\/octo\/project\/(git\/|pulls$)/.test(c));
const commitsMade=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>c==='POST /repos/octo/project/git/commits').length;
// Comment writes Kinetic attempted, answered or not; reads of comments (background or concurrent) are not writes.
const commentWrites=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PUT|PATCH|DELETE) \/[^?]*\/comments(\/|\?|$)/.test(c));

// A project whose issue #6 Kinetic fixed with pull request #1000 on its kinetic/task-N branch, as hubs did
// before drafts: the draft it was published from is closed, so the pull request is an ordinary Kinetic one
// (a draft's own pull request gets its later revisions with draft_publish, drafts.test.ts). hook sees every
// GitHub call first (null: GitHub answers as usual).
async function kineticPull(o:{db?:Rdb,hook?:{fn:Hook|null},delays?:number[]}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'README.md':'# Project\n','src/a.ts':'export const a=1;\n','NOTES.md':'notes\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const hook=o.hook??{fn:null};
 const fetch=((input:string,init:RequestInit={})=>hook.fn?.(String(input),init,gh.fetch)??gh.fetch(input,init)) as typeof globalThis.fetch;
 const h=await startHub({fake:{...gh,fetch},publish:{delays:o.delays??[30,30,30,30]},...o.db?{db:o.db}:{}});
 await h.hub.start();
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all'});
 await give(h,repo,6,'fix');
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch:fixA});
 await shipDraft(h,Number(a.task));
 h.db.update('draft',{},{state:'closed'});
 const origin=Number(a.task),branch=`kinetic/task-${origin}`,head=gh.refs.get(`${repo} ${branch}`)!;
 expect(gh.pulls).toEqual([expect.objectContaining({number:1000,head:branch,base:'main'})]);
 // GitHub's view of that pull request, as webhooks and the API show it.
 gh.items.get(repo)!.push({number:1000,title:'Fix #6: Crash on empty input',labels:[],user:bot,pr:{head,headRef:branch}});
 return {gh,h,c,origin,branch,head,hook,fetch};
}
const pr=(gh:ReturnType<typeof fakeGitHub>,n=1000)=>gh.items.get(repo)!.find(i=>i.number===n)!;
// Gives the pull request to agents with a role (as a maintainer would on the board).
async function label(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,name:string,n=1000){
 void gh;
 await give(h,repo,n,name.replace(/^kinetic:/,''));
}
async function finishNext(c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 return Number(a.task);
}
const openTasks=(h:StartedHub,role?:string)=>h.db.find<{id:number,role:string,ref:string}>('task',{number:1000,state:oneOf(['open','assigned','waiting'])},{order:'id',cols:['id','role','ref']}).filter(t=>!role||t.role===role);

test('a correction of a Kinetic pull request is one commit on its branch, credited; the new head invalidates old verdicts; a review given again runs once, never the writer',async()=>{
 const {gh,h,c,origin,branch,head}=await kineticPull();
 try{
  // A review asks for changes; a fix is asked for on the pull request (the label stays on it).
  await label(h,gh,'kinetic:review');
  const review=await finishNext(c,'Needs a README line.\n\nVERDICT: changes');
  await label(h,gh,'kinetic:fix');
  expect(h.hub.coord.task(review+1)).toMatchObject({role:'fix',kind:'pr',number:1000,ref:head,target:branch});
  const fix=await finishNext(c,'Added it.',readme);
  await h.hub.publish.idle();

  // No other pull request or branch: the branch of #1000 moved forward by one commit, on the head the task had.
  expect(gh.pulls).toHaveLength(1);
  expect(gh.refs.has(`${repo} kinetic/task-${fix}`)).toBe(false);
  const now=gh.refs.get(`${repo} ${branch}`)!;
  expect(gh.commits.get(now)).toMatchObject({parents:[head]});
  expect(gh.commits.get(now)!.message).toContain(`Kinetic fix task ${fix}`);
  expect(gh.commits.get(now)!.message).toContain('Co-authored-by: alice <7+alice@users.noreply.github.com>');
  expect(gh.fileAt(repo,branch,'README.md')).toBe('# Project!\n');
  expect(gh.fileAt(repo,branch,'src/a.ts')).toBe('export const a=2;\n');
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toEqual([`PATCH /repos/${repo}/git/refs/heads/${branch}`]);
  // The receipt is the correction's own; the pull request stays the result of the task that opened it.
  const url=`https://github.com/${repo}/pull/1000`;
  expect(h.hub.coord.task(fix)).toMatchObject({pull_url:null,correction_sha:now,correction:'pushed',corrected_at:expect.any(Number),publish_error:null});
  expect(h.hub.coord.task(origin)!.pull_url).toBe(url);
  expect(h.hub.coord.tasksForPull(repo,1000).map(t=>t.id)).toEqual([origin]);
  expect(events(h,'task.published').filter(e=>e.subject===String(fix))).toEqual([
   {subject:String(fix),url:`${url}/commits/${now}`,kind:'correction',pull:url,sha:now},
  ]);
  const said=events(h,"room.message").find(e=>e.report===fix).text;
  expect(said).toContain("Added it.");
  expect(gh.comments.size).toBe(0);
  expect(said).toContain(`Pushed to this pull request as ${now.slice(0,12)}: ${url}/commits/${now}`);
  expect(said).not.toContain('Stale');

  // GitHub tells the push (twice, as a redelivery would): the review's verdict is stale; the fix, whose
  // own commit the head is, stays current. A give is one task, so nothing opens by itself (rules would);
  // the review given again runs once at the new head, and the writer is not asked again.
  for(let i=0;i<2;i++)await h.webhook('pull_request',gh.payload('synchronize',repo,1000));
  expect(events(h,'task.stale').map(e=>e.subject)).toEqual([String(review)]);
  expect(h.hub.coord.task(fix)!.stale_at).toBeNull();
  expect(openTasks(h)).toEqual([]);
  await label(h,gh,'kinetic:review');
  await label(h,gh,'kinetic:review');
  expect(openTasks(h)).toEqual([{id:expect.any(Number),role:'review',ref:now}]);
  // A restart's reconciliation asks for nothing more either.
  await h.hub.github!.reconcile();
  expect(openTasks(h)).toEqual([{id:expect.any(Number),role:'review',ref:now}]);
  // Republishing pushes nothing again.
  const before=writes(gh).length;
  expect(await h.tool(createToken(h.db,'brain'),'task_republish',{task:String(fix)})).toMatchObject({published:true,already:true,pull_url:null});
  expect(writes(gh)).toHaveLength(before);
 }finally{await h.stop()}
});

test('a push before or during the correction is never overwritten, no pull request is opened, and the patch is kept',async()=>{
 const hook:{fn:Hook|null}={fn:null};
 const {gh,h,c,branch,head}=await kineticPull({hook});
 try{
  // Before: the branch moved past the head the task was given.
  await label(h,gh,'kinetic:fix');
  const a=await c.next('task.assign');
  const pushed=gh.push(repo,branch,{'NOTES.md':'by hand\n'});
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:readme});
  await h.hub.publish.idle();
  const first=Number(a.task);
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(pushed);
  expect(commitsMade(gh)).toBe(1);   // the issue's fix only
  expect(gh.pulls).toHaveLength(1);
  expect(h.hub.coord.task(first)).toMatchObject({correction:'skipped',correction_sha:null,corrected_at:null,pull_url:null,patch:readme,published_at:null});
  expect(events(h,'task.publish_skipped')).toEqual([{subject:String(first),reason:'moved',step:'correction',detail:expect.stringContaining(`is at ${pushed.slice(0,12)}, not at ${head.slice(0,12)}`)}]);
  expect(events(h,"room.message").find(e=>e.report===first).text).toContain(`The change was not pushed: `);
  expect(events(h,"room.message").find(e=>e.report===first).text).toContain(`Its patch is kept with Kinetic task ${first}.`);

  // During: somebody pushes between the commit and the branch update; GitHub refuses the update.
  pr(gh).pr!.head=pushed;
  await give(h,repo,1000,'fix');   // asked again explicitly
  const b=await c.next('task.assign');
  expect(h.hub.coord.task(Number(b.task))!.ref).toBe(pushed);
  let racer='';
  hook.fn=(input,init,real)=>{
   if(init.method!=='PATCH')return null;
   racer=gh.push(repo,branch,{'NOTES.md':'raced\n'});
   return real(input,init);
  };
  await c.request('task.done',{task:b.task,attempt:b.attempt,output:'Done.',patch:readme});
  await h.hub.publish.idle();
  hook.fn=null;
  const second=Number(b.task),kept=h.hub.coord.task(second)!.correction_sha!;
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(racer);
  expect(gh.fileAt(repo,branch,'NOTES.md')).toBe('raced\n');
  expect(gh.commits.get(kept)).toMatchObject({parents:[pushed]});
  expect(h.hub.coord.task(second)).toMatchObject({correction:'skipped',corrected_at:null,pull_url:null});
  expect(events(h,'task.publish_skipped').at(-1)).toMatchObject({subject:String(second),reason:'moved',step:'correction',sha:kept});
  expect(events(h,"room.message").find(e=>e.report===second).text).toContain(`(commit ${kept.slice(0,12)}, on no branch)`);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.calls.filter(c=>c.startsWith('POST /repos/octo/project/git/refs'))).toHaveLength(1);   // the issue's branch only
  // Neither writer comes back by itself: the label stays, pushes follow.
  pr(gh).pr!.head=racer;
  await h.webhook('pull_request',gh.payload('synchronize',repo,1000));
  pr(gh).pr!.head=gh.push(repo,branch,{'NOTES.md':'again\n'});
  await h.webhook('pull_request',gh.payload('synchronize',repo,1000));
  await h.hub.github!.reconcile();
  expect(openTasks(h,'fix')).toEqual([]);
 }finally{await h.stop()}
});

test('comment writes count failed attempts, not reads',async()=>{
 const gh=fakeGitHub(),api='https://api.github.com/repos/octo/project/issues/1000/comments';
 gh.addRepo(9,{id:100,full_name:repo});
 await gh.fetch(api,{headers:{Authorization:'token ghs_9'}});
 expect(commentWrites(gh)).toEqual([]);
 gh.limits.fail={call:'POST /repos/octo/project/issues/1000/comments',status:502,times:1};
 expect((await gh.fetch(api,{method:'POST',headers:{Authorization:'token ghs_9'},body:JSON.stringify({body:'x'})})).status).toBe(502);
 expect(gh.comments.size).toBe(0);
 expect(commentWrites(gh)).toEqual(['POST /repos/octo/project/issues/1000/comments']);
});

// The publisher's retry may come at once (delay 0) or after the test looked away (pause after task.done): neither the
// lost answer nor the stopping hub leaves it a window, since the retry or the branch update is held where the test looks.
for(const [delay,pause] of [[30,0],[30,80],[0,0],[0,80]] as const)
test(`a lost answer, a crash before the branch moved and a restart never write a second commit; work pushed on top of the correction stays (retry after ${delay} ms, ${pause} ms pause)`,async()=>{
 const db=new Rdb();
 const hook:{fn:Hook|null}={fn:null};
 const k=await kineticPull({db,hook,delays:Array(4).fill(delay)});
 const {gh,c,branch}=k;let h=k.h;
 // Holds still closed when an assertion fails are opened, so stopping the hub doesn't wait on them.
 const holds:(()=>void)[]=[];
 try{
  // Only the publisher reads the pull request here: the hub's background checks (pull request status, actions)
  // would read it too and could take the hold meant for the retry.
  h.hub.prs.stop();h.hub.actions.stop();
  // The branch moves, but the answer is lost; before the retry, somebody pushes on top.
  await label(h,gh,'kinetic:fix');
  // The automatic retry waits at its first GitHub read, held before the lost answer is told.
  let lost=0;
  const held=new Promise<ReturnType<typeof gh.hold>>(told=>{
   hook.fn=(input,init,real)=>init.method==='PATCH'&&!lost++?real(input,init).then(()=>{
    const retry=gh.hold(`GET /repos/${repo}/pulls/1000`);
    holds.push(retry.release);told(retry);
    return Response.json({message:'Bad Gateway'},{status:502});
   }):null;
  });
  const fix=await finishNext(c,'Done.',readme);
  if(pause)await Bun.sleep(pause);
  const retry=await held;
  await retry.reached;
  hook.fn=null;
  const made=h.hub.coord.task(fix)!.correction_sha!;
  expect(h.hub.coord.task(fix)).toMatchObject({correction:'pending',corrected_at:null,publish_tries:1,publish_error:expect.stringContaining('502')});
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(made);
  const onTop=gh.push(repo,branch,{'NOTES.md':'on top\n'});
  // A read of the comments while the retry runs (as the hub's background checks do) is no comment write.
  const read=k.fetch(`https://api.github.com/repos/${repo}/issues/1000/comments`,{headers:{Authorization:'token ghs_9'}});
  retry.release();
  await Promise.all([read,h.hub.publish.idle()]);
  // Reconciled: the stored commit is the correction, and the branch is not moved back.
  expect(h.hub.coord.task(fix)).toMatchObject({correction:'pushed',correction_sha:made,corrected_at:expect.any(Number),publish_error:null});
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(onTop);
  expect(gh.commits.get(onTop)!.parents).toEqual([made]);
  expect(commitsMade(gh)).toBe(2);
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toHaveLength(1);
  expect(commentWrites(gh)).toEqual([]);
  expect(gh.comments.size).toBe(0);

  // A legacy pull request task (finished before an upgrade, publication pending; the old publisher had
  // already made its kinetic/task-M branch): it crashes after its commit, before the branch moved.
  pr(gh).pr!.head=onTop;
  await h.webhook('pull_request',gh.payload('synchronize',repo,1000));
  await give(h,repo,1000,'fix');
  const a=await c.next('task.assign');
  const legacy=Number(a.task),legacyRef=gh.push(repo,'main',{'LEGACY.md':'old\n'});
  gh.refs.set(`${repo} kinetic/task-${legacy}`,legacyRef);
  // The branch update is held until the hub is stopping, then fails: no retry can come before the restart.
  const update=`PATCH /repos/${repo}/git/refs/heads/${branch}`,updating=gh.hold(update);
  holds.push(updating.release);
  gh.limits.fail={call:update,status:502,times:1};
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'More.',patch:notes.replace('-notes','-on top')});
  if(pause)await Bun.sleep(pause);
  await updating.reached;
  await c.close();
  const stopping=h.stop();
  updating.release();
  await stopping;
  const kept=h.hub.coord.task(legacy)!.correction_sha!;
  expect(kept).toMatch(/^[0-9a-f]{40}$/);
  expect(h.hub.coord.task(legacy)).toMatchObject({correction:'pending',published_at:null,publish_tries:1,publish_error:expect.stringContaining('502')});
  expect(gh.calls.filter(c=>c===update)).toHaveLength(2);   // the lost answer's and this one
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(onTop);
  expect(commitsMade(gh)).toBe(3);
  // The hub restarts (an upgrade) on the same database; it resumes, reuses the commit and moves the branch once.
  h=await startHub({fake:gh,publish:{delays:Array(4).fill(delay)},db});
  await h.hub.start();
  await h.hub.publish.idle();
  expect(h.hub.coord.task(legacy)).toMatchObject({correction:'pushed',correction_sha:kept,published_at:null});
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(kept);
  expect(gh.commits.get(kept)!.parents).toEqual([onTop]);
  expect(gh.calls.filter(c=>c===update)).toHaveLength(3);
  expect(gh.fileAt(repo,branch,'NOTES.md')).toBe('more notes\n');
  expect(commitsMade(gh)).toBe(3);
  // Never a child pull request; the legacy branch is left as it was.
  expect(gh.pulls).toHaveLength(1);
  expect(gh.refs.get(`${repo} kinetic/task-${legacy}`)).toBe(legacyRef);
  expect(gh.calls.filter(c=>c.includes(`kinetic/task-${legacy}`))).toEqual([]);
  // Started again: nothing more.
  await h.stop();
  h=await startHub({fake:gh,db});
  await h.hub.start();
  await h.hub.publish.idle();
  expect(commitsMade(gh)).toBe(3);
  expect(gh.pulls).toHaveLength(1);
  for(const id of [fix,legacy])expect(events(h,"room.message").filter(e=>e.report===id)).toHaveLength(1);
  expect(commentWrites(gh)).toEqual([]);
  expect(gh.comments.size).toBe(0);
 }finally{for(const release of holds)release();await h.stop()}
});

test('two of Kinetic\'s writers on the same head: the first correction lands, the other is kept, not stacked or forced',async()=>{
 const {gh,h,c,branch,head}=await kineticPull();
 try{
  await h.tool(createToken(h.db,'brain'),'role_define',{name:'docs',prompt:'Fix the docs.'});
  const c2=await h.connect(h.pairNode({login:'bob',id:8}));
  await label(h,gh,'kinetic:fix');
  await label(h,gh,'kinetic:docs');
  const a=await c.next('task.assign');
  await c2.request('ready',{agents:1,projects:'all'});
  const b=await c2.next('task.assign');
  // Both finish at once; their publications run side by side.
  await Promise.all([c.request('task.done',{task:a.task,attempt:a.attempt,output:'A.',patch:readme}),c2.request('task.done',{task:b.task,attempt:b.attempt,output:'B.',patch:notes})]);
  await h.hub.publish.idle();
  const ts=[h.hub.coord.task(Number(a.task))!,h.hub.coord.task(Number(b.task))!];
  const won=ts.find(t=>t.correction==='pushed')!,lost=ts.find(t=>t.correction==='skipped')!;
  expect(won&&lost).toBeTruthy();
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(won.correction_sha!);
  expect(gh.commits.get(won.correction_sha!)!.parents).toEqual([head]);
  expect(lost).toMatchObject({correction_sha:null,pull_url:null});
  expect(gh.pulls).toHaveLength(1);
  expect(gh.calls.filter(c=>c.startsWith('PATCH '))).toHaveLength(1);
  await c2.close();
 }finally{await h.stop()}
});

test('a pull request that is not verifiably Kinetic\'s, or is closed, gets its private report and no write',async()=>{
 const hook:{fn:Hook|null}={fn:null};
 const {gh,h,c,branch,head}=await kineticPull({hook});
 try{
  const list=gh.items.get(repo)!;
  // A person's pull request; a kinetic/task-N branch no publication of Kinetic recorded; a fork's pull
  // request on Kinetic's branch name; Kinetic's own, closed. (Each labelled for a fix.)
  const other=gh.push(repo,'main',{'X.md':'x\n'});
  gh.refs.set(`${repo} feature`,other);gh.refs.set(`${repo} kinetic/task-510`,other);
  list.push({number:7,title:'By hand',labels:[],user,pr:{head:other,headRef:'feature'}},
   {number:8,title:'Lookalike',labels:[],user,pr:{head:other,headRef:'kinetic/task-510'}},
   {number:9,title:'From a fork',labels:[],user,pr:{head,headRef:branch}});
  hook.fn=(input,init,real)=>{
   if(!/\/pulls\/9$/.test(new URL(input).pathname)||(init.method??'GET')!=='GET')return null;
   return real(input,init).then(r=>r.json()).then((p:any)=>Response.json({...p,head:{...p.head,repo:{id:555,full_name:'mallory/project'}}}));
  };
  const before=writes(gh).length;
  const done:number[]=[];
  for(const n of [7,8,9]){await label(h,gh,'kinetic:fix',n);done.push(await finishNext(c,'Done.',readme))}
  await h.hub.publish.idle();
  // Kinetic's own, closed by the time it finishes.
  await label(h,gh,'kinetic:fix');
  const a=await c.next('task.assign');
  pr(gh).state='closed';
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:readme});
  done.push(Number(a.task));
  await h.hub.publish.idle();
  expect(writes(gh)).toHaveLength(before);
  expect(gh.pulls).toHaveLength(1);
  expect(events(h,'task.publish_skipped').map(e=>[Number(e.subject),e.reason,e.step])).toEqual([[done[0],'not-kinetic','correction'],[done[1],'not-kinetic','correction'],[done[2],'not-kinetic','correction'],[done[3],'item-closed','correction']]);
  for(const [i,n] of [[0,7],[1,8],[2,9],[3,1000]] as const){
   expect(h.hub.coord.task(done[i]!)).toMatchObject({correction:'skipped',pull_url:null,patch:readme,published_at:null});
   expect(events(h,"room.message").find(e=>e.report===done[i]).text).toContain('The change was not pushed');
  }
  // Asked again, it is still refused: no write, no second comment, never a pull request.
  const token=createToken(h.db,'brain');
  for(const id of done)expect(await h.tool(token,'task_republish',{task:String(id),force:true})).toMatchObject({published:true,already:true,pull_url:null});
  expect(writes(gh)).toHaveLength(before);
  expect(gh.pulls).toHaveLength(1);
  expect(gh.comments.size).toBe(0);
 }finally{await h.stop()}
});

for(const role of ['review','quality','quality-fix','writer-audit','writer-quality'])
test(`PR correction permission: ${role}`,async()=>{
 const {gh,h,c,branch,head}=await kineticPull();
 try{
  if(!h.hub.coord.role(role,repo))h.hub.coord.defineRole(role,'Check it.');
  const before=writes(gh).length;
  await label(h,gh,`kinetic:${role}`);
  const id=await finishNext(c,role==='writer-quality'?'Done.\nVERDICT: comment':'Done.',readme);
  await h.hub.publish.idle();
  const t=h.hub.coord.task(id)!;
  if(role==='writer-quality'){
   expect(t.correction).toBe('pushed');
   expect(gh.refs.get(`${repo} ${branch}`)).toBe(t.correction_sha!);
  }else{
   expect(t).toMatchObject({patch:readme,correction:'skipped',correction_sha:null,corrected_at:null,published_at:null});
   expect(events(h,'task.publish_skipped')).toEqual([expect.objectContaining({subject:String(id),reason:'not-writer',step:'correction'})]);
   expect(writes(gh)).toHaveLength(before);
   expect(gh.refs.get(`${repo} ${branch}`)).toBe(head);
  }
 }finally{await h.stop()}
});

for(const prior of ['pushed','lost response','unlanded'])test(`reopened writer cannot republish over a prior correction: ${prior}`,async()=>{
 const {gh,h,c,hook,branch}=await kineticPull();
 try{
  await label(h,gh,'kinetic:fix');
  // Lose the answer either before or after GitHub moves the branch. Disable
  // the short test retry timer so only the explicit request can reconcile it.
  h.hub.publish.stop();
  if(prior!=='pushed')hook.fn=(input,init,real)=>init.method!=='PATCH'?null:(async()=>{
   if(prior==='lost response')await real(input,init);
   return Response.json({}, {status:502});
  })();
  const id=await finishNext(c,'First',readme);
  await h.hub.publish.idle();hook.fn=null;
  const first=h.hub.coord.task(id)!,sha=first.correction_sha!;
  expect(first.correction).toBe(prior==='pushed'?'pushed':'pending');
  const before=gh.calls.length;
  h.hub.coord.reopen(id);
  expect(await finishNext(c,'Replacement',notes)).toBe(id);
  await h.hub.publish.idle();
  expect(gh.calls.slice(before)).toEqual([]);
  const token=createToken(h.db,'brain');
  for(const force of [false,true]){
   const result=await h.tool(token,'task_republish',{task:String(id),force});
   expect(result.error).toContain("new writer task");
   expect(result).toMatchObject({published:false,already:false,skipped:'prior-correction',error:expect.stringContaining('new patch was not pushed')});
   await h.hub.publish.pending();
  }
  const landed=prior!=='unlanded';
  expect(h.hub.coord.task(id)).toMatchObject({patch:notes,correction_sha:sha,correction:landed?'pushed':'pending',
   corrected_at:landed?first.corrected_at??expect.any(Number):null});
  expect(events(h,'task.publish_skipped').filter(e=>e.subject===String(id))).toEqual(Array(2).fill(expect.objectContaining({
   step:'correction',attempt:2,sha,reason:'prior-correction',detail:expect.stringContaining(landed?'was pushed':'not confirmed')})));
  const receipts=events(h,'task.published').filter(e=>e.subject===String(id));
  expect(receipts).toHaveLength(landed?1:0);
  if(landed){expect(receipts[0].sha).toBe(sha);expect(receipts[0].attempt).toBeUndefined()}
  expect(events(h,'room.message').filter(e=>e.report===id&&e.attempt===2).map(e=>e.text)).toEqual(['Replacement']);
  expect(gh.calls.slice(before).filter(c=>!c.startsWith('GET '))).toEqual([]);
  expect(gh.fileAt(repo,branch,'NOTES.md')).toBe('notes\n');
 }finally{await h.stop()}
});

test('a correction of a pull request titled "Fix #6: ..." does not close #6 again from its commit (#33)',async()=>{
 const {gh,h,c,branch}=await kineticPull();
 try{
  await label(h,gh,'kinetic:fix');
  const fix=await finishNext(c,'Added a README line.',readme);
  await h.hub.publish.idle();
  const sha=h.hub.coord.task(fix)!.correction_sha!;
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(sha);
  const message=gh.commits.get(sha)!.message;
  expect(message.split('\n')[0]!.replaceAll('​','')).toBe('Follow up on #1000: Fix #6: Crash on empty input');
  expect(linkedIssues(message,0)).toEqual([]);
  expect(h.hub.coord.task(fix)!.scope??null).toBeNull();
 }finally{await h.stop()}
});

// Two refusals, neither of which writes to GitHub: the hub takes no result with the gitlink of a repository that is no
// submodule (#225), and the publisher refuses the whole patch for any gitlink the hub does take (#227).
const added=(path:string)=>`diff --git a/${path} b/${path}\nnew file mode 160000\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+Subproject commit ${'1'.repeat(40)}\n`;
const wrote=(gh:ReturnType<typeof fakeGitHub>,before:number)=>gh.calls.slice(before).filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));
test('a correction with the gitlink of a nested repository is refused as a result: the other edits and the path are kept, nothing is written',async()=>{
 const {gh,h,c,branch,head}=await kineticPull();
 try{
  const before=gh.calls.length;
  await label(h,gh,'kinetic:fix');
  const a=await c.next('task.assign'),id=Number(a.task);
  expect(await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Added it.',patch:readme+added('vendor/lib')})).toEqual({ok:true,duplicate:false,refused:true});
  await h.hub.publish.idle();
  // The next attempt gets the edits and is told; what it finishes with is refused too, and that ends the task.
  const b=await c.next('task.assign');
  expect(b).toMatchObject({task:a.task,attempt:2,patch:readme,omitted:['vendor/lib/']});
  expect(await c.request('task.done',{task:b.task,attempt:b.attempt,output:'Added it.',patch:readme})).toMatchObject({refused:true});
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({state:'abandoned',patch:readme,output:null,correction_sha:null});
  expect(events(h,'task.released').filter(e=>e.subject===String(id)).map(e=>e.detail)).toEqual(Array(2).fill(expect.stringContaining('"vendor/lib/"')));
  expect(events(h,'task.done').filter(e=>e.subject===String(id))).toEqual([]);
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(head);
  expect(wrote(gh,before)).toEqual([]);
 }finally{await h.stop()}
});
for(const [name,gitlink] of [
 ['update',`diff --git a/vendor/lib b/vendor/lib\nindex 1111111..2222222 160000\n--- a/vendor/lib\n+++ b/vendor/lib\n@@ -1 +1 @@\n-Subproject commit ${'1'.repeat(40)}\n+Subproject commit ${'2'.repeat(40)}\n`],
 ['addition .gitmodules names',`diff --git a/.gitmodules b/.gitmodules\nnew file mode 100644\n--- /dev/null\n+++ b/.gitmodules\n@@ -0,0 +1,2 @@\n+[submodule "vendor/lib"]\n+\tpath = vendor/lib\n${added('vendor/lib')}`],
] as const)test(`a submodule's gitlink ${name} is a result the publisher refuses whole, before writes`,async()=>{
 const {gh,h,c,branch,head}=await kineticPull();
 try{
  const before=gh.calls.length;
  await label(h,gh,'kinetic:fix');
  const patch=readme+gitlink;
  const id=await finishNext(c,'Added it.',patch);
  await h.hub.publish.idle();
  expect(h.hub.coord.task(id)).toMatchObject({state:'done',patch,correction:'skipped',correction_sha:null});
  expect(events(h,'task.publish_skipped')).toContainEqual({subject:String(id),reason:'patch',step:'correction',detail:expect.stringMatching(/Unsupported gitlink.*vendor\/lib/)});
  expect(gh.refs.get(`${repo} ${branch}`)).toBe(head);
  expect(wrote(gh,before)).toEqual([]);
 }finally{await h.stop()}
});
