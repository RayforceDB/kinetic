import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {dispositionSaid,picks} from './disposition';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// After "No more rounds" a draft keeps an owner and one open decision (HUB.md, Drafts, Rounds; disposition.ts): the lead's
// first, then people's, listed as undecided until it is recorded, a newer revision comes or the item closes. Recording it
// starts, publishes and closes nothing.

const repo='octo/project',room='#octo/project/6';
const user={id:42,login:'maintainer'};
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev=(n:number)=>diff('src/a.ts','export const a=1;',`export const a=${n};`);
const approve='Fine.\nRAN: bun test\nVERDICT: approve',changes='Wrong.\nRAN: bun test\nVERDICT: changes';
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,ts:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','ts','subject','data']}).map(e=>({seq:e.seq,at:e.ts,subject:e.subject,...JSON.parse(e.data)}));
const said=(h:StartedHub,seq:number)=>events(h,'room.message').filter(e=>e.reply_to===seq);
const decisions=(h:StartedHub)=>events(h,'room.message').filter(e=>e.kind==='question'&&e.about==='disposition'&&e.passes===undefined);
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
const writers=(h:StartedHub,number=6)=>h.db.find<{id:number}>('task',{repo,number,role:'fix'},{order:'id',cols:['id']}).length;
const TAKE='Take it over',PUBLISH='Publish it as it is',CLOSE='Close it';

async function world(o:{lead?:boolean,rounds?:number,pipeline?:boolean,autopublish?:boolean,issues?:number[],delays?:number[]}={}){
 const gh=fakeGitHub();let ahead=0;
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 for(const number of [6,...o.issues??[]])gh.items.get(repo)!.push({number,title:'Crash on empty input',labels:[],user});
 // lose: the next pull request GitHub opens, its answer never reaches the hub.
 // down: GitHub answers no read of a pull request. reviews: what it says of a page of a pull request's reviews instead of them.
 // hook: runs before GitHub answers a request (its path, its method), and may throw for it, as GitHub not answering.
 const net={lose:false,down:false,reviews:null as null|((page:number)=>Response|null),hook:null as null|((path:string,method:string)=>Promise<void>|void)},real=gh.fetch;
 gh.fetch=(async(input:any,init:any={})=>{
  if(net.hook)await net.hook(new URL(input).pathname,init.method??'GET');
  if(net.down&&(init.method??'GET')==='GET'&&/\/pulls\/\d+/.test(new URL(input).pathname))throw Error('connection reset');
  const r=await real(input,init),url=new URL(input);
  if(net.reviews&&(init.method??'GET')==='GET'&&/\/pulls\/\d+\/reviews$/.test(url.pathname))return net.reviews(Number(url.searchParams.get('page')??1))??r;
  if(net.lose&&init.method==='POST'&&new URL(input).pathname===`/repos/${repo}/pulls`){net.lose=false;throw Error('connection reset')}
  return r;
 }) as typeof gh.fetch;
 const opts={fake:gh,operators:['boss'],now:()=>Date.now()+ahead,drafts:{rounds:o.rounds??0},idle:{leadWaitMs:60_000},prStatus:{delayMs:0},backlog:{minMs:0,refreshMs:0},...o.delays?{publish:{delays:o.delays}}:{},
  ...o.pipeline?{catalog:true,rules:true,autopublish:o.autopublish===true}:{}};
 const w={gh,net,opts,h:await startHub(opts),token:'',c:null as unknown as BusClient,board:null as any,
  pass:(ms:number)=>{ahead+=ms},
  needs:async()=>(await w.board.request('needs.list')).needs as any[],
  live:(n=6)=>w.h.hub.drafts.live(repo,n)!,
  async item(n=6){const b=await w.h.tool(w.token,'backlog',{accounted:true});return {entry:b.entries.find((x:any)=>x.number===n),account:b.accounted.find((x:any)=>x.number===n)}},
  // One task done, as its agent would.
  async done(output:string,patch='',role?:string){
   const a=await w.c.next('task.assign');
   if(role)expect(a.role?.name??a.role).toBe(role);
   await w.c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
   await settle(w.h);
   return a;
  },
  async connect(){
   if(o.lead!==false){const l=await w.h.connect(w.token);await l.request('subscribe',{topics:['rooms']})}
   w.board=await w.h.board(w.h.signIn('boss',5));
  },
  // The hub stopped and started again on the same database.
  async restart(){await w.h.stop();w.h=await startHub({...opts,db:w.h.db});await w.h.hub.start();await settle(w.h);await w.connect()},
  answer:(who:'lead'|'boss',q:number,choice:string|undefined,text='')=>who==='lead'
   ?w.h.tool(w.token,'room_post',{room,kind:'answer',reply_to:q,...choice?{choice}:{},text})
   :w.board.request('room.post',{room,kind:'answer',reply_to:q,...choice?{choice}:{},text})};
 await w.h.hub.start();
 w.token=createToken(w.h.db,'morsel',Date.now(),'lead');
 w.c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
 await w.connect();
 await w.c.request('ready',{agents:1,projects:'all',drafts:true});
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
// Issue 6 has a draft at revision 1 whose rounds are spent, and more were refused.
async function refused(w:World,who:'lead'|'boss'='boss'){
 await give(w.h,repo,6,'fix');
 await w.done('Done.',rev(2));
 const rounds=w.h.hub.drafts.ask(w.live(),'The review asked for changes.')!;
 await w.answer(who,rounds,'No more rounds');
 await settle(w.h);
 return {rounds,q:decisions(w.h).at(-1)?.seq as number};
}

test('both answers to the rounds question say what follows',async()=>{
 const w=await world();
 try{
  const {rounds}=await refused(w);
  const q=events(w.h,'room.message').find(e=>e.seq===rounds)!;
  expect(q.options.map((o:any)=>o.label)).toEqual(['One more round','No more rounds']);
  expect(q.options[0].detail).toContain('its new revision is reviewed again');
  expect(q.options[1].detail).toContain('the lead decides whether to take it over, publish or close it');
  expect(q.text).toContain('the lead decides whether to take it over, publish or close it');
 }finally{await w.h.stop()}
});

for(const who of ['boss','lead'] as const)test(`"No more rounds" from ${who==='lead'?'the lead':'a person'}: one open decision, the lead's first, then on people's lists; a restart adds nothing`,async()=>{
 // The lead decides about rounds while it may grant one; with no round left to grant the question is people's.
 const w=await world({rounds:who==='lead'?1:0});
 try{
  // The lead's with the budget spent: two writer rounds, the second its last.
  const {rounds,q}=who==='lead'?await (async()=>{
   const rounds=await spentOnce(w);
   expect((await w.h.tool(w.token,'draft_status',{repo,number:6})).rounds).toMatchObject({used:1,left:0});
   await w.answer('lead',rounds,'No more rounds');await settle(w.h);
   return {rounds,q:decisions(w.h).at(-1)?.seq as number};
  })():await refused(w,who);
  expect(decisions(w.h)).toHaveLength(1);
  expect(decisions(w.h)[0]).toMatchObject({for:'brain',lead_until:expect.any(Number),mentions:['operators','maintainers']});
  expect(decisions(w.h)[0].options.map((o:any)=>o.label)).toEqual([TAKE,PUBLISH,CLOSE]);
  expect(events(w.h,'draft.undecided')).toEqual([expect.objectContaining({repo,number:6,revision:latestN(w),question:q,lead:true})]);
  expect((await w.h.tool(w.token,'draft_status',{repo,number:6})).disposition).toMatchObject({state:'open',question:q,since:said(w.h,rounds)[0].at});
  expect(await w.needs()).toEqual([]);
  w.pass(61_000);
  expect((await w.needs()).map(n=>n.request)).toEqual([q]);
  const messages=events(w.h,'room.message').length;
  await w.restart();
  w.h.hub.nudges.undecided();
  await w.restart();
  expect(events(w.h,'room.message')).toHaveLength(messages);
  expect((await w.needs()).map(n=>n.request)).toEqual([q]);
 }finally{await w.h.stop()}
});

test('it stays undecided, with since when, after an ack, a dismissal and replies that pick none of the three',async()=>{
 const w=await world();
 try{
  const {rounds,q}=await refused(w),since=said(w.h,rounds)[0].at;
  const undecided=async()=>{
   const {entry,account}=await w.item();
   expect(entry).toBeUndefined();
   expect(account).toMatchObject({reason:'out-of-rounds',undecided:{since,revision:1,question:q,age_ms:expect.any(Number)}});
   expect(account.detail).toContain(`undecided since ${new Date(since).toISOString().slice(0,10)}`);
   expect(account.detail).toContain('the lead says whether to take it over');
  };
  await undecided();
  const [a]=(await w.h.tool(w.token,'lead_actions',{})).actions;
  expect(a).toMatchObject({reason:'out-of-rounds',question:q});
  expect(a.next).toContain('Take it over: REASON');
  await w.h.tool(w.token,'lead_actions',{ack:a.id});
  await undecided();
  // The lead's word, plain or as an answer, and a person's: said in the room, none of the three.
  await w.h.tool(w.token,'room_post',{room,reply_to:q,text:'I look at it tomorrow.'});
  // Given as its answer, a word that picks none is refused: the lead never believes it decided.
  await expect(w.answer('lead',q,undefined,'Close to done, wait.')).rejects.toThrow('Nothing was recorded');
  await undecided();
  w.pass(61_000);
  await w.answer('boss',q,undefined,'What does the review say?');
  expect((await w.needs()).map(n=>n.request)).toEqual([q]);
  await undecided();
  await w.board.request('needs.dismiss',{seq:q});
  expect(await w.needs()).toEqual([]);
  await undecided();
  expect(decisions(w.h)).toHaveLength(1);
  expect(events(w.h,'draft.decided')).toEqual([]);
 }finally{await w.h.stop()}
});

test('the backlog keeps the drafts it read while nothing changes, and says the decision anew after each change, one undone included',async()=>{
 const w=await world();
 // One look at the item, and how often what the hub keeps of the live drafts (drafts.ts, liveDraft) was read anew for it.
 const look=async()=>{
  const db=w.h.db as any;
  let reads=0;
  db.memo=(key:string,tables:string[],make:()=>unknown)=>Object.getPrototypeOf(db).memo.call(db,key,tables,()=>{if(key==='drafts.live')reads++;return make()});
  try{return {account:(await w.item()).account,reads}}finally{delete db.memo}
 };
 try{
  const {q}=await refused(w),open={reason:'out-of-rounds',undecided:{revision:1,question:q}};
  expect((await look()).account).toMatchObject(open);
  const again=await look();
  expect(again).toMatchObject({account:open,reads:0});
  // Recorded and undone: read anew, and still open.
  const id=w.live().id,kept=w.h.db.get<{disposition:string}>('draft',{id})!.disposition;
  expect(()=>w.h.db.tx(()=>{
   w.h.db.update('draft',{id},{disposition:JSON.stringify({...JSON.parse(kept),choice:'close',why:'no',by:{kind:'person',name:'boss'},at:1})});
   expect(w.h.hub.drafts.live(repo,6)!.disposition).toContain('"choice":"close"');
   throw Error('undone');
  })).toThrow('undone');
  expect(await look()).toMatchObject({account:open,reads:1});
  // Recorded, then replaced: each is what the next look says, and the one after it without reading again.
  for(const [who,label] of [['lead',TAKE],['boss',CLOSE]] as const){
   await w.answer(who,q,label,`${who} says so`);
   await settle(w.h);
   for(const unchanged of [false,true]){
    const {account,reads}=await look();
    expect(account.reason).toBe('decided');
    expect(account.detail).toContain(`${who} says so`);
    expect(account.undecided).toBeUndefined();
    if(unchanged)expect(reads).toBe(0);
   }
  }
  // A newer revision overtakes it.
  await give(w.h,repo,6,'fix');
  await w.done('Done.',rev(3));
  expect(w.live()).toMatchObject({state:'open'});
  const {account,entry}=await w.item();
  expect(JSON.stringify(account??entry)).not.toContain('says so');
  expect(account?.undecided).toBeUndefined();
 }finally{await w.h.stop()}
});

test('the lead records take over, publish or close only with a reason; who, what, why and when are kept, and nothing else happens',async()=>{
 for(const [choice,label] of [['take-over',TAKE],['publish',PUBLISH],['close',CLOSE]] as const){
  const w=await world();
  try{
   const {q}=await refused(w);
   await expect(w.answer('lead',q,label)).rejects.toThrow('Say why');
   expect((await w.item()).account.reason).toBe('out-of-rounds');
   const pulls=w.gh.pulls.length,before=writers(w.h);
   await w.answer('lead',q,label,'the rest is one line');
   await settle(w.h);
   const d=(await w.h.tool(w.token,'draft_status',{repo,number:6}));
   expect(d.disposition).toEqual({state:'decided',since:expect.any(Number),question:q,choice,why:'the rest is one line',by:{kind:'lead',name:'morsel'},at:said(w.h,q)[0].at});
   expect(d).toMatchObject({state:'open',rounds:{granted:0,left:0}});
   expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({revision:1,choice,why:'the rest is one line',by:{kind:'lead',name:'morsel'},question:q})]);
   expect([w.gh.pulls.length,writers(w.h),events(w.h,'draft.granted').length,events(w.h,'draft.closed').length]).toEqual([pulls,before,0,0]);
   expect(w.gh.items.get(repo)![0]!.state??'open').toBe('open');
   const {account}=await w.item();
   if(choice==='publish')expect(account.reason).toBe('ready-to-publish');
   else{expect(account.reason).toBe('decided');expect(account.detail).toContain('the rest is one line');expect(account.undecided).toBeUndefined()}
   expect((await w.h.tool(w.token,'lead_actions',{})).actions).toEqual([]);
   w.pass(61_000);
   expect(await w.needs()).toEqual([]);
  }finally{await w.h.stop()}
 }
});

test('a plain reply of the lead that names one with a reason records it; a person needs no reason, and theirs replaces the lead\'s, never the other way round',async()=>{
 const w=await world();
 try{
  const {q}=await refused(w);
  await w.h.tool(w.token,'room_post',{room,reply_to:q,text:'Take it over: I finish the parser myself.'});
  const now=async()=>(await w.h.tool(w.token,'draft_status',{repo,number:6})).disposition;
  expect(await now()).toMatchObject({choice:'take-over',why:'I finish the parser myself.',by:{kind:'lead'}});
  await w.answer('boss',q,CLOSE);
  expect(await now()).toMatchObject({choice:'close',why:null,by:{kind:'person',name:'boss'}});
  await w.answer('lead',q,TAKE,'still mine');
  expect(await now()).toMatchObject({choice:'close',by:{kind:'person',name:'boss'}});
  expect(events(w.h,'draft.decided').map(e=>e.choice)).toEqual(['take-over','close']);
  // Once decided, the lead's give of a writer is refused as before, and asks nothing again.
  await expect(w.h.tool(w.token,'item_give',{repo,number:6,role:'fix',why:'Again.'})).rejects.toThrow('gets no writer from the lead: boss decided to close it');
  expect(decisions(w.h)).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('the lead passes it on in its own words, and the person\'s answer decides',async()=>{
 const w=await world();
 try{
  const {q}=await refused(w);
  const copy=(await w.h.tool(w.token,'ask',{who:'boss',text:'I would close this. Do you agree?',room,passes:q})).question;
  expect((await w.needs()).map(n=>[n.request,n.options.map((o:any)=>o.label)])).toEqual([[copy,[TAKE,PUBLISH,CLOSE]]]);
  await w.answer('boss',copy,undefined,'Let me think.');
  expect((await w.item()).account.undecided).toMatchObject({question:q});
  await w.answer('boss',copy,CLOSE,'nobody needs it');
  expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'close',why:'nobody needs it',by:{kind:'person',name:'boss'}})]);
  expect(await w.needs()).toEqual([]);
 }finally{await w.h.stop()}
});

test('a new revision settles it; a round wanted again there opens one new decision for that revision',async()=>{
 const w=await world({rounds:0});
 try{
  const {rounds,q}=await refused(w);
  // A maintainer's give on the board opens a writer whatever was answered.
  await give(w.h,repo,6,'fix');
  expect((await w.item()).account).toMatchObject({reason:'in-flight',undecided:{revision:1}});
  await w.done('Done.',rev(3));
  expect(said(w.h,q).at(-1)).toMatchObject({kind:'note',from:{name:'hub'}});
  w.pass(61_000);
  expect(await w.needs()).toEqual([]);
  expect((await w.item()).account.undecided).toBeUndefined();
  expect((await w.h.tool(w.token,'draft_status',{repo,number:6})).disposition).toBeUndefined();
  // Too late for revision 1: said so, nothing recorded.
  await w.answer('boss',q,TAKE);
  expect(events(w.h,'draft.decided')).toEqual([]);
  // A restart between the two asks nothing.
  await w.restart();
  w.h.hub.nudges.undecided();
  expect(decisions(w.h)).toHaveLength(1);
  for(let i=0;i<2;i++)expect(w.h.hub.drafts.ask(w.live(),'The review asked for changes again.')).toBe(rounds);
  expect(decisions(w.h)).toHaveLength(2);
  expect((await w.item()).account).toMatchObject({undecided:{revision:2,question:decisions(w.h)[1].seq}});
  // One more round after all ends it too.
  await w.answer('boss',rounds,'One more round');
  expect(w.live()).toMatchObject({granted:1,question:null});
  expect(said(w.h,decisions(w.h)[1].seq).at(-1).text).toContain('granted a round');
  expect((await w.h.tool(w.token,'draft_status',{repo,number:6})).disposition).toBeUndefined();
 }finally{await w.h.stop()}
});

test('closing the issue, or the draft\'s pull request, settles it',async()=>{
 for(const published of [false,true]){
  const w=await world({pipeline:published});
  try{
   let q:number,pull:any;
   if(published){
    await give(w.h,repo,6,'fix');await w.done('Done.',rev(2),'fix');await w.done(approve,'','review');
    await w.h.tool(w.token,'draft_publish',{repo,number:6,why:'Approved.'});
    pull=w.gh.pulls[0]!;
    w.gh.items.get(repo)!.push({number:pull.number,title:pull.title,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:w.gh.refs.get(`${repo} ${pull.head}`)!,headRef:pull.head}});
    const rounds=w.h.hub.drafts.ask(w.live(),'Its checks fail.')!;
    await w.answer('boss',rounds,'No more rounds');
    q=decisions(w.h)[0].seq;
    w.gh.items.get(repo)!.find(i=>i.number===pull.number)!.state='closed';
    await w.h.webhook('pull_request',w.gh.payload('closed',repo,pull.number));
   }else{
    q=(await refused(w)).q;
    w.gh.items.get(repo)![0]!.state='closed';
    await w.h.webhook('issues',w.gh.payload('closed',repo,6));
   }
   await settle(w.h);
   w.pass(61_000);
   expect(await w.needs()).toEqual([]);
   expect(w.live()).toBeNull();
   expect(said(w.h,q!).at(-1).text).toContain('No answer is needed any more');
   await w.answer('boss',q!,TAKE);
   expect(events(w.h,'draft.decided')).toEqual([]);
  }finally{await w.h.stop()}
 }
});

// A published draft, its pull request on GitHub as an item, and more rounds refused.
// spend: one more writer round runs before it is published (the lead's own, with a budget of one).
async function published(w:World,who:'lead'|'boss'='boss',spend=false){
 await give(w.h,repo,6,'fix');
 await w.done('Bounded the input.',rev(2),'fix');
 await w.done(approve,'','review');
 if(spend){await give(w.h,repo,6,'fix');await w.done('More.',rev(3),'fix');await w.done(approve,'','review')}
 if(!w.gh.pulls.length)await w.h.tool(w.token,'draft_publish',{repo,number:6,why:'Approved.'});
 const pull=w.gh.pulls[0]!,head=w.gh.refs.get(`${repo} ${pull.head}`)!;
 w.gh.items.get(repo)!.push({number:pull.number,title:pull.title,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:pull.head,mergeableState:'clean'}});
 const rounds=w.h.hub.drafts.ask(w.live(),`The checks of ${w.live().pull_url} fail.`)!;
 await w.answer(who,rounds,'No more rounds');
 await settle(w.h);
 return {pull,head,q:decisions(w.h).at(-1)!.seq as number};
}

test('no automatic writer starts while a take over stands, a base-conflict round, failed checks and planned or automatic gives included; published as it is, the base round goes on',async()=>{
 for(const label of [TAKE,PUBLISH]){
  const w=await world({pipeline:true});
  try{
   const {pull,head,q}=await published(w);
   await w.answer('lead',q,label,'one line is left');
   const before=writers(w.h);
   if(label===TAKE){
    w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
    await w.h.hub.pullRounds.recheckAll();
    await settle(w.h);
    for(const who of [{lead:false,operator:false,name:'hub'},{lead:true,operator:false,name:'morsel',planned:true}])
     expect(w.h.hub.drafts.gate(repo,6,'issue','fix',who)).toMatchObject({kind:'rounds',refuse:expect.stringContaining('take it over')});
    expect(events(w.h,'draft.granted')).toEqual([]);
   }
   w.gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
   w.h.hub.store.write(emit=>{emit('pr.status',`${repo}#${pull.number}`,{repo,number:pull.number,kinetic:true,head,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false)});
   await settle(w.h);
   // The room is told whether a round follows, and who acts next where none does.
   const told=events(w.h,'room.message').filter(e=>/revision 1 conflicts with main/.test(e.text));
   expect(told).toHaveLength(1);
   if(label===TAKE)expect(told[0].text).toMatch(/gives no round to bring it up to date: the lead \(morsel\) decided to take it over .*one line is left\. Next: the lead \(morsel\) finishes it outside Kinetic/);
   else expect(told[0].text).toContain('The hub gives a round to bring it up to date');
   w.h.hub.pipeline.sweep();
   await settle(w.h);
   expect(writers(w.h)-before).toBe(label===TAKE?0:1);
   expect(decisions(w.h)).toHaveLength(1);
   if(label===TAKE){
    await w.restart();
    expect(writers(w.h)).toBe(before);
    const {entry,account}=await w.item();
    expect(entry).toBeUndefined();
    expect(account.reason).toBe('decided');
   }
  }finally{await w.h.stop()}
 }
});

test('while it is open a conflict with the base opens no round either: publishing it as it is gives it',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head,q}=await published(w),before=writers(w.h);
  w.gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  w.h.hub.store.write(emit=>{emit('pr.status',`${repo}#${pull.number}`,{repo,number:pull.number,kinetic:true,head,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false)});
  await settle(w.h);
  expect(writers(w.h)).toBe(before);
  expect(events(w.h,'room.message').find(e=>/revision 1 conflicts with main/.test(e.text)).text).toContain('gives no round to bring it up to date unless it is to be published as it is: what becomes of the draft is undecided. Next: the lead says whether');
  expect((await w.item()).account).toMatchObject({reason:'out-of-rounds',undecided:{question:q}});
  await w.answer('boss',q,PUBLISH);
  await settle(w.h);
  expect(writers(w.h)).toBe(before+1);
 }finally{await w.h.stop()}
});

test('taken over, a commit pushed outside Kinetic that makes the pull request green shows the item as ready to merge',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head,q}=await published(w);
  w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  await w.h.webhook('check_suite',{action:'completed',installation:{id:9},repository:{id:100,full_name:repo},check_suite:{head_sha:head,conclusion:'failure',status:'completed',app:{slug:'github-actions'},pull_requests:[{number:pull.number}]}});
  await settle(w.h);
  await w.answer('lead',q,TAKE,'one line is left');
  expect((await w.item()).account.reason).toBe('decided');
  const mine='d'.repeat(40),item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
  w.gh.commits.set(mine,{...w.gh.commits.get(head)!,parents:[head]} as any);
  w.gh.refs.set(`${repo} ${pull.head}`,mine);
  item.pr!.head=mine;
  w.gh.checkRuns.set(mine,[{name:'ci',status:'completed',conclusion:'success'}]);
  await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,pull.number));
  await settle(w.h);
  w.pass(3_600_000);
  let account:any;
  for(let i=0;i<20&&account?.reason!=='ready-to-merge';i++){account=(await w.item()).account;await Bun.sleep(10)}
  expect(account).toMatchObject({reason:'ready-to-merge'});
  expect(writers(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

for(const who of ['lead','boss'] as const)test(`taken over by ${who==='lead'?'the lead':'a person'} after a change request on the pull request: ready to merge once it is green and approved, and not while a request, a new one or a hold stands`,async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head,q}=await published(w),k=`${repo}#${pull.number}`,item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
  w.gh.permissions.set(`${repo} maintainer`,'write');
  const review=async(state:'CHANGES_REQUESTED'|'APPROVED',at:string)=>{
   const all=w.gh.reviews.get(k)??[],r={id:all.length+1,user,state,body:'See the empty case.',submitted_at:new Date(w.opts.now()).toISOString(),commit_id:at};
   w.gh.reviews.set(k,[...all,r]);
   await w.h.webhook('pull_request_review',w.gh.payload('submitted',repo,pull.number,{sender:user,review:{...r,state:state.toLowerCase()}}));
   await settle(w.h);
  };
  // The item once the hub has read the pull request again.
  const read=async(reason:string)=>{let a:any;w.pass(3_600_000);for(let i=0;i<20;i++){const x=await w.item();expect(x.entry).toBeUndefined();a=x.account;if(a.reason===reason&&i>2)break;await Bun.sleep(10)}return a};
  await review('CHANGES_REQUESTED',head);
  await w.answer(who,q,TAKE,'one line is left');
  await settle(w.h);
  expect(await read('decided')).toMatchObject({reason:'decided',detail:expect.stringContaining('maintainer asked for changes')});
  // Green by a commit pushed outside Kinetic, the request still standing.
  const mine='d'.repeat(40);
  w.gh.commits.set(mine,{...w.gh.commits.get(head)!,parents:[head]} as any);
  w.gh.refs.set(`${repo} ${pull.head}`,mine);
  item.pr!.head=mine;
  w.gh.checkRuns.set(mine,[{name:'ci',status:'completed',conclusion:'success'}]);
  await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,pull.number));
  await settle(w.h);
  expect(await read('decided')).toMatchObject({reason:'decided',detail:expect.stringContaining('maintainer asked for changes')});
  await review('APPROVED',mine);
  expect(await read('ready-to-merge')).toMatchObject({reason:'ready-to-merge'});
  // Another request counts at once: also while the last read of the pull request, from before it, says ready and GitHub answers no new one.
  w.pass(1000);
  w.net.down=true;
  await review('CHANGES_REQUESTED',mine);
  for(let i=0;i<2;i++)expect(await read('decided')).toMatchObject({reason:'decided',detail:expect.stringContaining('maintainer asked for changes')});
  w.net.down=false;
  expect(await read('decided')).toMatchObject({reason:'decided',detail:expect.stringContaining('maintainer asked for changes')});
  await review('APPROVED',mine);
  expect((await read('ready-to-merge')).reason).toBe('ready-to-merge');
  await w.h.tool(w.token,'pr_hold',{repo,number:pull.number,why:'Waits for the API decision.'});
  await settle(w.h);
  expect((await read('decided')).reason).not.toBe('ready-to-merge');
  expect(writers(w.h)).toBe(1);
  expect(events(w.h,'draft.granted')).toEqual([]);
 }finally{await w.h.stop()}
});

// A change request the hub cannot read is none it knows to be settled: GitHub refuses the reviews, or a later page of them, or the
// request is past the first hundred.
for(const [who,choice] of [['lead',TAKE],['boss',TAKE],['boss',PUBLISH]] as const)test(`${choice===TAKE?'taken over':'to be published as it is'} by ${who==='lead'?'the lead':'a person'}, reviews that cannot be read whole neither show the item as ready to merge nor merge it; read whole and approved since, they do`,async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head,q}=await published(w),k=`${repo}#${pull.number}`,number=pull.number;
  w.gh.permissions.set(`${repo} maintainer`,'write');
  w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
  await w.answer(who,q,choice,'one line is left');
  await w.h.tool(createToken(w.h.db,'ops',Date.now(),'operator'),'project_set',{repo,automerge:'kinetic'});
  const review=async(state:'CHANGES_REQUESTED'|'APPROVED')=>{
   w.pass(1000);
   const all=w.gh.reviews.get(k)??[],r={id:all.length+1,user,state,body:'See the empty case.',submitted_at:new Date(w.opts.now()).toISOString(),commit_id:head};
   w.gh.reviews.set(k,[...all,r]);
   await w.h.webhook('pull_request_review',w.gh.payload('submitted',repo,number,{sender:user,review:{...r,state:state.toLowerCase()}}));
   await settle(w.h);
  };
  const merges=()=>w.gh.calls.filter(c=>c.startsWith(`PUT /repos/${repo}/pulls/${number}/merge`)).length;
  // The item once the pull request was read again, with the hub asked to merge it.
  const look=async(ready:boolean)=>{
   let a:any;w.pass(3_600_000);
   for(let i=0;i<20;i++){const x=await w.item();expect(x.entry).toBeUndefined();a=x.account;if(ready===(a?.reason==='ready-to-merge')&&i>2)break;await Bun.sleep(10)}
   return a;
  };
  const stands=async()=>{
   for(let i=0;i<2;i++)expect(await look(false)).toMatchObject({reason:choice===TAKE?'decided':'lead-decides',detail:expect.stringContaining('maintainer asked for changes')});
   await w.h.hub.pipeline.automerge(repo,number);
   await settle(w.h);
   expect([merges(),events(w.h,'action.automerge')]).toEqual([0,[]]);
  };
  const unread=[403,500].flatMap(status=>[1,2].map(page=>(p:number)=>p===page?Response.json({message:'no'},{status}):null));
  w.gh.reviews.set(k,Array.from({length:100},(_,i)=>({id:i+1,user:{id:43,login:'carol'},state:'COMMENTED',body:'',submitted_at:new Date(0).toISOString(),commit_id:head})));
  w.net.reviews=unread[0]!;
  await review('CHANGES_REQUESTED');
  for(const no of [...unread,null]){w.net.reviews=no;await stands()}
  if(choice===TAKE){
   await review('APPROVED');
   expect((await look(true)).reason).toBe('ready-to-merge');
   // Asked for again once it was cleared, and unread.
   w.net.reviews=unread[3]!;
   await review('CHANGES_REQUESTED');
   await stands();
  }
  // The approval counts only once it is read, with every review before it.
  w.net.reviews=unread[1]!;
  await review('APPROVED');
  await stands();
  w.net.reviews=null;
  await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,number));
  await settle(w.h);
  if(choice===TAKE){expect((await look(true)).reason).toBe('ready-to-merge');expect(merges()).toBe(0)}
  else expect(merges()).toBe(1);
  expect(writers(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

test('a held draft stays held whatever is decided, and publishing still wants every required approval',async()=>{
 const w=await world({pipeline:true,autopublish:true});
 try{
  await give(w.h,repo,6,'fix');
  await w.done('Bounded the input.',rev(2),'fix');
  await w.done(changes,'','review');
  const rounds=w.live().question!;
  expect(rounds).toEqual(expect.any(Number));
  await w.answer('boss',rounds,'No more rounds');
  await settle(w.h);
  await w.h.tool(w.token,'draft_hold',{repo,number:6,why:'Waits for the API decision.'});
  expect((await w.item()).account).toMatchObject({reason:'held',undecided:{revision:1}});
  await w.answer('boss',decisions(w.h)[0].seq,PUBLISH);
  await settle(w.h);
  expect((await w.item()).account.reason).toBe('held');
  expect(w.h.db.exists('pr_hold',{repo,number:6})).toBe(true);
  await w.h.tool(w.token,'draft_release',{repo,number:6,why:'Settled.'});
  await settle(w.h);
  await expect(w.h.tool(w.token,'draft_publish',{repo,number:6,why:'Decided.'})).rejects.toThrow('asked for changes');
  expect(w.gh.pulls).toEqual([]);
  expect((await w.item())).toMatchObject({entry:undefined,account:{reason:'decided'}});
  expect(writers(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

test('drafts answered before the upgrade become undecided once, asked about one per project and pass; a second start adds none',async()=>{
 const w=await world({issues:[7,8]});
 try{
  for(const n of [6,7,8]){
   await give(w.h,repo,n,'fix');
   await w.done('Done.',rev(n));
   const q=w.h.hub.drafts.ask(w.live(n),'The review asked for changes.')!;
   // As an older hub left it: the answer in the room, and nothing kept on the draft.
   await w.board.request('room.post',{room:`#${repo}/${n}`,kind:'answer',reply_to:q,choice:'No more rounds',text:''});
   await settle(w.h);
  }
  const old=decisions(w.h).map(q=>q.seq);
  w.h.hub.store.write(()=>{
   for(const seq of old)w.h.db.delete('event',{seq});
   for(const seq of old)w.h.db.delete('message',{seq});
   for(const e of events(w.h,'draft.undecided'))w.h.db.delete('event',{seq:e.seq});
   for(const n of [6,7,8])w.h.db.update('draft',{id:w.live(n).id},{disposition:null});
  });
  expect(decisions(w.h)).toEqual([]);
  const answered=(n:number)=>events(w.h,'room.message').find(e=>e.subject===`#${repo}/${n}`&&e.choice==='No more rounds')!.at;
  // Issue 8's draft was brought up to its base after the refusal: undecided since that revision.
  const later=answered(8)+1;
  w.h.db.update('draft_revision',{draft:w.live(8).id,n:1},{created_at:later,refresh:1});
  const since=(n:number)=>n===8?later:answered(n);
  const messages=events(w.h,'room.message').length;
  await w.restart();
  // Quiet: undecided since the answer, no question, notice or wake.
  for(const n of [6,7,8])expect((await w.item(n)).account).toMatchObject({reason:'out-of-rounds',undecided:{since:since(n),revision:1,question:null}});
  expect((await w.h.tool(w.token,'lead_actions',{})).actions.map((a:any)=>a.reason)).toEqual(['out-of-rounds','out-of-rounds','out-of-rounds']);
  expect(events(w.h,'room.message')).toHaveLength(messages);
  for(const count of [1,2]){w.h.hub.nudges.undecided();expect(decisions(w.h)).toHaveLength(count)}
  await w.restart();
  expect(decisions(w.h)).toHaveLength(2);
  for(const count of [3,3]){w.h.hub.nudges.undecided();expect(decisions(w.h)).toHaveLength(count)}
  expect(decisions(w.h).map(q=>q.subject)).toEqual([6,7,8].map(n=>`#${repo}/${n}`));
  await w.restart();
  expect(decisions(w.h)).toHaveLength(3);
  for(const n of [6,7,8])expect((await w.item(n)).account.undecided).toMatchObject({since:since(n)});
 }finally{await w.h.stop()}
});

// ---- A recorded stop holds against the lead, the hub's own rounds, publication and merges ----

// Issue 6 at revision 2 with its one round used, so that the lead has a round of its own left to grant.
async function spentOnce(w:World){
 await give(w.h,repo,6,'fix');await w.done('Done.',rev(2));
 await give(w.h,repo,6,'fix');await w.done('Done.',rev(3));
 return w.h.hub.drafts.ask(w.live(),'The review asked for changes.')!;
}
const dispositionNow=async(w:World)=>(await w.h.tool(w.token,'draft_status',{repo,number:6})).disposition;

for(const decided of [false,true])test(`a person's "No more rounds"${decided?' and "Close it"':''} holds against the lead's give and its "One more round", after a restart and a larger budget too; people and operators still open a round`,async()=>{
 for(const who of ['person','operator'] as const){
  const w=await world({rounds:1});
  try{
   const rounds=await spentOnce(w);
   await w.answer('boss',rounds,'No more rounds');
   const q=decisions(w.h)[0].seq;
   if(decided)await w.answer('boss',q,CLOSE,'nobody needs it');
   const before=await dispositionNow(w),n=writers(w.h);
   const holds=async()=>{
    const quoted=decided?'boss decided to close it':'boss said no more rounds';
    await expect(w.h.tool(w.token,'item_give',{repo,number:6,role:'fix',why:'Again.'})).rejects.toThrow(quoted);
    await w.answer('lead',rounds,'One more round');
    await settle(w.h);
    expect(events(w.h,'room.message').at(-1)).toMatchObject({from:{name:'hub'},text:expect.stringContaining(quoted)});
    expect(await dispositionNow(w)).toEqual(before);
    expect([writers(w.h),events(w.h,'draft.granted').length,decisions(w.h).length]).toEqual([n,0,1]);
   };
   await holds();
   w.opts.drafts.rounds=5;
   await w.restart();
   await holds();
   w.opts.drafts.rounds=1;
   await w.restart();
   if(who==='person'){
    await w.answer('boss',rounds,'One more round');
    expect(events(w.h,'draft.granted')).toEqual([expect.objectContaining({by:{login:'boss'}})]);
   }else{
    await w.h.tool(createToken(w.h.db,'ops',Date.now(),'operator'),'item_give',{repo,number:6,role:'fix',why:'Needed after all.'});
    expect(writers(w.h)).toBe(n+1);
   }
   expect(await dispositionNow(w)).toBeUndefined();
  }finally{await w.h.stop()}
 }
});

test('the lead does not reopen a writer over a person\'s stop; an operator does',async()=>{
 const w=await world({rounds:1});
 try{
  await give(w.h,repo,6,'fix');await w.done('Done.',rev(2));
  await give(w.h,repo,6,'fix');
  const t=w.h.db.find<{id:number}>('task',{repo,number:6,role:'fix'},{order:'id',cols:['id']}).at(-1)!.id;
  await w.h.tool(w.token,'task_cancel',{id:String(t),reason:'Not now.'});
  const rounds=w.h.hub.drafts.ask(w.live(),'The review asked for changes.')!;
  await w.answer('boss',rounds,'No more rounds');
  await expect(w.h.tool(w.token,'task_reopen',{id:String(t)})).rejects.toThrow('boss said no more rounds');
  expect(w.h.db.get<{state:string}>('task',{id:t},{cols:['state']})!.state).toBe('cancelled');
  await w.h.tool(createToken(w.h.db,'ops',Date.now(),'operator'),'task_reopen',{id:String(t)});
  expect(w.h.db.get<{state:string}>('task',{id:t},{cols:['state']})!.state).not.toBe('cancelled');
 }finally{await w.h.stop()}
});

test('a person\'s "No more rounds" to the question the lead passed on holds also after the lead\'s own',async()=>{
 const w=await world({rounds:1});
 try{
  const rounds=await spentOnce(w);
  const copy=(await w.h.tool(w.token,'ask',{who:'boss',text:'Shall it stop here?',room,passes:rounds})).question;
  await w.answer('lead',rounds,'No more rounds');
  await w.answer('boss',copy,'No more rounds');
  await w.answer('boss',copy,undefined,'Thanks.');
  await expect(w.h.tool(w.token,'item_give',{repo,number:6,role:'fix',why:'Again.'})).rejects.toThrow('boss said no more rounds');
  expect(events(w.h,'draft.granted')).toEqual([]);
  expect(decisions(w.h)).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('the lead\'s own "No more rounds" is its to take back while it may grant a round',async()=>{
 const w=await world({rounds:1});
 try{
  const rounds=await spentOnce(w);
  await w.answer('lead',rounds,'No more rounds');
  await w.answer('lead',decisions(w.h)[0].seq,TAKE,'one line is left');
  await w.h.tool(w.token,'item_give',{repo,number:6,role:'fix',why:'It needs an agent after all.'});
  expect(events(w.h,'draft.granted')).toEqual([expect.objectContaining({by:{token:'morsel',scope:'lead'}})]);
 }finally{await w.h.stop()}
});

test('passed on to a person, their answer decides also after the lead\'s own, and so does their second one; the lead\'s never replaces it',async()=>{
 for(const first of ['lead','person'] as const){
  const w=await world();
  try{
   const {q}=await refused(w);
   const copy=(await w.h.tool(w.token,'ask',{who:'boss',text:'I would close this. Do you agree?',room,passes:q})).question;
   if(first==='lead')await w.answer('lead',q,TAKE,'one line is left');
   await w.answer('boss',copy,CLOSE,'nobody needs it');
   expect(await dispositionNow(w)).toMatchObject({choice:'close',why:'nobody needs it',by:{kind:'person',name:'boss'}});
   await w.answer('lead',q,TAKE,'one line is left');
   await w.answer('lead',copy,TAKE,'one line is left');
   expect(await dispositionNow(w)).toMatchObject({choice:'close',by:{kind:'person',name:'boss'}});
   await w.answer('boss',copy,PUBLISH,'it is needed after all');
   expect(await dispositionNow(w)).toMatchObject({choice:'publish',why:'it is needed after all',by:{kind:'person',name:'boss'}});
   await w.answer('boss',copy,undefined,'Thanks.');
   expect(events(w.h,'draft.decided').map(e=>e.choice)).toEqual([...first==='lead'?['take-over']:[],'close','publish']);
   await w.restart();
   expect(await dispositionNow(w)).toMatchObject({choice:'publish'});
  }finally{await w.h.stop()}
 }
});

// GitHub says the draft's pull request conflicts with its base, which moved.
async function conflicts(w:World,pull:number,head:string){
 w.gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
 w.h.hub.store.write(emit=>{emit('pr.status',`${repo}#${pull}`,{repo,number:pull,kinetic:true,head,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false)});
 await settle(w.h);
}

test('published as it is, the round that brings it up to its base keeps the decision, through to ready to merge',async()=>{
 const w=await world({pipeline:true,autopublish:true});
 try{
  const {pull,head,q}=await published(w);
  await w.answer('boss',q,PUBLISH,'good enough');
  await conflicts(w,pull.number,head);
  await w.done('Merged the base.',diff('src/a.ts','export const a=3;','export const a=2;'),'fix');
  expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'publish',why:'good enough',by:{kind:'person',name:'boss'}});
  await w.restart();
  w.c=await w.h.connect(w.h.pairNode({login:'carol',id:8}));
  await w.c.request('ready',{agents:1,projects:'all',drafts:true});
  expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'publish'});
  await w.done(approve,'','review');
  expect(w.live()).toMatchObject({published_rev:2});
  const now=w.gh.refs.get(`${repo} ${pull.head}`)!,item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
  item.pr!.head=now;
  w.gh.checkRuns.set(now,[{name:'ci',status:'completed',conclusion:'success'}]);
  await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,pull.number));
  await settle(w.h);
  w.pass(3_600_000);
  let account:any;
  for(let i=0;i<20&&account?.reason!=='ready-to-merge';i++){account=(await w.item()).account;await Bun.sleep(10)}
  expect(account).toMatchObject({reason:'ready-to-merge'});
  expect(decisions(w.h)).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('a base round already at work when more rounds are refused overtakes neither the open decision nor a person\'s',async()=>{
 for(const label of [undefined,CLOSE]){
  const w=await world({pipeline:true});
  try{
   await give(w.h,repo,6,'fix');await w.done('Bounded the input.',rev(2),'fix');await w.done(approve,'','review');
   await w.h.tool(w.token,'draft_publish',{repo,number:6,why:'Approved.'});
   const pull=w.gh.pulls[0]!,head=w.gh.refs.get(`${repo} ${pull.head}`)!;
   w.gh.items.get(repo)!.push({number:pull.number,title:pull.title,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:pull.head}});
   const rounds=w.h.hub.drafts.ask(w.live(),'Its checks fail.')!;
   await conflicts(w,pull.number,head);
   expect(writers(w.h)).toBe(2);
   await w.answer('boss',rounds,'No more rounds');
   const q=decisions(w.h)[0].seq;
   if(label)await w.answer('boss',q,label);
   await w.done('Merged the base.',diff('src/a.ts','export const a=3;','export const a=2;'),'fix');
   expect(await dispositionNow(w)).toMatchObject(label?{state:'decided',choice:'close',question:q}:{state:'open',question:q});
   w.pass(61_000);
   expect((await w.needs()).map(n=>n.request)).toEqual(label?[]:[q]);
  }finally{await w.h.stop()}
 }
});

test('the hub publishes a ready draft by itself after "No more rounds" only once it is to be published; an operator\'s draft_publish works all along',async()=>{
 for(const label of [undefined,TAKE,CLOSE])for(const by of ['decision','round','operator'] as const){
  const w=await world({pipeline:true,autopublish:true});
  try{
   await give(w.h,repo,6,'fix');await w.done('Bounded the input.',rev(2),'fix');
   // Refused, and decided, while its review still runs.
   const rounds=w.h.hub.drafts.ask(w.live(),'It takes long.')!;
   await w.answer('boss',rounds,'No more rounds');
   const q=decisions(w.h)[0].seq;
   if(label)await w.answer('boss',q,label);
   await w.done(approve,'','review');
   expect(events(w.h,'draft.ready')).toEqual([expect.objectContaining({revision:1,autopublish:false})]);
   expect(w.gh.pulls).toEqual([]);
   await w.restart();
   expect(w.gh.pulls).toEqual([]);
   expect((await w.item()).account.reason).toBe(label?'decided':'out-of-rounds');
   if(by==='operator')expect(await w.h.tool(createToken(w.h.db,'ops',Date.now(),'operator'),'draft_publish',{repo,number:6,why:'Decided with boss.'})).toMatchObject({published:true});
   else{await w.answer('boss',by==='decision'?q:rounds,by==='decision'?PUBLISH:'One more round');await settle(w.h)}
   expect(w.gh.pulls).toHaveLength(1);
  }finally{await w.h.stop()}
 }
});

test('a decision made while the hub publishes stops it before its next write',async()=>{
 const w=await world({pipeline:true,autopublish:true});
 try{
  await give(w.h,repo,6,'fix');await w.done('Bounded the input.',rev(2),'fix');
  const store=w.h.hub.store,off=store.listen(e=>{
   if(e.type!=='draft.publishing')return;
   off();
   const rounds=w.h.hub.drafts.ask(w.live(),'It takes long.')!;
   w.h.hub.rooms.post({kind:'person',key:'boss',login:'boss',account:5},room,'',{kind:'answer',reply_to:rounds,choice:'No more rounds'});
  });
  const wrote=()=>w.gh.calls.filter(c=>/^(POST|PATCH) \/repos\/.*\/(git\/refs|pulls)/.test(c));
  await w.done(approve,'','review');
  expect(wrote()).toEqual([]);
  expect(w.gh.pulls).toEqual([]);
  await w.answer('boss',decisions(w.h)[0].seq,PUBLISH);
  await settle(w.h);
  expect(w.gh.pulls).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('a failed first publication is not tried again by itself once the draft is to be closed; asked for since, it is',async()=>{
 const w=await world({pipeline:true,autopublish:true,delays:[400,400,400]});
 try{
  await give(w.h,repo,6,'fix');await w.done('Bounded the input.',rev(2),'fix');
  const rounds=w.h.hub.drafts.ask(w.live(),'It takes long.')!;
  w.gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  await w.done(approve,'','review');
  await w.answer('boss',rounds,'No more rounds');
  await w.answer('boss',decisions(w.h)[0].seq,CLOSE);
  await Bun.sleep(600);await settle(w.h);
  expect(w.gh.pulls).toEqual([]);
  await w.restart();
  expect(w.gh.pulls).toEqual([]);
  // An operator's own word since the decision: also its retry by the hub's timer.
  w.gh.limits.fail={call:`POST /repos/${repo}/pulls`,status:502,times:1};
  await w.h.tool(createToken(w.h.db,'ops',Date.now(),'operator'),'draft_publish',{repo,number:6,why:'Needed after all.'});
  for(let i=0;i<60&&!w.gh.pulls.length;i++)await Bun.sleep(20);
  expect(w.gh.pulls).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('with automerge the hub merges after "No more rounds" only once it is to be published; item_merge is as before',async()=>{
 for(const label of [undefined,TAKE,CLOSE]){
  const w=await world({pipeline:true});
  try{
   const op=createToken(w.h.db,'ops',Date.now(),'operator');
   const {pull,head,q}=await published(w);
   if(label)await w.answer('boss',q,label);
   w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
   await w.h.tool(op,'project_set',{repo,automerge:'kinetic'});
   const merged=()=>w.gh.calls.filter(c=>c.startsWith('PUT ')&&c.includes('/merge')).length;
   await w.h.hub.pipeline.automerge(repo,pull.number);
   await w.restart();
   await w.h.hub.pipeline.automerge(repo,pull.number);
   expect(merged()).toBe(0);
   expect(events(w.h,'action.automerge')).toEqual([]);
   if(label===CLOSE)await w.h.tool(op,'item_merge',{repo,number:pull.number});
   else{await w.answer('boss',q,PUBLISH);await settle(w.h)}
   expect(merged()).toBe(1);
  }finally{await w.h.stop()}
 }
});

test('a decision recorded while the hub is about to merge stops the merge',async()=>{
 const w=await world({pipeline:true});
 try{
  const op=createToken(w.h.db,'ops',Date.now(),'operator');
  const {pull,head,q}=await published(w);
  await w.answer('boss',q,PUBLISH);
  w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
  await w.h.tool(op,'project_set',{repo,automerge:'kinetic'});
  const items=w.h.hub.items,merge=items.merge.bind(items);
  items.merge=async(r:any,n:any,o:any)=>{items.merge=merge;await w.answer('boss',q,CLOSE);return merge(r,n,o)};
  await w.h.hub.pipeline.automerge(repo,pull.number);
  expect(w.gh.calls.filter(c=>c.startsWith('PUT ')&&c.includes('/merge'))).toEqual([]);
  expect(events(w.h,'action.automerge')).toEqual([]);
 }finally{await w.h.stop()}
});

test('to be published or taken over, a scope that no longer agrees with the pull request is still the lead\'s to settle, then it is ready to merge',async()=>{
 for(const label of [PUBLISH,TAKE]){
  const w=await world({pipeline:true});
  try{
   const {pull,head,q}=await published(w);
   const t=w.h.db.find<{id:number}>('task',{repo,number:6,role:'fix'},{order:'id',cols:['id']}).at(-1)!.id;
   // Given as partial work since it was opened as a fix (scope-conflict.ts).
   w.h.hub.store.write(emit=>{emit('task.context',String(t),{scope:'partial',by:{token:'morsel',scope:'lead'}},false);w.h.db.update('task',{id:t},{scope_given:'partial'})});
   w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
   await w.answer('boss',q,label);
   await w.h.hub.prs.check(repo,pull.number);
   await settle(w.h);
   const until=async(reason:string)=>{let a:any;for(let i=0;i<20&&a?.reason!==reason;i++){w.pass(3_600_000);a=(await w.item()).account;await Bun.sleep(10)}return a};
   const account=await until('lead-decides');
   expect(account.reason).toBe('lead-decides');
   expect(account.detail).toContain('draft_scope');
   expect(account.detail).toContain(`boss decided to ${label===PUBLISH?'publish it as it is':'take it over'}`);
   expect((await w.h.tool(w.token,'lead_actions',{})).actions).toContainEqual(expect.objectContaining({number:6,reason:'lead-decides'}));
   w.gh.items.get(repo)!.find(i=>i.number===pull.number)!.body='Fixes #6.';
   await w.h.tool(w.token,'draft_scope',{repo,number:6,scope:'fix',why:'It does all of it.'});
   await w.h.hub.prs.check(repo,pull.number);
   await settle(w.h);
   expect(await until('ready-to-merge')).toMatchObject({reason:'ready-to-merge'});
   expect(await dispositionNow(w)).toMatchObject({state:'decided',by:{name:'boss'}});
  }finally{await w.h.stop()}
 }
});

test('to be published, a person\'s change request on the pull request is the lead\'s to decide, not hidden behind the decision',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head,q}=await published(w);
  await w.answer('boss',q,PUBLISH,'good enough');
  w.pass(1000);
  w.h.hub.store.write(emit=>{emit('item.reviewed',`${repo}#${pull.number}`,{repo,number:pull.number,review:{author:'maintainer',state:'changes_requested',head}},false)});
  await settle(w.h);
  w.pass(3_600_000);
  const {entry,account}=await w.item();
  expect(entry).toBeUndefined();
  expect(account).toMatchObject({reason:'lead-decides',detail:expect.stringContaining('maintainer asked for changes')});
  expect(writers(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

test('which answers decide: the option picked, or its whole label; a hesitant or half one leaves it open',()=>{
 for(const [choice,text,want] of [
  [CLOSE,'Close it please, nobody uses it',{choice:'close',why:'please, nobody uses it'}],
  [CLOSE,'Close it: not needed any more',{choice:'close',why:'not needed any more'}],
  [PUBLISH,PUBLISH,{choice:'publish',why:null}],
  [undefined,'take it over: one line is left',{choice:'take-over',why:'one line is left'}],
  [undefined,'Publish it as it is because it works',{choice:'publish',why:'because it works'}],
  [undefined,'Close it.',{choice:'close',why:null}],
  // A "?" in a link, in a word or in an aside asks nothing back.
  [undefined,'Take it over: CI fails, see https://github.com/octo/project/actions/runs/1?pr=3',{choice:'take-over',why:'CI fails, see https://github.com/octo/project/actions/runs/1?pr=3'}],
  [undefined,'Close it: duplicate of #12 (why keep it?)',{choice:'close',why:'duplicate of #12 (why keep it?)'}],
  [undefined,'Publish it as it is - see [is it flaky?] and ?diff=split',{choice:'publish',why:'see [is it flaky?] and ?diff=split'}],
  ...['Close - not yet, let me look','Publish: no','Close (not yet)','Close it: not yet, let me look','Close it - wait','Close it (not yet)','Publish it as it is: no','Close it?','Close to done, wait','Take over',
   'Close it: why keep it? Nobody uses it.','Publish it as it is (tests fail?) then?','Take it over, see https://example.com/x?'].map(t=>[undefined,t,null] as const),
 ] as const)expect([text,dispositionSaid(choice,text)]).toEqual([text,want as any]);
});

test('a reason with a link query or an aside that asks records the decision; one that asks back records nothing and says so',async()=>{
 const w=await world();
 try{
  const {rounds,q}=await refused(w);
  const notes=()=>events(w.h,'room.message').filter(e=>e.kind==='note'&&/nothing was recorded/.test(e.text));
  // The lead's answer that picks none is refused loudly, also when it names one of the three and asks back.
  await expect(w.answer('lead',q,undefined,'Close it: why keep it? Nobody uses it.')).rejects.toThrow('Nothing was recorded');
  await expect(w.h.tool(w.token,'room_post',{room,reply_to:q,text:'Take it over?'})).rejects.toThrow('Nothing was recorded');
  // A person's word that means to answer and picks none is kept, undecided, and the hub says under it that nothing was recorded.
  await w.board.request('room.post',{room,kind:'message',reply_to:q,text:'Close it: why keep it? Nobody uses it.'});
  await settle(w.h);
  expect(notes()).toEqual([expect.objectContaining({mentions:['boss'],reply_to:said(w.h,q).at(-1).seq,text:expect.stringContaining('The question stays open')})]);
  // A plain word that answers nothing gets no note.
  await w.board.request('room.post',{room,kind:'message',reply_to:q,text:'Thanks.'});
  await settle(w.h);
  expect(notes()).toHaveLength(1);
  expect(events(w.h,'draft.decided')).toEqual([]);
  expect(await dispositionNow(w)).toMatchObject({state:'open',question:q});
  // The lead's answer whose reason holds a link with a query is its decision.
  const why='CI fails, see https://github.com/octo/project/actions/runs/1?pr=3';
  await w.answer('lead',q,undefined,`${TAKE}: ${why}`);
  await settle(w.h);
  expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'take-over',why})]);
  expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'take-over'});
  expect(said(w.h,rounds).filter(e=>e.undecided)).toEqual([]);
 }finally{await w.h.stop()}
});

test('a person\'s written answer whose reason has an aside that asks is their decision; under the rounds question, so is one with a link query',async()=>{
 const w=await world();
 try{
  await give(w.h,repo,6,'fix');
  await w.done('Done.',rev(2));
  const rounds=w.h.hub.drafts.ask(w.live(),'The review asked for changes.')!;
  await w.board.request('room.post',{room,kind:'message',reply_to:rounds,text:'No more rounds: see https://github.com/octo/project/pull/3?diff=split'});
  await settle(w.h);
  expect(said(w.h,rounds).at(-1).undecided).toBeUndefined();
  const q=decisions(w.h).at(-1)!.seq;
  expect(q).toBeGreaterThan(rounds);
  await w.board.request('room.post',{room,kind:'message',reply_to:q,text:'Close it: duplicate of #12 (why keep it?)'});
  await settle(w.h);
  expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'close',why:'duplicate of #12 (why keep it?)',by:{kind:'person',name:'boss'}})]);
  expect(events(w.h,'room.message').filter(e=>e.kind==='note'&&/nothing was recorded/.test(e.text))).toEqual([]);
 }finally{await w.h.stop()}
});

// ---- Explicit publication and merge after a refusal: whose word it is decides ----

test('draft_publish after a refusal: the lead\'s while it is open or its own to decide, not over a person\'s take over or closing; an operator\'s always; a hold stops both',async()=>{
 for(const [by,label] of [[null,null],['lead',CLOSE],['boss',TAKE],['boss',CLOSE]] as const)for(const then of by==='boss'?['operator','person'] as const:['lead'] as const){
  const w=await world({pipeline:true});
  try{
   const op=createToken(w.h.db,'ops',Date.now(),'operator');
   await give(w.h,repo,6,'fix');await w.done('Bounded the input.',rev(2),'fix');
   const t=w.h.db.find<{id:number}>('task',{repo,number:6,role:'fix'},{cols:['id']})[0]!.id;
   const rounds=w.h.hub.drafts.ask(w.live(),'It takes long.')!;
   await w.answer('boss',rounds,'No more rounds');
   const q=decisions(w.h)[0].seq,publish=(token:string)=>w.h.tool(token,'draft_publish',{repo,number:6,why:'It is needed.'});
   if(by)await w.answer(by,q,label,'as said');
   // Its review is not done: nobody publishes it.
   await expect(publish(op)).rejects.toThrow('not ready at revision 1');
   await w.done(approve,'','review');
   await w.h.tool(op,'draft_hold',{repo,number:6,why:'Waits for the API.'});
   for(const token of [w.token,op])await expect(publish(token)).rejects.toThrow('held');
   await w.h.tool(op,'draft_release',{repo,number:6});
   if(by==='boss'){
    const refused=async()=>{
     await expect(publish(w.token)).rejects.toThrow(`boss decided to ${label===TAKE?'take it over':'close it'}`);
     await expect(w.h.tool(w.token,'task_republish',{task:String(t)})).rejects.toThrow();
     expect(events(w.h,'draft.publishing')).toEqual([]);
    };
    await refused();await w.restart();await refused();
    if(then==='person'){await w.answer('boss',q,PUBLISH);await settle(w.h)}
   }
   expect(w.gh.pulls).toEqual([]);
   expect(await publish(then==='operator'?op:w.token)).toMatchObject({published:true});
   expect(w.gh.pulls).toHaveLength(1);
  }finally{await w.h.stop()}
 }
});

test('item_merge after a refusal: the same, with holds and the scope checks for whoever merges',async()=>{
 for(const [by,label] of [[null,null],['lead',TAKE],['boss',TAKE],['boss',CLOSE]] as const)for(const then of by==='boss'?['operator','person'] as const:['lead'] as const){
  const w=await world({pipeline:true});
  try{
   const op=createToken(w.h.db,'ops',Date.now(),'operator');
   const {pull,head,q}=await published(w),merge=(token:string)=>w.h.tool(token,'item_merge',{repo,number:pull.number});
   const merged=()=>w.gh.calls.filter(c=>c.startsWith('PUT ')&&c.includes('/merge')).length;
   w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
   if(by)await w.answer(by,q,label,'as said');
   await w.h.tool(op,'pr_hold',{repo,number:pull.number,why:'Waits for the API.'});
   for(const token of [w.token,op])await expect(merge(token)).rejects.toThrow('held');
   await w.h.tool(op,'pr_release',{repo,number:pull.number});
   const t=w.h.db.find<{id:number}>('task',{repo,number:6,role:'fix'},{order:'id',cols:['id']}).at(-1)!.id;
   w.h.hub.store.write(emit=>{emit('task.context',String(t),{scope:'partial',by:{token:'morsel',scope:'lead'}},false);w.h.db.update('task',{id:t},{scope_given:'partial'})});
   await expect(merge(op)).rejects.toThrow('its scope is partial now');
   w.gh.items.get(repo)!.find(i=>i.number===pull.number)!.body='Fixes #6.';
   await w.h.tool(op,'draft_scope',{repo,number:6,scope:'fix',why:'It does all of it.'});
   if(by==='boss'){
    const refused=()=>expect(merge(w.token)).rejects.toThrow(`boss decided to ${label===TAKE?'take it over':'close it'}`);
    await refused();await w.restart();await refused();
    await expect(w.h.tool(w.token,'item_merge',{repo,number:pull.number,force:true})).rejects.toThrow('boss decided');
    if(then==='person')await w.answer('boss',q,PUBLISH);
   }
   expect(merged()).toBe(0);
   await merge(then==='operator'?op:w.token);
   expect(merged()).toBe(1);
  }finally{await w.h.stop()}
 }
});

test('a person\'s closing recorded while the lead publishes or merges stops it before its next write',async()=>{
 for(const what of ['publish','merge'] as const){
  const w=await world({pipeline:true});
  try{
   const close=(q:number)=>w.h.hub.rooms.post({kind:'person',key:'boss',login:'boss',account:5},room,'',{kind:'answer',reply_to:q,choice:CLOSE});
   if(what==='publish'){
    await give(w.h,repo,6,'fix');await w.done('Bounded the input.',rev(2),'fix');await w.done(approve,'','review');
    const rounds=w.h.hub.drafts.ask(w.live(),'It takes long.')!;
    await w.answer('boss',rounds,'No more rounds');
    const q=decisions(w.h)[0].seq,off=w.h.hub.store.listen(e=>{if(e.type==='draft.publishing'){off();close(q)}});
    await expect(w.h.tool(w.token,'draft_publish',{repo,number:6,why:'Approved.'})).rejects.toThrow('boss decided to close it');
    expect(w.gh.pulls).toEqual([]);
   }else{
    const {pull,head,q}=await published(w);
    w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
    const items=w.h.hub.items,merge=items.merge.bind(items);
    items.merge=async(r:any,n:any,o:any)=>{items.merge=merge;close(q);return merge(r,n,o)};
    await expect(w.h.tool(w.token,'item_merge',{repo,number:pull.number})).rejects.toThrow('boss decided to close it');
    expect(w.gh.calls.filter(c=>c.startsWith('PUT ')&&c.includes('/merge'))).toEqual([]);
   }
  }finally{await w.h.stop()}
 }
});

test('a pull request whose answer was lost is still found and recorded once the draft is to be closed, by its timer and at a start, with nothing written',async()=>{
 for(const via of ['timer','start'] as const){
  const w=await world({pipeline:true,autopublish:true,delays:via==='timer'?[400,400]:[60_000]});
  try{
   await give(w.h,repo,6,'fix');await w.done('Bounded the input.',rev(2),'fix');
   const rounds=w.h.hub.drafts.ask(w.live(),'It takes long.')!;
   w.net.lose=true;
   await w.done(approve,'','review');
   expect(w.gh.pulls).toHaveLength(1);
   expect(w.live().state).toBe('open');
   await w.answer('boss',rounds,'No more rounds');
   await w.answer('boss',decisions(w.h)[0].seq,CLOSE);
   const writes=()=>w.gh.calls.filter(c=>/^(POST|PATCH|PUT) \/repos\//.test(c)).length,before=writes();
   if(via==='timer')await Bun.sleep(700);else await w.restart();
   await settle(w.h);
   expect(w.live()).toMatchObject({state:'published',pull_url:`https://github.com/${repo}/pull/${w.gh.pulls[0]!.number}`,published_rev:1});
   expect(await dispositionNow(w)).toMatchObject({choice:'close'});
   expect([writes(),w.gh.pulls.length]).toEqual([before,1]);
  }finally{await w.h.stop()}
 }
});

test('a reply by somebody who does not decide leaves the question about rounds open, on the backlog and for the pipeline too',async()=>{
 const w=await world({rounds:1,pipeline:true});
 try{
  await give(w.h,repo,6,'fix');
  await w.done('Bounded the input.',rev(2),'fix');
  await w.done(changes,'','review');
  await w.done('Again.',rev(3),'fix');
  await w.done(changes,'','review');
  const q=w.live().question!,before=writers(w.h);
  expect((await w.item()).account).toMatchObject({reason:'asked'});
  const alice=await w.h.board(w.h.signIn('alice',7));
  await alice.request('room.post',{room,kind:'message',reply_to:q,text:'I hit this too.'});
  await settle(w.h);
  expect(said(w.h,q).at(-1)).toMatchObject({undecided:true});
  expect((await w.item()).account).toMatchObject({reason:'asked'});
  // Room for another round since (a larger budget): still nothing starts before somebody who decides says so.
  w.opts.drafts.rounds=2;
  await w.restart();
  w.h.hub.pipeline.sweep();
  await settle(w.h);
  expect(writers(w.h)).toBe(before);
  expect((await w.item()).account).toMatchObject({reason:'asked'});
  // Settled by somebody who decides, it holds nothing any more.
  await w.answer('boss',q,'One more round');
  await settle(w.h);
  expect(writers(w.h)).toBe(before+1);
  expect((await w.item()).account).toMatchObject({reason:'in-flight'});
 }finally{await w.h.stop()}
});

// More rounds refused at revision 1, then one writer a person starts: revision 2, whose review or checks want another round
// after a restart with a larger budget.
for(const by of ['a maintainer on the board','an operator\'s item_give','a person\'s "One more round" after all','a person\'s "One more round" after the lead\'s refusal'] as const)
 for(const trigger of ['its review asks for changes','its checks fail'] as const)
  test(`"No more rounds" holds past one writer given by ${by} and a restart with a larger budget: when ${trigger}, none starts by itself and one new decision is asked`,async()=>{
   const checks=trigger==='its checks fail',lead=by.includes('lead'),w=await world({rounds:lead?1:0,pipeline:true});
   try{
    const op=createToken(w.h.db,'ops',Date.now(),'operator');
    const {pull}=await published(w,lead?'lead':'boss'),rounds=w.live().question!,item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
    // The one writer a person starts. No agent takes the review of what it makes before the restart.
    if(by.includes('item_give'))await w.h.tool(op,'item_give',{repo,number:6,role:'fix',why:'One line is left.'});
    else{
     if(by.includes('One more round')){await w.answer('boss',rounds,'One more round');await settle(w.h)}
     await give(w.h,repo,6,'fix');
    }
    const a=await w.c.next('task.assign');
    expect(a.role?.name??a.role).toBe('fix');
    await w.c.request('ready',{agents:0,projects:'all',drafts:true});
    await w.c.request('task.done',{task:a.task,attempt:a.attempt,output:'Again.',patch:rev(3)});
    await settle(w.h);
    const questions=()=>events(w.h,'room.message').filter(e=>e.kind==='question'&&e.passes===undefined&&['rounds','disposition'].includes(e.about)),before=questions().length;
    expect([writers(w.h),w.h.db.count('draft_revision',{draft:w.live().id})]).toEqual([2,2]);
    w.opts.drafts.rounds=5;
    await w.restart();
    w.c=await w.h.connect(w.h.pairNode({login:'bob',id:8}));
    await w.c.request('ready',{agents:1,projects:'all',drafts:true});
    await w.done(checks?approve:changes,'','review');
    if(checks){
     await w.h.tool(op,'draft_publish',{repo,number:6,why:'Approved.'});
     const head=w.gh.refs.get(`${repo} ${pull.head}`)!;
     item.pr!.head=head;
     await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,pull.number));
     w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
     await w.h.webhook('check_suite',{action:'completed',installation:{id:9},repository:{id:100,full_name:repo},check_suite:{head_sha:head,conclusion:'failure',status:'completed',app:{slug:'github-actions'},pull_requests:[{number:pull.number}]}});
     await settle(w.h);
     expect(w.live().published_rev).toBe(2);
    }
    for(let i=0;i<2;i++){
     w.h.hub.pipeline.sweep();
     await w.h.hub.pullRounds.recheckAll();
     await settle(w.h);
     expect(writers(w.h)).toBe(2);
     // One new question, about revision 2, open; the item is listed with it, with no step anybody but a person or the lead gives.
     expect(questions()).toHaveLength(before+1);
     const q=questions().at(-1)!;
     expect(said(w.h,q.seq)).toEqual([]);
     expect(q.text).toContain('revision 2');
     const {entry,account}=await w.item();
     expect(entry).toBeUndefined();
     if(by.includes('One more round')||by.includes('item_give'))expect([q.about,account.reason]).toEqual(['rounds','asked']);
     else expect([q.about,account]).toEqual(['disposition',expect.objectContaining({reason:'out-of-rounds',undecided:expect.objectContaining({revision:2,question:q.seq})})]);
     expect(w.h.hub.drafts.gate(repo,6,'issue','fix',{lead:false,operator:false,name:'hub'})).toMatchObject({kind:'rounds'});
     if(!i)await w.restart();
    }
    // A person's word opens one more.
    await w.answer('boss',w.live().question!,'One more round');
    await settle(w.h);
    expect((await w.h.tool(op,'draft_status',{repo,number:6})).rounds).toMatchObject({used:1,left:1,question:null});
    if(!checks)expect(writers(w.h)).toBe(3);
   }finally{await w.h.stop()}
  });

// The same stop with partial work reported at revision 1 (#309): what the operator's writer says of the scope decides how the
// pull request refers to the issue, and never whether another writer starts.
for(const says of ['nothing of its scope','SCOPE: fix'] as const)test(`"No more rounds" after a revision reported partial holds past an operator's writer that says ${says}, and a restart with a larger budget; the pull request ${says==='SCOPE: fix'?'closes':'stays part of'} the issue`,async()=>{
 const w=await world({pipeline:true}),fix=says==='SCOPE: fix';
 try{
  const op=createToken(w.h.db,'ops',Date.now(),'operator');
  await give(w.h,repo,6,'fix');
  await w.done('Half of it.\nSCOPE: partial',rev(2),'fix');
  await w.done(changes,'','review');
  const rounds=w.live().question!;
  await w.answer('boss',rounds,'No more rounds');
  await settle(w.h);
  expect([writers(w.h),decisions(w.h).length]).toEqual([1,1]);
  await w.h.tool(op,'item_give',{repo,number:6,role:'fix',why:'One line is left.'});
  const a=await w.c.next('task.assign');
  expect(a.role?.name??a.role).toBe('fix');
  // No agent takes the review of what it makes before the restart.
  await w.c.request('ready',{agents:0,projects:'all',drafts:true});
  await w.c.request('task.done',{task:a.task,attempt:a.attempt,output:fix?'The rest.\nSCOPE: fix':'Again.',patch:rev(3)});
  await settle(w.h);
  expect(events(w.h,'draft.revised').map(e=>[e.revision,e.report])).toEqual([[1,null],[2,fix?null:1]]);
  const asked=()=>events(w.h,'room.message').filter(e=>e.kind==='question'&&e.passes===undefined&&['rounds','disposition'].includes(e.about)),before=asked().length;
  w.opts.drafts.rounds=5;
  await w.restart();
  const agent=async(login:string,id:number)=>{w.c=await w.h.connect(w.h.pairNode({login,id}));await w.c.request('ready',{agents:1,projects:'all',drafts:true})};
  await agent('bob',8);
  await w.done(changes,'','review');
  for(let i=0;i<2;i++){
   w.h.hub.pipeline.sweep();
   await settle(w.h);
   // One new question, about revision 2, open.
   expect([writers(w.h),asked().length]).toEqual([2,before+1]);
   expect(asked().at(-1)!.text).toContain('revision 2');
   expect(said(w.h,asked().at(-1)!.seq)).toEqual([]);
   if(!i)await w.restart();
  }
  // Reviewed again and approved, then published by the operator.
  await agent('carol',9);
  await give(w.h,repo,6,'review');
  await w.done(approve,'','review');
  await w.h.tool(op,'draft_publish',{repo,number:6,why:'Approved.'});
  expect(w.gh.pulls).toHaveLength(1);
  const text=`${w.gh.pulls[0]!.title}\n${w.gh.pulls[0]!.body}`,closes=/\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?):? #6\b/i;
  if(fix)expect(text).toMatch(closes);
  else{expect(text).toContain('Part of #6');expect(text).not.toMatch(closes)}
  expect(writers(w.h)).toBe(2);
 }finally{await w.h.stop()}
});

// Review of revision 9: the lead's "No more rounds" where the question was not its own first, later comments under a refused
// rounds question, and the lead's refusal at a later revision.
for(const reason of ['','the rest is one line'])test(`the lead's "No more rounds"${reason?' with a reason':''} to a question asked while no lead was connected grants nothing`,async()=>{
 const w=await world({lead:false,rounds:1});
 try{
  const rounds=await spentOnce(w),before=writers(w.h);
  expect(events(w.h,'room.message').find(e=>e.seq===rounds).lead_until).toBeUndefined();
  await w.answer('lead',rounds,'No more rounds',reason);
  await settle(w.h);
  expect(said(w.h,rounds).find(e=>e.from?.scope==='lead')).toMatchObject({kind:'message',text:reason?`No more rounds: ${reason}`:'No more rounds'});
  expect(events(w.h,'draft.granted')).toEqual([]);
  expect(writers(w.h)).toBe(before);
  expect(decisions(w.h)).toHaveLength(1);
  expect(await dispositionNow(w)).toMatchObject({state:'open'});
 }finally{await w.h.stop()}
});

for(const by of ['boss','lead'] as const)for(const taken of [false,true])test(`after ${by==='lead'?'the lead\'s':'a person\'s'} "No more rounds"${taken?' and a take over':''}, later comments under the rounds question open no writer and change nothing`,async()=>{
 const w=await world({rounds:1});
 try{
  const rounds=await spentOnce(w);
  await w.answer(by,rounds,'No more rounds');
  await settle(w.h);
  const q=decisions(w.h).at(-1)!.seq;
  if(taken)await w.answer(by,q,TAKE,'one line is left');
  const was=await dispositionNow(w),before=writers(w.h);
  expect(was).toMatchObject(taken?{state:'decided',choice:'take-over'}:{state:'open'});
  for(const text of ['Thanks','I take it over tomorrow, no agent please.','One more round is not needed, thanks.'])for(const who of ['boss','lead'] as const){
   if(who==='lead')await w.h.tool(w.token,'room_post',{room,reply_to:rounds,text});
   else await w.board.request('room.post',{room,reply_to:rounds,text});
   await settle(w.h);
   expect(events(w.h,'draft.granted')).toEqual([]);
   expect(writers(w.h)).toBe(before);
   expect(w.live().question).toBe(rounds);
   expect(await dispositionNow(w)).toEqual(was);
   expect(decisions(w.h)).toHaveLength(1);
  }
  // A person's refusal still stops the lead after all of them.
  if(by==='boss')await expect(w.h.tool(w.token,'item_give',{repo,number:6,role:'fix',why:'Again.'})).rejects.toThrow(taken?'boss decided to take it over':'boss said no more rounds');
  // Only "One more round" in so many words opens one again.
  await w.answer('boss',rounds,'One more round');
  await settle(w.h);
  expect(events(w.h,'draft.granted')).toEqual([expect.objectContaining({by:{login:'boss'}})]);
  expect(await dispositionNow(w)).toBeUndefined();
 }finally{await w.h.stop()}
});

for(const later of [1,0])test(`the lead's refusal where no lead was connected at the question asks a new decision for a later revision${later?'':', also after a restart with a smaller budget'}`,async()=>{
 const w=await world({lead:false,rounds:1});
 try{
  const rounds=await spentOnce(w);
  await w.answer('lead',rounds,'No more rounds','the rest is one line');
  await settle(w.h);
  expect(decisions(w.h)).toHaveLength(1);
  if(!later){w.opts.drafts.rounds=later;await w.restart();w.c=await w.h.connect(w.h.pairNode({login:'bob',id:8}));await w.c.request('ready',{agents:1,projects:'all',drafts:true})}
  // A maintainer's give on the board makes a new revision, and another round is wanted on it.
  await give(w.h,repo,6,'fix');
  await w.done('Done.',rev(4));
  expect(await dispositionNow(w)).toBeUndefined();
  expect(w.h.hub.drafts.ask(w.live(),'The review asked for changes again.')).toBe(rounds);
  expect(decisions(w.h)).toHaveLength(2);
  expect((await w.item()).account).toMatchObject({reason:'out-of-rounds',undecided:{revision:latestN(w),question:decisions(w.h)[1].seq}});
  expect(events(w.h,'draft.granted')).toEqual([]);
 }finally{await w.h.stop()}
});
const latestN=(w:World)=>w.h.db.find<{n:number}>('draft_revision',{draft:w.live().id},{order:[['n','desc']],cols:['n'],limit:1})[0]!.n;

test('the lead\'s "No more rounds" with no round left to grant is only advice: a restart asks nothing, and a person\'s own words still answer',async()=>{
 const w=await world();
 try{
  await give(w.h,repo,6,'fix');
  await w.done('Done.',rev(2));
  const rounds=w.h.hub.drafts.ask(w.live(),'The review asked for changes.')!;
  await w.answer('lead',rounds,'No more rounds','the rest is one line');
  await settle(w.h);
  await w.restart();
  w.h.hub.nudges.undecided();
  expect(decisions(w.h)).toEqual([]);
  expect(await dispositionNow(w)).toBeUndefined();
  await w.board.request('room.post',{room,reply_to:rounds,text:'Yes, let an agent do that line.'});
  await settle(w.h);
  expect(events(w.h,'draft.granted')).toEqual([expect.objectContaining({by:{login:'boss'}})]);
 }finally{await w.h.stop()}
});

test('which answers pick "One more round" once more were refused',()=>{
 const says=(text:string,choice?:string)=>picks('One more round',choice,text)!==null;
 for(const text of ['One more round','one more round.','One more round: fix the parser','One more round, then we see'])expect([text,says(text)]).toEqual([text,true]);
 for(const text of ['One more round is not needed','One more round? No.','One more round: no','One more round: not yet','Thanks',''])expect([text,says(text)]).toEqual([text,false]);
 expect(says('not sure it is enough','One more round')).toBe(true);
 expect(says('One more round','No more rounds')).toBe(false);
});

// ---- What the review of revision 13 found ----

test('taken over, a label rule on the draft\'s pull request opens no writer by itself; an operator still gives one',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,q}=await published(w);
  await w.answer('lead',q,TAKE,'one line is left');
  w.h.hub.rules.define('go',{on:['pull_request.labeled:go'],roles:[{role:'fix'}]});
  const before=writers(w.h),item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
  item.labels.push('go');
  await w.h.webhook('pull_request',w.gh.payload('labeled',repo,pull.number,{label:{name:'go'}}));
  await settle(w.h);
  w.h.hub.pipeline.sweep();
  await settle(w.h);
  expect(writers(w.h)).toBe(before);
  expect(events(w.h,'rule.fired').filter(e=>e.rule==='go')).toEqual([expect.objectContaining({opened:[],skipped:[{role:'fix',reason:'disposition'}]})]);
  expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'take-over'});
  // Handed to an agent in so many words, it goes on.
  await w.h.tool(createToken(w.h.db,'ops',Date.now(),'operator'),'item_give',{repo,number:6,role:'fix',why:'An agent finishes it after all.'});
  expect(writers(w.h)).toBe(before+1);
 }finally{await w.h.stop()}
});

test('one more round granted after a smaller budget since starts one writer, and no sweep starts another',async()=>{
 const w=await world({rounds:1,pipeline:true});
 try{
  await give(w.h,repo,6,'fix');
  await w.done('Bounded the input.',rev(2),'fix');
  await w.done(changes,'','review');
  await w.done('Again.',rev(3),'fix');
  await w.done(changes,'','review');
  const rounds=w.live().question!,before=writers(w.h);
  expect(before).toBe(2);
  await w.answer('boss',rounds,'No more rounds');
  await settle(w.h);
  w.opts.drafts.rounds=0;
  await w.restart();
  await w.answer('boss',rounds,'One more round');
  await settle(w.h);
  for(let i=0;i<2;i++){w.h.hub.pipeline.sweep();await settle(w.h)}
  expect(writers(w.h)).toBe(before+1);
  expect((await w.h.tool(w.token,'draft_status',{repo,number:6})).rounds).toMatchObject({granted:1,used:1,left:1,question:null});
  expect(await dispositionNow(w)).toBeUndefined();
  expect(w.live().question).toBeNull();
  // That round used, the next wants another word.
  w.c=await w.h.connect(w.h.pairNode({login:'alice',id:7}));
  await w.c.request('ready',{agents:1,projects:'all',drafts:true});
  await w.done('Once more.',rev(4),'fix');
  await w.done(changes,'','review');
  for(let i=0;i<2;i++){w.h.hub.pipeline.sweep();await settle(w.h)}
  expect(writers(w.h)).toBe(before+1);
  expect(w.live().question).not.toBeNull();
 }finally{await w.h.stop()}
});

test('the lead\'s "No more rounds" given as advice stays advice when a restart brings a larger budget: only the rounds question is on people\'s lists',async()=>{
 const w=await world();
 try{
  await give(w.h,repo,6,'fix');
  await w.done('Done.',rev(2));
  const rounds=w.h.hub.drafts.ask(w.live(),'The review asked for changes.')!;
  await w.answer('lead',rounds,'No more rounds','the rest is one line');
  await settle(w.h);
  w.opts.drafts.rounds=1;
  await w.restart();
  w.h.hub.nudges.undecided();
  await settle(w.h);
  expect(decisions(w.h)).toEqual([]);
  expect(await dispositionNow(w)).toBeUndefined();
  w.pass(61_000);
  expect((await w.needs()).map(n=>n.request)).toEqual([rounds]);
 }finally{await w.h.stop()}
});

test('a choice taken back with more words, or a question back, decides nothing: the decision, the writers and the board all say so',async()=>{
 const w=await world();
 try{
  const {rounds,q}=await refused(w),n=writers(w.h);
  w.pass(61_000);
  await w.answer('boss',q,undefined,'Close it: not yet please.');
  await w.answer('boss',rounds,undefined,'One more round: no thanks.');
  await w.board.request('room.post',{room,kind:'question',reply_to:q,text:'When is the deadline?'});
  await settle(w.h);
  expect(said(w.h,q).filter(e=>e.from?.kind==='person').map(e=>e.undecided)).toEqual([true,true]);
  expect(await dispositionNow(w)).toMatchObject({state:'open',question:q});
  expect(events(w.h,'draft.decided')).toEqual([]);
  expect(events(w.h,'draft.granted')).toEqual([]);
  expect(writers(w.h)).toBe(n);
  expect((await w.needs()).map(x=>x.request)).toContain(q);
  expect((await w.item()).account).toMatchObject({reason:'out-of-rounds',undecided:{question:q}});
 }finally{await w.h.stop()}
});

test('taken over, a green commit pushed outside Kinetic whose webhook never came shows ready to merge once a read finds it; a failed read changes nothing',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head,q}=await published(w);
  w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  await w.h.webhook('check_suite',{action:'completed',installation:{id:9},repository:{id:100,full_name:repo},check_suite:{head_sha:head,conclusion:'failure',status:'completed',app:{slug:'github-actions'},pull_requests:[{number:pull.number}]}});
  await settle(w.h);
  await w.answer('lead',q,TAKE,'one line is left');
  // The hub knows the pull request at Kinetic's head.
  await w.h.webhook('pull_request',w.gh.payload('edited',repo,pull.number));
  await settle(w.h);
  const look=async(want:string)=>{let a:any;w.pass(3_600_000);for(let i=0;i<20;i++){a=(await w.item()).account;if(a?.reason===want&&i>2)break;await Bun.sleep(10)}return a};
  expect((await look('decided')).reason).toBe('decided');
  const mine='d'.repeat(40),item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
  w.gh.commits.set(mine,{...w.gh.commits.get(head)!,parents:[head]} as any);
  w.gh.refs.set(`${repo} ${pull.head}`,mine);
  item.pr!.head=mine;
  w.gh.checkRuns.set(mine,[{name:'ci',status:'completed',conclusion:'success'}]);
  // No synchronize webhook: the hub still keeps the old head.
  expect(w.h.db.get<{head:string}>('item',{repo,number:pull.number,kind:'pr'},{cols:['head']})!.head).toBe(head);
  // GitHub answers no read yet: the failing checks it was told of stand.
  w.net.down=true;
  for(let i=0;i<2;i++)expect(await look('decided')).toMatchObject({reason:'decided'});
  w.net.down=false;
  expect(await look('ready-to-merge')).toMatchObject({reason:'ready-to-merge'});
  expect(writers(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

test('taken over, a round asked for that opens no writer keeps the decision and grants nothing: no failed check, no review waiting, GitHub unread',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head}=await published(w),q=decisions(w.h).at(-1)!.seq;
  await w.answer('boss',q,TAKE,'I finish it');
  w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
  const ops=createToken(w.h.db,'ops',Date.now(),'operator'),before=writers(w.h);
  await expect(w.h.tool(ops,'draft_round',{repo,number:pull.number,from:'checks',why:'Fix the checks.'})).rejects.toThrow('No check failed');
  await expect(w.h.tool(ops,'draft_round',{repo,number:pull.number,from:'review',why:'Fix the reviews.'})).rejects.toThrow('Nothing waits on Kinetic');
  w.net.down=true;
  await expect(w.h.tool(ops,'draft_round',{repo,number:pull.number,from:'checks',why:'Fix the checks.'})).rejects.toThrow();
  w.net.down=false;
  await settle(w.h);
  expect(events(w.h,'draft.granted')).toEqual([]);
  expect(writers(w.h)).toBe(before);
  expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'take-over',by:{kind:'person',name:'boss'}});
  expect((await w.h.tool(w.token,'draft_status',{repo,number:6})).rounds.granted).toBe(0);
  // With a failed check the round opens, and only then is it granted and the decision given up.
  w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  await w.h.tool(ops,'draft_round',{repo,number:pull.number,from:'checks',why:'Fix the checks.'});
  await settle(w.h);
  expect(writers(w.h)).toBe(before+1);
  expect(events(w.h,'draft.granted')).toHaveLength(1);
  expect(await dispositionNow(w)).toBeUndefined();
 }finally{await w.h.stop()}
});

test('taken over, then handed to an agent once by hand: its revision spends the round, so a label rule on the pull request opens no writer, nor while it is held; another give by hand still does',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull}=await published(w),q=decisions(w.h).at(-1)!.seq;
  await w.answer('boss',q,TAKE,'I finish it');
  const ops=createToken(w.h.db,'ops',Date.now(),'operator');
  await w.h.tool(ops,'item_give',{repo,number:6,role:'fix',why:'An agent does one more step.'});
  await w.done('One more step.',rev(3),'fix');
  expect(await dispositionNow(w)).toBeUndefined();
  w.h.hub.rules.define('go',{on:['pull_request.labeled:go'],roles:[{role:'fix'}]});
  const before=writers(w.h),item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
  item.labels.push('go');
  await w.h.webhook('pull_request',w.gh.payload('labeled',repo,pull.number,{label:{name:'go'}}));
  await settle(w.h);
  expect(writers(w.h)).toBe(before);
  expect(events(w.h,'rule.fired').filter(e=>e.rule==='go').at(-1)).toMatchObject({opened:[],skipped:[{role:'fix',reason:'rounds'}]});
  await w.h.tool(w.token,'pr_hold',{repo,number:pull.number,why:'Waits for the API decision.'});
  item.labels.splice(0);
  await w.h.webhook('pull_request',w.gh.payload('unlabeled',repo,pull.number,{label:{name:'go'}}));
  item.labels.push('go');
  await w.h.webhook('pull_request',w.gh.payload('labeled',repo,pull.number,{label:{name:'go'}}));
  await settle(w.h);
  expect(writers(w.h)).toBe(before);
  expect(events(w.h,'rule.fired').filter(e=>e.rule==='go').at(-1)).toMatchObject({opened:[],skipped:[{role:'fix',reason:'held'}]});
  await w.h.tool(ops,'item_give',{repo,number:6,role:'fix',why:'Once more by hand.'});
  expect(writers(w.h)).toBe(before+1);
 }finally{await w.h.stop()}
});

// Taken over after GitHub did not run a job at Kinetic's head and refused the hub's re-run: the hub asked people about it.
async function noRunnerAsked(w:World){
 const {pull,head}=await published(w),q=decisions(w.h).at(-1)!.seq;
 w.gh.checkRuns.set(head,[{id:81,name:'build (macos-latest)',status:'completed',conclusion:'cancelled',app:{slug:'github-actions'}}]);
 w.gh.jobs.set(81,{status:'completed',conclusion:'cancelled',runner_name:null,steps:[]});
 w.gh.actions.rerunDenied=true;
 await w.h.webhook('check_suite',{action:'completed',installation:{id:9},repository:{id:100,full_name:repo},check_suite:{head_sha:head,conclusion:'failure',status:'completed',app:{slug:'github-actions'},pull_requests:[{number:pull.number}]}});
 await settle(w.h);
 await w.answer('lead',q,TAKE,'one line is left');
 const checks=(await w.h.tool(w.token,'draft_status',{repo,number:6})).ci,question=checks.question;
 expect(question).toEqual(expect.any(Number));
 expect(checks).toMatchObject({head,state:'fix-failed',reason:'no runner'});
 const mine='d'.repeat(40),item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
 w.gh.commits.set(mine,{...w.gh.commits.get(head)!,parents:[head]} as any);
 const push=()=>{w.gh.refs.set(`${repo} ${pull.head}`,mine);item.pr!.head=mine;w.gh.checkRuns.set(mine,[{name:'ci',status:'completed',conclusion:'success'}])};
 const look=async(want:string)=>{let a:any;w.pass(3_600_000);for(let i=0;i<20;i++){a=(await w.item()).account;await settle(w.h);if(a?.reason===want&&i>2)break;await Bun.sleep(10)}return a};
 return {pull,head,question:question as number,push,look};
}
const open=async(w:World)=>(await w.needs()).map(n=>n.request);

test('taken over, a green commit pushed outside Kinetic retires the question about checks at the old head: ready to merge, with the webhook',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,question,push,look}=await noRunnerAsked(w);
  w.pass(61_000);
  expect(await open(w)).toContain(question);
  expect((await look('asked')).reason).toBe('asked');
  push();
  await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,pull.number));
  await settle(w.h);
  expect(said(w.h,question).map(e=>e.text)).toEqual([expect.stringContaining('No answer is needed any more')]);
  expect(await open(w)).not.toContain(question);
  expect(await look('ready-to-merge')).toMatchObject({reason:'ready-to-merge'});
  expect(writers(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

test('taken over, a green commit pushed outside Kinetic whose webhook never came retires the question about checks once GitHub is read; a failed read retires nothing',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head,question,push,look}=await noRunnerAsked(w);
  // The hub knows the pull request at Kinetic's head; then a push it is not told of.
  await w.h.webhook('pull_request',w.gh.payload('edited',repo,pull.number));
  await settle(w.h);
  push();
  expect(w.h.db.get<{head:string}>('item',{repo,number:pull.number,kind:'pr'},{cols:['head']})!.head).toBe(head);
  w.net.down=true;
  for(let i=0;i<2;i++)expect((await look('asked')).reason).toBe('asked');
  expect(said(w.h,question)).toEqual([]);
  w.net.down=false;
  expect(await look('ready-to-merge')).toMatchObject({reason:'ready-to-merge'});
  expect(said(w.h,question).map(e=>e.text)).toEqual([expect.stringContaining('No answer is needed any more')]);
  expect(await open(w)).not.toContain(question);
  expect(writers(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

// ---- What the review of revision 14 found ----

test('a reply that asks back decides nothing: "Publish it as it is, even though tests fail?" leaves the decision open, and "One more round?" grants none',async()=>{
 const w=await world();
 try{
  await give(w.h,repo,6,'fix');
  await w.done('Done.',rev(2));
  const rounds=w.h.hub.drafts.ask(w.live(),'The review asked for changes.')!,n=writers(w.h);
  await w.board.request('room.post',{room,kind:'message',reply_to:rounds,text:'One more round, even though nothing changed?'});
  await settle(w.h);
  expect(events(w.h,'draft.granted')).toEqual([]);
  w.pass(61_000);
  expect(await open(w)).toContain(rounds);
  await w.answer('boss',rounds,'No more rounds');
  await settle(w.h);
  const q=decisions(w.h).at(-1)!.seq;
  await w.board.request('room.post',{room,kind:'message',reply_to:q,text:'Publish it as it is, even though tests fail?'});
  await w.answer('boss',q,undefined,'Publish it as it is, even though tests fail?');
  await w.answer('boss',rounds,undefined,'One more round, then?');
  await settle(w.h);
  expect(said(w.h,q).filter(e=>e.from?.kind==='person').map(e=>e.undecided)).toEqual([true,true]);
  expect(events(w.h,'draft.decided')).toEqual([]);
  expect(events(w.h,'draft.granted')).toEqual([]);
  expect(writers(w.h)).toBe(n);
  expect(await dispositionNow(w)).toMatchObject({state:'open',question:q});
  w.pass(61_000);
  expect(await open(w)).toContain(q);
  expect((await w.item()).account).toMatchObject({reason:'out-of-rounds',undecided:{question:q}});
  // An option picked is a decision, whatever its reason asks.
  await w.answer('boss',q,PUBLISH,'why not?');
  await settle(w.h);
  expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'publish',by:{kind:'person',name:'boss'}})]);
 }finally{await w.h.stop()}
});

test('passed on to a person, a plain word of theirs under the hub\'s question that decides settles what the lead passed on too',async()=>{
 const w=await world();
 try{
  const {q}=await refused(w);
  const copy=(await w.h.tool(w.token,'ask',{who:'boss',text:'I would let you finish this. Do you agree?',room,passes:q})).question;
  await w.board.request('room.post',{room,kind:'message',reply_to:q,text:'Take it over: I will do this.'});
  await settle(w.h);
  expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'take-over',why:'I will do this.',by:{kind:'person',name:'boss'}})]);
  expect(said(w.h,copy).map(e=>e.text)).toEqual([expect.stringContaining('No answer is needed any more')]);
  w.pass(25*3600_000);
  expect(await w.needs()).toEqual([]);
  expect((await w.item()).account.reason).toBe('decided');
 }finally{await w.h.stop()}
});

test('passed on to a person, the decision is one entry on their list, also once the lead\'s turn is over a day later; answered there, it is gone',async()=>{
 const w=await world();
 try{
  const {q}=await refused(w);
  const copy=(await w.h.tool(w.token,'ask',{who:'boss',text:'I would close this. Do you agree?',room,passes:q})).question;
  for(const ms of [0,25*3600_000]){
   w.pass(ms);
   expect((await w.needs()).map(n=>[n.request,n.options.map((o:any)=>o.label)])).toEqual([[copy,[TAKE,PUBLISH,CLOSE]]]);
  }
  await w.answer('boss',copy,CLOSE,'nobody needs it');
  await settle(w.h);
  expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'close'})]);
  expect(await w.needs()).toEqual([]);
 }finally{await w.h.stop()}
});

// ---- What the review of revision 15 found ----

// What the lead's draft_round from the checks does when something happens while GitHub is read for it (its check runs).
for(const race of ['none','take','grant','duplicate'] as const)test(`a round the lead asks for is decided once GitHub is read: ${race==='none'?'nothing meanwhile, one writer':race==='take'?'a person\'s take over meanwhile holds, with no grant and no writer':race==='grant'?'a person\'s grant meanwhile funds the one writer, granted once':'a writer given meanwhile refuses the second'}`,async()=>{
 const w=await world({pipeline:true,rounds:1});
 try{
  const {head,q}=await published(w,'lead',true),rounds=w.live().question!;
  await w.answer('lead',q,TAKE,'I can finish');
  await settle(w.h);
  const before=writers(w.h),ops=createToken(w.h.db,'ops',Date.now(),'operator');
  w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  let ran=false;
  w.net.hook=async path=>{
   if(!path.endsWith('/check-runs')||ran)return;
   ran=true;
   if(race==='take')await w.answer('boss',q,TAKE,'I am taking over');
   if(race==='grant')await w.answer('boss',rounds,'One more round');
   if(race==='duplicate')await w.h.tool(ops,'item_give',{repo,number:6,role:'fix',why:'Give once'});
   await settle(w.h);
  };
  const result=await w.h.tool(w.token,'draft_round',{repo,number:6,from:'checks',why:'fix it'}).then(()=>'opened',(e:Error)=>e.message);
  w.net.hook=null;
  await settle(w.h);
  expect(ran).toBe(true);
  if(race==='take'){
   expect(result).toContain('boss decided to take it over');
   expect([writers(w.h)-before,events(w.h,'draft.granted').length]).toEqual([0,0]);
   expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'take-over',by:{kind:'person',name:'boss'}});
  }else{
   expect(result).toEqual(race==='duplicate'?expect.stringContaining('live'):'opened');
   expect([writers(w.h)-before,events(w.h,'draft.granted').length]).toEqual([1,1]);
   expect(await dispositionNow(w)).toBeUndefined();
  }
 }finally{await w.h.stop()}
});

for(const said of ['No more rounds','One more round','Thanks.'] as const)test(`passed on to a person, their written "${said}" under the copy ${said==='Thanks.'?'decides nothing':'is their answer, as a click is'}`,async()=>{
 const w=await world({rounds:1});
 try{
  const rounds=await spentOnce(w),n=writers(w.h);
  const copy=(await w.h.tool(w.token,'ask',{who:'boss',text:'Stop?',room,passes:rounds})).question;
  await w.answer('lead',rounds,'No more rounds');
  await settle(w.h);
  await w.board.request('room.post',{room,kind:'message',reply_to:copy,text:said});
  await settle(w.h);
  if(said==='One more round'){
   expect(events(w.h,'draft.granted')).toEqual([expect.objectContaining({by:{login:'boss'}})]);
   return;
  }
  const given=await w.h.tool(w.token,'item_give',{repo,number:6,role:'fix',why:'again'}).then(()=>'given',(e:Error)=>e.message);
  await settle(w.h);
  if(said==='No more rounds'){
   expect(given).toContain('boss said no more rounds');
   expect([events(w.h,'draft.granted').length,writers(w.h)-n]).toEqual([0,0]);
   expect(await dispositionNow(w)).toMatchObject({state:'open'});
  }else{
   expect(given).toBe('given');
   expect([events(w.h,'draft.granted').length,writers(w.h)-n]).toEqual([1,1]);
  }
 }finally{await w.h.stop()}
});

test('passed on to a person, their written "No more rounds" under the hub\'s question retires the copy: one decision on their list, and recorded it is gone',async()=>{
 const w=await world({rounds:1});
 try{
  const rounds=await spentOnce(w);
  const copy=(await w.h.tool(w.token,'ask',{who:'boss',text:'Stop?',room,passes:rounds})).question;
  await w.board.request('room.post',{room,kind:'message',reply_to:rounds,text:'No more rounds'});
  await settle(w.h);
  const q=decisions(w.h).at(-1)!.seq;
  expect(said(w.h,copy).map(e=>e.text)).toEqual([expect.stringContaining('No answer is needed any more')]);
  w.pass(61_000);
  expect(await open(w)).toEqual([q]);
  await w.answer('boss',q,TAKE,'mine');
  await settle(w.h);
  expect(await w.needs()).toEqual([]);
  expect((await w.item()).account.reason).toBe('decided');
 }finally{await w.h.stop()}
});

test('a decision written under the hub\'s question is answered: the lead cannot pass it on after it',async()=>{
 const w=await world();
 try{
  const {q}=await refused(w);
  await w.board.request('room.post',{room,kind:'message',reply_to:q,text:'Take it over: I will do this.'});
  await settle(w.h);
  await expect(w.h.tool(w.token,'ask',{who:'boss',text:'Do you agree?',room,passes:q})).rejects.toThrow('That question is answered');
  w.pass(61_000);
  expect(await w.needs()).toEqual([]);
  expect((await w.item()).account.reason).toBe('decided');
 }finally{await w.h.stop()}
});

test('taken over, a green commit pushed outside Kinetic whose webhook never came retires the question about checks once GitHub is read again, also after a confirmation that failed',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull,head,question,push,look}=await noRunnerAsked(w);
  await w.h.webhook('pull_request',w.gh.payload('edited',repo,pull.number));
  await settle(w.h);
  push();
  // GitHub gives the pull request's status, then fails each read that would confirm the new head.
  let reads=0;
  w.net.hook=path=>{if(path===`/repos/${repo}/pulls/${pull.number}`&&++reads>1)throw Error('connection reset')};
  await w.h.hub.prs.check(repo,pull.number);
  await settle(w.h);
  expect(reads).toBeGreaterThan(1);
  expect(said(w.h,question)).toEqual([]);
  w.net.hook=null;
  await w.h.hub.prs.check(repo,pull.number);
  expect(await look('ready-to-merge')).toMatchObject({reason:'ready-to-merge'});
  expect(said(w.h,question).map(e=>e.text)).toEqual([expect.stringContaining('No answer is needed any more')]);
  expect(w.h.db.get<{head:string}>('item',{repo,number:pull.number,kind:'pr'},{cols:['head']})!.head).toBe(head);
  expect(writers(w.h)).toBe(1);
 }finally{await w.h.stop()}
});

// A checks round on the published draft made no revision: the hub asks people about its checks (Give another round, ...). Then
// more rounds were refused and a person took it over.
async function checksAsked(w:World){
 await give(w.h,repo,6,'fix');
 await w.done('Bounded the input.',rev(2),'fix');
 await w.done(approve,'','review');
 await w.h.tool(w.token,'draft_publish',{repo,number:6,why:'Approved.'});
 const pull=w.gh.pulls[0]!,head=w.gh.refs.get(`${repo} ${pull.head}`)!;
 w.gh.items.get(repo)!.push({number:pull.number,title:pull.title,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:pull.head,mergeableState:'clean'}});
 w.gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
 await w.h.webhook('check_suite',{action:'completed',installation:{id:9},repository:{id:100,full_name:repo},check_suite:{head_sha:head,conclusion:'failure',status:'completed',app:{slug:'github-actions'},pull_requests:[{number:pull.number}]}});
 await settle(w.h);
 await w.done('The failure is not in the code.','','fix');
 const question=(await w.h.tool(w.token,'draft_status',{repo,number:6})).ci.question as number;
 expect(events(w.h,'room.message').find(e=>e.seq===question).options.map((o:any)=>o.label)).toContain('Give another round');
 const rounds=w.h.hub.drafts.ask(w.live(),'The checks fail.')!;
 await w.answer('boss',rounds,'No more rounds');
 await settle(w.h);
 await w.answer('boss',decisions(w.h).at(-1)!.seq,TAKE,'I finish it');
 await settle(w.h);
 return {pull,head,question};
}

for(const reply of ['current','asks back','obsolete'] as const)test(`taken over, a person's "Give another round" to the hub's question about checks: ${reply==='current'?'gives one':reply==='asks back'?'asked back, gives none':'once the question is retired at a newer head, gives none'}`,async()=>{
 const w=await world({pipeline:true,rounds:1});
 try{
  const {pull,head,question}=await checksAsked(w);
  const before=writers(w.h);
  if(reply==='obsolete'){
   const mine='d'.repeat(40),item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
   w.gh.commits.set(mine,{...w.gh.commits.get(head)!,parents:[head]} as any);
   w.gh.refs.set(`${repo} ${pull.head}`,mine);item.pr!.head=mine;
   w.gh.checkRuns.set(mine,[{name:'ci',status:'completed',conclusion:'failure'}]);
   await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,pull.number));
   await settle(w.h);
   expect(said(w.h,question).map(e=>e.text)).toEqual([expect.stringContaining('No answer is needed any more')]);
  }
  await w.board.request('room.post',{room,kind:reply==='asks back'?'message':'answer',reply_to:question,...reply==='asks back'?{text:'Give another round, even though tests fail?'}:{choice:'Give another round',text:''}});
  await settle(w.h);
  expect(writers(w.h)-before).toBe(reply==='current'?1:0);
  if(reply!=='current'){
   expect(events(w.h,'draft.granted')).toEqual([]);
   expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'take-over',by:{kind:'person',name:'boss'}});
  }
 }finally{await w.h.stop()}
});

test('taken over, then handed to an agent once by hand: a label rule on the pull request that wants a writer past the rounds asks one new decision about the newer revision, once',async()=>{
 const w=await world({pipeline:true});
 try{
  const {pull}=await published(w),q=decisions(w.h).at(-1)!.seq;
  await w.answer('boss',q,TAKE,'I finish it');
  await give(w.h,repo,6,'fix');
  await w.done('One more step.',rev(3),'fix');
  await w.done(approve,'','review');
  w.h.hub.rules.define('go',{on:['pull_request.labeled:go'],roles:[{role:'fix'}]});
  const asked=()=>events(w.h,'room.message').filter(e=>e.kind==='question'&&e.passes===undefined&&['rounds','disposition'].includes(e.about));
  const before=asked().length,n=writers(w.h),item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
  for(let i=0;i<2;i++){
   item.labels.splice(0);
   await w.h.webhook('pull_request',w.gh.payload('unlabeled',repo,pull.number,{label:{name:'go'}}));
   item.labels.push('go');
   await w.h.webhook('pull_request',w.gh.payload('labeled',repo,pull.number,{label:{name:'go'}}));
   await settle(w.h);
   // Past the rounds the first time; then what becomes of the newer revision is open, and that stops it.
   expect(events(w.h,'rule.fired').filter(e=>e.rule==='go').at(-1)).toMatchObject({opened:[],skipped:[{role:'fix',reason:i?'disposition':'rounds'}]});
   expect(writers(w.h)).toBe(n);
   expect(asked()).toHaveLength(before+1);
   expect(asked().at(-1)).toMatchObject({about:'disposition',text:expect.stringContaining('revision 2')});
  }
  expect(await dispositionNow(w)).toMatchObject({state:'open',question:asked().at(-1)!.seq});
 }finally{await w.h.stop()}
});

// ---- What the review of revision 17 found ----

test('a written reply that weighs two options, or says it is undecided, picks none; a deliberate one with its reason still does',()=>{
 for(const text of ['Publish it as it is, or close it. I haven\'t decided.','Publish it as it is or close it','Close it, publish it as it is','Take it over. Not decided yet','Close it: or publish it as it is'])
  expect([text,dispositionSaid(undefined,text)]).toEqual([text,null]);
 expect(dispositionSaid(undefined,'Take it over: I will finish the parser.')).toEqual({choice:'take-over',why:'I will finish the parser.'});
 expect(dispositionSaid(undefined,'Take it over: I will close it if nobody else does')).toEqual({choice:'take-over',why:'I will close it if nobody else does'});
 // A button picked is the choice, whatever the text beside it says.
 expect(dispositionSaid(PUBLISH,'or close it, I have not decided')).toMatchObject({choice:'publish'});
 expect(picks('One more round',undefined,'One more round, or no more rounds. I haven\'t decided.')).toBeNull();
 expect(picks('One more round',undefined,'One more round: fix the parser')).toBe('fix the parser');
 expect(picks('One more round','One more round','or no more rounds')).not.toBeNull();
});

test('an undecided written reply publishes nothing: "Publish it as it is, or close it. I haven\'t decided." leaves an approved draft unpublished; "Publish it as it is: ..." publishes it',async()=>{
 const w=await world({pipeline:true,autopublish:true});
 try{
  await give(w.h,repo,6,'fix');await w.done('Bounded the input.',rev(2),'fix');
  const rounds=w.h.hub.drafts.ask(w.live(),'It takes long.')!;
  await w.answer('boss',rounds,'No more rounds');
  const q=decisions(w.h)[0].seq;
  await w.done(approve,'','review');
  await w.board.request('room.post',{room,kind:'message',reply_to:q,text:'Publish it as it is, or close it. I haven\'t decided.'});
  await settle(w.h);
  expect(events(w.h,'draft.decided')).toEqual([]);
  expect(w.gh.pulls).toEqual([]);
  expect(await dispositionNow(w)).toMatchObject({state:'open',question:q});
  await w.board.request('room.post',{room,kind:'message',reply_to:q,text:'Publish it as it is: the parser is fine.'});
  await settle(w.h);
  expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'publish',why:'the parser is fine.'})]);
  expect(w.gh.pulls).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('taken over, "One more round, or no more rounds. I haven\'t decided." under the rounds question grants nothing; "One more round" does',async()=>{
 const w=await world();
 try{
  const {rounds,q}=await refused(w);
  await w.answer('boss',q,TAKE,'I finish it');
  await settle(w.h);
  const n=writers(w.h);
  await w.board.request('room.post',{room,kind:'message',reply_to:rounds,text:'One more round, or no more rounds. I haven\'t decided.'});
  await settle(w.h);
  expect(events(w.h,'draft.granted')).toEqual([]);
  expect(writers(w.h)).toBe(n);
  expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'take-over'});
  await w.board.request('room.post',{room,kind:'message',reply_to:rounds,text:'One more round'});
  await settle(w.h);
  expect(events(w.h,'draft.granted')).toEqual([expect.objectContaining({by:{login:'boss'}})]);
  expect(await dispositionNow(w)).toBeUndefined();
 }finally{await w.h.stop()}
});

// Taken over with no round left, "Give another round" to the hub's question about checks while the pull request moves to a green
// head: during the read of the old head's checks (with its webhook), or before the answer with its webhook missed.
for(const when of ['during the read','webhook missed'] as const)test(`taken over, "Give another round" about checks at a head the pull request left ${when==='during the read'?'while GitHub was read':'with its webhook missed'} spends no grant and starts no writer`,async()=>{
 const w=await world({pipeline:true,rounds:1});
 try{
  const {pull,head,question}=await checksAsked(w);
  const before=writers(w.h),mine='d'.repeat(40),item=w.gh.items.get(repo)!.find(i=>i.number===pull.number)!;
  w.gh.commits.set(mine,{...w.gh.commits.get(head)!,parents:[head]} as any);
  const push=()=>{w.gh.refs.set(`${repo} ${pull.head}`,mine);item.pr!.head=mine;w.gh.checkRuns.set(mine,[{name:'ci',status:'completed',conclusion:'success'}])};
  // The hub knows the pull request at the head its checks were asked about.
  await w.h.webhook('pull_request',w.gh.payload('edited',repo,pull.number));
  await settle(w.h);
  expect(w.h.db.get<{head:string}>('item',{repo,number:pull.number,kind:'pr'},{cols:['head']})?.head).toBe(head);
  let pushed=false;
  if(when==='webhook missed')push();
  else w.net.hook=async path=>{
   if(pushed||!path.startsWith(`/repos/${repo}/commits/${head}/check-runs`))return;
   pushed=true;push();
   await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,pull.number));
  };
  await w.board.request('room.post',{room,kind:'answer',reply_to:question,choice:'Give another round',text:''});
  await settle(w.h);
  if(when==='during the read')expect(pushed).toBe(true);
  expect(writers(w.h)-before).toBe(0);
  expect(events(w.h,'draft.granted')).toEqual([]);
  expect(await dispositionNow(w)).toMatchObject({state:'decided',choice:'take-over',by:{kind:'person',name:'boss'}});
 }finally{await w.h.stop()}
});

// Refused at revision 1 and taken over, then a writer given by hand made revision 2, approved. A rule on the issue (its label, or
// a chain after its review) that wants a writer past the rounds asks one new decision about revision 2, however often it fires.
for(const trigger of ['issue label','task chain'] as const)test(`taken over, then handed to an agent once by hand: a rule on the issue (${trigger}) that wants a writer past the rounds asks one new decision about the newer revision, once`,async()=>{
 const w=await world({pipeline:true});
 try{
  await give(w.h,repo,6,'fix');
  await w.done('Bounded the input.',rev(2),'fix');
  await w.done(approve,'','review');
  const rounds=w.h.hub.drafts.ask(w.live(),'The review asked for changes.')!;
  await w.answer('boss',rounds,'No more rounds');
  await settle(w.h);
  await w.answer('boss',decisions(w.h).at(-1)!.seq,TAKE,'I finish it');
  const asked=()=>events(w.h,'room.message').filter(e=>e.kind==='question'&&e.passes===undefined&&['rounds','disposition'].includes(e.about));
  const before=asked().length;
  if(trigger==='task chain')w.h.hub.rules.define('after',{on:['task.done:review'],roles:[{role:'fix'}]});
  await give(w.h,repo,6,'fix');
  await w.done('One more step.',rev(3),'fix');
  await w.done(approve,'','review');
  const n=writers(w.h);
  if(trigger==='issue label'){
   w.h.hub.rules.define('go',{on:['issue.labeled:go'],roles:[{role:'fix'}]});
   const item=w.gh.items.get(repo)!.find(i=>i.number===6)!;
   for(let i=0;i<2;i++){
    item.labels.splice(0);
    await w.h.webhook('issues',w.gh.payload('unlabeled',repo,6,{label:{name:'go'}}));
    item.labels.push('go');
    await w.h.webhook('issues',w.gh.payload('labeled',repo,6,{label:{name:'go'}}));
    await settle(w.h);
   }
  }
  await settle(w.h);
  const fired=events(w.h,'rule.fired').filter(e=>e.rule===(trigger==='issue label'?'go':'after'));
  expect(fired[0]).toMatchObject({kind:'issue',revision:2,opened:[],skipped:[{role:'fix',reason:'rounds'}]});
  expect(writers(w.h)).toBe(n);
  expect(asked()).toHaveLength(before+1);
  expect(asked().at(-1)).toMatchObject({about:'disposition',text:expect.stringContaining('revision 2')});
  expect(await dispositionNow(w)).toMatchObject({state:'open',question:asked().at(-1)!.seq});
  expect((await w.item()).account).toMatchObject({undecided:{revision:2,question:asked().at(-1)!.seq}});
 }finally{await w.h.stop()}
});

// A write that fails after a valid answer: the answer and what it records are one write, so neither is kept and the question
// stays open on the lists; retried twice, it is recorded once, and a restart adds nothing.
for(const fails of ['decision','grant'] as const)test(`a failed ${fails==='decision'?'decision':'grant'} write keeps no answer: the question stays open, and retried twice it is recorded once`,async()=>{
 const w=await world();
 try{
  const {rounds,q}=await refused(w);
  if(fails==='grant'){await w.answer('boss',q,TAKE,'I finish it');await settle(w.h)}
  const target=fails==="decision"?q:rounds,n=writers(w.h);
  const db=w.h.db as any,update=db.update.bind(db),insert=db.insert.bind(db);
  let armed=true;
  if(fails==='decision')db.update=(table:string,where:unknown,patch:any,...rest:unknown[])=>{
   if(armed&&table==='draft'&&patch&&typeof patch==='object'&&typeof patch.disposition==='string'&&JSON.parse(patch.disposition).choice){armed=false;throw Error('disk full')}
   return update(table,where,patch,...rest);
  };
  else db.insert=(table:string,row:any,...rest:unknown[])=>{
   if(armed&&table==='event'&&row?.type==='draft.granted'){armed=false;throw Error('disk full')}
   return insert(table,row,...rest);
  };
  const reply=()=>fails==='decision'?w.answer('boss',q,TAKE,'I finish it'):w.answer('boss',rounds,'One more round');
  await expect(reply()).rejects.toThrow();
  await settle(w.h);
  expect(armed).toBe(false);
  // Neither the answer nor anything it records is kept.
  expect(said(w.h,target).filter(e=>e.from?.kind==='person'&&e.text!=='No more rounds')).toEqual([]);
  expect(events(w.h,fails==='decision'?'draft.decided':'draft.granted')).toHaveLength(fails==='decision'?0:0);
  expect(await dispositionNow(w)).toMatchObject(fails==='decision'?{state:'open',question:q}:{state:'decided',choice:'take-over'});
  w.pass(61_000);
  if(fails==='decision')expect(await open(w)).toContain(q);
  await w.restart();
  if(fails==='decision')expect(await open(w)).toContain(q);
  expect(events(w.h,fails==='decision'?'draft.decided':'draft.granted')).toEqual([]);
  await reply();await settle(w.h);
  await reply().catch(()=>{});await settle(w.h);
  await w.restart();
  if(fails==='decision'){
   expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'take-over',by:{kind:'person',name:'boss'}})]);
   expect(writers(w.h)).toBe(n);
  }else{
   expect(events(w.h,'draft.granted')).toHaveLength(1);
   expect(await dispositionNow(w)).toBeUndefined();
  }
  expect(await open(w)).not.toContain(q);
  expect(decisions(w.h)).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('the backlog lists an undecided draft past 200 other accounted items, with its age, within its bounds',async()=>{
 const w=await world({issues:[250]});
 try{
  for(let n=10;n<210;n++)w.gh.items.get(repo)!.push({number:n,title:`Work in progress ${n}`,labels:[],user:{id:50,login:'someone'},pr:{head:'0'.repeat(39)+'1',draft:true}});
  await give(w.h,repo,250,'fix');await w.done('Done.',rev(2));
  const rounds=w.h.hub.drafts.ask(w.h.hub.drafts.live(repo,250)!,'The review asked for changes.')!;
  await w.board.request('room.post',{room:'#octo/project/250',kind:'answer',reply_to:rounds,choice:'No more rounds',text:''});
  await settle(w.h);
  // An operator's token: the lead gets what fits (fit.ts).
  const b=await w.h.tool(createToken(w.h.db,'ops',Date.now(),'operator'),'backlog',{repo,accounted:true});
  expect(b.accounted).toHaveLength(200);
  expect(b.accounted.some((x:any)=>x.number===250)).toBe(false);
  expect(b.undecided_total).toBe(1);
  expect(b.undecided).toEqual([expect.objectContaining({number:250,reason:'out-of-rounds',undecided:expect.objectContaining({revision:1,age_ms:expect.any(Number),since:expect.any(Number)})})]);
 }finally{await w.h.stop()}
});

// The same through a question the lead passed on: the person's answer, its copy to the hub's question and what that records are
// one write.
for(const fails of ['decision','grant'] as const)test(`passed on to a person, a failed ${fails} write keeps neither their answer nor its copy; retried twice it is recorded once`,async()=>{
 const w=await world({rounds:1});
 try{
  const rounds=await spentOnce(w);
  let q=rounds;
  if(fails==='decision'){await w.answer('boss',rounds,'No more rounds');await settle(w.h);q=decisions(w.h).at(-1)!.seq}
  const copy=(await w.h.tool(w.token,'ask',{who:'boss',text:'What do you say?',room,passes:q})).question;
  const db=w.h.db as any,update=db.update.bind(db),insert=db.insert.bind(db);
  let armed=true;
  if(fails==='decision')db.update=(table:string,where:unknown,patch:any,...rest:unknown[])=>{
   if(armed&&table==='draft'&&patch&&typeof patch==='object'&&typeof patch.disposition==='string'&&JSON.parse(patch.disposition).choice){armed=false;throw Error('disk full')}
   return update(table,where,patch,...rest);
  };
  else db.insert=(table:string,row:any,...rest:unknown[])=>{
   if(armed&&table==='event'&&row?.type==='draft.granted'){armed=false;throw Error('disk full')}
   return insert(table,row,...rest);
  };
  const reply=()=>w.answer('boss',copy,fails==='decision'?CLOSE:'One more round',fails==='decision'?'nobody needs it':'');
  await expect(reply()).rejects.toThrow();
  await settle(w.h);
  expect(armed).toBe(false);
  expect(said(w.h,copy)).toEqual([]);
  expect(said(w.h,q).filter(e=>e.from?.kind==='person'&&e.choice!=='No more rounds')).toEqual([]);
  expect(events(w.h,'draft.decided')).toEqual([]);
  expect(events(w.h,'draft.granted')).toEqual([]);
  expect((await w.needs()).map(n=>n.request)).toContain(copy);
  await w.restart();
  expect((await w.needs()).map(n=>n.request)).toContain(copy);
  await reply();await settle(w.h);
  await reply().catch(()=>{});await settle(w.h);
  await w.restart();
  if(fails==='decision')expect(events(w.h,'draft.decided')).toEqual([expect.objectContaining({choice:'close',why:'nobody needs it',by:{kind:'person',name:'boss'}})]);
  else expect(events(w.h,'draft.granted')).toEqual([expect.objectContaining({by:{login:'boss'}})]);
  expect(await w.needs()).toEqual([]);
 }finally{await w.h.stop()}
});
