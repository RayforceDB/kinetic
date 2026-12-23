import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type FakeGitHub,type StartedHub} from './testing';

// A pull request (or issue) the hub knows only from GitHub's list, which the lead skipped or deferred before any
// webhook of it came (#260): its first `opened` says nothing new, so the decision stands. The rules on
// pull_request.opened open every role but the one decided on (rules.ts, Told), and the backlog still leaves it out.

const repo='octo/project',user={id:42,login:'maintainer'},bot={id:43,login:'ci[bot]',type:'Bot'};
const h1='1'.repeat(40),h2='2'.repeat(40);
const iso=(ms:number)=>new Date(ms).toISOString();

// ahead: how far the hub's clock is ahead (ms). read: called with the number of the pull request whose changed files are read.
type World={gh:FakeGitHub,h:StartedHub,op:string,lead:string,ahead:number,read?:(number:number)=>Promise<void>};
async function world(f:(w:World)=>Promise<void>,numbers=[7],issues:number[]=[]){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 for(const number of numbers){
  gh.items.get(repo)!.push({number,title:'A change',labels:[],user,pr:{head:h1,headRef:`b${number}`}});
  gh.files.set(`${repo}#${number}`,[{filename:'src/a.ts',status:'modified',additions:1,deletions:0}]);
 }
 for(const number of issues)gh.items.get(repo)!.push({number,title:'A question',labels:[],user});
 const w={gh,ahead:0} as World,answer=gh.fetch;
 gh.fetch=(async(input:any,init:any)=>{
  const number=Number(/\/pulls\/(\d+)\/files$/.exec(new URL(String(input?.url??input)).pathname)?.[1]);
  if(number)await w.read?.(number);
  return answer(input,init);
 }) as typeof gh.fetch;
 w.h=await startHub({fake:gh,backlog:{refreshMs:0,minMs:0},now:()=>Date.now()+w.ahead});
 w.h.db.upsert('projects',{repo_id:100,full_name:repo,installation_id:9,active:1,synced_at:0});
 w.op=w.h.token();
 w.lead=createToken(w.h.db,'lead',Date.now(),'lead','morsel-ray');
 for(const name of ['triage','review','audit-a'])await w.h.tool(w.op,'role_define',{name,prompt:`The ${name} role.`});
 try{await f(w)}finally{await w.h.stop()}
}
// A webhook about the pull request as GitHub had it at second t.
async function send(w:World,action:string,number=7,t=2,pr:Record<string,any>={}){
 const payload:any=w.gh.payload(action,repo,number,{sender:user}),p=payload.pull_request;
 Object.assign(p,{updated_at:iso(1000*t),...pr,head:{...p.head,sha:pr.head??h1}});
 const r=await w.h.webhook('pull_request',payload);
 expect(r.status).toBe(200);
 return ((await r.json()) as {result:string}).result;
}
async function comment(w:World,number:number,by:Record<string,unknown>=user,pull=true){
 const issue={number,title:'A change',state:'open',labels:[],user,html_url:`https://github.com/${repo}/${pull?'pull':'issues'}/${number}`,...pull?{pull_request:{},updated_at:iso(1000)}:{}};
 expect((await w.h.webhook('issue_comment',{...w.gh.payload('created',repo,number,{sender:by}),pull_request:undefined,issue,comment:{id:600+number,user:by,body:'A word',html_url:issue.html_url}})).status).toBe(200);
}
const rule=(w:World,name:string,on:string|string[],role:string,when:Record<string,unknown>={})=>w.h.tool(w.op,'rule_define',{name,on,roles:[{role}],when});
const tasks=(w:World,number=7)=>w.h.db.find<{role:string,ref:string,state:string}>('task',{repo,number},{order:'id',cols:['role','ref','state']}).map(t=>[t.role,t.ref,t.state]);
const fired=(w:World,number=7)=>w.h.db.find<{data:string}>('event',{type:'rule.fired'},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data)).filter(d=>d.number===number);
const decisions=[['skip',{decision:'skip'}],['defer',{decision:'defer',until:3600_000}]] as const;
type Decision=typeof decisions[number][1];
async function decide(w:World,number:number,d:Decision,next_role='review'){
 const until='until' in d?{until:[iso(Date.now()+w.ahead+d.until)]}:{};
 expect((await w.h.tool(w.lead,'backlog_decide',{decisions:[{repo,number,...d,...until,why:'Not wanted now.'}]})).decisions).toEqual([expect.objectContaining({number,next_role,decision:d.decision})]);
 await Bun.sleep(5);   // what comes next is after it, also by the clock
}
// Where the backlog has it: the roles of its entries, and what is decided on it.
async function listed(w:World,number=7){
 const b=await w.h.tool(w.lead,'backlog',{repo,accounted:true});
 return {entries:b.entries.filter((e:any)=>e.number===number).map((e:any)=>e.next_role),decided:b.decided.filter((e:any)=>e.number===number).map((e:any)=>`${e.next_role} ${e.decision}`),
  accounted:b.accounted.filter((e:any)=>e.number===number).map((e:any)=>e.reason)};
}
const out=(d:Decision,role='review')=>({entries:[],decided:[`${role} ${d.decision}`],accounted:['decided']});
const skipped=[{role:'review',reason:'decided'}];

for(const [name,d] of decisions){
 test(`the first opened after a ${name} opens nothing, nor does it sent again, and the decision stands (#260)`,()=>
  world(async w=>{
   // No rule: only the backlog hears of it.
   await decide(w,8,d);
   for(let i=0;i<2;i++){
    expect(await send(w,'opened',8)).toBe('ignored');
    expect(await listed(w,8)).toEqual(out(d));
   }
   await rule(w,'on-open','pull_request.opened','review');
   await decide(w,7,d);
   for(let i=1;i<=2;i++){
    expect(await send(w,'opened')).toBe('rules on-open:-');
    expect(tasks(w)).toEqual([]);
    expect(fired(w)).toHaveLength(i);
    expect(fired(w).at(-1)).toMatchObject({rule:'on-open',on:'pull_request.opened',opened:[],skipped});
    expect(await listed(w)).toEqual(out(d));
   }
   // A bot's comment in between is nobody's word.
   await decide(w,9,d);
   await comment(w,9,bot);
   for(let i=0;i<2;i++)await send(w,'opened',9);
   expect(tasks(w,9)).toEqual([]);
   expect(fired(w,9)[0].skipped).toEqual(skipped);
   expect(await listed(w,9)).toEqual(out(d));
  },[7,8,9]));

 test(`a ${name} made while the rule on the opening reads the changed files is respected, and the other role opens (#260)`,()=>
  world(async w=>{
   await rule(w,'on-open','pull_request.opened','review',{paths:['src/**']});
   let reads=0;
   w.read=async number=>{if(!reads++)await decide(w,number,d)};
   await send(w,'opened');
   expect([reads,tasks(w)]).toEqual([1,[]]);
   expect(fired(w).map(f=>f.skipped)).toEqual([skipped]);
   expect(await listed(w)).toEqual(out(d));
   // Another role on the opening, of the same rule and of another one, was not decided on.
   await w.h.tool(w.op,'rule_define',{name:'on-open',on:'pull_request.opened',roles:[{role:'review'},{role:'audit-a'}],when:{paths:['src/**']}});
   await rule(w,'on-open-too','pull_request.opened','triage');
   reads=0;
   for(let i=0;i<2;i++)await send(w,'opened',8);
   expect(reads).toBe(2);
   expect(tasks(w,8)).toEqual([['audit-a',h1,'open'],['triage',h1,'open']]);
   expect(fired(w,8)[0]).toMatchObject({rule:'on-open',opened:[expect.any(String)],skipped});
  },[7,8]));

 test(`after an opening a ${name} kept closed, a push, a reopening and ready_for_review still open theirs (#260)`,()=>
  world(async w=>{
   await rule(w,'on-open','pull_request.opened','review');
   await rule(w,'on-push','pull_request.synchronize','audit-a');
   for(const number of [7,8,9]){
    await decide(w,number,d);
    await send(w,'opened',number);
    expect([number,tasks(w,number)]).toEqual([number,[]]);
   }
   await send(w,'synchronize',7,3,{head:h2});
   expect(tasks(w,7)).toEqual([['audit-a',h2,'open']]);
   await send(w,'reopened',8,3);
   expect(tasks(w,8)).toEqual([['review',h1,'open']]);
   await send(w,'ready_for_review',9,3);
   expect(tasks(w,9)).toEqual([['review',h1,'open']]);
  },[7,8,9]));

 test(`a person's word after a ${name} ends it: the first opened opens the review, once (#260)`,()=>
  world(async w=>{
   await rule(w,'on-open','pull_request.opened','review');
   await decide(w,7,d);
   await comment(w,7);
   expect(await listed(w)).toMatchObject({entries:['review'],decided:[]});
   for(let i=0;i<2;i++)await send(w,'opened');
   expect(tasks(w)).toEqual([['review',h1,'open']]);
  }));

 test(`the first opened after a ${name} does not end it on a hub started again that cannot read GitHub's list (#260)`,()=>
  world(async w=>{
   await decide(w,7,d);
   await w.h.stop();
   w.h=await startHub({db:w.h.db,fake:w.gh,backlog:{refreshMs:0,minMs:0},now:()=>Date.now()+w.ahead});
   w.gh.limits.fail={call:`GET /repos/${repo}/issues?`,status:500,times:Infinity};
   await send(w,'opened');
   expect(await listed(w)).toEqual(out(d));
   await comment(w,7);
   expect(await listed(w)).toMatchObject({entries:['review'],decided:[]});
  }));

 test(`an issue's first opened after a ${name} does not end it, a person's comment does (#260)`,()=>
  world(async w=>{
   await decide(w,3,d,'triage');
   const payload=w.gh.payload('opened',repo,3,{sender:user});
   for(let i=0;i<2;i++)expect((await w.h.webhook('issues',payload)).status).toBe(200);
   expect(await listed(w,3)).toEqual(out(d,'triage'));
   await comment(w,3,user,false);
   expect(await listed(w,3)).toMatchObject({entries:['triage'],decided:[]});
  },[],[3]));
}

test('an opened with no standing decision opens its role once: none made, a deferral over, another head (#260)',()=>
 world(async w=>{
  await rule(w,'on-open','pull_request.opened','review');
  for(let i=0;i<2;i++)await send(w,'opened');
  expect(tasks(w)).toEqual([['review',h1,'open']]);
  // Over before the opening came, and between it and the same webhook sent again.
  await decide(w,8,decisions[1][1]);
  await decide(w,9,decisions[1][1]);
  await send(w,'opened',9);
  expect(tasks(w,9)).toEqual([]);
  w.ahead=3600_001;
  for(const number of [8,9]){
   for(let i=0;i<2;i++)await send(w,'opened',number);
   expect([number,tasks(w,number)]).toEqual([number,[['review',h1,'open']]]);
  }
  // Unlike an opening that comes late (late-opened.test.ts), it opens at a new head a role that ran at an older one.
  await give(w.h,repo,10,'review');
  w.h.hub.coord.cancelItem(repo,10,'cancelled','review');
  for(let i=0;i<2;i++)await send(w,'opened',10,2,{head:h2});
  expect(tasks(w,10)).toEqual([['review',h1,'cancelled'],['review',h2,'open']]);
 },[7,8,9,10]));

test('a first opened is no word to look again at, nor a new wait for the lead; a comment and a reopening are (#260)',()=>
 world(async w=>{
  // Done from the list, before its opened came: nothing to look at again until a person says something.
  await give(w.h,repo,3,'triage');
  w.h.db.update('task',{repo,number:3},{state:'done',output:'A question.',ended_at:Date.now()});
  await Bun.sleep(5);
  const issue=async(action:string,number:number)=>expect((await w.h.webhook('issues',w.gh.payload(action,repo,number,{sender:user}))).status).toBe(200);
  await issue('opened',3);
  expect(await listed(w,3)).toMatchObject({entries:[],accounted:['lead-decides']});
  await comment(w,3,user,false);
  expect(await listed(w,3)).toMatchObject({entries:['triage']});
  // A look again the lead skipped stays skipped when the opened comes only then; reopened, it is back.
  await decide(w,3,{decision:'skip'},'triage');
  await issue('opened',3);
  expect(await listed(w,3)).toEqual(out({decision:'skip'},'triage'));
  await issue('reopened',3);
  expect(await listed(w,3)).toMatchObject({entries:['triage'],decided:[]});
  // How long the lead was asked for goes on over the opened, and starts again with a comment.
  const {turns}=w.h.hub.backlog,entry={repo,number:4,next_role:'triage',since:0};
  turns.waiting([entry]);
  turns.asked([entry]);
  await Bun.sleep(5);
  await issue('opened',4);
  expect(turns.waiting([entry]).get(entry)).toMatchObject({asked:1});
  await comment(w,4,user,false);
  expect(turns.waiting([entry]).get(entry)).toMatchObject({asked:0,first_asked_at:null});
 },[],[3,4]));
