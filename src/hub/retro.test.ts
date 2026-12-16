import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// Retrospectives (HUB.md, Retrospective): off by default; on, one retro per draft that ends, its
// RECOMMEND lines collected per project and ranked by how many items said them.

const repo='octo/project',user={id:42,login:'reporter'};
const diff=(path:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-# Project\n+# Project!\n`;
const events=(h:StartedHub,type:string)=>h.db.query<{subject:string,data:string},[string]>('SELECT subject,data FROM event WHERE type=? ORDER BY seq').all(type).map(e=>({subject:e.subject,...JSON.parse(e.data)}));

async function world(retro:boolean){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 for(const number of [6,7])gh.items.get(repo)!.push({number,title:`Issue ${number}`,labels:number===6?['kinetic:fix']:[],user});
 const h=await startHub({fake:gh,operators:['boss'],retro});
 h.hub.coord.defineRole('fix','Fix it.');
 h.hub.coord.defineRole('retro','Look back.');
 await h.hub.start();
 return {gh,h};
}
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch,usage:{task:a.task,attempt:a.attempt,input_tokens:100,output_tokens:20,cost_usd:0.5}});
 await h.hub.publish.idle();
 await Bun.sleep(20);
 return a;
}
async function close(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,number:number){
 gh.items.get(repo)!.find(i=>i.number===number)!.state='closed';
 await h.webhook('issues',gh.payload('closed',repo,number));
 await Bun.sleep(20);
}

test('a draft that ends gets one retrospective with its record; closing the item does not cancel it; recommendations rank by items',async()=>{
 const {gh,h}=await world(true);
 try{
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const fix6=await finish(h,c,'Fixed.',diff('README.md'));
  // The issue closes: its draft ends, and the retro opens on it and stays open past the close.
  await close(h,gh,6);
  expect(events(h,'draft.closed')).toEqual([expect.objectContaining({number:6,why:'issue closed'})]);
  const retro=h.hub.coord.liveTasks(repo,6).find(t=>t.role==='retro')!;
  expect(retro).toMatchObject({kind:'issue',draft:expect.any(Number),draft_rev:null});
  expect(retro.why).toContain('the draft ended (issue closed)');
  expect(events(h,'retro.opened')).toEqual([expect.objectContaining({number:6,task:retro.id,why:'issue closed'})]);
  const a=await c.next('task.assign');
  expect(a).toMatchObject({task:String(retro.id),role:{name:'retro'}});
  expect(a.instructions).toContain(`## The record of ${repo}#6`);
  expect(a.instructions).toContain(`- revision 1: task ${fix6.task}, 1 file: README.md`);
  expect(a.instructions).toContain(`- task ${fix6.task} on issue #6: fix, done, 1 attempt, 120 tokens, $0.50`);
  expect(a.instructions).not.toContain(`task ${retro.id} on`);
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Went fine, one round.\nRECOMMEND: role:fix — run the focused tests before the whole suite\nRECOMMEND: lead — give triage first\nVERDICT: approve',patch:'',usage:{task:a.task,attempt:a.attempt,input_tokens:10,output_tokens:5,cost_usd:0.1}});
  await Bun.sleep(20);
  // Once per draft: the closing of its pull request or a second webhook opens no other.
  await h.webhook('issues',gh.payload('closed',repo,6));
  await Bun.sleep(20);
  expect(h.db.query("SELECT COUNT(*) AS n FROM task WHERE role='retro'").get()).toEqual({n:1});

  // A second item says one of the same things: it ranks first.
  gh.items.get(repo)!.find(i=>i.number===7)!.labels.push('kinetic:fix');
  await h.webhook('issues',gh.payload('labeled',repo,7,{label:{name:'kinetic:fix'}}));
  await finish(h,c,'Fixed.',diff('README.md'));
  await close(h,gh,7);
  await finish(h,c,'RECOMMEND: role:fix: Run the focused tests before the whole suite.\nVERDICT: changes');
  const op=createToken(h.db,'anna');
  const got=await h.tool(op,'recommendations',{repo});
  expect(got.enabled).toBe(true);
  expect(got.recommendations.map((r:any)=>[r.about,r.text,r.items])).toEqual([['role:fix','run the focused tests before the whole suite',2],['lead','give triage first',1]]);
  expect(got.recommendations[1].said_on).toEqual([{task:retro.id,number:6,retro_cost:{tasks:1,tokens:15,cost_usd:0.1}}]);
  // The metrics keep the retros' cost apart from the work.
  const m=await h.tool(op,'metrics',{repo});
  expect(m.outcomes.retro).toEqual({tasks:2,tokens:135,cost_usd:0.6});
  expect(m.outcomes.discarded.closed_unmerged).toBe(2);
  // Operators mark them on the board; others do not see them.
  const boss=await h.board(h.signIn('boss',70));
  const lead=got.recommendations[1].id;
  expect(await boss.request('recommendation.decide',{id:lead,state:'adopted',note:'Into the playbook.'})).toEqual({recommendation:lead,state:'adopted'});
  expect((await boss.request('recommendations.list',{})).recommendations.map((r:any)=>r.about)).toEqual(['role:fix']);
  await expect(boss.request('recommendation.decide',{id:lead,state:'dismissed'})).rejects.toMatchObject({message:expect.stringContaining('why')});
  await expect((await h.board(h.signIn('someone',72))).request('recommendations.list',{})).rejects.toMatchObject({message:expect.stringContaining('operators')});
  // The lead never gives a retro.
  await expect(h.tool(createToken(h.db,'morsel',Date.now(),'lead'),'item_give',{repo,number:6,role:'retro',why:'Look back.'})).rejects.toThrow('retro is not given');
  await c.close();
 }finally{await h.stop()}
});

test('off by default: a draft that ends opens nothing',async()=>{
 const {gh,h}=await world(false);
 try{
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  await finish(h,c,'Fixed.',diff('README.md'));
  await close(h,gh,6);
  expect(events(h,'draft.closed')).toHaveLength(1);
  expect(h.db.query("SELECT COUNT(*) AS n FROM task WHERE role='retro'").get()).toEqual({n:0});
  expect((await h.tool(createToken(h.db,'anna'),'recommendations',{})).enabled).toBe(false);
  await c.close();
 }finally{await h.stop()}
});
