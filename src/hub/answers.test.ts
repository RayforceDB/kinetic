import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {installRules} from './rule-catalog';
import {deliver,stepIdentity} from '../shared/underused';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// Exact steps and answer receipts (backlog.ts identity, answers.ts; HUB.md, Exact steps; #384). A question of hub.underused
// may reach the lead after its answer: each entry names its exact step, and hub.answered says, from the log alone, which
// step a committed decision, a question to people or a task whose node began it answered. The consumer's rule (HUB.md) is
// applied here as `deliver`, at delivery, in whatever order the events arrive. Offline: a fake GitHub, real bus clients.

const repo='octo/project',erin={id:5,login:'erin'},frank={id:9,login:'frank'};
// Heads that share their first twelve characters: the prose of why says the same of both.
const prefix='abcdef012345',A=prefix+'a'.repeat(28),B=prefix+'b'.repeat(28),C=prefix+'c'.repeat(28);
const diff=(n:number)=>`diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+${n}\n`;
type Ev={seq:number,type:string,subject:string,data:any};
const log=(h:StartedHub)=>h.db.find<{seq:number,type:string,subject:string,data:string}>('event',{},{order:'seq',cols:['seq','type','subject','data']}).map(e=>({...e,data:JSON.parse(e.data)}) as Ev);
const of=(h:StartedHub,type:string)=>log(h).filter(e=>e.type===type);
const asks=(h:StartedHub)=>of(h,'hub.underused').filter(e=>e.data.ask);
const receipts=(h:StartedHub)=>of(h,'hub.answered');
async function until(f:()=>boolean,ms=6000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}}
const entry=(e:Ev,n:number,role?:string)=>e.data.top.find((x:any)=>x.number===n&&(!role||x.next_role===role));
// The last question that lists #n (as role).
const askedAbout=(h:StartedHub,n:number,role?:string)=>asks(h).findLast(e=>!!entry(e,n,role))!;

const kept=(arrived:Ev[])=>deliver(arrived).flatMap(q=>q.top.map((x:any)=>`${q.seq}:#${x.number}:${x.next_role}`));

async function world(o:{cached?:boolean,rules?:boolean,now?:()=>number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'a.ts':'a\n'}});
 // The lead answers in its own time: auto-fill off, nothing given by the hub (lead's wait an hour).
 const h=await startHub({fake:gh,now:o.now,autofill:false,operators:['boss'],backlog:o.cached?undefined:{refreshMs:0,minMs:0},
  idle:{delayMs:5,quietMs:0,lowMs:0,askMs:0,minuteMs:1000,leadWaitMs:3600_000,graceMs:60_000}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 if(o.rules)installRules(h.db,Date.now());
 const token=createToken(h.db,'morsel',Date.now(),'lead');
 const lead=await h.connect(token);
 await lead.request('subscribe',{topics:['capacity','rooms']});
 return {gh,h,token,lead};
}
const issue=(gh:ReturnType<typeof fakeGitHub>,number:number)=>gh.items.get(repo)!.push({number,title:`Issue ${number}`,labels:[],user:erin});
const person=(gh:ReturnType<typeof fakeGitHub>,number:number,head:string)=>gh.items.get(repo)!.push({number,title:`Change ${number}`,labels:[],user:frank,pr:{head,headRef:`feature-${number}`}});
async function node(h:StartedHub,agents:number,id=7){const c=await h.connect(h.pairNode({login:`node${id}`,id}));await c.request('ready',{agents,projects:'all',drafts:true});return c}
// The node's own word that it began the attempt (agent-run.ts writes kinetic.start, then kinetic.launch).
const launch=(c:BusClient,a:{task:string,attempt:number},n=1)=>c.request('task.journal',{task:a.task,attempt:a.attempt,n,entries:[{type:'kinetic.launch',agent:'claude',attempt:a.attempt,recovery:null}]});
const done=(c:BusClient,a:{task:string,attempt:number},output:string,patch='')=>c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
const opened=(h:StartedHub,task:string)=>of(h,'task.opened').find(e=>e.subject===task)!.seq;
async function comment(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,n:number,id:number,body:string){
 await h.webhook('issue_comment',{action:'created',repository:{id:100,full_name:repo,private:false},installation:{id:9},sender:frank,
  issue:{...(gh.payload('opened',repo,n) as any).pull_request,number:n,pull_request:{},user:frank,labels:[],state:'open'},comment:{id,user:frank,body}});
}

test('draft timeline: the question names revision 1 and the review that asked for changes; one assignment, a receipt only once the node began it',async()=>{
 const {gh,h,token}=await world({rules:true});
 try{
  issue(gh,6);
  await h.hub.start();
  h.hub.settings.set(repo,'rule:draft-changes','off');
  const c=await node(h,1);
  await until(()=>asks(h).length>0);
  await h.tool(token,'item_give',{repo,number:6,role:'fix',why:'Small.',trivial:true});
  const w=await c.next('task.assign');
  await done(c,w,'Fixed.',diff(1));
  // The rule draft-review gives the required review of revision 1, which asks for changes; draft-changes is off: the lead's.
  const r=await c.next('task.assign');
  expect(r).toMatchObject({role:{name:'review'},draft:{revision:1}});
  await done(c,r,'Wrong file.\nVERDICT: changes');
  await until(()=>!!askedAbout(h,6,'fix'));
  const q=askedAbout(h,6,'fix'),e=entry(q,6,'fix');
  const raw=(seq:number)=>h.db.get<{data:string}>('event',{seq},{cols:['data']})!.data,before=raw(q.seq);
  expect(e).toMatchObject({step:'fix',why:expect.stringContaining('no writer took it up')});
  expect(e.identity).toEqual({v:1,id:expect.stringMatching(/^[0-9a-f]{64}$/),repo,number:6,kind:'issue',step:'fix',role:'fix',draft:{id:1,revision:1},trigger:{kind:'changes',tasks:[r.task],completions:[of(h,'task.done').at(-1)!.seq]}});
  expect(q.data.as_of).toBeLessThan(q.seq);
  // The lead gives it: opened and assigned, but no receipt until the node says it began.
  await h.tool(token,'item_give',{repo,number:6,role:'fix',why:'The review asked for changes.'});
  const f=await c.next('task.assign');
  expect(f).toMatchObject({role:{name:'fix'},number:6});
  expect(q.seq).toBeLessThan(opened(h,f.task));
  expect(of(h,'task.assigned').filter(x=>x.subject===f.task)).toHaveLength(1);
  expect(receipts(h)).toEqual([]);
  // A late delivery now still shows it: nothing proves the answer yet.
  expect(kept(log(h))).toContain(`${q.seq}:#6:fix`);
  await c.request('task.journal',{task:f.task,attempt:f.attempt,n:1,entries:[{type:'kinetic.start',agent:'claude'}]});
  expect(receipts(h)).toEqual([]);
  await launch(c,f,2);
  await until(()=>receipts(h).length===1);
  const got=receipts(h)[0]!;
  expect(h.db.get('event',{seq:got.seq})?.public).toBe(0);
  expect(got.subject).toBe(`${repo}#6`);
  expect(got.data).toEqual({v:1,identity:e.identity,question:q.seq,answer:{kind:'give',task:f.task,attempt:1,opened:opened(h,f.task),started:expect.any(Number)}});
  // Neither a partial launch receipt nor an inconsistent identity proves the answer.
  for(const data of [{...got.data,answer:{kind:'give',started:got.data.answer.started}},
   {...got.data,identity:{...got.data.identity,number:7}}])
   expect(kept([{...got,data},q])).toContain(`${q.seq}:#6:fix`);
  expect(got.seq).toBeGreaterThan(of(h,'task.assigned').find(x=>x.subject===f.task)!.seq);
  expect(got.data.answer.started).toBe(of(h,'task.journal').at(-1)!.seq);
  await launch(c,f,3);
  expect(receipts(h)).toHaveLength(1);
  // Delivered late, in either order: the answered entry is left out, the question itself stays in the log unchanged.
  expect(kept(log(h))).not.toContain(`${q.seq}:#6:fix`);
  expect(kept([...log(h)].reverse())).toEqual(kept(log(h)));
  expect(raw(q.seq)).toBe(before);
  // Reconnect: a client replaying from before the question gets it as it was, then the receipt.
  const again=await h.connect(token);
  await again.request('subscribe',{topics:['capacity'],since:q.seq-1});
  const replayed=again.seen('event') as Ev[];
  expect(replayed.find(x=>x.seq===q.seq)!.data).toEqual(JSON.parse(before));
  expect(replayed.findIndex(x=>x.type==='hub.answered')).toBeGreaterThan(replayed.findIndex(x=>x.seq===q.seq));
  expect(kept(replayed)).not.toContain(`${q.seq}:#6:fix`);
 }finally{await h.stop()}
});

test('pull request timeline: a review at a new head with the same 12-character prefix names the full head; a newer head before the answer gets no receipt',async()=>{
 const {gh,h,token}=await world();
 try{
  person(gh,7,A);
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,7,'review'));
  // The project's item list has no head and there was no opening webhook.
  expect(entry(askedAbout(h,7,'review'),7,'review').identity).toBeUndefined();
  await h.tool(token,'item_give',{repo,number:7,role:'review',why:'A person\'s pull request.'});
  const a=await c.next('task.assign');
  await launch(c,a);
  expect(receipts(h)).toEqual([]);
  await done(c,a,'Fine.\nVERDICT: approve');
  // frank pushes B: same abbreviated head, another commit.
  gh.items.get(repo)!.find(i=>i.number===7)!.pr!.head=B;
  await h.webhook('pull_request',gh.payload('synchronize',repo,7,{sender:frank}));
  await until(()=>asks(h).some(q=>entry(q,7,'review')?.identity?.head===B));
  const q=asks(h).findLast(q=>entry(q,7,'review')?.identity?.head===B)!,e=entry(q,7,'review');
  expect(e.why).toContain(`was at ${prefix}, its head is ${prefix} now`);
  expect(e.identity).toMatchObject({kind:'pr',step:'review',role:'review',head:B,pull:7,trigger:{kind:'unreviewed-head',task:Number(a.task)}});
  expect(e.identity.id).not.toBe(stepIdentity({repo,number:7,kind:'pr',step:'review',next_role:'review'},{head:A,pull:7,trigger:e.identity.trigger})!.id);
  await h.tool(token,'item_give',{repo,number:7,role:'review',why:'New head.'});
  const b=await c.next('task.assign');
  expect(b.ref).toBe(B);
  expect(q.seq).toBeLessThan(opened(h,b.task));
  expect(of(h,'task.assigned').filter(x=>x.subject===b.task)).toHaveLength(1);
  await launch(c,b);
  await until(()=>receipts(h).length===1);
  expect(receipts(h)[0]!.data).toMatchObject({identity:{id:e.identity.id,head:B},question:q.seq,answer:{kind:'give',task:b.task}});
  expect(kept(log(h)).filter(k=>k.endsWith('#7:review')).every(k=>Number(k.split(':')[0])<q.seq)).toBe(true);
  await done(c,b,'Fine.\nVERDICT: approve');
  // Ask about C, then change the head again before the give.
  gh.items.get(repo)!.find(i=>i.number===7)!.pr!.head=C;
  await h.webhook('pull_request',gh.payload('synchronize',repo,7,{sender:frank}));
  await until(()=>asks(h).some(q=>entry(q,7,'review')?.identity?.head===C));
  const qc=asks(h).findLast(q=>entry(q,7,'review')?.identity?.head===C)!;
  h.hub.idleWatch.stop(); // Keep C as the last question.
  gh.items.get(repo)!.find(i=>i.number===7)!.pr!.head=A;
  await h.webhook('pull_request',gh.payload('synchronize',repo,7,{sender:frank}));
  await h.tool(token,'item_give',{repo,number:7,role:'review',why:'Newest head.'});
  const d=await c.next('task.assign');
  await launch(c,d);
  expect(receipts(h)).toHaveLength(1);
  expect(kept(log(h))).toContain(`${qc.seq}:#7:review`);
 }finally{await h.stop()}
});

test('failed and refused handoffs, a cancelled task and a plan prove nothing; a later attempt that begins, or the planned task once it begins, does',async()=>{
 const {gh,h,token}=await world();
 try{
  issue(gh,1);issue(gh,2);issue(gh,9);
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>[1,2,9].every(n=>asks(h).some(q=>entry(q,n))));
  // Refused: no such role. Nothing opens, nothing is told.
  await expect(h.tool(token,'item_give',{repo,number:1,role:'nonexistent',why:'x'})).rejects.toThrow();
  // Given, assigned, and the node goes away before it began: released, no receipt.
  await h.tool(token,'item_give',{repo,number:1,role:'triage',why:'Crash report.'});
  const a1=await c.next('task.assign');
  c.close();
  await until(()=>of(h,'task.released').some(e=>e.subject===a1.task));
  expect(receipts(h)).toEqual([]);
  // Another node takes the second attempt and begins it: the answer is proven now.
  const d=await node(h,1,8);
  const a2=await d.next('task.assign');
  expect(a2).toMatchObject({task:a1.task,attempt:2});
  // A disconnected node's delayed journal still belongs to attempt one.
  h.hub.store.write(emit=>emit('task.journal',a1.task,{attempt:1,n:1,entries:[{type:'kinetic.launch',agent:'claude',attempt:1,recovery:null}]}));
  expect(receipts(h)).toEqual([]);
  await launch(d,a2);
  await until(()=>receipts(h).length===1);
  expect(receipts(h)[0]!.data).toMatchObject({identity:{number:1,role:'triage'},answer:{kind:'give',task:a1.task,attempt:2}});
  await done(d,a2,'PATHS: a.ts\nACCEPT: no crash');
  // The triage's fix question names that triage; the lead plans the fix after #9: the plan alone is no answer.
  await until(()=>!!askedAbout(h,1,'fix'));
  const fq=askedAbout(h,1,'fix');
  expect(entry(fq,1,'fix').identity).toMatchObject({step:'fix',role:'fix',trigger:{kind:'triage',task:Number(a1.task)}});
  await h.tool(token,'item_plan',{repo,number:1,role:'fix',why:'After #9.',after:[`${repo}#9`]});
  expect(of(h,'plan.created')).toHaveLength(1);
  expect(receipts(h)).toHaveLength(1);
  // #2 given and cancelled before its node began it: a start said after that proves nothing.
  await h.tool(token,'item_give',{repo,number:2,role:'triage',why:'Crash report.'});
  const b=await d.next('task.assign');
  await h.tool(token,'task_cancel',{id:b.task,reason:'Not now.'});
  await launch(d,b).catch(()=>null);
  expect(receipts(h)).toHaveLength(1);
  expect(kept(log(h))).toContain(`${askedAbout(h,2).seq}:#2:triage`);
  // #9 closes: the plan gives the fix, its node begins it, and the triage's fix step is answered.
  gh.items.get(repo)!.find(i=>i.number===9)!.state='closed';
  await h.webhook('issues',gh.payload('closed',repo,9,{sender:erin}));
  const f=await d.next('task.assign',6000);
  expect(f).toMatchObject({number:1,role:{name:'fix'}});
  expect(receipts(h)).toHaveLength(1);
  await launch(d,f);
  await until(()=>receipts(h).length===2);
  expect(receipts(h)[1]!.data).toMatchObject({identity:{id:entry(fq,1,'fix').identity.id},answer:{kind:'give',task:f.task}});
 }finally{await h.stop()}
});

test('decisions and questions to people are receipts; a later episode on the same head, unrelated entries and legacy questions stay, in mixed batches and either order',async()=>{
 const {gh,h,token}=await world();
 try{
  person(gh,7,A);issue(gh,1);issue(gh,3);
  await h.hub.start();
  const c=await node(h,3);
  await until(()=>[1,3,7].every(n=>asks(h).some(q=>entry(q,n))));
  // #7 reviewed at A, then frank comments: a relook at the same head, named by his word.
  await h.tool(token,'item_give',{repo,number:7,role:'review',why:'A person\'s pull request.'});
  const r=await c.next('task.assign');
  await done(c,r,'Fine.\nVERDICT: approve');
  await comment(h,gh,7,71,'Please look at the error path.');
  await until(()=>!!asks(h).find(q=>entry(q,7)?.step==='relook'));
  const q1=asks(h).findLast(q=>entry(q,7)?.step==='relook')!,s1=entry(q1,7).identity;
  expect(s1).toMatchObject({step:'relook',role:'review',head:A,pull:7,trigger:{kind:'person',event:of(h,'item.commented').at(-1)!.seq,task:Number(r.task),by:'frank'}});
  // A mixed batch: #1, #3 and #7 in one question.
  expect([1,3,7].every(n=>entry(q1,n))).toBe(true);
  const n0=receipts(h).length;
  await h.tool(token,'backlog_decide',{decisions:[{repo,number:7,decision:'skip',why:'Answered in the thread.'}]});
  await until(()=>receipts(h).length===n0+1);
  // The question it answers: the latest hub.underused that listed it before the decision (q1, or the same step told again).
  const skip=receipts(h).at(-1)!.data;
  expect(skip).toMatchObject({identity:{id:s1.id},answer:{kind:'skip',decided:of(h,'backlog.decided').at(-1)!.seq}});
  expect(skip.question).toBe(of(h,'hub.underused').findLast(q=>q.seq<skip.answer.decided&&entry(q,7))!.seq);
  expect(skip.question).toBeGreaterThanOrEqual(q1.seq);
  // #3: the lead asks a person in its room.
  await h.tool(token,'ask',{who:'boss',room:'#octo/project/3',text:'Is #3 still wanted?'});
  await until(()=>receipts(h).length===n0+2);
  expect(receipts(h).at(-1)!.data).toMatchObject({identity:{number:3},answer:{kind:'ask'}});
  // Delivered late: only #1 is left of that question, whatever came first.
  const late=log(h).filter(e=>e.seq<=receipts(h).at(-1)!.seq);
  const mine=(k:string[])=>k.filter(x=>x.startsWith(`${q1.seq}:`));
  expect(mine(kept(late))).toEqual([`${q1.seq}:#1:triage`]);
  expect(mine(kept([...late].reverse()))).toEqual([`${q1.seq}:#1:triage`]);
  const again=await h.connect(token);
  await again.request('subscribe',{topics:['capacity'],since:q1.seq-1});
  const replayed=again.seen('event') as Ev[];
  expect(replayed.find(e=>e.seq===skip.answer.decided)?.data).toEqual(of(h,'backlog.decided').at(-1)!.data);
  expect(mine(kept([...replayed.reverse(),...late]))).toEqual([`${q1.seq}:#1:triage`]);
  // frank speaks again on the same head: the skip ends, and the new relook is another step: it stays.
  await comment(h,gh,7,72,'And the timeout too.');
  await until(()=>asks(h).some(q=>q.seq>q1.seq&&entry(q,7)?.step==='relook'&&entry(q,7).identity.id!==s1.id));
  const q2=asks(h).findLast(q=>entry(q,7)?.step==='relook')!;
  expect(entry(q2,7).identity.head).toBe(A);
  expect(kept(log(h))).toContain(`${q2.seq}:#7:review`);
  // A question from before identities (no as_of, no identity), the latest about #1: nothing retires it, and a give
  // after it is told of nothing. (The watch is stopped so that it stays the latest.)
  h.hub.idleWatch.stop();
  const legacy=h.hub.store.write(emit=>emit('hub.underused','hub',{free:3,takeable_backlog:1,fillable:1,backlog_total:1,ask:{entries:1,again:0},
   top:[{repo,number:1,next_role:'triage',step:'triage',why:'open'}]},false));
  await h.tool(token,'item_give',{repo,number:1,role:'triage',why:'Crash.'});
  const t=await c.next('task.assign');
  await launch(c,t);
  expect(receipts(h).filter(e=>e.data.answer.task===t.task)).toEqual([]);
  expect(kept(log(h))).toContain(`${legacy.seq}:#1:triage`);
 }finally{await h.stop()}
});

test('a change after assignment and before the node starts invalidates the question',async()=>{
 const {gh,h,token}=await world();
 try{
  issue(gh,1);
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,1));
  await h.tool(token,'item_give',{repo,number:1,role:'triage',why:'Crash.'});
  const t=await c.next('task.assign');
  h.hub.store.write(emit=>emit('item.closed',repo+'#1',{repo,number:1}));
  await launch(c,t);
  expect(receipts(h)).toEqual([]);
 }finally{await h.stop()}
});

test('a plan before the first question cannot certify a later episode, even when its task starts',async()=>{
 const {gh,h,token}=await world();
 try{
  issue(gh,1);issue(gh,9);
  await h.hub.start();
  await h.tool(token,'item_plan',{repo,number:1,role:'triage',why:'After #9.',after:[`${repo}#9`]});
  // A delayed listing of the item, with an identity but no matching listing before plan.created.
  const e={repo,number:1,kind:'issue' as const,next_role:'triage',step:'triage' as const};
  const identity=stepIdentity(e,{trigger:{kind:'no-task'}});
  const as_of=h.hub.store.head();
  h.hub.store.write(emit=>emit('hub.underused','hub',{as_of,top:[{...e,identity}]},false));
  const c=await node(h,1);
  gh.items.get(repo)!.find(i=>i.number===9)!.state='closed';
  await h.webhook('issues',gh.payload('closed',repo,9,{sender:erin}));
  const t=await c.next('task.assign',6000);
  expect(t.number).toBe(1);
  await launch(c,t);
  expect(receipts(h)).toEqual([]);
 }finally{await h.stop()}
});

test('a merged replacement before start keeps a legacy missing review unanswered',async()=>{
 const {gh,h,token}=await world();
 try{
  const user={id:77,login:'kinetic-hub[bot]'};
  for(const number of [20,21])gh.items.get(repo)!.push({number,title:'Change',labels:[],user,pr:{head:number===20?A:B,headRef:`kinetic/task-${number}`}});
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,20));
  expect(entry(askedAbout(h,20),20).identity).toMatchObject({head:A,trigger:{kind:'missing-role'}});
  await h.tool(token,'item_give',{repo,number:20,role:'review',why:'Review.'});
  const t=await c.next('task.assign');
  await h.tool(token,'link',{from:repo+'#21',to:repo+'#20',kind:'supersedes',why:'Replaces #20.'});
  const replacement=gh.items.get(repo)!.find(i=>i.number===21)!;
  replacement.state='closed';replacement.pr!.merged=true;
  await h.webhook('pull_request',gh.payload('closed',repo,21));
  await launch(c,t);
  expect(receipts(h)).toEqual([]);
 }finally{await h.stop()}
});

test('defer identifies the committed decision, while an ambiguous batch gets no receipt',async()=>{
 const {gh,h,token}=await world();
 try{
  issue(gh,1);issue(gh,2);
  await h.hub.start();
  await node(h,1);
  await until(()=>!!askedAbout(h,1)&&!!askedAbout(h,2));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,1),e=entry(q,1),other=entry(askedAbout(h,2),2);
  h.hub.store.write(emit=>emit('hub.underused','hub',{...q.data,top:[e,other,{...other,identity:undefined}]},false));
  await h.tool(token,'backlog_decide',{decisions:[
   {repo,number:1,decision:'defer',why:'Wait for #2.',until:['#2']},
   {repo,number:2,decision:'skip',why:'Done.'}
  ]});
  expect(of(h,'backlog.decided')).toHaveLength(2);
  expect(receipts(h)).toHaveLength(1);
  expect(receipts(h)[0]!.data).toMatchObject({identity:e.identity,answer:{kind:'defer',decided:of(h,'backlog.decided')[0]!.seq}});
 }finally{await h.stop()}
});

test('only the current required review triggers changes when the same draft revision is reviewed again',async()=>{
 const {gh,h,token}=await world({rules:true});
 try{
  issue(gh,6);
  await h.hub.start();
  h.hub.settings.set(repo,'rule:draft-changes','off');
  const c=await node(h,1);
  await h.tool(token,'item_give',{repo,number:6,role:'fix',why:'Small.',trivial:true});
  await done(c,await c.next('task.assign'),'Fixed.',diff(1));
  const first=await c.next('task.assign');
  await done(c,first,'Wrong file.\nVERDICT: changes');
  await until(()=>!!askedAbout(h,6,'fix'));
  const q=askedAbout(h,6,'fix');
  const op=createToken(h.db,'root',Date.now(),'operator');
  await h.tool(op,'item_give',{repo,number:6,role:'review',why:'Second opinion.'});
  const second=await c.next('task.assign');
  await done(c,second,'Still wrong.\nVERDICT: changes');
  await until(()=>entry(askedAbout(h,6,'fix'),6).identity.trigger.tasks.includes(second.task));
  expect(entry(askedAbout(h,6,'fix'),6).identity.trigger.tasks).toEqual([second.task]);
  expect(entry(q,6).identity.trigger.tasks).toEqual([first.task]);
 }finally{await h.stop()}
});

test('failed spawn after kinetic.start leaves the question visible',async()=>{
 const {gh,h,token}=await world();
 try{
  issue(gh,1);
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,1));
  await h.tool(token,'item_give',{repo,number:1,role:'triage',why:'Crash.'});
  const {task,attempt}=await c.next('task.assign');
  await c.request('task.journal',{task,attempt,n:1,entries:[{type:'kinetic.start',agent:'claude'}]});
  await c.request('task.journal',{task,attempt,n:2,entries:[{type:'kinetic.launch',agent:'claude',attempt:attempt+1,recovery:null}]});
  await c.request('task.fail',{task,attempt,reason:'spawn failed'});
  expect(of(h,'task.released').some(e=>e.subject===task)).toBe(true);
  expect(receipts(h)).toEqual([]);
 }finally{await h.stop()}
});

test('a room reply after a skipped GitHub comment starts another relook on the same head',async()=>{
 const {gh,h,token}=await world();
 try{
  person(gh,7,A);
  await h.hub.start();
  const c=await node(h,1);
  await h.tool(token,'item_give',{repo,number:7,role:'review',why:'Review.'});
  await done(c,await c.next('task.assign'),'Fine.\nVERDICT: approve');
  await comment(h,gh,7,71,'Please look again.');
  await until(()=>asks(h).some(q=>entry(q,7)?.step==='relook'));
  const first=entry(askedAbout(h,7),7).identity;
  await h.tool(token,'backlog_decide',{decisions:[{repo,number:7,decision:'skip',why:'Answered.'}]});
  expect(receipts(h).at(-1)?.data.identity).toEqual(first);
  const m=h.hub.rooms.post({kind:'person',login:'boss',account:602,key:'p602'},'#octo/project/7','One more question.');
  await h.hub.idleWatch.check();
  await until(()=>askedAbout(h,7).seq>m.seq);
  const next=entry(askedAbout(h,7),7).identity;
  expect(next.trigger).toMatchObject({kind:'person',by:'boss',event:m.seq});
  expect(next.id).not.toBe(first.id);
 }finally{await h.stop()}
});

test('the evidence window includes 5000 sequences but leaves older questions unanswered',async()=>{
 const {gh,h}=await world();
 try{
  issue(gh,1);issue(gh,2);
  await h.hub.start();
  await node(h,1);
  await until(()=>!!askedAbout(h,1)&&!!askedAbout(h,2));
  h.hub.idleWatch.stop();
  const top=[entry(askedAbout(h,1),1),entry(askedAbout(h,2),2)];
  const as_of=h.hub.store.head();
  h.hub.store.write(emit=>{
   emit('hub.underused','hub',{as_of,top},false);
   for(let i=0;i<4998;i++)emit('test.padding','hub',{});
   for(const e of top)h.hub.backlog.turns.decide(e,{decision:'skip',why:'Answered.'},{token:'morsel',scope:'lead'});
  });
  const result=h.hub.store.since(as_of+4999);
  expect(result.map(e=>e.type)).toEqual(['backlog.decided','backlog.decided','hub.answered']);
  expect(result[2]!.data.identity).toEqual(top[0].identity);
 }finally{await h.stop()}
});

test('GitHub and room words at the same time are ordered by event sequence',async()=>{
 let now=Date.now();
 const {gh,h,token}=await world({now:()=>now});
 try{
  person(gh,7,A);
  await h.hub.start();
  const c=await node(h,1);
  await h.tool(token,'item_give',{repo,number:7,role:'review',why:'Review.'});
  await done(c,await c.next('task.assign'),'Fine.\nVERDICT: approve');
  now+=1000;
  await comment(h,gh,7,71,'Please look again.');
  const m=h.hub.rooms.post({kind:'person',login:'boss',account:602,key:'p602'},'#octo/project/7','One more question.');
  const trigger=async()=> (await h.hub.backlog.list()).entries.find(e=>e.number===7)?.identity?.trigger;
  expect(await trigger()).toMatchObject({at:now,event:m.seq,by:'boss'});
  await comment(h,gh,7,72,'Another change.');
  expect(await trigger()).toMatchObject({at:now,event:of(h,'item.commented').at(-1)!.seq,by:'frank'});
 }finally{await h.stop()}
});

async function replay(h:StartedHub,token:string,since:number,expected:string[]){
 await h.hub.answered.idle();
 const again=await h.connect(token);
 await again.request('subscribe',{topics:['capacity'],since});
 const events=again.seen('event') as Ev[];
 expect([kept(events),kept([...events].reverse())]).toEqual([expected,expected]);
}

for(const relist of [false,true,'during verification'])test(`another checks failure on the same legacy head (relist: ${relist})`,async()=>{
 const {gh,h,token}=await world();
 let pause:ReturnType<typeof gh.hold>|undefined;
 try{
  gh.items.get(repo)!.push({number:20,title:'Change',labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr:{head:A,headRef:'kinetic/task-20'}});
  const run=(id:number,name:string,conclusion:string)=>gh.checkRuns.set(A,[{id,name,status:'completed',conclusion}]);
  const suite=(conclusion:string)=>h.webhook('check_suite',gh.payload('completed',repo,20,
   {check_suite:{head_sha:A,conclusion,app:{slug:'github-actions'},pull_requests:[{number:20,base:{repo:{full_name:repo}}}]}}));
  run(77,'lint','failure');
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,20,'fix'));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,20),first=entry(q,20).identity;
  expect(first).toMatchObject({head:A,trigger:{kind:'checks',runs:[77]}});
  if(relist==='during verification'){
   pause=gh.hold(`GET /repos/${repo}/pulls/20`);
   h.hub.backlog.turns.decide(entry(q,20),{decision:'skip',why:'Lint fixed.'},{token:'morsel',scope:'lead'});
   await pause.reached;
   await comment(h,gh,20,71,'Please check the new run.');
  }
  run(77,'lint','success');
  await suite('success');
  run(88,'test','failure');
  await suite('failure');
  expect(of(h,'item.checks').map(e=>e.data.checks)).toEqual(['success','failure']);
  const as_of=h.hub.store.head(),top=(await h.hub.backlog.list()).entries;
  expect(top[0]?.identity?.trigger).toEqual({kind:'checks',runs:[88],event:of(h,'item.checks').at(-1)!.seq});
  const next=relist?h.hub.store.write(emit=>emit('hub.underused','hub',{as_of,top},false)):null;
  if(next)expect(entry(next,20).identity.id).not.toBe(first.id);
  if(pause){
   expect(receipts(h)).toEqual([]);
   pause.release();
   await replay(h,token,q.seq-1,[`${next!.seq}:#20:fix`]);
   expect(receipts(h).map(e=>e.data.identity)).toEqual([first]);
  }
  await h.tool(token,'item_give',{repo,number:20,role:'fix',why:'Fix test.'});
  await launch(c,await c.next('task.assign'));
  await replay(h,token,q.seq-1,pause?[]:[`${q.seq}:#20:fix`]);
  expect(receipts(h).map(e=>e.data.question)).toEqual(pause?[q.seq,next!.seq]:next?[next.seq]:[]);
 }finally{pause?.release();await h.stop()}
});

for(const relist of [false,true])test(`a cancelled review changes the triage trigger (relist: ${relist})`,async()=>{
 const {gh,h,token}=await world();
 try{
  issue(gh,1);
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,1));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,1);
  expect(entry(q,1).identity.trigger.kind).toBe('no-task');
  await h.tool(token,'item_give',{repo,number:1,role:'review',why:'Check.'});
  const review=await c.next('task.assign');
  await h.tool(token,'task_cancel',{id:review.task,reason:'Not now.'});
  const as_of=h.hub.store.head(),top=(await h.hub.backlog.list()).entries;
  expect(top[0]?.identity?.trigger).toEqual({kind:'untriaged',task:Number(review.task),completions:[of(h,'task.cancelled').at(-1)!.seq]});
  const next=relist?h.hub.store.write(emit=>emit('hub.underused','hub',{as_of,top},false)):null;
  await h.tool(token,'item_give',{repo,number:1,role:'triage',why:'Crash.'});
  await launch(c,await c.next('task.assign'));
  await replay(h,token,q.seq-1,[`${q.seq}:#1:triage`]);
  expect(receipts(h).map(e=>e.data.question)).toEqual(next?[next.seq]:[]);
 }finally{await h.stop()}
});

test('a later unambiguous reminder cannot retire an ambiguous batch',async()=>{
 const {gh,h,token}=await world();
 try{
  issue(gh,1);
  await h.hub.start();
  await node(h,1);
  await until(()=>!!askedAbout(h,1));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,1),e=entry(q,1);
  const batch=h.hub.store.write(emit=>emit('hub.underused','hub',{...q.data,top:[e,e]},false));
  const reminder=h.hub.store.write(emit=>emit('hub.underused','hub',q.data,false));
  await h.tool(token,'backlog_decide',{decisions:[{repo,number:1,decision:'skip',why:'Answered.'}]});
  expect(receipts(h).map(e=>e.data.question)).toEqual([reminder.seq]);
  await replay(h,token,q.seq-1,Array(2).fill(`${batch.seq}:#1:triage`));
 }finally{await h.stop()}
});

for(const replacement of [88,undefined])test(`legacy checks need run evidence at launch without a webhook (replacement: ${replacement})`,async()=>{
 const {gh,h,token}=await world();
 try{
  gh.items.get(repo)!.push({number:20,title:'Change',labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr:{head:A,headRef:'kinetic/task-20'}});
  await h.hub.start();
  const read=async(id?:number)=>{
   gh.checkRuns.set(A,[{id,name:'lint',status:'completed',conclusion:'failure'}]);
   const e=(await h.hub.backlog.list()).entries[0]!;
   expect(e.round?.from).toBe('checks');
   return e.identity;
  };
  expect(await read()).toBeUndefined();
  const first=await read(77);
  expect(first?.trigger).toEqual({kind:'checks',runs:[77]});
  expect(await read(77)).toEqual(first);
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,20,'fix'));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,20);
  expect(entry(q,20).identity).toEqual(first);
  if(replacement)expect((await read(replacement))?.id).not.toBe(first!.id);
  await h.tool(token,'item_give',{repo,number:20,role:'fix',why:'Fix lint.'});
  const task=await c.next('task.assign');
  if(!replacement)gh.checkRuns.set(A,[{name:'lint',status:'completed',conclusion:'failure'}]);
  await launch(c,task);
  await replay(h,token,q.seq-1,[`${q.seq}:#20:fix`]);
  expect(receipts(h)).toEqual([]);
 }finally{await h.stop()}
});

for(const role of ['review','triage'])test(`reopened ${role} results on one task are distinct episodes`,async()=>{
 const {gh,h,token}=await world({rules:role==='review'});
 try{
  issue(gh,6);
  await h.hub.start();
  const c=await node(h,1);
  if(role==='review'){
   h.hub.settings.set(repo,'rule:draft-changes','off');
   await h.tool(token,'item_give',{repo,number:6,role:'fix',why:'Small.',trivial:true});
   await done(c,await c.next('task.assign'),'Fixed.',diff(1));
  }else await h.tool(token,'item_give',{repo,number:6,role,why:'Check.'});
  const first=await c.next('task.assign');
  const output=role==='review'?'VERDICT: changes':'PATHS: a.ts';
  await done(c,first,'Wrong file.\n'+output);
  await until(()=>!!askedAbout(h,6,'fix'));
  const q=askedAbout(h,6,'fix');
  await h.tool(createToken(h.db,'root',Date.now(),'operator'),'task_reopen',{id:first.task});
  const second=await c.next('task.assign');
  expect(second.task).toBe(first.task);
  await done(c,second,'Missing test.\n'+output);
  const end=of(h,'task.done').at(-1)!.seq;
  await until(()=>askedAbout(h,6,'fix').seq>end);
  const next=askedAbout(h,6,'fix');
  await h.tool(token,'item_give',{repo,number:6,role:'fix',why:'Missing test.'});
  await launch(c,await c.next('task.assign'));
  expect(receipts(h).map(e=>e.data.question)).toEqual([next.seq]);
  await replay(h,token,q.seq-1,[`${q.seq}:#6:fix`]);
  expect(entry(next,6).identity.trigger.completions).toEqual([end]);
  expect(entry(next,6).identity.id).not.toBe(entry(q,6).identity.id);
 }finally{await h.stop()}
});

for(const change of ['webhook','silent','none'])test(`legacy findings at launch (checks change: ${change})`,async()=>{
 const {gh,h,token}=await world();
 try{
  gh.items.get(repo)!.push({number:20,title:'Change',labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr:{head:A,headRef:'kinetic/task-20'}});
  await h.hub.start();
  const c=await node(h,1);
  await h.tool(token,'item_give',{repo,number:20,role:'review',why:'Review.'});
  await done(c,await c.next('task.assign'),'Wrong file.\nVERDICT: changes');
  await until(()=>!!askedAbout(h,20,'fix'));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,20,'fix');
  expect(entry(q,20).identity.trigger.kind).toBe('findings');
  if(change!=='none')gh.checkRuns.set(A,[{id:88,name:'test',status:'completed',conclusion:'failure'}]);
  if(change==='webhook')await h.webhook('check_suite',gh.payload('completed',repo,20,
   {check_suite:{head_sha:A,conclusion:'failure',app:{slug:'github-actions'},pull_requests:[{number:20,base:{repo:{full_name:repo}}}]}}));
  expect((await h.hub.backlog.list()).entries[0]?.round?.from).toBe(change==='none'?'findings':'checks');
  await h.tool(token,'item_give',{repo,number:20,role:'fix',why:'Fix test.'});
  await launch(c,await c.next('task.assign'));
  await replay(h,token,q.seq-1,change==='none'?[]:[`${q.seq}:#20:fix`]);
  expect(receipts(h).map(e=>e.data.question)).toEqual(change==='none'?[q.seq]:[]);
 }finally{await h.stop()}
});

test('missing review results or failing run IDs cannot identify a step',()=>{
 const e={repo,number:6,kind:'issue',step:'fix',next_role:'fix'} as const,draft={id:1,revision:1};
 // A v1 digest made before the validator required review evidence. Even matching copies prove nothing.
 const identity={...e,v:1,role:'fix',draft,trigger:{kind:'changes'},id:'86a1629232ff676f41f9207725333d6a21d1aba2f34bdc0f7392555a6ed3d887'};
 const top=[{...e,identity}];
 const question={seq:2,type:'hub.underused',data:{as_of:1,top}};
 const receipt={seq:4,type:'hub.answered',data:{v:1,question:2,identity,answer:{kind:'skip',decided:3}}};
 expect(deliver([receipt,question])).toEqual([{seq:2,top}]);
 expect(stepIdentity(e,{draft,trigger:{kind:'changes'}})).toBeUndefined();
 expect(stepIdentity(e,{draft,trigger:{kind:'changes',tasks:['1']}})).toBeUndefined();
 expect(stepIdentity({...e,step:'round'},{head:A,pull:20,draft,trigger:{kind:'checks',event:1}})).toBeUndefined();
});

for(const answer of ['give','ask','skip','defer'])for(const changed of [true,false])
test(`checks proof for ${answer} (changed: ${changed})`,async()=>{
 const cached=answer==='skip'||answer==='defer';
 const {gh,h,token}=await world({cached});
 try{
  const pr={head:A,headRef:'kinetic/task-20',mergeable:true};
  gh.items.get(repo)!.push({number:20,title:'Change',labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr});
  const run=(id:number)=>gh.checkRuns.set(A,[{id,name:'lint',status:'completed',conclusion:'failure'}]);
  run(77);
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,20,'fix'));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,20);
  expect(entry(q,20).identity.trigger.runs).toEqual([77]);
  if(changed){
   if(answer==='give')pr.mergeable=false;
   else run(88);
   const current=(await h.hub.backlog.list()).entries[0]!;
   if(answer==='give')expect(current.round?.from).toBe('conflict');
   else expect(current.identity?.trigger.runs).toEqual([cached?77:88]);
  }
  if(answer==='give'){
   await h.tool(token,'item_give',{repo,number:20,role:'fix',why:'Fix the blocker.'});
   await launch(c,await c.next('task.assign'));
  }else if(answer==='ask')await h.tool(token,'ask',{who:'boss',room:'#octo/project/20',text:'Retry lint?'});
  else{
   await h.tool(token,'backlog_decide',{decisions:[{repo,number:20,decision:answer,why:'Waiting.',...answer==='defer'?{until:['#2']}:{}}]});
   expect(of(h,'backlog.decided')).toHaveLength(1);
  }
  await replay(h,token,q.seq-1,changed?[`${q.seq}:#20:fix`]:[]);
  expect(receipts(h).map(e=>e.data.answer.kind)).toEqual(changed?[]:[answer]);
 }finally{await h.stop()}
});

test('same-head reopening starts a distinct no-task episode',async()=>{
 const {gh,h,token}=await world();
 try{
  person(gh,7,A);
  await h.hub.start();
  await h.webhook('pull_request',gh.payload('opened',repo,7));
  await node(h,1);
  await until(()=>!!askedAbout(h,7));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,7);
  expect(entry(q,7).identity).toMatchObject({head:A,trigger:{kind:'no-task'}});
  for(const action of ['closed','reopened']){
   gh.items.get(repo)![0]!.state=action==='closed'?'closed':'open';
   await h.webhook('pull_request',gh.payload(action,repo,7));
  }
  const as_of=h.hub.store.head(),top=(await h.hub.backlog.list()).entries;
  const next=h.hub.store.write(emit=>emit('hub.underused','hub',{as_of,top},false));
  await h.tool(token,'backlog_decide',{decisions:[{repo,number:7,decision:'skip',why:'Already reviewed.'}]});
  expect(receipts(h).map(e=>e.data.question)).toEqual([next.seq]);
  await replay(h,token,q.seq-1,[`${q.seq}:#7:review`]);
  expect(entry(next,7).identity.id).not.toBe(entry(q,7).identity.id);
 }finally{await h.stop()}
});

test('delivery keeps conflicting draft, pull and round evidence',()=>{
 const draft={id:1,revision:1,issue:6},round={from:'checks',pull:20},kinetic={pull:20,legacy:false,blocker:'checks-failing'};
 const e={repo,number:6,kind:'issue',step:'round',next_role:'fix',draft,round,kinetic} as const;
 const identity=stepIdentity(e,{draft,head:A,pull:20,trigger:{kind:'checks',runs:[77],event:1}})!;
 const receipt={seq:4,type:'hub.answered',data:{v:1,question:2,identity,answer:{kind:'skip',decided:3}}};
 for(const change of [null,{draft:{...draft,revision:2}},{draft:{...draft,id:2}},{round:{...round,pull:21}},
  {round:{...round,from:'conflict'}},{kinetic:{...kinetic,pull:21}},{kinetic:{...kinetic,blocker:'findings'}}]){
  const top=[{...e,...change,identity}],q={seq:2,type:'hub.underused',data:{as_of:1,top}};
  for(const order of [[q,receipt],[receipt,q]])expect(deliver(order)).toEqual(change?[{seq:2,top}]:[]);
 }
});

for(const answer of ['give','ask','skip','defer'])for(const change of ['none','comment','retry','replacement','already replaced',...answer==='give'?['cancel','unknown']:[]])
test(`paused proof for ${answer} with ${change}`,async()=>{
 const {gh,h,token}=await world({cached:true});
 const path=`GET /repos/${repo}/pulls/20`;
 let pause:ReturnType<typeof gh.hold>|undefined;
 try{
  const pr={head:A,headRef:'kinetic/task-20',mergeable:true as boolean|null};
  gh.items.get(repo)!.push({number:20,title:'Change',labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr});
  const run=(id:number)=>gh.checkRuns.set(A,[{id,name:'lint',status:'completed',conclusion:'failure'}]);
  run(77);
  await h.hub.start();
  const c=await node(h,1);
  await until(()=>!!askedAbout(h,20,'fix'));
  h.hub.idleWatch.stop();
  const q=askedAbout(h,20),original=entry(q,20);
  expect(original.identity.trigger.runs).toEqual([77]);
  if(change==='already replaced')run(88);
  let task;
  if(answer==='give'){
   await h.tool(token,'item_give',{repo,number:20,role:'fix',why:'Fix lint.'});
   task=await c.next('task.assign');
  }
  pause=gh.hold(path);
  if(task)await launch(c,task);
  else if(answer==='ask')await h.tool(token,'ask',{who:'boss',room:'#octo/project/20',text:'Retry lint?'});
  else await h.tool(token,'backlog_decide',{decisions:[{repo,number:20,decision:answer,why:'Waiting.',...answer==='defer'?{until:['#2']}:{}}]});
  await pause.reached;
  expect(receipts(h)).toEqual([]);
  const rejected=change==='already replaced'||change==='unknown';
  const expected=rejected?[`${q.seq}:#20:fix`]:[];
  if(change==='comment')await comment(h,gh,20,71,'Please look again.');
  if(change==='cancel')await h.tool(token,'task_cancel',{id:task.task,reason:'Already fixed.'});
  if(change==='unknown')pr.mergeable=null;
  // A later read of the runs would get the opposite answer in both directions.
  if(change==='already replaced')run(77);
  if(change==='replacement'){
   run(88);
   const identity=stepIdentity(original,{head:A,pull:20,trigger:{kind:'checks',runs:[88]}});
   expect(identity?.id).toBeString();
   expect(identity?.id).not.toBe(original.identity.id);
   const as_of=h.hub.store.head(),top=[{...original,identity}];
   const next=h.hub.store.write(emit=>emit('hub.underused','hub',{as_of,top},false));
   expected.push(`${next.seq}:#20:fix`);
  }
  if(change==='retry'){
   pr.mergeable=null;
   const retry=gh.hold(path);
   pause.release();
   pause=retry;
   expect(await Promise.race([retry.reached.then(()=>true),h.hub.answered.idle().then(()=>false)])).toBe(true);
   pr.mergeable=true;
  }
  pause.release();
  await replay(h,token,q.seq-1,expected);
  expect(receipts(h).map(e=>e.data)).toMatchObject(rejected?[]:[{question:q.seq,identity:original.identity,answer:{kind:answer}}]);
 }finally{pause?.release();await h.stop()}
});
