import {expect,test} from 'bun:test';
import {fakeGitHub,give,startHub} from './testing';
import {createToken} from './tokens';
import {planner} from './planner';

const repo='octo/project';
const patch=(n:number)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y${n}\n`;
async function refused(){
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'x\n'}});
 for(const number of [6,7])gh.items.get(repo)!.push({number,title:`Crash ${number}`,labels:[],user:{id:42,login:'maintainer'}});
 const h=await startHub({fake:gh,catalog:true,rules:true,autopublish:false,autofill:false,drafts:{rounds:6},prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'lead',Date.now(),'lead');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 const done=async(output:string,p='')=>{const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:p});await h.hub.pipeline.idle();return a};
 await give(h,repo,6,'fix');
 await done('Done.\nSCOPE: fix',patch(1));
 const writers=()=>h.db.find<{role:string}>('task',{number:6,draft_rev:1},{cols:['role']}).filter(t=>t.role==='fix').length;
 const plan=planner(h.hub.store,{rounds:6}),stops=(role='fix')=>plan.stops({repo,number:6,kind:'issue',role}).map(s=>`${s.reason} ${s.by}`);
 return {h,gh,lead,c,done,writers,stops};
}
const review='It leaks.\nRAN: x\nVERDICT: changes';

for(const how of ['the item it waits for closes','the edge is removed'])test(`a round that the graph holds back is given once ${how}, and never before; its review waits for nothing`,async()=>{
 const w=await refused(),{h}=w;
 try{
  const edge={from:`${repo}#7`,to:`${repo}#6`,kind:'blocks'};
  await h.tool(w.lead,'link',{...edge,why:'Needs the parser of #7.'});
  expect(w.stops()).toEqual([`blocked item:${repo}#7`]);
  expect(w.stops('review')).toEqual([]);
  await w.done(review);
  expect(w.writers()).toBe(0);
  if(how==='the edge is removed')await h.tool(w.lead,'unlink',edge);
  else{w.gh.items.get(repo)!.find(i=>i.number===7)!.state='closed';await h.webhook('issues',w.gh.payload('closed',repo,7))}
  await w.c.next('task.assign');
  expect(w.writers()).toBe(1);
  expect(w.stops()[0]).toStartWith('writer task:');
 }finally{await h.stop()}
},30000);

test('a round waits for a question to people and is given once it is answered; a pause and a hold stop it too',async()=>{
 const w=await refused(),{h}=w;
 try{
  const ops=createToken(h.db,'ops',Date.now(),'operator');
  const asked=await h.tool(w.lead,'room_post',{room:`#${repo}/6`,kind:'question',text:'May it change the format?',mentions:['operators']});
  const q=h.db.find<{seq:number}>('message',{room:`#${repo}/6`,kind:'question'},{cols:['seq']})[0]!.seq;
  expect(asked).toBeTruthy();
  expect(w.stops()).toEqual([`asked question:${q}`]);
  await w.done(review);
  expect(w.writers()).toBe(0);
  await h.tool(w.lead,'draft_hold',{repo,number:6,why:'Until the format is settled.'});
  expect(w.stops()).toEqual([`held hold:${repo}#6`,`asked question:${q}`]);
  await h.tool(w.lead,'draft_release',{repo,number:6});
  await h.hub.pipeline.idle();
  expect(w.writers()).toBe(0);
  await h.tool(ops,'room_post',{room:`#${repo}/6`,kind:'answer',reply_to:q,text:'Yes.'});
  await w.c.next('task.assign');
  expect(w.writers()).toBe(1);
 }finally{await h.stop()}
},30000);

test('a review of a person\'s pull request opens though an edge says what merges first; so does what a label asks for',async()=>{
 const w=await refused(),{h}=w;
 try{
  await h.tool(w.lead,'link',{from:`${repo}#7`,to:`${repo}#8`,kind:'blocks',why:'#7 goes first.'});
  const plan=planner(h.hub.store,{rounds:6}),at={repo,number:8,kind:'pr' as const};
  expect(plan.stops({...at,role:'review'})).toEqual([]);
  expect(plan.stops({...at,role:'fix'}).map(s=>s.reason)).toEqual(['blocked']);
  expect(plan.stops({...at,role:'fix',asked:true})).toEqual([]);
 }finally{await h.stop()}
},30000);
