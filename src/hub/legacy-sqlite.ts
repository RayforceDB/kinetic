import type {Database} from 'bun:sqlite';

// Tables as the SQLite hub's modules made them for themselves, before its schema versions took them
// over (device-pair.ts, github-pair.ts and registry.ts until Rayforce). Tests of the SQLite
// migrations and of importing a SQLite hub build databases from before versioning with these.

const columns=(db:Database,table:string)=>new Set(db.query<{name:string},[]>(`SELECT name FROM pragma_table_info('${table}')`).all().map(c=>c.name));

export function legacyPairing(db:Database){
 db.exec(`
  CREATE TABLE IF NOT EXISTS device_pair_requests (
   code TEXT PRIMARY KEY NOT NULL,
   public_key TEXT NOT NULL,
   expires_at INTEGER NOT NULL,
   approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1))
  );
  CREATE INDEX IF NOT EXISTS device_pair_requests_expiry ON device_pair_requests (expires_at);
  CREATE TABLE IF NOT EXISTS device_pair_keys (
   public_key TEXT PRIMARY KEY NOT NULL
  );
 `);
 if(!columns(db,'device_pair_requests').has('name'))db.run('ALTER TABLE device_pair_requests ADD COLUMN name TEXT');
 const keyColumns=columns(db,'device_pair_keys');
 if(!keyColumns.has('name'))db.run('ALTER TABLE device_pair_keys ADD COLUMN name TEXT');
 if(!keyColumns.has('approved_at'))db.run('ALTER TABLE device_pair_keys ADD COLUMN approved_at INTEGER');
}

export function legacyGithubPairing(db:Database){
 db.exec(`
  CREATE TABLE IF NOT EXISTS device_pair_keys (public_key TEXT PRIMARY KEY NOT NULL);
  CREATE TABLE IF NOT EXISTS github_pair_requests (
   code TEXT PRIMARY KEY NOT NULL,
   public_key TEXT NOT NULL UNIQUE,
   name TEXT NOT NULL,
   device_code TEXT NOT NULL,
   expires_at INTEGER NOT NULL,
   interval_ms INTEGER NOT NULL,
   next_poll INTEGER NOT NULL
  ) STRICT;
 `);
 const have=columns(db,'device_pair_keys');
 for(const [column,type] of [['name','TEXT'],['approved_at','INTEGER'],['github_id','INTEGER'],['github_login','TEXT']])
  if(!have.has(column!))db.run(`ALTER TABLE device_pair_keys ADD COLUMN ${column} ${type}`);
 db.run('CREATE INDEX IF NOT EXISTS device_pair_keys_github ON device_pair_keys (github_id)');
}

export function legacyProjects(db:Database){
 db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
   repo_id INTEGER PRIMARY KEY,
   full_name TEXT NOT NULL,
   installation_id INTEGER NOT NULL,
   active INTEGER NOT NULL,
   synced_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS projects_active ON projects (active, full_name);
 `);
 if(!columns(db,'projects').has('paused'))db.run('ALTER TABLE projects ADD COLUMN paused INTEGER NOT NULL DEFAULT 0');
 if(!columns(db,'projects').has('watch_ci'))db.run('ALTER TABLE projects ADD COLUMN watch_ci INTEGER NOT NULL DEFAULT 0');
 if(!columns(db,'projects').has('autofill'))db.run('ALTER TABLE projects ADD COLUMN autofill INTEGER NOT NULL DEFAULT 1');
}
