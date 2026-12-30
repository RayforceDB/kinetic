import {test,expect} from 'bun:test';
import {createECDH,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// What waits on someone while agents are free is asked about (HUB.md, Nudges): a hold that has stood for long,
// released or kept by whoever may; what only the lead takes further, once agents are free and it has waited.

const repo='octo/project',A='a'.repeat(40),room='#octo/project/27';
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const questions=(h:StartedHub)=>events(h,'room.message').filter(e=>e.subject===room&&e.kind==='question');

async function world(o:{holdMs?:number,waitMs?:number,mergeWaitMs?:number,now?:()=>number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:27,title:'Parallel joins',labels:[],user:{id:5,login:'erin'},pr:{head:A,headRef:'joins',mergeableState:'clean'}});
 gh.checkRuns.set(A,[{name:'ci',status:'completed',conclusion:'success'}]);
 const h=await startHub({fake:gh,prStatus:{delayMs:0},operators:['boss'],...o.now?{now:o.now}:{},nudges:{holdMs:o.holdMs??40,waitMs:o.waitMs??0,everyMs:3_600_000,...o.mergeWaitMs!==undefined?{mergeWaitMs:o.mergeWaitMs}:{}}});
 await h.hub.start();
 gh.permissions.set(`${repo} mia`,'write');
 return {gh,h,lead:createToken(h.db,'morsel',Date.now(),'lead')};
}

test('a hold that stood for long is asked about: released by a maintainer\'s answer, not by the lead\'s for a hold it did not give, and it holds back no work',async()=>{
 // The hub's clock moves only here: how long a step really takes decides nothing.
 const holdMs=40;let clock=Date.now();
 const {h,lead}=await world({holdMs,now:()=>clock});
 try{
  const op=createToken(h.db,'ops',Date.now(),'operator');
  await h.tool(op,'pr_hold',{repo,number:27,why:'Waiting for the fix of a reproduced deadlock.'});
  // Not long enough yet, by a millisecond: nothing is asked.
  clock+=holdMs-1;
  h.hub.nudges.holds();
  expect(questions(h)).toEqual([]);
  clock+=1;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  const [q]=questions(h);
  expect(q).toMatchObject({about:'hold',mentions:['operators','maintainers'],options:[{label:'Release it'},{label:'Keep it held'}]});
  expect(q.text).toContain('ops (operator) stopped this pull request from being merged');expect(q.text).toContain('What is needed:');
  expect(q.text).toContain('Waiting for the fix of a reproduced deadlock.');
  expect(events(h,'hub.nudged')).toEqual([expect.objectContaining({subject:`${repo}#27`,about:'hold',repo,number:27})]);
  // Asked once while unanswered.
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  // The question holds back no work on the pull request: its review is still in the backlog.
  const b=await h.tool(lead,'backlog',{accounted:true});
  expect(b.entries.map((e:any)=>e.number)).toContain(27);
  // The lead answers release: it releases only a lead's hold, so this one stays.
  await h.tool(lead,'room_post',{room,kind:'answer',reply_to:q.seq,text:'Release it'});
  await Bun.sleep(5);
  expect(h.db.exists('pr_hold',{repo,number:27})).toBe(true);
  // A maintainer releases it.
  const mia=await h.board(h.signIn('mia',31));
  await mia.request('room.post',{room,kind:'answer',reply_to:q.seq,text:'Release it'});
  for(let i=0;i<100&&h.db.exists('pr_hold',{repo,number:27});i++)await Bun.sleep(5);
  expect(h.db.exists('pr_hold',{repo,number:27})).toBe(false);
  expect(events(h,'pr.released').at(-1)).toMatchObject({by:'mia',by_kind:'maintainer',held:{by:'ops',by_kind:'operator'}});
 }finally{await h.stop()}
});

test('a hold kept is asked about again a while after the answer',async()=>{
 // The hub's clock moves only here: how long a step really takes decides nothing.
 const holdMs=40;let clock=Date.now();
 const {h,lead}=await world({holdMs,now:()=>clock});
 try{
  await h.tool(lead,'pr_hold',{repo,number:27,why:'After the release.'});
  clock+=holdMs;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  const [q]=questions(h);
  // Answered more than holdMs after the question: the time runs from the answer, not from the hold or the question.
  clock+=2*holdMs;
  const boss=await h.board(h.signIn('boss',9));
  await boss.request('room.post',{room,kind:'answer',reply_to:q.seq,text:'Keep it held'});
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  // A millisecond before its time: still held, not asked again.
  clock+=holdMs-1;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  expect(h.db.exists('pr_hold',{repo,number:27})).toBe(true);
  clock+=1;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(2);
  // Asked again once, while that question is unanswered, however long it stands.
  clock+=2*holdMs;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(2);
 }finally{await h.stop()}
});

test('what only the lead takes further is asked about once agents are free and it waited, once for each reason',async()=>{
 const {h}=await world({waitMs:30});
 try{
  const waits={repo,number:27,kind:'pr',reason:'lead-decides',detail:'a person asked for changes: a round from a person\'s change request is the lead\'s to give'};
  // First seen: its time starts.
  h.hub.nudges.backlog(2,[waits]);
  await Bun.sleep(40);
  // No free agents: nothing is asked.
  h.hub.nudges.backlog(0,[waits]);
  expect(questions(h)).toEqual([]);
  h.hub.nudges.backlog(2,[waits,{...waits,number:28,reason:'in-flight'}]);
  const [q]=questions(h);
  expect(q).toMatchObject({about:'lead-decides',mentions:['operators','maintainers']});
  expect(q.text).toContain('waits on a decision only the lead takes: a person asked for changes');
  h.hub.nudges.backlog(2,[waits]);
  expect(questions(h)).toHaveLength(1);
  // Another reason it waits for: asked about after its own wait.
  const other={...waits,detail:'Kinetic\'s own pull request is a draft on GitHub'};
  h.hub.nudges.backlog(2,[other]);
  expect(questions(h)).toHaveLength(1);
  await Bun.sleep(40);
  h.hub.nudges.backlog(2,[other]);
  expect(questions(h)).toHaveLength(2);
 }finally{await h.stop()}
});

test('a pull request ready to merge that stands unmerged while agents are free is asked about once',async()=>{
 const {h}=await world({waitMs:0,mergeWaitMs:30});
 try{
  const ready={repo,number:27,kind:'pr',reason:'ready-to-merge',detail:'ready to merge: a person\'s or the lead\'s call (or auto-merge\'s)'};
  h.hub.nudges.backlog(2,[ready]);
  h.hub.nudges.backlog(2,[ready]);
  // Not long enough: the merge wait is its own, longer than the lead's.
  expect(questions(h)).toEqual([]);
  await Bun.sleep(40);
  h.hub.nudges.backlog(2,[ready]);
  const [q]=questions(h);
  expect(q).toMatchObject({about:'ready-to-merge',mentions:['operators','maintainers']});
  expect(q.text).toContain('What happened: #27 is ready to merge');
  expect(q.text).toContain('What is needed: the lead merges it');
  h.hub.nudges.backlog(2,[ready]);
  expect(questions(h)).toHaveLength(1);
 }finally{await h.stop()}
});

// Holds on items the hub knows closed (#273). The hub's clock moves only by pass; webhooks carry GitHub's time (at, in seconds);
// a lead listens, so each question is its own for leadMs before it is people's.
const holdMs=60_000,leadMs=10_000,B='b'.repeat(40);
async function held(o:{number?:number,hold?:'pr_hold'|'draft_hold'}={}){
 const number=o.number??27,gh=fakeGitHub(),user={id:42,login:'maintainer'};
 let clock=Date.now(),at=1000;const pushed:string[]=[];
 gh.addRepo(9,{id:100,full_name:repo,files:{'a.ts':'a\n'}});
 const items=gh.items.get(repo)!;
 items.push({number:6,title:'Crash',labels:[],user},{number:27,title:'Parallel joins',labels:[],user,pr:{head:A,headRef:'joins',mergeableState:'clean'}},
  {number:28,title:'Parallel joins again',labels:[],user,pr:{head:B,headRef:'joins-2',mergeableState:'clean'}});
 const h=await startHub({fake:gh,prStatus:{delayMs:0},operators:['boss'],now:()=>clock,drafts:{rounds:1},idle:{delayMs:60_000,leadWaitMs:leadMs},
  push:{fetch:(async(_:string,init:RequestInit)=>{pushed.push(new Headers(init.headers).get('topic')!);return new Response(null,{status:201})}) as unknown as typeof fetch,allowed:()=>true},nudges:{holdMs,everyMs:3_600_000}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead'),listening=await h.connect(lead);
 await listening.request('subscribe',{topics:['rooms']});
 const boss=await h.board(h.signIn('boss',5));
 await boss.request('snapshot');   // the first look: everything so far is read
 const w={h,lead,boss,number,
  // The operator's browser gets notifications from here on; pushed: the questions it was told of.
  subscribe:()=>boss.request('push.subscribe',{endpoint:'https://push.test/boss',keys:{p256dh:createECDH('prime256v1').generateKeys().toString('base64url'),auth:randomBytes(16).toString('base64url')}}),
  pushed:()=>pushed.map(t=>Number(/^need-(\d+)$/.exec(t)?.[1])),
  pass:(ms:number)=>{clock+=ms;h.hub.nudges.holds()},
  hold:(n=number,tool:string=o.hold??'pr_hold')=>h.tool(lead,tool,{repo,number:n,why:'Waiting for the benchmark.'}),
  // GitHub closes or reopens an item and says so.
  async say(action:'closed'|'reopened',n=number){
   const i=items.find(i=>i.number===n)!,state=action==='closed'?'closed':'open',p=gh.payload(action,repo,n,{sender:user}) as any;
   i.state=state;
   Object.assign(p.pull_request??p.issue,{state,updated_at:new Date(1000*++at).toISOString()});
   expect((await h.webhook(p.pull_request?'pull_request':'issues',p)).status).toBe(200);
  },
  // A comment on a pull request that shows it in this state: it times the metadata, never the state kept.
  async comment(state:'open'|'closed',n=number){
   const {pull_request:pr,...p}=gh.payload('created',repo,n,{sender:user}) as any;
   expect((await h.webhook('issue_comment',{...p,issue:{number:n,title:pr.title,state,labels:[],user,html_url:pr.html_url,pull_request:{html_url:pr.html_url},updated_at:new Date(1000*++at).toISOString()},
    comment:{id:600+at,user,body:'A comment',html_url:pr.html_url}})).status).toBe(200);
  },
  item:(n=number)=>h.db.get<{state:string,meta_state:string|null}>('item',{repo,number:n},{cols:['state','meta_state']}),
  row:(n=number)=>h.db.get<Record<string,unknown>>('pr_hold',{repo,number:n}),
  asked:(n=number)=>events(h,'room.message').filter(e=>e.subject===`#${repo}/${n}`&&e.about==='hold').map(e=>e.seq),
  // What people have of an item: its entries on "Needs you" (also in the snapshot) and its room's unread count.
  async people(n=number){
   const name=`#${repo}/${n}`,needs=(await boss.request('needs.list')).needs as any[],{board}=await boss.request('snapshot');
   expect(board.waiting.map((x:any)=>x.request)).toEqual(needs.map(x=>x.request));
   return {needs:needs.filter(x=>x.room===name).map(x=>x.request),unread:board.rooms.find((r:any)=>r.room===name)?.unread??0};
  },
  answer:(q:number,text:string,n=number)=>boss.request('room.post',{room:`#${repo}/${n}`,kind:'answer',reply_to:q,text}),
 };
 return w;
}
const nobody={needs:[],unread:0};

test('a hold on a pull request closed before its first question is not asked about; reopened, it is on the next pass (#273)',async()=>{
 const w=await held();
 try{
  await w.hold();
  const row=w.row();
  await w.say('closed');
  for(let i=0;i<3;i++)w.pass(holdMs);
  expect(w.asked()).toEqual([]);
  expect(await w.people()).toEqual(nobody);
  // The hold stands as it was: nothing released it.
  expect(w.row()).toEqual(row);
  expect(events(w.h,'pr.released')).toEqual([]);
  await w.say('reopened');
  w.pass(0);
  expect(w.asked()).toHaveLength(1);
  w.pass(leadMs);
  expect(await w.people()).toEqual({needs:w.asked(),unread:1});
 }finally{await w.h.stop()}
});

test('a hold reopened before it stood for long is asked about when it has, not later (#273)',async()=>{
 const w=await held();
 try{
  await w.hold();
  await w.say('closed');
  await w.say('reopened');
  w.pass(holdMs-1);
  expect(w.asked()).toEqual([]);
  w.pass(1);
  expect(w.asked()).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('a hold kept, then its pull request closed, is not asked about again; reopened, it is once a while passed since the answer (#273)',async()=>{
 const w=await held();
 try{
  await w.hold();
  const row=w.row();
  w.pass(holdMs);
  const [q]=w.asked();
  await w.answer(q!,'Keep it held');
  await w.say('closed');
  w.pass(holdMs-1);
  await w.say('reopened');
  // Closed and reopened meanwhile: the time still runs from the answer.
  w.pass(0);
  expect(w.asked()).toEqual([q!]);
  await w.say('closed');
  for(let i=0;i<3;i++)w.pass(holdMs);
  expect(w.asked()).toEqual([q!]);
  expect(await w.people()).toEqual(nobody);
  expect(w.row()).toEqual(row);
  expect(events(w.h,'pr.released')).toEqual([]);
  await w.say('reopened');
  w.pass(0);
  expect(w.asked()).toHaveLength(2);
 }finally{await w.h.stop()}
});

test('a hold question unanswered when its pull request closes leaves people\'s list and unread count, and is back, the same one, when it reopens (#273)',async()=>{
 const w=await held();
 try{
  await w.hold();
  const row=w.row();
  w.pass(holdMs);
  const [q]=w.asked();
  expect(await w.people()).toEqual(nobody);   // the lead's first
  await w.say('closed');
  w.pass(leadMs);
  expect(await w.people()).toEqual(nobody);
  expect(w.row()).toEqual(row);
  expect(events(w.h,'pr.released')).toEqual([]);
  // Something else for people in the same room still counts.
  const other=(await w.h.tool(w.lead,'ask',{who:'boss',text:'Which release is this for?',room})).question;
  expect(await w.people()).toEqual({needs:[other],unread:1});
  await w.answer(other,'The next one.');
  await w.say('reopened');
  w.pass(holdMs);
  expect(w.asked()).toEqual([q!]);
  expect((await w.people()).needs).toEqual([q!]);
  // Closed once it was people's already: off again.
  await w.say('closed');
  expect(await w.people()).toEqual(nobody);
  await w.say('reopened');
  // Its answer still does what it says.
  await w.answer(q!,'Release it');
  for(let i=0;i<100&&w.row();i++)await Bun.sleep(5);
  expect(w.row()).toBeNull();
 }finally{await w.h.stop()}
});

test('a hold question the lead passed on to a person leaves their list and unread count while the pull request is closed (#273)',async()=>{
 const w=await held();
 try{
  await w.hold();
  w.pass(holdMs);
  const [q]=w.asked();
  const mine=(await w.h.tool(w.lead,'ask',{who:'boss',text:'Does it still wait for the benchmark?',room,passes:q})).question;
  expect(await w.people()).toEqual({needs:[mine],unread:1});
  await w.say('closed');
  expect(await w.people()).toEqual(nobody);
  w.pass(leadMs);
  expect(await w.people()).toEqual(nobody);
  await w.say('reopened');
  w.pass(holdMs);
  expect(w.asked()).toEqual([q!]);
  expect(await w.people()).toEqual({needs:[mine],unread:1});
 }finally{await w.h.stop()}
});

test('a hold question the lead passes on once the pull request is closed notifies nobody and is on nobody\'s list; reopened, it notifies once, as one passed on then does (#273, #278)',async()=>{
 const w=await held();
 try{
  await w.hold();
  w.pass(holdMs);
  const [q]=w.asked(),passOn=async()=>(await w.h.tool(w.lead,'ask',{who:'boss',text:'Does it still wait for the benchmark?',room,passes:q})).question as number;
  await w.subscribe();
  await w.say('closed');
  const first=await passOn();
  expect(await w.people()).toEqual(nobody);
  expect(w.pushed()).toEqual([]);
  await w.say('reopened');
  expect(await w.people()).toEqual({needs:[first],unread:1});
  expect(w.pushed()).toEqual([first]);
  const second=await passOn();
  expect(second).not.toBe(first);
  expect(w.pushed()).toEqual([first,second]);
 }finally{await w.h.stop()}
});

test('a hold is asked about where the hub does not know its pull request closed: no row of it, or a later comment that showed it open (#273)',async()=>{
 const w=await held();
 try{
  await w.hold();
  await w.hold(28);
  expect(w.item()).toBeNull();
  await w.say('closed',28);
  await w.comment('open',28);
  expect(w.item(28)).toEqual({state:'closed',meta_state:'open'});
  w.pass(holdMs);
  expect(w.asked()).toHaveLength(1);
  expect(w.asked(28)).toHaveLength(1);
  w.pass(leadMs);
  expect(await w.people()).toEqual({needs:w.asked(),unread:1});
  expect(await w.people(28)).toEqual({needs:w.asked(28),unread:1});
  // A comment that shows it closed too: known closed.
  await w.comment('closed',28);
  expect(await w.people(28)).toEqual(nobody);
 }finally{await w.h.stop()}
});

test('a held successor of a closed pull request, and an open pull request, are asked about as before (#273)',async()=>{
 const w=await held();
 try{
  await w.hold();
  await w.hold(28);
  await w.say('closed');
  await w.say('reopened',28);
  expect(w.item(28)).toEqual({state:'open',meta_state:'open'});
  w.pass(holdMs);
  expect(w.asked()).toEqual([]);
  expect(w.asked(28)).toHaveLength(1);
  w.pass(leadMs);
  expect(await w.people()).toEqual(nobody);
  expect(await w.people(28)).toEqual({needs:w.asked(28),unread:1});
 }finally{await w.h.stop()}
});

test('a held live draft is asked about while its issue is open, not once it is closed (#273)',async()=>{
 const w=await held({number:6,hold:'draft_hold'});
 try{
  await give(w.h,repo,6,'fix');
  const c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n'});
  await w.h.hub.publish.idle();
  expect(w.h.hub.drafts.live(repo,6)).toMatchObject({state:'open'});
  await w.hold();
  const row=w.row();
  await w.say('reopened');   // the hub knows the issue, open
  expect(w.item()).toEqual({state:'open',meta_state:null});
  w.pass(holdMs);
  const [q]=w.asked();
  expect(events(w.h,'room.message').find(e=>e.seq===q)!.text).toContain('stopped this draft from going on');
  w.pass(leadMs);
  expect(await w.people()).toEqual({needs:[q],unread:1});
  await w.say('closed');
  expect(await w.people()).toEqual(nobody);
  expect(w.row()).toEqual(row);
 }finally{await w.h.stop()}
});

// A hold's question however long it stands (#275). The hub's clock starts 90 days back, since a test's web session ends by
// the real one, and its database is on disk, so a restart reads it again. boss operates the hub, mia maintains the project,
// eve can only sign in.
const day=24*3600_000,month=30*day,leadWaitMs=1800_000;
async function standing(){
 const gh=fakeGitHub(),user={id:42,login:'maintainer'},dir=mkdtempSync(join(tmpdir(),'kinetic-holds-'));
 let clock=Date.now()-90*day,at=1000,token='';
 gh.addRepo(9,{id:100,full_name:repo});
 gh.permissions.set(`${repo} mia`,'write');
 const items=gh.items.get(repo)!;
 items.push({number:27,title:'Parallel joins',labels:[],user,pr:{head:A,headRef:'joins',mergeableState:'clean'}},
  {number:28,title:'Parallel joins again',labels:[],user,pr:{head:B,headRef:'joins-2',mergeableState:'clean'}});
 const people=[['boss',5],['mia',31],['eve',32]] as const;
 async function start(){
  const h=await startHub({db:new Rdb({dir:join(dir,'hub.rdb')}),fake:gh,prStatus:{delayMs:0},operators:['boss'],now:()=>clock,idle:{delayMs:60_000,leadWaitMs},nudges:{holdMs:day,everyMs:3_600_000}});
  await h.hub.start();
  const lead=token||=createToken(h.db,'morsel',Date.now(),'lead');
  await (await h.connect(lead)).request('subscribe',{topics:['rooms']});
  const boards=Object.fromEntries(await Promise.all(people.map(async([login,id])=>[login,await h.board(h.signIn(login,id))] as const)));
  return {h,lead,boards};
 }
 let up=await start();
 const down=async()=>{await up.h.stop();up.h.db.close()};
 const w={
  get h(){return up.h},get lead(){return up.lead},
  now:()=>clock,
  pass(ms:number){clock+=ms;up.h.hub.nudges.holds()},
  /** Moves the clock to this long after a message, and has the hub look at its holds. */
  after(seq:number,ms:number){w.pass(up.h.db.get<{ts:number}>('message',{seq})!.ts+ms-clock)},
  async restart(){await down();up=await start()},
  async stop(){await down();rmSync(dir,{recursive:true,force:true})},
  hold:(n=27)=>up.h.tool(up.lead,'pr_hold',{repo,number:n,why:'Waiting for the benchmark.'}),
  held:(n=27)=>up.h.db.exists('pr_hold',{repo,number:n}),
  asked:(n=27)=>events(up.h,'room.message').filter(e=>e.subject===`#${repo}/${n}`&&e.about==='hold').map(e=>e.seq),
  ask:async(who:string,x:Record<string,unknown>={})=>(await up.h.tool(up.lead,'ask',{who,text:'Does it still wait for the benchmark?',room,...x})).question as number,
  answer:(login:string,seq:number,text:string)=>up.boards[login]!.request('room.post',{room,kind:'answer',reply_to:seq,text}),
  dismiss:(login:string,seq:number,later=false)=>up.boards[login]!.request('needs.dismiss',later?{seq,later}:{seq}),
  list:async(login:string)=>(await up.boards[login]!.request('needs.list')).needs as any[],
  // What each of them has on "Needs you", the same in the board's snapshot.
  async needs(){
   const out:Record<string,number[]>={};
   for(const [login] of people){
    out[login]=(await w.list(login)).map(x=>x.request);
    expect((await up.boards[login]!.request('snapshot')).board.waiting.map((x:any)=>x.request)).toEqual(out[login]);
   }
   return out;
  },
  async say(action:'closed'|'reopened',n=27){
   const state=action==='closed'?'closed':'open',p=gh.payload(action,repo,n,{sender:user}) as any;
   items.find(i=>i.number===n)!.state=state;
   Object.assign(p.pull_request,{state,updated_at:new Date(1000*++at).toISOString()});
   expect((await up.h.webhook('pull_request',p)).status).toBe(200);
  },
  // Held, and asked about once it stood a day; the lead leaves it.
  async question(n=27){await w.hold(n);w.pass(day);const q=w.asked(n).at(-1)!;w.pass(leadWaitMs);return q},
  async released(){for(let i=0;i<100&&w.held();i++)await Bun.sleep(5);expect(w.held()).toBe(false)},
 };
 return w;
}
const none={boss:[],mia:[],eve:[]};

test('a hold question stays on "Needs you" past 30 days, the only one asked, also after a restart; its answer releases the hold (#275)',async()=>{
 const w=await standing();
 try{
  const q=await w.question(),listed={boss:[q],mia:[q],eve:[]};
  for(const ms of [month-1,month,month+1,month+day]){
   w.after(q,ms);
   expect(await w.needs()).toEqual(listed);
  }
  await w.restart();
  w.pass(0);
  expect(await w.needs()).toEqual(listed);
  expect(w.asked()).toEqual([q]);
  await w.answer('mia',q,'Release it');
  await w.released();
  expect(await w.needs()).toEqual(none);
 }finally{await w.stop()}
});

test('a hold question of a closed pull request is on nobody\'s list; reopened after more than 30 days, the same one is back (#275)',async()=>{
 const w=await standing();
 try{
  const q=await w.question();
  await w.say('closed');
  expect(await w.needs()).toEqual(none);
  w.after(q,month+day);
  expect(await w.needs()).toEqual(none);
  await w.restart();
  expect(await w.needs()).toEqual(none);
  await w.say('reopened');
  w.pass(0);
  expect(await w.needs()).toEqual({boss:[q],mia:[q],eve:[]});
  expect(w.asked()).toEqual([q]);
 }finally{await w.stop()}
});

test('a hold question the lead passed on is one entry for each person, past 30 days too, and an answer to either clears both (#275)',async()=>{
 const w=await standing();
 try{
  await w.hold();
  w.pass(day);
  const [q]=w.asked() as [number],copy=await w.ask('boss',{passes:q});
  // The lead's time over, and for a day after it passed the question on: only whom it asked.
  w.pass(leadWaitMs);
  expect(await w.needs()).toEqual({boss:[copy],mia:[],eve:[]});
  for(const ms of [day+1,month-1,month,month+day]){
   w.after(copy,ms);
   expect(await w.needs()).toEqual({boss:[copy],mia:[q],eve:[]});
  }
  // Passed on again, that old: the newest that reaches each.
  const again=await w.ask('maintainers',{passes:q});
  expect(await w.needs()).toEqual({boss:[again],mia:[again],eve:[]});
  w.pass(day+1);
  expect(await w.needs()).toEqual({boss:[again],mia:[again],eve:[]});
  expect(w.asked()).toEqual([q]);
  // Kept by an answer to the hub's own question: nothing is left until it asks again.
  await w.answer('mia',q,'Keep it held');
  expect(await w.needs()).toEqual(none);
  w.pass(day-1);
  expect(w.asked()).toEqual([q]);
  expect(await w.needs()).toEqual(none);
  w.pass(1);
  const next=w.asked().at(-1)!;
  expect(w.asked()).toEqual([q,next]);
  w.after(next,month+day);
  expect(await w.needs()).toEqual({boss:[next],mia:[next],eve:[]});
  // Released by an answer to what the lead made of it.
  const last=await w.ask('boss',{passes:next});
  w.after(last,day+1);
  expect(await w.needs()).toEqual({boss:[last],mia:[next],eve:[]});
  await w.answer('boss',last,'Release it');
  await w.released();
  expect(await w.needs()).toEqual(none);
 }finally{await w.stop()}
});

test('a hold question passed on for a task stays when that task ends: the hold still stands (#275)',async()=>{
 const w=await standing();
 try{
  await w.hold();
  w.pass(day);
  const [q]=w.asked() as [number];
  await give(w.h,repo,27,'review');
  const task=w.h.db.get<{id:number}>('task',{repo,number:27})!.id;
  const copy=await w.ask('boss',{passes:q,task}),other=await w.ask('boss',{task});
  expect((await w.needs()).boss).toEqual([other,copy]);
  w.h.hub.coord.cancel(task,'Not needed.');
  // Nothing goes on there now: the other waits for its answer too (#458), until work does.
  expect((await w.needs()).boss).toEqual([other,copy]);
  await give(w.h,repo,27,'review');
  expect((await w.needs()).boss).toEqual([copy]);
 }finally{await w.stop()}
});

test('a released hold has no question on "Needs you", a replaced one only that of the new hold, and nothing else leaves with them (#275)',async()=>{
 const w=await standing();
 try{
  await w.hold(28);
  const q=await w.question(),[other]=w.asked(28) as [number];
  const copy=await w.ask('boss',{passes:q}),apart=await w.ask('boss',{text:'Which release is this for?'});
  expect((await w.needs()).boss).toEqual([apart,copy,other]);
  // Given again: what the hub asked about the hold before it decides nothing now; what the lead put to a person still waits
  // for them, also once the hub asks anew and that is the lead's first.
  await w.hold();
  expect(await w.needs()).toEqual({boss:[apart,copy,other],mia:[other],eve:[]});
  w.pass(day);
  expect((await w.needs()).boss).toEqual([apart,copy,other]);
  w.pass(leadWaitMs);
  const next=w.asked().at(-1)!;
  expect(w.asked()).toEqual([q,next]);
  expect(await w.needs()).toEqual({boss:[next,apart,other],mia:[next,other],eve:[]});
  await w.h.tool(w.lead,'pr_release',{repo,number:27});
  expect(await w.needs()).toEqual({boss:[apart,other],mia:[other],eve:[]});
  // Past 30 days: the other hold's question stays, the question about something else leaves as before.
  w.after(apart,month-1);
  expect((await w.needs()).boss).toEqual([apart,other]);
  w.pass(1);
  expect(await w.needs()).toEqual({boss:[other],mia:[other],eve:[]});
 }finally{await w.stop()}
});

test('a hold question passed on just after the hold was given again is on the list of whom it asks, until they answer or it is released',async()=>{
 const w=await standing();
 try{
  await w.hold();
  const q=await w.question();
  await w.hold();
  const copy=await w.ask('boss',{passes:q});
  expect(await w.needs()).toEqual({boss:[copy],mia:[],eve:[]});
  await w.answer('boss',copy,'Split it.');
  expect(await w.needs()).toEqual(none);
  const again=await w.ask('boss',{passes:w.asked().at(-1)!}).catch(()=>null);
  expect(again).toBeNull();
  // Released, then held for something else: an unanswered one of the hold before does not come back.
  w.pass(day);
  const next=w.asked().at(-1)!,last=await w.ask('boss',{passes:next});
  expect((await w.needs()).boss).toEqual([last]);
  await w.h.tool(w.lead,'pr_release',{repo,number:27});
  await w.hold();
  expect(await w.needs()).toEqual(none);
 }finally{await w.stop()}
});

test('other questions and mentions leave after 30 days as before; a hold question that old is put aside and sent back as any (#275)',async()=>{
 const w=await standing();
 try{
  const q=await w.question(),plain=await w.ask('boss');
  const mention=(await w.h.board(w.h.signIn('erin',33)).then(b=>b.request('room.post',{room:'#lobby',text:'@boss look at this, please'}))).seq as number;
  expect((await w.needs()).boss).toEqual([mention,plain,q]);
  w.after(mention,month-1);
  expect((await w.needs()).boss).toEqual([mention,plain,q]);
  w.pass(1);
  expect(await w.needs()).toEqual({boss:[q],mia:[q],eve:[]});
  // Later: off that person's list for a day, then back, marked so.
  await w.dismiss('boss',q,true);
  const put=w.now();
  expect(await w.needs()).toEqual({boss:[],mia:[q],eve:[]});
  w.pass(day-1);
  expect((await w.needs()).boss).toEqual([]);
  w.pass(1);
  expect(await w.list('boss')).toEqual([expect.objectContaining({request:q,back:put})]);
  // What the lead put to them, aside: the hub's own does not take its place.
  const copy=await w.ask('boss',{passes:q});
  w.after(copy,day+1);
  await w.dismiss('boss',copy,true);
  expect(await w.needs()).toEqual({boss:[],mia:[q],eve:[]});
  w.pass(day);
  expect((await w.needs()).boss).toEqual([copy]);
  // Sent back: off for good, for that person only.
  await w.dismiss('mia',q);
  await w.dismiss('boss',copy);
  w.pass(2*day);
  expect(await w.needs()).toEqual(none);
  expect(w.held()).toBe(true);
  expect(w.asked()).toEqual([q]);
 }finally{await w.stop()}
});

test('a hold decision stays listed under any number of newer entries, and an old one reads only what names it (#275)',async()=>{
 const w=await standing();
 try{
  const q=await w.question(),copy=await w.ask('boss',{passes:q});
  const post=(room:string,n:number,data:(i:number)=>Record<string,unknown>)=>w.h.hub.store.write(emit=>Array.from({length:n},(_,i)=>emit('room.message',room,data(i),false).seq));
  const erin={kind:'person',login:'erin',account:33};
  // Since the question was asked, long ago: people's words and replies elsewhere, nothing to do with it.
  const [first]=post('#lobby',1,()=>({from:erin,kind:'message',mentions:[],text:'Hello'})) as [number];
  const chatter=post('#lobby',200,()=>({from:erin,kind:'message',mentions:[],reply_to:first,text:'And more'}));
  w.after(copy,month+day);
  const newer=post(room,600,i=>({from:{kind:'brain',name:'hub'},kind:'question',mentions:['operators','maintainers'],text:`Question ${i}?`}));
  const db=w.h.db,find=db.find.bind(db),read:number[]=[];
  db.find=((table:string,...rest:[any,any])=>{const rows=find(table,...rest);if(table==='message')for(const r of rows as any[])read.push(r.seq);return rows}) as typeof db.find;
  const [boss,mia]=[await w.list('boss'),await w.list('mia')].map(l=>l.map(x=>x.request));
  db.find=find as typeof db.find;
  const top=newer.slice(-100).reverse();
  expect(boss).toEqual([...top,copy]);
  expect(mia).toEqual([...top,q]);
  expect(read).toContain(q);expect(read).toContain(copy);
  expect(read.filter(seq=>seq===first||chatter.includes(seq))).toEqual([]);
 }finally{await w.stop()}
});
