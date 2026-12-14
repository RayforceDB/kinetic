import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {admitParts} from './part-admit';
import {reviewParts} from './part-receipts';
import {initDispatch,enqueue,nextDispatch} from './node-dispatch';
import {pairing} from './device-pair';
import {devicePin} from './device-channel';

const pick={repo:'RayforceDB/example',number:5,role:'review' as const,round:1,base:'a'.repeat(40),head:'b'.repeat(40)};
function file(n:number,k=17000){return `diff --git a/${n} b/${n}\n--- a/${n}\n+++ b/${n}\n@@ -1 +1 @@\n-x\n+${'ü'.repeat(k)}\n`}
const patch=file(1)+file(2)+file(3);
// Offline reader: never touches the network.
const mock=(source=patch,head=pick.head)=>async(path:string)=>path.includes('/files?')?JSON.stringify([1,2,3].map(n=>({filename:String(n),status:'modified',additions:1,deletions:1}))):path.includes('/compare/')?source:JSON.stringify({number:5,state:'open',draft:false,changed_files:3,additions:3,deletions:3,base:{sha:pick.base,repo:{full_name:pick.repo,private:false}},head:{sha:head,repo:{private:false}}});
const key=(b:number)=>Buffer.alloc(32,b).toString('base64');
const [k1,k2]=[key(1),key(2)],[p1,p2]=[devicePin(k1),devicePin(k2)];

function ledger(...keys:string[]){
 const db=new Database(':memory:');pairing(db);initDispatch(db);
 for(const k of keys)db.run('INSERT INTO device_pair_keys (public_key) VALUES (?)',[k]);
 return db;
}
const rows=(db:Database)=>({d:db.query('SELECT * FROM node_dispatch ORDER BY position').all(),c:db.query('SELECT * FROM panel_clock ORDER BY id').all()});

test('admits every part atomically to one approved device and replays without relaunch',async()=>{
 using db=ledger(k1,k2);
 const plan=await reviewParts(pick,mock());
 const first=await admitParts(db,pick,plan.manifest,p1,mock());
 expect(first.state).toBe('queued');
 expect(first.ids).toEqual(plan.tasks.map(t=>t.id));
 const saved=db.query<{id:string,node_pin:string,task:string,state:string},[]>('SELECT id,node_pin,task,state FROM node_dispatch ORDER BY position').all();
 expect(saved).toEqual(plan.tasks.map(t=>({id:t.id,node_pin:p1,task:JSON.stringify(t),state:'queued'})));
 // Grant one part; a replay must neither requeue nor relaunch it.
 expect(nextDispatch(db,p1,true)?.op).toBe('run');
 const before=rows(db);
 const again=await admitParts(db,pick,plan.manifest,p1,mock());
 expect(again).toEqual({...first,state:'existing'});
 expect(rows(db)).toEqual(before);
 const offers=[nextDispatch(db,p1,true),nextDispatch(db,p1,true),nextDispatch(db,p1,true)].map(o=>o?.op);
 expect(offers.filter(op=>op==='run').length).toBe(2);
 // The same set pinned elsewhere is refused without writes.
 const moved=rows(db);
 expect((await admitParts(db,pick,plan.manifest,p2,mock())).state).toBe('conflict');
 expect(rows(db)).toEqual(moved);
});

test('partial or conflicting prior sets are refused without writes',async()=>{
 const plan=await reviewParts(pick,mock());
 {
  using db=ledger(k1);
  expect(enqueue(db,p1,plan.tasks[1])).toBe(true);
  const before=rows(db);
  expect((await admitParts(db,pick,plan.manifest,p1,mock())).state).toBe('conflict');
  expect(rows(db)).toEqual(before);
 }
 {
  using db=ledger(k1,k2);
  expect(enqueue(db,p2,plan.tasks[0])).toBe(true);
  const before=rows(db);
  expect((await admitParts(db,pick,plan.manifest,p1,mock())).state).toBe('conflict');
  expect(rows(db)).toEqual(before);
 }
 {
  using db=ledger(k1);
  const t=plan.tasks[2];
  db.run("INSERT INTO node_dispatch (id,node_pin,task,state) VALUES (?,?,?,'queued')",[t.id,p1,JSON.stringify({...t,base:'c'.repeat(40)})]);
  for(const x of plan.tasks.slice(0,2))expect(enqueue(db,p1,x)).toBe(true);
  const before=rows(db);
  expect((await admitParts(db,pick,plan.manifest,p1,mock())).state).toBe('conflict');
  expect(rows(db)).toEqual(before);
 }
});

test('requires one approved key, a fresh matching plan and an independent transaction',async()=>{
 const plan=await reviewParts(pick,mock());
 {
  using db=ledger();
  expect((await admitParts(db,pick,plan.manifest,p1,mock())).state).toBe('unapproved');
  expect(rows(db).d).toEqual([]);
 }
 {
  // Two stored keys that decode to the same bytes map to one pin.
  using db=ledger(k1,k1.replace(/=+$/,''));
  expect((await admitParts(db,pick,plan.manifest,p1,mock())).state).toBe('ambiguous');
  expect(rows(db).d).toEqual([]);
 }
 using db=ledger(k1);
 await expect(admitParts(db,pick,plan.manifest,k1,mock())).rejects.toThrow('pin');
 await expect(admitParts(db,pick,'x',p1,mock())).rejects.toThrow('manifest');
 await expect(admitParts(db,pick,plan.manifest,p1,mock(patch.replace('-x','-y')))).rejects.toThrow('Changed');
 await expect(admitParts(db,pick,plan.manifest,p1,mock(patch,'c'.repeat(40)))).rejects.toThrow();
 await expect(admitParts(db,{...pick,round:2},plan.manifest,p1,mock())).rejects.toThrow('Changed');
 await expect(admitParts(db,pick,plan.manifest,p1,mock(file(1,10700)+file(2,10700)+file(3,10700)))).rejects.toThrow('single');
 db.run('BEGIN');
 await expect(admitParts(db,pick,plan.manifest,p1,mock())).rejects.toThrow('independent');
 db.run('ROLLBACK');
 expect(rows(db).d).toEqual([]);
 expect((await admitParts(db,pick,plan.manifest,p1,mock())).state).toBe('queued');
});
test('same round cannot requeue changed content under a different manifest',async()=>{
 using db=ledger(k1,k2);
 const a=await reviewParts(pick,mock());
 const changed=mock(patch.replace('-x','-z'));
 const b=await reviewParts(pick,changed);
 expect((await admitParts(db,pick,a.manifest,p1,mock())).state).toBe('queued');
 const saved=rows(db);
 for(const pin of [p1,p2])expect((await admitParts(db,pick,b.manifest,pin,changed)).state).toBe('conflict');
 expect(rows(db)).toEqual(saved);
});

import {partsCommand} from './parts-cli';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('parts CLI inspects without dispatch, admits once and collects read-only',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'parts-'));
 try{
  const path=join(dir,'controller.db');
  using db=new Database(path);pairing(db);initDispatch(db);
  db.run('INSERT INTO device_pair_keys (public_key) VALUES (?)',[k1]);
  const args=[`--repo=${pick.repo}`,'--pr=5','--role=review','--round=1',`--base=${pick.base}`,`--head=${pick.head}`];
  const plan=await partsCommand(['inspect',...args],mock());
  expect(plan.state).toBe('inspected');expect(JSON.stringify(plan)).not.toContain('diff --git');
  const flags=[...args,`--db=${path}`,`--pin=${p1}`,`--manifest=${plan.manifest}`];
  await expect(partsCommand(['admit',...flags,'--round=1'],mock())).rejects.toThrow();
  await expect(partsCommand(['admit',...flags.map(x=>x.replace('role=review','role=code'))],mock())).rejects.toThrow();
  expect(rows(db).d.length).toBe(0);
  expect((await partsCommand(['admit',...flags],mock())).state).toBe('queued');
  const before=rows(db);expect(before.d.length).toBe(3);
  expect((await partsCommand(['collect',...flags],mock())).state).toBe('incomplete');
  expect((await partsCommand(['admit',...flags],mock())).state).toBe('existing');
  expect(rows(db)).toEqual(before);
 }finally{rmSync(dir,{recursive:true,force:true})}
});
