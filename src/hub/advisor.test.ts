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

test('it has no tool that acts, records no decision, answers no question of others, and the bus refuses its token',async()=>{
 const {h,lead,advisor}=await world();
 try{
  const names=(await h.mcp(advisor,'tools/list')).result.tools.map((t:any)=>t.name).sort();
  expect(names).toEqual(['advice_wanted','draft_status','findings_list','graph','item_get','metrics','pr_status','prs_status','room_post','room_read','rooms_list','task_get','tasks_list']);
  expect((await h.mcp(advisor,'tools/call',{name:'item_give',arguments:{repo,number:6,role:'fix'}})).error.message).toContain('Unknown tool');
  const q=await h.tool(lead,'ask',{who:'maintainers',room,text:'Break the format?'}) as any;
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
  expect((await boss.request('needs.list')).needs).toHaveLength(1);
  expect(h.hub.rooms.asksAdvisor()).toHaveLength(1);
 }finally{await h.stop()}
});
