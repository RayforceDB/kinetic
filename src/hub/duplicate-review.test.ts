import {test,expect} from 'bun:test';
import {autofill} from './autofill';
import {fakeGitHub,give,startHub} from './testing';
import {createToken} from './tokens';

const repo='octo/project',user={id:77,login:'kinetic-hub[bot]'},head='a'.repeat(40),base='b'.repeat(40);
const patch='c'.repeat(40),tree='d'.repeat(40);
const marker=`DUPLICATE-ONLY: #21 head=${head} base=main@${base} patch-id=${patch} tree=${tree}`;
const prose='Close #20 as a duplicate of #21. Identical patches and a no-op merge.';
async function world(refreshMs=0){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,head:base});
 gh.items.get(repo)!.push(
  {number:6,title:'Issue',state:'closed',labels:[],user},
  {number:20,title:'Fix',body:'Fixes #6',labels:[],user,pr:{head,headRef:'kinetic/task-1'}},
  {number:21,title:'Fix',body:'Fixes #6',labels:[],user,state:'closed',pr:{head:'e'.repeat(40),merged:true}},
 );
 const original=gh.items.get(repo)![1]!,replacement=gh.items.get(repo)![2]!;
 const opts={fake:gh,autofill:false,backlog:{refreshMs,minMs:refreshMs}};
 const h=await startHub(opts);
 for(const role of ['review','audit','fix'])h.hub.coord.defineRole(role,`The ${role} role.`);
 await h.hub.start();
 const lead=createToken(h.db,'lead',Date.now(),'lead');
 await h.tool(lead,'pr_hold',{repo,number:20,why:'Check duplication.'});
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all'});
 const review=async(line=marker,role='review',reopen?:number,verdict='changes')=>{
  if(reopen)h.hub.coord.reopen(reopen);
  else await give(h,repo,20,role);
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,patch:'',output:[prose,line,'VERDICT: '+verdict].join('\n')});
 };
 const report=async(hub=h.hub)=>{
  const b=await hub.backlog.report({accounted:true});
  return {entry:b.entries.find(e=>e.number===20),account:b.accounted!.find(a=>a.number===20)};
 };
 const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
 const assign={name:'alice',pin:'test'};
 const fill=({entry}:Awaited<ReturnType<typeof report>>)=>filler.fill({entries:entry?[{...entry,assign,takers:[assign]}]:[]},()=>true,h.hub.backlog.drafted);
 return {gh,h,opts,lead,original,replacement,review,report,fill};
}

test('a stale findings round opens no correction after the replacement merges',async()=>{
 const {h,replacement,review,report,fill}=await world();
 try{
  replacement.pr!.merged=false;
  await review();
  const before=await report();
  expect(before.entry?.round).toMatchObject({from:'findings',tasks:['1']});
  replacement.pr!.merged=true;
  expect((await fill(before)).opened).toEqual([]);
  expect(h.hub.coord.liveTasks(repo,20)).toEqual([]);
 }finally{await h.stop()}
});

test('a duplicate-only review goes to the lead on repeated scans and restart, with blockers intact',async()=>{
 const {h,opts,review,report,fill}=await world();
 try{
  await review();
  for(let i=0;i<2;i++){
   const r=await report();
   expect(r.entry).toBeUndefined();
   expect(r.account?.reason).toBe('lead-decides');
   for(const part of ['#20','#21','task 1',head,base,patch,tree])expect(r.account!.detail).toContain(part);
   expect((await fill(r)).opened).toEqual([]);
  }
  const action=(await h.hub.actions.list()).find(a=>a.number===20&&a.reason==='lead-decides');
  expect(action?.detail).toContain(tree);
  const s=await h.hub.prs.get(repo,20,true);
  expect(s).toMatchObject({state:'open',ready_to_merge:false});
  expect(s.blockers.map(b=>b.kind)).toEqual(expect.arrayContaining(['held','verdict-changes']));
 }finally{await h.stop()}
 const again=await startHub({...opts,db:h.db});
 try{
  await again.hub.start();
  expect((await report(again.hub)).account?.reason).toBe('lead-decides');
 }finally{await again.stop()}
});

test('a newer duplicate-only review prevents dispatch of an old actionable entry',async()=>{
 const {h,review,report,fill}=await world();
 try{
  await review('Wrong key.');
  const before=await report();
  expect(before.entry?.round?.tasks).toEqual(['1']);
  await review();
  expect((await fill(before)).opened).toEqual([]);
  expect((await report()).account?.detail).toContain('task 2');
  expect(h.hub.coord.liveTasks(repo,20)).toEqual([]);
 }finally{await h.stop()}
});

test('a reopened review withdraws its disposition even within the status cache interval',async()=>{
 const {h,review,report,fill}=await world(60_000);
 try{
  await review();
  expect((await report()).account?.reason).toBe('lead-decides');
  await review('Wrong key.','review',1);
  const r=await report();
  expect(r.entry?.round?.tasks).toEqual(['1']);
  expect((await fill(r)).opened).toHaveLength(1);
 }finally{await h.stop()}
});

test('a new head keeps the earlier findings and their context',async()=>{
 const {h,gh,original,review,report,fill}=await world();
 try{
  await review();
  original.pr!.head='f'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,20));
  const r=await report();
  expect(r.entry?.round).toMatchObject({from:'findings',tasks:['1']});
  expect((await fill(r)).opened).toHaveLength(1);
 }finally{await h.stop()}
});

test('base, replacement and review evidence are re-evaluated',async()=>{
 const {h,gh,original,replacement,review,report,fill}=await world();
 try{
  await review();
  const ordinary=async()=>expect((await report()).entry?.round).toMatchObject({from:'findings',tasks:['1']});
  original.pr!.base='dev';
  await ordinary();
  original.pr!.base='main';
  const project=gh.installations.get(9)![0]!;
  project.head='f'.repeat(40);
  await ordinary();
  project.head=base;
  gh.limits.fail={call:`GET /repos/${repo}/pulls/21`,status:502,times:1};
  await ordinary();
  replacement.pr!.base='dev';
  await ordinary();
  replacement.pr!.base='main';
  replacement.pr!.merged=false;
  await ordinary();
  replacement.state='open';
  await ordinary();
  replacement.state='closed';
  replacement.pr!.merged=true;
  expect((await report()).account?.reason).toBe('lead-decides');
  await review('', 'review');
  const r=await report();
  expect(r.entry?.round).toMatchObject({from:'findings',tasks:['2']});
  expect((await fill(r)).opened).toHaveLength(1);
 }finally{await h.stop()}
});

test('a separate actionable audit keeps both tasks in the correction context',async()=>{
 const {h,review,report,fill}=await world();
 try{
  await review();
  await review('Wrong key.','audit');
  const r=await report();
  expect(r.entry?.round).toMatchObject({from:'findings',tasks:['1','2']});
  const [writer]=(await fill(r)).opened;
  expect(JSON.parse(h.hub.coord.task(writer!.task)!.context!).map((x:any)=>x.ref)).toEqual(['task 1','task 2']);
 }finally{await h.stop()}
});

test('a stale mixed entry cannot give a writer once only the duplicate remains',async()=>{
 const {h,review,report,fill}=await world();
 try{
  await review();
  await review('Wrong key.','audit');
  const mixed=await report();
  expect(mixed.entry?.round?.tasks).toEqual(['1','2']);
  await review('Checked again.','audit',undefined,'approve');
  expect((await report()).account?.reason).toBe('lead-decides');
  expect((await fill(mixed)).opened).toEqual([]);
 }finally{await h.stop()}
});

test('an explicit lead correction remains in flight across scans and stale dispatch',async()=>{
 const {h,lead,replacement,review,report,fill}=await world();
 try{
  replacement.pr!.merged=false;
  await review();
  const before=await report();
  replacement.pr!.merged=true;
  expect((await report()).account?.reason).toBe('lead-decides');
  await h.tool(lead,'item_give',{repo,number:20,role:'fix',why:'Apply the missing part.'});
  expect((await report()).account?.reason).toBe('in-flight');
  expect((await fill(before)).opened).toEqual([]);
  expect(h.hub.coord.liveTasks(repo,20)).toMatchObject([{role:'fix',ref:head}]);
 }finally{await h.stop()}
});

for(const from of ['checks','conflict'] as const)test(`a duplicate review leaves the ${from} round eligible`,async()=>{
 const {h,gh,original,review,report,fill}=await world();
 try{
  await review();
  if(from==='checks')gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  else original.pr!.mergeable=false;
  const r=await report();
  expect(r.entry?.round?.from).toBe(from);
  expect((await fill(r)).opened).toHaveLength(1);
 }finally{await h.stop()}
});

test('prose, ambiguous or incomplete trailers and unverified replacements leave held PRs eligible',async()=>{
 const {h,review,report,fill}=await world();
 try{
  for(const line of ['',marker.replace('#21','#99'),marker.replace('#21','#20'),marker.replace(head,head.slice(0,12)),
   marker.replace(patch,'invalid'),marker.replace(tree,'0'.repeat(40)),marker.split(' tree=')[0]!,
   marker+'\n'+marker,'~~~\n'+marker,'FINDING: high src/key.ts — Wrong key\n'+marker]){
   await review(line);
   expect((await report()).entry?.round?.from).toBe('findings');
  }
  expect((await fill(await report())).opened).toHaveLength(1);
 }finally{await h.stop()}
});

test('a merge webhook during the final pull read invalidates the pending correction',async()=>{
 const {h,gh,replacement,review,report,fill}=await world();
 try{
  replacement.pr!.merged=false;
  replacement.state='open';
  await review();
  const before=await report();
  expect(before.entry?.round?.from).toBe('findings');
  const gate=gh.hold(`GET /repos/${repo}/pulls/20`),pending=fill(before);
  await gate.reached;
  replacement.pr!.merged=true;
  replacement.state='closed';
  await h.webhook('pull_request',gh.payload('closed',repo,21));
  const now=await report();
  gate.release();
  expect(now.account?.reason).toBe('lead-decides');
  expect((await pending).opened).toEqual([]);
  expect(h.hub.coord.liveTasks(repo,20)).toEqual([]);
 }finally{await h.stop()}
});

for(const from of ['checks','conflict'] as const)test(`a resolved ${from} round cannot bypass lead verification`,async()=>{
 const {h,gh,original,review,report,fill}=await world();
 try{
  await review();
  if(from==='checks')gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  else original.pr!.mergeable=false;
  const before=await report();
  expect(before.entry?.round?.from).toBe(from);
  gh.checkRuns.delete(head);
  original.pr!.mergeable=true;
  expect((await report()).account?.reason).toBe('lead-decides');
  expect((await fill(before)).opened).toEqual([]);
 }finally{await h.stop()}
});

test('Markdown findings in a duplicate report still reach the writer',async()=>{
 const {h,review,report,fill}=await world();
 try{
  for(const key of ['- **FINDING:**','> _Finding_:','### FINDING:', '`finding`:']){
   await review(key+' high src/key.ts — Wrong key\n'+marker);
   expect((await report()).entry?.round?.from).toBe('findings');
  }
  const [writer]=(await fill(await report())).opened;
  expect(h.hub.coord.task(writer!.task)!.context).toContain('Wrong key');
 }finally{await h.stop()}
});

test('a reopened audit during dispatch requires context from the new attempt',async()=>{
 const {h,gh,review,report,fill}=await world();
 try{
  await review();
  await review('Wrong key.','audit');
  const before=await report();
  expect(before.entry?.round?.tasks).toEqual(['1','2']);
  const gate=gh.hold(`GET /repos/${repo}/pulls/20`),pending=fill(before);
  await gate.reached;
  await review('Wrong value.','audit',2);
  gate.release();
  expect((await pending).opened).toEqual([]);
  const [writer]=(await fill(await report())).opened;
  const context=h.hub.coord.task(writer!.task)!.context;
  expect(context).toContain('Wrong value.');
  expect(context).not.toContain('Wrong key.');
 }finally{await h.stop()}
});

test('a replacement webhook refreshes the original cached routing immediately',async()=>{
 const {h,gh,replacement,review,report,fill}=await world(60_000);
 try{
  replacement.pr!.merged=false;
  replacement.state='open';
  await review();
  const before=await report();
  expect(before.entry?.round?.from).toBe('findings');
  replacement.pr!.merged=true;
  replacement.state='closed';
  await h.webhook('pull_request',gh.payload('closed',repo,21));
  expect((await report()).account?.reason).toBe('lead-decides');
  expect((await fill(before)).opened).toEqual([]);
  expect((await report()).account?.reason).toBe('lead-decides');
  replacement.pr!.base='dev';
  await h.webhook('pull_request',gh.payload('edited',repo,21));
  expect((await report()).entry?.round?.from).toBe('findings');
 }finally{await h.stop()}
});
