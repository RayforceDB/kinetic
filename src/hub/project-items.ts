import {supersededBy} from './catalog';
import {leadMergeRepo} from './settings';
import {readinessPublic,unready} from './readiness';
import {ci,like,ne,oneOf,type Rdb} from './rdb';
import {isRepo,isRoleName} from '../shared/bus';
import {answerWhy,GitHubError,isTransient,messageOf,transientAnswer,type GitHubApp} from './github-app';
import {defaultRole,pullOpening} from './github-events';
import {checksState,excerpt,observed} from './item-events';
import {cutFrom,cutNote,fitText,textDigest,textRev,type Observed} from './item-text';
import {isPaused} from './registry';
import {pausedText,Refused,type Coordinator,type Opening,type Origin} from './coordinator';
import {publishedWriter} from './drafts';
import {contextLimits,type ContextEntry} from '../shared/context';
import {carriedFor,handCarried,missingFrom,type Given} from './carried';
import type {Noted} from './rooms';
import {Ancestry,proposalOnTarget} from './ancestry';
import {allCommits,closingCommits,giveAgain,liveText,neutralSquash,pullScope,scopeConflict,wanted} from './scope-conflict';
import {closesIssue} from './scope';
import {rayforceDev} from './squash';
import {githubUrl,isNamed,ownerAndName,pullWhere} from './project-identity';

// A project's open issues and pull requests as the board shows them (HUB.md,
// Giving work to agents from the board): read from GitHub with the App's
// installation token, kept for a minute and dropped at once when a webhook
// says an item changed. Maintainers and operators (the board), the lead and
// operator tokens (item_give) give an item to agents: the hub opens the task
// itself, and GitHub sees nothing until the work is ready (design/room-first.md).
// Labels ask for nothing since 1.5.0; labelsClean takes Kinetic's old ones away.

export const kineticJobs=['Kinetic suite','kinetic-hub builds','kinetic-node builds'];
export const kineticMain=(repo:string,base:string|null)=>base==='main'&&leadMergeRepo(repo);

export type Item={number:number,kind:'pr'|'issue',title:string,labels:string[],author:string|null,url:string,updated_at:string|null,draft:boolean,comments:number,state:'open'|'closed',created_at?:string|null};
export type ItemState='open'|'closed'|'all';
const freshMs=60_000,maxPages=5,perPage=100;
// unchecked: a merge refused only because GitHub did not answer whether its base is still on the target (ancestry.ts), or
// because the target changed after that check, or because the pull request's scope is not settled (scope-conflict.ts): it may
// be merged at the same head once that is.
export class ItemsError extends Error{constructor(readonly code:'denied'|'invalid'|'not-found'|'unavailable',message:string,readonly unchecked=false){super(message)}}
export class TransientItemRead extends ItemsError{constructor(message:string){super('unavailable',message)}}
// Kinetic's labels before 1.5.0 (kinetic, kinetic:ROLE): they open and cancel nothing any more.
export const isKineticLabel=(l:string)=>/^kinetic(:.*)?$/i.test(l);

// Mass mentions are neutralised: team mentions always, and every mention when there are more than three.
export function quiet(text:string){
 let out=text.replace(/@(?=[A-Za-z0-9-]+\/[A-Za-z0-9_.-])/g,'@\u200b').replace(/<!--|-->/g,'');
 const people=out.match(/(^|[^\w`])@[A-Za-z0-9-]{1,39}\b/g)??[];
 if(people.length>3)out=out.replace(/@(?=[A-Za-z0-9-])/g,'@\u200b');
 return out;
}
export const coordinatorBody=(text:string)=>`${quiet(text.trim())}\n\n<sub>Posted by Kinetic's coordinator for this hub.</sub>`;

// How a give opens its task: who asks, and the context and scope it comes with (item_give).
// handoff: opens it (its carried findings included) in a write of the caller's, which may change more with it.
// given: what the caller changes of a live task, handed over with those findings (carried.ts); a task that supersedes it takes it too.
// noted: the notes that write makes for a working agent; those of the carried findings are added, and the caller pushes them all
// once it is committed. Without it, give pushes its own.
// pull: told GitHub's answer and the head selected for opening, with nothing awaited in between. It may throw to stop.
export type Giving={pull?:(pr:Record<string,any>,head:string|undefined)=>void,handoff?:<T extends {id:number,created:boolean}>(open:(given?:Given)=>T)=>T,noted?:Noted[],origin:Origin,round?:string,context?:ContextEntry[],scope?:'partial'|'fix',
 refresh?:Opening['refresh']&{requested?:{base:string,from:string}}};
export function projectItems(db:Rdb,app:GitHubApp|null,options:{now?:()=>number,log?:(line:Record<string,unknown>)=>void,
 // Opens and ends tasks (the coordinator); without it, give and withdraw are not available.
 coord?:Pick<Coordinator,'open'|'cancelItem'|'instruct'|'setContext'>,
 // One write for a task and what it opens with (store.ts), and its notes to a working agent, pushed after it (rooms.ts).
 write?:<T>(f:()=>T)=>T,push?:(notes:Noted[])=>void,
 // Reconciles an open pull request give just read with what the hub knows, and says which head the work is for
 // (github-events.ts, seen). unordered: why a result at that head cannot be cited as the pull request's.
 seen?:(repo:string,pr:Record<string,any>)=>{head:string|null,unordered?:string},
 // Takes in the title and text give read (item-text.ts, noteText). rev: what the hub had before it read.
 text?:(repo:string,number:number,o:Observed,rev:number)=>void,
 // Why what a draft's pull request has at head does not merge into the branch base as that is now, or null (publish.ts, #332).
 mergeBlocker?:(repo:string,number:number,head:string,base:string)=>Promise<{kind:'base-conflict'|'mergeability-unknown',detail:string}|null>}={}){
 const now=options.now??Date.now,log=options.log??(()=>{});
 const write=options.write??(<T>(f:()=>T)=>f());
 const cache=new Map<string,{items:Item[],at:number,truncated:boolean}>();
 const pending=new Map<string,Promise<{items:Item[],at:number,truncated:boolean}>>();
 const key=(repo:string,state:ItemState='open')=>`${state} ${repo.toLowerCase()}`;
 const roleExists=(name:string,repo:string)=>db.exists('role',{name,project:''})||db.exists('role',{name,project:ci(repo)});
 const live=(repo:string,number:number,role:string)=>db.get<{id:number}>(
  'task',{repo:ci(repo),number,role,parent:null,state:oneOf(['open','assigned','waiting'])},{cols:['id']})?.id??null;
 const need=()=>{if(!app)throw new ItemsError('unavailable','This hub does not act as a GitHub App');return app};
 // before: the last word before the request is sent (github-app.ts); its refusal comes back as it is.
 const call=async(inst:number,method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',path:string,body?:unknown,max=4*1024*1024,before?:()=>void)=>{
  let refusal:{error:unknown}|undefined;
  try{return await need().installationCall(inst,method,path,body,max,before&&{before(){try{before()}catch(error){refusal={error};throw error}}})}
  catch(e){if(refusal)throw refusal.error;throw e instanceof ItemsError?e:new ItemsError('unavailable',`Could not reach GitHub: ${String((e as Error)?.message??e).slice(0,120)}`)}
 };
 // Require the primary read before a give can change anything. Never echo a failure body.
 async function readItem(inst:number,full:string,number:number,endpoint:'issues'|'pulls'='issues'){
  const github=need(),what=`Could not read ${full}#${number}`;
  let response;
  try{response=await github.installationCall(inst,'GET',`/repos/${full}/${endpoint}/${number}`,undefined,4*1024*1024)}
  catch(e){
   // Token exchange failures are not answers about the item. Never relay transport exception text.
   const why=e instanceof GitHubError?`GitHub authentication failed (${e.status}${e.why==='limited'?', rate limited':''})`:'GitHub unavailable';
   if(isTransient(e))throw new TransientItemRead(`${what}: ${why}`);
   throw new ItemsError('unavailable',`${what}: ${why}`);
  }
  const {status,body,limited}=response;
  if(status===200){
   if(!body||typeof body!=='object'||Array.isArray(body))throw new ItemsError('unavailable',`${what}: invalid GitHub response`);
   return body as Record<string,any>;
  }
  if(status===404||status===410)throw new ItemsError('not-found',`No item #${number} in ${full}`);
  const detail=messageOf(body),rate=answerWhy(status,limited,detail)==='limited';
  const denied=!rate&&(status===401||status===403);
  const message=`${what}: GitHub answered ${status}${rate?' (rate limited)':denied?' (access denied)':''}`;
  if(status===408||transientAnswer(status,limited,detail))throw new TransientItemRead(message);
  throw new ItemsError(denied?'denied':'unavailable',message);
 }
 function project(repo:string){
  if(!isRepo(repo))throw new ItemsError('invalid','Not a repository name');
  const p=db.get<{full_name:string,installation_id:number}>('projects',{full_name:ci(repo),active:1},{cols:['full_name','installation_id']});
  if(!p)throw new ItemsError('not-found',`${repo} is not a project on this hub`);
  return p;
 }
 // The commit to start from: the default branch as it is now, so the final patch applies to a known commit.
 async function tip(p:{full_name:string,installation_id:number}){
  const r=await call(p.installation_id,'GET',`/repos/${p.full_name}`);
  const branch=r.status===200&&typeof (r.body as any)?.default_branch==='string'?(r.body as any).default_branch as string:'main';
  const c=await call(p.installation_id,'GET',`/repos/${p.full_name}/commits/${branch}`);
  const sha=c.status===200&&typeof (c.body as any)?.sha==='string'&&/^[0-9a-f]{40}$/.test((c.body as any).sha)?(c.body as any).sha as string:null;
  return {branch,sha:sha??branch,known:sha!==null};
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
     url:typeof i.html_url==='string'&&i.html_url.startsWith('https://github.com/')?i.html_url:githubUrl(db,full,`/${i.pull_request?'pull':'issues'}/${i.number}`),
     updated_at:typeof i.updated_at==='string'?i.updated_at:null,created_at:typeof i.created_at==='string'?i.created_at:null,draft:i.draft===true,comments:Number.isSafeInteger(i.comments)?i.comments:0,state:i.state==='closed'?'closed':'open'});
   }
   if((r.body as unknown[]).length<perPage)break;
   if(page===pages)truncated=true;
  }
  return {items,at:now(),truncated};
 }
 // What Kinetic did for each item: its tasks (not subtasks), newest first.
 // A pull request Kinetic opened points back at the item and task it came from (result_of).
 function tasksOf(full:string){
  const out=new Map<number,{id:number,role:string,state:string,pull_url:string|null,readiness?:{state:string,why:string}}[]>(),waits=unready(db,full),results=new Map<number,{task:number,number:number}>();
  for(const t of db.find<{id:number,number:number,role:string,state:string,pull_url:string|null}>('task',{repo:ci(full),parent:null},
   {order:[['id','desc']],limit:5000,cols:['id','number','role','state','pull_url']})){
   out.set(t.number,[...out.get(t.number)??[],{id:t.id,role:t.role,state:t.state,pull_url:t.pull_url,...waits.has(t.id)?{readiness:readinessPublic(waits.get(t.id)!.readiness,t.state)}:{}}]);
   const pr=t.pull_url?/\/pull\/(\d+)$/.exec(t.pull_url):null;
   if(pr&&!results.has(Number(pr[1])))results.set(Number(pr[1]),{task:t.id,number:t.number});
  }
  return {out,results};
 }

 // Check runs and commit statuses at a commit, and their state over all of them.
 async function checksAt(inst:number,full:string,head:string,expected:string[]=[]){
  const json=async(path:string)=>{const r=await call(inst,'GET',`/repos/${full}${path}`);return r.status===200?r.body as any:null};
  const runs=await json(`/commits/${head}/check-runs?per_page=100`);
  const raw:any[]=Array.isArray(runs?.check_runs)?runs.check_runs:[];
  const completeRuns=Array.isArray(runs?.check_runs)&&runs.total_count===raw.length&&
   raw.every(r=>typeof r?.name==='string'&&r.name.trim()&&r.head_sha===head);
  // Require actual check runs on this commit, not same-named commit statuses. Do not
  // accept skipped/neutral, a pending rerun, or an incomplete page as evidence of success.
  for(const name of expected){
   const matches=raw.filter(r=>r?.name===name);
   if(!matches.length||runs.total_count!==runs.check_runs.length||
      matches.some((r:any)=>r.head_sha!==head||r.status!=='completed'||r.conclusion!=='success'))
    throw new ItemsError('invalid',`Self-merge requires a successful ${name} check run at ${head}`);
  }
  if(expected.length&&!completeRuns)
   throw new ItemsError('invalid','Cannot verify all check runs for self-merge');
  const status=await json(`/commits/${head}/status?per_page=100`);
  const list=raw.map(r=>({name:String(r?.name??''),status:r?.status??null,conclusion:r?.conclusion??null,url:r?.html_url??null}));
  const incompleteStatuses=!Array.isArray(status?.statuses)||status.sha!==head||status.total_count!==status.statuses.length||
    status.statuses.some((s:any)=>typeof s?.context!=='string'||!s.context||!['pending','success','failure','error'].includes(s.state))||
    list.length+status.statuses.length>100;
  if(expected.length&&incompleteStatuses)
   throw new ItemsError('invalid','Cannot verify all commit statuses for self-merge');
  const statuses=(Array.isArray(status?.statuses)?status.statuses:[]).map((s:any)=>({name:String(s?.context??''),status:'completed',conclusion:s?.state==='pending'?null:s?.state,url:s?.target_url??null}));
  const all:{name:string,status:string|null,conclusion:string|null,url:string|null}[]=[...list,...statuses];
  const done=Object.fromEntries(all.filter(r=>r.conclusion).map(r=>[r.name,String(r.conclusion)]));
  const st=checksState({sha:head,runs:done});
  const checks={sha:head,state:all.some(r=>!r.conclusion)?'pending':st?.state??'none',failing:st?.failing??[],runs:all.slice(0,100)};
  return {checks,raw,complete:completeRuns&&!incompleteStatuses};
 }
 // The checks that gate a merge at a head: the base branch's required ones when GitHub tells the App
 // (otherwise every check), which of them fail and which have not finished.
 async function gate(inst:number,full:string,head:string,baseRef:string,expected?:string[],read?:Awaited<ReturnType<typeof checksAt>>){
  const jobs=kineticMain(full,baseRef)?kineticJobs:[];
  if(jobs.length&&!/^[0-9a-f]{40}$/.test(head)){
   return {complete:false,checks:{sha:head,state:'pending',failing:[],runs:[]},required:null,failing:[],pending:[...jobs]};
  }
  const {checks,raw,complete}=read??await checksAt(inst,full,head,expected);
  const b=baseRef?await call(inst,'GET',`/repos/${full}/branches/${baseRef}`).catch(()=>({status:0,body:null})):{status:0,body:null};
  const rsc=b.status===200?(b.body as any)?.protection?.required_status_checks:null;
  const named:string[]|null=rsc?[...new Set<string>([...(Array.isArray(rsc.contexts)?rsc.contexts:[]),...(Array.isArray(rsc.checks)?rsc.checks.map((c:any)=>c?.context):[])].filter((n:unknown):n is string=>typeof n==='string'))]:null;
  const required=named&&named.length?named:null;
  // Keep GitHub's list (or null: every check, including on a credit parent). Evaluate
  // the three jobs from raw runs instead; statuses still count toward generic blockers.
  const runs=checks.runs.filter((r,i)=>(!required||required.includes(r.name))&&(i>=raw.length||!jobs.includes(r.name)));
  const failing=new Set(runs.filter(r=>r.conclusion&&!['success','neutral','skipped'].includes(r.conclusion)).map(r=>r.name));
  const pending=new Set([...runs.filter(r=>!r.conclusion).map(r=>r.name),...(required??[]).filter(n=>!checks.runs.some(r=>r.name===n))]);
  for(const name of jobs){
   const matches=raw.filter(r=>r?.name===name&&r.head_sha===head);
   if(matches.some(r=>r.status==='completed'&&typeof r.conclusion==='string'&&r.conclusion&&r.conclusion!=='success'))failing.add(name);
   else if(!complete||!matches.length||matches.some(r=>r.status!=='completed'||r.conclusion!=='success'))pending.add(name);
  }
  // Keep the run IDs for backlog correlation. A status alone or a partial read cannot prove a run.
  const failed=raw.filter(r=>r?.status==='completed'&&failing.has(r.name)&&r.conclusion&&!['success','neutral','skipped'].includes(r.conclusion));
  // An empty array proves a complete read with no failures. Undefined proves neither.
  const failedRuns=complete&&!checks.runs.slice(raw.length).some(r=>failing.has(r.name))&&failed.every(r=>Number.isSafeInteger(r.id)&&r.id>0)&&
   [...failing].every(name=>failed.some(r=>r.name===name))?failed.map(r=>Number(r.id)).sort((a,b)=>a-b):undefined;
  return {complete,checks,required,failedRuns,failing:[...failing],pending:[...pending].filter(n=>!failing.has(n))};
 }
 async function pendingMetadata(repo:string,head:string,baseRef:string,current:Awaited<ReturnType<typeof gate>>){
  // Consecutive metadata commits can land before any checks start. Carry
  // requirements through the whole chain, including runs on intermediate heads.
  // A prepared commit counts as soon as it is written: the branch can move to it
  // before the hub records it as landed.
  const metadata=(sha:string)=>db.find<{type:string,data:string}>('event',{
   type:oneOf(['draft.credited','draft.breaking_corrected','draft.breaking','draft.credit_prepared','draft.breaking_prepared','draft.footer','draft.footer_prepared']),data:like(`%"sha":"${sha}"%`)},
   {cols:['type','data']}).map(e=>({...JSON.parse(e.data),footer:e.type==='draft.footer'||e.type==='draft.footer_prepared'}))
   .find(d=>d.sha===sha&&String(d.repo).toLowerCase()===repo.toLowerCase()&&typeof d.parent==='string');
  if(head&&!current.failing.length){
   const here=new Set([...current.checks.runs.map(r=>r.name),...current.pending]),seen=new Set([head]);
   const incomplete=(sha:string)=>`checks pending: cannot verify all check runs and statuses at ${sha.slice(0,12)}`;
   const tip=metadata(head);
   for(let at=tip;at;at=metadata(at.parent)){
    if(!current.complete)return incomplete(head);
    if(seen.has(at.parent))throw Error('Invalid metadata commit ancestry');
    seen.add(at.parent);
    const before=await gate(project(repo).installation_id,repo,at.parent,baseRef);
    if(!before.complete)return incomplete(at.parent);
    const missing=[...new Set(before.required??before.checks.runs.map(r=>r.name))].filter(n=>!here.has(n));
    if(missing.length)return `checks pending: ${missing.join(', ')} ran at ${at.parent.slice(0,12)} and not yet at ${head.slice(0,12)}`;
   }
   // The repair can beat CI registration on every ancestor, leaving no job names to inherit.
   if(tip?.footer&&!current.pending.length&&!current.checks.runs.some(r=>r.status==='completed'&&r.conclusion==='success'))
    return `checks pending: waiting for successful CI at ${head.slice(0,12)}`;
  }
  return null;
 }
 // GitHub's refusal, whole: its status and message (and a validation error's details), so the caller knows why.
 function refused(r:{status:number,body:unknown},what:string){
  const b=r.body as any,msg=typeof b?.message==='string'?b.message.slice(0,300):'';
  const details=(Array.isArray(b?.errors)?b.errors:[]).map((e:any)=>typeof e==='string'?e:typeof e?.message==='string'?e.message:typeof e?.code==='string'?e.code:null).filter(Boolean).slice(0,5).join('; ');
  const code=r.status===404||r.status===410?'not-found':r.status===403||r.status===405||r.status===409||r.status===422?'invalid':'unavailable';
  return new ItemsError(code,`${what}: GitHub answered ${r.status}${msg?`: ${msg}`:''}${details?` (${details.slice(0,300)})`:''}`);
 }
 // Puts a pull request in its base branch's merge queue at head, once. An answer that was lost is read back before anything is said of it.
 async function enqueue(inst:number,full:string,number:number,head:string,before:()=>void):Promise<{position:number|null,state:string|null,already?:true}>{
  const {owner,name}=ownerAndName(db,full),what=`${full}#${number} was not put in GitHub's merge queue`;
  const said=(b:any)=>(Array.isArray(b?.errors)?b.errors:[]).map((e:any)=>String(e?.message??e?.type??'')).filter(Boolean).join('; ').slice(0,300);
  const entry=(e:any)=>({position:Number.isSafeInteger(e?.position)?e.position as number:null,state:typeof e?.state==='string'?e.state.toLowerCase():null});
  const read=async()=>{
   const r=await call(inst,'POST','/graphql',{query:'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id headRefOid mergeQueueEntry{position state}}}}',variables:{owner,name,number}});
   const b=r.body as any,p=b?.data?.repository?.pullRequest;
   if(r.status!==200||b?.errors?.length||typeof p?.id!=='string')throw new ItemsError('unavailable',`${what}: GitHub did not let the App read the queue (${said(b)||`status ${r.status}`})`);
   if(p.headRefOid!==head)throw new ItemsError('invalid',`${what}: its head moved to ${String(p.headRefOid).slice(0,12)} while it was checked. Look at it and merge it again`);
   return {id:p.id as string,entry:p.mergeQueueEntry?entry(p.mergeQueueEntry):null};
  };
  const now=await read();
  if(now.entry)return {...now.entry,already:true};
  let sent=false,r;
  try{
   r=await call(inst,'POST','/graphql',{query:'mutation($input:EnqueuePullRequestInput!){enqueuePullRequest(input:$input){mergeQueueEntry{position state}}}',
    variables:{input:{pullRequestId:now.id,expectedHeadOid:head}}},undefined,()=>{before();sent=true});
  }catch(e){
   const late=sent?await read().catch(()=>null):null;
   if(late?.entry)return late.entry;
   throw e;
  }
  const b=r.body as any,made=b?.data?.enqueuePullRequest?.mergeQueueEntry;
  if(r.status===200&&!b?.errors?.length&&made)return entry(made);
  const late=await read().catch(()=>null);
  if(late?.entry)return late.entry;
  const why=said(b)||(typeof b?.message==='string'?b.message.slice(0,300):`status ${r.status}`);
  if(r.status===403||/not accessible by integration|FORBIDDEN/i.test(why+JSON.stringify(b?.errors??'')))
   throw new ItemsError('invalid',`${what}: the hub's GitHub App has no permission for it (${why}). An owner of the App gives it write access to merge queues in the App's settings and accepts it for the installation; until then a person queues it on GitHub`);
  throw new ItemsError('invalid',`${what}: ${why}`);
 }
 const labelsOf=(i:any):string[]=>(Array.isArray(i?.labels)?i.labels:[]).map((l:any)=>typeof l==='string'?l:l?.name).filter((n:unknown):n is string=>typeof n==='string');
 async function pull(inst:number,full:string,number:number){
  const r=await call(inst,'GET',`/repos/${full}/pulls/${number}`);
  if(r.status===404){
   const i=await call(inst,'GET',`/repos/${full}/issues/${number}`);
   throw new ItemsError(i.status===200?'invalid':'not-found',i.status===200?`${full}#${number} is an issue, not a pull request`:`No pull request #${number} in ${full}`);
  }
  if(r.status!==200)throw refused(r,`Could not read ${full}#${number}`);
  return r.body as any;
 }
 const methods=['squash','merge','rebase'] as const;
 type Method=typeof methods[number];

 const api={
  // Read the listed head's checks immediately, independently of the mutable pull request.
  // GitHub may still be computing mergeability. Retry just that read, keeping the original runs.
  async answerPull(repo:string,number:number,head:string,blockers:boolean){
   const {installation_id:inst,full_name:full}=project(repo);
   const [read,first]=await Promise.all([blockers?checksAt(inst,full,head):null,pull(inst,full,number)]);
   let pr=first;
   for(let retry=0;;retry++){
    if(pr.state!=='open'||pr.merged||pr.draft||pr.head?.sha!==head||!pr.base?.ref)return;
    if(!read)return [];
    if(pr.mergeable===false||pr.mergeable_state==='dirty')return;
    if(pr.mergeable===true)return (await gate(inst,full,head,pr.base.ref,undefined,read)).failedRuns;
    if(pr.mergeable!==null||retry===2)return;
    await Bun.sleep(100*(retry+1));
    pr=await pull(inst,full,number);
   }
  },
  // A pull request and its commits as GitHub has them now, for its scope (scope-conflict.ts).
  scopeRead:{
   async pull(repo:string,number:number){const p=project(repo);return pull(p.installation_id,p.full_name,number)},
   async commits(repo:string,number:number,pr:any){const p=project(repo);return allCommits(path=>call(p.installation_id,'GET',path),p.full_name,number,pr)},
  },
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
   // paused: an operator paused the project; nothing given there opens until it is on again.
   return {repo:p.full_name,paused:isPaused(db,p.full_name),fetched_at:c.at,truncated:c.truncated,items:c.items.map(i=>({...i,tasks:(tasks.get(i.number)??[]).slice(0,5),
    ...i.kind==='pr'&&results.has(i.number)?{result_of:results.get(i.number)}:{}}))};
  },
  // Opens the task for (item, role) on the hub: role omitted is the default for its kind (review for a
  // pull request, fix for an issue). GitHub is only read (the item, its head or the default branch's
  // commit); nothing is written there. A live task of the role at the same head is the answer
  // (created: false). before: called with the item's kind and role once the item is known to be open,
  // before anything opens; it may throw to stop. unordered: GitHub answered another head than the hub's and
  // nothing says which is newer, so before must not answer with a result at the hub's.
  async give(repo:string,number:number,role?:string,before?:(kind:'pr'|'issue',role:string,unordered?:string)=>void,how:Giving={origin:'operator'}){
   const p=project(repo);
   need();
   const coord=options.coord;
   if(!coord)throw new ItemsError('unavailable','Giving work is not available here');
   if(isPaused(db,p.full_name))throw new ItemsError('invalid',pausedText(p.full_name));
   if(role!==undefined&&isRoleName(role)&&!roleExists(role,p.full_name)){
    // A role that no longer exists is never given again: its findings here are carried to the role that answers them now (carried.ts).
    const mine=carriedFor(db,p.full_name,number).filter(c=>c.role===role);
    if(mine.length){
     const to=mine[0]!.to,ids=mine.map(c=>c.task);
     throw new ItemsError('invalid',`No role ${role} for ${p.full_name}: it no longer exists, and its findings on #${number} (${ids.map(t=>`task ${t}`).join(', ')}) are carried to ${to}. `+
      `Give ${to} instead: the hub attaches ${ids.length===1?'that task':'those tasks'} as context and asks for a DISPOSITION of each (carried to ${to}: tasks ${ids.join(', ')})`);
    }
   }
   if(role!==undefined&&(!isRoleName(role)||!roleExists(role,p.full_name)))throw new ItemsError('invalid',`No role ${role} for ${p.full_name}${supersededBy(String(role))?`: ${supersededBy(String(role))} does that work, with what it is to do in its instructions`:''}`);
   const rev=textRev(db,p.full_name,number);
   const i=await readItem(p.installation_id,p.full_name,number),kind:'pr'|'issue'=i?.pull_request?'pr':'issue';
   let said=observed(i);
   if(i?.state!=='open')throw new ItemsError('invalid',`${p.full_name}#${number} is closed`);
   const name=role??defaultRole[kind];
   if(role===undefined&&!roleExists(name,p.full_name))throw new ItemsError('invalid',`The default role for a ${kind==='pr'?'pull request':'issue'}, ${name}, is not defined`);
   let o:Omit<Opening,'role'>|null,unordered:string|undefined;
   if(how.refresh?.requested&&kind!=='issue')throw new ItemsError('invalid','Refresh needs a draft on an issue');
   if(kind==='pr'){
    const pr=await readItem(p.installation_id,p.full_name,number,'pulls');
    said=observed(pr);
    // Paused or closed meanwhile: nothing opens, so the answer is not recorded either (a push it shows is left to the scan).
    if(isPaused(db,p.full_name))throw new ItemsError('invalid',pausedText(p.full_name));
    if(pr.state==='closed')throw new ItemsError('invalid',`${p.full_name}#${number} is closed`);
    o=pullOpening(p.full_name,pr);
    // From here to the opening nothing is awaited: before and the coordinator see the head this settles.
    const at=o&&options.seen?.(p.full_name,pr);
    if(o&&at?.head)o={...o,ref:at.head};
    unordered=at?.unordered;
    how.pull?.(pr,o?.ref);
   }else{
    let branch:string,sha:string;
    if(how.refresh?.requested){
     // Verify ancestry and read the actual target again last. Never substitute the default branch.
     const {base,from}=how.refresh.requested;
     branch=base;
     sha=how.refresh.ref;
     const cmp=await call(p.installation_id,'GET',`/repos/${p.full_name}/compare/${from}...${sha}?per_page=1&page=2`);
     if(cmp.status!==200||(cmp.body as any)?.status!=='ahead')throw new ItemsError('invalid','Cannot verify a newer draft target');
     const tip=await call(p.installation_id,'GET',`/repos/${p.full_name}/git/ref/heads/${branch}`);
     if(tip.status!==200||(tip.body as any)?.object?.sha!==sha)throw new ItemsError('invalid','Draft target moved or is unavailable; retry the refresh');
    }else{
     ({branch,sha}=await tip(p));
    }
    o={repo:p.full_name,kind:'issue',number,ref:sha,base:branch,target:branch,title:String(i.title??'').slice(0,1024)||`${p.full_name}#${number}`,
     body:typeof i.body==='string'?i.body:null,authorId:Number.isSafeInteger(i.user?.id)&&i.user.id>0?i.user.id:null};
   }
   if(!o)throw new ItemsError('unavailable',`GitHub's answer for ${p.full_name}#${number} lacks its head or base`);
   // In a write of its own: what was read holds also when this give is refused.
   if(said)options.text?.(p.full_name,number,said,rev);
   const had=live(p.full_name,number,name);
   // Findings of a retired role carried to this one and not disposed of at this head: the task, new or live,
   // gets them as context and is asked for a disposition of each (carried.ts).
   const carry=carriedFor(db,p.full_name,number,name,kind==='pr'?{head:o.ref}:undefined);
   // One the context given already has is no entry more.
   const missing=missingFrom(how.context??[],carry);
   if(missing.length&&(how.context?.length??0)+missing.length>contextLimits.entries)
    throw new ItemsError('invalid',`${name} on #${number} is given ${missing.length===1?'task':'tasks'} ${missing.map(c=>c.task).join(', ')} (carried findings) as context; with yours that is more than ${contextLimits.entries} entries: give at most ${Math.max(0,contextLimits.entries-missing.length)}`);
   before?.(kind,name,unordered);
   const opening:Opening={...o,role:name,origin:how.origin,round:how.round,...how.context!==undefined?{context:how.context}:{},...how.scope?{scope:how.scope}:{},...how.refresh?{refresh:how.refresh}:{}};
   let opened:{id:number,created:boolean};
   // One write: a refusal leaves nothing.
   const noted=how.noted??[];
   const open=(given?:Given)=>write(()=>{const t=coord.open(opening);noted.push(...handCarried(db,coord,t.id,carry,given));return t});
   try{opened=how.handoff?how.handoff(open):open()}
   catch(e){throw e instanceof Refused?new ItemsError(e.code==='not-found'?'not-found':'invalid',e.message):e}
   if(!how.noted)options.push?.(noted);
   return {repo:p.full_name,number,kind,role:name,task:opened.id,created:opened.created||had!==opened.id};
  },
  // The title and text of an item as GitHub has them now (item-text.ts, TextSource).
  async text(repo:string,number:number,kind:'pr'|'issue'):Promise<Observed>{
   const p=project(repo),text=observed(await readItem(p.installation_id,p.full_name,number,kind==='pr'?'pulls':'issues'));
   if(!text)throw new ItemsError('unavailable',`GitHub's answer for ${p.full_name}#${number} lacks its title or text`);
   return text;
  },
  // Where work on the project as a whole starts (number 0: no issue, nothing on GitHub; audit.ts, task_open), as an opening
  // without its role. at: the commit, branch or tag it reads, resolved now; else the default branch's head.
  async wholeProject(repo:string,title:string,at?:string):Promise<Omit<Opening,'role'>>{
   if(at!==undefined&&(!/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/.test(at)||at.split('/').some(x=>!x||x==='.'||x==='..')))throw new ItemsError('invalid','ref is a commit, a branch or a tag');
   const p=project(repo),{branch,sha:head,known}=await tip(p);
   let sha=head;
   if(at!==undefined){
    const r=await call(p.installation_id,'GET',`/repos/${p.full_name}/commits/${at}`),found=(r.body as any)?.sha;
    if(r.status===404||r.status===422)throw new ItemsError('invalid',`${p.full_name} has no commit ${at}`);
    if(r.status!==200||typeof found!=='string'||!/^[0-9a-f]{40}$/.test(found))throw new ItemsError('unavailable',`Could not read ${at} of ${p.full_name}`);
    sha=found;
   }else if(!known)throw new ItemsError('unavailable',`Could not read ${branch} of ${p.full_name}`);
   return {repo:p.full_name,kind:'issue',number:0,ref:sha,base:branch,target:branch,title,body:null,authorId:null};
  },
  // Ends the item's live tasks (or only those of role), on the hub; GitHub is not touched. A writer on a
  // draft's pull request works on the draft's issue, so withdrawing it there ends that one.
  async withdraw(repo:string,number:number,role?:string){
   const p=project(repo);
   const coord=options.coord;
   if(!coord)throw new ItemsError('unavailable','Withdrawing work is not available here');
   if(role!==undefined&&!isRoleName(role))throw new ItemsError('invalid','role is a role name');
   // A retro is left to end by itself unless named (coordinator.cancelItem).
   const ids=(r:string,n:number)=>db.find<{id:number}>('task',{repo:ci(r),number:n,role:role??ne('retro'),state:oneOf(['open','assigned','waiting'])},{order:'id',cols:['id']}).map(t=>t.id);
   const cancelled=ids(p.full_name,number);
   coord.cancelItem(p.full_name,number,'withdrawn',role);
   const onIssue=role?publishedWriter(db,{repo:p.full_name,kind:'pr',number,role}):null;
   if(onIssue){cancelled.push(...ids(onIssue.repo,onIssue.number));coord.cancelItem(onIssue.repo,onIssue.number,'withdrawn',role)}
   return {repo:p.full_name,number,cancelled:cancelled.map(String)};
  },
  // Kinetic's labels from before 1.5.0, taken away (HUB.md, Upgrading to 1.5): every `kinetic` and
  // `kinetic:*` label the repository defines, with the items (open and closed, as far as GitHub lists them)
  // that carry it. Dry run by default; apply deletes each label definition, which takes it off every item
  // with one call per label. GitHub still records an unlabeled event in each such item's timeline (and
  // sends an unlabeled webhook per item). Other labels are never touched.
  async labelsClean(repo:string,apply=false){
   const p=project(repo);
   need();
   const full=p.full_name,inst=p.installation_id;
   const defs:string[]=[];
   for(let page=1;page<=10;page++){
    const r=await call(inst,'GET',`/repos/${full}/labels?per_page=100&page=${page}`);
    if(r.status!==200||!Array.isArray(r.body))throw refused(r,`Could not list the labels of ${full}`);
    for(const l of r.body as any[])if(typeof l?.name==='string'&&isKineticLabel(l.name))defs.push(l.name);
    if((r.body as unknown[]).length<100)break;
   }
   const labels:{name:string,items:number[],truncated:boolean,deleted:boolean}[]=[];
   // A name with characters a request path cannot carry as it is (spaces, %, ...) is reported, not touched.
   const skipped=defs.filter(n=>!/^[A-Za-z0-9:._-]+$/.test(n));
   for(const name of defs.filter(n=>!skipped.includes(n))){
    const on:number[]=[];let truncated=false;
    for(let page=1;page<=10;page++){
     const r=await call(inst,'GET',`/repos/${full}/issues?labels=${name}&state=all&per_page=100&page=${page}`,undefined,8*1024*1024);
     if(r.status!==200||!Array.isArray(r.body))break;
     for(const i of r.body as any[])if(Number.isSafeInteger(i?.number))on.push(i.number);
     if((r.body as unknown[]).length<100)break;
     if(page===10)truncated=true;
    }
    let deleted=false;
    if(apply){
     const d=await call(inst,'DELETE',`/repos/${full}/labels/${name}`);
     if(d.status!==204&&d.status!==200&&d.status!==404)throw refused(d,`The label ${name} of ${full} was not deleted (${labels.filter(l=>l.deleted).length} deleted before it)`);
     deleted=true;
    }
    labels.push({name,items:on.sort((a,b)=>a-b),truncated,deleted});
   }
   if(apply&&labels.length)api.invalidate(full);
   return {repo:full,applied:apply,labels,items:[...new Set(labels.flatMap(l=>l.items))].length,...skipped.length?{skipped}:{},
    note:labels.length?apply?`Deleted ${labels.length} label${labels.length===1?'':'s'}: GitHub took them off every item that had them.`
     :`Dry run: ${labels.length} label${labels.length===1?'':'s'} would be deleted, which takes ${labels.length===1?'it':'them'} off every item that has ${labels.length===1?'it':'them'}. Run again with apply to do it.`
     :`${full} has no kinetic labels${skipped.length?' the hub can remove':''}.`};
  },
  // One item whole, for the lead: its text, labels, comments (newest last) and, for a pull request,
  // its branches, size, changed files, reviews, checks and mergeability; with Kinetic's tasks for it.
  async get(repo:string,number:number){
   const p=project(repo);
   need();
   if(!Number.isSafeInteger(number)||number<1)throw new ItemsError('invalid','number is a positive integer');
   const full=p.full_name,inst=p.installation_id;
   const json=async(path:string,max?:number)=>{const r=await call(inst,'GET',`/repos/${full}${path}`,undefined,max);return r.status===200?r.body as any:null};
   const i=await readItem(inst,full,number);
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
   // What an agreement given with item_give or task_instruct names the title and text by (readiness.ts, readText): not where
   // this answer leaves out some of the text it stands for.
   const pinned=(o:Record<string,any>)=>{
    const said=observed(o),note=said&&cutNote(cutFrom(said.body));
    return said&&(said.body??'').length<=60_000?{text_digest:textDigest(fitText(full,number,said.title,said.body)),...note?{cut:note}:{}}:{};
   };
   const out:Record<string,unknown>={repo:full,number,kind,title:String(i.title??''),state:i.state==='closed'?'closed':'open',author:typeof i.user?.login==='string'?i.user.login:null,
    labels:(i.labels??[]).map((l:any)=>typeof l==='string'?l:l?.name).filter((n:unknown)=>typeof n==='string'),url:typeof i.html_url==='string'?i.html_url:githubUrl(db,full,`/${kind==='pr'?'pull':'issues'}/${number}`),
    created_at:i.created_at??null,updated_at:i.updated_at??null,closed_at:i.closed_at??null,body:clipText(i.body,60_000),...kind==='issue'?pinned(i):{},
    comments_total:total,comments:(Array.isArray(comments)?comments:[]).map(c=>({id:c.id,author:c.user?.login??null,created_at:c.created_at??null,url:c.html_url??null,
     kinetic:!!app&&c.performed_via_github_app?.id===app.appId,body:clipText(c.body,8000)}))};
   if(kind==='pr'){
    const pr=await readItem(inst,full,number,'pulls');
    const head=typeof pr.head?.sha==='string'?pr.head.sha:null;
    Object.assign(out,{title:String(pr.title??''),body:clipText(pr.body,60_000),...pinned(pr),draft:pr.draft===true,merged:pr.merged===true,merged_at:pr.merged_at??null,mergeable:typeof pr.mergeable==='boolean'?pr.mergeable:null,mergeable_state:pr.mergeable_state??null,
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
    if(head)out.checks=(await checksAt(inst,full,head)).checks;
    // Inline discussions are separate from issue comments and submitted reviews.
    // Ask for one extra to detect older comments; a failed read is not an empty discussion.
    const inline=await json(`/pulls/${number}/comments?sort=created&direction=desc&per_page=31`).catch(()=>null);
    if(Array.isArray(inline)&&inline.every(c=>Number.isSafeInteger(c?.id))){
     out.inline_comments=inline.slice(0,30).reverse().map(c=>({id:c.id,review_id:c.pull_request_review_id??null,
      in_reply_to_id:c.in_reply_to_id??null,author:c.user?.login??null,author_id:c.user?.id??null,url:c.html_url??null,
      commit:c.commit_id??null,path:c.path??null,line:c.line??null,created_at:c.created_at??null,...excerpt(c.body,2000)}));
     out.inline_comments_truncated=inline.length>30;
    }else{
     out.inline_comments=null;
     out.inline_comments_truncated=null;
    }
   }
   // Kinetic's tasks for this item, and the task a pull request of Kinetic's came from.
   out.tasks=db.find<Record<string,unknown>>('task',{repo:ci(full),number},
    {order:[['id','desc']],limit:50,cols:['id','role','state','priority','parent','pull_url','comment_url','created_at','ended_at','merged_at','closed_at','review_state']});
   const origin=db.get<{id:number,number:number,kind:string,role:string,state:string}>('task',{repo:ci(full),parent:null,
    ...pullWhere(db,full,number)},{cols:['id','number','kind','role','state']});
   if(kind==='pr'&&origin)out.result_of={task:origin.id,number:origin.number,kind:origin.kind,role:origin.role,state:origin.state};
   const pend=db.find<{role:string,priority:number}>('pending_priority',{repo:full.toLowerCase(),number},{order:'role',cols:['role','priority']});
   if(pend.length)out.pending_priority=pend;
   const told=db.find<{role:string,instructions:string}>('pending_instructions',{repo:full.toLowerCase(),number},{order:'role',cols:['role','instructions']});
   if(told.length)out.pending_instructions=told;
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
  // Opens an issue as the App (a finding filed, findings.ts): unlabelled, so it is no work until someone gives it.
  async createIssue(repo:string,title:string,text:string){
   const p=project(repo);
   need();
   if(typeof title!=='string'||!title.trim())throw new ItemsError('invalid','An issue needs a title');
   const r=await call(p.installation_id,'POST',`/repos/${p.full_name}/issues`,{title:title.trim().slice(0,256),body:coordinatorBody(text.slice(0,60_000))});
   if(r.status===410)throw new ItemsError('invalid',`${p.full_name} has issues turned off`);
   if(r.status!==201&&r.status!==200)throw new ItemsError('unavailable',`GitHub answered ${r.status}`);
   const b=r.body as any;
   if(!Number.isSafeInteger(b?.number))throw new ItemsError('unavailable','GitHub did not say which issue it opened');
   api.invalidate(p.full_name);
   return {repo:p.full_name,number:b.number as number,url:typeof b?.html_url==='string'?b.html_url as string:githubUrl(db,p.full_name,`/issues/${b.number}`)};
  },
  // Merges a pull request through the App (HUB.md, The lead). Refused, with the reason, when it is a draft,
  // closed, conflicting (for a draft's, by the hub's own merge too), its head moved from sha, the method is not allowed, or (unless force) its checks
  // (the base branch's required ones when GitHub says which) fail or have not finished. A branch Kinetic
  // pushed for a task (kinetic/task-N) is deleted once merged. An issue proposal of Kinetic's whose base is no longer on
  // the target branch, or cannot be proved, is refused, with force too (ancestry.ts). beforeMerge throws to refuse at the last moment:
  // nothing is awaited between it and the merge request. observedBase: the base branch the caller decided on (auto-merge): another
  // one, now or as last read before the request, is refused as unchecked (#236). A draft's pull request whose scope changed since
  // it was opened and is not settled is refused, with force too (#310): read again as the last thing, and once more on the hub's
  // record as the request is sent. Partial work whose commits still close the issue goes out only as a squash that closes nothing.
  async merge(repo:string,number:number,o:{method?:string,sha?:string,title?:string,message?:string,force?:boolean,base?:string,observedBase?:string,author?:string,expectedChecks?:string[],beforeMerge?:()=>void}={}){
   const p=project(repo);
   need();
   const full=p.full_name,inst=p.installation_id;
   if(o.method!==undefined&&!(methods as readonly string[]).includes(o.method))throw new ItemsError('invalid','method is merge, squash or rebase');
   if(o.sha!==undefined&&!/^[0-9a-f]{40}$/.test(o.sha))throw new ItemsError('invalid','sha is the 40-character head commit');
   const pr=await pull(inst,full,number);
   if(o.base!==undefined&&(pr.base?.ref!==o.base||pr.mergeable!==true||pr.mergeable_state!=='clean'||typeof pr.user?.login!=='string'||pr.user.login.toLowerCase()!==o.author?.toLowerCase()))
    throw new ItemsError('invalid','Self-merge target, author or mergeability changed');
   if(pr.merged===true)throw new ItemsError('invalid',`${full}#${number} is already merged`);
   if(pr.state!=='open')throw new ItemsError('invalid',`${full}#${number} is closed`);
   if(pr.draft===true)throw new ItemsError('invalid',`${full}#${number} is a draft: mark it ready for review first`);
   const moved=(to:any)=>new ItemsError('unavailable',`${full}#${number} was not merged: its target changed from ${o.observedBase??pr.base?.ref} to ${to?.base?.ref} while it was checked. Look at it and merge it again`,true);
   if(o.observedBase!==undefined&&pr.base?.ref!==o.observedBase)throw moved(pr);
   const head=typeof pr.head?.sha==='string'?pr.head.sha:null;
   if(o.sha!==undefined&&head!==o.sha)throw new ItemsError('invalid',`${full}#${number} moved: its head is ${head}, not ${o.sha}`);
   if(pr.mergeable===false)throw new ItemsError('invalid',`${full}#${number} cannot be merged: ${pr.mergeable_state==='dirty'?'it conflicts with its base branch (item_update_branch cannot fix conflicts; an agent must)':`GitHub says ${pr.mergeable_state??'not mergeable'}`}`);
   const r0=await call(inst,'GET',`/repos/${full}`);
   const settings=r0.status===200?r0.body as any:{};
   const allowed=methods.filter(m=>settings?.[`allow_${m==='merge'?'merge_commit':m+'_merge'}`]!==false);
   let method:Method=(o.method as Method|undefined)??allowed[0]??'squash';
   if(!allowed.includes(method))throw new ItemsError('invalid',`${full} does not allow ${method} merges; it allows ${allowed.join(', ')||'none'}`);
   let checks:Awaited<ReturnType<typeof gate>>['checks']|null=null;
   if(head||kineticMain(full,pr.base?.ref)){
    const g=await gate(inst,full,head??'',String(pr.base?.ref??''),o.expectedChecks);
    checks=g.checks;
    if(o.force!==true&&(g.failing.length||g.pending.length))
     throw new ItemsError('invalid',`${full}#${number} is not ready: ${g.required?'required ':''}checks ${[g.failing.length?`failing: ${g.failing.join(', ')}`:'',g.pending.length?`pending: ${g.pending.join(', ')}`:''].filter(Boolean).join('; ')}. Wait for them, or pass force: true if the owner said to merge anyway`);
    if(head&&o.force!==true){
     const pending=await pendingMetadata(full,head,String(pr.base?.ref??''),g);
     if(pending)throw new ItemsError('invalid',`${full}#${number} is not ready: ${pending}`);
    }
   }
   let proposal=false;
   try{proposal=await proposalOnTarget(path=>call(inst,'GET',path),db,full,number,pr)}
   catch(e){
    if(!(e instanceof Ancestry))throw e;
    const busy=e.kind==='unavailable';
    throw new ItemsError(busy?'unavailable':'invalid',`${full}#${number} was not merged: ${e.message}`,busy);
   }
   // The scope said for it on the hub, if any was (scope-conflict.ts), and for partial work every commit it would merge.
   const unmerged=(why:string,again=true)=>new ItemsError('invalid',`${full}#${number} was not merged: ${why}`,again);
   const scopeNow=()=>{const s=pullScope(db,full,number);return s&&{s,said:wanted(s,liveText(pr))}};
   const scope=scopeNow();
   let commits:Awaited<ReturnType<typeof allCommits>>=[],last=pr;
   if(scope?.said==='partial')try{commits=await allCommits(path=>call(inst,'GET',path),full,number,pr)}
   catch(e){throw unmerged(`whether its commits close #${scope.s.draft.number} could not be read (${String((e as Error)?.message??e).slice(0,120)}). Try again, or ${giveAgain(scope.s.draft.number)}`)}
   // What it has at this head against the base as it is now, by the hub's own merge (#332): with force too, as any conflict. Not
   // GitHub's word, nor what the hub recorded of a revision that is not published.
   const stuck=head?await api.mergeBlocker(full,number,head,String(pr.base?.ref??'')):null;
   if(stuck)throw new ItemsError(stuck.kind==='base-conflict'?'invalid':'unavailable',`${full}#${number} was not merged: ${stuck.detail}`,true);
   // Retargeted since: neither its checks nor its bases were read for the branch it would merge into (#176).
   if(proposal||o.observedBase!==undefined||scope?.said){
    const now=await pull(inst,full,number).catch(e=>{throw new ItemsError('unavailable',`${full}#${number} was not merged: could not check that its target is still ${pr.base?.ref} (${String((e as Error)?.message??e).slice(0,100)}). Try again at the same head`,true)});
    if(now.base?.ref!==pr.base?.ref)throw moved(now);
    last=now;
   }
   // Re-read after the gate's network calls; beforeMerge then checks local authority as the PUT is sent.
   if(o.base!==undefined){
    const latest=await pull(inst,full,number);
    if(latest?.number!==number||latest.state!=='open'||latest.draft!==false||latest.merged!==false||
       latest.mergeable!==true||latest.mergeable_state!=='clean'||latest.head?.sha!==head||latest.base?.ref!==o.base||
       !isNamed(db,full,latest.base?.repo?.full_name)||typeof latest.user?.login!=='string'||latest.user.login.toLowerCase()!==o.author?.toLowerCase())
     throw new ItemsError('invalid','Self-merge requires the same clean, mergeable pull request');
    last=latest;
   }
   // As the request is sent, too: a scope given, or a revision made, while GitHub was read.
   const scopeHolds=()=>{
    const now=scopeNow(),conflict=now&&scopeConflict(now.s,liveText(last));
    if(conflict)throw unmerged(`${conflict.reason}. ${conflict.recovery}`);
    if((now?.said??null)!==(scope?.said??null))throw unmerged('its scope changed while it was checked. Merge it again');
   };
   scopeHolds();
   let title=o.title,message=o.message;
   if(scope?.said){
    if(liveText(last).head!==head)throw unmerged('its head moved while it was checked. Look at it and merge it again');
    const n=scope.s.draft.number,closing=scope.said==='partial'?closingCommits(commits,scope.s.names,n).length:0;
    if(scope.said==='partial'&&(closesIssue(title,scope.s.names,n)||closesIssue(message,scope.s.names,n)))throw unmerged(`it is partial work, and the title or message given closes #${n}: leave the closing words out`,false);
    if(closing){
     const why=`it is partial work and ${closing} of its commits still close${closing===1?'s':''} #${n}`;
     if(rayforceDev(full,last.base?.ref??null))throw unmerged(`${why}, which ${full} merges as they are: ${giveAgain(n)}`,false);
     if(!allowed.includes('squash'))throw unmerged(`${why}: only a squash leaves them out, and ${full} does not allow squash merges. Allow them, or ${giveAgain(n)}`,false);
     if(o.method!==undefined&&o.method!=='squash')throw unmerged(`${why}: a ${o.method} would close it. Merge it with method squash`,false);
     const plain=neutralSquash(commits,number,{title:title??String(last.title??''),...message!==undefined?{message}:{}});
     if(!plain||closesIssue(`${plain.title}\n${plain.message}`,scope.s.names,n))throw unmerged(`${why}, and a squash message without that and with all its credits does not fit. ${giveAgain(n).replace(/^c/,'C')}`,false);
     method='squash';title=plain.title;message=plain.message;
    }
   }
   const r=await call(inst,'PUT',`/repos/${full}/pulls/${number}/merge`,{merge_method:method,...head?{sha:head}:{},
    ...title!==undefined?{commit_title:String(title).slice(0,250)}:{},...message!==undefined?{commit_message:String(message).slice(0,16*1024)}:{}},undefined,
    ()=>{scopeHolds();o.beforeMerge?.()});
   // The base branch takes changes only through GitHub's merge queue: into it, at this head. The queue runs the checks and merges.
   if(r.status===405&&head&&/merge queue/i.test(String((r.body as any)?.message??''))){
    if(o.force===true)throw new ItemsError('invalid',`${full}#${number} was not merged: ${pr.base?.ref} takes changes only through GitHub's merge queue, and force does not go past it. Give it without force`);
    if(message!==undefined&&scope?.said==='partial'&&closingCommits(commits,scope.s.names,scope.s.draft.number).length)throw unmerged(`it is partial work whose commits close #${scope.s.draft.number}, and the merge queue takes no message without that: ${giveAgain(scope.s.draft.number)}`,false);
    const queued=await enqueue(inst,full,number,head,()=>{scopeHolds();o.beforeMerge?.()});
    api.invalidate(full);
    return {repo:full,number,merged:false,queued,sha:null,method:null,message:`${queued.already?'Already in':'Put in'} GitHub's merge queue at ${head.slice(0,12)}: not merged yet. GitHub merges it once the queue's checks pass; its merge or its removal comes as an event`,
     ...checks?{checks:{state:checks.state,failing:checks.failing}}:{}};
   }
   if(r.status!==200)throw refused(r,`${full}#${number} was not merged`);
   const b=r.body as any;
   api.invalidate(full);
   // The branch Kinetic pushed for a task goes once its work is merged.
   const ref=typeof pr.head?.ref==='string'?pr.head.ref:'';
   let branch_deleted:string|undefined;
   if(/^kinetic\/task-\d+$/.test(ref)&&isNamed(db,full,pr.head?.repo?.full_name)){
    const d=await call(inst,'DELETE',`/repos/${full}/git/refs/heads/${ref}`).catch(e=>{log({level:'warn',job:'project-items',repo:full,error:String((e as Error)?.message??e).slice(0,200)});return null});
    if(d&&(d.status===204||d.status===200||d.status===422))branch_deleted=ref;
   }
   return {repo:full,number,merged:b?.merged!==false,sha:typeof b?.sha==='string'?b.sha:null,message:typeof b?.message==='string'?b.message:null,method,
    ...checks?{checks:{state:checks.state,failing:checks.failing}}:{},...o.force===true?{forced:true}:{},...branch_deleted?{branch_deleted}:{}};
  },
  // Closes or reopens an issue or pull request, as the App.
  // before(): run once the change is known to make sense, before it is made (the closing comment).
  async setState(repo:string,number:number,state:'open'|'closed',before?:()=>Promise<void>,issueOnly=false){
   const p=project(repo);
   need();
   const full=p.full_name,inst=p.installation_id;
   const item=await call(inst,'GET',`/repos/${full}/issues/${number}`);
   if(item.status!==200)throw new ItemsError('not-found',`No item #${number} in ${full}`);
   const i=item.body as any,kind:'pr'|'issue'=i?.pull_request?'pr':'issue';
   if(issueOnly&&(i?.number!==number||'pull_request' in i||!['open','closed'].includes(i.state)||typeof i.html_url!=='string'||i.html_url.toLowerCase()!==githubUrl(db,full,`/issues/${number}`).toLowerCase()))
    throw new ItemsError('invalid',`Cannot verify that ${full}#${number} is an issue`);
   if(kind==='pr'&&i?.pull_request?.merged_at)throw new ItemsError('invalid',`${full}#${number} is merged`);
   if((i?.state==='closed'?'closed':'open')===state)throw new ItemsError('invalid',`${full}#${number} is already ${state}`);
   await before?.();
   const r=await call(inst,'PATCH',`/repos/${full}/${kind==='pr'?'pulls':'issues'}/${number}`,{state});
   if(r.status!==200)throw refused(r,`${full}#${number} was not ${state==='open'?'reopened':'closed'}`);
   api.invalidate(full);
   return {repo:full,number,kind,state};
  },
  // A review as the App: approve, request changes or comment, signed as Kinetic's coordinator.
  async review(repo:string,number:number,event:string,body?:string){
   const p=project(repo);
   need();
   const full=p.full_name;
   if(!['APPROVE','REQUEST_CHANGES','COMMENT'].includes(event))throw new ItemsError('invalid','event is APPROVE, REQUEST_CHANGES or COMMENT');
   const text=typeof body==='string'?body.trim():'';
   if(text.length>60_000)throw new ItemsError('invalid','body is at most 60000 characters');
   if(!text&&event!=='APPROVE')throw new ItemsError('invalid',`body says why: GitHub requires it to ${event==='COMMENT'?'comment':'request changes'}`);
   const pr=await pull(p.installation_id,full,number);
   if(pr.state!=='open')throw new ItemsError('invalid',`${full}#${number} is ${pr.merged?'merged':'closed'}`);
   const r=await call(p.installation_id,'POST',`/repos/${full}/pulls/${number}/reviews`,{event,...text?{body:coordinatorBody(text)}:{},...typeof pr.head?.sha==='string'?{commit_id:pr.head.sha}:{}});
   if(r.status!==200&&r.status!==201)throw refused(r,`The review on ${full}#${number} was not posted`);
   const b=r.body as any;
   return {repo:full,number,event,id:b?.id??null,state:typeof b?.state==='string'?b.state.toLowerCase():null,url:typeof b?.html_url==='string'?b.html_url:null};
  },
  // Adds and removes labels, any labels; GitHub creates a label added that the repository lacks.
  async labels(repo:string,number:number,add:string[]=[],remove:string[]=[]){
   const p=project(repo);
   need();
   const full=p.full_name,inst=p.installation_id;
   const ok=(l:unknown)=>typeof l==='string'&&l.trim()===l&&l.length>=1&&l.length<=50&&!/[\x00-\x1f,]/.test(l);
   if(!Array.isArray(add)||!Array.isArray(remove)||add.length+remove.length===0||add.length+remove.length>50||![...add,...remove].every(ok))
    throw new ItemsError('invalid','add and remove are label names (1 to 50 characters, no commas), at least one in all');
   const item=await call(inst,'GET',`/repos/${full}/issues/${number}`);
   if(item.status!==200)throw new ItemsError('not-found',`No item #${number} in ${full}`);
   const have=labelsOf(item.body),lower=(l:string)=>l.toLowerCase();
   const removed=have.filter(l=>remove.map(lower).includes(lower(l)));
   const added=[...new Set(add)].filter(l=>!have.map(lower).includes(lower(l))&&!remove.map(lower).includes(lower(l)));
   const next=[...have.filter(l=>!removed.includes(l)),...added];
   let r;
   // Only adding: add, so a label someone else changed meanwhile is kept. Otherwise set the whole list (names with spaces cannot be deleted one by one by path).
   if(!removed.length){if(!added.length)return {repo:full,number,labels:have,added,removed};r=await call(inst,'POST',`/repos/${full}/issues/${number}/labels`,{labels:added})}
   else r=await call(inst,'PUT',`/repos/${full}/issues/${number}/labels`,{labels:next});
   if(r.status!==200&&r.status!==201)throw refused(r,`The labels of ${full}#${number} were not changed`);
   api.invalidate(full);
   return {repo:full,number,labels:Array.isArray(r.body)?labelsOf({labels:r.body}):next,added,removed};
  },
  // Brings a pull request's branch up to date with its base (a merge of the base into it).
  async updateBranch(repo:string,number:number){
   const p=project(repo);
   need();
   const full=p.full_name;
   const pr=await pull(p.installation_id,full,number);
   if(pr.state!=='open')throw new ItemsError('invalid',`${full}#${number} is ${pr.merged?'merged':'closed'}`);
   const r=await call(p.installation_id,'PUT',`/repos/${full}/pulls/${number}/update-branch`,typeof pr.head?.sha==='string'?{expected_head_sha:pr.head.sha}:{});
   if(r.status!==202&&r.status!==200)throw refused(r,`${full}#${number} was not updated`);
   return {repo:full,number,updated:true,message:typeof (r.body as any)?.message==='string'?(r.body as any).message:null};
  },
  // A project's installation and name as registered (ItemsError when it is not a project), and GitHub through it.
  project,
  call:(repo:string,method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',path:string,body?:unknown,max?:number)=>{const p=project(repo);need();return call(p.installation_id,method,`/repos/${p.full_name}${path}`,body,max)},
  // GitHub's GraphQL API through the project's installation: the data, or null when it does not answer (a token without access, an error).
  // optional: a field whose refusal leaves the rest of the answer good (it is then null).
  async graphql(repo:string,query:string,variables:Record<string,unknown>,optional?:string):Promise<Record<string,any>|null>{
   const p=project(repo);
   const r=await call(p.installation_id,'POST','/graphql',{query,variables}).catch(()=>null);
   const body=r?.status===200?(r.body as any):null;
   const failed=(Array.isArray(body?.errors)?body.errors:body?.errors?[body.errors]:[]).some((e:any)=>!optional||!Array.isArray(e?.path)||!e.path.includes(optional));
   return body&&!failed&&body.data&&typeof body.data==='object'?body.data:null;
  },
  mergeBlocker:async(repo:string,number:number,head:string,base:string)=>await options.mergeBlocker?.(repo,number,head,base)??null,
  pendingMetadata,
  gate:(repo:string,head:string,baseRef:string)=>{const p=project(repo);need();return gate(p.installation_id,p.full_name,head,baseRef)},
  invalidate:(repo:string)=>{for(const st of ['open','closed','all'] as const)cache.delete(key(repo,st))},
 };
 return api;
}
export type ProjectItems=ReturnType<typeof projectItems>;
