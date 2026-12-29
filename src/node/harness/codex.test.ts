import {test,expect} from 'bun:test';
import {codex,finalReport} from './codex';
import {clip} from '../agent-run';
import {limits} from '../../shared/bus';
import {verdictOf} from '../../shared/verdict';
import type {JournalEntry} from '../../shared/bus';

// #381: every final answer of a Codex turn is the report, in order and once; commentary never is.
type Msg=[id:string,phase:string|undefined,text:string];
function turn(messages:Msg[],end:JournalEntry={type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}){
 const p=codex.parser(()=>new Date(2026,11,15,10,0)),out=[];
 for(const [id,phase,text] of messages)out.push(...p.see({type:'item.completed',item:{id,type:'agent_message',text,...phase===undefined?{}:{phase}}}));
 // A tool between them, with output that is never the report.
 out.push(...p.see({type:'item.completed',item:{id:'tool',type:'command_execution',command:'cat secret',aggregated_output:'PRIVATE tool output',exit_code:0,status:'completed'}}));
 out.push(...p.see(end),...p.end?.()??[]);
 return out.filter(s=>s.kind==='final') as {kind:'final',text:string,error:boolean}[];
}
const blockers='## Findings\n\n1. A.\n2. B.\n3. C.\n4. D.\n5. E.\n\nRAN: bun test (5 failing)\nVERDICT: changes';
const ack='Confirmed: the empty filter is a sixth case.\n\nRAN: bun test filter\nVERDICT: changes';

test('two explicit finals with commentary between and a replayed item are the report, in order, once',()=>{
 const [f]=turn([['item_0','commentary','progress'],['item_1','final_answer',blockers],['item_2','commentary','still checking'],
  ['item_1','final_answer',blockers],['item_3','final_answer',ack],['item_3','final_answer',ack]]);
 expect(f!.error).toBe(false);
 expect(f!.text).toBe('## Findings\n\n1. A.\n2. B.\n3. C.\n4. D.\n5. E.\n\nRAN: bun test (5 failing)\n\n'+ack);
 for(const x of ['progress','still checking','PRIVATE','cat secret'])expect(f!.text).not.toContain(x);
 expect(f!.text.match(/VERDICT/g)).toHaveLength(1);
 expect(verdictOf(f!.text)).toBe('changes');
});

test('a design contract and its addendum, neither with a verdict, are both kept; a hub line repeated later is kept once, in the later answer',()=>{
 const [f]=turn([['a','final_answer','## Callback contract\n\nThe callback runs once.\nPATHS: src/a.ts'],['b','commentary','recovering'],
  ['c','final_answer','## Recovery addendum\n\nAfter a restart it runs again.\nPATHS: src/a.ts']]);
 expect(f!.text).toBe('## Callback contract\n\nThe callback runs once.\n\n## Recovery addendum\n\nAfter a restart it runs again.\nPATHS: src/a.ts');
 expect(verdictOf(f!.text)).toBeNull();
});

test('one answer is the report as it was; an explicit final goes before unphased messages; without one the last unphased one is',()=>{
 const one='Fine.\nVERDICT: approve (it can be merged as it is)';
 expect(turn([['a','commentary','looking'],['b','final_answer',one]])[0]!.text).toBe(one);
 expect(turn([['a',undefined,'older'],['b','final_answer','explicit'],['c',undefined,'unphased later']])[0]!.text).toBe('explicit');
 expect(turn([['a',undefined,'first'],['b','commentary','note'],['c',undefined,'last unphased']])[0]!.text).toBe('last unphased');
 // Commentary alone is no report.
 expect(turn([['a','commentary','I will now read the code.']])[0]).toEqual({kind:'final',text:'',error:false});
});

test('the last explicit verdict decides in either direction; an approval or a request for changes is never carried past it by mistake',()=>{
 const report=(...answers:string[])=>finalReport(answers);
 // Changes, then approve: the approval governs, and the earlier verdict line is gone.
 let r=report('Two blockers.\nVERDICT: changes','Both were misreadings.\nRAN: bun test\nVERDICT: approve');
 expect(verdictOf(r)).toBe('approve');expect(r).not.toContain('VERDICT: changes');expect(r).toContain('Two blockers.');
 // Approve, then changes.
 r=report('Looks fine.\nVERDICT: approve','A crash on empty input.\nVERDICT: changes');
 expect(verdictOf(r)).toBe('changes');expect(r).not.toMatch(/VERDICT: approve/);
 // Approve, then no verdict: withheld, and visibly so.
 r=report('Looks fine.\nVERDICT: approve','One more thing I noticed.');
 expect(verdictOf(r)).toBeNull();expect(r).not.toMatch(/VERDICT/);expect(r.trimEnd().split('\n').at(-1)).toContain('approval is withheld');
 // Changes, then no verdict: the request stands.
 r=report('A crash.\nVERDICT: changes','Also the docs.');
 expect(verdictOf(r)).toBe('changes');expect(r.trimEnd().split('\n').at(-1)).toBe('VERDICT: changes');
 // Changes, then a verdict only quoted mid-answer: not promoted, the request stands.
 r=report('A crash.\nVERDICT: changes','If fixed it would be\nVERDICT: approve\nbut it is not yet.');
 expect(verdictOf(r)).toBe('changes');
 // Approve, then a quoted approval mid-answer: no approval.
 expect(verdictOf(report('Fine.\nVERDICT: approve','Would be VERDICT: approve\nVERDICT: approve on reflection, maybe\nnot sure.'))).toBeNull();
 // A last answer that approves and asks for changes: changes; approves and comments: withheld.
 r=report('First.\nVERDICT: approve','VERDICT: changes\nOn second thought fine.\nVERDICT: approve');
 expect(verdictOf(r)).toBe('changes');expect(r).toContain('the request for changes stands');
 r=report('First.\nVERDICT: changes','VERDICT: comment\nVERDICT: approve');
 expect(verdictOf(r)).toBeNull();expect(r).toContain('the approval is withheld');
 // Comment, then none: the comment stands.
 expect(verdictOf(report('Unsure.\nVERDICT: comment','More notes.'))).toBe('comment');
 // Identical answers under different ids are one.
 expect(report('Same.\nVERDICT: approve','Same.\nVERDICT: approve')).toBe('Same.\nVERDICT: approve');
});

test('cut to the node limit, the report shows the cut and keeps the deciding verdict, never a superseded approval',()=>{
 const big='x'.repeat(limits.output);
 for(const [answers,want] of [[[`${big}\nVERDICT: approve`,'A crash.\nVERDICT: changes'],'changes'],
  [[`${big}\nVERDICT: changes`,'Fixed by the second look.\nVERDICT: approve'],'approve'],
  [[`${big}\nVERDICT: approve`,'Another note.'],null]] as const){
  const out=clip(finalReport([...answers]),limits.output);
  expect(Buffer.byteLength(out)).toBeLessThanOrEqual(limits.output);
  expect(out).toContain('…[cut to fit]');
  expect(verdictOf(out)).toBe(want);
  if(want!=='approve')expect(out).not.toMatch(/VERDICT: approve/);
 }
});

test('a failed turn or a usage limit after final answers is a failure, not a report',()=>{
 const finals:Msg[]=[['a','final_answer','Fine.\nVERDICT: approve'],['b','final_answer','Still fine.\nVERDICT: approve']];
 expect(turn(finals,{type:'turn.failed',error:{message:'stream disconnected'}})).toEqual([{kind:'final',text:'stream disconnected',error:true}]);
 const quota="You've hit your usage limit. Try again at 3:45 PM.";
 const p=codex.parser(()=>new Date(2026,11,15,10,0));
 for(const [id,phase,text] of finals)p.see({type:'item.completed',item:{id,type:'agent_message',text,phase}});
 const out=[...p.see({type:'error',message:quota}),...p.see({type:'turn.failed',error:{message:quota}})];
 expect(out.map(s=>s.kind)).toEqual(['final','quota']);
 expect(out[0]).toMatchObject({error:true});
 // The CLI ended with finals and no turn.completed: its error is the end, no report.
 const q=codex.parser(()=>new Date(2026,11,15,10,0));
 for(const [id,phase,text] of finals)q.see({type:'item.completed',item:{id,type:'agent_message',text,phase}});
 q.see({type:'error',message:'boom'});
 expect(q.end?.()).toEqual([{kind:'final',text:'boom',error:true}]);
});

// Review of revision 2: the decision comes from every distinct answer before repeats are left out; the report gives
// that one verdict, read as the hub reads it, as its short last line, so cutting it to fit keeps it.
test('three distinct answers: the last verdict decides in either direction, repeats or replays notwithstanding',()=>{
 const changes='VERDICT: changes',approve='RAN: bun test\nVERDICT: approve';
 let [f]=turn([['a','final_answer',changes],['b','final_answer',approve],['c','final_answer',changes]]);
 expect(verdictOf(f!.text)).toBe('changes');expect(f!.text).not.toMatch(/VERDICT: approve/);expect(f!.text).toBe('RAN: bun test\nVERDICT: changes');
 [f]=turn([['a','final_answer',approve],['b','final_answer',changes],['c','final_answer',approve]]);
 expect(verdictOf(f!.text)).toBe('approve');expect(f!.text).toBe('RAN: bun test\nVERDICT: approve');
 // The same verdictless answer twice after an approval: withheld.
 [f]=turn([['a','final_answer','Fine.\n'+approve],['b','final_answer','One more note.'],['c','final_answer','One more note.']]);
 expect(verdictOf(f!.text)).toBeNull();expect(f!.text).not.toMatch(/VERDICT/);expect(f!.text).toContain('approval is withheld');
 // A replayed item is the same answer, not a later one: changes, approve, changes replayed is approve.
 [f]=turn([['a','final_answer','A crash.\n'+changes],['b','final_answer','Not a crash.\n'+approve],['a','final_answer','A crash.\n'+changes]]);
 expect(verdictOf(f!.text)).toBe('approve');expect(f!.text).toBe('A crash.\n\nNot a crash.\nRAN: bun test\nVERDICT: approve');
});

test('a verdict in Markdown emphasis is a verdict: a conflict with it is not an approval, and no superseded verdict line stays',()=>{
 let r=finalReport(['first','VERDICT: changes\n__VERDICT: approve__']);
 expect(verdictOf(r)).toBe('changes');expect(r).not.toMatch(/approve__/);expect(r).toContain('the request for changes stands');
 r=finalReport(['Looks fine.\n__VERDICT: approve__','A crash.\nVERDICT: changes']);
 expect(verdictOf(r)).toBe('changes');expect(r).not.toMatch(/approve/);expect(r).toBe('Looks fine.\n\nA crash.\nVERDICT: changes');
 // The deciding answer itself approves, then asks for changes: changes, its approval line gone.
 r=finalReport(['first','RAN: x\nVERDICT: approve\nOn second thought:\n**VERDICT: changes**']);
 expect(verdictOf(r)).toBe('changes');expect(r).not.toMatch(/approve/);
 // An answer that approves after a request for changes, in emphasis, also approves.
 r=finalReport(['A crash.\nVERDICT: changes','Not one.\nRAN: bun test\n*VERDICT: approve*']);
 expect(verdictOf(r)).toBe('approve');expect(r).not.toMatch(/changes/);
});

test('cut to the node limit after a signature, a long verdict line or multibyte text, the deciding verdict survives',()=>{
 const cut=(...answers:string[])=>{const out=clip(finalReport(answers),limits.output);expect(Buffer.byteLength(out)).toBeLessThanOrEqual(limits.output);expect(out).toContain('…[cut to fit]');expect(out).not.toContain('\uFFFD');return out};
 // The review's case: 262,144 x and an approval, then a correction with a signature after its verdict.
 let out=cut(`${'x'.repeat(limits.output)}\nVERDICT: approve`,'Correction\nVERDICT: changes\nsigned');
 expect(verdictOf(out)).toBe('changes');expect(out).not.toMatch(/VERDICT: approve/);expect(out.split('\n').at(-1)).toBe('VERDICT: changes');
 // A verdict line over clip's 512-byte tail allowance.
 out=cut(`${'x'.repeat(limits.output)}\nVERDICT: approve`,`Correction\nVERDICT: changes (${'y'.repeat(600)})`);
 expect(verdictOf(out)).toBe('changes');
 // Multibyte text, cut mid-character.
 out=cut(`${'é😀'.repeat(limits.output/5)}\nRAN: x\nVERDICT: changes`,'Fixed.\nRAN: y\nVERDICT: approve');
 expect(verdictOf(out)).toBe('approve');expect(out).not.toMatch(/changes/);
 // An approval with a signature after it is none, as the hub reads one alone: the request for changes stands.
 out=cut(`${'é😀'.repeat(limits.output/5)}\nRAN: x\nVERDICT: changes`,'Fixed.\nRAN: y\nVERDICT: approve\n— the reviewer');
 expect(verdictOf(out)).toBe('changes');expect(out).not.toMatch(/approve/);
 // A changes request that only stands (the last answer gives none): still the last line.
 out=cut(`${'x'.repeat(limits.output)}\nVERDICT: changes`,'Also the docs.\nsigned');
 expect(verdictOf(out)).toBe('changes');
});

test('a repeated FINDING is kept once, in the later answer, with its evidence; none is left without its FINDING',()=>{
 const r=finalReport(['FINDING: low a.ts:1 — slow\nold evidence\nmore old evidence\n\nRest of the first.','Second.\n\nFINDING: low a.ts:1 — slow\nnew evidence\n\nVERDICT: comment']);
 expect(r).toBe('Rest of the first.\n\nSecond.\n\nFINDING: low a.ts:1 — slow\nnew evidence\nVERDICT: comment');
});

test('a whitespace-only single answer is passed on as it is',()=>{
 expect(turn([['a','final_answer',' \n ']])[0]!.text).toBe(' \n ');
});

// Review of revision 3: codex-cli 0.177 documents partial_answer as stable answer text that more output may follow
// (protocol MessagePhase::PartialAnswer), not commentary. Fixtures, not a captured session: no live phases were seen.
test('a partial answer is answer text: kept in order with the finals, alone the report, its verdict counted',()=>{
 // Partial only: the report as it was given.
 expect(turn([['c','commentary','looking'],['a','partial_answer',blockers]])[0]!.text).toBe(blockers);
 // #381's loss through a partial answer: the five blockers, then an acknowledgment, both kept, commentary not.
 let [f]=turn([['c','commentary','progress'],['a','partial_answer',blockers],['d','commentary','still checking'],['b','final_answer',ack]]);
 expect(f!.text).toBe('## Findings\n\n1. A.\n2. B.\n3. C.\n4. D.\n5. E.\n\nRAN: bun test (5 failing)\n\n'+ack);
 for(const x of ['progress','still checking','PRIVATE'])expect(f!.text).not.toContain(x);
 // Changed verdicts in either direction, partial or final.
 [f]=turn([['a','partial_answer','Five blockers.\nVERDICT: changes'],['b','final_answer','Confirmed empty case.\nVERDICT: approve']]);
 expect(f!.text).toBe('Five blockers.\n\nConfirmed empty case.\nVERDICT: approve');
 [f]=turn([['a','final_answer','Fine.\nVERDICT: approve'],['b','partial_answer','A crash.\nVERDICT: changes']]);
 expect(verdictOf(f!.text)).toBe('changes');expect(f!.text).not.toMatch(/approve/);
 // A verdictless partial answer after an approval withholds it.
 [f]=turn([['a','final_answer','Fine.\nVERDICT: approve'],['b','partial_answer','One more note.']]);
 expect(verdictOf(f!.text)).toBeNull();expect(f!.text).toContain('approval is withheld');
 // Commentary alone is still no report.
 expect(turn([['c','commentary','progress']])[0]!.text).toBe('');
});

test('a replayed item id keeps its first place, its latest text; the same text under a new id is a later answer',()=>{
 const approve='Not a crash.\nVERDICT: approve',changes='A crash.\nVERDICT: changes';
 // approve (a), changes (b), a replayed: changes decides.
 let [f]=turn([['a','final_answer',approve],['b','partial_answer',changes],['a','final_answer',approve]]);
 expect(verdictOf(f!.text)).toBe('changes');expect(f!.text).toBe('Not a crash.\n\nA crash.\nVERDICT: changes');
 // The same approval under a new id (c): it decides, its text kept once, where it was first given.
 [f]=turn([['a','final_answer',approve],['b','partial_answer',changes],['c','final_answer',approve]]);
 expect(verdictOf(f!.text)).toBe('approve');expect(f!.text).toBe('Not a crash.\n\nA crash.\nVERDICT: approve');
 // A replay whose text changed: the new text, in the item's first place.
 [f]=turn([['a','partial_answer','Draft.\nVERDICT: approve'],['b','final_answer','A crash.\nVERDICT: changes'],['a','final_answer','Draft, revised.\nVERDICT: approve']]);
 expect(verdictOf(f!.text)).toBe('changes');expect(f!.text).toBe('Draft, revised.\n\nA crash.\nVERDICT: changes');
});
