import {liveSquash} from './live-squash';
import {rayforceRepo} from './squash';
import {duplicateReview,matchesReview,mergedReplacement,type Evidence} from './duplicate-review';
import {verdictOf,type Coordinator,type Task} from './coordinator';
import {ItemsError,kineticMain,type ProjectItems} from './project-items';
import {isWriter,writerAtHead,type Rules} from './rules';
import type {Emit,HubEvent,Store} from './store';
import {scopeStored} from './scope';
import {GateError,setUntil,untilRefs} from './gates';
import {createRoom} from './rooms';
import {itemRoom} from './room-names';
import {LEAD_WIRE} from '../shared/bus';
import {RETRO} from './catalog';
import {findingsOf,readsOf,roleExists,type Carried} from './carried';
import {ci,like,notNull,raw as rawWhere,type Where} from './rdb';
import {draftById,draftOfPull,parseCi} from './drafts';
import {draftScope,liveText,pullScope,replacementIssues,scopeConflict} from './scope-conflict';
import {notRunAt,type Ci} from './pull-rounds';

// One pull request's way to a merge, at its current head (HUB.md, Pull request status): which of
// Kinetic's roles ran there and what they concluded (task.verdict), which are running or queued and on
// whose agent, which results are stale (older heads), GitHub's checks, reviews, mergeability and labels,
// the issues it closes, the pull requests it depends on (named in its description, or stacked: its base
// is another pull request's branch), and from all of it the blockers and whether it is ready to merge.
// Read through the App on demand and kept for a few seconds. When what blocks a pull request Kinetic
// works on changes, a private pr.status event says so (topic items), so the lead is woken by the
// change instead of asking again. When a pull request merges, those recorded as waiting for it are checked again too.
//
// pr.status   subject OWNER/REPO#N, data {repo, number, url, title, head, kinetic, task?, ready_to_merge,
//             blockers, was: {ready_to_merge, blockers, head}|null, added, removed, not_run?}
//
// checks.not_run (and not_run on pr.status, when there are any): the jobs GitHub never ran at the head of a draft's pull
// request that the hub does nothing more about (pull-rounds.ts, draft.ci not-run, or fix-failed for no runner). They
// block nothing (the project's required checks decide that) and are named so no one takes them for tested.
//
// A merge is held on the hub, never on GitHub (HUB.md, Holding a merge): pr_hold / pr.hold keeps a
// pull request from being merged through Kinetic until it is released; pr_status shows it as a held
// blocker and item_merge refuses it.
//
// pr.held     subject OWNER/REPO#N, data {repo, number, by, by_kind, why, at, was?: {by, by_kind, why, at}}
// pr.released subject OWNER/REPO#N, data {repo, number, by, by_kind, held: {by, by_kind, why, at}, merged?}

export type Blocker={kind:'closed'|'draft'|'held'|'conflicts'|'base-conflict'|'checks-failing'|'checks-pending'|'changes-requested'|'review-required'|'behind-base'|'blocked-by-protection'|'mergeability-unknown'
 |'verdict-changes'|'findings-unresolved'|'verdict-unclear'|'verdict-missing'|'running'|'missing-role'|'dependency'|'scope-mismatch'
 |'squash-unknown'|'squash-subject'|'squash-scope'|'squash-migration'|'squash-credit'|'queued',detail:string,tasks?:string[]};
export type Hold={by:string,by_kind:'lead'|'advisor'|'operator'|'maintainer',why:string,at:number};
/** The lead's or the advisor's own hold, which either releases; any other is a person's. */
export const holdByAgents=(kind:string)=>kind==='lead'||kind==='advisor';
// What people said on GitHub since the head (comments, reviews): no blocker by itself, but the lead reads it.
export type Attention={kind:'comment'|'review',author:string,state?:string,at:number|null,url:string|null,text:string,note?:string};
export type RoleResult={writer_credit_at?:string,role:string,task:string,state:string,verdict:string|null,by:string|null,ref:string,current:boolean,stale:boolean,url:string|null};
// Internal evidence for backlog entries, kept off the public pr_status response.
export const squashCurrent=new WeakMap<PrStatus,()=>boolean>();
export const failedRuns=new WeakMap<PrStatus,number[]>();
// List reads and observers may finish after a subsequent read of the same PR.
function currentStatus(s:PrStatus):PrStatus{
 if(!s.ready_to_merge||squashCurrent.get(s)?.()!==false)return s;
 return {...s,ready_to_merge:false,blockers:[...s.blockers,{kind:'squash-unknown',detail:'Rayforce dev squash unknown: stale head observation'}]};
}
// Internal evidence for backlog accounting only. linked_issues also includes task origins and
// references that would not close an issue (e.g. on a stack branch).
export const closingIssues=Symbol('closingIssues');
export type PrStatus={[closingIssues]?:number[],repo:string,number:number,url:string,title:string,state:'open'|'closed'|'merged',draft:boolean,author:string|null,kinetic:boolean,
 // base.unverified: GitHub did not say whether another pull request is under the base branch.
 result_of?:{task:string,number:number,kind:string,role:string},head:{sha:string|null,ref:string|null},base:{ref:string|null,unverified?:true},labels:string[],
 linked_issues:number[],depends_on:{number:number,why:'body'|'stacked',state:string,merged:boolean,url:string}[],
 mergeable:boolean|null,mergeable_state:string|null,merge_state_status:string|null,review_decision:string|null,
 checks:{state:string,failing:string[],pending:string[],required:string[]|null,not_run:string[]},
 // reviews.unread: GitHub did not give all of them, so what is here may miss a change request: never ready to merge.
 reviews:{state:'approved'|'changes_requested'|'commented'|'none',reviews:{author:string|null,state:string,commit_id:string|null,current:boolean}[],unread?:true},
 roles:RoleResult[],running:{role:string,task:string,state:string,by:string|null,current:boolean}[],stale:{role:string,task:string,ref:string}[],
 required_roles:string[],missing_roles:string[],
 duplicate_review?:Evidence&{merged:boolean},
 // Change requests of roles that no longer exist, carried to the role that answers them now and not yet disposed of at this head (carried.ts).
 carried:Carried[],held:Hold|null,attention:Attention[],head_at:number|null,blockers:Blocker[],ready_to_merge:boolean,
 // updated_at: GitHub's time of the pull request as read, which orders its head among those the webhooks said.
 updated_at:number|null,computed_at:number};

const live=['open','assigned','waiting'];
// GitHub's verdict on a merge (GraphQL): the review the base branch's protection requires, the merge state,
// the head it is about, and its place in the merge queue (which an installation may not be let to read).
const verdictQuery='query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewDecision mergeStateStatus headRefOid mergeQueueEntry{position state}}}}';
// The merge states in which GitHub lets a pull request be merged (unstable: only checks that are not required fail).
const mergeableStates=['clean','has_hooks','unstable'];
// Those in which it does not, and the blockers that already say why. BLOCKED alone names no cause: it may be a required
// check or review GitHub does not name to the App, conversations to resolve, signed commits, a merge queue.
const blockingStates:Record<string,Blocker['kind'][]>={blocked:['review-required','changes-requested','checks-failing','checks-pending','draft','queued'],behind:[],dirty:['conflicts'],draft:['draft']};
// A merge state GitHub gave, in REST's lower case; null when it gave none or has not worked it out.
const knownState=(v:unknown)=>typeof v==='string'&&v.toLowerCase()!=='unknown'?v.toLowerCase():null;
// A branch Kinetic pushed for a task: once its pull request is merged, nothing carries what is merged into it any further.
const taskBranch=/^kinetic\/task-\d+$/;
const ttlMs=15_000;
// The most dependents one merge refreshes.
const dependentsMax=20;
// A person's write access to a repository, as GitHub answers it, kept this long (a failed answer, shorter).
const permissionMs=5*60_000,permissionErrorMs=15_000;
const loginPattern=/^[A-Za-z0-9-]{1,39}$/;
// Why a hold is given: a sentence or a few.
export const holdWhyLimit=500;
// The most pages of a hundred reviews read of one pull request; one with more, or with exactly that many (the last page
// full, so no end is seen), is never known whole: unread for good, unlike a page GitHub failed to give, read again later.
const reviewPagesMax=30,reviewStates=['approved','changes_requested','commented','dismissed','pending'];
// A login of a bot or app: never a person whose word is surfaced or counted.
const isBot=(u:any)=>u?.type==='Bot'||/\[bot\]$/.test(String(u?.login??''));
const excerpt=(t:unknown)=>{const x=String(t??'').replace(/\s+/g,' ').trim();return x.length>300?x.slice(0,299)+'…':x};
const when=(v:unknown)=>{const n=typeof v==='string'?Date.parse(v):NaN;return Number.isFinite(n)?n:null};
// A finished result's verdict: as kept when it finished, else (a result from before the hub kept verdicts)
// its stored final message's VERDICT line. Never guessed from prose; none while the task is not done (a
// reopened task's earlier verdict is not its current one).
const verdict=(t:Task)=>t.state==='done'?t.verdict??verdictOf(t.output):null;
// Whether the current result changed files: its patch, or task.changed, which outlives the patch
// retention.ts compacts away (schema.ts, user_version 19 fills it in for results from before). Not pull_url:
// a reopened task keeps the pull request an earlier attempt opened, whatever its latest attempt did.
export const changedFiles=(t:Pick<Task,'patch'|'changed'>)=>t.changed===1||!!t.patch.trim();
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;
// "Fixes #12", "closes #3, #4".
export function linkedIssues(body:string|null|undefined,self:number):number[]{
 const out=new Set<number>();
 for(const m of (body??'').matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+((?:#\d{1,9}(?:\s*,\s*|\s+and\s+|\s+)?)+)/gi))
  for(const n of m[1]!.matchAll(/#(\d{1,9})/g))if(Number(n[1])!==self)out.add(Number(n[1]));
 return [...out].slice(0,20);
}
// "Depends on #12", "follow-up to #3", "stacked on #4", "based on #5", "blocked by #6", "requires #7".
// A list goes on after a comma, "and", ", and" or only whitespace, and ends at anything else: "#1, #2, and see #3" names #1 and #2.
export function dependsOn(body:string|null|undefined,self:number):number[]{
 const out=new Set<number>();
 for(const m of (body??'').matchAll(/\b(?:depends\s+on|follows?[\s-]*up\s+(?:to|on)|follow-?up\s+(?:to|on|of)|stacked\s+on(?:\s+top\s+of)?|based\s+on|blocked\s+by|requires|needs)\s*:?\s+((?:#\d{1,9}(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s+)?)+)/gi))
  for(const n of m[1]!.matchAll(/#(\d{1,9})/g))if(Number(n[1])!==self)out.add(Number(n[1]));
 return [...out].slice(0,10);
}

// A check to run later, and how to call it off: a timer, unless tests give their own to run it when they choose.
export type Later=(run:()=>void,ms:number)=>{cancel():void};
const timer:Later=(run,ms)=>{const t=setTimeout(run,ms);(t as {unref?:()=>void}).unref?.();return {cancel:()=>clearTimeout(t)}};
// Blockers that are GitHub's own and may clear with no webhook to say so (#235): a block it does not explain, a merge state it has
// not worked out, its REST and GraphQL answers disagreeing or about different heads (#233), reviews it did not give (#321).
const transient=new Set<Blocker['kind']>(['blocked-by-protection','mergeability-unknown']);

export function prStatus(store:Store,coord:Coordinator,items:ProjectItems|null,rules:Rules|null,
 options:{delayMs?:number,recheckMs?:number,later?:Later,log?:(line:Record<string,unknown>)=>void}={}){
 const {db}=store,log=options.log??(()=>{}),delayMs=options.delayMs??3000,recheckMs=options.recheckMs??60_000,later=options.later??timer;
 const cache=new Map<string,{at:number,value:Promise<PrStatus>,live?:boolean}>();
 const defaults=new Map<string,{at:number,branch:string}>();
 const key=(repo:string,n:number)=>`${repo.toLowerCase()}#${n}`;
 const need=()=>{if(!items)throw new ItemsError('unavailable','This hub does not act as a GitHub App');return items};
 const by=(task:number)=>db.get<{login:string|null}>('attempt',{task},{order:[['n','desc']],cols:['login']})?.login??null;
 const get=async(repo:string,path:string)=>{const r=await need().call(repo,'GET',path);return r.status===200?r.body:null};
 // Every column read: a projection may not name a column by (Rayfall's select takes by: as its grouping).
 const heldRow=(repo:string,number:number):Hold|null=>{const r=db.get<Hold>('pr_hold',{repo:repo.toLowerCase(),number});return r&&{by:r.by,by_kind:r.by_kind,why:r.why,at:r.at}};
 // Whether a person may write to repo (admin, maintain or write), as GitHub says: true, false, or null
 // when GitHub could not say (then their change request counts, as it would on GitHub).
 const permissions=new Map<string,{at:number,ms:number,value:boolean|null}>();
 async function writes(repo:string,login:string|null,strict:boolean):Promise<boolean|null>{
  if(!login||!loginPattern.test(login))return strict?null:false;
  const k=`${repo.toLowerCase()} ${login.toLowerCase()}`,c=permissions.get(k);
  if(!strict&&c&&store.now()-c.at<c.ms)return c.value;
  let value:boolean|null;
  try{
   const r=await need().call(repo,'GET',`/collaborators/${login}/permission`);
   const b=record(r.body);
   const known=['admin','maintain','write','triage','read','none'].includes(b?.permission);
   const writer=['admin','maintain','write'];
   value=r.status===404?false:r.status===200&&(!strict||known)?writer.includes(b?.permission)||writer.includes(b?.role_name):null;
  }catch{value=null}
  permissions.set(k,{at:store.now(),ms:value===null?permissionErrorMs:permissionMs,value});
  if(permissions.size>5000)for(const [x,v] of permissions)if(store.now()-v.at>=v.ms)permissions.delete(x);
  return value;
 }

 // The reviews of a pull request, oldest first, every page of them. whole: GitHub gave them all, each with its author (null: an
 // account since deleted) and a state it has. Those read before a page it refused or garbled are given all the same, and those
 // on both sides of what a short page with a next one left out (page N starts at review 100*(N-1)+1 whatever the one before
 // gave): a change request among them counts, but no lack of one does. A page the one before it named has reviews: an empty
 // one left them out.
 async function allReviews(repo:string,number:number):Promise<{list:any[],whole:boolean}>{
  const list:any[]=[],seen=new Set<number>();
  let cut=false,named=false;
  for(let page=1;page<=reviewPagesMax;page++){
   const r=await need().call(repo,'GET',`/pulls/${number}/reviews?per_page=100${page>1?`&page=${page}`:''}`,undefined,8*1024*1024);
   if(r.status!==200||!Array.isArray(r.body))return {list,whole:false};
   for(const x of r.body){
    if(!Number.isSafeInteger(x?.id)||seen.has(x.id)||x.user!==null&&(typeof x.user?.login!=='string'||!x.user.login)||
     typeof x.state!=='string'||!reviewStates.includes(x.state.toLowerCase()))return {list,whole:false};
    seen.add(x.id);list.push(x);
   }
   if(named&&!r.body.length)cut=true;
   named=!!r.next;
   if(r.body.length<100){if(!r.next)return {list,whole:!cut};cut=true}
  }
  return {list,whole:false};
 }

 // Null while GitHub does not say: then no base is taken for it.
 async function defaultBranch(repo:string):Promise<string|null>{
  const d=defaults.get(repo.toLowerCase());
  if(d&&store.now()-d.at<600_000)return d.branch;
  const branch=record(await get(repo,''))?.default_branch;
  if(typeof branch!=='string')return null;
  defaults.set(repo.toLowerCase(),{at:store.now(),branch});
  return branch;
 }

 async function compute(repo0:string,number:number,strict=false):Promise<PrStatus>{
  const p=need().project(repo0),repo=p.full_name;
  const r=await need().call(repo,'GET',`/pulls/${number}`);
  if(r.status===404)throw new ItemsError('not-found',`No pull request #${number} in ${repo}`);
  if(r.status!==200)throw new ItemsError('unavailable',`Could not read ${repo}#${number}: GitHub answered ${r.status}`);
  const pr=r.body as Record<string,any>;
  const head=typeof pr.head?.sha==='string'?pr.head.sha:null,baseRef=typeof pr.base?.ref==='string'?pr.base.ref:null;
  const state:PrStatus['state']=pr.merged===true||pr.merged_at?'merged':pr.state==='closed'?'closed':'open';
  const labels=(Array.isArray(pr.labels)?pr.labels:[]).map((l:any)=>typeof l==='string'?l:l?.name).filter((n:unknown):n is string=>typeof n==='string');
  const url=typeof pr.html_url==='string'?pr.html_url:`https://github.com/${repo}/pull/${number}`;
  // Kinetic's part: the task whose result this pull request is, and the tasks on it.
  const origin=coord.tasksForPull(repo,number)[0]??null;
  const ownBranch=typeof pr.head?.ref==='string'&&taskBranch.test(pr.head.ref);
  const kinetic=!!origin||ownBranch;
  const tasks=db.find<Task>('task',{repo:ci(repo),number,kind:'pr',parent:null},{order:'id'});
  // A pushed correction earns credit only for the attempt that made it: a task reopened and finished
  // again since keeps attempt 1's receipt (corrected_at before its latest end), which is not its result.
  const credited=(t:Task)=>writerAtHead(t,head)==='pushed'&&t.corrected_at!=null&&t.ended_at!==null&&t.ended_at<=t.corrected_at;
  const roles:RoleResult[]=[],stale:PrStatus['stale']=[];
  for(const role of [...new Set(tasks.map(t=>t.role))]){
   const mine=tasks.filter(t=>t.role===role);
   const atHead=mine.filter(t=>t.ref===head&&!['superseded','cancelled'].includes(t.state)).at(-1)??null;
   const lastDone=mine.filter(t=>t.state==='done').at(-1)??null;
   const t=atHead??lastDone??mine.at(-1)!;
   const current=t.ref===head;
   roles.push({...credited(t)&&head?{writer_credit_at:head}:{},role,task:String(t.id),state:t.state,verdict:verdict(t),by:by(t.id),ref:t.ref,current,stale:!current||t.stale_at!==null,url:t.comment_url});
   if(lastDone&&(lastDone.ref!==head||lastDone.stale_at!==null))stale.push({role,task:String(lastDone.id),ref:lastDone.ref});
  }
  const running=tasks.filter(t=>live.includes(t.state)).map(t=>({role:t.role,task:String(t.id),state:t.state==='open'?'queued':t.state==='assigned'?'running':'waiting',by:t.state==='open'?null:by(t.id),current:t.ref===head}));
  // GitHub: checks at the head, reviews, dependencies.
  const gate=state==='open'&&(head||kineticMain(repo,baseRef))?await need().gate(repo,head??'',baseRef??''):null;
  const {list:given,whole}=await allReviews(repo,number);
  if(strict&&(!whole||given.length>=100||given.some(x=>x.user===null)))throw new ItemsError('unavailable','Cannot verify all reviews for self-merge');
  const raw=given.map((x:any)=>({author:typeof x?.user?.login==='string'?x.user.login:null,state:String(x?.state??'').toLowerCase(),commit_id:typeof x?.commit_id==='string'?x.commit_id:null,
   bot:isBot(x?.user),at:when(x?.submitted_at),url:typeof x?.html_url==='string'?x.html_url:null,body:x?.body}));
  const list=raw.map(({author,state,commit_id})=>({author,state,commit_id}));
  // Each reviewer's standing review: their last approval or change request (a dismissal clears it), else their last comment.
  const standing=new Map<string,{author:string|null,state:string,commit_id:string|null,current:boolean}>();
  for(const x of list){
   const k=x.author??'?',was=standing.get(k);
   if(x.state==='approved'||x.state==='changes_requested'||x.state==='dismissed'||!was||was.state==='commented')standing.set(k,{...x,current:x.commit_id===head});
  }
  const reviews=[...standing.values()].filter(x=>x.state!=='dismissed'&&x.state!=='pending');
  const reviewState=reviews.some(x=>x.state==='changes_requested')?'changes_requested':reviews.some(x=>x.state==='approved')?'approved':reviews.length?'commented':'none';
  const deps=new Map<number,'body'|'stacked'>();
  for(const n of dependsOn(pr.body,number))deps.set(n,'body');
  // Stacked: the pull request whose head is this one's base branch. The branch goes into the query as
  // is (a '/' as in kinetic/task-N is fine there; the App's path check refuses any '%'), so a branch with
  // characters that would need encoding is not asked about, and blocks as a dependency of unknown state.
  // Only a list GitHub gave says there is none: no answer, or another one, leaves the base unverified, and blocks too.
  let unknownBase:string|null=null,unverified=false,noPull=false;
  if(baseRef&&state==='open'&&baseRef!==await defaultBranch(repo)){
   if(/^[A-Za-z0-9._/-]+$/.test(baseRef)){
    const owner=repo.split('/')[0]!;
    const under=await get(repo,`/pulls?head=${owner}:${baseRef}&state=all&per_page=5`).catch(()=>null);
    if(!Array.isArray(under)||!under.every(u=>Number.isSafeInteger(u?.number)&&u.number>0))unverified=true;
    else{
     const u=under.find(u=>u.number!==number);
     if(u)deps.set(u.number,'stacked');else noPull=taskBranch.test(baseRef);
    }
   }else unknownBase=baseRef;
  }
  if(strict&&deps.size>5)throw new ItemsError('unavailable','Cannot verify all dependencies for self-merge');
  const depends_on:PrStatus['depends_on']=[];
  // The first five named other than the one under its base, and that one always. Those it names beyond them are
  // not looked up (nor any dependsOn left out past ten): what this selection leaves out blocks, never passes unread.
  let named=0;
  const listed=[...deps],checked=listed.filter(([,why])=>why==='stacked'||++named<=5);
  const unchecked=listed.filter(x=>!checked.includes(x)).map(([n])=>n);
  for(const [n,why] of checked){
   const d=record(await get(repo,`/pulls/${n}`))??record(await get(repo,`/issues/${n}`));
   const merged=d?.merged===true||!!d?.merged_at||!!d?.pull_request?.merged_at;
   depends_on.push({number:n,why,state:merged?'merged':d?.state==='closed'?'closed':d?'open':'unknown',merged,url:`https://github.com/${repo}/pull/${n}`});
  }
  // GitHub's own verdict: what its branch protection still wants (reviewDecision, mergeStateStatus),
  // when the installation's token can ask GraphQL; otherwise the pull request's mergeable_state alone.
  const gql=state==='open'?await need().graphql(repo,verdictQuery,{owner:repo.split('/')[0],name:repo.split('/')[1],number},'mergeQueueEntry'):null;
  const g=record(record(gql?.repository)?.pullRequest);
  const reviewDecision=typeof g?.reviewDecision==='string'?g.reviewDecision:null,mergeStateStatus=typeof g?.mergeStateStatus==='string'?g.mergeStateStatus:null;
  // It is read after the pull request, which may have moved between the two: the head GraphQL answered for when it is another.
  const otherHead=head&&typeof g?.headRefOid==='string'&&g.headRefOid!==head?g.headRefOid:null;
  // What people said since the head: when its commit was made (GitHub's committer date), their comments
  // after it and their reviews of it or after it. No head date: the newest of them.
  const headAt=head&&state==='open'?when(record(record(record(await get(repo,`/commits/${head}`))?.commit)?.committer)?.date):null;
  const comments=state==='open'?await get(repo,`/issues/${number}/comments?per_page=100${headAt!==null?`&since=${new Date(headAt).toISOString()}`:''}`):null;
  const attention:Attention[]=[];
  for(const x of Array.isArray(comments)?comments:[]){
   if(isBot(x?.user)||x?.performed_via_github_app||typeof x?.user?.login!=='string')continue;
   const at=when(x?.created_at);
   if(headAt!==null&&at!==null&&at<headAt)continue;
   attention.push({kind:'comment',author:x.user.login,at,url:typeof x?.html_url==='string'?x.html_url:null,text:excerpt(x?.body)});
  }
  if(state==='open')for(const x of raw){
   if(x.bot||!x.author||x.state==='pending'||x.state==='dismissed')continue;
   if(headAt!==null&&x.commit_id!==head&&!(x.at!==null&&x.at>=headAt))continue;
   attention.push({kind:'review',author:x.author,state:x.state,at:x.at,url:x.url,text:excerpt(x.body)});
  }
  // Jobs GitHub never ran at this head, as the draft's checks say (pull-rounds.ts): named, never a blocker.
  const draft=state==='open'?draftOfPull(db,repo,number):null;
  const notRun=draft?notRunAt(parseCi(draft.ci) as Ci|null,head):[];
  const linked=linkedIssues(pr.body,number);
  const closing=!kinetic&&pr.state==='open'&&pr.draft===false&&pr.user?.type!=='Bot'&&
   otherHead===null&&knownState(mergeStateStatus)!=='draft'&&knownState(pr.mergeable_state)!=='draft'&&
   baseRef&&baseRef===pr.base?.repo?.default_branch
   ?replacementIssues(repo,liveText(pr)):[];
  // A Kinetic fix closes its issue; partial work (scope.ts, task.scope) leaves it open.
  if(origin?.kind==='issue'&&!scopeStored(origin).partial&&!linked.includes(origin.number))linked.unshift(origin.number);
  // What the project's rules want done at this head.
  const required=rules?(await rules.required({repo,kind:'pr',number,head,base:baseRef,draft:pr.draft===true,
   bot:pr.user?.type==='Bot'||String(pr.user?.login??'').endsWith('[bot]'),labels,url,kinetic})).map(x=>x.role):[];
  // Credit a confirmed correction as a write at the new head, never as a verdict there.
  const resultAtHead=new Map<string,Task>();
  for(const t of tasks)if(t.state==='done'&&(t.ref===head||credited(t))&&t.stale_at===null)resultAtHead.set(t.role,t);

  const runningAtHead=new Set(running.filter(x=>x.current).map(x=>x.role));
  const missing=required.filter(r=>!resultAtHead.has(r));
  // What stands between it and a merge.
  const blockers:Blocker[]=[];
  if(state!=='open')blockers.push({kind:'closed',detail:state==='merged'?'already merged':'closed'});
  const held=heldRow(repo,number);
  if(held&&state==='open')blockers.push({kind:'held',detail:`held on the hub by ${held.by} (${held.by_kind}): ${held.why}. Release it with pr_release once that is settled`});
  const inQueue=record(g?.mergeQueueEntry);
  if(inQueue&&!otherHead)blockers.push({kind:'queued',detail:`in GitHub's merge queue${Number.isSafeInteger(inQueue.position)?` at position ${inQueue.position}`:''}${typeof inQueue.state==='string'?` (${inQueue.state.toLowerCase()})`:''}: GitHub merges it once the queue's checks pass, nothing to do`});
  if(pr.draft===true)blockers.push({kind:'draft',detail:'a draft: mark it ready for review first'});
  // Another scope than it was opened with was given or reported since, or its text does not say the one it has (scope-conflict.ts).
  const scoped=state==='open'?pullScope(db,repo,number):null;
  const conflict=scoped&&scopeConflict(scoped,liveText(pr));
  if(conflict)blockers.push({kind:'scope-mismatch',detail:`${conflict.reason}. To settle it: ${conflict.recovery}`});
  // REST's merge state, else GraphQL's; one GraphQL gave for another head says nothing of this one.
  const restState=knownState(pr.mergeable_state),graphqlState=otherHead?null:knownState(mergeStateStatus),ghState=restState??graphqlState;
  if(pr.mergeable===false||ghState==='dirty')blockers.push({kind:'conflicts',detail:ghState==='dirty'?'conflicts with its base branch: an agent must resolve them':`GitHub says ${ghState??'not mergeable'}`});
  // GitHub sees none: what a draft has published at this head, merged by the hub into the base as it is now (publish.ts, #332).
  else if(state==='open'&&head&&baseRef){const stuck=await need().mergeBlocker(repo,number,head,baseRef);if(stuck)blockers.push(stuck)}
  if(gate?.failing.length)blockers.push({kind:'checks-failing',detail:`${gate.required?'required ':''}checks failing: ${gate.failing.join(', ')}`});
  if(gate?.pending.length)blockers.push({kind:'checks-pending',detail:`${gate.required?'required ':''}checks pending: ${gate.pending.join(', ')}`});
  if(gate&&head){
   const pending=await need().pendingMetadata(repo,head,baseRef??'',gate);
   if(pending)blockers.push({kind:'checks-pending',detail:pending});
  }
  // A person with write access asked for changes and has not approved since (nor was the review dismissed):
  // it blocks, whatever the branch protection says. Anyone else's change request is for the lead to read.
  const asked:string[]=[];
  for(const x of reviews.filter(x=>x.state==='changes_requested')){
   // An app's or a bot's (Kinetic's own item_review among them) is a deliberate change request: it counts.
   const w=raw.some(y=>y.author===x.author&&y.bot)?true:await writes(repo,x.author,strict);
   if(w===false){
    const r=raw.filter(y=>y.author===x.author&&y.state==='changes_requested').at(-1);
    if(r&&!attention.some(a=>a.kind==='review'&&a.url===r.url&&a.author===r.author&&a.at===r.at))
     attention.push({kind:'review',author:x.author!,state:'changes_requested',at:r.at,url:r.url,text:excerpt(r.body)});
    for(const a of attention)if(a.kind==='review'&&a.author===x.author&&a.state==='changes_requested')a.note='asks for changes without write access: no blocker, read it';
   }else asked.push(`${x.author??'someone'}${w===null?' (GitHub did not say whether they may write; counted)':''}`);
  }
  if(asked.length)blockers.push({kind:'changes-requested',detail:`changes requested on GitHub by ${asked.join(', ')}, not approved by them since`});
  else if(reviewDecision==='CHANGES_REQUESTED')blockers.push({kind:'changes-requested',detail:'GitHub says changes were requested (review decision CHANGES_REQUESTED)'});
  // What was not read may be a change request: no approval, and no word that there is none.
  if(!whole&&state==='open')blockers.push({kind:'mergeability-unknown',detail:'GitHub did not give all of its reviews, so whether one asks for changes is unknown; ask again in a moment'});
  if(state==='open'){
   if(reviewDecision==='REVIEW_REQUIRED')blockers.push({kind:'review-required',detail:`the base branch's protection requires an approving review${reviews.some(x=>x.state==='approved')?' from someone who may approve (an approval so far does not count: stale, or not by a code owner or a member with write access)':whole?', and there is none':''} (GitHub's review decision: REVIEW_REQUIRED)`});
   if(ghState==='behind')blockers.push({kind:'behind-base',detail:`behind ${baseRef??'its base branch'}, which must be up to date before merging: update the branch (item_update_branch)`});
   // GitHub blocks the merge, by either answer, and nothing above says why: the states as read, never a guessed cause. Two
   // answers that differ are told apart from a block GitHub does not explain.
   const answers=`REST mergeable_state ${pr.mergeable_state??'null'}; GraphQL ${g?`mergeStateStatus ${mergeStateStatus??'null'}, reviewDecision ${reviewDecision??'null'}${otherHead?', for another head':''}`:'did not answer'}`;
   const explained=(state:string)=>blockers.some(b=>blockingStates[state]!.includes(b.kind));
   const disagree=`GitHub's REST and GraphQL answers disagree (${answers}): not ready while either blocks the merge`;
   if(ghState==='blocked'&&!explained(ghState))
    blockers.push({kind:'blocked-by-protection',detail:restState&&graphqlState&&restState!==graphqlState?disagree:`GitHub blocks the merge and its answers do not say why (${answers})`});
   if(restState&&mergeableStates.includes(restState)&&graphqlState&&graphqlState in blockingStates&&!explained(graphqlState))
    blockers.push({kind:'mergeability-unknown',detail:disagree});
   if(otherHead)blockers.push({kind:'mergeability-unknown',detail:`GitHub's REST and GraphQL answers are for different heads (REST ${head!.slice(0,12)}, GraphQL ${otherHead.slice(0,12)}): it may have moved while it was read; ask again in a moment`});
   else if(ghState===null||!['clean','has_hooks','unstable','blocked','behind','dirty','draft'].includes(ghState))
    blockers.push({kind:'mergeability-unknown',detail:`GitHub has not worked out whether it can be merged yet (${ghState??'unknown'}); ask again in a moment`});
  }
  // A role that reads and no longer exists for the repository asks for changes through its carried findings (carried.ts).
  const exists=(role:string)=>isWriter(role)||role===RETRO||roleExists(db,role,repo);
  const against=roles.filter(x=>x.current&&!x.stale&&x.state==='done'&&x.verdict==='changes'&&exists(x.role));
  // Kinetic's read results (every role that does not write) that speak for this pull request: those on it,
  // and those on the revisions of the draft it publishes (carried.ts, readsOf).
  const reads=readsOf(db,repo,number,head,tasks);
  // A draft review at the published head asking for changes blocks as one on the pull request does.
  for(const r of reads)if(r.atHead&&r.t.kind==='issue'&&verdict(r.t)==='changes'&&exists(r.t.role)&&!against.some(x=>x.task===String(r.t.id)))
   against.push({role:r.t.role,task:String(r.t.id),state:'done',verdict:'changes',by:by(r.t.id),ref:r.t.ref,current:true,stale:false,url:r.t.comment_url});
  // Findings that do not go away with the head: per role, its latest result that decided (approve or
  // changes); when that asked for changes at an earlier head, nothing of the role approved since. A role
  // that no longer exists cannot be given again: its change request is carried to the role that supersedes
  // it (review), and stands until a result of that role at this head disposes of it by its task
  // (DISPOSITION: <task> addressed|obsolete); an approval that does not name it clears nothing.
  const {unresolved,carried}=findingsOf(db,repo,reads);
  // A required role's current result passes on an explicit VERDICT: approve; changes asks for changes and
  // comment cannot tell, whatever the role. Without a VERDICT line it passes only as a change: a result
  // that changed files (durably, past compaction) of a named writer role (rules.ts, isWriter). Every other
  // role fails closed, whatever its name or prompt, so a review-like role cannot pass on prose or an edit.
  const unclear:string[]=[],unread:string[]=[];
  for(const r of required){
   const t=resultAtHead.get(r);
   if(!t)continue;
   const name=`${r} (task ${t.id})`,write=isWriter(r)&&changedFiles(t);
   // Credited for its correction at this head: a write here, never a verdict (that was about the old head).
   if(t.ref!==head){if(!write)unread.push(`${name}, credited for a correction but with no change of its own`);continue}
   const v=verdict(t);
   if(v==='changes'){if(!against.some(x=>x.task===String(t.id)))against.push({...roles.find(x=>x.role===r)!,task:String(t.id),verdict:v})}
   else if(v==='comment')unclear.push(name);
   else if(v!=='approve'&&!write)unread.push(name);
  }
  if(against.length)blockers.push({kind:'verdict-changes',detail:`Kinetic ${against.map(x=>`${x.role} (task ${x.task})`).join(', ')} asked for changes at this head`,tasks:against.map(x=>x.task)});
  if(unresolved.length||carried.length){
   const parts:string[]=[];
   if(unresolved.length)parts.push(`Kinetic ${unresolved.map(x=>`${x.role} (task ${x.task}, at ${x.where})`).join(', ')} asked for changes at an earlier head, and no result of ${unresolved.length===1?'that role':'those roles'} approved since: the findings stand until a review at this head approves (item_give the role again with the findings as context)`);
   for(const to of new Set(carried.map(x=>x.to))){
    const mine=carried.filter(x=>x.to===to),ids=mine.map(x=>x.task),gone=[...new Set(mine.map(x=>x.role))];
    parts.push(`Kinetic ${mine.map(x=>`${x.role} (task ${x.task}, at ${x.where})`).join(', ')} asked for changes, and ${gone.join(', ')} no longer ${gone.length===1?'exists':'exist'} for ${repo}: `
     +`${mine.length===1?'its findings are':'their findings are'} carried to ${to} and stand until a result of ${to} at this head disposes of ${mine.length===1?'that task':'each task'}`
     +(mine.some(x=>!x.asked)?` (${roleExists(db,to,repo)?`item_give ${to}: the hub attaches ${ids.map(t=>`task ${t}`).join(', ')} and asks for DISPOSITION: ${ids.length===1?ids[0]:'<task>'} addressed|obsolete|outstanding`:`the project has no ${to} role`})`:'')
     +mine.filter(x=>x.asked).map(x=>`; ${to} (task ${x.asked!.task}) was asked about task ${x.task} at this head and ${x.asked!.outcome==='outstanding'?'says it is outstanding: a writer round from the findings answers it':'said nothing of it: the lead decides'}`).join(''));
   }
   blockers.push({kind:'findings-unresolved',detail:parts.join('; '),tasks:[...unresolved.map(x=>x.task),...carried.map(x=>x.task)]});
  }
  if(unclear.length)blockers.push({kind:'verdict-unclear',detail:`Kinetic ${unclear.join(', ')} could not tell at this head (VERDICT: comment); the rules want an approval`});
  if(unread.length)blockers.push({kind:'verdict-missing',detail:`Kinetic ${unread.join(', ')} finished at this head without a VERDICT line, so whether it approves is unknown: run the role again (task_reopen), and if it keeps happening make its role prompt ask for VERDICT: approve, changes or comment as the last line`});
  const inFlight=running.filter(x=>x.current);
  if(inFlight.length)blockers.push({kind:'running',detail:`${inFlight.map(x=>`${x.role} ${x.state}${x.by?` on ${x.by}'s agent`:''} (task ${x.task})`).join(', ')}`});
  const notStarted=missing.filter(r=>!runningAtHead.has(r));
  if(notStarted.length&&state==='open')blockers.push({kind:'missing-role',detail:`the project's rules want ${notStarted.join(', ')} at this head, not done yet`});
  const open=depends_on.filter(d=>!d.merged);
  if(open.length)blockers.push({kind:'dependency',detail:`depends on ${open.map(d=>`#${d.number} (${d.why==='stacked'?'its base branch':'named'}, ${d.state})`).join(', ')}, not merged`});
  if(unchecked.length)blockers.push({kind:'dependency',detail:`its description names more than five pull requests it depends on, and Kinetic checks only the first five (and the one under its base branch); those not checked include ${unchecked.slice(0,3).map(n=>`#${n}`).join(', ')}, so whether they are merged is unknown: edit its description to name at most five`});
  // Merged into a kinetic/task-N branch that is merged itself, its change would go no further: blocked until it has another base.
  const landed=baseRef&&taskBranch.test(baseRef)?depends_on.find(d=>d.why==='stacked'&&d.merged):undefined;
  if(landed)blockers.push({kind:'dependency',detail:`its base branch ${baseRef} was merged already (#${landed.number}), so a merge into it would go no further: change its base on GitHub to the branch it is meant for`});
  if(noPull)blockers.push({kind:'dependency',detail:`its base branch ${baseRef} is a Kinetic task's and GitHub lists no pull request of it, so Kinetic cannot tell whether it was merged: change its base on GitHub to the branch it is meant for`});
  if(unverified)blockers.push({kind:'dependency',detail:`GitHub did not say whether another pull request is under its base branch ${baseRef}: ask again in a moment`});
  if(unknownBase!==null)blockers.push({kind:'dependency',detail:`its base branch ${JSON.stringify(unknownBase.slice(0,100))} is not the default branch, and Kinetic cannot look up the pull request under it`});
  // Routing advice only. Keep the verdict and every blocker, including the merge hold.
  const duplicate=kinetic&&state==='open'&&!unresolved.length&&!carried.length&&against.length
   ?duplicateReview(against.map(a=>tasks.find(t=>a.task===String(t.id)))):null;
  const comparison=duplicate&&matchesReview(duplicate,head,baseRef,pr.base?.sha)
   ?{...duplicate,merged:await mergedReplacement(need(),repo,duplicate)}:null;
  if(draft&&rayforceRepo(repo)&&(!baseRef||baseRef==='dev')){
   if(!baseRef||otherHead)blockers.push({kind:'squash-unknown',detail:'Rayforce dev squash unknown: missing base or inconsistent head'});
   else blockers.push(...await liveSquash(db,coord,need(),draft,number,pr));
  }
  const result:PrStatus={repo,number,url,...comparison?{duplicate_review:comparison}:{},title:String(pr.title??''),state,draft:pr.draft===true,author:typeof pr.user?.login==='string'?pr.user.login:null,kinetic,
   ...origin?{result_of:{task:String(origin.id),number:origin.number,kind:origin.kind,role:origin.role}}:{},
   head:{sha:head,ref:typeof pr.head?.ref==='string'?pr.head.ref:null},base:{ref:baseRef,...unverified?{unverified}:{}},labels,linked_issues:linked,...closing.length?{[closingIssues]:closing}:{},depends_on,
   mergeable:typeof pr.mergeable==='boolean'?pr.mergeable:null,mergeable_state:typeof pr.mergeable_state==='string'?pr.mergeable_state:null,
   merge_state_status:mergeStateStatus,review_decision:reviewDecision,
   checks:gate?{state:gate.failing.length?'failure':gate.pending.length?'pending':gate.checks.runs.length?'success':'none',failing:gate.failing,pending:gate.pending,required:gate.required,not_run:notRun}
    :{state:'none',failing:[],pending:[],required:null,not_run:notRun},
   reviews:{state:reviewState,reviews,...whole?{}:{unread:true as const}},roles,running,stale,required_roles:required,missing_roles:missing,carried,held:state==='open'?held:null,
   attention:attention.sort((a,b)=>Number(!!b.note)-Number(!!a.note)||(b.at??0)-(a.at??0)).slice(0,5),head_at:headAt,blockers,
   // Kinetic's gates and GitHub's: nothing blocks, and GitHub's merge state lets it merge.
   ready_to_merge:state==='open'&&blockers.length===0&&ghState!==null&&mergeableStates.includes(ghState),updated_at:when(pr.updated_at),computed_at:store.now()};
  if(gate?.failedRuns)failedRuns.set(result,gate.failedRuns);
  return result;
 }

 function status(repo:string,number:number,fresh=false,again=false):Promise<PrStatus>{
  const k=key(repo,number),c=cache.get(k);
  // Share an in-flight read, but never offer a settled live squash as a fresh queue check.
  if(c&&!fresh&&!c.live&&store.now()-c.at<ttlMs)return c.value;
  const value:Promise<PrStatus>=compute(repo,number).then((s):PrStatus|Promise<PrStatus>=>{
   // Retargeting to dev need not change the head or deliver a webhook.
   const draft=s.state==='open'&&rayforceRepo(repo)?draftOfPull(db,repo,number):null;
   if(draft){
    const entry=cache.get(k);
    if(entry?.value===value)entry.live=true;
    // A newer read (including a failed one) or an intervening webhook
    // invalidates this result, including copies held by the backlog.
    const current=()=>{
     if(cache.get(k)?.value!==value||draftOfPull(db,repo,number)?.pushed_sha!==draft.pushed_sha)return false;
     const row=db.get<{head:string|null,head_at:number|null}>('item',{repo:ci(repo),number,kind:'pr'},{cols:['head','head_at']});
     return !row?.head||row.head===s.head.sha||row.head_at!==null&&s.updated_at!==null&&row.head_at<s.updated_at;
    };
    squashCurrent.set(s,current);
    // Overtaken while it was read: the newer read's answer, or one more read, rather than "unknown" about a pull request that is ready.
    if(s.ready_to_merge&&!again&&!current()){
     const newer=cache.get(k)?.value;
     return newer&&newer!==value?newer:status(repo,number,true,true);
    }
    return currentStatus(s);
   }
   return s;
  });
  cache.set(k,{at:store.now(),value});
  value.catch(()=>{if(cache.get(k)?.value===value)cache.delete(k)});
  return value;
 }

 // The pull requests Kinetic has a part in: those it opened and not yet merged or closed, and those it
 // has live tasks on or finished one on in the last 30 days; open ones first, newest first.
 function relevant(repo:string|null,all:boolean):{repo:string,number:number}[]{
  const since=store.now()-30*86400_000;
  // Pull request tasks live or ended lately, and tasks whose result is a pull request (its number from the url),
  // newest first per pull request (as the newest task names its repository), at most 200.
  type R={id:number,repo:string,number:number,pull_url:string|null};
  const scope:Where=repo===null?{}:{repo:ci(repo)};
  const onPulls=db.find<R>('task',Object.assign(rawWhere('(or (in state @live) (> ended_at @since))',{live:['open','assigned','waiting'],since}),{kind:'pr',parent:null},scope),{cols:['id','repo','number']});
  const results=db.find<R>('task',{pull_url:notNull,parent:null,...scope,...all?{}:{merged_at:null,closed_at:null}} as Where,{cols:['id','repo','pull_url']})
   .map(t=>{const u=t.pull_url!,i=u.indexOf('/pull/');return {id:t.id,repo:t.repo,number:Number(/^\d*/.exec(i<0?u.slice(5):u.slice(i+6))![0]||0)}});
  const last=new Map<string,{repo:string,number:number,last:number}>();
  for(const t of [...onPulls,...results]){
   const k=`${t.repo.toLowerCase()}#${t.number}`,l=last.get(k);
   if(!l||t.id>l.last)last.set(k,{repo:t.repo,number:t.number,last:t.id});
  }
  const rows=[...last.values()].sort((a,b)=>b.last-a.last).slice(0,200);
  const out:{repo:string,number:number}[]=[];
  for(const r of rows){
   if(!all&&db.exists('item',{repo:ci(r.repo),number:r.number,state:'closed'}))continue;
   if(!db.exists('projects',{full_name:ci(r.repo),active:1}))continue;
   out.push({repo:r.repo,number:r.number});
  }
  return out.slice(0,40);
 }
 async function list(repo:string|null,state:'open'|'all'='open'){
  if(repo)need().project(repo);
  const want=relevant(repo,state==='all');
  const out:PrStatus[]=[],failed:{repo:string,number:number,error:string}[]=[];
  for(let i=0;i<want.length;i+=4)await Promise.all(want.slice(i,i+4).map(w=>status(w.repo,w.number).then(s=>{if(state==='all'||s.state==='open')out.push(s)},
   e=>{failed.push({...w,error:String((e as Error)?.message??e).slice(0,200)})})));
  const prs=out.map(currentStatus).sort((a,b)=>Number(b.ready_to_merge)-Number(a.ready_to_merge)||b.number-a.number);
  return {prs,...failed.length?{failed}:{}};
 }

 // pr.status: told when a pull request Kinetic has a part in changes its readiness, blockers or head.
 // The check soon() or followUp() will run of a pull request; a new one replaces it.
 const timers=new Map<string,{cancel():void}>();
 // The pull requests an event asked to check (soon) whose one follow-up is not spent yet (#235). A check that ends with nothing
 // but GitHub's own transient blockers (and perhaps a hold) standing, or that fails, spends it: one more check of it recheckMs
 // later, which grants none. Auto-merge's read may spend it too, never grant it, so a flapping GitHub starts no loop.
 const allowance=new Set<string>();
 const warn=(repo:string,number:number)=>(e:unknown)=>log({level:'warn',job:'pr-status',repo,number,error:String((e as Error)?.message??e).slice(0,200)});
 let stopped=false;
 // What it last told of a pull request (its blockers' kinds, at that head), or null.
 const told=(repo:string,number:number)=>{
  const r=db.get<{status:string}>('pr_state',{repo:repo.toLowerCase(),number},{cols:['status']});
  return r?parseTold(r.status):null;
 };
 // waits_on: the pull requests it depends on that were not merged when it was last checked, so that the merge of one checks it
 // again; it is told to no one. None in a row an older hub wrote, or while its base is unverified: what it waits for is not known.
 type Told={ready_to_merge:boolean,blockers:string[],head:string|null,waits_on?:number[],checks?:string};
 const parseTold=(status:string)=>{try{return JSON.parse(status) as Told}catch{return null}};
 const waitsOn=(s:PrStatus)=>s.state!=='open'?[]:s.base.unverified?undefined:s.depends_on.filter(d=>!d.merged).map(d=>d.number);
 // Checks of one pull request can overlap (each reads GitHub afresh) and finish out of order: one that
 // started earlier but finishes after a newer one has settled reads an older state, and must neither
 // write it nor announce it (#95). Each check takes a number when it starts; a pull request's `settled`
 // is the newest check that compared its result with pr_state, whether it then wrote or found nothing
 // changed. A check that fails settles nothing, so an older one still running may record its result,
 // which is no older than what pr_state holds. The entry lives while checks of it run and is dropped
 // with the last, so nothing is kept per pull request between checks. `newest` is what the check that settled
 // last read: an overtaken one resolves to it, never to its own older read.
 let started=0;
 type Order={running:number,settled:number,newest?:PrStatus};
 const order=new Map<string,Order>();
 // The checks reading now, each with the merges webhooks told of since it started: what refreshes a dependent of each.
 const reading=new Set<{k:string,merged:Map<number,(dependent:number)=>void>}>();
 // The checks running now, to wait for (tests, which cannot otherwise see a check soon() started end).
 const runs=new Set<Promise<unknown>>();
 async function idle(){while(runs.size)await Promise.allSettled([...runs])}
 const check=(repo:string,number:number)=>observe(repo,number).then(x=>x.told);
 // A check for a caller that acts on the status (auto-merge): what it saw is recorded and told like any other
 // check's, so what it refused on is a change when it clears (#169).
 const observed=(repo:string,number:number)=>observe(repo,number).then(x=>x.status);
 function observe(repo:string,number:number){
  const k=key(repo,number),seq=++started;
  const o:Order=order.get(k)??{running:0,settled:0};
  const me={k,merged:new Map<number,(dependent:number)=>void>()};
  o.running++;order.set(k,o);reading.add(me);
  const run=status(repo,number,true).then(read=>{
   const s=currentStatus(read),told=settle(o,seq,s);
   if(o.settled===seq){
    o.newest=s;
    // It may have read a prerequisite before the merge whose webhook came meanwhile: one more check, started after it.
    for(const n of waitsOn(s)??me.merged.keys())me.merged.get(n)?.(number);
    followUp(repo,number,s);
   }
   return {told,status:currentStatus(o.newest??s)};
  },e=>{followUp(repo,number,null);throw e});
  const done=()=>{if(--o.running===0)order.delete(k);reading.delete(me);runs.delete(run)};
  runs.add(run);run.then(done,done);
  return run;
 }
 // From the end of the read to the write, nothing awaits: no other check of it can come between.
 function settle(o:{settled:number},seq:number,s:PrStatus){
  if(seq<o.settled)return null;
  const now={ready_to_merge:s.ready_to_merge,blockers:[...new Set<string>(s.blockers.map(b=>b.kind))].sort(),head:s.head.sha};
  const last=told(s.repo,s.number),was=last&&{ready_to_merge:last.ready_to_merge,blockers:last.blockers,head:last.head};
  const waits=waitsOn(s),status=JSON.stringify({...now,...waits?{waits_on:waits}:{},checks:s.checks.state});
  if(was&&JSON.stringify(was)===JSON.stringify(now)){
   // What it waits for is kept without a word: nothing told of it changed.
   // Nor that a check finished, but a hold may wait for it (gates.ts).
   const checked=last.checks!==s.checks.state;
   if(checked||JSON.stringify(last.waits_on)!==JSON.stringify(waits))store.write((emit:Emit)=>{
    db.update('pr_state',{repo:s.repo.toLowerCase(),number:s.number},{status});
    if(checked)emit('graph.observed',`${s.repo}#${s.number}`,{repo:s.repo,number:s.number},false);
   });
   o.settled=seq;return null;
  }
  // A pull request first seen closed has nothing to say.
  if(!was&&s.state!=='open'){o.settled=seq;return null}
  const number=s.number;
  const e=store.write((emit:Emit)=>{
   db.upsert('pr_state',{repo:s.repo.toLowerCase(),number,status,updated_at:store.now()},['status','updated_at']);
   const told=emit('pr.status',`${s.repo}#${number}`,{repo:s.repo,number,url:s.url,title:s.title,head:s.head.sha,kinetic:s.kinetic,...s.result_of?{task:s.result_of.task}:{},
    ready_to_merge:s.ready_to_merge,blockers:s.blockers,was:was?{ready_to_merge:was.ready_to_merge,blockers:was.blockers,head:was.head}:null,
    added:now.blockers.filter(k=>!was?.blockers.includes(k)),removed:(was?.blockers??[]).filter(k=>!now.blockers.includes(k)),...s.checks.not_run.length?{not_run:s.checks.not_run}:{}},false);
   // The lead's own hold is all that stands now, the rest gone while it held (its checks went green, its reviews approved): the lead waits for
   // just this, and a pr.status that is not ready to merge would not wake it (RayforceDB/rayforce#3014 stood for
   // two and a half hours). A message for the lead does: release it and merge, or say why it still holds.
   const heldOnly=(b:readonly string[]|undefined)=>!!b&&b.length===1&&b[0]==='held';
   if(s.state==='open'&&s.held?.by_kind==='lead'&&heldOnly(now.blockers)&&!!was?.blockers.includes('held')&&was.blockers.length>1){
    const room=itemRoom(s.repo,number);
    createRoom(emit,store,room,false);
    emit('room.message',room,{from:{kind:LEAD_WIRE,name:'hub'},kind:'note',hold_at:s.held.at,head:s.head.sha,mentions:['lead'],for:LEAD_WIRE,
     text:`@lead Only your hold stands on ${s.repo}#${number} now: checks, reviews and roles pass at ${s.head.sha?.slice(0,12)??'its head'}. `
      +`You held it because: ${s.held!.why}\nIf that is settled, release it (pr_release) and merge (item_merge); if not, say what it still waits for.`},false);
   }
   return told;
  });
  o.settled=seq;
  return e;
 }
 function soon(repo:string,number:number){
  if(stopped||!items||!Number.isSafeInteger(number)||number<1)return;
  const k=key(repo,number);
  cache.delete(k);
  timers.get(k)?.cancel();
  allowance.add(k);
  timers.set(k,later(()=>{timers.delete(k);void check(repo,number).catch(warn(repo,number))},delayMs));
 }
 // A check of it settled with s (null: it failed). With its allowance unspent, nothing but GitHub's own transient blockers
 // standing (a hold besides them is kept, never cleared by this) and no check of it waiting to run, one more check recheckMs
 // later: GitHub may clear them with no webhook (#235). It reads and records like any check; what follows a ready one
 // (auto-merge) reads afresh and keeps its own guards. Closed or merged, it needs none.
 function followUp(repo:string,number:number,s:PrStatus|null){
  const k=key(repo,number);
  if(stopped||!allowance.has(k)||timers.has(k))return;
  if(s){
   if(s.state!=='open'){allowance.delete(k);return}
   const kinds=s.blockers.map(b=>b.kind);
   if(!kinds.some(x=>transient.has(x))||!kinds.every(x=>transient.has(x)||x==='held'))return;
  }
  allowance.delete(k);
  timers.set(k,later(()=>{timers.delete(k);if(!stopped)void check(repo,number).catch(warn(repo,number))},recheckMs));
 }
 // Pull request n merged, first heard of: the recorded pull requests that wait for it are checked again, once each and at
 // most dependentsMax of them; then those of which it is not known what they wait for. A check of one that began before
 // this and read n as not merged has one more after it (observe), within the same limit.
 function merged(repo:string,n:number){
  const seen=new Set<number>(),warn=(left_out:number[])=>log({level:'warn',job:'pr-status',repo,number:n,limit:dependentsMax,left_out});
  // False when the limit leaves it out.
  const refresh=(dependent:number)=>{
   if(seen.has(dependent)||dependent===n)return true;
   seen.add(dependent);
   if(seen.size>dependentsMax)return false;
   soon(repo,dependent);
   return true;
  };
  const rows=db.find<{number:number,status:string}>('pr_state',{repo:repo.toLowerCase()},{order:[['number','desc']],cols:['number','status']}).map(r=>({number:r.number,...parseTold(r.status)}));
  const left=[...rows.filter(r=>r.waits_on?.includes(n)),
   ...rows.filter(r=>r.blockers&&!r.waits_on&&r.blockers.includes('dependency')&&!r.blockers.includes('closed'))].map(r=>r.number).filter(d=>!refresh(d));
  if(left.length)warn(left);
  for(const x of reading)if(x.k.startsWith(`${repo.toLowerCase()}#`))x.merged.set(n,d=>{if(!refresh(d))warn([d])});
 }
 // A pull request merges once: a webhook sent again finds the event of the first.
 const mergedBefore=(e:HubEvent)=>db.find<{seq:number,data:string}>('event',{type:'item.closed',subject:e.subject},{cols:['seq','data']}).some(x=>x.seq<e.seq&&JSON.parse(x.data).merged===true);
 // Whether Kinetic has a part in this pull request: then its changes are worth telling.
 const involved=(repo:string,number:number)=>!!heldRow(repo,number)||db.exists('task',{repo:ci(repo),number,kind:'pr',parent:null})
  ||coord.tasksForPull(repo,number).length>0||db.exists('pr_state',{repo:repo.toLowerCase(),number});
 const pullOf=(url:unknown)=>{const m=/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d{1,9})$/.exec(String(url??''));return m?{repo:m[1]!,number:Number(m[2])}:null};
 const taskTypes=new Set(['task.opened','task.started','task.done','task.stale','task.superseded','task.cancelled','task.abandoned','task.reopened','task.waiting','task.resumed','task.released']);
 const scopeTypes=new Set(['task.context','task.scope_given','task.reopened','task.done','draft.revised','draft.published','draft.scope_settled','draft.footer']);
 store.listen((e:HubEvent)=>{
  let at:{repo:string,number:number}|null=null;
  if(e.type.startsWith('item.')&&e.data?.kind==='pr')at={repo:e.data.repo,number:e.data.number};
  // An outcome repaired at start from the hub's own record (outcome-repair.ts) asks GitHub nothing.
  else if(e.type.startsWith('result.')&&!e.data?.recorded)at={repo:e.data?.repo,number:e.data?.number};
  else if(e.type==='task.published'&&e.data?.kind==='pull_request')at=pullOf(e.data.url);
  else if(taskTypes.has(e.type)){
   const t=coord.task(Number(e.subject));
   if(t&&t.parent===null){
    if(t.kind==='pr')at={repo:t.repo,number:t.number};
    const own=pullOf(t.pull_url);
    if(own&&own.number!==at?.number)soon(own.repo,own.number);
   }
  }
  // A scope given to a draft's writer, reported by it, delivered or decided (draft_scope) is about the pull request the draft publishes.
  if(scopeTypes.has(e.type)){
   const id=e.type.startsWith('task.')?coord.task(Number(e.subject))?.draft:e.data?.draft;
   const s=typeof id==='number'?draftScope(db,draftById(db,id)):null;
   if(s&&(s.newest||s.decision))soon(s.pull.repo,s.pull.number);
  }
  if(e.type==='item.closed'&&e.data?.kind==='pr'&&e.data.merged===true&&!mergedBefore(e))merged(e.data.repo,e.data.number);
  if(at&&typeof at.repo==='string'&&involved(at.repo,at.number))soon(at.repo,at.number);
 });

 // Holding a merge on the hub (HUB.md, Holding a merge): kept in pr_hold, said in the item's room and as a
 // private pr.held / pr.released event; nothing goes to GitHub. A hold given again replaces the reason.
 function holdOf(repo:string,number:number){
  const p=need().project(repo);
  return {repo:p.full_name,held:heldRow(p.full_name,number)};
 }
 // draft: a hold on an issue's draft (draft_hold): kept the same way under the issue's number, it stops the
 // draft's publication (drafts.ts, a held blocker) and the hub's automatic rounds on it; draft.held / draft.released.
 function hold(repo0:string,number:number,why:string,who:{by:string,by_kind:Hold['by_kind']},o:{draft?:boolean,until?:unknown}={}){
  const repo=need().project(repo0).full_name;
  const text=typeof why==='string'?why.trim():'';
  if(!text||text.length>holdWhyLimit)throw new ItemsError('invalid',`why is 1 to ${holdWhyLimit} characters saying what has to be settled before it may be merged`);
  let until:string[]=[];
  if(o.until!==undefined)try{until=untilRefs(store,repo,number,o.until)}catch(e){if(e instanceof GateError)throw new ItemsError('invalid',e.message);throw e}
  const was=heldRow(repo,number),h:Hold={by:who.by,by_kind:who.by_kind,why:text,at:store.now()};
  store.write((emit:Emit)=>{
   db.upsert('pr_hold',{repo:repo.toLowerCase(),number,by:h.by,by_kind:h.by_kind,why:h.why,at:h.at},['by','by_kind','why','at']);
   setUntil(store,{repo,number,why:h.why,by:h.by,at:h.at},until);
   const room=itemRoom(repo,number);
   createRoom(emit,store,room,false);
   emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:o.draft
    ?`${was?'Hold changed':'Draft held'} by ${h.by} (${h.by_kind}): ${h.why}\n\nThe hub neither publishes a draft of this issue nor opens writers on it by itself until it is released (draft_release, or Release on the board).`
    :`${was?'Hold changed':'Merge held'} by ${h.by} (${h.by_kind}): ${h.why}\n\nNothing merges this pull request through Kinetic until it is released (pr_release, or Release on the board).`,mentions:[]},false);
   emit(o.draft?'draft.held':'pr.held',`${repo}#${number}`,{repo,number,...h,...until.length?{until}:{},...was?{was}:{}},false);
  });
  soon(repo,number);
  return {repo,number,held:h,...until.length?{until}:{}};
 }
 // Releases a hold. onlyLead: only one the lead or the advisor gave (nudges.ts; controls.ts has who else may, and on whose word).
 function release(repo0:string,number:number,who:{by:string,by_kind:Hold['by_kind']},o:{onlyLead?:boolean,merged?:boolean,draft?:boolean,met?:string,word?:{message:number,login:string}}={}){
  const repo=need().project(repo0).full_name,h=heldRow(repo,number);
  if(!h)throw new ItemsError('invalid',`${repo}#${number} is not held`);
  if(o.onlyLead&&!holdByAgents(h.by_kind))throw new ItemsError('denied',`${repo}#${number} is held by ${h.by} (${h.by_kind}): only an operator or a maintainer of ${repo} releases it`);
  store.write((emit:Emit)=>{
   db.delete('pr_hold',{repo:repo.toLowerCase(),number});
   setUntil(store,{repo,number,why:h.why,by:h.by,at:h.at},[]);
   const room=itemRoom(repo,number);
   createRoom(emit,store,room,false);
   emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:o.merged?`Merged past the hold of ${h.by} (${h.by_kind}: ${h.why}) by ${who.by} (${who.by_kind}); the hold is gone.`:o.met?`Hold released: all it waited for is done (${o.met}). It was: ${h.why}`:`Hold released by ${who.by} (${who.by_kind}). It was: ${h.why}`,mentions:[]},false);
   emit(o.draft?'draft.released':'pr.released',`${repo}#${number}`,{repo,number,by:who.by,by_kind:who.by_kind,held:h,...o.merged?{merged:true}:{},...o.met?{met:o.met}:{},...o.word?{word:o.word}:{}},false);
  });
  soon(repo,number);
  return {repo,number,released:h};
 }

 return {
  // Bypass the display cache and fail closed on incomplete review or dependency reads.
  forMerge:(repo:string,number:number)=>compute(repo,number,true),
  get:status,list,check,observed,told,idle,hold,release,held:holdOf,
  stop(){stopped=true;for(const t of timers.values())t.cancel();timers.clear();allowance.clear()},
 };
}
export type PrStatusApi=ReturnType<typeof prStatus>;
