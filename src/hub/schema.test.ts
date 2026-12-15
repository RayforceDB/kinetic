import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {pairing} from './device-pair';
import {deviceChannel} from './device-channel';
import {githubPairing} from './github-pair';
import {initIntake} from './intake';
import {initPublish} from './publish';
import {initProjects} from './registry';
import {recordPoll} from './panel-data';
import {createHub} from './server';
import {migrate,migrations,schemaVersion,userVersion} from './schema';

// Everything the schema is: table, index and trigger definitions, ignoring
// whitespace and the order they were created in.
const shape=(db:Database)=>Object.fromEntries(db.query<{name:string,sql:string|null},[]>(
 "SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>[r.name,r.sql?.replace(/\s+/g,'')??null]));

// What a hub before 1.0 left in its database: each module created its tables
// on first use, and user_version stayed 0.
function legacy(db:Database){
 pairing(db);
 githubPairing(db,{clientId:'Iv23liEXAMPLE'});
 deviceChannel(db);
 initPublish(db);initProjects(db);initIntake(db);
 recordPoll(db,'a'.repeat(64),{held:0,limit:1,available:1});
}

test('a new database is created at the current schema version',()=>{
 const db=new Database(':memory:');
 expect(userVersion(db)).toBe(0);
 expect(migrate(db)).toEqual({from:0,to:schemaVersion});
 expect(userVersion(db)).toBe(migrations.length);
 expect(migrate(db)).toEqual({from:schemaVersion,to:schemaVersion});
});

test('the migrations and the modules agree on the schema',()=>{
 const migrated=new Database(':memory:');
 migrate(migrated);
 const before=shape(migrated);
 legacy(migrated);
 expect(shape(migrated)).toEqual(before);
 const old=new Database(':memory:');
 legacy(old);
 expect(shape(old)).toEqual(before);
});

test('a database written by a hub before versioning is adopted with its data',()=>{
 const db=new Database(':memory:');
 legacy(db);
 db.run("INSERT INTO device_pair_keys (public_key,name,approved_at,github_id,github_login) VALUES ('k','laptop',1,7,'octo')");
 db.run("INSERT INTO projects VALUES (1,'o/r',2,1,3)");
 db.run("INSERT INTO intake_queued VALUES ('o/r',1,'h',4)");
 const handle=createHub({db,origin:'https://kinetic.example.test',verifier:'0'.repeat(64),log:()=>{}});
 expect(handle).toBeFunction();
 expect(userVersion(db)).toBe(schemaVersion);
 expect(db.query('SELECT * FROM device_pair_keys').all()).toEqual([{public_key:'k',name:'laptop',approved_at:1,github_id:7,github_login:'octo'}]);
 expect(db.query('SELECT full_name FROM projects').all()).toEqual([{full_name:'o/r'}]);
 expect(db.query('SELECT count(*) AS n FROM intake_queued').get()).toEqual({n:1});
});

test('columns added after a table first shipped are added on adoption',()=>{
 const db=new Database(':memory:');
 // The first pairing release: no device names, approval times or GitHub accounts.
 db.run('CREATE TABLE device_pair_requests (code TEXT PRIMARY KEY NOT NULL, public_key TEXT NOT NULL, expires_at INTEGER NOT NULL, approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)))');
 db.run('CREATE TABLE device_pair_keys (public_key TEXT PRIMARY KEY NOT NULL)');
 db.run("INSERT INTO device_pair_keys VALUES ('k')");
 migrate(db);
 const fresh=new Database(':memory:');migrate(fresh);
 expect(shape(db)).toEqual(shape(fresh));
 expect(db.query('SELECT * FROM device_pair_keys').all()).toEqual([{public_key:'k',name:null,approved_at:null,github_id:null,github_login:null}]);
});

test('a database from a newer hub is refused untouched',()=>{
 const db=new Database(':memory:');
 db.run(`PRAGMA user_version=${schemaVersion+1}`);
 expect(()=>migrate(db)).toThrow('newer than this hub supports');
 expect(db.query("SELECT count(*) AS n FROM sqlite_schema").get()).toEqual({n:0});
 expect(()=>createHub({db,origin:'https://kinetic.example.test',verifier:'0'.repeat(64)})).toThrow('upgrade kinetic-hub');
});

test('a failed migration leaves the database at its earlier version',()=>{
 const db=new Database(':memory:');
 // A table of the same name with an incompatible shape makes version 1 fail.
 db.run('CREATE TABLE work (key INTEGER PRIMARY KEY)');
 expect(()=>migrate(db)).toThrow();
 expect(userVersion(db)).toBe(0);
 expect(db.query("SELECT name FROM sqlite_schema WHERE type='table'").all()).toEqual([{name:'work'}]);
});

import {claimWork,settleWork} from './open-queue';
test('a version 1 database gains steps, leases and checkpoints with its work intact',()=>{
 const db=new Database(':memory:');
 migrations[0]!(db);db.run('PRAGMA user_version=1');
 const source='diff --git a/x b/x\n',pin='c'.repeat(64),output=JSON.stringify({verdict:'pass',summary:'Fine.'});
 const add=(key:number,state:string,attempts:number)=>db.run(`INSERT INTO work (key,repo,number,base,head,role,source,author_id,state,attempts,created_at) VALUES (?,'o/r',?,?,?,'review',?,1001,?,?,7)`,
  [key,key,'a'.repeat(40),String(key).repeat(40),source,state,attempts]);
 add(1,'open',1);add(2,'assigned',1);add(3,'done',1);
 const attempt=(id:string,key:number,outcome:string|null)=>db.run('INSERT INTO work_attempt VALUES (?,?,1,?,2002,5,?,?)',[id,key,pin,outcome,outcome?6:null]);
 attempt('1'.repeat(32),1,'failed');attempt('2'.repeat(32),2,null);attempt('3'.repeat(32),3,'finished');
 db.run("INSERT INTO node_dispatch (id,node_pin,task,state,result) VALUES (?,?,'{}','finished',?)",['3'.repeat(32),pin,JSON.stringify({id:'3'.repeat(32),digest:'d',output})]);
 db.run("INSERT INTO node_dispatch (id,node_pin,task,state) VALUES (?,?,'{}','pending')",['2'.repeat(32),pin]);
 const before=Date.now();
 expect(migrate(db)).toEqual({from:1,to:schemaVersion});
 const fresh=new Database(':memory:');migrate(fresh);
 expect(shape(db)).toEqual(shape(fresh));
 expect(db.query('SELECT key,state,attempts,failures,steps,opened_at FROM work ORDER BY key').all()).toEqual([1,2,3].map(key=>({key,state:['open','assigned','done'][key-1],attempts:1,failures:0,steps:1,opened_at:null})));
 const attempts=db.query<{outcome:string|null,lease_until:number|null,step:number|null,reason:string|null},[]>('SELECT outcome,lease_until,step,reason FROM work_attempt ORDER BY dispatch_id').all();
 expect(attempts.map(a=>a.outcome)).toEqual(['failed',null,'finished']);
 expect(attempts[1]!.lease_until).toBeGreaterThanOrEqual(before+120_000);
 expect([attempts[0]!.lease_until,attempts[2]!.lease_until]).toEqual([null,null]);
 // Each old item is one step over its whole patch; a done one keeps its review as that step's result.
 expect(db.query('SELECT work_key,step,src_start,src_end,account_id,result FROM work_step ORDER BY work_key').all()).toEqual([
  {work_key:1,step:0,src_start:0,src_end:source.length,account_id:null,result:null},
  {work_key:2,step:0,src_start:0,src_end:source.length,account_id:null,result:null},
  {work_key:3,step:0,src_start:0,src_end:source.length,account_id:2002,result:output},
 ]);
 // The new outcome is allowed, and the queue works on the migrated rows.
 db.run("UPDATE work_attempt SET outcome='yielded' WHERE dispatch_id=?",['1'.repeat(32)]);
 settleWork(db);
 expect(claimWork(db,{pin:'e'.repeat(64),accountId:3003,roles:['review']})).not.toBeNull();
 // Work queued before steps may be one step larger than a frame: a stepped node gets it as a single review.
 const big='diff --git a/x b/x\n'+'+'.repeat(50000)+'\n';
 db.run(`INSERT INTO work (repo,number,base,head,role,source,author_id,state,created_at) VALUES ('o/r',4,?,?,'review',?,1001,'open',7)`,['a'.repeat(40),'4'.repeat(40),big]);
 db.run("INSERT INTO work_step (work_key,step,label,src_start,src_end) VALUES (last_insert_rowid(),0,'whole patch',0,?)",[big.length]);
 const task=claimWork(db,{pin:'f'.repeat(64),accountId:3003,roles:['review'],steps:true})!;
 expect(task.instruction).toStartWith('["kinetic.project-task.v1"');
});
