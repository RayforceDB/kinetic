import type {Server,ServerWebSocket,WebSocketHandler} from 'bun';
import {createPublicKey,randomBytes,timingSafeEqual,verify} from 'node:crypto';
import {authMessage,check,codes,fail,limits,notify,parseMessage,PROTOCOL,reply,type Message,type TaskAssign} from '../shared/bus';
import {Refused,type Coordinator} from './coordinator';
import {keyFingerprint} from './device-pair';
import {RoomError,type Rooms,type Speaker} from './rooms';
import {redact,type HubEvent,type Store} from './store';
import {tokenName,tokenScope} from './tokens';
import {stats} from './api';
import type {Access,Who} from './access';
import type {Board} from './board';
import {ItemsError,type ProjectItems} from './project-items';
import {taskOf} from './rooms';

// The bus (ARCHITECTURE.md, Bus): JSON-RPC 2.0 over one WebSocket per client.
// Nodes prove their paired key, operators and the brain bring a token, anyone
// else may watch public events. The hub pushes task.assign the moment a task
// and a free agent meet; the only timer is the transport ping.

export type Peer={
 id:number,address:string,nonce:string,kind:'anonymous'|'node'|'token'|'person',
 pin?:string,account?:number|null,login?:string|null,name?:string,
 // A board signed in with GitHub: the session its upgrade carried, used once auth gives its CSRF token.
 session?:{id:string,csrf:string,login:string,account:number},
 topics:Set<string>|null,missed:number,window:{start:number,count:number},replaced?:boolean,
};
export type BusOptions={pingMs?:number,log?:(line:Record<string,unknown>)=>void,
 access?:Access,board?:Board,items?:ProjectItems,
 sessions?:{fromUpgrade(req:Request):{id:string,csrf:string,login:string,account:number}|null,alive(id:string):boolean}};
type Socket=ServerWebSocket<Peer>;

const rates={anonymous:120,node:6000,token:1200,person:600};
const anonymousPerAddress=16,anonymousTotal=2000,replayLimit=10000;
const anonymousTopics=new Set(['public','rooms','tasks','projects','roles']);
const nodeTopics=new Set([...anonymousTopics,'nodes','self']);
// Every issue and pull request of the projects (item.*) and what became of Kinetic's pull requests (result.*):
// private, for tokens (operators and the brain) and operators signed in on the board.
const brainTopics=['items','results'];
const allTopics=new Set([...nodeTopics,...brainTopics,'all']);
const topicOf:Record<string,string>={task:'tasks',node:'nodes',room:'rooms',role:'roles',project:'projects',item:'items',result:'results'};
// Roles and their prompts are not secret: their events reach every client that subscribes to roles.
const roleEvents=new Set(['role.defined','role.removed']);
// Events after which an assignment may have become possible.
const triggers=new Set(['task.opened','task.released','task.reopened','task.prioritized','task.done','task.cancelled','task.superseded','node.ready','role.defined']);

export function bus(store:Store,coord:Coordinator,rooms:Rooms,options:BusOptions={}){
 const {db}=store,log=options.log??(()=>{});
 const sockets=new Set<Socket>(),nodes=new Map<string,Socket>();
 let ids=0,scheduled=false;

 const send=(ws:Socket,m:Message)=>{
  const status=ws.send(JSON.stringify(m));
  // Dropped (not merely queued): the client is too slow; it reconnects with since.
  if(status===0&&ws.data.kind!=='node')ws.close(1013,'slow');
  return status!==0;
 };

 function pump(){
  if(scheduled)return;
  scheduled=true;
  queueMicrotask(()=>{
   scheduled=false;
   for(const {pin,assign} of coord.pump()){
    const ws=nodes.get(pin);
    if(!ws||!send(ws,notify('task.assign',assign)))coord.lost(pin);
   }
  });
 }

 // Who a peer is, for permissions (access.ts).
 const who=(p:Peer):Who=>p.kind==='token'?{kind:'brain'}:(p.kind==='person'||p.kind==='node')&&p.login?{kind:'person',login:p.login,account:p.account??null}:{kind:'anonymous'};
 function visible(p:Peer,e:HubEvent):boolean{
  if(p.kind==='token')return true;
  if(e.public||roleEvents.has(e.type))return true;
  if(p.kind==='person'){
   // A signed-in board: rooms it may read, and the journal and checkpoints of tasks it may see. Never node identities.
   if(e.type.startsWith('room.'))return rooms.canRead(person(p)!,e.subject);
   if(e.type.startsWith('item.')||e.type.startsWith('result.'))return !!options.access?.operator(who(p));
   if(e.type==='task.journal'||e.type==='task.checkpoint'){const id=Number(e.subject);return Number.isSafeInteger(id)&&!!options.access?.seesTask(who(p),id)}
   return false;
  }
  if(p.kind!=='node')return false;
  if(e.subject===p.pin)return true;
  if(e.type.startsWith('room.'))return rooms.canRead(person(p)??{kind:'anonymous'},e.subject);
  return false;
 }
 // Operators, the brain and those who see a task get its events whole; everyone else without the agent's words.
 function shown(p:Peer,e:HubEvent){
  const r=p.kind==='token'||e.type!=='task.released'&&e.type!=='task.handoff'||options.access?.seesTask(who(p),Number(e.subject))?e:redact(e);
  return {seq:r.seq,ts:r.ts,type:r.type,subject:r.subject,data:r.data};
 }
 function matches(topics:Set<string>,p:Peer,e:HubEvent){
  if(topics.has('all'))return true;
  if(topics.has('public')&&e.public)return true;
  const family=e.type.split('.')[0]!;
  if(topics.has('self')&&p.kind==='node'&&e.subject===p.pin)return true;
  return topics.has(topicOf[family]??family);
 }
 const person=(p:Peer):Speaker|null=>p.kind==='node'&&p.login?{kind:'person',login:p.login,account:p.account??null,key:'p:'+p.pin}
  :p.kind==='person'?{kind:'person',login:p.login!,account:p.account??null,key:'w:'+p.account}
  :p.kind==='token'?{kind:'brain',name:p.name!,key:'t:'+p.name}:null;

 store.listen(e=>{
  for(const ws of sockets){
   const p=ws.data;
   if(p.topics&&matches(p.topics,p,e)&&visible(p,e))send(ws,notify('event',shown(p,e)));
  }
  if(e.type==='task.released'&&e.data.reason==='cancelled'){
   const a=coord.attempt(Number(e.subject),e.data.attempt),ws=a&&nodes.get(a.node);
   if(ws)send(ws,notify('task.cancel',{task:e.subject,attempt:e.data.attempt,reason:String(e.data.detail??'cancelled')}));
  }
  if(triggers.has(e.type))pump();
 });

 function authenticate(ws:Socket,params:unknown):unknown{
  const p=ws.data,a=check.auth(params);
  if(!a||p.kind!=='anonymous')throw new Refused('invalid','auth takes {device, signature} or {token}, once');
  if('session' in a){
   const s=p.session;
   if(!s||s.csrf.length!==a.session.length||!timingSafeEqual(Buffer.from(s.csrf),Buffer.from(a.session))||!options.sessions?.alive(s.id))
    throw new Refused('denied','Sign in again');
   Object.assign(p,{kind:'person',login:s.login,account:s.account});
   // Ask GitHub now which projects this person maintains, so their first reads are fast.
   if(options.access)void options.access.prepare(who(p)).catch(()=>{});
   return {kind:'person',login:s.login,operator:!!options.access?.operator(who(p))};
  }
  if('token' in a){
   const name=tokenName(db,a.token);
   if(!name)throw new Refused('denied','Unknown token');
   Object.assign(p,{kind:'token',name});
   return {kind:'token',name};
  }
  const row=findDevice(a.device);
  if(!row)throw new Refused('denied','Unknown device');
  const signature=/^[0-9a-f]{128}$/i.test(a.signature)?Buffer.from(a.signature,'hex'):Buffer.from(a.signature,'base64');
  let ok=false;
  try{
   const key=createPublicKey({key:Buffer.from(row.public_key,'base64'),format:'der',type:'spki'});
   ok=key.asymmetricKeyType==='ed25519'&&signature.length===64&&verify(null,Buffer.from(authMessage(p.nonce)),key,signature);
  }catch{ok=false}
  if(!ok)throw new Refused('denied','Bad signature');
  const pin=keyFingerprint(row.public_key);
  const old=nodes.get(pin);
  if(old&&old!==ws){old.data.replaced=true;nodes.delete(pin);coord.lost(pin);old.close(4000,'replaced')}
  Object.assign(p,{kind:'node',pin,account:row.github_id,login:row.github_login});
  nodes.set(pin,ws);
  return {kind:'node',node:pin,...row.github_login?{login:row.github_login}:{}};
 }
 function findDevice(device:string){
  type Row={public_key:string,github_id:number|null,github_login:string|null};
  const cols=db.query<{name:string},[]>("SELECT name FROM pragma_table_info('device_pair_keys')").all().map(c=>c.name);
  const sel=`SELECT public_key,${cols.includes('github_id')?'github_id':'NULL AS github_id'},${cols.includes('github_login')?'github_login':'NULL AS github_login'} FROM device_pair_keys`;
  if(/^[0-9a-f]{64}$/.test(device))return db.query<Row,[]>(sel).all().find(r=>keyFingerprint(r.public_key)===device)??null;
  return db.query<Row,[string]>(sel+' WHERE public_key=?').get(device)??null;
 }

 function subscribe(ws:Socket,params:unknown){
  const p=ws.data,s=check.subscribe(params);
  if(!s)throw new Refused('invalid','subscribe takes {topics, since?}');
  // A signed-in board: as anonymous, filtered per person; an operator also items and results.
  const allowed=p.kind==='token'?allTopics:p.kind==='node'?nodeTopics:p.kind==='person'&&options.access?.operator(who(p))?new Set([...anonymousTopics,...brainTopics]):anonymousTopics;
  const bad=s.topics.filter(t=>!allowed.has(t));
  if(bad.length)throw new Refused('denied',`Topics not open to this client: ${bad.join(', ')}`);
  const topics=new Set(s.topics);
  let last=s.since??store.head(),sent=0,more=false;
  if(s.since!==undefined){
   for(;;){
    const batch=store.since(last,1000);
    if(!batch.length)break;
    for(const e of batch){
     last=e.seq;
     if(matches(topics,p,e)&&visible(p,e)){send(ws,notify('event',shown(p,e)));sent++}
    }
    if(sent>=replayLimit){more=true;break}
   }
  }
  // Live events follow with nothing in between: delivery is synchronous.
  p.topics=more?null:topics;
  return {seq:last,replayed:sent,more};
 }

 async function snapshot(p:Peer){
  const tasks=db.query<Record<string,unknown>,[]>(`SELECT id,repo,kind,number,role,title,state,priority,attempts,created_at FROM task
   WHERE state IN ('open','assigned') ORDER BY priority DESC,id LIMIT 500`).all();
  const roles=coord.roles().map(r=>p.kind==='token'?r:{name:r.name,version:r.version});
  const seq=store.head();
  const extra=options.board?{board:await options.board.snapshot(who(p))}:{};
  return {seq,stats:stats(db),tasks,roles,...extra};
 }

 function call(ws:Socket,method:string,params:unknown):unknown{
  const p=ws.data;
  if(method==='auth')return authenticate(ws,params);
  if(method==='subscribe')return subscribe(ws,params);
  if(method==='snapshot')return snapshot(p);
  if(method==='task.get'){
   const r=check['task.get'](params);
   if(!r||!options.board)throw new Refused('invalid','task.get takes {task}');
   return options.board.task(who(p),Number(r.task)).then(t=>{if(!t)throw new Refused('not-found','No such task');return t});
  }
  if(method==='messages.by'){
   const r=check['messages.by'](params);
   if(!r||!options.board)throw new Refused('invalid','messages.by takes {login, limit?}');
   return {messages:options.board.messagesBy(who(p),r.login,r.limit)};
  }
  if(method==='roles.list'){
   if(!options.board)throw new Refused('not-found','Unknown method');
   return options.board.roles(who(p));
  }
  if(method==='role.history'){
   const r=check['role.history'](params);
   if(!r||!options.board)throw new Refused('invalid','role.history takes {name}');
   return {name:r.name,...r.project?{project:r.project}:{},versions:options.board.roleHistory(r.name,r.project)};
  }
  if(method==='role.define'||method==='role.remove'){
   // Operators only: signed in on the board (with the session's CSRF token, see auth) or with a token.
   if(!(p.kind==='token'||(p.kind==='person'&&options.access?.operator(who(p)))))
    throw new Refused('denied',p.kind==='anonymous'?'Sign in as an operator to change roles':'Only the hub\'s operators change roles');
   const by=p.kind==='person'?{login:p.login!}:{token:p.name!,scope:tokenScope(db,p.name!)};
   if(method==='role.remove'){
    const r=check['role.remove'](params);
    if(!r)throw new Refused('invalid','role.remove takes {name, project?}');
    if(!coord.removeRole(r.name,by,r.project))throw new Refused('invalid',`No role ${r.name}${r.project?` in ${r.project}`:''}`);
    return {removed:r.name,...r.project?{project:r.project}:{}};
   }
   const r=check['role.define'](params);
   if(!r)throw new Refused('invalid','role.define takes {name, prompt, base?, project?}: a name of lowercase letters, digits and dashes, starting with a letter, at most 32, a prompt of at most 32 KiB, and a project OWNER/NAME for a role of one project');
   const current=coord.roleIn(r.name,r.project??'')?.version??0;
   const what=r.project?`${r.name} in ${r.project}`:r.name;
   if(r.base!==undefined&&r.base!==current)
    throw new Refused('stale',!r.base?`A role named ${what} already exists`:current?`${what} changed meanwhile: it is at version ${current} now`:`${what} was removed meanwhile`);
   const version=coord.defineRole(r.name,r.prompt,by,r.project);
   const made=coord.roleIn(r.name,r.project??'');
   return {name:r.name,version,...made?.project?{project:made.project}:{}};
  }
  if(method==='project.items'||method==='project.give'||method==='project.withdraw'){
   const items=options.items,access=options.access;
   const r=check[method](params);
   if(!r||!items||!access)throw new Refused('invalid',`${method} takes {repo${method==='project.items'?'':', number'}${method==='project.give'?', role?':''}}`);
   const w=who(p);
   // Who may give work: the repository's maintainers (GitHub's answer) and the operators.
   const may=async()=>{if(w.kind==='person')await access.prepare(w,[r.repo]);return access.maintains(w,r.repo)};
   const mapped=(e:unknown)=>{throw e instanceof ItemsError?new Refused(e.code==='denied'?'denied':'invalid',e.message):e};
   // Operators also see what happened on the project's items lately (item.* and result.* events).
   if(method==='project.items')return Promise.all([items.list(r.repo),may()]).then(([list,can])=>({...list,can_give:can,
    ...access.operator(w)&&options.board?{activity:options.board.activity(list.repo)}:{}}),mapped);
   return may().then(async can=>{
    if(!can)throw new Refused('denied',w.kind==='anonymous'?'Sign in to give work to agents':`Only maintainers of ${r.repo} and the hub's operators give it work`);
    const n=(r as unknown as {number:number}).number;
    const done=method==='project.give'?await items.give(r.repo,n,(r as unknown as {role?:string}).role):await items.withdraw(r.repo,n);
    itemsChanged(r.repo);
    return done;
   }).catch(mapped);
  }
  if(method==='room.post'||method==='room.read'){
   const speaker=person(p);
   if(method==='room.read'){
    const r=check['room.read'](params);
    if(!r)throw new Refused('invalid','room.read takes {room, since?, last?}');
    const task=taskOf(r.room);
    const read=()=>({messages:rooms.read(speaker??{kind:'anonymous'},r.room,r.since,200,r.last)});
    return task!==null&&options.access&&speaker?.kind==='person'?options.access.prepareTask(who(p),task).then(read):read();
   }
   const r=check['room.post'](params);
   if(!r)throw new Refused('invalid','room.post takes {room, text, reply_to?}');
   if(!speaker)throw new Refused('denied','Sign in with GitHub, or use a token, to post');
   const post=()=>rooms.post(speaker,r.room,r.text,{kind:r.kind,mentions:r.mentions,reply_to:r.reply_to,decision:r.decision});
   const task=taskOf(r.room);
   // Whether a person maintains the task's project is GitHub's answer: ask before deciding.
   return task!==null&&options.access&&speaker.kind==='person'?options.access.prepareTask(who(p),task).then(post):post();
  }
  if(p.kind!=='node')throw new Refused('denied',p.kind==='anonymous'?'Authenticate first':'Only nodes call this');
  const pin=p.pin!;
  switch(method){
   case 'ready':{
    const r=check.ready(params);if(!r)throw new Refused('invalid','ready takes {agents, projects}');
    coord.ready(pin,{account:p.account??null,login:p.login??null},r.agents,r.projects);
    return {ok:true};
   }
   case 'task.journal':{const r=check['task.journal'](params);if(!r)throw new Refused('invalid','Invalid task.journal');return {ok:true,...coord.journal(pin,r)}}
   case 'task.checkpoint':{const r=check['task.checkpoint'](params);if(!r)throw new Refused('invalid','Invalid task.checkpoint');return {ok:true,...coord.checkpoint(pin,r)}}
   case 'task.done':{const r=check['task.done'](params);if(!r)throw new Refused('invalid','Invalid task.done');return {ok:true,...coord.done(pin,r)}}
   case 'task.yield':{const r=check['task.yield'](params);if(!r)throw new Refused('invalid','Invalid task.yield');return {ok:true,...coord.yield(pin,r)}}
   case 'task.usage':{const r=check['task.usage'](params);if(!r)throw new Refused('invalid','Invalid task.usage');return {ok:true,...coord.usage(pin,r)}}
   case 'task.fail':{const r=check['task.fail'](params);if(!r)throw new Refused('invalid','Invalid task.fail');return {ok:true,...coord.fail(pin,r)}}
  }
  throw new Refused('not-found','Unknown method');
 }

 const errorCode=(e:unknown)=>e instanceof Refused?{denied:codes.denied,stale:codes.stale,invalid:codes.params,'not-found':codes.method}[e.code]
  :e instanceof RoomError?{denied:codes.denied,muted:codes.denied,busy:codes.busy,invalid:codes.params,'not-found':codes.params}[e.code]:codes.internal;

 const websocket:WebSocketHandler<Peer>={
  maxPayloadLength:limits.frame,
  idleTimeout:0,
  sendPings:false,
  open(ws){
   sockets.add(ws);
   send(ws,notify('hello',{protocol:PROTOCOL,nonce:ws.data.nonce,now:store.now()}));
  },
  message(ws,raw){
   const p=ws.data;p.missed=0;
   const t=store.now();
   if(t-p.window.start>=60_000)p.window={start:t,count:0};
   if(++p.window.count>rates[p.kind]){ws.close(1008,'rate');return}
   const m=parseMessage(typeof raw==='string'?raw:Buffer.from(raw));
   if(!m){send(ws,fail(0,codes.parse,'Not a JSON-RPC 2.0 message'));return}
   if(!('method' in m))return;   // a reply to a notification we never ask for
   const id='id' in m?m.id:undefined;
   const failed=(e:unknown)=>{
    const code=errorCode(e);
    if(code===codes.internal)log({level:'error',bus:m.method,error:String((e as Error)?.message??e).slice(0,300)});
    if(id!==undefined)send(ws,fail(id,code,code===codes.internal?'Internal error':(e as Error).message));
    if(m.method==='auth')ws.close(4001,'unauthorized');
   };
   try{
    const result=call(ws,m.method,m.params);
    // The board's reads may wait on GitHub (permissions); everything else answers at once.
    if(result instanceof Promise)result.then(v=>{if(id!==undefined&&ws.readyState===1)send(ws,reply(id,v))},failed);
    else if(id!==undefined)send(ws,reply(id,result));
   }catch(e){failed(e)}
  },
  pong(ws){ws.data.missed=0},
  close(ws){
   sockets.delete(ws);
   const p=ws.data;
   if(p.kind==='node'&&!p.replaced&&nodes.get(p.pin!)===ws){nodes.delete(p.pin!);coord.lost(p.pin!)}
  },
 };

 // The one timer: ping every socket; one that missed two pings is closed.
 const timer=setInterval(()=>{
  for(const ws of sockets){
   if(ws.data.missed>=2){ws.close(1001,'timeout');continue}
   ws.data.missed++;ws.ping();
  }
 },options.pingMs??20_000);
 timer.unref?.();

 // An issue or pull request of a project changed: open boards reload that project's list.
 function itemsChanged(repo:string){
  for(const ws of sockets)if(ws.data.kind!=='node'&&ws.data.topics)send(ws,notify('project.items',{repo}));
 }

 return {
  websocket,
  pump,
  itemsChanged,
  upgrade(req:Request,server:Server<Peer>,address:string):Response|undefined{
   if(req.headers.get('upgrade')?.toLowerCase()!=='websocket')return new Response('WebSocket required',{status:426,headers:{upgrade:'websocket'}});
   let anonymous=0,mine=0;
   for(const ws of sockets)if(ws.data.kind==='anonymous'){anonymous++;if(ws.data.address===address)mine++}
   if(anonymous>=anonymousTotal||mine>=anonymousPerAddress)return new Response(null,{status:429,headers:{'retry-after':'60'}});
   const session=options.sessions?.fromUpgrade(req)??undefined;
   const data:Peer={id:++ids,address,nonce:randomBytes(24).toString('base64url'),kind:'anonymous',topics:null,missed:0,window:{start:store.now(),count:0},
    ...session?{session:{id:session.id,csrf:session.csrf,login:session.login,account:session.account}}:{}};
   return server.upgrade(req,{data})?undefined:new Response('Upgrade failed',{status:400});
  },
  connected:()=>[...nodes.keys()],
  // A signed-out session: its boards fall back to anonymous by reconnecting.
  dropSession(id:string){for(const ws of sockets)if(ws.data.session?.id===id)ws.close(4001,'signed out')},
  peers:()=>[...sockets],
  send:(pin:string,assign:TaskAssign)=>{const ws=nodes.get(pin);return !!ws&&send(ws,notify('task.assign',assign))},
  stop(){
   clearInterval(timer);
   for(const ws of sockets)ws.close(1001,'shutdown');
  },
 };
}
export type Bus=ReturnType<typeof bus>;
