import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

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

// #185: a planned read step whose result already stands at the head opens nothing. It is refused, naming that
// result, never marked opened with the old task: what waits for it is not let go by work from before its prerequisite.
const A='a'.repeat(40);
async function prWorld(){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:1,title:'Parallel joins',labels:[],user:erin,pr:{head:A,headRef:'joins'}});
 for(const n of [2,3,4,5])gh.items.get(repo)!.push({number:n,title:`Core ${n}`,labels:[],user:erin,pr:{head:String(n).repeat(40),headRef:`core${n}`}});
 const opts={fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}};
 const h=await startHub(opts);
 for(const r of ['review','verify'])h.hub.coord.defineRole(r,`The ${r} role.`);
 for(const n of [1,2,3,4,5])await h.webhook('pull_request',gh.payload('opened',repo,n,{sender:erin}));
 return {gh,h,opts};
}
// #N merged into main, as GitHub sends it.
async function merge(h:{webhook:(e:string,p:unknown)=>Promise<Response>},gh:ReturnType<typeof fakeGitHub>,n:number){
 const data:any=gh.payload('closed',repo,n,{sender:erin});
 Object.assign(data.pull_request,{state:'closed',merged:true,merged_at:new Date().toISOString(),base:{ref:'main'},updated_at:new Date().toISOString()});
 await h.webhook('pull_request',data);
}
const after=(n:number)=>[{ref:`${repo}#${n}`,condition:'pr_merged',base:'main'}];
const stateOf=(h:StartedHub,plan:string)=>h.db.get<{state:string,task:number|null,detail:string|null}>('plan',{id:Number(plan.slice(5))})!;
const tasksOf=(h:StartedHub,role:string)=>h.db.find<{id:number,state:string}>('task',{repo,number:1,role},{order:'id',cols:['id','state']});
const leadNotes=(h:StartedHub)=>h.db.find<{data:string}>('event',{type:'room.message',subject:`#${repo}/1`},{order:'seq',cols:['data']})
 .map(e=>JSON.parse(e.data)).filter(d=>d.mentions?.includes('lead'));

test('#185: a planned review whose result already stands is refused, not opened; the verify after it waits across a restart until the lead cancels it',async()=>{
 const {gh,h:first,opts}=await prWorld();
 let h=first;
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  let c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const old=String((await h.tool(lead,'item_give',{repo,number:1,role:'review',why:'First look.'})).task);
  await finish(c,'Sound.\nVERDICT: approve');
  // A direct give still answers already, as before.
  expect(await h.tool(lead,'item_give',{repo,number:1,role:'review',why:'Again.'})).toMatchObject({already:{task:old,verdict:'approve',head:A}});
  const review=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Recheck once #2 merges.',after:after(2)})).plan as string;
  const verify=(await h.tool(lead,'item_plan',{repo,number:1,role:'verify',why:'Verify after the recheck.',after:[review]})).plan as string;
  await merge(h,gh,2);
  await until(()=>stateOf(h,review).state!=='planned');
  await Bun.sleep(100);
  // Refused, never opened: no task, and the detail names the standing task, its verdict and the head.
  expect(stateOf(h,review)).toMatchObject({state:'refused',task:null});
  expect(stateOf(h,review).detail).toContain(`task ${old}`);
  expect(stateOf(h,review).detail).toContain('approve');
  expect(stateOf(h,review).detail).toContain(A);
  expect(h.db.find('event',{type:'plan.opened'})).toHaveLength(0);
  expect(tasksOf(h,'review').map(t=>String(t.id))).toEqual([old]);
  // The verify after it is not let go.
  expect(stateOf(h,verify)).toMatchObject({state:'planned',task:null});
  expect(tasksOf(h,'verify')).toEqual([]);
  // The lead is told once, privately; plans (state: all) shows why.
  expect(leadNotes(h)).toHaveLength(1);
  expect(leadNotes(h)[0]).toMatchObject({for:'brain',text:expect.stringContaining(`The planned step ${review}`)});
  const listed=(await h.tool(lead,'plans',{repo,number:1,state:'all'})).plans;
  expect(listed.find((x:any)=>x.plan===review)).toMatchObject({state:'refused',detail:expect.stringContaining(`task ${old}`)});
  // A restart changes nothing: no task, no second note.
  await c.close();await h.stop();
  h=await startHub({...opts,db:h.db});
  await h.hub.start();
  c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await Bun.sleep(200);
  expect(stateOf(h,review)).toMatchObject({state:'refused',task:null});
  expect(stateOf(h,verify)).toMatchObject({state:'planned',task:null});
  expect(tasksOf(h,'verify')).toEqual([]);
  expect(tasksOf(h,'review')).toHaveLength(1);
  expect(leadNotes(h)).toHaveLength(1);
  // The lead cancels the refused step: the verify goes, once.
  await h.tool(lead,'plan_cancel',{plan:review,why:'The standing review is enough.'});
  await until(()=>tasksOf(h,'verify').length===1);
  await Bun.sleep(100);
  expect(stateOf(h,verify)).toMatchObject({state:'opened',task:tasksOf(h,'verify')[0]!.id});
  expect(tasksOf(h,'verify')).toHaveLength(1);
  expect(tasksOf(h,'review')).toHaveLength(1);
  await c.close();
 }finally{await h.stop()}
});

test('#185: a live review finishing during the due step\'s GitHub reads is refused too; one still live at dispatch is joined, and the next step waits for it',async()=>{
 const {gh,h}=await prWorld();
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  // Finishes while the hub reads GitHub for the due step: the same refusal.
  const live=String((await h.tool(lead,'item_give',{repo,number:1,role:'review',why:'First look.'})).task);
  const a=await c.next('task.assign');
  const racing=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Recheck once #3 merges.',after:after(3)})).plan as string;
  const held=gh.hold(`GET /repos/${repo}/pulls/1`);
  await merge(h,gh,3);
  await held.reached;
  await c.request('task.done',{task:a.task,attempt:a.attempt,output:'Sound.\nVERDICT: approve',patch:''});
  held.release();
  await until(()=>stateOf(h,racing).state!=='planned');
  expect(stateOf(h,racing)).toMatchObject({state:'refused',task:null});
  expect(stateOf(h,racing).detail).toContain(`task ${live}`);
  expect(tasksOf(h,'review').map(t=>String(t.id))).toEqual([live]);
  expect(leadNotes(h)).toHaveLength(1);
  await h.tool(lead,'plan_cancel',{plan:racing,why:'Seen.'});
  // A new head: the live review there is joined by the due step, with no second task; the verify waits for it.
  gh.items.get(repo)!.find(i=>i.number===1)!.pr!.head='c'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,1,{sender:erin}));
  const now=String((await h.tool(lead,'item_give',{repo,number:1,role:'review',why:'The new head.'})).task);
  const b=await c.next('task.assign');
  expect(String(b.task)).toBe(now);
  const joined=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Recheck once #4 merges.',after:after(4)})).plan as string;
  const verify=(await h.tool(lead,'item_plan',{repo,number:1,role:'verify',why:'Verify after the recheck.',after:[joined]})).plan as string;
  await merge(h,gh,4);
  await until(()=>stateOf(h,joined).state!=='planned');
  await Bun.sleep(100);
  expect(stateOf(h,joined)).toMatchObject({state:'opened',task:Number(now)});
  expect(tasksOf(h,'review').filter(t=>t.state!=='done'&&t.state!=='superseded').map(t=>String(t.id))).toEqual([now]);
  expect(stateOf(h,verify)).toMatchObject({state:'planned',task:null});
  await c.request('task.done',{task:b.task,attempt:b.attempt,output:'Sound.\nVERDICT: approve',patch:''});
  await until(()=>tasksOf(h,'verify').length===1);
  expect(stateOf(h,verify)).toMatchObject({state:'opened',task:tasksOf(h,'verify')[0]!.id});
  expect(leadNotes(h)).toHaveLength(1);
  await c.close();
 }finally{await h.stop()}
});

test('#185: a due step not given before a restart opens one task after it; an opened step keeps its task across restarts',async()=>{
 const {gh,h:first,opts}=await prWorld();
 let h=first;
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const step=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Fresh review once #5 merges.',after:after(5)})).plan as string;
  await h.stop();
  // #5 merges while the hub is down: the hub learns it from the webhook after the restart.
  h=await startHub({...opts,db:h.db});
  await h.hub.start();
  await merge(h,gh,5);
  await until(()=>stateOf(h,step).state!=='planned');
  await Bun.sleep(100);
  expect(tasksOf(h,'review')).toHaveLength(1);
  const task=tasksOf(h,'review')[0]!.id;
  expect(stateOf(h,step)).toMatchObject({state:'opened',task});
  expect(h.db.find('event',{type:'plan.opened'})).toHaveLength(1);
  for(let n=0;n<2;n++){
   await h.stop();
   h=await startHub({...opts,db:h.db});
   await h.hub.start();
   await Bun.sleep(150);
   expect(stateOf(h,step)).toMatchObject({state:'opened',task});
   expect(tasksOf(h,'review').map(t=>t.id)).toEqual([task]);
   expect(h.db.find('event',{type:'plan.opened'})).toHaveLength(1);
  }
  expect(leadNotes(h)).toHaveLength(0);
 }finally{await h.stop()}
});

test('#185: planning the refused step again releases nothing; a fresh step linked to what waits, then the refused one cancelled, lets the verify go once after the fresh approval',async()=>{
 const {gh,h}=await prWorld();
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const old=String((await h.tool(lead,'item_give',{repo,number:1,role:'review',why:'First look.'})).task);
  await finish(c,'Sound.\nVERDICT: approve');
  const review=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Recheck once #2 merges.',after:after(2)})).plan as string;
  const verify=(await h.tool(lead,'item_plan',{repo,number:1,role:'verify',why:'Verify after the recheck.',after:[review]})).plan as string;
  await merge(h,gh,2);
  await until(()=>stateOf(h,review).state==='refused');
  expect(stateOf(h,review).detail).toContain('Planning again does not release it');
  expect(leadNotes(h)[0]!.text).toContain('What waits for it waits until you cancel it (plan_cancel)');
  // Planned again at the same head: refused again, and the verify still waits.
  const again=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Again.'})).plan as string;
  await until(()=>stateOf(h,again).state!=='planned');
  expect(stateOf(h,again)).toMatchObject({state:'refused',task:null});
  // Planned at a new head: a fresh review opens and approves, and the verify still waits, with no task.
  const head=async(x:string)=>{
   gh.items.get(repo)!.find(i=>i.number===1)!.pr!.head=x.repeat(40);
   await h.webhook('pull_request',gh.payload('synchronize',repo,1,{sender:erin}));
  };
  await head('b');
  const fresh=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Fresh review at the new head.'})).plan as string;
  await until(()=>stateOf(h,fresh).state==='opened');
  await finish(c,'Sound.\nVERDICT: approve');
  await until(()=>tasksOf(h,'review').every(t=>t.state!=='assigned'&&t.state!=='open'));
  await Bun.sleep(150);
  expect(stateOf(h,verify)).toMatchObject({state:'planned',task:null});
  expect(tasksOf(h,'verify')).toEqual([]);
  // The way that works: plan the fresh step, link it to the verify, check, then cancel the refused step.
  await head('c');
  const linked=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Fresh review at the newest head.'})).plan as string;
  await until(()=>stateOf(h,linked).state==='opened');
  await h.tool(lead,'link',{from:linked,to:verify,kind:'blocks',why:'The verify waits for the fresh review.'});
  const listed=(await h.tool(lead,'plans',{repo,number:1})).plans.find((x:any)=>x.plan===verify);
  expect(listed.waits_for).toEqual(expect.arrayContaining([review,linked]));
  await h.tool(lead,'plan_cancel',{plan:review,why:'Replaced by the linked fresh review.'});
  await Bun.sleep(150);
  expect(stateOf(h,verify)).toMatchObject({state:'planned',task:null});
  expect(tasksOf(h,'verify')).toEqual([]);
  await finish(c,'Sound.\nVERDICT: approve');
  await until(()=>tasksOf(h,'verify').length===1);
  await Bun.sleep(150);
  expect(tasksOf(h,'verify')).toHaveLength(1);
  expect(stateOf(h,verify)).toMatchObject({state:'opened',task:tasksOf(h,'verify')[0]!.id});
  expect(tasksOf(h,'review').map(t=>String(t.id))[0]).toBe(old);
  expect(tasksOf(h,'review')).toHaveLength(3);
  await c.close();
 }finally{await h.stop()}
});

test('#185: a read step planned with an operator token opens a new task where a result stands, as an operator\'s item_give does',async()=>{
 const {h}=await prWorld();
 try{
  const lead=createToken(h.db,'morsel',Date.now(),'lead'),op=createToken(h.db,'root',Date.now(),'operator');
  const c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  const old=String((await h.tool(lead,'item_give',{repo,number:1,role:'review',why:'First look.'})).task);
  await finish(c,'Sound.\nVERDICT: approve');
  const step=(await h.tool(op,'item_plan',{repo,number:1,role:'review',why:'An operator wants another look.'})).plan as string;
  await until(()=>stateOf(h,step).state!=='planned');
  const ids=tasksOf(h,'review').map(t=>String(t.id));
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(old);
  expect(stateOf(h,step)).toMatchObject({state:'opened',task:Number(ids[1])});
  expect(leadNotes(h)).toHaveLength(0);
  await c.close();
 }finally{await h.stop()}
});
