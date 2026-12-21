import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give as giveItem,startHub,type StartedHub} from './testing';
import {linkedIssues} from './prs';

// #110: a consolidation (draft_publish supersedes) credits the writers of the pull requests it replaces, verified
// from their commits, on its first publication and its retries; draft_credit adds the missing credit to one
// already published, as one commit that changes no file, once.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const trailers=(message:string)=>message.split('\n').filter(l=>l.startsWith('Co-authored-by: '));
const co=(login:string,id:number)=>`Co-authored-by: ${login} <${id}+${login}@users.noreply.github.com>`;
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>!c.startsWith('GET '));
const commitPosts=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>c===`POST /repos/${repo}/git/commits`).length;

async function world(o:{delays?:number[]}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],drafts:{rounds:9},...o.delays?{publish:{delays:o.delays}}:{}});
 await h.hub.start();
 await giveItem(h,repo,6,'fix');
 const lead=createToken(h.db,'morsel',Date.now(),'brain');
 return {gh,h,lead};
}
async function solo(h:StartedHub,login:string,id:number,output:string,patch:string){
 const c=await h.connect(h.pairNode({login,id}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await h.hub.publish.idle();
 await Bun.sleep(20);
 await c.close();await Bun.sleep(20);
 return a;
}
// An older pull request of Kinetic's for issue 6 (number), from a task whose attempts were by people: its commits
// as given (by default one, written by the App and verified, crediting the people).
function source(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,number:number,people:[string,number][],
 made?:(id:number)=>{message:string,author?:{login:string,type:string}|null,verified?:boolean}[],o:{state?:'open'|'closed'}={}){
 const at=Date.now()-86_400_000;
 const id=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'fix',title:'older',state:'done',created_at:at,ended_at:at,output:'Fixed.',
  pull_url:`https://github.com/${repo}/pull/${number}`,...o.state==='closed'?{closed_at:at}:{}}).id;
 people.forEach(([login,account],i)=>h.db.insert('attempt',{task:id,n:i+1,node:'n',account,login,assigned_at:at,outcome:'done',entries:2}));
 const message=`Fix #6: older attempt\n\nKinetic fix task ${id}, written by volunteer coding agents.\n\n${people.map(([l,a])=>co(l,a)).join('\n')}`;
 const head=gh.kineticPull(repo,number,`kinetic/task-${id}`,made?made(id):[{message}],{title:'Fix #6: older attempt',...o.state?{state:o.state}:{}});
 return {id,head,message};
}
// alice writes the consolidation (revision 1); carol reviews it.
async function consolidation(h:StartedHub,lead:string){
 const fix=await solo(h,'alice',7,'Consolidated #900.',rev1);
 await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Check the consolidation.'});
 await solo(h,'carol',9,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','');
 return Number(fix.task);
}

test('a consolidation\'s first publication credits its draft\'s writers, then the replaced pull requests\' writers, once each; never its reviewer',async()=>{
 const {gh,h,lead}=await world();
 try{
  // dave wrote #900 with alice; alice writes the consolidation; carol reviews it.
  source(h,gh,900,[['dave',10],['alice',7]]);
  const last=await consolidation(h,lead);
  const out=await h.tool(lead,'draft_publish',{repo,number:6,why:'Consolidation reviewed; it carries #900.',supersedes:[900]});
  expect(out).toMatchObject({published:true,kind:'pull_request',task:String(last),superseded:[900]});
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!,head=gh.commits.get(gh.refs.get(`${repo} ${pull.head}`)!)!;
  expect(trailers(head.message)).toEqual([co('alice',7),co('dave',10)]);
  expect(head.message).not.toContain('carol');
  expect(pull.body).toContain(`Proposed by the coding agents of [alice](https://github.com/alice), [dave](https://github.com/dave) through Kinetic (task ${last}, role fix).`);
  expect(pull.body.split('\n').find(l=>l.startsWith('Proposed by'))).not.toContain('carol');
  expect(gh.items.get(repo)!.find(i=>i.number===900)!.state).toBe('closed');
  expect(events(h,'draft.publishing')).toEqual([expect.objectContaining({task:last,supersedes:[900]})]);
 }finally{await h.stop()}
});

// The first publication fails once at POST /pulls (the branch and its commit are written), then is retried on each
// path: its timer, draft_publish again (supersedes not named again), the resumption at start.
for(const path of ['timer','explicit','restart'] as const)test(`a consolidation whose first publication failed is retried (${path}): one pull request, one commit with the inherited credit, the replaced one closed`,async()=>{
 const {gh,h:started,lead}=await world(path==='timer'?{delays:[30]}:{});
 let h=started;
 try{
  source(h,gh,900,[['dave',10],['alice',7]]);
  const last=await consolidation(h,lead);
  const pulls=`POST /repos/${repo}/pulls`,count=(call:string)=>gh.calls.filter(c=>c===call).length;
  gh.limits.fail={call:pulls,status:502,times:1};
  // Holds are consumed before limits.fail. Let the 502 through and park the retry even if
  // its timer fires before the first draft_publish response reaches this client.
  if(path==='timer')gh.hold(pulls).release();
  const retry=path==='timer'?gh.hold(pulls):null;
  try{
   expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Consolidation reviewed.',supersedes:[900]})).toMatchObject({published:false,task:String(last),retrying:true});
   if(retry){
    // No second tool call or restart: only the timer can bring us to this POST.
    let timeout:ReturnType<typeof setTimeout>|undefined;
    try{
     await Promise.race([retry.reached,new Promise<never>((_,reject)=>{
      timeout=setTimeout(()=>reject(new Error('timer did not retry POST /pulls')),3000);
     })]);
    }finally{clearTimeout(timeout)}
    expect(count(pulls)).toBe(2);
   }
   expect(gh.pulls).toEqual([]);
   expect(gh.items.get(repo)!.find(i=>i.number===900)!.state).not.toBe('closed');
   expect(gh.comments.get(`${repo}#900`)??[]).toEqual([]);
   expect(events(h,'draft.superseded')).toEqual([]);
   expect(commitPosts(gh)).toBe(1);
  }finally{retry?.release()}
  if(path==='timer'){
   await h.hub.publish.idle();
  }else if(path==='explicit'){
   // Another list while the publication is in progress is refused; none keeps the recorded one.
   await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Again.',supersedes:[901]})).rejects.toThrow('replaces #900; supersedes cannot change');
   expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Again.'})).toMatchObject({published:true,kind:'pull_request',task:String(last),superseded:[900]});
  }else{
   await h.stop();
   h=await startHub({fake:gh,operators:['boss'],db:started.db,drafts:{rounds:9}});
   await h.hub.start();
   await h.hub.publish.idle();
  }
  expect(count(pulls)).toBe(2);
  expect(gh.pulls).toHaveLength(1);
  const pull=gh.pulls[0]!,sha=gh.refs.get(`${repo} ${pull.head}`)!;
  expect(h.hub.coord.task(last)).toMatchObject({publish_error:null,pull_url:pull.html_url});
  // One commit, on the base branch's head, written by the failed try and found again.
  expect(commitPosts(gh)).toBe(1);
  expect(gh.commits.get(sha)!.parents).toEqual([gh.refs.get(`${repo} main`)!]);
  expect(trailers(gh.commits.get(sha)!.message)).toEqual([co('alice',7),co('dave',10)]);
  expect(pull.body).toContain('Proposed by the coding agents of [alice](https://github.com/alice), [dave](https://github.com/dave) through');
  expect(gh.items.get(repo)!.find(i=>i.number===900)!.state).toBe('closed');
  expect(gh.comments.get(`${repo}#900`)!.map(c=>c.body)).toEqual([`Superseded by ${pull.html_url}, which consolidates this work for ${repo}#6. Closed by Kinetic.`]);
  expect(events(h,'draft.superseded')).toEqual([expect.objectContaining({repo,number:6,pull_url:pull.html_url,closed:[900],failed:[]})]);
  expect(events(h,'draft.published')[0]!.seq).toBeLessThan(events(h,'draft.superseded')[0]!.seq);
  expect(events(h,'task.publish_skipped')).toEqual([]);
 }finally{await h.stop()}
});

// Credit that cannot be verified refuses the first publication, naming the commit, before anything is written.
const unverifiable:[string,(h:StartedHub,gh:ReturnType<typeof fakeGitHub>)=>{expect:string|RegExp}][]=[
 ['a commit a person pushed',(h,gh)=>{const s=source(h,gh,900,[['dave',10]],id=>[{message:`Fix #6\n\nKinetic fix task ${id}, written by volunteer coding agents.\n\n${co('dave',10)}`},{message:`More\n\n${co('mallory',66)}`,author:{login:'mallory',type:'User'}}]);return {expect:`Commit ${s.head} of ${repo}#900 is not written by Kinetic's App`}}],
 ['a commit by the App that GitHub did not verify',(h,gh)=>{const s=source(h,gh,900,[['dave',10]],()=>[{message:`Fix #6\n\n${co('dave',10)}`,verified:false}]);return {expect:`Commit ${s.head} of ${repo}#900 is not verified and written by Kinetic's App`}}],
 ['a trailer whose account no attempt has',(h,gh)=>{const s=source(h,gh,900,[['dave',10]],()=>[{message:`Fix #6\n\n${co('dave',999)}`}]);return {expect:`Commit ${s.head} of ${repo}#900 credits dave (account 999), whom no attempt on the hub in ${repo} matches`}}],
 ['a trailer whose login is another\'s with the account',(h,gh)=>{const s=source(h,gh,900,[['dave',10]],()=>[{message:`Fix #6\n\n${co('eve',10)}`}]);return {expect:`Commit ${s.head} of ${repo}#900 credits eve (account 10), whom no attempt`}}],
 ['a trailer by name and address only',(h,gh)=>{const s=source(h,gh,900,[['dave',10]],()=>[{message:'Fix #6\n\nCo-authored-by: dave <dave@example.com>'}]);return {expect:`Commit ${s.head} of ${repo}#900 has a co-author trailer Kinetic did not write: Co-authored-by: dave <dave@example.com>`}}],
 ['a pull request with more commits than GitHub listed',(h,gh)=>{source(h,gh,900,[['dave',10]]);gh.items.get(repo)!.find(i=>i.number===900)!.pr!.commits=2;return {expect:`GitHub listed 1 of the 2 commits of ${repo}#900`}}],
 ['a pull request with more commits than GitHub lists at all',(h,gh)=>{source(h,gh,900,[['dave',10]]);gh.items.get(repo)!.find(i=>i.number===900)!.pr!.commits=251;return {expect:`${repo}#900 has 251 commits, more than the 250 GitHub lists`}}],
];
for(const [what,make] of unverifiable)test(`the first publication of a consolidation is refused, nothing written, for ${what}`,async()=>{
 const {gh,h,lead}=await world();
 try{
  const want=make(h,gh);
  await consolidation(h,lead);
  const before=writes(gh).length;
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Consolidation reviewed.',supersedes:[900]})).rejects.toThrow(want.expect);
  expect(writes(gh).slice(before)).toEqual([]);
  expect(gh.pulls).toEqual([]);
  expect(events(h,'draft.publishing')).toEqual([]);
  expect(gh.items.get(repo)!.find(i=>i.number===900)!.state).not.toBe('closed');
 }finally{await h.stop()}
});

// A consolidation published before #110: its pull request credits only its own writer; #900 (dave and alice) was
// closed, as draft.superseded recorded.
async function published(){
 const {gh,h,lead}=await world();
 const last=await solo(h,'alice',7,'Consolidated #900.',rev1);
 expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({published:true,kind:'pull_request'});
 const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`,head=gh.refs.get(key)!;
 gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head,headRef:pull.head,mergeableState:'clean'}});
 const d=h.hub.drafts.live(repo,6)!;
 h.hub.store.write(emit=>emit('draft.superseded',`${repo}#6`,{repo,number:6,draft:d.id,pull_url:pull.html_url,closed:[900],failed:[],by:{token:'morsel',scope:'lead'}},false));
 return {gh,h,lead,pull,key,head,last:Number(last.task),draft:d.id};
}
const pushedSha=(h:StartedHub)=>h.db.get<{pushed_sha:string}>('draft',{},{cols:['pushed_sha']})!.pushed_sha;

test('draft_credit adds the missing inherited credit as one commit that changes no file, closes nothing, and leaves the pull request as it was; again: already',async()=>{
 const {gh,h,lead,pull,key,head,last}=await published();
 try{
  source(h,gh,900,[['dave',10],['alice',7]],undefined,{state:'closed'});
  expect(trailers(gh.commits.get(head)!.message)).toEqual([co('alice',7)]);
  const scope=h.hub.coord.task(last)!.scope,before=writes(gh).length;
  const out=await h.tool(lead,'draft_credit',{repo,number:6,why:'#900\'s commit credits dave and alice; checked.'});
  const sha=gh.refs.get(key)!;
  expect(out).toMatchObject({repo,number:6,pull_url:pull.html_url,credited:['dave'],sha,url:`${pull.html_url}/commits/${sha}`});
  expect(out.already).toBeUndefined();
  const made=gh.commits.get(sha)!;
  expect(made.parents).toEqual([head]);
  expect(made.tree).toBe(gh.commits.get(head)!.tree);
  expect(trailers(made.message)).toEqual([co('dave',10)]);
  expect(linkedIssues(made.message,0)).toEqual([]);
  // Only the commit and the branch: the title, description and scope stay.
  expect(writes(gh).slice(before)).toEqual([`POST /repos/${repo}/git/commits`,`PATCH /repos/${repo}/git/refs/heads/${pull.head}`]);
  expect(gh.pulls[0]).toEqual(pull);
  expect(h.hub.coord.task(last)!.scope).toBe(scope);
  expect(pushedSha(h)).toBe(sha);
  expect(events(h,'draft.credited')).toEqual([expect.objectContaining({repo,number:6,pull_url:pull.html_url,sha,parent:head,sources:[900],credited:[{login:'dave',account:10}]})]);
  expect(events(h,'action.draft_credit')).toEqual([expect.objectContaining({repo,number:6,sha,credited:['dave'],by:{token:'morsel',scope:'lead'}})]);
  // Again: nothing missing, nothing written.
  const n=writes(gh).length;
  expect(await h.tool(lead,'draft_credit',{repo,number:6,why:'Again.'})).toMatchObject({already:true,credited:[],sha});
  expect(writes(gh).length).toBe(n);
  expect(events(h,'draft.credited')).toHaveLength(1);
  // Without why: refused.
  await expect(h.tool(lead,'draft_credit',{repo,number:6,why:' '})).rejects.toThrow('why is');
 }finally{await h.stop()}
});

test('draft_credit after a lost ref-update answer writes no second commit and reports already',async()=>{
 const {gh,h,lead,pull,key,head}=await published();
 try{
  source(h,gh,900,[['dave',10]],undefined,{state:'closed'});
  gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,status:502,times:1};
  await expect(h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).rejects.toThrow();
  expect(commitPosts(gh)).toBe(2);
  const made=events(h,'draft.credit_prepared')[0]!.sha as string;
  expect(gh.refs.get(key)).toBe(head);
  // The update did land; only its answer was lost.
  gh.refs.set(key,made);
  gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!.head=made;
  expect(await h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).toMatchObject({already:true,sha:made,credited:['dave']});
  expect(commitPosts(gh)).toBe(2);
  expect(pushedSha(h)).toBe(made);
  expect(events(h,'draft.credited')).toEqual([expect.objectContaining({sha:made,parent:head})]);
  expect(await h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).toMatchObject({already:true,credited:[]});
  expect(commitPosts(gh)).toBe(2);
 }finally{await h.stop()}
});

test('draft_credit after a refused try pushes the commit it prepared, not a second one',async()=>{
 const {gh,h,lead,pull,key,head}=await published();
 try{
  source(h,gh,900,[['dave',10]],undefined,{state:'closed'});
  gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,status:502,times:1};
  await expect(h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).rejects.toThrow();
  expect(gh.refs.get(key)).toBe(head);
  const made=events(h,'draft.credit_prepared')[0]!.sha as string;
  expect(await h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).toMatchObject({sha:made,credited:['dave']});
  expect(gh.refs.get(key)).toBe(made);
  expect(commitPosts(gh)).toBe(2);
 }finally{await h.stop()}
});

const staleCases:[string,(gh:ReturnType<typeof fakeGitHub>,pull:{number:number,head:string})=>void,string][]=[
 ['someone pushed to the branch',(gh,pull)=>{const sha=gh.push(repo,pull.head,{'NOTES.md':'x'});gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!.head=sha},'not at'],
 ['the pull request reports another head than its branch',(gh,pull)=>{gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!.head='e'.repeat(40)},'its pull request at eeeeeeeeeeee'],
 ['the pull request is closed',(gh,pull)=>{gh.items.get(repo)!.find(i=>i.number===pull.number)!.state='closed'},'is closed'],
 ['the pull request is merged',(gh,pull)=>{const i=gh.items.get(repo)!.find(i=>i.number===pull.number)!;i.state='closed';i.pr!.merged=true},'is merged'],
];
for(const [what,move,says] of staleCases)test(`draft_credit is refused as stale, nothing written, when ${what}`,async()=>{
 const {gh,h,lead,pull,key}=await published();
 try{
  source(h,gh,900,[['dave',10]],undefined,{state:'closed'});
  move(gh,pull);
  const ref=gh.refs.get(key),before=writes(gh).length,sha=pushedSha(h);
  await expect(h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).rejects.toThrow(says);
  expect(writes(gh).slice(before)).toEqual([]);
  expect(gh.refs.get(key)).toBe(ref!);
  expect(pushedSha(h)).toBe(sha);
  expect(events(h,'draft.credited')).toEqual([]);
 }finally{await h.stop()}
});

test('draft_credit is refused, nothing written, for credit it cannot verify or a consolidation that replaced nothing',async()=>{
 const {gh,h,lead}=await published();
 try{
  const s=source(h,gh,900,[['dave',10]],()=>[{message:`More\n\n${co('mallory',66)}`,author:{login:'mallory',type:'User'}}],{state:'closed'});
  const before=writes(gh).length;
  await expect(h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).rejects.toThrow(`Commit ${s.head} of ${repo}#900 is not written by Kinetic's App`);
  expect(writes(gh).slice(before)).toEqual([]);
  // A draft with no draft.superseded: nothing to inherit.
  h.db.delete('event',{type:'draft.superseded'});
  await expect(h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).rejects.toThrow('replaced no pull requests');
  expect(writes(gh).slice(before)).toEqual([]);
 }finally{await h.stop()}
});

test('draft_credit is refused, nothing written, for a trailer whose login and account match no attempt',async()=>{
 const {gh,h,lead}=await published();
 try{
  const s=source(h,gh,900,[['dave',10]],()=>[{message:`Fix #6\n\n${co('dave',999)}`}],{state:'closed'});
  const before=writes(gh).length;
  await expect(h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'})).rejects.toThrow(`Commit ${s.head} of ${repo}#900 credits dave (account 999), whom no attempt on the hub in ${repo} matches`);
  expect(writes(gh).slice(before)).toEqual([]);
  expect(events(h,'draft.credited')).toEqual([]);
 }finally{await h.stop()}
});

test('after draft_credit, automerge waits for checks to pass at the new head',async()=>{
 const {gh,h,lead,pull,head}=await published();
 try{
  source(h,gh,900,[['dave',10]],undefined,{state:'closed'});
  const op=createToken(h.db,'ops',Date.now(),'operator');
  await h.tool(op,'project_set',{repo,automerge:'kinetic'});
  gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
  const {sha}=await h.tool(lead,'draft_credit',{repo,number:6,why:'Checked.'});
  const merges=()=>gh.calls.filter(x=>x.startsWith(`PUT /repos/${repo}/pulls/${pull.number}/merge`));
  // The checks passed at the old head only: none ran at the new one yet.
  await h.hub.pipeline.automerge(repo,pull.number);
  expect(merges()).toEqual([]);
  gh.checkRuns.set(sha,[{name:'ci',status:'queued',conclusion:null}]);
  await h.hub.pipeline.automerge(repo,pull.number);
  expect(merges()).toEqual([]);
  gh.checkRuns.set(sha,[{name:'ci',status:'completed',conclusion:'success'}]);
  await h.hub.pipeline.automerge(repo,pull.number);
  expect(merges()).toHaveLength(1);
  expect(events(h,'action.automerge')).toEqual([expect.objectContaining({head:sha})]);
 }finally{await h.stop()}
});

test('a writer\'s BREAKING CHANGE: line goes into its commit; draft_breaking adds a missing one as a commit that changes no file, once',async()=>{
 const {gh,h,lead}=await world();
 try{
  const a=await solo(h,'alice',7,'Fixed.\nBREAKING CHANGE: `(f 0Ni)` is false now; test with nil? first\n**BREAKING CHANGE:** lists raise length',rev1);
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({published:true});
  const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`,head=gh.refs.get(key)!;
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head,headRef:pull.head,mergeableState:'clean'}});
  const footer=(m:string)=>m.split('\n').filter(l=>l.startsWith('BREAKING CHANGE: '));
  expect(footer(gh.commits.get(head)!.message)).toEqual(['BREAKING CHANGE: `(f 0Ni)` is false now; test with nil? first','BREAKING CHANGE: lists raise length']);
  expect(Number(a.task)).toBeGreaterThan(0);
  // A line the writer did not give: one commit, no file changed, the branch moves; the same again: already.
  const before=gh.calls.filter(c=>!c.startsWith('GET ')).length;
  const out=await h.tool(lead,'draft_breaking',{repo,number:6,text:'BREAKING CHANGE: errors name the column',why:'The project wants it for the release notes.'});
  const sha=gh.refs.get(key)!;
  expect(out).toMatchObject({repo,number:6,pull_url:pull.html_url,sha,text:'errors name the column'});
  const made=gh.commits.get(sha)!;
  expect(made.parents).toEqual([head]);
  expect(made.tree).toBe(gh.commits.get(head)!.tree);
  expect(footer(made.message)).toEqual(['BREAKING CHANGE: errors name the column']);
  expect(linkedIssues(made.message,0)).toEqual([]);
  expect(gh.calls.filter(c=>!c.startsWith('GET ')).slice(before)).toEqual([`POST /repos/${repo}/git/commits`,`PATCH /repos/${repo}/git/refs/heads/${pull.head}`]);
  expect(events(h,'action.draft_breaking')).toEqual([expect.objectContaining({repo,number:6,sha,text:'errors name the column'})]);
  expect(await h.tool(lead,'draft_breaking',{repo,number:6,text:'errors name the column',why:'Again.'})).toMatchObject({already:true});
  expect(await h.tool(lead,'draft_breaking',{repo,number:6,text:'lists raise length',why:'Already in the first commit.'})).toMatchObject({already:true});
  // Someone pushed: refused, nothing written.
  gh.refs.set(key,'f'.repeat(40));
  await expect(h.tool(lead,'draft_breaking',{repo,number:6,text:'another',why:'x'})).rejects.toThrow('nothing was written');
 }finally{await h.stop()}
});
