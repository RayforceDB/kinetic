import {expect,test} from 'bun:test';
import {fakeGitHub,give,startHub} from './testing';
import {createToken} from './tokens';

// A project that is on, but works only on what the lead or a person gives (settings.ts, work).
const repo='octo/project';
const patch=(n:number)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y${n}\n`;
async function world(){
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'x\n'}});
 for(const number of [6,7])gh.items.get(repo)!.push({number,title:`Crash ${number}`,labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,catalog:true,rules:true,autopublish:false,drafts:{rounds:6},prStatus:{delayMs:0},idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 const ops=createToken(h.db,'ops',Date.now(),'operator'),lead=createToken(h.db,'lead',Date.now(),'lead');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 const tasks=()=>h.db.find<{id:number,number:number,role:string,state:string,origin:string}>('task',{},{order:'id'}).map(t=>`${t.role}#${t.number} ${t.state}`);
 const settle=async()=>{for(let i=0;i<20;i++){await Bun.sleep(15);await h.hub.pipeline.idle()}};
 return {gh,h,ops,lead,c,tasks,settle,work:(work:string)=>h.tool(ops,'project_set',{repo,work})};
}
const until=async(f:()=>boolean)=>{for(let i=0;i<300&&!f();i++)await Bun.sleep(10);expect(f()).toBe(true)};

test('only what is given: free agents get nothing by themselves, what the lead gives is done, and its review waits to be given',async()=>{
 const w=await world(),{h,c}=w;
 try{
  await w.work('given');
  await c.request('ready',{agents:3,projects:'all',drafts:true});
  await h.webhook('issues',w.gh.payload('opened',repo,6));
  await w.settle();
  expect(w.tasks()).toEqual([]);
  expect((await h.tool(w.lead,'projects_list')).projects).toMatchObject([{repo,active:true,work:'given'}]);
  // The lead is told once, in the project's room, and not asked to fill the free agents.
  const said=h.db.find<{type:string,data:string}>('event',{type:'room.message'}).map(e=>JSON.parse(e.data)).filter(m=>m.about==='work');
  expect(said).toHaveLength(1);
  expect(said[0].text).toContain('only on what is given');
  expect(h.db.count('event',{type:'hub.underused'})).toBe(0);
  await give(h,repo,6,'fix');
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.\nSCOPE: fix',patch:patch(1)});
  await w.settle();
  expect(w.tasks()).toEqual(['fix#6 done']);
  // The review is still required: the lead gives it.
  expect(await h.tool(w.lead,'draft_status',{repo,number:6})).toMatchObject({ready:false,required_roles:['review']});
  await give(h,repo,6,'review');
  const r=await c.next('task.assign');
  await c.request('task.done',{task:r.task,attempt:r.attempt,output:'It leaks.\nRAN: x\nVERDICT: changes',patch:''});
  await w.settle();
  expect(w.tasks()).toEqual(['fix#6 done','review#6 done']);
  // Automatic again: the round the review asked for, and the other issue's triage.
  await w.work('auto');
  await until(()=>['fix#6 assigned','triage#7 assigned'].every(t=>w.tasks().includes(t)));
 }finally{await h.stop()}
},30000);

test('what the hub had queued waits until it is given or the project is automatic again; what was begun is finished',async()=>{
 const w=await world(),{h,c}=w;
 try{
  const open=(number:number,origin:'rule'|'lead')=>h.hub.coord.open({repo,kind:'issue',number,ref:'main',role:'triage',title:`Crash ${number}`,origin});
  open(6,'rule');open(7,'rule');
  await w.work('given');
  await c.request('ready',{agents:3,projects:'all',drafts:true});
  await w.settle();
  expect(w.tasks()).toEqual(['triage#6 open','triage#7 open']);
  open(7,'lead');
  await until(()=>w.tasks()[1]==='triage#7 assigned');
  expect(w.tasks()).toEqual(['triage#6 open','triage#7 assigned']);
  await w.work('auto');
  await until(()=>w.tasks()[0]==='triage#6 assigned');
 }finally{await h.stop()}
},30000);

test('a revision made meanwhile gets its review once the project is automatic again; only operators change it',async()=>{
 const w=await world(),{h,c}=w;
 try{
  await expect(h.tool(w.lead,'project_set',{repo,work:'given'})).rejects.toThrow('Only operators');
  await expect(w.work('off')).rejects.toThrow('auto or given');
  await w.work('given');
  await c.request('ready',{agents:3,projects:'all',drafts:true});
  await give(h,repo,6,'fix');
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.\nSCOPE: fix',patch:patch(1)});
  await w.settle();
  expect(w.tasks()).toEqual(['fix#6 done']);
  await w.work('auto');
  await until(()=>w.tasks().includes('review#6 assigned'));
  expect(w.tasks().filter(t=>t.startsWith('review#6'))).toHaveLength(1);
 }finally{await h.stop()}
},30000);
