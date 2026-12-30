import {test,expect} from 'bun:test';
import {checkoutRetryMs,maxFailures} from './coordinator';
import {startHub,type BusClient,type StartedHub} from './testing';

// A node that could not check a task out (task.fail stage checkout, #380) is not given that task again for checkoutRetryMs:
// no tight loop spends every attempt in one failing moment. Its other work, and other nodes, go on at once; capacity says
// the same as the pump; the deadline is kept, and a wakeup at it hands the task out with no other event.

const repo='octo/project',T0=1_700_000_000_000;
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
// Long enough for the bus to have handed out whatever it would.
const settle=()=>Bun.sleep(60);

// A hub on a fake clock, whose wakeups run only when the test says (fire): the latest one armed and not cancelled.
async function clocked(db?:StartedHub['db'],now=T0){
 const clock={now};
 const wakes:{ms:number,fn:()=>void,done:boolean}[]=[];
 const h=await startHub({now:()=>clock.now,after:(ms,fn)=>{const w={ms,fn,done:false};wakes.push(w);return ()=>{w.done=true}},...db?{db}:{}});
 h.hub.coord.defineRole('fix','You fix issues.');
 const armed=()=>wakes.filter(w=>!w.done);
 const fire=()=>{const w=armed().at(-1);if(!w)throw Error('no wakeup armed');w.done=true;w.fn()};
 const open=(number:number,project=repo)=>h.hub.coord.open({repo:project,kind:'issue',number,ref:'a'.repeat(40),base:'main',role:'fix',title:`Fix ${number}`,authorId:42}).id;
 return {h,clock,wakes,armed,fire,open};
}
const fail=(c:BusClient,a:{task:string,attempt:number},stage?:string,reason='could not clone octo/project: fatal: unable to access')=>
 c.request('task.fail',{task:a.task,attempt:a.attempt,reason,...stage?{stage}:{}});

test('a checkout failure keeps the task off that node for 30 s, while its free slot takes other work; capacity says why, and the wakeup gives it back once',async()=>{
 const {h,clock,armed,fire,open}=await clocked();
 try{
  const A=h.pairNode({login:'alice',id:501});
  const a=await h.connect(A);
  await a.request('ready',{agents:2,projects:'all'});
  const id=open(1);
  const first=await a.next('task.assign');
  expect(first).toMatchObject({task:String(id),attempt:1});
  await fail(a,first,'checkout');
  // Nothing comes back at once, nor on the pump's other triggers: ready again, a new task, a reprioritization.
  await settle();
  await a.request('ready',{agents:2,projects:'all'});
  await settle();
  expect(a.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.pump()).toEqual([]);
  // Unrelated work takes a free slot of the same node at once.
  const other=open(2);
  expect(await a.next('task.assign')).toMatchObject({task:String(other),attempt:1});
  expect(h.hub.coord.task(id)).toMatchObject({state:'open',failures:1});
  // The deadline: on the attempt (task_get), in the released event, and in capacity, which agrees with the pump.
  const until30=T0+checkoutRetryMs;
  expect(events(h,'task.released').at(-1)).toMatchObject({attempt:1,reason:'failed',stage:'checkout',retry_at:until30});
  const op=h.token('brain');
  expect((await h.tool(op,'task_get',{id:String(id),journal:false})).attempts).toMatchObject([{n:1,node:A.pin,outcome:'failed',retry_at:until30}]);
  const r=h.hub.capacity.report();
  expect(r).toMatchObject({free:1,idle:true,queue:{open:1,takeable:0,checkout_retries:[{task:id,node:A.pin,retry_at:until30}]},deficit:{filled:0}});
  expect(r.queue.notes.join('\n')).toContain(`(task ${id}) waits after a checkout failure`);
  expect(r.queue.notes.join('\n')).toContain(new Date(until30).toISOString());
  // One wakeup, at the deadline.
  expect(armed().map(w=>w.ms)).toEqual([checkoutRetryMs]);
  // A millisecond early: still nothing, and the wakeup is armed again for what is left.
  clock.now=until30-1;
  fire();
  await settle();
  expect(a.seen('task.assign')).toEqual([]);
  expect(armed().map(w=>w.ms)).toEqual([1]);
  // At the deadline, with no other event: the task goes back to the node, once.
  clock.now=until30;
  fire();
  expect(await a.next('task.assign')).toMatchObject({task:String(id),attempt:2});
  expect(h.hub.capacity.report().queue).toMatchObject({open:0,checkout_retries:[]});
  // A late copy of the first failure is a duplicate: nothing more is given out, and no wakeup is armed.
  await fail(a,first,'checkout');
  await a.request('ready',{agents:2,projects:'all'});
  await settle();
  expect(a.seen('task.assign')).toEqual([]);
  expect(armed()).toEqual([]);
  expect(h.hub.coord.task(id)).toMatchObject({state:'assigned',attempts:2,failures:1});
  // The checkout works now: the agent's result ends it.
  await a.request('task.done',{task:String(id),attempt:2,output:'ok',patch:''});
  await settle();
  expect(h.hub.coord.task(id)!.state).toBe('done');
  expect(a.seen('task.assign')).toEqual([]);
 }finally{await h.stop()}
});

test('another node takes the task at once after a checkout failure, of another account or of the same one',async()=>{
 for(const same of [false,true]){
  const {h,clock,armed}=await clocked();
  try{
   const A=h.pairNode({login:'alice',id:501}),B=same?h.pairNode({login:'alice',id:501}):h.pairNode({login:'bob',id:502});
   const a=await h.connect(A);
   await a.request('ready',{agents:1,projects:'all'});
   const id=h.hub.coord.open({repo,kind:'issue',number:1,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix 1',authorId:42}).id;
   const first=await a.next('task.assign');
   const b=await h.connect(B);
   await b.request('ready',{agents:1,projects:'all'});
   await fail(a,first,'checkout');
   expect(await b.next('task.assign')).toMatchObject({task:String(id),attempt:2});
   // Taken elsewhere: no wakeup stays armed for it, and A's deadline passing gives A nothing.
   await settle();
   expect(armed()).toEqual([]);
   clock.now+=checkoutRetryMs;
   await a.request('ready',{agents:1,projects:'all'});
   await settle();
   expect(a.seen('task.assign')).toEqual([]);
   expect(h.hub.coord.task(id)).toMatchObject({state:'assigned',attempts:2});
  }finally{await h.stop()}
 }
});

test('checkout failures at 0, 30 and 60 s on the only node end the task at three failures, with no fourth assignment',async()=>{
 const {h,clock,armed,fire,open}=await clocked();
 try{
  const A=h.pairNode({login:'alice',id:501});
  const a=await h.connect(A);
  await a.request('ready',{agents:1,projects:'all'});
  const id=open(1);
  for(let n=1;n<=maxFailures;n++){
   const got=await a.next('task.assign');
   expect(got).toMatchObject({task:String(id),attempt:n});
   expect(clock.now).toBe(T0+(n-1)*checkoutRetryMs);
   await fail(a,got,'checkout');
   await settle();
   expect(a.seen('task.assign')).toEqual([]);
   if(n<maxFailures){clock.now+=checkoutRetryMs;fire()}
  }
  expect(h.hub.coord.task(id)).toMatchObject({state:'abandoned',failures:3,attempts:3});
  expect(events(h,'task.abandoned')).toEqual([expect.objectContaining({failures:3,detail:expect.any(String)})]);
  // The last failure set no deadline, and nothing is armed or given out later.
  expect(h.db.find<{n:number,retry_at:number|null}>('attempt',{task:id},{order:'n',cols:['n','retry_at']})).toEqual([{n:1,retry_at:T0+checkoutRetryMs},{n:2,retry_at:T0+2*checkoutRetryMs},{n:3,retry_at:null}]);
  expect(armed()).toEqual([]);
  clock.now+=10*checkoutRetryMs;
  await a.request('ready',{agents:1,projects:'all'});
  await settle();
  expect(a.seen('task.assign')).toEqual([]);
 }finally{await h.stop()}
});

test('the deadline survives a hub restart without starting again; the wakeup is armed at start from it alone',async()=>{
 const first=await clocked();
 const A=first.h.pairNode({login:'alice',id:501});
 let id=0;
 try{
  const a=await first.h.connect(A);
  await a.request('ready',{agents:1,projects:'all'});
  id=first.open(1);
  await fail(a,await a.next('task.assign'),'checkout');
  await until(()=>first.h.hub.coord.task(id)!.state==='open');
 }finally{await first.h.stop()}
 // 20 s later the hub starts again on the same database: 10 s are left, and the wakeup is armed for them before any node is back.
 const {h,clock,armed,fire}=await clocked(first.h.db,T0+20_000);
 try{
  expect(armed().map(w=>w.ms)).toEqual([10_000]);
  const a=await h.connect(A);
  await a.request('ready',{agents:1,projects:'all'});
  await settle();
  expect(a.seen('task.assign')).toEqual([]);
  expect(h.hub.capacity.report().queue).toMatchObject({takeable:0,checkout_retries:[{task:id,repo,number:1,node:A.pin,retry_at:T0+checkoutRetryMs}]});
  clock.now=T0+checkoutRetryMs;
  fire();
  expect(await a.next('task.assign')).toMatchObject({task:String(id),attempt:2});
 }finally{await h.stop()}
});

test('a failure without the checkout stage is given out again at once, as before, whatever its text or stage says',async()=>{
 for(const stage of [undefined,'clone','Checkout']){
  const {h,armed,open}=await clocked();
  try{
   const A=h.pairNode({login:'alice',id:501});
   const a=await h.connect(A);
   await a.request('ready',{agents:1,projects:'all'});
   const id=open(1);
   await fail(a,await a.next('task.assign'),stage);
   expect(await a.next('task.assign')).toMatchObject({task:String(id),attempt:2});
   expect(h.db.get<{retry_at:number|null}>('attempt',{task:id,n:1},{cols:['retry_at']})!.retry_at).toBeNull();
   expect(events(h,'task.released')[0]).not.toHaveProperty('retry_at');
   expect(armed()).toEqual([]);
  }finally{await h.stop()}
 }
});

test('cancelling a waiting task disarms its wakeup, and reopening it drops the old deadline',async()=>{
 const {h,armed,fire,open}=await clocked();
 try{
  const A=h.pairNode({login:'alice',id:501});
  const a=await h.connect(A);
  await a.request('ready',{agents:1,projects:'all'});
  const id=open(1);
  await fail(a,await a.next('task.assign'),'checkout');
  await until(()=>armed().length===1);
  h.hub.coord.cancel(id,'not needed');
  await until(()=>armed().length===0);
  expect(()=>fire()).toThrow('no wakeup armed');
  await settle();
  expect(a.seen('task.assign')).toEqual([]);
  // Reopened, it starts again with no failures and no wait: the node takes it at once.
  h.hub.coord.reopen(id);
  expect(await a.next('task.assign')).toMatchObject({task:String(id),attempt:2});
  expect(h.db.get<{retry_at:number|null}>('attempt',{task:id,n:1},{cols:['retry_at']})!.retry_at).toBeNull();
 }finally{await h.stop()}
});

test('the clock passing the deadline while a pump runs keeps the wakeup: it hands the task out with no other event',async()=>{
 const {h,clock,armed,fire,open}=await clocked();
 try{
  const A=h.pairNode({login:'alice',id:501});
  const a=await h.connect(A);
  await a.request('ready',{agents:1,projects:'all'});
  const id=open(1);
  await fail(a,await a.next('task.assign'),'checkout');
  await until(()=>armed().length===1);
  const until30=T0+checkoutRetryMs;
  // A ready a millisecond early starts a pass that keeps the task back; the clock reaches the deadline before the wakeup is armed again.
  const pump=h.hub.coord.pump;
  let crossed=0;
  h.hub.coord.pump=()=>{const out=pump();if(clock.now===until30-1){clock.now=until30;crossed++}return out};
  try{
   clock.now=until30-1;
   await a.request('ready',{agents:1,projects:'all'});
   await until(()=>crossed===1);
   await settle();
  }finally{h.hub.coord.pump=pump}
  expect(a.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.task(id)).toMatchObject({state:'open'});
  // The wakeup is still armed, and firing it (nothing else) gives the task back once.
  expect(armed().length).toBe(1);
  fire();
  expect(await a.next('task.assign')).toMatchObject({task:String(id),attempt:2});
  await settle();
  expect(a.seen('task.assign')).toEqual([]);
  expect(armed()).toEqual([]);
 }finally{await h.stop()}
});

test('a handoff to an agent on the node that waits after a checkout failure goes to the queue; to another node it goes at once',async()=>{
 for(const toWaiting of [true,false]){
  const {h,armed}=await clocked();
  try{
   const A=h.pairNode({login:'alice',id:501}),B=h.pairNode({login:'bob',id:502}),C=h.pairNode({login:'carol',id:503});
   const a=await h.connect(A);
   await a.request('ready',{agents:2,projects:'all'});
   const one=h.hub.coord.open({repo,kind:'issue',number:1,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix 1',authorId:42}).id;
   const first=await a.next('task.assign');
   const two=h.hub.coord.open({repo,kind:'issue',number:2,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix 2',authorId:42}).id;
   expect(await a.next('task.assign')).toMatchObject({task:String(two)});
   // C runs a third task, with a slot left: the eligible target of the control. No clock moves: A waits throughout.
   const c=await h.connect(C);
   await c.request('ready',{agents:2,projects:'all'});
   const three=h.hub.coord.open({repo,kind:'issue',number:3,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix 3',authorId:42}).id;
   expect(await c.next('task.assign')).toMatchObject({task:String(three)});
   const b=await h.connect(B);
   await b.request('ready',{agents:1,projects:'all'});
   await settle();
   // A cannot check task one out: B, the least busy, takes it at once.
   await fail(a,first,'checkout');
   const got=await b.next('task.assign') as {task:string,attempt:number,mcp:{token:string}};
   expect(got).toMatchObject({task:String(one),attempt:2});
   const to=toWaiting?`agent:${two}`:`agent:${three}`;
   expect(await h.tool(got.mcp.token,'task_handoff',{to,note:'Yours.'})).toEqual({to:toWaiting?'queue':to});
   await settle();
   expect(a.seen('task.assign')).toEqual([]);
   // Either way C, free and eligible, takes it (from the queue when A was asked); A, still waiting, does not.
   expect(await c.next('task.assign')).toMatchObject({task:String(one),attempt:3});
   expect(events(h,'task.handoff').at(-1)).toMatchObject(toWaiting?{to:'queue',asked:to}:{to});
   expect(h.db.get<{node:string}>('attempt',{task:one,n:3},{cols:['node']})!.node).toBe(C.pin);
   expect(armed().length).toBeLessThanOrEqual(1);
  }finally{await h.stop()}
 }
});

test('cross-project checkout failures pause all slots, then one real checkout restores them before the model ends',async()=>{
 const {h,clock,armed,fire,open}=await clocked();
 try{
  const a=await h.connect(h.pairNode({login:'alice',id:501}));
  await a.request('ready',{agents:6,projects:'all'});
  for(let i=1;i<=5;i++)open(i,i===3?'octo/other':repo);
  const jobs=[];
  for(let i=0;i<5;i++)jobs.push(await a.next('task.assign'));
  await Promise.all(jobs.slice(0,3).map(j=>fail(a,j,'checkout')));
  open(6);
  await settle();
  expect(h.hub.capacity.report().free).toBe(0);
  expect(a.seen('task.assign')).toEqual([]);
  clock.now+=119999;
  await fail(a,jobs[3],'checkout');
  await fail(a,jobs[0],'checkout');
  fire();
  await settle();
  expect(armed().map(w=>w.ms)).toEqual([1]);
  expect(h.hub.coord.pump()).toEqual([]);
  clock.now++;
  expect(h.hub.capacity.report().free).toBe(1);
  fire();
  const probe=await a.next('task.assign');
  await Promise.all([1,2].map(()=>a.request('ready',{agents:6,projects:'all'})));
  expect(a.seen('task.assign')).toEqual([]);
  expect(h.hub.capacity.report().free).toBe(0);
  const confirm=(j:{task:string,attempt:number})=>a.request('task.checked_out',{task:j.task,attempt:j.attempt});
  await a.request('task.done',{task:jobs[4].task,attempt:jobs[4].attempt,output:'late',patch:''});
  await confirm(jobs[4]);
  expect(h.hub.capacity.report().free).toBe(0);
  await confirm(probe);
  await confirm(probe);
  await until(()=>a.seen('task.assign').length===3);
  await fail(a,probe);
  await fail(a,jobs[4],'checkout');
  await settle();
  expect(h.hub.capacity.report().free).toBe(2);
 }finally{await h.stop()}
});

async function paused(){
 const f=await clocked(),A=f.h.pairNode({login:'alice',id:501});
 const a=await f.h.connect(A);
 await a.request('ready',{agents:4,projects:'all'});
 for(let i=1;i<=3;i++){
  f.open(i,i===3?'octo/other':repo);
  await fail(a,await a.next('task.assign'),'checkout');
 }
 expect(f.h.hub.capacity.report().free).toBe(0);
 return {...f,A,a};
}

test('restart keeps the deadline, a failed recovery pauses again, and a lost recovery frees just one slot',async()=>{
 const first=await paused();
 await first.h.stop();
 const {h,clock,fire,armed}=await clocked(first.h.db,T0+90_000);
 try{
  expect(armed().map(w=>w.ms)).toEqual([30_000]);
  const a=await h.connect(first.A);
  await a.request('ready',{agents:4,projects:'all'});
  clock.now+=30_000;
  fire();
  const probe=await a.next('task.assign');
  expect(probe.confirm_checkout).toBe(true);
  await fail(a,probe,'checkout');
  clock.now+=119999;
  await fail(a,probe,'checkout');
  expect(h.hub.capacity.report().free).toBe(0);
  expect(h.hub.coord.nextRetry()).toBe(clock.now+1);
  clock.now++;
  fire();
  const lost=await a.next('task.assign');
  expect(lost.confirm_checkout).toBe(true);
  expect(h.hub.capacity.report().free).toBe(0);
  h.hub.coord.restart();
  await a.request('ready',{agents:4,projects:'all'});
  const replacement=await a.next('task.assign');
  expect(replacement.confirm_checkout).toBe(true);
  await a.request('task.checked_out',{task:lost.task,attempt:lost.attempt});
  await fail(a,lost,'checkout');
  expect(h.db.count('attempt',{outcome:null})).toBe(1);
  expect(h.hub.coord.task(Number(lost.task))!.failures).toBe(lost.attempt-1);
  expect(a.seen('task.assign')).toEqual([]);
  expect(armed()).toEqual([]);
 }finally{await h.stop()}
});

test('a healthy peer takes the queue, expiry without work waits quietly and a manual hold still wins',async()=>{
 const {h,a,A,clock,fire,armed,open}=await paused();
 try{
  const b=await h.connect(h.pairNode({login:'bob',id:502}));
  await b.request('ready',{agents:4,projects:'all'});
  for(let i=0;i<3;i++)await b.next('task.assign');
  expect(h.hub.capacity.report().free).toBe(1);
  await settle();
  expect(armed().map(w=>w.ms)).toEqual([120000]);
  clock.now+=120000;
  fire();
  await settle();
  expect(armed()).toEqual([]);
  expect(a.seen('task.assign')).toEqual([]);
  expect(h.hub.capacity.report().free).toBe(2);
  h.hub.coord.hold(A.pin,true,{login:'boss'});
  open(4);open(5);
  await b.next('task.assign');
  await settle();
  expect(h.hub.capacity.report().free).toBe(0);
  expect(a.seen('task.assign')).toEqual([]);
  h.hub.coord.hold(A.pin,false,{login:'boss'});
  expect(await a.next('task.assign')).toMatchObject({confirm_checkout:true,number:5});
 }finally{await h.stop()}
});

test('only distinct recent tasks across projects count, including the final failure',async()=>{
 const {h,open,clock}=await clocked();
 try{
  const a=await h.connect(h.pairNode({login:'alice',id:501}));
  await a.request('ready',{agents:5,projects:'all'});
  const old=open(1,'octo/other');
  await fail(a,await a.next('task.assign'),'checkout');
  h.hub.coord.cancel(old,'done');
  clock.now+=900001;
  for(let i=2;i<=4;i++){
   open(i);
   const job=await a.next('task.assign');
   await fail(a,job,'checkout');
   await fail(a,job,'checkout');
  }
  expect(h.hub.capacity.report().free).toBe(5);
  const last=open(5,'octo/other');
  for(let i=0;i<2;i++){
   await fail(a,await a.next('task.assign'));
   expect(h.hub.capacity.report().free).toBe(4);
  }
  await fail(a,await a.next('task.assign'),'checkout');
  expect(h.hub.coord.task(last)).toMatchObject({state:'abandoned',failures:3});
  expect(h.hub.capacity.report().free).toBe(0);
 }finally{await h.stop()}
});

test('a direct handoff to a busy agent on a cooling node falls back to the queue',async()=>{
 const {h,open}=await clocked();
 try{
  const a=await h.connect(h.pairNode({login:'alice',id:501}));
  await a.request('ready',{agents:4,projects:'all'});
  const target=open(1);
  await a.next('task.assign');
  for(let i=2;i<=4;i++){
   open(i,i===4?'octo/other':repo);
   await fail(a,await a.next('task.assign'),'checkout');
  }
  open(5,'octo/new');
  const b=await h.connect(h.pairNode({login:'bob',id:502}));
  await b.request('ready',{agents:1,projects:['octo/new']});
  const fresh=await b.next('task.assign');
  expect(await h.tool(fresh.mcp.token,'task_handoff',{to:'agent:'+target,note:'Yours.'})).toEqual({to:'queue'});
  expect(a.seen('task.assign')).toEqual([]);
 }finally{await h.stop()}
});

test('two tasks across projects still need a third distinct failure; a live result confirms an older node',async()=>{
 const {h,open,clock,fire}=await clocked();
 try{
  const a=await h.connect(h.pairNode({login:'alice',id:501}));
  await a.request('ready',{agents:3,projects:'all'});
  open(1);
  await fail(a,await a.next('task.assign'),'checkout');
  clock.now+=checkoutRetryMs;
  fire();
  await fail(a,await a.next('task.assign'),'checkout');
  open(2,'octo/other');
  const second=await a.next('task.assign');
  await fail(a,second,'checkout');
  await fail(a,second,'checkout');
  expect(h.hub.capacity.report().free).toBe(3);
  open(3);
  await fail(a,await a.next('task.assign'),'checkout');
  expect(h.hub.capacity.report().free).toBe(0);
  clock.now+=120000;
  fire();
  const probe=await a.next('task.assign');
  expect(h.hub.capacity.report().free).toBe(0);
  await a.request('task.done',{task:probe.task,attempt:probe.attempt,output:'ok',patch:''});
  await until(()=>a.seen('task.assign').length===2);
  expect(h.hub.capacity.report().free).toBe(1);
 }finally{await h.stop()}
});

test('at checkout recovery expiry a failed account waits for a busy peer and can still take an eligible handoff',async()=>{
 const {h,open,clock}=await clocked();
 try{
  const A=h.pairNode({login:'alice',id:501}),a=await h.connect(A);
  await a.request('ready',{agents:3,projects:'all'});
  const to='agent:'+open(1);
  await a.next('task.assign');
  open(2);
  const first=await a.next('task.assign');
  const b=await h.connect(h.pairNode({login:'bob',id:502}));
  await b.request('ready',{agents:2,projects:[repo]});
  await fail(a,first);
  const retry=await b.next('task.assign');
  expect(retry.task).toBe(first.task);
  h.db.insert('checkout_recovery',{pin:A.pin,generation:1,deadline:T0+120000});
  open(3);
  const eligible=await b.next('task.assign');
  const c=await h.connect(h.pairNode({login:'carol',id:503}));
  await c.request('ready',{agents:1,projects:'all'});
  open(4,'octo/other');
  await c.next('task.assign');
  clock.now+=120000;
  expect(await h.tool(retry.mcp.token,'task_handoff',{to,note:'Yours.'})).toEqual({to:'queue'});
  await settle();
  expect(h.hub.capacity.report().queue.takeable).toBe(0);
  expect(h.hub.coord.checkoutStatus(A.pin).limit).toBe(1);
  expect(await h.tool(eligible.mcp.token,'task_handoff',{to,note:'Yours.'})).toEqual({to});
  expect(await a.next('task.assign')).toMatchObject({task:eligible.task,confirm_checkout:true});
  expect(h.hub.coord.checkoutStatus(A.pin).limit).toBe(0);
 }finally{await h.stop()}
});

test('capacity explains checkout recovery after task delays expire',async()=>{
 const {h,clock,a,fire}=await paused();
 try{
  clock.now+=119999;
  const node=()=>h.hub.capacity.report().nodes[0];
  expect(node()).toMatchObject({free:0,checkout:{state:'cooldown',deadline:T0+120000}});
  clock.now++;
  expect(node()).toMatchObject({free:1,checkout:{state:'ready'}});
  fire();
  const probe=await a.next('task.assign');
  expect(node()).toMatchObject({free:0,checkout:{state:'checking'}});
  await a.request('task.checked_out',{task:probe.task,attempt:probe.attempt});
  expect(node()).not.toHaveProperty('checkout');
 }finally{await h.stop()}
});

test('at checkout recovery expiry a handoff needs room on the agent that runs the model',async()=>{
 const {h,open}=await clocked();
 try{
  const A=h.pairNode({login:'alice',id:501}),a=await h.connect(A);
  await a.request('ready',{agents:2,projects:'all',agents_detail:[{name:'claude',state:'ready',tiers:['strong'],running:1,max:1}]});
  const to='agent:'+open(1);
  await a.next('task.assign');
  h.db.insert('checkout_recovery',{pin:A.pin,generation:1,deadline:T0});
  const b=await h.connect(h.pairNode({login:'bob',id:502}));
  await b.request('ready',{agents:1,projects:'all',agents_detail:[{name:'claude',state:'ready',tiers:['strong'],running:0}]});
  await h.tool(h.token('brain'),'role_define',{name:'strongfix',prompt:'Fix it.',model:'strong'});
  h.hub.coord.open({repo,kind:'issue',number:2,ref:'a'.repeat(40),base:'main',role:'strongfix',title:'Fix 2',authorId:42});
  const job=await b.next('task.assign');
  expect(await h.tool(job.mcp.token,'task_handoff',{to,note:'Yours.'})).toEqual({to:'queue'});
  expect(h.hub.coord.checkoutStatus(A.pin).limit).toBe(1);
 }finally{await h.stop()}
});

test('at checkout recovery expiry a paused project keeps its top-level task queued but a live subtask can take the slot',async()=>{
 const {h,open,clock}=await clocked();
 try{
  const A=h.pairNode({login:'alice',id:501}),a=await h.connect(A);
  await a.request('ready',{agents:4,projects:'all'});
  const to='agent:'+open(1);
  const parent=await a.next('task.assign');
  for(let i=2;i<=4;i++){
   const id=open(i,i===4?'octo/other':repo);
   await fail(a,await a.next('task.assign'),'checkout');
   h.hub.coord.cancel(id,'done');
  }
  const b=await h.connect(h.pairNode({login:'bob',id:502}));
  await b.request('ready',{agents:2,projects:'all'});
  const id=open(5);
  const top=await b.next('task.assign');
  await h.tool(parent.mcp.token,'task_spawn',{role:'fix',title:'Part',prompt:'Check it.'});
  const child=await b.next('task.assign');
  h.db.insert('projects',{full_name:repo,installation_id:1,active:1,synced_at:T0,paused:1});
  clock.now+=120000;
  const node=()=>h.hub.capacity.report().nodes.find(n=>n.pin===A.pin);
  expect(node()).toMatchObject({free:1,checkout:{state:'ready',deadline:clock.now}});
  expect(await h.tool(top.mcp.token,'task_handoff',{to,note:'Yours.'})).toEqual({to:'queue'});
  await settle();
  expect(h.hub.coord.task(id)?.state).toBe('open');
  expect(h.hub.capacity.report()).toMatchObject({paused:[repo],queue:{takeable:0}});
  expect(node()).toMatchObject({free:1,checkout:{state:'ready'}});
  expect(await h.tool(child.mcp.token,'task_handoff',{to,note:'Yours.'})).toEqual({to});
  expect(await a.next('task.assign')).toMatchObject({task:child.task,confirm_checkout:true});
  expect(node()).toMatchObject({free:0,checkout:{state:'checking'}});
 }finally{await h.stop()}
});
