import {buildPrompt} from '../node/agent-run';
import {installRules} from './rule-catalog';
import {graph} from './graph';
import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {autofill} from './autofill';

// The backlog and auto-fill beyond fresh issues (backlog.ts, autofill.ts; HUB.md, Backlog, Auto-fill):
// overlaps hold work back only against a live writer, and Kinetic's own pull requests (from before
// drafts, or a draft's) are listed with the step that brings them to a merge. Offline: a fake GitHub.

const repo='octo/project';
const erin={id:5,login:'erin'},app={id:77,login:'kinetic-hub[bot]'};
const sha=(c:string)=>c.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;

async function world(o:{autofill?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 // graceMs 0: the lead's token is there, but no lead on the bus, so auto-fill does not wait (turns.test.ts has one).
 const h=await startHub({fake:gh,autofill:o.autofill??false,backlog:{refreshMs:0,minMs:0},idle:{delayMs:10,quietMs:0,lowMs:50,graceMs:0}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 return {gh,h,lead:createToken(h.db,'lead',Date.now(),'lead')};
}
const issue=(gh:ReturnType<typeof fakeGitHub>,number:number,title:string)=>gh.items.get(repo)!.push({number,title,labels:[],user:erin});
// A pull request the App opened from a kinetic/task-N branch (before drafts).
const pull=(gh:ReturnType<typeof fakeGitHub>,number:number,task:number,o:{base?:string,mergeable?:boolean,head?:string}={})=>
 gh.items.get(repo)!.push({number,title:`Follow-up ${number}`,labels:[],user:app,pr:{head:o.head??sha(String(number%10)),headRef:`kinetic/task-${task}`,...o.base?{base:o.base}:{},...o.mergeable===false?{mergeable:false}:{}}});
async function finish(c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 return a;
}

test('overlaps hold auto-fill back only against a live writer: an open draft with no writer does not',async()=>{
 const {gh,h,lead}=await world({autofill:true});
 try{
  issue(gh,6,'Has a draft');issue(gh,7,'Same file, no writer on #6');
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  // #6 gets a draft touching src/a.ts while alice's only agent is busy with it: given before the agent is free,
  // so auto-fill cannot take the free agent for #6 first.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'A person asked.',trivial:true});
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  await finish(c,'Fixed.',diff('src/a.ts','export const a=1;','export const a=2;'));
  await h.hub.publish.idle();
  // Free again: auto-fill triages #7, which plans to touch the same file.
  await until(()=>events(h,'action.autofill').length===1);
  expect(events(h,'action.autofill')[0]).toMatchObject({number:7,step:'triage'});
  await finish(c,'PATHS: src/a.ts\nACCEPT: no crash');
  // #6's draft has no writer: the overlap is told, not live, and the fix opens.
  await until(()=>events(h,'action.autofill').length===2);
  expect(events(h,'action.autofill')[1]).toMatchObject({number:7,role:'fix',step:'fix'});
  const fix7=h.hub.coord.liveTasks(repo,7)[0]!;
  expect(fix7).toMatchObject({role:'fix',origin:'hub'});
  // Now #7 has a live writer on src/a.ts: a second triaged issue touching it waits.
  await c.next('task.assign');
  issue(gh,8,'Also src/a.ts');
  await h.webhook('issues',gh.payload('opened',repo,8,{sender:erin}));
  h.db.insert('task',{repo,kind:'issue',number:8,ref:'main',role:'triage',title:'t',state:'done',created_at:Date.now(),ended_at:Date.now(),output:'PATHS: src/a.ts\nACCEPT: fine'});
  const r=await h.tool(lead,'backlog',{});
  const e8=r.entries.find((e:any)=>e.number===8);
  expect(e8).toMatchObject({step:'fix'});
  expect(e8.overlaps.sort((a:any,b:any)=>a.number-b.number)).toEqual([{number:6,paths:['src/a.ts'],live:false},{number:7,paths:['src/a.ts'],live:true}]);
  const cap=await h.tool(lead,'capacity',{});
  expect(cap.overlaps).toContainEqual({repo,items:[6,7],paths:['src/a.ts'],live:true});
  // A second node frees a slot: #8 is left to the lead, overlaps, naming only the live writer.
  const d=await h.connect(h.pairNode({login:'bob',id:8}));
  await d.request('ready',{agents:1,projects:'all'});
  await until(()=>events(h,'hub.underused').some(x=>x.top.some((t:any)=>t.number===8)));
  const left=events(h,'hub.underused').at(-1).top.find((t:any)=>t.number===8);
  expect(left).toMatchObject({not_autofilled:'overlaps'});
  expect(left.detail).toContain('#7');
  expect(left.detail).not.toContain('#6');
  expect(writes(gh).filter(w=>!w.includes('/git/'))).toEqual([]);
 }finally{await h.stop()}
});

test('Kinetic\'s own pull requests from before drafts: conflicts, failing checks, unresolved findings and a missing review are listed; a chain by its tip; held, ready and paused left out',async()=>{
 const {gh,h,lead}=await world();
 try{
  pull(gh,20,1,{mergeable:false});
  pull(gh,21,2);
  gh.checkRuns.set(sha('1'),[{name:'ci',status:'completed',conclusion:'failure'}]);
  pull(gh,22,3);
  pull(gh,23,4);
  pull(gh,24,5);
  // A chain: #26 stacks on #25 (its base is #25's branch); #25 conflicts, #26 has no review.
  pull(gh,25,6,{mergeable:false});
  pull(gh,26,7,{base:'kinetic/task-6'});
  pull(gh,27,8,{mergeable:false});
  // Another app's pull request: not Kinetic's, nothing to do.
  gh.items.get(repo)!.push({number:28,title:'Bump deps',labels:[],user:{id:99,login:'dependabot[bot]'},pr:{head:sha('8'),headRef:'dependabot/x'}});
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  // #22: Kinetic's review asked for changes at an earlier head. #24: approved at its head.
  await give(h,repo,22,'review');await finish(c,'Off by one.\nVERDICT: changes');
  gh.items.get(repo)!.find(i=>i.number===22)!.pr!.head=sha('9');
  await give(h,repo,24,'review');await finish(c,'Fine.\nRAN: bun test\nVERDICT: approve');
  h.db.insert('pr_hold',{repo:repo.toLowerCase(),number:27,by:'lead',by_kind:'lead',why:'wait for the release',at:Date.now()});
  const r=await h.tool(lead,'backlog',{});
  const by=Object.fromEntries(r.entries.map((e:any)=>[e.number,e]));
  // #27's merge is held: its conflict round is still what it needs (a hold stops the merge only).
  expect(Object.keys(by).map(Number).sort((a,b)=>a-b)).toEqual([20,21,22,23,26,27]);
  expect(r.excluded).toMatchObject({held:0,in_flight:0});
  expect(by[27]).toMatchObject({step:'round',round:{from:'conflict',pull:27}});
  expect(by[20]).toMatchObject({kind:'pr',step:'round',next_role:'fix',people:false,round:{from:'conflict',pull:20,base:'main'},kinetic:{pull:20,blocker:'conflicts',legacy:true}});
  expect(by[20].why).toMatch(/^Kinetic's pull request from before drafts: conflicts with its base branch/);
  expect(by[21]).toMatchObject({step:'round',next_role:'fix',round:{from:'checks',pull:21},kinetic:{blocker:'checks-failing'}});
  expect(by[21].why).toContain('checks failing: ci');
  expect(by[22]).toMatchObject({step:'round',next_role:'fix',round:{from:'findings',pull:22,tasks:['1']},kinetic:{blocker:'findings'}});
  expect(by[22].why).toContain('asked for changes at an earlier head');
  expect(by[23]).toMatchObject({step:'review',next_role:'review',kinetic:{blocker:'missing-role',legacy:true}});
  expect(by[23].why).toContain('no Kinetic review at its head');
  expect(by[26]).toMatchObject({step:'review',kinetic:{chain:[25]}});
  expect(by[26].why).toContain('it stacks on #25');
  // Nothing was written to GitHub.
  expect(writes(gh)).toEqual([]);
  // A live task on one takes it out; a paused project has none.
  await give(h,repo,23,'review');
  const again=await h.tool(lead,'backlog',{});
  expect(again.entries.map((e:any)=>e.number)).not.toContain(23);
  expect(again.excluded.in_flight).toBe(1);
  h.hub.projects.set(repo,false);
  expect((await h.tool(lead,'backlog',{})).total).toBe(0);
 }finally{await h.stop()}
});

test('#106: pr_status, the backlog and item_give agree on findings of a retired role: a review of the role they are carried to, naming the source tasks',async()=>{
 const {gh,h,lead}=await world();
 try{
  pull(gh,22,3);
  h.hub.coord.defineRole('design-review','Review the design.');
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const design=String((await give(h,repo,22,'design-review')).task);
  await finish(c,'The cache key ignores the locale.\nVERDICT: changes');
  gh.items.get(repo)!.find(i=>i.number===22)!.pr!.head=sha('9');
  await h.webhook('pull_request',gh.payload('synchronize',repo,22));
  // A review at the new head for something else approves; then the role is removed.
  await give(h,repo,22,'review');await finish(c,'Docs typo fixed.\nRAN: bun test\nVERDICT: approve');
  h.hub.coord.removeRole('design-review');
  // A status computed before the removal may be cached (15 s): read it afresh, as a new head or result would.
  await h.hub.prs.get(repo,22,true);
  const s=await h.tool(lead,'pr_status',{repo,number:22});
  expect(s.ready_to_merge).toBe(false);
  expect(s.blockers.find((b:any)=>b.kind==='findings-unresolved')).toMatchObject({tasks:[design]});
  expect(s.carried).toEqual([{task:design,role:'design-review',to:'review',where:sha('2').slice(0,10)}]);
  // The backlog's step is a review, not a writer round: no writer answers a retired role's findings.
  const r=await h.tool(lead,'backlog',{});
  const e=r.entries.find((x:any)=>x.number===22);
  expect(e).toMatchObject({step:'review',next_role:'review',kinetic:{pull:22,blocker:'findings-unresolved',legacy:true,tasks:[design]}});
  expect(e.why).toContain(`design-review (task ${design})`);
  // item_give of the retired role answers with the same role and tasks; review opens with them.
  await expect(h.tool(lead,'item_give',{repo,number:22,role:'design-review',why:'Its findings stand.'})).rejects.toThrow(`are carried to review. Give review instead: the hub attaches that task as context and asks for a DISPOSITION of each (carried to review: tasks ${design})`);
  const given=await h.tool(lead,'item_give',{repo,number:22,role:'review',why:'Dispose of the design finding.'});
  expect(given).toMatchObject({role:'review',opened:true});
  expect(JSON.parse(h.hub.coord.task(Number(given.task))!.context!).map((x:any)=>x.ref)).toEqual([`task ${design}`]);
 }finally{await h.stop()}
});

test('#106: a review asked about a carried finding that leaves it standing is asked no more at that head: outstanding is a round from the findings, nothing said is the lead\'s',async()=>{
 const {gh,h,lead}=await world();
 try{
  pull(gh,22,3);pull(gh,24,5);
  h.hub.coord.defineRole('design-review','Review the design.');
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  // The hub knows their heads (item_give's already reads the head the hub knows).
  for(const n of [22,24])await h.webhook('pull_request',gh.payload('opened',repo,n));
  const design22=String((await give(h,repo,22,'design-review')).task);
  await finish(c,'The cache key ignores the locale.\nVERDICT: changes');
  const design24=String((await give(h,repo,24,'design-review')).task);
  await finish(c,'The retry loop never backs off.\nVERDICT: changes');
  h.hub.coord.removeRole('design-review');
  for(const n of [22,24])await h.hub.prs.get(repo,n,true);
  const entry=async(n:number)=>(await h.hub.backlog.report({})).entries.find(e=>e.number===n);
  const accounted=async(n:number)=>(await h.hub.backlog.report({accounted:true})).accounted!.find(x=>x.number===n);
  expect(await entry(22)).toMatchObject({step:'review',next_role:'review',kinetic:{tasks:[design22]}});
  // #22: the review handed the finding says it is outstanding, with a verdict that is not changes.
  const r22=await h.tool(lead,'item_give',{repo,number:22,role:'review',why:'Dispose of the design finding.'});
  expect(h.hub.coord.task(Number(r22.task))!.instructions).toContain(`DISPOSITION: ${design22} addressed|obsolete|outstanding`);
  // The hub attached the source task itself: no note that the brief lacks the item's history.
  expect((r22.notes??[]).some((n:string)=>n.includes('earlier task'))).toBe(false);
  await finish(c,`The locale is still ignored.\nDISPOSITION: ${design22} outstanding — the key is unchanged\nRAN: bun test\nVERDICT: comment`);
  let s=await h.tool(lead,'pr_status',{repo,number:22});
  expect(s.ready_to_merge).toBe(false);
  expect(s.carried).toEqual([{task:design22,role:'design-review',to:'review',where:'this head',asked:{task:String(r22.task),outcome:'outstanding'}}]);
  expect(s.blockers.find((b:any)=>b.kind==='findings-unresolved').detail).toContain(`review (task ${r22.task}) was asked about task ${design22} at this head and says it is outstanding: a writer round from the findings answers it`);
  // Not another review at the same head: a writer round from the findings, with the source task.
  expect(await entry(22)).toMatchObject({step:'round',next_role:'fix',round:{from:'findings',pull:22,tasks:[design22]}});
  // item_give review answers already now: a second give opens nothing.
  expect(await h.tool(lead,'item_give',{repo,number:22,role:'review',why:'Again.'})).toMatchObject({already:{task:String(r22.task)}});
  // #24: the review handed the finding says nothing of it.
  const r24=await h.tool(lead,'item_give',{repo,number:24,role:'review',why:'Dispose of the design finding.'});
  await finish(c,'Looks fine.\nRAN: bun test\nVERDICT: approve');
  s=await h.tool(lead,'pr_status',{repo,number:24});
  expect(s.ready_to_merge).toBe(false);
  expect(s.carried[0].asked).toEqual({task:String(r24.task),outcome:null});
  expect(await entry(24)).toBeUndefined();
  expect(await accounted(24)).toMatchObject({reason:'lead-decides'});
  expect(await h.tool(lead,'item_give',{repo,number:24,role:'review',why:'Again.'})).toMatchObject({already:{task:String(r24.task)}});
  // A new head asks again: the step is a review once more.
  gh.items.get(repo)!.find(i=>i.number===22)!.pr!.head=sha('8');
  await h.webhook('pull_request',gh.payload('synchronize',repo,22));
  expect(await entry(22)).toMatchObject({step:'review',next_role:'review',kinetic:{tasks:[design22]}});
 }finally{await h.stop()}
});

test('auto-fill opens rounds and reviews on Kinetic\'s pull requests within free slots, once per head',async()=>{
 const {gh,h}=await world({autofill:true});
 try{
  pull(gh,20,1,{mergeable:false});
  pull(gh,23,4);
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:2,projects:'all'});
  await until(()=>events(h,'action.autofill').length===2);
  expect(events(h,'action.autofill').map(e=>[e.number,e.role,e.step]).sort()).toEqual([[20,'fix','round'],[23,'review','review']]);
  const fix=h.hub.coord.liveTasks(repo,20)[0]!;
  expect(fix).toMatchObject({kind:'pr',role:'fix',origin:'hub',ref:sha('0')});
  expect(fix.why).toMatch(/^Auto-fill from the backlog: Kinetic's pull request from before drafts: conflicts/);
  expect(fix.instructions).toContain('Bring it up to its base');
  expect(fix.instructions).toContain('correction');
  // The round ends with nothing pushed: the head did not move, so no second round there.
  const a1=await c.next('task.assign'),a2=await c.next('task.assign');
  for(const a of [a1,a2])await c.request('task.done',{task:a.task,attempt:a.attempt,output:a.number===23?'Fine.\nVERDICT: approve':'Could not resolve.',patch:''});
  await Bun.sleep(300);
  expect(events(h,'action.autofill').length).toBe(2);
  const r=await h.hub.backlog.report({});
  expect(r.entries.map(e=>e.number)).toEqual([]);
  expect(writes(gh).filter(w=>!w.includes('/git/'))).toEqual([]);
 }finally{await h.stop()}
});

// A draft for #6, published as pull request #1000 (as GitHub then tells the hub).
async function publishedDraft(gh:ReturnType<typeof fakeGitHub>,h:StartedHub,lead:string,c:BusClient,brief?:string,selected=1){
 issue(gh,6,'Crash on empty input');
 const sources=Array.from({length:brief?selected:0},(_,i)=>h.db.insert('task',{repo,number:7,role:'triage',state:'done',title:'Cases',created_at:1,kind:'issue',ref:'main',output:'Saved triage. Case '+i}).id);
 if(brief){
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Crash.',trivial:true,instructions:brief,context:sources.map(task=>({task}))});
 }else await give(h,repo,6,'fix');
 await finish(c,'Fixed the bound.',diff('src/a.ts','export const a=1;','export const a=2;'));
 await h.hub.publish.idle();
 await h.tool(lead,'draft_publish',{repo,number:6,why:'Small fix.'});
 const p=gh.pulls[0]!,key=`${repo} ${p.head}`;
 gh.items.get(repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user:app,pr:{head:gh.refs.get(key)!,headRef:p.head}});
 await h.webhook('pull_request',gh.payload('opened',repo,p.number));
 return {sources,pull:p.number,head:()=>gh.refs.get(key)!,item:()=>gh.items.get(repo)!.find(i=>i.number===p.number)!};
}

test('#106: a draft\'s pull request whose only findings are a retired role\'s: a review on its issue disposes of them; asked and left outstanding, a round',async()=>{
 const {gh,h,lead}=await world();
 try{
  h.hub.coord.defineRole('design-review','Review the design.');
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const {pull}=await publishedDraft(gh,h,lead,c);
  const design=String((await give(h,repo,6,'design-review')).task);
  await finish(c,'The bound belongs in the parser.\nVERDICT: changes');
  h.hub.coord.removeRole('design-review');
  await h.hub.prs.get(repo,pull,true);
  const entry=async()=>(await h.hub.backlog.report({})).entries.find(e=>e.number===6);
  expect(await entry()).toMatchObject({kind:'issue',step:'review',next_role:'review',draft:{issue:6,revision:1},kinetic:{pull,blocker:'findings-unresolved',legacy:false,tasks:[design]}});
  expect((await entry())!.why).toStartWith(`#${pull} (the draft's pull request): design-review (task ${design}) asked for changes`);
  // Given on the issue: the review of the revision gets the source task and is asked for its disposition.
  const r=await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Dispose of the design finding.'});
  expect(r).toMatchObject({role:'review',opened:true});
  expect(h.hub.coord.task(Number(r.task))!.instructions).toContain(`DISPOSITION: ${design} addressed|obsolete|outstanding`);
  await finish(c,`DISPOSITION: ${design} outstanding — the bound is still in the caller\nRAN: bun test\nVERDICT: comment`);
  expect(await entry()).toMatchObject({kind:'issue',step:'round',next_role:'fix',round:{from:'findings',pull,tasks:[design]}});
  expect(await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Again.'})).toMatchObject({already:{task:String(r.task),revision:1}});
 }finally{await h.stop()}
});

test('a draft\'s pull request: a conflict and Kinetic\'s findings are rounds on its issue; auto-fill leaves them where the rule is off, for the project or the hub',async()=>{
 const {gh,h,lead}=await world();
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const {pull,item}=await publishedDraft(gh,h,lead,c);
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items,enabled:true});
  // reason() without free slots: no-free-slot means every other gate passed.
  const entry=async()=>(await h.hub.backlog.report({})).entries.find(e=>e.number===6);
  // Nothing stands in its way: no entry (a draft's pull request has no role to want at its head).
  expect((await h.hub.backlog.report({})).entries).toEqual([]);
  // Its base moved under it: a round from conflict on the issue, not on the pull request.
  item().pr!.mergeable=false;
  let e=(await entry())!;
  expect(e).toMatchObject({kind:'issue',step:'round',next_role:'fix',round:{from:'conflict',pull,base:'main'},draft:{issue:6,revision:1},kinetic:{pull,blocker:'conflicts',legacy:false}});
  expect(e.why).toStartWith(`#${pull} (the draft's pull request): conflicts with its base branch`);
  expect((await h.hub.backlog.report({})).entries.map(x=>x.number)).toEqual([6]);
  expect(filler.reason(e)).toEqual({not:'no-free-slot'});
  h.hub.settings.set(repo,'rule:draft-conflict','off');
  expect(filler.reason(e)).toEqual({not:'rule-off',detail:`the rule draft-conflict is off for ${repo}: the lead decides this round`});
  h.hub.settings.set(repo,'rule:draft-conflict','on');
  h.hub.settings.set(null,'rule:draft-conflict','off');
  expect(filler.reason(e)).toMatchObject({not:'rule-off',detail:expect.stringContaining('off for the hub')});
  // Resolved; a review of the published revision asks for changes: a round from findings, with that review.
  item().pr!.mergeable=true;
  const review=await give(h,repo,6,'review');
  await finish(c,'Off by one.\nRAN: bun test\nVERDICT: changes');
  e=(await entry())!;
  expect(e).toMatchObject({step:'round',round:{from:'findings',pull,tasks:[String(review.task)]},kinetic:{blocker:'findings'}});
  expect(e.why).toContain('asked for changes at this head');
  expect(filler.reason(e)).toEqual({not:'no-free-slot'});
  h.hub.settings.set(repo,'rule:draft-changes','off');
  expect(filler.reason(e)).toMatchObject({not:'rule-off',detail:expect.stringContaining('draft-changes')});
  // A writer from this revision already: the round was given, nothing more is listed.
  await give(h,repo,6,'fix');
  expect((await h.hub.backlog.report({})).entries).toEqual([]);
  expect(writes(gh).filter(w=>!w.includes('/git/')&&!w.endsWith('/pulls'))).toEqual([]);
 }finally{await h.stop()}
});

for(const off of [false,true])test(`auto-fill gives a draft's red pipeline a checks round through draft_round${off?'; not where checks-failed is off':''}`,async()=>{
 const {gh,h,lead}=await world({autofill:true});
 try{
  await h.hub.start();
  if(off)h.hub.settings.set(repo,'rule:checks-failed','off');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const {pull,head}=await publishedDraft(gh,h,lead,c);
  gh.checkRuns.set(head(),[{name:'ci',status:'completed',conclusion:'failure'}]);
  await h.webhook('check_suite',gh.payload('completed',repo,pull,{check_suite:{head_sha:head(),conclusion:'failure',app:{slug:'github-actions'},head_branch:'kinetic/x',pull_requests:[{number:pull,base:{repo:{full_name:repo}}}]}}));
  if(off){
   await until(()=>events(h,'hub.underused').some(x=>x.top.some((t:any)=>t.number===6)));
   const left=events(h,'hub.underused').at(-1).top.find((t:any)=>t.number===6);
   expect(left).toMatchObject({step:'round',round:{from:'checks',pull},not_autofilled:'rule-off'});
   expect(left.detail).toContain('checks-failed');
   expect(events(h,'action.autofill')).toEqual([]);
   expect(events(h,'draft.round')).toEqual([]);
   return;
  }
  await until(()=>events(h,'action.autofill').length===1);
  expect(events(h,'action.autofill')[0]).toMatchObject({number:6,role:'fix',step:'round'});
  expect(events(h,'draft.round')).toEqual([expect.objectContaining({kind:'checks',pull,head:head()})]);
  const fix=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!;
  expect(fix).toMatchObject({kind:'issue',draft_rev:1});
  expect(fix.instructions).toContain('ci');
 }finally{await h.stop()}
});

test('auto-fill leaves a round on Kinetic\'s pull request from before drafts where its rule is off hub-wide',async()=>{
 const {gh,h}=await world({autofill:true});
 try{
  pull(gh,20,1,{mergeable:false});
  await h.hub.start();
  h.hub.settings.set(null,'rule:draft-conflict','off');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>events(h,'hub.underused').length>0);
  expect(events(h,'hub.underused').at(-1).top).toEqual([expect.objectContaining({number:20,step:'round',not_autofilled:'rule-off',detail:expect.stringContaining('draft-conflict is off for the hub')})]);
  expect(events(h,'action.autofill')).toEqual([]);
 }finally{await h.stop()}
});

for(const from of ['checks','conflict'] as const)test(`auto-fill rechecks the published pull during ${from} reads`,async()=>{
 const {gh,h,lead}=await world();
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const {pull,head,item}=await publishedDraft(gh,h,lead,c);
  item().pr!.mergeable=false;
  const entry=(await h.hub.backlog.report({})).entries.find(e=>e.number===6)!;
  gh.checkRuns.set(head(),[{name:'ci',status:'completed',conclusion:'failure'}]);
  if(from==='conflict'){
   installRules(h.db,Date.now());
   gh.push(repo,'main',{'OTHER.md':'theirs\n'});
  }
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items,rounds:()=>h.hub.pullRounds,refresh:h.hub.pipeline.refresh});
  const assign={name:'alice',pin:'test'};
  const fill=filler.fill({entries:[{...entry,round:{from,pull},assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  // The initial check passed. While GitHub is being read, the lead blocks the PR, not the issue.
  graph(h.hub.store).link({from:`${repo}#99`,to:`${repo}#${pull}`,kind:'blocks',why:'wait',by:'lead'});
  const result=await fill;
  await h.hub.pipeline.idle();
  expect(result.opened).toEqual([]);
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  if(from==='checks')expect(result.left[0]?.detail).toContain('held by dependencies');
  else expect(events(h,'draft.conflict')).toHaveLength(1);
 }finally{await h.stop()}
});

for(const from of ['checks','findings'] as const)for(const [context,length] of [[true,12000],[false,12000],[true,16384]] as const)
test(`rendered auto-fill ${from} with a ${length}-byte brief (context: ${context})`,async()=>{
 const {gh,h,lead}=await world();
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',drafts:true,context});
  const brief='Old goal'.padEnd(length,'x');
  const {pull,head}=await publishedDraft(gh,h,lead,c,brief);
  if(from==='findings'){
   await give(h,repo,6,'review');
   await finish(c,'Off by one.\nRAN: bun test\nVERDICT: changes');
  }else{
   gh.checkRuns.set(head(),[{name:'ci',status:'completed',conclusion:'failure',output:{summary:'Off by one.'}}]);
   await h.webhook('check_suite',gh.payload('completed',repo,pull,{check_suite:{head_sha:head(),conclusion:'failure',app:{slug:'github-actions'},head_branch:'kinetic/x',pull_requests:[{number:pull,base:{repo:{full_name:repo}}}]}}));
  }
  const entry=(await h.hub.backlog.report({})).entries.find(e=>e.number===6)!;
  expect(entry.round?.from).toBe(from);
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items,rounds:()=>h.hub.pullRounds});
  const assign={name:'alice',pin:'test'};
  const result=await filler.fill({entries:[{...entry,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  if(length===16384){
   expect(result.opened).toEqual([]);
   expect(result.left[0]?.detail).toContain('do not fit');
   expect(events(h,'room.message').filter(e=>e.mentions.includes('lead')&&e.text.includes('do not fit'))).toHaveLength(1);
   expect(events(h,'task.opened').filter(e=>e.role==='fix')).toHaveLength(1);
   return;
  }
  expect(result.left).toEqual([]);
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  expect(events(h,'task.instructed').filter(e=>e.round)).toHaveLength(1);
  expect(h.hub.coord.task(Number(a.task))!.instructions).toEndWith(brief);
  expect(prompt).toContain(brief);
  const current=prompt.slice(0,prompt.indexOf(brief));
  expect(current).toContain('Draft revision 1');
  expect(current).toContain(from==='checks'?'Off by one.':`tasks ${entry.round!.tasks![0]}`);
  expect(current).toContain('## Inherited brief from task');
  expect(prompt).toContain('Off by one.');
  expect(prompt).toContain('Saved triage.');
  expect(prompt.indexOf('Off by one.')).toBeLessThan(prompt.indexOf('Saved triage.'));
 }finally{await h.stop()}
});

for(const [context,reviews,length] of [[true,2,12000],[false,2,12000],[true,11,12000],[true,2,15800]] as const)
test(`auto-fill with ${reviews} reviews and ten selected entries (context: ${context}, brief: ${length})`,async()=>{
 const {gh,h,lead}=await world();
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',drafts:true,context});
  const {sources}=await publishedDraft(gh,h,lead,c,'Old goal'.padEnd(length,'x'),10);
  await give(h,repo,6,'review');
  await finish(c,'First finding.\nRAN: bun test\nVERDICT: changes');
  const entry=(await h.hub.backlog.report({})).entries.find(e=>e.number===6)!;
  const tasks=entry.round!.tasks!;
  for(let i=1;i<reviews;i++)tasks.push(String(h.db.insert('task',{repo,number:6,draft:entry.draft!.id,draft_rev:entry.draft!.revision,role:'review',state:'done',title:'Review',created_at:1,kind:'issue',ref:'main',output:'More findings.\nVERDICT: changes'}).id));
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'alice',pin:'test'};
  const result=await filler.fill({entries:[{...entry,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  const notes=events(h,'room.message').filter(e=>e.mentions.includes('lead'));
  if(length===15800){
   // The round fits alone, but even a count of the omitted entries would exceed 16 KiB.
   expect(result.opened).toEqual([]);
   expect(result.left[0]?.detail).toContain('16384 bytes');
   expect(notes.filter(e=>e.about==='round-findings-size')).toHaveLength(1);
   return;
  }
  if(reviews>10){
   expect(result.opened).toEqual([]);
   expect(result.left[0]?.detail).toContain('11 review');
   expect(notes.some(e=>e.text.includes('11 review')&&e.text.includes('10 entries')&&!e.text.includes('shorter'))).toBe(true);
   return;
  }
  expect(result.left).toEqual([]);
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  const left=sources.slice(8).map(id=>`task ${id}`).join(', ');
  expect(prompt).toContain('## Related work left out');
  expect(prompt).toContain(left);
  expect(notes.filter(e=>e.about==='round-evidence'&&e.text.includes(left))).toHaveLength(1);
  expect(prompt).toContain('First finding.');
  expect(prompt).toContain('More findings.');
  expect(prompt.indexOf('More findings.')).toBeLessThan(prompt.indexOf('Saved triage.'));
  expect(prompt).toContain('Saved triage. Case 7');
  expect(prompt).not.toContain('Saved triage. Case 8');
 }finally{await h.stop()}
});

for(const pending of [true,false])test(`a PR round identifies only a superseded brief as inherited (pending: ${pending})`,async()=>{
 const {h}=await world();
 try{
  const coord=h.hub.coord,item={repo,kind:'pr' as const,number:9,role:'fix',title:'Follow-up'};
  coord.pendInstructions(repo,9,'fix','Previous goal');
  const old=coord.open({...item,ref:sha('a')});
  if(pending)coord.pendInstructions(repo,9,'fix','Fresh instructions');
  const next=coord.open({...item,ref:sha('b'),round:'Current findings'});
  const text=coord.task(next.id)!.instructions!;
  if(pending)expect(text).toBe('Current findings\n\nFresh instructions');
  else expect(text).toContain(`## Inherited brief from task ${old.id}`);
 }finally{await h.stop()}
});

for(const context of [true,false])test(`auto-fill keeps ten reports and identifies the omitted review on a pre-draft PR (context: ${context})`,async()=>{
 const {gh,h}=await world();
 try{
  pull(gh,22,3);
  await h.hub.start();
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',context});
  for(let i=0;i<11;i++){
   const role='area'+i+'-review';
   h.hub.coord.defineRole(role,'Review this area.');
   await give(h,repo,22,role);
   await finish(c,'Finding '+i+'.\nRAN: bun test\nVERDICT: changes');
  }
  const entry=(await h.hub.backlog.report({})).entries.find(e=>e.number===22)!;
  const tasks=entry.round!.tasks!;
  expect(tasks).toHaveLength(11);
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'alice',pin:'test'};
  const result=await filler.fill({entries:[{...entry,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  expect(result.left).toEqual([]);
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  if(context)expect(a.context?.map((e:any)=>e.ref)).toEqual(tasks.slice(0,10).map(t=>'task '+t));
  expect(prompt.match(/> Finding \d+\./g)).toHaveLength(10);
  expect(prompt).toContain('## Related work left out');
  expect(prompt).toContain('without: task '+tasks[10]);
  expect(prompt).not.toContain('task 0');
  expect(events(h,'room.message').filter(e=>e.about==='round-evidence'&&e.mentions.includes('lead')&&e.text.includes('task '+tasks[10]))).toHaveLength(1);
 }finally{await h.stop()}
});

for(const posted of [true,false])test(`legacy auto-fill gives a recovery pointer even when no review excerpt fits (posted: ${posted})`,async()=>{
 const {gh,h,lead}=await world();
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:false});
  const brief='Old goal'.padEnd(15920,'x');
  await publishedDraft(gh,h,lead,c,brief);
  await give(h,repo,6,'review');
  const review=await finish(c,'Off by one.\nRAN: bun test\nVERDICT: changes');
  await h.hub.publish.idle();
  const receipt=h.db.find<{seq:number,data:string}>('event',{type:'room.message'},{cols:['seq','data']})
   .find(e=>JSON.parse(e.data).report===Number(review.task))!;
  if(!posted)h.db.delete('message',{seq:receipt.seq});
  const entry=(await h.hub.backlog.report({})).entries.find(e=>e.number===6)!;
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'alice',pin:'test'};
  const result=await filler.fill({entries:[{...entry,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  expect(result.left).toEqual([]);
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  expect(Buffer.byteLength(a.instructions)).toBeLessThanOrEqual(16384);
  expect(prompt).toContain(brief);
  expect(prompt).not.toContain('> Off by one.');
  const current=prompt.slice(0,prompt.indexOf(brief));
  expect(current).toContain('tasks '+review.task);
  if(posted)expect(current).toContain('room_read '+JSON.stringify({room:'#octo/project/6',since:receipt.seq-1,limit:1}));
  else expect(current).not.toContain('room_read');
  expect(current).toContain('Ask @lead for missing reports.');
 }finally{await h.stop()}
});

for(const draft of [true,false])test(`auto-fill abandons findings when a PR moves during the issue read (draft: ${draft})`,async()=>{
 const {gh,h,lead}=await world();
 try{
  if(!draft)pull(gh,22,3);
  await h.hub.start();
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  const number=draft?6:22;
  const pr=draft?(await publishedDraft(gh,h,lead,c)).pull:number;
  await give(h,repo,number,'review');
  await finish(c,'Old finding.\nRAN: bun test\nVERDICT: changes');
  const entry=(await h.hub.backlog.report({})).entries.find(e=>e.number===number)!;
  expect(entry.round?.from).toBe('findings');
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'alice',pin:'test'};
  const slow=gh.hold(`GET /repos/${repo}/issues/${number}`);
  const result=filler.fill({entries:[{...entry,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  try{
   await slow.reached;
   gh.items.get(repo)!.find(i=>i.number===pr)!.pr!.head=sha('8');
   await h.webhook('pull_request',gh.payload('synchronize',repo,pr));
  }finally{slow.release()}
  expect((await result).opened).toEqual([]);
  // The next backlog read can immediately select findings that still stand at the new head.
  expect(filler.reason({...entry,assign,takers:[assign]})).toBeNull();
  expect(h.hub.coord.liveTasks(repo,number)).toEqual([]);
  const fresh=(await h.hub.backlog.report({})).entries.find(e=>e.number===number)!;
  expect(fresh.round).toMatchObject({head:sha('8'),tasks:entry.round!.tasks});
  const retry=await filler.fill({entries:[{...fresh,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  expect(retry.opened).toHaveLength(1);
  expect(buildPrompt(await c.next('task.assign'))).toContain('> Old finding.');
 }finally{await h.stop()}
});

for(const draft of [true,false])for(const approve of draft?[false]:[true,false])
test(`a distinct review changes the pending findings selection (draft: ${draft}, approval: ${approve})`,async()=>{
 const {gh,h,lead}=await world();
 try{
  if(!draft)pull(gh,22,3);
  await h.hub.start();
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  const number=draft?6:22;
  if(draft)await publishedDraft(gh,h,lead,c);
  await give(h,repo,number,'review');
  const review=await finish(c,'Old finding.\nRAN: bun test\nVERDICT: changes');
  const select=async()=>(await h.hub.backlog.report({})).entries.find(e=>e.number===number&&e.round?.from==='findings');
  const entry=(await select())!;
  expect(entry.round?.tasks).toEqual([review.task]);
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'alice',pin:'test'};
  const fill=(e:typeof entry)=>filler.fill({entries:[{...e,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  const slow=gh.hold(`GET /repos/${repo}/issues/${number}`);
  const result=fill(entry);
  let next;
  try{
   await slow.reached;
   const role=approve?'review':'area-review';
   if(!approve)h.hub.coord.defineRole(role,'Review this area.');
   h.hub.coord.open({repo,number,role,kind:draft?'issue':'pr',ref:review.ref,title:'Another review'});
   next=await finish(c,`New result.\nRAN: bun test\nVERDICT: ${approve?'approve':'changes'}`);
   expect(next.task).not.toBe(review.task);
   await h.hub.publish.idle();
  }finally{slow.release()}
  expect(await result).toEqual({opened:[],left:[]});
  expect(filler.reason({...entry,assign,takers:[assign]})).toBeNull();
  const fresh=await select();
  if(approve){expect(fresh).toBeUndefined();return}
  expect(fresh?.round?.tasks).toEqual([review.task,next.task]);
  expect((await fill(fresh!)).opened).toHaveLength(1);
  const prompt=buildPrompt(await c.next('task.assign'));
  expect(prompt).toContain('> Old finding.');
  expect(prompt).toContain('> New result.');
 }finally{await h.stop()}
});

for(const draft of [true,false])for(const context of [true,false])for(const outcome of ['approve','changes','unchanged'])
test(`auto-fill rechecks the review during the issue read (draft: ${draft}, context: ${context}, ${outcome})`,async()=>{
 const {gh,h,lead}=await world();
 try{
  if(!draft)pull(gh,22,3);
  await h.hub.start();
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',drafts:true,context});
  const number=draft?6:22,brief='Old goal'.padEnd(15920,'x');
  if(draft)await publishedDraft(gh,h,lead,c,brief);
  await give(h,repo,number,'review');
  const review=await finish(c,'Old finding.\nRAN: bun test\nVERDICT: changes');
  await h.hub.publish.idle();
  const select=async()=>(await h.hub.backlog.report({})).entries.find(e=>e.number===number&&e.round?.from==='findings');
  const entry=(await select())!;
  expect(entry.round?.tasks).toEqual([review.task]);
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'alice',pin:'test'};
  const fill=(e:typeof entry)=>filler.fill({entries:[{...e,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  const slow=gh.hold(`GET /repos/${repo}/issues/${number}`);
  const result=fill(entry);
  try{
   await slow.reached;
   if(outcome!=='unchanged'){
    h.hub.coord.reopen(Number(review.task));
    const next=await finish(c,`New result.\nRAN: bun test\nVERDICT: ${outcome}`);
    expect(next.task).toBe(review.task);
    expect(next.attempt).toBe(review.attempt+1);
    await h.hub.publish.idle();
   }
  }finally{slow.release()}
  let answer=await result;
  if(outcome!=='unchanged'){
   expect(answer).toEqual({opened:[],left:[]});
   expect(h.hub.coord.liveTasks(repo,number)).toEqual([]);
   expect(filler.reason({...entry,assign,takers:[assign]})).toBeNull();
   const fresh=await select();
   if(outcome==='approve'){expect(fresh).toBeUndefined();return}
   expect(fresh?.round?.tasks).toEqual([review.task]);
   answer=await fill(fresh!);
  }
  expect(answer.opened).toHaveLength(1);
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  const finding=outcome==='changes'?'New result.':'Old finding.';
  expect(Buffer.byteLength(a.instructions)).toBeLessThanOrEqual(16384);
  const pointer=prompt.match(/room_read (\{[^}]+\})/)!;
  expect(pointer).toBeTruthy();
  if(draft){
   const heading=prompt.indexOf('## Inherited brief from task');
   expect(prompt).toContain('Draft revision 1');
   expect(prompt.indexOf('Draft revision 1')).toBeLessThan(heading);
   expect(prompt.indexOf(pointer[0])).toBeLessThan(heading);
   expect(prompt.indexOf(brief)).toBeGreaterThan(heading);
  }
  if(context||!draft)expect(prompt).toContain(finding);
  else expect(prompt).not.toContain('> '+finding);
  if(outcome==='changes')expect(prompt).not.toContain('Old finding.');
  const got=await h.tool(a.mcp.token,'room_read',JSON.parse(pointer[1]!));
  expect(got).toHaveLength(1);
  expect(got[0].text).toStartWith(finding);
 }finally{await h.stop()}
});

// A writer the lead gives during the issue read clears the draft's evidence and finishes before the read returns: the
// round built before it does not open, and the next writer carries what that writer left, never the selection before it.
test('findings auto-fill does not restore evidence a writer cleared during the issue read',async()=>{
 const {gh,h,lead}=await world();
 try{
  h.hub.coord.defineRole('docs','Write the docs.');
  await h.hub.start();
  const c=await h.connect(h.pairNode());
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  const {sources}=await publishedDraft(gh,h,lead,c,'Old goal: bound the input.');
  await give(h,repo,6,'review');
  const review=await finish(c,'Off by one.\nRAN: bun test\nVERDICT: changes');
  await h.hub.publish.idle();
  const select=async()=>(await h.hub.backlog.report({})).entries.find(e=>e.number===6&&e.round?.from==='findings');
  const entry=(await select())!;
  expect(entry.round?.tasks).toEqual([review.task]);
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'alice',pin:'test'};
  const fill=(e:typeof entry)=>filler.fill({entries:[{...e,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  const slow=gh.hold(`GET /repos/${repo}/issues/6`);
  const result=fill(entry);
  try{
   await slow.reached;
   await h.tool(lead,'item_give',{repo,number:6,role:'docs',why:'Docs.',trivial:true,instructions:'New scope',context:[]});
   const docs=await c.next('task.assign');
   expect(docs.role.name).toBe('docs');
   expect(buildPrompt(docs)).not.toContain('Saved triage.');
   await c.request('task.done',{task:docs.task,attempt:docs.attempt,output:'Nothing to document.',patch:''});
   await h.hub.publish.idle();
  }finally{slow.release()}
  // Built before the docs writer, the round is not opened; with a writer gone from this revision, the lead decides.
  expect(await result).toEqual({opened:[],left:[]});
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  expect(filler.reason({...entry,assign,takers:[assign]})).toBeNull();
  expect(await select()).toBeUndefined();
  expect(events(h,'task.opened').filter(e=>e.role==='fix')).toHaveLength(1);
  // The next writer carries what the docs writer left: its brief, and none of the evidence it cleared.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Off by one.',trivial:true,context:[{task:Number(review.task)}]});
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  expect(a.role.name).toBe('fix');
  expect(h.hub.coord.task(Number(a.task))!.instructions).toBe('New scope');
  expect(prompt).toContain('> Off by one.');
  expect(prompt).not.toContain('Saved triage.');
  expect(prompt).not.toContain('Old goal');
  expect(a.context?.map((e:any)=>e.ref)).toEqual([`task ${review.task}`]);
  expect(sources).toHaveLength(1);
 }finally{await h.stop()}
});
