import {test,expect} from 'bun:test';
import {render} from './inbox';

// How a room message's sender reads to the agent: a token's scope decides lead or operator; the
// hub's notes and older messages (no scope) read as before.
const line=(from:Record<string,unknown>)=>render({task:'7',attempt:1,seq:41,room:'#o/r/54',from,kind:'message',text:'hi'}).split('\n')[0];

test('a lead token reads as the lead, an operator token as an operator',()=>{
 expect(line({kind:'brain',name:'morsel',scope:'lead',github:'octocat'})).toBe('[Kinetic room message #41 in #o/r/54 from the lead (morsel)]');
 expect(line({kind:'brain',name:'ops',scope:'operator'})).toBe('[Kinetic room message #41 in #o/r/54 from an operator (ops)]');
 expect(line({kind:'lead',name:'ops',scope:'operator'})).toBe('[Kinetic room message #41 in #o/r/54 from an operator (ops)]');
});

test('hub notes, legacy lead messages, people and agents read as before',()=>{
 expect(line({kind:'brain',name:'hub'})).toBe('[Kinetic room message #41 in #o/r/54 from the hub]');
 expect(line({kind:'brain',name:'morsel'})).toBe('[Kinetic room message #41 in #o/r/54 from the lead (morsel)]');
 expect(line({kind:'lead',name:'morsel'})).toBe('[Kinetic room message #41 in #o/r/54 from the lead (morsel)]');
 expect(line({kind:'brain'})).toBe('[Kinetic room message #41 in #o/r/54 from the lead]');
 expect(line({kind:'person',login:'maint'})).toBe('[Kinetic room message #41 in #o/r/54 from @maint (a person)]');
 expect(line({kind:'agent',login:'maint',task:9})).toBe("[Kinetic room message #41 in #o/r/54 from @maint's agent on task 9 (@agent:9)]");
});
