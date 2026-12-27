import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// A review only the pull request author's nodes would take (#411): lead_actions says so (author-excluded), and the lead
// claims it (review_claim) and completes the same task with an independent GitHub review at the live head (review_complete).

const repo='octo/project',number=27;
const erin={id:5,login:'erin'};
const A='a'.repeat(40),B='b'.repeat(40),OLD='c'.repeat(40);
const kinds=(s:any)=>s.blockers.map((b:any)=>b.kind).sort();
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c));
const ready=(c:BusClient,o:{agents?:number,tools?:Record<string,string>,update?:'draining'}={})=>
 c.request('ready',{agents:o.agents??1,projects:'all',name:'atlas',version:'1.0.0',agents_detail:[{name:'claude',state:'ready',running:0}],
  ...o.tools?{tools:o.tools}:{},...o.update?{update:{mode:'auto',updater:true,state:o.update,to:'9.9.9'}}:{}});
const state=(h:StartedHub,id:number|string)=>h.db.get<{state:string,verdict:string|null}>('task',{id:Number(id)})!;
const reviewTasks=(h:StartedHub)=>h.db.find<{id:number}>('task',{repo,number,role:'review'},{cols:['id']}).map(t=>t.id);

async function world(o:{head?:string,db?:StartedHub['db'],gh?:ReturnType<typeof fakeGitHub>,reviewDelivery?:boolean}={}){
 const gh=o.gh??fakeGitHub();
 if(!o.gh){
  gh.addRepo(9,{id:100,full_name:repo});
  gh.items.get(repo)!.push({number,title:'Parallel joins',labels:[],user:erin,pr:{head:o.head??A,headRef:'joins',mergeableState:'clean'}});
  gh.checkRuns.set(o.head??A,[{name:'ci',status:'completed',conclusion:'failure'}]);
  gh.permissions.set(`${repo} maint`,'maintain');
  gh.permissions.set(`${repo} writer`,'write');
 }
 const h=await startHub({fake:gh,prStatus:{delayMs:0},backlog:{refreshMs:0,minMs:0},autofill:false,...o.db?{db:o.db}:{},...o.reviewDelivery?{reviewDelivery:true}:{}});
 if(!o.db){
  h.hub.coord.defineRole('review','Read it.');
  h.hub.coord.defineRole('verify','Check one claim.');
 }
 await h.hub.start();
 // The project's rules want verify too: that missing role must stand after a review completes. Defined after the start,
 // so that nothing opens their tasks by itself.
 if(!o.db)h.hub.rules.define('gate',{on:['pull_request.opened'],roles:[{role:'review'},{role:'verify'}]});
 const lead=o.db?'':createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 return {gh,h,lead};
}
// An earlier review of the role that asked for changes, at an older head.
const finding=(h:StartedHub,id?:number)=>h.db.insert('task',{...id?{id}:{},repo,kind:'pr',number,ref:OLD,role:'review',title:'review',state:'done',verdict:'changes',
 output:'Deadlock in the join.\nVERDICT: changes',created_at:Date.now()-10_000,ended_at:Date.now()-9_000,author_id:erin.id}).id;
const openReview=(h:StartedHub,ref=A)=>h.hub.coord.open({repo,kind:'pr',number,ref,role:'review',title:'Parallel joins',authorId:erin.id}).id;
// An open read of another role on the item (one live task per item and role), with what it requires.
const extraReview=(h:StartedHub,role:string,requires:string[])=>{
 if(!h.hub.coord.role(role,repo))h.hub.coord.defineRole(role,'Read it.');
 return h.db.insert('task',{repo,kind:'pr',number,ref:A,role,title:role,state:'open',requires:JSON.stringify(requires),created_at:Date.now(),author_id:erin.id}).id;
};
const review=(gh:ReturnType<typeof fakeGitHub>,r:{id:number,login:string,state:string,commit_id?:string,body?:string,submitted?:boolean})=>{
 const k=`${repo}#${number}`;
 gh.reviews.set(k,[...gh.reviews.get(k)??[],{id:r.id,user:{login:r.login},state:r.state,body:r.body??'',commit_id:r.commit_id??A,
  submitted_at:r.submitted===false?'':new Date().toISOString(),html_url:`https://github.com/${repo}/pull/${number}#pullrequestreview-${r.id}`}]);
 return r.id;
};

test('author-excluded: only the author\'s free node gives author-excluded with its evidence; a tool shortage stays no-eligible-node; a busy or draining node of another account is no author-excluded',async()=>{
 const {h}=await world();
 try{
  const F=finding(h);
  const mine=await h.connect(h.pairNode({login:'erin',id:erin.id}));
  await ready(mine,{agents:2,tools:{zig:'0.17'}});
  const id=openReview(h);
  await Bun.sleep(30);
  expect(state(h,id).state).toBe('open');
  const [a,...more]=await h.hub.actions.list();
  expect(more).toEqual([]);
  expect(a).toMatchObject({reason:'author-excluded',task:id,head:A});
  expect(a.evidence).toMatchObject({task:String(id),role:'review',head:A,author:{account:erin.id},
   excluded_nodes:[{name:'atlas'}],prior_findings:[{task:String(F),role:'review'}]});
  expect('required_roles' in (a.evidence??{})).toBe(true);
  expect(a.next).toContain('review_claim');
  // A tool neither node has: a toolchain shortage, also beside a node of another account without it.
  const other=await h.connect(h.pairNode({login:'bob',id:8}));
  await ready(other,{agents:1});
  const needsRust=extraReview(h,'audit',['rust']);
  // A tool only the author's node has, which the other account's node lacks: author-excluded.
  const needsZig=extraReview(h,'audit-zig',['zig']);
  const rows=(await h.hub.actions.list()).filter(r=>r.task!==id);
  expect(rows.map(r=>`${r.task} ${r.reason}`).sort()).toEqual([`${needsRust} no-eligible-node`,`${needsZig} author-excluded`].sort());
 }finally{await h.stop()}
});

test('author-excluded: a busy node of another account that would take it raises no action, a draining one only node-updating',async()=>{
 const {h}=await world();
 try{
  const busy=await h.connect(h.pairNode({login:'bob',id:8}));
  await ready(busy,{agents:1});
  // bob's node takes other work first.
  const other=h.hub.coord.open({repo,kind:'pr',number,ref:A,role:'verify',title:'Other',authorId:77}).id;
  expect(Number((await busy.next('task.assign')).task)).toBe(other);
  const mine=await h.connect(h.pairNode({login:'erin',id:erin.id}));
  await ready(mine,{agents:1});
  const id=openReview(h);
  await Bun.sleep(30);
  expect(state(h,id).state).toBe('open');
  expect((await h.hub.actions.list()).filter(r=>r.task===id)).toEqual([]);
  busy.ws.close();await Bun.sleep(30);
  const draining=await h.connect(h.pairNode({login:'carol',id:9}));
  await ready(draining,{agents:0,update:'draining'});
  expect((await h.hub.actions.list()).filter(r=>r.task===id).map(r=>r.reason)).toEqual(['node-updating']);
 }finally{await h.stop()}
});

test('review_claim: refused without an independent linked login, off the head, or once a node took it; a claimed task is never given, across a restart',async()=>{
 const {gh,h,lead}=await world();
 let h2:StartedHub|undefined;
 try{
  const mine=await h.connect(h.pairNode({login:'erin',id:erin.id}));
  await ready(mine,{agents:1});
  const id=openReview(h);
  const op=createToken(h.db,'ops',Date.now(),'operator');
  const unlinked=createToken(h.db,'plain',Date.now(),'lead');
  const author=createToken(h.db,'self',Date.now(),'lead','erin');
  await expect(h.tool(op,'review_claim',{task:String(id),head:A})).rejects.toThrow(/Only the lead/);
  await expect(h.tool(unlinked,'review_claim',{task:String(id),head:A})).rejects.toThrow(/linked GitHub login/);
  await expect(h.tool(author,'review_claim',{task:String(id),head:A})).rejects.toThrow(/opened by erin/);
  await expect(h.tool(lead,'review_claim',{task:String(id),head:B})).rejects.toThrow(/not bbbbbbbb/);
  // GitHub's head moved on while the task is still at A.
  const pr=gh.items.get(repo)!.find(i=>i.number===number)!.pr!;
  pr.head=B;
  await expect(h.tool(lead,'review_claim',{task:String(id),head:A})).rejects.toThrow(/is at bbbbbbbb/);
  pr.head=A;
  // A tool shortage is not a takeover.
  const rust=extraReview(h,'audit',['rust']);
  await expect(h.tool(lead,'review_claim',{task:String(rust),head:A})).rejects.toThrow(/no-eligible-node/);
  h.hub.coord.cancel(rust,'test');
  const claimed=await h.tool(lead,'review_claim',{task:String(id),head:A});
  expect(claimed).toMatchObject({task:String(id),head:A,login:'morsel-ray'});
  expect(await h.tool(lead,'review_claim',{task:String(id),head:A})).toMatchObject({already:true});
  expect((await h.hub.actions.list()).filter(r=>r.task===id)).toEqual([]);
  // A node of another account comes back with a free slot: the claimed task is not given to it.
  const bob=await h.connect(h.pairNode({login:'bob',id:8}));
  await ready(bob,{agents:1});
  await Bun.sleep(50);
  expect(state(h,id).state).toBe('open');
  expect(h.hub.coord.pump()).toEqual([]);
  await h.stop();
  h2=(await world({db:h.db,gh})).h;
  const bob2=await h2.connect(h2.pairNode({login:'bob2',id:10}));
  await ready(bob2,{agents:1});
  await Bun.sleep(50);
  expect(state(h2,id).state).toBe('open');
  expect(h2.db.get('review_claim',{task:id})).toMatchObject({head:A,login:'morsel-ray',token:'morsel'});
  // A node that took a task first wins the race: the claim is refused.
  h2.hub.coord.defineRole('audit','Read it.');
  const taken=h2.hub.coord.open({repo,kind:'pr',number,ref:A,role:'audit',title:'audit',authorId:erin.id}).id;
  expect(Number((await bob2.next('task.assign')).task)).toBe(taken);
  await expect(h2.tool(lead,'review_claim',{task:String(taken),head:A})).rejects.toThrow(/assigned/);
 }finally{await h2?.stop();await h.stop()}
});

test('review_complete: refusals leave the task and blockers as they were; an independent approval at the head completes the same task, once; holds, required roles and CI stand',async()=>{
 const {gh,h,lead}=await world();
 try{
  const F=finding(h);
  const mine=await h.connect(h.pairNode({login:'erin',id:erin.id}));
  await ready(mine,{agents:1});
  const id=openReview(h);
  await h.tool(lead,'pr_hold',{repo,number,why:'Wait for the benchmark'});
  const before=await h.hub.prs.get(repo,number,true);
  // The queued review counts as running until it is done.
  expect(kinds(before)).toEqual(['checks-failing','findings-unresolved','held','missing-role','running']);
  await expect(h.tool(lead,'review_complete',{task:String(id),review_id:1})).rejects.toThrow(/not claimed/);
  await h.tool(lead,'review_claim',{task:String(id),head:A});
  const refuse=async(review_id:number,pattern:RegExp,dispositions?:unknown[])=>{
   await expect(h.tool(lead,'review_complete',{task:String(id),review_id,...dispositions?{dispositions}:{}})).rejects.toThrow(pattern);
   expect(state(h,id)).toMatchObject({state:'open',verdict:null});
   expect(kinds(await h.hub.prs.get(repo,number,true))).toEqual(kinds(before));
  };
  await refuse(review(gh,{id:11,login:'erin',state:'APPROVED',body:`DISPOSITION: ${F} addressed — fixed`}),/self-review/);
  await refuse(review(gh,{id:12,login:'maint',state:'COMMENTED',body:`DISPOSITION: ${F} addressed — fixed`}),/COMMENTED/);
  await refuse(review(gh,{id:13,login:'maint',state:'PENDING',body:'x',submitted:false}),/PENDING/);
  await refuse(review(gh,{id:14,login:'maint',state:'APPROVED',commit_id:OLD,body:`DISPOSITION: ${F} addressed — fixed`}),/not of the live head/);
  await refuse(review(gh,{id:15,login:'maint',state:'APPROVED',body:'Looks good.'}),new RegExp(`no disposition: task ${F}`));
  await refuse(review(gh,{id:16,login:'maint',state:'APPROVED',body:`DISPOSITION: ${F} outstanding — still hangs`}),/outstanding/);
  // The lead does not override an outstanding the reviewer said.
  await refuse(16,/outstanding/,[{task:F,outcome:'addressed',why:'fixed'}]);
  await refuse(review(gh,{id:17,login:'writer',state:'APPROVED',body:`DISPOSITION: ${F} addressed — fixed`}),/neither this lead's GitHub account/);
  await refuse(review(gh,{id:18,login:'maint',state:'DISMISSED',body:`DISPOSITION: ${F} addressed — fixed`}),/DISMISSED/);
  await refuse(99,/No review 99/);
  // The head moves after the claim: a review of the new head is refused, and so is one of the claimed head.
  const pr=gh.items.get(repo)!.find(i=>i.number===number)!.pr!;
  pr.head=B;
  await expect(h.tool(lead,'review_complete',{task:String(id),review_id:review(gh,{id:19,login:'maint',state:'APPROVED',commit_id:B,body:`DISPOSITION: ${F} addressed — fixed`})}))
   .rejects.toThrow(/moved to bbbbbbbbbbbb since the claim/);
  pr.head=A;
  await refuse(19,/not of the live head/);
  const done=await h.tool(lead,'review_complete',{task:String(id),review_id:review(gh,{id:20,login:'maint',state:'APPROVED',body:`Ran the probe: no hang.\nDISPOSITION: ${F} addressed — the lock order is fixed`})});
  expect(done).toMatchObject({task:String(id),state:'done',verdict:'approve',review:{id:20,by:'maint'},dispositions:[{source:String(F),outcome:'addressed'}]});
  expect(state(h,id)).toMatchObject({state:'done',verdict:'approve'});
  const after=await h.hub.prs.get(repo,number,true);
  expect(kinds(after)).toEqual(['checks-failing','held','missing-role']);
  expect(after.blockers.find((b:any)=>b.kind==='missing-role')?.detail).toContain('verify');
  expect(after.held).toMatchObject({why:'Wait for the benchmark'});
  // Again: the same answer, nothing new; another review is refused; no second task of the role.
  const seq=h.hub.store.head();
  expect(await h.tool(lead,'review_complete',{task:String(id),review_id:20})).toMatchObject({already:true});
  await expect(h.tool(lead,'review_complete',{task:String(id),review_id:21})).rejects.toThrow(/is done/);
  expect(h.hub.store.since(seq).filter(e=>e.type.startsWith('task.')||e.type.startsWith('review.'))).toEqual([]);
  await Bun.sleep(50);
  expect(reviewTasks(h).filter(t=>t!==F)).toEqual([id]);
  // Nothing was written to GitHub for it: the review is there already.
  expect(writes(gh)).toEqual([]);
 }finally{await h.stop()}
});

test('#3102: a cancelled takeover that never ran is resumed by the claim and completed with the review already on GitHub; a cancelled review that ran, or one replaced, is not',async()=>{
 const head='01b31744'+'d'.repeat(32);
 // Review delivery on: the hub posts a review for a finished review of a person's pull request, but not for this one.
 const {gh,h,lead}=await world({head,reviewDelivery:true});
 try{
  h.db.insert('task',{id:2680,repo,kind:'pr',number,ref:OLD,role:'review',title:'review',state:'done',verdict:'changes',output:'Race.\nVERDICT: changes',created_at:Date.now()-20_000,ended_at:Date.now()-19_000,author_id:erin.id});
  h.db.insert('task',{id:4263,repo,kind:'pr',number,ref:head,role:'review',title:'review',state:'cancelled',attempts:0,created_at:Date.now()-5_000,ended_at:Date.now()-4_000,author_id:erin.id});
  const mine=await h.connect(h.pairNode({login:'erin',id:erin.id}));
  await ready(mine,{agents:1});
  expect(kinds(await h.hub.prs.get(repo,number,true))).toContain('findings-unresolved');
  // The approval was submitted before the takeover, by the lead's own GitHub account.
  review(gh,{id:6518369914,login:'morsel-ray',state:'APPROVED',commit_id:head,body:'Checked the race with the stress test.\nDISPOSITION: 2680 addressed — the fence is in place'});
  const claimed=await h.tool(lead,'review_claim',{task:'4263',head});
  expect(claimed).toMatchObject({task:'4263',recovered:true,prior_findings:[{task:'2680'}]});
  const bob=await h.connect(h.pairNode({login:'bob',id:8}));
  await ready(bob,{agents:1});
  await Bun.sleep(50);
  expect(h.db.count('attempt',{task:4263})).toBe(0);
  expect(await h.tool(lead,'review_complete',{task:'4263',review_id:6518369914})).toMatchObject({state:'done',verdict:'approve'});
  const s=await h.hub.prs.get(repo,number,true);
  expect(kinds(s)).not.toContain('findings-unresolved');
  expect(s.roles.find((r:any)=>r.role==='review')).toMatchObject({task:'4263',verdict:'approve',current:true});
  expect(reviewTasks(h).sort()).toEqual([2680,4263]);
  expect(h.db.count('attempt',{task:4263})).toBe(0);
  await h.hub.pipeline.idle();await Bun.sleep(50);
  expect(writes(gh)).toEqual([]);
 }finally{await h.stop()}
 const second=await world();
 try{
  const {h,lead}=second;
  const mine=await h.connect(h.pairNode({login:'erin',id:erin.id}));
  await ready(mine,{agents:1});
  // One that ran (an attempt), and one that a later review replaced: neither is resumed.
  const ran=h.db.insert('task',{repo,kind:'pr',number,ref:A,role:'review',title:'review',state:'cancelled',attempts:1,created_at:Date.now(),author_id:erin.id}).id;
  h.db.insert('attempt',{task:ran,n:1,node:'x',assigned_at:Date.now(),outcome:'cancelled'});
  await expect(h.tool(lead,'review_claim',{task:String(ran),head:A})).rejects.toThrow(/cancelled/);
  const replaced=h.db.insert('task',{repo,kind:'pr',number,ref:A,role:'review',title:'review',state:'cancelled',attempts:0,created_at:Date.now(),author_id:erin.id}).id;
  h.db.insert('task',{repo,kind:'pr',number,ref:A,role:'review',title:'review',state:'done',verdict:'comment',output:'VERDICT: comment',created_at:Date.now(),author_id:erin.id});
  await expect(h.tool(lead,'review_claim',{task:String(replaced),head:A})).rejects.toThrow(/cancelled/);
  expect(state(h,replaced).state).toBe('cancelled');
 }finally{await second.h.stop()}
});

test('author-excluded: lead_actions and review_claim count the same nodes; a claimed review is not takeable in capacity; a head move releases the claim',async()=>{
 const {gh,h,lead}=await world();
 try{
  const mine=await h.connect(h.pairNode({login:'erin',id:erin.id}));
  await ready(mine,{agents:1});
  // bob paused his node (no slot, no update): it takes nothing, so it counts for neither.
  const paused=await h.connect(h.pairNode({login:'bob',id:8}));
  await ready(paused,{agents:0});
  const id=openReview(h);
  await Bun.sleep(30);
  expect((await h.hub.actions.list()).filter(r=>r.task===id).map(r=>r.reason)).toEqual(['author-excluded']);
  // The retro is no review the lead takes over: neither offered nor claimed.
  h.hub.coord.defineRole('retro','Look back.');
  const retro=h.db.insert('task',{repo,kind:'pr',number,ref:A,role:'retro',title:'retro',state:'open',created_at:Date.now(),author_id:erin.id}).id;
  expect((await h.hub.actions.list()).filter(r=>r.task===retro).map(r=>r.reason)).not.toContain('author-excluded');
  await expect(h.tool(lead,'review_claim',{task:String(retro),head:A})).rejects.toThrow(/not a review/);
  h.hub.coord.cancel(retro,'test');
  expect(await h.tool(lead,'review_claim',{task:String(id),head:A})).toMatchObject({task:String(id),head:A});
  // carol's free node comes online: the pump skips the claimed task, and capacity does not count it as hers to take.
  const carol=await h.connect(h.pairNode({login:'carol',id:9}));
  await ready(carol,{agents:1});
  await Bun.sleep(50);
  expect(state(h,id).state).toBe('open');
  const op=createToken(h.db,'ops',Date.now(),'operator');
  const cap=await h.tool(op,'capacity',{}) as any;
  expect(cap.queue.takeable).toBe(0);
  expect(cap.deficit.filled).toBe(0);
  // The pull request moves on and no rule opens a review of the new head: the claim at A is released and the lead told.
  gh.items.get(repo)!.find(i=>i.number===number)!.pr!.head=B;
  h.db.update('item',{repo,number},{head:B});
  const seq=h.hub.store.head();
  h.hub.rules.headMoved(repo,number,B);
  expect(h.db.get('review_claim',{task:id})).toBeNull();
  const told=h.hub.store.since(seq);
  expect(told.find(e=>e.type==='review.released')?.data).toMatchObject({task:String(id),head:A,now:B,reason:'head-moved'});
  expect(told.some(e=>e.type==='room.message'&&(e.data as any).mentions?.includes('lead')&&/claim .* is released/.test((e.data as any).text))).toBe(true);
  // The task is the nodes' again: carol's node is given it at once (its result at A is stale, as any), woken by
  // review.released alone: no other event that runs the pump came between.
  expect(Number((await carol.next('task.assign',1000)).task)).toBe(id);
  const between=h.hub.store.since(seq).map(e=>e.type);
  expect(between.slice(0,between.indexOf('task.assigned')).filter(t=>t.startsWith('task.')||t.startsWith('node.')||t==='role.defined'||t==='project.resumed'||t==='draft.consolidation')).toEqual([]);
 }finally{await h.stop()}
});
