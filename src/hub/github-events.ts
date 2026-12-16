import {createHmac,timingSafeEqual} from 'node:crypto';
import {isRepo,isRoleName} from '../shared/bus';
import {Refused,type Coordinator,type Opening} from './coordinator';
import type {GitHubApp} from './github-app';
import {readText} from './http';
import {applyRepos,dropInstallation,listProjects,syncProjects} from './registry';
import {ITEM_EVENTS,itemEvents} from './item-events';
import type {Store} from './store';
import type {Rules,RuleItem} from './rules';

// Where tasks come from: the GitHub App's webhooks, verified with the webhook
// secret, and one reconciliation pass at start-up. A label `kinetic` opens a
// task with the default role for its kind (review for a pull request, fix for
// an issue); `kinetic:NAME` opens one with role NAME. A new head supersedes a
// pull request's live tasks; unlabelling or closing cancels them. Nothing polls.
// Every issue, pull request, comment, review and check of a project is also
// recorded for the brain, labelled or not (item-events.ts).

export const LABEL='kinetic';
export const defaultRole={pr:'review',issue:'fix'} as const;
export const webhookLimit=5*1024*1024;
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;
const posInt=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>0;
const PAGE=100,MAX_PAGES=10;

export function roleFor(label:unknown,kind:'pr'|'issue'):string|null{
 if(label===LABEL)return defaultRole[kind];
 const m=typeof label==='string'?/^kinetic:(.+)$/.exec(label):null;
 return m&&isRoleName(m[1])?m[1]:null;
}
export const sign=(secret:string,body:string)=>'sha256='+createHmac('sha256',secret).update(body).digest('hex');
export function verifySignature(secret:string,body:string,header:string|null){
 if(!header||!/^sha256=[0-9a-f]{64}$/.test(header))return false;
 return timingSafeEqual(Buffer.from(sign(secret,body)),Buffer.from(header));
}

// The labels' colour: Kinetic's amber.
export const LABEL_COLOR='f5a524';
export function githubEvents(store:Store,coord:Coordinator,app:GitHubApp|null,secret:string|undefined,log:(line:Record<string,unknown>)=>void=()=>{},
 // an issue or pull request changed on GitHub (the board's project lists); listed: whether the list itself changed
 onItem:(repo:string,listed:boolean)=>void=()=>{},
 // pipeline rules (rules.ts): what to open when something happens to an item
 rules:Rules|null=null){
 const {db}=store;
 const items=itemEvents(store,coord,app,log);
 const reply=(status:number,value:unknown={})=>Response.json(value,{status,headers:{'cache-control':'no-store'}});
 const labelsOf=(item:Record<string,any>)=>Array.isArray(item.labels)?item.labels.map((l:any)=>typeof l==='string'?l:l?.name):[];
 const roles=(item:Record<string,any>,kind:'pr'|'issue')=>[...new Set(labelsOf(item).map((l:unknown)=>roleFor(l,kind)).filter((r:string|null):r is string=>r!==null))];
 const active=(repoId:unknown)=>posInt(repoId)&&!!db.query('SELECT 1 FROM projects WHERE repo_id=? AND active=1').get(repoId);

 function changed({added,removed}:{added:string[],removed:string[]}){
  for(const r of removed)coord.removeProject(r);
  for(const r of added){coord.addProject(r);void reconcileProject(r).catch(e=>log({level:'error',job:'reconcile',repo:r,error:String((e as Error)?.message??e).slice(0,300)}))}
 }
 // A repository the hub has not registered yet, seen in a webhook of an installation: the installation is consent.
 function admit(payload:Record<string,any>){
  const repo=record(payload.repository),inst=record(payload.installation);
  if(!repo||!posInt(repo.id)||!isRepo(repo.full_name))return false;
  if(active(repo.id))return true;
  if(!inst||!posInt(inst.id)||repo.private!==false||repo.archived===true)return false;
  const diff=applyRepos(db,inst.id,[{id:repo.id,full_name:repo.full_name,private:false}],true,store.now());
  for(const r of diff.added)coord.addProject(r);
  return true;
 }

 function openFor(o:Omit<Opening,'role'>,names:string[]){
  const opened:number[]=[];
  for(const role of names){
   if(!coord.role(role,o.repo)){log({level:'warn',job:'intake',repo:o.repo,number:o.number,missingRole:role});continue}
   try{opened.push(coord.open({...o,role}).id)}
   catch(e){if(!(e instanceof Refused&&e.code==='stale'))throw e;log({level:'info',job:'intake',repo:o.repo,number:o.number,role,skipped:e.message})}
  }
  return opened;
 }
 function pullOpening(repo:string,pr:Record<string,any>):Omit<Opening,'role'>|null{
  const head=record(pr.head),base=record(pr.base);
  if(!posInt(pr.number)||typeof head?.sha!=='string'||typeof base?.ref!=='string')return null;
  const sameRepo=record(head.repo)?.id!==undefined&&record(head.repo)?.id===record(base.repo)?.id;
  return {repo,kind:'pr',number:pr.number,ref:head.sha,base:base.ref,target:sameRepo&&typeof head.ref==='string'?head.ref:base.ref,
   title:String(pr.title??'').slice(0,1024)||`${repo}#${pr.number}`,body:typeof pr.body==='string'?pr.body:null,authorId:posInt(pr.user?.id)?pr.user.id:null};
 }
 async function issueOpening(repo:string,issue:Record<string,any>,defaultBranch:string,inst:number|null):Promise<Omit<Opening,'role'>|null>{
  if(!posInt(issue.number))return null;
  // The commit to start from: the default branch as it is now, so the final patch applies to a known commit.
  let ref=defaultBranch;
  if(app&&inst)try{
   const c=record(await app.installationJson(inst,`/repos/${repo}/commits/${defaultBranch}`));
   if(typeof c?.sha==='string'&&/^[0-9a-f]{40}$/.test(c.sha))ref=c.sha;
  }catch(e){log({level:'warn',job:'intake',repo,number:issue.number,error:String((e as Error)?.message??e).slice(0,200)})}
  return {repo,kind:'issue',number:issue.number,ref,base:defaultBranch,target:defaultBranch,
   title:String(issue.title??'').slice(0,1024)||`${repo}#${issue.number}`,body:typeof issue.body==='string'?issue.body:null,authorId:posInt(issue.user?.id)?issue.user.id:null};
 }

 async function event(name:string,p:Record<string,any>){
  const action=p.action,repo=record(p.repository)?.full_name;
  if(name==='installation'){
   const inst=record(p.installation);
   if(!inst||!posInt(inst.id))return 'ignored';
   if(action==='deleted'||action==='suspend'){for(const r of dropInstallation(db,inst.id))coord.removeProject(r);return 'removed'}
   if(action==='created'&&Array.isArray(p.repositories)){changed(applyRepos(db,inst.id,p.repositories,true,store.now()));return 'added'}
   if(app){const s=await syncProjects(db,app,store.now());changed(s);return 'synced'}
   return 'ignored';
  }
  if(name==='installation_repositories'){
   const inst=record(p.installation);
   if(!inst||!posInt(inst.id))return 'ignored';
   const added=applyRepos(db,inst.id,Array.isArray(p.repositories_added)?p.repositories_added:[],true,store.now());
   const removed=applyRepos(db,inst.id,Array.isArray(p.repositories_removed)?p.repositories_removed:[],false,store.now());
   changed({added:added.added,removed:[...added.removed,...removed.removed]});
   return 'updated';
  }
  if(!ITEM_EVENTS.includes(name))return 'ignored';
  if(!isRepo(repo)||!admit(p))return 'not-a-project';
  const noted=await items.handle(name,p);
  if(name!=='pull_request'&&name!=='issues')return noted;
  const kind=name==='pull_request'?'pr':'issue';
  const item=record(kind==='pr'?p.pull_request:p.issue);
  if(!item||!posInt(item.number))return 'ignored';
  if(action==='closed')return `cancelled ${coord.cancelItem(repo,item.number,'closed')}`;
  if(action==='unlabeled'){
   const role=roleFor(record(p.label)?.name,kind);
   return role?`cancelled ${coord.cancelItem(repo,item.number,'unlabeled',role)}`:'ignored';
  }
  if(!['labeled','opened','reopened','ready_for_review','synchronize'].includes(action))return 'ignored';
  // A webhook GitHub sent before a newer head arrived (delivered late): its head is not the pull
  // request's any more. A push it reports was already handled; anything else it asks for is done at
  // the head the hub knows.
  let it=item;
  if(kind==='pr'){
   const head=items.head(repo,item.number);
   if(head&&typeof item.head?.sha==='string'&&head!==item.head.sha){
    if(action==='synchronize')return `${noted}; older head ${String(item.head.sha).slice(0,12)}, at ${head.slice(0,12)} already`;
    it={...item,head:{...item.head,sha:head}};
   }
  }
  const ruled=await ruleEvent(kind,action,p,it,repo);
  const labelled=await labelEvent(kind,action,p,it,repo);
  return ruled?`${labelled}; ${ruled}`:labelled;
 }
 // Kinetic's own pull request: on a kinetic/task-N branch of the repository, or one a task's pull_url names.
 const kineticPull=(repo:string,pr:Record<string,any>)=>{
  const head=record(pr.head),base=record(pr.base);
  const own=typeof head?.ref==='string'&&/^kinetic\/task-[1-9]\d{0,14}$/.test(head.ref)   // publish.ts, branchName
   &&record(head.repo)?.id!==undefined&&record(head.repo)?.id===record(base?.repo)?.id;
  return own||coord.tasksForPull(repo,pr.number).length>0;
 };
 const ruleItem=(kind:'pr'|'issue',item:Record<string,any>,o:Omit<Opening,'role'>):RuleItem=>({repo:o.repo,kind,number:o.number,head:kind==='pr'?o.ref:null,
  base:kind==='pr'?o.base??null:null,draft:item.draft===true,bot:record(item.user)?.type==='Bot'||String(record(item.user)?.login??'').endsWith('[bot]'),
  labels:labelsOf(item).filter((l:unknown):l is string=>typeof l==='string'),url:typeof item.html_url==='string'?item.html_url:null,opening:o});
 // What the rules of the project open for this webhook (rules.ts). A new head first makes earlier results stale.
 async function ruleEvent(kind:'pr'|'issue',action:string,p:Record<string,any>,item:Record<string,any>,repo:string):Promise<string|null>{
  if(!rules||item.state!=='open')return null;
  if(kind==='pr'&&action==='synchronize'&&typeof item.head?.sha==='string')rules.headMoved(repo,item.number,item.head.sha);
  const label=typeof record(p.label)?.name==='string'?String(p.label.name):null;
  const triggers=kind==='pr'?[
   ...['opened','reopened','ready_for_review'].includes(action)?['pull_request.opened']:[],
   ...action==='synchronize'?['pull_request.synchronize']:[],
   ...['opened','reopened','ready_for_review','synchronize'].includes(action)&&kineticPull(repo,item)?['pull_request.kinetic']:[],
   ...action==='labeled'&&label?[`pull_request.labeled:${label}`]:[],
  ]:action==='labeled'&&label?[`issue.labeled:${label}`]:[];
  if(!triggers.length||!rules.wants(repo,triggers))return null;
  const o=kind==='pr'?pullOpening(repo,item):await issueOpening(repo,item,String(record(p.repository)?.default_branch??'main'),record(p.installation)?.id??null);
  if(!o)return null;
  const fired=await rules.fire(triggers,ruleItem(kind,item,o));
  return fired.length?`rules ${fired.map(f=>`${f.rule}:${f.opened.join(',')||'-'}`).join(' ')}`:null;
 }
 // Kinetic's labels: kinetic and kinetic:ROLE ask for a role's work.
 async function labelEvent(kind:'pr'|'issue',action:string,p:Record<string,any>,item:Record<string,any>,repo:string){
  if(item.state!=='open'||item.draft===true)return 'ignored';
  // A label just added asks for that role's work, even if it was done before. Anything else (a new
  // push, reopening, adding an unrelated label) does not redo finished work.
  const added=action==='labeled'?roleFor(record(p.label)?.name,kind):null;
  if(action==='labeled'&&!added)return 'ignored';
  let names=added?[added]:roles(item,kind);
  if(!names.length)return 'ignored';
  const o=kind==='pr'?pullOpening(repo,item):await issueOpening(repo,item,String(record(p.repository)?.default_branch??'main'),record(p.installation)?.id??null);
  if(!o)return 'ignored';
  if(!added)names=names.filter(r=>!finished(repo,item.number,r,kind==='pr'?o.ref:null));
  return names.length?`opened ${openFor(o,names).join(',')}`:'ignored';
 }

 async function list(inst:number,path:string):Promise<any[]>{
  const all:any[]=[];
  for(let page=1;page<=MAX_PAGES;page++){
   const items=await app!.installationJson(inst,`${path}${path.includes('?')?'&':'?'}per_page=${PAGE}&page=${page}`);
   if(!Array.isArray(items))throw Error('Invalid list response');
   all.push(...items);
   if(items.length<PAGE)break;
  }
  return all;
 }
 // The labels maintainers use to ask for work: `kinetic`, and `kinetic:ROLE` for every hub-wide role
 // and every role of this project. The hub creates the missing ones, so a project needs nothing but the installation.
 const wanted=(repo:string)=>['kinetic',...new Set(coord.roles(repo).map(r=>`kinetic:${r.name}`))];
 async function ensureLabels(inst:number,repo:string,have:string[],only?:string[]){
  if(!app)return 0;
  const lower=new Set(have.map(n=>n.toLowerCase()));let made=0;
  for(const name of only??wanted(repo)){
   if(lower.has(name.toLowerCase()))continue;
   const role=name==='kinetic'?null:name.slice('kinetic:'.length);
   const r=await app.installationCall(inst,'POST',`/repos/${repo}/labels`,{name,color:LABEL_COLOR,
    description:role?`Kinetic agents work on this with the ${role} role`:'Kinetic agents work on this (review for a pull request, fix for an issue)'});
   if(r.status===201)made++;
   else if(r.status!==422)log({level:'warn',job:'labels',repo,label:name,status:r.status});
  }
  if(made)log({level:'info',job:'labels',repo,created:made});
  return made;
 }
 // A new role gets its label in every project, or in its own project only.
 store.listen(e=>{
  if(e.type!=='role.defined'||!app)return;
  const project=typeof e.data?.project==='string'?e.data.project.toLowerCase():null;
  for(const p of listProjects(db))if(!project||p.fullName.toLowerCase()===project)void ensureLabels(p.installationId,p.fullName,[],[`kinetic:${e.subject}`]).catch(err=>log({level:'error',job:'labels',repo:p.fullName,error:String((err as Error)?.message??err).slice(0,300)}));
 });
 // A pull request Kinetic just opened: its rules need not wait for GitHub's webhook (which follows, and opens nothing twice).
 store.listen(e=>{
  if(e.type!=='task.published'||e.data?.kind!=='pull_request'||!rules||!app)return;
  const m=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d{1,9})$/.exec(String(e.data.url??''));
  if(!m||!rules.wants(m[1]!,['pull_request.kinetic','pull_request.opened']))return;
  const repo=m[1]!,number=Number(m[2]);
  const inst=listProjects(db).find(p=>p.fullName.toLowerCase()===repo.toLowerCase())?.installationId;
  if(!inst)return;
  void (async()=>{
   const pr=record(await app.installationJson(inst,`/repos/${repo}/pulls/${number}`));
   if(!pr||pr.state!=='open')return;
   const head=items.observe(repo,pr);
   const o=pullOpening(repo,head?{...pr,head:{...pr.head,sha:head}}:pr);
   if(o)await rules.fire(['pull_request.kinetic','pull_request.opened'],ruleItem('pr',pr,o));
  })().catch(err=>log({level:'error',job:'rules',repo,number,error:String((err as Error)?.message??err).slice(0,300)}));
 });
 // Whether a label that stays on an item still asks for a role's work (a push, reopening, the
 // reconciliation at start): done for an issue at all; for a pull request at this head, or at a head the
 // role's own correction made, or ever by a task of the role that wrote a patch there. A writer is asked
 // again only explicitly (the label added again, item_give, a rule), so a persistent label never replays
 // corrections, its own or a skipped one's, push after push. A role that writes nothing (a review) runs
 // again at each new head. (A task that opened its own pull request before corrections existed is a writer too.)
 const finished=(repo:string,number:number,role:string,ref:string|null)=>!!db.query(
  `SELECT 1 FROM task WHERE lower(repo)=lower(?1) AND number=?2 AND role=?3 AND parent IS NULL AND state='done'${ref?" AND (ref=?4 OR correction_sha=?4 OR patch<>'' OR correction IS NOT NULL OR pull_url IS NOT NULL)":''} LIMIT 1`)
  .get(...(ref?[repo,number,role,ref]:[repo,number,role]) as [string,number,string]);
 // Opens tasks for a project's labelled open items, and cancels live tasks whose label or item is gone.
 async function reconcileProject(repo:string){
  if(!app)return {opened:0,cancelled:0};
  const project=listProjects(db).find(p=>p.fullName.toLowerCase()===repo.toLowerCase());
  if(!project)return {opened:0,cancelled:0};
  const inst=project.installationId;
  const all=(await list(inst,`/repos/${project.fullName}/labels`)).map(l=>l?.name).filter((n:unknown):n is string=>typeof n==='string');
  await ensureLabels(inst,project.fullName,all);
  const labels=all.filter(n=>roleFor(n,'pr')!==null);
  const seen=new Set<string>();let opened=0;
  const info=record(await app.installationJson(inst,`/repos/${project.fullName}`));
  const defaultBranch=typeof info?.default_branch==='string'?info.default_branch:'main';
  const labelled=new Map<number,Record<string,any>>();
  for(const label of labels)for(const i of await list(inst,`/repos/${project.fullName}/issues?labels=${label}&state=open`))if(posInt(i?.number))labelled.set(i.number,i);
  for(const item of labelled.values()){
   const kind=item.pull_request?'pr':'issue';
   let o:Omit<Opening,'role'>|null;
   if(kind==='pr'){
    const pr=record(await app.installationJson(inst,`/repos/${project.fullName}/pulls/${item.number}`));
    if(!pr||pr.state!=='open'||pr.draft===true)continue;
    o=pullOpening(project.fullName,{...pr,labels:item.labels});
    // What GitHub answered may predate a push a webhook told meanwhile: the newer head stands.
    const head=items.observe(project.fullName,pr);
    if(o&&head)o={...o,ref:head};
   }else o=await issueOpening(project.fullName,item,defaultBranch,inst);
   if(!o)continue;
   const names=roles(item,kind);
   for(const r of names)seen.add(`${item.number} ${r}`);
   // Work already finished stays finished across restarts: an issue once per label, a pull request once per head.
   // Labelling again (a webhook) asks for it anew.
   opened+=openFor(o,names.filter(r=>!finished(project.fullName,item.number,r,kind==='pr'?o.ref:null))).length;
  }
  let cancelled=0;
  for(const t of db.query<{number:number,role:string},[string]>("SELECT DISTINCT number,role FROM task WHERE lower(repo)=lower(?) AND parent IS NULL AND state IN ('open','assigned','waiting')").all(project.fullName))
   if(!seen.has(`${t.number} ${t.role}`))cancelled+=coord.cancelItem(project.fullName,t.number,'no longer labelled',t.role);
  return {opened,cancelled};
 }

 return {
  async handle(req:Request):Promise<Response>{
   if(req.method!=='POST')return reply(405,{error:'method'});
   if(!secret)return reply(503,{error:'webhooks are not configured'});
   const body=await readText(req,webhookLimit);
   if(body===null)return reply(413,{error:'too-large'});
   if(!verifySignature(secret,body,req.headers.get('x-hub-signature-256')))return reply(401,{error:'signature'});
   const name=req.headers.get('x-github-event')??'';
   if(name==='ping')return reply(200,{ok:true});
   let payload:Record<string,any>|null;
   try{payload=record(JSON.parse(body))}catch{payload=null}
   if(!payload)return reply(400,{error:'json'});
   const result=await event(name,payload);
   const repo=record(payload.repository)?.full_name;
   if(ITEM_EVENTS.includes(name)&&isRepo(repo))onItem(repo,name==='issues'||name==='pull_request'||name==='issue_comment');
   log({level:'info',webhook:name,action:payload.action??null,delivery:req.headers.get('x-github-delivery'),result});
   return reply(200,{ok:true,result});
  },
  // Once at start-up: the registry, then every project's labelled items.
  async reconcile(){
   if(!app)return null;
   const sync=await syncProjects(db,app,store.now());
   changed({added:[],removed:sync.removed});
   for(const r of sync.added)coord.addProject(r);
   let opened=0,cancelled=0,failed=0;
   for(const p of listProjects(db)){
    try{const r=await reconcileProject(p.fullName);opened+=r.opened;cancelled+=r.cancelled}
    catch(e){failed++;log({level:'error',job:'reconcile',repo:p.fullName,error:String((e as Error)?.message??e).slice(0,300)})}
   }
   return {projects:sync.active,added:sync.added.length,removed:sync.removed.length,opened,cancelled,failed};
  },
  reconcileProject,
 };
}
