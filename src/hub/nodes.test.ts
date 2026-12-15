import {test,expect} from 'bun:test';
import {check,codes} from '../shared/bus';
import {fakeGitHub,startHub} from './testing';

// The board's Nodes view (HUB.md, The board): operators see every node, a person their own, nobody
// else any; operators hold a node and release what it runs.

const repo='octo/project';
async function world(){
 const fake=fakeGitHub();
 fake.addRepo(7,{id:100,full_name:repo});
 const h=await startHub({fake,operators:['Boss']});
 h.db.run('INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (100,?,7,1,0)',[repo]);
 h.hub.coord.addProject(repo);
 const mine=h.pairNode({login:'worker',id:501,name:'laptop'}),theirs=h.pairNode({login:'other',id:502});
 const a=await h.connect(mine),b=await h.connect(theirs);
 await a.request('ready',{agents:1,projects:'all',name:'atlas',version:'1.0.0',limit:2,paused:false,reason:'daily cap reached',
  agents_detail:[{name:'claude',state:'ready',running:0},{name:'codex',state:'quota',until:1900000000000,running:0}]});
 await b.request('ready',{agents:1,projects:[repo]});
 const people={worker:h.signIn('worker',501),boss:h.signIn('boss',602),stranger:h.signIn('stranger',603)};
 return {h,a,b,mine,theirs,people};
}

test('ready carries what the Nodes view shows, and refuses what does not fit',()=>{
 const r={agents:1,projects:'all',name:'atlas',version:'1.0.0',limit:2,paused:true,reason:'paused',agents_detail:[{name:'claude',state:'quota',until:0,running:1,model:'opus'}]};
 expect(check.ready(r)).not.toBeNull();
 expect(check.ready({agents:1,projects:'all'})).not.toBeNull();
 expect(check.ready({...r,agents_detail:[{name:'claude',state:'sleepy'}]})).toBeNull();
 expect(check.ready({...r,name:'x'.repeat(65)})).toBeNull();
 expect(check.ready({...r,limit:33})).toBeNull();
 expect(check.ready({...r,paused:'yes'})).toBeNull();
});

test('who sees which nodes: operators all, a person their own, anonymous none',async()=>{
 const {h,mine,theirs,people}=await world();
 try{
  await expect((await h.board()).request('nodes.list')).rejects.toMatchObject({code:codes.denied});
  const worker=await h.board(people.worker),boss=await h.board(people.boss),stranger=await h.board(people.stranger);
  const own=await worker.request('nodes.list');
  expect(own.operator).toBe(false);
  expect(own.nodes.map((n:any)=>n.pin)).toEqual([mine.pin]);
  expect(own.nodes[0]).toMatchObject({login:'worker',device:'laptop',name:'atlas',version:'1.0.0',protocol:'kinetic.bus.v1',online:true,hold:false,
   agents:1,limit:2,reason:'daily cap reached',projects:'all',agents_detail:[{name:'claude',state:'ready'},{name:'codex',state:'quota',until:1900000000000}],running:[]});
  expect(own.nodes[0].connected_at).toBeGreaterThan(0);
  expect((await stranger.request('nodes.list')).nodes).toEqual([]);
  expect((await boss.request('nodes.list')).nodes.map((n:any)=>n.pin).sort()).toEqual([mine.pin,theirs.pin].sort());
  // One node, with its history; only for those who see it.
  expect((await worker.request('node.get',{pin:mine.pin})).node.pin).toBe(mine.pin);
  await expect(worker.request('node.get',{pin:theirs.pin})).rejects.toMatchObject({code:codes.method});
  await expect(stranger.request('node.get',{pin:mine.pin})).rejects.toMatchObject({code:codes.method});
  // node.* events: to operators and the owner only.
  await worker.request('subscribe',{topics:['nodes']});await stranger.request('subscribe',{topics:['nodes']});
  await expect((await h.board()).request('subscribe',{topics:['nodes']})).rejects.toMatchObject({code:codes.denied});
  const b2=await h.connect(theirs);await b2.request('ready',{agents:0,projects:'all'});
  const a2=await h.connect(mine);await a2.request('ready',{agents:1,projects:'all'});
  await Bun.sleep(50);
  const subjects=(c:any)=>c.seen('event').filter((e:any)=>e.type.startsWith('node.')).map((e:any)=>e.subject);
  expect(new Set(subjects(worker))).toEqual(new Set([mine.pin]));
  expect(subjects(stranger)).toEqual([]);
 }finally{await h.stop()}
});

test('operators hold a node (no new work) and release what it runs back to the queue',async()=>{
 const {h,a,b,mine,people}=await world();
 try{
  const boss=await h.board(people.boss),worker=await h.board(people.worker);
  await expect(worker.request('node.hold',{pin:mine.pin,hold:true})).rejects.toMatchObject({code:codes.denied});
  // Held: the other node gets the task.
  expect(await boss.request('node.hold',{pin:mine.pin,hold:true})).toEqual({pin:mine.pin,hold:true});
  const id=h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix it',authorId:42}).id;
  const got=await b.next('task.assign');
  expect(got.task).toBe(String(id));
  expect(a.seen('task.assign')).toEqual([]);
  await b.request('task.done',{task:String(id),attempt:1,output:'ok',patch:''});
  // Let go, it works again; released, its attempt goes back with a handoff to its node.
  await boss.request('node.hold',{pin:mine.pin,hold:false});
  const id2=h.hub.coord.open({repo,kind:'issue',number:10,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix more',authorId:42}).id;
  const mineGot=await a.next('task.assign');
  expect(mineGot.task).toBe(String(id2));
  const node=(await boss.request('nodes.list')).nodes.find((n:any)=>n.pin===mine.pin);
  expect(node.running.map((r:any)=>r.task)).toEqual([id2]);
  await boss.request('node.hold',{pin:mine.pin,hold:true});
  expect(await boss.request('node.release',{pin:mine.pin})).toEqual({pin:mine.pin,released:[{task:id2,attempt:1}]});
  expect(await a.next('task.cancel')).toEqual({task:String(id2),attempt:1,reason:'handoff: released by an operator'});
  expect(h.db.query('SELECT state FROM task WHERE id=?').get(id2)).toMatchObject({state:expect.stringMatching(/open|assigned/)});
  const detail=await boss.request('node.get',{pin:mine.pin});
  expect(detail.history.map((e:any)=>e.type)).toContain('node.released');
  expect(detail.attempts[0]).toMatchObject({task:id2,outcome:'yield',reason:'released by an operator'});
 }finally{await h.stop()}
});
