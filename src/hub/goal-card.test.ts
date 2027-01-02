import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {goalView,type LedgerGoal} from './goal-board';
import * as page from '../../board/src/goals';

// The goal card (board/src/goals.ts, board/src/views/goals.tsx): verdicts and findings per criterion, accepted against
// all, what is left and who acts next. The hub's answer may or may not carry verdict, finding and next_actor; both are
// read. Goals, tasks and findings are all synthetic.

const T=1_800_000_000_000;
type Ev=page.CriterionEvidence;
const valid=(task:number,o:Partial<Ev>={}):Ev=>({state:'valid',task,attempt:1,...o});
const stale=(task:number,o:Partial<Ev>={}):Ev=>({state:'stale',task,attempt:1,...o});
const missing=(o:Partial<Ev>={}):Ev=>({state:'missing',task:null,attempt:null,...o});
function card(evidence:Ev[],o:Partial<page.GoalView>={}):page.GoalView{
 const count={missing:0,valid:0,stale:0};
 for(const e of evidence)count[e.state]++;
 return {key:'g-card',repo:'octo/alpha',title:'Synthetic goal',criteria:evidence.map((_,i)=>`criterion ${i}`),criteria_more:0,priority:1,
  evidence,evidence_count:count,done_stale:false,status:'active',next:'Write the parser test',blocker:'',
  tasks:[11],tasks_more:0,budget:4,used:1,full:false,updated_at:T,progress_at:T,revision:1,...o};
}
const src=readFileSync(join(import.meta.dir,'../../board/src/views/goals.tsx'),'utf8');

test('an answer without verdicts: a current report is reported, not checked, and never counted as accepted',()=>{
 // What today's hub sends: evidence with state, task and attempt only, and no next_actor.
 const ledger={key:'g-old-api',repo:'octo/alpha',title:'Old API',criteria:['a','b','c'],priority:1,budget:4,tasks:[11,12],
  evidence:[{task:11,attempt:1,stale:null},{task:12,attempt:2,stale:'newer attempt'},null],
  status:'active',next:'Profile the parser',blocker:'',updated_at:T,progress_at:T,revision:1} as LedgerGoal;
 const g=goalView(ledger)! as page.GoalView;
 expect(g.evidence.map(e=>page.criterionMark(e).mark)).toEqual(['unchecked','stale','missing']);
 expect(page.markLabel.unchecked).toBe('Reported, not checked');
 expect(page.acceptedLine(g)).toBe('0 of 3 criteria accepted');
 expect(page.gapsLine(g)).toBe('Left: 1 missing · 1 stale · 1 not checked');
 expect(page.nextActor(g)).toEqual({actor:null,who:'not recorded'});
});

test('verdicts: accepted counts, partial and rejected are gaps with their finding; missing and stale win over any verdict',()=>{
 const g=card([
  valid(11,{verdict:'accepted',finding:'p95 is 1.4 s on the synthetic load'}),
  valid(12,{verdict:'partial',finding:'Covers reads, not writes'}),
  valid(13,{verdict:'rejected',finding:'The benchmark ran on one row'}),
  valid(14,{verdict:null}),
  stale(15,{verdict:'accepted',finding:'old finding about attempt 1'}),
  missing({verdict:'accepted',finding:'should not show'}),
 ]);
 expect(g.evidence.map(page.criterionMark)).toEqual([
  {mark:'accepted',finding:'p95 is 1.4 s on the synthetic load'},
  {mark:'partial',finding:'Covers reads, not writes'},
  {mark:'rejected',finding:'The benchmark ran on one row'},
  {mark:'unchecked',finding:''},
  {mark:'stale',finding:''},
  {mark:'missing',finding:''},
 ]);
 expect(page.acceptedLine(g)).toBe('1 of 6 criteria accepted');
 expect(page.gapsLine(g)).toBe('Left: 1 missing · 1 stale · 1 rejected · 1 partial · 1 not checked');
 const done=card([valid(1,{verdict:'accepted'}),valid(2,{verdict:'accepted'})]);
 expect(page.acceptedLine(done)).toBe('2 of 2 criteria accepted');
 expect(page.gapsLine(done)).toBe('Nothing left: every criterion is accepted');
 expect(page.acceptedLine(card([valid(1,{verdict:'accepted'})]))).toBe('1 of 1 criterion accepted');
 expect(page.gapsLine(card([]))).toBe('No criteria recorded');
});

test('an unknown verdict is not checked; a finding is one clipped line of text',()=>{
 expect(page.criterionMark(valid(1,{verdict:'approved' as page.Verdict})).mark).toBe('unchecked');
 expect(page.criterionMark(valid(1,{verdict:'accepted',finding:42 as unknown as string}))).toEqual({mark:'accepted',finding:''});
 expect(page.findingText('  two\nlines\u0000and more  ')).toBe('two lines and more');
 const long=page.findingText('x'.repeat(500));
 expect([...long].length).toBe(page.FINDING_MAX);
 expect(long.endsWith('…')).toBe(true);
});

test('criteria past the clip: the accepted count says so when a reported criterion is not shown',()=>{
 // 3 sent (one accepted); 5 more not sent, of which 2 are reported: their verdicts are unknown.
 const g=card([valid(1,{verdict:'accepted'}),valid(2,{verdict:'rejected'}),missing()],
  {criteria_more:5,evidence_count:{valid:4,stale:1,missing:3}});
 expect(page.acceptedLine(g)).toBe('At least 1 of 8 criteria accepted');
 expect(page.gapsLine(g)).toBe('Left: 3 missing · 1 stale · 1 rejected · 2 not shown, verdict unknown');
 // Every criterion left out is missing or stale: the count is exact.
 const exact=card([valid(1,{verdict:'accepted'})],{criteria_more:2,evidence_count:{valid:1,stale:1,missing:1}});
 expect(page.acceptedLine(exact)).toBe('1 of 3 criteria accepted');
 expect(page.gapsLine(exact)).toBe('Left: 1 missing · 1 stale');
 expect(src).toContain('moreLine(g.criteria_more, "criterion", "criteria")');
});

test('who acts next: lead, advisor, a person or a worker; anything else is not recorded',()=>{
 const who=(a:unknown)=>page.nextActor(card([],{next_actor:a as page.NextActor}));
 expect(['lead','advisor','person','worker'].map(a=>who(a).who)).toEqual(['Lead','Advisor','A person','A worker']);
 for(const a of [null,undefined,'lead-bot','',3])expect(who(a)).toEqual({actor:null,who:'not recorded'});
 // With the next step or the blocker beside it.
 const blocked=card([],{status:'blocked',blocker:'Waiting on the schema decision',next_actor:'person'});
 expect(page.nowLine(blocked)).toEqual({label:'Blocked',text:'Waiting on the schema decision'});
 expect(src).toContain('Who acts next:');
 expect(src).toContain('{actor.who}');
});

test('the card draws verdicts and findings as text, links no report, and keeps the stale warning and session checks',()=>{
 expect(src).toContain('markLabel[mark]');
 expect(src).toContain('{finding && <span className="goal-finding">{finding}</span>}');
 expect(src).not.toContain('dangerouslySetInnerHTML');
 // The only links are to the project and its tasks, as before: nothing points at a report or the hub's private API.
 const links=[...src.matchAll(/<Link to=\{(\w+)\(/g)].map(m=>m[1]);
 expect(new Set(links)).toEqual(new Set(['projectPath','taskPath']));
 expect(src).not.toMatch(/href=\{[^}]*(report|private|evidence)/i);
 expect(src).toContain('role="alert">{stale}');
 expect(src).toContain('open={!!stale}');
 expect(src).toContain('<GoalsPage key={m.key}');
 expect(src).toContain('const shown = shownFor(state, id);');
 expect(src).toContain('Private to operators and maintainers');
 // Styles for the card are scoped to it.
 const css=readFileSync(join(import.meta.dir,'../../board/src/style.css'),'utf8');
 const rules=css.split('\n').filter(l=>/goal-(mark|finding|gaps|criteria|actor)/.test(l));
 expect(rules.length).toBeGreaterThan(0);
 for(const r of rules)if(!r.startsWith('/*'))expect(r.startsWith('.goal-card ')).toBe(true);
});

test('the page still asks with the session token, uncached, and keeps what comes back for that identity',async()=>{
 const sent:RequestInit[]=[];
 const body={scope:'maintainer',repo:null,goals:[card([valid(1,{verdict:'accepted',finding:'ok'})],{next_actor:'lead'})],more:0,partial:null,at:T};
 const fake=(async(_:string,init:RequestInit)=>{sent.push(init);return Response.json(body)}) as unknown as typeof fetch;
 const s=await page.loadGoals('id-1','csrf-1',null,fake);
 expect(s.kind).toBe('ready');
 expect(sent[0]).toMatchObject({credentials:'same-origin',cache:'no-store',headers:{'x-kinetic-csrf':'csrf-1'}});
 expect(page.shownFor(s,'id-2')).toEqual({kind:'loading',id:'id-2'});
});

test('unknown evidence or inconsistent counts cannot imply acceptance',()=>{
 const g=card([valid(1,{verdict:'accepted',finding:'not for display'})]);
 g.evidence[0]!.state='unknown' as Ev['state'];
 expect(page.criterionMark(g.evidence[0]!)).toEqual({mark:'missing',finding:''});
 expect(page.gapsLine(g)).not.toContain('every criterion is accepted');
 g.evidence_count={missing:0,valid:0,stale:1};
 expect(page.acceptedLine(g)).not.toContain('1 of 1');
 g.evidence_count={missing:0,valid:0,stale:0};
 expect(page.gapsLine(g)).toContain('inconsistent');
});

test('completed cards ignore stale actors and display a full safe finding',()=>{
 expect(page.nextActor(card([],{status:'done',next_actor:'worker'})).actor).toBeNull();
 expect(page.findingText('a\u202eb\u0085c')).toBe('a b c');
 expect(page.findingText('x'.repeat(280))).toBe('x'.repeat(280));
});
