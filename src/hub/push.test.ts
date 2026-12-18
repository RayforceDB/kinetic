import {expect,test} from 'bun:test';
import {createDecipheriv,createECDH,createPublicKey,hkdfSync,randomBytes,verify} from 'node:crypto';
import {codes} from '../shared/bus';
import {pushService} from './push';
import {createToken} from './tokens';
import {startHub} from './testing';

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
