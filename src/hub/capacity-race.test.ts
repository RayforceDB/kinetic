import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// What changes while the capacity watch waits (capacity.ts; #203): its read of the backlog, and auto-fill's of
// GitHub. hub.underused names no item taken up or answered meanwhile, as news or as a question, nor counts it as
// asked; the others are told by the same pass, matched to what is free now. Each wait is held at a gate, and the
// passes are run by hand (the watch's own delay is a minute) but where the listener is what is tested. Offline.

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
async function world(issues:number[],o:{agents?:number,idle?:Record<string,number>}={}){
 const gh=fakeGitHub();let ahead=0;
 gh.addRepo(9,{id:100,full_name:repo});
 for(const number of issues)gh.items.get(repo)!.push({number,title:`Crash ${number}`,labels:[],user:erin});
 const h=await startHub({fake:gh,autofill:true,now:()=>Date.now()+ahead,backlog:{refreshMs:0,minMs:0},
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
   await h.tool(token,'item_give',{repo,number:4,role:'triage',why:'After #6.',after:[`${repo}#6`]});
   gh.items.get(repo)!.find(i=>i.number===5)!.state='closed';
   await h.webhook('issues',gh.payload('closed',repo,5,{sender:erin}));
  });
  expect(told(h).map(e=>[names(e),e.takeable_backlog,e.fillable,e.backlog_total,e.ask])).toEqual([[[6],1,1,1,{entries:1,again:0}]]);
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
