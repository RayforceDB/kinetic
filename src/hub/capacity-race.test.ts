import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,shipDraft,startHub,type BusClient,type StartedHub} from './testing';

// What changes while the capacity watch waits (capacity.ts; #203): its read of the backlog, and auto-fill's of
// GitHub. hub.underused names no item taken up or answered meanwhile, as news or as a question, nor counts it as
// asked; the others are told by the same pass, matched to what is free now. Nor are people asked about what stopped
// waiting for them meanwhile, and a deferral that ends during the read is read once more (#208). Each wait is held at
// a gate, and the passes are run by hand (the watch's own delay is a minute) but where the listener is what is tested.
// Offline.

const repo='octo/project',erin={id:5,login:'erin'},room=(n:number)=>`#octo/project/${n}`;
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
const told=(h:StartedHub,after=0)=>events(h,'hub.underused').filter(e=>e.seq>after);
const names=(e:any)=>e.top.map((x:any)=>x.number);
async function within<T>(p:Promise<T>,ms=4000):Promise<T>{
 let t!:ReturnType<typeof setTimeout>;
 try{return await Promise.race([p,new Promise<never>((_,no)=>{t=setTimeout(()=>no(Error('timed out')),ms)})])}finally{clearTimeout(t)}
}
// Holds the next call of a method once it has its answer: reached when it has, released by the test.
function gate(o:any,method:string,answer?:()=>unknown){
 const was=o[method];let arrive!:()=>void,release!:()=>void;
 const reached=new Promise<void>(r=>{arrive=r}),wait=new Promise<void>(r=>{release=r});
 o[method]=async(...a:unknown[])=>{
  o[method]=was;
  const r=answer?undefined:await was(...a);
  arrive();await wait;
  return answer?answer():r;
 };
 return {reached:within(reached),release};
}
async function world(issues:number[],o:{agents?:number,idle?:Record<string,number>,nudges?:{waitMs?:number,mergeWaitMs?:number}}={}){
 const gh=fakeGitHub();let ahead=0;
 gh.addRepo(9,{id:100,full_name:repo});
 for(const number of issues)gh.items.get(repo)!.push({number,title:`Crash ${number}`,labels:[],user:erin});
 const h=await startHub({fake:gh,autofill:true,now:()=>Date.now()+ahead,backlog:{refreshMs:0,minMs:0},prStatus:{delayMs:0},...o.nudges?{nudges:o.nudges}:{},
  idle:{delayMs:60_000,quietMs:0,lowMs:0,askMs:0,leadWaitMs:30*60_000,graceMs:60*60_000,...o.idle}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 const token=createToken(h.db,'morsel',Date.now(),'lead');
 const lead=await h.connect(token);await lead.request('subscribe',{topics:['capacity','rooms']});
 await h.hub.start();
 const node=await h.connect(h.pairNode({login:'alice',id:7}));
 await node.request('ready',{agents:o.agents??3,projects:'all'});
 const check=()=>within(h.hub.idleWatch.check());
 return {gh,h,token,node,check,pass:(ms:number)=>{ahead+=ms},
  turn:(number:number)=>h.db.get<{asked:number,first_asked_at:number|null}>('backlog_turn',{repo,number,role:'triage'},{cols:['asked','first_asked_at']}),
  decide:(number:number,d:Record<string,unknown>)=>h.tool(token,'backlog_decide',{decisions:[{repo,number,why:'Said so.',...d}]}),
  // One pass, with what happens while it reads the backlog.
  during:async(f:()=>Promise<unknown>|unknown)=>{
   const g=gate(h.hub.backlog,'report'),p=check();
   try{await g.reached;await f()}finally{g.release()}
   await p;
  }};
}
// A task on an item given and started on the node; the seq of its task.started.
async function start(h:StartedHub,node:BusClient,number:number,role='triage'){
 await give(h,repo,number,role);
 const a=await node.next('task.assign');
 expect(a.number).toBe(number);
 return {id:Number(a.task),seq:h.db.get<{seq:number}>('event',{type:'task.started',subject:String(a.task)},{order:[['seq','desc']],cols:['seq']})!.seq};
}
const say=(h:StartedHub,n:number,data:Record<string,unknown>)=>h.hub.store.write(emit=>emit('room.message',room(n),{from:{kind:'person',login:'erin'},kind:'message',text:'Still so.',mentions:[],...data},true));

test('a task started while the backlog is read: the question leaves its item out, asks about the other on the same pass, and is not told twice',async()=>{
 const {h,node,check,during,turn}=await world([1,2]);
 try{
  let at=0;
  await during(async()=>{at=(await start(h,node,1)).seq});
  expect(told(h)).toHaveLength(1);
  const [e]=told(h,at);
  expect(e).toMatchObject({free:2,takeable_backlog:1,fillable:1,backlog_total:1,ask:{entries:1,again:0}});
  expect(names(e)).toEqual([2]);
  expect(turn(1)).toBeNull();
  expect(turn(2)).toMatchObject({asked:1});
  // The pass that reads it anew finds the same: nothing more to tell.
  await check();
  expect(told(h)).toHaveLength(1);
  expect(turn(1)).toBeNull();
  expect(turn(2)).toMatchObject({asked:1});
 }finally{await h.stop()}
});

test('the same between questions: the news leaves it out, and its turn is over, not counted on',async()=>{
 const {h,node,check,during,turn}=await world([1,2]);
 try{
  await check();
  expect(names(told(h)[0])).toEqual([1,2]);
  expect(turn(1)).toMatchObject({asked:1});
  let at=0;
  await during(async()=>{at=(await start(h,node,1)).seq});
  expect(told(h,at).map(e=>[e.ask,names(e),e.free,e.takeable_backlog,e.fillable])).toEqual([[null,[2],2,1,1]]);
  expect(turn(1)).toBeNull();
  expect(turn(2)).toMatchObject({asked:1});
  await check();
  expect(told(h)).toHaveLength(2);
 }finally{await h.stop()}
});

test('a task started before the read begins is never named',async()=>{
 const {h,node,check,turn}=await world([1,2]);
 try{
  await start(h,node,1);
  await check();await check();
  expect(told(h).map(names)).toEqual([[2]]);
  expect(told(h)[0]).toMatchObject({takeable_backlog:1,fillable:1});
  expect(turn(1)).toBeNull();
 }finally{await h.stop()}
});

test('the others are matched to the slots there are now: one an item took is not given again',async()=>{
 const {h,node,during,turn}=await world([1,2,3]);
 try{
  await during(()=>start(h,node,1));
  // Read with three slots free for three; two are left for two.
  expect(told(h)[0]).toMatchObject({free:2,takeable_backlog:2,fillable:2});
  // Next, a slot goes to work outside the backlog while it is read: one is left, and only the first keeps it.
  await during(async()=>{h.hub.coord.open({repo,kind:'issue',number:90,ref:'a'.repeat(40),base:'main',role:'fix',title:'Elsewhere',authorId:42});await node.next('task.assign')});
  const e=told(h).at(-1)!;
  expect(e).toMatchObject({free:1,takeable_backlog:2,fillable:1,backlog_total:2,ask:null});
  expect(names(e)).toEqual([2]);
  expect(turn(3)).toMatchObject({asked:1});
 }finally{await h.stop()}
});

test('what else takes an item out while the backlog is read: a decision, a question to a person, a block, a plan, its closing',async()=>{
 const {gh,h,token,decide,check,during,turn}=await world([1,2,3,4,5,6],{agents:9});
 try{
  await during(async()=>{
   await decide(1,{decision:'skip'});
   await h.tool(token,'ask',{room:room(2),who:'erin',text:'Is this still wanted?'});
   await h.tool(token,'link',{from:`${repo}#6`,to:`${repo}#3`,kind:'blocks',why:'After #6.'});
   await h.tool(token,'item_plan',{repo,number:4,role:'triage',why:'After #6.',after:[`${repo}#6`]});
   gh.items.get(repo)!.find(i=>i.number===5)!.state='closed';
   await h.webhook('issues',gh.payload('closed',repo,5,{sender:erin}));
  });
  expect(told(h).map(e=>[names(e),e.takeable_backlog,e.fillable,e.backlog_total,e.ask])).toEqual([[[6],1,1,1,{entries:1,again:0}]]);
  // The plan alone keeps #4 out: no task is on it.
  expect(h.db.find('plan',{repo,number:4},{cols:['state','role']})).toEqual([{state:'planned',role:'triage'}]);
  expect(h.db.count('task',{repo,number:4})).toBe(0);
  for(const n of [2,3,4,5])expect(turn(n)).toBeNull();
  expect(turn(1)).toMatchObject({asked:0,first_asked_at:null});
  await check();
  expect(told(h)).toHaveLength(1);
 }finally{await h.stop()}
});

test('what does not take an item up drops nothing: a person\'s word on it, an edit, work elsewhere',async()=>{
 const {gh,h,node,during}=await world([1,2,3]);
 try{
  await during(async()=>{
   say(h,2,{});
   await h.webhook('issues',gh.payload('edited',repo,3,{sender:erin}));
   await start(h,node,1);
  });
  expect(told(h).map(names)).toEqual([[2,3]]);
  expect(told(h)[0]).toMatchObject({ask:{entries:2}});
 }finally{await h.stop()}
});

test('released while the backlog is read, or opened and released: named on the next pass',async()=>{
 const {h,node,check,during}=await world([1,2,3]);
 try{
  const one=await start(h,node,1,'review');
  await during(async()=>{
   h.hub.coord.cancel(one.id,'Not now.');
   h.hub.coord.cancel((await start(h,node,2,'review')).id,'Not now.');
  });
  // #2's entry said that no task ever touched it: read again first.
  expect(told(h).map(names)).toEqual([[3]]);
  await check();
  expect(told(h).map(names)).toEqual([[3],[1,2,3]]);
  expect(told(h)[1]).toMatchObject({takeable_backlog:3,fillable:3,ask:{entries:3,again:1}});
 }finally{await h.stop()}
},{timeout:30_000});

test('a prerequisite closed, or a deferral over, while the backlog is read: named on the next pass',async()=>{
 const {gh,h,token,decide,check,during,pass}=await world([1,2,3,4]);
 try{
  await h.tool(token,'link',{from:`${repo}#4`,to:`${repo}#1`,kind:'blocks',why:'After #4.'});
  await decide(2,{decision:'defer',until:[new Date(Date.now()+20*60_000).toISOString()]});
  await during(async()=>{
   gh.items.get(repo)!.find(i=>i.number===4)!.state='closed';
   await h.webhook('issues',gh.payload('closed',repo,4,{sender:erin}));
   pass(21*60_000);
  });
  expect(told(h).map(names)).toEqual([[3]]);
  await check();
  const e=told(h)[1]!;
  expect(names(e).sort()).toEqual([1,2,3]);
  expect(e.top.find((x:any)=>x.number===2).was).toMatchObject({decision:'defer'});
 }finally{await h.stop()}
});

test('by itself the watch looks again after what it heard while it read: a release brings the item back with no other word',async()=>{
 const {h,node}=await world([1,2],{idle:{delayMs:5}});
 const until=async(f:()=>boolean)=>{const end=Date.now()+4000;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}};
 try{
  await until(()=>told(h).length===1);
  const one=await start(h,node,1,'review');
  await until(()=>names(told(h).at(-1)).join()==='2');
  // The read a word on #2 asks for is held while #1 is released.
  const g=gate(h.hub.backlog,'report');
  say(h,2,{});
  await g.reached;
  const at=h.hub.store.head();
  h.hub.coord.cancel(one.id,'Not now.');
  g.release();
  await until(()=>told(h,at).some(e=>names(e).includes(1)));
 }finally{await h.stop()}
});

// #1 waits past the lead's time, so auto-fill gives it, and GitHub fails it once the test lets go. The others have
// a triage without ACCEPT lines, so only the lead gives them, and they are asked about again on that pass.
async function filling(others:number[],o:{agents?:number}={}){
 const w=await world([1,...others],o),{h,check,pass}=w;
 for(const number of others)h.db.insert('task',{repo,kind:'issue',number,ref:'main',role:'triage',title:'t',state:'done',created_at:1000,ended_at:1000,output:`PATHS: src/${number}.ts`});
 await check();
 expect(names(told(h)[0])).toEqual([...others,1]);
 pass(31*60_000);
 return {...w,asked:(number:number)=>h.db.get<{asked:number}>('backlog_turn',{repo,number,role:'fix'},{cols:['asked']})?.asked??null,
  during:async(f:()=>Promise<unknown>|unknown)=>{
   const g=gate(h.hub.items,'give',()=>{throw Error('GitHub answered 502')}),p=check();
   try{await g.reached;await f()}finally{g.release()}
   await p;
  }};
}

test('while auto-fill reads GitHub: an item started and one decided on are left out and not counted as asked, the others told on the same pass',async()=>{
 const {h,node,check,decide,during,asked,turn}=await filling([2,3,4]);
 try{
  let at=0;
  await during(async()=>{
   await decide(3,{decision:'defer',until:['#4']});
   at=(await start(h,node,2,'fix')).seq;
  });
  expect(events(h,'action.autofill')).toEqual([]);
  expect(told(h)).toHaveLength(2);
  const [e]=told(h,at);
  expect(e).toMatchObject({free:2,takeable_backlog:2,fillable:2,backlog_total:2,ask:{entries:2,again:2}});
  expect(e.top.map((x:any)=>[x.number,x.not_autofilled])).toEqual([[4,'no-accept'],[1,'failed']]);
  expect([asked(2),asked(3),asked(4),turn(1)?.asked]).toEqual([null,1,2,2]);
  await check();
  expect(told(h)).toHaveLength(2);
  expect([asked(2),asked(3),asked(4),turn(1)?.asked]).toEqual([null,1,2,2]);
 }finally{await h.stop()}
});

test('while auto-fill reads GitHub: the last slot goes, so nothing is asked or counted, and the lead\'s time starts again',async()=>{
 const {h,node,during,asked,turn}=await filling([2,3],{agents:1});
 try{
  await during(()=>start(h,node,2,'fix'));
  expect(told(h)).toHaveLength(1);
  expect(events(h,'hub.used').at(-1)).toMatchObject({free:0,takeable_backlog:0,reason:'no-free'});
  expect([asked(2),asked(3)]).toEqual([null,1]);
  expect(turn(1)).toEqual({asked:1,first_asked_at:null});
 }finally{await h.stop()}
});

// Triaged without PATHS or ACCEPT: the lead's to decide, and people's once it has waited (nudges.ts).
const wait=10*60_000;
const undecided=(h:StartedHub,...numbers:number[])=>{for(const number of numbers)
 h.db.insert('task',{repo,kind:'issue',number,ref:'main',role:'triage',title:'t',state:'done',created_at:1000,ended_at:1000,output:'Needs a trace from the field.'})};
const nudged=(h:StartedHub)=>events(h,'hub.nudged').map(e=>e.number);
// The hub's questions to people in an item's room.
const questions=(h:StartedHub,n:number)=>h.db.find<{data:string}>('event',{type:'room.message',subject:room(n)},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data)).filter(d=>d.kind==='question'&&d.from.name==='hub');
// #1 and #2 are the lead's to decide and due to be asked about; #3 is an entry.
async function due(){
 const w=await world([1,2,3],{nudges:{waitMs:wait}});
 undecided(w.h,1,2);
 await w.check();
 expect(nudged(w.h)).toEqual([]);
 w.pass(wait+1000);
 return w;
}
type Due=Awaited<ReturnType<typeof due>>;
// A comment on GitHub, by a person or an app.
const comment=({gh,h}:Pick<Due,'gh'|'h'>,number:number,login='erin')=>{
 const p=gh.payload('created',repo,number,{sender:{id:5,login}}) as any,{pull_request,...rest}=p;
 return h.webhook('issue_comment',{...rest,issue:p.issue??{...pull_request,pull_request:{}},comment:{id:1,body:'Here is the trace you asked for.',user:{id:5,login},html_url:`https://github.com/${repo}/issues/${number}#issuecomment-1`}});
};
const deactivate=({gh,h}:Pick<Due,'gh'|'h'>)=>h.webhook('installation_repositories',{action:'removed',installation:{id:9},repositories_added:[],repositories_removed:gh.installations.get(9)!.map(r=>({id:r.id,full_name:r.full_name,private:false}))});
const pause=({h}:Pick<Due,'h'>)=>h.tool(createToken(h.db,'ops',Date.now(),'operator'),'project_set',{repo,active:false});

const meanwhile:[string,(w:Due)=>Promise<unknown>][]=[
 ['its fix started',({h,node})=>start(h,node,1,'fix')],
 ['the lead deferred it',async({h,decide})=>{
  await decide(1,{decision:'defer',until:['#3']});
  expect(events(h,'backlog.decided')).toMatchObject([{number:1,role:'lead',decision:'defer'}]);
 }],
 ['a person was asked about it',({h,token})=>h.tool(token,'ask',{room:room(1),who:'erin',text:'Can you send a trace?'})],
 ['it was closed',({gh,h})=>{
  gh.items.get(repo)!.find(i=>i.number===1)!.state='closed';
  return h.webhook('issues',gh.payload('closed',repo,1,{sender:erin}));
 }],
];
for(const [what,f] of meanwhile)test(`people are not asked about what only the lead takes further when, while the backlog was read, ${what}; they are about the other, on the same pass`,async()=>{
 const w=await due(),{h,check,during}=w;
 try{
  await during(()=>f(w));
  expect(nudged(h)).toEqual([2]);
  expect([questions(h,1).length,questions(h,2).length]).toEqual([0,1]);
  await check();await check();
  expect(nudged(h)).toEqual([2]);
 }finally{await h.stop()}
});

test('with nothing changed while the backlog is read, people are asked about each once; an app\'s comment is no change',async()=>{
 const {h,gh,check,during}=await due();
 try{
  await during(()=>comment({gh,h},1,'ci[bot]'));
  expect(nudged(h).sort()).toEqual([1,2]);
  await check();
  expect([questions(h,1).length,questions(h,2).length]).toEqual([1,1]);
 }finally{await h.stop()}
});

// A person's word on a triaged item makes it an entry for agents (a look again), whenever it comes: a question about it
// would be a stale one, and would take it from them until it is answered.
const words:[string,(w:Pick<Due,'gh'|'h'>)=>unknown][]=[
 ['a word in its room',({h})=>say(h,1,{text:'Here is the trace you asked for.'})],
 ['a comment on GitHub',w=>comment(w,1)],
 ['an edit',({gh,h})=>h.webhook('issues',gh.payload('edited',repo,1,{sender:erin}))],
];
for(const [what,f] of words)for(const when of ['before','while'])test(`${what} ${when} the backlog is read: people are not asked about its item, agents are given it to look at again, and the other is asked about on the same pass`,async()=>{
 const w=await due(),{h,check,during}=w;
 try{
  if(when==='before')await f(w);
  await during(()=>when==='while'?f(w):undefined);
  expect(nudged(h)).toEqual([2]);
  const at=h.hub.store.head();
  await check();await check();
  expect((await h.hub.backlog.report()).entries.find(e=>e.number===1)).toMatchObject({step:'relook',next_role:'triage'});
  const said=told(h,when==='while'?at:0).flatMap(e=>e.top);
  expect(said.find((x:any)=>x.number===1)).toMatchObject({step:'relook'});
  expect(nudged(h)).toEqual([2]);
  expect([questions(h,1).length,questions(h,2).length]).toEqual([0,1]);
 }finally{await h.stop()}
});

test('by itself the watch gives agents what a person spoke on while the backlog was read to look at again, and people are not asked about it',async()=>{
 const {h,pass,check}=await world([1,2,3],{nudges:{waitMs:wait},idle:{delayMs:5}});
 try{
  undecided(h,1,2);
  await check();await Bun.sleep(100);
  pass(wait+1000);
  const g=gate(h.hub.backlog,'report'),p=check();
  await g.reached;
  const at=h.hub.store.head();
  say(h,1,{text:'Here is the trace you asked for.'});
  g.release();await p;
  for(const end=Date.now()+4000;!told(h,at).some(e=>names(e).includes(1));await Bun.sleep(5))if(Date.now()>end)throw Error('timed out');
  expect(told(h,at).flatMap(e=>e.top).find((x:any)=>x.number===1)).toMatchObject({step:'relook'});
  expect(nudged(h)).toEqual([2]);
 }finally{await h.stop()}
});

test('a word that leaves its item the lead\'s to decide, while the backlog is read: people are asked once, on the next pass, with no new wait',async()=>{
 const {h,check,during,pass}=await world([1,2,3],{nudges:{waitMs:wait}});
 try{
  undecided(h,1,2);
  // Its triage failed: there is no result to look at again.
  h.db.update('task',{number:1},{state:'failed',output:null});
  await check();pass(wait+1000);
  await during(()=>say(h,1,{}));
  expect(nudged(h)).toEqual([2]);
  await check();
  expect(nudged(h)).toEqual([2,1]);
  await check();
  expect([questions(h,1).length,questions(h,2).length]).toEqual([1,1]);
 }finally{await h.stop()}
});

// A cancelled fix is named in the reason it waits for now, a cancelled review is not.
for(const role of ['review','fix'])test(`a ${role} opened and cancelled while the backlog is read: people are asked on the next pass, with no new wait`,async()=>{
 const {h,node,check,during}=await due();
 try{
  await during(async()=>{h.hub.coord.cancel((await start(h,node,1,role)).id,'Not now.')});
  expect(nudged(h)).toEqual([2]);
  await check();
  expect(nudged(h)).toEqual([2,1]);
  await check();
  expect([questions(h,1).length,questions(h,2).length]).toEqual([1,1]);
 }finally{await h.stop()}
});

test('a fix opened while the backlog is read and cancelled before the next pass: people are asked on that pass, with no new wait',async()=>{
 const {h,node,check,during}=await due();
 try{
  let id=0;
  await during(async()=>{id=(await start(h,node,1,'fix')).id});
  await Bun.sleep(3);
  h.hub.coord.cancel(id,'Not now.');
  await check();
  expect(nudged(h)).toEqual([2,1]);
 }finally{await h.stop()}
});

test('a new reason after a question was withheld has its own wait, though a task was cancelled on the item long before',async()=>{
 const {h,node,check,during,pass}=await world([1,2,3],{nudges:{waitMs:wait}});
 try{
  h.hub.coord.cancel((await start(h,node,1,'review')).id,'Not now.');
  undecided(h,1);
  h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'review',title:'t',state:'cancelled',created_at:2000,ended_at:2000});
  await check();pass(wait+1000);
  await during(()=>say(h,1,{}));
  expect(nudged(h)).toEqual([]);
  // The word is answered by another triage without a plan: another reason.
  h.db.update('task',{number:1,role:'triage'},{ended_at:h.hub.store.now()+1,output:'Still needs a trace.',state:'failed'});
  await check();
  expect(nudged(h)).toEqual([]);
  pass(wait+1000);await check();
  expect(nudged(h)).toEqual([1]);
 }finally{await h.stop()}
});

test('a fix that ran to its end after it was taken up during the read is a new reason, with its own wait',async()=>{
 const {h,node,check,during,pass}=await due();
 try{
  let id=0;
  await during(async()=>{id=(await start(h,node,1,'fix')).id});
  h.db.update('task',{id},{state:'failed',ended_at:h.hub.store.now()+1});
  await check();
  expect(nudged(h)).toEqual([2]);
  pass(wait+1000);
  await check();
  expect(nudged(h)).toEqual([2,1]);
 }finally{await h.stop()}
});

// Kinetic's pull requests #11 and #12, reviewed at their heads: ready to merge, and due to be asked about.
async function ready(){
 const w=await world([3],{nudges:{mergeWaitMs:wait}}),{gh,h,node,check,pass}=w;
 for(const number of [11,12]){
  gh.items.get(repo)!.push({number,title:`Follow-up ${number}`,labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr:{head:String(number).repeat(20),headRef:`kinetic/task-${number+70}`}});
  await h.webhook('pull_request',gh.payload('opened',repo,number,{sender:erin}));
  await give(h,repo,number,'review');
  const a=await node.next('task.assign');
  await node.request('task.done',{task:a.task,attempt:a.attempt,output:'Read it.\nRAN: bun test\nVERDICT: approve',patch:''});
 }
 await check();
 expect((await h.hub.backlog.report({accounted:true})).accounted!.map(a=>[a.number,a.reason])).toEqual([[11,'ready-to-merge'],[12,'ready-to-merge']]);
 expect(nudged(h)).toEqual([]);
 pass(wait+1000);
 return w;
}
const changed:[string,(w:Awaited<ReturnType<typeof ready>>)=>Promise<unknown>][]=[
 ['held',({h,token})=>h.tool(token,'pr_hold',{repo,number:11,why:'After the release.'})],
 ['merged',({gh,h})=>{
  const i=gh.items.get(repo)!.find(i=>i.number===11)!;i.state='closed';i.pr!.merged=true;
  return h.webhook('pull_request',gh.payload('closed',repo,11,{sender:erin}));
 }],
 ['pushed to',({gh,h})=>{
  gh.items.get(repo)!.find(i=>i.number===11)!.pr!.head='c'.repeat(40);
  return h.webhook('pull_request',gh.payload('synchronize',repo,11,{sender:erin}));
 }],
 ['put under review',({h,node})=>start(h,node,11,'review-again')],
 ['turned into a GitHub draft',({gh,h})=>{
  gh.items.get(repo)!.find(i=>i.number===11)!.pr!.draft=true;
  return h.webhook('pull_request',gh.payload('converted_to_draft',repo,11,{sender:erin}));
 }],
];
for(const [what,f] of changed)test(`a pull request ready to merge that was ${what} while the backlog was read is not asked about; the other is, on the same pass`,async()=>{
 const w=await ready(),{h,during}=w;
 try{
  h.hub.coord.defineRole('review-again','Reads it again.');
  await during(()=>f(w));
  expect(nudged(h)).toEqual([12]);
  expect([questions(h,11).length,questions(h,12).length]).toEqual([0,1]);
 }finally{await h.stop()}
});

test('a pull request ready to merge that nothing changed while the backlog was read is asked about exactly once',async()=>{
 const {h,check,during}=await ready();
 try{
  await during(()=>{});
  await check();await check();
  expect(nudged(h).sort()).toEqual([11,12]);
  expect([questions(h,11).length,questions(h,12).length]).toEqual([1,1]);
 }finally{await h.stop()}
});

test('Kinetic\'s pull request pushed to and then turned into a GitHub draft is still asked about: its old pr_status says nothing of it',async()=>{
 const {gh,h,check,during,pass}=await ready();
 try{
  const pr=gh.items.get(repo)!.find(i=>i.number===11)!.pr!;
  pr.head='c'.repeat(40);await h.webhook('pull_request',gh.payload('synchronize',repo,11,{sender:erin}));
  pr.draft=true;await h.webhook('pull_request',gh.payload('converted_to_draft',repo,11,{sender:erin}));
  await check();
  expect((await h.hub.backlog.report({accounted:true})).accounted!.find(a=>a.number===11)).toMatchObject({reason:'lead-decides'});
  pass(wait+30*60_000);
  await during(()=>{});
  expect(events(h,'hub.nudged').filter(e=>e.number===11)).toMatchObject([{about:'lead-decides'}]);
 }finally{await h.stop()}
});

// An issue's published draft, ready to merge: the issue is accounted for, by its draft's pull request.
async function shipped(){
 const w=await world([3,5],{nudges:{waitMs:wait,mergeWaitMs:wait}}),{gh,h,node,check,pass}=w;
 await give(h,repo,5,'fix');
 const a=await node.next('task.assign');
 await node.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed it.\nSCOPE: fix',patch:'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Project\n+# Project!\n'});
 await shipDraft(h,Number(a.task));
 const number=gh.pulls[0]!.number,headRef=gh.pulls[0]!.head,pr:{head:string,headRef:string,draft?:boolean}={head:gh.refs.get(`${repo} ${headRef}`)!,headRef};
 gh.items.get(repo)!.push({number,title:'Fix #5',labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr});
 const hook=(action:string)=>h.webhook('pull_request',gh.payload(action,repo,number,{sender:erin}));
 await hook('opened');
 const reason=async()=>(await h.hub.backlog.report({accounted:true})).accounted!.find(x=>x.number===5);
 await check();
 expect(await reason()).toMatchObject({reason:'ready-to-merge',ref:number});
 pass(wait+1000);
 return {...w,number,pr,hook,reason};
}
test('an issue whose draft\'s pull request is ready to merge: not asked about when that is held or pushed to while the backlog is read, and asked about once when not',async()=>{
 const {gh,h,token,check,during,pass,number,pr,hook}=await shipped();
 try{
  await during(()=>h.tool(token,'pr_hold',{repo,number,why:'After the release.'}));
  expect(nudged(h)).toEqual([]);
  // Read as held, it waits for its release; then its time starts again.
  await check();
  await h.tool(token,'pr_release',{repo,number,why:'Released.'});
  await check();
  pass(wait+1000);
  await during(()=>{pr.head=gh.push(repo,pr.headRef,{'OTHER.md':'more\n'});return hook('synchronize')});
  expect(nudged(h)).toEqual([]);
  await during(()=>{});await check();
  expect(nudged(h)).toEqual([5]);
  expect(questions(h,5)).toHaveLength(1);
 }finally{await h.stop()}
});

test('the same when its draft is held, or its pull request is turned into a GitHub draft',async()=>{
 for(const f of [
  ({h,token}:Awaited<ReturnType<typeof shipped>>)=>h.tool(token,'draft_hold',{repo,number:5,why:'After the release.'}),
  ({pr,hook}:Awaited<ReturnType<typeof shipped>>)=>{pr.draft=true;return hook('converted_to_draft')},
 ]){
  const w=await shipped(),{h,during}=w;
  try{
   await during(()=>f(w));
   expect(nudged(h)).toEqual([]);
   expect(questions(h,5)).toEqual([]);
  }finally{await h.stop()}
 }
});

test('the same when a person comments on its pull request while the backlog is read: asked about once, on the next pass, with no new wait',async()=>{
 const {gh,h,check,during,number}=await shipped();
 try{
  await during(()=>comment({gh,h},number));
  expect(nudged(h)).toEqual([]);
  await check();await check();
  expect(nudged(h)).toEqual([5]);
  expect(questions(h,5)).toHaveLength(1);
 }finally{await h.stop()}
});

test('an issue whose draft\'s pull request is a GitHub draft, the lead\'s to decide: not asked about when that is closed or marked ready while the backlog is read, and asked about when not',async()=>{
 for(const what of ['closed','ready_for_review',null]){
  const {gh,h,check,during,pass,number,pr,hook,reason}=await shipped();
  try{
   pr.draft=true;await hook('converted_to_draft');
   await check();
   expect(await reason()).toMatchObject({reason:'lead-decides',ref:number});
   pass(wait+1000);
   await during(()=>{
    if(!what)return;
    if(what==='closed')gh.items.get(repo)!.find(i=>i.number===number)!.state='closed';else pr.draft=false;
    return hook(what);
   });
   // The pull request is accounted for as well: its own draft on GitHub.
   expect(nudged(h)).toEqual(what?[]:[5,number]);
  }finally{await h.stop()}
 }
});

for(const [what,f] of [['deactivated',deactivate],['paused',pause]] as const)test(`a project ${what} while the backlog is read: its items are neither told, counted as asked, nor asked about`,async()=>{
 const w=await due(),{h,check,during,turn}=w;
 try{
  const at=h.hub.store.head(),before=turn(3);
  expect(before).toMatchObject({asked:1});
  await during(()=>f(w));
  expect(h.db.get('projects',{full_name:repo},{cols:['active','paused']})).toEqual(what==='paused'?{active:1,paused:1}:{active:0,paused:0});
  await check();
  expect(told(h,at)).toEqual([]);
  expect(turn(3)).toBeNull();
  expect(nudged(h)).toEqual([]);
  expect([questions(h,1),questions(h,2)]).toEqual([[],[]]);
 }finally{await h.stop()}
});

// A deferral by time that ends while a read is held, with the watch's own timer and nothing else to wake it: what was
// read after it was let go. The deadline passes by the hub's clock alone, while the read is held, so that the read
// let go was before it and every read after it is after it, however slow the machine.
async function expiring(before:(w:Awaited<ReturnType<typeof world>>)=>Promise<unknown>){
 const w=await world([1,2],{idle:{delayMs:5}}),{h,decide,pass}=w,b=h.hub.backlog,report=b.report,watch=h.hub.idleWatch;
 let reads=0,last!:ReturnType<typeof report>;
 b.report=(...a)=>{reads++;return last=report(...a)};
 // Until the watch neither checks nor has a check of its own due within a minute: all it does by itself is done.
 const settled=async()=>{for(const end=Date.now()+4000;;await Bun.sleep(5)){const s=watch.pending();if(!s.checking&&s.due-Date.now()>60_000)return;if(Date.now()>end)throw Error('the watch kept checking')}};
 await settled();
 await before(w);
 const end=h.hub.store.now()+5*60_000;
 await decide(2,{decision:'defer',until:[new Date(end).toISOString()]});
 await settled();
 const g=gate(b,'report'),p=w.check();
 await g.reached;
 const at=h.hub.store.head(),held=await last;
 pass(end-h.hub.store.now()+1000);
 expect(h.hub.store.now()).toBeGreaterThan(end);
 reads=0;g.release();await p;
 // That read was before the end, without the deferred item; nothing has read since, and the watch's own check is due
 // at once: what follows is its doing, not a wait.
 expect(held.computed_at).toBeLessThan(end);
 expect(held.entries.map(e=>e.number)).not.toContain(2);
 expect(h.hub.store.head()).toBe(at);
 expect(reads).toBe(0);
 const soon=watch.pending().due-Date.now();
 expect(soon).toBeLessThanOrEqual(5);
 await settled();
 return {...w,at,reads};
}

test('a deferral that ends while the backlog is read: the watch reads it once more by itself and names the item',async()=>{
 const {h,at,reads}=await expiring(async()=>{});
 try{
  const asked=told(h,at).filter(e=>e.ask);
  expect(asked.map(e=>names(e).sort())).toEqual([[1,2]]);
  expect(asked[0].top.find((x:any)=>x.number===2).was).toMatchObject({decision:'defer'});
  // That read, and the one that follows any question; then none.
  expect(reads).toBe(2);
 }finally{await h.stop()}
});

test('a deferral that ended on an item in flight costs one read more, not one after another',async()=>{
 // Deferred while its review runs: the item is in flight, so its deferral stays past and is never taken up.
 let taken:{id:number}|undefined;
 const {h,at,reads}=await expiring(async({h,node})=>{
  const n=h.hub.backlog.decide;
  h.hub.backlog.decide=async(...a)=>{const r=await n(...a);taken=await start(h,node,2,'review');return r};
 });
 try{
  expect(taken).toBeDefined();
  expect(h.db.get('backlog_turn',{repo,number:2,role:'triage'},{cols:['decision']})).toEqual({decision:'defer'});
  expect(told(h,at).filter(e=>names(e).includes(2))).toEqual([]);
  expect(reads).toBe(1);
 }finally{await h.stop()}
});
