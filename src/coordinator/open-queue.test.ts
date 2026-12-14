import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {addWork,attemptTask,type Work} from './open-queue';

const work=(head:string,extra:Partial<Work>={}):Work=>({repo:'octo/project',number:7,base:'a'.repeat(40),head:head.repeat(40),role:'review',source:'diff --git a/x b/x\n',authorId:1001,...extra});
const states=(db:Database)=>db.query('SELECT head,state FROM work ORDER BY key').values();

test('work is added once per PR head and role, and a new head supersedes open work',()=>{
 using db=new Database(':memory:');
 expect(addWork(db,work('b'))).toBe('added');
 expect(addWork(db,work('b'))).toBe('exists');
 expect(addWork(db,work('b',{role:'test'}))).toBe('added');
 db.run("UPDATE work SET state='assigned' WHERE role='test'");
 expect(addWork(db,work('c'))).toBe('added');
 expect(addWork(db,work('c',{role:'test'}))).toBe('added');
 expect(states(db)).toEqual([['b'.repeat(40),'superseded'],['b'.repeat(40),'assigned'],['c'.repeat(40),'open'],['c'.repeat(40),'open']]);
});

test('each attempt round is a distinct task, and invalid work is rejected',()=>{
 expect(attemptTask(work('b'),1).id).not.toBe(attemptTask(work('b'),2).id);
 using db=new Database(':memory:');
 for(const bad of [work('b',{repo:'not a repo'}),work('b',{authorId:0}),work('b',{source:''}),work('z')])
  expect(()=>addWork(db,bad)).toThrow();
});
