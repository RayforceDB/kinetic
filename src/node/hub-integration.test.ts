import {test,expect} from 'bun:test';
import {existsSync,mkdtempSync,mkdirSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startNode} from './node';
import {Rdb} from './rdb';
import {writeSettings,pause,resume} from './settings';
import {QUOTA_FALLBACK} from './agents';
import {fixtureRepo,fakeClaude} from './fixtures';

// The node against the real hub (src/hub/testing.ts). Skipped where that helper is not there yet.
const helper=join(import.meta.dir,'..','hub','testing.ts');
const maybe=existsSync(helper)?test:test.skip;

// github: the hub acts as an App with issue 3 of octo/demo, whose main is the fixture's, so work can be given (item_give).
async function setup(mode:string,o:{now?:()=>Date,env?:Record<string,string>,github?:boolean}={}){
 const {startHub,fakeGitHub}=await import(helper);
 const root=mkdtempSync(join(tmpdir(),'kinetic-int-'));
 const {gitBase}=fixtureRepo(root);
 const fake=o.github?fakeGitHub():undefined;
 if(fake){
  fake.addRepo(9,{id:100,full_name:'octo/demo',head:Bun.spawnSync(['git','rev-parse','main'],{cwd:join(gitBase,'octo','demo')}).stdout.toString().trim()});
  fake.items.get('octo/demo').push({number:3,title:'Fix the readme',labels:[],user:{id:1,login:'maintainer'}});
 }
 const h=await startHub(fake?{fake}:{});
 if(fake)await h.hub.start();
 const n=h.pairNode({login:'contributor',id:77});
 const dir=join(root,'state');mkdirSync(dir);
 const db=new Rdb({dir:join(dir,'node.rdb')});
 db.insert('device',{id:1,account:'a',publicKey:n.publicKey,approved:1,login:'contributor',hub:h.url});
 writeSettings(db,{enabled:true,agents:1});
 const node=startNode({db,origin:h.url,publicKey:n.publicKey,key:n.privateKey,bins:{claude:fakeClaude(root)},state:root,work:join(root,'work'),gitBase,env:Object.assign(o.env??{},{FAKE_MODE:mode}),tools:async()=>({}),...o.now?{now:o.now}:{}});
 const events=(type:string):any[]=>h.db.find('event',{type},{order:'seq',cols:['subject','data']}).map((e:any)=>({subject:e.subject,...JSON.parse(e.data)}));
 const until=async(f:()=>boolean,ms=15000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(25)}};
 const open=()=>String(h.hub.coord.open({repo:'octo/demo',kind:'issue',number:3,ref:'main',role:'fix',title:'Fix the readme',authorId:1}).id);
 return {h,db,node,root,pin:n.pin,events,until,open,async close(){await node.stop(3000);db.close();await h.stop();rmSync(root,{recursive:true,force:true})}};
}

maybe('a hub assigns a task to the node, which runs it and reports it done with its patch and usage',async()=>{
 const t=await setup('edit');
 try{
  await t.until(()=>t.node.bus.online());
  const id=t.open();
  await t.until(()=>t.events('task.done').some(e=>e.subject===id));
  expect(t.events('task.journal').some(e=>e.subject===id)).toBe(true);
  await t.until(()=>!t.node.snapshot().running.length&&!t.node.snapshot().outbox);
 }finally{await t.close()}
},30000);

maybe('a pause hands the task back to the hub with its work',async()=>{
 const t=await setup('slow');
 try{
  await t.until(()=>t.node.bus.online());
  const id=t.open();
  await t.until(()=>t.events('task.checkpoint').some(e=>e.subject===id));
  pause(t.db);t.node.refresh();
  await t.until(()=>t.events('task.released').some(e=>e.subject===id));
  expect(t.events('task.released').find(e=>e.subject===id).reason).toBe('yield');
 }finally{await t.close()}
},30000);

maybe('a message in the task thread reaches the running agent through its hook; the hub hears delivered and read',async()=>{
 const t=await setup('inbox');
 try{
  await t.until(()=>t.node.bus.online());
  const id=t.open();
  await t.until(()=>t.node.snapshot().running.some(r=>r.task===id&&r.phase==='running'));
  const brain=t.h.token('brain');
  const m=await t.h.tool(brain,'room_post',{room:`#task/${id}`,text:'Please also cover the empty input.'});
  await t.until(()=>t.events('task.done').some(e=>e.subject===id));
  expect((t.h.db.get('task',{id:Number(id)}) as any).output).toContain('Please also cover the empty input.');
  await t.until(()=>t.events('room.delivered').filter(e=>e.seq===m.seq).length===2);
  // Posted to #task/ID (as an older node names its room), it lands in the task's room: its issue's.
  const room=t.h.hub.rooms.resolve(`#task/${id}`);
  expect(room).toMatch(/^#octo\/demo\/\d+$/);
  expect(t.events('room.delivered').map(e=>[e.subject,e.task,e.state])).toEqual([[room,Number(id),'delivered'],[room,Number(id),'read']]);
 }finally{await t.close()}
},30000);

// Issue #293: the node ignores a note over 16 KiB, its heading included, and the hub said delivered. Here each note
// the hub sends must reach the agent's inbox, and each it refuses must leave no trace.
maybe('a note at the limit reaches the working agent\'s inbox, one byte more is refused by task_instruct and item_give, and a retry gets the whole text',async()=>{
 const env:Record<string,string>={};
 const t=await setup('slow',{env,github:true});
 env.FAKE_LOG=t.root;
 const fill=(n:number,ch:string)=>ch.repeat(Math.floor(n/Buffer.byteLength(ch)))+'x'.repeat(n%Buffer.byteLength(ch));
 try{
  await t.until(()=>t.node.bus.online());
  const op=t.h.token('chief');
  const id=(await t.h.tool(op,'item_give',{repo:'octo/demo',number:3,role:'fix'})).task as string;
  const working=()=>t.node.snapshot().running.some(r=>r.task===id&&r.phase==='running');
  await t.until(working);
  const state=()=>JSON.stringify([t.h.db.get('task',{id:Number(id)},{cols:['instructions','context','requires','why','priority']}),t.events('room.message').length,t.events('task.instructed').length,t.events('task.context').length]);
  const last=()=>t.h.db.find('event',{type:'room.message'},{order:'seq',cols:['seq','data']}).at(-1) as {seq:number,data:string};
  const arrived=(seq:number)=>t.events('room.delivered').some(e=>e.seq===seq&&e.state==='delivered');
  const taken:number[]=[];
  const instruct=(a:Record<string,unknown>)=>t.h.tool(op,'task_instruct',{task:id,...a});
  const give=(a:Record<string,unknown>)=>t.h.tool(op,'item_give',{repo:'octo/demo',number:3,role:'fix',...a});
  const takes=async(call:Promise<any>,size?:number)=>{
   const r=await call,m=last();
   expect(r.instructions?.delivered??r.delivered).toBe(true);
   if(size!==undefined)expect(Buffer.byteLength(JSON.parse(m.data).text)).toBe(size);
   taken.push(m.seq);
   await t.until(()=>arrived(m.seq));
  };
  const refuses=async(call:()=>Promise<unknown>)=>{
   const was=state();
   await expect(call()).rejects.toThrow('16385 bytes with its heading, 1 over the 16384 a node takes');
   expect(state()).toBe(was);
  };
  for(const ch of ['x','😀']){
   await refuses(()=>instruct({instructions:fill(16_356,ch)}));
   await takes(instruct({instructions:fill(16_355,ch)}),16_384);
   await refuses(()=>instruct({instructions:fill(16_324,ch)}));
   await refuses(()=>give({instructions:fill(16_324,ch),priority:5}));
   await takes(give({instructions:fill(16_323,ch)}),16_384);
   await takes(instruct({instructions:'Short.'}));
   await refuses(()=>instruct({instructions:fill(16_343,ch),append:true,requires:['rust']}));
   await takes(instruct({instructions:fill(16_342,ch),append:true}),16_384);
   await takes(instruct({instructions:''}));
  }
  // Related work: over the limit it is refused, also after instructions that fit; fewer entries arrive whole.
  const said:number[]=[];
  for(let i=0;i<10;i++)said.push((await t.h.tool(op,'room_post',{room:'#lobby',text:`Excerpt ${i} ${'e'.repeat(1500)}`})).seq);
  const context=said.map(message=>({message,note:'n'.repeat(400)})),was=state();
  await expect(instruct({instructions:'Goal: the parser.',context})).rejects.toThrow('Give context with fewer entries or shorter notes.');
  await expect(give({instructions:'Goal: the parser.',context})).rejects.toThrow('Give context with fewer entries or shorter notes.');
  expect(state()).toBe(was);
  await takes(instruct({context:context.slice(0,7)}));
  expect(JSON.parse(last().data).text).toEndWith('e'.repeat(100));
  // Every note the hub sent got there, and nothing else did.
  expect(t.events('room.delivered').filter(e=>e.state==='delivered').map(e=>e.seq)).toEqual(taken);
  // Paused, nobody works on it: the full 16 KiB are kept, and the next attempt's prompt has them whole.
  pause(t.db);t.node.refresh();
  await t.until(()=>t.events('task.released').some(e=>e.subject===id));
  const whole=fill(16_384,'é');
  expect(await instruct({instructions:whole})).toMatchObject({length:16_384,delivered:false});
  resume(t.db);t.node.refresh();
  await t.until(()=>t.h.db.count('attempt',{task:Number(id)})===2&&working());
  const prompts=()=>readdirSync(t.root).filter(f=>f.startsWith('call-')).sort().map(f=>JSON.parse(readFileSync(join(t.root,f),'utf8')).prompt as string);
  await t.until(()=>prompts().length===2);
  expect(prompts()[1]).toContain(whole);
 }finally{await t.close()}
},60000);

// Issue #46: a second usage limit, after the first block ended, used to leave the agent ready, so the
// hub handed the task straight back to the same node, attempt after attempt.
maybe('after a usage limit the hub gives the task back only once the block ended, and the node is not held',async()=>{
 let clock=new Date(2026,11,16,10);
 const env:Record<string,string>={};
 const t=await setup('quota',{now:()=>clock,env});
 const attempts=(id:string)=>t.h.db.count('attempt',{task:Number(id)});
 const claude=async()=>(await t.h.tool(t.h.token('brain'),'capacity')).by_agent.claude;
 try{
  await t.until(()=>t.node.bus.online());
  const id=t.open();
  await t.until(()=>t.events('task.released').filter(e=>e.subject===id).length===1);
  // The reset (1900000000000, bounded to QUOTA_MAX from this clock) passes; the hub gives the task back, and the agent hits the limit again.
  clock=new Date(1900000000000+60_000);t.node.refresh();
  await t.until(()=>t.events('task.released').filter(e=>e.subject===id).length===2);
  await Bun.sleep(300);
  expect(attempts(id)).toBe(2);
  expect(t.h.db.get('task',{id:Number(id)},{cols:['state']})).toEqual({state:'open'});
  // The brain sees what the scheduler does: that CLI is out of quota, with the bounded rest as its end.
  expect(await claude()).toMatchObject({ready_on:0,quota_on:1,quota_until:clock.getTime()+QUOTA_FALLBACK});
  // A held node takes nothing, even once the rest ended.
  const pin=(t.h.db.get('node',{},{cols:['pin']}) as {pin:string}).pin;
  t.h.hub.coord.hold(pin,true,{token:'test'});
  clock=new Date(clock.getTime()+QUOTA_FALLBACK+1);env.FAKE_MODE='edit';t.node.refresh();
  await Bun.sleep(300);
  expect(attempts(id)).toBe(2);
  // Let go, the node takes it and finishes it.
  t.h.hub.coord.hold(pin,false,{token:'test'});t.h.hub.bus.pump();
  await t.until(()=>t.events('task.done').some(e=>e.subject===id));
  expect(attempts(id)).toBe(3);
 }finally{await t.close()}
},30000);

maybe('node_resources samples the authenticated node before its workspace exists',async()=>{
 const t=await setup('edit');
 try{
  await t.until(()=>t.node.bus.online());
  const pin=t.pin,op=t.h.token(),before=Date.now();
  const root=join(t.root,'task-temp-v1');
  mkdirSync(root,{mode:0o700});mkdirSync(join(root,'active'));
  const sample=await t.h.tool(op,'node_resources',{pin});
  if(process.platform==='linux'&&['x64','arm64'].includes(process.arch))
   expect(sample.managed_temp).toEqual({directories:1,unrecorded:1,truncated:false});
  // The same node must still answer a legacy request with exactly the original keys.
  const legacy=await t.h.hub.bus.requestNode(pin,'node.resources',{});
  expect(legacy.ok).toBe(true);
  expect(Object.keys(legacy.result).sort()).toEqual(['cpu','disk','memory','timestamp']);
  expect(sample).toMatchObject({available:true,pin});
  const plan=await t.h.tool(op,'node_cleanup',{pin});
  expect(plan).toMatchObject({available:true,count:0,estimatedBytes:0});
  expect(await t.h.hub.bus.requestNode(pin,'node.cleanup',{path:'/'})).toEqual({ok:false,reason:'failed'});
  expect((await t.h.tool(op,'node_cleanup',{pin,preview:plan.preview})).status).toBe(plan.allowed?'applied':'disabled');
  expect((await t.h.tool(op,'node_cleanup',{pin,preview:plan.preview})).status).toBe('stale');
  expect(sample.timestamp).toBeGreaterThanOrEqual(before);
  expect(sample.disk.workspace.total_bytes).toBeGreaterThan(0);
  expect(sample.disk.tmp.free_bytes).toBeGreaterThanOrEqual(0);
  expect(sample.memory.total_bytes).toBeGreaterThan(0);
  expect(sample.cpu.loadavg).toHaveLength(3);
  expect(await t.h.hub.bus.requestNode(pin,'node.resources',{path:'/'})).toEqual({ok:false,reason:'failed'});
 }finally{await t.close()}
});
