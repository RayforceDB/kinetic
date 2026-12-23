import {test,expect} from 'bun:test';
import {oneOf} from './rdb';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// One issue, one pull request (HUB.md, Publishing): draft_status and the publication share the predicate of
// Kinetic pull requests that fix an issue, and an operator corrects a legacy pull request (no stored scope,
// so taken as a fix) that a person confirmed is partial work, with a reason, by compare-and-set (issue #99).

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const fix=diff('src/a.ts','export const a=1;','export const a=2;');
const testsOnly=diff('test/a.test.ts','old','new');
const pull=(n:number,at=repo)=>`https://github.com/${at}/pull/${n}`;
type Row={id:number,scope:string|null,pull_url:string|null,merged_at:number|null,closed_at:number|null,draft:number|null,state:string};
const row=(h:StartedHub,id:number)=>h.db.get<Row>('task',{id},{cols:['id','scope','pull_url','merged_at','closed_at','draft','state']})!;

// A finished task on issue #6 with a pull request opened before scopes existed (task.scope null), recent
// enough that retention kept its patch.
function legacy(h:StartedHub,patch:string,n:number,o:{merged?:boolean,closed?:boolean,scope?:string,repo?:string,number?:number}={}){
 const t=h.hub.coord.open({repo:o.repo??repo,kind:'issue',number:o.number??6,ref:'main',role:'fix',title:'Crash on empty input'});
 h.db.update('task',{id:t.id},{state:'done',patch,output:'Done.',pull_url:pull(n,o.repo),scope:o.scope??null,merged_at:o.merged?5:null,closed_at:o.closed?6:null,
  published_at:h.hub.store.now(),ended_at:h.hub.store.now()});
 return t.id;
}

async function world(at=repo,number=6,nudges?:{waitMs:number}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:at,files:{'src/a.ts':'export const a=1;\n','test/a.test.ts':'old\n','README.md':'# Project\n'}});
 gh.items.get(at)!.push({number,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],...nudges?{nudges}:{}});
 await h.hub.start();
 const on={repo:at,number};
 const tests=legacy(h,testsOnly,2930,on),real=legacy(h,fix,2931,on),closed=legacy(h,testsOnly,2932,{...on,closed:true});
 // The draft: a fix whose revision needs no review (no rules), ready but for the pull requests above.
 await give(h,at,number,'fix');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all'});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed the bound.\nSCOPE: fix',patch:fix});
 await h.hub.publish.idle();
 return {gh,h,tests,real,closed,draft:Number(a.task),lead:createToken(h.db,'morsel',Date.now(),'brain'),operator:createToken(h.db,'boss-token',Date.now(),'operator')};
}

test('draft_status lists every Kinetic pull request that fixes the issue; a corrected partial one stops blocking, a real fix keeps blocking until it is gone',async()=>{
 const {gh,h,tests,real,closed,draft,lead,operator}=await world();
 try{
  // Before: the draft is not ready, with both open legacy pull requests named (the closed one blocks nothing).
  const before=await h.tool(lead,'draft_status',{repo,number:6});
  expect(before.ready).toBe(false);
  expect(before.blockers).toEqual([
   {kind:'fixed-elsewhere',task:String(real),pull_url:pull(2931),pull_state:'open',scope:'legacy',detail:expect.stringContaining(`task ${real}'s pull request ${pull(2931)}`)},
   {kind:'fixed-elsewhere',task:String(tests),pull_url:pull(2930),pull_state:'open',scope:'legacy',detail:expect.stringContaining(`task ${tests}'s pull request ${pull(2930)}`)},
  ]);
  const refused=h.tool(lead,'draft_publish',{repo,number:6,why:'approved'});
  await expect(refused).rejects.toThrow(pull(2930));
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'approved'})).rejects.toThrow(pull(2931));
  expect(gh.pulls).toEqual([]);

  const calls=gh.calls.length,rows=[tests,real,closed].map(id=>row(h,id));
  const ask=(token:string,a:Record<string,unknown>)=>h.tool(token,'task_scope_correct',{task:String(tests),pull_url:pull(2930),scope:'tests',why:'Confirmed on GitHub: #2930 adds tests only.',...a});
  // Denied and invalid callers write nothing.
  // The lead's is a proposal to the operators (the next test), which writes nothing yet.
  expect(await ask(lead,{})).toMatchObject({proposed:true,room:'#operators'});
  await expect(ask(operator,{why:' '})).rejects.toThrow('why is');
  await expect(ask(operator,{scope:'fix'})).rejects.toThrow('scope is one of');
  await expect(ask(operator,{pull_url:pull(2931)})).rejects.toThrow(`is ${pull(2930)}, not ${pull(2931)}`);
  await expect(ask(operator,{task:String(real),pull_url:pull(2931)})).rejects.toThrow('reads as a fix');
  await expect(ask(operator,{task:String(closed),pull_url:pull(2932)})).rejects.toThrow('is closed');
  expect(events(h,'task.scope_corrected')).toEqual([]);
  expect(events(h,'action.task_scope_correct')).toEqual([]);

  // Two corrections at once: exactly one is written, the other is refused as changed meanwhile.
  const both=await Promise.allSettled([ask(operator,{}),ask(operator,{scope:'part'})]);
  expect(both.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  const lost=both.find(r=>r.status==='rejected') as PromiseRejectedResult;
  expect(String(lost.reason)).toContain('changed meanwhile');
  const won=(both.find(r=>r.status==='fulfilled') as PromiseFulfilledResult<any>).value;
  expect(won).toMatchObject({task:String(tests),pull_url:pull(2930),from:null,remaining:[expect.objectContaining({task:String(real),scope:'legacy'})]});
  const to=won.to;
  const audit={task:String(tests),repo,number:6,pull_url:pull(2930),from:null,to,why:'Confirmed on GitHub: #2930 adds tests only.',by:{token:'boss-token',scope:'operator'}};
  expect(events(h,'task.scope_corrected')).toEqual([{subject:String(tests),...audit}]);
  expect(events(h,'action.task_scope_correct')).toEqual([{subject:String(tests),...audit}]);
  expect(h.db.find('event',{type:oneOf(['task.scope_corrected','action.task_scope_correct'])},{cols:['public']}).map(e=>Number(e.public))).toEqual([0,0]);
  expect(events(h,'room.message').filter(m=>m.subject==='#octo/project/6'&&m.text.includes('recorded as partial work'))).toHaveLength(1);
  // Only the scope changed; nothing went to GitHub.
  expect(gh.calls.length).toBe(calls);
  expect(row(h,tests)).toEqual({...rows[0]!,scope:to});
  expect([real,closed].map(id=>row(h,id))).toEqual(rows.slice(1));
  // Again, or on a stored scope: refused, nothing written.
  await expect(ask(operator,{})).rejects.toThrow('changed meanwhile');
  h.db.update('task',{id:closed},{scope:'fix'});
  await expect(ask(operator,{task:String(closed),pull_url:pull(2932)})).rejects.toThrow('only a legacy pull request');
  expect(events(h,'task.scope_corrected')).toHaveLength(1);

  // The real fix still blocks: status and publication say so.
  const mid=await h.tool(lead,'draft_status',{repo,number:6});
  expect(mid.ready).toBe(false);
  expect(mid.blockers).toEqual([expect.objectContaining({kind:'fixed-elsewhere',task:String(real),pull_url:pull(2931),scope:'legacy'})]);
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'approved'})).rejects.toThrow(pull(2931));
  expect(gh.pulls).toEqual([]);

  // Its pull request closed on GitHub: nothing blocks any more, and the guarded publication opens one pull request.
  h.db.update('task',{id:real},{closed_at:7});
  const after=await h.tool(lead,'draft_status',{repo,number:6});
  expect(after).toMatchObject({ready:true,blockers:[]});
  const r=await h.tool(lead,'draft_publish',{repo,number:6,why:'approved'});
  await h.hub.publish.idle();
  expect(r).toMatchObject({published:true,kind:'pull_request',task:String(draft)});
  expect(gh.pulls).toHaveLength(1);
  expect(gh.pulls[0]!.body).toContain('[alice](https://github.com/alice)');
  expect(row(h,draft)).toMatchObject({pull_url:gh.pulls[0]!.html_url,scope:'fix'});
  expect(row(h,tests)).toEqual({...rows[0]!,scope:to});
 }finally{await h.stop()}
});

test('the publication\'s own check stays and names every Kinetic pull request that fixes the issue',async()=>{
 const {gh,h,tests,real,draft}=await world();
 try{
  // As if draft_status had been read before both appeared: the publication itself refuses.
  h.db.update('draft',{state:'open'},{pull_task:draft});
  await h.hub.publish.publish(draft,'explicit');
  const e=h.hub.coord.task(draft)!.publish_error!;
  expect(e).toStartWith('Skipped (fixed-elsewhere)');
  expect(e).toBe(`Skipped (fixed-elsewhere): 2 pull requests already fix ${repo}#6: #2931 (task ${real}, open, legacy); #2930 (task ${tests}, open, legacy)`);
  expect(gh.pulls).toEqual([]);
 }finally{await h.stop()}
});

// Review of revision 1: the skip cut publish_error and task.publish_skipped to 300 characters, so on a real
// repository the third legacy pull request was lost. Every blocker is kept, however many there are.
test('the publication\'s skip keeps every blocker in publish_error and task.publish_skipped, on a real repository name and a long list',async()=>{
 const at='RayforceDB/rayforce',issue=2334,on={repo:at,number:issue};
 // As on the hub: legacy pull requests 2930 (tests only), 2931 (a fix) and, closed, 2932 on one issue.
 const {gh,h,tests,real,draft}=await world(at,issue);
 try{
  h.db.update('draft',{state:'open'},{pull_task:draft});
  const third=legacy(h,testsOnly,2933,on);
  const blockers=[{id:tests,n:2930,state:'open',scope:'legacy'},{id:real,n:2931,state:'open',scope:'legacy'},{id:third,n:2933,state:'open',scope:'legacy'}];
  const check=async(want:typeof blockers)=>{
   h.db.update('task',{id:draft},{publish_error:null,publish_tries:0});
   await h.hub.publish.publish(draft,'explicit');
   const stored=h.hub.coord.task(draft)!.publish_error!;
   const sorted=[...want].sort((a,b)=>(a.state==='merged'?0:1)-(b.state==='merged'?0:1)||b.id-a.id);
   const detail=`${want.length} pull requests already fix ${at}#${issue}: ${sorted.map(b=>`#${b.n} (task ${b.id}, ${b.state}, ${b.scope})`).join('; ')}`;
   expect(stored).toBe(`Skipped (fixed-elsewhere): ${detail}`);
   const skipped=events(h,'task.publish_skipped').filter(e=>e.subject===String(draft)).at(-1)!;
   expect(skipped).toEqual({subject:String(draft),reason:'fixed-elsewhere',detail});
   for(const b of want)for(const text of [stored,skipped.detail])expect(text).toContain(`#${b.n} (task ${b.id}, ${b.state}, ${b.scope})`);
  };
  await check(blockers);
  // A merged scoped fix and forty more legacy ones: none is lost, however long the list.
  blockers.push({id:legacy(h,fix,2900,{...on,merged:true,scope:'fix'}),n:2900,state:'merged',scope:'fix'});
  for(let n=3000;n<3040;n++)blockers.push({id:legacy(h,testsOnly,n,on),n,state:'open',scope:'legacy'});
  await check(blockers);
  expect(blockers).toHaveLength(44);
  expect(gh.pulls).toEqual([]);
 }finally{await h.stop()}
});

test('draft_status does not list the task publishing the draft as a blocker of its own draft',async()=>{
 const {h,tests,real,draft,lead}=await world();
 try{
  // The draft's first pull request was just opened by its publishing task, and a newer revision came in before
  // the draft turned published: its own pull request is not another one fixing the issue.
  const newer=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Crash on empty input'});
  const d=h.db.get<{draft:number}>('task',{id:draft},{cols:['draft']})!.draft;
  h.db.update('task',{id:newer.id},{state:'done',patch:fix,output:'Fixed.',draft:d});
  const n=Math.max(...h.db.find<{n:number}>('draft_revision',{draft:d},{cols:['n']}).map(r=>r.n))+1;
  h.db.insert('draft_revision',{draft:d,n,task:newer.id,attempt:1,patch:fix,created_at:0});
  h.db.update('task',{id:draft},{pull_url:pull(2999),scope:'fix'});
  h.db.update('draft',{id:d},{pull_task:draft});
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.revision).toBeGreaterThan(1);
  expect(s.blockers.filter((b:any)=>b.kind==='fixed-elsewhere').map((b:any)=>b.task)).toEqual([String(real),String(tests)]);
 }finally{await h.stop()}
});

test('a pull request with pushed corrections, or a merged real fix, is not corrected',async()=>{
 const {h,tests,real,operator}=await world();
 try{
  // A correction pushed to #2930 by a writer on the pull request.
  const p=h.hub.coord.open({repo,kind:'pr',number:2930,ref:'abc',role:'fix',title:'Tests'});
  h.db.update('task',{id:p.id},{state:'done',correction:'pushed',correction_sha:'abc123',corrected_at:1});
  await expect(h.tool(operator,'task_scope_correct',{task:String(tests),pull_url:pull(2930),scope:'tests',why:'tests only'})).rejects.toThrow('corrections pushed');
  // A commit a draft prepared or pushed on it.
  h.db.delete('task',{id:p.id});
  const d=h.db.get<{id:number}>('draft',{state:'open'},{cols:['id']})!.id;
  h.db.update('draft',{id:d},{pull_url:pull(2930),pending_sha:'def456'});
  await expect(h.tool(operator,'task_scope_correct',{task:String(tests),pull_url:pull(2930),scope:'tests',why:'tests only'})).rejects.toThrow('corrections pushed');
  h.db.update('draft',{id:d},{pull_url:null,pending_sha:null});
  // A writer still working on it may push one later; a review on it changes nothing.
  const w=h.hub.coord.open({repo,kind:'pr',number:2930,ref:'abc',role:'fix',title:'Tests'});
  await expect(h.tool(operator,'task_scope_correct',{task:String(tests),pull_url:pull(2930),scope:'tests',why:'tests only'})).rejects.toThrow(`Task ${w.id}, a writer on ${pull(2930)}, is still working`);
  h.db.update('task',{id:w.id},{role:'review'});
  const p2=h.hub.coord.open({repo,kind:'pr',number:2930,ref:'abc',role:'fix',title:'Tests'});
  h.db.update('task',{id:p2.id},{state:'done',correction:'pushed',correction_sha:'abc123',corrected_at:1});
  h.db.update('task',{id:real},{merged_at:9});
  await expect(h.tool(operator,'task_scope_correct',{task:String(real),pull_url:pull(2931),scope:'tests',why:'tests'})).rejects.toThrow('reads as a fix');
  expect([tests,real].map(id=>row(h,id).scope)).toEqual([null,null]);
  expect(events(h,'task.scope_corrected')).toEqual([]);
  // A merged legacy partial pull request is corrected; the merged real fix still blocks.
  h.db.update('task',{id:tests},{merged_at:9});
  h.db.delete('task',{id:p2.id});
  await h.tool(operator,'task_scope_correct',{task:String(tests),pull_url:pull(2930),scope:'tests',why:'tests only'});
  const s=await h.tool(operator,'draft_status',{repo,number:6});
  expect(s.blockers).toEqual([expect.objectContaining({kind:'fixed-elsewhere',task:String(real),pull_state:'merged'})]);
 }finally{await h.stop()}
});

test('the lead proposes a scope correction: nothing changes until an operator approves it, then it is recorded as theirs',async()=>{
 const {h,tests,real}=await world();
 try{
  const lead=createToken(h.db,'morsel-lead',Date.now(),'lead');
  const ask=(a:Record<string,unknown>={})=>h.tool(lead,'task_scope_correct',{task:String(tests),pull_url:pull(2930),scope:'tests',why:'Verification 2140: #2930 adds tests only.',...a});
  // Checked before it is asked: a fix is refused at once.
  await expect(ask({task:String(real),pull_url:pull(2931)})).rejects.toThrow('reads as a fix');
  const p=await ask();
  expect(p).toMatchObject({proposed:true,room:'#operators'});
  expect(await ask()).toMatchObject({proposed:true,request:p.request,already:true});
  expect(row(h,tests).scope).toBeNull();
  const boss=await h.board(h.signIn('boss',9));
  expect((await boss.request('needs.list')).needs).toEqual([expect.objectContaining({kind:'question',room:'#operators',request:p.request})]);
  // The lead's own answer decides nothing; an operator's approve records it, as theirs.
  await h.tool(lead,'room_post',{room:'#operators',text:'approve',kind:'answer',reply_to:p.request});
  expect(row(h,tests).scope).toBeNull();
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:p.request,text:'approve'});
  expect(row(h,tests).scope).toBe('tests');
  expect(events(h,'task.scope_corrected')).toEqual([expect.objectContaining({subject:String(tests),to:'tests',by:{login:'boss',proposed:'morsel-lead'}})]);
  expect(events(h,'scope.proposal.decided')).toEqual([expect.objectContaining({subject:String(p.request),outcome:'corrected'})]);
  expect(events(h,'room.message').some(m=>m.subject==='#octo/project/6'&&m.text.includes('corrected by boss, as the lead (morsel-lead) proposed'))).toBe(true);
 }finally{await h.stop()}
});

test('a patch that changes code is recorded as part when a person confirms it, never as tests or docs',async()=>{
 const {h,real,lead,operator}=await world();
 try{
  const ask=(token:string,scope:string)=>h.tool(token,'task_scope_correct',{task:String(real),pull_url:pull(2931),scope,why:'Review 2160: #2931 fixes one of the two crashes the issue reports.'});
  for(const scope of ['tests','docs','docs-tests'])await expect(ask(operator,scope)).rejects.toThrow(`it is recorded as part, not ${scope}`);
  expect(row(h,real).scope).toBeNull();
  // The lead proposes it; an operator's approve records it.
  const p=await ask(lead,'part');
  expect(p).toMatchObject({proposed:true,room:'#operators'});
  const boss=await h.board(h.signIn('boss',9));
  await boss.request('room.post',{room:'#operators',kind:'answer',reply_to:p.request,text:'approve'});
  expect(row(h,real).scope).toBe('part');
  expect(events(h,'task.scope_corrected')).toEqual([expect.objectContaining({subject:String(real),to:'part',by:{login:'boss',proposed:'morsel'}})]);
 }finally{await h.stop()}
});

// The backlog takes time to read (#208): what is asked about is asked about only if it still waits as it was read.
test('people are not asked about another pull request recorded as the fix when the draft was taken up while the backlog was read; they are on the next pass once that ended',async()=>{
 const {h,tests}=await world(repo,6,{waitMs:0});
 try{
  h.db.update('task',{id:tests},{scope:'tests'});
  const pass=async(meanwhile=()=>{})=>{
   const b=await h.hub.backlog.report({accounted:true});
   expect(b.accounted!.find(a=>a.number===6)).toMatchObject({reason:'fixed-elsewhere'});
   meanwhile();
   h.hub.nudges.backlog(1,b.accounted!,{at:b.computed_at,still:a=>h.hub.backlog.stillWaits(a,b.computed_at)});
   return events(h,'hub.nudged').map(e=>e.about);
  };
  expect(await pass()).toEqual([]);
  let id=0;
  expect(await pass(()=>{id=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'verify',title:'Crash on empty input'}).id})).toEqual([]);
  h.hub.coord.cancel(id,'Not now.');
  await Bun.sleep(3);
  expect(await pass()).toEqual(['fixed-elsewhere']);
 }finally{await h.stop()}
});

test('an approved draft that waits only on another pull request recorded as its fix is asked about in plain words, and the answer is carried out',async()=>{
 const {h,real,tests,lead}=await world(repo,6,{waitMs:0});
 try{
  // Only the code-changing legacy pull request stays in the way.
  h.db.update('task',{id:tests},{scope:'tests'});
  const b=await h.tool(lead,'backlog',{accounted:true});
  const acc=b.accounted.find((a:any)=>a.number===6);
  expect(acc).toMatchObject({reason:'fixed-elsewhere'});
  const [action]=(await h.tool(lead,"lead_actions",{})).actions;
  expect(action).toMatchObject({reason:"fixed-elsewhere",number:6,revision:1});
  expect(acc.detail).toContain(pull(2931));
  // Seen once, then asked (no wait here), straight to people: only they change that record.
  h.hub.nudges.backlog(1,b.accounted);
  h.hub.nudges.backlog(1,b.accounted);
  const q=events(h,'room.message').filter(e=>e.subject==='#octo/project/6'&&e.kind==='question').at(-1);
  expect(q).toMatchObject({about:'fixed-elsewhere',mentions:['operators','maintainers']});
  expect(q.lead_until).toBeUndefined();
  expect(q.text).toContain('What happened: agents made a fix for this issue and reviewers approved it');
  expect(q.text).toContain('What is needed: say which is true about #2931.');
  expect(q.options.map((o:any)=>o.label)).toEqual(['It did only part of it','Leave it']);
  // Asked once for the same reason.
  h.hub.nudges.backlog(1,b.accounted);
  expect(events(h,'hub.nudged').filter(e=>e.about==='fixed-elsewhere')).toHaveLength(1);
  // The lead may not change the record: said so, nothing written.
  const seq=h.db.find<{seq:number}>('message',{room:'#octo/project/6',kind:'question'},{order:[['seq','desc']],cols:['seq']})[0]!.seq;
  expect((await h.tool(lead,"lead_actions",{ack:action.id})).actions[0]).toMatchObject({id:action.id,question:seq,acknowledged:true});
  expect(events(h,"room.message").filter(e=>e.action)).toHaveLength(1);
  await h.tool(lead,'room_post',{room:'#octo/project/6',kind:'answer',reply_to:seq,text:'It did only part of it'});
  await Bun.sleep(5);
  expect(row(h,real).scope).toBeNull();
  expect(events(h,'room.message').at(-1).text).toContain('Only an operator or a maintainer');
  // An operator's answer records it as theirs.
  const boss=await h.board(h.signIn('boss',9));
  await boss.request('room.post',{room:'#octo/project/6',kind:'answer',reply_to:seq,text:'It did only part of it'});
  for(let i=0;i<100&&row(h,real).scope===null;i++)await Bun.sleep(5);
  expect(row(h,real).scope).toBe('part');
  expect(events(h,'task.scope_corrected').at(-1)).toMatchObject({subject:String(real),to:'part',by:{login:'boss',via:'nudge'}});
 }finally{await h.stop()}
});
