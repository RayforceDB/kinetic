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
  expect((await h.tool(lead,'plans',{repo,state:'all'})).plans[0]).toMatchObject({plan:refused.plan,state:'refused'});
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
