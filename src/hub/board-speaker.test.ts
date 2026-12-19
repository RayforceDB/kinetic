import {test,expect} from 'bun:test';
import {speakerOf} from '../../web/src/board/format';

// Who the board shows a message is from (web/src/board/ui.tsx, Speaker): the lead's GitHub avatar only on
// a lead token's message that recorded a login; operators, hub notes and older messages as they are.

test('a lead token\'s message with a login shows its avatar beside "lead (name)"; without one, the K mark',()=>{
 expect(speakerOf({kind:'brain',name:'pilot',scope:'lead',github:'example-lead'})).toEqual({kind:'lead',name:'pilot',github:'example-lead'});
 expect(speakerOf({kind:'brain',name:'pilot',scope:'lead'})).toEqual({kind:'lead',name:'pilot'});
 // Only a login is ever an avatar: anything else recorded there is ignored.
 for(const github of ['https://example.org/x.png','a/b','','-x'])expect(speakerOf({kind:'brain',name:'pilot',scope:'lead',github})).toEqual({kind:'lead',name:'pilot'});
 // "lead" on the wire too, and a token named hub that posted as the lead is still the lead.
 expect(speakerOf({kind:'lead',name:'hub',scope:'lead',github:'example-lead'})).toEqual({kind:'lead',name:'hub',github:'example-lead'});
});

test('an operator\'s message is "operator (name)", never with an avatar',()=>{
 expect(speakerOf({kind:'brain',name:'admin',scope:'operator'})).toEqual({kind:'operator',name:'admin'});
 expect(speakerOf({kind:'brain',name:'operator',scope:'operator',github:'example-lead'})).toEqual({kind:'operator',name:'operator'});
});

test('hub notes keep "hub" and the K mark',()=>{
 expect(speakerOf({kind:'brain',name:'hub'})).toEqual({kind:'hub'});
 expect(speakerOf({kind:'lead',name:'hub'})).toEqual({kind:'hub'});
 // A rule's notes and the hub's own, sent before 1.11.9 as the lead's or an operator's, are the hub's.
 expect(speakerOf({kind:'brain',name:'rule checks-failed',scope:'lead'})).toEqual({kind:'hub'});
 expect(speakerOf({kind:'brain',name:'hub',scope:'operator'})).toEqual({kind:'hub'});
 expect(speakerOf({kind:'brain',name:'hub',rule:'fix-all'} as any)).toEqual({kind:'hub'});
});

test('older messages without a scope render as before: "lead (name)" with the K mark, whatever they carry',()=>{
 expect(speakerOf({kind:'brain',name:'pilot'})).toEqual({kind:'lead',name:'pilot'});
 expect(speakerOf({kind:'brain',name:'pilot',github:'example-lead'})).toEqual({kind:'lead',name:'pilot'});
 expect(speakerOf({kind:'brain'})).toEqual({kind:'lead'});
 // People and agents are unchanged.
 expect(speakerOf({kind:'person',login:'maint'})).toEqual({kind:'person',login:'maint'});
 expect(speakerOf({kind:'agent',login:'worker',task:7})).toEqual({kind:'agent',login:'worker',task:7});
 expect(speakerOf({kind:'agent'})).toEqual({kind:'agent'});
});
