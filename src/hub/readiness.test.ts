import {expect,test} from 'bun:test';
import {codes} from '../shared/bus';
import {admin} from './admin';
import {overlapsWith} from './quality';
import {loads} from './share';
import {answerLimit} from './fit';
import {createToken} from './tokens';
import {knownText,noteText,readItemText,textDigest} from './item-text';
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
const time=(second:number)=>new Date(Date.UTC(2026,11,2)+second*1000).toISOString().replace('.000','');

async function world(o:{on?:boolean,rules?:boolean,autofill?:boolean,agents?:number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.permissions.set(`${repo} maint`,'maintain');
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',body:'It crashes.',labels:[],user},{number:7,title:'Another crash',labels:[],user},
  {number:4,title:'Add streaming',labels:[],user,pr:{head:'d'.repeat(40),headRef:'stream'}});
 const start=async(db?:any)=>{const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:o.rules??false,autofill:o.autofill??false,backlog:{refreshMs:0,minMs:0},
  idle:o.autofill?{delayMs:5,quietMs:0,lowMs:0,askMs:0,leadWaitMs:60_000,graceMs:60_000,fillWaitMs:0}:{delayMs:60_000},prStatus:{delayMs:0},...db?{db}:{}});await h.hub.start();return h};
 let h=await start(),second=0;
 const nodes:BusClient[]=[];
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator'),advisor=createToken(h.db,'sage',Date.now(),'advisor');
 const keys={alice:h.pairNode({login:'alice',id:7}),bob:h.pairNode({login:'bob',id:8})};
 const w={gh,lead,op,advisor,keys,get h(){return h},
  set:(v:'on'|'off')=>h.tool(op,'project_set',{repo,readiness:v}),
  async node(who:'alice'|'bob'='alice',agents=o.agents??1){const c=await h.connect(keys[who]);await c.request('ready',{agents,projects:'all',drafts:true,context:true,project_work:true});nodes.push(c);return c},
  // Every node goes.
  async alone(){for(const c of nodes.splice(0))await c.close();await until(()=>!h.db.exists('node',{online:1}))},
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
  // The digest of the title and text, as who reads the record is given it.
  text:async(task:number)=>(await h.tool(op,'readiness_confirm',{task:String(task)})).issue.text_digest as string,
  // The issue is edited on GitHub.
  async edit(what:'title'|'body'='body'){const i=w.issue();await w.rewrite({[what]:`${i[what]} Also on Windows.`})},
  issue:()=>gh.items.get(repo)!.find(i=>i.number===6)!,
  // at: the second GitHub says it was edited in, by default the next one. webhook false: the hub is not told.
  async rewrite(to:{title?:string,body?:string},o:{at?:number,webhook?:boolean}={}){
   second=o.at??second+1;Object.assign(w.issue(),to,{updated:time(second)});
   if(o.webhook!==false)await h.webhook('issues',w.sent(...Object.keys(to)));
  },
  // The webhook of an edit of these, with the issue as it is now, to be delivered when a test wants to.
  sent:(...what:string[])=>gh.payload('edited',repo,6,{sender:{login:'ann'},changes:Object.fromEntries(what.map(k=>[k,{from:'x'}]))}),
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
  const readiness={commit:a.ref,outcome:'Tabs too.',verification:'bun test',text_digest:await w.text(id)};
  await expect(w.h.tool(w.op,'task_instruct',{task,instructions:'And tabs.',append:true,readiness:{...readiness,commit:'f'.repeat(40)}})).rejects.toThrow('Nothing was changed: readiness is for commit');
  await expect(w.h.tool(w.op,'task_instruct',{task,instructions:'And tabs.',append:true,readiness:{...readiness,revision:2}})).rejects.toThrow('readiness is for draft revision 2');
  expect(w.task(id).instructions).toBe('Kept back.');
  const r=await w.h.tool(w.op,'task_instruct',{task,instructions:'And tabs.',append:true,readiness});
  expect(r).toMatchObject({delivered:true,readiness:{state:'current'}});
  expect((await c.next('room.message')).text).toContain('Kept back.\n\nAnd tabs.');
  expect(w.attempts(id)[0]!.readiness).toBe(2);
  // The same with the opening of a writer: it starts at once.
  const text_digest=(await w.h.tool(w.op,'item_get',{repo,number:7})).text_digest;
  const b=await w.node('bob'),other=await w.h.tool(w.op,'item_give',{repo,number:7,role:'fix',readiness:{commit:a.ref,...said,text_digest}});
  expect(other.readiness.state).toBe('current');expect(other).not.toHaveProperty('not_confirmed');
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

// The text a record is confirmed for is the text its writer is sent (#561; item-text.ts).
const edited={title:'Crash on empty and blank input',body:'It crashes.\r\n\nAlso on Windows, with “quotes”.'};
const assigned=async(c:BusClient,id:number)=>{let a=await c.next('task.assign');while(Number(a.task)!==id)a=await c.next('task.assign');return a};
const recorded=(w:World,id:number)=>w.h.db.find<Row>('readiness',{task:id},{order:'n'});

const again:Record<string,(typeof ways)[string]>={...ways,
 'item_give again on the waiting writer':{run:async(w,gate)=>{await gate();return {id:await w.give(),had:0,c:await w.node()}}}};
for(const [name,way] of Object.entries(again))test(`edited and confirmed again: ${name} sends the writer exactly the edited title and text`,async()=>{
 const w=await world({rules:way.rules,autofill:way.autofill});
 try{
  const {id,had}=await way.run(w,()=>w.set('on'));
  await until(()=>w.task(id).state==='open');
  await w.alone();
  await w.confirm(id);
  const give=name.startsWith('item_give');
  // The give reads what no webhook told.
  await w.rewrite(edited,{webhook:!give});
  if(give)expect(await w.give()).toBe(id);
  expect(w.h.hub.coord.readiness(id)).toMatchObject({state:'outdated',changed:['issue title or text']});
  const b=await w.node('bob',8);w.pump();await Bun.sleep(20);
  expect(w.attempts(id)).toHaveLength(had);
  await w.confirm(id,{});
  const a=await assigned(b,id);
  expect({title:a.title,body:a.body}).toEqual(edited);
  const under=w.attempts(id).at(-1)!.readiness;
  expect(recorded(w,id).find(r=>r.n===under)).toMatchObject(edited);
  expect(recorded(w,id)[0]).toMatchObject({title:'Crash on empty input',body:'It crashes.'});
 }finally{await w.h.stop()}
});

test('a pull request\'s writer is sent the edited title and text it was confirmed for too',async()=>{
 const w=await world({on:true});
 try{
  const pr=w.gh.items.get(repo)!.find(i=>i.number===4)!;pr.pr!.updatedAt=time(1);
  const id=await w.give(4);await w.confirm(id);
  Object.assign(pr,edited);pr.pr!.updatedAt=time(2);
  await w.h.webhook('pull_request',w.gh.payload('edited',repo,4,{sender:user,changes:{title:{from:'x'},body:{from:'x'}}}));
  const c=await w.node();waits(w,id);
  await w.confirm(id,{});
  expect(await assigned(c,id)).toMatchObject(edited);
 }finally{await w.h.stop()}
});

test('a subtask gets the text its parent\'s attempt was confirmed for, also after a later edit',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give();await w.rewrite(edited);await w.confirm(id);
  const c=await w.node('alice',3),a=await assigned(c,id);
  await w.rewrite({body:'Something else.'});
  const sub=Number((await w.h.tool(a.mcp.token,'task_spawn',{role:'triage',title:'Part',prompt:'Look at that part.'})).task);
  expect(await assigned(c,sub)).toMatchObject({title:'Part',body:edited.body});
 }finally{await w.h.stop()}
});

test('an edit whose webhook was missed: the start-up check, or reading the record, learns of it, and the writer waits for a new confirmation',async()=>{
 for(const how of ['start-up','read'] as const){
  const w=await world({on:true});
  try{
   const id=await w.give();await w.confirm(id);
   await w.rewrite(edited,{webhook:false});
   expect(w.h.hub.coord.readiness(id)!.state).toBe('current');
   if(how==='start-up')await w.restart();
   else expect(await w.read(id)).toMatchObject({state:'outdated',changed:['issue title or text'],issue:{title:edited.title}});
   expect(w.h.hub.coord.readiness(id)!.state).toBe('outdated');
   const c=await w.node();w.pump();await Bun.sleep(20);
   expect(w.attempts(id)).toEqual([]);
   await w.confirm(id,{});
   expect(await assigned(c,id)).toMatchObject(edited);
  }finally{await w.h.stop()}
 }
});

test('an older webhook that comes late replaces nothing, and an edit taken back leaves the record current',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give();
  await w.rewrite({body:'First edit.'},{webhook:false});const late=w.sent('body');
  await w.rewrite(edited);await w.confirm(id);
  await w.h.webhook('issues',late);
  expect(knownText(w.h.db,repo,6)).toMatchObject({...edited,settled:true});
  expect(w.h.hub.coord.readiness(id)!.state).toBe('current');
  await w.rewrite({body:'Third.'});expect(w.h.hub.coord.readiness(id)!.state).toBe('outdated');
  await w.rewrite({body:edited.body});expect(w.h.hub.coord.readiness(id)!.state).toBe('current');
  expect(await assigned(await w.node(),id)).toMatchObject(edited);
 }finally{await w.h.stop()}
});

for(const order of ['in order','in reverse'])test(`two edits of one second, their webhooks ${order}: nothing starts or is confirmed until a read of GitHub says which one holds`,async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give();
  await w.rewrite({body:'Before.'},{at:5,webhook:false});const one=w.sent('body');
  await w.rewrite(edited,{at:5,webhook:false});const two=w.sent('title','body');
  const [first,second]=order==='in order'?[one,two]:[two,one];
  await w.h.webhook('issues',first);
  // Agreed for the one that came first, whichever it is.
  const was=w.h.hub.coord.readiness(id)!.digest;
  await w.h.tool(w.op,'readiness_confirm',{task:String(id),digest:was,...said});
  expect(w.h.hub.coord.readiness(id)!.state).toBe('current');
  await w.h.webhook('issues',second);
  const r=w.h.hub.coord.readiness(id)!;
  expect(r).toMatchObject({state:'outdated',unsettled:true});
  const c=await w.node();w.pump();await Bun.sleep(20);
  expect(w.attempts(id)).toEqual([]);
  for(const digest of [was,r.digest])await expect(w.h.tool(w.op,'readiness_confirm',{task:String(id),digest})).rejects.toThrow('Nothing was recorded');
  // GitHub cannot be asked: still nothing to confirm.
  const all=w.gh.items.get(repo)!,out=all.splice(all.indexOf(w.issue()),1);
  const blind=await w.read(id);
  expect(blind).not.toHaveProperty('digest');
  expect(blind.issue).toMatchObject({known:false,why:expect.stringContaining('the same time')});
  all.push(...out);
  expect(w.h.db.count('readiness')).toBe(1);
  const at=await w.read(id);
  expect(at.issue).toMatchObject({title:edited.title,updated_at:'2026-12-02T00:00:05.000Z'});
  // The read decides. Where it finds what was agreed, nothing is left to confirm.
  if(order==='in order'){expect(at.state).toBe('outdated');expect(w.attempts(id)).toEqual([]);await w.confirm(id,{})}
  expect(await assigned(c,id)).toMatchObject(edited);
 }finally{await w.h.stop()}
});

test('a read overtaken by a webhook of the same second decides nothing by itself: the source is read again',async()=>{
 const w=await world({on:true});
 try{
  await w.give();
  const t=Date.UTC(2027,0,1);
  const store=w.h.hub.store,hear=(body:string,at=t)=>store.write(emit=>noteText(emit,store,repo,6,{title:'T',body,at}));
  hear('one');
  let reads=0;
  const known=await readItemText(store,async()=>{if(!reads++){hear('two');return {title:'T',body:'one',at:t}}return {title:'T',body:'two',at:t}},repo,6,'issue');
  expect(reads).toBe(2);
  expect(known).toMatchObject({body:'two',settled:true});
  // Overtaken each time, it stays open; a later time settles it without a read.
  let n=0;
  expect(await readItemText(store,async()=>{hear(`x${n++}`);return {title:'T',body:'two',at:t}},repo,6,'issue')).toMatchObject({settled:false});
  expect(n).toBe(3);
  expect(hear('later',t+1)).toMatchObject({body:'later',settled:true});
  // An older answer, as of a replica behind, replaces nothing.
  expect(await readItemText(store,async()=>({title:'T',body:'old',at:t-1}),repo,6,'issue')).toMatchObject({body:'later',at:t+1});
 }finally{await w.h.stop()}
});

test('a project without GitHub: text without times, from a source of its own',async()=>{
 const h=await startHub();
 try{
  const store=h.hub.store,source=(body:string|null)=>async()=>({title:'Local',body,at:null});
  expect(await readItemText(store,source('a'),'local/work',1,'issue')).toMatchObject({title:'Local',body:'a',settled:true,rev:1});
  expect(await readItemText(store,source('a'),'Local/Work',1,'issue')).toMatchObject({body:'a',settled:true});
  expect(store.db.count('item_text')).toBe(1);
  expect(await readItemText(store,source(null),'local/work',1,'issue')).toMatchObject({body:null,settled:true});
  expect(store.write(emit=>noteText(emit,store,'local/work',1,{title:'Local',body:'b',at:null}))).toMatchObject({settled:false});
 }finally{await h.stop()}
});

test('the record shows the title and the start of the text its digest names; the rest is read by that digest, and sent whole',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(),task=String(id);
  const long=`${'Zeile mit ü.\r\n'.repeat(1500)}The end.`;
  await w.rewrite({body:long});await w.confirm(id);
  const before=(await w.read(id)).digest;
  // Only its end is edited, far past the start that is shown.
  const body=`${long} And not on Windows.`;
  await w.rewrite({body});
  const r=await w.read(id);
  expect(r).toMatchObject({state:'outdated',issue:{title:'Crash on empty input',body:{truncated:true},whole:expect.stringContaining('readiness_text')}});
  expect(JSON.stringify(r)).not.toContain('not on Windows');
  const whole=async(token:string)=>{
   let text='',from:number|null=0,pages=0;
   while(from!==null){const p:any=await w.h.tool(token,'readiness_text',{task,digest:r.digest,from});expect(p).toMatchObject({title:'Crash on empty input',digest:r.digest});text+=p.text;from=p.next;pages++}
   expect(pages).toBeGreaterThan(1);
   return text;
  };
  for(const token of [w.op,w.lead,w.advisor])expect(await whole(token)).toBe(body);
  await expect(w.h.tool(w.op,'readiness_text',{task,digest:before})).rejects.toThrow('not at the version of that digest');
  await w.h.tool(w.op,'readiness_confirm',{task,digest:r.digest});
  const a=await assigned(await w.node(),id);
  expect(a.body).toBe(body);
 }finally{await w.h.stop()}
});

test('no text known and GitHub not readable: it says so and nothing can be recorded; known, it is shown as the last the hub learned',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(),task=String(id);
  const all=w.gh.items.get(repo)!,issue=w.issue();all.splice(all.indexOf(issue),1);
  expect(await w.read(id)).toMatchObject({digest:expect.any(String),issue:{title:issue.title,note:expect.stringContaining('last learned')}});
  w.h.db.delete('item_text',{repo,number:6});
  const r=await w.read(id);
  expect(r).not.toHaveProperty('digest');
  expect(r.issue).toEqual({known:false,why:expect.stringContaining('does not know the title and text')});
  const digest=w.h.hub.coord.readiness(id)!.digest;
  await expect(w.h.tool(w.op,'readiness_confirm',{task,digest,...said})).rejects.toThrow('does not know the title and text');
  await expect(w.h.tool(w.op,'readiness_text',{task,digest})).rejects.toThrow('not at the version');
  expect(w.h.db.count('readiness')).toBe(0);waits(w,id);
  all.push(issue);
  await w.confirm(id);
  expect(w.h.hub.coord.readiness(id)!.state).toBe('current');
 }finally{await w.h.stop()}
});

test('an agent at work on a text edited since is moved to no agreement for the new one, by clarifies or readiness, through either tool',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node(),id=await w.give(),task=String(id);
  await w.confirm(id);
  const a=await assigned(c,id),agree={commit:a.ref,...said};
  const refused=async()=>{
   const was=JSON.stringify(w.task(id)),records=w.h.db.count('readiness');
   for(const how of [{clarifies:true},{readiness:agree}]){
    await expect(w.h.tool(w.op,'task_instruct',{task,instructions:'SECRET',...how})).rejects.toThrow('changed since the agent on task');
    await expect(w.h.tool(w.op,'item_give',{repo,number:6,role:'fix',instructions:'SECRET',why:'SECRET',...how})).rejects.toThrow('changed since the agent on task');
   }
   expect(JSON.stringify(w.task(id))).toBe(was);
   expect(w.h.db.count('readiness')).toBe(records);
   expect(w.attempts(id)[0]!.readiness).toBe(1);
   expect(w.reached(c,'SECRET')).toBe(false);
  };
  // First only GitHub knows: the give that reads it is refused, and the hub keeps what it read.
  await w.rewrite(edited,{webhook:false});
  await expect(w.h.tool(w.op,'item_give',{repo,number:6,role:'fix',instructions:'SECRET',clarifies:true})).rejects.toThrow('changed since the agent on task');
  expect(knownText(w.h.db,repo,6)).toMatchObject(edited);
  await refused();
  // Also once the next attempt was agreed for the new text.
  await w.confirm(id,{});await refused();
  await fail(c,a);
  const next=await assigned(c,id);
  expect(next).toMatchObject({attempt:2,...edited});
  expect(w.attempts(id).map(x=>x.readiness)).toEqual([1,2]);
  // On the text it has, a clarification reaches it as before.
  expect(await w.h.tool(w.op,'task_instruct',{task,instructions:'Blank is empty.',clarifies:true})).toMatchObject({delivered:true,readiness:{state:'current'}});
  expect(recorded(w,id).at(-1)).toMatchObject({n:3,...edited});
 }finally{await w.h.stop()}
});

test('a record from before the hub kept the text: one confirmation, and the writer starts with the text as it is now',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give();await w.confirm(id);
  w.h.db.update('readiness',{task:id},{title:null,body:null});
  expect(w.h.hub.coord.readiness(id)).toMatchObject({state:'outdated',changed:['issue title or text']});
  w.h.db.delete('item_text',{repo,number:6});
  await w.rewrite(edited,{webhook:false});
  const c=await w.node();w.pump();await Bun.sleep(20);
  expect(w.attempts(id)).toEqual([]);
  await w.confirm(id,{});
  expect(await assigned(c,id)).toMatchObject(edited);
  expect(w.attempts(id)).toHaveLength(1);
 }finally{await w.h.stop()}
});

test('the setting off: a writer on an edited issue is sent the title and text its task opened with, and no event tells of the text',async()=>{
 const w=await world();
 try{
  const id=await w.give();
  await w.rewrite(edited);
  expect(await w.give()).toBe(id);
  const c=await w.node(),a=await assigned(c,id);
  expect(a).toMatchObject({title:'Crash on empty input',body:'It crashes.'});
  await fail(c,a);
  expect(await assigned(c,id)).toMatchObject({attempt:2,title:'Crash on empty input',body:'It crashes.'});
  expect(events(w.h,'item.text')).toEqual([]);
 }finally{await w.h.stop()}
});

// One call that edits and agrees (readiness in item_give and task_instruct) names the title and text its caller read (#561).
const oneCall:Record<string,(w:World,id:number,readiness:object)=>Promise<any>>={
 task_instruct:(w,id,readiness)=>w.h.tool(w.op,'task_instruct',{task:String(id),instructions:'SECRET',context:[{item:`${repo}#7`}],readiness}),
 item_give:(w,id,readiness)=>w.h.tool(w.op,'item_give',{repo,number:6,role:'fix',why:'SECRET',instructions:'SECRET',priority:5,context:[{item:`${repo}#7`}],scope:'partial',readiness}),
};
for(const [tool,call] of Object.entries(oneCall))test(`${tool} with readiness: without the digest of the text, or after an edit since it was read, all of it is refused; with it the writer gets that text`,async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(),agree={commit:w.task(id).ref,...said};
  const refused=async(readiness:object,why:string)=>{
   await w.h.tool(w.op,'task_get',{id:String(id)});w.pump();await Bun.sleep(10);
   const was=JSON.stringify(w.task(id)),head=w.h.hub.store.head();
   await expect(call(w,id,readiness)).rejects.toThrow(why);
   expect(JSON.stringify(w.task(id))).toBe(was);
   // At most what the hub learned of the text, and that the writer waits for it, was told.
   const since=w.h.db.find<{seq:number,type:string,data:string}>('event',{},{order:'seq',cols:['seq','type','data']}).filter(e=>e.seq>head);
   expect(since.filter(e=>!['item.text','task.unready','room.message'].includes(e.type)||e.data.includes('SECRET'))).toEqual([]);
   for(const t of ['pending_why','pending_priority','pending_requires','pending_instructions'])expect(w.h.db.count(t)).toBe(0);
   expect(w.h.db.count('readiness')).toBe(0);
  };
  const read=await w.text(id);
  await refused(agree,'does not say which version');
  await refused({...agree,text_digest:'0'.repeat(64)},'not those of that text_digest any more');
  // Edited between the read and the call; item_give also finds an edit no webhook told of.
  await w.rewrite({body:'UNSEEN EDIT'},{webhook:tool==='task_instruct'});
  await refused({...agree,text_digest:read},'not those of that text_digest any more');
  const c=await w.node();w.pump();await Bun.sleep(20);
  expect(w.attempts(id)).toEqual([]);
  // Which of two holds is not known: no digest is good.
  const now=await w.text(id),at=Date.parse(w.issue().updated!)/1000-Date.UTC(2026,11,2)/1000;
  if(tool==='task_instruct'){
   await w.rewrite({body:'Of the same second.'},{at});
   await refused({...agree,text_digest:now},'have the same time');
   w.issue().body='UNSEEN EDIT';
  }
  const text_digest=await w.text(id);expect(text_digest).toBe(now);
  expect(await call(w,id,{...agree,text_digest})).toMatchObject({readiness:{state:'current'}});
  expect(await assigned(c,id)).toMatchObject({title:'Crash on empty input',body:'UNSEEN EDIT'});
  expect(recorded(w,id)).toEqual([expect.objectContaining({body:'UNSEEN EDIT'})]);
 }finally{await w.h.stop()}
});

test('an agent at work: an agreement in one call needs the digest of the text too, and moves nothing without it',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node(),id=await w.give();await w.confirm(id);
  const a=await assigned(c,id);
  for(const call of Object.values(oneCall))await expect(call(w,id,{commit:a.ref,...said})).rejects.toThrow('does not say which version');
  expect(w.attempts(id)[0]!.readiness).toBe(1);expect(w.reached(c,'SECRET')).toBe(false);
 }finally{await w.h.stop()}
});

test('the first item_give: without the digest of the text the writer opens and waits, nothing recorded; with one of another text nothing opens; item_get gives it',async()=>{
 const w=await world({on:true});
 try{
  const c=await w.node(),{text_digest}=await w.h.tool(w.op,'item_get',{repo,number:6});
  expect(text_digest).toBe(textDigest({title:'Crash on empty input',body:'It crashes.'}));
  const commit=w.gh.refs.get(`${repo} main`)!;
  const give=(number:number,more:object)=>w.h.tool(w.op,'item_give',{repo,number,role:'fix',readiness:{commit,...said,...more}});
  await w.rewrite({body:'UNSEEN EDIT'},{webhook:false});
  await expect(give(6,{text_digest})).rejects.toThrow('not those of that text_digest any more');
  expect(w.h.db.count('task')).toBe(0);
  const opened=await give(6,{}),id=Number(opened.task);
  expect(opened).toMatchObject({opened:true,readiness:{state:'missing'},not_confirmed:expect.stringContaining('nothing of readiness was recorded')});
  w.pump();await Bun.sleep(20);
  expect(w.attempts(id)).toEqual([]);waits(w,id);
  expect(w.h.db.count('readiness')).toBe(0);
  // Its second is not its first: there is a writer to read the record of.
  await expect(give(6,{})).rejects.toThrow('does not say which version');
  const now=(await w.h.tool(w.op,'item_get',{repo,number:6})).text_digest;
  expect(now).toBe(await w.text(id));
  await give(6,{text_digest:now});
  expect(await assigned(c,id)).toMatchObject({body:'UNSEEN EDIT'});
  // A pull request's title and text have one as well.
  const pr=(await w.h.tool(w.op,'item_get',{repo,number:4})).text_digest;
  expect(pr).toBe(textDigest({title:'Add streaming',body:null}));
 }finally{await w.h.stop()}
});

test('A, then B, then A in one second: any webhook during a read makes its answer B no decision, also one that says A again or is about something else',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(),store=w.h.hub.store,A={title:'Crash on empty input',body:'A'},B={...A,body:'B'};
  const c=w.issue();
  await w.rewrite({body:'A'},{at:3});
  const base=()=>w.gh.payload('created',repo,6,{sender:{login:'ann'}});
  const hooks:Record<string,()=>Promise<unknown>>={
   edited:()=>w.h.webhook('issues',w.sent('body')),
   labeled:()=>w.h.webhook('issues',w.gh.payload('labeled',repo,6,{sender:user,label:{name:'bug'}})),
   assigned:()=>w.h.webhook('issues',w.gh.payload('assigned',repo,6,{sender:user})),
   comment:()=>w.h.webhook('issue_comment',{...base(),comment:{id:1,body:'Hm.',user}}),
  };
  const at=Date.parse(c.updated!);
  for(const [name,hook] of Object.entries(hooks)){
   let reads=0;
   const k=await readItemText(store,async()=>{if(!reads++){await hook();return {...B,at}}return {...A,at}},repo,6,'issue');
   expect([name,reads,k.body,k.settled]).toEqual([name,2,'A',true]);
  }
  // B's own webhook comes late: nothing says which one holds until the next read.
  await w.h.webhook('issues',{...w.sent('body'),issue:{...(w.sent('body') as any).issue,body:'B'}});
  expect(w.h.hub.coord.readiness(id)).toMatchObject({unsettled:true});
  expect((await w.read(id)).issue.body.excerpt).toBe('A');
 }finally{await w.h.stop()}
});

test('A, B, A in one second while item_give reads: its one read of B decides nothing and confirms nothing',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give();await w.rewrite({body:'B'},{at:3,webhook:false});
  const B=await w.h.tool(w.op,'item_get',{repo,number:6});
  await w.rewrite({body:'A'},{at:3});
  // GitHub answers B, and the webhook that says A again comes before the hub takes the answer in.
  w.issue().body='B';
  const held=w.gh.hold(`GET /repos/${repo}/commits/main`);
  const giving=w.h.tool(w.op,'item_give',{repo,number:6,role:'fix',readiness:{commit:w.task(id).ref,...said,text_digest:B.text_digest}}).then(()=>'given',e=>String(e));
  await held.reached;
  w.issue().body='A';await w.h.webhook('issues',w.sent('body'));held.release();
  expect(await giving).toContain('have the same time');
  expect(w.h.db.count('readiness')).toBe(0);
 }finally{await w.h.stop()}
});

test('a text over 60 KB: who reads it is told that it was cut and where, and the writer is sent what was confirmed',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(),task=String(id),body='ü'.repeat(35_000),told=expect.stringContaining('70000 bytes and was cut: only its first 61440 bytes');
  expect((await w.read(id)).issue).not.toHaveProperty('cut');
  await w.rewrite({body});
  const r=await w.read(id),page=await w.h.tool(w.op,'readiness_text',{task,digest:r.digest}),item=await w.h.tool(w.op,'item_get',{repo,number:6});
  expect(r.issue.cut).toEqual(told);
  expect(page).toMatchObject({bytes:61440,cut:told,text_digest:r.issue.text_digest});
  expect(item).toMatchObject({cut:told,text_digest:r.issue.text_digest});
  await w.h.tool(w.op,'readiness_confirm',{task,digest:r.digest,...said});
  expect((await assigned(await w.node(),id)).body).toBe('ü'.repeat(30_720));
  // More than item_get shows: it gives no digest of it.
  await w.rewrite({body:'x'.repeat(60_001)});
  expect(await w.h.tool(w.op,'item_get',{repo,number:6})).not.toHaveProperty('text_digest');
  expect((await w.read(id)).issue).not.toHaveProperty('cut');
 }finally{await w.h.stop()}
});

test('item_get gives no digest of a text it shortened to fit the lead\'s answer, and gives it with one shown whole',async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(),get=(token:string)=>w.h.tool(token,'item_get',{repo,number:6});
  const body='x'.repeat(50_004);await w.rewrite({body});
  const lead=await get(w.lead),op=await get(w.op);
  expect(lead.left_out).toContain('body: first');expect(lead.body.length).toBeLessThan(body.length);
  expect(lead).not.toHaveProperty('text_digest');
  expect(op).toMatchObject({body,text_digest:await w.text(id)});
  // Other parts are left out, and the text is whole.
  await w.rewrite({body:'Short.'});
  w.gh.comments.set(`${repo}#6`,Array.from({length:30},(_,i)=>({id:i+1,body:'c'.repeat(5000),user:{login:'ann'}})) as any);
  const cut=await get(w.lead);
  expect(cut.left_out).toContain('comments');
  expect(cut).toMatchObject({body:'Short.',text_digest:await w.text(id)});
 }finally{await w.h.stop()}
});

for(const limit of ['more characters than item_get shows','more than fits an answer to the lead'])test(`just under and just over ${limit}: a shortened item_get names no text to confirm, a complete read of the same version does`,async()=>{
 const w=await world({on:true});
 try{
  const id=await w.give(),task=String(id),token=limit.startsWith('more than')?w.lead:w.op;
  const get=(by=token)=>w.h.tool(by,'item_get',{repo,number:6});
  // The longest text that is shown whole: 60,000 characters, or what leaves the lead's answer at its 45,000.
  await w.rewrite({body:'x'});
  const most=token===w.op?60_000:answerLimit-JSON.stringify(await get()).length+1;
  const agree=(text_digest?:string)=>({commit:w.task(id).ref,...said,...text_digest?{text_digest}:{}});
  const whole=async()=>{
   const {digest}=await w.h.tool(token,'readiness_confirm',{task});
   let text='',from:number|null=0,text_digest='';
   while(from!==null){const p:any=await w.h.tool(token,'readiness_text',{task,digest,from});text+=p.text;from=p.next;text_digest=p.text_digest}
   return {text,text_digest};
  };
  // Under: whole, and its digest confirms it.
  const under='x'.repeat(most);await w.rewrite({body:under});
  const a=await get();
  expect(a.body).toBe(under);expect(a).not.toHaveProperty('left_out');
  expect(await whole()).toEqual({text:under,text_digest:a.text_digest});
  expect(await w.h.tool(w.op,'task_instruct',{task,instructions:'One.',readiness:agree(a.text_digest)})).toMatchObject({readiness:{state:'current'}});
  // Over, by one character: shortened, with nothing in the answer that confirms.
  const over=under+'x';await w.rewrite({body:over});
  const b=await get(),read=await whole();
  expect(b.body).not.toBe(over);expect(b).not.toHaveProperty('text_digest');
  expect(read.text).toBe(over);
  expect(JSON.stringify(b)).not.toContain(read.text_digest);
  for(const named of JSON.stringify(b).match(/\b[0-9a-f]{64}\b/g)??[])await expect(w.h.tool(w.op,'task_instruct',{task,instructions:'Two.',readiness:agree(named)})).rejects.toThrow('Nothing was changed');
  await expect(w.h.tool(w.op,'task_instruct',{task,instructions:'Two.',readiness:agree()})).rejects.toThrow('does not say which version');
  expect(w.h.hub.coord.readiness(id)!.state).toBe('outdated');
  // The same version read whole: its digest confirms, and that text is sent.
  if(token===w.lead)expect((await get(w.op)).text_digest).toBe(read.text_digest);
  expect(await w.h.tool(w.op,'item_give',{repo,number:6,role:'fix',readiness:agree(read.text_digest)})).toMatchObject({readiness:{state:'current'}});
  expect((await assigned(await w.node(),id)).body).toBe(over);
 }finally{await w.h.stop()}
});
