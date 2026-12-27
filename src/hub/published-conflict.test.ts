import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {filePatch,merge3} from './merge3';
import {before,released} from './fixtures/changelog';

// #332: a draft's changelog note and a release that lands meanwhile. GitHub merges them cleanly, and the note is in released
// text. The hub gives one round on the new base (pipeline.ts), and until its revision is published nothing merges the pull
// request through Kinetic: what counts is what is published at its head, merged by the hub into the base as it is now
// (publish.ts, mergeBlocker), not GitHub's word, a revision not published yet or a conflict recorded before.

const repo='octo/project',user={id:42,login:'maintainer'};
const approve='Fine.\nRAN: bun test\nVERDICT: approve',note='- **Empty input (#6).** No crash any more.\n';
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
const file=(content:string)=>({content,mode:'100644'});
const swap=(text:string,from:string,to:string)=>{expect(text.split(from)).toHaveLength(2);return text.replace(from,()=>to)};
const log=(from:string,to:string)=>filePatch('CHANGELOG.md',file(from),file(to));
const code=(from:number,to:number)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=${from};\n+export const a=${to};\n`;
async function finish(h:StartedHub,c:BusClient,role:string,output:string,patch=''){
 const a=await c.next('task.assign');
 expect(a.role?.name??a.role).toBe(role);
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}

const renamed=swap(before,'\n## Unreleased\n','\n## 1.11.26\n');
const layouts={
 // The real texts: the note at the end of the old Unreleased section, and release 1.11.26 as it was made.
 'under the old heading':{ours:swap(before,'\n## 1.11.25\n',`${note}\n## 1.11.25\n`),next:released},
 // A fresh section above the release's, which the draft renamed as the release did.
 'as a fresh section':{ours:swap(renamed,'\n## 1.11.26\n',`\n## Unreleased\n\n${note}\n## 1.11.26\n`),next:renamed},
};
type Layout=keyof typeof layouts;
const rebased=(next:string)=>swap(next,'\n## 1.11.26\n',`\n## Unreleased\n\n${note}\n## 1.11.26\n`);

// Issue #6's draft, its revision 1 published; GitHub says its pull request merges cleanly, whatever is on main.
// bytes: what the root changelog is on main instead, and the draft leaves it alone.
async function world(layout:Layout='under the old heading',bytes?:Buffer){
 let ahead=0;
 const {ours,next}=layouts[layout],gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n','CHANGELOG.md':before}});
 if(bytes)gh.push(repo,'main',{'CHANGELOG.md':bytes});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const start=(db?:StartedHub['db'])=>startHub({fake:gh,operators:['boss'],now:()=>Date.now()+ahead,catalog:true,rules:true,autopublish:true,prStatus:{delayMs:0},...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 await finish(h,c,'fix','Bounded the input.',code(1,2)+(bytes?'':log(before,ours)));
 await finish(h,c,'review',approve);
 const opened=gh.pulls[0]!,number=opened.number,branch=`${repo} ${opened.head}`,first=gh.refs.get(branch)!;
 const item={number,title:opened.title,body:opened.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:first,headRef:opened.head,mergeable:true}};
 gh.items.get(repo)!.push(item);
 let others=50;
 const w={gh,lead,op,c,number,first,ours,next,pr:item.pr,get h(){return h},
  // Another pull request merges into main with these files.
  async lands(files:Record<string,string>){
   const sha=gh.push(repo,'main',files),n=others++;
   gh.items.get(repo)!.push({number:n,title:'Other',labels:[],user,state:'closed',pr:{head:'e'.repeat(40),headRef:`other-${n}`,merged:true}});
   await h.webhook('pull_request',gh.payload('closed',repo,n));
   await settle(h);
   return sha;
  },
  release:()=>w.lands({'CHANGELOG.md':next}),
  // A commit someone else pushes on the pull request's branch; base: a merge of that commit of main.
  pushed(files:Record<string,string|Buffer>,base?:string){
   const sha=gh.push(repo,opened.head,files);
   if(base)gh.commits.get(sha)!.parents.push(base);
   item.pr.head=sha;
   return sha;
  },
  status:()=>h.hub.prs.get(repo,number,true),
  async kinds(){return (await w.status()).blockers.map(b=>b.kind)},
  merge:(x:Record<string,unknown>={})=>h.tool(op,'item_merge',{repo,number,...x}).then(x=>x.merged===true?'merged':String(x.error??x),(e:Error)=>e.message),
  puts:()=>gh.calls.filter(x=>x.startsWith('PUT ')&&x.endsWith('/merge')).length,
  conflicts:()=>events(h,'draft.conflict').map(e=>[e.revision,e.source,e.base_sha]),
  writers:()=>h.hub.coord.liveTasks(repo,6).filter(t=>t.role==='fix'),
  draft:()=>h.db.get<{id:number,base_ref:string,published_rev:number,pushed_sha:string}>('draft',{})!,
  file:(path:string)=>gh.fileAt(repo,opened.head,path),
  // The backlog, its reads of GitHub not younger than what happened since.
  backlog(){ahead+=10*60_000;return h.tool(lead,'backlog',{repo,accounted:true})},
  automerge:()=>h.tool(op,'project_set',{repo,automerge:'kinetic'}),
  // The pull request seen again, as after any event on it.
  async seen(){await h.hub.prs.check(repo,number);await settle(h)},
  async blocked(){
   const s=await w.status();
   expect(s).toMatchObject({ready_to_merge:false,mergeable:true,mergeable_state:'clean',head:{sha:w.pr.head}});
   expect(s.blockers.filter(b=>b.kind==='base-conflict')).toEqual([{kind:'base-conflict',detail:expect.stringContaining('CHANGELOG.md')}]);
   for(const force of [false,true])expect(await w.merge({force})).toContain("by the hub's own merge");
   await w.seen();
   await h.hub.pipeline.automerge(repo,number);
   expect(w.puts()).toBe(0);
  },
  async restart(){await h.stop();h=await start(h.db);await h.hub.start();await settle(h)},
 };
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,layout?:Layout,bytes?:Buffer)=>test(name,async()=>{
 const w=await world(layout,bytes);
 try{await f(w)}finally{await w.h.stop()}
});

for(const layout of Object.keys(layouts) as Layout[])run(`a release lands beside a draft's note ${layout}: one round, a fresh review, a merge commit, and only then a merge`,async w=>{
 // Line by line it merges, with the note in the release: what GitHub would do.
 const silent=merge3(before,w.ours,w.next,{ours:'',theirs:''});
 expect(silent.conflicts).toBe(0);
 expect(silent.text.indexOf(note)).toBeGreaterThan(silent.text.indexOf('\n## 1.11.26\n'));
 expect(await w.status()).toMatchObject({ready_to_merge:true,blockers:[]});
 await w.automerge();
 const next=await w.release();
 // One round, on the new base, told what to keep.
 expect(w.conflicts()).toEqual([[1,'draft',next]]);
 expect(w.writers()).toEqual([expect.objectContaining({ref:next,draft_rev:1,why:'rule draft-conflict on draft.conflict (revision 1)'})]);
 const told=w.writers()[0]!;
 expect(told.instructions).toContain("- CHANGELOG.md: the draft's lines, marked in the file, would land under another heading");
 expect(told.instructions).toContain(`keep main's text as it is at ${next}, byte for byte`);
 expect(told.instructions).toContain("Put only the draft's own lines back, under the heading the draft had them under");
 expect(told.patch).toContain('+<<<<<<< draft revision 1\n');
 await w.blocked();
 // Its result waits for a review of its own, and the published head is what it was.
 await finish(w.h,w.c,'fix','Brought up to date.',code(1,2)+log(w.next,rebased(w.next)));
 expect(await w.h.tool(w.lead,'draft_status',{repo,number:6})).toMatchObject({revision:2,base_ref:next,published_rev:1,rounds:{used:0},ready:false,running:[{role:'review',revision:2}]});
 expect(w.pr.head).toBe(w.first);
 await w.blocked();
 await finish(w.h,w.c,'review',approve);
 // Published: a merge of the head before and the new base, its writer credited, main's text untouched.
 expect(w.draft()).toMatchObject({published_rev:2,base_ref:next,pushed_sha:w.pr.head});
 const made=w.gh.commits.get(w.pr.head)!;
 expect(made.parents).toEqual([w.first,next]);
 expect(made.message).toContain('Co-authored-by: alice <7+alice@users.noreply.github.com>');
 const text=w.file('CHANGELOG.md')!,at='\n## 1.11.26\n';
 expect(text).toBe(rebased(w.next));
 expect(text.slice(text.indexOf(at))).toBe(w.next.slice(w.next.indexOf(at)));
 expect(w.file('src/a.ts')).toBe('export const a=2;\n');
 // Ready, though the conflict of revision 1 stays on record, and merged once.
 expect(await w.status()).toMatchObject({ready_to_merge:true,blockers:[]});
 await w.seen();
 expect(w.puts()).toBe(1);
 expect(events(w.h,'action.automerge')).toEqual([expect.objectContaining({head:w.pr.head,method:'squash'})]);
 expect(w.conflicts()).toEqual([[1,'draft',next]]);
},layout);

run('once rebased no further round opens at that base: not on another merge, a status, a sweep or a restart',async w=>{
 const next=await w.release();
 await finish(w.h,w.c,'fix','Brought up to date.',code(1,2)+log(w.next,rebased(w.next)));
 await finish(w.h,w.c,'review',approve);
 await w.lands({'OTHER.md':'theirs\n'});
 await w.seen();
 w.h.hub.pipeline.sweep();await settle(w.h);
 await w.restart();
 expect(w.conflicts()).toEqual([[1,'draft',next]]);
 expect(w.h.hub.coord.liveTasks(repo,6)).toEqual([]);
 expect(await w.status()).toMatchObject({ready_to_merge:true,blockers:[]});
 expect(await w.merge()).toBe('merged');
});

// The recorded conflict names revision 2 alone, which is not published: revision 1 is what would be merged.
run('a release that lands while a newer revision is reviewed: the published one blocks, also when the newer is approved and its push failed',async w=>{
 await w.automerge();
 await w.h.tool(w.op,'project_set',{repo,rules:{'draft-conflict':'off'}});
 await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Docs too.'});
 await finish(w.h,w.c,'fix','Docs too.',code(1,3)+log(before,w.ours));
 const next=await w.release();
 expect(w.conflicts()).toEqual([]);
 await w.blocked();
 await w.h.tool(w.op,'project_set',{repo,rules:{'draft-conflict':'on'}});
 w.h.hub.pipeline.sweep();await settle(w.h);
 expect(w.conflicts()).toEqual([[2,'draft',next]]);
 await w.blocked();
 await finish(w.h,w.c,'review',approve);
 await finish(w.h,w.c,'fix','Brought up to date.',code(1,3)+log(w.next,rebased(w.next)));
 w.gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/`,status:500,times:1};
 await finish(w.h,w.c,'review',approve);
 // Revision 3 is approved and merges cleanly; the pull request does not have it yet.
 expect(await w.h.tool(w.lead,'draft_status',{repo,number:6})).toMatchObject({revision:3,base_ref:next,published_rev:1,verdicts:[{role:'review',verdict:'approve',current:true}]});
 expect(w.pr.head).toBe(w.first);
 await w.blocked();
 // What it lacks is its publication, not one more writer.
 expect(await w.backlog()).toMatchObject({entries:[],accounted:expect.arrayContaining([expect.objectContaining({number:6,reason:'ready-to-publish',detail:expect.stringContaining('revision 3')})])});
 // Nor over someone's commit: there it is the lead's to settle, until the branch is back where Kinetic left it.
 const branch=`${repo} ${w.pr.headRef}`;
 w.pushed({'README.md':'# Theirs\n'});
 await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,w.number));await settle(w.h);
 expect(await w.backlog()).toMatchObject({entries:[],accounted:expect.arrayContaining([expect.objectContaining({number:6,reason:'lead-decides',detail:expect.stringContaining(`moved back to ${w.first.slice(0,12)}`)})])});
 // A replacement takes this conflict off the lead's list, without authorizing a push over the external commit.
 w.gh.items.get(repo)!.push({number:80,title:'Replacement',labels:[],user,pr:{head:'f'.repeat(40),headRef:'replacement'}});
 await w.h.webhook('pull_request',w.gh.payload('opened',repo,80));
 const edge={from:`${repo}#80`,to:`${repo}#${w.number}`,kind:'supersedes'};
 await w.h.tool(w.lead,'link',{...edge,why:'Replacement for the old branch.'});
 await w.h.hub.pipeline.refresh(repo,6);await settle(w.h);
 expect(await w.backlog()).toMatchObject({accounted:expect.arrayContaining([expect.objectContaining({number:6,reason:'superseded',ref:w.number})])});
 expect((await w.h.hub.actions.list()).filter(a=>a.number===6&&a.reason==='lead-decides')).toEqual([]);
 expect(w.writers()).toEqual([]);
 expect(w.gh.refs.get(branch)).toBe(w.pr.head);
 expect(w.draft().published_rev).toBe(1);
 await w.h.tool(w.lead,'unlink',edge);await settle(w.h);
 expect(await w.backlog()).toMatchObject({accounted:expect.arrayContaining([expect.objectContaining({number:6,reason:'lead-decides'})])});
 w.gh.refs.set(branch,w.first);w.pr.head=w.first;
 await w.restart();
 expect(w.draft()).toMatchObject({published_rev:3});
 expect(await w.kinds()).toEqual([]);
 await w.seen();
 expect(w.puts()).toBe(1);
});

// Two gates of one merge (#310): each stands until its own answer.
run('a rebased revision that says another scope clears the conflict and not the scope: neither is merged past, with force too',async w=>{
 await w.automerge();
 await w.release();
 await finish(w.h,w.c,'fix','Brought up to date, and half of it is left.\nSCOPE: partial',code(1,2)+log(w.next,rebased(w.next)));
 await w.blocked();
 await finish(w.h,w.c,'review',approve);
 await w.seen();
 expect(await w.kinds()).toEqual(['scope-mismatch']);
 expect(await w.merge({force:true})).toMatch(/scope/i);
 // The next release: both, and settling the scope leaves the conflict.
 w.gh.push(repo,'main',{'CHANGELOG.md':swap(w.next,'\n## 1.11.26\n',`\n## Unreleased\n\n- Theirs.\n\n## 1.11.26\n`)});
 expect((await w.kinds()).sort()).toEqual(['base-conflict','scope-mismatch']);
 await w.h.tool(w.lead,'draft_scope',{repo,number:6,scope:'fix',why:'It is all of it.'});
 expect(await w.kinds()).toEqual(['base-conflict']);
 await w.seen();
 expect(await w.merge({force:true})).toContain("by the hub's own merge");
 expect(w.puts()).toBe(0);
});

run('code the hub cannot merge blocks too, and a hold is not passed by either',async w=>{
 await w.lands({'src/a.ts':'export const a=9;\n'});
 expect((await w.status()).blockers).toEqual([{kind:'base-conflict',detail:expect.stringContaining('src/a.ts')}]);
 await w.h.tool(w.op,'pr_hold',{repo,number:w.number,why:'Wait for the release.'});
 expect(await w.merge()).toContain('is held on the hub');
 // An operator's force passes the hold and not the conflict, and the hold stays.
 expect(await w.merge({force:true})).toContain("by the hub's own merge");
 expect(w.h.hub.prs.held(repo,w.number).held).not.toBeNull();
 await finish(w.h,w.c,'fix','Brought up to date.',code(9,2)+log(before,w.ours));
 await finish(w.h,w.c,'review',approve);
 await w.automerge();await w.seen();
 expect(await w.kinds()).toEqual(['held']);
 expect(w.puts()).toBe(0);
});

run('evidence GitHub does not give is no clean merge; what was worked out is not read again until the head or the base moves',async w=>{
 await w.automerge();
 const main=`GET /repos/${repo}/git/ref/heads/main`,trees=(n:number)=>w.gh.calls.slice(n).filter(x=>/\/git\/(trees|blobs|commits)\//.test(x)).length;
 await w.release();
 expect(await w.kinds()).toEqual(['base-conflict']);
 // Asked again: the base branch's head, and nothing of the files. (The head commit's date is a read of its own.)
 let n=w.gh.calls.length;
 for(let i=0;i<5;i++)await w.status();
 expect(w.gh.calls.slice(n).filter(x=>x===main)).toHaveLength(5);
 expect(trees(n)).toBe(0);
 // The branch unread, then a file of it: neither ready nor merged, and nothing is kept of it.
 w.gh.limits.fail={call:main,status:502,times:1};
 expect((await w.status()).blockers).toEqual([{kind:'mergeability-unknown',detail:expect.stringContaining('could not check')}]);
 w.gh.limits.fail={call:main,status:502,times:9};
 expect(await w.merge({force:true})).toMatch(/could not check/i);
 w.gh.limits.fail=undefined;
 await w.lands({'OTHER.md':'theirs\n'});
 w.gh.push(repo,'main',{'OTHER.md':'more\n'});
 w.gh.limits.fail={call:`GET /repos/${repo}/git/trees/`,status:502,times:1};
 expect(await w.kinds()).toEqual(['mergeability-unknown']);
 expect(await w.kinds()).toEqual(['base-conflict']);
 expect(w.puts()).toBe(0);
});

run('a base that moves while it is read is read once more, never on and on',async w=>{
 const main=`GET /repos/${repo}/git/ref/heads/main`,seen=()=>w.gh.calls.filter(x=>x===main).length;
 w.gh.push(repo,'main',{'OTHER.md':'1\n'});
 // The release lands between the first look at main and the one after the files.
 let tree=w.gh.hold(`GET /repos/${repo}/git/trees/`),out=w.status();
 await tree.reached;
 w.gh.push(repo,'main',{'CHANGELOG.md':w.next});
 tree.release();
 expect((await out).blockers.map(b=>b.kind)).toEqual(['base-conflict']);
 // And it goes on moving: said, not chased.
 w.gh.push(repo,'main',{'OTHER.md':'2\n'});
 const n=seen();
 tree=w.gh.hold(`GET /repos/${repo}/git/trees/`);out=w.status();
 await tree.reached;
 w.gh.push(repo,'main',{'OTHER.md':'3\n'});
 const again=w.gh.hold(main);
 tree.release();
 await again.reached;
 tree=w.gh.hold(`GET /repos/${repo}/git/trees/`);
 again.release();
 await tree.reached;
 w.gh.push(repo,'main',{'OTHER.md':'4\n'});
 tree.release();
 expect((await out).blockers).toEqual([{kind:'mergeability-unknown',detail:expect.stringContaining('main moved while it was read')}]);
 expect(seen()-n).toBe(3);
});

run('item_merge checks the base as it is then, not as pr_status last saw it',async w=>{
 expect(await w.status()).toMatchObject({ready_to_merge:true});
 w.gh.push(repo,'main',{'CHANGELOG.md':w.next});
 expect(await w.merge()).toContain("by the hub's own merge");
 expect(w.puts()).toBe(0);
});

// "Update branch" writes GitHub's silent merge into the branch itself; the published revision's patch is no longer what is there.
run('a head someone else wrote is judged by its own changelog: the silent merge blocks, a person\'s correction does not',async w=>{
 // A commit of theirs before the release: nothing to say of it, until the release lands.
 w.pushed({'README.md':'# Theirs\n'});
 expect(await w.kinds()).toEqual([]);
 const next=w.gh.push(repo,'main',{'CHANGELOG.md':w.next});
 expect(await w.kinds()).toEqual(['base-conflict']);
 const silent=merge3(before,w.ours,w.next,{ours:'',theirs:''}).text;
 w.pushed({'CHANGELOG.md':silent},next);
 // Kinetic publishes no revision over their commits, so none is promised.
 const said=(await w.status()).blockers;
 expect(said).toEqual([{kind:'base-conflict',detail:expect.stringContaining(`move the branch back to ${w.first.slice(0,12)}`)}]);
 expect(said[0]!.detail).not.toContain('once a revision');
 expect(await w.merge()).toContain('CHANGELOG.md');
 // Put right by hand: their edit stands, and is not overwritten.
 const head=w.pushed({'CHANGELOG.md':rebased(w.next)});
 expect(await w.kinds()).toEqual([]);
 expect(w.file('CHANGELOG.md')).toBe(rebased(w.next));
 // What GitHub cannot compare is not known.
 w.gh.push(repo,'main',{'OTHER.md':'1\n'});
 w.gh.limits.fail={call:`GET /repos/${repo}/compare/`,status:502,times:1};
 expect(await w.kinds()).toEqual(['mergeability-unknown']);
 expect(await w.merge({sha:head})).toBe('merged');
});

// A changelog that is not UTF-8 is compared by its bytes: waiting would never make it text (the review of #332's first revision).
const latin=(s:string)=>Buffer.from(s,'latin1'),old='# Journal\n\n## \u00c0 venir\n\n- Corrig\u00e9.\n- Deux.\n\n## 1.0\n\n- Premi\u00e8re.\n';
run('a root changelog that is not UTF-8 and that nobody changed stops no merge at a head a person wrote',async w=>{
 w.pushed({'README.md':'# Theirs\n'});
 expect(await w.status()).toMatchObject({ready_to_merge:true,blockers:[]});
 // Updated with a newer main, whose changelog moved on: still nothing of the pull request's in it.
 const next=w.gh.push(repo,'main',{'CHANGELOG.md':latin(old.replace('\u00c0 venir','1.1'))});
 expect(await w.status()).toMatchObject({ready_to_merge:true,blockers:[]});
 w.pushed({'CHANGELOG.md':latin(old.replace('\u00c0 venir','1.1'))},next);
 expect(await w.status()).toMatchObject({ready_to_merge:true,blockers:[]});
 // What GitHub fails to give is not known, for these bytes as for any: a file, then a directory.
 for(const what of ['blobs','trees']){
  w.gh.push(repo,'main',{'OTHER.md':what});
  w.gh.limits.fail={call:`GET /repos/${repo}/git/${what}/`,status:502,times:99};
  expect((await w.status()).blockers).toEqual([{kind:'mergeability-unknown',detail:expect.stringContaining('could not check')}]);
  for(const force of [false,true])expect(await w.merge({force})).toMatch(/could not check/i);
  w.gh.limits.fail=undefined;
 }
 expect(w.puts()).toBe(0);
 expect(await w.merge()).toBe('merged');
},undefined,latin(old));

run('a note a person put in a changelog that is not UTF-8 blocks when a release takes its heading, with force too',async w=>{
 w.pushed({'CHANGELOG.md':latin(old.replace('- Deux.\n','- Deux.\n- Trois, \u00e0 part.\n'))});
 expect(await w.kinds()).toEqual([]);
 w.gh.push(repo,'main',{'CHANGELOG.md':latin(old.replace('\u00c0 venir','1.1'))});
 await w.blocked();
},undefined,latin(old));

run('a displaced UTF-8 note at a head a person wrote blocks also when the release itself is not UTF-8',async w=>{
 w.pushed({'README.md':'# Theirs\n'});
 w.gh.push(repo,'main',{'CHANGELOG.md':Buffer.concat([Buffer.from(w.next),latin('\n- \u00c9t\u00e9.\n')])});
 await w.blocked();
});

// No pull request merged, so nothing but pr_status sees that the base moved (pipeline.ts, base-conflict).
run('a release pushed straight to main: pr_status finds it, and one round follows',async w=>{
 await w.seen();
 const next=w.gh.push(repo,'main',{'CHANGELOG.md':w.next});
 await settle(w.h);
 expect(w.conflicts()).toEqual([]);expect(w.writers()).toEqual([]);
 await w.seen();
 expect(events(w.h,'pr.status').at(-1)).toMatchObject({added:['base-conflict']});
 expect(w.conflicts()).toEqual([[1,'draft',next]]);
 expect(w.writers()).toEqual([expect.objectContaining({ref:next,draft_rev:1,why:'rule draft-conflict on draft.conflict (revision 1)'})]);
 // Seen again, at a person's new head too, it is the same conflict.
 await w.seen();
 w.pushed({'README.md':'# Theirs\n'});await w.seen();
 expect(w.conflicts()).toHaveLength(1);expect(w.writers()).toHaveLength(1);
});

run('a published revision whose patch is no longer kept (retention.ts) is judged by the changelog at its head',async w=>{
 w.h.db.update('draft_revision',{draft:w.draft().id,n:1},{patch:'',compacted:1});
 expect(await w.kinds()).toEqual([]);
 w.gh.push(repo,'main',{'CHANGELOG.md':w.next});
 expect(await w.kinds()).toEqual(['base-conflict']);
 expect(await w.merge()).toContain('CHANGELOG.md');
});

run('a person\'s pull request is not the hub\'s to check: nothing more is read of it',async w=>{
 w.gh.items.get(repo)!.push({number:30,title:'Faster joins',labels:[],user,pr:{head:'a'.repeat(40),headRef:'joins',mergeable:true}});
 const n=w.gh.calls.length,s=await w.h.hub.prs.get(repo,30,true);
 expect(s.blockers.map(b=>b.kind)).toEqual([]);
 expect(w.gh.calls.slice(n).filter(x=>/\/git\/|\/compare\//.test(x))).toEqual([]);
});
