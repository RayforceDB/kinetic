import {describe,expect,test} from 'bun:test';
import {deriveChoices,findChoice,isChoices,toChoices} from './choices';

const guid="@maintainers #2207 triage needs a decision on compatibility before anyone writes code. A new GUID encoding (the 16-byte form) changes the generation-2 format. "
 +"Options: (a) only for a GUID column that uses the new encoding, write header_version 2 (src/store/encfmt.h:50). Old readers then refuse that column with a 'version' error, and new readers accept versions 1 and 2. "
 +"(b) Keep the header and add a compatibility note to docs, as was done for the GUID hash index (storage/index.md:599), accepting that old readers misread these columns silently. I recommend (a). Which do you want?";

describe('deriveChoices',()=>{
 test('the GUID question: two options, (a) recommended, details kept, the closing sentences left out',()=>{
  const o=deriveChoices(guid)!;
  expect(o).toHaveLength(2);
  expect(o[0]!.label).toBe('(a) only for a GUID column that uses the new encoding');
  expect(o[0]!.detail).toBe("Write header_version 2 (src/store/encfmt.h:50). Old readers then refuse that column with a 'version' error, and new readers accept versions 1 and 2.");
  expect(o[0]!.recommended).toBe(true);
  expect(o[1]!.label).toBe('(b) Keep the header and add a compatibility note to docs');
  expect(o[1]!.detail).toContain('accepting that old readers misread these columns silently.');
  expect(o[1]!.detail).not.toContain('recommend');
  expect(o[1]!.recommended).toBeUndefined();
 });
 test('a) b) c) on lines, with Recommended: (b)',()=>{
  const o=deriveChoices('Which way should the cache go?\na) keep it in memory\nb) write it to disk; slower to start\nc) drop it\n\nRecommended: (b)')!;
  expect(o.map(x=>x.label)).toEqual(['(a) keep it in memory','(b) write it to disk','(c) drop it']);
  expect(o[1]).toEqual({label:'(b) write it to disk',detail:'Slower to start',recommended:true});
 });
 test('a numbered list of options',()=>{
  const o=deriveChoices('Two options here:\n1. Revert the change\n2. Patch the reader, then release 2.1\nI would recommend 2.')!;
  expect(o.map(x=>x.label)).toEqual(['(1) Revert the change','(2) Patch the reader']);
  expect(o[1]!.recommended).toBe(true);
 });
 test('Option A: / Option B:',()=>{
  const o=deriveChoices('How do we ship this?\nOption A: one release with everything.\nOption B: two releases, the format first.\nMy recommendation is option B.')!;
  expect(o.map(x=>x.label)).toEqual(['(A) one release with everything','(B) two releases']);
  expect(o[1]!.recommended).toBe(true);
 });
 test('a recommendation before the options still marks the right one',()=>{
  const o=deriveChoices('I recommend (b). Options: (a) wait for upstream, (b) vendor the fix.')!;
  expect(o.map(x=>[x.label,!!x.recommended])).toEqual([['(a) wait for upstream',false],['(b) vendor the fix',true]]);
 });
 test('"I recommend a careful look" recommends nothing',()=>{
  const o=deriveChoices('Which do you prefer: (a) rebase, (b) merge? I recommend a careful look first.')!;
  expect(o).toHaveLength(2);
  expect(o.some(x=>x.recommended)).toBe(false);
 });
 test('negatives: no cue, one option, steps, out of order, too many, prose',()=>{
  expect(deriveChoices('Done: (a) fixed the reader (b) added tests.')).toBeUndefined();
  expect(deriveChoices('Which do you want? (a) the fast path.')).toBeUndefined();
  expect(deriveChoices('Steps to reproduce:\n1. build\n2. run the tests')).toBeUndefined();
  expect(deriveChoices('Which one: (a) x, (c) y?')).toBeUndefined();
  expect(deriveChoices('Which one? (a) one (b) two (c) three (d) four (e) five (f) six (g) seven')).toBeUndefined();
  expect(deriveChoices('Which option fits version 1. and 2. best, do you think?')).toBeUndefined();
  expect(deriveChoices('Please decide; see src/a.c (line 3) and b) the log.')).toBeUndefined();
  expect(deriveChoices('')).toBeUndefined();
 });
 test('six at most',()=>{
  const seven='Choose one:\n'+[1,2,3,4,5,6,7].map(n=>`${n}. option number ${n}`).join('\n');
  expect(deriveChoices(seven)).toBeUndefined();
  const six='Choose one:\n'+[1,2,3,4,5,6].map(n=>`${n}. option number ${n}`).join('\n');
  expect(deriveChoices(six)).toHaveLength(6);
 });
});

describe('isChoices and toChoices',()=>{
 test('strings and objects, at most one recommended, unique labels, sane sizes',()=>{
  expect(isChoices(['yes','no'])).toBe(true);
  expect(isChoices([{label:'Ship',detail:'Today',recommended:true},'Wait'])).toBe(true);
  expect(isChoices([{label:'a',recommended:true},{label:'b',recommended:true}])).toBe(false);
  expect(isChoices(['a','A'])).toBe(false);
  expect(isChoices([])).toBe(false);
  expect(isChoices(Array.from({length:9},(_,i)=>String(i)))).toBe(false);
  expect(isChoices([{label:'x'.repeat(201)}])).toBe(false);
  expect(isChoices([{label:'x',detail:'y'.repeat(2001)}])).toBe(false);
  expect(isChoices([{label:'x',extra:1}])).toBe(false);
  expect(isChoices([{label:' '}])).toBe(false);
 });
 test('toChoices normalizes the old form',()=>{
  expect(toChoices(['approve','deny'])).toEqual([{label:'approve'},{label:'deny'}]);
  expect(toChoices([{label:' Ship ',detail:'',recommended:false}])).toEqual([{label:'Ship'}]);
  expect(toChoices('x')).toBeUndefined();
  expect(findChoice([{label:'Ship'}],' ship ')?.label).toBe('Ship');
 });
});
