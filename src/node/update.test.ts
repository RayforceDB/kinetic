import {test,expect,afterAll} from 'bun:test';
import {Rdb} from './rdb';
import {generateKeyPairSync} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {check} from '../shared/bus';
import {fakeBus} from './fake-bus';
import {fixtureRepo,fakeAgents,assignment} from './fixtures';
import {startNode} from './node';
import {writeSettings} from './settings';
import {askUpdate,awaitUpdate} from './control';
import {recent} from './activity';
import {describeUpdate,retryFile,setUpdateMode,updateBanner,updateMode,updates,type Retry,type UpdateMode} from './update';
import {updateNone} from './control';

// Updates (update.ts; README, Updates): the node drains, then the host's updater replaces it.

function harness(o:{mode?:UpdateMode,running?:number,drainMs?:number,staleMs?:number,retryMs?:number,retry?:{read():Retry|null,write(r:Retry|null):void},now?:number}={}){
 let mode=o.mode??'auto',running=o.running??0,now=o.now??1_000_000,handedBack=0;
 const lines:string[]=[];
 const u=updates({current:'1.0.3',mode:()=>mode,running:()=>running,drained:async()=>{},handBack:()=>{handedBack++;running=0;u.idle()},
  changed:()=>{},log:s=>lines.push(s),now:()=>now,drainMs:o.drainMs??60_000,staleMs:o.staleMs??60_000,retryMs:o.retryMs,retry:o.retry});
 return {u,lines,set:(m:UpdateMode)=>{mode=m},run:(n:number)=>{running=n},tick:(ms:number)=>{now+=ms},handedBack:()=>handedBack};
}
const tick=()=>Bun.sleep(5);

test('a newer release is announced once; with an updater attached and automatic updates, the idle node asks to be replaced',async()=>{
 const t=harness();
 t.u.latest('1.0.3');
 expect(t.u.ready()).toEqual({mode:'auto',updater:false,state:'current'});
 t.u.latest('1.0.4');t.u.latest('1.0.4');
 expect(t.lines.filter(l=>l.includes('1.0.4 is available'))).toHaveLength(1);
 // No updater: nothing drains, the node keeps working and says how to update.
 expect(t.u.accepting()).toBe(true);
 expect(t.u.ready()).toEqual({mode:'auto',updater:false,state:'available',to:'1.0.4'});
 expect(describeUpdate(t.u.view())).toContain('kinetic up has started the updater');
 expect(updateBanner(t.u.view())).toBe('Kinetic 1.0.4 is available · run kinetic update on this computer');
 const sent:string[]=[];
 t.u.attach(v=>sent.push(v));
 await tick();
 expect(sent).toEqual(['1.0.4']);
 expect(t.u.accepting()).toBe(false);
 expect(t.u.ready()).toEqual({mode:'auto',updater:true,state:'updating',to:'1.0.4'});
 expect(updateBanner(t.u.view())).toContain('the node restarts in a moment');
});

test('busy, it drains: no new work, running tasks finish first, then the updater hears',async()=>{
 const t=harness({running:2});
 const sent:string[]=[];
 const detach=t.u.attach(v=>sent.push(v));
 t.u.latest('1.0.4');
 expect(t.u.ready().state).toBe('draining');
 expect(t.u.reason()).toBe('updating to 1.0.4');
 t.run(1);t.u.idle();await tick();
 expect(sent).toEqual([]);
 t.run(0);t.u.idle();await tick();
 expect(sent).toEqual(['1.0.4']);
 detach();
});

test('tasks that run past the limit are handed back with their work',async()=>{
 const t=harness({running:1,drainMs:20});
 const sent:string[]=[];
 t.u.attach(v=>sent.push(v));t.u.latest('1.0.4');
 await Bun.sleep(60);
 expect(t.handedBack()).toBe(1);
 expect(sent).toEqual(['1.0.4']);
 expect(t.lines.some(l=>l.includes('handing them back'))).toBe(true);
});

test('automatic updates off: it only says so; the owner and the updater going away decide',async()=>{
 const t=harness({mode:'off',running:1});
 const sent:string[]=[];
 const detach=t.u.attach(v=>sent.push(v));
 t.u.latest('1.0.4');
 expect(t.u.ready()).toEqual({mode:'off',updater:true,state:'available',to:'1.0.4'});
 expect(updateBanner(t.u.view())).toBe('Kinetic 1.0.4 is available · U to update now · automatic updates are off');
 // An operator may not update it while its owner keeps updates off.
 expect(t.u.remote('1.0.4','boss')).toMatchObject({ok:false});
 expect(t.u.accepting()).toBe(true);
 // The owner presses U: it drains.
 expect(t.u.request('asked by the owner')).toMatchObject({ok:true});
 expect(t.u.ready().state).toBe('draining');
 // The updater goes away before it is idle: back to work.
 detach();
 expect(t.u.accepting()).toBe(true);
 expect(t.u.ready()).toEqual({mode:'off',updater:false,state:'available',to:'1.0.4'});
 // Without an updater the owner is told what to run instead.
 expect(t.u.request('asked by the owner')).toMatchObject({ok:false,text:expect.stringContaining('kinetic update')});
});

test('an operator asks; with updates automatic it drains. A host that never replaces it gives the node back to work, then waits before trying again',async()=>{
 const t=harness({mode:'off',staleMs:20,retryMs:3600_000});
 const sent:string[]=[];
 t.u.attach(v=>sent.push(v));
 expect(t.u.remote('1.0.3','boss')).toMatchObject({ok:false,text:'Already on Kinetic 1.0.3'});
 t.set('auto');
 expect(t.u.remote('1.0.4','boss')).toMatchObject({ok:true});
 await tick();
 expect(sent).toEqual(['1.0.4']);
 await Bun.sleep(50);
 expect(t.u.accepting()).toBe(true);
 expect(t.lines.at(-1)).toContain('did not replace this node');
 // Not again at once: an hour of backoff.
 t.u.refresh();
 expect(t.u.accepting()).toBe(true);
 t.tick(3600_001);t.u.refresh();
 expect(t.u.accepting()).toBe(false);
});

test('the updater installed nothing newer: back to work, and that version is left alone for hours, across a restart; a newer one goes ahead',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-update-'));
 // Each harness's drain arms a stale timer (staleMs, a minute here) that writes update-retry into dir:
 // stopped before dir goes, or it makes dir again in a process that lives that long (the full suite).
 const made:ReturnType<typeof harness>[]=[];
 const own=(t:ReturnType<typeof harness>)=>(made.push(t),t);
 try{
  const keep=retryFile(dir);
  const t=own(harness({retryMs:6*3600_000,retry:keep}));
  const sent:string[]=[];
  t.u.attach(v=>sent.push(v));
  t.u.latest('1.0.5');await tick();
  expect(sent).toEqual(['1.0.5']);
  expect(t.u.ready().state).toBe('updating');
  // The updater installed 1.0.4, GitHub's latest: nothing newer than what runs.
  expect(t.u.none('1.0.3')).toMatchObject({ok:true});
  expect(t.u.accepting()).toBe(true);
  expect(t.lines.at(-1)).toContain('found no Kinetic 1.0.5 to install');
  expect(keep.read()).toMatchObject({version:'1.0.5'});
  // The updater attaches again soon: no drain for the same version.
  t.u.attach(v=>sent.push(v));t.u.latest('1.0.5');await tick();
  expect(t.u.accepting()).toBe(true);
  expect(t.u.view()).toMatchObject({state:'available',retry:expect.any(Number)});
  expect(describeUpdate(t.u.view())).toContain('could not be installed yet');
  expect(updateBanner(t.u.view())).toContain('could not be installed yet');
  // Restarted (the pause is kept on disk): still no drain for 1.0.5.
  const again=own(harness({retryMs:6*3600_000,retry:retryFile(dir)}));
  again.u.attach(()=>{});again.u.latest('1.0.5');await tick();
  expect(again.u.accepting()).toBe(true);
  // Six hours later it tries again.
  again.tick(6*3600_000+1);again.u.refresh();
  expect(again.u.accepting()).toBe(false);
  // A newer release does not wait for the pause of another.
  const newer=own(harness({retryMs:6*3600_000,retry:retryFile(dir)}));
  newer.u.attach(()=>{});newer.u.latest('1.0.6');await tick();
  expect(newer.u.accepting()).toBe(false);
 }finally{for(const t of made)t.u.stop();rmSync(dir,{recursive:true,force:true})}
});

test('the mode lives in ~/.kinetic/update, automatic unless off',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-update-'));
 try{
  expect(updateMode(dir)).toBe('auto');
  setUpdateMode(dir,'off');expect(updateMode(dir)).toBe('off');
  setUpdateMode(dir,'auto');expect(updateMode(dir)).toBe('auto');
 }finally{rmSync(dir,{recursive:true,force:true})}
});

// The node itself, on a stand-in hub.
const root=mkdtempSync(join(tmpdir(),'kinetic-node-update-'));
afterAll(()=>rmSync(root,{recursive:true,force:true}));
const {gitBase}=fixtureRepo(root);
const bins=fakeAgents(root);
function node(mode:string,drainMs:number){
 const dir=join(root,`state-${Math.random().toString(36).slice(2)}`);mkdirSync(dir);
 const db=new Rdb({dir:join(dir,'node.rdb')});
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const pub=publicKey.export({format:'der',type:'spki'}).toString('base64');
 db.insert('device',{id:1,account:'a',publicKey:pub,approved:1,login:'octocat',hub:'http://localhost'});
 writeSettings(db,{enabled:true,agents:2});
 const bus=fakeBus({devices:[pub]}),socket=join(dir,'node.sock'),log=mkdtempSync(join(root,'calls-'));
 const n=startNode({db,origin:bus.origin,publicKey:pub,key:privateKey,bins,state:dir,work:join(dir,'work'),gitBase,socket,version:'1.0.3',drainMs,
  env:{FAKE_MODE:mode,FAKE_LOG:log},tools:async()=>({make:'4.4.1'})});
 return {dir,db,bus,n,socket,async close(){await n.stop(3000);bus.stop()}};
}

test('the node drains for an update: it says so in ready, refuses new work, hands back what runs too long, then tells the updater',async()=>{
 const t=node('slow',400);
 try{
  await t.bus.waitFor(g=>g.method==='ready');
  expect((await t.bus.call('task.assign',assignment())).result).toEqual({accepted:true});
  await t.bus.waitFor(g=>g.method==='task.checkpoint');
  // The hub says 1.0.4 is out; the dashboard's U is refused until an updater is attached.
  expect((await t.bus.call('hub.latest',{latest:'1.0.4'})).result).toEqual({ok:true});
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.update?.state==='available');
  expect(t.n.snapshot().update).toMatchObject({current:'1.0.3',latest:'1.0.4',state:'available',updater:false});
  expect(await askUpdate(t.socket)).toMatchObject({ok:false});
  // The host's updater attaches (kinetic await-update): the node drains at once, automatic updates being on.
  const waiting=awaitUpdate(t.socket);
  const draining=await t.bus.waitFor(g=>g.method==='ready'&&g.params.update?.state==='draining');
  expect(check.ready(draining.params)).not.toBeNull();
  expect(draining.params).toMatchObject({agents:0,reason:'updating to 1.0.4',update:{mode:'auto',updater:true,state:'draining',to:'1.0.4'}});
  const refused=await t.bus.call('task.assign',assignment({task:'t2'}));
  expect(refused.error.message).toContain('updating to 1.0.4');
  // The slow task runs past the limit: handed back with its work, then the updater hears.
  expect(await waiting).toEqual({to:'1.0.4'});
  expect(t.bus.got.some(g=>g.method==='task.yield'&&g.params.reason==='stopped')).toBe(true);
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.update?.state==='updating');
  expect(recent(t.db).filter(a=>a.kind==='update').map(a=>a.text).join('\n')).toContain('the host replaces this node with Kinetic 1.0.4');
 }finally{await t.close()}
});

test('an operator\'s request reaches the node; with updates off it is only noted, and the owner can still update now',async()=>{
 const t=node('edit',60_000);
 try{
  setUpdateMode(t.dir,'off');
  await t.bus.waitFor(g=>g.method==='ready');
  const waiting=awaitUpdate(t.socket);
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.update?.updater===true);
  expect((await t.bus.call('node.update',{latest:'1.0.4',by:'boss'})).result).toEqual({ok:true});
  await Bun.sleep(30);
  expect(t.n.snapshot().update).toMatchObject({mode:'off',state:'available'});
  expect(recent(t.db).some(a=>a.kind==='update'&&a.text.includes('automatic updates are off'))).toBe(true);
  // The owner's kinetic update (await-update --now) goes ahead anyway; nothing runs, so at once.
  expect(await awaitUpdate(t.socket,true)).toEqual({to:'1.0.4'});
  expect(await waiting).toEqual({to:'1.0.4'});
  // The updater installed nothing newer (kinetic await-update --none): the node takes work again.
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.update?.state==='updating');
  expect(await updateNone(t.socket,'1.0.3')).toMatchObject({ok:true});
  await t.bus.waitFor(g=>g.method==='ready'&&g.params.update?.state==='available'&&g.params.agents>0);
  expect(t.n.updates.accepting()).toBe(true);
 }finally{await t.close()}
});
