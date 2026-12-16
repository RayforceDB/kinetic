import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {pairing} from './device-pair';
import {githubPairing} from './github-pair';
import {initProjects} from './registry';
import {createHub} from './server';
import {defaultRoles,migrate,migrations,schemaVersion,userVersion} from './schema';

// Everything the schema is: table, index and trigger definitions, ignoring
// whitespace and the order they were created in.
const shape=(db:Database)=>Object.fromEntries(db.query<{name:string,sql:string|null},[]>(
 "SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>[r.name,r.sql?.replace(/\s+/g,'')??null]));

// What a hub before 1.0 left in its database: each module created its tables
// on first use, and user_version stayed 0.
function legacy(db:Database){
 pairing(db);
 githubPairing(db,{clientId:'Iv23liEXAMPLE'});
 initProjects(db);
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
 legacy(old);migrate(old);
 expect(shape(old)).toEqual(before);
});

test('a database written by a hub before versioning is adopted with its data',()=>{
 const db=new Database(':memory:');
 legacy(db);
 db.run("INSERT INTO device_pair_keys (public_key,name,approved_at,github_id,github_login) VALUES ('k','laptop',1,7,'octo')");
 db.run("INSERT INTO projects VALUES (1,'o/r',2,1,3)");
 const handle=createHub({db,origin:'https://kinetic.example.test',verifier:'0'.repeat(64),log:()=>{}});
 expect(handle).toBeFunction();
 expect(userVersion(db)).toBe(schemaVersion);
 expect(db.query('SELECT * FROM device_pair_keys').all()).toEqual([{public_key:'k',name:'laptop',approved_at:1,github_id:7,github_login:'octo'}]);
 expect(db.query('SELECT full_name FROM projects').all()).toEqual([{full_name:'o/r'}]);
 // Version 3 adds the lobby, a room per project and the default roles.
 expect(db.query('SELECT name,public FROM room ORDER BY name').all()).toEqual([{name:'#lobby',public:1},{name:'#o/r',public:1}]);
 expect(db.query('SELECT name FROM role ORDER BY name').all()).toEqual([{name:'fix'},{name:'review'}]);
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

test('a version 2 database keeps its history as tasks and drops the polling channel',()=>{
 const db=new Database(':memory:');
 migrations[0]!(db);migrations[1]!(db);db.run('PRAGMA user_version=2');
 githubPairing(db,{clientId:'Iv23liEXAMPLE'});
 db.run("INSERT INTO device_pair_keys (public_key,name,approved_at,github_id,github_login) VALUES ('k','n',1,2002,'alice')");
 const pin='c'.repeat(64);
 const add=(key:number,state:string)=>db.run(`INSERT INTO work (key,repo,number,base,head,role,source,author_id,state,attempts,created_at,failures) VALUES (?,'o/r',?,?,?,'review','diff',1001,?,1,7,0)`,
  [key,key,'a'.repeat(40),String(key).repeat(40),state]);
 add(1,'done');add(2,'assigned');add(3,'abandoned');
 db.run(`INSERT INTO work_attempt (dispatch_id,work_key,round,node_pin,account_id,assigned_at,outcome,settled_at) VALUES ('d1',1,1,?,2002,5,'finished',6),('d2',2,1,?,2002,5,NULL,NULL),('d3',3,1,?,2002,5,'failed',6)`,[pin,pin,pin]);
 db.run("INSERT INTO work_publication (work_key,url,posted_at,attempts) VALUES (1,'https://github.com/o/r/pull/1#r',9,1)");
 expect(migrate(db)).toEqual({from:2,to:schemaVersion});
 expect(db.query('SELECT id,repo,kind,number,ref,role,state,comment_url,published_at FROM task ORDER BY id').all()).toEqual([
  {id:1,repo:'o/r',kind:'pr',number:1,ref:'1'.repeat(40),role:'review',state:'done',comment_url:'https://github.com/o/r/pull/1#r',published_at:9},
  {id:2,repo:'o/r',kind:'pr',number:2,ref:'2'.repeat(40),role:'review',state:'superseded',comment_url:null,published_at:null},
  {id:3,repo:'o/r',kind:'pr',number:3,ref:'3'.repeat(40),role:'review',state:'abandoned',comment_url:null,published_at:null},
 ]);
 expect(db.query('SELECT task,n,login,outcome FROM attempt ORDER BY task').all()).toEqual([
  {task:1,n:1,login:'alice',outcome:'done'},{task:2,n:1,login:'alice',outcome:'lost'},{task:3,n:1,login:'alice',outcome:'failed'}]);
 const tables=db.query<{name:string},[]>("SELECT name FROM sqlite_schema WHERE type='table'").all().map(t=>t.name);
 for(const gone of ['work','work_attempt','work_step','node_dispatch','panel_poll','device_nonce','intake_queued'])expect(tables).not.toContain(gone);
 expect(db.query("SELECT type,data FROM event WHERE type='hub.migrated'").get()).toEqual({type:'hub.migrated',data:'{"tasks":3}'});
 // New tasks number after the carried ones.
 const fresh=new Database(':memory:');migrate(fresh);
 expect(shape(db)).toEqual(shape(fresh));
});

test('version 7 keeps every role as a hub-wide one and adds the brain\'s tables',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<6;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO role (name,prompt,version,updated_at) VALUES ('triage','Sort it.',3,5)");
 db.run("INSERT INTO task (repo,kind,number,ref,role,title,state,created_at) VALUES ('o/r','pr',1,'abc','review','t','open',1)");
 expect(migrate(db)).toEqual({from:6,to:schemaVersion});
 expect(db.query("SELECT name,project,version FROM role WHERE name='triage'").get()).toEqual({name:'triage',project:'',version:3});
 db.run("INSERT INTO role (name,project,prompt,version,updated_at) VALUES ('triage','o/r','Sort it here.',1,6)");
 expect(db.query('SELECT COUNT(*) AS n FROM role WHERE name=?').get('triage')).toEqual({n:2});
 expect(db.query('SELECT merged_at,closed_at,review_state,checks FROM task').get()).toEqual({merged_at:null,closed_at:null,review_state:null,checks:null});
 expect(db.query("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('item','pending_priority')").get()).toEqual({n:2});
});

test('version 10 gives tasks their instructions and keeps those asked for before a task opens',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<9;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO task (repo,kind,number,ref,role,title,state,created_at) VALUES ('o/r','pr',1,'abc','review','t','open',1)");
 expect(migrate(db)).toEqual({from:9,to:schemaVersion});
 expect(db.query('SELECT instructions FROM task').get()).toEqual({instructions:null});
 db.run("INSERT INTO pending_instructions (repo,number,role,instructions,created_at) VALUES ('o/r',1,'fix','Base dev.',2)");
 expect(db.query('SELECT instructions FROM pending_instructions').all()).toEqual([{instructions:'Base dev.'}]);
});

test('new hubs distinguish private reports, issue patches and pull request corrections',()=>{
 const db=new Database(':memory:');
 migrate(db);
 const prompt=defaultRoles.fix!;
 expect(db.query("SELECT prompt,version FROM role WHERE name='fix'").get()).toEqual({prompt,version:1});
 expect(prompt).toContain('private task room');
 expect(prompt).toContain('may open a pull request with your patch');
 expect(prompt).toContain('never opens another one');
 expect(prompt).toContain('Kinetic opened the pull request');
 expect(prompt).toContain('its head has not moved');
 expect(prompt).toContain('patch stays with the task');
});

const oldFix=`You are fixing a GitHub issue for its maintainers. Understand the issue, find its cause, and implement the fix in the working tree.

- Keep the change minimal and in the project's existing style; do not refactor unrelated code.
- Add or update a test that shows the fix when the project has tests, and run the test suite if one exists.
- If the issue is unclear or cannot be fixed safely, change nothing and explain why.

Your final answer is posted on the issue: say what was wrong, what you changed and how you verified it. Your workspace changes become a pull request.`;

for(const custom of [false,true])test(`version 16 ${custom?'preserves an edited':'upgrades the inherited'} fix prompt and leaves project overrides alone`,()=>{
 const db=new Database(':memory:');
 for(let v=0;v<15;v++)migrations[v]!(db);
 db.run('PRAGMA user_version=15');
 const before=custom?oldFix+' ':oldFix;
 db.run("UPDATE role SET prompt=?,version=4,updated_at=1 WHERE name='fix'",[before]);
 db.run("INSERT INTO role (name,project,prompt,version,updated_at) VALUES ('fix','o/r',?,2,1)",[oldFix]);
 db.run("DELETE FROM event WHERE type='role.defined' AND subject='fix'");
 migrate(db);
 expect(db.query("SELECT prompt,version FROM role WHERE name='fix' AND project=''").get()).toEqual(custom?{prompt:before,version:4}:{prompt:defaultRoles.fix,version:5});
 expect(db.query("SELECT prompt,version,updated_at FROM role WHERE name='fix' AND project='o/r'").get()).toEqual({prompt:oldFix,version:2,updated_at:1});
 const events=db.query<{data:string,public:number},[]>("SELECT data,public FROM event WHERE type='role.defined' AND subject='fix'").all();
 expect(events.map(e=>({...JSON.parse(e.data),public:e.public}))).toEqual(custom?[]:[{prompt:defaultRoles.fix,version:5,public:0}]);
});

test('version 18 gives tasks their scope; a pull request opened before it is a fix (null)',()=>{
 const db=new Database(':memory:'),from=17;
 for(let v=0;v<from;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,pull_url) VALUES ('o/r','issue',6,'abc','fix','t','done',1,'https://github.com/o/r/pull/7')");
 expect(migrate(db)).toEqual({from,to:schemaVersion});
 expect(db.query('SELECT scope,pull_url FROM task').get()).toEqual({scope:null,pull_url:'https://github.com/o/r/pull/7'});
 // Applied twice (a module that already added the column), nothing changes.
 migrations[from]!(db);
 db.run("UPDATE task SET scope='docs'");
 expect(db.query('SELECT scope FROM task').get()).toEqual({scope:'docs'});
});
