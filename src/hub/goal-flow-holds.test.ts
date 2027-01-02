import {expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';
import {GOAL_FLOW_PATH} from './goal-board';
import type {FlowSourceHold,GoalFlow} from './goal-flow';
import {flowHolds,holdLines} from '../../board/src/goal-flow-waits';

// Holds on a goal's task sources, through the production path only: GitHub faked, everything else the hub's own. Goals
// written by the lead over MCP, holds given with pr_hold and draft_hold and their until (prs.ts, gates.ts untilRefs and
// setUntil), released by the hub's gates (gates.ts), read by a maintainer signed in on the board over
// GET /private/v1/goals/flow (goal-service.ts, goal-flow.ts over the private reader), and said by the board.

const repo='octo/project',other='octo/other',user={id:9,login:'frank'};
const tick=()=>Bun.sleep(5);

async function world(){
 let ahead=0;
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.addRepo(9,{id:101,full_name:other});
 gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr:{head:'a'.repeat(40),headRef:'feature'}},{number:2,title:'Work',labels:[],user},
  {number:3,title:'Other change',labels:[],user,pr:{head:'c'.repeat(40),headRef:'other'}});
 gh.items.get(other)!.push({number:5,title:'Elsewhere',labels:[],user});
 gh.permissions.set(`${repo} maya`,'write');gh.accounts.set('maya',7);
 const dir=mkdtempSync(join(tmpdir(),'goal-flow-holds-')),board=join(dir,'board');
 mkdirSync(board);writeFileSync(join(board,'index.html'),'<!doctype html><title>board</title>');
 const h=await startHub({fake:gh,board,autofill:false,operators:['boss'],now:()=>Date.now()+ahead,backlog:{refreshMs:0,minMs:0}});
 for(const r of ['fix','review'])h.hub.coord.defineRole(r,'x');
 await h.hub.start();
 for(const n of [1,3])await h.webhook('pull_request',gh.payload('opened',repo,n));
 await h.webhook('issues',gh.payload('opened',repo,2));
 await h.webhook('issues',gh.payload('opened',other,5));
 const lead=createToken(h.db,'lead',Date.now(),'lead');
 const task=(o:Record<string,unknown>)=>Number(h.db.insert('task',{repo,ref:'main',title:'t',state:'open',created_at:Date.now(),...o}).id);
 // Signed in for each read.
 const flow=async():Promise<GoalFlow>=>{
  const maya=h.signIn('maya',7);
  // signIn dates the session by the wall clock: it is made to outlast the hub's clock moved on.
  h.db.update('web_session',{login:'maya'},{expires_at:Date.now()+ahead+3600_000});
  const r=await fetch(`${h.url}${GOAL_FLOW_PATH}?repo=${encodeURIComponent(repo)}&key=speed`,{keepalive:false,
   headers:{connection:'close',cookie:maya.cookie,'x-kinetic-csrf':maya.csrf,'sec-fetch-site':'same-origin'}});
  expect(r.status).toBe(200);
  return await r.json() as GoalFlow;
 };
 const at=(ms:number)=>new Date(Date.now()+ahead+ms).toISOString();
 return {gh,h,lead,task,flow,at,
  hold:(tool:'pr_hold'|'draft_hold',number:number,until:unknown[],r=repo)=>h.tool(lead,tool,{repo:r,number,why:'PRIVATE HOLD REASON',until}),
  held:(number:number,r=repo)=>h.db.exists('pr_hold',{repo:r,number}),
  pass:(ms:number)=>{ahead+=ms}};
}

test('live holds on the sources of a goal\'s tasks, from a real hold and its until: what each stops, what lifts it, elapsed but not released, and released',async()=>{
 const w=await world(),{h}=w;
 try{
  const onPull=w.task({kind:'pr',number:1,role:'review'}),onIssue=w.task({kind:'issue',number:2,role:'fix'}),unlinked=w.task({kind:'pr',number:3,role:'review'});
  await h.tool(w.lead,'goal_create',{key:'speed',repo,title:'Speed',criteria:['fast'],budget:5,next:'Go'});
  await h.tool(w.lead,'goal_update',{key:'speed',revision:1,link:[onPull,onIssue]});
  const T1=w.at(3600_000),T2=w.at(7200_000);
  // Two time gates on the pull request's merge; on the issue's draft a time, an item, and two conditions this reader may
  // not be shown: a task the goal does not link, and another repository's issue.
  expect((await w.hold('pr_hold',1,[T1,T2])).until).toEqual([`time:${T1}`,`time:${T2}`]);
  const hidden=[`task:${unlinked}`,`${other}#5`];
  expect((await w.hold('draft_hold',2,[T1,'#3',...hidden])).until).toEqual([`time:${T1}`,`item:${repo}#3`,`task:${unlinked}`,`item:${other}#5`]);
  // Another project's hold, with a time of its own.
  await w.hold('draft_hold',5,[w.at(1800_000)],other);

  const pullHold=(met:[boolean,boolean]):FlowSourceHold=>({ref:`hold:${repo}#1`,source:`item:${repo}#1`,tasks:[`task:${onPull}`],tasks_more:0,stops:'merge',gates_task_start:false,
   conditions:[{ref:`time:${T1}`,kind:'time',met:met[0],until:Date.parse(T1)},{ref:`time:${T2}`,kind:'time',met:met[1],until:Date.parse(T2)}],conditions_more:0,release:'hub_when_all_met'});
  const issueHold=(met:[boolean,boolean]):FlowSourceHold=>({ref:`hold:${repo}#2`,source:`item:${repo}#2`,tasks:[`task:${onIssue}`],tasks_more:0,stops:'draft_and_new_work',gates_task_start:false,
   conditions:[{ref:`item:${repo}#3`,kind:'item',met:met[0],until:null},{ref:`time:${T1}`,kind:'time',met:met[1],until:Date.parse(T1)}],conditions_more:0,release:'hub_when_all_met'});

  let f=await w.flow();
  expect(f.holds).toEqual([pullHold([false,false]),issueHold([false,false])]);
  expect(f.holds_more).toBe(0);
  // A hold is not what holds the task: its start is not gated, its own holds are as they were.
  for(const id of [onPull,onIssue])expect(f.tasks.find(t=>t.id===id)).toMatchObject({state:'open',blocked_by:{refs:[],more:0}});
  expect(f.tasks.find(t=>t.id===onIssue)!.source.blocked_by.refs).toEqual([`hold:${repo}#2`]);
  // The times it waits for are drawn as the graph has them.
  expect(f.links.filter(l=>l.to.startsWith('hold:')&&l.kind==='blocks').map(l=>`${l.from} ${l.to}`).sort()).toEqual(
   [`item:${repo}#3 hold:${repo}#2`,`time:${T1} hold:${repo}#1`,`time:${T1} hold:${repo}#2`,`time:${T2} hold:${repo}#1`]);
  // Nothing of the hidden conditions, the other project, or the hold's reason.
  const json=JSON.stringify(f);
  for(const s of [`task:${unlinked}`,other,'PRIVATE HOLD REASON','frank'])expect([s,json.includes(s)]).toEqual([s,false]);
  // The same hold without them reads the same: not a count, not a hint.
  await w.hold('draft_hold',2,[T1,'#3']);
  expect((await w.flow()).holds).toEqual(f.holds);
  await w.hold('draft_hold',2,[T1,'#3',...hidden]);

  // The board: what it stops, that the task may start, what lifts it.
  expect(holdLines(flowHolds(f,`task:${onPull}`)[0]!)).toEqual([
   'Its item #1 is held on the hub: it stops the merge through Kinetic. It is not a condition for this task to start.',
   `Waits for the time ${T1.replace('.000Z','Z')}: not met; the time ${T2.replace('.000Z','Z')}: not met.`,
   'The hub releases it by itself once everything it waits for is met.',
   'A person or the lead may release it at any time. Only conditions this view can show you are listed.']);
  expect(holdLines(flowHolds(f,`task:${onIssue}`)[0]!)[0]).toBe(
   'Its item #2 is held on the hub: it stops its draft\'s publication, its automatic rounds and new work the hub would open on it. It is not a condition for this task to start.');

  // The first time has come; the hub has not come round to it yet, and when it does, the others hold.
  w.pass(3601_000);
  f=await w.flow();
  expect(f.holds).toEqual([pullHold([true,false]),issueHold([false,true])]);
  h.hub.gates.look();
  expect([w.held(1),w.held(2)]).toEqual([true,true]);
  expect((await w.flow()).holds).toEqual([pullHold([true,false]),issueHold([false,true])]);

  // Both times gone by: every condition met, and the hold still stands until the hub releases it.
  w.pass(3600_000);
  f=await w.flow();
  expect(f.holds[0]).toEqual(pullHold([true,true]));
  expect(holdLines(f.holds[0]!)[2]).toBe('Every condition shown is met; the hold stands until the hub releases it.');
  expect(w.held(1)).toBe(true);
  h.hub.gates.look();
  expect(w.held(1)).toBe(false);
  // Released: a hold that is gone is not shown.
  f=await w.flow();
  expect(f.holds).toEqual([issueHold([false,true])]);

  // Every condition this reader sees met (a pull request waited for is met once merged, not closed: outcomes.ts), the others
  // not: it stands, and is said as standing.
  w.gh.items.get(repo)![2]!.state='closed';w.gh.items.get(repo)![2]!.pr!.merged=true;
  await h.webhook('pull_request',w.gh.payload('closed',repo,3));await tick();
  h.hub.gates.look();
  expect(w.held(2)).toBe(true);
  f=await w.flow();
  expect(f.holds).toEqual([issueHold([true,true])]);
  expect(holdLines(f.holds[0]!)[2]).toBe('Every condition shown is met; the hold stands until the hub releases it.');
  // Released by hand: gone.
  await h.tool(w.lead,'draft_release',{repo,number:2});
  expect((await w.flow()).holds).toEqual([]);
 }finally{await h.stop()}
});
