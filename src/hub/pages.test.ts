import {afterAll,beforeAll,expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {boardPages} from './pages';

const origin='https://kinetic.example.test';
let dir:string;
beforeAll(()=>{
 dir=mkdtempSync(join(tmpdir(),'kinetic-pages-'));
 mkdirSync(join(dir,'assets'));mkdirSync(join(dir,'img'));
 writeFileSync(join(dir,'index.html'),'<div id="root"></div>'+' '.repeat(2000));
 writeFileSync(join(dir,'build.json'),'{"build":"one"}');
 writeFileSync(join(dir,'assets/index-abc.js'),'console.log(1);'.repeat(200));
 writeFileSync(join(dir,'assets/inter.woff2'),'font');
 writeFileSync(join(dir,'sw.js'),'self');
 writeFileSync(join(dir,'img/a.webp'),'picture');
 writeFileSync(join(dir,'..',`${dir.split('/').at(-1)}.json`),'{"outside":true}');
});
afterAll(()=>{rmSync(dir,{recursive:true,force:true});rmSync(`${dir}.json`,{force:true})});
const get=(pages:ReturnType<typeof boardPages>,path:string,headers:Record<string,string>={},method='GET')=>pages.serve(new Request(origin+path,{method,headers}),path);

test('a built board is served with a strict policy, its named files for good and the page never from a cache',async()=>{
 const pages=boardPages({from:dir,origin});
 for(const [path,type,cache] of [['/','text/html','no-cache'],['/t/12','text/html','no-cache'],['/roles/review/in/octo/pro.ject','text/html','no-cache'],['/build.json','application/json','no-cache'],['/sw.js','text/javascript','no-cache'],
  ['/assets/index-abc.js','text/javascript','public, max-age=31536000, immutable'],['/assets/inter.woff2','font/woff2','public, max-age=31536000, immutable'],['/img/a.webp','image/webp','public, max-age=300']] as const){
  const r=await get(pages,path),csp=r.headers.get('content-security-policy')!;
  expect([path,r.status,r.headers.get('content-type')!.split(';')[0]!,r.headers.get('cache-control')!]).toEqual([path,200,type,cache]);
  for(const rule of ["default-src 'none'","script-src 'self';","style-src 'self';","font-src 'self';","connect-src 'self' wss://kinetic.example.test;","frame-ancestors 'none'"])expect(csp).toContain(rule);
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
 }
 for(const gone of ['/assets/index-old.js','/img/none.webp','/app.js'])expect((await get(pages,gone)).status).toBe(404);
 // Nothing beside the board's directory.
 for(const out of [`/../${dir.split('/').at(-1)}.json`,`//..//${dir.split('/').at(-1)}.json`])expect((await get(pages,out)).status).toBe(404);
});

test('text goes compressed, and not again to who has it; a new build is there at the next look',async()=>{
 const pages=boardPages({from:dir,origin}),js='/assets/index-abc.js';
 const br=await get(pages,js,{'accept-encoding':'gzip, br'});
 expect(br.headers.get('content-encoding')).toBe('br');
 const gz=await get(pages,js,{'accept-encoding':'gzip'});
 expect(Buffer.from(Bun.gunzipSync(new Uint8Array(await gz.arrayBuffer()))).toString()).toStartWith('console.log(1);');
 expect((await get(pages,js,{'if-none-match':br.headers.get('etag')!})).status).toBe(304);
 expect(await (await get(pages,'/')).text()).not.toContain('two');
 writeFileSync(join(dir,'index.html'),'<div id="root">two</div>');writeFileSync(join(dir,'build.json'),'{"build":"two"}');
 expect(await (await get(pages,'/')).text()).toContain('two');
});

test('a board on a server of its own: its files under the hub\'s headers, nothing of the reader told to it',async()=>{
 const asked:{path:string,headers:Record<string,string>}[]=[];
 const body=Bun.gzipSync(new TextEncoder().encode('<div id="root">'));
 const server=Bun.serve({port:0,hostname:'127.0.0.1',fetch(r){
  const path=new URL(r.url).pathname;
  asked.push({path,headers:Object.fromEntries(r.headers)});
  if(path==='/gone.js')return new Response('no',{status:404});
  if(path==='/broken')return new Response('trace',{status:500});
  if(path==='/away')return Response.redirect('https://elsewhere.example/');
  if(r.headers.get('if-none-match')==='"x"')return new Response(null,{status:304,headers:{etag:'"x"'}});
  return new Response(body,{headers:{'content-type':'text/html; charset=utf-8','content-encoding':'gzip',etag:'"x"','cache-control':'no-cache','set-cookie':'a=b','content-security-policy':"default-src *",server:'some'}});
 }});
 const lines:Record<string,unknown>[]=[],pages=boardPages({from:server.url.href,origin,log:l=>lines.push(l)});
 const r=await get(pages,'/t/1',{cookie:'__Host-kinetic-session=secret',authorization:'Bearer secret','accept-encoding':'gzip','x-forwarded-for':'192.0.2.1'});
 expect(r.status).toBe(200);
 expect(r.headers.get('content-encoding')).toBe('gzip');
 expect(Buffer.from(Bun.gunzipSync(new Uint8Array(await r.arrayBuffer()))).toString()).toBe('<div id="root">');
 expect(r.headers.get('content-security-policy')).toStartWith("default-src 'none'");
 expect([r.headers.get('set-cookie'),r.headers.get('server')]).toEqual([null,null]);
 expect(JSON.stringify(asked)).not.toMatch(/secret|192\.0\.2\.1/);
 expect((await get(pages,'/',{'if-none-match':'"x"'})).status).toBe(304);
 expect((await get(pages,'/gone.js')).status).toBe(404);
 for(const bad of ['/broken','/away']){const b=await get(pages,bad);expect(b.status).toBe(502);expect(await b.text()).not.toContain('trace')}
 // A path that looks like another server's stays a path.
 await get(pages,'//elsewhere.example/x');
 expect(asked.at(-1)!.path).toEndWith('/elsewhere.example/x');
 // It is away: said once in the log, and plainly to the reader.
 await server.stop(true);
 for(let i=0;i<2;i++){const b=await get(pages,'/');expect(b.status).toBe(503);expect(b.headers.get('retry-after')).toBe('5')}
 expect(lines.filter(l=>l.level==='error')).toHaveLength(1);
});
