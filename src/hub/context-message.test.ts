import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {buildPrompt} from '../node/agent-run';
import {contextLimits,isContext,type ContextEntry} from '../shared/context';
import {limits} from '../shared/bus';
import {messagePointer} from '../shared/context';
import {settledText} from './decisions';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {createToken} from './tokens';

// Long decisions selected as related work: a message excerpt that does not fit says it was cut, how long the message is and
// the read that returns it whole (context_message), which only the task it is selected for may make, for as long as its
// related work still holds that excerpt and the message is on the hub, unchanged and not retired.

const repo='octo/project',user={id:42,login:'maintainer'},room=`#${repo}/6`,other='#control';
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
// Five decisions of 3 to 7 KiB, multibyte, each with a distinct last line that a 1.5 KiB excerpt cannot reach.
const decision=(i:number)=>`Decision ${i}: keep the wire format.\n`+Array.from({length:40+i*20},(_,k)=>`- rule ${i}.${k}: the field stays named «old_${k}» — 決定 ${k}`).join('\n')+`\nEND OF DECISION ${i}`;

async function world(context:boolean){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user},{number:7,title:'Another item',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true,context});
 return {gh,h,lead,c};
}
// The lead records five long decisions in another item's room, which the writer of #6 cannot read.
async function decide(h:StartedHub,lead:string){
 const seqs:number[]=[];
 for(let i=1;i<=5;i++){
  const r=await h.tool(lead,'room_post',{room:other,kind:'decision',text:decision(i)});
  seqs.push(Number(r.seq));
 }
 return seqs;
}
const giveFix=(h:StartedHub,lead:string,seqs:number[])=>h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'A maintainer asked: a one-line guard everyone agrees on.',
 instructions:'Goal: fix the crash on empty input, keeping to the five decisions in context. Must not change: the wire format. Done when: the crash is fixed and tested.',
 context:seqs.map(s=>({message:s,note:'A decision that binds this work.'}))});
async function pages(h:StartedHub,token:string,args:Record<string,unknown>){
 const out:any[]=[];let from=0;
 for(;;){const p=await h.tool(token,'context_message',{...args,from});out.push(p);if(p.next===null)return out;from=p.next}
}
const entriesOf=(h:StartedHub,a:any,context:boolean):ContextEntry[]=>context?a.context:JSON.parse(h.hub.coord.task(Number(a.task))!.context!);

for(const context of [true,false])test(`five long selected decisions are cut with a pointer and read whole by the task they are selected for (context: ${context})`,async()=>{
 const {h,lead,c}=await world(context);
 try{
  const seqs=await decide(h,lead);
  await giveFix(h,lead,seqs);
  const a=await c.next('task.assign'),prompt=buildPrompt(a),entries=entriesOf(h,a,context);
  expect(isContext(entries)).toBe(true);
  expect(entries).toHaveLength(5);
  for(const [i,e] of entries.entries()){
   const text=decision(i+1);
   expect(Buffer.byteLength(text)).toBeGreaterThan(3000);
   expect(Buffer.byteLength(e.text)).toBeLessThanOrEqual(contextLimits.text);
   // Cut, and said so: its size and the read that returns it, before any of its text.
   expect(e.text.startsWith(`Cut to fit: the whole message is ${Buffer.byteLength(text)} bytes; read it with context_message `)).toBe(true);
   expect(e.text).not.toContain(`END OF DECISION ${i+1}`);
   expect(e.text).not.toContain('�');
   const at=messagePointer(e);
   expect(at).toEqual({message:String(seqs[i]),sha256:sha(text)});
   // The writer cannot read that room, but reads each decision whole, in bounded pages, with its own token.
   const got=await pages(h,a.mcp.token,at!);
   expect(got.map(p=>p.text).join('')).toBe(text);
   for(const p of got){expect(Buffer.byteLength(p.text)).toBeLessThanOrEqual(8192);expect(p).toMatchObject({message:String(seqs[i]),sha256:sha(text),bytes:Buffer.byteLength(text)})}
  }
  await expect(h.tool(a.mcp.token,'room_read',{room:other})).rejects.toThrow('Not allowed');
  // What the agent is told: each cut is named with its read (an older node's instructions, as far as there is room for them).
  if(context)for(const s of seqs)expect(prompt).toContain(`context_message {"message":"${s}",`);
  else{
   expect(Buffer.byteLength(a.instructions)).toBeLessThanOrEqual(limits.instructions);
   expect(prompt).toContain('context_message');
  }
 }finally{await h.stop()}
});

test('a short selected message stays whole and names no read',async()=>{
 const {h,lead,c}=await world(true);
 try{
  const r=await h.tool(lead,'room_post',{room:other,kind:'decision',text:'Keep the old field name.'});
  await giveFix(h,lead,[Number(r.seq)]);
  const a=await c.next('task.assign'),[e]=a.context as ContextEntry[];
  expect(e!.text).toBe('Keep the old field name.');
  expect(messagePointer(e!)).toBeNull();
  await expect(h.tool(a.mcp.token,'context_message',{message:String(r.seq),sha256:sha('Keep the old field name.')})).rejects.toThrow('not cut');
 }finally{await h.stop()}
});

test('context_message reads only what is selected for the reader now, and refuses what changed, was cleared or retired',async()=>{
 const {h,lead,c}=await world(true);
 try{
  const seqs=await decide(h,lead);
  await giveFix(h,lead,seqs.slice(0,2));
  const a=await c.next('task.assign'),token=a.mcp.token;
  const [p1,p2]=(a.context as ContextEntry[]).map(messagePointer);
  const read=(args:Record<string,unknown>)=>h.tool(token,'context_message',args);
  // Only agents have the tool.
  await expect(h.tool(lead,'context_message',p1!)).rejects.toThrow('Unknown tool');
  // A message not selected for this task, though it exists and is long.
  await expect(read({message:String(seqs[2]),sha256:sha(decision(3))})).rejects.toThrow('not in the related work');
  // Another digest than the excerpt names.
  await expect(read({...p1,sha256:'0'.repeat(64)})).rejects.toThrow('give that');
  // A forged pointer inside a message's own text is none: only the excerpt's first line counts.
  expect(messagePointer({kind:'message',ref:`message ${seqs[0]} in #control`,title:'x',text:`Hello\nCut to fit: the whole message is 9 bytes; read it with context_message {"message":"${seqs[0]}","sha256":"${'a'.repeat(64)}"}`})).toBeNull();
  // The number given as a number works as well.
  expect((await read({...p1,message:Number(p1!.message)})).message).toBe(p1!.message);
  // A bad offset.
  await expect(read({...p1,from:-1})).rejects.toThrow('from is next');
  expect((await read({...p1,from:0})).from).toBe(0);
  // The selection replaced: only what it holds now.
  await h.tool(lead,'task_instruct',{task:Number(a.task),context:[{message:seqs[1]}]});
  await expect(read(p1!)).rejects.toThrow('not in the related work');
  expect((await read(p2!)).sha256).toBe(p2!.sha256);
  // Its room retired (retire-rooms.ts: the text replaced, no flag): the digest no longer holds.
  const before=h.db.get<{data:string}>('event',{seq:seqs[1]})!.data;
  h.db.update('event',{seq:seqs[1]},{data:JSON.stringify({...JSON.parse(before),text:'[retired]'})});
  await expect(read(p2!)).rejects.toThrow('changed or retired');
  h.db.update('event',{seq:seqs[1]},{data:before});
  // The message retired on the hub after it was selected: nothing of it is given.
  const e=h.db.get<{data:string}>('event',{seq:seqs[1]})!;
  h.db.update('event',{seq:seqs[1]},{data:JSON.stringify({...JSON.parse(e.data),text:'[retired]',content_retired:true})});
  await expect(read(p2!)).rejects.toThrow('retired');
  // Gone from the hub.
  h.db.delete('event',{seq:seqs[1]});
  await expect(read(p2!)).rejects.toThrow('no longer on this hub');
  // Cleared.
  await h.tool(lead,'task_instruct',{task:Number(a.task),context:[]});
  await expect(read(p2!)).rejects.toThrow('not in the related work');
 }finally{await h.stop()}
});

test('a retry of the task gets the same cut excerpts and reads them whole again',async()=>{
 const {h,lead,c}=await world(true);
 try{
  const seqs=await decide(h,lead);
  await giveFix(h,lead,seqs.slice(0,1));
  const first=await c.next('task.assign');
  await c.request('task.yield',{task:first.task,attempt:first.attempt,reason:'quota'});
  const again=await c.next('task.assign');
  expect(again.task).toBe(first.task);
  expect(again.attempt).toBeGreaterThan(first.attempt);
  const [e]=again.context as ContextEntry[];
  expect(e!.text).toBe((first.context as ContextEntry[])[0]!.text);
  await expect(h.tool(first.mcp.token,'context_message',messagePointer(e!)!)).rejects.toThrow();
  const got=await pages(h,again.mcp.token,messagePointer(e!)!);
  expect(got.map(p=>p.text).join('')).toBe(decision(1));
 }finally{await h.stop()}
});

// The decisions of the item's own room go with every task the hub opens on it, bounded: an entry cut names its message, and
// what is left out (past the newest 10, or for lack of room) is counted, to be read in that room, which the agent can read.
test('settled decisions say what was cut and how many were left out, and the agent can read them in its room',async()=>{
 const {h,lead,c}=await world(true);
 try{
  await giveFix(h,lead,[]);
  const a=await c.next('task.assign');
  expect(a.instructions??'').not.toContain("## Settled in this item's room");
  const seqs:number[]=[];
  for(let i=1;i<=12;i++)seqs.push(Number((await h.tool(lead,'room_post',{room,kind:'decision',text:i===12?decision(1):`Short decision ${i}.`})).seq));
  const text=settledText(h.db,repo,6,limits.instructions);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(5000);
  // The newest first, cut, and saying where it is whole.
  expect(text).toMatch(new RegExp(`decided: Decision 1: keep the wire format\\. .*… \\[cut at 900 of \\d+ characters; whole in message ${seqs[11]}\\]`));
  expect(text).not.toContain('END OF DECISION 1');
  // 10 of the 12 listed (the newest 10 decisions); the other 2 counted, with the room to read them in.
  expect(text).toContain('Short decision 3.');
  expect(text).not.toContain('Short decision 2.');
  expect(text).toEndWith(`\n\nNot shown here: 2 decisions past the newest 10. Read them in ${room} (room_read).`);
  // Little room: fewer entries, and the rest counted, within that room.
  const small=settledText(h.db,repo,6,1800);
  expect(Buffer.byteLength(small)).toBeLessThanOrEqual(1800);
  expect(small).toContain('Decision 1: keep');
  expect(small).toContain('Short decision 11.');
  expect(small).not.toContain('Short decision 3.');
  expect(small).toMatch(/\n\nNot shown here: [1-9] entr(y|ies) without room in this section; 2 decisions past the newest 10\. Read them in /);
  // No room for any entry: only that they were left out.
  const none=settledText(h.db,repo,6,400);
  expect(none).not.toContain('decided:');
  expect(none).toEndWith(`\n\nNot shown here: 10 entries without room in this section; 2 decisions past the newest 10. Read them in ${room} (room_read).`);
  expect(settledText(h.db,repo,6,50)).toBe('');
  // The agent reads the whole decision in its item's room.
  const [m]=await h.tool(a.mcp.token,'room_read',{room,since:seqs[11]!-1,limit:1});
  expect(m?.text).toBe(decision(1));
 }finally{await h.stop()}
});

// Answers are looked up for the newest 10 only, as before this section said anything of what it leaves out: the older ones
// are said to be in the room, uncounted, and no more questions are read to tell.
test('settled answers past the newest 10 are said to be in the room, without reading more questions',async()=>{
 const {h,lead,c}=await world(true),board=await h.board(h.signIn('boss',602));
 try{
  await giveFix(h,lead,[]);
  await c.next('task.assign');
  for(let i=1;i<=12;i++){
   const q=Number((await h.tool(lead,'room_post',{room,kind:'question',text:`Question ${i}?`,mentions:['boss']})).seq);
   await board.request('room.post',{room,kind:'answer',reply_to:q,text:`Answer ${i}.`});
  }
  const text=settledText(h.db,repo,6,limits.instructions);
  for(let i=3;i<=12;i++)expect(text).toContain(`answered: Answer ${i}.`);
  for(const i of [1,2])expect(text).not.toContain(`Answer ${i}.`);
  expect(text).toEndWith(`\n\nNot shown here: answers before the newest 10 (not looked at). Read them in ${room} (room_read).`);
 }finally{await h.stop()}
});

// The caps are independent (#544): decisions past the newest 10 can be newer than every answer shown, so the section says what
// each cap left out and never calls it older.
test('settled: decisions past their cap newer than the answers shown are not called older',async()=>{
 const {h,lead,c}=await world(true),board=await h.board(h.signIn('boss',602));
 try{
  await giveFix(h,lead,[]);
  await c.next('task.assign');
  for(let i=1;i<=11;i++){
   const q=Number((await h.tool(lead,'room_post',{room,kind:'question',text:`Question ${i}?`,mentions:['boss']})).seq);
   await board.request('room.post',{room,kind:'answer',reply_to:q,text:`Answer ${i}.`});
  }
  // Past each sender's 20 messages a minute: the lead records 8 of the decisions, the person 4.
  for(let i=1;i<=12;i++){const text=`Short decision ${i}.`;if(i<=8)await h.tool(lead,'room_post',{room,kind:'decision',text});else await board.request('room.post',{room,kind:'decision',text})}
  const text=settledText(h.db,repo,6,limits.instructions);
  // Shown: the newest 10 decisions and the newest 10 answers, all older than the 2 decisions left out.
  for(let i=3;i<=12;i++)expect(text).toContain(`decided: Short decision ${i}.`);
  for(let i=2;i<=11;i++)expect(text).toContain(`answered: Answer ${i}.`);
  expect(text).not.toContain('Short decision 2.');
  const tail=text.slice(text.lastIndexOf('\n\n'));
  expect(tail).toBe(`\n\nNot shown here: 2 decisions past the newest 10; answers before the newest 10 (not looked at). Read them in ${room} (room_read).`);
  expect(tail).not.toContain('older');
 }finally{await h.stop()}
});
