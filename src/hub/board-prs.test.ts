import {expect, test} from 'bun:test';
import {prsTitle} from '../../board/src/format';

// A project's pull requests title (board/src/views/prs.tsx): a failed read keeps the query's last answer, whose counts are old.
const pr=(ready:boolean)=>({ready_to_merge:ready});

test('the title counts pull requests and those ready, from an answer that stands',()=>{
 expect(prsTitle([pr(true),pr(true),pr(false)],'')).toBe('Pull requests · 3, 2 ready');
 expect(prsTitle([pr(false)],'')).toBe('Pull requests · 1');
 expect(prsTitle([],'')).toBe('Pull requests · 0');
 expect(prsTitle(null,'')).toBe('Pull requests');
});
test('a failed refresh shows no count from the answer before it',()=>{
 expect(prsTitle([pr(true),pr(true),pr(false)],'GitHub did not answer')).toBe('Pull requests');
 expect(prsTitle(null,'Could not reach the hub')).toBe('Pull requests');
});
