import {createHmac,timingSafeEqual} from 'node:crypto';
import {isRepo,isRoleName} from '../shared/bus';
import {Refused,type Coordinator,type Opening,type Task} from './coordinator';
import type {GitHubApp} from './github-app';
import {readText} from './http';
import {applyRepos,dropInstallation,isPaused,listProjects,syncProjects,type ProjectsDefault} from './registry';
import {ITEM_EVENTS,itemEvents} from './item-events';
import type {Store} from './store';
import {isReview,type Rules,type RuleItem} from './rules';
import {publishedWriter} from './drafts';

// Where tasks come from: the GitHub App's webhooks, verified with the webhook
// secret, and one reconciliation pass at start-up. A label `kinetic` opens a
// task with the default role for its kind (review for a pull request, fix for
// an issue); `kinetic:NAME` opens one with role NAME. A new head supersedes a
// pull request's live tasks; unlabelling or closing cancels them. Nothing polls.
// Every issue, pull request, comment, review and check of a project is also
// recorded for the lead, labelled or not (item-events.ts). A paused project
// (registry.ts) records its webhooks the same but opens nothing and gets no
// labels; closing or unlabelling still cancels its live work.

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
 rules:Rules|null=null,
 // Whether a repository the App newly reaches starts active or paused (KINETIC_HUB_PROJECTS_DEFAULT).
 projectsDefault:ProjectsDefault='active'){
 const {db}=store;
 const startPaused=projectsDefault==='paused';
 const paused=(repo:string)=>isPaused(db,repo);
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
  const diff=applyRepos(db,inst.id,[{id:repo.id,full_name:repo.full_name,private:false}],true,store.now(),startPaused);
  for(const r of diff.added)coord.addProject(r);
  return true;
 }

 function openFor(o:Omit<Opening,'role'>,names:string[]){
  const opened:number[]=[];
  if(names.length&&paused(o.repo)){log({level:'info',job:'intake',repo:o.repo,number:o.number,skipped:'paused'});return opened}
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
   if(action==='created'&&Array.isArray(p.repositories)){changed(applyRepos(db,inst.id,p.repositories,true,store.now(),startPaused));return 'added'}
   if(app){const s=await syncProjects(db,app,store.now(),startPaused);changed(s);return 'synced'}
   return 'ignored';
  }
  if(name==='installation_repositories'){
   const inst=record(p.installation);
   if(!inst||!posInt(inst.id))return 'ignored';
   const added=applyRepos(db,inst.id,Array.isArray(p.repositories_added)?p.repositories_added:[],true,store.now(),startPaused);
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
   if(!role)return 'ignored';
   // A writer label on a draft's pull request asked for work on the draft's issue (drafts.ts).
   const onIssue=publishedWriter(db,{repo,kind,number:item.number,role});
   return `cancelled ${coord.cancelItem(repo,item.number,'unlabeled',role)+(onIssue?coord.cancelItem(onIssue.repo,onIssue.number,'unlabeled',role):0)}`;
  }
  if(!['labeled','opened','reopened','ready_for_review','synchronize'].includes(action))return 'ignored';
  // Paused: recorded above, nothing opens. A new head still makes results at older heads stale.
  if(paused(repo)){
   if(kind==='pr'&&action==='synchronize'&&typeof item.head?.sha==='string')rules?.headMoved(repo,item.number,item.head.sha);
   return `${noted}; paused`;
  }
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
 // still: asked after each await, right before anything opens; false opens nothing more (a start-up's
 // replay a webhook has overtaken, missedPush). Webhooks pass none.
 async function ruleEvent(kind:'pr'|'issue',action:string,p:Record<string,any>,item:Record<string,any>,repo:string,still?:()=>boolean):Promise<string|null>{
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
  if(!o||(still&&!still()))return null;
  const fired=await rules.fire(triggers,ruleItem(kind,item,o),still);
  return fired.length?`rules ${fired.map(f=>`${f.rule}:${f.opened.join(',')||'-'}`).join(' ')}`:null;
 }
 // Kinetic's labels: kinetic and kinetic:ROLE ask for a role's work.
 async function labelEvent(kind:'pr'|'issue',action:string,p:Record<string,any>,item:Record<string,any>,repo:string,still?:()=>boolean){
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
  if(still&&!still())return 'ignored';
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
  // A paused project gets its labels when it is turned on (reconcileProject).
  if(!app||paused(repo))return 0;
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
 // A persistent label requests a review once per head. A stray patch (even a
 // published correction) cannot turn a reviewer into a one-shot writer. Keep
 // the no-replay guard for writers, including skipped and legacy writes.
 const finished=(repo:string,number:number,role:string,ref:string|null)=>{
  const done="FROM task WHERE lower(repo)=lower(?1) AND number=?2 AND role=?3 AND parent IS NULL AND state='done'";
  if(!ref)return !!db.query(`SELECT 1 ${done} LIMIT 1`).get(repo,number,role);
  return db.query<Pick<Task,'ref'|'role'>,[string,number,string,string]>(
   `SELECT ref,role ${done} AND (ref=?4 OR correction_sha=?4 OR patch<>'' OR correction IS NOT NULL OR pull_url IS NOT NULL)`)
   .all(repo,number,role,ref).some(t=>t.ref===ref||!isReview(t.role));
 };
 // A live task the label listings did not account for, asked of GitHub for its item as it is now
 // (the listings may lag, or a label may have been added since): {why} ends it, {item} is the item
 // read to decide further (moved and kept), null keeps it. Unreadable (throw, or a status other than
 // 200/404/410, or a redirect transferred does not confirm) keeps it; 404/410 is 'gone'; an issue
 // moved to another repository is 'transferred'; not open is 'closed'. A task kept because its item could not be read is checked
 // again at the next start-up. A redirect is never followed: the token stays with this request.
 async function current(inst:number,repo:string,repoId:number,t:{id:number,kind:string,number:number}):Promise<{why:string}|{item:Record<string,any>}|null>{
  let r:{status:number,body:unknown,location?:string|null};
  try{r=await app!.installationCall(inst,'GET',`/repos/${repo}/${t.kind==='pr'?'pulls':'issues'}/${t.number}`,undefined,undefined,{redirect:'report'})}
  catch(e){log({level:'warn',job:'reconcile',repo,number:t.number,task:t.id,error:String((e as Error)?.message??e).slice(0,200)});return null}
  if(r.status===404||r.status===410)return {why:'gone'};
  if(t.kind==='issue'&&transferred(r,repoId))return {why:'transferred'};
  const item=record(r.body);
  if(r.status!==200||!item){log({level:'warn',job:'reconcile',repo,number:t.number,task:t.id,status:r.status});return null}
  return {item};
 }
 // An issue GitHub confirms was transferred out of the repository (repoId): a 301 whose target (the
 // Location header, and the body's url if it has one, the same) is the API's own
 // /repositories/ID/issues/N with another repository's ID. A 301 to this repository's ID is a rename of
 // the repository (or of its owner), not of the issue; any other 3xx, a target elsewhere or two that
 // disagree prove nothing. Only those confirmed are true; the rest is unreadable and keeps the task.
 function transferred(r:{status:number,body:unknown,location?:string|null},repoId:number):boolean{
  if(r.status!==301||!posInt(repoId))return false;
  const url=record(r.body)?.url;
  const location=typeof r.location==='string'?r.location:null,said=typeof url==='string'?url:null;
  const target=location??said;
  if(!target||(location!==null&&said!==null&&location!==said))return false;
  let u:URL;
  try{u=new URL(target)}catch{return false}
  if(u.origin!=='https://api.github.com'||u.search||u.hash||u.username||u.password)return false;
  const m=/^\/repositories\/([1-9]\d{0,15})\/issues\/([1-9]\d{0,15})$/.exec(u.pathname);
  if(!m)return false;
  const to=Number(m[1]);
  return Number.isSafeInteger(to)&&to!==repoId;
 }
 // Why a live task on an open item is to end, null keeps it: a task a pipeline rule opened
 // (rule_task) is kept, as it was never owned by a label, so labels and draft are not checked for
 // it; no label for the role is 'no longer labelled'; a draft pull request is 'draft'. Webhooks
 // differ (see event): removing a label cancels that role's tasks, rule tasks included, as
 // 'unlabeled', and converted_to_draft or a deleted issue cancels nothing.
 function staleReason(repo:string,t:{id:number,kind:string,number:number,role:string},item:Record<string,any>):string|null{
  if(db.query('SELECT 1 FROM rule_task WHERE repo=lower(?) AND number=? AND role=? AND task=?').get(repo,t.number,t.role,t.id))return null;
  // Work on a published draft may have been asked for with a label on its pull request (drafts.ts, publishedWriter).
  if(t.kind==='issue'&&db.query("SELECT 1 FROM task JOIN draft d ON d.id=task.draft WHERE task.id=? AND d.state='published'").get(t.id))return null;
  if(!roles(item,t.kind==='pr'?'pr':'issue').includes(t.role))return 'no longer labelled';
  return t.kind==='pr'&&item.draft===true?'draft':null;
 }
 // A pull request that got a new head while the hub was down: what the synchronize webhook it
 // missed would have done (event), once per pull request and start-up. Its row takes the new head,
 // results finished on older heads are marked stale (rules.ts, headMoved), the rules listening for
 // pull_request.synchronize (and pull_request.kinetic, on Kinetic's own) open their roles at the new
 // head, and so do its kinetic labels for work not done there yet; each supersedes the live task of
 // its role at the old head. Rules and coord.open never open the same (item, role, head) twice, so
 // a start-up again opens nothing more. A live task nothing opened over keeps running, as after a
 // live push, and its result is marked stale when it finishes. Returns how many tasks it opened, or
 // null when nothing was replayed.
 // knew: the head the hub knew before GitHub was asked. A webhook about the item since (the row's head
 // is no longer knew) knows more than the answer, so nothing is replayed. The answer is recorded like
 // any read of the API (items.observe): a head only moves forward, so an answer no newer than the head
 // the hub knows (GitHub's updated_at) replays nothing either. A webhook arriving while the replay
 // awaits (a rule's changed files) moves the row off this head, after which the replay opens nothing
 // more, in rules or by label, and so cannot supersede the webhook's work at the newer head.
 async function missedPush(repo:string,pr:Record<string,any>,knew:string|null,overtaken:()=>boolean):Promise<number|null>{
  const head=String(pr.head.sha);
  const now=()=>items.head(repo,pr.number);
  if(now()!==knew)return null;
  const at=()=>coord.liveTasks(repo,pr.number).filter(t=>t.ref===head).length;
  const had=at();
  if(items.observe(repo,pr)!==head)return null;
  const still=()=>now()===head&&!overtaken();
  if(rules)await ruleEvent('pr','synchronize',{},pr,repo,still);
  await labelEvent('pr','synchronize',{},pr,repo,still);
  const opened=Math.max(0,at()-had);
  log({level:'info',job:'reconcile',repo,number:pr.number,head,moved:true,opened});
  return opened;
 }
 // Opens tasks for a project's labelled open items, and cancels live tasks whose label or item is
 // gone (staleReason).
 async function reconcileProject(repo:string){
  if(!app)return {opened:0,cancelled:0};
  const project=listProjects(db).find(p=>p.fullName.toLowerCase()===repo.toLowerCase());
  if(!project)return {opened:0,cancelled:0};
  // Paused: nothing is taken in and no label made (openFor, ensureLabels); the scan only ends live
  // work whose label or item went away, so without live work GitHub is not asked at all.
  if(paused(project.fullName)&&!db.query("SELECT 1 FROM task WHERE lower(repo)=lower(?) AND parent IS NULL AND state IN ('open','assigned','waiting')").get(project.fullName))return {opened:0,cancelled:0};
  const inst=project.installationId;
  // The live tasks as the scan starts: only these can be found stale by it. A task a webhook opens
  // while the scan runs (a label added meanwhile) knows more than the listings below.
  const before=db.query<{id:number},[string]>("SELECT id FROM task WHERE lower(repo)=lower(?) AND parent IS NULL AND state IN ('open','assigned','waiting')").all(project.fullName).map(t=>t.id);
  // A same-head label webhook may reuse the very same assigned task. Check
  // event order, not task identity or wall time. Earlier deliveries do not
  // protect work against a later, genuine removal with no webhook. Only a
  // webhook that can itself open or end work overtakes the scan: an edit, an
  // assignment or a review request does not, so it neither hides labelled work
  // nor postpones a genuine removal to the next start-up (a head it moves is
  // caught by the head checks below).
  const changedSince=db.query(`SELECT 1 FROM event WHERE seq>? AND subject=? COLLATE NOCASE
   AND (type IN ('item.opened','item.closed') OR (type='item.updated' AND json_extract(data,'$.action')
    IN ('labeled','unlabeled','synchronize','ready_for_review','converted_to_draft'))) LIMIT 1`);
  const watch=(number:number,since=store.head())=>()=>!!changedSince.get(since,project.fullName+'#'+number);
  const all=(await list(inst,`/repos/${project.fullName}/labels`)).map(l=>l?.name).filter((n:unknown):n is string=>typeof n==='string');
  await ensureLabels(inst,project.fullName,all);
  const labels=all.filter(n=>roleFor(n,'pr')!==null);
  const seen=new Set<string>();let opened=0;
  const info=record(await app.installationJson(inst,`/repos/${project.fullName}`));
  const defaultBranch=typeof info?.default_branch==='string'?info.default_branch:'main';
  const listed=new Map<number,Record<string,any>>();
  const listingStart=store.head();
  for(const label of labels)for(const i of await list(inst,`/repos/${project.fullName}/issues?labels=${label}&state=open`))if(posInt(i?.number))listed.set(i.number,i);
  // Pull requests found at a new head (missedPush), each handled once.
  const moved=new Set<number>();
  for(const item of listed.values()){
   const overtaken=watch(item.number,listingStart);
   if(overtaken())continue;
   const kind=item.pull_request?'pr':'issue';
   let o:Omit<Opening,'role'>|null;
   if(kind==='pr'){
    const knew=items.head(project.fullName,item.number);
    const pr=record(await app.installationJson(inst,`/repos/${project.fullName}/pulls/${item.number}`));
    if(!pr||overtaken()||items.outdated(project.fullName,pr)||pr.state!=='open'||pr.draft===true)continue;
    // A listing discovers the PR; its own GET decides which roles still apply.
    if(Array.isArray(pr.labels))item.labels=pr.labels;
    o=pullOpening(project.fullName,{...pr,labels:item.labels});
    // A webhook told the hub of another head while GitHub was being asked: it knows more than this
    // answer, and has opened (or superseded) what that head needs. Nothing here acts on the older
    // answer, and the item's tasks are left to that webhook rather than checked against it below.
    const now=items.head(project.fullName,item.number);
    if(o&&now!==knew&&now!==o.ref){
     for(const t of coord.liveTasks(project.fullName,item.number))seen.add(`${item.number} ${t.role}`);
     for(const r of roles(item,kind))seen.add(`${item.number} ${r}`);
     continue;
    }
    // The hub knew another head, or has live work at one, and no webhook told it of the item
    // meanwhile: a push it missed. A webhook during the read wins even at the same head.
    const behind=!!o&&((!!knew&&knew!==o.ref)||coord.liveTasks(project.fullName,item.number).some(t=>t.ref!==o!.ref));
    if(o&&behind&&now===knew){
     const replayed=await missedPush(project.fullName,{...pr,labels:item.labels},knew,overtaken);
     if(replayed!==null){
      for(const r of roles(item,kind))seen.add(`${item.number} ${r}`);
      moved.add(item.number);
      opened+=replayed;
      continue;
     }
    }
    // What GitHub answered may predate a push a webhook told earlier (observe keeps heads monotonic):
    // the newer head stands, and the labels below open there.
    const head=o?items.observe(project.fullName,pr):null;
    if(o&&head)o={...o,ref:head};
   }else o=await issueOpening(project.fullName,item,defaultBranch,inst);
   if(!o||overtaken())continue;
   const names=roles(item,kind);
   for(const r of names)seen.add(`${item.number} ${r}`);
   // Work already finished stays finished across restarts: an issue once per label, a pull request once per head.
   // Labelling again (a webhook) asks for it anew.
   opened+=openFor(o,names.filter(r=>!finished(project.fullName,item.number,r,kind==='pr'?o.ref:null))).length;
  }
  let cancelled=0;
  const isLive=(id:number)=>{const t=coord.task(id);return t&&['open','assigned','waiting'].includes(t.state)?t:null};
  for(const id of before){
   const t=isLive(id);
   if(!t||seen.has(`${t.number} ${t.role}`))continue;
   // The head the hub knew before asking: a webhook about the item while the answer is awaited knows more than it.
   const knew=items.head(project.fullName,t.number);
   const overtaken=watch(t.number);
   const c=await current(inst,project.fullName,project.repoId,t);
   // Asked again after the await: the task may have ended or been superseded meanwhile.
   if(!c||!isLive(id)||overtaken()||items.head(project.fullName,t.number)!==knew)continue;
   if('why' in c){coord.cancel(id,c.why);cancelled++;continue}
   if(t.kind==='pr'&&items.outdated(project.fullName,c.item))continue;
   if(c.item.state!=='open'){coord.cancel(id,'closed');cancelled++;continue}
   const head=t.kind==='pr'&&typeof c.item.head?.sha==='string'?c.item.head.sha:null;
   if(head&&head!==t.ref){
    if(!moved.has(t.number)){
     const replayed=await missedPush(project.fullName,c.item,knew,overtaken);
     if(replayed===null)continue;
     moved.add(t.number);opened+=replayed;
    }
    if(!isLive(id)||overtaken()||items.head(project.fullName,t.number)!==head)continue;
   }
   const why=staleReason(project.fullName,t,c.item);
   if(why){coord.cancel(id,why);cancelled++}
  }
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
   const sync=await syncProjects(db,app,store.now(),startPaused);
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
