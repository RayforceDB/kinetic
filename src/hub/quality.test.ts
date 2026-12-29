import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';
import {acceptanceLeftOut,acceptanceSaid,acceptanceSnapshot,claimsSaid,evidenceSaid,noImplementation,overlap,pathsSaid,shownCriterion,touches} from './quality';
import {checkFromHub} from '../shared/bus';

// Quality over quantity (HUB.md, Independence and evidence): triage first, overlaps between live work,
// reviews on another node with evidence, continuity of a draft's writer, and outcomes in metrics.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');

async function world(o:{rules?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','src/b.ts':'export const b=1;\n','README.md':'# Project\n'}});
 for(const number of [6,7,8])gh.items.get(repo)!.push({number,title:`Issue ${number}`,labels:[],user});
 const h=await startHub({fake:gh,operators:['boss']});
 if(o.rules!==false)h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
 await h.hub.start();
 h.hub.coord.defineRole('triage','Triage the issue: end with PATHS and ACCEPT lines.');
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 return {gh,h,lead};
}
const node=async(h:StartedHub,login:string,id:number,agents=1)=>{
 const c=await h.connect(h.pairNode({login,id}));
 await c.request('ready',{agents,projects:'all',drafts:true});
 return c;
};
// The lead gives an issue a role: the hub opens the task itself.
async function give(h:StartedHub,_gh:ReturnType<typeof fakeGitHub>,token:string,number:number,role:string,extra:Record<string,unknown>={}){
 return h.tool(token,'item_give',{repo,number,role,why:'A person asked in the room.',...extra});
}
async function done(h:StartedHub,c:BusClient,a:any,output:string,patch='',agent?:string){
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch,...agent?{agent}:{}});
 await h.hub.publish.idle();
 await Bun.sleep(20);
}

test('a criterion is read whole, the first 20 of them, the rest counted; shortened for display only, never within a character',()=>{
 const long='a'.repeat(499)+'😀 and a final condition';
 expect(acceptanceSaid(`ACCEPT: ${long}`)).toEqual([long]);
 const n=(n:number)=>Array.from({length:n},(_,i)=>`ACCEPT: c${i}\nACCEPT:`).join('\n');
 expect([acceptanceSaid(n(20)).length,acceptanceLeftOut(n(20)),acceptanceSaid(n(23)).length,acceptanceLeftOut(n(23)),acceptanceLeftOut(null)]).toEqual([20,0,20,3,0]);
 expect(shownCriterion('😀'.repeat(250))).toBe('😀'.repeat(250));
 for(let i=490;i<=500;i++){
  const s=shownCriterion('a'.repeat(i)+'😀'.repeat(20));
  expect(s.isWellFormed()).toBe(true);
  expect(s.length).toBeLessThanOrEqual(500);
  expect(s).toEndWith(' […]');
 }
});

const plan='ACCEPT: deep case fast\nACCEPT: shallow case fast';
test('claims pin the triage task, attempt, order and full text, including duplicate positions',()=>{
 const assigned=acceptanceSnapshot(3272,1,plan);
 expect(acceptanceSnapshot(3272,1,plan)).toEqual(assigned);
 expect(assigned.map(c=>c.text)).toEqual(acceptanceSaid(plan));
 const report=`CLAIM: ${assigned[0]!.ref} covered "10 ms down to 1 ms"`;
 for(const other of [acceptanceSnapshot(3273,1,plan),acceptanceSnapshot(3272,2,plan),
  acceptanceSnapshot(3272,1,plan.split('\n').reverse().join('\n')),acceptanceSnapshot(3272,1,plan+' too'),
  assigned.slice(1),[]])expect(claimsSaid(report,other).claims).toEqual([]);
 const long='ACCEPT: '+'😀'.repeat(260);
 const [a,b]=acceptanceSnapshot(3272,1,long+'\n'+long);
 expect(a!.ref).not.toBe(b!.ref);
 expect(a!.ref).not.toBe(acceptanceSnapshot(3272,1,long+'\n'+long+'!')[0]!.ref);
 expect(acceptanceSnapshot(3272,1,(plan+'\n').repeat(12))).toHaveLength(20);
});

test('only explicit writer claims count, preserving contrary reports and paraphrased evidence',()=>{
 const assigned=acceptanceSnapshot(3272,1,plan),deep=assigned[0]!.ref,shallow=assigned[1]!.ref;
 const legacy='Deep chains are now fast. Benchmark took 1 ms instead of 10 ms.\nFAIL: shallow case fast\nSCOPE: partial';
 const record=`CLAIM: ${deep} covered "Benchmark 1 ms"`;
 for(const output of [null,undefined,legacy,plan,'> '+record,'    '+record,'FAIL: '+record,'"'+record+'"',
  'Example:\n'+record,'```text\n'+record+'\n```','~~~\n'+record+'\n~~~','…[cut to fit]\n'+record])
  expect(claimsSaid(output,assigned).claims).toEqual([]);
 expect(claimsSaid([record,`CLAIM: ${shallow} remaining "Still 10 ms"`,`CLAIM: ${deep} partial "未測定"`,'',legacy].join('\r\n'),assigned))
  .toEqual({claims:[{ref:deep,disposition:'covered',evidence:'Benchmark 1 ms'},
   {ref:shallow,disposition:'remaining',evidence:'Still 10 ms'},{ref:deep,disposition:'partial',evidence:'未測定'}],omitted:false});
});

test('a bare CLAIM: consumes one header slot, never resuming after prose',()=>{
 const assigned=acceptanceSnapshot(1,1,plan),good=`CLAIM: ${assigned[0]!.ref} covered "1 ms"`;
 expect(claimsSaid('CLAIM:\r\n'+good,assigned).claims).toHaveLength(1);
 expect(claimsSaid('CLAIM:\n'.repeat(20)+good,assigned)).toEqual({claims:[],omitted:true});
 for(const stop of ['','Examples follow','CLAIM examples','CLAIM:example'])
  expect(claimsSaid(`CLAIM:\n${stop}\n${good}`,assigned).claims).toEqual([]);
});

test('a final claim needs complete evidence even at EOF or before the transport cut marker',()=>{
 const assigned=acceptanceSnapshot(3272,1,plan),prefix=`CLAIM: ${assigned[0]!.ref} `;
 const good=prefix+'covered "Benchmark passed"';
 expect(claimsSaid(good,assigned).claims).toHaveLength(1);
 for(const tail of ['covered','covered ""','covered "  "','covered "..."','covered null','covered "ok" extra',
  'covered "ok" "bad"','passed "ok"','covered "ok\\nno"','covered "bad\\ud800"','covered "Benchmark passed',
  'covered "Benchmark passed\n…[cut to fit]\n'+good])
  expect(claimsSaid(good+'\n'+prefix+tail,assigned).claims).toHaveLength(1);
});

test('claims bound records and mark shortened evidence without splitting Unicode',()=>{
 const assigned=acceptanceSnapshot(3272,1,plan),prefix=`CLAIM: ${assigned[0]!.ref} covered `;
 const evidence='x'.repeat(495)+'😀'.repeat(10);
 const result=claimsSaid((prefix+JSON.stringify(evidence)+'\n').repeat(21),assigned);
 expect(result.omitted).toBe(true);
 expect(claimsSaid('CLAIM: bad\n'.repeat(20)+prefix+'"ok"',assigned)).toEqual({claims:[],omitted:true});
 expect(result.claims).toHaveLength(20);
 expect(result.claims[0]!.evidence).toBe('x'.repeat(495)+' […]');
 expect(claimsSaid(prefix+'"'+'a'.repeat(4096)+'"',assigned)).toEqual({claims:[],omitted:true});
});

test('only an explicit PATHS: none result completes triage without implementation',()=>{
 const criteria='\nACCEPT: design specifies ownership';
 for(const plan of ['PATHS: none','> PATHS: unknown\nPATHS: none','**PATHS:** None','- `PATHS: none`']){
  expect(noImplementation(plan+criteria)).toBe(true);
  expect(acceptanceSaid(plan+criteria)).toEqual(['design specifies ownership']);
 }
 for(const plan of ['','No implementation needed.','Example: PATHS: none','> PATHS: none','- > PATHS: none','PATHS: src/a>b\nPATHS: none','```\nPATHS: none\n```',
  'PATHS: unknown','PATHS: none, src/a.ts','PATHS: src/a.ts\nPATHS: none','PATHS: none\nPATHS: unknown']){
  expect(noImplementation(plan+criteria)).toBe(false);
 }
});

test('the lines the hub reads: PATHS, ACCEPT, RAN and CHECKED, plain or in Markdown',()=>{
 expect(pathsSaid('Plan.\n\nPATHS: src/a.ts, `src/b/`, ./docs/x.md\n**PATHS:** /lib/c.ts ../etc/passwd')).toEqual(['src/a.ts','src/b/','docs/x.md','lib/c.ts']);
 expect(pathsSaid('No plan here.')).toBeNull();
 expect(pathsSaid('PATHS: none')).toEqual([]);
 expect(acceptanceSaid('ACCEPT: empty input returns []\n- **ACCEPT:** the error names the file\nACCEPT:')).toEqual(['empty input returns []','the error names the file']);
 expect(evidenceSaid('RAN: bun test, 3 pass\nVERDICT: approve')).toBe(true);
 expect(evidenceSaid('- `CHECKED:` the docs against the code')).toBe(true);
 expect(evidenceSaid('RAN:\nVERDICT: approve')).toBe(false);
 expect(evidenceSaid('I ran the tests.\nVERDICT: approve')).toBe(false);
 expect(touches('src/','src/a.ts')).toBe(true);
 expect(touches('src','src/a.ts')).toBe(true);
 expect(touches('src/a.ts','src/ab.ts')).toBe(false);
 expect(overlap(['src/'],['src/a.ts','README.md'])).toEqual(['src/a.ts']);
 // A node takes prefer_agent only as an agent name; older hubs send none.
 const assign={task:'1',attempt:1,role:{name:'fix',prompt:'p'},repo,kind:'issue',number:6,ref:'main',title:'t',journal:[],patch:''};
 expect(checkFromHub['task.assign']({...assign,prefer_agent:'codex'})).not.toBeNull();
 expect(checkFromHub['task.assign']({...assign,prefer_agent:'Not An Agent'})).toBeNull();
});

test('triage first: the lead\'s writer on an untriaged issue is refused unless trivial; triage\'s acceptance criteria reach the writer and the review',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  const operator=createToken(h.db,'boss-token',Date.now(),'operator');
  await expect(h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'A person asked.'})).rejects.toThrow('has no triage result yet: give it to triage first');
  expect(events(h,'action.item_give').at(-1)).toMatchObject({role:'fix',refused:'triage'});
  await expect(h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true})).rejects.toThrow('why is required');
  // Triage runs; while it runs, the refusal says so.
  await give(h,gh,lead,6,'triage');
  await expect(h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'A person asked.'})).rejects.toThrow(/triage \(task \d+\) is running/);
  const c=await node(h,'alice',7);
  const t=await c.next('task.assign');
  await done(h,c,t,'Cause: the bound.\nPATHS: src/a.ts\nACCEPT: empty input returns []\nACCEPT: a test covers it');
  // Now the writer opens, with the acceptance criteria in its instructions.
  await give(h,gh,lead,6,'fix');
  const f=await c.next('task.assign');
  expect(f.instructions).toContain(`## Acceptance criteria (from triage, task ${t.task})`);
  expect(f.instructions).toContain('- empty input returns []\n- a test covers it');
  const refs=acceptanceSnapshot(Number(t.task),t.attempt,'ACCEPT: empty input returns []\nACCEPT: a test covers it').map(c=>c.ref);
  const check=(a:any)=>{
   for(const ref of refs)expect(a.instructions).toContain(ref);
   expect(events(h,'task.acceptance').find(e=>e.subject===a.task).acceptance).toEqual({task:Number(t.task),attempt:t.attempt,refs,left_out:0});
  };
  check(f);
  await done(h,c,f,'Fixed.',rev1);
  // A review of the draft gets them too (on bob's node: alice wrote the revision).
  const b=await node(h,'bob',8);
  h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'review',title:'Issue 6'});
  const r=await b.next('task.assign');
  expect(r.draft).toMatchObject({revision:1});
  expect(r.instructions).toContain('- empty input returns []');
  check(r);
  // Trivial: the lead says so and why; the why says it.
  const trivial=await give(h,gh,lead,7,'fix',{trivial:true});
  expect(trivial).toMatchObject({role:'fix',why:{value:'Trivial, no triage: A person asked in the room.'}});
  // Operators are not held to it.
  expect(await h.tool(operator,'item_give',{repo,number:8,role:'fix'})).toMatchObject({role:'fix',opened:true,task:expect.any(String)});
 }finally{await h.stop()}
});

test('independence: overlaps between live drafts and writers in draft_status, capacity and item_give; the hub does not block',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  const c=await node(h,'alice',7,3);
  // #6 has a draft touching src/a.ts.
  await give(h,gh,lead,6,'fix',{trivial:true});
  await done(h,c,await c.next('task.assign'),'Fixed.',rev1);
  // #7's triage expects to touch src/: its writer overlaps #6, and the answer says so.
  await give(h,gh,lead,7,'triage');
  await done(h,c,await c.next('task.assign'),'Plan.\nPATHS: src/, docs/');
  const given=await give(h,gh,lead,7,'fix');
  await c.next('task.assign');
  expect(given.overlaps).toMatchObject({paths:['src/','docs/'],source:'triage',with:[{number:6,revision:1,source:'revision',paths:['src/a.ts']}]});
  expect(given.overlaps.note).toContain('#6');
  expect(h.hub.coord.liveTasks(repo,7).map(t=>t.role)).toEqual(['fix']);
  // #8's triage names README.md only: no overlap.
  await give(h,gh,lead,8,'triage');
  await done(h,c,await c.next('task.assign'),'PATHS: README.md');
  expect((await give(h,gh,lead,8,'fix')).overlaps).toBeUndefined();
  const status=await h.tool(lead,'draft_status',{repo,number:6});
  expect(status.overlaps).toEqual([{number:7,draft:null,revision:null,writer:expect.stringMatching(/^fix \(task \d+\)$/),live:true,source:'triage',paths:['src/a.ts']}]);
  expect((await h.tool(lead,'capacity',{})).overlaps).toEqual([{repo,items:[6,7],paths:['src/a.ts'],live:true}]);
  // From #7's side, #6 is an open draft with no writer now: an overlap to know of, not live.
  expect(given.overlaps.with[0].live).toBe(false);
 }finally{await h.stop()}
});

test('review independence: a draft revision is reviewed on another node while one is online, with evidence, or the approval counts as comment',async()=>{
 const {gh,h,lead}=await world();
 try{
  // bob is busy with #8's triage; alice writes #6.
  const other=await node(h,'bob',8);
  await give(h,gh,lead,8,'triage');
  const busy=await other.next('task.assign');
  const writer=await node(h,'alice',7);
  await give(h,gh,lead,6,'fix',{trivial:true});
  await done(h,writer,await writer.next('task.assign'),'Fixed.',rev1);
  // The rule opens a review; the writer's node is free but another node is online: the review waits for it.
  const review=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review')!;
  expect(review).toMatchObject({state:'open',draft_rev:1});
  await expect(writer.next('task.assign',200)).rejects.toThrow('No task.assign');
  // capacity agrees with the pump: not takeable by the writer's free node, and says why.
  const cap=await h.tool(lead,'capacity',{});
  expect(cap.queue).toMatchObject({open:1,takeable:0});
  expect(cap.queue.notes).toContain(`review of ${repo}#6 (task ${review.id}) waits for a node other than its writer's`);
  expect(cap.deficit.filled).toBe(0);
  await done(h,other,busy,'Plan.\nPATHS: README.md');
  const r=await other.next('task.assign');
  expect(r.task).toBe(String(review.id));
  // An approval that says nothing of what was run or checked counts as comment.
  await done(h,other,r,'Looks right.\nVERDICT: approve');
  expect(h.hub.coord.task(review.id)!.verdict).toBe('comment');
  expect(events(h,'task.done').at(-1)).toMatchObject({subject:String(review.id),verdict:'comment',unproven:true});
  expect(events(h,'room.message').some(e=>e.subject===`#${repo}/6`&&e.task===review.id&&/RAN: or CHECKED:/.test(e.text))).toBe(true);
  expect((await h.tool(lead,'draft_status',{repo,number:6})).blockers.map((x:any)=>x.kind)).toEqual(['verdict-unclear']);
 }finally{await h.stop()}
});

for(const reason of ['stopped','quota'])
test(`review independence: a review its reviewer's node handed back (${reason}) waits for that busy node, not for the writer's free one`,async()=>{
 const {gh,h,lead}=await world();
 try{
  const writer=await node(h,'alice',7);
  await give(h,gh,lead,6,'fix',{trivial:true});
  const fix=await writer.next('task.assign');
  // bob has two slots: #8's triage in one, the review in the other.
  const other=await node(h,'bob',8,2);
  await give(h,gh,lead,8,'triage');
  const busy=await other.next('task.assign');
  await done(h,writer,fix,'Fixed.',rev1);
  const r=await other.next('task.assign');
  expect(r).toMatchObject({role:{name:'review'},draft:{revision:1}});
  await other.request('ready',{agents:1,projects:'all',drafts:true});
  await other.request('task.yield',{task:r.task,attempt:r.attempt,reason});
  await expect(writer.next('task.assign',200)).rejects.toThrow('No task.assign');
  const cap=await h.tool(lead,'capacity',{});
  expect(cap).toMatchObject({free:1,idle:true,queue:{open:1,takeable:0,notes:[`review of ${repo}#6 (task ${r.task}) waits for a node other than its writer's`]},deficit:{filled:0}});
  await done(h,other,busy,'Plan.\nPATHS: README.md');
  expect(await other.next('task.assign')).toMatchObject({task:r.task,attempt:2});
  expect(writer.seen('task.assign')).toEqual([]);
 }finally{await h.stop()}
});

test('review independence: with no other node online, the writer\'s node reviews; evidence makes the approval count',async()=>{
 const {gh,h,lead}=await world();
 try{
  const a=await node(h,'alice',7);
  await give(h,gh,lead,6,'fix',{trivial:true});
  await done(h,a,await a.next('task.assign'),'Fixed.',rev1);
  const r=await a.next('task.assign');
  expect(r).toMatchObject({draft:{revision:1,patch:rev1}});
  await done(h,a,r,'Looks right.\nRAN: bun test, 3 pass\nCHECKED: the bound against the issue\nVERDICT: approve');
  expect(h.hub.coord.task(Number(r.task))!.verdict).toBe('approve');
  expect((await h.tool(lead,'draft_status',{repo,number:6})).ready).toBe(true);
 }finally{await h.stop()}
});

test('continuity: the next writer round goes to the node and agent that wrote the latest revision when it is free',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  // alice offers two agents, bob one: by load alone bob would take the next task once alice runs one.
  const a=await node(h,'alice',7,2);
  await give(h,gh,lead,6,'fix',{trivial:true});
  const f=await a.next('task.assign');
  expect(f.prefer_agent).toBeUndefined();
  await done(h,a,f,'Fixed.',rev1,'codex');
  const b=await node(h,'bob',8);
  await give(h,gh,lead,7,'triage');
  const busy=await a.next('task.assign');
  // alice runs 1 of 2, bob 0 of 1: the round on #6 still goes to alice, with codex asked for.
  await give(h,gh,lead,6,'fix');
  const next=await a.next('task.assign');
  expect(next).toMatchObject({draft:{revision:1},prefer_agent:'codex'});
  await expect(b.next('task.assign',200)).rejects.toThrow('No task.assign');
  await done(h,a,busy,'PATHS: none');
 }finally{await h.stop()}
});

test('outcomes: drafts merged as published, per merged fix, discarded work and duplicates refused; activity apart',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  const c=await node(h,'alice',7);
  await give(h,gh,lead,6,'fix',{trivial:true});
  await done(h,c,await c.next('task.assign'),'Fixed.',rev1);
  // A second writer on #7 while one is live is refused: a duplicate.
  await give(h,gh,lead,7,'fix',{trivial:true});
  const w7=await c.next('task.assign');
  h.hub.coord.defineRole('docs','Write the docs.');
  await expect(h.tool(lead,'item_give',{repo,number:7,role:'docs',why:'Also docs.'})).rejects.toThrow('has a live writer');
  await done(h,c,w7,'Fixed.',diff('src/b.ts','export const b=1;','export const b=2;'));
  // #6 is published and merged; #7's draft is closed unmerged.
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'});
  expect(out).toMatchObject({published:true,revision:1});
  const pull=gh.pulls[0]!;
  const task=Number(out.task);
  h.db.update('task',{id:task},{merged_at:Date.now()});
  await h.webhook('issues',gh.payload('closed',repo,6));
  await h.webhook('issues',gh.payload('closed',repo,7));
  const m=await h.tool(lead,'metrics',{repo});
  expect(m.outcomes).toMatchObject({drafts_merged:1,merged_as_published:{count:1,share:1},drafts_closed_unmerged:1,
   per_merged_fix:{tasks:1,rounds:0},discarded:{closed_unmerged:1,tasks:1,duplicate_refusals:1}});
  expect(m.activity).toMatchObject({tasks:{opened:2,done:2}});
  expect(m.wasted).toBeUndefined();
  expect(pull.number).toBeGreaterThan(0);
 }finally{await h.stop()}
});
