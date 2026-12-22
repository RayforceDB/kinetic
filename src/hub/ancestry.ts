// Whether the history an issue proposal was built on is still the target branch's (#176). A proposal of Kinetic's is a
// commit on the target branch's head as it was when the work started (the task's ref), and each later revision merges
// the draft's base of that time into it. Once the target branch is rewritten (force-pushed with another history, or
// rolled back past that commit), that old history is no longer the target's: a pull request on it merges cleanly and
// brings back what the rewrite removed. Before Kinetic writes such a proposal to GitHub (its first publication, a
// branch or prepared commit reused by a retry, a later revision) and before the hub merges one (item_merge, with force
// too, and auto-merge), every base Kinetic put on its branch must still be on the target branch: an ancestor of its
// head, or that head. Work that is only behind the target (the target moved on) passes.
//
// The evidence is Kinetic's own record, never the pull request's tip nor GitHub's base.sha: the publishing task's ref
// (a 40-character commit; intake keeps a branch name when GitHub cannot be read, which would always look current, so
// it counts as missing), the base of each revision published since (draft.published), and the parent of the first
// commit Kinetic wrote, which must be that ref. The draft's base alone is not enough: a refresh moves it to the new
// target while the branch still has the old parent.
//
// GitHub answers the comparison of a base with the target's head:
// - ahead or identical: the base is on the target branch, go on;
// - behind (rolled back past it), diverged, or 404 "No common ancestor": displaced, refused, never tried again by itself;
// - another 404, or no usable saved base: it cannot be proved, refused with that wording;
// - anything else (no answer, 5xx, 403, 429, the target unreadable): it could not be checked; nothing is written and the
//   same step may be tried again.
// The comparison asks for its second page of one commit: GitHub then leaves out the list of files (a far-behind
// comparison is megabytes otherwise), and the status is still there.
import {ci,like,type Rdb} from './rdb';
import {eventsOf,revisionAt,type Draft} from './drafts';
import {isTransient,messageOf,transientAnswer} from './github-app';

export type AncestryKind='displaced'|'unprovable'|'unavailable';
// transient: unavailable because GitHub did not answer, or answered a rate limit, a 429 or a 5xx (github-app.ts, isTransient):
// a publication tries it again as any failure for a while (#198), never spending its tries on it.
export class Ancestry extends Error{constructor(readonly kind:AncestryKind,message:string,readonly transient=false){super(message)}}
// A GET of GitHub's REST API: its status and body (limited: the rate limit's headers said so). It throws when GitHub does not answer.
export type Get=(path:string)=>Promise<{status:number,body:unknown,limited?:boolean}>;
const isSha=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{40}$/.test(v);
const record=(v:unknown):Record<string,any>|null=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,any>:null;
const short=(s:string)=>s.slice(0,12);
const said=(v:unknown)=>JSON.stringify(String(v).slice(0,60));
// Why the work is held and what a maintainer can do; the caller says what was not done (published, pushed, merged).
const kept='The patch, draft and branch are kept: a maintainer recovers the work by hand (HUB.md, Displaced history)';
// from: the target the work was started for, when the pull request has another one now.
const displaced=(base:string,target:string,head:string,how:string,from?:string|null)=>new Ancestry('displaced',from&&from!==target
 ?`The work's base ${short(base)} is not on ${target} (at ${short(head)}: ${how}), the pull request's target now: the work was started for ${from}. ${kept}`
 :`The work's base ${short(base)} is no longer on ${target} (at ${short(head)}: ${how}): ${target} was rewritten or rolled back since the work started. ${kept}`);
const unprovable=(why:string)=>new Ancestry('unprovable',`Kinetic cannot prove which history this work is based on: ${why}. ${kept}`);
const unavailable=(what:string,why:string,transient=false)=>new Ancestry('unavailable',`Could not check ${what}: ${why}. Try again at the same head`,transient);
// Unavailable for GitHub's answer r: transient for a 5xx or a rate limit.
const answered=(what:string,why:string,r:{status:number,body:unknown,limited?:boolean})=>unavailable(what,why,transientAnswer(r.status,r.limited,messageOf(r.body)));
async function ask(get:Get,path:string,what:string){
 try{return await get(path)}
 catch(e){throw unavailable(what,`GitHub did not answer (${String((e as Error)?.message??e).slice(0,100)})`,isTransient(e))}
}

// Every base on target's head, as it is now, or it throws Ancestry. from: the target the work was started for (displaced).
export async function onTarget(get:Get,repo:string,target:string,bases:readonly string[],from?:string|null){
 for(const b of bases)if(!isSha(b))throw unprovable(b?`the saved base ${said(b)} is not a commit`:'no base is saved');
 // What the App's path check refuses: such a branch cannot be looked up.
 if(!target||/[\s#%?\\]/.test(target))throw unprovable(`the target branch ${said(target)} cannot be looked up`);
 const what=`that the work's base is still on ${target}`;
 const at=await ask(get,`/repos/${repo}/git/ref/heads/${target}`,what),head=record(record(at.body)?.object)?.sha;
 if(at.status!==200||!isSha(head))throw answered(what,`GitHub answered ${at.status} for the branch`,at);
 for(const base of new Set(bases)){
  if(base===head)continue;
  const r=await ask(get,`/repos/${repo}/compare/${base}...${head}?per_page=1&page=2`,what);
  const body=record(r.body),status=r.status===200?body?.status:null;
  if(status==='ahead'||status==='identical')continue;
  if(status==='behind')throw displaced(base,target,head,'behind it',from);
  if(status==='diverged')throw displaced(base,target,head,'another history',from);
  if(r.status===404&&/no common ancestor/i.test(String(body?.message)))throw displaced(base,target,head,'no common history',from);
  if(r.status===404)throw unprovable(`GitHub does not know the saved base ${short(base)}`);
  throw answered(what,`GitHub answered ${r.status}${r.status===200?' without a status':''} for the comparison`,r);
 }
}

// The commit Kinetic wrote first on a proposal's branch has exactly one parent, the task's ref: otherwise the ref proves
// nothing. A commit never changes, so once is enough. which: what the commit is, for the refusal.
export async function parentIs(get:Get,repo:string,sha:string|null,ref:string,which='the commit Kinetic published'){
 if(!isSha(sha))throw unprovable(`${which} is not known`);
 const what=`the parent of ${short(sha)}, ${which}`,r=await ask(get,`/repos/${repo}/git/commits/${sha}`,what);
 if(r.status===404)throw unprovable(`GitHub does not know ${short(sha)}, ${which}`);
 const parents=record(r.body)?.parents;
 if(r.status!==200||!Array.isArray(parents))throw answered(what,`GitHub answered ${r.status}`,r);
 if(parents.length!==1||record(parents[0])?.sha!==ref)throw unprovable(`the saved base ${short(ref)} is not the parent of ${short(sha)}, ${which}`);
}

// The bases Kinetic put on a published draft's branch: the publishing task's ref and the base of each revision published
// since (draft.published). first: its first publication's commit, null when none is recorded.
export function draftBases(db:Rdb,d:Draft,ref:string){
 const bases=[ref];
 let first:string|null=null;
 for(const {data} of eventsOf(db,{subject:`${d.repo}#${d.number}`,type:'draft.published',data:like(`%"draft":${d.id}%`)})){
  if(data?.draft!==d.id)continue;
  if(data.kind==='pull_request')first=data.sha??null;
  const base=Number.isSafeInteger(data.revision)?revisionAt(db,d.id,data.revision)?.base_ref:null;
  if(!base)throw unprovable(`the base of published revision ${data.revision} is not saved`);
  bases.push(base);
 }
 return {bases,first};
}

// The first commit of a proposal's pull request is on ref. Published without its commit recorded (before drafts, 1.2.0):
// the oldest commit of the pull request, which must be on ref all the same.
export async function startsOn(get:Get,repo:string,number:number,first:string|null,ref:string){
 const oldest=first===null;
 if(oldest){
  const what=`the first commit of #${number}`,r=await ask(get,`/repos/${repo}/pulls/${number}/commits?per_page=1`,what);
  if(r.status!==200||!Array.isArray(r.body))throw answered(what,`GitHub answered ${r.status}`,r);
  first=record(r.body[0])?.sha??null;
 }
 await parentIs(get,repo,first,ref,oldest?`the oldest commit of #${number}`:undefined);
}

// A pull request about to be merged. Only an issue proposal of Kinetic's is checked (its branch kinetic/task-N in the
// repository itself, task N an issue's): anyone else's, one Kinetic has no record of and one opened for a pull request
// task pass unread, and it returns false. True: checked, against the target pr names.
export async function proposalOnTarget(get:Get,db:Rdb,repo:string,number:number,pr:{head?:any,base?:any,user?:any,body?:unknown}):Promise<boolean>{
 const m=/^kinetic\/task-(\d+)$/.exec(String(pr.head?.ref??''));
 if(!m||String(pr.head?.repo?.full_name??'').toLowerCase()!==repo.toLowerCase())return false;
 const t=db.get<{id:number,repo:string,kind:string,ref:string,pull_url:string|null,target:string|null,base:string|null}>('task',{id:Number(m[1])},{cols:['id','repo','kind','ref','pull_url','target','base']});
 if(t?.kind!=='issue')return false;
 if(t.repo.toLowerCase()!==repo.toLowerCase()){
  // The registry follows a rename and the task keeps the old name: its records cannot be told from another repository's.
  // Kinetic's all the same when its App opened it, its text has the task's marker, or no project has the old name now; a
  // person's branch that only has the name of another project's task is theirs.
  const ours=pr.user?.type==='Bot'||String(pr.user?.login??'').endsWith('[bot]')||String(pr.body??'').includes(`<!-- kinetic:task:${t.id} -->`);
  if(!ours&&db.exists('projects',{full_name:ci(t.repo),active:1}))return false;
  throw unprovable(`task ${t.id} is recorded for ${t.repo}, not for ${repo} (a repository renamed or moved since?)`);
 }
 const url=`https://github.com/${repo}/pull/${number}`;
 if(t.pull_url?.toLowerCase()!==url.toLowerCase())throw unprovable(`task ${t.id} has not recorded #${number} as its pull request`);
 const d=db.get<Draft>('draft',{pull_url:ci(url)}),{bases,first}=d?draftBases(db,d,t.ref):{bases:[t.ref],first:null};
 // A revision whose push has no answer yet may be on the branch already.
 const pending=d&&d.pending_rev!==null?revisionAt(db,d.id,d.pending_rev)?.base_ref:null;
 await onTarget(get,repo,String(pr.base?.ref??''),pending?[...bases,pending]:bases,d?.base??t.target??t.base);
 await startsOn(get,repo,number,first,t.ref);
 return true;
}
