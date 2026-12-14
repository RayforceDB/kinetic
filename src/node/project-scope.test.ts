import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {changeScope,describeScope,pollProjects,projectScope} from './project-scope';

test('contributors give to all projects by default, or to a list they choose',()=>{
 using db=new Database(':memory:');
 expect(projectScope(db)).toEqual({mode:'all'});
 expect(pollProjects(db)).toBeUndefined();
 expect(changeScope(db,'add',['octo/one','Octo/Two'])).toEqual({mode:'list',repos:['octo/one','Octo/Two']});
 expect(changeScope(db,'add',['OCTO/ONE'])).toEqual({mode:'list',repos:['octo/one','Octo/Two']});
 expect(changeScope(db,'remove',['octo/two'])).toEqual({mode:'list',repos:['octo/one']});
 expect(changeScope(db,'remove',['octo/one'])).toEqual({mode:'list',repos:[]});
 // An empty list means no open work, not all projects.
 expect(pollProjects(db)).toEqual([]);
 expect(describeScope(projectScope(db))).toContain('none');
 expect(changeScope(db,'all')).toEqual({mode:'all'});
 for(const bad of ['octo','octo/one/two','https://github.com/octo/one','octo/..','-x/y'])
  expect(()=>changeScope(db,'add',[bad])).toThrow('Not a GitHub repository');
 expect(projectScope(db)).toEqual({mode:'all'});
});
