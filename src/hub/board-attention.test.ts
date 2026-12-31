import {afterAll,beforeAll,expect,mock,test} from 'bun:test';
import {countUnit,navCounts,needsYou,tabTitle,withMe} from '../../web/src/board/attention';
import type {Message,RoomInfo,Viewer,Waiting} from '../../web/src/board/types';

// The board's tab (its title, the dot on its icon) and the installed app's badge count "Needs you" only;
// rooms with unread messages and the lead's unread replies are counted in the navigation, neutrally.
// The first tests run the board's own code (hub.ts takes the bus's messages, notify.ts shows them) in a
// stand-in browser: a socket that answers the board's calls, a tab title, an icon link, an app badge, the
// system's notifications, and a clock that moves only by pass.

const BASE='Kinetic board - board.test';
const room=(name:string,unread:number,extra:Partial<RoomInfo>={}):RoomInfo=>({room:name,public:true,task:null,item:null,settled:false,messages:unread,last:unread||null,last_ts:unread?1:null,recent:[],seen:0,unread,new:unread>0,...extra});
const need=(request:number,r:string):Waiting=>({kind:'question',request,ts:request,room:r,task:null,from:{kind:'person',login:'bob'},text:'Which one?',to:'you'});
const person={kind:'person' as const,login:'alice',operator:false,maintains:[]};

// The stand-in browser.
const icon={rel:'icon',href:'/icon.svg'};
const badges:number[]=[]; // the app badge's calls: n, or 0 when cleared
const store=new Map<string,string>();
let socket:FakeSocket|null=null;
// What the hub would answer now, the calls it got, and the answers kept back (late, by method) until a test lets them go.
const truth={needs:[] as Waiting[],rooms:[] as RoomInfo[],more:false,thread:[] as Message[]};
const refused=new Set<string>(); // the methods the hub fails now
const calls:{method:string,params:any}[]=[];
const late:Record<string,(()=>void)[]>={};
// Timers of half a second and more wait for pass; shorter ones are real.
const realTimeout=globalThis.setTimeout,realNow=Date.now;
let ahead=0,timers:{id:number,at:number,fn:()=>void}[]=[],timerIds=1e9;
const intervals:(()=>void)[]=[];
const shown:{title:string,tag:string}[]=[]; // the system's notifications
class FakeNotification{static permission='granted';onclick=null;constructor(title:string,o:{tag:string}){shown.push({title,tag:o.tag});}close(){}}
class FakeSocket{
 static OPEN=1;
 readyState=1;
 onmessage:((m:{data:string})=>unknown)|null=null;
 onclose:(()=>void)|null=null;
 constructor(){socket=this;}
 send(raw:string){
  const m=JSON.parse(raw);
  calls.push({method:m.method,params:m.params});
  const result=structuredClone(m.method==='snapshot'?snapshot:m.method==='subscribe'?{seq:10,more:truth.more}:m.method==='needs.list'?{needs:truth.needs}:m.method==='rooms.list'?{rooms:truth.rooms}:m.method==='room.read'?{messages:truth.thread.filter(x=>x.room===m.params.room&&x.seq>(m.params.since??0)).slice(-m.params.last),seen:0}:{});
  const error=refused.has(m.method)?{code:-32603,message:'Internal error'}:undefined;
  const answer=()=>{this.onmessage?.({data:JSON.stringify({id:m.id,...error?{error}:{result}})});};
  if(late[m.method])late[m.method]!.push(answer);else queueMicrotask(answer);
 }
 close(){}
}
class FakeImage{onload:(()=>void)|null=null;set src(_:string){queueMicrotask(()=>this.onload?.());}}
const canvas={width:0,height:0,getContext:()=>({drawImage(){},beginPath(){},arc(){},fill(){},stroke(){},fillStyle:'',lineWidth:0,strokeStyle:''}),toDataURL:()=>'data:image/png;dot'};
const fakes:Record<string,unknown>={
 window:globalThis,
 document:{title:'Kinetic board',hidden:false,querySelector:(q:string)=>q==='link[rel="icon"]'?icon:null,addEventListener(){},createElement:()=>canvas},
 navigator:{userAgent:'test',setAppBadge:async(n:number)=>{badges.push(n);},clearAppBadge:async()=>{badges.push(0);}},
 matchMedia:()=>({matches:false}),
 localStorage:{getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>{store.set(k,v);},removeItem:(k:string)=>{store.delete(k);}},
 location:{protocol:'http:',host:'board.test',pathname:'/',search:''},
 WebSocket:FakeSocket,
 Notification:FakeNotification,
 setTimeout:(fn:()=>void,ms=0,...a:unknown[])=>{if(ms<500)return realTimeout(fn,ms,...a);timers.push({id:++timerIds,at:Date.now()+ms,fn});return timerIds;},
 clearTimeout:((clear)=>(id:any)=>{timers=timers.filter(t=>t.id!==id);if(typeof id!=='number'||id<1e9)clear(id);})(globalThis.clearTimeout),
 setInterval:(fn:()=>void)=>{intervals.push(fn);return 0;},
 Image:FakeImage,
 fetch:async()=>new Response('{"signIn":false,"user":null}'),
};
const saved=new Map<string,PropertyDescriptor|undefined>();
// Unread messages in two rooms and the lead's conversation, nothing in "Needs you" (the issue's board).
const snapshot={seq:10,lead:{online:true},board:{viewer:person,agents:{agents:0,nodes:0},today:{since:0,done:0,input_tokens:0,output_tokens:0,cost_usd:0},
 counts:{todo:0,doing:0,waiting:0,done:0,working:[],by_repo:{}},projects:[{repo:'acme/app'}],
 rooms:[room('#acme/app/1',2),room('#acme/app/2',1),room('#acme/app/3',0,{messages:4,last:4,last_ts:4}),room('#lead/alice',1)],waiting:[]}};

// The board's browser modules, typed here only as far as the test uses them (the root's typecheck has no DOM).
type Board={viewer:Viewer;waiting:Waiting[];rooms:Map<string,RoomInfo>;ready:boolean};
type Thread={messages:Message[]|null;whole:number|null;error:unknown};
let hub:{start:()=>void;currentState:()=>Board;noThread:Thread;followRoom:(room:string,had:Thread,show:(t:Thread)=>void)=>{look:(visible:boolean)=>void;stop:()=>void};markRead:(room:string,seq:number)=>void;dismiss:(seq:number)=>Promise<void>;useAllRooms:()=>boolean};
let notify:{setBaseTitle:(t:string)=>void};
let effects=false; // whether a hook called by hand runs its effect
const board=(m:string)=>import(`../../web/src/board/${m}`);
beforeAll(async()=>{
 for(const [k,v] of Object.entries(fakes)){saved.set(k,Object.getOwnPropertyDescriptor(globalThis,k));Object.defineProperty(globalThis,k,{value:v,configurable:true,writable:true});}
 // The board's modules use React's hooks only in components, which this test does not render; the root has no React.
 mock.module('react',()=>({useSyncExternalStore:(_:unknown,get:()=>unknown)=>get(),useEffect:(f:()=>void)=>{if(effects)f();},useState:(v:unknown)=>[v,()=>{}]}));
 Date.now=()=>realNow()+ahead;
 hub=await board('hub');
 notify=await board('notify');
});
afterAll(()=>{Date.now=realNow;for(const [k,d] of saved){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as Record<string,unknown>)[k];}});

const tick=()=>new Promise(r=>setTimeout(r,5));
/** The clock moves on by ms: what is due runs, in its order, and its calls are answered. */
async function pass(ms:number){
 const end=Date.now()+ms;
 for(let t;(t=timers.filter(t=>t.at<=end).sort((a,b)=>a.at-b.at)[0]);){
  timers=timers.filter(x=>x!==t);
  ahead+=Math.max(0,t.at-Date.now());
  t.fn();await tick();
 }
 ahead+=Math.max(0,end-Date.now());
 await tick();
}
const send=async(method:string,params:unknown)=>{socket!.onmessage!({data:JSON.stringify({method,params})});await tick();};
let seq=10;
const say=(r:string,data:Record<string,unknown>)=>send('event',{seq:++seq,ts:Date.now(),type:'room.message',subject:r,data:{kind:'message',text:'…',mentions:[],...data}});
const bob={kind:'person',login:'bob'};
const tab=()=>({title:(globalThis as any).document.title as string,dot:icon.href==='data:image/png;dot',badge:badges.at(-1)});
const nav=()=>navCounts(hub.currentState(),'alice');

test('the tab, its icon and the app badge count Needs you only, through live changes',async()=>{
 notify.setBaseTitle(BASE);
 hub.start();
 for(let i=0;i<50&&!socket;i++)await tick();
 expect(tab()).toEqual({title:BASE,dot:false,badge:0}); // nobody signed in yet
 await send('hello',{});
 for(let i=0;i<50&&!hub.currentState().ready;i++)await tick();

 // Unread only: two rooms and the lead's conversation, an empty "Needs you". No count, no dot, no badge.
 expect(hub.currentState().waiting).toEqual([]);
 expect(nav()).toEqual({needs:0,lead:1,rooms:3});
 expect(tab()).toEqual({title:BASE,dot:false,badge:0});
 // The lead answers: more unread, still nothing waits.
 await say('#lead/alice',{from:{kind:'brain',name:'lead'},text:'Done.'});
 expect(nav()).toEqual({needs:0,lead:2,rooms:3});
 expect(tab()).toEqual({title:BASE,dot:false,badge:0});

 // Several pending in one room: each counts.
 await say('#acme/app/3',{from:bob,kind:'question',mentions:['alice'],text:'First?'});
 const first=seq;
 await say('#acme/app/3',{from:bob,kind:'question',mentions:['alice'],text:'Second?'});
 const second=seq;
 expect(nav()).toEqual({needs:2,lead:2,rooms:4});
 expect(tab()).toEqual({title:`(2) ${BASE}`,dot:true,badge:2});

 // Mixed: a mention in a room already unread counts as one more entry; the page's own title stays after the count.
 await say('#acme/app/1',{from:bob,mentions:['alice'],text:'@alice look'});
 const mention=seq;
 notify.setBaseTitle(`Rooms - ${BASE}`);
 expect(nav()).toEqual({needs:3,lead:2,rooms:4});
 expect(tab()).toEqual({title:`(3) Rooms - ${BASE}`,dot:true,badge:3});
 notify.setBaseTitle(BASE);

 // Answered and dismissed: the count follows "Needs you".
 await say('#acme/app/3',{from:{kind:'person',login:'alice'},kind:'answer',reply_to:first,text:'This one.'});
 expect(tab()).toEqual({title:`(2) ${BASE}`,dot:true,badge:2});
 await send('needs.dismissed',{seq:mention});
 expect(nav()).toEqual({needs:1,lead:2,rooms:3});
 expect(tab()).toEqual({title:`(1) ${BASE}`,dot:true,badge:1});

 // The last pending entry resolved, unread left in two rooms and with the lead: no count, no dot, the badge cleared.
 await send('needs.dismissed',{seq:second});
 expect(hub.currentState().waiting).toEqual([]);
 expect(nav()).toEqual({needs:0,lead:2,rooms:3});
 expect(tab()).toEqual({title:BASE,dot:false,badge:0});
});

// Questions that are the lead's first, passed on or about a hold: the hub says when they wait on people (#277).
const hubSays={kind:'brain' as const,name:'hub'},lead={kind:'brain' as const,name:'lead',scope:'lead' as const};
/** The board, live and with nothing waiting; the hub's answers are the test's from here on. */
async function live(){
 if(!hub.currentState().ready){hub.start();for(let i=0;i<50&&!socket;i++)await tick();await send('hello',{});for(let i=0;i<50&&!hub.currentState().ready;i++)await tick();}
 notify.setBaseTitle(BASE);
 truth.needs=[];truth.rooms=[];truth.more=false;truth.thread=[];
 for(const i of intervals)i();
 while(timers.length)await pass(60_000);
 calls.length=shown.length=0;
}
/** What the lead put to a person instead of a question (passes), by message, as the hub lists it. */
const worded=new Map<number,Pick<Waiting,'from'|'text'|'passes'>>();
/** What the hub has now of a room: how many messages address the viewer, and which entries wait. */
function says(name:string,unread:number,...needs:number[]){
 const r=hub.currentState().rooms.get(name);
 hasRoom(name,unread,{messages:r?.messages??1,last:r?.last??null,seen:r?.seen??0});
 waits(name,...needs);
}
function hasRoom(name:string,unread:number,extra:Partial<RoomInfo>){truth.rooms=[...truth.rooms.filter(x=>x.room!==name),room(name,unread,{new:true,...extra})];}
function waits(name:string,...needs:number[]){
 truth.needs=[...truth.needs.filter(n=>n.room!==name),...needs.map(n=>({...need(n,name),from:hubSays,...worded.get(n)} as Waiting))];
}
const of=(name:string)=>{const s=hub.currentState();return {needs:s.waiting.filter(w=>w.room===name).map(w=>w.request),unread:s.rooms.get(name)?.unread??0};};
const asked=()=>({needs:calls.filter(c=>c.method==='needs.list').length,rooms:calls.filter(c=>c.method==='rooms.list').length});
const items=()=>send('project.items',{repo:'acme/app'});
const holdAsked=async(name:string,wait=60_000,ts=Date.now())=>{await send('event',{seq:++seq,ts,type:'room.message',subject:name,data:{from:hubSays,kind:'question',mentions:['alice'],text:'Release the hold?',about:'hold',lead_until:ts+wait,for:'brain'}});return seq;};
const passedOn=async(name:string,q:number,text='Does it still wait?',who='alice')=>{worded.set(seq+1,{from:lead,text,passes:q});await say(name,{from:lead,kind:'question',mentions:[who],text,about:'hold',passes:q});return seq;};
const nothing={needs:[] as number[],unread:0};

test('a question that is the lead\'s first counts and notifies when its time is over, once, and not before (#277)',async()=>{
 await live();
 const name='#acme/app/10',q=await holdAsked(name);
 says(name,0);
 await pass(59_000);
 expect(of(name)).toEqual(nothing);
 expect(tab()).toEqual({title:BASE,dot:false,badge:0});
 expect(shown).toEqual([]);
 expect(asked()).toEqual({needs:0,rooms:0});
 // In its room as ever, marked new.
 expect(hub.currentState().rooms.get(name)).toMatchObject({messages:1,last:q,new:true,recent:[{seq:q,text:'Release the hold?'}]});
 says(name,1,q);
 await pass(2500);
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(tab()).toEqual({title:`(1) ${BASE}`,dot:true,badge:1});
 expect(shown).toEqual([{title:'The hub asks you',tag:`need-${q}`}]);
 expect(asked()).toEqual({needs:1,rooms:1});
 // The refresh every few minutes finds nothing new.
 for(const i of intervals)i();
 await pass(1000);
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(shown).toHaveLength(1);
});

test('the lead\'s time is over by the hub\'s clock, also where this computer\'s is ahead (#277)',async()=>{
 await live();
 await send('hello',{now:Date.now()-600_000});
 await pass(1000);
 const name='#acme/app/11',q=await holdAsked(name,60_000,Date.now()-600_000);
 says(name,0);
 await pass(30_000);
 expect(of(name)).toEqual(nothing);
 says(name,1,q);
 await pass(32_000);
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(shown).toHaveLength(1);
 await send('hello',{now:Date.now()});
});

for(const [name,off] of [['#acme/app/12',0],['#acme/app/31',600_000]] as const)
test(`a board opened before the lead's time is over shows the question then, if its room's last messages have it${off?', also where this computer\'s clock is ahead':''} (#277)`,async()=>{
 await live();
 const q=++seq,rooms=snapshot.board.rooms,ts=Date.now()-off-1000;
 // Too much was missed: a fresh snapshot.
 snapshot.board.rooms=[...rooms,room(name,0,{messages:1,last:q,new:true,recent:[{seq:q,ts,room:name,from:hubSays,kind:'question',text:'Release the hold?',mentions:['alice'],lead_until:ts+60_000} as any]})];
 truth.more=true;
 try{socket!.readyState=3;socket!.onclose!();await pass(20_000);await send('hello',{now:Date.now()-off});}finally{snapshot.board.rooms=rooms;truth.more=false;}
 expect(hub.currentState().rooms.get(name)).toMatchObject({last:q,unread:0});
 says(name,1,q);
 expect(of(name)).toEqual(nothing);
 await pass(42_000);
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(shown.filter(n=>n.tag===`need-${q}`)).toHaveLength(1);
 await send('hello',{now:Date.now()});
});

test('a question the lead passes on is one entry and one unread message, before and after its time (#277)',async()=>{
 await live();
 const early='#acme/app/13',late='#acme/app/14';
 const a=await passedOn(early,await holdAsked(early));
 expect(of(early)).toEqual(nothing);
 says(early,1,a);
 await pass(1000);
 expect(of(early)).toEqual({needs:[a],unread:1});
 expect(shown.map(n=>n.tag)).toEqual([`need-${a}`]);
 // The time of the question it replaced changes nothing.
 await pass(62_000);
 expect(of(early)).toEqual({needs:[a],unread:1});
 expect(shown).toHaveLength(1);

 const q=await holdAsked(late);
 says(late,1,q);
 await pass(62_000);
 expect(of(late)).toEqual({needs:[q],unread:1});
 const b=await passedOn(late,q);
 says(late,1,b);
 await pass(1000);
 expect(of(late)).toEqual({needs:[b],unread:1});
 expect(shown.map(n=>n.tag)).toEqual([a,q].map(n=>`need-${n}`));   // told of it as q (#315)
});

test('a hold question leaves the list and the count when its item closes, and is back when it reopens, told once (#277)',async()=>{
 await live();
 const name='#acme/app/15',q=await holdAsked(name);
 says(name,1,q);
 await pass(62_000);
 expect(of(name)).toEqual({needs:[q],unread:1});
 calls.length=0;
 says(name,0);
 await items();
 await pass(1000);
 expect(of(name)).toEqual(nothing);
 expect(tab()).toEqual({title:BASE,dot:false,badge:0});
 // Passed on while closed: in the room, for nobody yet.
 const p=await passedOn(name,q);
 says(name,0);
 await pass(1000);
 expect(of(name)).toEqual(nothing);
 expect(shown).toHaveLength(1);
 says(name,1,p);
 await items();
 await pass(1000);
 expect(of(name)).toEqual({needs:[p],unread:1});
 expect(shown.map(n=>n.tag)).toEqual([`need-${q}`]);   // told of it as q (#315)
 // Closed and reopened once more: told already.
 says(name,0);await items();await pass(1000);
 expect(of(name)).toEqual(nothing);
 says(name,1,p);await items();await pass(1000);
 expect(of(name)).toEqual({needs:[p],unread:1});
 expect(shown).toHaveLength(1);
 // Sent back by the viewer, still unread: a count that comes back with no new message tells nothing.
 await hub.dismiss(p);
 for(const n of [0,1]){says(name,n);for(const i of intervals)i();await pass(1000);expect(of(name)).toEqual({needs:[],unread:n});}
 expect(shown).toHaveLength(1);
});

test('a question by name and a person\'s mention count at once and stay; GitHub\'s events cost one small question a second (#277)',async()=>{
 await live();
 const name='#acme/app/16';
 await say(name,{from:lead,kind:'question',mentions:['alice'],text:'Which release?'});
 const q=seq;
 expect(of(name)).toEqual({needs:[q],unread:1});
 await say(name,{from:bob,mentions:['alice'],text:'@alice look'});
 const m=seq;
 expect(of(name)).toEqual({needs:[q,m],unread:2});
 expect(shown.map(n=>n.tag)).toEqual([`need-${q}`,`need-${m}`]);
 says(name,2,m,q);
 for(const _ of ['closed','reopened']){for(let i=0;i<20;i++)await items();await pass(1000);}
 expect(of(name)).toEqual({needs:[q,m],unread:2});
 expect(shown).toHaveLength(2);
 expect(asked()).toEqual({needs:2,rooms:0});
});

/** The connection drops; back once the test has done what happens meanwhile. */
async function outage(meanwhile:()=>unknown){
 const was=socket;
 was!.readyState=3;
 was!.onclose!();
 await meanwhile();
 await pass(20_000);
 expect(socket).not.toBe(was);
 await send('hello',{});
 await pass(1000);
}

test('a board that reconnects has what changed meanwhile, and says what was read on it (#277)',async()=>{
 await live();
 const name='#acme/app/17',other='#acme/app/18',q=await holdAsked(name);
 await say(other,{from:bob,mentions:['alice'],text:'@alice look'});
 const m=seq;
 says(name,1,q);says(other,1,m);
 await pass(62_000);
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(of(other)).toEqual({needs:[m],unread:1});
 calls.length=shown.length=0;
 // Closed while the board was away, and the other room read on it.
 await outage(()=>{says(name,0);hub.markRead(other,m);});
 expect(calls.some(c=>c.method==='room.seen'&&c.params.room===other&&c.params.seq===m)).toBe(true);
 expect(calls.some(c=>c.method==='snapshot')).toBe(false);
 expect(of(name)).toEqual(nothing);
 expect(of(other)).toEqual({needs:[m],unread:0});   // the hub's answer had it unread still
 // Reopened over the next one: back, and told already.
 await outage(()=>says(name,1,q));
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(shown).toEqual([]);
});

test('an answer on its way does not undo what happened since (#277)',async()=>{
 await live();
 const read='#acme/app/19',busy='#acme/app/20',q=await holdAsked(read),p=await holdAsked(busy);
 says(read,1,q);says(busy,1,p);
 late['rooms.list']=[];
 await pass(62_000);
 expect(late['rooms.list']).toHaveLength(1);
 // While the hub answers: one room is read, its question answered; two mentions come in the other.
 hub.markRead(read,q);
 await say(read,{from:bob,kind:'answer',reply_to:q,text:'Keep it.'});
 await say(busy,{from:bob,mentions:['alice'],text:'@alice look'});
 await say(busy,{from:bob,mentions:['alice'],text:'@alice and here'});
 const m=seq;
 // Twice the question that made it ask: the second waits for the first.
 await items();await pass(1000);
 expect(asked()).toEqual({needs:1,rooms:1});
 const release=late['rooms.list']!;
 delete late['rooms.list'];
 truth.rooms=[];truth.needs=[];says(read,0);says(busy,3,p,m-1,m);
 release[0]!();await tick();
 expect(of(read)).toEqual(nothing);
 expect(of(busy).needs.sort()).toEqual([p,m-1,m]);
 expect(of(busy).unread).toBe(2);   // the mentions; the hub's count was from before them
 await pass(2000);
 expect(of(read)).toEqual(nothing);
 expect(of(busy)).toEqual({needs:[p,m-1,m],unread:3});
 expect(shown.map(n=>n.tag).sort()).toEqual([p,m-1,m].map(n=>`need-${n}`));
 calls.length=0;
 await pass(10_000);
 expect(asked()).toEqual({needs:0,rooms:0});   // it settles
});

test('the Rooms view\'s older answer, come later, does not bring back an older count (#277)',async()=>{
 await live();
 const name='#acme/app/21',read='#acme/app/22',q=await holdAsked(name);
 await say(read,{from:bob,mentions:['alice'],text:'@alice look'});
 const m=seq;
 says(name,1,q);says(read,1,m);
 await pass(62_000);
 late['rooms.list']=[];
 effects=true;
 try{hub.useAllRooms();}finally{effects=false;}
 await tick();
 const [old]=late['rooms.list']!;
 delete late['rooms.list'];
 says(name,0);
 await items();await pass(1000);
 hub.markRead(read,m);
 expect([of(name),of(read)]).toEqual([nothing,{needs:[m],unread:0}]);
 old!();await tick();
 expect([of(name),of(read)]).toEqual([nothing,{needs:[m],unread:0}]);
});

// A maintainer's board is not sent a private room's messages while the hub's word from GitHub on who they are is
// out of date: the hub's rooms are then ahead of the board's.
const written=(seq:number,name:string,extra:Record<string,unknown>={})=>({seq,ts:Date.now(),room:name,from:bob,kind:'message',text:'@alice look',mentions:['alice'],...extra}) as RoomInfo['recent'][number];

test('a room the hub has newer messages of is taken whole, with one question, and told once (#277)',async()=>{
 await live();
 const name='#acme/app/23',back='#acme/app/24';
 for(const r of [name,back])await say(r,{from:bob,text:'started'});
 await send('event',{seq:++seq,ts:Date.now(),type:'room.settled',subject:back,data:{}});
 expect(hub.currentState().rooms.get(back)).toMatchObject({settled:true,messages:1});
 // Not sent: a mention in each, which woke the settled one.
 const m=++seq,n=++seq;
 hasRoom(name,1,{messages:2,last:m,last_ts:5,recent:[written(m,name)]});waits(name,m);
 hasRoom(back,1,{messages:2,last:n,last_ts:6,recent:[written(n,back)]});waits(back,n);
 for(const i of intervals)i();
 await pass(1000);
 expect([of(name),of(back)]).toEqual([{needs:[m],unread:1},{needs:[n],unread:1}]);
 expect(hub.currentState().rooms.get(name)).toEqual(truth.rooms.find(r=>r.room===name)!);
 expect(hub.currentState().rooms.get(back)).toMatchObject({settled:false,messages:2,last:n,last_ts:6,recent:[{seq:n}]});
 expect(tab().badge).toBe(2);
 await pass(10_000);
 expect(asked()).toEqual({needs:1,rooms:1});   // no asking again for what does not change
 expect(shown.map(x=>x.tag)).toEqual([m,n].map(x=>`need-${x}`));
});

test('an answer ahead of the board does not undo a message or a reading that came after it (#277)',async()=>{
 await live();
 const name='#acme/app/25',read='#acme/app/26';
 for(const r of [name,read])await say(r,{from:bob,text:'started'});
 const m=++seq,n=++seq;   // not sent
 hasRoom(name,1,{messages:2,last:m,recent:[written(m,name)]});waits(name,m);
 hasRoom(read,1,{messages:2,last:n,recent:[written(n,read)]});waits(read,n);
 late['rooms.list']=[];
 for(const i of intervals)i();
 await pass(1000);
 const [old]=late['rooms.list']!;
 delete late['rooms.list'];
 await say(name,{from:bob,mentions:['alice'],text:'@alice and here'});
 const last=seq;
 await say(read,{from:bob,text:'done'});
 hub.markRead(read,seq);
 old!();await tick();
 expect(hub.currentState().rooms.get(name)).toMatchObject({last,unread:1,recent:[{},{seq:last}]});
 expect(hub.currentState().rooms.get(read)).toMatchObject({last:seq,seen:seq,unread:0,new:false});
 // Asked again, the hub counts both.
 hasRoom(name,2,{messages:3,last});waits(name,m,last);
 hasRoom(read,0,{messages:3,last:seq,seen:seq,new:false});waits(read);
 await pass(1000);
 expect([of(name),of(read)]).toEqual([{needs:[m,last],unread:2},nothing]);
 expect(new Set(shown.map(x=>x.tag)).size).toBe(shown.length);
});

test('the Rooms view brings what the board was not sent, told once (#277)',async()=>{
 await live();
 const name='#acme/app/27',unknown='#acme/app/28';
 await say(name,{from:bob,text:'started'});
 const m=++seq,n=++seq;
 hasRoom(name,1,{messages:2,last:m,recent:[written(m,name)]});waits(name,m);
 hasRoom(unknown,1,{messages:1,last:n,recent:[written(n,unknown)]});waits(unknown,n);
 effects=true;
 try{hub.useAllRooms();}finally{effects=false;}
 await tick();
 await pass(1000);
 expect([of(name),of(unknown)]).toEqual([{needs:[m],unread:1},{needs:[n],unread:1}]);
 expect(shown.map(x=>x.tag)).toEqual([m,n].map(x=>`need-${x}`));
 await pass(10_000);
 expect(asked()).toEqual({needs:1,rooms:2});   // the view's own, and one for both numbers
});

test('a question that is the lead\'s first and was not sent shows when the lead\'s time is over (#277)',async()=>{
 await live();
 const name='#acme/app/29';
 await say(name,{from:bob,text:'started'});
 const q=++seq;
 hasRoom(name,0,{messages:2,last:q,recent:[written(q,name,{from:hubSays,kind:'question',lead_until:Date.now()+60_000})]});
 for(const i of intervals)i();
 await pass(1000);
 expect(of(name)).toEqual(nothing);
 says(name,1,q);
 await pass(57_000);
 expect(of(name)).toEqual(nothing);
 await pass(4000);
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(shown.map(x=>x.tag)).toEqual([`need-${q}`]);
});

/** The viewer answers a question the lead passed on: the hub writes the answer again under the question it came from,
 * and has the room read up to the first of the two. */
async function answerPassed(name:string){
 const q=await holdAsked(name),p=await passedOn(name,q),me={from:{kind:'person',login:'alice'},kind:'answer',text:'Keep it held.'};
 says(name,1,p);
 await pass(1000);
 expect(of(name)).toEqual({needs:[p],unread:1});
 await say(name,{...me,reply_to:p});
 const read=seq;
 await say(name,{...me,reply_to:q});
 await send('room.seen',{room:name,seq:read});
 expect(of(name)).toEqual(nothing);
 calls.length=shown.length=0;
 return read;
}

test('a question that comes after the viewer answered one passed on counts as the hub counts it (#277)',async()=>{
 await live();
 const name='#acme/app/32',read=await answerPassed(name),q=await holdAsked(name);
 hasRoom(name,1,{messages:5,last:q,seen:read});waits(name,q);
 await pass(62_000);
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(shown.map(n=>n.tag)).toEqual([`need-${q}`]);
 await pass(10_000);
 expect(asked().rooms).toBeLessThanOrEqual(2);
 // From then on a refresh is one question, and so is the Rooms view.
 calls.length=0;
 for(const i of intervals)i();
 await pass(10_000);
 expect(asked()).toEqual({needs:1,rooms:1});
 effects=true;
 try{hub.useAllRooms();}finally{effects=false;}
 await tick();await pass(10_000);
 expect(asked()).toEqual({needs:1,rooms:2});
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(shown).toHaveLength(1);
 // The hub was not told that anything was read: nobody looked.
 expect(calls.filter(c=>c.method==='room.seen')).toEqual([]);
});

test('after the viewer\'s own answers, a late answer of the hub undoes no newer mention, and nothing unseen is said to be read (#277)',async()=>{
 await live();
 const name='#acme/app/33',read=await answerPassed(name),missed=++seq;   // a mention this board was not sent
 hasRoom(name,1,{messages:5,last:missed,seen:read,recent:[written(missed,name)]});waits(name,missed);
 late['rooms.list']=[];
 for(const i of intervals)i();
 await pass(1000);
 const [old]=late['rooms.list']!;
 delete late['rooms.list'];
 await say(name,{from:{kind:'person',login:'alice'},text:'And one more thing.'});   // not on the bus: the hub has nothing read by it
 await say(name,{from:bob,mentions:['alice'],text:'@alice look'});
 const m=seq;
 old!();await tick();
 expect(hub.currentState().rooms.get(name)).toMatchObject({last:m,unread:1});
 expect(of(name).needs).toContain(m);
 hasRoom(name,2,{messages:7,last:m,seen:read});waits(name,m);
 await pass(10_000);
 expect(of(name)).toEqual({needs:[m],unread:2});
 expect(asked()).toEqual({needs:2,rooms:2});
 expect(calls.filter(c=>c.method==='room.seen')).toEqual([]);
 // Read here: said to the hub, and an answer from before that does not undo it.
 hub.markRead(name,m);
 expect(calls.filter(c=>c.method==='room.seen').map(c=>c.params)).toEqual([{room:name,seq:m}]);
 for(const i of intervals)i();
 await pass(1000);
 expect(of(name).unread).toBe(0);
 hasRoom(name,0,{messages:7,last:m,seen:m,new:false});
 await pass(10_000);
 expect(of(name).unread).toBe(0);
});

/** A room open on the board, as its view does it: what the thread shows, said to be read while somebody looks. */
async function openRoom(name:string,visible=true){
 let t=hub.noThread;
 const read=()=>{if(visible&&t.whole)hub.markRead(name,t.whole);};
 const f=hub.followRoom(name,t,x=>{t=x;read();});
 f.look(visible);await tick();
 return {shows:()=>t.messages?.map(m=>m.seq),error:()=>t.error,look:async(v:boolean)=>{visible=v;f.look(v);read();await tick();},stop:f.stop};
}
/** A message in a private room, which the board is sent or not; the hub has it either way. */
async function wrote(name:string,sent:boolean,text='plain'){
 const mention=text.startsWith('@alice'),data={from:bob,mentions:mention?['alice']:[],text};
 truth.thread.push(written(seq+1,name,data));
 if(sent)await say(name,data);else seq++;
 if(!sent){hasRoom(name,mention?1:0,{public:false,messages:truth.thread.filter(m=>m.room===name).length,last:seq,seen:hub.currentState().rooms.get(name)?.seen??0});if(mention)waits(name,seq);}
 return seq;
}
const reads=()=>calls.filter(c=>c.method==='room.read').length,saidRead=()=>calls.filter(c=>c.method==='room.seen').map(c=>c.params.seq);
async function refresh(){for(const i of intervals)i();await pass(1000);}

for(const [name,text] of [['#acme/app/40','@alice look'],['#acme/app/41','plain']] as const)
test(`an open room gets a message the board was not sent (${text}) before it says it was read (#277)`,async()=>{
 await live();
 const a=await wrote(name,true),view=await openRoom(name);
 expect(view.shows()).toEqual([a]);
 expect(saidRead()).toEqual([a]);
 await pass(6*60_000);calls.length=0;
 const missed=await wrote(name,false,text);
 late['room.read']=[];
 await refresh();
 // The room's list has it, the thread not yet: unread.
 expect(hub.currentState().rooms.get(name)).toMatchObject({last:missed,unread:text==='plain'?0:1,new:true});
 await pass(3000);
 expect([view.shows(),reads(),saidRead()]).toEqual([[a],1,[]]);
 const [answer]=late['room.read']!;delete late['room.read'];
 answer!();await tick();
 expect([view.shows(),saidRead()]).toEqual([[a,missed],[missed]]);
 expect(of(name).unread).toBe(0);
 await pass(10_000);
 expect(reads()).toBe(1);
 view.stop();
});

test('a later live message does not say an earlier one the board was not sent was read (#277)',async()=>{
 await live();
 const name='#acme/app/42',a=await wrote(name,true),view=await openRoom(name);
 await pass(6*60_000);calls.length=0;
 // Known from the refresh, the hub slow to answer, and another comes meanwhile.
 const b=await wrote(name,false);
 late['room.read']=[];
 await refresh();
 const c=await wrote(name,true);
 await pass(3000);
 expect([view.shows(),reads(),saidRead()]).toEqual([[a,c],1,[]]);
 const [answer]=late['room.read']!;delete late['room.read'];
 answer!();await tick();
 await pass(1000);
 expect(view.shows()).toEqual([a,b,c]);
 expect(saidRead()).toEqual([c]);
 // Nothing tells the board of the next one missed: only the message after it is there.
 calls.length=0;
 const d=await wrote(name,false);truth.rooms=[];
 late['room.read']=[];
 const e=await wrote(name,true);
 await pass(1000);
 expect([view.shows(),reads(),saidRead()]).toEqual([[a,b,c,e],1,[]]);
 const [rest]=late['room.read']!;delete late['room.read'];
 rest!();await tick();
 expect(view.shows()).toEqual([a,b,c,d,e]);
 expect(saidRead()).toEqual([e]);
 expect(asked()).toEqual({needs:0,rooms:0});
 view.stop();
});

test('a room whose missed message cannot be read stays unread and is asked for a few times only (#277)',async()=>{
 await live();
 const name='#acme/app/43',a=await wrote(name,true),view=await openRoom(name);
 await pass(6*60_000);calls.length=0;
 const missed=await wrote(name,false,'@alice look');
 refused.add('room.read');
 try{
  await refresh();
  for(let i=0;i<12;i++){await pass(5*60_000);await refresh();}
  expect(reads()).toBe(4);
  expect([view.shows(),view.error(),saidRead(),of(name).unread]).toEqual([[a],null,[],1]);
 }finally{refused.clear();}
 // Looked at again: got, then read.
 await view.look(false);await view.look(true);await pass(1000);
 expect([view.shows(),saidRead(),of(name).unread]).toEqual([[a,missed],[missed],0]);
 view.stop();
});

test('a room behind another tab, or left, neither asks nor says that anything was read (#277)',async()=>{
 await live();
 const name='#acme/app/44',a=await wrote(name,true),view=await openRoom(name);
 await view.look(false);
 await pass(6*60_000);calls.length=0;
 const missed=await wrote(name,false,'@alice look');
 await refresh();
 const later=await wrote(name,true);
 await pass(5000);
 expect([view.shows(),reads(),saidRead(),of(name).unread]).toEqual([[a,later],0,[],1]);
 // Looked at, and left before the hub answers.
 late['room.read']=[];
 await view.look(true);await pass(1000);
 expect(reads()).toBe(1);
 view.stop();
 const [answer]=late['room.read']!;delete late['room.read'];
 answer!();await tick();await pass(5000);
 expect([view.shows(),reads(),saidRead(),of(name).unread]).toEqual([[a,later],1,[],1]);
 const again=await openRoom(name);
 expect([again.shows(),saidRead(),of(name).unread]).toEqual([[a,missed,later],[later],0]);
 again.stop();
});

test('live messages in an open room are read again at most once a second, and not at all where every one comes (#277)',async()=>{
 await live();
 const open='#acme/app/1',mine='#acme/app/45';
 expect(hub.currentState().rooms.get(open)!.public).toBe(true);
 for(const [name,most] of [[open,0],[mine,2]] as const){
  await wrote(name,true);
  const view=await openRoom(name);
  await pass(5000);calls.length=0;
  let last=0;for(let i=0;i<20;i++)last=await wrote(name,true);
  await pass(1000);
  expect(reads()).toBeLessThanOrEqual(most);
  expect(saidRead().at(-1)).toBe(last);
  // Only what came since: not the thread again.
  for(const c of calls)if(c.method==='room.read')expect(c.params.since).toBeGreaterThan(0);
  const n=reads();
  await pass(60_000);
  expect(reads()).toBe(n);
  view.stop();
 }
});

const seenTo=(name:string,seq:number,left:{last?:number,unread?:number,new?:boolean}={})=>send('room.seen',{room:name,seq,...left});
const newsOf=(name:string)=>{const {seen,unread,new:fresh}=hub.currentState().rooms.get(name)!;return {seen,unread,new:fresh};};
const mentioned=async(name:string,text='@alice look')=>{await say(name,{from:bob,mentions:['alice'],text});return seq;};

test('a reading said late leaves what came after it, adds nothing and tells nothing (#290)',async()=>{
 await live();
 const name='#acme/app/50',[a,b,c,d]=[await mentioned(name),await mentioned(name),await mentioned(name),await mentioned(name)];
 expect(of(name).unread).toBe(4);
 shown.length=0;
 for(let i=0;i<2;i++){await seenTo(name,a,{last:d,unread:3,new:true});expect(newsOf(name)).toEqual({seen:a,unread:3,new:true});}
 // More than the board has is not taken from a reading; nor is one from before the board's own.
 await seenTo(name,b,{last:d,unread:9,new:true});
 expect(newsOf(name)).toEqual({seen:b,unread:3,new:true});
 await seenTo(name,a,{last:d,unread:1,new:true});
 expect(newsOf(name)).toEqual({seen:b,unread:3,new:true});
 // What is left addresses nobody, then nothing is left.
 await say(name,{from:bob,text:'plain'});
 const e=seq;
 await seenTo(name,d,{last:e,unread:0,new:true});
 expect(newsOf(name)).toEqual({seen:d,unread:0,new:true});
 await seenTo(name,e,{last:e,unread:0,new:false});
 expect(newsOf(name)).toEqual({seen:e,unread:0,new:false});
 await seenTo(name,c,{last:e,unread:2,new:true});
 expect(newsOf(name)).toEqual({seen:e,unread:0,new:false});
 await seenTo('#acme/app/404',a,{last:e,unread:2,new:true});
 expect(hub.currentState().rooms.has('#acme/app/404')).toBe(false);
 await pass(10_000);
 expect(asked()).toEqual({needs:0,rooms:0});
 expect(shown).toEqual([]);
});

test('a reading with no count, or one of a message the board was not sent, asks for the rooms once (#290)',async()=>{
 await live();
 const name='#acme/app/51',[a,b,c]=[await mentioned(name),await mentioned(name),await mentioned(name)];
 shown.length=0;
 // The hub may not say, or is an older one: nothing is dropped meanwhile.
 for(const m of [a,a,b])await seenTo(name,m);
 expect(newsOf(name)).toEqual({seen:b,unread:3,new:true});
 hasRoom(name,1,{messages:3,last:c,seen:b});waits(name,a,b,c);
 await pass(10_000);
 expect(newsOf(name)).toEqual({seen:b,unread:1,new:true});
 expect(asked()).toEqual({needs:1,rooms:1});
 expect(shown).toEqual([]);
 // All the board has is read: nothing to ask.
 await seenTo(name,c);
 expect(newsOf(name)).toEqual({seen:c,unread:0,new:false});
 await pass(10_000);
 expect(asked()).toEqual({needs:1,rooms:1});
 // But the hub has one more, which this board was not sent.
 calls.length=0;
 const missed=++seq;
 hasRoom(name,1,{messages:4,last:missed,seen:c,recent:[written(missed,name)]});waits(name,a,b,c,missed);
 await seenTo(name,c,{last:missed,unread:1,new:true});
 expect(newsOf(name)).toEqual({seen:c,unread:0,new:false});
 await pass(10_000);
 expect(newsOf(name)).toEqual({seen:c,unread:1,new:true});
 expect(asked()).toEqual({needs:1,rooms:1});
 expect(shown.map(x=>x.tag)).toEqual([`need-${missed}`]);
 expect(saidRead()).toEqual([]);
});

test('a room left as another mention comes keeps it when the hub answers its reading (#290)',async()=>{
 await live();
 const name='#acme/app/52',a=await wrote(name,true,'@alice look'),view=await openRoom(name);
 expect([saidRead(),of(name).unread]).toEqual([[a],0]);
 await view.look(false);
 const b=await wrote(name,true,'@alice and here');
 await seenTo(name,a,{last:b,unread:1,new:true});
 expect(newsOf(name)).toEqual({seen:a,unread:1,new:true});
 await pass(10_000);
 expect(saidRead()).toEqual([a]);
 // Looked at: read, and the hub's late answers bring nothing back.
 await view.look(true);await pass(1000);
 expect([view.shows(),saidRead()]).toEqual([[a,b],[a,b]]);
 for(const [m,unread] of [[a,1],[b,0]] as const)await seenTo(name,m,{last:b,unread,new:unread>0});
 expect(newsOf(name)).toEqual({seen:b,unread:0,new:false});
 view.stop();
});

test('a hold question leaves the list when the hold is released (#277)',async()=>{
 await live();
 const name='#acme/app/30',q=await holdAsked(name);
 says(name,1,q);
 await pass(62_000);
 expect(of(name)).toEqual({needs:[q],unread:1});
 calls.length=0;
 await say(name,{from:hubSays,kind:'note',text:'Hold released by bob (maintainer).'});
 says(name,1);   // released: nothing to decide; the question stays unread
 await pass(1000);
 expect(of(name)).toEqual({needs:[],unread:1});
 expect(asked()).toEqual({needs:1,rooms:1});
 // Another note of the hub, with nothing waiting there, asks nothing.
 await say(name,{from:hubSays,kind:'note',text:'Checks passed.'});
 await pass(1000);
 expect(asked()).toEqual({needs:1,rooms:1});
 expect(shown).toHaveLength(1);
});

/** The one entry of a room on "Needs you": its message and words. */
const entry=(name:string)=>hub.currentState().waiting.filter(w=>w.room===name).map(w=>[w.request,w.text]);
/** A hold question the lead left: its time is over, and the board told of it. */
async function toldOf(name:string){
 const q=await holdAsked(name),before=shown.length;
 says(name,1,q);
 await pass(62_000);
 expect(shown.slice(before)).toEqual([{title:'The hub asks you',tag:`need-${q}`}]);
 return q;
}
/** What the system was told since the test began, each thing once: several tabs of a browser tell it with one tag. */
const tags=()=>[...new Set(shown.map(n=>n.tag))];
/** The page starts from a fresh snapshot: too much was missed, or somebody else is signed in. */
async function afresh(waiting:Waiting[],rooms:RoomInfo[],viewer=person){
 const was={...snapshot.board};
 Object.assign(snapshot.board,{viewer,waiting,rooms:[...was.rooms,...rooms]});
 truth.more=true;
 try{await outage(()=>{});}finally{Object.assign(snapshot.board,was);truth.more=false;}
}

for(const [name,text] of [['#acme/app/70','Release the hold?'],['#acme/app/71','Is the benchmark in?']] as const)
test(`a question told of at its deadline, passed to the same person after it in ${text==='Release the hold?'?'the same':'new'} words, tells nothing more, however often (#315)`,async()=>{
 await live();
 const q=await toldOf(name);
 for(const [n,words] of [[1,text],[2,text],[3,`${text} (last call)`]] as const){
  const p=await passedOn(name,q,words);
  says(name,n,p);
  await pass(1000);
  expect(entry(name)).toEqual([[p,words]]);
  expect(of(name).unread).toBe(n);
  expect(tab()).toEqual({title:`(1) ${BASE}`,dot:true,badge:1});
 }
 // Nor over the refresh every few minutes, nor as the room's own news.
 for(const i of intervals)i();
 await pass(1000);
 expect(tags()).toEqual([`need-${q}`]);
});

test('a question told of, passed on while the board was away, tells nothing more: replayed, or from a fresh snapshot (#315)',async()=>{
 await live();
 const name='#acme/app/72',q=await toldOf(name);
 let p=0;
 await outage(()=>{p=seq+1;worded.set(p,{from:lead,text:'Still?',passes:q});says(name,1,p);});
 await passedOn(name,q,'Still?');
 await pass(1000);
 expect(entry(name)).toEqual([[p,'Still?']]);
 expect(of(name).unread).toBe(1);
 const p2=++seq;
 worded.set(p2,{from:lead,text:'And now?',passes:q});
 hasRoom(name,2,{messages:3,last:p2});waits(name,p2);
 await afresh(truth.needs,truth.rooms);
 expect(entry(name)).toEqual([[p2,'And now?']]);
 expect(of(name).unread).toBe(2);
 expect(tags()).toEqual([`need-${q}`]);
});

test('a question passed on tells who was not told of the original once: an early pass, each early one again, one to somebody new, one told while notifications were off (#315)',async()=>{
 await live();
 // Early, twice: each is news, as before; the original's time changes nothing.
 const early='#acme/app/73',q=await holdAsked(early),a=await passedOn(early,q);
 says(early,1,a);await pass(1000);
 const b=await passedOn(early,q,'Once more?');
 says(early,2,b);await pass(62_000);
 expect(entry(early)).toEqual([[b,'Once more?']]);
 expect(shown.map(n=>n.tag)).toEqual([a,b].map(n=>`need-${n}`));
 // Late, the original somebody else's.
 shown.length=0;
 const other='#acme/app/74',o=await holdAsked(other);
 says(other,0);await pass(62_000);
 expect(shown).toEqual([]);
 const p=await passedOn(other,o);
 says(other,1,p);await pass(1000);
 expect(shown).toEqual([{title:'The lead asks you',tag:`need-${p}`}]);
 // Notifications off at the deadline, on since.
 shown.length=0;
 const off='#acme/app/75',n=await holdAsked(off);
 store.set('kinetic.notify','off');
 try{says(off,1,n);await pass(62_000);}finally{store.set('kinetic.notify','on');}
 expect(shown).toEqual([]);
 const m=await passedOn(off,n);
 says(off,1,m);await pass(1000);
 expect(shown).toEqual([{title:'The lead asks you',tag:`need-${m}`}]);
});

test('a new hold on the item is another question: told of at its own deadline (#315)',async()=>{
 await live();
 const name='#acme/app/76',q=await toldOf(name),p=await passedOn(name,q);
 says(name,1,p);await pass(1000);
 await say(name,{from:hubSays,kind:'note',text:'Hold released by bob (maintainer).'});
 says(name,1);await pass(1000);
 expect(of(name)).toEqual({needs:[],unread:1});
 const next=await holdAsked(name);
 says(name,2,next);await pass(62_000);
 expect(of(name)).toEqual({needs:[next],unread:2});
 expect(shown.map(n=>n.tag)).toEqual([q,next].map(n=>`need-${n}`));
});

test('what one person was told does not count for another signed in on the same page (#315)',async()=>{
 await live();
 const name='#acme/app/77',both='#acme/app/82',q=await toldOf(name),bobs={...person,login:'bob'};
 const early=await passedOn(both,await holdAsked(both),'Which of you?');
 says(both,1,early);await pass(1000);
 await afresh([],[room(name,0,{messages:1,last:q,seen:q})],bobs);
 try{
  expect(hub.currentState().viewer.login).toBe('bob');
  const p=await passedOn(name,q,'And you?','bob');
  says(name,1,p);await pass(1000);
  expect(entry(name)).toEqual([[p,'And you?']]);
  // The first bob hears of the one, and of the other, which waits on either.
  expect(shown.map(n=>n.tag)).toEqual([q,early,early,p].map(n=>`need-${n}`));
 }finally{await afresh([],[]);}
 // Back as the first: told of it still.
 expect(hub.currentState().viewer.login).toBe('alice');
 const p=await passedOn(name,q);
 says(name,1,p);await pass(1000);
 expect(of(name)).toEqual({needs:[p],unread:1});
 expect(shown).toHaveLength(4);
});

test('with a hub that does not say what a question passes on, a late pass is told as before (#315)',async()=>{
 await live();
 const name='#acme/app/78',q=await toldOf(name),p=await passedOn(name,q);
 worded.delete(p);
 says(name,1,p);await pass(1000);
 expect(of(name)).toEqual({needs:[p],unread:1});
 expect(shown.map(n=>n.tag)).toEqual([q,p].map(n=>`need-${n}`));
});

test('a browser that refuses to store what it told of still tells of a question once, however often it is passed on (#315)',async()=>{
 await live();
 const storage=(globalThis as any).localStorage,{setItem}=storage;
 storage.setItem=()=>{throw new Error('QuotaExceededError');};
 try{
  const name='#acme/app/83',q=await toldOf(name);
  for(const [n,words] of [[1,'Still?'],[2,'And now?']] as const){
   const p=await passedOn(name,q,words);
   says(name,n,p);await pass(1000);
   expect(entry(name)).toEqual([[p,words]]);
   expect(of(name).unread).toBe(n);
  }
  expect(shown.map(n=>n.tag)).toEqual([`need-${q}`]);
 }finally{storage.setItem=setItem;}
});

test('a question that came while its room was open on the screen showed no notification: passed on once they left, it does (#315)',async()=>{
 await live();
 const name='#acme/app/86',q=await holdAsked(name),{location}=globalThis as any;
 location.pathname='/r/acme/app/86';
 try{says(name,1,q);await pass(62_000);}finally{location.pathname='/';}
 expect(of(name)).toEqual({needs:[q],unread:1});
 expect(shown).toEqual([]);
 const p=await passedOn(name,q);
 says(name,1,p);await pass(1000);
 expect(shown).toEqual([{title:'The lead asks you',tag:`need-${p}`}]);
});

// The last of the board's tests: a page loaded again stays beside the first, as another tab.
test('a page loaded again knows what this browser told of: a question passed on before and after it tells nothing more, an early one again does (#315)',async()=>{
 await live();
 const late='#acme/app/79',early='#acme/app/80',q=await toldOf(late),p=await passedOn(late,q);
 const e=await holdAsked(early),a=await passedOn(early,e);
 says(late,1,p);says(early,1,a);await pass(1000);
 expect(tags()).toEqual([q,a].map(n=>`need-${n}`));
 await board('notify.ts?again');
 await say('#acme/app/81',{from:bob,text:'started'});   // its first look
 const p2=await passedOn(late,q,'And now?'),b=await passedOn(early,e,'And now?');
 says(late,2,p2);says(early,2,b);await pass(1000);
 expect(entry(late)).toEqual([[p2,'And now?']]);
 expect(of(late).unread).toBe(2);
 expect(tags()).toEqual([q,a,b].map(n=>`need-${n}`));
});

test('a question only listed as the board opened was not told: passed on after that, it tells them once (#315)',async()=>{
 await live();
 // Its time was over with notifications off here; on since, and the board opened after that.
 const name='#acme/app/84',q=await holdAsked(name);
 store.set('kinetic.notify','off');
 try{says(name,1,q);await pass(62_000);}finally{store.set('kinetic.notify','on');}
 await board('notify.ts?opened');
 await say('#acme/app/81',{from:bob,text:'started'});   // its first look
 expect(of(name).needs).toEqual([q]);
 expect(shown).toEqual([]);
 const p=await passedOn(name,q);
 says(name,1,p);await pass(1000);
 expect(of(name)).toEqual({needs:[p],unread:1});
 expect(tags()).toEqual([`need-${p}`]);
 // One person told of it, then another signed in here, with it on their list as the board opens.
 const both='#acme/app/85',o=await holdAsked(both),bobs={...person,login:'bob'};
 says(both,1,o);await pass(62_000);
 expect(tags()).toEqual([p,o].map(n=>`need-${n}`));
 shown.length=0;says(name,0);
 await afresh(truth.needs,[room(both,1,{last:o})],bobs);
 try{
  await board('notify.ts?bob');
  await say('#acme/app/81',{from:bob,text:'started'});
  expect(of(both).needs).toEqual([o]);
  const b=await passedOn(both,o,'And you?','bob');
  says(both,2,b);await pass(1000);
  expect(entry(both)).toEqual([[b,'And you?']]);
  expect(tags()).toEqual([`need-${b}`]);
 }finally{await afresh([],[]);}
});

type Counted={viewer:Viewer;waiting:Waiting[];rooms:Map<string,RoomInfo>};
const state=(over:Partial<Counted>):Counted=>({viewer:person,waiting:[],rooms:new Map(),...over});
const rooms=(...rs:RoomInfo[])=>new Map(rs.map(r=>[r.room,r]));

test('tab and navigation counts of synthetic states',()=>{
 const cases:{name:string;s:Counted;tab:number;nav:{needs:number;lead:number;rooms:number}}[]=[
  {name:'unread only',s:state({rooms:rooms(room('#a/b/1',3),room('#a/b/2',1),room('#lead/alice',2))}),tab:0,nav:{needs:0,lead:2,rooms:3}},
  {name:'several pending in one room',s:state({rooms:rooms(room('#a/b/1',3)),waiting:[need(1,'#a/b/1'),need(2,'#a/b/1'),need(3,'#a/b/1')]}),tab:3,nav:{needs:3,lead:0,rooms:1}},
  {name:'mixed',s:state({rooms:rooms(room('#a/b/1',1),room('#a/b/2',4),room('#lead/alice',1)),waiting:[need(1,'#a/b/1'),need(2,'#a/b/3')]}),tab:2,nav:{needs:2,lead:1,rooms:3}},
  {name:'last pending resolved, unread remains',s:state({rooms:rooms(room('#a/b/1',1),room('#lead/alice',1))}),tab:0,nav:{needs:0,lead:1,rooms:2}},
  // Signed out: nothing addresses the viewer and nothing waits on them, whatever the list holds.
  {name:'anonymous viewer',s:state({viewer:{kind:'anonymous',operator:false,maintains:[]},rooms:rooms(room('#a/b/1',0,{new:true}))}),tab:0,nav:{needs:0,lead:0,rooms:0}},
  {name:'anonymous viewer, a stale list',s:state({viewer:{kind:'anonymous',operator:false,maintains:[]},waiting:[need(1,'#a/b/1')]}),tab:0,nav:{needs:1,lead:0,rooms:0}},
 ];
 for(const c of cases){
  expect({name:c.name,tab:needsYou(c.s),nav:navCounts(c.s,c.s.viewer.kind==='person'?'alice':null)}).toEqual({name:c.name,tab:c.tab,nav:c.nav});
 }
 // The lead's conversation is the viewer's own, whatever the case of their login.
 expect(navCounts(state({rooms:rooms(room('#lead/alice',5),room('#lead/bob',7))}),'Alice').lead).toBe(5);
 // An operator's is the control room.
 expect(navCounts(state({viewer:{kind:'person',login:'alice',operator:true,maintains:[]},rooms:rooms(room('#lead/alice',5),room('#control',2))}),'Alice').lead).toBe(2);
});

test("a person's part of the control room: their words, those to them, and what each of these answers",()=>{
 const m=(seq:number,login:string|null,mentions:string[]=[],reply_to?:number)=>({seq,ts:seq,room:'#control',from:login?{kind:'person',login}:{kind:'lead',name:'x'},kind:'message',text:'',mentions,...reply_to?{reply_to}:{}}) as any;
 const all=[m(1,null),m(2,null,['advisor']),m(3,'Alice',[],1),m(4,null,['alice'],3),m(5,'bob'),m(6,null,['bob'],5),m(7,null,['operators'])];
 expect(withMe(all,'alice').map(x=>x.seq)).toEqual([1,3,4,7]);
});

test('the tab title keeps the page title and caps the count',()=>{
 expect(tabTitle(0,'Rooms - Kinetic board')).toBe('Rooms - Kinetic board');
 expect(tabTitle(1,'Rooms - Kinetic board')).toBe('(1) Rooms - Kinetic board');
 expect(tabTitle(120,'x')).toBe('(99+) x');
});

test('each navigation count names its unit',()=>{
 expect(countUnit.needs(1)).toBe('1 item waiting on you');
 expect(countUnit.needs(3)).toBe('3 items waiting on you');
 expect(countUnit.unread(1)).toBe('1 unread message');
 expect(countUnit.unread(4)).toBe('4 unread messages');
 expect(countUnit.rooms(1)).toBe('1 room with unread messages');
 expect(countUnit.rooms(2)).toBe('2 rooms with unread messages');
});
