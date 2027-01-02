import {unavailableUpdates,type UpdateControl} from './update-control';
import type {Actor,Controls} from './controls';
import {readinessRepos,type ProjectSettings} from './settings';
import {readinessPublic} from './readiness';
import type {Rules} from './rules';
import type {Backlog} from './backlog';
import type {Capacity} from './capacity';
import {nodeRequests} from './node-requests';
import type {Server,ServerWebSocket,WebSocketHandler} from 'bun';
import {createPublicKey,randomBytes,timingSafeEqual,verify} from 'node:crypto';
import type {Pushes} from './push';
import {authMessage,check,codes,fail,isLeadKind,LEAD_WIRE,limits,notify,parseMessage,PROTOCOL,reply,type DraftRetire,type DraftSuccessorAck,type PrRef,type LeadStatus,type Message,type TaskAssign} from '../shared/bus';
import {hashToken,Refused,type Coordinator} from './coordinator';
import {keyFingerprint} from './device-pair';
import {RoomError,type Rooms,type Speaker,type Message as RoomMessage,type Recipient} from './rooms';
import {redact,type HubEvent,type Store} from './store';
import {tokenName,tokenScope} from './tokens';
import {leadsAlone} from './loops';
import {decisions} from './decisions';
import {stats} from './api';
import {ci,oneOf} from './rdb';
import {graph,itemOf as graphItem,planOf,planRef} from './graph';
import type {Access,Who} from './access';
import {backAfterMs,readTo,type Board} from './board';
import {ItemsError,type ProjectItems} from './project-items';
import type {PrStatus,PrStatusApi} from './prs';
import type {MetricsApi} from './metrics';
import type {Findings} from './findings';
import type {Retro} from './retro';
import type {Memory} from './memory';
import {nodeCleaning} from './node-clean';
import {CONTROL_ROOM,itemOf,itemRoom,mentionsIn,taskOf} from './rooms';
import {nodes as nodeViews} from './nodes';
import {createLive} from './live';
import {ProjectNameError,typedIn,unclear,Unseen,type Sees} from './project-identity';

// The bus (ARCHITECTURE.md, Bus): JSON-RPC 2.0 over one WebSocket per client.
// Nodes prove their paired key, operators and the lead bring a token, anyone
// else may watch public events. The hub pushes task.assign the moment a task
// and a free agent meet; live queries have deadlines separate from the transport ping.

export type Peer={
 id:number,address:string,nonce:string,kind:'anonymous'|'node'|'token'|'person',
 pin?:string,account?:number|null,login?:string|null,name?:string,tokenHash?:string,
 // A board signed in with GitHub: the session its upgrade carried, used once auth gives its CSRF token.
 session?:{id:string,csrf:string,login:string,account:number},
 topics:Set<string>|null,missed:number,window:{start:number,count:number},replaced?:boolean,
 // What it is still owed from the log, while GitHub is asked about its person (live events wait behind it); and the
 // repositories whose lookup took longer than a feed waits, until it answers.
 feed?:Feed,late?:Set<string>,
};
// A peer's way through the log to its head: at is the last event dealt with. Only this cursor is kept, never the events.
// A board stays open longer than GitHub's answer about its person is good for (access.ts): at a private event that the
// answer decides, the feed of that board alone stops, one lookup is asked for (shared with whoever else waits on it),
// and it goes on from the cursor. Public events wait behind the private one: a client's cursor is the last event it got,
// so one sent ahead would lose the private one for good. All its waits together take at most renewMs; after that, as after
// a refusal or a failed lookup, private events are passed over and the public ones go on.
type Feed={topics:Set<string>,at:number,sent:number,read:number,more:boolean,
 repo:string,            // whose lookup it waits on
 asked:number,           // the event it waited for last: one wait per event
 budget:Budget|null,     // from its first wait
 done:Promise<void>};
type Budget={spent:boolean,over:Promise<void>,timer?:ReturnType<typeof setTimeout>};
export type BusOptions={pingMs?:number,renewMs?:number,
 // Runs fn after ms, returning what cancels it (by default setTimeout): the wakeup when a node may retry a task it could not check out (#380). Tests pass their own.
 after?:(ms:number,fn:()=>void)=>()=>void,
 // A lead token began or stopped listening for what the hub asks it (capacity.ts).
 onLead?:(listens:boolean)=>void,
 // A checkout deadline can free capacity even with an empty queue.
 onRetry?:()=>void,
 // An assignment went to its node: called after its task.assign frame (in a pump, after every frame of the batch), so what
 // it pushes to any of them reaches the node after their assign (peers.ts).
 onAssigned?:(assign:TaskAssign)=>void,
 // What an operator does with the hub (controls.ts): the bus reads the arguments and says who asks.
 controls?:Controls,log?:(line:Record<string,unknown>)=>void,
 // The newest Kinetic release (releases.ts): told to every node in hello; asked again when a node connects.
 releases?:{latest():string|null,touch():void},
 access?:Access,board?:Board,push?:Pushes,items?:ProjectItems,prs?:PrStatusApi,updates?:UpdateControl,metrics?:MetricsApi,findings?:Findings,retro?:Retro,memory?:Memory,settings?:ProjectSettings,rules?:Rules,
 // The backlog (backlog.ts) and what free agents could take of it (capacity.ts): the board's Backlog panel.
 backlog?:Backlog,capacity?:Capacity,
 sessions?:{fromUpgrade(req:Request):{id:string,csrf:string,login:string,account:number}|null,alive(id:string):boolean}};
type Socket=ServerWebSocket<Peer>;

const rates={anonymous:120,node:6000,token:1200,person:600};
const anonymousPerAddress=16,anonymousTotal=2000,replayLimit=10000,renewWait=10_000;
const anonymousTopics=new Set(['public','rooms','tasks','projects','roles']);
const nodeTopics=new Set([...anonymousTopics,'nodes','self']);
// Every issue and pull request of the projects (item.*) and what became of Kinetic's pull requests (result.*):
// private, for tokens (operators and the lead) and operators signed in on the board.
// What agents are free for (hub.idle, hub.busy, hub.low; and the public hub.capacity): topic capacity.
// Pipeline rules, defined, removed and fired (rules.ts): topic rules.
const leadTopics=['items','results','capacity','rules','lead'];
const allTopics=new Set([...nodeTopics,...leadTopics,'all']);
const topicOf:Record<string,string>={task:'tasks',node:'nodes',room:'rooms',role:'roles',project:'projects',item:'items',result:'results',pr:'items',draft:'items',hub:'capacity',backlog:'capacity',rule:'rules',
 // The experiment ledger (loops.ts), with the lead's other own events: only a lead token is given them (visible).
 loop:'lead'};
// Roles and their prompts are not secret: their events reach every client that subscribes to roles.
const roleEvents=new Set(['role.defined','role.removed']);
// What a task's maintainers and contributors alone see of it, beside its room.
const taskPrivate=new Set(['task.journal','task.checkpoint','task.instructed','task.readiness','task.unready']);
// Events after which an assignment may have become possible. task.instructed, task.context and draft.consolidation: what the
// task must be told may fit now (coordinator.ts, oversize). task.readiness: a writer's record was confirmed (readiness.ts). review.released: a lead's claim of a review ended (review-claim.ts).
const triggers=new Set(['node.checked_out','task.opened','task.released','task.reopened','task.prioritized','task.required','task.done','task.cancelled','task.superseded','node.ready','role.defined','project.resumed','project.setting','task.given','task.instructed','task.context','draft.consolidation','review.released','task.readiness']);
// And, where writers wait for a readiness record: what may leave one outdated, or answer its question, so its room is told.
const outdates=(e:HubEvent)=>e.type==='decision.recorded'||e.type==='room.message'&&e.data?.kind==='answer'||e.type==='item.text';

export function bus(store:Store,coord:Coordinator,rooms:Rooms,options:BusOptions={}){
 const {db}=store,log=options.log??(()=>{});
 const kg=graph(store);
 const sockets=new Set<Socket>(),nodes=new Map<string,Socket>();
 const views=options.access?nodeViews(store,options.access,()=>new Set(nodes.keys()),()=>options.releases?.latest()??null):null;
 let ids=0,scheduled=false;

 const send=(ws:Socket,m:Message)=>{
  const status=ws.send(JSON.stringify(m));
  // Dropped (not merely queued): the client is too slow; it reconnects with since.
  if(status===0&&ws.data.kind!=='node')ws.close(1013,'slow');
  return status!==0;
 };

 const queries=nodeRequests(nodes,send);
 const live=createLive<Socket>((ws,ids)=>{send(ws,notify('stale',{ids}))},id=>db.get<{repo:string,number:number}>('task',{id},{cols:['repo','number']})??null);
 const assigned=(assign:TaskAssign)=>{try{options.onAssigned?.(assign)}catch(e){log({level:'error',job:'assigned',error:String((e as Error)?.message??e).slice(0,500)})}};

 function pump(){
  if(scheduled)return;
  scheduled=true;
  queueMicrotask(()=>{
   scheduled=false;
   // The time this pass starts: a deadline after it may have kept a task back, even one the clock passed meanwhile (wake).
   const since=store.now();
   // onAssigned runs only once the whole batch is sent: every attempt of it is live from the start, so a push to another of
   // them made at the first frame would reach its node before its own task.assign, which drops it (#412).
   const sent:TaskAssign[]=[];
   for(const {pin,assign} of coord.pump()){
    const ws=nodes.get(pin);
    if(!ws||!send(ws,notify('task.assign',assign)))coord.lost(pin);
    else sent.push(assign);
   }
   for(const assign of sent)assigned(assign);
   wake(since);
  });
 }
 // One wakeup for the earliest task retry or node cooldown, recomputed at start and after every pump.
 // since: deadlines after it count, so one the clock passed while the pump ran still arms the wakeup (at once) and is not lost.
 const after=options.after??((ms:number,fn:()=>void)=>{const t=setTimeout(fn,ms);(t as {unref?:()=>void}).unref?.();return ()=>clearTimeout(t)});
 let wakeAt:number|null=null,cancelWake:(()=>void)|null=null,stopped=false;
 function wake(since=store.now()){
  const at=stopped?null:coord.nextRetry(since);
  if(at===wakeAt)return;
  cancelWake?.();cancelWake=null;wakeAt=at;
  if(at!==null)cancelWake=after(Math.min(Math.max(1,at-store.now()),2**31-1),()=>{cancelWake=null;wakeAt=null;pump();options.onRetry?.()});
 }

 // The one who asks, as what they do is recorded (controls.ts).
 const actorOf=(p:Peer):Actor=>p.kind==='token'?{token:p.name!,scope:tokenScope(db,p.name!)}:{login:p.login!};
 const controlled=():Controls=>{if(!options.controls)throw new Refused('invalid','Not available');return options.controls};
 // Who a peer is, for permissions (access.ts).
 const who=(p:Peer):Who=>p.kind==='token'?{kind:'lead'}:(p.kind==='person'||p.kind==='node')&&p.login?{kind:'person',login:p.login,account:p.account??null}:{kind:'anonymous'};
 function visible(p:Peer,e:HubEvent):boolean{
  // The experiment ledger (loops.ts) is the lead's alone: not an operator's token's.
  if(p.kind==='token')return !leadsAlone(e.type)||tokenScope(db,p.name!)==='lead';
  if(e.public||roleEvents.has(e.type))return true;
  if(p.kind==='person'){
   // A signed-in board: rooms it may read, and the journal and checkpoints of tasks it may see. Never node identities.
   if(e.type.startsWith('room.'))return rooms.canRead(person(p)!,e.subject);
   if(e.type.startsWith('item.')||e.type.startsWith('result.')||e.type.startsWith('pr.')||e.type.startsWith('hub.')||e.type.startsWith('lead.')||e.type.startsWith('rule.'))return !!options.access?.operator(who(p));
   if(taskPrivate.has(e.type)){const id=Number(e.subject);return Number.isSafeInteger(id)&&!!options.access?.seesTask(who(p),id)}
   // A node's comings and goings: for the operators and the node's owner.
   if(e.type.startsWith('node.'))return !!options.access?.operator(who(p))||(p.account!=null&&views?.owner(e.subject)===p.account);
   return false;
  }
  if(p.kind!=='node')return false;
  if(e.subject===p.pin)return true;
  if(e.type.startsWith('room.'))return rooms.canRead(person(p)??{kind:'anonymous'},e.subject);
  return false;
 }
 // The repository whose lookup decides an event this board does not see now; null when nothing GitHub may say changes that.
 function undecided(p:Peer,e:HubEvent):string|null{
  const access=options.access;
  if(p.kind!=='person'||!access)return null;
  let repo:string|null=null;
  if(e.type.startsWith('room.')){
   const r=rooms.room(e.subject),task=r&&(r.task??taskOf(r.name));
   repo=r&&itemOf(r.name)?.repo||(task?access.repoOf(task):null);
  }else if(taskPrivate.has(e.type)&&Number.isSafeInteger(Number(e.subject)))repo=access.repoOf(Number(e.subject));
  return repo&&!p.late?.has(repo.toLowerCase())&&access.unsettled(who(p),repo)?repo:null;
 }
 // Operators, the lead and those who see a task get its events whole; everyone else without the agent's words.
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
  :p.kind==='token'?{kind:'lead',name:p.name!,key:'t:'+p.name}:null;

 store.listen(e=>{
  live.heard(e);
  for(const ws of sockets){
   const p=ws.data;
   if(!p.topics||p.feed||!matches(p.topics,p,e))continue;
   if(visible(p,e)){send(ws,notify('event',shown(p,e)));continue}
   const repo=undecided(p,e);
   if(repo===null)continue;
   const f=feed(p.topics,e.seq-1);
   f.asked=e.seq;
   // Too much to catch up with: the client reconnects with since, as one that is too slow does.
   void renew(ws,f,repo).then(()=>{if(f.more)ws.close(1013,'slow')},err=>{if(!(err instanceof Refused))log({level:'error',bus:'event',error:String((err as Error)?.message??err).slice(0,300)})});
  }
  if(e.type==='task.released'&&e.data.reason==='cancelled'){
   const a=coord.attempt(Number(e.subject),e.data.attempt),ws=a&&nodes.get(a.node);
   if(ws)send(ws,notify('task.cancel',{task:e.subject,attempt:e.data.attempt,reason:String(e.data.detail??'cancelled')}));
  }
  if(triggers.has(e.type)||(e.type==='node.held'&&!e.data.hold)||outdates(e)&&readinessRepos(db).size)pump();
 });

 // Live delivery: a message meant for a running agent goes to its node at once, which puts it in
 // front of the agent at its next step and says so (room.delivered).
 rooms.onDeliver((m:RoomMessage,to:Recipient[])=>{
  let sent=true;
  for(const a of to){
   const ws=nodes.get(a.node);
   sent=!!ws&&send(ws,notify('room.message',{task:String(a.task),attempt:a.attempt,seq:m.seq,room:m.room,from:m.from,kind:m.kind,text:m.text,...m.reply_to!==undefined?{reply_to:m.reply_to}:{}}))&&sent;
  }
  return sent;
 });
 // Whether the lead is listening: a token client subscribed to rooms. Boards hear when that changes
 // (presence {lead}; brain, the same, for boards of 1.1).
 const leadOnline=()=>[...sockets].some(ws=>ws.data.kind==='token'&&!!ws.data.topics&&(ws.data.topics.has('rooms')||ws.data.topics.has('all')));
 // Whether a lead token itself listens, whatever operators' tools are connected: the one whose turn the backlog is (turns.ts).
 const leadListens=()=>[...sockets].some(ws=>ws.data.kind==='token'&&!!ws.data.topics&&(ws.data.topics.has('capacity')||ws.data.topics.has('all'))&&tokenScope(db,ws.data.name!)==='lead');
 // Whether a lead token hears what is said in rooms: a question to people is its first then (rooms.ts).
 const leadHears=()=>[...sockets].some(ws=>ws.data.kind==='token'&&!!ws.data.topics&&(ws.data.topics.has('rooms')||ws.data.topics.has('all'))&&tokenScope(db,ws.data.name!)==='lead');
 // Who the lead is, for the board: the lead token that listens now, else the newest that is not revoked
 // (its name, and its GitHub login when it has one, for the avatar).
 const leadWho=()=>{
  const on=[...sockets].find(ws=>ws.data.kind==='token'&&!!ws.data.topics&&tokenScope(db,ws.data.name!)==='lead')?.data.name;
  const t=on?db.get<{name:string,github:string|null}>('token',{name:on},{cols:['name','github']})
   :db.find<{name:string,github:string|null,scope:string}>('token',{revoked_at:null},{order:[['created_at','desc']],cols:['name','github','scope']}).find(x=>x.scope==='lead'||x.scope==='brain');
  return t?{name:t.name,...t.github?{github:t.github}:{}}:{};
 };
 // What the lead and the advisor do now: their tokens' last tool call over MCP (mcp.ts, onActed), told to boards so a person
 // who wrote to them sees them at work, not silence. At most every two seconds, the last one always. The room it is about
 // goes only to those who may read that room.
 let leadStatus:LeadStatus|null=null;
 type Acted={at:number,tool:string,room?:string};
 const activity:Partial<Record<'lead'|'advisor',Acted>>={},telling:Partial<Record<'lead'|'advisor',{sent:number,timer:ReturnType<typeof setTimeout>|null}>>={};
 const boards=()=>[...sockets].filter(ws=>ws.data.kind!=='node'&&ws.data.kind!=='token'&&ws.data.topics);
 const mayRead=(p:Peer,name:string)=>{const s=person(p);return !!s&&rooms.canRead(s,name)};
 const actedFor=(p:Peer,a:Acted):Acted=>a.room===undefined||mayRead(p,a.room)?a:{at:a.at,tool:a.tool};
 // The messages somebody waits on that the lead's turn deals with now (lead.turn): each board hears of those its person may read.
 let leadTurn:{at:number,messages:{room:string,seq:number}[]}|null=null;
 const turnFor=(p:Peer)=>leadTurn?{at:leadTurn.at,messages:leadTurn.messages.filter(m=>mayRead(p,m.room))}:{at:0,messages:[]};
 const tellTurn=()=>{for(const ws of boards())if(ws.data.kind==='person')send(ws,notify('lead.turn',turnFor(ws.data)))};
 const endTurn=()=>{if(leadTurn){leadTurn=null;tellTurn()}};
 // People writing: told at most every two seconds a room, to the others who may read it. Nothing of it is kept.
 const typed=new WeakMap<object,Map<string,number>>();
 function acted(who:'lead'|'advisor',tool:string,about?:string){
  activity[who]={at:Date.now(),tool:tool.slice(0,64),...about?{room:about}:{}};
  // A tool call is the model answering: whatever its kit said of a failing provider is over.
  if(who==='lead'&&leadStatus?.state==='unavailable'){
   leadStatus={state:'ok',since:Date.now()};
   for(const w of sockets)if(w.data.kind!=='node'&&w.data.kind!=='token'&&w.data.topics)send(w,notify('lead.status',leadStatus));
  }
  const t=telling[who]??={sent:0,timer:null};
  if(t.timer)return;
  const flush=()=>{t.timer=null;t.sent=Date.now();for(const ws of boards())send(ws,notify(`${who}.activity`,actedFor(ws.data,activity[who]!)))};
  const wait=Math.max(0,2000-(Date.now()-t.sent));
  if(wait===0)flush();else t.timer=setTimeout(flush,wait);
 }
 let leadWas=false,listened=false;
 function presence(){
  if(leadListens()!==listened){listened=!listened;if(!listened)endTurn();options.onLead?.(listened)}
  const now=leadOnline();
  if(now===leadWas)return;
  leadWas=now;
  for(const ws of sockets)if(ws.data.kind!=='node'&&ws.data.kind!=='token'&&ws.data.topics)send(ws,notify('presence',{lead:now,brain:now}));
 }
 // Delivery and read states of the messages a reader got, for the board's "delivered to the agent".
 function deliveries(name:string,messages:{seq:number}[]){
  if(!messages.length)return [];
  const from=messages[0]!.seq,to=messages.at(-1)!.seq;
  return deliveredIn(name).filter(d=>typeof d.seq==='number'&&d.seq>=from&&d.seq<=to);
 }
 // The room.delivered events of a room, their data read, in order.
 function deliveredIn(room:string){
  return db.find<{data:string}>('event',{subject:room,type:'room.delivered'},{order:'seq',cols:['seq','data']}).map(r=>JSON.parse(r.data) as Record<string,any>);
 }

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
   if(tokenScope(db,name)==='advisor')throw new Refused('denied','An advisor token works over MCP only');
   Object.assign(p,{kind:'token',name,tokenHash:hashToken(a.token)});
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
  if(old&&old!==ws){queries.drop(old);old.data.replaced=true;nodes.delete(pin);coord.lost(pin);old.close(4000,'replaced')}
  Object.assign(p,{kind:'node',pin,account:row.github_id,login:row.github_login});
  nodes.set(pin,ws);
  options.releases?.touch();
  return {kind:'node',node:pin,...row.github_login?{login:row.github_login}:{}};
 }
 function findDevice(device:string){
  type Row={public_key:string,github_id:number|null,github_login:string|null};
  const cols=['public_key','github_id','github_login'];
  if(/^[0-9a-f]{64}$/.test(device))return db.find<Row>('device_pair_keys',{},{cols}).find(r=>keyFingerprint(r.public_key)===device)??null;
  return db.get<Row>('device_pair_keys',{public_key:device},{cols});
 }

 const feed=(topics:Set<string>,at:number,budget:Budget|null=null):Feed=>({topics,at,sent:0,read:0,more:false,repo:'',asked:0,budget,done:Promise.resolve()});
 function budget():Budget{
  let end!:()=>void;
  const b:Budget={spent:false,over:new Promise(r=>{end=r})};
  b.timer=setTimeout(()=>{b.spent=true;end()},options.renewMs??renewWait);
  b.timer.unref?.();
  return b;
 }
 // Sends what the log has after the feed's cursor, up to its head or a replay's limit, or to an event that waits on
 // GitHub's answer: the repository to ask about, else null.
 function drain(ws:Socket,f:Feed):string|null{
  const p=ws.data;
  for(;;){
   const batch=store.since(f.at,1000);
   if(!batch.length)return null;
   for(const e of batch){
    if(matches(f.topics,p,e)){
     if(visible(p,e)){send(ws,notify('event',shown(p,e)));f.sent++}
     else if(f.asked!==e.seq){
      const repo=undecided(p,e);
      if(repo!==null&&!f.budget?.spent){f.asked=e.seq;return repo}
      if(repo!==null)leave(p,repo);
     }
    }
    f.at=e.seq;f.read++;
   }
   // By what is read, not what is sent: a client few events are for would have the hub read its whole history, and answer nobody meanwhile.
   if(f.read>=replayLimit){f.more=true;return null}
  }
 }
 // Not waited for any more: its private events are passed over until the lookup, still shared, answers.
 function leave(p:Peer,repo:string){
  const k=repo.toLowerCase(),late=p.late??=new Set();
  late.add(k);
  void options.access!.prepare(who(p),[repo]).catch(()=>{}).then(()=>late.delete(k));
 }
 // The feed is over. Live events follow with nothing in between: delivery is synchronous.
 function ended(p:Peer,f:Feed){
  clearTimeout(f.budget?.timer);
  p.feed=undefined;
  p.topics=f.more?null:f.topics;
 }
 // Waits for GitHub's answer about repo, then goes on, until the feed is over. What the peer was before a wait is
 // checked again after it: still connected, this subscription, the session; and, event by event, what it may see.
 function renew(ws:Socket,f:Feed,repo:string):Promise<void>{
  const p=ws.data;
  p.feed=f;
  // Notices that are not in the log (presence, lead.status, room.seen) do not wait.
  p.topics=f.topics;
  const run=async()=>{
   try{
    for(let next:string|null=repo;next!==null;next=drain(ws,f)){
     f.repo=next;
     const b=f.budget??=budget();
     await Promise.race([options.access!.prepare(who(p),[next]).catch(()=>{}),b.over]);
     if(p.feed!==f||ws.readyState!==1)throw new Refused('stale','Subscribed again, or disconnected, meanwhile');
     if(!options.sessions?.alive(p.session!.id)){f.more=true;ws.close(4001,'signed out');throw new Refused('denied','Sign in again')}
     if(b.spent)leave(p,next);
    }
   }catch(e){
    // Never on with a gap: the client reconnects with since.
    if(!(e instanceof Refused)&&p.feed===f){f.more=true;ws.close(1013,'retry')}
    throw e;
   }finally{if(p.feed===f)ended(p,f)}
  };
  const over=run();
  f.done=over.catch(()=>{});
  return over;
 }

 function subscribe(ws:Socket,params:unknown){
  const p=ws.data,s=check.subscribe(params);
  if(!s)throw new Refused('invalid','subscribe takes {topics, since?}');
  // A signed-in board: as anonymous, filtered per person; an operator also items and results.
  // Signed in: also nodes (their own, or all for an operator; see visible).
  const allowed=p.kind==='token'?allTopics:p.kind==='node'?nodeTopics:p.kind==='person'?new Set([...anonymousTopics,'nodes',...options.access?.operator(who(p))?leadTopics:[]]):anonymousTopics;
  const bad=s.topics.filter(t=>!allowed.has(t));
  if(bad.length)throw new Refused('denied',`Topics not open to this client: ${bad.join(', ')}`);
  const topics=new Set(s.topics);
  // Subscribing again while a feed waits takes over from it: what it still owed (without since), and the rest of its time.
  const old=p.feed,f=feed(topics,s.since??old?.at??store.head(),old?.budget);
  const result=()=>({seq:f.at,replayed:f.sent,more:f.more});
  const repo=drain(ws,f);
  if(repo!==null)return renew(ws,f,repo).then(result);
  ended(p,f);
  if(p.kind==='token')presence();
  return result();
 }

 async function snapshot(p:Peer){
  const w=who(p);
  await options.board?.prepare(w);
  // No await from here on: subscribe {since: seq} replays what came after seq, so everything here must be as old as seq.
  // Read later than seq, an event is counted here and replayed; read earlier, it is in neither.
  const tasks=db.find<Record<string,unknown>>('task',{state:oneOf(['open','assigned'])},{order:[['priority','desc'],['id','asc']],limit:500,
   cols:['id','repo','kind','number','role','title','state','priority','attempts','created_at']});
  const roles=coord.roles().map(r=>p.kind==='token'?r:{name:r.name,version:r.version});
  const seq=store.head();
  const extra=options.board?{board:options.board.snapshot(w)}:{};
  return {seq,stats:stats(db),tasks,roles,lead:{online:leadOnline(),...leadWho(),...activity.lead?{activity:actedFor(p,activity.lead)}:{},...leadStatus?{status:leadStatus}:{},...leadTurn&&p.kind==='person'?{turn:turnFor(p)}:{}},...activity.advisor?{advisor:{activity:actedFor(p,activity.advisor)}}:{},brain:{online:leadOnline()},...extra};
 }

 // Before a person posts: what GitHub says about the task of the room and the tasks of mentioned agents.
 function prepareFor(p:Peer,room:string,text:string,mentions?:string[]){
  const access=options.access;
  if(!access)return Promise.resolve();
  const tasks=new Set<number>();
  const t=taskOf(room);if(t!==null)tasks.add(t);
  for(const m of [...mentions??[],...mentionsIn(text)]){const x=/^agent:(\d{1,15})$/.exec(m);if(x)tasks.add(Number(x[1]))}
  const item=itemOf(room);
  return Promise.all([...[...tasks].slice(0,16).map(id=>access.prepareTask(who(p),id)),...item?[access.prepare(who(p),[item.repo])]:[]]).then(()=>{});
 }
 // A person's read cursor of a room moves forward only; their boards hear it, and what the room still has for them after it:
 // messages may have come since the board said this. Without that word where the hub may not or cannot say it (board.ts, unread).
 function seen(p:Peer,room:string,seq:number){
  const head=store.head();
  const at=Math.min(seq,head);
  db.upsert('room_read',{account:p.account!,room,seq:at,at:store.now()},(old,row)=>({seq:Math.max(old.seq,row.seq),at:row.at}));
  const now=readTo(db,p.account!,[room]).get(room)!;
  const boards=[...sockets].filter(ws=>ws.data.kind==='person'&&ws.data.account===p.account&&ws.data.topics);
  if(boards.length){
   const m=notify('room.seen',{room,seq:now,...options.board?.unread(who(p),room,now)});
   for(const ws of boards)send(ws,m);
  }
  return now;
 }

 // Which projects a peer sees: a token's every one; a person's those they maintain or had work in (access.ts, seesItem).
 const seesProject=(p:Peer):Sees=>key=>{
  const w=who(p);
  return p.kind==='token'||!!options.access?.maintains(w,key)||w.kind==='person'&&w.account!==null&&
   db.exists('attempt',{account:w.account,task:oneOf(db.find<{id:number}>('task',{repo:ci(key)},{cols:['id']}).map(t=>t.id))});
 };
 // A call by the projects' keys, whichever of their names it was sent with. The projects a node chose
 // (ready) stay as it sent them.
 function call(ws:Socket,method:string,sent:unknown):unknown{
  const p=ws.data;
  if(method==='auth'||p.kind==='node'&&!method.startsWith('room.'))return answer(ws,method,sent);
  const unseen=new Unseen(),keyed=<T>(v:T):T=>{
   try{return typedIn(db,v,seesProject(p),unseen)}
   catch(e){throw e instanceof ProjectNameError?new Refused(e.code,e.message):e}
  };
  // What a board shows is refused where it is read: here such a name stays as sent.
  const go=()=>{
   let by=method==='watch'?read(sent,keyed):keyed(sent);
   // How far a person read a room is kept by the room they said, one that is not there too: never under a stand-in.
   if(method==='room.seen'&&unseen.any)by=sent;
   return unseen.answer(()=>answer(ws,method,by));
  };
  const keys=p.kind==='token'||!options.access?[]:unclear(db,sent);
  return keys.length?options.access!.prepare(who(p),keys).then(go):go();
 }
 const read=(sent:any,keyed:<T>(v:T)=>T)=>Array.isArray(sent?.reads)?{...sent,reads:sent.reads.map((r:unknown)=>{try{return keyed(r)}catch{return r}})}:sent;
 function answer(ws:Socket,method:string,params:unknown):unknown{
  const p=ws.data;
  // A board that woke up asks whether the connection still is one.
  if(method==='ping')return {};
  if(method==='auth')return authenticate(ws,params);
  if(method==='subscribe')return subscribe(ws,params);
  // The reads a board has on its screen (live.ts): it hears when one may have another answer (stale).
  if(method==='watch'){
   const r=check.watch(params);
   if(!r)throw new Refused('invalid',`watch takes {reads: [{id, method, params?}]}, at most ${limits.watches}`);
   if(p.kind==='node')throw new Refused('denied','A node shows nothing');
   return {unknown:live.watch(ws,r.reads)};
  }
  if(method==='snapshot')return snapshot(p);
  // Web Push (push.ts): a signed-in person's browser subscribes, and hears what is for them with no board open.
  if(method==='push.key'||method==='push.subscribe'||method==='push.unsubscribe'){
   if(!options.push)throw new Refused('invalid','Notifications are not available on this hub');
   if(p.kind!=='person'||p.account==null)throw new Refused('denied','Sign in to get notifications');
   const w=who(p);
   if(method==='push.key'){if(!check['push.key'](params))throw new Refused('invalid','push.key takes no arguments');return {key:options.push.key()}}
   if(method==='push.subscribe'){
    const sub=check['push.subscribe'](params);
    if(!sub)throw new Refused('invalid','push.subscribe is a browser\'s push subscription: {endpoint, keys: {p256dh, auth}}');
    try{options.push.subscribe(w,sub)}catch(e){throw new Refused('invalid',(e as Error).message)}
    return {ok:true};
   }
   const un=check['push.unsubscribe'](params);
   if(!un)throw new Refused('invalid','push.unsubscribe is {endpoint}');
   options.push.unsubscribe(w,un.endpoint);
   return {ok:true};
  }
  // The lead's kit says whether its model answers (a limit, a key, an outage): told to the boards.
  if(method==='lead.status'){
   const st=check['lead.status'](params);
   if(!st)throw new Refused('invalid','lead.status is {state: ok | unavailable, reason?, retry_at?, since?}');
   if(p.kind!=='token'||tokenScope(db,p.name!)!=='lead')throw new Refused('denied','Only the lead tells its status');
   if(st.state==='unavailable'&&leadStatus?.state!=='unavailable')options.push?.leadDown({...st,since:st.since??Date.now()});
   leadStatus={state:st.state,...st.reason?{reason:st.reason}:{},...typeof st.retry_at==='number'?{retry_at:st.retry_at}:{},since:st.since??Date.now()};
   for(const w of sockets)if(w.data.kind!=='node'&&w.data.kind!=='token'&&w.data.topics)send(w,notify('lead.status',leadStatus));
   return {ok:true};
  }
  // The lead's kit says which of the messages told to it its turn deals with now: whoever wrote them sees an answer being prepared.
  if(method==='lead.turn'){
   const t=check['lead.turn'](params);
   if(!t)throw new Refused('invalid','lead.turn is {messages: [seq]}, none once the turn is over');
   if(p.kind!=='token'||tokenScope(db,p.name!)!=='lead')throw new Refused('denied','Only the lead tells what its turn deals with');
   const messages=t.messages.flatMap(seq=>{const m=db.get<{room:string}>('message',{seq},{cols:['room']});return m?[{room:m.room,seq}]:[]});
   if(messages.length){leadTurn={at:Date.now(),messages};tellTurn()}else endTurn();
   return {ok:true};
  }
  if(method==='room.typing'){
   const t=check['room.typing'](params);
   if(!t)throw new Refused('invalid','room.typing is {room}');
   if(p.kind!=='person'||!mayRead(p,t.room))throw new Refused('denied','Only who reads a room says that they write in it');
   const mine=typed.get(p)??new Map<string,number>(),now=Date.now();
   if(now-(mine.get(t.room)??0)<2000)return {ok:true};
   if(mine.size>=32)mine.clear();
   typed.set(p,mine.set(t.room,now));
   for(const w of boards())if(w.data.kind==='person'&&w.data.account!==p.account&&mayRead(w.data,t.room))send(w,notify('room.typing',{room:t.room,login:p.login,at:now}));
   return {ok:true};
  }
  if(method==='lead.started'){
   const st=check['lead.started'](params);
   if(!st)throw new Refused('invalid','lead.started is {at, hub?}');
   if(p.kind!=='token'||tokenScope(db,p.name!)!=='lead')throw new Refused('denied','Only the lead tells when it started');
   controlled().leadStarted(p.name!,st);
   return {ok:true};
  }
  // When it last opened its session, and a restart under way.
  if(method==='lead.view'){
   if(p.kind!=='person'||!options.access?.operator(who(p)))throw new Refused('denied','Only signed-in hub operators see this');
   if(!check['lead.view'](params))throw new Refused('invalid','lead.view takes no arguments');
   return controlled().leadStatus(actorOf(p));
  }
  // Its session closed and opened again (controls.ts): the board's way to it, as lead_restart is the agents'.
  if(method==='lead.restart'){
   if(p.kind!=='person'||!options.access?.operator(who(p)))throw new Refused('denied','Only signed-in hub operators restart the lead here');
   const r=check['lead.restart'](params);
   if(!r)throw new Refused('invalid','lead.restart takes {now?}');
   return controlled().leadRestart(actorOf(p),!!r.now);
  }
  // Task cards for one view of the board (board.ts, work): the snapshot carries none.
  // Every room the viewer may read (the Rooms view): the snapshot carries the live ones only.
  if(method==='rooms.list'){
   if(!check['rooms.list'](params)||!options.board)throw new Refused('invalid','rooms.list takes no arguments');
   const w=who(p);
   return (w.kind==='person'&&options.access?options.access.prepare(w):Promise.resolve()).then(()=>({rooms:options.board!.rooms(w),viewer:options.board!.viewer(w)}));
  }
  if(method==='work.counts'){
   if(!check['work.counts'](params)||!options.board)throw new Refused('invalid','work.counts takes no arguments');
   return options.board.counts();
  }
  if(method==='work.list'){
   const r=check['work.list'](params);
   if(!r||!options.board)throw new Refused('invalid','work.list takes {live?, recent?, repo?, number?, ids?, limit?}');
   return {work:options.board.work(r)};
  }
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
  if(method==='hub.update.status'||method==='hub.update'){
   if(p.kind!=='person'||!options.access?.operator(who(p)))throw new Refused('denied','Only signed-in hub operators control updates');
   if(!check[method](params))throw new Refused('invalid',method+' takes no arguments');
   const updates=options.updates??unavailableUpdates;
   if(method==='hub.update')return options.controls?options.controls.hubUpdate(actorOf(p)):updates.request();
   return updates.look?updates.look().then(()=>updates.status()):updates.status();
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
   const by=actorOf(p),control=controlled();
   if(method==='role.remove'){
    const r=check['role.remove'](params);
    if(!r)throw new Refused('invalid','role.remove takes {name, project?}');
    return control.roleRemove(by,{name:r.name,project:r.project}).then(()=>({removed:r.name,...r.project?{project:r.project}:{}}));
   }
   const r=check['role.define'](params);
   if(!r)throw new Refused('invalid','role.define takes {name, prompt, base?, project?}: a name of lowercase letters, digits and dashes, starting with a letter, at most 32, a prompt of at most 32 KiB, a project OWNER/NAME for a role of one project, and requires, what its tasks need on a node; model (fast, standard or strong) and effort (low, medium, high, xhigh or max), what its tasks run with at least (null clears)');
   return control.roleDefine(by,r).then(version=>{
    const made=coord.roleIn(r.name,r.project??'');
    return {name:r.name,version,...made?.project?{project:made.project}:{}};
   });
  }
  // Pull requests' way to a merge (prs.ts): what GitHub shows and Kinetic's public work, for every board.
  if(method==='project.prs'||method==='pr.status'){
   const r=method==='pr.status'?check['pr.status'](params):check['project.prs'](params);
   if(!r||!options.prs)throw new Refused('invalid',method==='pr.status'?'pr.status takes {repo, number}':'project.prs takes {repo?, state?}');
   const mapped=(e:unknown)=>{throw e instanceof ItemsError?new Refused(e.code==='not-found'?'not-found':'invalid',e.message):e};
   // Who held a merge and why is for the project's maintainers and the operators; everyone else sees that it is held.
   const w=who(p),access=options.access;
   const sees=async(repo:string)=>p.kind==='token'||!!access?.operator(w)||(!!access&&w.kind==='person'&&(await access.prepare(w,[repo]),access.maintains(w,repo)));
   const shown=async(s:PrStatus)=>!s.held||await sees(s.repo)?s:{...s,held:{by:null,by_kind:null,why:null,at:s.held.at},
    blockers:s.blockers.map(b=>b.kind==='held'?{kind:b.kind,detail:'held on the hub until its maintainers release it'}:b)};
   if(method==='pr.status'){const q=r as {repo:string,number:number};return options.prs.get(q.repo,q.number).then(shown).catch(mapped)}
   const q=r as {repo?:string,state?:'open'|'all'};
   return options.prs.list(q.repo??null,q.state??'open').then(async l=>({...l,prs:await Promise.all(l.prs.map(shown))})).catch(mapped);
  }
  // Holding a merge on the hub (prs.ts): the project's maintainers and the operators, signed in on the
  // board, or a token (the lead releases only what a lead held). pr.held reads it.
  if(method==='pr.held'||method==='pr.hold'||method==='pr.release'){
   const r=check[method](params) as {repo:string,number:number,why?:string}|null;
   if(!r||!options.prs)throw new Refused('invalid',method==='pr.hold'?'pr.hold takes {repo, number, why}: why of 1 to 500 characters':`${method} takes {repo, number}`);
   const prs=options.prs,access=options.access,w=who(p);
   const mapped=(e:unknown)=>{throw e instanceof ItemsError?new Refused(e.code==='not-found'?'not-found':e.code==='denied'?'denied':'invalid',e.message):e};
   const scope=p.kind==='token'?tokenScope(db,p.name!):null;
   const actor=async():Promise<{by:string,by_kind:'lead'|'operator'|'maintainer'}|null>=>{
    if(p.kind==='token')return {by:p.name!,by_kind:scope==='lead'?'lead':'operator'};
    if(w.kind!=='person'||!access)return null;
    if(access.operator(w))return {by:w.login,by_kind:'operator'};
    await access.prepare(w,[r.repo]);
    return access.maintains(w,r.repo)?{by:w.login,by_kind:'maintainer'}:null;
   };
   return actor().then((a):unknown=>{
    if(!a)throw new Refused('denied',w.kind==='anonymous'?'Sign in to see or change holds':`Only maintainers of ${r.repo} and the hub's operators hold and release its merges`);
    if(method==='pr.held')return prs.held(r.repo,r.number);
    if(method==='pr.hold')return prs.hold(r.repo,r.number,r.why!,a);
    return controlled().release(actorOf(p),r.repo,r.number,false,{},a.by_kind==='maintainer');
   }).catch(mapped);
  }
  // A draft's report migration lines, and their correction before its first publication (#146): an operator signed in
  // on the board only, never a maintainer, a node (an agent) or a token (the lead and operators have draft_breaking).
  // The view shows the reports' lines; the preview checks a correction and records nothing; the confirmation records
  // it only while the draft is as previewed (fingerprint). Nothing here publishes.
  if(method==='draft.migration'||method==='draft.migration_preview'||method==='draft.migration_correct'){
   const r=check[method](params) as (DraftRetire&{fingerprint?:string,why?:string})|null;
   if(!r)throw new Refused('invalid',method==='draft.migration'?'draft.migration takes {repo, number}'
    :`${method} takes {repo, number, revision, retire: [{revision, index, digest}], successor: {index, digest}${method==='draft.migration_correct'?', fingerprint, why':''}}`);
   if(!(p.kind==='person'&&options.access?.operator(who(p))))
    throw new Refused('denied',p.kind==='anonymous'?'Sign in on the board as an operator to correct a draft\'s migration notes':'Only the hub\'s operators, signed in on the board, correct a draft\'s migration notes');
   if(method==='draft.migration')return controlled().migrationView(actorOf(p),r.repo,r.number);
   const sel={repo:r.repo,number:r.number,revision:r.revision,retire:r.retire,successor:r.successor};
   if(method==='draft.migration_preview')return controlled().migrationPreview(actorOf(p),sel);
   return controlled().migrationCorrect(actorOf(p),sel,r.fingerprint!,r.why!.trim());
  }
  // A metadata-only commit someone pushed on a published draft's branch (#166): previewed (nothing recorded) and
  // acknowledged for the latest revision (recorded only, with its audit and a note to the lead), by an operator signed in
  // on the board only, never a maintainer, a node (an agent) or a token. The lead publishes separately (draft_publish).
  if(method==='draft.successor'||method==='draft.successor_acknowledge'){
   const r=check[method](params) as (DraftSuccessorAck|PrRef)|null;
   if(!r)throw new Refused('invalid',method==='draft.successor'?'draft.successor takes {repo, number}'
    :'draft.successor_acknowledge takes {repo, number, revision, parent, child, fingerprint, why}');
   if(!(p.kind==='person'&&options.access?.operator(who(p))))
    throw new Refused('denied',p.kind==='anonymous'?'Sign in on the board as an operator to acknowledge a commit on a draft\'s branch':'Only the hub\'s operators, signed in on the board, acknowledge a commit on a draft\'s branch');
   if(method==='draft.successor')return controlled().successorPreview(actorOf(p),r.repo,r.number);
   const a=r as DraftSuccessorAck;
   return controlled().successorAcknowledge(actorOf(p),{...a,why:a.why.trim()});
  }
  // Metrics (metrics.ts): a project's for its maintainers and the operators; the whole hub's for the operators.
  if(method==='metrics'){
   const r=check.metrics(params),access=options.access;
   if(!r||!options.metrics)throw new Refused('invalid','metrics takes {repo?, since?}');
   const w=who(p);
   const allowed=async()=>p.kind==='token'||!!access?.operator(w)||(!!r.repo&&!!access&&w.kind==='person'&&(await access.prepare(w,[r.repo]),access.maintains(w,r.repo)));
   return allowed().then(ok=>{
    if(!ok)throw new Refused('denied',r.repo?`Only maintainers of ${r.repo} and the hub's operators see its metrics`:'Only the hub\'s operators see the whole hub\'s metrics');
    return options.metrics!({repo:r.repo??null,since:r.since});
   });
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
    const role=(r as unknown as {role?:string}).role;
    // Given on the hub (no label): an operator's or a maintainer's, as the audit trail and the task say.
    const actor=w.kind==='person'?{login:w.login}:{token:p.name??'token',scope:'operator'};
    const origin=w.kind==='person'&&!access.operator(w)?'maintainer':'operator';
    if(method==='project.give'){
     const done=await items.give(r.repo,n,role,undefined,{origin});
     store.write(emit=>{emit('action.item_give',`${done.repo}#${n}`,{repo:done.repo,number:n,role:done.role,task:String(done.task),opened:done.created,origin,via:'board',by:actor})});
     itemsChanged(r.repo);
     // A writer that waits for a readiness record: why, and who confirms it.
     const waits=coord.gated(done.task)?readinessPublic(coord.readiness(done.task)!,coord.task(done.task)!.state):null;
     return {...done,task:String(done.task),...waits?{readiness:waits}:{}};
    }
    const done=await items.withdraw(r.repo,n);
    store.write(emit=>{emit('action.item_withdraw',`${done.repo}#${n}`,{repo:done.repo,number:n,cancelled:done.cancelled,via:'board',by:actor})});
    itemsChanged(r.repo);
    return done;
   }).catch(mapped);
  }
  // Projects on and off: operators switch (signed in on the board, or an operator token); the lead's token proposes.
  if(method==='project.set'){
   const r=check['project.set'](params);
   if(!r)throw new Refused('invalid','project.set takes {repo, active}');
   if(!(p.kind==='token'||(p.kind==='person'&&options.access?.operator(who(p)))))
    throw new Refused('denied',p.kind==='anonymous'?'Sign in as an operator to turn projects on or off':'Only the hub\'s operators turn projects on or off');
   return controlled().project(actorOf(p),r.repo,{active:r.active});
  }
  // The built-in pipeline's settings (settings.ts): the project's maintainers and the operators read them
  // (with the rules that apply there); operators change them, signed in or with an operator token.
  if(method==='project.settings'||method==='project.configure'){
   const r=check[method](params) as {repo:string}&Record<string,unknown>|null;
   if(!r||!options.settings)throw new Refused('invalid',method==='project.settings'?'project.settings takes {repo}':'project.configure takes {repo, work?, autopublish?, automerge?, review_delivery?, lead_merges_people_prs?, lead_merges_own_prs?, importance?, audit?, readiness?, rules?}');
   const w=who(p),access=options.access;
   const operator=p.kind==='token'?tokenScope(db,p.name!)==='operator':p.kind==='person'&&!!access?.operator(w);
   if(method==='project.configure'){
    if(!operator)throw new Refused('denied','Only the hub\'s operators change a project\'s pipeline settings');
    const {repo,...rest}=r;
    return controlled().project(actorOf(p),repo,rest);
   }
   const may=async()=>operator||p.kind==='token'||(p.kind==='person'&&!!access&&(await access.prepare(w,[r.repo]),access.maintains(w,r.repo)));
   return may().then(ok=>{
    if(!ok)throw new Refused('denied',`Only maintainers of ${r.repo} and the hub's operators see its pipeline settings`);
    return {repo:r.repo,settings:options.settings!.get(r.repo),can_change:operator,
     rules:(options.rules?.list(r.repo)??[]).filter(x=>!x.project||x.project.toLowerCase()===r.repo.toLowerCase()).map(x=>({name:x.name,project:x.project,on:x.on,roles:x.roles.map(y=>y.role),builtin:!!x.builtin,off:x.off}))};
   });
  }
  // Why agents are free (the board's "Agents and work"): the free and running slots, and every active project's
  // backlog with each open item accounted for. The hub's operators read it; a project's maintainers read theirs (project.backlog).
  if(method==='hub.backlog'){
   if(!check['hub.backlog'](params)||!options.backlog||!options.capacity)throw new Refused('invalid','hub.backlog takes {}');
   const w=who(p),access=options.access;
   if(!(p.kind==='token'||(p.kind==='person'&&!!access?.operator(w))))throw new Refused('denied','Only the hub\'s operators see the whole backlog');
   const r=options.capacity.report();
   return options.capacity.backlog(r,{accounted:true}).then(b=>({free:r.free,running:r.running,queue:{open:r.queue.open,takeable:r.queue.takeable},
    nodes:r.nodes.length,...b}));
  }
  // A project's backlog (backlog.ts), with every open item accounted for: its maintainers and the operators read it.
  if(method==='project.backlog'){
   const r=check['project.backlog'](params);
   if(!r||!options.backlog)throw new Refused('invalid','project.backlog takes {repo}');
   const w=who(p),access=options.access;
   const operator=p.kind==='token'||(p.kind==='person'&&!!access?.operator(w));
   const may=async()=>operator||(p.kind==='person'&&!!access&&(await access.prepare(w,[r.repo]),access.maintains(w,r.repo)));
   return may().then(async ok=>{
    if(!ok)throw new Refused('denied',`Only maintainers of ${r.repo} and the hub's operators see its backlog`);
    const opt={repo:r.repo,accounted:true};
    const b=options.capacity?await options.capacity.backlog(options.capacity.report(),opt):await options.backlog!.report(opt);
    return {repo:r.repo,...b};
   });
  }
  // Findings (findings.ts): the hub's operators see every project's, maintainers their projects'. They and
  // operator tokens file, dismiss, reopen and merge; the lead's token proposes filing (an operator approves)
  // and may dismiss and merge.
  if(method==='findings.list'||method==='finding.file'||method==='finding.dismiss'||method==='finding.reopen'||method==='finding.merge'){
   const f=options.findings,access=options.access;
   const r=check[method](params) as Record<string,any>|null;
   if(!r||!f)throw new Refused('invalid',`${method} takes ${method==='findings.list'?'{repo?, state?}':method==='finding.merge'?'{id, into}':method==='finding.dismiss'?'{id, why}':'{id, why?}'}`);
   const w=who(p);
   const actor=p.kind==='person'?{login:p.login!}:{token:p.name!,scope:p.kind==='token'?tokenScope(db,p.name!):''};
   if(p.kind!=='token'&&!(p.kind==='person'&&access))throw new Refused('denied','Sign in to see findings');
   const mayIn=async(repo:string)=>p.kind==='token'||(await access!.prepare(w,[repo]),access!.maintains(w,repo));
   if(method==='findings.list'){
    const q=r as {repo?:string,state?:'open'|'all'};
    if(q.repo)return mayIn(q.repo).then(ok=>{if(!ok)throw new Refused('denied',`Only maintainers of ${q.repo} and the hub's operators see its findings`);return {findings:f.list({repos:[q.repo!],state:q.state})}});
    if(p.kind==='token'||access!.operator(w))return {findings:f.list({state:q.state})};
    return access!.prepare(w).then(()=>{
     const mine=db.find<{full_name:string}>('projects',{active:1},{cols:['full_name']}).map(x=>x.full_name).filter(x=>access!.maintains(w,x));
     return {findings:f.list({repos:mine,state:q.state})};
    });
   }
   const repo=f.repoOf(r.id);
   if(!repo)throw new Refused('not-found',`No finding ${r.id}`);
   return mayIn(repo).then(async ok=>{
    if(!ok)throw new Refused('denied',`Only maintainers of ${repo} and the hub's operators decide its findings`);
    if(method==='finding.file'){
     return controlled().findingFile(actorOf(p),r.id,{why:r.why},p.kind==='person').catch(e=>{throw e instanceof ItemsError?new Refused('invalid',e.message):e});
    }
    if(method==='finding.dismiss')return f.dismiss(r.id,r.why,actor);
    if(method==='finding.reopen')return f.reopen(r.id,actor);
    return f.merge(r.id,r.into,actor);
   });
  }
  // Recommendations of retrospectives (retro.ts): for the operators and tokens.
  if(method==='recommendations.list'||method==='recommendation.decide'){
   const rt=options.retro;
   const r=check[method](params) as Record<string,any>|null;
   if(!r||!rt)throw new Refused('invalid',method==='recommendations.list'?'recommendations.list takes {repo?, state?}':'recommendation.decide takes {id, state, note?, into?}');
   if(!(p.kind==='token'||(p.kind==='person'&&options.access?.operator(who(p)))))
    throw new Refused('denied',p.kind==='anonymous'?'Sign in as an operator to see recommendations':'Only the hub\'s operators see recommendations');
   const actor=p.kind==='person'?{login:p.login!}:{token:p.name!,scope:tokenScope(db,p.name!)};
   if(method==='recommendations.list')return {enabled:rt.enabled,recommendations:rt.list({repos:r.repo?[r.repo]:null,state:r.state})};
   return r.state==='merged'?rt.merge(r.id,r.into,actor):rt.decide(r.id,r.state,r.note,actor);
  }
  // The lead's notes (memory.ts): the operators read and correct them.
  if(method==='memory.list'||method==='memory.keep'||method==='memory.forget'){
   const m=options.memory,r=check[method](params) as Record<string,any>|null;
   if(!r||!m)throw new Refused('invalid',method==='memory.list'?'memory.list takes {query?, at?, topic?, repo?}':method==='memory.keep'?'memory.keep takes {title, text, repo?, topics?, about?, id?}':'memory.forget takes {id, why?}');
   if(!(p.kind==='person'?options.access?.operator(who(p)):p.kind==='token'&&tokenScope(db,p.name!)==='operator'))throw new Refused('denied','Only the hub\'s operators see the lead\'s notes');
   const actor=p.kind==='person'?{login:p.login!}:{token:p.name!,scope:tokenScope(db,p.name!)};
   if(method==='memory.list')return m.recall(r);
   return method==='memory.keep'?m.keep(r,actor):m.forget(r.id,r.why,actor);
  }
  if(method==='room.post'||method==='room.read'||method==='room.route'){
   const speaker=person(p);
   if(method==='room.read'){
    const r=check['room.read'](params);
    if(!r)throw new Refused('invalid','room.read takes {room, since?, last?}');
    const task=taskOf(r.room),item=itemOf(r.room);
    // People also get how far they read the room and what became of messages meant for agents.
    const read=()=>{
     const messages=rooms.read(speaker??{kind:'anonymous'},r.room,r.since,200,r.last);
     if(!speaker||p.kind==='node')return {messages};
     const seen=p.kind==='person'?readTo(db,p.account??-1,[r.room]).get(r.room)??null:null;
     return {messages,deliveries:deliveries(r.room,messages),...p.kind==='person'?{seen}:{},lead:{online:leadOnline()},brain:{online:leadOnline()}};
    };
    if(options.access&&speaker?.kind==='person'&&(task!==null||item))return (item?options.access.prepare(who(p),[item.repo]):options.access.prepareTask(who(p),task!)).then(read);
    return read();
   }
   if(method==='room.route'){
    const r=check['room.route'](params);
    if(!r)throw new Refused('invalid','room.route takes {room, text?, kind?, mentions?, reply_to?}');
    if(!speaker)throw new Refused('denied','Sign in with GitHub, or use a token, to post');
    const route=()=>{const x=rooms.route(speaker,r.room,r.text??'',{kind:r.kind,mentions:r.mentions,reply_to:r.reply_to,...r.task!==undefined?{task:rooms.topic(r.room,Number(r.task))}:{}}),online=leadOnline();return {...x,lead_online:online,brain:x.lead,brain_online:online}};
    return speaker.kind==='person'?prepareFor(p,r.room,r.text??'',r.mentions).then(route):route();
   }
   const r=check['room.post'](params);
   if(!r)throw new Refused('invalid','room.post takes {room, text, kind?, mentions?, reply_to?, decision?, choice?, task?}: an answer may give choice, the label of an option of the question, with text or without; task, in an item\'s room, the topic (a task on the item) to post into');
   if(!speaker)throw new Refused('denied','Sign in with GitHub, or use a token, to post');
   const post=()=>{
    const m=rooms.post(speaker,r.room,r.text??'',{kind:r.kind,mentions:r.mentions,reply_to:r.reply_to,decision:r.decision,...r.choice!==undefined?{choice:r.choice}:{},...r.task!==undefined&&speaker.kind!=='agent'?{task:rooms.topic(r.room,Number(r.task))}:{}});
    // What a person writes they have read.
    if(p.kind==='person'&&p.account!=null)seen(p,r.room,m.seq);
    return m;
   };
   // Whether a person maintains the task's project, or may talk to a mentioned agent, is GitHub's answer: ask before deciding.
   return speaker.kind==='person'?prepareFor(p,r.room,r.text??'',r.mentions).then(post):post();
  }
  // What earlier attempts left on the nodes, and its removal (node-clean.ts): the operators, as the lead does with nodes_clean.
  if(method==='nodes.clean'){
   const w=who(p);
   if(!views||!options.access?.operator(w))throw new Refused('denied','Only the hub\'s operators clean the nodes');
   const q=check['nodes.clean'](params);
   if(!q)throw new Refused('invalid','nodes.clean takes {pins?, apply?}');
   const by=p.kind==='person'?{login:p.login!}:{token:p.name!};
   return nodeCleaning({nodes:views,requestNode:queries.requestNode})(q).then(r=>{
    const done=r.nodes.filter(n=>n.before);
    if(done.length)store.write(emit=>{for(const n of done)emit('node.cleaned',n.pin,{state:n.state,before:n.before,left:n.entries??null,by},false)});
    return r;
   });
  }
  if(method==='nodes.list'||method==='node.get'||method==='node.hold'||method==='node.release'||method==='node.update'||method==='node.forget'){
   if(!views)throw new Refused('not-found','Unknown method');
   const w=who(p);
   if(p.kind==='anonymous'||p.kind==='node')throw new Refused('denied','Sign in to see your nodes');
   if(method==='nodes.list'){
    const l=check['nodes.list'](params);
    if(!l)throw new Refused('invalid','nodes.list takes {replaced?}');
    return views.list(w,l);
   }
   const r=method==='node.hold'?check['node.hold'](params):method==='node.update'?check['node.update'](params):check[method](params);
   if(!r)throw new Refused('invalid',`${method} takes {pin${method==='node.hold'?', hold':''}}`);
   if(method==='node.get'){const n=views.get(w,r.pin);if(!n)throw new Refused('not-found','No such node');return n}
   if(method==='node.forget'){
    // Its owner or an operator; an online node is refused (forgetting is for computers gone for good).
    // Anyone else is told what node.get tells them: there is no such node.
    if(!views.get(w,r.pin))throw new Refused('not-found','No such node');
    return controlled().nodeForget(actorOf(p),r.pin,{},p.kind==='person');
   }
   if(!options.access?.operator(w))throw new Refused('denied','Only the hub\'s operators hold or release nodes');
   const by=actorOf(p),control=controlled();
   if(method==='node.update')return control.nodeUpdate(by,r.pin);
   if(method==='node.hold'){
    const on=(r as unknown as {hold:boolean}).hold;
    return control.nodeHold(by,r.pin,on).then(()=>({pin:r.pin,hold:on}));
   }
   return control.nodeRelease(by,r.pin).then(released=>({pin:r.pin,released}));
  }
  // Asking a person (rooms.ts, ask): people on the board and the lead. The lead may name a task that
  // waits on the answer.
  if(method==='room.ask'){
   const r=check['room.ask'](params);
   if(!r)throw new Refused('invalid','room.ask takes {room, who, text, options?, task?}: who is a login, operators or maintainers; options 1 to 8, each a label or {label, detail?, recommended?} (at most one recommended)');
   const speaker=person(p);
   if(!speaker||p.kind==='node')throw new Refused('denied','Sign in with GitHub, or use a token, to ask');
   if(r.task!==undefined&&p.kind!=='token')throw new Refused('denied','Only the lead makes a task wait on a question');
   const ask=()=>{
    const task=r.task!==undefined?Number(r.task):undefined;
    const q=rooms.ask(speaker,r.room,r.who,r.text,{...r.options?{options:r.options}:{},...task!==undefined?{task}:{}});
    if(task!==undefined){const t=coord.task(task);if(t&&(t.state==='assigned'||t.state==='waiting'))coord.waiting(task,t.attempts,q.seq)}
    if(p.kind==='person'&&p.account!=null)seen(p,q.room,q.seq);
    return q;
   };
   return speaker.kind==='person'?prepareFor(p,r.room,r.text).then(ask):ask();
  }
  // An item's planned steps (plans.ts) and what each waits for, for those who may read the item's room.
  if(method==='plans.list'){
   const r=check['plans.list'](params);
   if(!r)throw new Refused('invalid','plans.list takes {repo, number}');
   const room=itemRoom(r.repo,r.number);
   if(!rooms.canRead(person(p)??{kind:'anonymous'},room))return {plans:[]};
   const w=who(p),access=options.access;
   // A reader of the target may not see the prerequisite. Keep the step visibly blocked.
   const canSee=(ref:string)=>{
    const id=planOf(ref);
    const item=id===null?graphItem(ref):db.get<{repo:string,number:number}>('plan',{id},{cols:['repo','number']});
    if(item)return access?.seesItem(w,item.repo,item.number);
    return ref.startsWith('task:')&&access?.seesTask(w,Number(ref.slice(5)));
   };
   return {plans:db.find<{id:number,role:string,why:string,by:string,state:string,task:number|null,detail:string|null,created_at:number}>('plan',{repo:ci(r.repo),number:r.number},{order:'id',cols:['id','role','why','by','state','task','detail','created_at']})
    .filter(x=>x.state==='planned'||x.state==='refused').map(x=>{
     const ref=planRef(x.id),waits=new Set<string>();
     // Stored diagnostics can name private sources even after their edges are gone.
     const detail=access?.operator(w)?x.detail:null;
     for(const {status,path:[source]} of kg.dependencies(ref)){
      const visible=canSee(source);
      if(status!=='satisfied')waits.add(visible?source:'private dependency');
     }
     return {...x,detail,ref,waits_for:[...waits]};
    })};
  }
  // What was recorded as decided (decisions.ts), in the rooms this viewer may read: the board's conversation with the lead.
  if(method==='decisions.list'){
   const r=check['decisions.list'](params);
   if(!r)throw new Refused('invalid','decisions.list takes {room?}');
   const w=person(p)??{kind:'anonymous' as const};
   return {decisions:decisions(db,{...r.room?{rooms:[r.room]}:{},limit:200}).filter(d=>rooms.canRead(w,d.room)).slice(0,100)};
  }
  // Who fills the role of advisor, and what it and the lead said to each other outside the control room (rooms.ts, withAdvisor).
  if(method==='advisor.list'){
   if(!check['advisor.list'](params))throw new Refused('invalid','advisor.list takes no arguments');
   const w=person(p);
   if(!w||!rooms.canRead(w,CONTROL_ROOM))throw new Refused('denied','Only the lead, the advisor and the operators read this');
   return {advisors:db.find<{name:string,github:string|null}>('token',{scope:'advisor',revoked_at:null},{order:'created_at',cols:['name','github']}),messages:rooms.withAdvisor(w)};
  }
  // "Needs you" (board.ts, needs): what waits on this person, and taking an entry off it.
  if(method==='needs.list'||method==='needs.dismiss'){
   if(!options.board)throw new Refused('not-found','Unknown method');
   if(method==='needs.list'){
    if(!check['needs.list'](params))throw new Refused('invalid','needs.list takes no arguments');
    const w=who(p);
    return (w.kind==='person'&&options.access?options.access.prepare(w):Promise.resolve()).then(()=>({needs:options.board!.needs(w),viewer:options.board!.viewer(w)}));
   }
   const r=check['needs.dismiss'](params);
   if(!r)throw new Refused('invalid','needs.dismiss takes {seq}');
   if(p.kind!=='person'||p.account==null)throw new Refused('denied','Sign in with GitHub to keep your list');
   const w=who(p);
   if(!options.board.needs(w).some(n=>n.request===r.seq))throw new Refused('invalid','That is not on your list');
   options.board.dismiss(p.account,r.seq,r.later===true);
   const q=rooms.message(r.seq);
   if(q?.kind==='question')store.write(emit=>{
    const login=w.kind==='person'?w.login:'a person',f=q.from as Record<string,any>;
    const say=(x:Record<string,unknown>)=>emit('room.message',q.room,{from:{kind:LEAD_WIRE,name:'hub'},...x},false);
    // Put aside for later: only the lead hears, about its own question.
    if(r.later){
     if(isLeadKind(f.kind)&&f.scope==='lead')say({kind:'note',mentions:['lead'],for:LEAD_WIRE,
      text:`@lead ${login} put your question (message ${r.seq}) aside for later without answering it. It comes back to their "Needs you" in ${Math.round(backAfterMs/3600_000)} hours while nobody answers it. `+
       'If they may not have understood it, ask again in plain words: what happened, what you need from them, and what each answer does.'});
     return;
    }
    // Sent back: the question goes back to whoever asked it, to decide. A person's to that person; a working agent's
    // to its agent; the lead's, the hub's and an ended task's to the lead.
    const why=`${login} sent back the question (message ${r.seq}) without answering it: it is not theirs to decide, or not needed any more.`;
    const task=f.kind==='agent'&&typeof f.task==='number'?db.get<{state:string}>('task',{id:f.task},{cols:['state']}):null;
    if(f.kind==='person'&&typeof f.login==='string')
     say({kind:'question',mentions:[f.login],text:`@${f.login} ${why} It is yours again: withdraw it by answering it yourself, or ask whoever should decide.`});
    else if(task&&['open','assigned','waiting'].includes(task.state))
     say({kind:'note',mentions:[`agent:${f.task}`],task:f.task,text:`@agent:${f.task} ${why} Go on without it, or put it to the lead.`});
    else say({kind:'question',mentions:['lead'],for:LEAD_WIRE,
     text:`@lead ${why} It is yours now: if nothing waits on it any more, close it by answering it yourself (kind answer, reply_to ${r.seq}); if something does, ask whoever should decide, in plain words: what happened, what you need from them, and what each answer does.`});
   });
   rooms.settle.update(q?.room??'');
   for(const ws of sockets)if(ws.data.kind==='person'&&ws.data.account===p.account&&ws.data.topics)send(ws,notify('needs.dismissed',{seq:r.seq}));
   return {seq:r.seq,dismissed:true};
  }
  if(method==='room.seen'){
   const r=check['room.seen'](params);
   if(!r)throw new Refused('invalid','room.seen takes {room, seq}');
   if(p.kind!=='person'||p.account==null)throw new Refused('denied','Sign in with GitHub to keep what you read');
   return {room:r.room,seq:seen(p,r.room,r.seq)};
  }
  if(p.kind!=='node')throw new Refused('denied',p.kind==='anonymous'?'Authenticate first':'Only nodes call this');
  const pin=p.pin!;
  switch(method){
   case 'node.ping':
    if(!check['node.ping'](params))throw new Refused('invalid','node.ping takes no arguments');
    return {ok:true};
   case 'ready':{
    const r=check.ready(params);if(!r)throw new Refused('invalid','ready takes {agents, projects}');
    const {agents,projects,...detail}=r;
    coord.ready(pin,{account:p.account??null,login:p.login??null},agents,projects,detail);
    return {ok:true};
   }
   case 'task.journal':{const r=check['task.journal'](params);if(!r)throw new Refused('invalid','Invalid task.journal');return {ok:true,...coord.journal(pin,r)}}
   case 'task.checkpoint':{const r=check['task.checkpoint'](params);if(!r)throw new Refused('invalid','Invalid task.checkpoint');return {ok:true,...coord.checkpoint(pin,r)}}
   case 'task.done':{const r=check['task.done'](params);if(!r)throw new Refused('invalid','Invalid task.done');return {ok:true,...coord.done(pin,r)}}
   case 'task.yield':{const r=check['task.yield'](params);if(!r)throw new Refused('invalid','Invalid task.yield');return {ok:true,...coord.yield(pin,r)}}
   case 'task.usage':{const r=check['task.usage'](params);if(!r)throw new Refused('invalid','Invalid task.usage');return {ok:true,...coord.usage(pin,r)}}
   case 'task.checked_out':{const r=check['task.checked_out'](params);if(!r)throw new Refused('invalid','Invalid task.checked_out');return {ok:true,...coord.checkedOut(pin,r)}}
   case 'task.fail':{const r=check['task.fail'](params);if(!r)throw new Refused('invalid','Invalid task.fail');return {ok:true,...coord.fail(pin,r)}}
   case 'room.delivered':{
    const r=check['room.delivered'](params);if(!r)throw new Refused('invalid','Invalid room.delivered');
    const a=/^\d{1,15}$/.test(r.task)?coord.attempt(Number(r.task),r.attempt):null;
    if(!a||a.node!==pin)throw new Refused('denied','Not your attempt');
    const m=rooms.message(r.seq);
    if(!m)throw new Refused('invalid','No such message');
    // Once per message, attempt and state: a node sends again after a reconnect.
    const known=deliveredIn(m.room).some(d=>d.seq===r.seq&&d.task===Number(r.task)&&d.attempt===r.attempt&&d.state===r.state);
    if(!known)store.write(emit=>emit('room.delivered',m.room,{seq:r.seq,task:Number(r.task),attempt:r.attempt,state:r.state},false));
    return {ok:true};
   }
  }
  throw new Refused('not-found','Unknown method');
 }

 const errorCode=(e:unknown)=>e instanceof Refused?{denied:codes.denied,stale:codes.stale,invalid:codes.params,'not-found':codes.method}[e.code]
  :e instanceof RoomError?{denied:codes.denied,muted:codes.denied,busy:codes.busy,invalid:codes.params,'not-found':codes.params}[e.code]:codes.internal;

 const websocket:WebSocketHandler<Peer>={
  maxPayloadLength:limits.frame,
  // The board's snapshot runs to hundreds of KB of JSON, sent whole through a proxy that does not compress it.
  perMessageDeflate:true,
  idleTimeout:0,
  sendPings:false,
  open(ws){
   sockets.add(ws);
   const latest=options.releases?.latest();
   send(ws,notify('hello',{protocol:PROTOCOL,nonce:ws.data.nonce,now:store.now(),...latest?{latest}:{}}));
  },
  message(ws,raw){
   const p=ws.data;p.missed=0;
   const t=store.now();
   if(t-p.window.start>=60_000)p.window={start:t,count:0};
   if(++p.window.count>rates[p.kind]){ws.close(1008,'rate');return}
   const m=parseMessage(typeof raw==='string'?raw:Buffer.from(raw));
   if(!m){send(ws,fail(0,codes.parse,'Not a JSON-RPC 2.0 message'));return}
   if(!('method' in m)){queries.receive(ws,m);return}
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
    if(result instanceof Promise){
     const answer=(v:unknown)=>{if(id!==undefined&&ws.readyState===1)send(ws,reply(id,v))};
     // A read that waited for the same lookup as the peer's feed may count events the feed still holds: those go first.
     result.then(v=>p.feed&&!options.access!.unsettled(who(p),p.feed.repo)?p.feed.done.then(()=>answer(v)):answer(v),failed);
    }
    else if(id!==undefined)send(ws,reply(id,result));
   }catch(e){failed(e)}
  },
  pong(ws){ws.data.missed=0},
  close(ws){
   queries.drop(ws);
   live.drop(ws);
   sockets.delete(ws);
   const p=ws.data;
   if(p.feed)ended(p,p.feed);
   if(p.kind==='token')presence();
   if(p.kind==='node'&&!p.replaced&&nodes.get(p.pin!)===ws){nodes.delete(p.pin!);coord.lost(p.pin!)}
  },
 };

 // The one timer: ping every socket; one that missed two pings is closed.
 function pingTick(){
  for(const ws of sockets){
   if(ws.data.missed>=2){ws.close(1001,'timeout');continue}
   ws.data.missed++;ws.ping();
  }
 }
 const timer=setInterval(pingTick,options.pingMs??20_000);
 timer.unref?.();
 wake();

 options.controls?.connect({lead(){
  const on=[...sockets].filter(ws=>ws.data.kind==='token'&&!!ws.data.topics&&tokenScope(db,ws.data.name!)==='lead');
  const w=on.find(ws=>ws.data.topics!.has('lead'))??on[0];
  return w?{name:w.data.name!,restarts:w.data.topics!.has('lead')}:null;
 },online:pin=>nodes.has(pin),tell:(pin,method,params)=>{const ws=nodes.get(pin);return !!ws&&send(ws,notify(method as never,params as never))},pump});

 // An issue or pull request of a project changed: open boards reload that project's list.
 function itemsChanged(repo:string){
  live.heard({type:'project.items',subject:repo,data:{repo}});
  for(const ws of sockets)if(ws.data.kind!=='node'&&ws.data.topics)send(ws,notify('project.items',{repo}));
 }

 return {
  websocket,
  /** The lead's token called a tool (mcp.ts): boards see it at work. */
  acted,
  requestNode:queries.requestNode,
  pump,
  // The Nodes view (nodes.ts), for MCP's nodes_list and node_get.
  views,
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
  // One ping round now, as the timer does: for tests, which cannot wait out a real interval.
  pingTick,
  // A newer release: every node hears it at once (hub.latest).
  leadListens,leadHears,
  announce(latest:string){for(const ws of nodes.values())send(ws,notify('hub.latest',{latest}))},
  send:(pin:string,assign:TaskAssign)=>{const ws=nodes.get(pin),sent=!!ws&&send(ws,notify('task.assign',assign));if(sent)assigned(assign);return sent},
  stop(){
   for(const t of Object.values(telling))if(t?.timer)clearTimeout(t.timer);
   clearInterval(timer);
   stopped=true;cancelWake?.();cancelWake=null;wakeAt=null;
   live.stop();
   for(const ws of sockets){queries.drop(ws);ws.close(1001,'shutdown')}
  },
 };
}
export type Bus=ReturnType<typeof bus>;
