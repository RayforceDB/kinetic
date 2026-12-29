import {expect,test} from 'bun:test';
import {fakeGitHub,give,startHub} from './testing';
import {createToken} from './tokens';

const repo='octo/project',room='#octo/project/6';
const patch=(n:number)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y${n}\n`;
async function world(drafts:{rounds:number,then?:'ask'|'design'}={rounds:6}){
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'x\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash',labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,catalog:true,rules:true,autopublish:false,drafts,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'lead',Date.now(),'lead');
 const node=async(login:string,id:number)=>{const c=await h.connect(h.pairNode({login,id}));await c.request('ready',{agents:1,projects:'all',drafts:true});return c};
 type Node=Awaited<ReturnType<typeof node>>;
 const done=async(c:Node,a:any,output:string,p='')=>{await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:p});await h.hub.pipeline.idle()};
 const revisions=()=>h.db.find<{n:number,task:number}>('draft_revision',{},{order:'n',cols:['n','task']});
 return {h,lead,node,done,revisions};
}

test('each round goes back to who did the last one of its kind; an author that disagrees answers, and the reviewer judges the answer',async()=>{
 const w=await world(),{h}=w;
 try{
  const author=await w.node('alice',7);
  await give(h,repo,6,'fix');
  const w1=await author.next('task.assign');
  const reviewer=await w.node('rita',8);
  expect(w1.resume).toBeUndefined();
  await w.done(author,w1,'Done.\nSCOPE: fix',patch(1));
  const r1=await reviewer.next('task.assign');
  expect([r1.role.name,r1.resume,r1.reviews]).toEqual(['review',undefined,undefined]);
  await w.done(reviewer,r1,'An empty input crashes.\nRAN: x\nVERDICT: changes');
  const w2=await author.next('task.assign');
  expect(w2.resume).toBe(w1.task);
  expect(w2.reviews).toEqual([{room,seq:expect.any(Number),task:r1.task}]);
  // It holds the finding for wrong: says so where it was made, and leaves the change.
  await h.tool(w2.mcp.token,'room_post',{room,reply_to:w2.reviews[0].seq,text:'Not changed: parse() returns before it on an empty input, test a.7 shows it.'});
  await w.done(author,w2,'Answered.\nSCOPE: fix',patch(1));
  expect(w.revisions().map(r=>[r.n,String(r.task)])).toEqual([[1,w1.task],[2,w2.task]]);
  const r2=await reviewer.next('task.assign');
  expect(r2.resume).toBe(r1.task);
  expect(r2.instructions).toContain('What its author answered');
  expect(r2.instructions).toContain('test a.7 shows it');
  expect(r2.instructions).toContain('An empty input crashes.');
  // Refused again: the two disagree, no third round of them; the lead has it.
  await w.done(reviewer,r2,'It still crashes: run x.\nRAN: x\nVERDICT: changes');
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  const mine=(await h.tool(w.lead,'lead_actions',{})).actions.filter((a:any)=>a.number===6);
  expect(mine).toMatchObject([{reason:'lead-decides'}]);
  expect(mine[0].detail).toContain(`its author answered the review of revision 1`);
  expect(mine[0].detail).toContain(`task ${r2.task}`);
 }finally{await h.stop()}
},30000);

test('a writer that changes nothing and leaves a review unanswered makes no revision; another node takes a round over without a session',async()=>{
 const w=await world(),{h}=w;
 try{
  const alice=await w.node('alice',7);
  await give(h,repo,6,'fix');
  const w1=await alice.next('task.assign');
  await w.done(alice,w1,'Done.\nSCOPE: fix',patch(1));
  await alice.close();
  const rita=await w.node('rita',8),r1=await rita.next('task.assign');
  await w.done(rita,r1,'An empty input crashes.\nRAN: x\nVERDICT: changes');
  // The author's node is away: whoever is there goes on, with the rounds before it and no session of its own.
  const w2=await rita.next('task.assign');
  expect(w2.resume).toBeUndefined();
  expect(w2.reviews).toHaveLength(1);
  expect(w2.earlier.map((e:any)=>e.task)).toEqual([w1.task]);
  await w.done(rita,w2,'Nothing to do.\nSCOPE: fix',patch(1));
  expect(w.revisions()).toHaveLength(1);
  expect(h.hub.store.since(0).filter(e=>e.type==='draft.kept').map(e=>(e.data as any).reason)).toEqual(['It changed nothing past revision 1, and did not answer every review that asked for changes.']);
 }finally{await h.stop()}
},30000);

for(const [name,drafts] of [['spent rounds end it in another approach',{rounds:1,then:'design'}],['a round someone grants goes on',{rounds:6}]] as const)test(`author and reviewer disagree: ${name}`,async()=>{
 const w=await world(drafts),{h}=w;
 try{
  const author=await w.node('alice',7);
  await give(h,repo,6,'fix');
  const w1=await author.next('task.assign'),reviewer=await w.node('rita',8);
  await w.done(author,w1,'Done.\nSCOPE: fix',patch(1));
  await w.done(reviewer,await reviewer.next('task.assign'),'It crashes.\nRAN: x\nVERDICT: changes');
  const w2=await author.next('task.assign');
  await h.tool(w2.mcp.token,'room_post',{room,reply_to:w2.reviews[0].seq,text:'It does not: test a.7.'});
  await w.done(author,w2,'Answered.\nSCOPE: fix',patch(1));
  await w.done(reviewer,await reviewer.next('task.assign'),'It does.\nRAN: x\nVERDICT: changes');
  if(drafts.rounds===1){
   expect(h.hub.coord.liveTasks(repo,6).map(t=>t.role)).toEqual(['design']);
   return;
  }
  expect(h.hub.coord.liveTasks(repo,6)).toEqual([]);
  await h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'The reviewer is right: see its example.'});
  // A second opinion: whoever takes it, in no session of the two.
  const next=await Promise.any([author.next('task.assign'),reviewer.next('task.assign')]);
  expect(next.resume).toBeUndefined();
  expect(next.reviews).toHaveLength(1);
 }finally{await h.stop()}
},30000);
