import {afterAll,beforeAll,expect,mock,test} from 'bun:test';
import type {RoomInfo,Viewer,Waiting} from '../../web/src/board/types';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// A maintainer's board when GitHub says late who they are (#304): the board's own code (hub.ts, once for each tab) on real
// sockets to a real hub, against a fresh snapshot of the same person. What the tab sends, and what it is answered, may be
// kept back, so messages land in every gap: before the snapshot, between it and subscribe, after that, between answers.

const repo='octo/project',shared=`#${repo}`,item=`#${repo}/9`,quiet=`#${repo}/10`;
const lookup=`GET /repos/${repo}/collaborators/maint/permission`;
type State={status:string,ready:boolean,viewer:Viewer,rooms:Map<string,RoomInfo>,waiting:Waiting[]};
type Hub={start:()=>void,currentState:()=>State,call:(method:string)=>Promise<any>};
type Tab={hub:Hub,ws:WebSocket|null,sockets:number,calls:{method:string,params:any}[],frames:string[],refresh:()=>void,
 keep:Set<string>,kept:(()=>void)[],      // requests kept back, by method
 hush:Set<string>,hushed:(()=>void)[]};   // answers kept back, by method
let h:StartedHub,tabs:Tab[]=[],ids=0,later=0,old=false; // later: how far the hub's clock is ahead; old: a hub from before #304
let user:{login:string,csrf:string}|null=null,cookie='';
const saved=new Map<string,PropertyDescriptor|undefined>();
const put=(k:string,value:unknown)=>{if(!saved.has(k))saved.set(k,Object.getOwnPropertyDescriptor(globalThis,k));Object.defineProperty(globalThis,k,{value,configurable:true,writable:true})};
const Socket=globalThis.WebSocket,interval=globalThis.setInterval,request=globalThis.fetch;

beforeAll(()=>{
 put('localStorage',{getItem:()=>null,setItem(){},removeItem(){}});
 mock.module('react',()=>({useSyncExternalStore:(_:unknown,get:()=>unknown)=>get(),useEffect(){},useState:(v:unknown)=>[v,()=>{}]}));
});
afterAll(()=>{for(const [k,d] of saved){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as Record<string,unknown>)[k]}});

async function until(what:string,fn:()=>boolean,ms=5000){for(const end=Date.now()+ms;!fn();){if(Date.now()>end)throw Error(`Not within ${ms} ms: ${what}`);await Bun.sleep(5)}}
/** A hub with a maintainer, who has read everything so far, and what others write to them. */
async function world(){
 const gh=fakeGitHub();
 gh.addRepo(7,{id:100,full_name:repo});
 gh.permissions.set(`${repo} maint`,'maintain');
 h=await startHub({fake:gh,operators:['boss'],now:()=>Date.now()+later});
 h.hub.actions.stop();   // its notes on tasks no node takes would count as messages here
 h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:7,active:1,synced_at:0});
 h.hub.coord.addProject(repo);
 for(const number of [9,10])h.hub.coord.open({repo,kind:'issue',number,ref:'a'.repeat(40),base:'main',role:'fix',title:`Issue ${number}`,authorId:42});
 const me=h.signIn('maint',601),boss=await h.board(h.signIn('boss',602));
 user={login:'maint',csrf:me.csrf};cookie=me.cookie;
 const say=async(room:string,text:string):Promise<number>=>(await boss.request('room.post',{room,text})).seq;
 for(const r of [shared,item,quiet])await say(r,'Hello.');
 const snapshot=async()=>{const b:BusClient=await h.board(me),s=(await b.request('snapshot')).board;await b.close();return s as {viewer:Viewer,rooms:RoomInfo[],waiting:Waiting[]}};
 await snapshot();
 // What GitHub said is forgotten: the next board asks again, and waits.
 const lapse=(ms=6*60_000)=>{later+=ms};
 lapse();
 return {gh,me,say,snapshot,lapse,
  both:async(text:string)=>[await say(shared,`@maintainers ${text}, public`),await say(item,`@maintainers ${text}, private`)],
  fail:()=>{gh.limits.fail={call:lookup,status:502,times:1}},
  asked:()=>gh.calls.filter(c=>c.startsWith(lookup)).length};
}
/** The tabs are closed, so none connects again, and the hub stops. */
async function stop(){for(const t of tabs)t.ws!.onclose=null;tabs=[];later=0;old=false;for(const [k,v] of [['WebSocket',Socket],['setInterval',interval],['fetch',request]] as const)put(k,v);await h.stop()}
/** The hub's answer as one from before #304 gives it: nothing about what GitHub has not said, no viewer with needs.list. */
function before304(method:string|undefined,m:any){
 if(method==='needs.list'&&m.result)delete m.result.viewer;
 if(method==='snapshot'&&m.result)delete m.result.board.viewer.unconfirmed;
 return m;
}
/** Opens the board in a tab; it is not waited for. keep: requests to keep back from the start. */
async function open(keep:string[]=[]):Promise<Tab>{
 const ticks:(()=>void)[]=[];
 put('setInterval',(fn:()=>void)=>{ticks.push(fn);return 0});
 const hub:Hub=await import(`../../web/src/board/hub?late=${++ids}`);
 put('setInterval',interval);
 const t:Tab={hub,ws:null,sockets:0,calls:[],frames:[],refresh:()=>{for(const f of ticks)f()},keep:new Set(keep),kept:[],hush:new Set(),hushed:[]};
 tabs.push(t);
 put('location',{protocol:'http:',host:new URL(h.url).host,pathname:'/',search:''});
 put('fetch',async()=>Response.json({signIn:true,user}));
 const TabSocket=class extends Socket{
  constructor(url:string){
   super(url,{headers:{origin:h.origin,...user?{cookie}:{}}} as unknown as string[]);
   t.ws=this;t.sockets++;
   const methods=new Map<number,string>(),plain=super.send.bind(this);
   let take:((m:{data:string})=>void)|null=null;
   Object.defineProperty(this,'onmessage',{set(fn){take=fn}});
   this.addEventListener('message',e=>{
    let m=JSON.parse(String(e.data));
    const method=m.method?undefined:methods.get(m.id);
    if(old)m=before304(method,m);
    t.frames.push(JSON.stringify(m));
    const give=()=>take?.({data:JSON.stringify(m)});
    if(method&&t.hush.has(method))t.hushed.push(give);else give();
   });
   this.send=((raw:string)=>{
    const {id,method,params}=JSON.parse(raw);
    methods.set(id,method);
    t.calls.push({method,params});
    if(t.keep.has(method))t.kept.push(()=>plain(raw));else plain(raw);
   }) as WebSocket['send'];
  }
 };
 // The board opens its socket with the address alone; the test's own clients (testing.ts) give headers and stay as they are.
 put('WebSocket',Object.setPrototypeOf(function(url:string,init?:string[]){return init?new Socket(url,init):new TabSocket(url)},Socket));
 hub.start();
 return t;
}
const live=(t:Tab)=>until('the board is live',()=>t.hub.currentState().status==='live');
/** Lets go what was kept back. */
const release=(t:Tab)=>{t.keep.clear();t.hush.clear();for(const f of [...t.kept.splice(0),...t.hushed.splice(0)])f()};
const count=(t:Tab,method:string)=>t.calls.filter(c=>c.method===method).length;
const maintains=(t:Tab)=>t.hub.currentState().viewer.maintains;
const unread=(t:Tab,room:string)=>t.hub.currentState().rooms.get(room)?.unread;
/** What a person sees of it: who they are, each room's news and what waits on them, each entry as often as it is there. */
const view=(s:{viewer:Viewer,rooms:Iterable<RoomInfo>,waiting:Waiting[]})=>({maintains:s.viewer.maintains,
 rooms:Object.fromEntries([...s.rooms].map(r=>[r.room,{unread:r.unread??0,new:r.new??false,last:r.last,messages:r.messages}]).sort()),
 needs:s.waiting.map(w=>w.request).sort((a,b)=>a-b)});
const has=(t:Tab)=>{const s=t.hub.currentState();return view({...s,rooms:s.rooms.values()})};
/** The tab has everything the hub sent it before now: it answers in order. */
const settled=(t:Tab)=>t.hub.call('work.counts');
/** The tab comes to show what a fresh snapshot does, within ms. */
async function agrees(t:Tab,w:Awaited<ReturnType<typeof world>>,ms=3000){
 const end=Date.now()+ms,now=view(await w.snapshot());
 while(!Bun.deepEquals(has(t),now)&&Date.now()<end)await Bun.sleep(10);
 expect(has(t)).toEqual(now);
}

for(const gap of ['between the snapshot and subscribe','after subscribe'] as const)
test(`GitHub's answer comes after the first paint, ${gap}: the tab has what a fresh snapshot has, then and later`,async()=>{
 const w=await world();
 try{
  const held=w.gh.hold(lookup),t=await open(['subscribe']);
  await held.reached;
  await until('the snapshot is asked for',()=>count(t,'snapshot')===1);
  const asked=Date.now(),posted=[...await w.both('one')];
  await until('the first paint',()=>t.hub.currentState().ready);
  expect(Date.now()-asked).toBeGreaterThan(2200);
  expect(Date.now()-asked).toBeLessThan(3500);
  posted.push(...await w.both('two'));
  await w.say(quiet,'for nobody in particular');
  if(gap==='after subscribe'){
   // The hub has it; whether it answers now or once GitHub did is not this test's.
   release(t);await settled(t);
   posted.push(...await w.both('three'));
   // Long enough for the board to have asked again: nothing private comes before GitHub's word.
   await Bun.sleep(1300);await settled(t);
  }
  expect(maintains(t)).toEqual([]);
  for(const private_ of [item,quiet,', private'])expect(t.frames.join('\n')).not.toContain(private_);
  held.release();
  if(gap!=='after subscribe'){
   await h.hub.access.prepare({kind:'person',login:'maint',account:601});
   release(t);
  }
  await agrees(t,w);
  expect(maintains(t)).toEqual([repo]);
  expect(has(t).needs).toEqual(posted.sort((a,b)=>a-b));
  expect([unread(t,shared),unread(t,item),unread(t,quiet)]).toEqual([posted.length/2,posted.length/2,0]);
  // The same connection, one snapshot, one subscribe from where that ended, one question to GitHub.
  expect([t.sockets,count(t,'snapshot'),count(t,'subscribe')]).toEqual([1,1,1]);
  expect(w.asked()).toBe(2);   // one of them the first look's, in world()

  // From then on a mention counts as it comes, on the same connection...
  const mention=async(text:string)=>{
   const was=[unread(t,shared)!,unread(t,item)!];
   posted.push(...await w.both(text));await settled(t);
   expect([unread(t,shared),unread(t,item)]).toEqual([was[0]!+1,was[1]!+1]);
   expect(has(t)).toEqual(view(await w.snapshot()));
   expect(has(t).needs).toEqual(posted);
  };
  await mention('confirmed');
  // ... after a reconnect, which GitHub answers late too...
  const gone=t.ws!;
  w.lapse();
  const again=w.gh.hold(lookup);
  gone.close();
  await until('the board is offline',()=>t.hub.currentState().status==='offline');
  posted.push(...await w.both('away'));
  await again.reached;
  await until('it subscribes again',()=>count(t,'subscribe')===2);await settled(t);
  expect(maintains(t)).toEqual([repo]);
  again.release();
  await agrees(t,w);
  expect(t.hub.currentState().status).toBe('live');
  await mention('back');
  expect(count(t,'snapshot')).toBe(1);
  // ... and after the refresh every few minutes.
  w.lapse();
  t.refresh();
  const lists=count(t,'rooms.list');
  await until('the refresh',()=>count(t,'rooms.list')>lists);
  await agrees(t,w);
  await mention('refreshed');
 }finally{await stop()}
},30_000);

test('mentions that come between the answers of one refresh count at once, and once',async()=>{
 const w=await world();
 try{
  const held=w.gh.hold(lookup),t=await open();
  await live(t);
  await w.both('waiting');
  await until('the board asks',()=>count(t,'needs.list')===1);
  // The answer about who they are and what waits comes; the rooms are asked for, but the hub does not hear of it yet.
  t.keep.add('rooms.list');
  held.release();
  await until('the rooms are asked for',()=>t.kept.length===1);
  expect(maintains(t)).toEqual([repo]);
  const was=unread(t,shared)!;
  await w.both('between the requests');await settled(t);
  expect([unread(t,shared),unread(t,item)]).toEqual([was+1,1]);
  // The hub answers with the rooms; the tab gets more messages before that answer.
  t.keep.clear();t.hush.add('rooms.list');
  t.kept.splice(0)[0]!();
  await until('the hub has answered',()=>t.hushed.length===1);
  await w.both('before the answer');await settled(t);
  release(t);
  await agrees(t,w,4000);
  expect([unread(t,shared),unread(t,item),has(t).needs.length]).toEqual([3,3,6]);
 }finally{await stop()}
},20_000);

test('a question to the maintainers that is the lead\'s until then waits on them in time, though it came before GitHub\'s answer',async()=>{
 const w=await world();
 try{
  const held=w.gh.hold(lookup),t=await open();
  await live(t);
  const until_=Date.now()+later+3500;
  const {seq}=h.hub.store.write(emit=>emit('room.message',shared,{from:{kind:'brain',name:'hub'},kind:'question',text:'Which one?',mentions:['maintainers'],for:'brain',lead_until:until_},true));
  await settled(t);
  held.release();
  await until('GitHub\'s answer',()=>maintains(t).length===1);
  await settled(t);
  expect(has(t).needs).toEqual([]);
  await until('the question waits on them',()=>has(t).needs.includes(seq),6000);
  await agrees(t,w);
 }finally{await stop()}
},20_000);

test('a refresh that GitHub fails keeps what the board knows of the person; a refusal takes it away',async()=>{
 const w=await world();
 try{
  const t=await open();
  await live(t);
  expect(maintains(t)).toEqual([repo]);
  // A lookup in time asks for nothing more.
  await Bun.sleep(1200);
  expect(count(t,'needs.list')).toBe(0);
  const refresh=async()=>{const n=count(t,'rooms.list');t.refresh();await until('the refresh',()=>count(t,'rooms.list')>n);await settled(t)};
  w.lapse();w.fail();
  let asked=w.asked();
  await refresh();
  expect(w.asked()).toBe(asked+1);
  expect(maintains(t)).toEqual([repo]);
  // It is only what the board shows: the hub has no yes, so nothing private comes.
  await w.say(item,'@maintainers while GitHub is down');await settled(t);
  expect(t.frames.join('\n')).not.toContain('while GitHub is down');
  // GitHub is back.
  w.lapse(20_000);
  await refresh();
  await agrees(t,w);
  expect(unread(t,item)).toBe(1);
  // No longer a maintainer.
  w.gh.permissions.set(`${repo} maint`,'read');
  w.lapse();
  asked=w.asked();
  await refresh();
  expect(w.asked()).toBe(asked+1);
  expect(maintains(t)).toEqual([]);
  const now=await w.snapshot();
  expect(now.viewer.maintains).toEqual([]);
  expect(has(t).needs).toEqual([]);
  const seq=await w.say(shared,'@maintainers not them');await w.say(item,'@maintainers behind the door');await settled(t);
  expect(t.hub.currentState().rooms.get(shared)).toMatchObject({last:seq,unread:0});
  expect(t.frames.join('\n')).not.toContain('behind the door');
  // Nor does a lookup that fails after that bring it back.
  w.lapse();w.fail();
  await refresh();
  expect(maintains(t)).toEqual([]);
 }finally{await stop()}
},30_000);

test('a first lookup that fails is not taken for a refusal, nor asked about over and over; the next refresh has the answer',async()=>{
 const w=await world();
 try{
  w.fail();
  const t=await open();
  await live(t);
  expect(maintains(t)).toEqual([]);
  await w.both('one');
  await Bun.sleep(2500);
  expect(count(t,'needs.list')).toBe(1);
  expect(maintains(t)).toEqual([]);
  w.lapse(20_000);
  t.refresh();
  await until('GitHub\'s answer',()=>maintains(t).length===1);
  await agrees(t,w);
 }finally{await stop()}
},20_000);

for(const known of [false,true])
test(`signed out while the hub waits on GitHub: an answer that comes after that changes nothing (${known?'a maintainer already':'not known yet'})`,async()=>{
 const w=await world();
 try{
  let held=known?null:w.gh.hold(lookup);
  const t=await open();
  await live(t);
  if(known){
   await w.both('one');await settled(t);
   expect([maintains(t),unread(t,item)]).toEqual([[repo],1]);
   w.lapse();held=w.gh.hold(lookup);t.refresh();
  }
  await until('the board asks',()=>count(t,'needs.list')===1);
  // One answer is on its way to the tab, too.
  await held!.reached;
  t.hush.add('needs.list');
  held!.release();
  await until('the hub has answered',()=>t.hushed.length===1);
  const first=t.ws!;
  user=null;
  const out=await request(`${h.url}/auth/logout`,{method:'POST',headers:{origin:h.origin,cookie,'x-kinetic-csrf':w.me.csrf}});
  expect(out.ok).toBe(true);
  await until('the board is back',()=>t.ws!==first&&t.hub.currentState().status==='live');
  release(t);
  await Bun.sleep(1300);await settled(t);
  const s=t.hub.currentState();
  expect(s.viewer).toEqual({kind:'anonymous',operator:false,maintains:[]});
  expect([s.rooms.has(item),s.rooms.has(shared),s.waiting]).toEqual([false,true,[]]);
  const seen=t.frames.length;
  await w.both('after they left');await settled(t);
  expect(t.frames.slice(seen).join('\n')).not.toContain('left, private');
  expect(unread(t,shared)).toBe(0);
 }finally{await stop()}
},20_000);

test('with a hub from before this, the board works as it did: counts by the next refresh, who they are by a new snapshot',async()=>{
 const w=await world();
 try{
  old=true;
  const held=w.gh.hold(lookup),t=await open();
  await live(t);
  await w.both('one');
  held.release();
  await h.hub.access.prepare({kind:'person',login:'maint',account:601});
  await Bun.sleep(1300);
  expect([count(t,'needs.list'),maintains(t)]).toEqual([0,[]]);
  t.refresh();
  await until('the counts',()=>unread(t,shared)===1&&unread(t,item)===1&&has(t).needs.length===2);
  expect(maintains(t)).toEqual([]);
  // One that knew them in time keeps that through a refresh.
  const u=await open();
  await live(u);
  u.refresh();
  await until('the refresh',()=>count(u,'rooms.list')===1);await settled(u);
  expect(maintains(u)).toEqual([repo]);
  await agrees(u,w);
 }finally{await stop()}
},20_000);
