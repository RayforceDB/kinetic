import {expect,test} from 'bun:test';
import {pending,worth,type HubEvent} from './digest';
import {feed} from './hub';
import {lead,type State} from './lead';
import {startHub} from '../../src/hub/testing';
import {createToken} from '../../src/hub/tokens';
import type {Goal} from '../../src/hub/goal-wakes';

// What the lead program does with a goal that stopped moving (the hub's goal-wakes.ts): the note routed to it is a turn;
// that the advisor was asked is told too; what is over in the same batch is not; the events that repeat the note are not.

const ev=(seq:number,type:string,data:any={},subject='x'):HubEvent=>({seq,ts:0,type,subject,data});
const until=async(f:()=>unknown,ms=5000)=>{const end=Date.now()+ms;while(!await f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(5)}};

test('the goal wake is the lead\'s: the routed note and the escalation soon, the settlement kept, hub.goal_idle never',()=>{
 const note=ev(1,'room.message',{from:{kind:'brain',name:'hub'},kind:'note',mentions:['lead'],for:'brain',goal:'speed',text:'@lead Goal "x" has not moved'},'#lead/follow-ups/o/r');
 expect(worth(note)).toBe('soon');
 expect(worth(ev(2,'hub.goal_idle',{key:'speed',episode:5},'goal:speed'))).toBeNull();
 const up=ev(3,'hub.goal_escalated',{key:'speed',episode:5,round:0},'goal:speed');
 expect(worth(up)).toBe('soon');
 const over=ev(4,'hub.goal_settled',{key:'speed',episode:5,why:'moved'},'goal:speed');
 expect(worth(over)).toBe('kept');
 // The hub's question to the advisor in #control is not routed to the lead.
 expect(worth(ev(5,'room.message',{from:{kind:'brain',name:'hub'},kind:'question',mentions:['advisor'],goal:'speed'},'#control'))).toBeNull();
 expect(pending([note,up]).map(e=>e.seq)).toEqual([1,3]);
 // Settled in the same batch: the escalation is over; another episode's is not.
 expect(pending([note,up,over]).map(e=>e.seq)).toEqual([1]);
 expect(pending([note,{...up,data:{...up.data,episode:9}},over]).map(e=>e.seq)).toEqual([1,3]);
});

test('with a real hub: an idle goal is a turn of the lead program, with its note; its escalation is the next one',async()=>{
 const repo='octo/project';
 const goals:Goal[]=[{key:'speed',repo,title:'Make joins fast',priority:1,budget:10,tasks:[],status:'active',next:'profile the join',blocker:'',
  updated_at:Date.now(),progress_at:Date.now()-3*3600_000,revision:1}];
 const h=await startHub({goalWakes:{list:()=>goals,idleMs:3600_000,escalateMs:0,everyMs:3600_000}});
 const token=createToken(h.db,'claude',Date.now(),'lead');createToken(h.db,'morsel',Date.now(),'advisor');
 const turns:string[]=[],disk={state:{} as State};
 const l=lead({load:()=>disk.state,save:s=>{disk.state=s},system:async()=>'You are the lead.',status:()=>{},batchMs:20,questionMs:1,
  start:()=>({close(){},async turn(t){turns.push(t);return {outcome:'done',session:'s',context:1,calls:[],text:''}}})});
 const f=feed({url:h.url,token,since:l.since,event:l.event,caught:l.caught,base:10});
 try{
  await until(()=>f.online());
  h.hub.goalWakes!.check();
  await until(()=>turns.length===1);
  expect(turns[0]).toContain('room.message #lead/follow-ups/octo/project');
  expect(turns[0]).toContain('Make joins fast');
  expect(turns[0]).toContain('profile the join');
  expect(turns[0]).not.toContain('hub.goal_idle');
  h.hub.goalWakes!.check();
  await until(()=>turns.length===2);
  expect(turns[1]).toContain('hub.goal_escalated goal:speed');
  // The escalation the lead is told names no title either.
  expect(turns[1]).not.toContain('Make joins fast');
  // Nothing more while nothing changes.
  h.hub.goalWakes!.check();
  await Bun.sleep(80);
  expect(turns).toHaveLength(2);
 }finally{f.stop();await l.stop();await h.stop()}
});
