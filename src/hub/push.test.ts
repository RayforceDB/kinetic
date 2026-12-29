import {expect,jest,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createDecipheriv,createECDH,createPublicKey,hkdfSync,randomBytes,verify} from 'node:crypto';
import {codes} from '../shared/bus';
import {pushService} from './push';
import {Rdb} from './rdb';
import {seed} from './seed';
import {TABLES} from './tables';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// Web Push (push.ts): a browser as the test, with its own keys; what the hub posts is decrypted as a browser does (RFC 8291).
function browser(){
 const ecdh=createECDH('prime256v1');ecdh.generateKeys();
 const auth=randomBytes(16);
 return {
  keys:{p256dh:ecdh.getPublicKey().toString('base64url'),auth:auth.toString('base64url')},
  read(body:Buffer){
   const salt=body.subarray(0,16),idlen=body.readUInt8(20),as=body.subarray(21,21+idlen),sealed=body.subarray(21+idlen);
   const shared=ecdh.computeSecret(as),ua=ecdh.getPublicKey();
   const ikm=Buffer.from(hkdfSync('sha256',shared,auth,Buffer.concat([Buffer.from('WebPush: info\0'),ua,as]),32));
   const cek=Buffer.from(hkdfSync('sha256',ikm,salt,Buffer.from('Content-Encoding: aes128gcm\0'),16));
   const nonce=Buffer.from(hkdfSync('sha256',ikm,salt,Buffer.from('Content-Encoding: nonce\0'),12));
   const d=createDecipheriv('aes-128-gcm',cek,nonce);d.setAuthTag(sealed.subarray(-16));
   const plain=Buffer.concat([d.update(sealed.subarray(0,-16)),d.final()]);
   expect(plain.at(-1)).toBe(2);
   return JSON.parse(plain.subarray(0,-1).toString());
  },
 };
}
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}}

test('only the browsers\' push services, over https',()=>{
 expect(pushService('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
 expect(pushService('https://web.push.apple.com/QH')).toBe(true);
 expect(pushService('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(true);
 expect(pushService('http://fcm.googleapis.com/x')).toBe(false);
 expect(pushService('https://127.0.0.1/x')).toBe(false);
 expect(pushService('https://evil.example/fcm.googleapis.com')).toBe(false);
});

test('a person\'s browser subscribes; the lead\'s reply, a mention and the lead\'s model failing reach it encrypted and signed; a gone one is dropped',async()=>{
 const sent:{url:string,headers:Headers,body:Buffer}[]=[];
 let gone=false;
 const fake=(async(url:string,init:RequestInit)=>{
  sent.push({url,headers:new Headers(init.headers),body:Buffer.from(init.body as Uint8Array)});
  return new Response(null,{status:gone?410:201});
 }) as unknown as typeof fetch;
 const h=await startHub({operators:['ann'],push:{fetch:fake,allowed:u=>u.startsWith('https://push.test/')}});
 try{
  const ann=await h.board(h.signIn('ann',11));
  const anon=await h.connect();
  await expect(anon.request('push.key',{})).rejects.toMatchObject({code:codes.denied});
  const {key}=await ann.request('push.key',{});
  expect(Buffer.from(key,'base64url')).toHaveLength(65);
  const b=browser();
  await expect(ann.request('push.subscribe',{endpoint:'https://elsewhere.test/1',keys:b.keys})).rejects.toThrow('Not a browser push service');
  expect(await ann.request('push.subscribe',{endpoint:'https://push.test/ann-phone',keys:b.keys})).toEqual({ok:true});
  // The lead answers in ann's conversation with it.
  await ann.request('room.post',{room:'#lead/ann',text:'What stands now?'});
  expect(sent).toEqual([]);
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  await h.tool(lead,'room_post',{room:'#lead/ann',text:'Two fixes are in review.'});
  await until(()=>sent.length===1);
  expect(sent[0]!.url).toBe('https://push.test/ann-phone');
  expect(sent[0]!.headers.get('content-encoding')).toBe('aes128gcm');
  const note=b.read(sent[0]!.body);
  expect(note).toMatchObject({title:'The lead answered you',body:'Two fixes are in review.',url:'/lead',tag:expect.stringMatching(/^room-#lead\/ann-\d+$/)});
  // Signed with the hub's key (VAPID): the JWT is for the push service's origin, and verifies with the key the browser subscribed with.
  const m=/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(sent[0]!.headers.get('authorization')!)!;
  expect(m[4]).toBe(key);
  expect(JSON.parse(Buffer.from(m[2]!,'base64url').toString())).toMatchObject({aud:'https://push.test',sub:h.origin});
  const raw=Buffer.from(key,'base64url');
  const pub=createPublicKey({key:{kty:'EC',crv:'P-256',x:raw.subarray(1,33).toString('base64url'),y:raw.subarray(33).toString('base64url')},format:'jwk'});
  expect(verify('sha256',Buffer.from(`${m[1]}.${m[2]}`),{key:pub,dsaEncoding:'ieee-p1363'},Buffer.from(m[3]!,'base64url'))).toBe(true);
  // A person's mention of @operators elsewhere; a note of the lead mentioning ann is information, not for her.
  const bob=await h.board(h.signIn('bob',12));
  await bob.request('room.post',{room:'#lobby',text:'@operators can someone look at the queue?'});
  await until(()=>sent.length===2);
  expect(b.read(sent[1]!.body)).toMatchObject({title:'@bob mentions you',url:'/r/lobby',tag:expect.stringMatching(/^need-\d+$/)});
  await h.tool(lead,'room_post',{room:'#lobby',text:'fyi @ann the queue moves.'});
  await Bun.sleep(50);
  expect(sent).toHaveLength(2);
  // The lead's model stops answering: told once.
  const kit=await h.connect(lead);
  await kit.request('subscribe',{topics:['rooms']});
  await kit.request('lead.status',{state:'unavailable',reason:'a usage or rate limit of its model',since:5});
  await kit.request('lead.status',{state:'unavailable',reason:'a usage or rate limit of its model',since:5});
  await until(()=>sent.length===3);
  expect(b.read(sent[2]!.body)).toMatchObject({title:'The lead cannot answer now',url:'/lead',tag:'lead-down-5'});
  await Bun.sleep(50);
  expect(sent).toHaveLength(3);
  // The browser is gone (410): its subscription goes.
  gone=true;
  await h.tool(lead,'room_post',{room:'#lead/ann',text:'Still there?'});
  await until(()=>h.db.count('push_sub')===0);
  // Unsubscribing takes only one's own.
  await ann.request('push.subscribe',{endpoint:'https://push.test/ann-phone',keys:b.keys});
  await bob.request('push.unsubscribe',{endpoint:'https://push.test/ann-phone'});
  expect(h.db.count('push_sub')).toBe(1);
  await ann.request('push.unsubscribe',{endpoint:'https://push.test/ann-phone'});
  expect(h.db.count('push_sub')).toBe(0);
 }finally{await h.stop()}
});

// A question that is the lead's first and reaches people later (#278). The hub's clock moves only by pass; nothing is sent but to
// the sink, which keeps who was told (the browser) of which question (the Topic). The hub's timer waits for real minutes, so a
// test looks by check() unless it says otherwise.
const repo='octo/project',room='#octo/project/6',roomOf=(n:number)=>`#${repo}/${n}`,MIN=60_000,HOUR=60*MIN,DAY=24*HOUR,leadMs=30*MIN;
const permission=(login:string)=>`GET /repos/${repo}/collaborators/${login}/permission`;
const ids:Record<string,number>={boss:5,mia:31,max:32,zed:33};
async function late(o:{db?:Rdb}={}){
 const gh=fakeGitHub(),sent:string[]=[],logged:Record<string,unknown>[]=[],user={id:42,login:'erin'};
 let clock=Date.now(),at=1000,answer=()=>Promise.resolve(new Response(null,{status:201}));
 gh.addRepo(9,{id:100,full_name:repo,files:{'a.ts':'a\n'}});
 // An issue, and pull requests to hold: a hold is one entry on "Needs you", so what is told apart is on items of its own.
 const items=gh.items.get(repo)!;
 items.push({number:6,title:'Crash',labels:[],user},...[7,8,9,10].map(n=>({number:n,title:`Fix ${n}`,labels:[],user,pr:{head:String(n).padStart(40,'0'),headRef:`fix-${n}`,mergeableState:'clean'}})));
 for(const m of ['mia','max'])gh.permissions.set(`${repo} ${m}`,'write');
 for(const [login,id] of Object.entries(ids))gh.accounts.set(login,id);
 const db=o.db??new Rdb();
 const fetch=((url:string,init:RequestInit)=>{sent.push(`${url.slice('https://push.test/'.length)} ${new Headers(init.headers).get('topic')!.replace('need-','')}`);return answer()}) as unknown as typeof globalThis.fetch;
 const start=()=>startHub({db,fake:gh,operators:['boss'],now:()=>clock,log:l=>{logged.push(l)},idle:{delayMs:60_000,leadWaitMs:leadMs},push:{fetch,allowed:()=>true},nudges:{holdMs:MIN,everyMs:DAY}});
 let h=await start(),stopped=false;
 await h.hub.start();
 const token=createToken(db,'morsel',Date.now(),'lead');
 const listen=async()=>{await (await h.connect(token)).request('subscribe',{topics:['rooms']})};
 await listen();
 await give(h,repo,6,'fix');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 const agent=await c.next('task.assign');
 const w={gh,db,sent,logged,token,task:String(agent.task),
  hub:()=>h,
  // A session signed in now, by the hub's clock.
  board(login:string){const s=h.signIn(login,ids[login]!);db.update('web_session',{login},{expires_at:clock+HOUR});return h.board(s)},
  // Browsers of a person, subscribed from a board that is closed again.
  async subscribe(login:string,...names:string[]){
   const b=await w.board(login);
   for(const n of names.length?names:[login])await b.request('push.subscribe',{endpoint:`https://push.test/${n}`,keys:browser().keys});
   await b.close();
  },
  ask:async(who='maintainers')=>(await h.tool(agent.mcp.token,'room_ask',{room,question:'Is depth 10 acceptable?',who,wait_seconds:0})).question as number,
  passOn:async(q:number,who='mia',n=6)=>(await h.tool(token,'ask',{who,text:'Depth 10: I recommend yes.',room:roomOf(n),passes:q})).question as number,
  // The lead holds a pull request; a minute later the hub asks whether it still waits: that question.
  async hold(n:number){
   await h.tool(token,'pr_hold',{repo,number:n,why:'Waiting for the benchmark.'});
   clock+=MIN;h.hub.nudges.holds();
   const q=db.get<{seq:number,ts:number}>('message',{room:roomOf(n),about:'hold'},{order:[['seq','desc']],cols:['seq','ts']})!;
   expect(db.get<{at:number}>('pr_hold',{repo,number:n})!.at).toBe(q.ts-MIN);
   return q.seq;
  },
  pass:(ms:number)=>{clock+=ms},
  // Looks, and waits for what GitHub is asked.
  async check(){h.hub.push.check();await Bun.sleep(30)},
  async at(ms:number){w.pass(ms);await w.check()},
  sends:(f:()=>Promise<Response>)=>{answer=f},
  needs:async(login:string)=>{const b=await w.board(login);await b.request('snapshot');const n=(await b.request('needs.list')).needs.map((x:any)=>x.request);await b.close();return n as number[]},
  read:async(login:string,seq:number)=>{const b=await w.board(login);await b.request('room.seen',{room,seq});await b.close()},
  async say(action:'closed'|'reopened',n=6){
   const p=gh.payload(action,repo,n,{sender:user}) as any,state=action==='closed'?'closed':'open';
   items.find(i=>i.number===n)!.state=state;
   Object.assign(p.pull_request??p.issue,{state,updated_at:new Date(1000*++at).toISOString()});
   expect((await h.webhook(p.pull_request?'pull_request':'issues',p)).status).toBe(200);
   await Bun.sleep(30);
  },
  async restart(down=0){await h.stop();clock+=down;h=await start();await h.hub.start();await Bun.sleep(30)},
  async stop(){if(!stopped){stopped=true;await h.stop()}},
 };
 return w;
}
const cursors=(h:StartedHub)=>h.db.find('room_read',{},{order:[['account','asc'],['room','asc']]});

test('a question the lead leaves unanswered is pushed at its deadline, once to each browser of whoever has it on "Needs you" unread',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss','boss-phone','boss-desk');
  for(const l of ['mia','max','zed'])await w.subscribe(l);
  const q=await w.ask();
  // Read by max while it was the lead's; mia has no board open, and what GitHub said of her is long out of date.
  await w.read('max',q);
  const before=cursors(w.hub());
  await w.at(leadMs-1);
  expect(w.sent).toEqual([]);
  w.gh.calls.length=0;
  await w.at(1);
  expect(w.sent.sort()).toEqual([`boss-desk ${q}`,`boss-phone ${q}`,`mia ${q}`]);
  expect(w.gh.calls).toContain(permission('mia'));
  expect(cursors(w.hub())).toEqual(before);
  await w.at(MIN);
  await w.at(HOUR);
  expect(w.sent).toHaveLength(3);
  for(const l of ['boss','mia','max'])expect(await w.needs(l)).toEqual([q]);
  expect(await w.needs('zed')).toEqual([]);
 }finally{await w.stop()}
});

test('the hub\'s own timer pushes at the deadline, by itself; stopped, it does not',async()=>{
 for(const stop of [false,true]){
  const w=await late();
  try{
   await w.subscribe('boss');
   // Only the timers set from here on are fake: the hub's clock moves with them.
   jest.useFakeTimers({now:Date.now()});
   const q=(w.hub().hub.rooms.post({kind:'agent',login:'alice',account:7,task:Number(w.task),attempt:1,key:'a:1'},room,'Is depth 10 acceptable?',{kind:'question',mentions:['maintainers']})).seq;
   const step=async(ms:number)=>{w.pass(ms);jest.advanceTimersByTime(ms);for(let i=0;i<20;i++)await Promise.resolve()};
   await step(leadMs-1);
   expect(w.sent).toEqual([]);
   if(stop)w.hub().hub.push.stop();
   await step(1);
   expect(w.sent).toEqual(stop?[]:[`boss ${q}`]);
   await step(2*DAY);
   expect(w.sent).toHaveLength(stop?0:1);
  }finally{jest.useRealTimers();await w.stop()}
 }
});

test('a timer that fires before the hub\'s clock is there is set again',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss');
  const q=await w.ask();
  w.pass(leadMs-40);
  await w.check();
  await Bun.sleep(120);   // the timer fired by now, and the hub's clock stands still
  expect(w.sent).toEqual([]);
  w.pass(40);
  await until(()=>w.sent.length===1);
  expect(w.sent).toEqual([`boss ${q}`]);
 }finally{await w.stop()}
});

for(const [what,end] of [
 ['answered',async(w,q)=>{await w.hub().tool(w.token,'room_post',{room,text:'Yes.',reply_to:q})}],
 ['read',async(w,q)=>{await w.read('boss',q)}],
 ['its task ended and other work goes on',async w=>{
  await w.hub().tool(w.token,'task_cancel',{id:w.task,reason:'Not needed.'});
  await w.hub().tool(w.token,'item_give',{repo,number:6,role:'fix',why:'Another way.',trivial:true});
 }],
] as [string,(w:Awaited<ReturnType<typeof late>>,q:number)=>Promise<unknown>][])
 test(`a question that is over by its deadline is not pushed: ${what}`,async()=>{
  const w=await late();
  try{
   await w.subscribe('boss');
   const q=await w.ask();
   await end(w,q);
   await w.at(leadMs);
   await w.restart(MIN);
   expect(w.sent).toEqual([]);
  }finally{await w.stop()}
 });

test('a question dismissed, or put aside for later, before it was pushed is not pushed',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss');
  const gone=await w.ask(),aside=await w.ask();
  w.pass(leadMs);
  const b=await w.board('boss');
  await b.request('needs.dismiss',{seq:gone});
  await b.request('needs.dismiss',{seq:aside,later:true});
  await w.check();
  await w.at(DAY);
  expect(await w.needs('boss')).toEqual([aside]);
  expect(w.sent).toEqual([]);
 }finally{await w.stop()}
});

test('a question passed on is pushed as the lead words it; unanswered for a day, the original goes only to who was not told of either',async()=>{
 const w=await late();
 try{
  for(const l of ['boss','mia','max'])await w.subscribe(l);
  const q=await w.ask(),mine=await w.passOn(q);
  expect(w.sent).toEqual([`mia ${mine}`]);
  await w.at(leadMs);
  await w.at(DAY-leadMs-1);
  expect(w.sent).toEqual([`mia ${mine}`]);
  await w.at(1);
  expect(w.sent.slice(1).sort()).toEqual([`boss ${q}`,`max ${q}`]);
  expect((await w.needs('mia')).sort()).toEqual([q,mine]);
  await w.restart();
  expect(w.sent).toHaveLength(3);
 }finally{await w.stop()}
});

test('a question passed on after its deadline is pushed only to who was not told of the original',async()=>{
 const w=await late();
 try{
  for(const l of ['boss','mia','zed'])await w.subscribe(l);
  const q=await w.ask();
  await w.at(leadMs);
  expect(w.sent.sort()).toEqual([`boss ${q}`,`mia ${q}`]);
  await w.passOn(q,'mia');
  await w.check();
  expect(w.sent).toHaveLength(2);
  // Somebody who had nothing of it yet; zed works on the project, so may read the room.
  w.gh.permissions.set(`${repo} zed`,'write');
  w.pass(MIN);
  const other=await w.passOn(q,'zed');
  await w.check();
  expect(w.sent.slice(2)).toEqual([`zed ${other}`]);
 }finally{await w.stop()}
});

test('a question passed on to maintainers reaches one whose permission the hub has to ask for again',async()=>{
 const w=await late();
 try{
  await w.subscribe('mia');
  w.pass(6*MIN);
  const q=await w.ask(),mine=await w.passOn(q,'maintainers');
  await until(()=>w.sent.length===1);
  expect(w.sent).toEqual([`mia ${mine}`]);
 }finally{await w.stop()}
});

// #280: with their board closed, nothing else asks GitHub about a person again after five minutes.
test('a direct question to the maintainers reaches those whose permission ran out, once; not one who lost it, nor one whose login is another\'s now',async()=>{
 const w=await late();
 try{
  await w.subscribe('mia');await w.subscribe('max');
  const boss=await w.board('boss'),ask=async()=>(await boss.request('room.post',{room,text:'@maintainers Is depth 10 acceptable?'})).seq as number;
  w.pass(6*MIN);
  const q=await ask();
  await until(()=>w.sent.length>=2);await Bun.sleep(30);
  expect(w.sent.sort()).toEqual([`max ${q}`,`mia ${q}`]);
  // Fresh now: told as it is written, and not again after a lookup.
  const second=await ask();await Bun.sleep(30);
  expect(w.sent.slice(2).sort()).toEqual([`max ${second}`,`mia ${second}`]);
  w.pass(6*MIN);
  w.gh.permissions.delete(`${repo} max`);w.gh.accounts.set('mia',ids.mia!+1000);
  await ask();await Bun.sleep(60);
  expect(w.sent).toHaveLength(4);
 }finally{await w.stop()}
});

test('while GitHub cannot say who maintains, a direct question waits: asked again a minute later, five times at most, and pushed once',async()=>{
 const w=await late();
 try{
  await w.subscribe('mia');
  const boss=await w.board('boss'),lookup=`GET /repos/${repo}/collaborators/mia/permission`,asked=()=>w.gh.calls.filter(c=>c.startsWith(lookup)).length;
  const post=async(text:string)=>(await boss.request('room.post',{room,text})).seq as number;
  w.pass(6*MIN);
  // The minute's wait, let go by hand.
  const wait=globalThis.setTimeout,held:(()=>void)[]=[];
  globalThis.setTimeout=((f:()=>void,ms?:number,...a:unknown[])=>ms===60_000?(held.push(f),{unref(){}}):(wait as any)(f,ms,...a)) as unknown as typeof setTimeout;
  const minute=async()=>{w.pass(MIN);for(const f of held.splice(0))f();await Bun.sleep(40)};
  try{
   w.gh.limits.fail={call:lookup,status:502,times:1};
   const n=asked(),q=await post('@maintainers Is depth 10 acceptable?');await Bun.sleep(40);
   // Another within the seconds the failure is remembered is not lost either.
   const next=await post('@maintainers And depth 12?');await Bun.sleep(40);
   expect(w.sent).toEqual([]);expect(asked()).toBe(n+1);
   await minute();
   expect(w.sent.sort()).toEqual([`mia ${q}`,`mia ${next}`].sort());expect(asked()).toBe(n+2);
   w.pass(6*MIN);
   w.gh.limits.fail={call:lookup,status:502,times:100};
   const m=asked();await post('@maintainers And depth 14?');await Bun.sleep(40);
   for(let i=0;i<8;i++)await minute();
   expect(asked()).toBe(m+5);expect(w.sent).toHaveLength(2);
  }finally{globalThis.setTimeout=wait}
 }finally{await w.stop()}
});

test('nothing is pushed while the item is closed; reopened, a hold question past its deadline and one passed on meanwhile are, once',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss');
  const q=await w.hold(7),other=await w.hold(8);
  for(const n of [7,8])await w.say('closed',n);
  const mine=await w.passOn(other,'boss',8);
  await w.at(leadMs);
  // Long after its deadline: what counts is when it reaches people.
  await w.at(5*HOUR);
  expect(w.sent).toEqual([]);
  await w.say('reopened',7);
  expect(w.sent).toEqual([`boss ${q}`]);
  await w.say('reopened',8);
  expect(w.sent).toEqual([`boss ${q}`,`boss ${mine}`]);
  for(const n of [7,8]){await w.say('closed',n);await w.say('reopened',n)}
  await w.restart();
  expect(w.sent).toHaveLength(2);
  expect((await w.needs('boss')).sort((a,b)=>a-b)).toEqual([q,mine].sort((a,b)=>a-b));
 }finally{await w.stop()}
});

test('a question passed on twice while its item is closed is pushed once as it reopens, as last worded',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss');
  const q=await w.hold(7);
  await w.say('closed',7);
  await w.passOn(q,'boss',7);
  const last=await w.passOn(q,'boss',7);
  await w.at(5*HOUR);
  await w.say('reopened',7);
  expect(w.sent).toEqual([`boss ${last}`]);
  await w.say('closed',7);
  await w.say('reopened',7);
  await w.restart(MIN);
  expect(w.sent).toHaveLength(1);
 }finally{await w.stop()}
});

test('however many rooms have an old question, a look reads the event log as often, also as they are all talked in; one reopened among them is found',async()=>{
 const reads:number[][]=[];
 for(const rooms of [3,40]){
  const w=await late();
  try{
   const {db}=w,store=w.hub().hub.store,mine:number[]=[];
   const of=(n:number,type:string,state:'open'|'closed')=>store.write(emit=>emit(type,`Octo/Project#${n}`,{repo:'Octo/Project',number:n,state,comment:{excerpt:'"state":"closed"'}}));
   const look=()=>{
    const query=db.ray.query;let n=0;
    db.ray.query=src=>{if(src.includes(`${db.t('event')} `))n++;return query.call(db.ray,src)};
    try{w.hub().hub.push.check()}finally{db.ray.query=query}
    return n;
   };
   for(let n=101;n<=100+rooms;n++){
    db.insert('room',{name:roomOf(n),public:0,task:null,created_at:store.now(),settled_at:null});
    of(n,'item.opened','open');
    mine.push(store.write(emit=>emit('room.message',roomOf(n),{from:{kind:'brain',name:'hub'},kind:'question',mentions:['operators'],text:'Which way?',for:'brain',lead_until:store.now()+leadMs})).seq);
   }
   w.pass(1);
   of(102,'item.closed','closed');of(103,'item.closed','closed');
   w.pass(HOUR);
   // Open again too long ago.
   of(103,'item.commented','open');
   w.pass(4*HOUR);
   await w.subscribe('boss');
   const quiet=look();
   for(let i=0;i<3;i++)for(let n=101;n<=100+rooms;n++)if(n!==102)of(n,'item.commented','open');
   const busy=look();
   await Bun.sleep(30);
   expect(w.sent).toEqual([]);
   of(102,'item.commented','open');
   const again=look();
   await Bun.sleep(30);
   expect(w.sent).toEqual([`boss ${mine[1]}`]);
   reads.push([quiet,busy,again]);
  }finally{await w.stop()}
 }
 expect(reads).toEqual([[1,3,4],[1,3,4]]);
});

test('whoever turns notifications on is told of what reached them within the hour, not of older questions',async()=>{
 const w=await late();
 try{
  const old=await w.ask();
  await w.at(HOUR);
  const q=await w.ask();
  await w.at(leadMs+20*MIN);
  await w.subscribe('boss');
  await until(()=>w.sent.length>0);
  await w.check();
  expect(w.sent).toEqual([`boss ${q}`]);
  expect((await w.needs('boss')).sort((a,b)=>a-b)).toEqual([old,q]);
 }finally{await w.stop()}
});

test('a restart before or after the deadline, and a board that comes back, repeat no push',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss');
  const q=await w.ask();
  await w.restart(leadMs/2);
  await w.subscribe('boss');
  expect(w.sent).toEqual([]);
  // The deadline passes while the hub is down.
  await w.restart(leadMs/2);
  expect(w.sent).toEqual([`boss ${q}`]);
  await w.restart(MIN);
  await w.subscribe('boss');
  await w.check();
  expect(w.sent).toEqual([`boss ${q}`]);
 }finally{await w.stop()}
});

test('a push the service refuses or never answers is tried once in each browser, logged, and not repeated after a restart',async()=>{
 for(const [f,said] of [[async()=>new Response('busy',{status:503}),{status:503}],[async()=>{throw Error('no answer')},{error:'no answer'}]] as [()=>Promise<Response>,object][]){
  const w=await late();
  try{
   await w.subscribe('boss','boss-phone','boss-desk');
   w.sends(f);
   const q=await w.ask();
   await w.at(leadMs);
   await w.restart(MIN);
   await w.check();
   expect(w.sent.sort()).toEqual([`boss-desk ${q}`,`boss-phone ${q}`]);
   expect(w.logged.filter(l=>l.job==='push')).toEqual([expect.objectContaining(said),expect.objectContaining(said)]);
   expect(await w.needs('boss')).toEqual([q]);
  }finally{await w.stop()}
 }
});

test('a question that reached people an hour ago is still pushed, one a millisecond older is not and stays on "Needs you"',async()=>{
 for(const over of [0,1]){
  const w=await late();
  try{
   await w.subscribe('boss');
   const q=await w.ask();
   await w.restart(leadMs+HOUR+over);
   expect(w.sent).toEqual(over?[]:[`boss ${q}`]);
   expect(await w.needs('boss')).toEqual([q]);
  }finally{await w.stop()}
 }
});

test('what changes while GitHub is asked who maintains the project counts: answered, read, no longer a maintainer, notifications off, the hub stopped',async()=>{
 const changes:Record<string,(w:Awaited<ReturnType<typeof late>>,q:number)=>Promise<unknown>>={
  nothing:async()=>{},
  answered:(w,q)=>w.hub().tool(w.token,'room_post',{room,text:'Yes.',reply_to:q}),
  read:async(w,q)=>{w.db.upsert('room_read',{account:31,room,seq:q,at:0},(_old,row)=>row)},
  removed:async w=>{w.gh.permissions.delete(`${repo} mia`)},
  off:async w=>{w.db.delete('push_sub',{account:31})},
  stopped:w=>w.stop(),
 };
 for(const [what,change] of Object.entries(changes)){
  const w=await late();
  try{
   await w.subscribe('mia');
   const q=await w.ask();
   w.pass(leadMs);
   const asked=w.gh.hold(permission('mia'));
   w.hub().hub.push.check();
   w.hub().hub.push.check();   // two looks at once
   await asked.reached;
   await change(w,q);
   expect(w.sent).toEqual([]);
   asked.release();
   await Bun.sleep(40);
   expect([what,...w.sent]).toEqual(what==='nothing'?[what,`mia ${q}`]:[what]);
  }finally{await w.stop()}
 }
});

test('what GitHub says of a login counts only for the account that subscribed: another\'s, or none named, gets nothing',async()=>{
 for(const id of [99,undefined,31]){
  const w=await late();
  try{
   await w.subscribe('mia');
   if(id===undefined)w.gh.accounts.delete('mia');else w.gh.accounts.set('mia',id);
   // At the deadline, and as the lead passes one on with the answer still fresh.
   const q=await w.ask(),other=await w.ask();
   await w.at(leadMs);
   const theirs=id===31?[`mia ${q}`,`mia ${other}`]:[];
   expect(w.sent).toEqual(theirs);
   const next=await w.ask(),mine=await w.passOn(next,'maintainers');
   await w.check();
   expect(w.sent).toEqual(id===31?[...theirs,`mia ${mine}`]:[]);
   expect(w.db.count('push_told')).toBe(w.sent.length);
  }finally{await w.stop()}
 }
});

test('while GitHub cannot say who maintains the project it is asked again, and the question is pushed once it can',async()=>{
 const w=await late();
 try{
  await w.subscribe('mia');
  const q=await w.ask();
  w.pass(leadMs);
  w.gh.limits.fail={call:permission('mia'),status:500,times:1};
  await w.check();
  expect(w.sent).toEqual([]);
  await w.at(MIN);
  expect(w.sent).toEqual([`mia ${q}`]);
 }finally{await w.stop()}
});

for(const first of ['in time','late'] as const)
test(`a question that reached people before a first visit is not pushed after it, GitHub answering ${first}; one that comes after it is`,async()=>{
 const w=await late();
 try{
  const q=await w.ask();
  await w.at(leadMs);
  // The first look: with GitHub's answer, the room is there and read; without it (2.5 s), it is not there.
  const held=first==='late'?w.gh.hold(permission('mia')):null;
  const b=await w.board('mia');
  const {rooms}=(await b.request('snapshot')).board as {rooms:{room:string}[]};
  await b.close();
  expect(rooms.some(r=>r.room===room)).toBe(first==='in time');
  held?.release();
  await w.subscribe('mia');
  await Bun.sleep(30);await w.check();
  expect(w.sent).toEqual([]);
  expect(await w.needs('mia')).toEqual([q]);
  const next=await w.ask();
  await w.at(leadMs);
  expect(w.sent).toEqual([`mia ${next}`]);
 }finally{await w.stop()}
});

test('a hub upgraded with questions under way: none an older hub pushed is repeated, one it kept back while the item was closed is pushed as it reopens',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'push-'));
 // The tables of the hub before push_told.
 const {push_told:_,...old}=TABLES;
 old.push_key={...TABLES.push_key!,cols:TABLES.push_key!.cols.filter(c=>c.name!=='told_from')};
 let w:Awaited<ReturnType<typeof late>>|undefined,db:Rdb|undefined;
 try{
  // The rows such a hub leaves: the lead's own questions passed on, one with the item open, one with it closed.
  const start=Date.now(),was=new Rdb({dir,tables:old});
  seed(was,start);
  const event=(type:string,subject:string,data:object,ts=start)=>was.insert('event',{ts,type,subject,data:JSON.stringify(data),public:0}).id as number;
  const says=(data:Record<string,unknown>,at=room,ts=start)=>{
   const seq=event('room.message',at,{text:'Release it?',kind:'question',from:{kind:'brain',name:'hub'},...data},ts);
   was.insert('message',{seq,room:at,ts,kind:'question',from_kind:'brain',from_login:null,from_name:'hub',from_task:null,from_scope:null,task:null,reply_to:null,passes:data.passes as number??null,
    lead_until:data.lead_until as number??null,for_lead:0,undecided:0,options:0,about:data.about as string??null,mentions:` ${(data.mentions as string[]).join(' ')} `});
   return seq;
  };
  const state=(n:number,s:'open'|'closed',type:string)=>event(type,`${repo}#${n}`,{repo,number:n,state:s},start-1);
  for(const n of [6,7,8])was.insert('room',{name:roomOf(n),public:0,task:null,created_at:start,settled_at:null});
  for(const n of [7,8])was.insert('pr_hold',{repo,number:n,by:'morsel',by_kind:'lead',why:'Waiting for the benchmark.',at:start-4*HOUR});
  const recent=says({mentions:['operators'],lead_until:start-10*MIN}),stale=says({mentions:['operators'],lead_until:start-2*HOUR});
  const hold={about:'hold',mentions:['operators'],lead_until:start-3*HOUR};
  const q1=says(hold,roomOf(7)),q2=says(hold,roomOf(8));
  for(const n of [7,8])state(n,'open','item.opened');
  state(8,'closed','item.closed');
  const pushed=says({mentions:['boss'],passes:q1},roomOf(7)),kept=says({mentions:['boss'],passes:q2},roomOf(8));
  state(8,'open','item.commented');
  was.insert('push_sub',{endpoint:'https://push.test/boss',account:5,login:'boss',...browser().keys,created_at:start,sent_at:null});
  was.checkpoint();was.close();
  db=new Rdb({dir});
  expect(db.count('push_sub')).toBe(1);
  w=await late({db});
  await w.check();
  expect(w.sent.sort()).toEqual([`boss ${kept}`,`boss ${recent}`].sort());
  expect(await w.needs('boss')).toEqual(expect.arrayContaining([stale,pushed]));
  // A day on, the originals come back to people: whoever had them passed on is not told again.
  await w.at(DAY);
  await w.restart();
  expect(w.sent).toHaveLength(2);
  expect(db.get<{told_from:number}>('push_key',{id:1})!.told_from).toBeGreaterThanOrEqual(kept);
 }finally{await w?.stop();db?.close();rmSync(dir,{recursive:true,force:true})}
});

test('what is kept of who was told goes 30 days on once the question is answered, not while it is open',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss');
  const over=await w.ask(),open=await w.ask();
  await w.at(leadMs);
  await w.hub().tool(w.token,'room_post',{room,kind:'answer',text:'Yes.',reply_to:over});
  const told=()=>w.db.find<{seq:number}>('push_told',{},{order:'seq'}).map(r=>r.seq);
  await w.at(29*DAY);
  const soon=await w.ask();
  await w.at(leadMs);
  expect(told()).toEqual([over,open,soon]);
  await w.at(2*DAY);
  const last=await w.ask();
  await w.at(leadMs);
  expect(told()).toEqual([open,soon,last]);
 }finally{await w.stop()}
});

test('holds closed for 31 days: reopened, a question told of before notifies nobody again, as asked or as passed on; one never told of does, once',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss');
  // Told of: one as the hub asked it, one as the lead passed it on.
  const asked=await w.hold(7),passed=await w.passOn(await w.hold(8),'boss',8);
  await w.at(leadMs);
  // Kept back by the closure: one passes its deadline in it, one is passed on in it, days later.
  const never=await w.hold(9),from=await w.hold(10);
  for(const n of [7,8,9,10])await w.say('closed',n);
  await w.at(20*DAY);
  const kept=await w.passOn(from,'boss',10);
  await w.at(11*DAY);
  // Another push prunes, and the hub restarts.
  const prunes=await w.ask();
  await w.at(leadMs);
  await w.restart(MIN);
  expect(w.sent.splice(0)).toEqual([`boss ${passed}`,`boss ${asked}`,`boss ${prunes}`]);
  const told=()=>w.db.find<{seq:number}>('push_told',{account:ids.boss!},{cols:['seq']}).map(r=>r.seq);
  expect(told()).toEqual(expect.arrayContaining([asked,passed]));
  // "Needs you" lists a question past its 30 days while its hold stands (#275), or not: told of, neither is pushed again.
  for(const n of [7,8])await w.say('reopened',n);
  expect(w.sent).toEqual([]);
  await w.say('reopened',10);
  expect(w.sent.splice(0)).toEqual([`boss ${kept}`]);
  // Never told of, it is pushed where "Needs you" lists it (looked at last: a first board takes everything so far as read).
  await w.say('reopened',9);
  const listed=await w.needs('boss'),news=listed.includes(never)?[never]:[];
  expect(listed).toContain(kept);
  expect(w.sent.splice(0)).toEqual(news.map(q=>`boss ${q}`));
  expect(told().filter(q=>q===never)).toEqual(news);
  // Passed on while closed, long after its recipient was told of the original.
  await w.say('closed',7);
  const again=await w.passOn(asked,'boss',7);
  await w.say('reopened',7);
  expect(await w.needs('boss')).toContain(again);
  for(const n of [7,8,9,10]){await w.say('closed',n);await w.say('reopened',n)}
  await w.restart(MIN);
  await w.passOn(asked,'boss',7);
  await w.check();
  // Not the older original either: whoever had it passed on was told.
  await w.at(DAY);
  expect(w.sent).toEqual([]);
 }finally{await w.stop()}
});

test('a direct question, a mention, an approval and the lead\'s reply are pushed as they are written, and leave no record',async()=>{
 const w=await late();
 try{
  await w.subscribe('boss');
  const direct=(await w.hub().tool(w.token,'ask',{who:'boss',room,text:'Is depth 10 acceptable?'})).question as number;
  expect(w.sent).toEqual([`boss ${direct}`]);
  const mia=await w.board('mia');
  await mia.request('room.post',{room:'#lobby',text:'@boss look?'});
  await until(()=>w.sent.length===2);
  const approval=w.hub().hub.rooms.post({kind:'agent',login:'alice',account:7,task:Number(w.task),attempt:1,key:'a:1'},room,'May I?',{kind:'approval.request'});
  expect(w.sent[2]).toBe(`boss ${approval.seq}`);
  const b=await w.board('boss');
  await b.request('room.post',{room:'#lead/boss',text:'What stands?'});
  await w.hub().tool(w.token,'room_post',{room:'#lead/boss',text:'Two fixes.'});
  await until(()=>w.sent.length===4);
  await w.at(DAY);
  expect(w.sent).toHaveLength(4);
  expect(w.db.count('push_told')).toBe(0);
 }finally{await w.stop()}
});
