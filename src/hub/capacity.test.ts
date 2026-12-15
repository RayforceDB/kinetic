import {test,expect} from 'bun:test';
import {codes} from '../shared/bus';
import {startHub,type StartedHub} from './testing';

// What agents are free for (HUB.md, The brain: capacity): the capacity tool, the Nodes view over
// MCP, and hub.idle / hub.busy on the transitions.

const open=(h:StartedHub,repo:string,number:number,authorId=42)=>
 h.hub.coord.open({repo,kind:'issue',number,ref:'a'.repeat(40),base:'main',role:'fix',title:`Fix ${number}`,authorId}).id;
const project=(h:StartedHub,id:number,repo:string)=>h.db.run('INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (?,?,7,1,0)',[id,repo]);
const events=(h:StartedHub,type:string)=>h.db.query<{data:string},[string]>('SELECT data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=2000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}

test('capacity counts free agents per node, CLI and project, respecting chosen projects, holds, authors and quotas',async()=>{
 const h=await startHub();
 try{
  project(h,1,'octo/a');project(h,2,'octo/b');
  const op=h.token('brain');
  const A=h.pairNode({login:'alice',id:501,name:'laptop'}),B=h.pairNode({login:'bob',id:502}),C=h.pairNode({login:'carol',id:503});
  const a=await h.connect(A),b=await h.connect(B),c=await h.connect(C);
  await a.request('ready',{agents:2,projects:['octo/a'],name:'atlas',agents_detail:[{name:'claude',state:'ready',running:0,model:'opus'},{name:'codex',state:'quota',until:1900000000000,running:0,model:'default'}]});
  await c.request('ready',{agents:1,projects:['octo/b'],agents_detail:[{name:'claude',state:'ready',running:0}]});
  h.hub.coord.hold(C.pin,true,{token:'test'});
  await b.request('ready',{agents:1,projects:'all',agents_detail:[{name:'claude',state:'ready',running:0},{name:'gemini',state:'disabled'}]});
  // Alice asked for this one: her node may not take it, Bob's does.
  const t1=open(h,'octo/a',1,501);
  const given=await b.next('task.assign');
  expect(given.task).toBe(String(t1));
  // What Bob's agent actually ran on, as its node reports it.
  await b.request('task.usage',{task:given.task,attempt:given.attempt,input_tokens:900,output_tokens:100,agent:'claude',models:{'claude-sonnet-5-5':1000}});
  // And another of hers: nobody free may take it.
  open(h,'octo/a',2,501);
  await Bun.sleep(20);
  expect(a.seen('task.assign')).toEqual([]);
  const r=await h.tool(op,'capacity');
  expect(r).toMatchObject({nodes_online:3,nodes_held:1,nodes_free:1,agents_total:4,running:1,free:2,waiting_for_person:0,idle:true,
   queue:{open:1,takeable:0,by_project:{'octo/a':1},by_role:{fix:1}}});
  expect(r.by_agent).toEqual({
   claude:{enabled_on:3,ready_on:3,quota_on:0,running:0,free:2,models:{configured:{opus:1,default:2},actual:{'claude-sonnet-5-5':1}}},
   codex:{enabled_on:1,ready_on:0,quota_on:1,running:0,free:0,quota_until:1900000000000,models:{configured:{default:1},actual:{}}},
   gemini:{enabled_on:0,ready_on:0,quota_on:0,running:0,free:0,models:{configured:{},actual:{}}}});
  expect(r.projects).toEqual([{repo:'octo/a',nodes:2,free:2,open:1,takeable:0},{repo:'octo/b',nodes:1,free:0,open:0,takeable:0}]);
  expect(r.nodes.find((n:any)=>n.pin===A.pin)).toEqual({pin:A.pin,name:'atlas',login:'alice',agents:2,running:0,free:2,hold:false,projects:['octo/a'],agents_ready:['claude'],
   tools:null,provides:[],models:{claude:{configured:'opus',actual:null}}});
  expect(r.nodes.find((n:any)=>n.pin===B.pin).models).toEqual({claude:{configured:'default',actual:'claude-sonnet-5-5'}});
  // The Nodes view: each agent with the model chosen and the one it last ran on, each running task with its model.
  const bob=(await h.tool(op,'nodes_list')).nodes.find((n:any)=>n.pin===B.pin);
  expect(bob.agents_detail.find((d:any)=>d.name==='claude')).toEqual({name:'claude',state:'ready',running:0,last_model:'claude-sonnet-5-5'});
  expect(bob.running[0]).toMatchObject({agent:'claude',model:'claude-sonnet-5-5',models:{'claude-sonnet-5-5':1000}});
  expect(r.nodes.find((n:any)=>n.pin===C.pin)).toMatchObject({hold:true,free:0});
  // Someone else's task in octo/b: Carol's node is held, Bob's busy, Alice did not choose it.
  open(h,'octo/b',3);
  await Bun.sleep(20);
  expect((await h.tool(op,'capacity')).queue).toMatchObject({open:2,takeable:0,by_project:{'octo/a':1,'octo/b':1}});
  // Let go, Carol's node takes it.
  h.hub.coord.hold(C.pin,false,{token:'test'});h.hub.bus.pump();
  await c.next('task.assign');
  expect(await h.tool(op,'capacity')).toMatchObject({running:2,free:2,queue:{open:1,takeable:0}});
 }finally{await h.stop()}
});

test('nodes_list and node_get show the board\'s Nodes view to the brain',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  const A=h.pairNode({login:'alice',id:501,name:'laptop'});
  const a=await h.connect(A);
  await a.request('ready',{agents:1,projects:'all',name:'atlas',version:'1.0.1',limit:2,paused:true,reason:'daily cap reached',agents_detail:[{name:'claude',state:'ready',running:0,model:'opus'}]});
  const list=await h.tool(op,'nodes_list');
  expect(list.nodes).toEqual([expect.objectContaining({pin:A.pin,login:'alice',device:'laptop',name:'atlas',version:'1.0.1',online:true,hold:false,agents:1,limit:2,
   paused:true,reason:'daily cap reached',projects:'all',agents_detail:[{name:'claude',state:'ready',running:0,model:'opus',last_model:null}],running:[]})]);
  const one=await h.tool(op,'node_get',{pin:A.pin});
  expect(one.node.pin).toBe(A.pin);
  expect(one.history.map((e:any)=>e.type)).toEqual(['node.ready']);
  await expect(h.tool(op,'node_get',{pin:'nope'})).rejects.toThrow('No such node');
 }finally{await h.stop()}
});

test('hub.idle when agents are free with nothing to take, hub.busy when that stops, once per transition',async()=>{
 const h=await startHub({idle:{delayMs:20,quietMs:0}});
 try{
  project(h,1,'octo/a');
  const op=h.token('brain');
  const brain=await h.connect(op);
  await brain.request('subscribe',{topics:['capacity']});
  // Nobody else may hear it: not anonymous boards, not nodes.
  await expect((await h.board()).request('subscribe',{topics:['capacity']})).rejects.toMatchObject({code:codes.denied});
  const A=h.pairNode({login:'alice',id:501,name:'laptop'});
  const a=await h.connect(A);
  await expect(a.request('subscribe',{topics:['capacity']})).rejects.toMatchObject({code:codes.denied});
  await a.request('ready',{agents:1,projects:['octo/a'],name:'atlas',agents_detail:[{name:'claude',state:'ready'}]});
  // The public hub.capacity comes on this topic too.
  let idle=await brain.next('event');
  expect(idle).toMatchObject({type:'hub.capacity',data:{agents:1,nodes:1}});
  idle=await brain.next('event');
  expect(idle).toMatchObject({type:'hub.idle',subject:'hub',data:{free:1,nodes:1,queue_open:0,takeable:0,agents:{claude:1},any_project:false,
   projects_with_free_agents:['octo/a'],free_nodes:[{pin:A.pin,name:'atlas',free:1,projects:['octo/a'],agents:['claude']}]}});
  // A task: it is taken, nobody is free.
  const t=open(h,'octo/a',1);
  await a.next('task.assign');
  await until(()=>events(h,'hub.busy').length===1);
  expect(events(h,'hub.busy')[0]).toEqual({free:0,running:1,queue_open:0,takeable:0});
  // Done: free again, the queue empty.
  await a.request('task.done',{task:String(t),attempt:1,output:'ok',patch:''});
  await until(()=>events(h,'hub.idle').length===2);
  // Further changes that keep it idle say nothing more.
  await a.request('ready',{agents:1,projects:['octo/a'],name:'atlas',agents_detail:[{name:'claude',state:'ready'}]});
  open(h,'octo/b',2);   // a project the node did not choose: still idle
  await Bun.sleep(100);
  expect(events(h,'hub.idle').length).toBe(2);
  expect(events(h,'hub.busy').length).toBe(1);
  // The node goes away: nobody is free, so it is not idle any more.
  await a.close();
  await until(()=>events(h,'hub.busy').length===2);
  expect(h.hub.capacity.report()).toMatchObject({free:0,idle:false,queue:{open:1}});
 }finally{await h.stop()}
});

test('a second hub.idle waits for the quiet time; a restarted hub remembers the last state',async()=>{
 const h=await startHub({idle:{delayMs:10,quietMs:400}});
 try{
  project(h,1,'octo/a');
  const A=h.pairNode({login:'alice',id:501});
  const a=await h.connect(A);
  await a.request('ready',{agents:1,projects:'all'});
  await until(()=>events(h,'hub.idle').length===1);
  const t=open(h,'octo/a',1);
  await a.next('task.assign');
  await until(()=>events(h,'hub.busy').length===1);
  await a.request('task.done',{task:String(t),attempt:1,output:'ok',patch:''});
  await Bun.sleep(100);
  expect(events(h,'hub.idle').length).toBe(1);
  // Once the quiet time is over, one check tells it.
  await until(()=>events(h,'hub.idle').length===2,2000);
  // A second watcher over the same log starts from what it last said: no repeat.
  const again=h.hub.capacity.watch({delayMs:0,quietMs:0});
  await Bun.sleep(50);
  again.stop();
  expect(events(h,'hub.idle').length).toBe(2);
 }finally{await h.stop()}
});

test('a task that requires toolchains goes only to a node that has them, and capacity agrees',async()=>{
 const h=await startHub();
 try{
  project(h,1,'octo/a');
  const op=h.token('brain');
  const P=h.pairNode({login:'pat',id:601}),C=h.pairNode({login:'cid',id:602}),O=h.pairNode({login:'old',id:603});
  const p=await h.connect(P),c=await h.connect(C),o=await h.connect(O);
  // A node with Python only, one with a C toolchain only, one too old to say.
  await p.request('ready',{agents:1,projects:'all',name:'py',tools:{python3:'3.13.5',uv:'0.13.15'}});
  await c.request('ready',{agents:1,projects:'all',name:'cc',tools:{clang:'19.1.7',make:'4.4.1','pkg:libpq-dev':'17.2-1'}});
  await o.request('ready',{agents:1,projects:'all',name:'old'});
  // The role says C and make by default; one task asks for Python instead.
  await h.tool(op,'role_define',{name:'fix',prompt:'Fix it.',requires:['cc','make']});
  expect((await h.tool(op,'role_define',{name:'fix',prompt:'Fix it, again.'})).requires).toEqual(['cc','make']);
  h.hub.coord.pendRequires('octo/a',2,'fix',['python']);
  const t1=open(h,'octo/a',1);
  const a1=await c.next('task.assign');
  expect(a1.task).toBe(String(t1));
  const t2=open(h,'octo/a',2);
  expect((await p.next('task.assign')).task).toBe(String(t2));
  expect(h.db.query('SELECT 1 FROM pending_requires').all()).toEqual([]);
  // Rust: no node has it. It waits, and capacity says why, though the old node is free.
  const t3=open(h,'octo/a',3);
  expect((await h.tool(op,'task_instruct',{task:String(t3),requires:['rust']})).requires).toEqual(['rust']);
  await Bun.sleep(20);
  expect(o.seen('task.assign')).toEqual([]);
  const r=await h.tool(op,'capacity');
  expect(r).toMatchObject({free:1,idle:true,queue:{open:1,takeable:0,requirements:[{requires:'rust',open:1,takeable:0,nodes:0,free_nodes:0}],
   notes:['1 open task needs rust; no node online has it']}});
  expect(r.nodes.find((n:any)=>n.pin===C.pin)).toMatchObject({tools:{clang:'19.1.7',make:'4.4.1'},provides:['cc','make','pkg:libpq-dev']});
  expect(r.nodes.find((n:any)=>n.pin===O.pin)).toMatchObject({tools:null,provides:[]});
  // The board's Nodes view (and nodes_list) shows them too.
  const card=(await h.tool(op,'nodes_list')).nodes.find((n:any)=>n.pin===P.pin);
  expect(card).toMatchObject({tools:{python3:'3.13.5',uv:'0.13.15'},provides:['python','uv']});
  expect(require('node:fs').readFileSync(require('node:path').join(import.meta.dir,'../../board/app.js'),'utf8')).toContain('Toolchains');
  // A Debian package an agent added: the C node has it, and is busy.
  await h.tool(op,'task_instruct',{task:String(t3),requires:['pkg:libpq-dev']});
  expect((await h.tool(op,'capacity')).queue.notes).toEqual(['1 open task needs pkg:libpq-dev; no free node has it']);
  await expect(h.tool(op,'task_instruct',{task:String(t3),requires:['cobol']})).rejects.toThrow('requires is a list');
  await expect(h.tool(op,'task_instruct',{task:String(t3)})).rejects.toThrow('Give instructions, requires or both');
  // Clearing it, the role's default applies (cc and make): still nobody free has them.
  await h.tool(op,'task_instruct',{task:String(t3),requires:[]});
  expect((await h.tool(op,'task_get',{id:String(t3),journal:false})).needs).toEqual(['cc','make']);
  // Once the C node is free, it takes it.
  await c.request('task.done',{task:a1.task,attempt:a1.attempt,output:'done',patch:''});
  expect((await c.next('task.assign')).task).toBe(String(t3));
  expect(h.db.query<{type:string},[]>("SELECT type FROM event WHERE type='task.required'").all().length).toBeGreaterThanOrEqual(3);
 }finally{await h.stop()}
});
