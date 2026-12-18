import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';
import {fakeGitHub,startHub} from './testing';
import {pictureSize} from './attachments';

// Pictures in messages (attachments.ts): sent from the board with its session, kept as they came, served at /f/NAME.
const png=(w:number,h:number)=>{const b=new Uint8Array(64);b.set([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);new DataView(b.buffer).setUint32(16,w);new DataView(b.buffer).setUint32(20,h);return b};

test('a signed-in person sends a picture; it is served as it came, at an address nobody can guess; anything else is refused',async()=>{
 const h=await startHub({fake:fakeGitHub()});
 try{
  const s=h.signIn('ann',11);
  const send=(body:Uint8Array|string,o:{session?:boolean,origin?:string}={})=>fetch(h.url+'/files',{method:'POST',body,headers:{
   origin:o.origin??h.origin,...o.session===false?{}:{cookie:s.cookie,'x-kinetic-csrf':s.csrf}}});
  const r=await send(png(1600,900));
  expect(r.status).toBe(200);
  const a=await r.json() as any;
  expect(a).toMatchObject({mime:'image/png',bytes:64,width:1600,height:900});
  expect(a.url).toMatch(new RegExp(`^${h.origin}/f/[A-Za-z0-9_-]{22}\\.png$`));
  const got=await fetch(h.url+'/f/'+a.name);
  expect(got.status).toBe(200);
  expect(got.headers.get('content-type')).toBe('image/png');
  expect(got.headers.get('content-security-policy')).toContain('sandbox');
  expect(got.headers.get('cache-control')).toContain('immutable');
  expect(new Uint8Array(await got.arrayBuffer())).toEqual(png(1600,900));
  // No session, another origin, an SVG or a page: refused; an address not given: not found.
  expect((await send(png(1,1),{session:false})).status).toBe(403);
  expect((await send(png(1,1),{origin:'https://evil.test'})).status).toBe(403);
  expect((await send('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).status).toBe(400);
  expect((await send('<html><script>alert(1)</script></html>')).status).toBe(400);
  expect((await fetch(h.url+'/f/AAAAAAAAAAAAAAAAAAAAAA.png')).status).toBe(404);
 }finally{await h.stop()}
});

test('a picture\'s size from its header; pictures are kept on disk and go into backups',()=>{
 expect(pictureSize(png(1600,900),'png')).toEqual({width:1600,height:900});
 const gif=new Uint8Array([0x47,0x49,0x46,0x38,0x39,0x61,0x20,0x03,0x58,0x02,0,0,0]);
 expect(pictureSize(gif,'gif')).toEqual({width:800,height:600});
 const dir=mkdtempSync(join(tmpdir(),'kinetic-files-'));
 try{
  const db=new Rdb({dir:join(dir,'db')});
  db.putFile('abc.png',png(2,2));
  expect(()=>db.putFile('abc.png',png(3,3))).toThrow('exists');
  expect(()=>db.putFile('../x.png',png(3,3))).toThrow('not a file name');
  db.backup(join(dir,'copy'));
  db.close();
  const copy=new Rdb({dir:join(dir,'copy')});
  const f=copy.file('abc.png') as {path:string};
  expect(Bun.file(f.path).size).toBe(64);
  copy.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});
