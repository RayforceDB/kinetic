import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {impactSaid,sameCauseSaid} from './quality';
import {symptomsOf} from './same-cause';
import {fakeGitHub,give,startHub} from './testing';

const repo='octo/project',user={id:42,login:'maintainer'},agent={id:43,login:'robot-ray'};

async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 for(const [number,title,by] of [[6,'Keyless group fails',agent],[7,'Keyless join fails',agent],[8,'Rare window fails',agent],[9,'Crash on load',agent],[10,'Question of mine',user]] as const)gh.items.get(repo)!.push({number,title,labels:[],user:by});
 const h=await startHub({fake:gh,operators:['boss'],catalog:true,rules:true,autofill:false,autopublish:false,drafts:{rounds:1,then:'design'},prStatus:{delayMs:0},backlog:{minMs:0,refreshMs:0}});
 await h.hub.start();
 for(const n of [6,7,8,9,10])await h.webhook('issues',gh.payload('opened',repo,n));
 const lead=createToken(h.db,'morsel',Date.now(),'lead','robot-ray'),c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 const triage=async(number:number,output:string)=>{
  await give(h,repo,number,'triage');
  const a=await c.next('task.assign');
  await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
  return a;
 };
 const backlog=()=>h.tool(lead,'backlog',{accounted:true}) as Promise<any>;
 return {gh,h,c,lead,triage,backlog};
}
const plan=(accept:string,more='')=>`Found.\n${more}PATHS: src/a.ts\nACCEPT: ${accept}`;

test('a writer the hub opens by itself is told what a person answered and what was decided in the room, not what was left open',async()=>{
 const w=await world(),room=`#${repo}/6`,board=await w.h.board(w.h.signIn('boss',602));
 try{
  await w.triage(6,plan('group holds'));
  const ask=(text:string)=>w.h.tool(w.lead,'room_post',{room,kind:'question',text,mentions:['boss']}).then((r:any)=>Number(r.seq));
  const q=await ask('Refuse the shape, or raise the cap?');
  await board.request('room.post',{room,kind:'answer',reply_to:q,text:'Refuse it with an error.'});
  await ask('And the docs?');
  await w.h.tool(w.lead,'room_post',{room,text:'DECISION: the error names the limit.'});
  await give(w.h,repo,6,'fix');
  const {instructions}=await w.c.next('task.assign');
  expect(instructions).toContain("## Settled in this item's room");
  expect(instructions).toContain('@boss answered: Refuse it with an error.');
  expect(instructions).toContain('(asked: Refuse the shape, or raise the cap?)');
  expect(instructions).toContain('the error names the limit.');
  expect(instructions).not.toContain('And the docs?');
 }finally{await w.h.stop()}
});

test('SAME CAUSE and IMPACT lines are read; lines that disagree say nothing',()=>{
 expect(sameCauseSaid('x\nSAME CAUSE: #12\nPATHS: a')).toBe(12);
 expect(sameCauseSaid('- `SAME CAUSE: #12`')).toBe(12);
 expect(sameCauseSaid('SAME CAUSE: #12\nSAME CAUSE: #13')).toBeNull();
 expect(sameCauseSaid('the same cause as #12')).toBeNull();
 expect(['IMPACT: high','IMPACT: low','nothing'].map(impactSaid)).toEqual([2,0,1]);
});

test('a symptom waits for the issue with its cause, whose work covers it, and is triaged once more when that closes',async()=>{
 const w=await world();
 try{
  await w.triage(6,plan('group holds'));
  const seen=await w.triage(7,plan('join holds','SAME CAUSE: #6\n'));
  expect(seen.instructions).toContain('- #6 Keyless group fails');
  expect(symptomsOf(w.h.db,repo,6).map(s=>s.number)).toEqual([7]);
  let b=await w.backlog();
  expect(b.accounted.find((x:any)=>x.number===7)).toMatchObject({reason:'blocked'});
  expect(b.entries.find((x:any)=>x.number===6)).toMatchObject({next_role:'fix'});
  await give(w.h,repo,6,'fix');
  const fix=await w.c.next('task.assign');
  expect(fix.instructions).toContain('## The same cause elsewhere');
  expect(fix.instructions).toContain('must hold: join holds');
  await w.c.request('task.failed',{task:fix.task,attempt:fix.attempt,reason:'x'}).catch(()=>{});
  w.gh.items.get(repo)!.find(i=>i.number===6)!.state='closed';
  await w.h.webhook('issues',w.gh.payload('closed',repo,6));
  w.gh.items.set(repo,w.gh.items.get(repo)!.filter(i=>i.number!==6));
  b=await w.backlog();
  expect(b.accounted.find((x:any)=>x.number===7)).toBeUndefined();
  expect(b.entries.find((x:any)=>x.number===7)).toMatchObject({next_role:'triage'});
 }finally{await w.h.stop()}
});

test('a cause that would wait for its own symptom is not linked, and one found through another goes to where the chain ends',async()=>{
 const w=await world();
 try{
  await w.triage(7,plan('b','SAME CAUSE: #6\n'));
  await w.triage(8,plan('c','SAME CAUSE: #7\n'));
  await w.triage(6,plan('a','SAME CAUSE: #8\n'));
  expect(symptomsOf(w.h.db,repo,6).map(s=>s.number).sort()).toEqual([7,8]);
  expect(symptomsOf(w.h.db,repo,8)).toEqual([]);
 }finally{await w.h.stop()}
});

test('people come first, then what matters most; an issue of the lead\'s linked account is no person\'s, and nothing is left out',async()=>{
 const w=await world();
 try{
  await w.triage(8,plan('rare','IMPACT: low\n'));
  await w.triage(7,plan('normal'));
  await w.triage(9,plan('crash','IMPACT: high\n'));
  const b=await w.backlog();
  const order=b.entries.map((x:any)=>x.number);
  expect([order[0],order[1],order[4]]).toEqual([10,9,8]);
  expect(order.slice(2,4).sort()).toEqual([6,7]);
  expect(b.entries.map((x:any)=>x.people)).toEqual([true,false,false,false,false]);
 }finally{await w.h.stop()}
});
