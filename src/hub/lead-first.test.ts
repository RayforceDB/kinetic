import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// Questions to @operators and @maintainers are the lead's first while it listens (rooms.ts, board.ts; HUB.md,
// Rooms and approvals): people get what the lead passed on, or left unanswered.

const repo='octo/project',room='#octo/project/6';
const diff=(n:number)=>`diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+${n}\n`;
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,data:string}>('event',{type},{order:'seq',cols:['seq','data']}).map(e=>({seq:e.seq,...JSON.parse(e.data)}));
async function world(o:{lead?:boolean,rounds?:number}={}){
 const gh=fakeGitHub();let ahead=0;
 gh.addRepo(9,{id:100,full_name:repo,files:{'a.ts':'a\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,operators:['boss'],now:()=>Date.now()+ahead,drafts:{rounds:o.rounds??1},idle:{leadWaitMs:60_000}});
 await h.hub.start();
 await give(h,repo,6,'fix');
 const token=createToken(h.db,'morsel',Date.now(),'lead');
 const lead=o.lead===false?null:await h.connect(token);
 await lead?.request('subscribe',{topics:['rooms']});
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 const board=await h.board(h.signIn('boss',5));
 return {gh,h,token,c,board,pass:(ms:number)=>{ahead+=ms},needs:async()=>(await board.request('needs.list')).needs as any[],
  unread:async()=>((await board.request('snapshot')).board.rooms as any[]).find(r=>r.room===room)?.unread};
}
const said=(h:StartedHub,seq:number)=>events(h,'room.message').filter(e=>e.reply_to===seq);
async function agentAsks(h:StartedHub,c:BusClient,o:Record<string,unknown>={}){
 const a=await c.next('task.assign');
 const r=await h.tool(a.mcp.token,'room_ask',{room,question:'Is the change for depth 10 acceptable?',who:'maintainers',wait_seconds:0,...o});
 return {a,q:r.question as number};
}

test('an agent\'s question to the maintainers goes to the lead; its answer ends it and the task goes on',async()=>{
 const {h,token,c,needs,unread}=await world();
 try{
  await unread();
  const {a,q}=await agentAsks(h,c);
  expect(events(h,'room.message').find(e=>e.seq===q)).toMatchObject({for:'brain',mentions:['maintainers'],lead_until:expect.any(Number)});
  expect(await needs()).toEqual([]);
  expect(await unread()).toBe(0);
  expect(h.hub.coord.task(Number(a.task))!.state).toBe('waiting');
  // Said as a plain reply: still its answer.
  await h.tool(token,'room_post',{room,text:'Yes: decided in #5.',reply_to:q});
  expect(said(h,q)).toEqual([expect.objectContaining({kind:'answer'})]);
  expect(h.hub.coord.task(Number(a.task))!.state).toBe('assigned');
  expect(await needs()).toEqual([]);
 }finally{await h.stop()}
});

test('what the lead does not answer in time reaches people; a question to someone by name is the lead\'s first too; with no lead there, people\'s at once',async()=>{
 const w=await world();
 try{
  await w.unread();
  const {a,q}=await agentAsks(w.h,w.c);
  expect(await w.needs()).toEqual([]);
  w.pass(61_000);
  expect((await w.needs()).map(n=>[n.request,n.to])).toEqual([[q,'maintainers']]);
  expect(await w.unread()).toBe(1);
  const named=(await w.h.tool(a.mcp.token,'room_ask',{room,question:'And you?',who:'boss',wait_seconds:0})).question;
  expect((await w.needs()).map(n=>n.request)).toEqual([q]);
  w.pass(61_000);
  expect((await w.needs()).map(n=>n.request).sort()).toEqual([q,named].sort());
 }finally{await w.h.stop()}
 const x=await world({lead:false});
 try{
  const {q}=await agentAsks(x.h,x.c);
  expect(events(x.h,'room.message').find(e=>e.seq===q)!.lead_until).toBeUndefined();
  expect((await x.needs()).map(n=>n.request)).toEqual([q]);
 }finally{await x.h.stop()}
});

test('the lead passes a question on in its own words: people see that one only, and the answer answers both',async()=>{
 const {h,token,c,board,needs,pass}=await world();
 try{
  const {a,q}=await agentAsks(h,c,{options:['yes','no']});
  const mine=(await h.tool(token,'ask',{who:'boss',text:'#6 changes one answer at depth 10. I recommend yes.',room,passes:q})).question;
  pass(120_000);
  expect((await needs()).map(n=>[n.request,n.options.map((o:any)=>o.label)])).toEqual([[mine,['yes','no']]]);
  // Which question it is of, for a board that told of that one already; also in the snapshot, and not on the original, back a day later (#315).
  const passes=(ns:any[])=>ns.map(n=>[n.request,n.passes]);
  expect(passes(await needs())).toEqual([[mine,q]]);
  expect(passes((await board.request('snapshot')).board.waiting)).toEqual([[mine,q]]);
  pass(24*3600_000);
  expect(passes(await needs())).toEqual([[mine,q],[q,undefined]]);
  await board.request('room.post',{room,kind:'answer',reply_to:mine,choice:'yes'});
  expect(said(h,q)).toEqual([expect.objectContaining({kind:'answer',choice:'yes',text:'yes',from:{kind:'person',login:'boss'}})]);
  expect(h.hub.coord.task(Number(a.task))!.state).toBe('assigned');
  expect(await needs()).toEqual([]);
  await expect(h.tool(token,'ask',{who:'boss',text:'Again?',room,passes:q})).rejects.toThrow('is answered');
  await expect(h.tool(token,'ask',{who:'boss',text:'Again?',room,passes:mine})).rejects.toThrow('that came to you first');
 }finally{await h.stop()}
});

test('a question about writer rounds is the lead\'s while it may grant one, then people\'s; "no" grants nothing',async()=>{
 const {h,token,c,board,needs}=await world();
 const done=async(n:number)=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:diff(n)});await h.hub.publish.idle();await Bun.sleep(20)};
 const draft=()=>h.hub.drafts.live(repo,6)!;
 try{
  await done(1);
  const q=h.hub.drafts.ask(draft(),'The review asked for changes.')!;
  expect(events(h,'draft.asked').at(-1)).toMatchObject({question:q,lead:true});
  expect(await needs()).toEqual([]);
  await h.tool(token,'room_post',{room,kind:'answer',choice:'One more round',text:'',reply_to:q});
  expect(events(h,'draft.granted')).toEqual([expect.objectContaining({granted:1,by:{token:'morsel',scope:'lead'}})]);
  expect(draft().question).toBeNull();
  // It granted as many as the budget: the next is people's at once, and its own answer grants nothing.
  const next=h.hub.drafts.ask(draft(),'The review asked for changes again.')!;
  expect(events(h,'draft.asked').at(-1)!.lead).toBeUndefined();
  expect((await needs()).map(n=>n.request)).toEqual([next]);
  await board.request('room.post',{room,kind:'answer',reply_to:next,choice:'No more rounds'});
  expect(events(h,'draft.granted')).toHaveLength(1);
  expect(await needs()).toEqual([]);
 }finally{await h.stop()}
});

test('a question about rounds leaves the list when its issue closes',async()=>{
 const {gh,h,c,needs}=await world({lead:false});
 try{
  const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:diff(1)});await h.hub.publish.idle();
  const q=h.hub.drafts.ask(h.hub.drafts.live(repo,6)!,'Changes.');
  expect((await needs()).map(n=>n.request)).toEqual([q]);
  gh.items.get(repo)![0]!.state='closed';
  await h.webhook('issues',gh.payload('closed',repo,6));
  await Bun.sleep(30);
  expect(await needs()).toEqual([]);
 }finally{await h.stop()}
});

test('what the lead says under a question leaves it open where the answer is a person\'s: passed on, asked by name, rounds past its own',async()=>{
 const {h,token,c,needs,pass,board}=await world({rounds:0});
 try{
  const {a,q}=await agentAsks(h,c),state=()=>h.hub.coord.task(Number(a.task))!.state;
  const mine=(await h.tool(token,'ask',{who:'boss',text:'Yes?',room,passes:q})).question;
  await h.tool(token,'room_post',{room,text:'More context: three users.',reply_to:mine});
  await h.tool(token,'room_post',{room,text:'Passed on.',reply_to:q});
  expect((await needs()).map(n=>n.request)).toEqual([mine]);
  expect(state()).toBe('waiting');
  // Nobody answers for a day: the question itself is people's again.
  pass(25*3600_000);
  expect((await needs()).map(n=>n.request).sort()).toEqual([q,mine].sort());
  await board.request('room.post',{room,kind:'answer',reply_to:mine,text:'Yes.'});
  expect(state()).toBe('assigned');
  const own=(await h.tool(a.mcp.token,'room_ask',{room,question:'And you?',who:'boss',wait_seconds:0})).question;
  const named=(await h.tool(token,'ask',{who:'boss',text:'And you?',room,passes:own})).question;
  await h.tool(token,'room_post',{room,text:'They are away until Monday.',reply_to:named});
  expect((await needs()).map(n=>n.request)).toEqual([named]);
  expect(state()).toBe('waiting');
  await board.request('room.post',{room,kind:'answer',reply_to:named,text:'Yes.'});
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:diff(1)});await h.hub.publish.idle();
  // No rounds of its own to grant: the question is people's, and the lead's answer is only its word.
  const rounds=h.hub.drafts.ask(h.hub.drafts.live(repo,6)!,'Changes.')!;
  await h.tool(token,'room_post',{room,kind:'answer',choice:'One more round',text:'I would.',reply_to:rounds});
  expect((await needs()).map(n=>n.request)).toEqual([rounds]);
  expect(events(h,'draft.granted')).toEqual([]);
  await board.request('room.post',{room,kind:'answer',reply_to:rounds,choice:'No more rounds'});
  await expect(h.tool(token,'item_give',{repo,number:6,role:'fix',why:'Again.'})).rejects.toThrow('was no more rounds');
 }finally{await h.stop()}
});

test('a question about rounds keeps its own options when passed on, and its copy leaves with it',async()=>{
 const {gh,h,token,c,needs,board}=await world();
 try{
  const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:diff(1)});await h.hub.publish.idle();
  const q=h.hub.drafts.ask(h.hub.drafts.live(repo,6)!,'Changes.')!;
  await h.tool(token,'ask',{who:'boss',text:'Stop here?',room,passes:q,options:['Stop here, close it','Go on']});
  expect((await needs())[0].options.map((o:any)=>o.label)).toEqual(['One more round','No more rounds']);
  gh.items.get(repo)![0]!.state='closed';
  await h.webhook('issues',gh.payload('closed',repo,6));
  await Bun.sleep(30);
  expect(await needs()).toEqual([]);
  expect(events(h,'draft.granted')).toEqual([]);
  void board;
 }finally{await h.stop()}
});
test('a question passed on, and one about rounds, are not settled by an agent\'s reply',async()=>{
 const {h,token,c,needs,board}=await world();
 try{
  const {a,q}=await agentAsks(h,c);
  const mine=(await h.tool(token,'ask',{who:'boss',text:'Yes?',room,passes:q})).question;
  await h.tool(a.mcp.token,'room_post',{room,kind:'answer',text:'I say yes.',reply_to:mine});
  expect(said(h,q)).toEqual([]);
  expect((await needs()).map(n=>n.request)).toEqual([mine]);
  await board.request('room.post',{room,kind:'answer',reply_to:mine,text:'Yes.'});
  expect(said(h,q)).toHaveLength(1);
 }finally{await h.stop()}
 const w=await world({lead:false});
 try{
  const a=await w.c.next('task.assign');await w.c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:diff(1)});await w.h.hub.publish.idle();
  const q=w.h.hub.drafts.ask(w.h.hub.drafts.live(repo,6)!,'Changes.')!;
  const t=w.h.hub.coord.open({repo,kind:'issue',number:6,ref:'main',role:'review',title:'x'}).id;
  w.h.hub.rooms.post({kind:'agent',login:'alice',task:t,key:'a1'} as any,room,'',{kind:'answer',reply_to:q,choice:'One more round'});

  expect(events(w.h,'draft.granted')).toEqual([]);
  expect((await w.needs()).map(n=>n.request)).toEqual([q]);
 }finally{await w.h.stop()}
});

test('a question about a draft is passed on only to somebody who decides it; an agent\'s question to anyone by name, whose plain reply answers both',async()=>{
 const {h,token,c,needs}=await world();
 try{
  const {a,q}=await agentAsks(h,c);
  const mine=(await h.tool(token,'ask',{who:'carol',text:'Yes?',room,passes:q})).question;
  h.hub.rooms.post({kind:'person',login:'alice',account:7,key:'p7'} as any,room,'Me too.',{reply_to:mine});
  expect(said(h,q)).toEqual([]);
  // alice worked on the item, so may read the room; asked by name, her plain reply is the answer.
  const other=(await h.tool(token,'ask',{who:'alice',text:'Or you?',room,passes:q})).question;
  h.hub.rooms.post({kind:'person',login:'alice',account:7,key:'p7'} as any,room,'Yes.',{reply_to:other});
  expect(said(h,q)).toEqual([expect.objectContaining({kind:'answer',text:'Yes.'})]);
  // The copy carol has is over with it.
  expect(said(h,mine).at(-1)).toMatchObject({kind:'note',from:{kind:'brain',name:'hub'}});
  expect(said(h,other)).toHaveLength(1);
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:diff(1)});await h.hub.publish.idle();
  const rounds=h.hub.drafts.ask(h.hub.drafts.live(repo,6)!,'Changes.')!;
  await expect(h.tool(token,'ask',{who:'alice',text:'One more?',room,passes:rounds})).rejects.toThrow('would not decide message');
  const copy=(await h.tool(token,'ask',{who:'maintainers',text:'One more?',room,passes:rounds})).question;
  expect((await needs()).map(n=>n.request)).toContain(copy);
 }finally{await h.stop()}
});
