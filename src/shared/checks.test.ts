import {expect,test} from 'bun:test';
import {checkedOf,checkedText,checksSaid,isTestPath} from './checks';

test('CHECK lines: plain, in a list or in backticks; each once, three at most, none from a fenced example',()=>{
 expect(checksSaid('Fixed.\n\nCHECK: bun test a\n- `CHECK: make && ./t io`\nCHECK: `x y`\nCHECK: bun test a\nCHECK: fourth')).toEqual(['bun test a','make && ./t io','x y']);
 expect(checksSaid('```\nCHECK: no\n```\nsee CHECK: no\nCHECKED: no\nCHECK:')).toEqual([]);
 expect(checksSaid(null)).toEqual([]);
});
test('what a node reports is taken only in its form',()=>{
 const c=[{command:'a',with:'pass',without:'fail'}];
 expect(checkedOf(c)).toEqual(c as any);
 for(const bad of [undefined,{},[{command:'a'}],[{command:'',with:'pass'}],[{command:'a',with:'ok'}],[{command:'a',with:'fail',output:'x'.repeat(5000)}],Array(4).fill(c[0])])expect(checkedOf(bad)).toEqual([]);
});
test('test paths and the words for a reviewer',()=>{
 for(const p of ['test/a.c','src/a.test.ts','test_io.py','a/spec/x.rb','io_test.go'])expect(isTestPath(p)).toBe(true);
 for(const p of ['src/latest/a.c','src/contest.ts','testing.md'])expect(isTestPath(p)).toBe(false);
 expect(checkedText([])).toBe('');
 expect(checkedText([{command:'t',with:'pass',without:'pass'}])).toContain('proves nothing');
 expect(checkedText([{command:'t',with:'fail',output:'boom'}])).toContain('boom');
});
