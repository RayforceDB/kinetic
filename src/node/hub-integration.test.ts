import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {existsSync,mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startNode} from './node';
import {device} from './pair';
import {writeSettings,pause} from './settings';
import {QUOTA_FALLBACK} from './agents';
import {fixtureRepo,fakeClaude} from './fixtures';

// The node against the real hub (src/hub/testing.ts). Skipped where that helper is not there yet.
const helper=join(import.meta.dir,'..','hub','testing.ts');
const maybe=existsSync(helper)?test:test.skip;

async function setup(mode:string,o:{now?:()=>Date,env?:Record<string,string>}={}){
 const {startHub}=await import(helper);
 const h=await startHub();
 const root=mkdtempSync(join(tmpdir(),'kinetic-int-'));
 const {gitBase}=fixtureRepo(root);
 const n=h.pairNode({login:'contributor',id:77});
 const dir=join(root,'state');mkdirSync(dir);
 const db=new Database(join(dir,'node.db'),{create:true});
 device(db);db.run('INSERT INTO device(id,account,publicKey,approved,login,hub) VALUES(1,?,?,1,?,?)',['a',n.publicKey,'contributor',h.url]);
 writeSettings(db,{enabled:true,agents:1});
 const node=startNode({db,origin:h.url,publicKey:n.publicKey,key:n.privateKey,bins:{claude:fakeClaude(root)},state:root,work:join(root,'work'),gitBase,env:Object.assign(o.env??{},{FAKE_MODE:mode}),tools:async()=>({}),...o.now?{now:o.now}:{}});
 const events=(type:string):any[]=>h.db.query('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map((e:any)=>({subject:e.subject,...JSON.parse(e.data)}));
 const until=async(f:()=>boolean,ms=15000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(25)}};
 const open=()=>String(h.hub.coord.open({repo:'octo/demo',kind:'issue',number:3,ref:'main',role:'fix',title:'Fix the readme',authorId:1}).id);
 return {h,db,node,root,pin:n.pin,events,until,open,async close(){await node.stop(3000);await h.stop();rmSync(root,{recursive:true,force:true})}};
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
  expect((t.h.db.query('SELECT output FROM task WHERE id=?').get(Number(id)) as any).output).toContain('Please also cover the empty input.');
  await t.until(()=>t.events('room.delivered').filter(e=>e.seq===m.seq).length===2);
  // Posted to #task/ID (as an older node names its room), it lands in the task's room: its issue's.
  const room=t.h.hub.rooms.resolve(`#task/${id}`);
  expect(room).toMatch(/^#octo\/demo\/\d+$/);
  expect(t.events('room.delivered').map(e=>[e.subject,e.task,e.state])).toEqual([[room,Number(id),'delivered'],[room,Number(id),'read']]);
 }finally{await t.close()}
},30000);

// Issue #46: a second usage limit, after the first block ended, used to leave the agent ready, so the
// hub handed the task straight back to the same node, attempt after attempt.
maybe('after a usage limit the hub gives the task back only once the block ended, and the node is not held',async()=>{
 let clock=new Date(2026,11,16,10);
 const env:Record<string,string>={};
 const t=await setup('quota',{now:()=>clock,env});
 const attempts=(id:string)=>(t.h.db.query('SELECT COUNT(*) AS n FROM attempt WHERE task=?').get(Number(id)) as {n:number}).n;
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
  expect(t.h.db.query('SELECT state FROM task WHERE id=?').get(Number(id))).toEqual({state:'open'});
  // The brain sees what the scheduler does: that CLI is out of quota, with the bounded rest as its end.
  expect(await claude()).toMatchObject({ready_on:0,quota_on:1,quota_until:clock.getTime()+QUOTA_FALLBACK});
  // A held node takes nothing, even once the rest ended.
  const pin=(t.h.db.query('SELECT pin FROM node').get() as {pin:string}).pin;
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
