import {createHmac,timingSafeEqual} from 'node:crypto';
import {isRepo,isRoleName} from '../shared/bus';
import {Refused,type Coordinator,type Opening,type Task} from './coordinator';
import type {GitHubApp} from './github-app';
import {readText} from './http';
import {applyRepos,dropInstallation,isPaused,listProjects,syncProjects,type ProjectsDefault} from './registry';
import {ITEM_EVENTS,itemEvents,observed} from './item-events';
import {noteText,textRev} from './item-text';
import type {Store} from './store';
import {ci,ne,notNull,oneOf} from './rdb';
import {isReview,type Told,type Rules,type RuleItem} from './rules';
import {pullIn} from './project-identity';

// What GitHub tells the hub: the GitHub App's webhooks, verified with the webhook
// secret, and one reconciliation pass at start-up. Every issue, pull request,
// comment, review and check of a project is recorded for the lead
// (item-events.ts), and the project's rules open what they ask for (rules.ts).
// Work is given on the hub (the board, item_give), never asked for with a label:
// since 1.5.0 a label, `kinetic` or `kinetic:ROLE` included, is recorded like
// any other and opens or cancels nothing. Closing an item cancels its live work.
// A paused project (registry.ts) records its webhooks the same but opens nothing.
// Nothing polls.

// The role a give without one uses: review for a pull request, fix for an issue.
export const defaultRole={pr:'review',issue:'fix'} as const;
export const webhookLimit=5*1024*1024;
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;
const posInt=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>0;
const PAGE=100,MAX_PAGES=10;

export const sign=(secret:string,body:string)=>'sha256='+createHmac('sha256',secret).update(body).digest('hex');
export function verifySignature(secret:string,body:string,header:string|null){
 if(!header||!/^sha256=[0-9a-f]{64}$/.test(header))return false;
 return timingSafeEqual(Buffer.from(sign(secret,body)),Buffer.from(header));
}

// What a task on a pull request opens with, from GitHub's pull request object; null when it lacks its head or base.
export function pullOpening(repo:string,pr:Record<string,any>):Omit<Opening,'role'>|null{
 const head=record(pr.head),base=record(pr.base);
 if(!posInt(pr.number)||typeof head?.sha!=='string'||typeof base?.ref!=='string')return null;
 const sameRepo=record(head.repo)?.id!==undefined&&record(head.repo)?.id===record(base.repo)?.id;
 return {repo,kind:'pr',number:pr.number,ref:head.sha,base:base.ref,target:sameRepo&&typeof head.ref==='string'?head.ref:base.ref,
  title:String(pr.title??'').slice(0,1024)||`${repo}#${pr.number}`,body:typeof pr.body==='string'?pr.body:null,authorId:posInt(pr.user?.id)?pr.user.id:null};
}
export function githubEvents(store:Store,coord:Coordinator,app:GitHubApp|null,secret:string|undefined,log:(line:Record<string,unknown>)=>void=()=>{},
 // an issue or pull request changed on GitHub (the board's project lists); listed: whether the list itself changed
 onItem:(repo:string,listed:boolean)=>void=()=>{},
 // pipeline rules (rules.ts): what to open when something happens to an item
 rules:Rules|null=null,
 // Whether a repository the App newly reaches starts active or paused (KINETIC_HUB_PROJECTS_DEFAULT).
 projectsDefault:ProjectsDefault='active',
 // Whether the lead put this role on the item off, or decided against it, and that stands (backlog.ts, decidedOn).
 decided:(repo:string,number:number,role:string)=>boolean=()=>false,
 // An edited description in full, before item.updated's excerpt limit can hide a closing link.
 bodyEdited?:(repo:string,pr:Record<string,any>)=>void){
 const {db}=store;
 const startPaused=projectsDefault==='paused';
 const paused=(repo:string)=>isPaused(db,repo);
 const items=itemEvents(store,coord,app,log);
 const reply=(status:number,value:unknown={})=>Response.json(value,{status,headers:{'cache-control':'no-store'}});
 const labelsOf=(item:Record<string,any>)=>Array.isArray(item.labels)?item.labels.map((l:any)=>typeof l==='string'?l:l?.name):[];
 const active=(repoId:unknown)=>posInt(repoId)&&db.exists('projects',{repo_id:repoId,active:1});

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
  if(noted==='stale')return name==='pull_request'&&action==='opened'?missedOpening(repo,p,noted):noted;
  if(name!=='pull_request'&&name!=='issues')return noted;
  const kind=name==='pull_request'?'pr':'issue';
  const item=record(kind==='pr'?p.pull_request:p.issue);
  if(!item||!posInt(item.number))return 'ignored';
  if(kind==='pr'&&action==='edited'&&record(p.changes)?.body)bodyEdited?.(repo,item);
  if(action==='closed')return `cancelled ${coord.cancelItem(repo,item.number,'closed')}`;
  if(!['labeled','opened','reopened','ready_for_review','synchronize'].includes(action))return noted;
  // Paused: recorded above, nothing opens. A new head still makes results at older heads stale.
  if(paused(repo)){
   if(kind==='pr'&&action==='synchronize'&&typeof item.head?.sha==='string')rules?.headMoved(repo,item.number,item.head.sha);
   return `${noted}; paused`;
  }
  // A webhook GitHub sent before a newer head arrived (delivered late): its head is not the pull
  // request's any more. A push it reports was already handled; anything else it asks for is judged by
  // the pull request as the hub knows it now (ruleEvent), at the head it knows.
  if(kind==='pr'){
   const head=items.head(repo,item.number);
   if(head&&typeof item.head?.sha==='string'&&head!==item.head.sha&&action==='synchronize')
    return `${noted}; older head ${String(item.head.sha).slice(0,12)}, at ${head.slice(0,12)} already`;
  }
  // The first `opened`, and the same one sent again, is no news to a lead who decided on the pull request from GitHub's
  // list: what was decided stands. A later trigger (reopened, ready_for_review, a push, a label) asks no decision.
  const told=kind==='pr'&&action==='opened'?{decided:(role:string)=>decided(repo,item.number,role)}:undefined;
  const ruled=await ruleEvent(kind,action,p,item,repo,undefined,told);
  return ruled??'ignored';
 }
 // An `opened` older than what the hub knows of its pull request (`labeled` or a push came first): the item keeps
 // nothing of it, but when the opening was never told, the rules on it were never asked. They are now, by the pull
 // request as the hub knows it (ruleEvent), for the roles it never had (rules.ts, Told: late). Once, whatever
 // came of it: rule.late_opening says it was judged, and sent again it asks nothing, as after an opening that came
 // in order, also when what stood against it is gone. Told at the end, so one the hub died on can be sent again;
 // of two at a time, the first judged ends the other.
 async function missedOpening(repo:string,p:Record<string,any>,noted:string):Promise<string>{
  const pr=record(p.pull_request)!;
  const subject=`${repo}#${pr.number}`,judged=()=>db.exists('event',{type:'rule.late_opening',subject:ci(subject)});
  if(items.openingTold(repo,pr.number)||judged())return noted;
  const ruled=await ruleEvent('pr','opened',p,pr,repo,()=>!paused(repo)&&!judged(),{decided:role=>decided(repo,pr.number,role),late:true});
  store.write(emit=>{if(!judged())emit('rule.late_opening',subject,{repo,number:pr.number})});
  return ruled?`${noted}; ${ruled}`:noted;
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
 // An open pull request as the rules see it now (items.current), or null when what asks for work, a webhook's
 // action or a read of it, may open nothing on it.
 function pullNow(repo:string,given:Record<string,any>,action='',label:string|null=null):RuleItem|null{
  const pr=items.current(repo,given);
  if(!pr||pr.state!=='open')return null;
  if(action==='labeled'&&label&&!labelsOf(pr).some((l:unknown)=>typeof l==='string'&&l.toLowerCase()===label.toLowerCase()))return null;
  if(action==='ready_for_review'&&pr.draft===true)return null;
  const o=pullOpening(repo,pr);
  return o&&ruleItem('pr',pr,o);
 }
 // What the rules of the project open for this webhook (rules.ts). A new head first makes earlier results stale.
 // still: asked after each await, right before anything opens; false opens nothing more (a start-up's
 // replay a webhook has overtaken, missedPush; a project paused or the opening judged meanwhile, missedOpening). Other webhooks pass none.
 // told: for an `opened` webhook, in order or late (missedOpening), passed on to rules.fire.
 // A pull request is judged as the hub knows it now (items.current), not as the payload had it: a webhook
 // delivered late, or a read that raced one, opens nothing its state, draft, labels or base no longer
 // allow, and what it opens is at the known head and base. When it is closed, or its state or base cannot be
 // established, nothing opens, but a push to the head the hub knows still makes results at older heads stale. A label
 // must still be on it, and ready_for_review find it out of draft. All of it is asked again after a rule
 // read its changed files (rules.fire), so what came meanwhile counts too.
 async function ruleEvent(kind:'pr'|'issue',action:string,p:Record<string,any>,given:Record<string,any>,repo:string,still?:()=>boolean,told?:Told):Promise<string|null>{
  if(!rules)return null;
  if(kind==='pr'&&action==='synchronize'&&typeof given.head?.sha==='string'&&items.head(repo,given.number)===given.head.sha)rules.headMoved(repo,given.number,given.head.sha);
  const item=kind==='pr'?items.current(repo,given):given;
  if(item?.state!=='open')return null;
  const label=typeof record(p.label)?.name==='string'?String(p.label.name):null;
  const triggers=kind==='pr'?[
   ...['opened','reopened','ready_for_review'].includes(action)?['pull_request.opened']:[],
   ...action==='synchronize'?['pull_request.synchronize']:[],
   ...['opened','reopened','ready_for_review','synchronize'].includes(action)&&kineticPull(repo,item)?['pull_request.kinetic']:[],
   ...action==='labeled'&&label?[`pull_request.labeled:${label}`]:[],
  ]:action==='labeled'&&label?[`issue.labeled:${label}`]:[];
  if(!triggers.length||!rules.wants(repo,triggers))return null;
  const o=kind==='pr'?null:await issueOpening(repo,item,String(record(p.repository)?.default_branch??'main'),record(p.installation)?.id??null);
  const now=()=>still&&!still()?null:kind==='pr'?pullNow(repo,given,action,label):o&&ruleItem(kind,item,o);
  const i=now();
  if(!i)return null;
  const fired=await rules.fire(triggers,i,now,told);
  return fired.length?`rules ${fired.map(f=>`${f.rule}:${f.opened.join(',')||'-'}`).join(' ')}`:null;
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
 // A pull request Kinetic just opened: its rules need not wait for GitHub's webhook (which follows, and opens nothing twice).
 store.listen(e=>{
  if(e.type!=='task.published'||e.data?.kind!=='pull_request'||!rules||!app)return;
  const pull=pullIn(db,coord.task(Number(e.subject))?.repo??'',e.data.url);
  if(!pull||!rules.wants(pull.repo,['pull_request.kinetic','pull_request.opened']))return;
  const {repo,number}=pull;
  const inst=listProjects(db).find(p=>p.fullName.toLowerCase()===repo.toLowerCase())?.installationId;
  if(!inst)return;
  void (async()=>{
   const read=record(await app.installationJson(inst,`/repos/${repo}/pulls/${number}`));
   if(!read||read.state!=='open'||!posInt(read.number))return;
   items.observe(repo,read);
   // An older read than what the hub knows (a webhook came first) opens nothing the known state, draft or labels exclude.
   const now=()=>pullNow(repo,read),i=now();
   if(i)await rules.fire(['pull_request.kinetic','pull_request.opened'],i,now);
  })().catch(err=>log({level:'error',job:'rules',repo,number,error:String((err as Error)?.message??err).slice(0,300)}));
 });
 // A live task's item, asked of GitHub as it is now: {why} ends it, {item} is the item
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
 // A pull request that got a new head while the hub was down: what the synchronize webhook it
 // missed would have done (event), once per pull request and start-up. Its row takes the new head,
 // results finished on older heads are marked stale (rules.ts, headMoved), and the rules listening for
 // pull_request.synchronize (and pull_request.kinetic, on Kinetic's own) open their roles at the new
 // head, each superseding the live task of its role at the old head. Rules never open the same (item,
 // role, head) twice, so a start-up again opens nothing more. A live task nothing opened over keeps
 // running, as after a live push, and its result is marked stale when it finishes. Returns how many
 // tasks it opened, or null when nothing was replayed.
 // knew: the head the hub knew before GitHub was asked. A webhook about the item since (the row's head
 // is no longer knew) knows more than the answer, so nothing is replayed. The answer is recorded like
 // any read of the API (items.observe): a head only moves forward, so an answer no newer than the head
 // the hub knows (GitHub's updated_at) replays nothing either. A webhook arriving while the replay
 // awaits (a rule's changed files) moves the row off this head, after which the replay opens nothing
 // more, and so cannot supersede the webhook's work at the newer head.
 async function missedPush(repo:string,pr:Record<string,any>,knew:string|null,overtaken:()=>boolean):Promise<number|null>{
  const head=String(pr.head.sha);
  const now=()=>items.head(repo,pr.number);
  if(now()!==knew)return null;
  const at=()=>coord.liveTasks(repo,pr.number).filter(t=>t.ref===head).length;
  const had=at();
  if(items.observe(repo,pr)!==head)return null;
  const still=()=>now()===head&&!overtaken();
  if(rules)await ruleEvent('pr','synchronize',{},pr,repo,still);
  const opened=Math.max(0,at()-had);
  log({level:'info',job:'reconcile',repo,number:pr.number,head,moved:true,opened});
  return opened;
 }
 // An open pull request a give just read from GitHub (project-items.ts): the head its work is for. A newer
 // head than the hub knew is a push whose webhook has not come, and may never: it is recorded, and handled
 // as missedPush would, since the start-up scan sees no moved head after this. Results at older heads are
 // stale at once; the synchronize rules open their roles in a later turn of the event loop, so after the
 // give's own task (give awaits nothing between this and its opening), and the webhook, when it comes,
 // opens nothing twice. An older answer (a webhook came first, a replica behind) changes nothing.
 // unordered: GitHub answers another head and nothing says which is newer (item-events.ts, order). The
 // known head is kept, and no finished result there may be cited as the pull request's.
 function seen(repo:string,pr:Record<string,any>):{head:string|null,unordered?:string}{
  const number=pr.number as number,head=String(pr.head.sha),order=items.order(repo,pr),was=items.head(repo,number);
  if(order==='unknown')return {head:was,unordered:`${repo}#${number}: the hub knows head ${was}, GitHub answered ${head}, and nothing says which is newer (updated_at is ${typeof pr.updated_at==='string'?'the same':'missing'})`};
  if(order!=='newer'){
   // The same head: read, its state and base are taken where the hub has none it can go by (items.current),
   // for the chain of the task given (rules.ts, chainItem). What it knows for sure is left to the webhooks.
   if(order==='same'&&typeof pr.updated_at==='string'&&(!items.known(repo,number)?.pr_observation||!items.current(repo,pr)))items.observe(repo,pr);
   return {head:was};
  }
  items.observe(repo,pr);
  rules?.headMoved(repo,number,head);
  // The first sight of a pull request is no push, unless Kinetic worked on it at another head.
  if(was||db.exists('task',{repo:ci(repo),number,kind:'pr',parent:null,ref:ne(head)}))setTimeout(()=>{
   ruleEvent('pr','synchronize',{},pr,repo,()=>items.head(repo,number)===head)
    .then(ruled=>log({level:'info',job:'give',repo,number,head,moved:true,result:ruled}))
    .catch(e=>log({level:'error',job:'give',repo,number,head,error:String((e as Error)?.message??e).slice(0,300)}));
  },0);
  return {head};
 }
 // Checks a project's live tasks against GitHub once (start-up, a project turned on): a task whose item
 // is gone, was transferred or closed while the hub was down is cancelled, and a pull request that got a
 // new head meanwhile is replayed (missedPush), as is an open pull request Kinetic finished work on.
 // Labels are not looked at: they ask for nothing since 1.5.0.
 async function reconcileProject(repo:string){
  if(!app)return {opened:0,cancelled:0};
  const project=listProjects(db).find(p=>p.fullName.toLowerCase()===repo.toLowerCase());
  if(!project)return {opened:0,cancelled:0};
  const inst=project.installationId;
  // The live tasks as the scan starts: only these can be found stale by it.
  const before=db.find<{id:number}>('task',{repo:ci(project.fullName),parent:null,state:oneOf(['open','assigned','waiting'])},{cols:['id']}).map(t=>t.id);
  // Open pull requests Kinetic finished work on, with no live task: a push missed on one makes that
  // work stale and fires the synchronize rules (missedPush). The newest 100 the hub knows the head of.
  const finishedOn=paused(project.fullName)?[]:(()=>{
   const worked=new Set<number>(),live=new Set<number>();
   for(const t of db.find<{number:number,state:string}>('task',{repo:ci(project.fullName),parent:null},{cols:['number','state']})){worked.add(t.number);if(['open','assigned','waiting'].includes(t.state))live.add(t.number)}
   return db.find<{number:number}>('item',{repo:ci(project.fullName),kind:'pr',state:'open',head:notNull},{order:[['updated_at','desc']],cols:['number','updated_at']})
    .filter(i=>worked.has(i.number)&&!live.has(i.number)).slice(0,100).map(r=>r.number);
  })();
  if(!before.length&&!finishedOn.length)return {opened:0,cancelled:0};
  // Only a webhook that can itself open or end work overtakes the scan: an edit, an assignment or a
  // review request does not, so it does not postpone a genuine closing to the next start-up (a head it
  // moves is caught by the head checks below).
  const overtakes=['labeled','unlabeled','synchronize','ready_for_review','converted_to_draft'];
  const changedSince=(since:number,subject:string)=>db.all<{type:string,data:string}>('(select {from: (select {from: $event where: (> seq @since)}) where: (and (== (lower subject) @subject) (in type @types)) type: type data: data})',
   {since,subject:subject.toLowerCase(),types:['item.opened','item.closed','item.updated']})
   .some(e=>e.type!=='item.updated'||overtakes.includes(JSON.parse(e.data)?.action));
  const watch=(number:number,since=store.head())=>()=>changedSince(since,project.fullName+'#'+number);
  // Pull requests found at a new head (missedPush), each handled once.
  const moved=new Set<number>();
  let opened=0,cancelled=0;
  const isLive=(id:number)=>{const t=coord.task(id);return t&&['open','assigned','waiting'].includes(t.state)?t:null};
  for(const id of before){
   const t=isLive(id);
   if(!t||t.number===0)continue; // Internal tasks have no GitHub item to reconcile (#493).
   // The head the hub knew before asking: a webhook about the item while the answer is awaited knows more than it.
   const knew=items.head(project.fullName,t.number);
   const overtaken=watch(t.number);
   const rev=textRev(db,project.fullName,t.number);
   const c=await current(inst,project.fullName,project.repoId,t);
   // An edit whose webhook was missed: what a writer's readiness record was confirmed for is not the text any more.
   const text=c&&'item' in c?observed(c.item):null;
   if(text)store.write(emit=>noteText(emit,store,project.fullName,t.number,text,rev));
   // Asked again after the await: the task may have ended or been superseded meanwhile.
   if(!c||!isLive(id)||overtaken()||items.head(project.fullName,t.number)!==knew)continue;
   if('why' in c){coord.cancel(id,c.why);cancelled++;continue}
   if(t.kind==='pr'&&items.outdated(project.fullName,c.item))continue;
   if(c.item.state!=='open'){coord.cancel(id,'closed');cancelled++;continue}
   const head=t.kind==='pr'&&typeof c.item.head?.sha==='string'?c.item.head.sha:null;
   // A paused project takes in nothing: a missed push is not replayed until it is on again.
   if(head&&head!==t.ref&&!moved.has(t.number)&&!paused(project.fullName)){
    const replayed=await missedPush(project.fullName,c.item,knew,overtaken);
    if(replayed===null)continue;
    moved.add(t.number);opened+=replayed;
   }
  }
  for(const number of finishedOn){
   if(moved.has(number)||coord.liveTasks(project.fullName,number).length)continue;
   const knew=items.head(project.fullName,number);
   const overtaken=watch(number);
   let r:{status:number,body:unknown};
   try{r=await app.installationCall(inst,'GET',`/repos/${project.fullName}/pulls/${number}`)}
   catch(e){log({level:'warn',job:'reconcile',repo:project.fullName,number,error:String((e as Error)?.message??e).slice(0,200)});continue}
   const pr=record(r.body);
   if(r.status!==200||!pr||overtaken()||items.head(project.fullName,number)!==knew||pr.state!=='open'||items.outdated(project.fullName,pr))continue;
   if(typeof pr.head?.sha!=='string'||pr.head.sha===knew)continue;
   const replayed=await missedPush(project.fullName,pr,knew,overtaken);
   if(replayed!==null){moved.add(number);opened+=replayed}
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
  // Once at start-up: the registry, then every project's live tasks.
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
  seen,
 };
}
