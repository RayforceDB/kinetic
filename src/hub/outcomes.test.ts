import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';
import {store} from './store';
import {graph} from './graph';
import {plannedSteps,plans} from './plans';
import {createToken} from './tokens';
import {fakeGitHub,startHub} from './testing';

const repo='octo/client',source='octo/core',ref=`${source}#7`,to=`${repo}#1`;
const merge={ref,condition:'pr_merged',base:'main'};
const args={repo,number:1,role:'triage',args:{},why:'Depends on core',by:'lead'};
const edge={from:ref,to,kind:'blocks',why:args.why,by:'lead'};

test('direct task conditions, old closure and receipt persist across restarts',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'outcomes-'));
 let db=new Rdb({dir}),calls=0;
 function start(){
  const s=store(db),g=graph(s),p=plans(s,g,async()=>({task:++calls}));
  return {g,p};
 }
 try{
  const {g,p}=start();
  expect(()=>p.plan({...args,after:[{ref,condition:'pr_merged'}]})).toThrow('exact base');
  expect(db.find('plan')).toHaveLength(0);
  const insert=(state:string,stale_at:number|null=null)=>db.insert('task',{repo:source,kind:'issue',number:7,ref:'main',role:'fix',title:'t',state,created_at:1,stale_at}).id;
  for(const [state,stale] of [['abandoned',null],['cancelled',null],['superseded',null],['done',42]] as const){
   const from=`task:${insert(state,stale)}`;
   g.link({...edge,from});
   expect(g.around(to).held_by).toEqual([]);
   const step=p.plan({...args,after:[{ref:from,condition:'task_success'}]});
   await p.idle();
   expect(p.get(step.id)?.state).toBe('refused');
   expect(g.around(`plan:${step.id}`).outcomes[0]).toMatchObject({status:'terminal_unsatisfied',evidence:{state,stale_at:stale}});
  }
  const id=insert('open'),from=`task:${id}`;
  const step=p.plan({...args,after:[{ref:from,condition:'task_success'}]});
  await p.idle();
  expect(calls).toBe(0);
  db.update('task',{id},{state:'done',ended_at:123});
  db.update('task',{id},{state:'open',ended_at:null});
  p.kick();await p.idle();
  expect(calls).toBe(0);
  db.update('task',{id},{state:'done',ended_at:124});
  for(let n=0;n<2;n++){
   db.close();db=new Rdb({dir});
   const next=start();next.p.kick();next.p.kick();await next.p.idle();
   expect(next.p.get(step.id)?.state).toBe('opened');
   expect(next.g.around(`plan:${step.id}`).outcomes[0]).toMatchObject({condition:'task_success',status:'satisfied'});
   expect(calls).toBe(1);
  }
 }finally{db.close();rmSync(dir,{recursive:true,force:true})}
});

test('cross-project PR observations: unknown, late, reopened, wrong base, and one real handoff',async()=>{
 const gh=fakeGitHub(),user={id:5,login:'erin'};
 for(const [i,name] of [source,repo].entries())gh.addRepo(9,{id:100+i,full_name:name,files:{'src/a.ts':'export const a=1;\n'}});
 gh.items.get(source)!.push({number:7,title:'Core',labels:[],user,pr:{head:'b'.repeat(40),headRef:'speed'}});
 gh.items.get(repo)!.push({number:1,title:'Client',labels:[],user});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  h.hub.coord.defineRole('triage','Triage issues.');
  await h.webhook('issues',gh.payload('opened',repo,1,{sender:user}));
  const send=async(t:number,state:string,merged?:boolean,base?:string)=>{
   const data:any=gh.payload(state==='closed'?'closed':'reopened',source,7,{sender:user});
   Object.assign(data.pull_request,{state,merged,base:{ref:base},updated_at:new Date(1000*t).toISOString()});
   await h.webhook('pull_request',data);
  };
  const status=async()=> (await h.tool(lead,'graph',{ref:to})).outcomes[0];
  const plan=()=>h.tool(lead,'item_plan',{repo,number:1,role:'triage',why:'Needs core',after:[merge]});
  await h.tool(lead,'link',{...edge,condition:merge.condition,base:merge.base});
  await expect(h.tool(lead,'link',{...edge,from:to,to:ref})).rejects.toThrow('cycle');
  expect(await status()).toMatchObject({status:'unknown',path:[`item:${ref}`,`item:${to}`]});
  const task=h.db.insert('task',{repo:source,number:6,kind:'issue',role:'fix',state:'done',title:'Core',ref:'main',created_at:1,pull_url:`https://github.com/${source}/pull/7`});
  const result=()=>h.hub.coord.task(task.id)!;
  await send(2,'closed',false,'main');
  expect(await status()).toMatchObject({status:'terminal_unsatisfied',reason:'closed without merging'});
  await send(3,'open',false,'main');
  const count=(type:string)=>h.db.find('event',{type}).length;
  const closes=count('item.closed');
  await send(1,'closed',true,'main');
  expect(count('item.closed')).toBe(closes);
  expect(count('result.merged')).toBe(0);
  expect(result().merged_at).toBeNull();
  expect(await status()).toMatchObject({status:'pending'});
  await send(4,'closed',false,'release');
  const opens=count('item.opened'),closed=result().closed_at;
  expect(closed).not.toBeNull();
  await send(3,'open',false,'main');
  expect(count('item.opened')).toBe(opens);
  expect(result().closed_at).toBe(closed);
  await send(4.5,'closed',true,'release');
  expect(await status()).toMatchObject({status:'terminal_unsatisfied',evidence:{base:'release'}});
  const backlog=await h.tool(lead,'backlog',{accounted:true});
  expect(backlog.accounted.find((x:any)=>x.repo===repo)).toMatchObject({reason:'blocked',outcomes:[await status()]});
  const refused=await plan();
  expect((await h.tool(lead,'plans',{repo,state:'all'})).plans[0]).toMatchObject({plan:refused.plan,state:'refused',detail:expect.stringContaining(`item:${ref} merged into release, expected main`)});
  const notes=h.hub.store.since(0).filter(e=>e.type==='room.message'&&e.subject===`#${repo}/1`&&e.data.text.includes(refused.plan));
  expect(notes).toHaveLength(1);
  expect(JSON.stringify(notes[0]!.data)).not.toContain(source);
  expect(JSON.stringify(notes[0]!.data)).not.toContain('release');
  expect(notes[0]!.data).toMatchObject({mentions:['lead'],text:expect.stringContaining('was refused')});
  await send(5,'closed',true);
  const next=await plan();
  expect((await h.tool(lead,'graph',{ref:next.plan})).outcomes[1].path).toEqual([`item:${ref}`,`item:${to}`,next.plan]);
  expect(next.outcomes[0].status).toBe('unknown');
  await send(6,'open',false,'main');
  await send(6,'closed',true,'main');
  expect((await h.tool(lead,'plans',{repo})).plans[0].outcomes[0].status).toBe('unknown');
  expect(h.hub.coord.liveTasks(repo,1)).toHaveLength(0);
  await send(7,'closed',true,'main');
  await send(7,'closed',true,'main');
  for(let i=0;i<100&&!h.hub.coord.liveTasks(repo,1).length;i++)await Bun.sleep(10);
  expect(await status()).toMatchObject({status:'satisfied'});
  expect(h.hub.coord.liveTasks(repo,1)).toHaveLength(1);
  expect(h.db.find('event',{type:'plan.opened'}).map(e=>e.subject)).toEqual([next.plan]);
 }finally{await h.stop()}
});

test('destination closes during repository reads: no task and a cancellation, not a refusal',async()=>{
 const db=new Rdb(),s=store(db),g=graph(s);
 let opened=false;
 const p=plans(s,g,async step=>{
  await Promise.resolve();
  db.insert('item',{repo,number:1,kind:'issue',title:'Client',url:'',state:'closed',updated_at:1});
  const task=p.handoff(step,()=>{opened=true;return {id:123}});
  return {task:task.id};
 });
 try{
  const step=p.plan({...args,after:[]});
  await p.idle();
  expect(opened).toBe(false);
  expect(p.get(step.id)?.state).toBe('cancelled');
  expect(db.find('event',{type:'plan.refused'})).toHaveLength(0);
 }finally{db.close()}
});

test('a replacement or a later same-role task resolves conditional refusal holds',async()=>{
 const db=new Rdb(),s=store(db,()=>100),p=plans(s,graph(s),async()=>({task:1}));
 try{
  const task={repo,kind:'issue',number:1,ref:'main',title:'Client',state:'cancelled'};
  const {id}=db.insert('task',{...task,role:'fix',created_at:1});
  const refuse=()=>p.plan({...args,after:[{ref:`task:${id}`,condition:'task_success'}]});
  refuse();await p.idle();
  expect(plannedSteps(db)).toHaveLength(1);
  const next=refuse();await p.idle();
  expect(plannedSteps(db).map(x=>x.id)).toEqual([next.id]);
  p.cancel(`plan:${next.id}`,'withdraw','lead');
  expect(plannedSteps(db)).toEqual([]);
  refuse();await p.idle();
  db.insert('task',{...task,role:'fix',created_at:101});
  expect(plannedSteps(db)).toHaveLength(1);
  db.insert('task',{...task,role:args.role,created_at:102});
  expect(plannedSteps(db)).toEqual([]);
 }finally{db.close()}
});

test('lead actions trace an inherited cross-project gate through the refused plan target',async()=>{
 const gh=fakeGitHub(),user={id:5,login:'erin'};
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:1,title:'Client',labels:[],user});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 try{
  h.hub.coord.defineRole('triage','Triage issues.');
  await h.hub.start();
  h.db.insert('item',{repo:source,number:7,kind:'pr',title:'Core',url:'',state:'closed',merged:0,updated_at:1,
   pr_observation:JSON.stringify({at:1,state:'closed',merged:false,base:'main'})});
  const g=graph(h.hub.store);
  g.link({...edge,condition:'pr_merged',base:'main'});
  g.link({...edge,from:'octo/core#8'}); // Legacy item links do not gate plans.
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  const {plan}=await h.tool(lead,'item_plan',{repo,number:1,role:'triage',why:'Needs core'});
  expect(g.dependencies(plan)).toMatchObject([{path:[`item:${ref}`,`item:${to}`,plan],status:'terminal_unsatisfied'}]);
  // This stored edge closes a loop only via inheritance. Never report the root as upstream.
  g.link({...edge,from:plan,to:ref});
  const action=(await h.hub.actions.list()).find(a=>a.reason==='plan-refused');
  expect(action?.upstream).toEqual([{path:[plan,`item:${to}`,`item:${ref}`],state:'closed'}]);
 }finally{await h.stop()}
});

// GitHub's pull_request_review payloads carry merged_at but no merged flag. A review after the merge
// must keep the merge evidence; a review never makes a closed-unmerged, wrong-base or unproven merge count.
test('a review after the merge keeps merge evidence: wrong base, missing evidence, unmerged and reordered events',async()=>{
 const gh=fakeGitHub(),user={id:5,login:'erin'};
 for(const [i,name] of [source,repo].entries())gh.addRepo(9,{id:100+i,full_name:name,files:{'src/a.ts':'export const a=1;\n'}});
 for(const n of [7,8,9,10,11,12])gh.items.get(source)!.push({number:n,title:'Core',labels:[],user,pr:{head:'b'.repeat(40),headRef:'speed'}});
 for(const n of [1,2,3,4,5,6])gh.items.get(repo)!.push({number:n,title:'Client',labels:[],user});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  h.hub.coord.defineRole('triage','Triage issues.');
  const at=(t:number)=>new Date(1000*t).toISOString();
  // A merge (or close) webhook: the full pull request, with its merged flag.
  const close=async(n:number,t:number,merged:boolean,base='main')=>{
   const data:any=gh.payload('closed',source,n,{sender:user});
   Object.assign(data.pull_request,{state:'closed',merged,merged_at:merged?at(t):null,base:{ref:base},updated_at:at(t)});
   await h.webhook('pull_request',data);
  };
  // A review as GitHub sends it: no merged flag, and merged_at only when given.
  const review=async(n:number,t:number,o:{merged_at?:string|null,base?:string}={})=>{
   const data:any=gh.payload('submitted',source,n,{sender:user,review:{id:1000+t,user:{login:'carol',type:'User'},state:'commented',body:'late note'}});
   delete data.pull_request.merged;
   Object.assign(data.pull_request,{state:'closed',base:{ref:o.base??'main'},updated_at:at(t)},'merged_at' in o?{merged_at:o.merged_at}:{});
   await h.webhook('pull_request_review',data);
  };
  for(const [n,pr] of [[1,7],[2,8],[3,9],[4,10],[5,11],[6,12]]){
   await h.webhook('issues',gh.payload('opened',repo,n,{sender:user}));
   await h.tool(lead,'link',{...edge,from:`${source}#${pr}`,to:`${repo}#${n}`,condition:'pr_merged',base:'main'});
  }
  const plan=async(n:number,pr:number)=>{
   const step=await h.tool(lead,'item_plan',{repo,number:n,role:'triage',why:'Needs core',after:[{ref:`${source}#${pr}`,condition:'pr_merged',base:'main'}]});
   for(let i=0;i<50&&!h.hub.coord.liveTasks(repo,n).length;i++)await Bun.sleep(10);
   return step;
  };
  const status=async(n:number)=>(await h.tool(lead,'graph',{ref:`${repo}#${n}`})).outcomes[0];
  const opened=()=>h.db.find('event',{type:'plan.opened'}).map(e=>e.subject);

  // Merge, then a later review lacking merged (with merged_at, as GitHub sends it): satisfied, one handoff.
  await close(7,2,true);
  await review(7,3,{merged_at:at(2)});
  expect(await status(1)).toMatchObject({status:'satisfied',evidence:{merged:true,base:'main'}});
  const first=await plan(1,7);
  expect(h.hub.coord.liveTasks(repo,1)).toHaveLength(1);
  await review(7,4);   // even without merged_at, a later review of the same merged base keeps the evidence
  expect(await status(1)).toMatchObject({status:'satisfied'});
  await Bun.sleep(50);
  expect(opened()).toEqual([first.plan]);
  expect(h.hub.coord.liveTasks(repo,1)).toHaveLength(1);

  // Merged into another base: a later review never makes it count.
  await close(8,2,true,'release');
  await review(8,3,{merged_at:at(2),base:'release'});
  expect(await status(2)).toMatchObject({status:'terminal_unsatisfied',evidence:{base:'release'}});
  // A review naming a different base than the merge cannot carry merged evidence over.
  await review(8,4,{base:'main'});
  expect(await status(2)).toMatchObject({status:'unknown'});

  // No merge evidence at all: a closed review payload without merged or merged_at stays unknown.
  await review(9,3);
  expect(await status(3)).toMatchObject({status:'unknown',reason:'missing merge evidence'});
  await plan(3,9);
  expect(h.hub.coord.liveTasks(repo,3)).toHaveLength(0);

  // Closed without merging: a later review keeps it unmerged, with or without merged_at.
  await close(10,2,false);
  await review(10,3,{merged_at:null});
  expect(await status(4)).toMatchObject({status:'terminal_unsatisfied',reason:'closed without merging'});
  await review(10,4);
  expect(await status(4)).toMatchObject({status:'unknown'});
  await plan(4,10);
  expect(h.hub.coord.liveTasks(repo,4)).toHaveLength(0);

  // Reordered: the later review arrives first, the merge webhook after it leaves the evidence as it is.
  await review(11,3,{merged_at:at(2)});
  await close(11,2,true);
  expect(await status(5)).toMatchObject({status:'satisfied'});
  await plan(5,11);
  expect(h.hub.coord.liveTasks(repo,5)).toHaveLength(1);
  // An earlier review delivered after the merge is stale too.
  await close(12,3,true);
  await review(12,2);
  expect(await status(6)).toMatchObject({status:'satisfied'});

  await Bun.sleep(50);
  expect(h.db.find('event',{type:'plan.opened'})).toHaveLength(2);
 }finally{await h.stop()}
});
