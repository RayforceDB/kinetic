import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import type {FlowAttempt,FlowMerge,FlowTask,GoalFlow} from './goal-flow-contract';
import * as flow from '../../board/src/goal-flow';
import * as page from '../../board/src/goals';
import {goalView} from './goal-board';

// A goal's flow on its card (board/src/goal-flow.ts, board/src/views/goal-flow.tsx): loaded on selection only, for the
// identity and goal it was asked for; what each step says, with nothing inferred (no approval without approve, no
// delivery, no dispatch, no "clear to run"), retries, holds, attempt 0, past and current edges, and what was left out.
// Goals, tasks and repositories are synthetic.

const T=1_800_000_000_000,repo='octo/alpha',key='g-flow';
const noMerge=(state:FlowMerge['state']='not_applicable'):FlowMerge=>({state,pull:null,published_at:null,merged_at:null,closed_at:null,base:null,to_default:null});
const attempt=(task:number,n:number,o:Partial<FlowAttempt>={}):FlowAttempt=>({ref:`attempt:${task}/${n}`,n,retry:n-1,started_at:T+n*1000,ended_at:T+n*1000+60_000,
 outcome:'done',duration_ms:60_000,cost:{usd:0.5,state:'reported'},tokens:{input:2000,output:300},checkout_failed:false,readiness:null,...o});
function task(id:number,o:Partial<FlowTask>={}):FlowTask{
 return {ref:`task:${id}`,id,role:'develop',stage:'execution',writes:true,parent:null,origin:'lead',state:'done',ended_at:T,
  source:{ref:`item:${repo}#12`,kind:'issue',number:12,item_state:'open',item_merged:null,blocked_by:{refs:[],more:0}},
  queue:{created_at:T-10_000,priority:1,plan:null,first_started_at:T,wait_ms:10_000},
  attempts:{total:0,retries:0,failures:0,list:[],more:0,cost:{usd:0,reported:0,unreported:0},time:{ms:0,known:0,running:0,unknown:0}},
  blocked_by:{refs:[],more:0},review:null,draft:null,merge:noMerge('unknown'),delivery:{state:'not_recorded'},
  readiness:{requirement:'off',state:null,needed:null,changed:[],next:null,unsettled:false,record:null},...o};
}
function goalFlow(o:Partial<GoalFlow>={}):GoalFlow{
 return {v:1,goal:{key,repo,ref:`goal:${key}`,criteria_revision:2},at:T,tasks:[],tasks_more:0,drafts:[],drafts_more:0,links:[],links_more:0,criteria_past:{revisions:0,asked:0,more:0},waits:[],waits_more:0,holds:[],holds_more:0,
  totals:{tasks:0,attempts:0,retries:0,cost:{usd:0,reported:0,unreported:0},time:{ms:0,known:0,running:0,unknown:0},
   by_stage:{plan:0,execution:0,review:0,verification:0,audit:0,retro:0,other:0},
   reviews:{pending:0,not_completed:0,stale:0,approved:0,changes_requested:0,findings_reported:0,no_new_findings:0,commented:0,no_verdict:0},
   merged:0,named_in_release_notes:0,delivered:null,readiness_needed:0},truncated:false,...o};
}
/** Every step that says "now", not only the first: a task is in one place at a time. */
const current=(t:FlowTask,f=goalFlow({tasks:[t]}))=>flow.taskSteps(t,f).filter(s=>s.phase==='current').map(s=>s.key);
const phases=(t:FlowTask,f=goalFlow({tasks:[t]}))=>Object.fromEntries(flow.taskSteps(t,f).map(s=>[s.key,s.phase]));
const words=(f:GoalFlow)=>JSON.stringify([f.tasks.map(t=>flow.taskSteps(t,f).map(s=>s.text)),flow.totalsLines(f),flow.limitNotes(f),flow.DELIVERY_LIMITS]);
const view=readFileSync(join(import.meta.dir,'../../board/src/views/goal-flow.tsx'),'utf8');
const card=readFileSync(join(import.meta.dir,'../../board/src/views/goals.tsx'),'utf8');

function fakeFetch(status:number,body:unknown){
 const asked:{url:string,init:RequestInit}[]=[];
 const get=(async(url:string,init:RequestInit)=>{asked.push({url,init});return new Response(JSON.stringify(body),{status})}) as unknown as typeof fetch;
 return {get,asked};
}

test('the flow is asked of GET /private/v1/goals/flow with repo, key and the session token, and answers become states',async()=>{
 const ok=fakeFetch(200,goalFlow());
 expect((await flow.loadFlow('tok','octo/alpha','g-flow',ok.get)).kind).toBe('ready');
 expect(ok.asked[0]!.url).toBe('/private/v1/goals/flow?repo=octo%2Falpha&key=g-flow');
 expect(ok.asked[0]!.init.cache).toBe('no-store');
 expect((ok.asked[0]!.init.headers as Record<string,string>)['x-kinetic-csrf']).toBe('tok');
 expect((await flow.loadFlow('tok',repo,key,fakeFetch(401,{}).get)).kind).toBe('signed-out');
 expect((await flow.loadFlow('tok',repo,key,fakeFetch(403,{}).get)).kind).toBe('refused');
 expect((await flow.loadFlow('tok',repo,key,fakeFetch(404,{}).get)).kind).toBe('missing');
 expect((await flow.loadFlow('tok',repo,key,fakeFetch(503,{}).get)).kind).toBe('failed');
 // Another version, another goal or another repository is not drawn.
 expect(await flow.loadFlow('tok',repo,key,fakeFetch(200,{...goalFlow(),v:2}).get)).toEqual({kind:'failed',why:'an answer the board does not know'});
 expect((await flow.loadFlow('tok',repo,key,fakeFetch(200,goalFlow({goal:{key:'other',repo,ref:'goal:other',criteria_revision:1}})).get)).kind).toBe('failed');
 expect((await flow.loadFlow('tok','octo/beta',key,fakeFetch(200,goalFlow()).get)).kind).toBe('failed');
 expect((await flow.loadFlow('tok',repo,key,fakeFetch(200,{...goalFlow(),tasks:[{id:1}]}).get)).kind).toBe('failed');
 const down=(async()=>{throw new Error('network down')}) as unknown as typeof fetch;
 expect(await flow.loadFlow('tok',repo,key,down)).toEqual({kind:'failed',why:'network down'});
});

test('what was read is shown only for its identity and goal; a failure keeps it as stale, a refusal drops it',()=>{
 const a=flow.flowFor('session-a',repo,key),b=flow.flowFor('session-b',repo,key),other=flow.flowFor('session-a','octo/beta',key);
 expect(a).not.toBe(b);expect(a).not.toBe(other);
 expect(flow.flowFor('s','Octo/Alpha',key)).toBe(flow.flowFor('s','octo/alpha',key));
 let s=flow.flowAnswered(flow.flowLoading(null,a),a,{kind:'ready',flow:goalFlow()},3,T);
 expect(s.kind).toBe('ready');
 // Another session or project: nothing of it, not even as last.
 expect(flow.shownFlow(s,b)).toEqual({kind:'loading',for:b,last:null});
 expect(flow.flowLoading(s,other)).toEqual({kind:'loading',for:other,last:null});
 // Reading again keeps it; a failure keeps it and says so.
 s=flow.flowLoading(s,a);
 expect(s.kind==='loading'&&s.last?.revision).toBe(3);
 s=flow.flowAnswered(s,a,{kind:'failed',why:'the hub answered 500'},3,T+1);
 expect(s.kind==='failed'&&s.last?.at).toBe(T);
 expect(flow.staleNotes(s,3,true,T+120_000)[0]).toBe('Could not read it again (the hub answered 500): this is the flow as read 2 min ago.');
 // Offline, or the goal moved on since: said, not hidden.
 const r=flow.flowAnswered(null,a,{kind:'ready',flow:goalFlow()},3,T);
 expect(flow.staleNotes(r,3,true,T)).toEqual([]);
 expect(flow.staleNotes(r,3,false,T)[0]).toContain('not connected to the hub');
 expect(flow.staleNotes(r,4,true,T)).toEqual(['The goal changed since this was read: it may be out of date.']);
 expect(flow.staleNotes(flow.flowLoading(r,a),4,true,T)).toEqual(['The goal changed since this was read: reading it again…']);
 // Refused, gone or signed out: what was read is no longer theirs.
 for(const x of [{kind:'refused',why:'no'},{kind:'missing',why:'gone'},{kind:'signed-out'}] as flow.FlowAnswer[]){
  const n=flow.flowAnswered(r,a,x,3,T);
  expect('last' in n).toBe(false);
 }
});

test('the card asks on selection only, mounts per identity and goal, and reads again on reconnect and on a new revision',()=>{
 // Nothing but an open card mounts the panel, and the panel is what fetches.
 expect(card).toContain('{flow.open && <GoalFlowPanel');
 expect(card).not.toContain('loadFlow');
 expect(card).toMatch(/aria-expanded=\{flow\.open\}/);
 // Selection lives on the page mounted per identity (session, scope, project), and closes when the goal leaves the answer.
 expect(card).toContain('<GoalsPage key={m.key}');
 expect(card).toContain('setSelected(null)');
 expect(view).toContain('flowFor(id, goal.repo, goal.key)');
 expect(view).toContain('[key, goal.revision, round]');
 expect(view).toMatch(/if \(live && !wasLive\.current\) setRound/);
 expect(view).toContain('ask.abort()');
 expect(view).toContain('aria-current={s.phase === "current" ? "step" : undefined}');
});

test('a retried writer: each attempt with its retry index and outcome, checkout failure, cost as a lower bound, and its merge',()=>{
 const t=task(31,{attempts:{total:3,retries:2,failures:1,more:0,
  list:[attempt(31,1,{outcome:'failed'}),attempt(31,2,{outcome:'yield',checkout_failed:true,cost:{usd:null,state:'unreported'},duration_ms:null}),attempt(31,3)],
  cost:{usd:1,reported:2,unreported:1},time:{ms:120_000,known:2,running:0,unknown:1}},
  draft:{id:9,revision:2,starts_from:1,in_published:true},merge:{...noMerge('via_draft')},delivery:{state:'via_draft'}});
 const f=goalFlow({tasks:[t]});
 const steps=flow.taskSteps(t,f);
 expect(steps.map(s=>[s.key,s.phase])).toEqual([['source','past'],['queue','past'],['attempts','past'],['result','past'],['merge','na'],['delivery','na']]);
 expect(steps[2]!.text).toBe('3 attempts, 2 retries, 1 failure counted against it');
 expect(steps[2]!.hot).toBe(true);
 expect(steps[3]!.text).toBe('Draft 9, revision 2 (from revision 1), in what was published');
 expect(steps[4]!.text).toBe('Through draft 9: see its pull request below');
 expect(flow.attemptLine(t.attempts.list[0]!)).toBe('Attempt 1 (first) · failed · 1 min · $0.50 · 2.0k in / 300 out');
 expect(flow.attemptLine(t.attempts.list[1]!)).toBe('Attempt 2 (retry 1) · yielded · checkout failed, put back to retry · duration unknown · cost unreported · 2.0k in / 300 out');
 expect(flow.costLine(t.attempts.cost,t.attempts.time)).toBe('at least $1.00 (1 attempt reported no cost) · 2 min (+ 1 of unknown length)');
});

test('a queued, held task: current step is the queue, no attempt started, holds named; nothing visible is not clear to run',()=>{
 const held=task(40,{state:'waiting',ended_at:null,queue:{created_at:T,priority:3,plan:{ref:'plan:7',id:7,state:'opened',created_at:T,ended_at:T},first_started_at:null,wait_ms:null},
  blocked_by:{refs:['hold:octo/alpha#12','question:5','task:39','time:2027-01-03'],more:2},merge:noMerge('unknown')});
 const f=goalFlow({tasks:[held]});
 const steps=flow.taskSteps(held,f);
 expect(current(held,f)).toEqual(['queue']);
 expect(steps[1]!.text).toBe('Queued from planned step 7 (opened), priority 3; no attempt has started');
 expect(steps[1]!.hot).toBe(true);
 expect(steps[2]).toMatchObject({text:'None started yet',phase:'ahead'});
 expect(flow.holdLine(held.blocked_by).text).toBe('Held by a hold on #12, question 5, unanswered, task #39, a wait until 2027-01-03, 2 more');
 const free=flow.holdLine({refs:[],more:0});
 expect(free.held).toBe(false);
 expect(free.text).toContain('not a sign that it may run');
 expect(free.text).toContain('questions or time gates this view cannot show you, are left out');
 // No step ever says dispatched, accepted or delivered.
 expect(words(f).replace(/merged is not delivered|delivered: not recorded/gi,'')).not.toMatch(/dispatch|accept|deliver(ed|y\b(?! record))/i);
 // A cancelled task never reached what lies after where it stopped.
 const gone=task(41,{state:'cancelled',queue:{...held.queue},merge:noMerge('unknown')});
 const g=flow.taskSteps(gone,goalFlow({tasks:[gone]}));
 expect(g.find(s=>s.key==='attempts')!.phase).toBe('none');
 expect(current(gone)).toEqual([]);
});

test('a running attempt is the current step; a review is approved only on approve, and other outcomes say they are not',()=>{
 const run=task(50,{state:'assigned',ended_at:null,attempts:{total:1,retries:0,failures:0,more:0,list:[attempt(50,1,{outcome:'running',ended_at:null,duration_ms:null,cost:{usd:null,state:'unreported'}})],
  cost:{usd:0,reported:0,unreported:1},time:{ms:0,known:0,running:1,unknown:0}},merge:noMerge('unknown')});
 const f=goalFlow({tasks:[run]});
 expect(current(run,f)).toEqual(['attempts']);
 expect(flow.attemptLine(run.attempts.list[0]!)).toContain('running · still running · cost unreported');
 expect(flow.reviewLabel.approved).toBe('Approved');
 for(const o of ['no_new_findings','commented','no_verdict'] as const)expect(flow.reviewLabel[o]).toContain('not an approval');
 const rev=task(51,{role:'review',stage:'review',writes:false,review:{verdict:'comment',outcome:'no_new_findings',findings:{reported:2,new:0},target:{ref:'revision:9/2',draft:9,revision:2}},merge:noMerge()});
 expect(flow.taskSteps(rev,goalFlow({tasks:[rev]})).find(s=>s.key==='result')!.text).toBe('Commented, no new findings: not an approval · 2 findings, 0 new · of draft 9 revision 2');
});

test('attempt 0: a report completed without a run, named by the graph, never in attempts and never counted as a run',()=>{
 const t=task(60,{role:'review',stage:'review',writes:false,review:{verdict:'approve',outcome:'approved',findings:null,target:null},merge:noMerge(),delivery:{state:'not_applicable'}});
 const f=goalFlow({tasks:[t],links:[{from:'attempt:60/0',to:'task:60',kind:'part-of',drawn:false}]});
 expect(flow.attemptZero(f,60)).toBe(true);
 expect(flow.attemptZero(f,61)).toBe(false);
 const steps=flow.taskSteps(t,f);
 expect(steps[2]).toMatchObject({text:'None: a report completed without a run (attempt 0)',phase:'past'});
 expect(steps[1]!.phase).toBe('past');
 expect(flow.refLabel('attempt:60/0').text).toBe("#60's report without a run (attempt 0)");
 expect(steps[4]!.text).toBe('No pull request, by design (project-wide or report-only work)');
});

test('non-PR outcomes and merges: project-wide work, open, merged and closed pull requests; delivery is never claimed',()=>{
 const internal=task(70,{source:{ref:null,kind:'internal',number:0,item_state:'unknown',item_merged:null,blocked_by:{refs:[],more:0}},merge:noMerge(),delivery:{state:'not_applicable'}});
 const f=goalFlow({tasks:[internal]});
 expect(flow.taskSteps(internal,f).map(s=>s.text).slice(0,1)).toEqual(['The project as a whole: nothing on GitHub by design']);
 expect(flow.mergeLine({...noMerge('merged'),pull:5,base:'main',to_default:true})).toBe('Pull request #5 merged into main, the default branch');
 expect(flow.mergeLine({...noMerge('merged'),pull:5,base:'next',to_default:false})).toBe('Pull request #5 merged into next, not the default branch');
 expect(flow.mergeLine({...noMerge('merged'),pull:5})).toBe('Pull request #5 merged branch not said');
 expect(flow.mergeLine({...noMerge('closed_unmerged'),pull:6})).toBe('Pull request #6 closed without merging');
 expect(flow.mergeLine(noMerge('unpublished'))).toBe('Draft not published: no pull request');
 expect(flow.mergeLine(noMerge('unknown'))).toContain('Not on record');
 expect(flow.deliveryLine({state:'named_in_release_notes'})).toContain('not proof that this merge is what shipped');
 const merged=task(71,{merge:{...noMerge('merged'),pull:5},delivery:{state:'named_in_release_notes'}});
 const steps=flow.taskSteps(merged,goalFlow({tasks:[merged]}));
 expect(steps.find(s=>s.key==='merge')!.phase).toBe('past');
 // Even named in release notes, delivery is not a step behind the task.
 expect(steps.find(s=>s.key==='delivery')!.phase).toBe('unknown');
 const totals=flow.totalsLines(goalFlow({totals:{...goalFlow().totals,merged:2,named_in_release_notes:1}}));
 expect(totals.at(-1)).toBe("2 pull requests merged, 1 of them named in this hub's release notes · delivered: not recorded (merged is not delivered)");
 expect(flow.DELIVERY_LIMITS).toContain("Kinetic's own repository");
});

test('evidence edges per criterion, independent of verdicts: current, stale and past, and earlier criteria revisions apart',()=>{
 const f=goalFlow({links:[
  {from:'attempt:11/2',to:`criterion:${key}/2/0`,kind:'evidence',drawn:false},
  {from:'attempt:11/1',to:`criterion:${key}/2/0`,kind:'evidence-past',drawn:false},
  {from:'attempt:12/1',to:`criterion:${key}/2/1`,kind:'evidence-stale',drawn:false},
  {from:'attempt:10/1',to:`criterion:${key}/1/0`,kind:'evidence-past',drawn:false},
  {from:`criterion:${key}/1/0`,to:`goal:${key}`,kind:'was-part-of',drawn:false},
  {from:`criterion:${key}/2/0`,to:`goal:${key}`,kind:'part-of',drawn:false},
  {from:'task:11',to:`goal:${key}`,kind:'part-of',drawn:true},
  {from:'attempt:13/1',to:'criterion:other-goal/2/0',kind:'evidence',drawn:false},
 ]});
 const ev=flow.evidenceByCriterion(f);
 expect(ev.map(c=>[c.revision,c.index,c.current,c.edges.map(e=>`${e.attempt}:${e.state}`)])).toEqual([
  [2,0,true,['attempt:11/2:holds','attempt:11/1:past']],
  [2,1,true,['attempt:12/1:stale']],
  [1,0,false,['attempt:10/1:past']],
 ]);
 expect(flow.evidenceEdgeLabel.holds).toContain('attachment alone does not establish acceptance');
 expect(flow.ATTACHMENT_NOTE).toContain('Attachment alone does not establish acceptance');
 // Never a flat "not accepted", which a card whose verdict is Accepted would contradict.
 expect(JSON.stringify([flow.evidenceEdgeLabel,flow.ATTACHMENT_NOTE])).not.toMatch(/not accepted/i);
 const links=flow.linkSummary(f);
 expect(links.filter(l=>l.past).map(l=>l.kind).sort()).toEqual(['evidence-past','was-part-of']);
 expect(links.find(l=>l.kind==='part-of')).toEqual({kind:'part-of',past:false,n:2,drawn:1});
});

test('empty flows and limits: what was left out is said, never dropped',()=>{
 expect(flow.flowEmpty(goalFlow())).toBe(true);
 expect(flow.flowEmpty(goalFlow({tasks_more:3}))).toBe(false);
 const t=task(80,{attempts:{...task(80).attempts,total:25,more:5,list:[attempt(80,21)]}});
 const f=goalFlow({tasks:[t],tasks_more:4,drafts_more:2,links_more:7,truncated:true});
 expect(flow.limitNotes(f)).toEqual([
  '4 more linked tasks not traced: the hub traces the first 1.',
  '2 more drafts not shown.',
  '7 more graph edges not sent: evidence and holds may be incomplete.',
  '1 task with older attempts not shown.',
 ]);
 // Earlier criteria past the bound; an older hub that does not say how many reads as none left out.
 expect(flow.limitNotes(goalFlow({criteria_past:{revisions:30,asked:500,more:100},truncated:true}))).toEqual([
  '100 earlier criteria (of 30 earlier criteria revisions) not read: the hub reads the newest 500, so older evidence may be missing.']);
 const {criteria_past:_,...old}=goalFlow({truncated:true});
 expect(flow.limitNotes(old as GoalFlow)).toEqual(['The hub says part of this flow was left out.']);
 expect(flow.limitNotes(goalFlow({truncated:true}))).toEqual(['The hub says part of this flow was left out.']);
 expect(flow.limitNotes(goalFlow())).toEqual([]);
});

const reviewer=(id:number,o:Partial<FlowTask>={})=>task(id,{role:'review',stage:'review',writes:false,merge:noMerge(),delivery:{state:'not_applicable'},
 review:{verdict:null,outcome:'pending',findings:null,target:null},...o});
const endedAttempts=(id:number,outcome:FlowAttempt['outcome'])=>({total:1,retries:0,failures:outcome==='failed'?1:0,more:0,list:[attempt(id,1,{outcome})],
 cost:{usd:0.5,reported:1,unreported:0},time:{ms:60_000,known:1,running:0,unknown:0}});

test('a queued review with no attempts: the queue alone is now, never the verdict',()=>{
 for(const state of ['open','waiting'] as const){
  const t=reviewer(90,{state,ended_at:null,queue:{created_at:T,priority:1,plan:null,first_started_at:null,wait_ms:null}});
  expect(current(t)).toEqual(['queue']);
  expect(phases(t)).toMatchObject({queue:'current',attempts:'ahead',result:'ahead'});
 }
});

test('open again after a failed or lost attempt: the queue is now for a retry, attempts are past runs, no verdict is now',()=>{
 for(const outcome of ['failed','lost'] as const){
  const w=task(91,{state:'open',ended_at:null,attempts:endedAttempts(91,outcome),merge:noMerge('unknown')});
  expect(current(w)).toEqual(['queue']);
  const s=flow.taskSteps(w,goalFlow({tasks:[w]}));
  expect(s[1]!.text).toContain('queued again for another attempt');
  expect(s[2]).toMatchObject({phase:'past'});
  expect(s[2]!.text).toContain(`earlier runs only, none finished the task (the last ${flow.outcomeLabel[outcome]})`);
  expect(phases(w).result).toBe('ahead');
  const r=reviewer(92,{state:'open',ended_at:null,attempts:endedAttempts(92,outcome)});
  expect(current(r)).toEqual(['queue']);
  expect(phases(r)).toMatchObject({queue:'current',attempts:'past',result:'ahead'});
 }
 // Its own pull request open while it is queued again: the merge is ahead, not a second now.
 const pr=task(93,{state:'open',ended_at:null,attempts:endedAttempts(93,'failed'),merge:{...noMerge('open'),pull:8}});
 expect(current(pr)).toEqual(['queue']);
 expect(phases(pr).merge).toBe('ahead');
 // A finished task with its pull request open: that is where it is, alone.
 expect(current(task(94,{attempts:endedAttempts(94,'done'),merge:{...noMerge('open'),pull:9}}))).toEqual(['merge']);
 // The phase of a past run is never called done.
 expect(flow.phaseLabel.past).toBe('past');
});

test('assigned and running: attempts alone are now; the verdict and draft are ahead',()=>{
 const runs={total:2,retries:1,failures:1,more:0,list:[attempt(95,1,{outcome:'failed'}),attempt(95,2,{outcome:'running',ended_at:null,duration_ms:null})],
  cost:{usd:0.5,reported:1,unreported:1},time:{ms:60_000,known:1,running:1,unknown:0}};
 const r=reviewer(95,{state:'assigned',ended_at:null,attempts:runs});
 expect(current(r)).toEqual(['attempts']);
 expect(phases(r)).toMatchObject({queue:'past',attempts:'current',result:'ahead'});
 expect(flow.taskSteps(r,goalFlow({tasks:[r]}))[2]!.text).toContain('one running now');
 const w=task(96,{state:'assigned',ended_at:null,attempts:{...runs,list:runs.list.map(a=>({...a,ref:`attempt:96/${a.n}`}))},merge:noMerge('unknown')});
 expect(current(w)).toEqual(['attempts']);
 expect(phases(w).result).toBe('ahead');
});

test('an unknown state is not ended: what it has not shown is not on record, never not reached, and nothing is now',()=>{
 const r=reviewer(97,{state:'unknown',ended_at:null});
 expect(current(r)).toEqual([]);
 expect(phases(r)).toMatchObject({queue:'unknown',attempts:'unknown',result:'unknown'});
 expect(flow.taskSteps(r,goalFlow({tasks:[r]}))[2]!.text).toBe('None on record');
 const w=task(98,{state:'unknown',ended_at:null,merge:noMerge('unknown')});
 expect(current(w)).toEqual([]);
 expect(phases(w)).toMatchObject({queue:'unknown',attempts:'unknown',result:'unknown'});
 for(const t of [r,w])expect(Object.values(phases(t))).not.toContain('none');
 // What it did record still shows as past.
 const ran=reviewer(99,{state:'unknown',ended_at:null,attempts:endedAttempts(99,'done'),review:{verdict:'approve',outcome:'approved',findings:null,target:null}});
 expect(phases(ran)).toMatchObject({queue:'past',attempts:'past',result:'past'});
});

test('done without a run: attempt 0 is a past report; with no attempt 0 the run is not on record; nothing is now',()=>{
 const t=reviewer(100,{state:'done',review:{verdict:null,outcome:'no_verdict',findings:null,target:null}});
 const zero=goalFlow({tasks:[t],links:[{from:'attempt:100/0',to:'task:100',kind:'part-of',drawn:false}]});
 expect(current(t,zero)).toEqual([]);
 expect(phases(t,zero)).toMatchObject({queue:'past',attempts:'past',result:'past'});
 expect(phases(t)).toMatchObject({attempts:'unknown',result:'past'});
 expect(flow.taskSteps(t,goalFlow({tasks:[t]}))[2]!.text).toBe('None on record');
 // A pending verdict on a task the hub calls done is not on record, not now.
 const odd=reviewer(101,{state:'done'});
 expect(current(odd,zero)).toEqual([]);
 expect(phases(odd).result).toBe('unknown');
});

// Criteria revisions: the flow names criteria by criterion:KEY/REVISION/INDEX; the card's words are of its own criteria
// revision. They are put together only when both say the same revision.
const crit=(rev:number,i:number)=>`criterion:${key}/${rev}/${i}`;
const cardOf=(o:{criteria?:string[],criteria_more?:number,criteria_revision?:number})=>({criteria:['old words 1','old words 2'],criteria_more:0,...o});
const revFlow=goalFlow({goal:{key,repo,ref:`goal:${key}`,criteria_revision:3},links:[
 {from:'attempt:11/2',to:crit(3,0),kind:'evidence',drawn:false},
 {from:'attempt:12/1',to:crit(3,3),kind:'evidence-stale',drawn:false},
 {from:crit(3,4),to:`goal:${key}`,kind:'part-of',drawn:false},
 {from:crit(3,0),to:crit(2,0),kind:'continues',drawn:false},
 {from:'attempt:10/1',to:crit(2,1),kind:'evidence',drawn:false},
 {from:crit(2,1),to:`goal:${key}`,kind:'part-of',drawn:false},
 {from:'task:11',to:`goal:${key}`,kind:'part-of',drawn:true},
]});

test('criteria of the same revision: the card\'s words bound by index, every current index listed, those past the card said so',()=>{
 const b=flow.criteriaBinding(revFlow,cardOf({criteria_revision:3,criteria_more:1}));
 expect(b.bound).toBe(true);
 expect(b.warning).toBeNull();
 expect(b.rows.map(r=>[r.index,r.label,r.note,r.edges.map(e=>e.state)])).toEqual([
  [0,'old words 1',null,['holds']],
  [1,'old words 2',null,[]],
  [2,null,'not shown on the card',[]],
  [3,null,"beyond the card's 3 criteria",['stale']],
  [4,null,"beyond the card's 3 criteria",[]],
 ]);
});

test('criteria of another revision, or of none said: a warning, numbers with the revision, never the card\'s words',()=>{
 for(const card of [cardOf({criteria_revision:2}),cardOf({})]){
  const b=flow.criteriaBinding(revFlow,card);
  expect(b.bound).toBe(false);
  expect(b.rows.every(r=>r.label===null&&r.note===null&&r.revision===3)).toBe(true);
  // Every current index the flow names, in any link, including those past the card's two criteria; nothing of revision 2.
  expect(b.rows.map(r=>r.index)).toEqual([0,3,4]);
  expect(JSON.stringify(b.rows)).not.toContain('old words');
  expect(b.earlier.map(c=>[c.revision,c.index,c.current,c.edges.map(e=>e.state)])).toEqual([[2,1,false,['past']]]);
 }
 expect(flow.criteriaBinding(revFlow,cardOf({criteria_revision:2})).warning).toBe('The card shows criteria revision 2; this flow is of criteria revision 3. Criteria are listed by number, without the card\'s words or verdicts, which are of another revision.');
 expect(flow.criteriaBinding(revFlow,cardOf({})).warning).toContain('does not say which criteria revision');
 // Not a whole number: cannot be bound either.
 expect(flow.criteriaBinding(revFlow,cardOf({criteria_revision:3.5})).bound).toBe(false);
});

test('historical links: an edge to a criterion of another revision is historical whatever its kind; a current kind alone is not current',()=>{
 const s=flow.linkSummary(revFlow);
 const at=(kind:string,past:boolean)=>s.find(x=>x.kind===kind&&x.past===past)?.n??0;
 // evidence to criterion 2/1 and its part-of are old refs: historical, though their kinds are current ones.
 expect(at('evidence',true)).toBe(1);
 expect(at('evidence',false)).toBe(1);
 expect(at('part-of',true)).toBe(1);
 expect(at('part-of',false)).toBe(2);
 expect(at('continues',true)).toBe(1);
 expect(at('continues',false)).toBe(0);
 expect(flow.historicalEdge(revFlow,{from:'attempt:1/1',to:crit(3,0),kind:'evidence-past',drawn:false})).toBe(true);
 expect(flow.historicalEdge(revFlow,{from:'attempt:1/1',to:crit(3,0),kind:'evidence',drawn:false})).toBe(false);
 // Another goal's criterion is not this goal's, current or past.
 expect(flow.criterionRef(revFlow,'criterion:other/3/0')).toBeNull();
});

test('the evidence view binds through criteriaBinding and says historical, never the card\'s words for another revision',()=>{
 expect(view).toContain('criteriaBinding(f, goal)');
 expect(view).not.toContain('goal.criteria[');
 expect(view).toContain('{b.warning && ');
 expect(view).toContain('(criteria revision {r.revision})');
 expect(view).toContain('{past} historical');
});

test('the card keeps the criteria revision the hub sends, through the hub\'s projection and the board\'s load, and binds by it',async()=>{
 const ledger={key,repo,title:'Revised goal',criteria:['a','b'],priority:1,budget:4,tasks:[11],evidence:[null,null],status:'active',
  next:'',blocker:'',updated_at:T,progress_at:T,revision:5,criteria_revision:3};
 const sent=goalView(ledger)!;
 expect(sent.criteria_revision).toBe(3);
 const answer={scope:'operator',repo:null,goals:[sent,{...sent,key:'old-hub',criteria_revision:undefined},{...sent,key:'odd',criteria_revision:'3'},{...sent,key:'zero',criteria_revision:0}],more:0,partial:null,at:T};
 const s=await page.loadGoals('id','tok',null,fakeFetch(200,JSON.parse(JSON.stringify(answer))).get);
 if(s.kind!=='ready')throw new Error(s.kind);
 const [kept,old,odd,zero]=s.answer.goals;
 expect(kept!.criteria_revision).toBe(3);
 for(const g of [old,odd,zero])expect('criteria_revision' in g!).toBe(false);
 // The flow of criteria revision 3 takes the card's words; the card of an older hub is listed by number with a warning.
 expect(flow.criteriaBinding(revFlow,kept!).bound).toBe(true);
 expect(flow.criteriaBinding(revFlow,kept!).rows[0]!.label).toBe('a');
 expect(flow.criteriaBinding(revFlow,old!).bound).toBe(false);
 expect(flow.criteriaBinding(revFlow,odd!).warning).toContain('does not say which criteria revision');
});
