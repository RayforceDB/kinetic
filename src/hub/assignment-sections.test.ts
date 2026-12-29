import {withAddition} from '../shared/role-adds';
import {expect,test} from 'bun:test';
import {acceptanceSnapshot,assignedCriteria,claimsSaid} from './quality';
import {buildPrompt,clip} from '../node/agent-run';
import {checkFromHub,limits} from '../shared/bus';
import {renderContext,type ContextEntry} from '../shared/context';
import {oversizeOf,oversizeText,pack,type Section} from './assignment-sections';
import {frameBytes} from './coordinator';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';
import {createToken} from './tokens';

// #292: what an agent must be told reaches it whole, on the first attempt and on every other, whatever its brief's size:
// the brief, the scope, the triage's acceptance criteria, the consolidation pins, credit sources and the note on
// incomplete work. What fits nowhere waits, without an attempt, and the lead is told by how much.

const repo='octo/project',user={id:42,login:'maintainer'};
const bytes=(s:string)=>Buffer.byteLength(s);
const events=(h:StartedHub,type:string):any[]=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const rev1='diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n';
const heads=['a','b','c'].map(x=>x.repeat(40));
// n bytes of text that begins and ends with words of its own, multibyte ones in between.
const brief=(n:number)=>{const s='Goal: 世界.',e='End of the brief 😀.',room=n-bytes(s)-bytes(e);return s+'界'.repeat(Math.floor(room/3))+'b'.repeat(room%3)+e};
const criteria=Array.from({length:6},(_,i)=>`criterion ${i}: é界😀 holds`);

async function world(o:{criteria?:string[],issues?:number[],idle?:{delayMs:number,quietMs:number}}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 for(const number of o.issues??[6,7])gh.items.get(repo)!.push({number,title:`Issue ${number}`,labels:[],user});
 const start=(db?:StartedHub['db'])=>startHub({fake:gh,catalog:true,autofill:false,backlog:{refreshMs:0,minMs:0},...o.idle?{idle:o.idle,leadActions:{everyMs:1500}}:{},...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),alice=h.pairNode({login:'alice',id:7}),bob=h.pairNode({login:'bob',id:8});
 h.db.insert('task',{repo,number:6,role:'triage',state:'done',title:'Triage',created_at:1,ended_at:2,kind:'issue',ref:'main',output:`Cause.\n${(o.criteria??criteria).map(c=>`ACCEPT: ${c}`).join('\n')}`});
 const w={gh,lead,alice,bob,get h(){return h},
  async join(n:typeof alice,context:boolean,agents=1){const c=await h.connect(n);await c.request('ready',{agents,projects:'all',drafts:true,context});return c},
  async restart(){await h.stop();h=await start(h.db);await h.hub.start()},
  // #6 has a draft at revision 1, marked as a consolidation of three pull requests.
  async draft(){
   const c=await w.join(alice,true);
   await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'First.'});
   const a=await c.next('task.assign');
   await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Fixed.',patch:rev1});
   await c.close();await gone();
   const d=h.hub.drafts.live(repo,6)!;
   h.hub.store.write(emit=>emit('draft.consolidation',`${repo}#6`,{repo,number:6,draft:d.id,revision:1,sources:heads.map((head,i)=>({number:900+i,head})),after_task:Number(a.task),why:'One change.'},false));
  }};
 // Every node's connection closed, as the hub knows it.
 const gone=async()=>{for(let i=0;i<200&&h.db.count('node',{online:1});i++)await Bun.sleep(5)};
 const leave=async(c:BusClient)=>{await c.close();await gone()};
 return {...w,get h(){return h},leave};
}
// fix with a prompt of n bytes in repo, by what the project adds: a restart installs the hub-wide one again.
// Where that alone is longer, by the hub-wide one.
const role=(h:StartedHub,n:number)=>{
 const around=Buffer.byteLength(withAddition(h.hub.coord.role('fix')!.prompt,'p',repo))-1;
 if(n>around)return h.hub.coord.defineRole('fix','p'.repeat(n-around),undefined,repo);
 h.hub.coord.removeRole('fix',undefined,repo);
 return h.hub.coord.defineRole('fix','p'.repeat(n));
};
const closing='a source the draft should not replace is a finding.';
// The assignment is one its node accepts, and the prompt it renders has every word of each section, once.
function whole(a:any,o:{brief:string,scope?:string,pins?:boolean,note?:boolean,criteria?:string[]}){
 expect(checkFromHub['task.assign'](a)).not.toBeNull();
 expect(bytes(a.instructions??'')).toBeLessThanOrEqual(16_384);
 expect(bytes(a.role.prompt)).toBeLessThanOrEqual(32_768);
 const p=buildPrompt(a);
 expect(JSON.stringify(a)).not.toContain('\uFFFD');
 const once=(text:string)=>expect(p.split(text).length-1).toBe(1);
 once(o.brief);
 // The brief is where instructions are, never among what is above them.
 expect(a.instructions).toContain(o.brief);
 once('## Acceptance criteria (from triage');
 for(const c of o.criteria??criteria)once(`\n- ${c}\n`);
 once('a review checks the change against each and says which hold.');
 if(o.scope)once(o.scope);
 if(o.pins){heads.forEach((head,i)=>once(`- ${repo}#${900+i} (https://github.com/${repo}/pull/${900+i}) at ${head}\n`));once(closing)}
 if(o.note){once('## The saved work is incomplete');once('with what is worth keeping of this patch.')}
 return p;
}

test('a partial writer gets only the pinned prefix, renewed per attempt after restart and retriage',async()=>{
 const list=['deep case fast','shallow case fast',...Array.from({length:19},(_,i)=>`case ${i} 😀`)];
 const w=await world({criteria:list});
 try{
  const {db}=w.h,tr=db.get<{id:number,output:string}>('task',{role:'triage'})!;
  db.update('task',{id:tr.id},{attempts:1});
  const text=brief(16_384);
  const {task}=await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',scope:'partial',instructions:text,why:'First part.'});
  const id=Number(task),c=await w.join(w.alice,true),a=await c.next('task.assign');
  const first=acceptanceSnapshot(tr.id,1,tr.output),refs=first.map(c=>c.ref);
  expect(a).toMatchObject({task,attempt:1,scope:'partial',instructions:text});
  whole(a,{brief:text,criteria:list.slice(0,20)});
  expect(a.role.prompt).toContain(refs.join('\n'));
  expect(a.role.prompt).toContain('CLAIM:');
  expect(a.role.prompt).not.toContain('case 18 😀');
  expect(events(w.h,'task.acceptance').at(-1).acceptance).toEqual({task:tr.id,attempt:1,refs,left_out:1});
  expect(db.count('event',{type:'task.acceptance',public:1})).toBe(0);
  await w.leave(c);
  await w.restart();
  expect(assignedCriteria(db,id,1)).toEqual(first);
  const retry=await w.join(w.alice,true),b=await retry.next('task.assign');
  expect(b).toMatchObject({task,attempt:2});
  expect(b.role.prompt).toContain(refs.join('\n'));
  const good=`CLAIM: ${refs[0]} covered "Measured 1 ms"`;
  const clipped=clip(good+`\nCLAIM: ${refs[1]} partial "${'界😀'.repeat(500)}"\n`+good,600);
  expect(clipped.isWellFormed()).toBe(true);
  expect(claimsSaid(clipped,assignedCriteria(db,id,2)).claims).toHaveLength(1);
  w.h.hub.coord.reopen(tr.id);
  expect(assignedCriteria(db,id,2)).toEqual([]);
  const other=await w.join(w.bob,true),t=await other.next('task.assign');
  expect(t).toMatchObject({task:String(tr.id),attempt:2});
  await other.request('task.done',{task:t.task,attempt:2,output:tr.output,patch:''});
  await w.leave(other);
  await w.leave(retry);
  const next=await w.join(w.alice,true),a3=await next.next('task.assign');
  expect(a3).toMatchObject({task,attempt:3});
  const now=acceptanceSnapshot(tr.id,2,tr.output);
  expect(a3.role.prompt).toContain(now[0]!.ref);
  expect(assignedCriteria(db,id,3)).toEqual(now);
  expect(assignedCriteria(db,id,1)).toEqual([]);
  expect(claimsSaid(good,assignedCriteria(db,id,3)).claims).toEqual([]);
 }finally{await w.h.stop()}
},30_000);

test('a completed replacement permanently invalidates earlier claims through reopen, cancellation and another completion',async()=>{
 const w=await world({criteria:['original plan']});
 try{
  const {db,hub:{coord}}=w.h;
  const original=db.get<{id:number,output:string}>('task',{role:'triage'})!;
  db.update('task',{id:original.id},{attempts:1});
  const first=await w.join(w.alice,true,2);
  const {id}=coord.open({repo,number:6,kind:'issue',role:'fix',title:'Fix',ref:'main',scope:'partial'});
  const writer=await first.next('task.assign');
  expect(writer).toMatchObject({task:String(id),attempt:1});
  const covered=(attempt:number,ref:string)=>claimsSaid(`CLAIM: ${ref} covered "Measured 1 ms"`,assignedCriteria(db,id,attempt)).claims.length;
  const old=acceptanceSnapshot(original.id,1,original.output)[0]!.ref;
  expect(covered(1,old)).toBe(1);
  const replacement=coord.open({repo,number:6,kind:'issue',role:'triage',title:'New',ref:'main'}).id;
  const output='ACCEPT: different plan';
  const finish=async(c:BusClient,attempt:number)=>{
   const a=await c.next('task.assign');
   expect(a).toMatchObject({task:String(replacement),attempt});
   await c.request('task.done',{task:a.task,attempt,output,patch:''});
   await w.leave(c);
  };
  expect(covered(1,old)).toBe(1);
  await finish(first,1);
  expect(covered(1,old)).toBe(0);
  const second=await w.join(w.alice,true),retry=await second.next('task.assign');
  const current=acceptanceSnapshot(replacement,1,output)[0]!.ref;
  expect(retry).toMatchObject({task:String(id),attempt:2});
  expect(retry.instructions).toContain(current);
  expect(covered(2,current)).toBe(1);
  expect(covered(2,old)).toBe(0);
  const counts=()=>[covered(1,old),covered(2,current)];
  coord.reopen(replacement);
  expect(counts()).toEqual([0,0]);
  coord.cancel(replacement,'Withdraw the replacement');
  expect(counts()).toEqual([0,0]);
  coord.reopen(replacement);
  await second.request('ready',{agents:2,projects:'all',drafts:true,context:true});
  await finish(second,2);
  const third=await w.join(w.alice,true),latest=await third.next('task.assign');
  expect(latest).toMatchObject({task:String(id),attempt:3});
  expect(counts()).toEqual([0,0]);
  expect(covered(3,current)).toBe(0);
  expect(covered(3,acceptanceSnapshot(replacement,2,output)[0]!.ref)).toBe(1);
  const unused=coord.open({repo,number:6,kind:'issue',role:'triage',title:'Unused',ref:'main'}).id;
  coord.cancel(unused,'Never completed');
  coord.reopen(unused);
  expect(assignedCriteria(db,id,3)).toEqual(acceptanceSnapshot(replacement,2,output));
 }finally{await w.h.stop()}
},30_000);

for(const history of ['empty','large','late-small','late-large'])
test(`a retry keeps its checkpoint and journal (${history}) when references would overflow the frame`,async()=>{
 const w=await world({criteria:['deep case fast','shallow case fast']});
 try{
  const {h}=w;
  h.db.update('task',{role:'triage'},{attempts:1});
  role(h,6004);
  const late=history.startsWith('late'),c=await w.join(w.alice,true);
  const task=String(h.hub.coord.open({repo,number:6,kind:'issue',ref:'main',title:'Fix',role:'fix',scope:'partial'}).id);
  const a=await c.next('task.assign');
  expect(a.instructions).toContain('Criterion references');
  // Quotes double in size on the wire. With a late note the key initially fits by a few bytes.
  const entries=history.endsWith('large')?[{type:'assistant',text:'界'.repeat(500)}]:late?[{type:'x'}]:[];
  if(entries.length)await c.request('task.journal',{task,attempt:1,n:0,entries});
  const size=frameBytes({...a,journal:[...a.journal,...entries]});
  const patch='"'.repeat(Math.floor((limits.frame-1024-size+(late?-2:200))/2));
  expect(patch.length).toBeLessThan(limits.patch);
  if(late)expect(size+2*patch.length).toBeLessThanOrEqual(limits.frame-1024);
  await c.request('task.checkpoint',{task,attempt:1,n:1,patch});
  await w.leave(c);
  if(history==='late-small')expect(h.hub.coord.context(Number(task))).toEqual([{type:'x'}]);
  if(late)h.hub.store.listen(e=>{
   if(e.type==='task.started'&&e.subject===task)h.hub.store.write(emit=>emit('room.message',a.room,
    {from:{kind:'brain',name:'hub'},kind:'note',text:'Late note 😀',mentions:[],task:Number(task)}));
  });
  const retry=await w.join(w.alice,true);
  expect(events(h,'task.abandoned')).toEqual([]);
  const b=await retry.next('task.assign');
  expect(b).toMatchObject({task,attempt:2,scope:'partial'});
  expect(b.patch===patch).toBe(true);
  expect(b.journal).toEqual(h.hub.coord.context(Number(task)));
  if(late)expect(b.journal.at(-1)).toMatchObject({text:'Late note 😀'});
  expect(frameBytes(b)).toBeLessThanOrEqual(limits.frame-1024);
  expect(b.instructions).toContain('- deep case fast\n- shallow case fast');
  expect(buildPrompt(b)).not.toContain('Criterion references');
  expect(events(h,'task.acceptance').map(e=>e.attempt)).toEqual([1]);
  expect(assignedCriteria(h.db,Number(task),1)).toHaveLength(2);
  expect(assignedCriteria(h.db,Number(task),2)).toEqual([]);
 }finally{await w.h.stop()}
},30_000);

test('a correction on an older node keeps the review and brief when no reference key fits',async()=>{
 const w=await world();
 try{
  await w.draft();
  const {h}=w,d=h.hub.drafts.live(repo,6)!;
  h.db.delete('event',{type:'draft.consolidation'});
  const review=h.db.insert('task',{repo,number:6,role:'review',state:'done',title:'Read',created_at:1,kind:'issue',ref:'main',verdict:'changes',draft:d.id,draft_rev:1}).id;
  const {id}=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Issue 6'});
  role(h,limits.prompt);
  const context:ContextEntry[]=[{kind:'task',ref:`task ${review}`,title:'Read',text:'Current finding 😀'}];
  const size=bytes(h.hub.coord.assignment(id,1,'tok').instructions!);
  const text=brief(limits.instructions-size-bytes(renderContext(context))-4);
  h.db.update('task',{id},{instructions:text,context:JSON.stringify(context)});
  h.db.update('task',{role:'triage'},{attempts:1});
  const c=await w.join(w.alice,false),a=await c.next('task.assign');
  const p=whole(a,{brief:text});
  expect(p).toContain('Current finding 😀');
  expect(p).not.toContain('Criterion references');
  expect(events(h,'task.acceptance').find(e=>e.subject===a.task&&e.attempt===a.attempt)?.acceptance).toBeUndefined();
  expect(assignedCriteria(h.db,id,1)).toEqual([]);
 }finally{await w.h.stop()}
});

for(const role of ['fix','review'] as const)for(const context of [true,false])for(const related of [true,false])
test(`a 16,300-byte brief: a ${role} has every section whole, on a node ${context?'with':'without'} context, ${related?'with':'without'} related work; so on retries, after a restart and on a handoff`,async()=>{
 const w=await world();
 try{
  await w.draft();
  const text=brief(16_300),stored=w.h.hub.coord.role(role)!.prompt;
  const seen=related?w.h.db.insert('task',{repo,number:7,role:'triage',state:'done',title:'Other',created_at:1,kind:'issue',ref:'main',output:'Quoted report.'}).id:null;
  const given=await w.h.tool(w.lead,'item_give',{repo,number:6,role,why:'Next.',instructions:text,...role==='fix'?{scope:'fix'}:{},...seen?{context:[{task:seen}]}:{}});
  const need={brief:text,pins:true,...role==='fix'?{scope:'Scope: fix. This task is meant to resolve the issue completely.'}:{}};
  const look=(a:any,o={})=>{
   expect(a.task).toBe(given.task);
   const p=whole(a,{...need,...o});
   // Related work is quoted data: after the brief, as it was selected, or named or left out for room; never raised above it.
   expect(a.role.prompt).toStartWith(stored);
   expect(a.role.prompt).not.toMatch(/Related work|Quoted report/);
   if(related&&context)expect(p.indexOf('> Quoted report.')).toBeGreaterThan(p.indexOf(text));
   // What was moved says it is instructions, and comes before them.
   expect(p.indexOf('## Part of the instructions for this task')).toBeLessThan(p.indexOf('\n## Instructions for this task\n'));
   return p;
  };
  let c=await w.join(w.alice,context);
  const first=await c.next('task.assign');
  look(first);
  // Lost, and a checkpoint that lacks a nested repository: the note goes along on the next attempt, after a restart too.
  await w.leave(c);
  c=await w.join(w.alice,context);
  const second=await c.next('task.assign');
  expect(second.attempt).toBe(2);
  look(second);
  await c.request('task.checkpoint',{task:second.task,attempt:2,n:1,patch:rev1.replace('a=2','a=3'),omitted:['nested/']});
  await w.leave(c);
  await w.restart();
  c=await w.join(w.alice,context);
  const third=await c.next('task.assign');
  expect(third).toMatchObject({attempt:3,omitted:['nested/']});
  look(third,{note:true});
  // Handed to the queue and to another node.
  const b=await w.join(w.bob,!context);
  await w.h.tool(third.mcp.token,'task_handoff',{to:'queue',note:'Yours.'});
  const fourth=await b.next('task.assign');
  expect(fourth.attempt).toBe(4);
  whole(fourth,{...need,note:true});
  expect(w.h.hub.coord.role(role)!.prompt).toBe(stored);
  expect(w.h.hub.coord.task(Number(given.task))).toMatchObject({instructions:text,failures:0});
 }finally{await w.h.stop()}
},30_000);

test('a task handed to a named agent has every section whole; one that fits on no node of its kind goes to the queue without an attempt',async()=>{
 const w=await world();
 try{
  const text=brief(16_300),{h}=w,a=await w.join(w.alice,true),fix=await h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.',instructions:text,scope:'partial'});
  const mine=await a.next('task.assign');
  // Bob's node works on a subtask of nothing in particular, and has another slot.
  const other=h.hub.coord.open({repo,kind:'issue',number:7,ref:'main',role:'triage',title:'Other'}).id;
  const b=await w.join(w.bob,false,2);
  h.hub.bus.pump();
  expect((await b.next('task.assign')).task).toBe(String(other));
  expect(await h.tool(mine.mcp.token,'task_handoff',{to:`agent:${other}`,note:'Yours.'})).toEqual({to:`agent:${other}`});
  const got=await b.next('task.assign');
  expect(got).toMatchObject({task:fix.task,attempt:2});
  whole(got,{brief:text,scope:'Scope: partial.'});
  // Back to alice, then her handoff with a role that leaves no room: nobody gets it.
  await h.tool(got.mcp.token,'task_handoff',{to:'queue',note:'Back.'});
  const again=await a.next('task.assign');
  role(h,32_700);
  expect(await h.tool(again.mcp.token,'task_handoff',{to:`agent:${other}`,note:'Yours.'})).toEqual({to:'queue'});
  await Bun.sleep(30);
  expect(h.hub.coord.task(Number(fix.task))).toMatchObject({state:'open',attempts:3,failures:0});
  expect(b.seen('task.assign')).toEqual([]);
 }finally{await w.h.stop()}
});

test('everything that fits in the instructions is there as it was, to the last byte; one byte more moves whole sections, never the brief',async()=>{
 const w=await world();
 try{
  await w.draft();
  const {h}=w,given=await h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Next.',instructions:'x',scope:'fix'}),id=Number(given.task);
  const tr=h.db.get<{id:number}>('task',{repo,number:6,role:'triage'})!.id;
  const after=`## Acceptance criteria (from triage, task ${tr})\n\n${criteria.map(c=>`- ${c}`).join('\n')}\n\nA writer works to these; a review checks the change against each and says which hold.\n\n`+
   `## Consolidation (draft_consolidate)\n\nThis draft is marked as a consolidation: its first publication replaces these pull requests of Kinetic's, as they were when it was marked, closes them with a link and credits their writers.\n`+
   heads.map((head,i)=>`- ${repo}#${900+i} (https://github.com/${repo}/pull/${900+i}) at ${head}\n`).join('')+
   '\nA writer carries their work into the draft. A review checks that the draft carries the work of each of them at that head, and says so for each (RAN or CHECKED); '+closing;
  const scope='Scope: fix. This task is meant to resolve the issue completely.';
  // No attempt: a node without context. Every size around the limit, in one-byte steps over three-byte characters.
  const full=16_384-bytes(`\n\n${scope}\n\n${after}`),stored=h.hub.coord.role('fix')!.prompt;
  for(let n=full-4;n<=full+4;n++){
   h.db.update('task',{id},{instructions:brief(n)});
   const a=h.hub.coord.assignment(id,1,'tok');
   whole(a,{brief:brief(n),scope,pins:true});
   if(n<=full){expect(a.instructions).toBe(`${brief(n)}\n\n${scope}\n\n${after}`);expect(a.role.prompt).toBe(stored)}
   else{expect(a.instructions).toBe(`${brief(n)}\n\n${scope}\n\n${after.slice(0,after.indexOf('\n\n## Consolidation'))}`);expect(a.role.prompt).toEndWith(closing)}
  }
  for(const n of [16_382,16_383,16_384]){
   h.db.update('task',{id},{instructions:brief(n)});
   const a=h.hub.coord.assignment(id,1,'tok');
   whole(a,{brief:brief(n),scope,pins:true});
   expect(a.instructions).toBe(brief(n));
  }
 }finally{await w.h.stop()}
});

test('twenty criteria of 500 three-byte characters, more than the instructions hold, reach a fix whole with the longest brief',async()=>{
 const most=Array.from({length:20},(_,i)=>String.fromCharCode(65+i)+'界'.repeat(499));
 const w=await world({criteria:most});
 try{
  const text=brief(16_384);
  await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.',instructions:text});
  const c=await w.join(w.alice,true);
  whole(await c.next('task.assign'),{brief:text,criteria:most});
 }finally{await w.h.stop()}
});

test('what fits nowhere waits: no attempt, other work goes on, capacity does not offer it, the lead is told once with the bytes; shortened by those, it is given whole',async()=>{
 const most=Array.from({length:20},(_,i)=>String.fromCharCode(65+i)+'界'.repeat(499));
 const w=await world({criteria:most});
 try{
  const text=brief(16_300);
  w.h.db.update('task',{repo,number:6,role:'triage'},{output:most.slice(0,8).map(c=>`ACCEPT: ${c}`).join('\n')});
  role(w.h,22_000);
  const given=await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.',instructions:text,priority:9}),id=Number(given.task);
  const c=await w.join(w.alice,true,2);
  const other=w.h.hub.coord.open({repo,kind:'issue',number:7,ref:'main',role:'triage',title:'Other'}).id;
  expect((await c.next('task.assign')).task).toBe(String(other));
  const actions=async()=>(await w.h.tool(w.lead,'lead_actions')).actions.filter((a:any)=>a.task===id);
  const notes=()=>events(w.h,'room.message').filter(m=>m.action&&/brief-too-large/.test(m.text));
  const [row]=await actions();
  const section=w.h.hub.coord.oversize(w.h.hub.coord.task(id)!,true)!.sections.criteria!;
  const remove=16_300+2+section-16_384;
  expect(row).toMatchObject({reason:'brief-too-large',task:id,evidence:{sections:{brief:16_300,criteria:section},role_prompt:22_000,limits:{instructions:16_384,role_prompt:32_768},remove,by:'brief'}});
  expect(row.detail).toContain(`Shorten its brief by at least ${remove} bytes (task_instruct)`);
  expect(notes()).toHaveLength(1);
  expect(notes()[0]).toMatchObject({mentions:['lead'],subject:`#lead/follow-ups/${repo}`});
  expect(notes()[0].text).toContain(`brief 16300, acceptance criteria ${section}, role prompt 22000`);
  expect(notes()[0].text).toContain(`at least ${remove} bytes`);
  expect(JSON.stringify([row,notes()])).not.toMatch(/Goal|世界|界界|ppp/);
  const waits=()=>{
   expect(w.h.hub.coord.task(id)).toMatchObject({state:'open',attempts:0,failures:0,instructions:expect.any(String)});
   expect(w.h.db.count('attempt',{task:id})).toBe(0);
   expect(events(w.h,'task.assigned').filter(e=>e.subject===String(id))).toEqual([]);
  };
  waits();
  const cap=(await w.h.tool(w.lead,'capacity'));
  expect(cap).toMatchObject({free:1,idle:true,queue:{open:1,takeable:0},deficit:{filled:0}});
  expect(cap.queue.notes).toEqual([expect.stringContaining(`fix of ${repo}#6 (task ${id}) waits: what it must be told does not fit`)]);
  // Looked at again, and after a restart with no node online: the same episode, not told again.
  expect(await actions()).toMatchObject([{id:row.id}]);
  await w.restart();
  expect(await actions()).toMatchObject([{id:row.id}]);
  expect(notes()).toHaveLength(1);
  // One byte short of enough: another problem, told once with what is left.
  const cut=(n:number)=>'S'+'s'.repeat(16_300-n-1);
  await w.h.tool(w.lead,'task_instruct',{task:id,instructions:cut(remove-1)});
  expect(await actions()).toMatchObject([{evidence:{remove:1,by:'brief'}}]);
  expect(notes()).toHaveLength(2);
  const d=await w.join(w.alice,true,2);
  await Bun.sleep(30);
  // Its other task, lost with the restart, comes back; this one still waits.
  expect((await d.next('task.assign')).task).toBe(String(other));
  waits();
  // By those bytes: given at once, by the change alone.
  await w.h.tool(w.lead,'task_instruct',{task:id,instructions:cut(remove)});
  const a=await d.next('task.assign');
  expect(a).toMatchObject({task:String(id),attempt:1});
  whole(a,{brief:cut(remove),criteria:most.slice(0,8)});
  expect(await actions()).toEqual([]);
  expect(notes()).toHaveLength(2);
 }finally{await w.h.stop()}
},30_000);

test('where no shorter brief is enough, the lead is told so, and what else may be shortened; a shorter role prompt lets it go',async()=>{
 const most=Array.from({length:20},(_,i)=>String.fromCharCode(65+i)+'界'.repeat(499));
 const w=await world({criteria:most});
 try{
  const {h}=w,text=brief(16_300);
  role(h,5000);
  const id=Number((await h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.',instructions:text})).task);
  const c=await w.join(w.alice,false);
  const [row]=(await h.tool(w.lead,'lead_actions')).actions;
  expect(row).toMatchObject({reason:'brief-too-large',evidence:{by:'other',role_prompt:5000}});
  expect(row.detail).toContain(`Shortening its brief is not enough: at least ${row.evidence.remove} bytes have to go from the rest: a new triage with shorter ACCEPT lines (${row.evidence.remove} bytes alone are enough), a shorter role prompt (${row.evidence.remove} bytes alone are enough).`);
  // Blank: still nothing.
  await h.tool(w.lead,'task_instruct',{task:id,instructions:''});
  await Bun.sleep(30);
  expect(c.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.task(id)).toMatchObject({state:'open',attempts:0});
  await h.tool(w.lead,'task_instruct',{task:id,instructions:text});
  role(h,5000-row.evidence.remove);
  const a=await c.next('task.assign');
  whole(a,{brief:text,criteria:most});
  // Or, with the role as it was, a new triage: its result lets the task go.
  await h.tool(w.lead,'item_give',{repo,number:6,role:'triage',why:'Shorter criteria.'});
  role(h,5000);
  await h.tool(a.mcp.token,'task_handoff',{to:'queue',note:'Later.'});
  const t=await c.next('task.assign');
  expect(t.role.name).toBe('triage');
  await c.request('task.done',{task:t.task,attempt:t.attempt,output:'ACCEPT: shorter',patch:''});
  const b=await c.next('task.assign');
  expect(b).toMatchObject({task:String(id),attempt:2});
  whole(b,{brief:text,criteria:['shorter']});
 }finally{await w.h.stop()}
});

test('a coverage review with a 16,300-byte brief has the credit sources and the note on incomplete work whole, on either kind of node',async()=>{
 const w=await world();
 try{
  await w.draft();
  const {h}=w,d=h.hub.drafts.live(repo,6)!,text=brief(16_300);
  const selected=h.hub.store.write(emit=>emit('draft.credit_sources',`${repo}#6`,{repo,number:6,draft:d.id,pull_url:`https://github.com/${repo}/pull/60`,head:'d'.repeat(40),revision:1,sources:heads.map((head,i)=>({number:900+i,head})),after_task:1,why:'Credit.'},false));
  const id=Number((await h.tool(w.lead,'item_give',{repo,number:6,role:'review',why:'Coverage.',instructions:text})).task);
  h.db.delete('event',{type:'draft.consolidation'});
  h.db.update('task',{id},{credit_selection:selected.seq,omitted:JSON.stringify({attempt:0,own:[],before:['nested/']})});
  for(const context of [true,false]){
   const c=await w.join(w.alice,context),a=await c.next('task.assign');
   const p=whole(a,{brief:text,note:true});
   for(const [i,head] of heads.entries())expect(p).toContain(`- ${repo}#${900+i} (https://github.com/${repo}/pull/${900+i}) at ${head}\n`);
   expect(p).toContain('## Credit sources (draft_credit_sources)');
   expect(p).toContain('it closes nothing and merges nothing.');
   await w.leave(c);
  }
 }finally{await w.h.stop()}
});

test('a scope that only a node without context has to be told in words: the task goes to one that renders it, and waits for the lead while there is none',async()=>{
 const w=await world({criteria:['short']});
 try{
  const {h}=w,text=brief(16_384);
  // No room for as much as the criteria's section and the scope's words, but for the criteria's alone.
  const probe=(prompt:number)=>{role(h,prompt);const t=h.hub.coord.task(id)!;return [h.hub.coord.oversize(t,true),h.hub.coord.oversize(t,false)]};
  const id=Number((await h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.',instructions:text,scope:'partial'})).task);
  let n=32_768;while(probe(n)[0])n--;
  expect(probe(n)[1]).toMatchObject({by:'brief',sections:{scope:expect.any(Number)}});
  const old=await w.join(w.bob,false);
  await Bun.sleep(30);
  expect(old.seen('task.assign')).toEqual([]);
  expect((await h.tool(w.lead,'lead_actions')).actions).toMatchObject([{task:id,reason:'brief-too-large'}]);
  expect((await h.tool(w.lead,'capacity')).queue).toMatchObject({open:1,takeable:0});
  const c=await w.join(w.alice,true);
  const a=await c.next('task.assign');
  whole(a,{brief:text,scope:'Scope: partial.',criteria:['short']});
  expect(a.scope).toBe('partial');
 }finally{await w.h.stop()}
});

test('an older node that comes and goes tells the lead of the same sizes once as it waits and once at the drain, with the idle watch on and after a restart; other sizes are told, and a shorter brief lets the task go',async()=>{
 const w=await world({criteria:['short'],issues:[6],idle:{delayMs:20,quietMs:0}});
 try{
  const text=brief(16_384);
  const id=Number((await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.',instructions:text,scope:'partial'})).task);
  // Only a node that renders the scope itself has room for the task; only older ones come.
  const over=(context:boolean)=>w.h.hub.coord.oversize(w.h.hub.coord.task(id)!,context);
  let n=32_768;do role(w.h,n--);while(over(true));
  expect(over(false)).toMatchObject({by:'brief'});
  const until=async(f:()=>unknown)=>{for(const end=Date.now()+5000;!f();await Bun.sleep(5))if(Date.now()>end)throw Error('timed out')};
  const seqs=(type:string)=>w.h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,data:JSON.parse(e.data)}));
  const episodes=()=>seqs('hub.actionable').filter(e=>e.data.reason==='brief-too-large');
  const drains=()=>seqs('hub.reconcile').flatMap(e=>e.data.follow_ups).filter((f:any)=>f.reason==='brief-too-large');
  const told=(drain:boolean)=>events(w.h,'room.message').filter(m=>m.subject===`#lead/follow-ups/${repo}`&&!!m.reconcile===drain&&m.text.includes('brief-too-large'));
  const item=()=>told(false),follow=()=>told(true);
  // The older node comes, and the drain lists the task's newest episode, the count'th.
  const comes=async(count:number)=>{
   const c=await w.join(w.bob,false);
   await until(()=>episodes().length===count&&drains().some((f:any)=>f.id===episodes().at(-1)!.seq));
   await Bun.sleep(60);
   expect(c.seen('task.assign')).toEqual([]);
   return c;
  };
  // Gone long enough for the watch to see it (hub.busy), so nothing counts as told while agents sat free.
  const goes=async(c:BusClient)=>{
   await w.leave(c);
   await until(()=>events(w.h,'hub.busy').length===events(w.h,'hub.idle').length);
   expect((await w.h.tool(w.lead,'lead_actions')).actions).toMatchObject([{task:id,reason:'no-eligible-node'}]);
  };
  await goes(await comes(1));
  expect([item().length,follow().length]).toEqual([1,1]);
  for(let i=2;i<=4;i++){
   const c=await comes(i);
   expect([item().length,follow().length]).toEqual([1,1]);
   expect(drains().at(-1)).toMatchObject({id:episodes().at(-1)!.seq,task:id,new:false});
   // Still the lead's to read, whatever was told.
   expect((await w.h.tool(w.lead,'lead_actions')).actions).toMatchObject([{task:id,reason:'brief-too-large',earlier:episodes().slice(0,-1).map(e=>e.seq)}]);
   await goes(c);
   if(i===3)await w.restart();
  }
  // While no node is there the task is told as any other that none may take, each time.
  expect(events(w.h,'room.message').filter(m=>m.subject===`#lead/follow-ups/${repo}`&&!m.reconcile&&m.text.includes('no-eligible-node')).length).toBeGreaterThanOrEqual(4);
  // Shortened, not by enough: other sizes, told once more in each room when the node is back, and not again after that.
  const remove=over(false)!.remove;
  await w.h.tool(w.lead,'task_instruct',{task:id,instructions:'s'.repeat(16_384-remove+1)});
  await goes(await comes(5));
  expect([item().length,follow().length]).toEqual([2,2]);
  expect(item()[1].text).toContain('by at least 1 bytes');
  expect(drains().at(-1)).toMatchObject({new:true,evidence:{remove:1}});
  const c=await comes(6);
  expect([item().length,follow().length]).toEqual([2,2]);
  // Other sizes while the node sits free: its own wake is the one, and the drain names it.
  await w.h.tool(w.lead,'task_instruct',{task:id,instructions:'s'.repeat(16_384-remove+2)});
  await until(()=>drains().some((f:any)=>f.evidence.remove===2));
  expect([item().length,follow().length]).toEqual([3,2]);
  expect(drains().at(-1)).toMatchObject({new:true,notice:expect.any(Number)});
  // Short enough: the older node has it at once.
  const short='s'.repeat(16_384-remove);
  await w.h.tool(w.lead,'task_instruct',{task:id,instructions:short});
  const a=await c.next('task.assign');
  expect(a).toMatchObject({task:String(id),attempt:1});
  whole(a,{brief:short,scope:'Scope: partial.',criteria:['short']});
  expect((await w.h.tool(w.lead,'lead_actions')).actions).toEqual([]);
  expect([item().length,follow().length]).toEqual([3,2]);
 }finally{await w.h.stop()}
},30_000);

test('a waiting task whose saved work is incomplete: given again it still waits, cancelled it loses that work; a shorter role prompt, as the lead is told, gives it with the work and the note',async()=>{
 const most=Array.from({length:20},(_,i)=>String.fromCharCode(65+i)+'界'.repeat(499));
 const w=await world({criteria:most});
 try{
  const {h}=w,text=brief(16_300),give=async()=>Number((await h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.',instructions:text})).task);
  const id=await give(),saved=rev1.replace('a=2','a=3');
  let c=await w.join(w.alice,true);
  const first=await c.next('task.assign');
  await c.request('task.checkpoint',{task:first.task,attempt:1,n:1,patch:saved,omitted:['nested/']});
  await w.leave(c);
  role(h,5000);
  c=await w.join(w.alice,true);
  const [row]=(await h.tool(w.lead,'lead_actions')).actions;
  expect(row).toMatchObject({task:id,reason:'brief-too-large',evidence:{by:'other',sections:{incomplete:expect.any(Number)}}});
  // Those bytes are enough: the note is counted, and is not what may be shortened.
  const n=row.evidence.alone.role_prompt;
  expect(row.detail).toEndWith(`: a new triage with shorter ACCEPT lines (${n} bytes alone are enough), a shorter role prompt (${n} bytes alone are enough).`);
  // The live task, as it was: nothing changes.
  expect(await give()).toBe(id);
  await Bun.sleep(30);
  expect(c.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.task(id)).toMatchObject({state:'open',attempts:1,patch:saved});
  role(h,5000-n+1);
  await Bun.sleep(30);
  expect(c.seen('task.assign')).toEqual([]);
  role(h,5000-n);
  const a=await c.next('task.assign');
  expect(a).toMatchObject({task:String(id),attempt:2,patch:saved,omitted:['nested/']});
  whole(a,{brief:text,criteria:most,note:true});
  h.hub.coord.cancel(id,'Given again.');
  expect(h.hub.coord.task(await give())).toMatchObject({patch:'',omitted:null});
 }finally{await w.h.stop()}
});

test('the lead is told only of steps that help while the task waits, with their tools and the bytes enough from each: never to give or cancel an unchanged task',()=>{
 const section=(name:Section['name'],n:number):Section=>({name,text:'x'.repeat(n)});
 const said=(...s:Section[])=>oversizeText(oversizeOf([section('brief',100),...s],'p'.repeat(20_000)));
 expect(said(section('incomplete',900),section('criteria',17_000))).toMatch(/the rest: a new triage with shorter ACCEPT lines \(\d+ bytes alone are enough\), a shorter role prompt \(\d+ bytes alone are enough\)\.$/);
 expect(said(section('credit_sources',900),section('criteria',17_000))).toMatch(/ACCEPT lines \(\d+ bytes alone are enough\), fewer credit sources with draft_credit_sources and then the item given again with item_give, a shorter/);
 expect(said(section('criteria',17_000),section('consolidation',900))).toMatch(/ACCEPT lines \(\d+ bytes alone are enough\), fewer consolidation sources with draft_consolidate, a shorter/);
});

test('packing finds a place whenever there is one, fewest sections moved, and says exactly how many bytes are too many',()=>{
 let seed=7;const random=(n:number)=>(seed=seed*48271%2147483647)%n;
 const texts=(s:Section[])=>s.map(x=>x.text).join('\n\n');
 let held=0,by={brief:0,other:0};
 for(let i=0;i<3000;i++){
  const text=(n:number)=>'界'.repeat(Math.floor(n/3))+'b'.repeat(n%3);
  const all:Section[]=[...random(2)?[{name:'incomplete' as const,text:text(1+random(3000))}]:[],...random(3)?[{name:'brief' as const,text:text(1+random(16_384))}]:[],
   ...random(2)?[{name:'criteria' as const,text:text(1+random(30_000))}]:[],...random(2)?[{name:'consolidation' as const,text:text(1+random(9000))}]:[]];
  const prompt=text(1+random(20_000)),p=pack(all,prompt);
  if(p){
   expect(bytes(texts(p.instructions))).toBeLessThanOrEqual(limits.instructions);
   expect(bytes(p.prompt)).toBeLessThanOrEqual(limits.prompt);
   expect([...p.instructions,...p.moved].map(s=>s.name).sort()).toEqual(all.map(s=>s.name).sort());
   expect(p.moved.some(s=>s.name==='brief')).toBe(false);
   if(bytes(texts(all))<=limits.instructions)expect(p).toEqual({prompt,instructions:all,moved:[]});
   else expect(p.prompt).toEndWith(texts(p.moved));
   continue;
  }
  held++;
  const o=oversizeOf(all,prompt),size=all.find(s=>s.name==='brief')?.text.length??0;
  expect(o.remove).toBeGreaterThan(0);
  by[o.by]++;
  const shorter=(n:number)=>all.map(s=>s.name==='brief'?{...s,text:'x'.repeat(Math.max(0,o.sections.brief!-n))}:s).filter(s=>s.text);
  if(o.by==='brief'){expect(pack(shorter(o.remove),prompt)).not.toBeNull();expect(pack(shorter(o.remove-1),prompt)).toBeNull()}
  else{
   if(size)expect(pack(shorter(Infinity),prompt)).toBeNull();
   // Each step's bytes are enough by themselves, and no fewer are; the brief stays as it is.
   const less=(step:string,n:number)=>pack(all.map(s=>s.name===step?{...s,text:'x'.repeat(bytes(s.text)-n)}:s),step==='role_prompt'?'x'.repeat(bytes(prompt)-n):prompt);
   for(const [step,n] of Object.entries(o.alone!)){expect(less(step,n)).not.toBeNull();expect(less(step,n-1)).toBeNull()}
   for(const step of ['criteria','consolidation','role_prompt'] as const)
    if(o.alone![step]===undefined&&(step==='role_prompt'||o.sections[step]))expect(less(step,(step==='role_prompt'?o.role_prompt:o.sections[step]!)-1)).toBeNull();
   if(Object.keys(o.alone!).length)expect(o.remove).toBe(Math.min(...Object.values(o.alone!)));
  }
 }
 expect(Math.min(held,by.brief,by.other)).toBeGreaterThan(5);
});

test('related work for an older node: only a review of just this revision that asked for changes is kept before the rest; a long one does not take a short one with it',async()=>{
 const w=await world({criteria:[]});
 try{
  await w.draft();
  const {h}=w,d=h.hub.drafts.live(repo,6)!;
  const report=(o:Record<string,unknown>)=>h.db.insert('task',{repo,number:6,role:'review',state:'done',title:'Read',created_at:1,kind:'issue',ref:'main',verdict:'changes',draft:d.id,draft_rev:1,...o}).id;
  const entry=(id:number,n:number):ContextEntry=>({kind:'task',ref:`task ${id}`,title:'Read',text:`${'界'.repeat(n)} report ${id}.`});
  const long=report({}),short=report({role:'verify'});
  const others=[report({number:7,draft:null,draft_rev:null}),report({draft_rev:0}),report({kind:'pr',number:60,draft:null,draft_rev:null,ref:'f'.repeat(40)}),report({stale_at:5})];
  const {id}=h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'fix',title:'Issue 6'});
  h.db.delete('event',{type:'draft.consolidation'});
  const given=(context:ContextEntry[],room:number)=>{
   h.db.update('task',{id},{context:JSON.stringify(context),instructions:brief(16_384-2-room)});
   const a=h.hub.coord.assignment(id,1,'tok');
   expect(bytes(a.instructions!)).toBeLessThanOrEqual(16_384);
   return a.instructions!;
  };
  // The first review alone is more than there is room for: the second is kept, and the first named.
  const text=given([entry(long,600),entry(short,20)],1000);
  expect(text).toContain(`report ${short}.`);
  expect(text).toEndWith(`Related work left out for lack of room: task ${long}.`);
  // Room for either: the first, as before.
  expect(given([entry(long,250),entry(short,240)],1100)).toContain(`report ${long}.`);
  // Room for one entry and not a word on the rest: kept for a review of this revision, never for another's verdict.
  const size=(id:number)=>bytes(renderContext([entry(id,20)]));
  const rest=entry(h.db.insert('task',{repo,number:7,role:'triage',state:'done',title:'T',created_at:1,kind:'issue',ref:'main'}).id,20);
  expect(given([entry(short,20),rest],size(short)+5)).toContain(`report ${short}.`);
  for(const o of others){
   const t=given([entry(o,20),rest],size(o)+5);
   expect(t).not.toContain('report');
   expect(t).toContain('Related work left out for lack of room: ');
  }
 }finally{await w.h.stop()}
});

// #337: what is lost before the packing. A subtask's prompt goes after its role's, in the same 32 KiB.
const sized=(h:StartedHub,n:number)=>h.hub.coord.defineRole('review','r'.repeat(n));
const waiting=async(w:Awaited<ReturnType<typeof world>>,id:number)=>(await w.h.tool(w.lead,'lead_actions')).actions.filter((a:any)=>a.task===id);
// A parent at work on alice's node, whose agent spawns.
async function parent(w:Awaited<ReturnType<typeof world>>){
 const id=Number((await w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.'})).task),c=await w.join(w.alice,true),a=await c.next('task.assign');
 return {id,c,a,spawn:async(prompt:string)=>Number((await w.h.tool(a.mcp.token,'task_spawn',{role:'review',title:'Part',prompt})).task)};
}

test('task_spawn takes a subtask that fits to the byte, given whole, and refuses one byte more, in bytes and not characters, with both sizes and no subtask',async()=>{
 const w=await world();
 try{
  const {h}=w,p=await parent(w);
  sized(h,1820);
  const most=32_768-1820-2,refused=async(prompt:string)=>{
   const tasks=h.db.count('task',{}),e=await p.spawn(prompt).then(()=>null,e=>e as Error);
   expect(h.db.count('task',{})).toBe(tasks);
   expect(events(h,'task.spawned')).toHaveLength(tasks-2);
   return e!.message;
  };
  for(const text of ['s'.repeat(most+1),brief(most+1),'s'.repeat(32_768),'s'.repeat(40_000),'界'.repeat(32_768)]){
   const said=await refused(text);
   expect(said).toContain(`role review's prompt is 1820 bytes and the subtask's prompt ${bytes(text)},`);
   expect(said).toContain(`Shorten the subtask's prompt by at least ${bytes(text)-most} bytes`);
  }
  for(const context of [true,false]){
   const id=await p.spawn(brief(most)),b=await w.join(w.bob,context),a=await b.next('task.assign');
   expect(a.task).toBe(String(id));
   expect(a.role.prompt).toBe(`${'r'.repeat(1820)}\n\n${brief(most)}`);
   expect(checkFromHub['task.assign'](a)).not.toBeNull();
   expect(buildPrompt(a)).toContain(brief(most));
   await b.request('task.done',{task:a.task,attempt:a.attempt,output:'Read.',patch:''});
   await w.leave(b);await p.c.request('ready',{agents:1,projects:'all',drafts:true,context:true});
  }
  // No shorter prompt helps beside such a role.
  sized(h,32_768);
  expect(await refused('Look at it.')).toContain('use a role with a shorter prompt');
 }finally{await w.h.stop()}
});

for(const context of [true,false])
test(`a role that grew after the spawn: the subtask waits with no attempt used, before its first and after a handoff and a lost node, and goes whole once the role is shorter; on a node ${context?'with':'without'} context`,async()=>{
 const w=await world();
 try{
  const {h}=w,p=await parent(w),text=brief(20_000);
  sized(h,1000);
  const id=await p.spawn(text);
  sized(h,20_000);
  let b=await w.join(w.bob,context);
  const remove=20_000+2+20_000-32_768;
  const waits=async(attempts:number)=>{
   await Bun.sleep(30);
   expect(b.seen('task.assign')).toEqual([]);
   expect(h.hub.coord.task(id)).toMatchObject({state:'open',attempts,failures:0,prompt:text});
   expect(h.db.count('attempt',{task:id})).toBe(attempts);
   const rows=await waiting(w,id);
   expect(rows).toMatchObject([{reason:'brief-too-large',evidence:{sections:{},role_prompt:20_000,subtask_prompt:20_000,parent:{task:p.id,can:'spawn'},remove,by:'other',alone:{role_prompt:remove,subtask_prompt:remove}}}]);
   expect(rows[0].detail).toContain('role prompt 20000, subtask prompt 20000;');
   expect(rows[0].detail).toEndWith(`At least ${remove} bytes have to go: a shorter role prompt (role_define; of a built-in role, what the project adds; ${remove} bytes alone are enough), or cancel it (task_cancel) and have the agent of its parent, task ${p.id}, spawn it again (task_spawn) with a shorter prompt (${remove} bytes alone are enough).`);
   expect(rows[0].detail).not.toMatch(/Goal|世界|rrr/);
  };
  const whole=async(n:number,role:number)=>{
   const a=await b.next('task.assign');
   expect(a).toMatchObject({task:String(id),attempt:n});
   expect(a.role.prompt).toBe(`${'r'.repeat(role)}\n\n${text}`);
   expect(await waiting(w,id)).toEqual([]);
   return a;
  };
  await waits(0);
  // One byte short of enough, then enough: given by the role's change alone.
  sized(h,20_000-remove+1);await Bun.sleep(30);
  expect(b.seen('task.assign')).toEqual([]);
  sized(h,20_000-remove);
  const first=await whole(1,20_000-remove);
  sized(h,20_000);
  await h.tool(first.mcp.token,'task_handoff',{to:'queue',note:'Yours.'});
  // For another account's node, as after any handoff.
  await b.close();
  const carol=h.pairNode({login:'carol',id:9});
  b=await w.join(carol,context);
  await waits(1);
  sized(h,1000);
  await whole(2,1000);
  sized(h,20_000);
  await b.close();
  for(let i=0;i<200&&h.hub.coord.task(id)!.state!=='open';i++)await Bun.sleep(5);
  b=await w.join(carol,context);
  await waits(2);
  sized(h,1000);
  await whole(3,1000);
 }finally{await w.h.stop()}
},30_000);

test('an oversized subtask on record: where no shorter role is enough the lead is told so and what works, also once its parent may spawn no more or has ended, and in a paused project',async()=>{
 const w=await world();
 try{
  const {h}=w,p=await parent(w);
  sized(h,1820);
  const id=await p.spawn('x'),b=await w.join(w.bob,false),first=await b.next('task.assign');
  // As an older hub took it: 32,768 characters, three bytes each.
  const text='界'.repeat(32_768),remove=1820+2+bytes(text)-32_768;
  h.db.update('task',{id},{prompt:text});
  await h.tool(first.mcp.token,'task_handoff',{to:'queue',note:'Back.'});
  await Bun.sleep(30);
  expect(b.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.task(id)).toMatchObject({state:'open',attempts:1});
  const said=async()=>{const rows=await waiting(w,id);expect(rows).toHaveLength(1);expect(rows[0].reason).toBe('brief-too-large');return rows[0]};
  const row=await said();
  expect(row.evidence).toMatchObject({role_prompt:1820,subtask_prompt:bytes(text),remove,alone:{subtask_prompt:remove}});
  expect(row.evidence.alone.role_prompt).toBeUndefined();
  expect(row.detail).toEndWith(`a shorter role prompt is not enough: cancel it (task_cancel) and have the agent of its parent, task ${p.id}, spawn it again (task_spawn) with a shorter prompt (${remove} bytes alone are enough).`);
  // A paused project's subtasks are still given, so what one waits for is still told.
  await h.tool(h.token(),'project_set',{repo,active:false});
  expect((await said()).id).toBe(row.id);
  await h.tool(h.token(),'project_set',{repo,active:true});
  // The parent has spawned all it may.
  for(let i=1;i<8;i++)h.db.insert('task',{repo,number:6,kind:'issue',ref:'main',role:'review',title:'Part',state:'done',created_at:1,parent:p.id,depth:1,prompt:'x'});
  expect((await said()).detail).toEndWith(`have the agent of its parent, task ${p.id}, do that part itself: it has spawned as many subtasks as a task may.`);
  h.db.delete('task',{parent:p.id,state:'done'});
  // The step works: cancelled, its parent hears it and spawns it with those bytes less.
  const heard=h.tool(p.a.mcp.token,'task_await',{task:String(id),wait_seconds:5});
  await h.tool(w.lead,'task_cancel',{id:String(id),reason:'Too long: shorter by the bytes said.'});
  expect(await heard).toMatchObject({state:'cancelled'});
  const shorter='s'.repeat(bytes(text)-remove),again=await p.spawn(shorter),a=await b.next('task.assign');
  expect(a).toMatchObject({task:String(again),attempt:1});
  expect(a.role.prompt).toEndWith(`\n\n${shorter}`);
  // One whose parent ended.
  h.db.update('task',{id:again},{prompt:text});
  await h.tool(a.mcp.token,'task_handoff',{to:'queue',note:'Back.'});
  await p.c.request('task.done',{task:p.a.task,attempt:p.a.attempt,output:'Done.',patch:''});
  expect((await waiting(w,again))[0]).toMatchObject({evidence:{parent:{task:p.id,can:'ended'}},detail:expect.stringContaining(`cancel it (task_cancel) and give what is still wanted of it as a task of its own (item_give): its parent, task ${p.id}, has ended.`)});
 }finally{await w.h.stop()}
},30_000);

for(const role of ['fix','review'] as const)for(const context of [true,false])
test(`a criterion of 499 letters, an emoji and a final condition reaches a ${role} whole on a node ${context?'with':'without'} context; what is past 20 is counted`,async()=>{
 const long='a'.repeat(499)+'😀 and the final condition holds';
 const w=await world({criteria:[long,...Array.from({length:21},(_,i)=>`short ${i}.`)]});
 try{
  if(role==='review'){await w.draft();w.h.db.delete('event',{type:'draft.consolidation'})}
  await w.h.tool(w.lead,'item_give',{repo,number:6,role,why:'Go.',instructions:'Work.'});
  const c=await w.join(w.alice,context),a=await c.next('task.assign'),p=whole(a,{brief:'Work.',criteria:[long,...Array.from({length:19},(_,i)=>`short ${i}.`)]});
  expect(a.role.name).toBe(role);
  expect(p.isWellFormed()).toBe(true);
  expect(p).not.toContain('short 19.');
  expect(p).toContain('2 more ACCEPT lines of that triage are left out here: only the first 20 are used.');
 }finally{await w.h.stop()}
});

test('a criterion too large for any assignment makes the task wait for the lead, whole and uncut; a shorter one from a new triage lets it go',async()=>{
 const w=await world({criteria:['界'.repeat(13_000)+' end']});
 try{
  const {h}=w,id=Number((await h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Go.',instructions:'Work.'})).task),c=await w.join(w.alice,true);
  await Bun.sleep(30);
  expect(c.seen('task.assign')).toEqual([]);
  expect(h.hub.coord.task(id)).toMatchObject({state:'open',attempts:0});
  const [row]=await waiting(w,id);
  expect(row).toMatchObject({reason:'brief-too-large',evidence:{by:'other',alone:{criteria:expect.any(Number)}}});
  expect(row.evidence.sections.criteria).toBeGreaterThan(39_000);
  expect(row.detail).toContain('a new triage with shorter ACCEPT lines');
  h.db.update('task',{repo,number:6,role:'triage'},{output:'ACCEPT: short'});
  h.hub.bus.pump();
  whole(await c.next('task.assign'),{brief:'Work.',criteria:['short']});
 }finally{await w.h.stop()}
});

test('a subtask that fits nowhere: the bytes said for its role or its own prompt are enough, and no fewer are; neither is named where neither is',()=>{
 const pad=(n:number)=>'x'.repeat(n);
 for(const [role,own] of [[20_000,20_000],[1820,98_304],[32_768,37],[32_768,32_768],[32_765,32_767],[1,32_768]] as const){
  const parent={task:1,can:'spawn' as const},at=(r:number,o:number)=>pack([],`${pad(r)}\n\n${pad(o)}`);
  const o=oversizeOf([],`${pad(role)}\n\n${pad(own)}`,{prompt:pad(own),parent});
  expect(o).toMatchObject({role_prompt:role,subtask_prompt:own,remove:role+2+own-32_768,by:'other'});
  const {role_prompt:r,subtask_prompt:s}=o.alone!;
  if(r!==undefined){expect(at(role-r,own)).not.toBeNull();expect(at(role-r+1,own)).toBeNull()}else expect(at(1,own)).toBeNull();
  if(s!==undefined){expect(at(role,own-s)).not.toBeNull();expect(at(role,own-s+1)).toBeNull()}else expect(at(role,1)).toBeNull();
  expect(oversizeText(o).includes('neither alone is enough')).toBe(r===undefined&&s===undefined);
 }
});

// #360: a legacy assignment may not have room even to name what it left out.
for(const room of [0,46,47,48,null])
test(`private context fit: ${room===null?'16,300-byte brief and reassignment':room+' bytes for related work on an older node'}`,async()=>{
 const w=await world();
 try{
  if(room===48)for(let i=0;i<100;i++)w.h.db.insert("task",{repo,number:7,role:"triage",state:"done",title:"Other",created_at:1,kind:"issue",ref:"main"});
  const {h}=w,seen=h.db.insert('task',{repo,number:7,role:'triage',state:'done',title:'Other',created_at:1,kind:'issue',ref:'main',output:'Quoted report.'}).id;
  const scope=renderContext([],'fix'),text=brief(room===null?16_300:limits.instructions-bytes(scope)-4-room);
  const {task}=await h.tool(w.lead,'item_give',{repo,number:6,role:'fix',scope:'fix',why:'Next.',instructions:text,context:[{task:seen}]});
  const c=await w.join(w.alice,false),a=await c.next('task.assign');
  expect(a).toMatchObject({task,attempt:1});
  const notice=room===47||room===48;
  expect(a.instructions).toBe(`${text}\n\n${scope}`+(room===48?`\n\nRelated work left out for lack of room: 1 more.`:notice?`\n\nRelated work left out for lack of room: task ${seen}.`:''));
  expect(buildPrompt(a)).not.toContain('Quoted report.');
  const fits=[{selected:1,included:0,omitted:1,notice}];
  if(room===null){
   await w.leave(c);
   const b=await w.join(w.bob,true),next=await b.next('task.assign');
   expect(next).toMatchObject({task,attempt:2,context:[{ref:`task ${seen}`}]});
   expect(buildPrompt(next)).toContain('> Quoted report.');
   fits.push({selected:1,included:1,omitted:0,notice:false});
  }
  expect(h.db.count('event',{type:'task.assigned',public:1})).toBe(0);
  expect(JSON.stringify(h.db.find('event',{public:1},{cols:['data']}))).not.toContain('context_fit');
  const assigned=events(h,'task.assigned').filter(e=>e.subject===task);
  const {attempts}=await h.tool(w.lead,'task_get',{id:task,journal:false});
  expect({assigned:assigned.map(e=>e.context_fit),attempts:attempts.map((a:any)=>a.context_fit)}).toEqual({assigned:fits,attempts:fits});
 }finally{await w.h.stop()}
});
