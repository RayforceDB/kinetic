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
