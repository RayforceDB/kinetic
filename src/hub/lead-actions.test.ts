import {expect,test} from 'bun:test';
import {backlog as makeBacklog} from './backlog';
import {itemsNamed,leadActions} from './lead-actions';
import {inEffect,shippedIssues} from './shipped';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';

const repo='octo/project',user={id:9,login:'frank'};
const wakes=(h:StartedHub)=>h.hub.store.since(0).filter(e=>e.type==='room.message'&&e.data.action);
async function world(o:Parameters<typeof startHub>[0]={}){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:0,minMs:0},...o});
 h.hub.coord.defineRole('review','Read it.');
 return {gh,h};
}

test('lead actions: a cached failed review cannot follow a push across failed refreshes',async()=>{
 const {gh,h}=await world();
 try{
  const A='a'.repeat(40),B='b'.repeat(40),pr={head:A,headRef:'feature'};
  gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr});
  const failed=(ref:string)=>h.db.insert('task',{repo,kind:'pr',number:1,ref,role:'review',title:'t',state:'cancelled',created_at:Date.now(),ended_at:Date.now()});
  failed(A);
  await h.hub.start();
  const {actions,prs,backlog}=h.hub;
  const [first]=await actions.list();
  expect(first).toMatchObject({reason:'lead-decides',head:A});
  const get=prs.get;
  prs.get=async()=>{throw Error('offline')};
  expect(await actions.list()).toMatchObject([{id:first.id}]);
  pr.head=B;
  await h.webhook('pull_request',gh.payload('synchronize',repo,1));
  expect((await backlog.list()).accounted).toMatchObject([{head:A,reason:'lead-decides'}]);
  expect(backlog.peek(repo,1)?.error).toBe('offline');
  expect(await actions.list()).toEqual([]);
  expect(wakes(h)).toHaveLength(1);
  failed(B);
  prs.get=get;
  const [second]=await actions.list();
  expect(second).toMatchObject({reason:'lead-decides',head:B});
  expect(second.id).not.toBe(first.id);
  expect(await actions.list()).toMatchObject([{id:second.id}]);
  expect(wakes(h)).toHaveLength(2);
  actions.ack(second.id,'lead');
  actions.stop();
  const {store,coord,items}=h.hub;
  prs.get=async()=>{throw Error('offline')};
  const cold=makeBacklog(store,coord,{items,prs,refreshMs:0,minMs:0});
  const restarted=leadActions(store,coord,cold,()=>{});
  try{
   expect(await restarted.list()).toEqual([]);
   prs.get=get;
   expect(await restarted.list()).toMatchObject([{id:second.id,acknowledged:true}]);
   expect(wakes(h)).toHaveLength(2);
  }finally{restarted.stop()}
 }finally{await h.stop()}
});

test('lead actions: an unrelated unanswered question does not silence a stranded task',async()=>{
 const {gh,h}=await world();
 try{
  gh.items.get(repo)!.push({number:1,title:'Work',labels:[],user});
  await h.hub.start();
  const {store,coord,actions,backlog}=h.hub;
  store.write(emit=>emit('room.message',`#${repo}/1`,{from:{kind:'brain',name:'lead'},kind:'question',text:'Which version?',mentions:['erin']},false));
  const task=h.db.insert('task',{repo,kind:'issue',number:1,ref:'main',role:'review',title:'review',state:'open',created_at:Date.now()});
  const [a]=await actions.list();
  expect(a).toMatchObject({reason:'no-eligible-node',task:task.id});
  expect(wakes(h).map(e=>e.data.action)).toEqual([a.id]);
  actions.stop();
  const restarted=leadActions(store,coord,backlog,()=>{});
  try{
   expect(await restarted.list()).toMatchObject([{id:a.id}]);
   expect(wakes(h)).toHaveLength(1);
  }finally{restarted.stop()}
 }finally{await h.stop()}
});

test('lead actions: a newer subtask leaves a refusal visible until a root task answers it',async()=>{
 const {gh,h}=await world();
 try{
  gh.items.get(repo)!.push({number:1,title:'Work',labels:[],user});
  await h.hub.start();
  const key={repo,number:1,role:'review'},now=Date.now();
  const task={...key,kind:'issue',ref:'main',title:'Review',state:'cancelled'};
  const parent=h.db.insert('task',{...task,created_at:now-5,ended_at:now-2});
  const plan=h.db.insert('plan',{...key,args:'{}',why:'Review',by:'lead',state:'refused',created_at:now-4,ended_at:now-3});
  h.db.insert('task',{...task,parent:parent.id,created_at:now-2,ended_at:now-2});
  expect(await h.hub.actions.list()).toContainEqual(expect.objectContaining({reason:'plan-refused',plan:plan.id}));
  h.db.insert('task',{...task,created_at:now-1,ended_at:now});
  expect(await h.hub.actions.list()).not.toContainEqual(expect.objectContaining({reason:'plan-refused',plan:plan.id}));
 }finally{await h.stop()}
});

test('lead actions: an approved draft kept from publication by what only people settle, overtaken by a merge, is draft-blocked; agents\' blockers or no merge since are waits',async()=>{
 const {gh,h}=await world();
 try{
  await h.hub.start();
  const {store,coord}=h.hub;
  const now=Date.now();
  const draft=(n:number)=>{
   const d=h.db.insert('draft',{repo,number:n,base_ref:'main',state:'open',created_at:now-5000,updated_at:now-5000});
   const w=h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'fix',title:'f',state:'done',created_at:now-5000,ended_at:now-4900,draft:d.id,draft_rev:1});
   h.db.insert('draft_revision',{draft:d.id,n:1,task:w.id,attempt:1,patch:'x',files:'["src/a.c"]',created_at:now-4900});
   h.db.insert('task',{repo,kind:'issue',number:n,ref:'main',role:'review',title:'r',state:'done',created_at:now-4800,ended_at:now-4700,draft:d.id,draft_rev:1,verdict:'approve'});
   return d.id;
  };
  const behind=(n:number,d:number,merged:number)=>store.write(emit=>emit('draft.behind',`${repo}#${n}`,{repo,number:n,draft:d,revision:1,merged:{repo,number:merged},files:['src/a.c']},false));
  const d1=draft(1),d2=draft(2);draft(3);
  behind(1,d1,8);behind(2,d2,9);
  const accounted=[
   {repo,number:1,reason:'draft',detail:'its draft, revision 1: the review could not tell',blockers:['verdict-unclear']},
   {repo,number:2,reason:'draft',detail:'its draft, revision 1: a review runs',blockers:['verdict-unclear','missing-role']},
   {repo,number:3,reason:'draft',detail:'its draft, revision 1: the review could not tell',blockers:['verdict-unclear']},
  ];
  const work={list:async()=>({projects:[{repo}],accounted}),peek:()=>null} as any;
  const own=leadActions(store,coord,work,()=>{});
  try{
   const rows=await own.list();
   expect(rows.map(r=>[r.number,r.reason])).toEqual([[1,'draft-blocked']]);
   expect(rows[0]).toMatchObject({revision:1,evidence:{draft:d1,revision:1,merged:[8]}});
   expect(rows[0]!.detail).toContain('#8 merged after revision 1');
   // The merge itself was only recorded: this tells the lead.
   expect(wakes(h).filter(e=>e.data.action===rows[0]!.id)).toHaveLength(1);
   // Another merge: another episode.
   behind(1,d1,10);
   const [next]=await own.list();
   expect(next!.id).not.toBe(rows[0]!.id);
   expect(next!.evidence).toMatchObject({merged:[8,10]});
  }finally{own.stop()}
 }finally{await h.stop()}
});

test('lead actions: answered while the hub is busy, saying nothing of an item that changed as it was read',async()=>{
 const {gh,h}=await world();
 try{
  for(const number of [1,2])gh.items.get(repo)!.push({number,title:'Change',labels:[],user,pr:{head:String(number).repeat(40),headRef:`f${number}`}});
  for(const number of [1,2])h.db.insert('task',{repo,kind:'pr',number,ref:String(number).repeat(40),role:'review',title:'t',state:'cancelled',created_at:Date.now(),ended_at:Date.now()});
  await h.hub.start();
  const {store,coord,actions,backlog}=h.hub;
  actions.stop();
  let reads=0,busy=true;
  // Something about #1 happens during every read.
  const work={...backlog,list:async(o?:any)=>{const r=await backlog.list(o);reads++;if(busy)store.write(emit=>emit('item.updated',`${repo}#1`,{repo,number:1,kind:'pr',action:'labeled'},false));return r}};
  const mine=leadActions(store,coord,work,()=>{});
  try{
   const rows=await Promise.race([mine.list(),Bun.sleep(3000).then(()=>null)]);
   expect(rows).toMatchObject([{number:2,reason:'lead-decides'}]);
   expect(reads).toBe(3);
   expect(wakes(h)).toHaveLength(1);
   busy=false;
   const both=await mine.list();
   expect(both.map(a=>a.number).sort()).toEqual([1,2]);
   // One told before and changed as it is read again keeps its episode.
   busy=true;
   h.db.update('task',{number:1},{state:'done'});
   await mine.list();
   expect(store.since(0).filter(e=>e.type==='hub.action_end')).toEqual([]);
  }finally{mine.stop()}
 }finally{await h.stop()}
});

test('lead actions: read again by itself at intervals while events keep coming, neither for each one nor never',async()=>{
 const {h}=await world();
 try{
  await h.hub.start();
  const {store,coord,actions,backlog}=h.hub;
  actions.stop();
  const at:number[]=[];
  const work={...backlog,list:async(o?:any)=>{at.push(performance.now());return backlog.list(o)}};
  const mine=leadActions(store,coord,work,()=>{},{settleMs:30,everyMs:250});
  try{
   const end=performance.now()+900;
   for(let i=0;performance.now()<end;i++){store.write(emit=>emit('graph.changed','item:x/y#1',{i},false));await Bun.sleep(10)}
   expect(at.length).toBeGreaterThanOrEqual(2);
   expect(at.length).toBeLessThanOrEqual(5);
   for(let i=1;i<at.length;i++)expect(at[i]!-at[i-1]!).toBeGreaterThanOrEqual(240);
  }finally{mine.stop()}
 }finally{await h.stop()}
});

test('lead actions: a change heard during a read by itself is read once the interval has passed, not sooner and not never',async()=>{
 const {h}=await world();
 try{
  await h.hub.start();
  const {store,coord,actions,backlog}=h.hub;
  actions.stop();
  const report=await backlog.list(),at:number[]=[];
  const work={...backlog,list:async()=>{
   at.push(performance.now());
   if(at.length===1){await Bun.sleep(5);store.write(emit=>emit('graph.changed','item:x/y#1',{},false))}
   return report;
  }};
  const mine=leadActions(store,coord,work,()=>{},{settleMs:60,everyMs:400});
  try{
   // The first read is void for the change and made anew at once.
   const reads=async(n:number)=>{for(const end=Date.now()+5000;at.length<n;await Bun.sleep(5))if(Date.now()>end)throw Error(`read ${at.length} times, not ${n}`)};
   await reads(2);
   await Bun.sleep(250);
   expect(at).toHaveLength(2);
   await reads(3);
   expect(at[2]!-at[1]!).toBeGreaterThanOrEqual(390);
  }finally{mine.stop()}
 }finally{await h.stop()}
});

// #336: an acknowledgement in flight while its episode ends is no unknown id. Through the MCP tool, as the lead calls it.
const acks=(h:StartedHub,type='hub.action_ack')=>h.hub.store.since(0).filter(e=>e.type===type).map(e=>e.data.id);
const refused='No such active lead action';
// Only a call reads the actions here, never the hub by itself: which read ended an episode is then known.
const asked={leadActions:{settleMs:3_600_000}};
const cancelled=(h:StartedHub,number:number,ref:string)=>h.db.insert('task',{repo,kind:'pr',number,ref,role:'review',title:'t',state:'cancelled',created_at:Date.now(),ended_at:Date.now()});
const restart=async(h:StartedHub,gh:ReturnType<typeof fakeGitHub>)=>{
 await h.stop();
 const next=await startHub({fake:gh,db:h.db,autofill:false,backlog:{refreshMs:0,minMs:0},...asked});
 await next.hub.start();
 return next;
};

test('lead_actions ack: active, ended and unknown ids are told apart, the same after a restart; a successor with the same or another key stays unacknowledged',async()=>{
 const world0=await world(asked),{gh}=world0;
 let {h}=world0;
 try{
  const A='a'.repeat(40),B='b'.repeat(40),pr={head:A,headRef:'feature'};
  gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr});
  cancelled(h,1,A);
  await h.hub.start();
  const lead=h.token('brain'),call=(ack?:unknown)=>h.tool(lead,'lead_actions',ack===undefined?{}:{ack});
  const {actions:[first],...rest}=await call();
  expect(first).toMatchObject({reason:'lead-decides',head:A,acknowledged:false});
  expect(rest).toEqual({});
  // Active, once and again: one record.
  for(let n=0;n<2;n++)expect(await call(first.id)).toMatchObject({actions:[{id:first.id,acknowledged:true}],ack:{id:first.id,state:'acknowledged'}});
  expect(acks(h)).toEqual([first.id]);

  // Work on the item ends the episode, in the acknowledging call's own read; given up, the same key opens another.
  const busy=h.db.insert('task',{repo,kind:'pr',number:1,ref:A,role:'review',title:'t',state:'waiting',created_at:Date.now()});
  expect(acks(h,'hub.action_end')).toEqual([]);
  expect(await call(first.id)).toEqual({actions:[],ack:{id:first.id,state:'ended'}});
  expect(acks(h,'hub.action_end')).toEqual([first.id]);
  h.db.update('task',{id:busy.id},{state:'cancelled',ended_at:Date.now()});
  const {actions:[same]}=await call();
  expect(same).toMatchObject({reason:'lead-decides',head:A,acknowledged:false});
  expect(same.id).not.toBe(first.id);
  expect(await call(first.id)).toMatchObject({actions:[{id:same.id,acknowledged:false}],ack:{id:first.id,state:'ended'}});
  // A push: the item's next episode has another key.
  pr.head=B;
  await h.webhook('pull_request',gh.payload('synchronize',repo,1));
  cancelled(h,1,B);
  const next=await call(same.id),[other]=next.actions;
  expect(next).toMatchObject({actions:[{reason:'lead-decides',head:B,acknowledged:false}],ack:{id:same.id,state:'ended'}});
  const opened=h.hub.store.since(0).filter(e=>e.type==='hub.actionable');
  expect(opened.map(e=>e.seq)).toEqual([first.id,same.id,other.id]);
  expect(opened[1]!.data.key).toBe(opened[0]!.data.key);
  expect(opened[2]!.data.key).not.toBe(opened[0]!.data.key);

  const answers=async()=>{
   for(const id of [first.id,same.id])expect(await call(id)).toMatchObject({actions:[{id:other.id,acknowledged:false}],ack:{id,state:'ended'}});
   // Never issued, any other event's number, and what is no id at all.
   const events=h.hub.store.since(0).filter(e=>e.type!=='hub.actionable');
   for(const type of ['room.message','hub.action_ack','hub.action_end'])expect(events.map(e=>e.type)).toContain(type);
   for(const id of [...events.map(e=>e.seq),h.hub.store.head()+1000,0,-1,1.5,2**53,1e300,String(first.id),[first.id],{op:'gt',v:0},null])await expect(call(id)).rejects.toThrow(refused);
   expect(acks(h)).toEqual([first.id]);
  };
  await answers();
  h=await restart(h,gh);
  await answers();
  expect(await call(other.id)).toMatchObject({actions:[{id:other.id,acknowledged:true}],ack:{id:other.id,state:'acknowledged'}});
  h=await restart(h,gh);
  expect(await call(other.id)).toMatchObject({actions:[{id:other.id,acknowledged:true}],ack:{id:other.id,state:'acknowledged'}});
  expect(acks(h)).toEqual([first.id,other.id]);
 }finally{await h.stop()}
});

test('lead_actions ack: ended by a deferral, a planned step, a given round or a node that is free again, and nothing recorded for it',async()=>{
 const {gh,h}=await world(asked);
 try{
  h.hub.coord.defineRole('fix','Fix it.');
  const now=Date.now();
  for(const number of [1,2,3,4])gh.items.get(repo)!.push({number,title:'Work',labels:[],user});
  // Triages without PATHS or ACCEPT, a draft that got no more rounds, and a task no node takes.
  for(const number of [1,2])h.db.insert('task',{repo,kind:'issue',number,ref:'main',role:'triage',title:'t',state:'done',created_at:now-9,ended_at:now-8,output:'Needs a trace.'});
  h.db.insert('draft',{repo,number:3,base_ref:'main',state:'open',question:42,created_at:now-9,updated_at:now-9});
  const stranded=h.db.insert('task',{repo,kind:'issue',number:4,ref:'main',role:'review',title:'t',state:'open',author_id:42,created_at:now});
  await h.hub.start();
  const lead=h.token('brain'),call=(ack?:number)=>h.tool(lead,'lead_actions',ack===undefined?{}:{ack});
  const {actions}=await call(),id=(number:number)=>actions.find((a:any)=>a.number===number).id;
  expect(actions.map((a:any)=>[a.number,a.reason]).sort()).toEqual([[1,'lead-decides'],[2,'lead-decides'],[3,'out-of-rounds'],[4,'no-eligible-node']]);
  const settle:Record<number,()=>Promise<unknown>>={
   1:()=>h.tool(lead,'backlog_decide',{decisions:[{repo,number:1,decision:'defer',until:['#4'],why:'After #4.'}]}),
   2:()=>h.tool(lead,'item_plan',{repo,number:2,role:'fix',why:'After #4.',after:[`${repo}#4`]}),
   3:()=>h.tool(lead,'item_give',{repo,number:3,role:'fix',why:'One more round.'}),
   4:async()=>{
    const c=await h.connect(h.pairNode({login:'worker',id:501}));
    await c.request('ready',{agents:1,projects:'all'});
    expect(Number((await c.next('task.assign')).task)).toBe(stranded.id);
   },
  };
  for(const number of [1,2,3,4]){
   await settle[number]!();
   const r=await call(id(number));
   expect(r.ack).toEqual({id:id(number),state:'ended'});
   expect(r.actions.map((a:any)=>a.id)).not.toContain(id(number));
   expect(acks(h,'hub.action_end')).toContain(id(number));
  }
  expect(acks(h)).toEqual([]);
 }finally{await h.stop()}
});

test('lead_actions ack: only the exact pair of records is an ended episode; the log is read for an id that is not active alone',async()=>{
 const {gh,h}=await world(asked);
 try{
  gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr:{head:'a'.repeat(40),headRef:'feature'}});
  cancelled(h,1,'a'.repeat(40));
  const {store}=h.hub,key='k';
  // Records as an episode leaves them, but for one thing each.
  const seqs=store.write(emit=>{
   const open=(data:object={key})=>emit('hub.actionable',`item:${repo}#9`,data).seq;
   const end=(id:number,o:{subject?:string,id?:unknown,key?:unknown}={})=>emit('hub.action_end',o.subject??String(id),{key:'key' in o?o.key:key,id:o.id??id});
   const paired=open();end(paired);
   const none=open();
   const otherKey=open();end(otherKey,{key:'other'});
   const otherId=open();end(otherId,{id:paired});
   const textId=open();end(textId,{id:String(textId)});
   const otherSubject=open();end(otherSubject,{subject:String(paired)});
   const noKey=open({});end(noKey,{key:undefined});
   const before=store.head()+2;end(before);open();
   const otherType=emit('task.opened',String(before+1),{key}).seq;end(otherType);
   return {paired,none,otherKey,otherId,textId,otherSubject,noKey,before,otherType};
  });
  expect(store.since(0).find(e=>e.seq===seqs.before)!.type).toBe('hub.actionable');
  await h.hub.start();
  const lead=h.token('brain'),call=(ack?:number)=>h.tool(lead,'lead_actions',ack===undefined?{}:{ack});
  const {paired,...mismatched}=seqs;
  for(const [name,id] of Object.entries(mismatched))expect([name,await call(id).catch(e=>e.message)]).toEqual([name,refused]);
  expect((await call(paired)).ack).toEqual({id:paired,state:'ended'});

  const [active]=(await call()).actions,{actions}=h.hub,{db}=h,find=db.find;
  let reads=0;
  db.find=function(this:unknown,table:string,...rest:any[]){if(table==='event'&&/^hub\.action/.test(rest[0]?.type))reads++;return (find as any).call(db,table,...rest)} as typeof db.find;
  try{
   for(let n=0;n<2;n++)expect(actions.ack(active.id,'lead')).toBe('acknowledged');
   expect(reads).toBe(0);
   for(let n=1;n<=2;n++){expect(actions.ack(paired,'lead')).toBe('ended');expect(reads).toBe(2*n)}
  }finally{db.find=find}
  expect(acks(h)).toEqual([active.id]);
 }finally{await h.stop()}
});

test('backlog: a status read under way when the hub publishes to the pull request is refused, even once the publications are pruned',async()=>{
 const {gh,h}=await world();
 try{
  gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr:{head:'a'.repeat(40),headRef:'feature'}});
  cancelled(h,1,'a'.repeat(40));
  await h.hub.start();
  const {store,coord,items,prs}=h.hub,{db}=h;
  let open=()=>{};const gate=new Promise<void>(r=>{open=r});
  const asked:number[]=[];
  const slow={get:async(r:string,n:number,f?:boolean)=>{asked.push(n);await gate;return prs.get(r,n,f)}};
  const b=makeBacklog(store,coord,{items,prs:slow,refreshMs:0,minMs:0});
  const publish=(number:number,pull:number)=>{
   const at=Date.now(),d=db.insert('draft',{repo,number,base_ref:'main',state:'published',pull_url:`https://github.com/${repo}/pull/${pull}`,created_at:at,updated_at:at}).id;
   store.write(emit=>emit('draft.publishing',`${repo}#${number}`,{repo,number,draft:d,revision:1,sha:'c'.repeat(40)},false));
  };
  const listing=b.list();
  while(!asked.includes(1))await Bun.sleep(5);
  // The hub writes its own head on #1 while its status is read, then on so many others that what it remembers is pruned.
  publish(2,1);
  for(let n=0;n<2001;n++)publish(10+n,100+n);
  open();
  await listing;
  expect(b.peek(repo,1)).toBeNull();
  // Read again afterwards: taken.
  await b.list();
  expect(b.peek(repo,1)?.s?.number).toBe(1);
 }finally{await h.stop()}
});

test('lead actions: the lead is told once when what a hold waits for closes',async()=>{
 const {gh,h}=await world();
 try{
  const kinetic='RayforceDB/kinetic',A='a'.repeat(40);
  gh.addRepo(9,{id:200,full_name:kinetic});
  gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr:{head:A,headRef:'feature'}},...[2,3,4].map(number=>({number,title:'Work',labels:[],user})));
  gh.items.get(kinetic)!.push(...[457,999999].map(number=>({number,title:'Fix',labels:[],user})));
  await h.hub.start();
  const {actions}=h.hub,lead=createToken(h.db,'lead',Date.now(),'lead');
  const close=async(r:string,number:number)=>{gh.items.get(r)!.find(i=>i.number===number)!.state='closed';await h.webhook('issues',gh.payload('closed',r,number))};
  const settled=async()=>(await actions.list()).filter(a=>a.reason==='hold-settled');
  for(const r of [repo,kinetic])for(const i of gh.items.get(r)!)if(!i.pr)await h.webhook('issues',gh.payload('opened',r,i.number));
  await close(repo,4);
  await Bun.sleep(5);
  await h.tool(lead,'pr_hold',{repo,number:1,why:`#1 waits for #2, ${kinetic}#457 and ${kinetic}#999999; see also #4.`});
  // Closed before the hold, or its own number: nothing new.
  expect(await settled()).toEqual([]);
  await Bun.sleep(5);
  await close(repo,3);await close(kinetic,999999);
  // Not named; merged but in no release this hub runs.
  expect(await settled()).toEqual([]);
  await close(kinetic,457);
  const [a]=await settled();
  expect(a).toMatchObject({number:1,evidence:{closed:[`${kinetic}#457`]}});
  expect(a!.detail).toContain(`still open: ${repo}#2, ${kinetic}#999999 (closed; this hub does not run a release with it yet)`);
  const told=()=>wakes(h).filter(e=>e.data.text.includes('hold-settled'));
  expect(told()).toHaveLength(1);
  expect(told()[0]).toMatchObject({subject:`#lead/follow-ups/${repo}`,data:{for:'brain',mentions:['lead'],action:a!.id}});
  expect(told()[0]!.data.text).toContain(`${kinetic}#457 closed after the hold`);
  // A push is no news, nor is a restart; another closing is.
  gh.items.get(repo)![0]!.pr!.head='b'.repeat(40);
  await h.webhook('pull_request',gh.payload('synchronize',repo,1));
  expect((await settled()).map(x=>x.id)).toEqual([a!.id]);
  await close(repo,2);
  expect(await settled()).toMatchObject([{evidence:{closed:[`${repo}#2`,`${kinetic}#457`]}}]);
  expect(told()).toHaveLength(2);
  await h.tool(lead,'pr_release',{repo,number:1});
  expect(await settled()).toEqual([]);
  expect(told()).toHaveLength(2);
 }finally{await h.stop()}
});

test('lead actions: a hold names an item by its project\'s key, its current name or either without the owner',async()=>{
 const {gh,h}=await world();
 try{
  const now='acme/engine',issues=[2,3,4,5,6,7,8],why=['engine#2','project#3',`${now}#4`,`${repo}#5`,`https://github.com/${now}/issues/6`,`https://github.com/${repo}/issues/7`,'#8'];
  for(const [id,full_name] of [[201,'octo/tool'],[202,'acme/lib'],[203,'octo/lib']] as const){gh.addRepo(9,{id,full_name});gh.items.get(full_name)!.push({number:9,title:'Work',labels:[],user})}
  gh.items.get(repo)!.push(...issues.map(number=>({number,title:'Work',labels:[],user})),...[...issues,10,11].map(n=>({number:n+100,title:'Change',labels:[],user,pr:{head:'a'.repeat(40),headRef:'feature'}})));
  await h.hub.start();
  const lead=createToken(h.db,'lead',Date.now(),'lead');
  for(const number of issues)await h.webhook('issues',gh.payload('opened',repo,number));
  for(const r of ['octo/tool','acme/lib','octo/lib'])await h.webhook('issues',gh.payload('opened',r,9));
  h.hub.store.write(emit=>emit('project.identity',repo,{key:repo,name:now},false));
  for(const [i,n] of issues.entries())await h.tool(lead,'pr_hold',{repo,number:n+100,why:`Waits for ${why[i]}.`});
  // Another project by its name alone: one of the current owner, else one of the key's.
  await h.tool(lead,'pr_hold',{repo,number:110,why:'Waits for tool#9.'});
  await h.tool(lead,'pr_hold',{repo,number:111,why:'Waits for lib#9.'});
  await Bun.sleep(5);
  const close=async(r:string,number:number)=>{gh.items.get(r)!.find(i=>i.number===number)!.state='closed';await h.webhook('issues',gh.payload('closed',r,number))};
  for(const number of issues)await close(repo,number);
  for(const r of ['octo/tool','acme/lib','octo/lib'])await close(r,9);
  const settled=(await h.hub.actions.list()).filter(a=>a.reason==='hold-settled').map(a=>[a.number,a.evidence!.closed]).sort((a:any,b:any)=>a[0]-b[0]);
  expect(settled).toEqual([...issues.map(n=>[n+100,[`${repo}#${n}`]]),[110,['octo/tool#9']],[111,['acme/lib#9']]] as any);
 }finally{await h.stop()}
});

test('the items a hold names, and what a release of this hub has',()=>{
 const n=(t:string)=>itemsNamed(t,'octo/project').map(i=>`${i.repo}#${i.number}`);
 expect(n('#1, tool#2, big/tool#3 (https://github.com/big/tool/pull/4), #1 again')).toEqual(['octo/project#1','octo/tool#2','big/tool#3','big/tool#4']);
 expect(n('colour #fff, step 3, https://example.org/a#5')).toEqual([]);
 const s=shippedIssues('# Changelog\n\n## Unreleased\n\n- New (#9).\n\n## 1.2.3\n\n- Old (#7, #8).\n');
 expect([...s]).toEqual([7,8]);
 expect(shippedIssues('## Unreleased\n- (#9)').size).toBe(0);
 expect([inEffect('RayforceDB/kinetic',457),inEffect('RayforceDB/kinetic',999999),inEffect('octo/project',1)]).toEqual([true,false,true]);
});
