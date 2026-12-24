import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {dispositionSaid} from './disposition';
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
 const net={lose:false},real=gh.fetch;
 gh.fetch=(async(input:any,init:any={})=>{
  const r=await real(input,init);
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
  const {rounds,q}=await refused(w,who);
  expect(decisions(w.h)).toHaveLength(1);
  expect(decisions(w.h)[0]).toMatchObject({for:'brain',lead_until:expect.any(Number),mentions:['operators','maintainers']});
  expect(decisions(w.h)[0].options.map((o:any)=>o.label)).toEqual([TAKE,PUBLISH,CLOSE]);
  expect(events(w.h,'draft.undecided')).toEqual([expect.objectContaining({repo,number:6,revision:1,question:q,lead:true})]);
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
  await w.answer('lead',q,undefined,'Close to done, wait.');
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
async function published(w:World){
 await give(w.h,repo,6,'fix');
 await w.done('Bounded the input.',rev(2),'fix');
 await w.done(approve,'','review');
 if(!w.gh.pulls.length)await w.h.tool(w.token,'draft_publish',{repo,number:6,why:'Approved.'});
 const pull=w.gh.pulls[0]!,head=w.gh.refs.get(`${repo} ${pull.head}`)!;
 w.gh.items.get(repo)!.push({number:pull.number,title:pull.title,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:pull.head,mergeableState:'clean'}});
 const rounds=w.h.hub.drafts.ask(w.live(),`The checks of ${w.live().pull_url} fail.`)!;
 await w.answer('boss',rounds,'No more rounds');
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
  const messages=events(w.h,'room.message').length;
  await w.restart();
  // Quiet: undecided since the answer, no question, notice or wake.
  for(const n of [6,7,8])expect((await w.item(n)).account).toMatchObject({reason:'out-of-rounds',undecided:{since:answered(n),revision:1,question:null}});
  expect((await w.h.tool(w.token,'lead_actions',{})).actions.map((a:any)=>a.reason)).toEqual(['out-of-rounds','out-of-rounds','out-of-rounds']);
  expect(events(w.h,'room.message')).toHaveLength(messages);
  for(const count of [1,2]){w.h.hub.nudges.undecided();expect(decisions(w.h)).toHaveLength(count)}
  await w.restart();
  expect(decisions(w.h)).toHaveLength(2);
  for(const count of [3,3]){w.h.hub.nudges.undecided();expect(decisions(w.h)).toHaveLength(count)}
  expect(decisions(w.h).map(q=>q.subject)).toEqual([6,7,8].map(n=>`#${repo}/${n}`));
  await w.restart();
  expect(decisions(w.h)).toHaveLength(3);
  for(const n of [6,7,8])expect((await w.item(n)).account.undecided).toMatchObject({since:answered(n)});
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
  ...['Close - not yet, let me look','Publish: no','Close (not yet)','Close it: not yet, let me look','Close it - wait','Close it (not yet)','Publish it as it is: no','Close it?','Close to done, wait','Take over'].map(t=>[undefined,t,null] as const),
 ] as const)expect([text,dispositionSaid(choice,text)]).toEqual([text,want as any]);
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
