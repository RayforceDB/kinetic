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
