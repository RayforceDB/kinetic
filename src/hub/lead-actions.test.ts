import {expect,test} from 'bun:test';
import {backlog as makeBacklog} from './backlog';
import {leadActions} from './lead-actions';
import {fakeGitHub,startHub,type StartedHub} from './testing';

const repo='octo/project',user={id:9,login:'frank'};
const wakes=(h:StartedHub)=>h.hub.store.since(0).filter(e=>e.type==='room.message'&&e.data.action);
async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 h.hub.coord.defineRole('review','Read it.');
 return {gh,h};
}

test('lead actions: a cached failed review cannot follow a push across failed refreshes',async()=>{
 const {gh,h}=await world();
 try{
  const A='a'.repeat(40),B='b'.repeat(40),pr={head:A,headRef:'feature'};
  gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr});
  const failed=(ref:string)=>h.db.insert('task',{repo,kind:'pr',number:1,ref,role:'review',title:'t',state:'cancelled',created_at:Date.now(),ended_at:Date.now()});
  failed(A);
  await h.hub.start();
  const {actions,prs,backlog}=h.hub;
  const [first]=await actions.list();
  expect(first).toMatchObject({reason:'lead-decides',head:A});
  const get=prs.get;
  prs.get=async()=>{throw Error('offline')};
  expect(await actions.list()).toMatchObject([{id:first.id}]);
  pr.head=B;
  await h.webhook('pull_request',gh.payload('synchronize',repo,1));
  expect((await backlog.list()).accounted).toMatchObject([{head:A,reason:'lead-decides'}]);
  expect(backlog.peek(repo,1)?.error).toBe('offline');
  expect(await actions.list()).toEqual([]);
  expect(wakes(h)).toHaveLength(1);
  failed(B);
  prs.get=get;
  const [second]=await actions.list();
  expect(second).toMatchObject({reason:'lead-decides',head:B});
  expect(second.id).not.toBe(first.id);
  expect(await actions.list()).toMatchObject([{id:second.id}]);
  expect(wakes(h)).toHaveLength(2);
  actions.ack(second.id,'lead');
  actions.stop();
  const {store,coord,items}=h.hub;
  prs.get=async()=>{throw Error('offline')};
  const cold=makeBacklog(store,coord,{items,prs,refreshMs:0,minMs:0});
  const restarted=leadActions(store,coord,cold,()=>{});
  try{
   expect(await restarted.list()).toEqual([]);
   prs.get=get;
   expect(await restarted.list()).toMatchObject([{id:second.id,acknowledged:true}]);
   expect(wakes(h)).toHaveLength(2);
  }finally{restarted.stop()}
 }finally{await h.stop()}
});

test('lead actions: an unrelated unanswered question does not silence a stranded task',async()=>{
 const {gh,h}=await world();
 try{
  gh.items.get(repo)!.push({number:1,title:'Work',labels:[],user});
  await h.hub.start();
  const {store,coord,actions,backlog}=h.hub;
  store.write(emit=>emit('room.message',`#${repo}/1`,{from:{kind:'brain',name:'lead'},kind:'question',text:'Which version?',mentions:['erin']},false));
  const task=h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'review',title:'review',state:'open',created_at:Date.now()});
  const [a]=await actions.list();
  expect(a).toMatchObject({reason:'no-eligible-node',task:task.id});
  expect(wakes(h).map(e=>e.data.action)).toEqual([a.id]);
  actions.stop();
  const restarted=leadActions(store,coord,backlog,()=>{});
  try{
   expect(await restarted.list()).toMatchObject([{id:a.id}]);
   expect(wakes(h)).toHaveLength(1);
  }finally{restarted.stop()}
 }finally{await h.stop()}
});

test('lead actions: a newer subtask leaves a refusal visible until a root task answers it',async()=>{
 const {gh,h}=await world();
 try{
  gh.items.get(repo)!.push({number:1,title:'Work',labels:[],user});
  await h.hub.start();
  const key={repo,number:1,role:'review'},now=Date.now();
  const task={...key,kind:'issue',ref:'main',title:'Review',state:'cancelled'};
  const parent=h.db.insert('task',{...task,created_at:now-5,ended_at:now-2});
  const plan=h.db.insert('plan',{...key,args:'{}',why:'Review',by:'lead',state:'refused',created_at:now-4,ended_at:now-3});
  h.db.insert('task',{...task,parent:parent.id,created_at:now-2,ended_at:now-2});
  expect(await h.hub.actions.list()).toContainEqual(expect.objectContaining({reason:'plan-refused',plan:plan.id}));
  h.db.insert('task',{...task,created_at:now-1,ended_at:now});
  expect(await h.hub.actions.list()).not.toContainEqual(expect.objectContaining({reason:'plan-refused',plan:plan.id}));
 }finally{await h.stop()}
});

test('lead actions: an approved draft kept from publication by what only people settle, overtaken by a merge, is draft-blocked; agents\' blockers or no merge since are waits',async()=>{
 const {gh,h}=await world();
 try{
  await h.hub.start();
  const {store,coord}=h.hub;
  const now=Date.now();
  const draft=(n:number)=>{
   const d=h.db.insert('draft',{repo,number:n,base_ref:'main',state:'open',created_at:now-5000,updated_at:now-5000});
   const w=h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-5000,ended_at:now-4900,draft:d.id,draft_rev:1});
   h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:'["src/a.c"]',created_at:now-4900});
   h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:now-4800,ended_at:now-4700,draft:d.id,draft_rev:1,verdict:'approve'});
   return d.id;
  };
  const behind=(n:number,d:number,merged:number)=>store.write(emit=>emit('draft.behind',`${repo}#${n}`,{repo,number:n,draft:d,revision:1,merged:{repo,number:merged},files:['src/a.c']},false));
  const d1=draft(1),d2=draft(2);draft(3);
  behind(1,d1,8);behind(2,d2,9);
  const accounted=[
   {repo,number:1,reason:'draft',detail:'its draft, revision 1: the review could not tell',blockers:['verdict-unclear']},
   {repo,number:2,reason:'draft',detail:'its draft, revision 1: a review runs',blockers:['verdict-unclear','missing-role']},
   {repo,number:3,reason:'draft',detail:'its draft, revision 1: the review could not tell',blockers:['verdict-unclear']},
  ];
  const work={list:async()=>({projects:[{repo}],accounted}),peek:()=>null} as any;
  const own=leadActions(store,coord,work,()=>{});
  try{
   const rows=await own.list();
   expect(rows.map(r=>[r.number,r.reason])).toEqual([[1,'draft-blocked']]);
   expect(rows[0]).toMatchObject({revision:1,evidence:{draft:d1,revision:1,merged:[8]}});
   expect(rows[0]!.detail).toContain('#8 merged after revision 1');
   // draft.behind told the lead of the merge in the item's room: no second wake for it.
   expect(wakes(h).filter(e=>e.data.action===rows[0]!.id)).toEqual([]);
   // Another merge: another episode.
   behind(1,d1,10);
   const [next]=await own.list();
   expect(next!.id).not.toBe(rows[0]!.id);
   expect(next!.evidence).toMatchObject({merged:[8,10]});
  }finally{own.stop()}
 }finally{await h.stop()}
});

test('lead actions: answered while the hub is busy, saying nothing of an item that changed as it was read',async()=>{
 const {gh,h}=await world();
 try{
  for(const number of [1,2])gh.items.get(repo)!.push({number,title:'Change',labels:[],user,pr:{head:String(number).repeat(40),headRef:`f${number}`}});
  for(const number of [1,2])h.db.insert('task',{repo,kind:'pr',number,ref:String(number).repeat(40),role:'review',title:'t',state:'cancelled',created_at:Date.now(),ended_at:Date.now()});
  await h.hub.start();
  const {store,coord,actions,backlog}=h.hub;
  actions.stop();
  let reads=0,busy=true;
  // Something about #1 happens during every read.
  const work={...backlog,list:async(o?:any)=>{const r=await backlog.list(o);reads++;if(busy)store.write(emit=>emit('item.updated',`${repo}#1`,{repo,number:1,kind:'pr',action:'labeled'},false));return r}};
  const mine=leadActions(store,coord,work,()=>{});
  try{
   const rows=await Promise.race([mine.list(),Bun.sleep(3000).then(()=>null)]);
   expect(rows).toMatchObject([{number:2,reason:'lead-decides'}]);
   expect(reads).toBe(3);
   expect(wakes(h)).toHaveLength(1);
   busy=false;
   const both=await mine.list();
   expect(both.map(a=>a.number).sort()).toEqual([1,2]);
   // One told before and changed as it is read again keeps its episode.
   busy=true;
   h.db.update('task',{number:1},{state:'done'});
   await mine.list();
   expect(store.since(0).filter(e=>e.type==='hub.action_end')).toEqual([]);
  }finally{mine.stop()}
 }finally{await h.stop()}
});

test('lead actions: read again by itself at intervals while events keep coming, neither for each one nor never',async()=>{
 const {h}=await world();
 try{
  await h.hub.start();
  const {store,coord,actions,backlog}=h.hub;
  actions.stop();
  const at:number[]=[];
  const work={...backlog,list:async(o?:any)=>{at.push(performance.now());return backlog.list(o)}};
  const mine=leadActions(store,coord,work,()=>{},{settleMs:30,everyMs:250});
  try{
   const end=performance.now()+900;
   for(let i=0;performance.now()<end;i++){store.write(emit=>emit('graph.changed','item:x/y#1',{i},false));await Bun.sleep(10)}
   expect(at.length).toBeGreaterThanOrEqual(2);
   expect(at.length).toBeLessThanOrEqual(5);
   for(let i=1;i<at.length;i++)expect(at[i]!-at[i-1]!).toBeGreaterThanOrEqual(240);
  }finally{mine.stop()}
 }finally{await h.stop()}
});

test('lead actions: a change heard during a read by itself is read once the interval has passed, not sooner and not never',async()=>{
 const {h}=await world();
 try{
  await h.hub.start();
  const {store,coord,actions,backlog}=h.hub;
  actions.stop();
  const report=await backlog.list(),at:number[]=[];
  const work={...backlog,list:async()=>{
   at.push(performance.now());
   if(at.length===1){await Bun.sleep(5);store.write(emit=>emit('graph.changed','item:x/y#1',{},false))}
   return report;
  }};
  const mine=leadActions(store,coord,work,()=>{},{settleMs:60,everyMs:400});
  try{
   // The first read is void for the change and made anew at once.
   const reads=async(n:number)=>{for(const end=Date.now()+5000;at.length<n;await Bun.sleep(5))if(Date.now()>end)throw Error(`read ${at.length} times, not ${n}`)};
   await reads(2);
   await Bun.sleep(250);
   expect(at).toHaveLength(2);
   await reads(3);
   expect(at[2]!-at[1]!).toBeGreaterThanOrEqual(390);
  }finally{mine.stop()}
 }finally{await h.stop()}
});
