import {expect,test} from 'bun:test';
import {Rdb} from './rdb';
import {planRetireContent,contentRetired} from './retire-content';

const repo='me/repo',selection={repo,tasks:[1]};
function fixture(){
 const db=new Rdb();
 let seq=0;
 function event(type:string,data:unknown,subject='1'){
  db.insert('event',{seq:++seq,type,ts:1,public:0,subject,data:JSON.stringify(data)});
 }
 for(const id of [1,10]){
  const opening={repo,kind:'issue',role:'design',number:0,title:'secret',ref:'abc'};
  db.insert('task',{...opening,id,origin:'lead',state:'done',attempts:2,created_at:1,ended_at:4,body:'secret',patch:'secret',
   prompt:'secret',instructions:'secret',why:'secret',context:'secret',output:'secret',brief:'secret',rounds:'secret',omitted:'secret'});
  for(const n of [1,2])db.insert('attempt',{task:id,n,node:'n',assigned_at:n,ended_at:n+1,outcome:n===1?'handoff':'done',reason:n===1?'secret':null,cost_usd:1});
  event('task.opened',opening,String(id));
  event('task.instructed',{instructions:'secret',added:'secret',by:'lead',message:23},String(id));
  event('task.handoff',{note:'secret',attempt:1},String(id));
  event('task.why',{why:'secret'},String(id));
  event('task.context',{context:[{title:'secret',text:'secret'}],selected:true},String(id));
  event('task.checked',{attempt:2,checks:[{command:'secret',output:'secret',with:'pass'}]},String(id));
  event('task.checkpoint',{attempt:2,patch_sha:'abc',omitted:['secret']},String(id));
  event('task.usage',{attempt:2,cost_usd:1},String(id));
  event('task.done',{attempt:2,contributors:['me']},String(id));
 }
 return {db,event};
}

test('only content deltas, no writes, stable selection and digest; marker prevents reuse',()=>{
 const {db,event}=fixture();
 try{
  for(const type of ['room.message','decision.made','note.added','task.journal'])event(type,{task:1,text:'secret'});
  event('task.instructed',{instructions:'secret'},'01');
  const before=()=>['task','attempt','event'].map(table=>db.find(table));
  const snapshot=before(),p=planRetireContent(db,selection);
  expect(before()).toEqual(snapshot);
  expect(p.unhandled).toEqual([]);
  expect(p.tasks.map(t=>t.id)).toEqual([1]);
  expect(p.attempts).toEqual([{task:1,n:1,set:{reason:null}}]);
  expect(p.events.map(e=>e.seq)).toEqual([1,2,3,4,5,6,7]);
  expect(JSON.stringify(p)).not.toContain('secret');
  expect(JSON.stringify({...db.get('task',{id:1}),...p.tasks[0].set})).not.toContain('secret');
  expect(JSON.parse(p.events[1].set.data)).toEqual({by:'lead',message:23});
  expect(JSON.parse(p.events[4].set.data)).toEqual({selected:true,context:[]});
  expect(JSON.parse(p.events[6].set.data)).toEqual({attempt:2,patch_sha:'abc'});
  expect(planRetireContent(db,{repo,tasks:[1,10]})).toEqual(planRetireContent(db,{repo,tasks:[10,1]}));
  db.update('task',{id:1},{body:'changed'});
  expect(planRetireContent(db,selection).digest).not.toBe(p.digest);
  expect(contentRetired(db,1)).toBe(false);
  db.update('event',{seq:1},p.events[0].set);
  expect(contentRetired(db,1)).toBe(true);
  expect(contentRetired(db,10)).toBe(false);
  expect(()=>planRetireContent(db,selection)).toThrow();
 }finally{db.close()}
});

test('all or nothing; reject ambiguous history, linked, live and writer tasks',()=>{
 const {db,event}=fixture();
 try{
  for(const tasks of [[],[1,1],[0],[1,2],[1.5],['1' as any]])expect(()=>planRetireContent(db,{repo,tasks})).toThrow();
  expect(()=>planRetireContent(db,{repo:'Me/repo',tasks:[1]})).toThrow();
  const t=db.get('task',{id:10})!;
  for(const change of [{origin:null},{origin:'rule'},{origin:'hub'},{draft:3},{draft_rev:1},{parent:1},{number:3},{role:'fix'},{state:'waiting'},{state:'cancelled'},{ended_at:null}]){
   db.update('task',{id:10},change);
   expect(()=>planRetireContent(db,{repo,tasks:[1,10]})).toThrow();
   db.update('task',{id:10},{...t});
  }
  event('task.future',{text:'secret'});
  const p=planRetireContent(db,selection);
  expect(p.unhandled).toEqual(['task.future']);
  expect(JSON.stringify(p)).not.toContain('secret');
  event('task.reopened',{from:'done'});
  expect(()=>planRetireContent(db,selection)).toThrow();
 }finally{db.close()}
});
