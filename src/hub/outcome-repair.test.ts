import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {repairOutcomes} from './outcome-repair';
import {gt,oneOf,Rdb} from './rdb';
import {draftEvents} from './kept-events';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// A pull request merged or closed before an older hub recovered its lost publication, which saved the link and not the outcome (#285):
// repaired at start from the hub's own records. Each database is on disk, closed and opened again for each start. What the older hub
// did is made with this one, started while there was nothing to repair (hub.start), and its link (link) written as release 1.11.25 wrote it
// (publish.ts, savePull); every webhook is signed and goes through the hub.

const repo='octo/project',user={id:42,login:'maintainer'},bot={id:99,login:'kinetic[bot]',type:'Bot'};
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;'),rev2=rev1+diff('README.md','# Project','# Project!');
const approve='Sound.\nRAN: bun test\nVERDICT: approve';
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(2)}};
const ask=(p:Promise<unknown>)=>p.then(a=>({a:a as Record<string,any>,e:''}),(e:Error)=>({a:null,e:e.message}));
const day=(n:number)=>`2026-12-0${n}T00:00:00Z`;
const url=(n:number)=>`https://github.com/${repo}/pull/${n}`;
type Draft={id:number,state:string,pull_task:number|null,pull_url:string|null,published_rev:number|null};

// Issue #6's draft: revision 1 approved, its pull request #1000 accepted by GitHub on day 1 with the reply lost.
async function world(dir:string){
 const gh=fakeGitHub(),log:string[]=[],lost={next:true};
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main',files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 const items=gh.items.get(repo)!,post=`POST /repos/${repo}/pulls`,opened:number[]=[];
 items.push({number:6,title:'Crash on empty input',labels:[],user});
 const fetch=(async(input:string,init:RequestInit={})=>{
  const call=`${init.method??'GET'} ${new URL(input).pathname}`;
  log.push(call);
  const r=await gh.fetch(input,init),p=gh.pulls.at(-1);
  if(call===post&&p&&!opened.includes(p.number)){
   opened.push(p.number);
   items.push({number:p.number,title:p.title,body:p.body,labels:[],user:bot,pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head,base:'main',mergeableState:'clean',updatedAt:day(1)}});
   if(lost.next){lost.next=false;throw Error('connection reset')}
  }
  return r;
 }) as typeof globalThis.fetch;
 const open=(autopublish=false)=>startHub({db:new Rdb({dir}),githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish,prStatus:{delayMs:0},publish:{delays:[60_000]}});
 let h=await open();
 // Its first start, on an empty database, registers the project.
 await h.hub.start();
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 const ready=()=>c.request('ready',{agents:1,projects:'all',drafts:true});
 await ready();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 const finish=async(output:string,patch='')=>{
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
  await settle(h);
  return Number(a.task);
 };
 await give(h,repo,6,'fix');
 const t1=await finish('Fixed.',rev1);
 await finish(approve);
 const events=(type:string)=>h.db.find<{seq:number,ts:number,data:string}>('event',{type},{order:'seq',cols:['seq','ts','data']}).map(e=>({...JSON.parse(e.data),seq:e.seq,ts:e.ts}));
 const rows=(until:number)=>h.db.find<{seq:number}>('event',{},{order:'seq'}).filter(e=>e.seq<=until);
 const w={gh,log,items,lead,t1,opened,events,finish,
  get h(){return h},
  drafts:()=>h.db.find<Draft>('draft',{},{order:'id',cols:['id','state','pull_task','pull_url','published_rev']}),
  task:(t=t1)=>h.hub.coord.task(t)!,
  state:(t=t1)=>{const r=h.hub.coord.task(t)!;return r.merged_at!==null&&r.closed_at===null?'merged':r.closed_at!==null&&r.merged_at===null?'closed':r.merged_at===null?null:'both'},
  posts:()=>log.filter(x=>x===post).length,
  // What became of it on GitHub, on a day, and its webhook.
  async end(how:'merged'|'closed',on=2,n=1000){const i=items.find(i=>i.number===n)!;i.state='closed';i.pr!.merged=how==='merged';i.pr!.updatedAt=day(on);await w.tell('closed',{},n)},
  async tell(action:string,then:Record<string,unknown>={},n=1000){
   const p=gh.payload(action,repo,n,{sender:user}) as {pull_request:Record<string,unknown>};
   Object.assign(p.pull_request,then);
   expect((await h.webhook('pull_request',p)).ok).toBe(true);
   await settle(h);
  },
  async comment(state:'open'|'closed',on:number){
   expect((await h.webhook('issue_comment',{action:'created',repository:{id:100,full_name:repo},sender:user,comment:{id:1,body:'Hm.',user},
    issue:{number:1000,title:'Fix',state,user:bot,labels:[],updated_at:day(on),pull_request:{html_url:url(1000)}}})).ok).toBe(true);
   await settle(h);
  },
  async issue(...actions:('closed'|'reopened')[]){for(const a of actions){
   items.find(i=>i.number===6)!.state=a==='closed'?'closed':'open';
   expect((await h.webhook('issues',gh.payload(a,repo,6,{sender:user}))).ok).toBe(true);
   await settle(h);
  }},
  // Release 1.11.25 recovers the pull request: its link, and not a word of what became of it.
  link(t=t1,at=url(1000)){h.hub.store.write(emit=>{
   h.db.update('task',{id:t},{pull_url:at,scope:'fix',publish_error:null});
   const d=h.hub.drafts.publishing({id:t});
   if(d){
    h.db.update('draft',{id:d.id},{state:'published',pull_url:at,published_rev:1,pushed_sha:items.find(i=>i.number===1000)!.pr!.head});
    emit('draft.published',`${repo}#6`,{repo,number:6,draft:d.id,revision:1,url:at,kind:'pull_request'},false);
   }
   emit('task.published',String(t),{url:at,kind:'pull_request'},true);
  })},
  // An event of the hub's own on a pull request or an issue: what it did there, or read. on: at a day, else now.
  did(type:string,more:Record<string,unknown>={},on?:number,n=1000){
   const seq=h.hub.store.write(emit=>emit(type,`${repo}#${n}`,{repo,number:n,kind:'pr',...more},false)).seq;
   if(on!==undefined)h.db.update('event',{seq},{ts:Date.parse(day(on))});
  },
  // A newer writer's revision, approved: of the same draft while it is open, else of a new one.
  async write(patch=rev2){
   if(w.drafts().some(d=>d.state!=='closed'))h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Go on'});
   else await give(h,repo,6,'fix');
   const t=await finish('Docs too.',patch);
   await finish(approve);
   return t;
  },
  waive:()=>ask(h.tool(createToken(h.db,`boss-${Math.random()}`,Date.now(),'operator'),'draft_waive',{task:String(t1),pull_url:url(1000),why:'Reopened for what it did not do.'})),
  results:()=>[...events('result.merged'),...events('result.closed')].filter(e=>e.number===1000),
  told:()=>events('room.message').filter(e=>e.about==='repaired-outcome-draft-kept'),
  ended:(id=w.drafts()[0]!.id)=>events('draft.closed').filter(e=>e.draft===id).map(e=>e.why),
  // The database closed and opened again, by a hub not started yet.
  async reopen(autopublish=false){await c.close();await h.stop();h.db.close();h=await open(autopublish)},
  // A start: the events there were are the same, byte for byte, after it. Returns the types of those it added.
  async start(autopublish=false){
   await w.reopen(autopublish);
   const head=h.hub.store.head(),before=hash(rows(head));
   await h.hub.start();
   await settle(h);
   expect(hash(rows(head))).toBe(before);
   return h.db.find<{seq:number,type:string}>('event',{},{order:'seq',cols:['seq','type']}).filter(e=>e.seq>head).map(e=>e.type);
  },
  async stop(){await c.close();await h.stop();h.db.close()},
 };
 expect((await ask(h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'}))).a).toMatchObject({published:false,retrying:true});
 expect(opened).toEqual([1000]);
 return w;
}
const hash=(rows:unknown)=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>)=>test(`an older hub's link without its outcome (#285): ${name}`,async()=>{
 const dir=mkdtempSync(join(tmpdir(),'outcome-repair-'));
 try{const w=await world(dir);try{await f(w)}finally{await w.stop()}}finally{rmSync(dir,{recursive:true,force:true})}
},60_000);
// What the repair writes, of the events a start added.
const written=(types:string[])=>types.filter(t=>/^(result|draft\.closed|draft\.waived|draft\.superseded|room\.message|item)/.test(t));
// Three starts leave the task and the draft as they were, and tell nothing.
async function untouched(w:World){
 const task=JSON.stringify(w.task()),drafts=JSON.stringify(w.drafts());
 for(let i=0;i<3;i++){
  expect(written(await w.start())).toEqual([]);
  expect(JSON.stringify(w.task())).toBe(task);
  expect(JSON.stringify(w.drafts())).toBe(drafts);
 }
 expect(w.state()).toBeNull();
 expect(w.results()).toEqual([]);
}

run('merged, and its issue closed and reopened since: recorded merged once, told with the event that says so, and an operator can waive it',async w=>{
 await w.end('merged');
 w.link();
 await w.issue('closed','reopened');
 const t2=await w.write(rev2),told=w.events('item.closed').find(e=>e.kind==='pr')!,newer=JSON.stringify(w.drafts()[1]);
 expect(w.state()).toBeNull();
 expect((await w.waive()).e).toContain('is open');
 expect(written(await w.start())).toEqual(['result.merged']);
 expect(w.task()).toMatchObject({merged_at:told.ts,closed_at:null,pull_url:url(1000)});
 expect(w.results()).toMatchObject([{task:String(w.t1),repo,number:1000,url:url(1000),role:'fix',item:6,item_kind:'issue',by:'maintainer',recorded:{seq:told.seq,ts:told.ts}}]);
 for(let i=0;i<2;i++)expect(written(await w.start())).toEqual([]);
 expect(JSON.stringify(w.drafts()[1])).toBe(newer);
 expect(w.events('draft.waived')).toEqual([]);
 // Still a fix of the issue: nothing goes out before a person says so.
 expect((await ask(w.h.tool(w.lead,'draft_publish',{repo,number:6,why:'Reviewed.'}))).e).toContain(url(1000));
 expect((await w.waive()).a).toMatchObject({merged:{seq:told.seq,ts:told.ts,at:told.ts}});
 expect(w.posts()).toBe(1);
 // The waiver in force stands over another start.
 expect(written(await w.start())).toEqual([]);
 expect((await ask(w.h.tool(w.lead,'draft_publish',{repo,number:6,why:'Reviewed.'}))).a).toMatchObject({published:true,task:String(t2)});
 expect(w.posts()).toBe(2);
});

run('merged after its issue was last reopened: recorded merged, and no waiver of it is taken',async w=>{
 await w.issue('closed','reopened');
 await w.end('merged');
 w.link();
 await w.write();
 expect(written(await w.start())).toEqual(['result.merged']);
 expect(w.state()).toBe('merged');
 expect((await w.waive()).e).toContain('no reopen');
 expect(w.events('draft.waived')).toEqual([]);
});

run('the repair itself asks GitHub nothing, also of what it told',async w=>{
 await w.end('merged');
 w.link();
 await w.reopen();
 const n=w.log.length;
 expect(repairOutcomes(w.h.hub.store,w.h.hub.drafts)).toEqual({merged:1,closed:0,kept:0});
 await settle(w.h);await Bun.sleep(50);await settle(w.h);
 expect(w.log.slice(n)).toEqual([]);
 expect(repairOutcomes(w.h.hub.store,w.h.hub.drafts)).toEqual({merged:0,closed:0,kept:0});
});

for(const how of ['merged','closed'] as const)run(`${how}: the published draft of that pull request closes with it, once, as its webhook would close it`,async w=>{
 await w.end(how);
 w.link();
 expect(w.drafts()).toMatchObject([{state:'published',pull_task:w.t1,pull_url:url(1000)}]);
 expect(written(await w.start())).toEqual([`result.${how}`,'draft.closed']);
 expect(w.state()).toBe(how);
 expect(w.drafts()).toMatchObject([{state:'closed',pull_task:w.t1,pull_url:url(1000),published_rev:1}]);
 expect(w.ended()).toEqual([how==='merged'?'merged':'pull request closed']);
 for(let i=0;i<2;i++)expect(written(await w.start())).toEqual([]);
 // The same webhook sent again adds no second outcome.
 const {merged_at,closed_at}=w.task();
 await w.tell('closed');
 expect(w.results()).toHaveLength(1);
 expect(w.task()).toMatchObject({merged_at,closed_at});
 expect(w.told()).toEqual([]);
});

run('merged, and a comment made before it comes late and says open: merged is for good',async w=>{
 await w.end('merged');
 w.link();
 await w.comment('open',1);
 await w.start();
 expect(w.state()).toBe('merged');
});

run('one told already is not told again, also when its task lost the outcome',async w=>{
 await w.end('merged');
 w.link();
 await w.start();
 w.h.db.update('task',{id:w.t1},{merged_at:null});
 expect(written(await w.start())).toEqual([]);
 expect(w.results()).toHaveLength(1);
});

run('a merge sent twice is told by the first of them',async w=>{
 await w.end('merged');
 const first=w.events('item.closed')[0]!;
 // Release 1.11.25 recorded it again.
 w.h.hub.store.write(emit=>{const {seq:_,ts:__,...data}=first;emit('item.closed',`${repo}#1000`,data,false)});
 w.link();
 await w.start();
 expect(w.results()).toMatchObject([{recorded:{seq:first.seq}}]);
});

run('closed and later reopened, once that is told: the repaired closing gives way, and is not repaired again',async w=>{
 await w.end('closed');
 w.link();
 await w.start();
 w.items.find(i=>i.number===1000)!.state='open';
 await w.tell('reopened',{updated_at:day(3)});
 expect(w.state()).toBeNull();
 expect(written(await w.start())).toEqual([]);
 expect(w.state()).toBeNull();
});

// What leaves the record as it is. link: when the older hub linked it, after these unless they say so themselves.
const doubts:[string,(w:World)=>Promise<void>][]=[
 ['closed, then reopened before the link',async w=>{await w.end('closed');await w.tell('reopened',{state:'open',updated_at:day(3)});w.link()}],
 ['closed, then reopened after the link',async w=>{await w.end('closed');w.link();await w.tell('reopened',{state:'open',updated_at:day(3)})}],
 ['closed, then a later comment shows it open',async w=>{await w.end('closed');w.link();await w.comment('open',3)}],
 ['closed, then labelled while open',async w=>{await w.end('closed');w.link();await w.tell('labeled',{state:'open',updated_at:day(3)})}],
 // As release 1.11.25 left it: on the event, not on the item.
 ['closed, then a comment that only its event shows open',async w=>{
  await w.end('closed');w.link();
  const {seq:_,ts:__,...data}=w.events('item.closed')[0]!;
  w.h.hub.store.write(emit=>emit('item.commented',`${repo}#1000`,{...data,action:'created',state:'open'},false));
 }],
 ['closed, then a check of its status found it open',async w=>{await w.end('closed');w.link();w.h.hub.store.write(emit=>emit('pr.status',`${repo}#1000`,{repo,number:1000,ready_to_merge:false,blockers:[{kind:'review-required'}]},false))}],
 ['closed, then the hub pushed a revision to it',async w=>{await w.end('closed');w.link();w.h.hub.store.write(emit=>emit('draft.published',`${repo}#6`,{repo,number:6,draft:1,revision:1,url:`${url(1000)}/commits/${'a'.repeat(40)}`,kind:'commit'},false))}],
 ['closed, then a correction was pushed to it',async w=>{await w.end('closed');w.link();w.h.hub.store.write(emit=>emit('task.published','999',{url:`${url(1000)}/commits/${'a'.repeat(40)}`,kind:'correction',pull:url(1000)},true))}],
 ['closed, then GitHub listed it open',async w=>{await w.end('closed');w.link();w.h.hub.store.write(emit=>emit('draft.pull_seen',`${repo}#6`,{repo,number:6,draft:1,revision:1,task:w.t1,url:url(1000),state:'open'},false))}],
 ['closed, then reopened, as only that event says',async w=>{await w.end('closed');w.h.hub.store.write(emit=>emit('item.opened',`${repo}#1000`,{repo,number:1000,kind:'pr',state:'open',merged:false,url:url(1000),action:'reopened'},false));w.link()}],
 ['closed, but the item says open',async w=>{await w.end('closed');w.link();w.h.db.update('item',{number:1000},{state:'open'})}],
 ['closed, and two webhooks of that second disagree on its base',async w=>{await w.end('closed');await w.tell('labeled',{base:{ref:'other',repo:{full_name:repo}}});w.link()}],
 ['closed, with no time of it on record',async w=>{await w.end('closed');w.h.db.update('item',{number:1000},{pr_observation:null});w.link()}],
 ['closed and open in one second',async w=>{await w.end('closed');await w.tell('labeled',{state:'open'});w.link()}],
 ['closed by a webhook without a time',async w=>{await w.tell('closed',{state:'closed',merged:false,updated_at:undefined});w.link()}],
 ['merged, then closed without a merge in that second',async w=>{await w.end('merged');await w.tell('closed',{merged:false});w.link()}],
 ['closed without a merge, then merged in that second',async w=>{await w.end('closed');await w.tell('closed',{merged:true});w.link()}],
 ['merged, then reopened',async w=>{await w.end('merged');await w.tell('reopened',{state:'open',merged:false,updated_at:day(3)});w.link()}],
 ['no closing on record, though the item says closed',async w=>{await w.end('closed');w.h.db.delete('event',{type:'item.closed'});w.link()}],
 ['no link on record',async w=>{await w.end('merged');w.link();w.h.db.delete('event',{type:'task.published'})}],
 ['a link to another pull request on record',async w=>{await w.end('merged');w.link(w.t1,url(100));w.h.db.update('task',{id:w.t1},{pull_url:url(1000)})}],
 ['told after the link',async w=>{
  w.link();
  await w.end('merged');
  w.h.db.delete('event',{type:'result.merged'});
  w.h.db.update('task',{id:w.t1},{merged_at:null});
 }],
 // What the hub did itself, and GitHub took, though no webhook of it came.
 ['closed, then reopened by the hub',async w=>{await w.end('closed');w.link();w.did('action.item_reopen')}],
 ['closed, then reopened by the hub before the link',async w=>{await w.end('closed');w.did('action.item_reopen');w.link()}],
 ['closed, then reopened by the hub, and the webhook of that closing comes late',async w=>{w.did('action.item_reopen',{},3);await w.end('closed');w.link()}],
 ['closed, then reopened by the hub, whose clock is behind GitHub\'s',async w=>{await w.end('closed');w.link();w.did('action.item_reopen',{},1)}],
 ['closed, then its branch updated by the hub',async w=>{await w.end('closed');w.link();w.did('action.item_update_branch')}],
 ['closed, then merged by the hub',async w=>{await w.end('closed');w.link();w.did('action.item_merge',{method:'squash',sha:'a'.repeat(40)})}],
 ['closed, then merged by the hub itself',async w=>{await w.end('closed');w.link();w.did('action.automerge',{head:'a'.repeat(40),method:'squash',sha:'b'.repeat(40)})}],
 ['merged by the hub, and a closing without a merge told later',async w=>{w.did('action.item_merge',{method:'squash',sha:'a'.repeat(40)},1);await w.end('closed');w.link()}],
 ['closed, then a check of its status found it merged',async w=>{await w.end('closed');w.link();w.did('pr.status',{ready_to_merge:false,blockers:[{kind:'closed',detail:'already merged'}]})}],
 ...['draft.credited','draft.breaking','draft.credit_sources'].map((type):[string,(w:World)=>Promise<void>]=>[`closed, then ${type} on it`,async w=>{
  await w.end('closed');w.link();w.did(type,{number:6,draft:1,pull_url:url(1000),sha:'a'.repeat(40)},undefined,6);
 }]),
 ['closed, then found open as a source of another draft',async w=>{await w.end('closed');w.link();w.did('draft.consolidation',{number:7,draft:2,revision:1,sources:[{number:1000,head:'a'.repeat(40)}]},undefined,7)}],
 ['another task names it',async w=>{await w.end('merged');w.link();w.h.db.insert('task',{repo,kind:'issue',number:7,ref:'main',role:'fix',title:'Other',state:'done',created_at:1,ended_at:1,published_at:1,pull_url:url(1000).toUpperCase().replace('HTTPS://GITHUB.COM','https://github.com').replace('/PULL/','/pull/')})}],
 ['a draft names it as another task\'s',async w=>{await w.end('merged');w.link();w.h.db.update('draft',{pull_task:w.t1},{pull_task:999})}],
 ['the closing on record names another pull request',async w=>{await w.end('merged');w.h.db.update('event',{type:'item.closed'},e=>({data:e.data.replace('/pull/1000','/pull/1001')}));w.link()}],
 ['another task was linked to it',async w=>{await w.end('merged');w.link();w.h.hub.store.write(emit=>emit('task.published','999',{url:url(1000),kind:'pull_request'},true))}],
];
for(const [what,f] of doubts)run(`${what}: nothing is recorded`,async w=>{await f(w);await untouched(w)});

// What the hub did or saw that does not contradict the closing.
const settled:[string,(w:World)=>Promise<void>][]=[
 ['its branch updated by the hub before it was closed',async w=>{w.did('action.item_update_branch',{},1);await w.end('closed');w.link()}],
 ['closed, reopened by the hub, and closed again',async w=>{await w.end('closed');w.did('action.item_reopen',{},3);await w.end('closed',4);w.link()}],
 ['closed by the hub, whose own record of it comes after the webhook',async w=>{await w.end('closed');w.did('action.item_close');w.link()}],
 ['closed, then commented and labelled by the hub',async w=>{await w.end('closed');w.link();w.did('action.item_comment');w.did('action.item_labels',{added:['x'],removed:[]})}],
 ['closed, and a merge by the hub that GitHub refused',async w=>{await w.end('closed');w.link();w.did('action.automerge',{head:'a'.repeat(40),error:'Pull Request is not mergeable'})}],
 ['closed, then a check of its status found it closed',async w=>{await w.end('closed');w.link();w.did('pr.status',{ready_to_merge:false,blockers:[{kind:'closed',detail:'closed'}]})}],
 ['closed, then another pull request reopened by the hub, credited, and a source',async w=>{
  await w.end('closed');w.link();
  w.did('action.item_reopen',{number:1001},undefined,1001);
  w.did('draft.credited',{number:6,draft:2,pull_url:url(1001),sha:'a'.repeat(40)},undefined,6);
  w.did('draft.consolidation',{number:7,draft:2,revision:1,sources:[{number:1001,head:'a'.repeat(40)}]},undefined,7);
 }],
];
for(const [what,f] of settled)run(`${what}: recorded closed, once`,async w=>{
 await f(w);
 const told=w.events('item.closed').at(-1)!;
 expect(written(await w.start())).toEqual(['result.closed','draft.closed']);
 expect(w.task()).toMatchObject({merged_at:null,closed_at:told.ts});
 expect(w.results()).toMatchObject([{recorded:{seq:told.seq,ts:told.ts}}]);
 expect(written(await w.start())).toEqual([]);
});

run('closed, then reopened by the hub: it still blocks the newer draft, which is not published with autopublish on',async w=>{
 await w.end('closed');
 w.link();
 w.did('action.item_reopen');
 await w.issue('closed','reopened');
 await w.write();
 const newer=JSON.stringify(w.drafts()[1]);
 for(let i=0;i<2;i++){await w.start(true);expect(w.posts()).toBe(1);expect(w.state()).toBeNull();expect(JSON.stringify(w.drafts()[1])).toBe(newer)}
});

run('closed, then reopened and merged with the hub\'s own tools, their webhooks lost: nothing is recorded after either',async w=>{
 await w.end('closed');
 w.link();
 await w.h.tool(w.lead,'item_reopen',{repo,number:1000});
 expect(w.items.find(i=>i.number===1000)!.state).toBe('open');
 expect(w.events('action.item_reopen')).toMatchObject([{repo,number:1000,kind:'pr'}]);
 await untouched(w);
 // Of the merge alone, too.
 await w.h.tool(createToken(w.h.db,'boss-merge',Date.now(),'operator'),'item_merge',{repo,number:1000,force:true});
 expect(w.events('action.item_merge')).toMatchObject([{repo,number:1000,kind:'pr'}]);
 w.h.db.delete('event',{type:oneOf(['action.item_reopen','pr.status'])});
 await untouched(w);
});

run('an open pull request without a closing on record is not looked into at a start',async w=>{
 w.link();
 await w.reopen();
 const {store,drafts}=w.h.hub,looked:unknown[]=[];
 const counted={...store,db:store.db,write:((f:never)=>{looked.push(f);return store.write(f)}) as typeof store.write};
 expect(repairOutcomes(counted,drafts)).toEqual({merged:0,closed:0,kept:0});
 expect(looked).toEqual([]);
 await w.end('closed');
 w.h.db.update('task',{id:w.t1},{closed_at:null});
 repairOutcomes(counted,drafts);
 expect(looked).toHaveLength(1);
});

// What the hub keeps in memory of drafts and their events (rdb.ts, memo; kept-events.ts) says what the database does at each step:
// filled before, after a repair undone in the middle, after one that did it, after a second, and after a start.
for(const how of ['merged','closed','reopened by the hub'] as const)run(`${how}: what is kept in memory agrees with the records, over a repair undone, done, done again, and a start`,async w=>{
 const open=how==='reopened by the hub';
 await w.end(how==='merged'?'merged':'closed');
 w.link();
 if(open)w.did('action.item_reopen');
 await w.reopen();
 const d=w.drafts()[0]!,{store,drafts}=w.h.hub,{db}=store;
 const seen=()=>({live:w.h.hub.drafts.live(repo,6)?.id??null,ofPull:w.h.hub.drafts.ofPull(repo,1000)?.state??null,closed:draftEvents(w.h.db,{type:'draft.closed'})!.length});
 const agree=(state:'published'|'closed')=>{
  expect(seen()).toEqual({live:state==='closed'?null:d.id,ofPull:state==='closed'?null:'published',closed:state==='closed'?1:0});
  expect(w.drafts()).toMatchObject([{state}]);
  expect(w.ended()).toHaveLength(state==='closed'?1:0);
 };
 agree('published');
 const head=store.head(),task=JSON.stringify(w.task()),none={merged:0,closed:0,kept:0};
 // Undone after all of it was written, the draft's end too.
 let ended=false;
 expect(repairOutcomes(store,{end(...a){ended=drafts.end(...a);throw Error('stopped here')}})).toEqual(none);
 expect(ended).toBe(!open);
 agree('published');
 expect(JSON.stringify(w.task())).toBe(task);
 expect(db.count('event',{seq:gt(head)})).toBe(0);
 const state=open?'published':'closed';
 expect(repairOutcomes(store,drafts)).toEqual(open?none:{...none,[how]:1});
 agree(state);
 expect(repairOutcomes(store,drafts)).toEqual(none);
 agree(state);
 for(let i=0;i<2;i++){
  expect(written(await w.start())).toEqual([]);
  agree(state);
  expect(w.state()).toBe(open?null:how);
 }
});

run('closed unmerged with a doubt: it still blocks the newer draft, which is not published with autopublish on',async w=>{
 await w.end('closed');
 w.link();
 await w.comment('open',3);
 await w.issue('closed','reopened');
 await w.write();
 for(let i=0;i<2;i++){await w.start(true);expect(w.posts()).toBe(1);expect(w.state()).toBeNull()}
 expect((await ask(w.h.tool(w.lead,'draft_publish',{repo,number:6,why:'Reviewed.'}))).e).toContain(url(1000));
});

for(const [how,auto,hold] of [['autopublish on',true,false],['autopublish off',false,false],['the draft held',true,true]] as const)run(`closed unmerged, and a newer draft waits behind it, ${how}: over two starts it is ${auto&&!hold?'published once':'not published'}`,async w=>{
 await w.end('closed');
 w.link();
 await w.issue('closed','reopened');
 const t2=await w.write();
 if(hold)await w.h.tool(w.lead,'draft_hold',{repo,number:6,why:'Not yet.'});
 const held=JSON.stringify(w.h.db.find('pr_hold',{}));
 expect((await w.h.tool(w.lead,'draft_status',{repo,number:6})).blockers.map((b:{kind:string})=>b.kind)).toContain('fixed-elsewhere');
 const go=auto&&!hold;
 for(let i=0;i<2;i++){
  await w.start(auto);
  expect(w.state()).toBe('closed');
  expect(w.posts()).toBe(go?2:1);
  expect(w.drafts()[1]).toMatchObject(go?{state:'published',pull_task:t2,pull_url:url(w.opened[1]!)}:{state:'open',pull_url:null});
 }
 expect(w.results()).toHaveLength(1);
 expect(JSON.stringify(w.h.db.find('pr_hold',{}))).toBe(held);
 expect(w.events('draft.waived')).toEqual([]);
 expect(w.log.filter(x=>/^PATCH .*\/pulls\//.test(x))).toEqual([]);
});

// What is unfinished on the pull request's own draft.
const unfinished:[string,RegExp,(w:World)=>Promise<void>][]=[
 ['a newer revision',/revision 2 \(task \d+\) is newer/,async w=>{await w.write()}],
 ['a writer at work',/fix \(task \d+\) is writing/,async w=>{w.h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Go on'})}],
 ['a review at work',/review \(task \d+\) is at work/,async w=>{const d=w.drafts()[0]!;w.h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'review',title:'Again',state:'open',created_at:1,draft:d.id,draft_rev:1})}],
 ['a writer at work on the pull request',/fix \(task \d+\) is at work/,async w=>{w.h.db.insert('task',{repo,kind:'pr',number:1000,ref:'main',role:'fix',title:'Correct it',state:'waiting',created_at:1})}],
 ['a pending correction',/a correction of task \d+ is pending/,async w=>{w.h.db.insert('task',{repo,kind:'pr',number:1000,ref:'main',role:'fix',title:'Correct it',state:'done',created_at:1,ended_at:1,published_at:1,correction:'pending',correction_sha:'c'.repeat(40)})}],
 ['a pending publication',/revision 1 \(commit bbbbbbbbbbbb\) is pending/,async w=>{w.h.db.update('draft',{},{pending_sha:'b'.repeat(40),pending_rev:1})}],
];
for(const [what,why,f] of unfinished)for(const how of ['merged','closed'] as const)run(`${how}, with ${what} on its own draft: the outcome is recorded, the draft kept, and the lead told once`,async w=>{
 await w.end(how);
 w.link();
 await f(w);
 // By the repair alone: what the rest of a start makes of the work is as before.
 await w.reopen();
 const before=JSON.stringify(w.h.db.find('draft',{})),work=w.h.db.count('task',{state:'open'});
 for(let i=0;i<3;i++){
  repairOutcomes(w.h.hub.store,w.h.hub.drafts);
  expect(w.state()).toBe(how);
  expect(JSON.stringify(w.h.db.find('draft',{}))).toBe(before);
  expect(w.h.db.count('task',{state:'open'})).toBe(work);
  expect(w.told()).toHaveLength(1);
  if(i<2)await w.reopen();
 }
 expect(w.told()[0]).toMatchObject({mentions:['lead'],text:expect.stringMatching(why)});
 expect(w.results()).toHaveLength(1);
 // A whole start, twice, neither closes it nor says it again.
 for(let i=0;i<2;i++){await w.start(true);expect(w.told()).toHaveLength(1);expect(w.ended()).toEqual([]);expect(w.posts()).toBe(1)}
});

run('a newer draft with a pull request of its own is left as it is',async w=>{
 await w.end('merged');
 w.link();
 await w.issue('closed','reopened');
 const t2=await w.write();
 w.h.hub.store.write(emit=>{
  w.h.db.update('task',{id:t2},{pull_url:url(2000),scope:'fix'});
  w.h.db.update('draft',{id:w.drafts()[1]!.id},{state:'published',pull_task:t2,pull_url:url(2000),published_rev:1});
  emit('task.published',String(t2),{url:url(2000),kind:'pull_request'},true);
 });
 const newer=JSON.stringify([w.drafts()[1],w.task(t2)]);
 await w.start();
 expect(w.state()).toBe('merged');
 expect(JSON.stringify([w.drafts()[1],w.task(t2)])).toBe(newer);
});

run('one record that fails is logged, stays whole, and is repaired by the next start; the others are not held up',async w=>{
 await w.end('merged');
 w.link();
 // Another issue's, closed the same way.
 const other=w.h.hub.store.write(emit=>{
  const id=w.h.db.insert('task',{repo,kind:'issue',number:7,ref:'main',role:'fix',title:'Other',state:'done',created_at:1,ended_at:1,published_at:1,scope:'fix',pull_url:url(900)}).id;
  emit('item.closed',`${repo}#900`,{repo,number:900,kind:'pr',title:'Other',author:null,labels:[],state:'closed',merged:true,draft:false,url:url(900),action:'closed',by:'maintainer'},false);
  emit('task.published',String(id),{url:url(900),kind:'pull_request'},true);
  return id;
 });
 await w.reopen();
 const lines:Record<string,unknown>[]=[],{store}=w.h.hub,events=()=>w.h.db.count('event',{}),n=events();
 // Stopped in the middle of the first: after its outcome was written, before its draft was closed.
 expect(repairOutcomes(store,{end(){throw Error('stopped here')}},l=>lines.push(l))).toEqual({merged:1,closed:0,kept:0});
 expect(lines[0]).toMatchObject({level:'error',job:'outcome-repair',task:w.t1,error:'stopped here'});
 expect(w.state()).toBeNull();
 expect(w.drafts()).toMatchObject([{state:'published'}]);
 expect(w.state(other)).toBe('merged');
 expect(events()).toBe(n+1);
 expect(written(await w.start())).toEqual(['result.merged','draft.closed']);
 expect(w.state()).toBe('merged');
 expect(written(await w.start())).toEqual([]);
});

test('the hub killed in the middle of the repair: the next start does what is left, each once (#285)',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'outcome-repair-kill-'));
 try{
  const seed=new Rdb({dir}),add=(type:string,subject:string,data:unknown)=>seed.insert('event',{ts:1_790_000_000_000,type,subject,data:JSON.stringify(data),public:0});
  for(let n=1;n<=4;n++){
   const id=seed.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'t',state:'done',created_at:1,ended_at:1,scope:'fix',pull_url:url(100+n)}).id;
   seed.insert('draft',{repo,number:n,base_ref:'main',state:'published',pull_task:id,pull_url:url(100+n),published_rev:1,created_at:1,updated_at:1});
   add('item.closed',`${repo}#${100+n}`,{repo,number:100+n,kind:'pr',state:'closed',merged:true,url:url(100+n),action:'closed',by:'maintainer'});
   add('task.published',String(id),{url:url(100+n),kind:'pull_request'});
  }
  seed.close();
  const child=Bun.spawn([process.execPath,join(import.meta.dir,'fixtures','repair-killed.ts'),dir],{stdout:'ignore',stderr:'pipe'});
  await child.exited;
  expect(child.signalCode).toBe('SIGKILL');
  const db=new Rdb({dir}),counts=()=>({merged:db.find<{merged_at:number|null}>('task',{}).filter(t=>t.merged_at!==null).length,told:db.count('event',{type:'result.merged'}),
   drafts:db.count('draft',{state:'closed'}),ended:db.count('event',{type:'draft.closed'})});
  // Killed in the third: the two before it are whole, and nothing of it is there.
  expect(counts()).toEqual({merged:2,told:2,drafts:2,ended:2});
  const h=await startHub({db});
  try{
   await h.hub.start();
   expect(counts()).toEqual({merged:4,told:4,drafts:4,ended:4});
   await h.hub.start();
   expect(counts()).toEqual({merged:4,told:4,drafts:4,ended:4});
  }finally{await h.stop();db.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
},60_000);
