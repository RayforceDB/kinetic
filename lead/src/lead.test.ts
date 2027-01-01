import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,test} from 'bun:test';
import {farewell,pending,turnText,worth,type HubEvent} from './digest';
import {feed,hubVersion,playbook} from './hub';
import {lead,type LeadOptions,type State} from './lead';
import {claude,gate,prefix,subscriptionEnv,type Turn} from './model';
import {startHub} from '../../src/hub/testing';
import {createToken} from '../../src/hub/tokens';

const ev=(seq:number,type:string,data:any={},subject='x'):HubEvent=>({seq,ts:0,type,subject,data});
const ask=(seq:number,text='?')=>ev(seq,'room.message',{for:'brain',kind:'question',from:{kind:'person',name:'bo'},text},'#o/r/1');
const until=async(f:()=>unknown,ms=5000)=>{const end=Date.now()+ms;while(!await f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}};

test('what is the lead\'s: questions now, notices and people\'s news soon, the rest never',()=>{
 expect(worth(ask(1))).toBe('now');
 expect(worth(ev(1,'room.message',{for:'lead',kind:'message',from:{kind:'agent',name:'a'}}))).toBe('soon');
 expect(worth(ev(1,'room.message',{kind:'question',from:{kind:'person'}}))).toBeNull();
 expect(worth(ev(1,'item.commented',{by:'frank',comment:{kinetic:false}}))).toBe('soon');
 for(const d of [{by:'x[bot]',comment:{}},{by:'frank',comment:{kinetic:true}}])expect(worth(ev(1,'item.commented',d))).toBeNull();
 expect(worth(ev(1,'action.automerge',{error:'no'}))).toBe('soon');
 expect(worth(ev(1,'task.abandoned',{failures:3,repo:'o/r',number:1,role:'verify'}))).toBe('soon');
 for(const t of ['action.automerge','hub.capacity','draft.revised','item.checks'])expect(worth(ev(1,t))).toBeNull();
});

test('a batch says each notice once: the newest listing, no blocker that is over',()=>{
 const l=(seq:number)=>ev(seq,'hub.underused',{top:[{repo:'o/r',number:seq}]});
 expect(pending([l(1),ev(2,'hub.actionable'),l(3),ev(4,'hub.actionable'),ev(5,'hub.action_end',{id:2}),ev(6,'hub.reconcile'),ev(7,'hub.reconcile')]).map(e=>e.seq)).toEqual([3,4,7]);
});

test('a loop round whose task ended is the lead\'s soon, unless its settlement is in the same batch; the ledger\'s records are not news',()=>{
 const ended=(seq:number,round:number,key='speed')=>ev(seq,'loop.round_ended',{key,round,task:10+round},`loop:${key}`);
 const settled=(seq:number,round:number,key='speed')=>ev(seq,'loop.settled',{key,round},`loop:${key}`);
 expect(worth(ended(1,0))).toBe('soon');
 expect(worth(settled(1,0))).toBe('kept');
 expect(worth(ev(1,'loop.registered',{key:'speed',round:0},'loop:speed'))).toBeNull();
 // Settled later in the batch: over. Another round, another loop, or a wake after the settlement (the task ran again): said.
 expect(pending([ended(1,0),ended(2,0,'other'),settled(3,0),ended(4,1),ended(5,0)]).map(e=>e.seq)).toEqual([2,4,5]);
});

test('a turn is bounded and says what it leaves out',()=>{
 const long=turnText(Array.from({length:40},(_,i)=>ask(i+10,'y'.repeat(9000))));
 expect(long.length).toBeLessThan(65_000);
 expect(long).toContain('events_since {since: 9}');
 expect(turnText([ask(1)],{fresh:true,again:true})).toMatch(/remembers nothing[\s\S]*cut short/);
});

test('observing, only reads run; acting, everything but access to the hub',async()=>{
 const refused:string[]=[],o={} as any,see=gate('observe',t=>refused.push(t)),act=gate('act');
 const may=async(g:typeof see,t:string,input={})=>(await g(t,input,o))!.behavior;
 expect(await may(see,prefix+'backlog')).toBe('allow');
 expect(await may(see,prefix+'lead_actions')).toBe('allow');
 expect(await may(see,prefix+'lead_actions',{ack:3})).toBe('deny');
 expect(await may(see,prefix+'item_give')).toBe('deny');
 expect(refused).toEqual(['lead_actions','item_give']);
 expect(await may(act,prefix+'item_give')).toBe('allow');
 for(const t of [prefix+'token_create','Bash','mcp__other__x'])expect(await may(act,t)).toBe('deny');
 expect(subscriptionEnv({ANTHROPIC_API_KEY:'k',KINETIC_LEAD_TOKEN:'t',HOME:'/h'})).toEqual({HOME:'/h',ENABLE_TOOL_SEARCH:'false'} as any);
});

// The SDK's stream, scripted: each user message is answered with the next list of messages.
function scripted(turns:any[][]){
 const got:string[]=[],options:any[]=[];
 const query=((p:any)=>{
  options.push(p.options);
  const g=(async function*(){for await(const m of p.prompt){got.push(m.message.content);for(const x of turns.shift()??[])yield {session_id:'s1',...x}}})();
  return Object.assign(g,{close(){}});
 }) as any;
 return {query,got,options};
}
const said=(o={})=>({type:'assistant',message:{usage:{input_tokens:10,cache_read_input_tokens:90,output_tokens:5},content:[{type:'tool_use',name:prefix+'backlog'}]},...o});
const base={url:'https://hub.test',token:'secret',mode:'observe' as const,cwd:'/tmp',env:{}};

test('turns share one session; the token stays off the command line; limits and a missing sign-in are told apart',async()=>{
 const f=scripted([[said(),{type:'result',subtype:'success',is_error:false,result:'Fine.'}],
  [{type:'rate_limit_event',rate_limit_info:{status:'rejected',resetsAt:2000}},{type:'result',subtype:'success',is_error:true,result:'limit'}],
  [said({error:'authentication_failed'}),{type:'result',subtype:'error_during_execution',is_error:true,errors:['x']}],
  [{type:'result',subtype:'error_max_turns',is_error:true,errors:[]}]]);
 const m=claude({...base,query:f.query},{system:'S',resume:'s0'});
 expect(await m.turn('a')).toEqual({outcome:'done',session:'s1',context:105,calls:['backlog'],text:'Fine.'});
 expect(await m.turn('b')).toMatchObject({outcome:'limit',until:2_000_000});
 expect(await m.turn('c')).toMatchObject({outcome:'signin'});
 expect(await m.turn('d')).toMatchObject({outcome:'cut'});
 m.close();
 expect(f.options).toHaveLength(1);
 expect(f.options[0]).toMatchObject({tools:[],settingSources:[],resume:'s0',mcpServersDelivery:'initialize'});
 expect(f.got.slice(0,4)).toEqual(['a','b','c','d']);
},2000);

function loop(answer:(text:string,n:number)=>Partial<Turn>|Promise<Partial<Turn>>,o:Partial<LeadOptions>={},state:State={seq:0}){
 const turns:string[]=[],starts:any[]=[],status:any[]=[],disk={state};
 const l=lead({load:()=>disk.state,save:s=>{disk.state=structuredClone(s)},system:async()=>'S',status:s=>status.push(s),batchMs:20,questionMs:1,retryMs:10,
  start:s=>{starts.push(s);return {async turn(t){turns.push(t);return {outcome:'done',session:'s1',context:10,calls:[],text:'',...await answer(t,turns.length)} as Turn},close(){}}},...o});
 return {l,turns,starts,status,disk};
}

test('events become one turn; what arrives meanwhile is the next; the place is kept only once a turn ended',async()=>{
 let go!:()=>void;const held=new Promise<void>(r=>{go=r});
 const w=loop(async(_,n)=>{if(n===1)await held;return {}});
 w.l.event(ev(1,'item.opened',{by:'bo'}));w.l.event(ev(2,'item.opened',{by:'al'}));w.l.event(ev(2,'item.opened',{by:'al'}));
 await until(()=>w.turns.length===1);
 expect(w.turns[0]).toContain('2 events');
 w.l.event(ask(5));
 expect(w.disk.state).toMatchObject({seq:0,again:true});
 go();await until(()=>w.turns.length===2);
 expect(w.turns[1]).toContain('#5');
 await until(()=>w.disk.state.seq===5&&!w.disk.state.again);
 expect(w.starts).toHaveLength(1);
 await w.l.stop();
});

test('a stop in the middle of a turn tells its events again at the next start, in the same session',async()=>{
 const w=loop(()=>new Promise(()=>{}),{},{seq:3,session:'s0'});
 w.l.event(ask(4));await until(()=>w.turns.length===1);
 void w.l.stop();
 const x=loop(()=>({}),{},w.disk.state);
 expect(x.l.since()).toBe(3);
 x.l.event(ask(4));await until(()=>x.disk.state.seq===4);
 expect(x.turns[0]).toContain('cut short');
 expect(x.starts[0].resume).toBe('s0');
 await x.l.stop();
});

test('at the usage limit the hub is told until when, no event is lost and nothing runs before then',async()=>{
 let t=1_000_000;
 const w=loop((_,n)=>n===1?{outcome:'limit',until:t+3_600_000} as any:{},{now:()=>t});
 w.l.event(ask(1));await until(()=>w.status.length===1);
 expect(w.status[0]).toEqual({state:'unavailable',reason:'usage limit',retry_at:t+3_605_000});
 w.l.event(ask(2));await Bun.sleep(60);
 expect(w.turns).toHaveLength(1);
 t+=3_605_000;w.l.event(ask(3));
 await until(()=>w.turns.length===2);
 expect(w.turns[1]).toContain('3 events');
 await until(()=>w.status.length===2);expect(w.status[1]).toEqual({state:'ok'});
 await w.l.stop();
});

test('a session that fails twice is given up, and one grown long is followed by a fresh one',async()=>{
 const w=loop((_,n)=>n<3?{outcome:'failed',why:'no such session'} as any:{context:200_000,session:'s2'},{},{seq:0,session:'gone'});
 w.l.event(ask(1));await until(()=>w.disk.state.seq===1);
 expect(w.starts.map(s=>s.resume)).toEqual(['gone','gone',undefined]);
 expect(w.turns[2]).toContain('remembers nothing');
 w.l.event(ask(2));await until(()=>w.disk.state.seq===2);
 expect(w.starts.at(-1).resume).toBeUndefined();expect(w.starts).toHaveLength(4);
 await w.l.stop();
});

test('a session grown long has a last turn to keep what it learned; at a limit it waits for that turn',async()=>{
 let limited=true;
 const w=loop(t=>t===farewell?limited?{outcome:'limit',until:null} as any:{context:200_100}:{context:200_000},{});
 w.l.event(ask(1));await until(()=>w.turns.length===2);
 expect(w.turns[1]).toBe(farewell);
 await Bun.sleep(20);
 // Its events are dealt with, and it goes on until it could say goodbye.
 expect(w.disk.state).toMatchObject({seq:1,again:false,session:'s1'});
 limited=false;
 w.l.event(ask(2));await until(()=>w.disk.state.session===undefined);
 expect(w.turns).toHaveLength(4);expect(w.starts).toHaveLength(1);
 w.l.event(ask(3));await until(()=>w.starts.length===2);
 expect(w.starts[1].resume).toBeUndefined();expect(w.turns[4]).toContain('remembers nothing');
 await w.l.stop();
});

test('a hub of another version gets a new session of the same conversation, before the next turn; the same version does not',async()=>{
 let version:string|undefined='1';const told:any[]=[];
 const w=loop(()=>({}),{version:async()=>version,started:s=>told.push(s)});
 w.l.online();await until(()=>w.starts.length===1);
 w.l.event(ask(1));await until(()=>w.disk.state.seq===1);
 w.l.online();w.l.event(ask(2));await until(()=>w.disk.state.seq===2);
 expect(w.starts).toHaveLength(1);
 // Not told which version it is: asked again the next time.
 version=undefined;w.l.online();w.l.event(ask(3));await until(()=>w.disk.state.seq===3);
 expect(w.starts).toHaveLength(1);
 version='2';w.l.event(ask(4));await until(()=>w.disk.state.seq===4);
 expect(w.starts.map(s=>s.resume)).toEqual([undefined,'s1']);expect(w.turns).toHaveLength(4);
 expect(told.at(-1)).toMatchObject({hub:'2'});
 await w.l.stop();
});

test('the hub is told which messages a turn deals with, where somebody waits, and when it is over',async()=>{
 const told:number[][]=[];
 const w=loop(()=>({}),{answering:m=>told.push(m)});
 w.l.event(ask(1));await until(()=>w.disk.state.seq===1);
 expect(told).toEqual([[1],[]]);
 await w.l.stop();
});

test('a restart waits for the turn under way, or cuts it and tells its events again; idle, it is done at once',async()=>{
 let go!:()=>void;const held=new Promise<void>(r=>{go=r});
 const w=loop(async(_,n)=>{if(n===1)await held;if(n===3)await new Promise(()=>{});return {}});
 const restart=(seq:number,now=false)=>w.l.event(ev(seq,'lead.restart',{now},'lead'));
 w.l.event(ask(1));await until(()=>w.turns.length===1);
 restart(2);w.l.event(ask(3));await Bun.sleep(20);
 expect(w.starts).toHaveLength(1);
 go();await until(()=>w.disk.state.seq===3);
 expect(w.starts).toHaveLength(2);expect(w.turns).toHaveLength(2);
 w.l.event(ask(4));await until(()=>w.turns.length===3);
 restart(5,true);await until(()=>w.disk.state.seq===5);
 expect(w.starts).toHaveLength(3);expect(w.turns[3]).toContain('cut short');expect(w.turns[3]).toContain('#4');
 restart(6);await until(()=>w.starts.length===4);
 expect(w.turns).toHaveLength(4);
 await w.l.stop();
});

test('with a real hub: a restart reaches the lead once, and the hub shows when it started',async()=>{
 const h=await startHub({operators:['boss']}),token=createToken(h.db,'claude',Date.now(),'lead'),advisor=createToken(h.db,'morsel',Date.now(),'advisor');
 const boss=await h.board(h.signIn('boss',5)),view=()=>h.tool(advisor,'lead_status') as Promise<any>;
 let starts=0,f!:ReturnType<typeof feed>,held:Promise<void>|null=null,go=()=>{};
 const l=lead({load:()=>({standalone:true}),save:()=>{},status:()=>{},batchMs:20,questionMs:1,system:()=>playbook(h.url,token,fetch,true),version:()=>hubVersion(h.url,token,fetch,true),
  started:s=>{void f.request('lead.started',s).catch(()=>{})},
  start:()=>{starts++;return {close(){},async turn(){await held;return {outcome:'done',session:'s',context:1,calls:[],text:''}}}}});
 try{
  expect(await view()).toMatchObject({online:false,started_at:null});
  await expect(h.tool(advisor,'lead_restart',{why:'x'})).rejects.toThrow('not connected');
  f=feed({url:h.url,token,since:l.since,event:l.event,caught:s=>{l.caught(s);l.online()},base:10});
  await until(async()=>(await view()).started_at);
  const first=await view();
  expect(first).toMatchObject({standalone:true,resumed:false,lead:'claude',online:true,can_restart:true,restart:null});expect(first.hub).toMatch(/^\d+\./);
  await expect(h.tool(advisor,'lead_restart')).rejects.toThrow('why is required');
  await expect(h.tool(token,'lead_restart',{now:true,why:'x'})).rejects.toThrow('the turn you call this from');
  // In a turn: asked twice, by the advisor and a person, it is done once.
  held=new Promise(r=>{go=r});
  await boss.request('room.post',{room:'#control',text:'Hello?'});await Bun.sleep(40);
  expect(await h.tool(advisor,'lead_restart',{why:'Its tools are old.'})).toMatchObject({asked:true,restart:{now:false,by:'The advisor (morsel)'}});
  expect(await boss.request('lead.restart',{})).toMatchObject({asked:false,restart:{by:'The advisor (morsel)'}});
  expect(starts).toBe(1);
  go();await until(async()=>!(await view()).restart);
  expect(starts).toBe(2);expect((await view()).started_at).toBeGreaterThan(first.started_at);
  const notes=(await h.tool(token,'room_read',{room:'#control'}) as any[]).filter(m=>m.kind==='note').map(m=>m.text);
  expect(notes).toEqual(['The advisor (morsel) restarted the lead. Why: Its tools are old.']);
  await expect((await h.board(h.signIn('reader',9))).request('lead.restart',{})).rejects.toThrow('Only signed-in hub operators');
  f.stop();await l.stop();
  // A lead of an older version hears nothing of it: refused, not promised.
  const old=await h.connect(token);await old.request('subscribe',{topics:['rooms','capacity']});
  await expect(h.tool(advisor,'lead_restart',{why:'x'})).rejects.toThrow('cannot be restarted from here');
 }finally{f?.stop();await l.stop();await h.stop()}
});

test('with a real hub: a question to @lead is a turn, its answer reaches the room, and what is asked while away is told after',async()=>{
 const h=await startHub(),token=createToken(h.db,'claude',Date.now(),'lead'),board=await h.board(h.signIn('boss',5)),boss=h.token('reader'),disk={state:{} as State},room='#lobby';
 const text=await playbook(h.url,token);
 expect(text).toContain('You are the lead');
 const turns:string[]=[];
 const run=()=>{
  const l=lead({load:()=>disk.state,save:s=>{disk.state=s},system:async()=>text,status:()=>{},batchMs:20,questionMs:1,
   start:()=>({close(){},async turn(t){turns.push(t);const q=/^#(\d+) .*room\.message/m.exec(t);
    if(q)await h.tool(token,'room_post',{room,kind:'answer',reply_to:Number(q[1]),text:'Yes.'});
    return {outcome:'done',session:'s',context:1,calls:[],text:''}}})});
  const f=feed({url:h.url,token,since:l.since,event:l.event,caught:l.caught,base:10});
  return {l,f,stop:async()=>{f.stop();await l.stop()}};
 };
 const post=(t:string)=>board.request('room.post',{room,kind:'question',text:`@lead ${t}`});
 const answers=async()=>((await h.tool(boss,'room_read',{room})) as any[]).filter(m=>m.kind==='answer').length;
 try{
  const a=run();await until(()=>a.f.online());
  await post('first?');await until(async()=>await answers()===1);
  await until(()=>!disk.state.again);await a.stop();
  await post('second?');
  const b=run();await until(async()=>await answers()===2);
  expect(turns).toHaveLength(2);expect(turns[1]).toContain('second?');expect(turns[1]).not.toContain('first?');
  await Bun.sleep(60);expect(turns).toHaveLength(2);
  await b.stop();
 }finally{await h.stop()}
});

test('fresh and normal change playbook offline, never carry sessions across or reset the cursor',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-lead-')),file=join(dir,'state.json');
 const run=(command:string)=>Bun.spawnSync([process.execPath,join(import.meta.dir,'kinetic-lead.ts'),command],{env:{KINETIC_LEAD_STATE:dir}}).exitCode;
 try{
  expect(run('fresh')).not.toBe(0);expect(existsSync(file)).toBeFalse();
  for(const bad of ['{','null','{}','{"seq":-1}','{"seq":1.5}','{"seq":"7"}','{"seq":7,"again":0}','{"seq":7,"session":42}','{"seq":7,"context":null}','{"seq":7,"standalone":"yes"}']){
   writeFileSync(file,bad);expect(run('fresh')).not.toBe(0);expect(readFileSync(file,'utf8')).toBe(bad);
  }
  writeFileSync(file,JSON.stringify({seq:7,again:true,session:'old',context:900}));
  expect(run('fresh')).toBe(0);
  const clean=JSON.parse(readFileSync(file,'utf8'));
  expect(clean).toEqual({seq:7,again:true,standalone:true});
  writeFileSync(file,JSON.stringify({...clean,session:'new',context:50}));
  expect(run('normal')).toBe(0);
  expect(JSON.parse(readFileSync(file,'utf8'))).toEqual({seq:7,again:true});
 }finally{rmSync(dir,{recursive:true,force:true})}
});

test('standalone greetings require confirmation before starting; the SDK uses the same header',async()=>{
 const header='X-Kinetic-Playbook',sent:(string|null)[]=[];
 let confirmed=false;
 const f=(async(_:unknown,init:RequestInit)=>{
  sent.push(new Headers(init.headers).get(header));
  return Response.json({result:{instructions:'guide',serverInfo:{version:'1',...confirmed?{playbook:'standalone'}:{}}}});
 }) as typeof fetch;
 const system=()=>playbook(base.url,base.token,f,true);
 expect(await playbook(base.url,base.token,f)).toBe('guide');
 await expect(system()).rejects.toThrow('standalone');
 const w=loop(()=>({}),{system,retryMs:60_000},{seq:4,standalone:true});
 w.l.event(ask(5));await until(()=>sent.length===3);
 expect(w.starts).toHaveLength(0);expect(w.disk.state.seq).toBe(4);expect(w.l.waiting()).toBe(1);
 await w.l.stop();
 confirmed=true;
 expect(await system()).toBe('guide');
 expect(await hubVersion(base.url,base.token,f,true)).toBe('1');
 expect(sent).toEqual([null,'standalone','standalone','standalone','standalone']);
 for(const standalone of [true,false]){
  const sdk=scripted([]);
  claude({...base,standalone,query:sdk.query},{system:'guide'}).close();
  expect(sdk.options[0].mcpServers.kinetic.headers).toEqual({Authorization:'Bearer secret',...standalone?{[header]:'standalone'}:{}});
 }
});

test('standalone replays from zero and resumes its own conversation on restart',async()=>{
 const w=loop(()=>({}),{},{seq:0,again:true,standalone:true});
 expect(w.l.since()).toBe(0);
 w.l.event(ask(1));await until(()=>w.disk.state.seq===1);
 expect(w.starts[0].resume).toBeUndefined();
 expect(w.turns[0]).toMatch(/standalone[\s\S]*cut short[\s\S]*#1/);
 expect(w.turns[0]).not.toMatch(/recall|lead_actions|decisions/);
 await w.l.stop();
 expect(w.disk.state).toMatchObject({standalone:true,again:false,session:'s1'});
 const x=loop(()=>({}),{},w.disk.state);
 x.l.event(ask(2));await until(()=>x.disk.state.seq===2);
 expect(x.starts[0].resume).toBe('s1');
 expect(x.disk.state.standalone).toBeTrue();
 await x.l.stop();
});

test('standalone refuses queued work after a reconnect until confirmation returns',async()=>{
 let supported=true,refused=0;
 const w=loop(()=>({}),{version:async()=>{if(!supported){refused++;throw Error('standalone unavailable')}return 'v1'}},{seq:6,standalone:true});
 try{
  w.l.event(ask(7));await until(()=>w.disk.state.seq===7);
  supported=false;w.l.online();w.l.event(ask(8));await until(()=>refused>0);
  await Bun.sleep(35);
  expect(w.turns.length).toBe(1);expect(w.disk.state.seq).toBe(7);
  supported=true;await until(()=>w.disk.state.seq===8);expect(w.turns.length).toBe(2);
 }finally{await w.l.stop()}
});
