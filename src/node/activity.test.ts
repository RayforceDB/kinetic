import {test,expect} from 'bun:test';
import {Rdb} from './rdb';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {record,recent,KEEP} from './activity';

test('activity is kept in memory, persisted to a capped table, and survives a restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kin-activity-')),file=join(dir,'node.rdb');
 try{
  {
   const db=new Rdb({dir:file});
   expect(recent(db)).toEqual([]);
   expect(db.count('activity')).toBe(0);
   for(let i=0;i<KEEP+25;i++)record(db,'started',`task ${i}`,1000+i);
   expect(recent(db,3).map(e=>e.text)).toEqual([`task ${KEEP+22}`,`task ${KEEP+23}`,`task ${KEEP+24}`]);
   expect(recent(db)).toHaveLength(KEEP);
   expect(db.count('activity')).toBe(KEEP);
   db.close();
  }
  const db=new Rdb({dir:file});
  const after=recent(db);
  expect(after).toHaveLength(KEEP);
  expect(after[0]).toEqual({at:1025,kind:'started',text:'task 25'});
  expect(after.at(-1)!.text).toBe(`task ${KEEP+24}`);
  expect(recent(db,0)).toEqual([]);
  db.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('recording never throws, even on a database that cannot be read or written',()=>{
 // A closed database: every read and write of it fails.
 const db=new Rdb();db.close();
 expect(()=>record(db,'failed','x')).not.toThrow();
 expect(recent(db).map(e=>e.text)).toEqual(['x']);
});
