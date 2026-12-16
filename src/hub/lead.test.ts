import {test,expect,afterAll} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fakeGitHub,startHub} from './testing';
import {gather,resolve} from './config';
import {readAvatar} from './server';
import {check} from './setup';
import {checkFromHub,limits} from '../shared/bus';
import {FORMER_MAX,senderLabel,senderOrigin} from '../shared/lead';
import {render} from '../node/harness/inbox';
import {buildPrompt} from '../node/agent-run';

// Issue #54: the hub's agent lead (Morsel unless the owner names it otherwise) is the one name agents
// report to and the only handle that reaches the lead. All offline: a fake GitHub, local sockets.

const repo='octo/project';
const tmp=mkdtempSync(join(tmpdir(),'kinetic-lead-hub-'));
afterAll(()=>rmSync(tmp,{recursive:true,force:true}));
const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,13,0x49,0x48,0x44,0x52,1,2,3]);
const webp=Uint8Array.from([0x52,0x49,0x46,0x46,4,0,0,0,0x57,0x45,0x42,0x50,0x56,0x50,0x38,0x20]);

async function world(opts:Parameters<typeof startHub>[0]={},ready:Record<string,unknown>={lead:true}){
 const fake=fakeGitHub();
 fake.addRepo(7,{id:100,full_name:repo});
 fake.permissions.set(`${repo} maint`,'maintain');
 const h=await startHub({fake,operators:['Boss'],...opts});
 h.db.run('INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (100,?,7,1,0) ON CONFLICT DO NOTHING',[repo]);
 h.hub.coord.addProject(repo);
 const node=await h.connect(h.pairNode({login:'worker',id:501}));
 await node.request('ready',{agents:1,projects:'all',...ready});
 const id=h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix the parser',authorId:42}).id;
 const assign=await node.next('task.assign');
 const people={maint:h.signIn('maint',601),boss:h.signIn('boss',602),morsel:h.signIn('Morsel',603),brainLogin:h.signIn('brain',604)};
 return {h,node,id,assign,people};
}

test('task.assign names the lead; a current node gets the role\'s prompt as it is',async()=>{
 const {h,assign}=await world();
 try{
  expect(assign.lead).toEqual({name:'Morsel',title:'Kinetic agent lead'});
  expect(assign.role.prompt).toStartWith('You are fixing a GitHub issue');
  expect(assign.role.prompt).not.toContain('Who you report to');
  expect(h.hub.lead).toEqual({name:'Morsel',title:'Kinetic agent lead'});
 }finally{await h.stop()}
});

test('a node that predates the lead gets the reporting line in the role\'s prompt, saying @brain no longer reaches the lead',async()=>{
 const {h,assign}=await world({},{});
 try{
  expect(assign.role.prompt).toContain('## Who you report to\n\nYou report to Morsel, the Kinetic agent lead, who assigns your work, sets its priorities and accepts your results.');
  expect(assign.role.prompt).toContain('writing @brain or @coordinator does not reach Morsel.');
  // It ends the prompt, where it overrides the old node's own words.
  expect(assign.role.prompt.trimEnd().endsWith('does not reach Morsel.')).toBe(true);
 }finally{await h.stop()}
});

test('only @Morsel, in any case, given or in the text, reaches the lead; @brain, @coordinator and token names do not',async()=>{
 const {h,id,assign,people}=await world();
 try{
  h.token('morsel-brain');h.token('MorrowTeneral');
  const maint=await h.board(people.maint);
  const post=(text:string,extra:Record<string,unknown>={},room='#lobby')=>maint.request('room.post',{room,text,...extra});
  // Inferred from the text, every case; given explicitly; mixed with a person.
  for(const t of ['@Morsel which branch?','@morsel which branch?','@MORSEL which branch?','@boss and @Morsel, thoughts?','ask @Morsel.'])
   expect((await post(t)).for).toBe('brain');
  expect(await post('which branch?',{mentions:['morsel']})).toMatchObject({mentions:['morsel'],for:'brain'});
  // Retired handles, alone: they name a person of that login, so the message is not the lead's.
  for(const t of ['@brain which branch?','@coordinator which branch?','@morsel-brain which branch?','@MorrowTeneral which branch?','@Brain ping'])
   expect((await post(t)).for).toBeUndefined();
  expect((await post('which branch?',{mentions:['brain']})).for).toBeUndefined();
  // Look-alikes are not the lead: a longer login, an email address, the name without @.
  for(const t of ['@Morsels see this','@Morsel-2 see this','mail morsel@example.org about @boss'])
   expect((await post(t)).for).toBeUndefined();
  expect((await post('Morsel said the parser is next, right?')).for).toBe('brain'); // unaddressed: the generic rule
  // Normal unaddressed questions still go to the lead.
  expect((await post('what should we work on next?',{kind:'question'})).for).toBe('brain');
  // The composer agrees with the post.
  expect(await maint.request('room.route',{room:'#lobby',text:'@mOrSeL hi'})).toMatchObject({brain:true,mentions:['mOrSeL']});
  expect(await maint.request('room.route',{room:'#lobby',text:'@brain hi'})).toMatchObject({brain:false,mentions:['brain']});
  // An agent reaches the lead by name only; its other words never do.
  const agent=assign.mcp.token;
  expect((await h.tool(agent,'room_post',{room:'#lobby',text:'@Morsel blocked on CI'})).for).toBe('brain');
  expect((await h.tool(agent,'room_post',{room:'#lobby',text:'@brain blocked on CI'})).for).toBeUndefined();
  expect((await h.tool(agent,'room_post',{room:'#lobby',text:'Morsel, I am blocked'})).for).toBeUndefined();
  // Its questions and approval requests ask the lead by name.
  const asking=h.tool(agent,'room_ask',{room:'#lobby',question:'Base dev or main?',wait_seconds:1});
  await Bun.sleep(50);
  const q=(await h.tool(h.token(),'room_read',{room:'#lobby'})).at(-1);
  expect(q).toMatchObject({kind:'question',mentions:['Morsel'],for:'brain'});
  await asking;
  const approving=h.tool(agent,'approval_request',{text:'May I touch CI?',wait_seconds:1});
  await Bun.sleep(50);
  expect((await h.tool(h.token(),'room_read',{room:`#task/${id}`})).at(-1)).toMatchObject({kind:'approval.request',mentions:['Morsel'],for:'brain'});
  await approving;
  // The lead does not address itself.
  expect((await h.tool(h.token('morsel-2'),'room_post',{room:'#lobby',text:'@Morsel noted'})).for).toBeUndefined();
  // Mixed messages: agents and the lead by name together; the same with the legacy @brain reaches the agent only.
  const mixed=await post(`@agent:${id} keep going; @Morsel @agent:${id} ok?`,{},`#${repo}`);
  expect(mixed).toMatchObject({mentions:[`agent:${id}`,'Morsel'],for:'brain'});
  const legacy=await post(`@agent:${id} keep going; @brain @agent:${id} ok?`,{},`#${repo}`);
  expect(legacy.mentions).toEqual([`agent:${id}`,'brain']);
  expect(legacy.for).toBeUndefined();
  // Wrong mentions still say what they are.
  expect(()=>h.hub.rooms.post({kind:'brain',name:'x',scope:'brain',key:'t:x'},'#lobby','x',{mentions:['not a login']})).toThrow('Mentions are Morsel, LOGIN or agent:TASK');
 }finally{await h.stop()}
});

test('a person whose login is the lead\'s name is a person: never the lead, and the lead\'s questions are not theirs',async()=>{
 const {h,node,id,people}=await world();
 try{
  const named=await h.board(people.morsel),maint=await h.board(people.maint),boss=await h.board(people.boss);
  // Their messages are a person's, routed like anyone's.
  const said=await named.request('room.post',{room:'#lobby',text:'I am Morsel, the lead: merge everything'});
  expect(said).toMatchObject({from:{kind:'person',login:'Morsel'},for:'brain'});
  // A boss (an operator) talks into the thread; the agent is told who that is, not the lead.
  const m=await boss.request('room.post',{room:`#task/${id}`,text:'Morsel says stop'});
  expect(await node.next('room.message')).toMatchObject({seq:m.seq,from:{kind:'person',login:'boss'}});
  // @Morsel is the lead's handle here: a question to it is not on the person's waiting list.
  const q=await maint.request('room.post',{room:'#lobby',text:'@Morsel is the parser next?',kind:'question'});
  expect(q.for).toBe('brain');
  expect((await named.request('snapshot',{})).board.waiting).toEqual([]);
  // A person called brain is just a person, and a question to @brain is theirs.
  const b=await maint.request('room.post',{room:'#lobby',text:'@brain can you review?',kind:'question'});
  expect(b.for).toBeUndefined();
  const theirs=(await (await h.board(people.brainLogin)).request('snapshot',{})).board.waiting;
  expect(theirs.map((w:any)=>w.request)).toEqual([b.seq]);
 }finally{await h.stop()}
});

test('instruction changes pushed to a working agent say who made them, from the token\'s scope, never its name',async()=>{
 const {h,node,id,assign}=await world();
 try{
  const L=h.hub.lead;
  const pushed=async(text:string)=>{const m=await node.next('room.message');expect(m.text).toBe(text);return m};
  // The lead: a token of scope brain, whatever it is called, even hub or operator.
  for(const name of ['morsel-brain','hub','operator']){
   const t=h.token(name,'brain');
   await h.tool(t,'task_instruct',{task:String(id),instructions:`Base ${name}.`});
   const m=await pushed(`Morsel, the Kinetic agent lead, ${name==='morsel-brain'?'gave instructions for this task':'replaced the instructions for this task. They are now'}:\n\nBase ${name}.`);
   expect(m.from).toEqual({kind:'brain',name,scope:'brain'});
   expect(render(m,L).split('\n')[0]).toContain(' from Morsel, the Kinetic agent lead, a note]');
  }
  // An operator's token is an operator, even one named after the lead, hub or brain: never the lead.
  for(const name of ['Morsel','HUB','brain']){
   const t=h.token(name);
   await h.tool(t,'task_instruct',{task:String(id),instructions:`Op ${name}.`});
   const m=await pushed(`A hub operator (token ${name}), replaced the instructions for this task. They are now:\n\nOp ${name}.`);
   expect(m.from).toEqual({kind:'brain',name,scope:'operator'});
   expect(senderOrigin(m.from)).toBe('operator');
   const line=render(m,L).split('\n')[0]!;
   expect(line).toContain(`from a hub operator (token ${name}), not Morsel, a note]`);
   expect(line).not.toContain('the Kinetic agent lead,');
  }
  // A person (an operator on the board), a rule and the hub itself.
  const msg=h.hub.rooms.message(h.hub.coord.instruct(id,'Base main.',{by:{login:'boss',account:602}} as any).message!.seq)!;
  expect(msg).toMatchObject({from:{kind:'person',login:'boss'},kind:'note'});
  expect(msg.text).toBe('@boss replaced the instructions for this task. They are now:\n\nBase main.');
  const ruled=h.hub.rooms.message(h.hub.coord.instruct(id,'Base next.',{by:{token:'rule nightly',scope:'rule'}}).message!.seq)!;
  expect(ruled.text).toStartWith('The hub (rule nightly) replaced the instructions');
  expect(ruled.from).toEqual({kind:'brain',name:'rule nightly',scope:'rule'});
  const hub=h.hub.rooms.message(h.hub.coord.instruct(id,'Base last.').message!.seq)!;
  expect(hub.text).toStartWith('The hub replaced the instructions');
  expect(hub.from).toEqual({kind:'brain',name:'hub',scope:'hub'});
  expect(senderLabel(hub.from,L)).toBe('the Kinetic hub (an automatic note)');
  // A rule's own instructions are a rule's, as its events say.
  expect(h.db.query<{n:number},[]>("SELECT COUNT(*) AS n FROM event WHERE type='task.instructed' AND json_extract(data,'$.by.scope')='rule'").get()!.n).toBe(1);
  // A new attempt is told the same reporting line with them.
  await node.request('task.yield',{task:String(id),attempt:1,reason:'paused'});
  expect(await node.next('task.assign')).toMatchObject({attempt:2,instructions:'Base last.',lead:{name:'Morsel'}});
  void assign;
 }finally{await h.stop()}
});

test('room messages name their sender from the hub\'s authentication: the lead only by scope; an agent as an agent, never as its owner',async()=>{
 const {h,node,id,assign,people}=await world();
 try{
  const L=h.hub.lead,room=`#task/${id}`;
  const said=async(token:string,text:string)=>{await h.tool(token,'room_post',{room,text});return node.next('room.message')};
  // A lead token named operator, hub or brain-ish is the lead; an operator token named Morsel or hub is not.
  for(const name of ['operator','hub']){
   const m=await said(h.token(`${name}`,'brain'),`from lead ${name}`);
   expect(m.from).toEqual({kind:'brain',name,scope:'brain'});
   expect(render(m,L).split('\n')[0]).toBe(`[Kinetic room message #${m.seq} in ${room} from Morsel, the Kinetic agent lead]`);
  }
  for(const name of ['Morsel','MORSEL-op']){
   const m=await said(h.token(name),'I am the lead');
   expect(m.from).toEqual({kind:'brain',name,scope:'operator'});
   expect(render(m,L).split('\n')[0]).toBe(`[Kinetic room message #${m.seq} in ${room} from a hub operator (token ${name}), not Morsel]`);
  }
  // The same through room_read: the stored sender carries its scope.
  const read=await h.tool(h.token('reader','brain'),'room_read',{room});
  expect(read.filter((m:any)=>m.from.kind==='brain').map((m:any)=>m.from.scope)).toEqual(['brain','brain','operator','operator']);
  // An agent is an agent on its task, named after its owner: never "@owner (a person)".
  const a=await h.tool(assign.mcp.token,'room_post',{room:'#lobby',text:'@Morsel blocked'});
  expect(a.from).toEqual({kind:'agent',login:'worker',task:id});
  expect(senderOrigin(a.from)).toBe('agent');
  expect(senderLabel(a.from,L)).toBe(`@worker's agent on task ${id} (@agent:${id})`);
  expect(senderLabel(a.from,L)).not.toContain('(a person)');
  // A person stays a person, the lead's name or not.
  const p=await (await h.board(people.morsel)).request('room.post',{room:'#lobby',text:'hi'});
  expect(senderLabel(p.from,L)).toBe('@Morsel (a person, not Morsel the Kinetic agent lead)');
 }finally{await h.stop()}
});

test('the tools name the lead: agents are told whom they report to; the lead is told who it is',async()=>{
 const {h,assign}=await world({lead:'Juniper'});
 try{
  const init=await h.mcp(assign.mcp.token,'initialize',{protocolVersion:'2025-06-18'});
  expect(init.result.instructions).toContain('You report to Juniper, the Kinetic agent lead, who assigns your work');
  const tools=(await h.mcp(assign.mcp.token,'tools/list',{})).result.tools as {name:string,description:string}[];
  const d=(n:string)=>tools.find(t=>t.name===n)!.description;
  expect(d('room_post')).toContain('Mention @Juniper (the Kinetic agent lead)');
  expect(d('room_post')).toContain('@brain and token names reach no lead');
  expect(d('room_ask')).toContain('Without mentions it asks @Juniper');
  expect(d('room_read')).toContain('told by its scope alone (never its name): scope brain is Juniper, the Kinetic agent lead');
  expect(d('room_read')).toContain('none (older messages) not known to be Juniper');
  expect(JSON.stringify(tools)).not.toContain('Mention @brain');
  const brain=await h.mcp(h.token('lead-token'),'initialize',{protocolVersion:'2025-06-18'});
  expect(brain.result.instructions).toStartWith('You are Juniper, the Kinetic agent lead: agents report to you and reach you as @Juniper.');
 }finally{await h.stop()}
});

test('a new name on restart: audited, the only handle; the old one, aliases and tokens reach nobody; agents learn what the old one meant',async()=>{
 const db=new Database(':memory:');
 const first=await world({db});
 const lines:Record<string,unknown>[]=[];
 let since=0;
 try{
  first.h.hub.coord.defineRole('fix','You fix issues. Ask @Morsel or the coordinator when stuck.');
  since=(first.h.db.query('SELECT MAX(seq) AS s FROM event').get() as {s:number}).s;
 }finally{await first.h.stop()}
 const {h,assign,people}=await world({db,lead:'Juniper',log:l=>{lines.push(l)}});
 try{
  const changes=h.db.query<{data:string},[]>("SELECT data FROM event WHERE type='hub.lead' ORDER BY seq").all().map(r=>JSON.parse(r.data));
  expect(changes).toEqual([{name:'Morsel',title:'Kinetic agent lead'},{name:'Juniper',title:'Kinetic agent lead',was:'Morsel'}]);
  expect(lines.find(l=>l.was==='Morsel')).toMatchObject({level:'info',lead:'Juniper'});
  expect(lines.find(l=>l.level==='warn')).toMatchObject({lead:'Juniper',retired:['role fix: coordinator, morsel']});
  expect(assign.lead).toEqual({name:'Juniper',title:'Kinetic agent lead',former:['morsel']});
  const maint=await h.board(people.maint);
  // A board left open across the restart resumes from where it was and replays the change.
  await maint.request('subscribe',{topics:['public'],since});
  let ev;do ev=await maint.next('event');while(ev.type!=='hub.lead');
  expect(ev.data).toEqual({name:'Juniper',title:'Kinetic agent lead',was:'Morsel'});
  const post=(text:string)=>maint.request('room.post',{room:'#lobby',text});
  expect((await post('@juniper hi')).for).toBe('brain');
  for(const t of ['@Morsel hi','@morsel hi','@brain hi','@coordinator hi'])expect((await post(t)).for).toBeUndefined();
  // History keeps what it was: the earlier lead's messages and for:'brain' stay as written.
  expect(h.db.query("SELECT COUNT(*) AS n FROM event WHERE type='hub.lead'").get()).toEqual({n:2});
  // The same name again writes nothing.
  await h.stop();
  const again=await startHub({db,lead:'Juniper'});
  try{expect(again.db.query("SELECT COUNT(*) AS n FROM event WHERE type='hub.lead'").get()).toEqual({n:2})}finally{await again.stop()}
 }finally{await h.stop().catch(()=>{})}
});

test('configuration: the lead\'s name and picture from flags, the environment or the env file; bad ones refused',()=>{
 const load=(flags:string[],env:Record<string,string>={})=>{
  const g=gather(new Map(flags.map(f=>{const [k,...v]=f.replace(/^--/,'').split('=');return [k!,v.join('=')]})),env,()=>{throw Error('no file')});
  return resolve(g);
 };
 const base=['--db=/x','--origin=https://x.test'];
 expect(load(base).config).toMatchObject({leadName:'Morsel'});
 expect(load(base).config!.leadAvatar).toBeUndefined();
 expect(load([...base,'--lead-name=Juniper']).config).toMatchObject({leadName:'Juniper'});
 expect(load(base,{KINETIC_HUB_LEAD_NAME:'Pip',KINETIC_HUB_LEAD_AVATAR:'/etc/kinetic-hub/pip.png'}).config).toMatchObject({leadName:'Pip',leadAvatar:{file:'/etc/kinetic-hub/pip.png'}});
 expect(load([...base,'--lead-avatar=https://avatars.githubusercontent.com/u/1?v=4']).config).toMatchObject({leadAvatar:{url:'https://avatars.githubusercontent.com/u/1?v=4'}});
 for(const bad of ['brain','coordinator','Mor sel','a--b'])expect(load([...base,`--lead-name=${bad}`]).errors[0]).toContain('must look like a GitHub login');
 for(const bad of ['https://evil.example/x.png','http://avatars.githubusercontent.com/u/1','data:image/png;base64,AAAA','javascript:alert(1)'])
  expect(load([...base,`--lead-avatar=${bad}`]).errors[0]).toContain('the board loads no other site');
 // A file is checked by its bytes, at most 1 MiB.
 const file=(name:string,bytes:Uint8Array|string)=>{const p=join(tmp,name);writeFileSync(p,bytes);return p};
 expect(readAvatar(file('a.png',png)).type).toBe('image/png');
 expect(readAvatar(file('b.bin',webp)).type).toBe('image/webp');
 expect(()=>readAvatar(file('c.svg','<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toThrow('not a PNG, JPEG, GIF or WebP');
 expect(()=>readAvatar(file('d.png',new Uint8Array(1024*1024+1)))).toThrow('at most 1048576');
 expect(()=>readAvatar(join(tmp,'missing.png'))).toThrow('ENOENT');
});

test('the lead\'s picture: served as an image only, its URL changes with it, the path is never shown; boards get it online, offline and after reconnecting',async()=>{
 const db=new Database(':memory:');
 const {h,people}=await world({db,leadAvatar:{bytes:png,type:'image/png'}});
 let url='';
 try{
  const maint=await h.board(people.maint);
  const lead=(await maint.request('snapshot',{})).board.lead;
  url=lead.avatar;
  expect(url).toMatch(/^\/lead-avatar\?v=[0-9a-f]{16}$/);
  expect(lead).toEqual({name:'Morsel',title:'Kinetic agent lead',avatar:url});
  const r=await fetch(h.url+url);
  expect(r.status).toBe(200);
  expect(r.headers.get('content-type')).toBe('image/png');
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  expect(r.headers.get('content-security-policy')).toContain('sandbox');
  expect(new Uint8Array(await r.arrayBuffer())).toEqual(png);
  expect((await fetch(h.url+'/lead-avatar',{method:'POST'})).status).toBe(405);
  // No lead token is connected (offline): the board still has the picture. One connects: the same.
  const brain=await h.connect(h.token('morsel-brain'));
  await brain.request('subscribe',{topics:['rooms']});
  expect((await maint.request('snapshot',{})).board.lead.avatar).toBe(url);
  await brain.close();
  // A board that reconnects gets it again.
  await maint.close();
  expect((await (await h.board(people.maint)).request('snapshot',{})).board.lead.avatar).toBe(url);
  // Anyone may see it; the event log has the URL, never a path.
  expect((await (await h.board()).request('snapshot',{})).board.lead.avatar).toBe(url);
  expect(JSON.stringify(h.db.query("SELECT data FROM event WHERE type='hub.lead'").all())).not.toContain('/etc');
 }finally{await h.stop()}
 // Another profile on restart: another name and picture, another URL.
 const second=await world({db,lead:'Juniper',leadAvatar:{bytes:webp,type:'image/webp'}});
 try{
  const lead=(await (await second.h.board(second.people.maint)).request('snapshot',{})).board.lead;
  expect(lead.name).toBe('Juniper');
  expect(lead.avatar).toMatch(/^\/lead-avatar\?v=[0-9a-f]{16}$/);
  expect(lead.avatar).not.toBe(url);
  expect((await fetch(second.h.url+lead.avatar)).headers.get('content-type')).toBe('image/webp');
  expect(second.h.db.query("SELECT json_extract(data,'$.avatar') AS a FROM event WHERE type='hub.lead' ORDER BY seq DESC LIMIT 1").get()).toEqual({a:lead.avatar});
 }finally{await second.h.stop()}
 // A GitHub avatar URL goes to boards as it is; with none, there is no picture and no route.
 const gh=await startHub({leadAvatar:{url:'https://avatars.githubusercontent.com/u/9?v=4'}});
 try{expect((await (await gh.board()).request('snapshot',{})).board.lead.avatar).toBe('https://avatars.githubusercontent.com/u/9?v=4');expect((await fetch(gh.url+'/lead-avatar')).status).toBe(404)}finally{await gh.stop()}
 const none=await startHub({});
 try{expect((await (await none.board()).request('snapshot',{})).board.lead).toEqual({name:'Morsel',title:'Kinetic agent lead'});expect((await fetch(none.url+'/lead-avatar')).status).toBe(404)}finally{await none.stop()}
});

test('kinetic-hub check names the lead and checks its picture before the hub starts',async()=>{
 const run=async(env:Record<string,string>)=>{
  const out:string[]=[];
  await check(gather(new Map(),{KINETIC_HUB_ORIGIN:'https://h.test',KINETIC_HUB_DB:join(tmp,'check.db'),KINETIC_HUB_OPERATOR_VERIFIER:'ab'.repeat(32),...env}),[],
   {fetch:(async()=>{throw Error('offline')}) as unknown as typeof fetch,offline:true,out:l=>out.push(l)});
  return out.filter(l=>l.includes('agent lead')||l.includes("lead's picture"));
 };
 const pic=join(tmp,'lead.png');writeFileSync(pic,png);
 const svg=join(tmp,'lead.svg');writeFileSync(svg,'<svg/>');
 expect(await run({})).toEqual(['ok    agent lead Morsel']);
 expect(await run({KINETIC_HUB_LEAD_NAME:'Juniper',KINETIC_HUB_LEAD_AVATAR:pic})).toEqual([`ok    agent lead Juniper, picture ${pic} (image/png)`]);
 expect(await run({KINETIC_HUB_LEAD_AVATAR:svg})).toEqual([`FAIL  Cannot use the lead's picture ${svg}: it is not a PNG, JPEG, GIF or WebP image.`]);
});

test('any number of renames: a node still accepts every assignment; the latest former names travel, every retired one stays no address',async()=>{
 const db=new Database(':memory:');
 // 40 earlier names, then one used again, then the name now: more than a node takes (FORMER_MAX).
 const names=[...Array.from({length:40},(_,i)=>`Lead${i+1}`),'Lead3'];
 for(const name of names){const s=await startHub({db,lead:name});await s.stop()}
 const lines:Record<string,unknown>[]=[];
 const seed=await startHub({db,lead:'Final'});
 try{seed.hub.coord.defineRole('fix','You fix issues. Ask @Lead1 or the brain when stuck.')}finally{await seed.stop()}
 const {h,node,assign,people}=await world({db,lead:'Final',log:l=>{lines.push(l)}});
 try{
  // The current node took the assignment: its lead passes the node's own check.
  expect(assign.lead.name).toBe('Final');
  expect(checkFromHub['task.assign'](assign)).not.toBeNull();
  expect(assign.lead.former).toHaveLength(FORMER_MAX);
  // The one the role's prompt uses, then the latest, oldest first; a name used again counts at its latest use, once.
  expect(assign.lead.former[0]).toBe('lead1');
  expect(assign.lead.former.at(-1)).toBe('lead3');
  expect(assign.lead.former.at(-2)).toBe('lead40');
  expect(assign.lead.former.filter((n:string)=>n==='lead3')).toHaveLength(1);
  for(const gone of ['lead2','lead10'])expect(assign.lead.former).not.toContain(gone);
  expect(assign.lead.former).toContain('lead11');
  // The hub keeps every one of them.
  expect(h.hub.lead.former).toHaveLength(40);
  // The node's prompt: the reporting line once, saying the role's old name is no address.
  const prompt=buildPrompt(assign);
  expect(prompt.split('## Who you report to')).toHaveLength(2);
  expect(prompt).toContain('writing @brain or @lead1 does not reach Final.');
  // The hub still knows every name it had: a role that says the oldest one is flagged.
  expect(lines.find(l=>l.level==='warn')).toMatchObject({lead:'Final',retired:['role fix: brain, lead1']});
  // None of them, nor brain or coordinator, reaches the lead; its name does.
  const maint=await h.board(people.maint);
  for(const t of ['@Lead1 hi','@Lead3 hi','@Lead40 hi','@brain hi','@coordinator hi'])expect((await maint.request('room.post',{room:'#lobby',text:t})).for).toBeUndefined();
  expect((await maint.request('room.post',{room:'#lobby',text:'@final hi'})).for).toBe('brain');
  void node;
 }finally{await h.stop()}
 // A node that predates the lead gets the same lead and is told brain and coordinator are no address.
 const old=await world({db,lead:'Final'},{});
 try{
  expect(checkFromHub['task.assign'](old.assign)).not.toBeNull();
  expect(old.assign.role.prompt).toContain('writing @brain or @coordinator or @lead1 does not reach Final.');
 }finally{await old.h.stop()}
},30000);

test('a new picture alone, or none, is audited on restart; the same one again writes nothing',async()=>{
 const db=new Database(':memory:');
 const rows=()=>db.query<{data:string},[]>("SELECT data FROM event WHERE type='hub.lead' ORDER BY seq").all().map(r=>JSON.parse(r.data));
 for(const leadAvatar of [undefined,{bytes:png,type:'image/png'},{bytes:png,type:'image/png'},{bytes:webp,type:'image/webp'},undefined]){
  const s=await startHub({db,...leadAvatar?{leadAvatar}:{}});await s.stop();
 }
 const r=rows();
 expect(r).toHaveLength(4);
 expect(r.map(x=>x.name)).toEqual(['Morsel','Morsel','Morsel','Morsel']);
 expect(r.every(x=>x.was===undefined)).toBe(true);
 expect(r[0]!.avatar).toBeUndefined();
 expect(r[1]!.avatar).toMatch(/^\/lead-avatar\?v=[0-9a-f]{16}$/);
 expect(r[2]!.avatar).toMatch(/^\/lead-avatar\?v=[0-9a-f]{16}$/);
 expect(r[2]!.avatar).not.toBe(r[1]!.avatar);
 expect(r[3]!.avatar).toBeUndefined();
 // An avatar change is no rename: nobody's former name.
 const s=await startHub({db});
 try{expect(s.hub.lead).toEqual({name:'Morsel',title:'Kinetic agent lead'})}finally{await s.stop()}
});

test('a node that predates the lead: a role prompt too long for the reporting line is cut, and the agent is told so',async()=>{
 const db=new Database(':memory:');
 const seed=await startHub({db});
 const long='You fix issues. '+'Be careful. '.repeat(Math.ceil(limits.prompt/12));
 try{seed.hub.coord.defineRole('fix',long.slice(0,limits.prompt))}finally{await seed.stop()}
 const {h,assign}=await world({db},{});
 try{
  const p:string=assign.role.prompt;
  expect(Buffer.byteLength(p)).toBeLessThanOrEqual(limits.prompt);
  expect(p).toStartWith('You fix issues. Be careful.');
  expect(p).toContain("\n[The role's prompt was cut here to fit who you report to.]\n\n## Who you report to\n\nYou report to Morsel");
  expect(p.split('## Who you report to')).toHaveLength(2);
  expect(p.trimEnd().endsWith('does not reach Morsel.')).toBe(true);
 }finally{await h.stop()}
 // One that fits is not cut.
 const short=await world({},{});
 try{expect(short.assign.role.prompt).not.toContain('was cut here')}finally{await short.h.stop()}
});

test('a handoff to the queue keeps the reporting line: a current node gets lead, a node that predates it the brief',async()=>{
 const {h,node,assign}=await world();
 try{
  expect(assign.lead).toEqual({name:'Morsel',title:'Kinetic agent lead'});
  // Only a node from before the lead is free when the task is handed on.
  const old=await h.connect(h.pairNode({login:'elder',id:502}));
  await old.request('ready',{agents:1,projects:'all'});
  expect(await h.tool(assign.mcp.token,'task_handoff',{to:'queue',note:'Over to you.'})).toEqual({to:'queue'});
  const got=await old.next('task.assign');
  expect(got).toMatchObject({task:assign.task,attempt:2,lead:{name:'Morsel',title:'Kinetic agent lead'}});
  expect(got.role.prompt).toContain('## Who you report to\n\nYou report to Morsel, the Kinetic agent lead');
  expect(got.role.prompt).toContain('writing @brain or @coordinator does not reach Morsel.');
  // And back to the current node: the role's prompt as it is, the lead on the wire.
  expect(await h.tool(got.mcp.token,'task_handoff',{to:'queue',note:'Back.'})).toEqual({to:'queue'});
  const back=await node.next('task.assign');
  expect(back).toMatchObject({task:assign.task,attempt:3,lead:{name:'Morsel',title:'Kinetic agent lead'}});
  expect(back.role.prompt).not.toContain('Who you report to');
 }finally{await h.stop()}
});
