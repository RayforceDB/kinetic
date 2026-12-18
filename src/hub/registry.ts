import {ci,noneOf,type Rdb} from './rdb';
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

// Whether the hub fills free agents from a project's backlog by itself (HUB.md, Auto-fill): on unless an operator turned it off.
export const autofills=(db:Rdb,repo:string)=>db.exists('projects',{full_name:ci(repo),active:1,autofill:1});
// The active project of that name (the lowest repo_id, should two share it).
const named=<T>(db:Rdb,repo:string,cols:string[])=>db.get<T>('projects',{full_name:ci(repo),active:1},{order:'repo_id',cols});
export function setAutofill(db:Rdb,repo:string,on:boolean):{repo:string,changed:boolean}|null{
 const p=named<{repo_id:number,full_name:string,autofill:number}>(db,repo,['repo_id','full_name','autofill']);
 if(!p)return null;
 if((p.autofill===1)===on)return {repo:p.full_name,changed:false};
 db.update('projects',{repo_id:p.repo_id},{autofill:on?1:0});
 return {repo:p.full_name,changed:true};
}
// Whether the operators asked the hub to watch a project's default branch's checks (HUB.md, Reviews and checks).
export const watchesCi=(db:Rdb,repo:string)=>db.exists('projects',{full_name:ci(repo),active:1,watch_ci:1});
export function setWatchCi(db:Rdb,repo:string,on:boolean):{repo:string,changed:boolean}|null{
 const p=named<{repo_id:number,full_name:string,watch_ci:number}>(db,repo,['repo_id','full_name','watch_ci']);
 if(!p)return null;
 if((p.watch_ci===1)===on)return {repo:p.full_name,changed:false};
 db.update('projects',{repo_id:p.repo_id},{watch_ci:on?1:0});
 return {repo:p.full_name,changed:true};
}
export type ProjectsDefault='active'|'paused';
// The registered projects an operator paused, lowercase.
export function pausedRepos(db:Rdb):Set<string>{
 return new Set(db.find<{full_name:string}>('projects',{active:1,paused:1},{cols:['full_name']}).map(r=>r.full_name.toLowerCase()));
}
export const isPaused=(db:Rdb,repo:string)=>db.exists('projects',{full_name:ci(repo),active:1,paused:1});
// Every registered project with the operators' switch, by name.
export type ProjectState={repo:string,active:boolean,installationId:number,watchCi:boolean,autofill:boolean};
export function projectStates(db:Rdb):ProjectState[]{
 // By lower(full_name), then repo_id.
 const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
 return db.find<{repo_id:number,full_name:string,paused:number,watch_ci:number,autofill:number,installation_id:number}>('projects',{active:1},{order:'repo_id'})
  .sort((a,b)=>cmp(a.full_name.toLowerCase(),b.full_name.toLowerCase()))
  .map(r=>({repo:r.full_name,active:r.paused===0,installationId:r.installation_id,watchCi:r.watch_ci===1,autofill:r.autofill===1}));
}
// Sets the switch of a registered project: its name as registered and whether it changed; null when it is not one.
export function setPaused(db:Rdb,repo:string,paused:boolean):{repo:string,changed:boolean}|null{
 const p=named<{repo_id:number,full_name:string,paused:number}>(db,repo,['repo_id','full_name','paused']);
 if(!p)return null;
 if((p.paused===1)===paused)return {repo:p.full_name,changed:false};
 db.update('projects',{repo_id:p.repo_id},{paused:paused?1:0});
 return {repo:p.full_name,changed:true};
}

const id=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>0;
const record=(v:unknown):Record<string,unknown>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:null;

type Seen={repoId:number,fullName:string,installationId:number,active:boolean};
// What GitHub's listing changes in a registered repository; paused stays the operators'.
const changed=['full_name','installation_id','active','synced_at'];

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
export async function syncProjects(db:Rdb,app:GitHubApp,now=Date.now(),paused=false):Promise<SyncSummary&{added:string[],removed:string[]}>{
 const {installations,repos}=await reachable(app);
 const active=()=>new Set(db.find<{full_name:string}>('projects',{active:1},{cols:['full_name']}).map(r=>r.full_name));
 const before=active();
 const summary=db.tx(()=>{
  const seen=new Set<number>();
  for(const r of repos){
   // Should GitHub list one repository twice, any inactive listing wins.
   if(seen.has(r.repoId)&&!r.active)db.update('projects',{repo_id:r.repoId},{active:0});
   if(seen.has(r.repoId))continue;
   seen.add(r.repoId);
   db.upsert('projects',{repo_id:r.repoId,full_name:r.fullName,installation_id:r.installationId,active:r.active?1:0,synced_at:now,paused:paused?1:0},changed);
  }
  // Unreachable repositories keep their row, and synced_at stays the time they were last seen.
  const deactivated=db.update('projects',{active:1,repo_id:noneOf([...seen])},{active:0});
  const active=db.count('projects',{active:1});
  return {installations,repositories:seen.size,active,deactivated};
 });
 const after=active();
 return {...summary,added:[...after].filter(r=>!before.has(r)),removed:[...before].filter(r=>!after.has(r))};
}

// Applies what an installation webhook says about repositories; returns the ones whose activity changed.
export function applyRepos(db:Rdb,installationId:number,repos:{id:number,full_name:string,private?:boolean}[],present:boolean,now=Date.now(),paused=false){
 const added:string[]=[],removed:string[]=[];
 for(const r of repos){
  if(!id(r.id)||!repoName.test(r.full_name))continue;
  const was=db.get<{active:number}>('projects',{repo_id:r.id},{cols:['active']})?.active===1;
  const active=present&&r.private===false;
  db.upsert('projects',{repo_id:r.id,full_name:r.full_name,installation_id:installationId,active:active?1:0,synced_at:now,paused:paused?1:0},changed);
  if(active&&!was)added.push(r.full_name);
  if(!active&&was)removed.push(r.full_name);
 }
 return {added,removed};
}
export function dropInstallation(db:Rdb,installationId:number){
 return db.tx(()=>{
  const names=db.find<{full_name:string}>('projects',{installation_id:installationId,active:1},{order:'repo_id',cols:['repo_id','full_name']}).map(r=>r.full_name);
  db.update('projects',{installation_id:installationId,active:1},{active:0});
  return names;
 });
}

export function listProjects(db:Rdb):Project[]{
 return db.find<{repo_id:number,full_name:string,installation_id:number}>('projects',{active:1},{order:[['full_name','asc'],['repo_id','asc']],cols:['repo_id','full_name','installation_id']})
  .map(r=>({repoId:r.repo_id,fullName:r.full_name,installationId:r.installation_id}));
}
