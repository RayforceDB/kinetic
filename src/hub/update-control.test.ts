import {expect,test} from 'bun:test';
import {codes} from '../shared/bus';
import {startHub} from './testing';
import {createToken} from './tokens';

const idle={running:'1.0.6',automatic:true,phase:'idle',target:null,detail:'Ready',at:10};
const queued={...idle,phase:'queued',target:'1.0.7',at:11};

test('only an operator board and steering MCP tools can read or request hub updates',async()=>{
 let reads=0,requests=0;
 const h=await startHub({operators:['boss'],updates:{status(){reads++;return idle},request(){requests++;return queued}}});
 try{
  const session=h.signIn('boss',1),boss=await h.board(session);
  const brain=createToken(h.db,'brain',Date.now(),'brain');
  const denied=[await h.board(),await h.board(session,{auth:false}),await h.board(h.signIn('other',2)),
   await h.connect(h.pairNode({login:'boss',id:1})),await h.connect(brain)];
  for(const [method,tool] of [['hub.update.status','hub_update_status'],['hub.update','hub_update']]){
   for(const c of denied)await expect(c.request(method,{})).rejects.toMatchObject({code:codes.denied});
   for(const args of [{target:'other'},{url:'other'},{path:'other'}]){
    await expect(boss.request(method,args)).rejects.toMatchObject({code:codes.params});
    await expect(h.tool(brain,tool,args)).rejects.toThrow('takes no arguments');
   }
  }
  expect([reads,requests]).toEqual([0,0]);
  expect(await boss.request('hub.update.status',{})).toEqual(idle);
  expect(await h.tool(brain,'hub_update_status')).toEqual(idle);
  expect([reads,requests]).toEqual([2,0]);
  expect(await boss.request('hub.update',{})).toEqual(queued);
  expect(await h.tool(brain,'hub_update')).toEqual(queued);
  expect([reads,requests]).toEqual([2,2]);
 }finally{await h.stop()}
});

test('without a supervisor both controls report unavailable',async()=>{
 const h=await startHub({operators:['boss']});
 try{
  const boss=await h.board(h.signIn('boss',1)),token=h.token();
  const status=await boss.request('hub.update.status',{});
  expect(status).toMatchObject({phase:'unavailable',automatic:false,running:null,target:null});
  expect(await boss.request('hub.update',{})).toEqual(status);
  expect(await h.tool(token,'hub_update_status')).toEqual(status);
  expect(await h.tool(token,'hub_update')).toEqual(status);
 }finally{await h.stop()}
});
