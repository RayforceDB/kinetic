import {rayFooter} from './live-squash';
import {previewSquash,squashMessage} from './squash';
import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give as giveItem,startHub,type StartedHub} from './testing';
import {linkedIssues} from './prs';
import {readsOf,findingsOf} from './carried';

// #116: a consolidation the hub published without the pull requests it carries (no draft.superseded, as before #115)
// cannot use draft_credit, draft_consolidate or draft_publish supersedes. draft_credit_sources records the sources it
// carries at the heads the lead read, with the replacement's own head, all checked against GitHub, writing nothing
// there; draft_credit then adds their writers' credit once a review given since approved the published revision and
// every head is still as recorded: one commit that changes no file, once, also after a lost answer or a restart.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const trailers=(message:string)=>message.split('\n').filter(l=>l.startsWith('Co-authored-by: '));
const co=(login:string,id:number)=>`Co-authored-by: ${login} <${id}+${login}@users.noreply.github.com>`;
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.writes;
const commitPosts=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>c===`POST /repos/${repo}/git/commits`).length;
const state=(gh:ReturnType<typeof fakeGitHub>,n:number)=>gh.items.get(repo)!.find(i=>i.number===n)!.state??'open';
const pushedSha=(h:StartedHub)=>h.db.get<{pushed_sha:string}>('draft',{},{cols:['pushed_sha']})!.pushed_sha;
const options=(gh:ReturnType<typeof fakeGitHub>,db?:StartedHub['db'])=>({fake:gh,operators:['boss'],drafts:{rounds:9},...db?{db}:{}});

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
// A pull request of Kinetic's for issue 6, from a task whose attempts were by people: its commits as given (by default
// one, written by the App and verified, crediting the people).
function source(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,number:number,people:[string,number][],
 made?:(id:number)=>{message:string,author?:{login:string,type:string}|null,verified?:boolean}[],repoName=repo){
 const repo=repoName;
 const at=Date.now()-86_400_000;
 const id=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'fix',title:'older',state:'done',created_at:at,ended_at:at,output:'Fixed.',
  pull_url:`https://github.com/${repo}/pull/${number}`}).id;
 people.forEach(([login,account],i)=>h.db.insert('attempt',{task:id,n:i+1,node:'n',account,login,assigned_at:at,outcome:'done',entries:2}));
 const message=`Fix #6: older attempt\n\nKinetic fix task ${id}, written by volunteer coding agents.\n\n${people.map(([l,a])=>co(l,a)).join('\n')}`;
 return gh.kineticPull(repo,number,`kinetic/task-${id}`,made?made(id):[{message}],{title:'Fix #6: older attempt'});
}
// A push to an open pull request's branch (by the App, verified, crediting someone the hub knows): its head moves.
function move(gh:ReturnType<typeof fakeGitHub>,number:number,message:string){
 const i=gh.items.get(repo)!.find(x=>x.number===number)!,parent=i.pr!.head;
 const sha=new Bun.CryptoHasher('sha1').update(`moved ${number} ${parent} ${message}`).digest('hex');
 gh.commits.set(sha,{tree:gh.commits.get(parent)!.tree,parents:[parent],message,author:{login:'kinetic[bot]',type:'Bot',id:99},verified:true});
 gh.refs.set(`${repo} ${i.pr!.headRef}`,sha);
 i.pr!.head=sha;
 return sha;
}
// The case of RayforceDB/rayforce#3038: alice's consolidation of #900 (dave and alice) went out without supersedes, so
// its commit credits alice only and #900 stays open; nothing recorded what it replaced. carol's review of revision 1
// was given then, before any selection.
async function published(production=false,repoName=repo){
 const repo=repoName;
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:repo===ray?'dev':'main',files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({...options(gh),...production?{catalog:true,rules:true,autopublish:true}:{}});
 await h.hub.start();
 await giveItem(h,repo,6,'fix');
 const lead=createToken(h.db,'morsel',Date.now(),'brain'),op=createToken(h.db,'ops',Date.now(),'operator');
 const last=await solo(h,'alice',7,'Consolidated #900.'+(repo===ray?'\nBREAKING CHANGE: migrate vectors.':''),rev1);
 if(!production)await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Review revision 1.'});
 const early=await solo(h,'carol',9,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','');
 if(production)await settle(h);else expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({published:true,kind:'pull_request'});
 const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`,head=gh.refs.get(key)!;
 gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head,headRef:pull.head,mergeableState:'clean'}});
 if(repo===ray)gh.refs.set(`${repo} main`,gh.refs.get(`${repo} dev`)!); // kineticPull starts from main.
 const s900=source(h,gh,900,[['dave',10],['alice',7]],undefined,repo);
 return {repo,gh,h,lead,op,pull,key,head,s900,last:Number(last.task),early:Number(early.task)};
}
type World=Awaited<ReturnType<typeof published>>;
const record=(w:World,o:{head?:string,sources?:{number:number,head:string}[],who?:string,why?:string}={})=>
 w.h.tool(o.who??w.lead,'draft_credit_sources',{repo:w.repo,number:6,head:o.head??w.head,sources:o.sources??[{number:900,head:w.s900}],why:o.why??'Review 2216 checked #900\'s hunks in revision 1.'});
const credit=(w:World,why='The coverage review approved.')=>w.h.tool(w.lead,'draft_credit',{repo:w.repo,number:6,why});
// A review given now (after the record), told the sources, approving revision 1.
async function review(w:World){
 await w.h.tool(w.lead,'item_give',{repo:w.repo,number:6,role:'review',why:'Check the coverage of the recorded sources.'});
 return solo(w.h,'erin',11,`${events(w.h,'draft.credit_sources').at(-1).sources.map((s:{number:number,head:string})=>checked(s.number,s.head)).join('\n')}\nVERDICT: approve`,'');
}

test('#338: the status checks\' GraphQL reads are no writes; mutations, documents not known to only read and REST writes are',async()=>{
 const {gh,h,pull}=await published();
 try{
  const calls=gh.calls.length,before=writes(gh).length;
  for(const n of [900,pull.number])await h.hub.prs.check(repo,n);
  // At least: a check the hub runs by itself may read meanwhile.
  expect(gh.calls.slice(calls).filter(c=>c==='POST /graphql').length).toBeGreaterThanOrEqual(2);
  expect(writes(gh).slice(before)).toEqual([]);
  const post=(path:string,body:unknown)=>gh.fetch(`https://api.github.com${path}`,{method:'POST',body:JSON.stringify(body)});
  const thread={id:'T1',isResolved:false,isOutdated:false,path:null,line:null,comments:[]};
  gh.threads.set(`${repo}#900`,[thread]);
  const resolve='mutation($thread:ID!){resolveReviewThread(input:{threadId:$thread}){thread{id}}}',read='query Read{viewer{login}}';
  for(const body of [
   {query:resolve,variables:{thread:'T1'}},
   {query:`# query\n${resolve}`,variables:{thread:'T1'}},
   {query:`${read}\n${resolve}`,variables:{thread:'T1'}},
   {query:'fragment F on User{login}'},{query:'queryless'},{},
  ]){
   const at=writes(gh).length,all=gh.calls.length;
   await post('/graphql',body);
   expect(writes(gh).slice(at),JSON.stringify(body)).toEqual(['POST /graphql']);
   expect(gh.calls.slice(all)).toContain('POST /graphql');
  }
  expect(thread.isResolved).toBe(true);
  const at=writes(gh).length;
  await post(`/repos/${repo}/issues/6/labels`,{labels:['bug']});
  expect(writes(gh).slice(at)).toEqual([`POST /repos/${repo}/issues/6/labels`]);
  expect(gh.calls).toContain(`POST /repos/${repo}/issues/6/labels`);
 }finally{await h.stop()}
});

test('#116: a published consolidation without recorded sources cannot be repaired by draft_credit, draft_consolidate or draft_publish supersedes',async()=>{
 const w=await published();
 const {gh,h,lead,head}=w;
 try{
  expect(trailers(gh.commits.get(head)!.message)).toEqual([co('alice',7)]);
  const before=writes(gh).length;
  await expect(credit(w)).rejects.toThrow('replaced no pull requests (no draft.superseded)');
  await expect(h.tool(lead,'draft_consolidate',{repo,number:6,supersedes:[900],why:'It carries #900.'})).rejects.toThrow('a consolidation is marked before its first publication');
  await expect(h.tool(lead,'draft_publish',{repo,number:6,why:'Again.',supersedes:[900]})).rejects.toThrow('supersedes applies to a draft\'s first publication');
  expect(writes(gh).slice(before)).toEqual([]);
  expect(state(gh,900)).toBe('open');
 }finally{await h.stop()}
});

test('draft_credit_sources records the sources and heads, writes nothing to GitHub, closes nothing; draft_credit then waits for a review given since, and adds exactly the missing credit once',async()=>{
 const w=await published();
 const {gh,h,lead,pull,key,head,s900,last,early}=w;
 try{
  const before=writes(gh).length,publishing=events(h,'draft.publishing');
  const out=await record(w);
  expect(out).toMatchObject({repo,number:6,pull_url:pull.html_url,head,revision:1,sources:[{number:900,head:s900}],review_needed:true});
  // Nothing on GitHub, nothing closed, no publication record changed or added.
  expect(writes(gh).slice(before)).toEqual([]);
  expect(state(gh,900)).toBe('open');
  expect(events(h,'draft.superseded')).toEqual([]);
  expect(events(h,'draft.publishing')).toEqual(publishing);
  expect(events(h,'draft.credit_sources')).toEqual([expect.objectContaining({repo,number:6,pull_url:pull.html_url,head,revision:1,sources:[{number:900,head:s900}],by:{token:'morsel',scope:'lead'}})]);
  expect(events(h,'action.draft_credit_sources')).toEqual([expect.objectContaining({repo,number:6,head,sources:[{number:900,head:s900}]})]);
  const s=await h.tool(lead,'draft_status',{repo,number:6});
  expect(s.credit_sources).toMatchObject({sources:[{number:900,head:s900}],head,revision:1,credited:null});
  // The same selection again (an operator's): already, nothing recorded.
  expect(await record(w,{who:w.op,why:'Again.'})).toMatchObject({already:true});
  expect(events(h,'draft.credit_sources')).toHaveLength(1);
  // The approval given before the record does not count: refused, nothing written.
  expect(h.hub.coord.task(early)!.verdict).toBe('approve');
  await expect(credit(w)).rejects.toThrow('no review given since approved revision 1');
  expect(writes(gh).slice(before)).toEqual([]);
  // A review given since, told the sources and their heads, approves: the credit goes on.
  const ok=await review(w);
  expect(ok.instructions).toContain('## Credit sources (draft_credit_sources)');
  expect(ok.instructions).toContain(`- ${repo}#900 (https://github.com/${repo}/pull/900) at ${s900}`);
  expect(ok.instructions).toContain('focused review of coverage');
  const done=await credit(w);
  const sha=gh.refs.get(key)!;
  expect(done).toMatchObject({repo,number:6,pull_url:pull.html_url,credited:['dave'],sha});
  const made=gh.commits.get(sha)!;
  expect(made.parents).toEqual([head]);
  expect(made.tree).toBe(gh.commits.get(head)!.tree);
  expect(trailers(made.message)).toEqual([co('dave',10)]);
  expect(linkedIssues(made.message,0)).toEqual([]);
  // The earlier commit and its credit stay; only the commit and the branch were written.
  expect(trailers(gh.commits.get(made.parents[0]!)!.message)).toEqual([co('alice',7)]);
  expect(writes(gh).slice(before)).toEqual([`POST /repos/${repo}/git/commits`,`PATCH /repos/${repo}/git/refs/heads/${pull.head}`]);
  expect(gh.pulls[0]).toEqual(pull);
  expect(state(gh,900)).toBe('open');
  expect(events(h,'draft.superseded')).toEqual([]);
  expect(pushedSha(h)).toBe(sha);
  const rec=events(h,'draft.credit_sources')[0]!;
  expect(events(h,'draft.credited')).toEqual([expect.objectContaining({sha,parent:head,sources:[900],credited:[{login:'dave',account:10}],selection:rec.seq})]);
  expect(h.hub.coord.task(last)!.pull_url).toBe(pull.html_url);
  expect((await h.tool(lead,'draft_status',{repo,number:6})).credit_sources).toMatchObject({credited:sha});
  // Again: already, no second commit.
  const n=writes(gh).length;
  expect(await credit(w,'Again.')).toMatchObject({already:true,credited:[],sha});
  expect(writes(gh).length).toBe(n);
  expect(events(h,'draft.credited')).toHaveLength(1);
  // A different selection conflicts with the one credited; nothing recorded.
  const s901=source(h,gh,901,[['frank',12]]);
  await expect(record(w,{head:sha,sources:[{number:900,head:s900},{number:901,head:s901}]})).rejects.toThrow('a different selection (#900, #901) conflicts with it');
  expect(events(h,'draft.credit_sources')).toHaveLength(1);
  expect(writes(gh).length).toBe(n);
 }finally{await h.stop()}
});

// Each refusal of the record: nothing recorded, nothing written.
const refusals:[string,(w:World)=>Promise<unknown>,string][]=[
 ['the replacement head is not the one on GitHub',w=>record(w,{head:'a'.repeat(40)}),'as Kinetic last wrote it, not aaaaaaaaaaaa'],
 ['someone pushed to the replacement',w=>{const sha=w.gh.push(repo,w.pull.head,{'NOTES.md':'x'});w.gh.items.get(repo)!.find(i=>i.number===w.pull.number)!.pr!.head=sha;return record(w,{head:sha})},'as Kinetic last wrote it, not'],
 ['the replacement\'s branch is not its pull request\'s head',w=>{w.gh.items.get(repo)!.find(i=>i.number===w.pull.number)!.pr!.head='e'.repeat(40);return record(w)},'its pull request at eeeeeeeeeeee'],
 ['the replacement is closed',w=>{w.gh.items.get(repo)!.find(i=>i.number===w.pull.number)!.state='closed';return record(w)},'is closed: credit sources are recorded only for an open pull request'],
 ['a source head is not the one on GitHub',w=>record(w,{sources:[{number:900,head:'b'.repeat(40)}]}),`${repo}#900 is at`],
 ['a source moved after it was read',w=>{const old=w.s900;move(w.gh,900,`More\n\n${co('dave',10)}`);return record(w,{sources:[{number:900,head:old}]})},'on GitHub, not'],
 ['a source is not Kinetic\'s',w=>record(w,{sources:[{number:77,head:'c'.repeat(40)}]}),'#77 is not a pull request Kinetic opened'],
 ['a source is closed',w=>{w.gh.items.get(repo)!.find(i=>i.number===900)!.state='closed';return record(w)},`${repo}#900 is closed`],
 ['a source\'s credit cannot be verified',w=>{const s=source(w.h,w.gh,902,[['dave',10]],()=>[{message:`More\n\n${co('mallory',66)}`,author:{login:'mallory',type:'User'}}]);return record(w,{sources:[{number:902,head:s}]})},'#902 is not written by Kinetic\'s App'],
 ['a source credits someone no attempt matches',w=>{const s=source(w.h,w.gh,902,[['dave',10]],()=>[{message:`Fix #6\n\n${co('dave',999)}`}]);return record(w,{sources:[{number:902,head:s}]})},'credits dave (account 999), whom no attempt'],
 ['a source is the replacement itself',w=>record(w,{sources:[{number:w.pull.number,head:w.head}]}),'is the consolidation\'s own pull request'],
 ['the draft recorded what it replaced',w=>{const d=w.h.hub.drafts.live(repo,6)!;w.h.hub.store.write(emit=>emit('draft.superseded',`${repo}#6`,{repo,number:6,draft:d.id,pull_url:w.pull.html_url,closed:[],failed:[{number:900,error:'x'}],by:{}},false));return record(w)},'draft_credit uses those'],
 ['why is empty',w=>record(w,{why:' '}),'why is 1 to'],
 ['a head is abbreviated',w=>record(w,{head:w.head.slice(0,12)}),'head is the full 40-character'],
];
for(const [what,act,says] of refusals)test(`draft_credit_sources is refused, nothing recorded or written, when ${what}`,async()=>{
 const w=await published();
 try{
  const before=writes(w.gh).length;
  await expect(act(w)).rejects.toThrow(says);
  expect(writes(w.gh).slice(before)).toEqual([]);
  expect(events(w.h,'draft.credit_sources')).toEqual([]);
  expect(events(w.h,'action.draft_credit_sources')).toEqual([]);
  // Nothing closed or recorded as closed.
  expect(events(w.h,'draft.superseded').flatMap(e=>e.closed)).toEqual([]);
  expect(w.gh.calls.filter(c=>c.startsWith(`PATCH /repos/${repo}/pulls/`))).toEqual([]);
 }finally{await w.h.stop()}
});

test('draft_credit_sources on an unpublished draft is refused: draft_consolidate marks it',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub(options(gh));
 try{
  await h.hub.start();
  await giveItem(h,repo,6,'fix');
  const lead=createToken(h.db,'morsel',Date.now(),'brain');
  await solo(h,'alice',7,'Consolidated #900.',rev1);
  const s=source(h,gh,900,[['dave',10]]);
  await expect(h.tool(lead,'draft_credit_sources',{repo,number:6,head:'a'.repeat(40),sources:[{number:900,head:s}],why:'Early.'})).rejects.toThrow('is not published: an unpublished consolidation is marked with draft_consolidate');
  expect(events(h,'draft.credit_sources')).toEqual([]);
 }finally{await h.stop()}
});

// After the record and an approving review: a source or the replacement moved. draft_credit is refused as stale with
// nothing written; recorded again at the new heads, the earlier approval no longer counts.
const moves:[string,(w:World)=>{sources?:{number:number,head:string}[],head?:string},string][]=[
 ['a source moved',w=>({sources:[{number:900,head:move(w.gh,900,`More\n\n${co('dave',10)}`)}]}),`${repo}#900 moved since its credit sources were recorded`],
 ['the replacement moved',w=>{const sha=w.gh.push(repo,w.pull.head,{'NOTES.md':'x'});w.gh.items.get(repo)!.find(i=>i.number===w.pull.number)!.pr!.head=sha;return {head:sha}},'not at'],
];
for(const [what,act,says] of moves)test(`draft_credit on a recorded selection is refused as stale, nothing written, when ${what} since the record`,async()=>{
 const w=await published();
 const {gh,h,key}=w;
 try{
  await record(w);
  await review(w);
  const now=act(w);
  const ref=gh.refs.get(key),before=writes(gh).length,sha=pushedSha(h);
  await expect(credit(w)).rejects.toThrow(says);
  expect(writes(gh).slice(before)).toEqual([]);
  expect(gh.refs.get(key)).toBe(ref!);
  expect(pushedSha(h)).toBe(sha);
  expect(events(h,'draft.credited')).toEqual([]);
  if(now.sources){
   // Recorded again at the new head: a new record, and the review before it does not count.
   expect(await record(w,{sources:now.sources,why:'#900 has one more commit.'})).toMatchObject({sources:now.sources,was:[{number:900,head:w.s900}]});
   await expect(credit(w)).rejects.toThrow('no review given since approved revision 1');
   await review(w);
   expect(await credit(w)).toMatchObject({credited:['dave']});
   expect(commitPosts(gh)).toBe(2);
  }else{
   // Its own head is not where Kinetic last wrote it: recording at it is refused too.
   await expect(record(w,{head:now.head})).rejects.toThrow('as Kinetic last wrote it');
  }
 }finally{await h.stop()}
});

test('draft_credit on a recorded selection whose ref update answer was lost writes no second commit after a restart; a refused try pushes the commit it prepared',async()=>{
 for(const landed of [true,false]){
  const w=await published();
  let h=w.h;
  const {gh,pull,key,head}=w;
  try{
   await record(w);
   await review(w);
   gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,status:502,times:1};
   await expect(credit(w)).rejects.toThrow();
   const posts=commitPosts(gh),made=events(h,'draft.credit_prepared')[0]!.sha as string;
   expect(gh.refs.get(key)).toBe(head);
   expect(events(h,'draft.credited')).toEqual([]);
   if(landed){
    // The update did land; only its answer was lost.
    move(gh,900,co('alice',7));
    gh.refs.set(key,made);
    gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!.head=made;
   }
   await h.stop();
   h=await startHub(options(gh,w.h.db));
   await h.hub.start();
   const again=await h.tool(w.lead,'draft_credit',{repo,number:6,why:'Again after a restart.'});
   expect(again).toMatchObject({sha:made,credited:['dave'],...landed?{already:true}:{}});
   expect(gh.refs.get(key)).toBe(made);
   expect(commitPosts(gh)).toBe(posts);
   expect(gh.commits.get(made)!.parents).toEqual([head]);
   expect(trailers(gh.commits.get(made)!.message)).toEqual([co('dave',10)]);
   expect(events(h,'draft.credited')).toEqual([expect.objectContaining({sha:made,parent:head})]);
   // Run again: already, nothing written.
   const n=writes(gh).length;
   expect(await h.tool(w.lead,'draft_credit',{repo,number:6,why:'Once more.'})).toMatchObject({already:true,credited:[],sha:made});
   expect(writes(gh).length).toBe(n);
   expect(state(gh,900)).toBe('open');
  }finally{await h.stop()}
 }
});

async function settle(h:StartedHub){
 for(let i=0;i<6;i++){
  await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10);
 }
}

test('catalog: coverage changes do not fire a fix or replace the ordinary review; a new selection gets a fresh review',async()=>{
 const w=await published(true);
 const {h,gh,key,head,lead,early}=w;
 const status=()=>h.tool(lead,'draft_status',{repo,number:6});
 try{
  const before=await status(),n=writes(gh).length;
  await record(w);
  await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Check #900.'});
  const reject=await solo(h,'erin',11,'Missing #900.\nCHECKED: compared hunks\nVERDICT: changes','');
  await settle(h);
  expect(reject.instructions).toContain('focused review of coverage');
  expect(events(h,'draft.changes')).toEqual([]);
  expect(readsOf(h.db,repo,w.pull.number,head).map(r=>r.t.id)).toEqual([early]);
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  expect((await status()).rounds).toEqual(before.rounds);
  expect((await status()).verdicts).toEqual(before.verdicts);
  expect(gh.refs.get(key)).toBe(head);
  expect(writes(gh).length).toBe(n);
  await expect(credit(w)).rejects.toThrow('no review given since');
  w.s900=move(gh,900,`Corrected\n\n${co('dave',10)}`);
  await record(w);
  await expect(credit(w)).rejects.toThrow('no review given since');
  const fresh=await review(w);
  expect(fresh.instructions).toContain(w.s900);
  expect(await credit(w)).toMatchObject({credited:['dave']});
  expect((await status()).verdicts).toEqual(before.verdicts);
  const token=createToken(h.db,'lead2',Date.now(),'lead','morsel-ray');
  expect(await h.tool(token,'item_give',{repo,number:6,role:'review',why:'Ordinary review.'})).toMatchObject({already:{task:String(early)}});
 }finally{await h.stop()}
});

test('catalog: ordinary changes on an eligible revision still fire a fix',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({...options(gh),catalog:true,rules:true,autopublish:true});
 try{
  await h.hub.start();await giveItem(h,repo,6,'fix');
  await solo(h,'alice',7,'Fixed.',rev1);
  await solo(h,'carol',9,'Still broken.\nCHECKED: compared hunks\nVERDICT: changes','');
  await settle(h);
  expect(h.hub.coord.liveTasks(repo,6)).toMatchObject([{role:'fix',draft_rev:1,why:'rule draft-changes on draft.changes (revision 1)'}]);
 }finally{await h.stop()}
});

test('nothing missing completes the selection once without writing or leaving review mode pinned',async()=>{
 const w=await published();
 const {h,gh,head}=w;
 try{
  const pin={sources:[{number:901,head:source(h,gh,901,[['alice',7]])}]};
  const n=writes(gh).length;
  await record(w,pin);await review(w);
  for(let i=0;i<2;i++)expect(await credit(w)).toMatchObject({already:true,sha:head,credited:[]});
  expect(events(h,'draft.credited')).toHaveLength(1);
  expect(await record(w,pin)).toMatchObject({already:true});
  await expect(record(w,{sources:[{number:901,head:move(gh,901,co('alice',7))}]})).rejects.toThrow('conflict');
  expect(writes(gh).length).toBe(n);
 }finally{await h.stop()}
});

test('cannot record when the published revision is not the latest',async()=>{
 const w=await published();
 try{
  w.h.db.insert('draft_revision',{...w.h.db.get<any>('draft_revision',{n:1})!,n:2});
  await expect(record(w)).rejects.toThrow('not the latest');
  expect(events(w.h,'draft.credit_sources')).toEqual([]);
 }finally{await w.h.stop()}
});

test('#296: a review at work on the published draft revision is told of a retired role\'s findings, once',async()=>{
 const w=await published();
 const {gh,h,lead,pull}=w;
 try{
  await h.webhook('pull_request',gh.payload('opened',repo,pull.number));
  const c=await h.connect(h.pairNode({login:'erin',id:11}));
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  h.hub.coord.reopen(w.early);
  expect(await c.next('task.assign')).toMatchObject({task:String(w.early),kind:'issue',draft:{revision:1}});
  const id=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'old-check',title:'old',state:'done',created_at:1,ended_at:2,
   output:'Missing test.\nVERDICT: changes',verdict:'changes',draft:h.hub.drafts.live(repo,6)!.id,draft_rev:1}).id;
  for(let i=0;i<2;i++)expect(await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Its findings.'})).toMatchObject({task:String(w.early),opened:false});
  const got=[await c.next('room.message'),await c.next('room.message')];
  expect(got.map(m=>[m.task,m.attempt])).toEqual([[String(w.early),2],[String(w.early),2]]);
  expect(got[0].text).toContain(`### task ${id}: old`);
  expect(got[1].text).toContain(`DISPOSITION: ${id} addressed|obsolete|outstanding — why`);
  await Bun.sleep(30);
  expect(c.seen('room.message')).toEqual([]);
 }finally{await h.stop()}
});

test('coverage approval cannot dispose of a retired role’s carried finding, even after credit',async()=>{
 const w=await published();
 const {h,lead,pull}=w;
 try{
  const d=h.hub.drafts.live(repo,6)!;
  const id=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'old-check',title:'old',state:'done',created_at:1,ended_at:2,
   output:'Missing test.\nVERDICT: changes',verdict:'changes',draft:d.id,draft_rev:1}).id;
  const carried=()=>findingsOf(h.db,repo,readsOf(h.db,repo,pull.number,pushedSha(h)!)).carried;
  const before=carried();
  expect(before).toMatchObject([{task:String(id),to:'review'}]);
  await record(w);
  await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Coverage.'});
  const a=await solo(h,'erin',11,`${checked(900,w.s900)}\nDISPOSITION: ${id} addressed — tested.\nVERDICT: approve`,'');
  expect(a.instructions).not.toContain(`DISPOSITION: ${id}`);
  expect(events(h,'task.dispositions').at(-1).items).toMatchObject([{counts:false}]);
  expect(carried()).toEqual(before);
  await credit(w);
  expect(carried()).toEqual(before);
 }finally{await h.stop()}
});

const checked=(number:number,head:string)=>`CHECKED: #${number}@${head} carried: src/a.ts changes match revision 1`;

test('control: moving source during commit preparation blocks the ref update',async()=>{
 const w=await published();
 const {gh,h,key,head}=w;
 try{
  await record(w);await review(w);
  const pause=gh.hold(`POST /repos/${repo}/git/commits`);
  const pending=credit(w);
  await pause.reached;
  move(gh,900,co('alice',7));pause.release();
  await expect(pending).rejects.toThrow('#900 moved');
  expect(gh.refs.get(key)).toBe(head);
  expect(events(h,'draft.credited')).toEqual([]);
 }finally{await h.stop()}
});

test('control: ordinary conflict waits for coverage and resumes even on rejection',async()=>{
 const w=await published(true);
 const {gh,h,pull,lead}=w;
 try{
  await record(w);
  await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Coverage.'});
  gh.push(repo,'main',{'OTHER.md':'theirs\n'});
  h.hub.store.write(emit=>emit('pr.status',`${repo}#${pull.number}`,{repo,number:pull.number,kinetic:true,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false));
  await settle(h);
  expect(events(h,'draft.conflict')).toHaveLength(1);
  expect(h.hub.coord.liveTasks(repo,6)).toMatchObject([{role:'review'}]);
  await solo(h,'erin',11,'Missing work.\nCHECKED: compared hunks\nVERDICT: changes','');
  await settle(h);
  expect(events(h,'draft.changes')).toEqual([]);
  expect(h.hub.coord.liveTasks(repo,6)).toMatchObject([{role:'fix',why:'rule draft-conflict on draft.conflict (revision 1)'}]);
 }finally{await h.stop()}
});

test('control: generic approval cannot authorize credit; lead can request explicit evidence for every pin',async()=>{
 const w=await published();
 const {gh,h,lead,s900}=w;
 try{
  const second=source(h,gh,901,[['alice',7]]);
  await record(w,{sources:[{number:900,head:s900},{number:901,head:second}]});
  const n=writes(gh).length;
  const token=createToken(h.db,'lead2',Date.now(),'lead','morsel-ray');
  for(const evidence of ['RAN: bun test 3 pass',checked(900,s900),checked(900,s900)+'\n'+checked(901,s900)]){
   await h.tool(token,'item_give',{repo,number:6,role:'review',why:'Coverage.'});
   const a=await solo(h,'erin',11,`${evidence}\nVERDICT: approve`,'');
   expect(h.hub.coord.task(Number(a.task))!.verdict).toBe('approve');
   await expect(credit(w)).rejects.toThrow('CHECKED:');
   expect(writes(gh).length).toBe(n);
  }
  await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Coverage.'});
  await solo(h,'erin',11,`${checked(900,s900)}\n${checked(901,second)}\nVERDICT: approve`,'');
  expect(await credit(w)).toMatchObject({credited:['dave']});
 }finally{await h.stop()}
});

for(const empty of [false,true])test(`source moved while reading replacement blocks ${empty?'empty completion':'prepared retry'}`,async()=>{
 const w=await published();
 const {gh,h,key,head,pull}=w;
 try{
  const number=empty?901:900;
  if(empty)await record(w,{sources:[{number,head:source(h,gh,number,[['alice',7]])}]});
  else await record(w);
  await review(w);
  if(!empty){
   gh.limits.fail={call:`PATCH /repos/${repo}/git/refs/heads/${pull.head}`,status:502,times:1};
   await expect(credit(w)).rejects.toThrow();
   expect(events(h,'draft.credit_prepared')).toHaveLength(1);
  }
  const n=writes(gh).length;
  const pause=gh.hold(`GET /repos/${repo}/pulls/${pull.number}/commits`);
  const pending=credit(w);
  await pause.reached;
  move(gh,number,co('alice',7));pause.release();
  await expect(pending).rejects.toThrow(`#${number} moved`);
  expect(gh.refs.get(key)).toBe(head);
  expect(events(h,'draft.credited')).toEqual([]);
  expect(writes(gh).length).toBe(n);
 }finally{await h.stop()}
});

test('control: a bare coverage approval counts as comment but permits a fresh review of the same selection',async()=>{
 const w=await published(true);
 const {h,gh,s900}=w;
 const token=createToken(h.db,'lead2',Date.now(),'lead','morsel-ray');
 const give=()=>h.tool(token,'item_give',{repo,number:6,role:'review',why:'Check #900.'});
 try{
  await record(w);
  const n=writes(gh).length;
  await give();
  const bare=await solo(h,'erin',11,'VERDICT: approve','');
  await settle(h);
  expect(h.hub.coord.task(Number(bare.task))!.verdict).toBe('comment');
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  await expect(credit(w)).rejects.toThrow('no review given since');
  expect(writes(gh).length).toBe(n);
  await give();
  expect(h.hub.coord.liveTasks(repo,6)).toMatchObject([{role:'review'}]);
  await give();
  expect(h.hub.coord.liveTasks(repo,6)).toHaveLength(1);
  const ok=await solo(h,'erin',11,`${checked(900,s900)}\nVERDICT: approve`,'');
  expect(ok.instructions).toContain(s900);
  expect(await give()).toMatchObject({already:{task:String(ok.task)}});
  expect(await credit(w)).toMatchObject({credited:['dave']});
 }finally{await h.stop()}
});

const ray='RayforceDB/rayforce';
for(const revise of [false,true])test(`Rayforce dev: ${revise?'revision after draft_credit':'draft_credit'} preserves the full squash footer`,async()=>{
 const w=await published(false,ray);
 const {repo,h,gh,lead,pull,key,head}=w;
 try{
  await record(w);
  await review(w);
  expect(await credit(w)).toMatchObject({credited:['dave']});
  const repaired=gh.refs.get(key)!;
  const history=[head,repaired];
  const people=[{login:'alice',account:7},{login:'dave',account:10}];
  if(revise){
   gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!.head=repaired;
   await giveItem(h,repo,6,'fix');
   await solo(h,'bob',8,'Docs too.',rev1+diff('README.md','# Project','# Project!'));
   await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Review revision 2.'});
   await solo(h,'carol',9,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','');
   expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({published:true,revision:2});
   history.push(gh.refs.get(key)!);
   people.push({login:'bob',account:8});
  }
  const messages=history.map(sha=>gh.commits.get(sha)!.message);
  previewSquash(h.hub.coord.task(w.last)!,{partial:false},pull.title,pull.body,messages,['migrate vectors.'],people);
  expect(trailers(messages.at(-1)!)).toHaveLength(people.length);
 }finally{await h.stop()}
});

const follow=[['revision'],['breaking'],['breaking','revision'],['revision','breaking']] as const;
for(const repair of ['legacy supersedes','selection',null] as const)for(const steps of follow)test(`Rayforce dev: ${repair??'no'} repair, then ${steps.join(' then ')}, keeps the full squash footer`,async()=>{
 const w=await published(false,ray);
 const {repo,h,gh,lead,pull,key,head}=w;
 try{
  const history=[head],people=[{login:'alice',account:7}],notes=['migrate vectors.'];
  const landed=()=>{const sha=gh.refs.get(key)!;gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!.head=sha;history.push(sha)};
  if(repair){
   if(repair==='selection'){await record(w);await review(w)}
   else{const d=h.hub.drafts.live(repo,6)!;h.hub.store.write(emit=>emit('draft.superseded',`${repo}#6`,{repo,number:6,draft:d.id,pull_url:pull.html_url,closed:[],failed:[{number:900,error:'x'}],by:{}},false))}
   expect(await credit(w)).toMatchObject({credited:['dave']});
   landed();
   people.push({login:'dave',account:10});
  }
  for(const step of steps){
   if(step==='revision'){
    await giveItem(h,repo,6,'fix');
    await solo(h,'bob',8,'Docs too.',rev1+diff('README.md','# Project','# Project!'));
    await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Review revision 2.'});
    await solo(h,'carol',9,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','');
    expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({published:true,revision:2});
    people.push({login:'bob',account:8});
   }else{
    expect(await h.tool(lead,'draft_breaking',{repo,number:6,text:'BREAKING CHANGE: errors name the column',why:'Release notes.'})).toMatchObject({text:'errors name the column'});
    expect(await h.tool(lead,'draft_breaking',{repo,number:6,text:'errors name the column',why:'Again.'})).toMatchObject({already:true});
    notes.push('errors name the column');
   }
   landed();
   const messages=history.map(sha=>gh.commits.get(sha)!.message);
   previewSquash(h.hub.coord.task(w.last)!,{partial:false},pull.title,pull.body,messages,notes,people);
   expect(trailers(messages.at(-1)!)).toHaveLength(people.length);
  }
 }finally{await h.stop()}
});

test('Rayforce dev: draft_breaking on a consolidation published with supersedes keeps the inherited credit',async()=>{
 const repo=ray,gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'dev',files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 gh.refs.set(`${repo} main`,gh.refs.get(`${repo} dev`)!);
 const h=await startHub(options(gh));
 await h.hub.start();
 try{
  await giveItem(h,repo,6,'fix');
  const lead=createToken(h.db,'morsel',Date.now(),'brain');
  source(h,gh,900,[['dave',10],['alice',7]],undefined,repo);
  const last=await solo(h,'alice',7,'Consolidated #900.\nBREAKING CHANGE: migrate vectors.',rev1);
  await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Review revision 1.'});
  await solo(h,'carol',9,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve','');
  expect(await h.tool(lead,'draft_publish',{repo,number:6,why:'Ready.',supersedes:[900]})).toMatchObject({published:true,superseded:[900]});
  const pull=gh.pulls[0]!,key=`${repo} ${pull.head}`,head=gh.refs.get(key)!;
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head,headRef:pull.head,mergeableState:'clean'}});
  await h.tool(lead,'draft_breaking',{repo,number:6,text:'errors name the column',why:'Release notes.'});
  const messages=[head,gh.refs.get(key)!].map(sha=>gh.commits.get(sha)!.message);
  previewSquash(h.hub.coord.task(Number(last.task))!,{partial:false},pull.title,pull.body,messages,['migrate vectors.','errors name the column'],[{login:'alice',account:7},{login:'dave',account:10}]);
  const pr=gh.items.get(repo)!.find(i=>i.number===pull.number)!.pr!;
  pr.head=gh.refs.get(key)!;
  const live=async()=>(await h.hub.prs.get(repo,pull.number,true)).blockers.filter(b=>b.kind.startsWith('squash-'));
  expect(await live()).toEqual([]);
  const parent=pr.head;
  pr.head='e'.repeat(40);
  gh.commits.set(pr.head,{...gh.commits.get(parent)!,parents:[parent],message:messages[1]!.replace(/^Co-authored-by: dave .*$/m,'')});
  expect(await live()).toMatchObject([{kind:'squash-credit',detail:expect.stringContaining('dave')}]);
 }finally{await h.stop()}
});

test('Rayforce dev: draft_breaking replaces a prepared commit without the footer',async()=>{
 const w=await published(false,ray);
 const {repo,h,gh,lead,pull,key,head}=w;
 try{
  const text='errors name the column',append=()=>h.tool(lead,'draft_breaking',{repo,number:6,text,why:'Release notes.'});
  const prepared="a".repeat(40),d=h.hub.drafts.live(repo,6)!;
  gh.commits.set(prepared,{...gh.commits.get(head)!,parents:[head],message:`Note\n\nBREAKING CHANGE: ${text}`});
  h.hub.store.write(emit=>emit("draft.breaking_prepared",`${repo}#6`,{draft:d.id,parent:head,text,sha:prepared},false));
  expect(gh.refs.get(key)).toBe(head);
  await append();
  const next=gh.refs.get(key)!;
  expect(next).not.toBe(prepared);
  previewSquash(h.hub.coord.task(w.last)!,{partial:false},pull.title,pull.body,[head,next].map(sha=>gh.commits.get(sha)!.message),['migrate vectors.',text],[{login:'alice',account:7}]);
 }finally{await h.stop()}
});

// #292: what the task must be told fits nowhere (assignment-sections.ts), and its brief stays as it is.
test('a coverage review that waits for lack of room for two sources still waits when given again, or cancelled and given again; recorded again with one and given again, it runs',async()=>{
 const w=await published();
 const {gh,h,lead,s900}=w;
 try{
  const s901=source(h,gh,901,[['erin',11]]);
  await record(w,{sources:[{number:900,head:s900},{number:901,head:s901}]});
  const instructions='b'.repeat(16_384);
  const give=async()=>Number((await h.tool(lead,'item_give',{repo,number:6,role:'review',why:'Coverage.',instructions})).task);
  const id=await give();
  // The longest role prompt with room for both sources, and a byte more.
  let n=32_200;do h.hub.coord.defineRole('review','p'.repeat(n--),undefined,repo);while(h.hub.coord.oversize(h.hub.coord.task(id)!,false));
  h.hub.coord.defineRole('review','p'.repeat(n+2),undefined,repo);
  const c=await h.connect(h.pairNode({login:'erin',id:11}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const waits=async(id:number)=>{await Bun.sleep(30);expect(h.hub.coord.task(id)).toMatchObject({state:'open',attempts:0});expect(c.seen('task.assign')).toEqual([])};
  await waits(id);
  const [row]=(await h.tool(lead,'lead_actions')).actions.filter((a:any)=>a.task===id);
  expect(row).toMatchObject({reason:'brief-too-large'});
  // The live task, as it was; a new one has the same recorded sources.
  expect(await give()).toBe(id);
  await waits(id);
  h.hub.coord.cancel(id,'Given again.');
  const other=await give();
  expect(other).toBeGreaterThan(id);
  await waits(other);
  // A task keeps the record it was opened with: recorded again, it is given again, with no cancellation.
  await record(w,{sources:[{number:900,head:s900}]});
  await waits(other);
  const last=await give(),a=await c.next('task.assign');
  expect(h.hub.coord.task(other)!.state).toBe('superseded');
  expect(a).toMatchObject({task:String(last),attempt:1});
  expect(a.instructions+a.role.prompt).toContain(`- ${repo}#900 (https://github.com/${repo}/pull/900) at ${s900}\n`);
  expect(a.instructions+a.role.prompt).not.toContain('#901');
 }finally{await h.stop()}
});

test('Rayforce dev: published retirement survives draft_credit, another revision and draft_breaking',async()=>{
 const w=await published(false,ray),{repo,h,gh,lead,pull,key,head}=w;
 try{
  const args={repo,number:6,why:'Checked migration scope.'};
  const revise=async(n:number,output:string)=>{
   await giveItem(h,repo,6,'fix');
   await solo(h,'bob',8,output,rev1+diff('README.md','# Project','# Project'+'!'.repeat(n)));
   await h.tool(lead,'item_give',{...args,role:'review'});
   await solo(h,'carol',9,'Sound.\nRAN: bun test\nVERDICT: approve','');
  };
  await revise(2,'Scoped.\nBREAKING CHANGE: migrate only typed vectors.\nBREAKING CHANGE: rename sep.');
  const st=await h.tool(lead,'draft_status',{repo,number:6});
  const pin=(revision:number)=>({revision,index:1,digest:st.revisions[revision-1].migration[0].digest});
  const fix={...args,revision:2,head,tree:gh.commits.get(head)!.tree,replaces:[{...pin(1),superseded_by:pin(2)}]};
  await expect(h.tool(lead,'draft_breaking',fix)).rejects.toThrow('latest revision');
  expect(await h.tool(lead,'draft_publish',args)).toMatchObject({published:true,revision:2});
  const current=()=>gh.commits.get(gh.refs.get(key)!)!;
  const pins=()=>({head:gh.refs.get(key)!,tree:current().tree});
  await h.tool(lead,'draft_breaking',{...args,text:'Update config.'});
  const success={name:'ci',status:'completed',conclusion:'success'};
  gh.checkRuns.set(pins().head,[success]);
  const manual='Co-authored-by: Pat Example <pat@example.org>';
  current().message+='\n'+manual;
  await h.tool(lead,'draft_breaking',{...fix,...pins()});
  const notes=['migrate only typed vectors.','rename sep.','Update config.'];
  const credits=[co('alice',7),co('bob',8),manual];
  const check=async()=>{
   const messages=[];
   for(let sha=pins().head;;){
    const commit=gh.commits.get(sha)!;
    messages.unshift(commit.message);
    if(sha===head)break;
    sha=commit.parents[0]!;
   }
   expect(rayFooter(squashMessage(pull.title,messages).message)).toMatchObject({notes,credits});
   expect(await h.hub.publish.mergeBlocker(repo,pull.number,pins().head,'dev')).toBeNull();
   const live=await h.hub.prs.get(repo,pull.number,true);
   expect(live.blockers.filter(b=>b.kind.startsWith('squash-'))).toEqual([]);
  };
  await check();
  const intact=current().message;
  current().message=intact.replace('\n'+manual,'');
  expect((await h.hub.prs.get(repo,pull.number,true)).blockers.map(b=>b.kind)).toContain('squash-credit');
  current().message=intact;
  await expect(h.tool(lead,'draft_breaking',{...fix,...pins(),replaces:[{...pin(2),superseded_by:pin(1)}]})).rejects.toThrow('retired');
  current().message=current().message.replace('Fixes #6.','~~~\nBREAKING CHANGE: migrate vectors.\n'+co('eve',12)+'\n~~~\n\nFixes #6.');
  await record(w,{head:pins().head});
  await review(w);
  expect(await credit(w)).toMatchObject({credited:['dave']});
  credits.splice(2,0,co('dave',10));
  await check();
  const blockers=async()=> (await h.hub.prs.get(repo,pull.number,true)).blockers.map(b=>b.kind);
  expect(await blockers()).toContain('checks-pending');
  gh.checkRuns.set(pins().head,[success]);
  expect(await blockers()).not.toContain('checks-pending');
  await revise(3,'Docs.');
  expect(await h.tool(lead,'draft_publish',args)).toMatchObject({published:true,revision:3});
  await check();
  await h.tool(lead,'draft_breaking',{...args,text:'Rename delimiter.'});
  notes.push('Rename delimiter.');
  await check();
 }finally{await h.stop()}
});

test('Rayforce dev: fenced credit cannot satisfy draft_credit',async()=>{
 const w=await published(false,ray),{gh,head,key,pull}=w;
 try{
  const source=gh.commits.get(w.s900)!;
  source.message+='\n\n~~~\n'+co('eve',12)+'\n~~~';
  const original=gh.commits.get(head)!;
  original.message=original.message.replace('Fixes #6.','~~~\n'+co('dave',10)+'\n~~~\n\nFixes #6.');
  const messages=[original.message];
  const joined=()=>rayFooter(squashMessage(pull.title,messages).message);
  expect(joined().credits).toEqual([co('alice',7)]);
  await record(w);
  await review(w);
  expect(await credit(w)).toMatchObject({credited:['dave']});
  messages.push(gh.commits.get(gh.refs.get(key)!)!.message);
  expect(joined()).toMatchObject({credits:[co('alice',7),co('dave',10)],notes:['migrate vectors.']});
 }finally{await w.h.stop()}
});
