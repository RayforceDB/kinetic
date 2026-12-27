import {expect,test} from 'bun:test';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// #412: writers at work at once on different issues of one project whose paths touch are introduced to each other, once per
// pair, by a private hub note in each one's own room, pushed to its node (peers.ts). Offline: a fake GitHub, synthetic issues.
const repo='octo/project',other='octo/other',user={id:42,login:'maintainer'};
type Gh=ReturnType<typeof fakeGitHub>;
const opts=(gh:Gh,db?:StartedHub['db'])=>({fake:gh,...db?{db}:{},autofill:false as const,backlog:{refreshMs:0,minMs:0}});
const settle=()=>Bun.sleep(150);
const diff=(...paths:string[])=>paths.map(p=>`diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-SECRET-OLD\n+SECRET-PATCH-CONTENT\n`).join('');
// The peer notes the hub wrote, in order.
const peerNotes=(h:StartedHub)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type:'room.message'},{order:'seq',cols:['seq','subject','data']})
 .map(e=>({seq:e.seq,room:e.subject,...JSON.parse(e.data)})).filter(m=>m.peer);
const triage=(h:StartedHub,gh:Gh,r:string,n:number,paths:string[])=>{
 gh.items.get(r)!.push({number:n,title:`Item ${n}`,labels:[],user});
 const now=Date.now();
 h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'triage',title:'t',state:'done',created_at:now-20_000,ended_at:now-19_000,output:`PATHS: ${paths.join(', ')}\nACCEPT: it works`});
};
function world(gh:Gh){
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'a\n'}});
 gh.addRepo(9,{id:101,full_name:other,files:{'src/a.ts':'a\n'}});
}
// A node with one agent (or more), recording the order of what it is sent: "METHOD TASK".
type Node=BusClient&{order:string[]};
let logins=600;
async function node(h:StartedHub,name:string,pair=h.pairNode({login:name,id:logins++,name}),agents=1):Promise<Node&{pair:typeof pair}>{
 const c=await h.connect(pair) as Node&{pair:typeof pair};
 c.order=[];c.pair=pair;
 c.ws.addEventListener('message',e=>{const m=JSON.parse(String(e.data));if(m.method)c.order.push(`${m.method} ${m.params?.task??''}`)});
 await c.request('ready',{agents,projects:[repo,other],name,drafts:true,agents_detail:[{name:'claude',state:'ready'}]});
 return c;
}
const open=(h:StartedHub,r:string,number:number,role='fix',ref='main')=>h.hub.coord.open({repo:r,kind:'issue',number,ref,role,title:`Item ${number}`,origin:'operator'}).id;

test('writers whose paths touch are introduced both ways at assignment, only those, and talk directly without the lead',async()=>{
 const gh=fakeGitHub();world(gh);
 const h=await startHub(opts(gh));
 try{
  for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,'x');
  triage(h,gh,repo,1,['src/a.ts','src/b.ts']);
  triage(h,gh,repo,2,['src/a.ts','src/c.ts']);
  triage(h,gh,repo,3,['src/z.ts']);   // no shared path
  triage(h,gh,repo,4,['src/a.ts']);   // a triage runs on it: not a writer
  triage(h,gh,other,1,['src/a.ts']);  // another project
  await h.hub.start();
  const lead=h.token('brain');
  // W1 runs alone: nobody to introduce.
  const n1=await node(h,'n1');
  await h.tool(lead,'item_give',{repo,number:1,role:'fix',why:'SECRET-WHY one.',instructions:'SECRET-INSTRUCTIONS one.'});
  const a1=await n1.next('task.assign');const w1=Number(a1.task);
  // Work that is not a peer: another project's writer, a writer with no shared path, a triage on a touching issue.
  const n3=await node(h,'n3');open(h,other,1);const a3=await n3.next('task.assign');
  const n4=await node(h,'n4');open(h,repo,3);await n4.next('task.assign');
  const n5=await node(h,'n5');open(h,repo,4,'triage');await n5.next('task.assign');
  await settle();
  expect(peerNotes(h)).toEqual([]);
  // W2 starts on an issue whose paths touch W1's.
  const n2=await node(h,'n2');
  await h.tool(lead,'item_give',{repo,number:2,role:'fix',why:'SECRET-WHY two.',instructions:'SECRET-INSTRUCTIONS two.'});
  const a2=await n2.next('task.assign');const w2=Number(a2.task);
  const to2=await n2.next('room.message'),to1=await n1.next('room.message');
  // The new writer's note comes after its task.assign.
  expect(n2.order.indexOf(`task.assign ${w2}`)).toBeGreaterThanOrEqual(0);
  expect(n2.order.indexOf(`task.assign ${w2}`)).toBeLessThan(n2.order.indexOf(`room.message ${w2}`));
  expect(to2).toMatchObject({task:String(w2),attempt:1,room:`#${repo}/2`,kind:'note',from:{kind:'brain',name:'hub'}});
  expect(to1).toMatchObject({task:String(w1),attempt:1,room:`#${repo}/1`,kind:'note'});
  expect(to2.text).toContain(`@agent:${w1} on #1`);
  expect(to1.text).toContain(`@agent:${w2} on #2`);
  for(const m of [to1,to2]){
   expect(m.text).toContain('Shared paths: src/a.ts.');
   for(const no of ['src/b.ts','src/c.ts','src/z.ts','SECRET','Item '])expect(m.text).not.toContain(no);
  }
  const notes=peerNotes(h);
  expect(notes.map(n=>[n.room,n.task,n.peer])).toEqual([
   [`#${repo}/2`,w2,{of:w2,task:w1,note:'introduced',paths:['src/a.ts']}],
   [`#${repo}/1`,w1,{of:w1,task:w2,note:'introduced',paths:['src/a.ts']}],
  ]);
  expect(notes.every(n=>n.for===undefined&&n.mentions.length===0)).toBe(true);
  await settle();
  for(const c of [n3,n4,n5])expect(c.seen('room.message')).toEqual([]);
  expect(a3.task).not.toBe(String(w1));

  // W2's agent writes to W1 from its own room; W1's answers back. Neither goes to the lead.
  const said=await h.tool(a2.mcp.token,'room_post',{room:`#${repo}/2`,text:`@agent:${w1} I change the parser in src/a.ts; do you touch parse()?`});
  const got1=await n1.next('room.message');
  expect(got1).toMatchObject({task:String(w1),room:`#${repo}/2`,from:{kind:'agent',task:w2}});
  const back=await h.tool(a1.mcp.token,'room_post',{room:`#${repo}/1`,text:`@agent:${w2} No, only format(); go ahead.`});
  const got2=await n2.next('room.message');
  expect(got2).toMatchObject({task:String(w2),room:`#${repo}/1`,from:{kind:'agent',task:w1},text:`@agent:${w2} No, only format(); go ahead.`});
  const data=(seq:number)=>JSON.parse(h.db.get<{data:string}>('event',{seq},{cols:['data']})!.data);
  expect(said.seq).toBe(got1.seq);
  expect(back.seq).toBe(got2.seq);
  expect(data(got1.seq).for).toBeUndefined();
  expect(data(got2.seq).for).toBeUndefined();
  // Talking starts nothing more.
  await settle();
  expect(peerNotes(h)).toHaveLength(2);
  expect(n1.seen('room.message')).toEqual([]);
  expect(n2.seen('room.message')).toEqual([]);
 }finally{await h.stop()}
});

test('a late overlap by checkpoint introduces the pair once; checkpoints, reconnects and a restart do not again; replaced and ended peers are told once',async()=>{
 const gh=fakeGitHub();world(gh);
 let h=await startHub(opts(gh));
 const nodes:BusClient[]=[];
 try{
  for(const r of ['triage','fix'])h.hub.coord.defineRole(r,'x');
  triage(h,gh,repo,1,['src/a.ts']);
  triage(h,gh,repo,2,['src/c.ts']);
  triage(h,gh,repo,3,['src/a.ts']);
  await h.hub.start();
  let n1=await node(h,'n1');nodes.push(n1);
  const w1=open(h,repo,1);const a1=await n1.next('task.assign');
  let n2=await node(h,'n2');nodes.push(n2);
  const w2=open(h,repo,2);let a2=await n2.next('task.assign');
  await settle();
  expect(peerNotes(h)).toEqual([]);
  // A checkpoint inside its own paths: nothing.
  await n2.request('task.checkpoint',{task:a2.task,attempt:a2.attempt,n:1,patch:diff('src/c.ts')});
  await settle();
  expect(peerNotes(h)).toEqual([]);
  // One that reaches W1's path: introduced, both ways, the shared path only.
  await n2.request('task.checkpoint',{task:a2.task,attempt:a2.attempt,n:2,patch:diff('src/c.ts','src/a.ts')});
  const to1=await n1.next('room.message'),to2=await n2.next('room.message');
  expect(to1.text).toContain(`@agent:${w2} on #2`);
  expect(to2.text).toContain(`@agent:${w1} on #1`);
  for(const m of [to1,to2]){expect(m.text).toContain('Shared paths: src/a.ts.');expect(m.text).not.toContain('SECRET');expect(m.text).not.toContain('src/c.ts')}
  expect(peerNotes(h)).toHaveLength(2);
  // Further checkpoints, also on more shared paths: nothing more.
  await n2.request('task.checkpoint',{task:a2.task,attempt:a2.attempt,n:3,patch:diff('src/c.ts','src/a.ts')});
  await n1.request('task.checkpoint',{task:a1.task,attempt:a1.attempt,n:1,patch:diff('src/a.ts','src/b.ts')});
  await settle();
  expect(peerNotes(h)).toHaveLength(2);
  // W2's node reconnects: a new attempt of the same task, which finds its note in its journal. W1 is not told again.
  await n2.close();
  n2=await node(h,'n2b',n2.pair);nodes.push(n2);
  a2=await n2.next('task.assign');
  expect(a2).toMatchObject({task:String(w2),attempt:2});
  expect(a2.journal.filter((e:any)=>e.type==='room.message'&&e.peer)).toMatchObject([{peer:{of:w2,task:w1,note:'introduced'}}]);
  await settle();
  expect(peerNotes(h)).toHaveLength(2);
  expect(n1.seen('room.message')).toEqual([]);
  expect(n2.seen('room.message')).toEqual([]);

  // A hub restart: both come back as new attempts; nobody is introduced again.
  for(const c of nodes)await c.close().catch(()=>{});
  nodes.length=0;
  await h.stop();
  h=await startHub(opts(gh,h.db));
  await h.hub.start();
  n1=await node(h,'n1',n1.pair);nodes.push(n1);
  const b1=await n1.next('task.assign');
  n2=await node(h,'n2',n2.pair);nodes.push(n2);
  a2=await n2.next('task.assign');
  expect([Number(b1.task),Number(a2.task)]).toEqual([w1,w2]);
  await settle();
  expect(peerNotes(h)).toHaveLength(2);
  expect(n1.seen('room.message')).toEqual([]);
  expect(n2.seen('room.message')).toEqual([]);

  // W2 is replaced (a new writer on #2 at another ref): W1 hears so once, naming the replacement.
  const w2b=open(h,repo,2,'fix','next');
  expect(w2b).not.toBe(w2);
  const replaced=await n1.next('room.message');
  expect(replaced.text).toContain(`@agent:${w2} on #2`);
  expect(replaced.text).toContain(`replaced by task ${w2b} (@agent:${w2b})`);
  expect(peerNotes(h).at(-1)).toMatchObject({room:`#${repo}/1`,peer:{of:w1,task:w2,note:'replaced',by:w2b}});
  // The replacement runs (in the slot its predecessor left); its paths do not touch W1's yet: nothing. Its patch then does:
  // a new pair, introduced once.
  expect(await n2.next('task.cancel')).toMatchObject({task:String(w2)});
  const c2=await n2.next('task.assign');
  await settle();
  expect(peerNotes(h)).toHaveLength(3);
  expect(Number(c2.task)).toBe(w2b);
  await n2.request('task.checkpoint',{task:c2.task,attempt:c2.attempt,n:1,patch:diff('src/a.ts')});
  expect((await n1.next('room.message')).text).toContain(`@agent:${w2b} on #2`);
  expect((await n2.next('room.message')).text).toContain(`@agent:${w1} on #1`);
  expect(peerNotes(h)).toHaveLength(5);

  // W1 ends: its live peer W2b hears it once; the ended W2 hears nothing.
  await n1.request('task.done',{task:b1.task,attempt:b1.attempt,output:'Fixed.',patch:diff('src/a.ts')});
  const ended=await n2.next('room.message');
  expect(ended.text).toBe(`@agent:${w1} on #1, the writer you were introduced to, has ended (done): it no longer reads messages.`);
  await h.hub.publish.idle();
  await settle();
  expect(peerNotes(h)).toHaveLength(6);
  expect(peerNotes(h).at(-1)).toMatchObject({peer:{of:w2b,task:w1,note:'ended'}});
  expect(n2.seen('room.message')).toEqual([]);
 }finally{for(const c of nodes)await c.close().catch(()=>{});await h.stop()}
});

test('a push to a stale attempt fails quietly: one note each, no more',async()=>{
 const gh=fakeGitHub();world(gh);
 const h=await startHub(opts(gh));
 try{
  for(const r of ['triage','fix'])h.hub.coord.defineRole(r,'x');
  triage(h,gh,repo,1,['src/a.ts']);
  triage(h,gh,repo,2,['src/c.ts']);
  await h.hub.start();
  const n1=await node(h,'n1');
  const w1=open(h,repo,1);await n1.next('task.assign');
  const n2=await node(h,'n2');
  open(h,repo,2);const a2=await n2.next('task.assign');
  // W1's attempt still counts as running, but its node is not the one it names any more: the push cannot go.
  h.db.update('attempt',{task:w1,outcome:null},{node:'f'.repeat(64)});
  // What each push to W1's room returned: false, the bus could not send it.
  const pushes:boolean[]=[],deliver=h.hub.rooms.deliver;
  h.hub.rooms.deliver=(m,to)=>{const sent=deliver(m,to);if(m.room===`#${repo}/1`)pushes.push(sent);return sent};
  await n2.request('task.checkpoint',{task:a2.task,attempt:a2.attempt,n:1,patch:diff('src/a.ts')});
  await n2.next('room.message');
  await settle();
  expect(peerNotes(h)).toHaveLength(2);
  expect(n1.seen('room.message')).toEqual([]);
  expect(pushes).toEqual([false]);
  await n2.request('task.checkpoint',{task:a2.task,attempt:a2.attempt,n:2,patch:diff('src/a.ts','src/c.ts')});
  await settle();
  expect(peerNotes(h)).toHaveLength(2);
  expect(pushes).toEqual([false]);
 }finally{await h.stop()}
});

test('two writers whose paths touch, assigned in one pump to one node, each get their note once, after their own task.assign',async()=>{
 const gh=fakeGitHub();world(gh);
 const h=await startHub(opts(gh));
 try{
  for(const r of ['triage','fix'])h.hub.coord.defineRole(r,'x');
  triage(h,gh,repo,1,['src/a.ts','src/b.ts']);
  triage(h,gh,repo,2,['src/a.ts']);
  await h.hub.start();
  // Both queued before any node: one node with two slots takes them in a single dispatch.
  const w1=open(h,repo,1),w2=open(h,repo,2);
  const n=await node(h,'n',undefined,2);
  const assigns=[await n.next('task.assign'),await n.next('task.assign')];
  expect(assigns.map(a=>Number(a.task)).sort()).toEqual([w1,w2].sort());
  // Each assignment's journal was built before the introduction: the push is what tells the agent.
  for(const a of assigns)expect(a.journal.filter((e:any)=>e.peer)).toEqual([]);
  const got=[await n.next('room.message'),await n.next('room.message')];
  await settle();
  expect(n.seen('room.message')).toEqual([]);
  // What the node got: per task, its task.assign, then exactly one note naming the other.
  for(const [me,peer,num] of [[w1,w2,2],[w2,w1,1]] as const){
   const mine=n.order.filter(o=>o.split(' ')[1]===String(me));
   expect(mine).toEqual([`task.assign ${me}`,`room.message ${me}`]);
   const note=got.find(m=>m.task===String(me))!;
   expect(note.text).toContain(`@agent:${peer} on #${num}`);
   expect(note.text).toContain('Shared paths: src/a.ts.');
  }
  expect(peerNotes(h)).toHaveLength(2);
  // The node reconnects: both tasks run again as new attempts, each with its own note replayed once in its journal, and
  // nothing is pushed or written again.
  await n.close();
  const again=await node(h,'n2',n.pair,2);
  const re=[await again.next('task.assign'),await again.next('task.assign')];
  for(const [me,peer] of [[w1,w2],[w2,w1]] as const){
   const a=re.find(x=>x.task===String(me))!;
   expect(a.attempt).toBe(2);
   expect(a.journal.filter((e:any)=>e.type==='room.message'&&e.peer)).toMatchObject([{peer:{of:me,task:peer,note:'introduced'}}]);
  }
  await settle();
  expect(again.seen('room.message')).toEqual([]);
  expect(peerNotes(h)).toHaveLength(2);
 }finally{await h.stop()}
});

test('a note naming the most shared paths overlap() gives says it may not name them all',async()=>{
 const gh=fakeGitHub();world(gh);
 const h=await startHub(opts(gh));
 try{
  for(const r of ['triage','fix'])h.hub.coord.defineRole(r,'x');
  const many=Array.from({length:25},(_,i)=>`src/f${i}.ts`);
  triage(h,gh,repo,1,many);
  triage(h,gh,repo,2,many);
  await h.hub.start();
  const n1=await node(h,'n1');open(h,repo,1);await n1.next('task.assign');
  const n2=await node(h,'n2');open(h,repo,2);await n2.next('task.assign');
  const note=await n2.next('room.message');
  expect(note.text).toContain(`Shared paths (the first 20): ${many.slice(0,20).join(', ')}. `);
  expect((await n1.next('room.message')).text).toContain('Shared paths (the first 20): ');
 }finally{await h.stop()}
});
