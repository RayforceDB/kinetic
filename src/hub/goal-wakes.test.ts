import {expect,test} from 'bun:test';
import {Rdb} from './rdb';
import {store} from './store';
import {rooms as makeRooms} from './rooms';
import {CONTROL_ROOM,followUpsRoom} from './room-names';
import {GOAL_ESCALATED,GOAL_IDLE,GOAL_SETTLED,GOAL_STATE,goalIdle,goalWakes,type Goal} from './goal-wakes';

// Goals that stopped moving (goal-wakes.ts): told to the lead first in its private follow-ups room, then to the advisor in
// #control while the goal still does not move, acknowledged or not; reminded in rounds; each goal on its own; paused and
// done goals left alone; planning alone neither puts a reminder off nor repeats it; a look that finds nothing new writes
// nothing and reads the log only through what is kept; #control learns no title, blocker or next step; nothing is opened,
// given, approved or held, and nothing reaches a node or a public board.

const MIN=60_000,H=60*MIN,repo='octo/app',other='octo/lib';
const lead={kind:'lead' as const,name:'lead',key:'t:lead',scope:'lead' as const};
function setup(o:{advisor?:boolean,atStart?:boolean,remindMs?:number}={}){
 let now=100*H;
 const db=new Rdb(),s=store(db,()=>now),r=makeRooms(s);
 const state={goals:[] as Goal[],advisor:o.advisor??true,timers:[] as {ms:number,fn:()=>void}[],logs:[] as Record<string,unknown>[]};
 // What the watcher writes, and how it reads the log: a read of the event table outside a write (inside one, the store's
 // own insert of each event it emits checks the table; the watcher reads nothing there).
 const count={writes:0,eventFinds:0};let writing=0;
 const write=s.write.bind(s);s.write=(fn=>{count.writes++;writing++;try{return write(fn)}finally{writing--}}) as typeof s.write;
 const find=db.find.bind(db);db.find=((table:string,...rest:any[])=>{if(table==="event"&&!writing)count.eventFinds++;return (find as any)(table,...rest)}) as typeof db.find;
 const opts=()=>({list:()=>state.goals,idleMs:H,escalateMs:2*H,everyMs:5*MIN,...o.remindMs?{remindMs:o.remindMs}:{},advisor:()=>state.advisor,atStart:o.atStart??false,log:(l:Record<string,unknown>)=>{state.logs.push(l)},
  every:(ms:number,fn:()=>void)=>{const t={ms,fn};state.timers.push(t);return ()=>{state.timers=state.timers.filter(x=>x!==t)}}});
 let w=goalWakes(s,opts());
 const task=(st:string,x:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'writer',title:'t',state:st,created_at:now,...x}).id as number;
 const attempt=(id:number,x:Record<string,unknown>={})=>db.insert('attempt',{task:id,n:1,node:'p1',account:1,login:'ann',assigned_at:now,...x});
 const goal=(key:string,x:Partial<Goal>={}):Goal=>({key,repo,title:`Goal ${key}`,priority:1,budget:100,tasks:[],status:'active',next:'',blocker:'',updated_at:now,progress_at:now,revision:1,...x});
 const events=(type:string,key?:string)=>find<{seq:number,ts:number,subject:string,public:number,data:string}>('event',{type,...key?{subject:`goal:${key}`}:{}},{order:'seq'})
  .map(e=>({seq:e.seq,ts:e.ts,subject:e.subject,public:e.public,...JSON.parse(e.data)}));
 const messages=(room:string)=>find<{seq:number,data:string}>('event',{type:'room.message',subject:room},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
 // A reply in a room, as the hub keeps one (an operator on the board, or the advisor in #control).
 const reply=(room:string,to:number,from:Record<string,unknown>,kind='message')=>s.write(emit=>emit('room.message',room,{from,kind,text:'ok',mentions:[],reply_to:to},false).seq);
 return {db,s,r,state,count,task,attempt,goal,events,messages,reply,
  get now(){return now},advance:(ms:number)=>{now+=ms},
  check:()=>w.check(),restart:()=>{w.stop();w=goalWakes(s,opts())},stop:()=>w.stop()};
}

test('each goal is told apart, lead first and privately, with why it waits; running, paused and done goals are not',()=>{
 const w=setup();
 const queued=w.task('open'),ended=w.task('done',{ended_at:w.now}),cancelled=w.task('cancelled',{ended_at:w.now}),running=w.task('assigned');
 w.attempt(running);
 w.state.goals=[
  w.goal('queue',{tasks:[queued]}),w.goal('finished',{tasks:[ended,cancelled]}),w.goal('empty'),w.goal('busy',{tasks:[running,ended]}),
  w.goal('resting',{status:'paused'}),w.goal('over',{status:'done'}),
  w.goal('stuck',{status:'blocked',blocker:'needs the vendor key',tasks:[ended]}),
  // Another goal on the same task, and one in another project: each its own.
  w.goal('twin',{tasks:[queued]}),w.goal('elsewhere',{repo:other}),
 ];
 const tasksBefore=w.db.find('task',{},{order:'id'});
 w.advance(H-1);
 expect(w.check()).toEqual([]);
 w.advance(1);
 const found=w.check();
 expect(found.map(f=>[f.key,f.reason]).sort()).toEqual([['elsewhere','no-tasks'],['empty','no-tasks'],['finished','tasks-done'],['queue','queued'],['stuck','blocked'],['twin','queued']]);
 expect(found.find(f=>f.key==='queue')).toMatchObject({open:[queued],waiting:[],ended:[],idle_ms:H});
 const told=w.events(GOAL_IDLE);
 expect(told.map(e=>e.key).sort()).toEqual(['elsewhere','empty','finished','queue','stuck','twin']);
 expect(told.every(e=>e.public===0&&e.subject===`goal:${e.key}`&&e.round===0)).toBe(true);
 // One note each, in the project's follow-ups room, for the lead.
 const notes=w.messages(followUpsRoom(repo));
 expect(notes).toHaveLength(5);
 expect(w.messages(followUpsRoom(other))).toHaveLength(1);
 for(const n of notes)expect(n).toMatchObject({kind:'note',mentions:['lead'],for:'brain',from:{kind:'brain',name:'hub'}});
 expect(notes.find(n=>n.goal==='stuck').text).toContain('marked blocked: needs the vendor key');
 expect(notes.find(n=>n.goal==='queue').text).toContain(`#${queued}`);
 expect(told.find(e=>e.key==='queue')).toMatchObject({room:followUpsRoom(repo),note:notes.find(n=>n.goal==='queue').seq,episode:w.now-H});
 // The events name no title, blocker or next step: the note in the private room does.
 expect(JSON.stringify(told)).not.toContain('vendor key');
 expect(JSON.stringify(told)).not.toContain('Goal ');
 // Private: no node's agent, nobody signed out, reads it; the lead does. Nothing is asked of people yet, nor of the advisor.
 for(const room of [followUpsRoom(repo),followUpsRoom(other)]){
  expect(w.db.get<{public:number}>('room',{name:room})!.public).toBe(0);
  expect(w.r.canRead({kind:'agent',task:queued} as any,room)).toBe(false);
  expect(w.r.canRead({kind:'anonymous'} as any,room)).toBe(false);
  expect(w.r.canRead({kind:'advisor',name:'morsel',key:'t:morsel'} as any,room)).toBe(false);
  expect(w.r.canRead(lead as any,room)).toBe(true);
 }
 expect(w.messages(CONTROL_ROOM)).toEqual([]);
 // It only told: no task opened, given, changed or held.
 expect(w.db.find('task',{},{order:'id'})).toEqual(tasksBefore);
 expect(w.db.count('pr_hold')).toBe(0);
 expect(w.db.count('attempt')).toBe(1);
 w.stop();
});

test('a task waiting on an approval is no running work: the goal is told stalled, and nothing is approved for it',()=>{
 const w=setup();
 const waits=w.task('waiting');
 w.attempt(waits);
 w.s.write(emit=>emit('room.message',`#task/${waits}`,{from:{kind:'agent',task:waits},kind:'approval',text:'May I drop the table?',mentions:['lead']},false));
 w.state.goals=[w.goal('appr',{tasks:[waits]})];
 w.advance(H);
 expect(w.check()).toEqual([expect.objectContaining({key:'appr',reason:'approval',waiting:[waits]})]);
 expect(w.messages(followUpsRoom(repo))[0].text).toContain(`#${waits} waits on an approval`);
 w.advance(2*H);w.check();
 const [q]=w.messages(CONTROL_ROOM);
 expect(q.text).toContain('a task of it waits on an approval');
 // The hub approved, denied and released nothing: the task still waits, and nobody answered its request.
 expect(w.db.get<{state:string}>('task',{id:waits})!.state).toBe('waiting');
 expect(w.db.count('message',{kind:'approval.reply'})).toBe(0);
 expect(w.messages(`#task/${waits}`)).toHaveLength(1);
 // Once another task of it runs, it is moving again.
 const runs=w.task('assigned');w.attempt(runs);
 w.state.goals=[{...w.state.goals[0]!,tasks:[waits,runs]}];
 w.advance(MIN);
 expect(w.check()).toEqual([]);
 expect(w.events(GOAL_SETTLED,'appr')).toEqual([expect.objectContaining({why:'moved',questions:[q.seq]})]);
 w.stop();
});

test('once per round, across restarts: the lead, then the advisor; advice_wanted lists it; #control learns no title or blocker',()=>{
 const w=setup();
 w.state.goals=[w.goal('ship',{repo:'secret-org/secret-repo',title:'SECRET-TITLE',blocker:'SECRET-BLOCKER',next:'SECRET-NEXT',status:'blocked'})];
 w.advance(H);
 w.check();
 expect(w.events(GOAL_IDLE)).toHaveLength(1);
 w.restart();w.check();w.restart();w.check();
 expect(w.events(GOAL_IDLE)).toHaveLength(1);
 w.advance(2*H-1);
 w.check();
 expect(w.messages(CONTROL_ROOM)).toEqual([]);
 w.advance(1);
 w.check();
 const [q]=w.messages(CONTROL_ROOM);
 expect(q).toMatchObject({kind:'question',mentions:['advisor'],goal:'ship',from:{kind:'brain',name:'hub'}});
 expect(q.text).toContain('@advisor The lead\'s goal ship has not moved for 3 hours: it is marked blocked.');
 expect(q.text).toContain('nobody replied there');
 const [up]=w.events(GOAL_ESCALATED,'ship');
 expect(up).toMatchObject({key:'ship',question:q.seq,episode:100*H,round:0,reason:'blocked',public:0,acknowledged:null,note:w.events(GOAL_IDLE)[0].note});
 // Nothing of the goal's own words in #control or in the escalation; the note in the lead's room has them.
 for(const secret of ['SECRET-TITLE','SECRET-BLOCKER','SECRET-NEXT','secret-org'])expect(JSON.stringify([q,up])).not.toContain(secret);
 expect(w.messages(followUpsRoom('secret-org/secret-repo'))[0].text).toContain('SECRET-BLOCKER');
 expect(w.r.asksAdvisor().map(m=>m.seq)).toEqual([q.seq]);
 // Not on any person's list: it names the advisor alone.
 expect(q.mentions).toEqual(['advisor']);
 for(let i=0;i<3;i++){w.advance(H);w.restart();w.check()}
 expect(w.events(GOAL_IDLE)).toHaveLength(1);
 expect(w.events(GOAL_ESCALATED)).toHaveLength(1);
 expect(w.messages(CONTROL_ROOM)).toHaveLength(1);
 w.stop();
});

test('a reply is an acknowledgement, not a resolution: it still goes up, saying who replied, when and where',()=>{
 const w=setup();
 w.state.goals=[w.goal('a'),w.goal('b'),w.goal('c')];
 w.advance(H);w.check();
 const notes=w.messages(followUpsRoom(repo)),note=(k:string)=>notes.find(n=>n.goal===k).seq;
 w.advance(10*MIN);
 const byLead=w.r.post(lead,followUpsRoom(repo),'Waiting on the release branch; I give it its next step tomorrow.',{reply_to:note('a')}).seq;
 const byOperator=w.reply(followUpsRoom(repo),note('b'),{kind:'person',login:'boss'});
 // The hub's own word under a note is nobody's acknowledgement.
 w.reply(followUpsRoom(repo),note('c'),{kind:'brain',name:'hub'},'note');
 w.advance(2*H-10*MIN);w.check();
 const ups=Object.fromEntries(w.events(GOAL_ESCALATED).map(e=>[e.key,e]));
 expect(Object.keys(ups).sort()).toEqual(['a','b','c']);
 expect(ups.a.acknowledged).toEqual({seq:byLead,at:100*H+H+10*MIN,by:'lead',name:'lead'});
 expect(ups.b.acknowledged).toMatchObject({seq:byOperator,by:'operator',name:'boss'});
 expect(ups.c.acknowledged).toBeNull();
 const text=(k:string)=>w.messages(CONTROL_ROOM).find(m=>m.goal===k).text;
 expect(text('a')).toContain(`the lead replied 2 hours ago (message ${byLead}), and it has not moved since`);
 expect(text('b')).toContain(`the operator boss replied 2 hours ago (message ${byOperator})`);
 expect(text('c')).toContain('nobody replied there');
 // What the lead said stays in its room.
 expect(text('a')).not.toContain('release branch');
 w.stop();
});

test('while it does not move: the lead is reminded each round, and the advisor asked again once its last question was answered',()=>{
 const w=setup({remindMs:6*H});
 w.state.goals=[w.goal('long')];
 w.advance(H);w.check();
 w.advance(2*H);w.check();
 const [q0]=w.messages(CONTROL_ROOM);
 // A round later: the lead again; the advisor's question is still open, so no second one beside it.
 w.advance(6*H);w.check();
 const told=w.events(GOAL_IDLE,'long');
 expect(told.map(e=>[e.round,e.episode])).toEqual([[0,100*H],[1,100*H]]);
 const notes=w.messages(followUpsRoom(repo));
 expect(notes[1].text).toContain('Reminder 1: goal');
 expect(notes[1].text).toContain('first told 8 hours ago');
 w.advance(2*H);w.check();
 expect(w.messages(CONTROL_ROOM)).toHaveLength(1);
 // The advisor answers: at the next look past the round's wait, it is asked again, saying it was told twice.
 w.reply(CONTROL_ROOM,q0.seq,{kind:'advisor',name:'morsel'},'answer');
 w.check();
 const qs=w.messages(CONTROL_ROOM).filter(m=>m.kind==='question');
 expect(qs).toHaveLength(2);
 expect(qs[1].text).toContain('2 times');
 expect(w.events(GOAL_ESCALATED,'long').map(e=>e.round)).toEqual([0,1]);
 // It moves: the open question is answered by the hub, the one the advisor answered is left alone.
 w.state.goals=[{...w.state.goals[0]!,progress_at:w.now}];
 w.check();
 expect(w.events(GOAL_SETTLED,'long')).toEqual([expect.objectContaining({why:'moved',episode:100*H,questions:[qs[1].seq]})]);
 expect(w.messages(CONTROL_ROOM).filter(m=>m.kind==='answer'&&m.from.name==='hub').map(m=>m.reply_to)).toEqual([qs[1].seq]);
 w.stop();
});

test('without an advisor the lead is still reminded each round; an advisor that comes later is asked at the next look',()=>{
 const w=setup({advisor:false,remindMs:6*H});
 w.state.goals=[w.goal('solo')];
 w.advance(H);w.check();
 w.advance(13*H);w.check();
 expect(w.events(GOAL_ESCALATED)).toEqual([]);
 expect(w.messages(CONTROL_ROOM)).toEqual([]);
 w.advance(6*H);w.check();
 expect(w.events(GOAL_IDLE,'solo').map(e=>e.round)).toEqual([0,1,2]);
 w.state.advisor=true;
 w.check();
 expect(w.events(GOAL_ESCALATED)).toEqual([]);
 // Asked escalateMs after the round's note.
 w.advance(2*H);w.check();
 expect(w.events(GOAL_ESCALATED)).toEqual([expect.objectContaining({round:2})]);
 w.stop();
});

test('a look that finds nothing new writes nothing, paused and done goals neither, and reads the log only through what is kept',()=>{
 const w=setup();
 const running=w.task('assigned');w.attempt(running);
 w.state.goals=[w.goal('idle'),w.goal('paused',{status:'paused'}),w.goal('done',{status:'done'}),w.goal('busy',{tasks:[running]}),w.goal('fresh')];
 w.advance(H);
 w.check();
 // Two told (idle, and fresh, an hour old now), and the two seen held once: four writes.
 expect(w.count.writes).toBe(4);
 expect(w.events(GOAL_STATE).map(e=>e.key)).toEqual(['paused','done']);
 const version=w.db.version('event');
 w.count.writes=0;w.count.eventFinds=0;
 for(let i=0;i<20;i++){w.advance(5*MIN-1);w.state.goals=[...w.state.goals.slice(0,4),w.goal('fresh')];w.check()}
 w.restart();w.check();
 expect(w.count.writes).toBe(0);
 expect(w.db.version('event')).toBe(version);
 // The kept events (kept-events.ts), never a search of the event table per goal.
 expect(w.count.eventFinds).toBe(0);
 // What is due is written, still without a search of the log.
 w.state.goals=w.state.goals.slice(0,4);
 w.advance(2*H);w.check();
 expect(w.count.writes).toBe(1);
 expect(w.count.eventFinds).toBe(0);
 expect(w.events(GOAL_ESCALATED).map(e=>e.key)).toEqual(['idle']);
 expect(w.events(GOAL_SETTLED)).toEqual([]);
 w.stop();
});

test('planning alone counts for nothing: it neither puts the reminder off nor tells it again',()=>{
 const w=setup();
 const g=w.goal('plan');
 w.state.goals=[g];
 // Every twenty minutes the plan changes (next, blocker text, priority): updated_at and revision move, progress does not.
 const churn=()=>{w.state.goals=[{...w.state.goals[0]!,updated_at:w.now,revision:w.state.goals[0]!.revision+1,next:`step ${w.now}`,priority:w.state.goals[0]!.priority+1}]};
 for(let t=0;t<3;t++){w.advance(20*MIN);churn();w.check()}
 expect(w.events(GOAL_IDLE,'plan')).toHaveLength(1);
 expect(w.events(GOAL_IDLE,'plan')[0]).toMatchObject({episode:g.progress_at,reason:'no-tasks'});
 for(let t=0;t<6;t++){w.advance(20*MIN);churn();w.check()}
 expect(w.events(GOAL_IDLE,'plan')).toHaveLength(1);
 expect(w.events(GOAL_ESCALATED,'plan')).toHaveLength(1);
 expect(w.messages(followUpsRoom(repo))[0].text).toContain('Editing its plan or replying here does not count as moving it');
 w.stop();
});

test('progress starts a new spell: what went up is answered and leaves the advisor\'s list; the next spell is told again',()=>{
 const w=setup();
 const t1=w.task('open');
 w.state.goals=[w.goal('fix',{tasks:[t1]})];
 w.advance(H);w.check();
 w.advance(2*H);w.check();
 const [q]=w.messages(CONTROL_ROOM);
 expect(q.kind).toBe('question');
 // A node takes the task: it runs, so it moved.
 w.db.update('task',{id:t1},{state:'assigned'});w.attempt(t1);
 w.advance(MIN);w.check();
 const [,a]=w.messages(CONTROL_ROOM);
 expect(a).toMatchObject({kind:'answer',reply_to:q.seq,goal:'fix'});
 expect(w.events(GOAL_SETTLED,'fix')).toEqual([expect.objectContaining({why:'moved',questions:[q.seq],episode:100*H})]);
 expect(w.r.asksAdvisor()).toEqual([]);
 // It ends; the goal has nothing after it: a new spell from the end, told once it is an hour old.
 w.advance(10*MIN);
 w.db.update('task',{id:t1},{state:'done',ended_at:w.now});w.db.update('attempt',{task:t1,n:1},{ended_at:w.now});
 const end=w.now;
 w.advance(H-1);w.check();
 expect(w.events(GOAL_IDLE,'fix')).toHaveLength(1);
 w.advance(1);w.check();
 expect(w.events(GOAL_IDLE,'fix').map(e=>[e.episode,e.reason,e.round])).toEqual([[100*H,'queued',0],[end,'tasks-done',0]]);
 // Progress the goal records itself counts too.
 w.state.goals=[{...w.state.goals[0]!,progress_at:w.now}];
 w.advance(H);w.check();
 expect(w.events(GOAL_IDLE,'fix')).toHaveLength(3);
 w.stop();
});

test('paused and done are respected: a paused goal answers what went up and is quiet; resumed, its clock starts again',()=>{
 const w=setup();
 w.state.goals=[w.goal('p'),w.goal('d')];
 w.advance(H);w.check();
 w.advance(2*H);w.check();
 expect(w.messages(CONTROL_ROOM)).toHaveLength(2);
 w.state.goals=[{...w.state.goals[0]!,status:'paused'},{...w.state.goals[1]!,status:'done'}];
 w.advance(MIN);w.check();
 expect(w.events(GOAL_SETTLED).map(e=>[e.key,e.why])).toEqual([['p','paused'],['d','done']]);
 expect(w.events(GOAL_STATE).map(e=>[e.key,e.status])).toEqual([['p','paused'],['d','done']]);
 expect(w.r.asksAdvisor()).toEqual([]);
 w.count.writes=0;
 for(let i=0;i<30;i++){w.advance(H);w.restart();w.check()}
 expect(w.count.writes).toBe(0);
 expect(w.events(GOAL_IDLE)).toHaveLength(2);
 // Resumed with no progress since: not idle until an hour after the hub saw it live again, then a new spell.
 w.state.goals=[{...w.state.goals[0]!,status:'active'},w.state.goals[1]!];
 w.check();
 const back=w.now;
 expect(w.events(GOAL_STATE,'p').map(e=>e.status)).toEqual(['paused','active']);
 w.advance(H-1);w.check();
 expect(w.events(GOAL_IDLE,'p')).toHaveLength(1);
 w.advance(1);w.restart();w.check();
 expect(w.events(GOAL_IDLE,'p').map(e=>e.episode)).toEqual([100*H,back]);
 expect(w.events(GOAL_STATE)).toHaveLength(3);
 w.stop();
});

test('a goal gone from the list with a question up: the hub answers it',()=>{
 const w=setup();
 w.state.goals=[w.goal('gone'),w.goal('stays')];
 w.advance(3*H);w.check();w.advance(2*H);w.check();
 expect(w.events(GOAL_ESCALATED)).toHaveLength(2);
 w.state.goals=[w.state.goals[1]!];
 w.check();w.restart();w.check();
 expect(w.events(GOAL_SETTLED).map(e=>[e.key,e.why])).toEqual([['gone','gone']]);
 expect(w.r.asksAdvisor().map(m=>m.seq)).toEqual(w.events(GOAL_ESCALATED,'stays').map(e=>e.question));
 w.stop();
});

test('at start and then every everyMs; a list that fails is logged and tells nothing; stop ends the timer',()=>{
 const w=setup({atStart:true});
 expect(w.state.timers.map(t=>t.ms)).toEqual([5*MIN]);
 w.state.goals=[w.goal('tick')];
 w.advance(H);
 w.state.timers[0]!.fn();
 expect(w.events(GOAL_IDLE)).toHaveLength(1);
 // A start finds what stood idle while the hub was down, and tells only what was not told.
 w.state.goals=[...w.state.goals,w.goal('down',{progress_at:w.now-5*H,updated_at:w.now-5*H})];
 w.restart();
 expect(w.events(GOAL_IDLE).map(e=>e.key)).toEqual(['tick','down']);
 expect(w.state.timers).toHaveLength(1);
 // With a question up, a list that cannot be read says nothing: nothing is told, and nothing is answered as gone.
 w.advance(2*H);w.check();
 expect(w.events(GOAL_ESCALATED)).toHaveLength(2);
 const list=w.state.goals,before=w.db.count('event');
 w.state.goals=null as any;
 expect(()=>w.state.timers[0]!.fn()).not.toThrow();
 w.restart();
 expect(w.db.count('event')).toBe(before);
 expect(w.state.logs.filter(l=>l.job==='goal-wakes'&&l.level==='warn')).toHaveLength(2);
 w.state.goals=list;
 w.check();
 expect(w.events(GOAL_SETTLED)).toEqual([]);
 w.stop();
 expect(w.state.timers).toEqual([]);
});

test('goalIdle: what moved is the goal\'s progress, its tasks opening, attempts and ends; never updated_at; waiting is no running',()=>{
 const w=setup();
 const start=w.now;
 const t=w.task('open',{created_at:start-10*H});
 const g=w.goal('g',{tasks:[t,t,-1,999999],progress_at:start-10*H,updated_at:start,revision:40});
 expect(goalIdle(w.s,g,start,H)).toMatchObject({episode:start-10*H,reason:'queued',open:[t]});
 w.attempt(t,{assigned_at:start-2*H,ended_at:start-90*MIN});
 expect(goalIdle(w.s,g,start,H)).toMatchObject({episode:start-90*MIN,idle_ms:90*MIN});
 expect(goalIdle(w.s,g,start,2*H)).toBeNull();
 // Waiting on an approval since its attempt began: stalled, and named before the queue.
 const a=w.task('waiting',{created_at:start-5*H});
 expect(goalIdle(w.s,{...g,tasks:[t,a]},start,H)).toMatchObject({reason:'approval',waiting:[a],open:[t]});
 // No progress recorded yet: when it was written stands in.
 expect(goalIdle(w.s,w.goal('new',{progress_at:0,updated_at:start-3*H}),start,H)).toMatchObject({episode:start-3*H,reason:'no-tasks'});
 // A resume the hub saw later counts.
 expect(goalIdle(w.s,w.goal('r',{progress_at:start-5*H}),start,H,start-30*MIN)).toBeNull();
 w.stop();
});

test('a malformed goal on the list is logged and skipped, never taken as gone; an invalid repo tells nothing',()=>{
 const w=setup();
 w.state.goals=[w.goal('k')];
 w.advance(3*H);w.check();w.advance(2*H);w.check();
 expect(w.events(GOAL_ESCALATED)).toHaveLength(1);
 // The same key comes back broken (no repo, tasks not a list): still on the list, so its question stays up.
 w.state.goals=[{...w.goal('k'),repo:''},{...w.goal('odd'),tasks:null as any},w.goal('bad',{repo:'not a repo'})];
 w.advance(MIN);w.check();
 expect(w.events(GOAL_SETTLED)).toEqual([]);
 expect(w.state.logs.some(l=>l.goal==='k'&&l.error==='no repo')).toBe(true);
 w.advance(2*H);w.check();
 expect(w.events(GOAL_IDLE).map(e=>e.key)).toEqual(['k','odd']);
 expect(w.state.logs.some(l=>l.goal==='bad'&&String(l.error).startsWith('no follow-ups room'))).toBe(true);
 expect(w.db.count('room',{name:followUpsRoom('not a repo')})).toBe(0);
 w.stop();
});
