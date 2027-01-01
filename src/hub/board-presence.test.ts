import {expect,test} from 'bun:test';
import {mood,preparing} from '../../board/src/presence';
import {teaser,fold,parse} from '../../board/src/markdown';
import type {Message} from '../../board/src/types';

// What the board says of who prepares an answer, and how it folds a long message (board/src: presence.ts, markdown.ts).
const room='#control',t=1_000_000;
const said=(seq:number,from:any,o:Partial<Message>={}):Message=>({seq,ts:t+seq,room,from,kind:'message',text:'x',mentions:[],...o});
const boss={kind:'person',login:'boss'},lead={kind:'lead',name:'claude'},advisor={kind:'advisor',name:'morsel'};
const none={lead:true,leadStatus:null,leadTurn:null,leadActivity:null,advisorActivity:null,typing:new Map(),ready:true};

test('the lead prepares an answer while its turn deals with a message here, until its word comes',()=>{
 const s={...none,leadTurn:{at:t,messages:[{room,seq:1},{room:'#lobby',seq:9}]},leadActivity:{at:t+5,tool:'task_get'}};
 expect(preparing(s,room,[said(1,boss,{for:'lead'} as any)],t+10)).toEqual([{who:'lead',doing:'looking at the work',seqs:[1]}]);
 expect(preparing(s,room,[said(1,boss),said(2,lead)],t+10)).toEqual([]);
 expect(preparing({...s,lead:false},room,[said(1,boss)],t+10)).toEqual([]);
 expect(preparing({...s,leadStatus:{state:'unavailable'}} as any,room,[said(1,boss)],t+10)).toEqual([]);
 expect(mood(s,t+10).lead).toBe('answering');expect(mood(none,t).lead).toBe('listening');
});

test('a lead that says nothing of its turns is judged by what it did since the message; the advisor always is',()=>{
 const asked=[said(1,boss,{for:'lead'} as any)];
 expect(preparing({...none,leadActivity:{at:t,tool:'room_read'}},room,asked,t+10)).toEqual([]);
 expect(preparing({...none,leadActivity:{at:t+5,tool:'room_read'}},room,asked,t+10)[0]).toMatchObject({who:'lead',doing:'reading the conversation'});
 expect(preparing({...none,leadActivity:{at:t+5,tool:'room_read'}},room,asked,t+600_000)).toEqual([]);
 const both=[said(1,advisor),said(2,lead,{reply_to:1})],s={...none,advisorActivity:{at:t+5,tool:'room_post'}};
 expect(preparing(s,room,both,t+10)).toEqual([{who:'advisor',doing:'writing',seqs:[2]}]);
 expect(preparing(s,room,[...both,said(3,advisor)],t+10)).toEqual([]);
});

test('a person writes until their message comes or a few seconds pass',()=>{
 const s={...none,typing:new Map([[room,new Map([['ann',t+50]])]])},ann={kind:'person',login:'ann'};
 expect(preparing(s,room,[said(1,ann)],t+60)).toEqual([{who:'person',login:'ann',doing:null,seqs:[]}]);
 expect(preparing(s,room,[said(70,ann)],t+80)).toEqual([]);
 expect(preparing(s,room,[],t+9000)).toEqual([]);
});

test('a long message folds to how it begins, a short one does not',()=>{
 const line='One check is left before the change can be merged, and it runs on another machine now. ';
 expect(fold(parse('Done.'))).toBeNull();
 expect(fold(parse(line.repeat(3)))).toBeNull();
 expect(fold(parse(`${line}${line}\n\n## Done\n\n${line.repeat(12)}`))).toEqual({first:1,minutes:1,clamp:false});
 expect(fold(parse(`## Report\n\n${line.repeat(2)}\n\n${line.repeat(12)}`))!.first).toBe(2);
 expect(fold(parse(line.repeat(40)))).toMatchObject({first:1,clamp:true});
});

test('how a message begins leaves out the claims a report opens with for the hub',()=>{
 expect(teaser('CLAIM: T5374.1.e871.C1 covered "chains"\nCLAIM: T5374.1.e871.C2 partial "ARM"\n\n**The fix** reads once.',140)).toBe('The fix reads once.');
 expect(teaser('CLAIM: T1.1.a.C1 covered "x"',140)).toContain('CLAIM');
 expect(teaser('word '.repeat(50),20)).toBe('word word word word …');
});
