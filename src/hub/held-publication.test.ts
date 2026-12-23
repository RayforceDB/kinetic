import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// A held draft's first publication writes nothing (#199): not its retry's timer, not a start, not a try that was reading GitHub
// when the hold was placed. What an earlier try left with its answer lost is recorded reading only, and the release publishes it
// once. All on the fake GitHub, its answers changed by the test (no live GitHub).

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const rev1=`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n`;
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(5)}};
// Until c holds (a retry's timer fired and did what it does), at most 10 s: a loaded machine's late timer does not fail the test.
const until=async(h:StartedHub,c:()=>boolean)=>{for(const end=Date.now()+10_000;!c()&&Date.now()<end;)await Bun.sleep(20);await settle(h);expect(c()).toBe(true)};
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
type Answer={status:number,body?:unknown}|'lost';

// Issue #6's draft, revision 1 approved and held (the hub publishes it by itself once it is released).
async function world(o:{delays?:number[]}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main',files:{'src/a.ts':'export const a=0;\n'}});
 gh.push(repo,'main',{'src/a.ts':'export const a=1;\n'});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 // answers: by "METHOD /path" prefix, what GitHub says instead, while there are any. pause: the next call it matches waits
 // (reached is told) until it is let go.
 const net={answers:new Map<string,Answer[]>(),pause:null as {is:(call:string)=>boolean,reached:()=>void,until:Promise<void>}|null};
 const fetch=(async(input:string,init:RequestInit={})=>{
  const call=`${init.method??'GET'} ${new URL(input).pathname}`;
  const p=net.pause;
  if(p?.is(call)){net.pause=null;p.reached();await p.until}
  const k=[...net.answers.keys()].find(x=>call.startsWith(x)),a=k?net.answers.get(k)!.shift():undefined;
  if(k&&!net.answers.get(k)!.length)net.answers.delete(k);
  if(a==='lost'){await gh.fetch(input,init);throw Error('connection reset')}
  if(a){gh.calls.push(call);return new Response(JSON.stringify(a.body??{message:'Server Error'}),{status:a.status,headers:{'content-type':'application/json'}})}
  return gh.fetch(input,init);
 }) as typeof globalThis.fetch;
 const start=(db?:StartedHub['db'],app=true)=>startHub({githubApp:app?githubApp({appId:1,privateKey:gh.key,fetch}):undefined,operators:['boss'],catalog:true,rules:true,autopublish:true,prStatus:{delayMs:0},publish:{delays:o.delays??[]},...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 const task=Number((await finish(h,c,'Fixed.',rev1)).task);
 await h.tool(lead,'draft_hold',{repo,number:6,why:'Not yet.'});
 await finish(h,c,approve);
 const w={gh,net,task,lead,
  get h(){return h},
  draft:()=>h.db.get<{state:string,pull_url:string|null,published_rev:number|null}>('draft',{})!,
  row:()=>h.db.get<{publish_tries:number,publish_error:string|null,pull_url:string|null}>('task',{id:task},{cols:['publish_tries','publish_error','pull_url']})!,
  failed:()=>events(h,'task.publish_failed').filter(e=>e.subject===String(task)).length,
  answer(call:string,...a:Answer[]){net.answers.set(call,[...net.answers.get(call)??[],...a])},
  // app: false starts the hub without its GitHub App (it cannot write).
  async restart(app=true){await h.stop();h=await start(h.db,app);await h.hub.start();await settle(h)},
  writes:(n=0)=>gh.calls.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  count:(call:string,n=0)=>gh.calls.slice(n).filter(x=>x===call).length,
  // Reads of the branch's pull request (GET pulls?head=; the path is kept without its query).
  pullReads:(n=0)=>gh.calls.slice(n).filter(x=>x.startsWith(`GET /repos/${repo}/pulls?head=`)).length,
  release:async()=>{await h.tool(lead,'draft_release',{repo,number:6});await settle(h)},
  hold:()=>h.tool(lead,'draft_hold',{repo,number:6,why:'Wait.'}),
  republish:()=>h.tool(lead,'task_republish',{task:String(task)}),
  republished:()=>events(h,'task.republish').filter(e=>e.subject===String(task)).length,
  // Pauses the next call c (exact "METHOD /path"): reached once it is made, go lets it through.
  pause(c:string){
   let reached!:()=>void,go!:()=>void;
   const there=new Promise<void>(r=>{reached=r});
   net.pause={is:x=>x===c,reached,until:new Promise<void>(r=>{go=r})};
   return {there,go:()=>go()};
  },
 };
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Parameters<typeof world>[0]={})=>test(`held first publication (#199): ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
},30_000);

// After the hold, the draft stays held across two starts (no write, at most one read of the branch's pull request each), then its
// release publishes it once (one POST pulls; the branch written only when no try made it) and a start after writes nothing.
async function heldThenReleased(w:World,branchMade:boolean){
 for(let i=0;i<2;i++){
  const n=w.gh.calls.length,tries=w.row().publish_tries;
  await w.restart();
  expect(w.writes(n)).toEqual([]);
  expect(w.pullReads(n)).toBeLessThanOrEqual(1);
  expect(w.row().publish_tries).toBe(tries);
  expect(w.draft()).toMatchObject({state:'open',pull_url:null});
 }
 const n=w.gh.calls.length;
 await w.release();
 await Bun.sleep(50);await settle(w.h);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
 expect(w.count(`POST /repos/${repo}/pulls`,n)).toBe(1);
 expect(w.count(`POST /repos/${repo}/git/refs`,n)).toBe(branchMade?0:1);
 if(branchMade)expect(w.writes(n)).toEqual([`POST /repos/${repo}/pulls`]);
 expect(w.gh.pulls).toHaveLength(1);
 const m=w.gh.calls.length;
 await w.restart();
 expect(w.writes(m)).toEqual([]);
}

for(const at of ['pulls','git/refs'])run(`a 502 at POST ${at}, then a hold: its timer writes nothing and counts no try; two starts neither; the release publishes once`,async w=>{
 w.answer(`POST /repos/${repo}/${at}`,{status:502});
 await w.release();
 expect(w.row()).toMatchObject({publish_tries:1,pull_url:null});
 expect(w.gh.pulls).toHaveLength(0);
 const failed=w.failed();
 await w.hold();
 const n=w.gh.calls.length;
 // The timer (300 ms after the failure) fires while the draft is held: it only reads the branch's pull request.
 await until(w.h,()=>w.pullReads(n)>0);
 expect(w.pullReads(n)).toBe(1);
 expect(w.writes(n)).toEqual([]);
 expect(w.row().publish_tries).toBe(1);
 expect(w.failed()).toBe(failed);
 expect(w.gh.pulls).toHaveLength(0);
 await heldThenReleased(w,at==='pulls');
},{delays:[300,300,300,300]});

run('a hold placed while the publication reads GET pulls?head= stops it before any write, with no try counted',async w=>{
 let reached!:()=>void,go!:()=>void;
 const there=new Promise<void>(r=>{reached=r});
 w.net.pause={is:c=>c===`GET /repos/${repo}/pulls`,reached,until:new Promise<void>(r=>{go=r})};
 const n=w.gh.calls.length;
 await w.h.tool(w.lead,'draft_release',{repo,number:6});
 await there;
 await w.hold();
 go();
 await settle(w.h);
 await Bun.sleep(50);await settle(w.h);
 expect(w.pullReads(n)).toBe(1);
 expect(w.writes(n)).toEqual([]);
 expect(w.row()).toMatchObject({publish_tries:0,publish_error:null,pull_url:null});
 expect(w.failed()).toBe(0);
 await heldThenReleased(w,false);
},{delays:[10,10,10,10]});

for(const via of ['timer','start'])run(`a pull request opened with its answer lost is recorded while held by the ${via}, with no write`,async w=>{
 w.answer(`POST /repos/${repo}/pulls`,'lost');
 await w.release();
 expect(w.gh.pulls).toHaveLength(1);
 expect(w.row()).toMatchObject({publish_tries:1,pull_url:null});
 await w.hold();
 const n=w.gh.calls.length;
 if(via==='timer')await until(w.h,()=>w.row().pull_url!==null);
 else await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.row().pull_url).toBe(w.gh.pulls[0]!.html_url);
 expect(w.draft()).toMatchObject({state:'published',published_rev:1});
 const m=w.gh.calls.length;
 await w.release();
 await w.restart();
 expect(w.writes(m)).toEqual([]);
 expect(w.gh.pulls).toHaveLength(1);
},{delays:[300,300,300,300]});

// task_republish respects the hold as draft_publish does: refused before its tries are reset or a try is reported, the earlier
// error kept as history (not this request's result), nothing written; the release then publishes once.
run('task_republish of a held draft after a 502 is refused as held, writing nothing and keeping its tries and error',async w=>{
 w.answer(`POST /repos/${repo}/pulls`,{status:502});
 await w.release();
 const before=w.row();
 expect(before).toMatchObject({publish_tries:1,pull_url:null});
 expect(before.publish_error).toContain('502');
 await w.hold();
 const n=w.gh.calls.length;
 await expect(w.republish()).rejects.toThrow(`The draft of ${repo}#6 is held`);
 await expect(w.republish()).rejects.toThrow('draft_release it first. Nothing was written');
 expect(w.writes(n)).toEqual([]);
 expect(w.pullReads(n)).toBe(0);
 expect(w.row()).toEqual(before);
 expect(w.republished()).toBe(0);
 await heldThenReleased(w,true);
},{delays:[60_000]});

// The hold placed while the explicit try reads GitHub: it stops before its first write, and the request is refused as held
// rather than answering with the error of the try before it.
run('a hold placed while task_republish reads GitHub refuses it as held, with no write after the read',async w=>{
 w.answer(`POST /repos/${repo}/pulls`,{status:502});
 await w.release();
 const before=w.row(),n=w.gh.calls.length;
 // Not held when it is asked: it resets the tries and starts; held while it reads the branch's pull request.
 const q=w.pause(`GET /repos/${repo}/pulls`);
 const asked=w.republish().then(()=>null,(e:Error)=>e);
 await q.there;
 await w.hold();
 q.go();
 const e=await asked;
 expect(e?.message).toContain(`The draft of ${repo}#6 is held by morsel (Wait.) since this try started: it stopped before its next write`);
 await settle(w.h);
 expect(w.writes(n)).toEqual([]);
 expect(w.row().publish_error).toBe(before.publish_error);
 expect(w.republished()).toBe(1);
 expect(w.row().pull_url).toBeNull();
 expect(w.gh.pulls).toHaveLength(0);
 await heldThenReleased(w,true);
},{delays:[60_000]});

// A hold placed between two writes of a try: the write in flight lands, nothing after it is written, and no try is counted.
run('a hold placed while the publication writes a blob stops it before its next write, with no try counted',async w=>{
 const p=w.pause(`POST /repos/${repo}/git/blobs`);
 const n=w.gh.calls.length;
 await w.h.tool(w.lead,'draft_release',{repo,number:6});
 await p.there;
 await w.hold();
 p.go();
 await settle(w.h);
 await Bun.sleep(50);await settle(w.h);
 expect(w.writes(n)).toEqual([`POST /repos/${repo}/git/blobs`]);
 expect(w.row()).toMatchObject({publish_tries:0,publish_error:null,pull_url:null});
 expect(w.failed()).toBe(0);
 await heldThenReleased(w,false);
},{delays:[10,10,10,10]});

// A hub that cannot write (its project's installation gone, or no GitHub App) counts no try of a held draft's first publication
// either: neither its timer nor a start does.
run('a held draft counts no try when its project has no installation (timer) or the hub no GitHub App (start)',async w=>{
 w.answer(`POST /repos/${repo}/pulls`,{status:502});
 await w.release();
 const before=w.row();
 expect(before.publish_tries).toBe(1);
 await w.hold();
 w.h.db.update('projects',{full_name:repo},{active:0});
 const n=w.gh.calls.length,failed=w.failed();
 // Its timer (300 ms) has nothing to show for itself here: a late one leaves the start below to prove it.
 await Bun.sleep(600);await settle(w.h);
 expect(w.row()).toEqual(before);
 expect(w.failed()).toBe(failed);
 w.h.db.update('projects',{full_name:repo},{active:1});
 await w.restart(false);
 expect(w.row()).toEqual(before);
 expect(w.failed()).toBe(failed);
 expect(w.writes(n)).toEqual([]);
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 await heldThenReleased(w,true);
},{delays:[300,300,300,300]});

// A first publication GitHub refused for the App's permissions before the hold is not retried by the release: the denial stays.
run('the release does not retry a first publication GitHub denied before the hold',async w=>{
 w.answer(`POST /repos/${repo}/pulls`,{status:403,body:{message:'Resource not accessible by integration'}});
 await w.release();
 const before=w.row();
 expect(before.publish_error).toStartWith('Denied by GitHub: ');
 await w.hold();
 const n=w.gh.calls.length;
 await w.release();
 await Bun.sleep(50);await settle(w.h);
 await w.restart();
 expect(w.writes(n)).toEqual([]);
 expect(w.row()).toEqual(before);
 expect(w.gh.pulls).toHaveLength(0);
 expect(events(w.h,'draft.publish_denied')).toHaveLength(1);
});
