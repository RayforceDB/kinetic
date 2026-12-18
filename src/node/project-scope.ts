import {ci,type Rdb} from './rdb';

// Which projects this contributor gives capacity to. 'all' (the default) takes
// work from every project on the hub; otherwise only the named repos (project_scope_mode and
// project_scope, tables.ts; a repo is one whatever its case).
const repo=/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
export const isRepo=(r:string)=>repo.test(r)&&!/\/\.{1,2}$/.test(r);
export type Scope={mode:'all'}|{mode:'list',repos:string[]};
export function projectScope(db:Rdb):Scope{
 const mode=db.get<{mode:'all'|'list'}>('project_scope_mode',{},{cols:['mode']})?.mode??'all';
 if(mode==='all')return {mode};
 // Ordered as SQLite's ORDER BY on a NOCASE column: by the name in lower case.
 const repos=db.find<{repo:string}>('project_scope',{},{cols:['repo']}).map(r=>r.repo);
 return {mode,repos:repos.sort((a,b)=>{const x=a.toLowerCase(),y=b.toLowerCase();return x<y?-1:x>y?1:0})};
}
export function changeScope(db:Rdb,op:'all'|'add'|'remove',repos:string[]=[]):Scope{
 for(const r of repos)if(!isRepo(r))throw Error(`Not a GitHub repository: ${r}`);
 db.tx(()=>{
  if(op==='all'){db.insert('project_scope_mode',{id:1,mode:'all'},{or:'replace'});db.delete('project_scope');return}
  db.insert('project_scope_mode',{id:1,mode:'list'},{or:'replace'});
  for(const r of repos){if(op==='add')db.insert('project_scope',{repo:r},{or:'ignore'});else db.delete('project_scope',{repo:ci(r)})}
 });
 return projectScope(db);
}
export const describeScope=(s:Scope)=>s.mode==='all'?'Projects: all registered projects':s.repos.length?`Projects: ${s.repos.join(', ')}`:'Projects: none · open work is off';
