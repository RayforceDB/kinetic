import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// What waits on someone while agents are free is asked about (HUB.md, Nudges): a hold that has stood for long,
// released or kept by whoever may; what only the lead takes further, once agents are free and it has waited.

const repo='octo/project',A='a'.repeat(40),room='#octo/project/27';
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const questions=(h:StartedHub)=>events(h,'room.message').filter(e=>e.subject===room&&e.kind==='question');

async function world(o:{holdMs?:number,waitMs?:number,mergeWaitMs?:number,now?:()=>number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:27,title:'Parallel joins',labels:[],user:{id:5,login:'erin'},pr:{head:A,headRef:'joins',mergeableState:'clean'}});
 gh.checkRuns.set(A,[{name:'ci',status:'completed',conclusion:'success'}]);
 const h=await startHub({fake:gh,prStatus:{delayMs:0},operators:['boss'],...o.now?{now:o.now}:{},nudges:{holdMs:o.holdMs??40,waitMs:o.waitMs??0,everyMs:3_600_000,...o.mergeWaitMs!==undefined?{mergeWaitMs:o.mergeWaitMs}:{}}});
 await h.hub.start();
 gh.permissions.set(`${repo} mia`,'write');
 return {gh,h,lead:createToken(h.db,'morsel',Date.now(),'lead')};
}

test('a hold that stood for long is asked about: released by a maintainer\'s answer, not by the lead\'s for a hold it did not give, and it holds back no work',async()=>{
 // The hub's clock moves only here: how long a step really takes decides nothing.
 const holdMs=40;let clock=Date.now();
 const {h,lead}=await world({holdMs,now:()=>clock});
 try{
  const op=createToken(h.db,'ops',Date.now(),'operator');
  await h.tool(op,'pr_hold',{repo,number:27,why:'Waiting for the fix of a reproduced deadlock.'});
  // Not long enough yet, by a millisecond: nothing is asked.
  clock+=holdMs-1;
  h.hub.nudges.holds();
  expect(questions(h)).toEqual([]);
  clock+=1;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  const [q]=questions(h);
  expect(q).toMatchObject({about:'hold',mentions:['operators','maintainers'],options:[{label:'Release it'},{label:'Keep it held'}]});
  expect(q.text).toContain('ops (operator) stopped this pull request from being merged');expect(q.text).toContain('What is needed:');
  expect(q.text).toContain('Waiting for the fix of a reproduced deadlock.');
  expect(events(h,'hub.nudged')).toEqual([expect.objectContaining({subject:`${repo}#27`,about:'hold',repo,number:27})]);
  // Asked once while unanswered.
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  // The question holds back no work on the pull request: its review is still in the backlog.
  const b=await h.tool(lead,'backlog',{accounted:true});
  expect(b.entries.map((e:any)=>e.number)).toContain(27);
  // The lead answers release: it releases only a lead's hold, so this one stays.
  await h.tool(lead,'room_post',{room,kind:'answer',reply_to:q.seq,text:'Release it'});
  await Bun.sleep(5);
  expect(h.db.exists('pr_hold',{repo,number:27})).toBe(true);
  // A maintainer releases it.
  const mia=await h.board(h.signIn('mia',31));
  await mia.request('room.post',{room,kind:'answer',reply_to:q.seq,text:'Release it'});
  for(let i=0;i<100&&h.db.exists('pr_hold',{repo,number:27});i++)await Bun.sleep(5);
  expect(h.db.exists('pr_hold',{repo,number:27})).toBe(false);
  expect(events(h,'pr.released').at(-1)).toMatchObject({by:'mia',by_kind:'maintainer',held:{by:'ops',by_kind:'operator'}});
 }finally{await h.stop()}
});

test('a hold kept is asked about again a while after the answer',async()=>{
 // The hub's clock moves only here: how long a step really takes decides nothing.
 const holdMs=40;let clock=Date.now();
 const {h,lead}=await world({holdMs,now:()=>clock});
 try{
  await h.tool(lead,'pr_hold',{repo,number:27,why:'After the release.'});
  clock+=holdMs;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  const [q]=questions(h);
  // Answered more than holdMs after the question: the time runs from the answer, not from the hold or the question.
  clock+=2*holdMs;
  const boss=await h.board(h.signIn('boss',9));
  await boss.request('room.post',{room,kind:'answer',reply_to:q.seq,text:'Keep it held'});
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  // A millisecond before its time: still held, not asked again.
  clock+=holdMs-1;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(1);
  expect(h.db.exists('pr_hold',{repo,number:27})).toBe(true);
  clock+=1;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(2);
  // Asked again once, while that question is unanswered, however long it stands.
  clock+=2*holdMs;
  h.hub.nudges.holds();
  expect(questions(h)).toHaveLength(2);
 }finally{await h.stop()}
});

test('what only the lead takes further is asked about once agents are free and it waited, once for each reason',async()=>{
 const {h}=await world({waitMs:30});
 try{
  const waits={repo,number:27,kind:'pr',reason:'lead-decides',detail:'a person asked for changes: a round from a person\'s change request is the lead\'s to give'};
  // First seen: its time starts.
  h.hub.nudges.backlog(2,[waits]);
  await Bun.sleep(40);
  // No free agents: nothing is asked.
  h.hub.nudges.backlog(0,[waits]);
  expect(questions(h)).toEqual([]);
  h.hub.nudges.backlog(2,[waits,{...waits,number:28,reason:'in-flight'}]);
  const [q]=questions(h);
  expect(q).toMatchObject({about:'lead-decides',mentions:['operators','maintainers']});
  expect(q.text).toContain('waits on a decision only the lead takes: a person asked for changes');
  h.hub.nudges.backlog(2,[waits]);
  expect(questions(h)).toHaveLength(1);
  // Another reason it waits for: asked about after its own wait.
  const other={...waits,detail:'Kinetic\'s own pull request is a draft on GitHub'};
  h.hub.nudges.backlog(2,[other]);
  expect(questions(h)).toHaveLength(1);
  await Bun.sleep(40);
  h.hub.nudges.backlog(2,[other]);
  expect(questions(h)).toHaveLength(2);
 }finally{await h.stop()}
});

test('a pull request ready to merge that stands unmerged while agents are free is asked about once',async()=>{
 const {h}=await world({waitMs:0,mergeWaitMs:30});
 try{
  const ready={repo,number:27,kind:'pr',reason:'ready-to-merge',detail:'ready to merge: a person\'s or the lead\'s call (or auto-merge\'s)'};
  h.hub.nudges.backlog(2,[ready]);
  h.hub.nudges.backlog(2,[ready]);
  // Not long enough: the merge wait is its own, longer than the lead's.
  expect(questions(h)).toEqual([]);
  await Bun.sleep(40);
  h.hub.nudges.backlog(2,[ready]);
  const [q]=questions(h);
  expect(q).toMatchObject({about:'ready-to-merge',mentions:['operators','maintainers']});
  expect(q.text).toContain('What happened: #27 is ready to merge');
  expect(q.text).toContain('What is needed: the lead merges it');
  h.hub.nudges.backlog(2,[ready]);
  expect(questions(h)).toHaveLength(1);
 }finally{await h.stop()}
});
