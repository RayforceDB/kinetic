import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {buildPrompt} from '../node/agent-run';
import {contextLimits,fitContext,isContext,type ContextEntry} from '../shared/context';
import {limits} from '../shared/bus';
import {taskEntry} from './context';
import {Rdb} from './rdb';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {createToken} from './tokens';

// A review's report as related work (#425): its findings go ahead of its verification logs in the excerpt, and the writer
// it is selected for reads the whole report, attempt by attempt as selected, with context_report.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev1=diff('src/a.ts','export const a=1;','export const a=2;');
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch='',role?:string){
 const a=await c.next('task.assign');
 if(role)expect(a.role?.name??a.role).toBe(role);
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
 return a;
}
async function world(context:boolean){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:true,reviewDelivery:true,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true,context});
 return {gh,h,lead,op,c};
}

// Three blockers with expressions, operand orders, expected and actual values and a code fence, then 80 multibyte
// verification lines: the findings alone fit an excerpt, the whole report not even a room message (16 KiB).
const blockers=[
 '1. Mixed call regression in query.c:240. Both operand orders:\n```clojure\n(+ (eval (quote (do (set m (+ m 1)) 1))) (eval (quote (+ 0 0))))\n(+ (eval (quote (+ 0 0))) (eval (quote (do (set m (+ m 1)) 1))))\n```\nExpected [4] with m=4 on four rows; actual [3] with m=1.',
 '2. Empty input: `(count (take w (+ 0 E)))` gives [1]/1 on base and [0]/0 at head; expected [1]/1.',
 '3. release_notes.py:220 breaking() reads only the last paragraph: expected one migration, actual [].',
];
const logs=Array.from({length:300},(_,i)=>`RAN: bun test probe-${i} — результат ✓ 通过\nCHECKED: shape ${i} — 確認済み`).join('\n');
const report=`Three blockers.\n\n${blockers.join('\n\n')}\n\n${logs}\nVERDICT: changes`;
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
const pointer=(e:{text:string})=>JSON.parse(/context_report (\{[^\n]*\})/.exec(e.text)?.[1]??'null');

// Gives issue 6 a draft, publishes it, and has the pull request reviewed with output.
async function reviewed(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,c:BusClient,lead:string,output:string){
 await give(h,repo,6,'fix');
 await finish(h,c,'Bounded the input.',rev1,'fix');
 await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve','','review');
 const p=gh.pulls.at(-1)!,pull=p.number;
 expect(h.db.get<{pull_url:string}>('draft',{repo},{cols:['pull_url']})!.pull_url).toEndWith(`/pull/${pull}`);
 gh.items.get(repo)!.push({number:pull,title:p.title,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head}});
 await h.tool(lead,'item_give',{repo,number:pull,role:'review',why:'A maintainer asked.'});
 const review=await finish(h,c,output,'','review');
 return {pull,review:Number(review.task)};
}
const giveFix=(h:StartedHub,lead:string,context:unknown[])=>h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'The pull request review asked for changes.',
 instructions:'Goal: fix the findings of the linked review. Must not change: the public API. Done when: they are fixed and tested.',context});
async function pages(h:StartedHub,token:string,args:Record<string,unknown>){
 const out:any[]=[];let from=0;
 for(;;){const p=await h.tool(token,'context_report',{...args,from});out.push(p);if(p.next===null)return out;from=p.next}
}

for(const context of [true,false])test(`a lead-given fix referencing its published pull request's review has its findings first (context: ${context})`,async()=>{
 const {gh,h,c,lead}=await world(context);
 try{
  const {pull,review}=await reviewed(h,gh,c,lead,report);
  await giveFix(h,lead,[{task:review,note:'The blockers to fix.'},{item:`${repo}#${pull}`}]);
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  expect(a.role?.name??a.role).toBe('fix');
  expect(Buffer.byteLength(report)).toBeGreaterThan(20000);
  // The pull request's room has it cut (publish.ts), and the writer cannot read that room anyway.
  expect(events(h,'room.message').find(e=>e.report===review)?.text).toContain('[Report truncated.');
  for(const b of blockers)expect(prompt).toContain(b.split('\n').map(l=>`> ${l}`).join('\n'));
  expect(prompt).toContain('> VERDICT: changes');
  // The findings come before what is left of the logs and the verdict; the cut is said.
  expect(prompt.indexOf('> 3. release_notes.py')).toBeLessThan(prompt.indexOf('> VERDICT: changes'));
  expect(prompt).not.toContain('probe-299');
  expect(prompt).toMatch(/RAN:\/CHECKED: lines? left out/);
  expect(prompt).toContain('context_report');
  expect(prompt).not.toContain('\uFFFD');
  const entries:ContextEntry[]=context?a.context:JSON.parse(h.hub.coord.task(Number(a.task))!.context!);
  expect(isContext(entries)).toBe(true);
  for(const e of entries)expect(Buffer.byteLength(e.text)).toBeLessThanOrEqual(contextLimits.text);
  if(!context)expect(Buffer.byteLength(a.instructions)).toBeLessThanOrEqual(limits.instructions);
  // The writer reads the whole report with its own token, in bounded pages, though not the pull request's room.
  const at=pointer(entries[0]!);
  expect(at).toEqual({task:String(review),attempt:1,sha256:sha(report)});
  await expect(h.tool(a.mcp.token,'room_read',{room:`#${repo}/${pull}`})).rejects.toThrow('Not allowed');
  const got=await pages(h,a.mcp.token,at);
  expect(got.map(p=>p.text).join('')).toBe(report);
  for(const p of got)expect(Buffer.byteLength(p.text)).toBeLessThanOrEqual(8192);
 }finally{await h.stop()}
});

test('context_report reads only the attempt selected for the reader, and refuses what was replaced, cleared, mismatched or ran again',async()=>{
 const {gh,h,c,lead}=await world(true);
 try{
  const {pull,review}=await reviewed(h,gh,c,lead,report);
  const other=h.db.find<{id:number}>('task',{role:'review',state:'done'},{order:'id',cols:['id']})[0]!.id;
  await giveFix(h,lead,[{task:review},{task:other}]);
  const a=await c.next('task.assign'),token=a.mcp.token,at=pointer(a.context[0]);
  const read=(args:Record<string,unknown>)=>h.tool(token,'context_report',args);
  expect((await read(at)).from).toBe(0);
  // An agent's tool, and only what the excerpt names.
  await expect(h.tool(lead,'context_report',at)).rejects.toThrow('Unknown tool');
  await expect(read({...at,task:String(other)})).rejects.toThrow('not cut');
  await expect(read({...at,task:'99999'})).rejects.toThrow('not in the related work');
  await expect(read({...at,attempt:2})).rejects.toThrow(`attempt 1 of task ${review}, sha256 ${at.sha256}`);
  await expect(read({...at,sha256:'0'.repeat(64)})).rejects.toThrow('give those');
  const first=await read(at);
  // Never inside a character.
  await expect(read({...at,from:Buffer.byteLength(report.slice(0,report.indexOf('результат')))+1})).rejects.toThrow('from is next');
  await expect(read({...at,from:Buffer.byteLength(report)+1})).rejects.toThrow('from is next');
  // Replaced, then cleared: refused at the next page, though the reader holds the pointer.
  await h.tool(lead,'task_instruct',{task:a.task,context:[{item:`${repo}#${pull}`}]});
  await expect(read({...at,from:first.next})).rejects.toThrow('not in the related work');
  await h.tool(lead,'task_instruct',{task:a.task,context:[{task:review}]});
  expect(pointer(JSON.parse(h.hub.coord.task(Number(a.task))!.context!)[0])).toEqual(at);
  expect((await read({...at,from:first.next})).from).toBe(first.next);
  await h.tool(lead,'task_instruct',{task:a.task,context:[]});
  await expect(read(at)).rejects.toThrow('not in the related work');
  // Selected again, then the source runs again: the selected attempt is gone, and no other is given in its place.
  await h.tool(lead,'task_instruct',{task:a.task,context:[{task:review}]});
  h.db.update('task',{id:review},{state:'open'});
  await expect(read(at)).rejects.toThrow(`attempt 1 of task ${review} selected for you is no longer on this hub: that task is open again`);
  h.db.update('task',{id:review},{state:'done',attempts:2,output:'Newer report.\nVERDICT: approve'});
  const refused=await read(at).catch(e=>String(e));
  expect(refused).toContain('has a report of attempt 2 since');
  expect(refused).not.toContain('Newer report');
  h.db.update('task',{id:review},{attempts:1,output:report+' '});
  await expect(read(at)).rejects.toThrow('has another report since');
  // Its own report again: readable again.
  h.db.update('task',{id:review},{output:report});
  expect((await read(at)).text.length).toBeGreaterThan(0);
 }finally{await h.stop()}
});

test('mixed related work on legacy delivery keeps its bounds, valid text and whole-entry omission',async()=>{
 const {gh,h,c,lead}=await world(false);
 try{
  const {pull,review}=await reviewed(h,gh,c,lead,report);
  const tasks=Array.from({length:8},(_,i)=>h.db.insert('task',{repo,number:7,role:'triage',state:'done',title:`Case ${i}`,created_at:1,kind:'issue',ref:'main',attempts:1,
   output:`Case ${i}. ${'界😀'.repeat(400)}\nPATHS: src/a.ts`}).id);
  await giveFix(h,lead,[{task:review,note:'Blockers.'},...tasks.map(task=>({task})),{item:`${repo}#${pull}`}]);
  const a=await c.next('task.assign'),saved:ContextEntry[]=JSON.parse(h.hub.coord.task(Number(a.task))!.context!);
  expect(saved).toHaveLength(contextLimits.entries);
  for(const e of saved){expect(Buffer.byteLength(e.text)).toBeLessThanOrEqual(contextLimits.text);expect(e.text).not.toContain('\uFFFD');expect(e.text.isWellFormed()).toBe(true)}
  // Other tasks' excerpts are the end of their report, as before.
  expect(saved[1]!.text).toContain('The end of its final report:\n[…] ');
  expect(saved[1]!.text).toEndWith('PATHS: src/a.ts');
  expect(Buffer.byteLength(a.instructions)).toBeLessThanOrEqual(limits.instructions);
  expect(a.instructions.isWellFormed()).toBe(true);
  for(const b of blockers)expect(a.instructions).toContain(b.split('\n').map(l=>`> ${l}`).join('\n'));
  const fit=events(h,'task.assigned').find(e=>e.subject===a.task).context_fit;
  expect(fit.selected).toBe(10);
  expect(fit.included+fit.omitted).toBe(10);
  // Exactly the entries the fit says, in order, the rest named, none of them cut.
  expect(a.instructions).toContain(fitContext(saved,null,limits.instructions).split('\n\nRelated work left out')[0]);
  if(fit.omitted)expect(a.instructions).toContain('Related work left out for lack of room');
  expect(await h.tool(a.mcp.token,'context_report',pointer(saved[0]!))).toMatchObject({from:0,bytes:Buffer.byteLength(report)});
 }finally{await h.stop()}
});

test('an automatic round on the same issue has the review\'s findings first, its room\'s report and the whole report',async()=>{
 const {h,c,lead}=await world(true);
 try{
  const selected=h.db.insert('task',{repo,number:7,role:'triage',state:'done',title:'Cases',created_at:1,kind:'issue',ref:'main',attempts:1,output:'Case list.'}).id;
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',instructions:'Goal: bound the input. Must not change: the API. Done when: tests pass.',context:[{task:selected}]});
  await finish(h,c,'Bounded the input.',rev1,'fix');
  const review=await finish(h,c,report,'','review');
  const a=await c.next('task.assign'),prompt=buildPrompt(a);
  // The current review first, then the selection, each once.
  expect(a.context.map((e:ContextEntry)=>e.ref)).toEqual([`task ${review.task}`,`task ${selected}`]);
  for(const b of blockers)expect(prompt).toContain(b.split('\n').map(l=>`> ${l}`).join('\n'));
  // Same-room recovery as before: the room's report message, by the writer's own token.
  const receipt=events(h,'room.message').find(e=>e.report===Number(review.task)&&e.attempt===review.attempt);
  const read={room:receipt.subject,since:receipt.seq-1,limit:1};
  expect(prompt).toContain(`room_read ${JSON.stringify(read)}`);
  const [message]=await h.tool(a.mcp.token,'room_read',read);
  expect(message.seq).toBe(receipt.seq);
  const got=await pages(h,a.mcp.token,pointer(a.context[0]));
  expect(got.map(p=>p.text).join('')).toBe(report);
  expect(got.length).toBeGreaterThan(2);
 }finally{await h.stop()}
});

test('design and verify tails without verdicts page the selected reports after reselection (#490)',async()=>{
 const {h,c,lead}=await world(true);
 try{
  const insert=(role:string,output:string)=>h.db.insert('task',{repo,number:0,role,state:'done',title:role,created_at:1,kind:'issue',ref:'main',attempts:1,output}).id;
  const outputs=[`Start\n${'😀界'.repeat(8000)}\nDesign end\n`,'x'.repeat(1537),'y'.repeat(1536)];
  const context=outputs.map((s,i)=>({task:insert(i?'verify':'design',s)}));
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Typo.'});
  const a=await c.next('task.assign');
  await h.tool(lead,'task_instruct',{task:a.task,context});
  const saved:ContextEntry[]=JSON.parse(h.hub.coord.task(Number(a.task))!.context!);
  expect(isContext(saved)).toBe(true);
  expect(saved[0]!.text).toEndWith('Design end');
  expect(saved[2]!.text).toEndWith(outputs[2]!);
  expect(pointer(saved[2]!)).toBeNull();
  for(const i of [0,1]){
   const at=pointer(saved[i]!);
   expect(at).toEqual({task:String(context[i]!.task),attempt:1,sha256:sha(outputs[i]!)});
   const got=await pages(h,a.mcp.token,at);
   expect(got.map(p=>p.text).join('')).toBe(outputs[i]!);
  }
 }finally{await h.stop()}
});
