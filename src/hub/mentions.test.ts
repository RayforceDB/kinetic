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

// Review of #55: quotes of different kinds nest and never cross, inline code beside a quote is text,
// and a fence is indented at most 3 spaces, as in Markdown.
test('quotes of different kinds do not cross, so a quote inside a span pairs with nothing after it',()=>{
 expect(mentionsIn(`'a "b' @boss c"`)).toEqual(['boss']);
 expect(mentionsIn(`"a 'b" @boss c'`)).toEqual(['boss']);
 expect(mentionsIn('“a ‘b” @boss c’')).toEqual(['boss']);
 expect(mentionsIn('‘a “b’ @boss c”')).toEqual(['boss']);
 expect(mentionsIn(`"a 'b" @boss c' and "@x"`)).toEqual(['boss']);
 // Nested spans still hide what they hold.
 expect(mentionsIn(`'a "b @x" c @y' @boss`)).toEqual(['boss']);
 expect(mentionsIn(`"a 'b @x' c" @boss 'd @y'`)).toEqual(['boss']);
});

test('inline code next to a quote is quoted text, not a space that keeps the quote open',()=>{
 expect(mentionsIn('"see `x`" @boss 5" wide')).toEqual(['boss']);
 expect(mentionsIn('"`x`" @boss it\'s 5" wide')).toEqual(['boss']);
 expect(mentionsIn('`x`"@y" @boss')).toEqual(['boss']);
 expect(mentionsIn('"`x` @y" @boss')).toEqual(['boss']);
 expect(mentionsIn('@boss`x` and @brain `y`')).toEqual(['boss','brain']);
});

test('a fence line indented four spaces or a tab is text, not a fence',()=>{
 expect(mentionsIn('Steps:\n    ```\n@boss please look\n    ```')).toEqual(['boss']);
 expect(mentionsIn('\t```\n@boss\n\t```')).toEqual(['boss']);
 expect(mentionsIn('```\ncode\n    ```\n@x\n```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('   ```\n@x\n   ```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('   ~~~\r\n@x\r\n  ~~~~\r\n@boss')).toEqual(['boss']);
 expect(mentionsIn('    ```\n@boss')).toEqual(['boss']);
});

// Review of #57: a fence's indentation counts from the content of the list item it sits in, and a
// line indented 4 or more after a blank line is indented code; straight after text it is text.
test('a fence in a list item, indented to its content after a blank line, is code',()=>{
 expect(mentionsIn('- step\n\n    ```\n    @x\n    ```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- step\n\n    ~~~sh\n    @x\n    ~~~\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- step\r\n\r\n    ```\r\n    @x\r\n    ```\r\n@boss\r\n')).toEqual(['boss']);
 expect(mentionsIn('- step\n\n\t```\n\t@x\n\t```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('1. step\n\n    ```\n    @x\n    ```\n2) next\n\n   ~~~\n   @y\n   ~~~\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n  - b\n\n      ```\n      @x\n      ```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- ```\n  @x\n  ```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('* a\n  - b\nlazy @boss\n\n    ```\n    @x\n    ```')).toEqual(['boss']);
});

test('indented code after a blank line, the start or a fence is code; anywhere else it is text',()=>{
 expect(mentionsIn('Run:\n\n    @x --flag\n    @y\n\n@boss')).toEqual(['boss']);
 expect(mentionsIn('Run:\n\n\t@x\r\n\r\n\t@y\r\n@boss')).toEqual(['boss']);
 expect(mentionsIn('    @x\n@boss')).toEqual(['boss']);
 expect(mentionsIn('```\na\n```\n    @x\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n\n          @x\n@boss')).toEqual(['boss']);
 expect(mentionsIn('Run:\n\n    "@x" `@y`\n@boss "@z"')).toEqual(['boss']);
});

test('paragraphs, list item paragraphs and unclosed or dedented fences still address',()=>{
 expect(mentionsIn('Steps:\n    @boss please look')).toEqual(['boss']);
 expect(mentionsIn('Run:\n\n    @x\n@boss\n    @brain too')).toEqual(['boss','brain']);
 expect(mentionsIn('- step\n\n    @boss please look')).toEqual(['boss']);
 expect(mentionsIn('- step\n  @boss please look')).toEqual(['boss']);
 expect(mentionsIn('1. step\n\n    @boss please look')).toEqual(['boss']);
 expect(mentionsIn('- step\n\n    ```\n    @boss')).toEqual(['boss']);
 expect(mentionsIn('- step\n\n    ```\n    @x\n\n@boss')).toEqual(['x','boss']);
 expect(mentionsIn('- step\n\n  ```\n  @x\n      ```\n  @y\n  ```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('12345678901. no list\n\n    @x\n@boss')).toEqual(['boss']);
 expect(mentionsIn('-not a list\n\n  ```\n  @x\n  ```\n@boss')).toEqual(['boss']);
});

// Review 1318 of #66: only paragraph text continues a list item lazily. A fence, a > quote, a
// heading or a thematic break indented less than the item's content ends the item there, so a
// column-zero fence straight after a list closes at column zero; and a fence inside an item is not
// closed by a line that has already left the item.
test('a fence straight after a list item, at a lower indentation, ends the item and is code',()=>{
 expect(mentionsIn('- step\n```\n@x\n```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- step\r\n~~~sh\r\n@x\r\n~~~\r\n@boss\r\n')).toEqual(['boss']);
 expect(mentionsIn('1. step\n2) next\n```\n@x\n```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n  - b\n```\n@x\n```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n  - b\n  ```\n  @x\n  ```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n\t- b\n```\n@x\n```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- ```\n==\n\n    @x\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- step\n````\n@x\n```\n````\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- step\n  ```\n  @x\n  ```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- step\n    ```\n    @x\n    ```\n@boss')).toEqual(['boss']);
 // Quoted code and code spans after the list stay hidden; mentions after the fence still count.
 expect(mentionsIn('- step\n> ```\n> @x\n> ```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- step\n```\n@x\n```\nsee `@y` and "@z", @boss and @brain')).toEqual(['boss','brain']);
 // The fence ended the item: what follows it is no longer read against the item's content.
 expect(mentionsIn('- step\n```\n@x\n```\n    @y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- step\n```\n@x\n```\n\n    @y\n@boss')).toEqual(['boss']);
});

test('a list item also ends at a quote, heading or thematic break, after which indented code is code',()=>{
 expect(mentionsIn('- a\n> q @x\n\n    @y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n# Run\n\n    @y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n***\n\n    @y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n---\n    @y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('# Run\n    @y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('Run\n===\n\t@y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- # Run\n      @y\n@boss')).toEqual(['boss']);
});

test('items that cannot interrupt a paragraph, and empty items, end or open nothing to indent under',()=>{
 // Straight after paragraph text, an ordered item not at 1 or an empty one is text, not an item.
 expect(mentionsIn('Steps:\n2. run\n\n    @y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n  2. b\n\n      @y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('Steps:\n-\n\t@y\n@boss')).toEqual(['boss']);
 // An empty item ends at a blank line, and its marker line is not text a lower line continues.
 expect(mentionsIn('1.\n\n\t@y\n@boss')).toEqual(['boss']);
 expect(mentionsIn('-\r\n\r\n    @y\r\n@boss')).toEqual(['boss']);
 expect(mentionsIn('-\n##x\n==\n    @y\n@boss')).toEqual(['boss']);
});

test('lazy paragraph lines, items left open and fences that left their item still address',()=>{
 // Lazy continuation keeps the item open: indented text after it belongs to the item's paragraph.
 expect(mentionsIn('- a\nlazy\n\n    @boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n#tag @boss\n\n    @brain')).toEqual(['boss','brain']);
 expect(mentionsIn('- a\n--\n    @boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n* * *\n\n  @boss')).toEqual(['boss']);
 // A bullet or 1. may interrupt paragraph text and opens an item whose paragraph goes on indented.
 expect(mentionsIn('Steps:\n1. run\n\n    @boss')).toEqual(['boss']);
 expect(mentionsIn('Steps:\n- run\n\n    @boss')).toEqual(['boss']);
 // After a > quote, - opens an item (no setext underline continues a quote lazily).
 expect(mentionsIn('> q\n-\n\t@boss')).toEqual(['boss']);
 expect(mentionsIn('> q\n    ```\n-\n\t@boss')).toEqual(['boss']);
 // An empty item still takes the lines indented to its content.
 expect(mentionsIn('-\n    @boss')).toEqual(['boss']);
 // An unclosed fence in an item hides nothing, and the item ends where a line leaves it.
 expect(mentionsIn('- step\n```\n@boss')).toEqual(['boss']);
 expect(mentionsIn('- a\n\t- b\n   ```\n@boss\n')).toEqual(['boss']);
 // A fence opened in an item is not closed by a column-zero line; that line opens its own fence.
 expect(mentionsIn('- a\n  ```\n  @boss\n```\n@x\n  ```')).toEqual(['boss']);
 expect(mentionsIn('- a\n  ```\n  @boss\n```\n@brain')).toEqual(['boss','brain']);
});

// Parser stress test, not a supported message size (messages are at most 16 KiB): every delimiter
// run is read a bounded number of times, so 1 MiB inputs that took minutes to hours when unclosed
// fences and backtick runs were retried from each position (review of #49) finish at once.
test('parser stress: 1 MiB of adversarial delimiters is scanned once and still finds the mention after it',()=>{
 const size=1<<20,fill=(unit:string)=>unit.repeat(Math.ceil(size/unit.length));
 for(const unit of ['````x\n','~~~~x\n','`','`a','``a`','```\n','"a',"'a ",'“','“a”','> \n','a-','\t'])
  expect(mentionsIn(fill(unit)+'\n@boss')).toEqual(['boss']);
 for(const unit of [`'"“‘`,'`x`"','    ```\n','“a ‘b” ','- ```x\n','- ```x\n  ~~~x\n','- ```x\n\n\n','1. - * + ','\t@x\n\n','- a\n```x\n','- a\n  ```x\n```x\n','# a\n    @x\n','- a\n> b\n---\n'])
  expect(mentionsIn(fill(unit)+'\n@boss')).toEqual(['boss']);
 // 32k unmatched backticks on one line, about twice the 16 KiB a message may have.
 expect(mentionsIn('`'.repeat(1<<15)+' @boss')).toEqual(['boss']);
 expect(mentionsIn('`'.repeat(size)+'a @x'+'`'.repeat(size)+' @boss')).toEqual(['boss']);
 expect(mentionsIn('```\n'+'@x\n'.repeat(size/4)+'```\n@boss')).toEqual(['boss']);
 // Fences left open in list items nested ever deeper, then lines indented past all of them.
 for(const depth of [100,1000]){
  let text='';for(let i=0;i<depth;i++)text+='\t'.repeat(i)+'- ```x\n';
  expect(mentionsIn(text+('\t'.repeat(depth)+'a\n').repeat(Math.floor(size/(depth+2)))+'\n@boss')).toEqual(['boss']);
 }
 // Items nested ever deeper on one line, then lazy lines and lines that end those items (review 1318).
 for(const unit of ['x\n','x\n```\n','# x\n','> x\n','-\n\n'])
  expect(mentionsIn('1. '.repeat(size/6)+'a\n'+fill(unit).slice(0,size/2)+'\n\n@boss')).toEqual(['boss']);
 expect(mentionsIn(Array.from({length:2000},(_,i)=>'`'.repeat(i+1)).join('a')+' @boss')).toEqual(['boss']);
});
