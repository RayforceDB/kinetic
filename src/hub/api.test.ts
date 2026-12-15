import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {api} from './api';
import {addWork,claimWork,settleWork} from './open-queue';
import {githubPairing} from './github-pair';
import {initDispatch,nextDispatch,recordResult} from './node-dispatch';

const pin=(d:string)=>d.repeat(64);
const SOURCE='diff --git a/secret-source b/secret-source\n';
function world(){
 const db=new Database(':memory:');initDispatch(db);
 githubPairing(db,{clientId:'Iv1.0123456789abcdef'});
 const pair=(key:string,id:number,login:string,at:number)=>db.run('INSERT INTO device_pair_keys (public_key,name,approved_at,github_id,github_login) VALUES (?,?,?,?,?)',[key,'device-name',at,id,login]);
 pair('key-a',2002,'alice',100);pair('key-a2',2002,'alice',200);pair('key-b',3003,'bob',300);
 const add=(number:number,head:string)=>addWork(db,{repo:'octo/project',number,base:'a'.repeat(40),head:head.repeat(40),role:'review',source:SOURCE,authorId:1001});
 add(1,'b');add(2,'c');add(3,'d');
 const task=claimWork(db,{pin:pin('e'),accountId:2002,roles:['review']})!;
 nextDispatch(db,pin('e'),true);
 recordResult(db,pin('e'),{id:task.id,digest:task.digest,output:JSON.stringify({verdict:'pass',summary:'secret output'})});
 settleWork(db,5000);
 claimWork(db,{pin:pin('f'),accountId:3003,roles:['review']});
 db.run('CREATE TABLE projects(repo_id INTEGER PRIMARY KEY,full_name TEXT NOT NULL,installation_id INTEGER NOT NULL,active INTEGER NOT NULL,synced_at INTEGER NOT NULL)');
 db.run("INSERT INTO projects VALUES (1,'octo/project',9,1,0),(2,'octo/archived',9,0,0)");
 const get=async(path:string)=>{const r=api(db)(new Request('https://k.example'+path))!;return {status:r.status,body:await r.json() as any,cors:r.headers.get('access-control-allow-origin')}};
 return {db,get};
}

test('stats, projects and the contributor ledger describe who did what',async()=>{
 const {get}=world();
 expect((await get('/api/v1/stats')).body).toEqual({contributors:2,projects:1,work:{open:1,assigned:1,done:1,superseded:0,abandoned:0},finished:1,steps:1,handoffs:0});
 expect((await get('/api/v1/projects')).body).toEqual({items:[{repo:'octo/project',open:1,done:1}]});
 const people=(await get('/api/v1/contributors')).body;
 expect(people).toEqual({items:[
  {login:'alice',id:2002,devices:2,since:100,finished:1,attempted:1,steps:1,credited:1},
  {login:'bob',id:3003,devices:1,since:300,finished:0,attempted:1,steps:0,credited:0},
 ],next:null});
 const alice=await get('/api/v1/contributors/ALICE');
 expect(alice.body).toMatchObject({id:2002,login:'alice',devices:2,finished:1,steps:1,credited:1});
 expect(alice.body.recent).toEqual([{repo:'octo/project',number:1,role:'review',head:'b'.repeat(40),outcome:'finished',assigned_at:expect.any(Number),settled_at:5000,steps:1,reason:null}]);
 expect(alice.cors).toBe('*');
 expect((await get('/api/v1/contributors/nobody')).status).toBe(404);
});

test('work lists filter and page, and nothing private leaks',async()=>{
 const {get}=world();
 const all=(await get('/api/v1/work?limit=2')).body;
 expect(all.items.map((w:any)=>[w.number,w.state,w.contributor])).toEqual([[1,'done','alice'],[2,'assigned',null]]);
 expect(all.items.map((w:any)=>[w.steps,w.steps_done,w.handoffs,w.contributors])).toEqual([[1,1,0,['alice']],[1,0,0,[]]]);
 const rest=(await get(`/api/v1/work?limit=2&cursor=${all.next}`)).body;
 expect(rest).toEqual({items:[expect.objectContaining({number:3,state:'open'})],next:null});
 expect((await get('/api/v1/work?state=open&repo=OCTO/project')).body.items.map((w:any)=>w.number)).toEqual([3]);
 for(const bad of ['?state=weird','?repo=not%20a%20repo','?limit=0','?limit=101','?cursor=-1'])
  expect((await get('/api/v1/work'+bad)).status).toBe(400);
 const everything=JSON.stringify(await Promise.all(['/api/v1/stats','/api/v1/projects','/api/v1/work','/api/v1/contributors','/api/v1/contributors/alice'].map(p=>get(p).then(r=>r.body))));
 for(const secret of [SOURCE.trim(),'secret output','key-a','device-name',pin('e'),pin('f')])expect(everything).not.toContain(secret);
});

test('only GET under /api/v1 is served',async()=>{
 const {db}=world();const handle=api(db);
 expect(handle(new Request('https://k.example/other'))).toBeNull();
 expect(handle(new Request('https://k.example/api/v1/stats',{method:'POST'}))!.status).toBe(405);
 expect(handle(new Request('https://k.example/api/v2/stats'))!.status).toBe(404);
});

test('a hub without sign-in or registry still answers',async()=>{
 const db=new Database(':memory:');const handle=api(db);
 expect(await handle(new Request('https://k.example/api/v1/stats'))!.json()).toEqual({contributors:0,projects:0,work:{open:0,assigned:0,done:0,superseded:0,abandoned:0},finished:0,steps:0,handoffs:0});
 expect(await handle(new Request('https://k.example/api/v1/contributors'))!.json()).toEqual({items:[],next:null});
});
