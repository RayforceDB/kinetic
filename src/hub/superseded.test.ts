import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';
import {itemRoom} from './rooms';

// A draft's pull request superseded by a drawn edge (#351; HUB.md, The pipeline): no automatic conflict round on it from a
// base push, auto-fill or the start sweep, whatever became of the replacement, until the edge is unlinked. A hold alone
// (pr_hold) keeps its rounds; a fix the lead gives by hand opens; nothing is closed or released.

const second='octo/second';
const repo='octo/project',user={id:42,login:'maintainer'},bot={id:99,login:'kinetic[bot]'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']}).map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const settle=async(h:StartedHub)=>{for(let i=0;i<6;i++){await h.hub.publish.idle();await h.hub.pipeline.idle();await h.hub.pullRounds.idle();await h.hub.prs.idle();await Bun.sleep(10)}};
async function finish(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await settle(h);
}
const fixes=(h:StartedHub)=>h.db.find<{id:number,ref:string,state:string}>('task',{repo,number:6,role:'fix'},{order:'id',cols:['id','ref','state']});
const fixOn=(h:StartedHub)=>h.hub.coord.liveTasks(repo,6).find(t=>t.role==='fix');
const notices=(h:StartedHub)=>events(h,'room.message').filter(m=>m.subject===itemRoom(repo,6)&&m.about==='superseded-closed');
const R=80;

// A published draft of #6 (its pull request open on GitHub) and a replacement pull request #80 in the given state.
async function world(o:{hub?:Parameters<typeof startHub>[0],cross?:boolean,replacement?:'open'|'closed'|'merged'}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 if(o.cross)gh.addRepo(9,{id:101,full_name:second,files:{'README.md':'# Second'}});
 gh.items.get(repo)!.push({number:6,title:'Crash on empty input',labels:[],user});
 const h=await startHub({fake:gh,...o.hub,operators:['boss'],catalog:true,rules:true,autopublish:true,reviewDelivery:true,prStatus:{delayMs:0}});
 await h.hub.start();
 const lead=createToken(h.db,'morsel',Date.now(),'lead','morsel-ray'),op=createToken(h.db,'ops',Date.now(),'operator');
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:1,projects:'all',drafts:true});
 await give(h,repo,6,'fix');
 await finish(h,c,'Bounded the input.',diff('src/a.ts','export const a=1;','export const a=2;'));
 await finish(h,c,'Fine.\nRAN: bun test\nVERDICT: approve');
 const p=gh.pulls[0]!,pull=p.number;
 gh.items.get(repo)!.push({number:pull,title:p.title,labels:[],user:bot,pr:{head:gh.refs.get(`${repo} ${p.head}`)!,headRef:p.head}});
 expect(h.hub.drafts.live(repo,6)).toMatchObject({state:'published'});
 await h.tool(op,'pr_hold',{repo,number:pull,why:'Superseded for corrected migration metadata.'});
 const edge=()=>h.tool(lead,'link',{from:`${repo}#${R}`,to:`${repo}#${pull}`,kind:'supersedes',why:'#80 replaces it with corrected migration metadata.'});
 if(o.replacement){
  gh.items.get(repo)!.push({number:R,title:'Replacement',labels:[],user:bot,pr:{head:'f'.repeat(40),headRef:'kinetic/replacement'}});
  await h.webhook('pull_request',gh.payload('opened',repo,R));
  await edge();
  if(o.replacement!=='open')await closeReplacement(h,gh,o.replacement==='merged');
  await settle(h);
 }
 return {gh,h,lead,op,c,pull,edge};
}
async function closeReplacement(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,merged:boolean){
 const i=gh.items.get(repo)!.find(x=>x.number===R)!;
 i.state='closed';i.pr={...i.pr!,merged};
 await h.webhook('pull_request',gh.payload('closed',repo,R));
 await settle(h);
}
let other=50;
const paths={
 // A pull request merged into main: the base push.
 'base push':async(h:StartedHub,gh:ReturnType<typeof fakeGitHub>)=>{
  const base=gh.push(repo,'main',{'src/a.ts':`export const a=${other};\n`});
  const n=other++;
  gh.items.get(repo)!.push({number:n,title:'Other change',labels:[],user:{id:5,login:'erin'},state:'closed',pr:{head:'e'.repeat(40),headRef:`other${n}`,merged:true}});
  await h.webhook('pull_request',gh.payload('closed',repo,n));
  await settle(h);
  return base;
 },
 // Auto-fill's conflict step (backlog.ts → pipeline.refresh).
 'auto-fill':async(h:StartedHub,gh:ReturnType<typeof fakeGitHub>)=>{
  const base=gh.push(repo,'main',{'src/a.ts':`export const a=${other++};\n`});
  await h.hub.pipeline.refresh(repo,6);
  await settle(h);
  return base;
 },
 // The sweep at start: the base moved while the hub was down.
 'start sweep':async(h:StartedHub,gh:ReturnType<typeof fakeGitHub>)=>{
  const base=gh.push(repo,'main',{'src/a.ts':`export const a=${other++};\n`});
  h.hub.pipeline.sweep();
  await settle(h);
  return base;
 },
} as const;

for(const rounds of [0,1])test(`base push at budget ${rounds}: a superseded draft needs no writer`,async()=>{
 const {gh,h}=await world({replacement:'open',hub:{drafts:{rounds},backlog:{refreshMs:0,minMs:0}}});
 try{
  const before=fixes(h);
  await paths['base push'](h,gh);
  expect(fixes(h)).toEqual(before);
  expect((await h.hub.backlog.list()).accounted.find(a=>a.number===6)?.reason).toBe('superseded');
  expect((await h.hub.actions.list()).some(a=>a.number===6&&a.reason==='out-of-rounds')).toBe(false);
  expect(events(h,'draft.asked')).toEqual([]);
 }finally{await h.stop()}
});

for(const [name,move] of Object.entries(paths)){
 test(`${name}: a held draft's pull request with no supersedes edge still gets one conflict round on the newer base`,async()=>{
  const {gh,h,pull}=await world();
  try{
   const before=fixes(h).length;
   const base=await move(h,gh);
   expect(fixes(h)).toHaveLength(before+1);
   expect(fixOn(h)).toMatchObject({ref:base,why:'rule draft-conflict on draft.conflict (revision 1)'});
   expect(h.db.exists('pr_hold',{repo,number:pull})).toBe(true);
  }finally{await h.stop()}
 });
 for(const replacement of ['open','closed','merged'] as const)test(`${name}: superseded by a replacement ${replacement==='closed'?'closed unmerged':replacement}, no conflict round opens`,async()=>{
  const {gh,h,pull}=await world({replacement});
  try{
   const before=fixes(h).length,holds=h.db.find('pr_hold',{});
   await move(h,gh);
   expect(fixes(h)).toHaveLength(before);
   expect(fixOn(h)).toBeUndefined();
   // The conflict is recorded and said, as no round of the hub's own.
   expect(events(h,'draft.conflict').length).toBeGreaterThan(0);
   expect(events(h,'room.message').filter(m=>m.subject===itemRoom(repo,6)&&String(m.text).includes('gives it no round by itself while #80')).length).toBeGreaterThan(0);
   expect(h.db.find('pr_hold',{})).toEqual(holds);
   expect(h.db.exists('pr_hold',{repo,number:pull})).toBe(true);
   expect(h.hub.drafts.live(repo,6)).toMatchObject({state:'published'});
   // Auto-fill is offered no conflict round: the backlog names the replacement.
   const b=await h.hub.backlog.report({accounted:true});
   expect(b.entries.filter((e:any)=>e.number===6)).toEqual([]);
  }finally{await h.stop()}
 });
}

test('an open replacement: after a cancelled round and a second base move nothing opens; the replacement\'s writer, both pull requests and their holds stay',async()=>{
 const {gh,h,op,pull,edge}=await world();
 try{
  gh.items.get(repo)!.push({number:R,title:'Replacement',labels:[],user:bot,pr:{head:'f'.repeat(40),headRef:'kinetic/replacement'}});
  await h.webhook('pull_request',gh.payload('opened',repo,R));
  await h.tool(op,'pr_hold',{repo,number:R,why:'Wait for the release.'});
  // Before the edge (as in #351): a base move gives a round; it is cancelled.
  await paths['base push'](h,gh);
  const stale=fixOn(h)!;
  await h.tool(op,'task_cancel',{id:String(stale.id),reason:'Stale: #80 replaces it.'});
  await settle(h);
  await edge();
  const writer=h.hub.coord.open({repo,kind:'pr',number:R,ref:'f'.repeat(40),role:'fix',title:'Replacement writer'});
  const holds=h.db.find('pr_hold',{}),before=fixes(h).length,calls=gh.calls.length;
  for(const move of Object.values(paths))await move(h,gh);
  expect(fixes(h)).toHaveLength(before);
  expect(h.hub.coord.task(writer.id)!.state).not.toMatch(/cancelled|superseded|abandoned/);
  expect(h.db.find('pr_hold',{})).toEqual(holds);
  // Nothing written to either pull request on GitHub.
  expect(gh.calls.slice(calls).filter(x=>!x.startsWith('GET ')&&new RegExp(`/(pulls|issues)/(${pull}|${R})\\b`).test(x))).toEqual([]);
  expect(events(h,'item.closed').filter(e=>e.number===R||e.number===pull)).toEqual([]);
 }finally{await h.stop()}
});

test('a replacement that closes tells the lead once per closing, naming both pull requests (and the unlink when unmerged)',async()=>{
 for(const merged of [false,true]){
  const {gh,h,pull}=await world({replacement:'open'});
  try{
   expect(notices(h)).toEqual([]);
   await closeReplacement(h,gh,merged);
   // Told again (a webhook delivered twice): nothing new.
   await h.webhook('pull_request',gh.payload('closed',repo,R));
   await settle(h);
   const n=notices(h);
   expect(n).toHaveLength(1);
   expect(n[0]).toMatchObject({mentions:['lead'],pull,replacement:R,outcome:merged?'merged':'closed'});
   expect(n[0]!.text).toContain(`#${R}`);
   expect(n[0]!.text).toContain(`#${pull}`);
   expect(n[0]!.text).toContain(merged?'was merged':'was closed without merging');
   expect(n[0]!.text).toContain(`unlink {from: "${repo}#${R}", to: "${repo}#${pull}", kind: "supersedes"}`);
   // Neither is closed or released by the hub.
   expect(h.db.exists('pr_hold',{repo,number:pull})).toBe(true);
   expect(h.hub.drafts.live(repo,6)).toMatchObject({state:'published'});
   if(!merged){
    // Reopened and closed again: a transition of its own.
    const i=gh.items.get(repo)!.find(x=>x.number===R)!;
    i.state='open';
    await h.webhook('pull_request',gh.payload('reopened',repo,R));
    await closeReplacement(h,gh,false);
    expect(notices(h)).toHaveLength(2);
   }
  }finally{await h.stop()}
 }
});

test('unlinked, the next evaluation gives the ordinary round, unless another supersedes edge still targets the pull request',async()=>{
 const {gh,h,lead,pull}=await world({replacement:'closed'});
 try{
  gh.items.get(repo)!.push({number:81,title:'Another replacement',labels:[],user:bot,pr:{head:'d'.repeat(40),headRef:'kinetic/another'}});
  await h.webhook('pull_request',gh.payload('opened',repo,81));
  await h.tool(lead,'link',{from:`${repo}#81`,to:`${repo}#${pull}`,kind:'supersedes',why:'#81 too.'});
  const base=await paths['base push'](h,gh),before=fixes(h).length;
  expect(fixes(h)).toHaveLength(before);
  const b=(await h.hub.backlog.report({accounted:true})).accounted!.find((a:any)=>a.number===6)!;
  expect(b).toMatchObject({reason:'superseded',ref:pull});
  expect(b.detail).toContain('#80 (closed unmerged), #81 (open) supersede it');
  expect(await h.tool(lead,'unlink',{from:`${repo}#${R}`,to:`${repo}#${pull}`,kind:'supersedes'})).toEqual({removed:true});
  await settle(h);
  expect(fixes(h)).toHaveLength(before);
  expect((await h.hub.backlog.report({accounted:true})).accounted!.find((a:any)=>a.number===6)!.detail).toContain('#81 (open) supersedes it');
  await h.tool(lead,'unlink',{from:`${repo}#81`,to:`${repo}#${pull}`,kind:'supersedes'});
  await settle(h);
  expect(fixes(h)).toHaveLength(before+1);
  expect(fixOn(h)).toMatchObject({ref:base,why:'rule draft-conflict on draft.conflict (revision 1)'});
 }finally{await h.stop()}
});

test('the lead\'s own fix on a superseded draft\'s issue opens a writer on the newer base',async()=>{
 const {gh,h,lead}=await world({replacement:'open'});
 try{
  const base=await paths['base push'](h,gh);
  expect(fixOn(h)).toBeUndefined();
  await h.tool(lead,'item_give',{repo,number:6,role:'fix',why:'Repair it by hand.',instructions:'Goal: bring it up. Must not change: the rest. Done when: the tests pass.'});
  expect(fixOn(h)).toMatchObject({ref:base});
  expect(fixOn(h)!.instructions).toContain('draft revision 1 already merged into it');
 }finally{await h.stop()}
});

test('a supersedes edge drawn while the conflict round is being prepared opens none',async()=>{
 const {gh,h,edge}=await world();
 try{
  gh.items.get(repo)!.push({number:R,title:'Replacement',labels:[],user:bot,pr:{head:'f'.repeat(40),headRef:'kinetic/replacement'}});
  await h.webhook('pull_request',gh.payload('opened',repo,R));
  const before=fixes(h).length;
  // The edge lands while the hub merges the draft into its newer base (publish.refreshed).
  const refreshed=h.hub.publish.refreshed.bind(h.hub.publish);
  let drawn=false;
  (h.hub.publish as any).refreshed=async(d:any)=>{const r=await refreshed(d);if(!drawn){drawn=true;await edge()}return r};
  gh.push(repo,'main',{'src/a.ts':'export const a=99;\n'});
  await h.hub.pipeline.refresh(repo,6);
  await settle(h);
  expect(drawn).toBe(true);
  expect(fixes(h)).toHaveLength(before);
 }finally{await h.stop()}
});

test('across a restart the supersession holds at the start sweep, and the backlog accounts it with the replacement',async()=>{
 const {gh,h,c}=await world({replacement:'open'});
 const before=fixes(h).length;
 c.close?.();
 await h.stop();
 gh.push(repo,'main',{'src/a.ts':'export const a=77;\n'});
 const again=await startHub({db:h.db,fake:gh,operators:['boss'],catalog:true,rules:true,autopublish:true,reviewDelivery:true,prStatus:{delayMs:0}});
 try{
  await again.hub.start();
  await settle(again);
  expect(fixes(again)).toHaveLength(before);
  const a=(await again.hub.backlog.report({accounted:true})).accounted!.find((x:any)=>x.number===6);
  expect(a).toMatchObject({reason:'superseded'});
  expect(a!.detail).toContain('#80 (open) supersedes it');
 }finally{await again.stop()}
});

for(const superseded of [false,true])test(`the cancelled round on a ${superseded?'superseded':'held only'} draft ${superseded?'raises no lead action of its own':'is still the lead\'s to decide'}`,async()=>{
 const {gh,h,op,pull,edge}=await world();
 try{
  gh.items.get(repo)!.push({number:R,title:'Replacement',labels:[],user:bot,pr:{head:'f'.repeat(40),headRef:'kinetic/replacement'}});
  await h.webhook('pull_request',gh.payload('opened',repo,R));
  await paths['base push'](h,gh);
  await h.tool(op,'task_cancel',{id:String(fixOn(h)!.id),reason:'Stale: #80 replaces it.'});
  await settle(h);
  if(superseded)await edge();
  // GitHub says the draft's pull request conflicts with its base.
  const p=gh.pulls.find(x=>x.number===pull)!;
  (p as any).mergeable=false;(p as any).mergeable_state='dirty';
  await h.hub.prs.get(repo,pull,true).catch(()=>null);
  await settle(h);
  const a=(await h.hub.backlog.report({accounted:true})).accounted!.find(x=>x.number===6)!;
  const actions=(await h.hub.actions.list()).filter((x:any)=>x.number===6&&x.reason==='lead-decides');
  if(superseded){
   expect(a).toMatchObject({reason:'superseded',ref:pull});
   expect(actions).toEqual([]);
  }else{
   // A hold alone changes nothing: the writer that went from the revision is the lead's to decide on, as before.
   expect(a).toMatchObject({reason:'lead-decides',ref:pull});
   expect(a.detail).toContain('went from revision 1');
   expect(actions).toHaveLength(1);
  }
  expect(h.db.exists('pr_hold',{repo,number:pull})).toBe(true);
 }finally{await h.stop()}
});

test('an issue named as replacement does not suppress the held pull request’s conflict round',async()=>{
 const {gh,h,edge,pull}=await world();
 try{
  gh.items.get(repo)!.push({number:R,title:'Tracking issue',labels:[],user});
  await h.webhook('issues',gh.payload('opened',repo,R));
  expect(h.db.exists('item',{repo,number:R,kind:'issue'})).toBe(true);
  await edge();
  const base=await paths['base push'](h,gh);
  expect(fixOn(h)).toMatchObject({ref:base,why:'rule draft-conflict on draft.conflict (revision 1)'});
  expect(h.db.exists('pr_hold',{repo,number:pull})).toBe(true);
 }finally{await h.stop()}
});

test('same-number replacements in two repositories each notify once, even with a legacy notice',async()=>{
 const {gh,h,lead,pull}=await world({cross:true,replacement:'open'});
 try{
  const i={number:R,title:'Second replacement',labels:[],user:bot,pr:{head:'a'.repeat(40),headRef:'second'}};
  gh.items.get(second)!.push(i);
  await h.webhook('pull_request',gh.payload('opened',second,R));
  await h.tool(lead,'link',{from:`${second}#${R}`,to:`${repo}#${pull}`,kind:'supersedes',why:'Another replacement.'});
  await closeReplacement(h,gh,false);
  Object.assign(i,{state:'closed'});
  await h.webhook('pull_request',gh.payload('closed',second,R));
  await settle(h);
  const n=notices(h);
  expect(n).toHaveLength(2);
  expect(n.map(m=>m.replacement_repo)).toEqual([repo,second]);
  // Before replacement_repo, the hub included the qualified source in the unlink instruction.
  const {seq,subject,replacement_repo,...data}=n[1]!;
  h.db.update('event',{seq},{data:JSON.stringify(data)});
  for(const r of [repo,second])await h.webhook('pull_request',gh.payload('closed',r,R));
  await settle(h);
  expect(notices(h)).toHaveLength(2);
 }finally{await h.stop()}
});
