import {test,expect} from 'bun:test';
import {codes,limits} from '../shared/bus';
import {startHub,type StartedHub} from './testing';
import {createToken} from './tokens';

const open=(h:StartedHub,o:{repo?:string,number?:number,role?:string,authorId?:number|null,kind?:'pr'|'issue',ref?:string}={})=>
 h.hub.coord.open({repo:o.repo??'octo/project',kind:o.kind??'pr',number:o.number??1,ref:o.ref??'a'.repeat(40),base:'main',role:o.role??'review',title:'Fix the loop',authorId:o.authorId??42}).id;
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));

test('nodes authenticate with their paired key; bad signatures and strangers are refused',async()=>{
 const h=await startHub();
 try{
  const n=h.pairNode({login:'alice',id:7});
  const good=await h.connect(n);
  expect(h.hub.bus.connected()).toEqual([n.pin]);
  await good.close();
  // A signature over another nonce.
  const c=await h.connect();
  await expect(c.request('auth',{device:n.publicKey,signature:n.sign('not-the-nonce')})).rejects.toMatchObject({code:codes.denied});
  expect((await c.closed).code).toBe(4001);
  // Pin as device id works too; an unpaired key does not.
  const byPin=await h.connect();
  expect(await byPin.request('auth',{device:n.pin,signature:n.sign((await byPin.hello).nonce)})).toEqual({kind:'node',node:n.pin,login:'alice'});
  const stranger=await h.connect();
  await expect(stranger.request('auth',{device:'A'.repeat(60),signature:'x'.repeat(88)})).rejects.toMatchObject({code:codes.denied});
  await byPin.close();
 }finally{await h.stop()}
});

test('tokens authenticate operators; anonymous clients see only public events and may not act',async()=>{
 const h=await startHub();
 try{
  const anon=await h.connect();
  await expect(anon.request('ready',{agents:1,projects:'all'})).rejects.toMatchObject({code:codes.denied});
  await expect(anon.request('subscribe',{topics:['nodes']})).rejects.toMatchObject({code:codes.denied});
  await expect(anon.request('room.post',{room:'#lobby',text:'hi'})).rejects.toMatchObject({code:codes.denied});
  expect(await anon.request('subscribe',{topics:['public'],since:0})).toMatchObject({more:false});
  const replayed=anon.seen('event');
  expect(replayed.length).toBeGreaterThan(0);
  expect(replayed.every((e:any)=>['room.created'].includes(e.type))).toBe(true);   // role.defined and hub.migrated are private
  const op=await h.connect(h.token('brain'));
  expect(await op.request('subscribe',{topics:['all'],since:0})).toMatchObject({more:false});
  expect(op.seen('event').some((e:any)=>e.type==='role.defined')).toBe(true);
  // Live: a task opens; anonymous sees the public event, the operator also sees the private assignment.
  const n=h.pairNode();const node=await h.connect(n);
  await expect(anon.request('node.ping',{})).rejects.toMatchObject({code:codes.denied});
  await expect(node.request('node.ping',{extra:true})).rejects.toMatchObject({code:codes.params});
  expect(await node.request('node.ping',{})).toEqual({ok:true});
  await node.request('ready',{agents:1,projects:'all'});
  const id=open(h);
  const assign=await node.next('task.assign');
  expect(assign).toMatchObject({task:String(id),attempt:1,role:{name:'review'},repo:'octo/project',kind:'pr',number:1,journal:[],patch:''});
  expect(assign.mcp).toEqual({url:'https://hub.test/mcp',token:expect.stringMatching(/^kta_/)});
  const seenBy=async(c:typeof anon,type:string)=>{for(;;){const e=await c.next('event');if(e.type===type)return e}};
  expect((await seenBy(anon,'task.opened')).subject).toBe(String(id));
  expect((await seenBy(op,'task.assigned')).data).toMatchObject({attempt:1,node:n.pin});
  expect(anon.seen('event').some((e:any)=>e.type==='task.assigned'||e.type==='node.ready')).toBe(false);
  const bad=await h.connect();
  await expect(bad.request('auth',{token:'kht_'+'a'.repeat(43)})).rejects.toMatchObject({code:codes.denied});
  // Snapshot for a first render.
  expect(await anon.request('snapshot',{})).toMatchObject({tasks:[expect.objectContaining({id,state:'assigned'})],roles:[{name:'fix',version:1},{name:'review',version:1}]});
 }finally{await h.stop()}
});

test('per-socket limits: oversized frames and floods close the socket',async()=>{
 const h=await startHub();
 try{
  const big=await h.connect();
  big.ws.send('x'.repeat(limits.frame+10));
  expect((await big.closed).code).not.toBe(1000);
  const flood=await h.connect();
  for(let i=0;i<130;i++)flood.notify('snapshot',{});
  expect((await flood.closed).code).toBe(1008);
 }finally{await h.stop()}
});

test('assignment respects capacity, chosen projects and never gives authors their own work',async()=>{
 const h=await startHub();
 try{
  const author=h.pairNode({login:'author',id:42}),picky=h.pairNode({login:'picky',id:50}),wide=h.pairNode({login:'wide',id:51});
  const a=await h.connect(author),p=await h.connect(picky),w=await h.connect(wide);
  await a.request('ready',{agents:2,projects:'all'});
  await p.request('ready',{agents:1,projects:['octo/other']});
  const t1=open(h,{number:1});
  // Only the author is free for octo/project: it stays open.
  await Bun.sleep(30);
  expect(h.hub.coord.task(t1)!.state).toBe('open');
  await w.request('ready',{agents:1,projects:['OCTO/project']});
  expect((await w.next('task.assign')).task).toBe(String(t1));
  // The wide node is full now; a second task waits, then goes to picky when it chooses it.
  const t2=open(h,{number:2});
  await Bun.sleep(30);
  expect(h.hub.coord.task(t2)!.state).toBe('open');
  await p.request('ready',{agents:1,projects:['octo/project']});
  expect((await p.next('task.assign')).task).toBe(String(t2));
  // A task by someone else goes to the author's node, by priority first.
  const low=open(h,{number:3,authorId:99}),high=open(h,{number:4,authorId:99});
  h.hub.coord.prioritize(high,5);
  await Bun.sleep(30);
  // Both opened before the priority applied could race; what matters: the author got both eventually (2 agents).
  const got=[(await a.next('task.assign')).task,(await a.next('task.assign')).task];
  expect(got.sort()).toEqual([String(low),String(high)].sort());
  expect(a.seen('task.assign').length+p.seen('task.assign').length+w.seen('task.assign').length).toBe(0);
 }finally{await h.stop()}
});

test('priority decides which open task a free agent gets',async()=>{
 const h=await startHub();
 try{
  const t1=open(h,{number:1}),t2=open(h,{number:2});
  h.hub.coord.prioritize(t2,10);
  const n=await h.connect(h.pairNode());
  await n.request('ready',{agents:1,projects:'all'});
  expect((await n.next('task.assign')).task).toBe(String(t2));
  expect(h.hub.coord.task(t1)!.state).toBe('open');
 }finally{await h.stop()}
});

test('journal, checkpoints and results are idempotent by task, attempt and n',async()=>{
 const h=await startHub();
 try{
  const id=open(h),n=h.pairNode(),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const {task,attempt}=await c.next('task.assign');
  const entries=[{type:'assistant',text:'reading'}];
  expect(await c.request('task.journal',{task,attempt,n:0,entries})).toEqual({ok:true,duplicate:false});
  expect(await c.request('task.journal',{task,attempt,n:0,entries})).toEqual({ok:true,duplicate:true});
  expect(await c.request('task.journal',{task,attempt,n:1,entries:[{type:'tool',name:'Read'}]})).toEqual({ok:true,duplicate:false});
  expect(await c.request('task.checkpoint',{task,attempt,n:0,patch:'diff A'})).toMatchObject({duplicate:false,applied:true});
  expect(await c.request('task.checkpoint',{task,attempt,n:0,patch:'diff B'})).toMatchObject({duplicate:true});
  expect(h.hub.coord.task(id)!.patch).toBe('diff A');
  expect(await c.request('task.usage',{task,attempt,input_tokens:100,output_tokens:10,cost_usd:0.5})).toEqual({ok:true,changed:true});
  expect(await c.request('task.usage',{task,attempt,input_tokens:90,output_tokens:10})).toEqual({ok:true,changed:false});
  // Models are cumulative too: each keeps its largest figure, a new one joins.
  expect(await c.request('task.usage',{task,attempt,input_tokens:100,output_tokens:10,models:{'claude-opus-5-5':80}})).toEqual({ok:true,changed:true});
  expect(await c.request('task.usage',{task,attempt,input_tokens:100,output_tokens:10,models:{'claude-opus-5-5':70,'claude-haiku-5-5':30}})).toEqual({ok:true,changed:true});
  expect(await c.request('task.usage',{task,attempt,input_tokens:100,output_tokens:10,models:{'claude-opus-5-5':80}})).toEqual({ok:true,changed:false});
  await expect(c.request('task.usage',{task,attempt,input_tokens:100,output_tokens:10,models:{'bad name':1}})).rejects.toMatchObject({code:codes.params});
  expect(await c.request('task.done',{task,attempt,output:'Looks good.',patch:'',usage:{input_tokens:150,output_tokens:20,cost_usd:0.75}})).toEqual({ok:true,duplicate:false});
  expect(await c.request('task.done',{task,attempt,output:'Looks good.',patch:''})).toEqual({ok:true,duplicate:true});
  expect(h.db.count('journal')).toBe(2);
  expect(h.db.get('attempt',{},{cols:['outcome','entries','checkpoint','input_tokens','output_tokens','cost_usd','models']})).toEqual({outcome:'done',entries:2,checkpoint:0,input_tokens:150,output_tokens:20,cost_usd:0.75,
   models:JSON.stringify({'claude-opus-5-5':80,'claude-haiku-5-5':30})});
  expect(events(h,'task.usage').at(-1)).toMatchObject({models:{'claude-opus-5-5':80,'claude-haiku-5-5':30},model:'claude-opus-5-5'});
  expect(events(h,'task.done')).toEqual([{subject:String(id),attempt:1,contributors:[n.login]}]);
  // Someone else's attempt is not theirs to report.
  const other=await h.connect(h.pairNode());
  await expect(other.request('task.journal',{task,attempt,n:5,entries})).rejects.toMatchObject({code:codes.denied});
  await expect(other.request('task.journal',{task,attempt,n:'x',entries})).rejects.toMatchObject({code:codes.params});
 }finally{await h.stop()}
});

test('a closed socket releases its attempts at once and the next agent gets journal, thread and patch',async()=>{
 const h=await startHub();
 try{
  const id=open(h);
  const first=h.pairNode({login:'first',id:1}),second=h.pairNode({login:'second',id:2});
  const a=await h.connect(first);
  await a.request('ready',{agents:1,projects:'all'});
  const {task,attempt,mcp}=await a.next('task.assign');
  await a.request('task.journal',{task,attempt,n:0,entries:[{type:'assistant',text:'step one'}]});
  await h.tool(mcp.token,'task_note',{text:'Tests live in test/; the flaky one is skipped.'});
  await a.request('task.checkpoint',{task,attempt,n:0,patch:'diff --git a/x b/x\n'});
  await a.close();
  expect(h.hub.coord.task(id)!.state).toBe('open');
  expect(events(h,'task.released')).toEqual([{subject:String(id),attempt:1,reason:'lost',detail:'connection closed'}]);
  expect(events(h,'node.lost').map(e=>e.subject)).toEqual([first.pin]);
  // The attempt token died with the attempt.
  expect((await h.mcp(mcp.token,'tools/list')).status).toBe(401);
  const b=await h.connect(second);
  await b.request('ready',{agents:1,projects:'all'});
  const next=await b.next('task.assign');
  expect(next).toMatchObject({task,attempt:2,patch:'diff --git a/x b/x\n'});
  expect(next.journal).toEqual([{type:'assistant',text:'step one'},expect.objectContaining({type:'room.message',kind:'note',text:'Tests live in test/; the flaky one is skipped.'})]);
  // Losses do not count toward abandoning.
  expect(h.hub.coord.task(id)!.failures).toBe(0);
  // A late result from the lost attempt is refused once another agent holds the task.
  const back=await h.connect(first);
  await expect(back.request('task.done',{task,attempt,output:'x',patch:''})).rejects.toMatchObject({code:codes.stale});
 }finally{await h.stop()}
});

test('failures count toward abandoning, yields do not, and an account that failed waits while someone else is eligible',async()=>{
 const h=await startHub();
 try{
  const id=open(h);
  const x=h.pairNode({login:'x',id:1}),y=h.pairNode({login:'y',id:2});
  const a=await h.connect(x);
  await a.request('ready',{agents:1,projects:'all'});
  let as=await a.next('task.assign');
  await a.request('task.yield',{task:as.task,attempt:as.attempt,reason:'quota'});
  // Only x is connected: it gets the task straight back.
  as=await a.next('task.assign');
  expect(as.attempt).toBe(2);
  const b=await h.connect(y);
  await b.request('ready',{agents:1,projects:'all'});
  await a.request('task.fail',{task:as.task,attempt:as.attempt,reason:'crashed'});
  // y is eligible, so y gets it rather than x.
  const bs=await b.next('task.assign');
  expect(bs.attempt).toBe(3);
  await b.request('task.fail',{task:bs.task,attempt:bs.attempt,reason:'crashed'});
  const as2=await a.next('task.assign');
  await a.request('task.fail',{task:as2.task,attempt:as2.attempt,reason:'crashed'});
  expect(h.hub.coord.task(id)!).toMatchObject({state:'abandoned',failures:3});
  expect(events(h,'task.abandoned')).toEqual([expect.objectContaining({subject:String(id),failures:3,role:expect.any(String),number:expect.any(Number)})]);
 }finally{await h.stop()}
});

test('cancelling a task tells its node to stop; replacing a socket loses the old one',async()=>{
 const h=await startHub();
 try{
  const id=open(h),n=h.pairNode();
  const a=await h.connect(n);
  await a.request('ready',{agents:1,projects:'all'});
  const as=await a.next('task.assign');
  h.hub.coord.cancel(id,'not needed');
  expect(await a.next('task.cancel')).toEqual({task:as.task,attempt:as.attempt,reason:'not needed'});
  const id2=open(h,{number:2});
  const as2=await a.next('task.assign');
  expect(as2.task).toBe(String(id2));
  const again=await h.connect(n);
  expect((await a.closed).code).toBe(4000);
  expect(h.hub.coord.task(id2)!.state).toBe('open');
  await again.request('ready',{agents:1,projects:'all'});
  expect((await again.next('task.assign')).attempt).toBe(2);
 }finally{await h.stop()}
});

test('the transport ping closes a socket that stops answering',async()=>{
 const h=await startHub({pingMs:40});
 try{
  const n=h.pairNode(),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  // Bun's client answers pings, so the socket stays.
  await Bun.sleep(200);
  expect(h.hub.bus.connected()).toEqual([n.pin]);
  // A peer that missed two pings is closed at the next tick, and its node is lost.
  // Run the round now rather than waiting for the interval: a pong arriving in between would reset the count.
  for(const ws of h.hub.bus.peers())ws.data.missed=2;
  h.hub.bus.pingTick();
  expect((await c.closed).code).toBe(1001);
  await Bun.sleep(20);
  expect(h.hub.bus.connected()).toEqual([]);
  expect(events(h,'node.lost').map(e=>e.subject)).toEqual([n.pin]);
 }finally{await h.stop()}
});

test('a hub restart releases what nodes held',async()=>{
 const h=await startHub();
 try{
  const id=open(h),n=h.pairNode(),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  await c.next('task.assign');
  h.db.update('node',{},{online:1});
  // What a new hub process does first.
  expect(h.hub.coord.restart()).toBe(1);
  expect(h.hub.coord.task(id)!.state).toBe('open');
 }finally{await h.stop()}
});

test('the lead\'s kit tells whether its model answers (lead.status): boards hear it, the snapshot carries it, a tool call of the lead clears it',async()=>{
 const h=await startHub();
 try{
  const board=await h.connect();
  await board.request('subscribe',{topics:['public']});
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const kit=await h.connect(lead);
  await kit.request('subscribe',{topics:['rooms']});
  const op=await h.connect(h.token('brain'));
  await expect(op.request('lead.status',{state:'unavailable'})).rejects.toMatchObject({code:codes.denied});
  await expect(kit.request('lead.status',{state:'gone'})).rejects.toMatchObject({code:codes.params});
  const retry=Date.now()+60_000;
  // What the provider said (a 1.16.0 kit sends it as detail) is dropped: it may name an account or part of a key.
  expect(await kit.request('lead.status',{state:'unavailable',reason:'rate limit',detail:'429: usage limit reached',retry_at:retry,since:1})).toEqual({ok:true});
  expect(await board.next('lead.status')).toEqual({state:'unavailable',reason:'rate limit',retry_at:retry,since:1});
  expect((await board.request('snapshot',{})).lead.status).toMatchObject({state:'unavailable',reason:'rate limit'});
  // The lead calls a tool: its model answers again.
  await h.tool(lead,'capacity',{});
  expect(await board.next('lead.status')).toMatchObject({state:'ok'});
 }finally{await h.stop()}
});

test('who prepares an answer: the lead\'s turn, what the lead and the advisor do and in which room, and a person writing, each told only to who may read the room',async()=>{
 const h=await startHub({operators:['boss','second']});
 try{
  const boss=await h.board(h.signIn('boss',5)),second=await h.board(h.signIn('second',6)),guest=await h.board(h.signIn('guest',9));
  for(const b of [boss,second,guest])await b.request('subscribe',{topics:['public','rooms']});
  const lead=createToken(h.db,'claude',Date.now(),'lead'),advisor=createToken(h.db,'morsel',Date.now(),'advisor'),room='#control';
  const kit=await h.connect(lead);await kit.request('subscribe',{topics:['rooms','capacity']});
  const {seq}=await boss.request('room.post',{room,text:'What is left?'});
  await expect(boss.request('lead.turn',{messages:[seq]})).rejects.toMatchObject({code:codes.denied});
  await expect(kit.request('lead.turn',{messages:['x']})).rejects.toMatchObject({code:codes.params});
  await kit.request('lead.turn',{messages:[seq]});
  expect(await boss.next('lead.turn')).toEqual({at:expect.any(Number),messages:[{room,seq}]});
  expect((await guest.next('lead.turn')).messages).toEqual([]);
  expect((await second.request('snapshot',{})).lead.turn.messages).toEqual([{room,seq}]);
  await h.tool(lead,'room_read',{room});
  expect(await boss.next('lead.activity')).toEqual({at:expect.any(Number),tool:'room_read',room});
  expect(await guest.next('lead.activity')).toEqual({at:expect.any(Number),tool:'room_read'});
  await h.tool(advisor,'room_read',{room});
  expect(await boss.next('advisor.activity')).toMatchObject({tool:'room_read',room});
  expect((await guest.request('snapshot',{})).advisor.activity).toEqual({at:expect.any(Number),tool:'room_read'});
  await boss.request('room.typing',{room});
  expect(await second.next('room.typing')).toEqual({room,login:'boss',at:expect.any(Number)});
  await expect(guest.request('room.typing',{room})).rejects.toMatchObject({code:codes.denied});
  // The turn is over, or the lead is gone.
  await kit.request('lead.turn',{messages:[]});
  expect((await boss.next('lead.turn')).messages).toEqual([]);
  await kit.request('lead.turn',{messages:[seq]});expect((await boss.next('lead.turn')).messages).toHaveLength(1);
  kit.close();
  expect((await boss.next('lead.turn')).messages).toEqual([]);
 }finally{await h.stop()}
});
