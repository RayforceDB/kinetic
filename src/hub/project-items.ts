import type {Database} from 'bun:sqlite';
import {isRepo,isRoleName} from '../shared/bus';
import type {GitHubApp} from './github-app';
import {defaultRole,LABEL} from './github-events';

// A project's open issues and pull requests as the board shows them (HUB.md,
// Giving work to agents from the board): read from GitHub with the App's
// installation token, kept for a minute and dropped at once when a webhook
// says an item changed. Maintainers and operators give an item to agents by
// adding the label `kinetic` or `kinetic:ROLE` through the App, and withdraw it
// by removing the label: the webhook then opens or cancels the task as for a
// label added on GitHub, so GitHub stays the source of truth.

export type Item={number:number,kind:'pr'|'issue',title:string,labels:string[],author:string|null,url:string,updated_at:string|null,draft:boolean,comments:number};
const freshMs=60_000,maxPages=5,perPage=100;
export class ItemsError extends Error{constructor(readonly code:'denied'|'invalid'|'not-found'|'unavailable',message:string){super(message)}}
export const isKineticLabel=(l:string)=>l===LABEL||/^kinetic:[a-z][a-z0-9-]{0,31}$/.test(l);

export function projectItems(db:Database,app:GitHubApp|null,options:{now?:()=>number,log?:(line:Record<string,unknown>)=>void}={}){
 const now=options.now??Date.now,log=options.log??(()=>{});
 const cache=new Map<string,{items:Item[],at:number,truncated:boolean}>();
 const pending=new Map<string,Promise<{items:Item[],at:number,truncated:boolean}>>();
 const key=(repo:string)=>repo.toLowerCase();
 function project(repo:string){
  if(!isRepo(repo))throw new ItemsError('invalid','Not a repository name');
  const p=db.query<{full_name:string,installation_id:number},[string]>('SELECT full_name,installation_id FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo);
  if(!p)throw new ItemsError('not-found',`${repo} is not a project on this hub`);
  return p;
 }
 async function fetchAll(full:string,inst:number){
  const items:Item[]=[];
  let truncated=false;
  for(let page=1;page<=maxPages;page++){
   const r=await app!.installationCall(inst,'GET',`/repos/${full}/issues?state=open&sort=updated&direction=desc&per_page=${perPage}&page=${page}`,undefined,8*1024*1024);
   if(r.status!==200||!Array.isArray(r.body))throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   for(const i of r.body as any[]){
    if(!Number.isSafeInteger(i?.number))continue;
    items.push({number:i.number,kind:i.pull_request?'pr':'issue',title:String(i.title??'').slice(0,300),
     labels:Array.isArray(i.labels)?i.labels.map((l:any)=>typeof l==='string'?l:l?.name).filter((n:unknown):n is string=>typeof n==='string').slice(0,30):[],
     author:typeof i.user?.login==='string'?i.user.login:null,
     url:typeof i.html_url==='string'&&i.html_url.startsWith('https://github.com/')?i.html_url:`https://github.com/${full}/${i.pull_request?'pull':'issues'}/${i.number}`,
     updated_at:typeof i.updated_at==='string'?i.updated_at:null,draft:i.draft===true,comments:Number.isSafeInteger(i.comments)?i.comments:0});
   }
   if((r.body as unknown[]).length<perPage)break;
   if(page===maxPages)truncated=true;
  }
  return {items,at:now(),truncated};
 }
 // What Kinetic did for each item: its tasks (not subtasks), newest first.
 // A pull request Kinetic opened points back at the item and task it came from (result_of).
 function tasksOf(full:string){
  const out=new Map<number,{id:number,role:string,state:string,pull_url:string|null}[]>(),results=new Map<number,{task:number,number:number}>();
  for(const t of db.query<{id:number,number:number,role:string,state:string,pull_url:string|null},[string]>(`SELECT id,number,role,state,pull_url FROM task
   WHERE lower(repo)=lower(?) AND parent IS NULL ORDER BY id DESC LIMIT 5000`).all(full)){
   out.set(t.number,[...out.get(t.number)??[],{id:t.id,role:t.role,state:t.state,pull_url:t.pull_url}]);
   const pr=t.pull_url?/\/pull\/(\d+)$/.exec(t.pull_url):null;
   if(pr&&!results.has(Number(pr[1])))results.set(Number(pr[1]),{task:t.id,number:t.number});
  }
  return {out,results};
 }

 const api={
  async list(repo:string){
   const p=project(repo);
   if(!app)throw new ItemsError('unavailable','This hub does not act as a GitHub App');
   const k=key(p.full_name);
   let c=cache.get(k);
   if(!c||now()-c.at>freshMs){
    let q=pending.get(k);
    if(!q){q=fetchAll(p.full_name,p.installation_id).finally(()=>pending.delete(k));pending.set(k,q)}
    try{c=await q;cache.set(k,c)}
    catch(e){
     log({level:'warn',job:'project-items',repo:p.full_name,error:String((e as Error)?.message??e).slice(0,200)});
     if(!c)throw e instanceof ItemsError?e:new ItemsError('unavailable','Could not read the project from GitHub');
    }
   }
   const {out:tasks,results}=tasksOf(p.full_name);
   return {repo:p.full_name,fetched_at:c.at,truncated:c.truncated,items:c.items.map(i=>({...i,tasks:(tasks.get(i.number)??[]).slice(0,5),
    ...i.kind==='pr'&&results.has(i.number)?{result_of:results.get(i.number)}:{}}))};
  },
  // Adds `kinetic` (role omitted) or `kinetic:ROLE`; the webhook opens the task.
  async give(repo:string,number:number,role?:string){
   const p=project(repo);
   if(!app)throw new ItemsError('unavailable','This hub does not act as a GitHub App');
   if(role!==undefined&&(!isRoleName(role)||!db.query('SELECT 1 FROM role WHERE name=?').get(role)))throw new ItemsError('invalid',`No role ${role}`);
   if(role===undefined&&!Object.values(defaultRole).some(r=>db.query('SELECT 1 FROM role WHERE name=?').get(r)))throw new ItemsError('invalid','The default roles are not defined');
   const label=role===undefined?LABEL:`kinetic:${role}`;
   const r=await app.installationCall(p.installation_id,'POST',`/repos/${p.full_name}/issues/${number}/labels`,{labels:[label]});
   if(r.status===404||r.status===410)throw new ItemsError('not-found',`No open item #${number} in ${p.full_name}`);
   if(r.status!==200&&r.status!==201)throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   api.invalidate(p.full_name);
   return {repo:p.full_name,number,label};
  },
  // Removes every Kinetic label from the item; the webhook cancels its live tasks.
  async withdraw(repo:string,number:number){
   const p=project(repo);
   if(!app)throw new ItemsError('unavailable','This hub does not act as a GitHub App');
   const now=await app.installationCall(p.installation_id,'GET',`/repos/${p.full_name}/issues/${number}`);
   if(now.status!==200)throw new ItemsError('not-found',`No item #${number} in ${p.full_name}`);
   const labels=((now.body as any)?.labels??[]).map((l:any)=>typeof l==='string'?l:l?.name).filter((l:unknown):l is string=>typeof l==='string'&&isKineticLabel(l));
   const removed:string[]=[];
   for(const l of labels){
    // Kinetic labels are letters, digits, dashes and one colon: safe in a path as they are.
    const r=await app.installationCall(p.installation_id,'DELETE',`/repos/${p.full_name}/issues/${number}/labels/${l}`);
    if(r.status===200||r.status===204||r.status===404)removed.push(l);
    else throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   }
   api.invalidate(p.full_name);
   return {repo:p.full_name,number,removed};
  },
  invalidate:(repo:string)=>{cache.delete(key(repo))},
 };
 return api;
}
export type ProjectItems=ReturnType<typeof projectItems>;
