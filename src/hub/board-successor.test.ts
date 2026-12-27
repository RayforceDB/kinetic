// #166: a maintainer's metadata-only commit on a published draft's branch (one commit on the head Kinetic last wrote,
// the same tree) blocks the next revision's publication ("someone pushed meanwhile"). An operator signed in on the board
// previews it (draft.successor) and acknowledges it for the latest revision (draft.successor_acknowledge): recorded only,
// with its audit and a note to the lead, nothing written to GitHub. The lead's next draft_publish checks it all again and
// pushes the revision on top of it as a fast forward; the commit stays in the branch's history and pushed_sha only ever
// becomes the revision's own commit.
import {test,expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import type {Revision} from './drafts';

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string,public:number}>('event',{type},{order:'seq',cols:['seq','subject','data','public']})
 .map(e=>({seq:e.seq,subject:e.subject,public:e.public===1,...JSON.parse(e.data)}));
const all=(h:StartedHub)=>h.db.count('event',{});
// What a refusal could have recorded: every event but what the hub tells by itself meanwhile of the push someone else
// made (#375): the pull request's status read again, and the lead's actions on it (lead-decides) with their notes.
const background=new Set(['pr.status','hub.actionable','hub.action_end']);
const recordedAny=(h:StartedHub)=>h.db.find<{type:string,data:string}>('event',{},{cols:['type','data']})
 .filter(e=>!background.has(e.type)&&!(e.type==='room.message'&&JSON.parse(e.data).action!==undefined)).length;
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');
const rev3=rev2+diff('NOTES.md','x','y');
const migration='The option a is now b: rename it in your configuration.';
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));
const sha=(s:string)=>createHash('sha1').update(s).digest('hex');
// The commit message of a maintainer's metadata-only commit that stays inside the draft.
const good=`Add the migration note\n\nFixes #6.\n\nBREAKING CHANGE: ${migration}\nCo-authored-by: alice <7+alice@users.noreply.github.com>`;

async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await h.hub.publish.idle();await h.hub.pipeline.idle();
 await Bun.sleep(20);
 return a;
}
// Revision 1 published as pull request #1000 and reviewed; revision 2 written (reviewed when review is true).
// autopublish: the hub publishes ready drafts by itself; partial: the writer was given partial work on #6 (its pull
// request closes nothing); notes: false, revision 1 says nothing breaks (the draft has no migration notes).
async function world(o:{review?:boolean,autopublish?:boolean,partial?:boolean,notes?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n','NOTES.md':'x\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 gh.permissions.set(`${repo} maint`,'maintain');
 const h=await startHub({fake:gh,operators:['boss'],autopublish:o.autopublish===true});
 h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 if(o.partial)await h.tool(lead,'item_give',{repo,number:6,role:'fix',scope:'partial',trivial:true,why:'Only the crash, not the docs.'});
 else await give(h,repo,6,'fix');
 await finish(h,c,o.notes===false?'Fixed.':`Fixed.\nBREAKING CHANGE: ${migration}`,rev1);
 await finish(h,c,approve);
 // With autopublish the hub published revision 1 by itself.
 if(!o.autopublish)expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:1});
 expect(gh.pulls.length).toBe(1);
 const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
 gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(key)!,headRef:pull.head}});
 await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Docs too.'});
 await finish(h,c,'Docs too.',rev2);
 if(o.review!==false)await finish(h,c,approve);
 const item=()=>gh.items.get(repo)!.find(i=>i.number===pull.number)!;
 const draft=()=>h.db.get<{id:number,pushed_sha:string,pending_sha:string|null,published_rev:number}>('draft',{})!;
 const pushed=draft().pushed_sha;
 // A commit on top of parent (the branch's head by default) with that tree (parent's by default), the branch and its pull request moved to it.
 const external=(message:string,x:{parent?:string,tree?:string,parents?:string[]}={})=>{
  const parent=x.parent??gh.refs.get(key)!,parents=x.parents??[parent];
  const s=sha(`external ${message} ${parents.join()} ${x.tree??''}`);
  gh.commits.set(s,{tree:x.tree??gh.commits.get(parent)!.tree,parents,message,author:{login:'maint',type:'User',id:3},verified:false});
  gh.refs.set(key,s);item().pr!.head=s;
  return s;
 };
 // The branch back where Kinetic left it, its pull request open on it.
 const reset=()=>{gh.refs.set(key,pushed);const i=item();i.pr!.head=pushed;i.pr!.headRef=pull.head;i.pr!.merged=false;i.state='open'};
 return {gh,h,lead,c,pull,key,item,draft,pushed,external,reset};
}
const recorded=(h:StartedHub)=>({acks:events(h,'draft.successor_acknowledged').length,actions:events(h,'action.draft_successor').length,
 notes:events(h,'room.message').filter(m=>/acknowledged on the board/.test(m.text)).length});

test('acknowledged on the board for the latest revision, the lead\'s draft_publish goes on top of the commit as a fast forward; the acknowledgment writes nothing',async()=>{
 const w=await world({review:false});
 const {gh,h,lead,c,key,pushed}=w;
 try{
  const child=w.external(good);
  // Revision 2 is not reviewed yet: refused as not ready, nothing written.
  let before=writes(gh).length;
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Docs reviewed.'})).rejects.toThrow('not ready at revision 2');
  expect(gh.refs.get(key)).toBe(child);

  // The preview: the commit with its pins; nothing recorded, nothing written.
  const boss=await h.board(h.signIn('boss',1));
  const n0=all(h);
  const preview=await boss.request('draft.successor',{repo,number:6});
  expect(structuredClone(preview)).toMatchObject({repo,number:6,revision:2,parent:pushed,child,tree:gh.commits.get(pushed)!.tree,branch:w.pull.head,pull_url:w.pull.html_url,
   message:{subject:'Add the migration note',closes:true,credit:1,breaking:1},fingerprint:expect.stringMatching(/^[0-9a-f]{64}$/)});
  expect(preview.already).toBeUndefined();
  expect(all(h)).toBe(n0);
  expect(writes(gh).length).toBe(before);

  // Acknowledged: one event, one audit, one note to the lead; nothing written to GitHub, pushed_sha unchanged.
  const ack={repo,number:6,revision:2,parent:pushed,child,fingerprint:preview.fingerprint,why:'The maintainer only added the migration trailer.'};
  expect(await boss.request('draft.successor_acknowledge',ack)).toMatchObject({acknowledged:true,revision:2,parent:pushed,child});
  expect(recorded(h)).toEqual({acks:1,actions:1,notes:1});
  expect(events(h,'draft.successor_acknowledged')[0]).toMatchObject({public:false,draft:w.draft().id,revision:2,parent:pushed,child,why:ack.why,by:{login:'boss'}});
  expect(events(h,'action.draft_successor')[0]).toMatchObject({public:false,via:'board',acknowledged:true,by:{login:'boss'}});
  const note=events(h,'room.message').find(m=>/acknowledged on the board/.test(m.text))!;
  expect(note).toMatchObject({mentions:['lead'],for:expect.anything()});
  expect(note.text).toContain('Nothing was written to GitHub and nothing is published');
  expect(writes(gh).length).toBe(before);
  expect(w.draft().pushed_sha).toBe(pushed);
  // The same again: already, nothing recorded; the preview says so too.
  const n1=all(h);
  expect(await boss.request('draft.successor_acknowledge',ack)).toMatchObject({already:true});
  expect((await boss.request('draft.successor',{repo,number:6})).already).toBe(true);
  expect(all(h)).toBe(n1);

  // The acknowledgment passes no gate: the unreviewed revision is still refused, nothing written.
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Docs reviewed.'})).rejects.toThrow('not ready at revision 2');
  expect(writes(gh).length).toBe(before);
  await finish(h,c,approve);

  // The lead publishes: one commit on top of the acknowledged one, a fast forward; the commit stays, never rewritten.
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Docs reviewed.'});
  expect(out).toMatchObject({published:true,kind:'commit',revision:2});
  const head=gh.refs.get(key)!;
  expect(out.sha).toBe(head);
  expect(gh.commits.get(head)!.parents).toEqual([child]);
  expect(gh.commits.get(child)).toMatchObject({parents:[pushed],message:good});
  expect(gh.fileAt(repo,w.pull.head,'README.md')).toBe('# Project!\n');
  expect(writes(gh).filter(x=>x.startsWith('PATCH'))).toEqual([`PATCH /repos/${repo}/git/refs/heads/${w.pull.head}`]);
  // pushed_sha is the revision's own commit, never the external one: reviews and checks count at that head.
  expect(w.draft()).toMatchObject({pushed_sha:head,published_rev:2,pending_sha:null});
  expect(events(h,'draft.published').filter(e=>e.revision===2).map(e=>e.sha)).toEqual([head]);
 }finally{await h.stop()}
});

test('only an operator signed in on the board previews or acknowledges: anonymous, a maintainer, an agent and a token are refused',async()=>{
 const w=await world();
 const {h,lead,pushed}=w;
 try{
  const child=w.external(good);
  const boss=await h.board(h.signIn('boss',1));
  const preview=await boss.request('draft.successor',{repo,number:6});
  const ack={repo,number:6,revision:2,parent:pushed,child,fingerprint:preview.fingerprint,why:'Metadata only.'};
  const anon=await h.board(null),stranger=await h.board(h.signIn('mallory',2)),maint=await h.board(h.signIn('maint',3));
  const agent=await h.connect(h.pairNode({login:'boss',id:1})),token=await h.connect(lead);
  const n0=all(h);
  for(const who of [anon,stranger,maint,agent,token])for(const [m,p] of [['draft.successor',{repo,number:6}],['draft.successor_acknowledge',ack]] as const){
   const e=await who.request(m,p).then(()=>null,(x:Error)=>x);
   expect(e?.message).toMatch(/as an operator|hub.s operators/);
  }
  expect(all(h)).toBe(n0);
  expect(recorded(h)).toEqual({acks:0,actions:0,notes:0});
  // Malformed pins are refused before anything is read.
  await expect(boss.request('draft.successor_acknowledge',{...ack,child:'abc'})).rejects.toThrow('takes {repo, number, revision, parent, child, fingerprint, why}');
  await expect(boss.request('draft.successor_acknowledge',{...ack,why:' '})).rejects.toThrow('takes');
 }finally{await h.stop()}
});

test('refused with nothing recorded: a changed tree, a merge, two commits, a closed or merged pull request, another head ref, a head that differs, a pending or prepared write, and metadata outside the draft',async()=>{
 const w=await world();
 const {gh,h,pushed}=w;
 try{
  const boss=await h.board(h.signIn('boss',1));
  // The commit is refused before any fingerprint is compared: any will do.
  const fp='0'.repeat(64);
  const cases:[string,()=>string,string][]=[
   ['a changed tree',()=>{const s=gh.push(repo,w.pull.head,{'NOTES.md':'changed\n'});w.item().pr!.head=s;return s},'changes files'],
   ['a merge',()=>w.external('Merge dev',{parents:[pushed,gh.refs.get(`${repo} main`)!]}),'is a merge (2 parents)'],
   ['two commits',()=>{w.external('One');return w.external('Two')},'more than one commit'],
   ['a closed pull request',()=>{const s=w.external(good);w.item().state='closed';return s},'is closed'],
   ['a merged pull request',()=>{const s=w.external(good);w.item().pr!.merged=true;return s},'is merged'],
   ['another head ref',()=>{const s=w.external(good);w.item().pr!.headRef='feature';return s},'is not on kinetic/task-'],
   ['a pull request head that is not the ref',()=>{const s=w.external(good);w.item().pr!.head=pushed;return s},'is not its branch\'s'],
   ['a closing directive for another issue',()=>w.external('Note\n\nCloses #7.'),'closing directive outside the draft\'s scope'],
   ['a closing directive in another repository',()=>w.external('Note\n\nFixes other/project#6'),'closing directive outside the draft\'s scope'],
   ['a co-author outside the credit',()=>w.external('Note\n\nCo-authored-by: mallory <66+mallory@users.noreply.github.com>'),'outside the draft\'s expected credit'],
   ['a malformed co-author',()=>w.external('Note\n\nCo-authored-by: Mallory <m@example.com>'),'Co-authored-by line Kinetic does not read'],
   ['a new migration line',()=>w.external('Note\n\nBREAKING CHANGE: everything changed.'),'not in the draft\'s migration notes'],
   // GitHub closes GH-N references too, in any case.
   ['a GH- closing reference to another issue',()=>w.external('Note\n\nCloses GH-7'),'closing directive outside the draft\'s scope'],
   ['a gh- closing reference to another issue',()=>w.external('Note\n\nfixes gh-7.'),'closing directive outside the draft\'s scope'],
   ['GH- among other references',()=>w.external('Note\n\nFixes #6, GH-7'),'closing directive outside the draft\'s scope'],
   // Breaking-change text that is not exactly a known note on a trailer line of its own, even with the known text.
   ['a breaking change as a heading',()=>w.external(`Note\n\n# BREAKING CHANGE: ${migration}`),'not in the draft\'s migration notes'],
   ['a breaking change as a numbered item',()=>w.external(`Note\n\n1. BREAKING CHANGE: ${migration}`),'not in the draft\'s migration notes'],
   ['a breaking change as a list item',()=>w.external(`Note\n\n- BREAKING CHANGE: ${migration}`),'not in the draft\'s migration notes'],
   ['a breaking change inside a sentence',()=>w.external(`Note. BREAKING CHANGE: ${migration}`),'not in the draft\'s migration notes'],
   ['a breaking change in lower case',()=>w.external(`Note\n\nbreaking change: ${migration}`),'not in the draft\'s migration notes'],
   ['a hyphenated breaking change with new text',()=>w.external('Note\n\nBREAKING-CHANGE: x is gone'),'not in the draft\'s migration notes'],
   ['a known note continued on the next line',()=>w.external(`Note\n\nBREAKING CHANGE: ${migration}\nAlso delete your cache.`),'a line continuing BREAKING CHANGE text'],
  ];
  for(const [what,make,error] of cases){
   w.reset();
   const child=make(),n0=recordedAny(h),before=writes(gh).length;
   const a=await boss.request('draft.successor',{repo,number:6}).then(()=>null,(x:Error)=>x);
   expect(`${what}: ${a?.message}`).toContain(error);
   const b=await boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:pushed,child,fingerprint:fp,why:'x'}).then(()=>null,(x:Error)=>x);
   expect(`${what}: ${b?.message}`).toContain(error);
   expect(b!.message).toContain('Nothing was recorded');
   expect(recordedAny(h)).toBe(n0);
   expect(writes(gh).length).toBe(before);
  }
  // What stays inside the draft: its own issue as GH-6, the known note as BREAKING-CHANGE, a ! subject with notes, a trailer after it.
  for(const ok of [`docs!: keep the note\n\nResolves gh-6\n\nBREAKING-CHANGE: ${migration}\nCo-authored-by: alice <7+alice@users.noreply.github.com>`]){
   w.reset();
   const child=w.external(ok);
   expect(await boss.request('draft.successor',{repo,number:6})).toMatchObject({child,message:{closes:true,credit:1,breaking:1}});
  }
  expect(recorded(h)).toEqual({acks:0,actions:0,notes:0});
  // A write of Kinetic's own in flight: a pending push, a prepared commit not recorded as pushed.
  w.reset();
  const child=w.external(good);
  h.db.update('draft',{id:w.draft().id},{pending_sha:'e'.repeat(40),pending_rev:2});
  await expect(boss.request('draft.successor',{repo,number:6})).rejects.toThrow('is pending');
  // The way out it names is one that exists: a person decides, never draft_publish around someone's commit.
  await expect(boss.request('draft.successor',{repo,number:6})).rejects.toThrow('a person decides: moving the branch back to');
  await expect(boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:pushed,child,fingerprint:fp,why:'x'})).rejects.toThrow('is pending');
  h.db.update('draft',{id:w.draft().id},{pending_sha:null,pending_rev:null});
  h.hub.store.write(emit=>emit('draft.breaking_prepared',`${repo}#6`,{repo,number:6,draft:w.draft().id,sha:'f'.repeat(40),parent:pushed,text:migration},false));
  await expect(boss.request('draft.successor',{repo,number:6})).rejects.toThrow('its push is not recorded');
  await expect(boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:pushed,child,fingerprint:fp,why:'x'})).rejects.toThrow('its push is not recorded');
  expect(recorded(h)).toEqual({acks:0,actions:0,notes:0});
 }finally{await h.stop()}
});

test('the hub never publishes on top of an acknowledged commit by itself (a late approval, a hold released, a restart); the lead\'s own draft_publish does',async()=>{
 // Each scenario: acknowledged on the board, the hub's own publication refused with nothing written (its refusal said to
 // the lead), then the lead's draft_publish goes on top of the commit.
 const autoRefused=(w:Awaited<ReturnType<typeof world>>,before:number,child:string)=>{
  expect(writes(w.gh).length).toBe(before);
  expect(w.gh.refs.get(w.key)).toBe(child);
  expect(w.draft()).toMatchObject({pushed_sha:w.pushed,published_rev:1});
  const auto=events(w.h,'action.autopublish').filter(e=>e.revision===2);
  expect(auto.length).toBeGreaterThan(0);
  for(const a of auto)expect(a).toMatchObject({published:false,error:expect.stringContaining('only the lead\'s own draft_publish publishes on top of it')});
  expect(events(w.h,'draft.publishing').filter(e=>e.revision===2)).toEqual([]);
 };
 const leadPublishes=async(h:StartedHub,lead:string,w:Awaited<ReturnType<typeof world>>,child:string)=>{
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed; the acknowledged commit stays.'});
  expect(out).toMatchObject({published:true,kind:'commit',revision:2});
  expect(w.gh.commits.get(out.sha)!.parents).toEqual([child]);
  expect(w.gh.refs.get(w.key)).toBe(out.sha);
  expect(events(h,'draft.publishing').filter(e=>e.revision===2).map(e=>e.by)).toEqual([expect.objectContaining({scope:'lead'})]);
 };
 const acknowledge=async(h:StartedHub,w:Awaited<ReturnType<typeof world>>,child:string)=>{
  const boss=await h.board(h.signIn('boss',1));
  const p=await boss.request('draft.successor',{repo,number:6});
  await boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:w.pushed,child,fingerprint:p.fingerprint,why:'Metadata only.'});
  boss.close?.();
 };

 // A late approval: acknowledged first, the review approves after, the hub tries to publish by itself.
 {
  const w=await world({review:false,autopublish:true});
  try{
   expect(w.draft().published_rev).toBe(1);
   const child=w.external(good);
   await acknowledge(w.h,w,child);
   const before=writes(w.gh).length;
   await finish(w.h,w.c,approve);
   autoRefused(w,before,child);
   await leadPublishes(w.h,w.lead,w,child);
  }finally{await w.h.stop()}
 }
 // A hold released: approved while held, acknowledged, released; the hub tries to publish by itself.
 {
  const w=await world({review:false,autopublish:true});
  try{
   const child=w.external(good);
   await w.h.tool(w.lead,'draft_hold',{repo,number:6,why:'Waiting for the maintainer.'});
   await finish(w.h,w.c,approve);
   await acknowledge(w.h,w,child);
   const before=writes(w.gh).length;
   await w.h.tool(w.lead,'draft_release',{repo,number:6});
   await w.h.hub.publish.idle();await w.h.hub.pipeline.idle();await Bun.sleep(20);
   autoRefused(w,before,child);
   await leadPublishes(w.h,w.lead,w,child);
  }finally{await w.h.stop()}
 }
 // A restart: approved and acknowledged on a hub that does not publish by itself, then started again with autopublish:
 // its sweep tries to publish the ready draft.
 {
  const w=await world();
  let h2:StartedHub|null=null;
  try{
   const child=w.external(good);
   await acknowledge(w.h,w,child);
   await w.h.stop();
   const before=writes(w.gh).length;
   h2=await startHub({db:w.h.db,fake:w.gh,operators:['boss'],autopublish:true});
   await h2.hub.start();
   for(let i=0;i<3;i++){await h2.hub.pipeline.idle();await h2.hub.publish.idle();await Bun.sleep(20)}
   autoRefused({...w,h:h2},before,child);
   await leadPublishes(h2,w.lead,{...w,h:h2},child);
  }finally{await h2?.stop()}
 }
});

test('a partial draft closes nothing, and a ! subject needs the draft\'s migration notes',async()=>{
 {
  const w=await world({partial:true});
  try{
   const boss=await w.h.board(w.h.signIn('boss',1));
   for(const m of ['Note\n\nFixes #6','Note\n\nCloses GH-6','Note\n\nResolves https://github.com/octo/project/issues/6']){
    w.reset();
    const child=w.external(m),n0=all(w.h);
    await expect(boss.request('draft.successor',{repo,number:6})).rejects.toThrow('the draft is partial work on #6 and closes nothing');
    await expect(boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:w.pushed,child,fingerprint:'0'.repeat(64),why:'x'})).rejects.toThrow('closes nothing');
    expect(all(w.h)).toBe(n0);
   }
   // Without a closing directive the partial draft's commit is fine.
   w.reset();
   const child=w.external('Refs #6: note');
   expect(await boss.request('draft.successor',{repo,number:6})).toMatchObject({child,message:{closes:false}});
  }finally{await w.h.stop()}
 }
 {
  const w=await world({notes:false});
  try{
   const boss=await w.h.board(w.h.signIn('boss',1));
   for(const m of ['feat!: drop a','fix(core)!: drop a\n\nFixes #6']){
    w.reset();
    w.external(m);
    await expect(boss.request('draft.successor',{repo,number:6})).rejects.toThrow('a breaking-change marker (!) in its subject, and the draft has no migration notes');
   }
   w.reset();
   const child=w.external('fix: note\n\nFixes #6');
   expect(await boss.request('draft.successor',{repo,number:6})).toMatchObject({child,message:{closes:true,breaking:0}});
   expect(recorded(w.h)).toEqual({acks:0,actions:0,notes:0});
  }finally{await w.h.stop()}
 }
});

test('the acknowledgment waits for the draft\'s other writes and checks Kinetic\'s own writes again when it records',async()=>{
 const w=await world();
 const {gh,h,lead,pushed}=w;
 try{
  const boss=await h.board(h.signIn('boss',1));
  const child=w.external(good);
  const p=await boss.request('draft.successor',{repo,number:6});
  const ack={repo,number:6,revision:2,parent:pushed,child,fingerprint:p.fingerprint,why:'Metadata only.'};
  // A prepared commit appears while the acknowledgment reads GitHub: refused when it records, nothing recorded.
  const commitRead=gh.hold(`GET /repos/${repo}/git/commits/${child}`);
  const pending=boss.request('draft.successor_acknowledge',ack).then(()=>null,(x:Error)=>x);
  await commitRead.reached;
  h.hub.store.write(emit=>emit('draft.credit_prepared',`${repo}#6`,{repo,number:6,draft:w.draft().id,sha:'f'.repeat(40),parent:pushed},false));
  commitRead.release();
  expect((await pending)?.message).toContain('(draft_credit) on');
  expect((await pending)?.message).toContain('Nothing was recorded');
  expect(recorded(h)).toEqual({acks:0,actions:0,notes:0});
  h.hub.store.write(emit=>emit('draft.credited',`${repo}#6`,{repo,number:6,draft:w.draft().id,sha:'f'.repeat(40),credited:[]},false));

  // The lead's draft_publish in flight (the draft's serial queue): the acknowledgment waits for it to finish.
  w.reset();
  const lost=gh.hold(`GET /repos/${repo}/git/ref/heads/${w.pull.head}`);
  const publishing=h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'});
  await lost.reached;
  const calls=gh.calls.length;
  const acking=boss.request('draft.successor_acknowledge',ack).then(()=>null,(x:Error)=>x);
  await Bun.sleep(50);
  expect(gh.calls.length).toBe(calls);
  lost.release();
  expect(await publishing).toMatchObject({published:true,revision:2});
  // Revision 2 is on the pull request now, on the head Kinetic wrote: nothing to acknowledge, nothing recorded.
  expect((await acking)?.message).toMatch(/Kinetic last wrote .* not .*since the preview/);
  expect(recorded(h)).toEqual({acks:0,actions:0,notes:0});
 }finally{await h.stop()}
});

test('races: the branch moving after the preview or after the acknowledgment, a new revision, and a lost answer to the ref update recorded once',async()=>{
 const w=await world();
 const {gh,h,lead,c,key,pushed}=w;
 try{
  const boss=await h.board(h.signIn('boss',1));
  const publish=()=>h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'});
  // Moved after the preview: the acknowledgment of the previewed commit is stale; nothing recorded.
  const first=w.external(good);
  const p1=await boss.request('draft.successor',{repo,number:6});
  w.reset();
  const second=w.external(`${good}\n`);
  await expect(boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:pushed,child:first,fingerprint:p1.fingerprint,why:'x'})).rejects.toThrow('moved since the preview');
  expect(recorded(h)).toEqual({acks:0,actions:0,notes:0});
  // A fingerprint not of the commit read: stale too.
  await expect(boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:pushed,child:second,fingerprint:p1.fingerprint,why:'x'})).rejects.toThrow('changed since the preview');
  expect(recorded(h)).toEqual({acks:0,actions:0,notes:0});

  // Moved after the acknowledgment: on top of it, or another commit in its place: refused, nothing pushed.
  const p2=await boss.request('draft.successor',{repo,number:6});
  await boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:pushed,child:second,fingerprint:p2.fingerprint,why:'Metadata only.'});
  expect(recorded(h)).toEqual({acks:1,actions:1,notes:1});
  let before=writes(gh).length;
  const onTop=w.external('More');
  await expect(publish()).rejects.toThrow('someone pushed meanwhile');
  w.reset();
  w.external(`${good}\n\n`);
  await expect(publish()).rejects.toThrow('someone pushed meanwhile');
  expect(writes(gh).length).toBe(before);
  expect(gh.commits.get(onTop)!.parents).toEqual([second]);

  // A new revision: the acknowledgment was of revision 2, so revision 3 is refused until acknowledged again.
  w.reset();
  gh.refs.set(key,second);w.item().pr!.head=second;
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Notes too.'});
  await finish(h,c,'Notes too.',rev3);
  await finish(h,c,approve);
  before=writes(gh).length;
  await expect(publish()).rejects.toThrow('someone pushed meanwhile');
  await expect(boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:pushed,child:second,fingerprint:p2.fingerprint,why:'x'})).rejects.toThrow('not 2');
  expect(writes(gh).length).toBe(before);
  expect(recorded(h)).toEqual({acks:1,actions:1,notes:1});
  const p3=await boss.request('draft.successor',{repo,number:6});
  expect(p3).toMatchObject({revision:3,child:second});
  expect(p3.fingerprint).not.toBe(p2.fingerprint);
  await boss.request('draft.successor_acknowledge',{repo,number:6,revision:3,parent:pushed,child:second,fingerprint:p3.fingerprint,why:'Still metadata only.'});
  expect(recorded(h)).toEqual({acks:2,actions:2,notes:2});

  // The ref update lands but its answer is lost: the retry finds the commit on the branch and records it once.
  gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${w.pull.head}`,status:502,times:1};
  const commits=()=>gh.calls.filter(x=>x===`POST /repos/${repo}/git/commits`).length;
  await expect(publish()).rejects.toThrow();
  const made=w.draft().pending_sha!;
  expect(made).toMatch(/^[0-9a-f]{40}$/);
  expect(gh.commits.get(made)!.parents).toEqual([second]);
  expect(w.draft().pushed_sha).toBe(pushed);
  // As GitHub would have done it (the fake fails before moving the branch).
  gh.refs.set(key,made);w.item().pr!.head=made;
  const n=commits();
  expect(await publish()).toMatchObject({kind:'commit',revision:3,sha:made});
  await expect(publish()).rejects.toThrow('revision 3 is on https://github.com/octo/project/pull/1000 already');
  expect(commits()).toBe(n);
  expect(events(h,'draft.published').filter(e=>e.revision===3).length).toBe(1);
  expect(w.draft()).toMatchObject({pushed_sha:made,published_rev:3,pending_sha:null});
  expect(gh.commits.get(second)!.parents).toEqual([pushed]);
 }finally{await h.stop()}
});

test('on Rayforce dev the revision goes on top of the acknowledged commit with the complete squash footer, the commit\'s migration line kept',async()=>{
 const ray='RayforceDB/rayforce',line='read old files with [F64]; [I64] now gives nulls.';
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,default_branch:'dev',full_name:ray,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(ray)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,reviewDelivery:true,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const settle=async()=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
  const step=async(output:string,patch='')=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});await settle()};
  await give(h,ray,6,'fix');
  await step(`Done.\nBREAKING CHANGE: ${line}`,rev1);
  await step(approve);
  expect(await h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:1});
  const pull=gh.pulls[0]!,key=`${ray} ${pull.head}`,pushed=gh.refs.get(key)!;
  gh.items.get(ray)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:pushed,headRef:pull.head,base:'dev'}});
  await give(h,ray,6,'fix');
  await step('Docs too.',rev2);
  await step(approve);
  // The maintainer's commit: the same tree, the draft's own link, credit and migration line.
  const message=`docs: keep the migration note\n\nFixes #6.\n\nBREAKING CHANGE: ${line}\nCo-authored-by: alice <7+alice@users.noreply.github.com>`;
  const child=sha(`ray ${message}`);
  gh.commits.set(child,{tree:gh.commits.get(pushed)!.tree,parents:[pushed],message,author:{login:'maint',type:'User',id:3},verified:false});
  gh.refs.set(key,child);gh.items.get(ray)!.find(i=>i.number===pull.number)!.pr!.head=child;
  // Without an acknowledgment: today's refusal, nothing written.
  const before=writes(gh).length;
  await expect(h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Docs.'})).rejects.toThrow('someone pushed meanwhile');
  expect(writes(gh).length).toBe(before);
  const boss=await h.board(h.signIn('boss',1));
  const p=await boss.request('draft.successor',{repo:ray,number:6});
  await boss.request('draft.successor_acknowledge',{repo:ray,number:6,revision:2,parent:pushed,child,fingerprint:p.fingerprint,why:'Metadata only.'});
  const out=await h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Docs.'});
  expect(out).toMatchObject({published:true,kind:'commit',revision:2});
  const head=gh.refs.get(key)!,made=gh.commits.get(head)!;
  expect(made.parents).toEqual([child]);
  const footer=made.message.split('\n\n').at(-1)!.split('\n');
  expect(footer).toContain(`BREAKING CHANGE: ${line}`);
  expect(footer).toContain('Co-authored-by: alice <7+alice@users.noreply.github.com>');
  expect(gh.commits.get(child)!.message).toBe(message);
  expect(h.db.get<{pushed_sha:string}>('draft',{})!.pushed_sha).toBe(head);
 }finally{await h.stop()}
});

test('Rayforce dev: a commit like rayforce 74ee97c (the subject retitled, four migration lines from two revisions, the same credit) is acknowledged and published on; what would not publish is not acknowledged',async()=>{
 const ray='RayforceDB/rayforce',lines=['read old files with [F64]; [I64] now gives nulls.','pass --legacy to keep the old parser.','rename cfg.a to cfg.b.','drop the x flag; use y.'];
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,default_branch:'dev',full_name:ray,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n','NOTES.md':'x\n'}});
 gh.items.get(ray)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,reviewDelivery:true,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const settle=async()=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
  const step=async(output:string,patch='')=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});await settle()};
  await give(h,ray,6,'fix');
  await step(`Done.\nBREAKING CHANGE: ${lines[0]}\nBREAKING CHANGE: ${lines[1]}`,rev1);
  await step(approve);
  expect(await h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:1});
  const pull=gh.pulls[0]!,key=`${ray} ${pull.head}`;
  gh.items.get(ray)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(key)!,headRef:pull.head,base:'dev'}});
  const item=()=>gh.items.get(ray)!.find(i=>i.number===pull.number)!;
  await give(h,ray,6,'fix');
  await step(`Docs too.\nBREAKING CHANGE: ${lines[2]}\nBREAKING CHANGE: ${lines[3]}`,rev2);
  await step(approve);
  item().pr!.head=gh.refs.get(key)!;
  expect(await h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Reviewed.'})).toMatchObject({published:true,kind:'commit',revision:2});
  const pushed=gh.refs.get(key)!,kinetic=gh.commits.get(pushed)!.message;
  for(const l of lines)expect(kinetic).toContain(`BREAKING CHANGE: ${l}`);
  item().pr!.head=pushed;
  await give(h,ray,6,'fix');
  await step('Notes too.',rev3);
  await step(approve);
  const boss=await h.board(h.signIn('boss',1));
  const put=(message:string)=>{
   const s=sha(`ray ${message}`);
   gh.commits.set(s,{tree:gh.commits.get(pushed)!.tree,parents:[pushed],message,author:{login:'maint',type:'User',id:3},verified:false});
   gh.refs.set(key,s);item().pr!.head=s;
   return s;
  };
  // Inside the draft but not what Rayforce dev's squash footer accepts: refused at the preview as publication would refuse it.
  for(const m of [kinetic.replace(/Fixes #6\./,'Closes #6.'),kinetic.replace(/Fixes #6\./,'Fixes RayforceDB/rayforce#6')]){
   expect(m).not.toBe(kinetic);
   const child=put(m),n0=recordedAny(h);
   await expect(boss.request('draft.successor',{repo:ray,number:6})).rejects.toThrow(`Revision 3 would not publish on top of commit ${child.slice(0,12)}: Rayforce dev`);
   await expect(boss.request('draft.successor_acknowledge',{repo:ray,number:6,revision:3,parent:pushed,child,fingerprint:'0'.repeat(64),why:'x'})).rejects.toThrow('would not publish');
   expect(recordedAny(h)).toBe(n0);
  }
  // The real shape: Kinetic's own message with only its subject retitled by the maintainer.
  const retitled=['fix(core): crash on empty input',...kinetic.split('\n').slice(1)].join('\n');
  expect(retitled).not.toBe(kinetic);
  const child=put(retitled);
  const p=await boss.request('draft.successor',{repo:ray,number:6});
  expect(p).toMatchObject({revision:3,parent:pushed,child,message:{closes:true,breaking:4,credit:1}});
  expect(await boss.request('draft.successor_acknowledge',{repo:ray,number:6,revision:3,parent:pushed,child,fingerprint:p.fingerprint,why:'The maintainer retitled it.'})).toMatchObject({acknowledged:true});
  const out=await h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Notes.'});
  expect(out).toMatchObject({published:true,kind:'commit',revision:3});
  const made=gh.commits.get(gh.refs.get(key)!)!;
  expect(made.parents).toEqual([child]);
  for(const l of lines)expect(made.message).toContain(`BREAKING CHANGE: ${l}`);
  expect(gh.commits.get(child)!.message).toBe(retitled);
  expect(h.db.get<{pushed_sha:string}>('draft',{})!.pushed_sha).toBe(out.sha);
 }finally{await h.stop()}
});

// #172: what happens while the revision's commit is being built (blobs, trees, the commit), held at a barrier on the
// commit's creation: the branch, its pull request and the draft are read again before pending_sha is recorded or the ref
// moves. Each recheck has a control of its own; publication without a change during the window still goes through.
const refPatches=(w:Awaited<ReturnType<typeof world>>)=>w.gh.calls.filter(x=>x.startsWith(`PATCH /repos/${repo}/git/refs/`));
// Publishes as the lead with change() run while the revision's commit is being created; the outcome, an Error or the result.
async function during(w:Awaited<ReturnType<typeof world>>,change:()=>void){
 const built=w.gh.hold(`POST /repos/${repo}/git/commits`);
 const out=w.h.tool(w.lead,'draft_publish',{repo,number:6,why:'Ready.'}).then(r=>r,(x:Error)=>x);
 await built.reached;
 change();
 built.release();
 return out;
}
async function acknowledged(w:Awaited<ReturnType<typeof world>>,child:string){
 const boss=await w.h.board(w.h.signIn('boss',1));
 const p=await boss.request('draft.successor',{repo,number:6});
 await boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:w.pushed,child,fingerprint:p.fingerprint,why:'Metadata only.'});
}
// change() run during the last read of GitHub before the ref update, the branch's own: after the acknowledged commit
// (its parent read last) has been checked again, the pull request read again and the branch read reached.
function lateRead(w:Awaited<ReturnType<typeof world>>,change:()=>void){
 const parent=w.gh.hold(`GET /repos/${repo}/git/commits/${w.pushed}`);
 void parent.reached.then(()=>{
  const branch=w.gh.hold(`GET /repos/${repo}/git/ref/heads/${w.pull.head}`);
  void branch.reached.then(()=>{change();branch.release()});
  parent.release();
 });
}
// Refused as stale: no ref update, nothing recorded, the draft where Kinetic left it.
function refusedStale(w:Awaited<ReturnType<typeof world>>,out:unknown,patches:number,what:string){
 expect(out instanceof Error?`${what}: ${out.message}`:`${what}: published`).toContain('while revision 2 was written: nothing was pushed');
 expect(refPatches(w).length).toBe(patches);
 expect(w.draft()).toMatchObject({pushed_sha:w.pushed,pending_sha:null,published_rev:1});
 expect(events(w.h,'draft.published').filter(e=>e.revision===2)).toEqual([]);
}

test('the branch moved back to pushed_sha while the revision is built on an acknowledged commit: refused as stale, the removed commit not restored',async()=>{
 const w=await world();
 const {gh,h,key,pushed}=w;
 try{
  const child=w.external(good);
  await acknowledged(w,child);
  const patches=refPatches(w).length;
  // The maintainer withdraws the commit: the branch and its pull request are back on pushed_sha.
  const out=await during(w,()=>w.reset());
  refusedStale(w,out,patches,'moved back');
  // Seen by the acknowledged commit's own check, run first again: the branch is where Kinetic last wrote.
  expect((out as Error).message).toContain(`The acknowledged commit failed its check again (Branch ${w.pull.head} of ${w.pull.html_url} is at ${pushed.slice(0,12)}, where Kinetic last wrote`);
  expect(gh.refs.get(key)).toBe(pushed);
  expect(w.item().pr!.head).toBe(pushed);
  // The commit built on it is unreferenced; the branch has nothing of the withdrawn commit.
  const built=[...gh.commits.entries()].filter(([,c])=>c.parents[0]===child).map(([s])=>s);
  expect(built.length).toBe(1);
  expect(gh.refs.get(key)).not.toBe(built[0]);
  // Back where Kinetic left it, the revision publishes as usual (nothing acknowledged is needed now).
  const done=await h.tool(w.lead,'draft_publish',{repo,number:6,why:'Ready.'});
  expect(done).toMatchObject({published:true,kind:'commit',revision:2});
  expect(gh.commits.get(done.sha)!.parents).toEqual([pushed]);
 }finally{await h.stop()}
});

test('the pull request closed or merged while the revision is built on an acknowledged commit: refused, no ref update, no pending_sha',async()=>{
 const w=await world();
 const {gh,h,key}=w;
 try{
  const child=w.external(good);
  await acknowledged(w,child);
  const start=refPatches(w).length;
  for(const [what,change,undo] of [
   ['closed',()=>{w.item().state='closed'},()=>{w.item().state='open'}],
   ['merged',()=>{w.item().pr!.merged=true;w.item().state='closed'},()=>{w.item().pr!.merged=false;w.item().state='open'}],
  ] as const){
   const patches=refPatches(w).length;
   const out=await during(w,change);
   refusedStale(w,out,patches,what);
   expect((out as Error).message).toContain(`The acknowledged commit failed its check again (${w.pull.html_url} is ${what})`);
   expect(gh.refs.get(key)).toBe(child);
   undo();
  }
  // Reopened, nothing changing meanwhile: the lead's draft_publish goes on top of the commit.
  const done=await during(w,()=>{});
  expect(done).toMatchObject({published:true,kind:'commit',revision:2});
  expect(gh.commits.get((done as any).sha)!.parents).toEqual([child]);
  expect(refPatches(w).length).toBe(start+1);
 }finally{await h.stop()}
});

test('a draft_credit or draft_breaking commit prepared after the acknowledgment refuses the lead\'s draft_publish with nothing written to GitHub',async()=>{
 const w=await world();
 const {gh,h,lead,pushed}=w;
 try{
  const child=w.external(good);
  await acknowledged(w,child);
  for(const [prepared,done,tool] of [['draft.credit_prepared','draft.credited','draft_credit'],['draft.breaking_prepared','draft.breaking','draft_breaking']] as const){
   const s=sha(prepared);
   h.hub.store.write(emit=>emit(prepared,`${repo}#6`,{repo,number:6,draft:w.draft().id,sha:s,parent:pushed,...prepared==='draft.breaking_prepared'?{text:migration}:{}},false));
   const before=writes(gh).length;
   await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow(`(${tool}) on ${pushed.slice(0,12)} and its push is not recorded`);
   // Zero writes: refused before the revision's commit is built.
   expect(writes(gh).length).toBe(before);
   expect(w.draft()).toMatchObject({pushed_sha:pushed,pending_sha:null,published_rev:1});
   // Recorded as pushed (as its tool run again would), it no longer blocks.
   h.hub.store.write(emit=>emit(done,`${repo}#6`,{repo,number:6,draft:w.draft().id,sha:s,...done==='draft.credited'?{credited:[]}:{text:migration}},false));
  }
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({published:true,revision:2});
 }finally{await h.stop()}
});

test('every recheck after the commit is built, each with its own control: ordinary pushes and acknowledged commits',async()=>{
 // Ordinary pushes (the branch at pushed_sha): the pull request, its head ref, the branch's head, the draft's own pins.
 {
  const w=await world();
  const {gh,h,key,pushed}=w;
  try{
   const base=gh.commits.get(pushed)!.parents[0]!;
   const cases:[string,()=>void,string][]=[
    // A force:false update from an older commit would be a fast forward: revision 1's commit put back.
    ['the branch moved back',()=>{gh.refs.set(key,base);w.item().pr!.head=base},`moved from ${pushed.slice(0,12)} to ${base.slice(0,12)}`],
    ['the pull request closed',()=>{w.item().state='closed'},'pull/1000 was closed'],
    ['the pull request merged',()=>{w.item().pr!.merged=true},'pull/1000 was merged'],
    ['the pull request on another branch',()=>{w.item().pr!.headRef='feature'},`pull/1000 left ${w.pull.head}`],
    ['another write of Kinetic\'s own recorded',()=>{h.db.update('draft',{id:w.draft().id},{pending_sha:'e'.repeat(40),pending_rev:2})},'The draft of octo/project#6 changed'],
   ];
   for(const [what,change,error] of cases){
    const patches=refPatches(w).length;
    const out=await during(w,change);
    w.reset();
    const pending=w.draft().pending_sha;
    h.db.update('draft',{id:w.draft().id},{pending_sha:null,pending_rev:null});
    expect(`${what}: ${out instanceof Error?out.message:'published'}`).toContain(error);
    expect(refPatches(w).length).toBe(patches);
    expect(w.draft()).toMatchObject({pushed_sha:pushed,published_rev:1});
    // Only the control that sets it leaves a pending_sha, and never the commit just built.
    expect(pending).toBe(what.startsWith('another write')?'e'.repeat(40):null);
    expect(gh.refs.get(key)).toBe(pushed);
   }
   // Nothing changing meanwhile: published.
   const done=await during(w,()=>{});
   expect(done).toMatchObject({published:true,kind:'commit',revision:2});
   expect(gh.commits.get((done as any).sha)!.parents).toEqual([pushed]);
  }finally{await h.stop()}
 }
 // An acknowledged commit: its pins checked again (the pull request's head, Kinetic's writes prepared meanwhile).
 {
  const w=await world();
  const {gh,h,key,pushed}=w;
  try{
   const child=w.external(good);
   await acknowledged(w,child);
   const prepare=(c:string)=>h.hub.store.write(emit=>emit('draft.credit_prepared',`${repo}#6`,{repo,number:6,draft:w.draft().id,sha:c.repeat(40),parent:pushed},false));
   const cases:[string,()=>void,string][]=[
    // The ref still at the commit, the pull request's head elsewhere: GitHub disagrees with itself.
    ['the pull request\'s head not the branch\'s',()=>{w.item().pr!.head=pushed},'is not its branch\'s'],
    // Seen by the acknowledged commit's check on GitHub, which starts with Kinetic's own writes.
    ['a draft_credit commit prepared',()=>prepare('a'),'The acknowledged commit failed its check again (Kinetic prepared commit aaaaaaaaaaaa (draft_credit)'],
    // Prepared after that check's last read of GitHub: seen by the draft's own pins, read when pending_sha is recorded.
    // Prepared during the last read of GitHub, the branch's (after the acknowledged commit's check): seen by the
    // draft's own pins, read when pending_sha is recorded.
    ['a draft_credit commit prepared after the last read',()=>lateRead(w,()=>prepare('b')),'A write of Kinetic\'s own appeared'],
    // GitHub failing during the check is not a change of the commit: said so, to be tried again.
    ['GitHub failing during the check',()=>{gh.limits.fail={call:`GET /repos/${repo}/git/commits/${pushed}`,status:502,times:1}},'The acknowledged commit could not be checked again, try again (GitHub could not tell'],
   ];
   for(const [what,change,error] of cases){
    const patches=refPatches(w).length;
    const out=await during(w,change);
    expect(`${what}: ${out instanceof Error?out.message:'published'}`).toContain(error);
    refusedStale(w,out,patches,what);
    expect(gh.refs.get(key)).toBe(child);
    w.item().pr!.head=child;
    if(what.startsWith('a draft_credit'))h.hub.store.write(emit=>emit('draft.credited',`${repo}#6`,{repo,number:6,draft:w.draft().id,sha:(what.endsWith('read')?'b':'a').repeat(40),credited:[]},false));
   }
   const done=await during(w,()=>{});
   expect(done).toMatchObject({published:true,kind:'commit',revision:2});
   expect(gh.commits.get((done as any).sha)!.parents).toEqual([child]);
  }finally{await h.stop()}
 }
});

test('the operator\'s preview shows the whole message, its author and committer and the pinned commit; none of it is recorded, audited or said',async()=>{
 const w=await world();
 const {gh,h,lead,pushed}=w;
 try{
  const body='Some <b>bold</b> <script>alert(1)</script> [a link](https://example.com) secret-body-marker';
  const message=`Add the migration note\n\n${body}\n\nFixes #6.\n\nBREAKING CHANGE: ${migration}\nCo-authored-by: alice <7+alice@users.noreply.github.com>`;
  const child=w.external(message);
  gh.commits.get(child)!.git={author:{name:'Maint Ainer',email:'maint-private@example.org',date:'2026-12-01T10:00:00Z'},committer:{name:'Web Committer',email:'committer-private@example.org',date:'2026-12-01T10:05:00Z'}};
  const boss=await h.board(h.signIn('boss',1));
  const p=await boss.request('draft.successor',{repo,number:6});
  const url=`https://github.com/${repo}/commit/${child}`;
  expect(structuredClone(p)).toMatchObject({child,commit_url:url,message:{text:message,subject:'Add the migration note',length:message.length},
   author:{name:'Maint Ainer',email:'maint-private@example.org',date:'2026-12-01T10:00:00Z'},
   committer:{name:'Web Committer',email:'committer-private@example.org',date:'2026-12-01T10:05:00Z'}});
  // Non-operators are still refused, and told nothing of it.
  for(const who of [await h.board(null),await h.board(h.signIn('maint',3)),await h.connect(lead)]){
   const e=await who.request('draft.successor',{repo,number:6}).then(()=>null,(x:Error)=>x);
   expect(e?.message).toMatch(/as an operator|hub.s operators/);
   for(const secret of ['secret-body-marker','maint-private','committer-private',url])expect(e!.message).not.toContain(secret);
  }
  // A very long name is cut, visibly.
  gh.commits.get(child)!.git!.author!.name='x'.repeat(400);
  expect((await boss.request('draft.successor',{repo,number:6})).author.name).toBe(`${'x'.repeat(300)}…`);
  gh.commits.get(child)!.git!.author!.name='Maint Ainer';
  await boss.request('draft.successor_acknowledge',{repo,number:6,revision:2,parent:pushed,child,fingerprint:p.fingerprint,why:'Metadata only.'});
  // A refusal after construction says nothing of it either.
  const out=await during(w,()=>{w.item().state='closed'});
  w.item().state='open';
  expect(out).toBeInstanceOf(Error);
  const published=await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'});
  expect(published).toMatchObject({published:true,revision:2});
  for(const secret of ['secret-body-marker','maint-private','committer-private','Web Committer','Maint Ainer',url]){
   expect((out as Error).message).not.toContain(secret);
   expect(JSON.stringify(published)).not.toContain(secret);
   // Not in any event: public ones, the acknowledgment, the audits, the note to the lead, the publication.
   for(const e of h.db.find<{type:string,data:string}>('event',{},{cols:['type','data']}))expect(`${e.type} ${e.data}`).not.toContain(secret);
  }
  expect(events(h,'action.draft_successor').length).toBe(1);
  expect(events(h,'room.message').some(m=>/acknowledged on the board/.test(m.text))).toBe(true);
 }finally{await h.stop()}
});

// #172 review of revision 1: the acknowledged commit's check reads more of GitHub after its own look at the branch (the
// commit, its parent, on Rayforce dev the pull request's commit pages). A rewind or a close during those reads is seen
// by the pull request and branch reads that come after them, the last before the ref update.
test('the branch rewound or the pull request closed during the acknowledged commit\'s late parent read: refused, no ref update, no pending_sha',async()=>{
 const w=await world();
 const {gh,h,key,pushed}=w;
 try{
  const child=w.external(good);
  await acknowledged(w,child);
  for(const [what,change,error,undo] of [
   ['rewound',()=>w.reset(),`Branch ${w.pull.head} of ${w.pull.html_url} moved from ${child.slice(0,12)} to ${pushed.slice(0,12)}`,()=>w.external(good)],
   ['closed',()=>{w.item().state='closed'},`${w.pull.html_url} was closed`,()=>{w.item().state='open'}],
   ['merged',()=>{w.item().pr!.merged=true;w.item().state='closed'},`${w.pull.html_url} was merged`,()=>{w.item().pr!.merged=false;w.item().state='open'}],
  ] as const){
   const patches=refPatches(w).length;
   const out=await during(w,()=>{
    // The parent read of the acknowledged commit's check, the last read of it after the commit is built.
    const late=gh.hold(`GET /repos/${repo}/git/commits/${pushed}`);
    void late.reached.then(()=>{change();late.release()});
   });
   refusedStale(w,out,patches,what);
   expect((out as Error).message).toContain(error);
   // The withdrawn commit not restored: the branch where the maintainer left it, nothing built on top of it there.
   expect(gh.refs.get(key)).toBe(what==='rewound'?pushed:child);
   expect(gh.commits.get(gh.refs.get(key)!)!.parents).toEqual(what==='rewound'?gh.commits.get(pushed)!.parents:[pushed]);
   undo();
  }
  expect(gh.refs.get(key)).toBe(child);
  const done=await during(w,()=>{});
  expect(done).toMatchObject({published:true,kind:'commit',revision:2});
  expect(gh.commits.get((done as any).sha)!.parents).toEqual([child]);
 }finally{await h.stop()}
});

test('Rayforce dev: the branch rewound or the pull request closed while the acknowledged commit\'s check reads the pull request\'s commit pages: refused, no ref update',async()=>{
 const ray='RayforceDB/rayforce',line='read old files with [F64]; [I64] now gives nulls.';
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,default_branch:'dev',full_name:ray,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(ray)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:false,reviewDelivery:true,prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const settle=async()=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
  const step=async(output:string,patch='')=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});await settle()};
  await give(h,ray,6,'fix');
  await step(`Done.\nBREAKING CHANGE: ${line}`,rev1);
  await step(approve);
  expect(await h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Reviewed.'})).toMatchObject({published:true,revision:1});
  const pull=gh.pulls[0]!,key=`${ray} ${pull.head}`,pushed=gh.refs.get(key)!;
  gh.items.get(ray)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:pushed,headRef:pull.head,base:'dev'}});
  const item=()=>gh.items.get(ray)!.find(i=>i.number===pull.number)!;
  await give(h,ray,6,'fix');
  await step('Docs too.',rev2);
  await step(approve);
  const message=`docs: keep the migration note\n\nFixes #6.\n\nBREAKING CHANGE: ${line}\nCo-authored-by: alice <7+alice@users.noreply.github.com>`;
  const child=sha(`ray ${message}`);
  gh.commits.set(child,{tree:gh.commits.get(pushed)!.tree,parents:[pushed],message,author:{login:'maint',type:'User',id:3},verified:false});
  const restore=()=>{gh.refs.set(key,child);item().pr!.head=child;item().state='open'};
  restore();
  const boss=await h.board(h.signIn('boss',1));
  const p=await boss.request('draft.successor',{repo:ray,number:6});
  await boss.request('draft.successor_acknowledge',{repo:ray,number:6,revision:2,parent:pushed,child,fingerprint:p.fingerprint,why:'Metadata only.'});
  const patches=()=>gh.calls.filter(x=>x.startsWith(`PATCH /repos/${ray}/git/refs/`)).length;
  const draft=()=>h.db.get<{pushed_sha:string,pending_sha:string|null,published_rev:number}>('draft',{})!;
  const publish=(change:()=>void)=>{
   const built=gh.hold(`POST /repos/${ray}/git/commits`);
   const out=h.tool(lead,'draft_publish',{repo:ray,number:6,why:'Docs.'}).then(r=>r,(x:Error)=>x);
   void built.reached.then(()=>{
    // The pull request's commit pages, read by the acknowledged commit's check after the commit is built (the same
    // read before it is built has passed already).
    const page=gh.hold(`GET /repos/${ray}/pulls/${pull.number}/commits?per_page=100&page=1`);
    void page.reached.then(()=>{change();page.release()});
    built.release();
   });
   return out;
  };
  for(const [what,change,error] of [
   // The pages list the branch as it is now, one commit short: refused by the check itself (as before the reorder).
   ['rewound',()=>{gh.refs.set(key,pushed);item().pr!.head=pushed},`GitHub listed 1 of the 2 commits of ${ray}#${pull.number}`],
   // Nothing in the pages says the pull request closed: refused by the pull request read that comes after them.
   ['closed',()=>{item().state='closed'},`${pull.html_url} was closed`],
  ] as const){
   const before=patches();
   const out=await publish(change);
   expect(out instanceof Error?`${what}: ${out.message}`:`${what}: published`).toContain(error);
   expect(patches()).toBe(before);
   expect(draft()).toMatchObject({pushed_sha:pushed,pending_sha:null,published_rev:1});
   expect(gh.refs.get(key)).toBe(what==='rewound'?pushed:child);
   restore();
  }
  const out=await publish(()=>{});
  expect(out).toMatchObject({published:true,kind:'commit',revision:2});
  expect(gh.commits.get(gh.refs.get(key)!)!.parents).toEqual([child]);
 }finally{await h.stop()}
});

// #178: a push after the last read of the branch. Only GitHub can refuse it (the update is not a fast forward, force:false),
// held here at the ref update itself, after pending_sha was recorded.
for(const [what,ack] of [['the branch at pushed_sha',false],['an acknowledged commit',true]] as const)
 test(`a push during the ref update, on ${what}: GitHub refuses the update, the pushed commit stays and nothing is published`,async()=>{
  const w=await world();
  const {gh,h,lead,key,pushed}=w;
  try{
   const onto=ack?w.external(good):pushed;
   if(ack)await acknowledged(w,onto);
   const patches=refPatches(w).length;
   const update=gh.hold(`PATCH /repos/${repo}/git/refs/heads/${w.pull.head}`);
   const publishing=h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'}).then(r=>r,(x:Error)=>x);
   await update.reached;
   const made=w.draft().pending_sha!;
   expect(gh.commits.get(made)!.parents).toEqual([onto]);
   const newer=gh.push(repo,w.pull.head,{'NOTES.md':'by a contributor\n'});
   w.item().pr!.head=newer;
   expect(gh.commits.get(newer)!.parents).toEqual([onto]);
   update.release();
   const out=await publishing;
   // The contributor's commit first: a forced update would drop it from the branch.
   expect({branch:gh.refs.get(key),pull:w.item().pr!.head}).toEqual({branch:newer,pull:newer});
   expect(out instanceof Error?out.message:'published').toContain('moved while revision 2 was written');
   // The update was sent once, never again over the refusal.
   expect(refPatches(w).length).toBe(patches+1);
   // What was tried stays recorded, so a later draft_publish can tell whether it landed after all.
   expect(w.draft()).toMatchObject({pushed_sha:pushed,pending_sha:made,pending_rev:2,published_rev:1});
   expect(events(h,'draft.published').filter(e=>e.revision===2)).toEqual([]);
  }finally{await h.stop()}
 });

test('a newer revision during the last read of the branch, on an acknowledged commit: refused by the draft\'s own pins, no ref update, no pending_sha',async()=>{
 const w=await world();
 const {gh,h,key}=w;
 try{
  const child=w.external(good);
  await acknowledged(w,child);
  const patches=refPatches(w).length,draft=w.draft().id;
  // Revision 3 as the store has it; the acknowledgment was of revision 2.
  const newer=()=>{
   const rev=h.db.get<Revision>('draft_revision',{draft,n:2})!;
   h.db.insert('draft_revision',{...rev,n:3,patch:rev3});
  };
  const out=await during(w,()=>lateRead(w,newer));
  refusedStale(w,out,patches,'a newer revision');
  expect((out as Error).message).toContain('The draft of octo/project#6 changed');
  expect(h.db.count('draft_revision',{draft,n:3})).toBe(1);
  expect(w.draft()).toMatchObject({pending_rev:null});
  expect(gh.refs.get(key)).toBe(child);
  expect(w.item().pr!.head).toBe(child);
 }finally{await h.stop()}
});
