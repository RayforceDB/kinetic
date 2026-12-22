import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type BusClient,type StartedHub} from './testing';

// #189: a refused planned step that planned steps on its own item still wait for (blocks) stays in lead_actions,
// once per episode, until the lead resolves it (plan_cancel). The planned-item suppression keeps hiding other reasons.
const repo='octo/project',erin={id:5,login:'erin'},A='a'.repeat(40);
async function finish(c:BusClient,output:string){const a=await c.next('task.assign');await c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});return a}
async function until(f:()=>boolean,ms=3000){const end=Date.now()+ms;while(!f()){if(Date.now()>end)throw Error('timed out');await Bun.sleep(10)}}
async function merge(h:StartedHub,gh:ReturnType<typeof fakeGitHub>,n:number){
 const data:any=gh.payload('closed',repo,n,{sender:erin});
 Object.assign(data.pull_request,{state:'closed',merged:true,merged_at:new Date().toISOString(),base:{ref:'main'},updated_at:new Date().toISOString()});
 await h.webhook('pull_request',data);
}
const stateOf=(h:StartedHub,plan:string)=>h.db.get<{state:string,task:number|null}>('plan',{id:Number(plan.slice(5))})!;
const tasksOf=(h:StartedHub,role:string)=>h.db.find<{id:number,state:string}>('task',{repo,number:1,role},{order:'id',cols:['id','state']});
const notes=(h:StartedHub)=>h.db.find<{data:string}>('event',{type:'room.message',subject:`#${repo}/1`},{order:'seq',cols:['data']})
 .map(e=>JSON.parse(e.data)).filter(d=>d.mentions?.includes('lead'));
const opened=(h:StartedHub)=>h.db.find<{data:string}>('event',{type:'hub.actionable'},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data)).filter(d=>d.reason==='plan-refused');
const refusals=async(h:StartedHub,plan:string)=>(await h.hub.actions.list()).filter(a=>a.reason==='plan-refused'&&a.plan===Number(plan.slice(5)));

test('#189: a refused read step two planned steps on its item wait for stays in lead_actions across a restart, a replan, a replacement and live work, until plan_cancel',async()=>{
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:1,title:'Parallel joins',labels:[],user:erin,pr:{head:A,headRef:'joins'}});
 gh.items.get(repo)!.push({number:2,title:'Core',labels:[],user:erin,pr:{head:'2'.repeat(40),headRef:'core'}});
 const opts={fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0}};
 let h=await startHub(opts);
 try{
  for(const r of ['review','verify','docs'])h.hub.coord.defineRole(r,`The ${r} role.`);
  for(const n of [1,2])await h.webhook('pull_request',gh.payload('opened',repo,n,{sender:erin}));
  const lead=createToken(h.db,'morsel',Date.now(),'lead');
  let c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await h.tool(lead,'item_give',{repo,number:1,role:'review',why:'First look.'});
  await finish(c,'Sound.\nVERDICT: approve');
  // The #187 path: a recheck after #2 merges finds the approval standing at the head and is refused.
  const review=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Recheck once #2 merges.',after:[{ref:`${repo}#2`,condition:'pr_merged',base:'main'}]})).plan as string;
  const verify=(await h.tool(lead,'item_plan',{repo,number:1,role:'verify',why:'Verify after the recheck.',after:[review]})).plan as string;
  const docs=(await h.tool(lead,'item_plan',{repo,number:1,role:'docs',why:'Document after the recheck.',after:[review]})).plan as string;
  await merge(h,gh,2);
  await until(()=>stateOf(h,review).state!=='planned');
  expect(stateOf(h,review).state).toBe('refused');
  expect([stateOf(h,verify).state,stateOf(h,docs).state]).toEqual(['planned','planned']);
  // Listed although planned steps on the item hide other reasons.
  const [first]=await refusals(h,review);
  expect(first).toMatchObject({repo,number:1,role:'review',owner:'lead'});
  const id=first!.id;
  expect(opened(h)).toHaveLength(1);
  // Only plans.ts told the room; lead_actions posts no note for a plan.
  expect(notes(h)).toHaveLength(1);
  expect(notes(h).filter(n=>n.action)).toEqual([]);

  // A restart keeps the episode: same id, no new hub.actionable, no note.
  await c.close();await h.stop();
  h=await startHub({...opts,db:h.db});
  await h.hub.start();
  c=await h.connect(h.pairNode({login:'alice',id:7}));
  await c.request('ready',{agents:1,projects:'all'});
  await Bun.sleep(150);
  expect((await refusals(h,review)).map(a=>a.id)).toEqual([id]);
  expect(opened(h)).toHaveLength(1);
  expect(notes(h)).toHaveLength(1);

  // Planned again, refused again: the first refusal still holds the dependents and keeps its episode.
  const again=(await h.tool(lead,'item_plan',{repo,number:1,role:'review',why:'Again.'})).plan as string;
  await until(()=>stateOf(h,again).state!=='planned');
  expect(stateOf(h,again).state).toBe('refused');
  expect((await refusals(h,review)).map(a=>a.id)).toEqual([id]);
  expect(notes(h)).toHaveLength(2);

  // A later top-level review at a new head: hidden while it is live, back once it ends, with no room note.
  gh.items.get(repo)!.find(i=>i.number===1)!.pr!.head='b'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,1,{sender:erin}));
  const fresh=String((await h.tool(lead,'item_give',{repo,number:1,role:'review',why:'The new head.'})).task);
  expect(await refusals(h,review)).toEqual([]);
  const a=await finish(c,'Sound.\nVERDICT: approve');
  expect(String(a.task)).toBe(fresh);
  await until(()=>tasksOf(h,'review').every(t=>t.state!=='open'&&t.state!=='assigned'));
  expect(await refusals(h,review)).toHaveLength(1);
  expect(notes(h)).toHaveLength(2);
  expect(notes(h).filter(n=>n.action)).toEqual([]);
  expect([stateOf(h,verify).state,stateOf(h,docs).state]).toEqual(['planned','planned']);
  expect([...tasksOf(h,'verify'),...tasksOf(h,'docs')]).toEqual([]);

  // Ordinary suppression stands: a held green pull request with planned steps on it is not listed.
  const B='b'.repeat(40);
  h.db.insert('pr_hold',{repo,number:1,by:'lead',by_kind:'lead',why:'wait for the release',at:Date.now()});
  h.db.upsert('pr_state',{repo,number:1,status:JSON.stringify({head:B,blockers:['held']}),updated_at:Date.now()});
  const listed=await h.hub.actions.list();
  expect(listed.filter(x=>x.reason==='held-green')).toEqual([]);
  expect(listed.filter(x=>x.reason==='plan-refused').map(x=>x.plan)).toEqual([Number(review.slice(5))]);
  h.db.delete('pr_hold',{repo,number:1});h.db.delete('pr_state',{repo,number:1});

  // Resolved: plan_cancel clears it and each dependent opens exactly once.
  await h.tool(lead,'plan_cancel',{plan:review,why:'The fresh review is enough.'});
  await until(()=>tasksOf(h,'verify').length===1&&tasksOf(h,'docs').length===1);
  await Bun.sleep(150);
  expect(await refusals(h,review)).toEqual([]);
  expect(tasksOf(h,'verify')).toHaveLength(1);
  expect(tasksOf(h,'docs')).toHaveLength(1);
  expect(stateOf(h,verify)).toMatchObject({state:'opened',task:tasksOf(h,'verify')[0]!.id});
  expect(stateOf(h,docs)).toMatchObject({state:'opened',task:tasksOf(h,'docs')[0]!.id});
  expect(notes(h)).toHaveLength(2);
  await c.close();
 }finally{await h.stop()}
});
