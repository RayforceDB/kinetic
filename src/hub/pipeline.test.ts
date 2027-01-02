import {graph} from './graph';
import {test,expect} from 'bun:test';
import {createToken,revokeToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {ruleCatalog} from './rule-catalog';
import {admin} from './admin';
import {Rdb} from './rdb';
import {seed} from './seed';
import {buildPrompt,clip} from '../node/agent-run';
import {codex} from '../node/harness/codex';
import {limits} from '../shared/bus';
import {itemRoom} from './rooms';
import {draftBrief,draftEvidence} from './coordinator';
import {fitContext,renderContext,type ContextEntry} from '../shared/context';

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

test('the rule catalog is installed hub-wide on start, updated, overridden, turned off rather than removed',async()=>{
 const {h,lead,op}=await world();
 try{
  const list=(await h.tool(op,'rule_list',{})).rules;
  expect(list.filter((r:any)=>r.builtin).map((r:any)=>r.name).sort()).toEqual(ruleCatalog().map(r=>r.name).sort());
  expect(list.find((r:any)=>r.name==='people-pr-review')).toMatchObject({on:['pull_request.opened'],when:{bots:false},roles:[{role:'review'}],off:false});
  // A built-in rule is overridden hub-wide, never removed; removing the override brings it back.
  await expect(h.tool(lead,'rule_define',{name:'draft-review',on:'draft.revised',roles:[{role:'verify'}]})).rejects.toThrow('why is required');
  await expect(h.tool(op,'rule_remove',{name:'draft-review'})).rejects.toThrow('is a built-in rule');
  await h.tool(op,'rule_define',{name:'draft-review',on:'draft.revised',roles:[{role:'review'},{role:'verify'}]});
  expect(h.hub.rules.get('draft-review')).toMatchObject({roles:[{role:'review'},{role:'verify'}]});
  expect(h.hub.rules.get('draft-review')!.builtin).toBeUndefined();
  await h.tool(op,'rule_remove',{name:'draft-review'});
  expect(h.hub.rules.get('draft-review')).toMatchObject({roles:[{role:'review'}],builtin:true});
  // Off for one project, or for the hub: it no longer applies there.
  expect(h.hub.rules.wants(repo,['draft.changes'])).toBe(true);
  await expect(h.tool(lead,'project_set',{repo,rules:{'draft-changes':'off'}})).rejects.toThrow('why is required');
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

// #381: what the Codex parser makes of a turn's final answers is the task's output, its stored verdict and the review
// GitHub gets, cut by the node (256 KiB) and by the review (50,000) alike: the last answer's verdict, never an earlier approval.
test('a Codex review with several final answers is stored and posted with the deciding verdict, cut visibly',async()=>{
 const {gh,h,c}=await world();
 // An answer is its text (a final_answer with its own id), or its phase, text and id (a replay gives an earlier id).
 type Answer=string|{phase:string,text:string,id?:string};
 const output=(...answers:Answer[])=>{
  const p=codex.parser(()=>new Date()),out:any[]=[];
  p.see({type:'item.completed',item:{id:'item_0',type:'agent_message',phase:'commentary',text:'Reading the diff.'}});
  answers.forEach((x,i)=>{
   const {phase,text,id=`item_${i+1}`}=typeof x==='string'?{phase:'final_answer',text:x}:x;
   p.see({type:'item.completed',item:{id,type:'agent_message',phase,text}});
   p.see({type:'item.completed',item:{id,type:'agent_message',phase,text}}); // replayed
   p.see({type:'item.completed',item:{id:`c_${i}`,type:'agent_message',phase:'commentary',text:'Checking once more.'}});
  });
  out.push(...p.see({type:'turn.completed',usage:{}}));
  return clip(out.find(x=>x.kind==='final').text,limits.output);
 };
 const big='Long evidence. '.repeat(20_000); // past both limits
 try{
  const cases=[
   {n:40,answers:[`${big}\nVERDICT: approve`,'A crash on empty input.\nRAN: bun test\nVERDICT: changes'],verdict:'changes' as const,shown:'changes requested'},
   {n:41,answers:['Five blockers: A, B, C, D, E.\nVERDICT: changes','All five were misreadings.\nRAN: bun test (all pass)\nVERDICT: approve'],verdict:'approve' as const,shown:'approve'},
   {n:42,answers:[`${big}\nRAN: bun test\nVERDICT: approve`,'One more note.'],verdict:null,shown:'none given'},
   // Revision 2's review: three distinct answers, changes → approve → changes, and back.
   {n:43,answers:['VERDICT: changes','RAN: bun test\nVERDICT: approve','VERDICT: changes'],verdict:'changes' as const,shown:'changes requested'},
   {n:44,answers:['RAN: bun test\nVERDICT: approve','VERDICT: changes','RAN: bun test\nVERDICT: approve'],verdict:'approve' as const,shown:'approve'},
   // 262,144 x and an approval, then a correction signed after its verdict; and one with a verdict line over 512 bytes.
   {n:45,answers:[`${'x'.repeat(limits.output)}\nVERDICT: approve`,'Correction\nVERDICT: changes\nsigned'],verdict:'changes' as const,shown:'changes requested'},
   {n:46,answers:[`${'x'.repeat(limits.output)}\nVERDICT: approve`,`Correction\nVERDICT: changes (${'y'.repeat(600)})`],verdict:'changes' as const,shown:'changes requested'},
   // Emphasis: a conflicting deciding answer, and an emphasized approval before a request for changes.
   {n:47,answers:['first','VERDICT: changes\n__VERDICT: approve__'],verdict:'changes' as const,shown:'changes requested'},
   {n:48,answers:['Looks fine.\n__VERDICT: approve__','A crash.\nVERDICT: changes'],verdict:'changes' as const,shown:'changes requested'},
   // Multibyte text across both cuts, the GitHub one inside the first answer.
   {n:49,answers:[`${'é😀'.repeat(60_000)}\nRAN: x\nVERDICT: changes`,'Fixed.\nRAN: y\nVERDICT: approve'],verdict:'approve' as const,shown:'approve'},
   // Revision 3's review: partial_answer is answer text. Partial only; five blockers as a partial answer, then an
   // acknowledgment; and a request for changes as a partial answer after an approval.
   {n:50,answers:[{phase:'partial_answer',text:'Five blockers: A, B, C, D, E.\nVERDICT: changes'}],verdict:'changes' as const,shown:'changes requested'},
   {n:51,answers:[{phase:'partial_answer',text:'Five blockers: A, B, C, D, E.\nRAN: bun test'},'Confirmed: the empty case is a sixth.\nVERDICT: changes'],verdict:'changes' as const,shown:'changes requested',has:['Five blockers','sixth']},
   {n:52,answers:['Fine.\nVERDICT: approve',{phase:'partial_answer',text:'A crash.\nVERDICT: changes'}],verdict:'changes' as const,shown:'changes requested'},
   // An approval, a request for changes, then the approval's item replayed (changes) or its text under a new id (approve).
   {n:53,answers:[{phase:'final_answer',id:'a',text:'Not a crash.\nVERDICT: approve'},{phase:'partial_answer',id:'b',text:'A crash.\nVERDICT: changes'},{phase:'final_answer',id:'a',text:'Not a crash.\nVERDICT: approve'}],verdict:'changes' as const,shown:'changes requested'},
   {n:54,answers:[{phase:'final_answer',id:'a',text:'Not a crash.\nVERDICT: approve'},{phase:'partial_answer',id:'b',text:'A crash.\nVERDICT: changes'},{phase:'final_answer',id:'c',text:'Not a crash.\nVERDICT: approve'}],verdict:'approve' as const,shown:'approve'},
  ] as {n:number,answers:Answer[],verdict:'approve'|'changes'|null,shown:string,has?:string[]}[];
  for(const x of cases){
   const head=String(x.n%10).repeat(40);
   gh.items.get(repo)!.push({number:x.n,title:`PR ${x.n}`,labels:[],user:{id:5,login:'erin'},pr:{head,headRef:`b${x.n}`}});
   await h.webhook('pull_request',gh.payload('opened',repo,x.n));
   await settle(h);
   const out=output(...x.answers);
   const a=await finish(h,c,out,'','review');
   const t=h.hub.coord.task(Number(a.task))!;
   expect(t.output).toBe(out);
   expect(t.verdict??null).toBe(x.verdict);
   const body=gh.reviews.get(`${repo}#${x.n}`)![0]!.body as string;
   expect(body).toContain(`**Verdict:** ${x.shown}`);
   expect(body).not.toContain('Reading the diff.');expect(body).not.toContain('Checking once more.');
   if(x.verdict!=='approve')expect(body).not.toMatch(/VERDICT: approve|approve__/);
   if(x.verdict==='approve')expect(body).not.toMatch(/VERDICT: changes/);
   expect(Buffer.byteLength(out)).toBeLessThanOrEqual(limits.output);
   if(out.length>50_000)expect(body).toContain('[…cut: the whole report is on the hub, task_get]');
   const texts=x.answers.map(a=>typeof a==='string'?a:a.text);
   if(Buffer.byteLength(texts.join(''))>limits.output)expect(out).toContain('…[cut to fit]');
   expect(body).toContain(texts[0]!.split('\n')[0]!.slice(0,12));
   for(const t of x.has??[])expect(body).toContain(t);
  }
  expect(gh.reviews.get(`${repo}#41`)![0]!.body).toContain('All five were misreadings.');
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
  // A hold and its release each start a status check by themselves: its read of the checks is awaited, then its end.
  const checked=async(change:()=>Promise<unknown>)=>{
   const read=gh.hold(`GET /repos/${repo}/commits/${head}/check-runs`);
   await change();
   await read.reached;read.release();
   await h.hub.prs.idle();await h.hub.pipeline.idle();
  };
  // Held on the hub: not merged.
  await checked(()=>h.tool(op,'pr_hold',{repo,number:40,why:'Release freeze.'}));
  await h.hub.pipeline.automerge(repo,40);
  expect(merges()).toEqual([]);
  // Released with its checks already failing (green, the release's own check would merge it): not merged.
  gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  await checked(()=>h.tool(op,'pr_release',{repo,number:40}));
  expect(events(h,'pr.status').at(-1)).toMatchObject({number:40,head,ready_to_merge:false,added:['checks-failing'],removed:['held']});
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

// GitHub's GraphQL answer against a REST-clean pull request: each is no merge (#233).
const contradictions=[...['BLOCKED','BEHIND','DIRTY','DRAFT'].map(mergeStateStatus=>({mergeStateStatus})),{mergeStateStatus:'BLOCKED',reviewDecision:'APPROVED'},
 {mergeStateStatus:'BLOCKED',reviewDecision:'REVIEW_REQUIRED'},{mergeStateStatus:'CLEAN',headRefOid:'9'.repeat(40)}];

test('auto-merge sends no merge request while GitHub\'s REST and GraphQL answers disagree, and merges the same head once they agree (#233)',async()=>{
 const {gh,h,op}=await world();
 try{
  const head='a'.repeat(40);
  gh.items.get(repo)!.push({number:40,title:'Fix #6',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:'kinetic/task-77',mergeableState:'clean'}});
  gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
  const merges=()=>gh.calls.filter(x=>x.startsWith('PUT ')&&x.includes('/merge'));
  await h.tool(op,'project_set',{repo,automerge:'kinetic'});
  for(const graphql of contradictions){
   gh.graphql.set(`${repo}#40`,graphql);
   await h.hub.prs.check(repo,40);
   await settle(h);
   await h.hub.pipeline.automerge(repo,40);
   expect(merges()).toEqual([]);
  }
  // No attempt was made at this head, so it is merged once GitHub's answers agree.
  expect(events(h,'action.automerge')).toEqual([]);
  gh.graphql.set(`${repo}#40`,{mergeStateStatus:'CLEAN'});
  await h.hub.prs.check(repo,40);
  await settle(h);
  expect(merges()).toHaveLength(1);
  expect(events(h,'action.automerge')).toEqual([expect.objectContaining({repo,number:40,head,method:'squash'})]);
 }finally{await h.stop()}
});

test('a lead\'s self-merge sends no merge request while GitHub\'s REST and GraphQL answers disagree, and merges the same head once they agree (#233)',async()=>{
 const repo='RayforceDB/kinetic',gh=fakeGitHub(),sha='a'.repeat(40);
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:1,title:'Fix',labels:[],user:{id:3,login:'morsel-ray'},pr:{head:sha,base:'main',mergeableState:'clean'}});
 gh.checkRuns.set(sha,['Kinetic suite','kinetic-hub builds','kinetic-node builds'].map(name=>({name,status:'completed',conclusion:'success'})));
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
  await h.tool(createToken(h.db,'ops',Date.now(),'operator'),'project_set',{repo,lead_merges_own_prs:true});
  const merge=()=>h.tool(lead,'item_merge',{repo,number:1,sha}),merges=()=>gh.calls.filter(x=>x.startsWith('PUT ')&&x.includes('/merge'));
  for(const graphql of contradictions){
   gh.graphql.set(`${repo}#1`,graphql);
   await expect(merge()).rejects.toThrow('Not ready to merge');
  }
  expect(merges()).toEqual([]);
  gh.graphql.set(`${repo}#1`,{mergeStateStatus:'CLEAN'});
  expect(await merge()).toMatchObject({merged:true});
  expect(merges()).toHaveLength(1);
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

test('settings: set through project_set, the CLI and the board; what an operator set the lead changes on their word only; maintainers read them',async()=>{
 const {h,lead,op}=await world();
 try{
  expect(await h.tool(op,'project_set',{repo,autopublish:false,automerge:'kinetic',review_delivery:'off'})).toMatchObject({repo,settings:{autopublish:false,automerge:'kinetic',review_delivery:'off',lead_merges_people_prs:false,rules_off:[]}});
  await expect(h.tool(op,'project_set',{repo,automerge:'all'})).rejects.toThrow();
  await expect(h.tool(lead,'project_set',{repo,automerge:'off'})).rejects.toThrow('an operator decided this');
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
 expect(out.join('\n')).toBe('work\tauto\nautopublish\ton\nautomerge\tkinetic\nreview_delivery\tcomment\nlead_merges_people_prs\toff\nlead_merges_own_prs\toff\nimportance\tnormal\naudit\toff\nreadiness\toff\nrules off\tdraft-conflict');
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
  const byHand={repo,number:6,role:'fix',why:'Go on.',instructions:'Goal: bound the input. Must not change: the rest. Done when: the tests pass.'};
  await h.tool(lead,'item_give',byHand);
  expect(fixOn(h)).toMatchObject({ref:base});
  expect(fixOn(h).instructions).toContain('Goal: bound the input.');
  expect(fixOn(h).instructions).toContain('draft revision 1 already merged into it');
  // The same give again (#296) leaves what the hub added to it.
  const given=fixOn(h);
  await h.tool(lead,'item_give',byHand);
  expect(fixOn(h)).toEqual(given);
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

test('the lead passed on whether to try again: the person\'s answer counts also after the lead\'s own, as the latest',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  await (await h.connect(lead)).request('subscribe',{topics:['rooms']});
  await conflicting(h,c,op,gh);
  await finish(h,c,'Could not.',fixOn(h).patch,'fix');
  const q=ask(h)[0]!.seq,room='#octo/project/6',board=await h.board(h.signIn('boss',5));
  const copy=(await h.tool(lead,'ask',{who:'boss',text:'Another round for the conflict?',room,passes:q})).question;
  await h.tool(lead,'room_post',{room,kind:'answer',reply_to:q,choice:'Leave it',text:''});
  await settle(h);
  expect(fixOn(h)).toBeUndefined();
  // A word that picks neither is no second answer.
  await board.request('room.post',{room,kind:'answer',reply_to:copy,text:'Thanks.'});
  await settle(h);
  expect(fixOn(h)).toBeUndefined();
  await board.request('room.post',{room,kind:'answer',reply_to:copy,choice:'Try again',text:''});
  await settle(h);
  expect(events(h,'room.message').filter(e=>e.reply_to===q).map(e=>[e.from.kind,e.choice])).toEqual([['brain','Leave it'],['person','Try again']]);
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

test('the linked lead in Kinetic may self-merge into main, pinned and live-ready with all three jobs successful',async()=>{
 const repo='RayforceDB/kinetic',gh=fakeGitHub(),sha='a'.repeat(40),target={repo,number:1};
 const suite={name:'Kinetic suite',status:'completed',conclusion:'success'},hub={...suite,name:'kinetic-hub builds'},node={...suite,name:'kinetic-node builds'};
 gh.addRepo(9,{id:100,full_name:repo,required:[suite.name]}); // Both image jobs matter even if not required by GitHub.
 const item={...target,title:'Fix',labels:[],user:{id:3,login:'Morsel-Ray'},body:'',pr:{head:sha,base:'main',mergeableState:'clean'}};
 gh.items.get(repo)!.push(item,{number:2,title:'Dependency',labels:[],user,pr:{head:'b'.repeat(40)}});
 gh.checkRuns.set(sha,[suite,hub,node]);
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
  await expect(h.tool(lead,'project_set',{repo,lead_merges_own_prs:true,why:'x'})).rejects.toThrow('widens what you may do yourself');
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
  for(const job of [suite,hub,node]){
   const others=[suite,hub,node].filter(r=>r!==job);
   gh.statuses.set(sha,[{context:job.name,state:'success'}]);
   for(const runs of [[],[job,{...job,status:'queued',conclusion:null}],[{...job,head_sha:undefined}],[{...job,head_sha:'b'.repeat(40)}],[{...job,status:'in_progress',conclusion:null}],...['failure','skipped','neutral'].map(conclusion=>[{...job,conclusion}])]){
    gh.checkRuns.set(sha,[...others,...runs]);
    await expect(merge()).rejects.toThrow(job.name);
   }
  }
  gh.statuses.clear();gh.checkRuns.set(sha,[suite,hub,node]);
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

// The first assignment of an automatic round's writer is complete: the draft's persistent brief (what the lead gave its
// writers, as an explicit replacement or addition left it), the rule's instructions and the round's own section, and the
// review reports as context, all set when the task opens, so nothing follows task.assigned. A retry gets the same.
const brief='Goal: bound the input. Must not change: CHANGELOG.md (release preparation owns it). Done when: bun test passes.';
const ruleText='Rule: run the whole test suite before you finish.';
// task.instructed and task.context of a task after its attempt was assigned: each a mid-run message the agent may miss.
const lateFor=(h:StartedHub,task:string|number,attempt:number)=>{
 const ev=h.db.find<{seq:number,type:string,data:string}>('event',{subject:String(task)},{order:'seq',cols:['seq','type','data']});
 const at=ev.find(e=>e.type==='task.assigned'&&JSON.parse(e.data).attempt===attempt)!.seq;
 return ev.filter(e=>e.seq>at&&(e.type==='task.instructed'||e.type==='task.context')).map(e=>e.type);
};
// What the agent reads: the rendered prompt, its instructions and related work.
const seen=(a:any)=>buildPrompt(a);
const count=(s:string,x:string)=>s.split(x).length-1;
function expectRetry(original:string,attempt:number,retry:Parameters<typeof buildPrompt>[0]){
 expect(retry.attempt).toBe(attempt+1);
 const heading=(n:number)=>'\n## Continuation — attempt '+n+'\n';
 const next=seen(retry);
 expect(count(original,heading(attempt))).toBe(1);
 expect(count(next,heading(retry.attempt))).toBe(1);
 expect(next.replace(heading(retry.attempt),heading(attempt))).toBe(original);
}

test('a draft.changes writer starts with its own round before the rule and inherited brief; two corrections, a replacement and a retry',async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:ruleText}]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  const a1=await finish(h,c,'Bounded the input.',rev1,'fix');
  expect(a1.instructions).toContain('Must not change: CHANGELOG.md');
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  // Writer 2: everything in its first assignment, nothing after.
  const a2=await c.next('task.assign');
  await settle(h);
  expect(a2.role.name).toBe('fix');
  const p2=seen(a2);
  expect(p2).toContain('Must not change: CHANGELOG.md');
  expect(p2).toContain(ruleText);
  expect(a2.instructions).toStartWith('## Changes the reviews asked for');
  expect(p2.indexOf(ruleText)).toBeLessThan(p2.indexOf(brief));
  expect(count(p2,'## Changes the reviews asked for')).toBe(1);
  expect(p2).toContain('draft revision 1 asked for changes');
  expect(p2).toContain('Negative input still overflows.');
  expect(lateFor(h,a2.task,a2.attempt)).toEqual([]);
  // The lead replaces writer 2's instructions: that replacement is the draft's brief from now on.
  const replaced='Goal: bound the input. Must not change: CHANGELOG.md or HUB.md (release preparation owns them).';
  await h.tool(lead,'task_instruct',{task:a2.task,instructions:replaced});
  await c.request('task.done',{task:a2.task,attempt:a2.attempt,output:'Covered negatives.',patch:rev2});
  await settle(h);
  await finish(h,c,'MIN still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  // Writer 3: the replacement, the rule once, revision 2's section and review only.
  const a3=await c.next('task.assign');
  await settle(h);
  const p3=seen(a3);
  expect(p3).toContain('Must not change: CHANGELOG.md or HUB.md');
  expect(p3).not.toContain('Done when: bun test passes.');
  expect(count(p3,ruleText)).toBe(1);
  expect(count(p3,'## Changes the reviews asked for')).toBe(1);
  expect(p3).toContain('draft revision 2 asked for changes');
  expect(p3).not.toContain('draft revision 1 asked for changes');
  expect(p3).toContain('MIN still overflows.');
  expect(p3).not.toContain('Negative input still overflows.');
  expect(lateFor(h,a3.task,a3.attempt)).toEqual([]);
  // A retry of the round: the same instructions and context.
  await c.request('task.yield',{task:a3.task,attempt:a3.attempt,reason:'quota'});
  const r3=await c.next('task.assign');
  expect(r3.task).toBe(a3.task);
  expect(r3.instructions).toBe(a3.instructions);
  expect(r3.context).toEqual(a3.context);
  expectRetry(p3,a3.attempt,r3);
  expect(lateFor(h,r3.task,r3.attempt)).toEqual([]);
  // An addition to writer 3 goes to the brief; its round's section does not.
  await h.tool(lead,'task_instruct',{task:r3.task,instructions:'Also: keep the public API as it is.',append:true});
  const rev3=rev2+diff('src/b.ts','x','y');
  await c.request('task.done',{task:r3.task,attempt:r3.attempt,output:'Covered MIN.',patch:rev3});
  await settle(h);
  await finish(h,c,'MAX still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a4=await c.next('task.assign');
  await settle(h);
  const p4=seen(a4);
  expect(p4).toContain('Must not change: CHANGELOG.md or HUB.md');
  expect(p4).toContain('Also: keep the public API as it is.');
  expect(count(p4,ruleText)).toBe(1);
  expect(count(p4,'## Changes the reviews asked for')).toBe(1);
  expect(p4).toContain('draft revision 3 asked for changes');
  expect(p4).not.toContain('MIN still overflows.');
  expect(lateFor(h,a4.task,a4.attempt)).toEqual([]);
  // Nothing of the writers' instructions or reviews went to the reviews.
  for(const t of h.db.find<{role:string,instructions:string|null,context:string|null}>('task',{repo,number:6},{cols:['role','instructions','context']}).filter(t=>t.role==='review'))
   expect([t.instructions,t.context]).toEqual([null,null]);
 }finally{await h.stop()}
});

for(const keepRule of [true,false])
test(`replacing the heading and brief ${keepRule?'with':'without'} the rule carries only the new brief`,async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:ruleText}]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a2=await c.next('task.assign');
  await settle(h);
  const shown=a2.instructions;
  const cut=shown.indexOf(keepRule?'## Inherited brief':ruleText);
  expect(cut).toBeGreaterThan(0);
  const replacement='Goal: new brief only.';
  const edited=shown.slice(0,cut)+replacement;
  await h.tool(lead,'task_instruct',{task:a2.task,instructions:edited});
  const writer=h.hub.coord.task(Number(a2.task))!;
  expect(writer.instructions).toBe(edited);
  expect(draftBrief(h.db,writer.draft!).text).toBe(replacement);
  const {a}=await round(h,c,a2,2);
  expect(h.hub.coord.task(Number(a.task))!.instructions).toEndWith(replacement);
  expect(count(a.instructions,ruleText)).toBe(1);
  expect(a.instructions).not.toContain('draft revision 1 asked for changes');
 }finally{await h.stop()}
});

// The rule above the inherited heading and a line of the brief below it are the same text: removing the rule's copy
// leaves the brief's own line, which the next writer still carries once the rule says nothing.
test('removing a rule line above the inherited heading keeps the identical line of the brief below it',async()=>{
 const {h,lead,op,c}=await world();
 try{
  const api='Keep the public API.',inherited=brief+'\n\n'+api;
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:api}]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:inherited});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,changes(1),'','review');
  const a2=await c.next('task.assign');
  await settle(h);
  const shown=h.hub.coord.task(Number(a2.task))!.instructions!;
  expect(count(shown,api)).toBe(2);
  expect(shown.indexOf(api)).toBeLessThan(shown.indexOf('## Inherited brief'));
  const edited=shown.replace(api+'\n\n','');
  expect(count(edited,api)).toBe(1);
  await h.tool(lead,'task_instruct',{task:a2.task,instructions:edited});
  const writer=h.hub.coord.task(Number(a2.task))!;
  expect(writer.instructions).toBe(edited);
  expect(draftBrief(h.db,writer.draft!).text).toBe(inherited);
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix'}]});
  const {review,a:a3}=await round(h,c,a2,2);
  const p3=h.hub.coord.task(Number(a3.task))!.instructions!;
  expect(seen(a3)).toContain(p3);
  expect(p3).toStartWith('## Changes the reviews asked for');
  expect(p3).toContain(`draft revision 2 asked for changes: review (${review})`);
  expect(p3).toEndWith(`## Inherited brief from task ${a2.task}\n\nCurrent work overrides conflicting earlier task instructions. Keep compatible constraints and earlier fixes. Check what remains.\n\n${inherited}`);
  expect(count(p3,api)).toBe(1);
 }finally{await h.stop()}
});

// The lead edits a round writer's instructions as shown, its round's block and all: the block the hub wrote stays with
// that writer, and the draft's next writers carry only the lead's text around it, once, on every later edit too.
for(const gap of ['\n','\n\n','\n  ',' '])test('a replacement that keeps a round writer\'s own block carries the lead\'s edits, not the block, to later rounds (gap: '+JSON.stringify(gap)+')',async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:ruleText}]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a2=await c.next('task.assign');
  await settle(h);
  // The lead sends writer 2's instructions back with a tweak before and after them: writer 2 gets exactly that.
  const shown=h.hub.coord.task(Number(a2.task))!.instructions!;
  expect(shown).toContain('draft revision 1 asked for changes');
  const edited=`First: read the issue again.${gap}${shown}\n\nAlso: tweak.`;
  await h.tool(lead,'task_instruct',{task:a2.task,instructions:edited});
  expect(h.hub.coord.task(Number(a2.task))!.instructions).toBe(edited);
  await c.request('task.done',{task:a2.task,attempt:a2.attempt,output:'Covered negatives.',patch:rev2});
  await settle(h);
  await finish(h,c,'MIN still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  // Writer 3: the brief once with both tweaks, the rule once, revision 2's section only.
  const a3=await c.next('task.assign');
  await settle(h);
  const p3=seen(a3);
  expect(count(p3,'Must not change: CHANGELOG.md')).toBe(1);
  expect(p3).toContain('First: read the issue again.');
  expect(p3).toContain('Also: tweak.');
  expect(count(p3,ruleText)).toBe(1);
  expect(count(p3,'## Changes the reviews asked for')).toBe(1);
  expect(p3).toContain('draft revision 2 asked for changes');
  expect(p3).not.toContain('draft revision 1 asked for changes');
  expect(lateFor(h,a3.task,a3.attempt)).toEqual([]);
  // A later edit of the same kind on writer 3, made twice; then a retry gets what the lead left.
  const shown3=h.hub.coord.task(Number(a3.task))!.instructions!;
  await h.tool(lead,'task_instruct',{task:a3.task,instructions:shown3.replace('Also: tweak.','Also: tweak, and keep the API.')});
  const shown3b=h.hub.coord.task(Number(a3.task))!.instructions!;
  expect(shown3b).toContain('draft revision 2 asked for changes');
  await h.tool(lead,'task_instruct',{task:a3.task,instructions:`${shown3b}\n\nLast: say what you ran.`});
  await c.request('task.yield',{task:a3.task,attempt:a3.attempt,reason:'quota'});
  const r3=await c.next('task.assign');
  expect(r3.task).toBe(a3.task);
  expect(h.hub.coord.task(Number(a3.task))!.instructions).toBe(`${shown3b}\n\nLast: say what you ran.`);
  expect(r3.instructions).toContain(`${shown3b}\n\nLast: say what you ran.`);
  await c.request('task.done',{task:r3.task,attempt:r3.attempt,output:'Covered MIN.',patch:rev2+diff('src/b.ts','x','y')});
  await settle(h);
  await finish(h,c,'MAX still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a4=await c.next('task.assign');
  await settle(h);
  const p4=seen(a4);
  expect(count(p4,'Must not change: CHANGELOG.md')).toBe(1);
  expect(count(p4,'## Inherited brief')).toBe(1);
  expect(p4).toContain('First: read the issue again.');
  expect(p4).toContain('Also: tweak, and keep the API.');
  expect(p4).toContain('Last: say what you ran.');
  expect(count(p4,ruleText)).toBe(1);
  expect(count(p4,'## Changes the reviews asked for')).toBe(1);
  expect(p4).toContain('draft revision 3 asked for changes');
  expect(p4).not.toContain('draft revision 2 asked for changes');
  expect(p4).not.toContain('MIN still overflows.');
  // A replacement without the block is all of the brief, as before.
  await h.tool(lead,'task_instruct',{task:a4.task,instructions:'Goal: only this.'});
  // What the draft's next writer would carry: that text alone (no further round: the rounds are used up).
  const t4=h.hub.coord.task(Number(a4.task))!;
  expect(draftBrief(h.db,t4.draft!).text).toBe('Goal: only this.');
 }finally{await h.stop()}
});

test('a draft.conflict writer starts with its round before the inherited brief and addition; a retry gets the same',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  const a1=await c.next('task.assign');
  await h.tool(lead,'task_instruct',{task:a1.task,instructions:'Also: keep the public API as it is.',append:true});
  await c.request('task.done',{task:a1.task,attempt:a1.attempt,output:'Bounded the input.',patch:rev1});
  await settle(h);
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  const base=gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  gh.items.get(repo)!.push({number:50,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
  await h.webhook('pull_request',gh.payload('closed',repo,50));
  await settle(h);
  const a2=await c.next('task.assign');
  await settle(h);
  expect(a2.ref).toBe(base);
  const p2=seen(a2);
  expect(p2).toContain('Must not change: CHANGELOG.md');
  expect(p2).toContain('Also: keep the public API as it is.');
  expect(p2).toContain('## Bring the draft up to its base');
  expect(p2).toContain('- src/a.ts: both changed the same lines');
  // Only bringing it up to its base: no review is its context.
  expect(p2).not.toContain('## Changes the reviews asked for');
  expect(a2.context).toBeUndefined();
  expect(lateFor(h,a2.task,a2.attempt)).toEqual([]);
  await c.request('task.yield',{task:a2.task,attempt:a2.attempt,reason:'quota'});
  const r2=await c.next('task.assign');
  expect(r2.instructions).toBe(a2.instructions);
  expectRetry(p2,a2.attempt,r2);
  expect(lateFor(h,r2.task,r2.attempt)).toEqual([]);
  const rev=h.hub.coord.task(Number(r2.task))!;
  expect(rev.instructions!).toStartWith('## Bring the draft up to its base');
  expect(draftBrief(h.db,rev.draft!).text).toBe(brief+'\n\nAlso: keep the public API as it is.');
 }finally{await h.stop()}
});

test('a round whose brief and round section would not fit is not opened: the lead is told, nothing is cut',async()=>{
 const {h,lead,c}=await world();
 try{
  // The review fits with the raw brief. Its generated framing must fit too.
  const long=brief.padEnd(16150,'x');
  expect(Buffer.byteLength(long)).toBeLessThan(16*1024);
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:long});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  expect(h.hub.coord.liveTasks(repo,6).filter(t=>t.role==='fix')).toEqual([]);
  const said=events(h,'room.message').filter(m=>m.subject===itemRoom(repo,6)&&m.about==='round-brief');
  expect(said).toHaveLength(1);
  expect(said[0].mentions).toEqual(['lead']);
  expect(said[0].text).toContain('would be');
  // Told once, however often the pipeline looks again.
  await h.hub.pipeline.advance(h.hub.drafts.live(repo,6)!.id);
  await settle(h);
  expect(events(h,'room.message').filter(m=>m.about==='round-brief')).toHaveLength(1);
 }finally{await h.stop()}
});

// A hub upgraded while a draft is in its rounds (#150): the writers opened before it have no brief, and hold what the
// old hub gave them, the rule's text then the round's section, set by the rule and the hub (task.instructed, by), with
// whatever the lead gave them since. legacy rewrites a writer to that, as an older hub persisted it.
const legacy=(h:StartedHub,task:string|number,given:Record<string,any>[])=>{
 const id=Number(task);
 h.db.delete('event',{type:'task.instructed',subject:String(id)});
 for(const g of given)h.db.insert('event',{ts:Date.now(),type:'task.instructed',subject:String(id),data:JSON.stringify({length:Buffer.byteLength(g.instructions),...g}),public:0});
 h.db.update('task',{id},{instructions:given.at(-1)?.instructions||null,brief:null});
};
const ruleBy={token:'rule draft-changes',scope:'lead'},hubBy={token:'hub',scope:'hub'},leadBy={token:'morsel',scope:'lead'};
// The old hub's round writer: the rule's text replaced what it opened with, the hub added the round's section.
const oldRound=(h:StartedHub,task:string|number,section:string,more:Record<string,any>[]=[])=>legacy(h,task,[
 {instructions:ruleText,append:false,by:ruleBy},{instructions:`${ruleText}\n\n${section}`,append:true,added:section,by:hubBy},...more]);
const sectionOf=(h:StartedHub,task:string|number)=>{const i=h.hub.coord.task(Number(task))!.instructions!;return i.split('\n\n## Inherited brief')[0]!.split('\n\n'+ruleText)[0]!};

test('after an upgrade mid-chain, the next writer carries the lead\'s brief from before it, not the old rounds\' sections or rule text',async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:ruleText}]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  // Writers 2 and 3 as an older hub left them (two legacy rounds), each in flight at the upgrade.
  const a2=await c.next('task.assign');
  await settle(h);
  oldRound(h,a2.task,sectionOf(h,a2.task));
  await c.request('task.done',{task:a2.task,attempt:a2.attempt,output:'Covered negatives.',patch:rev2});
  await settle(h);
  await finish(h,c,'MIN still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a3=await c.next('task.assign');
  await settle(h);
  oldRound(h,a3.task,sectionOf(h,a3.task));
  expect(h.hub.coord.task(Number(a3.task))!.instructions).not.toContain('Must not change');
  const rev3=rev2+diff('src/b.ts','x','y');
  await c.request('task.done',{task:a3.task,attempt:a3.attempt,output:'Covered MIN.',patch:rev3});
  await settle(h);
  await finish(h,c,'MAX still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  // Writer 4, the first after the upgrade: writer 1's brief, the rule once, revision 3's section only, nothing after.
  const a4=await c.next('task.assign');
  await settle(h);
  const p4=seen(a4);
  expect(p4).toContain('Must not change: CHANGELOG.md (release preparation owns it).');
  expect(count(p4,ruleText)).toBe(1);
  expect(count(p4,'## Changes the reviews asked for')).toBe(1);
  expect(p4).toContain('draft revision 3 asked for changes');
  expect(p4).not.toContain('draft revision 1 asked for changes');
  expect(p4).not.toContain('draft revision 2 asked for changes');
  expect(p4).toContain('MAX still overflows.');
  expect(p4).not.toContain('MIN still overflows.');
  expect(lateFor(h,a4.task,a4.attempt)).toEqual([]);
  // Nothing was unattributed: the lead is not told.
  expect(events(h,'room.message').filter(m=>m.about==='round-brief-unattributed')).toEqual([]);
  // A retry: the same.
  await c.request('task.yield',{task:a4.task,attempt:a4.attempt,reason:'quota'});
  const r4=await c.next('task.assign');
  expect(r4.instructions).toBe(a4.instructions);
  expect(r4.context).toEqual(a4.context);
  expectRetry(p4,a4.attempt,r4);
  expect(lateFor(h,r4.task,r4.attempt)).toEqual([]);
 }finally{await h.stop()}
});

test('after an upgrade, the lead\'s replacement and addition on an old round writer, before and after the upgrade, are what the next writer carries',async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:ruleText}]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a2=await c.next('task.assign');
  await settle(h);
  // Before the upgrade the lead replaced writer 2's whole instructions (keeping the round's section in them), then added to them.
  const section=sectionOf(h,a2.task),replaced=`Goal: bound the input. Must not change: CHANGELOG.md or HUB.md.\n\n${section}`;
  oldRound(h,a2.task,section,[{instructions:replaced,append:false,by:leadBy}]);
  // After it the lead adds to them again (task_instruct with append, as the hub does now).
  await h.tool(lead,'task_instruct',{task:a2.task,instructions:'Also: keep the public API as it is.',append:true});
  await c.request('task.done',{task:a2.task,attempt:a2.attempt,output:'Covered negatives.',patch:rev2});
  await settle(h);
  await finish(h,c,'MIN still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a3=await c.next('task.assign');
  await settle(h);
  const p3=seen(a3);
  // The replacement is all of the brief (with what the lead kept in it), the addition added; the rule once, never writer 1's text.
  expect(p3).toContain('Must not change: CHANGELOG.md or HUB.md.');
  expect(p3).not.toContain('Done when: bun test passes.');
  expect(p3).toContain('Also: keep the public API as it is.');
  expect(count(p3,ruleText)).toBe(1);
  expect(p3).toContain('draft revision 2 asked for changes');
  expect(lateFor(h,a3.task,a3.attempt)).toEqual([]);
  expect(events(h,'room.message').filter(m=>m.about==='round-brief-unattributed')).toEqual([]);
 }finally{await h.stop()}
});

test('after an upgrade, an old conflict round\'s section is not carried; the next writer gets the lead\'s brief',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  gh.items.get(repo)!.push({number:50,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
  await h.webhook('pull_request',gh.payload('closed',repo,50));
  await settle(h);
  // The conflict round's writer as an older hub left it: no rule text, the hub's section only.
  const a2=await c.next('task.assign');
  await settle(h);
  const section=sectionOf(h,a2.task);
  expect(section.startsWith('## Bring the draft up to its base')).toBe(true);
  legacy(h,a2.task,[{instructions:section,append:false,by:hubBy}]);
  await c.request('task.done',{task:a2.task,attempt:a2.attempt,output:'Resolved.',patch:'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=3;\n+export const a=4;\n'});
  await settle(h);
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a3=await c.next('task.assign');
  await settle(h);
  const p3=seen(a3);
  expect(p3).toContain('Must not change: CHANGELOG.md');
  expect(p3).not.toContain('## Bring the draft up to its base');
  expect(count(p3,'## Changes the reviews asked for')).toBe(1);
  expect(lateFor(h,a3.task,a3.attempt)).toEqual([]);
  await c.request('task.yield',{task:a3.task,attempt:a3.attempt,reason:'quota'});
  const r3=await c.next('task.assign');
  expect(r3.instructions).toBe(a3.instructions);
  expectRetry(p3,a3.attempt,r3);
 }finally{await h.stop()}
});

test('after an upgrade, an old round writer\'s instructions the events do not account for are not carried, nor cut: the lead is told once',async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:ruleText}]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a2=await c.next('task.assign');
  await settle(h);
  // Writer 2 opened with instructions carried from a superseded task (whose they were, nothing says), then the round.
  const section=sectionOf(h,a2.task),carried='Unattributed: something private about the input.';
  legacy(h,a2.task,[{instructions:carried,append:false,from:'1'},{instructions:ruleText,append:false,by:ruleBy},
   {instructions:`${ruleText}\n\n${section}`,append:true,added:section,by:hubBy}]);
  // and its row holds what no event gave it.
  h.db.update('task',{id:Number(a2.task)},{instructions:`${ruleText}\n\n${section}\n\nEdited out of band.`});
  await c.request('task.done',{task:a2.task,attempt:a2.attempt,output:'Covered negatives.',patch:rev2});
  await settle(h);
  await finish(h,c,'MIN still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a3=await c.next('task.assign');
  await settle(h);
  const p3=seen(a3);
  // The brief before it, attributed; none of writer 2's own text, its round or its rule text.
  expect(p3).toContain('Must not change: CHANGELOG.md (release preparation owns it).');
  expect(p3).not.toContain(carried);
  expect(p3).not.toContain('Edited out of band.');
  expect(p3).not.toContain('draft revision 1 asked for changes');
  expect(count(p3,ruleText)).toBe(1);
  expect(lateFor(h,a3.task,a3.attempt)).toEqual([]);
  // Writer 2 keeps its text; the lead is told which task, without its text, once.
  expect(h.hub.coord.task(Number(a2.task))!.instructions).toContain('Edited out of band.');
  const said=events(h,'room.message').filter(m=>m.about==='round-brief-unattributed');
  expect(said).toHaveLength(1);
  expect(said[0].subject).toBe(itemRoom(repo,6));
  expect(said[0].mentions).toEqual(['lead']);
  expect(said[0].text).toContain(`task ${a2.task}`);
  expect(said[0].text).not.toContain(carried);
  await h.hub.pipeline.advance(h.hub.drafts.live(repo,6)!.id);
  await settle(h);
  expect(events(h,'room.message').filter(m=>m.about==='round-brief-unattributed')).toHaveLength(1);
 }finally{await h.stop()}
});

// A writer the lead gives between automatic rounds (item_give, draft_round) opens with the draft's brief as well,
// unless the lead's instructions replace it; what a pull request's round adds is its round, never carried on.
for(const old of [false,true])test(`a writer the lead gives with only context between automatic rounds starts with the draft's brief, and the next round carries it${old?'; also one an older hub opened':''}`,async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:ruleText}]});
  await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  const r1=await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  expect(h.hub.coord.liveTasks(repo,6).filter(t=>t.role==='fix')).toEqual([]);
  // The lead gives the round by hand, with the review as context and no instructions.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'The review of revision 1 asked for changes.',context:[{task:Number(r1.task)}]});
  const a2=await c.next('task.assign');
  await settle(h);
  expect(h.hub.coord.task(Number(a2.task))!.instructions).toBe(brief);
  const p2=seen(a2);
  expect(p2).toContain('Negative input still overflows.');
  expect(lateFor(h,a2.task,a2.attempt)).toEqual([]);
  // As an older hub opened it: given nothing, no brief kept.
  if(old)legacy(h,a2.task,[]);
  await c.request('task.done',{task:a2.task,attempt:a2.attempt,output:'Covered negatives.',patch:rev2});
  await settle(h);
  await h.tool(op,'project_set',{repo,rules:{'draft-changes':'on'}});
  await finish(h,c,'MIN still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  // The automatic round after it: the brief, the rule once, revision 2's section and review only.
  const a3=await c.next('task.assign');
  await settle(h);
  const p3=seen(a3);
  expect(p3).toContain('Must not change: CHANGELOG.md (release preparation owns it).');
  expect(count(p3,ruleText)).toBe(1);
  expect(count(p3,'## Changes the reviews asked for')).toBe(1);
  expect(p3).toContain('draft revision 2 asked for changes');
  expect(p3).toContain('MIN still overflows.');
  expect(p3).not.toContain('Negative input still overflows.');
  expect(lateFor(h,a3.task,a3.attempt)).toEqual([]);
  expect(events(h,'room.message').filter(m=>m.about==='round-brief-unattributed')).toEqual([]);
  await c.request('task.yield',{task:a3.task,attempt:a3.attempt,reason:'quota'});
  const r3=await c.next('task.assign');
  expect(r3.instructions).toBe(a3.instructions);
  expectRetry(p3,a3.attempt,r3);
 }finally{await h.stop()}
});

test('instructions the lead gives with a writer between rounds replace the draft\'s brief, and a blank task_instruct clears it for later rounds',async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:ruleText}]});
  await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  const r1=await finish(h,c,'Negative input still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const replaced='Goal: cover negatives. Must not change: CHANGELOG.md or HUB.md.';
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'The review of revision 1 asked for changes.',instructions:replaced,context:[{task:Number(r1.task)}]});
  const a2=await c.next('task.assign');
  await settle(h);
  expect(h.hub.coord.task(Number(a2.task))!.instructions).toBe(replaced);
  expect(lateFor(h,a2.task,a2.attempt)).toEqual([]);
  await c.request('task.done',{task:a2.task,attempt:a2.attempt,output:'Covered negatives.',patch:rev2});
  await settle(h);
  await h.tool(op,'project_set',{repo,rules:{'draft-changes':'on'}});
  await finish(h,c,'MIN still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a3=await c.next('task.assign');
  await settle(h);
  const p3=seen(a3);
  expect(p3).toContain(replaced);
  expect(p3).not.toContain('Done when: bun test passes.');
  expect(count(p3,ruleText)).toBe(1);
  expect(lateFor(h,a3.task,a3.attempt)).toEqual([]);
  // The lead clears writer 3's instructions: the next round carries no brief, only its own.
  await h.tool(lead,'task_instruct',{task:a3.task,instructions:''});
  await c.request('task.done',{task:a3.task,attempt:a3.attempt,output:'Covered MIN.',patch:rev2+diff('src/b.ts','x','y')});
  await settle(h);
  await finish(h,c,'MAX still overflows.\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const a4=await c.next('task.assign');
  await settle(h);
  expect(a4.instructions).toStartWith('## Changes the reviews asked for');
  expect(a4.instructions).toContain(ruleText);
  expect(a4.instructions).not.toContain('## Inherited brief');
  expect(seen(a4)).not.toContain('Must not change');
  expect(seen(a4)).toContain('draft revision 3 asked for changes');
 }finally{await h.stop()}
});

for(const old of [false,true])test(`a round the lead gives on the draft's pull request (draft_round) starts with the brief; the automatic conflict round after it carries the brief, not its findings${old?'; also one an older hub opened':''}`,async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash on empty input.',instructions:brief});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(key)!,headRef:pull.head}});
  await h.webhook('pull_request',gh.payload('opened',repo,pull.number));
  await settle(h);
  gh.threads.set(`${repo}#${pull.number}`,[{id:'T_a',isResolved:false,isOutdated:false,path:'src/a.ts',line:1,
   comments:[{databaseId:21,body:'Clamp it to zero.',url:`https://github.com/${repo}/pull/${pull.number}#discussion_r21`,author:{login:'carol',__typename:'User'}}]}]);
  const r=await h.tool(lead,'draft_round',{repo,number:pull.number,from:'review',why:'Carol asked.'});
  const a2=await c.next('task.assign');
  await settle(h);
  expect(String(a2.task)).toBe(String(r.task));
  const p2=seen(a2);
  expect(p2).toContain('Must not change: CHANGELOG.md (release preparation owns it).');
  expect(p2).toContain('Clamp it to zero.');
  expect(a2.instructions.indexOf('Must not change')).toBeLessThan(a2.instructions.indexOf('Clamp it to zero.'));
  expect(lateFor(h,a2.task,a2.attempt)).toEqual([]);
  await c.request('task.yield',{task:a2.task,attempt:a2.attempt,reason:'quota'});
  const r2=await c.next('task.assign');
  expect(r2.instructions).toBe(a2.instructions);
  // As an older hub opened it: no brief, its findings given under the lead's name (pull-rounds.ts, attach).
  const findings=h.hub.coord.task(Number(a2.task))!.instructions!.slice(brief.length+2);
  if(old)legacy(h,a2.task,[{instructions:findings,append:false,by:leadBy}]);
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await c.request('task.done',{task:r2.task,attempt:r2.attempt,output:'Clamped.',patch:rev2});
  await settle(h);
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  // Revision 2, not published yet, conflicts with a newer main: the automatic round brings the draft up to it.
  gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  h.hub.store.write(emit=>{emit('pr.status',`${repo}#${pull.number}`,{repo,number:pull.number,kinetic:true,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false)});
  await settle(h);
  const a3=await c.next('task.assign');
  await settle(h);
  expect(h.hub.coord.task(Number(a3.task))!.why).toBe('rule draft-conflict on draft.conflict (revision 2)');
  const p3=seen(a3);
  expect(p3).toContain('Must not change: CHANGELOG.md (release preparation owns it).');
  expect(p3).toContain('## Bring the draft up to its base');
  expect(p3).not.toContain('Clamp it to zero.');
  expect(p3).not.toContain('Changes the reviews asked for');
  expect(lateFor(h,a3.task,a3.attempt)).toEqual([]);
  expect(events(h,'room.message').filter(m=>m.about==='round-brief-unattributed')).toEqual([]);
 }finally{await h.stop()}
});

// The evidence a brief refers to (#291): what the lead or a person last selected for the draft's writers goes with the
// brief to every automatic round, as it was saved, after the reviews the round is about.
const evidence=(h:StartedHub,output:string,o:Record<string,unknown>={})=>
 h.db.insert('task',{repo,number:7,role:'triage',state:'done',title:'Cases to cover',created_at:1,kind:'issue',ref:'main',output,...o}).id;
const refsOf=(h:StartedHub,task:string|number)=>(JSON.parse(h.hub.coord.task(Number(task))!.context??'[]') as {ref:string}[]).map(e=>e.ref);
const changes=(n:number)=>`Finding of review ${n}.\nRAN: bun test (1 failing)\nVERDICT: changes`;
const next=(n:number)=>rev1+diff(`src/n${n}.ts`,'x',String(n));
// main changes what the draft changes: its revision no longer merges.
async function moveBase(gh:ReturnType<typeof fakeGitHub>,h:StartedHub){
 gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
 gh.items.get(repo)!.push({number:50,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
 await h.webhook('pull_request',gh.payload('closed',repo,50));
 await settle(h);
}
// The draft's writer finishes, the review asks for changes, and the next writer is assigned.
async function round(h:StartedHub,c:BusClient,writer:any,n:number){
 await c.request('task.done',{task:writer.task,attempt:writer.attempt,output:`Made ${n}.`,patch:next(n)});
 await settle(h);
 const review=await finish(h,c,changes(n),'','review');
 const a=await c.next('task.assign');
 await settle(h);
 expect(a.role.name).toBe('fix');
 return {review:`task ${review.task}`,a};
}

for(const kind of ['conflict','mixed','changes'] as const)for(const context of [true,false])
test(`a ${kind} round's writer has the evidence the lead selected, on its first assignment and on a retry${context?'':', on a node without context'}`,async()=>{
 let {gh,h,lead,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  await c.request('ready',{agents:1,projects:'all',drafts:true,context});
  const base=gh.refs.get(`${repo} main`)!;
  const long=`Goal: cover the cases of the attached triage at ${base}.
${'界'.repeat(4000)}
Must not change the API.`;
  const source=evidence(h,`Case A: empty input at ${base}.`);
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:long,scope:'partial',context:[{task:source,note:'the cases'}]});
  const a1=await c.next('task.assign');
  await c.request('task.done',{task:a1.task,attempt:a1.attempt,output:'Bounded.',patch:rev1});
  await settle(h);
  // The source is gone: the saved excerpt is what is carried.
  h.db.delete('task',{id:source});
  if(kind==='mixed')await moveBase(gh,h);
  const review=await finish(h,c,kind==='conflict'?'Fine.\nRAN: bun test\nVERDICT: approve':changes(1),'','review');
  if(kind==='conflict')await moveBase(gh,h);
  const a2=await c.next('task.assign');
  await settle(h);
  expect(refsOf(h,a2.task)).toEqual([...kind==='conflict'?[]:[`task ${review.task}`],`task ${source}`]);
  const p=seen(a2);
  expect(p.includes('## Bring the draft up to its base')).toBe(kind!=='changes');
  expect(p.includes('## Changes the reviews asked for')).toBe(kind!=='conflict');
  expect(review.ref).toBe(base);
  expect(a2.ref).toBe(gh.refs.get(`${repo} main`));
  expect(Buffer.byteLength(a2.instructions)).toBeLessThanOrEqual(16*1024);
  expect(p).toContain('Scope: partial. This task');
  expect(p).toContain(long);
  const heading=`## Inherited brief from task ${a1.task}`;
  expect(p).toContain(heading);
  const current=p.slice(0,p.indexOf(heading));
  expect(p.slice(p.indexOf(heading),p.indexOf(long))).toContain('Keep compatible constraints and earlier fixes');
  if(kind!=='changes'){
   expect(a2.ref).not.toBe(base);
   expect(current).toContain(`at ${a2.ref} with draft revision 1`);
   expect(current).toContain('- src/a.ts: both changed the same lines');
   expect(p.indexOf(a2.ref)).toBeLessThan(p.indexOf(base));
   expect(current.includes('Change nothing else')).toBe(kind==='conflict');
  }
  if(kind==='mixed')expect(current).toContain(`The reviews were on ${base}. Address their findings on the current checkout at ${a2.ref}.`);
  if(kind!=='conflict'){
   expect(current).toContain(`draft revision 1 asked for changes: review (task ${review.task})`);
   expect(current).toContain('Read full findings; fix or explain each');
  }
  expect(count(p,`### task ${source}: Cases to cover`)).toBe(1);
  expect(p).toContain('Why it matters: the cases');
  expect(p).toContain(`> Case A: empty input at ${base}.`);
  if(kind!=='conflict'){
   expect(p).toContain('> Finding of review 1.');
   expect(p.indexOf('> Finding of review 1.')).toBeLessThan(p.indexOf('> Case A'));
  }
  expect(lateFor(h,a2.task,a2.attempt)).toEqual([]);
  // Leave the retry queued until the hub starts again on the same database.
  await c.request('ready',{agents:0,projects:'all',drafts:true,context});
  await c.request('task.yield',{task:a2.task,attempt:a2.attempt,reason:'quota'});
  await c.close();
  await h.stop();
  h=await startHub({fake:gh,db:h.db,operators:['boss'],catalog:true,rules:true,autopublish:true});
  await h.hub.start();
  c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',drafts:true,context});
  const r2=await c.next('task.assign');
  // A room event may arrive during restart. Compare both prompts with the same journal.
  expectRetry(seen({...a2,journal:r2.journal}),a2.attempt,r2);
  expect(lateFor(h,r2.task,r2.attempt)).toEqual([]);
  if(kind!=='changes'){
   const restriction='This refresh only: edit CHANGELOG.md only.';
   await h.tool(lead,'task_instruct',{task:r2.task,instructions:restriction+'\n\n'+long});
   await c.request('task.done',{task:r2.task,attempt:r2.attempt,output:'Resolved.',patch:diff('src/a.ts','export const a=3;','export const a=4;')});
   await settle(h);
   const rejected=await finish(h,c,'Fix the harness.\nRAN: bun test\nVERDICT: changes','','review');
   const later=seen(await c.next('task.assign'));
   expect(later).toContain(restriction+'\n\n'+long);
   const before=later.slice(0,later.indexOf(restriction));
   expect(before).toContain(`draft revision 2 asked for changes: review (task ${rejected.task})`);
   expect(later).toContain('> Fix the harness.');
   expect(later).not.toContain('Change nothing else');
   expect(later).not.toContain('Finding of review 1.');
   expect(before).toContain('Current work overrides conflicting earlier task instructions');
   expect(before).toContain('Keep compatible constraints and earlier fixes');
   return;
  }
  // Successive rounds: the current review, never an older one, and the same evidence once.
  const {review:second,a:a3}=await round(h,c,r2,2);
  expect(refsOf(h,a3.task)).toEqual([second,`task ${source}`]);
  const later=seen(a3);
  expect(later).not.toContain('Finding of review 1.');
  expect(count(later,'## Inherited brief')).toBe(1);
  expect(count(later,'## Changes the reviews asked for')).toBe(1);
  expect(later).toContain(long);
  expect(later.slice(0,later.indexOf(long))).toContain(`draft revision 2 asked for changes: review (${second})`);
  expect(later).toContain('> Finding of review 2.');
  expect(later).toContain('> Case A');
  expect(later.indexOf('> Finding of review 2.')).toBeLessThan(later.indexOf('> Case A'));
 }finally{await h.stop()}
});

test('a replacement on a round\'s writer is what later rounds carry, without reviews the draft has moved past; a scope alone and what the hub or a rule attached select nothing',async()=>{
 const {h,lead,c}=await world();
 try{
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  const one=evidence(h,'First.'),two=evidence(h,'Second.'),three=evidence(h,'Third.');
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:brief,context:[{task:one}]});
  const {review:r1,a:a2}=await round(h,c,await c.next('task.assign'),1);
  expect(refsOf(h,a2.task)).toEqual([r1,`task ${one}`]);
  // The lead replaces it: the review of revision 1, another source, and the same one twice. A triage and a review of
  // the draft's pull request, both from before revision 2, are told apart.
  const d=h.hub.drafts.live(repo,6)!;
  const triage=evidence(h,'Triaged again.',{number:6,draft:d.id,draft_rev:1}),pull=evidence(h,'Pull request finding.',{number:60,kind:'pr',role:'review',ref:'c'.repeat(40)});
  h.db.update('draft',{id:d.id},{pull_url:`https://github.com/${repo}/pull/60`});
  await h.tool(lead,'task_instruct',{task:a2.task,context:[{task:Number(r1.slice(5))},{task:two},{task:two,note:'again'},{task:triage},{task:pull}]});
  // After it, a scope alone, and context attached under the hub's and a rule's names.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Only a part.',scope:'partial'});
  const other=(JSON.parse(h.hub.coord.task(Number(a2.task))!.context!) as any[]).map(e=>({...e,ref:`task ${three}`})).slice(0,1);
  for(const by of [{token:'hub',scope:'hub'},{token:'rule draft-changes',scope:'lead'}])h.hub.coord.setContext(Number(a2.task),other,undefined,by);
  const {review:r2,a:a3}=await round(h,c,a2,2);
  expect(refsOf(h,a3.task)).toEqual([r2,`task ${two}`,`task ${triage}`]);
  expect(seen(a3)).not.toMatch(/Finding of review 1|First\.|Third\.|Pull request finding/);
  // Cleared on that writer, then a scope given alone: later rounds have only their own reviews.
  await h.tool(lead,'task_instruct',{task:a3.task,context:[]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'All of it.',scope:'fix'});
  const {review:r3,a:a4}=await round(h,c,a3,3);
  expect(refsOf(h,a4.task)).toEqual([r3]);
 }finally{await h.stop()}
});

// With the limit of a working agent's note (#293): a call refused for it selects and clears nothing.
test('a refused mixed update of a working writer leaves the brief and evidence later rounds carry; an accepted one is sent and carried',async()=>{
 const {h,lead,c}=await world();
 try{
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  const one=evidence(h,'First.'),two=evidence(h,'Second.');
  const big=Array.from({length:10},(_,i)=>({task:evidence(h,`Long ${i}. ${'界'.repeat(500)}`),note:'n'.repeat(400)}));
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:brief,context:[{task:one}]});
  const {a:a2}=await round(h,c,await c.next('task.assign'),1);
  const draft=h.hub.drafts.live(repo,6)!.id;
  const instruct=(task:string,a:Record<string,unknown>)=>h.tool(lead,'task_instruct',{task,...a});
  const giveIt=(a:Record<string,unknown>)=>h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'By hand.',...a});
  const carried=()=>[draftBrief(h.db,draft).text,draftEvidence(h.db,draft).context.map(e=>e.ref)];
  const refused=async(task:string,calls:(()=>Promise<unknown>)[])=>{
   const state=()=>JSON.stringify([h.hub.coord.task(Number(task)),h.db.num('(max (at $event \'seq))'),carried()]),was=state();
   for(const call of calls){
    await expect(call()).rejects.toThrow('Nothing was changed');
    expect(state()).toBe(was);
   }
  };
  const long='b'.repeat(16_384);
  await refused(a2.task,[
   ()=>instruct(a2.task,{requires:['rust'],instructions:'Another brief.',context:big}),
   ()=>giveIt({priority:9,requires:['rust'],instructions:'Another brief.',context:big,scope:'partial'}),
   ()=>instruct(a2.task,{instructions:long,context:[]}),
   ()=>giveIt({instructions:long,context:[]})]);
  expect(carried()).toEqual([brief,[`task ${one}`]]);
  expect(c.seen('room.message')).toEqual([]);
  // Both parts fit: told at once, and what the next round carries.
  expect(await instruct(a2.task,{instructions:'Second brief.',context:[{task:two}]})).toMatchObject({delivered:true});
  expect((await c.next('room.message')).text).toEndWith('Second brief.');
  expect((await c.next('room.message')).text).toContain(`### task ${two}: `);
  const {review:r2,a:a3}=await round(h,c,a2,2);
  expect(refsOf(h,a3.task)).toEqual([r2,`task ${two}`]);
  expect(carried()).toEqual(['Second brief.',[`task ${two}`]]);
  await refused(a3.task,[()=>instruct(a3.task,{instructions:long,context:[]}),()=>giveIt({instructions:long,context:[]})]);
  // Cleared by item_give with other instructions: later rounds have only their own review.
  expect((await giveIt({instructions:'Third brief.',context:[]})).instructions).toEqual({task:a3.task,delivered:true});
  const {review:r3,a:a4}=await round(h,c,a3,3);
  expect(refsOf(h,a4.task)).toEqual([r3]);
  expect(carried()).toEqual(['Third brief.',[]]);
 }finally{await h.stop()}
});

// A writer the lead gives by hand between two rounds. An older hub recorded [] as it did no context at all.
for(const [name,args,kept,old] of [
 ['no context keeps the evidence',{},true,false],
 ['a scope alone keeps the evidence',{scope:'partial'},true,false],
 ['an empty context clears it',{context:[]},false,false],
 ['an empty context with a scope clears it',{context:[],scope:'partial'},false,false],
 ['another brief without context ends it',{instructions:brief},false,false],
 ['on an older hub, no context recorded: not carried, and the lead is told',{context:[]},false,true],
 ['on an older hub, a scope recorded: not carried, and the lead is told',{scope:'partial'},false,true],
] as const)test(`item_give between rounds: ${name}`,async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
  const source=evidence(h,'Private case.');
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:brief,context:[{task:source,note:'private note'}]});
  await finish(h,c,'Bounded.',rev1,'fix');
  await finish(h,c,changes(1),'','review');
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'By hand.',...args});
  const a2=await c.next('task.assign');
  if(old)oldEvents(h);
  await h.tool(op,'project_set',{repo,rules:{'draft-changes':'on'}});
  const {review,a:a3}=await round(h,c,a2,2);
  expect(refsOf(h,a3.task)).toEqual([review,...kept?[`task ${source}`]:[]]);
  const said=events(h,'room.message').filter(m=>m.about==='round-evidence-unclear');
  expect(said).toHaveLength(old?1:0);
  if(!old)return;
  expect(said[0]).toMatchObject({mentions:['lead'],revision:2});
  expect(said[0].text).toContain(`task ${a2.task} cleared it`);
  expect(said[0].text).not.toMatch(/private/i);
 }finally{await h.stop()}
});

// A writer replaced before the draft's first revision, as main moved on (#302): with its brief, the new one keeps the
// evidence last selected and the scope last given, each unless given again. The same gives on an unmoved base (one task,
// updated) are the measure.
async function first(o:{context?:boolean,autopublish?:boolean}={}){
 const w=await world(),{gh,h,lead,op,c}=w;
 if(!o.autopublish)await h.tool(op,'project_set',{repo,autopublish:'off'});
 await c.request('ready',{agents:1,projects:'all',drafts:true,context:o.context!==false});
 let moves=0;
 const giveIt=(a:Record<string,unknown>)=>h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',...a});
 return {...w,giveIt,
  // Another give while writer a runs: main moved on meanwhile (its replacement, assigned), or not (a itself).
  async again(a:any,args:Record<string,unknown>,moved=true){
   if(moved)gh.push(repo,'main',{[`docs/n${++moves}.md`]:`${moves}\n`});
   const r=await giveIt(args);
   expect(r.task===a.task).toBe(!moved);
   if(!moved)return a;
   expect(h.hub.coord.task(Number(a.task))!.state).toBe('superseded');
   await c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'paused'}).catch(()=>{});
   const b=await c.next('task.assign');
   expect(b.task).toBe(r.task);
   expect(lateFor(h,b.task,b.attempt)).toEqual([]);
   return b;
  }};
}
for(const context of [true,false])
test(`writers replaced twice as main moves on keep the selected evidence and scope, on a retry and in the next round${context?'':', on a node without context'}`,async()=>{
 const {h,lead,c,giveIt,again}=await first({context});
 try{
  const one=evidence(h,'Case A: empty input.'),two=evidence(h,'Case B.'),attached=evidence(h,'Hub finding.');
  await giveIt({instructions:brief,scope:'partial',context:[{task:two}]});
  const a1=await c.next('task.assign');
  await h.tool(lead,'task_instruct',{task:a1.task,context:[{task:one,note:'the cases'}]});
  const saved=h.hub.coord.task(Number(a1.task))!.context;
  // The hub and a rule attach something after the selection, which is not one.
  const hubs=(JSON.parse(saved!) as any[]).flatMap(e=>[{...e,ref:`task ${attached}`,text:'Hub finding.'},e]);
  for(const by of [{token:'hub',scope:'hub'},{token:'rule draft-changes',scope:'lead'}])h.hub.coord.setContext(Number(a1.task),hubs,undefined,by);
  // The source is gone: the saved excerpt is what is carried.
  h.db.delete('task',{id:one});
  const kept=(a:any,by:string,text:string)=>{
   expect(h.hub.coord.task(Number(a.task))).toMatchObject({context:saved,scope_given:'partial',instructions:text});
   if(context)expect(a).toMatchObject({context:JSON.parse(saved!),scope:'partial'});
   const p=seen(a);
   expect(p).toContain(text);
   expect(count(p,`### task ${one}: Cases to cover`)).toBe(1);
   expect(p).toContain('Why it matters: the cases');
   expect(p).toContain('> Case A: empty input.');
   expect(p).not.toMatch(/Hub finding|Case B/);
   expect(events(h,'task.context').filter(e=>e.subject===String(a.task))).toMatchObject([{context:JSON.parse(saved!),scope:'partial',selected:true,from:by}]);
  };
  const a2=await again(a1,{why:'Main moved on.',requires:[]});
  kept(a2,a1.task,brief);
  const a3=await again(a2,{instructions:'Goal: bound it at the new base.'});
  kept(a3,a2.task,'Goal: bound it at the new base.');
  await c.request('task.yield',{task:a3.task,attempt:a3.attempt,reason:'quota'});
  const retry=await c.next('task.assign');
  expect(retry).toMatchObject({task:a3.task,attempt:a3.attempt+1});
  kept(retry,a2.task,'Goal: bound it at the new base.');
  // The next automatic rounds: their own review, then the same selection.
  const {review:r1,a:a4}=await round(h,c,retry,1);
  expect(refsOf(h,a4.task)).toEqual([r1,`task ${one}`]);
  expect(JSON.parse(h.hub.coord.task(Number(a4.task))!.context!)[1]).toEqual(JSON.parse(saved!)[0]);
  const {review:r2,a:a5}=await round(h,c,a4,2);
  expect(refsOf(h,a5.task)).toEqual([r2,`task ${one}`]);
  expect(seen(a5)).not.toMatch(/Finding of review 1|Hub finding/);
 }finally{await h.stop()}
});

// before: given to the running writer on its own base; then: the give that replaces it once main moved on.
for(const [name,before,then,refs,scope] of [
 ['a scope alone keeps the evidence',null,{scope:'fix'},['one'],'fix'],
 ['new evidence keeps the scope',null,{context:['two']},['two'],'partial'],
 ['new evidence with new instructions keeps the scope',null,{context:['two'],instructions:'Another brief.'},['two'],'partial'],
 ['an empty context clears the evidence, not the scope',null,{context:[]},[],'partial'],
 ['an empty context with a scope clears the evidence',null,{context:[],scope:'fix'},[],'fix'],
 ['evidence cleared before stays cleared',{context:[]},{scope:'partial'},[],'partial'],
 ['evidence replaced before is what is kept',{context:['two']},{},['two'],'partial'],
 ['a scope replaced before is what is kept',{scope:'fix'},{instructions:'Another brief.'},['one'],'fix'],
] as [string,Record<string,any>|null,Record<string,any>,string[],string][])test(`a give that replaces a running writer: ${name}, as on an unmoved base`,async()=>{
 for(const moved of [true,false]){
  const {h,c,giveIt,again}=await first();
  try{
   const ids:Record<string,number>={one:evidence(h,'First.'),two:evidence(h,'Second.')};
   const args=(a:Record<string,any>)=>({...a,...a.context?{context:a.context.map((n:string)=>({task:ids[n]}))}:{}});
   const want=refs.map(n=>`task ${ids[n]}`);
   await giveIt({instructions:brief,scope:'partial',context:[{task:ids.one}]});
   const a1=await c.next('task.assign');
   if(before)await again(a1,args(before),false);
   const a2=await again(a1,args(then),moved);
   expect(refsOf(h,a2.task)).toEqual(want);
   expect(h.hub.coord.task(Number(a2.task))!.scope_given).toBe(scope as any);
   if(moved)expect([(a2.context??[]).map((e:any)=>e.ref),a2.scope]).toEqual([want,scope]);
   const {review,a:a3}=await round(h,c,a2,1);
   expect(refsOf(h,a3.task)).toEqual([review,...want]);
  }finally{await h.stop()}
 }
});

for(const [name,scopes,partial] of [
 ['its scope left out twice',[{},{instructions:'At the new base.'}],true],
 ['an explicit fix, then left out',[{scope:'fix'},{}],false],
] as [string,Record<string,unknown>[],boolean][])test(`the pull request of a replaced partial writer: ${name}`,async()=>{
 const {gh,h,c,giveIt,again}=await first({autopublish:true});
 try{
  await giveIt({instructions:brief,scope:'partial'});
  let a=await c.next('task.assign');
  for(const s of scopes)a=await again(a,s);
  // No evidence was selected: none is recorded as if it were.
  expect(events(h,'task.context').filter(e=>e.subject===String(a.task))).toMatchObject([{context:[],scope:partial?'partial':'fix',selected:false}]);
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Bounded.',patch:rev1});
  await settle(h);
  await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!,said=[pull.title,pull.body,...[...gh.commits.values()].map(c=>c.message)].join('\n');
  expect(pull.title).toBe(partial?'Part of #6: Crash on empty input':'Fix #6: Crash on empty input');
  expect(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?):?\s+#6\b/i.test(said)).toBe(!partial);
 }finally{await h.stop()}
});

// The same once the draft of a running writer closed, its pull request merged or not: no draft is open, so a give
// replaces that writer on a new first revision. What it was not given itself is the closed draft's, last given before it.
async function shipped(o:{context?:boolean}={}){
 const w=await first({...o,autopublish:true}),{gh,h,lead,c,giveIt}=w;
 const one=evidence(h,'First.'),two=evidence(h,'Second.'),ids:Record<string,number>={one,two};
 const args=(a:Record<string,any>)=>({...a,...a.context?{context:a.context.map((n:string)=>({task:ids[n]}))}:{}});
 await giveIt(args({instructions:brief,scope:'partial',context:['one']}));
 await finish(h,c,'Bounded.',rev1,'fix');
 await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
 expect(gh.pulls.map(p=>p.title)).toEqual(['Part of #6: Crash on empty input']);
 const pull=gh.pulls[0]!.number,draft=h.hub.drafts.live(repo,6)!.id;
 return {...w,ids,args,draft,
  // The next writer of the published draft: the lead's, or a round's of the built-in pipeline, main in conflict.
  async writer(given:Record<string,any>|'automatic'){
   if(given!=='automatic')await giveIt(args(given));
   else{
    gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
    h.hub.store.write(emit=>{emit('pr.status',`${repo}#${pull}`,{repo,number:pull,kinetic:true,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false)});
    await settle(h);
   }
   const a=await c.next('task.assign');
   await settle(h);
   const t=h.hub.coord.task(Number(a.task))!;
   expect(t).toMatchObject({role:'fix',draft,draft_rev:1,origin:given==='automatic'?'rule':'lead'});
   return a;
  },
  async withdraw(a:any){
   await h.tool(lead,'item_withdraw',{repo,number:6,role:'fix'});
   await c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'paused'}).catch(()=>{});
  },
  async close(merged:boolean){
   const {title,head}=gh.pulls[0]!;
   gh.items.get(repo)!.push({number:pull,title,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},state:'closed',pr:{head:gh.refs.get(`${repo} ${head}`)!,headRef:head,merged}});
   await h.webhook('pull_request',gh.payload('closed',repo,pull));
   await settle(h);
   expect(h.hub.drafts.live(repo,6)).toBeNull();
   expect(events(h,'draft.closed')).toMatchObject([{draft,why:merged?'merged':'pull request closed'}]);
  },
  // The replacement's result is approved and published: what its pull request and commits say of the issue.
  async published(a:any,partial:boolean){
   const before=new Set(gh.commits.keys()),was=/export const a=\d+;/.exec(gh.fileAt(repo,'main','src/a.ts')!)![0];
   await c.request('task.done',{task:a.task,attempt:a.attempt,output:'The rest.',patch:diff('src/a.ts',was,'export const a=9;')});
   await settle(h);
   await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
   expect(gh.pulls).toHaveLength(2);
   const {title,body}=gh.pulls[1]!,commits=[...gh.commits].filter(([sha])=>!before.has(sha)).map(([,x])=>x.message);
   expect(title).toBe(partial?'Part of #6: Crash on empty input':'Fix #6: Crash on empty input');
   expect(commits.length).toBeGreaterThan(0);
   for(const text of [title,body,...commits])expect(text).toContain('#6');
   expect(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?):?\s+#6\b/i.test([title,body,...commits].join('\n'))).toBe(!partial);
  }};
}
type Step=Record<string,any>|'automatic';
// earlier: writers of the published draft given and withdrawn; running: the one at work as it closes; told: given to it.
for(const merged of [true,false])for(const [name,o,refs,scope] of [
 ['its own evidence and scope',{running:{context:['two'],scope:'partial'}},['two'],'partial'],
 ['an automatic round\'s: what was last given before it',{running:'automatic'},['one'],'partial'],
 ['one given neither: what was last given before it',{running:{}},['one'],'partial'],
 ['one given another brief: the scope, not the evidence of the brief it replaced',{running:{instructions:'Another brief.'}},[],'partial'],
 ['an automatic round\'s with evidence of its own since',{running:'automatic',told:{context:['two']}},['two'],'partial'],
 ['an automatic round\'s cleared since',{running:'automatic',told:{context:[]}},[],'partial'],
 ['an automatic round\'s with the scope replaced since',{running:'automatic',told:{scope:'fix'}},['one'],'fix'],
 ['a writer withdrawn before it: neither its choices nor the evidence they replaced',{earlier:{context:['two'],scope:'fix'},running:{}},[],'partial'],
 ['a clearing withdrawn before it brings nothing back',{earlier:{context:[]},running:{}},[],'partial'],
 ['a writer withdrawn before an automatic round',{earlier:{context:['two'],scope:'fix'},running:'automatic'},[],'partial'],
 ['evidence and scope given again win',{running:'automatic',then:{context:['two'],scope:'fix'}},['two'],'fix'],
 ['an empty context given again clears the evidence alone',{running:'automatic',then:{context:[]}},[],'partial'],
 ['a scope given again leaves the evidence',{running:'automatic',then:{scope:'fix'}},['one'],'fix'],
] as [string,{earlier?:Step,running:Step,told?:Record<string,any>,then?:Record<string,any>},string[],'partial'|'fix'][])
test(`a running writer replaced after its pull request ${merged?'merged':'closed'} keeps ${name}`,async()=>{
 const {h,c,again,ids,args,writer,withdraw,close,published}=await shipped();
 try{
  if(o.earlier)await withdraw(await writer(o.earlier));
  const a1=await writer(o.running);
  if(o.told)await again(a1,args(o.told),false);
  // Attached by the hub and a rule, never a selection.
  const other=(events(h,'task.context')[0]!.context as ContextEntry[]).map(e=>({...e,ref:'task 999',text:'Hub finding.'}));
  for(const by of [{token:'hub',scope:'hub'},{token:'rule draft-changes',scope:'lead'}])h.hub.coord.setContext(Number(a1.task),other,undefined,by);
  await close(merged);
  const a2=await again(a1,args(o.then??{})),want=refs.map(n=>`task ${ids[n]}`);
  const check=(a:any)=>{
   expect([refsOf(h,a.task),h.hub.coord.task(Number(a.task))!.scope_given]).toEqual([want,scope]);
   expect([(a.context??[]).map((e:any)=>e.ref),a.scope]).toEqual([want,scope]);
   expect(seen(a)).toContain(o.running!=='automatic'&&o.running.instructions||brief);
   expect(seen(a)).not.toMatch(/Hub finding|Bring the draft up to its base/);
  };
  check(a2);
  await c.request('task.yield',{task:a2.task,attempt:a2.attempt,reason:'quota'});
  const retry=await c.next('task.assign');
  expect(retry).toMatchObject({task:a2.task,attempt:a2.attempt+1});
  check(retry);
  await published(retry,scope==='partial');
 }finally{await h.stop()}
});

for(const context of [true,false])
test(`an automatic round's writer replaced twice after its pull request merged: the excerpts as saved, and the next rounds have them${context?'':', on a node without context'}`,async()=>{
 const {gh,h,op,c,again,ids,writer,close}=await shipped({context});
 try{
  const saved=events(h,'task.context')[0]!.context;
  const a1=await writer('automatic');
  h.db.delete('task',{id:ids.one});
  await close(true);
  const a2=await again(a1,{}),a3=await again(a2,{requires:[]});
  for(const [a,from] of [[a2,a1],[a3,a2]]){
   expect(events(h,'task.context').filter(e=>e.subject===String(a.task))).toMatchObject([{context:saved,scope:'partial',selected:true,from:from.task}]);
   expect(count(seen(a),`### task ${ids.one}: Cases to cover`)).toBe(1);
   expect(seen(a)).toContain('> First.');
  }
  await h.tool(op,'project_set',{repo,autopublish:'off'});
  const {review:r1,a:a4}=await round(h,c,a3,1);
  expect(refsOf(h,a4.task)).toEqual([r1,`task ${ids.one}`]);
  const {review:r2,a:a5}=await round(h,c,a4,2);
  expect(refsOf(h,a5.task)).toEqual([r2,`task ${ids.one}`]);
  expect(gh.pulls).toHaveLength(1);
 }finally{await h.stop()}
});

test('once a draft closed, a give where none of its writers runs keeps nothing of them: finished, withdrawn, or of another role',async()=>{
 for(const running of [null,'withdrawn','docs'] as const){
  const {gh,h,lead,args,writer,withdraw,close}=await shipped();
  try{
   if(running==='withdrawn')await withdraw(await writer({context:['two'],scope:'partial'}));
   await close(true);
   gh.push(repo,'main',{'docs/n.md':'n\n'});
   // Another writer role's task on the issue is not the one replaced.
   if(running==='docs'){
    h.hub.coord.defineRole('docs','Write docs.');
    const docs=await h.tool(lead,'item_give',args({repo,number:6,role:'docs',trivial:true,why:'Docs.',scope:'partial',context:['two']}));
    await expect(h.hub.items.give(repo,6,'fix',undefined,{origin:'operator'})).rejects.toThrow('live writer');
    expect(h.hub.coord.liveTasks(repo,6)).toMatchObject([{id:Number(docs.task),role:'docs'}]);
    await h.tool(lead,'item_withdraw',{repo,number:6,role:'docs'});
   }
   const {task}=running==='docs'?await h.hub.items.give(repo,6,'fix',undefined,{origin:'operator'}):await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Again.'});
   expect(h.hub.coord.task(Number(task))).toMatchObject({context:null,scope_given:null,instructions:null,draft:null});
  }finally{await h.stop()}
 }
});

// A report the lead selected on a revision the running round had moved past is not brought back; the same selected for the
// running writer itself is kept as it was saved.
test('a running round\'s writer replaced after its draft closed: a review of an older revision selected before it is left out, one selected for it is kept',async()=>{
 for(const own of [false,true]){
  const {h,lead,op,c,again,ids,close,draft}=await shipped();
  try{
   await h.tool(op,'project_set',{repo,autopublish:'off'});
   const review=h.db.find<{id:number}>('task',{draft,role:'review'},{cols:['id']})[0]!.id;
   await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'By hand.',context:[{task:review},{task:ids.one}]});
   const {a}=await round(h,c,await c.next('task.assign'),2);
   expect(refsOf(h,a.task)).not.toContain(`task ${review}`);
   if(own)await h.tool(lead,'task_instruct',{task:a.task,context:[{task:review}]});
   await close(true);
   expect(refsOf(h,(await again(a,{})).task)).toEqual([`task ${own?review:ids.one}`]);
  }finally{await h.stop()}
 }
});

test('a replaced triage, and a pull request\'s writer and review replaced after a push, keep only their brief',async()=>{
 const {gh,h,lead,c}=await first();
 try{
  const context=[{task:evidence(h,'First.')}];
  gh.items.get(repo)!.push({number:60,title:'A person\'s change',labels:[],user:{id:5,login:'erin'},pr:{head:'c'.repeat(40),headRef:'theirs'}});
  await h.tool(lead,'item_give',{repo,number:6,role:'triage',why:'Look.',instructions:brief,context});
  await h.tool(lead,'item_give',{repo,number:60,role:'review',why:'Look.',instructions:brief,context});
  await h.tool(lead,'item_give',{repo,number:60,role:'fix',why:'Help.',instructions:brief,context});
  gh.push(repo,'main',{'docs/n.md':'n\n'});
  gh.items.get(repo)!.find(i=>i.number===60)!.pr!.head='d'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,60));
  await settle(h);
  for(const [number,role] of [[6,'triage'],[60,'review'],[60,'fix']] as const){
   const {task}=await h.tool(lead,'item_give',{repo,number,role,why:'Again.'});
   expect(h.db.count('task',{number,role,state:'superseded'})).toBe(1);
   expect(h.hub.coord.task(Number(task))).toMatchObject({context:null,instructions:brief});
  }
 }finally{await h.stop()}
});

// task.context as an older hub recorded it: not whether it was a selection, and nothing of a task given none.
const oldEvents=(h:StartedHub)=>{
 for(const e of events(h,'task.context')){
  const {seq,subject:_,selected:__,...data}=e;
  if(!data.context.length&&!data.scope&&!data.by)h.db.delete('event',{seq});
  else h.db.update('event',{seq},{data:JSON.stringify(data)});
 }
};
test('after an upgrade, selections an older hub recorded are told by who made them; a rule\'s reviews are none',async()=>{
 const {h,lead,c}=await world();
 try{
  const one=evidence(h,'First.'),two=evidence(h,'Second.');
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:brief,scope:'fix',context:[{task:one}]});
  const {review:r1,a:a2}=await round(h,c,await c.next('task.assign'),1);
  // The old hub's round had its review alone; the lead then gave a scope and nothing else.
  const own=(JSON.parse(h.hub.coord.task(Number(a2.task))!.context!) as {ref:string}[]).filter(e=>e.ref===r1);
  h.db.update('task',{id:Number(a2.task)},{context:JSON.stringify(own)});
  for(const e of events(h,'task.context').filter(e=>e.subject===String(a2.task)))h.db.update('event',{seq:e.seq},{data:JSON.stringify({context:own})});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Only a part.',scope:'partial'});
  oldEvents(h);
  const {review:r2,a:a3}=await round(h,c,a2,2);
  expect(refsOf(h,a3.task)).toEqual([r2,`task ${one}`]);
  // A replacement recorded by the old hub, then the lead's [].
  await h.tool(lead,'task_instruct',{task:a3.task,context:[{task:two}]});
  oldEvents(h);
  const draft=h.hub.drafts.live(repo,6)!.id;
  expect(draftEvidence(h.db,draft).context.map(e=>e.ref)).toEqual([`task ${two}`]);
  await h.tool(lead,'task_instruct',{task:a3.task,context:[]});
  oldEvents(h);
  expect(draftEvidence(h.db,draft)).toEqual({context:[],unclear:[]});
  expect(events(h,'room.message').filter(m=>m.about==='round-evidence-unclear')).toEqual([]);
 }finally{await h.stop()}
});

test('evidence past ten entries is named to the writer and once to the lead, by reference only; the next round starts from all of it',async()=>{
 const {h,lead,c}=await world();
 try{
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  const said=Number((await h.tool(lead,'room_post',{room:'#lobby',text:'SECRET words.'})).seq);
  const ids=Array.from({length:9},(_,i)=>evidence(h,`Report ${i}.`,{title:`Title ${i}`}));
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:brief,context:[...ids.map(task=>({task})),{message:said,note:'SECRET note'}]});
  const {review:r1,a:a2}=await round(h,c,await c.next('task.assign'),1);
  expect(refsOf(h,a2.task)).toEqual([r1,...ids.map(i=>`task ${i}`)]);
  const p=seen(a2);
  expect(p).toContain(`so this one is without: message ${said}.`);
  expect(p).not.toContain('SECRET');
  const told=()=>events(h,'room.message').filter(m=>m.about==='round-evidence');
  expect(told()).toHaveLength(1);
  expect(told()[0]).toMatchObject({mentions:['lead'],revision:1});
  expect(told()[0].text).toContain(`: message ${said}. @lead`);
  expect(told()[0].text).not.toMatch(/SECRET|Title|Report/);
  await h.hub.pipeline.advance(h.hub.drafts.live(repo,6)!.id);
  await settle(h);
  expect(told()).toHaveLength(1);
  const {review:r2,a:a3}=await round(h,c,a2,2);
  expect(refsOf(h,a3.task)).toEqual([r2,...ids.map(i=>`task ${i}`)]);
  expect(count(seen(a3),'## Related work left out')).toBe(1);
  expect(told().map(m=>m.revision)).toEqual([1,2]);
 }finally{await h.stop()}
});

// The names of what is left out take the room the brief leaves: over: the bytes the notice with the name is too long by.
for(const [name,over,said] of [['the name fits',0,'name'],['only a count fits',1,'count'],['not even a count fits',100,null]] as const)
test(`evidence past ten entries never keeps a round from opening: ${name}`,async()=>{
 const {h,lead,c}=await world();
 try{
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  const ids=Array.from({length:9},(_,i)=>evidence(h,`Report ${i}.`)),message=Number((await h.tool(lead,'room_post',{room:'#lobby',text:'Words.'})).seq);
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:brief,context:[...ids.map(task=>({task})),{message}]});
  const {a:a2}=await round(h,c,await c.next('task.assign'),1);
  const stored=(a:any)=>h.hub.coord.task(Number(a.task))!.instructions!;
  const rest=Buffer.byteLength(stored(a2))-Buffer.byteLength(brief),long='b'.repeat(16*1024-rest+over);
  await h.tool(lead,'task_instruct',{task:a2.task,instructions:long});
  const {a:a3}=await round(h,c,a2,2);
  expect(stored(a3)).toEndWith(long);
  expect(stored(a3)).toContain('## Changes the reviews asked for');
  expect(Buffer.byteLength(stored(a3))).toBeLessThanOrEqual(16*1024);
  if(said)expect(stored(a3)).toContain(`so this one is without: ${said==='name'?`message ${message}`:'1 entry'}. Your`);
  else expect(stored(a3)).not.toContain('## Related work left out');
  // The lead is told which, whatever room the writer's instructions have.
  expect(events(h,'room.message').filter(m=>m.about==='round-evidence').at(-1)).toMatchObject({revision:2,text:expect.stringContaining(`: message ${message}. @lead`)});
  expect(events(h,'room.message').filter(m=>m.about==='round-brief')).toEqual([]);
 }finally{await h.stop()}
});

test('on a node without context, related work past 16 KiB is dropped as whole entries that are named, and the acceptance criteria stay',async()=>{
 const {h,lead,c}=await world();
 try{
  const criterion='every case of the triage has a test '+'z'.repeat(400);
  h.db.insert('task',{repo,number:6,role:'triage',state:'done',title:'Triage',created_at:1,ended_at:2,kind:'issue',ref:'main',output:`Reproduced.\nACCEPT: ${criterion}`});
  const ids=Array.from({length:9},(_,i)=>evidence(h,`Start ${i}. ${'界'.repeat(480)} End ${i}.`));
  const long=brief+' Keep it.'.repeat(300);
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:long,context:ids.map(task=>({task}))});
  const {review,a:a2}=await round(h,c,await c.next('task.assign'),1);
  const text=a2.instructions as string;
  expect(a2.context).toBeUndefined();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16*1024);
  expect(text).toContain(long);
  expect(text).toContain(`### ${review}: `);
  expect(text).toContain(`- ${criterion}\n`);
  const shown=ids.filter(i=>text.includes(`### task ${i}: `)),left=ids.slice(shown.length);
  expect(shown).toEqual(ids.slice(0,shown.length));
  expect(shown.length).toBeGreaterThan(0);
  expect(left.length).toBeGreaterThan(0);
  for(const i of shown.keys())expect(text).toContain(`End ${i}.`);
  for(const i of left.keys())expect(text).not.toContain(`Start ${shown.length+i}.`);
  expect(text).toContain(`Related work left out for lack of room: ${left.map(i=>`task ${i}`).join(', ')}.`);
  // A brief that leaves no room even for the references: the criteria are not what gives way.
  const full='b'.repeat(16*1024-Buffer.byteLength(text.slice(text.indexOf('## Acceptance criteria')))-80);
  await h.tool(lead,'task_instruct',{task:a2.task,instructions:full});
  await c.request('task.yield',{task:a2.task,attempt:a2.attempt,reason:'quota'});
  const r2=await c.next('task.assign');
  expect(Buffer.byteLength(r2.instructions)).toBeLessThanOrEqual(16*1024);
  expect(r2.instructions).toStartWith(full+'\n\nRelated work left out for lack of room: ');
  expect(r2.instructions.split('\n\n')[1]).toMatch(/: (task \d+, )*\d+ more\.$/);
  expect(r2.instructions).toEndWith('says which hold.');
  expect(r2.instructions).toContain(`- ${criterion}\n`);
 }finally{await h.stop()}
});

// Where the room left is less than the review and every reference: the names shorten, the review stays whole. spare: the
// bytes left beside the review.
for(const [name,spare,notice] of [
 ['some references and a count fit',90,/^Related work left out for lack of room: task \d+(, task \d+)*, \d more\.$/],
 ['only a count fits',55,/^Related work left out for lack of room: 9 more\.$/],
 ['not even a count fits',20,null],
] as const)for(const context of [false,true])
test(`evidence never displaces the review a round is about: ${name}${context?', and a node with context has all of it':''}`,async()=>{
 const {h,lead,c}=await world();
 try{
  await c.request('ready',{agents:1,projects:'all',drafts:true,context});
  const limit=16*1024,bytes=(s:string)=>Buffer.byteLength(s);
  h.db.insert('task',{repo,number:6,role:'triage',state:'done',title:'Triage',created_at:1,ended_at:2,kind:'issue',ref:'main',output:'Reproduced.\nACCEPT: the last case has a test'});
  const ids=Array.from({length:9},(_,i)=>evidence(h,`Private ${i}. ${'界'.repeat(500)}`));
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:brief,context:ids.map(task=>({task}))});
  // The same review each round, longer than its excerpt.
  const go=async(writer:any,n:number)=>{
   await c.request('task.done',{task:writer.task,attempt:writer.attempt,output:`Made ${n}.`,patch:next(n)});
   await settle(h);
   await finish(h,c,`${'界'.repeat(900)} Finding.\nVERDICT: changes`,'','review');
   const a=await c.next('task.assign');
   await settle(h);
   return a;
  };
  const saved=(a:any)=>JSON.parse(h.hub.coord.task(Number(a.task))!.context!) as ContextEntry[];
  const a2=await go(await c.next('task.assign'),1);
  // What the next round has beside its brief: the round's section, the criteria and the review.
  const text=a2.instructions as string,at=text.indexOf('## Related work\n');
  const others=context?text:text.slice(0,at)+text.slice(text.indexOf('## Acceptance criteria'));
  const room=limit-spare-(bytes(others)-bytes(brief))-bytes(renderContext(saved(a2).slice(0,1)))-2;
  const long='界'.repeat(Math.floor(room/3))+'b'.repeat(room%3);
  await h.tool(lead,'task_instruct',{task:a2.task,instructions:long});
  const a3=await go(a2,2),all=saved(a3),review=renderContext(all.slice(0,1));
  expect(all.map(e=>e.ref).slice(1)).toEqual(ids.map(i=>`task ${i}`));
  const p=seen(a3);
  expect(p).toContain(long);
  expect(p).toContain(review);
  expect(p).toContain('- the last case has a test\n');
  expect(p).not.toContain('\uFFFD');
  if(context){
   expect(a3.context).toEqual(all);
   expect(p).toContain(renderContext(all));
   expect(p).not.toContain('left out');
  }else{
   expect(bytes(a3.instructions)).toBeLessThanOrEqual(limit);
   expect(a3.instructions).toEndWith('says which hold.');
   expect(p).not.toContain('Private');
   const rest=(a3.instructions as string).split(review+'\n\n')[1]!.split('\n\n')[0]!;
   if(notice)expect(rest).toMatch(notice);
   else{
    expect(rest).toStartWith('## Acceptance criteria');
    expect(bytes(a3.instructions)).toBe(limit-spare);
   }
  }
  await c.request('task.yield',{task:a3.task,attempt:a3.attempt,reason:'quota'});
  expectRetry(p,a3.attempt,await c.next('task.assign'));
 }finally{await h.stop()}
});

test('related work for an older node: at every size the most leading entries whole, and what is left out said as fully as fits',()=>{
 const entry=(ref:string,n:number):ContextEntry=>({kind:'task',ref,title:'Private title',text:`${'é界😀'.repeat(n)} end`,note:'Private note'});
 const context=[entry('task 1',9),entry('task 2',5),...Array.from({length:4},(_,i)=>entry(`octo/${'long'.repeat(8)}#${i}`,3))];
 const bytes=(s:string)=>Buffer.byteLength(s),bare=(n:number)=>renderContext(context.slice(0,n));
 const least=(n:number)=>bytes(bare(n))+(n<context.length?bytes(`\n\nRelated work left out for lack of room: ${context.length-n} more.`):0);
 for(const must of [0,1,2])for(let max=0;max<=bytes(bare(context.length));max++){
  const t=fitContext(context,null,max,must);
  expect(bytes(t)).toBeLessThanOrEqual(max);
  expect(t).not.toContain('\uFFFD');
  // The first must entries stay wherever they fit; the others where what is left out can be said too.
  let n=context.length;
  while(n&&(n<=must?bytes(bare(n)):least(n))>max)n--;
  // The first alone is too long: the second of those to stay is not lost with it.
  const second=renderContext(context.slice(1,2));
  if(!n&&must===2&&bytes(second)<=max){
   expect(t).toStartWith(second);
   expect(t.slice(second.length)).not.toContain('Private');
   continue;
  }
  if(!n){expect(t).not.toContain('Private');continue}
  expect(t).toStartWith(bare(n));
  const rest=t.slice(bare(n).length);
  expect(rest).not.toContain('Private');
  if(least(n)<=max&&n<context.length)expect(rest).toStartWith('\n\nRelated work left out for lack of room: ');
  else expect(rest).toBe('');
 }
});

test('a short rule inside operator prose survives a replacement',async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-changes',project:repo,on:'draft.changes',roles:[{role:'fix',instructions:'test'}]});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:brief});
  await finish(h,c,'Bounded.',rev1,'fix');
  await finish(h,c,changes(1),'','review');
  const a=await c.next('task.assign');
  // A lead may also edit only the heading, leaving the guidance and original brief intact.
  const retitled=fixOn(h).instructions!.replace(/## Inherited brief from task [0-9]+/,'## Updated constraints');
  await h.tool(lead,'task_instruct',{task:a.task,instructions:retitled});
  expect(draftBrief(h.db,fixOn(h).draft!).text).toBe('## Updated constraints\n\n'+brief);
  await h.tool(lead,'task_instruct',{task:a.task,instructions:'Do not skip tests.'});
  expect(draftBrief(h.db,fixOn(h).draft!).text).toBe('Do not skip tests.');
 }finally{await h.stop()}
});

for(const filtered of [true,false])test(`a ${filtered?'filtered':'missing writer'} rule costs no bytes in the correction`,async()=>{
 const {h,lead,op,c}=await world();
 try{
  await h.tool(op,'rule_define',{name:'other',project:repo,on:'draft.changes',...filtered?{when:{paths:['unrelated/**']}}:{},roles:[{role:filtered?'fix':'writer-missing',instructions:'z'.repeat(1800)}]});
  const long='Goal'.padEnd(15000,'x');
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:long});
  await finish(h,c,'Bounded.',rev1,'fix');
  await finish(h,c,changes(1),'','review');
  expect(fixOn(h)?.instructions?.endsWith(long)).toBe(true);
 }finally{await h.stop()}
});

for(const large of [false,true])test(`all 100 markerless conflicts are mandatory (oversized: ${large})`,async()=>{
 const {gh,h,c,lead}=await world({autopublish:false});
 try{
  const paths=Array.from({length:100},(_,i)=>`src/${'x'.repeat(large?70:0)}${i}.ts`);
  const files=(content:string)=>Object.fromEntries(paths.map(p=>[p,content]));
  gh.push(repo,'main',files('old\n'));
  await give(h,repo,6,'fix');
  await finish(h,c,'Gone.',paths.map(p=>`diff --git a/${p} b/${p}\ndeleted file mode 100644\n--- a/${p}\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n`).join(''),'fix');
  await finish(h,c,approve,'','review');
  gh.push(repo,'main',files('new\n'));
  await merged(h,gh,50);
  if(large){
   expect(fixOn(h)).toBeUndefined();
   expect(events(h,'room.message').some(x=>x.text.includes('cuts none'))).toBe(true);
   await expect(h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Refresh.',instructions:'Resolve conflicts.'})).rejects.toThrow('16384 bytes');
   expect(fixOn(h)).toBeUndefined();
   expect(events(h,'room.message').some(x=>x.text.includes('even with an empty brief'))).toBe(true);
  }else{
   const a=await c.next('task.assign');
   for(const p of paths)expect(seen(a)).toContain(`- ${p}: the draft deletes it and main changed it since`);
  }
 }finally{await h.stop()}
});

test('a correction can recover a blocker cut from the review excerpt from its own room',async()=>{
 const {h,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  const example='For negative one expected zero, got 42.';
  const review=await finish(h,c,'界'.repeat(900)+'\n'+example+'\n'+'界'.repeat(900)+'\nRAN: bun test (1 failing)\nVERDICT: changes','','review');
  const receipt=events(h,'room.message').find(e=>e.report===Number(review.task)&&e.attempt===review.attempt);
  expect(receipt?.text).toContain(example);
  const a=await c.next('task.assign');
  const prompt=buildPrompt(a);
  expect(prompt).not.toContain(example);
  expect(prompt).toContain(`room_read ${JSON.stringify({room:receipt.subject,since:receipt.seq-1,limit:1})}`);
  expect(prompt).toContain('ask @lead');
 }finally{await h.stop()}
});

test('two clipped reviews keep the first complete recovery pointer and the lead fallback',async()=>{
 const {h,c,op}=await world();
 try{
  await h.tool(op,'rule_define',{name:'draft-review',on:'draft.revised',roles:[{role:'review'},{role:'verify'}]});
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded the input.',rev1,'fix');
  const reads:string[]=[];
  for(const role of ['review','verify']){
   const example=`Missing case from ${role}.`;
   const review=await finish(h,c,'界'.repeat(900)+'\n'+example+'\n'+'界'.repeat(900)+'\nRAN: bun test (1 failing)\nVERDICT: changes','',role);
   const receipt=events(h,'room.message').find(e=>e.report===Number(review.task)&&e.attempt===review.attempt);
   expect(receipt?.text).toContain(example);
   reads.push(`room_read ${JSON.stringify({room:receipt.subject,since:receipt.seq-1,limit:1})}`);
  }
  const prompt=buildPrompt(await c.next('task.assign'));
  expect(prompt).not.toContain('Missing case from');
  expect(prompt).toContain(`If cut, ask @lead.\n${reads[0]}`);
  expect(prompt).not.toContain(reads[1]!);
 }finally{await h.stop()}
});

for(const race of ['switch','consolidation','mixed','early consolidation','switch after snapshot'] as const)
test(`a conflict survives a review eligibility recheck during refresh: ${race}`,async()=>{
 const {gh,h,op,c}=await world({autopublish:false});
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded.',rev1,'fix');
  await moveBase(gh,h);
  const d=h.hub.drafts.live(repo,6)!;
  const refresh=h.hub.publish.refreshed,status=h.hub.drafts.status;
  let refreshed=false,markedBeforeRefresh=false;
  const afterSnapshot=()=>{
   h.hub.drafts.status=async(repo,number)=>{
    const s=await status(repo,number);
    h.hub.drafts.status=status;
    if(race==='switch after snapshot')await h.tool(op,'rule_switch',{name:'draft-review',on:false});
    else{
     const after_task=Number(s!.verdicts[0]!.task);
     markedBeforeRefresh=!refreshed;
     h.hub.store.write(emit=>{emit('draft.consolidation',`${repo}#${number}`,{repo,number,draft:d.id,revision:1,after_task,sources:[{number:900,head:'a'.repeat(40)}],why:'Carries #900.'},false)});
    }
    return s;
   };
  };
  if(race==='early consolidation')afterSnapshot();
  h.hub.publish.refreshed=async d=>{
   refreshed=true;
   const result=await refresh(d);
   if(race==='switch')await h.tool(op,'rule_switch',{name:'draft-review',on:false});
   // Invalidate the second status snapshot before returning it to the pipeline.
   if(race==='consolidation'||race==='switch after snapshot')afterSnapshot();
   return result;
  };
  const review=await finish(h,c,changes(1),'','review');
  if(race==='switch'||race==='switch after snapshot')expect((await status(repo,6))!.required_roles).toEqual([]);
  if(race==='consolidation'||race==='early consolidation'){
   expect((await status(repo,6))!.consolidation?.after_task).toBe(Number(review.task));
   expect(markedBeforeRefresh).toBe(race==='early consolidation');
  }
  const fix=fixOn(h),mixed=race==='mixed';
  expect(fix).toBeDefined();
  expect(fix.ref).toBe(gh.refs.get(`${repo} main`)!);
  expect(refsOf(h,fix.id)).toEqual(mixed?[`task ${review.task}`]:[]);
  if(!mixed){
   expect(fix.why).toBe('rule draft-conflict on draft.conflict (revision 1)');
   expect(h.hub.drafts.live(repo,6)!.refresh_task).toBe(fix.id);
  }
  const prompt=buildPrompt(await c.next('task.assign'));
  expect(prompt).toContain('## Bring the draft up to its base');
  expect(prompt.includes('Change nothing else:')).toBe(!mixed);
  expect(prompt.includes('## Changes the reviews asked for')).toBe(mixed);
  expect(prompt.includes('Finding of review 1.')).toBe(mixed);
 }finally{await h.stop()}
});

test('restoring built-in draft-review during refresh keeps only the still-required finding in the mixed round',async()=>{
 const {gh,h,op,c}=await world({autopublish:false});
 try{
  await h.tool(op,'rule_define',{name:'draft-review',on:'draft.revised',roles:[{role:'review'},{role:'verify'}]});
  await give(h,repo,6,'fix');
  await finish(h,c,'Bounded.',rev1,'fix');
  await moveBase(gh,h);
  const review=await finish(h,c,changes(1),'','review');
  const refresh=h.hub.publish.refreshed;
  h.hub.publish.refreshed=async d=>{
   const result=await refresh(d);
   await h.tool(op,'rule_remove',{name:'draft-review'});
   return result;
  };
  const verify=await finish(h,c,changes(2),'','verify');
  expect((await h.hub.drafts.status(repo,6))!.required_roles).toEqual(['review']);
  const fix=fixOn(h);
  expect(fix.ref).toBe(gh.refs.get(`${repo} main`)!);
  expect(refsOf(h,fix.id)).toEqual([`task ${review.task}`]);
  const prompt=buildPrompt(await c.next('task.assign'));
  expect(prompt).toContain('## Bring the draft up to its base');
  expect(prompt).not.toContain('Change nothing else:');
  expect(prompt).toContain('## Changes the reviews asked for');
  expect(prompt).toContain('Finding of review 1.');
  expect(prompt).not.toContain('Finding of review 2.');
  expect(prompt).not.toContain(`verify (task ${verify.task})`);
 }finally{await h.stop()}
});

for(const context of [true,false])test(`a clipped review's recovery pointer precedes a long brief (context: ${context})`,async()=>{
 const {h,c,lead}=await world();
 try{
  await c.request('ready',{agents:1,projects:'all',drafts:true,context});
  const instructions=brief.padEnd(12000,'x'),source=evidence(h,'case\n'.repeat(450));
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Crash.',trivial:true,instructions,context:[{task:source}]});
  await finish(h,c,'Bounded.',rev1,'fix');
  const review=await finish(h,c,'Negative input.\n'+'界'.repeat(900)+'\nRAN: bun test\nVERDICT: changes','','review');
  const receipt=events(h,'room.message').find(e=>e.report===Number(review.task)&&e.attempt===review.attempt);
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  expect(prompt).toContain(instructions);
  const current=prompt.slice(0,prompt.indexOf(instructions));
  expect(current).toContain(`draft revision 1 asked for changes: review (task ${review.task})`);
  expect(current).toContain(`room_read ${JSON.stringify({room:receipt.subject,since:receipt.seq-1,limit:1})}`);
  expect(events(h,'task.assigned').find(e=>e.subject===a.task).context_fit).toEqual(
   {selected:2,included:context?2:1,omitted:context?0:1,notice:!context});
 }finally{await h.stop()}
});
