import {expect,test} from 'bun:test';
import {KINDS,auditTitle,restMs} from './audit';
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
 const node=async(agents=1)=>{const c=await h.connect(h.pairNode({login:'alice',id:7}));await c.request('ready',{agents,projects:'all',drafts:true,agents_detail:[{name:'claude',state:'ready'}]});return c};
 const done=(c:any,a:any,output:string)=>c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
 return {gh,h,op,node,done,until,audits,pass:(ms:number)=>{clock+=ms},titles:()=>gh.items.get(repo)!.map(i=>i.title)};
}

test('free agents audit the code one kind at a time; what is proved is filed as an issue and triaged, the rest is kept',async()=>{
 const w=await world(),{h}=w;
 try{
  const c=await w.node();
  const a=await c.next('task.assign');
  expect(a).toMatchObject({repo,kind:'issue',role:{name:'audit',kind:'reads'}});
  expect(a.instructions).toContain(KINDS.limits!.text);
  expect(a.instructions).toContain('go through the whole source');
  expect(w.titles()).toEqual([auditTitle]);
  // The issue it is kept on asks for nothing else.
  expect(planner(h.hub.store,{rounds:6}).stops({repo,number:a.number,kind:'issue',role:'triage'}).map(s=>s.reason)).toEqual(['audit']);
  await w.done(c,a,['I went through src.','','FINDING: high src/a.c:1 — A 17th column is dropped without an error','`./a 17` prints 16 columns','',
   'FINDING: medium src/a.c:2 — Looks odd','','FINDING: low src/a.c:3 — A fixed buffer, guarded','a[16], refused past it'].join('\n'));
  // One proved: an issue. Without evidence or of low severity: only on the findings list.
  await w.until(()=>w.titles().length===2);
  expect(w.titles()[1]).toBe('A 17th column is dropped without an error');
  expect(w.gh.items.get(repo)![1]!.body).toContain('Kinetic\'s audit of the code found this');
  expect(h.hub.findings.list({repos:[repo],state:'open'}).map(f=>f.title).sort()).toEqual(['A fixed buffer, guarded','Looks odd']);
  // The issue goes the way of any other: a triage looks at it, beside the next kind.
  await h.webhook('issues',w.gh.payload('opened',repo,2));
  const next=[] as any[];
  for(let n=0;n<2;n++){const t=await c.next('task.assign');next.push(t);await w.done(c,t,t.role.name==='triage'?'A known limit.\nPATHS: none':'Nothing found.')}
  next.sort((x,y)=>x.number-y.number);
  expect(next).toMatchObject([{number:a.number,role:{name:'audit'}},{number:2,role:{name:'triage'}}]);
  expect(next[0].instructions).toContain(KINDS.portability!.text);
 }finally{await h.stop()}
},30000);

test('a kind done rests, then looks only at what was merged since; with nothing merged there is no audit',async()=>{
 const w=await world(),{h,gh}=w;
 try{
  const c=await w.node();
  let first='',number=0;
  for(let i=0;i<Object.keys(KINDS).length;i++){const a=await c.next('task.assign');first||=a.ref;number=a.number;await w.done(c,a,'Nothing found.')}
  expect(w.audits().map(x=>x.kind)).toEqual(Object.keys(KINDS));
  await h.hub.audits.idle();
  expect(h.hub.audits.due(repo)).toBeNull();
  w.pass(restMs+1);
  expect(h.hub.audits.due(repo)).toBeNull();
  h.db.insert('item',{repo,number:50,kind:'pr',title:'Faster joins',state:'closed',merged:1,url:'u',updated_at:h.hub.store.now()});
  expect(h.hub.audits.due(repo)).toEqual({kind:'limits',since:first});
  await w.until(()=>h.db.get<{type:string}>('event',{type:'hub.idle'})!==null);
  h.hub.audits.look();
  const a=await c.next('task.assign');
  expect(a.instructions).toContain(`${first}..HEAD`);
  await w.done(c,a,'Nothing found.');
  // Closed: the project wants no more of them.
  gh.items.get(repo)!.find(i=>i.number===number)!.state='closed';
  await h.webhook('issues',gh.payload('closed',repo,number));
  const n=w.audits().length;
  h.hub.audits.look();await h.hub.audits.idle();
  expect(w.audits()).toHaveLength(n);
 }finally{await h.stop()}
},30000);

test('off by default: nothing is opened or filed; only operators turn it on',async()=>{
 const w=await world({on:false}),{h}=w;
 try{
  await w.node();
  await w.until(()=>h.db.exists('event',{type:'hub.idle'}));
  h.hub.audits.look();await h.hub.audits.idle();
  expect(w.titles()).toEqual([]);
  await expect(h.tool(createToken(h.db,'lead',Date.now(),'lead'),'project_set',{repo,audit:'on'})).rejects.toThrow('Only operators');
 }finally{await h.stop()}
});
