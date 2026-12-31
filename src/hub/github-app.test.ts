import {test,expect} from 'bun:test';
import {generateKeyPairSync,verify} from 'node:crypto';
import {API_VERSION,GitHubError,appJwt,githubApp,isTransient,isUnanswered} from './github-app';

const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const pem=privateKey.export({format:'pem',type:'pkcs1'}).toString();
const T0=1_700_000_000_000;
const iso=(ms:number)=>new Date(ms).toISOString();

type Call={url:string,method:string,headers:Record<string,string>,redirect?:string,signal?:AbortSignal|null};
function fakeGitHub(){
 const calls:Call[]=[];let minted=0;
 let expiresIn=60*60*1000,t=T0;
 const routes=new Map<string,(c:Call)=>Response|Promise<Response>>();
 const fetch=(async(url:string,init:RequestInit)=>{
  const c={url:String(url),method:init.method??'GET',headers:init.headers as Record<string,string>,redirect:init.redirect,signal:init.signal};
  calls.push(c);
  const tokens=/^https:\/\/api\.github\.com\/app\/installations\/(\d+)\/access_tokens$/.exec(c.url);
  if(tokens&&c.method==='POST'){
   minted++;
   return Response.json({token:`ghs_${tokens[1]}_${minted}`,expires_at:iso(t+expiresIn)},{status:201});
  }
  const route=routes.get(c.url.replace('https://api.github.com',''));
  if(!route)return Response.json({message:'Not Found'},{status:404});
  return route(c);
 }) as unknown as typeof globalThis.fetch;
 return {fetch,calls,routes,get minted(){return minted},set expiresIn(ms:number){expiresIn=ms},
  now:()=>t,advance:(ms:number)=>{t+=ms}};
}

test('the app JWT is RS256, verifies with the public key and backdates iat by 60 s',()=>{
 const jwt=appJwt(12345,pem,T0);
 const [h,p,s]=jwt.split('.');
 expect(JSON.parse(Buffer.from(h!,'base64url').toString())).toEqual({alg:'RS256',typ:'JWT'});
 const claims=JSON.parse(Buffer.from(p!,'base64url').toString());
 expect(claims).toEqual({iat:T0/1000-60,exp:T0/1000-60+600,iss:12345});
 expect(claims.exp-T0/1000).toBeLessThanOrEqual(600);
 expect(verify('sha256',Buffer.from(`${h}.${p}`),publicKey,Buffer.from(s!,'base64url'))).toBe(true);
 // Tampered claims do not verify.
 const forged=Buffer.from(JSON.stringify({...claims,iss:1})).toString('base64url');
 expect(verify('sha256',Buffer.from(`${h}.${forged}`),publicKey,Buffer.from(s!,'base64url'))).toBe(false);
});

test('installation tokens are cached until five minutes before expiry, then refreshed',async()=>{
 const gh=fakeGitHub();
 gh.routes.set('/repos/octo/project/pulls/1',()=>new Response('{"number":1}'));
 const app=githubApp({appId:7,privateKey:pem,fetch:gh.fetch,now:gh.now});
 const read=app.request(99);
 expect(await read('octo/project/pulls/1','application/vnd.github+json',1024)).toBe('{"number":1}');
 expect(await read('octo/project/pulls/1','application/vnd.github+json',1024)).toBe('{"number":1}');
 expect(gh.minted).toBe(1);
 const mint=gh.calls[0]!;
 expect(mint.headers.Authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
 expect(verify('sha256',Buffer.from(mint.headers.Authorization!.slice(7).split('.').slice(0,2).join('.')),publicKey,
  Buffer.from(mint.headers.Authorization!.split('.')[2]!,'base64url'))).toBe(true);
 for(const c of gh.calls){
  expect(c.headers['X-GitHub-Api-Version']).toBe(API_VERSION);
  expect(c.redirect).toBe('error');
  expect(c.signal).toBeInstanceOf(AbortSignal);
 }
 expect(gh.calls[1]!.headers.Authorization).toBe('token ghs_99_1');

 gh.advance(55*60*1000-1);
 await read('octo/project/pulls/1','application/vnd.github+json',1024);
 expect(gh.minted).toBe(1);
 gh.advance(1);
 await read('octo/project/pulls/1','application/vnd.github+json',1024);
 expect(gh.minted).toBe(2);
 expect(gh.calls.at(-1)!.headers.Authorization).toBe('token ghs_99_2');

 // Each installation has its own token; concurrent callers share one exchange.
 const tokens=await Promise.all([1,2,3].map(()=>app.installationToken(5)));
 expect(new Set(tokens)).toEqual(new Set(['ghs_5_3']));
 expect(gh.minted).toBe(3);
 // A token already inside the refresh window is used once, not cached.
 gh.expiresIn=60*1000;
 expect(await app.installationToken(6)).toBe('ghs_6_4');
 expect(await app.installationToken(6)).toBe('ghs_6_5');
});

test('JSON helpers authenticate as the app or as an installation',async()=>{
 const gh=fakeGitHub();
 gh.routes.set('/app/installations?per_page=100&page=1',c=>Response.json([{id:1,auth:c.headers.Authorization}]));
 gh.routes.set('/installation/repositories?per_page=100&page=1',c=>Response.json({auth:c.headers.Authorization}));
 const app=githubApp({appId:7,privateKey:pem,fetch:gh.fetch,now:gh.now});
 const [installation]=await app.appJson('/app/installations?per_page=100&page=1') as {auth:string}[];
 expect(installation!.auth.startsWith('Bearer ')).toBe(true);
 expect(await app.installationJson(3,'/installation/repositories?per_page=100&page=1')).toEqual({auth:'token ghs_3_1'});
});

test('failures name the status and path but never the token',async()=>{
 const gh=fakeGitHub();
 let status=401;
 gh.routes.set('/repos/octo/project/pulls/1',()=>Response.json({message:'nope'},{status}));
 gh.routes.set('/repos/octo/project/big',()=>new Response('x'.repeat(2048)));
 gh.routes.set('/repos/octo/project/text',()=>new Response('not json'));
 const app=githubApp({appId:7,privateKey:pem,fetch:gh.fetch,now:gh.now});
 const read=app.request(4);
 const failure=await read('octo/project/pulls/1','application/vnd.github+json',1024).catch(e=>e);
 expect(failure).toBeInstanceOf(GitHubError);
 expect(failure.status).toBe(401);
 expect(String(failure.message)).not.toContain('ghs_');
 // A 401 drops the cached token; other failures keep it.
 status=404;
 await expect(read('octo/project/pulls/1','application/vnd.github+json',1024)).rejects.toThrow('GitHub response 404');
 expect(gh.minted).toBe(2);
 await expect(read('octo/project/pulls/1','application/vnd.github+json',1024)).rejects.toThrow('GitHub response 404');
 expect(gh.minted).toBe(2);

 await expect(read('octo/project/big','text/plain',1024)).rejects.toThrow('Oversize GitHub response');
 await expect(app.installationJson(4,'/repos/octo/project/text')).rejects.toThrow('not JSON');
 for(const bad of ['octo/../secret','octo/project/%2e%2e','octo/project//x','octo/project#x'])
  await expect(read(bad,'text/plain',1024)).rejects.toThrow('Invalid GitHub path');
 await expect(app.installationToken(0)).rejects.toThrow('Invalid installation ID');

 // A failed or malformed token exchange is an error, not a cached token.
 const refusing=githubApp({appId:7,privateKey:pem,now:gh.now,fetch:(async()=>Response.json({message:'Bad credentials'},{status:401})) as unknown as typeof fetch});
 await expect(refusing.installationToken(1)).rejects.toThrow('GitHub response 401 for /app/installations/1/access_tokens');
 for(const body of [{token:'t'},{expires_at:iso(T0+3600_000)},{token:'has space',expires_at:iso(T0+3600_000)},{token:'t',expires_at:'soon'}]){
  const odd=githubApp({appId:7,privateKey:pem,now:gh.now,fetch:(async()=>Response.json(body,{status:201})) as unknown as typeof fetch});
  await expect(odd.installationToken(1)).rejects.toThrow('Invalid installation token response');
 }
});

test('the app refuses bad keys and IDs, and stops on abort',async()=>{
 expect(()=>githubApp({appId:7,privateKey:'not a key'})).toThrow('PEM RSA private key');
 const ed=generateKeyPairSync('ed25519').privateKey.export({format:'pem',type:'pkcs8'}).toString();
 expect(()=>githubApp({appId:7,privateKey:ed})).toThrow('PEM RSA private key');
 for(const id of [0,-1,1.5,NaN])expect(()=>githubApp({appId:id,privateKey:pem})).toThrow('App ID');
 const controller=new AbortController();
 const hanging=(async(_url:string,init:RequestInit)=>new Promise((_,reject)=>init.signal!.addEventListener('abort',()=>reject(init.signal!.reason)))) as unknown as typeof fetch;
 const app=githubApp({appId:7,privateKey:pem,fetch:hanging,signal:controller.signal});
 const pending=app.installationToken(1);
 controller.abort();
 await expect(pending).rejects.toThrow();
});

test('installationCall throws on a redirect, or with redirect: report returns it unfollowed with its Location',async()=>{
 const gh=fakeGitHub();
 const to='https://api.github.com/repositories/200/issues/1';
 gh.routes.set('/repos/octo/project/issues/6',c=>{
  if(c.redirect==='error')throw new TypeError('UnexpectedRedirect');
  return new Response(JSON.stringify({message:'Moved Permanently',url:to}),{status:301,headers:{location:to}});
 });
 gh.routes.set('/repos/octo/project/issues/7',()=>Response.json({number:7}));
 const app=githubApp({appId:7,privateKey:pem,fetch:gh.fetch,now:gh.now});
 await expect(app.installationCall(9,'GET','/repos/octo/project/issues/6')).rejects.toThrow('UnexpectedRedirect');
 expect(await app.installationCall(9,'GET','/repos/octo/project/issues/6',undefined,undefined,{redirect:'report'}))
  .toEqual({status:301,body:{message:'Moved Permanently',url:to},location:to});
 // A non-redirect answer is as without the option.
 expect(await app.installationCall(9,'GET','/repos/octo/project/issues/7',undefined,undefined,{redirect:'report'})).toEqual({status:200,body:{number:7}});
 const reads=gh.calls.filter(c=>!c.url.includes('access_tokens'));
 expect(reads.map(c=>[c.url.replace('https://api.github.com',''),c.redirect])).toEqual([
  ['/repos/octo/project/issues/6','error'],['/repos/octo/project/issues/6','manual'],['/repos/octo/project/issues/7','manual'],
 ]);
 // Nothing went to the redirect's target.
 expect(gh.calls.some(c=>c.url.includes('/repositories/'))).toBe(false);
});

test('installationCall asks before once the token is there, right before the request, and sends nothing when it throws',async()=>{
 const gh=fakeGitHub(),path='/repos/octo/project/pulls/1/merge';
 gh.routes.set(path,()=>Response.json({merged:true}));
 const app=githubApp({appId:7,privateKey:pem,fetch:gh.fetch,now:gh.now});
 const sent=()=>gh.calls.map(c=>c.url.replace('https://api.github.com',''));
 const seen:string[][]=[];
 const stop=()=>{seen.push(sent());throw Error('stopped')};
 await expect(app.installationCall(9,'PUT',path,{},undefined,{before:stop})).rejects.toThrow('stopped');
 const token='/app/installations/9/access_tokens';
 expect(seen).toEqual([[token]]);
 expect(sent()).toEqual([token]);
 expect(await app.installationCall(9,'PUT',path,{},undefined,{before:()=>{seen.push(sent())}})).toEqual({status:200,body:{merged:true}});
 expect(seen).toEqual([[token],[token]]);
 expect(sent()).toEqual([token,path]);
});

test('installationLog follows GitHub\'s redirect without the token, keeps the tail, and returns GitHub\'s own refusal',async()=>{
 const gh=fakeGitHub();
 const where='https://blob.test/job/5?sig=abc';
 gh.routes.set('/repos/octo/project/actions/jobs/5/logs',()=>new Response(null,{status:302,headers:{location:where}}));
 gh.routes.set(where,()=>new Response(new ReadableStream({start(c){for(let i=0;i<50;i++)c.enqueue(new TextEncoder().encode(`line ${i}\n`));c.close()}})));
 gh.routes.set('/repos/octo/project/actions/jobs/6/logs',()=>Response.json({message:'Resource not accessible by integration'},{status:403}));
 const app=githubApp({appId:7,privateKey:pem,fetch:gh.fetch,now:gh.now});
 const got=await app.installationLog!(9,'/repos/octo/project/actions/jobs/5/logs',24);
 expect(got).toEqual({status:200,text:'line 47\nline 48\nline 49\n',truncated:true});
 expect(await app.installationLog!(9,'/repos/octo/project/actions/jobs/5/logs',24,true)).toEqual({...got,start:'line 0\nline 1\nline 2\nlin'});
 // The scan sees every byte once, without the log being held.
 const seen:number[]=[];
 expect(await app.installationLog!(9,'/repos/octo/project/actions/jobs/5/logs',24,false,c=>seen.push(c.length))).toEqual(got);
 expect(seen.reduce((a,b)=>a+b)).toBe(Array.from({length:50},(_,i)=>`line ${i}\n`).join('').length);
 // A log past the read limit is cut: partial says its end was never seen.
 const mib=new Uint8Array(1<<20).fill(10);
 gh.routes.set('/repos/octo/project/actions/jobs/7/logs',()=>new Response(new ReadableStream({pull(c){c.enqueue(mib)}})));
 expect(await app.installationLog!(9,'/repos/octo/project/actions/jobs/7/logs',24)).toMatchObject({status:200,truncated:true,partial:true});
 const download=gh.calls.find(c=>c.url===where)!;
 expect(download.headers.Authorization).toBeUndefined();
 expect(gh.calls.find(c=>c.url.endsWith('/jobs/5/logs'))!).toMatchObject({redirect:'manual'});
 expect(await app.installationLog!(9,'/repos/octo/project/actions/jobs/6/logs',24)).toEqual({status:403,text:null});
});

test('grants are what the token\'s answer said (names and levels only, unknown when not said), and a rate limit says so (#198)',async()=>{
 const said:{permissions?:unknown}[]=[{permissions:{contents:'write',workflows:'write','Bad Key':'write',issues:{deep:1}}},{}];
 const gh=fakeGitHub();
 const fetch=(async(url:string,init:RequestInit)=>{
  if(/access_tokens$/.test(String(url))){const r=await (gh.fetch as any)(url,init);return Response.json({...await r.json(),...said.shift()},{status:201})}
  return gh.fetch(url,init);
 }) as unknown as typeof globalThis.fetch;
 gh.routes.set('/repos/o/r/git/trees',()=>Response.json({message:'API rate limit exceeded'},{status:403,headers:{'x-ratelimit-remaining':'0'}}));
 gh.routes.set('/repos/o/r/git/blobs',()=>Response.json({message:'Resource not accessible by integration'},{status:403}));
 gh.expiresIn=6*60*1000;
 const app=githubApp({appId:1,privateKey:pem,fetch,now:gh.now});
 expect(await app.grants!(9)).toEqual({contents:'write',workflows:'write'});
 expect(await app.installationCall(9,'POST','/repos/o/r/git/trees',{})).toMatchObject({status:403,limited:true});
 expect(await app.installationCall(9,'POST','/repos/o/r/git/blobs',{})).toEqual({status:403,body:{message:'Resource not accessible by integration'}});
 // A new token whose answer says no permissions: unknown, never the last ones.
 gh.advance(2*60*1000);
 expect(await app.grants!(9)).toBeNull();
 expect(new GitHubError(403,'/repos/o/r/git/trees','denied').message).toBe('GitHub response 403 for /repos/o/r/git/trees (Resource not accessible by integration)');
});

test('a token request GitHub refused for a rate limit says so, any other refusal does not (#198)',async()=>{
 const answers=[
  Response.json({message:'Forbidden'},{status:403,headers:{'x-ratelimit-remaining':'0'}}),
  Response.json({message:'You have exceeded a secondary rate limit'},{status:403}),
  Response.json({message:'Slow down'},{status:429}),
  Response.json({message:'Server Error'},{status:502}),
  Response.json({message:'Forbidden'},{status:403}),
 ];
 const app=githubApp({appId:1,privateKey:pem,fetch:(async()=>answers.shift()!) as unknown as typeof globalThis.fetch});
 const said=[];
 while(answers.length){
  const e=await app.installationCall(9,'GET','/repos/o/r').catch(e=>e);
  expect(e).toBeInstanceOf(GitHubError);
  said.push([e.status,e.why,isTransient(e)]);
 }
 expect(said).toEqual([[403,'limited',true],[403,'limited',true],[429,'limited',true],[502,undefined,true],[403,undefined,false]]);
});

test('a request GitHub never answered is marked so, its message unchanged; an answer is not (#198)',async()=>{
 const gh=fakeGitHub();
 let cut=false;
 const fetch=(async(url:string,init:RequestInit)=>{
  if(cut&&!/access_tokens$/.test(String(url)))throw Error('connection reset');
  return gh.fetch(url,init);
 }) as unknown as typeof globalThis.fetch;
 gh.routes.set('/repos/o/r/git/trees',()=>Response.json({message:'Server Error'},{status:502}));
 const app=githubApp({appId:1,privateKey:pem,fetch,now:gh.now});
 expect(await app.installationCall(9,'POST','/repos/o/r/git/trees',{})).toMatchObject({status:502});
 cut=true;
 const e=await app.installationCall(9,'POST','/repos/o/r/git/trees',{}).catch(e=>e);
 expect(e).toBeInstanceOf(Error);
 expect(e.message).toBe('connection reset');
 expect(isUnanswered(e)).toBe(true);
 expect(isUnanswered(Error('A directory of the repository is too large to read'))).toBe(false);
});

test('nothing is read twice: what a SHA names is asked for once, the rest with its ETag, and a changed answer replaces the one kept',async()=>{
 const gh=fakeGitHub(),sha='a'.repeat(40),lines:Record<string,unknown>[]=[];
 let head='one';
 gh.routes.set(`/repos/o/p/git/trees/${sha}`,()=>Response.json({sha,tree:[]}));
 gh.routes.set('/repos/o/p/commits/dev',c=>c.headers['If-None-Match']===`"${head}"`?new Response(null,{status:304}):Response.json({sha:head},{headers:{etag:`"${head}"`,'x-ratelimit-remaining':'41'}}));
 const app=githubApp({appId:7,privateKey:pem,fetch:gh.fetch,now:gh.now,log:l=>lines.push(l)});
 const tree=()=>app.installationCall(9,'GET',`/repos/o/p/git/trees/${sha}`,undefined,undefined,{once:true}),dev=()=>app.installationCall(9,'GET','/repos/o/p/commits/dev');
 const of=(path:string)=>gh.calls.filter(c=>c.url.endsWith(path)).length;
 // Several at once, and later: one request.
 for(const r of await Promise.all([tree(),tree(),tree()]))expect(r).toEqual({status:200,body:{sha,tree:[]}});
 expect((await tree()).status).toBe(200);
 expect(of(sha)).toBe(1);
 // Another installation may not see it: it asks for itself.
 await app.installationCall(8,'GET',`/repos/o/p/git/trees/${sha}`,undefined,undefined,{once:true});
 expect(of(sha)).toBe(2);
 // Who does not say once asks GitHub.
 await app.installationCall(9,'GET',`/repos/o/p/git/trees/${sha}`);
 expect(of(sha)).toBe(3);
 expect((await dev()).body).toEqual({sha:'one'});
 expect(await dev()).toEqual({status:200,body:{sha:'one'}});
 head='two';
 expect((await dev()).body).toEqual({sha:'two'});
 expect((await dev()).body).toEqual({sha:'two'});
 expect(of('/commits/dev')).toBe(4);
 gh.advance(3600_000);
 await dev();
 expect(lines).toEqual([{level:'info',job:'github',sent:expect.any(Number),saved:5,refused:0,left:41,most:expect.objectContaining({'GET /git/trees/*':3,'GET /commits/*':2})}]);
});

test('what was read is kept up to a bound, and an answer that failed is not kept',async()=>{
 const gh=fakeGitHub(),shas=['a','b','c','d','e'].map(x=>x.repeat(40));
 for(const s of shas)gh.routes.set(`/repos/o/p/git/blobs/${s}`,()=>Response.json({content:'x'.repeat(200)}));
 const app=githubApp({appId:7,privateKey:pem,fetch:gh.fetch,now:gh.now,keepBytes:900});
 const read=(s:string)=>app.installationCall(9,'GET',`/repos/o/p/git/blobs/${s}`,undefined,undefined,{once:true}),of=(s:string)=>gh.calls.filter(c=>c.url.endsWith(s)).length;
 for(const s of shas)await read(s);
 await read(shas[4]!);await read(shas[0]!);
 expect([of(shas[4]!),of(shas[0]!)]).toEqual([1,2]);
 const gone='f'.repeat(40);
 expect((await read(gone)).status).toBe(404);
 gh.routes.set(`/repos/o/p/git/blobs/${gone}`,()=>Response.json({content:''}));
 expect((await read(gone)).status).toBe(200);
});
