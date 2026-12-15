import {test,expect} from 'bun:test';
import {codes} from '../shared/bus';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// The board's permission model (HUB.md, Permissions): who sees a task's thread
// and journal, who posts where, who decides approvals, and what each viewer's
// event stream carries.

const repo='octo/project';
async function world(){
 const fake=fakeGitHub();
 fake.addRepo(7,{id:100,full_name:repo});
 fake.permissions.set(`${repo} maint`,'maintain');
 fake.permissions.set(`${repo} admin`,'admin');
 fake.permissions.set(`${repo} reader`,'read');
 const h=await startHub({fake,operators:['Boss']});
 h.db.run('INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (100,?,7,1,0)',[repo]);
 h.hub.coord.addProject(repo);
 // The contributor's node runs the task and reports what its agent does.
 const n=h.pairNode({login:'worker',id:501});
 const node=await h.connect(n);
 await node.request('ready',{agents:1,projects:'all'});
 const id=h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix the parser',authorId:42}).id;
 const assign=await node.next('task.assign');
 await node.request('task.journal',{task:String(id),attempt:1,n:0,agent:'claude',entries:[{type:'assistant',message:{content:[{type:'text',text:'SECRET-JOURNAL reading the parser'}]}}]});
 await node.request('task.usage',{task:String(id),attempt:1,input_tokens:1200,output_tokens:300,cost_usd:0.05,agent:'claude'});
 const people={
  maint:h.signIn('maint',601),admin:h.signIn('admin',604),worker:h.signIn('worker',501),boss:h.signIn('boss',602),stranger:h.signIn('reader',603),
 };
 return {h,fake,n,node,id,assign,people};
}
const thread=(id:number)=>`#task/${id}`;
const asking=(h:StartedHub,token:string,text:string)=>h.tool(token,'approval_request',{text,wait_seconds:10});
async function waitFor(fn:()=>boolean){for(let i=0;i<100&&!fn();i++)await Bun.sleep(10)}

test('who reads a task\'s thread and journal: maintainers, its contributors and operators; nobody else',async()=>{
 const {h,n,id,people}=await world();
 try{
  await h.tool(h.token('brain'),'room_post',{room:thread(id),text:'SECRET-THREAD note for the next agent',kind:'note'});
  const boards:Record<string,BusClient>={anonymous:await h.board()};
  for(const [k,s] of Object.entries(people))boards[k]=await h.board(s);
  const seen:Record<string,{thread:boolean,journal:boolean,approve:boolean}>={};
  for(const [k,b] of Object.entries(boards)){
   const t=await b.request('task.get',{task:String(id)});
   seen[k]=t.access;
   const text=JSON.stringify(t);
   // Nobody's board ever sees which node ran the task.
   expect(text).not.toContain(n.pin);
   // Everyone sees the public side: whose agent, which CLI, usage, history.
   expect(t.task).toMatchObject({id,repo,state:'assigned',live:{login:'worker',agent:'claude',attempt:1},usage:{input_tokens:1200,output_tokens:300}});
   expect(t.attempts).toEqual([expect.objectContaining({n:1,login:'worker',agent:'claude',outcome:null})]);
   expect(t.timeline.map((e:any)=>e.type)).toEqual(['task.opened','task.started']);
   if(t.access.journal){
    expect(text).toContain('SECRET-JOURNAL');expect(text).toContain('SECRET-THREAD');
   }else{
    expect(t.journal).toBeNull();expect(t.thread).toBeNull();
    expect(text).not.toContain('SECRET');
    await expect(b.request('room.read',{room:thread(id)})).rejects.toMatchObject({code:codes.denied});
   }
  }
  expect(seen).toEqual({
   anonymous:{thread:false,journal:false,approve:false},
   maint:{thread:true,journal:true,approve:true},
   admin:{thread:true,journal:true,approve:true},
   worker:{thread:true,journal:true,approve:false},
   boss:{thread:true,journal:true,approve:true},
   stranger:{thread:false,journal:false,approve:false},
  });
  expect((await boards.maint!.request('room.read',{room:thread(id),last:1})).messages.map((m:any)=>m.text)).toEqual(['SECRET-THREAD note for the next agent']);
  // The snapshot says which projects a person decides on.
  expect((await boards.maint!.request('snapshot',{})).board.viewer).toEqual({kind:'person',login:'maint',operator:false,maintains:[repo]});
  expect((await boards.stranger!.request('snapshot',{})).board.viewer).toEqual({kind:'person',login:'reader',operator:false,maintains:[]});
  expect((await boards.boss!.request('snapshot',{})).board.viewer).toMatchObject({operator:true});
  expect((await boards.anonymous!.request('snapshot',{})).board.viewer).toEqual({kind:'anonymous',operator:false,maintains:[]});
 }finally{await h.stop()}
});

test('who posts where: signed-in people in public rooms and threads they can see; anonymous boards nowhere',async()=>{
 const {h,id,people}=await world();
 try{
  const anon=await h.board(),stranger=await h.board(people.stranger),worker=await h.board(people.worker),maint=await h.board(people.maint);
  await expect(anon.request('room.post',{room:'#lobby',text:'hello'})).rejects.toMatchObject({code:codes.denied});
  expect(await stranger.request('room.post',{room:'#lobby',text:'Hi all, @maint can you look at #9?'})).toMatchObject({from:{kind:'person',login:'reader'},mentions:['maint']});
  expect(await stranger.request('room.post',{room:`#${repo}`,text:'Is anyone on the parser?',kind:'question'})).toMatchObject({kind:'question'});
  await expect(stranger.request('room.post',{room:thread(id),text:'let me in'})).rejects.toMatchObject({code:codes.denied});
  expect(await worker.request('room.post',{room:thread(id),text:'@agent:'+id+' check the tests first'})).toMatchObject({mentions:['agent:'+id]});
  expect(await maint.request('room.post',{room:thread(id),text:'Agreed.'})).toMatchObject({from:{login:'maint'}});
  // Mutes and rate limits apply to people on the board as to anyone.
  const {mute}=await import('./tokens');
  mute(h.hub.store,'reader');
  await expect(stranger.request('room.post',{room:'#lobby',text:'again'})).rejects.toMatchObject({message:'Muted by the hub owner'});
  for(let i=0;i<19;i++)await worker.request('room.post',{room:'#lobby',text:`line ${i}`});   // 20 with the one above
  await expect(worker.request('room.post',{room:'#lobby',text:'one too many'})).rejects.toMatchObject({code:codes.busy});
 }finally{await h.stop()}
});

test('who decides approvals: maintainers of the project and operators, not contributors or strangers',async()=>{
 const {h,id,assign,people}=await world();
 try{
  const anon=await h.board(),stranger=await h.board(people.stranger),worker=await h.board(people.worker),maint=await h.board(people.maint),boss=await h.board(people.boss);
  const first=asking(h,assign.mcp.token,'May I delete the legacy parser?');
  await waitFor(()=>h.hub.coord.task(id)!.state==='waiting');
  const snap=await maint.request('snapshot',{});
  const [w]=snap.board.waiting;
  expect(w).toMatchObject({kind:'approval',task:id,repo,text:'May I delete the legacy parser?'});
  expect((await worker.request('snapshot',{})).board.waiting).toEqual([]);
  expect((await anon.request('snapshot',{})).board.waiting).toEqual([]);
  expect((await anon.request('snapshot',{})).board.work.find((c:any)=>c.id===id)).toMatchObject({state:'waiting',column:'waiting'});
  const reply=(b:BusClient,decision:'approve'|'deny',request=w.request)=>b.request('room.post',{room:thread(id),kind:'approval.reply',reply_to:request,decision,text:decision});
  await expect(reply(anon,'approve')).rejects.toMatchObject({code:codes.denied});
  await expect(reply(stranger,'approve')).rejects.toMatchObject({code:codes.denied});
  await expect(reply(worker,'approve')).rejects.toMatchObject({code:codes.denied,message:'Only maintainers of the project, operators and the brain decide approvals'});
  expect(await reply(maint,'approve')).toMatchObject({kind:'approval.reply',decision:'approve',from:{kind:'person',login:'maint'}});
  expect(await first).toMatchObject({decision:'approve',from:{kind:'person',login:'maint'}});
  await expect(reply(boss,'deny')).rejects.toMatchObject({message:'That request is already decided'});
  // An operator decides as well.
  const second=asking(h,assign.mcp.token,'And push to main?');
  await waitFor(()=>h.hub.coord.task(id)!.state==='waiting');
  const [w2]=(await boss.request('snapshot',{})).board.waiting;
  await reply(boss,'deny',w2.request);
  expect(await second).toMatchObject({decision:'deny',from:{kind:'person',login:'boss'}});
  expect(h.hub.coord.task(id)!.state).toBe('assigned');
 }finally{await h.stop()}
});

test('each board\'s event stream carries only what its viewer may see',async()=>{
 const {h,n,id,node,people}=await world();
 try{
  const boards={anonymous:await h.board(),maint:await h.board(people.maint),worker:await h.board(people.worker),stranger:await h.board(people.stranger),boss:await h.board(people.boss)};
  for(const b of Object.values(boards)){
   await b.request('task.get',{task:String(id)});   // settles what GitHub says about this person and repo
   await b.request('subscribe',{topics:['public','rooms','tasks'],since:0});
  }
  // Signed-in boards are not operators' tokens: they may not take every topic.
  await expect(boards.boss.request('subscribe',{topics:['all']})).rejects.toMatchObject({code:codes.denied});
  await expect(boards.maint.request('subscribe',{topics:['nodes']})).rejects.toMatchObject({code:codes.denied});
  // Live: more journal, a thread note, the task finishes.
  await node.request('task.journal',{task:String(id),attempt:1,n:1,entries:[{type:'assistant',message:{content:[{type:'text',text:'SECRET-LIVE'}]}}]});
  await h.tool(h.token('brain'),'room_post',{room:thread(id),text:'SECRET-NOTE',kind:'note'});
  await node.request('task.done',{task:String(id),attempt:1,output:'Fixed.',patch:''});
  await node.close();
  await Bun.sleep(100);
  const got=(b:BusClient)=>b.seen('event') as {type:string,subject:string,data:unknown}[];
  for(const [k,b] of Object.entries(boards)){
   const events=got(b),text=JSON.stringify(events),types=new Set(events.map(e=>e.type));
   // Node identities and private node events never reach a board.
   expect(text).not.toContain(n.pin);
   for(const t of ['task.assigned','node.ready','node.lost','role.defined','hub.migrated'])expect(types.has(t)).toBe(false);
   for(const t of ['task.opened','task.started','task.usage','task.done','hub.capacity'])expect(types.has(t)).toBe(true);
   expect(events.find(e=>e.type==='task.started')!.data).toEqual({attempt:1,login:'worker'});
   const sees=['maint','worker','boss'].includes(k);
   expect(types.has('task.journal')).toBe(sees);
   expect(text.includes('SECRET-LIVE')).toBe(sees);
   expect(text.includes('SECRET-NOTE')).toBe(sees);
   expect(text.includes('SECRET-JOURNAL')).toBe(sees);   // replayed from before the subscription
  }
  // Capacity counts agents, never names nodes.
  expect(got(boards.anonymous).filter(e=>e.type==='hub.capacity').map(e=>e.data)).toEqual([{agents:1,nodes:1},{agents:0,nodes:0}]);
 }finally{await h.stop()}
});

test('a board\'s session comes only from its own origin, needs its CSRF token, and ends on sign-out',async()=>{
 const {h,people}=await world();
 try{
  // Cross-site WebSocket: the cookie is ignored, so the session cannot be claimed.
  const foreign=await h.board(people.maint,{origin:'https://evil.example',auth:false});
  await expect(foreign.request('auth',{session:people.maint.csrf})).rejects.toMatchObject({code:codes.denied});
  const noToken=await h.board(people.maint,{auth:false});
  await expect(noToken.request('auth',{session:'x'.repeat(43)})).rejects.toMatchObject({code:codes.denied});
  const b=await h.board(people.maint,{auth:false});
  expect(await b.request('auth',{session:people.maint.csrf})).toEqual({kind:'person',login:'maint',operator:false});
  // Signing out closes the board's connection; the session is gone for the next one.
  const out=await fetch(h.url+'/auth/logout',{method:'POST',headers:{cookie:people.maint.cookie,origin:h.origin,'x-kinetic-csrf':people.maint.csrf}});
  expect(out.status).toBe(204);
  expect((await b.closed).code).toBe(4001);
  const again=await h.board(people.maint,{auth:false});
  await expect(again.request('auth',{session:people.maint.csrf})).rejects.toMatchObject({code:codes.denied});
 }finally{await h.stop()}
});

test('messages by a person are filtered by what the viewer may read',async()=>{
 const {h,id,people}=await world();
 try{
  const worker=await h.board(people.worker),anon=await h.board();
  await worker.request('room.post',{room:'#lobby',text:'public hello'});
  await worker.request('room.post',{room:thread(id),text:'private detail'});
  expect((await worker.request('messages.by',{login:'worker'})).messages.map((m:any)=>m.text)).toEqual(['private detail','public hello']);
  expect((await anon.request('messages.by',{login:'worker'})).messages.map((m:any)=>m.text)).toEqual(['public hello']);
 }finally{await h.stop()}
});
