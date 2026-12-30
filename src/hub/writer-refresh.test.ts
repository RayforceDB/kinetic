import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Rdb} from './rdb';
import {codes,limits} from '../shared/bus';
import {revisionAt} from './drafts';
import {applyPatch} from './patch';
import {filePatch} from './merge3';
import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub} from './testing';

const repo='octo/project',item={repo,number:6},request={...item,role:'fix',refresh_revision:1,why:'Work on the release.'};
const path='CHANGELOG.md',old='# Log\n## Old\n',release='# Log\n## Release\n- upstream\n## Old\n';
const first='diff --git a/CHANGELOG.md b/CHANGELOG.md\n--- a/CHANGELOG.md\n+++ b/CHANGELOG.md\n@@ -1,2 +1,3 @@\n # Log\n ## Old\n+- note\n';
const approval='Looks good.\nRAN: bun test\nVERDICT: approve';
async function world(dir?:string,deletions:string[]=[]){
 const gh=fakeGitHub();
 const files=(content:string)=>Object.fromEntries(deletions.map(name=>[name,content]));
 gh.addRepo(9,{id:100,full_name:repo,files:{[path]:old,...files('old\n')}});
 gh.items.get(repo)!.push({number:6,title:'Add note',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({...dir?{db:new Rdb({dir}),drafts:{rounds:0}}:{},fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false});
 await h.hub.start();
 const lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
 const connect=async(login:string,id:number)=>{
  const c=await h.connect(h.pairNode({login,id}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  return c;
 };
 const alice=h.pairNode({login:'alice',id:7}),c=await h.connect(alice);
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 const finish=async(output:string,patch='')=>{
  const {task,attempt}=await c.next('task.assign');
  await c.request('task.done',{task,attempt,output,patch});
  await h.hub.pipeline.idle();
 };
 await finish('Added note.',first+deletions.map(name=>filePatch(name,blob('old\n'),null)).join(''));
 await finish(approval);
 const a=gh.refs.get(repo+' main')!,b=gh.push(repo,'main',{[path]:release,extra:'upstream\n',...files('changed\n')});
 const refresh=(extra={})=>h.tool(lead,'item_give',{...request,...extra});
 return {gh,h,c,lead,a,b,refresh,connect,alice};
}

const blob=(content:string)=>({content,mode:'100644'});
const result=release.replace('- upstream','- upstream\n- note');
const delta=filePatch(path,blob(release),blob(result));
const publish={...item,why:'Reviewed.'};

for(const remove of [false,true])test(`clean refresh, loss on the new pin, fresh review and publication (delete extra: ${remove})`,async()=>{
 const {gh,h,c,lead,a,b,refresh,connect,alice}=await world();
 try{
  const draft=h.hub.drafts.live(repo,6)!;
  await refresh();
  const writer=await c.next('task.assign');
  expect(writer.ref).toBe(b);
  expect(writer.instructions).toContain('merged cleanly');
  expect(writer.patch).toBe(filePatch(path,blob(release),blob(release+'- note\n')));
  expect(h.hub.drafts.live(repo,6)!.base_ref).toBe(a);
  await expect(h.tool(lead,'draft_publish',publish)).rejects.toThrow();
  const {task,attempt}=writer,patch=delta+(remove?filePatch('extra',blob('upstream\n'),null):'');
  await c.request('task.checkpoint',{task,attempt,n:0,patch});
  await c.close();
  const bob=await connect('bob',8);
  expect(await bob.next('task.assign')).toMatchObject({task,attempt:2,ref:b,patch});
  await expect((await h.connect(alice)).request('task.done',{task,attempt,output:'late',patch:first})).rejects.toMatchObject({code:codes.stale});
  await bob.request('task.done',{task,attempt:2,output:'Moved note.',patch});
  const review=await bob.next('task.assign');
  expect(review).toMatchObject({ref:b,draft:{revision:2,patch}});
  expect(revisionAt(h.db,draft.id,1)).toMatchObject({base_ref:a,patch:first});
  expect(revisionAt(h.db,draft.id,2)).toMatchObject({base_ref:b,patch,refresh:0});
  expect(await h.tool(lead,'draft_status',item)).toMatchObject({rounds:{used:1}});
  await expect(h.tool(lead,'draft_publish',publish)).rejects.toThrow();
  expect(gh.pulls).toHaveLength(0);
  await bob.request('task.done',{task:review.task,attempt:review.attempt,output:approval,patch:''});
  await h.tool(lead,'draft_publish',publish);
  const commit=gh.commits.get(gh.refs.get(repo+' '+gh.pulls[0]!.head)!)!;
  expect(commit.parents).toEqual([b]);
  expect(Object.fromEntries(gh.trees.get(commit.tree)!.map(e=>[e.path,gh.blobs.get(e.sha)]))).toEqual({[path]:result,...remove?{}:{extra:'upstream\n'}});
  expect(commit.message.split('\n').filter(l=>l.startsWith('Co-authored-by:'))).toEqual(['Co-authored-by: alice <7+alice@users.noreply.github.com>','Co-authored-by: bob <8+bob@users.noreply.github.com>']);
 }finally{await h.stop()}
});

test('a live writer stays on its original pin across loss and refused refreshes',async()=>{
 const {h,c,lead,a,refresh,connect,alice}=await world();
 try{
  await h.tool(lead,'item_give',{...item,role:'fix',why:'Continue here.'});
  const {task,attempt,ref,mcp}=await c.next('task.assign');
  expect(ref).toBe(a);
  const patch=first.replace('note','checkpoint');
  await c.request('task.checkpoint',{task,attempt,n:0,patch});
  await expect(h.tool(mcp.token,'item_give',request)).rejects.toThrow();
  const before=h.hub.coord.task(Number(task));
  for(const role of ['fix','docs'])await expect(refresh({role,instructions:'Replace.',priority:42,scope:'partial'})).rejects.toThrow('live writer');
  expect(h.hub.coord.task(Number(task))).toEqual(before);
  await c.close();
  const next=await connect('bob',8);
  expect(await next.next('task.assign')).toMatchObject({task,attempt:2,ref:a,patch});
  expect(await (await h.connect(alice)).request('task.checkpoint',{task,attempt,n:1,patch:first})).toMatchObject({applied:false});
  expect(h.hub.coord.task(Number(task))!.patch).toBe(patch);
 }finally{await h.stop()}
});

test('invalid, unavailable and moving targets fail closed, concurrent refreshes open once',async()=>{
 const {gh,h,a,b,refresh}=await world();
 try{
  for(const extra of [{role:'review'},{refresh_revision:2},{refresh_revision:true},{number:7},{ref:b},{parent:b}])
   await expect(refresh(extra)).rejects.toThrow();
  gh.refs.set(repo+' main',a);
  await expect(refresh()).rejects.toThrow('No newer');
  gh.refs.set(repo+' main',b);
  gh.limits.fail={call:'GET /repos/'+repo+'/commits/main',status:404,times:1};
  await expect(refresh()).rejects.toThrow('No newer');
  await expect(refresh({instructions:'x'.repeat(limits.instructions)})).rejects.toThrow('Instructions are at most');
  const hold=gh.hold('GET /repos/'+repo+'/issues/6'),moving=refresh();
  await hold.reached;
  gh.push(repo,'main',{other:'new'});
  hold.release();
  await expect(moving).rejects.toThrow('target moved');
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  const last=gh.hold('GET /repos/'+repo+'/git/ref/heads/main'),slow=refresh({instructions:'Late.'});
  await last.reached;
  const winner=await refresh({instructions:'Winner.'});
  last.release();
  await expect(slow).rejects.toThrow('live writer');
  await expect(refresh()).rejects.toThrow('live writer');
  const tasks=h.hub.coord.liveTasks(repo,6);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]!.id).toBe(Number(winner.task));
  expect(tasks[0]!.instructions).toStartWith('Winner.');
 }finally{await h.stop()}
});

test('a revision completed during the target read invalidates the opening',async()=>{
 const {gh,h,c,lead,refresh}=await world();
 try{
  const last=gh.hold('GET /repos/'+repo+'/git/ref/heads/main'),slow=refresh();
  await last.reached;
  await h.tool(lead,'item_give',{...item,role:'fix',why:'Another change.'});
  const {task,attempt}=await c.next('task.assign');
  await c.request('task.done',{task,attempt,patch:first.replace('note','other'),output:'Changed.'});
  last.release();
  await expect(slow).rejects.toThrow('current draft revision');
  expect(h.hub.coord.liveTasks(repo,6).some(t=>t.role==='fix')).toBe(false);
 }finally{await h.stop()}
});

for(const indent of ['', '  '])for(const crlf of [false,true])test(`unresolved markers make no revision, CRLF ${crlf}, indent ${indent.length}`,async()=>{
 const {gh,h,c,refresh}=await world();
 try{
  const base=blob(release+'- another note\n');
  gh.push(repo,'main',{[path]:base.content});
  await refresh();
  const {task,attempt,patch}=await c.next('task.assign');
  expect(patch).toContain('<<<<<<<');
  const merged=(await applyPatch(patch,async()=>base))[0]!.content!;
  const edited=merged.replace(/^(<<<<<<<|=======|>>>>>>>)/gm,indent+'$1');
  const returned=filePatch(path,base,blob(crlf?edited.replaceAll('\n','\r\n'):edited));
  await c.request('task.done',{task,attempt,patch:returned,output:'Unresolved.'});
  expect(h.hub.coord.task(Number(task))!.patch).toBe(returned);
  expect(h.db.count('draft_revision',{})).toBe(1);
  expect(gh.pulls).toHaveLength(0);
 }finally{await h.stop()}
});

test('an operator refresh follows the draft target even after the repository default changes',async()=>{
 const {gh,h,c,a,b}=await world();
 try{
  gh.installations.get(9)![0]!.default_branch='next';
  gh.refs.set(repo+' next',a);
  const op=createToken(h.db,'ops',Date.now(),'operator');
  await h.tool(op,'item_give',request);
  expect(await c.next('task.assign')).toMatchObject({base:'main',ref:b,draft:{revision:1}});
 }finally{await h.stop()}
});

test('reopening a cancelled writer cannot preempt a different role on the refreshed pin',async()=>{
 const {h,c,lead,b,refresh}=await world();
 try{
  const op=h.token();
  h.hub.coord.defineRole('docs','Write docs.');
  await h.tool(lead,'item_give',{...item,role:'docs',why:'Document.'});
  const old=await c.next('task.assign');
  await c.request('task.checkpoint',{task:old.task,attempt:old.attempt,n:0,patch:first});
  await h.tool(op,'task_cancel',{id:old.task});
  await refresh();
  const {task,attempt}=await c.next('task.assign');
  await c.request('task.checkpoint',{task,attempt,n:0,patch:delta});
  await expect(h.tool(op,'task_reopen',{id:old.task})).rejects.toThrow('live writer');
  await expect(c.request('task.done',{task:old.task,attempt:old.attempt,patch:first.replace('note','docs'),output:'Late.'})).rejects.toMatchObject({code:codes.stale});
  expect(h.hub.coord.liveTasks(repo,6)).toMatchObject([{id:Number(task),ref:b,patch:delta}]);
  await c.request('task.done',{task,attempt,patch:delta,output:'Done.'});
  expect(revisionAt(h.db,h.hub.drafts.live(repo,6)!.id,2)).toMatchObject({base_ref:b,patch:delta});
 }finally{await h.stop()}
});

test('refused refresh leaves no round grant even after restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'writer-grant-'));
 const {h,gh}=await world(dir);
 let hub=h;
 try{
  const op=h.token();
  const state=async()=>({rounds:(await hub.tool(op,'draft_status',item)).rounds,events:hub.db.count('event',{type:'draft.granted'}),live:hub.hub.coord.liveTasks(repo,6).length});
  const before=await state();
  expect(before).toMatchObject({rounds:{granted:0,used:0,left:0},events:0,live:0});
  await expect(h.tool(op,'item_give',{...request,instructions:'x'.repeat(limits.instructions)})).rejects.toThrow('Instructions are at most');
  const after=await state();
  await h.stop();h.db.close();
  hub=await startHub({fake:gh,db:new Rdb({dir}),catalog:true,rules:true,drafts:{rounds:0}});
  await hub.hub.start();
  expect([after,await state()]).toEqual([before,before]);
  await hub.tool(op,'item_give',request);
  expect(await state()).toMatchObject({rounds:{granted:1,used:0,left:1},events:1,live:1});
 }finally{await hub.stop();hub.db.close();rmSync(dir,{recursive:true,force:true})}
});

test('manual publication requires fresh approval even with draft-review disabled',async()=>{
 const {h,c,gh,lead,refresh}=await world();
 try{
  await h.tool(h.token(),'rule_switch',{name:'draft-review',on:false});
  await refresh();
  const {task,attempt,patch}=await c.next('task.assign');
  await c.request('task.done',{task,attempt,patch,output:'Checked.'});
  await h.hub.pipeline.idle();
  await expect(h.tool(lead,'draft_publish',publish)).rejects.toThrow('approval');
  expect(gh.pulls).toHaveLength(0);
  await h.tool(lead,'item_give',{...item,role:'review',why:'Check refresh.'});
  const review=await c.next('task.assign');
  expect(review.draft.revision).toBe(2);
  await c.request('task.done',{task:review.task,attempt:review.attempt,patch:'',output:approval});
  await h.tool(lead,'draft_publish',publish);
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

test('an ordinary round after an unreviewed refresh still needs fresh approval, also after restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'writer-descendant-'));
 const {h,c,gh,lead,b}=await world(dir);
 let hub=h;
 try{
  const op=h.token();
  await h.tool(op,'rule_switch',{name:'draft-review',on:false});
  await h.tool(op,'item_give',request);
  const r2=await c.next('task.assign');
  await c.request('task.done',{task:r2.task,attempt:r2.attempt,patch:r2.patch,output:'Checked.'});
  await h.hub.pipeline.idle();
  // An ordinary fix on top of the unreviewed refresh: revision 3 carries revision 2's merge.
  await h.tool(op,'item_give',{...item,role:'fix',why:'Tweak the note.'});
  const r3=await c.next('task.assign');
  expect(r3.ref).toBe(b);
  await c.request('task.done',{task:r3.task,attempt:r3.attempt,patch:filePatch(path,blob(release),blob(result.replace('- note','- tweaked note'))),output:'Tweaked.'});
  await h.hub.pipeline.idle();
  const status=await h.tool(lead,'draft_status',item);
  expect(status.revisions.map((r:{n:number})=>r.n)).toEqual([1,2,3]);
  // The approval of revision 1 is stale: it counts for nothing now.
  expect(status.verdicts).toEqual([expect.objectContaining({verdict:'approve',current:false})]);
  expect(status.blockers).toContainEqual(expect.objectContaining({kind:'refresh-unreviewed'}));
  await expect(h.tool(lead,'draft_publish',publish)).rejects.toThrow('approval');
  await h.stop();h.db.close();
  hub=await startHub({fake:gh,db:new Rdb({dir}),catalog:true,rules:true,drafts:{rounds:0},autopublish:false});
  await hub.hub.start();
  await expect(hub.tool(lead,'draft_publish',publish)).rejects.toThrow('approval');
  expect(gh.pulls).toHaveLength(0);
  const c2=await hub.connect(hub.pairNode({login:'alice',id:7}));
  await c2.request('ready',{agents:1,projects:'all',drafts:true});
  await hub.tool(lead,'item_give',{...item,role:'review',why:'Check the refresh and the tweak.'});
  const review=await c2.next('task.assign');
  expect(review.draft.revision).toBe(3);
  await c2.request('task.done',{task:review.task,attempt:review.attempt,patch:'',output:approval});
  expect(await hub.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:3});
  expect(gh.pulls).toHaveLength(1);
 }finally{await hub.stop();hub.db.close();rmSync(dir,{recursive:true,force:true})}
});

test('unrelated CRLF marker examples are preserved byte for byte',async()=>{
 const {h,c,refresh}=await world();
 try{
  await refresh();
  const {task,attempt}=await c.next('task.assign');
  const patch=filePatch(path,blob(release),blob(result+'```text\r\n<<<<<<< feature\r\n=======\r\n>>>>>>> main\r\n```\r\n'));
  await c.request('task.done',{task,attempt,patch,output:'Include example.'});
  expect(revisionAt(h.db,h.hub.drafts.live(repo,6)!.id,2)!.patch).toBe(patch);
 }finally{await h.stop()}
});

test('ordinary manual revisions still follow the configured review policy',async()=>{
 const {h,c,gh,lead,a}=await world();
 try{
  await h.tool(h.token(),'rule_switch',{name:'draft-review',on:false});
  await h.tool(lead,'item_give',{...item,role:'fix',why:'Edit on the original pin.'});
  const {task,attempt,ref}=await c.next('task.assign');
  expect(ref).toBe(a);
  await c.request('task.done',{task,attempt,patch:first.replace('note','edited'),output:'Edited.'});
  await h.hub.pipeline.idle();
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:2});
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

test('a delayed board give and a direct opening cannot add another issue writer after refresh',async()=>{
 const {h,c,gh,b,refresh}=await world();
 try{
  const board=await h.board(h.signIn('boss',602));
  h.hub.coord.defineRole('docs','Write docs.');
  const hold=gh.hold('GET /repos/'+repo+'/issues/6');
  const pending=board.request('project.give',{...item,role:'docs'});
  await hold.reached;
  await refresh();
  const writer=await c.next('task.assign');
  expect(writer.ref).toBe(b);
  hold.release();
  await expect(pending).rejects.toThrow('live writer');
  expect(()=>h.hub.coord.open({...item,kind:'issue',role:'docs',title:'Docs',ref:b})).toThrow('live writer');
  expect(h.hub.coord.liveTasks(repo,6)).toMatchObject([{id:Number(writer.task),ref:b,patch:writer.patch}]);
 }finally{await h.stop()}
});

const paths=(n:number)=>Array.from({length:n},(_,i)=>'obsolete-'+i+'.txt');
test('all 51 markerless deletion conflicts reach the initial and resumed writer',async()=>{
 const names=paths(51);
 const {h,c,lead,refresh,connect,b}=await world(undefined,names);
 try{
  const instructions='Consider each deletion.';
  await refresh({instructions});
  const writer=await c.next('task.assign');
  expect(writer.patch).not.toContain('obsolete-');
  for(const name of names)expect(writer.instructions).toContain(name+': the draft deletes it');
  await h.tool(lead,'item_give',{...item,role:'fix',why:request.why,instructions});
  await c.close();
  const next=await (await connect('bob',8)).next('task.assign');
  expect(next).toMatchObject({task:writer.task,attempt:2,ref:b,instructions:writer.instructions});
 }finally{await h.stop()}
});

test('overflow from deletion conflicts alone leaves no writer or grant after restart',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'writer-overflow-'));
 const {h,gh}=await world(dir,paths(160));
 let hub=h;
 try{
  const check=()=>{
   expect(hub.hub.coord.liveTasks(repo,6)).toEqual([]);
   expect(hub.hub.drafts.live(repo,6)!.granted).toBe(0);
   expect(hub.db.count('event',{type:'draft.granted'})).toBe(0);
   expect(hub.db.count('event',{type:'draft.refresh_requested'})).toBe(0);
  };
  await expect(h.tool(h.token(),'item_give',request)).rejects.toThrow('Instructions are at most');
  check();
  await h.stop();h.db.close();
  hub=await startHub({fake:gh,db:new Rdb({dir}),catalog:true,rules:true,drafts:{rounds:0}});
  await hub.hub.start();
  check();
 }finally{await hub.stop();hub.db.close();rmSync(dir,{recursive:true,force:true})}
});

test('resolving a marked file leaves fenced examples in another file alone',async()=>{
 const {h,c,gh,refresh}=await world();
 try{
  const base=blob(release+'- another note\n');
  gh.push(repo,'main',{[path]:base.content});
  await refresh();
  const writer=await c.next('task.assign');
  expect(writer.patch).toContain('<<<<<<<');
  const example='\x60\x60\x60text\n<<<<<<< feature\n=======\n>>>>>>> main\n\x60\x60\x60\n';
  const patch=filePatch(path,base,blob(base.content+'- note\n'))+filePatch('example.md',null,blob(example));
  await c.request('task.done',{task:writer.task,attempt:writer.attempt,patch,output:'Resolved.'});
  expect(revisionAt(h.db,h.hub.drafts.live(repo,6)!.id,2)?.patch).toBe(patch);
 }finally{await h.stop()}
});
