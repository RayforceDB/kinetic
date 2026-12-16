import {test,expect,afterAll} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fakeGitHub,startHub} from './testing';
import {gather,resolve} from './config';
import {readAvatar} from './server';
import {check} from './setup';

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
  expect(()=>h.hub.rooms.post({kind:'brain',name:'x',key:'t:x'},'#lobby','x',{mentions:['not a login']})).toThrow('Mentions are Morsel, LOGIN or agent:TASK');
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

test('instruction changes pushed to a working agent say who made them: the lead, an operator or the hub',async()=>{
 const {h,node,id}=await world();
 try{
  const lead=h.token('morsel-brain');
  await h.tool(lead,'task_instruct',{task:String(id),instructions:'Base dev.'});
  const first=await node.next('room.message');
  expect(first).toMatchObject({from:{kind:'brain',name:'morsel-brain'}});
  expect(first.text).toBe('Morsel, the Kinetic agent lead, gave instructions for this task:\n\nBase dev.');
  const msg=h.hub.rooms.message(h.hub.coord.instruct(id,'Base main.',{by:{login:'boss',account:602}} as any).message!.seq)!;
  expect(msg).toMatchObject({from:{kind:'person',login:'boss'},kind:'note'});
  expect(msg.text).toBe('@boss replaced the instructions for this task. They are now:\n\nBase main.');
  expect(h.hub.rooms.message(h.hub.coord.instruct(id,'Base next.',{by:{token:'rule nightly',scope:'brain'}}).message!.seq)!.text).toStartWith('The hub (rule nightly) replaced the instructions');
  // A new attempt is told the same reporting line with them.
  await node.request('task.yield',{task:String(id),attempt:1,reason:'paused'});
  expect(await node.next('task.assign')).toMatchObject({attempt:2,instructions:'Base next.',lead:{name:'Morsel'}});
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
  expect(d('room_read')).toContain('kind brain is Juniper, the Kinetic agent lead');
  expect(JSON.stringify(tools)).not.toContain('Mention @brain');
  const brain=await h.mcp(h.token('lead-token'),'initialize',{protocolVersion:'2025-06-18'});
  expect(brain.result.instructions).toStartWith('You are Juniper, the Kinetic agent lead: agents report to you and reach you as @Juniper.');
 }finally{await h.stop()}
});

test('a new name on restart: audited, the only handle; the old one, aliases and tokens reach nobody; agents learn what the old one meant',async()=>{
 const db=new Database(':memory:');
 const first=await world({db});
 const lines:Record<string,unknown>[]=[];
 try{
  first.h.hub.coord.defineRole('fix','You fix issues. Ask @Morsel or the coordinator when stuck.');
 }finally{await first.h.stop()}
 const {h,assign,people}=await world({db,lead:'Juniper',log:l=>{lines.push(l)}});
 try{
  const changes=h.db.query<{data:string},[]>("SELECT data FROM event WHERE type='hub.lead' ORDER BY seq").all().map(r=>JSON.parse(r.data));
  expect(changes).toEqual([{name:'Morsel',title:'Kinetic agent lead'},{name:'Juniper',title:'Kinetic agent lead',was:'Morsel'}]);
  expect(lines.find(l=>l.was==='Morsel')).toMatchObject({level:'info',lead:'Juniper'});
  expect(lines.find(l=>l.level==='warn')).toMatchObject({lead:'Juniper',retired:['role fix: coordinator, morsel']});
  expect(assign.lead).toEqual({name:'Juniper',title:'Kinetic agent lead',former:['morsel']});
  const maint=await h.board(people.maint);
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
