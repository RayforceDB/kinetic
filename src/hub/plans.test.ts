import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient} from './testing';

// Planned steps (plans.ts; design/work-graph.md, Planned tasks): the lead puts the next steps in the graph
// with what they wait for, and the hub gives each, through item_give, once nothing it waits for is open.
const repo='octo/project',erin={id:5,login:'erin'};
async function finish(c:BusClient,output:string){const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});return a}
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}

test('a planned step is given once what it waits for is done or closed; the backlog says it is planned; cycles, refusals and a closed item',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.ts':'export const a=1;\n'}});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}});
 try{
  for(const r of ['triage','fix','review','docs'])h.hub.coord.defineRole(r,`The ${r} role.`);
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const items=gh.items.get(repo)!;
  for(const [n,t] of [[1,'Parser fix'],[2,'Use the parser fix'],[3,'Untriaged'],[4,'Goes away']] as const){
   items.push({number:n,title:t,labels:[],user:erin});
   await h.webhook('issues',gh.payload('opened',repo,n,{sender:erin}));
  }
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const live=(n:number)=>h.hub.coord.liveTasks(repo,n);
  // The triage of #1 now; the triage of #2 planned after it.
  const given=await h.tool(lead,'item_give',{repo,number:1,role:'triage',why:'A person asked.'});
  const t1=String(given.task);
  const p0=await h.tool(lead,'item_plan',{repo,number:2,role:'triage',why:'#2 builds on what the triage of #1 finds.',after:[`task:${t1}`]});
  const p={plan:String(p0.plan)};
  expect(p.plan).toMatch(/^plan:\d+$/);
  expect(p0).toMatchObject({state:'planned',waits_for:[`task:${t1}`]});
  expect(live(2)).toEqual([]);
  const b=await h.tool(lead,'backlog',{accounted:true});
  expect(b.accounted.find((x:any)=>x.number===2)).toMatchObject({reason:'planned',detail:expect.stringContaining(`triage (${p.plan}) after task:${t1}`)});
  expect((await h.tool(lead,'graph',{ref:`${repo}#2`})).vertices.map((v:any)=>v.ref)).toContain(p.plan);
  // A cycle through planned steps is refused: #1 waiting for the step that waits for #1's triage.
  await expect(h.tool(lead,'link',{from:p.plan,to:`task:${t1}`,kind:'blocks',why:'loop'})).rejects.toThrow('cycle');
  // The triage of #1 is done: the step is given, through item_give, with its why.
  await finish(c,'PATHS: src/a.ts\nACCEPT: the parser takes nested input');
  await until(()=>live(2).length===1);
  expect(live(2)[0]).toMatchObject({role:'triage'});
  const listed=(await h.tool(lead,'plans',{state:'all'})).plans;
  expect(listed.find((x:any)=>x.plan===p.plan)).toMatchObject({state:'opened',task:String(live(2)[0]!.id),waits_for:[]});
  // A step after an item and after another step: given once #1 closes on GitHub and the triage plan:1 opened is done.
  const fix=await h.tool(lead,'item_plan',{repo,number:2,role:'docs',why:'Document the nested input once #1 is closed.',after:[`${repo}#1`,p.plan]});
  expect(fix.waits_for.sort()).toEqual([`item:${repo}#1`,p.plan].sort());
  (items.find(i=>i.number===1) as any).state='closed';
  await h.webhook('issues',gh.payload('closed',repo,1,{sender:erin}));
  await Bun.sleep(100);
  expect(live(2).map(t=>t.role)).toEqual(['triage']);
  expect((await h.tool(lead,'plans',{repo,number:2})).plans.map((x:any)=>[x.role,x.waits_for])).toEqual([['docs',[p.plan]]]);
  await finish(c,'PATHS: README.md\nACCEPT: the docs show nested input');
  await until(()=>live(2).some(t=>t.role==='docs'));
  // A step item_give refuses when it is due: kept refused, with why, and the lead is told in the room.
  const bad=await h.tool(lead,'item_plan',{repo,number:3,role:'fix',why:'Straight to a fix.'});
  await until(()=>(h.db.get<{state:string}>('plan',{id:Number(bad.plan.slice(5))})?.state)==='refused');
  expect((await h.tool(lead,'plans',{repo,number:3,state:'all'})).plans[0]).toMatchObject({state:'refused',detail:expect.stringContaining('triage')});
  const note=h.db.find<{data:string}>('event',{type:'room.message',subject:`#${repo}/3`},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data)).at(-1);
  expect(note).toMatchObject({for:'brain',text:expect.stringContaining(`The planned step ${bad.plan}`)});
  // A step whose item closes before it is due is cancelled; plan_cancel takes one back.
  const gone=await h.tool(lead,'item_plan',{repo,number:4,role:'triage',why:'After #2.',after:[`${repo}#2`]});
  const other=await h.tool(lead,'item_plan',{repo,number:4,role:'docs',why:'After #2 too.',after:[`${repo}#2`]});
  expect(await h.tool(lead,'plan_cancel',{plan:other.plan,why:'Not needed.'})).toEqual({plan:other.plan,cancelled:true});
  (items.find(i=>i.number===4) as any).state='closed';
  await h.webhook('issues',gh.payload('closed',repo,4,{sender:erin}));
  (items.find(i=>i.number===2) as any).state='closed';
  await h.webhook('issues',gh.payload('closed',repo,2,{sender:erin}));
  await until(()=>h.db.get<{state:string}>('plan',{id:Number(gone.plan.slice(5))})?.state==='cancelled');
  expect(live(4)).toEqual([]);
  // "After #10 merges": a pull request closed without merging lets nothing go; the step is refused and the lead told.
  for(const [n,merged] of [[10,0],[11,1]] as const)h.db.insert('item',{repo,number:n,kind:'pr',title:`PR ${n}`,labels:'[]',state:'closed',merged,draft:0,url:`https://github.com/${repo}/pull/${n}`,updated_at:Date.now()});
  items.push({number:5,title:'After the PRs',labels:[],user:erin});
  await h.webhook('issues',gh.payload('opened',repo,5,{sender:erin}));
  const unmerged=await h.tool(lead,'item_plan',{repo,number:5,role:'triage',why:'After #10 merges.',after:[`${repo}#10`]});
  await until(()=>h.db.get<{state:string}>('plan',{id:Number(unmerged.plan.slice(5))})?.state==='refused');
  expect(h.db.get<{detail:string}>('plan',{id:Number(unmerged.plan.slice(5))})!.detail).toContain(`item:${repo}#10 closed without merging`);
  expect(live(5)).toEqual([]);
  const actions=await h.hub.actions.list();
  expect(actions.find(a=>a.number===5)).toMatchObject({reason:"plan-refused",upstream:[{path:[unmerged.plan,`item:${repo}#10`],state:"closed"}]});
  expect(h.hub.store.since(0).filter(e=>e.type==="room.message"&&e.subject===`#${repo}/5`&&e.data.mentions.includes("lead"))).toHaveLength(1);
  const merged=await h.tool(lead,'item_plan',{repo,number:5,role:'triage',why:'After #11 merges.',after:[`${repo}#11`]});
  await until(()=>live(5).length===1);
  expect(h.db.get<{state:string}>('plan',{id:Number(merged.plan.slice(5))})!.state).toBe('opened');
 }finally{await h.stop()}
});
