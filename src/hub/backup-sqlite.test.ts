import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync,readdirSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {backup} from './backup-sqlite';
import {migrate,schemaVersion} from './schema';

test('backs up a live WAL database to a complete private copy',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-backup-'));
 try{
  const db=new Database(join(dir,'hub.db'),{create:true});
  db.run('PRAGMA journal_mode=WAL');migrate(db);
  db.run("INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (1,'o/r',2,1,3)");
  // A second connection is mid-transaction; the backup sees committed data only.
  const writer=new Database(join(dir,'hub.db'));
  writer.run('BEGIN');writer.run("INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (2,'o/s',2,1,3)");
  const target=join(dir,'copy.db');
  expect(backup(db,target)).toEqual({bytes:statSync(target).size,version:schemaVersion});
  writer.run('ROLLBACK');writer.close();
  expect(statSync(target).mode&0o777).toBe(0o600);
  const copy=new Database(target,{readonly:true});
  expect(copy.query('SELECT full_name FROM projects').all()).toEqual([{full_name:'o/r'}]);
  copy.close();
  expect(()=>backup(db,target)).toThrow('already exists');
  expect(()=>backup(db,join(dir,'missing','x.db'))).toThrow();
  expect(readdirSync(dir).filter(f=>f.includes('partial'))).toEqual([]);
  db.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
});
