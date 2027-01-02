import {expect,test} from 'bun:test';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';
import {CONTROL_ROOM,followUpsRoom} from './room-names';
import type {Goal} from './goal-wakes';

// Goal wakes through the hub (goal-wakes.ts, server.ts): the first look comes with start(), the lead's bus hears it on
// the topic capacity, the advisor finds the escalation in advice_wanted, and no node nor public board hears of either.

const repo='octo/project';
test('an idle goal at start reaches the lead\'s bus and then the advisor\'s list; no node or public board hears of it',async()=>{
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:repo,files:{'a.txt':'a\n'}});
 const at=Date.now()-3*3600_000;
 let goals:Goal[]=[{key:'speed',repo,title:'SECRET-TITLE make joins fast',priority:2,budget:10,tasks:[],status:'active',next:'profile the join',blocker:'',
  updated_at:Date.now(),progress_at:at,revision:7}];
 const h=await startHub({fake:gh,operators:['boss'],goalWakes:{list:()=>goals,idleMs:3600_000,escalateMs:0,everyMs:3600_000}});
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead'),advisor=createToken(h.db,'morsel',Date.now(),'advisor');
  const leadBus=await h.connect(lead);await leadBus.request('subscribe',{topics:['rooms','items','results','capacity','projects','lead']});
  const watcher=await h.connect(h.pairNode({login:'eve',id:50}));
  await watcher.request('subscribe',{topics:['public','rooms','tasks','projects','roles','nodes','self']});
  const anon=await h.board(null);
  await anon.request('subscribe',{topics:['public','rooms','tasks','projects']});
  // A signed-in person who is no operator, on every topic open to them (capacity, where the events go, is not).
  const person=await h.board(h.signIn('mallory',77));
  await person.request('subscribe',{topics:['public','rooms','tasks','projects','roles','nodes']});
  const before=h.db.count('task');
  // Nothing before start: the first look waits for the reconciliation.
  expect(h.db.count('event',{type:'hub.goal_idle'})).toBe(0);
  await h.hub.start();
  expect(h.db.count('event',{type:'hub.goal_idle'})).toBe(1);
  // The next look (the timer's, here by hand) puts it to the advisor: nobody replied.
  h.hub.goalWakes!.check();
  expect(h.db.count('event',{type:'hub.goal_escalated'})).toBe(1);
  const goalEvents=(c:any)=>c.seen('event').filter((e:any)=>String(e.type).startsWith('hub.goal_'));
  for(let i=0;i<200&&goalEvents(leadBus).length<2;i++)await Bun.sleep(10);
  expect(goalEvents(leadBus).map((e:any)=>e.type)).toEqual(['hub.goal_idle','hub.goal_escalated']);
  expect(goalEvents(leadBus)[0].data).toMatchObject({key:'speed',repo,reason:'no-tasks',room:followUpsRoom(repo)});
  const wanted=await h.tool(advisor,'advice_wanted',{});
  expect(JSON.stringify(wanted)).toContain('@advisor The lead\'s goal speed');
  expect(JSON.stringify(wanted)).toContain(CONTROL_ROOM);
  // What the advisor reads of it names the goal by its key only.
  expect(JSON.stringify(wanted)).not.toContain('SECRET-TITLE');
  expect(JSON.stringify(await h.tool(advisor,'room_read',{room:CONTROL_ROOM}))).not.toContain('SECRET-TITLE');
  await Bun.sleep(50);
  for(const c of [watcher,anon,person]){
   expect(goalEvents(c)).toEqual([]);
   expect(JSON.stringify(c.seen('event'))).not.toContain('SECRET-TITLE');
  }
  // Nothing public names it, and nothing was opened.
  expect(await (await fetch(h.url+'/api/v1/tasks')).text()).not.toContain('SECRET-TITLE');
  expect(h.db.count('task')).toBe(before);
  // Paused: the question is answered by the hub, and the advisor's list no longer has it.
  goals=[{...goals[0]!,status:'paused'}];
  h.hub.goalWakes!.check();
  expect(JSON.stringify(await h.tool(advisor,'advice_wanted',{}))).not.toContain('@advisor The lead\'s goal speed');
 }finally{await h.stop()}
},30000);
