import {expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {marker} from './publish';
import {fakeGitHub,give,startHub,type StartedHub,type Test} from './testing';

// In parts, beside each other: open-upgrade-publication-1.test.ts and on (testing.ts, part).
export default (test:Test)=>{
// An open draft an older hub had begun to publish, more than one revision of it (#272). Those hubs recorded no request to open a
// pull request, and made the newest revision's task the draft's without looking for what an earlier one had sent. This hub settles
// each of them before it takes or writes anything, whoever asks: draft_publish, task_republish, a start or its own publication. A
// draft never gets a second pull request, one not known holds everything back, and which of two stays is a person's to say.
// All on the fake GitHub.

const plain='octo/project',ray='RayforceDB/rayforce',user={id:42,login:'maintainer'},bot={id:99,login:'kinetic[bot]',type:'Bot'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;'),rev2=rev1+diff('README.md','# Project','# Project!'),rev3=rev1+diff('README.md','# Project','# Project?');
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(1)}};
const until=async(h:StartedHub,c:()=>boolean)=>{for(const end=Date.now()+10_000;!c()&&Date.now()<end;)await Bun.sleep(20);await settle(h);expect(c()).toBe(true)};
const ask=(p:Promise<unknown>)=>p.then(a=>({a:a as Record<string,any>,e:''}),(e:Error)=>({a:null,e:e.message}));
const exists={message:'Validation Failed',errors:[{resource:'PullRequest',code:'custom',message:'A pull request already exists for octo:kinetic/task.'}]};
// The hubs whose databases are opened. v1.11.25 kept neither the scope nor the message of a revision, a4fd11f both.
const olds=['v1.11.25','a4fd11f'] as const;
type Old=typeof olds[number];
// What GitHub does with a call: a status, accepted with its answer lost, not answered (accepted later, or never), refused for the App's
// permissions, or another body.
type Answer=number|'lost'|'unanswered'|'denied'|{body:unknown};
// Where GitHub refuses a try for the App's permissions, before its pull request is asked for (#335).
const gits=['blobs','trees','commits','refs'] as const;
type Git=typeof gits[number];
// What became of a revision's publication under the older hub: its request accepted with the answer lost, or not answered, or none,
// as that hub refused it itself, for its patch or its base, or GitHub failed for a while where its branch is made (502), or denied a write.
type Sent='lost'|'unanswered'|'patch'|'base'|'branch'|Git;
// settleMs: how long an unanswered request is waited for before the lead is told, and before a look that failed is made again. Long,
// so that no timer comes in between, unless a test needs the wait over. patch: revision 1's, instead of rev1. by: who had the older hub
// publish revision 1. again: what the older hub was asked for after that, each answered so.
type Options={old?:Old,repo?:string,first?:Sent,second?:Sent|null,settleMs?:number,autopublish?:boolean,sources?:number[],patch?:string,
 by?:'draft_publish'|'the hub itself',again?:['draft_publish'|'task_republish',Sent][]};

async function world(o:Options={}){
 const repo=o.repo??plain,base=repo===ray?'dev':'main',old=o.old??'v1.11.25',first=o.first??'lost',second=o.second===undefined?'base':o.second,gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:base,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.refs.set(`${repo} main`,gh.refs.get(`${repo} ${base}`)!);
 const items=gh.items.get(repo)!;
 items.push({number:6,title:'Crash on empty input',labels:[],user});
 const log:string[]=[],answers=new Map<string,Answer>(),always=new Map<string,Answer>(),opened:string[]=[],late=new Map<string,()=>Promise<unknown>>();
 let before:{call:string,run:()=>unknown}|null=null,flipped=false;
 const pulls=`/repos/${repo}/pulls`,list=`GET ${pulls}`,post=`POST ${pulls}`,url=(n:number)=>`https://github.com/${repo}/pull/${n}`;
 const send=async(input:string,init:RequestInit)=>{
  const r=await gh.fetch(input,init),p=gh.pulls.at(-1);
  if(init.method==='POST'&&new URL(input).pathname===pulls&&p&&!opened.includes(p.html_url)){
   opened.push(p.html_url);
   items.push({number:p.number,title:p.title,body:p.body,labels:[],user:bot,pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head,base,mergeableState:'clean'}});
  }
  return r;
 };
 const fetch=(async(input:string,init:RequestInit={})=>{
  const at=new URL(input),call=`${init.method??'GET'} ${at.pathname}`;
  log.push(call);
  if(before?.call===call){const b=before;before=null;await b.run()}
  const a=answers.get(call)??always.get(call);
  answers.delete(call);
  if(a==='lost'){await send(input,init);throw Error('connection reset')}
  if(a==='denied')return Response.json({message:'Resource not accessible by integration'},{status:403});
  if(a==='unanswered'){if(call===post)late.set(JSON.parse(String(init.body)).head,()=>send(input,init));throw Error('timed out')}
  if(typeof a==='object')return Response.json(a.body);
  if(a)return Response.json({message:'Server Error'},{status:a});
  if(call===list){
   const all=items.filter(i=>i.pr?.headRef===at.searchParams.get('head')?.split(':')[1]).map(i=>({number:i.number,title:i.title,body:i.body,user:i.user,state:i.state??'open',
    merged_at:i.pr!.merged?'2026-12-02T00:00:00Z':null,html_url:url(i.number),head:{ref:i.pr!.headRef,sha:i.pr!.head},base:{ref:i.pr!.base}}));
   return Response.json((flipped?all.reverse():all).slice(0,Number(at.searchParams.get('per_page')??30)));
  }
  const of=/\/commits\/([0-9a-f]{40})\/pulls$/.exec(at.pathname)?.[1];
  if(of)return Response.json(items.filter(i=>i.pr?.head===of&&(i.pr.merged||i.state!=='closed')).map(i=>({number:i.number,head:{ref:i.pr!.headRef,sha:of}})));
  if(call===post&&items.some(i=>i.pr?.headRef===JSON.parse(String(init.body)).head&&i.state!=='closed'))return Response.json(exists,{status:422});
  return send(input,init);
 }) as typeof globalThis.fetch;
 // The older hub's timers are never to fire: none looks for what it sent.
 const start=(db?:StartedHub['db'],autopublish=o.autopublish??false,delays:number[]=[])=>startHub({githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish,
  prStatus:{delayMs:0},publish:{delays,settleMs:o.settleMs??600_000},...db?{db}:{}});
 let h=await start(undefined,o.by==='the hub itself',[60_000]);
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),node=h.pairNode({login:'alice',id:7});
 const connect=async()=>{const c=await h.connect(node);await c.request('ready',{agents:1,projects:'all',drafts:true});return c};
 let c=await connect();
 const finish=async(output:string,patch='')=>{
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
  await settle(h);
  return Number(a.task);
 };
 for(const n of o.sources??[]){
  const at=Date.now()-86_400_000,id=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'fix',title:'older',state:'done',created_at:at,ended_at:at,output:'Fixed.',pull_url:url(n)}).id;
  h.db.insert('attempt',{task:id,n:1,node:'n',account:10,login:'dave',assigned_at:at,outcome:'done',entries:2});
  gh.kineticPull(repo,n,`kinetic/task-${id}`,[{message:'Fix #6: older\n\nCo-authored-by: dave <10+dave@users.noreply.github.com>'}]);
 }
 const broken=(patch:string)=>patch.replace('-export const a=1;','-export const a=0;');
 const publish=(supersedes?:number[])=>ask(h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.',...supersedes?{supersedes}:{}}));
 const arm=(sent:Sent)=>{
  if(sent==='branch')answers.set(`POST /repos/${repo}/git/refs`,502);
  else if((gits as readonly string[]).includes(sent))answers.set(`POST /repos/${repo}/git/${sent}`,'denied');
  else if(sent!=='patch'&&sent!=='base')answers.set(post,sent as Answer);
 };
 // The older hub's publication of the revision task t wrote.
 const older=async(t:number,sent:Sent,supersedes?:number[])=>{
  const ref=h.db.get<{ref:string}>('task',{id:t},{cols:['ref']})!.ref;
  if(sent==='base')h.db.update('task',{id:t},{ref:'main'});
  else arm(sent);
  const got=await publish(supersedes);
  expect(got.e).toBe('');
  expect(got.a).toMatchObject({published:false});
  if(sent==='base')h.db.update('task',{id:t},{ref});
 };
 const write=async(output:string,patch:string)=>{
  h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Correct it'});
  const t=await finish(output,patch);
  await finish(approve);
  return t;
 };
 await give(h,repo,6,'fix');
 const t1=await finish('Fixed.',first==='patch'?broken(rev1):o.patch??rev1);
 // Published by itself once approved.
 if(o.by==='the hub itself')arm(first);
 await finish(approve);
 if(o.by!=='the hub itself')await older(t1,first,o.sources);
 for(const [how,sent] of o.again??[]){
  if(how==='draft_publish'){await older(t1,sent);continue}
  arm(sent);
  expect((await ask(h.tool(lead,'task_republish',{task:String(t1)}))).a).toMatchObject({published:false});
 }
 let t2=0;
 if(second!==null){
  t2=await write('Docs too.',second==='patch'?broken(rev2):rev2);
  // An older hub looks for nothing revision 1 had sent.
  const seq=h.db.get<{seq:number}>('event',{type:'draft.publishing'},{cols:['seq']})!.seq;
  h.db.update('event',{seq},{type:'draft.publishing.hidden'});
  h.db.update('draft',{},{pull_task:null});
  await older(t2,second,o.sources);
  h.db.update('event',{seq},{type:'draft.publishing'});
 }
 for(const type of ['draft.publishing','task.republish'])for(const e of h.db.find<{seq:number,data:string}>('event',{type},{cols:['seq','data']}))
  h.db.update('event',{seq:e.seq},{data:JSON.stringify({...JSON.parse(e.data),sources:undefined,tracked:undefined})});
 for(const type of ['task.proposal_sent','task.proposal_refused'])h.db.delete('event',{type});
 if(old==='v1.11.25')h.db.update('draft_revision',{},{output:null,scope:null});
 await h.stop();
 // This hub on that database; not started yet, as what a start does is some tests' matter.
 h=await start(h.db);
 const branch=(t:number)=>`kinetic/task-${t}`,key=(t:number)=>`${repo} ${branch(t)}`;
 // always: what GitHub answers a call each time.
 const w={gh,log,answers,always,items,repo,base,lead,t1,t2,t3:0,post,list,opened,publish,url,branch,
  get h(){return h},
  begin:async()=>{await h.hub.start();await settle(h);c=await connect()},
  draft:()=>h.db.get<{id:number,state:string,pull_task:number|null,pull_url:string|null,published_rev:number|null,pushed_sha:string|null}>('draft',{})!,
  task:(id:number)=>h.hub.coord.task(id)!,
  writes:(n=0)=>log.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  posts:()=>log.filter(x=>x===post).length,
  hold:()=>h.tool(lead,'draft_hold',{repo,number:6,why:'Wait.'}),
  release:()=>h.tool(lead,'draft_release',{repo,number:6}),
  republish:(t:number)=>ask(h.tool(lead,'task_republish',{task:String(t)})),
  async third(){w.t3=await write('Better docs.',rev3)},
  head:(t:number)=>gh.refs.get(key(t)),
  // A person deletes a branch, or puts it back.
  drop(t:number){const sha=gh.refs.get(key(t))!;gh.refs.delete(key(t));return sha},
  put(t:number,sha:string){gh.refs.set(key(t),sha)},
  pull:(t:number)=>items.find(i=>i.pr?.headRef===branch(t)),
  // GitHub takes the request of t it never answered.
  accept:(t:number)=>late.get(branch(t))!(),
  before(call:string,run:()=>unknown){before={call,run}},
  flip(){flipped=!flipped},
  told:(about:string)=>events(h,'room.message').filter(e=>e.about===about),
  async restart(){await h.stop();h=await start(h.db);await h.hub.start();await settle(h)},
  closed:()=>items.filter(i=>i.state==='closed').map(i=>i.number),
 };
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Options={})=>test(`an open draft over an upgrade (#272): ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
},60_000);
const each=(name:string,f:(w:World)=>Promise<void>,o:Options={})=>{for(const old of olds)run(`${name} (${old})`,f,{...o,old})};

const published=(w:World)=>events(w.h,'draft.published').map(e=>({revision:e.revision,kind:e.kind}));
// One pull request, revision 1's, recorded first, with revision n of task t on it as one commit; another start writes nothing.
async function both(w:World,n:number,t:number){
 expect(w.posts()).toBe(1);
 expect(w.opened).toHaveLength(1);
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'},{revision:n,kind:'commit'}]);
 expect(w.draft()).toMatchObject({state:'published',pull_task:w.t1,pull_url:w.opened[0]!,published_rev:n,pushed_sha:w.head(w.t1)!});
 expect(w.task(w.t1).pull_url).toBe(w.opened[0]!);
 expect(w.task(t).pull_url).toBeNull();
 expect(w.gh.commits.get(w.head(w.t1)!)!.parents).toEqual([events(w.h,'draft.published')[0].sha]);
 expect(w.gh.fileAt(w.repo,w.branch(w.t1),'README.md')).toBe(n===3?'# Project?\n':'# Project!\n');
 for(const x of [w.t2,w.t3])if(x)expect(w.head(x)).toBeUndefined();
 const l=w.log.length;
 await w.restart();
 expect(w.writes(l)).toEqual([]);
 expect(w.told('publish-unsettled')).toEqual([]);
}
// Nothing was opened, moved, closed or recorded as published since n; at: the draft's task.
function untouched(w:World,n:number,at:number){
 expect(w.writes(n)).toEqual([]);
 expect(published(w)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_task:at,pull_url:null,published_rev:null});
 for(const t of [w.t1,w.t2,w.t3])if(t)expect(w.task(t).pull_url).toBeNull();
}
// The latest revision's own pull request, the only one.
function own(w:World,n:number,t:number){
 expect(w.opened).toHaveLength(1);
 expect(published(w)).toEqual([{revision:n,kind:'pull_request'}]);
 expect(w.draft()).toMatchObject({state:'published',pull_task:t,pull_url:w.opened[0]!,published_rev:n});
}

// ---- Revision 1 accepted with its answer lost, revision 2 refused by that hub itself ----

for(const second of ['patch','base'] as const)for(const started of [true,false])
each(`revision 3, revision 2 refused for its ${second}, goes on revision 1's pull request as one commit${started?'':', the pull request found by draft_publish'}`,async w=>{
 if(!started)w.answers.set(w.list,502);
 await w.begin();
 expect(published(w)).toEqual(started?[{revision:1,kind:'pull_request'}]:[]);
 await w.third();
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'commit',pull_url:w.opened[0]!});
 await both(w,3,w.t3);
},{second});

for(const started of [true,false])for(const how of ['draft_publish','task_republish'] as const)
each(`revision 2 published again by ${how}${started?'':' before a start looked'} opens no second pull request`,async w=>{
 if(started)await w.begin();
 const n=w.log.length;
 if(how==='task_republish'){
  expect((await w.republish(w.t2)).e).toContain('draft_publish');
  expect(w.writes(n)).toEqual([]);
  expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
 }
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 await both(w,2,w.t2);
});

each('a start alone records revision 1\'s pull request and writes nothing',async w=>{
 const n=w.log.length;
 for(let i=0;i<2;i++){
  if(i)await w.restart();else await w.begin();
  expect(w.writes(n)).toEqual([]);
  expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
  expect(w.draft()).toMatchObject({state:'published',pull_task:w.t1,pull_url:w.opened[0]!,pushed_sha:w.head(w.t1)!});
 }
});

each('a start of a hub that publishes by itself puts revision 2 on revision 1\'s pull request',async w=>{
 await w.begin();
 await both(w,2,w.t2);
},{autopublish:true});

each('requests at once, with the start, settle it once',async w=>{
 const all=await Promise.all([w.publish(),w.republish(w.t2),w.publish(),w.begin(),w.publish()]);
 expect(all.filter(x=>x&&x.a?.published)).not.toEqual([]);
 await both(w,2,w.t2);
});

// ---- Every earlier try refused by that hub itself ----

for(const [first,second] of [['patch','base'],['base','patch'],['base','base']] as const)
each(`both refused (${first}, ${second}): revision 3 opens its own at once, and GitHub is not asked about revision 1`,async w=>{
 await w.begin();
 await w.third();
 const n=w.log.length;
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'pull_request'});
 own(w,3,w.t3);
 expect(w.log.slice(n).filter(x=>x.includes(w.branch(w.t1)))).toEqual([]);
 for(const about of ['publish-unsettled','publish-unlooked'])expect(w.told(about)).toEqual([]);
 const l=w.log.length;
 await w.restart();
 expect(w.writes(l)).toEqual([]);
},{first,second});

// ---- One not known ----

// first, second; which is not known, and which has the pull request found.
const unknown=[['unanswered','base',1,0],['unanswered','lost',1,2],['lost','unanswered',2,1],['unanswered','unanswered',1,0]] as const;
for(const [first,second,not,has] of unknown)for(const third of [false,true])
each(`revision 1 ${first}, revision 2 ${second}: nothing is written or recorded for revision ${third?3:2} while revision ${not} is not known, over starts and requests`,async w=>{
 const n=w.log.length,left=[w.t1,w.t2][not-1]!;
 await w.begin();
 untouched(w,n,w.t2);
 if(third)await w.third();
 for(let i=0;i<3;i++){
  if(i)await w.restart();
  const all=await Promise.all([w.publish(),w.republish(w.t2),w.publish()]);
  for(const x of [all[0]!,all[2]!]){
   expect(x.a).toBeNull();
   expect(x.e).toContain(`revision ${not} (task ${left}, ${w.branch(left)})`);
   expect(x.e).toContain('Nothing was written');
   if(has)expect(x.e).toContain(`GitHub has ${w.opened[0]} of revision ${has}`);
  }
  expect(all[1]!.a?.published??false).toBe(false);
  untouched(w,n,w.t2);
 }
 // Told once for each that is not known, naming what was found; and that is kept once.
 const notes=w.told('publish-unsettled');
 expect(notes.map(e=>e.revision).sort()).toEqual(first==='unanswered'&&second==='unanswered'?[1,2]:[not]);
 for(const e of notes)expect(e).toMatchObject({mentions:['lead'],text:expect.stringContaining(has?`GitHub has ${w.opened[0]}`:'have an operator settle it')});
 expect(events(w.h,'draft.pull_seen').map(e=>({revision:e.revision,url:e.url,head:e.head,state:e.state}))).toEqual(has?[{revision:has,url:w.opened[0],head:w.head([w.t1,w.t2][has-1]!),state:'open'}]:[]);
 expect(events(w.h,'task.proposal_refused').filter(e=>e.settled)).toEqual([]);
},{first,second,settleMs:0});

run('a hub that publishes by itself writes nothing either while one is not known, and says its refusal once over its starts',async w=>{
 const n=w.log.length;
 await w.begin();
 await w.third();
 for(let i=0;i<3;i++)await w.restart();
 untouched(w,n,w.t2);
 expect(events(w.h,'action.autopublish')).toEqual([expect.objectContaining({published:false,unsettled:true,failure:'transient'})]);
 expect(events(w.h,'room.message').filter(e=>/could not publish/.test(String(e.text)))).toHaveLength(1);
 expect(w.told('publish-unsettled')).toHaveLength(1);
},{first:'unanswered',second:'base',autopublish:true,settleMs:0});

run('the wait of a request not known ends in one note to the lead, never in a second request',async w=>{
 const n=w.log.length;
 await w.begin();
 expect((await w.publish()).e).toContain('the hub looks again after ');
 expect(w.told('publish-unsettled')).toEqual([]);
 await until(w.h,()=>w.told('publish-unsettled').length>0);
 untouched(w,n,w.t2);
 await w.accept(w.t1);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
 expect(w.opened).toHaveLength(1);
},{first:'unanswered',settleMs:700});

// ---- A hold that clears while a try reads GitHub ----

// Revision 1's request got no clear answer, revision 2 failed for a while before it asked for one, and the draft is held. A try of
// revision 2, a start's or its timer's, sees the hold and settles nothing; then it reads the issue's timeline (stale), and the hold
// changes right there, before GitHub answers. during: run at call, once.
async function heldTry(w:World,by:'start'|'timer',during:()=>unknown,call=`GET /repos/${w.repo}/issues/6/timeline`){
 let ran=0;
 const arm=()=>w.before(call,async()=>{ran++;await during()});
 await w.hold();
 if(by==='start')arm();
 await w.begin();
 // What the timer runs, after a start that saw the hold all along.
 if(by==='timer'){
  expect(published(w)).toEqual([]);
  arm();
  await w.h.hub.publish.publish(w.t2,'auto');
  await settle(w.h);
 }
 expect(ran).toBe(1);
}
// Nothing written, by the try or by requests after it, while neither revision is known: an older hub's failure to make revision 2's
// branch does not say that no try of it asked. A person shows its commit to the hub (HUB.md, Left to a person), and that settles it.
async function refusedThenOne(w:World,n:number,sha2:string){
 for(let i=0;i<2;i++){
  if(i)await w.restart();
  untouched(w,n,w.t2);
  const got=await w.publish();
  expect(got.a).toBeNull();
  expect(got.e).toContain('Nothing was written');
  for(const [k,t] of [[1,w.t1],[2,w.t2]] as const)if(k===2||!w.opened.length)expect(got.e).toContain(`revision ${k} (task ${t}, ${w.branch(t)})`);
  if(w.opened.length)expect(got.e).toContain(`GitHub has ${w.opened[0]} of revision 1`);
  untouched(w,n,w.t2);
 }
 if(!w.opened.length)await w.accept(w.t1);
 w.put(w.t2,sha2);
 expect((await w.publish()).e).toContain(`revision 2 (task ${w.t2}, ${w.branch(w.t2)})`);
 untouched(w,n,w.t2);
 w.drop(w.t2);
 const sha=w.head(w.t1)!;
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit',pull_url:w.opened[0]!});
 expect(events(w.h,'draft.published')[0]).toMatchObject({revision:1,sha});
 expect(w.posts()).toBe(1);
 expect(w.opened).toHaveLength(1);
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'},{revision:2,kind:'commit'}]);
}
// The commit the older hub made for revision 2, on no branch.
const unborn=(w:World)=>[...w.gh.commits.keys()].at(-1)!;
for(const by of ['start','timer'] as const){
 for(const first of ['unanswered','lost'] as const)for(const [what,during] of [
  ['released',(w:World)=>w.release()],
  ['released and held again',async(w:World)=>{await w.release();await w.hold()}],
  ['held throughout',()=>{}],
 ] as const)each(`${what} while the ${by}'s try reads the timeline, revision 1 ${first}: nothing is written while it is not known, then there is one pull request`,async w=>{
  const n=w.log.length,sha2=unborn(w);
  await heldTry(w,by,()=>during(w));
  untouched(w,n,w.t2);
  if(what!=='released'){
   expect((await w.publish()).e).toContain('held by');
   await w.release();
   await settle(w.h);
  }
  await refusedThenOne(w,n,sha2);
  // Said once for each revision not known.
  expect(w.told('publish-unsettled').map(e=>e.revision).sort()).toEqual(first==='lost'?[2]:[1,2]);
 },{first,second:'branch',settleMs:0});
 // On Rayforce dev the older hub recorded revision 2's commit, so revision 1's pull request is the only one possible. Nothing found
 // it before the try under test. The timeline may name it by then: revision 2 is not skipped for it.
 for(const named of [false,true])for(const autopublish of [false,true])
 run(`released while the ${by}'s try reads the timeline${named?', which names revision 1\'s pull request':''}: that is recorded, and revision 2 goes on it${autopublish?' by itself':''}`,async w=>{
  const n=w.log.length;
  w.always.set(w.list,502);
  await heldTry(w,by,async()=>{
   w.always.delete(w.list);
   const i=w.pull(w.t1)!;
   if(named)w.gh.timelines.set(`${w.repo}#6`,[{event:'cross-referenced',source:{issue:{number:i.number,html_url:w.url(i.number),state:'open',body:`Fixes #6.\n\n${i.body}`,pull_request:{}}}}]);
   await w.release();
  });
  if(!autopublish){
   expect(w.writes(n)).toEqual([]);
   expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
   expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit',pull_url:w.opened[0]!});
  }
  await both(w,2,w.t2);
 },{repo:ray,second:'branch',settleMs:0,autopublish});
 // The hold clears a moment later, while the held try looks for what was left; or after it.
 for(const later of [false,true])
 run(`released ${later?'after':'while'} the ${by}'s held try ${later?'recorded':'looks for'} revision 1's pull request: revision 2 goes on it by itself`,async w=>{
  const n=w.log.length;
  w.always.set(w.list,502);
  await heldTry(w,by,()=>{
   w.always.delete(w.list);
   if(!later)w.before(w.list,()=>w.release());
  });
  if(later){
   expect(w.writes(n)).toEqual([]);
   expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
   await w.release();
   await settle(w.h);
  }
  await both(w,2,w.t2);
 },{repo:ray,second:'branch',settleMs:0,autopublish:true});
 // The same of a guarded retry (draft_publish after a denial) that its hub's stop cut off: held, it only looks.
 if(by==='timer')run('released while a held guarded retry looks for revision 1\'s pull request: revision 2 goes on it by itself',async w=>{
  w.always.set(w.list,502);
  w.h.db.update('task',{id:w.t2},{publish_error:'Trying again after: GitHub response 403'});
  await heldTry(w,by,()=>{w.always.delete(w.list);return w.release()},w.list);
  await both(w,2,w.t2);
 },{repo:ray,second:'branch',settleMs:0,autopublish:true});
 // Nothing in the way: the release goes on at once.
 run(`released while the ${by}'s try reads the timeline, revision 1 never sent: revision 2 opens its own pull request`,async w=>{
  await heldTry(w,by,()=>w.release());
  own(w,2,w.t2);
  expect(w.posts()).toBe(1);
  expect(w.task(w.t2).publish_error).toBeNull();
 },{first:'patch',second:'branch'});
 run(`closed while the ${by}'s held try reads the timeline: nothing is written`,async w=>{
  const n=w.log.length;
  await heldTry(w,by,async()=>{await w.release();w.h.db.update('draft',{},{state:'closed'})});
  expect(w.writes(n)).toEqual([]);
  expect(w.draft().state).toBe('closed');
 },{first:'unanswered',second:'branch',settleMs:0});
}

// ---- Settled since ----

each('revision 2 ruled out by its branch deleted: revision 3 goes on revision 1\'s pull request',async w=>{
 await w.begin();
 await w.third();
 expect((await w.publish()).e).toContain('not published yet');
 w.drop(w.t2);
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'commit',pull_url:w.url(1000)});
 expect(w.opened).toHaveLength(1);
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'},{revision:3,kind:'commit'}]);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.told('publish-unsettled')).toHaveLength(1);
},{second:'unanswered',settleMs:0});

run('the pull request of a revision after the one ruled out is taken too',async w=>{
 await w.begin();
 await w.third();
 expect((await w.publish()).e).toContain('not published yet');
 w.drop(w.t1);
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'commit'});
 expect(published(w)).toEqual([{revision:2,kind:'pull_request'},{revision:3,kind:'commit'}]);
 expect(w.draft()).toMatchObject({pull_task:w.t2,pull_url:w.opened[0]!});
},{first:'unanswered',second:'lost'});

for(const via of ['draft_publish','start'] as const)each(`a second pull request that appears is named with the first by the ${via}, and neither is closed`,async w=>{
 await w.begin();
 await w.third();
 await w.publish();
 await w.accept(w.t2);
 expect(w.opened).toHaveLength(2);
 const n=w.log.length;
 for(let i=0;i<2;i++){
  if(via==='start')await w.restart();
  const {e}=await w.publish();
  for(const [k,t] of [[1,w.t1],[2,w.t2]] as const)expect(e).toContain(`${w.opened[k-1]} (open) of revision ${k} (task ${t}, ${w.branch(t)})`);
  expect(e).toContain('The hub closes none of them');
  untouched(w,n,w.t2);
 }
 expect(w.closed()).toEqual([]);
 expect(w.told('publish-several')).toEqual([expect.objectContaining({mentions:['lead'],text:expect.stringContaining(`${w.opened[1]}`)})]);
 expect(events(w.h,'draft.pull_seen').map(e=>e.url)).toEqual([w.opened[0],w.opened[1]]);
 // A person closes one: the other is the draft's.
 w.pull(w.t1)!.state='closed';
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'commit',pull_url:w.opened[1]!});
 expect(published(w)).toEqual([{revision:2,kind:'pull_request'},{revision:3,kind:'commit'}]);
 expect(w.closed()).toEqual([w.pull(w.t1)!.number]);
},{second:'unanswered'});

run('two pull requests, one of them merged, are a person\'s to settle too',async w=>{
 await w.begin();
 const i=w.pull(w.t1)!;
 i.state='closed';i.pr!.merged=true;
 const n=w.log.length,{e}=await w.publish();
 expect(e).toContain(`${w.opened[0]} (merged) of revision 1`);
 expect(e).toContain(`${w.opened[1]} (open) of revision 2`);
 untouched(w,n,w.t2);
 // The other closed by a person: the merged one is recorded, and takes no revision.
 w.pull(w.t2)!.state='closed';
 await w.publish();
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'}]);
 expect(w.draft()).toMatchObject({pull_task:w.t1,pull_url:w.opened[0]!,published_rev:1});
 expect(w.writes(n)).toEqual([]);
},{second:'lost'});

// ---- Which commit is Kinetic's ----

// Another commit on the same base in place of the head of t's branch, or of its pull request too.
function replaced(w:World,t:number,sha:string,file='export const a=99;\n'){
 const at=w.gh.commits.get(w.head(t)!)!,parent=at.parents[0]!,was=w.gh.refs.get(`${w.repo} scratch`);
 w.gh.refs.set(`${w.repo} scratch`,parent);
 const made=w.gh.push(w.repo,'scratch',{'src/a.ts':file});
 if(was)w.gh.refs.set(`${w.repo} scratch`,was);else w.gh.refs.delete(`${w.repo} scratch`);
 w.gh.commits.set(sha,{...at,tree:w.gh.commits.get(made)!.tree});
 w.gh.refs.set(`${w.repo} ${w.branch(t)}`,sha);
 const i=w.pull(t);
 if(i)i.pr!.head=sha;
}
const other='e'.repeat(40);
each('a pull request whose head was replaced on the same base is not taken, nor moved',async w=>{
 replaced(w,w.t1,other);
 const n=w.log.length;
 await w.begin();
 await w.third();
 for(let i=0;i<2;i++){
  const {e}=await w.publish();
  expect(e).toContain(`GitHub has the pull request of revision 1 (task ${w.t1}, ${w.branch(w.t1)}), which Kinetic cannot take over`);
  expect(e).toContain(`is ${other.slice(0,12)}, not the reviewed patch on its base`);
  expect(e).not.toContain('reopen the issue');
  untouched(w,n,w.t2);
  await w.restart();
 }
 expect(w.head(w.t1)).toBe(other);
 expect(w.told('publish-unlooked')).toHaveLength(1);
});
run('one with a file more than the reviewed patch is not taken either',async w=>{
 const at=w.gh.commits.get(w.head(w.t1)!)!;
 w.gh.refs.set(`${w.repo} scratch`,w.head(w.t1)!);
 const more=w.gh.push(w.repo,'scratch',{'src/b.ts':'export const b=1;\n'});
 w.gh.commits.set(other,{...at,tree:w.gh.commits.get(more)!.tree});
 w.put(w.t1,other);w.pull(w.t1)!.pr!.head=other;
 const n=w.log.length;
 await w.begin();
 expect((await w.publish()).e).toContain('not the reviewed patch on its base');
 untouched(w,n,w.t2);
});
// Revision 1 alone, asked for again: by this hub, whose record says the commit, or after the upgrade.
for(const known of [true,false])for(const via of ['draft_publish','start'] as const)run(`revision 1 asked for again by the ${via} does not take a replaced head, its commit ${known?'recorded':'not recorded'}`,async w=>{
 if(known)w.h.db.insert('event',{ts:Date.now(),type:'task.proposal_sent',subject:String(w.t1),data:JSON.stringify({attempt:1,revision:1,sha:w.head(w.t1)}),public:0});
 replaced(w,w.t1,other);
 const n=w.log.length;
 if(via==='start')await w.begin();
 else expect((await w.publish()).a).toMatchObject({published:false,error:expect.stringContaining('someone replaced it')});
 untouched(w,n,w.t1);
 expect(w.head(w.t1)).toBe(other);
},{second:null});
run('a branch without a pull request whose commit was replaced gets none',async w=>{
 replaced(w,w.t1,other);
 const n=w.log.length;
 expect((await w.publish()).a).toMatchObject({published:false,error:expect.stringContaining('which an earlier try left')});
 untouched(w,n,w.t1);
},{first:'unanswered',second:null});

// ---- Whose pull request it is ----

const person={id:5,login:'carol',type:'User'};
// Someone's pull request from revision 1's branch, at the commit Kinetic sent.
const theirs=(w:World,o:{user?:unknown,base?:string,body?:string}={})=>{
 w.items.push({number:77,title:'Mine',body:o.body??'See #6.',labels:[],user:('user' in o?o.user:person) as typeof user,pr:{head:w.head(w.t1)!,headRef:w.branch(w.t1),base:o.base??'main',mergeableState:'clean'}});
 return w.items.at(-1)!;
};
const notOurs:[string,(w:World)=>Parameters<typeof theirs>[1],string][]=[
 ['a person opened into another branch',()=>({base:'release'}),'is into release, not main'],
 ['a person opened',()=>({}),"was not opened by Kinetic's App (kinetic[bot])"],
 ['a person opened with Kinetic\'s line',w=>({body:`Fixes #6.\n\n${marker(w.t1)}`}),"was not opened by Kinetic's App (kinetic[bot])"],
 ['another App opened',w=>({user:{...bot,login:'other[bot]'},body:marker(w.t1)}),"was not opened by Kinetic's App (kinetic[bot])"],
 ['GitHub names no author of',w=>({user:undefined,body:marker(w.t1)}),"was not opened by Kinetic's App (kinetic[bot])"],
 ['Kinetic\'s App opened, retargeted since',w=>({user:bot,base:'release',body:marker(w.t1)}),'is into release, not main'],
];
for(const [what,of,text] of notOurs)for(const second of ['base',null] as const)run(`the only pull request of revision 1's branch is one ${what}: ${second?'revision 2 is refused':'revision 1 asked for again is refused'}, and nothing is taken, opened or closed`,async w=>{
 theirs(w,of(w));
 const n=w.log.length,at=second?w.t2:w.t1;
 await w.begin();
 for(let i=0;i<2;i++){
  untouched(w,n,at);
  const got=await w.publish();
  expect(second?got.e:got.a?.error).toContain(text);
  expect((await w.republish(at)).a?.published??false).toBe(false);
  untouched(w,n,at);
  expect(w.closed()).toEqual([]);
  expect(events(w.h,'draft.superseded')).toEqual([]);
  await w.restart();
 }
 if(second)expect(w.told('publish-unlooked')).toEqual([expect.objectContaining({mentions:['lead'],text:expect.stringContaining(text)})]);
},{first:'unanswered',second,sources:[900]});

each('GitHub takes revision 1\'s request beside the one a person opened: Kinetic\'s is the draft\'s, theirs is left alone',async w=>{
 theirs(w,{base:'release'});
 await w.begin();
 await w.third();
 expect((await w.publish()).e).toContain('which Kinetic cannot take over');
 const mine=w.items.splice(w.items.findIndex(i=>i.number===77),1)[0]!;
 await w.accept(w.t1);
 w.items.push(mine);
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'commit',pull_url:w.opened[0]!});
 await both(w,3,w.t3);
 expect(w.closed()).toEqual([]);
},{first:'unanswered'});

run('a pull request of the App\'s whose description lost Kinetic\'s line is still its own',async w=>{
 w.pull(w.t1)!.body='Fixes #6, says who edited it.';
 await w.begin();
 await both(w,2,w.t2);
},{autopublish:true});

// What people opened from the branch by hand and closed says nothing of the hub's request while the branch is there.
each('a person\'s pull request closed again and the branch deleted leave nothing to wait for: revision 3 opens its own',async w=>{
 const i=theirs(w,{base:'release'});
 i.state='closed';i.pr!.updatedAt='2026-12-02T00:00:00Z';
 expect((await w.h.webhook('pull_request',w.gh.payload('closed',w.repo,77))).ok).toBe(true);
 const n=w.log.length;
 await w.begin();
 await w.third();
 expect((await w.publish()).e).toContain(`only pull requests of ${w.branch(w.t1)} that people opened and closed`);
 untouched(w,n,w.t2);
 w.drop(w.t1);
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'pull_request'});
 own(w,3,w.t3);
},{first:'unanswered'});
for(const [what,change] of Object.entries<(w:World,i:ReturnType<typeof theirs>)=>void>({
 'merged':(w,i)=>{i.pr!.merged=true},
 'with Kinetic\'s line':(w,i)=>{i.body=marker(w.t1)},
 'by another App':(w,i)=>{i.user={...bot,login:'other[bot]'}},
 'beside a branch put back meanwhile':w=>{
  const sha=w.drop(w.t1);
  w.before(`GET /repos/${w.repo}/commits/${sha}/pulls`,()=>w.put(w.t1,sha));
 },
}))run(`a pull request of revision 1's branch not Kinetic's, closed, ${what}, settles nothing with the branch gone`,async w=>{
 const i=theirs(w);
 await w.begin();
 i.state='closed';
 await w.publish();
 change(w,i);
 if(w.head(w.t1)&&!what.includes('put back'))w.drop(w.t1);
 const n=w.log.length;
 expect((await w.publish()).e).toContain('is not published');
 untouched(w,n,w.t2);
},{first:'unanswered'});

// ---- File modes ----

const exec='diff --git a/README.md b/README.md\nold mode 100644\nnew mode 100755\n',script='diff --git a/src/a.ts b/src/a.ts\nold mode 100644\nnew mode 100755\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n';
for(const [what,patch] of [['of a file it changes no more',rev1+exec],['of a file it does change',script]] as const)for(const kept of [true,false])
run(`a head that ${kept?'has':'lost'} the mode ${what} is ${kept?'':'not '}the reviewed patch`,async w=>{
 // Replaced on the same base by the same contents, without the modes.
 if(!kept)replaced(w,w.t1,other,'export const a=2;\n');
 const n=w.log.length;
 await w.begin();
 const got=await w.publish();
 if(kept){
  expect(got.a).toMatchObject({published:true,revision:2,kind:'commit',pull_url:w.opened[0]!});
  return;
 }
 expect(got.e).toContain(`is ${other.slice(0,12)}, not the reviewed patch on its base`);
 untouched(w,n,w.t2);
 expect(w.head(w.t1)).toBe(other);
},{patch});

// ---- GitHub that cannot be read ----

const unreadable:[string,(w:World)=>Answer][]=[
 ['answered 502',()=>502],
 ['a list with links to another repository',w=>({body:[{number:1000,html_url:w.opened[0]!.replace('github.com/','github.com/other-'),state:'open',merged_at:null,body:marker(w.t1),user:bot,head:{ref:w.branch(w.t1),sha:w.head(w.t1)},base:{ref:'main'}}]})],
];
for(const [what,of] of unreadable)for(const second of ['base','unanswered'] as const)run(`every look ${what}, revision 2 ${second}: the lead is told once over starts and requests, nothing is written, and it goes on once GitHub is read`,async w=>{
 const answer=of(w),n=w.log.length;
 w.always.set(w.list,answer);
 for(let i=0;i<3;i++){
  if(i)await w.restart();else await w.begin();
  expect((await w.publish()).e).toContain('not published yet');
  untouched(w,n,w.t2);
 }
 // Not asked over and over either.
 const looks=w.log.filter(x=>x===w.list).length;
 await Bun.sleep(300);
 expect(w.log.filter(x=>x===w.list).length).toBe(looks);
 expect(w.told('publish-unread').filter(e=>e.revision===1)).toEqual([expect.objectContaining({mentions:['lead'],text:expect.stringContaining(w.branch(w.t1))})]);
 expect(w.told('publish-unread').length).toBe(second==='base'?1:2);
 w.always.clear();
 if(second==='unanswered')w.drop(w.t2);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2});
 expect(w.opened).toHaveLength(1);
},{second,settleMs:0});

run('looks that fail are told after the wait, counted from the first over a restart, by the hub\'s own look',async w=>{
 w.always.set(w.list,502);
 await w.begin();
 expect((await w.publish()).e).toContain('not published yet');
 const first=events(w.h,'task.proposal_unread');
 await w.restart();
 expect(w.told('publish-unread')).toEqual([]);
 expect(events(w.h,'task.proposal_unread')).toEqual(first);
 await until(w.h,()=>w.told('publish-unread').length>0);
 expect(w.told('publish-unread')).toHaveLength(1);
},{settleMs:2500});

// The hub's own looks come in between too.
run('a look that fails now and then is not told: an answer between starts the wait over',async w=>{
 const n=w.log.length;
 for(let i=0;i<2;i++){
  w.answers.set(w.list,502);
  expect((await w.publish()).e).toContain('GitHub response 502');
  await Bun.sleep(350);
  if(!i)expect((await w.publish()).e).toContain('records do not show whether one was requested');
 }
 untouched(w,n,w.t2);
 expect(w.told('publish-unread')).toEqual([]);
 expect(events(w.h,'task.proposal_unread').map(e=>e.answered===true).slice(0,3)).toEqual([false,true,false]);
},{first:'unanswered',settleMs:300});

// ---- The branch gone ----

each('revision 1\'s branch gone, its commit known since a look: revision 3 opens its own once GitHub has none of either',async w=>{
 await w.begin();
 await w.third();
 expect((await w.publish()).e).toContain('records do not show whether one was requested');
 const sha=w.drop(w.t1),n=w.log.length;
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'pull_request'});
 expect(w.log.slice(n)).toContain(`GET /repos/${w.repo}/commits/${sha}/pulls`);
 own(w,3,w.t3);
},{first:'unanswered'});

each('revision 1\'s branch gone before its commit was known stays refused, however long, until the branch was back for a look',async w=>{
 const sha=w.drop(w.t1);
 const n=w.log.length;
 await w.begin();
 await w.third();
 for(let i=0;i<3;i++){
  expect((await w.publish()).e).toContain('its branch is gone and its commit is not known');
  untouched(w,n,w.t2);
  await w.restart();
 }
 expect(w.told('publish-unsettled')).toHaveLength(1);
 w.gh.refs.set(`${w.repo} ${w.branch(w.t1)}`,sha);
 expect((await w.publish()).e).toContain('records do not show whether one was requested');
 untouched(w,n,w.t2);
 w.drop(w.t1);
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'pull_request'});
 own(w,3,w.t3);
},{first:'unanswered',settleMs:0});

const failing:[string,(w:World,sha:string)=>[string,Answer]][]=[
 ['the list of its pull requests',w=>[w.list,502]],
 ['the pull requests of its commit',(w,sha)=>[`GET /repos/${w.repo}/commits/${sha}/pulls`,502]],
 ['its commit, not found',(w,sha)=>[`GET /repos/${w.repo}/commits/${sha}/pulls`,404]],
 ['its branch',w=>[`GET /repos/${w.repo}/git/ref/heads/${w.branch(w.t1)}`,502]],
];
for(const [what,of] of failing)run(`a read that fails (${what}) with the branch gone refuses revision 3, and the next goes on`,async w=>{
 await w.begin();
 await w.third();
 await w.publish();
 const sha=w.drop(w.t1),n=w.log.length,[call,answer]=of(w,sha);
 w.answers.set(call,answer);
 expect((await w.publish()).e).toContain('not published yet');
 expect(w.answers.has(call)).toBe(false);
 untouched(w,n,w.t2);
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'pull_request'});
},{first:'unanswered'});

// The branch is read again after everything else.
for(const how of ['back','back and accepted','not read'] as const)each(`revision 1's branch ${how} by the end of the look keeps revision 3 refused, also after a start; accepted late, it is taken`,async w=>{
 await w.begin();
 await w.third();
 await w.publish();
 const sha=w.drop(w.t1),n=w.log.length;
 w.before(`GET /repos/${w.repo}/commits/${sha}/pulls`,async()=>{
  if(how==='not read')w.answers.set(`GET /repos/${w.repo}/git/ref/heads/${w.branch(w.t1)}`,502);
  else w.put(w.t1,sha);
  if(how==='back and accepted')await w.accept(w.t1);
 });
 expect((await w.publish()).e).toContain('not published yet');
 untouched(w,n,w.t2);
 if(how==='not read')w.put(w.t1,sha);
 if(how!=='back and accepted'){
  await w.restart();
  expect((await w.publish()).e).toContain('not published yet');
  untouched(w,n,w.t2);
  await w.accept(w.t1);
 }
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'commit'});
 expect(published(w)).toEqual([{revision:1,kind:'pull_request'},{revision:3,kind:'commit'}]);
 expect(w.opened).toHaveLength(1);
},{first:'unanswered'});

// ---- The same revision, and GitHub's lists ----

const empty={body:[]};
for(const gone of [false,true])for(const via of ['draft_publish','task_republish','start'] as const)run(`revision 1's pull request merged, as the hub was told${gone?', its branch deleted':''}: an empty list does not let the ${via} open another`,async w=>{
 const i=w.pull(w.t1)!;
 // This hub sent it: its commit is on record.
 w.h.db.insert('event',{ts:Date.now(),type:'task.proposal_sent',subject:String(w.t1),data:JSON.stringify({attempt:1,revision:1,sha:i.pr!.head}),public:0});
 i.state='closed';i.pr!.merged=true;
 expect((await w.h.webhook('pull_request',w.gh.payload('closed',w.repo,i.number))).ok).toBe(true);
 if(gone)w.drop(w.t1);
 const n=w.log.length;
 w.answers.set(w.list,empty);
 if(via==='start')await w.begin();
 else expect((await (via==='draft_publish'?w.publish():w.republish(w.t1))).a).toMatchObject({published:false,error:expect.stringContaining(w.opened[0]!)});
 untouched(w,n,w.t1);
 await w.publish();
 expect(w.posts()).toBe(1);
 expect(w.draft()).toMatchObject({state:'closed',pull_url:w.opened[0]!,published_rev:1});
},{second:null});

for(const [what,known] of [['the commit',true],['the timeline of the issue',false]] as const)run(`revision 1's pull request merged with no word to the hub: an empty list is refused for what ${what} says`,async w=>{
 const i=w.pull(w.t1)!;
 if(known)w.h.db.insert('event',{ts:Date.now(),type:'task.proposal_sent',subject:String(w.t1),data:JSON.stringify({attempt:1,revision:1,sha:i.pr!.head}),public:0});
 else w.gh.timelines.set(`${w.repo}#6`,[{event:'cross-referenced',source:{issue:{number:i.number,html_url:w.url(i.number),state:'closed',body:i.body,pull_request:{merged_at:'2026-12-02T00:00:00Z'}}}}]);
 i.state='closed';i.pr!.merged=true;
 w.drop(w.t1);
 const n=w.log.length;
 w.answers.set(w.list,empty);
 expect((await w.publish()).a).toMatchObject({published:false,error:expect.stringContaining('no other is asked for')});
 untouched(w,n,w.t1);
},{second:null});

for(const [what,pages] of [['on its second page',1],['on none that is read',null]] as const)run(`the timeline of the issue is read whole before revision 1 is asked for again: its pull request ${what}`,async w=>{
 const i=w.pull(w.t1)!,other=Array.from({length:100},(_,k)=>({event:'commented',id:k}));
 const named={event:'cross-referenced',source:{issue:{number:i.number,html_url:w.url(i.number),state:'closed',body:i.body,pull_request:{merged_at:'2026-12-02T00:00:00Z'}}}};
 w.gh.timelines.set(`${w.repo}#6`,pages?[...other,named]:Array.from({length:31},()=>other).flat());
 i.state='closed';i.pr!.merged=true;
 w.drop(w.t1);
 const n=w.log.length;
 w.answers.set(w.list,empty);
 expect((await w.publish()).a).toMatchObject({published:false,error:expect.stringContaining(pages?`the issue's timeline names ${w.opened[0]}`:'cannot be read whole')});
 untouched(w,n,w.t1);
},{second:null});

run('a branch without a pull request that moves while revision 1 is asked for again gets none',async w=>{
 const n=w.log.length;
 w.before(`GET /repos/${w.repo}/commits/${w.head(w.t1)}/pulls`,()=>replaced(w,w.t1,other));
 expect((await w.publish()).a).toMatchObject({published:false,error:expect.stringContaining('moved while its pull request was prepared')});
 untouched(w,n,w.t1);
 expect(w.head(w.t1)).toBe(other);
},{first:'unanswered',second:null});

run('a request of revision 1 nobody answered is made again by the start while GitHub has nothing of it',async w=>{
 await w.begin();
 own(w,1,w.t1);
},{first:'unanswered',second:null});

for(const flipped of [false,true])each(`another pull request someone opened from revision 1's branch, listed ${flipped?'first':'last'}, does not stand in for Kinetic's`,async w=>{
 const i=w.pull(w.t1)!;
 w.items.push({number:77,title:'Mine',body:'See #6.',labels:[],user,pr:{head:i.pr!.head,headRef:w.branch(w.t1),base:'release',mergeableState:'clean'}});
 if(flipped)w.flip();
 await w.begin();
 await w.third();
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,pull_url:w.opened[0]!});
 await both(w,3,w.t3);
});

run('two pull requests of one branch that both are Kinetic\'s are named, and none is taken',async w=>{
 const i=w.pull(w.t1)!;
 w.items.push({number:77,title:i.title,body:i.body!,labels:[],user:bot,pr:{head:i.pr!.head,headRef:w.branch(w.t1),base:'main',mergeableState:'clean'}});
 const n=w.log.length;
 await w.begin();
 const {e}=await w.publish();
 for(const url of [w.opened[0]!,w.url(77)])expect(e).toContain(url);
 untouched(w,n,w.t2);
});

const odd:[string,(w:World)=>unknown][]=[
 ['open and merged',w=>[{number:1000,html_url:w.opened[0],state:'open',merged_at:'2026-12-02T00:00:00Z',body:marker(w.t1),user:bot,head:{ref:w.branch(w.t1),sha:w.head(w.t1)}}]],
 ['without a head',w=>[{number:1000,html_url:w.opened[0],state:'open',body:marker(w.t1),user:bot}]],
 ['linked to another repository',w=>[{number:1000,html_url:w.opened[0]!.replace('github.com/','github.com/other-'),state:'open',body:marker(w.t1),user:bot,head:{ref:w.branch(w.t1),sha:w.head(w.t1)}}]],
 ['linked to another number',w=>[{number:1000,html_url:w.url(1001),state:'open',body:marker(w.t1),user:bot,head:{ref:w.branch(w.t1),sha:w.head(w.t1)}}]],
 ['closed and linked to another number',w=>[{number:1000,html_url:w.url(1001),state:'closed',merged_at:null,body:marker(w.t1),user:bot,head:{ref:w.branch(w.t1),sha:w.head(w.t1)}}]],
 ['without a number',w=>[{html_url:w.opened[0],state:'open',body:marker(w.t1),user:bot,head:{ref:w.branch(w.t1),sha:w.head(w.t1)}}]],
 ['of another branch',w=>[{number:1000,html_url:w.opened[0],state:'open',body:marker(w.t1),user:bot,head:{ref:'other',sha:w.head(w.t1)}}]],
 ['twice in the list',w=>[1,2].map(()=>({number:1000,html_url:w.opened[0],state:'open',merged_at:null,body:marker(w.t1),user:bot,head:{ref:w.branch(w.t1),sha:w.head(w.t1)}}))],
];
for(const [what,body] of odd)run(`a list with a pull request ${what} says nothing: refused for now`,async w=>{
 const n=w.log.length;
 w.answers.set(w.list,{body:body(w)});
 expect((await w.publish()).e).toContain('Invalid list of the pull requests');
 untouched(w,n,w.t2);
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit'});
});

run('a pull request the older hub recorded for revision 1 after revision 2 took over is the draft\'s, and an empty list no word against it',async w=>{
 w.h.db.update('task',{id:w.t1},{pull_url:w.opened[0]!});
 const n=w.log.length;
 w.answers.set(w.list,empty);
 expect((await w.publish()).e).toContain(`GitHub lists none, but the hub knows of ${w.opened[0]}`);
 expect(w.writes(n)).toEqual([]);
 expect(w.draft()).toMatchObject({state:'open',pull_url:null});
 expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'commit',pull_url:w.opened[0]!});
});

// ---- Rayforce dev, and consolidations ----

for(const repo of [plain,ray])for(const sources of [undefined,[900]])if(repo===ray||sources){
 const what=`on ${repo}${sources?', a consolidation':''}`;
 each(`${what}: revision 3 goes on revision 1's pull request, and what an older hub's replaces stays open`,async w=>{
  await w.begin();
  await w.third();
  expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'commit',pull_url:w.opened[0]!});
  await both(w,3,w.t3);
  expect(w.closed()).toEqual([]);
  expect(w.told('supersedes-left-open')).toHaveLength(sources?1:0);
 },{repo,sources});
 run(`${what}: while revision 2 is not known nothing closes, then revision 1's pull request takes revision 3`,async w=>{
  const n=w.log.length;
  await w.begin();
  await w.third();
  for(let i=0;i<2;i++){
   expect((await w.publish()).e).toContain(`GitHub has ${w.opened[0]} of revision 1`);
   untouched(w,n,w.t2);
   expect(w.closed()).toEqual([]);
   expect(events(w.h,'draft.superseded')).toEqual([]);
   await w.restart();
  }
  w.drop(w.t2);
  expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'commit'});
  expect(w.opened).toHaveLength(1);
  expect(w.closed()).toEqual([]);
 },{repo,sources,second:'unanswered'});
}
each('on Rayforce dev a replaced head is refused, and a commit the older hub prepared is known with its branch gone',async w=>{
 const n=w.log.length,sha=w.head(w.t1)!;
 replaced(w,w.t1,other);
 await w.begin();
 expect((await w.publish()).e).toContain('which Kinetic cannot take over');
 untouched(w,n,w.t2);
 w.items.splice(w.items.indexOf(w.pull(w.t1)!),1);
 w.drop(w.t1);
 await w.third();
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'pull_request'});
 expect(w.log).toContain(`GET /repos/${w.repo}/commits/${sha}/pulls`);
},{repo:ray});

// ---- Refused for the App's permissions before the request (#335) ----

const count=(w:World,type:string)=>events(w.h,type).length;
// Edits the older hub's events of a type, the i-th only when given; null removes it.
const edit=(w:World,type:string,f:(data:any)=>any,i?:number)=>events(w.h,type).forEach(({seq,...data},k)=>{
 if(i!==undefined&&k!==i)return;
 const now=f(data);
 if(now===null)w.h.db.delete('event',{seq});else w.h.db.update('event',{seq},{data:JSON.stringify(now)});
});
// This hub started and revision 2 ready, with revision 1 not tried again by the start: held meanwhile.
async function newer(w:World){
 await w.hold();
 await w.begin();
 await w.third();
 await w.release();
 await settle(w.h);
}
// The newer revision opens the only pull request, with nothing said of revision 1; another start writes nothing.
async function opens(w:World){
 await w.begin();
 await w.third();
 if(!w.draft().published_rev)expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
 own(w,2,w.t3);
 expect(w.posts()).toBe(1);
 for(const about of ['publish-unsettled','publish-unlooked','publish-unread'])expect(w.told(about)).toEqual([]);
 const n=w.log.length;
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 own(w,2,w.t3);
}
for(const at of gits)for(const by of ['draft_publish','the hub itself'] as const)each(`revision 1 denied at git/${at}, asked by ${by}: revision 2 opens its own`,async w=>{
 expect([count(w,'draft.publish_denied'),count(w,by==='draft_publish'?'action.draft_publish':'action.autopublish')]).toEqual([1,1]);
 expect(w.head(w.t1)).toBeUndefined();
 await opens(w);
},{first:at,by,second:null,settleMs:0});
for(const repo of [plain,ray])run(`every start denied, by draft_publish and task_republish, on ${repo}: revision 2 opens its own`,async w=>{
 expect([count(w,'draft.publishing'),count(w,'task.republish'),count(w,'draft.publish_denied')]).toEqual([2,2,4]);
 await opens(w);
},{repo,first:'blobs',again:[['task_republish','trees'],['draft_publish','commits'],['task_republish','refs']],second:null,settleMs:0});
run('revision 1 denied: a hub that publishes by itself opens revision 2\'s own',opens,{first:'trees',second:null,settleMs:0,autopublish:true});
run('two revisions denied: the third opens its own',async w=>{
 await w.begin();
 await w.third();
 expect((await w.publish()).a).toMatchObject({published:true,revision:3,kind:'pull_request'});
 own(w,3,w.t3);
 expect(w.told('publish-unsettled')).toEqual([]);
},{first:'trees',second:'refs',settleMs:0});
run('a denied revision 1 whose branch a hub saw before: the commit it had is no request',async w=>{
 w.h.db.insert('event',{ts:Date.now(),type:'task.proposal_sent',subject:String(w.t1),data:JSON.stringify({attempt:1,revision:1,sha:'a'.repeat(40),found:true}),public:0});
 w.always.set(`GET /repos/${w.repo}/commits/${'a'.repeat(40)}/pulls`,404);
 await opens(w);
},{first:'trees',second:null,settleMs:0});

// Anything missing, unclear or in conflict: refused, and nothing is written, also after starts. The lead is told once what is known.
const unclear:[string,Options,(w:World)=>void][]=[
 ['its outcome missing',{},w=>{edit(w,'task.publish_failed',()=>null);edit(w,'draft.publish_denied',()=>null)}],
 ['the failure missing',{},w=>edit(w,'task.publish_failed',()=>null)],
 ['only its text, no refusal with a path',{},w=>edit(w,'draft.publish_denied',()=>null)],
 ['its answer missing',{},w=>edit(w,'action.draft_publish',()=>null)],
 ['the answer of the hub itself missing',{by:'the hub itself'},w=>edit(w,'action.autopublish',()=>null)],
 ['answered by the hub itself with another error',{by:'the hub itself'},w=>edit(w,'action.autopublish',e=>({...e,error:'Denied by GitHub: another'}))],
 ['answered by the hub itself with another outcome',{by:'the hub itself'},w=>edit(w,'action.autopublish',e=>({...e,error:'Patch rejected: another'}))],
 ['a retry timer set',{},w=>edit(w,'task.publish_failed',e=>({...e,retry_at:1}))],
 ['a failure of no kind',{},w=>edit(w,'task.publish_failed',e=>({...e,failure:undefined}))],
 ['another 403',{},w=>edit(w,'task.publish_failed',e=>({...e,failure:'forbidden'}))],
 ['a refusal with another status',{},w=>edit(w,'draft.publish_denied',e=>({...e,status:502}))],
 ['a refusal of the request itself',{},w=>edit(w,'draft.publish_denied',e=>({...e,path:w.post.slice(5)}))],
 ['a refusal of a path below one',{},w=>edit(w,'draft.publish_denied',e=>({...e,path:`${e.path}/main`}))],
 ['a refusal in another repository',{},w=>edit(w,'draft.publish_denied',e=>({...e,path:'/repos/octo/other/git/trees'}))],
 ['a refusal of a later push',{},w=>edit(w,'draft.publish_denied',e=>({...e,step:'commit'}))],
 ['a refusal of another revision',{},w=>edit(w,'draft.publish_denied',e=>({...e,revision:9}))],
 ['a refusal of another draft',{},w=>edit(w,'draft.publish_denied',e=>({...e,draft:99}))],
 ['a refusal of another task',{},w=>edit(w,'draft.publish_denied',e=>({...e,task:99}))],
 ['a second refusal of no failure',{},w=>{
  const {seq,...e}=events(w.h,'draft.publish_denied')[0];
  w.h.db.insert('event',{ts:Date.now(),type:'draft.publish_denied',subject:`${w.repo}#6`,data:JSON.stringify(e),public:0});
 }],
 ['a 502 at git/refs before it',{first:'branch',again:[['draft_publish','trees']]},()=>{}],
 ['a 502 at git/refs after it',{again:[['draft_publish','branch']]},()=>{}],
 ['a try cut off before it, only the later one answered',{again:[['draft_publish','trees']]},w=>{
  edit(w,'draft.publish_denied',()=>null,0);edit(w,'task.publish_failed',()=>null,0);edit(w,'action.draft_publish',()=>null,0);
 }],
 ['the first of two starts without its answer, the later one with one',{again:[['draft_publish','trees']]},w=>edit(w,'action.draft_publish',()=>null,0)],
 ['a task_republish without its answer',{again:[['task_republish','trees']]},w=>edit(w,'action.task_republish',()=>null)],
 ['a task_republish without its outcome',{again:[['task_republish','trees']]},w=>{edit(w,'draft.publish_denied',()=>null,1);edit(w,'task.publish_failed',()=>null,1)}],
];
for(const [what,o,change] of unclear)run(`revision 1 denied at git/trees, ${what}: revision 2 stays refused, over starts`,async w=>{
 change(w);
 const n=w.log.length;
 await newer(w);
 for(let i=0;i<3;i++){
  if(i)await w.restart();
  const {a,e}=await w.publish();
  expect(a).toBeNull();
  expect(e).toContain(`revision 1 (task ${w.t1}, ${w.branch(w.t1)}): the older hub's records do not show whether one was requested, and GitHub shows none, its branch is gone and its commit is not known; `);
  expect(e).not.toMatch(/its request|no clear answer/);
  untouched(w,n,w.t1);
 }
 expect(w.posts()).toBe(0);
 // Nothing is on GitHub to keep or delete.
 const notes=w.told('publish-unsettled');
 expect(notes).toHaveLength(1);
 expect(notes[0].text).toContain('its records do not show whether a pull request was requested');
 expect(notes[0].text).toContain('its absence proves nothing');
 expect(notes[0].text).toContain('Its commit is not known');
 expect(notes[0].text).toContain(`push it to ${w.branch(w.t1)} and run draft_publish once`);
 expect(notes[0].text).not.toMatch(/keeps|deletes|the hub's request/);
},{first:'trees',second:null,settleMs:0,...o});

// The request of revision 1 an older hub did not record, or on record here; its branch there or gone, its commit known or not.
const sentOn=(w:World)=>w.h.db.insert('event',{ts:Date.now(),type:'task.proposal_sent',subject:String(w.t1),data:JSON.stringify({attempt:1,revision:1,sha:w.head(w.t1)}),public:0});
for(const recorded of [false,true])for(const branch of ['there','gone'] as const)run(`revision 1 not answered, ${recorded?'its request on record':'as an older hub left it'}, its commit known, its branch ${branch}: the notice says what is known and what to do`,async w=>{
 if(recorded)sentOn(w);
 const n=w.log.length,sha=w.head(w.t1)!,of=`GET /repos/${w.repo}/commits/${sha}/pulls`;
 if(branch==='gone'){
  if(!recorded)w.h.db.insert('event',{ts:Date.now(),type:'task.proposal_sent',subject:String(w.t1),data:JSON.stringify({attempt:1,revision:1,sha,found:true}),public:0});
  w.drop(w.t1);
  w.always.set(of,404);
 }
 await newer(w);
 const {e}=await w.publish();
 expect(e).toContain(recorded?'its request got no clear answer and GitHub shows no pull request of it yet, ':'the older hub\'s records do not show whether one was requested, and GitHub shows none, ');
 if(branch==='gone')expect(e).toContain(`its branch is gone and GitHub does not find its commit ${sha}`);
 untouched(w,n,w.t1);
 const notes=w.told('publish-unsettled'),{text}=notes[0];
 expect(notes).toHaveLength(1);
 expect(text.startsWith(recorded?`GitHub gave no clear answer (none, or a server error) to the hub's request to open the pull request of revision 1 of this draft (${w.branch(w.t1)} at ${sha}), and shows none. `
  :`An older hub began to publish revision 1 of this draft (${w.branch(w.t1)} at ${sha}), and its records do not show whether a pull request was requested. `)).toBe(true);
 if(branch==='there')expect(text).toContain(`first keeps the commit under another branch, checks again, and only then deletes ${w.branch(w.t1)}`);
 else{
  expect(text).not.toMatch(/keeps|deletes/);
  expect(text).toContain('its absence proves nothing');
  expect(text).toContain(`Its commit is known: draft_publish asks GitHub for the pull requests of ${sha}`);
  expect(text).toContain(`under kept/task-${w.t1}`);
  // As it says: the commit found again, with no pull request of it.
  w.always.delete(of);
  expect((await w.publish()).a).toMatchObject({published:true,revision:2,kind:'pull_request'});
  own(w,2,w.t3);
 }
},{first:'unanswered',second:null,settleMs:0});
};
