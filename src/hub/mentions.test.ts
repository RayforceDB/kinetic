import {test,expect} from 'bun:test';
import {mentionsIn} from './rooms';

// Mentions inferred from a room message's text (issue #47): source shown in the message is not addressing.

test('quoted POSIX test directives are not mentions',()=>{
 expect(mentionsIn('Add the directive "# @requires posix" to the top of the test.')).toEqual([]);
 expect(mentionsIn('Add the directive “# @requires posix” to the top of the test.')).toEqual([]);
 expect(mentionsIn("Add the directive '# @requires posix' to the top of the test.")).toEqual([]);
 expect(mentionsIn('> # @requires posix\nthat line skips the test elsewhere')).toEqual([]);
});

test('contributor trailers are not mentions',()=>{
 expect(mentionsIn('End the commit with\nCo-authored-by: @octocat <octocat@users.noreply.github.com>\nSigned-off-by: @someone')).toEqual([]);
 expect(mentionsIn('  reviewed-by: @maint')).toEqual([]);
 expect(mentionsIn('Mail noreply@anthropic.com is not a mention either')).toEqual([]);
});

test('inline and fenced code are not mentions',()=>{
 expect(mentionsIn('Use `@requires posix` or ``@skip`` there')).toEqual([]);
 expect(mentionsIn('Like this:\n```sh\n# @requires posix\n@brain\n```\ndone')).toEqual([]);
 expect(mentionsIn('~~~\n@agent:5\n~~~')).toEqual([]);
});

test('direct mentions in mixed text still count, in order, once each',()=>{
 const text='@boss see "# @requires posix" and `@skip`\n```\n@x\n```\n@agent:12 and @brain please; thanks @boss\nSigned-off-by: @nobody';
 expect(mentionsIn(text)).toEqual(['boss','agent:12','brain','boss']);
 expect(mentionsIn("@bob's idea: don't skip it, it's fine")).toEqual(['bob']);
 expect(mentionsIn('ask @maint about the users\' guide')).toEqual(['maint']);
 expect(mentionsIn('@brain, is "fast" right? @boss')).toEqual(['brain','boss']);
});

test('an unmatched quote, backtick or fence hides no genuine address',()=>{
 expect(mentionsIn('He said "wait, then @boss decided')).toEqual(['boss']);
 expect(mentionsIn('“open quote then @boss')).toEqual(['boss']);
 expect(mentionsIn("'tis done, @boss")).toEqual(['boss']);
 expect(mentionsIn('a stray ` then @boss')).toEqual(['boss']);
 expect(mentionsIn('```\nnever closed\n@boss')).toEqual(['boss']);
 expect(mentionsIn('first "line\n@boss" second')).toEqual(['boss']);
});
