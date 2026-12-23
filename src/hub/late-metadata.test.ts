import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';
import {TABLES} from './tables';
import {fakeGitHub,give,startHub,type FakeGitHub,type StartedHub} from './testing';

// Pull request webhooks and reads delivered late (#242, item-events.ts keep and current, github-events.ts
// ruleEvent): one older than what the hub knows leaves the title, labels and draft it knows, and opens only
// what the pull request as it is now still allows, at the head and base the hub knows.

const repo='octo/project',user={id:42,login:'maintainer'};
const h1='1'.repeat(40),h2='2'.repeat(40),h3='3'.repeat(40);
const iso=(t:number)=>new Date(1000*t).toISOString();

// read: called with the path of each GitHub request before it is answered.
type World={gh:FakeGitHub,h:StartedHub,op:string,read?:(path:string)=>Promise<void>};
async function world(f:(w:World)=>Promise<void>,numbers=[7],db?:Rdb){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 for(const number of numbers)gh.items.get(repo)!.push({number,title:'Old title',labels:[],user,pr:{head:h1,headRef:`b${number}`}});
 const answer=gh.fetch;
 let w:World|null=null;
 gh.fetch=(async(input:any,init:any)=>{await w?.read?.(new URL(String(input?.url??input)).pathname);return answer(input,init)}) as typeof gh.fetch;
 const h=await startHub({fake:gh,...db?{db}:{}});
 h.db.upsert('projects',{repo_id:100,full_name:repo,installation_id:9,active:1,synced_at:0});
 const op=h.token();
 await h.tool(op,'role_define',{name:'audit-a',prompt:'Audit a.'});
 w={gh,h,op};
 try{await f(w)}finally{await h.stop()}
}
// The pull request as GitHub had it at second t (null: no updated_at), with these fields.
function pull(w:World,number:number,t:number|null,pr:Record<string,any>={}){
 const p:any=(w.gh.payload('opened',repo,number) as any).pull_request;
 Object.assign(p,{base:{...p.base,ref:'main'}},t===null?{}:{updated_at:iso(t)},pr);
 if(t===null)delete p.updated_at;
 if(Array.isArray(pr.labels))p.labels=pr.labels.map((n:string)=>({name:n}));
 if(typeof pr.head==='string')p.head={...p.head,sha:pr.head};
 if(typeof pr.base==='string')p.base={...p.base,ref:pr.base};
 return p;
}
async function result(r:Response){expect(r.status).toBe(200);return ((await r.json()) as {result:string}).result}
const send=(w:World,action:string,number:number,t:number|null,pr:Record<string,any>={},extra:Record<string,unknown>={})=>
 w.h.webhook('pull_request',{...w.gh.payload(action,repo,number,{sender:user}),pull_request:pull(w,number,t,pr),...extra}).then(result);
const labeled=(w:World,number:number,t:number|null,label:string,pr:Record<string,any>={})=>send(w,'labeled',number,t,{labels:[label],...pr},{label:{name:label}});
const review=(w:World,number:number,t:number|null,pr:Record<string,any>={})=>w.h.webhook('pull_request_review',{...w.gh.payload('submitted',repo,number,{sender:user}),
 pull_request:pull(w,number,t,pr),review:{id:500+number,user,state:'commented',body:'Looks fine',commit_id:pr.head??h1}}).then(result);
function comment(w:World,number:number,t:number|null,pr:Record<string,any>={}){
 const p=pull(w,number,t,pr);
 const issue={number,title:p.title,state:p.state,labels:p.labels,user,html_url:p.html_url,pull_request:{html_url:p.html_url},...t===null?{}:{updated_at:iso(t)}};
 return w.h.webhook('issue_comment',{...w.gh.payload('created',repo,number,{sender:user}),pull_request:undefined,issue,comment:{id:600+number,user,body:'A comment',html_url:p.html_url}}).then(result);
}
const row=(w:World,number=7)=>{const {updated_at:_,...r}=w.h.db.get<Record<string,unknown>>('item',{repo,number})!;return r};
const events=(w:World,type:string)=>w.h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const last=(w:World,type:string,number=7)=>events(w,type).filter(e=>e.number===number).at(-1);
const tasks=(w:World,number?:number)=>w.h.db.find<{id:number,number:number,role:string,ref:string,base:string,title:string,state:string,stale_at:number|null}>('task',{},{order:'id',cols:['id','number','role','ref','base','title','state','stale_at']})
 .filter(t=>number===undefined||t.number===number);
const rule=(w:World,name:string,on:string,role:string,when:Record<string,unknown>={})=>w.h.tool(w.op,'rule_define',{name,on,roles:[{role}],when});
async function settled(w:World){for(let i=0;i<5;i++){await Bun.sleep(5);await w.h.hub.prs.idle()}}

test('an older pull_request, review or comment webhook leaves what a newer one set, and its event carries the newer title, labels and draft (#242)',()=>
 world(async w=>{
  expect(await send(w,'edited',7,4,{title:'New title',labels:['b'],draft:true,head:h2})).toBe('updated');
  const known=row(w);
  expect(known).toMatchObject({title:'New title',labels:'["b"]',draft:1,state:'open',merged:0,head:h2,head_at:4000,meta_at:4000});
  const newer={title:'New title',labels:['b'],draft:true};
  const old={title:'Old title',labels:['a'],draft:false,head:h1};
  await labeled(w,7,2,'a',old);
  expect(row(w)).toEqual(known);
  expect(last(w,'item.updated')).toMatchObject({action:'labeled',label:'a',...newer,head:h2,older_head:h1});
  await review(w,7,2,old);
  expect(row(w)).toEqual(known);
  expect(last(w,'item.reviewed')).toMatchObject(newer);
  await comment(w,7,2,old);
  expect(row(w)).toEqual(known);
  expect(last(w,'item.commented')).toMatchObject(newer);
  // After a newer merge, an older webhook that saw it open changes neither its state nor its merge.
  await send(w,'closed',7,5,{state:'closed',merged:true,title:'Merged title',labels:['m'],draft:false,head:h2});
  const merged=row(w);
  expect(merged).toMatchObject({title:'Merged title',labels:'["m"]',draft:0,state:'closed',merged:1,head:h2});
  for(const f of [()=>labeled(w,7,3,'a',old),()=>review(w,7,3,old),()=>comment(w,7,3,old),()=>send(w,'edited',7,3,{...old,title:'Edited late'})]){
   await f();
   expect(row(w)).toEqual(merged);
  }
  const told={title:'Merged title',labels:['m'],draft:false,state:'closed',merged:true};
  expect(last(w,'item.updated')).toMatchObject({action:'edited',...told});
  expect(last(w,'item.reviewed')).toMatchObject(told);
  expect(last(w,'item.commented')).toMatchObject(told);
 }));

test('newer and equal-time webhooks apply in order; an equal or older read keeps the known values; a payload without updated_at only on a pull request never timed (#242)',()=>
 world(async w=>{
  await labeled(w,7,2,'a',{title:'Two'});
  expect(row(w)).toMatchObject({title:'Two',labels:'["a"]',draft:0,meta_at:2000});
  await send(w,'converted_to_draft',7,3,{title:'Three',labels:['a','b'],draft:true});
  expect(row(w)).toMatchObject({title:'Three',labels:'["a","b"]',draft:1,meta_at:3000});
  // Two of the same second: the later to arrive stands.
  await send(w,'edited',7,3,{title:'Three again',labels:['c'],draft:true});
  expect(row(w)).toMatchObject({title:'Three again',labels:'["c"]',draft:1,meta_at:3000});
  // A newer comment's title and labels are taken too, and time them.
  await comment(w,7,4,{title:'Four',labels:['d']});
  expect(row(w)).toMatchObject({title:'Four',labels:'["d"]',draft:1,meta_at:4000});
  await send(w,'edited',7,3,{title:'Late',labels:[],draft:false});
  expect(row(w)).toMatchObject({title:'Four',labels:'["d"]',draft:1});
  // A read of the API (Kinetic's own publication reads the pull request) of the same second keeps what is known.
  await rule(w,'opened','pull_request.opened','review');
  const read=(t:number,title:string)=>{
   const i=w.gh.items.get(repo)!.find(i=>i.number===7)!;
   Object.assign(i,{title,labels:[]});i.pr!.draft=false;i.pr!.updatedAt=iso(t);
  };
  const published=async()=>{
   const from=w.gh.calls.length;
   w.h.hub.store.write(emit=>emit('task.published','1',{url:`https://github.com/${repo}/pull/7`,kind:'pull_request'},true));
   for(let i=0;i<100&&!w.gh.calls.slice(from).some(c=>c.startsWith(`GET /repos/${repo}/pulls/7`));i++)await Bun.sleep(5);
   await settled(w);
  };
  read(4,'Read same second');
  await published();
  expect(row(w)).toMatchObject({title:'Four',labels:'["d"]',draft:1,meta_at:4000});
  read(1,'Read older');
  await published();
  expect(row(w)).toMatchObject({title:'Four',labels:'["d"]',draft:1,meta_at:4000});
  expect(tasks(w)).toEqual([]);   // the known draft excludes it
  // A webhook without updated_at on a pull request that has a time changes nothing of them.
  await labeled(w,7,null,'z',{title:'Untimed',draft:false});
  expect(row(w)).toMatchObject({title:'Four',labels:'["d"]',draft:1,meta_at:4000});
  // A newer read is taken.
  read(6,'Read newer');
  await published();
  expect(row(w)).toMatchObject({title:'Read newer',labels:'[]',draft:0,meta_at:6000});
  expect(tasks(w).map(t=>[t.number,t.role,t.ref])).toEqual([[7,'review',h1]]);
 },[7]));

test('a pull request never timed takes payloads without updated_at in the order they come (#242)',()=>
 world(async w=>{
  await labeled(w,8,null,'a',{title:'First'});
  expect(row(w,8)).toMatchObject({title:'First',labels:'["a"]',draft:0,meta_at:null});
  await send(w,'converted_to_draft',8,null,{title:'Second',labels:['b'],draft:true});
  expect(row(w,8)).toMatchObject({title:'Second',labels:'["b"]',draft:1,meta_at:null});
  // Once timed, an untimed one no longer changes them.
  await send(w,'edited',8,5,{title:'Timed',labels:['c'],draft:false});
  await send(w,'edited',8,null,{title:'Untimed',labels:[],draft:true});
  expect(row(w,8)).toMatchObject({title:'Timed',labels:'["c"]',draft:0,meta_at:5000});
 },[8]));

test('an older labeled or ready_for_review webhook opens nothing the pull request as it is now excludes (#242)',()=>
 world(async w=>{
  const when={not_labels:['hold'],base:['main']};
  await rule(w,'on-go','pull_request.labeled:go','review',when);
  await rule(w,'on-ready','pull_request.opened','audit-a',when);
  // What came after the delayed webhooks, one pull request each.
  const now:[number,()=>Promise<string>][]=[
   [10,()=>send(w,'closed',10,4,{state:'closed',merged:false,labels:['go']})],
   [11,()=>send(w,'closed',11,4,{state:'closed',merged:true,labels:['go']})],
   [12,()=>send(w,'converted_to_draft',12,4,{draft:true,labels:['go']})],
   [13,()=>labeled(w,13,4,'hold',{labels:['go','hold']})],
   [14,()=>send(w,'unlabeled',14,4,{labels:[]},{label:{name:'go'}})],
   [15,()=>send(w,'edited',15,4,{base:'release',labels:['go']},{changes:{base:{ref:{from:'main'}}}})],
  ];
  for(const [number,newer] of now){
   await newer();
   const known=row(w,number);
   expect(await labeled(w,number,2,'go')).toBe('ignored');
   // A label taken off says nothing about being ready for review: only the labeled webhook is the label's.
   if(number!==14)expect(await send(w,'ready_for_review',number,2,{labels:['go'],draft:false})).toBe('ignored');
   expect(row(w,number)).toEqual(known);
  }
  await settled(w);
  expect(tasks(w)).toEqual([]);
  expect(events(w,'rule.fired')).toEqual([]);
 },[10,11,12,13,14,15]));

test('an older labeled webhook whose label is still there opens its task once, at the known head and base (#242)',()=>
 world(async w=>{
  await rule(w,'on-go','pull_request.labeled:go','review',{not_labels:['hold'],base:['main']});
  await rule(w,'on-ready','pull_request.opened','audit-a',{base:['main']});
  await send(w,'synchronize',7,4,{title:'Renamed',labels:['go','other'],head:h2});
  expect(await labeled(w,7,2,'go',{head:h1,base:'stale-base'})).toMatch(/^rules on-/);
  await labeled(w,7,2,'go',{head:h1,base:'stale-base'});
  expect(await send(w,'ready_for_review',7,3,{head:h1,labels:['go']})).toMatch(/^rules on-/);
  await send(w,'ready_for_review',7,3,{head:h1,labels:['go']});
  await settled(w);
  expect(tasks(w).map(t=>[t.number,t.role,t.ref,t.base])).toEqual([[7,'review',h2,'main'],[7,'audit-a',h2,'main']]);
  // The label of the same second as the known head: the order things came in.
  await labeled(w,7,4,'go',{head:h2,labels:['go']});
  expect(tasks(w)).toHaveLength(2);
 }));

test('when the state or base cannot be established, nothing opens, but a push still makes older results stale (#242)',()=>
 world(async w=>{
  await rule(w,'on-go','pull_request.labeled:go','review');
  await rule(w,'on-push','pull_request.synchronize','audit-a');
  const done=(number:number,ref:string)=>w.h.db.insert('task',{repo,number,kind:'pr',role:'fix',state:'done',title:'Fix',ref,base:'main',created_at:1,ended_at:2}).id;
  // #7: two webhooks of the same second disagree on the base.
  await labeled(w,7,4,'x',{labels:['go']});
  await send(w,'edited',7,4,{base:'release',labels:['go']});
  expect(JSON.parse(String(row(w).pr_observation))).toMatchObject({conflict:true,at:4000});
  const a=done(7,h1);
  expect(await labeled(w,7,4,'go',{labels:['go']})).toBe('ignored');
  expect(await send(w,'synchronize',7,4,{labels:['go'],head:h2})).toBe('ignored');
  expect(row(w).head).toBe(h2);
  // #8: a pull request with a time, then webhooks without one.
  await send(w,'edited',8,4,{labels:['go']});
  const b=done(8,h1);
  expect(await labeled(w,8,null,'go',{labels:['go']})).toBe('ignored');
  expect(await send(w,'synchronize',8,null,{labels:['go'],head:h3})).toBe('ignored');
  expect(row(w,8).head).toBe(h3);
  await settled(w);
  expect(tasks(w).filter(t=>t.id!==a&&t.id!==b)).toEqual([]);
  expect(tasks(w).map(t=>[t.id,t.stale_at!==null])).toEqual([[a,true],[b,true]]);
  expect(events(w,'task.stale').map(e=>[e.subject,e.head])).toEqual([[String(a),h2],[String(b),h3]]);
  // A newer webhook establishes it again.
  expect(await labeled(w,7,6,'go',{labels:['go'],head:h2})).toMatch(/^rules on-/);
 },[7,8]));

test('an older edit does not change what a later task.done chain opens (#242)',()=>
 world(async w=>{
  await rule(w,'after-review','task.done:review','audit-a',{not_labels:['hold']});
  await labeled(w,7,4,'hold');
  await send(w,'edited',7,2,{labels:[]});
  expect(row(w).labels).toBe('["hold"]');
  await give(w.h,repo,7,'review');
  const n=w.h.pairNode({login:'alice',id:7}),c=await w.h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const r=await c.next('task.assign');
  expect(r.role.name).toBe('review');
  await c.request('task.done',{task:r.task,attempt:1,output:'ok',patch:''});
  await settled(w);
  expect(tasks(w).map(t=>t.role)).toEqual(['review']);
  await c.close();
 }));

test('a newer comment that showed the pull request closed keeps older webhooks from opening work, and a late merge still ends it (#242)',()=>
 world(async w=>{
  await rule(w,'on-go','pull_request.labeled:go','review');
  // #7 is first seen through the comment; the hub knew #8 open before it.
  await comment(w,7,6,{state:'closed',labels:['go']});
  await send(w,'edited',8,2,{labels:['go']});
  await comment(w,8,6,{state:'closed',labels:['go']});
  for(const number of [7,8])expect(await labeled(w,number,3,'go')).toBe('ignored');
  expect(row(w,7)).toMatchObject({state:'closed',meta_at:6000});
  expect(tasks(w)).toEqual([]);
  // The merge itself, sent before the comment and delivered after it.
  for(const number of [7,8]){
   expect(await send(w,'closed',number,5,{state:'closed',merged:true,labels:['go']})).toMatch(/^cancelled/);
   expect(row(w,number)).toMatchObject({state:'closed',merged:1});
   expect(events(w,'item.closed').filter(e=>e.number===number)).toEqual([expect.objectContaining({merged:true,state:'closed'})]);
  }
 },[7,8]));

test('a newer comment that showed the pull request open lets an older labeled webhook open its task (#242)',()=>
 world(async w=>{
  await rule(w,'on-go','pull_request.labeled:go','review');
  await comment(w,7,6,{labels:['go']});
  expect(await labeled(w,7,3,'go')).toMatch(/^rules on-go/);
  expect(tasks(w).map(t=>[t.role,t.ref,t.base])).toEqual([['review',h1,'main']]);
 }));

test('a pull request with a time but no observation of its base, or timed by a comment only, opens nothing for an older or untimed webhook (#242)',()=>
 world(async w=>{
  await rule(w,'on-go','pull_request.labeled:go','review');
  // As a hub before observations left it.
  await send(w,'edited',7,5,{labels:['go'],base:'release'});
  w.h.db.update('item',{repo,number:7},{pr_observation:null,meta_at:null,meta_state:null});
  expect(await labeled(w,7,3,'go')).toBe('ignored');
  await comment(w,8,6,{labels:['go']});
  expect(await labeled(w,8,null,'go')).toBe('ignored');
  expect(tasks(w)).toEqual([]);
 },[7,8]));

test('a label past the 30th still triggers and still holds (#242)',()=>
 world(async w=>{
  await rule(w,'on-go','pull_request.labeled:go','review',{not_labels:['hold']});
  const many=Array.from({length:40},(_,n)=>`l${n}`);
  expect(await labeled(w,8,3,'go',{labels:[...many,'go','hold']})).toBe('ignored');
  expect(await labeled(w,7,3,'go',{labels:[...many,'go']})).toMatch(/^rules on-go/);
  expect(tasks(w).map(t=>t.number)).toEqual([7]);
 },[7,8]));

// Runs during() while a rule's n-th read of a pull request's changed files is awaited; files(n) is what that read answers.
function reading(w:World,during:Record<number,()=>Promise<unknown>>,files:(n:number)=>string=()=>'src/a.ts'){
 const seen={reads:0};
 w.read=async path=>{
  const m=/\/pulls\/(\d+)\/files$/.exec(path);
  if(!m)return;
  const n=++seen.reads;
  await during[n]?.();
  w.gh.files.set(`${repo}#${m[1]}`,[{filename:files(n),status:'modified',additions:1,deletions:0}]);
 };
 return seen;
}
// labeled: go on time, or delivered after a newer edit (at 4s) the hub already has.
const arrivals:[string,(w:World,number?:number)=>Promise<string>][]=[
 ['on time',(w,number=7)=>labeled(w,number,4,'go')],
 ['delayed',async(w,number=7)=>{await send(w,'edited',number,4,{labels:['go']});return labeled(w,number,2,'go')}],
];
const paths=['src/**'];

for(const [when,arrive] of arrivals){
 test(`a pull request that stops being eligible while a rule reads its changed files opens nothing: labeled ${when} (#242)`,()=>
  world(async w=>{
   await rule(w,'on-go','pull_request.labeled:go','review',{paths,not_labels:['hold'],base:['main']});
   const excluded:[number,()=>Promise<string>][]=[
    [10,()=>labeled(w,10,6,'hold',{labels:['go','hold']})],
    [11,()=>send(w,'unlabeled',11,6,{labels:[]},{label:{name:'go'}})],
    [12,()=>send(w,'edited',12,6,{base:'release',labels:['go']},{changes:{base:{ref:{from:'main'}}}})],
    [13,()=>send(w,'converted_to_draft',13,6,{draft:true,labels:['go']})],
    [14,()=>send(w,'closed',14,6,{state:'closed',merged:false,labels:['go']})],
    [15,()=>send(w,'closed',15,6,{state:'closed',merged:true,labels:['go']})],
    // The state or base can no longer be established: another base in the same second, or no updated_at.
    [16,()=>send(w,'edited',16,4,{base:'release',labels:['go']})],
    [17,()=>send(w,'edited',17,null,{labels:['go']})],
   ];
   for(const [number,during] of excluded){
    const seen=reading(w,{1:during});
    expect([number,await arrive(w,number)]).toEqual([number,'ignored']);
    expect([number,seen.reads]).toEqual([number,1]);
   }
   await settled(w);
   expect(tasks(w)).toEqual([]);
   expect(events(w,'rule.fired')).toEqual([]);
  },[10,11,12,13,14,15,16,17]));

 test(`a pull request still eligible after its changed files were read opens its task once: labeled ${when} (#242)`,()=>
  world(async w=>{
   await rule(w,'on-go','pull_request.labeled:go','review',{paths,not_labels:['hold']});
   const opened=(number:number)=>tasks(w,number).map(t=>[t.role,t.ref,t.base,t.title]);
   // Nothing came, and changes the rule does not ask about: one read is enough.
   let seen=reading(w,{});
   expect(await arrive(w,10)).toMatch(/^rules on-go/);
   expect([seen.reads,opened(10)]).toEqual([1,[['review',h1,'main','Old title']]]);
   seen=reading(w,{1:()=>labeled(w,11,6,'other',{labels:['go','other'],title:'Renamed'})});
   expect(await arrive(w,11)).toMatch(/^rules on-go/);
   expect([seen.reads,opened(11)]).toEqual([1,[['review',h1,'main','Renamed']]]);
   // The same webhook again, meanwhile and later.
   seen=reading(w,{1:()=>labeled(w,12,4,'go')});
   await arrive(w,12);
   await arrive(w,12);
   expect(opened(12)).toEqual([['review',h1,'main','Old title']]);
   // Retargeted: at the new base, by the files it changes there.
   seen=reading(w,{1:()=>send(w,'edited',13,6,{base:'release',labels:['go']})});
   expect(await arrive(w,13)).toMatch(/^rules on-go/);
   expect([seen.reads,opened(13)]).toEqual([2,[['review',h1,'release','Old title']]]);
   // Pushed: at the new head, by its files, while a result at the old one is stale; the push itself, told again, changes nothing.
   const old=w.h.db.insert('task',{repo,number:14,kind:'pr',role:'audit-a',state:'done',title:'Audit',ref:h1,base:'main',created_at:1,ended_at:2}).id;
   const push=()=>send(w,'synchronize',14,6,{head:h2,labels:['go']});
   seen=reading(w,{1:push});
   expect(await arrive(w,14)).toMatch(/^rules on-go/);
   await push();
   expect(seen.reads).toBe(2);
   expect(tasks(w,14).map(t=>[t.id===old,t.role,t.ref,t.base,t.stale_at!==null])).toEqual([[true,'audit-a',h1,'main',true],[false,'review',h2,'main',false]]);
   expect(events(w,'rule.fired').map(e=>[e.number,e.opened.length])).toEqual([10,11,12,13,14].map(n=>[n,1]));
  },[10,11,12,13,14]));

 test(`changed files read for a head or base the pull request has left decide nothing: labeled ${when} (#242)`,()=>
  world(async w=>{
   await rule(w,'on-go','pull_request.labeled:go','review',{paths});
   // A second rule, judged after the first's read: it does not use the first's files either.
   await rule(w,'on-go-too','pull_request.labeled:go','audit-a',{paths});
   const retarget=(n:number)=>()=>send(w,'edited',n,6,{base:'release',labels:['go']}),push=(n:number)=>()=>send(w,'synchronize',n,6,{head:h2,labels:['go']});
   for(const [number,change] of [[10,retarget(10)],[11,push(11)]] as const){
    // Matched before, not now.
    const seen=reading(w,{1:change},n=>n===1?'src/a.ts':'docs/a.md');
    expect(await arrive(w,number)).toBe('ignored');
    expect([seen.reads,tasks(w,number)]).toEqual([2,[]]);
   }
   for(const [number,change,at] of [[12,retarget(12),[h1,'release']],[13,push(13),[h2,'main']]] as const){
    // Not before, but now.
    const seen=reading(w,{1:change},n=>n===1?'docs/a.md':'src/a.ts');
    expect(await arrive(w,number)).toMatch(/^rules on-go/);
    expect([seen.reads,tasks(w,number).map(t=>[t.role,t.ref,t.base])]).toEqual([2,[['review',...at],['audit-a',...at]]]);
   }
  },[10,11,12,13]));
}

test('one rule a hold excludes while files are read does not keep another from opening; ready_for_review back to draft opens nothing (#242)',()=>
 world(async w=>{
  await rule(w,'a-held','pull_request.labeled:go','review',{paths,not_labels:['hold']});
  await rule(w,'b-any','pull_request.labeled:go','audit-a',{paths});
  reading(w,{1:()=>labeled(w,7,6,'hold',{labels:['go','hold']})});
  expect(await labeled(w,7,4,'go')).toMatch(/^rules b-any/);
  expect(tasks(w,7).map(t=>[t.role,t.ref,t.base])).toEqual([['audit-a',h1,'main']]);
  // A rule that takes drafts too: ready_for_review is only for one still ready.
  await rule(w,'on-ready','pull_request.opened','review',{paths,draft:true});
  reading(w,{1:()=>send(w,'converted_to_draft',8,6,{draft:true})});
  expect(await send(w,'ready_for_review',8,4)).toBe('ignored');
  expect(tasks(w,8)).toEqual([]);
 },[7,8]));

test('the read of a pull request Kinetic just published is judged again after its changed files are read (#242)',()=>
 world(async w=>{
  await rule(w,'opened','pull_request.opened','review',{paths,not_labels:['hold'],base:['main']});
  const published=async(number:number,during:()=>Promise<unknown>)=>{
   const seen=reading(w,{1:during});
   w.gh.items.get(repo)!.find(i=>i.number===number)!.pr!.updatedAt=iso(4);
   w.h.hub.store.write(emit=>emit('task.published','1',{url:`https://github.com/${repo}/pull/${number}`,kind:'pull_request'},true));
   for(let i=0;i<200&&!seen.reads;i++)await Bun.sleep(5);
   await settled(w);
   expect(seen.reads).toBeGreaterThan(0);
  };
  await published(10,()=>labeled(w,10,6,'hold'));
  await published(11,()=>send(w,'edited',11,6,{base:'release'}));
  await published(12,()=>send(w,'converted_to_draft',12,6,{draft:true}));
  await published(13,()=>send(w,'closed',13,6,{state:'closed',merged:true}));
  expect(tasks(w)).toEqual([]);
  await published(14,()=>labeled(w,14,6,'other'));
  await published(15,()=>send(w,'synchronize',15,6,{head:h2}));
  expect(tasks(w).map(t=>[t.number,t.role,t.ref,t.base])).toEqual([[14,'review',h1,'main'],[15,'review',h2,'main']]);
 },[10,11,12,13,14,15]));

test('a task.done chain is judged by the pull request as it is now, also after its changed files are read (#242)',()=>
 world(async w=>{
  await rule(w,'main-only','task.done:review','audit-a',{paths,base:['main'],not_labels:['hold']});
  await w.h.tool(w.op,'role_define',{name:'audit-b',prompt:'Audit b.'});
  await rule(w,'any-base','task.done:review','audit-b',{not_labels:['hold']});
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  // A review of the pull request at h1 on main finishes: before() came while it ran, during() while the chain read the files.
  const chained=async(number:number,o:{before?:()=>Promise<unknown>,during?:()=>Promise<unknown>})=>{
   await send(w,'edited',number,2);
   await give(w.h,repo,number,'review');
   let r=await c.next('task.assign');
   while(r.role.name!=='review'||w.h.hub.coord.task(Number(r.task))!.number!==number)r=await c.next('task.assign');
   await o.before?.();
   reading(w,o.during?{1:o.during}:{});
   await c.request('task.done',{task:r.task,attempt:1,output:'ok',patch:''});
   await settled(w);
   const opened=tasks(w,number).filter(t=>t.role!=='review').map(t=>[t.role,t.ref,t.base]).sort();
   for(const t of tasks(w,number))if(['open','assigned','waiting'].includes(t.state))w.h.hub.coord.cancel(t.id,'closed');
   return opened;
  };
  expect(await chained(10,{})).toEqual([['audit-a',h1,'main'],['audit-b',h1,'main']]);
  const retarget=(n:number)=>()=>send(w,'edited',n,6,{base:'release'});
  expect(await chained(11,{before:retarget(11)})).toEqual([['audit-b',h1,'release']]);
  // The other rule opens before the read.
  expect(await chained(12,{during:retarget(12)})).toEqual([['audit-b',h1,'main']]);
  expect(await chained(13,{during:()=>labeled(w,13,6,'hold')})).toEqual([['audit-b',h1,'main']]);
  expect(await chained(14,{during:()=>send(w,'closed',14,6,{state:'closed',merged:true})})).toEqual([['audit-b',h1,'main']]);
  // A push: the review was of the old head, so nothing follows it at the new one.
  expect(await chained(15,{during:()=>send(w,'synchronize',15,6,{head:h2})})).toEqual([['audit-b',h1,'main']]);
  await c.close();
 },[10,11,12,13,14,15]));

test('a push told after the close of the pull request still makes results at older heads stale, also once it is reopened (#242)',()=>
 world(async w=>{
  await rule(w,'on-push','pull_request.synchronize','audit-a');
  const done=(number:number)=>w.h.db.insert('task',{repo,number,kind:'pr',role:'fix',state:'done',title:'Fix',ref:h1,base:'main',created_at:1,ended_at:2}).id;
  const ids=[7,8].map(done);
  await send(w,'closed',7,5,{state:'closed',merged:false,head:h2});
  expect(tasks(w,7)[0]!.stale_at).toBeNull();
  expect(await send(w,'synchronize',7,4,{head:h2})).toBe('ignored');
  // One of a head the pull request has moved past makes nothing stale.
  await send(w,'closed',8,5,{state:'closed',merged:false,head:h1});
  await send(w,'synchronize',8,4,{head:h2});
  expect(tasks(w).map(t=>[t.id,t.stale_at!==null])).toEqual([[ids[0]!,true],[ids[1]!,false]]);
  for(const [number,head] of [[7,h2],[8,h1]] as const)await send(w,'reopened',number,6,{head});
  expect(row(w)).toMatchObject({state:'open',head:h2});
  expect(tasks(w).map(t=>[t.id,t.stale_at!==null])).toEqual([[ids[0]!,true],[ids[1]!,false]]);
  expect(events(w,'task.stale').map(e=>[e.subject,e.head])).toEqual([[String(ids[0]),h2]]);
 },[7,8]));

test('a chain follows a task on a pull request the hub had no observation of, once, and not on a closed one (#242)',()=>
 world(async w=>{
  await rule(w,'after-review','task.done:review','audit-a',{base:['main']});
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  // First seen through a comment, then checks: a head without a time. Or a row from before observations.
  const commented=async(n:number)=>{
   await comment(w,n,2);
   expect(await w.h.webhook('check_suite',{...w.gh.payload('completed',repo,n,{sender:user}),pull_request:undefined,check_suite:{head_sha:h1,conclusion:'success',app:{slug:'ci'},pull_requests:[{number:n}]}}).then(result)).toStartWith(`checks ${n}`);
   expect(row(w,n)).toMatchObject({head:h1,head_at:null,meta_at:2000,pr_observation:null});
  };
  const forget=(n:number)=>w.h.db.update('item',{repo,number:n},{pr_observation:null,meta_at:null,meta_state:null});
  const old=async(n:number)=>{await send(w,'edited',n,2);forget(n)};
  // A review is given and finishes: read is the second GitHub's answer to the give is of, before() came while it ran.
  const chained=async(number:number,known:(n:number)=>Promise<unknown>,o:{read?:number,before?:()=>unknown}={})=>{
   await known(number);
   w.gh.items.get(repo)!.find(i=>i.number===number)!.pr!.updatedAt=iso(o.read??3);
   await give(w.h,repo,number,'review');
   let r=await c.next('task.assign');
   while(r.role.name!=='review'||w.h.hub.coord.task(Number(r.task))!.number!==number)r=await c.next('task.assign');
   await o.before?.();
   await c.request('task.done',{task:r.task,attempt:1,output:'ok',patch:''}).catch(()=>{});
   await settled(w);
   const opened=()=>tasks(w,number).filter(t=>t.role!=='review').map(t=>[t.role,t.ref,t.base]);
   const first=opened();
   await w.h.hub.rules.chain(w.h.hub.coord.task(Number(r.task))!);
   expect(opened()).toEqual(first);
   for(const t of tasks(w,number))if(['open','assigned','waiting'].includes(t.state))w.h.hub.coord.cancel(t.id,'closed');
   return first;
  };
  const once=[['audit-a',h1,'main']];
  expect(await chained(10,commented)).toEqual(once);
  expect(await chained(11,old)).toEqual(once);
  // GitHub's answer is of the same second as the row.
  expect(await chained(12,old,{read:2})).toEqual(once);
  // The task was running already when the hub was upgraded: nothing was read since.
  expect(await chained(13,old,{before:()=>forget(13)})).toEqual(once);
  // What came after the read counts, what is older than it does not.
  expect(await chained(14,commented,{read:5,before:()=>send(w,'edited',14,4,{base:'release'})})).toEqual(once);
  expect(await chained(15,commented,{before:()=>send(w,'edited',15,4,{base:'release'})})).toEqual([]);
  expect(await chained(16,commented,{before:()=>comment(w,16,6,{state:'closed'})})).toEqual([]);
  expect(await chained(17,old,{before:()=>send(w,'closed',17,4,{state:'closed',merged:true})})).toEqual([]);
  // Two webhooks of the same second disagreed on the base: a newer read settles it, one of that second does not.
  const conflict=async(n:number)=>{await send(w,'edited',n,2);await send(w,'edited',n,2,{base:'release'});expect(JSON.parse(String(row(w,n).pr_observation)).conflict).toBe(true)};
  expect(await chained(18,conflict)).toEqual(once);
  expect(await chained(19,conflict,{read:2})).toEqual([]);
  await c.close();
 },[10,11,12,13,14,15,16,17,18,19]));

test('a read of GitHub for a give changes nothing newer the hub knows of a pull request without an observation (#242)',()=>
 world(async w=>{
  await send(w,'edited',7,4,{title:'New title',labels:['hold'],draft:true});
  await send(w,'closed',8,4,{state:'closed',merged:true});
  for(const number of [7,8])w.h.db.update('item',{repo,number},{pr_observation:null,meta_at:null,meta_state:null});
  const known=[7,8].map(n=>row(w,n));
  for(const t of [3,4])for(const number of [7,8]){
   w.gh.items.get(repo)!.find(i=>i.number===number)!.pr!.updatedAt=iso(t);
   await give(w.h,repo,number,'review');
   const {pr_observation:_,...now}=row(w,number),{pr_observation:__,...was}=known[number-7]!;
   expect([t,now]).toEqual([t,was]);
  }
 },[7,8]));

for(const [from,to] of [['main','release'],['release','main']] as const)
 test(`a pull request retargeted from ${from} to ${to} opens what the rules of ${to} ask, at ${to}, whichever rule is judged first (#242)`,()=>
  world(async w=>{
   await w.h.tool(w.op,'role_define',{name:'audit-b',prompt:'Audit b.'});
   const roles={main:'audit-a',release:'audit-b'};
   for(const base of ['main','release'] as const)for(const [name,on] of [['done','task.done:review'],['go','pull_request.labeled:go']] as const)
    await rule(w,`${name}-${base}`,on,roles[base],{paths,base:[base]});
   const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
   await c.request('ready',{agents:1,projects:'all'});
   const retarget=(n:number)=>()=>send(w,'edited',n,6,{base:to,labels:['go']});
   const opened=(n:number)=>tasks(w,n).filter(t=>t.role!=='review').map(t=>[t.role,t.ref,t.base]);
   for(const [number,o] of [[10,{before:retarget(10)}],[11,{during:retarget(11)}]] as [number,{before?:()=>Promise<unknown>,during?:()=>Promise<unknown>}][]){
    w.gh.items.get(repo)!.find(i=>i.number===number)!.pr!.base=from;
    await send(w,'edited',number,2,{base:from});
    await give(w.h,repo,number,'review');
    let r=await c.next('task.assign');
    while(r.role.name!=='review')r=await c.next('task.assign');
    await o.before?.();
    reading(w,o.during?{1:o.during}:{});
    await c.request('task.done',{task:r.task,attempt:1,output:'ok',patch:''});
    await settled(w);
    expect([number,opened(number)]).toEqual([number,[[roles[to],h1,to]]]);
    for(const t of tasks(w,number))if(['open','assigned','waiting'].includes(t.state))w.h.hub.coord.cancel(t.id,'closed');
   }
   // The same for a label, on time and delayed.
   for(const [number,at] of [[12,4],[13,2]] as const){
    await send(w,'edited',number,3,{base:from,labels:['go']});
    const seen=reading(w,{1:retarget(number)});
    expect(await labeled(w,number,at,'go',{base:from})).toMatch(/^rules go-/);
    expect([number,seen.reads,opened(number)]).toEqual([number,2,[[roles[to],h1,to]]]);
   }
   await c.close();
  },[10,11,12,13]));

test('a chain on a retargeted pull request of a fork targets the new base too; one of the repository keeps its branch (#242)',()=>
 world(async w=>{
  await rule(w,'after-review','task.done:review','audit-a');
  for(const [number,target,then] of [[7,'main','release'],[8,'b8','b8']] as const){
   await send(w,'edited',number,2);
   await send(w,'edited',number,4,{base:'release'});
   const {id}=w.h.db.insert('task',{repo,number,kind:'pr',role:'review',state:'done',title:'Review',ref:h1,base:'main',target,patch:'',created_at:1,ended_at:2});
   await w.h.hub.rules.chain(w.h.hub.coord.task(id)!);
   expect(w.h.db.find<{base:string,target:string}>('task',{number,role:'audit-a'},{cols:['base','target']})).toEqual([{base:'release',target:then}]);
  }
 },[7,8]));

test('a database from before the metadata times keeps its rows, and late webhooks open only what they allow, once, across restarts (#242)',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'late-metadata-'));
 let db:Rdb|null=null;
 try{
  const item=TABLES.item!;
  db=new Rdb({dir,tables:{...TABLES,item:{...item,cols:item.cols.filter(c=>!['meta_at','meta_state'].includes(c.name))}}});
  const add=(number:number,labels:string[],o:Record<string,unknown>={},base='main')=>db!.insert('item',{repo,number,kind:'pr',title:'Known',author:'maintainer',labels:JSON.stringify(labels),state:'open',merged:0,draft:0,
   url:`https://github.com/${repo}/pull/${number}`,head:h2,head_at:4000,pr_observation:JSON.stringify({at:4000,state:o.state??'open',merged:o.merged===1,base}),updated_at:4000,...o});
  add(10,['go']);
  add(11,['go','hold']);
  add(12,['go'],{state:'closed',merged:1});
  add(13,['go'],{draft:1});
  add(14,[]);
  add(15,['go'],{},'release');
  add(16,['go'],{pr_observation:null});
  const rows=()=>db!.find<Record<string,unknown>>('item',{},{order:'number'}).map(({updated_at:_,...r})=>r);
  const before=rows();
  db.close();
  for(let start=1;start<=2;start++){
   db=new Rdb({dir});
   expect(rows()).toEqual(before.map(r=>({...r,meta_at:null,meta_state:null})));
   await world(async w=>{
    await rule(w,'on-go','pull_request.labeled:go','review',{paths,not_labels:['hold'],base:['main']});
    reading(w,{});
    for(const number of [10,11,12,13,14,15,16])await labeled(w,number,2,'go');
    expect(tasks(w).map(t=>[t.number,t.role,t.ref,t.base,t.title])).toEqual([[10,'review',h2,'main','Known']]);
   },[10,11,12,13,14,15,16],db);
   db.close();
  }
 }finally{
  try{db?.close()}catch{}
  rmSync(dir,{recursive:true,force:true});
 }
});
