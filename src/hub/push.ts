import {createCipheriv,createECDH,createPrivateKey,generateKeyPairSync,hkdfSync,randomBytes,sign,type KeyObject} from 'node:crypto';
import type {Access,Who} from './access';
import {readTo,type Need} from './board';
import {closedRow} from './item-events';
import {gt,le,lt,oneOf,raw,type Params,type Rdb} from './rdb';
import {CONTROL_ROOM,itemOf,itemRoom,passedMs,taskOf} from './rooms';
import type {HubEvent,Store} from './store';
import type {LeadStatus} from '../shared/bus';

// Web Push (HUB.md, Notifications): the board's bell subscribes the browser with its push service, and the hub
// tells it what is for the person even when no board of theirs is open (a phone's home-screen app is frozen
// in the background; only a push reaches it). Each message is encrypted for that browser (RFC 8291, aes128gcm)
// and signed with the hub's own key (VAPID, RFC 8292), made once and kept in the database: no other service
// is involved but the browser's own push service, and only those of the browsers are written to.
//
// What is for a person as it is written is pushed then. A question that was the lead's first (lead_until) reaches people
// later: at its deadline, a day after the lead passed it on and nobody answered, or as its closed item reopens; one the
// lead passed on while the item was closed, as it reopens. check() looks for those and pushes each once (push_told).

export type PushSub={endpoint:string,keys:{p256dh:string,auth:string}};
export type Note={title:string,body:string,url:string,tag:string};

const b64u=(b:Uint8Array)=>Buffer.from(b).toString('base64url');
const unb64u=(s:string)=>Buffer.from(s,'base64url');

/** The push services of the browsers: a subscription elsewhere is refused (the hub posts only to these). */
const SERVICES=/^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|push\.services\.mozilla\.com|[a-z0-9.-]+\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com|android\.googleapis\.com)$/i;
export function pushService(endpoint:string):boolean{
 try{const u=new URL(endpoint);return u.protocol==='https:'&&!u.port&&SERVICES.test(u.hostname)}catch{return false}
}

/** How long after a question reached people it is still pushed: past that (an upgrade, a long downtime) it is on "Needs you" only. */
export const catchUpMs=3600_000;
// How far back every question is looked at, as "Needs you" goes (board.ts); older ones only where a hold still stands. push_told is
// kept as long, and past that while its question is unanswered: it may still reach people, or be passed on.
const listedMs=30*24*3600_000;
// GitHub could not say who maintains a project: asked again this long after, while the question is still pushed.
const askAgainMs=60_000,askTimes=5;

/** The hub's VAPID key: made once, kept. The public half, raw (65 bytes, base64url), is what browsers subscribe with. */
export function vapidKey(db:Rdb):{publicKey:string,privateKey:KeyObject}{
 let row=db.get<{public:string,private:string}>('push_key',{id:1});
 if(!row){
  const {publicKey,privateKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const jwk=publicKey.export({format:'jwk'});
  row={public:b64u(Buffer.concat([Buffer.from([4]),unb64u(jwk.x!),unb64u(jwk.y!)])),private:privateKey.export({format:'der',type:'pkcs8'}).toString('base64')};
  db.insert('push_key',{id:1,...row,created_at:Date.now()});
 }
 return {publicKey:row.public,privateKey:createPrivateKey({key:Buffer.from(row.private,'base64'),format:'der',type:'pkcs8'})};
}

/** The Authorization header for a push service: a JWT for its origin, signed ES256, with the public key. */
export function vapidAuth(endpoint:string,key:{publicKey:string,privateKey:KeyObject},subject:string,now=Date.now()):string{
 const head=b64u(Buffer.from(JSON.stringify({typ:'JWT',alg:'ES256'})));
 const body=b64u(Buffer.from(JSON.stringify({aud:new URL(endpoint).origin,exp:Math.floor(now/1000)+12*3600,sub:subject})));
 const sig=sign('sha256',Buffer.from(`${head}.${body}`),{key:key.privateKey,dsaEncoding:'ieee-p1363'});
 return `vapid t=${head}.${body}.${b64u(sig)}, k=${key.publicKey}`;
}

/** A message encrypted for one browser (RFC 8291): one aes128gcm record, the hub's one-time key in its header. */
export function encrypt(payload:Uint8Array,keys:{p256dh:string,auth:string}):Buffer{
 const ua=unb64u(keys.p256dh),secret=unb64u(keys.auth);
 const ecdh=createECDH('prime256v1');ecdh.generateKeys();
 const as=ecdh.getPublicKey(),shared=ecdh.computeSecret(ua);
 const ikm=Buffer.from(hkdfSync('sha256',shared,secret,Buffer.concat([Buffer.from('WebPush: info\0'),ua,as]),32));
 const salt=randomBytes(16);
 const cek=Buffer.from(hkdfSync('sha256',ikm,salt,Buffer.from('Content-Encoding: aes128gcm\0'),16));
 const nonce=Buffer.from(hkdfSync('sha256',ikm,salt,Buffer.from('Content-Encoding: nonce\0'),12));
 const c=createCipheriv('aes-128-gcm',cek,nonce);
 const sealed=Buffer.concat([c.update(Buffer.concat([Buffer.from(payload),Buffer.from([2])])),c.final(),c.getAuthTag()]);
 const head=Buffer.alloc(21);salt.copy(head,0);head.writeUInt32BE(4096,16);head.writeUInt8(as.length,20);
 return Buffer.concat([head,as,sealed]);
}

export type PushOptions={origin:string,fetch?:typeof fetch,log?:(l:Record<string,unknown>)=>void,
 /** Whether the hub may post to a subscription's endpoint: the browsers' push services (tests name their own). */
 allowed?:(endpoint:string)=>boolean,access:Pick<Access,'operator'|'prepare'|'unsure'|'unsettled'|'otherAccount'>};
type Board={addresses(who:Who,e:{subject:string,data:Record<string,any>}):'lead'|'you'|null,needs(who:Who):Need[]};

export function pushes(store:Store,board:Board,o:PushOptions){
 const {db}=store,{access}=o;
 const key=vapidKey(db);
 const toldFrom=db.get<{told_from:number|null}>('push_key',{id:1},{cols:['told_from']})!.told_from??store.head();
 store.write(()=>{db.update('push_key',{id:1,told_from:null},{told_from:toldFrom})});
 const allowed=o.allowed??pushService;
 const post=o.fetch??fetch;
 const log=o.log??(()=>{});

 async function deliver(sub:{endpoint:string,p256dh:string,auth:string},note:Note){
  try{
   const r=await post(sub.endpoint,{method:'POST',body:encrypt(Buffer.from(JSON.stringify(note)),sub),signal:AbortSignal.timeout(10_000),
    headers:{Authorization:vapidAuth(sub.endpoint,key,o.origin),'Content-Encoding':'aes128gcm','Content-Type':'application/octet-stream',TTL:'86400',Urgency:'high',Topic:note.tag.replace(/[^A-Za-z0-9_-]/g,'_').slice(0,32)}});
   // Gone: the browser unsubscribed, or the person took the app away.
   if(r.status===404||r.status===410){store.write(()=>{db.delete('push_sub',{endpoint:sub.endpoint})});return}
   if(r.ok)store.write(()=>{db.update('push_sub',{endpoint:sub.endpoint},{sent_at:store.now()})});
   else log({level:'warn',job:'push',status:r.status,service:new URL(sub.endpoint).hostname,said:(await r.text().catch(()=>'')).slice(0,200)});
  }catch(e){log({level:'warn',job:'push',service:new URL(sub.endpoint).hostname,error:String((e as Error)?.message??e).slice(0,200)})}
 }
 /** Tells one person's browsers. */
 function tell(account:number,note:Note){
  for(const s of db.find<{endpoint:string,p256dh:string,auth:string}>('push_sub',{account},{cols:['endpoint','p256dh','auth']}))void deliver(s,note);
 }
 const people=()=>{
  const m=new Map<number,string>();
  for(const s of db.find<{account:number,login:string}>('push_sub',{},{cols:['account','login']}))m.set(s.account,s.login);
  return m;
 };
 const sender=(f:Record<string,unknown>|undefined)=>!f?'Someone':f.kind==='person'?`@${f.login}`:f.kind==='agent'?`An agent${f.task?` on task ${f.task}`:''}`:f.name==='hub'?'The hub':'The lead';
 const clip=(t:unknown,n=180)=>{const s=String(t??'').replace(/\s+/g,' ').trim();return s.length>n?s.slice(0,n-1)+'…':s};

 const asks=(room:string,from:Record<string,unknown>|undefined,kind:string)=>`${sender(from)} ${kind==='approval.request'||kind==='approval'?'asks you to approve':kind==='question'?'asks you':room===CONTROL_ROOM?'answered you':'mentions you'}`;
 const need=(m:{seq:number,room:string,from:Record<string,unknown>|undefined,kind:string,text:unknown}):Note=>
  ({title:asks(m.room,m.from,m.kind),body:clip(m.text),url:`/r/${m.room.replace(/^#/,'')}`,tag:`need-${m.seq}`});
 const wasTold=(account:number,seqs:number[])=>db.exists('push_told',{account,seq:oneOf(seqs)});
 function repoOf(room:string):string|null{
  const item=itemOf(room),t=taskOf(room);
  return item?item.repo:t!==null?db.get<{repo:string}>('task',{id:t},{cols:['repo']})?.repo??null:/^#([^/]+\/[^/]+)$/.exec(room)?.[1]??null;
 }
 // What GitHub said of the person's login is about another account: nothing that was the lead's first goes to them.
 const notTheirs=(who:Who,room:string)=>{const repo=repoOf(room);return repo!==null&&access.otherAccount(who,repo)};
 const answeredOf=(seqs:number[])=>new Set(seqs.length?db.find<{reply_to:number}>('message',{reply_to:oneOf(seqs),kind:'answer',undecided:0},{cols:['reply_to']}).map(m=>m.reply_to):[]);
 // Before anything is sent: a crash in between loses that push, and never repeats one.
 const record=(account:number,seq:number)=>store.write(()=>{
  const at=store.now();
  db.upsert('push_told',{account,seq,at},old=>old);
  const old=[...new Set(db.find<{seq:number}>('push_told',{at:lt(at-listedMs)},{cols:['seq']}).map(r=>r.seq))];
  if(!old.length)return;
  // One passed on is over with the question it came from.
  const from=new Map(db.find<{seq:number,passes:number|null}>('message',{seq:oneOf(old)},{cols:['seq','passes']}).map(m=>[m.seq,m.passes??m.seq]));
  const answered=answeredOf([...old,...from.values()]),over=old.filter(q=>answered.has(q)||answered.has(from.get(q)??q));
  if(over.length)db.delete('push_told',{seq:oneOf(over),at:lt(at-listedMs)});
 });

 // A room message: each person it is for, by the board's own rules (their unread count, their "Needs you").
 store.listen((e:HubEvent)=>{
  if(e.type!=='room.message')return;
  const subs=people();
  for(const [account,login] of subs){
   let to:'lead'|'you'|null=null;
   try{to=board.addresses({kind:'person',login,account},e)}catch{continue}
   if(!to){askFirst({kind:'person',login,account},e);continue}
   const d=e.data;
   if(to==='lead'){tell(account,{title:d.from?.kind==='person'?`${sender(d.from)} in your conversation with the lead`:'The lead answered you',body:clip(d.text),url:'/lead',tag:`room-${e.subject}-${e.seq}`});continue}
   // One the lead passed on: not to whoever was told of the question it came from.
   if(typeof d.passes==='number'){
    if(wasTold(account,[d.passes])||notTheirs({kind:'person',login,account},e.subject))continue;
    record(account,e.seq);
   }
   tell(account,need({seq:e.seq,room:e.subject,from:d.from,kind:d.kind,text:d.text}));
  }
 });

 // A message that names the maintainers, or this person in a private room, when GitHub's word about them has run out: their board is
 // closed, so nothing else asks again (#280). GitHub is asked first, and what it says decides. One the lead has first, or passed on, is check()'s.
 const waits=new Set<ReturnType<typeof setTimeout>>();
 function askFirst(who:Who&{kind:'person',account:number},e:HubEvent,times=1){
  const d=e.data,me=who.login.toLowerCase(),repo=repoOf(e.subject);
  if(!repo||typeof d.lead_until==='number'||typeof d.passes==='number'||times===1&&!access.unsettled(who,repo)&&!access.unsure(who,repo))return;
  if(d.from?.kind==='person'&&String(d.from.login??'').toLowerCase()===me)return;
  if(d.kind!=='approval.request'&&!(Array.isArray(d.mentions)&&d.mentions.some((x:unknown)=>[me,'maintainers'].includes(String(x).toLowerCase()))))return;
  void access.prepare(who,[repo]).then(()=>{
   // Meanwhile the hub stopped, they turned notifications off or took another name, read it, or it was answered.
   if(stopped||people().get(who.account)!==who.login||(readTo(db,who.account,[e.subject]).get(e.subject)??0)>=e.seq||answeredOf([e.seq]).size)return;
   if(access.unsure(who,repo)){
    if(times>=askTimes)return;
    const timer=setTimeout(()=>{waits.delete(timer);askFirst(who,e,times+1)},askAgainMs);
    waits.add(timer);(timer as {unref?:()=>void}).unref?.();
    return;
   }
   if(notTheirs(who,e.subject)||board.addresses(who,e)!=='you')return;
   tell(who.account,need({seq:e.seq,room:e.subject,from:d.from,kind:d.kind,text:d.text}));
  }).catch(failed);
 }

 type Asked={seq:number,room:string,ts:number,lead_until:number|null,passes:number|null,about:string|null,mentions:string};
 const askedCols=['seq','room','ts','lead_until','passes','about','mentions'];
 const leadFirst=()=>raw('(or (not (nil? lead_until)) (not (nil? passes)))');
 // What the item's events say of its state; not item.checks, which repeat the state kept.
 const stateEvents=['item.opened','item.updated','item.closed','item.commented','item.reviewed'];
 const itemKey=(room:string)=>{const i=itemOf(room);return i?`${i.repo}#${i.number}`.toLowerCase():''};
 type Said={seq:number,ts:number,closed:boolean};
 // What the events of these items (itemKey) say of their state, oldest first. The log is long: however many the items, it is
 // read once. The data is JSON as the store writes it, where these quotes are only the item's own state (in a text they are escaped).
 function statesOf(items:string[],where='(> seq 0)',params:Params={}):Map<string,Said[]>{
  const out=new Map<string,Said[]>();
  if(items.length)for(const e of db.all<{seq:number,ts:number,item:string,closed:number}>(`(select {from: (select {from: $event where: (and (in type @types) ${where}) seq: seq ts: ts subject: subject data: data})
   where: (in (lower subject) @items) seq: seq ts: ts item: (lower subject) closed: (like data @closed)})`,{...params,types:stateEvents,items,closed:'*"state":"closed"*'}).sort((x,y)=>x.seq-y.seq)){
   const l=out.get(e.item),said={seq:e.seq,ts:e.ts,closed:!!e.closed};
   if(l)l.push(said);else out.set(e.item,[said]);
  }
  return out;
 }
 // Those of these items reopened at most catchUpMs ago, by GitHub's word or a comment that showed them open, with all said of their state.
 function reopened(items:string[],t:number):Map<string,Said[]>{
  const since=t-catchUpMs-1,recent=statesOf(items,'(> ts @since)',{since});
  const open=[...recent].filter(([,l])=>l.some(s=>!s.closed)).map(([i])=>i);
  if(!open.length)return new Map();
  const last=db.all<{seq:number}>(`(select {from: (select {from: $event where: (and (in type @types) (<= ts @since)) seq: seq subject: subject})
   where: (in (lower subject) @open) by: {item: (lower subject)} seq: (max seq)})`,{types:stateEvents,since,open}).map(r=>r.seq);
  const before=last.length?statesOf(open,'(in seq @last)',{last}):new Map<string,Said[]>();
  return statesOf(open.filter(i=>[...before.get(i)??[],...recent.get(i)!].some((s,n,l)=>!s.closed&&l[n-1]?.closed)));
 }
 // When a question due at a time reached people: then, or as its item, closed at that time, was first open again.
 function reached(said:Said[],m:Asked,at:number):number{
  const then=said.findLast(s=>m.lead_until===null?s.seq<m.seq:s.ts<=at);
  return then?.closed?Math.max(at,said.find(s=>s.seq>then.seq&&!s.closed)?.ts??at):at;
 }
 // Those of these rooms whose item is known closed.
 function closedRooms(rooms:string[]):Set<string>{
  const numbers=[...new Set(rooms.flatMap(r=>itemOf(r)?.number??[]))];
  return new Set(numbers.length?db.find<{repo:string,number:number,state:string,meta_state:string|null}>('item',{number:oneOf(numbers),state:'closed'},{cols:['repo','number','state','meta_state']})
   .filter(closedRow).map(i=>itemRoom(i.repo,i.number)):[]);
 }
 // The unanswered questions that reached people within catchUpMs (due), every one the lead passed on (copies), those of them an older
 // hub told nobody of (untold), and when the next question reaches people.
 type Look={due:Asked[],copies:Asked[],untold:Set<number>,next:number};
 function look(t:number):Look{
  const held=db.find<{repo:string,number:number}>('pr_hold',{},{cols:['repo','number']}).map(h=>itemRoom(h.repo,h.number));
  const all=[...held.length?db.find<Asked>('message',{ts:le(t-listedMs),room:oneOf(held),...leadFirst()},{order:'seq',cols:askedCols}):[],
   ...db.find<Asked>('message',{ts:gt(t-listedMs),...leadFirst()},{order:'seq',cols:askedCols})];
  const copies=all.filter(m=>m.passes!==null),passedAt=new Map<number,number>();
  for(const m of copies)passedAt.set(m.passes!,Math.max(passedAt.get(m.passes!)??0,m.ts));
  const answered=answeredOf(all.map(m=>m.seq));
  let next=Infinity,out:{m:Asked,at:number}[]=[];
  for(const m of all){
   if(answered.has(m.seq))continue;
   const passed=passedAt.get(m.seq);
   const at=m.lead_until===null?m.ts:Math.max(m.lead_until,passed===undefined?0:passed+passedMs);
   if(at>t)next=Math.min(next,at);else out.push({m,at});
  }
  const closed=closedRooms(out.map(o=>o.m.room));
  out=out.filter(o=>!closed.has(o.m.room));
  // Older ones reached people lately only where their item was reopened since.
  const old=(o:{at:number})=>t-o.at>catchUpMs;
  const again=reopened([...new Set(out.filter(old).map(o=>itemKey(o.m.room)))].filter(Boolean),t);
  const due=out.filter(o=>{const said=old(o)?again.get(itemKey(o.m.room)):undefined;return !old({at:said?reached(said,o.m,o.at):o.at})}).map(o=>o.m);
  return {due,copies,untold:keptBack(due,copies),next};
 }
 // What an older hub pushed left no record: one passed on then counts as told, unless it was about a hold on an item closed at the time.
 function keptBack(due:Asked[],copies:Asked[]):Set<number>{
  const of=new Set(due.flatMap(m=>[m.seq,m.passes??m.seq])),then=copies.filter(c=>c.seq<=toldFrom&&of.has(c.passes!)&&itemKey(c.room));
  if(!then.length)return new Set();
  const holds=new Set(db.find<{seq:number}>('message',{seq:oneOf(then.map(c=>c.passes!)),about:'hold'},{cols:['seq']}).map(m=>m.seq));
  const about=then.filter(c=>holds.has(c.passes!)),said=statesOf([...new Set(about.map(c=>itemKey(c.room)))]);
  return new Set(about.filter(c=>said.get(itemKey(c.room))?.findLast(s=>s.seq<c.seq)?.closed).map(c=>c.seq));
 }
 // Whether a person was told of a question already: of it, of the one it was passed on from, or of one it was passed on as.
 function told(who:Who&{kind:'person',account:number},m:Asked,{copies,untold}:Look):boolean{
  const on=m.passes!==null?[m]:copies.filter(c=>c.passes===m.seq);
  if(wasTold(who.account,[m.seq,...m.passes!==null?[m.passes]:on.map(c=>c.seq)]))return true;
  return on.some(c=>c.seq<=toldFrom&&!untold.has(c.seq)
   &&board.addresses(who,{subject:c.room,data:{from:{kind:'brain'},kind:'question',mentions:c.mentions.trim().split(' '),passes:c.passes,about:c.about}})==='you');
 }

 // One timer: for the next question to reach people, or to ask GitHub again. Early (its clock is not the hub's), it is set again.
 let timer:ReturnType<typeof setTimeout>|undefined,askAt=Infinity,stopped=false;
 function arm(t:number,next:number){
  clearTimeout(timer);
  const at=Math.min(next,askAt);
  if(stopped||at===Infinity)return;
  timer=setTimeout(check,Math.min(Math.max(1,at-t),2**31-1));
  (timer as {unref?:()=>void}).unref?.();
 }
 const failed=(e:unknown)=>log({level:'error',job:'push',error:String((e as Error)?.message??e).slice(0,200)});
 // Pushes what reached people and they were not told of. Checks may overlap while GitHub is asked: what is due, listed, unread and
 // untold is read again after that, and recorded and sent with nothing in between.
 function check(){
  if(stopped)return;
  try{
   const t=store.now();
   if(askAt<=t)askAt=Infinity;
   const now=look(t),{due,next}=now;
   arm(t,next);
   if(!due.length)return;
   for(const [account,login] of people()){
    const who={kind:'person' as const,login,account},me=login.toLowerCase();
    // Only who a question may be for: GitHub is asked about no one else.
    const mine=due.filter(m=>{
     const to=m.mentions.trim().split(' ');
     return (to.includes(me)||to.includes('maintainers')||to.includes('operators')&&access.operator(who))&&!told(who,m,now);
    });
    if(!mine.length)continue;
    const repos=[...new Set(mine.flatMap(m=>repoOf(m.room)??[]))];
    void access.prepare(who,repos).then(()=>reach(who,repos)).catch(failed);
   }
  }catch(e){failed(e)}
 }
 function reach(who:Who&{kind:'person',account:number},repos:string[]){
  // The hub stopped, or the person turned notifications off, meanwhile.
  if(stopped||!db.exists('push_sub',{account:who.account}))return;
  const t=store.now(),now=look(t),{due,next}=now;
  if(due.length&&repos.some(r=>access.unsure(who,r))){askAt=Math.min(askAt,t+askAgainMs);arm(t,next)}
  if(!due.length)return;
  // Put aside for later (back): theirs to come back to, not news.
  const listed=new Map(board.needs(who).filter(n=>n.back===undefined).map(n=>[n.request,n]));
  const seen=readTo(db,who.account,[...new Set(due.map(m=>m.room))]);
  // As the lead worded it (the newest, if more than once) before as it was asked, where several are there now: one push.
  for(const m of [...due.filter(m=>m.passes!==null).reverse(),...due.filter(m=>m.passes===null)]){
   const n=listed.get(m.seq);
   if(!n||notTheirs(who,m.room)||(seen.get(m.room)??0)>=m.seq||told(who,m,now))continue;
   for(const q of m.passes===null?[m]:due.filter(d=>d.passes===m.passes))record(who.account,q.seq);
   tell(who.account,need({seq:m.seq,room:n.room,from:n.from,kind:n.kind,text:n.text}));
  }
 }
 const offLate=store.listen(e=>{
  if(e.type==='room.message'){if(typeof e.data.lead_until==='number'||typeof e.data.passes==='number')check();return}
  if(!['item.opened','item.updated','item.commented','item.reviewed'].includes(e.type)||e.data.state==='closed')return;
  if(db.exists('message',{room:itemRoom(e.data.repo,e.data.number),...leadFirst()}))check();
 });

 return {
  /** The key browsers subscribe with (applicationServerKey). */
  key:()=>key.publicKey,
  subscribe(who:Who,sub:PushSub){
   if(who.kind!=='person'||who.account===null)throw new Error('Sign in to get notifications');
   if(!allowed(sub.endpoint))throw new Error('Not a browser push service');
   if(unb64u(sub.keys.p256dh).length!==65||unb64u(sub.keys.auth).length!==16)throw new Error('Not a push subscription');
   store.write(()=>{db.upsert('push_sub',{endpoint:sub.endpoint,account:who.account!,login:who.login,p256dh:sub.keys.p256dh,auth:sub.keys.auth,created_at:store.now(),sent_at:null},(_old,row)=>row)});
   // A browser subscribed elsewhere before: at most 20 of a person's, the oldest go.
   const mine=db.find<{endpoint:string}>('push_sub',{account:who.account!},{order:[['created_at','desc']],cols:['endpoint']});
   if(mine.length>20)store.write(()=>{for(const m of mine.slice(20))db.delete('push_sub',{endpoint:m.endpoint})});
   // What reached them within the hour, before anything else has the hub look.
   check();
  },
  unsubscribe(who:Who,endpoint:string){
   if(who.kind!=='person'||who.account===null)return;
   store.write(()=>{db.delete('push_sub',{endpoint,account:who.account!})});
  },
  /** The lead's model stopped answering (lead.status): every person with notifications hears it, once. */
  leadDown(st:LeadStatus){
   const next=typeof st.retry_at==='number'&&st.retry_at>Date.now()?` Next try in ${Math.max(1,Math.round((st.retry_at-Date.now())/60_000))} min.`:'';
   for(const account of people().keys())tell(account,{title:'The lead cannot answer now',body:`${st.reason??'Its model does not answer'}.${next}`,url:'/lead',tag:`lead-down-${st.since??Date.now()}`});
  },
  /** Pushes what reached people since the last look, and sets the timer for what comes next: as the hub starts, then by itself. */
  check,
  /** Ends the looking; what is for a person as it is written is still pushed. */
  stop(){stopped=true;clearTimeout(timer);for(const w of waits)clearTimeout(w);waits.clear();offLate()},
 };
}
export type Pushes=ReturnType<typeof pushes>;
