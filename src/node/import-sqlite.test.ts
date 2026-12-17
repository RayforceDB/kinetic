import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Rdb} from './rdb';
import {importNodeSqlite} from './import-sqlite';

// A node's SQLite file from before, as its modules left it: tables made over time (node_agents before
// its later columns), a value SQLite took that a number column cannot hold, and AUTOINCREMENT's counters.
test('a node.db from before is imported whole: missing columns take their defaults, odd values are read as none, ids are not given twice',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-import-'));
 try{
  const old=new Database(join(dir,'node.db'));
  old.run('CREATE TABLE node_agents(name TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,quota_until INTEGER,model TEXT)');
  old.run("INSERT INTO node_agents VALUES ('claude',1,'soon',NULL),('codex',0,9e999,'gpt-5')");
  old.run('CREATE TABLE outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,method TEXT NOT NULL,task TEXT NOT NULL,attempt INTEGER NOT NULL,params TEXT NOT NULL,at INTEGER NOT NULL)');
  for(let i=0;i<5;i++)old.run("INSERT INTO outbox (method,task,attempt,params,at) VALUES ('task.done','7',1,'{}',1)");
  old.run('DELETE FROM outbox WHERE id>2');
  old.run('CREATE TABLE device(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,publicKey TEXT NOT NULL,approved INTEGER NOT NULL)');
  old.run("INSERT INTO device VALUES (1,'a','k',1)");
  old.close();
  const db=new Rdb({dir:join(dir,'node.rdb')});
  try{
   expect(importNodeSqlite(join(dir,'node.db'),db)).toEqual({tables:3,rows:5});
   expect(db.find('node_agents',{},{order:'name'})).toEqual([
    {name:'claude',enabled:1,quota_until:null,model:null,off:0,effort:null,max_tier:null,max_effort:null},
    {name:'codex',enabled:0,quota_until:null,model:'gpt-5',off:0,effort:null,max_tier:null,max_effort:null}]);
   expect(db.get('device',{id:1})).toEqual({id:1,account:'a',publicKey:'k',approved:1,login:null,hub:null});
   expect(db.insert('outbox',{method:'task.done',task:'8',attempt:1,params:'{}',at:2}).id).toBe(6);
  }finally{db.close()}
  // Opened again, the database is what was imported, and the file is as it was.
  const again=new Rdb({dir:join(dir,'node.rdb')});
  try{expect(again.count('outbox')).toBe(3);expect(again.insert('outbox',{method:'x',task:'9',attempt:1,params:'{}',at:3}).id).toBe(7)}finally{again.close()}
  const kept=new Database(join(dir,'node.db'),{readonly:true});
  expect(kept.query('SELECT count(*) AS n FROM outbox').get()).toEqual({n:2});
  kept.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});
