import {expect,test} from 'bun:test';
import {KINDS} from './audit';
import {checksSaid,perCheck} from './finding-checks';
import {fakeGitHub,startHub} from './testing';
import {createToken} from './tokens';

// What agents report outside their task is checked by agents with nothing else to do, and only what stands becomes an issue.

const repo='octo/project';
async function world(findings:[severity:string,path:string,title:string,evidence?:string][],o:{on?:boolean,agents?:number}={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo,files:{'src/a.c':'int a[16];\n'}});
 let clock=Date.now();
 const h=await startHub({fake:gh,catalog:true,rules:true,now:()=>clock,idle:{delayMs:10,quietMs:0,leadWaitMs:0}});
 await h.hub.start();
 // Every kind of audit was just done, so that only the findings are left.
 for(const kind of Object.keys(KINDS)){
  const task=h.db.insert('task',{repo,kind:'issue',number:0,ref:'a'.repeat(40),role:'audit',title:'x',state:'done',created_at:clock}).id;
  h.hub.store.write(emit=>emit('audit.opened',repo,{repo,kind,task,ref:'a'.repeat(40)},false));
 }
 const said=(list:typeof findings,id=h.db.insert('task',{repo,kind:'issue',number:5,ref:'a'.repeat(40),role:'fix',title:'x',state:'done',created_at:clock,ended_at:clock}).id)=>{
  h.db.update('task',{id},{output:list.map(([s,p,t,e])=>`FINDING: ${s} ${p} — ${t}${e===undefined?'':`\n${e}`}\n`).join('\n')});
  return h.hub.findings.record(id);
 };
 const ids=said(findings);
 const op=createToken(h.db,'ops',clock,'operator');
 if(o.on!==false)await h.tool(op,'project_set',{repo,audit:'on'});
 const until=async(f:()=>boolean)=>{for(let i=0;i<300&&!f();i++)await Bun.sleep(10);expect(f()).toBe(true)};
 const c=await h.connect(h.pairNode({login:'alice',id:7}));
 await c.request('ready',{agents:o.agents??1,projects:'all',drafts:true,project_work:true,agents_detail:[{name:'claude',state:'ready'}]});
 const done=(a:any,output:string)=>c.request('task.done',{task:a.task,attempt:a.attempt,output,patch:''});
 const get=(id:number)=>h.hub.findings.get(id)!;
 const settle=async()=>{h.hub.audits.look();await h.hub.audits.idle()};
 return {gh,h,c,op,ids,said,until,done,get,settle,pass:(ms:number)=>{clock+=ms},titles:()=>(gh.items.get(repo)??[]).map(i=>i.title),
  checks:()=>h.db.find<{data:string}>('event',{type:'finding.checking'},{order:'seq',cols:['data']}).map(e=>JSON.parse(e.data))};
}

test('CHECK lines: each outcome, marks around them, the last for a finding; anything else is left out',()=>{
 expect(checksSaid(['CHECK: 4 stands — prints 3, should 2','- **CHECK:** 5 same-as 4 — one cause','`CHECK: 6 known #31` - open there','CHECK: 7 fixed: gives 2 now','CHECK: 8 minor — nobody nests 60','CHECK: 9 perhaps — x','CHECKED: 10 stands','CHECK: 4 unclear — no build'].join('\n')))
  .toEqual([{id:4,says:'unclear',why:'no build'},{id:5,says:'same',of:4,why:'one cause'},{id:6,says:'known',of:31,why:'open there'},{id:7,says:'fixed',why:'gives 2 now'},{id:8,says:'minor',why:'nobody nests 60'}]);
});

test('a reason keeps its code as written, without the emphasis around the line, and says where it was cut',()=>{
 const why=(line:string)=>checksSaid(line)[0]?.why;
 expect(why('CHECK: 4 fixed — `ray_err_path` shortens it; `a*b` and x_y * z_w stay')).toBe('`ray_err_path` shortens it; `a*b` and x_y * z_w stay');
 expect(why('**CHECK: 4 stands — `ray_max` gives 3**')).toBe('`ray_max` gives 3');
 expect(why('**CHECK:** `4` **stands** — gives `ray_max`')).toBe('gives `ray_max`');
 expect(why('- **CHECK: 4 _stands_:** 3, not 2')).toBe('3, not 2');
 expect(why('`CHECK: 4 same-as 5 — my_name`')).toBe('my_name');
 expect(checksSaid('CHECK: 4 standsx — no')).toEqual([]);
 const long=why(`CHECK: 4 stands — ${'x'.repeat(900)}`)!;
 expect(long.endsWith('…')).toBe(true);
 expect(`Known as #999999999: ${long} (task 9999999)`.length).toBeLessThanOrEqual(500);
});

test('free agents check what others reported; what stands is filed once per cause, the rest is settled, and nothing is checked twice',async()=>{
 const w=await world([['medium','src/a.c:1','Sum doubles alone','sum gives 6, not 3'],['medium','src/a.c:2','Avg doubles alone','avg gives 6'],['high','src/a.c:3','Read past the end','ASan stops'],
  ['medium','src/a.c:4','Loses a row','4 of 5 rows'],['medium','src/a.c:5','Sixty nested lets crash','segfault at 60'],['medium','src/a.c:6','Slow start','2 s'],
  ['medium','src/a.c:7','No evidence'],['low','src/a.c:8','A fixed buffer','guarded']]),[sum,avg,past,row,lets,slow,bare,low]=w.ids as number[];
 try{
  const a=await w.c.next('task.assign');
  expect(a).toMatchObject({number:0,role:{name:'verify',kind:'reads'},title:'Check findings: src/a.c'});
  for(const id of [sum,avg,past,row,lets,slow])expect(a.instructions).toContain(`### ${id} (`);
  // The gravest first; those not to be checked are only named.
  expect(a.instructions.indexOf(`### ${past} (`)).toBeLessThan(a.instructions.indexOf(`### ${sum} (`));
  for(const id of [bare,low]){expect(a.instructions).not.toContain(`### ${id} (`);expect(a.instructions).toContain(`- ${id}: `)}
  expect(w.titles()).toEqual([]);
  await w.done(a,[`CHECK: ${sum} stands — 6 on this build, 3 expected`,`CHECK: ${avg} same-as ${sum} — the same rewrite`,`CHECK: ${past} fixed — the bound came with #12`,`CHECK: ${row} known #31 — the same rows`,
   `CHECK: ${lets} minor — nobody nests 60`,`CHECK: ${slow} unclear — no such machine`,'','FINDING: medium src/a.c:9 — Max doubles alone','max gives 6'].join('\n'));
  await w.until(()=>w.titles().length===1);
  await w.settle();
  expect(w.titles()).toEqual(['Sum doubles alone']);
  expect(w.gh.items.get(repo)![0]!.body).toContain('6 on this build, 3 expected');
  expect(w.get(sum)).toMatchObject({state:'filed',reports:1});
  expect(w.get(avg)).toMatchObject({state:'merged',merged_into:sum});
  expect(w.get(past)).toMatchObject({state:'dismissed',why:expect.stringContaining('Fixed: the bound came with #12')});
  expect(w.get(row)).toMatchObject({state:'dismissed',why:expect.stringContaining('Known as #31')});
  expect(w.get(lets)).toMatchObject({state:'open',severity:'low'});
  expect(w.get(slow)).toMatchObject({state:'open',severity:'medium'});
  // What the check saw beside its own is on the list, for people: checks do not feed themselves.
  expect(w.h.hub.findings.list({repos:[repo],state:'open'}).map(f=>f.title)).toContain('Max doubles alone');
  expect(w.checks()).toHaveLength(1);
  // A person's word stands: put back, it is not dismissed again on the old report.
  w.pass(1000);
  w.h.hub.findings.reopen(past!,{login:'boss'});
  await w.settle();
  expect(w.get(past)!.state).toBe('open');
 }finally{await w.h.stop()}
},30000);

test('one task per file at a time, a few findings each; several files side by side as agents are free',async()=>{
 const many=Array.from({length:perCheck+3},(_,i)=>['medium',`src/a.c:${i+1}`,`Fault number ${'abcdefghijklmnop'[i]}`,'x'] as [string,string,string,string]);
 const w=await world([...many,['medium','src/b.c:1','Another file','y']],{agents:4});
 try{
  const got=[await w.c.next('task.assign'),await w.c.next('task.assign')];
  expect(got.map(a=>a.title).sort()).toEqual(['Check findings: src/a.c','Check findings: src/b.c']);
  await w.settle();
  expect(w.checks()).toHaveLength(2);
  expect(w.checks().find(c=>c.path==='src/a.c').findings).toHaveLength(perCheck);
  await w.done(got.find(a=>a.title.endsWith('a.c')),'I could not build it.');
  const next=await w.c.next('task.assign');
  expect(next.title).toBe('Check findings: src/a.c');
  const [first,,second]=w.checks();
  expect(second.findings).toHaveLength(3);
  expect(second.findings.some((id:number)=>first.findings.includes(id))).toBe(false);
 }finally{await w.h.stop()}
},30000);

test('audit off: findings wait for people, as before',async()=>{
 const w=await world([['high','src/a.c:1','Read past the end','ASan stops']],{on:false});
 try{
  await w.until(()=>w.h.db.exists('event',{type:'hub.idle'}));
  await w.settle();
  expect(w.checks()).toEqual([]);
  expect(w.titles()).toEqual([]);
 }finally{await w.h.stop()}
});
