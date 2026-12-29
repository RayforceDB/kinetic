import {expect,test} from 'bun:test';
import {fakeGitHub,give,startHub} from './testing';
import {newEdits} from './repeat-review';

const repo='octo/project',user={id:42,login:'maintainer'};
const lines=Array.from({length:30},(_,i)=>`line ${i+1}`);
const hunk=(at:number,text:string)=>`@@ -${at},3 +${at},3 @@\n ${lines[at-1]}\n-${lines[at]}\n+${text}\n ${lines[at+1]}\n`;
const patch=(...hunks:string[])=>`diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n${hunks.join('')}`;

test('new edits: only the hunks that were not there before, by their lines now; a file dropped or added is named',()=>{
 const one=patch(hunk(4,'first')),two=patch(hunk(4,'first'),hunk(20,'second'));
 expect(newEdits(one,two)).toEqual([{path:'a.txt',lines:'20-22'}]);
 expect(newEdits(two,two)).toEqual([]);
 const added='diff --git a/b.txt b/b.txt\nnew file mode 100644\n--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+new\n';
 expect(newEdits(one,added)).toEqual([{path:'b.txt',lines:'1-1'},{path:'a.txt',lines:'no longer changed'}]);
 expect(newEdits(one,'not a patch')).toBeNull();
});

test('the review after a refused one gets its findings and the lines edited since; the first review does not',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'a.txt':lines.join('\n')+'\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash',labels:[],user});
 const h=await startHub({fake:gh,catalog:true,rules:true,autopublish:false,drafts:{rounds:1,then:'design'},prStatus:{delayMs:0}});
 try{
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const done=async(output:string,p='')=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:p});await h.hub.pipeline.idle();return a};
  await give(h,repo,6,'fix');
  await done('Done.',patch(hunk(4,'first')));
  const first=await done('The empty input still crashes at line 5.\nRAN: x\nVERDICT: changes');
  expect(first.instructions??'').not.toContain('A repeat review');
  await done('Again.',patch(hunk(4,'first'),hunk(20,'second')));
  const again=await done('Fine.\nRAN: x\nVERDICT: approve');
  expect(again.instructions).toContain('## A repeat review');
  expect(again.instructions).toContain('- a.txt: 20-22');
  expect(again.instructions).toContain('The empty input still crashes at line 5.');
 }finally{await h.stop()}
});
