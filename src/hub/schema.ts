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

// Version 2: steps, checkpoints and leases. A work item is split into ordered
// steps (work_step); each finished step keeps its checkpoint: who did it, in
// which attempt, and its result. An attempt holds a lease (lease_until) and
// remembers the step it is on; it can now end 'yielded', and why it ended is
// kept in reason. work counts failures apart from attempts, so handoffs caused
// by limits or a pause never abandon work. node_release makes a dispatch the
// node yielded, or the hub reclaimed, terminal.
//
// Like version 1 it is idempotent, because the modules apply it too when they
// create their tables (tests and operator CLIs); work rows from before it get a
// single step, and finished ones that step's result.
export const workAttemptDdl=`CREATE TABLE IF NOT EXISTS work_attempt (
 dispatch_id TEXT PRIMARY KEY,
 work_key INTEGER NOT NULL,
 round INTEGER NOT NULL,
 node_pin TEXT NOT NULL,
 account_id INTEGER,
 assigned_at INTEGER NOT NULL,
 outcome TEXT CHECK (outcome IN ('finished','failed','refused','expired','yielded')),
 settled_at INTEGER,
 lease_until INTEGER,
 step INTEGER,
 reason TEXT,
 UNIQUE (work_key, round)
) STRICT;
CREATE INDEX IF NOT EXISTS work_attempt_open ON work_attempt (work_key) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS work_attempt_account ON work_attempt (account_id, settled_at);`;
export const workStepDdl=`CREATE TABLE IF NOT EXISTS work_step (
 work_key INTEGER NOT NULL,
 step INTEGER NOT NULL,
 label TEXT NOT NULL,
 src_start INTEGER NOT NULL,
 src_end INTEGER NOT NULL,
 dispatch_id TEXT,
 account_id INTEGER,
 result TEXT,
 done_at INTEGER,
 PRIMARY KEY (work_key, step),
 CHECK ((done_at IS NULL) = (dispatch_id IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS work_step_account ON work_step (account_id) WHERE done_at IS NOT NULL;`;
export const releaseDdl=`CREATE TABLE IF NOT EXISTS node_release (
 id TEXT PRIMARY KEY REFERENCES node_dispatch(id),
 node_pin TEXT NOT NULL,
 released_by TEXT NOT NULL CHECK (released_by IN ('node','hub')),
 reason TEXT NOT NULL,
 at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS node_release_terminal
 BEFORE UPDATE OF state, result ON node_dispatch
 WHEN NEW.state = 'finished' AND EXISTS (SELECT 1 FROM node_release WHERE id = NEW.id)
 BEGIN SELECT RAISE(ABORT, 'Dispatch assignment was released'); END;`;
const v2Columns:[string,string,string][]=[
 ['work','failures','INTEGER NOT NULL DEFAULT 0'],['work','steps','INTEGER NOT NULL DEFAULT 1'],['work','opened_at','INTEGER'],
];
// A lease granted to attempts open when the hub starts, so a restart or upgrade
// never reclaims work whose nodes kept running meanwhile.
export const startLeaseMs=120_000;

export function stepsSchema(db:Database,now=Date.now()){
 const table=(name:string)=>db.query<{sql:string},[string]>("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name);
 // Its trigger is on node_dispatch; initDispatch adds it when that comes later.
 if(table('node_dispatch'))db.exec(releaseDdl);
 const hasWork=!!table('work');
 if(hasWork)for(const [t,column,type] of v2Columns)if(!columns(db,t).has(column))db.run(`ALTER TABLE ${t} ADD COLUMN ${column} ${type}`);
 const attempt=table('work_attempt');
 if(attempt&&!attempt.sql.includes("'yielded'")){
  // A CHECK cannot be altered: rebuild under the same name and copy the rows.
  db.run('ALTER TABLE work_attempt RENAME TO work_attempt_v1');
  db.run('DROP INDEX IF EXISTS work_attempt_open');db.run('DROP INDEX IF EXISTS work_attempt_account');
  db.exec(workAttemptDdl);
  db.run(`INSERT INTO work_attempt (dispatch_id,work_key,round,node_pin,account_id,assigned_at,outcome,settled_at,lease_until)
   SELECT dispatch_id,work_key,round,node_pin,account_id,assigned_at,outcome,settled_at,CASE WHEN outcome IS NULL THEN ? END FROM work_attempt_v1`,[now+startLeaseMs]);
  db.run('DROP TABLE work_attempt_v1');
 }else if(!attempt&&hasWork)db.exec(workAttemptDdl);
 const fresh=!table('work_step');
 db.exec(workStepDdl);
 if(!fresh||!hasWork)return;
 // Work from before steps: one step over the whole patch.
 const rows=db.query<{key:number,source:string,state:string},[]>('SELECT key,source,state FROM work').all();
 const dispatch=!!table('node_dispatch');
 for(const w of rows){
  const done=w.state==='done'&&dispatch?db.query<{dispatch_id:string,account_id:number|null,settled_at:number|null,output:string|null},[number]>(`
   SELECT a.dispatch_id,a.account_id,a.settled_at,json_extract(d.result,'$.output') AS output FROM work_attempt a
   LEFT JOIN node_dispatch d ON d.id=a.dispatch_id WHERE a.work_key=? AND a.outcome='finished' LIMIT 1`).get(w.key):null;
  db.run('INSERT INTO work_step (work_key,step,label,src_start,src_end,dispatch_id,account_id,result,done_at) VALUES (?,0,?,0,?,?,?,?,?)',
   [w.key,'whole patch',w.source.length,done?.dispatch_id??null,done?.account_id??null,done?.output??null,done?(done.settled_at??now):null]);
 }
}

// Version 3: the event-driven hub (ARCHITECTURE.md). One ordered event log;
// tasks, attempts, roles, nodes, rooms and tokens are materialised beside it in
// the same transactions. The polling channel's tables (node_dispatch and its
// refusals, failures and releases, panel_poll and panel_clock, device_nonce),
// steps and intake markers are dropped. Work that had ended is carried over as
// tasks with their attempts, so the public record of who did what survives;
// work still open or assigned ends as superseded, and the start-up
// reconciliation with GitHub opens fresh tasks for whatever is still labelled.
export const v3=`
CREATE TABLE IF NOT EXISTS event (
 seq INTEGER PRIMARY KEY,
 ts INTEGER NOT NULL,
 type TEXT NOT NULL,
 subject TEXT NOT NULL,
 data TEXT NOT NULL,
 public INTEGER NOT NULL CHECK (public IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS event_subject ON event (subject, seq);
CREATE TABLE IF NOT EXISTS role (
 name TEXT PRIMARY KEY,
 prompt TEXT NOT NULL,
 version INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS task (
 id INTEGER PRIMARY KEY,
 repo TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('pr','issue')),
 number INTEGER NOT NULL,
 ref TEXT NOT NULL,
 base TEXT,
 target TEXT,
 role TEXT NOT NULL,
 title TEXT NOT NULL,
 body TEXT,
 author_id INTEGER,
 state TEXT NOT NULL CHECK (state IN ('open','assigned','waiting','done','superseded','abandoned','cancelled')),
 priority INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0,
 patch TEXT NOT NULL DEFAULT '',
 output TEXT,
 comment_url TEXT,
 pull_url TEXT,
 published_at INTEGER,
 publish_tries INTEGER NOT NULL DEFAULT 0,
 publish_error TEXT,
 created_at INTEGER NOT NULL,
 ended_at INTEGER,
 compacted INTEGER NOT NULL DEFAULT 0,
 parent INTEGER REFERENCES task(id),
 depth INTEGER NOT NULL DEFAULT 0,
 prompt TEXT,
 budget_tokens INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS task_parent ON task (parent) WHERE parent IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS task_live ON task (lower(repo), number, role) WHERE state IN ('open','assigned','waiting') AND parent IS NULL;
CREATE INDEX IF NOT EXISTS task_open ON task (priority DESC, id) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS task_ended ON task (ended_at) WHERE compacted = 0 AND ended_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS attempt (
 task INTEGER NOT NULL REFERENCES task(id),
 n INTEGER NOT NULL,
 node TEXT NOT NULL,
 account INTEGER,
 login TEXT,
 assigned_at INTEGER NOT NULL,
 ended_at INTEGER,
 outcome TEXT CHECK (outcome IN ('done','yield','lost','failed','cancelled','handoff')),
 reason TEXT,
 entries INTEGER NOT NULL DEFAULT 0,
 checkpoint INTEGER NOT NULL DEFAULT -1,
 token TEXT UNIQUE,
 input_tokens INTEGER NOT NULL DEFAULT 0,
 output_tokens INTEGER NOT NULL DEFAULT 0,
 cost_usd REAL NOT NULL DEFAULT 0,
 PRIMARY KEY (task, n)
) STRICT;
CREATE INDEX IF NOT EXISTS attempt_live ON attempt (node) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS attempt_account ON attempt (account, assigned_at);
CREATE TABLE IF NOT EXISTS journal (
 task INTEGER NOT NULL,
 attempt INTEGER NOT NULL,
 n INTEGER NOT NULL,
 seq INTEGER NOT NULL,
 PRIMARY KEY (task, attempt, n)
) STRICT;
CREATE TABLE IF NOT EXISTS node (
 pin TEXT PRIMARY KEY,
 account INTEGER,
 login TEXT,
 agents INTEGER NOT NULL DEFAULT 0,
 projects TEXT NOT NULL DEFAULT '"all"',
 online INTEGER NOT NULL DEFAULT 0,
 seen_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS room (
 name TEXT PRIMARY KEY,
 public INTEGER NOT NULL CHECK (public IN (0, 1)),
 task INTEGER,
 created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS token (
 name TEXT PRIMARY KEY,
 hash TEXT NOT NULL UNIQUE,
 created_at INTEGER NOT NULL,
 revoked_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS mute (
 who TEXT PRIMARY KEY,
 at INTEGER NOT NULL
) STRICT;
`;
const dropped=['panel_clock','node_refusal_reason','node_refusal','node_failure','node_release','node_dispatch','panel_poll','device_nonce',
 'work_step','work_attempt','work_publication','work','intake_skips','intake_queued'];

// The default review role as hubs before version 14 had it: replaced by the one asking for a verdict line.
const reviewV1=`You are reviewing a pull request for its maintainers. Read the change and the code around it, build and run the tests if the project has them, and check what the change claims to do.

Post one clear, actionable review as your final answer, in Markdown:
- Start with a one-line verdict: looks good, needs changes, or cannot tell.
- List concrete problems, most important first, each with the file and line, why it is wrong and how to fix it.
- Mention tests that are missing or that you ran, and their result.
- Leave out praise, style nits a formatter would catch, and anything you are not sure of.

Do not change files: a review has no patch.`;
// The default fix role before version 16.
const fixV1=`You are fixing a GitHub issue for its maintainers. Understand the issue, find its cause, and implement the fix in the working tree.

- Keep the change minimal and in the project's existing style; do not refactor unrelated code.
- Add or update a test that shows the fix when the project has tests, and run the test suite if one exists.
- If the issue is unclear or cannot be fixed safely, change nothing and explain why.

Your final answer is posted on the issue: say what was wrong, what you changed and how you verified it. Your workspace changes become a pull request.`;
export const defaultRoles:Record<string,string>={
 review:`You are reviewing a pull request for its maintainers. Read the change and the code around it, build and run the tests if the project has them, and check what the change claims to do.

Post one clear, actionable review as your final answer, in Markdown:
- Start with a one-line verdict: looks good, needs changes, or cannot tell.
- List concrete problems, most important first, each with the file and line, why it is wrong and how to fix it.
- Mention tests that are missing or that you ran, and their result.
- Leave out praise, style nits a formatter would catch, and anything you are not sure of.

End with one line that is exactly VERDICT: approve (it can be merged as it is), VERDICT: changes (it needs changes first) or VERDICT: comment (you cannot tell). The hub reads it to show where the pull request stands.

Do not change files: a review has no patch.`,
 fix:`You are fixing a GitHub issue or correcting a pull request for its maintainers. Understand the requested change, find its cause, and implement the fix in the working tree.

- Keep the change minimal and in the project's existing style; do not refactor unrelated code.
- Add or update a test that shows the fix when the project has tests, and run the test suite if one exists.
- If the request is unclear or cannot be fixed safely, change nothing and explain why.

Report what was wrong, what you changed and how you verified it. Your final answer stays in the private task room, not in a GitHub comment.

Leave your changes in the working tree for the hub. Do not push or open a pull request yourself.
- For an issue, the hub may open a pull request with your patch.
- For a pull request, the hub never opens another one. It may append one commit to the existing branch only if Kinetic opened the pull request from this repository, it is still open and its head has not moved. Otherwise the patch stays with the task.`,
};

function eventsSchema(db:Database,now=Date.now()){
 const table=(name:string)=>!!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
 db.exec(v3);
 const emit=(type:string,subject:string,data:unknown,pub:boolean)=>db.run('INSERT INTO event (ts,type,subject,data,public) VALUES (?,?,?,?,?)',[now,type,subject,JSON.stringify(data),pub?1:0]);
 let carried=0;
 if(table('work')&&table('work_attempt')){
  const login=(id:string)=>`(SELECT github_login FROM device_pair_keys k WHERE k.github_id=${id} ORDER BY approved_at DESC LIMIT 1)`;
  const hasLogins=table('device_pair_keys')&&columns(db,'device_pair_keys').has('github_login');
  const pub=table('work_publication');
  carried=db.run(`INSERT INTO task (id,repo,kind,number,ref,base,role,title,author_id,state,failures,attempts,output,comment_url,published_at,created_at,ended_at)
   SELECT w.key,w.repo,'pr',w.number,w.head,w.base,w.role,w.repo||'#'||w.number,w.author_id,
    CASE WHEN w.state IN ('open','assigned') THEN 'superseded' ELSE w.state END,
    ${columns(db,'work').has('failures')?'w.failures':'0'},w.attempts,NULL,
    ${pub?'(SELECT url FROM work_publication p WHERE p.work_key=w.key)':'NULL'},${pub?'(SELECT posted_at FROM work_publication p WHERE p.work_key=w.key)':'NULL'},
    w.created_at,? FROM work w`,[now]).changes;
  const steps=table('work_step');
  db.run(`INSERT INTO attempt (task,n,node,account,login,assigned_at,ended_at,outcome,reason,entries)
   SELECT a.work_key,a.round,a.node_pin,a.account_id,${hasLogins?login('a.account_id'):'NULL'},a.assigned_at,coalesce(a.settled_at,?),
    CASE a.outcome WHEN 'finished' THEN 'done' WHEN 'failed' THEN 'failed' WHEN 'yielded' THEN 'yield' WHEN 'refused' THEN 'yield' ELSE 'lost' END,
    ${columns(db,'work_attempt').has('reason')?'a.reason':'NULL'},
    ${steps?"(SELECT COUNT(*) FROM work_step s WHERE s.dispatch_id=a.dispatch_id AND s.done_at IS NOT NULL)":"0"}
   FROM work_attempt a WHERE a.work_key IN (SELECT id FROM task)`,[now]);
 }
 for(const t of dropped)db.run(`DROP TABLE IF EXISTS ${t}`);
 emit('hub.migrated','3',{tasks:carried},false);
 db.run("INSERT INTO room (name,public,created_at) VALUES ('#lobby',1,?) ON CONFLICT DO NOTHING",[now]);
 emit('room.created','#lobby',{public:true},true);
 if(table('projects'))for(const p of db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1 ORDER BY full_name').all()){
  db.run('INSERT INTO room (name,public,created_at) VALUES (?,1,?) ON CONFLICT DO NOTHING',['#'+p.full_name,now]);
  emit('room.created','#'+p.full_name,{public:true},true);
 }
 for(const [name,prompt] of Object.entries(defaultRoles)){
  db.run('INSERT INTO role (name,prompt,version,updated_at) VALUES (?,?,1,?) ON CONFLICT DO NOTHING',[name,prompt,now]);
  emit('role.defined',name,{prompt,version:1},false);
 }
}

export const webSessionDdl=`
CREATE TABLE IF NOT EXISTS web_login (
 state TEXT PRIMARY KEY,
 verifier TEXT NOT NULL,
 return_to TEXT NOT NULL,
 expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS web_session (
 id TEXT PRIMARY KEY,
 account INTEGER NOT NULL,
 login TEXT NOT NULL,
 csrf TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS web_session_expiry ON web_session (expires_at);
`;

// Version 7: the brain sees all work. A role may belong to one project (role.project, '' for the
// whole hub), so names are unique per (name, project) and the table is rebuilt with that key. item
// keeps what GitHub's webhooks last said about each issue and pull request of a project, whether
// labelled or not, with its checks at the latest head (checks, JSON); pending_priority a priority to apply when the task for (repo, number, role) opens;
// a task whose pull request Kinetic opened keeps how it ended on GitHub (merged_at, closed_at), its
// latest review (review_state) and its checks at the latest head (checks, JSON).
export const rulesDdl=`
CREATE TABLE IF NOT EXISTS rule (
 name TEXT NOT NULL,
 project TEXT NOT NULL DEFAULT '',
 spec TEXT NOT NULL,
 version INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY (name, project)
) STRICT;
CREATE TABLE IF NOT EXISTS rule_task (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 role TEXT NOT NULL,
 head TEXT NOT NULL,
 task INTEGER NOT NULL,
 rule TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY (repo, number, role, head)
) STRICT;
`;
export const itemDdl=`
CREATE TABLE IF NOT EXISTS item (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('pr','issue')),
 title TEXT NOT NULL,
 author TEXT,
 labels TEXT NOT NULL DEFAULT '[]',
 state TEXT NOT NULL,
 merged INTEGER NOT NULL DEFAULT 0,
 draft INTEGER NOT NULL DEFAULT 0,
 url TEXT NOT NULL,
 head TEXT,
 checks TEXT,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY (repo, number)
) STRICT;
CREATE INDEX IF NOT EXISTS item_head ON item (head) WHERE head IS NOT NULL;
CREATE TABLE IF NOT EXISTS pending_priority (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 role TEXT NOT NULL,
 priority INTEGER NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY (repo, number, role)
) STRICT;
`;
function brainSchema(db:Database){
 const sql=db.query<{sql:string},[]>("SELECT sql FROM sqlite_schema WHERE type='table' AND name='role'").get()?.sql??'';
 if(!/\bproject\b/.test(sql)){
  db.run(`CREATE TABLE role_v7 (
   name TEXT NOT NULL,
   project TEXT NOT NULL DEFAULT '',
   prompt TEXT NOT NULL,
   version INTEGER NOT NULL,
   updated_at INTEGER NOT NULL,
   PRIMARY KEY (name, project)
  ) STRICT`);
  db.run("INSERT INTO role_v7 (name,project,prompt,version,updated_at) SELECT name,'',prompt,version,updated_at FROM role");
  db.run('DROP TABLE role');
  db.run('ALTER TABLE role_v7 RENAME TO role');
 }
 for(const [column,type] of [['merged_at','INTEGER'],['closed_at','INTEGER'],['review_state','TEXT'],['checks','TEXT']])
  if(!columns(db,'task').has(column))db.run(`ALTER TABLE task ADD COLUMN ${column} ${type}`);
 db.exec(itemDdl);
}

export const migrations:((db:Database)=>void)[]=[
 db=>{
  // Add columns before the statements that index them.
  for(const [table,column,type] of v1Columns)
   if(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)&&!columns(db,table).has(column))
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  db.exec(v1);
 },
 db=>stepsSchema(db),
 db=>eventsSchema(db),
 // Which coding agent (claude, codex, gemini, opencode, ...) a node ran an attempt with, when it says.
 db=>{if(!columns(db,'attempt').has('agent'))db.run('ALTER TABLE attempt ADD COLUMN agent TEXT')},
 // Version 5: signing in to the board with GitHub. web_login holds a sign-in in flight (its
 // state, PKCE verifier and where to return) for ten minutes; web_session a signed-in browser,
 // by the SHA-256 of the session id in its cookie, with its CSRF token. No GitHub token is kept.
 db=>db.exec(webSessionDdl),
 // Version 6: a token's scope, 'operator' or 'brain' (a teneral or other coordinating agent). Since
 // version 7 both may do everything; the scope only labels who acted in the audit trail.
 db=>{if(!columns(db,'token').has('scope'))db.run("ALTER TABLE token ADD COLUMN scope TEXT NOT NULL DEFAULT 'operator' CHECK (scope IN ('operator','brain'))")},
 db=>brainSchema(db),
 // Version 8: how far each signed-in person has read each room (the board's unread marks), by
 // GitHub account id: the seq of the last room.message they saw there.
 db=>db.exec(`CREATE TABLE IF NOT EXISTS room_read (
  account INTEGER NOT NULL,
  room TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (account, room)
 ) STRICT`),
 // Version 9: what a node says about itself for the board's Nodes view (detail: name, version,
 // limit, paused, reason, agents, as JSON), when its socket connected, and an operator's hold (it
 // takes no new work while held).
 db=>{
  for(const [column,type] of [['detail',"TEXT NOT NULL DEFAULT '{}'"],['connected_at','INTEGER'],['hold','INTEGER NOT NULL DEFAULT 0']])
   if(!columns(db,'node').has(column))db.run(`ALTER TABLE node ADD COLUMN ${column} ${type}`);
 },
 // Version 10: what the coordinator asks of one task past its role (task.instructions, private, at
 // most 16 KiB), and instructions item_give asked for before the webhook opened the task, kept per
 // (repo, number, role) like pending_priority.
 db=>{
  if(!columns(db,'task').has('instructions'))db.run('ALTER TABLE task ADD COLUMN instructions TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS pending_instructions (
   repo TEXT NOT NULL,
   number INTEGER NOT NULL,
   role TEXT NOT NULL,
   instructions TEXT NOT NULL,
   created_at INTEGER NOT NULL,
   PRIMARY KEY (repo, number, role)
  ) STRICT`);
 },
 // Version 11: the models an attempt's agent ran on, as its node reports them (task.usage models):
 // JSON {model: tokens}, null until the node says.
 db=>{if(!columns(db,'attempt').has('models'))db.run('ALTER TABLE attempt ADD COLUMN models TEXT')},
 // Version 12: what a task needs on a node (requires: a JSON list of REQUIREMENTS, null for none
 // asked), a role's default for its tasks, and requires item_give asked for before the webhook
 // opened the task, kept per (repo, number, role) like pending_priority.
 db=>{
  if(!columns(db,'task').has('requires'))db.run('ALTER TABLE task ADD COLUMN requires TEXT');
  if(!columns(db,'role').has('requires'))db.run('ALTER TABLE role ADD COLUMN requires TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS pending_requires (
   repo TEXT NOT NULL,
   number INTEGER NOT NULL,
   role TEXT NOT NULL,
   requires TEXT NOT NULL,
   created_at INTEGER NOT NULL,
   PRIMARY KEY (repo, number, role)
  ) STRICT`);
 },
 // Version 13: pipeline rules (rules.ts): what to open when something happens to an item, per project
 // or hub-wide; rule_task, every task a rule opened, keyed so the same (item, role, head) never opens
 // twice; and a task's stale_at, when the pull request it was done for moved past its head.
 db=>{
  db.exec(rulesDdl);
  if(!columns(db,'task').has('stale_at'))db.run('ALTER TABLE task ADD COLUMN stale_at INTEGER');
 },
 // Version 14: when a pull request's known head was current on GitHub (item.head_at, its updated_at in
 // ms), so an older head never replaces a newer one; a finished task's verdict (task.verdict: approve,
 // changes or comment, from its final message's VERDICT line); the last status told for each pull request
 // (pr_state, prs.ts), so pr.status is emitted when it changes; and the default review role asks for the
 // verdict line, unless an operator changed it.
 db=>{
  if(!columns(db,'item').has('head_at'))db.run('ALTER TABLE item ADD COLUMN head_at INTEGER');
  if(!columns(db,'task').has('verdict'))db.run('ALTER TABLE task ADD COLUMN verdict TEXT');
  db.exec(prStateDdl);
  const r=db.query<{prompt:string,version:number},[]>("SELECT prompt,version FROM role WHERE name='review' AND project=''").get();
  if(r&&r.prompt===reviewV1){
   const now=Date.now();
   db.run("UPDATE role SET prompt=?,version=?,updated_at=? WHERE name='review' AND project=''",[defaultRoles.review!,r.version+1,now]);
   db.run('INSERT INTO event (ts,type,subject,data,public) VALUES (?,?,?,?,?)',[now,'role.defined','review',JSON.stringify({prompt:defaultRoles.review,version:r.version+1}),0]);
  }
 },
 // Version 15: a node that came back under a new key on the same machine (its owner reinstalled):
 // the old pin's replaced_by is the new one (and when); and a node its owner or an operator forgot
 // (forgotten_at). Both are hidden from the Nodes view; their attempts and credit stay.
 db=>{
  for(const [column,type] of [['replaced_by','TEXT'],['replaced_at','INTEGER'],['forgotten_at','INTEGER']])
   if(!columns(db,'node').has(column))db.run(`ALTER TABLE node ADD COLUMN ${column} ${type}`);
 },
 // Version 16: a pull request's task publishes its patch as a correction, one commit appended to the
 // Kinetic branch of that pull request (publish.ts, correct), never as another pull request. The commit
 // written for it (correction_sha, kept before the branch moves so a retry reuses it), what became of it
 // (correction: pending, pushed or skipped) and when it reached the branch (corrected_at).
 db=>{
  for(const [column,type] of [['correction_sha','TEXT'],['correction','TEXT'],['corrected_at','INTEGER']])
   if(!columns(db,'task').has(column))db.run(`ALTER TABLE task ADD COLUMN ${column} ${type}`);
  // Upgrade only the inherited prompt, leaving project overrides and operator edits alone.
  const r=db.query<{prompt:string,version:number,requires:string|null},[]>("SELECT prompt,version,requires FROM role WHERE name='fix' AND project=''").get();
  if(r?.prompt===fixV1){
   const now=Date.now(),version=r.version+1,prompt=defaultRoles.fix!;
   db.run("UPDATE role SET prompt=?,version=?,updated_at=? WHERE name='fix' AND project=''",[prompt,version,now]);
   const data={prompt,version,...r.requires?{requires:JSON.parse(r.requires)}:{}};
   db.run('INSERT INTO event (ts,type,subject,data,public) VALUES (?,?,?,?,?)',[now,'role.defined','fix',JSON.stringify(data),0]);
  }
 },
 // Version 17: the brain token that placed a hold. NULL protects legacy and operator holds.
 db=>{if(!columns(db,'node').has('hold_brain'))db.run('ALTER TABLE node ADD COLUMN hold_brain TEXT')},
 // Version 18: how much of its issue a task's pull request does (task.scope, scope.ts: fix, docs, tests,
 // docs-tests or part), written with pull_url when the pull request is opened, so it outlives the patch
 // it was read from. Null for pull requests opened before it: those said "Fixes #N".
 db=>{if(!columns(db,'task').has('scope'))db.run('ALTER TABLE task ADD COLUMN scope TEXT')},
 // Version 19: whether a finished task's result changed files (task.changed, 1 when its patch was not
 // empty), kept when retention.ts compacts the patch away, so a change stays a change (prs.ts). A result
 // finished before: its patch, or (patch compacted) a pull request or correction receipt, but only when
 // that publication was of the current result: published once it ended, with no attempt done since. A
 // task reopened after publishing keeps its pull_url, so an empty later attempt is no change.
 db=>{
  if(!columns(db,'task').has('changed'))db.run('ALTER TABLE task ADD COLUMN changed INTEGER NOT NULL DEFAULT 0');
  db.run(`UPDATE task SET changed=1 WHERE state='done' AND (trim(patch,' '||char(9,10,11,12,13))<>''
   OR (compacted=1 AND pull_url IS NOT NULL AND published_at IS NOT NULL AND ended_at IS NOT NULL AND ended_at<=published_at
    AND NOT EXISTS (SELECT 1 FROM attempt a WHERE a.task=task.id AND a.outcome='done' AND a.ended_at>task.published_at))
   OR (compacted=1 AND correction='pushed' AND ended_at<=corrected_at
    AND NOT EXISTS (SELECT 1 FROM attempt a WHERE a.task=task.id AND a.outcome='done' AND a.ended_at>task.corrected_at)))`);
 },
 // Version 20 (#84): the model tier and effort a role's tasks run with at least (role.model, role.effort:
 // shared/bus.ts TIERS and EFFORTS, null for none); a subtask's own, asked for by task_spawn to raise
 // its role's (task.model, task.effort); and what an attempt ran with, as its node reports it
 // (attempt.tier, attempt.effort, attempt.effort_unsupported: an effort asked for that its CLI has no
 // option for). Existing roles and tasks keep none, so they run as before.
 db=>{
  for(const [t,column] of [['role','model'],['role','effort'],['task','model'],['task','effort'],['attempt','tier'],['attempt','effort'],['attempt','effort_unsupported']] as const)
   if(!columns(db,t).has(column))db.run(`ALTER TABLE ${t} ADD COLUMN ${column} TEXT`);
 },
 // Version 21 (1.2.0, drafts.ts): work on an issue is iterated inside Kinetic as a draft before GitHub
 // sees it. draft: one line of work per issue (at most one not closed), its base commit, whether and
 // where it was published, the rounds people granted past the budget and the open question about it;
 // draft_revision: each writer result that became a revision, with its whole patch against the base and
// the files it changes (kept when retention compacts the patch).
 // A task on an issue keeps the draft it works on (task.draft) and the revision it starts from or
 // reviews (task.draft_rev); task.why is why it was given (a lead's item_give, a rule's trigger), and
 // pending_why keeps an item_give's why until the webhook opens the task. Rules on
 // pull_request.kinetic now fire on draft.revised: reviews run on the draft, not on GitHub.
 db=>{
  db.exec(draftDdl);
  for(const [column,type] of [['draft','INTEGER'],['draft_rev','INTEGER'],['why','TEXT']])
   if(!columns(db,'task').has(column))db.run(`ALTER TABLE task ADD COLUMN ${column} ${type}`);
  const now=Date.now();
  for(const r of db.query<{name:string,project:string,spec:string,version:number},[]>("SELECT name,project,spec,version FROM rule WHERE spec LIKE '%pull_request.kinetic%'").all()){
   const spec=JSON.parse(r.spec);
   if(!Array.isArray(spec.on)||!spec.on.includes('pull_request.kinetic'))continue;
   spec.on=[...new Set(spec.on.map((t:string)=>t==='pull_request.kinetic'?'draft.revised':t))];
   db.run('UPDATE rule SET spec=?,version=?,updated_at=? WHERE name=? AND project=?',[JSON.stringify(spec),r.version+1,now,r.name,r.project]);
   db.run('INSERT INTO event (ts,type,subject,data,public) VALUES (?,?,?,?,?)',[now,'rule.defined',r.name,
    JSON.stringify({...r.project?{project:r.project}:{},...spec,version:r.version+1,by:{migration:21}}),0]);
  }
 },
 // Version 22: rooms and attention (1.2.0, design/room-first.md F). room.settled_at: when a task's or an item's
 // room settled (null while it is active; settle.ts keeps it, from the events that change it, and
 // works it out for every room when the hub starts). need_dismissed: the "Needs you" entries a person
 // took off their list (by the message's seq). task_item: a task's item, to find the tasks of a room.
 // Idempotent, so it can move to another number when packages land in another order.
 db=>{
  if(!columns(db,'room').has('settled_at'))db.run('ALTER TABLE room ADD COLUMN settled_at INTEGER');
  db.exec(`CREATE TABLE IF NOT EXISTS need_dismissed (
 account INTEGER NOT NULL,
 seq INTEGER NOT NULL,
 at INTEGER NOT NULL,
 PRIMARY KEY (account, seq)
) STRICT;
CREATE INDEX IF NOT EXISTS task_item ON task (lower(repo), number);`);
 },
 // Version 23: projects on and off (1.3.0, HUB.md, Projects on and off). projects.paused: the operators'
 // switch; every project a hub had before stays active. Idempotent, like 22.
 db=>{
  if(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'").get()&&!columns(db,'projects').has('paused'))db.run('ALTER TABLE projects ADD COLUMN paused INTEGER NOT NULL DEFAULT 0');
 },
 // Version 24: findings and retrospectives (1.3.0, HUB.md, Findings; Retrospective). Idempotent, like 22.
 db=>db.exec(learnDdl),
 // Version 25: rounds from GitHub (1.3.0, pull-rounds.ts; HUB.md, Reviews and checks on a draft's pull
 // request). draft_round: a fix round given people's review threads or a red pipeline's failed jobs as
 // its findings, the revision it made and what the hub replied; draft.ci: where the draft's pull request's
 // checks stand ({head, state: failing|fixing|verified|fix-failed, ...}); projects.watch_ci: the operators'
 // switch for watching the default branch's checks (off). Idempotent, like 22, so it can move to another
 // number when packages land in another order.
 db=>{
  db.exec(draftRoundDdl);
  if(!columns(db,'draft').has('ci'))db.run('ALTER TABLE draft ADD COLUMN ci TEXT');
  if(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'").get()&&!columns(db,'projects').has('watch_ci'))db.run('ALTER TABLE projects ADD COLUMN watch_ci INTEGER NOT NULL DEFAULT 0');
 },
 // Version 26: a lead token's GitHub login (HUB.md, The lead's avatar; tokens.ts). token.github: the
 // login only, never a URL or an image; null for every token a hub had before. Idempotent, like 22.
 db=>{
  if(!columns(db,'token').has('github'))db.run('ALTER TABLE token ADD COLUMN github TEXT');
 },
 // Version 27: work without labels (1.5.0, HUB.md, Giving work to agents). task.origin: who opened a task:
 // lead, operator or maintainer (item_give, the board), rule (a pipeline rule, a draft round, a retro),
 // or label-legacy (a kinetic label before 1.5.0; labels open and cancel nothing any more). task.context:
 // the referenced work the lead attached (JSON, context.ts); task.scope_given: partial or fix, said with
 // item_give. Live tasks get their origin from what opened them; finished ones keep null. Idempotent, like 22.
 db=>{
  if(!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task'").get())return;
  for(const c of ['origin','context','scope_given'])if(!columns(db,'task').has(c))db.run(`ALTER TABLE task ADD COLUMN ${c} TEXT`);
  const live="state IN ('open','assigned','waiting') AND origin IS NULL";
  if(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='rule_task'").get())
   db.run(`UPDATE task SET origin='rule' WHERE ${live} AND id IN (SELECT task FROM rule_task)`);
  db.run(`UPDATE task SET origin='rule' WHERE ${live} AND role='retro'`);
  db.run(`UPDATE task SET origin='rule' WHERE ${live} AND parent IS NOT NULL`);
  if(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='event'").get()){
   // A live task an item_give asked for: the last give of its item and role before it opened.
   const gives=db.query<{scope:string|null},[string,string,number]>(`SELECT json_extract(data,'$.by.scope') AS scope FROM event WHERE type='action.item_give'
    AND subject=? COLLATE NOCASE AND json_extract(data,'$.role')=? AND ts<=? AND json_extract(data,'$.refused') IS NULL AND json_extract(data,'$.already') IS NULL ORDER BY seq DESC LIMIT 1`);
   for(const t of db.query<{id:number,repo:string,number:number,role:string,created_at:number},[]>(`SELECT id,repo,number,role,created_at FROM task WHERE ${live}`).all()){
    const g=gives.get(`${t.repo}#${t.number}`,t.role,t.created_at);
    if(g)db.run('UPDATE task SET origin=? WHERE id=?',[g.scope==='operator'?'operator':'lead',t.id]);
   }
  }
  db.run(`UPDATE task SET origin='label-legacy' WHERE ${live}`);
 },
 // Version 28: holds on merges (HUB.md, Holding a merge; prs.ts). pr_hold: a pull request the lead, an
 // operator or a maintainer held on the hub, who (a login or a token's name, and as what) and why; its row
 // goes when it is released. Nothing of it is written to GitHub. Idempotent, like 22.
 db=>db.exec(prHoldDdl),
 // Version 29: auto-fill (1.6.0, HUB.md, Auto-fill; autofill.ts). projects.autofill: whether the hub fills free
 // agents from the project's backlog by itself (on); tasks it opens have origin hub. Idempotent, like 22.
 db=>{if(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'").get()&&!columns(db,'projects').has('autofill'))db.run('ALTER TABLE projects ADD COLUMN autofill INTEGER NOT NULL DEFAULT 1')},
 // Version 30: the built-in pipeline (1.7.0, HUB.md, The pipeline; pipeline.ts, settings.ts). rule.builtin: the
 // Kinetic release whose rule catalog (rules/*.json) wrote a hub-wide rule, NULL for one people defined (an
 // operator's override of a built-in name too). project_setting: a project's pipeline settings (autopublish,
 // automerge, review_delivery, lead_merges_people_prs) and rules turned on or off ('rule:NAME'); repo '' is
 // the hub. review_post: the review of a person's pull request the hub posted on GitHub, one per head.
 // Idempotent, like 22.
 db=>{
  db.exec(rulesDdl);
  if(!columns(db,'rule').has('builtin'))db.run('ALTER TABLE rule ADD COLUMN builtin TEXT');
  db.exec(pipelineDdl);
 },
 // Version 31: the lead's turn (1.8.0, HUB.md, The lead's turn; turns.ts). backlog_turn: one row per backlog
 // entry (item and next role): since when it waits for the lead, when and how often the lead was asked, and what
 // the lead decided (defer until something, or skip) and why. Idempotent, like 22.
 db=>db.exec(backlogTurnDdl),
 // Version 32: a draft's base moves (1.9.0, HUB.md, Drafts). draft_revision.base_ref: the commit the revision's patch
 // is against (draft.base_ref is the current revision's); refresh: it only brought the draft up to its base, so it is
 // no writer round. draft.refresh_task: the task writing such a revision now. Before, every revision was against the
 // commit the draft began at. Idempotent, like 22.
 db=>{
  const had=columns(db,'draft_revision').has('refresh');
  if(!columns(db,'draft_revision').has('base_ref'))db.run('ALTER TABLE draft_revision ADD COLUMN base_ref TEXT');
  if(!had)db.run('ALTER TABLE draft_revision ADD COLUMN refresh INTEGER NOT NULL DEFAULT 0');
  if(!columns(db,'draft').has('refresh_task'))db.run('ALTER TABLE draft ADD COLUMN refresh_task INTEGER');
  db.run('UPDATE draft_revision SET base_ref=(SELECT d.base_ref FROM draft d WHERE d.id=draft_revision.draft) WHERE base_ref IS NULL');
  // Rounds the rule draft-conflict gave before count no more either: task.why says which they were.
  if(!had)db.run("UPDATE draft_revision SET refresh=1 WHERE n>1 AND EXISTS (SELECT 1 FROM task t WHERE t.id=draft_revision.task AND t.why LIKE 'rule draft-conflict on draft.conflict%')");
 },
];
export const backlogTurnDdl=`
CREATE TABLE IF NOT EXISTS backlog_turn (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 role TEXT NOT NULL,
 waiting_since INTEGER NOT NULL,
 first_asked_at INTEGER,
 asked_at INTEGER,
 asked INTEGER NOT NULL DEFAULT 0,
 decision TEXT CHECK (decision IN ('defer','skip')),
 until TEXT,
 why TEXT,
 by TEXT,
 decided_at INTEGER,
 PRIMARY KEY (repo, number, role)
) STRICT;
`;
export const pipelineDdl=`
CREATE TABLE IF NOT EXISTS project_setting (
 repo TEXT NOT NULL,
 key TEXT NOT NULL,
 value TEXT NOT NULL,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY (repo, key)
) STRICT;
CREATE TABLE IF NOT EXISTS review_post (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 head TEXT NOT NULL,
 task INTEGER NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('posting','posted','failed')),
 event TEXT,
 review_id INTEGER,
 url TEXT,
 error TEXT,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY (repo, number, head)
) STRICT;
`;
// finding: a problem agents reported outside their task (FINDING lines), one per (project, key: its path and
// normalized title); merged_into points at the finding a person merged it into. finding_report: which tasks
// reported it. recommendation: a retrospective's RECOMMEND line, one per (project, key: what it is about and
// its normalized text); recommendation_report: the retro tasks (and their items) that said it.
export const learnDdl=`
CREATE TABLE IF NOT EXISTS finding (
 id INTEGER PRIMARY KEY,
 repo TEXT NOT NULL,
 key TEXT NOT NULL,
 path TEXT,
 line INTEGER,
 severity TEXT NOT NULL CHECK (severity IN ('low','medium','high')),
 title TEXT NOT NULL,
 evidence TEXT,
 state TEXT NOT NULL CHECK (state IN ('open','filed','dismissed','merged')),
 merged_into INTEGER,
 issue_url TEXT,
 why TEXT,
 decided_by TEXT,
 reports INTEGER NOT NULL DEFAULT 1,
 first_task INTEGER,
 last_task INTEGER,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS finding_key ON finding (lower(repo), key);
CREATE TABLE IF NOT EXISTS finding_report (
 finding INTEGER NOT NULL,
 task INTEGER NOT NULL,
 at INTEGER NOT NULL,
 PRIMARY KEY (finding, task)
) STRICT;
CREATE TABLE IF NOT EXISTS recommendation (
 id INTEGER PRIMARY KEY,
 repo TEXT NOT NULL,
 about TEXT NOT NULL,
 key TEXT NOT NULL,
 text TEXT NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('open','adopted','dismissed','merged')),
 merged_into INTEGER,
 note TEXT,
 decided_by TEXT,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS recommendation_key ON recommendation (lower(repo), key);
CREATE TABLE IF NOT EXISTS recommendation_report (
 recommendation INTEGER NOT NULL,
 task INTEGER NOT NULL,
 number INTEGER NOT NULL,
 at INTEGER NOT NULL,
 PRIMARY KEY (recommendation, task)
) STRICT;
`;
export const draftRoundDdl=`
CREATE TABLE IF NOT EXISTS draft_round (
 id INTEGER PRIMARY KEY,
 draft INTEGER NOT NULL,
 task INTEGER NOT NULL UNIQUE,
 kind TEXT NOT NULL CHECK (kind IN ('review','checks')),
 pull INTEGER NOT NULL,
 head TEXT NOT NULL,
 findings TEXT NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('open','made','pushed','dropped')),
 revision INTEGER,
 sha TEXT,
 result TEXT,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS draft_round_draft ON draft_round (draft, state);
`;
export const draftDdl=`
CREATE TABLE IF NOT EXISTS draft (
 id INTEGER PRIMARY KEY,
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 base_ref TEXT NOT NULL,
 base TEXT,
 state TEXT NOT NULL CHECK (state IN ('open','published','closed')),
 pull_task INTEGER,
 pull_url TEXT,
 pushed_sha TEXT,
 pending_sha TEXT,
 pending_rev INTEGER,
 published_rev INTEGER,
 granted INTEGER NOT NULL DEFAULT 0,
 question INTEGER,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS draft_live ON draft (lower(repo), number) WHERE state<>'closed';
CREATE TABLE IF NOT EXISTS draft_revision (
 draft INTEGER NOT NULL,
 n INTEGER NOT NULL,
 task INTEGER NOT NULL,
 attempt INTEGER NOT NULL,
 patch TEXT NOT NULL,
 files TEXT NOT NULL DEFAULT '[]',
 compacted INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL,
 PRIMARY KEY (draft, n)
) STRICT;
CREATE TABLE IF NOT EXISTS pending_why (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 role TEXT NOT NULL,
 why TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY (repo, number, role)
) STRICT;
`;
export const prStateDdl=`
CREATE TABLE IF NOT EXISTS pr_state (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 status TEXT NOT NULL,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY (repo, number)
) STRICT;
`;
export const prHoldDdl=`
CREATE TABLE IF NOT EXISTS pr_hold (
 repo TEXT NOT NULL,
 number INTEGER NOT NULL,
 by TEXT NOT NULL,
 by_kind TEXT NOT NULL CHECK (by_kind IN ('lead','operator','maintainer')),
 why TEXT NOT NULL,
 at INTEGER NOT NULL,
 PRIMARY KEY (repo, number)
) STRICT;
`;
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
