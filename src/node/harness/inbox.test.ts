import {test,expect} from 'bun:test';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {RoomDelivery} from '../../shared/bus';
import {inbox,render,writeHook,INBOX_ENV} from './inbox';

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

// A long message is cut (#294): never inside a surrogate pair, and with the call that returns it whole.
const message=(seq:number,text:string,room='#o/r/54'):RoomDelivery=>({task:'7',attempt:1,seq,room,from:{kind:'person',login:'maint'},kind:'message',text});
const pointer=(seq:number,room='#o/r/54')=>`\n[cut: read the whole message with room_read {room: "${room}", since: ${seq-1}, limit: 1}]\n`;
// What the hook script prints for messages put in an inbox, and the inbox.md they were added to.
function display(...messages:RoomDelivery[]){
 const root=mkdtempSync(join(tmpdir(),'kinetic-inbox-'));
 try{
  const box=inbox(root),script=writeHook(join(root,'hooks'));
  for(const m of messages)expect(box.put(m)).toBe(true);
  const hook=()=>Bun.spawnSync(['sh',script,'PostToolUse'],{env:{...process.env,[INBOX_ENV]:box.dir},stdin:new Blob(['{}'])}).stdout.toString();
  expect(box.read()).toEqual([]);
  const shown=JSON.parse(hook()).hookSpecificOutput.additionalContext as string;
  expect(box.read()).toEqual(messages.map(m=>m.seq));
  expect(hook()).toBe('');
  return {shown,file:readFileSync(join(root,'inbox.md'),'utf8')};
 }finally{rmSync(root,{recursive:true,force:true})}
}

test('a long text is cut at 8,000 units, or one before inside a surrogate pair, the same in the hook output and inbox.md',()=>{
 const a=(n:number)=>'a'.repeat(n);
 for(const [text,kept] of [
  [a(8001),a(8000)],
  [a(7999)+'😀 and more',a(7999)],
  [a(7998)+'😀 and more',a(7998)+'😀'],
  [a(8000)+'😀',a(8000)],
  ['😀'.repeat(4001),'😀'.repeat(4000)],
  ['a'+'😀'.repeat(4001),'a'+'😀'.repeat(3999)],
 ] as const){
  const {shown,file}=display(message(41,text));
  expect(shown.split(']\n')[1]+']\n').toBe(kept+pointer(41));
  expect(shown.isWellFormed()).toBe(true);
  expect(file).not.toContain('\ufffd');
  expect(file).toBe(shown);
 }
});

test('a text of 8,000 units or fewer is shown whole, without a pointer',()=>{
 for(const text of ['a'.repeat(8000),'a'.repeat(7998)+'😀','hi 😀']){
  const {shown,file}=display(message(41,text));
  expect(shown).toContain(`]\n${text}\n[If it needs an answer`);
  expect(shown).not.toContain('[cut:');
  expect(file).toBe(shown);
 }
});

test('cut messages shown together each name their own room and number',()=>{
 const {shown,file}=display(message(41,'b'.repeat(9000)),message(57,'c'.repeat(9000),'#lobby'));
 expect(shown).toContain('b'.repeat(8000)+pointer(41));
 expect(shown).toContain('c'.repeat(8000)+pointer(57,'#lobby'));
 expect(shown.split('[cut:').length).toBe(3);
 expect(file).toBe(shown);
});
