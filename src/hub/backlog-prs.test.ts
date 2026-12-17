import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// The backlog and auto-fill beyond fresh issues (backlog.ts, autofill.ts; HUB.md, Backlog, Auto-fill):
// overlaps hold work back only against a live writer, and Kinetic's own pull requests (from before
// drafts, or a draft's) are listed with the step that brings them to a merge. Offline: a fake GitHub.

const repo='octo/project';
const erin={id:5,login:'erin'},app={id:77,login:'kinetic-hub[bot]'};
const sha=(c:string)=>c.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.query<{data:string},[string]>('SELECT data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;

async function world(o:{autofill?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 const h=await startHub({fake:gh,autofill:o.autofill??false,backlog:{refreshMs:0,minMs:0},idle:{delayMs:10,quietMs:0,lowMs:50}});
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
  // #6 gets a draft touching src/a.ts while alice's only agent is busy with it.
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'A person asked.',trivial:true});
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
  h.db.run("INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,ended_at,output) VALUES (?,'issue',8,'main','triage','t','done',?,?,'PATHS: src/a.ts\nACCEPT: fine')",[repo,Date.now(),Date.now()]);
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
  h.db.run("INSERT INTO pr_hold (repo,number,by,by_kind,why,at) VALUES (lower(?),27,'lead','lead','wait for the release',?)",[repo,Date.now()]);
  const r=await h.tool(lead,'backlog',{});
  const by=Object.fromEntries(r.entries.map((e:any)=>[e.number,e]));
  expect(Object.keys(by).map(Number).sort((a,b)=>a-b)).toEqual([20,21,22,23,26]);
  expect(r.excluded).toMatchObject({held:1,in_flight:0});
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
