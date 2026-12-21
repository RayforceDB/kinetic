import {afterAll,beforeAll,expect,mock,test} from 'bun:test';
import {countUnit,navCounts,needsYou,tabTitle} from '../../web/src/board/attention';
import type {RoomInfo,Viewer,Waiting} from '../../web/src/board/types';

// The board's tab (its title, the dot on its icon) and the installed app's badge count "Needs you" only;
// rooms with unread messages and the lead's unread replies are counted in the navigation, neutrally.
// The first test runs the board's own code (hub.ts takes the bus's messages, notify.ts shows them) in a
// stand-in browser: a socket that answers the board's calls, a tab title, an icon link and an app badge.

const BASE='Kinetic board - board.test';
const room=(name:string,unread:number,extra:Partial<RoomInfo>={}):RoomInfo=>({room:name,public:true,task:null,item:null,settled:false,messages:unread,last:unread||null,last_ts:unread?1:null,recent:[],seen:0,unread,new:unread>0,...extra});
const need=(request:number,r:string):Waiting=>({kind:'question',request,ts:request,room:r,task:null,from:{kind:'person',login:'bob'},text:'Which one?',to:'you'});
const person={kind:'person' as const,login:'alice',operator:false,maintains:[]};

// The stand-in browser.
const icon={rel:'icon',href:'/icon.svg'};
const badges:number[]=[]; // the app badge's calls: n, or 0 when cleared
const store=new Map<string,string>();
let socket:FakeSocket|null=null;
class FakeSocket{
 static OPEN=1;
 readyState=1;
 onmessage:((m:{data:string})=>unknown)|null=null;
 onclose:(()=>void)|null=null;
 constructor(){socket=this;}
 send(raw:string){
  const m=JSON.parse(raw);
  const result=m.method==='snapshot'?snapshot:m.method==='subscribe'?{seq:10,more:false}:{};
  queueMicrotask(()=>this.onmessage?.({data:JSON.stringify({id:m.id,result})}));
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
let hub:{start:()=>void;currentState:()=>Board};
let notify:{setBaseTitle:(t:string)=>void};
const board=(m:string)=>import(`../../web/src/board/${m}`);
beforeAll(async()=>{
 for(const [k,v] of Object.entries(fakes)){saved.set(k,Object.getOwnPropertyDescriptor(globalThis,k));Object.defineProperty(globalThis,k,{value:v,configurable:true,writable:true});}
 // The board's modules use React's hooks only in components, which this test does not render; the root has no React.
 mock.module('react',()=>({useSyncExternalStore:()=>undefined,useEffect:()=>{},useState:(v:unknown)=>[v,()=>{}]}));
 hub=await board('hub');
 notify=await board('notify');
});
afterAll(()=>{for(const [k,d] of saved){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as Record<string,unknown>)[k];}});

const tick=()=>new Promise(r=>setTimeout(r,5));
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
