import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reportDigest} from './context';
import {openDatabase} from './database';
import {goalLedger,type GoalLineage} from './goals';
import {graph,GraphError} from './graph';
import {privateGraph,type PrivateSlice} from './private-graph';
import {Rdb} from './rdb';
import {store} from './store';
import {createToken} from './tokens';
import {fakeGitHub,startHub} from './testing';

// The private reader (private-graph.ts): the work graph and the goals, many refs at once, for the repositories a reader may see.

const repo='o/r',by={token:'lead',scope:'lead'};
function world(db:Rdb=new Rdb()){
 const clock={t:1000,asked:0},s=store(db,()=>{clock.asked++;return clock.t}),g=graph(s),l=goalLedger(s);
 const item=(number:number,o:Record<string,unknown>={})=>{db.insert('item',{repo,number,kind:'issue',title:`#${number}`,state:'open',url:'u',updated_at:1,...o});return `item:${String(o.repo??repo).toLowerCase()}#${number}`};
 const task=(o:Record<string,unknown>={})=>db.insert('task',{repo,kind:'issue',number:0,ref:'main',role:'fix',title:'t',state:'open',created_at:1,...o}).id as number;
 const plan=(number:number,o:Record<string,unknown>={})=>db.insert('plan',{repo,number,role:'fix',args:'{}',why:'w',by:'lead',created_at:1,state:'planned',...o}).id as number;
 const draft=(number:number,o:Record<string,unknown>={})=>db.insert('draft',{repo,number,base_ref:'main',state:'open',created_at:1,updated_at:1,...o}).id as number;
 const revision=(draft:number,n:number,task:number)=>{db.insert('draft_revision',{draft,n,task,attempt:1,patch:'',created_at:1});return `revision:${draft}/${n}`};
 const attempt=(task:number,n:number,ended_at:number|null=2)=>db.insert('attempt',{task,n,node:'p1',account:1,login:'ann',assigned_at:1,ended_at});
 const ask=(room:string,task?:number,o:Record<string,unknown>={})=>`question:${s.write(emit=>emit('room.message',room,{from:task?{kind:'agent',task}:{kind:'brain',name:'x',scope:'lead'},kind:'question',text:'Which?',mentions:[],...o})).seq}`;
 const link=(from:string,to:string,kind='blocks',o:Record<string,unknown>={})=>g.link({from,to,kind,why:'w',by:'lead',...o});
 const finish=(id:number,output:string)=>{
  const n=db.get<{attempts:number}>('task',{id},{cols:['attempts']})!.attempts+1;
  attempt(id,n);db.update('task',{id},{state:'done',attempts:n,output});
  return {n,sha:reportDigest(output)};
 };
 const create=(a:Record<string,unknown>={})=>l.create({key:'speed',repo,title:'Fast',criteria:['a','b'],budget:20,next:'Go',...a},by);
 const update=(a:Record<string,unknown>,key='speed')=>l.update({key,...a},by);
 const read=(scope:'all'|string[]='all',goals:GoalLineage=l.lineage)=>privateGraph(s,{scope:scope==='all'?scope:new Set(scope),goals});
 const slice=(...refs:string[])=>read().slice(refs);
 return {db,s,g,l,clock,item,task,plan,draft,revision,attempt,ask,link,finish,create,update,read,slice};
}
type World=ReturnType<typeof world>;
const lines=(s:PrivateSlice)=>s.edges.map(e=>`${e.from} ${e.kind} ${e.to}`).sort();
const plain=(s:PrivateSlice)=>({edges:lines(s),open:Object.fromEntries([...s.open].sort()),held_by:Object.fromEntries([...s.held_by].sort())});
const nothing={edges:[],open:{},held_by:{}};
function onDisk(check:(db:Rdb,reopen:()=>Rdb)=>void){
 const dir=mkdtempSync(join(tmpdir(),'private-graph-')),at=join(dir,'hub.rdb');let db:Rdb=openDatabase(at);
 try{check(db,()=>{db.close();return db=openDatabase(at)})}finally{try{db.close()}catch{/* closed */}rmSync(dir,{recursive:true,force:true})}
}

/** One of everything the graph links, in o/r. */
function everything(w:World){
 w.item(5);w.item(6);w.item(7,{kind:'pr'});
 const parent=w.task({number:5}),child=w.task({number:5,parent}),loose=w.task(),reader=w.task({number:5,role:'review'}),next=w.task({number:5,state:'done'});
 const d=w.draft(5,{pull_url:'https://github.com/o/r/pull/7'}),r1=w.revision(d,1,parent),r2=w.revision(d,2,next);
 w.db.update('task',{id:reader},{draft:d,draft_rev:1});w.db.update('task',{id:next},{draft:d,draft_rev:1});
 const step=w.plan(5),opened=w.plan(5,{state:'opened',task:parent});
 w.db.insert('pr_hold',{repo:'O/R',number:5,by:'lead',by_kind:'lead',why:'wait',at:1});
 const byAgent=w.ask('#o/r/5',parent),byLead=w.ask('#o/r/5'),inThread=w.ask(`#task/${child}`,child);
 const note=w.db.insert('memory',{repo:'',title:'n',text:'n',by:'lead',created_at:1,updated_at:1}).id;
 w.link('o/r#6','o/r#5');w.link(`task:${loose}`,'o/r#5','blocks',{condition:'task_success'});w.link('o/r#6',`plan:${step}`);
 w.link('o/r#5','o/r#6','relates');w.link(`note:${note}`,'topic:joins','about');w.link(`note:${note}`,`task:${loose}`,'about');
 w.db.insert('edge',{src:`task:${loose}`,dst:'hold:o/r#5',kind:'blocks',why:'w',by:'lead',at:1});
 w.db.insert('edge',{src:'checks:o/r#7',dst:'item:o/r#6',kind:'blocks',why:'w',by:'lead',at:1});
 w.db.insert('edge',{src:'time:2030-01-01T00:00:00.000Z',dst:'item:o/r#6',kind:'blocks',why:'w',by:'lead',at:1});
 const t=(n:number)=>`task:${n}`,p=(n:number)=>`plan:${n}`;
 return {parent:t(parent),child:t(child),loose:t(loose),reader:t(reader),next:t(next),r1,r2,step:p(step),opened:p(opened),byAgent,byLead,inThread,note:`note:${note}`,
  refs:['item:o/r#5','item:o/r#6','item:o/r#7',t(parent),t(child),t(loose),t(reader),t(next),r1,r2,p(step),p(opened),`note:${note}`,'topic:joins']};
}

test('every link of the graph is found from each end that can be asked for, and no other',()=>{
 const w=world(),x=everything(w);
 const expected=[
  `${x.child} part-of ${x.parent}`,...[x.parent,x.child,x.reader,x.next].map(t=>`${t} part-of item:o/r#5`),
  `${x.parent} produces ${x.r1}`,`${x.next} produces ${x.r2}`,`${x.reader} reviews ${x.r1}`,`${x.next} continues ${x.r1}`,
  `${x.r1} part-of item:o/r#5`,`${x.r2} part-of item:o/r#5`,`${x.step} part-of item:o/r#5`,`${x.opened} part-of item:o/r#5`,`${x.opened} produces ${x.parent}`,
  'hold:o/r#5 blocks item:o/r#5',`${x.byAgent} blocks ${x.parent}`,`${x.byLead} blocks item:o/r#5`,`${x.inThread} blocks ${x.child}`,'item:o/r#7 fixes item:o/r#5',
  'item:o/r#6 blocks item:o/r#5',`${x.loose} blocks item:o/r#5`,`item:o/r#6 blocks ${x.step}`,'item:o/r#5 relates item:o/r#6',
  `${x.note} about topic:joins`,`${x.note} about ${x.loose}`,`${x.loose} blocks hold:o/r#5`,'checks:o/r#7 blocks item:o/r#6','time:2030-01-01T00:00:00.000Z blocks item:o/r#6',
 ].sort();
 expect(lines(w.slice(...x.refs))).toEqual(expected);
 // Asked alone, each ref gives exactly the links with it at one end.
 for(const ref of x.refs)expect(lines(w.slice(ref))).toEqual(expected.filter(e=>e.split(' ').includes(ref)));
 // drawn or not
 const all=w.slice(...x.refs).edges;
 expect(all.filter(e=>!e.derived)).toHaveLength(9);
 expect(all.every(e=>Object.keys(e).sort().join()==='derived,from,kind,to')).toBe(true);
});

test('the batch against today\'s graph: the same links, open and holders, but what it finds from the other end, item 0 and links between two others',()=>{
 const w=world(),x=everything(w),visible=()=>true,line=(e:{from:string,to:string,kind:string,why:string,derived?:string})=>`${e.from} ${e.kind} ${e.to} ${e.why} ${e.derived??''}`;
 const batch=w.g.hop(x.refs,visible),union=new Set<string>();
 const extra:string[]=[];
 for(const ref of x.refs){
  const old=w.g.around(ref,1),one=w.g.hop([ref],visible);
  const today=old.edges.filter(e=>(e.from===ref||e.to===ref)&&!/#0$/.test(e.to)).map(line);
  for(const e of today){expect(one.edges.map(line)).toContain(e);union.add(e)}
  for(const e of one.edges)if(!today.includes(line(e)))extra.push(`${ref}: ${e.from} ${e.kind} ${e.to}`);
  // A question to the agent is all that holds more here.
  const asked=one.edges.filter(e=>e.to===ref&&e.derived==='room'&&ref.startsWith('task:')).map(e=>e.from);
  expect([...one.held_by.get(ref)!].sort()).toEqual([...old.held_by,...asked].sort());
  expect([...batch.held_by.get(ref)!].sort()).toEqual([...one.held_by.get(ref)!].sort());
  for(const [r,open] of one.open){expect([r,open]).toEqual([r,w.g.open(r)]);expect(batch.open.get(r)).toBe(open)}
 }
 expect(extra.sort()).toEqual([
  `item:o/r#5: ${x.child} part-of item:o/r#5`,`item:o/r#5: ${x.r1} part-of item:o/r#5`,`item:o/r#5: ${x.r2} part-of item:o/r#5`,
  'item:o/r#7: item:o/r#7 fixes item:o/r#5',`${x.parent}: ${x.byAgent} blocks ${x.parent}`,`${x.child}: ${x.inThread} blocks ${x.child}`,
 ].sort());
 for(const e of union)expect(batch.edges.map(line)).toContain(e);
});

test('an answered or dismissed question is no link; a project\'s own work (number 0) is on no item',()=>{
 const w=world(),a=w.task(),b=w.task();w.item(5);
 const q=w.ask('#o/r/5'),q2=w.ask('#o/r/5'),q3=w.ask('#o/r/5');
 w.s.write(emit=>emit('room.message','#o/r/5',{from:{kind:'person',login:'ann'},kind:'answer',reply_to:Number(q.split(':')[1]),text:'this'}));
 w.db.insert('need_dismissed',{account:1,seq:Number(q2.split(':')[1]),at:1});
 expect(w.slice('o/r#5').held_by.get('item:o/r#5')).toEqual([q3]);
 w.plan(0);w.draft(0,{pull_url:'https://github.com/o/r/pull/9'});w.db.insert('pr_hold',{repo,number:0,by:'lead',by_kind:'lead',why:'w',at:1});
 w.db.insert('edge',{src:'item:o/r#0',dst:`task:${a}`,kind:'blocks',why:'w',by:'lead',at:1});
 expect(plain(w.slice('o/r#0',`task:${a}`,`task:${b}`,'plan:1','o/r#9'))).toEqual({edges:[],open:{[`task:${a}`]:true,[`task:${b}`]:true,'plan:1':true},held_by:{[`task:${a}`]:[],[`task:${b}`]:[],'plan:1':[]}});
});

test('a question an agent asked in another item\'s room or another task\'s is found from its task too',()=>{
 const w=world(),t=w.task({number:5}),u=w.task();w.item(6);
 const q=[w.ask('#o/r/6',t),w.ask(`#task/${u}`,t)];
 w.ask('#lobby',t);
 const held={[`task:${t}`]:q};
 expect(Object.fromEntries(w.slice(`task:${t}`).held_by)).toEqual(held);
 expect(Object.fromEntries(w.slice(`task:${t}`,'o/r#6',`task:${u}`).held_by)).toEqual({...held,'item:o/r#6':[],[`task:${u}`]:[]});
});

test('a planned step is held by its item\'s explicit gates, as today, each named in open; refs come back in one form',()=>{
 const w=world();w.item(5);w.item(8,{kind:'pr',repo:'Other/Repo'});w.item(6);
 const p=w.plan(5);
 w.link('other/repo#8','o/r#5','blocks',{condition:'pr_merged',base:'main'});w.link('o/r#6','o/r#5');
 const s=w.slice(`plan:0${p}`);
 expect(plain(s)).toEqual({edges:[`plan:${p} part-of item:o/r#5`],open:{[`plan:${p}`]:true,'item:o/r#5':true,'item:other/repo#8':true},held_by:{[`plan:${p}`]:['item:other/repo#8']}});
 expect(w.g.around(`plan:${p}`).held_by).toEqual(['item:other/repo#8']);
 // Out of the reader's sight it holds nothing here.
 expect(plain(w.read([repo]).slice([`plan:${p}`]))).toMatchObject({open:{'item:o/r#5':true},held_by:{[`plan:${p}`]:[]}});
 expect([...w.slice('O/R#6','item:o/r#6',' o/r#6 ').held_by.keys()]).toEqual(['item:o/r#6']);
});

test('scope: nothing outside it in any output, a hidden ref is as one that is not there, and readers share nothing',()=>{
 const w=world();
 w.item(1,{repo:'In/A'});w.item(2,{repo:'In/A'});w.item(1,{repo:'out/b'});
 const ta=w.task({repo:'In/A',number:1}),tb=w.task({repo:'out/b',number:1}),pb=w.plan(1,{repo:'out/b'}),db_=w.draft(1,{repo:'out/b'}),rb=w.revision(db_,1,tb);
 w.attempt(ta,1);w.attempt(tb,1);
 w.link('out/b#1','in/a#1');w.link('in/a#2','in/a#1');w.link(`task:${tb}`,'in/a#2');w.link(`plan:${pb}`,`task:${ta}`);w.link('in/a#1','out/b#1','relates');
 w.db.insert('edge',{src:'item:out/b#9',dst:'item:in/a#3',kind:'blocks',why:'w',by:'lead',at:1});
 w.db.insert('edge',{src:'item:in/a#4',dst:'item:in/a#2',kind:'blocks',why:'w',by:'lead',at:1});
 // Asked in the other project's room by an agent of this one.
 w.ask('#out/b/1',ta);
 const note=w.db.insert('memory',{repo:'',title:'n',text:'n',by:'lead',created_at:1,updated_at:1}).id;
 w.link(`note:${note}`,'in/a#1','about');w.link(`note:${note}`,'topic:joins','about');
 w.create({key:'ours',repo:'In/A'});w.create({key:'theirs',repo:'out/b'});
 w.update({revision:1,link:[ta]},'ours');w.update({revision:1,link:[tb]},'theirs');
 const hidden=['out/b#1',`task:${tb}`,`plan:${pb}`,rb,`note:${note}`,'topic:joins','goal:theirs','criterion:theirs/1/0',`attempt:${tb}/1`];
 const absent=['out/b#77','in/a#77','task:999','plan:999','revision:99/1','note:999','topic:none','goal:none','criterion:none/1/0','criterion:ours/9/0','criterion:ours/1/9','attempt:999/1',`attempt:${ta}/9`];
 const a=w.read(['in/a']);
 for(const ref of [...hidden,...absent])expect([ref,plain(a.slice([ref]))]).toEqual([ref,nothing]);
 // An item only a hidden link names is not there either.
 expect(plain(a.slice(['in/a#3']))).toEqual(nothing);
 const mine=['in/a#1','in/a#2',`task:${ta}`,'goal:ours'];
 const s=a.slice([...mine,...hidden,...absent]);
 expect(plain(s)).toEqual(plain(a.slice(mine)));
 // Inside and outside holders: the inside one alone; an unseen blocker inside still shows.
 expect(Object.fromEntries(s.held_by)).toEqual({'item:in/a#1':['item:in/a#2'],'item:in/a#2':['item:in/a#4'],[`task:${ta}`]:[]});
 expect(s.open.get('item:in/a#4')).toBe(true);
 const text=JSON.stringify(plain(s));
 for(const x of ['out/b',`task:${tb}`,`plan:${pb}`,'revision:','note:','topic:','theirs','question:',`attempt:${tb}`])expect([x,text.includes(x)]).toEqual([x,false]);
 // Then another scope on the same store, and the first again.
 const b=plain(w.read(['out/b']).slice([...mine,...hidden]));
 expect(JSON.stringify(b)).not.toMatch(new RegExp(`in/a|ours|"task:${ta}"`));
 expect(Object.keys(b.held_by).sort()).toEqual(['item:out/b#1',`plan:${pb}`,rb,`task:${tb}`].sort());
 expect(b.edges).toContain(`task:${tb} part-of goal:theirs`);
 expect(plain(a.slice(mine))).toEqual(plain(s));
 expect(plain(w.read([]).slice([...mine,...hidden]))).toEqual(nothing);
});

/** Counts the fetches of the database by table, and the queries of the graph's Datalog rules. */
function counted<T>(db:Rdb,run:()=>T){
 const tables:Record<string,number>={},real=db.q,table=db.ray.table;let datalog=0;
 db.q=function(src,params){for(const t of new Set([...src.matchAll(/\$([a-z_]+)/g)].map(m=>m[1]!)))tables[t]=(tables[t]??0)+1;return real.call(db,src,params)};
 db.ray.table=function(this:unknown,...a:Parameters<typeof table>){if(String(a[0]).includes('kg_'))datalog++;return table.apply(db.ray,a)} as typeof table;
 try{return {value:run(),tables,get datalog(){return datalog}}}finally{db.q=real;db.ray.table=table}
}

test('fetches stay the same for 1, 50 and 200 refs of each kind and of a mix; no Datalog runs; lineage is called twice at most',()=>{
 const w=world(),N=200,kinds:Record<string,string[]>={item:[],pull:[],task:[],plan:[],revision:[],attempt:[],note:[],criterion:[],unrun:[]};
 w.db.tx(()=>{for(let i=1;i<=N;i++){
  w.item(i);w.item(1000+i,{kind:'pr'});
  const t=w.task({number:i}),d=w.draft(i,{pull_url:`https://github.com/o/r/pull/${1000+i}`}),r=w.revision(d,1,t),c=w.task({number:i,parent:t,draft:d,draft_rev:1}),n=w.task({number:i,role:'review',draft:d,draft_rev:1});
  const p=w.plan(i,{state:'opened',task:n}),m=w.db.insert('memory',{repo:'',title:'n',text:'n',by:'lead',created_at:1,updated_at:1}).id;
  w.attempt(t,1);w.ask(`#o/r/${i}`,t);w.db.insert('pr_hold',{repo,number:i,by:'lead',by_kind:'lead',why:'w',at:1});
  w.db.insert('pr_state',{repo,number:1000+i,status:JSON.stringify({head:null,blockers:[]}),updated_at:1});
  const edge=(src:string,dst:string,kind='blocks',requirement:string|null=null)=>w.db.insert('edge',{src,dst,kind,why:'w',by:'lead',at:1,requirement});
  edge(`item:o/r#${1000+i}`,`item:o/r#${i}`);edge(`task:${c}`,`item:o/r#${i}`,'blocks','task_success');edge(`plan:${p}`,`task:${t}`);edge(`checks:o/r#${1000+i}`,`plan:${p}`);edge(`note:${m}`,`task:${t}`,'about');edge(`item:o/r#${i}`,`revision:${d}/1`);
  const add=(k:string,ref:string)=>kinds[k]!.push(ref);
  add('item',`o/r#${i}`);add('pull',`o/r#${1000+i}`);add('task',`task:${t}`);add('plan',`plan:${p}`);add('revision',r);add('attempt',`attempt:${t}/1`);add('note',`note:${m}`);add('criterion',`criterion:g${i}/1/0`);
 }
 // Reports completed without a run (attempt 0).
 for(let i=0;i<N;i++)kinds.unrun!.push(`attempt:${w.task({state:'done',output:'a report'})}/0`);
 });
 let calls=0;
 // No report's text is read to know that there is one.
 const rows=w.db.all;let bodies=0;
 w.db.all=function(...a:Parameters<typeof rows>){const got=rows.apply(w.db,a);if(got.some(r=>'output' in (r as object)))bodies++;return got} as typeof rows;
 // A stub: a goal for each key asked for, and one per ten tasks.
 const goal=(key:string,tasks:number[])=>({key,repo,status:'active' as const,tasks,criteria_revision:1,revisions:[{criteria_revision:1,criteria:[{text:'a',previous:null}]}],
  evidence:tasks.map(task=>({criteria_revision:1,index:0,task,attempt:1,sha256:'x',verdict:'accepted' as const,current:true,stale:null}))});
 const stub:GoalLineage=(q={})=>{calls++;return q.keys?q.keys.map(k=>goal(k,[1+3*(Number(k.slice(1))-1)])):[goal('linking',[...q.tasks??[]])]};
 const cost=(refs:string[])=>{calls=0;const r=counted(w.db,()=>w.read('all',stub).slice(refs));expect(r.datalog).toBe(0);expect(r.value.edges.length).toBeGreaterThanOrEqual(refs.length);return {tables:r.tables,calls}};
 const most:Record<string,number>={};
 for(const [kind,refs] of Object.entries(kinds)){
  const one=cost(refs.slice(0,1));
  expect([kind,cost(refs.slice(0,50))]).toEqual([kind,one]);
  expect([kind,cost(refs)]).toEqual([kind,one]);
  expect(one.calls).toBeLessThanOrEqual(1);
  for(const [t,n] of Object.entries(one.tables))most[t]=Math.max(most[t]??0,n);
 }
 const names=Object.keys(kinds),mix=(n:number)=>Array.from({length:n},(_,i)=>kinds[names[i%names.length]!]![i]!);
 const some=cost(mix(50));
 expect(some.calls).toBe(2);
 expect(cost(mix(200))).toEqual(some);
 expect(bodies).toBe(0);
 // A bound of its own, so that a fetch per ref does not hide in both.
 for(const [t,n] of Object.entries(some.tables))expect([t,n<=8]).toEqual([t,true]);
});

test('each blocks link is evaluated once: both ends asked for, and a step that inherits it; a hidden one never',()=>{
 const w=world();w.item(1);w.item(2);w.item(3,{repo:'x/y'});
 const p=w.plan(2),q=w.plan(2),t=w.task();
 w.link(`task:${t}`,'o/r#2','blocks',{condition:'task_success'});w.link('o/r#1','o/r#2');w.link('x/y#3','o/r#2');
 const evaluated=(scope:'all'|string[],refs:string[])=>{w.clock.asked=0;const s=w.read(scope).slice(refs);return [w.clock.asked,s.held_by.get(`plan:${p}`)]};
 const refs=['o/r#1','o/r#2',`task:${t}`,`plan:${p}`,`plan:${q}`,'x/y#3'];
 // evaluate asks the clock once each time.
 expect(evaluated('all',refs)).toEqual([3,[`task:${t}`]]);
 expect(evaluated([repo],refs)).toEqual([2,[`task:${t}`]]);
});

test('goals: tasks, criteria and attempts are linked from each end; open says what is left',()=>{
 const w=world(),t=w.task(),u=w.task();
 w.create();w.update({revision:1,link:[t,u]});const one=w.finish(t,'one');w.attempt(u,1,null);
 w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r'}]});w.update({revision:3,criteria:['b','a']});
 const all=[
  `task:${t} part-of goal:speed`,`task:${u} part-of goal:speed`,`attempt:${t}/1 part-of task:${t}`,`attempt:${u}/1 part-of task:${u}`,
  'criterion:speed/4/0 part-of goal:speed','criterion:speed/4/1 part-of goal:speed','criterion:speed/1/0 was-part-of goal:speed','criterion:speed/1/1 was-part-of goal:speed',
  'criterion:speed/4/0 continues criterion:speed/1/1','criterion:speed/4/1 continues criterion:speed/1/0',
  `attempt:${t}/1 evidence criterion:speed/4/1`,`attempt:${t}/1 evidence-past criterion:speed/1/0`,
 ].sort();
 const refs=['goal:speed',`task:${t}`,`task:${u}`,`attempt:${t}/1`,`attempt:${u}/1`,...[1,4].flatMap(r=>[0,1].map(i=>`criterion:speed/${r}/${i}`))];
 const s=w.slice(...refs);
 expect(lines(s)).toEqual(all);
 expect(s.edges.every(e=>e.derived)).toBe(true);
 for(const ref of refs)expect(lines(w.slice(ref))).toEqual(all.filter(e=>e.split(' ').includes(ref)));
 expect(Object.fromEntries(s.open)).toEqual({'goal:speed':true,[`task:${t}`]:false,[`task:${u}`]:true,[`attempt:${t}/1`]:false,[`attempt:${u}/1`]:true,
  'criterion:speed/4/0':true,'criterion:speed/4/1':true,'criterion:speed/1/0':false,'criterion:speed/1/1':false});
 // Only the graph's own vertices are held.
 expect([...s.held_by.keys()].sort()).toEqual([`task:${t}`,`task:${u}`]);
 // The task of a criterion's evidence is no end of a link asked for.
 expect([...w.slice('criterion:speed/4/1').open.keys()].sort()).toEqual([`attempt:${t}/1`,'criterion:speed/1/0','criterion:speed/4/1','goal:speed']);
 // Attached, the evidence is not yet met: accepted on the report read (attempt and sha256 pinned), each criterion is closed.
 // The unassessed attachment it replaces is past.
 const accepted={task:t,reason:'r',attempt:one.n,sha256:one.sha,verdict:'accepted'};
 w.update({revision:4,evidence:[{criterion:0,...accepted},{criterion:1,...accepted}]});
 const met=w.slice('goal:speed','criterion:speed/4/0','criterion:speed/4/1');
 expect(lines(met).filter(l=>/ evidence/.test(l))).toEqual([`attempt:${t}/1 evidence criterion:speed/4/0`,`attempt:${t}/1 evidence criterion:speed/4/1`,`attempt:${t}/1 evidence-past criterion:speed/4/1`]);
 expect([met.open.get('criterion:speed/4/0'),met.open.get('criterion:speed/4/1'),met.open.get('goal:speed')]).toEqual([false,false,true]);
 w.update({revision:5,status:'done',next:''});
 expect(w.slice('goal:speed').open.get('goal:speed')).toBe(false);
});

/** The evidence links of the attempts of a task, as `KIND REVISION/INDEX` by attempt. */
const evidence=(w:World,...refs:string[])=>lines(w.slice(...refs)).filter(l=>/ evidence/.test(l)).map(l=>l.replace('criterion:speed/','').replace(/^attempt:\d+\//,''));
test('attempt 0: a report completed without a run is a closed attempt of its task, from each end; a queued task has none',()=>{
 const w=world(),done=(output:string|null='r\nVERDICT: approve')=>w.task({state:'done',attempts:0,output});
 const shown=done(),bare=done(),again=done(),queued=w.task(),empty=done(null),cancelled=w.task({state:'cancelled',output:'r'}),none=999;
 w.create({criteria:['a','b']});w.update({revision:1,link:[shown,bare,again,queued,empty,cancelled],evidence:[{criterion:0,task:shown,reason:'r'},{criterion:1,task:again,reason:'r'}]});
 w.db.update('task',{id:again},{state:'open'});
 const part=(t:number)=>`attempt:${t}/0 part-of task:${t}`,goal=(t:number)=>`task:${t} part-of goal:speed`,c=(i:number)=>`criterion:speed/1/${i}`;
 const links:Record<number,string[]>={[shown]:[`attempt:${shown}/0 evidence ${c(0)}`],[again]:[`attempt:${again}/0 evidence-stale ${c(1)}`],[bare]:[]};
 for(const t of [shown,bare,again]){
  const s=w.slice(`attempt:${t}/0`);
  expect([t,lines(s)]).toEqual([t,[...links[t]!,part(t)].sort()]);
  expect([t,s.open.get(`attempt:${t}/0`),s.open.get(`task:${t}`)]).toEqual([t,false,t===again]);
  const of=w.slice(`task:${t}`);
  expect([t,lines(of),of.open.get(`attempt:${t}/0`)]).toEqual([t,[part(t),goal(t)].sort(),false]);
 }
 for(const [i,t] of [shown,again].entries()){
  const s=w.slice(c(i));
  expect(lines(s)).toEqual([...links[t]!,`${c(i)} part-of goal:speed`].sort());
  expect(s.open.get(`attempt:${t}/0`)).toBe(false);
 }
 // Never run, or ended with no report: as one that is not there, and no attempt of the task.
 for(const t of [queued,empty,cancelled,none])expect([t,plain(w.slice(`attempt:${t}/0`))]).toEqual([t,nothing]);
 for(const t of [queued,empty,cancelled])expect([t,lines(w.slice(`task:${t}`))]).toEqual([t,[goal(t)]]);
 expect(plain(w.slice(`task:${none}`))).toEqual(nothing);
 // All at once: the same links, each once.
 const all=[shown,bare,again,queued,empty,cancelled,none],s=w.slice(...all.flatMap(t=>[`task:${t}`,`attempt:${t}/0`]));
 expect(lines(s)).toEqual([...[shown,bare,again].map(part),...Object.values(links).flat(),...all.slice(0,-1).map(goal)].sort());
 // Out of the reader's sight it is not there; no row was written for it.
 for(const t of [shown,bare,again])expect(plain(w.read(['x/y']).slice([`attempt:${t}/0`,`task:${t}`]))).toEqual(nothing);
 expect(w.db.count('attempt')).toBe(0);
 // Run after that, the recorded attempt 0 stays beside the new one.
 w.finish(again,'two');
 expect(lines(w.slice(`task:${again}`))).toEqual([part(again),`attempt:${again}/1 part-of task:${again}`,goal(again)].sort());
});

test('evidence holds, goes stale with its task, and is past once cleared or replaced; only the lineage says which',()=>{
 for(const [name,change] of Object.entries({
  reopened:(w:World,t:number)=>w.db.update('task',{id:t},{state:'open'}),
  'a new attempt':(w:World,t:number)=>w.finish(t,'two'),
  'a changed report':(w:World,t:number)=>w.db.update('task',{id:t},{output:'other'}),
  retired:(w:World,t:number)=>w.s.write(emit=>emit('task.opened',String(t),{content_retired:true})),
 })){
  const w=world(),t=w.task(),u=w.task();
  w.create();w.update({revision:1,link:[t,u]});const one=w.finish(t,'one');w.finish(u,'other one');
  w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r',attempt:one.n,sha256:one.sha,verdict:'accepted'}]});
  expect([name,evidence(w,'criterion:speed/1/0')]).toEqual([name,['1 evidence 1/0']]);
  expect(w.slice('criterion:speed/1/0').open.get('criterion:speed/1/0')).toBe(false);
  change(w,t);
  // Attempt 2 does not take over what attempt 1 showed.
  expect([name,evidence(w,'criterion:speed/1/0',`attempt:${t}/1`,`attempt:${t}/2`)]).toEqual([name,['1 evidence-stale 1/0']]);
  expect(w.slice('criterion:speed/1/0').open.get('criterion:speed/1/0')).toBe(true);
  // Replaced by another task's report, then that cleared.
  w.update({revision:3,evidence:[{criterion:0,task:u,reason:'r'}]});
  expect(lines(w.slice('criterion:speed/1/0')).filter(l=>/ evidence/.test(l))).toEqual([`attempt:${t}/1 evidence-past criterion:speed/1/0`,`attempt:${u}/1 evidence criterion:speed/1/0`]);
  w.update({revision:4,clear_evidence:[0]});
  expect(evidence(w,'criterion:speed/1/0')).toEqual(['1 evidence-past 1/0','1 evidence-past 1/0']);
  // The same report again: past and current both show, each once.
  w.update({revision:5,evidence:[{criterion:0,task:u,reason:'r'}]});
  expect(evidence(w,`attempt:${u}/1`)).toEqual(['1 evidence 1/0','1 evidence-past 1/0']);
 }
 // The ledger's word alone: a stub that says stale of a report that holds, and the other way round.
 const w=world(),t=w.task({state:'open'});w.attempt(t,1);
 for(const [stale,kind] of [['says so','evidence-stale'],[null,'evidence']] as const){
  const s=w.read('all',()=>[{key:'k',repo,status:'active',tasks:[t],criteria_revision:1,revisions:[{criteria_revision:1,criteria:[{text:'a',previous:null}]}],evidence:[{criteria_revision:1,index:0,task:t,attempt:1,sha256:'x',verdict:'accepted',current:true,stale}]}]).slice([`attempt:${t}/1`]);
  expect(lines(s)).toContain(`attempt:${t}/1 ${kind} criterion:k/1/0`);
 }
});

test('a criterion is closed only by current evidence that holds and is accepted: unassessed, partial, rejected or stale leave it open, and the edge kinds stay',()=>{
 const c='criterion:speed/1/0',kinds=(w:World,t:number)=>lines(w.slice(c)).filter(l=>/ evidence/.test(l)).map(l=>l.replace(`attempt:${t}/1 `,'').replace(` ${c}`,''));
 for(const verdict of [undefined,'partial','rejected','accepted'] as const){
  const w=world(),t=w.task();
  w.create();w.update({revision:1,link:[t]});const one=w.finish(t,'one');
  w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r',...verdict?{attempt:one.n,sha256:one.sha,verdict}:{}}]});
  expect([verdict,w.l.lineage({keys:['speed']})[0]!.evidence.map(e=>[e.verdict,e.current,e.stale])]).toEqual([verdict,[[verdict??null,true,null]]]);
  // Holding: an evidence edge whatever the verdict; closed only when accepted.
  expect([verdict,kinds(w,t),w.slice(c).open.get(c)]).toEqual([verdict,['evidence'],verdict!=='accepted']);
  // Stale: evidence-stale and open, accepted or not.
  w.db.update('task',{id:t},{state:'open'});
  expect([verdict,kinds(w,t),w.slice(c).open.get(c)]).toEqual([verdict,['evidence-stale'],true]);
  // Done again with the same report: it holds again, and is as closed as before.
  w.db.update('task',{id:t},{state:'done'});
  expect([verdict,kinds(w,t),w.slice(c).open.get(c)]).toEqual([verdict,['evidence'],verdict!=='accepted']);
  // Replaced by an unassessed report of its task's next attempt: past, and the criterion open however the old one was assessed.
  w.finish(t,'two');w.update({revision:3,evidence:[{criterion:0,task:t,reason:'r'}]});
  expect([verdict,lines(w.slice(c)).filter(l=>/ evidence/.test(l)),w.slice(c).open.get(c)]).toEqual([verdict,[`attempt:${t}/1 evidence-past ${c}`,`attempt:${t}/2 evidence ${c}`],true]);
 }
 // The lineage's word alone, every verdict and staleness: only accepted and not stale closes, and the kind follows staleness only.
 const w=world(),t=w.task({state:'done'});w.attempt(t,1);
 for(const verdict of [null,'partial','rejected','accepted'] as const)for(const stale of [null,'says so']){
  const s=w.read('all',()=>[{key:'k',repo,status:'active',tasks:[t],criteria_revision:1,revisions:[{criteria_revision:1,criteria:[{text:'a',previous:null}]}],
   evidence:[{criteria_revision:1,index:0,task:t,attempt:1,sha256:'x',verdict,current:true,stale}]}]).slice(['criterion:k/1/0']);
  expect([verdict,stale,lines(s),s.open.get('criterion:k/1/0')])
   .toEqual([verdict,stale,[`attempt:${t}/1 ${stale?'evidence-stale':'evidence'} criterion:k/1/0`,'criterion:k/1/0 part-of goal:k'],!(verdict==='accepted'&&!stale)]);
 }
 // Accepted but past (not current): an earlier revision's criterion is closed as any is, the current one stays open.
 const past=w.read('all',()=>[{key:'k',repo,status:'active',tasks:[t],criteria_revision:2,
  revisions:[{criteria_revision:1,criteria:[{text:'a',previous:null}]},{criteria_revision:2,criteria:[{text:'a',previous:0}]}],
  evidence:[{criteria_revision:1,index:0,task:t,attempt:1,sha256:'x',verdict:'accepted',current:false,stale:null}]}]).slice(['criterion:k/1/0','criterion:k/2/0']);
 expect(lines(past)).toContain(`attempt:${t}/1 evidence-past criterion:k/1/0`);
 expect([past.open.get('criterion:k/1/0'),past.open.get('criterion:k/2/0')]).toEqual([false,true]);
});

test('criteria reordered, reworded, removed and restored keep what was theirs; restored words regain nothing',()=>{
 const w=world(),t=w.task(),of=()=>lines(w.slice('goal:speed',...w.l.lineage({keys:['speed']})[0]!.revisions.flatMap(r=>r.criteria.map((_,i)=>`criterion:speed/${r.criteria_revision}/${i}`))))
  .map(l=>l.replace(/criterion:speed\//g,'').replace(`attempt:${t}/1`,'it')).filter(l=>!/part-of/.test(l)).sort();
 w.create();w.update({revision:1,link:[t]});w.finish(t,'one');
 w.update({revision:2,evidence:[{criterion:0,task:t,reason:'r'}]});
 const before=plain(w.slice('goal:speed'));
 w.update({revision:3,title:'Faster'});
 expect(plain(w.slice('goal:speed'))).toEqual(before);
 w.update({revision:4,criteria:['b','a']});          // reordered
 expect(of()).toEqual(['5/0 continues 1/1','5/1 continues 1/0','it evidence 5/1','it evidence-past 1/0']);
 w.update({revision:5,criteria:['b','a, reworded']}); // reworded
 const then=['5/0 continues 1/1','5/1 continues 1/0','6/0 continues 5/0','it evidence-past 1/0','it evidence-past 5/1'];
 expect(of()).toEqual(then);
 w.update({revision:6,criteria:['b']});              // removed
 w.update({revision:7,criteria:['b','a']});          // restored
 const last=[...then,'7/0 continues 6/0','8/0 continues 7/0'].sort();
 expect(of()).toEqual(last);
 expect(w.slice('criterion:speed/8/1').open.get('criterion:speed/8/1')).toBe(true);
 // Criteria and evidence in one update: the evidence is the new revision's.
 w.update({revision:8,criteria:['c','b'],evidence:[{criterion:0,task:t,reason:'r'}]});
 expect(of()).toEqual([...last,'9/1 continues 8/0','it evidence 9/0'].sort());
});

function retried(db:Rdb,reopen?:()=>Rdb){
 let w=world(db);const x=everything(w),t=w.task();
 w.create();w.update({revision:1,link:[t]});w.finish(t,'one');
 const refs=[...x.refs,'goal:speed',`task:${t}`,`attempt:${t}/1`,'criterion:speed/1/0','criterion:speed/3/0'],all=()=>plain(w.slice(...refs)),before=all();
 // Seen within its write, undone it leaves nothing.
 expect(()=>w.s.write(()=>{
  w.update({revision:2,criteria:['b','a'],evidence:[{criterion:0,task:t,reason:'r'}]});w.link('o/r#7','o/r#6');
  expect(all().edges).toContain(`attempt:${t}/1 evidence criterion:speed/3/0`);expect(all().held_by['item:o/r#6']).toContain('item:o/r#7');
  throw Error('undone');
 })).toThrow('undone');
 expect(all()).toEqual(before);
 const change={revision:2,criteria:['b','a'],evidence:[{criterion:0,task:t,reason:'r'}]};
 w.update(change);const after=all();
 expect(after).not.toEqual(before);
 expect(w.update(change)).toMatchObject({replayed:true});
 expect(all()).toEqual(after);
 if(reopen){w=world(reopen());expect(all()).toEqual(after)}
}
test('a replay adds nothing and an undone write leaves nothing: in memory',()=>{retried(new Rdb())});
test('a replay adds nothing and an undone write leaves nothing, and a restart gives the same: on disk',()=>onDisk((db,reopen)=>{db.checkpoint();retried(db,reopen)}));

test("a malformed ref, a gate other than an item's hold, or more than 500 refs is refused before anything is read",()=>{
 const w=world();w.item(1);let calls=0;
 const r=w.read('all',()=>{calls++;return []});
 const refused=(refs:string[])=>{const c=counted(w.db,()=>{expect(()=>r.slice(refs)).toThrow(GraphError)});expect([refs[0],c.tables]).toEqual([refs[0],{}])};
 for(const bad of ['','#12','o/r','task:x','goal:','goal:UPPER','goal:a/b','goal:a b','criterion:k','criterion:k/1','criterion:k/1/-1','criterion:K/1/0','attempt:1','attempt:1/x',
  'hold:o/r#0','question:1','checks:o/r#1','time:2030-01-01T00:00:00.000Z'])refused(['o/r#1',bad]);
 const many=Array.from({length:501},(_,i)=>`o/r#${i+1}`);
 refused(many);
 expect(calls).toBe(0);
 // 500 different ones, however often and however written.
 expect([...r.slice([...many.slice(0,500),...many.slice(0,500).map(x=>x.toUpperCase())]).held_by.keys()]).toEqual(['item:o/r#1']);
 const none=counted(w.db,()=>plain(r.slice([])));
 expect([none.value,none.tables]).toEqual([nothing,{}]);
});

test('with goals, graph, link and recall answer as before and take no goal, criterion or attempt',async()=>{
 const gh=fakeGitHub();gh.addRepo(9,{id:100,full_name:'octo/project',files:{'a.ts':'1\n'}});
 const h=await startHub({fake:gh,autofill:false});
 try{
  const lead=createToken(h.db,'lead',Date.now(),'lead','morsel-ray'),task=h.db.insert('task',{repo:'octo/project',kind:'issue',number:5,ref:'main',role:'fix',title:'speedy join',state:'open',created_at:1}).id;
  const edge={from:`task:${task}`,to:'octo/project#6',kind:'relates',why:'same'};
  await h.tool(lead,'link',edge);
  const answers=async()=>{const {at:_,...linked}=(await h.tool(lead,'link',edge)).edge;
   return JSON.stringify([linked,await h.tool(lead,'graph',{ref:`task:${task}`,depth:3}),await h.tool(lead,'graph',{ref:'octo/project#5'}),await h.tool(lead,'recall',{query:'speedy join'}),await h.tool(lead,'recall',{at:`task:${task}`})]
    ,(k,v)=>k==='at'&&typeof v==='number'?0:v)};
  const before=await answers();
  await h.tool(lead,'goal_create',{key:'speed',repo:'octo/project',title:'speedy join',criteria:['speedy join'],budget:3,next:'speedy join'});
  await h.tool(lead,'goal_update',{key:'speed',revision:1,link:[task]});
  const l=goalLedger(store(h.db));
  expect(l.get('speed')?.tasks).toEqual([task]);
  expect(await answers()).toBe(before);
  for(const ref of ['goal:speed','criterion:speed/1/0',`attempt:${task}/1`]){
   await expect(h.tool(lead,'graph',{ref})).rejects.toThrow();
   await expect(h.tool(lead,'link',{...edge,to:ref})).rejects.toThrow();
   await expect(h.tool(lead,'recall',{at:ref})).rejects.toThrow();
  }
 }finally{await h.stop()}
});
