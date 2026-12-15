import {test,expect} from 'bun:test';
import {check,codes} from '../shared/bus';
import {machineId} from '../node/machine';
import {startHub,type StartedHub} from './testing';

// A reinstall gives a node a new key: on the same machine (ready's machine) the hub takes the new
// pin as the old one's replacement and hides the old; a node's owner or an operator forgets one.

const repo='octo/project';
async function offline(h:StartedHub,pin:string){
 for(let i=0;i<100&&h.db.query<{online:number},[string]>('SELECT online FROM node WHERE pin=?').get(pin)?.online;i++)await Bun.sleep(10);
}
async function world(){
 const h=await startHub({operators:['Boss']});
 h.hub.coord.addProject(repo);
 const people={worker:h.signIn('worker',501),boss:h.signIn('boss',602),stranger:h.signIn('stranger',603)};
 return {h,people};
}

test('ready takes a machine id, refuses a raw host name',()=>{
 const id=machineId('worker','laptop');
 expect(id).toMatch(/^[0-9a-f]{64}$/);
 expect(machineId('Worker','laptop')).toBe(id);
 expect(machineId('worker','desktop')).not.toBe(id);
 expect(check.ready({agents:1,projects:'all',machine:id})).not.toBeNull();
 expect(check.ready({agents:1,projects:'all',machine:'laptop'})).toBeNull();
 expect(check['nodes.list'](undefined)).toEqual({});
 expect(check['nodes.list']({replaced:'yes'})).toBeNull();
});

test('a reinstall on the same machine replaces the old node; another machine of the same person does not',async()=>{
 const {h,people}=await world();
 try{
  const here=machineId('worker','laptop'),there=machineId('worker','desktop');
  const old=h.pairNode({login:'worker',id:501}),other=h.pairNode({login:'worker',id:501}),stranger=h.pairNode({login:'someone',id:777});
  const a=await h.connect(old);await a.request('ready',{agents:1,projects:'all',name:'c1',machine:here});
  // A task left open on the old node goes back to the queue when it is replaced.
  const id=h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix it',authorId:42}).id;
  await a.next('task.assign');
  const s=await h.connect(stranger);await s.request('ready',{agents:0,projects:'all',machine:here});
  const o=await h.connect(other);await o.request('ready',{agents:0,projects:'all',machine:there});
  await a.close();await offline(h,old.pin);await s.close();await offline(h,stranger.pin);await o.close();await offline(h,other.pin);
  // Simulate an attempt the hub still counts (as after a crash): the replacement releases it.
  h.db.run("UPDATE attempt SET outcome=NULL,ended_at=NULL,reason=NULL WHERE task=?",[id]);
  h.db.run("UPDATE task SET state='assigned' WHERE id=?",[id]);
  const fresh=h.pairNode({login:'worker',id:501});
  const b=await h.connect(fresh);await b.request('ready',{agents:0,projects:'all',name:'c2',machine:here});
  const row=h.db.query<{replaced_by:string|null},[string]>('SELECT replaced_by FROM node WHERE pin=?');
  expect(row.get(old.pin)!.replaced_by).toBe(fresh.pin);
  // Another person's node with the same id, and this person's other machine, are untouched.
  expect(row.get(stranger.pin)!.replaced_by).toBeNull();
  expect(row.get(other.pin)!.replaced_by).toBeNull();
  expect(h.db.query('SELECT outcome,reason FROM attempt WHERE task=?').get(id)).toEqual({outcome:'lost',reason:'replaced by a new node on the same machine'});
  // The attempt keeps the person's credit.
  expect(h.db.query('SELECT account FROM attempt WHERE task=?').get(id)).toEqual({account:501});
  const worker=await h.board(people.worker);
  const pins=(await worker.request('nodes.list')).nodes.map((n:any)=>n.pin);
  expect(pins.sort()).toEqual([fresh.pin,other.pin].sort());
  const all=(await worker.request('nodes.list',{replaced:true})).nodes;
  expect(all.find((n:any)=>n.pin===old.pin)).toMatchObject({replaced_by:fresh.pin,online:false});
  const detail=await worker.request('node.get',{pin:old.pin});
  expect(detail.history.map((e:any)=>e.type)).toContain('node.replaced');
  expect(detail.mine).toBe(true);
  // Back again under its old key, the old node shows again (and the new one, now offline, is replaced).
  await b.close();await offline(h,fresh.pin);
  const again=await h.connect(old);await again.request('ready',{agents:0,projects:'all',machine:here});
  expect(row.get(old.pin)!.replaced_by).toBeNull();
  expect(row.get(fresh.pin)!.replaced_by).toBe(old.pin);
 }finally{await h.stop()}
});

test('a node without a machine id is never replaced',async()=>{
 const {h}=await world();
 try{
  const old=h.pairNode({login:'worker',id:501}),fresh=h.pairNode({login:'worker',id:501});
  const a=await h.connect(old);await a.request('ready',{agents:0,projects:'all'});
  await a.close();await offline(h,old.pin);
  const b=await h.connect(fresh);await b.request('ready',{agents:0,projects:'all',machine:machineId('worker','laptop')});
  expect(h.db.query('SELECT replaced_by FROM node WHERE pin=?').get(old.pin)).toEqual({replaced_by:null});
 }finally{await h.stop()}
});

test('its owner or an operator forgets an offline node; nobody forgets an online one',async()=>{
 const {h,people}=await world();
 try{
  const gone=h.pairNode({login:'worker',id:501}),live=h.pairNode({login:'worker',id:501});
  const a=await h.connect(gone);await a.request('ready',{agents:0,projects:'all'});
  const l=await h.connect(live);await l.request('ready',{agents:0,projects:'all'});
  await a.close();await offline(h,gone.pin);
  const worker=await h.board(people.worker),boss=await h.board(people.boss),stranger=await h.board(people.stranger);
  await expect(stranger.request('node.forget',{pin:gone.pin})).rejects.toMatchObject({code:codes.method});
  await expect((await h.board()).request('node.forget',{pin:gone.pin})).rejects.toMatchObject({code:codes.denied});
  await expect(worker.request('node.forget',{pin:live.pin})).rejects.toMatchObject({message:expect.stringContaining('online')});
  await expect(boss.request('node.forget',{pin:live.pin})).rejects.toMatchObject({message:expect.stringContaining('online')});
  expect(await worker.request('node.forget',{pin:gone.pin})).toEqual({pin:gone.pin,forgotten:true,released:[]});
  expect((await worker.request('nodes.list')).nodes.map((n:any)=>n.pin)).toEqual([live.pin]);
  expect((await boss.request('nodes.list',{replaced:true})).nodes.find((n:any)=>n.pin===gone.pin).forgotten_at).toBeGreaterThan(0);
  expect((await boss.request('node.get',{pin:gone.pin})).history.map((e:any)=>e.type)).toContain('node.forgotten');
  // An operator may forget anyone's; forgetting again changes nothing.
  expect(await boss.request('node.forget',{pin:gone.pin})).toMatchObject({forgotten:true});
  expect(h.db.query("SELECT COUNT(*) AS n FROM event WHERE type='node.forgotten'").get()).toEqual({n:1});
  // Back online, it shows again.
  const back=await h.connect(gone);await back.request('ready',{agents:0,projects:'all'});
  expect((await worker.request('nodes.list')).nodes.map((n:any)=>n.pin).sort()).toEqual([gone.pin,live.pin].sort());
 }finally{await h.stop()}
});
