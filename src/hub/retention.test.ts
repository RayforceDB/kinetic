import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {DAY,JOURNAL_DAYS,prune,retention} from './retention';
import {migrate} from './schema';
import {store} from './store';

const due=1+JOURNAL_DAYS*DAY;
function finished(patch=''){
 const db=new Database(':memory:');migrate(db);
 db.run(`INSERT INTO task(id,repo,kind,number,ref,role,title,state,patch,created_at,ended_at)
  VALUES(1,'octo/project','issue',1,'abc','fix','Fix','done',?,0,1)`,[patch]);
 const s=store(db,()=>due);
 s.write(emit=>emit('task.journal','1',{attempt:1,n:0,entries:['private']},false));
 const report=()=>s.write(emit=>emit('room.message','#task/1',{report:1,text:'Done'},false));
 return {db,s,report};
}

test('only the matching task room report triggers compaction at 30 days, without public publication',()=>{
 const {db,s,report}=finished();
 s.write(emit=>{
  emit('room.message','#task/1',{report:2},false);
  emit('room.message','#task/2',{report:1},false);
 });
 expect(prune(db,due).compacted).toBe(0);
 const stop=retention(s,()=>{});
 report();stop();
 expect(s.since(0,1,{types:['task.journal']})[0]!.data).toEqual({attempt:1,n:0,entries:[],compacted:1});
 expect(s.since(s.head()-1,1)[0]!.data.text).toBe('Done');
 expect(db.query('SELECT published_at,compacted FROM task').get()).toEqual({published_at:null,compacted:1});
 expect(prune(db,due).compacted).toBe(0);
 db.close();
});

test('a report with an outstanding error does not complete a retry',()=>{
 const {db,report}=finished();
 db.run("UPDATE task SET publish_error='502',publish_tries=1");
 report();
 expect(prune(db,due).compacted).toBe(0);
 db.run("UPDATE task SET publish_error=NULL");
 expect(prune(db,due).compacted).toBe(1);
 db.close();
});

test('reported patches survive failed, skipped and missing writes until a PR or correction succeeds',()=>{
 for(const correction of [false,true]){
  const {db,s,report}=finished('diff');
  if(correction)db.run("UPDATE task SET kind='pr',correction='pending',correction_sha='abc'");
  db.run("UPDATE task SET publish_error='502',publish_tries=1");
  report();
  expect(prune(db,due).compacted).toBe(0);
  expect(db.query('SELECT patch,publish_error,publish_tries FROM task').get()).toEqual({patch:'diff',publish_error:'502',publish_tries:1});
  db.run('UPDATE task SET publish_error=NULL');
  if(correction)db.run("UPDATE task SET correction='skipped'");
  expect(prune(db,due).compacted).toBe(0);
  expect(s.since(0,1,{types:['task.journal']})[0]!.data.entries).toEqual(['private']);
  db.run(correction?"UPDATE task SET correction='pushed',corrected_at=1":"UPDATE task SET pull_url='https://github.com/octo/project/pull/2'");
  expect(prune(db,due-1).compacted).toBe(0);
  expect(prune(db,due).compacted).toBe(1);
  expect(db.query('SELECT patch,published_at FROM task').get()).toEqual({patch:'',published_at:null});
  db.close();
 }
});

function replacement(patch:string,kind='pull_request'){
 const {db,s,report}=finished(patch);
 db.run('UPDATE task SET attempts=2,published_at=1');
 report(); // legacy, unnumbered
 s.write(emit=>{
  emit('room.message','#task/1',{report:1,attempt:1},false);
  emit('task.published','1',{kind});
  emit('task.reopened','1',{from:'done'});
  emit('task.done','1',{attempt:2});
 });
 return {db,s,currentReport:()=>s.write(emit=>emit('room.message','#task/1',{report:1,attempt:2},false))};
}

test('a reopened empty result requires its own report, unlike an ordinary published result',()=>{
 const {db,currentReport}=replacement('');
 expect(prune(db,due).compacted).toBe(0);
 db.run("UPDATE task SET published_at=NULL");
 expect(prune(db,due).compacted).toBe(0);
 currentReport();
 expect(prune(db,due).compacted).toBe(1);
 db.close();
 const ordinary=finished('diff');
 ordinary.db.run('UPDATE task SET published_at=1');
 expect(prune(ordinary.db,due).compacted).toBe(1);
 ordinary.db.close();
});

for(const kind of ['pull_request','correction'])test(`an old ${kind} does not cover a reported replacement patch`,()=>{
 const {db,s,currentReport}=replacement('replacement',kind);
 db.run(kind==='correction'?"UPDATE task SET kind='pr',corrected_at=1":"UPDATE task SET pull_url='saved'");
 currentReport();
 expect(prune(db,due).compacted).toBe(0);
 db.run('UPDATE task SET published_at=NULL');
 expect(prune(db,due).compacted).toBe(0);
 expect(db.query('SELECT patch,compacted FROM task').get()).toEqual({patch:'replacement',compacted:0});
 expect(s.since(0,1,{types:['task.journal']})[0]!.data.entries).toEqual(['private']);
 s.write(emit=>emit('task.published','1',{kind}));
 expect(prune(db,due).compacted).toBe(0);
 s.write(emit=>emit('task.published','1',{kind,attempt:1}));
 expect(prune(db,due).compacted).toBe(0);
 s.write(emit=>emit('task.published','1',{kind,attempt:2}));
 expect(prune(db,due).compacted).toBe(1);
 db.close();
});
