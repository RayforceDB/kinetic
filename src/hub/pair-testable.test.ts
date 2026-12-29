import {expect,test} from 'bun:test';
import {LEAD_WIRE} from '../shared/bus';
import {itemRef} from './graph';
import {leadActions} from './lead-actions';
import {reconciler} from './reconcile';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type StartedHub} from './testing';

// #184: an approved draft that is not published (held, or blocked by what only people settle) and a sibling that
// became public after its last approving read, sharing changed paths or a recorded link, can now be tested together.
// The lead is told privately at a drain, once per pair and change (lead_actions pair-testable); nothing is given. The
// same stable deduplication keeps a deferred-overlap from being told again after a read that changed nothing.
// Offline: a fake GitHub, synthetic records.
const repo='octo/project',paused='octo/paused',user={id:42,login:'maintainer'};
type Gh=ReturnType<typeof fakeGitHub>;
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,ts:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','ts','subject','data']})
 .map(e=>({seq:e.seq,ts:e.ts,subject:e.subject,...JSON.parse(e.data)}));
const notes=(h:StartedHub)=>events(h,'room.message').filter(m=>m.reconcile);
const mentions=(h:StartedHub)=>events(h,'room.message').filter(m=>!m.action&&m.from?.name==='hub'&&(m.mentions??[]).includes('lead'));
async function until(f:()=>boolean,ms=8000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const settle=()=>Bun.sleep(300);
const sha=(c:string)=>c.repeat(40);

// The deferred-overlap repeat reproduced in triage: a read on A's pull request that ends without a new revision ended
// the episode, and the same deferral at the same publication came back as a new episode and a second note.
test('deferred-overlap: a read on the published pull request that changes nothing is not told again; a moved public head is skipped',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0},idle:{delayMs:20,quietMs:0}});
 try{
  for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,'x');
  const now=Date.now();
  for(const [n,paths] of [[1,['src/a.ts']],[2,['src/a.ts','src/c.ts']]] as [number,string[]][]){
   gh.items.get(repo)!.push({number:n,title:`Item ${n}`,labels:[],user});
   h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'triage',title:'t',state:'done',created_at:now-20_000,ended_at:now-19_000,output:`PATHS: ${paths.join(', ')}\nACCEPT: it works`});
  }
  const d=h.db.insert('draft',{repo,number:1,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
  const w=h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000,ended_at:now-7900,draft:d.id,draft_rev:1});
  h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:'["src/a.ts"]',created_at:now-7900});
  const url=`https://github.com/${repo}/pull/1001`;
  h.db.update('draft',{id:d.id},{state:'published',pull_url:url,published_rev:1,pull_task:w.id,pushed_sha:sha('c')});
  gh.items.get(repo)!.push({number:1001,title:'Fix #1',labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:sha('c'),headRef:`kinetic/task-${w.id}`}});
  h.hub.store.write(emit=>emit('draft.published',`${repo}#1`,{repo,number:1,draft:d.id,revision:1,url,kind:'pull_request'},false));
  await h.hub.start();
  const lead=h.token('brain');
  await h.tool(lead,'backlog_decide',{decisions:[{repo,number:2,decision:'defer',until:['#1'],why:'The same file.'}]});
  const c=await h.connect(h.pairNode({login:'alice',id:501,name:'n1'}));
  await c.request('ready',{agents:2,projects:[repo],name:'n1',drafts:true,agents_detail:[{name:'claude',state:'ready'}]});
  await until(()=>notes(h).length>=1);
  await settle();
  const first=(await h.hub.actions.list()).find(x=>x.reason==='deferred-overlap')!;
  expect(first).toBeDefined();
  // A review round on A's pull request: the episode ends while it runs, and a drain lists the follow-ups without it.
  const read=h.db.insert('task',{repo,kind:'pr',number:1001,ref:sha('c'),role:'review',title:'r',state:'waiting',created_at:Date.now()}).id;
  h.hub.store.write(emit=>emit('item.labeled',`${repo}#2`,{repo,number:2},false));
  await until(()=>events(h,'hub.action_end').some(e=>e.id===first.id));
  h.hub.idleWatch.look();
  await until(()=>!events(h,'hub.reconcile').at(-1).follow_ups.some((f:any)=>f.id===first.id));
  // It ends with nothing new: same publication, same revision, same head.
  h.db.update('task',{id:read},{state:'done',ended_at:Date.now(),verdict:'approve'});
  h.hub.store.write(emit=>emit('item.labeled',`${repo}#2`,{repo,number:2},false));
  await until(()=>events(h,'hub.actionable').filter(e=>e.reason==='deferred-overlap').length>=2);
  h.hub.idleWatch.look();
  await until(()=>events(h,'hub.reconcile').at(-1).follow_ups.some((f:any)=>f.reason==='deferred-overlap'));
  await settle();
  const again=events(h,'hub.reconcile').at(-1).follow_ups.find((f:any)=>f.reason==='deferred-overlap');
  expect(again.id).not.toBe(first.id);
  expect(again.new).toBe(false);
  expect(notes(h)).toHaveLength(1);
  expect(mentions(h)).toEqual(notes(h));
  // A's public head moved from the one the hub pushed: what is public is not what was published, nothing listed.
  if(h.db.exists('item',{repo,number:1001}))h.db.update('item',{repo,number:1001},{head:sha('f')});
  else h.db.insert('item',{repo,number:1001,kind:'pr',title:'Fix #1',labels:'[]',state:'open',url,head:sha('f'),updated_at:Date.now()});
  expect((await h.hub.actions.list()).some(x=>x.reason==='deferred-overlap')).toBe(false);
  await c.close();
 }finally{await h.stop()}
},30_000);

// Synthetic drafts and a fixed backlog report (what backlog.ts accounts), read by lead_actions and the drain's
// reconciliation as the hub runs them.
async function world(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 await h.hub.start();
 const {store,coord}=h.hub;
 const now=Date.now();
 // The waiting side: an open draft of issue n, revision 1 changing files, written and approved by a review.
 const waiter=(n:number,files:string[],o:{r?:string,startedAt?:number}={})=>{
  const r=o.r??repo;
  const d=h.db.insert('draft',{repo:r,number:n,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
  const w=h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000,ended_at:now-7900,draft:d.id,draft_rev:1});
  h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:JSON.stringify(files),created_at:now-7900});
  const review=h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:o.startedAt??now-7800,ended_at:now-7700,draft:d.id,draft_rev:1,verdict:'approve',origin:'rule'});
  return {draft:d.id,review:review.id};
 };
 // The sibling: issue n's draft published at revision 1 as pull request pull, its head the one the hub pushed.
 const sibling=(n:number,files:string[],o:{r?:string,pull?:number,head?:string|null,newer?:boolean,pending?:boolean}={})=>{
  const r=o.r??repo,pull=o.pull??1000+n;
  const d=h.db.insert('draft',{repo:r,number:n,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
  const w=h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000,ended_at:now-7900,draft:d.id,draft_rev:1});
  h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:JSON.stringify(files),created_at:now-7900});
  if(o.newer)h.db.insert('draft_revision',{draft:d.id,n:2,task:w.id,attempt:1,patch:'y',files:JSON.stringify(files),created_at:now-100});
  const url=`https://github.com/${r}/pull/${pull}`;
  h.db.update('draft',{id:d.id},{state:'published',pull_url:url,published_rev:1,pull_task:w.id,pushed_sha:sha('c'),...o.pending?{pending_rev:2,pending_sha:sha('d')}:{}});
  if(o.head!==null)h.db.insert('item',{repo:r,number:pull,kind:'pr',title:`Fix #${n}`,labels:'[]',state:'open',url,head:o.head??sha('c'),updated_at:now});
  const e=store.write(emit=>emit('draft.published',`${r}#${n}`,{repo:r,number:n,draft:d.id,revision:1,url,kind:'pull_request'},false));
  return {draft:d.id,pull,seq:e.seq};
 };
 const hold=(n:number,r=repo)=>h.db.insert('pr_hold',{repo:r,number:n,by:'lead',by_kind:'brain',why:'Wait for the helper.',at:now-5000});
 const link=(from:number,to:number,kind:string,o:{base?:string}={})=>h.db.insert('edge',{src:itemRef(repo,from),dst:itemRef(repo,to),kind,why:'recorded',by:'lead',at:now,
  ...o.base?{requirement:'pr_merged',expected_base:o.base}:{}});
 // A pull request of the project merged into main, as the webhook records it.
 const merged=(n:number)=>{
  if(!h.db.exists('item',{repo,number:n}))h.db.insert('item',{repo,number:n,kind:'pr',title:`Helper ${n}`,labels:'[]',state:'closed',merged:1,url:`https://github.com/${repo}/pull/${n}`,head:sha('e'),updated_at:now,
   pr_observation:JSON.stringify({at:now,state:'closed',merged:true,base:'main'})});
  return store.write(emit=>emit('item.closed',`${repo}#${n}`,{repo,number:n,kind:'pr',state:'closed',merged:true,action:'closed',by:'maintainer'},false));
 };
 const accounted:any[]=[];
 const held=(n:number,r=repo)=>{hold(n,r);accounted.push({repo:r,number:n,reason:'held',detail:'its draft is held on the hub: released with draft_release'})};
 const blocked=(n:number)=>accounted.push({repo,number:n,reason:'draft',detail:'its draft, revision 1: the review could not tell',blockers:['verdict-unclear']});
 const work={list:async()=>({projects:[{repo}],accounted}),peek:()=>null} as any;
 const live=(n:number,o:{kind?:'issue'|'pr',role?:string,origin?:string,draft?:number}={})=>h.db.insert('task',{repo,kind:o.kind??'issue',number:n,ref:'main',role:o.role??'verify',title:'v',
  state:'waiting',created_at:Date.now(),origin:o.origin??'rule',...o.draft?{draft:o.draft,draft_rev:1}:{}}).id;
 return {gh,h,store,coord,now,waiter,sibling,hold,held,blocked,link,merged,accounted,work,live};
}
const pairs=(rows:any[])=>rows.filter(r=>r.reason==='pair-testable');

test('pair-testable: a sibling published or merged through a link after the last approving read is one private action per pair; the controls list nothing',async()=>{
 const w=await world();
 const {h,store,coord,now,waiter,sibling,held,blocked,link,merged,accounted,work,live}=w;
 try{
  // (1) an approved, held query draft and a newly published helper sharing a file: told.
  waiter(1,['src/query.c','src/q.h']);held(1);sibling(2,['src/query.c','src/helper.c']);
  // (2) a blocked search draft and newly published signatures, disjoint files but a relates link: told.
  waiter(3,['src/search.c']);blocked(3);sibling(4,['src/sig.c']);link(3,4,'relates');
  // (3) an older reviewed draft with a blocks link (pr_merged into main) whose pull request merged since: told.
  waiter(5,['src/old.c']);held(5);link(30,5,'blocks',{base:'main'});merged(30);
  // Nothing for: unlinked disjoint files,
  waiter(7,['src/x.c']);held(7);sibling(8,['src/y.c']);
  // a sibling published before the last approving read started,
  waiter(9,['src/a9.c'],{startedAt:Date.now()+60_000});held(9);sibling(10,['src/a9.c']);
  // a newer unpublished revision, or one being published,
  waiter(11,['src/a11.c']);held(11);sibling(12,['src/a11.c'],{newer:true});
  waiter(13,['src/a13.c']);held(13);sibling(14,['src/a13.c'],{pending:true,newer:true});
  // a moved or an unknown public head,
  waiter(15,['src/a15.c']);held(15);sibling(16,['src/a15.c'],{head:sha('f')});
  waiter(17,['src/a17.c']);held(17);sibling(18,['src/a17.c'],{head:null});
  // a ready-to-publish draft (neither held nor blocked),
  waiter(19,['src/a19.c']);accounted.push({repo,number:19,reason:'ready-to-publish',detail:'ready'});sibling(20,['src/a19.c']);
  // live work on either side or its pull request, planned work,
  waiter(21,['src/a21.c']);held(21);sibling(22,['src/a21.c']);live(21);
  waiter(23,['src/a23.c']);held(23);const s24=sibling(24,['src/a23.c']);live(s24.pull,{kind:'pr',role:'review'});
  waiter(25,['src/a25.c']);held(25);sibling(26,['src/a25.c']);
  for(const r of ['review','verify'])coord.defineRole(r,'x');
  const elsewhere=live(99,{role:'review'});
  const plan=h.db.insert('plan',{repo,number:25,role:'verify',args:'{}',why:'after it',by:'lead',state:'planned',created_at:now});
  h.db.insert('edge',{src:`task:${elsewhere}`,dst:`plan:${plan.id}`,kind:'blocks',why:'after the other review',by:'lead',at:now});
  // a lead or an operator read of that revision since the change,
  const d27=waiter(27,['src/a27.c']);held(27);sibling(28,['src/a27.c']);
  h.db.insert('task',{repo,kind:'issue',number:27,ref:'main',role:'verify',title:'v',state:'done',created_at:Date.now()+1,ended_at:Date.now()+2,draft:d27.draft,draft_rev:1,origin:'lead'});
  // unlinked base merges, a merge draft.behind reported already,
  waiter(31,['src/a31.c']);held(31);merged(32);
  const d33=waiter(33,['src/a33.c']);held(33);link(34,33,'blocks',{base:'main'});merged(34);
  store.write(emit=>emit('draft.behind',`${repo}#33`,{repo,number:33,draft:d33.draft,revision:1,merged:{repo,number:34},files:['src/a33.c']},false));
  // a paused project (not in the backlog's projects),
  waiter(1,['src/p.c'],{r:paused});held(1,paused);sibling(2,['src/p.c'],{r:paused});
  // and a sibling published at the very time the last approving read started (not after it).
  const d35=waiter(35,['src/a35.c']);held(35);const s36=sibling(36,['src/a35.c']);
  h.db.update('task',{id:d35.review},{created_at:h.db.get<{ts:number}>('event',{seq:s36.seq},{cols:['ts']})!.ts});
  // A rule's read since the change is not the lead's: still told, with its role among those used.
  const d37=waiter(37,['src/a37.c']);held(37);sibling(38,['src/a37.c']);
  h.db.insert('task',{repo,kind:'issue',number:37,ref:'main',role:'verify',title:'v',state:'done',created_at:Date.now()+1,ended_at:Date.now()+2,draft:d37.draft,draft_rev:1,origin:'rule'});
  // Nothing for a sibling whose pull request is closed, nor for live work on a pull request merged through a link.
  waiter(39,['src/a39.c']);held(39);const s40=sibling(40,['src/a39.c']);h.db.update('item',{repo,number:s40.pull},{state:'closed'});
  waiter(41,['src/a41.c']);held(41);link(42,41,'blocks',{base:'main'});merged(42);live(42,{kind:'pr',role:'review'});

  const pubs=events(h,'draft.published').length,tasks=h.db.count('task',{}),plans=h.db.count('plan',{}),holds=h.db.count('pr_hold',{}),turns=h.db.count('backlog_turn',{});
  const own=leadActions(store,coord,work,()=>{});
  try{
   const rows=pairs(await own.list());
   expect(rows.map(r=>[r.repo,r.number,r.evidence.sibling.number]).sort((a,b)=>a[1]-b[1])).toEqual([[repo,1,2],[repo,3,4],[repo,5,30],[repo,37,38]]);
   const by=(n:number)=>rows.find(r=>r.number===n)!;
   expect(by(1)).toMatchObject({revision:1,owner:'lead',evidence:{revision:1,roles:['review'],sibling:{number:2,pull:1002,revision:1,head:sha('c')},paths:['src/query.c']}});
   expect(by(1).evidence.link).toBeUndefined();
   expect(by(1).detail).toContain('#2 was published after it as #1002 (revision 1, head cccccccccccc)');
   expect(by(1).detail).toContain('both change src/query.c');
   expect(by(1).detail).toContain('read at revision 1 by review');
   expect(by(3).evidence).toMatchObject({sibling:{number:4,pull:1004},link:['#3 relates #4']});
   expect(by(3).evidence.paths).toBeUndefined();
   expect(by(5).evidence).toMatchObject({sibling:{number:30,merged:true,base:'main',head:sha('e')},link:['#30 blocks #5 (pr_merged into main)']});
   expect(by(37).evidence.roles).toEqual(['review','verify']);
   expect(by(1).next).toContain('read role not yet used');
   // Told only at a drain, in the private follow-ups room; nothing in the item rooms.
   expect(mentions(h)).toEqual([]);
   const rec=reconciler(store);
   const p=rec.plan(await own.list(),[]);
   store.write(emit=>rec.write(emit,p));
   const [n]=notes(h);
   expect(notes(h)).toHaveLength(1);
   expect(n).toMatchObject({subject:`#lead/follow-ups/${repo}`,for:LEAD_WIRE,mentions:['lead']});
   expect(h.db.get<{public:number,task:number|null}>('room',{name:n.subject},{cols:['public','task']})).toEqual({public:0,task:null});
   expect(n.text).toContain(`#1: pair-testable (new), lead_actions #${by(1).id}. Revision 1 is approved and not published; #2 was published after its last approving read as #1002 (revision 1), public head cccccccccccc; both change src/query.c. Read at revision 1 by review. Nothing was given.`);
   expect(n.text).toContain('#5: pair-testable (new)');
   expect(n.text).toContain('#30 merged into main after its last approving read, public head eeeeeeeeeeee; linked: #30 blocks #5 (pr_merged into main).');
   expect(n.text).not.toContain(paused);
   expect(mentions(h)).toEqual(notes(h));
   // No task, plan, hold, decision, review or publication changed.
   expect([h.db.count('task',{}),h.db.count('plan',{}),h.db.count('pr_hold',{}),h.db.count('backlog_turn',{})]).toEqual([tasks,plans,holds,turns]);
   expect(events(h,'draft.published')).toHaveLength(pubs);
   expect(h.db.find<{type:string}>('event',{},{cols:['type']}).filter(e=>/^(task\.(opened|assign)|draft\.(released|round)|item\.given|action\.)/.test(e.type))).toEqual([]);
  }finally{own.stop()}
 }finally{await h.stop()}
});

test('pair-testable: told once per pair and change across an ack, a restart and an unchanged read on either side; a new publication or merge is told once more; capped evidence never hides a change',async()=>{
 const w=await world();
 const {h,store,coord,waiter,sibling,held,link,merged,work,live}=w;
 try{
  const many=['a','b','c','d','e','f','g'].map(x=>`src/${x}.c`);
  const d1=waiter(1,many);held(1);const s2=sibling(2,many);
  waiter(5,['src/old.c']);held(5);link(30,5,'blocks',{base:'main'});merged(30);
  let own=leadActions(store,coord,work,()=>{});
  let rec=reconciler(store);
  const drain=async()=>{const p=rec.plan(await own.list(),[]);if(p.changed)store.write(emit=>rec.write(emit,p));return p};
  try{
   const p0=await drain();
   expect(notes(h)).toHaveLength(1);
   const first=pairs(p0.follow_ups);
   expect(first.map(f=>f.number)).toEqual([1,5]);
   // The evidence keeps every shared path; the note names five and counts the rest.
   expect(first[0]!.evidence).toMatchObject({paths:many});
   expect(notes(h)[0].text).toContain('both change src/a.c, src/b.c, src/c.c, src/d.c, src/e.c and 2 more');
   // An ack, another drain: no news.
   for(const f of first)own.ack(f.id,'lead');
   expect((await drain()).changed).toBe(false);
   expect(notes(h)).toHaveLength(1);
   // A restart replays what was told.
   own.stop();own=leadActions(store,coord,work,()=>{});rec=reconciler(store);
   const p1=await drain();
   expect(p1.changed).toBe(false);
   expect(pairs(p1.follow_ups).map(f=>[f.id,f.acknowledged])).toEqual(first.map(f=>[f.id,true]));
   expect(notes(h)).toHaveLength(1);
   // A read on the waiting side ends the episode; a drain meanwhile lists the rest; it ends with no new revision.
   const t=live(1,{draft:d1.draft});
   expect(pairs((await drain()).follow_ups).map(f=>f.number)).toEqual([5]);
   h.db.update('task',{id:t},{state:'failed',ended_at:Date.now()});
   const p2=await drain();
   const back=pairs(p2.follow_ups).find(f=>f.number===1)!;
   expect(back.id).not.toBe(first[0]!.id);
   expect(back.new).toBe(false);
   expect(notes(h)).toHaveLength(1);
   // The same on the sibling's side: a round on its pull request, ended with nothing new.
   const u=live(s2.pull,{kind:'pr',role:'review'});
   expect(pairs((await drain()).follow_ups).map(f=>f.number)).toEqual([5]);
   h.db.update('task',{id:u},{state:'done',ended_at:Date.now(),verdict:'approve'});
   expect(pairs((await drain()).follow_ups).find(f=>f.number===1)!.new).toBe(false);
   // And across a restart after it.
   own.stop();own=leadActions(store,coord,work,()=>{});rec=reconciler(store);
   expect((await drain()).changed).toBe(false);
   expect(notes(h)).toHaveLength(1);
   // A new publication of the sibling that changes only a path past the note's five: told once more.
   const rev=h.db.get<{task:number}>('draft_revision',{draft:s2.draft,n:1})!;
   h.db.insert('draft_revision',{draft:s2.draft,n:2,task:rev.task,attempt:1,patch:'z',files:JSON.stringify(['src/g.c']),created_at:Date.now()});
   h.db.update('draft',{id:s2.draft},{published_rev:2,pushed_sha:sha('9')});
   h.db.update('item',{repo,number:s2.pull},{head:sha('9')});
   store.write(emit=>emit('draft.published',`${repo}#2`,{repo,number:2,draft:s2.draft,revision:2,url:`https://github.com/${repo}/pull/${s2.pull}`,kind:'commit'},false));
   const p3=await drain();
   const changed=pairs(p3.follow_ups).find(f=>f.number===1)!;
   expect(changed).toMatchObject({new:true,evidence:{paths:['src/g.c'],sibling:{revision:2,head:sha('9')}}});
   expect(notes(h)).toHaveLength(2);
   expect(notes(h)[1].text).toContain('#1: pair-testable (new)');
   expect(notes(h)[1].text).not.toContain('#5: pair-testable (new)');
   expect((await drain()).changed).toBe(false);
   // The same merge's webhook delivered again is the same merge: no news.
   merged(30);
   expect((await drain()).changed).toBe(false);
   expect(notes(h)).toHaveLength(2);
   // A new merge, of another pull request linked to it: told once more.
   link(31,5,'blocks',{base:'main'});merged(31);
   expect(pairs((await drain()).follow_ups).filter(f=>f.number===5).map(f=>[f.evidence.sibling.number,f.new])).toEqual([[30,false],[31,true]]);
   expect(notes(h)).toHaveLength(3);
   expect((await drain()).changed).toBe(false);
   expect(notes(h)).toHaveLength(3);
   expect(mentions(h)).toEqual(notes(h));
  }finally{own.stop()}
 }finally{await h.stop()}
});

// Review of revision 1: links on a pull request at either end, reads counted as the gate counts them (a failed,
// cancelled, stale or credit read neither uses its role nor hides the pair), when a read started against the
// publication, each role's latest verdict, and the waiting side as a newer revision behind a public pull request.
test('pair-testable: links on either pull request, reads as the gate counts them, a read\'s start, conflicting verdicts and a newer revision behind a public pull request',async()=>{
 const w=await world();
 const {h,store,coord,now,waiter,sibling,held,link,merged,work}=w;
 try{
  const read=(n:number,draft:number,o:{role?:string,origin?:string,state?:string,verdict?:string,created?:number,assigned?:number,stale?:boolean,credit?:boolean}={})=>{
   const t=h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:o.role??'verify',title:'v',state:o.state??'done',created_at:o.created??Date.now()+1,ended_at:Date.now()+2,
    draft,draft_rev:1,origin:o.origin??'lead',...o.verdict?{verdict:o.verdict}:{},...o.stale?{stale_at:Date.now()}:{},...o.credit?{credit_selection:1}:{}}).id;
   if(o.assigned!==undefined)h.db.insert('attempt',{task:t,n:1,node:'n',assigned_at:o.assigned,outcome:'done'});
   return t;
  };
  // Disjoint files, linked only on a pull request: the sibling's (#1002 relates #1), or a pr_merged blocks into it.
  waiter(1,['src/a1.c']);held(1);sibling(2,['src/b2.c']);link(1002,1,'relates');
  waiter(3,['src/a3.c']);held(3);link(40,3,'blocks',{base:'main'});merged(40);
  // A lead read that failed, was cancelled, went stale, or was given for a credit selection after the change: still
  // told, and its role is not among those used.
  for(const [n,o] of [[5,{state:'failed'}],[7,{state:'cancelled'}],[9,{stale:true,verdict:'approve'}],[11,{credit:true,verdict:'approve'}]] as [number,any][]){
   const d=waiter(n,[`src/a${n}.c`]);held(n);sibling(n+1,[`src/a${n}.c`]);read(n,d.draft,o);
  }
  // The approving read started (its attempt was assigned) before the publication and ended after it: told.
  const d13=waiter(13,['src/a13.c']);held(13);
  h.db.insert('attempt',{task:d13.review,n:1,node:'n',assigned_at:now-7790,outcome:'done'});
  h.db.update('task',{id:d13.review},{ended_at:Date.now()+60_000});
  sibling(14,['src/a13.c']);
  // A lead read created before the publication but assigned after it: it fetched the sibling, so nothing.
  const d15=waiter(15,['src/a15.c']);held(15);sibling(16,['src/a15.c']);read(15,d15.draft,{created:now-7000,assigned:Date.now()+1});
  // A review approves and a verify asks for changes at the same revision: not approved, nothing.
  const d17=waiter(17,['src/a17.c']);held(17);sibling(18,['src/a17.c']);read(17,d17.draft,{origin:'rule',verdict:'changes',created:now-7600});
  // The waiting side's revision 2 is approved and held while revision 1 is public as #1019: told, with a link on
  // its own pull request (#1019 relates #20). A wholly published held draft (#21, revision 1 public) is not.
  const pub=(n:number,newer:boolean)=>{
   const d=h.db.insert('draft',{repo,number:n,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
   const wr=h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8500,ended_at:now-8400,draft:d.id,draft_rev:1});
   h.db.insert('draft_revision',{draft:d.id,n:1,task:wr.id,attempt:1,patch:'x',files:JSON.stringify([`src/a${n}.c`]),created_at:now-8400});
   if(newer)h.db.insert('draft_revision',{draft:d.id,n:2,task:wr.id,attempt:1,patch:'y',files:JSON.stringify([`src/a${n}.c`]),created_at:now-8000});
   h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:now-7800,ended_at:now-7700,draft:d.id,draft_rev:newer?2:1,verdict:'approve',origin:'rule'});
   h.db.update('draft',{id:d.id},{state:'published',pull_url:`https://github.com/${repo}/pull/${1000+n}`,published_rev:1,pull_task:wr.id,pushed_sha:sha('c')});
   held(n);
   return d.id;
  };
  pub(19,true);sibling(20,['src/b20.c']);link(1019,20,'relates');
  pub(21,false);sibling(22,['src/a21.c']);
  const own=leadActions(store,coord,work,()=>{});
  try{
   const rows=pairs(await own.list());
   expect(rows.map(r=>[r.number,r.evidence.sibling.number]).sort((a,b)=>a[0]-b[0])).toEqual([[1,2],[3,40],[5,6],[7,8],[9,10],[11,12],[13,14],[19,20]]);
   const by=(n:number)=>rows.find(r=>r.number===n)!;
   expect(by(1).evidence.link).toEqual(['#1002 relates #1']);
   expect(by(3).evidence.link).toEqual(['#40 blocks #3 (pr_merged into main)']);
   for(const n of [5,7,9,11])expect(by(n).evidence.roles).toEqual(['review']);
   expect(by(19)).toMatchObject({revision:2,evidence:{revision:2,published:{pull:1019,revision:1},link:['#1019 relates #20']}});
   expect(by(19).detail).toContain('revision 2 of its draft is approved and not published (#1019 has revision 1) and held');
   const rec=reconciler(store);
   const plan=rec.plan(await own.list(),[]);
   store.write(emit=>rec.write(emit,plan));
   expect(notes(h)[0].text).toContain('Revision 2 is approved and not published (#1019 has revision 1); #20 was published after its last approving read as #1020 (revision 1)');
   // Work on the waiting side's own pull request: nothing for it while it runs.
   w.live(1019,{kind:'pr',role:'review'});
   expect(pairs(await own.list()).some(r=>r.number===19)).toBe(false);
  }finally{own.stop()}
 }finally{await h.stop()}
});

// The two missed integrations of the review, through the backlog as the hub accounts them (not a written account):
// a query draft blocked only by a legacy record of another pull request (fixed-elsewhere), the same with a refused
// first publication beside it (draft, mixed blockers), and a search draft whose approved revision 2 is held behind its
// public revision 1. A wholly published held draft is not a waiting side.
test('pair-testable through the real backlog: a legacy fixed-elsewhere record, mixed blockers, and a held newer revision behind a public pull request',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 try{
  for(const r of ['triage','fix','review','verify'])h.hub.coord.defineRole(r,'x');
  const now=Date.now();
  const issue=(n:number)=>gh.items.get(repo)!.push({number:n,title:`Item ${n}`,labels:[],user});
  const pr=(n:number,head:string,task:number)=>{
   gh.items.get(repo)!.push({number:n,title:`Fix ${n}`,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head,headRef:`kinetic/task-${task}`}});
   if(!h.db.exists('item',{repo,number:n}))h.db.insert('item',{repo,number:n,kind:'pr',title:`Fix ${n}`,labels:'[]',state:'open',url:`https://github.com/${repo}/pull/${n}`,head,updated_at:now});
  };
  // Issue n's draft, one revision per list of files, each approved by a review; published at `published` as 1000+n.
  const draft=(n:number,revs:string[][],o:{published?:number}={})=>{
   issue(n);
   const d=h.db.insert('draft',{repo,number:n,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
   revs.forEach((files,i)=>{
    const w=h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000+i*10,ended_at:now-7900+i*10,draft:d.id,draft_rev:i+1});
    h.db.insert('draft_revision',{draft:d.id,n:i+1,task:w.id,attempt:1,patch:'x',files:JSON.stringify(files),created_at:now-7900+i*10});
    h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:now-7800+i*10,ended_at:now-7700+i*10,draft:d.id,draft_rev:i+1,verdict:'approve',origin:'rule'});
    if(o.published===i+1){
     const url=`https://github.com/${repo}/pull/${1000+n}`;
     h.db.update('task',{id:w.id},{pull_url:url});
     h.db.update('draft',{id:d.id},{state:'published',pull_url:url,published_rev:i+1,pull_task:w.id,pushed_sha:sha('c')});
     pr(1000+n,sha('c'),w.id);
    }
   });
   return d.id;
  };
  // A legacy record: an older task of the issue whose pull request (no scope) is taken as fixing it.
  const legacy=(n:number,pull:number)=>h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'old',state:'done',created_at:now-20_000,ended_at:now-19_000,
   pull_url:`https://github.com/${repo}/pull/${pull}`});
  draft(1,[['src/query.c']]);legacy(1,2905);
  const d3=draft(3,[['src/eval.c']]);legacy(3,2906);
  // Its first publication refused too (publish-refused, the lead's to retry): below.
  const w3=h.db.get<{task:number}>('draft_revision',{draft:d3,n:1},{cols:['task']})!.task;
  h.db.update('draft',{id:d3},{pull_task:w3});
  draft(5,[['src/repl.c'],['src/repl.c','src/sig.c']],{published:1});
  h.db.insert('pr_hold',{repo,number:5,by:'lead',by_kind:'brain',why:'Wait for the signatures.',at:now-5000});
  draft(7,[['src/sig.c']],{published:1});
  h.db.insert('pr_hold',{repo,number:7,by:'lead',by_kind:'brain',why:'Wait.',at:now-5000});
  // A hold on the pull request only (pr_hold on #1009) stops its merge, not the draft: its newer revision is ready to
  // publish, and nothing is listed.
  draft(9,[['src/repl.c'],['src/repl.c','src/sig.c']],{published:1});
  h.db.insert('pr_hold',{repo,number:1009,by:'lead',by_kind:'brain',why:'Wait for the signatures.',at:now-5000});
  await h.hub.start();
  // Its first publication was refused (set once the hub started, whose own start reads publications again).
  h.db.update('task',{id:w3},{publish_error:'Patch rejected: it does not apply'});
  const c=await h.connect(h.pairNode({login:'alice',id:501,name:'n1'}));
  await c.request('ready',{agents:2,projects:[repo],name:'n1',drafts:true,agents_detail:[{name:'claude',state:'ready'}]});
  // The sibling becomes public after all of those were approved, sharing a file with each.
  draft(2,[['src/query.c','src/eval.c','src/sig.c']],{published:1});
  const d2=h.db.get<{id:number}>('draft',{repo,number:2})!.id;
  h.hub.store.write(emit=>emit('draft.published',`${repo}#2`,{repo,number:2,draft:d2,revision:1,url:`https://github.com/${repo}/pull/1002`,kind:'pull_request'},false));
  const report=await h.hub.backlog.list();
  const reason=(n:number)=>report.accounted.find(a=>a.number===n)?.reason;
  expect([reason(1),reason(3),reason(5),reason(7)]).toEqual(['fixed-elsewhere','draft','held','held']);
  expect(reason(9)).not.toBe('held');
  expect(report.accounted.find(a=>a.number===3)!.blockers!.sort()).toEqual(['fixed-elsewhere','publish-refused']);
  const rows=await h.hub.actions.list();
  expect(pairs(rows).map(r=>[r.number,r.revision,r.evidence.sibling.number,r.evidence.paths]).sort((a,b)=>a[0]-b[0]))
   .toEqual([[1,1,2,['src/query.c']],[3,1,2,['src/eval.c']],[5,2,2,['src/sig.c']]]);
  // What was listed before stays: the legacy record is still the lead's (fixed-elsewhere), unchanged.
  expect(rows.some(r=>r.number===1&&r.reason==='fixed-elsewhere')).toBe(true);
  expect(pairs(rows).find(r=>r.number===5)!.evidence.published).toEqual({pull:1005,revision:1});
  await c.close();
 }finally{await h.stop()}
},30_000);

// Review of revision 2: the hub's question to people about the legacy record (nudges.ts) accounts the draft `asked`
// while it is open. The pair stays listed meanwhile, at the same episode (no second note), a sibling first published
// while it waits is told, a draft whose fixing record is gone (ready to publish) is not listed, and the answer brings
// no second note.
test('pair-testable through the real backlog and nudge: listed while the hub\'s question about the legacy record is open, told once across its answer',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0},nudges:{waitMs:0}});
 try{
  for(const r of ['triage','fix','review','verify'])h.hub.coord.defineRole(r,'x');
  const now=Date.now();
  const draft=(n:number,files:string[],o:{published?:boolean}={})=>{
   gh.items.get(repo)!.push({number:n,title:`Item ${n}`,labels:[],user});
   const d=h.db.insert('draft',{repo,number:n,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
   const w=h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000,ended_at:now-7900,draft:d.id,draft_rev:1});
   h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:JSON.stringify(files),created_at:now-7900});
   h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:now-7800,ended_at:now-7700,draft:d.id,draft_rev:1,verdict:'approve',origin:'rule'});
   if(o.published){
    const url=`https://github.com/${repo}/pull/${1000+n}`;
    h.db.update('task',{id:w.id},{pull_url:url});
    h.db.update('draft',{id:d.id},{state:'published',pull_url:url,published_rev:1,pull_task:w.id,pushed_sha:sha('c')});
    gh.items.get(repo)!.push({number:1000+n,title:`Fix ${n}`,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:sha('c'),headRef:`kinetic/task-${w.id}`}});
    h.db.insert('item',{repo,number:1000+n,kind:'pr',title:`Fix ${n}`,labels:'[]',state:'open',url,head:sha('c'),updated_at:now});
    h.hub.store.write(emit=>emit('draft.published',`${repo}#${n}`,{repo,number:n,draft:d.id,revision:1,url,kind:'pull_request'},false));
   }
  };
  draft(1,['src/query.c']);
  // The legacy record: an older task of the issue whose pull request (no scope) is taken as fixing it.
  const old=h.hub.coord.open({repo,kind:'issue',number:1,ref:'main',role:'fix',title:'old'}).id;
  h.db.update('task',{id:old},{state:'done',patch:'diff --git a/src/query.c b/src/query.c\n--- a/src/query.c\n+++ b/src/query.c\n@@ -1 +1 @@\n-a\n+b\n',output:'Done.',
   pull_url:`https://github.com/${repo}/pull/2905`,published_at:now-20_000,ended_at:now-20_000});
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:501,name:'n1'}));
  await c.request('ready',{agents:2,projects:[repo],name:'n1',drafts:true,agents_detail:[{name:'claude',state:'ready'}]});
  draft(2,['src/query.c','src/helper.c'],{published:true});
  const rec=reconciler(h.hub.store);
  const drain=async()=>{const p=rec.plan(await h.hub.actions.list(),[]);if(p.changed)h.hub.store.write(emit=>rec.write(emit,p));return p};
  const reason=async()=>(await h.hub.backlog.list()).accounted.find(a=>a.number===1)?.reason;
  const listed=async()=>pairs(await h.hub.actions.list()).map(r=>[r.number,r.evidence.sibling.number,r.id]);
  expect(await reason()).toBe('fixed-elsewhere');
  const before=pairs((await drain()).follow_ups);
  expect(before.map(f=>[f.number,f.evidence.sibling.number])).toEqual([[1,2]]);
  expect(notes(h)).toHaveLength(1);
  // The hub asks people about the record (seen once, then asked): the draft is accounted asked, the pair stays.
  const b=await h.hub.backlog.list();
  h.hub.nudges.backlog(1,b.accounted);h.hub.nudges.backlog(1,b.accounted);
  const q=events(h,'room.message').filter(e=>e.subject===`#${repo}/1`&&e.kind==='question'&&e.about==='fixed-elsewhere');
  expect(q).toHaveLength(1);
  expect(await reason()).toBe('asked');
  expect(await listed()).toEqual([[1,2,before[0]!.id]]);
  await drain();
  expect(notes(h)).toHaveLength(1);
  // A sibling first published while the question waits: told.
  draft(4,['src/query.c'],{published:true});
  expect(pairs((await drain()).follow_ups).map(f=>[f.number,f.evidence.sibling.number,f.new])).toEqual([[1,2,false],[1,4,true]]);
  expect(notes(h)).toHaveLength(2);
  // The record gone while the question is still open: the draft may be ready to publish, so nothing is listed.
  h.db.update('task',{id:old},{closed_at:Date.now()});
  expect(await reason()).toBe('asked');
  expect(await listed()).toEqual([]);
  await drain();
  h.db.update('task',{id:old},{closed_at:null});
  // A person answers "Leave it": the draft waits on the record again, and the pairs come back with no second note.
  const lead=createToken(h.db,'morsel',Date.now(),'brain');
  await h.tool(lead,'room_post',{room:`#${repo}/1`,kind:'answer',reply_to:q[0]!.seq,text:'Leave it'});
  expect(await reason()).toBe('fixed-elsewhere');
  expect((await listed()).map(r=>[r[0],r[1]])).toEqual([[1,2],[1,4]]);
  const after=pairs((await drain()).follow_ups);
  expect(after.map(f=>[f.evidence.sibling.number,f.new])).toEqual([[2,false],[4,false]]);
  expect((await drain()).changed).toBe(false);
  // Each pair told once in all: whatever else a drain lists (the record's own action, told again after its question
  // is answered), no note says a pair is new again.
  expect(notes(h).map(n=>n.text.match(/pair-testable \(new\)/g)?.length??0)).toEqual([1,1,...notes(h).slice(2).map(()=>0)]);
  // Never in the item's room (the record's own action may be: that is not this notice).
  expect(events(h,'room.message').filter(m=>m.action&&String(m.text).includes('pair-testable'))).toHaveLength(0);
  await c.close();
 }finally{await h.stop()}
},30_000);

// Review of revision 3: while the hub's question about the record stays open, an action that clears the record for
// publication without answering it (draft_waive, a draft_consolidate pinning it as a source) leaves the draft ready
// to publish, and nothing is listed; a record that still blocks (another one, or a pinned source no longer open)
// keeps the pair at its episode. The pair is listed exactly while draft_status has a fixed-elsewhere blocker.
const fixedBlockers=async(h:StartedHub,token:string,number:number)=>
 ((await h.tool(token,'draft_status',{repo,number})).blockers as {kind:string,pull_url?:string}[]).filter(b=>b.kind==='fixed-elsewhere').map(b=>b.pull_url).sort();
const sibling=(h:StartedHub,gh:Gh,n:number,files:string[])=>{
 const now=Date.now();
 gh.items.get(repo)!.push({number:n,title:`Item ${n}`,labels:[],user});
 const d=h.db.insert('draft',{repo,number:n,base_ref:'main',state:'open',created_at:now,updated_at:now});
 const w=h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now,ended_at:now,draft:d.id,draft_rev:1});
 h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:JSON.stringify(files),created_at:now});
 h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:now,ended_at:now,draft:d.id,draft_rev:1,verdict:'approve',origin:'rule'});
 const url=`https://github.com/${repo}/pull/${1000+n}`;
 h.db.update('task',{id:w.id},{pull_url:url});
 h.db.update('draft',{id:d.id},{state:'published',pull_url:url,published_rev:1,pull_task:w.id,pushed_sha:sha('c')});
 gh.items.get(repo)!.push({number:1000+n,title:`Fix ${n}`,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:sha('c'),headRef:`kinetic/task-${w.id}`}});
 h.db.insert('item',{repo,number:1000+n,kind:'pr',title:`Fix ${n}`,labels:'[]',state:'open',url,head:sha('c'),updated_at:now});
 h.hub.store.write(emit=>emit('draft.published',`${repo}#${n}`,{repo,number:n,draft:d.id,revision:1,url,kind:'pull_request'},false));
};

test('pair-testable while the record question is open: a draft_waive with another record still blocking, then none; listed exactly while draft_status is blocked',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','README.md':'# Project\n'}});
 gh.items.get(repo)!.push({number:6,title:'(as \'bool 0Ni) returns true',labels:[],user});
 const h=await startHub({fake:gh,operators:['boss'],autofill:false,backlog:{refreshMs:0,minMs:0},nudges:{waitMs:0},publish:{delays:[30,30,30,30]}});
 try{
  for(const r of ['triage','verify'])h.hub.coord.defineRole(r,'x');
  h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all',drafts:true});
  const lead=createToken(h.db,'morsel',Date.now(),'brain'),operator=createToken(h.db,'boss-token',Date.now(),'operator');
  const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
  const next=async(output:string,patch='')=>{
   const a=await c.next('task.assign');
   await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
   await h.hub.publish.idle();await Bun.sleep(20);
   return Number(a.task);
  };
  const issue6=()=>gh.items.get(repo)!.find(i=>i.number===6)!;
  // #1000, Kinetic's documentation fix of #6, published, merged, closing the issue; then reopened with a new goal.
  await give(h,repo,6,'fix');
  const fixed=await next('Documented it.\nSCOPE: fix',diff('README.md','# Project','# Project: a null casts to true'));
  await next('Checked.\nRAN: bun test, 3 pass\nVERDICT: approve');
  await h.tool(lead,'draft_publish',{repo,number:6,why:'Approved.'});
  await h.hub.publish.idle();
  const branch=`kinetic/task-${fixed}`,pull=(n:number)=>`https://github.com/${repo}/pull/${n}`;
  gh.items.get(repo)!.push({number:1000,title:'Fix #6',labels:[],user:{id:99,login:'kinetic[bot]'},state:'closed',body:`Fixes #6.\n\n<!-- kinetic:task:${fixed} -->`,pr:{head:gh.refs.get(`${repo} ${branch}`)!,headRef:branch,merged:true}});
  await h.webhook('pull_request',gh.payload('closed',repo,1000));
  gh.timelines.set(`${repo}#6`,[{event:'cross-referenced',source:{issue:{number:1000,state:'closed',body:`Fixes #6.\n\n<!-- kinetic:task:${fixed} -->`,html_url:pull(1000),
   pull_request:{merged_at:'2026-12-01T00:00:00Z'},repository:{full_name:repo}}}}]);
  issue6().state='closed';await h.webhook('issues',gh.payload('closed',repo,6));
  issue6().state='open';await h.webhook('issues',gh.payload('reopened',repo,6,{sender:{id:42,login:'maintainer'}}));
  // The new draft, approved: blocked by the merged fix.
  await give(h,repo,6,'fix');
  await next('Changed the cast.\nSCOPE: fix',diff('src/a.ts','export const a=1;','export const a=2;'));
  await next('Checked.\nRAN: bun test, 3 pass\nVERDICT: approve');
  expect(await fixedBlockers(h,lead,6)).toEqual([pull(1000)]);
  await Bun.sleep(5);
  sibling(h,gh,7,['src/a.ts']);
  const rec=reconciler(h.hub.store);
  const drain=async()=>{const p=rec.plan(await h.hub.actions.list(),[]);if(p.changed)h.hub.store.write(emit=>rec.write(emit,p));return p};
  const reason=async()=>(await h.hub.backlog.list()).accounted.find(a=>a.number===6)?.reason;
  const listed=async()=>pairs(await h.hub.actions.list()).map(r=>[r.number,r.evidence.sibling.number,r.id]);
  const told=()=>notes(h).reduce((n,m)=>n+(m.text.match(/pair-testable \(new\)/g)?.length??0),0);
  expect(await reason()).toBe('fixed-elsewhere');
  const before=pairs((await drain()).follow_ups);
  expect(before.map(f=>[f.number,f.evidence.sibling.number])).toEqual([[6,7]]);
  expect(told()).toBe(1);
  // The hub asks people about #1000 (seen once, then asked): the draft is accounted asked, the pair stays.
  const b=await h.hub.backlog.list();
  h.hub.nudges.backlog(1,b.accounted);h.hub.nudges.backlog(1,b.accounted);
  expect(events(h,'room.message').filter(e=>e.subject===`#${repo}/6`&&e.kind==='question'&&e.about==='fixed-elsewhere')).toHaveLength(1);
  expect(await reason()).toBe('asked');
  expect(await listed()).toEqual([[6,7,before[0]!.id]]);
  // Mixed: a legacy record appears beside it, and an operator waives #1000 without answering the question. The
  // legacy one still blocks: the pair stays at its episode, with no second note.
  const legacy=h.db.insert('task',{repo,kind:'issue',number:6,ref:'main',role:'fix',title:'old',state:'done',created_at:Date.now()-20_000,ended_at:Date.now()-20_000,pull_url:pull(2905)}).id;
  await h.tool(operator,'draft_waive',{task:String(fixed),pull_url:pull(1000),why:'Reopened: the cast is to change, which #1000 only documented.'});
  expect(await reason()).toBe('asked');
  expect(await fixedBlockers(h,lead,6)).toEqual([pull(2905)]);
  expect(await listed()).toEqual([[6,7,before[0]!.id]]);
  await drain();
  expect(told()).toBe(1);
  // The legacy record gone: only the waived one is left, the draft is ready to publish, and nothing is listed, also
  // for a sibling first published now.
  h.db.update('task',{id:legacy},{closed_at:Date.now()});
  expect(await reason()).toBe('asked');
  expect(await h.tool(lead,'draft_status',{repo,number:6})).toMatchObject({ready:true,blockers:[]});
  expect(await listed()).toEqual([]);
  sibling(h,gh,8,['src/a.ts']);
  expect(await listed()).toEqual([]);
  expect(pairs((await drain()).follow_ups)).toEqual([]);
  expect(told()).toBe(1);
  expect(events(h,'room.message').filter(m=>m.action&&String(m.text).includes('pair-testable'))).toHaveLength(0);
  await c.close();
 }finally{await h.stop()}
},30_000);

test('pair-testable while the record question is open: a consolidation pinning the record and a new approval clear it; a pin no longer open blocks again at the same episode',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0},nudges:{waitMs:0}});
 try{
  for(const r of ['triage','fix','review','verify'])h.hub.coord.defineRole(r,'x');
  const now=Date.now();
  gh.items.get(repo)!.push({number:1,title:'Item 1',labels:[],user});
  const d=h.db.insert('draft',{repo,number:1,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
  const w=h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000,ended_at:now-7900,draft:d.id,draft_rev:1});
  h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:JSON.stringify(['src/query.c']),created_at:now-7900});
  const review=(at:number)=>h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'review',title:'r',state:'done',created_at:at,ended_at:at+100,draft:d.id,draft_rev:1,verdict:'approve',origin:'rule'});
  review(now-7800);
  // The record: an older task of Kinetic's whose open pull request #900 (no scope) is taken as fixing the issue.
  const at=now-86_400_000;
  const old=h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'fix',title:'older',state:'done',created_at:at,ended_at:at,output:'Fixed.',
   pull_url:`https://github.com/${repo}/pull/900`}).id;
  h.db.insert('attempt',{task:old,n:1,node:'n',account:10,login:'dave',assigned_at:at,outcome:'done',entries:2});
  gh.kineticPull(repo,900,`kinetic/task-${old}`,[{message:`Fix #1: older attempt\n\nKinetic fix task ${old}, written by volunteer coding agents.\n\nCo-authored-by: dave <10+dave@users.noreply.github.com>`}],{title:'Fix #1: older attempt'});
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:501,name:'n1'}));
  await c.request('ready',{agents:2,projects:[repo],name:'n1',drafts:true,agents_detail:[{name:'claude',state:'ready'}]});
  const lead=createToken(h.db,'morsel',Date.now(),'brain');
  sibling(h,gh,2,['src/query.c']);
  const rec=reconciler(h.hub.store);
  const drain=async()=>{const p=rec.plan(await h.hub.actions.list(),[]);if(p.changed)h.hub.store.write(emit=>rec.write(emit,p));return p};
  const reason=async()=>(await h.hub.backlog.list()).accounted.find(a=>a.number===1)?.reason;
  const listed=async()=>pairs(await h.hub.actions.list()).map(r=>[r.number,r.evidence.sibling.number,r.id]);
  const told=()=>notes(h).reduce((n,m)=>n+(m.text.match(/pair-testable \(new\)/g)?.length??0),0);
  expect(await reason()).toBe('fixed-elsewhere');
  const before=pairs((await drain()).follow_ups);
  expect(before.map(f=>[f.number,f.evidence.sibling.number])).toEqual([[1,2]]);
  const b=await h.hub.backlog.list();
  h.hub.nudges.backlog(1,b.accounted);h.hub.nudges.backlog(1,b.accounted);
  expect(events(h,'room.message').filter(e=>e.subject===`#${repo}/1`&&e.kind==='question'&&e.about==='fixed-elsewhere')).toHaveLength(1);
  expect(await reason()).toBe('asked');
  expect(await listed()).toEqual([[1,2,before[0]!.id]]);
  // The lead marks the draft as a consolidation of #900: #900 no longer blocks (a review since the mark does), and
  // nothing is listed. A review given since approves (started before the sibling's publication, so the pair would
  // stand): the draft is ready, nothing is listed.
  await h.tool(lead,'draft_consolidate',{repo,number:1,supersedes:[900],why:'It carries #900\'s work.'});
  expect((await h.tool(lead,'draft_status',{repo,number:1})).blockers.map((b:{kind:string})=>b.kind)).toEqual(['consolidation-unreviewed']);
  expect(await listed()).toEqual([]);
  review(now-7000);
  expect(await h.tool(lead,'draft_status',{repo,number:1})).toMatchObject({ready:true,blockers:[]});
  expect(await reason()).toBe('asked');
  expect(await listed()).toEqual([]);
  await drain();
  sibling(h,gh,4,['src/query.c']);
  expect(await listed()).toEqual([]);
  await drain();
  expect(told()).toBe(1);
  // A stale pin: #900 merged on GitHub. A pinned source that is not open is another fix again, and blocks: the
  // pair comes back with no second note, and the sibling published meanwhile is told once.
  h.db.update('task',{id:old},{merged_at:Date.now()});
  expect(await fixedBlockers(h,lead,1)).toEqual([`https://github.com/${repo}/pull/900`]);
  expect((await listed()).map(r=>[r[0],r[1]])).toEqual([[1,2],[1,4]]);
  expect(pairs((await drain()).follow_ups).map(f=>[f.evidence.sibling.number,f.new])).toEqual([[2,false],[4,true]]);
  expect(told()).toBe(2);
  expect((await drain()).changed).toBe(false);
  await c.close();
 }finally{await h.stop()}
},30_000);

// A question to people that is not about the record (here the lead's decision) leaves the draft asked, and nothing is
// listed for it: only the hub's question about the record keeps the pair.
test('pair-testable: an unrelated open question on the item lists nothing, though a record blocks it',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 try{
  for(const r of ['triage','fix','review','verify'])h.hub.coord.defineRole(r,'x');
  const now=Date.now();
  gh.items.get(repo)!.push({number:1,title:'Item 1',labels:[],user});
  const d=h.db.insert('draft',{repo,number:1,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
  const w=h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000,ended_at:now-7900,draft:d.id,draft_rev:1});
  h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:JSON.stringify(['src/query.c']),created_at:now-7900});
  h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'review',title:'r',state:'done',created_at:now-7800,ended_at:now-7700,draft:d.id,draft_rev:1,verdict:'approve',origin:'rule'});
  h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'fix',title:'old',state:'done',created_at:now-20_000,ended_at:now-20_000,pull_url:`https://github.com/${repo}/pull/2905`});
  await h.hub.start();
  sibling(h,gh,2,['src/query.c']);
  const reason=async()=>(await h.hub.backlog.list()).accounted.find(a=>a.number===1)?.reason;
  expect(await reason()).toBe('fixed-elsewhere');
  expect(pairs(await h.hub.actions.list()).map(r=>[r.number,r.evidence.sibling.number])).toEqual([[1,2]]);
  h.hub.store.write(emit=>emit('room.message',`#${repo}/1`,{from:{kind:'brain',name:'hub'},kind:'question',mentions:['operators','maintainers'],about:'lead-decides',text:'What next?'},false));
  expect(await reason()).toBe('asked');
  expect(pairs(await h.hub.actions.list())).toEqual([]);
 }finally{await h.stop()}
},30_000);
