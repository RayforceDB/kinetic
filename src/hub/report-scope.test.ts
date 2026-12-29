import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {githubApp} from './github-app';
import {fakeGitHub,startHub,type StartedHub} from './testing';
import {fixingPulls} from './fixed-elsewhere';
import {draftScope,scopeConflict,wanted} from './scope-conflict';
import {notNull} from './rdb';
import {buildPrompt} from '../node/agent-run';

// A writer's report of partial work stands for the draft's later revisions that say nothing of their scope (#309): with no
// scope given, a silent correction after SCOPE: partial is not taken for the whole fix and published as one. The report is
// no scope given: a later writer's SCOPE: fix, or a fix the lead gives after the report, makes the draft a fix again. What an
// older hub left is refused rather than published as a fix. All on the fake GitHub, by the titles, bodies and commits it has.

const repo='octo/project',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const code=diff('src/a.ts','export const a=1;','export const a=2;');
const docs=(n:number)=>diff('README.md','# Project',`# Project ${n}`);
// Each revision of the draft: the fix, then the README changed again.
const rev=(n:number)=>n===1?code:code+docs(n);
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
const closing=/\b(close[sd]?|fix(e[sd])?|resolve[sd]?):?\s+#6\b/i;
const told='## The scope reported so far';
const partial='Half of it.\nSCOPE: partial',whole='All of it.\nSCOPE: fix';
type Scope='partial'|'fix'|null;

async function world(o:{autopublish?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,default_branch:'main',files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n','test/a.test.ts':'test(1);\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 // log: each call to GitHub as it is sent. lose: the next create of a pull request reaches GitHub, its answer lost.
 const log:string[]=[];
 let lose=false;
 const fetch=(async(input:string,init:RequestInit={})=>{
  const call=`${init.method??'GET'} ${new URL(input).pathname}`;
  log.push(call);
  if(lose&&call===`POST /repos/${repo}/pulls`){lose=false;await gh.fetch(input,init);throw Error('connection reset')}
  // The list of a branch's pull requests with what GitHub says of each, past the fake's number and link.
  if(call===`GET /repos/${repo}/pulls`)return Response.json(((await (await gh.fetch(input,init)).json()) as {number:number}[]).map(p=>{const x=gh.pulls.find(y=>y.number===p.number);return x?{...p,title:x.title,body:x.body,head:{sha:gh.refs.get(`${repo} ${x.head}`)}}:p}));
  return gh.fetch(input,init);
 }) as typeof globalThis.fetch;
 const options={githubApp:githubApp({appId:1,privateKey:gh.key,fetch}),operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish??true,prStatus:{delayMs:0},publish:{delays:[]}};
 let h=await startHub(options);
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const node=h.pairNode({login:'alice',id:7});
 const connect=async()=>{const c=await h.connect(node);await c.request('ready',{agents:1,projects:'all',drafts:true,context:true});return c};
 let c=await connect();
 const w={gh,log,lead,op,get h(){return h},get c(){return c},
  lose(){lose=true},
  writes:(n=0)=>log.slice(n).filter(x=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(x)),
  // The hub stopped and started again on its database, no writer at work.
  async restart(){
   await h.stop();
   h=await startHub({...options,db:h.db});
   await h.hub.start();
   await settle(h);
   c=await connect();
  },
  give:(a:Record<string,unknown>={})=>h.tool(lead,'item_give',{repo,number:6,role:'fix',trivial:true,why:'Crash.',...a}),
  // The next writer, as its node is assigned it: the scope it was given, and whether it is told of the report.
  async writer(scope:Scope,report:number|null=null){
   const a=await c.next('task.assign');
   await settle(h);
   expect(a.role.name).toBe('fix');
   expect(h.hub.coord.task(Number(a.task))!.scope_given??null).toBe(scope);
   const prompt=buildPrompt(a);
   if(report===null)expect(prompt).not.toContain(told);
   else{
    expect(prompt).toMatch(new RegExp(`${told}\\n\\n(The final message of )?[Rr]evision ${report} of this draft`));
    expect(prompt).toContain('If your revision resolves the whole issue, end your final message with a line `SCOPE: fix`');
   }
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
  // Writer a makes the next revision and its review asks for changes: the automatic round's writer.
  async round(a:any,output:string,scope:Scope,report:number|null,patch?:string){
   const n=w.stored().length+1;
   await w.done(a,output,patch??rev(n));
   await w.review('changes');
   const b=await w.writer(scope,report);
   expect(h.hub.coord.task(Number(b.task))).toMatchObject({origin:'rule',draft_rev:n});
   return b;
  },
  // Writer a makes the last revision, which is approved (and so published, with autopublish).
  async ship(a:any,output:string,patch?:string){
   await w.done(a,output,patch??rev(w.stored().length+1));
   await w.review('approve');
  },
  async withdraw(a:any){
   await h.tool(lead,'item_withdraw',{repo,number:6,role:'fix'});
   await c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'paused'}).catch(()=>{});
   expect(h.hub.coord.task(Number(a.task))!.state).toBe('cancelled');
  },
  publish:()=>h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'}),
  revisions:()=>h.db.find<{n:number,task:number,scope:string|null}>('draft_revision',{draft:h.db.find<{id:number}>('draft',{},{order:[['id','desc']]})[0]?.id??0},{order:'n'}),
  stored:()=>w.revisions().map(r=>r.scope),
  // The scope of the task whose pull request was opened.
  published:()=>h.db.find<{scope:string|null}>('task',{pull_url:notNull},{cols:['scope']}).map(t=>t.scope),
  // No report was made a scope given: no writer has one it was not given, nor an event saying it was.
  noGrant(given:Scope=null){
   for(const t of h.db.find<{role:string,scope_given:string|null}>('task',{kind:'issue'},{cols:['role','scope_given']}).filter(t=>t.role==='fix'))expect(t.scope_given??null).toBe(given);
   if(!given)expect(events(h,'task.scope_given')).toEqual([]);
  },
  // The merge guard (scope-conflict.ts, #310), on the scope events the hub recorded and the pull request's text on GitHub,
  // holds the pull request to the scope it was published with: it does not stop its merge, nor ask for another scope.
  agreed(){
   const pull=gh.pulls[0]!,d=h.db.find<any>('draft',{},{order:[['id','desc']]})[0],s=draftScope(h.db,d)!;
   const live={title:pull.title,body:pull.body??null,head:gh.refs.get(`${repo} ${pull.head}`)??null,base:'main'};
   expect(scopeConflict(s,live)).toBeNull();
   expect([null,s.recorded] as unknown[]).toContain(wanted(s,live));
  },
  // What GitHub has: the pull request's title, description and the commits on it, which the merge guard agrees with.
  said(what:string,agree=true){
   expect(gh.pulls).toHaveLength(1);
   const {title,body}=gh.pulls[0]!,commits=[...gh.commits].map(([,x])=>x.message).filter(m=>m.includes('#6'));
   expect(title).toBe(`${what} #6: Crash on empty input`);
   expect(commits.length).toBeGreaterThan(0);
   if(what==='Fix'){
    expect(body).toContain('Fixes #6.');
    for(const m of commits)expect(m).toStartWith('Fix #6: ');
    expect(w.published()).toEqual(['fix']);
   }else{
    for(const text of [title,body,...commits])expect(text).not.toMatch(closing);
    for(const m of commits)expect(m).toStartWith(`${what} #6: `);
    expect(body).toContain('merging it leaves the issue open');
   }
   if(agree)w.agreed();
  }};
 return w;
}
type World=Awaited<ReturnType<typeof world>>;
const run=(name:string,f:(w:World)=>Promise<void>,o:Parameters<typeof world>[0]={})=>test(name,async()=>{
 const w=await world(o);
 try{await f(w)}finally{await w.h.stop()}
});

for(const rounds of [1,2])for(const restart of [false,true])
run(`code reported partial, then ${rounds} silent correction round${rounds===1?'':'s'}${restart?' across restarts':''}: published as part of the issue`,async w=>{
 await w.give();
 let a=await w.round(await w.writer(null),partial,null,1);
 for(let i=1;i<rounds;i++){
  if(restart){await w.c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'quota'});await w.restart();a=await w.writer(null,1)}
  a=await w.round(a,`Made ${i+1}.`,null,1);
 }
 if(restart){await w.c.request('task.yield',{task:a.task,attempt:a.attempt,reason:'quota'});await w.restart();a=await w.writer(null,1)}
 await w.ship(a,'Corrected.');
 expect(w.stored()).toEqual(Array(rounds+1).fill('part'));
 // Each silent revision says which report it was kept as; the first, by its own word, none.
 expect(events(w.h,'draft.revised').map(e=>e.report)).toEqual([null,...Array(rounds).fill(1)]);
 w.said('Part of');
 expect(w.published()).toEqual(['part']);
 w.noGrant();
 // It does not stand in the way of another pull request that fixes the issue (fixed-elsewhere).
 expect(fixingPulls(w.h.db,repo,6,[])).toEqual([]);
});

// outputs: the writers' final messages in turn, the last one's revision published; given: a scope the lead gives the first;
// told: the revision each later writer is told stands as reported partial, null for none.
for(const [name,given,outputs,told,stored,what] of [
 ['partial, then SCOPE: fix, then silent',null,[partial,whole,'Tidied.'],[1,null],['part','fix','fix'],'Fix'],
 ['partial, silent, then SCOPE: fix',null,[partial,'Tidied.',whole],[1,1],['part','part','fix'],'Fix'],
 ['partial, then SCOPE: fix, while the lead\'s partial is in force','partial',[partial,whole,'Tidied.'],[null,null],['part','part','part'],'Part of'],
 ['partial in Markdown, then two silent rounds',null,['Half.\n**SCOPE:** partial — the parser remains','Tidied.','Tidied again.'],[1,1],['part','part','part'],'Part of'],
] as [string,Scope,string[],(number|null)[],string[],string][])
run(`a later writer's own word: ${name}`,async w=>{
 await w.give(given?{scope:given}:{});
 let a=await w.writer(given);
 for(const [i,output] of outputs.slice(0,-1).entries())a=await w.round(a,output,given,told[i]!);
 await w.ship(a,outputs.at(-1)!);
 expect(w.stored()).toEqual(stored);
 w.said(what);
 w.noGrant(given);
});

run('a fix the lead gives after the partial report wins for the silent rounds after it',async w=>{
 await w.give();
 const a2=await w.round(await w.writer(null),partial,null,1);
 // Given to the automatic round's writer at work: its own from then on, and carried to the next round.
 expect((await w.give({scope:'fix'})).task).toBe(a2.task);
 await settle(w.h);
 const a3=await w.round(a2,'Made 2.','fix',null);
 await w.ship(a3,'Made 3.');
 expect(w.stored()).toEqual(['part','fix','fix']);
 w.said('Fix');
});

for(const [name,first,outputs] of [
 ['given to the writer that then reported partial','fix',[partial,'Made 2.','Made 3.']],
 ['only inherited by the writer that reported partial','fix',['Made 1.',partial,'Made 3.']],
] as [string,Scope,string[]][])
run(`a fix ${name}, before the report, does not turn the silent rounds into a closing fix`,async w=>{
 await w.give({scope:first});
 const report=outputs.indexOf(partial)+1;
 let a=await w.writer(first);
 for(const [i,output] of outputs.slice(0,-1).entries())a=await w.round(a,output,first,i+1>=report?report:null);
 await w.ship(a,outputs.at(-1)!);
 expect(w.stored()).toEqual(outputs.map((_,i)=>i+1<report?'fix':'part'));
 w.said('Part of');
});

for(const [name,output,stored,what] of [
 ['without a SCOPE: line, then silent code','Wrote it down.',['docs','fix'],'Fix'],
 ['reported partial, then silent code','Wrote it down.\nSCOPE: partial',['docs','part'],'Part of'],
] as [string,string,string[],string][])
run(`a documentation-only revision ${name}: ${what} the issue`,async w=>{
 await w.give();
 const a=await w.round(await w.writer(null),output,null,stored[1]==='part'?1:null,docs(1));
 await w.ship(a,'The code.',code+docs(1));
 expect(w.stored()).toEqual(stored);
 w.said(what);
});

// The lead's decision (#309): silence after a partial revision made under the only partial grant, withdrawn since, does not
// establish completion; a writer's own SCOPE: fix does. A writer given partial and withdrawn before any revision leaves nothing.
for(const [name,revised,output,what] of [
 ['made a revision, a later silent writer','made',  'Made 2.','Part of'],
 ['made a revision, a later writer says SCOPE: fix','made',whole,'Fix'],
 ['made no revision, a later silent writer','none','Made 1.','Fix'],
] as [string,'made'|'none',string,string][])
run(`the only partial grant withdrawn after its writer ${name}: ${what} the issue`,async w=>{
 const {h,op}=w;
 await h.tool(op,'project_set',{repo,autopublish:'off'});
 await w.give({scope:'partial'});
 const a1=await w.writer('partial');
 if(revised==='made'){
  await w.done(a1,'Made 1.',rev(1));
  await w.review('approve');
  await h.tool(w.lead,'task_reopen',{id:Number(a1.task)});
  await w.withdraw(await w.writer('partial'));
 }else await w.withdraw(a1);
 await w.give();
 const a2=await w.writer(null,revised==='made'?1:null);
 await w.ship(a2,output,rev(revised==='made'?2:1));
 expect(w.stored().at(-1)).toBe(what==='Fix'?'fix':'part');
 await w.publish();
 await settle(h);
 w.said(what);
 // What it was published as is what the merge guard (scope-conflict.ts) holds it to.
});

run('an earlier revision whose message an older hub lost, its scope not kept: a silent next revision does not close the issue, also after a restart',async w=>{
 const {h}=w;
 await w.give();
 const a1=await w.writer(null);
 await w.done(a1,partial,rev(1));
 await w.review('changes');
 const a2=await w.writer(null,1);
 await w.c.request('task.yield',{task:a2.task,attempt:a2.attempt,reason:'paused'});
 await w.withdraw(await w.writer(null,1));
 // Under an older hub revision 1's writer was reopened and finished again, saying otherwise, and the revision kept neither.
 h.hub.coord.reopen(Number(a1.task));
 const again=await w.c.next('task.assign');
 await w.done(again,'Again.\nSCOPE: fix');
 h.db.update('draft_revision',{n:1},{output:null,scope:null});
 await w.restart();
 await w.give();
 const a3=await w.writer(null,1);
 expect(buildPrompt(a3)).toContain('The final message of revision 1 of this draft');
 await w.ship(a3,'Made 2.');
 expect(w.stored()).toEqual([null,'part']);
 w.said('Part of',false);
 // Revision 1's task said SCOPE: fix again, with no revision: the merge guard surfaces that for a person to settle (draft_scope),
 // rather than the hub closing the issue on a word that came with no change.
 const pull=w.gh.pulls[0]!,s=draftScope(h.db,h.db.find<any>('draft',{})[0])!;
 expect(scopeConflict(s,{title:pull.title,body:pull.body??null,head:w.gh.refs.get(`${repo} ${pull.head}`)??null,base:'main'})?.reason)
  .toContain('its scope is fix now (said by task 1), and the pull request was opened as partial work: merging it could leave #6 open');
});

// Revision 2 says nothing of its scope after revision 1 reported partial; an older hub kept it as the fix, or (kept null) the
// last release, 1.11.25, which kept no scope of any revision (draft_revision.scope came with #265): its message makes it one.
const older=(h:StartedHub,kept:'fix'|null)=>{
 if(kept===null)h.db.update('draft_revision',{},{scope:null});
 else h.db.update('draft_revision',{n:2},{scope:kept});
 for(const e of h.db.find<{seq:number,data:string}>('event',{type:'draft.revised'},{order:'seq',cols:['seq','data']})){
  const {report:_,...data}=JSON.parse(e.data);
  h.db.update('event',{seq:e.seq},{data:JSON.stringify(data)});
 }
};
async function legacy(w:World,kept:'fix'|null='fix'){
 const {h,op}=w;
 await h.tool(op,'project_set',{repo,autopublish:'off'});
 await w.give();
 const a2=await w.round(await w.writer(null),partial,null,1);
 await w.ship(a2,'Corrected.');
 expect(w.stored()).toEqual(['part','part']);
 return ()=>older(h,kept);
}
const unsafe='Revision 2 would close the issue: an older hub kept it as the fix only because its message says no scope, after revision 1 (task 1) reported SCOPE: partial.';

for(const kept of ['fix',null] as const)for(const restart of [false,true])
run(`a silent revision ${kept?'an older hub kept as a fix':'the last release kept no scope of'} after a partial report is refused at first publication${restart?' and at start':''}, and a new revision goes out`,async w=>{
 const {h}=w;
 (await legacy(w,kept))();
 const n=w.log.length;
 if(restart){
  await h.tool(w.op,'project_set',{repo,autopublish:'on'});
  await w.restart();
 }else expect(await w.publish()).toMatchObject({published:false,error:expect.stringContaining(unsafe)});
 await settle(w.h);
 expect(w.writes(n)).toEqual([]);
 expect(w.gh.pulls).toEqual([]);
 const st=await w.h.tool(w.lead,'draft_status',{repo,number:6});
 expect(st.blockers).toEqual([expect.objectContaining({kind:'publish-refused',detail:expect.stringContaining('Give a writer (item_give fix) for a new revision, with SCOPE: fix if it resolves the whole issue')})]);
 // Refused again by an explicit retry: nothing is written.
 if(!restart)expect(await w.publish()).toMatchObject({published:false});
 expect(w.writes(n)).toEqual([]);
 await w.give();
 const a3=await w.writer(null,1);
 await w.ship(a3,whole);
 expect(w.stored()).toEqual(kept?['part','fix','fix']:[null,null,'fix']);
 if(!restart)await w.publish();
 await settle(w.h);
 w.said('Fix');
});

run('a silent revision an older hub kept as a fix: a new silent revision is published as part of the issue',async w=>{
 (await legacy(w))();
 expect(await w.publish()).toMatchObject({published:false});
 await w.give();
 await w.ship(await w.writer(null,1),'Made 3.');
 expect(w.stored()).toEqual(['part','fix','part']);
 await w.publish();
 w.said('Part of');
});

run('a silent revision an older hub kept as a fix, its pull request opened by an earlier try with the answer lost: recorded as it says, never opened again, and the report stops its merge',async w=>{
 const {gh,h}=w;
 const older=await legacy(w);
 // The older hub's try: it opened the pull request, as a fix, and lost the answer.
 w.lose();
 expect(await w.publish()).toMatchObject({published:false});
 expect(gh.pulls).toHaveLength(1);
 Object.assign(gh.pulls[0]!,{title:'Fix #6: Crash on empty input',body:'Fixes #6.\n\nAs the older hub wrote it.'});
 older();
 const n=w.log.length;
 await w.publish();
 await settle(h);
 expect(w.writes(n)).toEqual([]);
 expect(gh.pulls).toHaveLength(1);
 // What it says is kept, not relabeled.
 expect(w.published()).toEqual(['fix']);
 expect(h.db.get<{state:string,published_rev:number}>('draft',{})).toMatchObject({state:'published',published_rev:2});
 const st=await h.tool(w.lead,'draft_status',{repo,number:6});
 expect(st.scope_mismatch).toBeDefined();
 // A publication again writes nothing either.
 await w.publish().catch(()=>{});
 await settle(h);
 expect(w.writes(n)).toEqual([]);
 expect(gh.pulls).toHaveLength(1);
});

run('a revision this hub made after the report and a fix given since is no older hub\'s: it is published as the fix',async w=>{
 const {h,op}=w;
 await h.tool(op,'project_set',{repo,autopublish:'off'});
 await w.give();
 const a2=await w.round(await w.writer(null),partial,null,1);
 await w.give({scope:'fix'});
 await settle(h);
 await w.ship(a2,'Corrected.');
 expect(w.stored()).toEqual(['part','fix']);
 expect(events(h,'draft.revised').map(e=>e.report)).toEqual([null,null]);
 expect(await w.publish()).toMatchObject({published:true});
 w.said('Fix');
});

// The control for the last release's revisions: with no report before it, a silent revision kept with no scope is the fix.
run('revisions the last release kept no scope of, none reported partial: the silent one is published as the fix',async w=>{
 const {h,op}=w;
 await h.tool(op,'project_set',{repo,autopublish:'off'});
 await w.give();
 const a2=await w.round(await w.writer(null),'Made 1.',null,null);
 await w.ship(a2,'Corrected.');
 older(h,null);
 expect(w.stored()).toEqual([null,null]);
 expect(await w.publish()).toMatchObject({published:true});
 w.said('Fix');
});

// A documentation-only or tests-only revision made under the only partial grant, withdrawn since, is partial work as one of
// code is (the lead's decision 591181), also where its writer said SCOPE: fix, which the grant overrode: the next writer is
// told so, and its silent revision does not close the issue.
const tests=diff('test/a.test.ts','test(1);','test(2);');
for(const [what,patch,stored] of [['documentation-only',docs(1),'docs'],['tests-only',tests,'tests']] as const)
for(const output of ['Made 1.',whole])
run(`a ${what} revision made under the only partial grant, withdrawn since, ${output===whole?'saying SCOPE: fix':'silent'}: a later silent writer's revision is part of the issue`,async w=>{
 const {h,op}=w;
 await h.tool(op,'project_set',{repo,autopublish:'off'});
 await w.give({scope:'partial'});
 const a1=await w.writer('partial');
 await w.done(a1,output,patch);
 await w.review('approve');
 await h.tool(w.lead,'task_reopen',{id:Number(a1.task)});
 await w.withdraw(await w.writer('partial'));
 await w.give();
 const a2=await w.writer(null,1);
 expect(buildPrompt(a2)).toContain('Revision 1 of this draft (task 1) was made as partial work (its writer was given the scope `partial`)');
 await w.ship(a2,'The code.',code);
 expect(w.stored()).toEqual([stored,'part']);
 await w.publish();
 await settle(h);
 w.said('Part of');
});

// A context the lead gives a writer that only inherited a fix repeats that fix in task.context: it is no fix given after the
// report, so an older hub's silent revision of that writer is still refused, as this hub keeps it partial.
run('a fix only inherited, then a context-only change, after the partial report: no fix given, and the older hub\'s silent fix is refused',async w=>{
 const {h,op}=w;
 await h.tool(op,'project_set',{repo,autopublish:'off'});
 await w.give({scope:'fix'});
 const a2=await w.round(await w.writer('fix'),partial,'fix',1);
 expect((await w.give({context:[]})).task).toBe(a2.task);
 await settle(h);
 expect(events(h,'task.context').filter(e=>e.subject===String(a2.task)).at(-1)).toMatchObject({scope:'fix'});
 await w.ship(a2,'Corrected.');
 expect(w.stored()).toEqual(['part','part']);
 older(h,'fix');
 const n=w.log.length;
 expect(await w.publish()).toMatchObject({published:false,error:expect.stringContaining(unsafe)});
 expect(w.writes(n)).toEqual([]);
 expect(w.gh.pulls).toEqual([]);
});

// Once the draft's pull request is open, what it says is its own (#310): the next writer is told of the report, not that its
// pull request does not close the issue.
run('a writer continuing a published draft whose report stands is not told its pull request does not close the issue',async w=>{
 await w.give();
 const a2=await w.round(await w.writer(null),partial,null,1);
 await w.ship(a2,'Corrected.');
 w.said('Part of');
 await w.give();
 const a3=await w.writer(null,1);
 expect(buildPrompt(a3)).toContain('one that says nothing of its scope is taken as part of the issue.');
 expect(buildPrompt(a3)).not.toContain('does not close it');
});
