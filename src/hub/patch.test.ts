import {test,expect} from 'bun:test';
import {applyPatch,blobId,maxBinaryBytes,maxBinaryTotal,patchContained,patchPaths,PatchError} from './patch';
import {fixtureBytes,gitBlobId,gitLiteral,newBinaryDiff} from './testing';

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

// Binary literals (git diff --binary): disposable fixtures, two 3248-byte new files beside a C file.
const one=fixtureBytes(3248,1),two=fixtureBytes(3248,2);
const cFile='diff --git a/test/t.c b/test/t.c\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/test/t.c\n@@ -0,0 +1,2 @@\n+#include "t.h"\n+int main(void){return 0;}\n';
const mixed=newBinaryDiff('test/golden/one.bin',one)+newBinaryDiff('test/golden/two.bin',two)+cFile;

test('applies new binary literals beside text, with their exact bytes',async()=>{
 const changes=await applyPatch(mixed,read);
 expect(changes.map(c=>({...c,content:c.encoding?null:c.content}))).toEqual([
  {path:'test/golden/one.bin',from:null,mode:'100644',content:null,encoding:'base64'},
  {path:'test/golden/two.bin',from:null,mode:'100644',content:null,encoding:'base64'},
  {path:'test/t.c',from:null,mode:'100644',content:'#include "t.h"\nint main(void){return 0;}\n'},
 ]);
 expect(Buffer.from(changes[0]!.content!,'base64').equals(one)).toBe(true);
 expect(Buffer.from(changes[1]!.content!,'base64').equals(two)).toBe(true);
 expect(blobId(Buffer.from(changes[0]!.content!,'base64'))).toBe(gitBlobId(one));
 // An executable binary keeps its mode; a patch that ends without the final newline still reads.
 expect((await applyPatch(newBinaryDiff('run.bin',one,{mode:'100755'}).replace(/\n+$/,''),read))[0]).toMatchObject({mode:'100755',encoding:'base64'});
});

test('refuses binary changes it cannot verify or bound, whole',async()=>{
 const bad=async(patch:string)=>{try{await applyPatch(patch,read);return null}catch(e){expect(e).toBeInstanceOf(PatchError);return (e as Error).message}};
 const good=newBinaryDiff('g.bin',one),lit=gitLiteral(one);
 // Corrupt input: a wrong blob id, a flipped data character, a wrong length letter, a wrong size, no reverse literal.
 expect(await bad(newBinaryDiff('g.bin',one,{id:gitBlobId(two)})+cFile)).toContain('does not match its blob id');
 const dataLine=lit.split('\n')[1]!;
 expect(await bad(good.replace(dataLine,dataLine.slice(0,10)+(dataLine[10]==='0'?'1':'0')+dataLine.slice(11)))).toMatch(/Corrupt|blob id/);
 expect(await bad(good.replace(dataLine,'y'+dataLine.slice(1)))).toContain('Corrupt');
 expect(await bad(good.replace('literal 3248','literal 3247'))).toContain('Corrupt');
 expect(await bad(good.replace(/literal 0\n[^\n]*\n\n$/,''))).toContain('Corrupt');
 expect(await bad(good.replace(dataLine,dataLine.replace(/.$/,'"')))).toContain('Corrupt');
 // Formats it does not take: an abbreviated blob id, a delta, a changed or deleted binary, a symlink, git's summary line.
 expect(await bad(good.replace(gitBlobId(one),gitBlobId(one).slice(0,7)))).toContain('full blob id');
 expect(await bad(good.replace('literal 3248','delta 3248'))).toContain('deltas');
 expect(await bad(`diff --git a/a.txt b/a.txt\nindex ${'1'.repeat(40)}..${gitBlobId(one)} 100644\nGIT binary patch\n${lit}${gitLiteral(Buffer.from(files['a.txt']!))}`)).toContain('new regular files');
 expect(await bad(`diff --git a/a.txt b/a.txt\ndeleted file mode 100644\nindex ${'1'.repeat(40)}..${'0'.repeat(40)}\nGIT binary patch\n${gitLiteral(new Uint8Array(0))}${lit}`)).toContain('new regular files');
 expect(await bad(newBinaryDiff('l.bin',one,{mode:'120000'}))).toContain('new regular files');
 expect(await bad('diff --git a/x.bin b/x.bin\nindex 1111111..2222222 100644\nBinary files a/x.bin and b/x.bin differ\n')).toContain('--binary');
 // Limits: one file over the bound (refused by its declared size, before inflating), and a patch over the total.
 const huge=fixtureBytes(maxBinaryBytes+1,3);
 expect(await bad(newBinaryDiff('h.bin',huge))).toContain(`over ${maxBinaryBytes} bytes`);
 const quarter=Array.from({length:5},(_,i)=>newBinaryDiff(`q${i}.bin`,fixtureBytes(maxBinaryBytes,10+i))).join('');
 expect(await bad(quarter)).toContain(`over ${maxBinaryTotal} bytes`);
 // A literal that inflates past its declared size is refused, not buffered.
 expect(await bad(good.replace('literal 3248','literal 100'))).toContain('Corrupt');
});

test('patchContained: a binary file is there only with the same bytes',async()=>{
 const text=Buffer.from('plain text, valid UTF-8\n');
 const patch=newBinaryDiff('t.bin',text);
 expect(await patchContained(patch,async p=>p==='t.bin'?{content:text.toString()}:null)).toBe(true);
 expect(await patchContained(patch,async p=>p==='t.bin'?{content:'other\n'}:null)).toBe(false);
 expect(await patchContained(patch,async()=>null)).toBe(false);
});

test('patchPaths: the paths a patch names, from its headers, binaries skipped and never decoded',()=>{
 const text=[
  'diff --git a/a.txt b/a.txt','index 1111111..2222222 100644','--- a/a.txt','+++ b/a.txt',
  // Hunk lines that look like headers are counted as content, not read as paths.
  '@@ -1,2 +1,2 @@','--- a/not-a-path.txt','+++ b/not-a-path.txt',' one',
  'diff --git a/name.txt b/renamed.txt','similarity index 100%','rename from name.txt','rename to renamed.txt',
  'diff --git "a/sp ace.md" "b/sp ace.md"','--- "a/sp ace.md"','+++ "b/sp ace.md"','@@ -1 +1 @@','-x','\\ No newline at end of file','+y',
  'diff --git a/old.txt b/old.txt','deleted file mode 100644','--- a/old.txt','+++ /dev/null','@@ -1 +0,0 @@','-gone',
 ].join('\n')+'\n';
 expect(patchPaths(text).sort()).toEqual(['a.txt','name.txt','old.txt','renamed.txt','sp ace.md']);
 const one=fixtureBytes(3248,1);
 // A binary the hub would refuse (wrong blob id, over the bound, a delta) still names its path: nothing is decoded.
 const wrongId=newBinaryDiff('test/golden/one.bin',one,{id:'f'.repeat(40)});
 const tooBig=`diff --git a/test/big.bin b/test/big.bin\nnew file mode 100644\nindex ${'0'.repeat(40)}..${'1'.repeat(40)}\nGIT binary patch\nliteral ${maxBinaryTotal*2}\nzcmXp\n\nliteral 0\nHcmV?d00001\n\n`;
 const delta='diff --git a/test/d.bin b/test/d.bin\nindex 1111111..2222222 100644\nGIT binary patch\ndelta 12\nzcmXp\n\ndelta 0\nHcmV?d00001\n\n';
 expect(patchPaths(newBinaryDiff('test/golden/two.bin',one)+wrongId+tooBig+delta)).toEqual(['test/golden/two.bin','test/golden/one.bin','test/big.bin','test/d.bin']);
 expect(()=>patchPaths('not a diff')).toThrow(PatchError);
 expect(()=>patchPaths('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n one\n')).toThrow('Truncated hunk');
 expect(patchPaths('')).toEqual([]);
 // Git does not quote a path for its spaces: the header is split where both halves name the same path.
 expect(patchPaths(newBinaryDiff('test/golden files/one.bin',one))).toEqual(['test/golden files/one.bin']);
 expect(patchPaths('diff --git a/my dir/run.sh b/my dir/run.sh\nold mode 100644\nnew mode 100755\n')).toEqual(['my dir/run.sh']);
 expect(patchPaths('diff --git a/a b.md b/a b.md\n--- a/a b.md\t\n+++ b/a b.md\t\n@@ -1 +1 @@\n-x\n+y\n')).toEqual(['a b.md']);
 expect(patchPaths('diff --git a/old name.md b/new name.md\nsimilarity index 100%\nrename from old name.md\nrename to new name.md\n')).toEqual(['old name.md','new name.md']);
});

// Git's own output (git diff --binary) for f: "old\n" to "new\n" and to "new" (#134).
const toLF='diff --git a/f b/f\nindex 3367afd..3e75765 100644\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n';
const toNoLF='diff --git a/f b/f\nindex 3367afd..3e5126c 100644\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file\n';
const oldF=async(p:string)=>p==='f'?{content:'old\n',mode:'100644'}:null;

test('applies complete Git diffs to and from a final newline exactly',async()=>{
 expect(await applyPatch(toLF,oldF)).toEqual([{path:'f',from:'f',mode:'100644',content:'new\n'}]);
 expect(await applyPatch(toNoLF,oldF)).toEqual([{path:'f',from:'f',mode:'100644',content:'new'}]);
 // A final no-newline marker that lacks only its own newline is still the marker.
 expect(await applyPatch(toNoLF.slice(0,-1),oldF)).toEqual([{path:'f',from:'f',mode:'100644',content:'new'}]);
 expect(await applyPatch('',oldF)).toEqual([]);
});

test('refuses a hunk record cut before its newline instead of completing it',async()=>{
 const clipped=[toLF.slice(0,toLF.indexOf('+new')+3),toNoLF.slice(0,toNoLF.indexOf('+new')+3),toNoLF.slice(0,toNoLF.indexOf('+new')+4),
  toLF.slice(0,toLF.indexOf('-old')+4),'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-old\n+new\n tw'];
 for(const patch of clipped){
  let error:unknown=null,changes:unknown=null;
  try{changes=await applyPatch(patch,async p=>p==='f'?{content:'old\ntwo\n',mode:'100644'}:null)}catch(e){error=e}
  expect(changes).toBeNull();
  expect(error).toBeInstanceOf(PatchError);
  expect((error as Error).message).toStartWith('Truncated hunk');
  let contained:unknown=null;
  try{contained=await patchContained(patch,async()=>({content:'ne\n'}))}catch(e){contained=e}
  expect(contained).toBeInstanceOf(PatchError);
 }
});

test('a quoted path is git\'s octal UTF-8 bytes decoded as UTF-8; one that is not UTF-8 is refused',async()=>{
 const tree:Record<string,string>={'ж.txt':'one\n','tab\there':'x\n'};
 const at=async(p:string)=>p in tree?{content:tree[p]!,mode:'100644'}:null;
 const patch=['diff --git "a/\\320\\266.txt" "b/\\320\\266.txt"','--- "a/\\320\\266.txt"','+++ "b/\\320\\266.txt"','@@ -1 +1 @@','-one','+two',
  'diff --git "a/tab\\there" "b/tab\\there"','deleted file mode 100644','--- "a/tab\\there"','+++ /dev/null','@@ -1 +0,0 @@','-x',''].join('\n');
 expect(await applyPatch(patch,at)).toMatchObject([{path:'ж.txt',content:'two\n'},{path:'tab\there',content:null}]);
 expect(patchPaths(patch)).toEqual(['ж.txt','tab\there']);
 await expect(applyPatch('diff --git "a/caf\\351" "b/caf\\351"\nnew file mode 100644\n--- /dev/null\n+++ "b/caf\\351"\n@@ -0,0 +1 @@\n+x\n',at)).rejects.toThrow('not UTF-8');
});

test('a mode-only change of a name with a space, which git leaves unquoted and gives no ---/+++ lines, applies',async()=>{
 const at=async(p:string)=>p==='run me'?{content:'echo hi\n',mode:'100644'}:null;
 expect(await applyPatch('diff --git a/run me b/run me\nold mode 100644\nnew mode 100755\n',at)).toMatchObject([{path:'run me',content:'echo hi\n',mode:'100755'}]);
});
