import {expect,test} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';
import {asleep,sleep,SLEEP_MOST,SLEEP_MS} from './sleep';

test('a session is kept for a while and only so many of them; one past its time goes with its Codex file; nothing but an id and a workspace path is kept',()=>{
 const root=mkdtempSync(join(tmpdir(),'kinetic-sleep-')),work=join(root,'work'),state=join(root,'state');
 const db=new Rdb({dir:join(root,'node.rdb')});
 try{
  const days=join(state,'codex','sessions','2026','12','29');mkdirSync(days,{recursive:true});
  const file=(id:string)=>join(days,`rollout-2026-12-29T00-00-00-${id}.jsonl`);
  writeFileSync(file('old-session'),'');writeFileSync(file('the-persons-own'),'');
  const put=(task:string,session:string,at:number,dir=join(work,'w'),agent:'codex'|'claude'='codex')=>sleep(db,work,state,{task,repo:'o/r',agent,session,dir},at);
  put('1','old-session',1000);
  expect(asleep(db,work,{repo:'o/r',resume:'1'},2000)).toMatchObject({session:'old-session',agent:'codex'});
  expect([asleep(db,work,{repo:'o/r',resume:'2'},2000),asleep(db,work,{repo:'o/r'},2000),asleep(db,work,{repo:'o/r',resume:'1'},1000+SLEEP_MS)]).toEqual([null,null,null]);
  expect(asleep(db,work,{repo:'o/other',resume:'1'},2000)).toBeNull();
  put('2','--dangerous',2000);put('3','a b c d e f g',2000);
  expect(db.count('sleeping',{})).toBe(1);
  put('4','session-4',2000,join(root,'elsewhere'));
  expect(asleep(db,work,{repo:'o/r',resume:'4'},2000)).toBeNull();
  put('5','session-5',1000+SLEEP_MS);
  expect(asleep(db,work,{repo:'o/r',resume:'1'},2000)).toBeNull();
  expect([existsSync(file('old-session')),existsSync(file('the-persons-own'))]).toEqual([false,true]);
  for(let i=0;i<SLEEP_MOST+3;i++)put(`m${i}`,`session-m${i}`,1000+SLEEP_MS+i);
  expect(db.count('sleeping',{})).toBe(SLEEP_MOST);
 }finally{db.close();rmSync(root,{recursive:true,force:true})}
});
