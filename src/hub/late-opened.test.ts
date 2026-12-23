import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type FakeGitHub,type StartedHub} from './testing';

// The first `opened` webhook of a pull request, delivered after a newer one (#247, github-events.ts missedOpening):
// it changes nothing the hub records of the pull request, but the rules on pull_request.opened that were never
// asked still open their roles, each once, on the pull request as it is now.

const repo='octo/project',user={id:42,login:'maintainer'};
const h1='1'.repeat(40),h2='2'.repeat(40),h3='3'.repeat(40);
const iso=(t:number)=>new Date(1000*t).toISOString();

// read: called with the path of each GitHub request before it is answered.
type World={gh:FakeGitHub,h:StartedHub,op:string,read?:(path:string)=>Promise<void>};
async function world(f:(w:World)=>Promise<void>,numbers=[7]){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 for(const number of numbers)gh.items.get(repo)!.push({number,title:'A change',labels:[],user,pr:{head:h1,headRef:`b${number}`}});
 const answer=gh.fetch;
 let w:World|null=null;
 gh.fetch=(async(input:any,init:any)=>{await w?.read?.(new URL(String(input?.url??input)).pathname);return answer(input,init)}) as typeof gh.fetch;
 const h=await startHub({fake:gh,backlog:{refreshMs:0,minMs:0}});
 h.db.upsert('projects',{repo_id:100,full_name:repo,installation_id:9,active:1,synced_at:0});
 const op=h.token();
 await h.tool(op,'role_define',{name:'audit-a',prompt:'Audit a.'});
 w={gh,h,op};
 try{await f(w)}finally{await w.h.stop()}
}
// A webhook about the pull request as GitHub had it at second t (null: no updated_at), with these fields.
async function send(w:World,action:string,number:number,t:number|null,pr:Record<string,any>={},extra:Record<string,unknown>={}){
 const payload:any=w.gh.payload(action,repo,number,{sender:user}),p=payload.pull_request;
 Object.assign(p,pr,{labels:(pr.labels??[]).map((name:string)=>({name})),head:{...p.head,sha:pr.head??h1},base:{...p.base,ref:pr.base??'main'}});
 if(t===null)delete p.updated_at;else p.updated_at=iso(t);
 const r=await w.h.webhook('pull_request',{...payload,...extra});
 expect(r.status).toBe(200);
 return ((await r.json()) as {result:string}).result;
}
const labeled=(w:World,number:number,t:number|null,label='x',pr:Record<string,any>={})=>send(w,'labeled',number,t,{labels:[label],...pr},{label:{name:label}});
// The delayed webhook: what it says of labels, draft and base is long out of date.
const opened=(w:World,number=7,pr:Record<string,any>={})=>send(w,'opened',number,2,{labels:['hold'],draft:true,base:'stale-base',...pr});
async function comment(w:World,number:number,by=user,t:number|null=null){
 const issue={...t===null?{}:{updated_at:iso(t)},number,title:'A change',state:'open',labels:[],user,html_url:`https://github.com/${repo}/pull/${number}`,pull_request:{}};
 expect((await w.h.webhook('issue_comment',{...w.gh.payload('created',repo,number,{sender:by}),pull_request:undefined,issue,comment:{id:600+number,user:by,body:'Please look again',html_url:issue.html_url}})).status).toBe(200);
}
const rule=(w:World,name:string,on:string|string[],role:string,when:Record<string,unknown>={})=>w.h.tool(w.op,'rule_define',{name,on,roles:[{role}],when});
const row=(w:World,number=7)=>w.h.db.get<Record<string,unknown>>('item',{repo,number});
// What the bus was told of items and results so far.
const told=(w:World)=>w.h.db.find<{type:string}>('event',{},{order:'seq',cols:['type']}).filter(e=>/^(item|result)\./.test(e.type)).length;
const tasks=(w:World,number=7)=>w.h.db.find<{role:string,ref:string,base:string,state:string}>('task',{repo,number},{order:'id',cols:['role','ref','base','state']}).map(t=>[t.role,t.ref,t.base,t.state]);
// How often a late opening of it was judged.
const judged=(w:World,number=7)=>w.h.db.find('event',{type:'rule.late_opening',subject:`${repo}#${number}`}).length;
// Delivers it, and expects the item and what was told of it untouched.
async function quietly(w:World,number:number,deliver:()=>Promise<string>){
 const before=row(w,number),n=told(w),result=await deliver();
 expect([number,row(w,number)]).toEqual([number,before]);
 expect([number,told(w)]).toEqual([number,n]);
 return result;
}
const eligible={not_labels:['hold'],base:['main']};

test('a first opened delivered after a newer webhook opens each opening role once, at the known head and base, and records nothing (#247)',()=>
 world(async w=>{
  await rule(w,'on-open','pull_request.opened','review',eligible);
  await rule(w,'on-open-too','pull_request.opened','audit-a',eligible);
  await labeled(w,7,3);
  expect(tasks(w)).toEqual([]);
  expect(await quietly(w,7,()=>opened(w))).toMatch(/^stale; rules on-open:\d+ on-open-too:\d+$/);
  const once=[['review',h1,'main','open'],['audit-a',h1,'main','open']];
  expect(tasks(w)).toEqual(once);
  for(let i=0;i<2;i++)expect(await quietly(w,7,()=>opened(w))).toBe('stale');
  // Sent again after a push and a label change: the role was opened, at whatever head.
  await send(w,'synchronize',7,4,{head:h2});
  expect(await quietly(w,7,()=>opened(w))).toBe('stale');
  expect(tasks(w)).toEqual(once);
  // The head moved, and the base changed, before the first opened came.
  await send(w,'synchronize',8,3,{head:h2});
  await send(w,'edited',8,4,{head:h3,base:'main'});
  for(let i=0;i<2;i++)await quietly(w,8,()=>opened(w,8));
  expect(tasks(w,8)).toEqual([['review',h3,'main','open'],['audit-a',h3,'main','open']]);
 },[7,8]));

test('an opened that came in order, or in the same second, is handled once: sent again it opens and supersedes nothing (#247)',()=>
 world(async w=>{
  await rule(w,'on-open','pull_request.opened','review',eligible);
  // In order, then a push.
  expect(await send(w,'opened',7,2)).toMatch(/^rules on-open:/);
  await labeled(w,7,3);
  expect(await quietly(w,7,()=>opened(w))).toBe('stale');
  await send(w,'synchronize',7,4,{head:h2});
  expect(await quietly(w,7,()=>opened(w))).toBe('stale');
  expect(tasks(w)).toEqual([['review',h1,'main','open']]);
  // In order while a label excluded it: taking the label off is no opening, nor is the webhook sent again.
  await send(w,'opened',8,2,{labels:['hold']});
  await send(w,'unlabeled',8,3,{},{label:{name:'hold'}});
  expect(await quietly(w,8,()=>opened(w,8))).toBe('stale');
  expect(tasks(w,8)).toEqual([]);
  // The same when only a comment showed the label gone: neither told nor opened again.
  await send(w,'opened',10,2,{labels:['hold']});
  await comment(w,10,user,3);
  expect(JSON.parse(String(row(w,10)!.labels))).toEqual([]);
  for(let i=0;i<2;i++)expect(await quietly(w,10,()=>opened(w,10))).toBe('stale');
  expect(tasks(w,10)).toEqual([]);
  // A comment that came before the first opened does not stand for it.
  await comment(w,11,user,3);
  expect(await opened(w,11,{base:'main'})).toMatch(/^rules on-open:/);
  expect(await quietly(w,11,()=>opened(w,11,{base:'main'}))).toBe('stale');
  expect(tasks(w,11)).toEqual([['review',h1,'main','open']]);
  // The same second: the order they came in.
  await labeled(w,9,2);
  await send(w,'opened',9,2,{labels:['x']});
  await send(w,'opened',9,2,{labels:['x']});
  expect(tasks(w,9)).toEqual([['review',h1,'main','open']]);
 },[7,8,9,10,11]));

test('a late opened opens nothing on a pull request that is not eligible now, whatever its payload says (#247)',()=>
 world(async w=>{
  await rule(w,'on-open','pull_request.opened','review',eligible);
  const now:[number,()=>Promise<unknown>][]=[
   [10,()=>send(w,'closed',10,3,{state:'closed',merged:false})],
   [11,()=>send(w,'closed',11,3,{state:'closed',merged:true})],
   [12,()=>send(w,'converted_to_draft',12,3,{draft:true})],
   [13,()=>labeled(w,13,3,'hold')],
   [14,()=>send(w,'edited',14,3,{base:'release'})],
   // Two of the same second disagree on the base; one without updated_at; no observation, as an older hub left it.
   [15,async()=>{await labeled(w,15,3);await send(w,'edited',15,3,{base:'release'})}],
   [16,async()=>{await labeled(w,16,3);await labeled(w,16,null)}],
   [17,async()=>{await labeled(w,17,3);w.h.db.update('item',{repo,number:17},{pr_observation:null})}],
  ];
  for(const [number,newer] of now){
   await newer();
   expect([number,await quietly(w,number,()=>opened(w,number,{labels:[],draft:false,base:'main'}))]).toEqual([number,'stale']);
   expect([number,tasks(w,number)]).toEqual([number,[]]);
  }
  // Paused: nothing.
  await labeled(w,18,3);
  await w.h.tool(w.op,'project_set',{repo,active:false});
  expect(await quietly(w,18,()=>opened(w,18))).toBe('stale');
  expect(tasks(w,18)).toEqual([]);
  // A late opening is judged once: what stood against it goes, and the webhook sent again opens nothing, as after
  // an opening that came in order. Each was judged, whatever kept it from opening.
  await w.h.tool(w.op,'project_set',{repo,active:true});
  await send(w,'edited',12,4,{draft:false});
  await send(w,'unlabeled',13,4,{},{label:{name:'hold'}});
  await send(w,'edited',14,4,{base:'main'});
  for(const number of [15,16,17])await send(w,'edited',number,4);
  await labeled(w,19,3,'hold');
  await opened(w,19);
  await comment(w,19,user,4);
  expect(JSON.parse(String(row(w,19)!.labels))).toEqual([]);
  // Also by a hub that started again on the same database.
  await w.h.stop();
  w.h=await startHub({db:w.h.db,fake:w.gh,backlog:{refreshMs:0,minMs:0}});
  for(const number of [12,13,14,15,16,17,18,19]){
   for(let i=0;i<2;i++)expect([number,await quietly(w,number,()=>opened(w,number))]).toEqual([number,'stale']);
   expect([number,tasks(w,number)]).toEqual([number,[]]);
  }
  for(const number of [...now.map(([n])=>n),18,19])expect([number,judged(w,number)]).toEqual([number,1]);
 },[10,11,12,13,14,15,16,17,18,19]));

test('a late opened opens no role the pull request had at any head, and another role\'s task does not hide the missing one (#247)',()=>
 world(async w=>{
  await rule(w,'on-open','pull_request.opened','review');
  await rule(w,'on-push',['pull_request.opened','pull_request.synchronize'],'audit-a');
  // Given at the first head, cancelled there, and the head moved: the audit runs at the new one.
  await labeled(w,7,3);
  await give(w.h,repo,7,'review');
  w.h.hub.coord.cancelItem(repo,7,'cancelled','review');
  await send(w,'synchronize',7,4,{head:h2});
  const had=[['review',h1,'main','cancelled'],['audit-a',h2,'main','open']];
  expect(tasks(w)).toEqual(had);
  expect(await quietly(w,7,()=>opened(w))).toBe('stale');
  expect(tasks(w)).toEqual(had);
  // Only the audit was opened, by the push.
  await send(w,'synchronize',8,3,{head:h2});
  expect(tasks(w,8)).toEqual([['audit-a',h2,'main','open']]);
  for(let i=0;i<2;i++)await quietly(w,8,()=>opened(w,8));
  expect(tasks(w,8)).toEqual([['audit-a',h2,'main','open'],['review',h2,'main','open']]);
 },[7,8]));

test('a late opened whose pull request changes while a rule reads its changed files goes by what it is then (#247)',()=>
 world(async w=>{
  await rule(w,'on-open','pull_request.opened','review',{...eligible,paths:['src/**']});
  const during=new Map<number,()=>Promise<unknown>>([
   [10,()=>send(w,'closed',10,6,{state:'closed',merged:false})],
   [11,()=>send(w,'closed',11,6,{state:'closed',merged:true})],
   [12,()=>labeled(w,12,6,'hold')],
   [13,()=>w.h.tool(w.op,'project_set',{repo,active:false})],
   [14,()=>send(w,'synchronize',14,6,{head:h2})],
   [15,()=>opened(w,15)],
  ]);
  const reads:number[]=[];
  w.read=async path=>{
   const number=Number(/\/pulls\/(\d+)\/files$/.exec(path)?.[1]);
   if(!number)return;
   reads.push(number);
   w.gh.files.set(`${repo}#${number}`,[{filename:'src/a.ts',status:'modified',additions:1,deletions:0}]);
   const change=during.get(number);
   during.delete(number);
   await change?.();
  };
  for(const number of [10,11,12,13]){
   await labeled(w,number,3);
   expect([number,await opened(w,number)]).toEqual([number,'stale']);
   expect([number,reads.includes(number),tasks(w,number)]).toEqual([number,true,[]]);
  }
  await w.h.tool(w.op,'project_set',{repo,active:true});
  // Judged, so not again once the label is gone or the project on.
  await send(w,'unlabeled',12,7,{},{label:{name:'hold'}});
  for(const number of [12,13]){
   expect([number,await quietly(w,number,()=>opened(w,number))]).toEqual([number,'stale']);
   expect([number,tasks(w,number)]).toEqual([number,[]]);
  }
  // A push meanwhile: at the new head only. The same webhook meanwhile: once.
  await labeled(w,14,3);
  await opened(w,14);
  expect(tasks(w,14)).toEqual([['review',h2,'main','open']]);
  await labeled(w,15,3);
  await opened(w,15);
  expect(tasks(w,15)).toEqual([['review',h1,'main','open']]);
  // The same webhook meanwhile, judged with the label on; the label then goes: the first opens nothing either.
  const release=Promise.withResolvers<void>(),reading=Promise.withResolvers<void>();
  during.set(16,()=>{reading.resolve();return release.promise});
  await labeled(w,16,3);
  const first=opened(w,16);
  await reading.promise;
  await labeled(w,16,6,'hold');
  expect(await opened(w,16)).toBe('stale');
  await send(w,'unlabeled',16,7,{},{label:{name:'hold'}});
  release.resolve();
  expect(await first).toBe('stale');
  expect([tasks(w,16),judged(w,16)]).toEqual([[],1]);
 },[10,11,12,13,14,15,16]));

test('a late opened does not open a role the lead decided on while that decision stands (#247)',()=>
 world(async w=>{
  const lead=createToken(w.h.db,'lead',Date.now(),'lead','morsel-ray');
  await w.h.tool(w.op,'role_define',{name:'review',prompt:'Review.'});
  await rule(w,'on-open','pull_request.opened','review');
  for(const [number,d] of [[7,{decision:'skip'}],[8,{decision:'defer',until:[iso(Date.now()/1000+3600)]}]] as const){
   await labeled(w,number,3);
   expect((await w.h.tool(lead,'backlog_decide',{decisions:[{repo,number,...d,why:'Not wanted now.'}]})).decisions).toEqual([expect.objectContaining({number,next_role:'review',decision:d.decision})]);
   for(let i=0;i<2;i++)expect(await quietly(w,number,()=>opened(w,number))).toMatch(/^stale/);
   expect([number,tasks(w,number)]).toEqual([number,[]]);
  }
  // No decision: the control.
  await labeled(w,9,3);
  for(let i=0;i<2;i++)await quietly(w,9,()=>opened(w,9));
  expect(tasks(w,9)).toEqual([['review',h1,'main','open']]);
  // A decision on the review says nothing of another role.
  await rule(w,'on-open-too','pull_request.opened','audit-a');
  await labeled(w,10,3);
  await w.h.tool(lead,'backlog_decide',{decisions:[{repo,number:10,decision:'skip',why:'Not wanted now.'}]});
  await quietly(w,10,()=>opened(w,10));
  expect(tasks(w,10)).toEqual([['audit-a',h1,'main','open']]);
  // A person's word ends the skip (turns.ts), which is no opening either: the webhook sent again opens nothing.
  await Bun.sleep(5);
  await comment(w,7);
  for(let i=0;i<2;i++)expect(await quietly(w,7,()=>opened(w))).toBe('stale');
  expect(tasks(w)).toEqual([]);
 },[7,8,9,10]));

test('a reopening that came first does not stand for the opening it overtook (#247)',()=>
 world(async w=>{
  await rule(w,'on-open','pull_request.opened','review',eligible);
  await send(w,'reopened',7,5,{labels:['hold']});
  await send(w,'unlabeled',7,6,{},{label:{name:'hold'}});
  for(let i=0;i<2;i++)await quietly(w,7,()=>opened(w));
  expect(tasks(w)).toEqual([['review',h1,'main','open']]);
  // The reopening opened the review: nothing is missing.
  await send(w,'reopened',8,5);
  expect(tasks(w,8)).toHaveLength(1);
  expect(await quietly(w,8,()=>opened(w,8))).toBe('stale');
  expect(tasks(w,8)).toHaveLength(1);
 },[7,8]));
