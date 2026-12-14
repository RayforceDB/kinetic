import {test,expect} from 'bun:test';
import {publicPacket} from './project-source';
const pick={repo:'RayforceDB/example',number:5,role:'review' as const,round:1,base:'a'.repeat(40),head:'b'.repeat(40)};
const pr={number:5,state:'open',draft:false,changed_files:1,base:{sha:pick.base,repo:{full_name:pick.repo,private:false}},head:{sha:pick.head,repo:{private:false}}};
const diff='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n';
test('public patch pins both refs and rejects drift',async()=>{
 let calls=0;
 const r=await publicPacket(pick,async path=>{calls++;if(calls===2){expect(path).toBe(`RayforceDB/example/compare/${pick.base}...${pick.head}`);return diff}return JSON.stringify(pr)});
 expect(calls).toBe(3);expect(r.task.source).toBe(diff);
 for(const mod of [{state:'closed'},{draft:true},{head:{sha:'c'.repeat(40),repo:{private:false}}},{base:{...pr.base,repo:{full_name:pick.repo,private:true}}},{changed_files:2}]){
  let i=0;await expect(publicPacket(pick,async()=>[JSON.stringify(pr),diff,JSON.stringify({...pr,...mod})][i++])).rejects.toThrow();
 }
});
test('no alternate paths, binary or oversize diffs',async()=>{
 let calls=0;await expect(publicPacket({...pick,repo:'RayforceDB/../other'},async()=>{calls++;return ''})).rejects.toThrow();expect(calls).toBe(0);
 for(const patch of [diff+diff,diff+'Binary files differ\n',diff+'x'.repeat(65536)+'\n',''])await expect(publicPacket(pick,async p=>p.includes('/compare/')?patch:JSON.stringify(pr))).rejects.toThrow();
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
