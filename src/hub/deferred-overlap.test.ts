import {expect,test} from 'bun:test';
import {LEAD_WIRE} from '../shared/bus';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// #152: an item the lead deferred until another over a shared file, whose writer is done and whose approved draft is
// published with nothing live on it. The deferral stands; at a drain the lead is told privately, once per publication,
// that it may compare the hunks (lead_actions deferred-overlap). Offline: a fake GitHub, synthetic issues.
const repo='octo/project',other='octo/other',user={id:42,login:'maintainer'};
type Gh=ReturnType<typeof fakeGitHub>;
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']})
 .map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const notes=(h:StartedHub)=>events(h,'room.message').filter(m=>m.reconcile);
// Every @lead notice the hub wrote, whatever wrote it.
const mentions=(h:StartedHub)=>events(h,'room.message').filter(m=>m.from?.name==='hub'&&(m.mentions??[]).includes('lead'));
const opened=(h:StartedHub)=>events(h,'hub.actionable').filter(e=>e.reason==='deferred-overlap');
const overlapsIn=(rec:any)=>rec.follow_ups.filter((f:any)=>f.reason==='deferred-overlap');
async function until(f:()=>boolean,ms=8000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const settle=()=>Bun.sleep(300);
const diff=(path:string,from:string,to:string)=>`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const opts=(gh:Gh,db?:StartedHub['db'])=>({fake:gh,...db?{db}:{},autofill:false as const,backlog:{refreshMs:0,minMs:0},idle:{delayMs:20,quietMs:0}});
// What the notice must never do: open, give, release, publish or merge, or change the deferral.
const work=(h:StartedHub)=>({tasks:h.db.count('task',{}),plans:h.db.count('plan',{}),holds:h.db.count('pr_hold',{}),
 turns:h.db.find('backlog_turn',{},{order:'number'}),
 acts:h.db.find<{type:string}>('event',{},{cols:['type']}).filter(e=>/^(draft\.(published|released|round)|pr\.released|action\.|item\.(merged|given)|task\.(assign|opened|created))/.test(e.type)).length});
const triage=(h:StartedHub,gh:Gh,r:string,n:number,paths:string[])=>{
 gh.items.get(r)!.push({number:n,title:`Item ${n}`,labels:[],user});
 const now=Date.now();
 h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'triage',title:'t',state:'done',created_at:now-20_000,ended_at:now-19_000,output:`PATHS: ${paths.join(', ')}\nACCEPT: it works`});
};
async function node(h:StartedHub,agents:number){
 const c=await h.connect(h.pairNode({login:'alice',id:501,name:'n1'}));
 await c.request('ready',{agents,projects:[repo,other],name:'n1',drafts:true,agents_detail:[{name:'claude',state:'ready'}]});
 return c;
}
async function done(h:StartedHub,c:BusClient,output:string,patch=''){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch});
 await h.hub.publish.idle();
 return a;
}

test('published overlap: one private follow-up and note at the drain; nothing given; no repeat on ack, re-defer or restart; a writer on A ends it; a new publication is a new episode',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n','src/b.ts':'export const b=1;\n'}});
 let h=await startHub(opts(gh));
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
  triage(h,gh,repo,1,['src/a.ts']);            // A
  triage(h,gh,repo,2,['src/a.ts','src/c.ts']); // B: shares src/a.ts with A
  await h.hub.start();
  const lead=h.token('brain');
  const brain=await h.connect(lead);
  await brain.request('subscribe',{topics:['capacity']});
  // A's writer runs; the lead defers B until A over the shared file.
  await h.tool(lead,'item_give',{repo,number:1,role:'fix',why:'Triage planned it.'});
  const c=await node(h,2);
  const fix=await c.next('task.assign');
  const said=await h.tool(lead,'backlog_decide',{decisions:[{repo,number:2,decision:'defer',until:['#1'],why:'The same file; after #1.'}]}) as any;
  expect(said.decisions).toEqual([{repo,number:2,next_role:'fix',decision:'defer',until:[`${repo}#1`]}]);
  await c.request('task.done',{task:fix.task,attempt:fix.attempt,output:'Fixed.',patch:diff('src/a.ts','export const a=1;','export const a=2;')});
  await h.hub.publish.idle();
  // Its review approves; the draft is approved, not published: the deferral is a wait, nothing to tell.
  await done(h,c,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve');
  await settle();
  expect(opened(h)).toEqual([]);
  expect(notes(h)).toEqual([]);
  const recs0=events(h,'hub.reconcile').length;
  // The lead publishes it: A's pull request is open, no live task on A.
  const out=await h.tool(lead,'draft_publish',{repo,number:1,why:'Approved.'}) as any;
  expect(out).toMatchObject({published:true,kind:'pull_request',revision:1});
  const pull=gh.pulls[0]!;
  gh.items.get(repo)!.push({number:pull.number,title:pull.title,body:pull.body,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:gh.refs.get(`${repo} ${pull.head}`)!,headRef:pull.head}});
  const before=work(h);
  await until(()=>notes(h).length>=1);
  await settle();

  const rec=events(h,'hub.reconcile').at(-1);
  expect(events(h,'hub.reconcile').length).toBeGreaterThan(recs0);
  expect(h.db.get<{public:number}>('event',{seq:rec.seq},{cols:['public']})!.public).toBe(0);
  const [f]=overlapsIn(rec);
  expect(overlapsIn(rec)).toHaveLength(1);
  expect(f).toMatchObject({repo,number:2,reason:'deferred-overlap',new:true,evidence:{deferred_until:[{number:1,pull:pull.number,revision:1,paths:['src/a.ts']}]}});
  expect(f.next).toContain('deferral still stands');
  expect(rec.waits.items).not.toContainEqual(expect.objectContaining({number:2}));
  // One note, in the private follow-ups room only; no wake in the item's room.
  const [n]=notes(h);
  expect(notes(h)).toHaveLength(1);
  expect(n).toMatchObject({subject:`#lead/follow-ups/${repo}`,for:LEAD_WIRE,mentions:['lead'],kind:'note',reconcile:rec.seq});
  expect(n.text).toContain(`#2: deferred-overlap (new), lead_actions #${f.id}. Deferred until #1, published as #${pull.number} (revision 1) with no live work, which shares src/a.ts. The deferral stands.`);
  expect(h.db.get<{public:number,task:number|null}>('room',{name:n.subject},{cols:['public','task']})).toEqual({public:0,task:null});
  expect(h.db.get<{public:number}>('event',{seq:n.seq},{cols:['public']})!.public).toBe(0);
  expect(mentions(h)).toEqual(notes(h));
  expect(events(h,'room.message').filter(m=>(m.subject===`#${repo}/2`||m.subject===`#${repo}`)&&(m.action||(m.mentions??[]).includes('lead')))).toEqual([]);
  // Nothing opened, given, released or published; the deferral row is as it was.
  expect(work(h)).toEqual(before);
  expect(h.db.get<{decision:string}>('backlog_turn',{repo,number:2})).toMatchObject({decision:'defer'});
  expect((await h.tool(lead,'backlog',{}) as any).decided.map((d:any)=>d.number)).toEqual([2]);

  // An ack, another check, a re-defer by the lead: no news.
  h.hub.actions.ack(f.id,'lead');
  h.hub.idleWatch.look();
  await settle();
  await h.tool(lead,'backlog_decide',{decisions:[{repo,number:2,decision:'defer',until:['#1'],why:'Still after #1.'}]});
  h.hub.idleWatch.look();
  await settle();await settle();
  expect(notes(h)).toHaveLength(1);
  expect(opened(h)).toHaveLength(1);
  expect(mentions(h)).toHaveLength(1);
  await brain.close();await c.close();

  // A restart replays what was told.
  await h.stop();
  h=await startHub(opts(gh,h.db));
  h.hub.rules.define('gate',{on:'draft.revised',roles:[{role:'review'}]});
  await h.hub.start();
  const c2=await node(h,2);
  await settle();await settle();
  expect(notes(h)).toHaveLength(1);
  expect(opened(h)).toHaveLength(1);
  expect((await h.hub.actions.list()).find(x=>x.id===f.id)).toMatchObject({acknowledged:true,reason:'deferred-overlap'});

  // A writer starts on A again: the episode ends at once, and nothing is told while it runs.
  await h.tool(lead,'item_give',{repo,number:1,role:'fix',why:'Bring it up.'});
  const w=await c2.next('task.assign');
  await until(()=>events(h,'hub.action_end').some(e=>e.id===f.id));
  await settle();
  expect((await h.hub.actions.list()).filter(x=>x.reason==='deferred-overlap')).toEqual([]);
  expect(notes(h)).toHaveLength(1);
  // Revision 2 still touches src/a.ts; approved but not published yet: a wait.
  await c2.request('task.done',{task:w.task,attempt:w.attempt,output:'More.',patch:diff('src/a.ts','export const a=1;','export const a=3;')+diff('src/b.ts','export const b=1;','export const b=2;')});
  await h.hub.publish.idle();
  await done(h,c2,'Sound.\nRAN: bun test, 12 pass\nVERDICT: approve');
  await settle();await settle();
  expect(opened(h)).toHaveLength(1);
  expect(notes(h)).toHaveLength(1);
  // Published as a commit on the same pull request: a new episode, one note.
  expect(await h.tool(lead,'draft_publish',{repo,number:1,why:'Approved again.'})).toMatchObject({published:true,kind:'commit',revision:2});
  await until(()=>notes(h).length>=2);
  await settle();
  expect(opened(h)).toHaveLength(2);
  const f2=overlapsIn(events(h,'hub.reconcile').at(-1))[0];
  expect(f2.id).not.toBe(f.id);
  expect(f2).toMatchObject({number:2,new:true,evidence:{deferred_until:[{number:1,pull:pull.number,revision:2,paths:['src/a.ts']}]}});
  expect(notes(h)).toHaveLength(2);
  expect(mentions(h)).toEqual(notes(h));
  await c2.close();
 }finally{await h.stop()}
},30_000);

// A draft of issue n, one revision per list of files, each written and approved; published at revision `published`
// as pull request `pull` (draft.published as publish.ts writes it), or not.
function draft(h:StartedHub,gh:Gh,r:string,n:number,revs:string[][],o:{published?:number,pull?:number,pending?:number}={}){
 const now=Date.now();
 const d=h.db.insert('draft',{repo:r,number:n,base_ref:'main',state:'open',created_at:now-9000,updated_at:now-9000});
 revs.forEach((files,i)=>{
  const w=h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000+i*10,ended_at:now-7900+i*10,draft:d.id,draft_rev:i+1});
  h.db.insert('draft_revision',{draft:d.id,n:i+1,task:w.id,attempt:1,patch:'x',files:JSON.stringify(files),created_at:now-7900+i*10});
  h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:now-7800+i*10,ended_at:now-7700+i*10,draft:d.id,draft_rev:i+1,verdict:'approve'});
  if(o.published===i+1&&o.pull){
   const url=`https://github.com/${r}/pull/${o.pull}`;
   h.db.update('task',{id:w.id},{pull_url:url});
   h.db.update('draft',{id:d.id},{state:'published',pull_url:url,published_rev:i+1,pull_task:w.id,pushed_sha:'c'.repeat(40),...o.pending?{pending_rev:o.pending,pending_sha:'d'.repeat(40)}:{}});
   gh.items.get(r)!.push({number:o.pull,title:`Fix #${n}`,labels:[],user:{id:99,login:'kinetic[bot]'},pr:{head:'c'.repeat(40),headRef:`kinetic/task-${w.id}`}});
   h.hub.store.write(emit=>emit('draft.published',`${r}#${n}`,{repo:r,number:n,draft:d.id,revision:i+1,url,kind:'pull_request'},false));
  }
 });
 return d.id;
}
const waiting=(h:StartedHub,r:string,n:number,role='fix',kind:'issue'|'pr'='issue')=>
 h.db.insert('task',{repo:r,kind,number:n,ref:'main',role,title:'w',state:'waiting',created_at:Date.now()}).id;

test('no notice for live work on A, an unpublished, pending or newer revision, another prerequisite in flight, a time, a blocked, planned, skipped or busy B, or no overlap; several items and prerequisites; a public room takes none; a writer on B ends its episode',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.addRepo(9,{id:101,full_name:other});
 const h=await startHub(opts(gh));
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  const p=(n:number)=>`src/p${n}.ts`;
  // Each pair: A at n (published unless said), B at n+1 sharing A's file.
  const pair=(a:number,b:number,o:{revs?:string[][],published?:number|null,pending?:number,bPaths?:string[],r?:string}={})=>{
   const r=o.r??repo;
   triage(h,gh,r,a,[p(a)]);triage(h,gh,r,b,o.bPaths??[p(a),`src/own${b}.ts`]);
   draft(h,gh,r,a,o.revs??[[p(a)]],o.published===null?{}:{published:o.published??1,pull:1000+a,pending:o.pending});
  };
  pair(10,11);                                    // told
  triage(h,gh,repo,42,[p(10),'src/own42.ts']);    // a second item deferred until #10: told
  pair(12,13);waiting(h,repo,12);                 // a live writer on A
  pair(14,15);waiting(h,repo,1014,'review','pr'); // a live round on A's pull request
  pair(16,17,{published:null});                   // approved, not published
  pair(18,19,{revs:[[p(18)],[p(18)]]});           // revision 2 newer than the published 1
  pair(43,44,{pending:2,revs:[[p(43)],[p(43)]]}); // revision 2 being published
  pair(20,21);triage(h,gh,repo,22,['src/z22.ts']);waiting(h,repo,22); // B waits for #20 and #22, in flight
  pair(24,25);                                    // the defer has a time
  pair(26,27);gh.items.get(repo)!.push({number:28,title:'Item 28',labels:[],user});waiting(h,repo,28,'review'); // B graph-blocked by #28, in flight
  pair(29,30);                                    // B planned
  pair(31,32);                                    // B skipped
  pair(33,34);                                    // B busy
  pair(35,36,{bPaths:['src/q36.ts']});            // no overlap
  pair(37,38);triage(h,gh,repo,39,['src/r39.ts']);draft(h,gh,repo,39,[['src/r39.ts']],{published:1,pull:1039}); // two prerequisites, one shares
  pair(1,2,{r:other});                            // told, but its follow-ups room is public
  h.db.insert('room',{name:`#lead/follow-ups/${other}`,public:1,task:null,created_at:Date.now()});
  const elsewhere=waiting(h,repo,99,'review');gh.items.get(repo)!.push({number:99,title:'Elsewhere',labels:[],user});
  await h.hub.start();
  const lead=h.token('brain');
  const later=new Date(Date.now()+2*3600_000).toISOString().slice(0,16)+'Z';
  const defer=(r:string,number:number,until:string[])=>({repo:r,number,decision:'defer',until,why:'The same file.'});
  const said=await h.tool(lead,'backlog_decide',{decisions:[defer(repo,11,['#10']),defer(repo,42,['#10']),defer(repo,13,['#12']),defer(repo,15,['#14']),defer(repo,17,['#16']),
   defer(repo,19,['#18']),defer(repo,44,['#43']),defer(repo,21,['#20','#22']),defer(repo,25,['#24',later]),defer(repo,27,['#26']),defer(repo,30,['#29']),
   {repo,number:32,decision:'skip',why:'Not wanted.'},defer(repo,34,['#33']),defer(repo,36,['#35']),defer(repo,38,['#37','#39'])]}) as any;
  expect(JSON.stringify(said)).not.toContain('error');
  expect((await h.tool(lead,'backlog_decide',{decisions:[defer(other,2,['#1'])]}) as any).decisions[0].error).toBeUndefined();
  await h.tool(lead,'link',{from:`${repo}#28`,to:`${repo}#27`,kind:'blocks',why:'needs it first'});
  await h.tool(lead,'item_plan',{repo,number:30,role:'fix',why:'after the other review',after:[`task:${elsewhere}`]});
  waiting(h,repo,34,'review');
  const turns=h.db.find('backlog_turn',{},{order:'number'});
  const a=await node(h,2);
  await until(()=>events(h,'hub.reconcile').length>=1);
  await settle();await settle();

  const rec=events(h,'hub.reconcile').at(-1);
  expect(overlapsIn(rec).map((f:any)=>[f.repo,f.number]).sort()).toEqual([[other,2],[repo,11],[repo,38],[repo,42]]);
  expect(rec.follow_ups.filter((f:any)=>f.reason!=='deferred-overlap')).toEqual([]);
  const by=(n:number)=>overlapsIn(rec).find((f:any)=>f.repo===repo&&f.number===n);
  expect(by(11).evidence).toEqual({deferred_until:[{number:10,pull:1010,revision:1,paths:[p(10)]}]});
  expect(by(42).evidence).toEqual({deferred_until:[{number:10,pull:1010,revision:1,paths:[p(10)]}]});
  // Both prerequisites are published with nothing live; only the one that shares a path is named.
  expect(by(38).evidence).toEqual({deferred_until:[{number:37,pull:1037,revision:1,paths:[p(37)]}]});
  // The others stay waits.
  const waits=Object.fromEntries(rec.waits.items.map((w:any)=>[w.number,w.reason]));
  expect(waits).toMatchObject({13:'decided',15:'decided',17:'decided',19:'decided',44:'decided',21:'decided',25:'decided',27:'blocked',30:'planned',32:'decided',34:'in-flight',36:'decided'});
  // One note, for the project with a private room; none in the public one or anywhere else.
  expect(notes(h).map(n=>n.subject)).toEqual([`#lead/follow-ups/${repo}`]);
  expect(mentions(h)).toEqual(notes(h));
  const text=notes(h)[0].text;
  for(const n of [11,38,42])expect(text).toContain(`#${n}: deferred-overlap (new)`);
  expect(text).not.toContain(other);
  // Nothing given; no decision changed.
  expect(h.db.find('backlog_turn',{},{order:'number'})).toEqual(turns);
  expect(events(h,'item.given')).toEqual([]);

  // A writer starts on #42 before the next drain: its episode ends, and nothing more is told.
  const told=mentions(h).length;
  waiting(h,repo,42);
  h.hub.store.write(emit=>emit('item.labeled',`${repo}#42`,{repo,number:42},false));
  h.hub.idleWatch.look();
  await until(()=>!overlapsIn(events(h,'hub.reconcile').at(-1)).some((f:any)=>f.number===42));
  await settle();
  expect((await h.hub.actions.list()).filter(x=>x.reason==='deferred-overlap').map(x=>[x.repo,x.number]).sort()).toEqual([[other,2],[repo,11],[repo,38]]);
  expect(mentions(h)).toHaveLength(told);
  await a.close();
 }finally{await h.stop()}
},30_000);

test('A\'s draft closed: the deferral ends by itself and B is back in the backlog with was; no reassessment notice',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub(opts(gh));
 try{
  for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,'x');
  triage(h,gh,repo,1,['src/a.ts']);triage(h,gh,repo,2,['src/a.ts']);
  const d=draft(h,gh,repo,1,[['src/a.ts']],{published:1,pull:1001});
  await h.hub.start();
  const lead=h.token('brain');
  await h.tool(lead,'backlog_decide',{decisions:[{repo,number:2,decision:'defer',until:['#1'],why:'The same file.'}]});
  expect((await h.hub.actions.list()).map(x=>x.reason)).toEqual(['deferred-overlap']);
  h.db.update('draft',{id:d},{state:'closed'});
  h.hub.store.write(emit=>emit('draft.closed',`${repo}#1`,{repo,number:1,draft:d},false));
  expect(await h.hub.actions.list()).toEqual([]);
  const b=await h.tool(lead,'backlog',{}) as any;
  expect(b.entries.find((e:any)=>e.number===2)).toMatchObject({next_role:'fix',was:{decision:'defer',until:[`${repo}#1`]}});
  expect(mentions(h)).toEqual([]);
 }finally{await h.stop()}
});
