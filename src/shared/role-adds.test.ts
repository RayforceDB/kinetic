import {expect,test} from 'bun:test';
import {additions,isCopy,withAddition} from './role-adds';

const base=['You are fixing an issue for its maintainers.','','1. Reproduce the bug first, with a test that fails.','2. Change as little as the fix needs and keep the style of the code around it.','3. Run the whole test suite before you finish.','','Say what you ran and what you could not check.'].join('\n');

test('an edited copy keeps its new and its changed lines, without the list indent it stood in',()=>{
 const copy=base.replace('3. Run','   Force a gcc build.\n   Report its version.\n3. Run').replace('Say what you ran','Say in Russian what you ran');
 expect(additions(copy,[base])).toBe('Force a gcc build.\nReport its version.\n\nSay in Russian what you ran and what you could not check.');
 // Again: the same.
 expect(additions(additions(copy,[base]),[base])).toBe(additions(copy,[base]));
});
test('a copy of an older version loses that version\'s lines too; a plain copy adds nothing, spacing aside',()=>{
 const older=base.replace('3. Run','3. Never touch the changelog.\n4. Run');
 expect(additions(`${older}\nForce a gcc build.`,[base,older])).toBe('Force a gcc build.');
 expect(additions(older,[base,older])).toBe('');
 expect(additions(base.replaceAll('\n','  \r\n'),[base])).toBe('');
});
test('a text of its own stays whole, a line it shares included',()=>{
 const own='How we build here:\n\nSay what you ran and what you could not check.\nUse gcc.';
 expect(additions(own,[base])).toBe(own);
});
test('a copy is told by its words, reworded a little or cut down; short texts are none',()=>{
 expect(isCopy(base.replace('maintainers','owners').replace('whole test suite','suite').toUpperCase(),base)).toBe(true);
 expect(isCopy(base.split('\n').slice(0,4).join('\n'),base)).toBe(true);
 expect(isCopy('Fix it.','Fix it.')).toBe(false);
});
test('the addition comes after the hub-wide prompt, named by its project; an empty one adds no words',()=>{
 expect(withAddition('Base.\n',' Use gcc.\n','octo/project')).toBe('Base.\n\nIn octo/project this holds as well, and where it differs from the above it wins:\n\nUse gcc.');
 expect(withAddition('Base.\n','','octo/project')).toBe('Base.\n');
});
