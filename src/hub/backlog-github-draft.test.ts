import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// A person's pull request turned into a draft on GitHub gets no automatic review (backlog.ts, drafted; #251):
// whichever GitHub dates later says whether it is one, the project's list, the webhooks or the read right before
// the review opens. The list and the caches keep their default ages, the clock is moved by hand, and the capacity
// watch's passes are run by hand. Each case has its control: the same without the conversion opens exactly one.
// Late webhooks (an older one delivered last) are ordered by item-events.ts (#242): the cases at the end. Offline: a fake GitHub.

const repo='octo/project',A='a'.repeat(40),B='b'.repeat(40);
const erin={id:5,login:'erin'},frank={id:9,login:'frank'};
const at=(minute:number)=>new Date(Date.parse('2026-12-10T10:00:00Z')+minute*60_000).toISOString();
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
const tasks=(h:StartedHub,number=7)=>h.db.count('task',{repo,number});
const named=(h:StartedHub)=>events(h,'hub.underused').flatMap(e=>e.top.map((x:any)=>x.number));

// #7 is frank's pull request, open and ready since minute 0; pulls are erin's, before it in the backlog.
async function world(o:{draft?:boolean,issues?:number[],pulls?:number[],agents?:number,lead?:boolean,rules?:boolean}={}){
 const gh=fakeGitHub(),clock={skew:0};
 gh.addRepo(9,{id:100,full_name:repo});
 for(const number of o.issues??[])gh.items.get(repo)!.push({number,title:`Crash ${number}`,labels:[],user:erin});
 for(const number of o.pulls??[])gh.items.get(repo)!.push({number,title:`Change ${number}`,labels:[],user:erin,pr:{head:B,headRef:`feature-${number}`,updatedAt:at(0)}});
 const pr={head:A,headRef:'feature-7',draft:!!o.draft,updatedAt:at(0)},item={number:7,title:'Change 7',labels:[] as string[],user:frank,pr,state:'open' as const};
 gh.items.get(repo)!.push(item);
 // Holds a GitHub answer on its way: what it says was settled when GitHub was asked.
 const gates:{path:string,arrive:()=>void,wait:Promise<void>}[]=[];
 const fetcher=(async(input:string,init?:RequestInit)=>{
  const r=await (gh.fetch as any)(input,init),i=gates.findIndex(g=>new URL(String(input)).pathname.endsWith(g.path));
  if(i>=0&&(init?.method??'GET')==='GET'){const g=gates.splice(i,1)[0]!;g.arrive();await g.wait}
  return r;
 }) as unknown as typeof fetch;
 const h=await startHub({fake:{...gh,fetch:fetcher},autofill:true,now:()=>Date.now()+clock.skew,prStatus:{delayMs:0},
  ...o.rules?{rules:true}:{},idle:{delayMs:60_000,quietMs:0,lowMs:0,askMs:0,graceMs:0}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 const token=createToken(h.db,'morsel',Date.now(),'lead');
 if(o.lead){const lead=await h.connect(token);await lead.request('subscribe',{topics:['capacity','rooms']})}
 await h.hub.start();
 const listed=()=>h.hub.backlog.report({accounted:true});
 const send=(action:string)=>h.webhook('pull_request',gh.payload(action,repo,7,{sender:frank}));
 // What frank does to #7 at a minute, on GitHub alone or with its webhook.
 const change=(minute:number,to:{draft?:boolean,head?:string})=>{Object.assign(pr,to,{updatedAt:at(minute)})};
 return {gh,h,token,item,pr,change,send,listed,
  convert:async(minute=1)=>{change(minute,{draft:true});await send('converted_to_draft')},
  ready:async(minute=2)=>{change(minute,{draft:false});await send('ready_for_review')},
  // A webhook that changes nothing the review waits for.
  label:async(minute=1)=>{item.labels=['docs'];change(minute,{});await send('labeled')},
  hold:(path:string)=>{let arrive!:()=>void,release!:()=>void;const reached=new Promise<void>(r=>{arrive=r});gates.push({path,arrive,wait:new Promise<void>(r=>{release=r})});return {reached,release}},
  pass:(ms:number)=>{clock.skew+=ms},
  node:async()=>{const c=await h.connect(h.pairNode({login:'alice',id:7}));await c.request('ready',{agents:o.agents??1,projects:'all'});return c},
  check:()=>h.hub.idleWatch.check(),
  of:async()=>{const b=await listed();return {entry:b.entries.find(e=>e.number===7)??null,reason:b.accounted!.find(a=>a.number===7)?.reason??null}}};
}
type World=Awaited<ReturnType<typeof world>>;
const isDraft={entry:null,reason:'github-draft'};

test('converted inside the cache window: accounted github-draft at once, and a free agent gets no review; left as it was, exactly one',async()=>{
 for(const converted of [true,false]){
  const w=await world();
  try{
   expect((await w.of()).entry).toMatchObject({step:'triage',next_role:'review',courtesy:true});
   if(converted)await w.convert();else await w.label();
   const now=await w.of();
   if(converted)expect(now).toEqual(isDraft as any);else expect(now.entry).toMatchObject({step:'triage'});
   await w.node();await w.check();await w.check();
   expect(tasks(w.h)).toBe(converted?0:1);
   expect(events(w.h,'action.autofill').map(e=>e.number)).toEqual(converted?[]:[7]);
   if(converted)expect(named(w.h)).toEqual([]);
  }finally{await w.h.stop()}
 }
});

test('with a lead, hub.underused does not name it, converted before the pass or during it; left as it was, it does',async()=>{
 for(const when of ['before','during','never'] as const){
  const w=await world({lead:true,issues:[1]});
  try{
   await w.listed();
   if(when==='before')await w.convert();
   await w.node();
   const report=w.h.hub.backlog.report;
   w.h.hub.backlog.report=async(...a)=>{const r=await report(...a);w.h.hub.backlog.report=report;if(when==='during')await w.convert();return r};
   await w.check();
   expect(named(w.h).sort()).toEqual(when==='never'?[1,7]:[1]);
   expect(events(w.h,'hub.underused')[0]).toMatchObject({backlog_total:when==='never'?2:1});
  }finally{await w.h.stop()}
 }
});

// What a pass waits for: the conversion comes meanwhile.
const waits:[string,string,number[]][]=[['the list is read','/issues',[]],['an earlier entry opens','/issues/3',[3]],['its own pull request is read','/pulls/7',[]]];
for(const [what,path,pulls] of waits)test(`converted while ${what}: no review opens; with another webhook then, exactly one`,async()=>{
 for(const converted of [true,false]){
  const w=await world({pulls,agents:2});
  try{
   await w.node();
   const g=w.hold(path),p=w.check();
   await g.reached;
   if(converted)await w.convert();else await w.label();
   g.release();await p;
   expect(tasks(w.h)).toBe(converted?0:1);
   for(const n of pulls)expect(tasks(w.h,n)).toBe(1);
   if(converted)expect(await w.of()).toEqual(isDraft as any);
   await w.check();
   expect(tasks(w.h)).toBe(converted?0:1);
  }finally{await w.h.stop()}
 }
});

test('converted once the report is read, before the pass goes on: no review opens; with another webhook then, exactly one',async()=>{
 for(const converted of [true,false]){
  const w=await world();
  try{
   await w.node();
   const report=w.h.hub.backlog.report;
   w.h.hub.backlog.report=async(...a)=>{const r=await report(...a);w.h.hub.backlog.report=report;if(converted)await w.convert();else await w.label();return r};
   await w.check();
   expect(tasks(w.h)).toBe(converted?0:1);
  }finally{await w.h.stop()}
 }
});

test('reviewed at an older head, pushed to and converted: no new review; pushed to only, exactly one more',async()=>{
 for(const converted of [true,false]){
  const w=await world();
  try{
   w.h.db.insert('task',{repo,kind:'pr',number:7,ref:B,role:'review',title:'t',state:'done',created_at:1000,ended_at:1000,output:'Looked.'});
   expect((await w.of()).entry).toMatchObject({step:'review',courtesy:true});
   if(converted)await w.convert();else await w.label();
   if(converted)expect(await w.of()).toEqual(isDraft as any);
   await w.node();await w.check();
   expect(tasks(w.h)).toBe(converted?1:2);
  }finally{await w.h.stop()}
 }
});

test('converted with no webhook yet: the read before it opens refuses it, the next pass accounts it github-draft; an operator and the lead may still give it',async()=>{
 for(const who of ['operator','lead'] as const){
  const w=await world();
  try{
   await w.listed();
   // The hub never heard of it, or knows its head already.
   if(who==='operator')await w.label(1);
   w.change(2,{draft:true});
   await w.node();await w.check();
   expect(tasks(w.h)).toBe(0);
   expect(named(w.h)).toEqual([]);
   expect(await w.of()).toEqual(isDraft as any);
   // Known now: GitHub is not asked again on each pass.
   const reads=w.gh.calls.filter(c=>c.endsWith('/pulls/7')).length;
   await w.check();
   expect(w.gh.calls.filter(c=>c.endsWith('/pulls/7')).length).toBe(reads);
   if(who==='operator')await give(w.h,repo,7);else await w.h.tool(w.token,'item_give',{repo,number:7,role:'review',why:'Read it early.'});
   expect(tasks(w.h)).toBe(1);
  }finally{await w.h.stop()}
 }
});

test('converted in the second its last webhook is dated: the read refuses it and stands until the next webhook',async()=>{
 const w=await world();
 try{
  await w.listed();
  await w.label(1);
  w.change(1,{draft:true});
  await w.node();await w.check();
  expect(tasks(w.h)).toBe(0);
  expect(await w.of()).toEqual(isDraft as any);
  await w.send('converted_to_draft');
  expect(await w.of()).toEqual(isDraft as any);
  await w.ready(1);
  await w.check();
  expect(tasks(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

const again=async(w:World)=>{await w.check();expect(tasks(w.h)).toBe(1);await w.check();expect(tasks(w.h)).toBe(1)};
for(const rules of [false,true])test(`ready again, the built-in rules ${rules?'on':'off'}: exactly one review`,async()=>{
 // Converted with its webhook.
 const w=await world({rules});
 try{
  await w.listed();await w.convert();
  await w.node();await w.check();
  expect(tasks(w.h)).toBe(0);
  await w.ready();
  // The rule people-pr-review opens it on the webhook, else auto-fill on the next pass.
  expect(tasks(w.h)).toBe(rules?1:0);
  await again(w);
 }finally{await w.h.stop()}
 // Refused by the read alone, ready within the ten minutes a failed step waits.
 const x=await world({rules});
 try{
  await x.listed();x.change(1,{draft:true});
  await x.node();await x.check();
  expect(tasks(x.h)).toBe(0);
  x.pass(60_000);
  await x.ready();await again(x);
 }finally{await x.h.stop()}
 // Listed as a draft, ready inside the cache window.
 const y=await world({rules,draft:true});
 try{
  expect(await y.of()).toEqual(isDraft as any);
  await y.ready();
  await y.node();await again(y);
 }finally{await y.h.stop()}
});

test('ready again with its webhook missed: the later list says so, whether the draft was known from a webhook or from the read',async()=>{
 for(const webhook of [true,false]){
  const w=await world();
  try{
   await w.listed();
   if(webhook)await w.convert();else w.change(1,{draft:true});
   await w.node();await w.check();
   expect(await w.of()).toEqual(isDraft as any);
   w.change(2,{draft:false});
   await w.check();
   expect(tasks(w.h)).toBe(0);
   w.pass(6*60_000);
   await again(w);
  }finally{await w.h.stop()}
 }
});

test('what the hub knows with no date from GitHub does not go before the list',async()=>{
 for(const draft of [true,false]){
  const w=await world({draft});
  try{
   // A comment names no draft, or (draft here) says the opposite of the list; it dates no pull request.
   const c={...w.gh.payload('created',repo,7,{sender:frank}) as any};
   delete c.pull_request;
   await w.h.webhook('issue_comment',{...c,issue:{number:7,title:'Change 7',state:'open',labels:[],user:frank,pull_request:{},draft:!draft},comment:{id:1,user:frank,body:'Still on it.'}});
   expect(w.h.db.get<any>('item',{repo,number:7},{cols:['draft','pr_observation']})).toEqual({draft:draft?0:1,pr_observation:null});
   if(draft)expect(await w.of()).toEqual(isDraft as any);
   await w.node();await w.check();
   expect(tasks(w.h)).toBe(draft?0:1);
  }finally{await w.h.stop()}
 }
});

test('GitHub not answering: a failed list keeps the conversion and the way back; a failed read of a ready one opens nothing and is tried again after ten minutes',async()=>{
 const w=await world();
 try{
  await w.listed();await w.convert();
  w.gh.limits.fail={call:`GET /repos/${repo}/issues?`,status:500,times:100};
  w.pass(6*60_000);
  expect(await w.of()).toEqual(isDraft as any);
  await w.node();await w.check();
  expect(tasks(w.h)).toBe(0);
  await w.ready();
  w.gh.limits.fail={call:`GET /repos/${repo}/pulls/7`,status:502,times:1};
  await w.check();await w.check();
  expect(tasks(w.h)).toBe(0);
  expect(events(w.h,'hub.underused').at(-1).top).toMatchObject([{number:7,not_autofilled:'failed'}]);
  w.pass(11*60_000);
  await again(w);
 }finally{await w.h.stop()}
});

test('a skip stands through a conversion and ready again at the same head; not skipped, one review opens',async()=>{
 for(const skip of [true,false]){
  const w=await world();
  try{
   await w.listed();
   if(skip)expect((await w.h.tool(w.token,'backlog_decide',{decisions:[{repo,number:7,decision:'skip',why:'Not ours.'}]})).decisions[0].error).toBeUndefined();
   await w.convert();
   await w.node();await w.check();
   expect(await w.of()).toEqual(isDraft as any);
   await w.ready();
   await w.check();await w.check();
   expect(tasks(w.h)).toBe(skip?0:1);
   if(skip)expect((await w.of()).reason).toBe('decided');
  }finally{await w.h.stop()}
 }
});

test('with people-pr-review off no review opens, converted and ready again or not',async()=>{
 for(const converted of [true,false]){
  const w=await world({rules:true});
  try{
   w.h.db.insert('project_setting',{repo:'',key:'rule:people-pr-review',value:'off',updated_at:1});
   await w.listed();
   if(converted){await w.convert();await w.ready()}
   await w.node();await w.check();
   expect(tasks(w.h)).toBe(0);
   expect((await w.of()).reason).toBe('rule-off');
  }finally{await w.h.stop()}
 }
});

test('a newer read that says ready ends what an earlier read said; an older one, or one of the same second, does not',async()=>{
 const w=await world();
 try{
  await w.listed();
  const drafted=(minute?:number,draft=false)=>w.h.hub.backlog.drafted(repo,7,minute===undefined?undefined:{draft,updated_at:at(minute)});
  expect(drafted()).toBe(false);
  expect(drafted(2,true)).toBe(true);
  for(const minute of [1,2])expect(drafted(minute)).toBe(true);
  expect(drafted()).toBe(true);
  expect(drafted(3)).toBe(false);
  expect(drafted()).toBe(false);
 }finally{await w.h.stop()}
});

// A webhook delivered after a later-dated one: item-events.ts keeps the later one's draft flag (#242).
// #7 goes from one state (minute 1) to the other (minute 2). Returns the webhook of minute 1, to deliver late.
const older=(w:World,action:string,draft:boolean)=>{
 w.change(1,{draft});
 const p=structuredClone(w.gh.payload(action,repo,7,{sender:frank}));
 return ()=>w.h.webhook('pull_request',p);
};

for(const cached of [true,false])test(`converted, then an older labeled arrives, the list ${cached?'cached':'not read yet'}: not listed, no review opens; not converted, exactly one`,async()=>{
 for(const converted of [true,false]){
  const w=await world({lead:true,issues:[1]});
  try{
   if(cached)await w.listed();
   const late=older(w,'labeled',false);
   if(converted)await w.convert(2);else await w.label(2);
   await late();
   const now=await w.of();
   if(converted)expect(now).toEqual(isDraft as any);else expect(now.entry).toMatchObject({step:'triage'});
   await w.node();await w.check();
   expect(named(w.h).sort()).toEqual(converted?[1]:[1,7]);
  }finally{await w.h.stop()}
  // The same with no lead, so that auto-fill opens what it may.
  const x=await world();
  try{
   if(cached)await x.listed();
   const late=older(x,'labeled',false);
   if(converted)await x.convert(2);else await x.label(2);
   await late();
   await x.node();await x.check();await x.check();
   expect(tasks(x.h)).toBe(converted?0:1);
   // Known from the webhooks: GitHub is not even asked for it.
   if(converted)expect(x.gh.calls.filter(c=>c.endsWith('/pulls/7'))).toEqual([]);
  }finally{await x.h.stop()}
 }
});

test('converted, then an older labeled, both while its own pull request is read: no review opens; not converted, exactly one',async()=>{
 for(const converted of [true,false]){
  const w=await world();
  try{
   await w.node();
   const g=w.hold('/pulls/7'),p=w.check();
   await g.reached;
   const late=older(w,'labeled',false);
   if(converted)await w.convert(2);else await w.label(2);
   await late();
   g.release();await p;
   expect(tasks(w.h)).toBe(converted?0:1);
   if(converted)expect(await w.of()).toEqual(isDraft as any);
   await w.check();
   expect(tasks(w.h)).toBe(converted?0:1);
  }finally{await w.h.stop()}
 }
});

for(const rules of [false,true])test(`ready again, then the older conversion arrives, the built-in rules ${rules?'on':'off'}: exactly one review; still a draft, none`,async()=>{
 for(const ready of [true,false]){
  const w=await world({rules,draft:true});
  try{
   expect(await w.of()).toEqual(isDraft as any);
   const late=older(w,'converted_to_draft',true);
   if(ready)await w.ready(2);
   await late();
   if(ready&&!rules)expect((await w.of()).entry).toMatchObject({step:'triage'});
   await w.node();await w.check();await w.check();
   expect(tasks(w.h)).toBe(ready?1:0);
  }finally{await w.h.stop()}
 }
});
