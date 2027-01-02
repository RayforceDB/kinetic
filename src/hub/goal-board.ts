import {timingSafeEqual} from 'node:crypto';
import type {Access,Who} from './access';
import type {Session} from './web-auth';

// The goals board's private read (board/src/views/goals.tsx): a project's goals side by side, what each does next or why
// it is blocked, when it last moved and how much of its budget it used. Read only; nothing here changes a goal.
//
// Who may read: a person signed in on the board, with the session's CSRF token in x-kinetic-csrf (so no other site can
// have a browser read it, GET or not), who is an operator (every repository) or a maintainer of the goal's repository
// as GitHub says through the App (access.ts), each goal checked against its own repository. Everyone else reads nothing:
// anonymous 401, no token 403, a repository asked for that they do not maintain 403, and a contributor an empty list.
// Tokens and agents never come here: they have MCP. The answer is never stored by anyone (no-store, private, Vary).
//
// Only what goalView names leaves the hub: an explicit projection, each field checked and clipped, never the ledger's
// goal passed along as it is.

export const GOALS_PATH='/private/v1/goals';

// What the goal ledger (./goals, goalLedger(store)) keeps of a goal; only the fields read here. Stated here, not
// imported, so this route does not depend on the ledger's other fields or its module.
export type LedgerGoal={
 key:string,repo:string,title:string,criteria:string[],priority:number,budget:number,tasks:number[],
 status:'active'|'blocked'|'paused'|'done',next:string,blocker:string,updated_at:number,progress_at:number,revision:number,
};
export type GoalLedger={list():readonly LedgerGoal[]};

export const goalStatuses=['active','blocked','paused','done'] as const;
export type GoalStatus=typeof goalStatuses[number];

// What the board gets of one goal.
export type GoalView={
 key:string,repo:string,title:string,criteria:string[],priority:number,
 status:GoalStatus,next:string,blocker:string,
 criteria_more:number,   // criteria past limits.criteria, not sent: the page says how many
 tasks:number[],tasks_more:number,   // linked task ids past limits.tasks, not sent
 budget:number,used:number,full:boolean,   // linked tasks (all of them, sent or not) against the budget: the most tasks linked to this goal
 updated_at:number,progress_at:number|null,revision:number,
};
// more: goals past limits.goals, not sent. partial: repositories whose goals are left out because whether this person
// maintains them was not settled (past the ACL_REPOS cap, or GitHub did not answer); null when nothing was left out so.
export type GoalsAnswer={scope:'operator'|'maintainer',repo:string|null,goals:GoalView[],more:number,partial:{repos:number}|null,at:number};

export const limits={goals:200,title:200,text:500,criteria:12,criterion:300,tasks:50} as const;
// The most repositories one request asks GitHub about for a maintainer, as access.prepare does for projects.
export const ACL_REPOS=100;
const repoPattern=/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
// No control characters (newlines kept), no more than max characters; one that was cut ends in an ellipsis, so it shows.
const text=(v:unknown,max:number)=>{
 if(typeof v!=='string')return '';
 const c=[...v.replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/g,' ').replace(/\n{3,}/g,'\n\n').trim()];
 return c.length>max?c.slice(0,max-1).join('').trimEnd()+'…':c.join('');
};
const whole=(v:unknown,min=0)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min?v:null;

/** The one place a goal is turned into what leaves the hub; null for one that is not whole enough to show. */
export function goalView(g:unknown):GoalView|null{
 if(!g||typeof g!=='object')return null;
 const x=g as Record<string,unknown>;
 // A key the ledger keeps as it is, no longer than 120 and with nothing to clean: it names the goal in the page.
 const key=typeof x.key==='string'&&!/[\u0000-\u001f\u007f\u2028\u2029]/.test(x.key)?text(x.key,120):'';
 if(!key||key!==x.key||typeof x.repo!=='string'||!repoPattern.test(x.repo))return null;
 const status=goalStatuses.find(s=>s===x.status);
 const updated=whole(x.updated_at,0),revision=whole(x.revision,0);
 if(!status||updated===null||revision===null)return null;
 const tasks=Array.isArray(x.tasks)?[...new Set(x.tasks.filter(t=>whole(t,1)!==null) as number[])]:[];
 const budget=whole(x.budget,0)??0,progress=whole(x.progress_at,1);
 const criteria=(Array.isArray(x.criteria)?x.criteria:[]).map(c=>text(c,limits.criterion)).filter(Boolean);
 return {
  key,repo:x.repo,title:text(x.title,limits.title)||key,
  criteria:criteria.slice(0,limits.criteria),criteria_more:Math.max(0,criteria.length-limits.criteria),
  priority:typeof x.priority==='number'&&Number.isFinite(x.priority)?x.priority:0,
  status,next:text(x.next,limits.text),blocker:status==='blocked'||status==='paused'?text(x.blocker,limits.text):'',
  tasks:tasks.slice(0,limits.tasks),tasks_more:Math.max(0,tasks.length-limits.tasks),budget,used:tasks.length,full:tasks.length>=budget,
  updated_at:updated,progress_at:progress,revision,
 };
}

const statusOrder:Record<GoalStatus,number>={blocked:0,active:1,paused:2,done:3};
/** By repository, then blocked before active before paused before done, then priority (the smaller first), then key. */
export const goalOrder=(a:GoalView,b:GoalView)=>
 a.repo.toLowerCase().localeCompare(b.repo.toLowerCase())||statusOrder[a.status]-statusOrder[b.status]||a.priority-b.priority||a.key.localeCompare(b.key);

// Compared as bytes: two strings of as many characters may differ in length as UTF-8, and timingSafeEqual throws on that.
export const sameToken=(a:string,b:string)=>{const x=Buffer.from(a,'utf8'),y=Buffer.from(b,'utf8');return x.length===y.length&&timingSafeEqual(x,y)};

export function goalBoard({ledger,web,access,now=Date.now}:{
 ledger:GoalLedger,
 web:{lookup(req:Request):Session|null},
 access:Pick<Access,'operator'|'prepare'|'maintains'|'unsure'>,
 now?:()=>number,
}){
 const headers={'cache-control':'no-store, private','vary':'Cookie, X-Kinetic-CSRF','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
 const refuse=(status:number,error:string)=>Response.json({error},{status,headers});

 /** Answers GOALS_PATH; undefined for any other path. */
 return async function handle(req:Request,path:string):Promise<Response|undefined>{
  if(path!==GOALS_PATH)return undefined;
  if(req.method!=='GET')return new Response(null,{status:405,headers:{...headers,allow:'GET'}});
  // Only the board's own page: a browser says where a request comes from, and another site's never has the token.
  const site=req.headers.get('sec-fetch-site');
  if(site&&site!=='same-origin')return refuse(403,'same-origin only');
  const s=web.lookup(req);
  if(!s)return refuse(401,'sign in on the board');
  if(!sameToken(req.headers.get('x-kinetic-csrf')??'',s.csrf))return refuse(403,'the board sends its token');
  const who:Who={kind:'person',login:s.login,account:s.account};
  const asked=new URL(req.url).searchParams.get('repo');
  if(asked!==null&&!repoPattern.test(asked))return refuse(400,'repo: owner/name');
  const operator=access.operator(who);
  const all=ledger.list().map(goalView).filter((g):g is GoalView=>!!g&&(asked===null||g.repo.toLowerCase()===asked.toLowerCase()));
  let shown=all,unsettled=0;
  if(!operator){
   // GitHub is asked about the repositories it would show, no more, and at most ACL_REPOS of them: the goals of the rest
   // are left out, and the answer says how many repositories were (partial), rather than that there are none.
   const every=asked!==null?[asked]:[...new Map(all.map(g=>[g.repo.toLowerCase(),g.repo])).values()].sort((a,b)=>a.toLowerCase().localeCompare(b.toLowerCase()));
   const repos=every.slice(0,ACL_REPOS);
   await access.prepare(who,repos);
   if(asked!==null&&!access.maintains(who,asked))return access.unsure(who,asked)?refuse(503,'GitHub did not answer; try again'):refuse(403,'not a maintainer of this repository');
   const allowed=new Set(repos.filter(r=>access.maintains(who,r)).map(r=>r.toLowerCase()));
   unsettled=every.length-repos.length+repos.filter(r=>!allowed.has(r.toLowerCase())&&access.unsure(who,r)).length;
   shown=all.filter(g=>allowed.has(g.repo.toLowerCase()));
  }
  const body:GoalsAnswer={scope:operator?'operator':'maintainer',repo:asked,goals:shown.sort(goalOrder).slice(0,limits.goals),
   more:Math.max(0,shown.length-limits.goals),partial:unsettled?{repos:unsettled}:null,at:now()};
  return Response.json(body,{headers});
 };
}
export type GoalBoard=ReturnType<typeof goalBoard>;
