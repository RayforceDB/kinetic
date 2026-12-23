import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// Auto-merge when the checks turn red between the status check that said ready and auto-merge's own fresh
// read, and green again after (#169): what that read refused on is recorded in order (prs.ts, observed), so
// green is a change that pr.status tells and the pull request is merged, once. Every order of reads is made
// with barriers on the fake GitHub, never with sleeps.

const repo='octo/project',n=40,head='a'.repeat(40),moved='b'.repeat(40);
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));

async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:n,title:'Fix #6',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:'kinetic/task-77',mergeableState:'clean'}});
 // The App's clock, moved to outlive its installation token; what a resumed project's reconciliation waits for.
 const clock={skew:0},app=githubApp({appId:1,privateKey:gh.key,fetch:gh.fetch,now:()=>Date.now()+clock.skew});
 let reconciled=()=>{};
 const log=(e:Record<string,unknown>)=>{if(e.job==='reconcile'&&e.resumed)reconciled()};
 const start=(db?:StartedHub['db'])=>startHub({fake:gh,githubApp:app,log,operators:['boss'],prStatus:{delayMs:0},...db?{db}:{}});
 const w={gh,clock,h:await start(),op:'',
  checks(conclusion:'success'|'failure',at=head){gh.checkRuns.set(at,[{name:'ci',status:'completed',conclusion}])},
  // The next read of a head's check runs, and of its commit statuses, which each status check reads right after them.
  runs:(at=head)=>gh.hold(`GET /repos/${repo}/commits/${at}/check-runs`),
  statuses:(at=head)=>gh.hold(`GET /repos/${repo}/commits/${at}/status`),
  merges:()=>gh.calls.filter(c=>c.startsWith(`PUT /repos/${repo}/pulls/${n}/merge`)).length,
  acted:()=>events(w.h,'action.automerge'),
  told:()=>events(w.h,'pr.status').filter(e=>e.number===n),
  // A status check may start auto-merge, whose read may tell a status that starts it once more.
  async idle(){for(let i=0;i<3;i++){await w.h.hub.prs.idle();await w.h.hub.pipeline.idle()}},
  // What starts a check by itself (a webhook, a hold, a release): that check's read is awaited, then all it led to.
  async causes(change:()=>Promise<unknown>,at=head){
   const read=w.runs(at);
   await change();
   await read.reached;read.release();
   await w.idle();
  },
  green:()=>w.h.webhook('check_suite',gh.payload('completed',repo,n,{check_suite:{head_sha:head,conclusion:'success',app:{slug:'github-actions'},head_branch:'kinetic/task-77',pull_requests:[{number:n,base:{repo:{full_name:repo}}}]}})),
  // prs.check stores ready, and auto-merge's read, started by it, is let go once the checks fail.
  async refused(){
   w.checks('success');
   const first=w.runs(),fresh=w.runs(),check=w.h.hub.prs.check(repo,n);
   await first.reached;first.release();
   expect(await check).not.toBeNull();
   await fresh.reached;
   expect(w.told().at(-1)).toMatchObject({head,ready_to_merge:true});
   w.checks('failure');
   fresh.release();
   await w.idle();
   expect(w.merges()).toBe(0);
  },
  // prs.check stores ready, and auto-merge's read has seen the checks as given but has not finished.
  async reading(seen:'success'|'failure'){
   w.checks('success');
   const first=w.statuses(),runs=w.runs(),fresh=w.runs(),last=w.statuses(),check=w.h.hub.prs.check(repo,n);
   await runs.reached;runs.release();
   await first.reached;first.release();
   await check;
   await fresh.reached;
   w.checks(seen);
   fresh.release();
   await last.reached;
   return last;
  },
  // Merged once at this head, and nothing that follows merges it again.
  async once(at=head){
   expect(w.merges()).toBe(1);
   expect(w.acted()).toEqual([expect.objectContaining({repo,number:n,head:at,method:'squash'})]);
   await w.h.hub.prs.check(repo,n);
   await w.h.hub.pipeline.automerge(repo,n);
   await w.idle();
   expect(w.merges()).toBe(1);
   expect(w.acted()).toHaveLength(1);
  },
  // The nth read from now that starts so; those before it pass.
  nth(call:string,n:number){
   const all=Array.from({length:n},()=>gh.hold(call)),last=all.pop()!;
   for(const x of all)void x.reached.then(x.release);
   return last;
  },
  off:()=>w.h.tool(w.op,'project_set',{repo,automerge:'off'}),
  on:()=>w.h.tool(w.op,'project_set',{repo,automerge:'kinetic'}),
  pause:()=>w.h.tool(w.op,'project_set',{repo,active:false}),
  async resume(){
   const done=new Promise<void>(r=>{reconciled=r});
   await w.h.tool(w.op,'project_set',{repo,active:true});
   await done;
  },
  hold:()=>w.h.tool(w.op,'pr_hold',{repo,number:n,why:'Release freeze.'}),
  release:()=>w.h.tool(w.op,'pr_release',{repo,number:n}),
  // The checks turn red, then green, each seen by a status check.
  async turns(){
   for(const c of ['failure','success'] as const){
    w.checks(c);
    expect(await w.h.hub.prs.check(repo,n)).not.toBeNull();
    await w.idle();
   }
  },
  async restart(){await w.h.stop();w.h=await start(w.h.db);await w.h.hub.start();await w.idle()},
 };
 await w.h.hub.start();
 w.op=createToken(w.h.db,'ops',Date.now(),'operator');
 await w.h.tool(w.op,'project_set',{repo,automerge:'kinetic'});
 return w;
}
const run=(name:string,f:(w:Awaited<ReturnType<typeof world>>)=>Promise<void>)=>test(`auto-merge recovery: ${name}`,async()=>{
 const w=await world();
 try{await f(w)}finally{await w.h.stop()}
});

run('the refusal is recorded and told; the next green check merges, once',async w=>{
 await w.refused();
 expect(w.told()).toHaveLength(2);
 expect(w.told().at(-1)).toMatchObject({head,ready_to_merge:false,added:['checks-failing'],removed:[]});
 w.checks('success');
 expect(await w.h.hub.prs.check(repo,n)).not.toBeNull();
 await w.idle();
 await w.once();
});

run('a success webhook alone merges, once',async w=>{
 await w.refused();
 w.checks('success');
 await w.causes(w.green);
 await w.once();
});

run('the refusal outlives a restart of the hub',async w=>{
 await w.refused();
 await w.restart();
 expect(w.merges()).toBe(0);
 w.checks('success');
 await w.causes(w.green);
 await w.once();
 await w.restart();
 await w.once();
});

run('checks and a webhook at the same time merge once',async w=>{
 await w.refused();
 w.checks('success');
 // The webhook's own check is held reading while the others start.
 const own=w.runs();
 await w.green();
 await own.reached;
 const all=Promise.all([w.h.hub.prs.check(repo,n),w.h.hub.pipeline.automerge(repo,n),w.h.hub.prs.check(repo,n)]);
 own.release();
 await all;
 await w.idle();
 await w.once();
});

run('a red read overtaken by a newer green check merges on the newer one, once',async w=>{
 const read=await w.reading('failure');
 w.checks('success');
 // The newer check finds what is stored, so it tells nothing: only the read in flight can go on.
 expect(await w.h.hub.prs.check(repo,n)).toBeNull();
 read.release();
 await w.idle();
 expect(w.told().filter(e=>e.added.includes('checks-failing'))).toEqual([]);
 await w.once();
});

run('a green read overtaken by a newer red check asks for no merge; green again merges, once',async w=>{
 const read=await w.reading('success');
 w.checks('failure');
 expect(await w.h.hub.prs.check(repo,n)).not.toBeNull();
 read.release();
 await w.idle();
 // Not even a refused request, which would have spent the head's one attempt.
 expect(w.merges()).toBe(0);
 expect(w.acted()).toEqual([]);
 w.checks('success');
 await w.h.hub.prs.check(repo,n);
 await w.idle();
 await w.once();
});

run('a hold placed after the newer check an overtaken read goes by still stops the merge',async w=>{
 const read=await w.reading('failure');
 w.checks('success');
 expect(await w.h.hub.prs.check(repo,n)).toBeNull();
 // The hold's own check has not read yet when auto-merge decides.
 const own=w.runs();
 await w.h.tool(w.op,'pr_hold',{repo,number:n,why:'Release freeze.'});
 await own.reached;
 read.release();
 await w.h.hub.pipeline.idle();
 expect(w.merges()).toBe(0);
 own.release();
 await w.idle();
 expect(w.told().at(-1)).toMatchObject({ready_to_merge:false,added:['held']});
 await w.causes(()=>w.h.tool(w.op,'pr_release',{repo,number:n}));
 await w.once();
});

run('held while red: green does not merge it, its release does, once',async w=>{
 await w.refused();
 await w.causes(()=>w.h.tool(w.op,'pr_hold',{repo,number:n,why:'Release freeze.'}));
 w.checks('success');
 await w.causes(w.green);
 await w.h.hub.pipeline.automerge(repo,n);
 expect(w.told().at(-1)).toMatchObject({ready_to_merge:false,removed:['checks-failing']});
 expect(w.merges()).toBe(0);
 await w.causes(()=>w.h.tool(w.op,'pr_release',{repo,number:n}));
 await w.once();
});

run('checks that stay red never merge, tell nothing more, and leave the hub quiet',async w=>{
 await w.refused();
 for(let i=0;i<3;i++){
  expect(await w.h.hub.prs.check(repo,n)).toBeNull();
  await w.h.hub.pipeline.automerge(repo,n);
 }
 await w.idle();
 expect(w.told()).toHaveLength(2);
 expect(w.merges()).toBe(0);
 // Nothing is retried on a timer: no order depends on this wait, it only gives a retry the time to show.
 const calls=w.gh.calls.length;
 await Bun.sleep(100);
 expect(w.gh.calls.slice(calls)).toEqual([]);
});

run('a head that moved while red is merged at the new head only',async w=>{
 await w.refused();
 w.gh.items.get(repo)!.find(i=>i.number===n)!.pr!.head=moved;
 w.checks('failure',moved);
 await w.causes(()=>w.h.webhook('pull_request',w.gh.payload('synchronize',repo,n)),moved);
 // Green at the old head says nothing about the new one.
 w.checks('success');
 await w.causes(w.green,moved);
 expect(w.merges()).toBe(0);
 w.checks('success',moved);
 await w.h.hub.prs.check(repo,n);
 await w.idle();
 await w.once(moved);
});

run('a merge GitHub refuses is asked once per head, however often the checks turn',async w=>{
 await w.refused();
 w.gh.limits.fail={call:`PUT /repos/${repo}/pulls/${n}/merge`,status:405,times:1};
 for(const c of ['success','failure','success'] as const){
  w.checks(c);
  await w.h.hub.prs.check(repo,n);
  await w.idle();
 }
 expect(w.told().at(-1)).toMatchObject({ready_to_merge:true});
 expect(w.merges()).toBe(1);
 expect(w.acted()).toEqual([expect.objectContaining({head,error:expect.any(String)})]);
});

run('a status auto-merge\'s own read tells does not merge twice',async w=>{
 // Nothing stored yet: the read itself tells ready, which starts auto-merge again.
 w.checks('success');
 await Promise.all([w.h.hub.pipeline.automerge(repo,n),w.h.hub.pipeline.automerge(repo,n)]);
 await w.idle();
 expect(w.told()[0]).toMatchObject({was:null,ready_to_merge:true});
 await w.once();
});

run('turned off while red, green merges nothing',async w=>{
 await w.refused();
 await w.h.tool(w.op,'project_set',{repo,automerge:'off'});
 w.checks('success');
 await w.causes(w.green);
 expect(w.told().at(-1)).toMatchObject({ready_to_merge:true});
 expect(w.merges()).toBe(0);
});

// What people decide while auto-merge waits for GitHub counts until its merge request is sent (#174): the setting,
// the project's pause, a hold. A stop before that spends no attempt, and switching back on merges nothing by itself.
const project=`GET /repos/${repo}`,pull=`${project}/pulls/${n}`,commit=`${project}/commits/${head}`,put=`PUT /repos/${repo}/pulls/${n}/merge`;
type World=Awaited<ReturnType<typeof world>>;
type Barrier=ReturnType<World['nth']>;
// The checks are green: a status check says ready and starts auto-merge, which reads the status again and then
// passes the final gate. Waits until auto-merge is at the barrier, having read the pull request so often.
async function starts(w:World,barrier:Barrier,pulls:number){
 w.checks('success');
 expect(await w.h.hub.prs.check(repo,n)).not.toBeNull();
 await barrier.reached;
 expect(w.gh.calls.filter(c=>c===pull)).toHaveLength(pulls);
 expect(w.merges()).toBe(0);
 return barrier;
}
// Where auto-merge can wait before its merge request. A call matches by how it starts, so the nth counts those of the
// status check before it, and a pull request's reviews or a commit's checks with their own path.
const statusRead:Record<string,(w:World)=>Promise<Barrier>>=Object.fromEntries(([
 ['pull request',pull,3],['check runs',commit+'/check-runs',2],['statuses',commit+'/status',2],['branch',project+'/branches/main',2],
 ['reviews',pull+'/reviews',2],['review decision','POST /graphql',2],['head commit',commit,6],['comments',project+`/issues/${n}/comments`,2],
] as const).map(([name,call,nth])=>[`the status read (${name})`,(w:World)=>starts(w,w.nth(call,nth),2)]));
const atGate=async(w:World,call:string,nth:number,pulls=3)=>{
 const barrier=await starts(w,w.nth(call,nth),pulls);
 expect(w.gh.calls.at(-1)).toStartWith(call);
 return barrier;
};
const finalGate:Record<string,(w:World)=>Promise<Barrier>>={
 'the final gate (pull request)':w=>atGate(w,pull,5),
 async 'the final gate (repository)'(w){
  const before=await atGate(w,pull,5),barrier=w.nth(project,1);
  before.release();
  await barrier.reached;
  expect(w.gh.calls.at(-1)).toBe(project);
  return barrier;
 },
 'the final gate (check runs)':w=>atGate(w,commit+'/check-runs',3),
 'the final gate (statuses)':w=>atGate(w,commit+'/status',3),
 'the final gate (branch)':w=>atGate(w,project+'/branches/main',3),
 // The pull request once more, for its base (#236): each status read has it and its reviews, the gate has it alone.
 'the final gate (base)':w=>atGate(w,pull,6,4),
};
// The installation token runs out as the gate ends, so one is fetched for the merge request. The clock is then
// past what the hub keeps a new one for: every later request fetches its own.
const tokenFetch:Record<string,(w:World)=>Promise<Barrier>>={
 async 'the token fetch'(w){
  const last=await finalGate['the final gate (base)']!(w),barrier=w.nth('POST /app/installations/9/access_tokens',1);
  w.clock.skew=58*60_000;
  last.release();
  await barrier.reached;
  return barrier;
 },
};
const waits={...statusRead,...finalGate,...tokenFetch};
const stops={
 off:{stop:(w:World)=>w.off(),undo:(w:World)=>w.on()},
 pause:{stop:(w:World)=>w.pause(),undo:(w:World)=>w.resume()},
};

for(const [where,reach] of Object.entries(waits)){
 for(const [what,{stop,undo}] of Object.entries(stops)){
  run(`${what} during ${where} stops it; undone, it waits for the next red to green, then merges once`,async w=>{
   const barrier=await reach(w);
   await stop(w);
   barrier.release();
   await w.idle();
   expect(w.merges()).toBe(0);
   expect(w.acted()).toEqual([]);
   await undo(w);
   await w.idle();
   // Still ready, and seen so again: no change, so nothing starts.
   expect(await w.h.hub.prs.check(repo,n)).toBeNull();
   await w.idle();
   expect(w.merges()).toBe(0);
   await w.turns();
   await w.once();
  });
  run(`${what} and back during ${where} merges once`,async w=>{
   const barrier=await reach(w);
   await stop(w);
   await undo(w);
   barrier.release();
   await w.idle();
   await w.once();
  });
 }
 run(`a hold during ${where} stops it; its release, a change to ready, merges once`,async w=>{
  // The hold's own check has not read yet when auto-merge decides; without a token it waits for the same one.
  const barrier=await reach(w),own=w.runs();
  await w.hold();
  if(where in tokenFetch)barrier.release();
  await own.reached;
  barrier.release();
  await w.h.hub.pipeline.idle();
  expect(w.merges()).toBe(0);
  expect(w.acted()).toEqual([]);
  own.release();
  await w.idle();
  expect(w.told().at(-1)).toMatchObject({ready_to_merge:false,added:['held']});
  await w.causes(w.release);
  await w.once();
 });
}

for(const [what,{stop,undo}] of Object.entries(stops)){
 // The final gate's checks are red, which only a merge still wanted may report.
 run(`a gate refusal after ${what} spends no attempt`,async w=>{
  const barrier=await finalGate['the final gate (check runs)']!(w);
  await stop(w);
  w.checks('failure');
  barrier.release();
  await w.idle();
  expect(w.merges()).toBe(0);
  expect(w.acted()).toEqual([]);
  await undo(w);
  await w.turns();
  await w.once();
 });

 run(`a token that cannot be fetched after ${what} spends no attempt`,async w=>{
  const barrier=await waits['the token fetch']!(w);
  await stop(w);
  w.gh.limits.fail={call:'POST /app/installations/9/access_tokens',status:500,times:1};
  barrier.release();
  await w.idle();
  expect(w.acted()).toEqual([]);
  await undo(w);
  await w.turns();
  await w.once();
 });

 // Asked is asked: the request is let go only once it was switched off, and what GitHub answers is recorded.
 const asking=async(w:World)=>{
  const barrier=w.nth(put,1);
  w.checks('success');
  expect(await w.h.hub.prs.check(repo,n)).not.toBeNull();
  await barrier.reached;
  await stop(w);
  return barrier;
 };
 run(`${what} once GitHub was asked: its merge is recorded`,async w=>{
  (await asking(w)).release();
  await w.idle();
  await w.once();
 });

 run(`${what} once GitHub was asked: its refusal is recorded and never retried`,async w=>{
  const barrier=await asking(w);
  w.gh.limits.fail={call:put,status:405,times:1};
  barrier.release();
  await w.idle();
  const refused=[expect.objectContaining({head,error:expect.stringContaining('was not merged')})];
  expect(w.acted()).toEqual(refused);
  await undo(w);
  await w.turns();
  expect(w.merges()).toBe(1);
  expect(w.acted()).toEqual(refused);
 });
}

// Errors nobody stopped are reported as before, and spend the head's attempt.
for(const [what,between] of [['still on',async()=>{}],['off and on again',async(w:World)=>{await w.off();await w.on()}]] as const){
 run(`a gate refusal while ${what} is recorded, once`,async w=>{
  const barrier=await finalGate['the final gate (check runs)']!(w);
  await between(w);
  w.checks('failure');
  barrier.release();
  await w.idle();
  const refused=[expect.objectContaining({head,error:expect.stringContaining('checks failing: ci')})];
  expect(w.acted()).toEqual(refused);
  await w.turns();
  expect(w.merges()).toBe(0);
  expect(w.acted()).toEqual(refused);
 });

 run(`a token that cannot be fetched while ${what} is recorded, once`,async w=>{
  const barrier=await waits['the token fetch']!(w);
  await between(w);
  w.gh.limits.fail={call:'POST /app/installations/9/access_tokens',status:500,times:1};
  barrier.release();
  await w.idle();
  expect(w.merges()).toBe(0);
  expect(w.acted()).toEqual([expect.objectContaining({head,error:expect.stringContaining('Could not reach GitHub')})]);
 });
}

// The base auto-merge read the status for is the one it merges into (#236): GitHub's merge request cannot name one.
const at=(w:World,number:number)=>w.gh.items.get(repo)!.find(i=>i.number===number)!;
const lower=(w:World)=>{w.gh.items.get(repo)!.push({number:7,title:'Groundwork',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:'7'.repeat(40),headRef:'kinetic/task-7',mergeableState:'clean'}})};
const mergeLower=async(w:World)=>{at(w,7).state='closed';at(w,7).pr!.merged=true;await w.h.webhook('pull_request',w.gh.payload('closed',repo,7));await settled(w)};
const settled=async(w:World)=>{for(let i=0;i<3;i++){await Bun.sleep(5);await w.idle()}};
const retarget=async(w:World,base:string)=>{const from=at(w,n).pr!.base??'main';at(w,n).pr!.base=base;await w.causes(()=>w.h.webhook('pull_request',w.gh.payload('edited',repo,n,{changes:{base:{ref:{from}}}})))};
const notes=(w:World)=>events(w.h,'room.message').filter(e=>e.for&&/did not merge this pull request/.test(e.text));

for(const [where,reach] of Object.entries(finalGate))
 run(`a base changed to a merged kinetic/task-N branch during ${where} is not merged into; retargeted, it merges once`,async w=>{
  lower(w);
  await mergeLower(w);
  const barrier=await reach(w);
  at(w,n).pr!.base='kinetic/task-7';
  barrier.release();
  await w.idle();
  expect(w.merges()).toBe(0);
  expect(w.acted()).toEqual([]);
  expect(notes(w)).toEqual([expect.objectContaining({mentions:['lead'],text:expect.stringContaining('its target changed from main to kinetic/task-7')})]);
  // Its webhook records the blocker; back on main it is ready, and the head's one attempt is still there.
  await retarget(w,'kinetic/task-7');
  expect(w.told().at(-1)).toMatchObject({ready_to_merge:false,added:['dependency']});
  expect(w.merges()).toBe(0);
  await retarget(w,'main');
  await w.once();
 });

run('a base that cannot be read again right before the merge spends no attempt',async w=>{
 const barrier=await finalGate['the final gate (base)']!(w);
 w.gh.limits.fail={call:pull,status:502,times:1};
 barrier.release();
 await w.idle();
 expect(w.merges()).toBe(0);
 expect(w.acted()).toEqual([]);
 expect(notes(w)).toEqual([expect.objectContaining({text:expect.stringContaining('could not check that its target is still main')})]);
 await w.turns();
 await w.once();
});

run('stacked on a kinetic/task-N branch: its merge and later webhooks merge nothing into it; retargeted, it merges once',async w=>{
 lower(w);
 at(w,n).pr!.base='kinetic/task-7';
 w.checks('success');
 await w.h.hub.prs.check(repo,n);
 await mergeLower(w);
 await w.causes(w.green);
 await w.h.hub.pipeline.automerge(repo,n);
 expect(w.told()).toEqual([expect.objectContaining({ready_to_merge:false,added:['dependency']})]);
 expect(w.merges()).toBe(0);
 expect(w.acted()).toEqual([]);
 await retarget(w,'main');
 await w.once();
});

for(const [what,status] of [['no answer',502],['a malformed one',200]] as const)
 run(`${what} to the lookup of an ordinary base merges nothing; the next read that has one merges, once`,async w=>{
  at(w,n).pr!.base='develop';
  w.checks('success');
  const fails=(times:number)=>{w.gh.limits.fail={call:`GET /repos/${repo}/pulls?head=`,status,times}};
  fails(3);
  await w.h.hub.prs.check(repo,n);
  await w.causes(w.green);
  await w.h.hub.pipeline.automerge(repo,n);
  expect(w.told()).toEqual([expect.objectContaining({ready_to_merge:false,added:['dependency']})]);
  expect(w.merges()).toBe(0);
  expect(w.acted()).toEqual([]);
  await w.causes(w.green);
  await w.once();
 });

// Named, not stacked: the merge of the prerequisite is all it waits for.
const waiting=async(w:World)=>{
 lower(w);
 at(w,n).body='Depends on #7';
 w.checks('success');
 await w.h.hub.prs.check(repo,n);
 expect(w.told().at(-1)).toMatchObject({ready_to_merge:false,added:['dependency']});
};
run('the merge of a prerequisite merges a ready dependent, once, however often its webhook comes',async w=>{
 await waiting(w);
 await mergeLower(w);
 expect(w.told()).toHaveLength(2);
 await mergeLower(w);
 await w.once();
});

// Named past the five that are checked (#241): unchecked, the sixth blocks, and an edit down to five merges, once.
run('a sixth named prerequisite, not checked, merges nothing; the description edited to five merged ones merges, once',async w=>{
 const named=(to:number)=>`Depends on ${Array.from({length:to-20},(_,i)=>`#${21+i}`).join(', ')}`;
 for(let k=21;k<=26;k++)w.gh.items.get(repo)!.push({number:k,title:`Prerequisite ${k}`,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:String(k%10).repeat(40),headRef:`kinetic/task-${k}`,mergeableState:'clean'},...k<26?{state:'closed'}:{}});
 for(let k=21;k<26;k++)at(w,k).pr!.merged=true;
 at(w,n).body=named(26);
 w.checks('success');
 await w.h.hub.prs.check(repo,n);
 await w.idle();
 expect(w.told()).toEqual([expect.objectContaining({ready_to_merge:false,blockers:[expect.objectContaining({kind:'dependency',detail:expect.stringContaining('include #26')})]})]);
 await w.h.hub.pipeline.automerge(repo,n);
 await w.causes(w.green);
 expect(w.merges()).toBe(0);
 expect(w.acted()).toEqual([]);
 at(w,n).body=named(25);
 await w.causes(()=>w.h.webhook('pull_request',w.gh.payload('edited',repo,n,{changes:{body:{from:named(26)}}})));
 expect(w.told().at(-1)).toMatchObject({ready_to_merge:true,removed:['dependency']});
 await w.once();
});

run('a held dependent stays held after its prerequisite merges; its release merges it, once',async w=>{
 await waiting(w);
 await w.causes(w.hold);
 await mergeLower(w);
 expect(w.told().at(-1)).toMatchObject({ready_to_merge:false,removed:['dependency'],blockers:[expect.objectContaining({kind:'held'})]});
 await w.h.hub.pipeline.automerge(repo,n);
 expect(w.merges()).toBe(0);
 expect(w.acted()).toEqual([]);
 await w.causes(w.release);
 await w.once();
});
