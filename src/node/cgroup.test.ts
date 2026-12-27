import {afterEach,beforeEach,expect,test} from 'bun:test';
import {generateKeyPairSync} from 'node:crypto';
import {mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {notify,PROTOCOL,reply} from '../shared/bus';
import {isResources,type CgroupMemory} from '../shared/resources';
import {busClient} from './bus-client';
import {cgroupMemory} from './cgroup';
import {fixtureDir} from './fixtures';
import {outbox} from './outbox';
import {Rdb} from './rdb';
import {resources} from './resources';

// Synthetic /proc and cgroup2 trees (#349): nothing reads or stresses the real node's cgroups.
const GiB=2**30,linux=test.skipIf(process.platform!=='linux');
let base:string,proc:string,root:string;
beforeEach(()=>{base=fixtureDir('kinetic-cgroup-');proc=join(base,'proc');root=join(base,'root')});
afterEach(()=>rmSync(base,{recursive:true,force:true}));
const put=(path:string,text:string)=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,text)};
// self: the 0:: path; mounts: [mount root, mount point, fstype?] in the order they were mounted. Each one's
// parent is the latest earlier mount at or above its point, as when nothing on the way was hidden.
// listed: the order of mountinfo lines, which need not be the mount order.
function host(self:string,mounts:[string,string,string?][]=[['/','/sys/fs/cgroup']],listed=(l:string[])=>l){
 put(join(proc,'self','cgroup'),`1:name=systemd:/legacy\n0::${self}\n`);
 const all:[string,string,string][]=[...mounts.map(([r,m,t])=>[r,m,t??'cgroup2'] as [string,string,string]),['/','/sys/fs/cgroup/unrelated','tmpfs']];
 const points=['/'],lines=all.map(([r,m,t],i)=>{
  const point=m.replace(/\\040/g,' ');
  let parent=0;
  points.forEach((p,j)=>{if(p==='/'||point===p||point.startsWith(`${p}/`))if(p.length>=points[parent].length)parent=j});
  points.push(point);
  return `${30+i} ${parent?29+parent:22} 0:2${i} ${r} ${m} rw,nosuid shared:9 - ${t} ${t} rw,nsdelegate`;
 });
 put(join(proc,'self','mountinfo'),['22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',...listed(lines),''].join('\n'));
 put(join(proc,'meminfo'),'MemTotal:       65536000 kB\nMemFree:  1000 kB\nMemAvailable:    7654321 kB\n');
}
type Level={current?:string,max?:string,file?:number,events?:string,type?:string,controllers?:string};
function level(dir:string,l:Level){
 mkdirSync(join(root,dir),{recursive:true});
 if(l.current!==undefined)put(join(root,dir,'memory.current'),`${l.current}\n`);
 if(l.max!==undefined)put(join(root,dir,'memory.max'),`${l.max}\n`);
 if(l.file!==undefined)put(join(root,dir,'memory.stat'),`anon 1\nfile ${l.file}\nfile_mapped 2\nshmem 3\n`);
 if(l.events!==undefined)put(join(root,dir,'memory.events'),l.events);
 if(l.type!==undefined)put(join(root,dir,'cgroup.type'),`${l.type}\n`);
 if(l.controllers!==undefined)put(join(root,dir,'cgroup.controllers'),`${l.controllers}\n`);
}
const realRoot=(dir='sys/fs/cgroup')=>level(dir,{controllers:'cpuset cpu io memory pids',file:9*GiB});
const read=()=>cgroupMemory(proc,root);
const valid=(c:CgroupMemory|undefined)=>{
 expect(c).toBeDefined();
 const disk={free_bytes:1,total_bytes:2};
 expect(isResources({timestamp:1,disk:{workspace:disk,tmp:disk},memory:{scope:'os_free',available_bytes:1,total_bytes:2},cpu:{scope:'system',loadavg:[0,0,0]},cgroup_memory:c})).toBe(true);
 return c!;
};

linux('a limited namespace root reports its margin apart from host memory, cache beside it, and stays incomplete',async()=>{
 host('/');
 level('sys/fs/cgroup',{current:String(10*GiB),max:String(12*GiB),file:5*GiB,type:'domain',controllers:'cpu memory',
  events:'low 0\nhigh 7\nmax 9\noom 0\noom_kill 166\noom_group_kill 0\n'});
 const work=join(base,'work');mkdirSync(work);
 const r=await resources(work,undefined,{proc,root});
 expect(isResources(r)).toBe(true);
 // Host numbers are exactly the meminfo fixture, unaffected by the cgroup.
 expect(r.memory).toEqual({scope:'proc_meminfo',available_bytes:7654321*1024,total_bytes:65536000*1024});
 expect(r.cgroup_memory).toEqual({
  own:{current_bytes:10*GiB,max_bytes:12*GiB,file_bytes:5*GiB,oom:0,oom_kill:166},
  nearest:{levels_up:0,current_bytes:10*GiB,max_bytes:12*GiB,file_bytes:5*GiB,margin_bytes:2*GiB},
  complete:false,
 });
 const text=JSON.stringify(r);
 for(const secret of [base,'sys/fs/cgroup','legacy','systemd','unrelated'])expect(text).not.toContain(secret);
});

linux('nested levels: the smallest margin wins, even at an ancestor whose limit is not the lowest',async()=>{
 host('/build.slice/job-7.scope/worker');
 realRoot();
 // Siblings filled the slice: 20 GiB limit, 19 GiB used, 1 GiB margin.
 level('sys/fs/cgroup/build.slice',{current:String(19*GiB),max:String(20*GiB),file:GiB});
 level('sys/fs/cgroup/build.slice/job-7.scope',{current:String(GiB),max:'max',file:0});
 level('sys/fs/cgroup/build.slice/job-7.scope/worker',{current:String(GiB),max:String(4*GiB),file:0,events:'oom 2\noom_kill 1\n'});
 const c=valid(await read());
 expect(c).toEqual({
  own:{current_bytes:GiB,max_bytes:4*GiB,file_bytes:0,oom:2,oom_kill:1},
  nearest:{levels_up:2,current_bytes:19*GiB,max_bytes:20*GiB,file_bytes:GiB,margin_bytes:GiB},
  complete:true,
 });
 expect(JSON.stringify(c)).not.toMatch(/slice|scope|worker/);
 // Over the limit is a zero margin, never negative.
 level('sys/fs/cgroup/build.slice/job-7.scope/worker',{current:String(5*GiB),max:String(4*GiB)});
 expect(valid(await read()).nearest).toEqual({levels_up:0,current_bytes:5*GiB,max_bytes:4*GiB,file_bytes:0,margin_bytes:0});
});

linux('a mount of a subtree hides its ancestors: only visible levels count and the sample is incomplete',async()=>{
 // The node sees /outer/inner as its cgroup2 root, at a mount point with an escaped space.
 host('/outer/inner/task',[['/outer/inner','/sys/fs/my\\040cgroup']]);
 level('sys/fs/my cgroup',{current:String(3*GiB),max:String(8*GiB),type:'domain',controllers:'memory'});
 level('sys/fs/my cgroup/task',{current:String(GiB),max:'max'});
 const c=valid(await read());
 expect(c.own).toEqual({current_bytes:GiB,max_bytes:'max',file_bytes:null,oom:null,oom_kill:null});
 expect(c.nearest).toEqual({levels_up:1,current_bytes:3*GiB,max_bytes:8*GiB,file_bytes:null,margin_bytes:5*GiB});
 expect(c.complete).toBe(false);
 // Even a mount of a subtree without cgroup.type or memory.max is not the real root.
 rmSync(join(root,'sys/fs/my cgroup/memory.max'));rmSync(join(root,'sys/fs/my cgroup/cgroup.type'));
 expect(valid(await read()).complete).toBe(false);
});

linux('of several cgroup2 mounts, the one showing the most ancestors is read, unless another covers it',async()=>{
 const wide:[string,string]=['/','/sys/fs/cgroup'],narrow:[string,string]=['/a','/mnt/a'];
 realRoot();
 level('sys/fs/cgroup/a',{current:'90',max:'100'});
 level('sys/fs/cgroup/a/b',{current:'10',max:'50'});
 level('mnt/a',{current:'90',max:'100'});
 level('mnt/a/b',{current:'10',max:'50'});
 for(const mounts of [[wide,narrow],[narrow,wide]]){
  host('/a/b',mounts);
  const c=valid(await read());
  expect(c.nearest).toMatchObject({levels_up:1,margin_bytes:10});expect(c.complete).toBe(true);
 }
 // A subtree mounted over the full hierarchy hides it: /sys/fs/cgroup is now /a, and its child a is /a/a.
 rmSync(root,{recursive:true,force:true});
 host('/a/b',[wide,['/a','/sys/fs/cgroup']]);
 expect(readFileSync(join(proc,'self','mountinfo'),'utf8')).toContain('31 30 '); // stacked on the full view
 level('sys/fs/cgroup',{current:'90',max:'100',type:'domain',controllers:'memory'});
 level('sys/fs/cgroup/b',{current:'10',max:'50'});
 level('sys/fs/cgroup/a/b',{current:'1',max:'2'});
 const c=valid(await read());
 expect(c.own).toMatchObject({current_bytes:10,max_bytes:50});
 expect(c.nearest).toMatchObject({levels_up:1,margin_bytes:10});expect(c.complete).toBe(false);
});

linux('a mount over a directory on the way down hides the full hierarchy: its numbers are another cgroup',async()=>{
 const MiB=2**20;
 // The node is in /tenant/worker. /cg shows the whole tree, but /other is mounted over /cg/tenant/worker;
 // the node's own cgroup stays reachable at /actual.
 for(const order of [0,1]){
  const mounts:[string,string][]=[['/','/cg'],['/other','/cg/tenant/worker'],['/tenant/worker','/actual']];
  host('/tenant/worker',mounts,order?l=>l.reverse():undefined);
  realRoot('cg');
  level('cg/tenant',{current:String(99*MiB),max:'max'});
  level('cg/tenant/worker',{current:String(MiB),max:String(100*MiB)}); // what /other shows there
  level('actual',{current:String(99*MiB),max:String(100*MiB)});
  const c=valid(await read());
  expect(c.own).toMatchObject({current_bytes:99*MiB,max_bytes:100*MiB});
  expect(c.nearest).toMatchObject({levels_up:0,margin_bytes:MiB});
  // The worker was read through /actual, its parent and the real root through /cg: nothing is hidden.
  expect(c.complete).toBe(true);
  rmSync(root,{recursive:true,force:true});
 }
 // The covered child does not hide its readable parent: a 1-byte margin there beats 40 at the worker.
 host('/tenant/worker',[['/','/cg'],['/other','/cg/tenant/worker'],['/tenant/worker','/actual']]);
 realRoot('cg');
 level('cg/tenant',{current:'99',max:'100'});
 level('cg/tenant/worker',{current:'0',max:'1000000'});
 level('actual',{current:'60',max:'100'});
 let c=valid(await read());
 expect(c.own).toMatchObject({current_bytes:60,max_bytes:100});
 expect(c.nearest).toEqual({levels_up:1,current_bytes:99,max_bytes:100,file_bytes:null,margin_bytes:1});
 // Every level was read, the worker through /actual: nothing is hidden.
 expect(c.complete).toBe(true);
 rmSync(root,{recursive:true,force:true});
 // A mount over a directory first mounted and then covered by another mount is unreachable, too:
 // /cg/tenant is shadowed by tmpfs, so /cg/tenant/worker below it is the tmpfs's, not a cgroup.
 host('/tenant/worker',[['/','/cg'],['/tenant/worker','/cg/tenant/worker'],['/','/cg/tenant','tmpfs'],['/tenant/worker','/actual']]);
 realRoot('cg');
 level('cg/tenant',{current:'1',max:'2'});
 level('actual',{current:'60',max:'100'});
 c=valid(await read());
 expect(c.nearest).toMatchObject({levels_up:0,margin_bytes:40});expect(c.complete).toBe(false);
 rmSync(root,{recursive:true,force:true});
 // Shadowed at an intermediate directory: /cg/tenant is /other, so its worker is not ours either.
 host('/tenant/worker',[['/','/cg'],['/other','/cg/tenant'],['/tenant/worker','/actual']]);
 realRoot('cg');
 level('cg/tenant/worker',{current:String(MiB),max:String(100*MiB)});
 level('actual',{current:String(99*MiB),max:String(100*MiB)});
 c=valid(await read());
 expect(c.nearest).toMatchObject({levels_up:0,margin_bytes:MiB});expect(c.complete).toBe(false);
 rmSync(root,{recursive:true,force:true});
 // Mounts on siblings that merely share a name prefix (worker2, ten) shadow nothing on the way down.
 host('/tenant/worker',[['/','/cg'],['/other','/cg/tenant/worker2'],['/other','/cg/ten']]);
 realRoot('cg');
 level('cg/tenant',{current:String(99*MiB),max:'max'});
 level('cg/tenant/worker',{current:String(99*MiB),max:String(100*MiB)});
 c=valid(await read());
 expect(c.nearest).toMatchObject({levels_up:0,margin_bytes:MiB});expect(c.complete).toBe(true);
 rmSync(root,{recursive:true,force:true});
 // With no mount left that reaches the node's cgroup, nothing is reported rather than another cgroup.
 host('/tenant/worker',[['/','/cg'],['/other','/cg/tenant']]);
 realRoot('cg');
 level('cg/tenant/worker',{current:String(MiB),max:String(100*MiB)});
 expect(await read()).toBeUndefined();
 // Nor through a mount of a cgroup outside the namespace, whose root merely reads like ours.
 host('/tenant/worker',[['/','/cg'],['/../tenant/worker','/cg/tenant/worker']]);
 expect(await read()).toBeUndefined();
});

linux('unlimited is max; missing, unreadable and malformed controls are null, never 0',async()=>{
 host('/a/b');
 realRoot();
 level('sys/fs/cgroup/a',{current:String(GiB),max:'max'});
 level('sys/fs/cgroup/a/b',{current:String(GiB),max:'max',file:7});
 let c=valid(await read());
 expect(c).toEqual({own:{current_bytes:GiB,max_bytes:'max',file_bytes:7,oom:null,oom_kill:null},nearest:null,complete:true});
 const own=join(root,'sys/fs/cgroup/a/b');
 for(const bad of ['', '12abc','-1','1.5','99999999999999999999',' 5','max max']){
  writeFileSync(join(own,'memory.max'),bad);
  writeFileSync(join(own,'memory.current'),bad);
  writeFileSync(join(own,'memory.events'),`oom ${bad}\noom_kill ${bad}\n`);
  writeFileSync(join(own,'memory.stat'),`file ${bad}\n`);
  c=valid(await read());
  expect(c.own).toEqual({current_bytes:null,max_bytes:null,file_bytes:null,oom:null,oom_kill:null});
  expect(c.complete).toBe(false);
 }
 // Unreadable (a directory where the file should be; permission bits do not stop root) and missing.
 rmSync(join(own,'memory.max'));mkdirSync(join(own,'memory.max'));rmSync(join(own,'memory.current'));
 c=valid(await read());
 expect(c.own.max_bytes).toBeNull();expect(c.own.current_bytes).toBeNull();expect(c.complete).toBe(false);
 // An unreadable ancestor makes the sample incomplete even though the node's own level is fine.
 rmSync(join(own,'memory.max'),{recursive:true});writeFileSync(join(own,'memory.max'),'max\n');writeFileSync(join(own,'memory.current'),'5\n');
 rmSync(join(root,'sys/fs/cgroup/a/memory.current'));
 c=valid(await read());
 expect(c.own).toMatchObject({current_bytes:5,max_bytes:'max'});expect(c.nearest).toBeNull();expect(c.complete).toBe(false);
});

linux('complete needs a real root that has the memory controller',async()=>{
 host('/a');
 level('sys/fs/cgroup/a',{current:'10',max:'100'});
 // A hybrid host: the v2 tree lacks memory, so a missing memory.max there is not unlimited.
 level('sys/fs/cgroup',{controllers:'cpu pids'});
 expect(valid(await read()).complete).toBe(false);
 level('sys/fs/cgroup',{controllers:'cpu memory pids'});
 expect(valid(await read())).toEqual({own:{current_bytes:10,max_bytes:100,file_bytes:null,oom:null,oom_kill:null},
  nearest:{levels_up:0,current_bytes:10,max_bytes:100,file_bytes:null,margin_bytes:90},complete:true});
 // A node in the real root itself has no controls of its own: unknown, yet nothing above it.
 host('/');
 expect(valid(await read())).toEqual({own:{current_bytes:null,max_bytes:null,file_bytes:null,oom:null,oom_kill:null},nearest:null,complete:true});
});

linux('a control file with a mount of its own is read where it is this cgroup\'s, or unknown',async()=>{
 // Another cgroup's memory.max is bind-mounted over the worker's; a tmpfs file covers its memory.current.
 const covered:[string,string,string?][]=[['/','/cg'],['/other/memory.max','/cg/w/memory.max'],['/','/cg/w/memory.current','tmpfs']];
 for(const alternate of [false,true]){
  host('/w',alternate?[...covered,['/w','/actual']]:covered);
  realRoot('cg');
  level('cg/w',{current:'5',max:'7',file:3,events:'oom 1\noom_kill 2\n'}); // what the covering mounts show
  level('actual',{current:'60',max:'100',file:3,events:'oom 1\noom_kill 2\n'});
  const c=valid(await read());
  if(alternate){
   expect(c).toEqual({own:{current_bytes:60,max_bytes:100,file_bytes:3,oom:1,oom_kill:2},
    nearest:{levels_up:0,current_bytes:60,max_bytes:100,file_bytes:3,margin_bytes:40},complete:true});
  }else{
   // Unknown, never the other cgroup's 7; the files nothing covers are still read.
   expect(c).toEqual({own:{current_bytes:null,max_bytes:null,file_bytes:3,oom:1,oom_kill:2},nearest:null,complete:false});
  }
  rmSync(root,{recursive:true,force:true});
 }
 // A bind mount of the cgroup's own file over itself shows the same file and hides nothing.
 host('/w',[['/','/cg'],['/w/memory.max','/cg/w/memory.max']]);
 realRoot('cg');
 level('cg/w',{current:'60',max:'100'});
 expect(valid(await read())).toMatchObject({nearest:{levels_up:0,margin_bytes:40},complete:true});
 // A mount over the real root's memory.max makes it look like no real root: the sample is incomplete.
 host('/w',[['/','/cg'],['/','/cg/memory.max','tmpfs']]);
 level('cg/w',{current:'60',max:'100'});
 expect(valid(await read())).toMatchObject({nearest:{levels_up:0,margin_bytes:40},complete:false});
});

linux('every visible level is read, however deep',async()=>{
 const parts=Array.from({length:70},(_,i)=>`l${i}`);
 host(`/${parts.join('/')}`);
 realRoot();
 for(let i=1;i<=70;i++)level(join('sys/fs/cgroup',...parts.slice(0,i)),{current:'65',max:'1000'});
 // The tightest limit is 66 levels up, at l3; the node's own level has a looser one.
 level(join('sys/fs/cgroup',...parts.slice(0,4)),{current:'99',max:'100'});
 const c=valid(await read());
 expect(c.nearest).toEqual({levels_up:66,current_bytes:99,max_bytes:100,file_bytes:null,margin_bytes:1});
 expect(c.complete).toBe(true);
 // That depth survives the hub's decoder, as part of a whole reply.
 expect(isResources(JSON.parse(JSON.stringify({timestamp:1,disk:{workspace:{free_bytes:1,total_bytes:2},tmp:{free_bytes:1,total_bytes:2}},
  memory:{scope:'os_free',available_bytes:1,total_bytes:2},cpu:{scope:'system',loadavg:[0,0,0]},cgroup_memory:c})))).toBe(true);
});

linux('no cgroup v2, an escaping path or a failed read omit cgroup_memory and keep the host sample',async()=>{
 const work=join(base,'work');mkdirSync(work);
 const sample=()=>resources(work,undefined,{proc,root});
 const host_memory={scope:'proc_meminfo' as const,available_bytes:7654321*1024,total_bytes:65536000*1024};
 for(const setup of [
  ()=>host('/a',[]), // no cgroup2 mount
  ()=>host('/../a'), // outside the namespace
  ()=>{host('/a');put(join(proc,'self','cgroup'),'1:memory:/a\n')}, // v1 only
  ()=>{host('/a');rmSync(join(proc,'self','mountinfo'))},
  ()=>{host('/a');rmSync(join(proc,'self','cgroup'));mkdirSync(join(proc,'self','cgroup'))},
 ]){
  rmSync(proc,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});
  setup();realRoot();level('sys/fs/cgroup/a',{current:'1',max:'2'});
  const r=await sample();
  expect(isResources(r)).toBe(true);expect(r).not.toHaveProperty('cgroup_memory');expect(r.memory).toEqual(host_memory);
 }
});

// Each optional field goes back only when its own flag is on the request envelope.
linux('the node strips each optional field the hub did not ask for, independently',async()=>{
 const db=new Rdb(),sent:any[]=[];
 let socket!:Socket;
 class Socket{constructor(){socket=this} onmessage!:(e:{data:string})=>void; onclose!:()=>void; send(raw:string){sent.push(JSON.parse(raw))} close(){}}
 const disk={free_bytes:1,total_bytes:2};
 const full={timestamp:1,disk:{workspace:disk,tmp:disk},memory:{scope:'os_free',available_bytes:1,total_bytes:2},cpu:{scope:'system',loadavg:[0,0,0]},
  managed_temp:{directories:0,unrecorded:0,truncated:false},
  cgroup_memory:{own:{current_bytes:1,max_bytes:'max',file_bytes:null,oom:0,oom_kill:3},nearest:null,complete:false}};
 const bus=busClient({url:'ws://test.invalid',WebSocket:Socket as unknown as typeof WebSocket,key:generateKeyPairSync('ed25519').privateKey,publicKey:'test',
  outbox:outbox(db),ready:()=>({agents:1,projects:'all'}),assign:()=>({ok:true}),cancel:()=>{},
  requests:{'node.resources':{valid:p=>JSON.stringify(p)==='{}',run:async()=>structuredClone(full)}}});
 try{
  bus.start();
  const receive=(m:unknown)=>socket.onmessage({data:JSON.stringify(m)});
  receive(notify('hello',{protocol:PROTOCOL,nonce:'test',now:1}));receive(reply('r1',{ok:true}));
  const ask=async(id:string,flags:object)=>{
   receive({jsonrpc:'2.0',id,method:'node.resources',params:{},...flags});
   for(let i=0;i<100&&!sent.some(m=>m.id===id);i++)await Bun.sleep(5);
   const r=sent.find(m=>m.id===id).result;expect(isResources(r)).toBe(true);return Object.keys(r).sort();
  };
  const legacy=['cpu','disk','memory','timestamp'];
  expect(await ask('h1',{})).toEqual(legacy);
  expect(await ask('h2',{managed_temp:true})).toEqual([...legacy,'managed_temp'].sort());
  expect(await ask('h3',{cgroup_memory:true})).toEqual([...legacy,'cgroup_memory'].sort());
  expect(await ask('h4',{managed_temp:true,cgroup_memory:true})).toEqual([...legacy,'cgroup_memory','managed_temp'].sort());
  // Only the literal true opts in.
  expect(await ask('h5',{managed_temp:1,cgroup_memory:'yes'})).toEqual(legacy);
 }finally{bus.stop();db.close()}
});
