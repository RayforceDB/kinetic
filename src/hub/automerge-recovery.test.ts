import {test,expect} from 'bun:test';
import {createToken} from './tokens';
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
 const start=(db?:StartedHub['db'])=>startHub({fake:gh,operators:['boss'],prStatus:{delayMs:0},...db?{db}:{}});
 const w={gh,h:await start(),op:'',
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
