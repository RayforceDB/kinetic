import {test,expect} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,renameSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {RoomDelivery} from '../../shared/bus';
import {inbox,render,writeHook,INBOX_ENV} from './inbox';
import {claude} from './claude';
import {opencode} from './opencode';

// How a room message's sender reads to the agent: a token's scope decides lead or operator; the
// hub's notes and older messages (no scope) read as before.
const line=(from:Record<string,unknown>)=>render({task:'7',attempt:1,seq:41,room:'#o/r/54',from,kind:'message',text:'hi'}).split('\n')[0];

test('a lead token reads as the lead, an operator token as an operator',()=>{
 expect(line({kind:'brain',name:'morsel',scope:'lead',github:'octocat'})).toBe('[Kinetic room message #41 in #o/r/54 from the lead (morsel)]');
 expect(line({kind:'brain',name:'ops',scope:'operator'})).toBe('[Kinetic room message #41 in #o/r/54 from an operator (ops)]');
 expect(line({kind:'lead',name:'ops',scope:'operator'})).toBe('[Kinetic room message #41 in #o/r/54 from an operator (ops)]');
});

test('hub notes, legacy lead messages, people and agents read as before',()=>{
 expect(line({kind:'brain',name:'hub'})).toBe('[Kinetic room message #41 in #o/r/54 from the hub]');
 expect(line({kind:'brain',name:'morsel'})).toBe('[Kinetic room message #41 in #o/r/54 from the lead (morsel)]');
 expect(line({kind:'lead',name:'morsel'})).toBe('[Kinetic room message #41 in #o/r/54 from the lead (morsel)]');
 expect(line({kind:'brain'})).toBe('[Kinetic room message #41 in #o/r/54 from the lead]');
 expect(line({kind:'person',login:'maint'})).toBe('[Kinetic room message #41 in #o/r/54 from @maint (a person)]');
 expect(line({kind:'agent',login:'maint',task:9})).toBe("[Kinetic room message #41 in #o/r/54 from @maint's agent on task 9 (@agent:9)]");
});

// A long message is cut (#294): never inside a surrogate pair, and with the call that returns it whole.
const message=(seq:number,text:string,room='#o/r/54'):RoomDelivery=>({task:'7',attempt:1,seq,room,from:{kind:'person',login:'maint'},kind:'message',text});
const pointer=(seq:number,room='#o/r/54')=>`\n[cut: read the whole message with room_read {room: "${room}", since: ${seq-1}, limit: 1}]\n`;
type Event='PostToolUse'|'Stop'|'AfterTool';
// An inbox and the real hook script on it. hook: what one run hands to the CLI for this input, as the model would read it.
function open(){
 const root=mkdtempSync(join(tmpdir(),'kinetic-inbox-')),box=inbox(root),script=writeHook(join(root,'hooks'));
 const env={...process.env,[INBOX_ENV]:box.dir},text=(out:string,event:Event)=>{
  if(!out)return '';
  const e=JSON.parse(out);
  if(event==='Stop'){expect(e.decision).toBe('block');return e.reason as string}
  expect(e.hookSpecificOutput.hookEventName).toBe(event);return e.hookSpecificOutput.additionalContext as string;
 };
 return {root,box,script,env,text,
  hook(event:Event='PostToolUse',input:string|object={}){return text(Bun.spawnSync(['sh',script,event],{env,stdin:new Blob([typeof input==='string'?input:JSON.stringify(input)])}).stdout.toString(),event)},
  waiting:()=>readdirSync(join(box.dir,'new')).sort().map(f=>parseInt(f,10)),
  [Symbol.dispose](){rmSync(root,{recursive:true,force:true})}};
}
const numbers=(shown:string)=>[...shown.matchAll(/^\[Kinetic room message #(\d+) /gm)].map(m=>Number(m[1]));
// Bytes of a text as the hook's file has it, escaped.
const escaped=(s:string)=>Buffer.byteLength(JSON.stringify(s))-2;
// What the hook script prints for messages put in an inbox, all in one run, and the inbox.md they were added to.
function display(...messages:RoomDelivery[]){
 using o=open();
 for(const m of messages)expect(o.box.put(m)).toBe(true);
 expect(o.box.read()).toEqual([]);
 const shown=o.hook();
 expect(o.box.read()).toEqual(messages.map(m=>m.seq));
 expect(o.hook()).toBe('');
 return {shown,file:readFileSync(join(o.root,'inbox.md'),'utf8')};
}

test('a long text is cut at 8,000 units, or one before inside a surrogate pair, the same in the hook output and inbox.md',()=>{
 const a=(n:number)=>'a'.repeat(n);
 for(const [text,kept] of [
  [a(8001),a(8000)],
  [a(7999)+'😀 and more',a(7999)],
  [a(7998)+'😀 and more',a(7998)+'😀'],
  [a(8000)+'😀',a(8000)],
  ['😀'.repeat(4001),'😀'.repeat(4000)],
  ['a'+'😀'.repeat(4001),'a'+'😀'.repeat(3999)],
 ] as const){
  const {shown,file}=display(message(41,text));
  expect(shown.split(']\n')[1]+']\n').toBe(kept+pointer(41));
  expect(shown.isWellFormed()).toBe(true);
  expect(file).not.toContain('\ufffd');
  expect(file).toBe(shown);
 }
});

test('a text of 8,000 units or fewer is shown whole, without a pointer',()=>{
 for(const text of ['a'.repeat(8000),'a'.repeat(7998)+'😀','hi 😀']){
  const {shown,file}=display(message(41,text));
  expect(shown).toContain(`]\n${text}\n[If it needs an answer`);
  expect(shown).not.toContain('[cut:');
  expect(file).toBe(shown);
 }
});

test('cut messages shown one after the other each name their own room and number',()=>{
 using o=open();
 o.box.put(message(41,'b'.repeat(9000)));o.box.put(message(57,'c'.repeat(9000),'#lobby'));
 const first=o.hook();
 expect(first).toContain('b'.repeat(8000)+pointer(41));
 expect(o.box.read()).toEqual([41]);
 const second=o.hook();
 expect(second).toContain('c'.repeat(8000)+pointer(57,'#lobby'));
 expect((first+second).split('[cut:').length).toBe(3);
 expect(readFileSync(join(o.root,'inbox.md'),'utf8')).toBe(first+second);
});

// #298: one hook run prints no more than the CLI shows whole; what does not fit waits, and is not read.
for(const [event,budget] of [['PostToolUse',9500],['Stop',9500],['AfterTool',30_000]] as const)
 test(`${event}: waiting messages are shown oldest first, each once, in batches of at most ${budget} bytes`,()=>{
  using o=open();
  const texts=Array.from({length:40},(_,i)=>i%7===3?`${i} `+'漢'.repeat(1500):i%5===1?`${i} `+'"\\\n\u0001'.repeat(300):`${i} 😀 `+'x'.repeat(1700));
  texts.forEach((t,i)=>o.box.put(message(i+1,t))); // 9 before 10: by number, not as text
  const order:number[]=[],read:number[]=[];let runs=0;
  while(o.waiting().length){
   const shown=o.hook(event),now=numbers(shown);runs++;
   expect(now.length).toBeGreaterThan(0);
   expect(escaped(shown)).toBeLessThanOrEqual(budget);
   for(const n of now)expect(shown).toContain(`]\n${texts[n-1]}\n[If it needs`);
   // Only what was printed is read, and it was as much as fits.
   const reported=o.box.read(),left=o.waiting();
   expect(reported).toEqual(now);
   if(left.length)expect(escaped(shown)+escaped(render(message(left[0]!,texts[left[0]!-1]!)))).toBeGreaterThan(budget);
   order.push(...now);read.push(...reported);
  }
  expect(order).toEqual(texts.map((_,i)=>i+1));expect(read).toEqual(order);
  expect(runs).toBeGreaterThan(2);
  expect(o.hook(event)).toBe('');
 });

test('a message over the budget goes alone, whole, and holds up neither those before nor after it',()=>{
 using o=open();
 const long='"'.repeat(8000); // twice its size when escaped, whole once the CLI decoded it
 o.box.put(message(1,'before'));o.box.put(message(2,long));o.box.put(message(3,'after'));o.box.put(message(4,'last'));
 expect(numbers(o.hook())).toEqual([1]);
 expect(o.box.read()).toEqual([1]);expect(o.waiting()).toEqual([2,3,4]);
 const shown=o.hook('Stop');
 expect(numbers(shown)).toEqual([2]);expect(shown).toContain(`]\n${long}\n[If`);expect(shown).not.toContain('[cut:');
 expect(o.box.read()).toEqual([2]);
 expect(numbers(o.hook())).toEqual([3,4]);
});

test('a text of 8,000 units or fewer over the budget in bytes is whole and ends with the pointer',()=>{
 const text='漢'.repeat(5461),{shown,file}=display(message(41,text));
 expect(shown).toContain(`]\n${text}\n[If it needs an answer`);
 expect(shown.endsWith(pointer(41)+'\n')).toBe(true);
 expect(shown.split('[cut:').length).toBe(2);
 expect(file).toBe(shown);
 // At the budget there is none; a byte more has it.
 const room=9500-Buffer.byteLength(render(message(41,'漢')).trimEnd()),most='漢'.repeat(1+Math.floor(room/3))+'a'.repeat(room%3);
 expect(Buffer.byteLength(render(message(41,most)).trimEnd())).toBe(9500);
 expect(render(message(41,most))).not.toContain('[cut:');
 expect(render(message(41,most+'a')).trimEnd().endsWith(pointer(41).trim())).toBe(true);
 // One cut for its length has its pointer already.
 expect(render(message(41,'漢'.repeat(9000))).split('[cut:').length).toBe(2);
});

// Whose call it was: the hook's input as Claude Code 2.1.352 and Codex 0.180 write it (captured from both, run against a
// mock API). Synthetic here: it shows what the script does with the fields, not that a CLI sends them.
const main={session_id:'s',cwd:'/w',hook_event_name:'PostToolUse',tool_name:'Bash',tool_input:{command:'ls'},tool_response:{stdout:'a'},tool_use_id:'t1'};
const child={session_id:'s',cwd:'/w',agent_id:'a18f3ea97945dfaf7',agent_type:'general-purpose',hook_event_name:'PostToolUse',tool_name:'Bash',tool_input:{command:'ls'},tool_response:{stdout:'a'},tool_use_id:'t2'};
test("a subagent's call neither shows nor reads the messages; the main agent then gets each once, in batches too",()=>{
 using o=open();
 for(let i=1;i<=5;i++)o.box.put(message(i,`${i} 漢😀"\\ `+'y'.repeat(4000)));
 const seen:number[]=[];
 for(let run=0;run<3;run++){
  const before=o.waiting();
  for(const input of [child,JSON.stringify(child,null,2),{...child,hook_event_name:'Stop'}])for(const event of ['PostToolUse','Stop','AfterTool'] as const)expect(o.hook(event,input)).toBe('');
  expect(o.waiting()).toEqual(before);expect(o.box.read()).toEqual([]);
  const now=numbers(o.hook(run===2?'Stop':'PostToolUse',main));
  expect(o.box.read()).toEqual(now);seen.push(...now);
 }
 expect(seen).toEqual([1,2,3,4,5]);
 expect(o.hook('PostToolUse',main)).toBe('');
});

test("only the hook input's own agent_id is a subagent: not one a tool was given or returned, and not agent_type",()=>{
 const quoted='{"agent_id":"x"} \\" \\\\" , "agent_id" : "y", } ] 漢😀\u0001\n';
 for(const input of [
  {...main,agent_type:'reviewer'},
  {...main,agent_id:''},
  {...main,tool_input:{agent_id:'x',list:[{agent_id:'y'}]}},
  {...main,tool_response:[{agent_id:'x'},[quoted]]},
  {...main,tool_input:{command:quoted},tool_response:{stdout:quoted.repeat(20_000)}},
  JSON.stringify({...main,tool_response:{agent_id:'x'}},null,2),
 ]){using o=open();o.box.put(message(41,'hi'));expect(numbers(o.hook('PostToolUse',input))).toEqual([41])}
 for(const input of [
  {...child,tool_input:{command:quoted},tool_response:{stdout:quoted.repeat(20_000)}},
  {tool_input:[quoted,{a:[{}]}],tool_response:[],agent_id:'x'},
  {...main,tool_response:{b:quoted+'\\'},agent_id:'x'},
 ]){using o=open();o.box.put(message(41,'hi'));expect(o.hook('PostToolUse',input)).toBe('');expect(o.box.read()).toEqual([])}
});

test("while a Gemini subagent runs, only the call that runs it shows messages",()=>{
 using o=open();
 o.box.put(message(41,'hi'));o.box.hold(true);
 const call=(tool_name:string)=>({session_id:'s',transcript_path:'/t',cwd:'/w',hook_event_name:'AfterTool',timestamp:'',tool_name,tool_input:{tool_name:'invoke_agent'},tool_response:{llmContent:'"tool_name":"invoke_agent"'}});
 expect(o.hook('AfterTool',call('list_directory'))).toBe('');
 expect(o.box.read()).toEqual([]);
 expect(numbers(o.hook('AfterTool',call('invoke_agent')))).toEqual([41]);
 o.box.put(message(42,'again'));
 expect(o.hook('AfterTool',call('list_directory'))).toBe('');
 o.box.hold(false);
 expect(numbers(o.hook('AfterTool',call('list_directory')))).toEqual([42]);
});

test('when the hook cannot write its output, nothing is read and the next run shows it',()=>{
 using o=open();
 o.box.put(message(1,'x'.repeat(5000)));o.box.put(message(2,'y'.repeat(5000)));
 for(const shell of ['sh','bash'].filter(s=>Bun.which(s)))for(const event of ['PostToolUse','Stop'])for(const to of ['>&-','>/dev/full','|']){
  if(to==='>/dev/full'&&!existsSync('/dev/full'))continue;
  // The pipe: its reader is gone before the hook writes.
  const run=to==='|'?`{ sleep 0.1; ${shell} "$0" ${event}; echo $? >"$1"; } </dev/null | true`:`${shell} "$0" ${event} </dev/null ${to}; echo $? >"$1"`;
  Bun.spawnSync(['sh','-c',run,o.script,join(o.root,'code')],{env:o.env});
  expect(readFileSync(join(o.root,'code'),'utf8').trim()).not.toBe('0');
  expect(o.box.read()).toEqual([]);expect(o.waiting()).toEqual([1,2]);
 }
 expect(numbers(o.hook())).toEqual([1]);expect(o.box.read()).toEqual([1]);
 expect(numbers(o.hook())).toEqual([2]);expect(o.box.read()).toEqual([2]);
});

test('what a killed hook had claimed is shown by the next run, what a running one claimed is not',async()=>{
 using o=open();
 for(const i of [1,2,3])o.box.put(message(i,`text ${i}`));
 const showing=join(o.box.dir,'showing'),claim=(seq:number,pid:number)=>{const f=`${String(seq).padStart(15,'0')}.txt`;renameSync(join(o.box.dir,'new',f),join(showing,`${f}.${pid}`))};
 mkdirSync(showing);
 const gone=Bun.spawn(['true']),alive=Bun.spawn(['sleep','60']);await gone.exited;
 try{
  claim(1,gone.pid);claim(2,alive.pid);
  expect(o.box.put(message(1,'text 1'))).toBe(false);
  expect(o.box.read()).toEqual([]);
  expect(numbers(o.hook())).toEqual([1,3]);
  expect(o.box.read()).toEqual([1,3]);
 }finally{alive.kill();await alive.exited}
 expect(numbers(o.hook())).toEqual([2]);
 expect(readdirSync(showing)).toEqual([]);
});

test('hooks that run at once, as messages arrive, show each message exactly once and leave none',async()=>{
 using o=open();
 const total=120,shown:number[]=[],read:number[]=[];let next=1;
 const run=async(event:Event,input:object)=>{
  const p=Bun.spawn(['sh',o.script,event],{env:o.env,stdin:new Blob([JSON.stringify(input)]),stdout:'pipe'});
  const now=numbers(o.text(await new Response(p.stdout).text(),event));await p.exited;
  expect(now).toEqual([...now].sort((a,b)=>a-b));
  if(input===child)expect(now).toEqual([]);
  shown.push(...now);
 };
 for(let round=0;next<=total||o.waiting().length;round++){
  expect(round).toBeLessThan(200);
  const put=(n:number)=>{for(;n&&next<=total;n--,next++){const m=message(next,`${next} `+'z'.repeat(next%9*300));expect(o.box.put(m)).toBe(true);expect(o.box.put(m)).toBe(false)}};
  put(6);
  const runs=Array.from({length:6},(_,i)=>run(i%3===2?'Stop':'PostToolUse',i===4?child:main));
  await Bun.sleep(round%4);put(4);read.push(...o.box.read());
  await Promise.all(runs);read.push(...o.box.read());
 }
 const all=Array.from({length:total},(_,i)=>i+1),sorted=(a:number[])=>[...a].sort((x,y)=>x-y);
 expect(sorted(shown)).toEqual(all);expect(sorted(read)).toEqual(all);
},60000);

// An agent without a hook: only a completed tool's output says what it was shown (the formats of OpenCode 1.19.6).
test("a file client's message is read once a tool's output holds it whole, and says which one it is",()=>{
 using o=open();
 const texts:Record<number,string>={41:'yes',42:'yes',43:'2: "two" lines\n漢😀 \\ end',44:'w'.repeat(9000),45:'last'};
 for(const n of [41,42,43,44])o.box.put(message(n,texts[n]!));
 const md=()=>readFileSync(join(o.root,'inbox.md'),'utf8');
 const numbered=(s:string)=>`<path>/w/.kinetic/inbox.md</path>\n<type>file</type>\n<content>\n${s.split('\n').map((l,i)=>`${i+1}: ${l}`).join('\n')}\n\n(End of file)\n</content>`;
 const see=(out:string)=>{o.box.output(out);return o.box.read()};
 // A listing, the path, the text alone, and a part.
 for(const out of ['','.kinetic/inbox.md','new\nseen\ntmp','yes','{"path":".kinetic/inbox/new"}','null',md().slice(0,60),numbered(md().slice(0,60))])expect(see(out)).toEqual([]);
 const before=md(),first=before.slice(0,before.indexOf('[Kinetic room message #42'));
 expect(see(numbered(first))).toEqual([41]);
 // Whole in the file but cut in the output; then whole. The cut text is not the whole message, and one that came later is not in it.
 expect(see(numbered(before).replace('漢😀','漢… (line truncated)'))).toEqual([42]);
 o.box.put(message(45,texts[45]!));
 expect(see(numbered(before))).toEqual([43]);
 expect(see(before)).toEqual([]);
 // room_read's answer: this message, of this room, whole.
 const row=(seq:number,room:string,text:string)=>({seq,ts:1,room,from:{},kind:'message',text});
 for(const rows of [[row(44,'#lobby',texts[44]!)],[row(43,'#o/r/54',texts[44]!)],[row(44,'#o/r/54',texts[44]!.slice(1))],[null]])expect(see(JSON.stringify(rows))).toEqual([]);
 expect(see(JSON.stringify([row(40,'#o/r/54','x'),row(44,'#o/r/54',texts[44]!)]))).toEqual([44]);
 expect(see(readFileSync(join(o.box.dir,'new','000000000000045.txt'),'utf8'))).toEqual([45]);
 expect(see(md())).toEqual([]);
});

test("OpenCode's parser passes on what a completed tool returned, nothing for one that failed",()=>{
 const result=(state:object)=>opencode.parser(()=>new Date()).see({type:'tool_use',part:{tool:'read',callID:'c',state}}).find(x=>x.kind==='tool-result');
 expect(result({status:'completed',input:{},output:'text'})).toEqual({kind:'tool-result',id:'c',error:false,output:'text'});
 expect(result({status:'error',input:{},error:'text',output:'text'})).toEqual({kind:'tool-result',id:'c',error:true});
});

test('Claude Code runs with its cap on Stop blocks raised, only with the hook',()=>{
 const launch=(hook?:string)=>claude.launch({bin:'claude',dir:'/w',kinetic:'/w/.kinetic',home:'/h',hook});
 expect(launch('/hook.sh').env).toEqual({CLAUDE_CODE_STOP_HOOK_BLOCK_CAP:'1000'});
 expect(launch().env).toEqual({});
});

test('more than 8 messages in a row are shown on Stop, one block each',()=>{
 using o=open();
 for(let i=1;i<=12;i++)o.box.put(message(i,'s'.repeat(7990)));
 for(let i=1;i<=12;i++){expect(numbers(o.hook('Stop',{stop_hook_active:i>1}))).toEqual([i]);expect(o.box.read()).toEqual([i])}
 expect(o.hook('Stop')).toBe('');
});
