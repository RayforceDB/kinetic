import {test,expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {legacyGithubPairing,legacyPairing,legacyProjects} from './legacy-sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHub} from './server';
import {Rdb} from './rdb';
import {importSqlite} from './import-sqlite';
import {defaultRoles,migrate,migrations,schemaVersion,userVersion} from './schema';

// Everything the schema is: table, index and trigger definitions, ignoring
// whitespace and the order they were created in.
const shape=(db:Database)=>Object.fromEntries(db.query<{name:string,sql:string|null},[]>(
 "SELECT name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>[r.name,r.sql?.replace(/\s+/g,'')??null]));

// What a hub before 1.0 left in its database: each module created its tables
// on first use, and user_version stayed 0.
function legacy(db:Database){
 legacyPairing(db);
 legacyGithubPairing(db);
 legacyProjects(db);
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

test('a database written by a hub before versioning is imported with its data',()=>{
 const dir=mkdtempSync(join(tmpdir(),'kinetic-import-'));
 try{
  const db=new Database(join(dir,'hub.db'));
  legacy(db);
  db.run("INSERT INTO device_pair_keys (public_key,name,approved_at,github_id,github_login) VALUES ('k','laptop',1,7,'octo')");
  db.run("INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (1,'o/r',2,1,3)");
  db.close();
  const rdb=new Rdb({dir:join(dir,'hub.rdb')});
  try{
   expect(importSqlite(join(dir,'hub.db'),rdb)).toMatchObject({version:0});
   const handle=createHub({db:rdb,origin:'https://kinetic.example.test',verifier:'0'.repeat(64),log:()=>{}});
   expect(handle).toBeFunction();
   expect(rdb.find('device_pair_keys')).toEqual([{public_key:'k',name:'laptop',approved_at:1,github_id:7,github_login:'octo'}]);
   expect(rdb.find('projects',{},{cols:['full_name']})).toEqual([{full_name:'o/r'}]);
   // Version 3 adds the lobby, a room per project and the default roles; the hub's start the catalog.
   expect(rdb.find('room',{},{order:'name',cols:['name','public']})).toEqual([{name:'#lobby',public:1},{name:'#o/r',public:1}]);
   expect(rdb.find('role',{},{order:'name',cols:['name']}).map((r:any)=>r.name)).toEqual(['benchmark','design','docs','fix','retro','review','triage','verify']);
  }finally{rdb.close()}
  // The SQLite file is as it was.
  const kept=new Database(join(dir,'hub.db'),{readonly:true});
  expect(userVersion(kept)).toBe(0);
  kept.close();
 }finally{rmSync(dir,{recursive:true,force:true})}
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
 const dir=mkdtempSync(join(tmpdir(),'kinetic-import-'));
 try{
  const file=new Database(join(dir,'hub.db'));file.run(`PRAGMA user_version=${schemaVersion+1}`);file.close();
  const rdb=new Rdb({dir:join(dir,'hub.rdb')});
  try{expect(()=>importSqlite(join(dir,'hub.db'),rdb)).toThrow('Upgrade kinetic-hub')}finally{rdb.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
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
 legacyGithubPairing(db);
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

test('user_version 10 gives tasks their instructions and keeps those asked for before a task opens',()=>{
 // user_version 10 is migrations[9]: start just before it, so migrate() runs it.
 const db=new Database(':memory:');
 for(let v=0;v<9;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 expect(db.query("SELECT 1 FROM pragma_table_info('task') WHERE name='instructions'").get()).toBeNull();
 expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='pending_instructions'").get()).toBeNull();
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

test('user_version 19 keeps whether a finished result changed files, also once its patch was compacted',()=>{
 // user_version 19 is migrations[18], after task.scope.
 const db=new Database(':memory:'),last=18;
 expect(migrations.length).toBeGreaterThan(last);
 for(let v=0;v<last;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 const pull='https://github.com/o/r/pull/9';
 const add=(state:string,patch:string,o:{pull?:string,compacted?:number,ended?:number,published?:number,attempts?:number[]}={})=>{
  const id=Number(db.run(`INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,patch,pull_url,compacted,ended_at,published_at)
   VALUES ('o/r','pr',1,'abc','followup','t',?,1,?,?,?,?,?)`,[state,patch,o.pull??null,o.compacted??0,o.ended??null,o.published??null]).lastInsertRowid);
  (o.attempts??[]).forEach((at,i)=>db.run("INSERT INTO attempt (task,n,node,assigned_at,ended_at,outcome) VALUES (?,?,'n',?,?,'done')",[id,i+1,at-1,at]));
 };
 add('done','diff --git a/a b/a\n');                          // a patch still kept
 add('done','',{pull,compacted:1,ended:10,published:20,attempts:[10]}); // compacted, published as a pull request
 add('done','');                                              // a review: no patch, no pull request
 add('done',' \n');                                           // whitespace is no change
 add('superseded','diff --git a/a b/a\n');                    // never finished: not a result
 add('done','',{pull,compacted:1,ended:30,published:20,attempts:[10,30]}); // reopened after publishing, redone with nothing
 add('done','',{pull,compacted:1,ended:10,published:20,attempts:[10,30]}); // an attempt done after publishing: not this publication's result
 add('done','',{pull,compacted:0,ended:10,published:20,attempts:[10]});   // empty patch never compacted: nothing was published from it
 add('done','',{pull,compacted:1,ended:10,attempts:[10]});    // a pull request but no publication time: no evidence
 add('done','diff --git a/a b/a\n',{pull,compacted:1,ended:30,published:20,attempts:[10,30]}); // reopened and redone with a patch
 const want=[1,1,0,0,0,0,0,0,0,1];
 expect(migrate(db)).toEqual({from:last,to:schemaVersion});
 expect(db.query('SELECT changed FROM task ORDER BY id').all().map((r:any)=>r.changed)).toEqual(want);
 // Run again (another process migrated meanwhile), nothing changes.
 migrations[last]!(db);
 expect(db.query('SELECT changed FROM task ORDER BY id').all().map((r:any)=>r.changed)).toEqual(want);
});

test('a populated user_version 18 database (as 1.1 left it) upgrades: user_version, node columns, task.scope, task.changed and the model and effort columns',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<18;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 expect(userVersion(db)).toBe(18);
 expect(db.query("SELECT 1 FROM pragma_table_info('task') WHERE name='changed'").get()).toBeNull();
 // Main's data: a node replaced by a reinstall and a forgotten one.
 db.run("INSERT INTO node (pin,login,seen_at,replaced_by,replaced_at,forgotten_at) VALUES ('old','alice',1,'new',5,NULL),('gone','bob',1,NULL,NULL,7),('new','alice',6,NULL,NULL,NULL)");
 db.run("UPDATE node SET hold_brain='brain1' WHERE pin='new'");
 const task=(state:string,patch:string,o:{verdict?:string,pull?:string,compacted?:number,ended?:number,published?:number}={})=>Number(db.run(
  `INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,patch,verdict,pull_url,compacted,ended_at,published_at)
   VALUES ('o/r','pr',1,'abc','r','t',?,1,?,?,?,?,?,?)`,[state,patch,o.verdict??null,o.pull??null,o.compacted??0,o.ended??null,o.published??null]).lastInsertRowid);
 const done=task('done','diff --git a/a b/a\n');                                       // finished with a patch
 const review=task('done','',{verdict:'approve',compacted:1,ended:10});               // a compacted approval, no change
 const shipped=task('done','',{pull:'https://github.com/o/r/pull/9',compacted:1,ended:10,published:20}); // compacted, published
 const reopened=task('open','diff --git a/a b/a\n',{pull:'https://github.com/o/r/pull/9',published:20}); // reopened, not done
 db.run("INSERT INTO attempt (task,n,node,assigned_at,ended_at,outcome) VALUES (?,1,'old',9,10,'done')",[shipped]);
 const corrected=task('done','',{compacted:1,ended:10});
 db.run("UPDATE task SET correction='pushed',correction_sha='def',corrected_at=20 WHERE id=?",[corrected]);
 expect(migrate(db)).toEqual({from:18,to:schemaVersion});
 expect(userVersion(db)).toBe(schemaVersion);
 expect(schemaVersion).toBe(32);
 expect(db.query('SELECT pin,replaced_by,replaced_at,forgotten_at FROM node ORDER BY pin').all()).toEqual([
  {pin:'gone',replaced_by:null,replaced_at:null,forgotten_at:7},{pin:'new',replaced_by:null,replaced_at:null,forgotten_at:null},{pin:'old',replaced_by:'new',replaced_at:5,forgotten_at:null}]);
 const changed=(id:number)=>db.query<{changed:number,verdict:string|null},[number]>('SELECT changed,verdict FROM task WHERE id=?').get(id);
 expect(db.query("SELECT hold_brain FROM node WHERE pin='new'").get()).toEqual({hold_brain:'brain1'});
 expect(db.query('SELECT correction,correction_sha,corrected_at,changed FROM task WHERE id=?').get(corrected)).toEqual({correction:'pushed',correction_sha:'def',corrected_at:20,changed:1});
 expect([done,review,shipped,reopened].map(changed)).toEqual([{changed:1,verdict:null},{changed:0,verdict:'approve'},{changed:1,verdict:null},{changed:0,verdict:null}]);
 // A fresh database ends at the same version and shape.
 const fresh=new Database(':memory:');
 expect(migrate(fresh)).toEqual({from:0,to:schemaVersion});
 expect(userVersion(fresh)).toBe(schemaVersion);
 expect(shape(fresh)).toEqual(shape(db));
});

test('a populated user_version 14 database (as 1.0.6 left it) upgrades: node columns added, task.changed filled in',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<14;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO node (pin,login,agents,seen_at) VALUES ('n','alice',2,5)");
 db.run("INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,patch,verdict) VALUES ('o/r','pr',1,'abc','fix','t','done',1,'diff --git a/a b/a\n',NULL),('o/r','pr',1,'abc','review','t','done',1,'','approve')");
 expect(migrate(db)).toEqual({from:14,to:schemaVersion});
 expect(db.query('SELECT pin,login,agents,seen_at,replaced_by,replaced_at,forgotten_at FROM node').all()).toEqual([{pin:'n',login:'alice',agents:2,seen_at:5,replaced_by:null,replaced_at:null,forgotten_at:null}]);
 expect(db.query('SELECT changed,verdict FROM task ORDER BY id').all()).toEqual([{changed:1,verdict:null},{changed:0,verdict:'approve'}]);
 const fresh=new Database(':memory:');migrate(fresh);
 expect(shape(fresh)).toEqual(shape(db));
});

test('user_version 22: rooms keep whether they settled, people what they took off "Needs you", tasks their item; applied twice, nothing changes',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<21;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO room (name,public,task,created_at) VALUES ('#task/1',0,1,5)");
 expect(migrate(db)).toEqual({from:21,to:schemaVersion});
 expect(db.query("SELECT name,settled_at FROM room WHERE name='#task/1'").all()).toEqual([{name:'#task/1',settled_at:null}]);
 db.run('INSERT INTO need_dismissed (account,seq,at) VALUES (1,2,3)');
 migrations[21]!(db);
 expect(db.query('SELECT * FROM need_dismissed').all()).toEqual([{account:1,seq:2,at:3}]);
 expect(db.query("SELECT name FROM sqlite_schema WHERE type='index' AND name='task_item'").get()).toEqual({name:'task_item'});
});

test('user_version 23: every project a hub had stays active (projects on and off); applied twice, nothing changes',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<22;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (1,'o/kept',2,1,3),(2,'o/gone',2,0,3)");
 expect(migrate(db)).toEqual({from:22,to:schemaVersion});
 expect(db.query('SELECT full_name,active,paused FROM projects ORDER BY repo_id').all()).toEqual([{full_name:'o/kept',active:1,paused:0},{full_name:'o/gone',active:0,paused:0}]);
 migrations[22]!(db);
 expect(db.query('SELECT COUNT(*) AS n FROM projects WHERE paused=0').get()).toEqual({n:2});
 const fresh=new Database(':memory:');migrate(fresh);
 expect(shape(fresh)).toEqual(shape(db));
});

test('user_version 25: rounds from GitHub, draft.ci and watch_ci (off for every project); applied twice, nothing changes',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<24;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (1,'o/kept',2,1,3)");
 db.run("INSERT INTO draft (repo,number,base_ref,state,created_at,updated_at) VALUES ('o/kept',6,'abc','published',1,1)");
 expect(migrate(db)).toEqual({from:24,to:schemaVersion});
 expect(db.query('SELECT full_name,paused,watch_ci FROM projects').all()).toEqual([{full_name:'o/kept',paused:0,watch_ci:0}]);
 expect(db.query('SELECT number,ci FROM draft').all()).toEqual([{number:6,ci:null}]);
 db.run("INSERT INTO draft_round (draft,task,kind,pull,head,findings,state,created_at,updated_at) VALUES (1,2,'review',1000,'h','{\"items\":[]}','open',1,1)");
 migrations[24]!(db);
 expect(db.query('SELECT draft,task,kind,state FROM draft_round').all()).toEqual([{draft:1,task:2,kind:'review',state:'open'}]);
 const fresh=new Database(':memory:');migrate(fresh);
 expect(shape(fresh)).toEqual(shape(db));
});

test('user_version 26: a lead token\'s GitHub login, null for every token kept; applied twice, nothing changes',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<25;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 db.run("INSERT INTO token (name,hash,created_at,scope) VALUES ('pilot','h1',1,'brain'),('admin','h2',2,'operator')");
 expect(migrate(db)).toEqual({from:25,to:schemaVersion});
 expect(db.query('SELECT name,hash,scope,github FROM token ORDER BY name').all()).toEqual([
  {name:'admin',hash:'h2',scope:'operator',github:null},{name:'pilot',hash:'h1',scope:'brain',github:null}]);
 migrations[25]!(db);
 expect(db.query('SELECT count(*) AS n FROM token').get()).toEqual({n:2});
 const fresh=new Database(':memory:');migrate(fresh);
 expect(shape(fresh)).toEqual(shape(db));
});
test('user_version 27: live tasks get their origin (rule, the lead\'s or an operator\'s give, else label-legacy); ended ones keep none; applied twice, nothing changes',()=>{
 const db=new Database(':memory:');
 for(let v=0;v<26;v++){migrations[v]!(db);db.run(`PRAGMA user_version=${v+1}`)}
 const task=(number:number,role:string,state:string,created:number,parent:number|null=null)=>db.query<{id:number},any[]>(`INSERT INTO task (repo,kind,number,ref,role,title,state,created_at,parent)
  VALUES ('o/r','issue',?,'main',?,'t',?,?,?) RETURNING id`).get(number,role,state,created,parent)!.id;
 const ev=(type:string,subject:string,data:unknown,ts:number)=>db.run('INSERT INTO event (ts,type,subject,data,public) VALUES (?,?,?,?,0)',[ts,type,subject,JSON.stringify(data)]);
 const ruled=task(1,'review','open',10),led=task(2,'fix','assigned',20),operated=task(3,'docs','waiting',30),labelled=task(4,'fix','open',40),ended=task(5,'fix','done',50);
 const retro=task(6,'retro','open',60),sub=task(7,'fix','open',70,led);
 db.run("INSERT INTO rule_task (repo,number,role,head,task,rule,created_at) VALUES ('o/r',1,'review','h',?,'reviews',10)",[ruled]);
 ev('action.item_give','o/r#2',{repo:'o/r',number:2,role:'fix',by:{token:'morsel',scope:'lead'}},15);
 ev('action.item_give','O/R#3',{repo:'o/r',number:3,role:'docs',by:{token:'ops',scope:'operator'}},25);
 // Refused, or given after the task opened: not what opened it.
 ev('action.item_give','o/r#4',{repo:'o/r',number:4,role:'fix',refused:'triage',by:{token:'morsel',scope:'lead'}},35);
 ev('action.item_give','o/r#4',{repo:'o/r',number:4,role:'fix',by:{token:'morsel',scope:'lead'}},45);
 expect(migrate(db)).toEqual({from:26,to:schemaVersion});
 const origin=(id:number)=>db.query<{origin:string|null},[number]>('SELECT origin FROM task WHERE id=?').get(id)!.origin;
 expect([ruled,led,operated,labelled,ended,retro,sub].map(origin)).toEqual(['rule','lead','operator','label-legacy',null,'rule','rule']);
 migrations[26]!(db);
 expect(origin(labelled)).toBe('label-legacy');
 const fresh=new Database(':memory:');migrate(fresh);
 expect(shape(fresh)).toEqual(shape(db));
});
