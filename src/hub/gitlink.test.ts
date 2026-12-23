import {test,expect} from 'bun:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {applyPatch,parsePatch,patchContained,patchPaths,PatchError} from './patch';
import {mergePatch} from './merge3';

// Real tree entries, no submodule checkout or remote. Git splits a type change into two file sections.
test('gitlink metadata refuses the whole Git diff before application, containment or draft refresh reads',async()=>{
 const cwd=mkdtempSync(join(tmpdir(),'kinetic-gitlink-'));
 const git=(...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null'}});
 try{
  git('init','-q');
  const path='vendor/my lib',tree=()=>git('write-tree').trim(),empty=tree();
  const entry=(mode:string,id:string)=>{git('update-index','--add','--cacheinfo',`${mode},${id},${path}`);return tree()};
  const a=entry('160000','1'.repeat(40)),b=entry('160000','2'.repeat(40));
  const file=entry('100644',git('hash-object','-w','--stdin').trim());
  const diff=(from:string,to:string)=>git('diff','--binary','--no-renames',from,to);
  const mixed='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n'+diff(a,b);
  expect(patchPaths(mixed)).toEqual(['a',path]);
  let reads=0;
  const read=async()=>{reads++;return null};
  for(const patch of [diff(empty,a),diff(a,empty),diff(a,b),diff(file,a),diff(a,file),mixed]){
   expect(()=>parsePatch(patch)).toThrow(PatchError);
   for(const run of [()=>applyPatch(patch,read),()=>patchContained(patch,read),()=>mergePatch(patch,read,read,{ours:'draft',theirs:'main'})]){
    await expect(run()).rejects.toThrow(/unsupported gitlink.*vendor\/my lib/i);
   }
  }
  expect(reads).toBe(0);
 }finally{rmSync(cwd,{recursive:true,force:true})}
});

test('gitlink old and new modes are refused, not lookalike executable text',async()=>{
 const header='diff --git a/script b/script\n';
 for(const modes of ['old mode 160000\nnew mode 100644','old mode 100644\nnew mode 160000'])
  expect(()=>parsePatch(header+modes+'\n')).toThrow(/unsupported gitlink.*script/i);
 const content='Subproject commit '+'1'.repeat(40)+'\nnew file mode 160000\nindex abc..def 160000\n';
 const patch=header+'new file mode 100755\n--- /dev/null\n+++ b/script\n@@ -0,0 +1,3 @@\n'+content.replace(/^./gm,'+$&');
 expect(await applyPatch(patch,async()=>null)).toEqual([{path:'script',from:null,mode:'100755',content}]);
 expect(await patchContained(patch,async()=>({content}))).toBe(true);
});
