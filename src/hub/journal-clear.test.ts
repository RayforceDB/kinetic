import {expect,test} from 'bun:test';
import {clearJournals,previewJournalClear} from './journal-clear';
import {Rdb} from './rdb';

const repo='octo/project',selection={repo,tasks:[2,1]};
function fixture(dir?:string){
 const db=new Rdb({dir});
 for(const id of [1,2,10]){
  db.insert('task',{id,repo,kind:'issue',number:id,ref:'abc',role:'fix',title:'Fix',state:'done',attempts:1,
   patch:'saved patch',pull_url:'receipt',created_at:0,ended_at:1,published_at:1});
  db.insert('attempt',{task:id,n:1,node:'node',assigned_at:0,ended_at:1,entries:2});
  db.insert('event',{seq:id,ts:1,public:0,type:'task.journal',subject:String(id),data:JSON.stringify({attempt:1,n:0,entries:['private','more']})});
  db.insert('journal',{task:id,attempt:1,n:0,seq:id});
 }
 db.insert('event',{seq:11,ts:1,public:1,type:'task.published',subject:'1',data:'{"receipt":1}'});
 db.insert('event',{seq:12,ts:1,public:0,type:'task.journal',subject:'1',data:'{"attempt":1,"n":1,"entries":[],"compacted":7}'});
 return db;
}
const events=(db:Rdb)=>db.find('event',{},{order:'seq'});

test('preview is read-only; clearing preserves history positions, unrelated data and receipts',()=>{
 const db=fixture();
 try{
  const before=events(db),snapshot=()=>['task','attempt','journal'].map(table=>db.find(table)),other=snapshot();
  const p=previewJournalClear(db,selection);
  expect(events(db)).toEqual(before);
  expect(p).toEqual({repo,tasks:[1,2],count:2,entries:4,digest:expect.stringMatching(/^[a-f0-9]{64}$/)});
  const input={...p,extra:'private'};
  expect(clearJournals(db,input)).toEqual(p);
  expect(events(db)).toEqual(before.map(e=>e.seq>2?e:{...e,data:'{"attempt":1,"n":0,"entries":[],"compacted":2}'}));
  expect(snapshot()).toEqual(other);
  expect(()=>clearJournals(db,p)).toThrow('Stale');
  expect(previewJournalClear(db,p).count).toBe(0);
 }finally{db.close()}
});

test('no partial clear for invalid selections, stale approvals or same-size substitutions',()=>{
 const db=fixture();
 try{
  const p=previewJournalClear(db,selection),before=events(db);
  for(const tasks of [[],[1,1],[1,99],[1,2.1],[1,10]])expect(()=>clearJournals(db,{...p,tasks})).toThrow();
  for(const change of [{repo:'Octo/project'},{count:1},{entries:3},{digest:''}])expect(()=>clearJournals(db,{...p,...change})).toThrow();
  expect(events(db)).toEqual(before);
  db.update('event',{seq:2},{data:'{"attempt":1,"n":0,"entries":["changed","more"]}'});
  const changed=events(db);
  expect(()=>clearJournals(db,p)).toThrow('Stale');
  expect(events(db)).toEqual(changed);
  db.update('event',{seq:2},{data:'private'});
  expect(()=>previewJournalClear(db,p)).toThrow('Invalid event data');
 }finally{db.close()}
});

test('completion is checked again for every selected task, including reopen with old receipts',()=>{
 const db=fixture();
 try{
  const p=previewJournalClear(db,selection),before=events(db);
  for(const change of [{state:'assigned'},{state:'waiting'},{ended_at:null},{published_at:null},{publish_error:'retry'},{correction:'pending'},{draft:1}]){
   db.update('task',{id:2},change);
   expect(()=>clearJournals(db,p)).toThrow('not eligible');
   db.update('task',{id:2},{state:'done',ended_at:1,published_at:1,publish_error:null,correction:null,draft:null});
  }
  db.update('attempt',{task:2},{ended_at:null});
  expect(()=>clearJournals(db,p)).toThrow('not eligible');
  db.update('attempt',{task:2},{ended_at:1});
  expect(events(db)).toEqual(before);
  db.insert('event',{seq:13,ts:1,public:1,type:'task.reopened',subject:'2',data:'{"from":"done"}'});
  expect(()=>clearJournals(db,p)).toThrow('not eligible');
  expect(events(db).slice(0,-1)).toEqual(before);
 }finally{db.close()}
});

test('private report requires the right room and attempt and cannot cover an outstanding patch',()=>{
 const db=fixture();
 try{
  db.update('task',{id:1},{published_at:null,pull_url:null});
  db.insert('event',{seq:13,ts:1,public:0,type:'room.message',subject:'#task/1',data:'{"report":1,"attempt":1}'});
  const preview=()=>previewJournalClear(db,selection);
  expect(preview).toThrow('not eligible');
  db.update('task',{id:1},{patch:''});
  const p=preview();
  db.update('event',{seq:13},{subject:'#task/2'});
  expect(preview).toThrow('not eligible');
  db.update('event',{seq:13},{subject:'#task/1',data:'{"report":1,"attempt":2}'});
  expect(()=>clearJournals(db,p)).toThrow('not eligible');
 }finally{db.close()}
});

import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {main} from './kinetic-hub';
import {prune} from './retention';

test('offline command refuses a live database, requires current confirmation and survives reopen and retention',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'journal-clear-'));
 const args=['compact-journals',repo,'2,1',`--db=${dir}`];
 try{
  let db=fixture(dir);
  let digest:string;
  try{
   db.checkpoint();digest=previewJournalClear(db,selection).digest;
   expect(await main([...args,`--confirm=${digest}`])).not.toBe(0);
  }finally{db.close()}
  expect(await main(args)).toBe(0);
  expect(await main([...args,`--confirm=${'0'.repeat(64)}`])).not.toBe(0);
  expect(await main([...args,`--confirm=${digest}`])).toBe(0);
  db=new Rdb({dir});
  try{
   expect(previewJournalClear(db,selection).count).toBe(0);
   expect(previewJournalClear(db,{repo,tasks:[10]}).count).toBe(1);
   expect(prune(db).compacted).toBeGreaterThan(0);
   expect(JSON.parse(db.get('event',{seq:1})!.data).compacted).toBe(2);
   expect(JSON.parse(db.get('event',{seq:12})!.data).compacted).toBe(7);
  }finally{db.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
});

import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
test('preview refuses bad CURRENT without deleting neighboring generations',async()=>{
 for(const value of ['2','not-an-id','-1','9007199254740993']){
  const dir=mkdtempSync(join(tmpdir(),'bad-generation-'));
  try{
   mkdirSync(join(dir,'gen-1'));writeFileSync(join(dir,'CURRENT'),value+'\n');
   expect(await main(['compact-journals',repo,'1',`--db=${dir}`])).not.toBe(0);
   expect(existsSync(join(dir,'gen-1'))).toBe(true);
  }finally{rmSync(dir,{recursive:true,force:true})}
 }
});
test('only settled closed drafts, never open, pending or published drafts',()=>{
 const db=fixture();
 try{
  db.insert('draft',{id:4,repo,number:1,base_ref:'main',state:'closed',created_at:0,updated_at:1});
  db.update('task',{id:1},{draft:4});
  const p=previewJournalClear(db,selection);
  for(const change of [{state:'open'},{state:'published'},{pending_rev:2},{pending_sha:'pending'},{refresh_task:8}]){
   db.update('draft',{id:4},{state:'closed',pending_rev:null,pending_sha:null,refresh_task:null,...change});
   expect(()=>clearJournals(db,p)).toThrow('not eligible');
  }
  db.update('draft',{id:4},{refresh_task:null});
  expect(clearJournals(db,p).count).toBe(2);
 }finally{db.close()}
});
