import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {brotliCompressSync,constants,gzipSync} from 'node:zlib';

// The board's pages (HUB.md, The board): an application of its own, with its own image and releases (board/). The hub is
// where people reach it, so that it shares the hub's origin, sign-in and bus; it knows none of its views. It hands out
// what the board's server answers, or a built board's directory, under the hub's own headers.

export type Pages={
 /** Answers a GET or HEAD no route of the hub took. */
 serve(req:Request,path:string):Promise<Response>};

// The board's policy: its own scripts, styles, fonts and images, GitHub avatars, and the bus on this origin.
export const boardCsp=(origin:string)=>`default-src 'none'; font-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; connect-src 'self' ${origin.replace(/^https:/,'wss:')}; img-src 'self' data: https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

const types:Record<string,string>={html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',json:'application/json',
 webmanifest:'application/manifest+json',png:'image/png',webp:'image/webp',svg:'image/svg+xml',woff2:'font/woff2'};
const extension=(path:string)=>/\.([a-z0-9]+)$/.exec(path)?.[1]??null;
// Named by their content, those under /assets are kept for good. The page, its worker and the word on the build never are:
// a new board is there at the next look. The Caddyfile of the board's image says the same.
const cacheOf=(path:string)=>path.startsWith('/assets/')?'public, max-age=31536000, immutable':/\.(png|webp|svg)$/.test(path)?'public, max-age=300':'no-cache';

export function boardPages({from,origin,fetch:get=fetch,log=()=>{}}:{from?:string,origin:string,fetch?:typeof fetch,log?:(line:Record<string,unknown>)=>void}):Pages{
 const own={'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':boardCsp(origin)};
 const say=(status:number,text:string,more:Record<string,string>={})=>new Response(text+'\n',{status,headers:{...own,'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store',...more}});
 if(!from)return {async serve(_,path){return path==='/'?say(200,'A Kinetic hub. It has no board: KINETIC_HUB_BOARD names the address of one, or the directory of a built one.'):say(404,'Not found')}};
 return /^https?:/.test(from)?remote(from):directory(from);

 function remote(base:string):Pages{
  // The path goes after the origin as it is: //elsewhere would name another server if resolved as a link.
  const at=new URL(base);
  let away=false;
  return {async serve(req,path){
   const headers=new Headers();
   // Nothing that says who asks: the board's server hands out the same files to everybody.
   for(const h of ['accept-encoding','if-none-match','if-modified-since']){const v=req.headers.get(h);if(v)headers.set(h,v)}
   if(!headers.has('accept-encoding'))headers.set('accept-encoding','identity');
   let r:Response;
   try{r=await get(at.origin+path,{method:req.method,headers,redirect:'manual',signal:AbortSignal.timeout(10_000),decompress:false} as RequestInit)}
   catch(e){
    if(!away)log({level:'error',board:at.href,error:String((e as Error)?.message??e).slice(0,300)});
    away=true;
    return say(503,'The board is not there right now: it may be starting. The hub itself is at work. Load this page again in a moment.',{'Retry-After':'5'});
   }
   if(away){away=false;log({level:'info',board:at.href,back:true})}
   if(r.status!==200&&r.status!==304){await r.body?.cancel();return say(r.status===404?404:502,r.status===404?'Not found':'The board did not answer as it should.')}
   const out=new Headers(own);
   for(const h of ['content-type','content-encoding','content-length','etag','last-modified','cache-control','vary']){const v=r.headers.get(h);if(v)out.set(h,v)}
   return new Response(r.status===304||req.method==='HEAD'?null:r.body,{status:r.status,headers:out});
  }};
 }

 function directory(dir:string):Pages{
  const root=resolve(dir);
  type Asset={raw:Uint8Array,br:Uint8Array|null,gzip:Uint8Array|null,etag:string};
  // Read on first use and kept while the build is the same: text is compressed once, whatever proxy is in front.
  const assets=new Map<string,Promise<Asset>>();
  let build='';
  const read=async(file:string,type:string):Promise<Asset>=>{
   const raw=new Uint8Array(await Bun.file(file).arrayBuffer());
   const text=/^(text\/|application\/json)/.test(type)&&raw.length>1024;
   return {raw,br:text?new Uint8Array(brotliCompressSync(raw,{params:{[constants.BROTLI_PARAM_QUALITY]:9}})):null,gzip:text?new Uint8Array(gzipSync(raw,{level:9})):null,
    etag:`"${createHash('sha256').update(raw).digest('base64url').slice(0,27)}"`};
  };
  return {async serve(req,path){
   // The board has views at paths of its own: what is no file is its page, which routes in the browser.
   const ext=extension(path),name=ext&&types[ext]?path:'/index.html',file=join(root,name);
   if(!file.startsWith(root+sep))return say(404,'Not found');
   if(!existsSync(file)){assets.delete(file);return name==='/index.html'?say(503,`No built board in ${root}.`):say(404,'Not found')}
   if(name==='/index.html'||name==='/build.json'){
    const now=await Bun.file(join(root,'build.json')).text().catch(()=>'');
    if(now!==build){build=now;assets.clear()}
   }
   const type=types[extension(name)!]!;
   let a=assets.get(file);
   if(!a)assets.set(file,a=read(file,type));
   const x=await a,headers={...own,'Cache-Control':cacheOf(name),'Content-Type':type,ETag:x.etag,Vary:'Accept-Encoding'};
   if(req.headers.get('if-none-match')?.split(',').map(v=>v.trim()).includes(x.etag))return new Response(null,{status:304,headers});
   const accept=req.headers.get('accept-encoding')??'';
   const body=x.br&&/\bbr\b/.test(accept)?{bytes:x.br,enc:'br'}:x.gzip&&/\bgzip\b/.test(accept)?{bytes:x.gzip,enc:'gzip'}:null;
   return body?new Response(body.bytes,{headers:{...headers,'Content-Encoding':body.enc}}):new Response(x.raw,{headers});
  }};
 }
}
