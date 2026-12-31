import {expect,test} from 'bun:test';
import {inline,parse,plain} from '../../web/src/board/markdown';

// How the board reads a message (web/src/board/markdown.ts).
const T=(s:string):any=>({t:'text',s}),P=(...c:any[]):any=>({t:'p',c});

test('what agents write in rooms: emphasis, lists, a table, code, a heading, a quote',()=>{
 const b=parse('## Status\n@advisor **Done: `x**y` off.** Next:\n1. **One.** It is *not* clean\n   and more\n2. Two\n   - in\n   - [x] did\n\n| Node | Now |\n|---|---:|\n| `a|b` | **3** |\n| c |\n\n> said\n> **so**\n\n---\n```ts\nlet a = 1;\n\n- b\n```\nend');
 expect(b.map(x=>x.t)).toEqual(['h','p','list','table','quote','hr','code','p']);
 expect(b[1]).toEqual(P(T('@advisor '),{t:'b',c:[T('Done: '),{t:'code',s:'x**y'},T(' off.')]},T(' Next:')) as any);
 const l=b[2] as any;
 expect(l.start).toBe(1);
 expect(l.items[0].b).toEqual([P({t:'b',c:[T('One.')]},T(' It is '),{t:'i',c:[T('not')]},T(' clean\nand more'))]);
 expect(l.items[1].b[1].items.map((x:any)=>x.done)).toEqual([null,true]);
 expect(b[3]).toEqual({t:'table',align:[null,'right'],head:[[T('Node')],[T('Now')]],rows:[[[{t:'code',s:'a|b'}],[{t:'b',c:[T('3')]}]],[[T('c')],[]]]} as any);
 expect(b[6]).toEqual({t:'code',lang:'ts',s:'let a = 1;\n\n- b'});
});

test('names, globs, sums and lone marks stay as they are; lines keep their breaks',()=>{
 for(const s of ['snake_case_name and __init__x','src/**/*.ts','2 * 3 * 4','a ** b','**open','`open','~5 and ~6','C:\\dir','<script>alert(1)</script>','a | b','one\ntwo','\\n','x[1](y)','FINDING: high src/io.ts:88 — read()'])
  expect(parse(s)).toEqual([P(T(s))] as any);
 expect(inline('\\*no\\*')).toEqual([T('*no*')]);
});

test('links lead to the web only; items are links to their rooms; the hub\'s pictures are shown, others linked',()=>{
 const own='/f/'+'a'.repeat(22)+'.png';
 expect(inline('[a](https://x.org/y) [b](javascript:alert(1)) (see https://x.org/a_b_c.)')).toEqual([{t:'a',href:'https://x.org/y',c:[T('a')]},T(' [b](javascript:alert(1)) (see '),{t:'a',href:'https://x.org/a_b_c',c:[T('x.org/a_b_c')]},T('.)')]);
 expect(inline('https://github.com/octo/p/pull/7')).toEqual([{t:'a',href:'https://github.com/octo/p/pull/7',c:[T('octo/p#7')]}]);
 expect(inline('octo/p#7, #8 and #octo/p/9; a#8',{repo:'octo/q'})).toEqual([{t:'ref',room:'#octo/p/7',s:'octo/p#7'},T(', '),{t:'ref',room:'#octo/q/8',s:'#8'},T(' and '),{t:'ref',room:'#octo/p/9',s:'#octo/p/9'},T('; a#8')]);
 expect(inline('#8')).toEqual([T('#8')]);
 expect(inline(`![image 20x10](https://h.org${own})`,{origin:'https://h.org'})).toEqual([{t:'pic',src:'https://h.org'+own,alt:'image 20x10',own:true,w:20,h:10}]);
 expect(inline(`![x](https://evil.org${own})`,{origin:'https://h.org'})).toEqual([{t:'pic',src:'https://evil.org'+own,alt:'x',own:false}]);
});

test('a preview has the words without the marks',()=>{
 expect(plain('**Not yet.** Read `a`:\n\n- one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |')).toBe('Not yet. Read a: one; two A, B; 1, 2');
});

test('a hostile message is read in time',()=>{
 for(const s of ['**a ','*a _b ','`a``b```','[a](','> ','- ','(((','![','| a ','<','#a/','a/b#','\\','~~x','https://a((','  - x\n','- a\n\n','|-|\n','_a*']){
  const at=performance.now();parse(s.repeat(Math.ceil(16_000/s.length)));plain(s.repeat(1000));
  expect([s,performance.now()-at<400]).toEqual([s,true]);
 }
});
