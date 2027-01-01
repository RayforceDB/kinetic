import {afterAll,beforeAll,expect,mock,test} from 'bun:test';
import type {RoomInfo} from '../../web/src/board/types';
import {fakeGitHub,startHub,testHubs,trackTimers,type StartedHub} from './testing';

// How far a person read a room, on every board they have open (room.seen): the board's own code (hub.ts, once for each
// tab) on real sockets to a real hub, against what the hub counts then. A tab's acknowledgements may be kept back, as
// a slow uplink does, so messages come before the hub has them (#290).

const repo='octo/project',lobby='#lobby',shared=`#${repo}`,item=`#${repo}/9`;
type Hub={start:()=>void;currentState:()=>{status:string;ready:boolean;rooms:Map<string,RoomInfo>};markRead:(room:string,seq:number)=>void};
type Tab={hub:Hub,ws:WebSocket|null,kept:string[]|null,calls:string[]};
let h:StartedHub,cookie='',csrf='',tabs:Tab[]=[],ids=0,later=0; // later: how far the hub's clock is ahead
const saved=new Map<string,PropertyDescriptor|undefined>();
const put=(k:string,value:unknown)=>{if(!saved.has(k))saved.set(k,Object.getOwnPropertyDescriptor(globalThis,k));Object.defineProperty(globalThis,k,{value,configurable:true,writable:true})};
const Socket=globalThis.WebSocket;
const refreshes:ReturnType<typeof setInterval>[]=[];

beforeAll(()=>{
 put('localStorage',{getItem:()=>null,setItem(){},removeItem(){}});
 mock.module('react',()=>({useSyncExternalStore:(_:unknown,get:()=>unknown)=>get(),useEffect(){},useState:(v:unknown)=>[v,()=>{}]}));
});
afterAll(()=>{for(const [k,d] of saved){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as Record<string,unknown>)[k]}});

async function until(what:string,fn:()=>boolean,ms=5000){for(const end=Date.now()+ms;!fn();){if(Date.now()>end)throw Error(`Not within ${ms} ms: ${what}`);await Bun.sleep(5)}}
/** A hub with a maintainer, who has read everything so far, and what others write to them. */
async function world(){
 const fake=fakeGitHub();
 fake.addRepo(7,{id:100,full_name:repo});
 fake.permissions.set(`${repo} maint`,'maintain');
 h=await startHub({fake,operators:['boss'],now:()=>Date.now()+later});
 h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:7,active:1,synced_at:0});
 h.hub.coord.addProject(repo);
 h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix the parser',authorId:42});
 const me=h.signIn('maint',601),boss=await h.board(h.signIn('boss',602)),phone=await h.board(me);
 ({cookie,csrf}=me);
 const say=async(room:string,text:string):Promise<number>=>(await boss.request('room.post',{room,text})).seq;
 for(const r of [lobby,shared,item])await say(r,'Hello.');
 const count=async(room:string)=>{const r=(await phone.request('snapshot')).board.rooms.find((r:RoomInfo)=>r.room===room);return {unread:r.unread,new:r.new}};
 await count(lobby);
 return {say,phone,count};
}
/** The tabs are closed, so none connects again, and the hub stops. */
async function stop(){
 for(const timer of refreshes.splice(0))clearInterval(timer);
 for(const t of tabs)t.ws!.onclose=null;
 tabs=[];later=0;put('WebSocket',Socket);await h.stop();
}
// Each copy of hub.ts starts its own periodic refresh on import. Closing the socket doesn't stop it.
async function tabHub():Promise<Hub>{
 const every=globalThis.setInterval;
 Object.assign(globalThis,{setInterval(fn:()=>void,ms:number){const timer=every(fn,ms);refreshes.push(timer);return timer}});
 try{return await import(`../../web/src/board/hub?tab=${++ids}`)}finally{globalThis.setInterval=every}
}
/** Opens the board in another tab. */
async function open(dropFirst=false,failFetch=false):Promise<Tab>{
 const t:Tab={hub:await tabHub(),ws:null,kept:null,calls:[]};
 tabs.push(t);
 put('location',{protocol:'http:',host:new URL(h.url).host,pathname:'/',search:''});
 put('fetch',async()=>{
  if(failFetch){failFetch=false;return new Response(null,{status:503})}
  return Response.json({signIn:true,user:{login:'maint',id:601,csrf}});
 });
 put('WebSocket',class extends Socket{
  constructor(url:string){super(url,{headers:{origin:h.origin,cookie}} as unknown as string[]);t.ws=this}
  override send(raw:string){
   const {method}=JSON.parse(raw);
   t.calls.push(method);
   if(dropFirst){dropFirst=false;this.close();return}
   if(method==='room.seen'&&t.kept)t.kept.push(raw);else super.send(raw);
  }
 });
 t.hub.start();
 await until('the board is live',()=>t.hub.currentState().status==='live');
 return t;
}
const has=(t:Tab,room:string)=>{const r=t.hub.currentState().rooms.get(room);return {unread:r?.unread,new:r?.new}};
const got=(room:string,seq:number)=>until(`message ${seq}`,()=>tabs.every(t=>t.hub.currentState().rooms.get(room)?.last===seq));
/** The hub gets what the tab said, and its answer is back in every tab. */
async function release(t:Tab){
 const kept=t.kept??[];t.kept=null;
 for(const raw of kept)t.ws!.send(raw);
 await settled(t);await settled();
}
/** Each tab has everything the hub sent it before now: it answers in order. */
async function settled(...only:Tab[]){for(const t of only.length?only:tabs)await (t.hub as any).call('work.counts')}
const asks=(t:Tab)=>t.calls.filter(m=>m==='rooms.list').length;

for(const both of [false,true])
test(`a mention that came before the hub heard of an earlier reading stays unread (${both?'two tabs':'one tab'})`,async()=>{
 const {say,count}=await world();
 try{
  const reader=await open();
  if(both)await open();
  reader.kept=[];
  const a=await say(lobby,'@maint first');
  await got(lobby,a);
  reader.hub.markRead(lobby,a);
  expect(has(reader,lobby)).toEqual({unread:0,new:false});
  await got(lobby,await say(lobby,'@maint second'));
  await release(reader);
  expect(await count(lobby)).toEqual({unread:1,new:true});
  for(const t of tabs)expect(has(t,lobby)).toEqual({unread:1,new:true});
  // The hub said it all: nobody asked for the rooms.
  await Bun.sleep(1200);
  for(const t of tabs)expect(asks(t)).toBe(0);
 }finally{await stop()}
});

test('partial, repeated, late and full readings of several messages leave every tab with the hub\'s count',async()=>{
 const {say,phone,count}=await world();
 try{
  const m:number[]=[];
  await open();
  for(const x of ['@maint one','@maint two','plain','@maint three','@maint four','plain too'])m.push(await say(lobby,x));
  await open();   // reloaded before the reading is said
  for(const [seq,unread,fresh] of [[m[0],3,true],[m[0],3,true],[m[2],2,true],[m[1],2,true],[m[4],0,true],[m[5],0,false],[m[0],0,false]] as const){
   await phone.request('room.seen',{room:lobby,seq});
   await settled();
   expect(await count(lobby)).toEqual({unread,new:fresh});
   for(const t of tabs)expect(has(t,lobby)).toEqual({unread,new:fresh});
  }
 }finally{await stop()}
});

test('a board that was away while an earlier message was read elsewhere has what came after it',async()=>{
 const {say,phone,count}=await world();
 try{
  const away=await open(),a=await say(lobby,'@maint first');
  await got(lobby,a);
  const was=away.ws!;
  was.close();
  await until('the board is offline',()=>away.hub.currentState().status==='offline');
  const b=await say(lobby,'@maint second');
  await phone.request('room.seen',{room:lobby,seq:a});
  await until('it is back',()=>away.ws!==was&&away.hub.currentState().status==='live');
  await got(lobby,b);
  await until('the hub\'s count',()=>has(away,lobby).unread===1);
  expect(await count(lobby)).toEqual({unread:1,new:true});
  // A repeated one, and the reading of the rest.
  await phone.request('room.seen',{room:lobby,seq:a});await settled();
  expect(has(away,lobby)).toEqual({unread:1,new:true});
  await phone.request('room.seen',{room:lobby,seq:b});await settled();
  expect(has(away,lobby)).toEqual({unread:0,new:false});
 }finally{await stop()}
});

// After a sleep a connection looks open for minutes though nobody is at its other end.
test('a connection that answers nothing is given up, and what came meanwhile is on the board; one that answers stays',async()=>{
 const {say}=await world();
 try{
  const t=await open(),probe=(t.hub as any).probe as (now?:boolean,ms?:number)=>void,was=t.ws!;
  probe(true,100);await Bun.sleep(200);
  expect(t.ws).toBe(was);expect(t.calls).toContain('ping');
  // Nothing gets through any more, either way, and no close comes.
  was.onmessage=null;was.send=()=>{};was.close=()=>{};
  const missed=await say(lobby,'@maint while it slept');
  await Bun.sleep(50);
  expect(t.hub.currentState()).toMatchObject({status:'live'});expect(t.hub.currentState().rooms.get(lobby)?.last).not.toBe(missed);
  probe(true,100);
  await until('a new connection',()=>t.ws!==was&&t.hub.currentState().status==='live');
  await got(lobby,missed);
  Socket.prototype.close.call(was);
 }finally{await stop()}
});

// The hub's word from GitHub on a maintainer is good for five minutes; a board stays open longer.
for(const [room,sent] of [[shared,true],[item,false]] as const)
test(`with GitHub's word on a maintainer run out, a reading loses nothing in ${sent?'a public room that asks the maintainers':'a private room'}`,async()=>{
 const {say,count}=await world();
 try{
  const reader=await open(),other=await open();
  reader.kept=[];
  const a=await say(room,'@maintainers first');
  await got(room,a);
  reader.hub.markRead(room,a);
  const b=await say(room,'@maintainers second');
  await got(room,b);
  later=6*60_000;
  await release(reader);
  // The hub does not guess and tells no count: what the tabs have stays, and they ask, once.
  expect(has(reader,room)).toEqual({unread:1,new:true});
  expect(has(other,room)).toEqual({unread:2,new:true});
  await until('the hub\'s count',()=>has(other,room).unread===1);
  expect(await count(room)).toEqual({unread:1,new:true});
  await Bun.sleep(1200);
  for(const t of tabs)expect([has(t,room),asks(t)]).toEqual([{unread:1,new:true},1]);
 }finally{await stop()}
});

// #448: advance the first clock while another test (without a hub of its own) is tracking timers.
// A tab left open must trip that test's teardown. After stop even its next tick must be gone.
test('only open tabs can schedule a refresh in another hub test',async()=>{
 await world();
 const first=trackTimers();
 const tick=async()=>{
  const other=testHubs();
  other.begin();
  let left:number[];
  try{for(const t of first.live())t.fire()}finally{left=await other.end()}
  return left;
 };
 try{
  try{
   await open();
   expect(await tick()).toEqual([1000]);
   // Fresh tabs: the first tab already asked, so it would coalesce a second tick.
   await open();await open();
  }finally{await stop()}
  expect(await tick()).toEqual([]);
  expect(first.live()).toEqual([]);
 }finally{first.clear();first.restore()}
});

test('a lost session fetch and first connection do not sign out a returning tab',async()=>{
 const {say}=await world();
 try{
  const t=await open(true,true);
  expect(t.calls.filter(m=>m==='auth')).toHaveLength(2);
  await got(lobby,await say(lobby,"@maint after reconnect"));
  expect(has(t,lobby).unread).toBe(1);
 }finally{await stop()}
});
