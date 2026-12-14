import {expect,test} from 'bun:test';
import {planReview,revalidate} from './project-parts';
const pick={repo:'RayforceDB/example',number:5,role:'review' as const,round:1,base:'a'.repeat(40),head:'b'.repeat(40)};
function file(n:number,k=17000){return `diff --git a/${n} b/${n}\n--- a/${n}\n+++ b/${n}\n@@ -1 +1 @@\n-x\n+${'ü'.repeat(k)}\n`}
const patch=file(1)+file(2)+file(3);
const mock=(source=patch,head=pick.head)=>async(path:string)=>path.includes('/compare/')?source:JSON.stringify({number:5,state:'open',draft:false,changed_files:3,additions:3,deletions:3,base:{sha:pick.base,repo:{full_name:pick.repo,private:false}},head:{sha:head,repo:{private:false}}});
test('byte-exact full file coverage; stale or incomplete plans rejected',async()=>{
 const a=await planReview(pick,mock());const [x,y,z]=a.parts;
 expect(a.parts.map(p=>p.text).join('')).toBe(patch);expect(z.end).toBe(Buffer.byteLength(patch));expect(x.end).toBe(y.start);
 expect(await revalidate(pick,a.manifest,a.parts,mock())).toEqual(a);
 for(const b of [[x,z],[x,x,z],[y,x,z],[x,y,{...z,text:'changed'}]])await expect(revalidate(pick,a.manifest,b,mock())).rejects.toThrow();
 await expect(revalidate(pick,a.manifest,a.parts,mock(patch,'c'.repeat(40)))).rejects.toThrow();
 await expect(revalidate(pick,a.manifest,a.parts,mock(patch.replace('-x','-z')))).rejects.toThrow();
 await expect(planReview(pick,mock(file(1,33000)+file(2)+file(3)))).rejects.toThrow();
});
