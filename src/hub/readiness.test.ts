import {expect,test} from 'bun:test';
import {codes} from '../shared/bus';
import {admin} from './admin';
import {overlapsWith} from './quality';
import {loads} from './share';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// The readiness record (HUB.md, Readiness; readiness.ts): with the setting on, a writer starts only under a record that the
// lead or an operator confirmed for the exact version it starts from, whichever way it came to the queue.

const repo='octo/project',user={id:42,login:'maintainer'};
type Row=Record<string,any>;
const events=(h:StartedHub,type:string,subject?:string):Row[]=>h.db.find<{seq:number,subject:string,data:string}>('event',{type,...subject!==undefined?{subject}:{}},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
async function until(ok:()=>boolean,ms=8000){const end=Date.now()+ms;while(!ok()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}}
const settle=async(h:StartedHub)=>{for(let i=0;i<4;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(5)}};
const said={outcome:'Empty input gives an empty list.',constraints:'Keep the parser\'s errors.',verification:'bun test src/parser.test.ts'};
const room=`#${repo}/6`;

async function world(o:{on?:boolean,rules?:boolean,autofill?:boolean,agents?:number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.permissions.set(`${repo} maint`,'maintain');
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',body:'It crashes.',labels:[],user},{number:7,title:'Another crash',labels:[],user},
  {number:4,title:'Add streaming',labels:[],user,pr:{head:'d'.repeat(40),headRef:'stream'}});
 const start=async(db?:any)=>{const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:o.rules??false,autofill:o.autofill??false,backlog:{refreshMs:0,minMs:0},
  idle:o.autofill?{delayMs:5,quietMs:0,lowMs:0,askMs:0,leadWaitMs:60_000,graceMs:60_000,fillWaitMs:0}:{delayMs:60_000},prStatus:{delayMs:0},...db?{db}:{}});await h.hub.start();return h};
 let h=await start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator'),advisor=createToken(h.db,'sage',Date.now(),'advisor');
 const keys={alice:h.pairNode({login:'alice',id:7}),bob:h.pairNode({login:'bob',id:8})};
 const w={gh,lead,op,advisor,keys,get h(){return h},
  set:(v:'on'|'off')=>h.tool(op,'project_set',{repo,readiness:v}),
  async node(who:'alice'|'bob'='alice',agents=o.agents??1){const c=await h.connect(keys[who]);await c.request('ready',{agents,projects:'all',drafts:true,context:true,project_work:true});return c},
  async restart(){await h.stop();h=await start(h.db);return h},
  give:async(number=6,role='fix',more:object={})=>Number((await h.tool(op,'item_give',{repo,number,role,...more})).task),
  read:(task:number)=>h.tool(op,'readiness_confirm',{task:String(task)}),
  async confirm(task:number,more:object=said,by=op){return h.tool(by,'readiness_confirm',{task:String(task),digest:(await h.tool(op,'readiness_confirm',{task:String(task)})).digest,...more})},
  task:(id:number)=>h.hub.coord.task(id)!,attempts:(id:number)=>h.db.find<Row>('attempt',{task:id},{order:'n'}),
  // The queue runs again, whatever happened.
  pump:()=>h.hub.coord.pump(),
  notes:(id:number)=>events(h,'room.message').filter(m=>m.task===id&&/has not started/.test(m.text)),
  // Everything an agent was sent or may read about the task past its assignment.
  reached:(c:BusClient,text:string)=>c.seen('room.message').some(m=>JSON.stringify(m).includes(text))||events(h,'room.message').some(m=>JSON.stringify(m).includes(text)),
  // A question to people in the item's room, and its answer.
  async ask(text='Keep the old error text?'){await h.tool(lead,'ask',{who:'maint',room,text});return events(h,'room.message',room).filter(m=>m.kind==='question').at(-1)!.seq as number},
  async answer(seq:number,text='Yes, keep it.'){const b=await h.board(h.signIn('maint',50));await b.request('room.post',{room,kind:'answer',reply_to:seq,text});await b.close()},
  // The issue is edited on GitHub.
  async edit(what:'title'|'body'='body'){const i=gh.items.get(repo)!.find(i=>i.number===6)!;i[what]=`${i[what]} Also on Windows.`;await h.webhook('issues',gh.payload('edited',repo,6,{sender:{login:'ann'},changes:{[what]:{from:'x'}}}))},
 };
 if(o.on)await w.set('on');
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const done=(c:BusClient,a:Row,output='Done.',patch='')=>c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
const fail=(c:BusClient,a:Row)=>c.request('task.fail',{task:a.task,attempt:a.attempt,reason:'crashed'});
const waits=(w:World,id:number)=>{expect(w.task(id).state).toBe('open');expect(w.h.hub.coord.readiness(id)!.next).toEqual({act:'confirm',who:'the lead or an operator'})};

// Every way a writer comes to the queue. gate turns the setting on, where the test has it on, once whatever had to run before
// is over; the writer it brings to the queue afterwards, and how many attempts it had.
type Way=(w:World,gate:()=>Promise<unknown>)=>Promise<{id:number,had:number,c:BusClient}>;
const writer=async(w:World,role='fix')=>{await until(()=>w.h.hub.coord.liveTasks(repo,6).some(t=>t.role===role));return w.h.hub.coord.liveTasks(repo,6).find(t=>t.role===role)!.id};
const ways:Record<string,{rules?:boolean,autofill?:boolean,run:Way}>={
 'by hand':{run:async(w,gate)=>{await gate();const c=await w.node();return {id:await w.give(),had:0,c}}},
 'from the board':{run:async(w,gate)=>{
  await gate();
  const c=await w.node(),b=await w.h.board(w.h.signIn('boss',1)),given=await b.request('project.give',{repo,number:6});
  return {id:Number(given.task),had:0,c};
 }},
 'a planned step':{run:async(w,gate)=>{await gate();const c=await w.node();await w.h.tool(w.op,'item_plan',{repo,number:6,role:'fix',why:'Next.'});return {id:await writer(w),had:0,c}}},
 'a rule':{run:async(w,gate)=>{
  await w.h.tool(w.op,'rule_define',{name:'go',on:'issue.labeled:go',roles:[{role:'fix'}]});
  await gate();const c=await w.node();
  w.gh.items.get(repo)![0]!.labels.push('go');
  await w.h.webhook('issues',w.gh.payload('labeled',repo,6,{sender:user,label:{name:'go'}}));
  return {id:await writer(w),had:0,c};
 }},
 'an automatic round':{rules:true,run:async(w,gate)=>{
  const c=await w.node();await w.give();
  await done(c,await c.next('task.assign'),'Fixed.',rev1);await settle(w.h);
  const r=await c.next('task.assign');expect(r.role.name).toBe('review');
  await gate();await done(c,r,'Still wrong.\nVERDICT: changes');
  return {id:await writer(w),had:0,c};
 }},
 'auto-fill':{autofill:true,run:async(w,gate)=>{
  await gate();
  w.h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'triage',title:'t',state:'done',attempts:1,output:'PATHS: src/a.ts\nACCEPT: no crash',created_at:Date.now(),ended_at:Date.now()});
  w.h.db.insert('task',{repo,kind:'issue',number:7,ref:'main',role:'triage',title:'t',state:'done',attempts:1,output:'PATHS: none',created_at:Date.now(),ended_at:Date.now()});
  const c=await w.node();
  return {id:await writer(w),had:0,c};
 }},
 'a retry':{run:async(w,gate)=>{const c=await w.node(),id=await w.give(),a=await c.next('task.assign');await gate();await fail(c,a);return {id,had:1,c}}},
 'a reopening':{run:async(w,gate)=>{const c=await w.node(),id=await w.give();await done(c,await c.next('task.assign'));await gate();await w.h.tool(w.op,'task_reopen',{id:String(id)});return {id,had:1,c}}},
 'a handoff':{run:async(w,gate)=>{
  const c=await w.node('alice',1),id=await w.give(),a=await c.next('task.assign'),b=await w.node('bob',2);
  const other=await w.give(7,'triage');await b.next('task.assign');
  await gate();
  const to=await w.h.tool(a.mcp.token,'task_handoff',{to:`agent:${other}`,note:'Yours.'});
  const on=w.h.hub.settings.get(repo).readiness;
  expect(to).toEqual({to:on?'queue':`agent:${other}`});
  expect(events(w.h,'task.handoff',String(id))).toEqual([expect.objectContaining({to:on?'queue':`agent:${other}`,...on?{asked:`agent:${other}`}:{}})]);
  return {id,had:1,c:b};
 }},
};
const subtask:Way=async(w,gate)=>{
 await gate();const c=await w.node('alice',3);await w.give(4,'review');
 const a=await c.next('task.assign'),id=Number((await w.h.tool(a.mcp.token,'task_spawn',{role:'fix',title:'Part',prompt:'Fix that part.'})).task);
 return {id,had:0,c};
};

for(const [name,way] of Object.entries({...ways,'a subtask':{run:subtask} as (typeof ways)[string]}))test(`the setting off: ${name} starts the writer, and nothing of readiness is in its events, attempt or assignment`,async()=>{
 const w=await world({rules:way.rules,autofill:way.autofill});
 try{
  const {id,had,c}=await way.run(w,async()=>{});
  await until(()=>w.attempts(id).length===had+1);
  let a=await c.next('task.assign');while(Number(a.task)!==id||a.attempt!==had+1)a=await c.next('task.assign');
  expect(JSON.stringify(a)).not.toMatch(/readiness|Agreed before/i);
  expect(w.attempts(id).every(x=>x.readiness===null)).toBe(true);
  expect(w.h.db.count('readiness')).toBe(0);
  expect(w.h.db.find<Row>('event',{},{cols:['type','data']}).filter(e=>/readiness|unready/i.test(e.type+e.data))).toEqual([]);
  expect(JSON.stringify(await w.h.tool(w.op,'task_get',{id:String(id)}))).not.toContain('"state":"missing"');
 }finally{await w.h.stop()}
});

for(const [name,way] of Object.entries(ways))test(`the setting on, no record: ${name} leaves the writer open and names who confirms; reading work starts in the same pass`,async()=>{
 const w=await world({rules:way.rules,autofill:way.autofill});
 try{
  const {id,had,c}=await way.run(w,()=>w.set('on'));
  await until(()=>w.notes(id).length===1);
  waits(w,id);
  expect(w.notes(id)[0]).toMatchObject({subject:room,mentions:['lead'],text:expect.stringContaining('the lead or an operator confirms')});
  const passes=events(w.h,'task.assigned').length;
  const reading:number[]=[];
  // All four are queued with no node free; then one pass has room for all of them and the writer.
  await c.close();await until(()=>!w.h.db.exists('node',{online:1,pin:w.keys[name==='a handoff'?'bob':'alice'].pin}));
  reading.push(await w.give(4,'review'),await w.give(7,name==='a handoff'||name==='auto-fill'?'design':'triage'),await w.give(6,'design'),
   Number((await w.h.tool(w.lead,'task_open',{repo,role:'design',title:'Design it',instructions:'From nothing.',why:'boss asked'})).task));
  const b=await w.node('bob',8);
  await until(()=>reading.every(t=>w.task(t).state==='assigned'));
  expect(new Set(reading.map(t=>w.attempts(t).at(-1)!.node)).size).toBe(1);
  expect(events(w.h,'task.assigned').length).toBeGreaterThanOrEqual(passes+4);
  expect(w.attempts(id)).toHaveLength(had);
  waits(w,id);
  // One confirmation, and it starts.
  await w.confirm(id);
  await until(()=>w.attempts(id).length===had+1);
  let a=await b.next('task.assign');while(Number(a.task)!==id)a=await b.next('task.assign');
  expect(a.instructions).toContain(`## Agreed before you start`);
  expect(a.instructions).toContain(`Outcome: ${said.outcome}\n\nConstraints: ${said.constraints}\n\nVerification: ${said.verification}`);
  expect(w.attempts(id).at(-1)!.readiness).toBe(1);
 }finally{await w.h.stop()}
});

// What changes the version of one waiting writer, and how the task names it.
const changes:Record<string,(w:World,id:number)=>Promise<unknown>>={
 'issue title or text':w=>w.edit('body'),
 instructions:(w,id)=>w.h.tool(w.op,'task_instruct',{task:String(id),instructions:'Also on Windows.'}),
 'attached context':(w,id)=>w.h.tool(w.op,'task_instruct',{task:String(id),context:[{item:`${repo}#7`}]}),
 scope:w=>w.give(6,'fix',{scope:'partial'}),
 triage:async w=>{w.h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'triage',title:'t',state:'done',attempts:1,output:'ACCEPT: no crash',created_at:Date.now(),ended_at:Date.now()})},
 'answers in the item\'s room':async w=>w.answer(await w.ask()),
};
for(const [what,change] of Object.entries(changes))test(`a change of the ${what} makes only that writer's record outdated, and the task names it`,async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(6),other=await w.give(7);
  await w.confirm(id);await w.confirm(other);
  expect((await w.read(id)).state).toBe('current');
  await change(w,id);
  expect(await w.read(id)).toMatchObject({state:'outdated',changed:[what],why:expect.stringContaining(`Changed since it was agreed: ${what}.`),next:{act:'confirm'}});
  expect((await w.read(other)).state).toBe('current');
  const c=await w.node('alice',4),a=await c.next('task.assign');
  expect(Number(a.task)).toBe(other);
  expect(w.attempts(id)).toEqual([]);
  waits(w,id);
  await w.confirm(id,{});
  expect(Number((await c.next('task.assign')).task)).toBe(id);
 }finally{await w.h.stop()}
});

test('a title edited too; a label, a comment, priority, requirements and a question nobody answered change nothing',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give();await w.confirm(id);
  await w.h.webhook('issues',w.gh.payload('labeled',repo,6,{sender:user,label:{name:'bug'}}));
  await w.h.tool(w.op,'task_prioritize',{id:String(id),priority:3});
  await w.h.tool(w.op,'task_instruct',{task:String(id),requires:['make']});
  await w.h.tool(w.lead,'room_post',{room,text:'Looking at it.'});
  await w.ask();
  expect((await w.read(id)).state).toBe('current');
  await w.edit('title');
  expect((await w.read(id)).changed).toEqual(['issue title or text']);
 }finally{await w.h.stop()}
});

test('a new commit, draft revision or consolidation mark makes the record outdated: the new writer names what changed since the item\'s last record',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node(),id=await w.give();
  await w.confirm(id);
  // The default branch moved while the writer runs: a give replaces it at the new commit.
  const first=await c.next('task.assign');
  const sha='e'.repeat(40);
  w.gh.commits.set(sha,{...w.gh.commits.get(first.ref)!,message:'moved',parents:[first.ref]});w.gh.refs.set(`${repo} main`,sha);
  const next=await w.give();
  expect(next).not.toBe(id);
  expect(await w.read(next)).toMatchObject({state:'outdated',changed:['commit'],record:{task:String(id),n:1,...said}});
  await w.confirm(next,{});
  const a=await c.next('task.assign');
  expect(a).toMatchObject({task:String(next),ref:sha});
  await done(c,a,'Fixed.',rev1);await settle(w.h);
  // Its next round starts from revision 1.
  const round=await w.give();
  const at=await w.read(round);
  expect(at).toMatchObject({state:'outdated',revision:1});
  expect(at.changed).toContain('draft revision');
  await c.close();await until(()=>!w.h.db.exists('node',{online:1}));
  await w.confirm(round,{});
  expect((await w.read(round)).state).toBe('current');
  const draft=w.task(round).draft!;
  w.h.hub.store.write(emit=>emit('draft.consolidation',`${repo}#6`,{repo,number:6,draft,revision:1,sources:[{number:900,head:'a'.repeat(40)}],after_task:round,why:'x',by:{token:'ops',scope:'operator'}}));
  expect(await w.read(round)).toMatchObject({state:'outdated',changed:['consolidation mark']});
 }finally{await w.h.stop()}
});

test('an open question: the task names who answers; answered, who confirms; the answer alone starts nothing',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node(),id=await w.give(),q=await w.ask();
  await expect(w.confirm(id,{...said,question:q+1000})).rejects.toThrow('is the number of a question in');
  const r=await w.confirm(id,{...said,question:q});
  expect(r).toMatchObject({state:'question',next:{act:'answer',who:'maint'},why:expect.stringContaining('maint answers it; then the lead or an operator confirms')});
  // Dropped only when it is said.
  await expect(w.confirm(id,{})).rejects.toThrow(`The question in message ${q} is still open`);
  await until(()=>w.notes(id).length===2);
  await w.answer(q);
  expect(await w.read(id)).toMatchObject({state:'answered',next:{act:'confirm',who:'the lead or an operator'}});
  w.pump();await until(()=>w.notes(id).length===3);
  expect(w.attempts(id)).toEqual([]);waits(w,id);
  await w.confirm(id,{});
  const a=await c.next('task.assign');
  expect(a.instructions).toContain('@maint answered: Yes, keep it.');
 }finally{await w.h.stop()}
});

test('nothing changed: after a failure, a lost node and a hub restart the writer resumes under the same record',async()=>{
 const w=await world({on:true});
 try{
  let c=await w.node();const id=await w.give();
  await w.confirm(id);
  const a=await c.next('task.assign');
  // What it saves as it works is no change of what was agreed.
  await c.request('task.checkpoint',{task:a.task,attempt:a.attempt,n:0,patch:rev1});
  await fail(c,a);
  expect((await c.next('task.assign')).attempt).toBe(2);
  await c.close();await until(()=>w.task(id).state==='open');
  c=await w.node();
  expect((await c.next('task.assign')).attempt).toBe(3);
  await w.restart();
  c=await w.node();
  const last=await c.next('task.assign');
  expect(last).toMatchObject({task:String(id),attempt:4,patch:rev1});
  expect(w.attempts(id).map(x=>[x.outcome,x.readiness])).toEqual([['failed',1],['lost',1],['lost',1],[null,1]]);
  expect(w.h.db.count('readiness')).toBe(1);
 }finally{await w.h.stop()}
});

test('a retry on the same commit waits after changed instructions, and after a new answer or decision in the item\'s room',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node(),id=await w.give();
  const again=async(changed:string,n:number)=>{
   await until(()=>w.task(id).state==='open');
   w.pump();
   expect(w.attempts(id)).toHaveLength(n);
   expect(await w.read(id)).toMatchObject({state:'outdated',changed:[changed]});
   await w.confirm(id,{});
  };
  await w.confirm(id);
  let a=await c.next('task.assign');
  await w.h.tool(w.op,'task_instruct',{task:String(id),instructions:'Cover tabs too.'});
  await fail(c,a);await again('instructions',1);
  a=await c.next('task.assign');
  await w.answer(await w.ask());
  await fail(c,a);await again('answers in the item\'s room',2);
  a=await c.next('task.assign');expect(a.attempt).toBe(3);
  await w.h.tool(w.lead,'room_post',{room,kind:'decision',text:'Tabs are out of scope.'});
  await c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'paused'});
  await again('answers in the item\'s room',3);
  expect(w.task(id).ref).toBe(a.ref);
 }finally{await w.h.stop()}
});

test('edits while it works: a clarification reaches the agent and keeps the record current; an unmarked one reaches it in no way and waits',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node(),id=await w.give();
  await w.confirm(id);
  const a=await c.next('task.assign'),task=String(id);
  // Said to be a clarification.
  const told=await w.h.tool(w.op,'task_instruct',{task,instructions:'Empty means zero bytes.',clarifies:true});
  expect(told).toMatchObject({delivered:true,readiness:{state:'current'}});
  expect((await c.next('room.message')).text).toContain('Empty means zero bytes.');
  expect(w.attempts(id)[0]!.readiness).toBe(2);
  const given=await w.h.tool(w.op,'item_give',{repo,number:6,role:'fix',scope:'fix',why:'Only to say it is all of it',clarifies:true});
  expect(given).toMatchObject({task,opened:false,readiness:{state:'current'}});
  expect(events(w.h,'room.message').some(m=>m.text.includes('Only to say it is all of it'))).toBe(true);
  for(const _ of c.seen('room.message').slice())await c.next('room.message');
  // Unmarked: through both tools, each of the texts.
  const one=await w.h.tool(w.op,'task_instruct',{task,instructions:'SECRET-ONE',append:true,context:[{item:`${repo}#7`,note:'SECRET-TWO'}]});
  expect(one).toMatchObject({delivered:false,withheld:expect.stringContaining('was not told'),readiness:{state:'outdated',changed:['instructions','attached context']}});
  const two=await w.h.tool(w.op,'item_give',{repo,number:6,role:'fix',instructions:'SECRET-THREE',scope:'partial',context:[{item:`${repo}#7`,note:'SECRET-FOUR'}],why:'SECRET-FIVE'});
  expect(two).toMatchObject({task,withheld:expect.stringContaining('was not told'),readiness:{state:'outdated'}});
  await Bun.sleep(30);
  expect(w.reached(c,'SECRET-')).toBe(false);
  expect(JSON.stringify(await w.h.tool(a.mcp.token,'room_read',{room}))).not.toContain('SECRET-');
  // A clarification of what is not agreed is refused whole.
  await expect(w.h.tool(w.op,'task_instruct',{task,instructions:'SECRET-SIX',clarifies:true})).rejects.toThrow('has no current readiness record');
  expect(w.task(id).instructions).toBe('SECRET-THREE');
  await fail(c,a);await until(()=>w.task(id).state==='open');w.pump();
  expect(w.attempts(id)).toHaveLength(1);
  waits(w,id);
  await w.confirm(id,{});
  expect((await c.next('task.assign')).instructions).toContain('SECRET-THREE');
 }finally{await w.h.stop()}
});

test('an edit with its own agreement reaches the agent, with what it was not told before; at another commit nothing is changed',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node(),id=await w.give();
  await w.confirm(id);
  const a=await c.next('task.assign'),task=String(id);
  await w.h.tool(w.op,'task_instruct',{task,instructions:'Kept back.'});
  const readiness={commit:a.ref,outcome:'Tabs too.',verification:'bun test'};
  await expect(w.h.tool(w.op,'task_instruct',{task,instructions:'And tabs.',append:true,readiness:{...readiness,commit:'f'.repeat(40)}})).rejects.toThrow('Nothing was changed: readiness is for commit');
  await expect(w.h.tool(w.op,'task_instruct',{task,instructions:'And tabs.',append:true,readiness:{...readiness,revision:2}})).rejects.toThrow('readiness is for draft revision 2');
  expect(w.task(id).instructions).toBe('Kept back.');
  const r=await w.h.tool(w.op,'task_instruct',{task,instructions:'And tabs.',append:true,readiness});
  expect(r).toMatchObject({delivered:true,readiness:{state:'current'}});
  expect((await c.next('room.message')).text).toContain('Kept back.\n\nAnd tabs.');
  expect(w.attempts(id)[0]!.readiness).toBe(2);
  // The same with the opening of a writer: it starts at once.
  const b=await w.node('bob'),other=await w.h.tool(w.op,'item_give',{repo,number:7,role:'fix',readiness:{commit:a.ref,...said}});
  expect(other.readiness.state).toBe('current');
  expect((await b.next('task.assign')).task).toBe(other.task);
  // Agents, and the advisor, agree nothing.
  for(const how of [{clarifies:true},{readiness}])await expect(w.h.tool(w.advisor,'task_instruct',{task,instructions:'More.',...how})).rejects.toThrow('Only the lead or an operator agrees');
 }finally{await w.h.stop()}
});

test('an exclusive writer that becomes unready lets its node go: a ready review starts there in the next pass',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node('alice',2);
  await w.give(7,'triage');await c.next('task.assign');
  const id=await w.give();w.h.hub.coord.place(id,{exclusive:true});
  await w.confirm(id);await until(()=>w.h.hub.coord.drained().size===1);
  const review=await w.give(4,'review');
  await Bun.sleep(20);expect(w.task(review).state).toBe('open');
  w.h.db.update('task',{id},{instructions:'More.'});
  expect(w.h.hub.coord.drained().size).toBe(0);
  const sent=w.pump();
  expect(sent.map(s=>s.assign.task)).toEqual([String(review)]);
  expect(w.task(id).state).toBe('open');
 }finally{await w.h.stop()}
});

test('a record outdated between the choice of a writer and its assignment creates no attempt',async()=>{
 const w=await world({on:true});
 try{
  const one=await w.give(6),two=await w.give(7);
  await w.confirm(one);await w.confirm(two);
  // The pass has chosen from both when the first is assigned; then the second's instructions change.
  let hits=0;
  const off=w.h.hub.store.listen(e=>{if(e.type==='task.assigned'&&!hits++)w.h.db.update('task',{id:two},{instructions:'Something else.'})});
  await w.node('alice',4);
  await until(()=>w.task(one).state==='assigned');off();
  expect(hits).toBe(1);
  expect(w.attempts(two)).toEqual([]);
  waits(w,two);
 }finally{await w.h.stop()}
});

test('an automatic round: the previous record is prefilled with what changed, one confirmation starts it, and the room is told once',async()=>{
 const w=await world({on:true,rules:true});
 try{
  const c=await w.node(),id=await w.give();
  await w.confirm(id);
  await done(c,await c.next('task.assign'),'Fixed.',rev1);await settle(w.h);
  await done(c,await c.next('task.assign'),'Still wrong.\nVERDICT: changes');
  const round=await writer(w);
  const r=await w.read(round);
  expect(r).toMatchObject({state:'outdated',record:{task:String(id),n:1,...said}});
  expect(r.changed).toEqual(expect.arrayContaining(['draft revision','instructions','attached context']));
  for(let i=0;i<5;i++){w.pump();await w.h.tool(w.op,'task_prioritize',{id:String(round),priority:i})}
  await w.restart();w.pump();
  expect(w.notes(round)).toHaveLength(1);
  expect(w.notes(round)[0]!.text).toContain('Changed since it was agreed:');
  expect(w.attempts(round)).toEqual([]);
  const again=await w.node();
  await w.confirm(round,{});
  expect(await again.next('task.assign')).toMatchObject({task:String(round),draft:{revision:1}});
  expect(w.notes(round)).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('turned on, running writers finish and queued ones wait, listed; turned off, they start; a late result counts in both',async()=>{
 const w=await world();
 try{
  let c=await w.node();
  const id=await w.give(),queued=await w.give(7),a=await c.next('task.assign');
  const on=await w.set('on');
  expect(on).toMatchObject({settings:{readiness:true},unready:[{task:String(queued),number:7,role:'fix',state:'missing',why:expect.stringContaining('the lead or an operator confirms')}]});
  expect(w.task(id).state).toBe('assigned');
  await done(c,a,'Fixed.',rev1);
  expect(w.task(id)).toMatchObject({state:'done',draft_rev:0});
  expect(events(w.h,'draft.revised')).toHaveLength(1);
  await Bun.sleep(20);expect(w.attempts(queued)).toEqual([]);
  expect((await w.set('off')).unready).toEqual([]);
  const b=await c.next('task.assign');expect(Number(b.task)).toBe(queued);
  // Its node goes; the result comes late, with the setting on and off.
  for(const v of ['on','off'] as const){
   const at=v==='on'?b:await c.next('task.assign');
   await c.close();await until(()=>w.task(Number(at.task)).state==='open');
   await w.set(v==='on'?'on':'on');
   if(v==='off')await w.set('off');
   c=await w.h.connect(w.keys.alice);
   await done(c,at,`Late ${v}.`,rev1);
   expect(w.task(Number(at.task))).toMatchObject({state:'done',output:`Late ${v}.`});
   if(v==='on'){
    await w.set('off');
    await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
    await w.h.tool(w.op,'task_reopen',{id:at.task});
   }
  }
 }finally{await w.h.stop()}
});

test('a fix under a review needs no record and its patch makes no revision; with the setting on, nor does a reading task\'s patch',async()=>{
 const w=await world({on:true});
 try{
  const {id,c}=await subtask(w,async()=>{});
  const a=await c.next('task.assign');expect(Number(a.task)).toBe(id);
  await done(c,a,'Part done.',rev1);
  expect(w.attempts(id)[0]!.readiness).toBeNull();
  expect(w.h.db.count('draft')).toBe(0);
  await expect(w.read(id)).rejects.toThrow('is a subtask');
  const t=await w.give(6,'triage');
  const r=await c.next('task.assign');expect(Number(r.task)).toBe(t);
  await done(c,r,'Scoped.',rev1);
  expect(w.h.db.count('draft')).toBe(0);
  expect(events(w.h,'draft.kept',String(t))).toEqual([expect.objectContaining({reason:expect.stringContaining('Role triage reads')})]);
  await expect(w.read(t)).rejects.toThrow('needs no readiness record');
 }finally{await w.h.stop()}
});

test('a stale digest is refused and writes nothing; the lead and operators confirm, the advisor reads, agents and maintainers have no way to',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(),task=String(id),digest=(await w.read(id)).digest,before=w.h.hub.store.head();
  await w.edit();
  const at=w.h.hub.store.head();
  expect(at).toBeGreaterThan(before);await until(()=>w.notes(id).length===2);
  const head=w.h.hub.store.head();
  await expect(w.h.tool(w.op,'readiness_confirm',{task,digest,...said})).rejects.toThrow('Nothing was recorded');
  await expect(w.confirm(id,{outcome:'x'.repeat(2001),verification:'y'})).rejects.toThrow('at most 2000');
  await expect(w.confirm(id,{outcome:'Only that.'})).rejects.toThrow('Give verification');
  await expect(w.h.tool(w.op,'readiness_confirm',{task,outcome:'x'})).rejects.toThrow('Give digest');
  expect(w.h.hub.store.head()).toBe(head);
  expect(w.h.db.count('readiness')).toBe(0);
  expect((await w.h.tool(w.advisor,'readiness_confirm',{task})).state).toBe('missing');
  await expect(w.confirm(id,said,w.advisor)).rejects.toThrow('Only the lead or an operator confirms');
  await w.give(4,'review');
  const c=await w.node(),a=await c.next('task.assign');
  await expect(w.h.tool(a.mcp.token,'readiness_confirm',{task})).rejects.toThrow();
  const b=await w.h.board(w.h.signIn('maint',50));
  await expect(b.request('readiness.confirm',{task,digest})).rejects.toThrow('Only nodes call this');
  expect(w.h.db.count('readiness')).toBe(0);
  expect((await w.confirm(id,said,w.lead)).confirmed).toBe(1);
  expect(JSON.parse(w.h.db.get<Row>('readiness',{task:id})!.by)).toMatchObject({scope:'lead'});
  expect((await w.confirm(id,{},w.op)).confirmed).toBe(2);
 }finally{await w.h.stop()}
});

test('waiting writers, retried ones too, count in no share, hold back no overlapping fix, and are told apart in capacity and lead_actions',async()=>{
 const w=await world();
 try{
  const c=await w.node('alice',2),id=await w.give(),a=await c.next('task.assign');
  await w.give(7);await c.next('task.assign');
  await w.set('on');await fail(c,a);await until(()=>w.task(id).state==='open');
  w.h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'triage',title:'t',state:'done',attempts:1,output:'PATHS: src/a.ts\nACCEPT: no crash',created_at:Date.now(),ended_at:Date.now()});
  // Of the two, only the one at work counts, at the normal weight of 2.
  expect(loads(w.h.db,{queued:true}).of(repo)).toBe(0.5);
  expect(overlapsWith(w.h.db,repo,9,['src/a.ts'])).toEqual([expect.objectContaining({number:6,writer:`fix (task ${id})`,live:false})]);
  const cap=await w.h.tool(w.lead,'capacity');
  expect(cap.queue).toMatchObject({open:0,takeable:0,unready:[{task:String(id),number:6,role:'fix',state:'missing',next:{act:'confirm'}}]});
  expect(cap).toMatchObject({idle:true,free:1});
  const find=async()=>(await w.h.tool(w.lead,'lead_actions')).actions.find((x:any)=>x.reason==='writer-unready');
  expect(await find()).toMatchObject({task:id,evidence:{state:'missing',next:{act:'confirm',who:'the lead or an operator'}},detail:expect.stringContaining('has not started')});
  await w.set('off');
  expect(loads(w.h.db,{queued:true}).of(repo)).toBe(1);
  expect(overlapsWith(w.h.db,repo,9,['src/a.ts'])[0]!.live).toBe(true);
 }finally{await w.h.stop()}
});

test('auto-fill gives a ready fix whose paths overlap a waiting writer\'s',async()=>{
 const w=await world({autofill:true});
 try{
  const plan=(number:number)=>w.h.db.insert('task',{repo,kind:'issue',number,ref:'main',role:'triage',title:'t',state:'done',attempts:1,output:'PATHS: src/a.ts\nACCEPT: no crash',created_at:Date.now(),ended_at:Date.now()});
  plan(6);plan(7);
  await w.set('on');
  const id=await w.give(6);
  const live=()=>w.h.hub.coord.liveTasks(repo,7).filter(t=>t.role==='fix');
  await w.node('alice',2);
  await until(()=>live().length===1);
  waits(w,id);
  await w.confirm(live()[0]!.id);
  await until(()=>live()[0]!.state==='assigned');
  waits(w,id);
 }finally{await w.h.stop()}
});

test('the board: work a maintainer gives waits, and they are told that, why and who confirms it; the record is for those who see the task',async()=>{
 const w=await world({on:true});
 try{
  await w.node();
  const b=await w.h.board(w.h.signIn('maint',50)),anyone=await w.h.board();
  const given=await b.request('project.give',{repo,number:6}),id=Number(given.task),why='It waits for a readiness record: none was agreed for this item. Next: the lead or an operator confirms one.';
  expect(given).toMatchObject({created:true,readiness:{state:'missing',why}});
  const list=async()=>(await b.request('project.items',{repo})).items.find((i:any)=>i.number===6).tasks[0];
  expect(await list()).toMatchObject({id,state:'open',readiness:{state:'missing',why}});
  expect((await b.request('task.get',{task:given.task})).readiness).toMatchObject({state:'missing',why});
  expect(w.attempts(id)).toEqual([]);
  const q=await w.ask();await w.confirm(id,{...said,question:q});
  expect((await b.request('task.get',{task:given.task})).readiness).toMatchObject({state:'question',record:{outcome:said.outcome},why:expect.stringContaining(`message ${q}`)});
  const open=(await anyone.request('task.get',{task:given.task})).readiness;
  expect(open).toEqual({state:'question',why:'It waits for an answer to an open question. Next: whoever was asked answers it; then the lead or an operator confirms the record.'});
  // Operators switch it on the board; maintainers see it.
  await expect(b.request('project.configure',{repo,readiness:'off'})).rejects.toMatchObject({code:codes.denied});
  const boss=await w.h.board(w.h.signIn('boss',1));
  expect((await boss.request('project.configure',{repo,readiness:'off'})).settings.readiness).toBe(false);
  expect((await b.request('project.settings',{repo})).settings.readiness).toBe(false);
  await until(()=>w.task(id).state==='assigned');
  expect(await list()).not.toHaveProperty('readiness');
 }finally{await w.h.stop()}
});

test('the command line turns it on and off and shows it; it is off unless it was turned on',async()=>{
 const w=await world();
 try{
  const out:string[]=[],io={out:(l:string)=>out.push(l),err:(l:string)=>out.push(l)};
  expect(w.h.hub.settings.get(repo).readiness).toBe(false);
  expect(await admin(w.h.db,'project',['readiness',repo,'on'],new Map(),io)).toBe(0);
  expect(await admin(w.h.db,'project',['show',repo],new Map(),io)).toBe(0);
  expect(out.join('\n')).toContain('readiness is now on');
  expect(out.join('\n')).toContain('readiness\ton');
  expect(await admin(w.h.db,'project',['readiness',repo,'maybe'],new Map(),io)).not.toBe(0);
  await expect(w.h.tool(w.op,'project_set',{repo,readiness:'maybe'})).rejects.toThrow('readiness is on or off');
  // What an operator decided, the lead changes on a person's word only, as for every setting.
  await expect(w.h.tool(w.lead,'project_set',{repo,readiness:'off',why:'Faster.'})).rejects.toThrow('an operator decided this');
 }finally{await w.h.stop()}
});
