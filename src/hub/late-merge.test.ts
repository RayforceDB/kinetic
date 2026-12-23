import {expect,test} from 'bun:test';
import {fakeGitHub,give,startHub} from './testing';

// A pull request's merge webhook that arrives after a later one about it (#240, item-events.ts): it is told
// once, as the merge, and changes nothing of what the later webhook set.

const repo='octo/project',user={id:42,login:'maintainer'};
const old='a'.repeat(40),head='b'.repeat(40);
const url=`https://github.com/${repo}/pull/7`;

// #7 has a live review, two finished tasks that name it, and an open draft; #5 waits for it.
async function world(f:(w:Awaited<ReturnType<typeof make>>)=>Promise<void>){
 const w=await make();
 try{await f(w)}finally{await w.h.stop()}
}
async function make(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(repo)!.push(
  {number:5,title:'On top',body:'Depends on #7',labels:[],user,pr:{head:'5'.repeat(40),headRef:'top'}},
  {number:7,title:'Base',labels:[],user,pr:{head:old,headRef:'base'}});
 const h=await startHub({fake:gh,prStatus:{delayMs:0}});
 await h.hub.start();
 const live=Number((await give(h,repo,7,'review')).task);
 const task=(number:number)=>h.db.insert('task',{repo,number,kind:'issue',role:'fix',state:'done',title:'Base',ref:'main',created_at:1,ended_at:2,pull_url:url}).id;
 const results=[task(3),task(4)];
 const draft=h.db.insert('draft',{repo,number:3,base_ref:'main',state:'open',pull_url:url,created_at:1,updated_at:1}).id;
 await h.hub.prs.check(repo,5);
 const events=(type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
 const w={gh,h,live,results,events,
  // A signed webhook about #7 as GitHub had it at second t; returns what the hub did with it.
  async send(action:string,t:number,pr:Record<string,unknown>={}):Promise<string>{
   const data:any=gh.payload(action,repo,7,{sender:user});
   Object.assign(data.pull_request,{base:{ref:'main'},updated_at:new Date(1000*t).toISOString()},pr);
   const r=await h.webhook('pull_request',data);
   expect(r.status).toBe(200);
   return ((await r.json()) as {result:string}).result;
  },
  // The merge at second t, with the fields as they were then.
  merge:(t:number,pr:Record<string,unknown>={})=>w.send('closed',t,{state:'closed',merged:true,...pr}),
  // A label put on the merged pull request, renamed and at another head since.
  label:(t:number,pr:Record<string,unknown>={})=>w.send('labeled',t,{state:'closed',merged:true,title:'Base renamed',labels:[{name:'late'}],head:{sha:head,ref:'base'},...pr}),
  // GitHub itself has #7 merged.
  merged(){const i=gh.items.get(repo)!.find(i=>i.number===7)!;i.state='closed';i.pr!.merged=true},
  async idle(){for(let i=0;i<3;i++){await Bun.sleep(5);await h.hub.prs.idle()}},
  // How often a check read #5 while f ran.
  async reads(f:()=>Promise<unknown>){
   const from=gh.calls.length;
   await f();await w.idle();
   return gh.calls.slice(from).filter(c=>c.startsWith(`GET /repos/${repo}/pulls/5/reviews`)).length;
  },
  row:()=>h.db.get<Record<string,unknown>>('item',{repo,number:7})!,
  tasks:()=>[live,...results].map(id=>h.db.get<Record<string,unknown>>('task',{id})!),
  draft:()=>h.db.get<{state:string}>('draft',{id:draft})!.state,
  waiting:()=>JSON.parse(h.db.get<{status:string}>('pr_state',{repo,number:5})!.status).blockers,
  count:()=>h.db.find('event').length,
 };
 return w;
}
type World=Awaited<ReturnType<typeof make>>;
// f is answered stale and leaves no trace: no event, no task or item changed, #5 not read.
async function ignored(w:World,f:()=>Promise<string>){
 await w.idle();
 const was={count:w.count(),row:w.row(),tasks:w.tasks(),draft:w.draft()};
 let result='';
 expect(await w.reads(async()=>{result=await f()})).toBe(0);
 expect(result).toBe('stale');
 expect({count:w.count(),row:w.row(),tasks:w.tasks(),draft:w.draft()}).toEqual(was);
}
// The merge was told once, whole.
function toldOnce(w:World){
 expect(w.events('item.closed').filter(e=>e.number===7)).toHaveLength(1);
 expect(w.events('result.merged').map(e=>e.subject)).toEqual(w.results.map(String));
 expect(w.events('result.closed')).toEqual([]);
 expect(w.events('draft.closed')).toHaveLength(1);
}

test('a merge webhook older than a later one about the merged pull request is told once, with the later fields (#240)',()=>
 world(async w=>{
  w.merged();
  await w.label(4);
  await w.idle();
  expect(w.events('item.closed')).toEqual([]);
  expect(w.waiting()).toEqual(['dependency']);
  const row=w.row();
  expect(row).toMatchObject({title:'Base renamed',labels:'["late"]',head,head_at:4000,state:'closed',merged:1});
  let result='';
  expect(await w.reads(async()=>{result=await w.merge(2)})).toBe(1);
  expect(result).toBe('cancelled 1');
  toldOnce(w);
  expect(w.events('item.closed')[0]).toMatchObject({subject:`${repo}#7`,repo,number:7,kind:'pr',title:'Base renamed',labels:['late'],state:'closed',merged:true,action:'closed',by:'maintainer'});
  expect(w.events('result.merged')[0]).toMatchObject({number:7,url,by:'maintainer',base:'main',default_branch:'main'});
  const [live,...results]=w.tasks();
  expect(live).toMatchObject({state:'cancelled'});
  for(const t of results)expect(t).toMatchObject({merged_at:expect.any(Number),closed_at:null});
  expect(w.draft()).toBe('closed');
  // The row, its observation included, is as the later webhook set it.
  expect(w.row()).toEqual(row);
  expect(w.waiting()).toEqual([]);
  // Sent again, and older still.
  await ignored(w,()=>w.merge(2));
  await ignored(w,()=>w.merge(1));
  toldOnce(w);
 }));

test('a merge webhook sent again after it was told in order is stale, also after a later one (#240)',()=>
 world(async w=>{
  w.merged();
  expect(await w.reads(()=>w.merge(2))).toBe(1);
  toldOnce(w);
  await ignored(w,()=>w.merge(2));
  await w.label(4);
  await ignored(w,()=>w.merge(2));
  toldOnce(w);
 }));

test('a merge webhook of the same second as the later one is told once, and stale when sent again (#240)',()=>
 world(async w=>{
  w.merged();
  await w.label(4);
  expect(await w.merge(4)).toBe('cancelled 1');
  toldOnce(w);
  await ignored(w,()=>w.merge(4));
  toldOnce(w);
 }));

test('a merge webhook of the same second that names another base still leaves the merge evidence in conflict (#240)',()=>
 world(async w=>{
  await w.merge(2);
  await w.idle();
  const count=w.count();
  expect(await w.merge(2,{base:{ref:'release'}})).toBe('stale');
  expect(w.count()).toBe(count);
  expect(JSON.parse(String(w.row().pr_observation))).toMatchObject({conflict:true,merged:null});
  await ignored(w,()=>w.merge(2));
 }));

test('an older closure without a merge, or of a pull request not known to be merged, stays stale (#240)',()=>
 world(async w=>{
  // Open again since.
  await w.send('reopened',3,{state:'open',merged:false});
  await ignored(w,()=>w.merge(2));
  await ignored(w,()=>w.send('closed',2,{state:'closed',merged:false}));
  // Closed, not merged.
  await w.label(4,{merged:false});
  await ignored(w,()=>w.merge(2));
  // Merged, but the older closure does not say so.
  await w.label(5);
  await ignored(w,()=>w.send('closed',2,{state:'closed',merged:false}));
  await ignored(w,()=>w.send('closed',2,{state:'closed',merged:undefined}));
  await ignored(w,()=>w.send('closed',2,{state:'closed',merged:undefined,merged_at:new Date(2000).toISOString()}));
  await ignored(w,()=>w.send('reopened',2,{state:'open',merged:false}));
  // Open in the latest webhook, which says nothing of a merge: the row keeps the flag, not the closure.
  await w.send('edited',6,{state:'open',merged:undefined});
  expect(w.row()).toMatchObject({state:'open',merged:1});
  await ignored(w,()=>w.merge(2));
  expect(w.events('item.closed')).toEqual([]);
  expect(w.tasks()[0]).toMatchObject({state:'open'});
  expect(w.draft()).toBe('open');
 }));

test('a merge told late counts after an earlier close without a merge (#240)',()=>
 world(async w=>{
  await w.send('closed',2,{state:'closed',merged:false});
  await w.send('reopened',3,{state:'open',merged:false});
  await w.label(6);
  await w.merge(5);
  expect(w.events('item.closed').map(e=>e.merged)).toEqual([false,true]);
  expect(w.events('result.merged').map(e=>e.subject)).toEqual(w.results.map(String));
  await ignored(w,()=>w.merge(5));
  await ignored(w,()=>w.send('closed',2,{state:'closed',merged:false}));
 }));

test('a dependent stays blocked after the late merge webhook while GitHub does not confirm the merge (#240)',()=>
 world(async w=>{
  // GitHub still answers that #7 is open.
  await w.label(4);
  expect(await w.reads(()=>w.merge(2))).toBe(1);
  toldOnce(w);
  expect(w.waiting()).toEqual(['dependency']);
  expect((await w.h.hub.prs.get(repo,5,true)).ready_to_merge).toBe(false);
 }));
