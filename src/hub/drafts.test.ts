import {test,expect} from 'bun:test';
import {activeReason} from './settle';
import {roomOfTask} from './room-names';
import {Database} from 'bun:sqlite';
import {createToken} from './tokens';
import {fakeGitHub,give as giveItem,startHub,type BusClient,type StartedHub} from './testing';
import {migrations,schemaVersion,userVersion} from './schema';
import {patchFiles} from './drafts';
import {DAY,prune} from './retention';

// Drafts (HUB.md, Drafts): an issue's work is iterated inside Kinetic, reviewed on each revision, and goes
// to GitHub once, when the lead publishes it; then each later revision as one commit on its branch.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.query<{seq:number,subject:string,data:string},[string]>('SELECT seq,subject,data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const rev2=rev1+diff('README.md','# Project','# Project!');

async function world(o:{rounds?:number,rules?:boolean,delays?:number[]}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],...o.rounds!==undefined?{drafts:{rounds:o.rounds}}:{},...o.delays?{publish:{delays:o.delays}}:{}});
 if(o.rules!==false)h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
 await h.hub.start();
 // A maintainer gives the issue to fix on the board (labels ask for nothing since 1.5.0).
 await giveItem(h,repo,6,'fix');
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 return {gh,h,lead};
}
const node=async(h:StartedHub,login:string,id:number,drafts:boolean)=>{
 const c=await h.connect(h.pairNode({login,id}));
 await c.request('ready',{agents:1,projects:'all',...drafts?{drafts:true}:{}});
 return c;
};
async function finish(h:StartedHub,c:BusClient,output:string,patch:string){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await h.hub.publish.idle();
 await Bun.sleep(20);
 return a;
}
// The lead gives the issue a role: the hub opens the task itself.
async function give(h:StartedHub,_gh:ReturnType<typeof fakeGitHub>,token:string,role:string,why='Review found the bound check missing.'){
 return h.tool(token,'item_give',{repo,number:6,role,why});
}

test('an issue\'s result is a draft revision: reviewed inside Kinetic on drafts-capable nodes, revised, then published once as one pull request',async()=>{
 const {gh,h,lead}=await world();
 try{
  const older=await node(h,'alice',7,false);
  // The fix: revision 1, no pull request, no write to GitHub.
  const fix=await finish(h,older,'Fixed the bound.',rev1);
  expect(gh.pulls).toEqual([]);
  expect(gh.calls.filter(c=>/^(POST|PATCH) \/repos\/octo\/project\/(git|pulls)/.test(c))).toEqual([]);
  expect(events(h,'draft.revised')).toEqual([expect.objectContaining({subject:`${repo}#6`,repo,number:6,revision:1,task:Number(fix.task)})]);
  expect(events(h,'room.message').find(e=>e.report===Number(fix.task))!.text).toContain('**Draft revision 1** of octo/project#6');
  // The rule on draft.revised opens a review at revision 1, which a node without drafts never gets.
  const review=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review')!;
  expect(review).toMatchObject({kind:'issue',draft:expect.any(Number),draft_rev:1,why:'rule gate on draft.revised (revision 1)'});
  await expect(older.next('task.assign',200)).rejects.toThrow('No task.assign');
  const newer=await node(h,'bob',8,true);
  const ra=await newer.next('task.assign');
  expect(ra).toMatchObject({task:String(review.id),kind:'issue',patch:'',draft:{revision:1,patch:rev1}});
  await newer.request('task.done',{task:ra.task,attempt:ra.attempt,output:'The empty case still overflows.\nVERDICT: changes',patch:''});
  await h.hub.publish.idle();
  let status=await h.tool(lead,'draft_status',{repo,number:6});
  expect(status).toMatchObject({revision:1,state:'open',required_roles:['review'],ready:false,
   verdicts:[{role:'review',task:String(review.id),verdict:'changes',current:true,by:'bob'}],rounds:{budget:3,granted:0,used:0,left:3}});
  expect(status.blockers.map((b:any)=>b.kind)).toEqual(['verdict-changes']);
  expect(events(h,'draft.ready')).toEqual([]);
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Looks done.'})).rejects.toThrow('not ready at revision 1');
  // The lead must say why; a second reviewer at the same revision is already there.
  await expect(h.tool(lead,'item_give',{repo,number:6,role:'fix'})).rejects.toThrow('why is required');
  expect(await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Again.'})).toEqual({repo,number:6,role:'review',already:{task:String(review.id),verdict:'changes',revision:1}});
  // The writer continues the draft from revision 1: its result is revision 2, the old review is stale.
  const given=await give(h,gh,lead,'fix');
  expect(given).toMatchObject({role:'fix',opened:true,why:{task:expect.any(String)}});
  const writer=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!;
  expect(writer).toMatchObject({draft_rev:1,patch:rev1,why:'Review found the bound check missing.'});
  expect(events(h,'room.message').some(e=>(e.subject===roomOfTask(h.db,writer.id)&&(e.task===undefined||e.task===writer.id))&&e.text==='Why this task: Review found the bound check missing.')).toBe(true);
  const wa=await older.next('task.assign');
  expect(wa).toMatchObject({task:String(writer.id),patch:rev1,draft:{revision:1}});
  expect(wa.draft.patch).toBeUndefined();
  await older.request('task.done',{task:wa.task,attempt:wa.attempt,output:'Covered the empty case.',patch:rev2});
  await h.hub.publish.idle();await Bun.sleep(20);
  expect(h.hub.coord.task(review.id)!.stale_at).not.toBeNull();
  expect(gh.pulls).toEqual([]);
  const review2=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='review')!;
  expect(review2).toMatchObject({draft_rev:2});
  const rb=await newer.next('task.assign');
  expect(rb).toMatchObject({task:String(review2.id),draft:{revision:2,patch:rev2}});
  await newer.request('task.done',{task:rb.task,attempt:rb.attempt,output:'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve',patch:''});
  await h.hub.publish.idle();
  status=await h.tool(lead,'draft_status',{repo,number:6});
  expect(status).toMatchObject({revision:2,ready:true,blockers:[],rounds:{used:1,left:2}});
  // The lead hears it once, on the bus, instead of asking again and again.
  for(let i=0;i<50&&!events(h,'draft.ready').length;i++)await Bun.sleep(10);
  expect(events(h,'draft.ready')).toEqual([expect.objectContaining({subject:`${repo}#6`,repo,number:6,revision:2})]);
  expect(status.revisions.map((r:any)=>[r.n,r.files])).toEqual([[1,['src/a.ts']],[2,['src/a.ts','README.md']]]);
  // Published: one pull request from the writer of revision 2, crediting both writers' contributors, listing the verdict.
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Review approved revision 2.'});
  expect(out).toMatchObject({published:true,kind:'pull_request',revision:2,task:String(writer.id)});
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!;
  expect(pull).toMatchObject({head:`kinetic/task-${writer.id}`,title:'Fix #6: Crash on empty input'});
  expect(pull.body).toContain('Reviewed inside Kinetic at draft revision 2: review approve ([bob](https://github.com/bob)\'s agent).');
  expect(gh.fileAt(repo,pull.head,'README.md')).toBe('# Project!\n');
  expect(gh.fileAt(repo,pull.head,'src/a.ts')).toBe('export const a=2;\n');
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({state:'published',published_rev:2,pull_url:pull.html_url,ready:false});
  expect(events(h,'draft.publishing')).toEqual([expect.objectContaining({revision:2,why:'Review approved revision 2.',by:{token:'morsel',scope:'lead'}})]);
  // Its pull request fires no pull request rules: its review ran on the draft.
  h.hub.rules.define('people',{on:'pull_request.opened',roles:[{role:'review'}]});
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(`${repo} ${pull.head}`)!,headRef:pull.head}});
  await h.webhook('pull_request',gh.payload('opened',repo,pull.number));
  expect(h.hub.coord.liveTasks(repo,pull.number)).toEqual([]);
  // A writer on that pull request is refused: the draft continues on the issue.
  await expect(h.tool(lead,'item_give',{repo,number:pull.number,role:'fix',why:'More.'})).rejects.toThrow('give writers on the issue (#6)');
 }finally{await h.stop()}
});

test('a published draft\'s next revision is one commit on its branch, never over work pushed since, and never twice',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  const c=await node(h,'alice',7,true);
  await finish(h,c,'Fixed.',rev1);
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Small fix, no rules.'})).toMatchObject({published:true,revision:1});
  const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(key)!,headRef:pull.head}});
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Again.'})).rejects.toThrow('is on https://github.com/octo/project/pull/1000 already');
  await give(h,gh,lead,'fix');
  await finish(h,c,'Docs too.',rev2);
  const before=gh.refs.get(key)!;
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Docs reviewed.'});
  expect(out).toMatchObject({published:true,kind:'commit',revision:2,pull_url:pull.html_url});
  expect(gh.pulls).toHaveLength(1);
  const sha=gh.refs.get(key)!;
  expect(gh.commits.get(sha)).toMatchObject({parents:[before]});
  expect(gh.commits.get(sha)!.message).toStartWith('Fix #6: Crash on empty input (revision 2)');
  expect(gh.fileAt(repo,pull.head,'README.md')).toBe('# Project!\n');
  // A revision that drops a change drops it on the branch too: the tree is the base with the whole revision.
  await give(h,gh,lead,'fix');
  await finish(h,c,'Only the docs after all.',diff('README.md','# Project','# Project!'));
  // Someone pushes to the branch meanwhile: nothing is overwritten.
  const theirs=gh.push(repo,pull.head,{'NOTES.md':'mine\n'});
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Revert a.'})).rejects.toThrow('someone pushed meanwhile');
  expect(gh.refs.get(key)).toBe(theirs);
  // Back where Kinetic left it: the revision goes on.
  gh.refs.set(key,sha);
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Revert a.'})).toMatchObject({kind:'commit',revision:3});
  expect(gh.fileAt(repo,pull.head,'src/a.ts')).toBe('export const a=1;\n');
  expect(events(h,'draft.published').map(e=>[e.kind,e.revision])).toEqual([['pull_request',1],['commit',2],['commit',3]]);
  // The pull request merged: the draft is closed, and a new writer starts afresh.
  gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!.merged=true;
  gh.items.get(repo)!.find(i=>i.number===pull.number)!.state='closed';
  await h.webhook('pull_request',gh.payload('closed',repo,pull.number));
  expect(events(h,'draft.closed')).toEqual([expect.objectContaining({why:'merged'})]);
  expect(h.hub.drafts.live(repo,6)).toBeNull();
 }finally{await h.stop()}
});

test('a lost answer to the push is found on the branch: no second commit',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  const c=await node(h,'alice',7,true);
  await finish(h,c,'Fixed.',rev1);
  await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'});
  const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(key)!,headRef:pull.head}});
  await give(h,gh,lead,'fix');
  await finish(h,c,'More.',rev2);
  gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,status:502,times:1};
  // GitHub moved the branch but the answer was lost (the fake fails before moving it: move it as GitHub would).
  const commits=()=>gh.calls.filter(x=>x===`POST /repos/${repo}/git/commits`).length;
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow();
  const made=h.db.query<{pending_sha:string},[]>('SELECT pending_sha FROM draft').get()!.pending_sha;
  expect(made).toMatch(/^[0-9a-f]{40}$/);
  gh.refs.set(key,made);
  const n=commits();
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({kind:'commit',revision:2,sha:made});
  expect(commits()).toBe(n);
 }finally{await h.stop()}
});

test('writer rounds: past the budget the lead grants as many again, then it is refused and the maintainers and operators are asked once; an answer or an operator grants one more',async()=>{
 const {gh,h,lead}=await world({rounds:1,rules:false});
 try{
  const c=await node(h,'alice',7,true);
  const first=await finish(h,c,'Fixed.',rev1);
  await give(h,gh,lead,'fix');
  await finish(h,c,'Again.',rev2);
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({rounds:{budget:1,used:1,left:0,question:null}});
  // The lead's own: as many more as the budget, each granted as it gives the writer.
  await give(h,gh,lead,'fix','The review found one more case.');
  expect(events(h,'draft.granted')).toEqual([expect.objectContaining({granted:1,by:{token:'morsel',scope:'lead'}})]);
  await finish(h,c,'And again.',rev2+diff('MORE.md','x','y'));
  // One writer at a time: another writer role is refused while one is live.
  h.hub.coord.defineRole('docs','Write docs.');
  // Spent: refused, and one question in the draft's room, to @operators.
  const labelled=()=>gh.calls.filter(x=>x.startsWith(`POST /repos/${repo}/issues/6/labels`)||x.startsWith(`DELETE /repos/${repo}/issues/6/labels`)).length,before=labelled();
  const refused=h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Once more.'});
  await expect(refused).rejects.toThrow('has used its writer rounds');
  await expect(h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Once more.'})).rejects.toThrow('has used its writer rounds');
  const asked=events(h,'draft.asked');
  expect(asked).toHaveLength(1);
  const question=events(h,'room.message').find(e=>e.kind==='question')!;
  expect(question).toMatchObject({mentions:['operators','maintainers'],from:{kind:'brain',name:'hub'}});
  expect(question.text).toStartWith('@operators and the maintainers of octo/project: the draft for octo/project#6 has used its 2 writer rounds');
  expect(labelled()).toBe(before);
  // An operator answers in the room: one more round.
  const board=await h.board(h.signIn('boss',5));
  // The question is in the issue's room and on the operators' "Needs you"; the unpublished draft keeps the room active.
  expect(asked[0]!.room).toBe('#octo/project/6');
  expect((await board.request('needs.list')).needs).toEqual([expect.objectContaining({kind:'question',request:question.seq,room:'#octo/project/6',to:'operators'})]);
  expect(activeReason(h.db,'#octo/project/6')).toBe('draft');
  expect(h.db.query("SELECT settled_at FROM room WHERE name='#octo/project/6'").get()).toEqual({settled_at:null});
  await board.request('room.post',{room:asked[0]!.room,text:'Go on, one more.',kind:'answer',reply_to:question.seq});
  await Bun.sleep(20);
  expect(events(h,'draft.granted').at(-1)).toMatchObject({granted:2,by:{login:'boss'}});
  expect((await give(h,gh,lead,'fix')).role).toBe('fix');
  const live=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix')!;
  await expect(h.tool(lead,'item_give',{repo,number:6,role:'docs',why:'Docs.'})).rejects.toThrow(`has a live writer, fix (task ${live.id})`);
  await finish(h,c,'Third.',rev2+diff('NOTES.md','x','y'));
  // An operator's token past the budget grants a round itself.
  const op=createToken(h.db,'ops');
  expect((await give(h,gh,op,'fix')).role).toBe('fix');
  expect(events(h,'draft.granted').at(-1)).toMatchObject({granted:3,by:{token:'ops'}});
  expect(Number(first.task)).toBeGreaterThan(0);
 }finally{await h.stop()}
});

test('a result that does not continue the latest revision is kept on its task, not made a revision',async()=>{
 const {h}=await world({rules:false});
 try{
  const c=await node(h,'alice',7,true);
  await finish(h,c,'Fixed.',rev1);
  // A review given by a person on the issue leaves changes: they are its own, not the draft's.
  const r=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'review',title:'Crash on empty input'});
  const a=await c.next('task.assign');
  expect(a).toMatchObject({task:String(r.id),draft:{revision:1,patch:rev1}});
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Tweaked.',patch:rev2});
  await h.hub.publish.idle();
  expect(events(h,'draft.revised')).toHaveLength(1);
  expect(events(h,'draft.kept')).toEqual([expect.objectContaining({subject:a.task,reason:expect.stringContaining('Role review reviews draft revisions')})]);
  expect(events(h,'room.message').find(e=>e.report===r.id)!.text).toContain('**Not a draft revision:**');
  await expect(h.hub.publish.republish(r.id)).rejects.toThrow('publish the draft with draft_publish');
 }finally{await h.stop()}
});

test('migration 21 moves pull_request.kinetic rules to draft.revised and adds the draft tables',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<20;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO rule (name,project,spec,version,updated_at) VALUES ('gate','',?,2,1),('people','',?,1,1)",[
  JSON.stringify({on:['pull_request.kinetic','pull_request.synchronize'],roles:[{role:'review'}],when:{}}),JSON.stringify({on:['pull_request.opened'],roles:[{role:'review'}],when:{}})]);
 migrations[20]!(db);db.run('PRAGMA user_version=21');
 expect(userVersion(db)).toBe(21);
 expect(db.query('SELECT name,spec,version FROM rule ORDER BY name').all().map((r:any)=>[r.name,JSON.parse(r.spec).on,r.version])).toEqual([
  ['gate',['draft.revised','pull_request.synchronize'],3],['people',['pull_request.opened'],1]]);
 expect(db.query("SELECT json_extract(data,'$.on') AS on_ FROM event WHERE type='rule.defined'").all()).toEqual([{on_:'["draft.revised","pull_request.synchronize"]'}]);
 for(const c of ['draft','draft_rev','why'])expect(db.query("SELECT 1 FROM pragma_table_info('task') WHERE name=?").get(c)).not.toBeNull();
 // Again changes nothing.
 migrations[20]!(db);
 expect(db.query("SELECT version FROM rule WHERE name='gate'").get()).toEqual({version:3});
});

test('the files a patch changes, for when.paths',()=>{
 expect(patchFiles(rev2)).toEqual(['src/a.ts','README.md']);
 expect(patchFiles('diff --git a/old.ts b/new.ts\nsimilarity index 90%\n')).toEqual(['old.ts','new.ts']);
});

test('a review whose draft revision and own work exceed a bus frame starts afresh without its own work, or ends with the reason',async()=>{
 const {h}=await world({rules:false});
 try{
  const c=await node(h,'alice',7,true);
  await finish(h,c,'Fixed.',rev1);
  await c.close();
  // Quotes double in JSON: a revision of 1.5 MB is a 3 MB frame, the review's earlier work 2 MB more.
  h.db.run('UPDATE draft_revision SET patch=?',['"'.repeat(1_500_000)]);
  const r=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'review',title:'Crash on empty input'});
  h.db.run('UPDATE task SET patch=? WHERE id=?',['"'.repeat(1_000_000),r.id]);
  const b=await node(h,'bob',8,true);
  const a=await b.next('task.assign');
  expect(a).toMatchObject({task:String(r.id),patch:''});
  expect(a.draft.patch).toHaveLength(1_500_000);
  await b.request('task.done',{task:a.task,attempt:a.attempt,output:'Fine.\nCHECKED: the new bound against the issue\nVERDICT: approve',patch:''});
  // A revision that alone is more than a frame can never be sent: the task ends, said in its room.
  h.db.run('UPDATE draft_revision SET patch=?',['"'.repeat(2_100_000)]);
  const v=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'verify',title:'Crash on empty input'});
  h.hub.coord.defineRole('verify','Check one claim.');
  await b.request('ready',{agents:2,projects:'all',drafts:true});
  await Bun.sleep(50);
  expect(b.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.task(v.id)).toMatchObject({state:'abandoned'});
  expect(events(h,'task.abandoned')).toEqual([expect.objectContaining({subject:String(v.id),reason:'too-large'})]);
  expect(events(h,'room.message').filter(e=>(e.subject===roomOfTask(h.db,v.id)&&(e.task===undefined||e.task===v.id))).at(-1)!.text).toContain('more than one bus frame');
 }finally{await h.stop()}
});

test('retention compacts the patches of revisions nothing needs any more, keeping their files',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  const c=await node(h,'alice',7,true);
  const one=await finish(h,c,'One.',rev1);
  await give(h,gh,lead,'fix');
  const two=await finish(h,c,'Two.',rev2);
  const later=h.hub.store.now()+31*DAY;
  // Revision 1 is replaced and old: its patch goes, and its task's; revision 2 continues the draft and stays.
  expect(prune(h.db,later)).toMatchObject({revisions:1});
  const rows=()=>h.db.query<{n:number,patch:string,files:string,compacted:number},[]>('SELECT n,patch,files,compacted FROM draft_revision ORDER BY n').all();
  expect(rows()).toEqual([{n:1,patch:'',files:'["src/a.ts"]',compacted:1},{n:2,patch:rev2,files:'["src/a.ts","README.md"]',compacted:0}]);
  expect(h.hub.coord.task(Number(one.task))).toMatchObject({patch:'',compacted:1});
  expect(h.hub.coord.task(Number(two.task))).toMatchObject({patch:rev2,compacted:0});
  expect((await h.tool(lead,'draft_status',{repo,number:6})).revisions).toEqual([
   expect.objectContaining({n:1,files:['src/a.ts'],compacted:true}),expect.objectContaining({n:2,files:['src/a.ts','README.md']})]);
  // A closed draft needs none.
  h.db.run("UPDATE draft SET state='closed'");
  expect(prune(h.db,later)).toMatchObject({revisions:1});
  expect(rows().map(r=>r.compacted)).toEqual([1,1]);
  expect(h.hub.coord.task(Number(two.task))).toMatchObject({patch:'',compacted:1});
 }finally{await h.stop()}
});

test('a writer given on a draft\'s pull request continues the draft on its issue; a label asks for nothing; updating the branch with its base is refused or reported',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  const c=await node(h,'alice',7,true);
  await finish(h,c,'Fixed.',rev1);
  await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'});
  const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
  const pr={number:pull.number,title:pull.title,body:pull.body,labels:[] as string[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(key)!,headRef:pull.head}};
  gh.items.get(repo)!.push(pr);
  // A kinetic:fix label on the pull request opens nothing (1.5.0).
  pr.labels=['kinetic:fix'];
  await h.webhook('pull_request',gh.payload('labeled',repo,pull.number,{label:{name:'kinetic:fix'}}));
  await expect(c.next('task.assign',300)).rejects.toThrow('No task.assign');
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  // A maintainer gives the pull request to fix: the writer opens on issue #6, from the draft; withdrawn, it stops.
  await giveItem(h,repo,pull.number,'fix');
  const first=await c.next('task.assign');
  expect(first).toMatchObject({kind:'issue',number:6,patch:rev1,draft:{revision:1}});
  const op=h.token();
  expect(await h.tool(op,'item_withdraw',{repo,number:pull.number,role:'fix'})).toMatchObject({cancelled:[first.task]});
  expect(h.hub.coord.task(Number(first.task))!.state).toBe('cancelled');
  await giveItem(h,repo,pull.number,'fix');
  const a=await c.next('task.assign');
  expect(a).toMatchObject({kind:'issue',number:6,draft:{revision:1}});
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'More.',patch:rev2});
  await h.hub.publish.idle();
  expect(h.db.query("SELECT COUNT(*) AS n FROM task WHERE kind='pr'").get()).toEqual({n:0});
  expect(gh.refs.get(key)).toBe(pr.pr.head);   // nothing pushed until the lead publishes
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'The maintainer asked.'})).toMatchObject({kind:'commit',revision:2});
  // Updating the branch with its base would be undone by the next revision: refused, and said if done on GitHub.
  await expect(h.tool(lead,'item_update_branch',{repo,number:pull.number})).rejects.toThrow('would undo that merge');
  const pushed=gh.refs.get(key)!;
  const merge='e'.repeat(40);
  gh.commits.set(merge,{tree:gh.commits.get(pushed)!.tree,parents:[pushed,gh.refs.get(`${repo} main`)!],message:'Merge main'});
  gh.refs.set(key,merge);
  await give(h,gh,lead,'fix');
  await finish(h,c,'Docs.',rev2+diff('NOTES.md','x','y'));
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Docs.'})).rejects.toThrow('was updated with its base');
  expect(gh.refs.get(key)).toBe(merge);
 }finally{await h.stop()}
});

// Credit (#90): a draft's patch is cumulative, so its first publication credits every writer of its revisions,
// and a later commit only the writers of the revisions it adds; a reviewer is never a co-author.
const revK=(k:number)=>diff('src/a.ts','export const a=1;',`export const a=${k};`)+diff('README.md','# Project','# Project!');
const trailers=(message:string)=>message.split('\n').filter(l=>l.startsWith('Co-authored-by: '));
const co=(login:string,id:number)=>`Co-authored-by: ${login} <${id}+${login}@users.noreply.github.com>`;
// Only one node is connected at a time, so the next task goes to it.
async function solo(h:StartedHub,login:string,id:number,output:string,patch:string){
 const c=await node(h,login,id,true);
 const a=await finish(h,c,output,patch);
 await c.close();await Bun.sleep(20);
 return a;
}
// A draft written by alice (r1), alice then bob (r2, a handoff), bob (r3, after zed's attempt that did no work),
// reviewed by carol at r3.
async function written(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,lead:string){
 await solo(h,'alice',7,'Fixed.',rev1);
 await give(h,gh,lead,'fix');
 const a=await node(h,'alice',7,true);
 const mine=await a.next('task.assign');
 await a.request('task.journal',{task:mine.task,attempt:mine.attempt,n:0,entries:[{type:'assistant'}]});
 await a.request('task.checkpoint',{task:mine.task,attempt:mine.attempt,n:0,patch:rev2});
 await a.close();await Bun.sleep(20);
 const second=await solo(h,'bob',8,'Docs too.',rev2);
 expect(second.task).toBe(mine.task);
 await give(h,gh,lead,'fix');
 // zed is given r3 first and is lost before doing anything: no entries, no checkpoint, not done.
 const z=await node(h,'zed',13,true);
 await z.next('task.assign');
 await z.close();await Bun.sleep(20);
 const third=await solo(h,'bob',8,'Diagnostics.',revK(3));
 await give(h,gh,lead,'review');
 await solo(h,'carol',9,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','');
 return Number(third.task);
}

test('a draft\'s first publication credits every writer of its revisions once, in order; a reviewer only as reviewer; later commits only their own writers',async()=>{
 const {gh,h,lead}=await world({rounds:9,rules:false});
 try{
  const last=await written(h,gh,lead);
  const d=h.hub.drafts.live(repo,6)!;
  expect((await h.tool(lead,'draft_status',{repo,number:6})).revisions.map((r:any)=>r.by)).toEqual([['alice'],['alice','bob'],['bob']]);
  expect(h.db.query<{login:string,outcome:string|null},[number]>('SELECT login,outcome FROM attempt WHERE task=? ORDER BY n').all(last)).toEqual([{login:'zed',outcome:'lost'},{login:'bob',outcome:'done'}]);
  // An attempt after the one a revision recorded did not write it.
  const r1=h.db.query<{task:number,attempt:number},[number]>('SELECT task,attempt FROM draft_revision WHERE draft=? AND n=1').get(d.id)!;
  h.db.run("INSERT INTO attempt (task,n,node,account,login,assigned_at,outcome,entries) VALUES (?,?,'later',14,'mallory',?,'done',3)",[r1.task,r1.attempt+1,Date.now()]);
  expect(h.hub.coord.draftContributors(d.id,0,3)).toEqual([{login:'alice',account:7},{login:'bob',account:8}]);
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'})).toMatchObject({published:true,kind:'pull_request',revision:3,task:String(last)});
  const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
  expect(pull.body).toContain(`Proposed by the coding agents of [alice](https://github.com/alice), [bob](https://github.com/bob) through Kinetic (task ${last}, role fix).`);
  expect(pull.body).toContain('Reviewed inside Kinetic at draft revision 3: review approve ([carol](https://github.com/carol)\'s agent).');
  for(const who of ['zed','mallory'])expect(pull.body).not.toContain(who);
  const first=gh.commits.get(gh.refs.get(key)!)!;
  expect(trailers(first.message)).toEqual([co('alice',7),co('bob',8)]);
  // Later: dave writes r4 and erin r5, published as one commit crediting exactly them; carol reviews r5.
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(key)!,headRef:pull.head}});
  await give(h,gh,lead,'fix');
  await solo(h,'dave',10,'More.',revK(4));
  await give(h,gh,lead,'fix');
  await solo(h,'erin',11,'Even more.',revK(5));
  await give(h,gh,lead,'review');
  await solo(h,'carol',9,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','');
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'})).toMatchObject({kind:'commit',revision:5});
  const second=gh.commits.get(gh.refs.get(key)!)!;
  expect(second.message).toStartWith('Fix #6: Crash on empty input (revision 5)');
  expect(trailers(second.message)).toEqual([co('dave',10),co('erin',11)]);
  // A single later revision by one writer, reviewed by bob: only its writer.
  await give(h,gh,lead,'fix');
  await solo(h,'erin',11,'Last.',revK(6));
  await give(h,gh,lead,'review');
  await solo(h,'bob',8,'Fine.\nRAN: bun test, 12 pass\nVERDICT: approve','');
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'})).toMatchObject({kind:'commit',revision:6});
  expect(trailers(gh.commits.get(gh.refs.get(key)!)!.message)).toEqual([co('erin',11)]);
 }finally{await h.stop()}
});

// The first publication fails once (the branch and its commit are written, the pull request is not), then is
// retried on each path a retry takes: the auto retry after its wait, draft_publish again, and the
// resumption when the hub starts again. Each opens one pull request with one commit, credited as an
// uninterrupted run.
async function failedFirst(path:'timer'|'explicit'|'restart'){
 const {gh,h:started,lead}=await world({rounds:9,rules:false,...path==='timer'?{delays:[30]}:{}});
 let h=started;
 const last=await written(h,gh,lead);
 const pulls=`POST /repos/${repo}/pulls`,count=(call:string)=>gh.calls.filter(c=>c===call).length;
 gh.limits.fail={call:pulls,status:502,times:1};
 expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'})).toMatchObject({published:false,task:String(last),retrying:true});
 expect(gh.pulls).toEqual([]);
 expect(count(pulls)).toBe(1);
 expect(events(h,'task.publish_failed')).toEqual([expect.objectContaining({subject:String(last),tries:1})]);
 if(path==='timer'){
  // Nobody asks again: the scheduled retry publishes.
  for(let i=0;i<200&&!gh.pulls.length;i++)await Bun.sleep(10);
  await h.hub.publish.idle();
 }else if(path==='explicit'){
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Again.'})).toMatchObject({published:true,kind:'pull_request',revision:3,task:String(last)});
 }else{
  // The hub restarts before the retry's wait is over: starting again resumes the publication, nobody asks.
  await h.stop();
  expect(gh.pulls).toEqual([]);
  h=await startHub({fake:gh,operators:['boss'],db:started.db,drafts:{rounds:9}});
  await h.hub.start();
  await h.hub.publish.idle();
 }
 expect(count(pulls)).toBe(2);
 expect(gh.pulls).toHaveLength(1);
 expect(h.hub.coord.task(last)).toMatchObject({publish_error:null,pull_url:gh.pulls[0]!.html_url});
 const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`;
 expect(pull.body).toContain(`Proposed by the coding agents of [alice](https://github.com/alice), [bob](https://github.com/bob) through Kinetic (task ${last}, role fix).`);
 expect(pull.body).not.toContain('carol](https://github.com/carol) through');
 // The retry found the commit the failed try wrote on the branch instead of writing a second one.
 expect(count(`POST /repos/${repo}/git/commits`)).toBe(1);
 expect(trailers(gh.commits.get(gh.refs.get(key)!)!.message)).toEqual([co('alice',7),co('bob',8)]);
 return {gh,h,lead,pull,key};
}
for(const path of ['timer','explicit','restart'] as const)test(`a failed first publication retried (${path}) credits as an uninterrupted run`,async()=>{
 const {h}=await failedFirst(path);
 await h.stop();
});

test('a revision push whose answer was lost, or that was refused before the branch moved, credits as an uninterrupted run',async()=>{
 const {gh,h,lead,pull,key}=await failedFirst('explicit');
 try{
  // Later: dave r4, erin r5; the push's answer is lost, the retry finds the commit, which credits exactly them.
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(key)!,headRef:pull.head}});
  await give(h,gh,lead,'fix');
  await solo(h,'dave',10,'More.',revK(4));
  await give(h,gh,lead,'fix');
  await solo(h,'erin',11,'Even more.',revK(5));
  gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,status:502,times:1};
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow();
  const made=h.db.query<{pending_sha:string},[]>('SELECT pending_sha FROM draft').get()!.pending_sha;
  expect(gh.refs.get(key)).not.toBe(made);
  // The ref update did land; only its answer was lost.
  gh.refs.set(key,made);
  const commits=gh.calls.filter(c=>c===`POST /repos/${repo}/git/commits`).length;
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({kind:'commit',revision:5,sha:made});
  expect(gh.calls.filter(c=>c===`POST /repos/${repo}/git/commits`)).toHaveLength(commits);
  expect(trailers(gh.commits.get(made)!.message)).toEqual([co('dave',10),co('erin',11)]);
  // A push refused before the branch moved is written again with the same credit.
  await give(h,gh,lead,'fix');
  await solo(h,'dave',10,'Again.',revK(6));
  gh.limits.fail={call:`POST /repos/${repo}/git/trees`,status:502,times:1};
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow();
  expect(gh.refs.get(key)).toBe(made);
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({kind:'commit',revision:6});
  expect(trailers(gh.commits.get(gh.refs.get(key)!)!.message)).toEqual([co('dave',10)]);
 }finally{await h.stop()}
});

// #91: revision 2's push lands but its answer is lost, and revision 3 is written before anyone publishes again.
// Publishing revision 3 first records revision 2 at its own revision (once), then goes on from it; work pushed
// on top of revision 2, or instead of it, is never overwritten.
async function lostThenNewer(){
 const {gh,h:started,lead}=await world({rounds:9,rules:false});
 await solo(started,'alice',7,'Fixed.',rev1);
 expect(await started.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({published:true,kind:'pull_request',revision:1});
 const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`,first=gh.refs.get(key)!;
 gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:first,headRef:pull.head}});
 await give(started,gh,lead,'fix');
 await solo(started,'bob',8,'More.',revK(2));
 gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,status:502,times:1};
 await expect(started.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow();
 const made=started.db.query<{pending_sha:string,pending_rev:number},[]>('SELECT pending_sha,pending_rev FROM draft').get()!;
 expect(made.pending_sha).toMatch(/^[0-9a-f]{40}$/);
 expect(made.pending_rev).toBe(2);
 expect(gh.refs.get(key)).toBe(first);
 await give(started,gh,lead,'fix');
 await solo(started,'dave',10,'Even more.',revK(3));
 return {gh,h:started,lead,pull,key,first,pending:made.pending_sha};
}
const draftRow=(h:StartedHub)=>h.db.query<{pushed_sha:string|null,pending_sha:string|null,pending_rev:number|null,published_rev:number|null},[]>('SELECT pushed_sha,pending_sha,pending_rev,published_rev FROM draft').get()!;
const published=(h:StartedHub)=>events(h,'draft.published').map(e=>e.kind==='commit'&&e.revision===2?[e.kind,e.revision,e.sha]:[e.kind,e.revision]);
const commitPosts=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>c===`POST /repos/${repo}/git/commits`).length;

for(const restart of [false,true])test(`a lost revision push found at the head is recorded at its revision before a newer one goes on top of it${restart?' (after a restart)':''}`,async()=>{
 const {gh,h:started,lead,key,pending}=await lostThenNewer();
 let h=started;
 try{
  // The ref update did land; only its answer was lost.
  gh.refs.set(key,pending);
  if(restart){
   const db=h.db;
   await h.stop();
   h=await startHub({fake:gh,operators:['boss'],db,drafts:{rounds:9}});
   await h.hub.start();
  }
  const n=commitPosts(gh);
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'});
  expect(out).toMatchObject({published:true,kind:'commit',revision:3});
  expect(commitPosts(gh)).toBe(n+1);
  const sha=gh.refs.get(key)!;
  expect(out.sha).toBe(sha);
  expect(gh.commits.get(sha)).toMatchObject({parents:[pending]});
  expect(gh.commits.get(sha)!.message).toStartWith('Fix #6: Crash on empty input (revision 3)');
  // Revision 3 credits only its own writer: bob was credited by revision 2's commit.
  expect(trailers(gh.commits.get(sha)!.message)).toEqual([co('dave',10)]);
  expect(trailers(gh.commits.get(pending)!.message)).toEqual([co('bob',8)]);
  expect(published(h)).toEqual([['pull_request',1],['commit',2,pending],['commit',3]]);
  expect(draftRow(h)).toEqual({pushed_sha:sha,pending_sha:null,pending_rev:null,published_rev:3});
  // Again: already published (refused as such), nothing written or recorded twice.
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow('revision 3 is on https://github.com/octo/project/pull/1000 already');
  expect(commitPosts(gh)).toBe(n+1);
  expect(published(h)).toHaveLength(3);
 }finally{await h.stop()}
});

test('a lost revision push under work pushed since is recorded once, and the newer revision is refused',async()=>{
 const {gh,h,lead,pull,key,pending}=await lostThenNewer();
 try{
  gh.refs.set(key,pending);
  const theirs=gh.push(repo,pull.head,{'NOTES.md':'mine\n'});
  const n=commitPosts(gh);
  for(let i=0;i<2;i++){
   await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow('someone pushed meanwhile');
   expect(gh.refs.get(key)).toBe(theirs);
   expect(commitPosts(gh)).toBe(n);
   expect(published(h)).toEqual([['pull_request',1],['commit',2,pending]]);
   expect(draftRow(h)).toEqual({pushed_sha:pending,pending_sha:null,pending_rev:null,published_rev:2});
  }
  // Back at revision 2: revision 3 goes on, crediting only its own writer.
  gh.refs.set(key,pending);
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({kind:'commit',revision:3});
  expect(trailers(gh.commits.get(gh.refs.get(key)!)!.message)).toEqual([co('dave',10)]);
  expect(published(h)).toEqual([['pull_request',1],['commit',2,pending],['commit',3]]);
 }finally{await h.stop()}
});

test('a lost revision push not on a branch that moved elsewhere is not recorded, nor is the branch moved; nor when the comparison is unavailable',async()=>{
 const {gh,h,lead,pull,key,first,pending}=await lostThenNewer();
 try{
  // Diverged: someone pushed on top of revision 1 instead; revision 2 never landed.
  const theirs=gh.push(repo,pull.head,{'NOTES.md':'mine\n'});
  expect(gh.commits.get(theirs)!.parents).toEqual([first]);
  const n=commitPosts(gh);
  for(let i=0;i<2;i++){
   await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow('someone pushed meanwhile');
   expect(gh.refs.get(key)).toBe(theirs);
   expect(commitPosts(gh)).toBe(n);
   expect(published(h)).toEqual([['pull_request',1]]);
   expect(draftRow(h)).toEqual({pushed_sha:first,pending_sha:pending,pending_rev:2,published_rev:1});
  }
  // Revision 2 is on the branch under someone's commit, but GitHub cannot compare: nothing is recorded or moved.
  gh.refs.set(key,pending);
  const above=gh.push(repo,pull.head,{'NOTES.md':'mine\n'});
  gh.limits.fail={call:`GET /repos/${repo}/compare/`,status:502,times:1};
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow('Revision 3 was not pushed');
  expect(gh.refs.get(key)).toBe(above);
  expect(commitPosts(gh)).toBe(n);
  expect(published(h)).toEqual([['pull_request',1]]);
  expect(draftRow(h)).toEqual({pushed_sha:first,pending_sha:pending,pending_rev:2,published_rev:1});
  // Compared again: revision 2 is recorded once, and revision 3 refused over the commit on top of it.
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow('someone pushed meanwhile');
  expect(gh.refs.get(key)).toBe(above);
  expect(published(h)).toEqual([['pull_request',1],['commit',2,pending]]);
  expect(draftRow(h)).toEqual({pushed_sha:pending,pending_sha:null,pending_rev:null,published_rev:2});
 }finally{await h.stop()}
});

test('a newer revision whose own push answer is lost after an earlier one was reconciled is found on the branch, each recorded once',async()=>{
 const {gh,h,lead,pull,key,pending}=await lostThenNewer();
 try{
  gh.refs.set(key,pending);
  gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,status:502,times:1};
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).rejects.toThrow();
  expect(published(h)).toEqual([['pull_request',1],['commit',2,pending]]);
  const third=draftRow(h);
  expect(third).toMatchObject({pushed_sha:pending,pending_rev:3,published_rev:2});
  expect(gh.commits.get(third.pending_sha!)).toMatchObject({parents:[pending]});
  expect(trailers(gh.commits.get(third.pending_sha!)!.message)).toEqual([co('dave',10)]);
  gh.refs.set(key,third.pending_sha!);
  const n=commitPosts(gh);
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({kind:'commit',revision:3,sha:third.pending_sha});
  expect(commitPosts(gh)).toBe(n);
  expect(published(h)).toEqual([['pull_request',1],['commit',2,pending],['commit',3]]);
  expect(draftRow(h)).toEqual({pushed_sha:third.pending_sha,pending_sha:null,pending_rev:null,published_rev:3});
 }finally{await h.stop()}
});

// A revision credits its task's subtasks, at any depth, that started before the revision was recorded;
// a subtask started after it (at any depth) did not write it.
test('a draft revision credits its task\'s nested subtasks started before it, not those started after',async()=>{
 const {h}=await world({rules:false});
 try{
  await solo(h,'alice',7,'Fixed.',rev1);
  const d=h.hub.drafts.live(repo,6)!;
  const r1=h.db.query<{task:number,created_at:number},[number]>('SELECT task,created_at FROM draft_revision WHERE draft=? AND n=1').get(d.id)!;
  // alice's attempt started at or before the revision was recorded: the subtasks start between the two.
  const at=h.db.query<{assigned_at:number},[number]>('SELECT assigned_at FROM attempt WHERE task=? AND n=1').get(r1.task)!.assigned_at;
  expect(at).toBeLessThanOrEqual(r1.created_at);
  const sub=(parent:number,depth:number)=>Number(h.db.query<{id:number},[string,string,number,number,number]>(`INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,parent,depth)
   VALUES (?,'issue',6,'',?,'part','done',?,?,?) RETURNING id`).get(repo,'review',at,parent,depth)!.id);
  const ran=(task:number,login:string,account:number,at:number,work:boolean)=>h.db.run(`INSERT INTO attempt (task,n,node,account,login,assigned_at,outcome,entries)
   VALUES (?,1,'n',?,?,?,?,?)`,[task,account,login,at,work?'done':'lost',work?2:0]);
  // A child that did no work itself, with a grandchild that did, both before revision 1: the grandchild is credited.
  const child=sub(r1.task,1),grandchild=sub(child,2);
  ran(child,'idle',20,at,false);
  ran(grandchild,'gina',21,r1.created_at,true);
  // Started after revision 1 was recorded: another child, and a grandchild under the early child.
  const lateChild=sub(r1.task,1),lateGrandchild=sub(child,2);
  ran(lateChild,'lena',22,r1.created_at+1,true);
  ran(lateGrandchild,'lars',23,r1.created_at+1,true);
  expect(h.hub.coord.draftContributors(d.id,0,1)).toEqual([{login:'alice',account:7},{login:'gina',account:21}]);
  // The task's own credit (any other publication) still counts its whole subtree.
  expect(h.hub.coord.contributors(r1.task).map(p=>p.login).sort()).toEqual(['alice','gina','lars','lena']);
 }finally{await h.stop()}
});

test('supersedes clears only the open pull requests it replaces: another fix of the issue still blocks draft_publish',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  gh.items.get(repo)!.push({number:900,title:'Fix #6: older attempt',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:'f'.repeat(40),headRef:'kinetic/task-77'}});
  const at=Date.now()-86_400_000;
  h.db.run("INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,ended_at,output,pull_url) VALUES (?,'issue',6,'main','fix','older','done',?,?,'Fixed.',?)",[repo,at,at,`https://github.com/${repo}/pull/900`]);
  h.db.run("INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,ended_at,output,pull_url,merged_at) VALUES (?,'issue',6,'main','fix','merged','done',?,?,'Fixed.',?,?)",[repo,at,at,`https://github.com/${repo}/pull/899`,at]);
  const c=await node(h,'alice',7,true);
  await finish(h,c,'Consolidated.',rev1);
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'x',supersedes:[900]})).rejects.toThrow(`pull request https://github.com/${repo}/pull/899 (merged, legacy, no scope) already fixes`);
  expect(gh.pulls).toEqual([]);
  expect(gh.items.get(repo)!.find(i=>i.number===900)!.state).not.toBe('closed');
 }finally{await h.stop()}
});

test('a consolidation supersedes Kinetic\'s older pull requests for the issue: it is published, and they close with a link to it',async()=>{
 const {gh,h,lead}=await world({rules:false});
 try{
  // An older pull request of Kinetic's for the same issue, from before drafts: open on GitHub.
  gh.items.get(repo)!.push({number:900,title:'Fix #6: older attempt',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:'f'.repeat(40),headRef:'kinetic/task-77'}});
  h.db.run("INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,ended_at,output,pull_url) VALUES (?,'issue',6,'main','fix','older','done',?,?,'Fixed.',?)",
   [repo,Date.now()-86_400_000,Date.now()-86_400_000,`https://github.com/${repo}/pull/900`]);
  const c=await node(h,'alice',7,true);
  await finish(h,c,'Consolidated.',rev1);
  // Without supersedes the older pull request counts as the issue's: draft_status names it, nothing opens.
  expect((await h.tool(lead,'draft_status',{repo,number:6})).blockers).toEqual([expect.objectContaining({kind:'fixed-elsewhere',task:expect.any(String),pull_url:`https://github.com/${repo}/pull/900`,pull_state:'open',scope:'legacy'})]);
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Consolidation reviewed.'})).rejects.toThrow(`pull request https://github.com/${repo}/pull/900 (open, legacy, no scope) already fixes`);
  expect(gh.pulls).toEqual([]);
  // Naming something that is not Kinetic's, or not open, is refused.
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'x',supersedes:[901]})).rejects.toThrow("not a pull request Kinetic opened");
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Consolidation reviewed; it carries #900.',supersedes:[900]});
  expect(out).toMatchObject({published:true,kind:'pull_request',superseded:[900]});
  expect(gh.pulls).toHaveLength(1);
  expect(gh.items.get(repo)!.find(i=>i.number===900)!.state).toBe('closed');
  expect(gh.comments.get(`${repo}#900`)!.at(-1)!.body).toContain(`Superseded by ${gh.pulls[0]!.html_url}`);
  expect(events(h,'draft.superseded')).toEqual([expect.objectContaining({repo,number:6,closed:[900],failed:[]})]);
 }finally{await h.stop()}
});
