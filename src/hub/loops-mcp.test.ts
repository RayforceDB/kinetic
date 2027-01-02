import {expect,test} from 'bun:test';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// The experiment ledger through the hub (loops.ts, mcp.ts; HUB.md, Experiment loops): the lead's tools alone, on real
// internal tasks that agents finish or that are cancelled, and events that no board and no node is sent.

const repo='octo/project';
async function world(){
 const gh=fakeGitHub(),head=gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 const pin='b'.repeat(40);
 gh.commits.set(pin,{...gh.commits.get(head)!,message:'before'});
 const h=await startHub({fake:gh,catalog:true,rules:true,operators:['boss'],idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'lead',Date.now(),'lead'),op=createToken(h.db,'ops',Date.now(),'operator'),advisor=createToken(h.db,'morsel',Date.now(),'advisor');
 const open=(title:string,a:object={})=>h.tool(lead,'task_open',{repo,role:'design',title,instructions:'Measure it.',why:'the loop',ref:pin,...a});
 // One node with one agent: it takes the one open task, reports, and goes.
 async function run(login:string,id:number,output:string){
  const c=await h.connect(h.pairNode({login,id}));
  await c.request('ready',{agents:1,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
  await c.close();
  return a;
 }
 return {h,gh,pin,lead,op,advisor,open,run};
}

test('the lead keeps a loop on real internal tasks; operators and the advisor cannot; no board or node hears of it',async()=>{
 const w=await world(),{h,lead}=w;
 try{
  const loop=(tool:string,a:object={})=>h.tool(lead,tool,{key:'join-speed',...a});
  // Who watches: an operator's board and a node, each subscribed to every topic open to it; an operator's token and the
  // lead's, to all.
  const board=await h.board(h.signIn('boss',5));
  await board.request('subscribe',{topics:['public','rooms','tasks','projects','roles','nodes','items','results','capacity','rules','lead']});
  const watcher=await h.connect(h.pairNode({login:'eve',id:50}));
  await watcher.request('subscribe',{topics:['public','rooms','tasks','projects','roles','nodes','self']});
  const operator=await h.connect(w.op);
  await operator.request('subscribe',{topics:['all']});
  const leadBus=await h.connect(lead);
  await leadBus.request('subscribe',{topics:['all']});

  const hyp=await w.open('Why is the join slow?');
  await loop('loop_register',{round:0,kind:'hypothesis',task:hyp.task,repo,pin:w.pin,max_trials:2,why:'find the slow join'});
  await expect(loop('loop_settle',{round:0,task:hyp.task,outcome:'stated',reason:'early'})).rejects.toThrow('a round settles once its task is done or ended');
  await w.run('alice',7,'PRIVATE: the hash table is rebuilt per row.');
  const stated=await loop('loop_settle',{round:0,task:hyp.task,outcome:'stated',reason:'plausible'});
  expect(stated).toMatchObject({status:'open',next:{register:{round:1,kind:'trial'}}});
  const prior=stated.next.register.prior;
  expect(prior).toMatchObject({task:Number(hyp.task),attempt:1});

  // A trial opened without the hypothesis in its context is refused; given it as context, it registers.
  const bare=await w.open('Try a shared table (no context)');
  await expect(loop('loop_register',{round:1,kind:'trial',task:bare.task,repo,pin:w.pin,prior,why:'try'})).rejects.toThrow('stored context does not carry');
  await h.tool(lead,'task_cancel',{id:bare.task,reason:'opened without context'});
  const trial=await w.open('Try a shared table',{context:[{task:hyp.task}]});
  await loop('loop_register',{round:1,kind:'trial',task:trial.task,repo,pin:w.pin,prior,why:'try the shared table'});
  // The replayed call writes nothing.
  const before=h.db.count('event',{type:'loop.registered'});
  expect(await loop('loop_register',{round:1,kind:'trial',task:trial.task,repo,pin:w.pin,prior,why:'try the shared table'})).toMatchObject({replayed:true});
  expect(h.db.count('event',{type:'loop.registered'})).toBe(before);
  await w.run('bob',8,'PRIVATE: 3x faster on the benchmark.');
  const cand=await loop('loop_settle',{round:1,task:trial.task,outcome:'candidate',reason:'3x faster'});
  expect(cand).toMatchObject({status:'pending_validation',next:{register:{round:2,kind:'validation'}}});

  // A validation cancelled before it ran: visible, counted, and the candidate still waits.
  const v1=await w.open('Validate the shared table',{context:[{task:trial.task}]});
  await loop('loop_register',{round:2,kind:'validation',task:v1.task,repo,pin:w.pin,prior:cand.next.register.prior,why:'independent check'});
  await h.tool(lead,'task_cancel',{id:v1.task,reason:'wrong brief'});
  expect((await loop('loop_get')).rounds[2]).toMatchObject({task_state:'cancelled',ended_unsettled:true,settled:null});
  expect(await loop('loop_settle',{round:2,task:v1.task,reason:'the brief was wrong'})).toMatchObject({status:'pending_validation',totals:{validations:{cancelled:1}}});
  // Another, by another account, confirms: validated, and adopted by nobody.
  const v2=await w.open('Validate the shared table again',{context:[{task:trial.task}]});
  await loop('loop_register',{round:3,kind:'validation',task:v2.task,repo,pin:w.pin,prior:cand.next.register.prior,why:'second check'});
  await w.run('carol',9,'PRIVATE: holds on my machine.');
  const end=await loop('loop_settle',{round:3,task:v2.task,outcome:'confirmed',reason:'holds'});
  expect(end).toMatchObject({status:'validated',terminal:true,adopted:false,
   totals:{reconciled:true,trials:{registered:1,candidate:1,left:1},validations:{registered:2,cancelled:1,confirmed:1}}});
  expect(end.rounds[3].settled).toMatchObject({independent:true,task_state:'done'});
  expect((await h.tool(lead,'loop_list')).loops).toEqual([expect.objectContaining({key:'join-speed',status:'validated',reconciled:true})]);

  // Only the lead: an operator's token has no such tool, the advisor neither.
  for(const t of [w.op,w.advisor]){
   await expect(h.tool(t,'loop_get',{key:'join-speed'})).rejects.toThrow('Unknown tool');
   await expect(h.tool(t,'loop_register',{key:'x',round:0,kind:'hypothesis',task:hyp.task,repo,pin:w.pin,max_trials:1,why:'w'})).rejects.toThrow('Unknown tool');
  }
  // Private events, with no word of any report; neither the board nor the node is sent one.
  const all=h.db.find<{seq:number,type:string,public:number,data:string}>('event',{},{order:'seq'}).filter(e=>e.type.startsWith('loop.'));
  const events=all.filter(e=>e.type!=='loop.round_ended');
  expect(events).toHaveLength(8);
  expect(all.every(e=>e.public===0)).toBe(true);
  expect(JSON.stringify(all)+JSON.stringify(end)).not.toContain('PRIVATE');
  // Each round's task that ended woke the lead once: done (the lead's outcome to give) or cancelled (its own), with how to settle.
  const wakes=all.filter(e=>e.type==='loop.round_ended').map(e=>JSON.parse(e.data));
  expect(wakes.map(d=>[d.round,d.task,d.task_state,d.outcome,d.because])).toEqual([[0,Number(hyp.task),'done',null,'ended'],[1,Number(trial.task),'done',null,'ended'],
   [2,Number(v1.task),'cancelled','cancelled','ended'],[3,Number(v2.task),'done',null,'ended']]);
  expect(wakes[1]).toMatchObject({key:'join-speed',kind:'trial',attempt:1,outcomes:['rejected','inconclusive','correctness_stop','candidate']});
  expect(wakes[1].next).toContain(`loop_settle {key: "join-speed", round: 1, task: ${trial.task}`);
  // The lead's bus hears all twelve; by then the others were sent whatever they were to get of them.
  const loopsOf=(c:any)=>c.seen('event').filter((e:any)=>String(e.type).startsWith('loop.'));
  for(let i=0;i<200&&loopsOf(leadBus).length<12;i++)await Bun.sleep(10);
  expect(loopsOf(leadBus)).toHaveLength(12);
  expect(operator.seen('event').length).toBeGreaterThan(0);
  for(const c of [board,watcher,operator])expect(loopsOf(c)).toEqual([]);
  // The log read through MCP: the lead's has them, an operator's not, and a page of nothing else goes on past them.
  const first=events[0]!.seq-1;
  expect(await h.tool(lead,'events_since',{since:first,types:['loop.registered','loop.settled']})).toHaveLength(8);
  expect(await h.tool(w.op,'events_since',{since:first,types:['loop.registered','loop.settled']})).toEqual([]);
  const opLog=(await h.tool(w.op,'events_since',{since:first,limit:3}));
  expect(opLog).toHaveLength(3);
  expect(opLog.some((e:any)=>e.type.startsWith('loop.'))).toBe(false);
  // And no public read names it.
  const rest=await (await fetch(h.url+'/api/v1/tasks/'+trial.task)).text();
  expect(rest).not.toContain('join-speed');
 }finally{await w.h.stop()}
},30000);

test('task_open with loop: checked before opening, recorded in the same write, replayed without a second task',async()=>{
 const w=await world(),{h,lead}=w;
 try{
  const tasks=()=>h.db.count('task',{});
  const open=(title:string,loop:object,a:object={})=>h.tool(lead,'task_open',{repo,role:'design',title,instructions:'Measure it.',why:'the loop',loop:{key:'cache',pin:w.pin,...loop},...a});
  // Not an operator's: refused, and nothing is opened.
  await expect(h.tool(w.op,'task_open',{repo,role:'design',title:'x',instructions:'Measure it.',loop:{key:'cache',round:0,kind:'hypothesis',pin:w.pin,max_trials:1}})).rejects.toThrow('Only the lead keeps experiment loops');
  await expect(open('Hypothesis',{round:0,kind:'hypothesis',max_trials:1},{ref:'main'})).rejects.toThrow('ref is the loop\'s pin');
  expect(tasks()).toBe(0);
  const hyp=await open('Hypothesis',{round:0,kind:'hypothesis',max_trials:1});
  expect(hyp).toMatchObject({ref:w.pin,loop:{key:'cache',round:0,replayed:false,status:'hypothesis_pending'}});
  // Asked again: the same task, nothing opened, nothing written.
  expect(await open('Hypothesis',{round:0,kind:'hypothesis',max_trials:1})).toEqual({task:hyp.task,replayed:true,loop:expect.objectContaining({replayed:true})});
  expect(tasks()).toBe(1);
  expect(h.db.count('event',{type:'loop.registered'})).toBe(1);
  // While the hypothesis runs, no trial is opened.
  await expect(open('Trial',{round:1,kind:'trial'})).rejects.toThrow('is not settled');
  expect(tasks()).toBe(1);
  await w.run('alice',7,'PRIVATE hypothesis');
  const prior=(await h.tool(lead,'loop_settle',{key:'cache',round:0,task:hyp.task,outcome:'stated',reason:'r'})).next.register.prior;
  // A trial without its prior in context: opened and then refused in the same write, so no task stays.
  await expect(open('Trial',{round:1,kind:'trial',prior})).rejects.toThrow('stored context does not carry');
  expect(tasks()).toBe(1);
  const trial=await open('Trial',{round:1,kind:'trial',prior},{context:[{task:hyp.task}]});
  expect(trial.loop).toMatchObject({round:1,trials:{used:1,max:1,left:0}});
  await w.run('bob',8,'PRIVATE trial');
  const done=await h.tool(lead,'loop_settle',{key:'cache',round:1,task:trial.task,outcome:'inconclusive',reason:'noise'});
  expect(done).toMatchObject({status:'exhausted',totals:{reconciled:true}});
  // The budget is spent: the next trial is refused before any task is opened.
  await expect(open('Trial 2',{round:2,kind:'trial',prior:{task:Number(trial.task),attempt:1,sha256:done.rounds[1].settled.sha256}},{context:[{task:trial.task}]})).rejects.toThrow('exhausted');
  expect(tasks()).toBe(2);
  expect(h.db.find<{data:string}>('event',{type:'loop.registered'},{cols:['data']}).map(e=>JSON.parse(e.data).task)).toEqual([Number(hyp.task),Number(trial.task)]);
 }finally{await w.h.stop()}
},30000);

test('independence as nodes record it: the same GitHub account on another device, or a node paired without GitHub, neither confirms nor refutes',async()=>{
 const w=await world(),{h,lead}=w;
 try{
  const loop=(tool:string,a:object={})=>h.tool(lead,tool,{key:'ids',...a});
  const hyp=await w.open('Hypothesis');
  await loop('loop_register',{round:0,kind:'hypothesis',task:hyp.task,repo,pin:w.pin,max_trials:1,why:'w'});
  await w.run('alice',7,'hypothesis');
  const prior=(await loop('loop_settle',{round:0,task:hyp.task,outcome:'stated',reason:'r'})).next.register.prior;
  const trial=await w.open('Trial',{context:[{task:hyp.task}]});
  await loop('loop_register',{round:1,kind:'trial',task:trial.task,repo,pin:w.pin,prior,why:'w'});
  await w.run('alice',7,'faster');
  const cand=(await loop('loop_settle',{round:1,task:trial.task,outcome:'candidate',reason:'r'})).next.register.prior;
  const validate=async(round:number,login:string|null,id:number|null)=>{
   const v=await w.open(`Validation ${round}`,{context:[{task:trial.task}]});
   await loop('loop_register',{round,kind:'validation',task:v.task,repo,pin:w.pin,prior:cand,why:'w'});
   await w.run(login as string,id as number,'checked');
   return v.task;
  };
  // Another device of the same GitHub account (id 7, renamed): the hub recorded account 7 for both attempts.
  const same=await validate(2,'alice-renamed',7);
  expect(h.db.get('attempt',{task:Number(same),n:1},{cols:['account','login']})).toEqual({account:7,login:'alice-renamed'});
  for(const outcome of ['confirmed','refuted'])await expect(loop('loop_settle',{round:2,task:same,outcome,reason:'r'})).rejects.toThrow('the same GitHub account ran both');
  expect((await loop('loop_settle',{round:2,task:same,outcome:'inconclusive',reason:'same person'})).rounds[2].settled.independent).toBe(false);
  // A node paired without GitHub: no account on record, nothing to compare.
  const unlinked=await validate(3,null,null);
  expect(h.db.get('attempt',{task:Number(unlinked),n:1},{cols:['account','login']})).toEqual({account:null,login:null});
  for(const outcome of ['confirmed','refuted'])await expect(loop('loop_settle',{round:3,task:unlinked,outcome,reason:'r'})).rejects.toThrow('cannot be compared');
  await loop('loop_settle',{round:3,task:unlinked,outcome:'inconclusive',reason:'unknown account'});
  // Another account: it may refute.
  const other=await validate(4,'bob',8);
  expect(await loop('loop_settle',{round:4,task:other,outcome:'refuted',reason:'slower here'})).toMatchObject({status:'refuted',totals:{reconciled:true,validations:{inconclusive:2,refuted:1}}});
 }finally{await w.h.stop()}
},30000);

test('a round whose task ended reaches the lead on its own topics and in lead_actions until settled; an operator gets neither',async()=>{
 const w=await world(),{h,lead}=w;
 try{
  // Subscribed as the lead's program is (lead/src/hub.ts topics), and an operator's token to the same.
  const topics=['rooms','items','results','capacity','projects','lead'];
  const leadBus=await h.connect(lead);await leadBus.request('subscribe',{topics});
  const operator=await h.connect(w.op);await operator.request('subscribe',{topics});
  const hyp=await w.open('Is the cache cold?');
  await h.tool(lead,'loop_register',{key:'cache',round:0,kind:'hypothesis',task:hyp.task,repo,pin:w.pin,max_trials:1,why:'find it'});
  expect((await h.tool(lead,'lead_actions',{})).loops).toEqual([]);
  await w.run('alice',7,'PRIVATE: cold after deploys.');
  const wakesOf=(c:any)=>c.seen('event').filter((e:any)=>e.type==='loop.round_ended');
  for(let i=0;i<200&&!wakesOf(leadBus).length;i++)await Bun.sleep(10);
  expect(wakesOf(leadBus)).toEqual([expect.objectContaining({subject:'loop:cache',data:expect.objectContaining({key:'cache',round:0,task:Number(hyp.task),task_state:'done',outcome:null})})]);
  const pending=(await h.tool(lead,'lead_actions',{})).loops;
  expect(pending).toEqual([expect.objectContaining({key:'cache',round:0,task:Number(hyp.task),told:wakesOf(leadBus)[0].seq})]);
  // The operator: no wake on the bus, no loops in lead_actions, nothing in events_since.
  expect(await h.tool(w.op,'lead_actions',{})).not.toHaveProperty('loops');
  expect(wakesOf(operator)).toEqual([]);
  expect(await h.tool(w.op,'events_since',{since:0,types:['loop.round_ended']})).toEqual([]);
  // Settled: gone from lead_actions, and no second wake.
  await h.tool(lead,'loop_settle',{key:'cache',round:0,task:hyp.task,outcome:'stated',reason:'plausible'});
  expect((await h.tool(lead,'lead_actions',{})).loops).toEqual([]);
  expect(h.db.count('event',{type:'loop.round_ended'})).toBe(1);
 }finally{await w.h.stop()}
},30000);

test('settlement feedback (#547): the lead reads it in loop_get and loop_settle; task_open\'s reply and the next task carry no reason',async()=>{
 const w=await world(),{h,lead}=w;
 try{
  const loop=(tool:string,a:object={})=>h.tool(lead,tool,{key:'fb',...a});
  const hyp=await w.open('Why is the join slow?',{loop:{key:'fb',round:0,kind:'hypothesis',pin:w.pin,max_trials:2}});
  await w.run('alice',7,'The hash table is rebuilt per row.');
  await loop('loop_settle',{round:0,task:hyp.task,outcome:'stated',reason:'plausible'});
  const p0=(await loop('loop_get')).next.register.prior;
  const trial=await w.open('Try a shared table',{context:[{task:hyp.task}],loop:{key:'fb',round:1,kind:'trial',pin:w.pin,prior:p0}});
  expect(JSON.stringify(trial)).not.toContain('plausible');
  expect(trial.loop).not.toHaveProperty('feedback');
  await w.run('bob',8,'Numbers: 10, 13, 7.');
  const settled=await loop('loop_settle',{round:1,task:trial.task,outcome:'inconclusive',reason:'PRIVATE-REASON: noisy'});
  expect(settled.feedback).toMatchObject({latest:{round:1,outcome:'inconclusive',reason:'PRIVATE-REASON: noisy'},latest_is_evidence:true});
  expect(settled.next.register).toEqual({round:2,kind:'trial',prior:{task:Number(trial.task),attempt:1,sha256:expect.any(String)}});
  expect(await loop('loop_get')).toMatchObject({feedback:settled.feedback});
  const next=await w.open('Try again with n=10',{context:[{task:trial.task}],loop:{key:'fb',round:2,kind:'trial',pin:w.pin,prior:settled.next.register.prior}});
  expect(JSON.stringify(next)).not.toContain('PRIVATE-REASON');
  expect(JSON.stringify(await h.tool(lead,'task_get',{id:next.task}))).not.toContain('PRIVATE-REASON');
  expect(JSON.stringify(await h.tool(lead,'loop_list',{}))).not.toContain('PRIVATE-REASON');
  await expect(h.tool(w.op,'loop_get',{key:'fb'})).rejects.toThrow();
  // The guidance: read loop_get after a restart, before going on.
  const tools=(await h.mcp(lead,'tools/list')).result.tools as {name:string,description:string}[];
  expect(tools.find(t=>t.name==='loop_get')!.description).toContain('After a restart or in a new session, read loop_get before you continue a loop');
 }finally{await w.h.stop()}
},30000);
