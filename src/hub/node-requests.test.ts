import {test,expect} from 'bun:test';
import {startHub} from './testing';
import {isResources} from '../shared/resources';
import {codes,fail,reply} from '../shared/bus';
import {nodeRequests} from './node-requests';

test('live queries are private, bounded and bound to the exact socket and request',async()=>{
 const h=await startHub();
 try{
  const op=h.token(),device=h.pairNode(),pin=device.pin;
  const read=()=>h.tool(op,'node_resources',{pin});
  expect(await read()).toEqual({pin,available:false,reason:'disconnected'});
  await expect(h.tool(op,'node_resources',{pin,path:'/'})).rejects.toThrow('only a node pin');
  const node=await h.connect(device),other=await h.connect();
  await expect(other.request('node.resources',{pin})).rejects.toThrow();
  const first=read();
  expect(await node.next('node.resources')).toEqual({});
  expect(await read()).toEqual({pin,available:false,reason:'busy'});
  await h.connect(device);
  expect(await first).toEqual({pin,available:false,reason:'disconnected'});
 }finally{await h.stop()}
});

test('ignore forged and stale replies, handle legacy nodes and release silent requests',async()=>{
 const socket={},pin='a';
 let id:number|string='';
 const q=nodeRequests(new Map([[pin,socket]]),(_,m)=>{id=m.id;return true});
 const read=()=>q.requestNode(pin,'node.resources',{});
 const first=read();
 q.receive({},reply(id,{}));
 q.receive(socket,reply('wrong',{}));
 q.receive(socket,fail(id,codes.method,'private error'));
 expect(await first).toEqual({ok:false,reason:'unsupported'});
 const stale=id,second=read();
 q.receive(socket,reply(stale,{}));
 expect(await second).toEqual({ok:false,reason:'timeout'});
 const third=read();
 q.drop(socket);
 expect(await third).toEqual({ok:false,reason:'disconnected'});
},10000);

const managed={directories:1,unrecorded:0,truncated:false};
const cgroup={own:{current_bytes:10*2**30,max_bytes:12*2**30,file_bytes:5*2**30,oom:0,oom_kill:166},
 nearest:{levels_up:0,current_bytes:10*2**30,max_bytes:12*2**30,file_bytes:5*2**30,margin_bytes:2*2**30},complete:false};
test('new hub negotiates each field outside params and accepts replies with neither, either or both',async()=>{
 const h=await startHub();
 try{
  const device=h.pairNode(),node=await h.connect(device),pin=device.pin;
  const disk={free_bytes:2,total_bytes:3};
  const sample={timestamp:Date.now(),disk:{workspace:disk,tmp:disk},memory:{scope:'os_free',available_bytes:1,total_bytes:3},cpu:{scope:'system',loadavg:[1,2,3]}};
  let answer:object=sample;
  node.ws.addEventListener('message',e=>{
   const m=JSON.parse(String(e.data));
   if(m.method!=='node.resources')return;
   expect(m.params).toEqual({});
   expect(m.managed_temp).toBe(true);
   expect(m.cgroup_memory).toBe(true);
   node.ws.send(JSON.stringify(reply(m.id,answer)));
  });
  for(const extra of [{},{managed_temp:managed},{cgroup_memory:cgroup},{managed_temp:managed,cgroup_memory:cgroup}]){
   answer={...sample,...extra};
   expect(await h.tool(h.token(),'node_resources',{pin})).toEqual({pin,available:true,...sample,...extra});
  }
  answer={...sample,cgroup_memory:{...cgroup,path:'/sys/fs/cgroup/build.slice'}};
  expect(await h.tool(h.token(),'node_resources',{pin})).toEqual({pin,available:false,reason:'invalid reply'});
 }finally{await h.stop()}
});

test('a hub asks for cgroup memory only when told to, and never in params',async()=>{
 const socket={},sent:any[]=[],q=nodeRequests(new Map([['a',socket]]),(_,m)=>{sent.push(m);return true});
 for(const options of [undefined,{managed_temp:true as const},{cgroup_memory:true as const},{managed_temp:true as const,cgroup_memory:true as const}]){
  const r=q.requestNode('a','node.resources',{},options);q.drop(socket);await r;
 }
 expect(sent.map(m=>[m.params,'managed_temp' in m,'cgroup_memory' in m])).toEqual([[{},false,false],[{},true,false],[{},false,true],[{},true,true]]);
});

test('resource replies cannot smuggle paths or malformed values to MCP',()=>{
 const disk={free_bytes:2,total_bytes:3};
 const sample={timestamp:Date.now(),disk:{workspace:disk,tmp:disk},memory:{scope:'os_free',available_bytes:1,total_bytes:3},cpu:{scope:'system',loadavg:[1,2,3]}};
 expect(isResources(sample)).toBe(true);
 expect(isResources({...sample,path:'/private'})).toBe(false);
 expect(isResources({...sample,cpu:{...sample.cpu,loadavg:[1,2,'private']}})).toBe(false);
 expect(isResources({...sample,disk:{workspace:disk,tmp:{...disk,free_bytes:-1}}})).toBe(false);
});

test('cgroup memory stays closed: no extra keys, paths, negative or unsafe numbers, or wrong margins',()=>{
 const disk={free_bytes:2,total_bytes:3};
 const sample={timestamp:Date.now(),disk:{workspace:disk,tmp:disk},memory:{scope:'os_free',available_bytes:1,total_bytes:3},cpu:{scope:'system',loadavg:[1,2,3]}};
 const ok=(c:unknown)=>isResources({...sample,cgroup_memory:c});
 expect(ok(cgroup)).toBe(true);
 expect(isResources({...sample,managed_temp:managed,cgroup_memory:cgroup})).toBe(true);
 expect(isResources({...sample,managed_temp:managed,cgroup_memory:cgroup,path:'/x'})).toBe(false);
 expect(isResources({...sample,cgroup_memory:cgroup,path:'/x'})).toBe(false);
 // Unknown, unlimited and independent counters are valid: oom_kill may exceed oom.
 const unknown={current_bytes:null,max_bytes:null,file_bytes:null,oom:null,oom_kill:null};
 expect(ok({own:unknown,nearest:null,complete:false})).toBe(true);
 expect(ok({...cgroup,own:{...cgroup.own,max_bytes:'max',oom:0,oom_kill:9}})).toBe(true);
 expect(ok({...cgroup,nearest:{...cgroup.nearest,current_bytes:13*2**30,margin_bytes:0}})).toBe(true);
 for(const bad of [
  {...cgroup,extra:1},{own:cgroup.own,nearest:null},{...cgroup,complete:'false'},{...cgroup,complete:undefined},
  {...cgroup,own:{...cgroup.own,path:'/sys/fs/cgroup'}},{...cgroup,own:{...cgroup.own,max_bytes:'/sys/fs/cgroup/a'}},
  {...cgroup,own:{...cgroup.own,max_bytes:'unlimited'}},{...cgroup,own:{...cgroup.own,current_bytes:-1}},
  {...cgroup,own:{...cgroup.own,oom:2**53}},{...cgroup,own:{...cgroup.own,oom_kill:1.5}},{...cgroup,own:{...cgroup.own,file_bytes:'1'}},
  {...cgroup,own:{current_bytes:1,max_bytes:2,file_bytes:3,oom:0}},
  {...cgroup,nearest:{...cgroup.nearest,name:'build.slice'}},{...cgroup,nearest:{...cgroup.nearest,max_bytes:'max'}},
  {...cgroup,nearest:{...cgroup.nearest,max_bytes:null}},{...cgroup,nearest:{...cgroup.nearest,current_bytes:Number.MAX_SAFE_INTEGER+2}},
  {...cgroup,nearest:{...cgroup.nearest,levels_up:-1}},{...cgroup,nearest:{...cgroup.nearest,levels_up:2**53}},{...cgroup,nearest:{...cgroup.nearest,levels_up:0.5}},
  // A margin other than max(0, max - current): cache added, negative, or off by one.
  {...cgroup,nearest:{...cgroup.nearest,margin_bytes:7*2**30}},{...cgroup,nearest:{...cgroup.nearest,margin_bytes:2*2**30+1}},
  {...cgroup,nearest:{...cgroup.nearest,current_bytes:13*2**30,margin_bytes:-(2**30)}},
  null,[],'/sys/fs/cgroup',
 ])expect(ok(bad)).toBe(false);
});
