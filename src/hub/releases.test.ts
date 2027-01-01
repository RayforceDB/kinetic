import {test,expect} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {codes} from '../shared/bus';
import {nodeImagePublished,releases} from './releases';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';
import {hostUpdater} from './updater';

// The newest release the hub tells its nodes (README, Updates; HUB.md, Updates).

const hour=3600_000;
function github(tags:{tag:string,published:number}[]){
 let i=0;const asked:string[]=[];
 const f=(async(url:string)=>{asked.push(String(url));const t=tags[Math.min(i++,tags.length-1)]!;
  return Response.json({tag_name:t.tag,published_at:new Date(t.published).toISOString(),draft:false,prerelease:false})}) as unknown as typeof fetch;
 return {fetch:f,asked};
}

test('the latest is the newest settled release on GitHub',async()=>{
 let now=Date.UTC(2026,11,15,12);
 const changes:string[]=[];
 const gh=github([{tag:'v1.0.3',published:now-10*hour},{tag:'v1.0.4',published:now-hour},{tag:'v1.0.4',published:now-hour},{tag:'v1.0.2',published:0},{tag:'garbage',published:0}]);
 const r=releases({current:'1.0.3',url:'https://api.example/latest',fetch:gh.fetch,now:()=>now,onChange:v=>changes.push(v)});
 try{
  // Until GitHub answers the hub knows no latest, not even its own version.
  expect(r.latest()).toBe(null);
  await r.check();
  expect(r.latest()).toBe('1.0.3');
  changes.length=0;
  // Published an hour ago: its images may not be out yet, so it waits until three hours have passed.
  await r.check();
  expect(r.latest()).toBe('1.0.3');
  now+=2*hour+1;
  await r.check();
  expect(r.latest()).toBe('1.0.4');
  expect(changes).toEqual(['1.0.4']);
  // An older release, or a tag that is no version, changes nothing.
  await r.check();await r.check();
  expect(r.latest()).toBe('1.0.4');
  expect(changes).toEqual(['1.0.4']);
  // A node connecting soon after the last answer does not ask again.
  const asked=gh.asked.length;
  r.touch();await Bun.sleep(5);
  expect(gh.asked.length).toBe(asked);
  now+=7*hour;r.touch();await Bun.sleep(5);
  expect(gh.asked.length).toBe(asked+1);
 }finally{r.stop()}
 // Without a URL nothing is asked: the hub's own version is the latest.
 const off=releases({current:'1.0.3',url:null});
 await off.check();
 expect(off.latest()).toBe('1.0.3');
});

test('a release is announced as soon as the registry has its image; three hours only when the registry does not say so',async()=>{
 let now=Date.UTC(2026,11,30,19),say:()=>Promise<boolean>=async()=>false;
 const gh=github([{tag:'v1.0.3',published:now-10*hour},{tag:'v1.0.4',published:now}]),asked:string[]=[],lines:Record<string,unknown>[]=[],changes:string[]=[];
 const r=releases({current:'1.0.3',url:'https://api.example/latest',fetch:gh.fetch,now:()=>now,retryMs:1000,log:l=>lines.push(l),onChange:v=>changes.push(v),published:v=>{asked.push(v);return say()}});
 try{
  await r.check();
  expect(asked).toEqual([]);   // long out: nothing to ask
  await r.check();
  expect(r.latest()).toBe('1.0.3');
  // Asked again by itself, soon.
  say=async()=>true;
  for(let i=0;i<300&&r.latest()!=='1.0.4';i++)await Bun.sleep(10);
  expect(changes).toEqual(['1.0.3','1.0.4']);
  expect(asked).toEqual(['1.0.4','1.0.4']);
 }finally{r.stop()}
 // A registry that does not answer holds nobody back for longer than before.
 const down=releases({current:'1.0.3',url:'https://api.example/latest',fetch:github([{tag:'v1.0.4',published:now}]).fetch,now:()=>now,log:l=>lines.push(l),published:async()=>{throw Error('no answer')}});
 try{
  await down.check();expect(down.latest()).toBe(null);
  expect(lines).toContainEqual({level:'warn',job:'releases',error:'no answer'});
  now+=3*hour+1;await down.check();expect(down.latest()).toBe('1.0.4');
 }finally{down.stop()}
});

test('the registry: an image there, one not there yet, and trouble',async()=>{
 const registry=(status:number,token=200)=>{
  const calls:[string,RequestInit|undefined][]=[];
  const f=(async(url:string,init?:RequestInit)=>{calls.push([url,init]);return url.includes('/token')?Response.json({token:'t'},{status:token}):new Response(null,{status})}) as unknown as typeof fetch;
  return {f,calls};
 };
 const ok=registry(200);
 expect(await nodeImagePublished('1.0.4',ok.f)).toBe(true);
 expect(ok.calls[1]![0]).toBe('https://ghcr.io/v2/rayforcedb/kinetic-node/manifests/1.0.4');
 expect(ok.calls[1]![1]).toMatchObject({method:'HEAD',headers:{authorization:'Bearer t'}});
 expect(await nodeImagePublished('1.0.4',registry(404).f)).toBe(false);
 await expect(nodeImagePublished('1.0.4',registry(500).f)).rejects.toThrow('500');
 await expect(nodeImagePublished('1.0.4',registry(200,429).f)).rejects.toThrow('429');
});

test('a hub deployed before its own release is announced only once GitHub has published it and it settled',async()=>{
 // Production: the hub ran 1.0.5 while GitHub's latest was still 1.0.4. Announcing 1.0.5 sent a
 // node to its updater, which installed GitHub's latest (1.0.4), found nothing newer and slept.
 let now=Date.UTC(2026,11,15,22);
 const changes:string[]=[];
 const gh=github([{tag:'v1.0.4',published:now-48*hour},{tag:'v1.0.5',published:now+hour},{tag:'v1.0.5',published:now+hour}]);
 const r=releases({current:'1.0.5',url:'https://api.example/latest',fetch:gh.fetch,now:()=>now,onChange:v=>changes.push(v)});
 try{
  expect(r.latest()).toBe(null);
  await r.check();
  expect(r.latest()).toBe('1.0.4');
  // Released an hour later: still settling, so 1.0.4 stays the latest.
  now+=2*hour;await r.check();
  expect(r.latest()).toBe('1.0.4');
  now+=3*hour;await r.check();
  expect(r.latest()).toBe('1.0.5');
  expect(changes).toEqual(['1.0.4','1.0.5']);
 }finally{r.stop()}
 // GitHub never answers: nothing is announced.
 const down=releases({current:'1.0.5',url:'https://api.example/latest',fetch:(async()=>new Response('',{status:503})) as unknown as typeof fetch});
 try{await down.check();expect(down.latest()).toBe(null)}finally{down.stop()}
});

test('nodes hear the latest release, see which nodes are outdated, and operators ask one to update',async()=>{
 const fake=fakeGitHub();
 let tag='v1.0.4';
 const f=(async()=>Response.json({tag_name:tag,published_at:'2020-01-01T00:00:00Z'})) as unknown as typeof fetch;
 const h=await startHub({fake,operators:['Boss'],releases:{current:'1.0.3',fetch:f}});
 try{
  await h.hub.releases.check();
  const old=h.pairNode({login:'worker',id:501,name:'laptop'}),fresh=h.pairNode({login:'other',id:502});
  const a=await h.connect(old),b=await h.connect(fresh);
  expect((await a.hello as any).latest).toBe('1.0.4');
  await a.request('ready',{agents:1,projects:'all',name:'atlas',version:'1.0.3',update:{mode:'auto',updater:true,state:'available',to:'1.0.4'}});
  await b.request('ready',{agents:1,projects:'all',version:'1.0.4',update:{mode:'auto',updater:true,state:'current'}});
  const boss=await h.board(h.signIn('boss',602)),worker=await h.board(h.signIn('worker',501));
  const list=(await boss.request('nodes.list')).nodes;
  const card=(pin:string)=>list.find((n:any)=>n.pin===pin);
  expect(card(old.pin)).toMatchObject({version:'1.0.3',latest:'1.0.4',update_available:true,update:{mode:'auto',updater:true,state:'available',to:'1.0.4'},updated:null});
  expect(card(fresh.pin)).toMatchObject({version:'1.0.4',update_available:false});
  // The owner sees it too; the brain counts outdated nodes.
  expect((await worker.request('nodes.list')).nodes[0]).toMatchObject({pin:old.pin,update_available:true});
  const cap=await h.tool(h.token('brain'),'capacity');
  expect(cap).toMatchObject({latest:'1.0.4',nodes_outdated:1});
  expect(cap.nodes.find((n:any)=>n.pin===old.pin)).toMatchObject({version:'1.0.3',outdated:true,updating:false});
  // Only operators ask a node to update; the node hears it with the version and who asked.
  await expect(worker.request('node.update',{pin:old.pin})).rejects.toMatchObject({code:codes.denied});
  expect(await boss.request('node.update',{pin:old.pin})).toMatchObject({pin:old.pin,latest:'1.0.4',sent:true});
  expect(await a.next('node.update')).toEqual({latest:'1.0.4',by:'boss'});
  const history=(await boss.request('node.get',{pin:old.pin})).history;
  expect(history[0]).toMatchObject({type:'node.update',data:{latest:'1.0.4',by:{login:'boss'}}});
  // A newer release while they are connected: every node hears it at once.
  tag='v1.1.0';
  await h.hub.releases.check();
  expect(await a.next('hub.latest')).toEqual({latest:'1.1.0'});
  expect(await b.next('hub.latest')).toEqual({latest:'1.1.0'});
  // The node comes back on the new version: the board says it was updated, and from what.
  a.ws.close();await Bun.sleep(30);
  const again=await h.connect(old);
  await again.request('ready',{agents:1,projects:'all',name:'atlas',version:'1.1.0',update:{mode:'auto',updater:true,state:'current'}});
  expect((await boss.request('nodes.list')).nodes.find((n:any)=>n.pin===old.pin)).toMatchObject({version:'1.1.0',update_available:false,updated:{from:'1.0.3'}});
 }finally{await h.stop()}
});

test('an operator who looks at the hub\'s updates sees a release that came out since the last check, asked for once',async()=>{
 let now=Date.UTC(2026,11,31,12);
 const gh=github([{tag:'v1.0.3',published:now-10*hour},{tag:'v1.0.4',published:now-4*hour}]);
 const dir=mkdtempSync(join(tmpdir(),'kinetic-look-'));
 const r=releases({current:'1.0.3',url:'https://api.example/latest',fetch:gh.fetch,now:()=>now});
 const updates=hostUpdater({dir,current:'1.0.3',latest:r.latest,look:r.look,now:()=>now});
 const h=await startHub({operators:['boss'],updates});
 try{
  await r.check();
  now+=3*60_000;
  const boss=await h.board(h.signIn('boss',1)),brain=createToken(h.db,'brain',Date.now(),'brain');
  expect(await boss.request('hub.update.status',{})).toMatchObject({running:'1.0.3',target:'1.0.4'});
  expect(await h.tool(brain,'hub_update_status')).toMatchObject({target:'1.0.4'});
  expect(gh.asked.length).toBe(2);
  // Read in a loop for an hour: half of what GitHub allows.
  for(let s=0;s<3600;s+=20){now+=20_000;await r.look()}
  expect(gh.asked.length).toBeLessThanOrEqual(32);
 }finally{r.stop();await h.stop();rmSync(dir,{recursive:true,force:true})}
});
