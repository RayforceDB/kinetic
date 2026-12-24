import {test,expect} from 'bun:test';
import {createToken,revokeToken} from './tokens';
import {askAgainMs} from './turns';
import {gt} from './rdb';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// The lead's turn (turns.ts, capacity.ts; HUB.md, The lead's turn). Offline: a fake GitHub, a lead on the bus.

const repo='octo/project',erin={id:5,login:'erin'},A='a'.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>JSON.parse(e.data));
const asks=(h:StartedHub)=>events(h,'hub.underused').filter(e=>e.ask);
async function until(f:()=>boolean,ms=4000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}}
const numbers=(e:any)=>e.top.map((x:any)=>x.number);

// A clock the test moves, so that a week passes at once; timers stay real.
async function world(idle:Record<string,number>={},o:{lead?:boolean,now?:()=>number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 let ahead=0;
 const h=await startHub({fake:gh,autofill:true,now:()=>(o.now??Date.now)()+ahead,backlog:{refreshMs:0,minMs:0},idle:{delayMs:5,quietMs:0,lowMs:0,askMs:0,minuteMs:1000,leadWaitMs:60_000,graceMs:60_000,...idle}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 const token=createToken(h.db,'morsel',Date.now(),'lead');
 const lead=o.lead===false?null:await h.connect(token);
 await lead?.request('subscribe',{topics:['capacity','rooms']});
 const issue=(number:number,title:string)=>gh.items.get(repo)!.push({number,title,labels:[],user:erin});
 const decide=(...decisions:Record<string,unknown>[])=>h.tool(token,'backlog_decide',{decisions:decisions.map(d=>({repo,...d}))});
 return {gh,h,token,lead,issue,decide,pass:(ms:number)=>{ahead+=ms},check:()=>h.hub.store.write(emit=>emit('project.looked',repo,{},false))};
}
async function node(h:StartedHub,agents:number){const c=await h.connect(h.pairNode({login:'alice',id:7}));await c.request('ready',{agents,projects:'all'});return c}
async function finish(c:BusClient,output:string){const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});return a}

test('with a lead there, the hub asks it for all that free agents could take at once, and gives nothing itself',async()=>{
 const {h,issue}=await world();
 try{
  issue(1,'First crash');issue(2,'Second crash');
  await h.hub.start();await node(h,3);
  await until(()=>asks(h).length===1);
  expect(asks(h)[0]).toMatchObject({free:3,ask:{entries:2,again:0}});
  expect(asks(h)[0].top.map((e:any)=>[e.number,e.next_role,e.not_autofilled])).toEqual([[1,'triage','lead-first'],[2,'triage','lead-first']]);
  expect(asks(h)[0].top[0].detail).toMatch(/^the hub gives it itself after \d{4}-\d\d-\d\dT\d\d:\d\dZ if the lead has not answered$/);
  expect(events(h,'action.autofill')).toEqual([]);
  expect(h.db.count('task')).toBe(0);
 }finally{await h.stop()}
});

test('an entry without an answer is asked again by itself, further and further apart, until each is answered',async()=>{
 expect([1,2,3,4,5,9].map(n=>askAgainMs(n,1))).toEqual([10,20,40,60,60,60]);
 const {h,issue,decide,token}=await world({minuteMs:10});
 try{
  issue(1,'First crash');issue(2,'Second crash');issue(3,'Third crash');
  await h.hub.start();const c=await node(h,9);
  // Nothing happens in between: the question comes back all the same.
  await until(()=>asks(h).length===3);
  expect(asks(h).map(e=>e.ask)).toEqual([{entries:3,again:0},{entries:3,again:3},{entries:3,again:3}]);
  // One given, one skipped, one deferred: nothing is left to ask.
  await h.tool(token,'item_give',{repo,number:1,role:'triage',why:'Asked by erin.'});
  const said=await decide({number:2,decision:'skip',why:'A duplicate of #1 by its trace.'},{number:3,decision:'defer',until:['#1'],why:'The same file; after #1.'});
  expect(said.decisions).toEqual([{repo,number:2,next_role:'triage',decision:'skip'},{repo,number:3,next_role:'triage',decision:'defer',until:[`${repo}#1`]}]);
  expect(events(h,'backlog.decided').map(e=>[e.number,e.decision,e.until,e.by])).toEqual([[2,'skip',undefined,{token:'morsel',scope:'lead'}],[3,'defer',[`${repo}#1`],{token:'morsel',scope:'lead'}]]);
  const n=asks(h).length;
  await Bun.sleep(900);
  expect(asks(h).length).toBeLessThanOrEqual(n);
  const b=await h.tool(token,'backlog',{});
  expect(b).toMatchObject({total:0,excluded:{in_flight:1,decided:2}});
  expect(b.decided.map((d:any)=>[d.number,d.decision,d.until,d.why,d.by]).sort()).toEqual([[2,'skip',[],'A duplicate of #1 by its trace.','morsel'],[3,'defer',[`${repo}#1`],'The same file; after #1.','morsel']]);
  expect(events(h,'action.autofill')).toEqual([]);
  // The work on #1 ends: #3 comes back as a new question, with what was decided.
  await finish(c,'Cannot reproduce.');
  await until(()=>asks(h).some(e=>numbers(e).includes(3)&&e.top.find((x:any)=>x.number===3).was));
  const back=asks(h).find(e=>e.top.some((x:any)=>x.number===3&&x.was));
  expect(back.ask).toMatchObject({again:0});
  expect(back.top.find((x:any)=>x.number===3).was).toMatchObject({decision:'defer',until:[`${repo}#1`],why:'The same file; after #1.',by:'morsel'});
  expect(numbers(back)).not.toContain(2);
  // No draft was published there: no reassessment of the deferral (#152, lead_actions deferred-overlap).
  expect((await h.hub.actions.list()).filter(x=>x.reason==='deferred-overlap')).toEqual([]);
  expect(events(h,'hub.actionable').filter(e=>e.reason==='deferred-overlap')).toEqual([]);
 }finally{await h.stop()}
});

test('a deferral ends when what it names closes, at its time, or after a week; a skip on an issue only by a person\'s word',async()=>{
 const {gh,h,issue,decide,token,pass}=await world();
 try{
  for(const n of [1,2,3,4,5])issue(n,`Crash ${n}`);
  await h.hub.start();
  const open=async()=>(await h.tool(token,'backlog',{})).entries.map((e:any)=>e.number);
  const at=new Date(Date.now()+2*3_600_000).toISOString();
  const r=await decide({number:1,decision:'defer',until:['#5'],why:'After #5.'},{number:2,decision:'defer',until:[at],why:'After the release tonight.'},{number:3,decision:'skip',why:'Works as documented.'},{number:4,decision:'defer',until:[`${repo}#5`],why:'After #5 too.'});
  expect(r.decisions.every((d:any)=>!d.error)).toBe(true);
  expect(await open()).toEqual([5]);
  pass(2*3_600_000+1000);
  expect(await open()).toEqual([2,5]);
  // #5 closes.
  gh.items.get(repo)!.find(i=>i.number===5)!.state='closed';
  await h.webhook('issues',gh.payload('closed',repo,5,{sender:erin}));
  expect(await open()).toEqual([1,2,4]);
  // Deferred until an item that never closes: back after a week.
  await decide({number:1,decision:'defer',until:['#4'],why:'After #4.'});
  pass(6*86_400_000);expect(await open()).not.toContain(1);
  pass(86_400_000+1000);expect(await open()).toContain(1);
  // A person speaks on the skipped one.
  expect(await open()).not.toContain(3);
  h.hub.store.write(emit=>emit('room.message','#octo/project/3',{from:{kind:'person',login:'erin'},kind:'message',text:'It is not documented.',mentions:[]},true));
  expect(await open()).toContain(3);
 }finally{await h.stop()}
});

test('an answer that decides nothing is refused with why, and the others of the same call stand',async()=>{
 const {gh,h,issue,decide,token}=await world();
 try{
  issue(1,'Crash');issue(2,'Other crash');
  gh.items.get(repo)!.push({number:9,title:'Done',labels:[],user:erin,state:'closed'});
  await h.hub.start();
  await h.webhook('issues',gh.payload('closed',repo,9,{sender:erin}));
  const later=new Date(Date.now()+30*86_400_000).toISOString();
  const r=await decide({number:1,decision:'defer',why:'Not now.'},{number:1,decision:'defer',until:['#1'],why:'x'},{number:1,decision:'defer',until:['#9'],why:'x'},{number:1,decision:'defer',until:['later'],why:'x'},
   {number:1,decision:'defer',until:[later],why:'x'},{number:1,decision:'skip',until:['#2'],why:'x'},{number:1,decision:'give',why:'x'},{number:7,decision:'skip',why:'x'},{number:2,decision:'skip',why:'Not ours.'});
  expect(r.decisions.map((d:any)=>d.error?.slice(0,28).trim()??d.decision)).toEqual(['defer needs until: the items','an entry cannot wait for its','octo/project#9 is closed alr','until takes items (#12, owne','a time is at most seven days','skip takes no until: it ends','decision is defer or skip; t','not in the backlog: it is in','skip']);
  expect((await h.tool(token,'backlog',{})).entries.map((e:any)=>e.number)).toEqual([1]);
  await expect(h.tool(token,'backlog_decide',{decisions:[]})).rejects.toThrow('1 to 30');
 }finally{await h.stop()}
});

test('the lead stays silent: after its wait the hub gives the routine entries, and those only the lead may give do not hold their slots',async()=>{
 const start=Date.now();
 const {h,issue,pass}=await world({leadWaitMs:400},{now:()=>start});
 try{
  // Ten issues of people whose triage gave PATHS but no ACCEPT come first and are the lead's; one agent is free.
  for(let n=10;n<20;n++){
   issue(n,`Crash ${n}`);
   h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'triage',title:'t',state:'done',created_at:1000,ended_at:1000,output:'PATHS: src/x.ts'});
  }
  issue(50,'Crash');
  await h.hub.start();await node(h,1);
  await until(()=>asks(h).length===1);
  // One question about all of them, though one slot is free.
  expect(asks(h)[0]).toMatchObject({free:1,ask:{entries:11}});
  expect(asks(h)[0].top[0].not_autofilled).toBe('no-accept');
  pass(399);
  await h.hub.idleWatch.check();
  expect(events(h,'action.autofill')).toEqual([]);
  pass(1);
  // Only the watcher scheduled at 399 ms should wake the hub at the deadline.
  await until(()=>events(h,'action.autofill').length===1);
  expect(events(h,'action.autofill')[0]).toMatchObject({number:50,role:'triage'});
 }finally{await h.stop()}
});

test('without a lead the hub does not wait: no lead token, or one whose lead has been gone past its grace',async()=>{
 const {h,issue,token,lead}=await world({graceMs:250});
 try{
  issue(1,'Crash');
  await h.hub.start();const c=await node(h,2);
  await until(()=>asks(h).length===1);
  expect(events(h,'action.autofill')).toEqual([]);
  // It drops off the bus: a reconnect would be no reason to take its work, so not at once.
  lead!.close();
  await Bun.sleep(60);
  expect(events(h,'action.autofill')).toEqual([]);
  await until(()=>events(h,'action.autofill').length===1);
  await finish(c,'Cannot reproduce.');
  revokeToken(h.db,'morsel');
 }finally{await h.stop()}
 const none=await world({},{lead:false});
 try{
  revokeToken(none.h.db,'morsel');
  none.issue(1,'Crash');
  await none.h.hub.start();await node(none.h,1);
  await until(()=>events(none.h,'action.autofill').length===1);
  expect(asks(none.h)).toEqual([]);
 }finally{await none.h.stop()}
});

const person=(h:StartedHub,n:number,text:string)=>h.hub.store.write(emit=>emit('room.message',`#octo/project/${n}`,{from:{kind:'person',login:'erin'},kind:'message',text,mentions:[]},true));

test('on a hub where nothing else happens: a deferral ends at its time, a person\'s word in the room is heard, and a lead that comes back is asked',async()=>{
 // The hub's clock stands still until the deferral is over: however long the machine stalls, its time comes only when told.
 let still:number|null=Date.now();
 const {gh,h,issue,decide,token,lead,pass}=await world({graceMs:60},{now:()=>still??Date.now()});
 try{
  issue(1,'Crash');
  await h.hub.start();h.hub.projects.autofill(repo,false);await node(h,1);
  await until(()=>asks(h).length===1);
  await decide({number:1,decision:'defer',until:[new Date(still+400).toISOString()],why:'In a moment.'});
  // The watch's next check by itself, once it set the timer for the deferral's end (its others are 10 s and more away).
  const armed=()=>{const {due,checking}=h.hub.idleWatch.pending(),ms=due-Date.now();return !checking&&ms>100&&ms<=400?due:0};
  let due=0;
  await until(()=>(due=armed())>0);
  const heard=h.hub.store.head();
  // That timer fires before the time has come by the hub's clock: it looks, does not ask, and sets the timer again.
  await until(()=>armed()>due);
  expect(asks(h).length).toBe(1);
  // The time comes, and nothing else: the timer alone wakes the hub.
  pass(400);
  await until(()=>asks(h).length===2,2000);
  expect(h.db.find<{type:string}>('event',{seq:gt(heard)},{order:'seq',cols:['type']}).map(e=>e.type)).toEqual(['hub.underused']);
  still=null;
  expect(asks(h)[1].top[0].was).toMatchObject({decision:'defer',why:'In a moment.'});
  await decide({number:1,decision:'skip',why:'As documented.'});
  await Bun.sleep(100);expect(asks(h).length).toBe(2);
  person(h,1,'It is not documented.');
  await until(()=>asks(h).length===3,2000);
  // Away past its grace: nobody is asked; back: asked at once, about what came meanwhile too.
  await lead!.close();
  await Bun.sleep(200);
  issue(2,'Other crash');
  await h.webhook('issues',gh.payload('opened',repo,2,{sender:erin}));
  await Bun.sleep(200);expect(asks(h).length).toBe(3);
  const again=await h.connect(token);await again.request('subscribe',{topics:['capacity','rooms']});
  await until(()=>asks(h).length===4,2000);
  expect(numbers(asks(h)[3]).sort()).toEqual([1,2]);
 }finally{await h.stop()}
});

test('a decision made while the hub reads the backlog stands',async()=>{
 const other='octo/zeta';
 const {gh,h,issue,decide,token}=await world();
 try{
  gh.addRepo(9,{id:101,full_name:other});
  issue(1,'Crash');gh.items.get(other)!.push({number:5,title:'Elsewhere',labels:[],user:erin});
  await h.hub.start();await node(h,2);
  await until(()=>asks(h).length>=1);
  // Read by hand as the watcher does: the list first, the decision, then what it does with the list.
  const b=h.hub.store,l=(await import('./backlog')).backlog(b,h.hub.coord),read=await l.list();
  await decide({number:1,decision:'skip',why:'Not ours.'});
  const e=read.entries.find(e=>e.number===1);
  const one=e??{repo,number:1,next_role:'triage',since:0};
  expect(l.turns.waiting([one as any]).size).toBe(0);
  expect((await h.tool(token,'backlog',{})).excluded.decided).toBe(1);
 }finally{await h.stop()}
});

test('a person asked first: an untouched issue can be asked about, and their answer gives the lead its time again before the hub acts',async()=>{
 // The hub's clock stands still but for pass: however long the machine stalls, the lead's time is over only when told.
 const start=Date.now();
 const {h,issue,token,pass}=await world({leadWaitMs:500},{now:()=>start});
 try{
  issue(1,'Crash');
  await h.hub.start();await node(h,1);
  await until(()=>asks(h).length===1);
  const q=await h.tool(token,'ask',{room:'#octo/project/1',who:'erin',text:'Is this still wanted?'});
  expect(q.room).toBe('#octo/project/1');
  // Longer than the lead's time: the question to erin still waits.
  pass(900);
  await until(()=>!h.hub.idleWatch.pending().checking);
  await h.hub.idleWatch.check();
  expect(events(h,'action.autofill')).toEqual([]);
  expect((await h.tool(token,'backlog',{})).excluded.asked).toBe(1);
  h.hub.store.write(emit=>emit('room.message','#octo/project/1',{from:{kind:'person',login:'erin'},kind:'answer',reply_to:q.question,text:'No, leave it as it is.',mentions:[]},true));
  await until(()=>asks(h).length===2);
  expect(asks(h)[1].ask).toEqual({entries:1,again:0});
  // The watch's next check by itself, once it set the timer for the end of the lead's new time (its others are 10 s and more away).
  const armed=()=>{const {due,checking}=h.hub.idleWatch.pending(),ms=due-Date.now();return !checking&&ms>100&&ms<=500?due:0};
  let due=0;
  await until(()=>(due=armed())>0);
  // That timer fires just before the time is over by the hub's clock: it looks, gives nothing, and sets the timer again.
  pass(499);
  await until(()=>{const p=h.hub.idleWatch.pending();return !p.checking&&Number.isFinite(p.due)&&p.due>due});
  expect(events(h,'action.autofill')).toEqual([]);
  // The time is over, and nothing else happens: the timer alone wakes the hub.
  pass(1);
  await until(()=>events(h,'action.autofill').length===1);
  expect(events(h,'action.autofill')[0]).toMatchObject({number:1,role:'triage'});
  expect(asks(h).length).toBe(2);
 }finally{await h.stop()}
});

test('agents that were gone for long: the entry is a question again, not the hub\'s to give at once',async()=>{
 const {h,issue}=await world({leadWaitMs:600,minuteMs:20});
 try{
  issue(1,'Crash');
  await h.hub.start();const c=await node(h,1);
  await until(()=>asks(h).length===1);
  await c.request('ready',{agents:0,projects:'all'});
  await Bun.sleep(900);
  const n=asks(h).length;
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>asks(h).length>n,2000);
  expect(events(h,'action.autofill')).toEqual([]);
 }finally{await h.stop()}
});

test('deferred until an item given right after: the end of that work brings it back; a skip outlives a month',async()=>{
 const {h,issue,decide,token,pass}=await world();
 try{
  for(const n of [1,2,3])issue(n,`Crash ${n}`);
  await h.hub.start();
  await decide({number:2,decision:'defer',until:['#1'],why:'After #1.'},{number:3,decision:'skip',why:'Not ours.'});
  const open=async()=>(await h.tool(token,'backlog',{})).entries.map((e:any)=>e.number);
  expect(await open()).toEqual([1]);
  const c=await node(h,1);
  await h.tool(token,'item_give',{repo,number:1,role:'triage',why:'First.'});
  expect(await open()).toEqual([]);
  await finish(c,'Cannot reproduce.');
  expect(await open()).toEqual([2]);
  pass(40*86_400_000);
  h.hub.store.write(emit=>emit('project.looked',repo,{},false));
  await Bun.sleep(200);
  expect(await open()).not.toContain(3);
 }finally{await h.stop()}
});

test('finishing Kinetic\'s own pull requests waits for no lead; what comes next does',async()=>{
 const {gh,h,issue,token}=await world();
 try{
  issue(1,'Crash');
  gh.items.get(repo)!.push({number:20,title:'Follow-up',labels:[],user:{id:77,login:'kinetic-hub[bot]'},pr:{head:'2'.repeat(40),headRef:'kinetic/task-900',mergeable:false}});
  await h.hub.start();await node(h,3);
  await until(()=>events(h,'action.autofill').length===1&&asks(h).length>=1);
  expect(events(h,'action.autofill')[0]).toMatchObject({number:20,role:'fix',step:'round'});
  expect(asks(h).every(e=>numbers(e).join()==='1')).toBe(true);
  expect((await h.tool(token,'backlog',{})).entries.map((e:any)=>e.number)).toEqual([1]);
 }finally{await h.stop()}
});
