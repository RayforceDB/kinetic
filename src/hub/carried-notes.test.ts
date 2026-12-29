import {test,expect} from 'bun:test';
import {checkFromHub} from '../shared/bus';
import {fakeGitHub,give as giveItem,startHub} from './testing';

// A retired role's findings handed to a review (carried.ts, handCarried): one at work is told by notes pushed once the
// write is committed, one that opens has them in its assignment, whatever the room left in its instructions and context
// (#296). The same with a real node and an agent: src/node/hub-integration.test.ts.

const repo='octo/project',A='a'.repeat(40),B='b'.repeat(40),limit=16*1024;
const ask=(task:string|number)=>`DISPOSITION: ${task} addressed|obsolete|outstanding`;
const times=(text:string,part:string)=>text.split(part).length-1;

// A pull request at B with change requests of roles gone since, at A; node: connected and idle.
async function world(sources:number,report='The key ignores the locale.'){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:4,title:'A streaming API',labels:[],user:{id:42,login:'maintainer'},pr:{head:B,headRef:'stream'}});
 const h=await startHub({fake:gh,operators:['boss']});
 await h.hub.start();
 const op=h.token('chief'),node=await h.connect(h.pairNode({login:'worker',id:501})),board=await h.board(h.signIn('boss',602));
 const ready=()=>node.request('ready',{agents:1,projects:'all',context:true,drafts:true});
 const retire=(n:number)=>Array.from({length:n},(_,i)=>Number(h.db.insert('task',{repo,kind:'pr',number:4,ref:A,base:'main',role:`audit-${i}`,title:'A streaming API',state:'done',
  output:`${report}\nVERDICT: changes`,verdict:'changes',created_at:1,ended_at:2+i}).id));
 const give=(a:Record<string,unknown>={})=>h.tool(op,'item_give',{repo,number:4,role:'review',...a});
 const byBoard=()=>board.request('project.give',{repo,number:4,role:'review'});
 // A review at work since before the roles were retired, with these instructions and entries of context.
 const running=async(o:{instructions?:string,context?:number}={})=>{
  await ready();
  const context=Array.from({length:o.context??0},(_,i)=>({message:post(`Decision ${i}.`)}));
  const id=Number((await give({...o.instructions?{instructions:o.instructions}:{},...context.length?{context}:{}})).task);
  await node.next('task.assign');
  return {id,sources:retire(sources)};
 };
 const row=(id:number)=>h.db.get<Record<string,any>>('task',{id})!;
 // What is stored of a task and said in its room, without the audit of the calls themselves.
 const record=(id:number)=>JSON.stringify([row(id),...['task.instructed','task.context','task.why','room.message'].map(type=>h.db.find('event',{type},{order:'seq',cols:['subject','data']}))]);
 const post=(text:string)=>h.hub.rooms.post({kind:'lead',name:'chief',key:'t:chief'},'#lobby',text).seq;
 const refs=(id:number)=>(JSON.parse(row(id).context??'[]') as {ref:string}[]).map(e=>e.ref);
 const state=(id:number)=>JSON.stringify([row(id),h.db.num('(max (at $event \'seq))')]);
 const note=async()=>{const m=await node.next('room.message');expect(checkFromHub['room.message'](m)).not.toBeNull();return m.text as string};
 const quiet=async()=>{await Bun.sleep(30);expect(node.seen('room.message')).toEqual([])};
 const finish=(id:number,output:string)=>node.request('task.done',{task:String(id),attempt:1,output,patch:''});
 // The assignment of the attempt that takes over on another node, the connection of the first one gone.
 const takeover=async(id:number)=>{
  await node.close();
  while(row(id).state!=='open')await Bun.sleep(5);
  const other=await h.connect(h.pairNode({login:'other',id:502}));
  await other.request('ready',{agents:1,projects:'all',context:true,drafts:true});
  return other.next('task.assign');
 };
 return {takeover,gh,h,op,node,ready,retire,give,byBoard,running,row,record,post,refs,state,note,quiet,finish};
}

for(const via of ['give','byBoard'] as const)
 test(`a review opened by ${via==='give'?'item_give':'the board'} for an idle agent is assigned with the carried findings, with no note`,async()=>{
  const w=await world(0);
  try{
   const [source]=w.retire(1);
   await w.ready();
   const id=Number((await w[via]()).task),a=await w.node.next('task.assign');
   expect(a.task).toBe(String(id));
   expect(a.context.map((e:any)=>e.ref)).toEqual([`task ${source}`]);
   expect(times(a.instructions,ask(source!))).toBe(1);
   await w[via]();
   await w.quiet();
  }finally{await w.h.stop()}
 });

test('notes go out after the commit, the lead\'s own before the findings; a write that fails sends and keeps nothing',async()=>{
 const w=await world(1);
 try{
  const {id,sources:[source]}=await w.running(),store=w.h.hub.store,was=w.state(id);
  await expect(w.h.hub.items.give(repo,4,'review',undefined,{origin:'operator',handoff:open=>store.write(()=>{open();throw Error('undone')})})).rejects.toThrow('undone');
  expect(w.state(id)).toBe(was);
  await w.quiet();
  // An event is heard at once only when no write is open.
  const committed:boolean[]=[];
  w.h.hub.rooms.onDeliver(()=>{
   let heard=false;
   const off=store.listen(e=>{heard||=e.type==='test.probe'});
   store.write(emit=>emit('test.probe','x',{}));off();
   committed.push(heard);
   return true;
  });
  expect((await w.give({instructions:'Look at the lexer.'})).instructions).toEqual({task:String(id),delivered:true});
  const got=[await w.note(),await w.note(),await w.note()];
  expect(got[0]).toBe('Instructions for this task:\n\nLook at the lexer.');
  expect(got[1]).toStartWith(`Related work for this task:\n\n## Related work`);
  expect(got[1]).toContain(`### task ${source}: `);
  expect(got[2]).toStartWith('Added to the instructions for this task:\n\n## Findings of a role that no longer exists');
  expect(committed).toEqual([true,true,true]);
  await w.quiet();
 }finally{await w.h.stop()}
});

test('instructions with no room for the request: the note and the context ask instead, once; the review counts as asked only by what it says',async()=>{
 const w=await world(2);
 try{
  const text='x'.repeat(16_000),{id,sources}=await w.running({instructions:text});
  await w.give();
  const said=await w.note();
  expect(said).toStartWith('Related work for this task:\n\n## Findings of a role that no longer exists');
  for(const s of sources){expect(said).toContain(`${ask(s)} — why`);expect(said).toContain(`### task ${s}: `)}
  expect(w.row(id).instructions).toBe(text);
  for(const e of JSON.parse(w.row(id).context))expect(e.note).toContain(`DISPOSITION: ${e.ref.slice(5)} `);
  const was=w.row(id);
  await w.give();await Promise.all([w.give(),w.byBoard(),w.give()]);
  expect(w.row(id)).toEqual(was);
  await w.quiet();
  // It answers one and says nothing of the other, which another review is then opened for.
  await w.finish(id,`DISPOSITION: ${sources[0]} addressed — the key has it.\nRAN: bun test\nVERDICT: approve`);
  expect((await w.h.hub.prs.get(repo,4,true)).carried).toEqual([{task:String(sources[1]),role:'audit-1',to:'review',where:A.slice(0,10)}]);
  const next=await w.give();
  expect(next).toMatchObject({opened:true});
  expect(w.refs(Number(next.task))).toEqual([`task ${sources[1]}`]);
  expect(w.row(Number(next.task)).instructions).toContain(ask(sources[1]!));
 }finally{await w.h.stop()}
});

test('the connection of the reviewing node goes: the attempt that replaces it has the findings in its assignment, also those given in between',async()=>{
 const w=await world(1);
 try{
  const {id,sources:[first]}=await w.running();
  await w.give();
  await w.node.close();
  while(w.row(id).state!=='open')await Bun.sleep(5);
  const second=Number(w.h.db.insert('task',{repo,kind:'pr',number:4,ref:A,base:'main',role:'design-review',title:'A streaming API',state:'done',output:'Wrong layer.\nVERDICT: changes',verdict:'changes',created_at:1,ended_at:9}).id);
  await w.give();
  const other=await w.h.connect(w.h.pairNode({login:'other',id:502}));
  await other.request('ready',{agents:1,projects:'all',context:true,drafts:true});
  const a=await other.next('task.assign');
  expect([a.task,a.attempt]).toEqual([String(id),2]);
  expect(a.context.map((e:any)=>e.ref).sort()).toEqual([`task ${first}`,`task ${second}`].sort());
  for(const s of [first!,second])expect(times(a.instructions,ask(s))).toBe(1);
  await w.give();await Bun.sleep(30);
  expect(other.seen('room.message')).toEqual([]);
 }finally{await w.h.stop()}
});

test('a source the lead had attached without the request asks for its disposition when only the context can',async()=>{
 const w=await world(1);
 try{
  const {id,sources:[source]}=await w.running({instructions:'x'.repeat(16_300)});
  await w.h.tool(w.op,'task_instruct',{task:String(id),context:[{task:source}]});
  expect(await w.note()).not.toContain('DISPOSITION');
  // The request alone: the evidence was in the lead's note.
  await w.give();
  const said=await w.note();
  expect(times(said,ask(source!))).toBe(1);
  expect(said).not.toContain(`### task ${source}: `);
  expect(said).toEndWith(`Still with this task, given before: task ${source}.`);
  expect(w.refs(id)).toEqual([`task ${source}`]);
  expect(JSON.parse(w.row(id).context)[0].note).toContain(ask(source!));
  await w.give();
  await w.quiet();
 }finally{await w.h.stop()}
});

test('a context note too long for a node leaves out whole entries and says which, first; the task keeps them all',async()=>{
 const w=await world(9,'The bound is off by one. '.repeat(100));
 try{
  const {id,sources}=await w.running({context:1}),message=w.refs(id)[0]!;
  await w.give();
  const context=await w.note(),request=await w.note();
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(limit);
  const shown=sources.filter(s=>context.includes(`### task ${s}: `)),left=sources.filter(s=>!shown.includes(s));
  expect(shown.length).toBeGreaterThan(4);
  expect(left.length).toBeGreaterThan(0);
  const notice=context.slice(0,context.indexOf('## Related work'));
  expect(notice).toContain('Left out of this note for lack of room: ');
  for(const s of left)expect(notice).toContain(`task ${s} (audit-${sources.indexOf(s)}: ask @lead for its report)`);
  for(const s of shown)expect(notice).not.toContain(`task ${s} `);
  // What the lead had given is not sent again.
  expect(context).not.toContain('Decision 0.');
  for(const s of sources)expect(times(request,`${ask(s)} — why`)).toBe(1);
  expect(w.refs(id)).toEqual([...sources.map(s=>`task ${s}`),message]);
  await w.give();
  await w.quiet();
 }finally{await w.h.stop()}
});

test('a full context: the request says which findings are not attached and who has them',async()=>{
 const w=await world(2);
 try{
  const {id,sources}=await w.running({context:9});
  await w.give();
  expect(await w.note()).toContain(`### task ${sources[0]}: `);
  const request=await w.note();
  expect(request).toContain(`Not attached, for lack of room: task ${sources[1]} (audit-1: ask @lead for its report).\n`);
  for(const s of sources)expect(request).toContain(ask(s));
  expect(w.refs(id)).toHaveLength(10);
  await w.give();
  await w.quiet();
 }finally{await w.h.stop()}
});

// Ten entries are the most a task takes: a source task the lead selected is one of them, not one more (#317).
for(const at of ['new','running'] as const)for(const n of [1,2]){
 const start=async(w:Awaited<ReturnType<typeof world>>)=>{
  if(at==='running')return w.running();
  await w.ready();
  const sources=w.retire(n);
  // The hub knows the head before the give, so that a refused one has nothing to learn from GitHub.
  await w.h.webhook('pull_request',w.gh.payload('opened',repo,4));
  return {id:null,sources};
 };
 const others=(w:Awaited<ReturnType<typeof world>>,k:number)=>Array.from({length:k},(_,i)=>({message:w.post(`Decision ${i}.`)}));

 test(`ten entries with ${n===1?'the source task':'both source tasks'} among them fit a ${at} review: the lead's notes stay, each disposition is asked for once`,async()=>{
  const w=await world(n);
  try{
   const {id:had,sources}=await start(w),rest=others(w,10-n);
   const context=[rest[0]!,...sources.map(s=>({task:s,note:`Check the locale of ${s} first.`})),...rest.slice(1)];
   const given=await w.give({context}),id=Number(given.task);
   expect(given.opened).toBe(at==='new');
   if(had!==null)expect(id).toBe(had);
   let heard:string;
   if(at==='new'){
    const a=await w.node.next('task.assign');
    expect(a.task).toBe(String(id));
    expect(a.context).toEqual(JSON.parse(w.row(id).context));
    heard=a.instructions+JSON.stringify(a.context);
   }else{
    const said=[await w.note(),await w.note()];
    for(const s of sources)expect(times(said[0]!,`### task ${s}: `)).toBe(1);
    heard=said.join('\n');
   }
   await w.quiet();
   expect(w.refs(id)).toEqual(context.map(e=>'task' in e?`task ${e.task}`:`message ${e.message} in #lobby`));
   for(const s of sources){
    expect(JSON.parse(w.row(id).context).find((e:any)=>e.ref===`task ${s}`).note).toBe(`Check the locale of ${s} first.`);
    expect(times(w.row(id).instructions,ask(s))).toBe(1);
    expect(times(heard,ask(s))).toBe(1);
   }
   const was=w.record(id);
   await w.give({context});await w.give({context});await w.give();
   expect(w.record(id)).toBe(was);
   expect(w.h.db.count('task',{repo,number:4,role:'review'})).toBe(1);
   await w.quiet();
  }finally{await w.h.stop()}
 });

 test(`an eleventh entry is refused for a ${at} review, naming the source task${n===1?'':' that is not selected, not the one that is'}: nothing is stored or sent`,async()=>{
  const w=await world(n);
  try{
   const {id,sources}=await start(w),missing=sources.at(-1)!,context=[...sources.slice(0,-1).map(s=>({task:s})),...others(w,11-n)];
   expect(context).toHaveLength(10);
   const stored=()=>JSON.stringify([w.h.db.find('task',{},{order:'id'}),w.h.db.num('(max (at $event \'seq))')]),was=stored();
   const refused=await w.give({context,instructions:'Look at the lexer.',priority:7,why:'Its findings.',requires:['bun']}).then(()=>'',(e:Error)=>e.message);
   expect(refused).toContain(`is given task ${missing} (carried findings) as context; with yours that is more than 10 entries: give at most 9`);
   expect(stored()).toBe(was);
   if(id===null)expect(w.h.db.count('task',{repo,number:4,role:'review'})).toBe(0);
   for(const t of ['pending_instructions','pending_priority','pending_why','pending_requires'])expect(w.h.db.count(t)).toBe(0);
   await w.quiet();
   expect(w.node.seen('task.assign')).toEqual([]);
  }finally{await w.h.stop()}
 });
}

test('neither the context nor the instructions have room: the give is refused, says what to shorten, and stores nothing; then it works',async()=>{
 const w=await world(1);
 try{
  const {id,sources:[source]}=await w.running({instructions:'x'.repeat(16_000),context:10}),was=w.state(id);
  const refused=await w.give({priority:7}).then(()=>'',(e:Error)=>e.message);
  expect(refused).toStartWith(`Nothing was changed: task ${id} has no room for the findings carried to it (task ${source}).`);
  const over=Number(/Shorten its instructions by (\d+) bytes, or its context to 9 entries, with task_instruct, then give it again/.exec(refused)![1]);
  await expect(w.byBoard()).rejects.toThrow(`Shorten its instructions by ${over} bytes`);
  expect(w.state(id)).toBe(was);
  await w.quiet();
  // As many bytes as it says is enough.
  await w.h.tool(w.op,'task_instruct',{task:String(id),instructions:'x'.repeat(16_000-over)});
  await w.note();
  await w.give();
  expect(await w.note()).toContain(`${ask(source!)} — why`);
  expect(Buffer.byteLength(w.row(id).instructions)).toBe(limit);
 }finally{await w.h.stop()}
});

test('a rule whose instructions leave no room for the request opens its review, assigned with the evidence and the request in its context',async()=>{
 const w=await world(0);
 try{
  const text='x'.repeat(limit),C='c'.repeat(40);
  await w.h.tool(w.op,'rule_define',{name:'heads',on:'pull_request.synchronize',roles:[{role:'review',instructions:text}]});
  const [source]=w.retire(1);
  await w.ready();
  w.gh.items.get(repo)!.find(i=>i.number===4)!.pr!.head=C;
  expect((await w.h.webhook('pull_request',w.gh.payload('synchronize',repo,4))).status).toBeLessThan(300);
  const a=await w.node.next('task.assign');
  expect([a.role.name,a.ref,a.instructions===text]).toEqual(['review',C,true]);
  expect(a.context.map((e:any)=>e.ref)).toEqual([`task ${source}`]);
  expect(a.context[0].note).toContain(ask(source!));
  await w.quiet();
 }finally{await w.h.stop()}
});

// The same item_give again (a retry), one after another and at once: nothing is stored or sent. Then one with a change.
for(const room of ['the instructions','the context'] as const)for(const fields of ['instructions','context','both'] as const)
 test(`the same give again, with ${fields==='both'?'instructions and context':fields}, says nothing more; a change sends only itself (the request is in ${room})`,async()=>{
  const w=await world(1);
  try{
   const full=room==='the context',fill=full?'x'.repeat(16_000):'';
   const {id,sources:[source]}=await w.running(full&&fields==='context'?{instructions:fill}:{}),[one,two]=[w.post('Decision one.'),w.post('Decision two.')];
   const args=(text:string,message:number)=>({why:'Its findings.',...fields!=='context'?{instructions:text+fill}:{},...fields!=='instructions'?{context:[{message}]}:{}});
   const first=args('Look at the lexer.',one),given=Number(fields!=='context')+Number(fields!=='instructions');
   // At once from the start: one of them is the give, the others repeat it.
   await Promise.all([w.give(first),w.give(first),w.give(first)]);
   const got:string[]=[];
   for(let i=0;i<given+(full?1:2);i++)got.push(await w.note());
   expect(times(got.join('\n'),`### task ${source}: `)).toBe(1);
   expect(times(got.join('\n'),`${ask(source!)} — why`)).toBe(1);
   const was=w.record(id);
   for(let i=0;i<3;i++)await w.give(first);
   await Promise.all([w.give(first),w.byBoard(),w.give(first),w.give()]);
   expect(w.record(id)).toBe(was);
   await w.quiet();

   // Changed: a note for each field that is, with what the agent has of the hub's in it or named, and no evidence again.
   const second=args('Look at the parser.',two);
   await w.give(second);
   if(fields!=='context'){
    const said=await w.note();
    expect(said).toStartWith('The instructions for this task were replaced. They are now:\n\nLook at the parser.');
    expect(times(said,`${ask(source!)} — why`)).toBe(full?0:1);
   }
   if(fields!=='instructions'){
    const said=await w.note();
    expect(said).toContain('> Decision two.');
    expect(said).toEndWith(`\n\nStill with this task, given before: task ${source}.`);
    expect(said).not.toContain('The key ignores the locale.');
   }
   await w.quiet();
   expect(w.refs(id).filter(r=>r===`task ${source}`)).toHaveLength(1);
   expect(w.row(id).instructions?.includes(ask(source!))??false).toBe(!full);
   const then=w.record(id);
   await w.give(second);await Promise.all([w.give(second),w.give(second)]);
   expect(w.record(id)).toBe(then);
   await w.quiet();

   // A finding that is new comes alone: its evidence and its request, not the first one's.
   const more=Number(w.h.db.insert('task',{repo,kind:'pr',number:4,ref:A,base:'main',role:'design-review',title:'A streaming API',state:'done',output:'Wrong layer.\nVERDICT: changes',verdict:'changes',created_at:1,ended_at:9}).id);
   await w.give(second);
   const added=(full?[await w.note()]:[await w.note(),await w.note()]).join('\n');
   expect([times(added,`### task ${more}: `),times(added,`${ask(more)} — why`)]).toEqual([1,1]);
   expect([times(added,`### task ${source}: `),times(added,`${ask(source!)} — why`)]).toEqual([0,0]);
   await w.give(second);
   await w.quiet();

   // The attempt that takes over has all of it, once.
   const a=await w.takeover(id);
   expect(a.context.map((e:any)=>e.ref).sort()).toEqual([`task ${source}`,`task ${more}`,...fields!=='instructions'?[`message ${two} in #lobby`]:[]].sort());
   for(const s of [source!,more])expect(times(full?a.context.map((e:any)=>e.note).join('\n'):a.instructions,ask(s))).toBe(1);
  }finally{await w.h.stop()}
 });

for(const at of ['a pending review','a review at work'] as const)
 test(`16,000 bytes of instructions: ${at} keeps the lead's note on a source task, with the request after it, through a new attempt`,async()=>{
  const w=await world(1),note='EXPLICIT: only the parser half matters',text='x'.repeat(16_000);
  try{
   let id:number,source=0;
   const args=()=>({instructions:text,context:[{task:source,note}]});
   if(at==='a review at work'){
    const r=await w.running();id=r.id;source=r.sources[0]!;
    await w.give(args());
    expect(await w.note()).toBe(`Instructions for this task:\n\n${text}`);
    expect(await w.note()).toContain(`Why it matters: ${note}`);
    // The evidence was the lead's own: the hub adds the request.
    const said=await w.note();
    expect(said).toContain(`${ask(source)} — why`);
    expect(said).not.toContain(`### task ${source}: `);
   }else{
    source=w.retire(1)[0]!;
    id=Number((await w.give(args())).task);
    await w.give(args());
    await w.ready();
    await w.node.next('task.assign');
   }
   const was=w.record(id);
   await w.give(args());await Promise.all([w.give(args()),w.give(args())]);
   expect(w.record(id)).toBe(was);
   await w.quiet();
   const a=await w.takeover(id);
   expect([a.task,a.attempt,a.instructions===text]).toEqual([String(id),2,true]);
   expect(a.context).toHaveLength(1);
   expect(a.context[0]).toMatchObject({ref:`task ${source}`,note:`${note}\nDispose of it: ${ask(source)}`});
   // What the lead chose is on the record as the lead gave it; what the hub added is not a selection.
   const events=w.h.db.find('event',{type:'task.context',subject:String(id)},{order:'seq',cols:['data']}).map((e:any)=>JSON.parse(e.data));
   expect(events.map(e=>[e.selected,e.context[0].note])).toEqual([[true,note],[false,a.context[0].note]]);
   // With room again the request moves to the instructions, and the lead's note is as given.
   await w.give({...args(),instructions:'Short.'});
   expect(times(w.row(id).instructions,ask(source))).toBe(1);
   expect(JSON.parse(w.row(id).context)[0].note).toBe(note);
  }finally{await w.h.stop()}
 });

for(const at of ['a new review','a review at work'] as const)
 test(`${at}: no room for the request in the instructions nor after the lead's note refuses the give whole; as much shorter as it says is enough`,async()=>{
  const w=await world(1);
  try{
   const id=at==='a review at work'?(await w.running()).id:null,source=id===null?w.retire(1)[0]!:Number(w.h.db.get<{id:number}>('task',{role:'audit-0'})!.id);
   const args=(bytes:number,note:number)=>({priority:7,instructions:'x'.repeat(bytes),context:[{task:source,note:'n'.repeat(note)}]});
   const tasks=()=>w.h.db.count('task',{}),before=tasks(),was=id===null?'':w.state(id);
   const said=await w.give(args(16_000,490)).then(()=>'',(e:Error)=>e.message);
   expect(said).toStartWith('Nothing was changed: ');
   const [over,most]=/Shorten the instructions by (\d+) bytes, or the note on task \d+ to (\d+) characters, then give it again$/.exec(said)!.slice(1).map(Number) as [number,number];
   if(id===null)expect([tasks(),w.h.db.count('pending_instructions',{})]).toEqual([before,0]);
   else{expect(w.state(id)).toBe(was);await w.quiet()}
   await expect(w.give(args(16_000,most+1))).rejects.toThrow('Nothing was changed');
   const ok=Number((await w.give(args(16_000,most))).task);
   expect(JSON.parse(w.row(ok).context)[0].note).toBe(`${'n'.repeat(most)}\nDispose of it: ${ask(source)}`);
   expect(JSON.parse(w.row(ok).context)[0].note.length).toBe(500);
   await w.give(args(16_000-over,490));
   expect(Buffer.byteLength(w.row(ok).instructions)).toBe(limit);
   expect(JSON.parse(w.row(ok).context)[0].note).toBe('n'.repeat(490));
  }finally{await w.h.stop()}
 });

test('a replacement with the request that is too long for one note is two: what is given, then the request',async()=>{
 const w=await world(1);
 try{
  const {id,sources:[source]}=await w.running();
  await w.give({instructions:'Look at the lexer.'});
  for(let i=0;i<3;i++)await w.note();
  // The task holds both to the byte; the note would have a heading too.
  const text='x'.repeat(limit-(Buffer.byteLength(w.row(id).instructions)-'Look at the lexer.'.length));
  await w.give({instructions:text});
  expect(await w.note()).toBe(`The instructions for this task were replaced. They are now:\n\n${text}`);
  expect(await w.note()).toContain(`${ask(source!)} — why`);
  expect(Buffer.byteLength(w.row(id).instructions)).toBe(limit);
  await w.give({instructions:text});
  await w.quiet();
 }finally{await w.h.stop()}
});

test('a context the lead fills after the findings were handed over: the next attempt is told who has the reports; with room again they are back',async()=>{
 const w=await world(1);
 try{
  const {id,sources:[source]}=await w.running(),report=`Not attached, for lack of room: task ${source} (audit-0: ask @lead for its report)`;
  await w.give({instructions:'Look at the lexer.'});
  for(let i=0;i<3;i++)await w.note();
  const others=Array.from({length:10},(_,i)=>({message:w.post(`Decision ${i}.`)}));
  await w.h.tool(w.op,'task_instruct',{task:String(id),context:others});await w.note();
  // Its agent has both; what is stored changes for who comes next.
  await w.give();
  await w.quiet();
  expect(w.row(id).instructions).toStartWith('Look at the lexer.\n\n## Findings');
  expect(w.row(id).instructions).toContain(report);
  expect(times(w.row(id).instructions,ask(source!))).toBe(1);
  const was=w.record(id);
  await w.give();await w.give({instructions:'Look at the lexer.'});
  expect(w.record(id)).toBe(was);
  await w.h.tool(w.op,'task_instruct',{task:String(id),context:others.slice(1)});await w.note();
  await w.give();
  expect(await w.note()).toContain(`### task ${source}: `);
  await w.quiet();
  expect(w.row(id).instructions).not.toContain('Not attached');
  expect(times(w.row(id).instructions,ask(source!))).toBe(1);
 }finally{await w.h.stop()}
});

test('a source task the lead attached: marked stale since, the same give is silent; with another report, it is sent',async()=>{
 const w=await world(1);
 try{
  const {id,sources:[source]}=await w.running(),args={context:[{task:source,note:'The key.'}]};
  w.h.db.update('task',{id:source!},{stale_at:null});
  await w.give(args);
  expect(await w.note()).toContain('staleness not flagged');
  await w.note();
  const was=w.record(id);
  w.h.db.update('task',{id:source!},{stale_at:9});
  await w.give(args);
  expect(w.record(id)).toBe(was);
  await w.quiet();
  w.h.db.update('task',{id:source!},{output:'The key ignores the time zone.\nVERDICT: changes'});
  await w.give(args);
  expect(await w.note()).toContain('> The key ignores the time zone.');
  await w.quiet();
 }finally{await w.h.stop()}
});

test('findings left out of a note, with no report in the room, are the lead\'s to give, and the attempt that takes over has them all',async()=>{
 const w=await world(9,'The bound is off by one. '.repeat(100));
 try{
  const {id,sources}=await w.running();
  await w.give();
  const said=await w.note();await w.note();
  const left=sources.filter(s=>!said.includes(`### task ${s}: `));
  expect(left.length).toBeGreaterThan(0);
  for(const s of left)expect(said).toContain(`task ${s} (audit-${sources.indexOf(s)}: ask @lead for its report)`);
  const a=await w.takeover(id);
  expect(a.context.map((e:any)=>e.ref)).toEqual(sources.map(s=>`task ${s}`));
  for(const s of sources)expect(times(a.instructions,ask(s))).toBe(1);
 }finally{await w.h.stop()}
});

test('a writer given the same again, with nothing carried: silent, and what the lead selects is recorded even when a rule had given just that',async()=>{
 const w=await world(0);
 try{
  w.gh.items.get(repo)!.push({number:3,title:'Parser hangs',labels:[],user:{id:42,login:'maintainer'}});
  await w.ready();
  const message=w.post('Keep the format.'),args={repo,number:3,role:'fix',why:'Go on.',scope:'partial',instructions:'Bound the input.',context:[{message}]};
  const id=Number((await w.h.tool(w.op,'item_give',args)).task),was=w.record(id);
  await w.node.next('task.assign');
  await w.h.tool(w.op,'item_give',args);await Promise.all([1,2,3].map(()=>w.h.tool(w.op,'item_give',args)));
  expect(w.record(id)).toBe(was);
  await w.quiet();
  // The same content from a rule is no selection, nor a brief of the lead's: a give of it is recorded once, unsaid.
  const rule={token:'rule heads',scope:'lead'},entries=JSON.parse(w.row(id).context);
  w.h.hub.coord.instruct(id,'By rule.',{by:rule,note:null});
  w.h.hub.coord.setContext(id,[{...entries[0],note:'by rule'}],undefined,rule,false,null);
  const same={...args,instructions:'By rule.',context:[{message,note:'by rule'}]};
  await w.h.tool(w.op,'item_give',same);
  const last=(type:string)=>JSON.parse(w.h.db.find<{data:string}>('event',{type,subject:String(id)},{order:'seq',cols:['data']}).at(-1)!.data);
  expect(last('task.instructed')).toMatchObject({instructions:'By rule.',by:{token:'chief'}});
  expect(last('task.context')).toMatchObject({selected:true,context:[{note:'by rule'}]});
  const then=w.record(id);
  await w.h.tool(w.op,'item_give',same);
  expect(w.record(id)).toBe(then);
  await w.quiet();
 }finally{await w.h.stop()}
});

// What a text says of each report it does not carry: the read that returns it, or null for the lead.
const pointers=(text:string)=>new Map([...text.matchAll(/task (\d+) \([\w-]+: (?:read its report with room_read (\{[^}]*\})|ask @lead for its report)\)/g)]
 .map(m=>[Number(m[1]),m[2]?JSON.parse(m[2].replace(/(\w+): /g,'"$1": ')) as {room:string,since:number,limit:number}:null]));
// Issue 6 with a draft published as a pull request, both with their rooms. Roles gone since asked for changes on one of the
// two (on), each with its report posted by the hub, the first before 250 other messages; a review is at work on the other or
// the same (of), with its own token.
async function drafted(on:'issue'|'pull',of:'issue'|'pull',sources:number){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss']});
 await h.hub.start();
 const op=h.token('chief'),give=(number:number,role:string,a:Record<string,unknown>={})=>h.tool(op,'item_give',{repo,number,role,why:'Go on.',...a});
 const agent=async(login:string,id:number)=>{const c=await h.connect(h.pairNode({login,id}));await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});return c};
 const finish=async(c:Awaited<ReturnType<typeof agent>>,output:string,patch='')=>{
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
  await h.hub.publish.idle();
  return Number(a.task);
 };
 const writer=await agent('alice',7);
 await giveItem(h,repo,6,'fix');
 await finish(writer,'Bounded.','diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n');
 await writer.close();
 const node=await agent('carol',9),ids:number[]=[];
 const report=(i:number)=>`Report ${i}. ${'The bound is off by one. '.repeat(100)}\nVERDICT: changes`;
 const audit=async(number:number)=>{
  for(let i=0;i<sources;i++){
   h.hub.coord.defineRole(`audit-${i}`,'Audit it.');
   await give(number,`audit-${i}`);
   ids.push(await finish(node,report(i)));
   if(!i)h.hub.store.write(emit=>{for(let n=0;n<250;n++)emit('room.message',`#${repo}/${number}`,{from:{kind:'brain',name:'hub'},kind:'note',text:`Note ${n}.`,mentions:[]},false)});
  }
 };
 if(on==='issue')await audit(6);
 await give(6,'review');
 const early=await finish(node,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve');
 expect(await h.tool(op,'draft_publish',{repo,number:6,why:'Ready.'})).toMatchObject({published:true});
 const pull=gh.pulls[0]!,number=pull.number;
 gh.items.get(repo)!.push({number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(`${repo} ${pull.head}`)!,headRef:pull.head,mergeableState:'clean'}});
 await h.webhook('pull_request',gh.payload('opened',repo,number));
 if(on==='pull')await audit(number);
 const at=of==='pull'?number:6;
 // The review at work, with context entries of the lead's.
 const review=async(entries=0)=>{
  if(of==='issue')h.hub.coord.reopen(early);else await give(at,'review');
  const a=await node.next('task.assign');
  expect([a.role.name,a.number]).toEqual(['review',at]);
  if(entries){
   const context=Array.from({length:entries},(_,i)=>({message:h.hub.rooms.post({kind:'lead',name:'chief',key:'t:chief'},'#lobby',`Decision ${i}.`).seq}));
   await h.tool(op,'task_instruct',{task:a.task,context});await node.next('room.message');
  }
  for(let i=0;i<sources;i++)h.hub.coord.removeRole(`audit-${i}`);
  return a;
 };
 const read=(token:string,a:Record<string,unknown>)=>h.tool(token,'room_read',a) as Promise<{seq:number,text:string,task?:number}[]>;
 const note=async()=>(await node.next('room.message')).text as string;
 const rooms={issue:`#${repo}/6`,pull:`#${repo}/${number}`};
 return {h,ids,node,report,review,read,note,on:rooms[on],of:rooms[of],give:()=>give(at,'review'),row:(id:string)=>h.db.get<Record<string,any>>('task',{id:Number(id)})!};
}
type Drafted=Awaited<ReturnType<typeof drafted>>;
// Each report left out is read as the text says, by the reviewer itself, or is the lead's to give.
async function follow(w:Drafted,token:string,text:string,left:number[],readable:boolean){
 expect(left.length).toBeGreaterThan(0);
 const said=pointers(text);
 expect([...said.keys()].sort()).toEqual([...left].sort());
 for(const [id,at] of said){
  if(!readable){expect(at).toBeNull();continue}
  expect(at).toMatchObject({room:w.of,limit:1});
  const got=await w.read(token,at!);
  expect(got).toHaveLength(1);
  expect(got[0]).toMatchObject({seq:at!.since+1,task:id});
  expect(got[0]!.text).toStartWith(w.report(w.ids.indexOf(id)));
 }
 if(!readable)expect(text).not.toContain('room_read');
}

for(const [on,of] of [['pull','pull'],['issue','issue'],['issue','pull'],['pull','issue']] as const){
 const readable=on===of,what=`a review of the ${of==='pull'?'pull request':'issue'}, findings on the ${on==='pull'?'pull request':'issue'}`;
 test(`${what}: a report left out of the note is ${readable?'read by that reviewer with the call it gives, past 250 other messages':'in a room it may not read, so the lead is named'}`,async()=>{
  const w=await drafted(on,of,10);
  try{
   const a=await w.review(),token=a.mcp.token as string;
   await w.give();
   const said=await w.note();
   expect(Buffer.byteLength(said)).toBeLessThanOrEqual(limit);
   await follow(w,token,said,w.ids.filter(id=>!said.includes(`### task ${id}: `)),readable);
   for(const id of w.ids)expect(times(w.row(a.task).instructions,ask(id))).toBe(1);
   // Who may read what is as it was, and a plain read stops before those reports.
   if(readable)expect((await w.read(token,{room:w.on,notes:true})).some(m=>m.text.startsWith('Report 9.'))).toBe(false);
   else await expect(w.read(token,{room:w.on})).rejects.toThrow('Not allowed in this room');
  }finally{await w.h.stop()}
 },30000);
 test(`${what}: a full context, and the instructions ${readable?'give that call':'name the lead'}, also for the next attempt`,async()=>{
  const w=await drafted(on,of,2);
  try{
   const a=await w.review(9);
   await w.give();
   await w.note();
   const request=await w.note(),stored=w.row(a.task).instructions as string,left=w.ids.slice(1);
   await follow(w,a.mcp.token,request,left,readable);
   expect(stored).toEndWith(request.slice(request.indexOf('## Findings')));
   await w.give();
   expect(w.row(a.task).instructions).toBe(stored);
   await Bun.sleep(30);
   expect(w.node.seen('room.message')).toEqual([]);
   await w.node.close();
   while(w.row(a.task).state!=='open')await Bun.sleep(5);
   const other=await w.h.connect(w.h.pairNode({login:'dave',id:10}));
   await other.request('ready',{agents:1,projects:'all',context:true,drafts:true});
   const next=await other.next('task.assign');
   expect([next.task,next.attempt]).toEqual([a.task,a.attempt+1]);
   await follow(w,next.mcp.token,next.instructions,left,readable);
  }finally{await w.h.stop()}
 },30000);
}

test('a report that is not the source\'s last, or not a report, is not pointed at: the lead is',async()=>{
 const w=await drafted('pull','pull',3);
 try{
  const a=await w.review(10),[one,two,three]=w.ids as [number,number,number];
  // The first finished again, its new report not posted yet; the second's was never posted, only something said of it.
  w.h.db.update('task',{id:one},{attempts:2});
  const seq=(await w.read(a.mcp.token,{room:w.on,limit:1000})).find(m=>m.text.startsWith('Report 1.'))!.seq;
  w.h.db.delete('message',{seq});
  w.h.hub.store.write(emit=>emit('room.message',w.on,{from:{kind:'brain',name:'hub'},kind:'note',text:'Report 1. is late.',mentions:[],task:two},false));
  await w.give();
  const said=pointers(await w.note());
  expect([said.get(one),said.get(two)]).toEqual([null,null]);
  expect((await w.read(a.mcp.token,said.get(three)!)).map(m=>m.task)).toEqual([three]);
 }finally{await w.h.stop()}
},30000);

test('instructions one byte too long for the request with its pointers refuse the give and say so; one byte less holds them all, to the limit',async()=>{
 const w=await drafted('pull','pull',10);
 try{
  const a=await w.review(10),op=w.h.token('second'),fill=(n:number)=>w.h.tool(op,'task_instruct',{task:a.task,instructions:'x'.repeat(n)}).then(w.note);
  await fill(16_000);
  const said=await w.give().then(()=>'',(e:Error)=>e.message),over=Number(/Shorten its instructions by (\d+) bytes/.exec(said)![1]);
  await fill(16_000-over+1);
  await expect(w.give()).rejects.toThrow('Shorten its instructions by 1 bytes');
  await fill(16_000-over);
  await w.give();
  const request=await w.note(),stored=w.row(a.task).instructions as string;
  expect(Buffer.byteLength(stored)).toBe(limit);
  for(const text of [request,stored])await follow(w,a.mcp.token,text,w.ids,true);
  await w.give();
  expect(w.row(a.task).instructions).toBe(stored);
 }finally{await w.h.stop()}
},30000);
