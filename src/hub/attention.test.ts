import {test,expect} from 'bun:test';
import {codes} from '../shared/bus';
import {fakeGitHub,startHub,type StartedHub} from './testing';
import {RoomError} from './rooms';
import {like} from './rdb';
import {createToken} from './tokens';

// Rooms and attention (HUB.md, Rooms and approvals; design/room-first.md F): one room per item,
// rooms that settle when their work is over, unread counts and "Needs you" that hold only what
// addresses a person, and questions a task waits on.

const repo='octo/project',room='#octo/project/9';
async function world(agents=1){
 const fake=fakeGitHub();
 fake.addRepo(7,{id:100,full_name:repo});
 fake.permissions.set(`${repo} maint`,'maintain');
 const h=await startHub({fake,operators:['Boss']});
 h.db.insert('projects',{repo_id:100,full_name:repo,installation_id:7,active:1,synced_at:0});
 h.hub.coord.addProject(repo);
 const n=h.pairNode({login:'worker',id:501});
 const node=await h.connect(n);
 await node.request('ready',{agents,projects:'all'});
 const id=h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'fix',title:'Fix the parser',authorId:42}).id;
 const assign=await node.next('task.assign');
 const people={maint:h.signIn('maint',601),boss:h.signIn('boss',602)};
 const events=(type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
 return {h,node,id,assign,people,events};
}
async function until(fn:()=>boolean){for(let i=0;i<200&&!fn();i++)await Bun.sleep(10);expect(fn()).toBe(true)}
const settledOf=(h:StartedHub,name:string)=>h.db.get<{settled_at:number|null}>('room',{name})?.settled_at??null;

test('an issue\'s tasks talk in its one room, each message tagged with its task; a subtask keeps its own thread; #task/ID still reaches the room',async()=>{
 const {h,node,id,assign,people,events}=await world();
 try{
  expect(assign.room).toBe(room);
  expect(h.db.find('room',{name:like('#task/%')},{cols:['name']})).toEqual([]);
  // The agent's note and a person's message written to #task/ID (as an older node or link names it).
  await h.tool(assign.mcp.token,'task_note',{text:'Started with the tokenizer.'});
  const maint=await h.board(people.maint);
  const m=await maint.request('room.post',{room:`#task/${id}`,text:'Please also cover the empty input.'});
  expect(m).toMatchObject({room,task:id});
  expect(await node.next('room.message')).toMatchObject({task:String(id),room,text:'Please also cover the empty input.'});
  // A review on the same issue talks there too, tagged with its own task.
  const review=h.hub.coord.open({repo,kind:'issue',number:9,ref:'a'.repeat(40),base:'main',role:'review',title:'Review the parser',authorId:42}).id;
  expect(h.hub.rooms.resolve(`#task/${review}`)).toBe(room);
  const messages=(await maint.request('room.read',{room})).messages;
  expect(messages.map((x:any)=>[x.task,x.text])).toEqual([[id,'Started with the tokenizer.'],[id,'Please also cover the empty input.']]);
  // The agent reads all of its item's room.
  expect((await h.tool(assign.mcp.token,'room_read',{room})).map((x:any)=>x.text)).toEqual(['Started with the tokenizer.','Please also cover the empty input.']);
  // A subtask: its own thread; the parent's room hears of it.
  const child=Number((await h.tool(assign.mcp.token,'task_spawn',{role:'review',title:'Check the tokenizer',prompt:'Look at it.'})).task);
  expect(h.db.get('room',{name:`#task/${child}`},{cols:['name','task']})).toEqual({name:`#task/${child}`,task:child});
  expect(events('room.message').at(-1)).toMatchObject({subject:room,task:id,text:`Spawned subtask #task/${child} (review): Check the tokenizer`});
  // A task that had its own thread before keeps it.
  h.db.insert('room',{name:`#task/${review}`,public:0,task:review,created_at:0});
  expect(h.hub.rooms.resolve(`#task/${review}`)).toBe(`#task/${review}`);
  // Nobody makes a room that looks like an item's.
  await expect(h.tool(h.token(),'room_create',{room:'#octo/project/12'})).rejects.toThrow('made with their task');
  // The task's thread on the board: its messages in the room.
  const t=await maint.request('task.get',{task:String(id)});
  expect(t.room).toBe(room);
  expect(t.thread.map((x:any)=>x.text)).toEqual(['Started with the tokenizer.','Please also cover the empty input.',`Spawned subtask #task/${child} (review): Check the tokenizer`]);
 }finally{await h.stop()}
});

test('a room settles when its work is over: out of the list, closed to agents; a person, a message to a person or a reopened item wakes it',async()=>{
 const {h,node,id,assign,people,events}=await world();
 try{
  const lead=h.token('brain');
  expect(settledOf(h,room)).toBeNull();
  await node.request('task.done',{task:String(id),attempt:assign.attempt,output:'Fixed.',patch:''});
  await until(()=>settledOf(h,room)!==null);
  expect(events('room.settled').map(e=>e.subject)).toEqual([room]);
  expect((await h.tool(lead,'rooms_list')).map((r:any)=>r.room)).not.toContain(room);
  expect((await h.tool(lead,'rooms_list',{settled:true})).find((r:any)=>r.room===room)).toMatchObject({settled:true});
  // Its agent's speaker no longer posts there.
  const agent={kind:'agent' as const,login:'worker',account:501,task:id,attempt:1,key:'a'};
  expect(()=>h.hub.rooms.post(agent,room,'one more thing')).toThrow(RoomError);
  // The lead posts there: a note stays history (the room stays settled); a question to a person wakes it.
  await h.tool(lead,'room_post',{room,text:'Status: all done.'});
  expect(settledOf(h,room)).not.toBeNull();
  // The lead's note that only mentions someone wakes nothing; its question to a person does.
  await h.tool(lead,'room_post',{room,text:'@maint fyi: the release notes are drafted.'});
  expect(settledOf(h,room)).not.toBeNull();
  await h.tool(lead,'room_post',{room,kind:'question',text:'@maint is the fix enough for the release?'});
  expect(settledOf(h,room)).toBeNull();
  expect(events('room.active').at(-1)).toMatchObject({subject:room,reason:'question'});
  const maint=await h.board(people.maint);
  const q=(await maint.request('room.read',{room})).messages.find((m:any)=>m.text.startsWith('@maint is the fix')).seq;
  // The answer leaves nothing waiting on anyone: the room settles again.
  await maint.request('room.post',{room,kind:'answer',reply_to:q,text:'Yes, ship it.'});
  expect(settledOf(h,room)).not.toBeNull();
  // The item reopening wakes it; a task opened there answers that.
  h.hub.store.write(emit=>emit('item.opened',`${repo}#9`,{repo,number:9,kind:'issue',action:'reopened'}));
  expect(events('room.active').at(-1)).toMatchObject({subject:room,reason:'reopened'});
  const again=h.hub.coord.open({repo,kind:'issue',number:9,ref:'b'.repeat(40),base:'main',role:'fix',title:'Fix the parser',authorId:42}).id;
  expect(settledOf(h,room)).toBeNull();
  h.hub.coord.cancel(again,'not needed');
  expect(settledOf(h,room)).not.toBeNull();
  // A restart works every room out again, from what is in the log.
  h.db.update('room',{name:room},{settled_at:null});
  expect(h.hub.rooms.settle.sweep()).toEqual({settled:1,active:0});
  expect(h.hub.rooms.settle.sweep()).toEqual({settled:0,active:0});
 }finally{await h.stop()}
});

test('unread counts only what addresses the viewer; a settled room comes with its flag and no messages',async()=>{
 const {h,node,id,assign,people}=await world();
 try{
  const maint=await h.board(people.maint),boss=await h.board(people.boss);
  const info=async(b=maint)=>(await b.request('snapshot')).board.rooms.find((r:any)=>r.room===room);
  expect(await info()).toMatchObject({unread:0,new:false,settled:false,item:{repo,number:9,kind:'issue',title:'Fix the parser'}});
  expect(await info(boss)).toMatchObject({unread:0,new:false});
  await h.tool(assign.mcp.token,'room_post',{room,text:'Halfway there.'});
  expect(await info()).toMatchObject({unread:0,new:true});
  // An agent's note that mentions people is information: new, not unread.
  await h.tool(assign.mcp.token,'room_post',{room,text:'@maintainers fyi: the parser tests pass.'});
  expect(await info()).toMatchObject({unread:0,new:true});
  await h.tool(assign.mcp.token,'room_post',{room,kind:'question',text:'@maintainers which branch should this go to?'});
  expect(await info()).toMatchObject({unread:1,new:true});
  // Operators decide everything: a question to the maintainers reaches them too, in the badge and in Needs you.
  expect(await info(boss)).toMatchObject({unread:1,new:true});
  expect((await boss.request('needs.list')).needs.map((n:any)=>[n.kind,n.to])).toEqual([['question','maintainers']]);
  await node.request('task.done',{task:String(id),attempt:assign.attempt,output:'Fixed.',patch:''});
  // A message to a person keeps its room awake while nobody else has spoken since.
  await Bun.sleep(50);
  expect(settledOf(h,room)).toBeNull();
  expect(await info()).toMatchObject({settled:false});
  await maint.request('room.post',{room,text:'main',kind:'answer',reply_to:(await maint.request('room.read',{room})).messages.find((m:any)=>m.text.startsWith('@maintainers which')).seq});
  await h.tool(h.token('brain'),'room_post',{room,text:'Noted.',kind:'answer',reply_to:(await maint.request('room.read',{room})).messages.at(-1).seq});
  await until(()=>settledOf(h,room)!==null);
  // Settled: out of the snapshot's live rooms, in the whole list (rooms.list) with its flag and no messages.
  expect(await info()).toBeUndefined();
  expect((await maint.request('rooms.list')).rooms.find((r:any)=>r.room===room)).toMatchObject({settled:true,recent:[]});
 }finally{await h.stop()}
});

test('Needs you: approvals, questions and mentions for this person until answered, decided or dismissed; operators get what addresses them',async()=>{
 const {h,id,assign,people,events}=await world();
 try{
  const maint=await h.board(people.maint),boss=await h.board(people.boss),lead=h.token('brain');
  const needs=async(b=maint)=>(await b.request('needs.list')).needs.map((n:any)=>[n.kind,n.text,n.to??null]);
  expect(await needs()).toEqual([]);
  // The lead asks the maintainer on the task's behalf: the task waits on the answer.
  const asked=await h.tool(lead,'ask',{who:'maint',task:String(id),text:'Keep the old API?',options:['Keep it','Drop it']});
  expect(asked).toMatchObject({room,answer:null});
  expect(h.hub.coord.task(id)!.state).toBe('waiting');
  expect((await maint.request('needs.list')).needs).toEqual([expect.objectContaining({kind:'question',room,task:id,repo,number:9,text:'Keep the old API?',options:[{label:'Keep it'},{label:'Drop it'}],to:'you'})]);
  expect(await needs(boss)).toEqual([]);
  // The lead's note that mentions the operators is information: it stays in its room, off the lists.
  await h.tool(lead,'room_post',{room:'#lobby',text:'@operators no action needed: the hold is in place'});
  expect(await needs(boss)).toEqual([]);
  // A person's message for the operators reaches each operator's list, not the maintainer's.
  await maint.request('room.post',{room:'#lobby',text:'@operators the disk is almost full'});
  expect(await needs(boss)).toEqual([['mention','@operators the disk is almost full','operators']]);
  expect(await needs()).toEqual([['question','Keep the old API?','you']]);
  // Answering resumes the task and takes the question off the list.
  await maint.request('room.post',{room,kind:'answer',reply_to:asked.question,text:'Keep it'});
  await until(()=>h.hub.coord.task(id)!.state==='assigned');
  expect(events('task.resumed').at(-1)).toMatchObject({subject:String(id),request:asked.question,decision:'answered'});
  expect(await needs()).toEqual([]);
  // An approval the agent asks for: for the maintainers and the operators.
  const approval=h.tool(assign.mcp.token,'approval_request',{text:'May I delete the legacy parser?',wait_seconds:10});
  await until(()=>h.hub.coord.task(id)!.state==='waiting');
  expect(await needs()).toEqual([['approval','May I delete the legacy parser?',null]]);
  expect((await needs(boss))[0]).toEqual(['approval','May I delete the legacy parser?',null]);
  // Dismissed, an entry leaves that person's list only; what is not on the list is not dismissed.
  const seq=(await boss.request('needs.list')).needs.find((n:any)=>n.kind==='mention').request;
  expect(await boss.request('needs.dismiss',{seq})).toEqual({seq,dismissed:true});
  await expect(maint.request('needs.dismiss',{seq})).rejects.toMatchObject({code:codes.params});
  expect((await needs(boss)).map((n:any)=>n[0])).toEqual(['approval']);
  await maint.request('room.post',{room,kind:'approval.reply',reply_to:(await maint.request('needs.list')).needs[0].request,decision:'approve',text:'Go ahead.'});
  expect(await approval).toMatchObject({decision:'approve'});
  expect(await needs()).toEqual([]);
  // An agent's report that mentions them is information; a person's mention waits on them, until they write in its room.
  await h.tool(assign.mcp.token,'room_post',{room,text:'@maint done, have a look'});
  expect(await needs()).toEqual([]);
  await boss.request('room.post',{room,text:'@maint done, have a look'});
  expect(await needs()).toEqual([['mention','@maint done, have a look','you']]);
  expect((await maint.request('snapshot')).board.waiting.map((n:any)=>n.kind)).toEqual(['mention']);
  await maint.request('room.post',{room,text:'Looks good.'});
  expect(await needs()).toEqual([]);
 }finally{await h.stop()}
});

test('Later puts a question aside for a day, Send back returns it to whoever asked it to decide; what was dismissed before stays off',async()=>{
 const {h,people,events}=await world();
 try{
  const maint=await h.board(people.maint),lead=createToken(h.db,'morsel',Date.now(),'lead');
  const needs=async()=>(await maint.request('needs.list')).needs as any[];
  await h.tool(lead,'room_post',{room,kind:'question',mentions:['maint'],text:'@maint Keep the old API?'});
  const [q]=await needs();
  expect(q).toMatchObject({kind:'question',to:'you'});
  expect(q.back).toBeUndefined();
  // Later: off the list, the lead hears so in a note for it alone, which answers nothing.
  await maint.request('needs.dismiss',{seq:q.request,later:true});
  expect(await needs()).toEqual([]);
  const note=events('room.message').at(-1);
  expect(note).toMatchObject({kind:'note',mentions:['lead'],for:'brain'});
  expect(note.text).toContain(`maint put your question (message ${q.request}) aside for later`);
  expect(note.reply_to).toBeUndefined();
  // A day later, still unanswered: back, marked so.
  h.db.update('need_dismissed',{seq:q.request},{until:Date.now()-1});
  const [back]=await needs();
  expect(back).toMatchObject({request:q.request,back:expect.any(Number)});
  // Send back: off this person's list for good, and the lead gets it back to decide, as a question for it alone.
  await maint.request('needs.dismiss',{seq:q.request});
  expect(await needs()).toEqual([]);
  const returned=events('room.message').at(-1);
  expect(returned).toMatchObject({kind:'question',mentions:['lead'],for:'brain',from:{name:'hub'}});
  expect(returned.text).toContain(`maint sent back the question (message ${q.request}) without answering it`);
  expect(returned.text).toContain('It is yours now');
  h.db.update('need_dismissed',{seq:q.request},{at:Date.now()-30*86400_000});
  expect(await needs()).toEqual([]);
  // A person's question sent back goes back to that person, on their list.
  const boss=await h.board(people.boss);
  const asked=await boss.request('room.ask',{room,who:'maint',text:'Can you review the parser?'});
  await maint.request('needs.dismiss',{seq:asked.seq});
  expect((await boss.request('needs.list')).needs.map((n:any)=>n.text)).toContainEqual(expect.stringContaining(`maint sent back the question (message ${asked.seq})`));
  // What was dismissed before 1.11.9 (no until) stays off for good.
  await h.tool(lead,'room_post',{room,kind:'question',mentions:['maint'],text:'@maint An old question?'});
  const [old]=await needs();
  h.db.insert('need_dismissed',{account:601,seq:old.request,at:Date.now()-3*86400_000});
  expect(await needs()).toEqual([]);
 }finally{await h.stop()}
});

test('an agent asks a person with room_ask who: its task waits, the answer resumes it and comes back to the agent',async()=>{
 const {h,id,assign,people}=await world();
 try{
  const maint=await h.board(people.maint);
  const asking=h.tool(assign.mcp.token,'room_ask',{room,question:'Which branch?',who:'@maintainers',options:['main','dev'],wait_seconds:10});
  await until(()=>h.hub.coord.task(id)!.state==='waiting');
  const [q]=(await maint.request('needs.list')).needs;
  expect(q).toMatchObject({kind:'question',to:'maintainers',options:[{label:'main'},{label:'dev'}],task:id});
  await maint.request('room.post',{room,kind:'answer',reply_to:q.request,text:'dev'});
  expect(await asking).toMatchObject({question:q.request,answer:{text:'dev',from:{kind:'person',login:'maint'}}});
  await until(()=>h.hub.coord.task(id)!.state==='assigned');
  // room.ask on the bus: people ask too; only the lead makes a task wait.
  expect(await maint.request('room.ask',{room:'#lobby',who:'boss',text:'Can I get operator rights?'})).toMatchObject({kind:'question',mentions:['boss']});
  await expect(maint.request('room.ask',{room,who:'boss',text:'x',task:String(id)})).rejects.toMatchObject({code:codes.denied});
  await expect(maint.request('room.ask',{room,who:'brain',text:'x'})).rejects.toMatchObject({code:codes.params});
 }finally{await h.stop()}
});

test('choices: options with details and a recommendation; one click answers with choice, resumes the task and says which',async()=>{
 const {h,id,assign,people,events}=await world();
 try{
  const maint=await h.board(people.maint);
  const options=[{label:'Write header_version 2',detail:'Old readers refuse the column with a version error.',recommended:true},{label:'Keep the header',detail:'Old readers misread the column silently.'}];
  const asking=h.tool(assign.mcp.token,'room_ask',{room,question:'How do we stay compatible?',who:'maintainers',options,wait_seconds:10});
  await until(()=>h.hub.coord.task(id)!.state==='waiting');
  const [q]=(await maint.request('needs.list')).needs;
  expect(q.options).toEqual(options);
  expect(q.derived).toBeUndefined();
  // A choice that is not an option, or on a message without options, is refused.
  await expect(maint.request('room.post',{room,kind:'answer',reply_to:q.request,choice:'Something else'})).rejects.toMatchObject({code:codes.params});
  // One click: the choice alone; the text is its label.
  const a=await maint.request('room.post',{room,kind:'answer',reply_to:q.request,choice:'write header_version 2'});
  expect(a).toMatchObject({kind:'answer',choice:'Write header_version 2',text:'Write header_version 2'});
  expect(await asking).toMatchObject({answer:{choice:'Write header_version 2',text:'Write header_version 2'}});
  await until(()=>h.hub.coord.task(id)!.state==='assigned');
  expect(events('task.resumed').at(-1)).toMatchObject({subject:String(id),request:q.request,decision:'answered'});
  expect((await maint.request('needs.list')).needs).toEqual([]);
  // A choice with words of the person's own: both, the label first.
  const lead=h.token('brain');
  const asked=await h.tool(lead,'ask',{who:'maint',room,text:'Release now?',options:['Yes',{label:'No',recommended:true}]});
  await maint.request('room.post',{room,kind:'answer',reply_to:asked.question,choice:'No',text:'wait for the fix'});
  expect((await h.tool(lead,'ask',{question:asked.question})).answer).toMatchObject({choice:'No',text:'No: wait for the fix'});
  // At most one recommended.
  await expect(h.tool(lead,'ask',{who:'maint',room,text:'x',options:[{label:'a',recommended:true},{label:'b',recommended:true}]})).rejects.toThrow('at most one recommended');
 }finally{await h.stop()}
});

test('choices read from prose: an older node\'s agent writes the options out; the hub offers them as buttons',async()=>{
 const {h,assign,people}=await world();
 try{
  const maint=await h.board(people.maint);
  const text="@maintainers #9 triage needs a decision on compatibility before anyone writes code. Options: (a) only for a GUID column that uses the new encoding, write header_version 2 (src/store/encfmt.h:50). Old readers then refuse that column. (b) Keep the header and add a compatibility note to docs, accepting that old readers misread these columns silently. I recommend (a). Which do you want?";
  // Posted as a plain message (room_post) and as a question without options.
  await h.tool(assign.mcp.token,'room_post',{room,text});
  const [n]=(await maint.request('needs.list')).needs;
  expect(n).toMatchObject({kind:'mention',derived:true,to:'maintainers'});
  expect(n.options.map((o:any)=>[o.label,!!o.recommended])).toEqual([['(a) only for a GUID column that uses the new encoding',true],['(b) Keep the header and add a compatibility note to docs',false]]);
  const a=await maint.request('room.post',{room,kind:'answer',reply_to:n.request,choice:n.options[0].label});
  expect(a.text).toBe('(a) only for a GUID column that uses the new encoding');
  expect((await maint.request('needs.list')).needs).toEqual([]);
  // An old message (options not stored) still gets them when read.
  h.db.update('event',{seq:n.request},r=>{const d=JSON.parse(r.data);delete d.options;delete d.derived;return {data:JSON.stringify(d)}});
  const read=(await maint.request('room.read',{room})).messages.find((m:any)=>m.seq===n.request);
  expect(read).toMatchObject({derived:true,options:[{recommended:true},{}]});
  // Messages to the lead or other agents only, and prose without a list, get none.
  const plain=await h.tool(assign.mcp.token,'room_post',{room,text:'@lead options: (a) one, (b) two. Which?'});
  expect(plain.options).toBeUndefined();
  const none=await h.tool(assign.mcp.token,'room_post',{room,text:'@maint which do you want, the old parser or the new one?'});
  expect(none.options).toBeUndefined();
 }finally{await h.stop()}
});

test('topics: in an item\'s room a person or the lead posts into a task\'s topic; its agent gets it; a task on another item is refused',async()=>{
 const {h,node,id,assign,people}=await world();
 try{
  const maint=await h.board(people.maint);
  // A message in the topic of the task: tagged, and delivered to its agent.
  const m=await maint.request('room.post',{room,text:'Use the new tokenizer here.',task:String(id)});
  expect(m).toMatchObject({room,task:id});
  expect(await node.next('room.message')).toMatchObject({task:String(id),text:'Use the new tokenizer here.'});
  expect(await maint.request('room.route',{room,text:'x',task:String(id)})).toMatchObject({agents:[id]});
  // The lead too, over MCP.
  const lead=h.token('brain');
  expect(await h.tool(lead,'room_post',{room,text:'Keep the scope small.',task:String(id)})).toMatchObject({task:id});
  // A reply belongs to the topic of the message it answers.
  const agentMsg=await h.tool(assign.mcp.token,'room_post',{room,text:'Which encoding?'});
  expect(await maint.request('room.post',{room,text:'UTF-8.',reply_to:agentMsg.seq})).toMatchObject({task:id});
  // A task on another item, or a topic outside an item's room, is refused.
  const other=h.hub.coord.open({repo,kind:'issue',number:10,ref:'a'.repeat(40),base:'main',role:'fix',title:'Other',authorId:42}).id;
  await expect(maint.request('room.post',{room,text:'x',task:String(other)})).rejects.toMatchObject({code:codes.params});
  await expect(maint.request('room.post',{room:'#lobby',text:'x',task:String(id)})).rejects.toMatchObject({code:codes.params});
  await expect(h.tool(lead,'room_post',{room,text:'x',task:String(other)})).rejects.toThrow('not a task on');
 }finally{await h.stop()}
});

test('Needs you: whoever asked withdraws their question by answering it; the lead\'s comment under a question is no answer',async()=>{
 const {h,people}=await world();
 try{
  const boss=await h.board(people.boss),lead=createToken(h.db,'morsel',Date.now(),'lead');
  const needs=async()=>(await boss.request('needs.list')).needs.map((n:any)=>n.text);
  // As RayforceDB/rayforce#2334: the lead asks the operators to place a hold, then places it itself.
  const asked=await h.tool(lead,'ask',{who:'operators',room,text:'Can you place a hold on #27?',wait_seconds:0});
  expect(await needs()).toEqual(['Can you place a hold on #27?']);
  // Its comment under its own question is more context, not a withdrawal (lead-first.test.ts); its answer withdraws it.
  await h.tool(lead,'room_post',{room,reply_to:asked.question,text:'No action needed: I placed the hold myself.'});
  expect(await needs()).toEqual(['Can you place a hold on #27?']);
  await h.tool(lead,'room_post',{room,kind:'answer',reply_to:asked.question,text:'No action needed: I placed the hold myself.'});
  expect(await needs()).toEqual([]);
  // A maintainer's question to the operators: the lead's comment under it is not an answer, so it still waits.
  const maint=await h.board(people.maint);
  const q=(await maint.request('room.post',{room,kind:'question',text:'@operators may this go to main?'})).seq;
  await h.tool(lead,'room_post',{room,reply_to:q,text:'I would say yes, but this is the operators\' call.'});
  expect(await needs()).toEqual(['@operators may this go to main?']);
  // The maintainer takes it back by replying to it.
  await maint.request('room.post',{room,reply_to:q,text:'Never mind: CONTRIBUTING.md says main.'});
  expect(await needs()).toEqual([]);
 }finally{await h.stop()}
});

test('Needs you: the question of a task that ended stays while nothing else goes on on its open item, and leaves once work does or it closes; it stays in the room; a person\'s stays',async()=>{
 const {h,node,id,assign,people}=await world();
 try{
  const boss=await h.board(people.boss),maint=await h.board(people.maint);
  const needs=async()=>(await boss.request('needs.list')).needs.map((n:any)=>n.text);
  // As RayforceDB/rayforce#2729: the agent asks the maintainers, then the work goes on without an answer.
  await h.tool(assign.mcp.token,'room_post',{room,kind:'question',text:'@maintainers may the L=10 answer change?'});
  await maint.request('room.post',{room,kind:'question',text:'@operators should this wait for the release?'});
  expect(await needs()).toEqual(['@operators should this wait for the release?','@maintainers may the L=10 answer change?']);
  await node.request('task.done',{task:String(id),attempt:assign.attempt,output:'Partial fix.',patch:''});
  await until(()=>h.hub.coord.task(id)!.state==='done');
  // Nothing goes on on the issue: it stands still for want of the answer (Rayforce #3353, #3298).
  const both=['@operators should this wait for the release?','@maintainers may the L=10 answer change?'];
  expect(await needs()).toEqual(both);
  const next=h.hub.coord.open({repo,kind:'issue',number:9,ref:'b'.repeat(40),base:'main',role:'fix',title:'Fix the parser',authorId:42}).id;
  expect(await needs()).toEqual(['@operators should this wait for the release?']);
  h.hub.coord.cancel(next,'not needed');
  expect(await needs()).toEqual(both);
  h.db.upsert('item',{repo,number:9,kind:'issue',title:'Fix the parser',url:'',author:'x',labels:'[]',state:'closed',updated_at:Date.now()},(_o,r)=>r);
  expect(await needs()).toEqual(['@operators should this wait for the release?']);
  expect((await boss.request('room.read',{room})).messages.some((m:any)=>m.text==='@maintainers may the L=10 answer change?')).toBe(true);
 }finally{await h.stop()}
});
