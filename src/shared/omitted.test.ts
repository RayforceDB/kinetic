import {expect,test} from 'bun:test';
import {check,omittedLimits} from './bus';
import {omittedPaths,omittedText,withoutGitlinks} from './omitted';

const link=(path:string)=>`diff --git a/${path} b/${path}\nnew file mode 160000\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+Subproject commit ${'1'.repeat(40)}\n`;
const text='diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,3 @@\n-a\n+b\n+diff --git a/x b/x\n+new file mode 160000\n';

test('only an added gitlink that is no submodule is cut from a patch; every other byte stays',()=>{
 // Text that reads like one, a submodule's change and its removal.
 const moved=`diff --git a/lib b/lib\nindex 1111111..2222222 160000\n--- a/lib\n+++ b/lib\n@@ -1 +1 @@\n-Subproject commit ${'1'.repeat(40)}\n+Subproject commit ${'2'.repeat(40)}\n`;
 const gone=`diff --git a/old b/old\ndeleted file mode 160000\nindex 1111111..0000000\n--- a/old\n+++ /dev/null\n@@ -1 +0,0 @@\n-Subproject commit ${'1'.repeat(40)}\n`;
 for(const p of ['',text,moved,gone,text+moved+gone])expect(withoutGitlinks(p)).toEqual({patch:p,paths:[]});
 expect(withoutGitlinks(link('first')+text+link('mid/dle')+moved+link('last'))).toEqual({patch:text+moved,paths:['first/','mid/dle/','last/']});
 // A file that became a repository: its removal is an edit like any other.
 const removed='diff --git a/f b/f\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/f\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n';
 expect(withoutGitlinks(removed+link('f'))).toEqual({patch:removed,paths:['f/']});
 // Names git quotes, or ends with a tab.
 const odd='diff --git "a/caf\\303\\251" "b/caf\\303\\251"\nnew file mode 160000\nindex 0000000..1111111\n--- /dev/null\n+++ "b/caf\\303\\251"\n@@ -0,0 +1 @@\n+Subproject commit 1\n';
 expect(withoutGitlinks(odd).paths).toEqual(['caf\\303\\251/']);
 expect(withoutGitlinks(link('a b').replace('+++ b/a b','+++ b/a b\t')).paths).toEqual(['a b/']);
});

test('a new submodule, named in the .gitmodules of the patch, keeps its gitlink',()=>{
 const modules=(path:string)=>`diff --git a/.gitmodules b/.gitmodules\nnew file mode 100644\nindex 0000000..3333333\n--- /dev/null\n+++ b/.gitmodules\n@@ -0,0 +1,3 @@\n+[submodule "x"]\n+\tpath = ${path}\n+\turl = https://example.com/x\n`;
 expect(withoutGitlinks(modules('sub')+link('sub'))).toEqual({patch:modules('sub')+link('sub'),paths:[]});
 expect(withoutGitlinks(modules('sub')+link('other')).paths).toEqual(['other/']);
 const quoted='diff --git "a/caf\\303\\251" "b/caf\\303\\251"\nnew file mode 160000\nindex 0000000..1111111\n--- /dev/null\n+++ "b/caf\\303\\251"\n@@ -0,0 +1 @@\n+Subproject commit 1\n';
 expect(withoutGitlinks(modules('café')+quoted).paths).toEqual([]);
});

test('path diagnostics are bounded, printable and say how many there are',()=>{
 expect(omittedText(['nested/'])).toBe('"nested/" (1 untracked nested Git repository)');
 expect(omittedText(['a/','b/'],9)).toBe('"a/", "b/" and 7 more (9 untracked nested Git repositories)');
 const many=omittedPaths(Array.from({length:30},(_,i)=>`${i}${'x'.repeat(400)}\n\u202e`));
 expect(many).toHaveLength(omittedLimits.paths);
 for(const p of many){expect(p.length).toBe(omittedLimits.path);expect(p).toMatch(/^[\x20-\x7e…]*$/)}
 expect(omittedText(many).length).toBeLessThan(omittedLimits.text+omittedLimits.path);
 expect(omittedText(many)).toContain('(at least 20 untracked nested Git repositories)');
 const cp={task:'1',attempt:1,n:1,patch:''};
 expect(check['task.checkpoint']({...cp,omitted:many})).not.toBeNull();
 for(const omitted of ['x',[1],Array(65).fill('x')])expect(check['task.checkpoint']({...cp,omitted})).toBeNull();
});
