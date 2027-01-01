import {expect,test} from 'bun:test';
import {draftKey,draftOf,keepDraft} from '../../web/src/board/drafts';

test('draft keys separate writers, rooms and tasks; storage failure leaves the editor unsaved',()=>{
 const old=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
 const data=new Map<string,string>();let full=false;
 Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{getItem:(k:string)=>data.get(k)??null,setItem(k:string,v:string){if(full)throw Error('quota');data.set(k,v)},removeItem(k:string){data.delete(k)}}});
 try{
  const key=draftKey(1,'#room',2);
  expect(keepDraft(key,'hello','message')).toBe(true);
  for(const other of [draftKey(2,'#room',2),draftKey(1,'#room'),draftKey(1,'#other',2)])expect(draftOf(other).text).toBe('');
  full=true;
  expect(keepDraft(key,'longer','message')).toBe(false);
  expect(draftOf(key).text).toBe('hello');
  expect(keepDraft(key,'','message')).toBe(true);
  expect(draftOf(key).text).toBe('');
 }finally{if(old)Object.defineProperty(globalThis,'sessionStorage',old);else Reflect.deleteProperty(globalThis,'sessionStorage')}
});
