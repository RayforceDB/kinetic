import {expect,test} from 'bun:test';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// Internal tasks (HUB.md, Internal tasks): the lead opens work that has no issue, on an exact commit, each with a room of its
// own; nothing of it goes to GitHub, and its report is there after a restart.

const repo='octo/project';
async function world(){
 const gh=fakeGitHub(),head=gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 const old='b'.repeat(40);
 gh.commits.set(old,{...gh.commits.get(head)!,message:'before'});
 let h=await start();
 async function start(db?:any){const h=await startHub({fake:gh,catalog:true,rules:true,idle:{delayMs:10,quietMs:0,leadWaitMs:0},...db?{db}:{}});await h.hub.start();return h}
 const lead=createToken(h.db,'lead',Date.now(),'lead'),op=createToken(h.db,'ops',Date.now(),'operator');
 const w={gh,head,old,lead,op,get h(){return h},
  async restart(){await h.stop();h=await start(h.db)},
  open:(a:object={})=>h.tool(lead,'task_open',{repo,role:'design',title:'Design the engine anew',instructions:'Design it from nothing.',why:'boss asked for it',...a}),
  async node(login:string,id:number){const c=await h.connect(h.pairNode({login,id}));await c.request('ready',{agents:1,projects:'all',drafts:true,context:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});return c},
  done:(c:any,a:any,output:string)=>c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''}),
  // An idle scan can post a no-eligible-node action here before the nodes connect.
  completions:()=>h.db.find<{data:string}>('event',{type:'room.message',subject:`#lead/follow-ups/${repo}`},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data))
   .filter(n=>/^@lead Task \d+ \(design\) you opened .* is done:/.test(n.text))};
 return w;
}

test('two internal tasks on one commit do not see each other; the reports are there after a restart, and nothing goes to GitHub',async()=>{
 const w=await world();
 try{
  await w.h.tool(w.op,'project_set',{repo,audit:'on'});
  await w.h.tool(w.op,'project_set',{repo,work:'given'});
  const one=await w.open({ref:w.old}),two=await w.open({ref:w.old,title:'Take the present code apart',instructions:'Read what is there.',priority:-1});
  expect(one).toMatchObject({ref:w.old,room:`#task/${one.task}`});
  expect(two.room).toBe(`#task/${two.task}`);
  const a=await w.node('alice',7),b=await w.node('bob',8),x=await a.next('task.assign'),y=await b.next('task.assign');
  expect([x.task,y.task].sort()).toEqual([one.task,two.task].sort());
  const [ca,ta,tb]=[a,x,y];
  expect(ta).toMatchObject({number:0,ref:w.old,role:{kind:'reads'}});
  const mine=ta.task===one.task?'Design it from nothing.':'Read what is there.';
  expect(ta.instructions).toContain(mine);
  expect(JSON.stringify(ta)).not.toContain(ta.task===one.task?'Read what is there.':'Design it from nothing.');
  // What one group says stays in its room.
  await w.h.tool(ta.mcp.token,'task_note',{text:'A secret of the first group'});
  expect(JSON.stringify(await w.h.tool(ta.mcp.token,'room_read',{room:`#task/${ta.task}`}))).toContain('A secret of the first group');
  await expect(w.h.tool(tb.mcp.token,'room_read',{room:`#task/${ta.task}`})).rejects.toThrow('Not allowed in this room');
  expect(JSON.stringify(await w.h.tool(tb.mcp.token,'rooms_list'))).not.toContain(`#task/${ta.task}`);
  expect(w.h.db.exists('room',{name:`#${repo}/0`})).toBe(false);
  // A finding in the report stays in it: on the list it would be checked and filed as an issue.
  const report='The engine in three parts.\n\nFINDING: high src/a.c:1 — A 17th column is dropped\n`./a 17` prints 16 columns';
  await w.done(ca,ta,report);
  await w.done(b,tb,'What is there now.');
  for(let i=0;i<300&&w.completions().length<2;i++)await Bun.sleep(10);
  const notes=w.completions();
  expect(notes).toHaveLength(2);
  for(const id of [ta.task,tb.task]){
   const note=notes.find(n=>n.text.startsWith(`@lead Task ${id} (design)`));
   expect(note?.for).toBe('brain');
   expect(note.text).not.toContain('three parts');
   expect(note.text).not.toContain('What is there now.');
  }
  expect(await w.h.tool(w.lead,'findings_list',{repo,state:'all'})).toEqual({findings:[]});
  await w.restart();
  expect(await w.h.tool(w.lead,'task_get',{id:ta.task})).toMatchObject({state:'done',output:report,ref:w.old,origin:'lead',why:'boss asked for it'});
  expect(w.gh.writes).toEqual([]);
  expect(w.gh.items.get(repo)).toEqual([]);
 }finally{await w.h.stop()}
},30000);

test('an internal task reads, on a commit that is there, and says why; a part refused leaves no task',async()=>{
 const w=await world();
 try{
  await expect(w.open({role:'fix'})).rejects.toThrow('for a role that reads');
  await expect(w.open({role:'triage'})).rejects.toThrow('about one item');
  await expect(w.open({role:'nobody'})).rejects.toThrow('No role nobody');
  await expect(w.open({ref:'c'.repeat(40)})).rejects.toThrow('has no commit');
  await expect(w.open({ref:'../../user'})).rejects.toThrow('ref is a commit');
  await expect(w.open({why:undefined})).rejects.toThrow('why is required');
  await expect(w.open({instructions:' '})).rejects.toThrow('instructions are');
  await expect(w.open({title:''})).rejects.toThrow('title is');
  expect(w.h.db.count('task',{})).toBe(0);
  // Without ref: the head of the default branch; a branch is resolved to its commit.
  expect((await w.open()).ref).toBe(w.head);
  expect((await w.open({ref:'main'})).ref).toBe(w.head);
 }finally{await w.h.stop()}
},30000);

test('a rule that follows a role on an issue follows no internal task',async()=>{
 const w=await world();
 try{
  await w.h.tool(w.op,'rule_define',{name:'after-design',project:repo,on:['task.done:design'],roles:[{role:'review'}]});
  await w.open();
  const c=await w.node('alice',7);
  const assignment=await c.next('task.assign');
  await w.done(c,assignment,'Done.');
  for(let i=0;i<300&&!w.completions().length;i++)await Bun.sleep(10);
  expect(w.completions()[0]?.text).toContain(`Task ${assignment.task} (design)`);
  await Bun.sleep(100);
  expect(w.h.db.count('task',{})).toBe(1);
 }finally{await w.h.stop()}
},30000);

test('startup reconciliation keeps open internal work without asking GitHub for issue zero',async()=>{
 const w=await world();
 try{
  const a=await w.open({ref:w.old});
  await w.restart();
  await w.h.hub.github.reconcile();
  expect(w.h.hub.coord.task(Number(a.task))).toMatchObject({state:'open',number:0,ref:w.old});
  expect(w.gh.calls.filter(c=>c.includes('/issues/0'))).toEqual([]);
 }finally{await w.h.stop()}
});

import {retire} from './retire';
import {resolveContext,taskEntry} from './context';
test('retire a real internal task after completion; no replay or context reuse',async()=>{
 const w=await world();
 try{
  await w.h.tool(w.op,'project_set',{repo,work:'given'});
  const c=await w.node('alice',7),one=await w.open({ref:w.old}),a=await c.next('task.assign');
  await w.done(c,a,'example output');
  const db=w.h.db,s={projects:[{repo,tasks:[Number(one.task)]}],versions:[],rooms:[]};
  const id=Number(one.task);
  const messages=()=>db.find('event',{type:'room.message'},{order:'seq'});
  for(let i=0;i<300&&!messages().some(e=>JSON.parse(e.data).report===id);i++)await Bun.sleep(10);
  const report=messages().find(e=>JSON.parse(e.data).report===id)!;
  const {seq}=report,data=JSON.parse(report.data);
  const context=(seq:number)=>resolveContext(db,null,[{kind:'message',seq}]);
  expect((await context(seq))[0]?.text).toBe('example output');
  const p=retire(db,s);
  expect(p.events).toContain(seq);
  expect(p.messages).toContain(seq);
  expect(p.messages).toHaveLength(3); // report, why and completion title
  const edit=(change:object)=>db.update('event',{seq},change);
  edit({data:JSON.stringify({...data,text:'changed output'})});
  expect(()=>retire(db,s,p.digest)).toThrow('Stale');
  for(const change of [{attempt:a.attempt+1},{report:id+1},{from:{...data.from,task:id+1}}]){
   edit({data:JSON.stringify({...data,...change})});
   expect(()=>retire(db,s)).toThrow('task report');
  }
  edit({data:report.data,subject:'#task/999'});
  expect(()=>retire(db,s)).toThrow('task report');
  edit({subject:report.subject,public:1});
  expect(()=>retire(db,s)).toThrow('message room');
  edit({public:0});
  db.update('message',{seq},{from_task:id+1});
  expect(()=>retire(db,s)).toThrow('projection');
  db.update('message',{seq},{from_task:id});
  expect(()=>retire(db,s,'0'.repeat(64))).toThrow('Stale');
  expect(taskEntry(db,Number(one.task)).text).toContain('example output');
  expect(retire(db,s,p.digest)).toEqual(p);
  expect(JSON.parse(db.get('event',{seq})!.data)).toEqual({...data,text:'[retired]',content_retired:true});
  expect(db.get('message',{seq})).toMatchObject({room:one.room,kind:'note',from_task:id});
  for(const n of p.messages)await expect(context(n)).rejects.toThrow('retired');
  expect(JSON.stringify(messages())).not.toMatch(/example output|boss asked for it|Design the engine anew/);
  expect(()=>taskEntry(db,Number(one.task))).toThrow('retired');
  expect(db.get('task',{id:Number(one.task)})!.output).toBeNull();
  await expect(w.h.tool(w.lead,'task_reopen',{id:String(Number(one.task)),why:'repeat'})).rejects.toThrow();
 }finally{await w.h.stop()}
});
