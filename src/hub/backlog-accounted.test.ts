import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';
import {autofill} from './autofill';
import {acceptanceSnapshot} from './quality';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// Every open item accounted for (backlog.ts, autofill.ts; HUB.md, Backlog, Accounted for): each open
// issue and pull request of an active project is an entry or accounted for with a named reason. The
// fixtures follow the gaps seen on a live hub: issues worked only before the catalog's triage, a triage
// without ACCEPT whose fix is a Kinetic pull request, people's pull requests from before people-pr-review,
// one by the lead's account, and Kinetic's pull requests from before drafts (a chain among them). Offline.

const repo='octo/project';
const erin={id:5,login:'erin'},frank={id:9,login:'frank'},lead0={id:11,login:'morsel-ray'},app={id:77,login:'kinetic-hub[bot]'};
const sha=(c:string)=>c.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c));

async function world(o:{autofill?:boolean,reads?:number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 const h=await startHub({fake:gh,autofill:o.autofill??false,backlog:{refreshMs:0,minMs:0,...o.reads!==undefined?{reads:o.reads}:{}},idle:{delayMs:10,quietMs:0,lowMs:50,graceMs:0}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 return {gh,h,lead:createToken(h.db,'lead',Date.now(),'lead','morsel-ray')};
}
const list=(gh:ReturnType<typeof fakeGitHub>)=>gh.items.get(repo)!;
const issue=(gh:ReturnType<typeof fakeGitHub>,number:number,title:string)=>list(gh).push({number,title,labels:[],user:erin});
const person=(gh:ReturnType<typeof fakeGitHub>,number:number,user:{id:number,login:string},head:string,o:{draft?:boolean}={})=>
 list(gh).push({number,title:`Change ${number}`,labels:[],user,pr:{head,headRef:`feature-${number}`,...o.draft?{draft:true}:{}}});
// A pull request the App opened from a kinetic/task-N branch (before drafts).
const kinetic=(gh:ReturnType<typeof fakeGitHub>,number:number,task:number,head:string,o:{base?:string,body?:string}={})=>
 list(gh).push({number,title:`Follow-up ${number}`,...o.body?{body:o.body}:{},labels:[],user:app,pr:{head,headRef:`kinetic/task-${task}`,...o.base?{base:o.base}:{}}});
// A task from before the catalog (or any finished task), straight into the records.
const done=(h:StartedHub,number:number,role:string,o:{kind?:'issue'|'pr',output?:string,ended?:number,pull?:number,ref?:string}={})=>
 h.db.insert('task',{repo,kind:o.kind??'issue',number,ref:o.ref??'main',role,title:'t',state:'done',created_at:o.ended??Date.parse('2026-10-01T00:00:00Z'),
  ended_at:o.ended??Date.parse('2026-10-01T00:00:00Z'),output:o.output??'Done.',pull_url:o.pull?`https://github.com/${repo}/pull/${o.pull}`:null});
async function finish(c:BusClient,output:string){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
 return a;
}
async function review(h:StartedHub,c:BusClient,number:number,verdict='approve'){await give(h,repo,number,'review');await finish(c,`Read it.\nRAN: bun test\nVERDICT: ${verdict}`)}

// The project of the live hub's gaps, in small.
async function fixtures(gh:ReturnType<typeof fakeGitHub>,h:StartedHub,c:BusClient){
 // Issues worked only before the catalog: a review and an audit, never a triage.
 issue(gh,1,'Crash in the parser');
 done(h,1,'review',{ended:Date.parse('2026-09-01T00:00:00Z')});done(h,1,'audit-memory',{ended:Date.parse('2026-09-20T00:00:00Z')});
 // Worked before the catalog, its fix a Kinetic pull request (#30, a task's result).
 issue(gh,2,'Leak in the cache');
 done(h,2,'revise',{pull:30});
 kinetic(gh,30,90,sha('a'));
 // A triage without ACCEPT, and a Kinetic pull request that closes it (#31).
 issue(gh,3,'Slow join');
 done(h,3,'triage',{output:'Looked at it. It is the hash join.'});
 kinetic(gh,31,91,sha('b'),{body:'Fixes #3'});
 // A triage without ACCEPT and nothing else: the lead's to decide.
 issue(gh,4,'Odd output');
 done(h,4,'triage',{output:'Cannot tell what is wanted.'});
 // In flight, and held.
 issue(gh,5,'Busy');issue(gh,6,'Held');
 h.db.insert('pr_hold',{repo:repo.toLowerCase(),number:6,by:'lead',by_kind:'lead',why:'after the release',at:Date.now()});
 // People's pull requests from before people-pr-review: reviewed at an older head, at their head, the lead's
 // account's, a GitHub draft and one never touched.
 person(gh,10,frank,sha('1'));person(gh,11,frank,sha('2'));person(gh,12,lead0,sha('3'));person(gh,13,frank,sha('4'),{draft:true});person(gh,14,frank,sha('5'));
 // Kinetic's from before drafts: checks pending at a reviewed head, ready to merge, and a chain #25 ← #26 ← #27.
 kinetic(gh,21,81,sha('c'));kinetic(gh,22,82,sha('d'));
 gh.checkRuns.set(sha('c'),[{name:'ci',status:'in_progress',conclusion:null}]);
 kinetic(gh,25,6,sha('e'));kinetic(gh,26,7,sha('f'),{base:'kinetic/task-6'});kinetic(gh,27,8,sha('6'),{base:'kinetic/task-7'});
 // Another app's.
 list(gh).push({number:28,title:'Bump deps',labels:[],user:{id:99,login:'dependabot[bot]'},pr:{head:sha('7'),headRef:'dependabot/x'}});
 // Kinetic's own from before drafts, turned into a GitHub draft to hold it: the lead decides, never left waiting.
 list(gh).push({number:29,title:'Follow-up 29',labels:[],user:app,pr:{head:sha('9'),headRef:'kinetic/task-90',draft:true}});
 await h.hub.start();
 await review(h,c,10);
 list(gh).find(i=>i.number===10)!.pr!.head=sha('8');
 await review(h,c,11);await review(h,c,12);await review(h,c,21);await review(h,c,22);
 await give(h,repo,5,'triage');
 await c.next('task.assign');
}

test('a published partial writer with a claim stays accounted to the open pull request',async()=>{
 const {gh,h,lead}=await world();
 try{
  issue(gh,1,'Slow chains');
  const output='ACCEPT: deep case fast',triage=done(h,1,'triage',{output});
  h.db.update('task',{id:triage.id},{attempts:1});
  const ref=acceptanceSnapshot(triage.id,1,output)[0]!.ref;
  const writer=done(h,1,'fix',{pull:30,output:`CLAIM: ${ref} covered "Benchmark took 1 ms"\nSCOPE: partial`});
  h.db.update('task',{id:writer.id},{attempts:1,scope:'part'});
  h.hub.store.write(emit=>emit('task.acceptance',String(writer.id),{attempt:1,acceptance:{task:triage.id,attempt:1,refs:[ref],left_out:0}}));
  kinetic(gh,30,writer.id,sha('a'));
  await h.hub.start();
  const r=await h.tool(lead,'backlog',{accounted:true});
  const a=r.accounted.find((x:any)=>x.number===1);
  expect(a).toMatchObject({kind:'issue',reason:'fixed-by',ref:30});
  expect(a.evidence).toBeUndefined();
 }finally{await h.stop()}
});

test('every open item is an entry or accounted for with its reason: the gaps of a live hub, offline',async()=>{
 const {gh,h,lead}=await world({reads:50});
 try{
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await fixtures(gh,h,c);
  const r=await h.tool(lead,'backlog',{accounted:true});
  const open=list(gh).length;
  // entries + accounted = the open items, each once.
  const numbers=[...new Set<number>(r.entries.map((e:any)=>e.number)),...r.accounted.map((a:any)=>a.number)];
  expect(numbers.length).toBe(open);
  expect(new Set(numbers).size).toBe(open);
  expect(r.accounted_total).toBe(r.accounted.length);
  expect(r.projects[0]).toMatchObject({repo,open,entries:r.total,accounted:r.accounted_total});
  expect(r.accounted.filter((a:any)=>a.reason==='unclassified')).toEqual([]);
  const e=Object.fromEntries(r.entries.map((x:any)=>[x.number,x])),a=Object.fromEntries(r.accounted.map((x:any)=>[x.number,x]));
  expect(Object.keys(e).map(Number).sort((x,y)=>x-y)).toEqual([1,10,14,27,30,31]);
  // Worked before the catalog: a triage, with why.
  expect(e[1]).toMatchObject({kind:'issue',step:'triage',next_role:'triage',untriaged:true,people:true});
  expect(e[1].why).toBe('worked before the catalog: last audit-memory on 2026-09-20; no triage with acceptance criteria');
  // Accounted to the pull request that fixes it: a task's result, and one that closes it.
  expect(a[2]).toMatchObject({kind:'issue',reason:'fixed-by',ref:30});
  expect(a[3]).toMatchObject({reason:'fixed-by',ref:31});
  expect(a[4]).toMatchObject({reason:'lead-decides'});
  expect(a[4].detail).toContain('without PATHS or ACCEPT');
  expect(a[5]).toMatchObject({reason:'in-flight'});
  expect(a[5].detail).toContain('triage (task');
  expect(a[6]).toMatchObject({reason:'held'});
  // People's pull requests: a courtesy review at the new head and for the untouched one; reviewed, the lead's own, a GitHub draft.
  expect(e[10]).toMatchObject({kind:'pr',step:'review',next_role:'review',courtesy:true,people:true});
  expect(e[10].why).toMatch(new RegExp(`^a pull request by frank: Kinetic's last review \\(task \\d+\\) was at ${sha('1').slice(0,12)}, its head is ${sha('8').slice(0,12)} now$`));
  expect(e[14]).toMatchObject({step:'triage',next_role:'review',courtesy:true});
  expect(a[11]).toMatchObject({reason:'reviewed'});
  expect(a[11].detail).toContain('(approve)');
  expect(a[12]).toMatchObject({reason:'own'});
  expect(a[12].detail).toContain("the lead's account (morsel-ray)");
  expect(a[13]).toMatchObject({reason:'github-draft'});
  // Kinetic's from before drafts: what each waits for; a chain by its tip.
  expect(a[21]).toMatchObject({reason:'waits'});
  expect(a[21].detail).toContain('checks pending: ci');
  expect(a[22]).toMatchObject({reason:'ready-to-merge'});
  expect(a[25]).toMatchObject({reason:'chain-link',ref:27});
  expect(a[26]).toMatchObject({reason:'chain-link',ref:27});
  expect(e[27]).toMatchObject({step:'review',kinetic:{chain:[26,25]}});
  expect(e[30]).toMatchObject({step:'review',kinetic:{legacy:true}});
  expect(a[28]).toMatchObject({reason:'bot'});
  expect(a[29]).toMatchObject({reason:'lead-decides'});
  expect(a[29].detail).toContain("Kinetic's own pull request is a draft on GitHub");
  // The counts, and excluded as before.
  expect(r.accounted_counts).toMatchObject({'fixed-by':2,'chain-link':2,'in-flight':1,held:1});
  expect(r.excluded).toMatchObject({in_flight:1,held:1,asked:0,decided:0});
  // Without accounted: true, the counts only; capacity keeps the counts.
  const plain=await h.tool(lead,'backlog',{});
  expect(plain.accounted).toBeUndefined();
  expect(plain.accounted_total).toBe(r.accounted_total);
  expect((await h.tool(lead,'capacity',{})).backlog).toMatchObject({accounted_total:r.accounted_total,accounted_counts:r.accounted_counts});
  // A decision on an entry accounts for it as decided.
  await h.tool(lead,'backlog_decide',{decisions:[{repo,number:1,decision:'skip',why:'A duplicate of #4.'}]});
  const after=await h.tool(lead,'backlog',{accounted:true});
  expect(after.accounted.find((x:any)=>x.number===1)).toMatchObject({reason:'decided'});
  expect(after.accounted.find((x:any)=>x.number===1).detail).toContain('A duplicate of #4.');
  // The rule off: people's pull requests are not reviewed, and say so.
  h.hub.settings.set(repo,'rule:people-pr-review','off');
  const off=await h.tool(lead,'backlog',{accounted:true});
  for(const n of [10,14])expect(off.accounted.find((x:any)=>x.number===n)).toMatchObject({reason:'rule-off'});
  expect(writes(gh).filter(w=>!w.includes('/git/'))).toEqual([]);
 }finally{await h.stop()}
});

test('pr_status is read at most reads per pass, never read first; the rest are status-pending and read on the next passes',async()=>{
 const {gh,h,lead}=await world({reads:2});
 try{
  for(let n=20;n<25;n++)kinetic(gh,n,n,sha(String(n%10)));
  await h.hub.start();
  const counts:number[]=[];
  for(let pass=0;pass<4;pass++){
   const r=await h.tool(lead,'backlog',{accounted:true});
   expect(r.total+r.accounted_total).toBe(5);
   const pending=r.accounted.filter((x:any)=>x.reason==='status-pending');
   counts.push(pending.length);
   for(const p of pending)expect(p.detail).toMatch(/at most 2 pull requests from GitHub per pass/);
  }
  expect(counts).toEqual([3,1,0,0]);
 }finally{await h.stop()}
});

const designReport='PATHS: none\n'+['API','Lifetime','Errors','Recovery','Scope'].map(c=>'ACCEPT: '+c).join('\n');

test('auto-fill leaves a completed design alone across restart, until a person requests implementation',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'triage-')),gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 issue(gh,1,'Design an API');
 const start=()=>startHub({db:new Rdb({dir}),fake:gh,catalog:true,autofill:true,backlog:{refreshMs:0,minMs:0},idle:{delayMs:10,quietMs:0,fillWaitMs:0}});
 let h=await start();
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
  const backlog=()=>h.tool(lead,'backlog',{accounted:true});
  done(h,1,'design');
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await finish(c,designReport);
  await until(()=>events(h,'hub.idle').length>0||events(h,'action.autofill').length>1);
  expect(events(h,'action.autofill').map(e=>e.role)).toEqual(['triage']);
  expect(await backlog()).toMatchObject({entries:[],accounted:[{number:1,reason:'complete'}]});
  await h.stop();h.db.close();
  h=await start();
  // Both ordinary plans must take free slots on the same pass that leaves #1 alone.
  issue(gh,2,'Criteria only');issue(gh,3,'Unknown files');
  done(h,2,'triage',{output:'ACCEPT: parses'});
  done(h,3,'triage',{output:'PATHS: unknown\nACCEPT: saves'});
  await h.hub.start();
  const r=await backlog();
  expect(r.accounted).toMatchObject([{number:1,reason:'complete'}]);
  expect(r.entries.map((e:any)=>e.number).sort()).toEqual([2,3]);
  for(const e of r.entries)expect(e).toMatchObject({step:'fix',paths:[],accept:1});
  // Replay the fix the old scheduler would have selected from the five criteria.
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'bob',pin:'test'};
  const stale={...r.entries[0],number:1,accept:5,assign,takers:[assign]};
  const lookups=()=>gh.calls.filter(c=>c===`GET /repos/${repo}/issues/1`).length;
  const before=lookups();
  for(const entry of [stale,{...stale,step:'triage',next_role:'triage'}]){
   expect(await filler.fill({entries:[entry]},()=>true,h.hub.backlog.drafted)).toEqual({opened:[],left:[]});
  }
  expect(lookups()).toBe(before);
  const d=await h.connect(h.pairNode({login:'bob',id:8}));
  await d.request('ready',{agents:3,projects:'all'});
  await until(()=>events(h,'action.autofill').length>=3);
  expect(events(h,'action.autofill').map(e=>[e.number,e.role]).sort()).toEqual([[1,'triage'],[2,'fix'],[3,'fix']]);
  await d.next('task.assign');await d.next('task.assign');
  await h.webhook('issue_comment',{action:'created',repository:{id:100,full_name:repo,private:false},installation:{id:9},sender:erin,
   issue:(gh.payload('opened',repo,1) as any).issue,comment:{id:61,user:erin,body:'Please implement this.',html_url:`https://github.com/${repo}/issues/1#issuecomment-61`}});
  expect((await backlog()).entries).toMatchObject([{number:1,step:'relook',next_role:'triage'}]);
  await h.tool(lead,'item_give',{repo,number:1,role:'triage',why:'Implementation requested.'});
  await finish(d,'PATHS: src/api.ts\nACCEPT: exports the API');
  expect(await d.next('task.assign')).toMatchObject({number:1,role:{name:'fix'}});
 }finally{await h.stop();h.db.close();rmSync(dir,{recursive:true,force:true})}
});

test('a stale automatic triage cannot reopen a design completed during dispatch',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 issue(gh,1,'Design an API');
 const h=await startHub({fake:gh,catalog:true,autofill:true,backlog:{refreshMs:0,minMs:0},idle:{delayMs:10,quietMs:0,fillWaitMs:0}});
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray');
  done(h,1,'design');
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  const slow=gh.hold(`GET /repos/${repo}/issues/1`);
  try{
   await c.request('ready',{agents:1,projects:'all'});
   await slow.reached;
   await h.tool(lead,'item_give',{repo,number:1,role:'triage',why:'Verify the finished design.'});
   await finish(c,'PATHS: none\nACCEPT: design specifies ownership');
  }finally{slow.release()}
  await until(()=>events(h,'hub.idle').length>0||events(h,'action.autofill').length>0);
  expect(events(h,'action.autofill')).toEqual([]);
  expect(h.db.find('task',{repo,number:1})).toHaveLength(2);
 }finally{await h.stop()}
});

test('a stale fix selection cannot override PATHS: none during dispatch, but the lead can still give a writer',async()=>{
 const {gh,h,lead}=await world();
 try{
  issue(gh,1,'Design');
  done(h,1,'triage',{output:'ACCEPT: old plan'});
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const entry=(await h.hub.backlog.report({})).entries[0]!;
  expect(entry.step).toBe('fix');
  const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
  const assign={name:'alice',pin:'test'},slow=gh.hold(`GET /repos/${repo}/issues/1`);
  const result=filler.fill({entries:[{...entry,assign,takers:[assign]}]},()=>true,h.hub.backlog.drafted);
  try{
   await slow.reached;
   done(h,1,'triage',{output:designReport});
  }finally{slow.release()}
  expect((await result).opened).toEqual([]);
  expect(h.hub.coord.liveTasks(repo,1)).toEqual([]);
  await h.tool(lead,'item_give',{repo,number:1,role:'fix',why:'Implement the design.'});
  expect((await c.next('task.assign')).instructions).toContain('- API\n- Lifetime\n- Errors\n- Recovery\n- Scope');
 }finally{await h.stop()}
});

test('auto-fill: the triage of an issue worked before the catalog and the courtesy review of a person\'s pull request at its new head',async()=>{
 const {gh,h}=await world({autofill:true});
 try{
  issue(gh,1,'Crash in the parser');
  done(h,1,'audit-memory');
  person(gh,10,frank,sha('1'));
  done(h,10,'review',{kind:'pr',ref:sha('9')});
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:2,projects:'all'});
  await until(()=>events(h,'action.autofill').length===2);
  expect(events(h,'action.autofill').map(e=>[e.number,e.role,e.step]).sort((x,y)=>x[0]-y[0])).toEqual([[1,'triage','triage'],[10,'review','review']]);
  const r10=h.hub.coord.liveTasks(repo,10)[0]!;
  expect(r10).toMatchObject({kind:'pr',role:'review',origin:'hub',ref:sha('1')});
  expect(r10.why).toContain('its head is');
 }finally{await h.stop()}
});

test('the board: a project\'s backlog for its maintainers and the operators, every open item with its next step or why',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,operators:['boss'],backlog:{refreshMs:0,minMs:0}});
 try{
  for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
  issue(gh,1,'Crash');issue(gh,2,'Busy');
  await h.hub.start();
  await give(h,repo,2,'triage');
  const boss=await h.board(h.signIn('boss',1));
  const b=await boss.request('project.backlog',{repo});
  expect(b).toMatchObject({repo,total:1,accounted_total:1,entries:[{number:1,step:'triage'}],accounted:[{number:2,reason:'in-flight'}]});
  const stranger=await h.board(h.signIn('mallory',2));
  await expect(stranger.request('project.backlog',{repo})).rejects.toThrow('see its backlog');
  // The whole hub's, for "Agents and work": the operators only, with the free and running slots.
  const all=await boss.request('hub.backlog',{});
  expect(all).toMatchObject({free:0,running:0,nodes:0,queue:{open:1},total:1,entries:[{repo,number:1}],accounted:[{repo,number:2,reason:'in-flight'}],projects:[{repo,open:2}]});
  await expect(stranger.request('hub.backlog',{})).rejects.toThrow('Only the hub\'s operators');
  // #458: an item that waits for a person's answer says whose, and since when.
  await h.tool(h.token('brain'),'ask',{who:'maintainers',text:'One value, or one for each row?',room:`#${repo}/1`});
  const waits=(await boss.request('hub.backlog',{})).accounted.find((x:any)=>x.number===1);
  expect(waits).toMatchObject({reason:'asked'});
  expect(waits.detail).toMatch(/^a question to people in its room waits for an answer: @maintainers, since .*\d\d:\d\d/);
  await boss.close();await stranger.close();
 }finally{await h.stop()}
});

test('a triage or a review that ended without a result is the lead\'s to try again, never reopened by itself',async()=>{
 const {gh,h,lead}=await world();
 try{
  issue(gh,1,'Crash');
  h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'triage',title:'t',state:'abandoned',created_at:Date.now(),ended_at:Date.now()});
  person(gh,10,frank,sha('1'));
  h.db.insert('task',{repo,kind:'pr',number:10,ref:sha('1'),role:'review',title:'t',state:'cancelled',created_at:Date.now(),ended_at:Date.now()});
  await h.hub.start();
  const r=await h.tool(lead,'backlog',{accounted:true});
  expect(r.entries).toEqual([]);
  expect(r.accounted.map((x:any)=>[x.number,x.reason])).toEqual([[1,'lead-decides'],[10,'lead-decides']]);
  expect(r.accounted[0].detail).toContain('ended abandoned');
  expect(r.accounted[1].detail).toContain('ended cancelled');
 }finally{await h.stop()}
});

test('#3021: a skip on a person\'s pull request ends with a push, though the pushed commit is dated before the skip',async()=>{
 const {gh,h,lead}=await world();
 try{
  const old='2026-10-01T00:00:00Z';
  for(const c of ['1','2'])gh.commits.set(sha(c),{tree:'',parents:[],message:`commit ${c}`,date:old});
  person(gh,10,frank,sha('1'));
  done(h,10,'review',{kind:'pr',ref:sha('9')});
  await h.hub.start();
  let r=await h.tool(lead,'backlog',{});
  expect(r.entries.find((e:any)=>e.number===10)).toMatchObject({step:'review',courtesy:true});
  await h.tool(lead,'backlog_decide',{decisions:[{repo,number:10,decision:'skip',why:'Read at its last head; nothing new.'}]});
  r=await h.tool(lead,'backlog',{accounted:true});
  expect(r.entries.find((e:any)=>e.number===10)).toBeUndefined();
  expect(r.accounted.find((x:any)=>x.number===10)).toMatchObject({reason:'decided'});
  // The author pushes a commit made yesterday: its date is older than the skip, the push is not.
  await Bun.sleep(5);
  list(gh).find(i=>i.number===10)!.pr!.head=sha('2');
  await h.webhook('pull_request',gh.payload('synchronize',repo,10));
  r=await h.tool(lead,'backlog',{});
  expect(r.entries.find((e:any)=>e.number===10)).toMatchObject({step:'review',was:{decision:'skip'}});
 }finally{await h.stop()}
});

test('a chain whose bottom conflicts with the project\'s branch, its tip ready against the link below: the lead\'s to decide, not left waiting',async()=>{
 const {gh,h,lead}=await world({reads:50});
 try{
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  kinetic(gh,25,6,sha('e'));kinetic(gh,26,7,sha('f'),{base:'kinetic/task-6'});kinetic(gh,27,8,sha('6'),{base:'kinetic/task-7'});
  list(gh).find(i=>i.number===25)!.pr!.mergeableState='dirty';
  list(gh).find(i=>i.number===27)!.pr!.mergeableState='clean';
  await h.hub.start();
  await review(h,c,27);
  const r=await h.tool(lead,'backlog',{accounted:true});
  const a=Object.fromEntries(r.accounted.map((x:any)=>[x.number,x]));
  expect(a[25]).toMatchObject({reason:'chain-link',ref:27});
  expect(a[27]).toMatchObject({reason:'lead-decides'});
  expect(a[27].detail).toContain('stacked on #25, which conflicts with main');
 }finally{await h.stop()}
});

test('lead_actions: zero capacity and empty backlog; receipt and restart preserve the same directed episode',async()=>{
 const {gh,h,lead}=await world();
 try{
  issue(gh,1,'Crash');
  h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'triage',title:'t',state:'abandoned',created_at:Date.now(),ended_at:Date.now()});
  await h.hub.start();
  expect((await h.tool(lead,'backlog',{})).entries).toEqual([]);
  const wakes=()=>h.hub.store.since(0).filter(e=>e.type==='room.message'&&e.data.action);
  const {actions}=await h.tool(lead,'lead_actions',{});
  expect(actions).toMatchObject([{number:1,reason:'lead-decides',owner:'lead',age_ms:expect.any(Number),next:expect.any(String),acknowledged:false}]);
  const id=actions[0].id;
  expect(wakes().map(e=>e.data)).toMatchObject([{mentions:['lead'],action:id}]);
  expect((await h.tool(lead,'lead_actions',{ack:id})).actions[0].acknowledged).toBe(true);
  h.hub.actions.stop();
  const {leadActions}=await import('./lead-actions');
  const restarted=leadActions(h.hub.store,h.hub.coord,h.hub.backlog,()=>{});
  try{expect(await restarted.list()).toMatchObject([{id,acknowledged:true}]);expect(wakes()).toHaveLength(1)}finally{restarted.stop()}
 }finally{await h.stop()}
});

test('lead_actions: immediate writer handoff, disconnect and reconnect; busy is not ineligible',async()=>{
 const {gh,h,lead}=await world();
 try{
  issue(gh,1,'Crash');await h.hub.start();
  const list=()=>h.hub.actions.list();
  const worker=await h.connect(h.pairNode({login:'frank',id:9}));
  const ready=(agents:number)=>worker.request('ready',{agents,projects:'all'});
  await ready(1);
  h.hub.coord.open({repo,kind:'issue',number:2,ref:'a'.repeat(40),base:'main',role:'fix',title:'busy',authorId:5});
  await worker.next('task.assign');
  h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'review',title:'review',state:'done',created_at:Date.now(),ended_at:Date.now()});
  const t=h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'fix',title:'fix',state:'open',created_at:Date.now()});
  expect(await list()).toEqual([]);
  expect(h.hub.store.since(0).filter(e=>e.type==='hub.actionable')).toEqual([]);
  await ready(0);
  const [a]=await list();
  expect(a).toMatchObject({reason:'no-eligible-node',task:t.id});
  await ready(1);expect(await list()).toEqual([]);
  await ready(0);
  expect((await list())[0].id).not.toBe(a.id);
 }finally{await h.stop()}
});

test('lead_actions: cross-project prerequisites use explicit merge evidence; startup reconciles without an idle slot',async()=>{
 const {gh,h}=await world();
 try{
  issue(gh,1,'Crash');await h.hub.start();
  h.db.insert('draft',{repo,number:1,base_ref:'main',state:'open',question:42,created_at:1,updated_at:1});
  const {graph}=await import('./graph');
  for(const number of [2,3]){
   h.db.insert('item',{repo:'lib/parser',number,kind:'pr',title:'Fix',labels:'[]',url:'',state:'closed',merged:number===3?1:0,updated_at:1});
   graph(h.hub.store).link({from:`lib/parser#${number}`,to:`${repo}#1`,kind:'blocks',why:'parser',by:'lead'});
  }
  await until(()=>events(h,'hub.actionable').length>0,5000);
  expect(await h.hub.actions.list()).toMatchObject([{reason:'out-of-rounds',upstream:[
   {path:[`item:${repo}#1`,'item:lib/parser#2'],state:'closed'},
   {path:[`item:${repo}#1`,'item:lib/parser#3'],state:'merged'},
  ]}]);
 }finally{await h.stop()}
});

// #383: no task opened the replacement. Its review and both cancellations are independent.
async function replacement(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'trunk'});
 let now=Date.now();
 const backlog={minMs:30_000,reads:1};
 const h=await startHub({fake:gh,autofill:false,now:()=>now,backlog});
 for(const role of ['triage','fix','review'])h.hub.coord.defineRole(role,role);
 createToken(h.db,'lead',now,'lead',lead0.login);
 issue(gh,1,'Cancelled triage');issue(gh,2,'Cancelled writer');
 done(h,1,'triage');done(h,2,'triage',{output:'ACCEPT: it works'});done(h,2,'fix');
 for(const number of [1,2])h.db.update('task',{number,role:number===1?'triage':'fix'},{state:'cancelled',target:'trunk'});
 person(gh,10,lead0,sha('a'));
 const pull=list(gh).at(-1)!;
 pull.pr!.updatedAt='2026-12-02T00:00:00Z';
 pull.body='Fixes #1, fixes #2';
 done(h,10,'review',{kind:'pr',ref:sha('a'),output:'VERDICT: changes'});
 await h.hub.start();
 async function pass(covered:boolean,advance=1900_000){
  now+=advance;
  const r=await h.hub.backlog.list({repo});
  expect(r.entries.filter(e=>e.kind==='issue')).toEqual([]);
  expect(r.accounted.filter(a=>a.kind==='issue').map(a=>[a.number,a.reason,a.ref])).toEqual(
   [1,2].map(n=>[n,covered?'fixed-by':'lead-decides',covered?10:undefined]));
  expect(r.leads.filter(l=>l.kind==='issue')).toHaveLength(covered?0:2);
  return r;
 }
 return {gh,h,pull,pr:pull.pr!,pass,advance:()=>{now+=1900_000}};
}

test('lead replacement covers cancelled triage and writer only while open, linked, ready and reviewed at head',async()=>{
 const {gh,h,pull,pr,pass,advance}=await replacement();
 try{
  gh.calls.length=0;
  expect((await pass(true)).accounted.find(a=>a.number===10)?.reason).toBe('own');
  expect(gh.calls.filter(c=>c===`GET /repos/${repo}/pulls/10`)).toHaveLength(1);
  expect(gh.calls.filter(c=>/\/issues\/[12]\b/.test(c))).toEqual([]);
  pr.draft=true;
  expect((await pass(false)).accounted.find(a=>a.number===10)?.reason).toBe('github-draft');
  pr.draft=false;await pass(true);
  pull.title='Fixes #1, fixes #2';pull.body='Part of #1, see #2';await pass(false);
  pull.body='Fixes #3';await pass(false);
  pull.body='Fixes #1, fixes #2';await pass(true);
  pr.base='feature';await pass(false);
  pr.base='trunk';await pass(true);
  pull.state='closed';await pass(false);
  pull.state='open';await pass(true);
  pr.head=sha('b');
  expect((await pass(false)).entries).toMatchObject([{number:10,step:'review'}]);
  h.db.update('task',{number:10},{ref:pr.head,state:'open',ended_at:null});
  expect((await pass(true)).accounted.find(a=>a.number===10)?.reason).toBe('in-flight');
  h.db.update('task',{number:10},{state:'failed',ended_at:Date.now()});
  expect((await pass(false)).accounted.find(a=>a.number===10)?.reason).toBe('lead-decides');
  h.db.update('task',{number:10},{state:'cancelled'});await pass(false);
  h.db.update('task',{number:10},{state:'done'});
  await pass(true);
  pr.merged=true;pull.state='closed';await pass(false);
  list(gh)[0]!.state='closed';advance();
  expect((await h.hub.backlog.list({repo})).accounted.map(a=>a.number)).toEqual([2]);
 }finally{await h.stop()}
});

test('lead replacement needs a verified closing link, author and current review, independent of findings and holds',async()=>{
 const {gh,h,pull,pass}=await replacement();
 try{
  pull.title='Fixes #1, fixes #2';
  for(const body of ['See #1 and #2','Partial work on #1, #2','`Fixes #1, fixes #2`','<!-- Fixes #1, fixes #2 -->','Fixes #1, fixes #2\nSCOPE: partial']){
   pull.body=body;await pass(false);
  }
  pull.body='Fixes #1, fixes #2';
  const get=h.hub.prs.get;
  h.hub.prs.get=async(...args)=>({...await get(...args),author:null});
  await pass(false);
  h.hub.prs.get=get;
  pull.user=frank;await pass(false);
  pull.user=lead0;
  pull.updated='2026-12-03T00:00:00Z';pull.pr!.updatedAt='2026-12-02T00:00:00Z';
  await pass(false);
  pull.pr!.updatedAt=pull.updated;
  h.db.update('task',{kind:'issue'},{target:'release'});await pass(false);
  h.db.update('task',{kind:'issue'},{target:'trunk'});
  h.db.update('task',{number:10},{stale_at:Date.now()});await pass(false);
  h.db.update('task',{number:10},{stale_at:null,role:'fix'});await pass(false);
  h.db.update('task',{number:10},{role:'review'});
  h.db.insert('pr_hold',{repo,number:10,by:'lead',by_kind:'lead',why:'wait',at:Date.now()});
  await pass(true);
  const status=h.hub.backlog.peek(repo,10)!.s!;
  expect(status.blockers.map(b=>b.kind)).toEqual(expect.arrayContaining(['held','verdict-changes']));
  expect(status.roles[0]).toMatchObject({verdict:'changes',current:true});
  h.db.update('token',{name:'lead'},{revoked_at:Date.now()});await pass(false,0);
  expect(writes(gh)).toEqual([]);
 }finally{await h.stop()}
});

test('lead replacement cannot use a failed refresh, an invalidated read or a status past the read budget',async()=>{
 const {gh,h,pass}=await replacement();
 try{
  await pass(true);
  gh.limits.fail={call:`GET /repos/${repo}/pulls/10`,status:502,times:1};
  await pass(false);
  expect(h.hub.backlog.peek(repo,10)?.error).toContain('502');
  await pass(false,0);
  await pass(true);
  const invalidate=()=>h.hub.store.write(emit=>emit('item.updated',`${repo}#10`,{repo,number:10,kind:'pr'}));
  invalidate();await pass(false,0);
  const get=h.hub.prs.get;
  h.hub.prs.get=async(...args)=>{const s=await get(...args);invalidate();return s};
  await pass(false);
  h.hub.prs.get=get;
  await pass(true);
  person(gh,9,frank,sha('b'));done(h,9,'review',{kind:'pr',ref:sha('b')});
  gh.calls.length=0;
  await pass(false);
  expect(gh.calls.filter(c=>/\/pulls\/\d+$/.test(c))).toEqual([`GET /repos/${repo}/pulls/9`]);
  await pass(true,0);
 }finally{await h.stop()}
});

test('lead replacement read overtaken by an unlink cannot restore coverage',async()=>{
 const {h,pull,pass}=await replacement();
 try{
  await pass(true);
  const get=h.hub.prs.get;
  h.hub.prs.get=async(...args)=>{
   const s=await get(...args);
   h.hub.prs.get=get;
   pull.body='See #1 and #2';
   await pass(false);
   return s;
  };
  await pass(false);
  await pass(false,0);
 }finally{await h.stop()}
});

for(const [what,body,covered] of [
 ['adjacent mention','Fixes #1\n#2 is still outstanding',[1]],
 ['shared keyword','Fixes #1, #2',[1]],
 ['inline boundary','Fixes `parser()` #1',[]],
 ['fence boundary','Fixes\n```\nexample\n```\n#1',[]],
 ['indented code','    Fixes #1',[]],
 ['HTML code','<code>Fixes #1</code>',[]],
 ['HTML pre','<pre>Fixes #1</pre>',[]],
 ['partial declaration','Partial work on #1\nFixes #1, fixes #2',[2]],
 ['tilde fence','~~~md\nFixes #1, fixes #2\n~~~',[]],
 ['same repository','Fixes Octo/Project#1, fixes octo/project#2',[1,2]],
 ['other repository','Fixes other/project#1, closes #2',[2]],
] as const)test(`lead replacement requires a visible closing keyword per issue: ${what}`,async()=>{
 const {h,pull,advance}=await replacement();
 try{
  pull.body=body;advance();
  const r=await h.hub.backlog.list({repo});
  expect(r.accounted.filter(a=>a.reason==='fixed-by').map(a=>a.number)).toEqual([...covered]);
  expect(r.leads.filter(l=>l.kind==='issue')).toHaveLength(2-covered.length);
  const status=h.hub.backlog.peek(repo,10)!.s!;
  if(what==='same repository')expect(status.linked_issues).toEqual([]);
  if(what==='shared keyword')expect(status.linked_issues).toEqual([1,2]);
 }finally{await h.stop()}
});

for(const what of ['missing date','newer retarget','same date retarget','same date push','conflict'])test(`lead replacement rejects stale status: ${what}`,async()=>{
 const {h,gh,pull,pr,pass}=await replacement();
 try{
  pull.updated=pr.updatedAt;
  await pass(true);
  if(what==='missing date')delete pr.updatedAt;
  else{
   const original={...pr};
   if(what==='newer retarget')pr.updatedAt='2026-12-03T00:00:00Z';
   const send=()=>h.webhook('pull_request',gh.payload('edited',repo,10,{sender:lead0}));
   if(what==='conflict')await send();
   if(what==='same date push')pr.head=sha('b');else pr.base='feature';
   await send();
   pull.pr={...original};
  }
  await pass(false);
  pull.pr!.updatedAt='2026-12-04T00:00:00Z';
  await pass(true);
 }finally{await h.stop()}
});

// Coverage only adds fixed-by: without it, a cancellation leaves the issue as it was before #383,
// whether no pull request ever linked it or the link went away.
test('lead replacement only replaces the decision while it covers: a plan or a comment stands without it',async()=>{
 const {h,pull,advance}=await replacement();
 try{
  h.db.update('task',{number:1},{state:'done',output:'ACCEPT: old plan'});
  done(h,1,'triage');
  h.db.update('task',{number:1,output:'Done.'},{state:'cancelled',target:'trunk'});
  h.hub.store.write(emit=>emit('item.commented',repo+'#2',{repo,number:2,kind:'issue',comment:{author:erin.login}}));
  const uncovered=async()=>{
   advance();
   const r=await h.hub.backlog.list({repo});
   expect(r.entries.filter(e=>e.kind==='issue').map(e=>[e.number,e.step,e.people])).toEqual([[1,'fix',true],[2,'relook',true]]);
   expect(r.accounted.filter(a=>a.kind==='issue')).toEqual([]);
  };
  pull.body='No closing link';
  await uncovered();
  pull.body='Fixes #1, fixes #2';
  advance();
  const r=await h.hub.backlog.list({repo});
  expect(r.entries.filter(e=>e.kind==='issue')).toEqual([]);
  expect(r.accounted.filter(a=>a.kind==='issue').map(a=>[a.number,a.reason,a.ref])).toEqual([[1,'fixed-by',10],[2,'fixed-by',10]]);
  pull.body='Unlinked';
  await uncovered();
 }finally{await h.stop()}
});

test('lead replacement cannot return on an older snapshot after a dated unlink',async()=>{
 const {h,pull,pr,pass}=await replacement();
 try{
  await pass(true);
  pr.updatedAt='2026-12-03T00:00:00Z';pull.body='No longer linked';
  await pass(false);
  pr.updatedAt='2026-12-02T00:00:00Z';pull.body='Fixes #1, fixes #2';
  await pass(false);
  await pass(false);
  pr.updatedAt='2026-12-04T00:00:00Z';
  await pass(true);
 }finally{await h.stop()}
});

for(const what of ['newer list','newer draft','newer draft then ready at same date','body edit','GraphQL head','GraphQL draft'])test(`lead replacement waits for consistent evidence: ${what}`,async()=>{
 const {h,gh,pull,pr,pass}=await replacement();
 try{
  const a='2026-12-02T00:00:00Z',b='2026-12-03T00:00:00Z';
  pull.updated=pr.updatedAt=a;
  const verdict={headRefOid:sha('a'),mergeStateStatus:'CLEAN'};
  gh.graphql.set(repo+'#10',verdict);
  let retry='2026-12-02T00:00:01Z';
  if(what==='GraphQL head')verdict.headRefOid=sha('b');
  else if(what==='GraphQL draft')verdict.mergeStateStatus='DRAFT';
  else{
   await pass(true);
   if(what==='body edit'){
    const links=pull.body;
    pull.body='No longer linked';
    await h.webhook('pull_request',gh.payload('edited',repo,10,{sender:lead0,changes:{body:{from:links}}}));
    pull.body=links;
   }else{
    pull.updated=b;pr.draft=what!=='newer list';
    gh.calls.length=0;
    await pass(false,310_000);
    expect(gh.calls).not.toContain(`GET /repos/${repo}/pulls/10`);
    retry=pr.draft?'2026-12-03T00:00:01Z':b;
    pull.updated=a;pr.draft=false;
   }
  }
  if(what.startsWith('GraphQL'))h.db.insert('pr_hold',{repo,number:10,by:'lead',by_kind:'lead',why:'wait',at:Date.now()});
  await pass(false);
  if(what.startsWith('GraphQL')){
   const status=h.hub.backlog.peek(repo,10)!.s!;
   expect(status.blockers.map(b=>b.kind)).toEqual(expect.arrayContaining(['held','verdict-changes','mergeability-unknown']));
  }
  verdict.headRefOid=sha('a');verdict.mergeStateStatus='CLEAN';
  if(what==='newer draft then ready at same date'){pull.updated=pr.updatedAt=b;await pass(false)}
  pull.updated=pr.updatedAt=retry;
  await pass(true);
 }finally{await h.stop()}
});

test('lead replacement keeps only closing links confirmed by the full edited body',async()=>{
 const {h,gh,pull,pass,advance}=await replacement();
 try{
  await pass(true);
  const links=pull.body;
  pull.body='Description. '.repeat(100)+'\nFixes #2';
  await h.webhook('pull_request',gh.payload('edited',repo,10,{sender:lead0,changes:{body:{from:links}}}));
  const edited=pull.body;
  pull.body=links;
  await h.webhook('pull_request',gh.payload('edited',repo,10,{sender:lead0,changes:{body:{from:edited}}}));
  advance();
  const r=await h.hub.backlog.list({repo});
  expect(r.accounted.filter(a=>a.kind==='issue').map(a=>[a.number,a.reason])).toEqual([[1,'lead-decides'],[2,'fixed-by']]);
 }finally{await h.stop()}
});

test('merged parts report only delivered claims, keeping residuals, unknowns and conflicting reports',async()=>{
 const {gh,h,lead}=await world();
 try{
  issue(gh,1,'Slow chains');
  const output='ACCEPT: deep case fast\nACCEPT: shallow case fast\nACCEPT: row bind\nACCEPT: shared slots';
  const triage=done(h,1,'triage',{output});
  h.db.update('task',{id:triage.id},{attempts:1});
  const refs=acceptanceSnapshot(triage.id,1,output).map(c=>c.ref);
  const part=(pull:number,output:string,attempt=1)=>{
   const {id}=done(h,1,'fix',{pull,output});
   h.db.update('task',{id},{attempts:1,scope:'part',merged_at:Date.now()});
   if(attempt)h.hub.store.write(emit=>emit('task.acceptance',String(id),{attempt,acceptance:{task:triage.id,attempt:1,refs,left_out:0}}));
   return id;
  };
  const deep=`CLAIM: ${refs[0]} covered "Nesting took 1 ms"`,shallow=`CLAIM: ${refs[1]} covered "1 ms"`;
  const first=part(30,[deep,`CLAIM: ${refs[2]} remaining "No fixture"`,`CLAIM: ${refs[3]} partial "Scalar only"`,'FAIL: shallow case fast'].join('\n'));
  await h.hub.start();
  const read=async()=> (await h.tool(lead,'backlog',{accounted:true})).accounted.find((a:any)=>a.number===1).evidence;
  const before=await read();
  expect(before.unclaimed_accept).toEqual(['shallow case fast','row bind','shared slots']);
  expect(before.criteria.map((c:any)=>c.status)).toEqual(['covered','unknown','remaining','partial']);
  const action=async()=> (await h.hub.actions.list()).find(a=>a.number===1)!;
  const id=(await action()).id;
  part(31,shallow,0);
  part(32,shallow,2);
  part(33,`CLAIM: ${refs[1]} covered\nCLAIM: ${refs[1]} verified "ok"\n${shallow.slice(0,-1)}`);
  part(34,'CLAIM:\nCHECKED: shallow case fast\n'+shallow);
  const superseded=part(36,shallow);
  h.hub.store.write(emit=>emit('task.reopened',String(superseded),{from:'done'}));
  h.db.update('task',{id:superseded},{attempts:2});
  h.hub.store.write(emit=>emit('task.acceptance',String(superseded),{attempt:2,acceptance:{task:triage.id,attempt:1,refs,left_out:0}}));
  const next=part(35,deep+'\n'+`CLAIM: ${refs[0]} remaining "ARM fails"`);
  const after=await read();
  expect(after.criteria.map((c:any)=>c.status)).toEqual(['conflict','unknown','remaining','partial']);
  expect(after.criteria[0].claims).toEqual([
   {task:first,attempt:1,pull:30,report:`kinetic://tasks/${first}`,disposition:'covered',evidence:'Nesting took 1 ms'},
   {task:next,attempt:1,pull:35,report:`kinetic://tasks/${next}`,disposition:'remaining',evidence:'ARM fails'}]);
  expect(after.reports.map((r:any)=>r.pull)).toEqual([30,31,32,33,34,35]);
  expect(after.claims_omitted).toBe(true);
  expect((await action()).id).toBe(id);
  expect((await action()).evidence).toEqual(after);
  const long='x'.repeat(495)+'😀'.repeat(10);
  part(37,(`CLAIM: ${refs[1]} partial "${long}"\n`).repeat(20)+shallow);
  for(let pull=38;pull<52;pull++)part(pull,'No claims.');
  const bounded=await read();
  expect(bounded.reports).toHaveLength(20);
  expect(bounded.reports_left_out).toBe(1);
  expect(bounded.criteria[1].claims).toHaveLength(1);
  expect(bounded.criteria[1].claims[0].evidence).toBe('x'.repeat(495)+' […]');
  expect(bounded.criteria[1].status).toBe('partial');
  h.db.update('task',{id:triage.id},{attempts:2});
  expect((await read()).criteria.every((c:any)=>c.status==='unknown')).toBe(true);
 }finally{await h.stop()}
});
