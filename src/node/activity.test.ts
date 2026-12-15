import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {record,recent,KEEP} from './activity';

test('activity is kept in memory, persisted to a capped table, and survives a restart',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kin-activity-')),file=join(dir,'node.db');
 try{
  {
   using db=new Database(file,{create:true});
   expect(recent(db)).toEqual([]);
   expect(db.query("SELECT name FROM sqlite_schema WHERE name='activity'").get()).toBeNull();
   for(let i=0;i<KEEP+25;i++)record(db,'started',`task ${i}`,1000+i);
   expect(recent(db,3).map(e=>e.text)).toEqual([`task ${KEEP+22}`,`task ${KEEP+23}`,`task ${KEEP+24}`]);
   expect(recent(db)).toHaveLength(KEEP);
   expect((db.query('SELECT COUNT(*) n FROM activity').get() as {n:number}).n).toBe(KEEP);
  }
  using db=new Database(file);
  const after=recent(db);
  expect(after).toHaveLength(KEEP);
  expect(after[0]).toEqual({at:1025,kind:'started',text:'task 25'});
  expect(after.at(-1)!.text).toBe(`task ${KEEP+24}`);
  expect(recent(db,0)).toEqual([]);
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('recording never throws, even on a read-only database',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kin-activity-')),file=join(dir,'node.db');
 try{
  new Database(file,{create:true}).close();
  using db=new Database(file,{readonly:true});
  expect(()=>record(db,'failed','x')).not.toThrow();
  expect(recent(db).map(e=>e.text)).toEqual(['x']);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
