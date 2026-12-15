import type {Database} from 'bun:sqlite';
import {isRepo,isRoleName} from '../shared/bus';
import type {GitHubApp} from './github-app';
import {defaultRole,LABEL} from './github-events';
import {checksState,excerpt} from './item-events';

// A project's open issues and pull requests as the board shows them (HUB.md,
// Giving work to agents from the board): read from GitHub with the App's
// installation token, kept for a minute and dropped at once when a webhook
// says an item changed. Maintainers and operators give an item to agents by
// adding the label `kinetic` or `kinetic:ROLE` through the App, and withdraw it
// by removing the label: the webhook then opens or cancels the task as for a
// label added on GitHub, so GitHub stays the source of truth.

export type Item={number:number,kind:'pr'|'issue',title:string,labels:string[],author:string|null,url:string,updated_at:string|null,draft:boolean,comments:number,state:'open'|'closed'};
export type ItemState='open'|'closed'|'all';
const freshMs=60_000,maxPages=5,perPage=100;
export class ItemsError extends Error{constructor(readonly code:'denied'|'invalid'|'not-found'|'unavailable',message:string){super(message)}}
export const isKineticLabel=(l:string)=>l===LABEL||/^kinetic:[a-z][a-z0-9-]{0,31}$/.test(l);

// Mass mentions are neutralised: team mentions always, and every mention when there are more than three.
export function quiet(text:string){
 let out=text.replace(/@(?=[A-Za-z0-9-]+\/[A-Za-z0-9_.-])/g,'@\u200b').replace(/<!--|-->/g,'');
 const people=out.match(/(^|[^\w`])@[A-Za-z0-9-]{1,39}\b/g)??[];
 if(people.length>3)out=out.replace(/@(?=[A-Za-z0-9-])/g,'@\u200b');
 return out;
}
export const coordinatorBody=(text:string)=>`${quiet(text.trim())}\n\n<sub>Posted by Kinetic's coordinator for this hub.</sub>`;

export function projectItems(db:Database,app:GitHubApp|null,options:{now?:()=>number,log?:(line:Record<string,unknown>)=>void}={}){
 const now=options.now??Date.now,log=options.log??(()=>{});
 const cache=new Map<string,{items:Item[],at:number,truncated:boolean}>();
 const pending=new Map<string,Promise<{items:Item[],at:number,truncated:boolean}>>();
 const key=(repo:string,state:ItemState='open')=>`${state} ${repo.toLowerCase()}`;
 const roleExists=(name:string,repo:string)=>!!db.query("SELECT 1 FROM role WHERE name=? AND (project='' OR lower(project)=lower(?))").get(name,repo);
 const live=(repo:string,number:number,role:string)=>db.query<{id:number},[string,number,string]>(
  "SELECT id FROM task WHERE lower(repo)=lower(?) AND number=? AND role=? AND parent IS NULL AND state IN ('open','assigned','waiting')").get(repo,number,role)?.id??null;
 const need=()=>{if(!app)throw new ItemsError('unavailable','This hub does not act as a GitHub App');return app};
 const call=async(inst:number,method:'GET'|'POST'|'DELETE',path:string,body?:unknown,max=4*1024*1024)=>{
  try{return await need().installationCall(inst,method,path,body,max)}
  catch(e){throw e instanceof ItemsError?e:new ItemsError('unavailable',`Could not reach GitHub: ${String((e as Error)?.message??e).slice(0,120)}`)}
 };
 function project(repo:string){
  if(!isRepo(repo))throw new ItemsError('invalid','Not a repository name');
  const p=db.query<{full_name:string,installation_id:number},[string]>('SELECT full_name,installation_id FROM projects WHERE lower(full_name)=lower(?) AND active=1').get(repo);
  if(!p)throw new ItemsError('not-found',`${repo} is not a project on this hub`);
  return p;
 }
 async function fetchAll(full:string,inst:number,state:ItemState){
  const items:Item[]=[];
  let truncated=false;
  // Closed items: the most recently updated hundred are plenty.
  const pages=state==='open'?maxPages:1;
  for(let page=1;page<=pages;page++){
   const r=await app!.installationCall(inst,'GET',`/repos/${full}/issues?state=${state}&sort=updated&direction=desc&per_page=${perPage}&page=${page}`,undefined,8*1024*1024);
   if(r.status!==200||!Array.isArray(r.body))throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   for(const i of r.body as any[]){
    if(!Number.isSafeInteger(i?.number))continue;
    items.push({number:i.number,kind:i.pull_request?'pr':'issue',title:String(i.title??'').slice(0,300),
     labels:Array.isArray(i.labels)?i.labels.map((l:any)=>typeof l==='string'?l:l?.name).filter((n:unknown):n is string=>typeof n==='string').slice(0,30):[],
     author:typeof i.user?.login==='string'?i.user.login:null,
     url:typeof i.html_url==='string'&&i.html_url.startsWith('https://github.com/')?i.html_url:`https://github.com/${full}/${i.pull_request?'pull':'issues'}/${i.number}`,
     updated_at:typeof i.updated_at==='string'?i.updated_at:null,draft:i.draft===true,comments:Number.isSafeInteger(i.comments)?i.comments:0,state:i.state==='closed'?'closed':'open'});
   }
   if((r.body as unknown[]).length<perPage)break;
   if(page===pages)truncated=true;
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
  async list(repo:string,state:ItemState='open'){
   const p=project(repo);
   if(!app)throw new ItemsError('unavailable','This hub does not act as a GitHub App');
   const k=key(p.full_name,state);
   let c=cache.get(k);
   if(!c||now()-c.at>freshMs){
    let q=pending.get(k);
    if(!q){q=fetchAll(p.full_name,p.installation_id,state).finally(()=>pending.delete(k));pending.set(k,q)}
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
  // Adds `kinetic` (role omitted) or `kinetic:ROLE`; the webhook opens the task. When the label is
  // already there and no task of that role is live, it is taken off and put back, so the webhook asks
  // for the work again. before(): run once the item is known to be open, before the label is added.
  async give(repo:string,number:number,role?:string,before?:()=>void){
   const p=project(repo);
   need();
   if(role!==undefined&&(!isRoleName(role)||!roleExists(role,p.full_name)))throw new ItemsError('invalid',`No role ${role} for ${p.full_name}`);
   const item=await call(p.installation_id,'GET',`/repos/${p.full_name}/issues/${number}`);
   if(item.status!==200)throw new ItemsError('not-found',`No item #${number} in ${p.full_name}`);
   const i=item.body as any,kind:'pr'|'issue'=i?.pull_request?'pr':'issue';
   if(i?.state!=='open')throw new ItemsError('invalid',`${p.full_name}#${number} is closed`);
   const name=role??defaultRole[kind];
   if(role===undefined&&!roleExists(name,p.full_name))throw new ItemsError('invalid',`The default role for a ${kind==='pr'?'pull request':'issue'}, ${name}, is not defined`);
   const label=role===undefined?LABEL:`kinetic:${role}`;
   const labels:string[]=(i.labels??[]).map((l:any)=>typeof l==='string'?l:l?.name);
   const task=live(p.full_name,number,name);
   before?.();
   if(task===null&&labels.includes(label)){
    // Kinetic labels are letters, digits, dashes and one colon: safe in a path as they are.
    const r=await call(p.installation_id,'DELETE',`/repos/${p.full_name}/issues/${number}/labels/${label}`);
    if(r.status!==200&&r.status!==204&&r.status!==404)throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   }
   if(task===null||!labels.includes(label)){
    const r=await call(p.installation_id,'POST',`/repos/${p.full_name}/issues/${number}/labels`,{labels:[label]});
    if(r.status===404||r.status===410)throw new ItemsError('not-found',`No open item #${number} in ${p.full_name}`);
    if(r.status!==200&&r.status!==201)throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   }
   api.invalidate(p.full_name);
   return {repo:p.full_name,number,kind,role:name,label,...task!==null?{task}:{}};
  },
  // Removes the item's Kinetic labels (or only the one asking for role); the webhook cancels its live tasks.
  async withdraw(repo:string,number:number,role?:string){
   const p=project(repo);
   need();
   const now=await call(p.installation_id,'GET',`/repos/${p.full_name}/issues/${number}`);
   if(now.status!==200)throw new ItemsError('not-found',`No item #${number} in ${p.full_name}`);
   const kind:'pr'|'issue'=(now.body as any)?.pull_request?'pr':'issue';
   const labels=((now.body as any)?.labels??[]).map((l:any)=>typeof l==='string'?l:l?.name).filter((l:unknown):l is string=>typeof l==='string'&&isKineticLabel(l))
    .filter((l:string)=>role===undefined||l===`kinetic:${role}`||(l===LABEL&&defaultRole[kind]===role));
   const removed:string[]=[];
   for(const l of labels){
    const r=await call(p.installation_id,'DELETE',`/repos/${p.full_name}/issues/${number}/labels/${l}`);
    if(r.status===200||r.status===204||r.status===404)removed.push(l);
    else throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   }
   api.invalidate(p.full_name);
   return {repo:p.full_name,number,removed};
  },
  // One item whole, for the brain: its text, labels, comments (newest last) and, for a pull request,
  // its branches, size, changed files, reviews, checks and mergeability; with Kinetic's tasks for it.
  async get(repo:string,number:number){
   const p=project(repo);
   need();
   if(!Number.isSafeInteger(number)||number<1)throw new ItemsError('invalid','number is a positive integer');
   const full=p.full_name,inst=p.installation_id;
   const json=async(path:string,max?:number)=>{const r=await call(inst,'GET',`/repos/${full}${path}`,undefined,max);return r.status===200?r.body as any:null};
   const i=await json(`/issues/${number}`);
   if(!i)throw new ItemsError('not-found',`No item #${number} in ${full}`);
   const kind:'pr'|'issue'=i.pull_request?'pr':'issue';
   const clipText=(v:unknown,max:number)=>{const t=typeof v==='string'?v:'';return t.length>max?t.slice(0,max)+`\n… [${t.length-max} more characters]`:t};
   const total=Number.isSafeInteger(i.comments)?i.comments:0;
   // The newest 30 comments: the last page of 30 and, when it is short, the one before it.
   let comments:any[]=[];
   if(total>0){
    const last=Math.max(1,Math.ceil(total/30));
    comments=(await json(`/issues/${number}/comments?per_page=30&page=${last}`))??[];
    if(last>1&&comments.length<30)comments=[...((await json(`/issues/${number}/comments?per_page=30&page=${last-1}`))??[]),...comments].slice(-30);
   }
   const out:Record<string,unknown>={repo:full,number,kind,title:String(i.title??''),state:i.state==='closed'?'closed':'open',author:typeof i.user?.login==='string'?i.user.login:null,
    labels:(i.labels??[]).map((l:any)=>typeof l==='string'?l:l?.name).filter((n:unknown)=>typeof n==='string'),url:typeof i.html_url==='string'?i.html_url:`https://github.com/${full}/${kind==='pr'?'pull':'issues'}/${number}`,
    created_at:i.created_at??null,updated_at:i.updated_at??null,closed_at:i.closed_at??null,body:clipText(i.body,60_000),
    comments_total:total,comments:(Array.isArray(comments)?comments:[]).map(c=>({id:c.id,author:c.user?.login??null,created_at:c.created_at??null,url:c.html_url??null,
     kinetic:!!app&&c.performed_via_github_app?.id===app.appId,body:clipText(c.body,8000)}))};
   if(kind==='pr'){
    const pr=await json(`/pulls/${number}`);
    if(pr){
     const head=typeof pr.head?.sha==='string'?pr.head.sha:null;
     Object.assign(out,{draft:pr.draft===true,merged:pr.merged===true,merged_at:pr.merged_at??null,mergeable:typeof pr.mergeable==='boolean'?pr.mergeable:null,mergeable_state:pr.mergeable_state??null,
      head:{ref:pr.head?.ref??null,sha:head,repo:pr.head?.repo?.full_name??null},base:{ref:pr.base?.ref??null,sha:pr.base?.sha??null},
      diff:{additions:pr.additions??null,deletions:pr.deletions??null,changed_files:pr.changed_files??null,commits:pr.commits??null}});
     const files:any[]=[];
     for(let page=1;page<=3;page++){
      const f=await json(`/pulls/${number}/files?per_page=100&page=${page}`,8*1024*1024);
      if(!Array.isArray(f))break;
      files.push(...f);
      if(f.length<100)break;
     }
     out.files=files.map(f=>({path:f.filename,status:f.status,additions:f.additions,deletions:f.deletions}));
     out.files_truncated=files.length>=300;
     const reviews=await json(`/pulls/${number}/reviews?per_page=100`);
     out.reviews=(Array.isArray(reviews)?reviews:[]).slice(-30).map(r=>({id:r.id,author:r.user?.login??null,state:String(r.state??'').toLowerCase(),submitted_at:r.submitted_at??null,
      ...excerpt(r.body,2000)}));
     if(head){
      const runs=await json(`/commits/${head}/check-runs?per_page=100`);
      const status=await json(`/commits/${head}/status`);
      const list=(Array.isArray(runs?.check_runs)?runs.check_runs:[]).map((r:any)=>({name:String(r.name??''),status:r.status??null,conclusion:r.conclusion??null,url:r.html_url??null}));
      const statuses=(Array.isArray(status?.statuses)?status.statuses:[]).map((s:any)=>({name:String(s.context??''),status:'completed',conclusion:s.state==='pending'?null:s.state,url:s.target_url??null}));
      const all=[...list,...statuses];
      const done=Object.fromEntries(all.filter(r=>r.conclusion).map(r=>[r.name,String(r.conclusion)]));
      const st=checksState({sha:head,runs:done});
      out.checks={sha:head,state:all.some(r=>!r.conclusion)?'pending':st?.state??'none',failing:st?.failing??[],runs:all.slice(0,100)};
     }
    }
   }
   // Kinetic's tasks for this item, and the task a pull request of Kinetic's came from.
   out.tasks=db.query<Record<string,unknown>,[string,number]>(`SELECT id,role,state,priority,parent,pull_url,comment_url,created_at,ended_at,merged_at,closed_at,review_state FROM task
    WHERE lower(repo)=lower(?) AND number=? ORDER BY id DESC LIMIT 50`).all(full,number);
   const origin=db.query<{id:number,number:number,kind:string,role:string,state:string},[string,string]>(`SELECT id,number,kind,role,state FROM task WHERE lower(repo)=lower(?) AND parent IS NULL
    AND lower(pull_url)=lower(?) LIMIT 1`).get(full,`https://github.com/${full}/pull/${number}`);
   if(kind==='pr'&&origin)out.result_of={task:origin.id,number:origin.number,kind:origin.kind,role:origin.role,state:origin.state};
   const pend=db.query<{role:string,priority:number},[string,number]>('SELECT role,priority FROM pending_priority WHERE repo=lower(?) AND number=?').all(full,number);
   if(pend.length)out.pending_priority=pend;
   return out;
  },
  // Posts a comment as the App. Text cannot mention a team or more than a few people at once, or close the comment early.
  async comment(repo:string,number:number,text:string){
   const p=project(repo);
   need();
   if(typeof text!=='string'||!text.trim()||text.length>16*1024)throw new ItemsError('invalid','text is 1 to 16384 characters');
   const r=await call(p.installation_id,'POST',`/repos/${p.full_name}/issues/${number}/comments`,{body:coordinatorBody(text)});
   if(r.status===404||r.status===410)throw new ItemsError('not-found',`No item #${number} in ${p.full_name}`);
   if(r.status!==201&&r.status!==200)throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   const b=r.body as any;
   return {repo:p.full_name,number,id:b?.id??null,url:typeof b?.html_url==='string'?b.html_url:null};
  },
  invalidate:(repo:string)=>{for(const st of ['open','closed','all'] as const)cache.delete(key(repo,st))},
 };
 return api;
}
export type ProjectItems=ReturnType<typeof projectItems>;
