import {expect,test} from 'bun:test';
import {nodeCleaning} from './node-clean';
import {createToken} from './tokens';
import {startHub} from './testing';

const at={entries:0,bytes:0,truncated:false,failed:0,running:0,unsent:0},left={...at,state:'leftovers',entries:3,bytes:900};
function fleet(answers:Record<string,(apply:boolean,n:number)=>any>,online:Record<string,boolean>={}){
 const sent:Record<string,boolean[]>={};
 const nodes={list:()=>({nodes:Object.keys(answers).map(pin=>({pin,name:pin,login:'alice',hold:true,online:online[pin]??true}))})} as any;
 const requestNode=async(pin:string,_m:string,p:any)=>{(sent[pin]??=[]).push(!!p.apply);const r=answers[pin]!(!!p.apply,sent[pin]!.length);return typeof r==='string'?{ok:false,reason:r}:{ok:true,result:r}};
 return {sent,clean:nodeCleaning({nodes,requestNode:requestNode as any,stepMs:1,waitMs:200})};
}

test('every node says how it is; only a clean one is ready, and all must be for the whole to be',async()=>{
 const f=fleet({clean:()=>({...at,state:'clean'}),dirty:()=>left,cut:()=>({...left,truncated:true}),busy:()=>({...at,state:'busy',running:2}),mac:()=>({...at,state:'shared'}),
  old:()=>'unsupported',slow:()=>'timeout',odd:()=>({state:'clean'}),gone:()=>'disconnected'});
 const r=await f.clean({});
 expect(Object.fromEntries(r.nodes.map(n=>[n.pin,[n.state,n.ready]]))).toEqual({clean:['clean',true],dirty:['leftovers',false],cut:['leftovers',false],busy:['busy',false],mac:['shared',false],
  old:['unsupported',false],slow:['unknown',false],odd:['unknown',false],gone:['disconnected',false]});
 expect(r.ready).toBe(false);
 expect(Object.values(f.sent).flat()).not.toContain(true);
 expect((await f.clean({pins:['clean']})).ready).toBe(true);
 expect((await fleet({}).clean({})).ready).toBe(false);
});

test('cleaning is started once and then only looked at, also when its answer is lost; a node that works is not touched',async()=>{
 const f=fleet({
  a:(apply,n)=>apply?{...left,state:'cleaning'}:n===1?left:n<5?{...left,state:'cleaning',entries:1}:{...at,state:'clean'},
  lost:(apply,n)=>apply?'timeout':n===1?left:{...at,state:'clean'},
  dropped:(apply,n)=>apply?'timeout':n===1?left:'disconnected',
  stuck:(apply,n)=>n===1?left:apply?{...left,state:'cleaning'}:{...left,entries:1,failed:1,stuck:[{name:'mnt',why:'mount'}]},
  busy:()=>({...at,state:'busy',running:1})});
 const r=await f.clean({apply:true}),by=Object.fromEntries(r.nodes.map(n=>[n.pin,n]));
 expect(by.a).toMatchObject({state:'clean',ready:true,hold:true,before:{entries:3,bytes:900}});
 expect(by.lost).toMatchObject({state:'clean',ready:true});
 expect(by.dropped).toMatchObject({state:'disconnected',ready:false});
 expect(by.stuck).toMatchObject({state:'leftovers',ready:false,entries:1,why:expect.stringContaining('1 could not be removed: mnt (mount).')});
 expect(by.busy!.before).toBeUndefined();
 for(const p of ['a','lost','dropped','stuck'])expect(f.sent[p]!.filter(Boolean)).toHaveLength(1);
 expect(f.sent.busy).toEqual([false]);
});

test('the lead, the advisor and the operators clean, nobody else does',async()=>{
 const h=await startHub({operators:['boss']});
 try{
  const token=(s:any)=>createToken(h.db,s,Date.now(),s),lead=token('lead'),advisor=token('advisor');
  expect(await h.tool(lead,'nodes_clean',{apply:true})).toEqual({ready:false,nodes:[]});
  expect(await h.tool(advisor,'nodes_clean')).toEqual({ready:false,nodes:[]});
  expect(await h.tool(advisor,'nodes_clean',{apply:true})).toEqual({ready:false,nodes:[]});
  await expect(h.tool(lead,'nodes_clean',{path:'/'})).rejects.toThrow('takes {pins?, apply?}');
  expect(await (await h.board(h.signIn('boss',5))).request('nodes.clean',{})).toEqual({ready:false,nodes:[]});
  await expect((await h.board(h.signIn('reader',9))).request('nodes.clean',{})).rejects.toThrow('Only the hub');
 }finally{await h.stop()}
});
