import type {Database} from 'bun:sqlite';
import type {GitHubApp} from './github-app';

// The projects registry: every repository the Kinetic GitHub App is installed
// on. Installing the app is the maintainers' consent, so only these
// repositories can feed the open queue. Rows are keyed by GitHub's repository
// ID, so a rename updates the name in place. Repositories the app can no
// longer reach are kept but marked inactive. Only public, unarchived
// repositories are active.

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
export async function syncProjects(db:Database,app:GitHubApp,now=Date.now()):Promise<SyncSummary&{added:string[],removed:string[]}>{
 initProjects(db);
 const {installations,repos}=await reachable(app);
 const active=()=>new Set(db.query<{full_name:string},[]>('SELECT full_name FROM projects WHERE active=1').all().map(r=>r.full_name));
 const before=active();
 const summary=db.transaction(()=>{
  const upsert=db.prepare(`INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (?,?,?,?,?)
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
export function applyRepos(db:Database,installationId:number,repos:{id:number,full_name:string,private?:boolean}[],present:boolean,now=Date.now()){
 initProjects(db);
 const added:string[]=[],removed:string[]=[];
 for(const r of repos){
  if(!id(r.id)||!repoName.test(r.full_name))continue;
  const was=db.query<{active:number},[number]>('SELECT active FROM projects WHERE repo_id=?').get(r.id)?.active===1;
  const active=present&&r.private===false;
  db.run(`INSERT INTO projects (repo_id,full_name,installation_id,active,synced_at) VALUES (?,?,?,?,?)
   ON CONFLICT (repo_id) DO UPDATE SET full_name=excluded.full_name,installation_id=excluded.installation_id,active=excluded.active,synced_at=excluded.synced_at`,
   [r.id,r.full_name,installationId,active?1:0,now]);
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
