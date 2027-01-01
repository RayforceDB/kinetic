import {test,expect} from 'bun:test';
import {Rdb} from './rdb';
import {retiredNotes} from './retire-notes';

test('specific former versions and successor copies only; unrelated predecessors and active notes stay',()=>{
 const db=new Rdb();
 try{
  const v=(text:string)=>({title:text,text});
  const add=(seq:number,id:number,text:string,was?:string,forgot=false)=>db.insert('event',{seq,ts:seq,subject:String(id),type:forgot?'memory.forgotten':'memory.kept',public:0,data:JSON.stringify({id,...v(text),...was?{was:v(was)}:{},...forgot?{why:'put into note 123'}:{}})});
  add(1,1,'keep');add(2,1,'old','keep');add(3,1,'older','old');add(4,1,'current','older');add(5,2,'gone');add(6,2,'gone',undefined,true);
  for(const s of [[2,2],[4],[6],[7]])expect(()=>retiredNotes(db,s)).toThrow();
  const p=retiredNotes(db,[2,3,5]);expect([...p.keys()]).toEqual([2,3,4,5,6]);
  expect([...p.values()].join('')).not.toMatch(/old|gone/);
  expect(JSON.parse(p.get(6)!).why).toBe('put into note 123');
  expect(JSON.parse(p.get(2)!).was.text).toBe('keep');expect(JSON.parse(p.get(4)!).text).toBe('current');
  for(const [seq,data] of p)db.update('event',{seq},{data});
  expect(retiredNotes(db,[2,3,5]).size).toBe(0);
 }finally{db.close()}
});
