import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {createHash,generateKeyPairSync,randomBytes} from 'node:crypto';
import {createCoordinator} from './server';
import {listProjects} from './registry';

const pem=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs1'}).toString();
const verifier=createHash('sha256').update(randomBytes(32).toString('hex')).digest('hex');
const origin='https://kinetic.example.test';
const TOKEN='ghs_never_logged_token';
const BASE='a'.repeat(40),HEAD='b'.repeat(40);
const diff='diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n';
const pr={number:3,state:'open',draft:false,user:{id:501},changed_files:1,additions:1,deletions:1,
 base:{sha:BASE,repo:{id:10,full_name:'octo/proj',private:false}},head:{sha:HEAD,repo:{private:false}}};

function fakeGitHub(){
 const calls:string[]=[];
 const state={down:false,gate:Promise.resolve() as Promise<void>};
 const fetch=(async(url:string,init:RequestInit)=>{
  const path=String(url).replace('https://api.github.com','');
  calls.push(path);
  // Like real fetch, a pending request rejects when its signal aborts.
  await Promise.race([state.gate,new Promise((_,reject)=>{
   if(init.signal?.aborted)reject(init.signal.reason);
   init.signal?.addEventListener('abort',()=>reject(init.signal!.reason));
  })]);
  if(state.down)return Response.json({message:'Server Error'},{status:502});
  if(path==='/app/installations/7/access_tokens')return Response.json({token:TOKEN,expires_at:new Date(Date.now()+3600_000).toISOString()},{status:201});
  if(path.startsWith('/app/installations?'))return Response.json([{id:7}]);
  if(path.startsWith('/installation/repositories?'))return Response.json({total_count:1,repositories:[{id:10,full_name:'octo/proj',private:false,archived:false}]});
  if(path.startsWith('/repos/octo/proj/issues?'))return Response.json([{number:3,pull_request:{}}]);
  if(path==='/repos/octo/proj/pulls/3')return Response.json(pr);
  if(path.startsWith('/repos/octo/proj/compare/'))return new Response(diff);
  return Response.json({message:'Not Found'},{status:404});
 }) as unknown as typeof globalThis.fetch;
 return {fetch,calls,state};
}

function setup(every?:{sync?:number,intake?:number}){
 const db=new Database(':memory:');const lines:Record<string,unknown>[]=[];
 const gh=fakeGitHub();
 const handle=createCoordinator({db,origin,verifier,log:l=>lines.push(l),githubApp:{appId:1,privateKey:pem,fetch:gh.fetch,every}});
 return {db,lines,gh,handle,scheduler:handle.scheduler!};
}

test('without the app there is no scheduler, and requests are served as before',async()=>{
 const handle=createCoordinator({db:new Database(':memory:'),origin,verifier,log:()=>{}});
 expect(handle.scheduler).toBeNull();
 expect((await handle(new Request(origin+'/healthz'),'203.0.113.1')).status).toBe(200);
});

test('a triggered sync and intake log one line of counts each, without tokens',async()=>{
 const {db,lines,scheduler}=setup();
 expect(await scheduler.sync()).toEqual({installations:1,repositories:1,active:1,deactivated:0});
 expect(listProjects(db)).toEqual([{repoId:10,fullName:'octo/proj',installationId:7}]);
 expect(await scheduler.intake()).toMatchObject({projects:1,seen:1,added:1,existing:0,skipped:0,failed:0});
 expect(db.query('SELECT repo,number,head,author_id FROM work').all()).toEqual([{repo:'octo/proj',number:3,head:HEAD,author_id:501}]);
 expect(lines).toHaveLength(2);
 expect(lines[0]).toMatchObject({level:'info',job:'sync',installations:1,repositories:1,active:1,deactivated:0});
 expect(lines[1]).toMatchObject({level:'info',job:'intake',seen:1,added:1});
 expect(typeof lines[0]!.ms).toBe('number');
 expect(JSON.stringify(lines)).not.toContain(TOKEN);
 await scheduler.stop();
});

test('a failed run is logged and returns null; concurrent triggers share one run',async()=>{
 const {lines,gh,scheduler}=setup();
 gh.state.down=true;
 expect(await scheduler.sync()).toBeNull();
 expect(lines.at(-1)).toMatchObject({level:'error',job:'sync',error:'GitHub response 502 for /app/installations?per_page=100&page=1'});
 gh.state.down=false;
 let open=()=>{};gh.state.gate=new Promise<void>(r=>{open=r});
 const before=gh.calls.length;
 const runs=[scheduler.sync(),scheduler.sync()];
 await Bun.sleep(5);open();
 const [a,b]=await Promise.all(runs);
 expect(a).toEqual(b);
 expect(gh.calls.slice(before).filter(c=>c.startsWith('/app/installations?'))).toHaveLength(1);
 expect(JSON.stringify(lines)).not.toContain(TOKEN);
 await scheduler.stop();
});

test('started loops sync first, then intake, repeat, and stop for good',async()=>{
 const {lines,gh,scheduler}=setup({sync:30,intake:10});
 scheduler.start();
 scheduler.start();
 const deadline=Date.now()+5000;
 while(Date.now()<deadline&&(lines.filter(l=>l.job==='sync').length<2||lines.filter(l=>l.job==='intake').length<3))await Bun.sleep(5);
 const order=lines.filter(l=>l.job!=='publish');
 expect(order[0]).toMatchObject({job:'sync'});
 expect(order[1]).toMatchObject({job:'intake',added:1});
 // Publishing runs alongside intake and, with nothing finished, posts nothing.
 expect(lines.filter(l=>l.job==='publish').every(l=>l.level==='info'&&l.posted===0)).toBe(true);
 expect(lines.filter(l=>l.job==='intake').slice(1).every(l=>l.existing===1&&l.added===0)).toBe(true);
 // Stopping mid-run aborts the requests, waits for the run, and schedules nothing more.
 gh.state.gate=new Promise(()=>{});
 await Bun.sleep(40);
 await scheduler.stop();
 const count=lines.length;
 await Bun.sleep(80);
 expect(lines.length).toBe(count);
 expect(await scheduler.intake()).toBeNull();
 expect(lines.every(l=>l.level==='info'||l.level==='error')).toBe(true);
});
