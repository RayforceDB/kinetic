import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';
import {draftEvidence} from './coordinator';
import {scopeAt} from './drafts';
import {buildPrompt} from '../node/agent-run';

// The scope last given to a draft's writers goes with the draft (#306): every later writer that is not given one itself,
// an automatic round's above all, is assigned it, so its revision is not taken for the whole fix and published as one.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const code=diff('src/a.ts','export const a=1;','export const a=2;');
const docs=(n:number)=>diff('README.md','# Project',`# Project ${n}`);
// Each revision of the draft: the fix, then the README changed again.
const rev=(n:number)=>n===1?code:code+docs(n);
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
const closing=/\b(close[sd]?|fix(e[sd])?|resolve[sd]?):?\s+#6\b/i;
type Scope='partial'|'fix'|null;

async function world(o:{context?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const options={fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:true,prStatus:{delayMs:0}};
 let h=await startHub(options);
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const node=h.pairNode({login:'alice',id:7});
 const connect=async()=>{const c=await h.connect(node);await c.request('ready',{agents:1,projects:'all',drafts:true,context:o.context!==false});return c};
 let c=await connect();
 const w={gh,h,lead,op,c,
  // The hub stopped and started again on its database, no writer at work.
  async restart(){
   await h.stop();
   h=w.h=await startHub({...options,db:h.db});
   await h.hub.start();
   await settle(h);
   c=w.c=await connect();
  },
  give:(a:Record<string,unknown>={})=>h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',...a}),
  // The next writer, as its node is assigned it: the scope it was sent, and kept.
  async writer(scope:Scope){
   const a=await c.next('task.assign');
   await settle(h);
   expect(a.role.name).toBe('fix');
   expect(h.hub.coord.task(Number(a.task))!.scope_given??null).toBe(scope);
   if(o.context!==false)expect(a.scope??null).toBe(scope);
   for(const s of ['partial','fix'])expect(buildPrompt(a).split(`Scope: ${s}. This task`)).toHaveLength(s===scope?2:1);
   return a;
  },
  async done(a:any,output:string,patch=''){
   await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
   await settle(h);
  },
  async review(verdict:'changes'|'approve'){
   const a=await c.next('task.assign');
   expect(a.role.name).toBe('review');
   await w.done(a,`Read.\nRAN: bun test\nVERDICT: ${verdict}`);
  },
  // The writer at work, withdrawn.
  async withdraw(a:any){
   await h.tool(lead,'item_withdraw',{repo,number:6,role:'fix'});
   await c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'paused'}).catch(()=>{});
   expect(h.hub.coord.task(Number(a.task))!.state).toBe('cancelled');
  },
  // An ended writer, reopened: assigned again with this scope.
  async reopen(a:any,scope:Scope){
   await h.tool(lead,'task_reopen',{id:Number(a.task)});
   const again=await w.writer(scope);
   expect(again.task).toBe(a.task);
   return again;
  },
  // Writer a ends with the draft as it is: no revision.
  async idle(a:any){
   const n=w.stored().length;
   await w.done(a,'Nothing to change.',rev(n));
   expect(w.stored()).toHaveLength(n);
  },
  // One that made a revision, reopened with the scope it had and withdrawn.
  async reopenAndWithdraw(a:any,scope:Scope){
   await w.withdraw(await w.reopen(a,scope));
  },
  async close(pull:{number:number,head:string},head:string){
   Object.assign(gh.items.get(repo)!.find(i=>i.number===pull.number)!,{state:'closed',pr:{head,headRef:pull.head,merged:false}});
   await h.webhook('pull_request',gh.payload('closed',repo,pull.number));
   await settle(h);
   expect(h.hub.drafts.live(repo,6)).toBeNull();
  },
  // No draft open and main moved on: a give replaces the writer at work.
  async replace(a:any,given:Record<string,unknown>,scope:Scope){
   gh.push(repo,'main',{'docs/n.md':'n\n'});
   expect((await w.give(given)).task).not.toBe(a.task);
   await c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'paused'}).catch(()=>{});
   const b=await w.writer(scope);
   expect(h.hub.coord.task(Number(a.task))!.state).toBe('superseded');
   return b;
  },
  // Writer a makes the next revision and its review asks for changes: the automatic round's writer.
  async round(a:any,scope:Scope,o:{patch?:string,output?:string}={}){
   const n=w.stored().length+1;
   await w.done(a,o.output??`Made ${n}.`,o.patch??rev(n));
   await w.review('changes');
   const b=await w.writer(scope);
   expect(h.hub.coord.task(Number(b.task))).toMatchObject({origin:'rule',draft_rev:w.stored().length});
   return b;
  },
  // Writer a makes the last revision, which is approved and so published.
  async ship(a:any,o:{patch?:string,output?:string}={}){
   const n=w.stored().length+1;
   await w.done(a,o.output??`Made ${n}.`,o.patch??rev(n));
   await w.review('approve');
  },
  // The revisions of a draft, the newest unless named, as they are kept.
  revisions:(draft=h.db.find<{id:number}>('draft',{},{order:[['id','desc']]})[0]?.id??0)=>h.db.find<{draft:number,scope:string|null}>('draft_revision',{draft},{order:'n'}),
  stored:()=>w.revisions().map(r=>r.scope),
  given:(a:any)=>events(h,'task.context').filter(e=>e.subject===String(a.task)),
  // What GitHub has: the last pull request's title, description and commits (those not there before).
  said(what:string,n=1,before=new Set<string>()){
   expect(gh.pulls).toHaveLength(n);
   const {title,body}=gh.pulls.at(-1)!,commits=[...gh.commits].filter(([sha])=>!before.has(sha)).map(([,x])=>x.message).filter(m=>m.includes('#6'));
   expect(title).toBe(`${what} #6: Crash on empty input`);
   expect(commits.length).toBeGreaterThan(0);
   if(what==='Fix')expect(body).toContain('Fixes #6.');
   else{
    for(const text of [title,body,...commits])expect(text).not.toMatch(closing);
    for(const m of commits)expect(m).toStartWith(`${what} #6: `);
   }
   return commits;
  }};
 return w;
}
const run=(name:string,f:(w:Awaited<ReturnType<typeof world>>)=>Promise<void>,o:Parameters<typeof world>[0]={})=>test(name,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
});
// The published pull request, as GitHub's webhook tells the hub of it.
async function opened({gh,h}:Awaited<ReturnType<typeof world>>){
 const pull=gh.pulls[0]!,head=()=>gh.refs.get(`${repo} ${pull.head}`)!;
 gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:head(),headRef:pull.head}});
 await h.webhook('pull_request',gh.payload('opened',repo,pull.number));
 await settle(h);
 return {pull,head};
}

for(const rounds of [1,2])for(const context of [true,false])
run(`partial work corrected in ${rounds} automatic round${rounds===1?'':'s'} is published as part of the issue${context?'':', on a node without context'}`,async w=>{
 await w.give({scope:'partial'});
 const first=await w.writer('partial');
 let a=first;
 for(let i=0;i<rounds;i++){
  a=await w.round(a,'partial');
  // Carried from the writer it was given to, not selected.
  expect(w.given(a)).toMatchObject([{scope:'partial',selected:false,scope_from:first.task}]);
  for(const k of ['by','from'])expect(w.given(a)[0]).not.toHaveProperty(k);
 }
 await w.c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'quota'});
 const retry=await w.writer('partial');
 expect(retry).toMatchObject({task:a.task,attempt:a.attempt+1});
 await w.ship(retry);
 expect(w.stored()).toEqual(Array(rounds+1).fill('part'));
 w.said('Part of');
},{context});

for(const kind of ['conflict','mixed'] as const)
run(`partial work in a ${kind} round before the first publication is published as part of the issue`,async w=>{
 const {gh,h,lead,op}=w;
 await h.tool(op,'project_set',{repo,autopublish:'off'});
 await w.give({scope:'partial'});
 const a1=await w.writer('partial');
 await w.done(a1,'Bounded.',rev(1));
 const move=async()=>{
  gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
  gh.items.get(repo)!.push({number:50,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:'other',merged:true}});
  await h.webhook('pull_request',gh.payload('closed',repo,50));
  await settle(h);
 };
 if(kind==='mixed'){await move();await w.review('changes')}
 else{await w.review('approve');await move()}
 const a2=await w.writer('partial');
 expect(buildPrompt(a2).includes('## Changes the reviews asked for')).toBe(kind==='mixed');
 expect(buildPrompt(a2)).toContain('## Bring the draft up to its base');
 expect(w.given(a2)).toMatchObject([{scope:'partial',selected:false}]);
 await w.ship(a2,{patch:diff('src/a.ts','export const a=3;','export const a=4;')});
 expect(w.stored()).toEqual(['part','part']);
 await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'});
 w.said('Part of');
});

run('failed checks, a person\'s review and a conflict on a published partial pull request: each round is partial, and so is all it says',async w=>{
 const {gh,h,op}=w;
 await h.tool(op,'rule_define',{name:'people',on:'pull_request.reviewed',roles:[{role:'fix'}]});
 await w.give({scope:'partial'});
 await w.ship(await w.writer('partial'));
 expect(w.said('Part of')).toHaveLength(1);
 const {pull,head}=await opened(w),was={title:pull.title,body:pull.body},told=(a:any)=>h.hub.coord.task(Number(a.task))!.instructions;
 // Failed checks.
 gh.checkRuns.set(head(),[{id:77,name:'test',status:'completed',conclusion:'failure',app:{slug:'github-actions'},output:{title:'1 failing',summary:'a.test.ts'}}]);
 await h.webhook('check_suite',gh.payload('completed',repo,pull.number,{check_suite:{head_sha:head(),conclusion:'failure',app:{slug:'github-actions'},head_branch:pull.head,pull_requests:[{number:pull.number,base:{repo:{full_name:repo}}}]}}));
 await settle(h);
 const a2=await w.writer('partial');
 expect(told(a2)).toContain('## Failing checks on the pull request');
 await w.ship(a2,{output:'Off by one.\nADDRESSED C1: fixed'});
 await h.webhook('pull_request',gh.payload('synchronize',repo,pull.number));
 // A person's review.
 const review={id:5,user:{login:'carol',type:'User'},body:'Please cover negatives as well.',commit_id:head()};
 gh.reviews.set(`${repo}#${pull.number}`,[{...review,state:'CHANGES_REQUESTED',submitted_at:'2026-12-02T00:00:00Z',html_url:`https://github.com/${repo}/pull/${pull.number}#pullrequestreview-5`}]);
 await h.webhook('pull_request_review',gh.payload('submitted',repo,pull.number,{review:{...review,state:'changes_requested'}}));
 await settle(h);
 const a3=await w.writer('partial');
 expect(told(a3)).toContain('review by carol');
 await w.ship(a3,{output:'Covered.\nADDRESSED R1: covered'});
 // Its base moved on.
 gh.push(repo,'main',{'src/a.ts':'export const a=3;\n'});
 h.hub.store.write(emit=>{emit('pr.status',`${repo}#${pull.number}`,{repo,number:pull.number,kinetic:true,ready_to_merge:false,blockers:[{kind:'conflicts'}],added:['conflicts'],removed:[]},false)});
 await settle(h);
 const a4=await w.writer('partial');
 expect(told(a4)).toContain('## Bring the draft up to its base');
 for(const a of [a2,a3,a4])expect(w.given(a)).toMatchObject([{scope:'partial',selected:false}]);
 expect(w.stored()).toEqual(['part','part','part']);
 expect(w.said('Part of')).toHaveLength(3);
 expect({title:pull.title,body:pull.body}).toEqual(was);
});

// first: given to the first writer; told: to the automatic round's writer at work. Then what later rounds carry.
for(const [name,first,told,scope] of [
 ['partial, then fix',{scope:'partial'},{scope:'fix'},'fix'],
 ['fix, then partial',{scope:'fix'},{scope:'partial'},'partial'],
 ['none, then partial',{},{scope:'partial'},'partial'],
 ['none, then fix',{},{scope:'fix'},'fix'],
 ['partial, then only instructions',{scope:'partial'},{instructions:'Another brief.'},'partial'],
 ['partial, then only an empty context',{scope:'partial'},{context:[]},'partial'],
 ['fix, then nothing',{scope:'fix'},{},'fix'],
 ['none at all',{},{},null],
] as [string,Record<string,unknown>,Record<string,unknown>,Scope][])for(const how of ['at work','given by hand'] as const)
run(`the scope last given is what later rounds carry, to a writer ${how}: ${name}`,async w=>{
 const {h,op}=w,was=(first.scope??null) as Scope;
 await w.give(first);
 const a1=await w.writer(was);
 let a2:any;
 if(how==='at work'){
  a2=await w.round(a1,was);
  expect((await w.give(told)).task).toBe(a2.task);
  await settle(h);
 }else{
  await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
  await w.done(a1,'Made 1.',rev(1));
  await w.review('changes');
  await w.give(told);
  a2=await w.writer(scope);
  expect(h.hub.coord.task(Number(a2.task))).toMatchObject({origin:'lead'});
  await h.tool(op,'project_set',{repo,rules:{'draft-changes':'on'}});
 }
 expect(h.hub.coord.task(Number(a2.task))!.scope_given??null).toBe(scope);
 const a3=await w.round(a2,scope),a4=await w.round(a3,scope);
 await w.ship(a4);
 const key=(s:Scope)=>s==='partial'?'part':'fix';
 expect(w.stored()).toEqual([key(was),...Array(3).fill(key(scope))]);
 w.said(scope==='partial'?'Part of':'Fix');
});

run('a writer an older hub opened without the scope is passed over: the one given before it is carried',async w=>{
 await w.give({scope:'partial'});
 const a2=await w.round(await w.writer('partial'),'partial');
 // As the older hub left it: no scope, and no task.context event of a round with none.
 w.h.db.update('task',{id:Number(a2.task)},{scope_given:null});
 for(const e of w.given(a2))w.h.db.delete('event',{seq:e.seq});
 const a3=await w.round(a2,'partial');
 // Its silent revision is not taken for the whole fix either: revision 1 was partial work (#309).
 expect(w.stored()).toEqual(['part','part']);
 await w.ship(a3);
 expect(w.stored()).toEqual(['part','part','part']);
 w.said('Part of');
});

// Making a revision keeps the work and its record, not the scope for a later writer once its writer is withdrawn.
for(const [name,given,scope] of [
 ['no scope',{},'partial'],
 ['a fresh fix',{scope:'fix'},'fix'],
] as [string,Record<string,unknown>,Scope][])for(const restart of [false,true])
run(`partial published, the fix of a writer that made revision 2 withdrawn, the pull request closed: a replacement given ${name}${restart?', across restarts':''}`,async w=>{
 const {gh,op}=w,restarted=async()=>{if(restart)await w.restart()};
 await w.give({scope:'partial'});
 await w.ship(await w.writer('partial'));
 w.said('Part of');
 const {pull,head}=await opened(w),was={title:pull.title,body:pull.body};
 await w.h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
 await w.give({scope:'fix'});
 const a2=await w.writer('fix');
 await w.done(a2,'Made 2.',rev(2));
 await w.review('changes');
 const kept=w.revisions();
 expect(kept.map(r=>r.scope)).toEqual(['part','fix']);
 await w.reopenAndWithdraw(a2,'fix');
 await restarted();
 await w.give();
 const a3=await w.writer('partial');
 // The pull request closes while writer 3 works.
 await w.close(pull,head());
 const before=new Set(gh.commits.keys());
 let a4=await w.replace(a3,given,scope);
 if(restart){
  await w.c.request('task.yield',{task:a4.task,attempt:a4.attempt,reason:'quota'});
  await w.c.close();
  await w.restart();
  a4=await w.writer(scope);
 }
 await w.done(a4,'The rest.',code);
 await w.review('approve');
 expect(w.stored()).toEqual([scope==='partial'?'part':'fix']);
 w.said(scope==='partial'?'Part of':'Fix',2,before);
 // The first draft's record and its pull request are as they were.
 expect(w.revisions(kept[0]!.draft)).toEqual(kept);
 expect({title:gh.pulls[0]!.title,body:gh.pulls[0]!.body}).toEqual(was);
});

// A round's writer that carried a fix did not give it: the scope is traced to the writer it was given to. told: to the
// last of the rounds' writers, at work.
for(const [name,rounds,told,scope] of [
 ['one round carried',1,null,'partial'],
 ['two rounds carried',2,null,'partial'],
 ['a round carried, its context given since',1,{context:[]},'partial'],
 ['a round carried, its instructions and context given twice since',1,{instructions:'Another brief.',context:[],then:{instructions:'Another brief.',context:[]}},'partial'],
 ['a round was given itself as well',1,{scope:'fix'},'fix'],
 ['a round was given itself as well, its context since',1,{scope:'fix',then:{context:[]}},'fix'],
] as [string,number,Record<string,unknown>|null,Scope][])
run(`a fix withdrawn that ${name}: the next writer has ${scope}, also after a restart`,async w=>{
 const {op}=w,rule=(to:string)=>w.h.tool(op,'project_set',{repo,rules:{'draft-changes':to}});
 await rule('off');
 await w.give({scope:'partial'});
 await w.done(await w.writer('partial'),'Made 1.',rev(1));
 await w.review('changes');
 await rule('on');
 await w.give({scope:'fix'});
 const a2=await w.writer('fix');
 let a=a2;
 for(let i=0;i<rounds;i++){
  a=await w.round(a,'fix');
  expect(w.given(a)).toMatchObject([{scope:'fix',scope_from:a2.task}]);
 }
 if(told){
  const {then,...first}=told;
  for(const x of [first,then])if(x)expect((await w.give(x as Record<string,unknown>)).task).toBe(a.task);
  await settle(w.h);
 }
 await rule('off');
 await w.done(a,'Made the last.',rev(rounds+2));
 await w.review('changes');
 const kept=w.revisions();
 await w.reopenAndWithdraw(a2,'fix');
 await w.restart();
 await w.give();
 await w.ship(await w.writer(scope));
 expect(w.revisions().slice(0,-1)).toEqual(kept);
 expect(w.stored()).toEqual(['part',...Array(rounds+1).fill('fix'),scope==='partial'?'part':'fix']);
 w.said(scope==='partial'?'Part of':'Fix');
});

run('a fix withdrawn that a round carried, given again to it with what is refused: no grant is left of it, also after a restart',async w=>{
 const {op}=w,rule=(to:string)=>w.h.tool(op,'project_set',{repo,rules:{'draft-changes':to}});
 const long=Array.from({length:10},(_,i)=>({note:'n'.repeat(500),task:w.h.db.insert('task',{repo,number:7,role:'triage',state:'done',title:`Report ${i}`,created_at:1,kind:'issue',ref:'main',output:'x'.repeat(4000)}).id}));
 await rule('off');
 await w.give({scope:'partial'});
 await w.done(await w.writer('partial'),'Made 1.',rev(1));
 await w.review('changes');
 await rule('on');
 await w.give({scope:'fix'});
 const a2=await w.writer('fix'),a3=await w.round(a2,'fix'),was=w.given(a3);
 for(const [given,why] of [
  [{instructions:'x'.repeat(16*1024)},'the note to it would be'],
  [{instructions:'x'.repeat(16*1024+1)},'instructions are'],
  [{context:long},'the note to it would be'],
  [{context:[{task:9999}]},'9999'],
 ] as const){
  await expect(w.give({scope:'fix',...given})).rejects.toThrow(why);
  expect(events(w.h,'task.scope_given')).toEqual([]);
  expect(w.given(a3)).toEqual(was);
 }
 await rule('off');
 await w.done(a3,'Made 3.',rev(3));
 await w.review('changes');
 await w.reopenAndWithdraw(a2,'fix');
 await w.restart();
 await w.give();
 await w.ship(await w.writer('partial'));
 expect(w.stored()).toEqual(['part','fix','fix','part']);
 w.said('Part of');
});

// The replacement of a running writer began another draft with the fix it kept: withdrawn since, what was given before it
// on the first draft counts. An older hub did not record where a replacement's scope came from: it is taken as its own.
for(const older of [false,true])
run(`a fix withdrawn that a replacement took to another draft${older?', opened by an older hub: it stands':': the next writer there has the partial given before it'}`,async w=>{
 const {gh,h,op}=w;
 await w.give({scope:'partial'});
 await w.ship(await w.writer('partial'));
 const {pull,head}=await opened(w);
 await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
 await w.give({scope:'fix'});
 const a2=await w.writer('fix');
 await w.done(a2,'Made 2.',rev(2));
 await w.review('changes');
 await w.give();
 const a3=await w.writer('fix');
 await w.close(pull,head());
 const a4=await w.replace(a3,{},'fix');
 expect(w.given(a4)).toMatchObject([{scope:'fix',from:a3.task,scope_from:a2.task}]);
 if(older){
  const {seq,data}=h.db.find<{seq:number,data:string}>('event',{type:'task.context',subject:String(a4.task)})[0]!,{scope_from,...rest}=JSON.parse(data);
  h.db.update('event',{seq},{data:JSON.stringify(rest)});
 }
 await w.done(a4,'Made 1.',rev(1));
 await w.review('changes');
 await w.reopenAndWithdraw(a2,'fix');
 const before=new Set(gh.commits.keys());
 await w.give();
 await w.ship(await w.writer(older?'fix':'partial'),{patch:rev(2)});
 expect(w.stored()).toEqual(['fix',older?'fix':'part']);
 w.said(older?'Fix':'Part of',2,before);
});

// The order scopes were given in counts, not that of the writers: writer 2 is given one, writer 3 has it too or is given one
// itself, then writer 2 is reopened. again: what it is given then; undefined: nothing, and reopening alone gives nothing.
const other=(s:Scope)=>s==='fix'?'partial':'fix';
for(const older of ['fix','partial'] as const)for(const [name,third,again,scope] of [
 ['carried by a writer since',undefined,other(older),other(older)],
 ['carried by a writer withdrawn since','withdrawn',other(older),other(older)],
 ['given to a third writer as well',older,other(older),other(older)],
 ['the other given to a third writer, then the same again',other(older),older,older],
 ['the other given to a third writer, then only reopened',other(older),undefined,other(older)],
] as [string,Scope|'withdrawn'|undefined,Scope|undefined,'partial'|'fix'][])
run(`${older} ${name}${again?`, the writer it was given to reopened and given ${again}`:''}: the next writer has ${scope}`,async w=>{
 const {op}=w,rule=(to:string)=>w.h.tool(op,'project_set',{repo,rules:{'draft-changes':to}}),key=(s:unknown)=>s==='partial'?'part':'fix';
 await rule('off');
 await w.give({scope:other(older)});
 await w.done(await w.writer(other(older)),'Made 1.',rev(1));
 await w.review('changes');
 await w.give({scope:older});
 const a2=await w.writer(older);
 await w.idle(a2);
 const own=third==='partial'||third==='fix'?third:null;
 await w.give(own?{scope:own}:{});
 const a3=await w.writer(own??older);
 if(third==='withdrawn')await w.withdraw(a3);else await w.idle(a3);
 const b2=await w.reopen(a2,older);
 expect(events(w.h,'task.scope_given')).toEqual([]);
 if(again){
  expect((await w.give({scope:again})).task).toBe(a2.task);
  expect(events(w.h,'task.scope_given')).toMatchObject([{subject:a2.task,scope:again}]);
 }
 await settle(w.h);
 await w.done(b2,'Made 2.',rev(2));
 await w.review('changes');
 await w.restart();
 await w.give();
 const a4=await w.writer(scope);
 expect(w.given(a4)).toMatchObject([{scope,scope_from:again?a2.task:a3.task}]);
 await w.ship(a4);
 expect(w.stored()).toEqual([key(other(older)),key(again??older),key(scope)]);
 w.said(scope==='partial'?'Part of':'Fix');
});

// A reopened writer that only carried its scope is assigned what a new one would be. given: to writer 1; then: what became of
// writer 2, which was given the fix that writer 3 carries.
// from: the writer its scope is from then, where its record changes.
for(const [name,given,then,scope,from] of [
 ['withdrawn','partial','withdrawn','partial',1],
 ['withdrawn, with none given before it',null,'withdrawn',null,0],
 ['given partial since','partial','partial','partial',2],
 ['as it was','partial',null,'fix',null],
 ['withdrawn, and given to the carrier itself too','partial','own','fix',null],
] as [string,Scope,'withdrawn'|'partial'|'own'|null,Scope,0|1|2|null][])
run(`a writer that carried a fix reopened after a restart, the writer it was given to ${name}: it has ${scope}`,async w=>{
 const {op}=w,rule=(to:string)=>w.h.tool(op,'project_set',{repo,rules:{'draft-changes':to}});
 await rule('off');
 await w.give(given?{scope:given}:{});
 const a1=await w.writer(given);
 await w.done(a1,'Made 1.',rev(1));
 await w.review('changes');
 await w.give({scope:'fix'});
 const a2=await w.writer('fix');
 await w.idle(a2);
 await w.give();
 const a3=await w.writer('fix');
 if(then==='own')expect((await w.give({scope:'fix'})).task).toBe(a3.task);
 await settle(w.h);
 await w.idle(a3);
 if(then==='partial'){
  const b2=await w.reopen(a2,'fix');
  await w.give({scope:'partial'});
  await settle(w.h);
  await w.idle(b2);
 }else if(then)await w.reopenAndWithdraw(a2,'fix');
 const kept=w.revisions(),grants=events(w.h,'task.scope_given'),was=w.given(a3);
 await w.restart();
 const b3=await w.reopen(a3,scope),said=w.given(a3).slice(was.length);
 // Said once, before it is open again, as carried: nothing is given, and no evidence selected.
 if(from===null)expect(said).toEqual([]);
 else{
  expect(said).toMatchObject([{context:[],selected:false,reopened:true,...from?{scope,scope_from:(from===1?a1:a2).task}:{}}]);
  if(!from)for(const k of ['scope','scope_from'])expect(said[0]).not.toHaveProperty(k);
  expect(said[0]!.seq).toBeLessThan(events(w.h,'task.reopened').findLast(e=>e.subject===a3.task)!.seq);
 }
 // Given context alone, it has the scope it had, and still no grant.
 expect((await w.give({context:[]})).task).toBe(a3.task);
 await settle(w.h);
 expect(w.given(a3).at(-1)!.scope).toBe(scope??undefined);
 expect(events(w.h,'task.scope_given')).toEqual(grants);
 expect(w.revisions()).toEqual(kept);
 await w.ship(b3);
 expect(w.revisions().slice(0,-1)).toEqual(kept);
 expect(w.stored()).toEqual([given?'part':'fix',scope==='partial'?'part':'fix']);
 w.said(scope==='partial'?'Part of':'Fix');
});

run('a carrier reopened again after its source was: it has the fix again, and the revision it made with it stays one',async w=>{
 const {op}=w;
 await w.h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
 await w.give({scope:'partial'});
 await w.done(await w.writer('partial'),'Made 1.',rev(1));
 await w.review('changes');
 await w.give({scope:'fix'});
 const a2=await w.writer('fix');
 await w.idle(a2);
 await w.give();
 const a3=await w.writer('fix');
 await w.done(a3,'Made 2.',rev(2));
 await w.review('changes');
 // As an older hub kept it: its scope is read from the record.
 w.h.db.update('draft_revision',{n:2},{scope:null});
 const said=()=>{const d=w.h.hub.drafts.live(repo,6)!;return scopeAt(w.h.db,w.h.db.get<any>('draft_revision',{draft:d.id,n:2})!)};
 expect(said()).toEqual({partial:false});
 await w.reopenAndWithdraw(a2,'fix');
 await w.idle(await w.reopen(a3,'partial'));
 expect(said()).toEqual({partial:false});
 // Reopened, a withdrawn writer has its own scope again, and so have those that carry it.
 await w.idle(await w.reopen(a2,'fix'));
 await w.idle(await w.reopen(a3,'fix'));
 expect(w.given(a3).map(e=>[e.scope,e.scope_from===a2.task])).toEqual([['fix',true],['partial',false],['fix',true]]);
});

run('a writer that was given no scope, reopened after another was given partial: it has that one',async w=>{
 await w.h.tool(w.op,'project_set',{repo,rules:{'draft-changes':'off'}});
 await w.give();
 await w.done(await w.writer(null),'Made 1.',rev(1));
 await w.review('changes');
 await w.give();
 const a2=await w.writer(null);
 await w.idle(a2);
 await w.give({scope:'partial'});
 await w.idle(await w.writer('partial'));
 await w.ship(await w.reopen(a2,'partial'));
 expect(w.stored()).toEqual(['fix','part']);
 w.said('Part of');
});

run('a scope an older hub gave a reopened writer at work counts from then, and reopening hides nothing of what it left unclear',async w=>{
 const {h,op}=w,forget=(type:string,a:any)=>h.db.delete('event',{type,subject:String(a.task)});
 await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
 await w.give({context:[{item:`${repo}#6`}]});
 await w.done(await w.writer(null),'Made 1.',rev(1));
 await w.review('changes');
 await w.give({scope:'fix'});
 const a2=await w.writer('fix');
 await w.idle(a2);
 await w.give({scope:'fix'});
 await w.idle(await w.writer('fix'));
 const b2=await w.reopen(a2,'fix');
 await w.give({scope:'partial'});
 forget('task.scope_given',a2);
 await settle(h);
 await w.idle(b2);
 await w.give();
 const a4=await w.writer('partial');
 await w.idle(a4);
 // Its opening left no record of its context.
 forget('task.context',a4);
 h.db.update('task',{id:Number(a4.task)},{scope_given:null});
 const draft=h.hub.drafts.live(repo,6)!.id,before=draftEvidence(h.db,draft);
 expect(before.unclear).toEqual([Number(a4.task)]);
 await w.reopen(a4,'partial');
 expect(draftEvidence(h.db,draft)).toEqual(before);
});

run('a give that replaces a writer at work gives its scope to the new one only',async w=>{
 await w.give({scope:'partial'});
 const a2=await w.replace(await w.writer('partial'),{scope:'fix'},'fix');
 expect(events(w.h,'task.scope_given')).toEqual([]);
 expect(w.given(a2)).toMatchObject([{scope:'fix'}]);
 expect(w.given(a2)[0]).not.toHaveProperty('scope_from');
});

// The writer the fix was given to was replaced, not withdrawn: its fix went on to the one that kept it, and stands.
// A replacement given one itself is linked to nothing before it.
for(const own of [false,true])
run(`a writer given fix is replaced on another draft, and the replacement, ${own?'given fix itself, is withdrawn: none is left':'which kept it, is withdrawn: the fix stands'}`,async w=>{
 const {gh,h,op}=w;
 await w.give({scope:'partial'});
 await w.ship(await w.writer('partial'));
 const {pull,head}=await opened(w);
 await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
 await w.give({scope:'fix'});
 const a2=await w.writer('fix');
 await w.close(pull,head());
 const a3=await w.replace(a2,own?{scope:'fix'}:{},'fix');
 expect(w.given(a3).map(e=>e.scope_from)).toEqual([own?undefined:a2.task]);
 await w.done(a3,'Made 1.',rev(1));
 await w.review('changes');
 await w.reopenAndWithdraw(a3,'fix');
 await w.restart();
 const before=new Set(gh.commits.keys());
 await w.give();
 const a4=await w.writer(own?null:'fix');
 expect(w.given(a4).map(e=>e.scope_from)).toEqual([own?undefined:a2.task]);
 await w.ship(a4,{patch:rev(2)});
 expect(w.stored()).toEqual(['fix','fix']);
 w.said('Fix',2,before);
});

run('writers withdrawn, without a revision or reopened after one, do not count; the one given before them does',async w=>{
 const {h,op}=w;
 await h.tool(op,'project_set',{repo,rules:{'draft-changes':'off'}});
 await w.give({scope:'partial'});
 await w.done(await w.writer('partial'),'Made 1.',rev(1));
 await w.review('changes');
 await w.give({scope:'fix'});
 await w.withdraw(await w.writer('fix'));
 await w.give({scope:'fix'});
 const a3=await w.writer('fix');
 await w.done(a3,'Made 2.',rev(2));
 await w.review('changes');
 await w.reopenAndWithdraw(a3,'fix');
 await w.give();
 await w.ship(await w.writer('partial'));
 expect(w.stored()).toEqual(['part','fix','part']);
 w.said('Part of');
});

run('the only scope given withdrawn after its revision: the next writer has none, and the revision stays part of the issue',async w=>{
 const {h,lead,op}=w;
 await h.tool(op,'project_set',{repo,autopublish:'off'});
 await w.give({scope:'partial'});
 const a1=await w.writer('partial');
 await w.done(a1,'Made 1.',rev(1));
 await w.review('approve');
 const kept=w.revisions();
 await w.reopenAndWithdraw(a1,'partial');
 await w.give();
 const a2=await w.writer(null);
 expect(w.given(a2)[0]).not.toHaveProperty('scope');
 await w.withdraw(a2);
 expect(w.revisions()).toEqual(kept);
 expect(w.stored()).toEqual(['part']);
 await h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'});
 await settle(h);
 w.said('Part of');
});

for(const [name,scope,o,stored,what] of [
 ['given fix, documentation only',{scope:'fix'},{patch:docs(2)},'fix','Fix'],
 ['given nothing, documentation only',{},{patch:docs(2)},'docs','Docs for'],
 ['given partial, documentation only',{scope:'partial'},{patch:docs(2)},'docs','Docs for'],
 ['given partial, code reported as the fix',{scope:'partial'},{output:'All.\nSCOPE: fix'},'part','Part of'],
 ['given fix, code reported as partial',{scope:'fix'},{output:'Half.\nSCOPE: partial'},'part','Part of'],
] as [string,{scope?:'partial'|'fix'},{patch?:string,output?:string},string,string][])
run(`an automatic round's revision, the draft ${name}: ${what} the issue`,async w=>{
 await w.give(scope);
 const a=await w.round(await w.writer(scope.scope??null),scope.scope??null,{patch:docs(1)});
 await w.ship(a,o);
 expect(w.stored().at(-1)).toBe(stored);
 w.said(what);
});

run('a report of partial work is not a scope given: the next round has none',async w=>{
 await w.give();
 const a=await w.round(await w.writer(null),null,{output:'Half.\nSCOPE: partial'});
 expect(w.stored()).toEqual(['part']);
 expect(w.given(a)[0]).not.toHaveProperty('scope');
});

run('another draft, of the same issue or another, has nothing of it',async w=>{
 const {gh,h,lead}=w;
 await w.give({scope:'partial'});
 const a=await w.round(await w.writer('partial'),'partial');
 await w.done(a,'Made 2.',rev(2));
 await w.review('approve');
 w.said('Part of');
 for(const action of ['closed','reopened'] as const){
  gh.items.get(repo)![0]!.state=action==='closed'?'closed':'open';
  await h.webhook('issues',gh.payload(action,repo,6,{sender:user}));
  await settle(h);
 }
 expect(h.hub.drafts.live(repo,6)).toBeNull();
 await w.give();
 const b=await w.round(await w.writer(null),null);
 expect(w.stored()).toEqual(['fix']);
 await h.tool(lead,'item_withdraw',{repo,number:6,role:'fix'});
 await w.c.request('task.yield',{task:b.task,attempt:b.attempt,reason:'paused'}).catch(()=>{});
 gh.items.get(repo)!.push({number:8,title:'Another crash',labels:[],user});
 await h.tool(lead,'item_give',{repo,number:8,role:'fix',trivial:true,why:'Crash.'});
 await w.round(await w.writer(null),null);
 expect(w.stored()).toEqual(['fix']);
});
