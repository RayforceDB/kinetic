import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {admin} from './admin';
import {createToken,listTokens,tokenName} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// The lead's GitHub avatar (HUB.md, The lead's avatar): a lead token may carry a GitHub login; each
// message a token posts records its scope ('lead' or 'operator') and, for a lead with a login, the login
// it had then. Routing never looks at either. The logins here are fixtures, not anyone's lead.

const repo='octo/project';
const LOGIN='example-lead',OTHER='other-lead';
async function world(db?:Database){
 const fake=fakeGitHub();
 fake.addRepo(7,{id:100,full_name:repo});
 const h=await startHub({fake,operators:['boss'],...db?{db}:{}});
 if(!db)h.db.run('INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (100,?,7,1,0)',[repo]);
 h.hub.coord.addProject(repo);
 return h;
}
const hashOf=(db:Database,name:string)=>db.query<{hash:string},[string]>('SELECT hash FROM token WHERE name=?').get(name)?.hash;
const events=(db:Database,type:string)=>db.query<{subject:string,data:string},[string]>('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
const cli=(db:Database,args:string[],flags:Record<string,string>={},reach?:Parameters<typeof admin>[5])=>{
 const out:string[]=[],err:string[]=[];
 return admin(db,'token',args,new Map(Object.entries(flags)),{out:l=>out.push(l),err:l=>err.push(l)},reach).then(code=>({code,out,err}));
};
const via=(h:StartedHub)=>async(tool:string,args:Record<string,unknown>,token:string)=>{
 const r=await h.mcp(token,'tools/call',{name:tool,arguments:args});
 return {ok:!r.result.isError,text:r.result.content[0].text};
};
// The room.message events a board has been sent, by seq.
const heard=(b:BusClient)=>new Map((b.seen('event') as {seq:number,type:string,data:any}[]).filter(e=>e.type==='room.message').map(e=>[e.seq,e.data.from]));

test('the command line sets and clears a lead token\'s GitHub login, keeping the token; operators and bad logins are refused',async()=>{
 const h=await world();
 try{
  // Offline: written to the database, with an audit event.
  const made=await cli(h.db,['create','pilot'],{lead:'true',github:LOGIN});
  expect(made.code).toBe(0);
  const bearer=made.out.at(-1)!,hash=hashOf(h.db,'pilot');
  expect(listTokens(h.db).find(t=>t.name==='pilot')).toMatchObject({scope:'lead',github:LOGIN});
  expect(events(h.db,'token.created').at(-1)).toEqual({subject:'pilot',scope:'lead',github:LOGIN});
  // Refused: an operator token, a URL, an image, a missing value; nothing is written.
  expect(await cli(h.db,['create','admin2'],{github:LOGIN})).toMatchObject({code:1,err:['Only a lead token has a GitHub login: add --lead.']});
  for(const bad of [`https://github.com/${LOGIN}`,`https://avatars.githubusercontent.com/${LOGIN}`,`${LOGIN}.png`,'-dash','a--b','x'.repeat(40)]){
   const r=await cli(h.db,['create','bad'],{lead:'true',github:bad});
   expect(r.code).toBe(1);
   expect(r.err.at(-1)).toContain('A GitHub login is');
   expect((await cli(h.db,['github','pilot',bad])).code).toBe(1);
  }
  expect((await cli(h.db,['create','bad'],{lead:'true',github:'true'})).code).toBe(2);
  expect(h.db.query("SELECT 1 FROM token WHERE name IN ('admin2','bad')").all()).toEqual([]);
  createToken(h.db,'admin');
  const op=await cli(h.db,['github','admin',LOGIN]);
  expect(op.code).toBe(1);
  expect(op.err.at(-1)).toBe('admin is an operator token: only a lead token has a GitHub login');
  expect((await cli(h.db,['github','nobody',LOGIN])).err.at(-1)).toBe('No token nobody');
  expect((await cli(h.db,['github','pilot'])).code).toBe(2);
  expect((await cli(h.db,['github','pilot',LOGIN],{clear:'true'})).code).toBe(2);
  // Changed and cleared on the existing token: same name, same hash, the same bearer still works.
  expect((await cli(h.db,['github','pilot',OTHER])).code).toBe(0);
  expect((await cli(h.db,['github','pilot',OTHER])).err.at(-1)).toBe(`pilot already has GitHub login ${OTHER}.`);
  expect((await cli(h.db,['github','pilot'],{clear:'true'})).code).toBe(0);
  expect(events(h.db,'token.github')).toEqual([{subject:'pilot',github:OTHER},{subject:'pilot',github:null}]);
  expect(hashOf(h.db,'pilot')).toBe(hash);
  expect(tokenName(h.db,bearer)).toBe('pilot');
  expect(listTokens(h.db).find(t=>t.name==='pilot')).toMatchObject({scope:'lead',github:null});
  // Through the running hub (its MCP), so the events stream live; the token still authenticates on the bus.
  const watcher=await h.connect(h.token('watcher'));
  await watcher.request('subscribe',{topics:['all']});
  expect((await cli(h.db,['github','pilot',LOGIN],{},via(h))).code).toBe(0);
  for(;;){const e=await watcher.next('event');if(e.type==='token.github'){expect(e).toMatchObject({subject:'pilot',data:{github:LOGIN,by:{scope:'operator'}}});break}}
  expect((await cli(h.db,['create','pilot2'],{lead:'true',github:OTHER},via(h))).code).toBe(0);
  expect(listTokens(h.db).find(t=>t.name==='pilot2')).toMatchObject({scope:'lead',github:OTHER});
  expect((await cli(h.db,['github','admin',LOGIN],{},via(h))).err.at(-1)).toContain('only a lead token has a GitHub login');
  expect(hashOf(h.db,'pilot')).toBe(hash);
  const lead=await h.connect(bearer);
  await lead.request('subscribe',{topics:['rooms']});
  expect((await cli(h.db,['list'])).out).toContainEqual(expect.stringMatching(new RegExp(`^pilot\\tlead\\t.*\\tgithub ${LOGIN}$`)));
 }finally{await h.stop()}
});

test('MCP: token_create {github} for lead tokens only, token_github for operators only',async()=>{
 const h=await world();
 try{
  const op=h.token('admin'),lead=createToken(h.db,'pilot',Date.now(),'lead');
  expect(await h.tool(op,'token_create',{name:'second',scope:'lead',github:LOGIN})).toMatchObject({name:'second',scope:'lead',github:LOGIN,token:expect.stringMatching(/^kht_/)});
  expect(await h.tool(lead,'token_create',{name:'third',scope:'lead',github:OTHER})).toMatchObject({scope:'lead',github:OTHER});
  await expect(h.tool(op,'token_create',{name:'ops',scope:'operator',github:LOGIN})).rejects.toThrow('Only a lead token has a GitHub login');
  await expect(h.tool(op,'token_create',{name:'url',scope:'lead',github:`https://github.com/${LOGIN}`})).rejects.toThrow('A GitHub login is');
  expect(events(h.db,'token.created').filter(e=>e.subject==='second')).toEqual([{subject:'second',scope:'lead',github:LOGIN,by:{token:'admin',scope:'operator'}}]);
  const hash=hashOf(h.db,'pilot');
  expect(await h.tool(op,'token_github',{name:'pilot',github:LOGIN})).toEqual({name:'pilot',github:LOGIN,changed:true});
  expect(await h.tool(op,'token_github',{name:'pilot',github:null})).toEqual({name:'pilot',github:null,changed:true});
  await expect(h.tool(op,'token_github',{name:'admin',github:LOGIN})).rejects.toThrow('only a lead token has a GitHub login');
  await expect(h.tool(lead,'token_github',{name:'pilot',github:LOGIN})).rejects.toThrow('Operator scope required');
  expect(events(h.db,'token.github')).toEqual([{subject:'pilot',github:LOGIN,by:{token:'admin',scope:'operator'}},{subject:'pilot',github:null,by:{token:'admin',scope:'operator'}}]);
  expect(hashOf(h.db,'pilot')).toBe(hash);
  expect(tokenName(h.db,lead)).toBe('pilot');
  expect(await h.tool(lead,'rooms_list')).toBeDefined();
 }finally{await h.stop()}
});

test('messages record the token\'s scope and the lead\'s login; hub notes, for and routing are as before; the login is no address',async()=>{
 const h=await world();
 try{
  const lead=createToken(h.db,'pilot',Date.now(),'lead',LOGIN),op=h.token('admin');
  const maint=await h.board(h.signIn('maint',601));
  expect((await h.tool(lead,'room_post',{room:'#lobby',text:'Working on it.'})).from).toEqual({kind:'brain',name:'pilot',scope:'lead',github:LOGIN});
  expect((await h.tool(op,'room_post',{room:'#lobby',text:'Noted.'})).from).toEqual({kind:'brain',name:'admin',scope:'operator'});
  // A lead token without a login: scope only.
  const bare=createToken(h.db,'bare',Date.now(),'lead');
  expect((await h.tool(bare,'room_post',{room:'#lobby',text:'Here.'})).from).toEqual({kind:'brain',name:'bare',scope:'lead'});
  // The lead never addresses itself; a person's @lead and @brain reach it; the hub's hint is as it was.
  expect((await h.tool(lead,'room_post',{room:'#lobby',text:'@lead noted'})).for).toBeUndefined();
  expect((await maint.request('room.post',{room:'#lobby',text:'@lead thoughts?'})).for).toBe('brain');
  expect((await maint.request('room.post',{room:'#lobby',text:'@brain thoughts?'})).for).toBe('brain');
  const hint=h.db.query<{data:string},[]>("SELECT data FROM event WHERE type='room.message' AND json_extract(data,'$.from.name')='hub'").get()!;
  expect(JSON.parse(hint.data).from).toEqual({kind:'brain',name:'hub'});
  // The login is not an address: mentioning it is mentioning a person, not the lead.
  const named=await maint.request('room.post',{room:'#lobby',text:`@${LOGIN} are you there?`});
  expect(named.for).toBeUndefined();
  expect(named.mentions).toEqual([LOGIN]);
  expect(await maint.request('room.route',{room:'#lobby',text:`@${LOGIN} hello`})).toMatchObject({lead:false,agents:[]});
  // An approval reply from the command line, with and without a running hub, is an operator's.
  const n=h.pairNode({login:'worker',id:501}),node=await h.connect(n);
  await node.request('ready',{agents:1,projects:'all'});
  h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix',authorId:42});
  const assign=await node.next('task.assign');
  const ask=async()=>(await h.tool(assign.mcp.token,'approval_request',{text:'May I?',wait_seconds:0})).request;
  const first=await ask();
  expect(await admin(h.db,'approve',[String(first)],new Map(),{out:()=>{},err:()=>{}},via(h))).toBe(0);
  const replies=()=>h.db.query<{data:string},[]>("SELECT data FROM event WHERE type='room.message' AND json_extract(data,'$.kind')='approval.reply' ORDER BY seq").all().map(r=>JSON.parse(r.data).from);
  expect(replies().at(-1)).toMatchObject({kind:'brain',scope:'operator'});
  expect(replies().at(-1).github).toBeUndefined();
  const second=await ask();
  expect(await admin(h.db,'deny',[String(second)],new Map(),{out:()=>{},err:()=>{}},async()=>null)).toBe(0);
  expect(replies().at(-1)).toEqual({kind:'brain',name:'operator',scope:'operator'});
 }finally{await h.stop()}
});

test('a change or clear reaches only later messages, on a connected board too; a restart and a replaying board bring back what was recorded',async()=>{
 const db=new Database(':memory:');
 let h=await world(db);
 const lead=createToken(db,'pilot',Date.now(),'lead',LOGIN),op=h.token('admin');
 let ids:number[];
 try{
  const board=await h.board();
  await board.request('subscribe',{topics:['public','rooms']});
  const say=async(text:string)=>(await h.tool(lead,'room_post',{room:'#lobby',text})).seq as number;
  const before=await say('with the first login');
  await h.tool(op,'token_github',{name:'pilot',github:OTHER});
  const changed=await say('with the second');
  await h.tool(op,'token_github',{name:'pilot',github:null});
  const cleared=await say('with none');
  ids=[before,changed,cleared];
  await Bun.sleep(100);
  const live=heard(board);
  expect(ids.map(s=>live.get(s))).toEqual([
   {kind:'brain',name:'pilot',scope:'lead',github:LOGIN},
   {kind:'brain',name:'pilot',scope:'lead',github:OTHER},
   {kind:'brain',name:'pilot',scope:'lead'},
  ]);
  // Reading the room again: each message keeps what it recorded.
  const read=await board.request('room.read',{room:'#lobby'});
  expect(ids.map(s=>read.messages.find((m:any)=>m.seq===s).from.github)).toEqual([LOGIN,OTHER,undefined]);
 }finally{await h.stop()}
 // The hub restarts on the same database; a board that only replays events sees the same, and the
 // lead's same bearer token still authenticates.
 h=await world(db);
 try{
  const board=await h.board();
  await board.request('subscribe',{topics:['public','rooms'],since:0});
  await Bun.sleep(100);
  const replayed=heard(board);
  expect(ids.map(s=>replayed.get(s)?.github)).toEqual([LOGIN,OTHER,undefined]);
  expect(ids.map(s=>replayed.get(s)?.scope)).toEqual(['lead','lead','lead']);
  expect(tokenName(db,lead)).toBe('pilot');
  await h.connect(lead);
 }finally{await h.stop()}
});
