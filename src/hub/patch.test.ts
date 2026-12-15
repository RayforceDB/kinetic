import {test,expect} from 'bun:test';
import {applyPatch,patchContained,PatchError} from './patch';

const files:Record<string,string>={'a.txt':'one\ntwo\nthree\nfour\nfive\n','old.txt':'gone\n','name.txt':'same\n','tail.txt':'no newline'};
const read=async(p:string)=>p in files?{content:files[p]!,mode:'100644'}:null;

test('applies edits, new files, deletions, renames and newline changes',async()=>{
 const patch=[
  'diff --git a/a.txt b/a.txt','index 1111111..2222222 100644','--- a/a.txt','+++ b/a.txt',
  '@@ -1,3 +1,3 @@',' one','-two','+TWO',' three','@@ -5 +5,2 @@',' five','+six',
  'diff --git a/new.sh b/new.sh','new file mode 100755','--- /dev/null','+++ b/new.sh','@@ -0,0 +1,2 @@','+#!/bin/sh','+echo hi',
  'diff --git a/old.txt b/old.txt','deleted file mode 100644','--- a/old.txt','+++ /dev/null','@@ -1 +0,0 @@','-gone',
  'diff --git a/name.txt b/renamed.txt','similarity index 100%','rename from name.txt','rename to renamed.txt',
  'diff --git a/tail.txt b/tail.txt','--- a/tail.txt','+++ b/tail.txt','@@ -1 +1 @@','-no newline','\\ No newline at end of file','+now with one',
 ].join('\n')+'\n';
 expect(await applyPatch(patch,read)).toEqual([
  {path:'a.txt',from:'a.txt',mode:'100644',content:'one\nTWO\nthree\nfour\nfive\nsix\n'},
  {path:'new.sh',from:null,mode:'100755',content:'#!/bin/sh\necho hi\n'},
  {path:'old.txt',from:'old.txt',mode:null,content:null},
  {path:'renamed.txt',from:'name.txt',mode:'100644',content:'same\n'},
  {path:'name.txt',from:'name.txt',mode:null,content:null},
  {path:'tail.txt',from:'tail.txt',mode:'100644',content:'now with one\n'},
 ]);
});

test('refuses what it cannot apply exactly',async()=>{
 const bad=async(patch:string)=>{try{await applyPatch(patch,read);return null}catch(e){expect(e).toBeInstanceOf(PatchError);return (e as Error).message}};
 expect(await bad('diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-uno\n+one\n')).toContain('does not apply');
 expect(await bad('diff --git a/x.bin b/x.bin\nGIT binary patch\n')).toContain('Binary');
 expect(await bad('diff --git a/missing b/missing\n--- a/missing\n+++ b/missing\n@@ -1 +1 @@\n-a\n+b\n')).toContain('not in the commit');
 expect(await bad('diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n')).toContain('Truncated');
 expect(await bad('hello\n')).toContain('Not a git diff');
});

test('patchContained: every hunk already on the branch, wherever it moved',async()=>{
 const patch='diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n-b\n+c\ndiff --git a/g b/g\ndeleted file mode 100644\n--- a/g\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
 const at=(files:Record<string,string>)=>async(p:string)=>p in files?{content:files[p]!}:null;
 expect(await patchContained(patch,at({f:'top\na\nc\n'}))).toBe(true);
 expect(await patchContained(patch,at({f:'a\nb\n'}))).toBe(false);
 expect(await patchContained(patch,at({f:'a\nc\na\nb\n'}))).toBe(false);   // the old side is still there too
 expect(await patchContained(patch,at({f:'a\nc\n',g:'x\n'}))).toBe(false); // g is not deleted
 expect(await patchContained(patch,at({}))).toBe(false);
});
