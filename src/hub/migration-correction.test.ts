// #138: a lead or operator corrects migration (BREAKING CHANGE:) lines of a draft's writer reports before its first
// publication (draft_breaking replaces): an invalid line no longer blocks it forever, and outdated advice a later
// revision replaced does not ship. Reports, revisions, reviews and credit stay as they are; nothing goes to GitHub.
import {test,expect} from 'bun:test';
import {liveDraft,migrationRetirements} from './drafts';
import {rayFooter} from './live-squash';
import {squashMessage} from './squash';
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
async function world(gh=fakeGitHub()){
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
  expect(gh.writes).toEqual([]);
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
  expect(gh.writes).toEqual([]);
  // The PR creation's answer is lost once: the retry reuses the prepared commit, its message as it was.
  gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:false});
  const branch=gh.refs.get(`${repo} kinetic/task-${st.revisions[1].task}`)!,prepared=gh.commits.get(branch)!.message;
  const before=gh.writes.length;
  // Prepared: a further correction is refused as stale, nothing recorded.
  await expect(h.tool(lead,'draft_breaking',{...fix,text:'something else'})).rejects.toThrow('prepared');
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:2});
  expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/pulls`]);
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
  expect(gh.writes).toEqual([]);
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
  const before=gh.writes.length;
  await expect(h.tool(lead,'draft_breaking',{repo,number:6,revision:1,replaces:[{revision:1,index:1,digest:line.digest}],text:'read old files with [F64].',why:'Unsafe.'})).rejects.toThrow('prepared');
  nothingRecorded(h);
  expect(gh.writes.slice(before)).toEqual([]);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/pulls`]);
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
  expect(gh.writes).toEqual([]);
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
  expect(gh.writes.filter(x=>!/^POST \/repos\/[^ ]+\/git\/(commits|trees|blobs)$/.test(x))).toEqual([]);
  expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true});
  const message=gh.commits.get(gh.refs.get(`${repo} ${gh.pulls[0].head}`)!)!.message;
  expect(message).toContain('BREAKING CHANGE: read old files with [F64].');
  expect(message).not.toContain('[I64]');
 }finally{await h.stop()}
});

const advice=['Empty inputs return zero.','Only output aggregates return zero on empty input.','All aggregates return zero on empty input.'];
async function publishedThree(w:Awaited<ReturnType<typeof world>>,third=advice[2],patch=rev3){
 const {gh,h,lead,c}=w;
 await twoRevisions(h,c,'Done.\nBREAKING CHANGE: '+advice[0],'Scoped.\nBREAKING CHANGE: '+advice[1]);
 await give(h,repo,6,'fix');
 await finish(h,c,'Docs.\nBREAKING CHANGE: '+third,patch,'fix');
 await finish(h,c,approve,'','review');
 expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:3});
 const pull=gh.pulls[0],key=repo+' '+pull.head,head=gh.refs.get(key)!,tree=gh.commits.get(head)!.tree;
 const item={number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:pull.head,merged:false},state:'open' as 'open'|'closed'};
 gh.items.get(repo)!.push(item);
 const st=await status(h,lead),pin=(revision:number)=>({revision,index:1,digest:st.revisions[revision-1].migration[0].digest});
 const replaces=[1,3].map(n=>({...pin(n),superseded_by:pin(2)}));
 return {key,item,fix:{...publish,revision:3,head,tree,replaces}};
}
// Rayforce message_end skips GitHub's trailing credit-only paragraph. Only trailers
// in the final remaining paragraph of the joined commit messages count.
function extracted(messages:string[]){
 return rayFooter(squashMessage('fix: empty inputs',messages).message+'\n\nCo-authored-by: bot <bot@example.org>').notes;
}

test('published correction appends one same-tree footer and retires only pinned advice',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,fix}=await publishedThree(w);
  const messages=[gh.commits.get(fix.head)!.message];
  expect(extracted(messages)).toEqual(advice);
  const result=await h.tool(lead,'draft_breaking',fix);
  const sha=gh.refs.get(key)!,commit=gh.commits.get(sha)!;
  expect(result).toMatchObject({corrected:true,sha});
  expect(gh.writes).toContain('POST /graphql');
  expect((await status(h,lead)).migration_corrections).toMatchObject([{sha,parent:fix.head,tree:fix.tree}]);
  expect(commit).toMatchObject({parents:[fix.head],tree:fix.tree});
  expect(footer(commit.message)).toBe(['Fixes #6.','BREAKING CHANGE: '+advice[1],'Co-authored-by: alice <7+alice@users.noreply.github.com>'].join('\n'));
  expect(extracted([...messages,commit.message])).toEqual([advice[1]]);
  expect(await h.tool(lead,'draft_breaking',fix)).toMatchObject({already:true,sha});
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
  await expect(h.tool(lead,'draft_breaking',{...publish,text:advice[0]})).rejects.toThrow('retired');
  await h.tool(lead,'draft_breaking',{...publish,text:'Rename sep to delimiter.'});
  expect(extracted([...messages,commit.message,gh.commits.get(gh.refs.get(key)!)!.message])).toEqual([advice[1],'Rename sep to delimiter.']);
 }finally{await h.stop()}
});

test('a line that earlier corrections kept is retired with every line retired in its favour, all to one that stays (#457)',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const last='All aggregates return a typed null on empty input.',apart='Rename sep to delimiter.';
  const {key,item,fix}=await publishedThree(w,`${advice[2]}\nBREAKING CHANGE: ${last}\nBREAKING CHANGE: ${apart}`);
  const st=await status(h,lead),pin=(revision:number,index=1)=>({revision,index,digest:st.revisions[revision-1].migration[index-1].digest});
  const a=pin(1),b=pin(2),c=pin(3),to=pin(3,2),messages=[gh.commits.get(fix.head)!.message];
  const at=()=>gh.refs.get(key)!,send=(replaces:unknown[])=>h.tool(lead,'draft_breaking',{...fix,head:at(),replaces});
  // Two retirements in favour of b, each its own correction.
  for(const r of [a,c]){await send([{...r,superseded_by:b}]);item.pr.head=at();messages.push(gh.commits.get(at())!.message)}
  expect(extracted(messages)).toEqual([advice[1],last,apart]);
  const head=at(),before=gh.writes.length,over=(...l:any[])=>l.map(r=>({...r,superseded_by:to}));
  await expect(send(over(b))).rejects.toThrow('name 1:1, 3:1 (revision:index)');
  await expect(send(over(a,b))).rejects.toThrow('name 3:1 (revision:index)');
  // Only together with what it was retired in favour of; never back, never in a circle, and with its own pins.
  await expect(send(over(a,c))).rejects.toThrow('retired or replaced');
  await expect(send([a,c,b].map(r=>({...r,superseded_by:a})))).rejects.toThrow();
  await expect(send([{...b,superseded_by:a}])).rejects.toThrow('retired or replaced');
  await expect(send(over(a,{...c,digest:'a'.repeat(64)},b))).rejects.toThrow('invalid');
  expect(gh.writes.slice(before)).toEqual([]);
  const all={...fix,head,replaces:over(a,c,b)},r=await h.tool(lead,'draft_breaking',all);
  item.pr.head=at();messages.push(gh.commits.get(at())!.message);
  expect(gh.commits.get(at())!).toMatchObject({parents:[head],tree:fix.tree});
  expect(gh.writes.slice(before).filter(x=>x==='POST /graphql')).toHaveLength(1);
  expect(extracted(messages)).toEqual([last,apart]);
  expect(footer(messages.at(-1)!)).toContain('Co-authored-by: alice');
  expect(await h.tool(lead,'draft_breaking',all)).toMatchObject({already:true,sha:r.sha});
  // What was recorded before stays; the merge gate reads the same map.
  expect(events(h,'draft.breaking_corrected')).toHaveLength(3);
  expect(await h.hub.publish.mergeBlocker(repo,item.number,item.pr.head,'dev')).toBeNull();
  await expect(h.tool(lead,'draft_breaking',{...publish,text:advice[1]})).rejects.toThrow('retired');
  // Once more on from there: the three and the one that stayed.
  await expect(h.tool(lead,'draft_breaking',{...fix,head:at(),replaces:[{...to,superseded_by:pin(3,3)}]})).rejects.toThrow('name 1:1, 3:1, 2:1');
 }finally{await h.stop()}
});

test('published correction refuses stale or invalid pins, closed pulls and a move during commit creation',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,item,fix}=await publishedThree(w),before=gh.writes.length;
  const [first]=fix.replaces,bad='a'.repeat(64);
  for(const delta of [{revision:2},{tree:'a'.repeat(40)},{head:'a'.repeat(40)},{tree:undefined},{text:'other'},
   {replaces:[{...first,digest:bad}]},{replaces:[{...first,superseded_by:{...first.superseded_by,digest:bad}}]},
   {replaces:[{...first,superseded_by:{...first.superseded_by,index:2}}]},
   {replaces:[{...first,superseded_by:first}]}]){
   await expect(h.tool(lead,'draft_breaking',{...fix,...delta})).rejects.toThrow();
  }
  item.state='closed';
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('closed');
  item.state='open';item.pr.merged=true;
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('merged');
  item.pr.merged=false;
  expect(gh.writes.slice(before)).toEqual([]);
  const hold=gh.hold(`POST /repos/${repo}/git/commits`);
  const attempt=h.tool(lead,'draft_breaking',fix);
  await hold.reached;
  const moved=gh.push(repo,item.pr.headRef,{});
  item.pr.head=moved;
  hold.release();
  await expect(attempt).rejects.toThrow('moved');
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('last wrote');
  expect(gh.refs.get(key)).toBe(moved);
  expect(gh.writes.slice(before)).toEqual([`POST /repos/${repo}/git/commits`]);
  nothingRecorded(h);
 }finally{await h.stop()}
});

const updateRefs='POST /graphql updateRefs';
function withLostResponse(lost:'commit'|'ref'){
 const gh=fakeGitHub(),send=gh.fetch;
 let lose=false;
 gh.fetch=(async(input:string,init:RequestInit={})=>{
  const response=await send(input,init);
  if(lose&&init.method==='POST'&&(lost==='commit'?new URL(input).pathname.endsWith('/git/commits'):
   new URL(input).pathname==='/graphql'&&String(init.body).includes('updateRefs'))){
   lose=false;
   throw Error('lost response');
  }
  return response;
 }) as typeof send;
 return {gh,drop:()=>{lose=true}};
}

for(const lost of ['commit','ref'] as const)test(`published correction recovers a lost ${lost} response only at its exact head`,async()=>{
 const {gh,drop}=withLostResponse(lost);
 const w=await world(gh),{h,lead}=w;
 try{
  const {key,item,fix}=await publishedThree(w);
  drop();
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow();
  nothingRecorded(h);
  const check=()=>h.hub.publish.mergeBlocker(repo,item.number,item.pr.head,'dev');
  if(lost==='ref'){
   expect(gh.refs.get(key)).not.toBe(fix.head);
   expect((await check())?.detail).toContain('missing BREAKING CHANGE');
   expect((await h.hub.prs.get(repo,item.number,true)).blockers.map(b=>b.kind)).toContain('squash-migration');
   await give(h,repo,6,'fix');
   await finish(h,w.c,'Docs.',rev1+diff('README.md','# Project','# Project!!!'),'fix');
   await finish(h,w.c,approve,'','review');
  }else expect(gh.refs.get(key)).toBe(fix.head);
  await h.tool(lead,'draft_breaking',fix);
  expect(await check()).toBeNull();
  expect(events(h,'draft.breaking_corrected')).toMatchObject([{parent:fix.head,tree:fix.tree,replaces:fix.replaces,sha:item.pr.head}]);
  expect(gh.writes.filter(x=>x==='POST /graphql')).toHaveLength(1);
  if(lost==='ref')expect(await h.tool(lead,'draft_publish',publish)).toMatchObject({published:true,revision:4});
 }finally{await h.stop()}
});

test('a hold or failed write leaves every note required until a pinned retry lands',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,fix}=await publishedThree(w);
  await h.tool(lead,'draft_hold',publish);
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('held');
  await h.tool(lead,'draft_release',publish);
  const post=`POST /repos/${repo}/git/commits`;
  for(const call of [post,updateRefs]){
   gh.limits.fail={call,status:502,times:1};
   await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow();
   expect(gh.refs.get(key)).toBe(fix.head);
   nothingRecorded(h);
   expect((await status(h,lead)).migration_corrections).toBeUndefined();
  }
  const prepared=events(h,'draft.breaking_prepared').at(-1);
  expect(prepared).toMatchObject({parent:fix.head,tree:fix.tree,replaces:fix.replaces});
  const d=liveDraft(h.db,repo,6)!;
  expect(migrationRetirements(h.db,d,[fix.head,prepared.sha]).size).toBe(0);
  const before=gh.writes.length;
  expect(await h.tool(lead,'draft_breaking',fix)).toMatchObject({sha:prepared.sha});
  expect(migrationRetirements(h.db,d,[fix.head,prepared.sha])).toEqual(new Map([[advice[0],1],[advice[2],1]]));
  expect(()=>migrationRetirements(h.db,d,[fix.head])).toThrow('missing migration correction commit');
  expect(gh.writes.slice(before)).toEqual(['POST /graphql']);
 }finally{await h.stop()}
});

for(const edit of ['commit','title'])test(`a maintainer's ${edit} on an ordinary draft keeps the existing merge checks`,async()=>{
 const w=await world(),{gh,h}=w;
 try{
  const {item}=await publishedThree(w);
  if(edit==='commit')item.pr.head=gh.push(repo,item.pr.headRef,{'README.md':'# Updated\n'});
  else item.title='Updated pull request';
  const before=gh.calls.length;
  expect(await h.hub.publish.mergeBlocker(repo,item.number,item.pr.head,'dev')).toBeNull();
  expect(gh.calls.slice(before).filter(c=>c.includes('/pulls/'))).toEqual([]);
 }finally{await h.stop()}
});

for(const late of [false,true])test(`the pull request shows a landed correction ${late?'only after the call: it says to repeat it, which writes nothing more':'a moment later: the call waits for it'}`,async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,item,fix}=await publishedThree(w);
  const mutation=gh.hold(updateRefs),attempt=h.tool(lead,'draft_breaking',fix).catch((e:Error)=>e.message);
  await mutation.reached;
  const read=gh.hold('GET /repos/'+repo+'/git/ref/heads/');
  mutation.release();await read.reached;
  const sha=gh.refs.get(key)!;
  item.pr.head=fix.head;read.release();
  if(late){
   expect(await attempt).toContain('repeat the same call');
   nothingRecorded(h);
  }else await Bun.sleep(30);
  item.pr.head=sha;
  const before=gh.writes.length;
  expect(late?await h.tool(lead,'draft_breaking',fix):await attempt).toMatchObject({corrected:true,sha});
  expect(gh.writes.slice(before)).toEqual([]);
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
 }finally{await h.stop()}
});

test('a concurrent push after the final read wins the correction ref race',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,item,fix}=await publishedThree(w);
  const hold=gh.hold(updateRefs);
  const attempt=h.tool(lead,'draft_breaking',fix);
  await hold.reached;
  item.pr.head=gh.push(repo,item.pr.headRef,{'README.md':'# Updated\n'});
  hold.release();
  await expect(attempt).rejects.toThrow('moved');
  expect(gh.refs.get(key)).toBe(item.pr.head);
  expect(gh.refs.get(key)).not.toBe(events(h,'draft.breaking_prepared').at(-1).sha);
  nothingRecorded(h);
  expect((await status(h,lead)).migration_corrections).toBeUndefined();
 }finally{await h.stop()}
});

test('corrected heads keep historical credit, require the survivor and preserve later advice',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,item,fix}=await publishedThree(w,advice[0]);
  const credit='Co-authored-by: bob <8+bob@users.noreply.github.com>';
  gh.commits.get(fix.head)!.message+='\n'+credit;
  const check=()=>h.hub.publish.mergeBlocker(repo,item.number,item.pr.head,'dev');
  await h.tool(lead,'draft_breaking',fix);
  const corrected=gh.commits.get(gh.refs.get(key)!)!.message;
  expect(rayFooter(corrected).credits).toContain(credit);
  expect(rayFooter(corrected).notes).toEqual([advice[1]]);
  await h.tool(lead,'draft_breaking',{...publish,text:'Rename sep to delimiter.'});
  const current=gh.commits.get(item.pr.head)!;
  expect(footer(current.message)).toContain(credit);
  expect(await check()).toBeNull();
  const intact=current.message;
  current.message=intact.replace('BREAKING CHANGE: '+advice[1]+'\n','');
  expect((await check())?.detail).toContain('missing BREAKING CHANGE');
  const get=()=>h.hub.prs.get(repo,item.number,true);
  expect((await get()).blockers.find(b=>b.kind==='squash-migration')?.detail).toContain(advice[1]);
  current.message=intact+'\nBREAKING CHANGE: '+advice[0];
  await h.tool(lead,'draft_breaking',{...publish,text:'Update configuration.'});
  const last=gh.commits.get(item.pr.head)!;
  expect(rayFooter(last.message).notes).toContain(advice[0]);
  expect((await get()).ready_to_merge).toBe(true);
  item.pr.head=gh.push(repo,item.pr.headRef,{});
  const pushed=gh.commits.get(item.pr.head)!;
  pushed.message=last.message.replace('BREAKING CHANGE: '+advice[0]+'\n','').replace(credit,'').trim();
  const live=await get();
  expect(live.blockers.find(b=>b.kind==='squash-migration')?.detail).toContain(advice[0]);
  expect(live.blockers.find(b=>b.kind==='squash-credit')?.detail).toContain(credit);
 }finally{await h.stop()}
});

for(const race of ['rewind','close'])test(`published correction refuses a concurrent ${race}`,async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,item,fix}=await publishedThree(w);
  const post=gh.hold(`POST /repos/${repo}/git/commits`);
  const attempt=h.tool(lead,'draft_breaking',fix);
  await post.reached;
  const hold=gh.hold(race==='close'?`GET /repos/${repo}/git/ref/heads/${item.pr.headRef}`:updateRefs);
  post.release();
  await hold.reached;
  if(race==='close')item.state='closed';
  else gh.refs.set(key,item.pr.head=gh.commits.get(fix.head)!.parents[0]!);
  const expected=item.pr.head;
  hold.release();
  await expect(attempt).rejects.toThrow();
  expect(gh.refs.get(key)).toBe(expected);
  nothingRecorded(h);
 }finally{await h.stop()}
});

test('published correction passes live squash and waits for CI at its own head',async()=>{
 const w=await world(),{gh,h,lead,op}=w;
 try{
  const {item,fix}=await publishedThree(w);
  await h.tool(op,'project_set',{repo,automerge:'kinetic'});
  const success={name:'ci',status:'completed',conclusion:'success'};
  gh.checkRuns.set(fix.head,[success]);
  const {sha}=await h.tool(lead,'draft_breaking',fix);
  const merges=()=>gh.calls.filter(x=>x.startsWith(`PUT /repos/${repo}/pulls/${item.number}/merge`));
  for(const run of [null,{name:'ci',status:'queued',conclusion:null},{name:'ci',status:'completed',conclusion:'failure'}]){
   if(run)gh.checkRuns.set(sha,[run]);
   const blockers=(await h.hub.prs.get(repo,item.number,true)).blockers.map(b=>b.kind);
   await h.hub.pipeline.automerge(repo,item.number);
   expect(merges()).toEqual([]);
   expect(blockers).toContain(run?.conclusion?'checks-failing':'checks-pending');
  }
  gh.checkRuns.set(sha,[success]);
  await h.hub.pipeline.automerge(repo,item.number);
  expect(merges()).toHaveLength(1);
  expect(events(h,'action.automerge')).toMatchObject([{head:sha}]);
 }finally{await h.stop()}
});

for(const count of [249,250])test(`published correction with ${count} commits respects the live history limit`,async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w);
  const tip=gh.commits.get(fix.head)!;
  let parent=tip.parents[0]!;
  for(let i=1;i<count;i++){
   const sha=i.toString(16).padStart(40,'0');
   gh.commits.set(sha,{tree:fix.tree,parents:[parent],message:'Earlier change'});
   parent=sha;
  }
  tip.parents=[parent];
  if(count===249){
   await h.tool(lead,'draft_breaking',fix);
   expect((await h.hub.prs.get(repo,item.number,true)).blockers).toEqual([]);
  }
  const before=gh.writes.length;
  await expect(h.tool(lead,'draft_breaking',count===250?fix:{...publish,text:'Rename sep.'})).rejects.toThrow('250');
  expect(gh.writes.slice(before)).toEqual([]);
 }finally{await h.stop()}
});

test('a conflict reported before the correction response is reconciled on landing',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w);
  const hold=gh.hold(updateRefs);
  const attempt=h.tool(lead,'draft_breaking',fix);
  await hold.reached;
  const head=events(h,'draft.breaking_prepared').at(-1).sha,number=item.number;
  gh.push(repo,'dev',{'other.md':'# Updated\n'});
  Object.assign(item.pr,{head,mergeable:false});
  await h.hub.prs.check(repo,number);
  await h.hub.pipeline.idle();
  hold.release();
  await attempt;
  await settle(h);
  expect(events(h,'draft.conflict')).toMatchObject([{head,source:'pull'}]);
 }finally{await h.stop()}
});

// GitHub can condition a ref update on the old SHA, but not on PR state.
// Never record a retirement or try to rewind if closure wins after the final GET.
test('closure during the conditional mutation prevents confirmation',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w);
  const hold=gh.hold(updateRefs);
  const attempt=h.tool(lead,'draft_breaking',fix);
  await hold.reached;
  item.state='closed';
  hold.release();
  await expect(attempt).rejects.toThrow('closed');
  nothingRecorded(h);
  expect(item.pr.head).toBe(events(h,'draft.breaking_prepared').at(-1).sha);
  expect(liveDraft(h.db,repo,6)!.pushed_sha).toBe(fix.head);
  item.state='open';
  const before=gh.writes.length;
  expect((await h.hub.prs.get(repo,item.number,true)).blockers.map(b=>b.kind)).toContain('squash-migration');
  expect(await h.tool(lead,'draft_breaking',fix)).toMatchObject({already:true,sha:item.pr.head});
  expect(events(h,'draft.breaking_corrected')).toMatchObject([{sha:item.pr.head,parent:fix.head}]);
  expect((await h.hub.prs.get(repo,item.number,true)).ready_to_merge).toBe(true);
  expect(gh.writes.slice(before)).toEqual([]);
 }finally{await h.stop()}
});

test('retiring revision 1 leaves equal advice from revision 3 required at the live head',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w,advice[0]);
  await h.tool(lead,'draft_breaking',{...fix,replaces:fix.replaces.slice(0,1)});
  const corrected=gh.commits.get(item.pr.head)!.message;
  expect(rayFooter(corrected).notes).toEqual([advice[1],advice[0]]);
  expect((await h.hub.prs.get(repo,item.number,true)).ready_to_merge).toBe(true);
  item.pr.head=gh.push(repo,item.pr.headRef,{});
  gh.commits.get(item.pr.head)!.message=corrected.replace('BREAKING CHANGE: '+advice[0]+'\n','');
  const live=await h.hub.prs.get(repo,item.number,true);
  expect(live.ready_to_merge).toBe(false);
  expect(live.blockers.find(b=>b.kind==='squash-migration')?.detail).toContain(advice[0]);
 }finally{await h.stop()}
});

test('a prepared correction that never landed cannot move the branch after a newer revision',async()=>{
 const w=await world(),{gh,h,lead,c}=w;
 try{
  const {key,fix}=await publishedThree(w);
  gh.limits.fail={call:updateRefs,status:502,times:1};
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow();
  expect(events(h,'draft.breaking_prepared')).toHaveLength(1);
  await give(h,repo,6,'fix');
  await finish(h,c,'Docs.',rev1+diff('README.md','# Project','# Project!!!'),'fix');
  await finish(h,c,approve,'','review');
  const before=gh.writes.length;
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('latest revision');
  expect(gh.writes.slice(before)).toEqual([]);
  expect(gh.refs.get(key)).toBe(fix.head);
  nothingRecorded(h);
 }finally{await h.stop()}
});

for(const lost of [false,true])test(lost?'an unconfirmed correction cannot automerge even with a complete footer':'consecutive corrections inherit outstanding CI before automerge',async()=>{
 const {gh,drop}=withLostResponse('ref');
 const w=await world(gh),{h,lead,op}=w;
 try{
  const {item,fix}=await publishedThree(w,advice[0]);
  await h.tool(op,'project_set',{repo,automerge:'kinetic'});
  const success={name:'ci',status:'completed',conclusion:'success'};
  gh.checkRuns.set(fix.head,[success]);
  const first={...fix,replaces:fix.replaces.slice(0,1)};
  const blockers=async()=> (await h.hub.prs.get(repo,item.number,true)).blockers.map(b=>b.kind);
  if(lost){
   drop();
   await expect(h.tool(lead,'draft_breaking',first)).rejects.toThrow();
   nothingRecorded(h);
  }else{
   await h.tool(lead,'draft_breaking',first);
   expect(await blockers()).toContain('checks-pending');
   await h.tool(lead,'draft_breaking',{...fix,head:item.pr.head,replaces:fix.replaces.slice(1)});
  }
  const merges=()=>gh.writes.filter(x=>x.endsWith('/merge'));
  await h.hub.pipeline.automerge(repo,item.number);
  expect(merges()).toEqual([]);
  if(lost){
   gh.checkRuns.set(item.pr.head,[success]);
   await h.hub.pipeline.automerge(repo,item.number);
   expect(merges()).toEqual([]);
   await h.tool(lead,'draft_breaking',first);
  }else{
   expect(await blockers()).toContain('checks-pending');
   gh.checkRuns.set(item.pr.head,[success]);
  }
  await h.hub.pipeline.automerge(repo,item.number);
  expect(merges()).toHaveLength(1);
 }finally{await h.stop()}
});

test('published correction refuses mixed commit pages before writing',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,key,fix}=await publishedThree(w);
  const tip=gh.commits.get(fix.head)!;
  const chain=(start:number)=>{
   let parent=tip.parents[0]!;
   for(let i=0;i<100;i++){
    const sha=(start+i).toString(16).padStart(40,'0');
    gh.commits.set(sha,{tree:fix.tree,parents:[parent],message:start===1&&!i?'Early\n\nBREAKING CHANGE: Configure widget.':'Earlier change'});
    parent=sha;
   }
   return parent;
  };
  const real=chain(1),other=chain(101);
  tip.parents=[real];
  const before=gh.writes.length;
  const page=`GET /repos/${repo}/pulls/${item.number}/commits`;
  const one=gh.hold(page);
  const attempt=h.tool(lead,'draft_breaking',fix);
  await one.reached;
  const two=gh.hold(page);
  gh.refs.set(key,item.pr.head=other);
  one.release();
  await two.reached;
  gh.refs.set(key,item.pr.head=fix.head);
  two.release();
  await expect(attempt).rejects.toThrow('ancestry');
  expect(gh.refs.get(key)).toBe(fix.head);
  expect(gh.writes.slice(before)).toEqual([]);
  nothingRecorded(h);
 }finally{await h.stop()}
});

test('independent draft_breaking advice survives retirement of an equal later report and subsequent appends',async()=>{
 const w=await world(),{gh,h,lead,c}=w;
 try{
  const {item,fix}=await publishedThree(w);
  const text='Update config.';
  await h.tool(lead,'draft_breaking',{...publish,text});
  await give(h,repo,6,'fix');
  await finish(h,c,'Docs.\nBREAKING CHANGE: '+text,rev1+diff('README.md','# Project','# Project!!!'),'fix');
  await finish(h,c,approve,'','review');
  await h.tool(lead,'draft_publish',publish);
  const digest=(await status(h,lead)).revisions[3].migration[0].digest;
  const current=()=>gh.commits.get(item.pr.head)!;
  await h.tool(lead,'draft_breaking',{...publish,revision:4,head:item.pr.head,tree:current().tree,
   replaces:[{revision:4,index:1,digest,superseded_by:fix.replaces[0].superseded_by}]});
  const check=async()=>{
   expect(rayFooter(current().message).notes).toContain(text);
   expect((await h.hub.prs.get(repo,item.number,true)).blockers).toEqual([]);
   expect(await h.tool(lead,'draft_breaking',{...publish,text})).toMatchObject({already:true});
  };
  await check();
  await h.tool(lead,'draft_breaking',{...publish,text:'Rename sep.'});
  await check();
 }finally{await h.stop()}
});

for(const reviewed of [true,false])test(`published correction ${reviewed?'accepts a reviewed':'rejects an extra'} leading BOM`,async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const text='\ufeff# Project!!';
  const {key,item,fix}=await publishedThree(w,advice[2],reviewed?rev1+diff('README.md','# Project',text):rev3);
  if(!reviewed){
   // Give the pinned commit a tree differing from the reviewed patch by just the BOM.
   const other=gh.push(repo,item.pr.headRef,{'README.md':text+'\n'});
   gh.refs.set(key,fix.head);
   gh.commits.get(fix.head)!.tree=fix.tree=gh.commits.get(other)!.tree;
  }
  expect(gh.fileAt(repo,item.pr.headRef,'README.md')).toBe(text+'\n');
  const before=gh.writes.length;
  if(reviewed){
   await h.tool(lead,'draft_breaking',fix);
   expect(gh.commits.get(item.pr.head)).toMatchObject({tree:fix.tree,parents:[fix.head]});
  }else{
   await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('pinned reviewed revision');
   expect(gh.refs.get(key)).toBe(fix.head);
   expect(gh.writes.slice(before)).toEqual([]);
   nothingRecorded(h);
  }
 }finally{await h.stop()}
});

test('published correction preserves unrelated code span advice exactly once',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w,'`'+advice[2]+'`');
  const text='`use new_api()`',note='use new_api()';
  const current=()=>gh.commits.get(item.pr.head)!;
  await h.tool(lead,'draft_breaking',{...publish,text});
  // Older hubs wrote the original code span to the branch as well as the event.
  current().message=current().message.replace('BREAKING CHANGE: '+note,'BREAKING CHANGE: '+text);
  await h.tool(lead,'draft_breaking',{...fix,head:item.pr.head});
  expect(rayFooter(current().message).notes).toEqual([advice[1],note]);
  await expect(h.tool(lead,'draft_breaking',{...publish,text:'`'+advice[2]+'`'})).rejects.toThrow('retired');
  for(const value of [text,note])expect(await h.tool(lead,'draft_breaking',{...publish,text:value})).toMatchObject({already:true});
  await h.tool(lead,'draft_breaking',{...publish,text:'Rename sep.'});
  expect(rayFooter(current().message).notes).toEqual([advice[1],note,'Rename sep.']);
  const live=()=>h.hub.prs.get(repo,item.number,true);
  expect((await live()).ready_to_merge).toBe(true);
  current().message=current().message.replace('BREAKING CHANGE: '+note+'\n','');
  expect((await live()).blockers.find(b=>b.kind==='squash-migration')?.detail).toContain(note);
 }finally{await h.stop()}
});

test('published correction ignores fenced migration and credit examples',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w);
  const original=gh.commits.get(fix.head)!;
  const bob='Co-authored-by: bob <8+bob@users.noreply.github.com>';
  original.message=original.message.replace('Fixes #6.','~~~text\nBREAKING CHANGE: Example only.\nCo-authored-by: eve <9+eve@users.noreply.github.com>\n~~~\n\nFixes #6.')+'\n'+bob;
  const messages=[original.message];
  const joined=()=>rayFooter(squashMessage(item.title,messages).message);
  expect(joined().notes).toEqual(advice);
  const credits=joined().credits;
  expect(credits).toContain(bob);
  expect((await h.hub.prs.get(repo,item.number,true)).ready_to_merge).toBe(true);
  await h.tool(lead,'draft_breaking',fix);
  messages.push(gh.commits.get(item.pr.head)!.message);
  expect(joined()).toMatchObject({notes:[advice[1]],credits});
  await h.tool(lead,'draft_breaking',{...publish,text:'Example only.'});
  messages.push(gh.commits.get(item.pr.head)!.message);
  expect(joined()).toMatchObject({notes:[advice[1],'Example only.'],credits});
 }finally{await h.stop()}
});

for(const retry of [true,false])test(`fenced retired advice cannot ${retry?'count as already present':'return via an unrelated append'}`,async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w);
  await h.tool(lead,'draft_breaking',fix);
  const corrected=gh.commits.get(item.pr.head)!;
  corrected.message=corrected.message.replace('Fixes #6.','```\nBREAKING CHANGE: '+advice[0]+'\n```\n\nFixes #6.');
  const messages=[gh.commits.get(fix.head)!.message,corrected.message];
  expect(extracted(messages)).toEqual([advice[1]]);
  if(retry){
   await expect(h.tool(lead,'draft_breaking',{...publish,text:advice[0]})).rejects.toThrow('retired');
  }else{
   await h.tool(lead,'draft_breaking',{...publish,text:'Rename sep.'});
   messages.push(gh.commits.get(item.pr.head)!.message);
   expect(extracted(messages)).toEqual([advice[1],'Rename sep.']);
  }
 }finally{await h.stop()}
});

for(const live of [false,true])test(`an unclosed fence blocks ${live?'live readiness':'a hidden correction'}`,async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w);
  const original=gh.commits.get(fix.head)!;
  if(live)await h.tool(lead,'draft_breaking',fix);
  original.message+='\n\n~~~text';
  const before=gh.writes.length;
  if(live){
   expect(extracted([original.message,gh.commits.get(item.pr.head)!.message])).toEqual(advice);
   expect((await h.hub.prs.get(repo,item.number,true)).blockers.map(b=>b.kind)).toContain('squash-migration');
   expect(await h.hub.publish.mergeBlocker(repo,item.number,item.pr.head,'dev')).not.toBeNull();
  }else{
   await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('BREAKING CHANGE');
   nothingRecorded(h);
  }
  expect(gh.writes.slice(before)).toEqual([]);
 }finally{await h.stop()}
});

test('malformed manual credit explicitly refuses a correction before writing',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {fix}=await publishedThree(w),before=gh.writes.length;
  gh.commits.get(fix.head)!.message+='\nCo-authored-by: Pat <missing-address>';
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('malformed credit');
  expect(gh.writes.slice(before)).toEqual([]);
  nothingRecorded(h);
 }finally{await h.stop()}
});

test('direct item_merge waits for corrected head CI despite green parent checks',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w);
  const success={name:'ci',status:'completed',conclusion:'success'};
  gh.checkRuns.set(fix.head,[success]);
  const {sha}=await h.tool(lead,'draft_breaking',fix);
  const merge=()=>h.tool(lead,'item_merge',{repo,number:item.number,sha});
  expect((await h.hub.prs.get(repo,item.number,true)).blockers.map(b=>b.kind)).toContain('checks-pending');
  await expect(merge()).rejects.toThrow('checks pending: ci');
  expect(gh.writes.filter(x=>x.endsWith('/merge'))).toEqual([]);
  gh.checkRuns.set(sha,[success]);
  await merge();
  expect(gh.writes.filter(x=>x.endsWith('/merge'))).toHaveLength(1);
 }finally{await h.stop()}
});

// Rayforce's trailers() joins continuation lines; independent expected values, not rayFooter's own.
for(const continuation of ['\n  only for CSV files.','\nonly for CSV files.'])test(`continued unrelated advice survives correction and later publication intact (${continuation.startsWith('\n ')?'indented':'unindented'})`,async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {item,fix}=await publishedThree(w),full='Specify a schema only for CSV files.';
  const original=gh.commits.get(fix.head)!;
  original.message=original.message.replace('BREAKING CHANGE: '+advice[2],'BREAKING CHANGE: '+advice[2]+'\nBREAKING CHANGE: Specify a schema'+continuation);
  const messages=[original.message];
  expect(extracted(messages)).toEqual([...advice,full]);
  await h.tool(lead,'draft_breaking',fix);
  messages.push(gh.commits.get(item.pr.head)!.message);
  expect(footer(messages.at(-1)!)).toContain('BREAKING CHANGE: '+full+'\n');
  expect(extracted(messages)).toEqual([advice[1],full]);
  expect((await h.hub.prs.get(repo,item.number,true)).ready_to_merge).toBe(true);
  expect(await h.hub.publish.mergeBlocker(repo,item.number,item.pr.head,'dev')).toBeNull();
  expect(await h.tool(lead,'draft_breaking',{...publish,text:full})).toMatchObject({already:true});
  await h.tool(lead,'draft_breaking',{...publish,text:'Rename sep.'});
  messages.push(gh.commits.get(item.pr.head)!.message);
  expect(extracted(messages)).toEqual([advice[1],full,'Rename sep.']);
 }finally{await h.stop()}
});

test('continued advice or credit that cannot be preserved refuses a correction before writing',async()=>{
 for(const added of ['\nBREAKING CHANGE: Specify a schema\n  '+'x'.repeat(500),'\nCo-authored-by: Pat Example <pat@example.org>\n  and friends'])
 {
  const w=await world(),{gh,h,lead}=w;
  try{
   const {fix}=await publishedThree(w),before=gh.writes.length;
   gh.commits.get(fix.head)!.message+=added;
   await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow(added.includes('Co-authored')?'malformed credit':'BREAKING CHANGE');
   expect(gh.writes.slice(before)).toEqual([]);
   nothingRecorded(h);
  }finally{await h.stop()}
 }
});

test('direct item_merge refuses a correction head whose confirmation is still pending',async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,item,fix}=await publishedThree(w);
  const success={name:'ci',status:'completed',conclusion:'success'};
  gh.checkRuns.set(fix.head,[success]);
  const update=gh.hold(updateRefs);
  const attempt=h.tool(lead,'draft_breaking',fix);
  await update.reached;
  // Pause the confirming reads right after GitHub moved the branch.
  const confirm=gh.hold(`GET /repos/${repo}/git/ref/heads/${item.pr.headRef}`);
  update.release();
  await confirm.reached;
  const sha=gh.refs.get(key)!;
  expect(sha).toBe(events(h,'draft.breaking_prepared').at(-1).sha);
  expect(item.pr.head).toBe(sha);
  expect(events(h,'draft.breaking_corrected')).toEqual([]);
  const merges=()=>gh.writes.filter(x=>x.endsWith('/merge'));
  // The merge passes its CI gate while only the prepared commit is known, then
  // pauses in its ancestry read until the correction is confirmed.
  const ancestry=gh.hold(`GET /repos/${repo}/git/ref/heads/dev`);
  const result=h.tool(lead,'item_merge',{repo,number:item.number,sha}).then(()=>'merged',e=>String(e?.message??e));
  const first=await Promise.race([ancestry.reached.then(()=>'paused'),result]);
  confirm.release();
  await attempt;
  ancestry.release();
  expect(first==='paused'?await result:first).toContain('checks pending: ci');
  expect(events(h,'draft.breaking_corrected')).toHaveLength(1);
  await expect(h.tool(lead,'item_merge',{repo,number:item.number,sha})).rejects.toThrow('checks pending: ci');
  expect(merges()).toEqual([]);
  gh.checkRuns.set(sha,[success]);
  await h.tool(lead,'item_merge',{repo,number:item.number,sha});
  expect(merges()).toHaveLength(1);
 }finally{await h.stop()}
});

for(const push of ['no footer','dropped correction','intact footer'])test(`direct item_merge after a maintainer push to a corrected draft: ${push}`,async()=>{
 const w=await world(),{gh,h,lead}=w;
 try{
  const {key,item,fix}=await publishedThree(w);
  const success={name:'ci',status:'completed',conclusion:'success'};
  const {sha:corrected}=await h.tool(lead,'draft_breaking',fix);
  const message=gh.commits.get(corrected)!.message;
  let head:string;
  if(push==='dropped correction'){
   // Rewritten on the pre-correction head, with the corrected footer copied.
   head='d'.repeat(40);
   gh.commits.set(head,{tree:fix.tree,parents:[fix.head],message});
   gh.refs.set(key,head);
  }else{
   head=gh.push(repo,item.pr.headRef,{});
   gh.commits.get(head)!.message=push==='no footer'?'Tidy up':message;
  }
  item.pr.head=head;
  gh.checkRuns.set(head,[success]);
  const merges=()=>gh.writes.filter(x=>x.endsWith('/merge'));
  const merge=()=>h.tool(lead,'item_merge',{repo,number:item.number,sha:head});
  const blocker=await h.hub.publish.mergeBlocker(repo,item.number,head,'dev');
  if(push==='intact footer'){
   expect(blocker).toBeNull();
   expect((await h.hub.prs.get(repo,item.number,true)).ready_to_merge).toBe(true);
   await merge();
   expect(merges()).toHaveLength(1);
   return;
  }
  expect(blocker?.detail).toContain(push==='no footer'?'BREAKING CHANGE':'correction');
  await expect(merge()).rejects.toThrow('not merged');
  expect(merges()).toEqual([]);
 }finally{await h.stop()}
});
