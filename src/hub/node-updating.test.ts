import {expect,test} from 'bun:test';
import {leadActions,updateStallMs} from './lead-actions';
import {reconciler} from './reconcile';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// A node draining for an automatic update offers 0 slots (node.ts) and says why in update.state (update.ts).
// The lead is not asked to repair anything while it does, and is told once if the update stalls (#216).
const repo='octo/project',user={id:9,login:'frank'};
const wakes=(h:StartedHub)=>h.hub.store.since(0).filter(e=>e.type==='room.message'&&e.data.action);
const agent={name:'claude',state:'ready',running:0};
const update=(state:'current'|'draining'|'updating')=>({mode:'auto',updater:true,state,...state==='current'?{}:{to:'9.9.9'}});
const ready=(c:BusClient,o:{agents:number,state?:'current'|'draining'|'updating'|null,projects?:'all'|string[],paused?:boolean,tools?:Record<string,string>})=>
 c.request('ready',{agents:o.agents,projects:o.projects??'all',name:'atlas',version:'1.0.0',drafts:true,agents_detail:[agent],
  ...o.state===null?{}:{update:update(o.state??'current')},...o.paused?{paused:true}:{},...o.tools?{tools:o.tools}:{}});
async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:1,title:'Work',labels:[],user});
 let clock=Date.now();
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0},now:()=>clock});
 h.hub.coord.defineRole('review','Read it.');
 await h.hub.start();
 return {h,advance:(ms:number)=>{clock+=ms},open:(o:{authorId?:number,requires?:string[]}={})=>{
  const id=h.hub.coord.open({repo,kind:'issue',number:1,ref:'main',role:'review',title:'Review',authorId:o.authorId??42}).id;
  if(o.requires)h.db.update('task',{id},{requires:JSON.stringify(o.requires)});
  return id;
 }};
}
const state=(h:StartedHub,id:number)=>h.db.get<{state:string}>('task',{id})!.state;

test('node updating: a compatible node draining for an update is an advisory without a wake; the task starts when it is back',async()=>{
 const {h,open}=await world();
 try{
  const n=h.pairNode({login:'worker',id:501});
  const c=await h.connect(n);
  await ready(c,{agents:0,state:'draining'});
  const id=open();
  expect(state(h,id)).toBe('open');
  const rows=await h.hub.actions.list();
  expect(rows.map(r=>[r.task,r.reason])).toEqual([[id,'node-updating']]);
  expect(rows[0]!.next).not.toMatch(/requirement|restore|worker/i);
  expect(rows[0]!.evidence).toMatchObject({nodes:[{pin:n.pin,state:'draining'}],bound_ms:updateStallMs});
  expect(wakes(h)).toEqual([]);
  // The drain's reconciliation lists it as a wait, never a follow-up: no note in the follow-ups room either.
  const p=reconciler(h.hub.store).plan(rows,[]);
  expect(p.follow_ups).toEqual([]);
  expect(p.waits.counts).toEqual({'node-updating':1});
  // Updating (handed back, waiting for the updater): the same episode's kind, still no wake.
  await ready(c,{agents:0,state:'updating'});
  expect((await h.hub.actions.list()).map(r=>r.reason)).toEqual(['node-updating']);
  // It comes back on the new version with slots: the unchanged task is assigned and the advisory ends.
  c.ws.close();await Bun.sleep(30);
  const again=await h.connect(n);
  await ready(again,{agents:1,state:'current'});
  const assign=await again.next('task.assign');
  expect(Number(assign.task)).toBe(id);
  expect(state(h,id)).toBe('assigned');
  expect(await h.hub.actions.list()).toEqual([]);
  expect(h.hub.store.since(0).filter(e=>e.type==='hub.action_end')).toHaveLength(1);
  expect(wakes(h)).toEqual([]);
 }finally{await h.stop()}
});

test('node updating: a drain past the bound from its first draining ready is update-stalled with one wake, whatever the heartbeats; a hub restart keeps it',async()=>{
 const {h,advance,open}=await world();
 try{
  const n=h.pairNode({login:'worker',id:501});
  const c=await h.connect(n);
  await ready(c,{agents:0,state:'draining'});
  const id=open();
  const [first]=await h.hub.actions.list();
  expect(first).toMatchObject({reason:'node-updating',task:id});
  // Heartbeats while it drains do not move the start of the drain.
  for(let i=0;i<6;i++){advance(updateStallMs/4);await ready(c,{agents:0,state:i<3?'draining':'updating'})}
  const [stalled]=await h.hub.actions.list();
  expect(stalled).toMatchObject({reason:'update-stalled',task:id});
  expect(stalled!.id).not.toBe(first!.id);
  expect(stalled!.next).not.toMatch(/requirement/i);
  expect(wakes(h).map(e=>e.data.action)).toEqual([stalled!.id]);
  // More heartbeats, more scans and a restart: the same episode, no second wake.
  for(let i=0;i<3;i++){advance(60_000);await ready(c,{agents:0,state:'updating'});expect((await h.hub.actions.list()).map(r=>r.id)).toEqual([stalled!.id])}
  h.hub.actions.stop();
  const restarted=leadActions(h.hub.store,h.hub.coord,h.hub.backlog,()=>{});
  try{
   expect((await restarted.list()).map(r=>[r.id,r.reason])).toEqual([[stalled!.id,'update-stalled']]);
   expect(wakes(h)).toHaveLength(1);
   // It reconciles as a follow-up (the lead was told by its wake).
   expect(reconciler(h.hub.store).plan(await restarted.list(),[]).follow_ups.map(f=>f.reason)).toEqual(['update-stalled']);
   // Back with slots: assigned, the episode ends.
   await ready(c,{agents:1,state:'current'});
   expect(Number((await c.next('task.assign')).task)).toBe(id);
   expect(await restarted.list()).toEqual([]);
   expect(wakes(h)).toHaveLength(1);
  }finally{restarted.stop()}
 }finally{await h.stop()}
});

test('node updating: a new drain after the node was back is measured afresh',async()=>{
 const {h,advance,open}=await world();
 try{
  const n=h.pairNode({login:'worker',id:501});
  const c=await h.connect(n);
  await ready(c,{agents:0,state:'draining'});
  advance(updateStallMs*2);
  // Back, current, but with no slot free (it runs the agents it allows): then draining again.
  await ready(c,{agents:0,state:'current'});
  await ready(c,{agents:0,state:'draining'});
  open();
  expect((await h.hub.actions.list()).map(r=>r.reason)).toEqual(['node-updating']);
  expect(wakes(h)).toEqual([]);
 }finally{await h.stop()}
});

test('node updating: offline, held, paused, incompatible, the author\'s and older nodes still get no-eligible-node and its wake',async()=>{
 const cases:{name:string,setup:(h:StartedHub,c:BusClient,pin:string)=>Promise<unknown>,task?:{authorId?:number,requires?:string[]}}[]=[
  {name:'offline',setup:async(h,c)=>{await ready(c,{agents:0,state:'draining'});await c.close();await Bun.sleep(30)}},
  {name:'held',setup:async(h,c,pin)=>{await ready(c,{agents:0,state:'draining'});h.db.update('node',{pin},{hold:1})}},
  {name:'paused',setup:(h,c)=>ready(c,{agents:0,state:'draining',paused:true})},
  {name:'idle current, 0 slots',setup:(h,c)=>ready(c,{agents:0,state:'current'})},
  {name:'unchosen project',setup:(h,c)=>ready(c,{agents:0,state:'draining',projects:['octo/other']})},
  {name:'missing toolchain',setup:(h,c)=>ready(c,{agents:0,state:'draining'}),task:{requires:['rust']}},
  {name:'author\'s node',setup:(h,c)=>ready(c,{agents:0,state:'draining'}),task:{authorId:501}},
  {name:'older node without update',setup:(h,c)=>ready(c,{agents:0,state:null})},
 ];
 for(const k of cases){
  const {h,open}=await world();
  try{
   const n=h.pairNode({login:'worker',id:501});
   const c=await h.connect(n);
   await k.setup(h,c,n.pin);
   const id=open(k.task);
   const rows=await h.hub.actions.list();
   expect([k.name,rows.map(r=>[r.task,r.reason,r.next])]).toEqual([k.name,[[id,'no-eligible-node','Restore a compatible worker or correct the task requirements.']]]);
   expect([k.name,wakes(h).map(e=>e.data.action)]).toEqual([k.name,[rows[0]!.id]]);
  }finally{await h.stop()}
 }
});

test('node updating: beside a draining node, a compatible node with slots takes the task and an incompatible one changes nothing',async()=>{
 const {h,open}=await world();
 try{
  const draining=await h.connect(h.pairNode({login:'worker',id:501}));
  await ready(draining,{agents:0,state:'draining'});
  const other=await h.connect(h.pairNode({login:'other',id:502}));
  await ready(other,{agents:1,state:'current',projects:['octo/other']});
  const id=open();
  expect(state(h,id)).toBe('open');
  expect((await h.hub.actions.list()).map(r=>r.reason)).toEqual(['node-updating']);
  const free=await h.connect(h.pairNode({login:'third',id:503}));
  await ready(free,{agents:1,state:'current'});
  expect(Number((await free.next('task.assign')).task)).toBe(id);
  expect(await h.hub.actions.list()).toEqual([]);
  expect(wakes(h)).toEqual([]);
 }finally{await h.stop()}
});
