import {test,expect} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,give,startHub,type BusClient,type StartedHub} from './testing';

// The real backlog, auto-fill, hub.underused and utilization (backlog.ts, autofill.ts, capacity.ts,
// metrics.ts; HUB.md, Backlog, Auto-fill, Metrics). Offline: a fake GitHub.

const repo='octo/project',A='a'.repeat(40),B='b'.repeat(40);
const erin={id:5,login:'erin'},bob={id:8,login:'bob'};
const events=(h:StartedHub,type:string)=>h.db.find<{data:string}>('event',{type},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data));
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
const writes=(gh:ReturnType<typeof fakeGitHub>)=>gh.calls.filter(c=>/^(POST|PUT|PATCH|DELETE) \/repos\//.test(c));

async function world(o:{autofill?:boolean,idle?:{delayMs?:number,quietMs?:number,lowMs?:number}}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:o.autofill??false,backlog:{refreshMs:0,minMs:0},...o.idle?{idle:o.idle}:{}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 return {gh,h};
}
const issue=(gh:ReturnType<typeof fakeGitHub>,number:number,title:string,user=erin,extra:Record<string,unknown>={})=>gh.items.get(repo)!.push({number,title,labels:[],user,...extra});
async function finish(c:BusClient,output:string){
 const a=await c.next('task.assign');
 await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
 return a;
}

test('backlog: each item with its next step and why; in flight and asked left out, a held merge listed; matched to free nodes, never their owners\' own',async()=>{
 const {gh,h}=await world();
 try{
  // #1, #4 and #7 opened after #2's triage, as GitHub's created_at says: the lead_actions scan forced below lists them
  // before that triage ends, so without the date they would wait longer than #2 and #4 would take Bob's slot.
  const created=new Date(Date.now()+60_000).toISOString();
  issue(gh,1,'Untriaged crash',bob,{created});
  issue(gh,2,'Triaged parser bug');
  issue(gh,3,'Being fixed');
  gh.items.get(repo)!.push({number:4,title:'Held change',labels:[],user:erin,pr:{head:B},created});
  issue(gh,5,'Waits on a question');
  issue(gh,6,'Could not reproduce');
  gh.items.get(repo)!.push({number:7,title:'A person\'s change',labels:[],user:{id:9,login:'frank'},pr:{head:A},created});
  issue(gh,8,'Closed long ago',erin,{state:'closed'});
  gh.items.get(repo)!.push({number:10,title:'Work in progress',labels:[],user:erin,pr:{head:A,draft:true}});
  await h.hub.start();
  // The hub's own scan, which otherwise runs by itself 1.5 s after the start, lists the items now.
  await h.hub.actions.list();
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  await give(h,repo,2,'triage');await finish(c,'Found it.\nPATHS: src/parser.ts\nACCEPT: an empty input parses to []');
  await give(h,repo,3,'triage');await finish(c,'PATHS: src/parser.ts, src/lexer.ts\nACCEPT: no hang');
  await give(h,repo,6,'triage');await finish(c,'Cannot reproduce on main.');
  // A writer on #3 keeps alice's only agent.
  await give(h,repo,3,'fix');await c.next('task.assign');
  h.db.insert('pr_hold',{repo:repo.toLowerCase(),number:4,by:'lead',by_kind:'lead',why:'wait for the release',at:Date.now()});
  h.hub.store.write(emit=>emit('room.message','#octo/project/5',{from:{kind:'brain',name:'lead'},kind:'question',text:'Which version?',mentions:['erin']},false));
  // A person's word after the triage of #6.
  await h.webhook('issue_comment',{action:'created',repository:{id:100,full_name:repo,private:false},installation:{id:9},sender:erin,
   issue:(gh.payload('opened',repo,6) as any).issue,comment:{id:61,user:erin,body:'Still happens on 1.2.',html_url:`https://github.com/${repo}/issues/6#issuecomment-61`}});
  // Bob's node is free; #1 is his own issue.
  const m=h.pairNode({login:'bob',id:8}),d=await h.connect(m);
  await d.request('ready',{agents:1,projects:'all'});
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  const r=await h.tool(lead,'backlog',{});
  const by=Object.fromEntries(r.entries.map((e:any)=>[e.number,e]));
  // #4's merge is held: that stops its merge only, and its review is listed as for any other.
  expect(Object.keys(by).map(Number).sort((a,b)=>a-b)).toEqual([1,2,4,6,7]);
  expect(r.excluded).toEqual({in_flight:1,held:0,asked:1,out_of_rounds:0,decided:0});
  expect(by[4]).toMatchObject({kind:'pr',author:'erin'});
  expect(by[1]).toMatchObject({kind:'issue',step:'triage',next_role:'triage',people:true,author:'bob',takers:[]});
  expect(by[1].why).toContain('no Kinetic task yet');
  expect(by[2]).toMatchObject({step:'fix',next_role:'fix',paths:['src/parser.ts'],accept:1,overlaps:[{number:3,paths:['src/parser.ts']}],takers:[{pin:m.pin}],assign:{pin:m.pin}});
  expect(by[2].why).toMatch(/^triage \(task \d+\) finished with PATHS src\/parser\.ts, 1 ACCEPT; no writer since$/);
  expect(by[6]).toMatchObject({step:'relook',next_role:'triage',people:true});
  expect(by[6].why).toMatch(/^erin commented on \d{4}-\d\d-\d\d, after the last result: triage \(task \d+\)$/);
  expect(by[7]).toMatchObject({kind:'pr',step:'triage',next_role:'review',author:'frank',takers:[{pin:m.pin}]});
  // One free slot: the first takeable entry gets it.
  expect(r).toMatchObject({total:5,free:1,fillable:1});
  expect(r.entries.filter((e:any)=>e.assign).length).toBe(1);
  // capacity carries it too.
  const cap=await h.tool(lead,'capacity',{});
  expect(cap.backlog).toMatchObject({total:5,fillable:1});
  // Nothing was written to GitHub.
  expect(writes(gh)).toEqual([]);
  // The question on #5, dismissed by the one it asked, no longer holds the item back.
  const q=h.db.get<{seq:number}>('event',{subject:'#octo/project/5',type:'room.message'},{order:[['seq','desc']],cols:['seq']})!.seq;
  h.db.insert('need_dismissed',{account:42,seq:q,at:Date.now()});
  const after=await h.tool(lead,'backlog',{});
  expect(after.excluded.asked).toBe(0);
  expect(after.entries.map((e:any)=>e.number)).toContain(5);
  // A paused project has no backlog.
  h.hub.projects.set(repo,false);
  expect((await h.tool(lead,'backlog',{})).total).toBe(0);
 }finally{await h.stop()}
});

test('auto-fill opens triage and fix-after-triage itself, one per free slot, origin hub; the rest is hub.underused with why',async()=>{
 const {gh,h}=await world({autofill:true,idle:{delayMs:10,quietMs:0,lowMs:150}});
 try{
  issue(gh,1,'First crash');issue(gh,2,'Second crash');
  gh.items.get(repo)!.push({number:7,title:'A person\'s change',labels:[],user:{id:9,login:'frank'},pr:{head:A}});
  await h.hub.start();
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:3,projects:'all'});
  // Three slots: two triages and the courtesy review of the person's pull request #7, all auto-filled.
  await until(()=>events(h,'action.autofill').length===3);
  expect(events(h,'action.autofill').map(e=>[e.number,e.role,e.step,e.by]).sort((a,b)=>a[0]-b[0])).toEqual([[1,'triage','triage',{token:'hub',scope:'hub'}],[2,'triage','triage',{token:'hub',scope:'hub'}],[7,'review','triage',{token:'hub',scope:'hub'}]]);
  const opened=h.db.find<{id:number,number:number,origin:string,why:string|null}>('task',{role:'triage'},{order:'id',cols:['id','number','origin','why']});
  expect(opened.map(t=>[t.number,t.origin])).toEqual([[1,'hub'],[2,'hub']]);
  expect(opened[0]!.why).toMatch(/^Auto-fill from the backlog: open .*no Kinetic task yet$/);
  const got=[await c.next('task.assign'),await c.next('task.assign'),await c.next('task.assign')];
  const a1=got.find(a=>a.number===1)!,a2=got.find(a=>a.number===2)!,r7=got.find(a=>a.number===7)!;
  expect(r7).toMatchObject({kind:'pr',role:{name:'review'}});
  // Reviewed at its head: #7 is accounted for, not listed.
  await c.request('task.done',{task:r7.task,attempt:r7.attempt,output:'Fine.\nVERDICT: approve',patch:''});
  const b=await h.hub.backlog.report({accounted:true});
  expect(b.accounted!.find(x=>x.number===7)).toMatchObject({kind:'pr',reason:'reviewed'});
  expect(b.accounted!.find(x=>x.number===7)!.detail).toContain('read it at its head');
  // Triage of #1 agrees ACCEPT: its fix is auto-filled. #2's touches the same paths as #1's fix in flight: left, overlaps.
  const t1=a1,t2=a2;
  await c.request('task.done',{task:t1.task,attempt:t1.attempt,output:'PATHS: src/a.ts\nACCEPT: no crash',patch:''});
  await until(()=>events(h,'action.autofill').length===4);
  expect(events(h,'action.autofill')[3]).toMatchObject({number:1,role:'fix',step:'fix'});
  await c.next('task.assign');
  await c.request('task.done',{task:t2.task,attempt:t2.attempt,output:'PATHS: src/a.ts\nACCEPT: no crash either',patch:''});
  await until(()=>events(h,'hub.underused').some(e=>e.top.some((x:any)=>x.number===2)));
  const last=events(h,'hub.underused').at(-1);
  expect(last.top.find((x:any)=>x.number===2)).toMatchObject({next_role:'fix',not_autofilled:'overlaps'});
  expect(events(h,'action.autofill').length).toBe(4);
  // A triage without ACCEPT is not auto-filled further; the metrics count who opened what.
  const m=await h.tool(createToken(h.db,'op',Date.now(),'operator'),'metrics',{});
  expect(m.activity.tasks.by_origin).toMatchObject({hub:4});
  expect(writes(gh)).toEqual([]);
 }finally{await h.stop()}
});

test('auto-fill off (hub-wide or per project): hub.underused lists the entries with why, spaced, and hub.used when free agents are taken',async()=>{
 const {gh,h}=await world({autofill:true,idle:{delayMs:10,quietMs:0,lowMs:300}});
 try{
  issue(gh,1,'First crash');
  await h.hub.start();
  h.hub.projects.autofill(repo,false);
  const n=h.pairNode({login:'alice',id:7}),c=await h.connect(n);
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>events(h,'hub.underused').length===1);
  expect(events(h,'hub.underused')[0]).toMatchObject({free:1,takeable_backlog:1,fillable:1,top:[{number:1,step:'triage',not_autofilled:'project-autofill-off',assign:{pin:n.pin}}]});
  expect(events(h,'action.autofill')).toEqual([]);
  // A new issue: a change, told no sooner than lowMs after the last.
  issue(gh,2,'Second crash');
  await h.webhook('issues',gh.payload('opened',repo,2,{sender:erin}));
  await Bun.sleep(80);
  expect(events(h,'hub.underused').length).toBe(1);
  await until(()=>events(h,'hub.underused').length===2,2000);
  expect(events(h,'hub.underused')[1].takeable_backlog).toBe(2);
  // The lead places one: nobody is free, the spell ends.
  await give(h,repo,1,'triage');
  await c.next('task.assign');
  await until(()=>events(h,'hub.used').length===1);
  expect(events(h,'hub.used')[0]).toMatchObject({free:0,reason:'no-free'});
  // Utilization counts the spell.
  const m=await h.tool(createToken(h.db,'op',Date.now(),'operator'),'metrics',{});
  expect(m.utilization.last_24h.idle_while_backlog.minutes).toBeGreaterThan(0);
 }finally{await h.stop()}
});

test('hub-wide auto-fill off: nothing opens by itself',async()=>{
 const {gh,h}=await world({autofill:false,idle:{delayMs:10,quietMs:0,lowMs:50}});
 try{
  issue(gh,1,'First crash');
  await h.hub.start();
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await until(()=>events(h,'hub.underused').length===1);
  expect(events(h,'hub.underused')[0].top[0]).toMatchObject({number:1,not_autofilled:'autofill-off'});
  expect(h.db.count('task')).toBe(0);
 }finally{await h.stop()}
});

test('utilization: busy share of the slots nodes offered, per node and overall, and the minutes free agents sat beside takeable backlog',async()=>{
 const h=await startHub();
 try{
  const now=Date.now(),hour=3600_000,t0=now-12*hour;
  h.db.insert('node',{pin:'p1',account:1,login:'alice',agents:2,projects:'"all"',online:0,seen_at:now,detail:'{"name":"atlas"}'});
  const ev=(ts:number,type:string,subject:string,data:unknown)=>h.db.insert('event',{ts,type,subject,data:JSON.stringify(data),public:0});
  // Online with two agents for ten hours, held for one of them; one agent busy five hours.
  ev(t0,'node.ready','p1',{agents:2,projects:'all'});
  ev(t0+4*hour,'node.held','p1',{hold:true});
  ev(t0+5*hour,'node.held','p1',{hold:false});
  ev(t0+10*hour,'node.lost','p1',{});
  h.db.insert('task',{id:1,repo:'octo/a',kind:'issue',number:1,ref:'r',role:'fix',title:'t',state:'done',created_at:t0});
  h.db.insert('attempt',{task:1,n:1,node:'p1',assigned_at:t0+hour,ended_at:t0+6*hour,outcome:'done'});
  // Underused for an hour with two free, then thirty minutes with one.
  ev(t0+hour,'hub.underused','hub',{free:2,takeable_backlog:3,top:[]});
  ev(t0+2*hour,'hub.underused','hub',{free:1,takeable_backlog:2,top:[]});
  ev(t0+2.5*hour,'hub.used','hub',{free:0,reason:'no-free'});
  const u=h.hub.metrics({}).utilization!;
  // Offered: 2 slots x 9 hours (one held) = 18; busy 5.
  expect(u.last_24h).toMatchObject({offered_slot_hours:18,busy_slot_hours:5,busy_share:0.278,idle_while_backlog:{minutes:90,slot_minutes:150}});
  expect(u.nodes).toEqual([{pin:'p1',name:'atlas',login:'alice',last_24h:{busy_share:0.278,offered_slot_hours:18,busy_slot_hours:5},last_7d:{busy_share:0.278,offered_slot_hours:18,busy_slot_hours:5}}]);
  // A project's metrics leave it out.
  expect(h.hub.metrics({repo:'octo/a'}).utilization).toBeUndefined();
 }finally{await h.stop()}
});
