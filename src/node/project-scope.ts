import type {Database} from 'bun:sqlite';

// Which projects this contributor gives capacity to. 'all' (the default) takes
// work from every project the coordinator lists; otherwise only the named repos.
const repo=/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const isRepo=(r:string)=>repo.test(r)&&!/\/\.{1,2}$/.test(r);
function init(db:Database){
 db.run("CREATE TABLE IF NOT EXISTS project_scope_mode(id INTEGER PRIMARY KEY CHECK(id=1),mode TEXT NOT NULL CHECK(mode IN ('all','list')))");
 db.run('CREATE TABLE IF NOT EXISTS project_scope(repo TEXT PRIMARY KEY COLLATE NOCASE)');
}
export type Scope={mode:'all'}|{mode:'list',repos:string[]};
export function projectScope(db:Database):Scope{
 init(db);
 const mode=(db.query('SELECT mode FROM project_scope_mode').get() as {mode:'all'|'list'}|null)?.mode??'all';
 if(mode==='all')return {mode};
 return {mode,repos:(db.query('SELECT repo FROM project_scope ORDER BY repo').values() as string[][]).map(r=>r[0]!)};
}
// What a poll sends: nothing for all projects, otherwise the list (possibly empty).
export const pollProjects=(db:Database)=>{const s=projectScope(db);return s.mode==='all'?undefined:s.repos};
export function changeScope(db:Database,op:'all'|'add'|'remove',repos:string[]=[]):Scope{
 init(db);
 for(const r of repos)if(!isRepo(r))throw Error(`Not a GitHub repository: ${r}`);
 db.transaction(()=>{
  if(op==='all'){db.run("INSERT OR REPLACE INTO project_scope_mode VALUES(1,'all')");db.run('DELETE FROM project_scope');return}
  db.run("INSERT OR REPLACE INTO project_scope_mode VALUES(1,'list')");
  for(const r of repos)db.run(op==='add'?'INSERT OR IGNORE INTO project_scope VALUES(?)':'DELETE FROM project_scope WHERE repo=?',[r]);
 }).immediate();
 return projectScope(db);
}
export const describeScope=(s:Scope)=>s.mode==='all'?'Projects: all registered projects':s.repos.length?`Projects: ${s.repos.join(', ')}`:'Projects: none · open work is off';
