import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {record,recent,KEEP} from './activity';
import {describeTask,taskLabel} from './task-ledger';
import {projectTask} from '../shared/project-packet';
import {reviewPartTask} from '../shared/part-packet';
import {makeTask} from '../shared/role-packet';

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

test('task labels come from the packet header: repo#PR, role and review part',()=>{
 const coords={repo:'octo/widgets',number:7,base:'a'.repeat(40),head:'c'.repeat(40),round:1};
 const pr=projectTask({...coords,role:'code',source:'diff'});
 expect(describeTask(pr)).toEqual({role:'code',repo:'octo/widgets',number:7});
 expect(taskLabel(pr.id,describeTask(pr))).toBe('octo/widgets#7 code');
 const part=reviewPartTask({...coords,manifest:'d'.repeat(64),index:1,total:3,source:'part'});
 expect(taskLabel(part.id,describeTask(part))).toBe('octo/widgets#7 review part 2/3');
 const plain=makeTask('0123456789abcdef'.repeat(2),'b'.repeat(40),'review','["kinetic.project-task.v1","../x",-1]','s');
 expect(taskLabel(plain.id,describeTask(plain))).toBe('task 01234567 review');
});
