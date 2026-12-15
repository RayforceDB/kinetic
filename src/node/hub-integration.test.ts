import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {existsSync,mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startNode} from './node';
import {device} from './pair';
import {writeSettings,pause} from './settings';
import {fixtureRepo,fakeClaude} from './fixtures';

// The node against the real hub (src/hub/testing.ts). Skipped where that helper is not there yet.
const helper=join(import.meta.dir,'..','hub','testing.ts');
const maybe=existsSync(helper)?test:test.skip;

async function setup(mode:string){
 const {startHub}=await import(helper);
 const h=await startHub();
 const root=mkdtempSync(join(tmpdir(),'kinetic-int-'));
 const {gitBase}=fixtureRepo(root);
 const n=h.pairNode({login:'contributor',id:77});
 const dir=join(root,'state');mkdirSync(dir);
 const db=new Database(join(dir,'node.db'),{create:true});
 device(db);db.run('INSERT INTO device(id,account,publicKey,approved,login,hub) VALUES(1,?,?,1,?,?)',['a',n.publicKey,'contributor',h.url]);
 writeSettings(db,{enabled:true,agents:1});
 const node=startNode({db,origin:h.url,publicKey:n.publicKey,key:n.privateKey,bins:{claude:fakeClaude(root)},state:root,work:join(root,'work'),gitBase,env:{FAKE_MODE:mode},tools:async()=>({})});
 const events=(type:string):any[]=>h.db.query('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map((e:any)=>({subject:e.subject,...JSON.parse(e.data)}));
 const until=async(f:()=>boolean,ms=15000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(25)}};
 const open=()=>String(h.hub.coord.open({repo:'octo/demo',kind:'issue',number:3,ref:'main',role:'fix',title:'Fix the readme',authorId:1}).id);
 return {h,db,node,events,until,open,async close(){await node.stop(3000);await h.stop();rmSync(root,{recursive:true,force:true})}};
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
  expect(t.events('room.delivered').map(e=>[e.subject,e.task,e.state])).toEqual([[`#task/${id}`,Number(id),'delivered'],[`#task/${id}`,Number(id),'read']]);
 }finally{await t.close()}
},30000);
