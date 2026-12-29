// #343: a writer proposes to retire obsolete migration lines of earlier revisions (SUPERSEDES: pin BY: its own line). The
// reviews of the revision see it, and the commit that first publishes that revision applies all of its proposals, or the
// publication is refused before anything is written to GitHub, whichever way it started.
import {createHash} from 'node:crypto';
import {expect,test} from 'bun:test';
import {buildPrompt} from '../node/agent-run';
import {checkFromHub,limits} from '../shared/bus';
import {supersedesLines} from './squash';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

const ray='RayforceDB/rayforce',user={id:42,login:'maintainer'};
const events=(h:StartedHub,type:string):any[]=>h.db.find<{seq:number,subject:string,data:string,public:number}>('event',{type},{order:'seq',cols:['seq','subject','data','public']})
 .map(e=>({seq:e.seq,subject:e.subject,public:e.public===1,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const patch=(n:number)=>diff('src/a.ts','export const a=1;','export const a=2;')+diff('README.md','# Project',`# Project${'!'.repeat(n)}`);
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
const approve='Fine.\nRAN: bun test\nVERDICT: approve',changes='Not yet.\nRAN: bun test\nVERDICT: changes';
const line=(text:string)=>`BREAKING CHANGE: ${text}`;
const digest=(text:string)=>createHash('sha256').update(line(text)).digest('hex');
const pin=(revision:number,index:number,text:string)=>`${revision}:${index}@${digest(text)}`;
const old='outside reads now read the output.',now='outside reads are unchanged.',sep='the csv option sep is now delimiter.',nul='nulls sort last.';
const good=`SUPERSEDES: ${pin(1,1,old)} BY: 1`;
const writes=(calls:string[])=>calls.filter(c=>/^(POST|PATCH|PUT|DELETE) \/repos\//.test(c));
const alice='Co-authored-by: alice <7+alice@users.noreply.github.com>',bob='Co-authored-by: bob <8+bob@users.noreply.github.com>';

// The notes a review reads as exact text in the prompt its node renders, as they would stand in the footer.
const exact=(read:string)=>[...read.split('## Migration notes this revision would publish')[1]!.split('proposes to retire')[0]!.matchAll(/^- `\d+:\d+`.*?: "(.*)"$/gm)].map(m=>line(m[1]!));

async function world(o:{autopublish?:boolean,repo?:string}={}){
 const gh=fakeGitHub(),repo=o.repo??ray,lost={next:false};
 gh.addRepo(9,{id:100,default_branch:'dev',full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 // GitHub opens the pull request, and its answer is lost.
 const fetch=(async(input:any,init?:any)=>{
  const r=await gh.fetch(input,init);
  if(!lost.next||init?.method!=='POST'||!String(input?.url??input).endsWith('/pulls'))return r;
  lost.next=false;
  throw Error('connection reset');
 }) as typeof gh.fetch;
 const start=(db?:StartedHub['db'])=>startHub({fake:{...gh,fetch},operators:['boss'],catalog:true,rules:true,autopublish:o.autopublish??true,reviewDelivery:true,prStatus:{delayMs:0},...db?{db}:{}});
 let h=await start();
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),nodes={alice:h.pairNode({login:'alice',id:7}),bob:h.pairNode({login:'bob',id:8})};
 let c:BusClient|null=null;
 const w={gh,lead,repo,lost,get h(){return h},
  // The one connected node from now on.
  async as(who:keyof typeof nodes,context=true){
   await c?.close();
   for(let i=0;i<200&&h.db.count('node',{online:1});i++)await Bun.sleep(5);
   c=await h.connect(nodes[who]);
   await c.request('ready',{agents:1,projects:'all',drafts:true,context});
  },
  async done(a:any,output:string,p=''){await c!.request('task.done',{task:a.task,attempt:a.attempt,output,patch:p});await settle(h)},
  async finish(output:string,p=''){
   const a=await c!.next('task.assign');
   await w.done(a,output,p);
   return a;
  },
  next:()=>c!.next('task.assign'),
  // Revision n: its writer's assignment and its review's.
  async revision(n:number,report:string[],verdict=approve){
   await give(h,repo,6,'fix');
   const fix=await w.finish(['Done.',...report].join('\n'),patch(n)),review=await w.finish(verdict);
   expect([fix.role.name,review.role.name]).toEqual(['fix','review']);
   for(const a of [fix,review])expect(checkFromHub['task.assign'](a)).not.toBeNull();
   return {fix:String(fix.instructions??''),review:String(review.instructions??''),task:Number(fix.task),token:review.mcp.token as string,read:buildPrompt(review)};
  },
  async restart(){await c?.close();c=null;await h.stop();h=await start(h.db);await h.hub.start();await settle(h)},
  // Every entry migration_notes has for the agent with this token, read page by page as it says, those in parts joined as it says.
  // The digest is of the entries as they were before they were parted: nothing is lost, repeated or out of order.
  async pages(token:string,seen:{pages?:number}={}){
   const out:any[]=[];
   let digest:string|undefined,parted=0;
   seen.pages=0;
   for(let from:number|null=0;from!==null;seen.pages++){
    const p:any=await h.tool(token,'migration_notes',from?{from}:{});
    expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThanOrEqual(limits.instructions);
    expect(p.digest).toBe(digest??=p.digest);
    for(const {entry,part,parts,...e} of p.entries){
     expect(parted?part:part??1).toBe(parted+1);
     if(part>1){
      expect(entry).toBe(out.length);
      for(const [k,v] of Object.entries(e))if(k!=='kind')out.at(-1)[k]=[...out.at(-1)[k]??[],...v as string[]];
     }else{out.push(e);if(part)expect(entry).toBe(out.length)}
     parted=part===parts?0:part;
    }
    expect(p.next===null||p.next>from).toBe(true);
    from=p.next;
    if(from!==null)continue;
    expect([out.length,parted]).toEqual([p.notes+p.proposals,0]);
    expect(createHash('sha256').update(JSON.stringify([out,p.refused??null])).digest('hex')).toBe(p.digest);
   }
   return out;
  },
  status:()=>h.tool(lead,'draft_status',{repo,number:6}),
  publish:()=>h.tool(lead,'draft_publish',{repo,number:6,why:'Reviewed.'}),
  // The trailers of the commit the pull request is at.
  footer:(of=gh.pulls[0]!)=>gh.commits.get(gh.refs.get(`${repo} ${of.head}`)!)!.message.split('\n\n').at(-1)!.split('\n'),
  // The pull request as GitHub gives it to a later read.
  item(p=gh.pulls[0]!){gh.items.get(repo)!.push({number:p.number,title:p.title,body:p.body,labels:[],user:{id:99,login:'kinetic[bot]',type:'Bot'},pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head,base:'dev'}})},
  corrections:()=>events(h,'draft.breaking_corrected'),
  nothing(){expect(writes(gh.calls)).toEqual([]);expect(w.corrections()).toEqual([]);expect(gh.pulls).toEqual([])},
  stop:()=>h.stop()};
 await w.as('alice');
 return w;
}

test('autopublish: the obsolete line is retired, every independent line and credit ships; the writer and the review were told; later pushes keep it retired',async()=>{
 const w=await world();
 try{
  const first=await w.revision(1,[line(old),line(sep)],changes);
  expect(first.fix).not.toContain('Migration notes');
  await w.as('bob');
  const second=await w.revision(2,[line(now),line(nul),good]);
  // The writer: the lines in force by their whole pins, and the format, with nothing of its own to guess.
  expect(second.fix).toContain(`- \`${pin(1,1,old)}\`: "${old}"`);
  expect(second.fix).toContain(`- \`${pin(1,2,sep)}\`: "${sep}"`);
  expect(second.fix).toContain('`SUPERSEDES: <revision>:<index>@<sha256> BY: <n>`');
  // The review: the proposal, that it holds, and what would ship.
  expect(second.review).toContain(`- SUPERSEDES line 1: retire \`${pin(1,1,old)}\` ("${old}") in favour of \`2:1\`: valid.`);
  expect(second.review.split('The notes that would ship')[1]!.split('proposes to retire')[0]!.split('\n').filter(l=>l.startsWith('- '))).toEqual([`- \`1:2\`: "${sep}"`,`- \`2:1\`: "${now}"`,`- \`2:2\`: "${nul}"`]);
  expect(second.review).not.toContain('is not retired');
  expect(second.review).not.toContain('migration_notes');
  // Published by the hub itself, at once, with one commit.
  expect(w.gh.pulls).toHaveLength(1);
  expect(events(w.h,'action.autopublish')).toEqual([expect.objectContaining({revision:2,published:true})]);
  expect(w.footer()).toEqual(['Fixes #6.',line(sep),line(now),line(nul),alice,bob]);
  const recorded=[expect.objectContaining({public:false,revision:2,by:{kind:'agent',login:'bob',task:second.task,revision:2},
   replaces:[{revision:1,index:1,digest:digest(old),superseded_by:{revision:2,index:1,digest:digest(now)}}]})];
  expect(w.corrections()).toEqual(recorded);
  const said=events(w.h,'room.message').filter(m=>/Migration notes corrected/.test(m.text));
  expect(said).toHaveLength(1);
  expect(said[0].text).not.toContain('outside reads');
  // The reports stay as written.
  expect(w.h.hub.coord.task(first.task)!.output).toBe(['Done.',line(old),line(sep)].join('\n'));
  expect((await w.status()).revisions[0].migration.map((l:any)=>l.corrected)).toEqual(['superseded',undefined]);
  // A proposal after the first publication: no effect, said to its review; the retired line stays out.
  w.item();
  const live=async()=>(await w.h.hub.prs.get(ray,w.gh.pulls[0]!.number,true)).blockers.filter(b=>b.kind.startsWith('squash-'));
  expect(await live()).toEqual([]);
  const commit=w.gh.commits.get(w.gh.refs.get(`${ray} ${w.gh.pulls[0]!.head}`)!)!,original=commit.message;
  for(const note of [sep,now,nul]){
   commit.message=original.replace(line(note),line('new advice.'));
   expect(await live()).toMatchObject([{kind:'squash-migration',detail:expect.stringContaining(note)}]);
  }
  commit.message=original;
  const third=await w.revision(3,[line('errors name the column.'),`SUPERSEDES: ${pin(1,2,sep)} BY: 1`,'SUPERSEDES: nonsense']);
  expect(third.fix).not.toContain('Migration notes');
  expect(third.review).toContain('have no effect');
  expect((await w.status()).published_rev).toBe(3);
  expect(w.footer()).toEqual(['Fixes #6.',line(sep),line(now),line(nul),line('errors name the column.'),alice,bob]);
  expect(w.corrections()).toEqual(recorded);
 }finally{await w.stop()}
});

test('without a proposal every line ships once; an identical line goes only when every copy is named, and the review is told of one left',async()=>{
 for(const [named,footer,left] of [
  [[],[old,sep,now],false],
  [[1],[sep,old,now],true],
  [[1,2],[sep,now],false]] as const){
  const w=await world();
  try{
   await w.revision(1,[line(old),line(sep)],changes);
   const two=await w.revision(2,[line(old)],changes);
   expect(two.review).toContain(`- \`1:1\`, \`2:1\`: "${old}"`);
   const three=await w.revision(3,[line(now),...named.map(n=>`SUPERSEDES: ${pin(n,1,old)} BY: 1`)]);
   // Two pins of the same digest, each to be named.
   expect(three.fix).toContain(`- \`${pin(1,1,old)}\`, \`${pin(2,1,old)}\`: "${old}"`);
   expect(three.review.includes(`- \`2:1\` (has the text of the retired \`1:1\` and is not retired: it still ships): "${old}"`)).toBe(left);
   expect(w.footer()).toEqual(['Fixes #6.',...footer.map(line),alice]);
   expect(w.corrections()).toHaveLength(named.length?1:0);
  }finally{await w.stop()}
 }
});

test('a proposal of a revision whose review asked for changes lapses; the next writer is told, and one stated again holds',async()=>{
 for(const again of [false,true]){
  const w=await world();
  try{
   await w.revision(1,[line(old),line(sep)],changes);
   await w.revision(2,[line(now),good],changes);
   const three=await w.revision(3,again?[line(now),good]:['Only the code.']);
   expect(three.fix).toContain(`\`${pin(1,1,old)}\``);
   expect(three.fix).toContain('Revision 2 proposed to retire 1:1 in favour of its line 1. That lapses with your revision');
   expect(w.footer()).toEqual(['Fixes #6.',...(again?[sep,now]:[old,sep,now]).map(line),alice]);
   expect(w.corrections().map(c=>c.by.revision)).toEqual(again?[3]:[]);
  }finally{await w.stop()}
 }
});

test('repeated identical proposals stay visible but retire a pin only once, in first mention order',async()=>{
 const w=await world();
 try{
  await w.revision(1,[line(old),line(sep)],changes);
  const other=`SUPERSEDES: ${pin(1,2,sep)} BY: 1`;
  const two=await w.revision(2,[line(now),other,good,other]);
  expect(two.review).toContain('SUPERSEDES line 3');
  expect(w.corrections().map(c=>c.replaces.map((p:{index:number})=>p.index))).toEqual([[2,1]]);
 }finally{await w.stop()}
});
const wrong='0'.repeat(64);
const invalid:[string,string[],string,string][]=[
 ['a malformed pin',[line(now),'SUPERSEDES: 1:1 BY: 1'],'it is not SUPERSEDES: <revision>:<index>@<sha256> BY: <index>','a new revision has to state it right'],
 ['a stale digest',[line(now),`SUPERSEDES: 1:1@${wrong} BY: 1`],`(1:1@${wrong}) does not hold: the digest of revision 1's line 1 is ${digest(old)}`,'draft_breaking replaces as of revision 2'],
 ['a line that is not there',[line(now),`SUPERSEDES: ${pin(1,3,old)} BY: 1`],'revision 1 has no migration line 3','a new revision has to state it right'],
 ['a line of its own revision',[line(now),line(nul),`SUPERSEDES: ${pin(2,2,nul)} BY: 1`],'it names a line of its own revision','draft_breaking'],
 ['no replacement',[`SUPERSEDES: ${pin(1,1,old)} BY: 1`],'its replacement is missing','draft_breaking'],
 ['an invalid replacement',[line('TBD'),good],'is not valid migration text','draft_breaking'],
 ['two replacements of one line',[line(now),line(nul),good,`SUPERSEDES: ${pin(1,1,old)} BY: 2`],'names that line twice','draft_breaking'],
 ["two digests of one line",[line(now),good,`SUPERSEDES: 1:1@${wrong} BY: 1`],"names that line twice","draft_breaking"],
 ['one that holds beside one that does not',[line(now),good,`SUPERSEDES: 1:2@${wrong} BY: 1`],'SUPERSEDES line 2 (1:2@','draft_breaking'],
];
for(const [name,report,why,how] of invalid)test(`${name} refuses the first publication, automatic, asked for and at a restart, with nothing written, recorded or retired; the status, the review and the lead are told`,async()=>{
 const w=await world();
 try{
  await w.revision(1,[line(old),line(sep)],changes);
  const two=await w.revision(2,report);
  expect(two.review).toContain('**invalid**, ');
  expect(two.review).toContain('The notes without the proposals');
  w.nothing();
  const look=async()=>{
   const st=await w.status();
   expect(st.ready).toBe(false);
   expect(st.blockers.map((b:any)=>b.kind)).toEqual(['supersession-invalid']);
   expect(st.blockers[0].detail).toContain(why);
   expect(st.blockers[0].detail).toContain(how);
   expect(st.revisions[0].migration.every((l:any)=>l.corrected===undefined)).toBe(true);
   expect(st.migration_proposals.some((p:any)=>p.state==='invalid')).toBe(true);
   expect(JSON.stringify(st)).not.toContain('outside reads');
  };
  await look();
  await expect(w.publish()).rejects.toThrow('is not ready at revision 2');
  await w.restart();
  await look();
  w.nothing();
  expect(events(w.h,'draft.publishing')).toEqual([]);
  expect(events(w.h,'draft.ready')).toEqual([]);
  const told=events(w.h,'room.message').filter(m=>m.about==='supersession-invalid');
  expect(told).toEqual([expect.objectContaining({mentions:['lead'],revision:2})]);
  expect(told[0].text).not.toContain('outside reads');
 }finally{await w.stop()}
});

test('a correction the lead records as of the proposing revision settles the line it names, and draft_publish then goes out with it',async()=>{
 const w=await world();
 try{
  await w.revision(1,[line(old),line(sep)],changes);
  await w.revision(2,[line(now),`SUPERSEDES: 1:1@${wrong} BY: 1`]);
  await w.h.tool(w.lead,'draft_breaking',{repo:ray,number:6,revision:2,why:'The pin was mistyped.',replaces:[{revision:1,index:1,digest:digest(old),superseded_by:{revision:2,index:1,digest:digest(now)}}]});
  const st=await w.status();
  expect([st.ready,st.migration_proposals[0].state]).toEqual([true,'settled']);
  await settle(w.h);
  // The correction publishes nothing by itself.
  expect(writes(w.gh.calls)).toEqual([]);
  expect(await w.publish()).toMatchObject({published:true});
  expect(w.footer()).toEqual(['Fixes #6.',line(sep),line(now),alice]);
  expect(w.corrections().map(c=>c.by.token)).toEqual(['morsel']);
 }finally{await w.stop()}
});

test('a lead\'s other correction of the line is never overwritten: a conflict refuses until the lead confirms it as of the revision',async()=>{
 const w=await world();
 try{
  await give(w.h,ray,6,'fix');
  await w.finish(['Done.',line(old),line(sep)].join('\n'),patch(1));
  const fix={repo:ray,number:6,replaces:[{revision:1,index:1,digest:digest(old)}],text:'outside reads follow the new option.',why:'Checked by hand.'};
  await w.h.tool(w.lead,'draft_breaking',{...fix,revision:1});
  await w.finish(changes);
  const two=await w.revision(2,[line(now),good]);
  expect(two.fix).toContain('corrected by the lead');
  expect(two.review).toContain('says otherwise of it, and stands');
  const st=await w.status();
  expect(st.blockers).toEqual([{kind:'supersession-invalid',detail:expect.stringContaining('confirms that correction')}]);
  await expect(w.publish()).rejects.toThrow('says otherwise');
  expect(writes(w.gh.calls)).toEqual([]);
  expect(w.corrections()).toHaveLength(1);
  // The very same correction again is news as of this revision, once.
  expect(await w.h.tool(w.lead,'draft_breaking',{...fix,revision:2})).toMatchObject({corrected:true});
  expect(await w.h.tool(w.lead,'draft_breaking',{...fix,revision:2})).toMatchObject({already:true});
  expect(await w.publish()).toMatchObject({published:true});
  expect(w.footer()).toEqual(['Fixes #6.',line(fix.text),line(sep),line(now),alice]);
  expect(w.corrections().map(c=>c.by.token)).toEqual(['morsel','morsel']);
 }finally{await w.stop()}
});

test('a proposal that would leave a line the lead retired without a successor is refused; the lead settles both',async()=>{
 const w=await world();
 try{
  await w.revision(1,[line(old)],changes);
  await w.revision(2,[line(sep)],changes);
  await w.h.tool(w.lead,'draft_breaking',{repo:ray,number:6,revision:2,why:'x',replaces:[{revision:1,index:1,digest:digest(old),superseded_by:{revision:2,index:1,digest:digest(sep)}}]});
  await w.revision(3,[line(now),`SUPERSEDES: ${pin(2,1,sep)} BY: 1`]);
  expect((await w.status()).blockers).toEqual([{kind:'supersession-invalid',detail:expect.stringContaining('retired line 1:1 in favour of it')}]);
  expect(writes(w.gh.calls)).toEqual([]);
  const by={superseded_by:{revision:3,index:1,digest:digest(now)}};
  await w.h.tool(w.lead,'draft_breaking',{repo:ray,number:6,revision:3,why:'Both.',replaces:[{revision:1,index:1,digest:digest(old),...by},{revision:2,index:1,digest:digest(sep),...by}]});
  expect(await w.publish()).toMatchObject({published:true});
  expect(w.footer()).toEqual(['Fixes #6.',line(now),alice]);
 }finally{await w.stop()}
});

test('the answer to the pull request lost: the retry, after a restart, reuses the prepared commit, and the correction is recorded once',async()=>{
 const w=await world({autopublish:false});
 try{
  await w.revision(1,[line(old),line(sep)],changes);
  await w.revision(2,[line(now),good]);
  w.gh.limits.fail={call:`POST /repos/${ray}/pulls`,status:502,times:1};
  expect(await w.publish()).toMatchObject({published:false});
  const branch=()=>[...w.gh.refs].find(([k])=>k.startsWith(`${ray} kinetic/task-`))![1],sha=branch(),before=w.gh.calls.length;
  expect(w.corrections()).toHaveLength(1);
  await w.restart();
  if(!w.gh.pulls.length)expect(await w.publish()).toMatchObject({published:true});
  expect(writes(w.gh.calls.slice(before))).toEqual([`POST /repos/${ray}/pulls`]);
  expect(branch()).toBe(sha);
  expect(w.footer()).toEqual(['Fixes #6.',line(sep),line(now),alice]);
  expect(w.corrections()).toHaveLength(1);
 }finally{await w.stop()}
});

test('a failure before the commit is prepared records nothing; one after it, with no branch, records the correction once',async()=>{
 for(const [call,recorded] of [['git/commits',0],['git/refs',1]] as const){
  const w=await world({autopublish:false});
  try{
   await w.revision(1,[line(old)],changes);
   await w.revision(2,[line(now),good]);
   w.gh.limits.fail={call:`POST /repos/${ray}/${call}`,status:502,times:1};
   expect(await w.publish()).toMatchObject({published:false});
   expect(w.corrections()).toHaveLength(recorded);
   expect(await w.publish()).toMatchObject({published:true});
   expect(w.corrections()).toHaveLength(1);
   expect(w.footer()).toEqual(['Fixes #6.',line(now),alice]);
  }finally{await w.stop()}
 }
});

test('a correction the lead records while the commit is written stops the try with nothing applied; the lead\'s stands',async()=>{
 const w=await world({autopublish:false});
 try{
  await w.revision(1,[line(old)],changes);
  await w.revision(2,[line(now),good]);
  const pause=w.gh.hold(`POST /repos/${ray}/git/commits`),first=w.publish();
  await pause.reached;
  await w.h.tool(w.lead,'draft_breaking',{repo:ray,number:6,revision:2,why:'By hand.',text:'reads take an option.',replaces:[{revision:1,index:1,digest:digest(old)}]});
  pause.release();
  expect((await first).error).toContain('corrected while');
  expect(events(w.h,'task.proposal_prepared')).toEqual([]);
  expect(w.gh.pulls).toEqual([]);
  expect(await w.publish()).toMatchObject({published:true});
  expect(w.footer()).toEqual(['Fixes #6.',line('reads take an option.'),line(now),alice]);
  expect(w.corrections().map(c=>c.by.token)).toEqual(['morsel']);
 }finally{await w.stop()}
});

// A first publication an older hub, which read no proposals, started and failed before it wrote anything: resumed by this one.
const started=(w:Awaited<ReturnType<typeof world>>,task:number)=>w.h.hub.store.write(emit=>{
 const d=w.h.hub.drafts.live(ray,6)!;
 w.h.db.update('draft',{id:d.id},{pull_task:task});
 w.h.db.update('task',{id:task},{publish_tries:1,publish_error:'GitHub answered 502'});
 emit('draft.publishing',`${ray}#6`,{repo:ray,number:6,draft:d.id,revision:2,task,why:'x',by:{},tracked:true},false);
 emit('task.publish_failed',String(task),{error:'GitHub answered 502',tries:1,failure:'transient'},false);
});
test('a publication resumed at start, or by task_republish, applies a proposal that holds and refuses one that does not, with nothing written',async()=>{
 for(const [holds,republish] of [[true,false],[false,false],[false,true]] as const){
  const w=await world({autopublish:false});
  try{
   await w.revision(1,[line(old),line(sep)],changes);
   const {task}=await w.revision(2,[line(now),holds?good:`SUPERSEDES: 1:1@${wrong} BY: 1`]);
   started(w,task);
   if(republish){
    const op=createToken(w.h.db,'ops',Date.now(),'operator');
    await w.h.tool(op,'task_republish',{task:String(task)}).catch(()=>{});
    await settle(w.h);
   }else await w.restart();
   if(holds){
    expect(w.footer()).toEqual(['Fixes #6.',line(sep),line(now),alice]);
    expect(w.corrections()).toHaveLength(1);
   }else{
    w.nothing();
    expect(w.h.hub.coord.task(task)!.publish_error).toContain('does not hold');
    expect((await w.status()).blockers.map((b:any)=>b.kind).sort()).toEqual(['publish-refused','supersession-invalid']);
    await expect(w.publish()).rejects.toThrow('does not hold');
    w.nothing();
   }
  }finally{await w.stop()}
 }
});

test('a proposal applied by a publication GitHub refused holds for that revision only: the next one ships the line again unless it says so',async()=>{
 const w=await world({autopublish:false});
 try{
  await w.revision(1,[line(old),line(sep)],changes);
  await w.revision(2,[line(now),good]);
  w.gh.limits.fail={call:`POST /repos/${ray}/pulls`,status:403,times:1};
  expect(await w.publish()).toMatchObject({published:false});
  expect(w.corrections()).toHaveLength(1);
  const three=await w.revision(3,['Only the code.']);
  expect(three.fix).toContain(`\`${pin(1,1,old)}\`: "${old}"`);
  expect(three.review).toContain(`- \`1:1\`: "${old}"`);
  expect(await w.publish()).toMatchObject({published:true,revision:3});
  expect(w.footer()).toEqual(['Fixes #6.',line(old),line(sep),line(now),alice]);
 }finally{await w.stop()}
});

test('a pull request GitHub opened for the revision before, its answer lost, keeps that revision\'s retirement; the next revision\'s proposals, sound or not, change nothing',async()=>{
 for(const proposal of [`SUPERSEDES: ${pin(1,2,sep)} BY: 1`,`SUPERSEDES: 1:2@${wrong} BY: 1`]){
  const w=await world({autopublish:false});
  try{
   await w.revision(1,[line(old),line(sep)],changes);
   await w.revision(2,[line(now),good]);
   w.lost.next=true;
   expect(await w.publish()).toMatchObject({published:false});
   expect(w.gh.pulls).toHaveLength(1);
   const pull=w.gh.pulls.pop()!;
   w.item(pull);
   await w.revision(3,[line(nul),proposal]);
   expect(await w.publish()).toMatchObject({published:true,revision:3});
   expect(w.gh.pulls).toEqual([]);
   expect(w.footer(pull)).toEqual(['Fixes #6.',line(sep),line(now),line(nul),alice]);
   expect(w.corrections().map(c=>c.by.revision)).toEqual([2]);
  }finally{await w.stop()}
 }
});

test('an agent\'s token still cannot correct, and reports from before, or of another project, that use the word change nothing',async()=>{
 const w=await world({autopublish:false});
 try{
  await w.revision(1,[line(old),'Supersedes the 10:30 build and #12.','- supersedes: PR 12'],changes);
  await give(w.h,ray,6,'fix');
  const a=await w.next();
  await expect(w.h.tool(a.mcp.token,'draft_breaking',{repo:ray,number:6,revision:1,why:'x',text:'y',replaces:[{revision:1,index:1,digest:digest(old)}]})).rejects.toThrow('Unknown tool draft_breaking');
  expect(w.corrections()).toEqual([]);
 }finally{await w.stop()}
 const other=await world({repo:'octo/project'});
 try{
  await other.revision(1,[line(old)],changes);
  const two=await other.revision(2,[line(now),'SUPERSEDES: nonsense']);
  expect(two.fix+two.review).not.toContain('Migration notes');
  expect(other.gh.pulls).toHaveLength(1);
 }finally{await other.stop()}
});

test('many long lines never keep a task from its agent: the texts shorten first, then the pins go, whole or not at all',async()=>{
 const w=await world({autopublish:false});
 try{
  const long=(n:number,i:number)=>`${n}.${i} ${'界'.repeat(490)}`;
  for(const n of [1,2,3])await w.revision(n,[1,2,3].map(i=>line(long(n,i))),changes);
  const pins=[1,2,3].flatMap(n=>[1,2,3].map(i=>pin(n,i,long(n,i))));
  // Nothing else to say: shortened, every pin whole.
  const four=await w.revision(4,[line(now),`SUPERSEDES: ${pins[0]} BY: 1`],changes);
  for(const p of pins)expect(four.fix).toContain(p);
  expect(four.fix).toContain('shortened here');
  expect(four.fix).toContain('Read the whole texts with the kinetic MCP tool `migration_notes`');
  expect(four.review).toContain(`retire \`${pins[0]!.slice(0,16)}\` in favour of \`4:1\`: valid.`);
  // A brief and a role that leave no room for it: given all the same, and the task never waits.
  for(const [prompt,has] of [[31_000,'there is no room to list them here'],[32_700,null]] as const){
   w.h.hub.coord.defineRole('fix','p'.repeat(prompt),undefined,ray);
   await w.h.tool(w.lead,'item_give',{repo:ray,number:6,role:'fix',why:'Go.',instructions:'b'.repeat(16_300)});
   const a=await w.next(),told=a.role.prompt+a.instructions;
   if(has)expect(told).toContain(has);else expect(told).not.toContain('Migration notes');
   // Nothing is out of reach: the writer reads every line there, by the pin it names.
   expect((await w.pages(a.mcp.token)).flatMap(e=>e.lines)).toEqual([...pins,pin(4,1,now)]);
   w.h.hub.coord.cancel(Number(a.task),'Next.');
   await settle(w.h);
  }
 }finally{await w.stop()}
});

test('four revisions of three long notes, the fifth retires eleven: the review reads both that ship, exactly as the commit has them, on every kind of node',async()=>{
 const note=(n:number,i:number)=>`${'界'.repeat(81)} ${n}.${i}`,all=[1,2,3,4].flatMap(n=>[1,2,3].map(i=>[n,i] as const));
 for(const context of [true,false]){
  const w=await world();
  try{
   await w.as('alice',context);
   for(const n of [1,2,3,4])await w.revision(n,[1,2,3].map(i=>line(note(n,i))),changes);
   const five=await w.revision(5,[line(note(5,1)),...all.slice(0,11).map(([n,i])=>`SUPERSEDES: ${pin(n,i,note(n,i))} BY: 1`)]);
   const shipped=w.footer().filter(l=>l.startsWith('BREAKING CHANGE:'));
   expect(shipped).toEqual([line(note(4,3)),line(note(5,1))]);
   expect(exact(five.read)).toEqual(shipped);
   // Every proposal is there too, with whether it holds.
   for(let i=1;i<=11;i++)expect(five.read).toMatch(new RegExp(`- SUPERSEDES line ${i}: retire .* in favour of \`5:1\`: valid\\.`));
  }finally{await w.stop()}
 }
});

// Three revisions of three notes of 490 CJK characters: 13 KB that all ship.
const long=(n:number,i:number)=>`${n}.${i} ${'界'.repeat(486)}`,nine=[1,2,3].flatMap(n=>[1,2,3].map(i=>[n,i] as const));
test('notes too large for the section: it stays bounded, says what is missing and has the proposals that do not hold first; the review reads every note in pages, exactly as published',async()=>{
 for(const context of [true,false]){
  const w=await world();
  try{
   await w.as('alice',context);
   for(const n of [1,2,3])await w.revision(n,[1,2,3].map(i=>line(long(n,i))),changes);
   // Eight that hold and one that does not.
   await give(w.h,ray,6,'fix');
   await w.finish(['Done.',line(now),...nine.slice(0,8).map(([n,i])=>`SUPERSEDES: ${pin(n,i,long(n,i))} BY: 1`),'SUPERSEDES: nonsense'].join('\n'),patch(4));
   const bad=await w.next(),entries=await w.pages(bad.mcp.token),section=(a:any)=>String(a.instructions).split('## Migration notes this revision would publish')[1]!.split('\n\n## A repeat review')[0]!;
   expect(section(bad).split('\n').find(l=>l.startsWith('- SUPERSEDES'))).toContain('line 9: **invalid**');
   expect(section(bad)).toContain('refuses the first publication, and none of them is applied: ask for changes.');
   expect(entries.map(e=>e.kind)).toEqual([...Array(10).fill('note'),...Array(9).fill('proposal')]);
   expect(entries.at(-1)).toMatchObject({line:9,state:'invalid',why:expect.any(String),resolve:expect.any(String)});
   expect(entries[10]).toMatchObject({line:1,state:'valid',retires:pin(1,1,long(1,1)),by:'4:1',retired_text:long(1,1)});
   w.h.hub.coord.cancel(Number(bad.task),'Next.');
   await settle(w.h);
   w.nothing();
   // One retired: eight long notes and the new one ship.
   await give(w.h,ray,6,'fix');
   await w.finish(['Done.',line(sep),`SUPERSEDES: ${pin(1,1,long(1,1))} BY: 1`].join('\n'),patch(5));
   const a=await w.next(),said=section(a);
   expect(Buffer.byteLength('## Migration notes this revision would publish'+said)).toBeLessThanOrEqual(6_000);
   expect(said).toContain('There is no room here for all of these notes whole.');
   expect(said).toContain('`migration_notes` before your verdict');
   expect(said).toContain('490 characters, not shown here');
   const read=await w.pages(a.mcp.token);
   await w.done(a,approve);
   expect(w.gh.pulls).toHaveLength(1);
   const footer=w.footer().filter(l=>l.startsWith('BREAKING CHANGE:'));
   expect(footer).toHaveLength(10);
   expect(read.filter(e=>e.kind==='note').map(e=>line(e.text))).toEqual(footer);
   // What the section has, it has exactly and in that order.
   expect(footer.filter(l=>exact(buildPrompt(a)).includes(l))).toEqual(exact(buildPrompt(a)));
   expect(exact(buildPrompt(a)).length).toBeGreaterThan(1);
  }finally{await w.stop()}
 }
});

test('one text on more lines than a page has room for: its pins, and the retired and corrected lines it refers to, come in parts, whole; what is published stays the same',async()=>{
 const move='Move field to meta.',refs=(n:number,count:number)=>Array.from({length:count},(_,i)=>`${n}:${i+1}`),pinned=(keys:string[])=>keys.map(k=>`${k}@${digest(move)}`);
 for(const count of [240,5_000]){
  const w=await world(),seen:{pages?:number}={};
  try{
   const one=await w.revision(1,Array(count).fill(line(move)),changes),lines=pinned(refs(1,count));
   // Nothing of it keeps the review or the next writer from its assignment, which points to the tool.
   expect(Buffer.byteLength(one.review)).toBeLessThanOrEqual(limits.instructions);
   if(count>240)expect(one.review).toContain('`migration_notes` before your verdict');
   await give(w.h,ray,6,'fix');
   const fix=await w.next(),told=fix.role.prompt+fix.instructions;
   if(count>240)expect(told).toContain('there is no room to list them here');else for(const p of lines)expect(told).toContain(p);
   expect(await w.pages(fix.mcp.token,seen)).toEqual([{kind:'note',lines,text:move}]);
   expect(seen.pages).toBe(Math.ceil(JSON.stringify(lines).length/15_300));
   // Another text of the largest size there is, in JSON too, and every copy but the last 200 retired (as many as a report has room for).
   const big='\u0001'.repeat(499)+'界',gone=lines.slice(0,Math.min(count-200,2_000)),stay=lines.slice(gone.length);
   await w.done(fix,['Done.',line(big),...gone.map(p=>`SUPERSEDES: ${p} BY: 1`)].join('\n'),patch(2));
   const review=await w.next(),read=await w.pages(review.mcp.token,seen);
   expect(read.slice(0,2)).toEqual([{kind:'note',lines:stay,text:move,same_text_as_retired:gone.map(p=>p.split('@')[0])},{kind:'note',lines:[pin(2,1,big)],text:big}]);
   expect(read.slice(2)).toEqual(gone.map((retires,i)=>({kind:'proposal',line:i+1,state:'valid',retires,by:'2:1',retired_text:move})));
   expect(w.corrections()).toEqual([]);
   await w.done(review,approve);
   expect(w.footer()).toEqual(['Fixes #6.',line(move),line(big),alice]);
   expect(w.corrections().map(c=>c.replaces.length)).toEqual([gone.length]);
  }finally{await w.stop()}
 }
 // Corrected ones: each line the lead replaced is still named to the writer.
 const w=await world({autopublish:false});
 try{
  await w.revision(1,Array(300).fill(line(old)),changes);
  const all=refs(1,300);
  for(let i=0;i<300;i+=10)await w.h.tool(w.lead,'draft_breaking',{repo:ray,number:6,revision:1,why:'By hand.',text:move,replaces:all.slice(i,i+10).map(k=>({revision:1,index:Number(k.slice(2)),digest:digest(old)}))});
  await give(w.h,ray,6,'fix');
  expect(await w.pages((await w.next()).mcp.token)).toEqual([{kind:'note',lines:all.map(k=>`${k}@${digest(old)}`),text:move,corrected:all}]);
 }finally{await w.stop()}
},60_000);

test('a section dropped for lack of room, a brief replaced or a correction recorded while the review runs, a later attempt: migration_notes has the notes as they are',async()=>{
 const w=await world({autopublish:false});
 try{
  await w.revision(1,[line(old),line(sep)],changes);
  w.h.hub.coord.defineRole('review','p'.repeat(32_700),undefined,ray);
  await give(w.h,ray,6,'fix');
  const fix=await w.next();
  await w.done(fix,['Done.',line(now),good].join('\n'),patch(2));
  const seen=await w.next();
  w.h.hub.coord.instruct(Number(seen.task),'b'.repeat(16_300));
  // Notes and proposal are where they were; the brief that took their room changed neither.
  const read=await w.pages(seen.mcp.token),notes=(e:any[])=>e.filter(x=>x.kind==='note').map(x=>x.text);
  expect(notes(read)).toEqual([sep,now]);
  const digestOf=async(t:string)=>(await w.h.tool(t,'migration_notes',{})).digest,before=await digestOf(seen.mcp.token);
  await w.h.tool(seen.mcp.token,'task_handoff',{to:'queue',note:'Again.'});
  const again=await w.next();
  expect([again.task,again.attempt]).toEqual([seen.task,2]);
  expect(again.instructions+again.role.prompt).not.toContain('igration notes');
  expect(await w.pages(again.mcp.token)).toEqual(read);
  await w.h.tool(w.lead,'draft_breaking',{repo:ray,number:6,revision:2,why:'By hand.',text:'reads take an option.',replaces:[{revision:1,index:1,digest:digest(old)}]});
  expect(await digestOf(again.mcp.token)).not.toBe(before);
  expect(notes(await w.pages(again.mcp.token))).toEqual(['reads take an option.',sep,now]);
  await expect(w.h.tool(again.mcp.token,'migration_notes',{from:-1})).rejects.toThrow('from is next');
  await w.done(again,approve);
  expect(await w.publish()).toMatchObject({published:true});
  expect(w.footer()).toEqual(['Fixes #6.',line('reads take an option.'),line(sep),line(now),alice]);
 }finally{await w.stop()}
});

test('on a node that renders no related work, the notes never displace the review a round is about, nor any section that must be there',async()=>{
 const w=await world({autopublish:false});
 try{
  w.h.db.insert('task',{repo:ray,number:6,role:'triage',state:'done',title:'Triage',created_at:1,ended_at:2,kind:'issue',ref:'dev',output:'Cause.\nACCEPT: every criterion stands'});
  await w.as('alice',false);
  const found=`${'It is wrong here. '.repeat(100)}\nThe last of the findings.`;
  for(const n of [1,2,3])await w.revision(n,[1,2,3].map(i=>line(long(n,i))),`${found}\nVERDICT: changes`);
  // The automatic round, then ones the lead gives, with less and less room.
  const auto=await w.next(),has=buildPrompt(auto);
  for(const said of ['> The last of the findings.','- every criterion stands',pin(3,3,long(3,3))])expect(has).toContain(said);
  w.h.hub.coord.cancel(Number(auto.task),'Next.');
  await settle(w.h);
  const review=w.h.db.find<{id:number}>('task',{repo:ray,number:6,role:'review'},{order:[['id','desc']]})[0]!.id;
  for(const [size,prompt] of [[9_500,2_000],[9_500,31_500],[13_500,31_500],[16_000,2_000]] as const){
   w.h.hub.coord.defineRole('fix','p'.repeat(prompt),undefined,ray);
   const brief='b'.repeat(size);
   await w.h.tool(w.lead,'item_give',{repo:ray,number:6,role:'fix',why:'Go.',instructions:brief,context:[{task:review}]});
   const a=await w.next(),told=buildPrompt(a);
   expect(checkFromHub['task.assign'](a)).not.toBeNull();
   expect(told).toContain(brief);
   expect(told).toContain('- every criterion stands');
   if(size<16_000)expect(told).toContain('> The last of the findings.');
   expect(told).toContain('Migration notes');
   if(prompt===2_000)expect(told).toContain(pin(3,3,long(3,3)));
   w.h.hub.coord.cancel(Number(a.task),'Next.');
   await settle(w.h);
  }
 }finally{await w.stop()}
});

test('migration_notes is for the tasks of a draft that gathers notes: nothing to read for others, or once the pull request is open',async()=>{
 const w=await world();
 try{
  await give(w.h,ray,6,'fix');
  const first=await w.next();
  await expect(w.h.tool(first.mcp.token,'migration_notes',{})).rejects.toThrow('neither reviews nor continues a draft revision');
  await expect(w.h.tool(w.lead,'migration_notes',{})).rejects.toThrow('Unknown tool');
  await w.done(first,line(old),patch(1));
  await w.finish(approve);
  w.item();
  await give(w.h,ray,6,'fix');
  expect(await w.h.tool((await w.next()).mcp.token,'migration_notes',{})).toMatchObject({notes:0,entries:[],next:null,none:expect.stringContaining('first publication is made')});
 }finally{await w.stop()}
});

test('supersedesLines: the exact form, plain or in Markdown; anything else that starts so is malformed, prose is none',()=>{
 const d='ab'.repeat(32),ok={index:1,pin:{revision:1,index:2,digest:d},by:3};
 for(const s of [`SUPERSEDES: 1:2@${d} BY: 3`,`- SUPERSEDES: 1:2@${d} BY: 3\r`,`**SUPERSEDES:** 1:2@${d} BY: 3`,`\`SUPERSEDES: 1:2@${d} BY: 3\``])expect([s,supersedesLines(s)]).toEqual([s,[ok]]);
 for(const s of [`SUPERSEDES: 1:2@${d}`,`SUPERSEDES: 1:2@${d.slice(1)} BY: 3`,`SUPERSEDES: 0:2@${d} BY: 3`,`SUPERSEDES: 1:2@${d} BY: 3.`,`1. SUPERSEDES: 1:2@${d} BY: 3`,`SUPERSEDES 1:2@${d} BY: 3`,
  `Supersedes: 1:2@${d} BY: 3`,'supersedes 1:2 by 3','SUPERSEDES: <revision>:<index>@<sha256> BY: <index>','SUPERSEDES:'])expect([s,supersedesLines(s)]).toEqual([s,[{index:1}]]);
 for(const s of ['Supersedes #12.','It says SUPERSEDES: 1:2.','SUPERSEDES lines are gone','Supersedes the 10:30 build',''])expect([s,supersedesLines(s)]).toEqual([s,[]]);
 expect(supersedesLines(`SUPERSEDES: x\nBREAKING CHANGE: y\nSUPERSEDES: 1:2@${d} BY: 3`)).toEqual([{index:1},{...ok,index:2}]);
});

test('an older hub prepared the message but failed to write the branch: a retry does not interpret proposals retroactively',async()=>{
 for(const proposal of [good,`SUPERSEDES: 1:1@${wrong} BY: 1`]){
  const w=await world({autopublish:false});
  try{
   await w.revision(1,[line(old),line(sep)],changes);
   const {task}=await w.revision(2,[line(now),proposal]);
   started(w,task);
   const attempt=w.h.hub.coord.task(task)!.attempts;
   w.h.hub.store.write(emit=>emit('task.proposal_prepared',String(task),{attempt,sha:'a'.repeat(40),tree:'b'.repeat(40)},false));
   await w.restart();
   expect(w.footer()).toEqual(['Fixes #6.',line(old),line(sep),line(now),alice]);
   expect(w.corrections()).toHaveLength(0);
  }finally{await w.stop()}
 }
});
