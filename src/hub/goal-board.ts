import {timingSafeEqual} from 'node:crypto';
import type {Session} from './web-auth';
import {GoalServiceError,type GoalActor,type GoalService,type GoalServiceCode} from './goal-service';

// The goals board's private read (board/src/views/goals.tsx): a project's goals side by side, what each does next or why
// it is blocked, when it last moved and how much of its budget it used. Read only; nothing here changes a goal.
//
// This is the HTTP transport of the goal service's viewerGoals (goal-service.ts), which decides who reads what and owns
// the projection (goalView): what a person may see, scope, partial and truncation, and of each criterion's evidence only
// whether it holds, the task and attempt it rests on and, while it holds, the lead's verdict and finding. Never the lead's
// reason, the report, its digest or why it went stale.
//
// Here only what is HTTP's: a person signed in on the board, with the session's CSRF token in x-kinetic-csrf (so no other
// site can have a browser read it, GET or not), becomes the service's actor; its refusals become statuses: anonymous 401,
// no token or a repository asked for that they do not maintain 403, a bad repo 400, GitHub not answering 503. Tokens and
// agents never come here: they have MCP. The answer is never stored by anyone (no-store, private, Vary).
//
// GOAL_FLOW_PATH is the same transport for the service's goalFlow: one goal's flow (goal-flow-contract.ts), selected by
// ?repo=owner/name&key=KEY, behind the same session, CSRF token and same-origin check, with the same headers. The service
// authorizes the repository before it looks at the goal, so a goal missing and one hidden on another repository are the
// same 404; a repo or key missing, malformed or given twice is 400. A refusal the service has no status for here is
// thrown, and the hub answers it 503: never a partial flow, never the board's page.

export const GOALS_PATH='/private/v1/goals';
export const GOAL_FLOW_PATH='/private/v1/goals/flow';

// The projection and its answer are the service's; named here too for the board's readers and older imports.
export {ACL_REPOS,goalView,viewLimits,viewOrder,type CriterionEvidence,type EvidenceState,type GoalView,type GoalsAnswer} from './goal-service';

// What the goal ledger (./goals) keeps of a goal, as the projection reads it; older goals lack the later fields.
export type LedgerEvidence={task:number,attempt:number,stale:string|null,verdict?:string|null,finding?:string|null};
export type LedgerGoal={
 key:string,repo:string,title:string,criteria:string[],priority:number,budget:number,tasks:number[],
 /** Per criterion, in order: the report it rests on, or null; stale says why it no longer holds, or null. */
 evidence:(LedgerEvidence|null)[],
 status:'active'|'blocked'|'paused'|'done',next:string,blocker:string,updated_at:number,progress_at:number,revision:number,
 criteria_revision?:number,next_actor?:string|null,
};

// Compared as bytes: two strings of as many characters may differ in length as UTF-8, and timingSafeEqual throws on that.
export const sameToken=(a:string,b:string)=>{const x=Buffer.from(a,'utf8'),y=Buffer.from(b,'utf8');return x.length===y.length&&timingSafeEqual(x,y)};

const statusOf:Partial<Record<GoalServiceCode,number>>={unauthenticated:401,forbidden:403,invalid:400,not_found:404,unavailable:503};

export function goalBoard({goals,web}:{
 /** The hub's goal service; only viewerGoals and goalFlow are asked. */
 goals:Pick<GoalService,'viewerGoals'|'goalFlow'>,
 web:{lookup(req:Request):Session|null},
}){
 const headers={'cache-control':'no-store, private','vary':'Cookie, X-Kinetic-CSRF','x-content-type-options':'nosniff','referrer-policy':'no-referrer'};
 const refuse=(status:number,error:string)=>Response.json({error},{status,headers});

 /** Answers GOALS_PATH and GOAL_FLOW_PATH; undefined for any other path. */
 return async function handle(req:Request,path:string):Promise<Response|undefined>{
  if(path!==GOALS_PATH&&path!==GOAL_FLOW_PATH)return undefined;
  if(req.method!=='GET')return new Response(null,{status:405,headers:{...headers,allow:'GET'}});
  // Only the board's own page: a browser says where a request comes from, and another site's never has the token.
  const site=req.headers.get('sec-fetch-site');
  if(site&&site!=='same-origin')return refuse(403,'same-origin only');
  const s=web.lookup(req);
  if(!s)return refuse(401,'sign in on the board');
  if(!sameToken(req.headers.get('x-kinetic-csrf')??'',s.csrf))return refuse(403,'the board sends its token');
  const actor:GoalActor={kind:'person',login:s.login,account:s.account};
  const q=new URL(req.url).searchParams;
  try{
   if(path===GOALS_PATH)return Response.json(await goals.viewerGoals(actor,{repo:q.get('repo')}),{headers});
   // One of each, or the service is not asked: which of two a client meant is not guessed.
   if(q.getAll('repo').length>1||q.getAll('key').length>1)return refuse(400,'repo and key, once each');
   return Response.json(await goals.goalFlow(actor,{repo:q.get('repo'),key:q.get('key')}),{headers});
  }catch(e){
   const status=e instanceof GoalServiceError?statusOf[e.code]:undefined;
   if(status===undefined)throw e;
   return refuse(status,(e as GoalServiceError).message);
  }
 };
}
export type GoalBoard=ReturnType<typeof goalBoard>;
