import {afterAll,beforeAll,expect,mock} from 'bun:test';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {RoomInfo,Viewer,Waiting} from '../../web/src/board/types';
import {fakeGitHub,startHub,type BusClient,type StartedHub,type Test} from './testing';

// In parts, beside each other: late-permission-1.test.ts and on (testing.ts, part).
export default (test:Test)=>{
// A maintainer's board when GitHub says late who they are (#304): the board's own code (hub.ts, once for each tab) on real
// sockets to a real hub, against a fresh snapshot of the same person. What the tab sends, and what it is answered, may be
// kept back, so messages land in every gap: before the snapshot, between it and subscribe, after that, between answers.

const repo='octo/project',shared=`#${repo}`,item=`#${repo}/9`,quiet=`#${repo}/10`;
const lookup=`GET /repos/${repo}/collaborators/maint/permission`;
type State={status:string,ready:boolean,viewer:Viewer,rooms:Map<string,RoomInfo>,waiting:Waiting[],painted:{seq:number,at:number}};
type Hub={start:()=>void,currentState:()=>State,call:(method:string)=>Promise<any>,dismiss:(seq:number)=>Promise<void>,useAllRooms:()=>boolean};
type Tab={hub:Hub,ws:WebSocket|null,sockets:number,calls:{method:string,params:any}[],frames:string[],refresh:()=>void,
 keep:Set<string>,kept:(()=>void)[],      // requests kept back, by method
 more:boolean,                            // the next subscribe is answered as after too long a gap to replay
 hush:Set<string>,hushed:(()=>void)[]};   // answers kept back, by method
let h:StartedHub,tabs:Tab[]=[],ids=Math.floor(Math.random()*1e9),later=0,old=false; // later: how far the hub's clock is ahead; old: a hub from before #304
let user:{login:string,csrf:string}|null=null,cookie='';
const saved=new Map<string,PropertyDescriptor|undefined>();
const put=(k:string,value:unknown)=>{if(!saved.has(k))saved.set(k,Object.getOwnPropertyDescriptor(globalThis,k));Object.defineProperty(globalThis,k,{value,configurable:true,writable:true})};
const Socket=globalThis.WebSocket,interval=globalThis.setInterval,request=globalThis.fetch,timeout=globalThis.setTimeout;
// The board asks again a second after a change (hub.ts): a tenth of that here, and `repeats` waits four times as long.
const second=100,repeats=()=>Bun.sleep(4*second);

let effects=false;   // whether a hook's effect runs: a view's, called by a test as it would be on opening it
// What the system was asked to show (notify.ts, where a tab has it): the notifications' tags, in order.
let alerts:string[]=[];
class Shown{static permission='granted';onclick:(()=>void)|null=null;constructor(_title:string,o:{tag:string}){alerts.push(o.tag)}close(){}}
beforeAll(()=>{
 put('setTimeout',Object.assign((fn:()=>void,ms?:number,...a:unknown[])=>timeout(fn,ms===1000||ms===500?ms/10:ms,...a as []),timeout));
 put('localStorage',{getItem:()=>null,setItem(){},removeItem(){}});
 mock.module('react',()=>({useSyncExternalStore:(_:unknown,get:()=>unknown)=>get(),useEffect(fn:()=>void){if(effects)fn()},useState:(v:unknown)=>[v,()=>{}]}));
 // A browser that may notify, in another tab (hidden), with no service worker: the page tells it itself.
 put('Notification',Shown);put('window',{Notification:Shown});put('navigator',{userAgent:'test'});put('matchMedia',()=>({matches:false}));
 put('document',{title:'Kinetic',hidden:true,addEventListener(){},querySelector:()=>null});
});
afterAll(()=>{for(const [k,d] of saved){if(d)Object.defineProperty(globalThis,k,d);else delete (globalThis as Record<string,unknown>)[k]}if(scratch)rmSync(scratch,{recursive:true,force:true})});
// The board's notify.ts for one tab: a copy that imports that tab's hub.ts, so each tab has its own (a module is loaded once).
const web=new URL('../../web/src/board/',import.meta.url).pathname;
let scratch='';
async function notifier(hub:string,n:number){
 scratch||=mkdtempSync(join(tmpdir(),'late-notify-'));
 const file=join(scratch,`notify-${n}.ts`);
 writeFileSync(file,readFileSync(`${web}notify.ts`,'utf8').replace(/from "\.\/(\w+)"/g,(_,m:string)=>`from "${m==='hub'?hub:`${web}${m}.ts`}"`));
 await import(file);
}

async function until(what:string,fn:()=>boolean,ms=5000){for(const end=Date.now()+ms;!fn();){if(Date.now()>end)throw Error(`Not within ${ms} ms: ${what}`);await Bun.sleep(5)}}
/** A hub with a maintainer, who has read everything so far, and what others write to them. */
async function world(o:{fresh?:boolean}={}){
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
 // fresh: the maintainer has never looked; their first look is the tab's.
 if(!o.fresh)await snapshot();
 // What GitHub said is forgotten: the next board asks again, and waits.
 const lapse=(ms=6*60_000)=>{later+=ms};
 lapse();
 return {gh,me,say,snapshot,lapse,
  both:async(text:string)=>[await say(shared,`@maintainers ${text}, public`),await say(item,`@maintainers ${text}, private`)],
  fail:()=>{gh.limits.fail={call:lookup,status:502,times:1}},
  asked:()=>gh.calls.filter(c=>c.startsWith(lookup)).length};
}
/** The tabs are closed, so none connects again, and the hub stops. */
async function stop(){for(const t of tabs)t.ws!.onclose=null;tabs=[];later=0;old=false;effects=false;alerts=[];for(const [k,v] of [['WebSocket',Socket],['setInterval',interval],['fetch',request]] as const)put(k,v);await h.stop()}
/** The hub's answer as one from before #304 gives it: nothing about what GitHub has not said, no viewer with needs.list. */
function before304(method:string|undefined,m:any){
 if(method==='needs.list'&&m.result)delete m.result.viewer;
 if(method==='snapshot'&&m.result)delete m.result.board.viewer.unconfirmed;
 return m;
}
/** Opens the board in a tab; it is not waited for. keep: requests to keep back from the start; notify: with its notify.ts. */
async function open(keep:string[]=[],o:{notify?:boolean}={}):Promise<Tab>{
 const ticks:(()=>void)[]=[];
 put('setInterval',(fn:()=>void)=>{ticks.push(fn);return 0});
 const path=`${web}hub.ts?late=${++ids}`,hub:Hub=await import(path);
 if(o.notify)await notifier(path,ids);
 put('setInterval',interval);
 const t:Tab={hub,ws:null,sockets:0,calls:[],frames:[],refresh:()=>{for(const f of ticks)f()},keep:new Set(keep),kept:[],more:false,hush:new Set(),hushed:[]};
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
    if(method==='subscribe'&&t.more){t.more=false;m.result.more=true}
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
   await repeats();await settled(t);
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
  await repeats();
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
  await Bun.sleep(8*second);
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
  await repeats();await settled(t);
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
  await repeats();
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

// #319: what was there before the first paint, and a refusal, end as on a board that knew in time. "Old" came before the first
// visit, "mid" after its first paint, each an @maintainers mention in the public and the private room.
const needTags=(seqs:number[])=>seqs.map(s=>`need-${s}`).sort();
const refresh=async(t:Tab)=>{const n=count(t,'rooms.list');t.refresh();await until('the refresh',()=>count(t,'rooms.list')>n,5000);await settled(t)};
async function reconnect(t:Tab){
 const n=count(t,'subscribe'),gone=t.ws!;
 gone.close();
 await until('the board is back',()=>count(t,'subscribe')>n&&t.ws!==gone&&t.hub.currentState().status==='live');
 await repeats();await settled(t);
}
const say=(room:string,text:string,o:{lead_until?:number,kind?:string,reply_to?:number}={})=>h.hub.store.write(emit=>emit('room.message',room,
 {from:{kind:'person',login:'boss'},kind:'message',text,mentions:[...text.matchAll(/@([\w-]+)/g)].map(m=>m[1]!),...o},room===shared)).seq;

for(const first of ['fast','late','failed','refused'] as const)
test(`a first visit with an old and a new mention ends as a fast one (${first}): one unread in each room, only the new one alerts, also after a reconnect and a renewal`,async()=>{
 const w=await world({fresh:true});
 try{
  const old=await w.both('old');
  const held=first==='late'?w.gh.hold(lookup):null;
  if(first==='failed')w.fail();
  if(first==='refused')w.gh.permissions.set(`${repo} maint`,'read');
  const t=await open([],{notify:true});
  await live(t);
  expect(maintains(t)).toEqual(first==='fast'?[repo]:[]);
  const mid=await w.both('mid');await settled(t);
  if(first==='late')held!.release();
  if(first==='failed'){await repeats();w.lapse(20_000);t.refresh()}
  if(first==='refused'){w.gh.permissions.set(`${repo} maint`,'maintain');w.lapse();t.refresh()}
  await until('GitHub\'s yes',()=>maintains(t).length===1);
  await agrees(t,w);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  expect(has(t).needs).toEqual([...old,...mid]);
  await repeats();await settled(t);
  expect(alerts.sort()).toEqual(needTags(mid));
  // A reconnect, which asks GitHub again, and the refresh after GitHub's word ran out: the same.
  w.lapse();
  await reconnect(t);
  await agrees(t,w);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  w.lapse();
  await refresh(t);
  await agrees(t,w);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  expect(alerts.sort()).toEqual(needTags(mid));
 }finally{await stop()}
},30_000);

for(const by of ['refresh','reconnect'] as const)for(const contributor of [false,true])
test(`a refusal by ${by} takes the private room and its count from the open tab, as from a fresh snapshot${contributor?'; a contributor keeps the room':''}`,async()=>{
 const w=await world();
 try{
  if(contributor){
   const task=h.db.get<{id:number}>('task',{repo,number:9},{cols:['id']})!.id;
   h.db.insert('attempt',{task,n:1,node:'n',account:601,login:'maint',assigned_at:Date.now(),outcome:'done',entries:2});
  }
  const t=await open([],{notify:true});
  await live(t);
  for(const n of [1,2,3,4])await w.say(item,`@maintainers ${n}`);
  await settled(t);
  expect(unread(t,item)).toBe(4);
  w.gh.permissions.set(`${repo} maint`,'read');
  w.lapse();
  if(by==='refresh')await refresh(t);else await reconnect(t);
  await until('the refusal',()=>maintains(t).length===0);
  await agrees(t,w);
  expect(t.hub.currentState().rooms.has(item)).toBe(contributor);
  expect(unread(t,item)).toBe(contributor?0:undefined);
  expect(t.hub.currentState().rooms.has(shared)).toBe(true);
  expect(alerts).toHaveLength(4);
 }finally{await stop()}
},30_000);

test('a failed lookup takes no room from the open tab and moves no read cursor; the next answer brings the hub\'s counts back, telling nothing again',async()=>{
 const w=await world();
 try{
  const t=await open([],{notify:true});
  await live(t);
  const posted=[await w.say(item,'@maintainers one'),await w.say(item,'@maintainers two')];
  await settled(t);
  expect(alerts.sort()).toEqual(needTags(posted));
  const cursors=()=>h.db.find('room_read',{account:601},{order:[['room','asc']]});
  const before=cursors();
  w.lapse();w.fail();
  await refresh(t);
  expect(maintains(t)).toEqual([repo]);
  expect([t.hub.currentState().rooms.has(item),unread(t,item)]).toEqual([true,2]);
  expect(cursors()).toEqual(before);
  // A refresh while GitHub's no is not known yet keeps it too.
  await refresh(t);
  expect(unread(t,item)).toBe(2);
  w.lapse(20_000);
  await refresh(t);
  await agrees(t,w);
  expect(unread(t,item)).toBe(2);
  expect(cursors()).toEqual(before);
  expect(alerts.sort()).toEqual(needTags(posted));
 }finally{await stop()}
},30_000);

for(const meanwhile of ['a mention','a message for nobody'] as const)
test(`permission back after a refusal: ${meanwhile} posted meanwhile counts${meanwhile==='a mention'?' and alerts once':''}; older ones, also one dismissed unread, do not alert again`,async()=>{
 const w=await world();
 try{
  const t=await open([],{notify:true});
  await live(t);
  const a=await w.say(item,'@maintainers first'),b=await w.say(item,'@maintainers second');
  await settled(t);
  await t.hub.dismiss(b);
  expect([unread(t,item),has(t).needs]).toEqual([2,[a]]);
  w.gh.permissions.set(`${repo} maint`,'read');w.lapse();
  await refresh(t);
  expect(t.hub.currentState().rooms.has(item)).toBe(false);
  const c=await w.say(item,meanwhile==='a mention'?'@maintainers meanwhile':'meanwhile');
  w.gh.permissions.set(`${repo} maint`,'maintain');w.lapse();
  await refresh(t);
  await until('GitHub\'s yes',()=>maintains(t).length===1);
  await agrees(t,w);
  expect(unread(t,item)).toBe(meanwhile==='a mention'?3:2);
  await repeats();await settled(t);
  expect(alerts.sort()).toEqual(needTags(meanwhile==='a mention'?[a,b,c]:[a,b]));
 }finally{await stop()}
},30_000);

for(const yes of ['before','after'] as const)
test(`a question whose lead time ends after the first paint alerts once, GitHub's late yes coming ${yes} that`,async()=>{
 const w=await world({fresh:true});
 try{
  const old=await w.both('old');
  const deadline=Date.now()+later+(yes==='before'?6000:3500);
  const q=say(item,'@maintainers Which one?',{lead_until:deadline});
  const held=w.gh.hold(lookup);
  const t=await open([],{notify:true});
  await live(t);
  if(yes==='after')await until('the deadline',()=>Date.now()+later>deadline+200,6000);
  held.release();
  await until('GitHub\'s yes',()=>maintains(t).length===1);
  await settled(t);
  if(yes==='before')expect(alerts).toEqual([]);
  await until('the question waits on them',()=>has(t).needs.includes(q),8000);
  await repeats();await settled(t);
  expect(alerts).toEqual([`need-${q}`]);
  expect(has(t).needs).toEqual([...old,q].sort((x,y)=>x-y));
  await agrees(t,w);
 }finally{await stop()}
},30_000);

// Review of #319's first draft: the lead's room, a lookup that fails for rooms.list alone, a connection that ends between the two
// answers of a late yes, and old entries that are not @maintainers mentions or no longer on "Needs you".
const lead='#lead/maint';
test('the lead\'s unread reply stays on the open board through a refresh and a reconnect, though rooms.list does not list it',async()=>{
 const w=await world();
 try{
  const b=await h.board(w.me);
  await b.request('room.read',{room:lead});   // its person opens it: made, private
  await b.close();
  const t=await open([],{notify:true});
  await live(t);
  h.hub.store.write(emit=>emit('room.message',lead,{from:{kind:'brain',name:'lead',scope:'lead'},kind:'message',text:'Done.',mentions:[]},false));
  await until('the reply',()=>unread(t,lead)===1);
  await refresh(t);
  expect(unread(t,lead)).toBe(1);
  await reconnect(t);
  expect(unread(t,lead)).toBe(1);
  await refresh(t);
  expect(unread(t,lead)).toBe(1);
 }finally{await stop()}
},30_000);

test('a lookup that fails for rooms.list alone, after a certain needs.list, takes no room from the open tab',async()=>{
 const w=await world();
 try{
  const t=await open([],{notify:true});
  await live(t);
  await w.say(item,'@maintainers one');
  await settled(t);
  expect(unread(t,item)).toBe(1);
  // GitHub's yes runs out between the two answers, and the lookup rooms.list makes for it fails.
  w.lapse();
  t.keep.add('rooms.list');
  const n=count(t,'rooms.list');
  t.refresh();
  await until('rooms.list is asked',()=>count(t,'rooms.list')>n);
  w.lapse();w.fail();
  release(t);
  await settled(t);await Bun.sleep(200);await settled(t);
  expect([t.hub.currentState().rooms.has(item),unread(t,item)]).toEqual([true,1]);
  w.lapse(20_000);
  await refresh(t);
  await agrees(t,w);
  expect(unread(t,item)).toBe(1);
 }finally{await stop()}
},30_000);

test('a late yes whose rooms the connection ended before: after the reconnect only the new mentions alert',async()=>{
 const w=await world({fresh:true});
 try{
  await w.both('old');
  const held=w.gh.hold(lookup);
  const t=await open([],{notify:true});
  await live(t);
  const mid=await w.both('mid');await settled(t);
  t.keep.add('rooms.list');
  const n=count(t,'rooms.list');
  held.release();
  await until('rooms.list is asked after the yes',()=>count(t,'rooms.list')>n&&maintains(t).length===1);
  t.keep.clear();t.kept.splice(0);
  await reconnect(t);
  await until('the private room',()=>t.hub.currentState().rooms.has(item));
  await agrees(t,w);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  await repeats();await settled(t);
  expect(alerts.sort()).toEqual(needTags(mid));
 }finally{await stop()}
},30_000);

for(const first of ['late','refused'] as const)
test(`a first visit that learns ${first} of a yes: an old mention of the login, and an unread one taken off "Needs you", do not alert`,async()=>{
 const w=await world();
 try{
  const own=say(item,'@maint old');
  const off=await w.say(item,'@maintainers put away');
  const b=await h.board(w.me);
  await b.request('needs.dismiss',{seq:off});
  await b.close();
  w.lapse();
  const held=first==='late'?w.gh.hold(lookup):null;
  if(first==='refused')w.gh.permissions.set(`${repo} maint`,'read');
  const t=await open([],{notify:true});
  await live(t);
  expect(maintains(t)).toEqual([]);
  if(first==='late')held!.release();
  else{w.gh.permissions.set(`${repo} maint`,'maintain');w.lapse();t.refresh()}
  await until('GitHub\'s yes',()=>maintains(t).length===1&&t.hub.currentState().rooms.has(item));
  await agrees(t,w);
  expect(unread(t,item)).toBe(2);
  expect(has(t).needs).toEqual([own]);
  const mid=await w.say(item,'@maintainers mid');
  await repeats();await settled(t);
  expect(alerts).toEqual([`need-${mid}`]);
 }finally{await stop()}
},30_000);

// Review of #319's second draft: a late yes that the connection ended before its rooms came, whose next answer is again not
// GitHub's word (a failed lookup, after the reconnect or for rooms.list alone); and a question put aside that came back
// before the board opened, against one that comes back after that.
for(const where of ['the reconnect','rooms.list'] as const)
test(`a late yes whose rooms came with no word from GitHub (${where}): the next yes alerts only the new mentions`,async()=>{
 const w=await world({fresh:true});
 try{
  await w.both('old');
  const held=w.gh.hold(lookup);
  const t=await open([],{notify:true});
  await live(t);
  const mid=await w.both('mid');await settled(t);
  t.keep.add('rooms.list');
  const n=count(t,'rooms.list');
  held.release();
  await until('rooms.list is asked after the yes',()=>count(t,'rooms.list')>n&&maintains(t).length===1);
  // GitHub's word runs out, and the next lookup fails. The private message that waited for the yes came with it (#286), so its room
  // may be shown already; the rooms the tab asks for come without it.
  w.lapse();w.fail();
  if(where==='the reconnect'){t.keep.clear();t.kept.splice(0);await reconnect(t)}
  else{release(t);await settled(t);await Bun.sleep(200);await settled(t)}
  w.lapse(20_000);
  await refresh(t);
  await until('the private room',()=>t.hub.currentState().rooms.has(item));
  await agrees(t,w);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  await repeats();await settled(t);
  expect(alerts.sort()).toEqual(needTags(mid));
 }finally{await stop()}
},30_000);

for(const back of ['before','after'] as const)
test(`a question put aside that came back ${back} the board opened ${back==='before'?'does not alert':'alerts once'} with GitHub's late yes`,async()=>{
 const w=await world();
 try{
  const q=h.hub.store.write(emit=>emit('room.message',item,{from:{kind:'person',login:'boss'},kind:'question',text:'@maintainers Which one?',mentions:['maintainers']},false)).seq;
  const b=await h.board(w.me);
  await b.request('needs.list');
  await b.request('needs.dismiss',{seq:q,later:true});
  await b.close();
  w.lapse();
  // Put aside a day ago: back an hour ago, or soon after the first paint (the hub's clock).
  const at=Date.now()+later,aside=(until:number)=>h.db.upsert('need_dismissed',{account:601,seq:q,at:at-25*3600_000,until});
  aside(back==='before'?at-3600_000:at+3600_000);
  const held=w.gh.hold(lookup);
  const t=await open([],{notify:true});
  await live(t);
  expect(maintains(t)).toEqual([]);
  if(back==='after'){
   const {painted}=t.hub.currentState();
   expect(painted.at).toBeGreaterThan(0);
   aside(painted.at+500);
   await until('it is back',()=>Date.now()+later>painted.at+1000);
  }
  held.release();
  await until('GitHub\'s yes',()=>maintains(t).length===1&&has(t).needs.includes(q));
  await agrees(t,w);
  const mid=await w.say(item,'@maintainers mid');
  await repeats();await settled(t);
  expect(alerts.sort()).toEqual(needTags(back==='before'?[mid]:[q,mid]));
 }finally{await stop()}
},30_000);

// Review of #319's third draft: a person's answer or approval reply that addresses the viewer counts as unread and is never on
// "Needs you", so its room tells it; and a yes, or a no, that rooms.list alone learns.
const told=()=>[...alerts].sort();
const roomTag=(room:string,seq:number)=>`room-${room}-${seq}`;
const quietly=async(t:Tab)=>{await repeats();await settled(t)};
const grant=(w:Awaited<ReturnType<typeof world>>,yes:boolean)=>{w.gh.permissions.set(`${repo} maint`,yes?'maintain':'read')};
/** A first visit that is told no: the tab, which knows nothing private yet. */
async function refusedVisit(w:Awaited<ReturnType<typeof world>>){
 grant(w,false);
 const t=await open([],{notify:true});
 await live(t);
 expect(maintains(t)).toEqual([]);
 return t;
}
const granted=async(t:Tab,w:Awaited<ReturnType<typeof world>>)=>{
 grant(w,true);w.lapse();
 await refresh(t);
 await until('the private room',()=>maintains(t).length===1&&t.hub.currentState().rooms.has(item));
 await agrees(t,w);await quietly(t);
};

for(const [kind,who] of [['answer','maintainers'],['approval.reply','maint']] as const)for(const first of ['fast','late','failed','refused'] as const)
test(`an ${kind} to @${who} posted after the first paint alerts once (${first} yes), an old one not, however much was said after it; the same after a reconnect and a renewal`,async()=>{
 const w=await world({fresh:true});
 try{
  const reply=(room:string,text:string)=>say(room,`@${who} ${text}`,{kind,reply_to:1});
  for(const r of [shared,item])reply(r,'old');
  const old=await w.both('old');
  const held=first==='late'?w.gh.hold(lookup):null;
  if(first==='failed')w.fail();
  if(first==='refused')grant(w,false);
  const t=await open([],{notify:true});
  await live(t);
  expect(maintains(t)).toEqual(first==='fast'?[repo]:[]);
  const mid=[shared,item].map(r=>roomTag(r,reply(r,'mid'))).sort();
  // More than a room's last messages, as the board has them.
  for(const r of [shared,item])for(const n of [1,2,3,4])await w.say(r,`Chatter ${n}.`);
  await settled(t);
  if(first==='late')held!.release();
  if(first==='failed'){await repeats();w.lapse(20_000);t.refresh()}
  if(first==='refused'){grant(w,true);w.lapse();t.refresh()}
  await until('GitHub\'s yes',()=>maintains(t).length===1);
  await agrees(t,w);await quietly(t);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  expect(has(t).needs).toEqual(old);
  expect(told()).toEqual(mid);
  w.lapse();await reconnect(t);await agrees(t,w);
  w.lapse();await refresh(t);await agrees(t,w);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  expect(told()).toEqual(mid);
 }finally{await stop()}
},30_000);

test('a late yes to a room with a new mention and a new answer alerts once there, for the mention; an answer after that alerts',async()=>{
 const w=await world({fresh:true});
 try{
  await w.both('old');
  const t=await refusedVisit(w);
  say(item,'@maintainers done',{kind:'answer',reply_to:1});
  const mid=await w.say(item,'@maintainers mid');
  await granted(t,w);
  expect(unread(t,item)).toBe(2);
  expect(told()).toEqual(needTags([mid]));
  const next=say(item,'@maintainers done again',{kind:'answer',reply_to:1});
  await quietly(t);
  expect(told()).toEqual([`need-${mid}`,roomTag(item,next)].sort());
 }finally{await stop()}
},30_000);

test('a late yes does not alert a mention posted after the first paint that the person dismissed meanwhile',async()=>{
 const w=await world({fresh:true});
 try{
  const t=await refusedVisit(w);
  const mid=await w.say(item,'@maintainers mid');
  h.db.insert('need_dismissed',{account:601,seq:mid,at:Date.now()});
  await granted(t,w);
  expect([unread(t,item),has(t).needs]).toEqual([1,[]]);
  expect(told()).toEqual([]);
 }finally{await stop()}
},30_000);

test('permission back after a refusal: an answer posted meanwhile alerts once, beside a mention that waits since before; older ones not again',async()=>{
 const w=await world();
 try{
  const t=await open([],{notify:true});
  await live(t);
  const a=await w.say(item,'@maintainers first'),b=say(item,'@maintainers done',{kind:'answer',reply_to:a-1});
  await w.say(item,'Chatter.');
  await settled(t);
  const before=[`need-${a}`,roomTag(item,b)].sort();
  expect(told()).toEqual(before);
  grant(w,false);w.lapse();await refresh(t);
  expect(t.hub.currentState().rooms.has(item)).toBe(false);
  // Nothing new for them: nothing told.
  await w.say(item,'More chatter.');
  await granted(t,w);
  expect(told()).toEqual(before);
  grant(w,false);w.lapse();await refresh(t);
  const c=say(item,'@maint done too',{kind:'answer',reply_to:a-1});
  await granted(t,w);
  expect(unread(t,item)).toBe(3);
  expect(told()).toEqual([...before,roomTag(item,c)].sort());
 }finally{await stop()}
},30_000);

test('a yes that rooms.list alone learns: each new message alerts once, an old one and a dismissed one not',async()=>{
 const w=await world();
 try{
  const old=await w.say(item,'@maintainers old'),off=await w.say(quiet,'@maintainers put away');
  h.db.insert('need_dismissed',{account:601,seq:off,at:Date.now()});
  w.lapse();
  const t=await refusedVisit(w);
  const mid=await w.say(item,'@maintainers mid'),ans=say(shared,'@maintainers done',{kind:'answer',reply_to:1});
  // needs.list still has the no; it runs out before rooms.list is answered.
  t.keep.add('rooms.list');
  const n=count(t,'rooms.list');
  t.refresh();
  await until('rooms.list is asked',()=>count(t,'rooms.list')>n);
  expect(maintains(t)).toEqual([]);
  grant(w,true);w.lapse();release(t);
  await until('the private room',()=>t.hub.currentState().rooms.has(item)&&maintains(t).length===1);
  await agrees(t,w);await quietly(t);
  expect(has(t).needs).toEqual([old,mid]);
  expect([unread(t,item),unread(t,quiet),unread(t,shared)]).toEqual([2,1,1]);
  expect(told()).toEqual([`need-${mid}`,roomTag(shared,ans)].sort());
  w.lapse();await reconnect(t);await agrees(t,w);
  expect(told()).toHaveLength(2);
 }finally{await stop()}
},30_000);

test('a no that rooms.list alone learns takes the room, its count and what waits there from the tab',async()=>{
 const w=await world();
 try{
  const t=await open([],{notify:true});
  await live(t);
  await w.say(item,'@maintainers one');await settled(t);
  t.keep.add('rooms.list');
  const n=count(t,'rooms.list');
  t.refresh();
  await until('rooms.list is asked',()=>count(t,'rooms.list')>n);
  grant(w,false);w.lapse();release(t);
  await agrees(t,w,4000);
  expect([maintains(t),t.hub.currentState().rooms.has(item),has(t).needs]).toEqual([[],false,[]]);
 }finally{await stop()}
},30_000);

test('the Rooms view that learns a yes before the board does: one alert for a new mention, one for a new answer, none for an old one',async()=>{
 const w=await world({fresh:true});
 try{
  await w.both('old');
  const t=await refusedVisit(w);
  const mid=await w.say(shared,'@maintainers mid'),ans=say(item,'@maintainers done',{kind:'answer',reply_to:1});
  await settled(t);
  grant(w,true);w.lapse();
  effects=true;t.hub.useAllRooms();effects=false;
  await until('the private room',()=>t.hub.currentState().rooms.has(item)&&maintains(t).length===1);
  await agrees(t,w);await quietly(t);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  expect(told()).toEqual([`need-${mid}`,roomTag(item,ans)].sort());
 }finally{await stop()}
},30_000);

test('an answer from before the yes alerts too when another message comes while the rooms are on their way',async()=>{
 const w=await world({fresh:true});
 try{
  const held=w.gh.hold(lookup),t=await open([],{notify:true});
  await live(t);
  const ans=say(item,'@maintainers done',{kind:'answer',reply_to:1});
  t.hush.add('rooms.list');
  held.release();
  await until('the rooms are answered',()=>t.hushed.length===1);
  await w.say(item,'Chatter.');await settled(t);
  release(t);
  await agrees(t,w,4000);await quietly(t);
  expect(unread(t,item)).toBe(1);
  expect(told()).toEqual([roomTag(item,ans)]);
 }finally{await stop()}
},30_000);

test('a tab that was signed out for one connection keeps what its first paint had: a yes after that alerts only the new',async()=>{
 const w=await world({fresh:true});
 try{
  await w.both('old');
  const t=await refusedVisit(w);
  const mid=await w.both('mid');
  const me=user;
  user=null;await reconnect(t);
  expect(t.hub.currentState().viewer.kind).toBe('anonymous');
  // Signed in again, GitHub's yes with that snapshot.
  user=me;grant(w,true);w.lapse();
  await reconnect(t);
  await until('the private room',()=>t.hub.currentState().rooms.has(item));
  await agrees(t,w);await quietly(t);
  expect([unread(t,shared),unread(t,item)]).toEqual([1,1]);
  expect(told()).toEqual(needTags(mid));
  // The same again, with nothing new, one of them dismissed.
  h.db.insert('need_dismissed',{account:601,seq:mid[1]!,at:Date.now()});
  user=null;await reconnect(t);
  user=me;await reconnect(t);
  await until('the private room',()=>t.hub.currentState().rooms.has(item));
  await agrees(t,w);await quietly(t);
  expect(told()).toEqual(needTags(mid));
 }finally{await stop()}
},40_000);

test('after too long a gap to replay, a lookup that fails takes no room from the tab; the next answer brings the counts, telling only the new',async()=>{
 const w=await world();
 try{
  const t=await open([],{notify:true});
  await live(t);
  const one=await w.say(item,'@maintainers one');await settled(t);
  w.lapse();w.fail();t.more=true;
  await reconnect(t);
  expect(count(t,'snapshot')).toBe(2);
  expect([maintains(t),unread(t,item)]).toEqual([[repo],1]);
  const two=await w.say(item,'@maintainers two');
  w.lapse(20_000);
  await refresh(t);
  await agrees(t,w);await quietly(t);
  expect(unread(t,item)).toBe(2);
  expect(told()).toEqual(needTags([one,two]));
 }finally{await stop()}
},30_000);
};
