import {ci,like,oneOf,type Rdb} from './rdb';
import {draftById,eventsOf,givenAt,latestRevision,outputOf,writersOn,type Draft} from './drafts';
import {isWriter} from './rules';
import {rayforceDev} from './squash';
import {closesIssue,closingNumbers,closingDirective,scopeSaid,scopeStored} from './scope';
import {createRoom,itemRoom} from './rooms';
import {Refused} from './coordinator';
import type {Store} from './store';
import {namesOf,pullIn,pullWhere,samePull} from './project-identity';

// A scope that changes after a draft's pull request was opened (#310, HUB.md, A scope that changed). The pull request keeps
// the title, description and commits it was opened with, which are people's to edit: given partial (item_give, a SCOPE:
// line), one opened as a fix still says "Fixes #N" and would close unfinished work; given fix, one opened as partial work
// leaves a finished issue open. That stops its merge through the hub (prs.ts,
// scope-mismatch; project-items.ts, merge) and never the publication of the revision that corrects it, until the lead or
// an operator settles it (draft_scope) once the title and description say what was decided.
//
// All of it is read from the record as it is (revisions, their reports, task.context, task.reopened), so a restart changes
// nothing and a mismatch from before this existed is seen too. Only explicit words count: what a round says nothing of, and what its paths
// suggest, neither make a mismatch nor clear one. One the pull request does not agree with counts from when it is said. One it
// agrees with, said after such a one, counts only once it is delivered, as a revision made under it that is on GitHub: until
// then the head there is still the one the mismatch is about, and a writer that is withdrawn never delivers it.
// A writer that is reopened (task_reopen) goes on with the scope it had: one the pull request does not agree with counts again
// from then, whatever was decided in between. That is no grant: one it agrees with clears nothing, and nothing is recorded
// that another writer could inherit. So does one opened or reopened with a scope carried from another writer (scope_from in its
// task.context, #306), which nobody said to it. Giving a live writer the scope it has is somebody's word (task.scope_given,
// #306); records of older hubs have neither and go by the changes of task.context alone.
//
// draft.scope_settled subject OWNER/REPO#N, data {repo, number, draft, pull_url, published, from, scope, head, base, revision, evidence, why, by}
//  published: the scope the pull request was opened with; evidence: the explicit scope it was decided on, null for none.

export type Say='partial'|'fix';
// Where a scope was said: given to a writer, or by a revision's or another result's SCOPE: line; reopened: the one a writer
// had when it was reopened; inherited: carried to it from another as it opened or was reopened. scope null: the report was lost under an
// older hub, so nobody can tell what it said. revision: the one that says it, or the first its writer made while it was the
// scope given.
// from: the writer an inherited one was carried from (scope_from).
export type Statement={seq:number,scope:Say|null,by:'given'|'report'|'lost'|'reopened'|'inherited',task:string,revision?:number,from?:string};
export type ScopeDecision={seq:number,pull_url:string,published:Say,from:Say,scope:Say,head:string,base:string|null,revision:number,evidence:Statement|null,why:string,by:Record<string,unknown>};
export type PullScope={draft:Draft,pull:{repo:string,number:number},
 // Every name the project has had: a closing reference may use any.
 names:readonly string[],published:Say,recorded:Say,revision:number,since:Statement[],decision:ScopeDecision|null,
 // The scope that counts now, and one that agrees with the pull request, said since and not delivered.
 newest:Statement|null,undelivered:Statement|null,
 // Whether a scope was said or decided after the pull request was opened.
 later:boolean};
// Where a pull request is on GitHub: its head, and the branch it would merge into.
export type LiveAt={head:string|null,base:string|null};
export type LiveText=LiveAt&{title:string,body:string|null};
export const liveText=(pr:any):LiveText=>({title:String(pr?.title??''),body:typeof pr?.body==='string'?pr.body:null,
 head:typeof pr?.head?.sha==='string'?pr.head.sha:null,base:typeof pr?.base?.ref==='string'?pr.base.ref:null});
export type ScopeConflict={reason:string,recovery:string};

const say=(v:unknown):Say|null=>v==='partial'||v==='fix'?v:null;
const label=(s:Say)=>s==='fix'?'a fix':'partial work';

function statements(db:Rdb,d:Draft):Statement[]{
 const out:Statement[]=[];
 const made=new Map(eventsOf(db,{type:'draft.revised',data:like(`%"draft":${d.id}%`)}).filter(e=>e.data?.draft===d.id).map(e=>[e.data.revision as number,e.seq]));
 const revisions=db.find<{n:number,task:number,attempt:number,output:string|null,scope:string|null}>('draft_revision',{draft:d.id},{order:'n',cols:['n','task','attempt','output','scope']});
 const writers=db.find<{id:number,role:string,output:string|null,scope_given:string|null}>('task',{draft:d.id,kind:'issue',parent:null},
  {order:'id',cols:['id','role','output','scope_given']}).filter(t=>isWriter(t.role));
 const reopened=new Map(writers.map(t=>[t.id,eventsOf(db,{subject:String(t.id),type:'task.reopened'})]));
 for(const t of writers){
  // Each time its given scope became another, or was given again in so many words: task.context says the scope it has again
  // with every change of its context.
  let had:Say|null=null;
  const grants:Statement[]=[];
  for(const e of eventsOf(db,{subject:String(t.id),type:oneOf(['task.context','task.scope_given'])})){
   const now=say(e.data?.scope);
   if(now&&(now!==had||e.type==='task.scope_given'))grants.push({seq:e.seq,scope:now,task:String(t.id),...e.data?.scope_from===undefined?{by:'given'}:{by:'inherited',from:String(e.data.scope_from)}});
   had=now;
  }
  const given=say(t.scope_given);
  if(given&&given!==had)grants.unshift({seq:eventsOf(db,{subject:String(t.id),type:'task.opened'})[0]?.seq??0,scope:given,by:'given',task:String(t.id)});
  for(const r of revisions){
   const seq=r.task===t.id?made.get(r.n):undefined;
   if(seq===undefined)continue;
   const under=grants.findLast(g=>g.seq<seq);
   if(under&&under.revision===undefined&&givenAt(db,t.id,seq)===under.scope)under.revision=r.n;
  }
  out.push(...grants);
  // A result that made no revision (it changed nothing, say) may still say what the whole does: the newest by the task's
  // message, also while the task goes on after it, one before it by what its reopening kept of it.
  const done=eventsOf(db,{subject:String(t.id),type:'task.done'});
  for(const [i,e] of done.entries()){
   if(revisions.some(r=>r.task===t.id&&r.attempt===e.data?.attempt))continue;
   const said=i===done.length-1?scopeSaid(t.output):say(reopened.get(t.id)!.find(r=>r.seq>e.seq)?.data?.said);
   if(said)out.push({seq:e.seq,scope:givenAt(db,t.id,e.seq)==='partial'?'partial':said,by:'report',task:String(t.id)});
  }
 }
 for(const r of revisions){
  const seq=made.get(r.n)??0,at={seq,task:String(r.task),revision:r.n},output=outputOf(db,r);
  if(output===undefined){out.push({...at,scope:r.scope==='part'?'partial':null,by:r.scope==='part'?'report':'lost'});continue}
  const said=scopeSaid(output);
  // As scopeOf: a partial said by either wins.
  if(said)out.push({...at,scope:givenAt(db,r.task,made.get(r.n))==='partial'?'partial':said,by:'report'});
 }
 out.sort((a,b)=>a.seq-b.seq);
 // What each reopened writer goes on with: partial when that is the scope it has then (as scopeOf), else its last own word,
 // else the scope it carries. Its reopening may have changed or ended what it carried (task.context just before, #306): a
 // scope it has no more is not counted, and one it only carries now does not take back its own word.
 const again:Statement[]=[];
 for(const [id,events] of reopened)for(const {seq} of events){
  const has=say(givenAt(db,id,seq)),own=out.findLast(s=>s.task===String(id)&&s.seq<seq&&s.by!=='inherited');
  const scope=has==='partial'||!own?has:own.scope;
  if(scope)again.push({seq,scope,by:'reopened',task:String(id)});
  else if(own)again.push({...own,seq});
 }
 return [...out,...again].sort((a,b)=>a.seq-b.seq);
}

// What the record says of the scope of the pull request a draft publishes; null when no draft does. A closed draft too: its
// pull request may still be open.
export function draftScope(db:Rdb,d:Draft|null):PullScope|null{
 const at=d&&pullIn(db,d.repo,d.pull_url);
 if(!d||!at||d.pull_task===null)return null;
 const t=db.get<{kind:string,scope:string|null}>('task',{id:d.pull_task},{cols:['kind','scope']});
 if(!t)return null;
 const recorded:Say=scopeStored(t).partial?'partial':'fix';
 const e=eventsOf(db,{type:'draft.scope_settled',data:like(`%"draft":${d.id}%`)}).filter(e=>e.data?.draft===d.id).at(-1);
 const decision=e?{seq:e.seq,...e.data,...samePull(db,d.repo,e.data.pull_url,d.pull_url)?{pull_url:d.pull_url}:{}} as ScopeDecision:null;
 // What nobody said again only stands against the pull request, never for it. A fix carried to a writer is no word against a
 // revision that reported partial work after that fix was given (from: when its source was last given it, 0 when not on this
 // draft), as the silent revisions after it stay partial (drafts.ts, #309).
 const all=statements(db,d).filter(s=>s.by!=='reopened'&&s.by!=='inherited'||s.scope!==recorded)
  .filter((s,i,xs)=>{
   if(s.by!=='inherited'||s.scope!=='fix')return true;
   const from=xs.slice(0,i).findLast(x=>x.task===s.from&&x.by==='given')?.seq??0;
   return !xs.slice(0,i).some(x=>x.by==='report'&&x.scope==='partial'&&x.seq>from);
  });
 // When it was opened: 0 without a record of it, so everything said counts as later.
 const opened=eventsOf(db,{type:'draft.published',data:like(`%"draft":${d.id}%`)}).find(e=>e.data?.draft===d.id&&e.data.kind==='pull_request')?.seq??0;
 const since=decision?all.filter(s=>s.seq>decision.seq):all;
 // From what the newest decision was made on. A conflicting one stays until an agreeing one after it is delivered.
 let newest=decision?.evidence??null,undelivered:Statement|null=null;
 for(const s of since){
  const waits=!!newest&&newest.scope!==recorded&&s.scope===recorded&&!(s.revision!==undefined&&s.revision<=(d.published_rev??0));
  if(waits)undelivered=s;
  else{newest=s;undelivered=null}
 }
 return {draft:d,pull:at,names:namesOf(db,d.repo),published:decision?.published??recorded,recorded,revision:latestRevision(db,d.id)?.n??0,
  since,decision,newest,undelivered,
  later:!!decision||(all.at(-1)?.seq??0)>opened};
}
export const pullScope=(db:Rdb,repo:string,number:number)=>
 draftScope(db,db.get<Draft>('draft',pullWhere(db,repo,number),{order:[['id','desc']]}));

// Whether the newest decision still holds: for the head, the base and the published revision it was made at, with no newer
// revision, no push on its way and no other scope said since. at null: GitHub was not read, and the head the hub last wrote
// is taken, on the same base.
export function decisionHolds(s:PullScope,at:LiveAt|null):boolean{
 const {draft:d,decision:x}=s;
 return !!x&&x.pull_url.toLowerCase()===d.pull_url!.toLowerCase()&&x.head===(at?at.head:d.pushed_sha)&&(!at||x.base===at.base)&&x.revision===s.revision&&d.published_rev===s.revision&&
  d.pending_sha===null&&s.since.every(e=>e.scope===x.scope);
}
// The scope the pull request has to have, 'unknown' when a lost report leaves it open, null when nothing explicit was said.
export function wanted(s:PullScope,at:LiveAt|null):Say|'unknown'|null{
 if(decisionHolds(s,at))return s.decision!.scope;
 return s.newest?s.newest.scope??'unknown':s.decision?.scope??null;
}

// What scope.ts (references) writes at the start of a partial pull request's title, and of its description.
const partialTitle=(n:number)=>new RegExp(String.raw`^\s*(?:Part of|Docs for|Tests for|Docs and tests for) #${n}\b`,'i');
const partialBody=(n:number)=>new RegExp(String.raw`^\s*Partial work on #${n} \(`,'im');
// Replacement evidence is stricter than linked_issues: no task origins, code examples or
// additional numbers sharing a closing keyword. Qualified links must name this repository.
export function replacementIssues(repo:string|readonly string[],live:Pick<LiveText,'title'|'body'>):number[]{
 if(scopeSaid(live.body)==='partial')return [];
 // A non-whitespace separator keeps the keyword and reference on opposite sides of code apart.
 let fence='';
 const shown=(live.body??'').split(/\r?\n/).map(line=>{
  const mark=/^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(line);
  if(!fence&&!mark)return /^(?: {4}| *\t)/.test(line)?'|':line;
  if(!fence)fence=mark![1]!;
  else if(mark&&mark[1]!.startsWith(fence)&&!mark[2]!.trim())fence='';
  return '|';
 }).join('\n').replace(/<!--[\s\S]*?(?:-->|$)|<(code|pre)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)|(`+)[\s\S]*?\2/gi,'|');
 const partial=new Set([...shown.matchAll(/^\s*Partial work on #(\d+)\b/gim)].map(m=>Number(m[1])));
 return [...new Set(closingNumbers(shown,repo,true))].filter(n=>!partialTitle(n).test(live.title)&&!partial.has(n));
}
// What of a pull request's title and description does not say scope, each naming the text to edit. A fix's description must
// close the issue by itself: GitHub takes a squash's title from the commit, when there is one, and not from the pull request.
export function textProblems(d:{repo:string|readonly string[],number:number},live:Pick<LiveText,'title'|'body'>,scope:Say):string[]{
 const {repo,number}=d,out:string[]=[];
 if(scope==='partial'){
  if(closesIssue(live.title,repo,number))out.push(`its title closes #${number}`);
  if(closesIssue(live.body,repo,number))out.push(`its description closes #${number}`);
 }else{
  // GitHub takes no reference from a comment or from code.
  const shown=(live.body??'').replace(/<!--[\s\S]*?(?:-->|$)/g,'').replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g,'');
  if(!closesIssue(shown,repo,number,true))out.push(`its description does not close #${number}`);
  if(partialTitle(number).test(live.title))out.push('its title says it is partial work');
  if(partialBody(number).test(shown))out.push('its description says it is partial work');
 }
 return out;
}
const editFor=(n:number,scope:Say)=>scope==='partial'
 ?`edit the title and description on GitHub so that neither closes #${n} ("Part of #${n}")`
 :`edit the description on GitHub to say "Fixes #${n}." and drop the partial wording from it and the title`;
export const giveAgain=(n:number)=>`close the pull request and give #${n} again with item_give scope partial`;

// What stands between the scope said and the pull request, or null. live: its title, description and head on GitHub; without
// them only what the hub recorded is compared.
export function scopeConflict(s:PullScope,live:LiveText|null):ScopeConflict|null{
 const {draft:d,newest,decision,undelivered:u}=s,n=d.number;
 const holds=decisionHolds(s,live),want=wanted(s,live);
 if(want===null)return null;
 const settle=(to:Say)=>`draft_scope {scope: "${to}", why}`;
 if(want==='unknown')return {reason:`the report of revision ${newest!.revision} (task ${newest!.task}) was lost under an older hub, so whether its scope still is ${label(s.recorded)}, as the pull request says, is unknown`,
  recovery:`check what the pull request does, then ${settle('fix')} or ${settle('partial')}`};
 // An edit that makes a fix leave the issue open is a person's own when nothing was said since it was opened. One that makes
 // partial work close it never passes unsaid.
 const text=live&&(want==='partial'||s.later)?textProblems({repo:s.names,number:n},live,want):[];
 const said=(x:Statement)=>x.by==='given'?`given to task ${x.task}`:x.by==='reopened'?`task ${x.task} was reopened with it`:x.by==='inherited'?`carried to task ${x.task}`:x.revision?`said by revision ${x.revision} (task ${x.task})`:`said by task ${x.task}`;
 const from=newest&&newest.scope===want?said(newest):'as draft_scope decided';
 const stale=!!decision&&!holds;
 if(holds?!text.length:want===s.published&&want===s.recorded&&!text.length)return null;
 const reason=want!==s.published||want!==s.recorded
  ?`its scope is ${want} now (${from}), and the pull request was ${want!==s.published?`opened as ${label(s.published)}`:`recorded as ${label(s.recorded)} since`}`+
   (want==='partial'?`: merging it could close #${n} unfinished`:`: merging it could leave #${n} open`)
  :`its scope is ${want} (${from})`;
 const other:Say=want==='fix'?'partial':'fix';
 return {reason:reason+(text.length?`; ${text.join(', ')}`:'')+
   (u?`; ${u.scope} was ${said(u)} since, which counts only once a revision made under it is on GitHub`:'')+
   (stale?`; the draft_scope decision at revision ${decision!.revision}, ${decision!.head.slice(0,12)} on ${decision!.base}, is stale`:''),
  recovery:want==='partial'&&(s.published==='fix'||s.recorded==='fix')&&rayforceDev(d.repo,d.base)
   ?`${giveAgain(n)}, as its commits close it, or if it still does all of #${n}, ${settle('fix')}`
   :`once its latest revision is published, ${text.length||!live?`${editFor(n,want)}, then `:''}${settle(want)}; or, if it is ${label(other)} after all, ${settle(other)}`};
}

// ---- The merge (project-items.ts) ----

type Commit={sha?:unknown,author?:any,commit?:any};
const listed=250;
// The pull request's commits, all of them or an error that says why not: GitHub lists at most 250.
export async function allCommits(get:(path:string)=>Promise<{status:number,body:unknown}>,repo:string,number:number,pr:any):Promise<Commit[]>{
 const total=pr?.commits,head=pr?.head?.sha;
 if(!Number.isSafeInteger(total)||total<1)throw Error(`GitHub did not say how many commits ${repo}#${number} has`);
 if(total>listed)throw Error(`it has ${total} commits, more than the ${listed} GitHub lists`);
 const out:Commit[]=[];
 for(let page=1;out.length<total&&page<=Math.ceil(listed/100);page++){
  const r=await get(`/repos/${repo}/pulls/${number}/commits?per_page=100&page=${page}`);
  if(r.status!==200||!Array.isArray(r.body))throw Error(`GitHub answered ${r.status} for its commits`);
  if(!r.body.length)break;
  out.push(...r.body);
 }
 if(out.length!==total||typeof head!=='string'||out.at(-1)?.sha!==head)throw Error('GitHub did not list all of its commits up to its head');
 return out;
}
const messageOf=(c:Commit)=>typeof c?.commit?.message==='string'?c.commit.message as string:'';
export const closingCommits=(commits:Commit[],repo:string|readonly string[],number:number)=>commits.filter(c=>closesIssue(messageOf(c),repo,number));
// A closing keyword broken with a zero-width space, as neutralTitle breaks those of a title: read the same, closing nothing.
const neutral=(text:string)=>text.replace(closingDirective,m=>m[0]+'\u200b'+m.slice(1));
const credit=/^\s*co-authored-by:\s*\S/i,breaking=/^BREAKING[ -]CHANGE: \S/,trailer=/^[A-Za-z][\w-]*: \S/;
// A commit message's co-author lines, its migration notes, each with the lines that continue it (up to a blank line or the next
// trailer; indented, as git folds a trailer), and the rest.
function footers(message:string):{credits:string[],notes:string[],rest:string}{
 const credits:string[]=[],notes:string[]=[],rest:string[]=[];
 let open=false;
 for(const l of message.split('\n')){
  if(credit.test(l)){credits.push(l.trim());open=false}
  else if(breaking.test(l)){notes.push(l.trimEnd());open=true}
  else if(open&&l.trim()&&!trailer.test(l))notes.push(`${notes.pop()}\n${/^\s/.test(l)?'':' '}${l.trimEnd()}`);
  else{rest.push(l);open=false}
 }
 return {credits,notes,rest:rest.join('\n').trim()};
}
// GitHub takes this much of a squash's message.
export const messageMax=16*1024;
// The title and message of a squash of partial work whose commits close the issue: every commit's text with nothing that closes,
// and at its end every migration note and co-author, and each author who is not the App, once each. given: the caller's own
// message, which only gets the co-authors it lacks. null when the credits do not fit.
export function neutralSquash(commits:Commit[],number:number,o:{title:string,message?:string}):{title:string,message:string}|null{
 const credits=new Map<string,string>(),notes=new Set<string>();
 const add=(line:string)=>{const k=(/<([^>]+)>/.exec(line)?.[1]??line).toLowerCase();if(!credits.has(k))credits.set(k,line)};
 const parts=new Map(commits.map(c=>[c,footers(messageOf(c))]));
 for(const p of parts.values()){p.credits.forEach(add);p.notes.forEach(n=>notes.add(neutral(n)))}
 for(const c of commits){
  const a=c.author,w=c.commit?.author;
  if(a?.type==='Bot')continue;
  if(typeof a?.login==='string'&&Number.isSafeInteger(a.id))add(`Co-authored-by: ${a.login} <${a.id}+${a.login}@users.noreply.github.com>`);
  else if(typeof w?.name==='string'&&typeof w.email==='string')add(`Co-authored-by: ${w.name} <${w.email}>`);
 }
 const end=` (#${number})`,title=o.title.endsWith(end)?o.title:o.title.slice(0,250-end.length)+end;
 if(o.message!==undefined){
  const have=o.message.toLowerCase(),lacks=[...credits].filter(([k])=>!have.includes(k)).map(([,l])=>l);
  const own=neutral(o.message.trimEnd()),joined=credit.test(own.split('\n').at(-1)??'')?'\n':'\n\n';
  const message=lacks.length?own+joined+lacks.join('\n'):own;
  return message.length>messageMax?null:{title:neutral(title).slice(0,250),message};
 }
 const footer=[...notes,...credits.values()].join('\n');
 const text=(c:Commit)=>parts.get(c)!.rest;
 for(const pick of [text,(c:Commit)=>text(c).split('\n')[0]!,()=>'']){
  const message=[...commits.map(pick).filter(Boolean).map(t=>`* ${neutral(t)}`),...footer?[footer]:[]].join('\n\n');
  if(message.length<=messageMax)return {title:neutral(title).slice(0,250),message};
 }
 return null;
}

// ---- draft_scope ----

export type ScopeAsk={repo:string,number:number,scope:Say,head?:string,why:string,by:Record<string,unknown>};
export type ScopeRead={pull(repo:string,number:number):Promise<any>,commits(repo:string,number:number,pr:any):Promise<Commit[]>};
// The lead's or an operator's word on a published draft's scope: that the pull request, as its title and description now say,
// is scope. Bound to its head, its base, its published revision and the scope said (decisionHolds). It records the scope the hub
// goes by (the task's, for later commits and fixed-elsewhere) and writes nothing to GitHub. Refused, with nothing recorded,
// while a revision is being written or is not published, and until the text agrees.
export async function settleScope(store:Store,read:ScopeRead,a:ScopeAsk){
 const {db}=store,invalid=(m:string)=>new Refused('invalid',`${m}; nothing recorded`);
 const find=()=>pullScope(db,a.repo,a.number)??draftScope(db,db.get<Draft>('draft',{repo:ci(a.repo),number:a.number},{order:[['id','desc']]}));
 const ready=()=>{
  const s=find();
  if(!s)throw invalid(`${a.repo}#${a.number} has no published draft: its first publication takes the scope of its latest revision (item_give scope, or a SCOPE: line)`);
  const d=draftById(db,s.draft.id)!,w=writersOn(db,d.id);
  if(w.length)throw invalid(`${w.map(t=>`${t.role} (task ${t.id})`).join(', ')} is writing the next revision: decide once it is published`);
  if(d.published_rev!==s.revision)throw invalid(`Revision ${s.revision} is not on ${d.pull_url} yet: publish it first (draft_publish), the scope does not stop it`);
  if(d.pending_sha!==null)throw invalid(`A push to ${d.pull_url} is not settled yet: try again once it is (draft_publish)`);
  return s;
 };
 const same=(s:PullScope)=>JSON.stringify([s.draft.id,s.draft.pull_url,s.draft.pushed_sha,s.revision,s.recorded,s.newest,s.since.at(-1)?.seq,s.decision?.seq]);
 const s=ready(),before=same(s),d=s.draft,n=d.number,pull=s.pull;
 const pr=await read.pull(pull.repo,pull.number),live=liveText(pr);
 if(pr.merged===true||pr.state!=='open')throw invalid(`${d.pull_url} is ${pr.merged===true?'merged already: if it did part of the issue, reopen the issue and waive it (draft_waive)':'closed'}`);
 if(!live.head||a.head!==undefined&&a.head!==live.head)throw new Refused('stale',`${d.pull_url} is at ${live.head??'no known head'}, not ${a.head}: look at it again; nothing recorded`);
 const problems=textProblems({repo:s.names,number:n},live,a.scope);
 // GitHub closes issues only from the default branch, whatever the text says.
 const main=pr.base?.repo?.default_branch,elsewhere=typeof main==='string'&&live.base!==main;
 let closing=0;
 if(a.scope==='partial'){
  let commits:Commit[];
  try{commits=await read.commits(pull.repo,pull.number,pr)}
  catch(e){throw invalid(`Whether the commits of ${d.pull_url} close #${n} could not be read (${String((e as Error)?.message??e).slice(0,200)}): try again, or ${giveAgain(n)}`)}
  closing=closingCommits(commits,s.names,n).length;
  // Its branch's own commits are its squash's text (squash.ts), so they would close the issue whatever the description says.
  if(closing&&(rayforceDev(pull.repo,d.base)||rayforceDev(pull.repo,pr.base?.ref??null)))
   throw invalid(`${closing} commit${closing===1?'':'s'} of ${d.pull_url} close${closing===1?'s':''} #${n}, and ${pull.repo} merges them as they are: ${giveAgain(n)}`);
 }
 if(problems.length)throw invalid(`${d.pull_url} does not say ${a.scope} yet: ${problems.join(', ')}. ${editFor(n,a.scope).replace(/^e/,'E')} (Kinetic never edits it), then call draft_scope again`);
 return store.write(emit=>{
  const now=ready();
  if(same(now)!==before)throw new Refused('stale',`The draft of ${d.repo}#${n} changed while ${d.pull_url} was read: look at it again; nothing recorded`);
  const out={repo:d.repo,number:n,pull_url:d.pull_url!,scope:a.scope,head:live.head!,base:live.base,revision:s.revision,...closing?{closing_commits:closing,merge:'squash'}:{}};
  const settled=now.decision?.scope===a.scope&&decisionHolds(now,live);
  if(settled||wanted(now,live)===a.scope&&!scopeConflict(now,live)||wanted(now,live)===null&&now.recorded===a.scope)return {...out,already:true};
  // The published scope keeps saying which kind of partial work it is.
  if(now.recorded!==a.scope)db.update('task',{id:d.pull_task!},{scope:a.scope==='partial'?'part':'fix'});
  const data={repo:d.repo,number:n,draft:d.id,pull_url:d.pull_url!,published:now.published,from:now.recorded,scope:a.scope,head:live.head!,base:live.base,revision:s.revision,evidence:now.newest,why:a.why,by:a.by};
  emit('draft.scope_settled',`${d.repo}#${n}`,data,false);
  emit('action.draft_scope',`${d.repo}#${n}`,data,false);
  const room=itemRoom(d.repo,n);
  createRoom(emit,store,room,false);
  emit('room.message',room,{from:{kind:'brain',name:'hub'},kind:'note',text:`${d.pull_url} is ${label(a.scope)} at ${live.head!.slice(0,12)} on ${live.base} (revision ${s.revision}), decided by ${String(a.by.token??a.by.login??'the lead')}: ${a.why}\n\n`+
   (a.scope==='partial'?`Merging it leaves #${n} open.${closing?` ${closing} of its commits still close${closing===1?'s':''} #${n}, so the hub merges it only as a squash that closes nothing.`:''}`:elsewhere?`Its base ${live.base} is not the default branch ${main}, so merging it leaves #${n} open: GitHub closes issues only from there.`:`Merging it closes #${n}.`)+
   ' A new head, base or revision, or another scope, needs a new decision.',mentions:[]},false);
  return {...out,from:now.recorded};
 });
}
