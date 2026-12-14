import {expect,test} from 'bun:test';
import {planReview,revalidate} from './project-parts';
const pick={repo:'RayforceDB/example',number:5,role:'review' as const,round:1,base:'a'.repeat(40),head:'b'.repeat(40)};
function file(n:number,k=17000){return `diff --git a/${n} b/${n}\n--- a/${n}\n+++ b/${n}\n@@ -1 +1 @@\n-x\n+${'ü'.repeat(k)}\n`}
const patch=file(1)+file(2)+file(3);
const mock=(source=patch,head=pick.head)=>async(path:string)=>path.includes('/files?')?JSON.stringify([1,2,3].map(n=>({filename:String(n),status:'modified',additions:1,deletions:1}))):path.includes('/compare/')?source:JSON.stringify({number:5,state:'open',draft:false,changed_files:3,additions:3,deletions:3,base:{sha:pick.base,repo:{full_name:pick.repo,private:false}},head:{sha:head,repo:{private:false}}});
test('byte-exact full file coverage; stale or incomplete plans rejected',async()=>{
 const a=await planReview(pick,mock());const [x,y,z]=a.parts;
 expect(a.parts.map(p=>p.text).join('')).toBe(patch);expect(z.end).toBe(Buffer.byteLength(patch));expect(x.end).toBe(y.start);
 expect(await revalidate(pick,a.manifest,a.parts,mock())).toEqual(a);
 for(const b of [[x,z],[x,x,z],[y,x,z],[x,y,{...z,text:'changed'}]])await expect(revalidate(pick,a.manifest,b,mock())).rejects.toThrow();
 await expect(revalidate(pick,a.manifest,a.parts,mock(patch,'c'.repeat(40)))).rejects.toThrow();
 await expect(revalidate(pick,a.manifest,a.parts,mock(patch.replace('-x','-z')))).rejects.toThrow();
 await expect(planReview(pick,mock(file(1,33000)+file(2)+file(3)))).rejects.toThrow();
});
test('parts are only for oversized text and preserve LF file boundaries',async()=>{
 for(const c of ['\r','\u2028','\u2029']){
 const patch=file(1,33000).replace('+ü','+'+'x'.repeat(10000)+c+'diff --git a/x b/x')+file(2)+file(3);
 await expect(planReview(pick,mock(patch))).rejects.toThrow('Single file');
 }
 await expect(planReview(pick,mock(file(1,10700)+file(2,10700)+file(3,10700)))).rejects.toThrow('single');
 await expect(planReview(pick,mock(patch.replace('ü','\0')))).rejects.toThrow('source');
});
import {Database} from 'bun:sqlite';
import {reviewParts,collectParts} from './part-receipts';
import {initDispatch,enqueue,nextDispatch,recordResult} from './node-dispatch';
import {checkProjectTask} from '../shared/project-packet';
for(const verdict of ['pass','changes','inconclusive','bad'])test(`component result ${verdict} never approves a PR`,async()=>{
 using db=new Database(':memory:');initDispatch(db);
 const pin='c'.repeat(64),plan=await reviewParts(pick,mock());
 const read=()=>collectParts(db,pick,plan.manifest,pin,mock());
 expect(new Set(plan.tasks.map(t=>t.id)).size).toBe(3);
 for(const [index,t] of plan.tasks.entries()){
  expect(()=>checkProjectTask(t)).toThrow();
  expect((await read()).state).toBe('incomplete');
  expect(enqueue(db,pin,t)).toBe(true);
  expect(nextDispatch(db,pin,true)?.task.id).toBe(t.id);
  const output=JSON.stringify({summary:'fixture',verdict:index===1?verdict:'pass'});
  recordResult(db,pin,{id:t.id,digest:t.digest,output});
 }
 const r=await read();expect(r.state).toBe(verdict==='bad'?'incomplete':verdict==='pass'?'integration-required':verdict);
 expect(await read()).toEqual(r);
 expect((await collectParts(db,pick,plan.manifest,'d'.repeat(64),mock())).state).toBe('incomplete');
 await expect(collectParts(db,{...pick,round:2},plan.manifest,pin,mock())).rejects.toThrow();
 await expect(collectParts(db,pick,plan.manifest,pin,mock(patch.replace('-x','-y')))).rejects.toThrow();
});
test('matching totals cannot stand in for expected file identities',async()=>{
 for(const body of [file(1).repeat(3),file(1)+file(2)+file(4),patch.replace('--- a/2','--- a/4'),patch.replace('diff --git a/1','diff --git a/4')]){
  await expect(planReview(pick,mock(body))).rejects.toThrow();
 }
});
