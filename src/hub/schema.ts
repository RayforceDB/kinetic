import type {Database} from 'bun:sqlite';

// Versioned hub schema. PRAGMA user_version records how many migrations a
// database has applied; the hub applies the rest at start, each in its own
// transaction. Append migrations, never edit one that has shipped.
//
// Version 1 is the schema as of 1.0. Hubs before 1.0 built it piecemeal with
// CREATE ... IF NOT EXISTS and ALTER TABLE as each module first ran, so every
// statement here is idempotent and missing columns are added: a database
// created by older code at user_version 0 is adopted in place. The modules
// keep their own CREATE IF NOT EXISTS for tests and operator CLIs; a test
// checks they agree with this.

const v1=`
CREATE TABLE IF NOT EXISTS device_pair_requests (
 code TEXT PRIMARY KEY NOT NULL,
 public_key TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)),
 name TEXT);
CREATE INDEX IF NOT EXISTS device_pair_requests_expiry ON device_pair_requests (expires_at);
CREATE TABLE IF NOT EXISTS device_pair_keys (
 public_key TEXT PRIMARY KEY NOT NULL,
 name TEXT, approved_at INTEGER, github_id INTEGER, github_login TEXT);
CREATE INDEX IF NOT EXISTS device_pair_keys_github ON device_pair_keys (github_id);
CREATE TABLE IF NOT EXISTS github_pair_requests (
 code TEXT PRIMARY KEY NOT NULL,
 public_key TEXT NOT NULL UNIQUE,
 name TEXT NOT NULL,
 device_code TEXT NOT NULL,
 expires_at INTEGER NOT NULL,
 interval_ms INTEGER NOT NULL,
 next_poll INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS device_nonce(pin TEXT, nonce TEXT, expiry INTEGER, PRIMARY KEY(pin,nonce));
CREATE INDEX IF NOT EXISTS device_nonce_expiry ON device_nonce(expiry);
CREATE TABLE IF NOT EXISTS node_dispatch (
 position INTEGER PRIMARY KEY,
 id TEXT NOT NULL UNIQUE,
 node_pin TEXT NOT NULL,
 task TEXT NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('queued', 'pending', 'finished')),
 result TEXT,
 CHECK ((state = 'finished') = (result IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS node_dispatch_unfinished ON node_dispatch(node_pin, position) WHERE state <> 'finished';
CREATE TABLE IF NOT EXISTS panel_clock (
 id TEXT PRIMARY KEY REFERENCES node_dispatch(id),
 queued_at INTEGER,
 granted_at INTEGER,
 ended_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS node_refusal (
 id TEXT PRIMARY KEY REFERENCES node_dispatch(id),
 node_pin TEXT NOT NULL,
 digest TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS node_refusal_reason (
 id TEXT PRIMARY KEY REFERENCES node_refusal(id),
 reason TEXT NOT NULL CHECK (reason IN ('declined', 'lost-grant'))
) STRICT;
CREATE TRIGGER IF NOT EXISTS node_refusal_terminal
 BEFORE UPDATE OF state, result ON node_dispatch
 WHEN NEW.state = 'finished' AND EXISTS (SELECT 1 FROM node_refusal WHERE id = NEW.id)
 BEGIN SELECT RAISE(ABORT, 'Dispatch assignment was refused'); END;
CREATE TABLE IF NOT EXISTS node_failure (
 id TEXT PRIMARY KEY REFERENCES node_dispatch(id),
 node_pin TEXT NOT NULL,
 digest TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('not-started', 'exited'))
) STRICT;
CREATE TRIGGER IF NOT EXISTS node_failure_terminal
 BEFORE UPDATE OF state, result ON node_dispatch
 WHEN NEW.state = 'finished' AND EXISTS (SELECT 1 FROM node_failure WHERE id = NEW.id)
 BEGIN SELECT RAISE(ABORT, 'Dispatch assignment already has a failure'); END;
CREATE TABLE IF NOT EXISTS work (
 key INTEGER PRIMARY KEY,
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 base TEXT NOT NULL,
 head TEXT NOT NULL,
 role TEXT NOT NULL CHECK (role IN ('review','code','test')),
 source TEXT NOT NULL,
 author_id INTEGER NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('open','assigned','done','superseded','abandoned')),
 attempts INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL,
 UNIQUE (repo, number, head, role)
) STRICT;
CREATE INDEX IF NOT EXISTS work_open ON work (state, key) WHERE state = 'open';
CREATE TABLE IF NOT EXISTS work_attempt (
 dispatch_id TEXT PRIMARY KEY,
 work_key INTEGER NOT NULL,
 round INTEGER NOT NULL,
 node_pin TEXT NOT NULL,
 account_id INTEGER,
 assigned_at INTEGER NOT NULL,
 outcome TEXT CHECK (outcome IN ('finished','failed','refused','expired')),
 settled_at INTEGER,
 UNIQUE (work_key, round)
) STRICT;
CREATE INDEX IF NOT EXISTS work_attempt_open ON work_attempt (work_key) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS work_attempt_account ON work_attempt (account_id, settled_at);
CREATE TABLE IF NOT EXISTS work_publication (
 work_key INTEGER PRIMARY KEY,
 url TEXT,
 posted_at INTEGER,
 attempts INTEGER NOT NULL DEFAULT 0,
 last_error TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS projects (
 repo_id INTEGER PRIMARY KEY,
 full_name TEXT NOT NULL,
 installation_id INTEGER NOT NULL,
 active INTEGER NOT NULL,
 synced_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS projects_active ON projects (active, full_name);
CREATE TABLE IF NOT EXISTS intake_skips (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 head TEXT NOT NULL,
 reason TEXT NOT NULL,
 at INTEGER NOT NULL,
 PRIMARY KEY (repo, number, head)
) STRICT;
CREATE TABLE IF NOT EXISTS intake_queued (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 head TEXT NOT NULL,
 at INTEGER NOT NULL,
 PRIMARY KEY (repo, number, head)
) STRICT;
CREATE TABLE IF NOT EXISTS panel_poll (
 node_pin TEXT PRIMARY KEY,
 seen INTEGER NOT NULL,
 held INTEGER,
 slot_limit INTEGER,
 available INTEGER
) STRICT;
`;

// Columns that pre-1.0 hubs added with ALTER TABLE after a table first shipped.
const v1Columns:[string,string,string][]=[
 ['device_pair_requests','name','TEXT'],
 ['device_pair_keys','name','TEXT'],['device_pair_keys','approved_at','INTEGER'],
 ['device_pair_keys','github_id','INTEGER'],['device_pair_keys','github_login','TEXT'],
];

export const columns=(db:Database,table:string)=>
 new Set(db.query<{name:string},[string]>('SELECT name FROM pragma_table_info(?)').all(table).map(c=>c.name));

export const migrations:((db:Database)=>void)[]=[
 db=>{
  // Add columns before the statements that index them.
  for(const [table,column,type] of v1Columns)
   if(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)&&!columns(db,table).has(column))
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  db.exec(v1);
 },
];
export const schemaVersion=migrations.length;

export const userVersion=(db:Database)=>db.query<{user_version:number},[]>('PRAGMA user_version').get()!.user_version;
// Whether the database holds any hub table, so a migration changes existing data.
export const hasTables=(db:Database)=>!!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get();

// Applies pending migrations. Throws, changing nothing, when the database was
// written by a newer hub.
export function migrate(db:Database):{from:number,to:number}{
 const from=userVersion(db);
 if(from>schemaVersion)throw Error(`Database schema version ${from} is newer than this hub supports (${schemaVersion}); upgrade kinetic-hub`);
 for(let v=from;v<schemaVersion;v++)db.transaction(()=>{
  // Re-read inside the write lock: another process may have migrated meanwhile.
  if(userVersion(db)!==v)return;
  migrations[v]!(db);
  db.run(`PRAGMA user_version=${v+1}`);
 }).immediate();
 return {from,to:userVersion(db)};
}
