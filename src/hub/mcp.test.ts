import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {startHub,type StartedHub} from './testing';

const open=(h:StartedHub,o:{number?:number,role?:string,authorId?:number}={})=>
 h.hub.coord.open({repo:'octo/project',kind:'issue',number:o.number??1,ref:'a'.repeat(40),base:'main',role:o.role??'fix',title:'Crash on empty input',authorId:o.authorId??42}).id;
const events=(h:StartedHub,type:string)=>h.db.find<{subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
// A node with one agent working on a fresh task; returns its assignment.
async function working(h:StartedHub,login:string,id:number,agents=1){
 const n=h.pairNode({login,id}),c=await h.connect(n);
 await c.request('ready',{agents,projects:'all'});
 return {n,c,assign:await c.next('task.assign')};
}

test('MCP needs a bearer token; operators get the steering tools, agents only theirs',async()=>{
 const h=await startHub();
 try{
  expect((await h.mcp('nope','tools/list')).status).toBe(401);
  const r=await fetch(h.url+'/mcp',{method:'GET',headers:{authorization:`Bearer ${h.token('a')}`}});
  expect(r.status).toBe(405);
  const op=h.token('brain');
  const init=await h.mcp(op,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}});
  expect(init.result).toMatchObject({protocolVersion:'2025-06-18',serverInfo:{name:'kinetic-hub'},capabilities:{tools:{},resources:{}}});
  const names=(await h.mcp(op,'tools/list')).result.tools.map((t:any)=>t.name).sort();
  expect(names).toEqual(['ask','backlog','backlog_decide','capacity','contributors_list','decisions','draft_breaking','draft_consolidate','draft_credit','draft_credit_sources','draft_footer','draft_hold','draft_publish','draft_release','draft_round','draft_scope','draft_status','draft_waive','events_since','finding_dismiss','finding_file','finding_merge','findings_list','forget','graph','guide','hub_update','hub_update_status','item_close','item_comment','item_create','item_get','item_give','item_labels','item_merge','item_plan','item_reopen','item_review','item_update_branch','item_withdraw','labels_cleanup','lead_actions','link','metrics','mute','node_cleanup','node_get','node_hold','node_resources','nodes_clean','nodes_list','plan_cancel','plans','pr_hold','pr_release','pr_status','project_items','project_set','projects_list','prs_status','recall','recommendation_decide','recommendations','remember','review_claim','review_complete','role_define','role_remove','room_create','room_post','room_read','rooms_list','rule_define','rule_list','rule_remove','rule_switch','task_cancel','task_get','task_instruct','task_open','task_patch_read','task_prioritize','task_reopen','task_republish','task_scope_correct','tasks_list','token_create','token_github','token_revoke','unlink','unmute','usage_summary','waiting_list']);
  for(const n of names)expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  open(h);
  const {assign}=await working(h,'alice',7);
  const agentTools=(await h.mcp(assign.mcp.token,'tools/list')).result.tools.map((t:any)=>t.name).sort();
  expect(agentTools).toEqual(['approval_request','context_report','draft_comparison','migration_notes','room_ask','room_post','room_read','rooms_list','task_await','task_handoff','task_note','task_spawn']);
  const denied=await h.mcp(assign.mcp.token,'tools/call',{name:'task_cancel',arguments:{id:assign.task}});
  expect(denied.error.code).toBe(-32602);
  expect((await h.mcp(assign.mcp.token,'resources/list')).result.resources).toEqual([]);
  // A notification gets 202 and no body.
  const note=await fetch(h.url+'/mcp',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${op}`},body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
  expect(note.status).toBe(202);
 }finally{await h.stop()}
});

test('operator tools list, read, prioritize, cancel, reopen and define roles',async()=>{
 const h=await startHub();
 try{
  const op=h.token();
  const id=open(h);
  expect(await h.tool(op,'tasks_list',{state:'open'})).toEqual([expect.objectContaining({id,repo:'octo/project',role:'fix',state:'open'})]);
  expect(await h.tool(op,'role_define',{name:'triage',prompt:'Label and summarise.'})).toEqual({name:'triage',version:1});
  expect(await h.tool(op,'role_define',{name:'triage',prompt:'Label, summarise, link duplicates.'})).toEqual({name:'triage',version:2});
  await expect(h.tool(op,'role_define',{name:'Bad Name',prompt:'x'})).rejects.toThrow('Role names');
  await h.tool(op,'task_prioritize',{id:String(id),priority:7});
  expect(h.hub.coord.task(id)!.priority).toBe(7);
  await h.tool(op,'task_cancel',{id,reason:'duplicate'});
  expect(h.hub.coord.task(id)!.state).toBe('cancelled');
  await expect(h.tool(op,'task_cancel',{id})).rejects.toThrow('is cancelled');
  await h.tool(op,'task_reopen',{id});
  expect(h.hub.coord.task(id)!.state).toBe('open');
  const got=await h.tool(op,'task_get',{id});
  expect(got).toMatchObject({id,state:'open',attempts:[],children:[],journal:[]});
  const ev=await h.tool(op,'events_since',{since:0,types:['task.cancelled','task.reopened']});
  expect(ev.map((e:any)=>e.type)).toEqual(['task.cancelled','task.reopened']);
  expect((await h.tool(op,'contributors_list')).items).toEqual([]);
  const res=await h.mcp(op,'resources/read',{uri:`kinetic://tasks/${id}`});
  expect(JSON.parse(res.result.contents[0].text)).toMatchObject({id});
  expect((await h.mcp(op,'resources/read',{uri:'kinetic://events?since=0'})).result.contents[0].mimeType).toBe('application/json');
 }finally{await h.stop()}
});

test('rooms: public rooms for everyone, task threads for the task, mentions route messages to agents',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  const t1=open(h,{number:1}),t2=open(h,{number:2});
  const a=await working(h,'alice',7),b=await working(h,'bob',8);
  const ta=a.assign.task===String(t1)?a:b,tb=ta===a?b:a;
  // Agent A posts in the lobby to B and to people.
  await h.tool(ta.assign.mcp.token,'room_post',{room:'#lobby',text:`Who knows the parser? @agent:${tb.assign.task}`});
  await h.tool(op,'room_post',{room:'#lobby',text:'Release on Friday, everyone.'});
  // B sees only what mentions it in the lobby; the brain sees all.
  expect((await h.tool(tb.assign.mcp.token,'room_read',{room:'#lobby'})).map((m:any)=>m.text)).toEqual([`Who knows the parser? @agent:${tb.assign.task}`]);
  expect((await h.tool(op,'room_read',{room:'#lobby'})).length).toBe(2);
  // Threads are private to the task.
  await h.tool(ta.assign.mcp.token,'task_note',{text:'Started with the tokenizer.'});
  await expect(h.tool(tb.assign.mcp.token,'room_read',{room:`#task/${ta.assign.task}`})).rejects.toThrow('Not allowed');
  expect((await h.tool(op,'room_read',{room:`#task/${ta.assign.task}`})).map((m:any)=>[m.kind,m.text])).toEqual([['note','Started with the tokenizer.']]);
  // The contributor, over the bus, can read their task's thread and post as a person.
  expect((await ta.c.request('room.read',{room:`#task/${ta.assign.task}`})).messages).toHaveLength(1);
  expect(await ta.c.request('room.post',{room:'#lobby',text:'hello',mentions:['lead']})).toMatchObject({from:{kind:'person',login:ta.n.login},mentions:['lead'],for:'brain'});
  // Anonymous readers get public rooms over REST; threads stay private.
  const rooms=await (await fetch(h.url+'/api/v1/rooms')).json() as any;
  expect(rooms.items.map((r:any)=>r.room)).toEqual(['#lobby']);
  const lobby=await (await fetch(h.url+'/api/v1/rooms/lobby')).json() as any;
  expect(lobby.items.map((m:any)=>m.text)).toEqual([`Who knows the parser? @agent:${tb.assign.task}`,'Release on Friday, everyone.','hello']);
  expect((await fetch(h.url+`/api/v1/rooms/task/${t1}`)).status).toBe(404);
  // room.ask returns the moment an answer arrives.
  const asking=h.tool(ta.assign.mcp.token,'room_ask',{room:'#lobby',question:'Is Friday fixed?',wait_seconds:5});
  await Bun.sleep(30);
  const q=(await h.tool(op,'room_read',{room:'#lobby'})).at(-1);
  expect(q).toMatchObject({kind:'question',mentions:['lead'],for:'brain'});
  await h.tool(op,'room_post',{room:'#lobby',text:'Yes.',kind:'answer',reply_to:q.seq});
  expect(await asking).toMatchObject({question:q.seq,answer:{text:'Yes.',kind:'answer'}});
  // Muted logins and rate limits.
  h.db.insert('mute',{who:'bob',at:1});
  await expect(h.tool(tb.assign.mcp.token,'room_post',{room:'#lobby',text:'spam'})).rejects.toThrow('Muted');
  await expect(h.tool(op,'room_post',{room:'#lobby',text:'x'.repeat(17*1024)})).rejects.toThrow('Invalid message');
  for(let i=0;i<18;i++)await h.tool(op,'room_post',{room:'#lobby',text:`m${i}`});
  await expect(h.tool(op,'room_post',{room:'#lobby',text:'one too many'})).rejects.toThrow('a minute');
  expect((await h.tool(op,'room_create',{room:'#release'})).created).toBe(true);
  expect(events(h,'room.created').map(e=>e.subject)).toContain('#release');
 }finally{await h.stop()}
});

test('approvals: the task waits, the operator decides, the agent gets the decision at once',async()=>{
 const h=await startHub();
 try{
  const op=h.token('brain');
  const id=open(h);
  const {assign}=await working(h,'alice',7);
  const asking=h.tool(assign.mcp.token,'approval_request',{text:'May I delete the legacy parser?',wait_seconds:5});
  await Bun.sleep(30);
  expect(h.hub.coord.task(id)!.state).toBe('waiting');
  const [w]=await h.tool(op,'waiting_list');
  expect(w).toMatchObject({task:id,repo:'octo/project',text:'May I delete the legacy parser?'});
  await expect(h.tool(assign.mcp.token,'room_post',{room:`#task/${id}`,text:'ok',kind:'approval.reply',reply_to:w.request,decision:'approve'})).rejects.toThrow('Only maintainers of the project, operators and the lead');
  await h.tool(op,'room_post',{room:`#task/${id}`,text:'Yes, it is unused.',kind:'approval.reply',reply_to:w.request,decision:'approve'});
  expect(await asking).toMatchObject({request:w.request,decision:'approve',text:'Yes, it is unused.'});
  expect(h.hub.coord.task(id)!.state).toBe('assigned');
  expect(events(h,'task.waiting')).toEqual([{subject:String(id),attempt:1,request:w.request}]);
  expect(events(h,'task.resumed')).toEqual([{subject:String(id),attempt:1,request:w.request,decision:'approve'}]);
  expect(await h.tool(op,'waiting_list')).toEqual([]);
 }finally{await h.stop()}
});

test('a request pending when its agent is lost travels with the handoff',async()=>{
 const h=await startHub();
 try{
  const id=open(h);
  const first=await working(h,'alice',7);
  void h.tool(first.assign.mcp.token,'approval_request',{text:'Bump the major version?',wait_seconds:5}).catch(()=>{});
  await Bun.sleep(30);
  await first.c.close();
  expect(h.hub.coord.task(id)!.state).toBe('open');
  const second=await working(h,'bob',8);
  expect(second.assign.journal).toEqual([expect.objectContaining({type:'room.message',kind:'approval.request',text:'Bump the major version?'})]);
  expect((await h.tool(h.token(),'waiting_list')).map((w:any)=>w.task)).toEqual([id]);
 }finally{await h.stop()}
});

test('agents spawn subtasks, the queue runs them, and task.await returns the result the moment it is done',async()=>{
 const h=await startHub();
 try{
  const id=open(h);
  const parent=await working(h,'alice',7);
  const helper=h.pairNode({login:'bob',id:8}),hc=await h.connect(helper);
  const {task:child}=await h.tool(parent.assign.mcp.token,'task_spawn',{role:'review',title:'Check the tokenizer change',prompt:'Focus on unicode.'});
  await hc.request('ready',{agents:1,projects:'all'});
  const sub=await hc.next('task.assign');
  expect(sub).toMatchObject({task:child,parent:String(id),role:{name:'review'},repo:'octo/project',number:1});
  expect(sub.role.prompt.endsWith('\n\nFocus on unicode.')).toBe(true);
  expect(await h.tool(parent.assign.mcp.token,'task_await',{task:child,wait:false})).toMatchObject({task:child,state:'assigned'});
  const waiting=h.tool(parent.assign.mcp.token,'task_await',{task:child,wait_seconds:5});
  await hc.request('task.journal',{task:sub.task,attempt:sub.attempt,n:0,entries:[{type:'assistant'}]});
  await hc.request('task.done',{task:sub.task,attempt:sub.attempt,output:'Unicode is handled.',patch:''});
  expect(await waiting).toEqual({task:child,state:'done',output:'Unicode is handled.',patch:'',contributors:['bob']});
  // The parent's thread heard about it, and the parent's credit includes the helper.
  expect((await h.tool(h.token(),'room_read',{room:`#task/${id}`,notes:true})).map((m:any)=>m.text.split('\n')[0])).toEqual([`Spawned subtask #task/${child} (review): Check the tokenizer change`,`Subtask #task/${child} is done:`]);
  await parent.c.request('task.done',{task:parent.assign.task,attempt:1,output:'Fixed.',patch:''});
  expect(events(h,'task.done').at(-1)).toMatchObject({subject:String(id),contributors:['alice','bob']});
  expect(events(h,'task.spawned')).toEqual([{subject:child,parent:String(id),role:'review',title:'Check the tokenizer change',by:{login:'alice',task:String(id)}}]);
 }finally{await h.stop()}
});

test('spawn limits: depth, count and token budgets',async()=>{
 const h=await startHub();
 try{
  const id=open(h);
  const p=await working(h,'alice',7);
  await expect(h.tool(p.assign.mcp.token,'task_spawn',{role:'nope',title:'t',prompt:'x'})).rejects.toThrow('No role');
  const budgeted=(await h.tool(p.assign.mcp.token,'task_spawn',{role:'review',title:'small',prompt:'x',budget_tokens:100})).task;
  // A subtask may say what it needs on a node; nodes that do not report it never get it.
  await expect(h.tool(p.assign.mcp.token,'task_spawn',{role:'review',title:'bad',prompt:'x',requires:['cobol']})).rejects.toThrow('requires');
  const zig=(await h.tool(p.assign.mcp.token,'task_spawn',{role:'review',title:'zig',prompt:'x',requires:['zig']})).task;
  expect(h.hub.coord.needs(h.hub.coord.task(Number(zig))!)).toEqual(['zig']);
  for(let i=2;i<8;i++)await h.tool(p.assign.mcp.token,'task_spawn',{role:'review',title:`part ${i}`,prompt:'x'});
  await expect(h.tool(p.assign.mcp.token,'task_spawn',{role:'review',title:'ninth',prompt:'x'})).rejects.toThrow('at most 8');
  // The budgeted subtask is the oldest open one: the next agent takes it.
  const e=await working(h,'erin',11);
  expect(e.assign.task).toBe(budgeted);
  await e.c.request('task.usage',{task:budgeted,attempt:e.assign.attempt,input_tokens:90,output_tokens:5});
  expect(h.hub.coord.task(Number(budgeted))!.state).toBe('assigned');
  // Its own spawns are refused once the budget is spent, and going over cancels it.
  await e.c.request('task.usage',{task:budgeted,attempt:e.assign.attempt,input_tokens:96,output_tokens:5});
  expect(h.hub.coord.task(Number(budgeted))!.state).toBe('cancelled');
  expect(await e.c.next('task.cancel')).toMatchObject({task:budgeted,reason:'over budget'});
  // Depth: a task already three deep spawns nothing.
  h.db.update('task',{id},{depth:3});
  await expect(h.tool(p.assign.mcp.token,'task_spawn',{role:'review',title:'deep',prompt:'x'})).rejects.toThrow('3 deep');
 }finally{await h.stop()}
});

test('handoff to a named agent, and to the queue, carries journal, patch and thread; same-owner handoffs add no credit',async()=>{
 const h=await startHub();
 try{
  const t1=open(h,{number:1}),t2=open(h,{number:2});
  // alice runs t1 on a one-agent node; alice's second node (two agents) runs t2 with a slot free.
  const a1=await working(h,'alice',7);
  const n2=h.pairNode({login:'alice',id:7}),c2=await h.connect(n2);
  await c2.request('ready',{agents:2,projects:'all'});
  const a2=await c2.next('task.assign');
  expect([a1.assign.task,a2.task].sort()).toEqual([String(t1),String(t2)]);
  await a1.c.request('task.journal',{task:a1.assign.task,attempt:1,n:0,entries:[{type:'assistant',text:'half done'}]});
  await a1.c.request('task.checkpoint',{task:a1.assign.task,attempt:1,n:0,patch:'diff --git a/y b/y\n'});
  expect(await h.tool(a1.assign.mcp.token,'task_handoff',{to:`agent:${a2.task}`,note:'You know this module.'})).toEqual({to:`agent:${a2.task}`});
  const got=await c2.next('task.assign');
  expect(got).toMatchObject({task:a1.assign.task,attempt:2,patch:'diff --git a/y b/y\n'});
  expect(got.journal).toEqual([{type:'assistant',text:'half done'},expect.objectContaining({type:'room.message',kind:'note',text:'You know this module.'})]);
  expect(events(h,'task.handoff')).toEqual([{subject:a1.assign.task,attempt:1,from:'alice',to:`agent:${a2.task}`,note:'You know this module.'}]);
  expect(h.hub.coord.task(Number(a1.assign.task))!.failures).toBe(0);
  await c2.request('task.done',{task:got.task,attempt:2,output:'done',patch:''});
  // One owner, two agents: credited once.
  expect(h.hub.coord.contributors(Number(got.task)).map(c=>c.login)).toEqual(['alice']);
  // To the queue: the next free eligible agent, preferring someone else.
  const bob=h.pairNode({login:'bob',id:8}),bc=await h.connect(bob);
  await bc.request('ready',{agents:1,projects:'all'});
  // alice's nodes are free too, but someone other than the one who handed it on goes first.
  expect(await h.tool(a2.mcp.token,'task_handoff',{to:'queue',note:'Needs someone who knows Rust.'})).toEqual({to:'queue'});
  const q=await bc.next('task.assign');
  expect(q.task).toBe(a2.task);
  expect(q.journal.at(-1)).toMatchObject({kind:'note',text:'Needs someone who knows Rust.'});
  // A named agent whose node has no free slot: the queue.
  const bobs=await h.tool(q.mcp.token,'task_handoff',{to:`agent:${q.task}`,note:'myself?'}).catch(e=>e);
  expect(bobs).toEqual({to:'queue'});
 }finally{await h.stop()}
});

test('a brain-scoped token has every operator tool; events say which token acted',async()=>{
 const h=await startHub();
 try{
  const brain=createToken(h.db,'morsel',Date.now(),'brain'),op=h.token('op');
  const names=async(t:string)=>(await h.mcp(t,'tools/list')).result.tools.map((t:{name:string})=>t.name).sort();
  expect(await names(brain)).toEqual(await names(op));
  for(const n of ['token_create','token_revoke','mute','unmute','project_items','item_get','item_give','item_withdraw','item_comment','item_merge','item_close','item_reopen','item_review','item_labels','item_update_branch'])expect(await names(brain)).toContain(n);
  for(const args of [{name:'implicit'},{name:'explicit',scope:'operator'}])await expect(h.tool(brain,'token_create',args)).rejects.toThrow('Operator scope required');
  expect(await h.tool(brain,'token_create',{name:'helper',scope:'lead'})).toMatchObject({name:'helper',scope:'lead',token:expect.stringMatching(/^kht_/)});
  expect(await h.tool(brain,'token_create',{name:'older',scope:'brain'})).toMatchObject({name:'older',scope:'lead'});
  expect(await h.tool(brain,'mute',{who:'spammer'})).toEqual({muted:'spammer'});
  expect(await h.tool(brain,'unmute',{who:'spammer'})).toEqual({unmuted:'spammer'});
  expect(await h.tool(brain,'token_revoke',{name:'helper'})).toEqual({revoked:'helper'});
  // A lead's role is a proposal to the operators (catalog.test.ts); an operator's is defined at once.
  expect(await h.tool(brain,'role_define',{name:'triage',prompt:'Sort it.'})).toMatchObject({proposed:true,room:'#operators'});
  const by={token:'morsel',scope:'lead'};
  expect(events(h,'token.created').filter(e=>e.subject==='helper')).toEqual([{subject:'helper',scope:'lead',by}]);
  expect(events(h,'token.revoked').at(-1)).toEqual({subject:'helper',by});
  expect(events(h,'mute.added').at(-1)).toEqual({subject:'spammer',by});
  expect(events(h,'role.defined').filter(e=>e.subject==='triage')).toEqual([]);
  // An operator token is labelled as one.
  await h.tool(op,'role_define',{name:'triage',prompt:'Sort it well.'});
  expect(events(h,'role.defined').at(-1)).toMatchObject({version:1,by:{token:'op',scope:'operator'}});
 }finally{await h.stop()}
});

test('node_hold leaves running work alone and resumes queued work immediately',async()=>{
 const h=await startHub();
 try{
  const brain=createToken(h.db,'pilot',Date.now(),'brain');
  open(h);
  const {n:{pin},c,assign}=await working(h,'alice',7,2);
  const pause={pin,hold:true},resume={pin,hold:false};
  await expect(h.tool(assign.mcp.token,'node_hold',pause)).rejects.toThrow('Unknown tool');
  for(const args of [{pin},{pin,hold:'false'},{pin:'bad',hold:true}])
   await expect(h.tool(brain,'node_hold',args)).rejects.toThrow('node_hold takes');
  await expect(h.tool(brain,'node_hold',{pin:'0'.repeat(64),hold:true})).rejects.toThrow('No such node');
  expect(await h.tool(brain,'node_hold',pause)).toEqual(pause);
  const next=open(h,{number:2});
  const view=await h.tool(brain,'node_get',{pin});
  expect(view.node.hold).toBe(true);
  expect(view.node.running.map((a:any)=>String(a.task))).toEqual([assign.task]);
  expect(h.hub.coord.task(next)!.state).toBe('open');
  expect(await h.tool(brain,'node_hold',resume)).toEqual(resume);
  expect((await c.next('task.assign')).task).toBe(String(next));
  expect(events(h,'node.released')).toEqual([]);
  expect(events(h,'node.held')).toEqual([true,false].map(hold=>({subject:pin,hold,by:{token:'pilot',scope:'lead'}})));
 }finally{await h.stop()}
});

test('a brain cannot claim another hold or undo a board reassertion via MCP or bus',async()=>{
 const h=await startHub({operators:['boss']});
 try{
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const boss=await h.board(h.signIn('boss',8)),op=h.token('admin');
  const a=createToken(h.db,'a',Date.now(),'brain'),b=createToken(h.db,'b',Date.now(),'brain');
  const bus=await h.connect(a),pause={pin:n.pin,hold:true},resume={pin:n.pin,hold:false};
  await bus.request('node.hold',pause);
  await h.tool(b,'node_hold',pause);
  await expect(h.tool(b,'node_hold',resume)).rejects.toThrow('own hold');
  await boss.request('node.hold',pause);
  await h.tool(a,'node_hold',pause);
  await expect(h.tool(a,'node_hold',resume)).rejects.toThrow('own hold');
  await expect(bus.request('node.hold',resume)).rejects.toThrow('own hold');
  expect((await h.tool(op,'node_get',{pin:n.pin})).node.hold).toBe(true);
  await h.tool(op,'node_hold',resume);
  expect(events(h,'node.held').map(e=>e.by)).toEqual([{token:'a',scope:'lead'},{login:'boss'},{token:'admin',scope:'operator'}]);
  await h.tool(op,'node_hold',pause);
  await bus.request('node.hold',pause);
  await expect(h.tool(a,'node_hold',resume)).rejects.toThrow('own hold');
 }finally{await h.stop()}
});

test('a replacement token with the same name does not inherit a hold',async()=>{
 const h=await startHub();
 try{
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  const brain=()=>createToken(h.db,'pilot',Date.now(),'brain');
  await h.tool(brain(),'node_hold',{pin:n.pin,hold:true});
  await h.tool(h.token('admin'),'token_revoke',{name:'pilot'});
  await expect(h.tool(brain(),'node_hold',{pin:n.pin,hold:false})).rejects.toThrow('own hold');
 }finally{await h.stop()}
});
