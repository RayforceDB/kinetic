import {expect,test} from 'bun:test';
import {LEAD_WIRE} from '../shared/bus';
import {fakeGitHub,startHub,type StartedHub} from './testing';

// #141: what the lead gets when the queue drains, on a fresh hub with the default lead setup.
const repo='octo/project',other='octo/other',user={id:9,login:'frank'};
const events=(h:StartedHub,type:string)=>h.db.find<{seq:number,subject:string,data:string}>('event',{type},{order:'seq',cols:['seq','subject','data']})
 .map(e=>({seq:e.seq,subject:e.subject,...JSON.parse(e.data)}));
const notes=(h:StartedHub)=>events(h,'room.message').filter(m=>m.reconcile);
// Every @lead notice the hub wrote, whatever wrote it (lead_actions' wakes, draft.behind, plans, the reconciliation):
// one change is one of them.
const mentions=(h:StartedHub)=>events(h,'room.message').filter(m=>m.from?.name==='hub'&&(m.mentions??[]).includes('lead'));
async function until(f:()=>boolean,ms=5000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
// Long enough for a check after the last event (delayMs 20) and the lead_actions scan it reads.
const settle=()=>Bun.sleep(300);
const opts=(gh:ReturnType<typeof fakeGitHub>,db?:StartedHub['db'])=>({fake:gh,...db?{db}:{},autofill:false as const,backlog:{refreshMs:0,minMs:0},idle:{delayMs:20,quietMs:0}});

// Case A: a triage with two ACCEPT lines and a later writer whose pull request merged as a part, the issue open.
function residual(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,r:string,n:number,pull:number){
 const now=Date.now();
 gh.items.get(r)!.push({number:n,title:'Slow conditional chains',labels:[],user});
 h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'triage',title:'t',state:'done',created_at:now-10_000,ended_at:now-9000,
  output:'PATHS: src/a.c\nACCEPT: deep case fast\nACCEPT: shallow case fast'});
 return h.db.insert('task',{repo:r,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-8000,ended_at:now-7000,
  output:'Done: deep case fast holds (bench 3x). SCOPE: partial',pull_url:`https://github.com/${r}/pull/${pull}`,merged_at:now-6000,scope:'part'});
}
// Case B: an approved draft held from publication.
function heldDraft(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,n:number){
 const now=Date.now();
 gh.items.get(repo)!.push({number:n,title:'Grouped nested select',labels:[],user});
 const d=h.db.insert('draft',{repo,number:n,base_ref:'main',state:'open',created_at:now-5000,updated_at:now-5000});
 const w=h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-5000,ended_at:now-4900,draft:d.id,draft_rev:1});
 h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:'["src/a.c"]',created_at:now-4900});
 h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:now-4800,ended_at:now-4700,draft:d.id,draft_rev:1,verdict:'approve'});
 h.db.insert('pr_hold',{repo,number:n,by:'lead',by_kind:'lead',why:'check current dev before publication',at:now-4600});
 return d.id;
}
// As stale-drafts.ts writes it from the webhook: its @lead note in the draft's issue room, and draft.behind.
const behind=(h:StartedHub,n:number,draft:number,revision:number,merged:number)=>h.hub.store.write(emit=>{
 emit('room.message',`#${repo}/${n}`,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',mentions:['lead'],for:LEAD_WIRE,text:`@lead #${merged} was merged into main and changes src/a.c`},false);
 emit('draft.behind',`${repo}#${n}`,{repo,number:n,draft,revision,merged:{repo,number:merged},files:['src/a.c']},false);
});
async function node(h:StartedHub,agents=13){
 const A=h.pairNode({login:'alice',id:501,name:'n1'});
 const a=await h.connect(A);
 await a.request('ready',{agents,projects:[repo,other],name:'n1',agents_detail:[{name:'claude',state:'ready'}]});
 return a;
}
const open=(h:StartedHub,n:number,r=repo)=>h.hub.coord.open({repo:r,kind:'issue',number:n,ref:'a'.repeat(40),base:'main',role:'review',title:'last',authorId:42}).id;
// What the reconciliation must never do: open, give, release, publish or merge.
const work=(h:StartedHub)=>({tasks:h.db.count('task',{}),plans:h.db.count('plan',{}),holds:h.db.count('pr_hold',{}),
 drafts:h.db.find<{state:string}>('draft',{},{cols:['state']}).map(d=>d.state),
 acts:h.db.find<{type:string}>('event',{},{cols:['type']}).filter(e=>/^(draft\.(published|released)|pr\.released|action\.|item\.merged|task\.assign)/.test(e.type)).length});

test('drain: one private hub.reconcile and one @lead note with the residual and the overtaken held draft; nothing opened; no repeat on ack, reconnect or restart; a new overlap re-arms one',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.addRepo(9,{id:101,full_name:other});
 let h=await startHub(opts(gh));
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  const part=residual(h,gh,repo,1,2);
  const draft=heldDraft(h,gh,3);
  residual(h,gh,other,1,4);
  await h.hub.start();
  // The merged part's task is upstream of #1 (done): the note counts it, and names no task or plan.
  await h.tool(h.token('linker'),'link',{from:`task:${part.id}`,to:`${repo}#1`,kind:'blocks',why:'the part first'});
  // A merge after the hold changes the draft's files (stale-drafts writes this from the webhook).
  behind(h,3,draft,1,5);
  const brain=await h.connect(h.token('brain'));
  await brain.request('subscribe',{topics:['capacity']});
  // The last task is queued before the node comes, and takes its one agent: the hub is never idle before the drain.
  const t=open(h,7);
  const a=await node(h,1);
  await a.next('task.assign');
  const before=await h.hub.actions.list();
  const residualId=before.find(x=>x.repo===repo&&x.number===1)!.id;
  expect(before.find(x=>x.repo===repo&&x.number===1)!.reason).toBe('lead-decides');
  await settle();
  expect(events(h,'hub.reconcile')).toHaveLength(0);
  const was=work(h);
  await a.request('task.done',{task:String(t),attempt:1,output:'ok',patch:''});
  await until(()=>events(h,'hub.reconcile').length>=1);
  await settle();

  const [rec]=events(h,'hub.reconcile');
  expect(events(h,'hub.reconcile')).toHaveLength(1);
  expect(h.db.get<{public:number}>('event',{seq:rec.seq},{cols:['public']})!.public).toBe(0);
  const mine=rec.follow_ups.filter((f:any)=>f.repo===repo);
  expect(mine.map((f:any)=>[f.number,f.reason])).toEqual([[1,'lead-decides'],[3,'hold-overtaken']]);
  const [A,B]=mine;
  // The existing episode is the same one, with the same reason; the evidence is added.
  expect(A.id).toBe(residualId);
  expect(A.evidence).toMatchObject({part_pulls:[2],unclaimed_accept:['shallow case fast'],accept_total:2});
  expect(A.evidence.criteria.map((c:any)=>c.status)).toEqual(['unknown','unknown']);
  expect(A.next).toContain('scoped writer');
  expect(B.evidence).toMatchObject({merged:[5],revision:1});
  expect(B.detail).toContain('#5 merged after the hold');
  for(const f of mine){expect(f.next).toBeTruthy();expect(Array.isArray(f.upstream)).toBe(true);expect(f.new).toBe(true)}
  const idle=events(h,'hub.idle').at(-1);
  expect(idle.lead_actions).toEqual({open:3,new:3});

  // One note per project, in its own follow-ups room, for the lead's wire; nothing of the other project.
  // Told while agents were busy (a wake, a draft.behind note), the follow-ups are told once more at the drain.
  expect(mentions(h).filter(m=>m.seq>rec.seq)).toEqual(notes(h));
  const ns=notes(h);
  expect(ns.map(n=>n.subject).sort()).toEqual([`#lead/follow-ups/${other}`,`#lead/follow-ups/${repo}`]);
  for(const s of ns)expect(h.db.get<{public:number,task:number|null}>('room',{name:s.subject},{cols:['public','task']})).toEqual({public:0,task:null});
  const n=ns.find(x=>x.subject===`#lead/follow-ups/${repo}`)!;
  expect(n).toMatchObject({for:LEAD_WIRE,mentions:['lead'],kind:'note',reconcile:rec.seq});
  expect(n.text).toContain(`#1: lead-decides (new), lead_actions #${A.id}. #2 merged as a part; 1 of 2 ACCEPT lines`);
  expect(n.text).toContain('Writer reports (unverified): 0 covered, 0 partial, 0 remaining, 2 unknown, 0 conflict');
  expect(n.text).toContain(`#3: hold-overtaken (new), lead_actions #${B.id}. #5 merged since`);
  expect(n.text).toContain('Next: ');
  expect(n.text).toContain('Upstream: none');
  expect(n.text).toContain('Upstream: 1 task or plan.');
  expect(A.upstream).toEqual([{path:[`item:${repo}#1`,`task:${part.id}`],state:'done'}]);
  expect(n.text).not.toMatch(/\b(task|plan)[: ]\d/);
  expect(n.text).not.toContain('octo/other');
  expect(n.text).not.toMatch(/#4(?!\d)/);
  expect(n.text).not.toContain('check current dev');
  expect(n.text).not.toContain('shallow case');
  const o=ns.find(x=>x.subject===`#lead/follow-ups/${other}`)!;
  expect(o.text).toContain('#4 merged as a part');
  expect(o.text).not.toContain('#3:');
  expect(o.text).not.toContain('hold');
  expect(o.text).not.toContain(repo+':');

  // Nothing opened, given, released, published or merged by it.
  expect(work(h)).toEqual(was);

  // An ack, a lead that reconnects, another check: no news.
  h.hub.actions.ack(A.id,'lead');
  await brain.close();
  const again=await h.connect(h.token('brain2'));
  await again.request('subscribe',{topics:['capacity']});
  h.hub.idleWatch.look();
  await settle();
  expect(notes(h)).toHaveLength(2);
  expect(events(h,'hub.reconcile')).toHaveLength(1);
  const quiet=mentions(h).length;
  await again.close();await a.close();

  // A restart replays what was told.
  await h.stop();
  h=await startHub(opts(gh,h.db));
  await h.hub.start();
  const b=await node(h);
  await settle();await settle();
  expect(notes(h)).toHaveLength(2);
  expect(mentions(h)).toHaveLength(quiet);
  expect((await h.hub.actions.list()).find(x=>x.id===A.id)).toMatchObject({acknowledged:true,reason:'lead-decides'});

  // A new overlapping merge after the hold, while agents sit free: a new episode and exactly one notice, the
  // merge's own (draft.behind); the reconciliation lists it privately and does not tell it twice.
  const told=mentions(h).length;
  behind(h,3,draft,1,6);
  await until(()=>events(h,'hub.reconcile').length>1);
  await settle();
  expect(mentions(h)).toHaveLength(told+1);
  expect(notes(h)).toHaveLength(2);
  const rec2=events(h,'hub.reconcile').at(-1);
  const B2=rec2.follow_ups.find((f:any)=>f.number===3&&f.repo===repo);
  expect(B2).toMatchObject({reason:'hold-overtaken',new:true,evidence:{merged:[5,6]}});
  expect(B2.id).not.toBe(B.id);
  expect(B2.notice).toBeGreaterThan(0);
  expect(work(h).holds).toBe(1);
  await b.close();
 }finally{await h.stop()}
});

test('drain: legitimate waits alone tell no @lead note and are listed only as waits',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub(opts(gh));
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  const lead=h.token('brain');
  heldDraft(h,gh,3);                                   // an unchanged hold
  for(const n of [10,11,12,13,14])gh.items.get(repo)!.push({number:n,title:`Item ${n}`,labels:[],user});
  // In-flight work on #10: a task waiting for a person, which nothing runs meanwhile.
  const busy=h.db.insert('task',{repo,kind:'issue',number:10,ref:'main',role:'review',title:'r',state:'waiting',created_at:Date.now()}).id;
  await h.hub.start();
  const t=open(h,7);
  const a=await node(h,2);
  await a.next('task.assign');
  // An open question to a person on #11.
  h.hub.store.write(emit=>emit('room.message',`#${repo}/11`,{from:{kind:'brain',name:'lead'},kind:'question',text:'Which version?',mentions:['erin']},false));
  // A plan on #12 after the work in flight; a blocks edge from #10 to #13; a lead decision on #14.
  await h.tool(lead,'item_plan',{repo,number:12,role:'triage',why:'after the review',after:[`task:${busy}`]});
  await h.tool(lead,'link',{from:`${repo}#10`,to:`${repo}#13`,kind:'blocks',why:'needs it first'});
  await h.tool(lead,'backlog_decide',{decisions:[{repo,number:14,decision:'skip',why:'not wanted'}]});
  // A free agent beside the running #7: reconciled while it runs.
  await until(()=>events(h,'hub.reconcile').length>=1);
  await settle();
  expect(notes(h)).toEqual([]);
  // Then the final drain: nothing new to tell.
  await a.request('task.done',{task:String(t),attempt:1,output:'ok',patch:''});
  await until(()=>h.db.count('attempt',{outcome:null})===0);
  await settle();await settle();
  expect(events(h,'hub.reconcile')).toHaveLength(1);
  const [rec]=events(h,'hub.reconcile');
  expect(rec.follow_ups).toEqual([]);
  const waits=Object.fromEntries(rec.waits.items.map((w:any)=>[w.number,w.reason]));
  expect(waits).toMatchObject({3:'held',10:'in-flight',11:'asked',12:'planned',13:'blocked',14:'decided'});
  expect(events(h,'hub.idle').at(-1).lead_actions).toEqual({open:0,new:0});
  expect(notes(h)).toEqual([]);
  expect(events(h,'room.message').filter(m=>(m.mentions??[]).includes('lead')&&m.from?.name==='hub')).toEqual([]);
  await a.close();
 }finally{await h.stop()}
});

test('drain: two tasks ending in the same tick make one reconciliation; a new revision of a held draft re-arms one note; a settled question brings its item back once',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub(opts(gh));
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  const draft=heldDraft(h,gh,3);
  residual(h,gh,repo,1,2);
  await h.hub.start();
  // #1 waits on a question to a person at first.
  const q=h.hub.store.write(emit=>emit('room.message',`#${repo}/1`,{from:{kind:'brain',name:'lead'},kind:'question',text:'Is the shallow case wanted?',mentions:['erin']},false));
  const t1=open(h,7),t2=open(h,8);
  const a=await node(h,2);
  await a.next('task.assign');await a.next('task.assign');
  await Promise.all([a.request('task.done',{task:String(t1),attempt:1,output:'ok',patch:''}),a.request('task.done',{task:String(t2),attempt:1,output:'ok',patch:''})]);
  await until(()=>events(h,'hub.reconcile').length>=1);
  await settle();
  expect(events(h,'hub.reconcile')).toHaveLength(1);
  expect(events(h,'hub.reconcile')[0].follow_ups).toEqual([]);
  expect(notes(h)).toEqual([]);

  // A newer revision of the held, approved draft, while agents sit free: one notice (its wake), listed privately.
  const told=mentions(h).length;
  const now=Date.now();
  const w=h.db.insert('task',{repo,kind:'issue',number:3,ref:'main',role:'fix',title:'f',state:'done',created_at:now,ended_at:now,draft,draft_rev:2});
  h.db.insert('draft_revision',{draft,n:2,task:w.id,attempt:1,patch:'y',files:'["src/a.c"]',created_at:now+1});
  h.db.insert('task',{repo,kind:'issue',number:3,ref:'main',role:'review',title:'r',state:'done',created_at:now+2,ended_at:now+2,draft,draft_rev:2,verdict:'approve'});
  h.hub.store.write(emit=>emit('draft.revised',`${repo}#3`,{repo,number:3,draft,revision:2},false));
  await until(()=>events(h,'hub.reconcile').length>=2);
  await settle();
  expect(notes(h)).toEqual([]);
  expect(mentions(h)).toHaveLength(told+1);
  expect(mentions(h).at(-1)).toMatchObject({subject:`#${repo}/3`,for:LEAD_WIRE});
  expect(mentions(h).at(-1).text).toContain('hold-overtaken');
  const r2=events(h,'hub.reconcile').at(-1);
  expect(r2.follow_ups).toMatchObject([{number:3,reason:'hold-overtaken',new:true,evidence:{revised_after_hold:true}}]);

  // The question on #1 is put aside unanswered: what it held is the lead's again, told once.
  h.db.insert('need_dismissed',{account:77,seq:q.seq,at:Date.now()});
  h.hub.store.write(emit=>emit('item.labeled',`${repo}#1`,{repo,number:1},false));
  await until(()=>events(h,'hub.reconcile').length>=3);
  await settle();
  expect(notes(h)).toEqual([]);
  expect(mentions(h)).toHaveLength(told+2);
  expect(mentions(h).at(-1).subject).toBe(`#${repo}/1`);
  expect(events(h,'hub.reconcile').at(-1).follow_ups.map((f:any)=>[f.number,f.new])).toEqual([[1,true],[3,false]]);
  await a.close();
 }finally{await h.stop()}
});

test('spare capacity while unrelated work runs: an eligible residual is told once, not again as slots free or at the final drain; live items are not told',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub(opts(gh));
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  residual(h,gh,repo,1,2);
  // #20 has a residual too, but work on it is live (a task waiting for a person): a wait.
  residual(h,gh,repo,20,21);
  h.db.insert('task',{repo,kind:'issue',number:20,ref:'main',role:'review',title:'r',state:'waiting',created_at:Date.now()});
  await h.hub.start();
  const t1=open(h,7),t2=open(h,8);
  const a=await node(h,13);
  await a.next('task.assign');await a.next('task.assign');
  // Two busy, eleven free, nothing takeable.
  await until(()=>notes(h).length>=1);
  await settle();
  expect(h.db.count('attempt',{outcome:null})).toBe(2);
  expect(events(h,'hub.reconcile')).toHaveLength(1);
  const [rec]=events(h,'hub.reconcile');
  expect(rec.follow_ups.map((f:any)=>[f.number,f.reason])).toEqual([[1,'lead-decides']]);
  expect(rec.waits.items).toContainEqual({repo,number:20,reason:'in-flight'});
  expect(notes(h)).toHaveLength(1);
  expect(notes(h)[0].text).toContain('#1: lead-decides (new)');
  expect(notes(h)[0].text).not.toContain('#20:');
  // A slot frees, then the final drain: no repeat.
  await a.request('task.done',{task:String(t1),attempt:1,output:'ok',patch:''});
  await settle();
  await a.request('task.done',{task:String(t2),attempt:1,output:'ok',patch:''});
  await until(()=>h.db.count('attempt',{outcome:null})===0);
  await settle();await settle();
  expect(notes(h)).toHaveLength(1);
  expect(events(h,'hub.reconcile')).toHaveLength(1);
  await a.close();
 }finally{await h.stop()}
});

test('agents free: a new head on an item the lead decides is one notice, listed privately; told while busy, it is told once more at the drain',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub(opts(gh));
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  const A='a'.repeat(40),B='b'.repeat(40),pr={head:A,headRef:'feature'};
  gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr});
  // Its review at this head ended without a result: the lead decides whether to try again.
  const failed=(ref:string)=>h.db.insert('task',{repo,kind:'pr',number:1,ref,role:'review',title:'t',state:'cancelled',created_at:Date.now(),ended_at:Date.now()});
  failed(A);
  await h.hub.start();
  const t=open(h,7);
  const a=await node(h,1);
  await a.next('task.assign');
  const [first]=await h.hub.actions.list();
  expect(first).toMatchObject({reason:'lead-decides',head:A});
  await settle();
  const busyTold=mentions(h).length;
  expect(busyTold).toBe(1);
  await a.request('task.done',{task:String(t),attempt:1,output:'ok',patch:''});
  await until(()=>events(h,'hub.reconcile').length>=1);
  await settle();
  expect(notes(h)).toHaveLength(1);
  expect(notes(h)[0].text).toContain(`#1: lead-decides (new), lead_actions #${first.id}.`);
  expect(mentions(h)).toHaveLength(busyTold+1);

  // A push: a new head, whose review ended without a result too. One notice, its own wake.
  failed(B);
  pr.head=B;
  await h.webhook('pull_request',gh.payload('synchronize',repo,1));
  await until(()=>events(h,'hub.reconcile').length>=2);
  await settle();
  const last=events(h,'hub.reconcile').at(-1);
  expect(last.follow_ups).toMatchObject([{number:1,reason:'lead-decides',head:B,new:true}]);
  expect(last.follow_ups[0].id).not.toBe(first.id);
  expect(notes(h)).toHaveLength(1);
  expect(mentions(h)).toHaveLength(busyTold+2);
  expect(mentions(h).at(-1)).toMatchObject({subject:`#${repo}/1`,action:last.follow_ups[0].id});
  await a.close();
 }finally{await h.stop()}
});

test('agents free: the lead defers what is left after a part; told nothing while it stands, once when the deferral ends',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub(opts(gh));
 try{
  const {coord,store}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  const lead=h.token('brain');
  residual(h,gh,repo,1,2);
  await h.hub.start();
  const a=await node(h,2);
  await until(()=>notes(h).length>=1);
  await settle();
  const told=mentions(h).length;
  // backlog_decide takes the residual (next_role lead): a defer by a time.
  const until_=new Date(Date.now()+2*3600_000).toISOString().slice(0,16)+'Z';
  const out=await h.tool(lead,'backlog_decide',{decisions:[{repo,number:1,decision:'defer',until:until_,why:'after the release'}]}) as any;
  expect(JSON.stringify(out)).not.toContain('error');
  await until(()=>events(h,'hub.reconcile').at(-1).follow_ups.length===0);
  await settle();
  expect(events(h,'hub.reconcile').at(-1).waits.items).toContainEqual({repo,number:1,reason:'decided'});
  expect(mentions(h)).toHaveLength(told);
  expect(await h.hub.actions.list()).toEqual([]);

  // The deferral's time passes: the residual is the lead's again, one notice.
  const was=store.now;
  store.now=()=>was()+3*3600_000;
  h.hub.idleWatch.look();
  await until(()=>events(h,'hub.reconcile').at(-1).follow_ups.length===1);
  await settle();await settle();
  const rec=events(h,'hub.reconcile').at(-1);
  expect(rec.follow_ups).toMatchObject([{number:1,reason:'lead-decides',new:true}]);
  expect(mentions(h)).toHaveLength(told+1);
  expect(notes(h)).toHaveLength(1);
  await a.close();
 }finally{await h.stop()}
});

test('the note is private: the lead and operators read it; anonymous, unrelated and maintainer boards see neither the room nor its events; a room of its name anyone else may read takes none',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.addRepo(9,{id:101,full_name:other});
 gh.permissions.set(`${repo} maint`,'maintain');
 const h=await startHub({...opts(gh),operators:['Boss']});
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  residual(h,gh,repo,1,2);
  const draft=heldDraft(h,gh,3);
  residual(h,gh,other,1,4);
  // Another project's follow-ups room is there already and public (made before this hub, or by hand): it takes no note.
  const taken=`#lead/follow-ups/${other}`;
  h.db.insert('room',{name:taken,public:1,task:null,created_at:Date.now()});
  await h.hub.start();
  behind(h,3,draft,1,5);
  const people={anonymous:null,stranger:h.signIn('reader',603),maint:h.signIn('maint',601),boss:h.signIn('boss',602)};
  const boards=Object.fromEntries(await Promise.all(Object.entries(people).map(async([k,s])=>[k,await h.board(s)] as const)));
  for(const b of Object.values(boards))await b.request('subscribe',{topics:['public','rooms'],since:0});
  const t=open(h,7);
  const a=await node(h,1);
  await a.next('task.assign');
  await settle();
  await a.request('task.done',{task:String(t),attempt:1,output:'ok',patch:''});
  await until(()=>notes(h).length>=1);
  await settle();

  // One note, in the private follow-ups room of its project, for the lead; nothing for the project whose room is public.
  const room=`#lead/follow-ups/${repo}`;
  const [rec]=events(h,'hub.reconcile');
  expect(rec.follow_ups.map((f:any)=>[f.repo,f.number,f.reason]).sort()).toEqual([[other,1,'lead-decides'],[repo,1,'lead-decides'],[repo,3,'hold-overtaken']]);
  expect(notes(h).map(n=>n.subject)).toEqual([room]);
  expect(notes(h)[0]).toMatchObject({for:LEAD_WIRE,mentions:['lead']});
  expect(h.db.get<{public:number}>('event',{seq:notes(h)[0].seq},{cols:['public']})!.public).toBe(0);
  expect(events(h,'room.message').filter(m=>m.subject===taken||m.subject===`#${other}`||m.subject===`#${repo}`)).toEqual([]);
  expect(h.db.get<{public:number}>('room',{name:taken},{cols:['public']})!.public).toBe(1);
  expect(h.db.get<{public:number}>('room',{name:`#${repo}`},{cols:['public']})?.public??1).toBe(1);

  // The lead reads it, by its tools and by room_read; so does an operator's board.
  const lead=h.token('brain');
  const read=await h.tool(lead,'room_read',{room}) as any;
  expect(JSON.stringify(read)).toContain('#3: hold-overtaken');
  const own=await boards.boss!.request('room.read',{room});
  expect(own.messages.map((m:any)=>m.seq)).toEqual([notes(h)[0].seq]);
  expect((await boards.boss!.request('rooms.list',{})).rooms.map((r:any)=>r.room)).toContain(room);
  // Anonymous, an unrelated person and the project's maintainer: not in rooms.list, not readable, not postable, not in their event stream.
  await Bun.sleep(100);
  for(const k of ['anonymous','stranger','maint']){
   const b=boards[k]!;
   expect((await b.request('rooms.list',{})).rooms.map((r:any)=>r.room)).not.toContain(room);
   await expect(b.request('room.read',{room})).rejects.toBeTruthy();
   const seen=JSON.stringify(b.seen('event'));
   expect(seen).not.toContain('follow-ups');
   expect(seen).not.toContain('hold-overtaken');
   expect(seen).not.toContain('hub.reconcile');
   expect(h.hub.rooms.canRead(k==='anonymous'?{kind:'anonymous'}:{kind:'person',login:k==='maint'?'maint':'reader',account:null,key:'p'},room)).toBe(false);
  }
  expect(JSON.stringify(boards.boss!.seen('event'))).toContain('hold-overtaken');
  // A note for the lead, not something waiting on the operator: nothing on their "Needs you".
  expect(JSON.stringify((await boards.boss!.request('snapshot',{})).board.waiting)).not.toContain('follow-ups');
  // No one but the hub makes a room of the #lead/ names, the lead included.
  expect(JSON.stringify(await h.tool(lead,'room_create',{room:`#lead/follow-ups/${repo}x`,public:true}).catch(e=>String(e)))).toContain('Room names look like');
  expect(h.db.exists('room',{name:`#lead/follow-ups/${repo}x`})).toBe(false);
  for(const b of Object.values(boards))await b.close();
  await a.close();
 }finally{await h.stop()}
});

test('a quiet window holding hub.idle back: what was told while agents sat free in it is not told again, there or once hub.idle comes',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const quietMs=1500;
 const h=await startHub({...opts(gh),idle:{delayMs:20,quietMs}});
 try{
  const {coord}=h.hub;
  for(const r of ['triage','fix','review'])coord.defineRole(r,'x');
  const draft=heldDraft(h,gh,3);
  await h.hub.start();
  // Free, then busy, then free again within the quiet window: hub.idle is held back.
  const a=await node(h,1);
  await until(()=>events(h,'hub.idle').length===1);
  const t=open(h,7);
  await a.next('task.assign');
  await until(()=>events(h,'hub.busy').length===1);
  await a.request('task.done',{task:String(t),attempt:1,output:'ok',patch:''});
  await until(()=>h.db.count('attempt',{outcome:null})===0);
  await settle();
  expect(events(h,'hub.idle')).toHaveLength(1);
  // A merge overtakes the held draft while agents sit free: its own note is the one notice.
  const told=mentions(h).length,recs=events(h,'hub.reconcile').length;
  behind(h,3,draft,1,5);
  await until(()=>events(h,'hub.reconcile').length>recs);
  await settle();
  expect(events(h,'hub.idle')).toHaveLength(1);
  expect(events(h,'hub.reconcile').at(-1).follow_ups).toMatchObject([{number:3,reason:'hold-overtaken',new:true}]);
  expect(events(h,'hub.reconcile').at(-1).follow_ups[0].notice).toBeGreaterThan(0);
  expect(mentions(h)).toHaveLength(told+1);
  expect(notes(h)).toEqual([]);
  // The window ends and hub.idle comes: nothing new to tell.
  await until(()=>events(h,'hub.idle').length===2,quietMs+3000);
  await settle();
  expect(mentions(h)).toHaveLength(told+1);
  expect(notes(h)).toEqual([]);
  await a.close();
 }finally{await h.stop()}
},15_000);

test('part merged (#337): a report claims a long criterion only when it quotes it whole; shown shortened, marked and valid; the lines past 20 are counted, in the backlog before a writer too',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub(opts(gh));
 try{
  await h.hub.start();
  // Cut at 500 characters each would end within the emoji.
  const quoted='q'.repeat(499)+'😀 with its last condition',cut='c'.repeat(495)+'😀'.repeat(5)+' and its last condition';
  const output=['PATHS: src/a.c',quoted,cut,...Array.from({length:21},(_,i)=>`line ${i}.`)].map((l,i)=>i?`ACCEPT: ${l}`:l).join('\n');
  const id=residual(h,gh,repo,1,2).id;
  gh.items.get(repo)!.push({number:3,title:'Triaged',labels:[],user});
  h.db.update('task',{repo,number:1,role:'triage'},{output});
  h.db.insert('task',{repo,kind:'issue',number:3,ref:'main',role:'triage',title:'t',state:'done',created_at:Date.now()-9000,ended_at:Date.now()-8000,output});
  h.db.update('task',{id},{output:`Holds: ${quoted}\nHolds: ${cut.slice(0,500)}\n${Array.from({length:18},(_,i)=>`line ${i}.`).join('\n')}`});
  const r=await h.tool(h.token(),'backlog',{accounted:true}),a=r.accounted.find((a:any)=>a.number===1);
  expect(a.evidence).toMatchObject({part_pulls:[2],unclaimed_accept:['c'.repeat(495)+' […]'],accept_total:20,accept_left_out:3});
  expect(a.evidence.criteria).toHaveLength(20);
  expect(a.evidence.criteria[1]).toMatchObject({text:'c'.repeat(495)+' […]',status:'unknown',claims:[]});
  expect(a.evidence.unclaimed_accept[0].isWellFormed()).toBe(true);
  expect(a.detail).toContain('1 of its triage\'s');
  expect(a.detail).toContain('(3 more ACCEPT lines past the first 20 left out of this count)');
  expect(r.entries.find((e:any)=>e.number===3)).toMatchObject({accept:20,why:expect.stringContaining('20 ACCEPT (3 more left out: only the first 20 are used); no writer since')});
 }finally{await h.stop()}
});
