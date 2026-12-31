import {expect,test} from 'bun:test';
import {KINDS,audits,restMs} from './audit';
import {planner} from './planner';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// Audits (audit.ts): agents with nothing else to do go through a project's code for one kind of problem at a time, and
// what they prove becomes an issue.

const repo='octo/project';
async function world(o:{on?:boolean}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 let clock=Date.now();
 const h=await startHub({fake:gh,catalog:true,rules:true,now:()=>clock,idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 const op=createToken(h.db,'ops',clock,'operator');
 if(o.on!==false)await h.tool(op,'project_set',{repo,audit:'on'});
 const until=async(f:()=>boolean)=>{for(let i=0;i<300&&!f();i++)await Bun.sleep(10);expect(f()).toBe(true)};
 const audits=()=>h.db.find<{subject:string,data:string}>('event',{type:'audit.opened'},{order:'seq',cols:['subject','data']}).map(e=>({subject:e.subject,...JSON.parse(e.data)}));
 const node=async(agents=1,known=true)=>{const c=await h.connect(h.pairNode({login:'alice',id:7}));await c.request('ready',{agents,projects:'all',drafts:true,project_work:known,agents_detail:[{name:'claude',state:'ready'}]});return c};
 const done=(c:any,a:any,output:string)=>c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
 return {gh,h,op,node,done,until,audits,pass:(ms:number)=>{clock+=ms},titles:()=>(gh.items.get(repo)??[]).map(i=>i.title)};
}

test('free agents audit the code one kind at a time; what is proved is filed as an issue and triaged, the rest is kept',async()=>{
 const w=await world(),{h}=w;
 try{
  const c=await w.node();
  const a=await c.next('task.assign');
  expect(a).toMatchObject({repo,kind:'issue',number:0,title:`Audit: ${KINDS.limits!.title}`,role:{name:'audit',kind:'reads'}});
  expect(a.instructions).toContain(KINDS.limits!.text);
  expect(a.instructions).toContain('go through the whole source');
  // Nothing is on GitHub until something is proved, and it talks in a room of its own.
  expect(w.titles()).toEqual([]);
  expect(h.db.find<{name:string}>('room',{task:Number(a.task)},{cols:['name']}).map(r=>r.name)).toEqual([`#task/${a.task}`]);
  expect(h.db.exists('room',{name:`#${repo}/0`})).toBe(false);
  await w.done(c,a,['I went through src.','','FINDING: high src/a.c:1 — A 17th column is dropped without an error','`./a 17` prints 16 columns','',
   'FINDING: medium src/a.c:2 — Looks odd','','FINDING: low src/a.c:3 — A fixed buffer, guarded','a[16], refused past it'].join('\n'));
  // One proved: an issue. Without evidence or of low severity: only on the findings list.
  await w.until(()=>w.titles().length===1);
  expect(w.titles()[0]).toBe('A 17th column is dropped without an error');
  expect(w.gh.items.get(repo)![0]!.body).toContain('Kinetic\'s audit of the code found this');
  expect(h.hub.findings.list({repos:[repo],state:'open'}).map(f=>f.title).sort()).toEqual(['A fixed buffer, guarded','Looks odd']);
  // The issue goes the way of any other: a triage looks at it, beside the next kind.
  await h.webhook('issues',w.gh.payload('opened',repo,1));
  const next=[] as any[];
  for(let n=0;n<2;n++){const t=await c.next('task.assign');next.push(t);await w.done(c,t,t.role.name==='triage'?'A known limit.\nPATHS: none':'Nothing found.')}
  next.sort((x,y)=>x.number-y.number);
  expect(next).toMatchObject([{number:0,role:{name:'audit'}},{number:1,role:{name:'triage'}}]);
  expect(next[0].instructions).toContain(KINDS.portability!.text);
 }finally{await h.stop()}
},30000);

test('a kind done rests, then looks only at what was merged since; with nothing merged there is no audit',async()=>{
 const w=await world(),{h}=w;
 try{
  const c=await w.node();
  let first='';
  for(let i=0;i<Object.keys(KINDS).length;i++){const a=await c.next('task.assign');first||=a.ref;await w.done(c,a,'Nothing found.')}
  expect(w.audits().map(x=>x.kind)).toEqual(Object.keys(KINDS));
  await h.hub.audits.idle();
  expect(h.hub.audits.due(repo)).toEqual([]);
  w.pass(restMs+1);
  expect(h.hub.audits.due(repo)).toEqual([]);
  h.db.insert('item',{repo,number:50,kind:'pr',title:'Faster joins',state:'closed',merged:1,url:'u',updated_at:h.hub.store.now()});
  expect(h.hub.audits.due(repo)[0]).toEqual({kind:'limits',since:first});
  await w.until(()=>h.db.get<{type:string}>('event',{type:'hub.idle'})!==null);
  h.hub.audits.look();
  const a=await c.next('task.assign');
  expect(a.instructions).toContain(`${first}..HEAD`);
  await w.done(c,a,'Nothing found.');
  // Nothing was opened on GitHub for any of them.
  expect(w.titles()).toEqual([]);
 }finally{await h.stop()}
},30000);

test('off by default: nothing is opened or filed; nobody turns it on without a reason',async()=>{
 const w=await world({on:false}),{h}=w;
 try{
  await w.node();
  await w.until(()=>h.db.exists('event',{type:'hub.idle'}));
  h.hub.audits.look();await h.hub.audits.idle();
  expect(w.titles()).toEqual([]);
  await expect(h.tool(createToken(h.db,'lead',Date.now(),'lead'),'project_set',{repo,audit:'on'})).rejects.toThrow('why is required');
 }finally{await h.stop()}
});

test('as many kinds at once as agents are free, each once and none in the queue; the next as an agent is free again',async()=>{
 const w=await world(),{h}=w;
 try{
  const c=await w.node(3),kinds=Object.values(KINDS),got=[] as any[];
  for(let i=0;i<3;i++)got.push(await c.next('task.assign'));
  expect(got.map(a=>a.title)).toEqual(kinds.slice(0,3).map(k=>`Audit: ${k.title}`));
  expect(new Set(got.map(a=>a.task)).size).toBe(3);
  h.hub.audits.look();await h.hub.audits.idle();
  expect(w.audits()).toHaveLength(3);
  expect(h.db.exists('task',{state:'open'})).toBe(false);
  await w.done(c,got[1],'Nothing found.');
  expect((await c.next('task.assign')).title).toBe(`Audit: ${kinds[3]!.title}`);
  expect(w.audits().map(a=>a.kind)).toEqual(Object.keys(KINDS));
 }finally{await h.stop()}
},30000);

test('an older node, which would refuse work without an issue, is not given an audit, and none waits for it',async()=>{
 const w=await world(),{h}=w;
 try{
  await w.node(1,false);
  await w.until(()=>h.db.exists('event',{type:'hub.idle'}));
  h.hub.audits.look();await h.hub.audits.idle();
  expect(w.audits()).toEqual([]);
  const c=await w.node();
  h.hub.audits.look();
  expect((await c.next('task.assign')).role.name).toBe('audit');
 }finally{await h.stop()}
});

// Until 1.13.12 audits were kept on an issue the hub opened.
async function kept(state:'open'|'closed'){
 const w=await world({on:false}),{h,gh}=w,now=h.hub.store.now();
 h.db.insert('item',{repo,number:7,kind:'issue',title:'Kinetic: audits of the code',state,url:'u',updated_at:now});
 for(const [key,value] of [['audit_issue','7'],['audit','on']])h.db.insert('project_setting',{repo,key,value,updated_at:now});
 const task=h.db.insert('task',{repo,kind:'issue',number:7,ref:'a'.repeat(40),role:'audit',title:'Kinetic: audits of the code',state:'done',created_at:now-5}).id;
 h.hub.store.write(emit=>emit('audit.opened',`${repo}#7`,{repo,number:7,kind:'limits',task,ref:'a'.repeat(40)},false));
 return {...w,again:()=>{const a=audits(h.hub.store,h.hub.coord,h.hub.findings,{items:h.hub.items});a.stop();return a}};
}
test('audits kept on an issue go on without it: what was done counts, its closing cancels none, and it asks for nothing',async()=>{
 const w=await kept('open'),{h}=w;
 try{
  const a=w.again();
  expect(h.hub.settings.get(repo).audit).toBe(true);
  expect(a.due(repo)[0]).toEqual({kind:'portability',since:null});
  expect(planner(h.hub.store,{rounds:6}).stops({repo,number:7,kind:'issue',role:'triage'}).map(s=>s.reason)).toEqual(['audit']);
  const live=h.db.insert('task',{repo,kind:'issue',number:7,ref:'a'.repeat(40),role:'audit',title:'t',state:'open',created_at:1}).id;
  h.hub.coord.cancelItem(repo,7,'closed');
  expect(h.hub.coord.task(live)!.state).toBe('open');
  // Closed after the move: the setting alone counts.
  h.db.update('item',{repo,number:7},{state:'closed'});
  w.again();
  expect(h.hub.settings.get(repo).audit).toBe(true);
 }finally{await h.stop()}
});
test('a project that had stopped its audits by closing their issue has them off, once: turned on again they stay on',async()=>{
 const w=await kept('closed'),{h}=w;
 try{
  w.again();
  expect(h.hub.settings.get(repo).audit).toBe(false);
  await h.tool(w.op,'project_set',{repo,audit:'on'});
  w.again();
  expect(h.hub.settings.get(repo).audit).toBe(true);
 }finally{await h.stop()}
});
