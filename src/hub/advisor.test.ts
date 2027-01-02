import {handoffs} from '../../board/src/handoffs';
import {expect,test} from 'bun:test';
import {createToken,tokenScope} from './tokens';
import {fakeGitHub,give,startHub} from './testing';

// The advisor (HUB.md, The advisor): whom the lead consults before a person. It reads and answers; nothing it says decides.

const repo='octo/project',room='#octo/project/6';
async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,autofill:false,backlog:{minMs:0,refreshMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'claude',Date.now(),'lead'),advisor=createToken(h.db,'morsel',Date.now(),'advisor','robot-ray');
 return {h,lead,advisor};
}

test('the lead asks the advisor, waits and gets the answer; the question holds nothing up and is on no person\'s list',async()=>{
 const {h,lead,advisor}=await world();
 try{
  expect(tokenScope(h.db,'morsel')).toBe('advisor');
  const waits=h.tool(advisor,'advice_wanted',{wait_seconds:5}) as Promise<any>;
  const asked=h.tool(lead,'ask',{who:'advisor',room,text:'Is one fix enough here?',wait_seconds:5}) as Promise<any>;
  const {questions}=await waits;
  expect(questions).toEqual([expect.objectContaining({room,text:'Is one fix enough here?'})]);
  const board=await h.board(h.signIn('boss',5));
  expect((await board.request('needs.list')).needs).toEqual([]);
  const b=await h.tool(lead,'backlog',{accounted:true}) as any;
  expect(b.entries.map((x:any)=>x.number)).toEqual([6]);
  await h.tool(advisor,'room_post',{room,kind:'answer',reply_to:questions[0].question,text:'Yes: both paths meet in one place.'});
  expect((await asked).answer).toMatchObject({text:'Yes: both paths meet in one place.',from:{kind:'advisor',name:'morsel'}});
  expect((await h.tool(advisor,'advice_wanted') as any).questions).toEqual([]);
 }finally{await h.stop()}
});

test('it acts as the lead does, but its word in a room decides nothing: it records no decision, answers no question of others, and the bus refuses its token',async()=>{
 const {h,lead,advisor}=await world();
 try{
  const names=async(t:string)=>(await h.mcp(t,'tools/list')).result.tools.map((x:any)=>x.name) as string[];
  const mine=await names(advisor),leads=await names(lead);
  // What the lead has and it has not: people's own conversations with the lead, the lead's linked account, access.
  expect(leads.filter(n=>!mine.includes(n)).sort()).toEqual(['ask','events_since','goal_create','goal_get','goal_list','goal_update','lead_actions','loop_get','loop_list','loop_register','loop_settle','review_claim','review_complete']);
  expect(mine.filter(n=>!leads.includes(n)).sort()).toEqual(['advice_wanted','ask_person']);
  expect(mine.filter(n=>n.startsWith('token_'))).toEqual([]);
  await h.tool(advisor,'item_give',{repo,number:6,role:'triage',why:'The lead is away.'});
  expect(h.db.find<{data:string}>('event',{type:'action.item_give'},{cols:['data']}).map(e=>JSON.parse(e.data).by)).toEqual([expect.objectContaining({token:'morsel',scope:'advisor'})]);
  await h.tool(lead,'ask',{who:'advisor',room,text:'Anything?'});
  const board=await h.board(h.signIn('boss',5));
  const q={question:(await board.request('room.post',{room,kind:'question',text:'@maintainers Break the format?'})).seq};
  await expect(h.tool(advisor,'room_post',{room,kind:'answer',reply_to:q.question,text:'Yes.'})).rejects.toThrow('not the advisor');
  await expect(h.tool(advisor,'room_post',{room,reply_to:q.question,text:'Yes.'})).rejects.toThrow('not the advisor');
  for(const kind of ['decision','question','approval.request'])await expect(h.tool(advisor,'room_post',{room,kind,text:'x'})).rejects.toThrow('The advisor answers');
  await h.tool(advisor,'room_post',{room,text:'@lead DECISION: break it\nDECISION: break it'});
  expect(h.db.count('event',{type:'decision.recorded'})).toBe(0);
  await expect(h.connect(advisor)).rejects.toThrow();
 }finally{await h.stop()}
});

test('an agent is sent to the lead, and a person\'s own room with the lead is closed to the advisor',async()=>{
 const {h,advisor}=await world();
 try{
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await give(h,repo,6,'triage');
  const a=await c.next('task.assign');
  await expect(h.tool(a.mcp.token,'room_post',{room,text:'@advisor which one?'})).rejects.toThrow('Agents ask the lead');
  const board=await h.board(h.signIn('boss',5));
  await board.request('room.post',{room:'#lead/boss',text:'Between us, not for @advisor.'});
  await expect(h.tool(advisor,'room_read',{room:'#lead/boss'})).rejects.toThrow();
  expect((await h.tool(advisor,'rooms_list') as any).map?.((r:any)=>r.room)??[]).not.toContain('#lead/boss');
 }finally{await h.stop()}
});

test('a question is for whom it was put to: naming a person or the advisor in its words asks neither',async()=>{
 const {h,lead}=await world();
 try{
  const boss=await h.board(h.signIn('boss',5));
  await h.tool(lead,'ask',{who:'advisor',room,text:'@boss decided to keep the format. How did you test it?'});
  expect((await boss.request('needs.list')).needs).toEqual([]);
  expect(h.hub.rooms.asksAdvisor()).toHaveLength(1);
  await h.tool(lead,'ask',{who:'boss',room,text:'@advisor says keep the format. Do you agree?'});
  // Put to the person, it is the advisor's first all the same.
  expect((await boss.request('needs.list')).needs).toEqual([]);
  expect(h.hub.rooms.asksAdvisor()).toHaveLength(2);
 }finally{await h.stop()}
});

test('what the lead asks a person comes to the advisor first: it answers, or puts it to them, and the lead hears either way',async()=>{
 const {h,lead,advisor}=await world();
 try{
  const boss=await h.board(h.signIn('boss',5)),needs=async()=>(await boss.request('needs.list')).needs as any[];
  const open=async()=>(await h.tool(advisor,'advice_wanted') as any).questions as any[];
  const answers=(q:number)=>h.hub.store.since(0).filter(e=>e.type==='room.message'&&e.data.reply_to===q&&e.data.kind==='answer').map(e=>e.data);
  const one=(await h.tool(lead,'ask',{who:'boss',room,text:'Keep the old name?',options:['Keep it','Rename it']}) as any).question;
  expect(await needs()).toEqual([]);
  expect(await open()).toMatchObject([{question:one,for:'boss'}]);
  // The lead's own later word answers nothing.
  await h.tool(lead,'room_post',{room,reply_to:one,text:'It is used in two places.'});
  await h.tool(advisor,'room_post',{room,kind:'answer',reply_to:one,text:'Keep it: scripts use it.'});
  expect(answers(one)).toMatchObject([{from:{kind:'advisor'},for:'brain'}]);
  expect([await open(),await needs()]).toEqual([[],[]]);
  // One only a person can decide.
  const two=(await h.tool(lead,'ask',{who:'boss',room,text:'Drop Windows?',options:['Drop it','Keep it']}) as any).question;
  const put=(await h.tool(advisor,'ask_person',{question:two,text:'Few use it. I recommend dropping it. Drop Windows?'}) as any).question;
  expect(await needs()).toMatchObject([{request:put,from:{kind:'advisor'},options:[{label:'Drop it'},{label:'Keep it'}]}]);
  expect(await open()).toEqual([]);
  await boss.request('room.post',{room,kind:'answer',reply_to:put,choice:'Drop it'});
  expect(answers(two)).toMatchObject([{from:{kind:'person',login:'boss'},choice:'Drop it'}]);
  const history=await h.tool(lead,"room_read",{room}) as any[];
  const actual=history.find(m=>m.reply_to===put);
  expect(actual.from.login).toBe("boss");
  expect(history.find(m=>m.reply_to===two)).toMatchObject({copy_of:actual.seq});
  expect(await needs()).toEqual([]);
  await expect(h.tool(advisor,'ask_person',{question:two,text:'Again?'})).rejects.toThrow('answered');
  // It asks nothing of its own.
  const mine=await h.tool(lead,'room_post',{room,text:'A word.'}) as any;
  await expect(h.tool(advisor,'ask_person',{question:mine.seq,text:'So?'})).rejects.toThrow('not a question');
 }finally{await h.stop()}
});

test('an agent\'s question goes up step by step: the lead, the advisor, a person; the answer comes all the way down',async()=>{
 let ahead=0;
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'x\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss'],autofill:false,now:()=>Date.now()+ahead,idle:{leadWaitMs:60_000},advisorWaitMs:120_000});
 try{
  await h.hub.start();
  const lead=createToken(h.db,'claude',Date.now(),'lead'),advisor=createToken(h.db,'morsel',Date.now(),'advisor');
  await (await h.connect(lead)).request('subscribe',{topics:['rooms']});
  await give(h,repo,6,'fix');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign'),boss=await h.board(h.signIn('boss',5)),needs=async()=>((await boss.request('needs.list')).needs as any[]).map(n=>n.request);
  const open=async()=>((await h.tool(advisor,'advice_wanted') as any).questions as any[]).map(q=>q.question);
  const ask=async(question:string)=>(await h.tool(a.mcp.token,'room_ask',{room,question,who:'boss',wait_seconds:0}) as any).question as number;
  const state=()=>h.hub.coord.task(Number(a.task))!.state;
  const q=await ask('Which format?');
  expect([await needs(),await open()]).toEqual([[],[]]);
  const up=(await h.tool(lead,'ask',{who:'boss',room,text:'Which format? I cannot tell.',passes:q}) as any).question;
  expect([await needs(),await open()]).toEqual([[],[up]]);
  const top=(await h.tool(advisor,'ask_person',{question:up,text:'Two formats are in use. Which one?'}) as any).question;
  expect(await needs()).toEqual([top]);
  expect(state()).toBe('waiting');
  await boss.request('room.post',{room,kind:'answer',reply_to:top,text:'The new one.'});
  expect(h.hub.store.since(0).filter(e=>e.data?.reply_to===q&&e.data.kind==='answer').map(e=>[e.data.text,e.data.from.login])).toEqual([['The new one.','boss']]);
  expect(state()).toBe('assigned');
  // The lead leaves one: after its time the advisor sees it, after the advisor's time the person does.
  const left=await ask('And the name?');
  expect(await open()).toEqual([]);
  ahead+=61_000;
  expect([await needs(),await open()]).toEqual([[],[left]]);
  ahead+=120_000;
  expect(await needs()).toEqual([left]);
 }finally{await h.stop()}
});

test('an item\'s room reads as talk: an agent\'s report is its own word, the hub\'s notes come only when asked for',async()=>{
 const {h,lead}=await world();
 try{
  await give(h,repo,6,'triage');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'It crashes on empty input.\nACCEPT: no crash',patch:''});
  await h.hub.publish.idle();
  h.hub.store.write(emit=>emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:'Why this task: a rule.',mentions:[]},false));
  const said=await h.tool(lead,'room_read',{room}) as any[];
  expect(said.map(m=>[m.from,m.text.split('\n')[0]])).toEqual([[{kind:'agent',login:'alice',task:Number(a.task)},'It crashes on empty input.']]);
  expect((await h.tool(lead,'room_read',{room,notes:true}) as any[]).some(m=>m.text.startsWith('Why this task'))).toBe(true);
  // A report an older hub kept as its own note.
  h.hub.store.write(emit=>emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:'Old report.',mentions:[],report:3,task:3},false));
  expect((await h.tool(lead,'room_read',{room}) as any[]).at(-1)).toMatchObject({from:{kind:'agent',task:3},text:'Old report.'});
 }finally{await h.stop()}
});

test('the control room is there from the start; the empty room it took the place of goes, one with words stays',async()=>{
 const w=await world();
 const db=w.h.db,old='#advisor';
 for(const said of [false,true]){
  db.insert('room',{name:old,public:0,task:null,created_at:Date.now()},{or:'ignore'});
  if(said)w.h.hub.store.write(emit=>emit('room.message',old,{from:{kind:'person',login:'boss'},kind:'message',text:'Hello.',mentions:[]},false));
  await w.h.stop();
  const h=await startHub({db,operators:['boss']});
  try{
   await h.hub.start();
   const op=createToken(db,`ops-${said}`,Date.now(),'operator');
   expect(db.get('room',{name:'#control'},{cols:['public']})).toEqual({public:0});
   expect(db.exists('room',{name:old})).toBe(said);
   await expect(h.tool(op,'room_create',{room:'#control',public:true})).rejects.toThrow('Room names look like');
  }finally{await h.stop()}
 }
});

test('what is said in the control room reaches whom it is for; what they said in other rooms is listed beside it',async()=>{
 const w=await world(),own='#control';
 await w.h.stop();
 const h=await startHub({db:w.h.db,operators:['boss']}),{lead,advisor}=w;
 try{
  await h.hub.start();
  // Before: a conversation in an issue's room.
  h.db.insert('room',{name:room,public:0,task:null,created_at:Date.now()},{or:'ignore'});
  await h.tool(lead,'room_post',{room,text:'@advisor The audit can start.'});
  await h.tool(advisor,'room_post',{room,text:'Finish the urgent ones first.'});
  await h.tool(lead,'room_post',{room,text:'Not about the two of them.'});
  // In their room the lead's question comes to the advisor, and the advisor's word to the lead.
  await h.tool(lead,'ask',{who:'advisor',room:own,text:'Which goes first?'});
  const wanted=async()=>(await h.tool(advisor,'advice_wanted')).questions as any[];
  const [q]=await wanted();
  expect(q).toMatchObject({room:own,text:'Which goes first?'});
  await h.tool(advisor,'room_post',{room:own,kind:'answer',reply_to:q.question,text:'The audit.'});
  const said=()=>h.db.find<{seq:number,data:string}>('event',{type:'room.message',subject:own},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
  expect(said().at(-1)).toMatchObject({from:{kind:'advisor'},for:'brain'});
  const board=await h.board(h.signIn('boss',5)),stranger=await h.board(h.signIn('reader',9));
  const say=async(text:string)=>{await board.request('room.post',{room:own,text});return said().at(-1)!};
  // A person speaks to the lead; to the advisor by its address, or under its word.
  expect((await say('Start tomorrow.')).for).toBe('brain');
  expect(await wanted()).toEqual([]);
  const waits=h.tool(advisor,'advice_wanted',{wait_seconds:5}) as Promise<any>;
  const one=await say('@advisor What do you think?');
  expect(one.for).toBeUndefined();
  expect((await waits).questions).toEqual([expect.objectContaining({question:one.seq,room:own,text:expect.stringContaining('@boss, a person, wrote to you:\n\n@advisor What do you think?')})]);
  await h.tool(advisor,'room_post',{room:own,kind:'answer',reply_to:one.seq,text:'It holds.'});
  expect(await wanted()).toEqual([]);
  // The answer is for the one who asked: it mentions them and is unread for them, though it asks nothing and waits on nobody.
  const answer=said().at(-1)!;
  expect(answer.mentions).toEqual(['boss']);
  const snap=async()=>(await board.request('snapshot',{}) as any).board;
  let now=await snap();
  expect(now.rooms.find((r:any)=>r.room===own)).toMatchObject({unread:1,unread_seqs:[answer.seq]});
  expect(now.waiting).toEqual([]);
  await h.tool(lead,'room_post',{room:own,text:'Three tasks run.'});
  now=await snap();
  expect(now.rooms.find((r:any)=>r.room===own)).toMatchObject({unread:1,new:true});
  await board.request('room.post',{room:own,text:'And if it does not?',reply_to:answer.seq});
  const under=said().at(-1)!;
  expect(under.for).toBeUndefined();
  expect((await wanted()).map(x=>x.question)).toEqual([under.seq]);
  await h.tool(advisor,'room_post',{room:own,reply_to:under.seq,text:'Then stop.'});
  const both=await say('@lead @advisor Go on.');
  expect(both.for).toBe('brain');
  expect((await wanted()).map(x=>x.question)).toEqual([both.seq]);
  await h.tool(lead,'room_post',{room:own,reply_to:both.seq,text:'I do.'});
  expect(await wanted()).toEqual([]);
  // The lead's question to a person here is theirs at once; its answer goes to the lead.
  const asked=await h.tool(lead,'ask',{who:'boss',room:own,text:'Tonight?'}) as any;
  expect((await snap()).waiting.map((x:any)=>x.request)).toEqual([asked.question]);
  await board.request('room.post',{room:own,kind:'answer',text:'Yes.',reply_to:asked.question});
  expect(said().at(-1)!.for).toBe('brain');
  // The lead's word to @advisor comes to it without being a question; one that names nobody does not. Waited for, too.
  const next=h.tool(advisor,'advice_wanted',{wait_seconds:5}) as Promise<any>;
  await h.tool(lead,'room_post',{room:own,text:'Three nodes are free.'});
  expect(await wanted()).toEqual([]);
  await h.tool(lead,'room_post',{room:own,text:'@advisor The nodes are clean: may I begin?'});
  const heard=(await next).questions;
  expect(heard).toEqual([expect.objectContaining({room:own,text:'@advisor The nodes are clean: may I begin?'})]);
  await h.tool(advisor,'room_post',{room:own,kind:'answer',reply_to:heard[0].question,text:'Yes.'});
  expect(await wanted()).toEqual([]);
  // One decision in #control, with the original wording and both receipts retained.
  const original=(await h.tool(lead,'ask',{who:'advisor',room:own,text:'Publish?',options:['Yes','No']}) as any).question;
  const forwarded=(await h.tool(advisor,'ask_person',{question:original,who:'boss',text:'Open the proposal?',options:['Open','Wait']}) as any).question;
  await board.request('room.post',{room:own,kind:'answer',reply_to:forwarded,choice:'Open'});
  const thread=(await board.request('room.read',{room:own}) as any).messages.filter((m:any)=>m.seq>=original);
  const shown=handoffs(thread,null);
  expect(shown.passed.get(original)).toBe(forwarded);
  expect(shown.messages.map(m=>m.text)).toEqual(['Publish?','Open the proposal?','Open']);
  expect(thread.at(-1)).toMatchObject({reply_to:original,copy_of:thread[2].seq});
  // Who fills the role, and what the two said elsewhere.
  const list=await board.request('advisor.list',{}) as any;
  expect(list.advisors).toEqual([{name:'morsel',github:'robot-ray'}]);
  expect(list.messages.map((m:any)=>[m.room,m.text])).toEqual([[room,'@advisor The audit can start.'],[room,'Finish the urgent ones first.']]);
  await expect(stranger.request('advisor.list',{})).rejects.toThrow('Only the lead, the advisor');
  await expect(stranger.request('room.read',{room:own})).rejects.toThrow('Not allowed in this room');
  expect((await stranger.request('rooms.list') as any).rooms.map((r:any)=>r.room)).not.toContain(own);
 }finally{await h.stop()}
});

test('the board has the control room at once, also while nobody spoke in it and many rooms are newer',async()=>{
 let at=Date.now();
 const h=await startHub({operators:['boss'],now:()=>at});
 try{
  const op=createToken(h.db,'ops',Date.now(),'operator');
  await h.tool(op,'token_create',{name:'someone-else',scope:'advisor'});
  for(let i=0;i<45;i++){at+=10_000;await h.tool(op,'room_create',{room:`#talk-${i}`,public:true});await h.tool(op,'room_post',{room:`#talk-${i}`,text:'Hello.'})}
  const rooms=async(login:string,id:number)=>((await (await h.board(h.signIn(login,id))).request('snapshot',{})) as any).board.rooms.map((r:any)=>r.room) as string[];
  expect(await rooms('boss',5)).toContain('#control');
  expect(await rooms('reader',9)).not.toContain('#control');
 }finally{await h.stop()}
});

test('board folds only linked handoffs; history windows and links retain the answer',()=>{
 const base={room:'#control',ts:1,mentions:[],from:{kind:'person' as const,login:'p'},text:'Same'};
 const pair=[{...base,seq:1,kind:'question' as const},{...base,seq:2,kind:'question' as const,passes:1}];
 const answer={...base,seq:3,kind:'answer' as const,reply_to:2};
 const copy={...answer,seq:4,reply_to:1,copy_of:3};
 const all=[...pair,answer,copy,{...answer,seq:5}];
 expect(handoffs(all,null).passed.get(1)).toBe(2);
 expect(handoffs(all,null).messages.map(m=>m.seq)).toEqual([1,2,3,5]);
 expect(handoffs(all,4).messages).toEqual(all);
 expect(handoffs([copy],null).messages).toEqual([copy]);
});

test('a repeated pass supersedes only the same audience and copies still carry receipts',()=>{
 const m={room:'#control',ts:1,mentions:['boss'],from:{kind:'advisor' as const},text:'Ask',kind:'question' as const,passes:1};
 const asks=[{...m,seq:2},{...m,seq:3},{...m,seq:4,mentions:['other']}];
 const pending=handoffs(asks,null);
 expect(pending.passed.get(2)).toBe(3);
 expect(pending.passed.has(3)).toBe(false);
 const answer={...m,passes:undefined,seq:5,kind:'answer' as const,reply_to:2};
 const finished=handoffs([...asks,answer,{...answer,seq:6,reply_to:1,copy_of:5}],null);
 expect(finished.copies.get(6)).toBe(5);
 expect(finished.closed.has(3)).toBe(true);
 expect(finished.closed.has(4)).toBe(true);
 expect(handoffs([...asks,{...answer,reply_to:1,undecided:true}],null).closed.size).toBe(0);
});
