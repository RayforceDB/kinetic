import {afterEach,expect,test} from 'bun:test';
import {existsSync,mkdirSync,mkdtempSync,rmSync,statSync,symlinkSync,writeFileSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Rdb} from './rdb';
import {cleaner} from './clean';

const made:string[]=[],was=process.env.KINETIC_ALLOW_CLEANUP;
afterEach(()=>{for(const d of made.splice(0))rmSync(d,{recursive:true,force:true});if(was===undefined)delete process.env.KINETIC_ALLOW_CLEANUP;else process.env.KINETIC_ALLOW_CLEANUP=was});
function setup(o:{isolated?:boolean,running?:()=>number,unsent?:()=>number,force?:(path:string)=>Promise<void>}={}){
 const base=mkdtempSync(join(tmpdir(),'clean-test-'));made.push(base);
 const tmp=join(base,'tmp'),state=join(base,'state'),work=join(tmp,'kinetic-work'),host=join(base,'host');
 for(const d of [tmp,state,work,host])mkdirSync(d);
 writeFileSync(join(host,'keep'),'x');writeFileSync(join(tmp,'node.sock'),'');
 const db=new Rdb();let changed=0;
 const c=cleaner({db,state,work,tmp,root:base,keep:[join(tmp,'node.sock')],isolated:()=>o.isolated??true,running:o.running??(()=>0),unsent:o.unsent??(()=>0),force:o.force??(async()=>{}),changed:()=>{changed++}});
 const done=async()=>{while(c.active())await Bun.sleep(2);return c.look()};
 return {tmp,state,work,host,db,c,done,changes:()=>changed};
}

test('all that earlier attempts left goes, whatever its name; the socket, what a link leads to and the state stay',async()=>{
 const s=setup();
 rmSync(s.work,{recursive:true});
 expect(await s.c.look()).toMatchObject({state:'clean',entries:0,bytes:0,failed:0});
 // An attempt that wrote past its TMPDIR, one interrupted with its workspace, one sealed, one never sealed; a read-only tree.
 mkdirSync(join(s.tmp,'build/.git'),{recursive:true});writeFileSync(join(s.tmp,'build/.git/x'),'x'.repeat(20_000));
 mkdirSync(join(s.work,'octo-1'),{recursive:true});writeFileSync(join(s.work,'octo-1/a.patch'),'p');
 mkdirSync(join(s.state,'task-temp-v1/.sealed'),{recursive:true});mkdirSync(join(s.state,'task-temp-v1/.open'));
 s.db.insert('completed_scratch',{id:'.sealed',seal:'s',finished:1});
 mkdirSync(join(s.tmp,'ro/in'),{recursive:true});writeFileSync(join(s.tmp,'ro/in/f'),'');chmodSync(join(s.tmp,'ro/in'),0o500);chmodSync(join(s.tmp,'ro'),0o500);
 symlinkSync(s.host,join(s.tmp,'link'));writeFileSync(join(s.state,'node.db'),'');
 const before=await s.c.look();
 expect(before).toMatchObject({state:'leftovers',entries:6,truncated:false});
 expect(before.bytes).toBeGreaterThan(19_000);
 expect(await s.c.clean()).toMatchObject({state:'cleaning',entries:6});
 expect(s.c.active()).toBe(true);
 expect(await s.done()).toMatchObject({state:'clean',entries:0,failed:0});
 expect(s.changes()).toBe(2); // it takes no work meanwhile, and says so twice
 for(const p of [join(s.host,'keep'),join(s.tmp,'node.sock'),join(s.state,'node.db')])expect(existsSync(p)).toBe(true);
 expect(s.db.count('completed_scratch')).toBe(0);
});

test('nothing goes while a run is alive, a result is unsent, the temp is not its own, or the owner forbids it',async()=>{
 for(const [o,state] of [[{running:()=>1},'busy'],[{unsent:()=>2},'unsent'],[{isolated:false},'shared'],[{},'disabled']] as const){
  if(state==='disabled')process.env.KINETIC_ALLOW_CLEANUP='0';
  const s=setup(o);writeFileSync(join(s.tmp,'left'),'x');
  expect((await s.c.look()).state).toBe(state);
  expect((await s.c.clean()).state).toBe(state);
  expect(s.c.active()).toBe(false);
  expect(existsSync(join(s.tmp,'left'))).toBe(true);
 }
});

test('a temp on another filesystem than the container is not its own',async()=>{
 const s=setup();
 if(statSync('/dev/shm').dev===statSync(s.tmp).dev)return;
 const c=cleaner({db:s.db,state:s.state,work:s.work,tmp:s.tmp,root:'/dev/shm',isolated:()=>true,running:()=>0,unsent:()=>0,changed:()=>{}});
 expect((await c.look()).state).toBe('shared');
});

test('what this user may not remove goes as root; what stays all the same is named, with why',async()=>{
 if(process.getuid?.()===0)return;
 let root=false;const asked:string[]=[];
 const s=setup({force:async p=>{asked.push(p);if(root){chmodSync(s.tmp,0o700);rmSync(p,{recursive:true})}}});
 rmSync(s.work,{recursive:true});writeFileSync(join(s.tmp,'theirs'),'x');chmodSync(s.tmp,0o500);
 await s.c.clean();
 expect(await s.done()).toMatchObject({state:'leftovers',entries:1,failed:1,stuck:[{name:'theirs',why:'EACCES'}]});
 root=true;
 await s.c.clean();
 const r=await s.done();
 expect(r).toMatchObject({state:'clean',entries:0,failed:0});
 expect(r.stuck).toBeUndefined();
 expect(asked).toEqual([join(s.tmp,'theirs'),join(s.tmp,'theirs')]);
});
