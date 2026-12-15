import {test,expect} from 'bun:test';
import {publicPacket} from './project-source';
const pick={repo:'RayforceDB/example',number:5,role:'review' as const,round:1,base:'a'.repeat(40),head:'b'.repeat(40)};
const pr={number:5,state:'open',draft:false,changed_files:1,additions:1,deletions:1,base:{sha:pick.base,repo:{full_name:pick.repo,private:false}},head:{sha:pick.head,repo:{private:false}}};
const diff='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n';
const fileHeader=diff.slice(0,diff.indexOf('@@'));
const mockPatch=(patch:string,stats:Partial<typeof pr>={})=>
 publicPacket(pick,async path=>path.includes('/compare/')?patch:JSON.stringify({...pr,...stats}));

test('public patch pins both refs and rejects drift',async()=>{
 let calls=0;
 const r=await publicPacket(pick,async path=>{calls++;if(calls===2){expect(path).toBe(`RayforceDB/example/compare/${pick.base}...${pick.head}`);return diff}return JSON.stringify(pr)});
 expect(calls).toBe(3);expect(r.task.source).toBe(diff);
 for(const mod of [{state:'closed'},{draft:true},{head:{sha:'c'.repeat(40),repo:{private:false}}},{base:{...pr.base,repo:{full_name:pick.repo,private:true}}},{changed_files:2},{additions:2},{deletions:2}]){
  let i=0;await expect(publicPacket(pick,async()=>[JSON.stringify(pr),diff,JSON.stringify({...pr,...mod})][i++])).rejects.toThrow();
 }
});
test('no alternate paths, binary or oversize diffs',async()=>{
 let calls=0;await expect(publicPacket({...pick,repo:'RayforceDB/../other'},async()=>{calls++;return ''})).rejects.toThrow();expect(calls).toBe(0);
 for(const patch of [diff+diff,diff+'Binary files differ\n',diff+'x'.repeat(65536)+'\n',''])await expect(mockPatch(patch)).rejects.toThrow();
});

test('accepts complete hunks with context, zero ranges and no-newline markers',async()=>{
 const patch=fileHeader+'@@ -1,2 +1,3 @@ function\n context\n-old\n+new\n+extra\n'+
  '@@ -10 +10,0 @@\n-last\n\\ No newline at end of file\n'+
  'diff --git a/b b/b\nnew file mode 100644\nindex 0000000..123abcd\n--- /dev/null\n+++ b/b\n'+
  '@@ -0,0 +1 @@\n+added\n\\ No newline at end of file\n';
 const result=await mockPatch(patch,{changed_files:2,additions:3,deletions:2});
 expect(result.task.source).toBe(patch);
});

test('rejects short and overfull hunks even when PR totals match the body',async()=>{
 const cases=[
  {patch:diff.slice(0,-3),additions:0,deletions:1}, // Deletion followed by a missing addition.
  {patch:diff.replace('-a\n',''),additions:1,deletions:0},
  {patch:diff.replace('-1 +1','-1,2 +1,2'),additions:1,deletions:1},
  {patch:diff+'+extra\n',additions:2,deletions:1},
  {patch:diff+'-extra\n',additions:1,deletions:2},
  {patch:diff+' context\n',additions:1,deletions:1},
  {patch:fileHeader+'@@ -1 +1 @@\n-a\n@@ -10,0 +10 @@\n+b\n',additions:1,deletions:1},
 ];
 for(const {patch,...stats} of cases)await expect(mockPatch(patch,stats)).rejects.toThrow('Incomplete or unsupported patch');
});

test('rejects whole hunks or files omitted from otherwise valid diffs',async()=>{
 const omitted=[
  {tail:'@@ -10,0 +11 @@\n+later\n',stats:{additions:2}},
  {tail:'@@ -10 +9,0 @@\n-later\n',stats:{deletions:2}},
  {tail:diff.replaceAll('/a','/b'),stats:{changed_files:2,additions:2,deletions:2}},
 ];
 for(const {tail,stats} of omitted){
  expect((await mockPatch(diff+tail,stats)).task.source).toBe(diff+tail);
  await expect(mockPatch(diff,stats)).rejects.toThrow('Incomplete or unsupported patch');
 }
 await expect(mockPatch(diff,{changed_files:2})).rejects.toThrow('Incomplete or unsupported patch');
});

test('rejects unsupported patch forms and invalid PR counts',async()=>{
 for(const patch of [
  diff.slice(0,-1),
  fileHeader,
  fileHeader+'@@@ -1 -1 +1 @@@\n-a\n+b\n',
  fileHeader+'@@ -1 +1 @@\n\\ No newline at end of file\n-a\n+b\n',
 ])await expect(mockPatch(patch)).rejects.toThrow('Incomplete or unsupported patch');
 for(const patch of [
  'diff --git a/a b/a\nBinary files a/a and b/a differ\n',
  'diff --git a/a b/a\nold mode 100644\nnew mode 100755\n',
 ])await expect(mockPatch(patch,{additions:0,deletions:0})).rejects.toThrow('Incomplete or unsupported patch');
 for(const stats of [{additions:undefined},{deletions:-1},{deletions:0.5},{changed_files:0}]){
  await expect(mockPatch(diff,stats)).rejects.toThrow('Invalid PR patch counts');
 }
});

import {Database} from 'bun:sqlite';
import {deviceChannel} from './device-channel';
import {enqueue,nextDispatch,recordResult} from './node-dispatch';
import {verifyProject} from './standalone-pilot';
for(const role of ['review','code','test'] as const)test(`exact ${role} receipt cannot follow another revision or node`,async()=>{
 using db=new Database(':memory:');deviceChannel(db);
 const pin='a'.repeat(64),request=async(path:string)=>path.includes('/compare/')?diff:JSON.stringify(pr);
 const {task}=await publicPacket({...pick,role},request);
 enqueue(db,pin,task);expect(nextDispatch(db,pin,true)?.op).toBe('run');
 const output=JSON.stringify({verdict:'pass',summary:'fixture'});
 recordResult(db,pin,{id:task.id,digest:task.digest,output});
 expect(verifyProject(db,task,task.digest,pin).state).toBe(role==='review'?'verified':'proposal');
 expect(verifyProject(db,task,task.digest,'b'.repeat(64)).state).toBe('conflict');
 expect(()=>verifyProject(db,task,'c'.repeat(64),pin)).toThrow();
 const changed=(await publicPacket({...pick,role,round:2},request)).task;
 expect(verifyProject(db,changed,changed.digest,pin).state).toBe('missing');
});

test('project review permits exactly one JSON fence without editing the receipt',async()=>{
 const good='{"verdict":"changes","summary":"fixture"}';
 const fenced='```json\n'+good+'\n```\n';
 for(const output of [fenced,'intro\n'+fenced,fenced+'end',fenced+fenced,fenced.replace('{','{"verdict":"pass",')]){
  using db=new Database(':memory:');deviceChannel(db);
  const pin='a'.repeat(64),request=async(path:string)=>path.includes('/compare/')?diff:JSON.stringify(pr);
  const {task}=await publicPacket({...pick,role:'review'},request);
  enqueue(db,pin,task);nextDispatch(db,pin,true);
  recordResult(db,pin,{id:task.id,digest:task.digest,output});
  const before=db.query('SELECT result FROM node_dispatch').values();
  expect(verifyProject(db,task,task.digest,pin)).toMatchObject(output===fenced?{state:'verified',verdict:'changes'}:{state:'invalid'});
  expect(db.query('SELECT result FROM node_dispatch').values()).toEqual(before);
 }
});
