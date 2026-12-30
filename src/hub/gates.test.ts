import {expect,test} from 'bun:test';
import {createToken} from './tokens';
import {fakeGitHub,startHub,type StartedHub} from './testing';

const repo='octo/project',user={id:9,login:'frank'};
const tick=()=>Bun.sleep(5);
async function world(){
 let ahead=0;
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 gh.items.get(repo)!.push({number:1,title:'Change',labels:[],user,pr:{head:'a'.repeat(40),headRef:'feature'}},{number:2,title:'Work',labels:[],user},{number:3,title:'Other change',labels:[],user,pr:{head:'c'.repeat(40),headRef:'other'}});
 const h=await startHub({fake:gh,autofill:false,operators:['boss'],now:()=>Date.now()+ahead,backlog:{refreshMs:0,minMs:0}});
 for(const r of ['fix','review'])h.hub.coord.defineRole(r,'x');
 await h.hub.start();
 for(const n of [1,3])await h.webhook('pull_request',gh.payload('opened',repo,n));
 await h.webhook('issues',gh.payload('opened',repo,2));
 const lead=createToken(h.db,'lead',Date.now(),'lead');
 const said=()=>h.hub.store.since(0).filter(e=>e.type==='room.message'&&(e.data as any).gate).map(e=>({room:e.subject,...e.data as any}));
 return {gh,h,lead,said,
  hold:(until:unknown,number=1)=>h.tool(lead,'pr_hold',{repo,number,why:'It waits.',until}),
  held:()=>h.db.exists('pr_hold',{repo,number:1}),
  graph:()=>h.tool(lead,'graph',{ref:`${repo}#1`,depth:2}),
  failed:async()=>(await h.hub.actions.list()).filter(a=>a.reason==='hold-failed'),
  task:(o:Record<string,unknown>)=>Number(h.db.insert('task',{repo,kind:'issue',number:2,ref:'main',role:'review',title:'t',state:'open',created_at:Date.now(),...o}).id),
  pass:(ms:number)=>{ahead+=ms}};
}
const done=(h:StartedHub,id:number,verdict:string|null)=>h.hub.store.write(emit=>{h.db.update('task',{id},{state:'done',verdict,ended_at:Date.now()});emit('task.done',String(id),{attempt:1},false)});

test('a hold whose conditions are all met is released by the hub, and the lead is told; the graph shows what it waits for',async()=>{
 const w=await world(),{h}=w;
 try{
  const t=w.task({});
  expect((await w.hold([`task:${t}`,'#2'])).until).toEqual([`task:${t}`,`item:${repo}#2`]);
  const g=await w.graph();
  expect(g.held_by).toEqual([`hold:${repo}#1`]);
  expect(g.edges.filter((e:any)=>e.to===`hold:${repo}#1`).map((e:any)=>[e.from,e.outcome.status]).sort()).toEqual([[`item:${repo}#2`,'pending'],[`task:${t}`,'pending']]);
  done(h,t,'approve');await tick();
  expect(w.held()).toBe(true);
  w.gh.items.get(repo)![1]!.state='closed';
  await h.webhook('issues',w.gh.payload('closed',repo,2));await tick();
  expect(w.held()).toBe(false);
  expect(w.said()).toMatchObject([{room:`#lead/follow-ups/${repo}`,for:'brain',mentions:['lead']}]);
  expect(w.said()[0].text).toContain(`task ${t}: task done; ${repo}#2: item closed`);
  expect((await w.graph()).held_by).toEqual([]);
  expect(h.db.count('edge',{})).toBe(0);
  expect(h.hub.store.since(0).filter(e=>e.type==='pr.released').map(e=>(e.data as any).met)).toHaveLength(1);
 }finally{await h.stop()}
});

test('a condition that can no longer be met is the lead\'s; the hold stands',async()=>{
 const w=await world(),{h}=w;
 try{
  const t=w.task({});
  await w.hold([`task:${t}`,'#3']);
  expect(await w.failed()).toEqual([]);
  // It ended, but asking for changes; the other pull request was closed unmerged.
  done(h,t,'changes');await tick();
  expect(w.held()).toBe(true);
  expect(await w.failed()).toMatchObject([{number:1,evidence:{failed:[`task:${t}`]}}]);
  expect((await w.failed())[0]!.detail).toContain('it asked for changes');
  // Held again for something else: the old conditions are gone.
  await w.hold(['#3']);
  expect(await w.failed()).toEqual([]);
  w.gh.items.get(repo)![2]!.state='closed';
  await h.webhook('pull_request',w.gh.payload('closed',repo,3));await tick();
  expect(w.held()).toBe(true);
  expect((await w.failed())[0]!.detail).toContain('closed without merging');
  // By hand, as before.
  await h.tool(w.lead,'pr_release',{repo,number:1});
  expect([w.held(),h.db.count('edge',{}),w.said()]).toEqual([false,0,[]]);
 }finally{await h.stop()}
});

test('checks at the head and a time are conditions too; a hold in words is never released by itself',async()=>{
 const w=await world(),{h}=w;
 try{
  const state=(head:string,blockers:string[],checks='success')=>h.hub.store.write(emit=>{h.db.upsert('pr_state',{repo,number:1,status:JSON.stringify({ready_to_merge:false,blockers,head,checks}),updated_at:Date.now()},['status','updated_at']);emit('pr.status',`${repo}#1`,{repo,number:1},false)});
  await w.hold(['checks']);
  state('a'.repeat(40),['checks-pending','held']);await tick();expect(w.held()).toBe(true);
  // Green, but at a head it no longer has.
  state('b'.repeat(40),['held']);await tick();expect(w.held()).toBe(true);
  state('a'.repeat(40),['checks-failing','held']);await tick();expect(w.held()).toBe(true);
  // Just pushed: no check is there yet.
  state('a'.repeat(40),['held'],'none');await tick();expect(w.held()).toBe(true);
  state('a'.repeat(40),['held']);await tick();expect(w.held()).toBe(false);
  await w.hold([new Date(Date.now()+3600_000).toISOString()]);
  h.hub.gates.look();expect(w.held()).toBe(true);
  w.pass(3601_000);
  h.hub.gates.look();expect(w.held()).toBe(false);
  await h.tool(w.lead,'pr_hold',{repo,number:1,why:'It waits for #2.'});
  w.gh.items.get(repo)![1]!.state='closed';
  await h.webhook('issues',w.gh.payload('closed',repo,2));await tick();
  expect(w.held()).toBe(true);
  for(const until of [[],['#1'],['task:999'],['#4040'],['soon'],['2020-01-01T00:00Z'],'#2'])await expect(w.hold(until)).rejects.toThrow('until');
 }finally{await h.stop()}
});

test('an open question holds its item back in the graph until it is answered',async()=>{
 const w=await world(),{h}=w;
 try{
  const boss=await h.board(h.signIn('boss',5));
  const q=(await h.tool(w.lead,'ask',{who:'boss',room:'#octo/project/1',text:'Keep it?'}) as any).question;
  expect((await w.graph()).held_by).toEqual([`question:${q}`]);
  expect((await h.tool(w.lead,'graph',{ref:`${repo}#1`,depth:1})).vertices).toContainEqual({ref:`question:${q}`,open:true});
  await boss.request('room.post',{room:'#octo/project/1',kind:'answer',reply_to:q,text:'Yes.'});
  expect((await w.graph()).held_by).toEqual([]);
 }finally{await h.stop()}
});
