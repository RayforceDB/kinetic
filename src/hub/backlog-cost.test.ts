import {test,expect} from 'bun:test';
import {Rdb} from './rdb';
import {eventsOf,liveDraft} from './drafts';
import {like} from './rdb';
import {store as makeStore} from './store';
import {fakeGitHub,startHub} from './testing';

// What a pass of the backlog asks the database (backlog.ts): the history is read for the pass, never once for
// each item. Every query scans, and holds the hub's one thread while it does.

const repo='octo/project',erin={id:5,login:'erin'};

/** The queries f makes, those that read the history apart. */
async function queries(db:Rdb,f:()=>Promise<unknown>){
 const ray=db.ray as any,query=ray.query,name=db.t('event');
 let all=0,history=0;
 ray.query=(src:string,...a:unknown[])=>{all++;if(new RegExp(`${name}\\b`).test(src))history++;return query.call(ray,src,...a)};
 try{await f()}finally{ray.query=query}
 return {all,history};
}

async function world(items:number){
 const gh=fakeGitHub();
 gh.addRepo(9,{id:100,full_name:repo});
 for(let i=1;i<=items;i++)gh.items.get(repo)!.push({number:i,title:`Matter ${i}`,labels:[],user:erin} as any);
 const h=await startHub({fake:gh,autofill:false,backlog:{refreshMs:3600_000,minMs:3600_000}});
 for(const r of ['triage','fix','review'])h.hub.coord.defineRole(r,`The ${r} role.`);
 const at=Date.now()-10_000,task=(number:number,role:string,x:Record<string,unknown>={})=>h.db.insert('task',{repo,kind:'issue',number,ref:'main',role,title:'t',state:'done',
  output:`PATHS: src/a${number}.ts\nACCEPT: it works`,created_at:at,ended_at:at+1,...x}).id;
 for(let n=1;n<=items;n++){
  task(n,'triage');
  if(n%3===0)continue;
  // A draft whose review asked for changes, or approved it.
  const d=h.db.insert('draft',{repo,number:n,base_ref:'main',state:'open',created_at:at,updated_at:at}).id;
  const fix=task(n,'fix',{draft:d,draft_rev:0});
  h.db.insert('draft_revision',{draft:d,n:1,task:fix,attempt:1,patch:'',files:JSON.stringify([`src/a${n}.ts`]),created_at:at});
  task(n,'review',{draft:d,draft_rev:1,verdict:n%2?'changes':'approve'});
 }
 await h.hub.start();
 return h;
}

test('backlog: a pass reads the history as often for thirty items as for six',async()=>{
 const seen:{all:number,history:number,entries:number}[]=[];
 for(const items of [6,30]){
  const h=await world(items);
  try{
   const first=await h.hub.backlog.list();
   // Something was said since: what the hub kept of the history is read on, not anew for each item.
   h.hub.store.write(emit=>emit('room.message',`#${repo}/1`,{from:{kind:'agent',login:'bob'},text:'Working.'},false));
   const q=await queries(h.db,()=>h.hub.backlog.list());
   seen.push({...q,entries:first.entries.length+(first.accounted?.length??0)});
  }finally{await h.stop()}
 }
 expect(seen[1]!.entries).toBeGreaterThanOrEqual(30);
 expect(seen[1]!.history).toBe(seen[0]!.history);
 // The rest: at most a few small reads an item.
 expect((seen[1]!.all-seen[0]!.all)/24).toBeLessThan(15);
},30_000);

test('events of drafts kept in memory say what the history does: after an append, a rollback and a change',()=>{
 const db=new Rdb();
 const s=makeStore(db),of=(draft:number)=>eventsOf(db,{type:'draft.consolidation',data:like(`%"draft":${draft}%`)}).map(e=>e.data.why);
 try{
  s.write(emit=>emit('draft.consolidation','octo/project#1',{draft:1,why:'one'}));
  expect(of(1)).toEqual(['one']);
  s.write(emit=>emit('draft.consolidation','Octo/Project#1',{draft:1,why:'two'}));
  expect(of(1)).toEqual(['one','two']);
  expect(of(2)).toEqual([]);
  // Undone: gone, and another event under the same number is the one read.
  expect(()=>s.write(emit=>{emit('draft.consolidation','octo/project#1',{draft:1,why:'undone'});throw Error('no')})).toThrow('no');
  expect(of(1)).toEqual(['one','two']);
  s.write(emit=>emit('draft.consolidation','octo/project#1',{draft:1,why:'three'}));
  expect(of(1)).toEqual(['one','two','three']);
  db.update('event',{seq:1},{data:JSON.stringify({draft:1,why:'changed'})});
  expect(of(1)).toEqual(['changed','two','three']);
  expect(eventsOf(db,{type:'draft.consolidation',subject:'octo/project#1'}).map(e=>e.data.why)).toEqual(['changed','three']);
  // What a caller does to an event it was given stays with that caller.
  eventsOf(db,{type:'draft.consolidation'})[0]!.data.why='mine';
  expect(of(1)[0]).toBe('changed');
 }finally{db.close()}
});

test('a live draft is read from what the hub keeps, never one that changed since',()=>{
 const db=new Rdb(),d=(x:Record<string,unknown>)=>({repo,number:1,base_ref:'main',state:'open',created_at:1,updated_at:1,...x});
 try{
  expect(liveDraft(db,repo,1)).toBeNull();
  const {id}=db.insert('draft',d({}));
  expect(liveDraft(db,'OCTO/project',1)?.id).toBe(id);
  db.update('draft',{id},{granted:2});
  const got=liveDraft(db,repo,1)!;
  expect(got.granted).toBe(2);
  got.granted=9;
  expect(liveDraft(db,repo,1)!.granted).toBe(2);
  expect(()=>db.tx(()=>{db.update('draft',{id},{state:'closed'});expect(liveDraft(db,repo,1)).toBeNull();throw Error('no')})).toThrow('no');
  expect(liveDraft(db,repo,1)?.id).toBe(id);
  db.update('draft',{id},{state:'closed'});
  expect(liveDraft(db,repo,1)).toBeNull();
 }finally{db.close()}
});
