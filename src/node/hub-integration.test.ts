import {test,expect} from 'bun:test';
import {existsSync,mkdtempSync,mkdirSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {startNode} from './node';
import {Rdb} from './rdb';
import {writeSettings,pause,resume} from './settings';
import {QUOTA_FALLBACK} from './agents';
import {fixtureRepo,fakeClaude} from './fixtures';
import {isResources} from '../shared/resources';

// The node against the real hub (src/hub/testing.ts). Skipped where that helper is not there yet.
const helper=join(import.meta.dir,'..','hub','testing.ts');
const maybe=existsSync(helper)?test:test.skip;

// github: the hub acts as an App with issue 3 of octo/demo, whose main is the fixture's, so work can be given (item_give).
async function setup(mode:string,o:{now?:()=>Date,env?:Record<string,string>,github?:boolean,operators?:string[],clean?:boolean}={}){
 const {startHub,fakeGitHub}=await import(helper);
 const root=mkdtempSync(join(tmpdir(),'kinetic-int-'));
 const {gitBase,head}=fixtureRepo(root);
 const fake=o.github?fakeGitHub():undefined;
 if(fake){
  fake.addRepo(9,{id:100,full_name:'octo/demo',head:Bun.spawnSync(['git','rev-parse','main'],{cwd:join(gitBase,'octo','demo')}).stdout.toString().trim()});
  fake.items.get('octo/demo').push({number:3,title:'Fix the readme',labels:[],user:{id:1,login:'maintainer'}});
 }
 const h=await startHub({...fake?{fake}:{},...o.operators?{operators:o.operators}:{}});
 if(fake)await h.hub.start();
 const n=h.pairNode({login:'contributor',id:77});
 const dir=join(root,'state');mkdirSync(dir);
 const db=new Rdb({dir:join(dir,'node.rdb')});
 db.insert('device',{id:1,account:'a',publicKey:n.publicKey,approved:1,login:'contributor',hub:h.url});
 writeSettings(db,{enabled:true,agents:1});
 const env=Object.assign(o.env??{},{FAKE_MODE:mode});
 // start again after node.stop: the same node, restarted.
 const start=()=>startNode({db,origin:h.url,publicKey:n.publicKey,key:n.privateKey,bins:{claude:fakeClaude(root)},state:root,work:join(root,'work'),gitBase,env,tools:async()=>({}),...o.now?{now:o.now}:{},...o.clean?{clean:{tmp:join(root,'tmp'),root,isolated:()=>true}}:{}});
 if(o.clean)mkdirSync(join(root,'tmp'));
 const node=start();
 const events=(type:string):any[]=>h.db.find('event',{type},{order:'seq',cols:['subject','data']}).map((e:any)=>({subject:e.subject,...JSON.parse(e.data)}));
 const until=async(f:()=>boolean,ms=15000)=>{const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(25)}};
 const open=()=>String(h.hub.coord.open({repo:'octo/demo',kind:'issue',number:3,ref:'main',role:'fix',title:'Fix the readme',authorId:1}).id);
 return {h,fake,head,db,node,start,root,pin:n.pin,events,until,open,async close(){await node.stop(3000);db.close();await h.stop();rmSync(root,{recursive:true,force:true})}};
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

// Issue #346: work a stopped node handed back waited for another contributor's full node, whoever was free.
maybe('a node that stopped cleanly gets its task back when it returns while the other account is full, with its journal and patch in the workspace',async()=>{
 const t=await setup('slow');
 let back:ReturnType<typeof t.start>|null=null;
 try{
  await t.until(()=>t.node.bus.online());
  const id=t.open();
  await t.until(()=>t.events('task.checkpoint').some(e=>e.subject===id));
  const other=await t.h.connect(t.h.pairNode({login:'other',id:78}));
  await other.request('ready',{agents:1,projects:'all'});
  const busy=t.h.hub.coord.open({repo:'octo/demo',kind:'issue',number:4,ref:'main',role:'fix',title:'Another',authorId:1}).id;
  expect((await other.next('task.assign')).task).toBe(String(busy));
  await t.node.stop(10_000);
  expect(t.h.db.get('attempt',{task:Number(id),n:1},{cols:['outcome','reason']})).toEqual({outcome:'yield',reason:'stopped'});
  expect(t.h.hub.coord.task(Number(id))!.patch).toContain('+edited by fake claude');
  back=t.start();
  await t.until(()=>back!.snapshot().running.some(r=>r.task===id&&r.phase==='running'));
  expect(t.h.db.get('attempt',{task:Number(id),n:2},{cols:['node','outcome']})).toEqual({node:t.pin,outcome:null});
  const journal=[...new Bun.Glob('**/.kinetic/journal.jsonl').scanSync({cwd:join(t.root,'work'),dot:true,absolute:true})];
  expect(journal).toHaveLength(1);
  const sent=t.events('task.journal').filter(e=>e.subject===id&&e.attempt===1).flatMap(e=>e.entries);
  expect(sent.length).toBeGreaterThan(0);
  expect(readFileSync(journal[0]!,'utf8').trim().split('\n').map(l=>JSON.parse(l))).toEqual(expect.arrayContaining(sent));
  // The agent adds one line each time it runs: the stopped attempt's is there, and its own after it.
  const readme=join(journal[0]!,'..','..','README.md');
  await t.until(()=>readFileSync(readme,'utf8')==='# demo\nedited by fake claude\nedited by fake claude\n');
  expect(other.seen('task.assign')).toEqual([]);
 }finally{await back?.stop(3000);await t.close()}
},60000);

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

// Issue #296: a review at work was given a retired role's findings on the hub only; the agent never heard of them.
// The fake agent reports what its hook showed it.
async function reviewing(o:{sources?:number,report?:string,instructions?:string}={}){
 const env:Record<string,string>={};
 const t=await setup('listen',{env,github:true,operators:['boss']});
 env.FAKE_LOG=env.FAKE_GO=t.root;
 t.fake.items.get('octo/demo').push({number:7,title:'Add a feature',labels:[],user:{id:1,login:'maintainer'},pr:{head:t.head,headRef:'feature'}});
 await t.until(()=>t.node.bus.online());
 const op=t.h.token('chief'),board=await t.h.board(t.h.signIn('boss',602));
 const lead=(a:Record<string,unknown>={})=>t.h.tool(op,'item_give',{repo:'octo/demo',number:7,role:'review',...a});
 const id=(await lead({...o.instructions?{instructions:o.instructions}:{}})).task as string;
 await t.until(()=>t.node.snapshot().running.some(r=>r.task===id&&r.phase==='running'));
 // Roles that asked for changes at an older head, gone since.
 const sources=Array.from({length:o.sources??1},(_,i)=>String(t.h.db.insert('task',{repo:'octo/demo',kind:'pr',number:7,ref:'c'.repeat(40),base:'main',role:`audit-${i}`,title:'Add a feature',state:'done',
  output:`${o.report??'The key ignores the locale.'}\nVERDICT: changes`,verdict:'changes',created_at:1,ended_at:2+i}).id));
 const task=()=>t.h.db.get('task',{id:Number(id)}) as Record<string,any>;
 const notes=()=>t.h.db.find('event',{type:'room.message'},{order:'seq',cols:['seq','data']}).map((e:any)=>({seq:e.seq as number,...JSON.parse(e.data)})).filter((m:any)=>m.task===Number(id)&&/^(Related work|Added to|Instructions for|The instructions)/.test(m.text));
 const arrived=()=>t.events('room.delivered').filter(e=>e.state==='delivered').map(e=>e.seq);
 const end=async()=>{writeFileSync(join(t.root,'end'),'');await t.until(()=>t.events('task.done').some(e=>e.subject===id));return task().output as string};
 const prompts=()=>readdirSync(t.root).filter(f=>f.startsWith('call-')).sort().map(f=>JSON.parse(readFileSync(join(t.root,f),'utf8')).prompt as string);
 return {...t,op,lead,id,sources,task,notes,arrived,end,prompts,give:()=>board.request('project.give',{repo:'octo/demo',number:7,role:'review'})};
}
const ask=(task:string)=>`DISPOSITION: ${task} addressed|obsolete|outstanding`;
const times=(text:string,part:string)=>text.split(part).length-1;

for(const via of ['item_give','project.give'] as const)
 maybe(`a retired role's findings reach the review already at work, once, through ${via}; the attempt that takes over has them in its assignment`,async()=>{
  const t=await reviewing();
  try{
   const give=()=>via==='item_give'?t.lead():t.give(),source=t.sources[0]!;
   expect(String((await give()).task)).toBe(t.id);
   await t.until(()=>t.arrived().length===2);
   const [context,request]=t.notes();
   expect(t.arrived()).toEqual([context!.seq,request!.seq]);
   // Again, and several at once: nothing more is said.
   await give();await Promise.all([t.lead(),t.give(),give()]);
   expect(t.notes()).toHaveLength(2);
   // The node goes on pause: the next attempt has both with its task.
   pause(t.db);t.node.refresh();
   await t.until(()=>t.events('task.released').some(e=>e.subject===t.id));
   resume(t.db);t.node.refresh();
   await t.until(()=>t.prompts().length===2&&t.node.snapshot().running.some(r=>r.task===t.id&&r.phase==='running'));
   expect(t.prompts()[0]).not.toContain('DISPOSITION');
   expect(t.prompts()[1]).toContain(`### task ${source}: `);
   expect(t.prompts()[1]).toContain('> The key ignores the locale.');
   expect(t.prompts()[1]).toContain(`${ask(source)} — why`);
   await give();
   expect(t.notes()).toHaveLength(2);
   expect(await t.end()).not.toContain('DISPOSITION');
  }finally{await t.close()}
 },30000);

maybe('the review at work says what it was shown of the findings: the evidence, then the request',async()=>{
 const t=await reviewing();
 try{
  await t.lead();
  await t.until(()=>t.arrived().length===2);
  const said=await t.end(),source=t.sources[0]!;
  expect(said).toContain(`### task ${source}: Add a feature`);
  expect(said).toContain('> The key ignores the locale.');
  expect(said).toContain('## Findings of a role that no longer exists');
  expect(times(said,`${ask(source)} — why`)).toBe(1);
  expect(times(said,'[Kinetic room message')).toBe(2);
  await t.until(()=>t.events('room.delivered').filter(e=>e.state==='read').length===2);
 }finally{await t.close()}
},30000);

maybe('a give with instructions and context, again and at once, then changed: the agent is shown each thing once',async()=>{
 const t=await reviewing();
 try{
  const post=async(text:string)=>(await t.h.tool(t.op,'room_post',{room:'#lobby',text})).seq as number;
  const args={instructions:'Look at the lexer.',context:[{message:await post('Decision one.')}]};
  await Promise.all([t.lead(args),t.lead(args),t.lead(args)]);
  await t.lead(args);await t.lead(args);
  await t.until(()=>t.arrived().length===4);
  const next={instructions:'Look at the parser.',context:[{message:await post('Decision two.')}]};
  await t.lead(next);await Promise.all([t.lead(next),t.lead(next)]);
  await t.until(()=>t.arrived().length===6);
  const said=await t.end(),source=t.sources[0]!;
  expect(t.notes()).toHaveLength(6);
  expect(times(said,'[Kinetic room message')).toBe(6);
  for(const once of [`### task ${source}: `,'> The key ignores the locale.','> Decision one.','> Decision two.','Instructions for this task:\n\nLook at the lexer.'])expect(times(said,once)).toBe(1);
  // The request as added, then as part of the instructions that replaced those.
  expect(times(said,`${ask(source)} — why`)).toBe(2);
  expect(said).toContain('They are now:\n\nLook at the parser.\n\n## Findings of a role that no longer exists');
 }finally{await t.close()}
},30000);

maybe('ten findings with no room for them in the review\'s instructions: what the agent is shown asks for each, and names those left out',async()=>{
 const t=await reviewing({sources:10,report:'The bound is off by one. '.repeat(100),instructions:'x'.repeat(16_000)});
 try{
  await t.lead();await t.give();
  await t.until(()=>t.arrived().length===1);
  expect(t.notes()).toHaveLength(1);
  const note=t.notes()[0]!.text as string,said=await t.end();
  // The node shows the first 8000 characters, and says how to read the rest (#294: that very message), which gives all of it.
  const {seq}=t.notes()[0]!,pointer=/\[cut: read the whole message with room_read \{room: "#octo\/demo\/7"(?:, since: (\d+), limit: 1)?\}\]/.exec(said)!;
  expect([undefined,String(seq-1)]).toContain(pointer[1]);
  expect((await t.h.tool(t.op,'room_read',{room:'#octo/demo/7',since:seq-1,limit:1})).map((m:any)=>[m.seq,m.text])).toEqual([[seq,note]]);
  const left=t.sources.filter(s=>!note.includes(`### task ${s}: `));
  expect(left.length).toBeGreaterThan(0);
  const named=/Left out of this note for lack of room: .*/.exec(said)![0];
  for(const s of t.sources){
   expect(said).toContain(`${ask(s)} — why`);
   expect(named.includes(`task ${s} (`)).toBe(left.includes(s));
  }
  // Said nothing of them, it does not count as asked: they still want a review.
  expect((await t.h.hub.prs.get('octo/demo',7,true)).carried.map((c:any)=>[c.task,c.asked])).toEqual(t.sources.map(s=>[s,undefined]));
 }finally{await t.close()}
},30000);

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
  // Each optional field comes back only under its own flag: managed_temp alone never brings cgroup_memory.
  const temp=await t.h.hub.bus.requestNode(pin,'node.resources',{},{managed_temp:true});
  expect(temp.ok&&temp.result).not.toHaveProperty('cgroup_memory');
  const cg=await t.h.hub.bus.requestNode(pin,'node.resources',{},{cgroup_memory:true});
  expect(cg.ok&&cg.result).not.toHaveProperty('managed_temp');
  expect(isResources(cg.ok&&cg.result)&&isResources(temp.ok&&temp.result)).toBe(true);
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

maybe('the hub cleans an idle node of what attempts left outside their own temp, not one that works, and gives it work again',async()=>{
 const env:Record<string,string>={},t=await setup('slow',{clean:true,env});
 try{
  await t.until(()=>t.node.bus.online());
  const op=t.h.token(),one=async(apply=false)=>(await t.h.tool(op,'nodes_clean',{pins:[t.pin],...apply?{apply}:{}})).nodes[0];
  const left=join(t.root,'tmp','build');mkdirSync(left);writeFileSync(join(left,'out'),'x'.repeat(9000));
  const id=t.open();
  await t.until(()=>t.events('task.checkpoint').some(e=>e.subject===id));
  expect(await one(true)).toMatchObject({state:'busy',ready:false,running:1});
  expect(existsSync(left)).toBe(true);
  await t.h.tool(op,'node_hold',{pin:t.pin,hold:true});
  await t.h.tool(op,'task_cancel',{id,reason:'enough'});
  await t.until(()=>!t.node.snapshot().running.length&&!t.node.snapshot().outbox);
  expect(await one()).toMatchObject({state:'leftovers',hold:true});
  expect(await one(true)).toMatchObject({state:'clean',ready:true,hold:true,before:{entries:expect.any(Number)}});
  expect(existsSync(left)).toBe(false);
  expect(t.events('node.cleaned')).toEqual([expect.objectContaining({subject:t.pin,state:'clean',left:0})]);
  env.FAKE_MODE='edit';
  await t.h.tool(op,'node_hold',{pin:t.pin,hold:false});
  const next=t.open();
  await t.until(()=>t.events('task.done').some(e=>e.subject===next));
 }finally{await t.close()}
},30000);

// The whole chain: a fix, a review that asks for changes, and the next fix by another contributor's node. What the first
// writer thought and tried must be in the second one's workspace and prompt: a round is a task of its own, with a journal of its own.
maybe('after a review asked for changes, the writer on another node starts with the first writer\'s journal and report',async()=>{
 const env:Record<string,string>={FAKE_SAY:' A lock deadlocks in close(), so I used a queue.\nSCOPE: fix'};
 const t=await setup('edit',{github:true,env});
 env.FAKE_LOG=t.root;
 const root=mkdtempSync(join(tmpdir(),'kinetic-int-b-'));
 let second:ReturnType<typeof startNode>|null=null,db:Rdb|null=null;
 try{
  await t.until(()=>t.node.bus.online());
  const op=t.h.token('chief'),give=async(role:string)=>(await t.h.tool(op,'item_give',{repo:'octo/demo',number:3,role})).task as string;
  const done=(id:string)=>t.until(()=>t.events('task.done').some(e=>e.subject===id));
  const first=await give('fix');await done(first);
  await t.node.stop(3000);
  const r=await t.h.connect(t.h.pairNode({login:'reviewer',id:78}));
  await r.request('ready',{agents:1,projects:'all',drafts:true});
  const review=await give('review'),a=await r.next('task.assign');
  expect([a.task,a.earlier]).toEqual([review,undefined]);
  await r.request('task.done',{task:review,attempt:1,output:'The queue is never closed.\nVERDICT: changes',patch:''});
  await r.close();
  const n=t.h.pairNode({login:'other',id:79}),dir=join(root,'state');mkdirSync(dir);
  db=new Rdb({dir:join(dir,'node.rdb')});
  db.insert('device',{id:1,account:'b',publicKey:n.publicKey,approved:1,login:'other',hub:t.h.url});
  writeSettings(db,{enabled:true,agents:1});
  const log=join(root,'log');mkdirSync(log);
  second=startNode({db,origin:t.h.url,publicKey:n.publicKey,key:n.privateKey,bins:{claude:fakeClaude(root)},state:root,work:join(root,'work'),gitBase:join(t.root,'git'),env:{FAKE_MODE:'slow',FAKE_LOG:log},tools:async()=>({})});
  await t.until(()=>second!.bus.online());
  const next=await give('fix');
  await t.until(()=>second!.snapshot().running.some(x=>x.task===next&&x.phase==='running')&&readdirSync(log).length>0);
  const files=[...new Bun.Glob('**/.kinetic/rounds/revision-1.jsonl').scanSync({cwd:join(root,'work'),dot:true,absolute:true})];
  expect(files).toHaveLength(1);
  const events=readFileSync(files[0]!,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  const sent=t.events('task.journal').filter(e=>e.subject===first).flatMap(e=>e.entries);
  expect(sent.length).toBeGreaterThan(0);
  expect(events).toEqual(sent);
  const {prompt}=JSON.parse(readFileSync(join(log,readdirSync(log)[0]!),'utf8'));
  expect(prompt).toContain('## Earlier rounds of this draft');
  expect(prompt).toContain(`Its journal: .kinetic/rounds/revision-1.jsonl, ${sent.length} events.`);
  expect(prompt).toContain('A lock deadlocks in close(), so I used a queue.');
  expect(prompt).toContain('leave with task_note what the diff does not show');
 }finally{await second?.stop(3000);db?.close();await t.close();rmSync(root,{recursive:true,force:true})}
},60000);

// The author sleeps once it handed in, and is woken for the findings in its own session and directory. Where the session is
// gone, the same run starts afresh with the whole assignment.
for(const gone of [false,true])maybe(`the writer of a refused revision is woken in its session on its node${gone?'; a session that is gone is replaced by a fresh start':''}`,async()=>{
 const env:Record<string,string>={FAKE_SAY:'SCOPE: fix',...gone?{FAKE_GONE:'1'}:{}};
 const t=await setup('edit',{github:true,env}),log=join(t.root,'log');mkdirSync(log);env.FAKE_LOG=log;
 const calls=()=>readdirSync(log).sort().map(f=>JSON.parse(readFileSync(join(log,f),'utf8')) as {argv:string[],prompt:string,cwd:string});
 try{
  await t.until(()=>t.node.bus.online());
  const op=t.h.token('chief'),give=async(role:string)=>(await t.h.tool(op,'item_give',{repo:'octo/demo',number:3,role})).task as string;
  const done=(id:string)=>t.until(()=>t.events('task.done').some(e=>e.subject===id)&&!t.node.snapshot().running.length);
  const first=await give('fix');await done(first);
  expect(t.db.find('sleeping',{},{cols:['task','agent']})).toEqual([{task:first,agent:'claude'}]);
  pause(t.db);t.node.refresh();
  const r=await t.h.connect(t.h.pairNode({login:'reviewer',id:78}));
  await r.request('ready',{agents:1,projects:'all',drafts:true});
  const review=await give('review');await r.next('task.assign');
  await r.request('task.done',{task:review,attempt:1,output:'The note is not explained.\nVERDICT: changes',patch:''});
  // The reviewer's node stays online and free: the author goes on all the same.
  resume(t.db);t.node.refresh();
  const next=await give('fix');await done(next);
  const [was,...woken]=calls(),at=was!.cwd;
  expect(was!.argv).not.toContain('--resume');
  expect(woken).toHaveLength(gone?2:1);
  const [w,fresh]=woken;
  expect(w!.argv.slice(w!.argv.indexOf('--resume')).slice(0,2)).toEqual(['--resume','0f6d1c1e-5a3b-4c55-9d1a-3f8f1b2c4d5e']);
  expect(w!.cwd).toBe(at);
  expect(w!.prompt).toStartWith('# You are back on this work');
  expect(w!.prompt).toContain('## Answer the review');
  expect(w!.prompt).not.toContain('## How to work here');
  // Its own round is in the session: not told again.
  expect(w!.prompt).not.toContain('## Earlier rounds of this draft');
  if(gone){
   expect(fresh!.argv).not.toContain('--resume');
   for(const part of ['## How to work here','## Earlier rounds of this draft','## Answer the review'])expect(fresh!.prompt).toContain(part);
   expect(fresh!.prompt).not.toContain('You are back');
  }
  expect(t.db.find('sleeping',{},{cols:['task']})).toEqual([{task:next}]);
  expect(t.h.db.count('draft_revision',{})).toBe(2);
 }finally{await t.close()}
},60000);
