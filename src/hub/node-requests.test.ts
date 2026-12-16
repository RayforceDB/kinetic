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

test('new hub negotiates outside params and accepts a legacy node reply',async()=>{
 const h=await startHub();
 try{
  const device=h.pairNode(),node=await h.connect(device),pin=device.pin;
  const disk={free_bytes:2,total_bytes:3};
  const sample={timestamp:Date.now(),disk:{workspace:disk,tmp:disk},memory:{scope:'os_free',available_bytes:1,total_bytes:3},cpu:{scope:'system',loadavg:[1,2,3]}};
  node.ws.addEventListener('message',e=>{
   const m=JSON.parse(String(e.data));
   if(m.method!=='node.resources')return;
   expect(m.params).toEqual({});
   expect(m.managed_temp).toBe(true);
   node.ws.send(JSON.stringify(reply(m.id,sample)));
  });
  expect(await h.tool(h.token(),'node_resources',{pin})).toEqual({pin,available:true,...sample});
 }finally{await h.stop()}
});

test('resource replies cannot smuggle paths or malformed values to MCP',()=>{
 const disk={free_bytes:2,total_bytes:3};
 const sample={timestamp:Date.now(),disk:{workspace:disk,tmp:disk},memory:{scope:'os_free',available_bytes:1,total_bytes:3},cpu:{scope:'system',loadavg:[1,2,3]}};
 expect(isResources(sample)).toBe(true);
 expect(isResources({...sample,path:'/private'})).toBe(false);
 expect(isResources({...sample,cpu:{...sample.cpu,loadavg:[1,2,'private']}})).toBe(false);
 expect(isResources({...sample,disk:{workspace:disk,tmp:{...disk,free_bytes:-1}}})).toBe(false);
});
