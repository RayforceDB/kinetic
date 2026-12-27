import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {filePatch,merge3,mergePatch} from './merge3';
import {integrationRequest,runsSaid} from './integration-evidence';
import {itemRoom} from './rooms';

// Where a review's checks ran (#372, integration-evidence.ts): on the assigned parent, or on a clean integration into the
// base as the hub last observed it. A clean merge, a replay, equal files, a tree ID or an approval is no test result.

const repo='octo/project',user={id:42,login:'maintainer'};
const parentText='const helper=false;\n\nconst live=false;\nif(helper && live)throw Error("combined");\n';
const draftText=parentText.replace('helper=false','helper=true'),liveText=parentText.replace('live=false','live=true');
const revision1=filePatch('src/a.ts',{content:parentText,mode:'100644'},{content:draftText,mode:'100644'});
const tree='7'.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
const requests=(h:StartedHub)=>events(h,'room.message').filter(m=>m.about==='integration-check');
const leadNotes=(h:StartedHub)=>events(h,'room.message').filter(m=>Array.isArray(m.mentions)&&m.mentions.includes('lead'));

async function world(files:Record<string,string>={'src/a.ts':parentText,'OTHER.md':'other\n'},agents=1){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,reviewDelivery:false,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents,projects:'all',drafts:true});
 return {gh,h,lead,op,c};
}
// Someone's pull request merged into main: the hub checks its drafts against the new head.
let pulls=50;
async function upstream(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,files:Record<string,string>){
 const sha=gh.push(repo,'main',files),number=pulls++;
 gh.items.get(repo)!.push({number,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
 await h.webhook('pull_request',gh.payload('closed',repo,number));
 await settle(h);
 return sha;
}
async function written(h:StartedHub,c:BusClient,patch=revision1){
 const w=await c.next('task.assign');
 expect(w.role.name).toBe('fix');
 await c.request('task.done',{task:w.task,attempt:w.attempt,output:'Set the helper.',patch});
 await settle(h);
 const r=await c.next('task.assign');
 expect(r.role.name).toBe('review');
 return {w,r};
}
// The request as the node got it (live delivery, rooms.push): the next one pushed for that task.
async function pushed(c:BusClient,task:string){
 for(;;){const m=await c.next('room.message');if(m.task===task&&/scratch integration/.test(m.text))return m}
}
const pushedFor=(c:BusClient,task:string)=>c.seen('room.message').filter(m=>m.task===task&&/scratch integration/.test(m.text));
const done=async(h:StartedHub,c:BusClient,a:any,output:string)=>{await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});await settle(h)};

test('the strict RAN lines: parent and integration runs, everything else rejected or ordinary',()=>{
 const parent='a'.repeat(40),target='b'.repeat(40);
 const out=[
  `RAN: parent ref=${parent} result=pass check=bun test — 12 pass`,
  `- **RAN:** integration target=${target} tree=${tree} result=fail check=bun src/a.ts — Error: combined`,
  `RAN: integration target=${target} tree=${'c'.repeat(64)} result=PASS check=bun x`,
  'RAN: bun test — all pass',
  `RAN: parent ref=${'d'.repeat(40)} result=pass check=on another parent`,
  `RAN: integration target=${target.slice(0,12)} tree=${tree} result=pass check=short sha`,
  `RAN: integration target=${target} tree=${tree} result=passed check=x`,
  `RAN: integration target=${target} tree=${tree} result=pass check=${'x'.repeat(301)}`,
  `RAN: integration target=${target} tree=${tree} result=pass`,
  'CHECKED: the diff',
 ].join('\n');
 expect(runsSaid(out,parent)).toEqual({rejected:5,omitted:0,failed:true,runs:[
  {kind:'parent',ref:parent,result:'pass',check:'bun test — 12 pass'},
  {kind:'integration',target,tree,result:'fail',check:'bun src/a.ts — Error: combined'},
  {kind:'integration',target,tree:'c'.repeat(64),result:'pass',check:'bun x'}]});
 // A report from before (ordinary lines only), none, and a parent the reviewer was not given: nothing taken.
 const none={runs:[],rejected:0,omitted:0,failed:false};
 expect(runsSaid('RAN: bun test\nVERDICT: approve',parent)).toEqual(none);
 expect(runsSaid(null,parent)).toEqual(none);
 expect(runsSaid(`RAN: parent ref=${parent} result=pass check=x`,null)).toEqual({...none,rejected:1});
 // At most ten kept; valid ones past that are omitted, not rejected.
 expect(runsSaid(Array.from({length:12},()=>`RAN: parent ref=${parent} result=pass check=x`).join('\n'),parent)).toMatchObject({rejected:0,omitted:2,failed:false});
 // A failure said after ten passes is kept (and the oldest pass goes), and failed says so whatever is kept.
 const eleven=runsSaid([...Array.from({length:10},(_,i)=>`RAN: integration target=${target} tree=${tree} result=pass check=suite ${i}`),
  `RAN: integration target=${target} tree=${tree} result=fail check=alloc probe — 1056512 bytes`].join('\n'),parent);
 expect(eleven).toMatchObject({rejected:0,omitted:1,failed:true});
 expect(eleven.runs).toHaveLength(10);
 expect(eleven.runs.at(-1)).toMatchObject({result:'fail',check:'alloc probe — 1056512 bytes'});
 expect(eleven.runs.map(r=>r.check)).not.toContain('suite 9');
 const ask=integrationRequest({task:3,revision:1,parent,base:'main',commit:target,overlap:['src/a.ts']});
 expect(ask).toContain(`RAN: integration target=${target} tree=`);
 expect(ask).toContain(`RAN: parent ref=${parent}`);
 expect(ask).toContain('not the whole suite');
 // Merged three ways from the draft commit, the tree from the merged index: not git apply.
 expect(ask).toContain('git merge --no-commit');
 expect(ask).toContain('write-tree of that merged index');
 expect(integrationRequest({task:3,revision:1,parent,base:'main',commit:target,overlap:Array.from({length:25},(_,i)=>`f${i}`),more:4})).toContain('and 9 more');
});

test('mergePatch says which of a revision\'s paths the newer commit changed too, clean or not',async()=>{
 const at=(files:Record<string,string>)=>async(p:string)=>p in files?{content:files[p]!,mode:'100644'}:null;
 const overlap=new Map<string,string>(),labels={ours:'draft revision 1',theirs:'main'};
 const m=await mergePatch(revision1+filePatch('b.ts',{content:'b\n',mode:'100644'},{content:'B\n',mode:'100644'}),
  at({'src/a.ts':parentText,'b.ts':'b\n'}),at({'src/a.ts':liveText,'b.ts':'b\n','c.ts':'new\n'}),labels,overlap);
 expect(m.conflicts).toEqual([]);
 expect([...overlap.keys()]).toEqual(['src/a.ts']);
 // Every overlapping path is in the set (the digest of the observation covers them all): one changed only at the 51st is told apart.
 const many=Array.from({length:51},(_,i)=>`p${String(i).padStart(2,'0')}.ts`);
 const patch=many.map(p=>filePatch(p,{content:'a\n',mode:'100644'},{content:'b\n',mode:'100644'})).join('');
 const base=Object.fromEntries(many.map(p=>[p,'a\nz\n']));
 const digest=async(last:string)=>{const m=new Map<string,string>();await mergePatch(patch,at(base),at({...Object.fromEntries(many.map(p=>[p,'a\nz\nq\n'])),'p50.ts':last}),labels,m);
  expect(m.size).toBe(51);return [...m.values()].join()};
 expect(await digest('a\nz\nx\n')).not.toBe(await digest('a\nz\ny\n'));
 // Without the set, as before.
 expect(Object.keys(await mergePatch(revision1,at({'src/a.ts':parentText}),at({'src/a.ts':liveText}),labels)).sort()).toEqual(['conflicts','patch']);
});

test('a clean same-file merge that fails combined: the reviewer is told the parent, the target and the path; status keeps the failed integration apart from parent passes; changes go the usual way',async()=>{
 // The fixture: parent, draft and target pass alone, the clean combination fails.
 const merged=merge3(parentText,draftText,liveText,{ours:'o',theirs:'t'});
 expect(merged.conflicts).toBe(0);
 const dir=mkdtempSync(join(process.env.TMPDIR??tmpdir(),'kinetic-372-'));
 try{
  const exit=(text:string)=>{const f=join(dir,'a.ts');writeFileSync(f,text);return Bun.spawnSync([process.execPath,f],{stderr:'pipe'}).exitCode};
  expect([parentText,draftText,liveText,merged.text].map(exit)).toEqual([0,0,0,1]);
 }finally{rmSync(dir,{recursive:true,force:true})}

 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  const {r}=await written(h,c);
  const parent=r.ref;
  // The assignment is as before: the revision and its patch, nothing more.
  expect(Object.keys(r.draft).sort()).toEqual(['patch','revision']);
  // The base on the parent: nothing to ask.
  let s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'unknown',parent,observed:{base:'main',commit:parent,overlap:[]},retest:false,evidence:[]});
  expect(requests(h)).toEqual([]);
  const alerts=leadNotes(h).length;
  // Upstream changes another line of the same file while the review runs: a clean merge, no conflict.
  const target=await upstream(h,gh,{'src/a.ts':liveText});
  expect(events(h,'draft.conflict')).toEqual([]);
  expect(events(h,'draft.base_observed').at(-1)).toMatchObject({draft:s.draft,revision:1,parent,base:'main',commit:target,overlap:['src/a.ts'],conflicts:0});
  const asked=requests(h);
  expect(asked).toHaveLength(1);
  // Pushed to the running attempt, not only recorded.
  const got=await pushed(c,r.task);
  expect(got).toMatchObject({attempt:r.attempt,room:itemRoom(repo,6)});
  for(const x of [parent,target,'src/a.ts'])expect(got.text).toContain(x);
  expect(asked[0]).toMatchObject({mentions:[`agent:${r.task}`],task:Number(r.task),revision:1,commit:target,subject:itemRoom(repo,6)});
  for(const x of [parent,target,'src/a.ts'])expect(asked[0].text).toContain(x);
  s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'unknown',retest:true,observed:{commit:target,overlap:['src/a.ts']}});
  expect(s.ready).toBe(false);
  // The same base told again: asked once.
  await h.webhook('pull_request',gh.payload('closed',repo,pulls-1));
  await settle(h);
  expect(requests(h)).toHaveLength(1);
  // The agent's token still has no task_patch_read.
  expect((await h.mcp(r.mcp.token,'tools/list')).result.tools.map((t:any)=>t.name)).not.toContain('task_patch_read');

  await done(h,c,r,[
   'The helper is set; alone it holds.',
   `RAN: parent ref=${parent} result=pass check=bun src/a.ts — exit 0`,
   `RAN: integration target=${target} tree=${tree} result=fail check=bun src/a.ts — Error: combined (exit 1)`,
   'VERDICT: changes'].join('\n'));
  s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'failed',parent,observed:{commit:target},retest:false,contradicted:[]});
  expect(s.integration.evidence).toEqual([
   {task:r.task,attempt:1,role:'review',reported_by:'reviewer',kind:'parent',ref:parent,result:'pass',check:'bun src/a.ts — exit 0',current:true},
   {task:r.task,attempt:1,role:'review',reported_by:'reviewer',kind:'integration',target,tree,result:'fail',check:'bun src/a.ts — Error: combined (exit 1)',current:true}]);
  // The tested tree is not the fetchable target commit.
  expect(s.integration.observed.commit).not.toBe(tree);
  expect(s.blockers).toContainEqual(expect.objectContaining({kind:'verdict-changes'}));
  // The existing changes round: one writer, no other review, no lead alert.
  const live=h.hub.coord.liveTasks(repo,6);
  expect(live.map(t=>[t.role,t.why])).toEqual([['fix','rule draft-changes on draft.changes (revision 1)']]);
  expect(leadNotes(h).length).toBe(alerts);
 }finally{await h.stop()}
});

test('an approval that reports a failed integration probe beside passing suites asks for changes, once',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  const {r}=await written(h,c);
  const target=await upstream(h,gh,{'src/a.ts':liveText});
  const alerts=leadNotes(h).length;
  await done(h,c,r,[
   'RAN: bun test test/query — 412 pass',
   `RAN: parent ref=${r.ref} result=pass check=alloc probe — 0 bytes`,
   `RAN: integration target=${target} tree=${tree} result=fail check=alloc probe on adjacent-nanosecond timestamps — 1056512 bytes, 0 upstream`,
   'VERDICT: approve'].join('\n'));
  expect(h.hub.coord.task(Number(r.task))!.verdict).toBe('changes');
  expect(events(h,'task.done').at(-1)).toMatchObject({verdict:'changes'});
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'failed',contradicted:[r.task]});
  expect(s.verdicts).toEqual([expect.objectContaining({role:'review',verdict:'changes',current:true})]);
  expect(h.hub.coord.liveTasks(repo,6).map(t=>[t.role,t.why])).toEqual([['fix','rule draft-changes on draft.changes (revision 1)']]);
  expect(leadNotes(h).length).toBe(alerts);
 }finally{await h.stop()}
});

test('evidence holds for one revision and target: reused there, stale when the target moves, none for a new revision; an unrelated push asks nothing',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  const {r}=await written(h,c);
  const target=await upstream(h,gh,{'src/a.ts':liveText});
  expect(requests(h)).toHaveLength(1);
  await done(h,c,r,[`RAN: integration target=${target} tree=${tree} result=pass check=bun src/a.ts — exit 0`,`RAN: parent ref=${r.ref} result=pass check=bun test`,'VERDICT: approve'].join('\n'));
  let s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'passed',retest:false});
  expect(s.verdicts).toEqual([expect.objectContaining({verdict:'approve',current:true})]);
  // Another review of the same revision at the same target: not asked again.
  h.hub.coord.open({repo,kind:'issue',number:6,ref:r.ref,role:'verify',title:'Crash on empty input'});
  const v=await c.next('task.assign');
  await settle(h);
  expect(requests(h)).toHaveLength(1);
  // Only an unrelated path moves upstream: the pass was for another commit (stale, never relabelled), but src/a.ts is as it
  // was tested, so nobody is asked to run it again, and the approval stands.
  const other=await upstream(h,gh,{'OTHER.md':'changed\n'});
  s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'stale',observed:{commit:other,overlap:['src/a.ts']},retest:false});
  expect(requests(h)).toHaveLength(1);
  expect(s.verdicts).toEqual(expect.arrayContaining([expect.objectContaining({role:'review',verdict:'approve',current:true})]));
  // The target moves where the revision touches: the running review is asked about that commit.
  const moved=await upstream(h,gh,{'src/a.ts':liveText+'// more\n'});
  s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'stale',observed:{commit:moved},retest:true});
  expect(requests(h).map(m=>[m.task,m.commit])).toEqual([[Number(r.task),target],[Number(v.task),moved]]);
  expect(s.verdicts).toEqual(expect.arrayContaining([expect.objectContaining({role:'review',verdict:'approve',current:true})]));
  await done(h,c,v,'Holds.\nCHECKED: the diff\nVERDICT: approve');
  // A new revision inherits nothing.
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Another pass.'});
  await settle(h);
  const w=await c.next('task.assign');
  await c.request('task.done',{task:w.task,attempt:w.attempt,output:'Again.',patch:filePatch('src/a.ts',{content:liveText,mode:'100644'},{content:liveText.replace('Error("combined")','Error("both")'),mode:'100644'})});
  await settle(h);
  s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.revision).toBe(2);
  expect(s.integration).toMatchObject({state:'unknown',evidence:[],retest:false});
 }finally{await h.stop()}
});

test('an unrelated change alone asks no retest, and an unreadable base, legacy and malformed reports stay unknown; parent-only is told apart',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  const {r}=await written(h,c);
  // Only another file moved: the observation has no overlap, nobody is asked.
  const other=await upstream(h,gh,{'OTHER.md':'changed\n'});
  expect(events(h,'draft.base_observed').at(-1)).toMatchObject({commit:other,overlap:[],conflicts:0});
  expect(requests(h)).toEqual([]);
  // An ordinary report and a malformed structured line: approval counts as before, integration unknown.
  await done(h,c,r,['RAN: bun test — all pass',`RAN: integration target=${other} tree=nottree result=pass check=x`,'VERDICT: approve'].join('\n'));
  let s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'unknown',retest:false,rejected:1,evidence:[]});
  expect(s.verdicts).toEqual([expect.objectContaining({verdict:'approve',current:true})]);
  expect(s.ready).toBe(true);
  // A review on the parent only.
  h.hub.coord.open({repo,kind:'issue',number:6,ref:r.ref,role:'verify',title:'Crash on empty input'});
  const v=await c.next('task.assign');
  await done(h,c,v,`RAN: parent ref=${r.ref} result=pass check=bun test\nVERDICT: approve`);
  s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration.state).toBe('parent-only');
  // The base cannot be read: what applies now is unknown, and the approvals stay.
  h.hub.publish.refreshed=async()=>null;
  gh.push(repo,'main',{'src/a.ts':liveText});
  await h.hub.pipeline.checkBase(s.draft);
  await settle(h);
  s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'parent-only',observed:{commit:null,unavailable:true,overlap:[]},retest:false});
  expect(s.ready).toBe(true);
  expect(requests(h)).toEqual([]);
 }finally{await h.stop()}
});

test('the request reaches the reviewer\'s node: at work when the base moves, assigned later, reassigned; asked once per content, and evidence kept however the repository is spelled',async()=>{
 const {gh,h,lead,c}=await world(undefined,2);
 try{
  await give(h,repo,6,'fix');
  const {r}=await written(h,c);
  const target=await upstream(h,gh,{'src/a.ts':liveText});
  expect((await pushed(c,r.task)).text).toContain(target);
  // Only another path moves while that request is outstanding: the same content at the overlap, nobody asked again.
  const other=await upstream(h,gh,{'OTHER.md':'changed\n'});
  expect(events(h,'draft.base_observed').at(-1)).toMatchObject({commit:other,overlap:['src/a.ts']});
  expect(requests(h)).toHaveLength(1);
  expect(pushedFor(c,r.task)).toEqual([]);
  // A review assigned after the observation (its task spelling the repository otherwise) is asked, on its node.
  h.hub.coord.open({repo:'OCTO/PROJECT',kind:'issue',number:6,ref:r.ref,role:'verify',title:'Crash on empty input'});
  const v=await c.next('task.assign');
  await settle(h);
  const m=await pushed(c,v.task);
  expect(m).toMatchObject({attempt:v.attempt});
  expect(m.text).toContain(other);
  // Reassigned (the agent yielded): the new attempt is asked again; the old one is not asked twice.
  await c.request('task.yield',{task:v.task,attempt:v.attempt,reason:'quota'});
  await settle(h);
  const v2=await c.next('task.assign',10000);
  expect(v2).toMatchObject({task:v.task,attempt:v.attempt+1});
  await settle(h);
  expect(await pushed(c,v.task)).toMatchObject({attempt:v2.attempt});
  // Its evidence counts for the draft, whatever the case of the task's repository.
  await done(h,c,v2,`RAN: integration target=${other} tree=${tree} result=pass check=bun src/a.ts — exit 0\nVERDICT: approve`);
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'passed',retest:false,observed:{commit:other}});
  expect(events(h,'draft.evidence').at(-1)).toMatchObject({repo,subject:`${repo}#6`});
 }finally{await h.stop()}
});

test('a conflict is no clean merge: nobody is asked to test it, no retest, and the conflict goes its own way',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  const {r}=await written(h,c);
  await upstream(h,gh,{'src/a.ts':parentText.replace('helper=false','helper=0')});
  expect(events(h,'draft.conflict')).toHaveLength(1);
  expect(events(h,'draft.base_observed').at(-1)).toMatchObject({overlap:['src/a.ts'],conflicts:1});
  expect(requests(h)).toEqual([]);
  expect(pushedFor(c,r.task)).toEqual([]);
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.integration).toMatchObject({state:'unknown',retest:false,observed:{conflicts:1}});
 }finally{await h.stop()}
});

test('a failed integration check counts however the report ends: after ten passes, with a comment, or with no verdict',async()=>{
 const passes=(target:string)=>Array.from({length:10},(_,i)=>`RAN: integration target=${target} tree=${tree} result=pass check=suite ${i} — pass`);
 for(const [lines,verdict] of [[passes,'VERDICT: approve'],[()=>[],'VERDICT: comment'],[()=>[],'']] as const){
  const {gh,h,lead,c}=await world();
  try{
   await give(h,repo,6,'fix');
   const {r}=await written(h,c);
   const target=await upstream(h,gh,{'src/a.ts':liveText});
   const alerts=leadNotes(h).length;
   await done(h,c,r,[...lines(target),`RAN: integration target=${target} tree=${tree} result=fail check=alloc probe — 1056512 bytes, 0 upstream`,verdict].join('\n'));
   expect(h.hub.coord.task(Number(r.task))!.verdict).toBe('changes');
   const s=await h.tool(lead,'draft_status',{repo,number:6});
   expect(s.integration).toMatchObject({state:'failed',contradicted:[r.task]});
   expect(s.integration.evidence).toContainEqual(expect.objectContaining({kind:'integration',result:'fail',check:'alloc probe — 1056512 bytes, 0 upstream'}));
   expect(s.ready).toBe(false);
   expect(h.hub.coord.liveTasks(repo,6).map(t=>[t.role,t.why])).toEqual([['fix','rule draft-changes on draft.changes (revision 1)']]);
   expect(leadNotes(h).length).toBe(alerts);
  }finally{await h.stop()}
 }
});
