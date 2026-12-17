import type {Database} from 'bun:sqlite';
import type {GitHubApp} from './github-app';

// The projects registry: every repository the Kinetic GitHub App is installed
// on. Installing the app is the maintainers' consent, so only these
// repositories can feed the open queue. Rows are keyed by GitHub's repository
// ID, so a rename updates the name in place. Repositories the app can no
// longer reach are kept but marked inactive. Only public, unarchived
// repositories are active.
//
// Operators choose which projects Kinetic works on (HUB.md, Projects on and
// off): paused is the operators' switch, apart from active (whether the App
// reaches the repository). A paused project takes in no work; its live
// tasks finish. A repository first registered is paused when
// the hub's default says so (KINETIC_HUB_PROJECTS_DEFAULT); GitHub never
// changes the switch afterwards.

export type Project={repoId:number,fullName:string,installationId:number};
export type SyncSummary={installations:number,repositories:number,active:number,deactivated:number};

const PAGE=100,MAX_PAGES=100;
export const repoName=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export function initProjects(db:Database){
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
 // paused came in 1.3.0 (schema version 23), added the same way here, so both make the same table.
 if(!db.query<{name:string},[]>('PRAGMA table_info(projects)').all().some(c=>c.name==='paused'))db.run('ALTER TABLE projects ADD COLUMN paused INTEGER NOT NULL DEFAULT 0');
 // watch_ci came in 1.3.0 (schema version 25) the same way: whether the default branch's checks are watched.
 if(!db.query<{name:string},[]>('PRAGMA table_info(projects)').all().some(c=>c.name==='watch_ci'))db.run('ALTER TABLE projects ADD COLUMN watch_ci INTEGER NOT NULL DEFAULT 0');
 // autofill came in 1.6.0 (schema version 29) the same way: whether the hub fills free agents from the project's backlog (on).
 if(!db.query<{name:string},[]>('PRAGMA table_info(projects)').all().some(c=>c.name==='autofill'))db.run('ALTER TABLE projects ADD COLUMN autofill INTEGER NOT NULL DEFAULT 1');
}
// Whether the hub fills free agents from a project's backlog by itself (HUB.md, Auto-fill): on unless an operator turned it off.
export const autofills=(db:Database,repo:string)=>hasProjects(db)&&!!db.query('SELECT 1 FROM projects WHERE lower(full_name)=lower(?) AND active=1 AND autofill=1').get(repo);
export function setAutofill(db:Database,repo:string,on:boolean):{repo:string,changed:boolean}|null{
 initProjects(db);
 const p=db.query<{repo_id:number,full_name:string,autofill:number},[string]>('SELECT repo_id,full_name,autofill FROM projects WHERE lower(full_name)=lower(?) AND active=1 ORDER BY repo_id LIMIT 1').get(repo);
 if(!p)return null;
 if((p.autofill===1)===on)return {repo:p.full_name,changed:false};
 db.run('UPDATE projects SET autofill=? WHERE repo_id=?',[on?1:0,p.repo_id]);
 return {repo:p.full_name,changed:true};
}
// Whether the operators asked the hub to watch a project's default branch's checks (HUB.md, Reviews and checks).
export const watchesCi=(db:Database,repo:string)=>hasProjects(db)&&!!db.query('SELECT 1 FROM projects WHERE lower(full_name)=lower(?) AND active=1 AND watch_ci=1').get(repo);
export function setWatchCi(db:Database,repo:string,on:boolean):{repo:string,changed:boolean}|null{
 initProjects(db);
 const p=db.query<{repo_id:number,full_name:string,watch_ci:number},[string]>('SELECT repo_id,full_name,watch_ci FROM projects WHERE lower(full_name)=lower(?) AND active=1 ORDER BY repo_id LIMIT 1').get(repo);
 if(!p)return null;
 if((p.watch_ci===1)===on)return {repo:p.full_name,changed:false};
 db.run('UPDATE projects SET watch_ci=? WHERE repo_id=?',[on?1:0,p.repo_id]);
 return {repo:p.full_name,changed:true};
}
export type ProjectsDefault='active'|'paused';
const hasProjects=(db:Database)=>!!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get();
// The registered projects an operator paused, lowercase. Empty before the registry exists.
export function pausedRepos(db:Database):Set<string>{
 if(!hasProjects(db))return new Set();
 return new Set(db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1 AND paused=1').all().map(r=>r.full_name.toLowerCase()));
}
export const isPaused=(db:Database,repo:string)=>hasProjects(db)&&!!db.query('SELECT 1 FROM projects WHERE lower(full_name)=lower(?) AND active=1 AND paused=1').get(repo);
// Every registered project with the operators' switch, by name.
export type ProjectState={repo:string,active:boolean,installationId:number,watchCi:boolean,autofill:boolean};
export function projectStates(db:Database):ProjectState[]{
 initProjects(db);
 return db.query<{repo:string,paused:number,watchCi:number,autofill:number,installationId:number},[]>('SELECT full_name AS repo,paused,watch_ci AS watchCi,autofill,installation_id AS installationId FROM projects WHERE active=1 ORDER BY lower(full_name),repo_id').all()
  .map(r=>({repo:r.repo,active:r.paused===0,installationId:r.installationId,watchCi:r.watchCi===1,autofill:r.autofill===1}));
}
// Sets the switch of a registered project: its name as registered and whether it changed; null when it is not one.
export function setPaused(db:Database,repo:string,paused:boolean):{repo:string,changed:boolean}|null{
 initProjects(db);
 const p=db.query<{repo_id:number,full_name:string,paused:number},[string]>('SELECT repo_id,full_name,paused FROM projects WHERE lower(full_name)=lower(?) AND active=1 ORDER BY repo_id LIMIT 1').get(repo);
 if(!p)return null;
 if((p.paused===1)===paused)return {repo:p.full_name,changed:false};
 db.run('UPDATE projects SET paused=? WHERE repo_id=?',[paused?1:0,p.repo_id]);
 return {repo:p.full_name,changed:true};
}

const id=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>0;
const record=(v:unknown):Record<string,unknown>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:null;

type Seen={repoId:number,fullName:string,installationId:number,active:boolean};

// Pages through a list endpoint until a short page, or the stated total.
async function pages<T>(fetchPage:(page:number)=>Promise<{items:unknown[],total?:number}>,check:(item:unknown)=>T):Promise<T[]>{
 const all:T[]=[];
 for(let page=1;page<=MAX_PAGES;page++){
  const {items,total}=await fetchPage(page);
  all.push(...items.map(check));
  if(items.length<PAGE||(total!==undefined&&all.length>=total))return all;
 }
 throw Error('Too many pages');
}

async function reachable(app:GitHubApp):Promise<{installations:number,repos:Seen[]}>{
 const installations=await pages(async page=>{
  const body=await app.appJson(`/app/installations?per_page=${PAGE}&page=${page}`);
  if(!Array.isArray(body))throw Error('Invalid installations response');
  return {items:body};
 },item=>{
  const i=record(item);
  if(!i||!id(i.id))throw Error('Invalid installation');
  return {id:i.id,suspended:i.suspended_at!=null};
 });
 const repos:Seen[]=[];
 for(const installation of installations){
  // A suspended installation cannot mint tokens; its repositories are unreachable.
  if(installation.suspended)continue;
  repos.push(...await pages(async page=>{
   const body=record(await app.installationJson(installation.id,`/installation/repositories?per_page=${PAGE}&page=${page}`));
   if(!body||!Array.isArray(body.repositories)||!Number.isSafeInteger(body.total_count))throw Error('Invalid repositories response');
   return {items:body.repositories,total:body.total_count as number};
  },item=>{
   const r=record(item);
   if(!r||!id(r.id)||typeof r.full_name!=='string'||!repoName.test(r.full_name)||typeof r.private!=='boolean')throw Error('Invalid repository');
   return {repoId:r.id,fullName:r.full_name,installationId:installation.id,active:r.private===false&&r.archived!==true&&r.disabled!==true};
  }));
 }
 return {installations:installations.length,repos};
}

// Reads everything first, so a failed listing changes nothing rather than
// deactivating the repositories it did not reach.
// paused: whether a repository registered for the first time starts paused (the hub's default).
export async function syncProjects(db:Database,app:GitHubApp,now=Date.now(),paused=false):Promise<SyncSummary&{added:string[],removed:string[]}>{
 initProjects(db);
 const {installations,repos}=await reachable(app);
 const active=()=>new Set(db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1').all().map(r=>r.full_name));
 const before=active();
 const summary=db.transaction(()=>{
  const upsert=db.prepare(`INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at,paused) VALUES (?,?,?,?,?,${paused?1:0})
   ON CONFLICT (repo_id) DO UPDATE SET full_name=excluded.full_name,installation_id=excluded.installation_id,
   active=excluded.active,synced_at=excluded.synced_at`);
  const seen=new Set<number>();
  for(const r of repos){
   // Should GitHub list one repository twice, any inactive listing wins.
   if(seen.has(r.repoId)&&!r.active)db.run('UPDATE projects SET active=0 WHERE repo_id=?',[r.repoId]);
   if(seen.has(r.repoId))continue;
   seen.add(r.repoId);
   upsert.run(r.repoId,r.fullName,r.installationId,r.active?1:0,now);
  }
  // Unreachable repositories keep their row, and synced_at stays the time they were last seen.
  let deactivated=0;
  for(const {repo_id} of db.query<{repo_id:number},[]>('SELECT repo_id FROM projects WHERE active=1').all())
   if(!seen.has(repo_id))deactivated+=db.run('UPDATE projects SET active=0 WHERE repo_id=?',[repo_id]).changes;
  const active=db.query<{n:number},[]>('SELECT COUNT(*) AS n FROM projects WHERE active=1').get()!.n;
  return {installations,repositories:seen.size,active,deactivated};
 }).immediate();
 const after=active();
 return {...summary,added:[...after].filter(r=>!before.has(r)),removed:[...before].filter(r=>!after.has(r))};
}

// Applies what an installation webhook says about repositories; returns the ones whose activity changed.
export function applyRepos(db:Database,installationId:number,repos:{id:number,full_name:string,private?:boolean}[],present:boolean,now=Date.now(),paused=false){
 initProjects(db);
 const added:string[]=[],removed:string[]=[];
 for(const r of repos){
  if(!id(r.id)||!repoName.test(r.full_name))continue;
  const was=db.query<{active:number},[number]>('SELECT active FROM projects WHERE repo_id=?').get(r.id)?.active===1;
  const active=present&&r.private===false;
  db.run(`INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at,paused) VALUES (?,?,?,?,?,?)
   ON CONFLICT (repo_id) DO UPDATE SET full_name=excluded.full_name,installation_id=excluded.installation_id,active=excluded.active,synced_at=excluded.synced_at`,
   [r.id,r.full_name,installationId,active?1:0,now,paused?1:0]);
  if(active&&!was)added.push(r.full_name);
  if(!active&&was)removed.push(r.full_name);
 }
 return {added,removed};
}
export function dropInstallation(db:Database,installationId:number){
 initProjects(db);
 return db.query<{full_name:string},[number]>('UPDATE projects SET active=0 WHERE installation_id=? AND active=1 RETURNING full_name').all(installationId).map(r=>r.full_name);
}

export function listProjects(db:Database):Project[]{
 initProjects(db);
 return db.query<Project,[]>('SELECT repo_id AS repoId,full_name AS fullName,installation_id AS installationId FROM projects WHERE active=1 ORDER BY full_name,repo_id').all();
}
