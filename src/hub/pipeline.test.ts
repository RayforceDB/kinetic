import {graph} from './graph';
import {test,expect} from 'bun:test';
import {createToken,revokeToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {ruleCatalog} from './rule-catalog';
import {admin} from './admin';
import {Rdb} from './rdb';
import {seed} from './seed';

// The built-in pipeline (HUB.md, The pipeline; pipeline.ts, rule-catalog.ts, settings.ts): Kinetic's default
// rules, rounds on drafts (changes, conflicts), auto-publish, reviews of people's pull requests delivered on
// GitHub, auto-merge, the settings that turn each off, and the guard on what a lead merges.

const repo='octo/project',user={id:42,login:'maintainer'};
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
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish!==false,reviewDelivery:o.delivery!==false,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 return {gh,h,lead,op,c};
}

test('the rule catalog is installed hub-wide on start, updated, overridden only by operators, turned off rather than removed',async()=>{
 const {h,lead,op}=await world();
 try{
  const list=(await h.tool(op,'rule_list',{})).rules;
  expect(list.filter((r:any)=>r.builtin).map((r:any)=>r.name).sort()).toEqual(ruleCatalog().map(r=>r.name).sort());
  expect(list.find((r:any)=>r.name==='people-pr-review')).toMatchObject({on:['pull_request.opened'],when:{bots:false},roles:[{role:'review'}],off:false});
  // The lead cannot override a built-in rule hub-wide, nor remove one; an operator overrides it, and removing the override brings it back.
  await expect(h.tool(lead,'rule_define',{name:'draft-review',on:'draft.revised',roles:[{role:'verify'}]})).rejects.toThrow('built-in rule');
  await expect(h.tool(op,'rule_remove',{name:'draft-review'})).rejects.toThrow('is a built-in rule');
  await h.tool(op,'rule_define',{name:'draft-review',on:'draft.revised',roles:[{role:'review'},{role:'verify'}]});
  expect(h.hub.rules.get('draft-review')).toMatchObject({roles:[{role:'review'},{role:'verify'}]});
  expect(h.hub.rules.get('draft-review')!.builtin).toBeUndefined();
  await h.tool(op,'rule_remove',{name:'draft-review'});
  expect(h.hub.rules.get('draft-review')).toMatchObject({roles:[{role:'review'}],builtin:true});
  // Off for one project, or for the hub: it no longer applies there.
  expect(h.hub.rules.wants(repo,['draft.changes'])).toBe(true);
  await expect(h.tool(lead,'project_set',{repo,rules:{'draft-changes':'off'}})).rejects.toThrow('Only operators');
  const set=await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
  expect(set.settings.rules_off).toEqual(['draft-changes']);
  expect(h.hub.rules.wants(repo,['draft.changes'])).toBe(false);
  expect((await h.tool(op,'rule_list',{project:repo})).rules.find((r:any)=>r.name==='draft-changes').off).toBe(true);
  await h.tool(op,'rule_switch',{name:'checks-failed',on:false});
  expect(h.hub.rules.wants(repo,['checks.failed'])).toBe(false);
  expect(events(h,'project.setting').map(e=>[e.subject,e.key,e.value])).toEqual([[repo,'rule:draft-changes','off'],['hub','rule:checks-failed','off']]);
 }finally{await h.stop()}
 // A restart changes nothing that is already the catalog's, and keeps an operator's override.
 const db=new Rdb();
 seed(db);
 const {installRules}=await import('./rule-catalog');
 expect(installRules(db,1).map(r=>r.name).sort()).toEqual(ruleCatalog().map(r=>r.name).sort());
 expect(installRules(db,2)).toEqual([]);
 db.update('rule',{name:'draft-review',project:''},{spec:JSON.stringify({on:['draft.revised'],roles:[{role:'verify'}],when:{}}),builtin:null});
 expect(installRules(db,3)).toEqual([]);
 db.update('rule',{name:'draft-changes',project:''},{spec:JSON.stringify({on:['draft.changes'],roles:[{role:'docs'}],when:{}})});
 expect(installRules(db,4)).toEqual([{name:'draft-changes',version:2}]);
});

test('a draft runs the pipeline by itself: review, a fix round with the reviews that asked for changes, review again, then the hub publishes it',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  // draft-review: the revision's review opens by itself.
  const review=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review')!;
  expect(review.why).toBe('rule draft-review on draft.revised (revision 1)');
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  // draft-changes: the next fix round, with the review as context and what to do in its instructions.
  const fix=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!;
  expect(fix).toMatchObject({draft_rev:1,why:'rule draft-changes on draft.changes (revision 1)'});
  expect(fix.instructions).toContain('## Changes the reviews asked for');
  expect(fix.instructions).toContain(`review (task ${review.id})`);
  expect(JSON.parse(fix.context!)).toEqual([expect.objectContaining({kind:'task',ref:`task ${review.id}`})]);
  expect(gh.pulls).toEqual([]);
  await finish(h,c,'Covered negatives.',rev2,'fix');
  const again=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review')!;
  expect(again.why).toBe('rule draft-review on draft.revised (revision 2)');
  await finish(h,c,'Both cases covered.\nRAN: bun test (all pass)\nVERDICT: approve','','review');
  // Ready: published by the hub, with why naming the approving review.
  expect(gh.pulls).toHaveLength(1);
  const pub=events(h,'action.autopublish');
  expect(pub).toEqual([expect.objectContaining({repo,number:6,revision:2,published:true,kind:'pull_request',why:`every required review approved revision 2: review (task ${again.id})`,by:{token:'hub',scope:'hub'}})]);
  expect(events(h,'draft.publishing')[0]).toMatchObject({by:{token:'hub',scope:'hub'}});
  // draft.ready said the hub would publish it: the lead need not wake for it.
  expect(events(h,'draft.ready')).toEqual([expect.objectContaining({revision:2,autopublish:true})]);
  // The lead's draft_publish has nothing left to do.
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'again'}).catch(e=>String(e))).toContain('is on');
 }finally{await h.stop()}
});

test('auto-publish waits for a draft hold and is off where the project says so; a draft whose rules want no review is the lead\'s',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await expect(h.tool(lead,'draft_hold',{repo,number:6,why:''})).rejects.toThrow('why is 1 to 500');
  await h.tool(lead,'draft_hold',{repo,number:6,why:'Waiting for the maintainer to confirm the API.'});
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  let s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.blockers).toEqual([{kind:'held',detail:'held by morsel (lead): Waiting for the maintainer to confirm the API.'}]);
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'go'})).rejects.toThrow('held by morsel');
  expect(gh.pulls).toEqual([]);
  expect(events(h,'draft.held')).toHaveLength(1);
  // Released: ready now, and published by the hub.
  await h.tool(lead,'draft_release',{repo,number:6});
  await settle(h);
  expect(gh.pulls).toHaveLength(1);
  expect(events(h,'action.autopublish')).toEqual([expect.objectContaining({revision:1,published:true})]);
  // Not ready while held (no draft.ready); ready on release, said as the hub's to publish.
  expect(events(h,'draft.ready')).toEqual([expect.objectContaining({revision:1,autopublish:true})]);
  expect(events(h,'draft.released')).toHaveLength(1);
 }finally{await h.stop()}
 // autopublish off for the project: ready, announced, not published; the lead publishes by hand.
 const w=await world();
 try{
  await w.h.tool(w.op,'project_set',{repo,autopublish:'off'});
  await give(w.h,repo,6,'fix');
  await finish(w.h,w.c,'Bounded the input.',rev1,'fix');
  await finish(w.h,w.c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  expect((await w.h.tool(w.lead,'draft_status',{repo,number:6})).ready).toBe(true);
  expect(events(w.h,'draft.ready')).toEqual([expect.objectContaining({revision:1,autopublish:false})]);
  expect(w.gh.pulls).toEqual([]);
  expect(events(w.h,'action.autopublish')).toEqual([]);
 }finally{await w.h.stop()}
 // No required review (draft-review off): never published unreviewed by the hub.
 const x=await world();
 try{
  await x.h.tool(x.op,'project_set',{repo,rules:{'draft-review':'off'}});
  await give(x.h,repo,6,'fix');
  await finish(x.h,x.c,'Bounded the input.',rev1,'fix');
  expect((await x.h.tool(x.lead,'draft_status',{repo,number:6})).ready).toBe(true);
  expect(x.gh.pulls).toEqual([]);
  expect(events(x.h,'draft.ready')).toEqual([expect.objectContaining({revision:1,autopublish:false})]);
 }finally{await x.h.stop()}
 // Hub-wide off (KINETIC_HUB_AUTOPUBLISH=off).
 const y=await world({autopublish:false});
 try{
  await give(y.h,repo,6,'fix');
  await finish(y.h,y.c,'Bounded the input.',rev1,'fix');
  await finish(y.h,y.c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  expect(y.gh.pulls).toEqual([]);
  expect(events(y.h,'draft.ready')).toEqual([expect.objectContaining({revision:1,autopublish:false})]);
 }finally{await y.h.stop()}
});

test('a draft that no longer applies to its base gets one round to bring it up to date, once per base head, never while work runs on it',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  // Someone merges a change to the same line on main.
  const base=gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  gh.items.get(repo)!.push({number:50,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
  await h.webhook('pull_request',gh.payload('closed',repo,50));
  await settle(h);
  expect(events(h,'draft.conflict')).toEqual([expect.objectContaining({repo,number:6,revision:1,base:'main',base_sha:base,source:'draft'})]);
  const fix=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!;
  expect(fix.why).toBe('rule draft-conflict on draft.conflict (revision 1)');
  // It starts on the newer base, with the revision merged into it and the conflict marked.
  expect(fix.ref).toBe(base);
  expect(fix.patch).toContain('+<<<<<<< draft revision 1\n+export const a=2;\n+=======\n export const a=3;\n+>>>>>>> main\n');
  expect(fix.instructions).toContain(`Your checkout is main at ${base} with draft revision 1 already merged into it`);
  expect(fix.instructions).toContain('- src/a.ts: both changed the same lines');
  // Told again (another merge at the same base head): nothing more.
  await h.webhook('pull_request',gh.payload('closed',repo,50));
  await settle(h);
  expect(events(h,'draft.conflict')).toHaveLength(1);
  expect(h.hub.coord.liveTasks(repo,6).filter(t=>t.role==='fix')).toHaveLength(1);
  expect((await h.tool(lead,'draft_status',{repo,number:6})).running.map((r:any)=>r.role)).toEqual(['fix']);
 }finally{await h.stop()}
 // A published draft's pull request that conflicts (pr.status): the round waits while a review runs, then opens.
 const w=await world();
 try{
  await give(w.h,repo,6,'fix');
  await finish(w.h,w.c,'Bounded the input.',rev1,'fix');
  await finish(w.h,w.c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  expect(w.gh.pulls).toHaveLength(1);
  const pull=w.gh.pulls[0]!.number;
  w.gh.push(repo,'main',{'OTHER.md':'theirs\n'});
  w.h.hub.coord.open({repo,kind:'issue',number:6,ref:w.h.hub.drafts.live(repo,6)!.base_ref,role:'verify',title:'Crash on empty input'});
  w.h.hub.store.write(emit=>{emit('pr.status',`${repo}#${pull}`,{repo,number:pull,kinetic:true,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false)});
  await settle(w.h);
  expect(events(w.h,'draft.conflict')).toEqual([expect.objectContaining({source:'pull',base:'main'})]);
  expect(w.h.hub.coord.liveTasks(repo,6).some(t=>t.role==='fix')).toBe(false);
  await finish(w.h,w.c,'Holds.\nRAN: probe\nVERDICT: approve','','verify');
  const fix=w.h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!;
  expect(fix.why).toBe('rule draft-conflict on draft.conflict (revision 1)');
  expect(fix.instructions).toContain('though GitHub reported one');
 }finally{await w.h.stop()}
});

test('a person\'s pull request is reviewed, and the review is posted on it as Kinetic\'s, once per head',async()=>{
 const {gh,h,op,c}=await world();
 try{
  const head='a'.repeat(40);
  gh.items.get(repo)!.push({number:30,title:'Faster joins',labels:[],user:{id:5,login:'erin'},pr:{head,headRef:'joins'}});
  await h.webhook('pull_request',gh.payload('opened',repo,30));
  await settle(h);
  const review=h.hub.coord.liveTasks(repo,30).find(t=>t.role==='review')!;
  expect(review.why).toBe('rule people-pr-review on pull_request.opened');
  await finish(h,c,'The join drops rows with null keys.\nRAN: bun test joins (2 failing)\nVERDICT: changes','','review');
  let posted=gh.reviews.get(`${repo}#30`)!;
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({state:'COMMENTED',user:{login:'kinetic[bot]'}});
  expect(posted[0]!.body).toStartWith(`**Kinetic's automated review** of ${head.slice(0,12)}: role \`review\`, Kinetic task ${review.id}, run by alice's volunteer agent.`);
  expect(posted[0]!.body).toContain('**Verdict:** changes requested');
  expect(posted[0]!.body).toContain('The join drops rows with null keys.');
  expect(posted[0]!.body).toContain(`<!-- kinetic:review:${head} task:${review.id} -->`);
  expect(events(h,'review.delivered')).toEqual([expect.objectContaining({repo,number:30,head,task:String(review.id),event:'COMMENT',verdict:'changes'})]);
  // A courtesy review, not a merge gate: pr_status wants no role of a person's pull request, also after a push,
  // and a push opens no new review (only a give or a project's own rule does).
  expect((await h.hub.prs.get(repo,30,true)).required_roles).toEqual([]);
  gh.items.get(repo)!.find(i=>i.number===30)!.pr!.head='9'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,30));
  await settle(h);
  const moved=await h.hub.prs.get(repo,30,true);
  expect(moved.required_roles).toEqual([]);
  expect(moved.blockers.map((b:any)=>b.kind)).not.toContain('missing-role');
  expect(h.hub.coord.liveTasks(repo,30)).toEqual([]);
  gh.items.get(repo)!.find(i=>i.number===30)!.pr!.head=head;
  await h.webhook('pull_request',gh.payload('synchronize',repo,30));
  await settle(h);
  // Another read at the same head: never a second review for it.
  h.hub.coord.open({repo,kind:'pr',number:30,ref:head,role:'verify',title:'Faster joins'});
  await finish(h,c,'Reproduced.\nVERDICT: changes','','verify');
  expect(gh.reviews.get(`${repo}#30`)).toHaveLength(1);
  // request_changes where the project asks for it; a review GitHub already has for a head is found, not posted again.
  await h.tool(op,'project_set',{repo,review_delivery:'request_changes'});
  const head2='b'.repeat(40);
  gh.items.get(repo)!.push({number:31,title:'Docs',labels:[],user:{id:5,login:'erin'},pr:{head:head2,headRef:'docs'}});
  await h.webhook('pull_request',gh.payload('opened',repo,31));
  await settle(h);
  await finish(h,c,'A broken link.\nVERDICT: changes','','review');
  expect(gh.reviews.get(`${repo}#31`)![0]).toMatchObject({state:'CHANGES_REQUESTED'});
  const head3='c'.repeat(40);
  gh.items.get(repo)!.push({number:32,title:'Typo',labels:[],user:{id:5,login:'erin'},pr:{head:head3,headRef:'typo'}});
  gh.reviews.set(`${repo}#32`,[{id:9,user:{login:'kinetic[bot]'},state:'COMMENTED',body:`earlier\n<!-- kinetic:review:${head3} task:1 -->`,submitted_at:'2026-12-02T00:00:00Z'}]);
  await h.webhook('pull_request',gh.payload('opened',repo,32));
  await settle(h);
  await finish(h,c,'Fine.\nVERDICT: approve','','review');
  expect(gh.reviews.get(`${repo}#32`)).toHaveLength(1);
  expect(events(h,'review.delivered').at(-1)).toMatchObject({number:32,already:true});
  // Off: the review stays on the hub.
  await h.tool(op,'project_set',{repo,review_delivery:'off'});
  const head4='d'.repeat(40);
  gh.items.get(repo)!.push({number:33,title:'More',labels:[],user:{id:5,login:'erin'},pr:{head:head4,headRef:'more'}});
  await h.webhook('pull_request',gh.payload('opened',repo,33));
  await settle(h);
  await finish(h,c,'Fine.\nVERDICT: approve','','review');
  expect(gh.reviews.get(`${repo}#33`)).toBeUndefined();
  // Kinetic's own and bots' pull requests get no review from this rule.
  gh.items.get(repo)!.push({number:34,title:'Bump',labels:[],user:{id:6,login:'dependabot[bot]'},pr:{head:'f'.repeat(40),headRef:'bump'}});
  await h.webhook('pull_request',gh.payload('opened',repo,34));
  await settle(h);
  expect(h.hub.coord.liveTasks(repo,34)).toEqual([]);
 }finally{await h.stop()}
});

test('auto-merge: only Kinetic\'s own pull requests ready to merge, never held ones, never with blockers; off by default',async()=>{
 const {gh,h,op}=await world();
 try{
  const head='a'.repeat(40);
  gh.items.get(repo)!.push({number:40,title:'Fix #6',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:'kinetic/task-77',mergeableState:'clean'}});
  gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
  const merges=()=>gh.calls.filter(x=>x.startsWith('PUT /repos/octo/project/pulls/40/merge'));
  await h.hub.pipeline.automerge(repo,40);
  expect(merges()).toEqual([]);
  await h.tool(op,'project_set',{repo,automerge:'kinetic'});
  // Held on the hub: not merged.
  await h.tool(op,'pr_hold',{repo,number:40,why:'Release freeze.'});
  await h.hub.pipeline.automerge(repo,40);
  expect(merges()).toEqual([]);
  await h.tool(op,'pr_release',{repo,number:40});
  // Checks failing: not merged.
  gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  await h.hub.pipeline.automerge(repo,40);
  expect(merges()).toEqual([]);
  gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
  // Ready (the pr.status that says so): merged at the head it checked, once.
  await h.hub.prs.check(repo,40);
  await settle(h);
  expect(merges()).toHaveLength(1);
  expect(events(h,'action.automerge')).toEqual([expect.objectContaining({repo,number:40,head,method:'squash',by:{token:'hub',scope:'hub'}})]);
  await h.hub.pipeline.automerge(repo,40);
  expect(merges()).toHaveLength(1);
  // A person's pull request ready to merge is never merged by the hub.
  gh.items.get(repo)!.push({number:41,title:'Mine',labels:[],user:{id:5,login:'erin'},pr:{head,headRef:'mine',mergeableState:'clean'}});
  await h.hub.pipeline.automerge(repo,41);
  expect(gh.calls.filter(x=>x.startsWith('PUT /repos/octo/project/pulls/41/merge'))).toEqual([]);
 }finally{await h.stop()}
});

test('outside Kinetic the lead never merges, approves or closes its own pull requests, nor people\'s unless the project allows it; operators may',async()=>{
 const {gh,h,lead,op}=await world();
 try{
  const head='a'.repeat(40);
  gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
  gh.items.get(repo)!.push(
   {number:60,title:'Lead\'s own',labels:[],user:{id:3,login:'morsel-ray'},pr:{head,headRef:'own'}},
   {number:61,title:'A person\'s',labels:[],user:{id:5,login:'erin'},pr:{head,headRef:'erin'}},
   {number:62,title:'Kinetic\'s',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:'kinetic/task-9'}},
  );
  for(const [tool,args,verb] of [['item_merge',{},'merges'],['item_review',{event:'APPROVE'},'approves'],['item_close',{},'closes']] as const)
   await expect(h.tool(lead,tool,{repo,number:60,...args})).rejects.toThrow(`the GitHub account of this lead token (morsel): the lead never ${verb} its own pull requests`);
  await expect(h.tool(lead,'item_merge',{repo,number:61})).rejects.toThrow('not by the Kinetic App: the lead does not merge people\'s pull requests in octo/project (lead_merges_people_prs is off)');
  await expect(h.tool(lead,'item_close',{repo,number:61})).rejects.toThrow('does not close people\'s pull requests');
  await expect(h.tool(op,'project_set',{repo,lead_merges_own_prs:true})).rejects.toThrow('only available');
  // Commenting reviews and issues are not held to it.
  await h.tool(lead,'item_review',{repo,number:61,event:'COMMENT',body:'Looks close.'});
  gh.limits.fail={call:'GET /repos/'+repo+'/pulls/60',status:404,times:1};
  const start=gh.calls.length;
  await expect(h.tool(lead,'item_close',{repo,number:60,comment:'No'})).rejects.toThrow('verify');
  expect(gh.calls.slice(start).filter(x=>/^(POST|PATCH) .*\/(issues|pulls)\/60/.test(x))).toEqual([]);
  expect(await h.tool(lead,'item_close',{repo,number:6,comment:'Done'})).toMatchObject({kind:'issue',state:'closed'});
  // Kinetic's own: the lead may.
  expect(await h.tool(lead,'item_merge',{repo,number:62})).toMatchObject({merged:true});
  // A project may let the lead merge people's (never its own); an operator is not held to it.
  await h.tool(op,'project_set',{repo,lead_merges_people_prs:true});
  await h.tool(lead,'item_review',{repo,number:61,event:'APPROVE'});
  await expect(h.tool(lead,'item_merge',{repo,number:60})).rejects.toThrow('never merges its own');
  expect(await h.tool(op,'item_merge',{repo,number:60})).toMatchObject({merged:true});
 }finally{await h.stop()}
});

test('briefs without context: notes when the item has history and none is attached, and when instructions are a line',async()=>{
 const {h,lead,c}=await world();
 try{
  h.hub.coord.defineRole('triage','Triage it.');
  const t=await h.tool(lead,'item_give',{repo,number:6,role:'triage',why:'New issue.',instructions:'Goal: reproduce the crash.'});
  expect(t.notes).toEqual([expect.stringContaining('The instructions are 4 words')]);
  await finish(h,c,'Reproduced.\nPATHS: src/a.ts\nACCEPT: empty input returns 0','','triage');
  const long='Goal: make empty input return 0 instead of crashing, as the triage agreed, because the parser is called with empty files by the importer. Must not change: the result for non-empty input. Done when: the acceptance criterion holds and bun test passes.';
  const f=await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Triage agreed the scope.',instructions:long});
  expect(f.notes).toEqual(['This item has 1 earlier task: give the relevant ones in context ({task: N} with a note on why each matters) and say why this step now. The agent sees none of them otherwise.']);
  const tri=h.hub.coord.task(Number(t.task))!;
  const ok=await h.tool(lead,'task_instruct',{task:f.task,instructions:long,context:[{task:tri.id,note:'the triage this fix follows'}]});
  expect(ok.notes).toBeUndefined();
 }finally{await h.stop()}
});

test('settings: operators set them through project_set, the CLI and the board; maintainers read them; nothing else may',async()=>{
 const {h,lead,op}=await world();
 try{
  expect(await h.tool(op,'project_set',{repo,autopublish:false,automerge:'kinetic',review_delivery:'off'})).toMatchObject({repo,settings:{autopublish:false,automerge:'kinetic',review_delivery:'off',lead_merges_people_prs:false,rules_off:[]}});
  await expect(h.tool(op,'project_set',{repo,automerge:'all'})).rejects.toThrow();
  await expect(h.tool(lead,'project_set',{repo,automerge:'off'})).rejects.toThrow('Only operators change a project\'s pipeline settings');
  await expect(h.tool(op,'project_set',{repo:'octo/none',autopublish:true})).rejects.toThrow('is not a project on this hub');
  // The board: an operator signed in reads and changes them; a stranger may not.
  const boss=await h.board(h.signIn('boss',1));
  const got=await boss.request('project.settings',{repo});
  expect(got).toMatchObject({repo,can_change:true,settings:{automerge:'kinetic'}});
  expect(got.rules.map((r:any)=>r.name)).toContain('draft-review');
  await boss.request('project.configure',{repo,automerge:'off',rules:{'people-pr-review':'off'}});
  expect(h.hub.settings.get(repo)).toMatchObject({automerge:'off',rules_off:['people-pr-review']});
  const stranger=await h.board(h.signIn('mallory',2));
  await expect(stranger.request('project.settings',{repo})).rejects.toThrow();
  await expect(stranger.request('project.configure',{repo,automerge:'kinetic'})).rejects.toThrow('Only the hub\'s operators');
  await boss.close();await stranger.close();
 }finally{await h.stop()}
 // The CLI, with no hub running: written to the database.
 const db=new Rdb();
 seed(db);
 db.insert('projects',{repo_id:1,full_name:'octo/project',installation_id:9,active:1,synced_at:0});
 const out:string[]=[],err:string[]=[],io={out:(l:string)=>out.push(l),err:(l:string)=>err.push(l)};
 expect(await admin(db,'project',['automerge','octo/project','kinetic'],new Map(),io)).toBe(0);
 expect(await admin(db,'project',['rule','octo/project','draft-conflict','off'],new Map(),io)).toBe(0);
 expect(await admin(db,'rule',['off','checks-failed'],new Map(),io)).toBe(0);
 expect(await admin(db,'project',['show','octo/project'],new Map(),io)).toBe(0);
 expect(out.join('\n')).toBe('autopublish\ton\nautomerge\tkinetic\nreview_delivery\tcomment\nlead_merges_people_prs\toff\nlead_merges_own_prs\toff\nrules off\tdraft-conflict');
 expect(err).toEqual(['octo/project: automerge is now kinetic.','octo/project: rule draft-conflict is now off.','Rule checks-failed is off for the hub.']);
});

const merged=async(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,number:number)=>{
 if(!gh.items.get(repo)!.some(i=>i.number===number))gh.items.get(repo)!.push({number,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
 await h.webhook('pull_request',gh.payload('closed',repo,number));
 await settle(h);
};
const fixOn=(h:StartedHub)=>h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!;

test('bringing a draft up to its base moves its base, takes no writer round and asks nobody; what does not conflict gives no round',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  // The base moved elsewhere: the strict check of a patch against a moved base would not matter, nothing conflicts.
  gh.push(repo,'main',{'OTHER.md':'new\n','README.md':'# Project\n\nMore.\n'});
  await merged(h,gh,50);
  expect(events(h,'draft.conflict')).toEqual([]);
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  // Four times in a row, one more than the writer rounds a draft has: each is given, each moves the base.
  for(let n=2;n<=5;n++){
   const base=gh.push(repo,'main',{'src/a.ts':`export const a=${n*10};\n`});
   await merged(h,gh,50+n);
   expect(fixOn(h).ref).toBe(base);
   await finish(h,c,'Merged.',diff('src/a.ts',`export const a=${n*10};`,`export const a=${n*10+1};`),'fix');
   const s=await h.tool(lead,'draft_status',{repo,number:6});
   expect(s).toMatchObject({revision:n,base_ref:base,rounds:{used:0,left:3,question:null}});
   // The review of that revision starts there too.
   const review=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review')!;
   expect(review).toMatchObject({ref:base,draft_rev:n});
   await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  }
  expect(events(h,'draft.asked')).toEqual([]);
  expect(events(h,'draft.granted')).toEqual([]);
  // Published: one commit on the newest base.
  const head=gh.refs.get(`${repo} main`)!;
  await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'});
  const made=gh.refs.get(`${repo} ${gh.pulls[0]!.head}`)!;
  expect(gh.commits.get(made)!.parents).toEqual([head]);
 }finally{await h.stop()}
});

test('a round that leaves conflict markers makes no revision',async()=>{
 const {gh,h,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  await merged(h,gh,50);
  await finish(h,c,'Could not.',fixOn(h).patch,'fix');
  expect(h.hub.drafts.live(repo,6)).toMatchObject({refresh_task:expect.any(Number)});
  expect(events(h,'draft.revised')).toHaveLength(1);
  expect(events(h,'draft.kept').at(-1)!.reason).toContain('left merge conflicts unresolved');
 }finally{await h.stop()}
});

test('a published draft brought up to its base is pushed as a merge commit, later revisions as plain ones',async()=>{
 const {gh,h,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  const pull=gh.pulls[0]!,first=gh.refs.get(`${repo} ${pull.head}`)!;
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:first,headRef:pull.head}});
  const base=gh.push(repo,'main',{'src/a.ts':'export const a=3;\n','OTHER.md':'theirs\n'});
  h.hub.store.write(emit=>{emit('pr.status',`${repo}#${pull.number}`,{repo,number:pull.number,kinetic:true,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false)});
  await settle(h);
  await finish(h,c,'Merged.',diff('src/a.ts','export const a=3;','export const a=4;'),'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  const second=gh.refs.get(`${repo} ${pull.head}`)!;
  expect(gh.commits.get(second)!.parents).toEqual([first,base]);
  const tree=new Map(gh.trees.get(gh.commits.get(second)!.tree)!.map(e=>[e.path,gh.blobs.get(e.sha)]));
  expect([tree.get('src/a.ts'),tree.get('OTHER.md')]).toEqual(['export const a=4;\n','theirs\n']);
  await give(h,repo,6,'fix');
  await finish(h,c,'One more.',diff('src/a.ts','export const a=3;','export const a=5;'),'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  expect(gh.commits.get(gh.refs.get(`${repo} ${pull.head}`)!)!.parents).toEqual([second]);
 }finally{await h.stop()}
});

test('at start a question left from before, about bringing a draft up to its base, is withdrawn, and the round is given',async()=>{
 const {gh,h,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  const d=h.hub.drafts.live(repo,6)!;
  const q=h.hub.drafts.ask(d,'The draft no longer applies to main, and the built-in pipeline wants a round to bring it up to date.');
  const board=await h.board(h.signIn('boss',5));
  expect((await board.request('needs.list')).needs.map((n:any)=>n.request)).toEqual([q]);
  gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  h.hub.pipeline.sweep();
  await settle(h);
  expect((await board.request('needs.list')).needs).toEqual([]);
  expect(h.hub.drafts.live(repo,6)!.question).toBeNull();
  expect(events(h,'draft.granted')).toEqual([]);
  expect(fixOn(h).why).toBe('rule draft-conflict on draft.conflict (revision 1)');
 }finally{await h.stop()}
});

const approve='Fine.\nRAN: bun test\nVERDICT: approve';
const ask=(h:StartedHub)=>events(h,'room.message').filter(e=>e.about==='refresh'&&e.passes===undefined);
async function conflicting(h:StartedHub,c:BusClient,op:string,gh:ReturnType<typeof fakeGitHub>,o:{autopublish?:boolean}={}){
 if(!o.autopublish)await h.tool(op,'project_set',{repo,autopublish:'off'});
 await give(h,repo,6,'fix');
 await finish(h,c,'Bounded the input.',rev1,'fix');
 await finish(h,c,approve,'','review');
 const base=gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
 await merged(h,gh,50);
 return base;
}

test('a give of the same writer while the draft is brought up to its base is that round, not another on the old base',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  const base=await conflicting(h,c,op,gh),was=fixOn(h);
  const r=await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Finish it.'});
  expect(r).toMatchObject({task:String(was.id),opened:false});
  expect(fixOn(h)).toMatchObject({id:was.id,ref:base});
 }finally{await h.stop()}
});

test('a round that made no revision is asked about, the lead or people say whether another follows, and a writer given meanwhile starts on the newer base',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  await conflicting(h,c,op,gh);
  const first=fixOn(h);
  await finish(h,c,'Could not.',first.patch,'fix');
  expect(ask(h)).toEqual([expect.objectContaining({kind:'question',refresh:first.id,options:[expect.objectContaining({label:'Try again'}),expect.objectContaining({label:'Leave it'})]})]);
  // The base moves on: no round and no second question until this one is answered.
  const base=gh.push(repo,'main',{'src/a.ts':'export const a=4;\n'});
  await merged(h,gh,51);
  expect(fixOn(h)).toBeUndefined();
  expect(ask(h)).toHaveLength(1);
  await h.tool(op,'room_post',{room:'#octo/project/6',kind:'answer',reply_to:ask(h)[0]!.seq,choice:'Try again',text:''});
  await settle(h);
  expect(fixOn(h)).toMatchObject({ref:base});
  // Withdrawn by a person: not again at this base, no question either.
  await c.next('task.assign');
  await h.tool(op,'task_cancel',{id:String(fixOn(h).id),reason:'Later.'});
  await settle(h);
  expect(fixOn(h)).toBeUndefined();
  expect(ask(h)).toHaveLength(1);
  // The lead gives a writer itself: on the newer base, told what conflicts; it is a writer round.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Go on.',instructions:'Goal: bound the input. Must not change: the rest. Done when: the tests pass.'});
  expect(fixOn(h)).toMatchObject({ref:base});
  expect(fixOn(h).instructions).toContain('Goal: bound the input.');
  expect(fixOn(h).instructions).toContain('draft revision 1 already merged into it');
  await finish(h,c,'Done.',diff('src/a.ts','export const a=4;','export const a=5;'),'fix');
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({revision:2,base_ref:base,rounds:{used:1}});
 }finally{await h.stop()}
 // "Leave it": no more from this revision.
 const w=await world();
 try{
  await conflicting(w.h,w.c,w.op,w.gh);
  await finish(w.h,w.c,'Could not.',fixOn(w.h).patch,'fix');
  await w.h.tool(w.op,'room_post',{room:'#octo/project/6',kind:'answer',reply_to:ask(w.h)[0]!.seq,choice:'Leave it',text:''});
  w.gh.push(repo,'main',{'src/a.ts':'export const a=4;\n'});
  await merged(w.h,w.gh,51);
  expect(fixOn(w.h)).toBeUndefined();
  expect(ask(w.h)).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('a base that moves while the draft is brought up to it, published or not, gives the next round',async()=>{
 for(const autopublish of [false,true]){
  const {gh,h,op,c}=await world();
  try{
   if(autopublish){
    await give(h,repo,6,'fix');
    await finish(h,c,'Bounded the input.',rev1,'fix');
    await finish(h,c,approve,'','review');
    const pull=gh.pulls[0]!;
    gh.items.get(repo)!.push({number:pull.number,title:pull.title,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(`${repo} ${pull.head}`)!,headRef:pull.head}});
    gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
    await merged(h,gh,50);
   }else await conflicting(h,c,op,gh);
   expect(fixOn(h)).toBeDefined();
   const next=gh.push(repo,'main',{'src/a.ts':'export const a=4;\n'});
   await merged(h,gh,51);
   await finish(h,c,'Merged.',diff('src/a.ts','export const a=3;','export const a=5;'),'fix');
   expect(events(h,'draft.conflict').at(-1)).toMatchObject({revision:2,base_sha:next});
   await finish(h,c,approve,'','review');
   expect(fixOn(h)).toMatchObject({ref:next,draft_rev:2});
   expect(h.hub.drafts.live(repo,6)!.state).toBe(autopublish?'published':'open');
  }finally{await h.stop()}
 }
});

test('auto-fill\'s conflict step on a draft is the pipeline\'s round, on the newer base',async()=>{
 const {gh,h,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,approve,'','review');
  const base=gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  h.db.update('draft',{},{state:'published',pull_url:'https://github.com/octo/project/pull/70',published_rev:1});
  expect(await h.hub.pipeline.refresh(repo,6)).toMatchObject({role:'fix',ref:base,draft_rev:1});
  expect(h.hub.drafts.live(repo,6)!.refresh_task).toBe(fixOn(h).id);
 }finally{await h.stop()}
});

test('a draft that deletes a file its base changed gets its round too',async()=>{
 const {gh,h,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await give(h,repo,6,'fix');
  await finish(h,c,'Gone.','diff --git a/src/a.ts b/src/a.ts\ndeleted file mode 100644\n--- a/src/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const a=1;\n','fix');
  await finish(h,c,approve,'','review');
  const base=gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  await merged(h,gh,50);
  expect(fixOn(h)).toMatchObject({ref:base,patch:''});
  expect(fixOn(h).instructions).toContain('the draft deletes it and main changed it since');
 }finally{await h.stop()}
});

test('only the lead, an operator or a maintainer decides whether to try again; the latest of them counts',async()=>{
 const {gh,h,op,c}=await world();
 try{
  await conflicting(h,c,op,gh);
  const a=await c.next('task.assign');
  const round=fixOn(h).id;
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Could not.',patch:fixOn(h).patch});
  await settle(h);
  const q=ask(h)[0]!.seq,room='#octo/project/6',say=(who:any,choice:string)=>h.hub.rooms.post(who,room,'',{kind:'answer',reply_to:q,choice});
  expect(ask(h)[0]!.refresh).toBe(round);
  const board=await h.board(h.signIn('boss',5)),needs=async()=>(await board.request('needs.list')).needs.map((n:any)=>n.request);
  // An agent on the item, and a person who worked there but maintains nothing.
  const agent=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'verify',title:'x'}).id;
  say({kind:'agent',login:'alice',task:agent,key:'a1'},'Leave it');
  say({kind:'person',login:'alice',account:7,key:'p7'},'Try again');
  h.hub.coord.cancelItem(repo,6,'test','verify');
  await settle(h);
  expect(fixOn(h)).toBeUndefined();
  expect(await needs()).toEqual([q]);
  await board.request('room.post',{room,kind:'answer',reply_to:q,choice:'Leave it'});
  await settle(h);
  expect(fixOn(h)).toBeUndefined();
  expect(await needs()).toEqual([]);
  await board.request('room.post',{room,kind:'message',reply_to:q,text:'Try again'});
  await settle(h);
  expect(fixOn(h)).toBeDefined();
 }finally{await h.stop()}
});

test('ordinary review changes wait for the item gate and can resume after release',async()=>{
 const {h,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  const kg=graph(h.hub.store),edge={from:'octo/core#7',to:`${repo}#6`,kind:'blocks',by:'lead'};
  kg.link({...edge,condition:'pr_merged',base:'main',why:'Needs core'});
  const review=await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  expect(h.hub.coord.liveTasks(repo,6)).toHaveLength(0);
  kg.unlink(edge);
  await h.hub.pipeline.advance(h.hub.coord.task(Number(review.task))!.draft!);
  expect(h.hub.coord.liveTasks(repo,6)).toMatchObject([{role:'fix',draft_rev:1}]);
 }finally{await h.stop()}
});

test('the linked lead in Kinetic may self-merge into main, pinned and live-ready with both jobs successful',async()=>{
 const repo='RayforceDB/kinetic',gh=fakeGitHub(),sha='a'.repeat(40),target={repo,number:1};
 const suite={name:'Kinetic suite',status:'completed',conclusion:'success'},images={...suite,name:'Hub and node images build'};
 gh.addRepo(9,{id:100,full_name:repo,required:[suite.name]}); // The images job matters even if not required by GitHub.
 const item={...target,title:'Fix',labels:[],user:{id:3,login:'Morsel-Ray'},body:'',pr:{head:sha,base:'main',mergeableState:'clean'}};
 gh.items.get(repo)!.push(item,{number:2,title:'Dependency',labels:[],user,pr:{head:'b'.repeat(40)}});
 gh.checkRuns.set(sha,[suite,images]);
 let badPage='',badCount:unknown;
 const fetch=gh.fetch;
 gh.fetch=(async(input:string,init?:RequestInit)=>{
  const response=await fetch(input,init);
  if(!badPage||!String(input).includes('/'+sha+'/'+badPage+'?'))return response;
  return Response.json({...await response.json() as object,total_count:badCount});
 }) as typeof fetch;
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,prStatus:{delayMs:0}});
 await h.hub.start();
 try{
  let lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
  const op=createToken(h.db,'ops',Date.now(),'operator');
  const merge=(args={})=>h.tool(lead,'item_merge',{...target,sha,...args});
  await expect(merge()).rejects.toThrow('lead_merges_own_prs is off');
  await expect(h.tool(lead,'project_set',{repo,lead_merges_own_prs:true})).rejects.toThrow('Only operators');
  await h.tool(op,'project_set',{repo,lead_merges_people_prs:true});
  await expect(merge()).rejects.toThrow('lead_merges_own_prs is off');
  await h.tool(lead,'item_review',{repo,number:2,event:'APPROVE'});
  await h.tool(op,'project_set',{repo,lead_merges_people_prs:false,lead_merges_own_prs:true});
  const unlinked=createToken(h.db,'unlinked',Date.now(),'lead');
  await expect(h.tool(unlinked,'item_merge',{...target,sha})).rejects.toThrow('lead_merges_people_prs is off');
  await expect(h.tool(lead,'item_merge',{repo,number:2})).rejects.toThrow('lead_merges_people_prs is off');
  for(const event of [['APPROVE'],null,42,'approve','APPROVE '])
   await expect(h.tool(lead,'item_review',{...target,event})).rejects.toThrow('event');
  expect(gh.calls.some(c=>c.startsWith('POST /repos/'+repo+'/pulls/1/reviews'))).toBe(false);
  await expect(h.tool(lead,'item_close',target)).rejects.toThrow('never closes its own');
  await expect(h.tool(lead,'item_review',{...target,event:'APPROVE'})).rejects.toThrow('never approves its own');
  item.pr.base='release';
  await expect(merge()).rejects.toThrow('must target main');
  item.pr.base='main';
  await expect(merge({force:true})).rejects.toThrow('force');
  for(const pin of [undefined,sha.slice(0,12),'c'.repeat(40)])await expect(merge({sha:pin})).rejects.toThrow('sha');
  expect(await h.tool(lead,'pr_status',target)).toMatchObject({ready_to_merge:true});
  item.body='Depends on #2';
  await expect(merge()).rejects.toThrow('depends on');
  item.body='';
  gh.reviews.set(`${repo}#1`,[{id:1,user:{login:'review[bot]',type:'Bot'},state:'CHANGES_REQUESTED',body:'fix',submitted_at:new Date().toISOString()}]);
  await expect(merge()).rejects.toThrow('changes requested');
  const permission=repo.toLowerCase()+' reviewer';
  gh.reviews.set(repo+'#1',[{id:2,user:{login:'reviewer'},state:'CHANGES_REQUESTED',body:'fix',submitted_at:new Date().toISOString()}]);
  gh.permissions.set(permission,'read');
  expect((await h.hub.prs.forMerge(repo,1)).ready_to_merge).toBe(true);
  gh.permissions.set(permission,'bogus');
  await expect(merge()).rejects.toThrow('changes requested');
  gh.permissions.set(permission,'write');
  await expect(merge()).rejects.toThrow('changes requested');
  gh.reviews.clear();
  item.pr.mergeableState='blocked';
  await expect(merge()).rejects.toThrow('Not ready');
  item.pr.mergeableState='clean';
  await h.tool(op,'pr_hold',{...target,why:'wait'});
  await expect(merge()).rejects.toThrow('held');
  await h.tool(op,'pr_release',target);
  for(const job of [suite,images]){
   const other=job===suite?images:suite;
   gh.statuses.set(sha,[{context:job.name,state:'success'}]);
   for(const runs of [[],[job,{...job,status:'queued',conclusion:null}],[{...job,head_sha:undefined}],[{...job,head_sha:'b'.repeat(40)}],[{...job,status:'in_progress',conclusion:null}],...['failure','skipped','neutral'].map(conclusion=>[{...job,conclusion}])]){
    gh.checkRuns.set(sha,[other,...runs]);
    await expect(merge()).rejects.toThrow(job.name);
   }
  }
  gh.statuses.clear();gh.checkRuns.set(sha,[suite,images]);
  for(const page of ['check-runs','status'])for(const count of [undefined,'2',-1,1,101]){
   badPage=page;badCount=count;
   await expect(merge()).rejects.toThrow();
  }
  badPage='';
  // Pause the second gate (after fresh pr_status), before the final GET and local recheck.
  const during=async(change:()=>Promise<unknown>|void,reason:string)=>{
   const path='GET /repos/'+repo+'/commits/'+sha+'/status?per_page=100';
   const first=gh.hold(path),last=gh.hold(path),attempt=merge();
   await first.reached;first.release();await last.reached;
   try{await change()}finally{last.release()}
   await expect(attempt).rejects.toThrow(reason);
  };
  await during(()=>{item.pr.mergeableState='blocked'},'clean');
  item.pr.mergeableState='clean';
  const pr=gh.items.get(repo)![0]!.pr!;
  await during(()=>{pr.mergeable=null},'clean');
  pr.mergeable=true;
  await during(()=>h.tool(op,'pr_hold',{...target,why:'late'}),'held');
  await h.tool(op,'pr_release',target);
  await during(()=>h.tool(op,'project_set',{repo,lead_merges_own_prs:false}),'permission changed');
  await h.tool(op,'project_set',{repo,lead_merges_own_prs:true});
  await during(()=>{revokeToken(h.db,'lead')},'permission changed');
  lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
  expect(gh.calls.some(c=>c.includes('/pulls/1/merge'))).toBe(false);
  expect(await merge()).toMatchObject({merged:true});
 }finally{await h.stop()}
});
