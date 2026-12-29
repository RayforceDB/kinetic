// #437: a published Rayforce dev draft opened as partial work, given a fix since, its latest revision published, its text edited
// and settled with draft_scope as a fix. Its final footer, written while it was partial, still says "Partial work on #N", so the live
// squash check rightly blocks its merge. draft_footer repairs that footer with one pinned same-tree commit; draft_scope then
// settles the new head. On the fake GitHub.
import {test,expect} from 'bun:test';
import {rayFooter} from './live-squash';
import {squashMessage} from './squash';
import {createToken} from './tokens';
import type {Later} from './prs';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

const repo='RayforceDB/rayforce',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');
const rev3=rev1+diff('README.md','# Project','# Project!!');
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
const approve='Fine.\nRAN: bun test\nVERDICT: approve';
const advice=['Empty inputs return zero.','Only output aggregates return zero on empty input.'];
const unrelated='Pass the separator by name.';
const manual='Co-authored-by: bob <8+bob@users.noreply.github.com>';
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
const footer=(message:string)=>message.split('\n\n').at(-1)!;
// Rayforce release notes read the final paragraph of the joined messages.
const effective=(messages:string[])=>rayFooter(squashMessage('fix: empty inputs',messages).message);

// Revision 1, partial work with a migration line, published as "Part of #6"; revision 2, given as a fix, published on top with
// a line that retires revision 1's (a published correction), and a person's own credit on the branch. The description now says
// "Fixes #6." and draft_scope settled the pull request as a fix at that head.
async function world(o:{settled?:boolean,gh?:ReturnType<typeof fakeGitHub>}={}){
 const gh=o.gh??fakeGitHub();
 // The hub's own pull request checks run on these timers; paused, one that comes due waits until resumed, so a test
 // can be sure no check of the hub's reads GitHub alongside the call it holds.
 const checks={paused:false,due:[] as (()=>void)[]};
 const later:Later=(run,ms)=>{
  let live=true;
  const go=()=>{if(live)run()};
  const t=setTimeout(()=>checks.paused?checks.due.push(go):go(),ms);
  return {cancel(){live=false;clearTimeout(t)}};
 };
 gh.addRepo(9,{id:100,default_branch:'dev',full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,reviewDelivery:true,prStatus:{delayMs:0,later}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 await finish(h,c,'Half of it.\nSCOPE: partial\nBREAKING CHANGE: '+advice[0],rev1);
 await finish(h,c,approve);
 expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:1});
 const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
 expect(pull.body).toContain('Partial work on #6');
 const item={number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},
  pr:{head:gh.refs.get(key)!,headRef:pull.head,base:'dev',merged:false,mergeableState:'clean'},state:'open' as 'open'|'closed'};
 gh.items.get(repo)!.push(item);
 await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Finish it.',scope:'fix'});
 await finish(h,c,'All of it.\nSCOPE: fix\nBREAKING CHANGE: '+advice[1]+'\nBREAKING CHANGE: '+unrelated,rev2);
 await finish(h,c,approve);
 expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:2});
 item.pr.head=gh.refs.get(key)!;
 // A person's own credit on the published commit: kept by every later footer.
 gh.commits.get(item.pr.head)!.message+='\n'+manual;
 const st=await h.tool(lead,'draft_status',{repo,number:6});
 const pin=(revision:number)=>({revision,index:1,digest:st.revisions[revision-1].migration[0].digest});
 const tree=()=>gh.commits.get(item.pr.head)!.tree;
 await h.tool(lead,'draft_breaking',{repo,number:6,why:'Revision 2 restricts it.',revision:2,head:item.pr.head,tree:tree(),replaces:[{...pin(1),superseded_by:pin(2)}]});
 item.pr.head=gh.refs.get(key)!;
 item.body=item.body.replace(/^Partial work on #6 .*$/m,'Fixes #6.');
 const green=(sha=item.pr.head)=>gh.checkRuns.set(sha,[{name:'ci',status:'completed',conclusion:'success'}]);
 green();
 await settle(h);
 const scope=(head?:string)=>h.tool(lead,'draft_scope',{repo,number:6,scope:'fix',why:'Its text says Fixes #6.',...head?{head}:{}});
 if(o.settled!==false)expect(await scope(item.pr.head)).toMatchObject({scope:'fix',head:item.pr.head});
 const pins={repo,number:6,revision:2,head:item.pr.head,tree:tree(),scope:'fix',why:'Settled as a fix; the footer still says partial.'};
 const blockers=async()=>(await h.hub.prs.get(repo,item.number,true)).blockers;
 return {gh,h,lead,op,c,item,key,pins,green,scope,blockers,checks};
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o?:Parameters<typeof world>[0])=>test(`partial → fix footer: ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
});
const kinds=(b:{kind:string}[])=>b.map(x=>x.kind);

run('settled as a fix, the stale partial footer blocks the merge',async w=>{
 const message=w.gh.commits.get(w.pins.head)!.message;
 expect(footer(message)).toContain('Partial work on #6');
 expect(kinds(await w.blockers())).toContain('squash-scope');
 expect(kinds(await w.blockers())).not.toContain('scope-mismatch');
});

const recover=(w:World,x:Record<string,unknown>={})=>w.h.tool(w.lead,'draft_footer',{...w.pins,...x});

run('one same-tree commit on the pinned head carries the settled link, active advice and every credit; the retry confirms it',async w=>{
 const {gh,h,pins,key}=w,before=gh.writes.length,settled=events(h,'draft.scope_settled').length;
 const r=await recover(w);
 const sha=gh.refs.get(key)!,commit=gh.commits.get(sha)!;
 expect(r).toMatchObject({sha,parent:pins.head,revision:2,tree:pins.tree,scope:'fix',
  next:`draft_scope {repo: "${repo}", number: 6, scope: "fix", head: "${sha}", why: "Confirm the settled fix after footer repair."}`});
 expect(r.already).toBeUndefined();
 expect(commit).toMatchObject({parents:[pins.head],tree:pins.tree,verified:false});
 expect(footer(commit.message)).toBe(['Fixes #6.','BREAKING CHANGE: '+advice[1],'BREAKING CHANGE: '+unrelated,'Co-authored-by: alice <7+alice@users.noreply.github.com>',manual].join('\n'));
 // Rayforce release notes read the retired advice nowhere, the survivor once, every credit.
 const messages=[pins.head,sha].map(s=>gh.commits.get(s)!.message);
 const f=effective(messages);
 expect(f.notes).toEqual([advice[1],unrelated]);
 expect(f.credits).toEqual(['Co-authored-by: alice <7+alice@users.noreply.github.com>',manual]);
 expect(f.lines).toContain('Fixes #6.');
 expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/git/commits`,'POST /graphql']);
 expect(events(h,'draft.footer')).toMatchObject([{sha,parent:pins.head,revision:2,tree:pins.tree,scope:'fix'}]);
 expect(events(h,'action.draft_footer')).toMatchObject([{sha,head:pins.head}]);
 // No decision is recorded: the new head needs its own.
 expect(events(h,'draft.scope_settled')).toHaveLength(settled);
 // The same pins again, as after a lost answer: confirmed, nothing written.
 const again=gh.writes.length;
 expect(await recover(w)).toMatchObject({sha,already:true,next:r.next});
 expect(gh.writes.slice(again)).toEqual([]);
 expect(events(h,'draft.footer')).toHaveLength(1);
});

run('the new head waits for draft_scope there, then has no scope or squash blockers, and merges only after its own checks',async w=>{
 const {gh,h,op,item,pins}=w;
 await h.tool(op,'project_set',{repo,automerge:'kinetic'});
 const {sha,next}=await recover(w);
 expect(item.pr.head).toBe(sha);
 const merges=()=>gh.calls.filter(x=>x.startsWith(`PUT /repos/${repo}/pulls/${item.number}/merge`));
 // Its parent's checks passed; none ran at the new head yet.
 w.green(pins.head);
 await settle(h);
 const status=await h.tool(op,'pr_status',{repo,number:item.number});
 expect(status.head.sha).toBe(sha);
 let b=await w.blockers();
 expect(kinds(status.blockers)).toContain('scope-mismatch');
 expect(kinds(b)).toContain('scope-mismatch');
 expect(b.find(x=>x.kind==='scope-mismatch')!.detail).toContain('stale');
 expect(kinds(b).filter(k=>k.startsWith('squash-'))).toEqual([]);
 await h.hub.pipeline.automerge(repo,item.number);
 expect(merges()).toEqual([]);
 expect((await h.tool(op,'item_merge',{repo,number:item.number,sha}).catch((e:Error)=>({error:e.message}))).error).toContain('checks pending: ci ran at');
 // Not even force passes the stale decision.
 expect((await h.tool(op,'item_merge',{repo,number:item.number,sha,force:true}).catch((e:Error)=>({error:e.message}))).error).toContain('scope');
 expect(next).toBe(`draft_scope {repo: "${repo}", number: 6, scope: "fix", head: "${sha}", why: "Confirm the settled fix after footer repair."}`);
 expect(await w.scope(sha)).toMatchObject({scope:'fix',head:sha});
 // Settled at the new head: checks there still decide.
 for(const run of [null,{name:'ci',status:'queued',conclusion:null}]){
  gh.checkRuns.set(sha,run?[run]:[]);
  b=await w.blockers();
  expect(kinds(b).filter(k=>k==='scope-mismatch'||k.startsWith('squash-'))).toEqual([]);
  expect(kinds(b)).toContain('checks-pending');
  await h.hub.pipeline.automerge(repo,item.number);
  expect(merges()).toEqual([]);
  expect((await h.tool(op,'item_merge',{repo,number:item.number,sha}).catch((e:Error)=>({error:e.message}))).error).toBeDefined();
 }
 w.green(sha);
 expect(await w.blockers()).toEqual([]);
 await h.hub.pipeline.automerge(repo,item.number);
 expect(merges()).toHaveLength(1);
 expect(events(h,'action.automerge')).toMatchObject([{head:sha}]);
});

run('stale pins, another scope, disagreeing text, closed or merged pulls and a writer at work: refused, nothing written',async w=>{
 const {gh,h,lead,item,pins}=w,before=gh.writes.length,settled=events(h,'draft.scope_settled').length;
 const other='a'.repeat(40);
 for(const [delta,said] of [[{head:other},'last wrote'],[{tree:other},'tree'],[{revision:1},'latest revision'],[{revision:3},'latest revision'],
  [{scope:'partial'},'scope'],[{head:'abc'},''],[{why:''},'why']] as [Record<string,unknown>,string][])
  await expect(recover(w,delta)).rejects.toThrow(said);
 const body=item.body;
 item.body=body.replace('Fixes #6.','Partial work on #6.');
 await expect(recover(w)).rejects.toThrow(/does not (agree|hold)/);
 item.body=body;
 item.state='closed';
 await expect(recover(w)).rejects.toThrow('closed');
 item.state='open';item.pr.merged=true;
 await expect(recover(w)).rejects.toThrow('merged');
 item.pr.merged=false;
 await h.tool(lead,'draft_hold',{repo,number:6,why:'Wait.'});
 await expect(recover(w)).rejects.toThrow('held');
 await h.tool(lead,'draft_release',{repo,number:6,why:'Go.'});
 await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'One more round.'});
 await w.c.next('task.assign');
 await expect(recover(w)).rejects.toThrow(/writing/);
 expect(gh.writes.slice(before)).toEqual([]);
 expect(events(h,'draft.footer')).toEqual([]);
 expect(events(h,'draft.footer_prepared')).toEqual([]);
 expect(events(h,'draft.scope_settled')).toHaveLength(settled);
});

run('without a decision, or with one made at another head: refused, nothing written',async w=>{
 const {gh,h,lead,pins}=w,before=gh.writes.length;
 await expect(recover(w)).rejects.toThrow('no draft_scope decision');
 expect(await w.scope(pins.head)).toMatchObject({scope:'fix'});
 // Another commit of Kinetic's own (a migration line added) moves the head past the decision.
 await h.tool(lead,'draft_breaking',{repo,number:6,text:'Rename sep to delimiter.',why:'Asked.'});
 const head=w.item.pr.head,tree=gh.commits.get(head)!.tree,mark=gh.writes.length;
 expect(head).not.toBe(pins.head);
 await expect(recover(w,{head,tree})).rejects.toThrow('does not hold');
 expect(gh.writes.slice(mark)).toEqual([]);
 expect(gh.writes.slice(before,mark)).toHaveLength(2);
 expect(events(h,'draft.footer')).toEqual([]);
},{settled:false});

run('a branch moved while the commit was written is not overwritten',async w=>{
 const {gh,h,item,key}=w,before=gh.writes.length;
 const hold=gh.hold(`POST /repos/${repo}/git/commits`);
 const attempt=recover(w);
 await hold.reached;
 const moved=gh.push(repo,item.pr.headRef,{});
 item.pr.head=moved;
 hold.release();
 await expect(attempt).rejects.toThrow('moved');
 expect(gh.refs.get(key)).toBe(moved);
 // The commit object stays on no branch; the branch is never asked to move.
 expect(gh.writes.slice(before).filter(x=>x!==`POST /repos/${repo}/git/refs`&&!x.startsWith(`PATCH /repos/${repo}/git/refs`))).toEqual([`POST /repos/${repo}/git/commits`]);
 expect(events(h,'draft.footer')).toEqual([]);
 await expect(recover(w)).rejects.toThrow('nothing written');
});

function loseResponse(gh:ReturnType<typeof fakeGitHub>,path='/graphql'){
 const send=gh.fetch;
 let lose=false,dropped='';
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  const response=await send(input,init);
  if(lose&&init.method==='POST'&&new URL(input).pathname===path){
   const query=path==='/graphql'?String(JSON.parse(String(init.body)).query):'';
   if(path==='/graphql'&&!query.includes('updateRefs'))return response;
   dropped=query||path;
   lose=false;
   throw Error('lost response');
  }
  return response;
 }) as typeof send;
 return ()=>{lose=true;return ()=>dropped};
}
test('partial → fix footer: a lost answer reports the prepared commit and the pinned retry; the retry confirms it without writing again',async()=>{
 const gh=fakeGitHub(),drop=loseResponse(gh);
 const w=await world({gh});
 try{
  const {h,pins,key}=w,before=gh.writes.length;
  const dropped=drop();
  const mutation=gh.hold('POST /graphql updateRefs');
  const attempt=recover(w).then(()=>null,(e:Error)=>e.message);
  await mutation.reached;
  try{
   const read=await gh.fetch('https://api.github.com/graphql',{method:'POST',body:JSON.stringify({query:'query { repository(owner:"RayforceDB", name:"rayforce") { pullRequest(number:1000) { reviewThreads(first:1) { nodes { id } } } } }'})});
   expect(read.ok).toBe(true);
   expect(dropped()).toBe('');
  }finally{mutation.release()}
  const error=await attempt;
  expect(dropped()).toContain('updateRefs');
  const prepared=events(h,'draft.footer_prepared').at(-1);
  expect(prepared).toMatchObject({parent:pins.head,revision:2,tree:pins.tree,scope:'fix'});
  expect(error).toContain(`Commit ${prepared.sha} was prepared`);
  expect(error).toContain("GitHub's answer to the branch update was lost");
  expect(error).toContain(`draft_footer {repo: "${repo}", number: 6, revision: 2, head: "${pins.head}", tree: "${pins.tree}", scope: "fix", why: ${JSON.stringify(pins.why)}}`);
  expect(gh.refs.get(key)).toBe(prepared.sha);
  expect(events(h,'draft.footer')).toEqual([]);
  const mark=gh.writes.length;
  expect(gh.writes.slice(before,mark)).toEqual([`POST /repos/${repo}/git/commits`,'POST /graphql']);
  expect(await recover(w)).toMatchObject({sha:prepared.sha,already:true});
  expect(gh.writes.slice(mark)).toEqual([]);
  expect(events(h,'draft.footer')).toMatchObject([{sha:prepared.sha}]);
 }finally{await w.h.stop()}
});

run('a later revision publishes on top of the repaired footer without any acknowledgement',async w=>{
 const {gh,h,lead,c,item,key}=w;
 const {sha}=await recover(w);
 expect(await w.scope(sha)).toMatchObject({head:sha});
 await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'One more case.'});
 await finish(h,c,'One more case.',rev3);
 await finish(h,c,approve);
 expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:3});
 const head=gh.refs.get(key)!,commit=gh.commits.get(head)!;
 expect(commit.parents).toEqual([sha]);
 expect(footer(commit.message)).toBe(['Fixes #6.','BREAKING CHANGE: '+advice[1],'BREAKING CHANGE: '+unrelated,'Co-authored-by: alice <7+alice@users.noreply.github.com>',manual].join('\n'));
 expect(events(h,'draft.successor_acknowledged')).toEqual([]);
 item.pr.head=head;
 w.green(head);
 const b=await w.blockers();
 expect(kinds(b).filter(k=>k.startsWith('squash-'))).toEqual([]);
 // A new revision needs its own decision, as ever.
 expect(kinds(b)).toContain('scope-mismatch');
});

run('a lagging PR on confirmation and retry names the prepared SHA and retry without another write',async w=>{
 const {gh,key,item,pins}=w;
 const mutation=gh.hold('POST /graphql updateRefs');
 const attempt=recover(w);
 await mutation.reached;
 const confirmation=gh.hold('GET /repos/'+repo+'/git/ref/heads/');
 mutation.release();
 await confirmation.reached;
 const made=gh.refs.get(key)!;
 item.pr.head=pins.head;
 confirmation.release();
 const before=gh.writes.length;
 const first=await attempt.catch((e:Error)=>e.message);
 expect(first).toContain(made);
 expect(first).toContain('draft_footer {');
 await expect(recover(w)).rejects.toThrow(made);
 // Even if both reads lag, GitHub already acknowledged the conditional update.
 gh.refs.set(key,pins.head);
 await expect(recover(w)).rejects.toThrow(made);
 gh.refs.set(key,made);
 item.pr.head=made;
 expect(await recover(w)).toMatchObject({sha:made,already:true});
 expect(gh.writes.slice(before)).toEqual([]);
});

run('preview rejects a nonconventional title before creating any object',async w=>{
 const before=w.gh.writes.length;
 w.item.title='Empty inputs';
 await expect(recover(w)).rejects.toThrow('conventional subject');
 expect(w.gh.writes.slice(before)).toEqual([]);
});

run('only a partial footer is eligible for recovery',async w=>{
 const {gh,pins}=w,before=gh.writes.length;
 const commit=gh.commits.get(pins.head)!;
 commit.message=commit.message.replace(/^Partial work on #6 .*$/m,'Refs #6.');
 await expect(recover(w)).rejects.toThrow('partial footer');
 expect(gh.writes.slice(before)).toEqual([]);
});

run('a message or migration input cannot trigger a write',async w=>{
 const before=w.gh.writes.length;
 for(const arg of [{message:'anything'},{text:'more advice'},{replaces:[]}])
  await expect(recover(w,arg)).rejects.toThrow('unexpected');
 expect(w.gh.writes.slice(before)).toEqual([]);
});

run('a rewind after the last read wins the conditional ref update',async w=>{
 const {gh,key,item,pins,h}=w;
 const mutation=gh.hold('POST /graphql updateRefs');
 const attempt=recover(w);
 await mutation.reached;
 const parent=gh.commits.get(pins.head)!.parents[0]!;
 gh.refs.set(key,parent);
 item.pr.head=parent;
 mutation.release();
 await expect(attempt).rejects.toThrow('moved');
 expect(gh.refs.get(key)).toBe(parent);
 expect(events(h,'draft.footer')).toEqual([]);
});

test('partial → fix footer: lost update response and rewind never authorize another update',async()=>{
 const gh=fakeGitHub(),drop=loseResponse(gh);
 const w=await world({gh});
 try{
  const dropped=drop();
  await expect(recover(w)).rejects.toThrow("GitHub's answer to the branch update was lost");
  expect(dropped()).toContain('updateRefs');
  const made=gh.refs.get(w.key)!;
  expect(made).not.toBe(w.pins.head);
  gh.refs.set(w.key,w.pins.head);
  w.item.pr.head=w.pins.head;
  const before=gh.writes.length;
  const error=await recover(w).catch((e:Error)=>e.message);
  expect(gh.writes.slice(before)).toEqual([]);
  expect(error).toContain(made);
  expect(error).toContain('draft_footer {');
  expect(gh.refs.get(w.key)).toBe(w.pins.head);
  expect(events(w.h,'draft.footer')).toEqual([]);
 }finally{await w.h.stop()}
});

test('partial → fix footer: lost creation response recovers the exact object without creating again',async()=>{
 const gh=fakeGitHub(),drop=loseResponse(gh,`/repos/${repo}/git/commits`);
 const w=await world({gh});
 try{
  const before=gh.writes.length,old=new Set(gh.commits.keys());
  const dropped=drop();
  const error=await recover(w).catch((e:Error)=>e.message);
  expect(dropped()).toBe(`/repos/${repo}/git/commits`);
  const [made]=[...gh.commits.keys()].filter(s=>!old.has(s));
  expect(gh.refs.get(w.key)).toBe(w.pins.head);
  expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/git/commits`]);
  expect(events(w.h,'draft.footer_creating')).toMatchObject([{sha:made}]);
  // Until the object is readable and agrees with the fresh preview, even the ref update must wait.
  const commit=gh.commits.get(made!)!;
  gh.limits.fail={call:`GET /repos/${repo}/git/commits/${made}`,status:503,times:1};
  await expect(recover(w)).rejects.toThrow(made!);
  gh.commits.set(made!,{...commit,parents:[]});
  await expect(recover(w)).rejects.toThrow('differs');
  expect(gh.writes.slice(before+1)).toEqual([]);
  gh.commits.set(made!,commit);
  expect(await recover(w)).toMatchObject({sha:made});
  expect(gh.writes.slice(before+1)).toEqual(['POST /graphql']);
  expect(error).toContain(made!);
  expect(error).toContain('draft_footer {');
  expect(events(w.h,'draft.footer_prepared')).toMatchObject([{sha:made}]);
 }finally{await w.h.stop()}
});

run('a branch rewind during history retrieval with a lagging PR prevents even object creation',async w=>{
 const {gh,key,item,pins}=w,before=gh.writes.length;
 // The live squash check of the hub's pull request checks reads the same commits: none may run, and take the hold, before
 // the recovery has read the branch and the pull request at the pinned head and reaches its own read of the history.
 w.checks.paused=true;
 await settle(w.h);
 const reads=gh.calls.length,history=`GET /repos/${repo}/pulls/${item.number}/commits`;
 const held=gh.hold(history);
 const attempt=recover(w);
 await held.reached;
 const seen=gh.calls.slice(reads);
 expect(seen.filter(c=>c.startsWith(history))).toEqual([seen.at(-1)!]);
 expect(seen).toContain(`GET /repos/${repo}/git/ref/heads/${item.pr.headRef}`);
 const parent=gh.commits.get(pins.head)!.parents[0]!;
 gh.refs.set(key,parent);
 held.release();
 await expect(attempt).rejects.toThrow('moved');
 expect(gh.writes.slice(before)).toEqual([]);
 expect(gh.refs.get(key)).toBe(parent);
});

run('a failed ref read after creation reports the prepared SHA and retry before any branch update',async w=>{
 const {gh,h}=w,before=gh.writes.length;
 const create=gh.hold(`POST /repos/${repo}/git/commits`);
 const attempt=recover(w);
 await create.reached;
 gh.limits.fail={call:`GET /repos/${repo}/git/ref/heads/`,status:503,times:1};
 create.release();
 const error=await attempt.catch((e:Error)=>e.message);
 const {sha}=events(h,'draft.footer_prepared').at(-1);
 expect(error).toContain(sha);
 expect(error).toContain('draft_footer {');
 expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/git/commits`]);
 expect(await recover(w)).toMatchObject({sha});
 expect(gh.writes.slice(before+1)).toEqual(['POST /graphql']);
});

for(const call of [`POST /repos/${repo}/git/commits`,'POST /graphql updateRefs']){
 run(`a 429 on ${call} allows a revalidated retry with the same pins`,async w=>{
  const {gh,key,pins,item,h}=w,before=gh.writes.length;
  gh.limits.fail={call,status:429,times:1};
  await expect(recover(w)).rejects.toThrow('429');
  expect(gh.refs.get(key)).toBe(pins.head);
  const mark=gh.writes.length,title=item.title;
  item.title='Empty inputs';
  await expect(recover(w)).rejects.toThrow('conventional subject');
  expect(gh.writes.slice(mark)).toEqual([]);
  item.title=title;
  const {sha}=await recover(w);
  expect(gh.refs.get(key)).toBe(sha);
  expect(gh.commits.get(sha)).toMatchObject({parents:[pins.head],tree:pins.tree});
  expect(events(h,'draft.footer')).toMatchObject([{sha}]);
  const create=`POST /repos/${repo}/git/commits`;
  expect(gh.writes.slice(before)).toEqual([create,call===create?create:'POST /graphql','POST /graphql']);
 });
}

run('a 404 on confirmation with the PR still at the parent gives the prepared SHA and pinned retry',async w=>{
 const {gh,key,pins,item}=w;
 const mutation=gh.hold('POST /graphql updateRefs');
 const attempt=recover(w);
 await mutation.reached;
 const call=`GET /repos/${repo}/git/ref/heads/`,confirmation=gh.hold(call);
 mutation.release();
 await confirmation.reached;
 const made=gh.refs.get(key)!,mark=gh.writes.length;
 item.pr.head=pins.head;
 gh.limits.fail={call,status:404,times:1};
 confirmation.release();
 const error=await attempt.catch((e:Error)=>e.message);
 expect(error).toContain(made);
 expect(error).toContain(`draft_footer {repo: "${repo}", number: 6, revision: 2, head: "${pins.head}", tree: "${pins.tree}", scope: "fix", why: ${JSON.stringify(pins.why)}}`);
 gh.limits.fail={call:`GET /repos/${repo}/pulls/${item.number}`,status:404,times:1};
 const retry=await recover(w).catch((e:Error)=>e.message);
 expect(retry).toContain(made);
 expect(retry).toContain('draft_footer {');
 item.pr.head=made;
 expect(await recover(w)).toMatchObject({sha:made,already:true});
 expect(gh.writes.slice(mark)).toEqual([]);
});

run('a refused update does not clear a later uncertain attempt at the same SHA',async w=>{
 const {gh,h}=w,call='POST /graphql updateRefs';
 gh.limits.fail={call,status:429,times:1};
 await expect(recover(w)).rejects.toThrow('429');
 const {sha}=events(h,'draft.footer_prepared').at(-1);
 gh.limits.fail={call,status:503,times:1};
 await expect(recover(w)).rejects.toThrow(sha);
 const mark=gh.writes.length;
 await expect(recover(w)).rejects.toThrow(sha);
 expect(gh.writes.slice(mark)).toEqual([]);
});

test('partial → fix footer: an explicit GraphQL rate limit allows retry of just the conditional update',async()=>{
 const gh=fakeGitHub(),send=gh.fetch;
 let limited=false;
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  if(limited&&new URL(input).pathname==='/graphql'&&String(init.body).includes('updateRefs')){
   limited=false;
   return Response.json({data:null,errors:[{type:'RATE_LIMITED',message:'API rate limit exceeded'}]});
  }
  return send(input,init);
 }) as typeof send;
 const w=await world({gh});
 try{
  limited=true;
  const before=gh.writes.length;
  await expect(recover(w)).rejects.toThrow('draft_footer {');
  expect(gh.refs.get(w.key)).toBe(w.pins.head);
  const {sha}=events(w.h,'draft.footer_prepared').at(-1);
  expect(await recover(w)).toMatchObject({sha});
  expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/git/commits`,'POST /graphql']);
 }finally{await w.h.stop()}
});

for(const fault of ['parent runs unavailable','wrong head','ancestor statuses unavailable','head statuses unavailable']){
 run(`incomplete CI evidence blocks both merge paths: ${fault}`,async w=>{
  const {gh,h,op,item,pins}=w;
  await h.tool(op,'project_set',{repo,automerge:'kinetic'});
  const {sha}=await recover(w);
  await w.scope(sha);
  if(fault==='wrong head')gh.checkRuns.set(sha,[{name:'ci',status:'completed',conclusion:'success',head_sha:pins.head}]);
  else{
   const ancestor=gh.commits.get(pins.head)!.parents[0]!;
   if(fault!=='parent runs unavailable')w.green(sha);
   const endpoint=fault==='parent runs unavailable'?pins.head+'/check-runs':(fault==='head statuses unavailable'?sha:ancestor)+'/status';
   gh.limits.fail={call:`GET /repos/${repo}/commits/${endpoint}`,status:503,times:100};
  }
  const blockers=kinds(await w.blockers());
  await h.hub.pipeline.automerge(repo,item.number);
  const error=await h.tool(op,'item_merge',{repo,number:item.number,sha}).then(()=>'',(e:Error)=>e.message);
  expect(gh.calls.filter(x=>x.startsWith(`PUT /repos/${repo}/pulls/${item.number}/merge`))).toEqual([]);
  expect(blockers).toContain('checks-pending');
  expect(error).toContain('checks pending');
 });
}

run('preview refuses an additional GH closing directive before any write',async w=>{
 const before=w.gh.writes.length;
 w.item.body+='\nFixes GH-7.';
 await expect(recover(w)).rejects.toThrow('unexpected closing directive');
 expect(w.gh.writes.slice(before)).toEqual([]);
});

run('a manual credit only in earlier history survives recovery',async w=>{
 const {gh,pins}=w;
 const tip=gh.commits.get(pins.head)!;
 tip.message=tip.message.replace('\n'+manual,'');
 expect(tip.message).not.toContain(manual);
 expect(gh.commits.get(tip.parents[0]!)!.message).toContain(manual);
 const {sha}=await recover(w);
 expect(rayFooter(gh.commits.get(sha)!.message).credits).toEqual(['Co-authored-by: alice <7+alice@users.noreply.github.com>',manual]);
});

test('partial → fix footer: an unexpected creation SHA cannot advance the branch',async()=>{
 const gh=fakeGitHub(),send=gh.fetch;
 let wrong='';
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  const response=await send(input,init);
  if(wrong&&init.method==='POST'&&new URL(input).pathname===`/repos/${repo}/git/commits`)return Response.json({sha:wrong},{status:201});
  return response;
 }) as typeof send;
 const w=await world({gh});
 try{
  wrong='a'.repeat(40);
  const before=gh.writes.length;
  const error=await recover(w).then(()=>'',(e:Error)=>e.message);
  expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/git/commits`]);
  expect(gh.refs.get(w.key)).toBe(w.pins.head);
  const {sha}=events(w.h,'draft.footer_creating').at(-1);
  expect(error).toContain(sha);
  expect(await recover(w)).toMatchObject({sha});
  expect(gh.writes.slice(before+1)).toEqual(['POST /graphql']);
 }finally{await w.h.stop()}
});

for(const path of ['item_merge','automerge']){
 run(`${path} waits for successful CI even with empty check history`,async w=>{
  const {gh,h,op,item}=w;
  gh.checkRuns.clear();
  if(path==='automerge')await h.tool(op,'project_set',{repo,automerge:'kinetic'});
  const {sha}=await recover(w);
  await w.scope(sha);
  const merge=()=>path==='automerge'?h.hub.pipeline.automerge(repo,item.number):h.tool(op,'item_merge',{repo,number:item.number,sha});
  const merges=()=>gh.calls.filter(x=>x.startsWith(`PUT /repos/${repo}/pulls/${item.number}/merge`));
  for(const conclusion of [undefined,null,'failure','skipped','neutral']){
   gh.checkRuns.set(sha,conclusion===undefined?[]:[{name:'ci',status:conclusion?'completed':'queued',conclusion}]);
   const state=conclusion==='failure'?'failing':'pending';
   const blockers=kinds(await w.blockers());
   const error=await merge().then(()=>'',(e:Error)=>e.message);
   expect(merges()).toEqual([]);
   expect(blockers).toContain('checks-'+state);
   if(path==='item_merge')expect(error).toContain('checks '+state);
  }
  w.green(sha);
  expect(await w.blockers()).toEqual([]);
  await merge();
  expect(merges()).toHaveLength(1);
 });
}

// A creation that never reaches GitHub: the request fails before it is sent, so no object exists at the recorded SHA.
function failBeforeSend(gh:ReturnType<typeof fakeGitHub>,answer?:(body:Record<string,unknown>)=>Response){
 const send=gh.fetch;
 let times=0,mode:'fail'|'answer'|'' ='';
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  if(init.method==='POST'&&new URL(input).pathname===`/repos/${repo}/git/commits`){
   if(mode==='fail'&&times>0){times--;throw Error('connection reset')}
   if(mode==='answer'&&answer)return answer(JSON.parse(String(init.body)));
  }
  return send(input,init);
 }) as typeof send;
 return {fail(n=1){mode='fail';times=n},answer(){mode='answer'}};
}
const hubOptions=(gh:ReturnType<typeof fakeGitHub>)=>({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,reviewDelivery:true,prStatus:{delayMs:0}});

test('partial → fix footer: a creation that never reached GitHub is replayed identically on an explicit retry after a restart',async()=>{
 const gh=fakeGitHub(),net=failBeforeSend(gh);
 const w=await world({gh});
 try{
  const old=new Set(gh.commits.keys()),before=gh.writes.length;
  net.fail();
  const error=await recover(w).then(()=>'',(e:Error)=>e.message);
  const creating=events(w.h,'draft.footer_creating');
  expect(creating).toHaveLength(1);
  const {sha,date}=creating[0];
  expect(Number.isSafeInteger(date)).toBe(true);
  expect(error).toContain(`Creation of commit ${sha} could not be confirmed`);
  expect(error).toContain('draft_footer {');
  expect(gh.writes.slice(before)).toEqual([]);
  expect(gh.commits.has(sha)).toBe(false);
  // A later second would give another SHA, were the date not recorded. The hub restarts in between.
  await Bun.sleep(1100);
  await w.h.stop();
  w.h=await startHub({...hubOptions(gh),db:w.h.db});
  await w.h.hub.start();
  const r=await recover(w);
  expect(r).toMatchObject({sha,parent:w.pins.head});
  expect([...gh.commits.keys()].filter(s=>!old.has(s))).toEqual([sha]);
  expect(gh.commits.get(sha)).toMatchObject({parents:[w.pins.head],tree:w.pins.tree});
  expect(gh.refs.get(w.key)).toBe(sha);
  expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/git/commits`,'POST /graphql']);
  expect(events(w.h,'draft.footer_creating').map(e=>[e.sha,e.date])).toEqual([[sha,date],[sha,date]]);
  expect(events(w.h,'draft.footer')).toMatchObject([{sha}]);
  // The same pins once more: confirmed, nothing written.
  const mark=gh.writes.length;
  expect(await recover(w)).toMatchObject({sha,already:true});
  expect(gh.writes.slice(mark)).toEqual([]);
 }finally{await w.h.stop()}
});

test('partial → fix footer: after a creation never reached GitHub, changed pins, a changed preview, a partial decision or an unreadable object send nothing',async()=>{
 const gh=fakeGitHub(),net=failBeforeSend(gh);
 const w=await world({gh});
 try{
  const {h,lead,item,pins}=w,before=gh.writes.length;
  net.fail();
  await expect(recover(w)).rejects.toThrow('could not be confirmed');
  const {sha}=events(h,'draft.footer_creating').at(-1);
  // An ambiguous read of the object is no proof of absence.
  for(const status of [500,503]){
   gh.limits.fail={call:`GET /repos/${repo}/git/commits/${sha}`,status,times:1};
   await expect(recover(w)).rejects.toThrow(`Creation of commit ${sha} could not be confirmed`);
  }
  // Other pins never replay it.
  for(const [delta,said] of [[{tree:'b'.repeat(40)},'tree'],[{head:'c'.repeat(40)},'last wrote'],[{revision:1},'latest revision']] as [Record<string,unknown>,string][])
   await expect(recover(w,delta)).rejects.toThrow(said);
  // A preview that changed since gives another object: not created.
  const tip=gh.commits.get(pins.head)!,message=tip.message;
  tip.message+='\nCo-authored-by: carol <9+carol@users.noreply.github.com>';
  await expect(recover(w)).rejects.toThrow('never created');
  tip.message=message;
  expect(gh.writes.slice(before)).toEqual([]);
  // A partial decision holds now: no replay either.
  const body=item.body;
  item.body=body.replace('Fixes #6.','Part of #6.');
  await h.tool(lead,'draft_scope',{repo,number:6,scope:'partial',why:'Changed my mind.',head:pins.head});
  await expect(recover(w)).rejects.toThrow('does not hold');
  item.body=body;
  expect(gh.writes.slice(before)).toEqual([]);
  expect(gh.commits.has(sha)).toBe(false);
  expect(events(h,'draft.footer_creating')).toHaveLength(1);
  // Settled as a fix again: the identical replay goes through.
  expect(await w.scope(pins.head)).toMatchObject({scope:'fix'});
  expect(await recover(w)).toMatchObject({sha});
  expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/git/commits`,'POST /graphql']);
 }finally{await w.h.stop()}
});

run('a decision that holds for partial refuses a fix recovery with nothing written',async w=>{
 const {gh,h,lead,pins,item}=w,before=gh.writes.length;
 item.body=item.body.replace('Fixes #6.','Part of #6.');
 await h.tool(lead,'draft_scope',{repo,number:6,scope:'partial',why:'Changed my mind.',head:pins.head});
 await expect(recover(w)).rejects.toThrow('does not hold');
 await expect(recover(w,{scope:'partial'})).rejects.toThrow('scope');
 expect(gh.writes.slice(before)).toEqual([]);
 expect(events(h,'draft.footer_creating')).toEqual([]);
});

test('partial → fix footer: GitHub answering another SHA for an object it never stored never moves the branch',async()=>{
 const gh=fakeGitHub(),net=failBeforeSend(gh,()=>Response.json({sha:'d'.repeat(40)},{status:201}));
 const w=await world({gh});
 try{
  const before=gh.writes.length;
  net.answer();
  for(let i=0;i<3;i++){
   const error=await recover(w).then(()=>'',(e:Error)=>e.message);
   const {sha}=events(w.h,'draft.footer_creating').at(-1);
   expect(error).toContain(`GitHub answered commit ${'d'.repeat(40)} for the creation of ${sha}`);
   expect(error).toContain('draft_footer {');
  }
  expect(new Set(events(w.h,'draft.footer_creating').map(e=>e.sha)).size).toBe(1);
  expect(gh.refs.get(w.key)).toBe(w.pins.head);
  expect(gh.calls.filter(c=>c.startsWith('POST /graphql')&&c.includes('updateRefs'))).toEqual([]);
  expect(events(w.h,'draft.footer_prepared')).toEqual([]);
  expect(events(w.h,'draft.footer')).toEqual([]);
  expect(gh.writes.slice(before).every(x=>x===`POST /repos/${repo}/git/commits`)).toBe(true);
 }finally{await w.h.stop()}
});
