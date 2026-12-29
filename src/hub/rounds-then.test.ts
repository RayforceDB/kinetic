import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub} from './testing';

// Writer rounds spent with then: design (HUB.md, Drafts, Rounds): nobody is asked. A design task settles another approach, a
// writer starts over with it, and a draft that spends those rounds too is set aside until its code changes in the base.

const repo='octo/project',user={id:42,login:'maintainer'};
const diff=(from:string,to:string)=>`diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const rev=(n:number)=>diff('export const a=1;',`export const a=${n};`);
const approve='Fine.\nRAN: bun test\nVERDICT: approve',changes='Wrong on empty input.\nRAN: bun test\nVERDICT: changes';

async function world(o:{rounds?:number,then?:'ask'|'design'}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const opts={fake:gh,operators:['boss'],drafts:{rounds:o.rounds??1,then:o.then??'design' as const},prStatus:{delayMs:0},backlog:{minMs:0,refreshMs:0},catalog:true,rules:true,autopublish:false};
 const h=await startHub(opts);
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 const settle=async()=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
 const w={gh,h,lead,c,settle,
  events:(type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data)),
  questions:()=>w.events('room.message').filter(e=>e.kind==='question'),
  roles:()=>h.db.find<{role:string}>('task',{repo,number:6,parent:null},{order:'id',cols:['role']}).map(t=>t.role),
  live:()=>h.hub.drafts.live(repo,6)!,
  async done(role:string,output:string,patch=''){
   const a=await c.next('task.assign');
   expect(a.role?.name??a.role).toBe(role);
   await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
   await settle();
   return a;
  },
  // A first revision and one fix, both refused.
  async spent(){
   await give(h,repo,6,'fix');
   await w.done('fix','Done.',rev(2));await w.done('review',changes);
   await w.done('fix','Again.',rev(3));await w.done('review',changes);
  },
  async aside(){
   await w.spent();
   await w.done('design','Handle it where the input is read. Throw the draft away.');
   await w.done('fix','Anew.',rev(4));await w.done('review',changes);
   await w.done('fix','Anew again.',rev(5));await w.done('review',changes);
  }};
 return w;
}

test('two refused results open a design task by itself, and its approach starts a writer: nobody is asked',async()=>{
 const w=await world();
 try{
  await w.spent();
  expect(w.roles()).toEqual(['fix','review','fix','review','design']);
  const design=await w.done('design','Handle it where the input is read. Throw the draft away.');
  expect(JSON.stringify(design)).toContain('Settle another approach');
  expect(JSON.stringify(design)).toContain('Wrong on empty input.');
  const fix=await w.done('fix','Anew.',rev(4));
  expect(JSON.stringify(fix)).toContain('## Another approach');
  expect(JSON.stringify(fix)).toContain('Throw the draft away.');
  await w.done('review',approve);
  expect(await w.h.tool(w.lead,'draft_status',{repo,number:6})).toMatchObject({revision:3,ready:true});
  expect(w.questions()).toEqual([]);
 }finally{await w.h.stop()}
});

test('a second approach that spends its rounds too sets the draft aside, once; nothing opens and nobody is asked',async()=>{
 const w=await world();
 try{
  await w.aside();
  const roles=w.roles();
  expect(roles).toEqual(['fix','review','fix','review','design','fix','review','fix','review']);
  expect(await w.h.tool(w.lead,'draft_status',{repo,number:6})).toMatchObject({revision:4,disposition:{choice:'set-aside',by:{kind:'hub'}}});
  await w.h.hub.pipeline.sweep();await w.settle();
  expect(w.roles()).toEqual(roles);
  expect(w.questions()).toEqual([]);
  expect(w.events('draft.decided')).toHaveLength(1);
  const b=await w.h.tool(w.lead,'backlog',{accounted:true});
  expect(b.entries.filter((x:any)=>x.number===6)).toEqual([]);
  expect(b.accounted.find((x:any)=>x.number===6)).toMatchObject({reason:'decided'});
 }finally{await w.h.stop()}
});

test('set aside, a change of the same code in the base gives one more round, and only once',async()=>{
 const w=await world();
 try{
  await w.aside();
  const before=w.roles().length,move=async(text:string)=>{w.gh.push(repo,'main',{'src/a.ts':text});await w.h.hub.pipeline.checkBase(w.live().id);await w.settle()};
  await move('export const a=9;\n');
  expect(w.roles().slice(before)).toEqual(['fix']);
  expect(w.events('draft.revived')).toHaveLength(1);
  expect(w.events('draft.conflict')).toHaveLength(1);
  await w.done('fix','Once more.',diff('export const a=9;','export const a=6;'));
  await w.done('review',changes);
  expect(w.live().disposition).toContain('set-aside');
  await move('export const a=10;\n');
  expect(w.events('draft.revived')).toHaveLength(1);
  expect(w.questions()).toEqual([]);
 }finally{await w.h.stop()}
});

test('a design withdrawn sets the draft aside, and an operator still gives a writer',async()=>{
 const w=await world();
 try{
  await w.spent();
  const task=w.h.db.get<{id:number}>('task',{role:'design'},{cols:['id']})!.id;
  await w.h.tool(createToken(w.h.db,'op',Date.now(),'operator'),'task_cancel',{id:String(task),reason:'no'});
  await w.settle();
  expect(w.live().disposition).toContain('set-aside');
  expect(await w.h.tool(createToken(w.h.db,'op2',Date.now(),'operator'),'item_give',{repo,number:6,role:'fix'})).toMatchObject({task:expect.any(String)});
 }finally{await w.h.stop()}
});

test('the lead extends no rounds, and a refused give asks nobody',async()=>{
 const w=await world({rounds:0});
 try{
  await give(w.h,repo,6,'fix');
  await w.done('fix','Done.',rev(2));await w.done('review',approve);
  await expect(w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'Once more.'})).rejects.toThrow('the lead extends none');
  expect(w.questions()).toEqual([]);
  expect(w.roles()).toEqual(['fix','review']);
 }finally{await w.h.stop()}
});

test('checks that fail past the rounds change the approach too, and its writer starts with nothing refused by a review',async()=>{
 const w=await world({rounds:0}),{gh,h}=w;
 try{
  await give(h,repo,6,'fix');
  await w.done('fix','Done.',rev(2));await w.done('review',approve);
  await h.tool(w.lead,'draft_publish',{repo,number:6,why:'Approved.'});await w.settle();
  const p=gh.pulls[0]!,head=gh.refs.get(`${repo} ${p.head}`)!;
  gh.items.get(repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:p.head}});
  gh.checkRuns.set(head,[{id:77,name:'test',status:'completed',conclusion:'failure',app:{slug:'github-actions'}}]);
  await h.webhook('pull_request',gh.payload('opened',repo,p.number));
  await h.webhook('check_suite',{action:'completed',installation:{id:9},repository:{id:100,full_name:repo,private:false},check_suite:{head_sha:head,conclusion:'failure',status:'completed',pull_requests:[{number:p.number}]}});
  await w.settle();
  const design=await w.done('design','The test needs the other entry point.');
  expect(JSON.stringify(design)).toContain('The checks of');
  const fix=await w.done('fix','Anew.',rev(3));
  expect(JSON.stringify(fix)).toContain('The test needs the other entry point.');
  expect(w.roles()).toEqual(['fix','review','design','fix','review']);
  expect(w.questions()).toEqual([]);
 }finally{await h.stop()}
});

test('a person\'s pull request refused at two heads gets no third review by itself; their comment asks for one',async()=>{
 const w=await world(),{gh,h}=w;
 try{
  const frank={id:9,login:'frank'},pr={number:7,title:'A change',labels:[],user:frank,pr:{head:'1'.repeat(40)}};
  gh.items.get(repo)!.push(pr);
  const entry=async()=>{h.hub.backlog.reset();const b=await h.tool(w.lead,'backlog',{accounted:true}) as any;return {entry:b.entries.find((x:any)=>x.number===7),account:b.accounted.find((x:any)=>x.number===7)}};
  const review=async()=>{
   await give(h,repo,7,'review');
   const a=await w.c.next('task.assign');
   await w.c.request('task.done',{task:a.task,attempt:a.attempt,output:changes,patch:''});
   await w.settle();
   return a;
  };
  const push=async(n:string)=>{pr.pr.head=n.repeat(40);await h.webhook('pull_request',gh.payload('synchronize',repo,7));await w.settle()};
  await h.webhook('pull_request',gh.payload('synchronize',repo,7));
  await review();
  await push('2');
  expect((await entry()).entry).toMatchObject({next_role:'review'});
  const again=await review();
  expect(again.instructions).toContain('## A repeat review');
  await push('3');
  const third=await entry();
  expect(third.entry).toBeUndefined();
  expect(third.account).toMatchObject({reason:'reviewed'});
  await h.webhook('issue_comment',{action:'created',repository:{id:100,full_name:repo,private:false},installation:{id:9},sender:frank,issue:{number:7,title:'A change',pull_request:{},labels:[],user:frank,state:'open'},comment:{id:1,user:frank,body:'Ready again.',created_at:new Date(Date.now()+1000).toISOString(),html_url:'https://github.com/x'}});
  await w.settle();
  expect((await entry()).entry).toMatchObject({next_role:'review',step:'relook'});
 }finally{await h.stop()}
});

test('what the writer\'s node ran on a clean checkout is told to the reviewer of that revision',async()=>{
 const w=await world(),{h}=w;
 try{
  await give(h,repo,6,'fix');
  const a=await w.c.next('task.assign');
  await w.c.request('task.done',{task:a.task,attempt:a.attempt,output:'Done.',patch:rev(1),checks:[{command:'bun test a',with:'pass',without:'fail'}]});
  await w.settle();
  const review=await w.done('review',approve);
  expect(review.instructions).toContain('"bun test a" passes with the change and fails without it.');
 }finally{await h.stop()}
});

test('a person\'s yes to the lead\'s question gives one round, by the lead\'s own hand',async()=>{
 const w=await world();
 try{
  await w.aside();
  const room=`#${repo}/6`,give=(approved?:number)=>w.h.tool(w.lead,'item_give',{repo,number:6,role:'fix',why:'boss agreed.',...approved?{approved}:{}});
  await expect(give()).rejects.toThrow('give it with approved');
  const q=await w.h.tool(w.lead,'ask',{who:'operators',room,text:'One more round?'}) as any;
  const answer=async(login:string,id:number)=>(await (await w.h.board(w.h.signIn(login,id))).request('room.post',{room,kind:'answer',reply_to:q.question,text:'Yes, once more.'}).catch((e:Error)=>e)) as any;
  // Somebody who decides nothing here, a message that is no answer: no round.
  const other=await answer('eve',66);
  if(other?.seq)await expect(give(other.seq)).rejects.toThrow();
  await expect(give(q.question)).rejects.toThrow('number of a person\'s answer');
  await answer('boss',7);
  const yes=w.h.db.find<{seq:number,data:string}>('event',{type:'room.message'},{order:'seq',cols:['seq','data']}).filter(e=>{const d=JSON.parse(e.data);return d.kind==='answer'&&d.from.login==='boss'}).at(-1)!.seq;
  await give(yes);
  expect(w.events('draft.granted').at(-1)).toMatchObject({by:{login:'boss',answer:yes}});
  await w.done('fix','Once more.',rev(6));await w.done('review',changes);
  await expect(give(yes)).rejects.toThrow('ask again');
 }finally{await w.h.stop()}
});
