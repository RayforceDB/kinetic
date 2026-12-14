import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {applyScopeInput,editLine,MAX_INPUT} from './scope-prompt';
import {projectScope} from './project-scope';

test('line editing: typing, paste, backspace, Ctrl-U, Enter, Esc and ignored escape sequences',()=>{
 expect(editLine('',  'octo/w')).toEqual({value:'octo/w',action:'edit'});
 expect(editLine('octo/w','\x7f\x7f')).toEqual({value:'octo',action:'edit'});
 expect(editLine('octo','\x15')).toEqual({value:'',action:'edit'});
 expect(editLine('a/b','\r')).toEqual({value:'a/b',action:'submit'});
 expect(editLine('a/b','c\n')).toEqual({value:'a/bc',action:'submit'});
 expect(editLine('a/b','\x1b')).toEqual({value:'a/b',action:'cancel'});
 expect(editLine('a/b','\x1b[A')).toEqual({value:'a/b',action:'edit'});
 // Controls and characters no repository name uses are dropped, never stored.
 expect(editLine('','a\x07b\tc界;$')).toEqual({value:'abc',action:'edit'});
 expect(editLine('x'.repeat(MAX_INPUT),'y').value).toHaveLength(MAX_INPUT);
});

test('applying a line adds, removes and resets through project-scope validation',()=>{
 using db=new Database(':memory:');
 expect(projectScope(db)).toEqual({mode:'all'});
 expect(applyScopeInput(db,'-octo/widgets')).toContain('Giving to all projects');
 expect(projectScope(db)).toEqual({mode:'all'});
 expect(applyScopeInput(db,'octo/widgets, +RayforceDB/rayforce')).toBe('Projects: octo/widgets, RayforceDB/rayforce');
 // One bad name changes nothing at all.
 expect(applyScopeInput(db,'a/b ../etc -octo/widgets')).toBe('Not a GitHub repository: ../etc · nothing changed');
 expect(applyScopeInput(db,'owner/..')).toContain('nothing changed');
 expect(projectScope(db)).toEqual({mode:'list',repos:['octo/widgets','RayforceDB/rayforce']});
 expect(applyScopeInput(db,'-octo/widgets')).toBe('Projects: RayforceDB/rayforce');
 expect(applyScopeInput(db,'-RayforceDB/rayforce')).toBe('Projects: none · open work is off');
 expect(applyScopeInput(db,'  ')).toBe('Projects unchanged');
 expect(applyScopeInput(db,'ALL')).toBe('Projects: all registered projects');
 expect(projectScope(db)).toEqual({mode:'all'});
});
