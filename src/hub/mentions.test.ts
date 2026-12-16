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

test('mixed markdown: a ``` line with more backticks is inline code, fences close with as many or more, CRLF lines',()=>{
 expect(mentionsIn('```x``` then @boss\nmore\n```\ncode\n```')).toEqual(['boss']);
 expect(mentionsIn('```\n@x\n````\n@boss')).toEqual(['boss']);
 expect(mentionsIn('````\n@x\n```\n@y\n````\n@boss')).toEqual(['boss']);
 expect(mentionsIn('```\n@x\n~~~\n@y\n```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('```js\r\n@x\r\n```\r\n@boss\r\n')).toEqual(['boss']);
 expect(mentionsIn('> quoted @x\r\n@boss "@y"\r\nAcked-by: @z\r\n')).toEqual(['boss']);
 expect(mentionsIn('``a ` @x`` @boss ` stray')).toEqual(['boss']);
 expect(mentionsIn('`` `@x` `` and ``` ``@y`` ``` then @boss')).toEqual(['boss']);
 expect(mentionsIn('```\n@x\n```\n```\nunclosed @boss')).toEqual(['boss']);
 expect(mentionsIn('"code `x"` @boss "y`"')).toEqual(['boss']);
});

test('apostrophes and loose quotes leave deliberate mentions alone',()=>{
 expect(mentionsIn("'cause @boss is here, isn't 'it'")).toEqual(['boss']);
 expect(mentionsIn("it's @boss's call, not the users' 'x'")).toEqual(['boss']);
 expect(mentionsIn('say " @boss " now')).toEqual(['boss']);
 expect(mentionsIn('5" and 6" screens, @boss')).toEqual(['boss']);
 expect(mentionsIn('‘quoted @x’ and don’t forget @boss')).toEqual(['boss']);
 expect(mentionsIn('"outer \'inner @x\' still @y" @boss')).toEqual(['boss']);
 expect(mentionsIn('“a “b @x” c @y” @boss')).toEqual(['boss']);
 expect(mentionsIn('“open “inner @x” then @boss')).toEqual(['boss']);
});

// Every delimiter run is read a bounded number of times: these frame-sized inputs took minutes to
// hours when unclosed fences and backtick runs were retried from each position (review of #49).
test('adversarial delimiters at frame size are scanned once and still find the mention after them',()=>{
 const size=1<<20,fill=(unit:string)=>unit.repeat(Math.ceil(size/unit.length));
 for(const unit of ['````x\n','~~~~x\n','`','`a','``a`','```\n','"a',"'a ",'“','“a”','> \n','a-','\t'])
  expect(mentionsIn(fill(unit)+'\n@boss')).toEqual(['boss']);
 expect(mentionsIn('`'.repeat(size)+'a @x'+'`'.repeat(size)+' @boss')).toEqual(['boss']);
 expect(mentionsIn('```\n'+'@x\n'.repeat(size/4)+'```\n@boss')).toEqual(['boss']);
 expect(mentionsIn(Array.from({length:2000},(_,i)=>'`'.repeat(i+1)).join('a')+' @boss')).toEqual(['boss']);
});
