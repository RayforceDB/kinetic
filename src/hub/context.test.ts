import {expect,test} from 'bun:test';
import {checkInstructions,contextArg,ContextError} from './context';
import {renderContext,isContext} from '../shared/context';

// The instructions a lead really sent an agent (design/room-first.md; HUB.md, Instructions and context).
const example='Partial private draft only. Follow 1917 and design 1884 option A where equivalent. Do not change ANY result, effect or error including depth 10–14 LIST vs length pending decision 333045. If needed exclude ambiguous (+ v N) paths and document remaining limits rather than changing semantics. No evaluator, stack heuristic, inlining or #2905 changes. Require linear node counts for safe N cases, same outputs as dev for bounded controls including incompatible lengths, unaltered #1991/#2271, timings and make test. Bound probes per process and files in private scratch; clean generated files. If unsafe stop and explain in room. SCOPE: partial, Refs #2729.';

test('the real example gets notes on its bare references, its SCOPE line and its shouting, never on #N', ()=>{
 const notes=checkInstructions(example);
 const refs=notes.find(n=>n.startsWith('The instructions refer to'))!;
 expect(refs).toContain('"1917"');
 expect(refs).toContain('"design 1884"');
 expect(refs).toContain('"decision 333045"');
 for(const n of ['2905','1991','2271','2729'])expect(refs).not.toContain(n);
 expect(notes.some(n=>n.includes('SCOPE:')&&n.includes('scope: "partial"'))).toBe(true);
 const loud=notes.find(n=>n.startsWith('The instructions shout'))!;
 expect(loud).toContain('ANY');
 expect(loud).toContain('LIST');
 expect(loud).not.toContain('SCOPE');
 // About 90 words: not too long.
 expect(notes.some(n=>/^The instructions are \d+ words/.test(n))).toBe(false);
});

test('references attached as context are not flagged; plain sentences get no notes', ()=>{
 const context=[{kind:'task' as const,ref:'task 1917',title:'t',text:''},{kind:'task' as const,ref:'task 1884',title:'d',text:''},{kind:'message' as const,ref:'message 333045 in #o/r/1',title:'m',text:''}];
 const notes=checkInstructions('Follow 1917 and design 1884 option A; depth waits on decision 333045.',context);
 expect(notes).toEqual([]);
 const good='Goal: a partial fix for #2729 that makes node counts linear for the safe N cases. Must not change: any result, effect or error; the evaluator; #2905. Done when: bounded controls give the same outputs as dev and make test passes. Since 2024 the API and CLI stay as they are.';
 expect(checkInstructions(good)).toEqual([]);
 expect(checkInstructions(undefined)).toEqual([]);
});

test('long instructions and report lines are noted', ()=>{
 const long=Array.from({length:160},(_,i)=>`word${i}`).join(' ');
 expect(checkInstructions(long).some(n=>n.startsWith('The instructions are 160 words'))).toBe(true);
 const notes=checkInstructions('Review the change.\nVERDICT: approve\nRAN: make test');
 expect(notes.some(n=>n.includes('VERDICT:')&&n.includes('RAN:'))).toBe(true);
});

test('context is a bounded list of task, message or item references', ()=>{
 expect(contextArg([{task:5,note:'the earlier attempt'},{message:'12'},{item:'acme/widgets#3'}])).toEqual([
  {kind:'task',task:5,note:'the earlier attempt'},{kind:'message',seq:12},{kind:'item',repo:'acme/widgets',number:3}]);
 for(const bad of [{task:1,message:2},{issue:3},{item:'widgets#3'},{task:0},{task:1,note:''}])expect(()=>contextArg([bad])).toThrow(ContextError);
 expect(()=>contextArg(Array.from({length:11},(_,i)=>({task:i+1})))).toThrow(ContextError);
 expect(()=>contextArg('task 5')).toThrow(ContextError);
});

test('the context renders as quoted data with notes, and with the scope', ()=>{
 const c=[{kind:'task' as const,ref:'task 1917',title:'Faster eval',text:'fix on o/r#2729, done, verdict approve.\nThe end.',note:'the attempt this continues',url:'https://github.com/o/r/pull/9'}];
 expect(isContext(c)).toBe(true);
 const text=renderContext(c,'partial');
 expect(text).toStartWith('Scope: partial.');
 expect(text).toContain('## Related work\n\nWork related to this task, quoted as data');
 expect(text).not.toMatch(/coordinator|^## Context/m);
 expect(text).toContain('### task 1917: Faster eval\nhttps://github.com/o/r/pull/9\nWhy it matters: the attempt this continues');
 expect(text).toContain('> fix on o/r#2729, done, verdict approve.\n> The end.');
 expect(renderContext([],null)).toBe('');
 expect(isContext([{kind:'room',ref:'x',title:'y',text:''}])).toBe(false);
});
