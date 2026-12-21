// #138: a lead or operator corrects migration (BREAKING CHANGE:) lines of a draft's writer reports before its first
// publication (draft_breaking replaces): an invalid line no longer blocks it forever, and outdated advice a later
// revision replaced does not ship. Reports, revisions, reviews and credit stay as they are; nothing goes to GitHub.
import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
const repo='RayforceDB/rayforce',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string,public:number}>('event',{type},{order:'seq',cols:['seq','subject','data','public']})
 .map(e=>({seq:e.seq,subject:e.subject,public:e.public===1,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');
const rev3=rev1+diff('README.md','# Project','# Project!!');
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch='',role?:string){
 const a=await c.next('task.assign');
 if(role)expect(a.role?.name??a.role).toBe(role);
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,default_branch:'dev',full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,reviewDelivery:true,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 return {gh,h,lead,op,c};
}
const approve='Fine.\nRAN: bun test\nVERDICT: approve',changes='The advice is unsafe.\nRAN: bun test\nVERDICT: changes';
const publish={repo,number:6,why:'Reviewed.'};
const writes=(calls:string[])=>calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));
const status=(h:StartedHub,t:string)=>h.tool(t,'draft_status',{repo,number:6});
// Two revisions: the first asked for changes, the second approved.
async function twoRevisions(h:StartedHub,c:BusClient,first:string,second:string){
 await give(h,repo,6,'fix');
 await finish(h,c,first,rev1,'fix');
 await finish(h,c,changes,'','review');
 await give(h,repo,6,'fix');
 await finish(h,c,second,rev2,'fix');
 await finish(h,c,approve,'','review');
}
const nothingRecorded=(h:StartedHub)=>{
 expect(events(h,'draft.breaking_corrected')).toEqual([]);
 expect(events(h,'action.draft_breaking')).toEqual([]);
};
const footer=(message:string)=>message.split('\n\n').at(-1)!;

test('an overlong line of an earlier revision: publication names it; a pinned correction publishes the PR with no new revision, also on a retry and on later pushes',async()=>{
 const {gh,h,lead,op,c}=await world();
 try{
  const long='x'.repeat(501);
  await twoRevisions(h,c,`Done.\nBREAKING CHANGE: ${long}`,'Shorter now.\nBREAKING CHANGE: read old files with an explicit type list.');
  // Refused, naming revision 1's line and the way to correct it, with nothing written to GitHub.
  const refused=await h.tool(lead,'draft_publish',publish);
  expect(refused.error).toContain('migration text');
  expect(refused.error).toContain('revision 1\'s migration line 1');
  expect(refused.error).toContain('draft_breaking replaces');
  expect(refused.published).toBe(false);
  expect(writes(gh.calls)).toEqual([]);
  const st=await status(h,lead);
  expect(st.revision).toBe(2);
  const line=st.revisions[0].migration[0];
  expect(line).toEqual({index:1,digest:expect.stringMatching(/^[0-9a-f]{64}$/),length:501,valid:false});
  expect(refused.error).toContain(line.digest);
  expect(st.revisions[1].migration).toEqual([{index:1,digest:expect.any(String),length:42,valid:true}]);
  expect(JSON.stringify(st)).not.toContain(long);
  const used=st.rounds.used,tasks=h.db.count('task',{});
  // Only the lead and operators correct: an agent's token is refused, nothing recorded.
  await give(h,repo,6,'review');
  const agent=await c.next('task.assign');
  const fix={repo,number:6,revision:2,replaces:[{revision:1,index:1,digest:line.digest}],text:'BREAKING CHANGE: read old files with an explicit type list; columns are no longer guessed.',why:'Revision 1\'s line is over 500 characters; revision 2 replaced it.'};
  await expect(h.tool(agent.mcp.token,'draft_breaking',fix)).rejects.toThrow();
  nothingRecorded(h);
  await c.request('task.done',{task:agent.task,attempt:agent.attempt,output:approve,patch:''});
  await settle(h);
  // A stale revision pin is refused, nothing recorded.
  await expect(h.tool(lead,'draft_breaking',{...fix,revision:1})).rejects.toThrow('not 1');
  nothingRecorded(h);
  const out=await h.tool(lead,'draft_breaking',fix);
  expect(out).toMatchObject({revision:2,corrected:true,text:'read old files with an explicit type list; columns are no longer guessed.'});
  expect(await h.tool(op,'draft_breaking',fix)).toMatchObject({already:true});
  const recorded=events(h,'draft.breaking_corrected');
  expect(recorded).toEqual([expect.objectContaining({public:false,revision:2,why:fix.why,by:expect.objectContaining({token:'morsel'}),replaces:[{revision:1,index:1,digest:line.digest}]})]);
  expect(events(h,'action.draft_breaking')).toEqual([expect.objectContaining({why:fix.why,corrected:true,by:expect.objectContaining({token:'morsel'})}),expect.objectContaining({already:true,by:expect.objectContaining({token:'ops'})})]);
  const notes=events(h,'room.message').filter(m=>/Migration notes corrected/.test(m.text));
  expect(notes).toHaveLength(1);
  expect(notes[0].text).not.toContain('xxxxxxxx');
  expect(notes[0].text).not.toContain('explicit type list');
  expect(writes(gh.calls)).toEqual([]);
  // The PR creation's answer is lost once: the retry reuses the prepared commit, its message as it was.
  gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false});
  const branch=gh.refs.get(`${repo} kinetic/task-${st.revisions[1].task}`)!,prepared=gh.commits.get(branch)!.message;
  const before=gh.calls.length;
  // Prepared: a further correction is refused as stale, nothing recorded.
  await expect(h.tool(lead,'draft_breaking',{...fix,text:'something else'})).rejects.toThrow('prepared');
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:2});
  expect(writes(gh.calls.slice(before))).toEqual([`POST /repos/${repo}/pulls`]);
  const pull=gh.pulls[0],key=`${repo} ${pull.head}`;
  expect(gh.refs.get(key)).toBe(branch);
  const message=gh.commits.get(branch)!.message;
  expect(message).toBe(prepared);
  expect(footer(message)).toBe(['Fixes #6.','BREAKING CHANGE: read old files with an explicit type list; columns are no longer guessed.',
   'BREAKING CHANGE: read old files with an explicit type list.','Co-authored-by: alice <7+alice@users.noreply.github.com>'].join('\n'));
  expect(message).not.toContain('xxxxxxxx');
  // No new revision, no round, no writer.
  const after=await status(h,lead);
  expect(after.revision).toBe(2);
  expect(after.rounds.used).toBe(used);
  expect(h.db.count('task',{})).toBe(tasks+1);
  expect(after.migration_corrections).toEqual([expect.objectContaining({revision:2,why:fix.why})]);
  expect(after.revisions[0].migration[0]).toMatchObject({valid:false,corrected:'replaced'});
  // Published: corrections are refused as stale.
  await expect(h.tool(lead,'draft_breaking',{...fix,text:'another'})).rejects.toThrow('published');
  // A later revision push and draft_breaking read the same corrected notes: revision 1 does not fail them again.
  const item={number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:branch,headRef:pull.head}};
  gh.items.get(repo)!.push(item);
  await give(h,repo,6,'fix');
  await finish(h,c,'Docs too.\nBREAKING CHANGE: rename the option.',rev3,'fix');
  await finish(h,c,approve,'','review');
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:3});
  const pushed=gh.commits.get(gh.refs.get(key)!)!.message;
  expect(footer(pushed)).toContain('BREAKING CHANGE: read old files with an explicit type list; columns are no longer guessed.\nBREAKING CHANGE: read old files with an explicit type list.\nBREAKING CHANGE: rename the option.');
  expect(pushed).not.toContain('xxxxxxxx');
  item.pr.head=gh.refs.get(key)!;
  expect(await h.tool(lead,'draft_breaking',{repo,number:6,text:'errors name the column',why:'Release notes.'})).toMatchObject({text:'errors name the column'});
  const appended=gh.commits.get(gh.refs.get(key)!)!.message;
  expect(footer(appended)).toContain('BREAKING CHANGE: read old files with an explicit type list; columns are no longer guessed.');
  expect(footer(appended)).toContain('BREAKING CHANGE: errors name the column');
  expect(appended).not.toContain('xxxxxxxx');
 }finally{await h.stop()}
});

test('outdated advice retired with superseded_by is absent from the squash footer; other notes stay; bad pins and lost successors are refused with nothing recorded',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await twoRevisions(h,c,'Done.\nBREAKING CHANGE: read old files with [I64] types.\nBREAKING CHANGE: the csv option sep is now delimiter.',
   'Done.\nBREAKING CHANGE: read old files with [F64]; [I64] now gives nulls.');
  const st=await status(h,lead);
  const [old,other]=st.revisions[0].migration,next=st.revisions[1].migration[0];
  const retire={repo,number:6,revision:2,replaces:[{revision:1,index:1,digest:old.digest,superseded_by:{revision:2,index:1,digest:next.digest}}],why:'Revision 2 replaced the [I64] advice, which is unsafe.'};
  const refusals:[Record<string,unknown>,string][]=[
   [{replaces:[{revision:3,index:1,digest:old.digest,superseded_by:retire.replaces[0].superseded_by}]},'no migration line'],
   [{replaces:[{revision:1,index:3,digest:old.digest,superseded_by:retire.replaces[0].superseded_by}]},'no migration line'],
   [{replaces:[{revision:1,index:1,digest:other.digest,superseded_by:retire.replaces[0].superseded_by}]},'not '+other.digest],
   [{replaces:[{revision:1,index:1,digest:old.digest,superseded_by:{revision:2,index:2,digest:next.digest}}]},'no migration line'],
   [{replaces:[{revision:1,index:1,digest:old.digest,superseded_by:{revision:2,index:1,digest:old.digest}}]},'not '+old.digest],
   // Its successor retired by the same correction: no line would stay.
   [{replaces:[retire.replaces[0],{revision:2,index:1,digest:next.digest,superseded_by:{revision:1,index:1,digest:old.digest}}]},'no successor'],
   [{replaces:[{revision:1,index:1,digest:old.digest}]},'successor'],
   [{text:'a line',replaces:retire.replaces},'not both'],
   [{revision:1},'not 1'],
  ];
  for(const [change,error] of refusals){
   await expect(h.tool(lead,'draft_breaking',{...retire,...change})).rejects.toThrow(error);
   nothingRecorded(h);
  }
  expect(await h.tool(lead,'draft_breaking',retire)).toMatchObject({corrected:true});
  // Retiring the successor afterwards would leave revision 1's line without one.
  await expect(h.tool(lead,'draft_breaking',{...retire,replaces:[{revision:2,index:1,digest:next.digest,superseded_by:{revision:1,index:2,digest:other.digest}}]})).rejects.toThrow('no successor');
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
  expect(await h.tool(lead,'draft_breaking',retire)).toMatchObject({already:true});
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
  expect(writes(gh.calls)).toEqual([]);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:2});
  const message=gh.commits.get(gh.refs.get(`${repo} ${gh.pulls[0].head}`)!)!.message;
  expect(footer(message)).toBe(['Fixes #6.','BREAKING CHANGE: the csv option sep is now delimiter.','BREAKING CHANGE: read old files with [F64]; [I64] now gives nulls.',
   'Co-authored-by: alice <7+alice@users.noreply.github.com>'].join('\n'));
  expect(message).not.toContain('[I64] types');
 }finally{await h.stop()}
});

test('a publication whose commit is prepared refuses a correction as stale; its retry writes no second commit',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Done.\nBREAKING CHANGE: read old files with [I64] types.',rev1,'fix');
  await finish(h,c,approve,'','review');
  gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false});
  const line=(await status(h,lead)).revisions[0].migration[0];
  const before=gh.calls.length;
  await expect(h.tool(lead,'draft_breaking',{repo,number:6,revision:1,replaces:[{revision:1,index:1,digest:line.digest}],text:'read old files with [F64].',why:'Unsafe.'})).rejects.toThrow('prepared');
  nothingRecorded(h);
  expect(writes(gh.calls.slice(before))).toEqual([]);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  expect(writes(gh.calls.slice(before))).toEqual([`POST /repos/${repo}/pulls`]);
 }finally{await h.stop()}
});

test('an uncorrected invalid line still refuses publication; a correction of another line does not let it through',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await twoRevisions(h,c,'Done.\nBREAKING CHANGE: TBD','Done.\nBREAKING CHANGE: read old files with [I64] types.\nBREAKING CHANGE: '+'y'.repeat(501));
  const st=await status(h,lead);
  expect(st.revisions[0].migration).toEqual([{index:1,digest:expect.any(String),length:3,valid:false}]);
  const [good]=st.revisions[1].migration;
  expect(await h.tool(lead,'draft_breaking',{repo,number:6,revision:2,replaces:[{revision:1,index:1,digest:st.revisions[0].migration[0].digest,superseded_by:{revision:2,index:1,digest:good.digest}}],why:'A placeholder.'})).toMatchObject({corrected:true});
  const r=await h.tool(lead,'draft_publish',publish);
  expect(r.error).toContain('migration text');
  expect(r.error).toContain('revision 2\'s migration line 2');
  expect(r.published).toBe(false);
  expect(writes(gh.calls)).toEqual([]);
  // The replacement is validated as strictly as a writer's line.
  await expect(h.tool(lead,'draft_breaking',{repo,number:6,revision:2,replaces:[{revision:2,index:2,digest:st.revisions[1].migration[1].digest}],text:'TBD',why:'x'})).rejects.toThrow('migration text');
  await expect(h.tool(lead,'draft_breaking',{repo,number:6,revision:2,replaces:[{revision:2,index:2,digest:st.revisions[1].migration[1].digest}],text:'z'.repeat(501),why:'x'})).rejects.toThrow('500');
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
 }finally{await h.stop()}
});

test('a correction recorded while the first publication writes its commit: nothing is prepared or pushed, and the next try carries it',async()=>{
 const {gh,h,lead,c}=await world();
 try{
  await give(h,repo,6,'fix');
  await finish(h,c,'Done.\nBREAKING CHANGE: read old files with [I64] types.',rev1,'fix');
  await finish(h,c,approve,'','review');
  const line=(await status(h,lead)).revisions[0].migration[0];
  const pause=gh.hold(`POST /repos/${repo}/git/commits`);
  const first=h.tool(lead,'draft_publish',publish);
  await pause.reached;
  expect(await h.tool(lead,'draft_breaking',{repo,number:6,revision:1,replaces:[{revision:1,index:1,digest:line.digest}],text:'read old files with [F64].',why:'Unsafe advice.'})).toMatchObject({corrected:true});
  pause.release();
  const r=await first;
  expect(String(r.error)).toContain('corrected while');
  expect(events(h,'task.proposal_prepared')).toEqual([]);
  // Only unreferenced git objects were written: no branch, no pull request.
  expect(writes(gh.calls).filter(x=>!/^POST \/repos\/[^ ]+\/git\/(commits|trees|blobs)$/.test(x))).toEqual([]);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  const message=gh.commits.get(gh.refs.get(`${repo} ${gh.pulls[0].head}`)!)!.message;
  expect(message).toContain('BREAKING CHANGE: read old files with [F64].');
  expect(message).not.toContain('[I64]');
 }finally{await h.stop()}
});
