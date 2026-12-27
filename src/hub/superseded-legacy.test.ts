import {test,expect} from 'bun:test';
import {autofill} from './autofill';
import {graph} from './graph';
import {fakeGitHub,give,startHub} from './testing';
import {createToken} from './tokens';

const repo='octo/project',user={id:77,login:'kinetic-hub[bot]'},head='a'.repeat(40);
const edge={from:repo+'#21',to:repo+'#20',kind:'supersedes',why:'Replaces #20.'};
async function world(required=false){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push(
  {number:6,title:'Original issue',labels:[],user},
  {number:20,title:'Original',body:'Fixes #6',labels:[],user,pr:{head,headRef:'kinetic/task-1'}},
  {number:21,title:'Replacement',body:'Fixes #6',labels:[],user,pr:{head:'b'.repeat(40),headRef:'kinetic/task-2'}},
 );
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 for(const role of ['review','audit','fix'])h.hub.coord.defineRole(role,`The ${role} role.`);
 if(required)h.hub.rules.define('gate',{on:['pull_request.opened'],roles:[{role:'audit'}]});
 await h.hub.start();
 const lead=createToken(h.db,'lead',Date.now(),'lead');
 const close=async(merged:boolean)=>{
  const replacement=gh.items.get(repo)!.find(i=>i.number===21)!;
  replacement.state='closed';replacement.pr!.merged=merged;
  await h.webhook('pull_request',gh.payload('closed',repo,21));
  if(merged){
   gh.items.get(repo)!.find(i=>i.number===6)!.state='closed';
   await h.webhook('issues',gh.payload('closed',repo,6));
  }
 };
 const report=async()=>{
  const b=await h.hub.backlog.report({accounted:true});
  return {entry:b.entries.find(e=>e.number===20),account:b.accounted!.find(a=>a.number===20)};
 };
 const filler=autofill(h.hub.store,h.hub.coord,{items:h.hub.items});
 const assign={name:'alice',pin:'test'};
 const fill=async({entry}:Awaited<ReturnType<typeof report>>)=>filler.fill({entries:entry?[{...entry,assign,takers:[assign]}]:[]},()=>true,h.hub.backlog.drafted);
 const link=()=>h.tool(lead,'link',edge);
 return {gh,h,lead,link,close,report,fill};
}

for(const required of [false,true])test(`a merged replacement suppresses the missing ${required?'required role':'default review'} until unlink`,async()=>{
 const {h,lead,link,close,report,fill}=await world(required);
 try{
  await h.tool(lead,'pr_hold',{repo,number:20,why:'Superseded by #21.'});
  const missing={step:'review',next_role:required?'audit':'review',kinetic:{legacy:true,blocker:'missing-role'}};
  expect((await report()).entry).toMatchObject(missing);
  await link();
  const before=await report();
  expect(before.entry).toMatchObject(missing);
  await close(true);
  expect((await fill(before)).opened).toEqual([]);
  const after=await report();
  expect(after.entry).toBeUndefined();
  expect(after.account).toMatchObject({reason:'superseded'});
  for(const text of ['#20','#21 (merged)','item_give','unlink'])expect(after.account!.detail).toContain(text);
  await h.tool(lead,'unlink',{from:edge.from,to:edge.to,kind:edge.kind});
  const again=await report();
  expect(again.entry).toMatchObject(missing);
  expect((await fill(again)).opened).toHaveLength(1);
 }finally{await h.stop()}
});

test('a closed unmerged replacement leaves the legacy review eligible',async()=>{
 const {h,link,close,report,fill}=await world();
 try{
  await link();await close(false);
  expect((await fill(await report())).opened).toMatchObject([{number:20,role:'review'}]);
 }finally{await h.stop()}
});

test('no refill after cancellation at the same head, and a manual review is still in flight',async()=>{
 const {h,lead,link,close,report,fill}=await world();
 try{
  await close(true);
  const before=await report();
  const [review]=(await fill(before)).opened;
  expect(h.hub.coord.task(review!.task)).toMatchObject({ref:head});
  await link();
  expect((await report()).account).toMatchObject({reason:'in-flight'});
  await h.tool(lead,'task_cancel',{id:String(review!.task),reason:'Replaced.'});
  expect((await fill(await report())).opened).toEqual([]);
  expect((await fill(before)).opened).toEqual([]);
  await h.tool(lead,'item_give',{repo,number:20,role:'review',why:'Check the old implementation.'});
  expect(h.hub.coord.liveTasks(repo,20)).toMatchObject([{role:'review',ref:head}]);
  expect((await report()).account).toMatchObject({reason:'in-flight'});
 }finally{await h.stop()}
});

test('a supersedes edge drawn during the GitHub read prevents dispatch',async()=>{
 const {h,close,report,fill}=await world();
 try{
  await close(true);
  const pending=fill(await report());
  graph(h.hub.store).link({...edge,by:'lead'});
  expect((await pending).opened).toEqual([]);
  expect(h.hub.coord.liveTasks(repo,20)).toEqual([]);
 }finally{await h.stop()}
});

for(const step of ['conflict','checks','findings','carried'])test(`a merged replacement leaves ${step} work on the legacy pull request`,async()=>{
 const {gh,h,link,close,report,fill}=await world();
 try{
  const original=gh.items.get(repo)!.find(i=>i.number===20)!;
  if(step==='conflict')original.pr!.mergeable=false;
  else if(step==='checks')gh.checkRuns.set(head,[{name:'ci',status:'completed',conclusion:'failure'}]);
  else{
   const c=await h.connect(h.pairNode({login:'alice',id:7}));
   await c.request('ready',{agents:1,projects:'all'});
   await give(h,repo,20,step==='carried'?'audit':'review');
   const a=await c.next('task.assign');
   await c.request('task.done',{task:a.task,attempt:a.attempt,patch:'',output:'Wrong key.\nVERDICT: changes'});
   original.pr!.head='c'.repeat(40);
   await h.webhook('pull_request',gh.payload('synchronize',repo,20));
   if(step==='carried')h.hub.coord.removeRole('audit');
  }
  await link();await close(true);
  await h.hub.prs.get(repo,20,true);
  const after=await report();
  expect(after.entry).toMatchObject(step==='carried'
   ?{step:'review',kinetic:{blocker:'findings-unresolved',tasks:['1']}}
   :{step:'round',round:{from:step}});
  expect((await fill(after)).opened).toHaveLength(1);
 }finally{await h.stop()}
});
