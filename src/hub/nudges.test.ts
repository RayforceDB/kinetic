import {test,expect} from 'bun:test';
import {createECDH,randomBytes} from 'node:crypto';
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
