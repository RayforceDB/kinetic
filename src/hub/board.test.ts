import {plannedStatus} from "../../web/src/board/format";
import {test,expect} from 'bun:test';
import {graph} from './graph';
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
 h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:7,active:1,synced_at:0});
 h.hub.coord.addProject(repo);
 // The contributor's node runs the task and reports what its agent does.
 const n=h.pairNode({login:'worker',id:501});
 const node=await h.connect(n);
 await node.request('ready',{agents:1,projects:'all'});
 const id=h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix the parser',authorId:42}).id;
 const assign=await node.next('task.assign');
 await node.request('task.journal',{task:String(id),attempt:1,n:0,agent:'claude',entries:[{type:'assistant',message:{content:[{type:'text',text:'SECRET-JOURNAL reading the parser'}]}}]});
 await node.request('task.usage',{task:String(id),attempt:1,input_tokens:1200,output_tokens:300,cost_usd:0.05,agent:'claude',models:{'claude-opus-5-5':1400,'claude-haiku-5-5':100}});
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
   expect(t.task).toMatchObject({id,repo,state:'assigned',live:{login:'worker',agent:'claude',attempt:1,model:'claude-opus-5-5'},usage:{input_tokens:1200,output_tokens:300}});
   // Which model did the work: the main one, and every one with its tokens.
   expect(t.attempts).toEqual([expect.objectContaining({n:1,login:'worker',agent:'claude',model:'claude-opus-5-5',models:{'claude-opus-5-5':1400,'claude-haiku-5-5':100},outcome:null})]);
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
  expect((await anon.request('work.list',{live:true})).work.find((c:any)=>c.id===id)).toMatchObject({state:'waiting',column:'waiting'});
  expect((await anon.request('snapshot',{})).board).toMatchObject({counts:{waiting:1}});
  expect((await anon.request('snapshot',{})).board.work).toBeUndefined();
  const reply=(b:BusClient,decision:'approve'|'deny',request=w.request)=>b.request('room.post',{room:thread(id),kind:'approval.reply',reply_to:request,decision,text:decision});
  await expect(reply(anon,'approve')).rejects.toMatchObject({code:codes.denied});
  await expect(reply(stranger,'approve')).rejects.toMatchObject({code:codes.denied});
  await expect(reply(worker,'approve')).rejects.toMatchObject({code:codes.denied,message:'Only maintainers of the project, operators, the lead and the advisor decide approvals'});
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
  await expect(boards.maint.request('subscribe',{topics:['self']})).rejects.toMatchObject({code:codes.denied});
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

// Roles on the board (HUB.md, Roles on the board): anyone reads them, operators change them.
test('roles: anyone reads them with their prompts; only operators define or remove them',async()=>{
 const {h,people}=await world();
 try{
  const anon=await h.board(),maint=await h.board(people.maint),boss=await h.board(people.boss);
  const unauthed=await h.board(people.boss,{auth:false});   // the cookie without the CSRF token is not a session
  const list=await anon.request('roles.list',{});
  expect(list.can_edit).toBe(false);
  expect(list.defaults).toEqual({pr:'review',issue:'fix'});
  expect(list.roles.map((r:any)=>[r.name,r.builtin,r.default_for])).toEqual([['fix',false,['issue']],['review',false,['pr']]]);
  // Labels ask for nothing since 1.5.0: a role has none.
  expect(list.roles.every((r:any)=>!('label' in r))).toBe(true);
  // Built in: the catalog's roles where its prompts are in force (the hub's start installs them; this hub did not).
  expect(list.builtin).toEqual(['triage','design','fix','review','verify','audit','retro']);
  expect(list.roles.map((r:any)=>r.kind)).toEqual(['writes','reads']);
  // The world's task used fix and is still live.
  expect(list.roles[0]).toMatchObject({version:1,tasks:{total:1,live:1}});
  expect(list.roles[0].prompt).toContain('fixing a GitHub issue');
  expect((await maint.request('roles.list',{})).can_edit).toBe(false);
  expect((await boss.request('roles.list',{})).can_edit).toBe(true);
  for(const b of [anon,maint,unauthed]){
   await expect(b.request('role.define',{name:'triage',prompt:'Sort it.',base:0})).rejects.toMatchObject({code:codes.denied});
   await expect(b.request('role.remove',{name:'review'})).rejects.toMatchObject({code:codes.denied});
  }
  expect(h.hub.coord.role('triage')).toBeNull();
  expect(await boss.request('role.define',{name:'triage',prompt:'Sort it.',base:0})).toEqual({name:'triage',version:1});
  // An operator token may as well, as over MCP.
  const brain=await h.connect(h.token('brain'));
  expect(await brain.request('role.define',{name:'triage',prompt:'Sort it, then label it.'})).toEqual({name:'triage',version:2});
 }finally{await h.stop()}
});

test('roles: versions, history, stale edits, refused removal while live, and events to every board',async()=>{
 const {h,people}=await world();
 try{
  const boss=await h.board(people.boss),anon=await h.board();
  await anon.request('subscribe',{topics:['public','rooms','tasks','roles'],since:h.hub.store.head()});
  await expect(boss.request('role.define',{name:'Bad Name',prompt:'x'})).rejects.toMatchObject({code:codes.params});
  await expect(boss.request('role.define',{name:'triage',prompt:'  '})).rejects.toMatchObject({code:codes.params});
  await expect(boss.request('role.define',{name:'triage',prompt:'x'.repeat(32*1024+1)})).rejects.toMatchObject({code:codes.params});
  await boss.request('role.define',{name:'triage',prompt:'First.',base:0});
  // A second "new role" with the same name, or an edit from an old version, is refused as stale.
  await expect(boss.request('role.define',{name:'triage',prompt:'Other.',base:0})).rejects.toMatchObject({code:codes.stale,message:expect.stringContaining('already exists')});
  expect(await boss.request('role.define',{name:'triage',prompt:'Second.',base:1})).toEqual({name:'triage',version:2});
  await expect(boss.request('role.define',{name:'triage',prompt:'Late.',base:1})).rejects.toMatchObject({code:codes.stale});
  const hist=await anon.request('role.history',{name:'triage'});
  expect(hist.versions.map((v:any)=>[v.type,v.version,v.prompt,v.by])).toEqual([['role.defined',2,'Second.','boss'],['role.defined',1,'First.','boss']]);
  // Anonymous boards see role changes live, prompts included.
  const seen=[await anon.next('event'),await anon.next('event')];
  expect(seen.map(e=>[e.type,e.subject,e.data.version,e.data.prompt])).toEqual([['role.defined','triage',1,'First.'],['role.defined','triage',2,'Second.']]);
  // A role with live tasks stays; the board says why.
  await expect(boss.request('role.remove',{name:'fix'})).rejects.toMatchObject({code:codes.params,message:expect.stringContaining('open tasks')});
  expect(await boss.request('role.remove',{name:'triage'})).toEqual({removed:'triage'});
  await expect(boss.request('role.remove',{name:'triage'})).rejects.toMatchObject({code:codes.params});
  expect((await anon.next('event')).type).toBe('role.removed');
  expect((await anon.request('role.history',{name:'triage'})).versions[0]).toMatchObject({type:'role.removed',by:'boss'});
  expect((await anon.request('roles.list',{})).roles.map((r:any)=>r.name)).toEqual(['fix','review']);
 }finally{await h.stop()}
});

test('roles: a role defined on the board creates no label on GitHub',async()=>{
 const {h,fake,people}=await world();
 try{
  const boss=await h.board(people.boss);
  await boss.request('role.define',{name:'docs',prompt:'Write the docs.',base:0});
  await Bun.sleep(100);
  expect(fake.labels.get(repo)??[]).toEqual([]);
  expect(fake.calls.some(c=>c.startsWith(`POST /repos/${repo}/labels`))).toBe(false);
 }finally{await h.stop()}
});

// A project's open issues and pull requests (HUB.md, Giving work to agents from the board).
test('project items: anyone lists them; maintainers and operators give and withdraw on the hub; nothing is written on GitHub',async()=>{
 const {h,fake,people,id}=await world();
 try{
  const user={id:42,login:'author'};
  fake.items.get(repo)!.push({number:9,title:'Fix the parser',labels:['kinetic:fix'],user},{number:12,title:'Faster lexer',labels:['bug'],user,pr:{head:'c'.repeat(40)}});
  const boards={anon:await h.board(),maint:await h.board(people.maint),stranger:await h.board(people.stranger),boss:await h.board(people.boss),unauthed:await h.board(people.maint,{auth:false})};
  const reads=()=>fake.calls.filter(c=>c.startsWith(`GET /repos/${repo}/issues?state=open`)).length;
  const list=await boards.anon.request('project.items',{repo});
  expect(list.can_give).toBe(false);
  expect(list.items.map((i:any)=>[i.number,i.kind,i.labels])).toEqual([[9,'issue',['kinetic:fix']],[12,'pr',['bug']]]);
  expect(list.items[0].tasks).toEqual([{id,role:'fix',state:'assigned',pull_url:null}]);
  expect(list.items[1].url).toBe(`https://github.com/${repo}/pull/12`);
  // Kept for a minute: other boards do not ask GitHub again.
  const can:Record<string,boolean>={};
  for(const [k,b] of Object.entries(boards))can[k]=(await b.request('project.items',{repo})).can_give;
  expect(can).toEqual({anon:false,maint:true,stranger:false,boss:true,unauthed:false});
  expect(reads()).toBe(1);
  await expect(boards.anon.request('project.items',{repo:'octo/elsewhere'})).rejects.toMatchObject({code:codes.params});
  for(const b of [boards.anon,boards.stranger,boards.unauthed]){
   await expect(b.request('project.give',{repo,number:12})).rejects.toMatchObject({code:codes.denied});
   await expect(b.request('project.withdraw',{repo,number:9})).rejects.toMatchObject({code:codes.denied});
  }
  expect(fake.calls.some(c=>c.startsWith('POST /repos/octo/project/issues/')||c.startsWith('DELETE /repos/octo/project/issues/'))).toBe(false);
  // A maintainer gives the pull request to agents: the hub opens the task itself, no label goes on.
  const before={n:h.db.count('task')};
  await boards.anon.request('subscribe',{topics:['public','tasks'],since:h.hub.store.head()});
  const given=await boards.maint.request('project.give',{repo,number:12});
  expect(given).toMatchObject({repo,number:12,kind:'pr',role:'review',created:true});
  const t12=Number(given.task);
  expect(h.hub.coord.task(t12)).toMatchObject({repo,number:12,kind:'pr',role:'review',ref:'c'.repeat(40),state:'open',origin:'maintainer'});
  const audit=h.db.get<{data:string}>('event',{type:'action.item_give'},{order:[['seq','desc']],cols:['data']})!;
  expect(JSON.parse(audit.data)).toMatchObject({repo,number:12,role:'review',task:String(t12),via:'board',origin:'maintainer',by:{login:'maint'}});
  for(let i=0;i<20;i++){const e=await boards.anon.next('project.items');if(e.repo===repo)break}
  await expect(boards.maint.request('project.give',{repo,number:12,role:'nope'})).rejects.toMatchObject({code:codes.params});
  // Given again while it is live: the same task, now an operator's ask.
  expect(await boards.boss.request('project.give',{repo,number:12,role:'review'})).toMatchObject({repo,number:12,kind:'pr',role:'review',task:String(t12),created:false});
  expect(fake.items.get(repo)![1]!.labels).toEqual(['bug']);
  expect(h.db.count('task')).toBe(before.n+1);
  expect(fake.calls.some(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c))).toBe(false);
  // The list shows the task (Kinetic's side is read from the hub; GitHub's is still cached).
  const again=(await boards.anon.request('project.items',{repo})).items[1];
  expect(again.labels).toEqual(['bug']);
  expect(again.tasks[0]).toMatchObject({id:t12,role:'review',state:'open'});
  expect(reads()).toBe(1);
  // Withdrawing cancels the live tasks; GitHub is not touched.
  expect(await boards.maint.request('project.withdraw',{repo,number:12})).toEqual({repo,number:12,cancelled:[String(t12)]});
  expect(h.hub.coord.task(t12)!.state).toBe('cancelled');
  expect(fake.items.get(repo)![1]!.labels).toEqual(['bug']);
  expect(fake.calls.some(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c))).toBe(false);
  // A webhook about an item drops the cached list and tells the boards.
  await h.webhook('issues',{action:'edited',repository:{id:100,full_name:repo,private:false},installation:{id:7},issue:{number:9,title:'Fix the parser',labels:[{name:'kinetic:fix'}],user}});
  expect(await boards.anon.next('project.items')).toEqual({repo});
  await boards.anon.request('project.items',{repo});
  expect(reads()).toBe(2);
 }finally{await h.stop()}
});

test('plans.list includes inherited gates without exposing private prerequisites',async()=>{
 const {h,id,people}=await world();
 try{
  const g=graph(h.hub.store),item={repo,number:9},to=`${repo}#9`,from='octo/core#7';
  const edge={kind:'blocks',why:'Needed first',by:'lead'};
  g.link({...edge,from,to,condition:'pr_merged',base:'main'});
  g.link({...edge,from:'octo/core#8',to}); // Legacy item links do not gate plans.
  const step=h.db.insert('plan',{...item,role:'docs',args:'{}',why:'Document it',by:'lead',created_at:1,state:'planned'});
  const ref=`plan:${step.id}`;
  g.link({...edge,from:`task:${id}`,to:ref});
  const list=async(session?:typeof people.boss)=>(await h.board(session)).request('plans.list',item);
  expect(await list()).toEqual({plans:[]});
  expect((await list(people.boss)).plans).toMatchObject([{ref,waits_for:[`task:${id}`,`item:${from}`]}]);
  g.link({...edge,from:`task:${id}`,to,condition:'task_success'}); // Also inherited: show it only once.
  const worker=await list(people.worker);
  expect(worker.plans).toMatchObject([{ref,waits_for:[`task:${id}`,'private dependency']}]);
  expect(JSON.stringify(worker)).not.toContain('octo/core');
  const detail=`item:${from} closed without merging`;
  h.db.update('plan',{id:step.id},{state:'refused',detail});
  expect(JSON.stringify(await list(people.worker))).not.toContain('octo/core');
  // A stored refusal outlives the edge that identified the private source.
  expect(g.unlink({...edge,from,to})).toBe(true);
  const after=await list(people.worker);
  expect(after.plans).toMatchObject([{ref,state:'refused',waits_for:[`task:${id}`]}]);
  expect(JSON.stringify(after)).not.toContain('octo/core');
  expect((await list(people.boss)).plans).toMatchObject([{ref,detail}]);
  expect(plannedStatus(after.plans[0])).toBe("Refused when due. Operators and the lead can see why.");
  expect(plannedStatus((await list(people.boss)).plans[0])).toBe(`Refused when due: ${detail}`);
 }finally{await h.stop()}
});
