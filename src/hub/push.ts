import {createCipheriv,createECDH,createPrivateKey,generateKeyPairSync,hkdfSync,randomBytes,sign,type KeyObject} from 'node:crypto';
import type {Who} from './access';
import type {Rdb} from './rdb';
import type {HubEvent,Store} from './store';
import type {LeadStatus} from '../shared/bus';

// Web Push (HUB.md, Notifications): the board's bell subscribes the browser with its push service, and the hub
// tells it what is for the person even when no board of theirs is open (a phone's home-screen app is frozen
// in the background; only a push reaches it). Each message is encrypted for that browser (RFC 8291, aes128gcm)
// and signed with the hub's own key (VAPID, RFC 8292), made once and kept in the database: no other service
// is involved but the browser's own push service, and only those of the browsers are written to.

export type PushSub={endpoint:string,keys:{p256dh:string,auth:string}};
export type Note={title:string,body:string,url:string,tag:string};

const b64u=(b:Uint8Array)=>Buffer.from(b).toString('base64url');
const unb64u=(s:string)=>Buffer.from(s,'base64url');

/** The push services of the browsers: a subscription elsewhere is refused (the hub posts only to these). */
const SERVICES=/^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|push\.services\.mozilla\.com|[a-z0-9.-]+\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com|android\.googleapis\.com)$/i;
export function pushService(endpoint:string):boolean{
 try{const u=new URL(endpoint);return u.protocol==='https:'&&!u.port&&SERVICES.test(u.hostname)}catch{return false}
}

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
 allowed?:(endpoint:string)=>boolean};
type Board={addresses(who:Who,e:{subject:string,data:Record<string,any>}):'lead'|'you'|null};

export function pushes(store:Store,board:Board,o:PushOptions){
 const {db}=store;
 const key=vapidKey(db);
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

 // A room message: each person it is for, by the board's own rules (their unread count, their "Needs you").
 store.listen((e:HubEvent)=>{
  if(e.type!=='room.message')return;
  const subs=people();
  if(!subs.size)return;
  for(const [account,login] of subs){
   let to:'lead'|'you'|null=null;
   try{to=board.addresses({kind:'person',login,account},e)}catch{continue}
   if(!to)continue;
   const d=e.data,path=`/r/${e.subject.replace(/^#/,'')}`;
   if(to==='lead')tell(account,{title:d.from?.kind==='person'?`${sender(d.from)} in your conversation with the lead`:'The lead answered you',body:clip(d.text),url:'/lead',tag:`room-${e.subject}-${e.seq}`});
   else tell(account,{title:`${sender(d.from)} ${d.kind==='approval.request'?'asks you to approve':d.kind==='question'?'asks you':'mentions you'}`,body:clip(d.text),url:path,tag:`need-${e.seq}`});
  }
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
 };
}
export type Pushes=ReturnType<typeof pushes>;
