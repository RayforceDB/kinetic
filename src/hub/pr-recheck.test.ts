import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';
import type {Later} from './prs';

// GitHub's own transient block (an unexplained BLOCKED, a merge state not worked out, REST and GraphQL disagreeing) may clear
// with no webhook to say so (#235): an event-driven check that ends with only that standing has one follow-up check, recheckMs
// later, which grants none. The hub's timers are the test's own: a check runs when the test fires it, never after a sleep.

const repo='octo/project',n=40,head='a'.repeat(40),moved='b'.repeat(40),pull=`GET /repos/${repo}/pulls/${n}`,put=`PUT /repos/${repo}/pulls/${n}/merge`;
const delayMs=3000,recheckMs=60_000;
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));

async function world(o:{state?:string}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:n,title:'Fix #6',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:'kinetic/task-77',mergeableState:'blocked'}});
 gh.checkRuns.set(head,[{name:'ci',status:'in_progress',conclusion:null}]);
 // Every timer the hub's pull request status arms, in order; one cancelled or run is never run again.
 const timers:{run:()=>void,ms:number,cancelled:boolean,ran:boolean}[]=[];
 const later:Later=(run,ms)=>{const t={run,ms,cancelled:false,ran:false};timers.push(t);return {cancel(){t.cancelled=true}}};
 const start=(db?:StartedHub['db'])=>startHub({fake:gh,operators:['boss'],prStatus:{delayMs,recheckMs,later},...db?{db}:{}});
 const w={gh,timers,h:await start(),op:'',since:0,
  pending:(ms?:number)=>timers.filter(t=>!t.cancelled&&!t.ran&&(ms===undefined||t.ms===ms)).length,
  // A status check may start auto-merge, whose read may tell a status that starts it once more.
  async idle(){for(let i=0;i<3;i++){await w.h.hub.prs.idle();await w.h.hub.pipeline.idle()}},
  // Runs the timers of this delay that are due now, then all they led to.
  async fire(ms:number){
   for(const t of timers.filter(t=>!t.cancelled&&!t.ran&&t.ms===ms)){t.ran=true;t.run()}
   await w.idle();
  },
  // The debounced check an event armed, run.
  async soon(){await w.fire(delayMs)},
  // The follow-up, run.
  async recheck(){await w.fire(recheckMs)},
  state(s:string,at=n){w.gh.items.get(repo)!.find(i=>i.number===at)!.pr!.mergeableState=s},
  reads:()=>gh.calls.filter(c=>c===pull).length,
  merges:()=>gh.calls.filter(c=>c.startsWith(put)).length,
  acted:()=>events(w.h,'action.automerge'),
  told:()=>events(w.h,'pr.status').filter(e=>e.number===n).slice(w.since),
  recorded:()=>{const r=w.h.db.get<{status:string}>('pr_state',{repo,number:n},{cols:['status']});return r?JSON.parse(r.status):null},
  green:()=>w.h.webhook('check_suite',gh.payload('completed',repo,n,{check_suite:{head_sha:head,conclusion:'success',app:{slug:'github-actions'},head_branch:'kinetic/task-77',pull_requests:[{number:n,base:{repo:{full_name:repo}}}]}})),
  // The final check webhook, and the check it starts.
  async webhook(){await w.green();expect(w.pending(delayMs)).toBe(1);await w.soon()},
  hold:()=>w.h.tool(w.op,'pr_hold',{repo,number:n,why:'Release freeze.'}),
  async restart(){await w.h.stop();w.h=await start(w.h.db);await w.h.hub.start();await w.idle()},
  // Merged once at the head, and nothing that follows merges it again.
  async once(at=head){
   expect(w.merges()).toBe(1);
   expect(w.acted()).toEqual([expect.objectContaining({repo,number:n,head:at,method:'squash'})]);
   await w.h.hub.pipeline.automerge(repo,n);
   await w.idle();
   expect(w.merges()).toBe(1);
  },
 };
 await w.h.hub.start();
 w.op=createToken(w.h.db,'ops',Date.now(),'operator');
 await w.h.tool(w.op,'project_set',{repo,automerge:'kinetic'});
 // Recorded while its checks ran (no event started that check); then they pass, and GitHub answers o.state.
 await w.h.hub.prs.check(repo,n);
 await w.idle();
 expect(w.recorded()).toMatchObject({blockers:['checks-pending']});
 expect(w.pending()).toBe(0);
 w.since=w.told().length;
 gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'success'}]);
 w.state(o.state??'clean');
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:{state?:string}={})=>test(`pr recheck: ${name}`,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
});

// GitHub's block clears silently: the follow-up records ready, tells it once, and auto-merge merges once.
const clears=async(w:World,kind:string,clear:()=>void)=>{
 await w.webhook();
 expect(w.told()).toEqual([expect.objectContaining({ready_to_merge:false,added:[kind]})]);
 expect(w.merges()).toBe(0);
 expect(w.pending(recheckMs)).toBe(1);
 clear();
 // Read afresh, it is ready, but nothing is recorded or told until the follow-up runs.
 expect((await w.h.hub.prs.get(repo,n,true)).ready_to_merge).toBe(true);
 expect(w.recorded()).toMatchObject({ready_to_merge:false,blockers:[kind]});
 expect(w.pending(recheckMs)).toBe(1);
 await w.recheck();
 expect(w.recorded()).toMatchObject({ready_to_merge:true,blockers:[]});
 expect(w.told()).toHaveLength(2);
 expect(w.told().filter(e=>e.ready_to_merge)).toEqual([expect.objectContaining({head,removed:[kind]})]);
 await w.once();
 expect(w.pending()).toBe(0);
};
for(const state of ['blocked','unknown'])
 run(`GitHub answering ${state} to the final check webhook and clearing with no webhook: ready once, merged once`,
  w=>clears(w,state==='blocked'?'blocked-by-protection':'mergeability-unknown',()=>w.state('clean')),{state});

run('REST and GraphQL disagreeing (#233), then agreeing with no webhook: ready once, merged once',async w=>{
 w.gh.graphql.set(`${repo}#${n}`,{mergeStateStatus:'BLOCKED'});
 await clears(w,'mergeability-unknown',()=>w.gh.graphql.set(`${repo}#${n}`,{mergeStateStatus:'CLEAN'}));
});

run('only auto-merge\'s own read saw the block: its follow-up merges once',async w=>{
 // The webhook's check reads ready; auto-merge's read, the next of the pull request after it, sees GitHub block.
 const first=w.gh.hold(`${pull}/reviews`);
 await w.green();
 const soon=w.soon();
 await first.reached;
 const fresh=w.gh.hold(pull);
 first.release();
 await fresh.reached;
 w.state('blocked');
 fresh.release();
 await soon;
 expect(w.told()).toEqual([expect.objectContaining({ready_to_merge:true}),expect.objectContaining({ready_to_merge:false,added:['blocked-by-protection']})]);
 expect(w.merges()).toBe(0);
 expect(w.pending(recheckMs)).toBe(1);
 w.state('clean');
 await w.recheck();
 expect(w.told()).toHaveLength(3);
 await w.once();
 expect(w.pending()).toBe(0);
});

run('a check no event started (auto-merge\'s, prs.check) arms no follow-up, nor does a read that records nothing',async w=>{
 await w.h.hub.prs.check(repo,n);
 await w.idle();
 expect(w.pending()).toBe(0);
 await w.h.hub.prs.get(repo,n,true);
 await w.h.hub.prs.forMerge(repo,n);
 await w.h.hub.pipeline.automerge(repo,n);
 await w.idle();
 expect(w.pending()).toBe(0);
 expect(w.told()).toHaveLength(1);
 expect(w.merges()).toBe(0);
},{state:'blocked'});

run('a permanent block: duplicate webhooks share one check and one follow-up, told once, and nothing reads after',async w=>{
 const before=w.reads();
 for(let i=0;i<3;i++)await w.green();
 expect(w.pending(delayMs)).toBe(1);
 await w.soon();
 expect(w.pending(recheckMs)).toBe(1);
 await w.recheck();
 expect(w.reads()-before).toBe(2);
 expect(w.told()).toEqual([expect.objectContaining({ready_to_merge:false,added:['blocked-by-protection']})]);
 expect(w.pending()).toBe(0);
 expect(w.merges()).toBe(0);
 expect(w.timers.filter(t=>t.ms===recheckMs)).toHaveLength(1);
},{state:'blocked'});

run('a block that flaps: auto-merge\'s read after the follow-up spends nothing more',async w=>{
 await w.webhook();
 w.state('clean');
 // The follow-up reads ready; auto-merge's read, right after, sees the block again.
 const runs=w.gh.hold(`${pull}/reviews`);
 const recheck=w.recheck();
 await runs.reached;
 const fresh=w.gh.hold(pull);
 runs.release();
 await fresh.reached;
 w.state('blocked');
 fresh.release();
 await recheck;
 expect(w.told().map(e=>e.ready_to_merge)).toEqual([false,true,false]);
 expect(w.pending()).toBe(0);
 expect(w.merges()).toBe(0);
},{state:'blocked'});

run('a merge GitHub refused at a head is not sent again after a follow-up reads ready',async w=>{
 w.gh.limits.fail={call:put,status:405,times:1};
 await w.webhook();
 expect(w.acted()).toEqual([expect.objectContaining({head,error:expect.any(String)})]);
 expect(w.merges()).toBe(1);
 w.state('blocked');
 await w.webhook();
 expect(w.pending(recheckMs)).toBe(1);
 w.state('clean');
 await w.recheck();
 expect(w.recorded()).toMatchObject({ready_to_merge:true});
 expect(w.merges()).toBe(1);
 expect(w.acted()).toHaveLength(1);
});

run('a held pull request: the follow-up leaves held alone, and nothing merges',async w=>{
 await w.hold();
 await w.soon();
 expect(w.recorded()).toMatchObject({blockers:['blocked-by-protection','held']});
 expect(w.pending(recheckMs)).toBe(1);
 w.state('clean');
 await w.recheck();
 expect(w.recorded()).toMatchObject({ready_to_merge:false,blockers:['held']});
 expect(w.told().at(-1)).toMatchObject({removed:['blocked-by-protection']});
 await w.h.hub.pipeline.automerge(repo,n);
 await w.idle();
 expect(w.merges()).toBe(0);
 expect(w.acted()).toEqual([]);
},{state:'blocked'});

run('the head moved before the follow-up: only the new head is recorded, and nothing merges on the old one',async w=>{
 await w.webhook();
 const pr=w.gh.items.get(repo)!.find(i=>i.number===n)!.pr!;
 pr.head=moved;pr.mergeableState='clean';
 w.gh.checkRuns.set(moved,[{name:'ci',status:'in_progress',conclusion:null}]);
 await w.recheck();
 expect(w.recorded()).toMatchObject({head:moved,ready_to_merge:false,blockers:['checks-pending']});
 expect(w.told().at(-1)).toMatchObject({head:moved,was:{head}});
 expect(w.merges()).toBe(0);
 expect(w.acted()).toEqual([]);
 expect(w.pending()).toBe(0);
},{state:'blocked'});

run('a push webhook before the follow-up replaces it with its own check',async w=>{
 await w.webhook();
 const pr=w.gh.items.get(repo)!.find(i=>i.number===n)!.pr!;
 pr.head=moved;
 w.gh.checkRuns.set(moved,[{name:'ci',status:'in_progress',conclusion:null}]);
 await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,n));
 expect(w.pending(recheckMs)).toBe(0);
 await w.soon();
 expect(w.recorded()).toMatchObject({head:moved,blockers:['checks-pending']});
 expect(w.pending()).toBe(0);
 expect(w.merges()).toBe(0);
},{state:'blocked'});

run('stop() before the follow-up: it never runs',async w=>{
 await w.webhook();
 const before=w.reads();
 w.h.hub.prs.stop();
 expect(w.pending()).toBe(0);
 // Run anyway, the cancelled follow-up reads nothing.
 const [cancelled]=w.timers.filter(t=>t.cancelled&&t.ms===recheckMs);
 cancelled!.run();
 await w.idle();
 expect(w.reads()).toBe(before);
},{state:'blocked'});

run('stop() during the read of an event\'s check: no follow-up is armed',async w=>{
 await w.green();
 const read=w.gh.hold(pull);
 const soon=w.soon();
 await read.reached;
 w.h.hub.prs.stop();
 read.release();
 await soon;
 expect(w.timers.filter(t=>t.ms===recheckMs)).toEqual([]);
},{state:'blocked'});

for(const [when,ms] of [['the check\'s delay',delayMs],['the follow-up\'s delay',recheckMs]] as const)
 run(`a restart during ${when}: nothing reads it until its next event, which recovers it`,async w=>{
  await w.green();
  if(ms===recheckMs)await w.soon();
  expect(w.pending(ms)).toBe(1);
  w.state('clean');
  const before=w.reads();
  await w.restart();
  expect(w.pending()).toBe(0);
  expect(w.reads()).toBe(before);
  expect(w.merges()).toBe(0);
  await w.webhook();
  await w.once();
 },{state:'blocked'});

// Dependencies (#236): the refresh a prerequisite's merge starts is event-driven too.
const at=(w:World,number:number)=>w.gh.items.get(repo)!.find(i=>i.number===number)!;
const lower=(w:World)=>{w.gh.items.get(repo)!.push({number:7,title:'Groundwork',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:'7'.repeat(40),headRef:'kinetic/task-7',mergeableState:'clean'}})};
const mergeLower=async(w:World)=>{at(w,7).state='closed';at(w,7).pr!.merged=true;await w.h.webhook('pull_request',w.gh.payload('closed',repo,7))};
const waiting=async(w:World)=>{
 lower(w);
 at(w,n).body='Depends on #7';
 await w.webhook();
 expect(w.recorded()).toMatchObject({blockers:['dependency']});
 expect(w.pending()).toBe(0);
};

run('a prerequisite merged and GitHub not yet sure of the dependent: its follow-up merges it, once',async w=>{
 await waiting(w);
 w.state('unknown');
 await mergeLower(w);
 await w.soon();
 expect(w.recorded()).toMatchObject({ready_to_merge:false,blockers:['mergeability-unknown']});
 expect(w.told().at(-1)).toMatchObject({removed:['dependency'],added:['mergeability-unknown']});
 expect(w.merges()).toBe(0);
 w.state('clean');
 await w.recheck();
 expect(w.told()).toHaveLength(3);
 await w.once();
 expect(w.pending()).toBe(0);
});

run('the dependent\'s first refresh fails: its follow-up merges it, once; a second failure reads nothing more',async w=>{
 await waiting(w);
 w.gh.limits.fail={call:pull,status:502,times:1};
 await mergeLower(w);
 await w.soon();
 expect(w.recorded()).toMatchObject({blockers:['dependency']});
 expect(w.pending(recheckMs)).toBe(1);
 await w.recheck();
 expect(w.recorded()).toMatchObject({ready_to_merge:true,blockers:[]});
 await w.once();
});

run('two failed reads of a refresh: one follow-up, then nothing',async w=>{
 await waiting(w);
 w.gh.limits.fail={call:pull,status:502,times:2};
 await mergeLower(w);
 await w.soon();
 const before=w.reads();
 await w.recheck();
 expect(w.reads()-before).toBe(1);
 expect(w.pending()).toBe(0);
 expect(w.recorded()).toMatchObject({blockers:['dependency']});
 expect(w.merges()).toBe(0);
});

run('stacked on a merged kinetic/task-N branch and blocked by GitHub: no follow-up, and nothing merges into the old base',async w=>{
 lower(w);
 at(w,n).pr!.base='kinetic/task-7';
 await w.webhook();
 w.state('unknown');
 await mergeLower(w);
 await w.soon();
 expect(w.recorded()).toMatchObject({ready_to_merge:false,blockers:['dependency','mergeability-unknown']});
 expect(w.pending()).toBe(0);
 w.state('blocked');
 await w.webhook();
 expect(w.recorded()).toMatchObject({blockers:['blocked-by-protection','dependency']});
 expect(w.pending()).toBe(0);
 w.state('clean');
 await w.webhook();
 await w.h.hub.pipeline.automerge(repo,n);
 await w.idle();
 expect(w.recorded()).toMatchObject({ready_to_merge:false,blockers:['dependency']});
 expect(w.merges()).toBe(0);
 expect(w.acted()).toEqual([]);
});
