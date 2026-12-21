// #146: an operator signed in on the board corrects a draft's report migration lines before its first publication
// (draft.migration, draft.migration_preview, draft.migration_correct): retires selected lines in favour of a valid line
// of the latest revision, seen before it is recorded, through #138's correction (draft_breaking replaces). Nothing is
// published by it: the refused publication waits for the lead's explicit retry (draft_publish).
import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
const repo='RayforceDB/rayforce',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type?:string)=>h.db.find<{seq:number,type:string,subject:string,data:string,public:number}>('event',type?{type}:{},{order:'seq',cols:['seq','type','subject','data','public']})
 .map(e=>({seq:e.seq,type:e.type,subject:e.subject,public:e.public===1,raw:e.data,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev=(n:number)=>diff('src/a.ts','export const a=1;','export const a=2;')+diff('README.md','# Project',`# Project${'!'.repeat(n)}`);
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,default_branch:'dev',full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 gh.permissions.set(`${repo.toLowerCase()} maint`,'maintain');
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,reviewDelivery:true,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 return {gh,h,lead,c};
}
const approve='Fine.\nRAN: bun test\nVERDICT: approve',changes='Not yet.\nRAN: bun test\nVERDICT: changes';
// Revisions in turn, each reviewed: changes for all but the last, which is approved.
async function revisions(h:StartedHub,c:BusClient,reports:string[]){
 for(const [i,r] of reports.entries()){
  await give(h,repo,6,'fix');
  await finish(h,c,r,rev(i+1));
  await finish(h,c,i===reports.length-1?approve:changes);
 }
}
const publish={repo,number:6,why:'Reviewed; retried after the migration correction.'};
const writes=(calls:string[])=>calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));
const footer=(message:string)=>message.split('\n\n').at(-1)!;
const corrected=(h:StartedHub)=>({corrections:events(h,'draft.breaking_corrected').length,actions:events(h,'action.draft_breaking').length,
 notes:events(h,'room.message').filter(m=>/Migration notes corrected/.test(m.text)).length});
const r1='x'.repeat(501),r2='y'.repeat(620),r3='read old files with [I64] types, as in `(read "t.csv" [I64])`.',r4='read old files with [F64]; [I64] now gives nulls.';

test('the four-revision draft refused for revision 1: the board shows, previews and records the retirement; the lead publishes it with an explicit retry',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await revisions(h,c,[`Done.\nBREAKING CHANGE: ${r1}`,`Shorter.\nBREAKING CHANGE: ${r2}`,`Example.\nBREAKING CHANGE: ${r3}`,`Reviewed.\nBREAKING CHANGE: ${r4}\nBREAKING CHANGE: TBD`]);
  const refused=await h.tool(lead,'draft_publish',publish);
  expect(refused).toMatchObject({published:false});
  expect(refused.error).toContain('revision 1\'s migration line 1');
  // draft_status: refused, waiting for an explicit retry, not ready (#146: it said ready before).
  let st=await h.tool(lead,'draft_status',{repo,number:6});
  expect(st.revision).toBe(4);
  expect(st.ready).toBe(false);
  expect(st.blockers).toEqual([expect.objectContaining({kind:'publish-refused',detail:expect.stringContaining('explicit retry')})]);
  expect(st.blockers[0].detail).toContain('revision 1\'s migration line 1');
  const used=st.rounds.used,tasks=h.db.count('task',{});
  const accounted=async()=>(await h.tool(lead,'backlog',{repo,accounted:true})).accounted.find((a:any)=>a.number===6);
  expect((await accounted()).reason).not.toBe('ready-to-publish');

  // A signed-in operator sees every revision's lines with pins and validity, and the refusal; nothing is selected.
  const boss=await h.board(h.signIn('boss',1));
  const view=await boss.request('draft.migration',{repo,number:6});
  expect(structuredClone(view)).toMatchObject({repo,number:6,state:'open',revision:4,corrections:[],
   publication:{published:false,pull_url:null,retry:true,prepared:false,corrected_since_refusal:false,refused:{revision:4,error:expect.stringContaining('revision 1\'s migration line 1')}}});
  expect(view.revisions.map((r:any)=>r.lines.map((l:any)=>[l.index,l.length,l.valid]))).toEqual([[[1,501,false]],[[1,620,false]],[[1,r3.length,true]],[[1,r4.length,true],[2,3,false]]]);
  expect(view.revisions[2].lines[0].text).toBe(r3);
  expect(view.revisions.flatMap((r:any)=>r.lines.map((l:any)=>l.digest)).every((d:string)=>/^[0-9a-f]{64}$/.test(d))).toBe(true);
  expect(view.revisions[0].lines[0].text).toBeNull();
  expect(JSON.stringify(view)).not.toContain('selected');
  const pin=(n:number,i:number)=>({revision:n,index:i,digest:view.revisions[n-1].lines[i-1].digest});
  const sel={repo,number:6,revision:4,retire:[pin(1,1),pin(2,1),pin(3,1),pin(4,2)],successor:{index:1,digest:pin(4,1).digest}};

  // Nobody else gets any of it: anonymous, a stranger, a maintainer, an agent (a node, its owner an operator too).
  const anon=await h.board(null),stranger=await h.board(h.signIn('mallory',2)),maint=await h.board(h.signIn('maint',3));
  const agent=await h.connect(h.pairNode({login:'boss',id:1}));
  const preview0=await boss.request('draft.migration_preview',sel);
  for(const who of [anon,stranger,maint,agent])for(const [m,p] of [['draft.migration',{repo,number:6}],['draft.migration_preview',sel],['draft.migration_correct',{...sel,fingerprint:preview0.fingerprint,why:'x'}]] as const){
   const e=await who.request(m,p).then(()=>null,(x:Error)=>x);
   expect(e?.message).toMatch(/as an operator|hub.s operators/);
   for(const t of [r3,r4,'xxxxxxxx'])expect(e!.message).not.toContain(t);
  }

  // The preview: the notes before (the refusal) and after; nothing is recorded.
  const before=events(h).length;
  expect(structuredClone(preview0)).toMatchObject({revision:4,fingerprint:expect.stringMatching(/^[0-9a-f]{64}$/),before:{refused:expect.stringContaining('revision 1\'s migration line 1')},after:{notes:[r4]}});
  expect(preview0.already).toBeUndefined();
  expect(await boss.request('draft.migration_preview',sel)).toEqual(preview0);
  expect(events(h).length).toBe(before);
  // Refused, nothing recorded: a successor that is invalid, not of the latest revision, or among the retired.
  const refusals:[Record<string,unknown>,string][]=[
   [{successor:{index:2,digest:pin(4,2).digest},retire:[pin(1,1),pin(2,1),pin(3,1)]},'is invalid'],
   [{revision:3,successor:{index:1,digest:pin(3,1).digest},retire:[pin(1,1),pin(2,1)]},'not 3'],
   [{retire:[pin(1,1),pin(4,1)]},'cannot be retired too'],
   [{successor:{index:1,digest:pin(3,1).digest}},'has digest'],
  ];
  for(const [change,error] of refusals){
   await expect(boss.request('draft.migration_preview',{...sel,...change})).rejects.toThrow(error);
   await expect(boss.request('draft.migration_correct',{...sel,...change,fingerprint:preview0.fingerprint,why:'x'})).rejects.toThrow(error);
  }
  // A fingerprint not of this preview: stale.
  await expect(boss.request('draft.migration_correct',{...sel,fingerprint:'0'.repeat(64),why:'x'})).rejects.toThrow('changed since the preview');
  expect(events(h).length).toBe(before);
  expect(corrected(h)).toEqual({corrections:0,actions:0,notes:0});
  // Nothing for the lead from the previews and the refusals.
  const leadNotes=h.db.count('message',{for_lead:1,room:'#rayforcedb/rayforce/6'});

  // Recorded with the preview's fingerprint: one correction, one audit by the operator via the board, one note to the lead.
  const why='Revisions 1 and 2 are over 500 characters, revision 3\'s example is outdated and revision 4\'s second line is a placeholder; revision 4\'s first line is the reviewed one.';
  const out=await boss.request('draft.migration_correct',{...sel,fingerprint:preview0.fingerprint,why});
  expect(out).toMatchObject({revision:4,corrected:true});
  expect(corrected(h)).toEqual({corrections:1,actions:1,notes:1});
  expect(events(h,'draft.breaking_corrected')[0]).toMatchObject({public:false,revision:4,why,by:{login:'boss'},replaces:sel.retire.map(r=>({...r,superseded_by:{revision:4,index:1,digest:pin(4,1).digest}}))});
  expect(events(h,'action.draft_breaking')[0]).toMatchObject({public:false,corrected:true,via:'board',by:{login:'boss'},why});
  const note=events(h,'room.message').find(m=>/Migration notes corrected/.test(m.text))!;
  // Routed to the lead (for, as every hub note for the lead), not only an @lead in its text: its message row is the lead's.
  expect(note).toMatchObject({public:false,subject:'#rayforcedb/rayforce/6',mentions:['lead'],for:'brain'});
  expect(h.db.find<{for_lead:number}>('message',{seq:note.seq},{cols:['for_lead']})).toEqual([{for_lead:1}]);
  expect(note.text).toStartWith('@lead ');
  expect(note.text).toContain('publication needs an explicit retry');
  for(const t of [r3,r4,'xxxxxxxx','yyyyyyyy'])expect(note.text).not.toContain(t);
  expect(writes(gh.calls)).toEqual([]);
  expect(h.db.count('task',{})).toBe(tasks);

  // The same confirmation again (its answer lost): already, nothing more recorded.
  expect(await boss.request('draft.migration_correct',{...sel,fingerprint:preview0.fingerprint,why})).toMatchObject({already:true});
  expect(corrected(h)).toEqual({corrections:1,actions:1,notes:1});
  expect(h.db.count('message',{for_lead:1,room:'#rayforcedb/rayforce/6'})-leadNotes).toBe(1);
  // A retired line cannot stay instead of another.
  await expect(boss.request('draft.migration_preview',{...sel,retire:[pin(3,1)],successor:{index:2,digest:pin(4,2).digest}})).rejects.toThrow('is retired');
  expect(corrected(h)).toEqual({corrections:1,actions:1,notes:1});

  // Recorded, not published: the refusal stands and nothing publishes by itself.
  await settle(h);
  expect(writes(gh.calls)).toEqual([]);
  st=await h.tool(lead,'draft_status',{repo,number:6});
  expect(st).toMatchObject({state:'open',pull_url:null,ready:false,revision:4,migration_corrections:[expect.objectContaining({revision:4,why})]});
  expect(st.rounds.used).toBe(used);
  expect(st.blockers.map((b:any)=>b.kind)).toEqual(['publish-refused']);
  expect((await accounted()).reason).not.toBe('ready-to-publish');
  expect((await boss.request('draft.migration',{repo,number:6})).publication).toMatchObject({published:false,retry:true,corrected_since_refusal:true,refused:expect.anything()});

  // The lead's explicit retry publishes it, with only revision 4's line among the migration notes.
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:4});
  st=await h.tool(lead,'draft_status',{repo,number:6});
  expect(st.pull_url).toBe(gh.pulls[0].html_url??`https://github.com/${repo}/pull/${gh.pulls[0].number}`);
  expect(st.blockers.map((b:any)=>b.kind)).not.toContain('publish-refused');
  const message=gh.commits.get(gh.refs.get(`${repo} ${gh.pulls[0].head}`)!)!.message;
  expect(footer(message).split('\n').filter(l=>l.startsWith('BREAKING CHANGE:'))).toEqual([`BREAKING CHANGE: ${r4}`]);
  expect((await boss.request('draft.migration',{repo,number:6})).publication).toMatchObject({published:true,retry:false,refused:null});

  // No public event carries report migration text.
  for(const e of events(h).filter(e=>e.public))for(const t of [r3,r4,'xxxxxxxx','yyyyyyyy'])expect(e.raw).not.toContain(t);
  for(const x of [boss,anon,stranger,maint,agent])await x.close();
 }finally{await h.stop()}
});

test('a board correction whose draft changed since its preview is refused as stale, nothing recorded: another correction, a new revision, a prepared commit',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await revisions(h,c,[`Done.\nBREAKING CHANGE: ${r3}`,`Done.\nBREAKING CHANGE: ${r4}`]);
  const boss=await h.board(h.signIn('boss',1));
  const lines=async()=>(await boss.request('draft.migration',{repo,number:6})).revisions.map((r:any)=>r.lines);
  let l=await lines();
  const sel=(n:number)=>({repo,number:6,revision:n,retire:[{revision:1,index:1,digest:l[0][0].digest}],successor:{index:1,digest:l[n-1][0].digest}});
  const confirm=(n:number,fingerprint:string)=>boss.request('draft.migration_correct',{...sel(n),fingerprint,why:'Outdated advice.'});
  // Another correction since the preview.
  const p1=await boss.request('draft.migration_preview',sel(2));
  expect(p1.before).toEqual({notes:[r3,r4]});
  expect(p1.after).toEqual({notes:[r4]});
  expect(await h.tool(lead,'draft_breaking',{repo,number:6,revision:2,replaces:[{revision:1,index:1,digest:l[0][0].digest}],text:'read old files with [F64].',why:'Unsafe.'})).toMatchObject({corrected:true});
  await expect(confirm(2,p1.fingerprint)).rejects.toThrow('changed since the preview');
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
  // A new revision since the preview.
  const p2=await boss.request('draft.migration_preview',sel(2));
  await give(h,repo,6,'fix');
  await finish(h,c,`Again.\nBREAKING CHANGE: ${r4} Also for [U8].`,rev(3));
  await finish(h,c,approve);
  await expect(confirm(2,p2.fingerprint)).rejects.toThrow('not 2');
  // A publication that prepared its commit since the preview.
  l=await lines();
  const p3=await boss.request('draft.migration_preview',sel(3));
  gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false});
  expect((await boss.request('draft.migration',{repo,number:6})).publication).toMatchObject({prepared:true});
  await expect(confirm(3,p3.fingerprint)).rejects.toThrow('prepared');
  await expect(boss.request('draft.migration_preview',sel(3))).rejects.toThrow('prepared');
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
  expect(events(h,'action.draft_breaking').filter(e=>e.via==='board')).toEqual([]);
  await boss.close();
 }finally{await h.stop()}
});

test('a refused first publication is not ready and not ready-to-publish until the explicit retry, which it does not stop',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await revisions(h,c,[`Done.\nBREAKING CHANGE: ${r1}`,`Done.\nBREAKING CHANGE: ${r4}`]);
  const accounted=async()=>(await h.tool(lead,'backlog',{repo,accounted:true})).accounted.find((a:any)=>a.number===6);
  expect((await accounted()).reason).toBe('ready-to-publish');
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false});
  const st=await h.tool(lead,'draft_status',{repo,number:6});
  expect(st.ready).toBe(false);
  expect(st.blockers.map((b:any)=>b.kind)).toEqual(['publish-refused']);
  expect(await accounted()).toMatchObject({reason:'draft',blockers:['publish-refused']});
  // The retry runs (refused again: nothing corrected), writing nothing to GitHub.
  const again=await h.tool(lead,'draft_publish',publish);
  expect(again).toMatchObject({published:false,error:expect.stringContaining('revision 1\'s migration line 1')});
  expect(writes(gh.calls)).toEqual([]);
 }finally{await h.stop()}
});
