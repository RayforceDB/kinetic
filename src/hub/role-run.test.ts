import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startHub,type StartedHub} from './testing';
import {admin} from './admin';

// #84: a role's model tier and effort. The hub gives a task only to a node with a ready agent that
// runs them (within its contributor's caps), carries them in task.assign on every attempt, and keeps
// what the node says the attempt ran with.

const open=(h:StartedHub,role:string,number=1)=>h.hub.coord.open({repo:'octo/project',kind:'issue',number,ref:'a'.repeat(40),base:'main',role,title:`Item ${number}`,authorId:42}).id;
const all={tiers:['fast','standard','strong'],effort:'max'};
const ready=(agents:Record<string,unknown>[],n=1)=>({agents:n,projects:'all',agents_detail:agents.map(a=>({name:'claude',state:'ready',running:0,...a}))});
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>JSON.parse(e.data));

test('a role\'s tier and effort reach only nodes whose agents run them; older and capped nodes do not get it',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  expect(await h.tool(op,'role_define',{name:'review2',prompt:'Review hard.',model:'strong',effort:'high'})).toMatchObject({name:'review2',model:'strong',effort:'high'});
  const old=await h.connect(h.pairNode({login:'old',id:601})),capped=await h.connect(h.pairNode({login:'cap',id:602})),low=await h.connect(h.pairNode({login:'low',id:603}));
  // A node from before #84 says no tiers; one capped below strong; one whose effort cap is below high; one whose strong agent is out of quota.
  await old.request('ready',{agents:1,projects:'all',agents_detail:[{name:'claude',state:'ready',running:0,model:'opus'}]});
  await capped.request('ready',ready([{tiers:['fast','standard'],effort:'max'}]));
  await low.request('ready',ready([{...all,effort:'medium'},{name:'codex',state:'quota',until:1,...all}]));
  const id=open(h,'review2');
  await Bun.sleep(30);
  for(const c of [old,capped,low])expect(c.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.task(id)!.state).toBe('open');
  // The brain sees why: no free node runs model strong or effort high.
  const cap=await h.tool(op,'capacity');
  expect(cap.queue).toMatchObject({open:1,takeable:0,run_needs:[{needs:'model strong, effort high',open:1,takeable:0,nodes:0,free_nodes:0}]});
  expect(cap.queue.notes).toContain('1 open task needs model strong, effort high; no node online runs it');
  // A role without either still goes to any node, the older one too.
  const plain=open(h,'fix',2);
  await Bun.sleep(30);
  const got=[old,capped,low].flatMap(c=>c.seen('task.assign'));
  expect(got.map(g=>g.task)).toEqual([String(plain)]);
  const any=got[0];
  expect(any.role).toEqual({name:'fix',prompt:expect.any(String),kind:'writes'});
  // A node whose agent runs strong at high gets it, with the role's setting in task.assign.
  const good=await h.connect(h.pairNode({login:'good',id:604}));
  await good.request('ready',ready([all]));
  const a=await good.next('task.assign');
  expect(a).toMatchObject({task:String(id),attempt:1,role:{name:'review2',model:'strong',effort:'high'}});
  // A task's view says what it runs with.
  expect((await h.tool(op,'task_get',{id:String(id),journal:false})).run).toEqual({model:'strong',effort:'high'});
 }finally{await h.stop()}
});

test('a tiered task waits while the node\'s only agent that runs it is at a limit of its own, though the node has room',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  await h.tool(op,'role_define',{name:'review2',prompt:'Review hard.',model:'strong',effort:'high'});
  const c=await h.connect(h.pairNode({login:'own',id:611}));
  // 3 at once on the node; claude runs strong but is at its own limit of 1; codex has room but runs only fast.
  await c.request('ready',{agents:3,projects:'all',agents_detail:[{name:'claude',state:'ready',running:1,max:1,...all},{name:'codex',state:'ready',running:0,tiers:['fast'],effort:'max'}]});
  const id=open(h,'review2');
  await Bun.sleep(30);
  expect(c.seen('task.assign')).toEqual([]);
  // Capacity: a node runs it, none is free for it now.
  const cap=await h.tool(op,'capacity');
  expect(cap.queue).toMatchObject({open:1,takeable:0,run_needs:[{needs:'model strong, effort high',open:1,takeable:0,nodes:1,free_nodes:0}]});
  // Claude has no room under its own limit; codex has all the node's free slots (it runs nothing the hub sent).
  expect(cap.by_agent.claude.free).toBe(0);
  expect(cap.by_agent.codex.free).toBe(3);
  // A plain task still goes there, to the room codex has.
  const plain=open(h,'fix',2);
  expect((await c.next('task.assign')).task).toBe(String(plain));
  // A second tiered task waits behind the first.
  const second=open(h,'review2',3);
  // Claude has room again for one: only the first tiered task goes.
  await c.request('ready',{agents:3,projects:'all',agents_detail:[{name:'claude',state:'ready',running:0,max:1,...all},{name:'codex',state:'ready',running:1,tiers:['fast'],effort:'max'}]});
  expect(await c.next('task.assign')).toMatchObject({task:String(id),role:{name:'review2',model:'strong',effort:'high'}});
  // Capacity counts it as the pump does: Claude's only slot is taken, the second waits, codex has room.
  const interim=await h.tool(op,'capacity');
  expect(interim.by_agent.claude.free).toBe(0);
  expect(interim.queue).toMatchObject({takeable:0,run_needs:[{needs:'model strong, effort high',open:1,takeable:0,free_nodes:0}]});
  expect(interim.by_agent.codex.free).toBeGreaterThan(0);
  // Until the node says so itself, the hub counts that task as claude's: a plain task opened meanwhile goes, the second tiered one does not.
  const plain2=open(h,'fix',4);
  expect((await c.next('task.assign')).task).toBe(String(plain2));
  await Bun.sleep(30);
  expect(c.seen('task.assign')).toEqual([]);
  // The node's ready says claude runs it: still none for the second.
  await c.request('ready',{agents:3,projects:'all',agents_detail:[{name:'claude',state:'ready',running:1,max:1,...all},{name:'codex',state:'ready',running:1,tiers:['fast'],effort:'max'}]});
  await Bun.sleep(30);
  expect(c.seen('task.assign')).toEqual([]);
  // Its first ends: the second goes.
  await c.request('task.done',{task:String(id),attempt:1,output:'ok',patch:''});
  await c.request('ready',{agents:3,projects:'all',agents_detail:[{name:'claude',state:'ready',running:0,max:1,...all},{name:'codex',state:'ready',running:1,tiers:['fast'],effort:'max'}]});
  expect((await c.next('task.assign')).task).toBe(String(second));
 }finally{await h.stop()}
});

test('a resumed attempt carries the role\'s setting as it is then; handing off to a node that cannot run it goes to the queue',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  await h.tool(op,'role_define',{name:'review2',prompt:'Review hard.',model:'strong',effort:'high'});
  const id=open(h,'review2');
  const n1=await h.connect(h.pairNode({login:'one',id:701}));
  await n1.request('ready',ready([all]));
  const a1=await n1.next('task.assign');
  expect(a1.role).toMatchObject({model:'strong',effort:'high'});
  await n1.request('task.journal',{task:a1.task,attempt:1,n:0,entries:[{type:'assistant'}]});
  // Meanwhile the role asks for less effort and keeps its model (omitted keeps, null clears).
  await h.tool(op,'role_define',{name:'review2',prompt:'Review hard.',effort:'medium'});
  // A capped node running another task: the handoff may not go to it.
  const capped=await h.connect(h.pairNode({login:'cap',id:702}));
  await capped.request('ready',ready([{tiers:['fast','standard'],effort:'max'}],2));
  const other=open(h,'fix',2);
  expect((await capped.next('task.assign')).task).toBe(String(other));
  // Its own node takes nothing more (else the queue hands the task straight back to it).
  await n1.request('ready',{...ready([all]),agents:0});
  const off=await h.tool(a1.mcp.token,'task_handoff',{to:`agent:${other}`,note:'Over to you'});
  expect(off).toMatchObject({to:'queue'});
  await Bun.sleep(20);
  expect(capped.seen('task.assign')).toEqual([]);
  // Another node resumes it with the journal and the role's setting as it is now.
  const n2=await h.connect(h.pairNode({login:'two',id:703}));
  await n2.request('ready',ready([all]));
  const a2=await n2.next('task.assign');
  expect(a2).toMatchObject({task:String(id),attempt:2,role:{name:'review2',model:'strong',effort:'medium'}});
  expect(a2.journal.length).toBeGreaterThan(0);
  // Cleared, its tasks run as before.
  await h.tool(op,'role_define',{name:'review2',prompt:'Review hard.',model:null,effort:null});
  expect(h.hub.coord.runNeeds(h.hub.coord.task(id)!)).toEqual({});
  expect(events(h,'role.defined').filter(e=>e.prompt==='Review hard.').map(e=>[e.model??null,e.effort??null])).toEqual([['strong','high'],['strong','medium'],[null,null]]);
 }finally{await h.stop()}
});

test('a spawned subtask may ask for more than its role, never less; a cheaper run is a cheaper role',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  await h.tool(op,'role_define',{name:'search',prompt:'Search.',model:'standard',effort:'medium'});
  await h.tool(op,'role_define',{name:'grep',prompt:'Grep.',model:'fast',effort:'low'});
  open(h,'fix');
  const parent=await h.connect(h.pairNode({login:'alice',id:801}));
  await parent.request('ready',ready([all]));
  const p=await parent.next('task.assign');
  await expect(h.tool(p.mcp.token,'task_spawn',{role:'search',title:'t',prompt:'x',model:'opus'})).rejects.toThrow('model (fast, standard, strong)');
  // Less than the role is refused, with the way out.
  await expect(h.tool(p.mcp.token,'task_spawn',{role:'search',title:'t',prompt:'x',model:'fast'})).rejects.toThrow('cheaper role');
  await expect(h.tool(p.mcp.token,'task_spawn',{role:'search',title:'t',prompt:'x',effort:'low'})).rejects.toThrow('cheaper role');
  // A cheaper role goes to a node that runs only that.
  const {task:child}=await h.tool(p.mcp.token,'task_spawn',{role:'grep',title:'Find callers',prompt:'grep'});
  const cheap=await h.connect(h.pairNode({login:'bob',id:802}));
  await cheap.request('ready',ready([{tiers:['fast'],effort:'low'}]));
  const sub=await cheap.next('task.assign');
  expect(sub).toMatchObject({task:child,parent:p.task,role:{name:'grep',model:'fast',effort:'low'}});
  // More than the role is kept on the subtask.
  const {task:child2}=await h.tool(p.mcp.token,'task_spawn',{role:'search',title:'Deep',prompt:'grep',model:'strong',effort:'high'});
  expect(h.hub.coord.task(Number(child2))).toMatchObject({model:'strong',effort:'high'});
  expect(h.hub.coord.runNeeds(h.hub.coord.task(Number(child2))!)).toEqual({model:'strong',effort:'high'});
  expect(events(h,'task.opened').find(e=>e.parent&&e.title==='Deep')).toMatchObject({model:'strong',effort:'high'});
  // Without its own, a subtask runs with its role's; a role raised later raises a subtask's own too.
  const {task:child3}=await h.tool(p.mcp.token,'task_spawn',{role:'search',title:'Again',prompt:'grep'});
  expect(h.hub.coord.runNeeds(h.hub.coord.task(Number(child3))!)).toEqual({model:'standard',effort:'medium'});
  await h.tool(op,'role_define',{name:'search',prompt:'Search.',effort:'max'});
  expect(h.hub.coord.runNeeds(h.hub.coord.task(Number(child2))!)).toEqual({model:'strong',effort:'max'});
 }finally{await h.stop()}
});

test('what an attempt ran with is kept, shown, and an unsupported effort is never recorded as applied',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  await h.tool(op,'role_define',{name:'review2',prompt:'Review hard.',model:'strong',effort:'high'});
  const id=open(h,'review2');
  const N=h.pairNode({login:'alice',id:901}),n=await h.connect(N);
  await n.request('ready',ready([all]));
  const a=await n.next('task.assign');
  await n.request('task.usage',{task:a.task,attempt:1,input_tokens:10,output_tokens:5,agent:'claude',models:{'claude-opus-5-5':15},tier:'strong',effort:'high'});
  expect(h.hub.coord.attempt(id,1)).toMatchObject({tier:'strong',effort:'high',effort_unsupported:null});
  expect(events(h,'task.usage').at(-1)).toMatchObject({tier:'strong',effort:'high',model:'claude-opus-5-5'});
  // Shown on the Nodes view and the board's task.
  const node=(await h.tool(op,'nodes_list')).nodes.find((x:any)=>x.pin===N.pin);
  expect(node.running[0]).toMatchObject({tier:'strong',effort:'high'});
  // A later usage without them keeps what was said; the latest word on the effort stands.
  await n.request('task.usage',{task:a.task,attempt:1,input_tokens:20,output_tokens:5,agent:'claude'});
  expect(h.hub.coord.attempt(id,1)).toMatchObject({tier:'strong',effort:'high'});
  await n.request('task.usage',{task:a.task,attempt:1,input_tokens:30,output_tokens:5,agent:'gemini',effort_unsupported:'high'});
  expect(h.hub.coord.attempt(id,1)).toMatchObject({effort:null,effort_unsupported:'high'});
  expect(events(h,'task.usage').at(-1).effort).toBeUndefined();
  expect(events(h,'task.usage').at(-1).effort_unsupported).toBe('high');
  // Both at once is refused as invalid.
  await expect(n.request('task.usage',{task:a.task,attempt:1,input_tokens:40,output_tokens:5,effort:'high',effort_unsupported:'high'})).rejects.toThrow();
  // A newer node's names are taken (its tokens count) but not kept: what the hub knew stands.
  await n.request('task.usage',{task:a.task,attempt:1,input_tokens:45,output_tokens:5,tier:'frontier',effort:'ultra'});
  expect(h.hub.coord.attempt(id,1)).toMatchObject({input_tokens:45,tier:'strong',effort:null,effort_unsupported:'high'});
  await n.request('task.done',{task:a.task,attempt:1,output:'ok',patch:'',usage:{input_tokens:50,output_tokens:5,tier:'strong',effort:'high'}});
  expect(h.hub.coord.attempt(id,1)).toMatchObject({tier:'strong',effort:'high',effort_unsupported:null,input_tokens:50});
 }finally{await h.stop()}
});

test('kinetic-hub role set takes --model and --effort, keeps them when omitted and clears them with none',async()=>{
 const h=await startHub();
 const dir=mkdtempSync(join(tmpdir(),'kinetic-role-run-'));
 try{
  const out:string[]=[],err:string[]=[];
  const io={out:(l:string)=>out.push(l),err:(l:string)=>err.push(l)};
  writeFileSync(join(dir,'p.md'),'Review.');
  const set=(flags:Record<string,string>)=>admin(h.db,'role',['set','deep'],new Map(Object.entries({'prompt-file':join(dir,'p.md'),...flags})),io);
  expect(await set({model:'strong',effort:'high'})).toBe(0);
  expect(h.hub.coord.roleIn('deep','')).toMatchObject({model:'strong',effort:'high'});
  expect(await set({})).toBe(0);
  expect(h.hub.coord.roleIn('deep','')).toMatchObject({model:'strong',effort:'high',version:2});
  expect(await set({effort:'none'})).toBe(0);
  expect(h.hub.coord.roleIn('deep','')).toMatchObject({model:'strong',effort:null});
  expect(await set({model:'opus'})).toBe(2);
  expect(err.at(-1)).toBe('--model is one of fast, standard, strong, or none to clear it');
  expect(await set({effort:'ultra'})).toBe(2);
  expect(h.hub.coord.roleIn('deep','')).toMatchObject({model:'strong',effort:null,version:3});
  expect(await admin(h.db,'role',['list'],new Map(),io)).toBe(0);
  expect(out.find(l=>l.startsWith('deep\t'))).toContain('\tmodel strong\t');
  // The coordinator refuses an unknown tier whoever asks.
  expect(()=>h.hub.coord.defineRole('deep','Review.',undefined,null,undefined,{model:'huge' as never})).toThrow('model is a tier');
 }finally{rmSync(dir,{recursive:true,force:true});await h.stop()}
});
